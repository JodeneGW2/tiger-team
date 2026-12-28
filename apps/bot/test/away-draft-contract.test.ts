import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { awayConfirm, awayCreate } from "../src/domain/member-commands.ts";
import { D1Failed } from "../src/stores/d1.ts";
import type { AwayDraftResult } from "../src/stores/member-command-store.ts";
import { confirmInstallRequest, pollInstallRequest, startInstallRequest } from "../src/domain/addon-sync.ts";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { handleCalendarRequest } from "../src/addon-calendar.ts";
import { runAwayDraftCreate, runAwayDraftEdit, runAwayDraftGet, type AwayDraftCreateActionRequest } from "../src/away-draft-action.ts";
import { runAwayFile } from "../src/away-file-action.ts";
import { projectAwayFiled } from "../src/away-notice.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import {
  AWAY_DRAFT_ACCESS_UNAVAILABLE_MESSAGE,
  AWAY_DRAFT_EXPIRED_MESSAGE,
  AWAY_DRAFT_FORBIDDEN_MESSAGE,
  AWAY_DRAFT_INVALID_DATES_MESSAGE,
  AWAY_DRAFT_INVALID_REASON_MESSAGE,
  AWAY_DRAFT_NOT_FOUND_MESSAGE,
  AWAY_DRAFT_NOT_MEMBER_MESSAGE,
  AWAY_DRAFT_SOURCES,
  AWAY_DRAFT_UNAVAILABLE_MESSAGE,
  AWAY_DRAFT_UNKNOWN_COMMIT_MESSAGE,
  AwayDraftAccess,
  AwayDraftCommitUnknown,
  AwayDraftEvidenceUnavailable,
  AwayDraftRequest,
  awayDraftCreate,
  awayDraftCreateContract,
  awayDraftEdit,
  awayDraftEditContract,
  awayDraftGet,
  awayDraftGetContract,
  type AuthorizedAwayDraft,
  type AwayDraftAccessRequest,
  type AwayDraftReadFailure,
  type AwayDraftSource,
  type AwayDraftWriteFailure,
} from "../src/capabilities/away-draft.ts";
import { AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE } from "../src/capabilities/away-file.ts";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import { signCommandId, type CommandContext } from "../src/command-context.ts";
import { addonReplySchema, awayCalendar, discordTransport as transport, GUILD_ID, seedAwayMembers } from "./away-contract-fixture.ts";
import type { Env } from "../src/index.ts";
import { handleMemberCommand, prepareMemberComponent } from "../src/member-commands.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { deferred } from "./away-fixture.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runPrepared, invokeCapability as invoke, runCapability as run } from "./run-effect.ts";

const NOW = "2026-12-16T18:00:00.000Z";

const BEFORE_EXPIRY = "2026-12-16T18:14:59.999Z";

const AT_EXPIRY = "2026-12-16T18:15:00.000Z";

const SECRET = "synthetic-away-draft-secret-32-chars-minimum";

const OWNER = "410000000000000001";

const OTHER = "410000000000000002";

const PLAIN = "410000000000000003";

const FORMER = "410000000000000004";

const UNKNOWN = "499999999999999999";

const SAMPLE_DRAFT = {
  id: "draft00000000001",
  fromDate: "2026-12-20",
  toDate: "2026-12-21",
  reasonClass: "work" as const,
  expiresAt: AT_EXPIRY,
};

const countSchema = Schema.Struct({ n: Schema.Finite });

const buttonSchema = Schema.Struct({
  type: Schema.Literal(2),
  style: Schema.Finite,
  label: Schema.String,
  custom_id: Schema.String,
});

const buttonRowSchema = Schema.Struct({
  type: Schema.Literal(1),
  components: Schema.Array(buttonSchema),
});

const discordReplySchema = Schema.Struct({
  type: Schema.Literal(4),
  data: Schema.Struct({
    content: Schema.String,
    flags: Schema.Literal(64),
    allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String).check(Schema.isMaxLength(0)) }),
    components: Schema.optional(Schema.Array(buttonRowSchema)),
  }),
});

const modalInputSchema = Schema.Struct({
  type: Schema.Literal(4),
  custom_id: Schema.String,
  style: Schema.Literals([1, 2]),
  label: Schema.String,
  required: Schema.Boolean,
  value: Schema.optional(Schema.String),
  placeholder: Schema.optional(Schema.String),
  max_length: Schema.optional(Schema.Finite),
});

const discordModalSchema = Schema.Struct({
  type: Schema.Literal(9),
  data: Schema.Struct({
    custom_id: Schema.String,
    title: Schema.String,
    components: Schema.Array(Schema.Struct({
      type: Schema.Literal(1),
      components: Schema.Array(modalInputSchema),
    })),
  }),
});

interface DbHooks {
  readonly onPrepare?: (query: string) => void;
  readonly onBind?: (query: string, values: readonly D1Value[]) => void;
  readonly onMemberRead?: (count: number) => void;
  readonly hideAfterEdit?: boolean;
  readonly onDraftRead?: (count: number) => void;
  readonly onDraftInsert?: (run: () => Promise<D1Result>) => Promise<D1Result>;
  readonly onDraftEdit?: (run: () => Promise<D1Result>) => Promise<D1Result>;
  readonly omitBatch?: boolean;
}

function wrapDatabase(base: D1Database, hooks: DbHooks) {
  const rawStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  let memberReads = 0;
  let draftReads = 0;
  let draftInserts = 0;
  let draftEdits = 0;

  const isMemberProfile = (query: string) => query.includes("FROM members") && query.includes("survey_optout");

  const isDraftRead = (query: string) => query.includes("FROM member_command_actions") && query.includes("action = 'away'");

  const isDraftInsert = (query: string) => query.includes("INSERT INTO member_command_actions");

  const isDraftEdit = (query: string) => query.includes("UPDATE member_command_actions SET payload");

  const wrapStatement = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind: (...values) => {
        hooks.onBind?.(query, values);

        return wrapStatement(query, stmt.bind(...values));
      },
      first: async <T extends object>() => {
        if (isMemberProfile(query)) {
          memberReads += 1;
          hooks.onMemberRead?.(memberReads);
        }

        if (isDraftRead(query)) {
          draftReads += 1;
          hooks.onDraftRead?.(draftReads);

          if (hooks.hideAfterEdit && draftEdits > 0) return null;
        }

        return stmt.first<T>();
      },
      all: <T extends object>() => stmt.all<T>(),
      run: async () => {
        if (isDraftInsert(query)) {
          draftInserts += 1;

          return hooks.onDraftInsert === undefined ? stmt.run() : hooks.onDraftInsert(() => stmt.run());
        }

        if (isDraftEdit(query)) {
          draftEdits += 1;

          return hooks.onDraftEdit === undefined ? stmt.run() : hooks.onDraftEdit(() => stmt.run());
        }

        return stmt.run();
      },
    };

    rawStatements.set(wrapped, stmt);

    return wrapped;
  };

  const baseBatch = base.batch;

  const prepare: D1Database["prepare"] = query => {
    hooks.onPrepare?.(query);

    return wrapStatement(query, base.prepare(query));
  };

  const db: D1Database = hooks.omitBatch === true || baseBatch === undefined
    ? { prepare }
    : { prepare, batch: statements => baseBatch.call(base, statements.map(item => rawStatements.get(item) ?? item)) };

  return {
    db,
    counts: () => ({ memberReads, draftReads, draftInserts, draftEdits }),
  };
}

interface HarnessOptions {
  readonly hooks?: DbHooks;
  readonly ai?: Env["AI"];
}

