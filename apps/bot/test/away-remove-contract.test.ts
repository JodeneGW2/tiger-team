import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { deferred } from "./away-fixture.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";
import { awayRemove as awayRemoveDomain } from "../src/domain/member-commands.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { isRaidRank } from "../src/stores/member-policy.ts";
import { confirmInstallRequest, pollInstallRequest, startInstallRequest } from "../src/domain/addon-sync.ts";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import { unconfirmedWrite } from "@tiger/core/pi-bot";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID as STACK_GUILD_ID, fixtureId } from "../corpus/world.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { handleCalendarRequest, type CalendarEnv } from "../src/addon-calendar.ts";
import { awayTools } from "../src/agent-away.ts";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { runAwayRemove } from "../src/away-remove-action.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import {
  AWAY_REMOVE_ACCESS_UNAVAILABLE_MESSAGE,
  AWAY_REMOVE_FORBIDDEN_MESSAGE,
  AWAY_REMOVE_NOT_FOUND_MESSAGE,
  AWAY_REMOVE_NOT_MEMBER_MESSAGE,
  AWAY_REMOVE_SOURCES,
  AWAY_REMOVE_UNKNOWN_COMMIT_MESSAGE,
  AwayRemoveAccess,
  AwayRemoveCommitUnknown,
  AwayRemoveDenied,
  AwayRemoveEvidenceUnavailable,
  AwayRemoveRequest,
  awayRemove,
  removeMyTimeOffContract,
  projectAwayRemoveOutcome,
  projectAwayRemoveTool,
  type AuthorizedAwayRemove,
  type AwayRemoveSource,
} from "../src/capabilities/away-remove.ts";
import { AWAY_REMOVE_INVALID_MESSAGE } from "../src/capabilities/away.ts";
import { InvalidInput, type Contract } from "../src/capabilities/contract.ts";
import { signCommandId, type CommandContext } from "../src/command-context.ts";
import type { EventNamespace } from "../src/events-object.ts";
import type { Env } from "../src/index.ts";
import { prepareMemberComponent } from "../src/member-commands.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, type WithDb, runPrepared, invokeCapability as invoke, projectCapability as projection, runCapability as run, runPure } from "./run-effect.ts";
import { boundRun } from "./bound-tools.ts";

const NOW = "2026-12-16T18:00:00.000Z";

const GUILD_ID = "200000000000000001";

const SECRET = "synthetic-away-remove-secret-32-chars-minimum";

const OWNER = "400000000000000001";

const OTHER = "400000000000000002";

const PLAIN = "400000000000000003";

const FORMER = "400000000000000004";

const countSchema = Schema.Struct({ n: Schema.Finite });

const chatResultSchema = looseStruct({
  outcome: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});

const toolApiSchema = Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
});

const discordReplySchema = Schema.Struct({
  type: Schema.Literal(4),
  data: Schema.Struct({
    content: Schema.String,
    flags: Schema.Literal(64),
    allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String).check(Schema.isMaxLength(0)) }),
  }),
});

const addonReplySchema = Schema.Struct({
  outcome: Schema.Literals(["applied", "refused"]),
  reason: Schema.String,
  message: Schema.String,
  event_id: Schema.String,
  result: Schema.String,
});

const decodeAddonReply = Schema.decodeUnknownSync(addonReplySchema, strictFields);

const removedReply = {
  outcome: "applied", reason: "", message: "The away notice is removed.", event_id: "", result: "removed",
};

const addonErrorSchema = Schema.Struct({
  error: Schema.String,
});

const signRawRemoveRef = async (ref: string): Promise<string> => {
  const body = `tiger-team:command:member:remove:${ref}`;
  const hmacKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(body)))))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

  return `${body}:${sig}`;
};

const unusedEvents: EventNamespace = {
  getByName() {
    throw new Error("away_remove must not touch event objects");
  },
};

const commandRowSchema = Schema.Struct({
  op: Schema.String,
  digest: Schema.String,
  outcome: Schema.String,
  reason: Schema.String,
  message: Schema.String,
  event_id: Schema.String,
  result: Schema.String,
  created_at: Schema.String,
});

interface DbHooks {
  onMemberRead?: (query: string, count: number) => void;
  onAbsenceDelete?: (query: string, count: number, run: () => Promise<Awaited<ReturnType<D1PreparedStatement["run"]>>>) => Promise<Awaited<ReturnType<D1PreparedStatement["run"]>>>;
}

interface WrappedDatabase {
  readonly db: D1Database;
  readonly deleteCount: () => number;
  readonly memberReadCount: () => number;
  readonly receiptUpdateCount: () => number;
}

function wrapDatabase(base: D1Database, hooks: DbHooks): WrappedDatabase {
  let reads = 0;
  let deletes = 0;
  let receiptUpdates = 0;
  const rawStatements = new WeakMap<D1PreparedStatement, { readonly query: string; readonly stmt: D1PreparedStatement }>();

  const isMemberProfileRead = (query: string): boolean => (
    query.includes("FROM members") && query.includes("survey_optout")
  );

  const isAbsenceDelete = (query: string): boolean => query.includes("DELETE FROM absences");

  const isReceiptUpdate = (query: string): boolean => query.includes("UPDATE addon_calendar_commands");

  const wrapStatement = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind: (...values) => wrapStatement(query, stmt.bind(...values)),
      first: async () => {
        if (isMemberProfileRead(query)) {
          reads += 1;
          hooks.onMemberRead?.(query, reads);
        }

        return stmt.first();
      },
      all: () => stmt.all(),
      run: async () => {
        if (isReceiptUpdate(query)) {
          receiptUpdates += 1;
        }

        if (isAbsenceDelete(query)) {
          deletes += 1;

          if (hooks.onAbsenceDelete !== undefined) {
            return hooks.onAbsenceDelete(query, deletes, () => stmt.run());
          }
        }

        return stmt.run();
      },
    };

    rawStatements.set(wrapped, { query, stmt });

    return wrapped;
  };

  const baseBatch = base.batch;

  const runWrappedBatch = async (statements: readonly D1PreparedStatement[]): Promise<readonly D1Result[]> => {
    if (baseBatch === undefined) throw new Error("D1 batch is unavailable");
    const unwrapped = statements.map(item => rawStatements.get(item) ?? { query: "", stmt: item });
    const queries = unwrapped.map(item => item.query);
    const deleteIndex = queries.findIndex(isAbsenceDelete);

    for (const query of queries) {
      if (isReceiptUpdate(query)) receiptUpdates += 1;
    }

    const runBase = () => baseBatch.call(base, unwrapped.map(item => item.stmt));
    const { onAbsenceDelete } = hooks;

    if (deleteIndex === -1) return runBase();
    deletes += 1;

    if (onAbsenceDelete === undefined) return runBase();
    let batchResults: readonly D1Result[] = [];
    const deleteQuery = queries[deleteIndex] ?? "";

    await onAbsenceDelete(deleteQuery, deletes, async () => {
      batchResults = await runBase();

      return batchResults[deleteIndex] ?? { success: true, meta: { changes: 0, last_row_id: 0 } };
    });

    return batchResults;
  };

  const db: D1Database = baseBatch === undefined
    ? { prepare: query => wrapStatement(query, base.prepare(query)) }
    : { prepare: query => wrapStatement(query, base.prepare(query)), batch: runWrappedBatch };

  return {
    db,
    deleteCount: () => deletes,
    memberReadCount: () => reads,
    receiptUpdateCount: () => receiptUpdates,
  };
}

function createHarness(hooks: DbHooks = {}) {
  const { database, d1 } = openMigratedDatabase();
  const wrapped = wrapDatabase(d1, hooks);
  const { db } = wrapped;
  const goneInDiscord = new Set<string>();

  for (const [id, rank, leftAt] of [
    [OWNER, "raider", null],
    [OTHER, "officer", null],
    [PLAIN, "member", null],
    [FORMER, "raider", "2026-12-10T00:00:00.000Z"],
  ] as const) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)")
      .run(id, `Member ${id.slice(-1)}`, rank, "2026-09-01T00:00:00.000Z", leftAt);
  }

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...PROD_VARS,
    ...MEMBER_ROLE_SETTINGS,
    DB: db,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_PUBLIC_KEY: "synthetic-public-key",
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_MENTION_HOOK_SECRET: "synthetic-hook-secret",
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: "https://away.test",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    FILES: { async get() { return null; } },
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("No model call in this test"); } },
  };

  const calendarEnv: WithDb<CalendarEnv> = {
    DB: db,
    FORM_SECRET: SECRET,
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: "500000000000000001" }),
    EVENT_OBJECT: unusedEvents,
  };

  const discordTransport: typeof fetch = async input => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");
    const member = new RegExp(`^/guilds/${GUILD_ID}/members/(\\d+)$`, "u").exec(path)?.[1];

    if (path === `/guilds/${GUILD_ID}`) return Response.json({ owner_id: "400000000000000099" });

    if (member !== undefined && goneInDiscord.has(member)) return new Response("{}", { status: 404 });

    if (member !== undefined) {
      return Response.json({ user: { id: member, username: `user_${member.slice(-1)}` }, roles: [], nick: null });
    }

    return new Response("{}", { status: 404 });
  };

  const seedAbsence = (memberId: string, token: string | null, fromDate: string, toDate: string): number => {
    const info = database.prepare(
      "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, action_id, removal_token) VALUES (?, ?, ?, 'work', ?, NULL, ?)",
    ).run(memberId, fromDate, toDate, NOW, token);

    return Number(info.lastInsertRowid);
  };

  const absenceCount = (memberId?: string): number => (
    memberId === undefined
      ? requireRow(database, "SELECT COUNT(*) AS n FROM absences", [], countSchema).n
      : requireRow(database, "SELECT COUNT(*) AS n FROM absences WHERE member_id = ?", [memberId], countSchema).n
  );

  const commandRowCount = (memberId: string, commandId: string): number => (
    requireRow(
      database,
      "SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE member_id = ? AND command_id = ?",
      [memberId, commandId],
      countSchema,
    ).n
  );

  const commandRow = (memberId: string, commandId: string) => (
    requireRow(
      database,
      "SELECT op, digest, outcome, reason, message, event_id, result, created_at FROM addon_calendar_commands WHERE member_id = ? AND command_id = ?",
      [memberId, commandId],
      commandRowSchema,
    )
  );

  const installKey = async (memberId: string): Promise<string> => {
    const req = await runTestEffect(d1, startInstallRequest("Test PC", NOW));

    assert.equal(await runTestEffect(d1, confirmInstallRequest(req.requestId, memberId, NOW)), "ok");
    const ready = await runTestEffect(d1, pollInstallRequest(req.requestId, req.pollSecret, NOW));

    if (ready.status !== "ready") throw new Error("Expected update key");

    return ready.update_key;
  };

  let address = 0;

  const callAddonRaw = async (key: string, body: string, now = NOW) => {
    const request = new Request("https://away.test/api/addon/calendar/action", {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "CF-Connecting-IP": `203.0.113.${++address}`,
      },
      body,
    });

    return runTestEffect(calendarEnv, handleCalendarRequest(request, calendarEnv, now, withDiscordGlobalLimit(discordTransport, createDiscordGlobalLimit())));
  };

  const callAddon = (key: string, commandId: string, noticeId: string, now = NOW) => (
    callAddonRaw(key, JSON.stringify({ op: "away_remove", command_id: commandId, notice_id: noticeId }), now)
  );

  const chatToolOf = (memberId: string) => ({
    run: boundRun(env, () => awayTools({ requester: memberId, now: NOW }), 2),
  });

  const callChat = async (memberId: string, noticeId: string) => (
    Schema.decodeUnknownSync(chatResultSchema)(JSON.parse(await chatToolOf(memberId).run(JSON.stringify({ noticeId }))))
  );

  const ctx: CommandContext = { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(discordTransport, createDiscordGlobalLimit()), now: NOW };

  const interact = (memberId: string, customId: string, type: 3 | 5 = 3) => (
    runPrepared(env, prepareMemberComponent({
      id: "interaction-1",
      type,
      actorId: memberId,
      token: "interaction-token",
      channelId: null,
      customId,
      values: new Map(),
      selectedValues: [],
      messageId: null,
    }, ctx))
  );

  return {
    database,
    d1,
    db,
    env,
    calendarEnv,
    goneInDiscord,
    deleteCount: wrapped.deleteCount,
    memberReadCount: wrapped.memberReadCount,
    receiptUpdateCount: wrapped.receiptUpdateCount,
    seedAbsence,
    absenceCount,
    commandRowCount,
    commandRow,
    installKey,
    callAddon,
    callAddonRaw,
    chatToolOf,
    callChat,
    interact,
    close: () => database.close(),
  };
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/\/\/.*$/gmu, "");
}

