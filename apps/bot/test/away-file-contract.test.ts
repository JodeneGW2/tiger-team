import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { guildLocalDate } from "../src/stores/guild-date.ts";
import { deferred } from "./away-fixture.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseObject, looseStruct, strictFields } from "@tiger/core/schema";
import { awayCreate, awayList, awayRemove } from "../src/domain/member-commands.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { confirmInstallRequest, pollInstallRequest, startInstallRequest } from "../src/domain/addon-sync.ts";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import { unconfirmedWrite } from "@tiger/core/pi-bot";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID as STACK_GUILD_ID, fixtureId } from "../corpus/world.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { handleCalendarRequest } from "../src/addon-calendar.ts";
import { awayTools } from "../src/agent-away.ts";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { runAwayConfirm, runAwayFile } from "../src/away-file-action.ts";
import { projectAwayFiled } from "../src/away-notice.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import {
  AWAY_FILE_ACCESS_UNAVAILABLE_MESSAGE,
  AWAY_FILE_DRAFT_EXPIRED_MESSAGE,
  AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE,
  AWAY_FILE_FORBIDDEN_MESSAGE,
  AWAY_FILE_INVALID_MESSAGE,
  AWAY_FILE_NOT_FOUND_MESSAGE,
  AWAY_FILE_NOT_MEMBER_MESSAGE,
  AWAY_FILE_PAST_DATES_MESSAGE,
  AWAY_FILE_REVERSED_DATES_MESSAGE,
  AWAY_FILE_SAVED_MESSAGE,
  AWAY_FILE_SOURCES,
  AWAY_FILE_UNCHANGED_MESSAGE,
  AWAY_FILE_UNKNOWN_COMMIT_MESSAGE,
  AwayConfirmAccess,
  AwayFileAccess,
  AwayFileCommitUnknown,
  AwayFileEvidenceUnavailable,
  AwayFileLogFailed,
  AwayFileRequest,
  awayConfirm,
  awayConfirmContract,
  awayFile,
  fileMyTimeOffContract,
  projectAwayFileTool,
  type AuthorizedAwayConfirm,
  type AuthorizedAwayFile,
  type AwayFileSource,
  type AwayReason,
} from "../src/capabilities/away-file.ts";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import { signCommandId, type CommandContext } from "../src/command-context.ts";
import { addonReplySchema, awayCalendar, discordTransport, GUILD_ID, seedAwayMembers } from "./away-contract-fixture.ts";
import type { Env } from "../src/index.ts";
import { handleMemberCommand, prepareMemberComponent } from "../src/member-commands.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runPrepared, invokeCapability as invoke, runCapability as run, runPure } from "./run-effect.ts";
import { boundRun } from "./bound-tools.ts";

const NOW = "2026-12-16T18:00:00.000Z";

const SECRET = "synthetic-away-file-secret-32-chars-minimum";

const OWNER = "400000000000000001";

const OTHER = "400000000000000002";

const PLAIN = "400000000000000003";

const FORMER = "400000000000000004";

const countSchema = Schema.Struct({ n: Schema.Finite });

const botLogRowSchema = Schema.Struct({ key: Schema.String, line: Schema.String });

const absenceRowSchema = Schema.Struct({
  from_date: Schema.String,
  to_date: Schema.String,
  reason_class: Schema.NullOr(Schema.String),
  removal_token: Schema.NullOr(Schema.String),
});

const chatResultSchema = looseStruct({
  outcome: Schema.optional(Schema.String),
  notice: Schema.optional(looseStruct({
    noticeId: Schema.optional(Schema.String),
    from: Schema.String,
    to: Schema.String,
    reason: Schema.String,
  })),
  withdrawnSignups: Schema.optional(Schema.Finite),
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
    components: Schema.optional(Schema.Array(looseObject)),
  }),
});

const discordModalSchema = Schema.Struct({
  type: Schema.Literal(9),
  data: looseStruct({
    custom_id: Schema.String,
    title: Schema.String,
  }),
});

const addonErrorSchema = Schema.Struct({
  error: Schema.String,
});

interface FilingArgs {
  readonly from: string;
  readonly to: string;
  readonly reason: string;
}

interface DbHooks {
  readonly onMemberRead?: (count: number) => void;
  readonly onMemberLabelRead?: () => void;
  readonly onAwayList?: (count: number) => void;
  readonly onDraftInsert?: () => void;
  readonly onDraftRead?: (count: number) => void;
  readonly onDraftEdit?: (run: () => Promise<D1Result>) => Promise<D1Result>;
  readonly hideAbsenceAfterBatch?: boolean;
  readonly onBatch?: (queries: readonly string[], run: () => Promise<readonly D1Result[]>) => Promise<readonly D1Result[]>;
  readonly onBotLogInsert?: (run: () => Promise<D1Result>) => Promise<D1Result>;
  readonly omitBatch?: boolean;
}

function wrapDatabase(base: D1Database, hooks: DbHooks) {
  const rawStatements = new WeakMap<D1PreparedStatement, { readonly query: string; readonly stmt: D1PreparedStatement }>();
  let memberReads = 0;
  let draftReads = 0;
  let awayLists = 0;
  let batches = 0;
  let draftInserts = 0;

  const isMemberProfile = (query: string) => query.includes("FROM members") && query.includes("survey_optout");

  const isMemberLabel = (query: string) => query.includes("SELECT display_name FROM members");

  const isAwayList = (query: string) => query.includes("FROM absences") && query.includes("to_date >=");

  const isAbsenceAfterBatch = (query: string) => query.includes("FROM absences WHERE action_id = ?");

  const isDraftInsert = (query: string) => query.includes("INSERT INTO member_command_actions");

  const isDraftRead = (query: string) => query.includes("FROM member_command_actions") && query.includes("action = 'away'");

  const isDraftEdit = (query: string) => query.includes("UPDATE member_command_actions SET payload");

  const isBotLogInsert = (query: string) => query.includes("INSERT OR IGNORE INTO bot_log_events");

  const wrapStatement = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind: (...values) => wrapStatement(query, stmt.bind(...values)),
      first: async <T extends object = object>() => {
        if (isMemberProfile(query)) {
          memberReads += 1;
          hooks.onMemberRead?.(memberReads);
        }

        if (isMemberLabel(query)) {
          hooks.onMemberLabelRead?.();
        }

        if (isDraftRead(query)) {
          draftReads += 1;
          hooks.onDraftRead?.(draftReads);
        }

        if (isAbsenceAfterBatch(query) && hooks.hideAbsenceAfterBatch === true) {
          return null;
        }

        return stmt.first<T>();
      },
      all: async <T extends object = object>() => {
        if (isAwayList(query)) {
          awayLists += 1;
          hooks.onAwayList?.(awayLists);
        }

        return stmt.all<T>();
      },
      run: async () => {
        if (isDraftInsert(query)) {
          draftInserts += 1;
          hooks.onDraftInsert?.();
        }

        if (isDraftEdit(query) && hooks.onDraftEdit !== undefined) {
          return hooks.onDraftEdit(() => stmt.run());
        }

        if (isBotLogInsert(query) && hooks.onBotLogInsert !== undefined) {
          return hooks.onBotLogInsert(() => stmt.run());
        }

        return stmt.run();
      },
    };

    rawStatements.set(wrapped, { query, stmt });

    return wrapped;
  };

  const baseBatch = base.batch;

  const runBatch = async (statements: readonly D1PreparedStatement[]): Promise<readonly D1Result[]> => {
    if (baseBatch === undefined) throw new Error("D1 batch is unavailable");
    batches += 1;
    const unwrapped = statements.map(item => rawStatements.get(item) ?? { query: "", stmt: item });
    const execute = () => baseBatch.call(base, unwrapped.map(item => item.stmt));

    return hooks.onBatch === undefined ? execute() : hooks.onBatch(unwrapped.map(item => item.query), execute);
  };

  const db: D1Database = hooks.omitBatch === true || baseBatch === undefined
    ? { prepare: query => wrapStatement(query, base.prepare(query)) }
    : { prepare: query => wrapStatement(query, base.prepare(query)), batch: runBatch };

  return {
    db,
    counts: () => ({ memberReads, draftReads, awayLists, batches, draftInserts }),
  };
}