function createHarness(options: HarnessOptions = {}) {
  const { database, d1 } = openMigratedDatabase();
  const wrapped = wrapDatabase(d1, options.hooks ?? {});
  const { db } = wrapped;

  seedAwayMembers(database, OWNER, OTHER, PLAIN, FORMER);

  let aiCalls = 0;

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AI: {
      async run(...args) {
        aiCalls += 1;

        if (options.ai === undefined) throw new Error("No model call expected in this test");

        return options.ai.run(...args);
      },
    },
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
    PUBLIC_SITE_ORIGIN: "https://away-draft.test",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    FILES: { async get() { return null; } },
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
  };

  const calendarEnv = awayCalendar(db, SECRET);

  const makeCtx = (now = NOW): CommandContext => ({
    env,
    context: { waitUntil() {} },
    transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
    now,
  });

  const callAwayCommand = (memberId: string, when?: string, opts: { readonly now?: string; readonly id?: string } = {}) =>
    runTestEffect(env, handleMemberCommand({
      id: opts.id ?? "cmd-away-1",
      actorId: memberId,
      token: "cmd-token",
      channelId: null,
      name: "away",
      path: ["away"],
      values: when === undefined ? new Map() : new Map([["when", when]]),
      users: {},
    }, makeCtx(opts.now ?? NOW)));

  const callComponent = (
    memberId: string,
    customId: string,
    opts: { readonly type?: 3 | 5; readonly now?: string; readonly values?: ReadonlyMap<string, string> } = {},
  ) =>
    runPrepared(env, prepareMemberComponent({
      id: "comp-away-1",
      type: opts.type ?? 3,
      actorId: memberId,
      token: "comp-token",
      channelId: null,
      customId,
      values: opts.values ?? new Map(),
      selectedValues: [],
      messageId: null,
    }, makeCtx(opts.now ?? NOW)));

  const installKey = async (memberId: string): Promise<string> => {
    const req = await runTestEffect(d1, startInstallRequest("Test PC", NOW));

    assert.equal(await runTestEffect(d1, confirmInstallRequest(req.requestId, memberId, NOW)), "ok");
    const ready = await runTestEffect(d1, pollInstallRequest(req.requestId, req.pollSecret, NOW));

    if (ready.status !== "ready") throw new Error("Expected update key");

    return ready.update_key;
  };

  let address = 0;

  const callAddon = (key: string, commandId: string, filing: { readonly from: string; readonly to: string; readonly reason: string }, now = NOW) =>
    runTestEffect(calendarEnv, handleCalendarRequest(new Request("https://away-draft.test/api/addon/calendar/action", {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "CF-Connecting-IP": `203.0.113.${++address}`,
      },
      body: JSON.stringify({ op: "away", command_id: commandId, ...filing }),
    }), calendarEnv, now, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  const seedDraft = async (memberId: string, fromDate: string | null, toDate: string | null, reasonClass: string | null, now = NOW): Promise<string> => {
    const created = await runTestEffect(d1, awayCreate({ member_id: memberId }, { fromDate, toDate, reasonClass, now }));

    assert.ok(created.draft !== undefined);

    return created.draft.id;
  };

  const draftCount = (memberId?: string): number => (
    memberId === undefined
      ? requireRow(database, "SELECT COUNT(*) AS n FROM member_command_actions WHERE action = 'away'", [], countSchema).n
      : requireRow(database, "SELECT COUNT(*) AS n FROM member_command_actions WHERE action = 'away' AND actor_id = ?", [memberId], countSchema).n
  );

  const draftRow = (draftId: string) =>
    requireRow(
      database,
      "SELECT payload, revision, consumed_at, expires_at FROM member_command_actions WHERE id = ?",
      [draftId],
      Schema.Struct({ payload: Schema.String, revision: Schema.Finite, consumed_at: Schema.NullOr(Schema.String), expires_at: Schema.String }),
    );

  const absenceCount = (memberId = OWNER): number =>
    requireRow(database, "SELECT COUNT(*) AS n FROM absences WHERE member_id = ?", [memberId], countSchema).n;

  return {
    database,
    d1,
    db,
    env,
    counts: wrapped.counts,
    aiCalls: () => aiCalls,
    callAwayCommand,
    callComponent,
    installKey,
    callAddon,
    seedDraft,
    draftCount,
    draftRow,
    absenceCount,
    close: () => database.close(),
  };
}

function makeStubHandle(overrides: Partial<AuthorizedAwayDraft> = {}): AuthorizedAwayDraft {
  return {
    memberId: OWNER,
    rank: "raider",
    create: req => Effect.succeed({
      outcome: "created",
      draft: {
        id: SAMPLE_DRAFT.id,
        fromDate: req.fromDate,
        toDate: req.toDate,
        reasonClass: req.reasonClass === "work" || req.reasonClass === "family" || req.reasonClass === "travel" || req.reasonClass === "other" ? req.reasonClass : null,
        expiresAt: AT_EXPIRY,
      },
    }),
    get: () => Effect.succeed({ outcome: "created", draft: SAMPLE_DRAFT }),
    edit: req => Effect.succeed({
      outcome: "updated",
      draft: {
        id: req.draftId,
        fromDate: req.fromDate,
        toDate: req.toDate,
        reasonClass: req.reasonClass === "work" || req.reasonClass === "family" || req.reasonClass === "travel" || req.reasonClass === "other" ? req.reasonClass : null,
        expiresAt: AT_EXPIRY,
      },
    }),
    ...overrides,
  };
}

function modalFieldValue(modal: typeof discordModalSchema.Type, customId: string): string | undefined {
  for (const row of modal.data.components) {
    for (const component of row.components) {
      if (component.custom_id === customId) return component.value;
    }
  }

  return undefined;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/\/\/.*$/gmu, "");
}

