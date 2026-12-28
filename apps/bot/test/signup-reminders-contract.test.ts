import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { setProfileSettings } from "../src/domain/member-commands.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { unconfirmedWrite } from "@tiger/core/pi-bot";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID as STACK_GUILD_ID, fixtureId } from "../corpus/world.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { characterTools } from "../src/agent-parity-characters.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import type { RequestEnv } from "../src/bot-requests.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { setMySettingsAction } from "../src/capabilities/characters.ts";
import { InvalidInput } from "../src/capabilities/contract.ts";
import {
  PROFILE_SETTINGS_ACCESS_UNAVAILABLE_MESSAGE,
  PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE,
  PROFILE_SETTINGS_NOT_MEMBER_MESSAGE,
  PROFILE_SETTINGS_UNAVAILABLE_MESSAGE,
  PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE,
  ProfileSettingsAccess,
  ProfileSettingsRequest,
  profileSettings,
} from "../src/capabilities/profile-settings.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { runProfileSettings, type ProfileSettingsActionRequest } from "../src/profile-settings-action.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, type WithDb, runPrepared, invokeCapability as invoke, runCapability as run, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";

const NOW = "2026-12-16T18:00:00.000Z";

const OWNER = "410000000000000001";

const OTHER = "410000000000000002";

const OFFICER = "410000000000000003";

const UNKNOWN = "410000000000000099";

const ACTIVE_RANKS = ["gm", "officer", "raider", "founding", "trial", "reserve", "member"] as const;

const EXPECTED_INVALID_JSON = JSON.stringify({ error: "Give a timezone such as America/Chicago, surveys on or off, signupReminders on or off, goalMessages on or off, or newsPing on or off. Nothing was changed." });

const EXPECTED_NOT_MEMBER_JSON = JSON.stringify({ error: PROFILE_SETTINGS_NOT_MEMBER_MESSAGE });

const EXPECTED_BAD_ZONE_JSON = JSON.stringify({ error: PROFILE_SETTINGS_INVALID_TIMEZONE_MESSAGE });

const toolApiSchema = Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
});

const settingResultSchema = Schema.Struct({
  outcome: Schema.Literals(["saved", "unchanged", "failed"]),
  message: Schema.String,
});

const savedReplySchema = Schema.Struct({
  outcome: Schema.Literals(["saved", "unchanged", "partially_saved"]),
  saved: Schema.Array(Schema.String),
  unchanged: Schema.optionalKey(Schema.Array(Schema.String)),
  failed: Schema.optionalKey(Schema.Array(Schema.String)),
  results: Schema.Struct({
    timezone: Schema.optionalKey(settingResultSchema),
    surveys: Schema.optionalKey(settingResultSchema),
    signupReminders: Schema.optionalKey(settingResultSchema),
    newsPing: Schema.optionalKey(settingResultSchema),
    goalMessages: Schema.optionalKey(settingResultSchema),
  }),
  timezone: Schema.NullOr(Schema.String),
  surveys: Schema.Literals(["on", "off"]),
  signupReminders: Schema.Literals(["on", "off"]),
});

const memberRowSchema = Schema.Struct({
  timezone: Schema.NullOr(Schema.String),
  survey_optin: Schema.Finite,
  survey_optout: Schema.Finite,
  signup_reminders: Schema.Finite,
});

interface DbHooks {
  readonly onPrepare?: (query: string) => void;
  readonly onBind?: (query: string) => void;
  readonly onFirst?: (query: string, execute: () => Promise<object | null>) => Promise<object | null>;
}

function isSettingsUpdate(query: string): boolean {
  return /\bUPDATE\s+members\s+SET\b/iu.test(query);
}

function isProfileRead(query: string): boolean {
  return /\bSELECT\b[\s\S]*\bFROM\s+members\b/iu.test(query);
}