function createHarness(hooks: DbHooks = {}) {
  const { database, d1 } = openMigratedDatabase();
  const wrapped = wrapDatabase(d1, hooks);
  const { db } = wrapped;

  seedAwayMembers(database, OWNER, OTHER, PLAIN, FORMER);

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

  const calendarEnv = awayCalendar(db, SECRET);

  const seedRaidSignup = (raidId: number, memberId: string, startsAt: string, status = "planned") => {
    const charId = Number(memberId.slice(-1));

    database.prepare("INSERT OR IGNORE INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Alpha', 'Test', 'warrior', 'fury', 'melee', 1)")
      .run(charId, memberId);
    database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, 'Karazhan', 10, ?)")
      .run(raidId, startsAt, startsAt.replace("T02:", "T05:"), status);
    database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, ?, 'in', ?)")
      .run(raidId, memberId, charId, NOW);
  };

  const signupState = (raidId: number, memberId: string): string => (
    requireRow(database, "SELECT state FROM signups WHERE raid_id = ? AND member_id = ?", [raidId, memberId], Schema.Struct({ state: Schema.String })).state
  );

  const absencesOf = (memberId = OWNER) => (
    Schema.decodeUnknownSync(Schema.Array(absenceRowSchema))(database.prepare("SELECT from_date, to_date, reason_class, removal_token FROM absences WHERE member_id = ? ORDER BY id").all(memberId))
  );

  const botLogs = () => (
    Schema.decodeUnknownSync(Schema.Array(botLogRowSchema))(database.prepare("SELECT key, line FROM bot_log_events WHERE key LIKE 'away:%' ORDER BY rowid").all())
  );

  const commandRowCount = (memberId: string, commandId: string): number => (
    requireRow(
      database,
      "SELECT COUNT(*) AS n FROM addon_calendar_commands WHERE member_id = ? AND command_id = ?",
      [memberId, commandId],
      countSchema,
    ).n
  );

  const installKey = async (memberId: string): Promise<string> => {
    const req = await runTestEffect(d1, startInstallRequest("Test PC", NOW));

    assert.equal(await runTestEffect(d1, confirmInstallRequest(req.requestId, memberId, NOW)), "ok");
    const ready = await runTestEffect(d1, pollInstallRequest(req.requestId, req.pollSecret, NOW));

    if (ready.status !== "ready") throw new Error("Expected update key");

    return ready.update_key;
  };

  let address = 0;

  const callAddonRaw = (key: string, body: string, now = NOW) => {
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

  const callAddon = (key: string, commandId: string, filing: FilingArgs, now = NOW) => (
    callAddonRaw(key, JSON.stringify({ op: "away", command_id: commandId, ...filing }), now)
  );

  const chatToolOf = (memberId: string, now = NOW) => ({
    run: boundRun(env, () => awayTools({ requester: memberId, now }), 1),
  });

  const callChat = async (memberId: string, payload: FilingArgs, now = NOW) => (
    Schema.decodeUnknownSync(chatResultSchema)(JSON.parse(await chatToolOf(memberId, now).run(JSON.stringify(payload))))
  );

  const makeCtx = (now = NOW): CommandContext => ({
    env,
    context: { waitUntil() {} },
    transport: withDiscordGlobalLimit(discordTransport, createDiscordGlobalLimit()),
    now,
  });

  const callDiscordComponent = (memberId: string, customId: string, options: { readonly type?: 3 | 5; readonly now?: string; readonly values?: ReadonlyMap<string, string> } = {}) => (
    runPrepared(env, prepareMemberComponent({
      id: "interaction-1",
      type: options.type ?? 3,
      actorId: memberId,
      token: "interaction-token",
      channelId: null,
      customId,
      values: options.values ?? new Map(),
      selectedValues: [],
      messageId: null,
    }, makeCtx(options.now ?? NOW)))
  );

  const callAwayCommand = (memberId: string, when?: string, now = NOW) => (
    runTestEffect(env, handleMemberCommand({
      id: "cmd-1",
      actorId: memberId,
      token: "cmd-token",
      channelId: null,
      name: "away",
      path: ["away"],
      values: when === undefined ? new Map() : new Map([["when", when]]),
      users: {},
    }, makeCtx(now)))
  );

  const createDraft = async (memberId: string, fromDate: string | null, toDate: string | null, reasonClass: AwayReason | null, now = NOW): Promise<string> => {
    const created = await runTestEffect(d1, awayCreate({ member_id: memberId }, { fromDate, toDate, reasonClass, now }));

    assert.ok(created.draft !== undefined);

    return created.draft.id;
  };

  const draftConsumed = (draftId: string): boolean => (
    requireRow(database, "SELECT consumed_at FROM member_command_actions WHERE id = ?", [draftId], Schema.Struct({ consumed_at: Schema.NullOr(Schema.String) })).consumed_at !== null
  );

  return {
    database,
    d1,
    db,
    env,
    counts: wrapped.counts,
    seedRaidSignup,
    signupState,
    absencesOf,
    botLogs,
    commandRowCount,
    installKey,
    callAddon,
    callAddonRaw,
    chatToolOf,
    callChat,
    callDiscordComponent,
    callAwayCommand,
    createDraft,
    draftConsumed,
    close: () => database.close(),
  };
}

function makeStubFileHandle(overrides: Partial<AuthorizedAwayFile> = {}): AuthorizedAwayFile {
  return {
    memberId: OWNER,
    rank: "raider",
    findDuplicate: () => Effect.succeed(undefined),
    prepareDraft: request => Effect.succeed({
      draftId: "draft00000000001",
      confirm: () => Effect.succeed({
        outcome: "confirmed",
        notice: { noticeId: "tok-1", from: request.from, to: request.to, reason: request.reason },
        withdrawnSignups: 1,
        recordLog: () => Effect.void,
      }),
    }),
    ...overrides,
  };
}

function makeStubConfirmHandle(overrides: Partial<AuthorizedAwayConfirm> = {}): AuthorizedAwayConfirm {
  return {
    memberId: OWNER,
    rank: "raider",
    confirm: () => Effect.succeed({
      outcome: "confirmed",
      notice: { noticeId: "tok-2", from: "2026-12-20", to: "2026-12-21", reason: "work" },
      withdrawnSignups: 2,
      recordLog: () => Effect.void,
    }),
    ...overrides,
  };
}

test("awayFile and awayConfirm reject invalid input before authorization, enforce raid rank, and die on empty memberId", async () => {
  let authorizeCalls = 0;

  const fileServices = (source: AwayFileSource, handle: AuthorizedAwayFile = makeStubFileHandle()) =>
    Context.make(AwayFileRequest, { source }).pipe(
      Context.add(AwayFileAccess, {
        authorize: () => {
          authorizeCalls += 1;

          return Effect.succeed(handle);
        },
      }),
      Context.add(RequestTime, { now: NOW }),
    );

  const confirmServices = (handle: AuthorizedAwayConfirm = makeStubConfirmHandle()) =>
    Context.make(AwayConfirmAccess, {
      authorize: () => {
        authorizeCalls += 1;

        return Effect.succeed(handle);
      },
    }).pipe(Context.add(RequestTime, { now: NOW }));

  for (const bad of [
    {},
    { from: "2026-12-20", to: "2026-12-21" },
    { from: "2026-02-30", to: "2026-12-21", reason: "work" },
    { from: "12/20", to: "2026-12-21", reason: "work" },
    { from: "2026-12-20", to: "2026-12-21", reason: "holiday" },
    { from: "2026-12-20", to: "2026-12-21", reason: "work", memberId: OTHER },
  ]) {
    const failed = await run(awayFile, bad, fileServices("chat"));

    assert.ok(Result.isFailure(failed));
    assert.ok(failed.failure instanceof InvalidInput, JSON.stringify(bad));
    assert.equal(failed.failure.message, AWAY_FILE_INVALID_MESSAGE);
  }

  assert.equal(authorizeCalls, 0);

  let prepareCalls = 0;

  const plainFile = await run(
    awayFile,
    { from: "2026-12-20", to: "2026-12-21", reason: "work" },
    fileServices("addon", makeStubFileHandle({
      rank: "member",
      prepareDraft: () => {
        prepareCalls += 1;

        return Effect.die(new Error("must not run"));
      },
    })),
  );

  assert.ok(Result.isFailure(plainFile));
  assert.ok(!(plainFile.failure instanceof InvalidInput));
  assert.equal(plainFile.failure.outcome, "refused");
  assert.equal(plainFile.failure.reason, "forbidden");
  assert.equal(prepareCalls, 0);

  await assert.rejects(
    run(awayFile, { from: "2026-12-20", to: "2026-12-21", reason: "work" }, fileServices("chat", makeStubFileHandle({ memberId: " " }))),
    /empty memberId/u,
  );

  for (const source of AWAY_FILE_SOURCES) {
    const out = await invoke(awayFile, { from: "2026-12-20", to: "2026-12-21", reason: "travel" }, fileServices(source));

    assert.equal(out.outcome, "saved");
    assert.equal(out.source, source);
    assert.equal(out.botLog, "recorded");
  }

  const confirmed = await run(awayConfirm, { draftId: "draft00000000001" }, confirmServices());

  assert.ok(Result.isSuccess(confirmed));
  assert.equal(confirmed.success.outcome, "saved");
  assert.equal(confirmed.success.source, "discord");
  assert.equal(confirmed.success.botLog, "recorded");
});

test("guild-time date rules refuse reversed and past ranges without touching the database", async t => {
  const h = createHarness();

  t.after(() => h.close());

  const reversed = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: OWNER, from: "2026-12-22", to: "2026-12-20", reason: "work", source: "chat", now: NOW }));

  assert.equal(reversed.kind, "refused");
  assert.deepEqual(reversed.decision, { outcome: "refused", source: "chat", reason: "invalid_dates", status: 400, message: AWAY_FILE_REVERSED_DATES_MESSAGE });

  const past = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: OWNER, from: "2026-12-10", to: "2026-12-15", reason: "work", source: "addon", now: NOW }));

  assert.equal(past.kind, "refused");
  assert.deepEqual(past.decision, { outcome: "refused", source: "addon", reason: "past_dates", status: 400, message: AWAY_FILE_PAST_DATES_MESSAGE });
  assert.equal(h.counts().memberReads, 0);

  const cstNow = "2026-12-17T02:00:00.000Z";

  assert.equal(guildLocalDate(cstNow), "2026-12-16");
  const cstPast = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: OWNER, from: "2026-12-15", to: "2026-12-15", reason: "work", source: "chat", now: cstNow }));

  assert.equal(cstPast.kind, "refused");
  assert.equal(cstPast.decision.reason, "past_dates");

  const cstToday = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: OWNER, from: "2026-12-16", to: "2026-12-16", reason: "work", source: "chat", now: cstNow }));

  assert.equal(cstToday.kind, "applied");
  assert.equal(cstToday.decision.outcome, "saved");

  const cdtNow = "2026-07-02T04:30:00.000Z";

  assert.equal(guildLocalDate(cdtNow), "2026-07-01");
  const cdtToday = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: OTHER, from: "2026-07-01", to: "2026-07-01", reason: "family", source: "addon", now: cdtNow }));

  assert.equal(cdtToday.kind, "applied");
  assert.equal(cdtToday.decision.outcome, "saved");
});