test("away draft contracts reject invalid input before authorization, enforce raid rank, die on empty memberId, and map outcomes", async () => {
  assert.equal(awayDraftCreateContract.annotations.readOnly, false);
  assert.equal(awayDraftGetContract.annotations.readOnly, true);
  assert.equal(awayDraftEditContract.annotations.readOnly, false);

  const authRequests: AwayDraftAccessRequest[] = [];

  const servicesOf = (source: AwayDraftSource, handle: AuthorizedAwayDraft = makeStubHandle()) =>
    Context.make(AwayDraftRequest, { source }).pipe(
      Context.add(AwayDraftAccess, {
        authorize: (request: AwayDraftAccessRequest) => {
          authRequests.push(request);

          return Effect.succeed(handle);
        },
      }),
      Context.add(RequestTime, { now: NOW }),
    );

  for (const bad of [
    {},
    { fromDate: null, toDate: null },
    { fromDate: 123, toDate: null, reasonClass: null },
    { fromDate: null, toDate: null, reasonClass: null, memberId: OTHER },
    { fromDate: null, toDate: null, reasonClass: null, source: "addon" },
  ]) {
    const res = await run(awayDraftCreate, bad, servicesOf("discord"));

    assert.ok(Result.isFailure(res) && res.failure instanceof InvalidInput, JSON.stringify(bad));
  }

  for (const bad of [{}, { draftId: "" }, { draftId: "bad/id" }, { draftId: "a".repeat(65) }, { draftId: "abc", extra: 1 }]) {
    const getRes = await run(awayDraftGet, bad, servicesOf("discord"));

    assert.ok(Result.isFailure(getRes) && getRes.failure instanceof InvalidInput, `get:${JSON.stringify(bad)}`);
  }

  assert.equal(authRequests.length, 0);

  let handleCalls = 0;

  const plainHandle = makeStubHandle({
    rank: "member",
    create: () => {
      handleCalls += 1;

      return Effect.die(new Error("must not create"));
    },
    get: () => {
      handleCalls += 1;

      return Effect.die(new Error("must not get"));
    },
    edit: () => {
      handleCalls += 1;

      return Effect.die(new Error("must not edit"));
    },
  });

  const assertForbidden = <A, E extends InvalidInput | AwayDraftReadFailure | AwayDraftWriteFailure>(res: Result.Result<A, E>) => {
    assert.ok(Result.isFailure(res) && !(res.failure instanceof InvalidInput));
    assert.deepEqual(res.failure, {
      outcome: "refused",
      source: "discord",
      reason: "forbidden",
      status: 403,
      message: AWAY_DRAFT_FORBIDDEN_MESSAGE,
    });
  };

  assertForbidden(await run(awayDraftCreate, { fromDate: null, toDate: null, reasonClass: null }, servicesOf("discord", plainHandle)));
  assertForbidden(await run(awayDraftGet, { draftId: SAMPLE_DRAFT.id }, servicesOf("discord", plainHandle)));

  assert.equal(handleCalls, 0);
  assert.deepEqual(authRequests, [
    { source: "discord", operation: "create" },
    { source: "discord", operation: "get", draftId: SAMPLE_DRAFT.id },
  ]);

  const emptyHandle = makeStubHandle({ memberId: "   " });

  await assert.rejects(run(awayDraftCreate, { fromDate: null, toDate: null, reasonClass: null }, servicesOf("chat", emptyHandle)), /empty memberId/u);
  await assert.rejects(run(awayDraftGet, { draftId: SAMPLE_DRAFT.id }, servicesOf("discord", emptyHandle)), /empty memberId/u);

  const outcomeCases: readonly { readonly raw: AwayDraftResult; readonly reason: string; readonly status: number; readonly message: string }[] = [
    { raw: { outcome: "not_member" }, reason: "not_member", status: 403, message: AWAY_DRAFT_NOT_MEMBER_MESSAGE },
    { raw: { outcome: "forbidden" }, reason: "forbidden", status: 403, message: AWAY_DRAFT_FORBIDDEN_MESSAGE },
    { raw: { outcome: "invalid_dates" }, reason: "invalid_dates", status: 400, message: AWAY_DRAFT_INVALID_DATES_MESSAGE },
    { raw: { outcome: "invalid_reason" }, reason: "invalid_reason", status: 400, message: AWAY_DRAFT_INVALID_REASON_MESSAGE },
    { raw: { outcome: "unknown" }, reason: "not_found", status: 404, message: AWAY_DRAFT_NOT_FOUND_MESSAGE },
    { raw: { outcome: "expired" }, reason: "expired", status: 410, message: AWAY_DRAFT_EXPIRED_MESSAGE },
  ];

  for (const item of outcomeCases) {
    const res = await run(
      awayDraftEdit,
      { draftId: SAMPLE_DRAFT.id, fromDate: "bad", toDate: null, reasonClass: "bad" },
      servicesOf("discord", makeStubHandle({ edit: () => Effect.succeed(item.raw) })),
    );

    assert.ok(Result.isFailure(res) && !(res.failure instanceof InvalidInput), item.raw.outcome);
    assert.deepEqual(res.failure, {
      outcome: "refused",
      source: "discord",
      reason: item.reason,
      status: item.status,
      message: item.message,
    }, item.raw.outcome);
  }

  for (const missing of [{ outcome: "created" }, { outcome: "updated" }] satisfies readonly AwayDraftResult[]) {
    const createRes = await run(
      awayDraftCreate,
      { fromDate: null, toDate: null, reasonClass: null },
      servicesOf("chat", makeStubHandle({ create: () => Effect.succeed(missing) })),
    );

    assert.ok(Result.isFailure(createRes) && !(createRes.failure instanceof InvalidInput));
    assert.deepEqual(createRes.failure, {
      outcome: "unavailable_evidence",
      source: "chat",
      reason: "draft",
      message: AWAY_DRAFT_UNAVAILABLE_MESSAGE,
    });

    const getRes = await run(
      awayDraftGet,
      { draftId: SAMPLE_DRAFT.id },
      servicesOf("discord", makeStubHandle({ get: () => Effect.succeed(missing) })),
    );

    assert.ok(Result.isFailure(getRes) && !(getRes.failure instanceof InvalidInput));
    assert.equal(getRes.failure.outcome, "unavailable_evidence");
  }

  for (const source of AWAY_DRAFT_SOURCES) {
    const services = servicesOf(source);
    const created = await invoke(awayDraftCreate, { fromDate: "2026-12-20", toDate: null, reasonClass: null }, services);

    assert.equal(created.outcome, "created");
    assert.equal(created.source, source);
    assert.deepEqual(created.draft.fromDate, "2026-12-20");
    assert.equal(created.draft.toDate, null);

    const loaded = await run(awayDraftGet, { draftId: SAMPLE_DRAFT.id }, services);

    assert.ok(Result.isSuccess(loaded));
    assert.equal(loaded.success.outcome, "found");
    assert.equal(loaded.success.source, source);

    const updated = await invoke(awayDraftEdit, { draftId: SAMPLE_DRAFT.id, fromDate: "2026-12-22", toDate: "2026-12-23", reasonClass: "travel" }, services);

    assert.equal(updated.outcome, "updated");
    assert.equal(updated.source, source);
  }

  const getFail = await run(
    awayDraftGet,
    { draftId: SAMPLE_DRAFT.id },
    servicesOf("discord", makeStubHandle({ get: () => Effect.fail(new AwayDraftEvidenceUnavailable({ reason: "read", message: AWAY_DRAFT_UNAVAILABLE_MESSAGE })) })),
  );

  assert.ok(Result.isFailure(getFail) && !(getFail.failure instanceof InvalidInput));
  assert.deepEqual(getFail.failure, {
    outcome: "unavailable_evidence",
    source: "discord",
    reason: "read",
    message: AWAY_DRAFT_UNAVAILABLE_MESSAGE,
  });
  assert.equal("cause" in getFail.failure, false);

  const editFail = await run(
    awayDraftEdit,
    { draftId: SAMPLE_DRAFT.id, fromDate: "2026-12-20", toDate: "2026-12-21", reasonClass: "work" },
    servicesOf("addon", makeStubHandle({ edit: () => Effect.fail(new AwayDraftCommitUnknown({ message: AWAY_DRAFT_UNKNOWN_COMMIT_MESSAGE })) })),
  );

  assert.ok(Result.isFailure(editFail) && !(editFail.failure instanceof InvalidInput));
  assert.deepEqual(editFail.failure, {
    outcome: "unknown_commit",
    source: "addon",
    operation: "edit",
    draftId: SAMPLE_DRAFT.id,
    message: AWAY_DRAFT_UNKNOWN_COMMIT_MESSAGE,
  });
  assert.equal("cause" in editFail.failure, false);
});

