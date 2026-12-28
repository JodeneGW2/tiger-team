import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { deferred } from "./away-fixture.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseObject, looseStruct } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import { setProfileSettings } from "../src/domain/member-commands.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { isValidTimezone } from "../src/stores/member-policy.ts";
import { unconfirmedWrite } from "@tiger/core/pi-bot";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID as STACK_GUILD_ID, fixtureId } from "../corpus/world.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { characterTools } from "../src/agent-parity-characters.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { SET_MY_SETTINGS_INVALID_MESSAGE, setMySettingsAction } from "../src/capabilities/characters.ts";
import { InvalidInput, strictFields } from "../src/capabilities/contract.ts";
import {
  PROFILE_SETTINGS_ACCESS_UNAVAILABLE_MESSAGE,
  PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE,
  PROFILE_SETTINGS_NOT_MEMBER_MESSAGE,
  PROFILE_SETTINGS_SOURCES,
  PROFILE_SETTINGS_UNAVAILABLE_MESSAGE,
  PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE,
  ProfileSettingsAccess,
  ProfileSettingsDenied,
  ProfileSettingsEvidenceUnavailable,
  ProfileSettingsInput,
  ProfileSettingsRequest,
  profileSettings,
  profileSettingsContract,
  type AuthorizedProfileSettings,
  type ProfileSettingsSource,
} from "../src/capabilities/profile-settings.ts";
import { signCommandId, type CommandContext, type CommandInput } from "../src/command-context.ts";
import type { Env } from "../src/index.ts";
import { handleMemberCommand } from "../src/member-commands.ts";
import { prepareSurveyComponent } from "../src/survey.ts";
import { runProfileSettings, type ProfileSettingsActionRequest } from "../src/profile-settings-action.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runPrepared, invokeCapability as invoke, runCapability as run, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-12-16T18:00:00.000Z";

const OWNER = "420000000000000001";

const OTHER = "420000000000000002";

const PLAIN = "420000000000000003";

const FORMER = "420000000000000004";

const APPLICANT = "420000000000000005";

const MISSING = "420000000000000006";

const memberStateSchema = Schema.Struct({
  timezone: Schema.NullOr(Schema.String),
  survey_optin: Schema.Finite,
  survey_optout: Schema.Finite,
  signup_reminders: Schema.Finite,
  memory_off: Schema.Finite,
});

const countSchema = Schema.Struct({ n: Schema.Finite });

const decodeDiscordReply = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.Literal(4),
  data: Schema.Struct({
    content: Schema.String,
    flags: Schema.Literal(64),
    allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String).check(Schema.isMaxLength(0)) }),
    components: Schema.optional(Schema.Array(looseObject)),
  }),
}), strictFields);

const decodeChatReply = Schema.decodeUnknownSync(looseStruct({
  outcome: Schema.optional(Schema.String),
  saved: Schema.optional(Schema.Array(Schema.String)),
  timezone: Schema.optional(Schema.NullOr(Schema.String)),
  surveys: Schema.optional(Schema.String),
  signupReminders: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
}));

const decodeToolApi = Schema.decodeUnknownSync(Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
}), strictFields);

interface DbHooks {
  readonly onPrepare?: (query: string) => void;
  readonly onBind?: (query: string) => void;
  readonly onMemberRead?: (query: string, count: number) => void;
  readonly onMemberUpdate?: (query: string, count: number, execute: () => Promise<D1Result | null | object>) => Promise<D1Result | null | object>;
}

function isMemberRead(query: string): boolean {
  return /^\s*SELECT\b[\s\S]*\bFROM\s+members\b/iu.test(query);
}

function isMemberUpdate(query: string): boolean {
  return /^\s*UPDATE\s+members\b/iu.test(query);
}

function isProfileSettingsUpdate(query: string): boolean {
  return isMemberUpdate(query) && /\b(?:timezone|survey_optin|survey_optout|signup_reminders)\s*=/iu.test(query);
}

function wrapDatabase(base: D1Database, hooks: DbHooks = {}) {
  let memberReads = 0;
  let memberUpdates = 0;
  let profileUpdates = 0;
  let totalStatements = 0;
  const rawStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  const wrap = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
    bind: (...values) => {
      hooks.onBind?.(query);

      return wrap(query, stmt.bind(...values));
    },
    first: async <T extends object>() => {
      totalStatements += 1;

      if (isMemberRead(query)) {
        memberReads += 1;
        hooks.onMemberRead?.(query, memberReads);
      }

      if (isMemberUpdate(query)) {
        memberUpdates += 1;

        if (isProfileSettingsUpdate(query)) profileUpdates += 1;

        if (hooks.onMemberUpdate !== undefined) {
          // SAFETY: tests forward the wrapped statement's row or supply a synthetic malformed row to verify post-dispatch handling.
          return await hooks.onMemberUpdate(query, memberUpdates, () => stmt.first<T>()) as T | null;
        }
      }

      return stmt.first<T>();
    },
    all: async <T extends object>() => {
      totalStatements += 1;

      return stmt.all<T>();
    },
    run: async () => {
      totalStatements += 1;

      if (isMemberUpdate(query)) {
        memberUpdates += 1;

        if (isProfileSettingsUpdate(query)) profileUpdates += 1;

        if (hooks.onMemberUpdate !== undefined) {
          // SAFETY: tests forward the wrapped statement's result when intercepting non-returning UPDATE statements.
          return await hooks.onMemberUpdate(query, memberUpdates, () => stmt.run()) as D1Result;
        }
      }

      return stmt.run();
    },
    };

    rawStatements.set(wrapped, stmt);

    return wrapped;
  };

  const db: D1Database = {
    prepare: query => {
      hooks.onPrepare?.(query);

      return wrap(query, base.prepare(query));
    },
  };

  if (base.batch !== undefined) {
    const batch = base.batch.bind(base);
    db.batch = statements => {
      totalStatements += statements.length;

      return batch(statements.map(item => rawStatements.get(item) ?? item));
    };
  }

  return {
    db,
    counts: () => ({ memberReads, memberUpdates, profileUpdates, totalStatements }),
  };
}

function makeEnv(db: D1Database): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...PROD_VARS,
    DB: db,
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_PUBLIC_KEY: "test",
    DISCORD_CLIENT_SECRET: "test",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    FORM_SECRET: "synthetic-profile-settings-secret-32-chars",
    PUBLIC_SITE_ORIGIN: "https://context.test",
    ASSETS: { async fetch() { return new Response(null, { status: 404 }); } },
    FILES: { async get() { return null; } },
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { return { response: "ready" }; } },
  };
}

function createHarness(hooks: DbHooks = {}) {
  const { database, d1 } = openMigratedDatabase();
  const insert = database.prepare("INSERT INTO members (id, display_name, rank, joined_at, left_at, timezone, survey_optin, survey_optout) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run(OWNER, "Alder", "raider", NOW, null, "America/Chicago", 1, 0);
  insert.run(OTHER, "Bramble", "raider", NOW, null, "Europe/London", 0, 1);
  insert.run(PLAIN, "Cedar", "member", NOW, null, null, 0, 0);
  insert.run(FORMER, "Drift", "raider", NOW, NOW, "America/Chicago", 1, 0);
  insert.run(APPLICANT, "Elm", "applicant", NOW, null, "America/Chicago", 1, 0);

  const wrapped = wrapDatabase(d1, hooks);
  const env = makeEnv(wrapped.db);
  const ctx: CommandContext = { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), now: NOW };

  const memberState = (memberId: string) =>
    requireRow(database, "SELECT timezone, survey_optin, survey_optout, signup_reminders, memory_off FROM members WHERE id = ?", [memberId], memberStateSchema);

  const memoryCount = (memberId: string) =>
    requireRow(database, "SELECT COUNT(*) AS n FROM member_memory WHERE member_id = ?", [memberId], countSchema).n;

  const seedMemory = (memberId: string, text: string) => {
    database.prepare("INSERT INTO member_memory (member_id, text, source_request_id, source_channel_id, created_at, last_used_at) VALUES (?, ?, 'req-seed', NULL, ?, ?)").run(memberId, text, NOW, NOW);
  };

  const interact = async (actorId: string, values: Readonly<Record<string, string>> = {}, commandId = "500000000000000001") => {
    const input: CommandInput = {
      id: commandId,
      actorId,
      token: "t",
      channelId: null,
      name: "profile",
      path: ["profile"],
      values: new Map(Object.entries(values)),
      users: {},
    };

    const response = await runTestEffect(env, handleMemberCommand(input, ctx));
    assert.ok(response !== null);

    return decodeDiscordReply(await response.json());
  };

  const callChat = async (actorId: string, args: Readonly<Record<string, string | number | boolean | null>>) => {
    const tool = (effectTools(env, characterTools(env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), { requester: actorId, requestId: "req-profile", now: NOW })))
      .find(item => item.definition.function.name === "set_my_settings");

    assert.ok(tool !== undefined);

    return decodeChatReply(JSON.parse(await runPure(tool.run(JSON.stringify(args), { id: "call-1" }))));
  };

  return {
    database,
    d1,
    db: wrapped.db,
    env,
    counts: wrapped.counts,
    memberState,
    memoryCount,
    seedMemory,
    interact,
    callChat,
    close: () => database.close(),
  };
}