test("chat, installer, and the chat reply agree on filing, withdrawal, bot-log, duplicate behavior, and rank refusals", async t => {
  const h = createHarness();

  t.after(() => h.close());

  for (const [rank, id] of [
    ["raider", "400000000000000011"],
    ["founding", "400000000000000012"],
    ["trial", "400000000000000013"],
    ["reserve", "400000000000000014"],
    ["officer", "400000000000000015"],
    ["gm", "400000000000000016"],
  ] as const) {
    h.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2026-09-01T00:00:00.000Z')").run(id, `Rank ${rank}`, rank);
    const saved = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: id, from: "2026-12-20", to: "2026-12-20", reason: "other", source: "chat", now: NOW }));

    assert.equal(saved.kind, "applied", rank);
  }

  for (const [memberId, expectedReason, expectedMessage] of [
    [PLAIN, "forbidden", AWAY_FILE_FORBIDDEN_MESSAGE],
    [FORMER, "not_member", AWAY_FILE_NOT_MEMBER_MESSAGE],
    ["499999999999999999", "not_member", AWAY_FILE_NOT_MEMBER_MESSAGE],
  ] as const) {
    const before = h.counts();
    const res = await runTestEffect({ DB: h.db }, runAwayFile({ memberId, from: "2026-12-20", to: "2026-12-21", reason: "work", source: "chat", now: NOW }));

    assert.equal(res.kind, "refused", memberId);
    assert.equal(res.decision.reason, expectedReason);
    assert.equal(res.decision.status, 403);
    assert.equal(res.decision.message, expectedMessage);
    assert.equal(h.counts().draftInserts, before.draftInserts);
    assert.equal(h.counts().batches, before.batches);
    assert.deepEqual(projectAwayFiled(await runTestEffect({ DB: h.db }, runAwayFile({ memberId, source: "chat", now: NOW, from: "2026-12-20", to: "2026-12-21", reason: "work" }))), { error: expectedMessage });
  }

  h.seedRaidSignup(1, OWNER, "2026-12-21T02:00:00.000Z", "planned");
  h.seedRaidSignup(2, OWNER, "2026-12-24T02:00:00.000Z", "planned");
  h.seedRaidSignup(3, OWNER, "2026-12-22T02:00:00.000Z", "cancelled");
  h.seedRaidSignup(4, OWNER, "2026-12-15T02:00:00.000Z", "done");

  const chatSaved = await h.callChat(OWNER, { from: "2026-12-20", to: "2026-12-21", reason: "travel" });

  assert.equal(chatSaved.outcome, "saved");
  assert.equal(chatSaved.withdrawnSignups, 1);
  assert.equal(chatSaved.message, AWAY_FILE_SAVED_MESSAGE);
  assert.equal(chatSaved.notice?.reason, "travel");
  assert.equal(h.signupState(1, OWNER), "out");
  assert.equal(h.signupState(2, OWNER), "in");
  assert.equal(h.signupState(3, OWNER), "in");
  assert.equal(h.signupState(4, OWNER), "in");
  assert.equal(h.absencesOf(OWNER).length, 1);

  const ownerLogs = h.botLogs().filter(row => row.line.includes("Member 1"));

  assert.equal(ownerLogs.length, 1);
  assert.equal(ownerLogs[0]?.line, "• Member 1 away Dec 20–21 (travel)");

  const beforeDup = h.counts();
  const chatDup = await h.callChat(OWNER, { from: "2026-12-20", to: "2026-12-21", reason: "work" });

  assert.equal(chatDup.outcome, "unchanged");
  assert.equal(chatDup.message, AWAY_FILE_UNCHANGED_MESSAGE);
  assert.equal(chatDup.notice?.reason, "travel");
  assert.equal(chatDup.notice?.noticeId, chatSaved.notice?.noticeId);
  assert.equal(h.counts().draftInserts, beforeDup.draftInserts);

  const addonKey = await h.installKey(OWNER);
  const addonDup = await h.callAddon(addonKey, "cmd-dup-0001", { from: "2026-12-20", to: "2026-12-21", reason: "family" });

  assert.equal(addonDup?.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await addonDup?.json()), {
    outcome: "applied",
    reason: "",
    message: AWAY_FILE_UNCHANGED_MESSAGE,
    event_id: "",
    result: "unchanged",
  });
  assert.equal(h.botLogs().filter(row => row.line.includes("Member 1")).length, 1);

  const [first, second] = await Promise.all([
    runTestEffect({ DB: h.db }, runAwayFile({ memberId: OTHER, from: "2026-12-28", to: "2026-12-29", reason: "family", source: "chat", now: NOW })),
    runTestEffect({ DB: h.db }, runAwayFile({ memberId: OTHER, from: "2026-12-28", to: "2026-12-29", reason: "work", source: "addon", now: NOW })),
  ]);

  assert.equal(first.kind, "applied");
  assert.equal(second.kind, "applied");
  assert.deepEqual([first.decision.outcome, second.decision.outcome].sort(), ["saved", "unchanged"]);
  assert.equal(h.absencesOf(OTHER).length, 1);
  assert.equal(h.botLogs().filter(row => row.line.includes("Member 2")).length, 1);
});

test("filing finds a duplicate beyond the display limit and reports an unavailable read after a race", async t => {
  const h = createHarness();

  t.after(() => h.close());

  for (let day = 17; day <= 25; day += 1) {
    h.database.prepare(
      "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, action_id, removal_token) VALUES (?, ?, ?, 'work', ?, NULL, ?)",
    ).run(OWNER, `2026-12-${day}`, `2026-12-${day}`, NOW, `tok-${day}`);
  }

  const list = await runTestEffect(h.d1, awayList({ member_id: OWNER }, { now: NOW }));

  assert.equal(list?.absences.length, 8);
  assert.equal(list?.omittedCount, 1);

  const dates = { from: "2026-12-25", to: "2026-12-25", reason: "travel" } as const;
  const chat = await h.callChat(OWNER, dates);

  assert.equal(chat.outcome, "unchanged");
  assert.equal(chat.notice?.reason, "work");

  const reply = await h.callAddon(await h.installKey(OWNER), "cmd-large-list", dates);

  assert.equal(reply?.status, 200);
  assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await reply?.json()).result, "unchanged");
  assert.equal(h.counts().draftInserts, 0);
  assert.equal(h.absencesOf(OWNER).length, 9);

  const twinFault = createHarness({
    onDraftInsert: () => {
      twinFault.database.prepare(
        "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES (?, '2026-12-25', '2026-12-25', 'work', ?)",
      ).run(OWNER, NOW);
    },
    onAwayList: count => {
      if (count >= 2) throw new Error("twin read failed");
    },
  });

  t.after(() => twinFault.close());

  const unreadableTwin = await runTestEffect({ DB: twinFault.db }, runAwayFile({ memberId: OWNER, from: "2026-12-25", to: "2026-12-25", reason: "travel", source: "chat", now: NOW }));

  assert.equal(unreadableTwin.kind, "unavailable_evidence");
  assert.equal(unreadableTwin.decision.reason, "read");
  assert.equal(twinFault.absencesOf(OWNER).length, 1);
});

test("signed Discord confirmation preserves draft, edit, actor, rank, expiry, replay, and signature checks", async t => {
  const h = createHarness();

  t.after(() => h.close());

  const modalRes = await h.callAwayCommand(OWNER);

  assert.ok(modalRes !== null);
  const opened = Schema.decodeUnknownSync(discordModalSchema, strictFields)(await modalRes.json());

  const editedPreview = await h.callDiscordComponent(OWNER, opened.data.custom_id, {
    type: 5,
    values: new Map([["from", "2026-12-22"], ["to", "2026-12-23"], ["reason", "family"]]),
  });

  assert.ok(editedPreview !== null);
  const previewBody = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await editedPreview.json());

  assert.match(previewBody.data.content, /Confirm or Edit/u);

  const rowSchema = Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String, label: Schema.String })) });
  const buttons = Schema.decodeUnknownSync(Schema.Array(rowSchema))(previewBody.data.components)[0]?.components ?? [];
  const confirmId = buttons.find(item => item.label === "Confirm")?.custom_id;
  const editId = buttons.find(item => item.label === "Edit")?.custom_id;

  assert.ok(confirmId !== undefined && editId !== undefined);
  const draftId = confirmId.split(":")[4] ?? "";

  const reopenModal = await h.callDiscordComponent(OWNER, editId, { type: 3 });

  assert.ok(reopenModal !== null);
  assert.equal(Schema.decodeUnknownSync(discordModalSchema, strictFields)(await reopenModal.json()).type, 9);

  assert.equal(await h.callDiscordComponent(OWNER, confirmId.replace(/:([a-zA-Z0-9_-])(?=[a-zA-Z0-9_-]{42}$)/u, (_, first) => first === "A" ? ":B" : ":A")), null);
  assert.equal(await h.callDiscordComponent(OWNER, await signCommandId("other", "confirm", draftId, SECRET)), null);
  assert.equal(await h.callDiscordComponent(OWNER, confirmId, { type: 5 }), null);

  const wrongActor = await h.callDiscordComponent(OTHER, confirmId);

  assert.ok(wrongActor !== null);
  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await wrongActor.json()).data.content, AWAY_FILE_NOT_FOUND_MESSAGE);
  assert.equal(h.draftConsumed(draftId), false);

  const beforeDenied = h.counts().batches;
  const plainReply = await h.callDiscordComponent(PLAIN, confirmId);

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await plainReply?.json()).data.content, "Only raid ranks can post away notices.");
  const formerReply = await h.callDiscordComponent(FORMER, confirmId);

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await formerReply?.json()).data.content, AWAY_FILE_NOT_FOUND_MESSAGE);
  assert.equal(h.counts().batches, beforeDenied);

  const expiredReply = await h.callDiscordComponent(OWNER, confirmId, { now: "2026-12-16T18:16:00.000Z" });

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await expiredReply?.json()).data.content, "That away notice expired. Use `/away` again.");
  assert.equal(h.absencesOf(OWNER).length, 0);

  h.seedRaidSignup(10, OWNER, "2026-12-23T02:00:00.000Z", "planned");
  const confirmedReply = await h.callDiscordComponent(OWNER, confirmId);

  assert.match(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await confirmedReply?.json()).data.content, /^Away notice saved for .+ to .+\. 1 sign-up\(s\) withdrawn\.$/u);
  assert.equal(h.signupState(10, OWNER), "out");
  assert.equal(h.botLogs().length, 1);
  assert.equal(h.botLogs()[0]?.key, `away:${draftId}`);

  const replayReply = await h.callDiscordComponent(OWNER, confirmId);

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await replayReply?.json()).data.content, "That away notice is already saved.");
  assert.equal(h.absencesOf(OWNER).length, 1);
  assert.equal(h.botLogs().length, 1);

  const secondDraft = await h.createDraft(OWNER, "2026-12-22", "2026-12-23", "work");
  const secondReply = await h.callDiscordComponent(OWNER, await signCommandId("member", "confirm", secondDraft, SECRET));

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await secondReply?.json()).data.content, "That away notice is already saved.");
  assert.equal(h.absencesOf(OWNER).length, 1);
  assert.equal(h.botLogs().length, 1);

  const race = createHarness({
    onMemberRead: count => {
      if (count === 1) race.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(OWNER);
    },
  });

  t.after(() => race.close());
  const raceDraft = await race.createDraft(OWNER, "2026-12-26", "2026-12-26", "work");
  const raceReply = await race.callDiscordComponent(OWNER, await signCommandId("member", "confirm", raceDraft, SECRET));

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await raceReply?.json()).data.content, "Only raid ranks can post away notices.");
  assert.equal(race.absencesOf(OWNER).length, 0);
});