test("adapter enforces ranks, ownership, expiry, partial inputs, precedence, and works without db.batch", async t => {
  const h = createHarness({ hooks: { omitBatch: true } });

  t.after(() => h.close());

  for (const [rank, id] of [
    ["raider", "420000000000000001"],
    ["founding", "420000000000000002"],
    ["trial", "420000000000000003"],
    ["reserve", "420000000000000004"],
    ["officer", "420000000000000005"],
    ["gm", "420000000000000006"],
  ] as const) {
    h.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2026-09-01T00:00:00.000Z')")
      .run(id, `Rank ${rank}`, rank);
    const created = await runTestEffect({ DB: h.db }, runAwayDraftCreate({ memberId: id, source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW }));

    assert.equal(created.kind, "applied", rank);
    assert.equal(created.decision.draft.expiresAt, AT_EXPIRY, rank);
  }

  for (const [memberId, expectedReason] of [
    [PLAIN, "forbidden"],
    [FORMER, "not_member"],
    [UNKNOWN, "not_member"],
  ] as const) {
    const before = h.counts();
    const created = await runTestEffect({ DB: h.db }, runAwayDraftCreate({ memberId, source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW }));
    const loaded = await runTestEffect({ DB: h.db }, runAwayDraftGet({ memberId, source: "discord", draftId: "draft00000000001", now: NOW }));
    const edited = await runTestEffect({ DB: h.db }, runAwayDraftEdit({ memberId, source: "discord", draftId: "draft00000000001", fromDate: "2026-12-20", toDate: "2026-12-21", reasonClass: "work", now: NOW }));

    assert.equal(created.kind, "refused", memberId);
    assert.equal(created.decision.reason, expectedReason, memberId);
    assert.equal(loaded.kind, "refused", memberId);
    assert.equal(loaded.decision.reason, expectedReason, memberId);
    assert.equal(edited.kind, "refused", memberId);
    assert.equal(edited.decision.reason, expectedReason, memberId);
    assert.equal(h.counts().draftInserts, before.draftInserts, memberId);
    assert.equal(h.counts().draftReads, before.draftReads, memberId);
    assert.equal(h.counts().draftEdits, before.draftEdits, memberId);
  }

  await assert.rejects(runTestEffect({ DB: h.db }, runAwayDraftCreate({ memberId: " ", source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW })), /memberId must not be empty/u);

  const partial = await runTestEffect({ DB: h.db }, runAwayDraftCreate({ memberId: OWNER, source: "discord", fromDate: "2026-12-20", toDate: null, reasonClass: "invalid", now: NOW }));

  assert.equal(partial.kind, "applied");
  assert.deepEqual(partial.decision.draft, {
    id: partial.decision.draft.id,
    fromDate: "2026-12-20",
    toDate: null,
    reasonClass: null,
    expiresAt: AT_EXPIRY,
  });

  const draftId = partial.decision.draft.id;
  const wrongGet = await runTestEffect({ DB: h.db }, runAwayDraftGet({ memberId: OTHER, source: "discord", draftId, now: NOW }));
  const wrongEdit = await runTestEffect({ DB: h.db }, runAwayDraftEdit({ memberId: OTHER, source: "discord", draftId, fromDate: "bad", toDate: null, reasonClass: "bad", now: NOW }));

  assert.equal(wrongGet.kind, "refused");
  assert.equal(wrongGet.decision.reason, "not_found");
  assert.equal(wrongEdit.kind, "refused");
  assert.equal(wrongEdit.decision.reason, "not_found");
  assert.equal(h.counts().draftEdits, 0);

  for (const [label, fromDate, toDate, reasonClass, expected] of [
    ["missing to", "2026-12-20", null, "work", "invalid_dates"],
    ["bad calendar", "2026-02-30", "2026-03-01", "work", "invalid_dates"],
    ["reversed", "2026-12-22", "2026-12-20", "work", "invalid_dates"],
    ["bad dates beats bad reason", "2026-12-22", "2026-12-20", "gaming", "invalid_dates"],
    ["bad reason", "2026-12-20", "2026-12-21", "gaming", "invalid_reason"],
    ["null reason", "2026-12-20", "2026-12-21", null, "invalid_reason"],
  ] as const) {
    const beforeEdits = h.counts().draftEdits;
    const res = await runTestEffect({ DB: h.db }, runAwayDraftEdit({ memberId: OWNER, source: "discord", draftId, fromDate, toDate, reasonClass, now: NOW }));

    assert.equal(res.kind, "refused", label);
    assert.equal(res.decision.reason, expected, label);
    assert.equal(h.counts().draftEdits, beforeEdits, label);
  }

  const stillOpen = await runTestEffect({ DB: h.db }, runAwayDraftGet({ memberId: OWNER, source: "discord", draftId, now: BEFORE_EXPIRY }));

  assert.equal(stillOpen.kind, "applied");
  const initialRevision = h.draftRow(draftId).revision;
  const pastEdit = await runTestEffect({ DB: h.db }, runAwayDraftEdit({ memberId: OWNER, source: "discord", draftId, fromDate: "2026-12-01", toDate: "2026-12-02", reasonClass: "family", now: BEFORE_EXPIRY }));

  assert.equal(pastEdit.kind, "applied");
  assert.equal(pastEdit.decision.draft.fromDate, "2026-12-01");
  const updatedId = pastEdit.decision.draft.id;

  assert.notEqual(updatedId, draftId);
  assert.equal(h.draftRow(updatedId).revision, initialRevision + 1);

  const expiredGet = await runTestEffect({ DB: h.db }, runAwayDraftGet({ memberId: OWNER, source: "discord", draftId: updatedId, now: AT_EXPIRY }));
  const expiredEdit = await runTestEffect({ DB: h.db }, runAwayDraftEdit({ memberId: OWNER, source: "discord", draftId: updatedId, fromDate: "bad", toDate: null, reasonClass: "bad", now: AT_EXPIRY }));

  assert.equal(expiredGet.kind, "refused");
  assert.equal(expiredGet.decision.reason, "expired");
  assert.equal(expiredEdit.kind, "refused");
  assert.equal(expiredEdit.decision.reason, "expired");

  assert.equal((await runTestEffect(h.d1, awayConfirm({ member_id: OWNER }, { id: updatedId, now: NOW }))).outcome, "confirmed");
  const consumedGet = await runTestEffect({ DB: h.db }, runAwayDraftGet({ memberId: OWNER, source: "discord", draftId: updatedId, now: NOW }));
  const consumedEdit = await runTestEffect({ DB: h.db }, runAwayDraftEdit({ memberId: OWNER, source: "discord", draftId: updatedId, fromDate: "2026-12-20", toDate: "2026-12-21", reasonClass: "work", now: NOW }));

  assert.equal(consumedGet.kind, "refused");
  assert.equal(consumedGet.decision.reason, "expired");
  assert.equal(consumedEdit.kind, "refused");
  assert.equal(consumedEdit.decision.reason, "expired");
});