function readSource(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/\/\/.*$/gmu, "");
}

function makeServices(source: ProfileSettingsSource, authorize: ProfileSettingsAccess["Service"]["authorize"]) {
  return Context.make(ProfileSettingsRequest, { source }).pipe(Context.add(ProfileSettingsAccess, { authorize }));
}

async function openSettingsRun(t: TestContext, index: number, prompt: string) {
  const stack = quietStack(index);

  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const dm = stack.sim.openDm(member);
  const runId = stack.sim.say(dm, member, prompt);
  await stack.hook(runId, dm, member, prompt, null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test', lease_until = ? WHERE run_id = ?").run(new Date(Date.parse(NOW) + 120_000).toISOString(), runId);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1, requester: member, guild: STACK_GUILD_ID, channel: dm, dm: true, run: runId, exp: Math.floor(Date.parse(NOW) / 1_000) + RUN_TOKEN_SECONDS,
  });

  const post = async (db: D1Database, callId: string, args: Readonly<Record<string, string | number>>) => {
    const response = await runPrepared(db, prepareAgentTool(new Request("https://tools.test/agent-tools/write/set_my_settings", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ callId, arguments: JSON.stringify(args) }),
      }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: decodeToolApi(await response.json()) };
  };

  return { stack, post };
}

test("core owner validates first, saves both preferences in one guarded UPDATE, and removes legacy methods", async t => {
  assert.equal(isValidTimezone("America/Chicago"), true);
  assert.equal(isValidTimezone("UTC"), true);
  assert.equal(isValidTimezone("GB"), true);
  assert.equal(isValidTimezone(""), false);
  assert.equal(isValidTimezone("   "), false);
  assert.equal(isValidTimezone("Mars/Olympus"), false);
  assert.equal(isValidTimezone(" America/Chicago "), false);

  const h = createHarness();
  t.after(() => h.close());
  const noBatchDataDb: D1Database = { prepare: query => h.db.prepare(query) };

  assert.deepEqual(
    await runTestEffect(noBatchDataDb, setProfileSettings({ member_id: OWNER }, { timezone: "Mars/Olympus", surveyOptIn: false, signupReminders: false })),
    { outcome: "invalid_timezone" },
  );
  assert.deepEqual(
    await runTestEffect(noBatchDataDb, setProfileSettings({ member_id: OWNER }, { timezone: " America/New_York ", surveyOptIn: false })),
    { outcome: "invalid_timezone" },
  );
  assert.equal(h.counts().totalStatements, 0, "invalid timezone must stop before touching D1");
  assert.deepEqual(h.memberState(OWNER), { timezone: "America/Chicago", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });

  assert.deepEqual(
    await runTestEffect(noBatchDataDb, setProfileSettings({ member_id: OWNER }, { timezone: "America/New_York", surveyOptIn: false, signupReminders: false })),
    { outcome: "saved", timezone: "America/New_York", surveyOptIn: false, signupReminders: false },
  );
  assert.equal(h.counts().profileUpdates, 1, "all supplied preferences must save in one UPDATE statement");
  assert.deepEqual(h.memberState(OWNER), { timezone: "America/New_York", survey_optin: 0, survey_optout: 1, signup_reminders: 0, memory_off: 0 });
  assert.deepEqual(h.memberState(OTHER), { timezone: "Europe/London", survey_optin: 0, survey_optout: 1, signup_reminders: 1, memory_off: 0 });

  assert.deepEqual(
    await runTestEffect(noBatchDataDb, setProfileSettings({ member_id: OWNER }, { timezone: "America/Denver" })),
    { outcome: "saved", timezone: "America/Denver", surveyOptIn: false, signupReminders: false },
  );
  assert.deepEqual(
    await runTestEffect(noBatchDataDb, setProfileSettings({ member_id: OWNER }, { surveyOptIn: true })),
    { outcome: "saved", timezone: "America/Denver", surveyOptIn: true, signupReminders: false },
  );
  assert.deepEqual(
    await runTestEffect(noBatchDataDb, setProfileSettings({ member_id: OWNER }, { signupReminders: true })),
    { outcome: "saved", timezone: "America/Denver", surveyOptIn: true, signupReminders: true },
  );
  assert.deepEqual(
    await runTestEffect(noBatchDataDb, setProfileSettings({ member_id: OWNER }, { timezone: "America/Denver", surveyOptIn: true, signupReminders: true })),
    { outcome: "saved", timezone: "America/Denver", surveyOptIn: true, signupReminders: true },
  );
  assert.deepEqual(
    await runTestEffect(noBatchDataDb, setProfileSettings({ member_id: PLAIN }, { timezone: "UTC", surveyOptIn: false })),
    { outcome: "saved", timezone: "UTC", surveyOptIn: false, signupReminders: true },
  );

  for (const excluded of [FORMER, APPLICANT, MISSING]) {
    assert.deepEqual(
      await runTestEffect(noBatchDataDb, setProfileSettings({ member_id: excluded }, { timezone: "America/Los_Angeles", surveyOptIn: false, signupReminders: false })),
      { outcome: "not_member" },
      excluded,
    );
  }

  assert.deepEqual(h.memberState(FORMER), { timezone: "America/Chicago", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });
  assert.deepEqual(h.memberState(APPLICANT), { timezone: "America/Chicago", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });

  await assert.rejects(
    runTestEffect(noBatchDataDb, setProfileSettings({ member_id: "" }, { timezone: "UTC" })),
    /actor\.member_id/u,
  );
});