function collectTsFiles(rootDir: string, currentDir = rootDir): { readonly path: string; readonly source: string }[] {
  const collected: { readonly path: string; readonly source: string }[] = [];

  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const full = join(currentDir, entry.name);

    if (entry.isDirectory()) {
      collected.push(...collectTsFiles(rootDir, full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      collected.push({ path: relative(rootDir, full).replaceAll("\\", "/"), source: readFileSync(full, "utf8") });
    }
  }

  return collected.sort((left, right) => left.path.localeCompare(right.path));
}

function findRemoveDispatches(files: readonly { readonly path: string; readonly source: string }[]) {
  const found: { readonly path: string; readonly count: number }[] = [];

  for (const file of files) {
    const matches = stripComments(file.source).match(/\.awayRemove\s*\(/gu);

    if (matches !== null && matches.length > 0) {
      found.push({ path: file.path, count: matches.length });
    }
  }

  return found;
}

test("awayRemove capability enforces strict input, rank rules, bound handles, and distinct failure variants", async () => {
  assert.equal(removeMyTimeOffContract.name, "remove_my_time_off");
  assert.deepEqual(removeMyTimeOffContract.access, { access: "write", who: "member", where: "anywhere", private: true });
  assert.deepEqual(removeMyTimeOffContract.annotations, {
    readOnly: false,
    destructive: true,
    idempotent: true,
    openWorld: false,
  });

  let authorizeCalls = 0;
  let removeCalls = 0;

  const servicesOf = (
    source: AwayRemoveSource,
    authorize: (request: { readonly noticeId: string; readonly source: AwayRemoveSource }) => Effect.Effect<AuthorizedAwayRemove, AwayRemoveDenied | AwayRemoveEvidenceUnavailable>,
  ) => Context.make(AwayRemoveRequest, { source }).pipe(Context.add(AwayRemoveAccess, { authorize }));

  for (const invalid of [{}, { noticeId: "" }, { noticeId: "x".repeat(41) }, { noticeId: "tok", memberId: OTHER }, { noticeId: 7 }]) {
    const outcome = await run(awayRemove, invalid, servicesOf("chat", () => {
      authorizeCalls += 1;

      return Effect.die(new Error("authorize must not run for invalid input"));
    }));

    assert.ok(Result.isFailure(outcome) && outcome.failure instanceof InvalidInput, JSON.stringify(invalid));
    assert.equal(outcome.failure.message, AWAY_REMOVE_INVALID_MESSAGE);
  }

  assert.equal(authorizeCalls, 0);

  const nonRaid = await invoke(awayRemove, { noticeId: "tok-1" }, servicesOf("discord", () => Effect.succeed({
    memberId: PLAIN,
    rank: "member",
    remove: () => {
      removeCalls += 1;

      return Effect.succeed("removed");
    },
  })));

  assert.deepEqual(nonRaid, {
    outcome: "refused",
    noticeId: "tok-1",
    source: "discord",
    reason: "forbidden",
    status: 403,
    message: AWAY_REMOVE_FORBIDDEN_MESSAGE,
  });
  assert.equal(removeCalls, 0);

  await assert.rejects(
    run(awayRemove, { noticeId: "tok-1" }, servicesOf("chat", () => Effect.succeed({
      memberId: "   ",
      rank: "raider",
      remove: () => Effect.succeed("removed"),
    }))),
    /empty memberId/u,
  );

  for (const source of AWAY_REMOVE_SOURCES) {
    const denied = await invoke(awayRemove, { noticeId: "tok-1" }, servicesOf(source, () => Effect.fail(new AwayRemoveDenied({
      status: 403,
      reason: "not_member",
      message: AWAY_REMOVE_NOT_MEMBER_MESSAGE,
    }))));

    assert.deepEqual(denied, {
      outcome: "refused",
      noticeId: "tok-1",
      source,
      reason: "not_member",
      status: 403,
      message: AWAY_REMOVE_NOT_MEMBER_MESSAGE,
    });

    const already = await invoke(awayRemove, { noticeId: "tok-2" }, servicesOf(source, () => Effect.succeed({
      memberId: OWNER,
      rank: "raider",
      remove: () => Effect.succeed("already_removed"),
    })));

    assert.deepEqual(already, { outcome: "already_removed", noticeId: "tok-2", source });

    const missing = await invoke(awayRemove, { noticeId: "tok-3" }, servicesOf(source, () => Effect.succeed({
      memberId: OWNER,
      rank: "raider",
      remove: () => Effect.succeed("not_found"),
    })));

    assert.deepEqual(missing, {
      outcome: "refused",
      noticeId: "tok-3",
      source,
      reason: "not_found",
      status: 404,
      message: AWAY_REMOVE_NOT_FOUND_MESSAGE,
    });
  }

  const lost = await run(awayRemove, { noticeId: "tok-stale" }, servicesOf("addon", () => Effect.succeed({
    memberId: OWNER,
    rank: "raider",
    remove: () => Effect.succeed("claim_lost"),
  })));

  assert.ok(Result.isFailure(lost));
  assert.deepEqual(lost.failure, { outcome: "claim_lost", source: "addon", noticeId: "tok-stale" });

  const unavailable = await run(awayRemove, { noticeId: "tok-4" }, servicesOf("addon", () => Effect.fail(new AwayRemoveEvidenceUnavailable({
    reason: "access",
    message: AWAY_REMOVE_ACCESS_UNAVAILABLE_MESSAGE,
  }))));

  assert.ok(Result.isFailure(unavailable) && !(unavailable.failure instanceof InvalidInput));
  assert.deepEqual(unavailable.failure, {
    outcome: "unavailable_evidence",
    noticeId: "tok-4",
    source: "addon",
    reason: "access",
    message: AWAY_REMOVE_ACCESS_UNAVAILABLE_MESSAGE,
  });

  const unknown = await run(awayRemove, { noticeId: "tok-5" }, servicesOf("chat", () => Effect.succeed({
    memberId: OWNER,
    rank: "raider",
    remove: () => Effect.fail(new AwayRemoveCommitUnknown({
      message: AWAY_REMOVE_UNKNOWN_COMMIT_MESSAGE,
    })),
  })));

  assert.ok(Result.isFailure(unknown) && !(unknown.failure instanceof InvalidInput));
  assert.deepEqual(unknown.failure, {
    outcome: "unknown_commit",
    noticeId: "tok-5",
    source: "chat",
    message: AWAY_REMOVE_UNKNOWN_COMMIT_MESSAGE,
  });

  const alreadyChat = await runPure(projectAwayRemoveTool(() => Effect.promise(async () => projectAwayRemoveOutcome("already_removed"))).run(JSON.stringify({ noticeId: "tok-2" })));
  assert.deepEqual(JSON.parse(alreadyChat), { outcome: "already_removed", message: "That notice was removed already." });

  const errorChat = await runPure(projectAwayRemoveTool(() => Effect.promise(async () => ({ error: AWAY_REMOVE_ACCESS_UNAVAILABLE_MESSAGE }))).run(JSON.stringify({ noticeId: "tok-2" })));
  assert.deepEqual(JSON.parse(errorChat), { error: AWAY_REMOVE_ACCESS_UNAVAILABLE_MESSAGE });
});

test("real caller parity and durable state across chat, installer, and signed Discord component", async t => {
  const h = createHarness();
  t.after(() => h.close());

  h.seedAbsence(OWNER, "tok-chat-1", "2026-12-20", "2026-12-20");
  h.seedAbsence(OWNER, "tok-addon-1", "2026-12-21", "2026-12-21");
  h.seedAbsence(OWNER, "tok-discord-1", "2026-12-22", "2026-12-22");
  const legacyId = h.seedAbsence(OWNER, null, "2026-12-23", "2026-12-23");
  const namedId = h.seedAbsence(OWNER, "tok-named-only", "2026-12-24", "2026-12-24");
  h.seedAbsence(OTHER, "tok-other-1", "2026-12-25", "2026-12-25");

  assert.deepEqual(await h.callChat(OTHER, "tok-chat-1"), {
    outcome: "not_found",
    message: "That is not one of the caller's open notices, or it is gone already. Read my_time_off again. Nothing was changed.",
  });
  assert.deepEqual(await h.callChat(PLAIN, "tok-chat-1"), {
    outcome: "forbidden",
    message: "Only raid ranks can manage away notices. Nothing was changed.",
  });
  assert.deepEqual(await h.callChat(FORMER, "tok-chat-1"), {
    outcome: "not_member",
    message: "Only active members can manage away notices. Nothing was changed.",
  });
  assert.deepEqual(Schema.decodeUnknownSync(chatResultSchema)(JSON.parse(await h.chatToolOf(OWNER).run(JSON.stringify({ noticeId: "tok-chat-1", memberId: OTHER })))), {
    error: AWAY_REMOVE_INVALID_MESSAGE,
  });
  assert.deepEqual(await h.callChat(OWNER, "tok-chat-1"), {
    outcome: "removed",
    message: "Saved. The notice is removed.",
  });
  assert.deepEqual(await h.callChat(OWNER, "tok-chat-1"), {
    outcome: "not_found",
    message: "That is not one of the caller's open notices, or it is gone already. Read my_time_off again. Nothing was changed.",
  });
  assert.deepEqual(await h.callChat(OWNER, `legacy-${namedId}`), {
    outcome: "not_found",
    message: "That is not one of the caller's open notices, or it is gone already. Read my_time_off again. Nothing was changed.",
  });

  const ownerKey = await h.installKey(OWNER);
  const otherKey = await h.installKey(OTHER);
  const plainKey = await h.installKey(PLAIN);
  h.database.prepare("UPDATE members SET left_at = NULL WHERE id = ?").run(FORMER);
  const formerKey = await h.installKey(FORMER);
  h.database.prepare("UPDATE members SET left_at = '2026-12-10T00:00:00.000Z' WHERE id = ?").run(FORMER);

  const badAddon = await h.callAddonRaw(ownerKey, JSON.stringify({ op: "away_remove", command_id: "cmd-bad-0001", notice_id: "" }));
  assert.equal(badAddon.status, 400);
  assert.deepEqual(Schema.decodeUnknownSync(addonErrorSchema, strictFields)(await badAddon.json()), { error: "bad_request" });

  assert.deepEqual(decodeAddonReply(await (await h.callAddon(otherKey, "cmd-other-001", "tok-addon-1")).json()), {
    outcome: "refused", reason: "not_found", message: "That is not one of your open away notices.", event_id: "", result: "",
  });
  assert.deepEqual(decodeAddonReply(await (await h.callAddon(plainKey, "cmd-plain-001", "tok-addon-1")).json()), {
    outcome: "refused", reason: "not_allowed", message: "Only raid ranks can manage away notices.", event_id: "", result: "",
  });

  const formerAddon = await h.callAddon(formerKey, "cmd-former-001", "tok-addon-1");
  assert.equal(formerAddon.status, 401);
  assert.deepEqual(Schema.decodeUnknownSync(addonErrorSchema, strictFields)(await formerAddon.json()), { error: "unauthorized" });

  assert.deepEqual(decodeAddonReply(await (await h.callAddon(ownerKey, "cmd-owner-001", "tok-addon-1")).json()), removedReply);
  assert.deepEqual(decodeAddonReply(await (await h.callAddon(ownerKey, "cmd-owner-001", "tok-addon-1")).json()), removedReply);
  assert.deepEqual(decodeAddonReply(await (await h.callAddon(ownerKey, "cmd-owner-001", "tok-named-only")).json()), {
    outcome: "refused", reason: "key_conflict", message: "This command id was used for another command.", event_id: "", result: "",
  });
  assert.deepEqual(decodeAddonReply(await (await h.callAddon(ownerKey, "cmd-owner-002", "tok-addon-1")).json()), {
    outcome: "refused", reason: "not_found", message: "That is not one of your open away notices.", event_id: "", result: "",
  });

  h.goneInDiscord.add(OWNER);
  const departedReplay = await h.callAddon(ownerKey, "cmd-owner-001", "tok-addon-1");
  assert.equal(departedReplay.status, 401);
  assert.deepEqual(Schema.decodeUnknownSync(addonErrorSchema, strictFields)(await departedReplay.json()), { error: "unauthorized" });
  h.goneInDiscord.delete(OWNER);

  const signed = await signCommandId("member", "remove", "tok-discord-1", SECRET);
  const tampered = `${signed.slice(0, -1)}${signed.endsWith("A") ? "B" : "A"}`;
  const wrongSecret = await signCommandId("member", "remove", "tok-discord-1", `${SECRET}-other`);
  const wrongScope = await signCommandId("raid", "remove", "tok-discord-1", SECRET);

  const deletesBeforeUnsigned = h.deleteCount();
  assert.equal(await h.interact(OWNER, tampered), null);
  assert.equal(await h.interact(OWNER, wrongSecret), null);
  assert.equal(await h.interact(OWNER, wrongScope), null);
  assert.equal(await h.interact(OWNER, "not-a-command-id"), null);
  assert.equal(await h.interact(OWNER, signed, 5), null);
  assert.equal(h.deleteCount(), deletesBeforeUnsigned);

  const readsBeforeInvalidRef = h.memberReadCount();
  const longReply = await h.interact(OWNER, await signRawRemoveRef("x".repeat(41)));
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await longReply?.json()).data.content, "That away notice was already removed.");
  assert.equal(h.memberReadCount(), readsBeforeInvalidRef);

  const deletesBeforeDenied = h.deleteCount();
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.interact(PLAIN, signed))?.json()).data.content, "Only raid ranks can manage away notices.");
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.interact(FORMER, signed))?.json()).data.content, "This command is for active members.");
  assert.equal(h.deleteCount(), deletesBeforeDenied, "denied callers never reach DELETE");

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.interact(OTHER, signed))?.json()).data.content, "That away notice was already removed.");
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.interact(OWNER, signed))?.json()).data.content, "Away notice removed.");
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.interact(OWNER, signed))?.json()).data.content, "That away notice was already removed.");

  const legacySigned = await signCommandId("member", "remove", `legacy-${legacyId}`, SECRET);
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.interact(OWNER, legacySigned))?.json()).data.content, "Away notice removed.");

  assert.equal(h.absenceCount(OWNER), 1, "tok-named-only survives");
  assert.equal(h.absenceCount(OTHER), 1, "other member notice survives");
});