test("adapter separates pre-dispatch faults, post-dispatch unknown_commit, demotion races, concurrent calls, and LeaseLost", async t => {
  const profileDown = new Error("profile down");
  const prepareDown = new Error("prepare down");
  const bindDown = new Error("bind down");
  const readDown = new Error("read down");

  const preCases: readonly { readonly name: string; readonly hooks: DbHooks; readonly op: "create" | "get" | "edit"; readonly reason: string; readonly operation: string; readonly expectedCause: Error }[] = [
    { name: "create profile fault", hooks: { onMemberRead: () => { throw profileDown; } }, op: "create", reason: "access", operation: "member-command.profile", expectedCause: profileDown },
    { name: "get profile fault", hooks: { onMemberRead: () => { throw profileDown; } }, op: "get", reason: "access", operation: "member-command.profile", expectedCause: profileDown },
    { name: "edit profile fault", hooks: { onMemberRead: () => { throw profileDown; } }, op: "edit", reason: "access", operation: "member-command.profile", expectedCause: profileDown },
    {
      name: "create prepare fault",
      hooks: { onPrepare: query => { if (query.includes("INSERT INTO member_command_actions")) throw prepareDown; } },
      op: "create",
      reason: "read",
      operation: "member-command.awayCreate",
      expectedCause: prepareDown,
    },
    {
      name: "create bind fault",
      hooks: { onBind: query => { if (query.includes("INSERT INTO member_command_actions")) throw bindDown; } },
      op: "create",
      reason: "read",
      operation: "member-command.awayCreate",
      expectedCause: bindDown,
    },
    { name: "get read fault", hooks: { onDraftRead: () => { throw readDown; } }, op: "get", reason: "read", operation: "member-command.awayGet", expectedCause: readDown },
    { name: "edit pre-write read fault", hooks: { onDraftRead: () => { throw readDown; } }, op: "edit", reason: "read", operation: "member-command.awayEdit", expectedCause: readDown },
    {
      name: "edit prepare fault",
      hooks: { onPrepare: query => { if (query.includes("UPDATE member_command_actions SET payload")) throw prepareDown; } },
      op: "edit",
      reason: "read",
      operation: "member-command.awayEdit",
      expectedCause: prepareDown,
    },
  ];

  for (const item of preCases) {
    const h = createHarness({ hooks: item.hooks });

    t.after(() => h.close());
    const id = await h.seedDraft(OWNER, "2026-12-20", "2026-12-21", "work");

    const res = await Match.value(item.op).pipe(
      Match.when("create", () => runTestEffect({ DB: h.db }, runAwayDraftCreate({ memberId: OWNER, source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW }))),
      Match.when("get", () => runTestEffect({ DB: h.db }, runAwayDraftGet({ memberId: OWNER, source: "discord", draftId: id, now: NOW }))),
      Match.orElse(() => runTestEffect({ DB: h.db }, runAwayDraftEdit({ memberId: OWNER, source: "discord", draftId: id, fromDate: "2026-12-22", toDate: "2026-12-23", reasonClass: "travel", now: NOW }))),
    );

    assert.equal(res.kind, "unavailable_evidence", item.name);
    assert.equal(res.decision.reason, item.reason, item.name);
    assert.equal(res.decision.message, item.reason === "access" ? AWAY_DRAFT_ACCESS_UNAVAILABLE_MESSAGE : AWAY_DRAFT_UNAVAILABLE_MESSAGE, item.name);
    assert.ok(res.cause instanceof D1Failed, item.name);
    assert.equal(res.cause.operation, item.operation, item.name);
    assert.equal(res.cause.cause, item.expectedCause, item.name);
    assert.equal("cause" in res.decision, false, item.name);
    assert.equal(h.counts().draftInserts, 0, item.name);
    assert.equal(h.counts().draftEdits, 0, item.name);
  }

  const insertAborted = new Error("insert aborted");
  const createReplyLost = new Error("reply lost");
  const updateAborted = new Error("update aborted");
  const editReplyLost = new Error("reply lost");

  const unknownCases: readonly (readonly [string, DbHooks, "create" | "edit", string, Error])[] = [
    ["create insert throw", { onDraftInsert: async () => { throw insertAborted; } }, "create", "member-command.awayCreate", insertAborted],
    ["create lost reply", { onDraftInsert: async execute => { await execute(); throw createReplyLost; } }, "create", "member-command.awayCreate", createReplyLost],
    ["edit update throw", { onDraftEdit: async () => { throw updateAborted; } }, "edit", "member-command.awayEdit", updateAborted],
    ["edit lost reply", { onDraftEdit: async execute => { await execute(); throw editReplyLost; } }, "edit", "member-command.awayEdit", editReplyLost],
  ];

  for (const [label, hooks, op, operation, expectedCause] of unknownCases) {
    const h = createHarness({ hooks });

    t.after(() => h.close());
    const id = await h.seedDraft(OWNER, "2026-12-20", "2026-12-21", "work");

    const res = op === "create"
      ? await runTestEffect({ DB: h.db }, runAwayDraftCreate({ memberId: OWNER, source: "discord", fromDate: "2026-12-25", toDate: "2026-12-25", reasonClass: "work", now: NOW }))
      : await runTestEffect({ DB: h.db }, runAwayDraftEdit({ memberId: OWNER, source: "discord", draftId: id, fromDate: "2026-12-25", toDate: "2026-12-25", reasonClass: "work", now: NOW }));

    assert.equal(res.kind, "unknown_commit", label);
    assert.equal(res.decision.operation, op, label);
    assert.equal(res.decision.message, AWAY_DRAFT_UNKNOWN_COMMIT_MESSAGE, label);
    assert.equal("draftId" in res.decision ? res.decision.draftId : undefined, op === "edit" ? id : undefined, label);
    assert.ok(res.cause instanceof D1Failed, label);
    assert.equal(res.cause.operation, operation, label);
    assert.equal(res.cause.cause, expectedCause, label);
    assert.equal("cause" in res.decision, false, label);
  }

  let demoted = false;

  const race = createHarness({
    hooks: {
      onMemberRead: count => {
        if (count === 1 && !demoted) {
          demoted = true;
          race.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(OWNER);
        }
      },
    },
  });

  t.after(() => race.close());
  const racedCreate = await runTestEffect({ DB: race.db }, runAwayDraftCreate({ memberId: OWNER, source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW }));

  assert.equal(racedCreate.kind, "refused");
  assert.equal(racedCreate.decision.reason, "forbidden");
  assert.equal(race.draftCount(OWNER), 0);

  const stale = createHarness({
    hooks: { onDraftEdit: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }) },
  });

  t.after(() => stale.close());
  const staleId = await stale.seedDraft(OWNER, "2026-12-20", "2026-12-21", "work");
  const staleEdit = await runTestEffect({ DB: stale.db }, runAwayDraftEdit({ memberId: OWNER, source: "discord", draftId: staleId, fromDate: "2026-12-22", toDate: "2026-12-23", reasonClass: "work", now: NOW }));

  assert.equal(staleEdit.kind, "refused");
  assert.equal(staleEdit.decision.reason, "expired");

  const leaseProfile = new LeaseLost("profile lease");
  const leaseInsert = new LeaseLost("insert lease");
  const leaseRead = new LeaseLost("read lease");
  const leaseEdit = new LeaseLost("edit lease");

  for (const [leaseErr, operations, hooks] of [
    [leaseProfile, ["create", "get", "edit"], { onMemberRead: () => { throw leaseProfile; } }],
    [leaseInsert, ["create"], { onDraftInsert: async () => { throw leaseInsert; } }],
    [leaseRead, ["get", "edit"], { onDraftRead: () => { throw leaseRead; } }],
    [leaseEdit, ["edit"], { onDraftEdit: async () => { throw leaseEdit; } }],
  ] as const) {
    const h = createHarness({ hooks });

    t.after(() => h.close());
    const id = await h.seedDraft(OWNER, "2026-12-20", "2026-12-21", "work");

    const request = { memberId: OWNER, source: "discord", now: NOW } as const;

    const calls = {
      create: () => runTestEffect(h.db, runAwayDraftCreate({ ...request, fromDate: null, toDate: null, reasonClass: null })),
      get: () => runTestEffect(h.db, runAwayDraftGet({ ...request, draftId: id })),
      edit: () => runTestEffect(h.db, runAwayDraftEdit({ ...request, draftId: id, fromDate: "2026-12-22", toDate: "2026-12-22", reasonClass: "work" })),
    };

    for (const operation of operations) await assert.rejects(calls[operation](), error => error === leaseErr);
  }

  const iso = createHarness();

  t.after(() => iso.close());
  const paused = deferred();
  const release = deferred();
  const causeA = new Error("isolated write fault a");
  const causeB = new Error("isolated write fault b");

  const failDbA = wrapDatabase(iso.d1, {
    onDraftInsert: async () => {
      paused.resolve();
      await release.promise;
      throw causeA;
    },
  }).db;

  const failDbB = wrapDatabase(iso.d1, { onDraftInsert: async () => { throw causeB; } }).db;
  const pendingA = runTestEffect({ DB: failDbA }, runAwayDraftCreate({ memberId: OWNER, source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW }));

  await paused.promise;

  const [failedB, ok] = await Promise.all([
    runTestEffect({ DB: failDbB }, runAwayDraftCreate({ memberId: OWNER, source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW })),
    runTestEffect({ DB: iso.d1 }, runAwayDraftCreate({ memberId: OTHER, source: "chat", fromDate: "2026-12-20", toDate: "2026-12-21", reasonClass: "travel", now: NOW })),
  ]);

  release.resolve();
  const failedA = await pendingA;

  assert.ok(failedA.kind === "unknown_commit" && failedA.cause instanceof D1Failed && failedA.cause.operation === "member-command.awayCreate" && failedA.cause.cause === causeA);
  assert.ok(failedB.kind === "unknown_commit" && failedB.cause instanceof D1Failed && failedB.cause.operation === "member-command.awayCreate" && failedB.cause.cause === causeB);
  assert.equal(ok.kind, "applied");
});