test("missing post-batch absence row uses fallback notice for filing and skips bot log for Discord confirm", async t => {
  const h = createHarness({
    hideAbsenceAfterBatch: true,
  });

  t.after(() => h.close());

  const filed = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: OWNER, from: "2026-12-20", to: "2026-12-21", reason: "travel", source: "chat", now: NOW }));

  assert.equal(filed.kind, "applied");
  assert.equal(filed.decision.outcome, "saved");
  assert.deepEqual(filed.decision.notice, { from: "2026-12-20", to: "2026-12-21", reason: "travel" });
  assert.equal(filed.decision.botLog, "recorded");
  assert.equal(h.botLogs().length, 1);

  const draftId = await h.createDraft(OTHER, "2026-12-22", "2026-12-22", "work");
  const confirmed = await runTestEffect({ DB: h.db }, runAwayConfirm({ memberId: OTHER, draftId, now: NOW }));

  assert.equal(confirmed.kind, "applied");
  assert.equal("notice" in confirmed.decision, false);
  assert.equal(confirmed.decision.botLog, "skipped");
  assert.equal(h.botLogs().length, 1);

  const draftId2 = await h.createDraft(OTHER, "2026-12-23", "2026-12-23", "work");
  const reply = await h.callDiscordComponent(OTHER, await signCommandId("member", "confirm", draftId2, SECRET));

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await reply?.json()).data.content, "Away notice saved for the selected dates. 0 sign-up(s) withdrawn.");
});

test("separates pre-commit failures, unknown_commit, post-save bot-log failures, and LeaseLost", async t => {
  const profileDown = new Error("profile down");
  const listDown = new Error("list down");
  const insertDown = new Error("insert down");
  const editDown = new Error("edit down");
  const confirmReadDown = new Error("confirm read down");

  const preCommitCases: readonly { readonly name: string; readonly hooks: DbHooks; readonly reason: string; readonly message: string; readonly operation?: string; readonly expectedCause?: Error }[] = [
    { name: "profile read", hooks: { onMemberRead: () => { throw profileDown; } }, reason: "access", message: AWAY_FILE_ACCESS_UNAVAILABLE_MESSAGE, operation: "member-command.profile", expectedCause: profileDown },
    { name: "awayList read", hooks: { onAwayList: () => { throw listDown; } }, reason: "read", message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE, operation: "member-command.awayList", expectedCause: listDown },
    { name: "draft insert", hooks: { onDraftInsert: () => { throw insertDown; } }, reason: "draft", message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE, operation: "member-command.awayCreate", expectedCause: insertDown },
    { name: "draft edit throw", hooks: { onDraftEdit: async () => { throw editDown; } }, reason: "draft", message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE, operation: "member-command.awayEdit", expectedCause: editDown },
    { name: "draft edit expired", hooks: { onDraftEdit: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }) }, reason: "draft_expired", message: AWAY_FILE_DRAFT_EXPIRED_MESSAGE },
    { name: "draft read before batch", hooks: { onDraftRead: count => { if (count === 2) throw confirmReadDown; } }, reason: "read", message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE, operation: "member-command.awayConfirm", expectedCause: confirmReadDown },
    { name: "missing batch binding", hooks: { omitBatch: true }, reason: "binding", message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE },
  ];

  for (const scenario of preCommitCases) {
    const h = createHarness(scenario.hooks);

    t.after(() => h.close());
    const res = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: OWNER, from: "2026-12-20", to: "2026-12-21", reason: "work", source: "addon", now: NOW }));

    assert.equal(res.kind, "unavailable_evidence", scenario.name);
    assert.equal(res.decision.reason, scenario.reason, scenario.name);
    assert.equal(res.decision.message, scenario.message, scenario.name);
    assert.equal("cause" in res.decision, false, scenario.name);

    if (scenario.reason === "binding" || scenario.reason === "draft_expired") {
      assert.equal("cause" in res, false, scenario.name);
    } else {
      assert.ok(res.cause instanceof D1Failed, scenario.name);
      assert.equal(res.cause.operation, scenario.operation, scenario.name);
      assert.equal(res.cause.cause, scenario.expectedCause, scenario.name);
    }

    assert.equal(h.counts().batches, 0, scenario.name);
    assert.equal(h.absencesOf(OWNER).length, 0, scenario.name);
    assert.equal(h.botLogs().length, 0, scenario.name);
    const chatFixture = createHarness(scenario.hooks);

    t.after(() => chatFixture.close());
    const chatReply = projectAwayFiled(await runTestEffect({ DB: chatFixture.db }, runAwayFile({ memberId: OWNER, source: "chat", now: NOW, from: "2026-12-20", to: "2026-12-21", reason: "work" })));

    assert.deepEqual(chatReply, { error: scenario.message, retryable: true }, scenario.name);
  }

  for (const [confirmOutcome, expectedReason, expectedMessage] of [
    ["expired", "draft_expired", AWAY_FILE_DRAFT_EXPIRED_MESSAGE],
    ["unknown", "draft", AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE],
  ] as const) {
    const services = Context.make(AwayFileRequest, { source: "addon" }).pipe(
      Context.add(AwayFileAccess, {
        authorize: () => Effect.succeed(makeStubFileHandle({
          prepareDraft: () => Effect.succeed({
            draftId: "draftretry000001",
            confirm: () => Effect.succeed({ outcome: confirmOutcome }),
          }),
        })),
      }),
      Context.add(RequestTime, { now: NOW }),
    );

    const res = await run(awayFile, { from: "2026-12-20", to: "2026-12-20", reason: "work" }, services);

    assert.ok(Result.isFailure(res));
    assert.ok(!(res.failure instanceof InvalidInput));
    assert.deepEqual(res.failure, {
      outcome: "unavailable_evidence",
      source: "addon",
      reason: expectedReason,
      message: expectedMessage,
    });
  }

  const discordPre = createHarness({ onDraftRead: () => { throw new Error("action read down"); } });

  t.after(() => discordPre.close());
  const preDraft = await discordPre.createDraft(OWNER, "2026-12-20", "2026-12-20", "work");
  const preSigned = await signCommandId("member", "confirm", preDraft, SECRET);
  const preReply = await discordPre.callDiscordComponent(OWNER, preSigned);

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await preReply?.json()).data.content, "The bot didn't get an answer. Try again in a minute.");
  assert.equal(discordPre.counts().batches, 0);

  const batchAborted = new Error("batch aborted");

  const beforeCommit = createHarness({
    onBatch: async () => { throw batchAborted; },
  });

  t.after(() => beforeCommit.close());
  const unkBefore = await runTestEffect({ DB: beforeCommit.db }, runAwayFile({ memberId: OWNER, from: "2026-12-20", to: "2026-12-20", reason: "work", source: "chat", now: NOW }));

  assert.equal(unkBefore.kind, "unknown_commit");
  assert.equal(unkBefore.decision.message, AWAY_FILE_UNKNOWN_COMMIT_MESSAGE);
  assert.ok(unkBefore.cause instanceof D1Failed);
  assert.equal(unkBefore.cause.operation, "member-command.awayConfirm");
  assert.equal(unkBefore.cause.cause, batchAborted);
  assert.equal("cause" in unkBefore.decision, false);
  assert.equal(beforeCommit.absencesOf(OWNER).length, 0);
  assert.throws(() => projectAwayFiled(unkBefore), error => error === batchAborted);

  const unkDraft = await beforeCommit.createDraft(OWNER, "2026-12-20", "2026-12-20", "work");
  const unkReply = await beforeCommit.callDiscordComponent(OWNER, await signCommandId("member", "confirm", unkDraft, SECRET));

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await unkReply?.json()).data.content, AWAY_FILE_UNKNOWN_COMMIT_MESSAGE);

  let dropAck = true;

  const lostAck = createHarness({
    onBatch: async (_queries, execute) => {
      const results = await execute();

      if (dropAck) {
        dropAck = false;
        throw new Error("ack lost");
      }

      return results;
    },
  });

  t.after(() => lostAck.close());
  const lostKey = await lostAck.installKey(OWNER);
  const lostResp = await lostAck.callAddon(lostKey, "cmd-lost-0001", { from: "2026-12-20", to: "2026-12-21", reason: "travel" });

  assert.equal(lostResp?.status, 503);
  assert.deepEqual(Schema.decodeUnknownSync(addonErrorSchema, strictFields)(await lostResp?.json()), { error: "retryable" });
  assert.equal(lostAck.commandRowCount(OWNER, "cmd-lost-0001"), 1);
  assert.equal(lostAck.absencesOf(OWNER).length, 1);

  const retried = await lostAck.callAddon(lostKey, "cmd-lost-0001", { from: "2026-12-20", to: "2026-12-21", reason: "travel" });

  assert.equal(retried?.status, 200);
  assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await retried?.json()).result, "saved");
  assert.equal(lostAck.absencesOf(OWNER).length, 1);

  dropAck = true;
  const lostDraft = await lostAck.createDraft(OTHER, "2026-12-22", "2026-12-22", "work");
  const lostSigned = await signCommandId("member", "confirm", lostDraft, SECRET);
  const lostDiscord = await lostAck.callDiscordComponent(OTHER, lostSigned);

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await lostDiscord?.json()).data.content, AWAY_FILE_UNKNOWN_COMMIT_MESSAGE);
  const replayDiscord = await lostAck.callDiscordComponent(OTHER, lostSigned);

  assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await replayDiscord?.json()).data.content, "That away notice is already saved.");
  assert.equal(lostAck.absencesOf(OTHER).length, 1);

  const labelDown = new Error("label down");
  const logDown = new Error("log down");

  for (const [label, hooks, operation, expectedCause] of [
    ["memberLabel", { onMemberLabelRead: () => { throw labelDown; } }, "bot-log.readMemberDisplayName", labelDown],
    ["botEventStatement", { onBotLogInsert: async () => { throw logDown; } }, "bot-log.insertEvent", logDown],
  ] as const) {
    const h = createHarness(hooks);

    t.after(() => h.close());
    const filed = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: OWNER, from: "2026-12-20", to: "2026-12-21", reason: "work", source: "chat", now: NOW }));

    assert.equal(filed.kind, "applied", label);
    assert.equal(filed.decision.outcome, "saved", label);
    assert.equal(filed.decision.botLog, "failed", label);
    assert.ok(filed.logCause instanceof D1Failed, label);
    assert.equal(filed.logCause.operation, operation, label);
    assert.equal(filed.logCause.cause, expectedCause, label);
    assert.equal("logCause" in filed.decision, false, label);
    assert.equal(h.absencesOf(OWNER).length, 1, label);
    assert.equal(h.botLogs().length, 0, label);

    const draftId = await h.createDraft(OTHER, "2026-12-22", "2026-12-22", "family");
    const reply = await h.callDiscordComponent(OTHER, await signCommandId("member", "confirm", draftId, SECRET));

    assert.match(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await reply?.json()).data.content, /^Away notice saved for /u, label);
    assert.equal(h.absencesOf(OTHER).length, 1, label);
  }

  const leaseRead = new LeaseLost("read lease");
  const leaseBatch = new LeaseLost("batch lease");
  const leaseLog = new LeaseLost("log lease");

  for (const [leaseErr, hooks] of [
    [leaseRead, { onMemberRead: () => { throw leaseRead; } }],
    [leaseBatch, { onBatch: async () => { throw leaseBatch; } }],
    [leaseLog, { onBotLogInsert: async () => { throw leaseLog; } }],
  ] satisfies readonly (readonly [LeaseLost, DbHooks])[]) {
    const h = createHarness(hooks);

    t.after(() => h.close());
    await assert.rejects(runTestEffect({ DB: h.db }, runAwayFile({ memberId: OWNER, from: "2026-12-20", to: "2026-12-20", reason: "work", source: "chat", now: NOW })), error => error === leaseErr);
    const draftId = await h.createDraft(OTHER, "2026-12-21", "2026-12-21", "work");
    const signed = await signCommandId("member", "confirm", draftId, SECRET);

    await assert.rejects(h.callDiscordComponent(OTHER, signed), error => error === leaseErr);
  }

  const directServices = Context.make(AwayFileRequest, { source: "chat" }).pipe(
    Context.add(AwayFileAccess, {
      authorize: () => Effect.succeed(makeStubFileHandle({
        prepareDraft: request => Effect.succeed({
          draftId: "draftlogfail0001",
          confirm: () => Effect.succeed({
            outcome: "confirmed",
            notice: { noticeId: "tok-lf", from: request.from, to: request.to, reason: request.reason },
            withdrawnSignups: 0,
            recordLog: () => Effect.fail(new AwayFileLogFailed()),
          }),
        }),
      })),
    }),
    Context.add(RequestTime, { now: NOW }),
  );

  const direct = await run(awayFile, { from: "2026-12-20", to: "2026-12-20", reason: "work" }, directServices);

  assert.ok(Result.isSuccess(direct));
  assert.equal(direct.success.outcome, "saved");
  assert.equal(direct.success.botLog, "failed");
  assert.equal("logCause" in direct.success, false);

  const directUnavailable = await run(
    awayConfirm,
    { draftId: "draftunavail0001" },
    Context.make(AwayConfirmAccess, {
      authorize: () => Effect.succeed(makeStubConfirmHandle({
        confirm: () => Effect.fail(new AwayFileEvidenceUnavailable({ reason: "read", message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE })),
      })),
    }).pipe(Context.add(RequestTime, { now: NOW })),
  );

  assert.ok(Result.isFailure(directUnavailable) && !(directUnavailable.failure instanceof InvalidInput));
  assert.deepEqual(directUnavailable.failure, {
    outcome: "unavailable_evidence",
    source: "discord",
    reason: "read",
    message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE,
  });
  assert.equal("cause" in directUnavailable.failure, false);

  const directUnknown = await run(
    awayConfirm,
    { draftId: "draftunknown0001" },
    Context.make(AwayConfirmAccess, {
      authorize: () => Effect.succeed(makeStubConfirmHandle({
        confirm: () => Effect.fail(new AwayFileCommitUnknown({ message: AWAY_FILE_UNKNOWN_COMMIT_MESSAGE })),
      })),
    }).pipe(Context.add(RequestTime, { now: NOW })),
  );

  assert.ok(Result.isFailure(directUnknown) && !(directUnknown.failure instanceof InvalidInput));
  assert.deepEqual(directUnknown.failure, {
    outcome: "unknown_commit",
    source: "discord",
    draftId: "draftunknown0001",
    message: AWAY_FILE_UNKNOWN_COMMIT_MESSAGE,
  });
  assert.equal("cause" in directUnknown.failure, false);
});