test("all raid ranks can remove own notices while non-raid and inactive ranks are refused", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  for (const rank of ["gm", "officer", "raider", "founding", "trial", "reserve"] as const) {
    assert.equal(isRaidRank(rank), true, rank);
    const id = `50000000000000000${rank.length}`;
    database.prepare("INSERT OR REPLACE INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, NULL)").run(id, rank, rank, NOW);
    database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, action_id, removal_token) VALUES (?, '2026-12-20', '2026-12-20', 'work', ?, NULL, ?)").run(id, NOW, `tok-${rank}`);
    const result = await runTestEffect({ DB: d1 }, runAwayRemove({ memberId: id, noticeId: `tok-${rank}`, source: "chat" }));

    assert.equal(result.kind, "applied", rank);
    assert.equal(result.decision.outcome, "removed", rank);
  }

  assert.equal(isRaidRank("member"), false);
  assert.equal(isRaidRank("guest"), false);
});

test("awayRemove atomically guards against rank demotion and departure before DELETE across core and all callers", async () => {
  for (const mutation of [
    { label: "demotion", sql: "UPDATE members SET rank = 'member' WHERE id = ?", expectedReason: "forbidden", chatMessage: "Only raid ranks can manage away notices. Nothing was changed.", discordMessage: "Only raid ranks can manage away notices." },
    { label: "departure", sql: "UPDATE members SET left_at = '2026-12-16T18:01:00.000Z' WHERE id = ?", expectedReason: "not_member", chatMessage: "Only active members can manage away notices. Nothing was changed.", discordMessage: "This command is for active members." },
  ] as const) {
    for (const surface of ["core", "chat", "addon", "discord"] as const) {
      let mutated = false;

      const h = createHarness({
        onAbsenceDelete: async (_query, _count, execute) => {
          if (!mutated) {
            mutated = true;
            h.database.prepare(mutation.sql).run(OWNER);
          }

          return execute();
        },
      });

      try {
        h.seedAbsence(OWNER, "tok-race", "2026-12-20", "2026-12-20");

        if (surface === "core") {
          const outcome = await runTestEffect(h.db, awayRemoveDomain({ member_id: OWNER }, { removalToken: "tok-race" }));
          assert.equal(outcome, mutation.expectedReason, `${mutation.label} (${surface})`);
        } else if (surface === "chat") {
          assert.deepEqual(await h.callChat(OWNER, "tok-race"), {
            outcome: mutation.expectedReason,
            message: mutation.chatMessage,
          }, `${mutation.label} (${surface})`);
        } else if (surface === "addon") {
          const key = await h.installKey(OWNER);
          const response = await h.callAddon(key, "cmd-race-001", "tok-race");
          assert.equal(response.status, 200, `${mutation.label} (${surface})`);
          assert.deepEqual(decodeAddonReply(await response.json()), {
            outcome: "refused",
            reason: "not_allowed",
            message: "Only raid ranks can manage away notices.",
            event_id: "",
            result: "",
          }, `${mutation.label} (${surface})`);
        } else {
          const signed = await signCommandId("member", "remove", "tok-race", SECRET);
          const reply = await h.interact(OWNER, signed);
          assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await reply?.json()).data.content, mutation.discordMessage, `${mutation.label} (${surface})`);
        }

        assert.equal(mutated, true, `${mutation.label} (${surface}) triggered race`);
        assert.equal(h.absenceCount(OWNER), 1, `${mutation.label} (${surface}) kept notice`);
      } finally {
        h.close();
      }
    }
  }
});

interface FaultMode {
  read: "ok" | "fail";
  del: "ok" | "fail_before" | "fail_after";
}