test("Effect capability enforces strict input, validates before authorization, and keeps safe failures free of private causes", async () => {
  assert.equal(profileSettingsContract.name, "profile_settings");
  assert.deepEqual(profileSettingsContract.annotations, { readOnly: false, destructive: false, idempotent: true, openWorld: false });

  let authorizeCalls = 0;
  let saveCalls = 0;

  const countingAuthorize = () => Effect.sync((): AuthorizedProfileSettings => {
    authorizeCalls += 1;

    return {
      memberId: OWNER,
      save: request => Effect.sync(() => {
        saveCalls += 1;

        return { outcome: "saved", timezone: request.timezone ?? "America/Chicago", surveyOptIn: request.surveyOptIn ?? true, signupReminders: request.signupReminders ?? true };
      }),
    };
  });

  for (const bad of [
    {},
    { timezone: "x".repeat(65) },
    { surveys: "maybe" },
    { signupReminders: false },
    { signupReminders: "maybe" },
    { timezone: "America/Chicago", surveys: "maybe" },
    { timezone: "America/Chicago", memberId: OTHER },
    { timezone: "America/Chicago", source: "discord" },
    { timezone: "America/Chicago", extra: true },
  ]) {
    const failed = await run(profileSettings, bad, makeServices("chat", countingAuthorize));
    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput, JSON.stringify(bad));
  }

  for (const badZone of ["", "   ", "Mars/Olympus"]) {
    const refused = await invoke(profileSettings, { timezone: badZone, surveys: "off" }, makeServices("discord", countingAuthorize));
    assert.deepEqual(refused, {
      outcome: "refused",
      source: "discord",
      reason: "invalid_timezone",
      status: 400,
      message: PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE,
    }, JSON.stringify(badZone));
  }

  assert.equal(authorizeCalls, 0, "invalid input and invalid timezone must not call authorize");
  assert.equal(saveCalls, 0, "invalid input and invalid timezone must not call save");

  const denied = await invoke(
    profileSettings,
    { timezone: "  America/New_York  ", surveys: "off" },
    makeServices("chat", () => Effect.fail(new ProfileSettingsDenied({ status: 403, reason: "not_member", message: PROFILE_SETTINGS_NOT_MEMBER_MESSAGE }))),
  );

  assert.deepEqual(denied, {
    outcome: "refused",
    source: "chat",
    reason: "not_member",
    status: 403,
    message: PROFILE_SETTINGS_NOT_MEMBER_MESSAGE,
  });

  const accessResult = await run(
    profileSettings,
    { timezone: "UTC" },
    makeServices("discord", () => Effect.fail(new ProfileSettingsEvidenceUnavailable({ reason: "access", message: PROFILE_SETTINGS_ACCESS_UNAVAILABLE_MESSAGE }))),
  );

  assert.ok(Result.isFailure(accessResult) && !(accessResult.failure instanceof InvalidInput));
  assert.deepEqual(accessResult.failure, {
    outcome: "unavailable_evidence",
    source: "discord",
    reason: "access",
    message: PROFILE_SETTINGS_ACCESS_UNAVAILABLE_MESSAGE,
  });
  assert.equal("cause" in accessResult.failure, false);

  const ownerRefused = await invoke(
    profileSettings,
    { timezone: "UTC" },
    makeServices("discord", () => Effect.succeed({
      memberId: OWNER,
      save: () => Effect.succeed({ outcome: "not_member" }),
    })),
  );

  assert.equal(ownerRefused.outcome, "refused");
  assert.equal(ownerRefused.reason, "not_member");

  const ownerBadZone = await invoke(
    profileSettings,
    { timezone: "UTC" },
    makeServices("chat", () => Effect.succeed({
      memberId: OWNER,
      save: () => Effect.succeed({ outcome: "invalid_timezone" }),
    })),
  );

  assert.equal(ownerBadZone.outcome, "refused");
  assert.equal(ownerBadZone.reason, "invalid_timezone");

  const saved = await invoke(profileSettings, { timezone: "  America/New_York  ", surveys: "off", signupReminders: "off" }, makeServices("chat", countingAuthorize));
  assert.deepEqual(saved, {
    outcome: "saved",
    source: "chat",
    updated: { timezone: "America/New_York", surveys: "off", signupReminders: "off" },
    timezone: "America/New_York",
    surveys: "off",
    signupReminders: "off",
  });
  assert.equal(authorizeCalls, 1);
  assert.equal(saveCalls, 1);

  await assert.rejects(
    invoke(profileSettings, { timezone: "UTC" }, makeServices("chat", () => Effect.succeed({
      memberId: "   ",
      save: () => Effect.succeed({ outcome: "saved", timezone: "UTC", surveyOptIn: true, signupReminders: true }),
    }))),
    /empty memberId/u,
  );
});

test("adapter separates refused, access/prepare unavailable_evidence, post-dispatch unknown_commit, departure races, and LeaseLost", async t => {
  const accessError = new Error("read timeout");
  const accessHarness = createHarness({ onMemberRead: () => { throw accessError; } });
  t.after(() => accessHarness.close());
  const accessResult = await runTestEffect(accessHarness.db, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "UTC", surveys: "off" }));
  assert.equal(accessResult.kind, "unavailable_evidence");
  assert.equal(accessResult.decision.reason, "access");
  assert.equal(accessResult.decision.message, PROFILE_SETTINGS_ACCESS_UNAVAILABLE_MESSAGE);
  assert.ok(accessResult.cause instanceof D1Failed);
  assert.equal(accessResult.cause.operation, "member-command.profile");
  assert.equal(accessResult.cause.cause, accessError);
  assert.equal(accessHarness.counts().profileUpdates, 0);

  const prepareError = new Error("prepare failed");
  const prepareHarness = createHarness({ onPrepare: query => { if (isProfileSettingsUpdate(query)) throw prepareError; } });
  t.after(() => prepareHarness.close());
  const prepareResult = await runTestEffect(prepareHarness.db, runProfileSettings({ memberId: OWNER, source: "discord", timezone: "UTC" }));
  assert.equal(prepareResult.kind, "unavailable_evidence");
  assert.equal(prepareResult.decision.reason, "prepare");
  assert.equal(prepareResult.decision.message, PROFILE_SETTINGS_UNAVAILABLE_MESSAGE);
  assert.ok(prepareResult.cause instanceof D1Failed);
  assert.equal(prepareResult.cause.operation, "member-command.setProfileSettings");
  assert.equal(prepareResult.cause.cause, prepareError);
  assert.equal(prepareHarness.counts().profileUpdates, 0);

  const bindError = new Error("bind failed");
  const bindHarness = createHarness({ onBind: query => { if (isProfileSettingsUpdate(query)) throw bindError; } });
  t.after(() => bindHarness.close());
  const bindResult = await runTestEffect(bindHarness.db, runProfileSettings({ memberId: OWNER, source: "discord", surveys: "off" }));
  assert.equal(bindResult.kind, "unavailable_evidence");
  assert.equal(bindResult.decision.reason, "prepare");
  assert.ok(bindResult.cause instanceof D1Failed);
  assert.equal(bindResult.cause.operation, "member-command.setProfileSettings");
  assert.equal(bindResult.cause.cause, bindError);
  assert.equal(bindHarness.counts().profileUpdates, 0);

  const droppedError = new Error("lost reply after commit");

  const droppedHarness = createHarness({
    onMemberUpdate: async (_query, _count, execute) => {
      await execute();
      throw droppedError;
    },
  });

  t.after(() => droppedHarness.close());
  const droppedResult = await runTestEffect(droppedHarness.db, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "America/New_York", surveys: "off" }));
  assert.equal(droppedResult.kind, "unknown_commit");
  assert.equal(droppedResult.decision.message, PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE);
  assert.ok(droppedResult.cause instanceof D1Failed);
  assert.equal(droppedResult.cause.operation, "member-command.setProfileSettings");
  assert.equal(droppedResult.cause.cause, droppedError);
  assert.deepEqual(droppedHarness.memberState(OWNER), { timezone: "America/New_York", survey_optin: 0, survey_optout: 1, signup_reminders: 1, memory_off: 0 });

  const abortedError = new Error("write aborted before commit");

  const abortedHarness = createHarness({
    onMemberUpdate: async () => { throw abortedError; },
  });

  t.after(() => abortedHarness.close());
  const abortedResult = await runTestEffect(abortedHarness.db, runProfileSettings({ memberId: OWNER, source: "discord", timezone: "America/New_York", surveys: "off" }));
  assert.equal(abortedResult.kind, "unknown_commit");
  assert.ok(abortedResult.cause instanceof D1Failed);
  assert.equal(abortedResult.cause.operation, "member-command.setProfileSettings");
  assert.equal(abortedResult.cause.cause, abortedError);
  assert.deepEqual(abortedHarness.memberState(OWNER), { timezone: "America/Chicago", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });

  const malformedHarness = createHarness({
    onMemberUpdate: async (_query, _count, execute) => {
      await execute();

      return { timezone: 123, survey_optout: 9 };
    },
  });

  t.after(() => malformedHarness.close());
  const malformedResult = await runTestEffect(malformedHarness.db, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "UTC" }));
  assert.equal(malformedResult.kind, "unknown_commit", "row parse error after dispatch must stay unknown_commit");

  const raceHarness = createHarness({
    onMemberUpdate: async (_query, _count, execute) => {
      raceHarness.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OWNER);

      return execute();
    },
  });

  t.after(() => raceHarness.close());
  const raced = await runTestEffect(raceHarness.db, runProfileSettings({ memberId: OWNER, source: "discord", timezone: "America/New_York", surveys: "off" }));
  assert.equal(raced.kind, "refused");
  assert.equal(raced.decision.reason, "not_member");
  assert.equal(raceHarness.counts().profileUpdates, 1);
  assert.deepEqual(raceHarness.memberState(OWNER), { timezone: "America/Chicago", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });

  const leaseRead = createHarness({ onMemberRead: () => { throw new LeaseLost("read lease"); } });
  const leasePrepare = createHarness({ onPrepare: query => { if (isProfileSettingsUpdate(query)) throw new LeaseLost("prepare lease"); } });
  const leaseWrite = createHarness({ onMemberUpdate: async () => { throw new LeaseLost("write lease"); } });
  t.after(() => {
    leaseRead.close();
    leasePrepare.close();
    leaseWrite.close();
  });

  await assert.rejects(runTestEffect(leaseRead.db, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "UTC" })), LeaseLost);
  await assert.rejects(runTestEffect(leasePrepare.db, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "UTC" })), LeaseLost);
  await assert.rejects(runTestEffect(leaseWrite.db, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "UTC" })), LeaseLost);

  const conc = createHarness();
  t.after(() => conc.close());
  const failing = wrapDatabase(conc.d1, { onMemberRead: () => { throw new Error("isolated"); } }).db;

  const [failedCall, okCall] = await Promise.all([
    runTestEffect(failing, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "UTC" })),
    runTestEffect(conc.d1, runProfileSettings({ memberId: OTHER, source: "discord", timezone: "America/New_York", surveys: "on" })),
  ]);

  assert.equal(failedCall.kind, "unavailable_evidence");
  assert.equal(okCall.kind, "applied");
  assert.deepEqual(conc.memberState(OTHER), { timezone: "America/New_York", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });
  assert.deepEqual(conc.memberState(OWNER), { timezone: "America/Chicago", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });

  await assert.rejects(runTestEffect(conc.d1, runProfileSettings({ memberId: " ", source: "chat", timezone: "UTC" })), /empty/u);
});