test("Discord /away and edit components preserve modal, local parse, assistant, timezone, partial, refusal, error, and round-trip semantics", async t => {
  const h = createHarness({
    ai: {
      async run() {
        return { response: { from: "2026-12-22", to: "2026-12-24", reason_class: "family", ambiguous: false } };
      },
    },
  });

  t.after(() => h.close());

  for (const when of [undefined, "   "] as const) {
    const res = await h.callAwayCommand(OWNER, when);

    assert.ok(res !== null);
    const modal = Schema.decodeUnknownSync(discordModalSchema, strictFields)(await res.json());

    assert.equal(modal.data.title, "Away notice");
    assert.match(modal.data.custom_id, /^tiger-team:command:member:edit:[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]{43}$/u);
    assert.equal(modalFieldValue(modal, "from"), "");
    assert.equal(modalFieldValue(modal, "to"), "");
    assert.equal(modalFieldValue(modal, "reason"), "");
  }

  assert.equal(h.aiCalls(), 0);
  assert.equal(h.draftCount(OWNER), 2);

  const localRes = await h.callAwayCommand(OWNER, "Dec 20 to Dec 21 work");
  const localBody = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await localRes?.json());

  assert.equal(localBody.data.content.startsWith("Away notice\n"), true);
  assert.equal(localBody.data.content.includes("Draft by assistant"), false);
  assert.equal(h.aiCalls(), 0);

  h.database.prepare("UPDATE members SET timezone = 'America/Los_Angeles' WHERE id = ?").run(OWNER);
  const aiRes = await h.callAwayCommand(OWNER, "next week visiting family", { id: "cmd-ai-1", now: "2026-12-17T03:00:00.000Z" });
  const aiBody = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await aiRes?.json());

  assert.equal(aiBody.data.content.startsWith("Draft by assistant\nAway notice\n"), true);
  assert.equal(h.aiCalls(), 1);
  const aiButtons = aiBody.data.components?.[0]?.components ?? [];
  const editId = aiButtons.find(item => item.label === "Edit")?.custom_id;
  const confirmId = aiButtons.find(item => item.label === "Confirm")?.custom_id;

  assert.ok(editId !== undefined && confirmId !== undefined);

  const partialId = await h.seedDraft(OWNER, "2026-12-28", null, null);
  const partialEditId = await signCommandId("member", "edit", partialId, SECRET);
  const partialModal = Schema.decodeUnknownSync(discordModalSchema, strictFields)(await (await h.callComponent(OWNER, partialEditId, { type: 3 }))?.json());

  assert.equal(modalFieldValue(partialModal, "from"), "2026-12-28");
  assert.equal(modalFieldValue(partialModal, "to"), "");
  assert.equal(modalFieldValue(partialModal, "reason"), "");

  assert.equal(await h.callComponent("other:prefix", "other:prefix", { type: 3 }), null);
  assert.equal(await h.callComponent(OWNER, editId.replace(/:([a-zA-Z0-9_-])(?=[a-zA-Z0-9_-]{42}$)/u, (_, first) => first === "A" ? ":B" : ":A"), { type: 3 }), null);
  assert.equal(await h.callComponent(OWNER, await signCommandId("other", "edit", partialId, SECRET), { type: 3 }), null);

  for (const [label, actorId, customId, now] of [
    ["wrong actor", OTHER, partialEditId, NOW],
    ["plain rank", PLAIN, partialEditId, NOW],
    ["former member", FORMER, partialEditId, NOW],
    ["missing draft", OWNER, await signCommandId("member", "edit", "missingdraft0001", SECRET), NOW],
    ["expired draft", OWNER, partialEditId, AT_EXPIRY],
  ] as const) {
    const getBody = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callComponent(actorId, customId, { type: 3, now }))?.json());

    assert.equal(getBody.data.content, "That away notice expired. Use `/away` again.", `get:${label}`);
  }

  for (const [label, values, expected] of [
    ["partial to", new Map([["from", "2026-12-28"], ["to", ""], ["reason", "work"]]), "Enter real dates as YYYY-MM-DD, start date first."],
    ["bad calendar", new Map([["from", "2026-02-30"], ["to", "2026-03-01"], ["reason", "work"]]), "Enter real dates as YYYY-MM-DD, start date first."],
    ["reversed", new Map([["from", "2026-12-29"], ["to", "2026-12-28"], ["reason", "gaming"]]), "Enter real dates as YYYY-MM-DD, start date first."],
    ["bad reason", new Map([["from", "2026-12-28"], ["to", "2026-12-29"], ["reason", "gaming"]]), "The reason has to be work, family, travel, or other."],
    ["empty reason", new Map([["from", "2026-12-28"], ["to", "2026-12-29"], ["reason", "   "]]), "The reason has to be work, family, travel, or other."],
  ] as const) {
    const body = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callComponent(OWNER, partialEditId, { type: 5, values }))?.json());

    assert.equal(body.data.content, expected, label);
  }

  const expiredSubmit = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callComponent(OWNER, partialEditId, {
    type: 5,
    now: AT_EXPIRY,
    values: new Map([["from", "bad"], ["to", ""], ["reason", "bad"]]),
  }))?.json());

  assert.equal(expiredSubmit.data.content, "That away notice expired. Use `/away` again.");

  for (const [label, actorId, customId] of [
    ["wrong actor", OTHER, partialEditId],
    ["plain rank", PLAIN, partialEditId],
    ["former member", FORMER, partialEditId],
    ["missing draft", OWNER, await signCommandId("member", "edit", "missingdraft0001", SECRET)],
  ] as const) {
    const body = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callComponent(actorId, customId, {
      type: 5,
      values: new Map([["from", "2026-12-28"], ["to", "2026-12-29"], ["reason", "work"]]),
    }))?.json());

    assert.equal(body.data.content, "Can't find that away notice.", label);
  }

  const pastSubmit = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callComponent(OWNER, partialEditId, {
    type: 5,
    values: new Map([["from", "  2026-12-01  "], ["to", "2026-12-02"], ["reason", "  TRAVEL  "]]),
  }))?.json());

  assert.equal(pastSubmit.data.content.includes("Travel"), true);
  assert.equal(pastSubmit.data.content.includes("Draft by assistant"), false);

  const confirmed = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callComponent(OWNER, confirmId, { type: 3 }))?.json());

  assert.match(confirmed.data.content, /^Away notice saved for .+ to .+\. 0 sign-up\(s\) withdrawn\.$/u);
  assert.equal(h.absenceCount(OWNER), 1);

  const afterConfirmGet = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callComponent(OWNER, editId, { type: 3 }))?.json());

  const afterConfirmSubmit = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callComponent(OWNER, editId, {
    type: 5,
    values: new Map([["from", "2026-12-22"], ["to", "2026-12-24"], ["reason", "work"]]),
  }))?.json());

  assert.equal(afterConfirmGet.data.content, "That away notice expired. Use `/away` again.");
  assert.equal(afterConfirmSubmit.data.content, "That away notice expired. Use `/away` again.");

  const beforeDenied = h.draftCount();
  const plainSlash = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callAwayCommand(PLAIN, "next week"))?.json());
  const formerSlash = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callAwayCommand(FORMER, "next week"))?.json());
  const unknownSlash = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callAwayCommand(UNKNOWN, "next week"))?.json());

  assert.equal(plainSlash.data.content, "Only raid ranks can post away notices.");
  assert.equal(formerSlash.data.content, "This command is for active members.");
  assert.equal(unknownSlash.data.content, "This command is for active members.");
  assert.equal(h.draftCount(), beforeDenied);
  assert.equal(h.aiCalls(), 1);
});

test("Discord /away handles assistant outages, parse ambiguity, stale slash edit, DB faults, and LeaseLost", async t => {
  const aiFailureCases: readonly (readonly [string, Env["AI"], string])[] = [
    ["ambiguous", { async run() { return { response: { from: "", to: "", reason_class: "other", ambiguous: true } }; } }, "Couldn't read those dates. Enter them yourself."],
    ["reversed AI dates", { async run() { return { response: { from: "2026-12-25", to: "2026-12-20", reason_class: "work", ambiguous: false } }; } }, "Couldn't read those dates. Enter them yourself."],
    ["AI throw", { async run() { throw new Error("model error"); } }, "The assistant didn't answer. Enter the dates yourself."],
  ];

  for (const [label, ai, expected] of aiFailureCases) {
    const h = createHarness({ ai });

    t.after(() => h.close());
    const body = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callAwayCommand(OWNER, "sometime soon"))?.json());

    assert.equal(body.data.content, expected, label);
    const enterButton = body.data.components?.[0]?.components[0];

    assert.equal(enterButton?.label, "Enter the dates", label);
    assert.ok(enterButton !== undefined);
    const modal = Schema.decodeUnknownSync(discordModalSchema, strictFields)(await (await h.callComponent(OWNER, enterButton.custom_id, { type: 3 }))?.json());

    assert.equal(modal.data.title, "Away notice", label);
  }

  const staleSlash = createHarness({
    hooks: { onDraftEdit: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }) },
  });

  t.after(() => staleSlash.close());
  const staleBody = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await staleSlash.callAwayCommand(OWNER, "Dec 20 to Dec 21 work"))?.json());

  assert.equal(staleBody.data.content, "Couldn't read those dates. Enter them yourself.");
  assert.equal(staleBody.data.components?.[0]?.components[0]?.label, "Enter the dates");

  const dbFault = createHarness({
    hooks: {
      onDraftInsert: async () => { throw new Error("insert down"); },
      onDraftRead: () => { throw new Error("read down"); },
      onDraftEdit: async () => { throw new Error("edit down"); },
    },
  });

  t.after(() => dbFault.close());
  const seedId = await dbFault.seedDraft(OWNER, "2026-12-20", "2026-12-21", "work");
  const editId = await signCommandId("member", "edit", seedId, SECRET);

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await dbFault.callAwayCommand(OWNER))?.json()).data.content, "The bot didn't get an answer. Try again in a minute.");
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await dbFault.callComponent(OWNER, editId, { type: 3 }))?.json()).data.content, "The bot didn't get an answer. Try again in a minute.");
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await dbFault.callComponent(OWNER, editId, {
    type: 5,
    values: new Map([["from", "2026-12-22"], ["to", "2026-12-23"], ["reason", "work"]]),
  }))?.json()).data.content, "The bot didn't get an answer. Try again in a minute.");

  for (const hooks of [
    { onDraftInsert: async () => { throw new LeaseLost("create lease"); } },
    { onDraftRead: () => { throw new LeaseLost("get lease"); } },
    { onDraftEdit: async () => { throw new LeaseLost("edit lease"); } },
  ] satisfies readonly DbHooks[]) {
    const h = createHarness({ hooks });

    t.after(() => h.close());
    const id = await h.seedDraft(OWNER, "2026-12-20", "2026-12-21", "work");
    const signed = await signCommandId("member", "edit", id, SECRET);

    if (hooks.onDraftInsert !== undefined) {
      await assert.rejects(h.callAwayCommand(OWNER), LeaseLost);
    } else if (hooks.onDraftRead !== undefined) {
      await assert.rejects(h.callComponent(OWNER, signed, { type: 3 }), LeaseLost);
      await assert.rejects(h.callComponent(OWNER, signed, { type: 5, values: new Map([["from", "2026-12-22"], ["to", "2026-12-22"], ["reason", "work"]]) }), LeaseLost);
    } else {
      await assert.rejects(h.callAwayCommand(OWNER, "Dec 20 to Dec 21 work"), LeaseLost);
      await assert.rejects(h.callComponent(OWNER, signed, { type: 5, values: new Map([["from", "2026-12-22"], ["to", "2026-12-22"], ["reason", "work"]]) }), LeaseLost);
    }
  }
});