async function openAwayApi(t: TestContext) {
  const stack = quietStack();

  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const channel = stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, "file my away notice");

  await stack.hook(runId, channel, member, "file my away notice", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = '2099-01-01T00:00:00.000Z' WHERE run_id = ?").run(runId);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1,
    requester: member,
    guild: STACK_GUILD_ID,
    channel,
    dm: true,
    run: runId,
    exp: Math.floor(Date.parse(NOW) / 1_000) + RUN_TOKEN_SECONDS,
  });

  return { stack, member, runId, token };
}

test("handleAgentTool distinguishes pre-commit error, unconfirmed unknown_commit, saved post-save log failure, and 409 LeaseLost", async t => {
  const { stack, member, runId, token } = await openAwayApi(t);

  stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(NOW, runId);

  const invokeApi = async (db: D1Database, callId: string, args: FilingArgs) => {
    const response = await runPrepared(db, prepareAgentTool(new Request("https://tools.test/agent-tools/write/file_my_time_off", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: JSON.stringify(args) }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
  };

  const preCommit = await invokeApi(
    wrapDatabase(stack.env.DB, { onMemberRead: () => { throw new Error("read down"); } }).db,
    "call-1",
    { from: "2026-12-20", to: "2026-12-21", reason: "work" },
  );

  assert.equal(preCommit.status, 200);
  assert.deepEqual(preCommit.body, { text: JSON.stringify({ error: AWAY_FILE_ACCESS_UNAVAILABLE_MESSAGE }), isError: false });

  const postDispatch = await invokeApi(
    wrapDatabase(stack.env.DB, {
      onBatch: async (_queries, execute) => {
        await execute();
        throw new Error("ack lost");
      },
    }).db,
    "call-2",
    { from: "2026-12-20", to: "2026-12-21", reason: "work" },
  );

  assert.equal(postDispatch.status, 200);
  assert.deepEqual(postDispatch.body, { text: unconfirmedWrite.text, isError: true });
  assert.equal(requireRow(stack.database, "SELECT COUNT(*) AS n FROM absences WHERE member_id = ?", [member], countSchema).n, 1);

  const logFailed = await invokeApi(
    wrapDatabase(stack.env.DB, { onBotLogInsert: async () => { throw new Error("log down"); } }).db,
    "call-3",
    { from: "2026-12-24", to: "2026-12-25", reason: "family" },
  );

  assert.equal(logFailed.status, 200);
  assert.equal(logFailed.body.isError, false);
  assert.equal(Schema.decodeUnknownSync(chatResultSchema)(JSON.parse(logFailed.body.text)).outcome, "saved");

  for (const [callId, hooks] of [
    ["call-4", { onMemberRead: () => { throw new LeaseLost("closed"); } }],
    ["call-5", { onBotLogInsert: async () => { throw new LeaseLost("closed"); } }],
  ] as const) {
    const closed = await invokeApi(wrapDatabase(stack.env.DB, hooks).db, callId, { from: "2026-12-27", to: "2026-12-28", reason: "travel" });

    assert.equal(closed.status, 409, callId);
    assert.deepEqual(closed.body, { text: JSON.stringify({ error: "The run is closed." }), isError: true }, callId);
  }
});

test("concurrent calls isolate per-request failures", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const paused = deferred();
  const release = deferred();
  const causeA = new Error("isolated fault a");
  const causeB = new Error("isolated fault b");

  const failingDbA = wrapDatabase(h.d1, {
    onBatch: async () => {
      paused.resolve();
      await release.promise;
      throw causeA;
    },
  }).db;

  const failingDbB = wrapDatabase(h.d1, { onMemberRead: () => { throw causeB; } }).db;
  const pendingA = runTestEffect({ DB: failingDbA }, runAwayFile({ memberId: OWNER, from: "2026-12-20", to: "2026-12-20", reason: "work", source: "chat", now: NOW }));

  await paused.promise;

  const [failedB, succeeded] = await Promise.all([
    runTestEffect({ DB: failingDbB }, runAwayFile({ memberId: OWNER, from: "2026-12-20", to: "2026-12-20", reason: "work", source: "chat", now: NOW })),
    runTestEffect({ DB: h.d1 }, runAwayFile({ memberId: OTHER, from: "2026-12-21", to: "2026-12-21", reason: "travel", source: "addon", now: NOW })),
  ]);

  release.resolve();
  const failedA = await pendingA;

  assert.ok(failedA.kind === "unknown_commit" && failedA.cause instanceof D1Failed && failedA.cause.operation === "member-command.awayConfirm" && failedA.cause.cause === causeA && !("cause" in failedA.decision));
  assert.ok(failedB.kind === "unavailable_evidence" && failedB.cause instanceof D1Failed && failedB.cause.operation === "member-command.profile" && failedB.cause.cause === causeB && !("cause" in failedB.decision));
  assert.ok(succeeded.kind === "applied" && !("logCause" in succeeded));
  assert.equal(h.absencesOf(OTHER).length, 1);

  const logPaused = deferred();
  const logRelease = deferred();
  const logCauseA = new Error("isolated log fault a");
  const logCauseB = new Error("isolated log fault b");
  const logDraftA = await h.createDraft(OWNER, "2026-12-22", "2026-12-22", "work");
  const logDraftB = await h.createDraft(OTHER, "2026-12-23", "2026-12-23", "family");

  const logDbA = wrapDatabase(h.d1, {
    onBotLogInsert: async () => {
      logPaused.resolve();
      await logRelease.promise;
      throw logCauseA;
    },
  }).db;

  const logDbB = wrapDatabase(h.d1, { onBotLogInsert: async () => { throw logCauseB; } }).db;
  const pendingLogA = runTestEffect({ DB: logDbA }, runAwayConfirm({ memberId: OWNER, draftId: logDraftA, now: NOW }));

  await logPaused.promise;
  const logB = await runTestEffect({ DB: logDbB }, runAwayConfirm({ memberId: OTHER, draftId: logDraftB, now: NOW }));
  logRelease.resolve();
  const logA = await pendingLogA;

  assert.ok(logA.kind === "applied" && logA.logCause instanceof D1Failed && logA.logCause.operation === "bot-log.insertEvent" && logA.logCause.cause === logCauseA && !("logCause" in logA.decision));
  assert.ok(logB.kind === "applied" && logB.logCause instanceof D1Failed && logB.logCause.operation === "bot-log.insertEvent" && logB.logCause.cause === logCauseB && !("logCause" in logB.decision));

  assert.equal(fileMyTimeOffContract.name, "file_my_time_off");
  assert.deepEqual(fileMyTimeOffContract.access, { access: "write", who: "member", where: "anywhere", private: true });
  assert.equal(
    await runPure(projectAwayFileTool(() => Effect.promise(async () => ({ error: AWAY_FILE_ACCESS_UNAVAILABLE_MESSAGE, retryable: true }))).run("{}")),
    JSON.stringify({ error: AWAY_FILE_ACCESS_UNAVAILABLE_MESSAGE }),
  );
});

test("the installer replays a prior filing receipt without restoring the notice or withdrawing a new signup", async t => {
  const h = createHarness();

  t.after(() => h.close());

  const key = await h.installKey(OWNER);
  const handler = t.mock.method(awayFile, "handler");
  const commandId = "legacy-away-1";
  const filing = { from: "2026-12-20", to: "2026-12-21", reason: "work" };

  const digest = "9a06e18be4b39f1f062d864e38450d8bdb4d3e72b3cb14465a5ce5f3f6977c5c";

  const reply = {
    outcome: "applied",
    reason: "",
    message: "Saved. The signups inside these dates were withdrawn.",
    event_id: "",
    result: "saved",
  };

  h.database.prepare(`
    INSERT INTO addon_calendar_commands
      (member_id, command_id, op, digest, outcome, reason, message, event_id, result, created_at)
    VALUES (?, ?, 'away', ?, ?, ?, ?, ?, ?, ?)
  `).run(OWNER, commandId, digest, reply.outcome, reply.reason, reply.message, reply.event_id, reply.result, NOW);
  h.seedRaidSignup(83, OWNER, "2026-12-21T02:00:00.000Z");

  const replay = await h.callAddon(key, commandId, filing);

  assert.equal(replay?.status, 200);
  assert.deepEqual(await replay?.json(), reply);

  const conflict = await h.callAddon(key, commandId, { ...filing, reason: "travel" });

  assert.equal(conflict?.status, 200);
  assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await conflict?.json()).reason, "key_conflict");
  assert.equal(handler.mock.callCount(), 0);
  assert.deepEqual(h.absencesOf(), []);
  assert.equal(h.signupState(83, OWNER), "in");
  assert.equal(h.database.prepare("SELECT 1 FROM member_command_actions").get(), undefined);
});