test("Discord and chat projections agree on domain decisions and preserve per-caller wire replies and privacy", async t => {
  const discord = createHarness();
  const chat = createHarness();
  t.after(() => {
    discord.close();
    chat.close();
  });

  const dBoth = await discord.interact(OWNER, { timezone: "  America/New_York  ", surveys: "off" });
  const cBoth = await chat.callChat(OWNER, { timezone: "  America/New_York  ", surveys: "off" });

  assert.equal(discord.counts().profileUpdates, 1, "Discord saves both settings in one UPDATE");
  assert.equal(chat.counts().profileUpdates, 1, "chat saves both settings in one UPDATE");
  assert.deepEqual(discord.memberState(OWNER), chat.memberState(OWNER));
  assert.deepEqual(discord.memberState(OWNER), { timezone: "America/New_York", survey_optin: 0, survey_optout: 1, signup_reminders: 1, memory_off: 0 });
  assert.match(dBoth.data.content, /^Time zone saved: America\/New_York\.\nSurveys: Off\.\n\n\*\*Calendar feed:\*\* https:\/\/context\.test\/calendar\/.+\.ics\nKeep this link private\./u);
  assert.match(dBoth.data.content, /\*\*Time zone:\*\* America\/New_York · \*\*Surveys:\*\* Off/u);
  assert.deepEqual(cBoth, {
    outcome: "saved",
    saved: ["Time zone saved: America/New_York.", "Surveys: off."],
    results: {
      timezone: { outcome: "saved", message: "Time zone saved: America/New_York." },
      surveys: { outcome: "saved", message: "Surveys: off." },
    },
    timezone: "America/New_York",
    surveys: "off",
    signupReminders: "on",
  });

  const dZoneOnly = await discord.interact(OWNER, { timezone: "America/Denver" });
  const cZoneOnly = await chat.callChat(OWNER, { timezone: "America/Denver" });
  assert.match(dZoneOnly.data.content, /^Time zone saved: America\/Denver\.\n\n\*\*Calendar feed:\*\*/u);
  assert.doesNotMatch(dZoneOnly.data.content, /^Surveys:/mu);
  assert.deepEqual(cZoneOnly, {
    outcome: "saved",
    saved: ["Time zone saved: America/Denver."],
    results: { timezone: { outcome: "saved", message: "Time zone saved: America/Denver." } },
    timezone: "America/Denver",
    surveys: "off",
    signupReminders: "on",
  });

  const dSurveyOnly = await discord.interact(OWNER, { surveys: "on" });
  const cSurveyOnly = await chat.callChat(OWNER, { surveys: "on" });
  assert.match(dSurveyOnly.data.content, /^Surveys: On\.\n\n\*\*Calendar feed:\*\*/u);
  assert.doesNotMatch(dSurveyOnly.data.content, /^Time zone saved:/mu);
  assert.deepEqual(cSurveyOnly, {
    outcome: "saved",
    saved: ["Surveys: on."],
    results: { surveys: { outcome: "saved", message: "Surveys: on." } },
    timezone: "America/Denver",
    surveys: "on",
    signupReminders: "on",
  });

  const dTwoChar = await discord.interact(OWNER, { timezone: "GB" });
  assert.match(dTwoChar.data.content, /^Time zone saved: GB\./u);
  assert.equal(discord.memberState(OWNER).timezone, "GB");
  const cTwoChar = await chat.callChat(OWNER, { timezone: "GB" });
  assert.deepEqual(cTwoChar, { error: SET_MY_SETTINGS_INVALID_MESSAGE });
  assert.equal(chat.memberState(OWNER).timezone, "America/Denver");

  discord.seedMemory(OWNER, "Keep short notes.");
  chat.seedMemory(OWNER, "Keep short notes.");
  const dBefore = discord.counts().profileUpdates;
  const cBefore = chat.counts().profileUpdates;

  for (const badZone of ["Mars/Olympus", "   ", "a".repeat(65)]) {
    const refused = await discord.interact(OWNER, { timezone: badZone, surveys: "off" });
    assert.equal(refused.data.content, "Pick a time zone from the list, for example `America/Chicago`.", JSON.stringify(badZone));
    assert.doesNotMatch(refused.data.content, /Calendar feed/u);
  }

  const dBadSurvey = await discord.interact(OWNER, { timezone: "UTC", surveys: "maybe" });
  assert.equal(dBadSurvey.data.content, "Pick On or Off for surveys.");
  assert.equal(discord.counts().profileUpdates, dBefore, "invalid Discord options perform zero updates");
  assert.equal(discord.memberState(OWNER).timezone, "GB");
  assert.equal(discord.memberState(OWNER).survey_optout, 0);
  assert.equal(discord.memoryCount(OWNER), 1, "refused Discord settings must not clear memory");

  assert.deepEqual(
    await chat.callChat(OWNER, { timezone: "Mars/Olympus", surveys: "off" }),
    { error: "That is not a time zone name. Use a name like America/Chicago. Nothing was changed." },
  );
  assert.deepEqual(await chat.callChat(OWNER, {}), { error: SET_MY_SETTINGS_INVALID_MESSAGE });
  assert.deepEqual(await chat.callChat(OWNER, { timezone: "UTC", surveys: "maybe" }), { error: SET_MY_SETTINGS_INVALID_MESSAGE });
  assert.deepEqual(await chat.callChat(OWNER, { timezone: "UTC", memberId: OTHER }), { error: SET_MY_SETTINGS_INVALID_MESSAGE });
  assert.deepEqual(await chat.callChat(OWNER, { memory: "off" }), { error: SET_MY_SETTINGS_INVALID_MESSAGE });
  assert.deepEqual(await chat.callChat(OWNER, { memory: "on" }), { error: SET_MY_SETTINGS_INVALID_MESSAGE });
  assert.deepEqual(await chat.callChat(OWNER, { timezone: "UTC", memory: "off" }), { error: SET_MY_SETTINGS_INVALID_MESSAGE });
  assert.deepEqual(await chat.callChat(OWNER, { forget: "all" }), { error: SET_MY_SETTINGS_INVALID_MESSAGE });
  assert.equal(chat.counts().profileUpdates, cBefore, "invalid chat options perform zero updates");
  assert.equal(chat.memberState(OWNER).timezone, "America/Denver");
  assert.equal(chat.memberState(OWNER).survey_optout, 0);
  assert.equal(chat.memberState(OWNER).memory_off, 0);
  assert.equal(chat.memoryCount(OWNER), 1, "refused chat settings must not clear memory");

  for (const excluded of [FORMER, APPLICANT, MISSING]) {
    const dDenied = await discord.interact(excluded, { timezone: "UTC", surveys: "off" });
    assert.equal(dDenied.data.content, "This command is for active members.", excluded);
    assert.doesNotMatch(dDenied.data.content, /Calendar feed/u);

    const cDenied = await chat.callChat(excluded, { timezone: "UTC", surveys: "off" });
    assert.deepEqual(cDenied, { error: "Only active members have settings. Nothing was changed." }, excluded);
  }

  const dReadBefore = discord.counts().profileUpdates;
  const dPlain = await discord.interact(OWNER, {});
  assert.match(dPlain.data.content, /^\*\*Calendar feed:\*\*/u);
  const dRetired = await discord.interact(OWNER, { memory: "show", forget: "all" });
  assert.match(dRetired.data.content, /^\*\*Calendar feed:\*\*/u);
  assert.doesNotMatch(dRetired.data.content, /Keep short notes\./u);
  assert.equal(discord.counts().profileUpdates, dReadBefore, "plain read does not write profile settings");
  assert.equal(discord.memoryCount(OWNER), 1, "retired Discord memory options preserve stored memory rows");
  assert.equal(discord.memberState(OWNER).memory_off, 0);

  const cCombinedBefore = chat.counts().profileUpdates;
  const cCombined = await chat.callChat(OWNER, { timezone: "UTC", surveys: "off", signupReminders: "off" });
  assert.deepEqual(cCombined, {
    outcome: "saved",
    saved: ["Time zone saved: UTC.", "Surveys: off.", "Signup reminders: off."],
    results: {
      timezone: { outcome: "saved", message: "Time zone saved: UTC." },
      surveys: { outcome: "saved", message: "Surveys: off." },
      signupReminders: { outcome: "saved", message: "Signup reminders: off." },
    },
    timezone: "UTC",
    surveys: "off",
    signupReminders: "off",
  });
  assert.equal(chat.counts().profileUpdates, cCombinedBefore + 1, "timezone, surveys, and signupReminders save in one UPDATE");
  assert.equal(chat.memoryCount(OWNER), 1, "chat settings update preserves stored memory rows");
  assert.deepEqual(chat.memberState(OWNER), { timezone: "UTC", survey_optin: 0, survey_optout: 1, signup_reminders: 0, memory_off: 0 });

  const dUnavail = createHarness({ onMemberRead: () => { throw new Error("read down"); } });
  const dUnknown = createHarness({ onMemberUpdate: async () => { throw new Error("write lost"); } });
  const dLease = createHarness({ onMemberUpdate: async () => { throw new LeaseLost("closed"); } });
  t.after(() => {
    dUnavail.close();
    dUnknown.close();
    dLease.close();
  });

  assert.equal((await dUnavail.interact(OWNER, { timezone: "UTC" })).data.content, "The bot didn't get an answer. Try again in a minute.");
  assert.equal((await dUnknown.interact(OWNER, { timezone: "UTC" })).data.content, PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE);
  await assert.rejects(dLease.interact(OWNER, { timezone: "UTC" }), LeaseLost);

  assert.deepEqual([...PROFILE_SETTINGS_SOURCES].sort(), ["chat", "discord"]);
});