test("runAwayFile reuses away draft preparation and preserves chat retry and addon claim takeover semantics", async t => {
  const editFault = createHarness({
    hooks: { onDraftEdit: async execute => { await execute(); throw new Error("edit acknowledgement lost"); } },
  });

  t.after(() => editFault.close());
  const failed = await runTestEffect({ DB: editFault.db }, runAwayFile({ memberId: OWNER, from: "2026-12-20", to: "2026-12-21", reason: "work", source: "chat", now: NOW }));

  assert.equal(failed.kind, "unavailable_evidence");
  assert.equal(failed.decision.reason, "draft");
  assert.deepEqual(projectAwayFiled(failed), { error: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE, retryable: true });
  assert.equal(editFault.absenceCount(OWNER), 0);

  let demoteAfterInitial = true;

  const demoted = createHarness({
    hooks: {
      onMemberRead: count => {
        if (count === 2 && demoteAfterInitial) {
          demoteAfterInitial = false;
          demoted.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(OWNER);
        }
      },
    },
  });

  t.after(() => demoted.close());
  const refused = await runTestEffect({ DB: demoted.db }, runAwayFile({ memberId: OWNER, from: "2026-12-20", to: "2026-12-21", reason: "work", source: "chat", now: NOW }));

  assert.equal(refused.kind, "refused");
  assert.equal(refused.decision.reason, "forbidden");
  assert.equal(demoted.counts().draftInserts, 0);
  assert.equal(demoted.absenceCount(OWNER), 0);

  const started = deferred();
  const resume = deferred();
  let firstInsert = true;

  const takeover = createHarness({
    hooks: {
      onDraftInsert: async execute => {
        if (!firstInsert) return execute();
        firstInsert = false;
        started.resolve();
        await resume.promise;

        return execute();
      },
    },
  });

  t.after(() => takeover.close());
  const key = await takeover.installKey(OWNER);
  const first = takeover.callAddon(key, "away-draft-takeover-01", { from: "2026-12-20", to: "2026-12-21", reason: "travel" }, NOW);

  await started.promise;
  const second = await takeover.callAddon(key, "away-draft-takeover-01", { from: "2026-12-20", to: "2026-12-21", reason: "travel" }, "2026-12-16T18:03:00.000Z");

  assert.equal(second?.status, 200);
  assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await second?.json()).result, "saved");
  resume.resolve();
  const delayed = await first;

  assert.equal(delayed?.status, 200);
  assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await delayed?.json()).result, "saved");
  assert.equal(takeover.absenceCount(OWNER), 1);

  const leaseDraft = createHarness({
    hooks: { onDraftInsert: async () => { throw new LeaseLost("draft insert lease"); } },
  });

  t.after(() => leaseDraft.close());
  await assert.rejects(runTestEffect({ DB: leaseDraft.db }, runAwayFile({ memberId: OWNER, from: "2026-12-20", to: "2026-12-21", reason: "work", source: "chat", now: NOW })), LeaseLost);

  const addonDraftFail = createHarness({
    hooks: { onDraftInsert: async () => { throw new Error("insert down"); } },
  });

  t.after(() => addonDraftFail.close());
  const failKey = await addonDraftFail.installKey(OWNER);
  const failResp = await addonDraftFail.callAddon(failKey, "away-draft-fail-01", { from: "2026-12-20", to: "2026-12-21", reason: "work" }, NOW);

  assert.equal(failResp?.status, 503);
  assert.equal(addonDraftFail.absenceCount(OWNER), 0);
});

test("bot source routes draft methods through the adapters and enforces capability isolation", () => {
  const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
  const memberCommands = stripComments(readFileSync(join(srcRoot, "member-commands.ts"), "utf8"));

  assert.match(memberCommands, /runAwayDraftCreate/u);
  assert.match(memberCommands, /runAwayDraftGet/u);
  assert.match(memberCommands, /runAwayDraftEdit/u);

  const awayFileAction = stripComments(readFileSync(join(srcRoot, "away-file-action.ts"), "utf8"));

  assert.match(awayFileAction, /createAwayDraft/u);
  assert.match(awayFileAction, /editAwayDraft/u);

  const capabilityCode = stripComments(readFileSync(join(srcRoot, "capabilities/away-draft.ts"), "utf8"));

  assert.equal(/away-draft-action|away-file-action|createMemberCommandsData|bot-run-state|bot-log|\.\.\/member-commands|\.\.\/command-context/u.test(capabilityCode), false);
  assert.equal(/\b(?:evaluateAwayDraft(?:Create|Get|Edit)|AwayDraftRuntime|decodeInput)\b/u.test(capabilityCode), false);
  assert.equal(/from "zod"|\.\/action\.ts/u.test(capabilityCode), false);

  const adapterCode = stripComments(readFileSync(join(srcRoot, "away-draft-action.ts"), "utf8"));

  assert.equal(/\b(?:evaluateAwayDraft(?:Create|Get|Edit)|AwayDraftRuntime)\b/u.test(adapterCode), false);
  assert.match(adapterCode, /\bawayDraftCreate\b/u);
  assert.match(adapterCode, /\bawayDraftGet\b/u);
  assert.match(adapterCode, /\bawayDraftEdit\b/u);
  assert.match(adapterCode, /\brunEffect\b/u);
  assert.equal(/\b(?:runSync|runFork)\b/u.test(adapterCode), false);
  assert.equal((adapterCode.match(/\bEffect\.runPromise\b/gu) ?? []).length, 0);
});

test("a successful draft edit returns the saved values even if a later read cannot find the draft", async t => {
  const h = createHarness({ hooks: { hideAfterEdit: true } });

  t.after(() => h.close());
  const draftId = await h.seedDraft(OWNER, "2026-12-20", "2026-12-21", "work");

  const result = await runTestEffect({ DB: h.db }, runAwayDraftEdit({
    memberId: OWNER, source: "discord", draftId, fromDate: "2026-12-22", toDate: "2026-12-23", reasonClass: "travel", now: NOW,
  }));

  assert.equal(result.kind, "applied");
  assert.equal(result.decision.draft.fromDate, "2026-12-22");
  assert.equal(result.decision.draft.reasonClass, "travel");
  assert.equal(h.draftRow(result.decision.draft.id).revision, 1);
});

test("a delayed chat or installer edit cannot overwrite a newer edit with the same draft ID", async t => {
  for (const source of ["chat", "addon"] as const) {
    const h = createHarness({
      hooks: {
        onDraftEdit: async execute => {
          const newer = await runTestEffect({ DB: h.d1 }, runAwayDraftEdit({
            memberId: OWNER, source, draftId, fromDate: "2026-12-26", toDate: "2026-12-27", reasonClass: "family", now: NOW,
          }));

          assert.equal(newer.kind, "applied");
          assert.equal(newer.decision.draft.id, draftId);

          return execute();
        },
      },
    });

    t.after(() => h.close());
    const draftId = await h.seedDraft(OWNER, "2026-12-20", "2026-12-21", "work");

    const stale = await runTestEffect({ DB: h.db }, runAwayDraftEdit({
      memberId: OWNER, source, draftId, fromDate: "2026-12-22", toDate: "2026-12-23", reasonClass: "travel", now: NOW,
    }));

    assert.equal(stale.kind, "refused", source);
    assert.equal(stale.decision.reason, "expired");

    const current = await runTestEffect({ DB: h.d1 }, runAwayDraftGet({ memberId: OWNER, source, draftId, now: NOW }));

    assert.equal(current.kind, "applied");
    assert.equal(current.decision.draft.fromDate, "2026-12-26");
    assert.equal(current.decision.draft.reasonClass, "family");
    assert.equal(h.draftRow(draftId).revision, 1);
  }
});