function wrapDb(base: D1Database, hooks: DbHooks = {}): D1Database {
  const wrap = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values) => {
      hooks.onBind?.(query);

      return wrap(query, stmt.bind(...values));
    },
    first: async <T extends object>() => {
      if (hooks.onFirst === undefined) return stmt.first<T>();

      // SAFETY: test hook either forwards the wrapped statement's row or injects a synthetic failure/malformed row.
      return await hooks.onFirst(query, () => stmt.first<T>()) as T | null;
    },
    all: <T extends object>() => stmt.all<T>(),
    run: () => stmt.run(),
  });

  return {
    prepare: query => {
      hooks.onPrepare?.(query);

      return wrap(query, base.prepare(query));
    },
  };
}

function makeEnv(db: D1Database): WithDb<RequestEnv> {
  return {
    AH_FILES: new MemoryAuctionBucket(),
    ...PROD_VARS,
    DB: db,
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_GUILD_ID: "200000000000000001",
    FORM_SECRET: "synthetic-signup-reminders-secret-32-chars",
    JOBS: { async send() {} },
    AI: { async run() { return { response: "ready" }; } },
  };
}

async function makeTool(db: D1Database, requester: string) {
  const tool = (effectTools(makeEnv(db), characterTools(makeEnv(db), withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), { requester, requestId: "req-rem", now: NOW })))
    .find(item => item.definition.function.name === "set_my_settings");

  assert.ok(tool !== undefined);

  return tool;
}

function makeFixture() {
  const { database, d1 } = openMigratedDatabase();

  const insert = database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at, left_at, timezone, survey_optin, survey_optout, signup_reminders) VALUES (?, ?, ?, '[]', ?, ?, ?, ?, ?, ?)",
  );

  insert.run(OWNER, "Owner", "raider", NOW, null, "America/Chicago", 1, 0, 1);
  insert.run(OTHER, "Other", "raider", NOW, null, "Europe/London", 0, 1, 1);
  insert.run(OFFICER, "Officer", "officer", NOW, null, null, 0, 0, 1);

  return { database, d1 };
}

function readRow(database: DatabaseSync, memberId: string) {
  return requireRow(
    database,
    "SELECT timezone, survey_optin, survey_optout, signup_reminders FROM members WHERE id = ?",
    [memberId],
    memberRowSchema,
  );
}