test("handleAgentTool distinguishes unavailable_evidence, unknown_commit, and LeaseLost (409) for set_my_settings", async t => {
  const { stack, post } = await openSettingsRun(t, 19, "update settings");

  const unavailDb = wrapDatabase(stack.env.DB, {
    onMemberRead: query => {
      if (query.includes("survey_optout")) throw new Error("d1 profile read failed");
    },
  }).db;

  const unavail = await post(unavailDb, "call-unavail", { timezone: "America/New_York", surveys: "off" });
  assert.equal(unavail.status, 200);
  assert.equal(unavail.body.isError, false);
  assert.deepEqual(JSON.parse(unavail.body.text), { error: PROFILE_SETTINGS_ACCESS_UNAVAILABLE_MESSAGE });

  const unknownDb = wrapDatabase(stack.env.DB, {
    onMemberUpdate: async () => { throw new Error("d1 write failed after dispatch"); },
  }).db;

  const unknown = await post(unknownDb, "call-unknown", { timezone: "America/New_York", surveys: "off" });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.isError, true);
  assert.equal(unknown.body.text, unconfirmedWrite.text);

  const leaseDb = wrapDatabase(stack.env.DB, {
    onMemberUpdate: async () => { throw new LeaseLost("run closed"); },
  }).db;

  const closed = await post(leaseDb, "call-lease", { timezone: "America/New_York", surveys: "off" });
  assert.equal(closed.status, 409);
  assert.equal(closed.body.isError, true);
});