for (const fault of ["lost reply", "claim takeover"] as const) {
  test(`installer filing cannot restore a removed notice after ${fault}`, async t => {
    const started = deferred();
    const resume = deferred();
    let first = true;

    const h = createHarness({
      onBatch: async (queries, execute) => {
        if (!first || !queries.some(query => query.includes("INSERT INTO absences"))) return execute();
        first = false;

        if (fault === "lost reply") {
          await execute();
          throw new Error("lost confirmation reply");
        }

        started.resolve();
        await resume.promise;

        return execute();
      },
    });

    t.after(() => h.close());
    const key = await h.installKey(OWNER);
    const file = (now: string) => h.callAddon(key, "away-retry-001", { from: "2026-12-20", to: "2026-12-21", reason: "work" }, now);

    h.seedRaidSignup(81, OWNER, "2026-12-21T02:00:00.000Z");
    const original = file(NOW);

    if (fault === "lost reply") {
      assert.equal((await original)?.status, 503);
    } else {
      await started.promise;
      assert.equal((await file("2026-12-16T18:03:00.000Z"))?.status, 200);
    }

    const token = h.absencesOf()[0]?.removal_token;

    assert.ok(token);
    assert.equal(h.signupState(81, OWNER), "out");
    assert.equal(await runTestEffect(h.d1, awayRemove({ member_id: OWNER }, { removalToken: token })), "removed");
    h.database.prepare("UPDATE signups SET state = 'in' WHERE raid_id = 81").run();
    resume.resolve();
    const replay = await (fault === "lost reply" ? file("2026-12-16T18:04:00.000Z") : original);

    assert.equal(h.absencesOf().length, 0, "the removal must survive");
    assert.equal(h.signupState(81, OWNER), "in");
    assert.equal(replay?.status, 200);
    assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await replay?.json()).result, "saved");
  });
}