test("distinguishes unavailable_evidence from unknown_commit (before and after commit) and propagates LeaseLost", async t => {
  const mode: FaultMode = { read: "ok", del: "ok" };

  const h = createHarness({
    onMemberRead: (_query, count) => {
      if (count !== 1) return;

      if (mode.read === "fail") throw new Error("pre-commit read down");
    },
    onAbsenceDelete: async (_query, _count, execute) => {
      if (mode.del === "fail_before") throw new Error("delete failed before commit");

      if (mode.del === "fail_after") {
        await execute();
        throw new Error("delete ack lost after commit");
      }

      return execute();
    },
  });

  t.after(() => h.close());
  h.seedAbsence(OWNER, "tok-fault", "2026-12-20", "2026-12-20");

  mode.read = "fail";
  const unavailable = await runTestEffect({ DB: h.db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-fault", source: "chat" }));
  assert.equal(unavailable.kind, "unavailable_evidence");
  assert.equal(h.deleteCount(), 0);
  assert.equal(h.absenceCount(OWNER), 1);

  const leaseOnRead = createHarness({
    onMemberRead: () => { throw new LeaseLost("lease lost on read"); },
  });

  t.after(() => leaseOnRead.close());
  leaseOnRead.seedAbsence(OWNER, "tok-lease", "2026-12-20", "2026-12-20");
  await assert.rejects(runTestEffect({ DB: leaseOnRead.db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-lease", source: "chat" })), LeaseLost);
  await assert.rejects(leaseOnRead.chatToolOf(OWNER).run(JSON.stringify({ noticeId: "tok-lease" })), LeaseLost);
  const leaseSigned = await signCommandId("member", "remove", "tok-lease", SECRET);
  await assert.rejects(leaseOnRead.interact(OWNER, leaseSigned), LeaseLost);
  const leaseKey = await leaseOnRead.installKey(OWNER);
  assert.equal((await leaseOnRead.callAddon(leaseKey, "cmd-lease-read", "tok-lease")).status, 503);
  assert.equal(leaseOnRead.commandRowCount(OWNER, "cmd-lease-read"), 0);
  assert.equal(leaseOnRead.absenceCount(OWNER), 1);

  const leaseOnDelete = createHarness({
    onAbsenceDelete: async () => { throw new LeaseLost("lease lost on delete"); },
  });

  t.after(() => leaseOnDelete.close());
  leaseOnDelete.seedAbsence(OWNER, "tok-lease-del", "2026-12-20", "2026-12-20");
  await assert.rejects(runTestEffect({ DB: leaseOnDelete.db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-lease-del", source: "chat" })), LeaseLost);
  await assert.rejects(leaseOnDelete.chatToolOf(OWNER).run(JSON.stringify({ noticeId: "tok-lease-del" })), LeaseLost);
  const leaseDelSigned = await signCommandId("member", "remove", "tok-lease-del", SECRET);
  await assert.rejects(leaseOnDelete.interact(OWNER, leaseDelSigned), LeaseLost);
  assert.equal(leaseOnDelete.absenceCount(OWNER), 1);

  mode.read = "ok";
  mode.del = "fail_before";
  const unknownBefore = await runTestEffect({ DB: h.db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-fault", source: "discord" }));
  assert.equal(unknownBefore.kind, "unknown_commit");
  assert.equal(h.absenceCount(OWNER), 1);

  mode.del = "fail_after";
  const unknownAfter = await runTestEffect({ DB: h.db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-fault", source: "discord" }));
  assert.equal(unknownAfter.kind, "unknown_commit");
  assert.equal(h.absenceCount(OWNER), 0);

  const readFailHarness = createHarness({
    onMemberRead: () => { throw new Error("read down"); },
  });

  t.after(() => readFailHarness.close());
  readFailHarness.seedAbsence(OWNER, "tok-rd", "2026-12-20", "2026-12-20");
  const rdSigned = await signCommandId("member", "remove", "tok-rd", SECRET);
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await readFailHarness.interact(OWNER, rdSigned))?.json()).data.content, "The bot didn't get an answer. Try again in a minute.");
  assert.deepEqual(await readFailHarness.callChat(OWNER, "tok-rd"), { error: AWAY_REMOVE_ACCESS_UNAVAILABLE_MESSAGE });
  const rdKey = await readFailHarness.installKey(OWNER);
  assert.equal((await readFailHarness.callAddon(rdKey, "cmd-rd-0001", "tok-rd")).status, 503);
  assert.equal(readFailHarness.commandRowCount(OWNER, "cmd-rd-0001"), 0);
  assert.equal(readFailHarness.absenceCount(OWNER), 1);

  const delFailHarness = createHarness({
    onAbsenceDelete: async () => { throw new Error("write down"); },
  });

  t.after(() => delFailHarness.close());
  delFailHarness.seedAbsence(OWNER, "tok-wd", "2026-12-20", "2026-12-20");
  const wdSigned = await signCommandId("member", "remove", "tok-wd", SECRET);
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await delFailHarness.interact(OWNER, wdSigned))?.json()).data.content, AWAY_REMOVE_UNKNOWN_COMMIT_MESSAGE);
  await assert.rejects(delFailHarness.chatToolOf(OWNER).run(JSON.stringify({ noticeId: "tok-wd" })), /write down/u);
  const wdKey = await delFailHarness.installKey(OWNER);
  assert.equal((await delFailHarness.callAddon(wdKey, "cmd-wd-0001", "tok-wd")).status, 503);
  assert.equal(delFailHarness.commandRowCount(OWNER, "cmd-wd-0001"), 0);
  assert.equal(delFailHarness.absenceCount(OWNER), 1);
});

test("handleAgentTool distinguishes retryable unavailable_evidence, unconfirmed unknown_commit, and 409 LeaseLost", async t => {
  const stack = quietStack();

  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const channel = stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, "remove my away notice");
  await stack.hook(runId, channel, member, "remove my away notice", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = '2099-01-01T00:00:00.000Z' WHERE run_id = ?").run(runId);
  stack.database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, action_id, removal_token) VALUES (?, '2026-12-20', '2026-12-20', 'work', ?, NULL, 'tok-api-1')").run(member, NOW);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1, requester: member, guild: STACK_GUILD_ID, channel, dm: true, run: runId, exp: Math.floor(Date.parse(NOW) / 1_000) + RUN_TOKEN_SECONDS,
  });

  const invokeApi = async (db: D1Database, callId: string, noticeId = "tok-api-1") => {
    const response = await runPrepared(db, prepareAgentTool(new Request("https://tools.test/agent-tools/write/remove_my_time_off", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: JSON.stringify({ noticeId }) }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
  };

  const handler = t.mock.method(awayRemove, "handler");

  const invalidApi = await invokeApi(stack.env.DB, "call-0", "");
  assert.equal(invalidApi.status, 200);
  assert.deepEqual(invalidApi.body, { text: JSON.stringify({ error: AWAY_REMOVE_INVALID_MESSAGE }), isError: false });
  assert.equal(handler.mock.callCount(), 0, "invalid tool API argument must stop before awayRemove.handler");

  const readFail = wrapDatabase(stack.env.DB, { onMemberRead: () => { throw new Error("read down"); } });
  const preCommit = await invokeApi(readFail.db, "call-1");
  assert.equal(preCommit.status, 200);
  assert.deepEqual(preCommit.body, { text: JSON.stringify({ error: AWAY_REMOVE_ACCESS_UNAVAILABLE_MESSAGE }), isError: false });
  assert.equal(handler.mock.callCount(), 1, "tool API pre-commit read fault runs awayRemove.handler once");

  const writeFail = wrapDatabase(stack.env.DB, {
    onAbsenceDelete: async (_q, _c, execute) => {
      await execute();
      throw new Error("ack lost");
    },
  });

  const postDispatch = await invokeApi(writeFail.db, "call-2");
  assert.equal(postDispatch.status, 200);
  assert.deepEqual(postDispatch.body, { text: unconfirmedWrite.text, isError: true });
  assert.equal(requireRow(stack.database, "SELECT COUNT(*) AS n FROM absences WHERE removal_token = 'tok-api-1'", [], countSchema).n, 0);
  assert.equal(handler.mock.callCount(), 2, "tool API post-dispatch fault runs awayRemove.handler once");

  const leaseFail = wrapDatabase(stack.env.DB, { onMemberRead: () => { throw new LeaseLost("closed"); } });
  const closed = await invokeApi(leaseFail.db, "call-3");
  assert.equal(closed.status, 409);
  assert.deepEqual(closed.body, { text: JSON.stringify({ error: "The run is closed." }), isError: true });
  assert.equal(handler.mock.callCount(), 3, "tool API LeaseLost fault runs awayRemove.handler once");
});

test("installer retry after transient read failure succeeds and retry after lost-ack delete stays idempotent", async t => {
  let failReadOnce = true;

  const h1 = createHarness({
    onMemberRead: () => {
      if (failReadOnce) {
        failReadOnce = false;
        throw new Error("transient read");
      }
    },
  });

  t.after(() => h1.close());
  h1.seedAbsence(OWNER, "tok-retry-1", "2026-12-20", "2026-12-20");
  const key1 = await h1.installKey(OWNER);

  assert.equal((await h1.callAddon(key1, "cmd-retry-001", "tok-retry-1")).status, 503);
  assert.equal(h1.commandRowCount(OWNER, "cmd-retry-001"), 0);
  const retried1 = await h1.callAddon(key1, "cmd-retry-001", "tok-retry-1");
  assert.equal(retried1.status, 200);
  assert.equal(decodeAddonReply(await retried1.json()).result, "removed");
  assert.equal(h1.absenceCount(OWNER), 0);

  let loseAckOnce = true;

  const h2 = createHarness({
    onAbsenceDelete: async (_q, _c, execute) => {
      const result = await execute();

      if (loseAckOnce) {
        loseAckOnce = false;
        throw new Error("lost ack");
      }

      return result;
    },
  });

  t.after(() => h2.close());
  h2.seedAbsence(OWNER, "tok-retry-2", "2026-12-21", "2026-12-21");
  const key2 = await h2.installKey(OWNER);

  assert.equal((await h2.callAddon(key2, "cmd-retry-002", "tok-retry-2")).status, 503);
  assert.equal(h2.absenceCount(OWNER), 0);
  assert.equal(h2.commandRow(OWNER, "cmd-retry-002").outcome, "applied");
  const deletesBeforeReplay = h2.deleteCount();
  const retried2 = await h2.callAddon(key2, "cmd-retry-002", "tok-retry-2");
  assert.equal(retried2.status, 200);
  assert.deepEqual(decodeAddonReply(await retried2.json()), removedReply);
  assert.equal(h2.deleteCount(), deletesBeforeReplay, "replay reads the stored applied receipt without dispatching DELETE again");
  assert.equal(h2.absenceCount(OWNER), 0);
});

const AFTER_TAKEOVER = "2026-12-16T18:03:00.000Z";

test("installer lost reply preserves same-date replacement, rejects mismatched digest or member, and distinguishes no-match", async t => {
  let loseAck = true;

  const h = createHarness({
    onAbsenceDelete: async (_q, _c, execute) => {
      const result = await execute();

      if (loseAck) {
        loseAck = false;
        throw new Error("lost batch ack");
      }

      return result;
    },
  });

  t.after(() => h.close());
  h.seedAbsence(OWNER, "tok-old-1", "2026-12-21", "2026-12-21");
  const ownerKey = await h.installKey(OWNER);
  const otherKey = await h.installKey(OTHER);

  assert.equal((await h.callAddon(ownerKey, "cmd-replace-01", "tok-old-1")).status, 503);
  assert.equal(h.absenceCount(OWNER), 0);
  assert.equal(h.commandRow(OWNER, "cmd-replace-01").outcome, "applied");
  assert.equal(h.receiptUpdateCount(), 1, "atomic batch settles once without a second settle update");

  const refiled = await h.callAddonRaw(ownerKey, JSON.stringify({ op: "away", command_id: "cmd-refile-001", from: "2026-12-21", to: "2026-12-21", reason: "travel" }));
  assert.equal(refiled.status, 200);
  assert.equal(h.absenceCount(OWNER), 1);

  const replacement = requireRow(
    h.database,
    "SELECT removal_token FROM absences WHERE member_id = ? AND from_date = '2026-12-21' AND to_date = '2026-12-21'",
    [OWNER],
    Schema.Struct({ removal_token: Schema.String }),
  );

  const deletesBeforeRetry = h.deleteCount();
  const replayed = await h.callAddon(ownerKey, "cmd-replace-01", "tok-old-1");
  assert.equal(replayed.status, 200);
  assert.deepEqual(decodeAddonReply(await replayed.json()), removedReply);
  assert.equal(h.deleteCount(), deletesBeforeRetry);
  assert.equal(h.absenceCount(OWNER), 1, "same-date replacement survives retry of original command");

  const digestConflict = await h.callAddon(ownerKey, "cmd-replace-01", replacement.removal_token);
  assert.equal(digestConflict.status, 200);
  assert.deepEqual(decodeAddonReply(await digestConflict.json()), {
    outcome: "refused", reason: "key_conflict", message: "This command id was used for another command.", event_id: "", result: "",
  });
  assert.equal(h.absenceCount(OWNER), 1, "mismatched digest cannot delete replacement");

  const wrongMember = await h.callAddon(otherKey, "cmd-replace-01", replacement.removal_token);
  assert.equal(wrongMember.status, 200);
  assert.deepEqual(decodeAddonReply(await wrongMember.json()), {
    outcome: "refused", reason: "not_found", message: "That is not one of your open away notices.", event_id: "", result: "",
  });
  assert.equal(h.absenceCount(OWNER), 1, "other member key cannot delete owner replacement or claim owner receipt");
  assert.equal(h.commandRow(OWNER, "cmd-replace-01").outcome, "applied");

  const genuineMiss = await h.callAddon(ownerKey, "cmd-miss-00001", "tok-does-not-exist");
  assert.equal(genuineMiss.status, 200);
  assert.deepEqual(decodeAddonReply(await genuineMiss.json()), {
    outcome: "refused", reason: "not_found", message: "That is not one of your open away notices.", event_id: "", result: "",
  });
  assert.equal(h.commandRow(OWNER, "cmd-miss-00001").outcome, "refused");
  assert.equal(h.commandRow(OWNER, "cmd-miss-00001").reason, "not_found");

  const legacyId = h.seedAbsence(OWNER, null, "2026-12-22", "2026-12-22");
  loseAck = true;
  assert.equal((await h.callAddon(ownerKey, "cmd-legacy-001", `legacy-${legacyId}`)).status, 503);
  h.database.prepare(
    "INSERT INTO absences (id, member_id, from_date, to_date, reason_class, created_at, action_id, removal_token) VALUES (?, ?, '2026-12-22', '2026-12-22', 'family', ?, NULL, NULL)",
  ).run(legacyId, OWNER, NOW);
  const legacyReplay = await h.callAddon(ownerKey, "cmd-legacy-001", `legacy-${legacyId}`);
  assert.equal(legacyReplay.status, 200);
  assert.equal(decodeAddonReply(await legacyReplay.json()).result, "removed");
  assert.equal(
    requireRow(h.database, "SELECT COUNT(*) AS n FROM absences WHERE id = ? AND reason_class = 'family'", [legacyId], countSchema).n,
    1,
    "reused legacy rowid replacement survives lost-ack retry",
  );
});

test("receipt update failure rolls back absence deletion atomically", async t => {
  const h = createHarness();
  t.after(() => h.close());
  h.seedAbsence(OWNER, "tok-rollback", "2026-12-23", "2026-12-23");
  const ownerKey = await h.installKey(OWNER);

  h.database.exec(`
    CREATE TRIGGER fail_calendar_receipt_update
    BEFORE UPDATE ON addon_calendar_commands
    WHEN NEW.outcome = 'applied'
    BEGIN
      SELECT RAISE(ABORT, 'receipt update failed');
    END;
  `);

  const response = await h.callAddon(ownerKey, "cmd-rollback-1", "tok-rollback");
  assert.equal(response.status, 503);
  assert.equal(h.absenceCount(OWNER), 1, "absence delete rolls back when receipt settlement fails");
  assert.equal(h.commandRowCount(OWNER, "cmd-rollback-1"), 0, "pending claim is released after rolled-back batch");
});

test("stale installer worker cannot delete or settle after takeover while pending or after settlement", async t => {
  const firstEntered = deferred();
  const secondEntered = deferred();
  const firstRelease = deferred();
  const secondRelease = deferred();
  let attempt = 0;

  const h = createHarness({
    onAbsenceDelete: async (_q, _c, execute) => {
      attempt += 1;

      if (attempt === 1) {
        firstEntered.resolve();
        await firstRelease.promise;
      } else if (attempt === 2) {
        secondEntered.resolve();
        await secondRelease.promise;
      }

      return execute();
    },
  });

  t.after(() => h.close());
  h.seedAbsence(OWNER, "tok-takeover-1", "2026-12-24", "2026-12-24");
  const ownerKey = await h.installKey(OWNER);

  const stale = h.callAddon(ownerKey, "cmd-takeover-1", "tok-takeover-1", NOW);
  await firstEntered.promise;
  const firstClaim = h.commandRow(OWNER, "cmd-takeover-1");
  assert.equal(firstClaim.outcome, "pending");

  const owner = h.callAddon(ownerKey, "cmd-takeover-1", "tok-takeover-1", AFTER_TAKEOVER);
  await secondEntered.promise;
  const secondClaim = h.commandRow(OWNER, "cmd-takeover-1");
  assert.equal(secondClaim.outcome, "pending");
  assert.notEqual(secondClaim.reason, firstClaim.reason);
  assert.equal(secondClaim.created_at, AFTER_TAKEOVER);

  firstRelease.resolve();
  const staleResponse = await stale;
  assert.equal(staleResponse.status, 503, "stale worker gets retryable while takeover claim is pending");
  assert.equal(h.absenceCount(OWNER), 1, "stale worker must not delete absence after takeover");
  assert.deepEqual(h.commandRow(OWNER, "cmd-takeover-1"), secondClaim, "stale worker must not alter takeover claim");

  secondRelease.resolve();
  const ownerResponse = await owner;
  assert.equal(ownerResponse.status, 200);
  assert.deepEqual(decodeAddonReply(await ownerResponse.json()), removedReply);
  assert.equal(h.absenceCount(OWNER), 0);
  assert.equal(h.commandRow(OWNER, "cmd-takeover-1").outcome, "applied");

  const staleDoneEntered = deferred();
  const staleDoneRelease = deferred();
  let settledAttempt = 0;

  const h2 = createHarness({
    onAbsenceDelete: async (_q, _c, execute) => {
      settledAttempt += 1;

      if (settledAttempt === 1) {
        staleDoneEntered.resolve();
        await staleDoneRelease.promise;
      }

      return execute();
    },
  });

  t.after(() => h2.close());
  const legacyId = h2.seedAbsence(OWNER, null, "2026-12-25", "2026-12-25");
  const key2 = await h2.installKey(OWNER);

  const stale2 = h2.callAddon(key2, "cmd-takeover-2", `legacy-${legacyId}`, NOW);
  await staleDoneEntered.promise;
  const winner = await h2.callAddon(key2, "cmd-takeover-2", `legacy-${legacyId}`, AFTER_TAKEOVER);
  assert.equal(winner.status, 200);
  assert.equal(decodeAddonReply(await winner.json()).result, "removed");
  const settledRow = h2.commandRow(OWNER, "cmd-takeover-2");

  h2.database.prepare(
    "INSERT INTO absences (id, member_id, from_date, to_date, reason_class, created_at, action_id, removal_token) VALUES (?, ?, '2026-12-25', '2026-12-25', 'travel', ?, NULL, NULL)",
  ).run(legacyId, OWNER, AFTER_TAKEOVER);

  staleDoneRelease.resolve();
  const stale2Response = await stale2;
  assert.equal(stale2Response.status, 200);
  assert.deepEqual(decodeAddonReply(await stale2Response.json()), removedReply);
  assert.deepEqual(h2.commandRow(OWNER, "cmd-takeover-2"), settledRow);
  assert.equal(h2.absenceCount(OWNER), 1, "stale worker cannot delete replacement after winner settled");
});

for (const fault of ["missing batch", "prepare"] as const) {
  test(`away removal reports unavailable evidence before dispatch on ${fault}`, async t => {
    const h = createHarness();

    t.after(() => h.close());
    h.seedAbsence(OWNER, "tok-prepare", "2026-12-26", "2026-12-26");
    let sent = false;

    const db: D1Database = { prepare: query => h.d1.prepare(query) };

    if (fault === "prepare") {
      db.prepare = query => {
        if (query.includes("DELETE FROM absences")) throw new Error("prepare failed");

        return h.d1.prepare(query);
      };

      db.batch = async () => {
        sent = true;

        return [];
      };
    }

    const result = await runTestEffect({ DB: db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-prepare", source: "chat" }));

    assert.equal(sent, false);
    assert.equal(h.absenceCount(OWNER), 1);
    assert.equal(result.kind, "unavailable_evidence");
  });
}

test("awayRemove does not run a second member pre-read before DELETE or misclassify a second read fault as unknown_commit", async t => {
  const h = createHarness({
    onMemberRead: (_query, count) => {
      if (count >= 2) throw new Error("unexpected second member read");
    },
  });

  t.after(() => h.close());
  h.seedAbsence(OWNER, "tok-one-read", "2026-12-26", "2026-12-26");

  const applied = await runTestEffect({ DB: h.db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-one-read", source: "chat" }));
  assert.equal(applied.kind, "applied");
  assert.equal(applied.decision.outcome, "removed");
  assert.equal(h.memberReadCount(), 1, "runAwayRemove reads the member once before DELETE");
  assert.equal(h.absenceCount(OWNER), 0);

  const missing = createHarness({
    onMemberRead: (_query, count) => {
      if (count >= 2) throw new Error("unexpected second member read on miss");
    },
  });

  t.after(() => missing.close());
  const notFound = await runTestEffect({ DB: missing.db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-absent", source: "chat" }));
  assert.equal(notFound.kind, "refused");
  assert.equal(notFound.decision.reason, "not_found");
  assert.equal(missing.memberReadCount(), 1);

  const coreOnly = createHarness({
    onMemberRead: () => { throw new Error("core awayRemove must not pre-read members separately"); },
  });

  t.after(() => coreOnly.close());
  coreOnly.seedAbsence(OWNER, "tok-core-1", "2026-12-26", "2026-12-26");
  coreOnly.seedAbsence(PLAIN, "tok-plain-1", "2026-12-26", "2026-12-26");
  coreOnly.seedAbsence(FORMER, "tok-former-1", "2026-12-26", "2026-12-26");
  assert.equal(await runTestEffect(coreOnly.db, awayRemoveDomain({ member_id: PLAIN }, { removalToken: "tok-plain-1" })), "forbidden");
  assert.equal(await runTestEffect(coreOnly.db, awayRemoveDomain({ member_id: FORMER }, { removalToken: "tok-former-1" })), "not_member");
  assert.equal(await runTestEffect(coreOnly.db, awayRemoveDomain({ member_id: OWNER }, { removalToken: "tok-missing" })), "not_found");
  assert.equal(await runTestEffect(coreOnly.db, awayRemoveDomain({ member_id: OWNER }, { removalToken: "tok-core-1" })), "removed");
  assert.equal(coreOnly.memberReadCount(), 0);
  assert.equal(coreOnly.absenceCount(PLAIN), 1);
  assert.equal(coreOnly.absenceCount(FORMER), 1);
  assert.equal(coreOnly.absenceCount(OWNER), 0);
});

test("core awayRemove claim guard rejects every mismatched claim field, non-pending row, wrong op, and missing batch", async t => {
  const h = createHarness();
  t.after(() => h.close());
  h.seedAbsence(OWNER, "tok-guard-1", "2026-12-27", "2026-12-27");
  h.seedAbsence(OTHER, "tok-guard-other", "2026-12-27", "2026-12-27");

  const validClaim = {
    commandId: "cmd-guard-001",
    digest: "digest-valid",
    token: "claim:token-1",
    claimedAt: NOW,
    message: "The away notice is removed.",
  };

  h.database.prepare(
    "INSERT INTO addon_calendar_commands (member_id, command_id, op, digest, outcome, reason, message, event_id, result, created_at) VALUES (?, ?, 'away_remove', ?, 'pending', ?, '', '', '', ?)",
  ).run(OWNER, validClaim.commandId, validClaim.digest, validClaim.token, validClaim.claimedAt);

  const pendingRow = h.commandRow(OWNER, validClaim.commandId);

  for (const [label, actorId, token, claim] of [
    ["wrong member", OTHER, "tok-guard-other", validClaim],
    ["wrong commandId", OWNER, "tok-guard-1", { ...validClaim, commandId: "cmd-guard-999" }],
    ["wrong digest", OWNER, "tok-guard-1", { ...validClaim, digest: "digest-other" }],
    ["wrong token", OWNER, "tok-guard-1", { ...validClaim, token: "claim:token-other" }],
    ["wrong timestamp", OWNER, "tok-guard-1", { ...validClaim, claimedAt: AFTER_TAKEOVER }],
  ] as const) {
    assert.equal(await runTestEffect(h.db, awayRemoveDomain({ member_id: actorId }, { removalToken: token, calendarClaim: claim })), "claim_lost", label);
    assert.equal(h.absenceCount(actorId), 1, label);
    assert.deepEqual(h.commandRow(OWNER, validClaim.commandId), pendingRow, label);
  }

  h.database.prepare("UPDATE addon_calendar_commands SET op = 'signup' WHERE member_id = ? AND command_id = ?").run(OWNER, validClaim.commandId);
  assert.equal(await runTestEffect(h.db, awayRemoveDomain({ member_id: OWNER }, { removalToken: "tok-guard-1", calendarClaim: validClaim })), "claim_lost", "wrong op");
  assert.equal(h.absenceCount(OWNER), 1);

  h.database.prepare("UPDATE addon_calendar_commands SET op = 'away_remove', outcome = 'refused', reason = 'not_found' WHERE member_id = ? AND command_id = ?").run(OWNER, validClaim.commandId);
  assert.equal(await runTestEffect(h.db, awayRemoveDomain({ member_id: OWNER }, { removalToken: "tok-guard-1", calendarClaim: validClaim })), "claim_lost", "already settled");
  assert.equal(h.absenceCount(OWNER), 1);
  assert.equal(h.commandRow(OWNER, validClaim.commandId).outcome, "refused");

  h.database.prepare("UPDATE addon_calendar_commands SET outcome = 'pending', reason = ? WHERE member_id = ? AND command_id = ?").run(validClaim.token, OWNER, validClaim.commandId);

  const noBatchDb: D1Database = { prepare: query => h.d1.prepare(query) };
  await assert.rejects(runTestEffect(noBatchDb, awayRemoveDomain({ member_id: OWNER }, { removalToken: "tok-guard-1", calendarClaim: validClaim })), /batch/u);
  assert.equal(h.absenceCount(OWNER), 1);

  assert.equal(await runTestEffect(h.db, awayRemoveDomain({ member_id: OWNER }, { removalToken: "tok-no-match", calendarClaim: validClaim })), "not_found");
  assert.deepEqual(h.commandRow(OWNER, validClaim.commandId), pendingRow);

  assert.equal(await runTestEffect(h.db, awayRemoveDomain({ member_id: OWNER }, { removalToken: "tok-guard-1", calendarClaim: validClaim })), "removed");
  assert.equal(h.absenceCount(OWNER), 0);
  assert.deepEqual(h.commandRow(OWNER, validClaim.commandId), {
    op: "away_remove",
    digest: validClaim.digest,
    outcome: "applied",
    reason: "",
    message: validClaim.message,
    event_id: "",
    result: "removed",
    created_at: NOW,
  });

  const staleEntered = deferred();
  const staleRelease = deferred();
  let attempt = 0;

  const h2 = createHarness({
    onAbsenceDelete: async (_q, _c, execute) => {
      attempt += 1;

      if (attempt === 1) {
        staleEntered.resolve();
        await staleRelease.promise;
      }

      return execute();
    },
  });

  t.after(() => h2.close());
  h2.seedAbsence(OWNER, "tok-refused-1", "2026-12-28", "2026-12-28");
  const key2 = await h2.installKey(OWNER);

  const stale = h2.callAddon(key2, "cmd-refused-1", "tok-refused-1", NOW);
  await staleEntered.promise;
  h2.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(OWNER);
  const winner = await h2.callAddon(key2, "cmd-refused-1", "tok-refused-1", AFTER_TAKEOVER);
  assert.equal(winner.status, 200);
  assert.deepEqual(decodeAddonReply(await winner.json()), {
    outcome: "refused", reason: "not_allowed", message: "Only raid ranks can manage away notices.", event_id: "", result: "",
  });

  h2.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OWNER);
  staleRelease.resolve();
  const staleReply = await stale;
  assert.equal(staleReply.status, 200);
  assert.deepEqual(decodeAddonReply(await staleReply.json()), {
    outcome: "refused", reason: "not_allowed", message: "Only raid ranks can manage away notices.", event_id: "", result: "",
  });
  assert.equal(h2.absenceCount(OWNER), 1);
  assert.equal(h2.commandRow(OWNER, "cmd-refused-1").outcome, "refused");
});

test("concurrent calls use fresh per-request adapters without sharing failure causes or double-removing", async t => {
  const h = createHarness();
  t.after(() => h.close());
  h.seedAbsence(OWNER, "tok-conc-1", "2026-12-20", "2026-12-20");

  const [first, second] = await Promise.all([
    runTestEffect({ DB: h.d1 }, runAwayRemove({ memberId: OWNER, noticeId: "tok-conc-1", source: "chat" })),
    runTestEffect({ DB: h.d1 }, runAwayRemove({ memberId: OWNER, noticeId: "tok-conc-1", source: "discord" })),
  ]);

  const kinds = [first.kind, second.kind].sort();
  assert.deepEqual(kinds, ["applied", "refused"]);
  assert.equal(h.absenceCount(OWNER), 0);

  const isolatedCause = new Error("isolated failure");
  const failingDb = wrapDatabase(h.d1, { onMemberRead: () => { throw isolatedCause; } }).db;
  h.seedAbsence(OTHER, "tok-conc-2", "2026-12-21", "2026-12-21");

  const [failed, succeeded, noBatch] = await Promise.all([
    runTestEffect({ DB: failingDb }, runAwayRemove({ memberId: OWNER, noticeId: "tok-conc-1", source: "chat" })),
    runTestEffect({ DB: h.d1 }, runAwayRemove({ memberId: OTHER, noticeId: "tok-conc-2", source: "addon" })),
    runTestEffect({ DB: { prepare: query => h.d1.prepare(query) } }, runAwayRemove({ memberId: OWNER, noticeId: "tok-conc-1", source: "discord" })),
  ]);

  assert.equal(failed.kind, "unavailable_evidence");
  assert.ok(failed.cause instanceof D1Failed);
  assert.equal(failed.cause.operation, "member-command.profile");
  assert.equal(failed.cause.cause, isolatedCause);
  assert.equal(succeeded.kind, "applied");
  assert.equal(noBatch.kind, "unavailable_evidence");
  assert.equal(noBatch.decision.reason, "binding");
  assert.equal("cause" in noBatch, false);
  assert.equal(h.absenceCount(OTHER), 0);

  await assert.rejects(runTestEffect({ DB: h.d1 }, runAwayRemove({ memberId: " ", noticeId: "tok-conc-1", source: "chat" })), /empty/u);
});

test("bot source keeps awayRemove dispatch inside away-remove-action and removes the evaluateAwayRemove bypass", () => {
  const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
  const files = collectTsFiles(srcRoot);

  assert.deepEqual(findRemoveDispatches(files), [
    { path: "away-remove-action.ts", count: 2 },
    { path: "domain/member-commands.ts", count: 1 },
  ]);

  for (const file of ["agent-away.ts", "addon-calendar.ts", "member-commands.ts"]) {
    const source = stripComments(readFileSync(join(srcRoot, file), "utf8"));

    assert.equal(/\.awayRemove\s*\(/u.test(source), false, `${file} must not call awayRemove directly`);
    assert.match(source, /\brunAwayRemove\b/u, `${file} must route through runAwayRemove`);
  }

  const adapterCode = stripComments(readFileSync(join(srcRoot, "away-remove-action.ts"), "utf8"));

  assert.equal(/\b(?:evaluateAwayRemove|AwayRemoveRuntime|AwayRemoveProblem|tryStep|AsyncStep|runSync|runFork)\b/u.test(adapterCode), false);
  assert.equal(/\bEffect\.runPromise\b/u.test(adapterCode), false);
  assert.match(adapterCode, /\bawayRemove\b/u);
  assert.match(adapterCode, /\brun\s*\(\s*awayRemove\b/u);
  assert.match(adapterCode, /\bAwayRemoveRequest\b/u);
  assert.match(adapterCode, /\bAwayRemoveAccess\b/u);

  const capabilityCode = stripComments(readFileSync(join(srcRoot, "capabilities/away-remove.ts"), "utf8"));

  assert.equal(/away-remove-action|createMemberCommandsData|bot-run-state|\b(?:evaluateAwayRemove|AwayRemoveRuntime|AwayRemoveProblem|decideAwayRemove|decodeUnknownEffect)\b/u.test(capabilityCode), false);
  assert.equal(/from "zod"|\.\/action\.ts/u.test(capabilityCode), false);
  assert.equal(/\b(?:removeMyTimeOffAction|serviceAction)\b/u.test(readFileSync(join(srcRoot, "capabilities/away.ts"), "utf8")), false);

});

test("production entrypoints run awayRemove.handler once, skip it on invalid input, and preserve fault and claim_lost behavior", async t => {
  const handler = t.mock.method(awayRemove, "handler");
  let expectedCalls = 0;

  const expectCalls = (delta: number, label: string) => {
    expectedCalls += delta;
    assert.equal(handler.mock.callCount(), expectedCalls, label);
  };

  const h = createHarness();

  t.after(() => h.close());
  h.seedAbsence(OWNER, "tok-hc-direct", "2026-12-20", "2026-12-20");
  h.seedAbsence(OWNER, "tok-hc-claim", "2026-12-21", "2026-12-21");
  h.seedAbsence(OWNER, "tok-hc-chat", "2026-12-22", "2026-12-22");
  h.seedAbsence(OWNER, "tok-hc-discord", "2026-12-23", "2026-12-23");
  h.seedAbsence(OWNER, "tok-hc-addon", "2026-12-24", "2026-12-24");

  const direct = await runTestEffect({ DB: h.db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-hc-direct", source: "chat" }));

  assert.equal(direct.kind, "applied");
  expectCalls(1, "direct runAwayRemove must invoke awayRemove.handler once");

  const readsBeforeInvalid = h.memberReadCount();
  const deletesBeforeInvalid = h.deleteCount();

  for (const noticeId of ["", "x".repeat(41)]) {
    const invalid = await runTestEffect({ DB: h.db }, runAwayRemove({ memberId: " ", noticeId, source: "discord" }));

    assert.equal(invalid.kind, "invalid");
  }

  assert.equal(h.memberReadCount(), readsBeforeInvalid);
  assert.equal(h.deleteCount(), deletesBeforeInvalid);
  expectCalls(0, "invalid direct noticeId must stop before awayRemove.handler");

  await assert.rejects(runTestEffect({ DB: h.db }, runAwayRemove({ memberId: " ", noticeId: "tok-hc-claim", source: "chat" })), /memberId must not be empty/u);
  assert.equal(h.memberReadCount(), readsBeforeInvalid);
  expectCalls(1, "blank memberId with valid noticeId enters handler before authorize dies");

  for (const [memberId, reason] of [
    [PLAIN, "forbidden"],
    [FORMER, "not_member"],
    [OTHER, "not_found"],
  ] as const) {
    const refused = await runTestEffect({ DB: h.db }, runAwayRemove({ memberId, noticeId: "tok-hc-claim", source: "chat" }));

    assert.equal(refused.kind, "refused");
    assert.equal(refused.decision.reason, reason);
  }

  expectCalls(3, "direct refusals each invoke awayRemove.handler once");

  h.database.prepare(
    "INSERT INTO addon_calendar_commands (member_id, command_id, op, digest, outcome, reason, message, event_id, result, created_at) VALUES (?, 'cmd-hc-stale', 'away_remove', 'dig-hc', 'pending', 'claim:winner', '', '', '', ?)",
  ).run(OWNER, NOW);

  const staleDirect = await runTestEffect({ DB: h.db }, runAwayRemove({
    memberId: OWNER,
    noticeId: "tok-hc-claim",
    source: "addon",
    calendarClaim: { commandId: "cmd-hc-stale", digest: "dig-hc", token: "claim:stale", claimedAt: NOW, message: "The away notice is removed." },
  }));

  assert.deepEqual(staleDirect, { kind: "claim_lost" });
  assert.equal(h.commandRow(OWNER, "cmd-hc-stale").reason, "claim:winner");
  assert.equal(h.absenceCount(OWNER), 4);
  expectCalls(1, "direct claim_lost invokes awayRemove.handler once");

  const readCause = new Error("exact read cause");

  const readFault = await runTestEffect({ DB: wrapDatabase(h.d1, { onMemberRead: () => { throw readCause; } }).db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-hc-claim", source: "chat" }));

  assert.equal(readFault.kind, "unavailable_evidence");
  assert.equal(readFault.decision.reason, "access");
  assert.ok(readFault.cause instanceof D1Failed);
  assert.equal(readFault.cause.operation, "member-command.profile");
  assert.equal(readFault.cause.cause, readCause);
  expectCalls(1, "read fault preserves exact cause and invokes handler once");

  const bindingFault = await runTestEffect({ DB: { prepare: query => h.d1.prepare(query) } }, runAwayRemove({ memberId: OWNER, noticeId: "tok-hc-claim", source: "chat" }));

  assert.equal(bindingFault.kind, "unavailable_evidence");
  assert.equal(bindingFault.decision.reason, "binding");
  assert.equal("cause" in bindingFault, false);
  expectCalls(1, "missing batch binding omits cause and invokes handler once");

  const prepareCause = new Error("exact prepare cause");
  let batchCalledOnPrepare = false;

  const prepareFault = await runTestEffect({
      DB: {
        prepare: query => {
          if (query.includes("DELETE FROM absences")) throw prepareCause;

          return h.d1.prepare(query);
        },
        batch: async () => {
          batchCalledOnPrepare = true;

          return [];
        },
      },
    }, runAwayRemove({ memberId: OWNER, noticeId: "tok-hc-claim", source: "chat" }));

  assert.equal(batchCalledOnPrepare, false);
  assert.equal(prepareFault.kind, "unavailable_evidence");
  assert.equal(prepareFault.decision.reason, "prepare");
  assert.ok(prepareFault.cause instanceof D1Failed);
  assert.equal(prepareFault.cause.operation, "member-command.awayRemove");
  assert.equal(prepareFault.cause.cause, prepareCause);
  expectCalls(1, "prepare fault stays pre-dispatch, preserves cause, and invokes handler once");

  const writeCause = new Error("exact write cause");

  const writeFault = await runTestEffect({ DB: wrapDatabase(h.d1, { onAbsenceDelete: async () => { throw writeCause; } }).db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-hc-claim", source: "chat" }));

  assert.equal(writeFault.kind, "unknown_commit");
  assert.equal(writeFault.decision.message, AWAY_REMOVE_UNKNOWN_COMMIT_MESSAGE);
  assert.ok(writeFault.cause instanceof D1Failed);
  assert.equal(writeFault.cause.operation, "member-command.awayRemove");
  assert.equal(writeFault.cause.cause, writeCause);
  expectCalls(1, "post-dispatch fault returns unknown_commit, preserves cause, and invokes handler once");

  const leaseRead = new LeaseLost("exact lease read");
  const leaseDelete = new LeaseLost("exact lease delete");

  await assert.rejects(
    runTestEffect({ DB: wrapDatabase(h.d1, { onMemberRead: () => { throw leaseRead; } }).db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-hc-claim", source: "chat" })),
    error => error === leaseRead,
  );
  await assert.rejects(
    runTestEffect({ DB: wrapDatabase(h.d1, { onAbsenceDelete: async () => { throw leaseDelete; } }).db }, runAwayRemove({ memberId: OWNER, noticeId: "tok-hc-claim", source: "chat" })),
    error => error === leaseDelete,
  );
  expectCalls(2, "LeaseLost propagates untouched after handler entry");

  for (const raw of [
    JSON.stringify({ noticeId: "" }),
    JSON.stringify({ noticeId: "x".repeat(41) }),
    JSON.stringify({ noticeId: "tok-hc-chat", memberId: OTHER }),
    JSON.stringify({ noticeId: "tok-hc-chat", source: "addon" }),
    "{bad",
    "null",
    "[]",
  ]) {
    assert.deepEqual(Schema.decodeUnknownSync(chatResultSchema)(JSON.parse(await h.chatToolOf(OWNER).run(raw))), { error: AWAY_REMOVE_INVALID_MESSAGE });
  }

  expectCalls(0, "invalid chat tool arguments stop before awayRemove.handler");

  assert.deepEqual(await h.callChat(OTHER, "tok-hc-chat"), {
    outcome: "not_found",
    message: "That is not one of the caller's open notices, or it is gone already. Read my_time_off again. Nothing was changed.",
  });
  assert.deepEqual(await h.callChat(PLAIN, "tok-hc-chat"), {
    outcome: "forbidden",
    message: "Only raid ranks can manage away notices. Nothing was changed.",
  });
  assert.deepEqual(await h.callChat(FORMER, "tok-hc-chat"), {
    outcome: "not_member",
    message: "Only active members can manage away notices. Nothing was changed.",
  });
  assert.deepEqual(await h.callChat(OWNER, "tok-hc-chat"), {
    outcome: "removed",
    message: "Saved. The notice is removed.",
  });
  expectCalls(4, "chat path runs awayRemove.handler once per valid call");

  const signed = await signCommandId("member", "remove", "tok-hc-discord", SECRET);
  const tampered = `${signed.slice(0, -1)}${signed.endsWith("A") ? "B" : "A"}`;
  const wrongSecret = await signCommandId("member", "remove", "tok-hc-discord", `${SECRET}-other`);
  const wrongScope = await signCommandId("raid", "remove", "tok-hc-discord", SECRET);

  assert.equal(await h.interact(OWNER, tampered), null);
  assert.equal(await h.interact(OWNER, wrongSecret), null);
  assert.equal(await h.interact(OWNER, wrongScope), null);
  assert.equal(await h.interact(OWNER, "invalid"), null);
  assert.equal(await h.interact(OWNER, signed, 5), null);

  const readsBeforeSignedInvalid = h.memberReadCount();
  const signedLong = await h.interact(OWNER, await signRawRemoveRef("x".repeat(41)));

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await signedLong?.json()).data.content, "That away notice was already removed.");
  assert.equal(h.memberReadCount(), readsBeforeSignedInvalid);
  expectCalls(0, "invalid or rejected Discord controls stop before awayRemove.handler");

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.interact(PLAIN, signed))?.json()).data.content, "Only raid ranks can manage away notices.");
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.interact(OWNER, signed))?.json()).data.content, "Away notice removed.");
  expectCalls(2, "valid Discord controls run awayRemove.handler once each");

  const ownerKey = await h.installKey(OWNER);

  for (const raw of [
    JSON.stringify({ op: "away_remove", command_id: "cmd-hc-bad-1", notice_id: "" }),
    JSON.stringify({ op: "away_remove", command_id: "cmd-hc-bad-2", notice_id: "x".repeat(41) }),
    JSON.stringify({ op: "away_remove", command_id: "cmd-hc-bad-3" }),
    "{bad",
  ]) {
    assert.equal((await h.callAddonRaw(ownerKey, raw)).status, 400);
  }

  expectCalls(0, "invalid installer bodies stop before awayRemove.handler");

  const addonFirst = await h.callAddon(ownerKey, "cmd-hc-ok-01", "tok-hc-addon");

  assert.equal(addonFirst.status, 200);
  assert.equal(decodeAddonReply(await addonFirst.json()).result, "removed");
  expectCalls(1, "valid installer removal runs awayRemove.handler once");

  const deletesBeforeReplay = h.deleteCount();
  const addonReplay = await h.callAddon(ownerKey, "cmd-hc-ok-01", "tok-hc-addon");
  const addonConflict = await h.callAddon(ownerKey, "cmd-hc-ok-01", "tok-hc-claim");

  assert.equal(addonReplay.status, 200);
  assert.equal(decodeAddonReply(await addonReplay.json()).result, "removed");
  assert.equal(addonConflict.status, 200);
  assert.equal(decodeAddonReply(await addonConflict.json()).reason, "key_conflict");
  assert.equal(h.deleteCount(), deletesBeforeReplay);
  expectCalls(0, "installer receipt replay and key_conflict skip awayRemove.handler");

  const readFailH = createHarness({ onMemberRead: () => { throw readCause; } });

  t.after(() => readFailH.close());
  readFailH.seedAbsence(OWNER, "tok-hc-rf", "2026-12-25", "2026-12-25");
  const rfSigned = await signCommandId("member", "remove", "tok-hc-rf", SECRET);
  const rfKey = await readFailH.installKey(OWNER);

  assert.deepEqual(await readFailH.callChat(OWNER, "tok-hc-rf"), { error: AWAY_REMOVE_ACCESS_UNAVAILABLE_MESSAGE });
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await readFailH.interact(OWNER, rfSigned))?.json()).data.content, "The bot didn't get an answer. Try again in a minute.");
  assert.equal((await readFailH.callAddon(rfKey, "cmd-hc-rf-01", "tok-hc-rf")).status, 503);
  assert.equal(readFailH.commandRowCount(OWNER, "cmd-hc-rf-01"), 0);
  expectCalls(3, "read faults across chat, Discord, and installer each run awayRemove.handler once");

  let loseAck = true;

  const writeFailH = createHarness({
    onAbsenceDelete: async (_q, _c, execute) => {
      if (loseAck) {
        await execute();
        loseAck = false;
        throw writeCause;
      }

      throw writeCause;
    },
  });

  t.after(() => writeFailH.close());
  writeFailH.seedAbsence(OWNER, "tok-hc-wf-addon", "2026-12-26", "2026-12-26");
  writeFailH.seedAbsence(OWNER, "tok-hc-wf-other", "2026-12-27", "2026-12-27");
  const wfKey = await writeFailH.installKey(OWNER);
  const wfSigned = await signCommandId("member", "remove", "tok-hc-wf-other", SECRET);

  assert.equal((await writeFailH.callAddon(wfKey, "cmd-hc-wf-01", "tok-hc-wf-addon")).status, 503);
  expectCalls(1, "installer lost-ack fault runs awayRemove.handler once");
  assert.equal(decodeAddonReply(await (await writeFailH.callAddon(wfKey, "cmd-hc-wf-01", "tok-hc-wf-addon")).json()).result, "removed");
  expectCalls(0, "installer retry after lost-ack reads stored receipt without re-running handler");
  await assert.rejects(writeFailH.chatToolOf(OWNER).run(JSON.stringify({ noticeId: "tok-hc-wf-other" })), error => error === writeCause);
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await writeFailH.interact(OWNER, wfSigned))?.json()).data.content, AWAY_REMOVE_UNKNOWN_COMMIT_MESSAGE);
  expectCalls(2, "chat and Discord write faults each run awayRemove.handler once");

  const firstEntered = deferred();
  const secondEntered = deferred();
  const firstRelease = deferred();
  const secondRelease = deferred();
  let takeoverAttempt = 0;

  const takeoverH = createHarness({
    onAbsenceDelete: async (_q, _c, execute) => {
      takeoverAttempt += 1;

      if (takeoverAttempt === 1) {
        firstEntered.resolve();
        await firstRelease.promise;
      } else if (takeoverAttempt === 2) {
        secondEntered.resolve();
        await secondRelease.promise;
      }

      return execute();
    },
  });

  t.after(() => takeoverH.close());
  takeoverH.seedAbsence(OWNER, "tok-hc-take", "2026-12-28", "2026-12-28");
  const takeKey = await takeoverH.installKey(OWNER);
  const staleReq = takeoverH.callAddon(takeKey, "cmd-hc-take", "tok-hc-take", NOW);

  await firstEntered.promise;
  expectCalls(1, "the first installer request enters the removal handler");

  const pending = takeoverH.commandRow(OWNER, "cmd-hc-take");
  const duplicate = await takeoverH.callAddon(takeKey, "cmd-hc-take", "tok-hc-take", NOW);

  assert.equal(duplicate.status, 503);
  assert.deepEqual(await duplicate.json(), { error: "retryable" });
  assert.deepEqual(takeoverH.commandRow(OWNER, "cmd-hc-take"), pending);
  assert.equal(takeoverH.absenceCount(OWNER), 1);
  expectCalls(0, "a duplicate request with a fresh pending claim skips the handler");

  const winnerReq = takeoverH.callAddon(takeKey, "cmd-hc-take", "tok-hc-take", AFTER_TAKEOVER);

  await secondEntered.promise;
  firstRelease.resolve();
  assert.equal((await staleReq).status, 503);
  assert.equal(takeoverH.absenceCount(OWNER), 1);
  secondRelease.resolve();
  assert.equal(decodeAddonReply(await (await winnerReq).json()).result, "removed");
  assert.equal(takeoverH.absenceCount(OWNER), 0);
  expectCalls(1, "the winner enters the handler once after the first claim expires");

  const leaseH = createHarness({ onMemberRead: () => { throw leaseRead; } });

  t.after(() => leaseH.close());
  leaseH.seedAbsence(OWNER, "tok-hc-lease", "2026-12-29", "2026-12-29");
  const lSigned = await signCommandId("member", "remove", "tok-hc-lease", SECRET);

  await assert.rejects(leaseH.chatToolOf(OWNER).run(JSON.stringify({ noticeId: "tok-hc-lease" })), error => error === leaseRead);
  await assert.rejects(leaseH.interact(OWNER, lSigned), error => error === leaseRead);
  expectCalls(2, "chat and Discord LeaseLost each run awayRemove.handler once");
});

test("awayRemoveContract pins cached parameters, Unicode code-point limits, strict keys, and installer validation", async t => {
  const descriptor = Object.getOwnPropertyDescriptor(removeMyTimeOffContract, "parameters");

  assert.ok(Predicate.isFunction(descriptor?.get), "awayRemoveContract parameters must remain a lazy getter");
  const first = removeMyTimeOffContract.parameters;

  assert.equal(first, removeMyTimeOffContract.parameters);
  const definitionCache = new WeakMap<Contract, ReturnType<typeof toolDefinition>>();
  const definition = toolDefinition(removeMyTimeOffContract, definitionCache);

  assert.equal(definition, toolDefinition(removeMyTimeOffContract, definitionCache));
  assert.deepEqual(agentToolDefinitions("member").find(entry => entry.function.name === "remove_my_time_off")?.function.parameters, first);
  assert.deepEqual(agentToolDefinitions("officer").find(entry => entry.function.name === "remove_my_time_off")?.function.parameters, first);

  const ascii40 = "a".repeat(40);
  const emoji40 = "😀".repeat(40);
  const emoji41 = "😀".repeat(41);
  const combining40 = "e\u0301".repeat(20);
  const combining42 = "e\u0301".repeat(21);
  const protoInput: Schema.Json = JSON.parse('{"noticeId":"tok-1","__proto__":{}}');
  const inheritedInput: Schema.Json = Object.assign(Object.create({ extra: 1 }), { noticeId: "tok-1" });
  const seen: string[] = [];

  const services = Context.make(AwayRemoveRequest, { source: "chat" }).pipe(
    Context.add(AwayRemoveAccess, {
      authorize: request => {
        seen.push(request.noticeId);

        return Effect.succeed({
          memberId: OWNER,
          rank: "raider",
          remove: () => Effect.succeed("removed"),
        });
      },
    }),
  );

  const acceptedIds = [ascii40, emoji40, combining40];

  for (const noticeId of acceptedIds) {
    const projected = await projection(awayRemove)({ noticeId }, services);

    assert.ok(Result.isSuccess(projected) && projected.success.value.outcome === "removed");
    assert.equal(projected.success.value.noticeId, noticeId);
  }

  for (const invalid of [{ noticeId: emoji41 }, { noticeId: combining42 }, protoInput, inheritedInput] as const) {
    const failed = await run(awayRemove, invalid, services);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
  }

  assert.deepEqual(seen, acceptedIds);

  const h = createHarness();

  t.after(() => h.close());
  const key = await h.installKey(OWNER);
  const handler = t.mock.method(awayRemove, "handler");

  for (const raw of [
    JSON.stringify({ op: "away_remove", command_id: "cmd-cp-bad-01", notice_id: emoji41 }),
    JSON.stringify({ op: "away_remove", command_id: "cmd-cp-bad-02", notice_id: combining42 }),
    JSON.stringify({ op: "away_remove", command_id: "cmd-cp-bad-03", notice_id: "tok", extra: 1 }),
    '{"op":"away_remove","command_id":"cmd-cp-bad-04","notice_id":"tok","__proto__":{}}',
  ]) {
    assert.equal((await h.callAddonRaw(key, raw)).status, 400, raw);
  }

  assert.equal(handler.mock.callCount(), 0);
  const okAddon = await h.callAddon(key, "cmd-cp-ok-001", emoji40);

  assert.equal(okAddon.status, 200);
  assert.equal(decodeAddonReply(await okAddon.json()).reason, "not_found");
  assert.equal(handler.mock.callCount(), 1);
});