async function openHttpRun(stack: Stack, member: string) {
  const dm = stack.sim.openDm(member);
  const runId = stack.sim.say(dm, member, "signup reminders");

  await stack.hook(runId, dm, member, "signup reminders", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test', lease_until = ? WHERE run_id = ?")
    .run(new Date(Date.parse(NOW) + 120_000).toISOString(), runId);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1,
    requester: member,
    guild: STACK_GUILD_ID,
    channel: dm,
    dm: true,
    run: runId,
    exp: Math.floor(Date.parse(NOW) / 1_000) + RUN_TOKEN_SECONDS,
  });

  const post = async (
    family: "read" | "write",
    name: string,
    callId: string,
    args: string,
    options: { readonly auth?: string; readonly db?: D1Database } = {},
  ) => {
    const auth = options.auth ?? token;
    const db = options.db ?? stack.env.DB;

    const response = await runPrepared(db, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/${name}`, {
      method: "POST",
      headers: { authorization: `Bearer ${auth}` },
      body: JSON.stringify({ callId, arguments: args }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
  };

  return { runId, post };
}

test("set_my_settings exposes signupReminders and omits the standalone tool", async t => {
  assert.deepEqual(AGENT_TOOLS.set_my_settings, { access: "write", who: "member", where: "anywhere", private: true });

  assert.equal(setMySettingsAction.contract.name, "set_my_settings");

  const properties = Schema.decodeUnknownSync(Schema.Struct({
    timezone: looseStruct({ type: Schema.Literal("string") }),
    surveys: looseStruct({ type: Schema.Literal("string"), enum: Schema.Tuple([Schema.Literal("on"), Schema.Literal("off")]) }),
    signupReminders: looseStruct({ type: Schema.Literal("string"), enum: Schema.Tuple([Schema.Literal("on"), Schema.Literal("off")]) }),
    newsPing: looseStruct({ type: Schema.Literal("string"), enum: Schema.Tuple([Schema.Literal("on"), Schema.Literal("off")]) }),
    goalMessages: looseStruct({ type: Schema.Literal("string"), enum: Schema.Tuple([Schema.Literal("on"), Schema.Literal("off")]) }),
  }), strictFields)(setMySettingsAction.contract.parameters.properties);

  assert.deepEqual(Object.keys(properties), ["timezone", "surveys", "signupReminders", "newsPing", "goalMessages"]);
  assert.equal(setMySettingsAction.contract.parameters.additionalProperties, false);
  assert.equal(setMySettingsAction.contract.parameters.required, undefined);

  const stack = quietStack(31);
  t.after(() => stack.close());
  const memberId = fixtureId("member.m08");
  const row = { message_id: "700000000000000200", channel_id: "700000000000000201", requester_id: memberId, request_text: "x", created_at: stack.now, reference_id: null };
  const parts = (officer: boolean) => ({ holds: rolesOf(officer ? "officer" : "member"), dm: false, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" });

  for (const officer of [false, true]) {
    const tools = (await runTestEffect(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, parts(officer))));
    const entry = tools.find(item => item.definition.function.name === "set_my_settings");
    assert.ok(entry !== undefined);
    assert.equal(entry.access, "write");
  }

});

test("chat, HTTP, adapter, and direct Effect entrypoints route signupReminders through profileSettings once per valid call", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  assert.deepEqual(
    await runTestEffect(f.d1, setProfileSettings({ member_id: OWNER }, { signupReminders: false })),
    { outcome: "saved", timezone: "America/Chicago", surveyOptIn: true, signupReminders: false },
  );
  assert.deepEqual(readRow(f.database, OWNER), { timezone: "America/Chicago", survey_optin: 1, survey_optout: 0, signup_reminders: 0 });
  await runTestEffect(f.d1, setProfileSettings({ member_id: OWNER }, { signupReminders: true }));

  let prepares = 0;
  const countedDb = wrapDb(f.d1, { onPrepare: () => { prepares += 1; } });
  const tool = await makeTool(countedDb, OWNER);

  const invalidRawInputs = [
    "",
    "{",
    "null",
    "true",
    "false",
    "123",
    "[]",
    "{}",
    '{"on":false}',
    '{"signupReminders":null}',
    '{"signupReminders":true}',
    '{"signupReminders":false}',
    '{"signupReminders":"true"}',
    '{"signupReminders":"false"}',
    '{"signupReminders":"no"}',
    '{"signupReminders":1}',
    '{"signupReminders":0}',
    '{"signupReminders":"off","extra":1}',
    '{"signupReminders":"off","on":false}',
    `{"signupReminders":"off","memberId":"${OTHER}"}`,
    `{"signupReminders":"off","member_id":"${OTHER}"}`,
  ] as const;

  for (const raw of invalidRawInputs) {
    assert.equal(await runPure(tool.run(raw, { id: "c-inv" })), EXPECTED_INVALID_JSON, raw);
  }

  const invalidAdapter = await runTestEffect(countedDb, runProfileSettings(JSON.parse(JSON.stringify({
    memberId: OWNER,
    source: "chat",
    signupReminders: false satisfies Exclude<false, ProfileSettingsActionRequest["signupReminders"]>,
  }))));

  assert.equal(invalidAdapter.kind, "invalid");
  assert.ok(invalidAdapter.error instanceof InvalidInput);
  assert.equal(prepares, 0, "invalid inputs must not touch the database");
  assert.equal(readRow(f.database, OWNER).signup_reminders, 1);

  assert.equal(await runPure(tool.run('{"timezone":"Mars/Olympus","signupReminders":"off"}', { id: "c-zone" })), EXPECTED_BAD_ZONE_JSON);
  assert.equal(prepares, 0, "invalid timezone mixed with signupReminders stops before touching D1");
  assert.equal(readRow(f.database, OWNER).signup_reminders, 1);

  const offReply = Schema.decodeUnknownSync(savedReplySchema, strictFields)(JSON.parse(await runPure(tool.run('{"signupReminders":"off"}', { id: "c-off" }))));
  assert.deepEqual(offReply, {
    outcome: "saved",
    saved: ["Signup reminders: off."],
    results: { signupReminders: { outcome: "saved", message: "Signup reminders: off." } },
    timezone: "America/Chicago",
    surveys: "on",
    signupReminders: "off",
  });
  assert.deepEqual(readRow(f.database, OWNER), { timezone: "America/Chicago", survey_optin: 1, survey_optout: 0, signup_reminders: 0 });

  assert.equal(Schema.decodeUnknownSync(savedReplySchema, strictFields)(JSON.parse(await runPure(tool.run('{"signupReminders":"off"}', { id: "c-off-2" })))).signupReminders, "off");

  assert.equal(Schema.decodeUnknownSync(savedReplySchema, strictFields)(JSON.parse(await runPure(tool.run('{"signupReminders":"on"}', { id: "c-on" })))).signupReminders, "on");
  assert.equal(readRow(f.database, OWNER).signup_reminders, 1);

  let updates = 0;

  const countingUpdateDb = wrapDb(f.d1, {
    onFirst: (query, execute) => {
      if (isSettingsUpdate(query)) updates += 1;

      return execute();
    },
  });

  const combined = await runTestEffect(countingUpdateDb, runProfileSettings({
    memberId: OWNER,
    source: "chat",
    timezone: "America/New_York",
    surveys: "off",
    signupReminders: "off",
  }));

  assert.deepEqual(combined, {
    kind: "applied",
    decision: {
      outcome: "saved",
      source: "chat",
      updated: { timezone: "America/New_York", surveys: "off", signupReminders: "off" },
      timezone: "America/New_York",
      surveys: "off",
      signupReminders: "off",
    },
  });
  assert.equal(updates, 1, "all three settings must save in one guarded UPDATE");

  const services = Context.make(ProfileSettingsRequest, { source: "chat" }).pipe(
    Context.add(ProfileSettingsAccess, {
      authorize: () => Effect.succeed({
        memberId: OWNER,
        save: request => Effect.succeed({
          outcome: "saved" as const,
          timezone: request.timezone ?? "America/New_York",
          surveyOptIn: request.surveyOptIn ?? false,
          signupReminders: request.signupReminders ?? false,
        }),
      }),
    }),
  );

  const runRes = await run(profileSettings, { signupReminders: "on" }, services);
  assert.ok(Result.isSuccess(runRes) && runRes.success.signupReminders === "on");

  const invokeRes = await invoke(profileSettings, { signupReminders: "on" }, services);
  assert.equal(invokeRes.outcome, "saved");
  assert.equal(invokeRes.signupReminders, "on");

  const stack = quietStack(31);
  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const { runId, post } = await openHttpRun(stack, member);
  const initial = readRow(stack.database, member);

  assert.equal((await post("write", "set_my_signup_reminders", "c-old", '{"on":false}')).status, 404);
  assert.equal((await post("write", "set_my_settings", "c-unauth", '{"signupReminders":"off"}', { auth: "" })).status, 401);
  assert.equal((await post("read", "set_my_settings", "c-family", '{"signupReminders":"off"}')).status, 403);

  const httpBad = await post("write", "set_my_settings", "c-bad", '{"signupReminders":false}');
  assert.equal(httpBad.status, 200);
  assert.equal(httpBad.body.isError, false);
  assert.equal(httpBad.body.text, EXPECTED_INVALID_JSON);

  const httpExtra = await post("write", "set_my_settings", "c-extra", `{"signupReminders":"off","memberId":"${OTHER}"}`);
  assert.equal(httpExtra.status, 200);
  assert.equal(httpExtra.body.text, EXPECTED_INVALID_JSON);
  assert.deepEqual(readRow(stack.database, member), initial);

  const httpOff = await post("write", "set_my_settings", "c-off", '{"signupReminders":"off"}');
  assert.equal(httpOff.status, 200);
  assert.equal(httpOff.body.isError, false);
  assert.equal(Schema.decodeUnknownSync(savedReplySchema, strictFields)(JSON.parse(httpOff.body.text)).signupReminders, "off");
  assert.equal(readRow(stack.database, member).signup_reminders, 0);
  assert.equal(readRow(stack.database, member).timezone, initial.timezone);

  const httpOffRepeat = await post("write", "set_my_settings", "c-off-2", '{"signupReminders":"off"}');
  assert.equal(httpOffRepeat.status, 200);
  assert.equal(Schema.decodeUnknownSync(savedReplySchema, strictFields)(JSON.parse(httpOffRepeat.body.text)).signupReminders, "off");

  const httpOn = await post("write", "set_my_settings", "c-on", '{"signupReminders":"on"}');
  assert.equal(httpOn.status, 200);
  assert.equal(Schema.decodeUnknownSync(savedReplySchema, strictFields)(JSON.parse(httpOn.body.text)).signupReminders, "on");
  assert.equal(readRow(stack.database, member).signup_reminders, 1);

  stack.database.prepare("UPDATE bot_runs SET state = 'done' WHERE run_id = ?").run(runId);
  assert.equal((await post("write", "set_my_settings", "c-closed", '{"signupReminders":"off"}')).status, 409);
  assert.equal(readRow(stack.database, member).signup_reminders, 1);
});

test("caller binding allows all active ranks, refuses non-members, isolates other members, and rejects blank actor IDs", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  const insert = f.database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at, left_at, signup_reminders) VALUES (?, ?, ?, '[]', ?, ?, 1)",
  );

  for (const [index, rank] of ACTIVE_RANKS.entries()) {
    const id = `42000000000000000${index}`;

    insert.run(id, `Rank ${rank}`, rank, NOW, null);
    const tool = await makeTool(f.d1, id);
    assert.equal(Schema.decodeUnknownSync(savedReplySchema, strictFields)(JSON.parse(await runPure(tool.run('{"signupReminders":"off"}', { id: `off-${index}` })))).signupReminders, "off", `${rank} off`);
    assert.equal(readRow(f.database, id).signup_reminders, 0, `${rank} stored 0`);
    assert.equal(Schema.decodeUnknownSync(savedReplySchema, strictFields)(JSON.parse(await runPure(tool.run('{"signupReminders":"on"}', { id: `on-${index}` })))).signupReminders, "on", `${rank} on`);
    assert.equal(readRow(f.database, id).signup_reminders, 1, `${rank} stored 1`);
  }

  const applicant = "430000000000000001";
  const departedOfficer = "430000000000000002";

  insert.run(applicant, "Applicant", "applicant", NOW, null);
  insert.run(departedOfficer, "Departed", "officer", NOW, NOW);

  for (const deniedId of [applicant, departedOfficer, UNKNOWN]) {
    const adapterDenied = await runTestEffect(f.d1, runProfileSettings({ memberId: deniedId, source: "chat", signupReminders: "off" }));
    assert.deepEqual(adapterDenied, {
      kind: "refused",
      decision: { outcome: "refused", source: "chat", reason: "not_member", status: 403, message: PROFILE_SETTINGS_NOT_MEMBER_MESSAGE },
    }, deniedId);
    assert.equal(await runPure((await makeTool(f.d1, deniedId)).run('{"signupReminders":"off"}', { id: "c-den" })), EXPECTED_NOT_MEMBER_JSON, deniedId);
  }

  assert.equal(readRow(f.database, applicant).signup_reminders, 1);
  assert.equal(readRow(f.database, departedOfficer).signup_reminders, 1);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM members WHERE id = ?").get(UNKNOWN)?.["n"], 0);

  const officerTool = await makeTool(f.d1, OFFICER);
  assert.equal(Schema.decodeUnknownSync(savedReplySchema, strictFields)(JSON.parse(await runPure(officerTool.run('{"signupReminders":"off"}', { id: "c-off" })))).signupReminders, "off");
  assert.equal(readRow(f.database, OFFICER).signup_reminders, 0);
  assert.equal(readRow(f.database, OWNER).signup_reminders, 1);
  assert.equal(readRow(f.database, OTHER).signup_reminders, 1);

  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OFFICER);
  assert.equal(await runPure(officerTool.run('{"signupReminders":"on"}', { id: "c-left" })), EXPECTED_NOT_MEMBER_JSON);
  assert.equal(readRow(f.database, OFFICER).signup_reminders, 0);

  let prepares = 0;
  const countedDb = wrapDb(f.d1, { onPrepare: () => { prepares += 1; } });

  for (const blank of ["", " ", "\t\n"]) {
    await assert.rejects(runTestEffect(countedDb, runProfileSettings({ memberId: blank, source: "chat", signupReminders: "off" })), /empty/u);
    await assert.rejects(runPure((await makeTool(countedDb, blank)).run('{"signupReminders":"off"}', { id: "c-blank" })), /empty/u);
  }

  assert.equal(prepares, 0);

  const stack = quietStack(31);
  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const { post } = await openHttpRun(stack, member);

  stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, member);
  const httpDenied = await post("write", "set_my_settings", "c-denied", '{"signupReminders":"off"}');
  assert.equal(httpDenied.status, 200);
  assert.equal(httpDenied.body.isError, false);
  assert.equal(httpDenied.body.text, EXPECTED_NOT_MEMBER_JSON);
  assert.equal(readRow(stack.database, member).signup_reminders, 1);
});

test("faults separate pre-dispatch unavailable_evidence from unknown_commit, hide private causes, and propagate LeaseLost", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  const secretError = new Error("D1_INTERNAL_SECRET_TOKEN_999");

  const accessFailDb = wrapDb(f.d1, {
    onFirst: async (query, execute) => {
      if (isProfileRead(query)) throw secretError;

      return execute();
    },
  });

  const accessFail = await runTestEffect(accessFailDb, runProfileSettings({ memberId: OWNER, source: "chat", signupReminders: "off" }));
  assert.equal(accessFail.kind, "unavailable_evidence");
  assert.ok(accessFail.cause instanceof D1Failed);
  assert.equal(accessFail.cause.operation, "member-command.profile");
  assert.equal(accessFail.cause.cause, secretError);
  assert.deepEqual(accessFail, { kind: "unavailable_evidence", decision: { outcome: "unavailable_evidence", source: "chat", reason: "access", message: PROFILE_SETTINGS_ACCESS_UNAVAILABLE_MESSAGE }, cause: accessFail.cause });
  assert.equal(accessFail.decision.message.includes("SECRET_TOKEN"), false);
  assert.equal(readRow(f.database, OWNER).signup_reminders, 1);

  const prepareFailDb = wrapDb(f.d1, { onPrepare: query => { if (isSettingsUpdate(query)) throw secretError; } });
  const prepareFail = await runTestEffect(prepareFailDb, runProfileSettings({ memberId: OWNER, source: "chat", signupReminders: "off" }));
  assert.equal(prepareFail.kind, "unavailable_evidence");
  assert.ok(prepareFail.cause instanceof D1Failed);
  assert.equal(prepareFail.cause.operation, "member-command.setProfileSettings");
  assert.equal(prepareFail.cause.cause, secretError);
  assert.deepEqual(prepareFail, { kind: "unavailable_evidence", decision: { outcome: "unavailable_evidence", source: "chat", reason: "prepare", message: PROFILE_SETTINGS_UNAVAILABLE_MESSAGE }, cause: prepareFail.cause });
  assert.equal(prepareFail.decision.message.includes("SECRET_TOKEN"), false);
  assert.equal(await runPure((await makeTool(prepareFailDb, OWNER)).run('{"signupReminders":"off"}', { id: "c-prep" })), JSON.stringify({ error: PROFILE_SETTINGS_UNAVAILABLE_MESSAGE }));
  assert.equal(readRow(f.database, OWNER).signup_reminders, 1);

  const bindFailDb = wrapDb(f.d1, { onBind: query => { if (isSettingsUpdate(query)) throw secretError; } });
  const bindFail = await runTestEffect(bindFailDb, runProfileSettings({ memberId: OWNER, source: "chat", signupReminders: "off" }));
  assert.equal(bindFail.kind, "unavailable_evidence");
  assert.equal(bindFail.decision.reason, "prepare");
  assert.ok(bindFail.cause instanceof D1Failed);
  assert.equal(bindFail.cause.operation, "member-command.setProfileSettings");
  assert.equal(bindFail.cause.cause, secretError);
  assert.equal(readRow(f.database, OWNER).signup_reminders, 1);

  const beforeCommitDb = wrapDb(f.d1, {
    onFirst: async (query, execute) => {
      if (isSettingsUpdate(query)) throw secretError;

      return execute();
    },
  });

  const beforeCommit = await runTestEffect(beforeCommitDb, runProfileSettings({ memberId: OWNER, source: "chat", signupReminders: "off" }));
  assert.equal(beforeCommit.kind, "unknown_commit");
  assert.ok(beforeCommit.cause instanceof D1Failed);
  assert.equal(beforeCommit.cause.operation, "member-command.setProfileSettings");
  assert.equal(beforeCommit.cause.cause, secretError);
  assert.deepEqual(beforeCommit, { kind: "unknown_commit", decision: { outcome: "unknown_commit", source: "chat", message: PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE }, cause: beforeCommit.cause });
  assert.equal(beforeCommit.decision.message.includes("SECRET_TOKEN"), false);
  assert.equal(readRow(f.database, OWNER).signup_reminders, 1);

  const lostReplyDb = wrapDb(f.d1, {
    onFirst: async (query, execute) => {
      const result = await execute();

      if (isSettingsUpdate(query)) throw secretError;

      return result;
    },
  });

  const lostReply = await runTestEffect(lostReplyDb, runProfileSettings({ memberId: OWNER, source: "chat", signupReminders: "off" }));
  assert.equal(lostReply.kind, "unknown_commit");
  assert.ok(lostReply.cause instanceof D1Failed);
  assert.equal(lostReply.cause.operation, "member-command.setProfileSettings");
  assert.equal(lostReply.cause.cause, secretError);
  assert.equal(readRow(f.database, OWNER).signup_reminders, 0, "lost reply still committed before failure");
  await assert.rejects(runPure((await makeTool(lostReplyDb, OWNER)).run('{"signupReminders":"on"}', { id: "c-lost" })), err => err === secretError);

  const badRowDb = wrapDb(f.d1, {
    onFirst: async (query, execute) => {
      const result = await execute();

      if (isSettingsUpdate(query)) return { timezone: "America/Chicago", survey_optout: 0, signup_reminders: 2 };

      return result;
    },
  });

  const badRow = await runTestEffect(badRowDb, runProfileSettings({ memberId: OWNER, source: "chat", signupReminders: "off" }));
  assert.equal(badRow.kind, "unknown_commit");
  assert.equal(readRow(f.database, OWNER).signup_reminders, 0);

  const raceDb = wrapDb(f.d1, {
    onFirst: async (query, execute) => {
      if (isSettingsUpdate(query)) f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OWNER);

      return execute();
    },
  });

  const raced = await runTestEffect(raceDb, runProfileSettings({ memberId: OWNER, source: "chat", signupReminders: "on" }));
  assert.equal(raced.kind, "refused");
  assert.equal(raced.decision.reason, "not_member");
  assert.equal(readRow(f.database, OWNER).signup_reminders, 0);
  f.database.prepare("UPDATE members SET left_at = NULL WHERE id = ?").run(OWNER);

  const undefinedFailDb = wrapDb(f.d1, { onPrepare: query => { if (isSettingsUpdate(query)) throw undefined; } });
  const undefinedFail = await runTestEffect(undefinedFailDb, runProfileSettings({ memberId: OWNER, source: "chat", signupReminders: "on" }));
  assert.equal(undefinedFail.kind, "unavailable_evidence");
  assert.equal("cause" in undefinedFail, false);

  const [concurrentFail, concurrentOk] = await Promise.all([
    runTestEffect(prepareFailDb, runProfileSettings({ memberId: OWNER, source: "chat", signupReminders: "on" })),
    runTestEffect(f.d1, runProfileSettings({ memberId: OTHER, source: "chat", signupReminders: "off" })),
  ]);

  assert.equal(concurrentFail.kind, "unavailable_evidence");
  assert.equal(concurrentOk.kind, "applied");
  assert.equal(readRow(f.database, OTHER).signup_reminders, 0);

  const leaseErr = new LeaseLost("run closed");

  for (const [label, db] of [
    ["access", wrapDb(f.d1, {
      onFirst: async (query, execute) => {
        if (isProfileRead(query)) throw leaseErr;

        return execute();
      },
    })],
    ["prepare", wrapDb(f.d1, { onPrepare: query => { if (isSettingsUpdate(query)) throw leaseErr; } })],
    ["bind", wrapDb(f.d1, { onBind: query => { if (isSettingsUpdate(query)) throw leaseErr; } })],
    ["write", wrapDb(f.d1, {
      onFirst: async (query, execute) => {
        if (isSettingsUpdate(query)) throw leaseErr;

        return execute();
      },
    })],
    ["post-commit write", wrapDb(f.d1, {
      onFirst: async (query, execute) => {
        const res = await execute();

        if (isSettingsUpdate(query)) throw leaseErr;

        return res;
      },
    })],
  ] as const) {
    await assert.rejects(runTestEffect(db, runProfileSettings({ memberId: OWNER, source: "chat", signupReminders: "on" })), err => err === leaseErr, `adapter ${label}`);
    await assert.rejects(runPure((await makeTool(db, OWNER)).run('{"signupReminders":"on"}', { id: `c-lease-${label}` })), err => err === leaseErr, `chat ${label}`);
  }

  const stack = quietStack(31);
  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const { post } = await openHttpRun(stack, member);

  const apiLeasePrepare = wrapDb(stack.env.DB, { onPrepare: query => { if (isSettingsUpdate(query)) throw leaseErr; } });
  const apiLeasePrepareRes = await post("write", "set_my_settings", "l-prep", '{"signupReminders":"off"}', { db: apiLeasePrepare });
  assert.equal(apiLeasePrepareRes.status, 409);
  assert.equal(apiLeasePrepareRes.body.isError, true);
  assert.equal(apiLeasePrepareRes.body.text, JSON.stringify({ error: "The run is closed." }));

  let writes = 0;

  const lostAfterSave = wrapDb(stack.env.DB, {
    onFirst: async (query, execute) => {
      if (!isSettingsUpdate(query)) return execute();
      writes += 1;
      await execute();
      throw secretError;
    },
  });

  stack.database.prepare("UPDATE members SET signup_reminders = 1 WHERE id = ?").run(member);
  const uncertain = await post("write", "set_my_settings", "lost-after-save", '{"signupReminders":"off"}', { db: lostAfterSave });
  assert.equal(writes, 1);
  assert.equal(readRow(stack.database, member).signup_reminders, 0);
  assert.equal(uncertain.status, 200);
  assert.equal(uncertain.body.isError, true);
  assert.equal(uncertain.body.text, unconfirmedWrite.text);

  const apiFaultPrepare = wrapDb(stack.env.DB, { onPrepare: query => { if (isSettingsUpdate(query)) throw secretError; } });
  const apiFaultPrepareRes = await post("write", "set_my_settings", "f-prep", '{"signupReminders":"on"}', { db: apiFaultPrepare });
  assert.equal(apiFaultPrepareRes.status, 200);
  assert.equal(apiFaultPrepareRes.body.isError, false);
  assert.equal(apiFaultPrepareRes.body.text, JSON.stringify({ error: PROFILE_SETTINGS_UNAVAILABLE_MESSAGE }));
  assert.equal(apiFaultPrepareRes.body.text.includes("SECRET_TOKEN"), false);
  assert.equal(readRow(stack.database, member).signup_reminders, 0);
});