test("installer receipt failure rolls back the notice and withdrawals", async t => {
  const h = createHarness();

  t.after(() => h.close());
  h.seedRaidSignup(82, OWNER, "2026-12-21T02:00:00.000Z");
  const key = await h.installKey(OWNER);
  const file = () => h.callAddon(key, "away-rollback-01", { from: "2026-12-20", to: "2026-12-21", reason: "family" });

  h.database.exec(`CREATE TRIGGER stop_receipt BEFORE UPDATE ON addon_calendar_commands
    WHEN NEW.outcome = 'applied' BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
  assert.equal((await file())?.status, 503);
  assert.equal(h.absencesOf().length, 0);
  assert.equal(h.signupState(82, OWNER), "in");
  assert.equal(h.botLogs().length, 0);
  h.database.exec("DROP TRIGGER stop_receipt");
  assert.equal((await file())?.status, 200);
  assert.equal(h.absencesOf().length, 1);
  assert.equal(h.signupState(82, OWNER), "out");
  assert.equal(h.botLogs().length, 1);
});

test("a Discord confirmation applies only to the dates in its preview", async t => {
  const h = createHarness();

  t.after(() => h.close());

  const controls = Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String, label: Schema.String })) });

  async function submit(modalResponse: Response | null, date: string) {
    const modal = Schema.decodeUnknownSync(discordModalSchema, strictFields)(await modalResponse?.json());

    const preview = await h.callDiscordComponent(OWNER, modal.data.custom_id, {
      type: 5,
      values: new Map([["from", date], ["to", date], ["reason", "work"]]),
    });

    const reply = Schema.decodeUnknownSync(discordReplySchema, strictFields)(await preview?.json());
    const buttons = Schema.decodeUnknownSync(Schema.Array(controls))(reply.data.components)[0]?.components ?? [];
    const confirm = buttons.find(button => button.label === "Confirm")?.custom_id;
    const edit = buttons.find(button => button.label === "Edit")?.custom_id;

    assert.ok(confirm && edit);

    return { confirm, edit };
  }

  const first = await submit(await h.callAwayCommand(OWNER), "2026-12-22");
  const second = await submit(await h.callDiscordComponent(OWNER, first.edit), "2026-12-23");

  await h.callDiscordComponent(OWNER, first.edit, {
    type: 5,
    values: new Map([["from", "2026-12-24"], ["to", "2026-12-24"], ["reason", "travel"]]),
  });
  await h.callDiscordComponent(OWNER, first.confirm);
  assert.equal(h.absencesOf(OWNER).length, 0, "old preview must not save the new dates");
  await h.callDiscordComponent(OWNER, second.confirm);

  const saved = h.absencesOf(OWNER);

  assert.equal(saved.length, 1);
  assert.equal(saved[0]?.from_date, "2026-12-23");
  assert.equal(saved[0]?.reason_class, "work");
});

test("composed away filing keeps draft causes local", async t => {
  const h = createHarness();

  t.after(() => h.close());

  const chatSaved = await h.callChat(OWNER, { from: "2026-12-20", to: "2026-12-21", reason: "work" });

  assert.equal(chatSaved.outcome, "saved");

  const duplicate = await h.callChat(OWNER, { from: "2026-12-20", to: "2026-12-21", reason: "work" });

  assert.equal(duplicate.outcome, "unchanged");

  const key = await h.installKey(OWNER);
  const addonRes = await h.callAddon(key, "away-file-handler-01", { from: "2026-12-22", to: "2026-12-23", reason: "travel" });

  assert.equal(addonRes?.status, 200);

  const rawCause = new Error("draft-insert-secret-cause");

  const faultDb = wrapDatabase(h.d1, {
    onDraftInsert: () => {
      throw rawCause;
    },
  }).db;

  const failed = await runTestEffect({ DB: faultDb }, runAwayFile({ memberId: OTHER, from: "2026-12-24", to: "2026-12-25", reason: "family", source: "chat", now: NOW }));

  assert.equal(failed.kind, "unavailable_evidence");
  assert.equal(failed.decision.reason, "draft");
  assert.ok(failed.cause instanceof D1Failed);
  assert.equal(failed.cause.operation, "member-command.awayCreate");
  assert.equal(failed.cause.cause, rawCause);
  assert.equal(JSON.stringify(failed.decision).includes("draft-insert-secret-cause"), false);
});

test("real chat, installer, and signed confirmation paths handle invalid input", async t => {
  await t.test("chat tool, agent tool API, and runAwayFile", async sub => {
    const h = createHarness();

    sub.after(() => h.close());

    const saved = await h.callChat(OWNER, { from: "2026-12-20", to: "2026-12-21", reason: "work" });

    assert.equal(saved.outcome, "saved");

    const duplicate = await h.callChat(OWNER, { from: "2026-12-20", to: "2026-12-21", reason: "travel" });

    assert.equal(duplicate.outcome, "unchanged");

    const officerSaved = await h.callChat(OTHER, { from: "2026-12-20", to: "2026-12-20", reason: "family" });

    assert.equal(officerSaved.outcome, "saved");

    const reversed = await h.callChat(OWNER, { from: "2026-12-25", to: "2026-12-21", reason: "work" });

    assert.equal(reversed.error, AWAY_FILE_REVERSED_DATES_MESSAGE);

    const past = await h.callChat(OWNER, { from: "2026-12-10", to: "2026-12-15", reason: "work" });

    assert.equal(past.error, AWAY_FILE_PAST_DATES_MESSAGE);

    for (const badJson of [
      JSON.stringify({ from: "2026-02-30", to: "2026-12-21", reason: "work" }),
      JSON.stringify({ from: "2026-12-20", to: "2026-12-21", reason: "holiday" }),
      JSON.stringify({ from: "2026-12-20", to: "2026-12-21", reason: "work", memberId: OTHER }),
      JSON.stringify({ from: "2026-12-20" }),
    ]) {
      const reply = Schema.decodeUnknownSync(chatResultSchema)(JSON.parse(await h.chatToolOf(OWNER).run(badJson)));

      assert.equal(reply.error, AWAY_FILE_INVALID_MESSAGE, badJson);
    }

    const beforeDirectInvalid = h.counts().memberReads;
    const badDirect = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: " ", from: "2026-02-30", to: "2026-12-21", reason: "work", source: "chat", now: NOW }));
    const badToDirect = await runTestEffect({ DB: h.db }, runAwayFile({ memberId: OWNER, from: "2026-12-20", to: "not-a-date", reason: "work", source: "addon", now: NOW }));

    assert.equal(badDirect.kind, "invalid");
    assert.equal(badToDirect.kind, "invalid");
    assert.equal(h.counts().memberReads, beforeDirectInvalid);

    await assert.rejects(
      runTestEffect({ DB: h.db }, runAwayFile({ memberId: " ", from: "2026-12-22", to: "2026-12-22", reason: "work", source: "chat", now: NOW })),
      /memberId must not be empty/u,
    );

    const plainChat = await h.callChat(PLAIN, { from: "2026-12-22", to: "2026-12-22", reason: "work" });
    const formerChat = await h.callChat(FORMER, { from: "2026-12-22", to: "2026-12-22", reason: "work" });

    assert.equal(plainChat.error, AWAY_FILE_FORBIDDEN_MESSAGE);
    assert.equal(formerChat.error, AWAY_FILE_NOT_MEMBER_MESSAGE);

    const readErr = new Error("chat-access-secret");
    const batchErr = new Error("chat-batch-secret");
    const logErr = new Error("chat-log-secret");
    const leaseErr = new LeaseLost("chat-lease-secret");

    const preFail = await runTestEffect({ DB: wrapDatabase(h.d1, { onMemberRead: () => { throw readErr; } }).db }, runAwayFile({ memberId: OWNER, from: "2026-12-26", to: "2026-12-26", reason: "work", source: "chat", now: NOW }));
    const unkFail = await runTestEffect({ DB: wrapDatabase(h.d1, { onBatch: async () => { throw batchErr; } }).db }, runAwayFile({ memberId: OWNER, from: "2026-12-26", to: "2026-12-26", reason: "work", source: "chat", now: NOW }));
    const logFail = await runTestEffect({ DB: wrapDatabase(h.d1, { onBotLogInsert: async () => { throw logErr; } }).db }, runAwayFile({ memberId: OWNER, from: "2026-12-26", to: "2026-12-26", reason: "work", source: "chat", now: NOW }));

    await assert.rejects(
      runTestEffect({ DB: wrapDatabase(h.d1, { onMemberRead: () => { throw leaseErr; } }).db }, runAwayFile({ memberId: OWNER, from: "2026-12-27", to: "2026-12-27", reason: "work", source: "chat", now: NOW })),
      error => error === leaseErr,
    );

    assert.ok(preFail.kind === "unavailable_evidence" && preFail.cause instanceof D1Failed && preFail.cause.operation === "member-command.profile" && preFail.cause.cause === readErr && !("cause" in preFail.decision));
    assert.ok(unkFail.kind === "unknown_commit" && unkFail.cause instanceof D1Failed && unkFail.cause.operation === "member-command.awayConfirm" && unkFail.cause.cause === batchErr && !("cause" in unkFail.decision));
    assert.ok(logFail.kind === "applied" && logFail.decision.outcome === "saved" && logFail.decision.botLog === "failed" && logFail.logCause instanceof D1Failed && logFail.logCause.operation === "bot-log.insertEvent" && logFail.logCause.cause === logErr && !("logCause" in logFail.decision));

    const { stack, token } = await openAwayApi(sub);

    const callApi = async (callId: string, args: string) => {
      const response = await runPrepared(stack.env, prepareAgentTool(new Request("https://tools.test/agent-tools/write/file_my_time_off", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ callId, arguments: args }),
      }), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

      return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
    };

    const apiSaved = await callApi("hc-1", JSON.stringify({ from: "2026-12-28", to: "2026-12-28", reason: "travel" }));

    assert.equal(apiSaved.status, 200);
    assert.equal(apiSaved.body.isError, false);

    for (const raw of [
      JSON.stringify({ from: "2026-02-30", to: "2026-12-28", reason: "travel" }),
      JSON.stringify({ from: "2026-12-28", to: "2026-12-28", reason: "travel", source: "addon" }),
      "{bad",
      "null",
      "[]",
    ]) {
      const apiInvalid = await callApi("hc-2", raw);

      assert.equal(apiInvalid.status, 200, raw);
      assert.equal(apiInvalid.body.isError, false, raw);
      assert.equal(Schema.decodeUnknownSync(chatResultSchema)(JSON.parse(apiInvalid.body.text)).error, AWAY_FILE_INVALID_MESSAGE, raw);
    }
  });

  await t.test("installer route", async sub => {
    let dropAck = false;

    const h = createHarness({
      onBatch: async (_queries, execute) => {
        const results = await execute();

        if (dropAck) {
          dropAck = false;
          throw new Error("installer-ack-lost");
        }

        return results;
      },
    });

    sub.after(() => h.close());
    const ownerKey = await h.installKey(OWNER);
    const plainKey = await h.installKey(PLAIN);

    const saved = await h.callAddon(ownerKey, "hc-addon-1", { from: "2026-12-20", to: "2026-12-21", reason: "work" });

    assert.equal(saved?.status, 200);

    const replay = await h.callAddon(ownerKey, "hc-addon-1", { from: "2026-12-20", to: "2026-12-21", reason: "work" });

    assert.equal(replay?.status, 200);

    const duplicate = await h.callAddon(ownerKey, "hc-addon-2", { from: "2026-12-20", to: "2026-12-21", reason: "work" });

    assert.equal(duplicate?.status, 200);
    assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await duplicate?.json()).result, "unchanged");

    const badBody = await h.callAddon(ownerKey, "hc-addon-3", { from: "not-a-date", to: "2026-12-21", reason: "work" });

    assert.equal(badBody?.status, 400);

    const reversed = await h.callAddon(ownerKey, "hc-addon-4", { from: "2026-12-25", to: "2026-12-21", reason: "work" });

    assert.equal(reversed?.status, 200);
    assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await reversed?.json()).outcome, "refused");

    const denied = await h.callAddon(plainKey, "hc-addon-5", { from: "2026-12-22", to: "2026-12-22", reason: "work" });

    assert.equal(denied?.status, 200);
    assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await denied?.json()).reason, "not_allowed");

    dropAck = true;
    const lost = await h.callAddon(ownerKey, "hc-addon-6", { from: "2026-12-26", to: "2026-12-26", reason: "travel" });

    assert.equal(lost?.status, 503);

    const recovered = await h.callAddon(ownerKey, "hc-addon-6", { from: "2026-12-26", to: "2026-12-26", reason: "travel" });

    assert.equal(recovered?.status, 200);
    assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await recovered?.json()).result, "saved");
  });

  await t.test("signed Discord confirmation and runAwayConfirm", async sub => {
    const h = createHarness();

    sub.after(() => h.close());
    const draftId = await h.createDraft(OWNER, "2026-12-20", "2026-12-21", "family");
    const signed = await signCommandId("member", "confirm", draftId, SECRET);

    const beforeInvalid = h.counts().memberReads;

    for (const badId of ["", "bad/id", "a".repeat(65)]) {
      const invalid = await runTestEffect({ DB: h.db }, runAwayConfirm({ memberId: " ", draftId: badId, now: NOW }));

      assert.equal(invalid.kind, "invalid", badId);
    }

    assert.equal(h.counts().memberReads, beforeInvalid);

    const wrongActor = await h.callDiscordComponent(OTHER, signed);
    const denied = await h.callDiscordComponent(PLAIN, signed);
    const expired = await h.callDiscordComponent(OWNER, signed, { now: "2026-12-16T18:16:00.000Z" });

    assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await wrongActor?.json()).data.content, AWAY_FILE_NOT_FOUND_MESSAGE);
    assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await denied?.json()).data.content, "Only raid ranks can post away notices.");
    assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await expired?.json()).data.content, "That away notice expired. Use `/away` again.");

    const saved = await h.callDiscordComponent(OWNER, signed);
    const replay = await h.callDiscordComponent(OWNER, signed);

    assert.match(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await saved?.json()).data.content, /^Away notice saved for /u);
    assert.equal(Schema.decodeUnknownSync(discordReplySchema, strictFields)(await replay?.json()).data.content, "That away notice is already saved.");

    const readErr = new Error("confirm-read-secret");
    const batchErr = new Error("confirm-batch-secret");
    const logErr = new Error("confirm-log-secret");
    const leaseErr = new LeaseLost("confirm-lease-secret");
    const faultDraft = await h.createDraft(OWNER, "2026-12-23", "2026-12-23", "work");

    const preFail = await runTestEffect({ DB: wrapDatabase(h.d1, { onDraftRead: () => { throw readErr; } }).db }, runAwayConfirm({ memberId: OWNER, draftId: faultDraft, now: NOW }));
    const unkFail = await runTestEffect({ DB: wrapDatabase(h.d1, { onBatch: async () => { throw batchErr; } }).db }, runAwayConfirm({ memberId: OWNER, draftId: faultDraft, now: NOW }));
    const logFail = await runTestEffect({ DB: wrapDatabase(h.d1, { onBotLogInsert: async () => { throw logErr; } }).db }, runAwayConfirm({ memberId: OWNER, draftId: faultDraft, now: NOW }));

    await assert.rejects(
      runTestEffect({ DB: wrapDatabase(h.d1, { onDraftRead: () => { throw leaseErr; } }).db }, runAwayConfirm({ memberId: OWNER, draftId: faultDraft, now: NOW })),
      error => error === leaseErr,
    );
    await assert.rejects(
      runTestEffect({ DB: h.db }, runAwayConfirm({ memberId: " ", draftId: faultDraft, now: NOW })),
      /memberId must not be empty/u,
    );

    assert.ok(preFail.kind === "unavailable_evidence" && preFail.cause instanceof D1Failed && preFail.cause.operation === "member-command.awayConfirm" && preFail.cause.cause === readErr && !("cause" in preFail.decision));
    assert.ok(unkFail.kind === "unknown_commit" && unkFail.cause instanceof D1Failed && unkFail.cause.operation === "member-command.awayConfirm" && unkFail.cause.cause === batchErr && !("cause" in unkFail.decision));
    assert.ok(logFail.kind === "applied" && logFail.decision.outcome === "saved" && logFail.decision.botLog === "failed" && logFail.logCause instanceof D1Failed && logFail.logCause.operation === "bot-log.insertEvent" && logFail.logCause.cause === logErr && !("logCause" in logFail.decision));
  });
});

test("awayFileContract pins leap dates, strict keys, and installer command validation", async t => {
  assert.equal(Object.getOwnPropertyDescriptor(awayConfirmContract, "parameters"), undefined);

  const first = fileMyTimeOffContract.parameters;

  assert.deepEqual(agentToolDefinitions("member").find(entry => entry.function.name === "file_my_time_off")?.function.parameters, first);
  assert.deepEqual(agentToolDefinitions("officer").find(entry => entry.function.name === "file_my_time_off")?.function.parameters, first);

  const unusedFile = Context.make(AwayFileRequest, { source: "chat" }).pipe(
    Context.add(AwayFileAccess, { authorize: () => assert.fail("authorize must not run") }),
    Context.add(RequestTime, { now: NOW }),
  );

  for (const validPastLeap of ["2000-02-29", "2024-02-29"]) {
    const refused = await run(awayFile, { from: validPastLeap, to: validPastLeap, reason: "work" }, unusedFile);

    assert.ok(Result.isFailure(refused) && !(refused.failure instanceof InvalidInput) && refused.failure.outcome === "refused" && refused.failure.reason === "past_dates", validPastLeap);
  }

  const protoFile: Schema.Json = JSON.parse('{"from":"2028-02-29","to":"2028-02-29","reason":"work","__proto__":{}}');
  const inheritedFile: Schema.Json = Object.assign(Object.create({ extra: 1 }), { from: "2028-02-29", to: "2028-02-29", reason: "work" });
  const protoConfirm: Schema.Json = JSON.parse('{"draftId":"draft00000000001","__proto__":{}}');
  const inheritedConfirm: Schema.Json = Object.assign(Object.create({ extra: 1 }), { draftId: "draft00000000001" });

  for (const badDate of ["1900-02-29", "2100-02-29", "2026-02-29", "2026-04-31"]) {
    const failed = await run(awayFile, { from: badDate, to: "2028-03-01", reason: "work" }, unusedFile);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput, badDate);
  }

  for (const bad of [protoFile, inheritedFile]) {
    const failed = await run(awayFile, bad, unusedFile);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
  }

  const unusedConfirm = Context.make(AwayConfirmAccess, { authorize: () => assert.fail("authorize must not run") }).pipe(
    Context.add(RequestTime, { now: NOW }),
  );

  for (const bad of [protoConfirm, inheritedConfirm]) {
    const failed = await run(awayConfirm, bad, unusedConfirm);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
  }

  const h = createHarness();

  t.after(() => h.close());
  const key = await h.installKey(OWNER);
  const handler = t.mock.method(awayFile, "handler");

  for (const raw of [
    JSON.stringify({ op: "away", command_id: "cmd-leap-bad-1", from: "2026-02-29", to: "2026-03-01", reason: "work" }),
    JSON.stringify({ op: "away", command_id: "cmd-leap-bad-2", from: "2100-02-29", to: "2100-03-01", reason: "work" }),
    JSON.stringify({ op: "away", command_id: "cmd-leap-bad-3", from: "2028-02-29", to: "2028-02-29" }),
    JSON.stringify({ op: "away", command_id: "cmd-leap-bad-4", from: "2028-02-29", to: "2028-02-29", reason: "work", extra: 1 }),
    '{"op":"away","command_id":"cmd-leap-bad-5","from":"2028-02-29","to":"2028-02-29","reason":"work","__proto__":{}}',
  ]) {
    const response = await h.callAddonRaw(key, raw);

    assert.equal(response.status, 400, raw);
  }

  assert.equal(handler.mock.callCount(), 0);

  const filed = await h.callAddonRaw(key, '{"op":"away","command_id":"cmd-leap-ok-01","from":"2028-02-29","to":"2028-02-29","reason":"travel"}');
  const reordered = await h.callAddonRaw(key, '{"reason":"travel","to":"2028-02-29","from":"2028-02-29","command_id":"cmd-leap-ok-01","op":"away"}');

  assert.equal(filed.status, 200);
  assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await filed.json()).result, "saved");
  assert.equal(reordered.status, 200);
  assert.equal(Schema.decodeUnknownSync(addonReplySchema, strictFields)(await reordered.json()).result, "saved");
  assert.equal(handler.mock.callCount(), 1, "reordered away payload must match the saved command digest");
});

test("away notification survives a failed wake", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const eventOne = "1111111111111111";
  const eventTwo = "2222222222222222";
  const eventCancelled = "3333333333333333";
  const eventOutside = "4444444444444444";

  h.database.prepare("INSERT OR IGNORE INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alpha', 'Test', 'warrior', 'fury', 'melee', 1)").run(OWNER);

  for (const [raidId, eventId, startsAt, status] of [
    [101, eventOne, "2026-12-21T02:00:00.000Z", "planned"],
    [102, eventTwo, "2026-12-22T02:00:00.000Z", "planned"],
    [103, eventCancelled, "2026-12-21T02:00:00.000Z", "cancelled"],
    [104, eventOutside, "2026-12-25T02:00:00.000Z", "planned"],
  ] as const) {
    h.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, event_id) VALUES (?, ?, ?, 'Karazhan', 10, ?, ?)")
      .run(raidId, startsAt, startsAt.replace("T02:", "T05:"), status, eventId);
    h.database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at, ends_at, indexed_version, work_due_at) VALUES (?, '300000000000000001', ?, ?, ?, ?, 1, NULL)")
      .run(eventId, startsAt, status === "cancelled" ? "cancelled" : "published", NOW, startsAt.replace("T02:", "T05:"));
    h.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, 1, 'in', ?)")
      .run(raidId, OWNER, NOW);
  }

  const woken: string[][] = [];

  const saved = await runTestEffect({ DB: h.db }, runAwayFile({
    memberId: OWNER,
    from: "2026-12-20",
    to: "2026-12-21",
    reason: "travel",
    source: "chat",
    now: NOW,
    wakeAwayEvents: eventIds => Effect.sync(() => {
      woken.push([...eventIds].sort());
      throw new Error("event-object-wake-down");
    }),
  }));

  assert.equal(saved.kind, "applied");
  assert.equal(saved.decision.outcome, "saved");
  assert.equal(saved.decision.withdrawnSignups, 2);
  assert.equal("affectedEventIds" in saved.decision, false);
  assert.deepEqual(woken, [[eventOne, eventTwo]]);
  assert.equal(h.absencesOf(OWNER).length, 1);
  assert.equal(h.signupState(101, OWNER), "out");
  assert.equal(h.signupState(102, OWNER), "out");
  assert.equal(h.signupState(103, OWNER), "in");
  assert.equal(h.signupState(104, OWNER), "in");

  const dueOf = (eventId: string) => Schema.decodeUnknownSync(Schema.Struct({ work_due_at: Schema.NullOr(Schema.Finite) }))(
    h.database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(eventId),
  ).work_due_at;

  assert.notEqual(dueOf(eventOne), null, "first affected event is durably marked due");
  assert.notEqual(dueOf(eventTwo), null, "second affected event is durably marked due");
  assert.equal(dueOf(eventCancelled), null, "cancelled raid event is not marked due");
  assert.equal(dueOf(eventOutside), null, "out-of-range raid event is not marked due");

  const dup = await runTestEffect({ DB: h.db }, runAwayFile({
    memberId: OWNER,
    from: "2026-12-20",
    to: "2026-12-21",
    reason: "work",
    source: "chat",
    now: NOW,
    wakeAwayEvents: eventIds => Effect.sync(() => {
      woken.push([...eventIds]);
    }),
  }));

  assert.equal(dup.kind, "applied");
  assert.equal(dup.decision.outcome, "unchanged");
  assert.equal(woken.length, 1, "duplicate filing must not trigger wakes");

  const refused = await runTestEffect({ DB: h.db }, runAwayFile({
    memberId: PLAIN,
    from: "2026-12-20",
    to: "2026-12-20",
    reason: "work",
    source: "chat",
    now: NOW,
    wakeAwayEvents: eventIds => Effect.sync(() => {
      woken.push([...eventIds]);
    }),
  }));

  assert.equal(refused.kind, "refused");
  assert.equal(woken.length, 1, "refused filing must not trigger wakes");

  const draftId = await h.createDraft(OTHER, "2026-12-20", "2026-12-20", "family");
  const discordWoken: string[][] = [];

  const confirmed = await runTestEffect({ DB: h.db }, runAwayConfirm({
    memberId: OTHER,
    draftId,
    now: NOW,
    wakeAwayEvents: eventIds => Effect.sync(() => {
      discordWoken.push([...eventIds].sort());
      throw new Error("discord-wake-down");
    }),
  }));

  assert.equal(confirmed.kind, "applied");
  assert.equal(confirmed.decision.outcome, "saved");
  assert.deepEqual(discordWoken, [[eventOne]]);
});