test("single-owner routing leaves no legacy setTimezone/setSurvey/setSignupReminders callers or direct setProfileSettings dispatch", () => {
  const legacyPattern = /\.(?:setTimezone|setSurvey|setSignupReminders)\s*\(/u;
  const directOwnerPattern = /\.setProfileSettings\s*\(/u;
  const forbiddenImportPattern = /profile-settings-action|createMemberCommandsData|bot-run-state|\.\.\/member-commands|\.\.\/command-context/u;

  assert.equal(legacyPattern.test("await data.setTimezone(actor, 'UTC');"), true, "guard control must match legacy call");
  assert.equal(legacyPattern.test("await data.setSignupReminders(actor, false);"), true, "guard control must match legacy reminder call");
  assert.equal(directOwnerPattern.test("await data.setProfileSettings(actor, { timezone: 'UTC' });"), true, "guard control must match direct owner call");
  assert.equal(forbiddenImportPattern.test('import { runProfileSettings } from "../profile-settings-action.ts";'), true, "guard control must match adapter import");

  for (const file of ["../src/member-commands.ts", "../src/agent-parity-characters.ts", "../src/survey.ts"]) {
    const code = stripComments(readSource(file));
    assert.equal(legacyPattern.test(code), false, `${file} must not call setTimezone or setSurvey`);
    assert.equal(directOwnerPattern.test(code), false, `${file} must not call setProfileSettings directly`);
    assert.match(code, /runProfileSettings/u, `${file} must route through runProfileSettings`);
  }

  const actionCode = stripComments(readSource("../src/profile-settings-action.ts"));
  const adapterBypassPattern = /\b(?:evaluateProfileSettings|ProfileSettingsRuntime|ProfileSettingsProblem|tryStep|AsyncStep|runSync|runFork)\b|\bEffect\.runPromise\b/u;
  const capabilityBypassPattern = /\b(?:evaluateProfileSettings|ProfileSettingsRuntime|ProfileSettingsProblem|decideProfileSettings|decodeUnknownEffect)\b/u;

  assert.equal(adapterBypassPattern.test("await Effect.runPromise(evaluateProfileSettings(x, r));"), true, "guard control must match adapter bypass");
  assert.equal(capabilityBypassPattern.test("export function evaluateProfileSettings() { return Schema.decodeUnknownEffect(s); }"), true, "guard control must match capability bypass");
  assert.equal((actionCode.match(/\.setProfileSettings\s*\(/gu) ?? []).length, 1);
  assert.equal(adapterBypassPattern.test(actionCode), false, "adapter must not bypass profileSettings or call Effect.runPromise directly");
  assert.match(actionCode, /\brunEffect\s*\(\s*profileSettings\b/u, "adapter must invoke profileSettings through shared runEffect");
  assert.match(actionCode, /\bProfileSettingsRequest\b/u);
  assert.match(actionCode, /\bProfileSettingsAccess\b/u);

  const capabilityCode = stripComments(readSource("../src/capabilities/profile-settings.ts"));
  assert.equal(forbiddenImportPattern.test(capabilityCode), false, "capability module must stay free of adapters and host bindings");
  assert.equal(capabilityBypassPattern.test(capabilityCode), false, "capability module must remove evaluateProfileSettings and duplicate decoding");

  for (const forbidden of ['from "zod"', "actionInput", "profileSettingsInput"]) {
    assert.equal(capabilityCode.includes(forbidden), false, `capabilities/profile-settings.ts must not contain ${forbidden}`);
  }

  const coreCode = stripComments(readSource("../src/domain/member-commands.ts"));
  assert.equal(/\b(?:setTimezone|setSurvey|setSignupReminders|ProfileOutcome)\b/u.test(coreCode), false, "core member-commands must remove legacy setTimezone, setSurvey, setSignupReminders, and ProfileOutcome");

  assert.equal(existsSync(new URL("../src/capabilities/profile-settings.ts", import.meta.url)), true, "guard control must match retained file");
  assert.equal(existsSync(new URL("../src/agent-signup-reminders.ts", import.meta.url)), false, "obsolete standalone signup-reminder adapter must be removed");
  assert.equal(existsSync(new URL("../src/capabilities/signup-reminders.ts", import.meta.url)), false, "obsolete standalone signup-reminder capability must be removed");

  assert.equal(setMySettingsAction.contract.name, "set_my_settings");
  assert.deepEqual(Object.keys(setMySettingsAction.contract.parameters.properties ?? {}), ["timezone", "surveys", "signupReminders", "newsPing", "goalMessages"]);
  assert.equal(setMySettingsAction.contract.parameters.additionalProperties, false);
  assert.doesNotMatch(setMySettingsAction.contract.description, /\b(?:memory|forget|my_memory|forget_memory)\b/iu);
  assert.doesNotMatch(SET_MY_SETTINGS_INVALID_MESSAGE, /\b(?:memory|forget)\b/iu);
});

test("the signed Surveys off button reports a lost reply and preserves unrelated preferences", async t => {
  const h = createHarness({
    onMemberUpdate: async (_query, count, execute) => {
      const result = await execute();

      if (count === 1) throw new Error("lost update reply");

      return result;
    },
  });

  t.after(() => h.close());
  const customId = await signCommandId("survey", "off", "abcdef-0", h.env.FORM_SECRET);

  const press = async (actorId: string) => {
    const response = await runPrepared(h.env, prepareSurveyComponent({
      id: "button", actorId, customId, type: 3, token: "t", channelId: null,
      values: new Map(), selectedValues: [], messageId: null,
    }, { env: h.env, now: NOW }));

    assert.ok(response);

    return decodeDiscordReply(await response.json()).data.content;
  };

  h.database.prepare("UPDATE members SET signup_reminders = 0 WHERE id = ?").run(OWNER);
  assert.equal(await press(OWNER), PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE);
  assert.deepEqual(h.memberState(OWNER), { timezone: "America/Chicago", survey_optin: 0, survey_optout: 1, signup_reminders: 0, memory_off: 0 });
  assert.match(await press(OWNER), /No more surveys/u);
  assert.match(await press(FORMER), /can't find you/u);
  assert.equal(h.memberState(FORMER).survey_optin, 1);
  assert.equal(h.counts().profileUpdates, 2);
});

test("Discord keeps confirmed settings in private replies after later failures", async t => {
  for (const fault of ["profile", "departure", "calendar", "lease"] as const) {
    await t.test(fault, async t => {
      let committed = false;

      const h = createHarness({
        onMemberUpdate: async (_query, _count, execute) => {
          const result = await execute();

          committed = true;

          if (fault === "departure") h.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OWNER);

          return result;
        },
        onMemberRead: () => {
          if (committed && fault === "profile") throw new Error("private read failure");

          if (committed && fault === "lease") throw new LeaseLost("closed");
        },
      });

      t.after(() => h.close());

      if (fault === "calendar") Object.defineProperty(h.env, "PUBLIC_SITE_ORIGIN", { value: "invalid" });

      const reply = h.interact(OWNER, { timezone: "UTC", surveys: "off" });

      if (fault === "lease") {
        await assert.rejects(reply, LeaseLost);

        return;
      }

      const { data } = await reply;

      const suffix = Match.value(fault).pipe(
        Match.when("profile", () => "I could not load your profile."),
        Match.when("departure", () => "Your profile is no longer available."),
        Match.orElse(() => "I could not show your profile and calendar link."),
      );

      assert.equal(data.content, `Time zone saved: UTC.\nSurveys: Off.\n${suffix}`);
      assert.doesNotMatch(data.content, /private|calendar\/|Try again in a minute|for active members/u);
      assert.equal(data.components, undefined);
      assert.equal(h.counts().profileUpdates, 1);
      assert.deepEqual(h.memberState(OWNER), { timezone: "UTC", survey_optin: 0, survey_optout: 1, signup_reminders: 1, memory_off: 0 });
    });
  }
});

test("concurrent calls isolate private failure causes, preserve exact LeaseLost, and recover after transient faults", async t => {
  const h = createHarness();
  t.after(() => h.close());

  const writeEntered = deferred();
  const writeRelease = deferred();
  const writeCause = new Error("isolated write cause");
  const readCause = new Error("isolated read cause");

  const slowWriteDb = wrapDatabase(h.d1, {
    onMemberUpdate: async () => {
      writeEntered.resolve();
      await writeRelease.promise;
      throw writeCause;
    },
  }).db;

  const failReadDb = wrapDatabase(h.d1, {
    onMemberRead: () => { throw readCause; },
  }).db;

  const pendingWrite = runTestEffect(slowWriteDb, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "America/New_York", surveys: "off" }));
  await writeEntered.promise;

  const [readFailed, otherSaved, formerRefused] = await Promise.all([
    runTestEffect(failReadDb, runProfileSettings({ memberId: PLAIN, source: "discord", timezone: "UTC" })),
    runTestEffect(h.d1, runProfileSettings({ memberId: OTHER, source: "discord", timezone: "America/Denver", surveys: "on" })),
    runTestEffect(h.d1, runProfileSettings({ memberId: FORMER, source: "chat", timezone: "UTC" })),
  ]);

  writeRelease.resolve();
  const writeFailed = await pendingWrite;

  assert.equal(writeFailed.kind, "unknown_commit");
  assert.ok(writeFailed.cause instanceof D1Failed);
  assert.equal(writeFailed.cause.operation, "member-command.setProfileSettings");
  assert.equal(writeFailed.cause.cause, writeCause);
  assert.equal("cause" in writeFailed.decision, false);

  assert.equal(readFailed.kind, "unavailable_evidence");
  assert.equal(readFailed.decision.reason, "access");
  assert.ok(readFailed.cause instanceof D1Failed);
  assert.equal(readFailed.cause.operation, "member-command.profile");
  assert.equal(readFailed.cause.cause, readCause);
  assert.equal("cause" in readFailed.decision, false);

  assert.equal(otherSaved.kind, "applied");
  assert.equal("cause" in otherSaved, false);
  assert.equal(formerRefused.kind, "refused");
  assert.equal("cause" in formerRefused, false);
  assert.deepEqual(h.memberState(OWNER), { timezone: "America/Chicago", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });
  assert.deepEqual(h.memberState(OTHER), { timezone: "America/Denver", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });
  assert.deepEqual(h.memberState(FORMER), { timezone: "America/Chicago", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });

  const leaseBind = new LeaseLost("bind lease");
  const db = wrapDatabase(h.d1, { onBind: query => { if (isProfileSettingsUpdate(query)) throw leaseBind; } }).db;

  await assert.rejects(
    runTestEffect(db, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "UTC", surveys: "off" })),
    caught => caught === leaseBind,
    "bind",
  );

  let failReadOnce = true;

  const readRecoverDb = wrapDatabase(h.d1, {
    onMemberRead: () => {
      if (failReadOnce) {
        failReadOnce = false;
        throw new Error("transient read");
      }
    },
  }).db;

  const readMiss = await runTestEffect(readRecoverDb, runProfileSettings({ memberId: OWNER, source: "discord", timezone: "America/Los_Angeles" }));
  assert.equal(readMiss.kind, "unavailable_evidence");
  assert.equal(readMiss.decision.reason, "access");
  assert.equal(h.memberState(OWNER).timezone, "America/Chicago");
  const readRecovered = await runTestEffect(readRecoverDb, runProfileSettings({ memberId: OWNER, source: "discord", timezone: "America/Los_Angeles" }));
  assert.equal(readRecovered.kind, "applied");
  assert.equal(h.memberState(OWNER).timezone, "America/Los_Angeles");

  let failPrepareOnce = true;

  const prepareRecoverDb = wrapDatabase(h.d1, {
    onPrepare: query => {
      if (failPrepareOnce && isProfileSettingsUpdate(query)) {
        failPrepareOnce = false;
        throw new Error("transient prepare");
      }
    },
  }).db;

  const prepareMiss = await runTestEffect(prepareRecoverDb, runProfileSettings({ memberId: OWNER, source: "chat", surveys: "off" }));
  assert.equal(prepareMiss.kind, "unavailable_evidence");
  assert.equal(prepareMiss.decision.reason, "prepare");
  assert.equal(h.memberState(OWNER).survey_optin, 1);
  const prepareRecovered = await runTestEffect(prepareRecoverDb, runProfileSettings({ memberId: OWNER, source: "chat", surveys: "off" }));
  assert.equal(prepareRecovered.kind, "applied");
  assert.equal(h.memberState(OWNER).survey_optout, 1);

  let loseReplyOnce = true;

  const ackRecoverDb = wrapDatabase(h.d1, {
    onMemberUpdate: async (_query, _count, execute) => {
      const result = await execute();

      if (loseReplyOnce) {
        loseReplyOnce = false;
        throw new Error("lost reply");
      }

      return result;
    },
  }).db;

  const ackMiss = await runTestEffect(ackRecoverDb, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "UTC", surveys: "on" }));
  assert.equal(ackMiss.kind, "unknown_commit");
  assert.deepEqual(h.memberState(OWNER), { timezone: "UTC", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });
  const ackRecovered = await runTestEffect(ackRecoverDb, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "UTC", surveys: "on" }));
  assert.equal(ackRecovered.kind, "applied");
  assert.deepEqual(h.memberState(OWNER), { timezone: "UTC", survey_optin: 1, survey_optout: 0, signup_reminders: 1, memory_off: 0 });
});