test("production entrypoints and composed filing skip away draft handlers on invalid input", async t => {
  const h = createHarness();

  t.after(() => h.close());

  const created = await runTestEffect({ DB: h.db }, runAwayDraftCreate({ memberId: OWNER, source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW }));

  assert.equal(created.kind, "applied");
  const loaded = await runTestEffect({ DB: h.db }, runAwayDraftGet({ memberId: OWNER, source: "discord", draftId: created.decision.draft.id, now: NOW }));

  assert.equal(loaded.kind, "applied");
  const edited = await runTestEffect({ DB: h.db }, runAwayDraftEdit({ memberId: OWNER, source: "discord", draftId: created.decision.draft.id, fromDate: "2026-12-20", toDate: "2026-12-21", reasonClass: "work", now: NOW }));

  assert.equal(edited.kind, "applied");

  const beforeInvalid = h.counts();

  const badCreate = await runTestEffect({ DB: h.db }, runAwayDraftCreate(JSON.parse(JSON.stringify({
    memberId: OWNER,
    source: "discord",
    now: NOW,
    toDate: null,
    reasonClass: null,
    fromDate: 123 satisfies Exclude<number, AwayDraftCreateActionRequest["fromDate"]>,
  }))));

  assert.equal(badCreate.kind, "invalid");
  assert.deepEqual(h.counts(), beforeInvalid, "invalid creation must skip membership and draft queries");

  const badGet = await runTestEffect({ DB: h.db }, runAwayDraftGet({ memberId: " ", source: "discord", draftId: "bad/id", now: NOW }));
  const badEdit = await runTestEffect({ DB: h.db }, runAwayDraftEdit({ memberId: " ", source: "discord", draftId: "bad/id", fromDate: null, toDate: null, reasonClass: null, now: NOW }));

  assert.equal(badGet.kind, "invalid");
  assert.equal(badEdit.kind, "invalid");

  const modalRes = await h.callAwayCommand(OWNER);
  const modal = Schema.decodeUnknownSync(discordModalSchema, strictFields)(await modalRes?.json());

  const slashRes = await h.callAwayCommand(OWNER, "Dec 20 to Dec 21 work");
  const slashBody = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await slashRes?.json());
  const editButton = slashBody.data.components?.[0]?.components.find(item => item.label === "Edit");

  assert.ok(editButton !== undefined);

  const openModal = Schema.decodeUnknownSync(discordModalSchema, strictFields)(await (await h.callComponent(OWNER, editButton.custom_id, { type: 3 }))?.json());
  assert.equal(modalFieldValue(openModal, "from"), "2026-12-20");

  const submitRes = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await (await h.callComponent(OWNER, modal.data.custom_id, {
    type: 5,
    values: new Map([["from", "2026-12-22"], ["to", "2026-12-23"], ["reason", "travel"]]),
  }))?.json());

  assert.equal(submitRes.data.content.includes("Travel"), true);

  const filed = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: OWNER, from: "2026-12-26", to: "2026-12-27", reason: "work", source: "chat", now: NOW }));

  assert.equal(filed.kind, "applied");

  const key = await h.installKey(OWNER);
  const addonRes = await h.callAddon(key, "away-draft-handler-01", { from: "2026-12-28", to: "2026-12-29", reason: "other" }, NOW);

  assert.equal(addonRes?.status, 200);

  const denied = await runTestEffect({ DB: h.db }, runAwayDraftCreate({ memberId: PLAIN, source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW }));

  assert.equal(denied.kind, "refused");
  assert.equal(denied.decision.reason, "forbidden");

  for (const [legacyId, source, expectRenew] of [
    ["legacydraft00001", "discord", true],
    ["legacydraft00002", "chat", false],
  ] as const) {
    h.database.prepare("INSERT INTO member_command_actions (id, actor_id, action, payload, revision, created_at, expires_at) VALUES (?, ?, 'away', ?, 0, ?, ?)")
      .run(legacyId, OWNER, JSON.stringify({ fromDate: "2026-12-20", toDate: null, reasonClass: null }), NOW, AT_EXPIRY);
    const legacyGet = await runTestEffect({ DB: h.db }, runAwayDraftGet({ memberId: OWNER, source, draftId: legacyId, now: NOW }));
    const legacyEdit = await runTestEffect({ DB: h.db }, runAwayDraftEdit({ memberId: OWNER, source, draftId: legacyId, fromDate: "2026-12-20", toDate: "2026-12-21", reasonClass: "work", now: NOW }));

    assert.equal(legacyGet.kind, "applied", legacyId);
    assert.equal(legacyEdit.kind, "applied", legacyId);
    assert.equal(legacyEdit.decision.draft.id !== legacyId, expectRenew, legacyId);
    assert.equal(h.draftRow(legacyEdit.decision.draft.id).revision, 1, legacyId);
  }
});

test("away draft contracts omit model parameters and enforce draftId and strict field rules", async () => {
  for (const contract of [awayDraftCreateContract, awayDraftGetContract, awayDraftEditContract]) {
    assert.equal(Object.getOwnPropertyDescriptor(contract, "parameters"), undefined, contract.name);
  }

  const maxDraftId = `${"aA0_-".repeat(12)}abcd`;

  assert.equal(maxDraftId.length, 64);
  const seenIds: string[] = [];

  const services = Context.make(AwayDraftRequest, { source: "discord" }).pipe(
    Context.add(AwayDraftAccess, {
      authorize: request => {
        if (request.draftId !== undefined) seenIds.push(request.draftId);

        return Effect.succeed({
          memberId: OWNER,
          rank: "raider",
          create: () => Effect.succeed({ outcome: "created", draft: { id: maxDraftId, fromDate: null, toDate: null, reasonClass: null, expiresAt: AT_EXPIRY } }),
          get: () => Effect.succeed({ outcome: "created", draft: { id: maxDraftId, fromDate: null, toDate: null, reasonClass: null, expiresAt: AT_EXPIRY } }),
          edit: () => Effect.succeed({ outcome: "updated", draft: { id: maxDraftId, fromDate: "2028-02-29", toDate: null, reasonClass: "work", expiresAt: AT_EXPIRY } }),
        });
      },
    }),
    Context.add(RequestTime, { now: NOW }),
  );

  assert.ok(Result.isSuccess(await run(awayDraftGet, { draftId: maxDraftId }, services)));
  assert.ok(Result.isSuccess(await run(awayDraftEdit, { draftId: maxDraftId, fromDate: "2028-02-29", toDate: null, reasonClass: "work" }, services)));
  assert.deepEqual(seenIds, [maxDraftId, maxDraftId]);

  const protoCreate: Schema.Json = JSON.parse('{"fromDate":null,"toDate":null,"reasonClass":null,"__proto__":{}}');
  const inheritedCreate: Schema.Json = Object.assign(Object.create({ extra: 1 }), { fromDate: null, toDate: null, reasonClass: null });
  const protoGet: Schema.Json = JSON.parse('{"draftId":"draft_1","__proto__":{}}');
  const inheritedGet: Schema.Json = Object.assign(Object.create({ extra: 1 }), { draftId: "draft_1" });
  const protoEdit: Schema.Json = JSON.parse('{"draftId":"draft_1","fromDate":null,"toDate":null,"reasonClass":null,"__proto__":{}}');
  const inheritedEdit: Schema.Json = Object.assign(Object.create({ extra: 1 }), { draftId: "draft_1", fromDate: null, toDate: null, reasonClass: null });

  assert.ok(Result.isFailure(await run(awayDraftCreate, protoCreate, services)));
  assert.ok(Result.isFailure(await run(awayDraftCreate, inheritedCreate, services)));

  for (const badId of ["", "draft 1", "😀", `${maxDraftId}z`]) {
    const getFailed = await run(awayDraftGet, { draftId: badId }, services);
    const editFailed = await run(awayDraftEdit, { draftId: badId, fromDate: null, toDate: null, reasonClass: null }, services);

    assert.ok(Result.isFailure(getFailed) && getFailed.failure instanceof InvalidInput, badId);
    assert.ok(Result.isFailure(editFailed) && editFailed.failure instanceof InvalidInput, badId);
  }

  for (const bad of [protoGet, inheritedGet]) {
    const failed = await run(awayDraftGet, bad, services);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
  }

  for (const bad of [protoEdit, inheritedEdit]) {
    const failed = await run(awayDraftEdit, bad, services);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
  }

  assert.deepEqual(seenIds, [maxDraftId, maxDraftId]);
});