test("production entrypoints run profileSettings.handler once per valid operation and skip it on invalid input", async t => {
  const h = createHarness();
  t.after(() => h.close());

  const direct = await runTestEffect(h.db, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "  America/New_York  ", surveys: "off" }));
  assert.equal(direct.kind, "applied");

  const beforeInvalid = h.counts();
  const emptyResult = await runTestEffect(h.db, runProfileSettings({ memberId: " ", source: "chat" }));
  assert.equal(emptyResult.kind, "invalid");
  const explicitUndefined = await runTestEffect(h.db, runProfileSettings({ memberId: OWNER, source: "chat", timezone: undefined, surveys: undefined }));
  assert.equal(explicitUndefined.kind, "invalid");
  const tooLong = await runTestEffect(h.db, runProfileSettings({ memberId: OWNER, source: "discord", timezone: "x".repeat(65) }));
  assert.equal(tooLong.kind, "invalid");

  const badTimezoneType = await runTestEffect(h.db, runProfileSettings(JSON.parse(JSON.stringify({
    memberId: OWNER,
    source: "chat",
    timezone: 123 satisfies Exclude<number, ProfileSettingsActionRequest["timezone"]>,
  }))));

  assert.equal(badTimezoneType.kind, "invalid");

  const badTimezoneNull = await runTestEffect(h.db, runProfileSettings(JSON.parse(JSON.stringify({
    memberId: OWNER,
    source: "chat",
    timezone: null satisfies Exclude<null, ProfileSettingsActionRequest["timezone"]>,
  }))));

  assert.equal(badTimezoneNull.kind, "invalid");

  const badSurveys = await runTestEffect(h.db, runProfileSettings(JSON.parse(JSON.stringify({
    memberId: OWNER,
    source: "discord",
    surveys: "maybe" satisfies Exclude<"maybe", ProfileSettingsActionRequest["surveys"]>,
  }))));

  assert.equal(badSurveys.kind, "invalid");
  assert.deepEqual(h.counts(), beforeInvalid, "invalid direct inputs must stop before touching D1");

  await assert.rejects(runTestEffect(h.db, runProfileSettings({ memberId: " ", source: "chat", timezone: "UTC" })), /empty/u);
  assert.deepEqual(h.counts(), beforeInvalid);

  const badZoneDirect = await runTestEffect(h.db, runProfileSettings({ memberId: OWNER, source: "chat", timezone: "Mars/Olympus" }));
  assert.equal(badZoneDirect.kind, "refused");
  assert.equal(badZoneDirect.decision.reason, "invalid_timezone");
  assert.deepEqual(h.counts(), beforeInvalid);

  const formerDirect = await runTestEffect(h.db, runProfileSettings({ memberId: FORMER, source: "discord", surveys: "off" }));
  assert.equal(formerDirect.kind, "refused");
  assert.equal(formerDirect.decision.reason, "not_member");

  const dSaved = await h.interact(OWNER, { timezone: "America/Denver", surveys: "on" });
  assert.match(dSaved.data.content, /^Time zone saved: America\/Denver\./u);

  const dBadZone = await h.interact(OWNER, { timezone: "Mars/Olympus" });
  assert.equal(dBadZone.data.content, "Pick a time zone from the list, for example `America/Chicago`.");
  const dBlankZone = await h.interact(OWNER, { timezone: "   " });
  assert.equal(dBlankZone.data.content, "Pick a time zone from the list, for example `America/Chicago`.");

  const dTooLong = await h.interact(OWNER, { timezone: "a".repeat(65) });
  assert.equal(dTooLong.data.content, "Pick a time zone from the list, for example `America/Chicago`.");
  const dBadSurvey = await h.interact(OWNER, { timezone: "UTC", surveys: "maybe" });
  assert.equal(dBadSurvey.data.content, "Pick On or Off for surveys.");
  await h.interact(OWNER, {});

  const dFormer = await h.interact(FORMER, { timezone: "UTC" });
  assert.equal(dFormer.data.content, "This command is for active members.");

  const cSaved = await h.callChat(OWNER, { timezone: "UTC", surveys: "off" });
  assert.equal(cSaved.outcome, "saved");

  for (const invalidChat of [
    {},
    { timezone: "GB" },
    { surveys: "maybe" },
    { timezone: "UTC", memberId: OTHER },
    { timezone: 123 },
    { memory: "on" },
    { memory: "off" },
    { timezone: "UTC", memory: "off" },
    { forget: "all" },
  ] satisfies readonly Readonly<Record<string, string | number | boolean | null>>[]) {
    assert.deepEqual(await h.callChat(OWNER, invalidChat), { error: SET_MY_SETTINGS_INVALID_MESSAGE });
  }

  const cBadZone = await h.callChat(OWNER, { timezone: "Mars/Olympus" });
  assert.equal(cBadZone.error, PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE);
  const cFormer = await h.callChat(FORMER, { surveys: "off" });
  assert.equal(cFormer.error, PROFILE_SETTINGS_NOT_MEMBER_MESSAGE);

  const chatCause = new Error("chat write cause");
  const chatFailEnv = makeEnv(wrapDatabase(h.d1, { onMemberUpdate: async () => { throw chatCause; } }).db);

  const chatFailTool = (effectTools(chatFailEnv, characterTools(chatFailEnv, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), { requester: OWNER, requestId: "req-fail", now: NOW })))
    .find(item => item.definition.function.name === "set_my_settings");

  assert.ok(chatFailTool !== undefined);
  await assert.rejects(runPure(chatFailTool.run(JSON.stringify({ timezone: "UTC" }), { id: "call-fail" })), caught => caught === chatCause);

  const signedOff = await signCommandId("survey", "off", "abcdef-0", h.env.FORM_SECRET);
  const tamperedOff = signedOff.replace(/:([a-zA-Z0-9_-])(?=[a-zA-Z0-9_-]{42}$)/u, (_m, first: string) => (first === "A" ? ":B" : ":A"));
  assert.notEqual(tamperedOff, signedOff);
  const wrongScopeOff = await signCommandId("other", "off", "abcdef-0", h.env.FORM_SECRET);

  const press = async (actorId: string, customId: string, env: Env = h.env) =>
    runPrepared(env, prepareSurveyComponent({
      id: "button",
      actorId,
      customId,
      type: 3,
      token: "t",
      channelId: null,
      values: new Map(),
      selectedValues: [],
      messageId: null,
    }, { env, now: NOW }));

  const beforeBadSig = h.counts();
  assert.equal(await press(OWNER, tamperedOff), null);
  assert.equal(await press(OWNER, wrongScopeOff), null);
  assert.deepEqual(h.counts(), beforeBadSig);

  const btnOk = await press(OWNER, signedOff);
  assert.ok(btnOk !== null);
  assert.match(decodeDiscordReply(await btnOk.json()).data.content, /No more surveys/u);
  assert.equal(h.memberState(OWNER).timezone, "UTC");

  const btnFormer = await press(FORMER, signedOff);
  assert.ok(btnFormer !== null);
  assert.match(decodeDiscordReply(await btnFormer.json()).data.content, /can't find you/u);

  const btnLease = new LeaseLost("button lease");
  const btnLeaseEnv = makeEnv(wrapDatabase(h.d1, { onMemberUpdate: async () => { throw btnLease; } }).db);
  await assert.rejects(press(OWNER, signedOff, btnLeaseEnv), caught => caught === btnLease);

  const { stack, post } = await openSettingsRun(t, 21, "save settings");

  for (const [index, badArgs] of [{}, { timezone: "GB" }, { surveys: "maybe" }, { timezone: 42 }, { memory: "off" }, { timezone: "UTC", memory: "off" }].entries()) {
    const res = await post(stack.env.DB, `call-hc-bad-${index}`, badArgs);
    assert.equal(res.status, 200);
    assert.equal(res.body.isError, false);
    assert.deepEqual(JSON.parse(res.body.text), { error: SET_MY_SETTINGS_INVALID_MESSAGE });
  }

  const apiOk = await post(stack.env.DB, "call-hc-ok", { timezone: "America/New_York", surveys: "on" });
  assert.equal(apiOk.status, 200);
  assert.equal(apiOk.body.isError, false);
});

test("ProfileSettingsInput trims Unicode code points, rejects inherited and prototype keys, and keeps explicit undefined stripping in runProfileSettings", async t => {
  let authorizeCalls = 0;

  const countingAuthorize = () => Effect.sync((): AuthorizedProfileSettings => {
    authorizeCalls += 1;

    return {
      memberId: OWNER,
      save: request => Effect.succeed({
        outcome: "saved",
        timezone: request.timezone ?? "America/Chicago",
        surveyOptIn: request.surveyOptIn ?? true,
        signupReminders: request.signupReminders ?? true,
      }),
    };
  });

  const inherited: Schema.Json = Object.assign(Object.create({ extra: 1 }), { timezone: "UTC" });
  const inheritedFields: Schema.Json = Object.assign(Object.create({ timezone: "UTC" }), {});
  const proto: Schema.Json = JSON.parse('{"timezone":"UTC","__proto__":{"admin":true}}');
  const ctor: Schema.Json = JSON.parse('{"timezone":"UTC","constructor":{}}');
  const prototypeKey: Schema.Json = JSON.parse('{"timezone":"UTC","prototype":{}}');

  for (const bad of [
    null,
    "UTC",
    [],
    { timezone: "😀".repeat(65) },
    { timezone: `  ${"😀".repeat(65)}  ` },
    { timezone: null, surveys: "on" },
    { surveys: null },
    { signupReminders: null },
    inherited,
    inheritedFields,
    proto,
    ctor,
    prototypeKey,
  ] satisfies readonly Schema.Json[]) {
    const failed = await run(profileSettings, bad, makeServices("chat", countingAuthorize));

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
  }

  const maxEmojiZone = "😀".repeat(64);

  assert.deepEqual(Schema.decodeUnknownSync(ProfileSettingsInput, strictFields)({ timezone: `  ${maxEmojiZone}  ` }), { timezone: maxEmojiZone });
  assert.deepEqual(Schema.decodeUnknownSync(ProfileSettingsInput, strictFields)({ timezone: `  ${"a".repeat(64)}  ` }), { timezone: "a".repeat(64) });
  assert.deepEqual(Schema.decodeUnknownSync(ProfileSettingsInput, strictFields)({ timezone: "   " }), { timezone: "" });
  assert.deepEqual(Schema.encodeSync(ProfileSettingsInput, strictFields)({ timezone: "UTC", surveys: "off" }), { timezone: "UTC", surveys: "off" });
  assert.throws(() => Schema.encodeSync(ProfileSettingsInput, strictFields)({ timezone: "  UTC  " }), { name: "SchemaError" });

  const refusedEmoji = await invoke(profileSettings, { timezone: `  ${maxEmojiZone}  `, surveys: "off" }, makeServices("discord", countingAuthorize));

  assert.deepEqual(refusedEmoji, {
    outcome: "refused",
    source: "discord",
    reason: "invalid_timezone",
    status: 400,
    message: PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE,
  });
  assert.equal(authorizeCalls, 0);

  const plain: Schema.Json = Object.assign(Object.create(null), { timezone: "  UTC  ", surveys: "off" });
  const savedPlain = await run(profileSettings, plain, makeServices("chat", countingAuthorize));

  assert.ok(Result.isSuccess(savedPlain));
  assert.deepEqual(savedPlain.success.updated, { timezone: "UTC", surveys: "off" });
  assert.equal(authorizeCalls, 1);

  const h = createHarness();
  t.after(() => h.close());
  const withUndefined = await runTestEffect(h.db, runProfileSettings({ memberId: OWNER, source: "chat", timezone: undefined, surveys: "off", signupReminders: undefined }));

  assert.equal(withUndefined.kind, "applied");
  assert.deepEqual(withUndefined.decision.updated, { surveys: "off" });
  assert.equal(h.memberState(OWNER).timezone, "America/Chicago");
  assert.equal(h.memberState(OWNER).survey_optout, 1);
  assert.equal(h.memberState(OWNER).signup_reminders, 1);
});

test("set_my_settings compares previous profile values and goal message mute writes without listing failed or unchanged settings as saved", async t => {
  const h = createHarness();
  t.after(() => h.close());

  const first = await h.callChat(OWNER, { timezone: "America/Chicago", goalMessages: "off" });
  assert.equal(first.outcome, "saved");
  assert.deepEqual(first.saved, ["Goal messages: off."]);
  assert.deepEqual(first.unchanged, ["Time zone is already America/Chicago."]);

  const repeat = await h.callChat(OWNER, { timezone: "America/Chicago", goalMessages: "off" });
  assert.equal(repeat.outcome, "unchanged");
  assert.deepEqual(repeat.saved, []);
  assert.deepEqual(repeat.unchanged, ["Time zone is already America/Chicago.", "Goal messages are already off."]);
});

test("set_my_settings preserves committed timezone as partially_saved when goalMessages D1 write fails, and propagates LeaseLost", async t => {
  const h = createHarness();
  t.after(() => h.close());

  let goalFailure: Error = new Error("synthetic goal mute write failure");

  const failingStmt: D1PreparedStatement = {
    bind: () => failingStmt,
    first: async () => { throw goalFailure; },
    all: async () => { throw goalFailure; },
    run: async () => { throw goalFailure; },
  };

  const failingGoalDb: D1Database = {
    prepare: (sql: string) => (sql.includes("member_goal_mutes") ? failingStmt : h.db.prepare(sql)),
  };

  const makeTool = () =>
    effectTools({ DB: failingGoalDb }, characterTools({ DISCORD_BOT_TOKEN: "tok", DISCORD_GUILD_ID: "200000000000000001" }, withDiscordGlobalLimit(async () => new Response("{}", { status: 404 }), createDiscordGlobalLimit()), {
      requester: OWNER, requestId: "goal-fail-1", now: NOW,
    })).find(item => item.definition.function.name === "set_my_settings") ?? assert.fail("missing set_my_settings");

  const partial = Schema.decodeUnknownSync(looseStruct({
    outcome: Schema.optional(Schema.String),
    saved: Schema.optional(Schema.Array(Schema.String)),
    failed: Schema.optional(Schema.Array(Schema.String)),
    timezone: Schema.optional(Schema.NullOr(Schema.String)),
    results: Schema.optional(looseStruct({
      timezone: Schema.optional(looseStruct({ outcome: Schema.String })),
      goalMessages: Schema.optional(looseStruct({ outcome: Schema.String })),
    })),
  }))(JSON.parse(await runPure(makeTool().run(JSON.stringify({ timezone: "America/Denver", goalMessages: "off" }), undefined))));

  assert.equal(partial.outcome, "partially_saved");
  assert.equal(partial.timezone, "America/Denver");
  assert.deepEqual(partial.saved, ["Time zone saved: America/Denver."]);
  assert.equal(partial.failed?.length, 1);
  assert.equal(partial.results?.timezone?.outcome, "saved");
  assert.equal(partial.results?.goalMessages?.outcome, "failed");
  assert.equal(h.memberState(OWNER).timezone, "America/Denver");

  goalFailure = new LeaseLost("goal lease lost");
  await assert.rejects(
    runPure(makeTool().run(JSON.stringify({ timezone: "America/New_York", goalMessages: "off" }), undefined)),
    error => error === goalFailure,
  );
});
