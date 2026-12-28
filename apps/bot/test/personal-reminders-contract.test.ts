import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import { botRunRequest, unconfirmedWrite } from "@tiger/core/pi-bot";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID as STACK_GUILD_ID, fixtureId } from "../corpus/world.ts";
import {
  reminderTools,
  runCancelReminder,
  runMyReminders,
  runRemindMe,
} from "../src/agent-reminders.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, RequestTime, strictFields } from "../src/capabilities/contract.ts";
import { IgnoredArguments } from "../src/capabilities/effect-parameters.ts";
import { OPEN_LIMIT, TEXT_LIMIT } from "../src/capabilities/reminder-data.ts";
import {
  CANCEL_REMINDER_CANCELLED_MESSAGE,
  CANCEL_REMINDER_INVALID_MESSAGE,
  CANCEL_REMINDER_NOT_FOUND_MESSAGE,
  CANCEL_REMINDER_UNAVAILABLE_MESSAGE,
  CANCEL_REMINDER_UNKNOWN_COMMIT_MESSAGE,
  CancelReminderAccess,
  CancelReminderEvidenceUnavailable,
  CancelReminderInput,
  MY_REMINDERS_UNAVAILABLE_MESSAGE,
  MY_REMINDERS_UNTRUSTED,
  MyRemindersAccess,
  MyRemindersEvidenceUnavailable,
  REMIND_ME_CONFLICT_MESSAGE,
  REMIND_ME_EMPTY_TEXT_MESSAGE,
  REMIND_ME_FULL_MESSAGE,
  REMIND_ME_INVALID_MESSAGE,
  REMIND_ME_INVALID_TIME_ZONE_MESSAGE,
  REMIND_ME_SAVED_MESSAGE,
  REMIND_ME_TEXT_TOO_LONG_MESSAGE,
  REMIND_ME_UNAVAILABLE_MESSAGE,
  REMIND_ME_UNKNOWN_COMMIT_MESSAGE,
  REMIND_ME_ZONE_UNAVAILABLE_MESSAGE,
  RemindMeAccess,
  RemindMeEvidenceUnavailable,
  RemindMeInput,
  cancelReminder,
  cancelReminderContract,
  myReminders,
  myRemindersContract,
  projectCancelReminderTool,
  projectMyRemindersTool,
  projectRemindMeTool,
  remindMe,
  remindMeContract,
} from "../src/capabilities/reminders.ts";
import { runReminders, saveReminder } from "../src/reminders.ts";
import { setRank } from "../src/domain/members.ts";
import { runMemberSync } from "../src/member-sync.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { ReminderStore } from "../src/stores/reminder-store.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import type { StoreBindings } from "../src/stores/layers.ts";
import { run as runEffect, runExit, runPrepared, runCapability as run, runPure } from "./run-effect.ts";
import { boundTools } from "./bound-tools.ts";

const decodeBotRunRequest = Schema.decodeUnknownSync(botRunRequest, { onExcessProperty: "error" });

const NOW = "2026-11-09T18:00:00.000Z";

const LATER_HTTP = "2026-11-09T18:01:00.000Z";

const CANCELLED_AT = "2026-11-09T18:10:00.000Z";

const LATER = "2026-11-09T18:30:00.000Z";

const TWO_HOURS_AFTER_NOW = "2026-11-09T20:00:00.000Z";

const TWO_HOURS_DUE_LABEL = "Monday, November 9, 2026 at 2:00 PM CST";

const TWO_HOURS_DISCORD_TIME = "<t:1794254400:F>";

const DEFAULT_ZONE_NOTE = "Central time (America/Chicago), because the member has no saved time zone";

const DELIVERY_ENV = {
  DISCORD_APPLICATION_ID: "100000000000000001",
  DISCORD_GUILD_ID: "200000000000000001",
  DISCORD_BOT_TOKEN: "t",
} as const;

const OWNER = "410000000000000001";

const OTHER = "410000000000000002";

const OFFICER = "410000000000000003";

const CHANNEL = "310000000000000001";

const OTHER_CHANNEL = "310000000000000002";

const REQUEST = "910000000000000001";

const OTHER_REQUEST = "910000000000000002";

const OWNER_REQUEST = { memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW } as const;

const DEFAULT_REMINDER_INPUT = { when: "in 2 hours", text: "bring flasks" } as const;

const SECRET_MARKER = "SECRET_REMINDER_TOKEN_991";

function unexpected(): never {
  return assert.fail("Unexpected access to a database or service boundary.");
}

function assertReminderCause(
  cause: Cause.Cause<D1Failed> | undefined,
  operation: string,
  expected: Error,
): void {
  assert.ok(cause !== undefined);
  const error = Cause.findErrorOption(cause);
  assert.ok(Option.isSome(error));
  assert.ok(error.value instanceof D1Failed);
  assert.equal(error.value.operation, operation);
  assert.equal(error.value.cause, expected);
}

const toolApiSchema = Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
});

const storedReminderSchema = Schema.Struct({
  id: Schema.String,
  member_id: Schema.String,
  request_id: Schema.String,
  call_id: Schema.String,
  channel_id: Schema.String,
  message_id: Schema.String,
  body: Schema.String,
  due_at: Schema.String,
  time_zone: Schema.String,
  status: Schema.String,
  created_at: Schema.String,
  finished_at: Schema.NullOr(Schema.String),
});

type StoredReminder = typeof storedReminderSchema.Type;

const remindMeParameterSchema = Schema.Struct({
  $schema: Schema.Literal("https://json-schema.org/draft/2020-12/schema"),
  type: Schema.Literal("object"),
  properties: Schema.Struct({
    when: Schema.Struct({
      type: Schema.Literal("string"),
      minLength: Schema.Literal(1),
      maxLength: Schema.Literal(60),
      description: Schema.Literal("A local date and time (YYYY-MM-DD HH:mm, 24-hour) or a relative time such as in 2 hours."),
    }),
    text: Schema.Struct({
      type: Schema.Literal("string"),
      maxLength: Schema.Literal(2000),
      description: Schema.Literal("What to remind the caller of."),
    }),
    timeZone: Schema.Struct({
      type: Schema.Literal("string"),
      maxLength: Schema.Literal(64),
      description: Schema.Literal("An IANA zone such as America/New_York, only when the caller named one."),
    }),
  }),
  required: Schema.Tuple([Schema.Literal("when"), Schema.Literal("text")]),
  additionalProperties: Schema.Literal(false),
});

const myRemindersParameterSchema = Schema.Struct({
  type: Schema.Literal("object"),
  properties: Schema.Record(Schema.String, Schema.Never),
  additionalProperties: Schema.Literal(false),
});

const cancelReminderParameterSchema = Schema.Struct({
  $schema: Schema.Literal("https://json-schema.org/draft/2020-12/schema"),
  type: Schema.Literal("object"),
  properties: Schema.Struct({
    reminderId: Schema.Struct({
      type: Schema.Literal("string"),
      minLength: Schema.Literal(1),
      maxLength: Schema.Literal(40),
      description: Schema.Literal("The reminderId of one reminder from my_reminders."),
    }),
  }),
  required: Schema.Tuple([Schema.Literal("reminderId")]),
  additionalProperties: Schema.Literal(false),
});

interface DbHooks {
  readonly onPrepare?: (query: string) => void;
  readonly onBind?: (query: string) => void;
  readonly onFirst?: (query: string) => void;
  readonly onAll?: (query: string) => void;
  readonly onRun?: (query: string, execute: () => Promise<D1Result>) => Promise<D1Result>;
}

function wrapDb(base: D1Database, hooks: DbHooks = {}): D1Database {
  const wrap = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values) => {
      hooks.onBind?.(query);

      return wrap(query, stmt.bind(...values));
    },
    first: <T extends object>() => {
      hooks.onFirst?.(query);

      return stmt.first<T>();
    },
    all: <T extends object>() => {
      hooks.onAll?.(query);

      return stmt.all<T>();
    },
    run: () => {
      const execute = () => stmt.run();

      return hooks.onRun === undefined ? execute() : hooks.onRun(query, execute);
    },
  });

  return {
    prepare: query => {
      hooks.onPrepare?.(query);

      return wrap(query, base.prepare(query));
    },
  };
}

function failOnRun(base: D1Database, match: (query: string) => boolean, error: Error): D1Database {
  return wrapDb(base, {
    onRun: async (query, execute) => {
      if (match(query)) throw error;

      return execute();
    },
  });
}

function commitThenThrow(base: D1Database, error: Error, statement: string): D1Database {
  return wrapDb(base, {
    onRun: async (query, execute) => {
      if (!query.includes(statement)) return execute();
      await execute();
      throw error;
    },
  });
}

function readReminderRows(database: ReturnType<typeof openMigratedDatabase>["database"]): StoredReminder[] {
  return database.prepare(
    "SELECT id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, status, created_at, finished_at FROM member_reminders ORDER BY id",
  ).all().map(row => Schema.decodeUnknownSync(storedReminderSchema, strictFields)({ ...row }));
}

function readFullReminderRows(database: ReturnType<typeof openMigratedDatabase>["database"]) {
  return database.prepare("SELECT * FROM member_reminders ORDER BY id").all().map(row => ({ ...row }));
}

function makeDiscordTransport(postResponse: () => Response, posted?: string[]): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));

    if (init?.method === "POST" && (url.pathname.endsWith("/messages") || url.pathname.endsWith("/users/@me/channels"))) {
      posted?.push(String(init.body));

      return postResponse();
    }

    return Response.json([]);
  };
}

test("my_reminders lists only the reminders set in the asking channel, and a DM lists all of them", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());
  const dm = "310000000000000009";
  f.database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(dm, OWNER, NOW);

  const saved = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, callId: "scope-1" }, DEFAULT_REMINDER_INPUT));
  assert.equal(saved.kind, "applied");

  const counts = await Promise.all([CHANNEL, OTHER_CHANNEL, dm].map(async channelId => {
    const listed = await runEffect({ DB: f.d1 }, runMyReminders({ memberId: OWNER, channelId }));
    assert.equal(listed.kind === "unavailable_evidence", false);

    return listed.kind === "loaded" ? listed.decision.count : 0;
  }));

  assert.deepEqual(counts, [1, 0, 1]);
});

async function seedSavedReminder(f: ReturnType<typeof makeFixture>, callId: string) {
  const initial = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, callId }, DEFAULT_REMINDER_INPUT));

  assert.equal(initial.kind, "applied");
  const rows = readReminderRows(f.database);
  assert.equal(rows.length, 1);
  const stored = rows[0];
  assert.ok(stored !== undefined);

  assert.deepEqual(stored, {
    id: initial.decision.reminder.reminderId,
    member_id: OWNER,
    request_id: REQUEST,
    call_id: callId,
    channel_id: CHANNEL,
    message_id: REQUEST,
    body: "bring flasks",
    due_at: TWO_HOURS_AFTER_NOW,
    time_zone: "America/Chicago",
    status: "open",
    created_at: NOW,
    finished_at: null,
  });

  return { decision: initial.decision, stored };
}

function makeFixture() {
  const { database, d1 } = openMigratedDatabase();
  const insert = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, timezone) VALUES (?, ?, ?, '[]', ?, ?)");

  insert.run(OWNER, "Owner", "raider", NOW, null);
  insert.run(OTHER, "Other", "raider", NOW, "Europe/Berlin");
  insert.run(OFFICER, "Officer", "officer", NOW, null);

  return { database, d1 };
}

async function openHttpRun(stack: Stack, member: string, options: { readonly channel?: string; readonly dm?: boolean } = {}) {
  const dm = options.dm ?? true;
  const channel = options.channel ?? stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, "personal reminders");

  await stack.hook(runId, channel, member, "personal reminders", null, dm);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test', lease_until = ? WHERE run_id = ?")
    .run(new Date(Date.parse(NOW) + 120_000).toISOString(), runId);
  stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(NOW, runId);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1,
    requester: member,
    guild: STACK_GUILD_ID,
    channel,
    dm,
    run: runId,
    exp: Math.floor(Date.parse(NOW) / 1_000) + RUN_TOKEN_SECONDS,
  });

  const post = async (
    family: "read" | "write",
    tool: "remind_me" | "my_reminders" | "cancel_reminder",
    callId: string,
    rawArgs: string,
    overrides: { readonly auth?: string; readonly db?: D1Database; readonly now?: string } = {},
  ) => {
    const response = await runPrepared(overrides.db ?? stack.env.DB, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/${tool}`, {
      method: "POST",
      headers: { authorization: `Bearer ${overrides.auth ?? token}` },
      body: JSON.stringify({ callId, arguments: rawArgs }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), overrides.now ?? NOW));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
  };

  return { runId, channel, token, post };
}

test("contracts preserve exact tool names, schemas, digests, annotations, access, and runtime catalog parity", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  assert.equal(remindMe.contract, remindMeContract);
  assert.equal(myReminders.contract, myRemindersContract);
  assert.equal(cancelReminder.contract, cancelReminderContract);

  assert.deepEqual(remindMeContract.access, AGENT_TOOLS.remind_me);
  assert.deepEqual(remindMeContract.access, { access: "write", who: "member", where: "anywhere", private: false });
  assert.deepEqual(remindMeContract.annotations, { readOnly: false, destructive: false, idempotent: true, openWorld: false });

  assert.deepEqual(myRemindersContract.access, AGENT_TOOLS.my_reminders);
  assert.deepEqual(myRemindersContract.access, { access: "read", who: "member", where: "anywhere", private: true });
  assert.deepEqual(myRemindersContract.annotations, { readOnly: true, destructive: false, idempotent: true, openWorld: false });

  assert.deepEqual(cancelReminderContract.access, AGENT_TOOLS.cancel_reminder);
  assert.deepEqual(cancelReminderContract.access, { access: "write", who: "member", where: "anywhere", private: false });
  assert.deepEqual(cancelReminderContract.annotations, { readOnly: false, destructive: true, idempotent: true, openWorld: false });

  const remindParams = Schema.decodeUnknownSync(remindMeParameterSchema, strictFields)(remindMeContract.parameters);
  const myParams = Schema.decodeUnknownSync(myRemindersParameterSchema, strictFields)(myRemindersContract.parameters);
  const cancelParams = Schema.decodeUnknownSync(cancelReminderParameterSchema, strictFields)(cancelReminderContract.parameters);

  assert.deepEqual(Object.keys(remindParams.properties), ["when", "text", "timeZone"]);
  assert.deepEqual(Object.keys(myParams.properties), []);
  assert.deepEqual(Object.keys(cancelParams.properties), ["reminderId"]);

  for (const params of [remindParams, myParams, cancelParams]) {
    const serialized = JSON.stringify(params);
    assert.equal(serialized.includes('"$ref"'), false);
    assert.equal(serialized.includes('"$defs"'), false);
  }

  decodeBotRunRequest({
    requestId: "req-parity",
    actorId: OWNER,
    system: "test",
    prompt: "test",
    tools: [remindMeContract, myRemindersContract, cancelReminderContract].map(contract => ({
      name: contract.name,
      description: contract.description,
      parameters: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(JSON.stringify(contract.parameters))),
      access: contract.access.access,
    })),
  });

  const built = await boundTools(f.d1, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }));
  assert.deepEqual(built.map(item => item.definition.function.name), ["remind_me", "my_reminders", "cancel_reminder"]);
});

test("real handler entry runs via run, runEffect, adapters, reminderTools, and HTTP tool API", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  const remindSpy = mock.method(remindMe, "handler");
  const mySpy = mock.method(myReminders, "handler");
  const cancelSpy = mock.method(cancelReminder, "handler");
  t.after(() => {
    remindSpy.mock.restore();
    mySpy.mock.restore();
    cancelSpy.mock.restore();
  });

  const emptyResult = await run(myReminders, null, Context.make(MyRemindersAccess, {
    read: () => Effect.succeed([]),
  }));

  assert.ok(Result.isSuccess(emptyResult));
  assert.deepEqual(emptyResult.success, { outcome: "empty", count: 0, limit: OPEN_LIMIT, reminders: [], untrusted: MY_REMINDERS_UNTRUSTED });

  const adapterSaved = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "adapter-1" }, { when: "in 2 hours", text: "flasks" }));
  assert.equal(adapterSaved.kind, "applied");
  const adapterList = await runEffect({ DB: f.d1 }, runMyReminders({ memberId: OWNER, channelId: CHANNEL }));
  assert.equal(adapterList.kind, "loaded");
  assert.equal(adapterList.decision.count, 1);
  const adapterCancel = await runEffect({ DB: f.d1 }, runCancelReminder({ memberId: OWNER, now: NOW }, { reminderId: adapterSaved.decision.reminder.reminderId }));
  assert.equal(adapterCancel.kind, "applied");

  const [remindTool, myTool, cancelTool] = await boundTools(f.d1, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }));
  assert.ok(remindTool !== undefined && myTool !== undefined && cancelTool !== undefined);

  const wireSaved = JSON.parse(await remindTool.run(JSON.stringify({ when: "in 3 hours", text: "potions" }), { id: "tool-1" }));
  assert.equal(wireSaved.outcome, "saved");
  assert.deepEqual(Object.keys(wireSaved), ["outcome", "reminder", "zoneUsed", "message"]);
  assert.deepEqual(Object.keys(wireSaved.reminder), ["reminderId", "text", "due", "discordTime", "timeZone"]);

  const wireList = JSON.parse(await myTool.run("not-json-at-all"));
  assert.deepEqual(Object.keys(wireList), ["count", "limit", "reminders", "untrusted"]);
  assert.equal(wireList.count, 1);

  const wireCancel = await cancelTool.run(JSON.stringify({ reminderId: wireSaved.reminder.reminderId }));
  assert.equal(wireCancel, JSON.stringify({ outcome: "cancelled", message: CANCEL_REMINDER_CANCELLED_MESSAGE }));

  const stack = quietStack(41);
  t.after(() => stack.close());
  const http = await openHttpRun(stack, fixtureId("member.m08"));
  const apiSaved = await http.post("write", "remind_me", "api-1", JSON.stringify({ when: "in 1 hour", text: "buffs" }));
  assert.equal(apiSaved.status, 200);
  assert.equal(apiSaved.body.isError, false);
  const apiId = Schema.decodeUnknownSync(Schema.Struct({ reminder: Schema.Struct({ reminderId: Schema.String }) }))(JSON.parse(apiSaved.body.text)).reminder.reminderId;
  const apiList = await http.post("read", "my_reminders", "api-2", "{}");
  assert.equal(apiList.status, 200);
  assert.equal(apiList.body.isError, false);
  const apiCancel = await http.post("write", "cancel_reminder", "api-3", JSON.stringify({ reminderId: apiId }));
  assert.equal(apiCancel.status, 200);
  assert.equal(apiCancel.body.text, JSON.stringify({ outcome: "cancelled", message: CANCEL_REMINDER_CANCELLED_MESSAGE }));

  assert.equal(remindSpy.mock.callCount(), 3);
  assert.equal(mySpy.mock.callCount(), 4);
  assert.equal(cancelSpy.mock.callCount(), 3);
});

test("invalid requests fail closed before DB or service calls and preserve exact wire messages", async t => {
  let dbCalls = 0;

  const countingEnv: StoreBindings = {
    DB: {
      prepare: () => {
        dbCalls += 1;

        return unexpected();
      },
    },
  };

  const [remindTool, , cancelTool] = await boundTools(countingEnv, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }));
  assert.ok(remindTool !== undefined && cancelTool !== undefined);

  const remindSpy = mock.method(remindMe, "handler");
  const cancelSpy = mock.method(cancelReminder, "handler");
  t.after(() => {
    remindSpy.mock.restore();
    cancelSpy.mock.restore();
  });

  const invalidRemindPayloads: readonly Schema.Json[] = [
    null,
    {},
    { when: "in 1 hour" },
    { text: "hello" },
    { when: "", text: "hello" },
    { when: "x".repeat(61), text: "hello" },
    { when: "in 1 hour", text: "x".repeat(2_001) },
    { when: "in 1 hour", text: "hello", timeZone: "x".repeat(65) },
    { when: 123, text: "hello" },
    { when: "in 1 hour", text: "hello", memberId: OTHER },
    { when: "in 1 hour", text: "hello", channelId: OTHER_CHANNEL },
    { when: "in 1 hour", text: "hello", requestId: OTHER_REQUEST },
    { when: "in 1 hour", text: "hello", callId: "spoof" },
    { when: "in 1 hour", text: "hello", extra: true },
  ];

  for (const payload of invalidRemindPayloads) {
    assert.equal(await remindTool.run(JSON.stringify(payload)), JSON.stringify({ error: REMIND_ME_INVALID_MESSAGE }), JSON.stringify(payload));
    const outcome = await runEffect(countingEnv, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }, payload));
    assert.equal(outcome.kind, "invalid");
    assert.ok(outcome.error instanceof InvalidInput);
    assert.equal(outcome.error.message, REMIND_ME_INVALID_MESSAGE);
    assert.equal(outcome.error.cause, undefined);
  }

  assert.equal(await remindTool.run("{"), JSON.stringify({ error: REMIND_ME_INVALID_MESSAGE }));
  assert.equal(await remindTool.run('{"when":"in 1 hour","text":"bags","__proto__":{}}'), JSON.stringify({ error: REMIND_ME_INVALID_MESSAGE }));

  const invalidCancelPayloads: readonly Schema.Json[] = [null, {}, { reminderId: "" }, { reminderId: "x".repeat(41) }, { reminderId: 7 }, { reminderId: "abc", memberId: OTHER }];

  for (const payload of invalidCancelPayloads) {
    assert.equal(await cancelTool.run(JSON.stringify(payload)), JSON.stringify({ error: CANCEL_REMINDER_INVALID_MESSAGE }), JSON.stringify(payload));
    const outcome = await runEffect(countingEnv, runCancelReminder({ memberId: OWNER, now: NOW }, payload));
    assert.equal(outcome.kind, "invalid");
    assert.ok(outcome.error instanceof InvalidInput);
    assert.equal(outcome.error.message, CANCEL_REMINDER_INVALID_MESSAGE);
    assert.equal(outcome.error.cause, undefined);
  }

  assert.equal(await cancelTool.run("{"), JSON.stringify({ error: CANCEL_REMINDER_INVALID_MESSAGE }));
  assert.equal(await cancelTool.run('{"reminderId":"abc","__proto__":{}}'), JSON.stringify({ error: CANCEL_REMINDER_INVALID_MESSAGE }));
  assert.equal(dbCalls, 0);
  assert.equal(remindSpy.mock.callCount(), 0);
  assert.equal(cancelSpy.mock.callCount(), 0);

  assert.equal(await remindTool.run(JSON.stringify({ when: "in 1 hour", text: " \n\t\r\u0000 " })), JSON.stringify({ error: REMIND_ME_EMPTY_TEXT_MESSAGE }));
  assert.equal(await remindTool.run(JSON.stringify({ when: "in 1 hour", text: "x".repeat(TEXT_LIMIT + 1) })), JSON.stringify({ error: REMIND_ME_TEXT_TOO_LONG_MESSAGE }));
  assert.equal(dbCalls, 0);

  const f = makeFixture();
  t.after(() => f.database.close());

  const badZone = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }, { when: "in 1 hour", text: "hi", timeZone: "Mars/Base" }));
  assert.ok(badZone.kind === "refused" && badZone.decision.reason === "invalid_time_zone" && badZone.decision.message === REMIND_ME_INVALID_TIME_ZONE_MESSAGE);

  const badWhen = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }, { when: "tomorrow", text: "hi" }));
  assert.ok(badWhen.kind === "refused" && badWhen.decision.reason === "invalid_when" && badWhen.decision.message.endsWith(" Nothing was saved."));

  const equalNow = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }, { when: "2026-11-09 12:00", text: "hi" }));
  assert.ok(equalNow.kind === "refused" && equalNow.decision.reason === "out_of_range");
  assert.equal(equalNow.decision.message, "That time is already past. Nothing was saved. Ask the member for a time in the future.");

  const tooFar = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }, { when: "2027-11-09 12:01", text: "hi" }));
  assert.ok(tooFar.kind === "refused" && tooFar.decision.reason === "out_of_range");
  assert.equal(tooFar.decision.message, "That is more than a year away. Nothing was saved. A reminder can be at most one year ahead.");

  const overflow = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }, { when: "in 99999 weeks", text: "hi" }));
  assert.ok(overflow.kind === "refused" && overflow.decision.reason === "invalid_when");
  assert.equal(overflow.decision.message, "That is too far ahead. A reminder can be at most one year away. Nothing was saved.");

  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM member_reminders").get()?.["n"], 0);

  const padded = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OTHER, requestId: OTHER_REQUEST, channelId: CHANNEL, now: NOW, callId: "pad-1" }, {
    when: "2026-11-12 20:00",
    text: `${" ".repeat(600)}keep <@${OWNER}>${" ".repeat(100)}`,
    timeZone: "   ",
  }));

  assert.equal(padded.kind, "applied");
  assert.equal(padded.decision.reminder.text, `keep <@${OWNER}>`);
  assert.equal(padded.decision.reminder.timeZone, "Europe/Berlin");
  assert.equal(padded.decision.zoneUsed, "the time zone saved in the member's /me settings");

  f.database.prepare("UPDATE members SET timezone = 'Not/AZone' WHERE id = ?").run(OWNER);

  const exactYear = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "year-1" }, {
    when: "2027-11-09 12:00",
    text: "x".repeat(TEXT_LIMIT),
  }));

  assert.equal(exactYear.kind, "applied");
  assert.equal(exactYear.decision.reminder.timeZone, "America/Chicago");
  assert.equal(exactYear.decision.zoneUsed, "Central time (America/Chicago), because the member has no saved time zone");
});

test("empty actor, request, or channel bindings reject before touching storage", async () => {
  const env: StoreBindings = { DB: { prepare: unexpected } };

  await assert.rejects(runEffect(env, runRemindMe({ memberId: "   ", requestId: REQUEST, channelId: CHANNEL, now: NOW }, { when: "in 1 hour", text: "x" })), /memberId/u);
  await assert.rejects(runEffect(env, runRemindMe({ memberId: OWNER, requestId: "", channelId: CHANNEL, now: NOW }, { when: "in 1 hour", text: "x" })), /requestId/u);
  await assert.rejects(runEffect(env, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: " ", now: NOW }, { when: "in 1 hour", text: "x" })), /channelId/u);
  await assert.rejects(runEffect(env, runMyReminders({ memberId: "", channelId: CHANNEL })), /memberId/u);
  await assert.rejects(runEffect(env, runCancelReminder({ memberId: " ", now: NOW }, { reminderId: "rem-1" })), /memberId/u);
});

test("cross-member access, channel binding, token mismatch, wrong family, closed run, and DM privacy hold", async t => {
  const stack = quietStack(41);
  t.after(() => stack.close());

  const owner = fixtureId("member.m08");
  const other = fixtureId("member.m07");
  const officer = fixtureId("member.m02");
  const ownerRun = await openHttpRun(stack, owner, { dm: true });
  const otherRun = await openHttpRun(stack, other, { dm: true });
  const officerRun = await openHttpRun(stack, officer, { dm: false, channel: fixtureId("channel.general") });

  const privatePhrase = "obsidian lantern cipher";
  const created = await ownerRun.post("write", "remind_me", "dm-1", JSON.stringify({ when: "in 2 hours", text: privatePhrase }));
  assert.equal(created.status, 200);
  assert.equal(created.body.isError, false);
  const reminderId = Schema.decodeUnknownSync(Schema.Struct({ reminder: Schema.Struct({ reminderId: Schema.String }) }))(JSON.parse(created.body.text)).reminder.reminderId;

  const stored = stack.database.prepare("SELECT member_id, request_id, call_id, channel_id, message_id FROM member_reminders WHERE id = ?").get(reminderId);
  assert.deepEqual({ ...stored }, { member_id: owner, request_id: ownerRun.runId, call_id: "dm-1", channel_id: ownerRun.channel, message_id: ownerRun.runId });

  const listed = await ownerRun.post("read", "my_reminders", "dm-list-1", "{}");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.isError, false);
  const ledgerRow = stack.database.prepare("SELECT call_id, words FROM agent_run_words WHERE request_id = ? AND call_id = ?").get(ownerRun.runId, "officer:dm-list-1");
  assert.ok(ledgerRow !== undefined);
  assert.match(String(ledgerRow["words"]), /obsidian/u);
  assert.equal(listed.body.text.includes(ownerRun.channel), false);
  assert.equal(listed.body.text.includes(owner), false);

  for (const caller of [otherRun, officerRun]) {
    const theirs = await caller.post("read", "my_reminders", "peek", "{}");
    assert.equal(theirs.status, 200);
    assert.equal(JSON.parse(theirs.body.text).count, 0);
    assert.equal(theirs.body.text.includes("obsidian"), false);

    const cancel = await caller.post("write", "cancel_reminder", "steal", JSON.stringify({ reminderId }));
    assert.equal(cancel.status, 200);
    assert.equal(cancel.body.text, JSON.stringify({ error: CANCEL_REMINDER_NOT_FOUND_MESSAGE }));
  }

  assert.equal(stack.database.prepare("SELECT status FROM member_reminders WHERE id = ?").get(reminderId)?.["status"], "open");

  const remindSpy = mock.method(remindMe, "handler");
  const mySpy = mock.method(myReminders, "handler");
  const cancelSpy = mock.method(cancelReminder, "handler");
  t.after(() => {
    remindSpy.mock.restore();
    mySpy.mock.restore();
    cancelSpy.mock.restore();
  });

  assert.equal((await ownerRun.post("read", "remind_me", "wf-1", JSON.stringify({ when: "in 1 hour", text: "x" }))).status, 403);
  assert.equal((await ownerRun.post("read", "cancel_reminder", "wf-2", JSON.stringify({ reminderId }))).status, 403);
  assert.equal((await ownerRun.post("write", "my_reminders", "wf-3", "{}")).status, 403);

  const wrongRequester = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1, requester: other, guild: STACK_GUILD_ID, channel: ownerRun.channel, dm: true, run: ownerRun.runId, exp: Math.floor(Date.parse(NOW) / 1_000) + RUN_TOKEN_SECONDS,
  });

  assert.equal((await ownerRun.post("read", "my_reminders", "wr-1", "{}", { auth: wrongRequester })).status, 403);

  const wrongChannel = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1, requester: owner, guild: STACK_GUILD_ID, channel: OTHER_CHANNEL, dm: true, run: ownerRun.runId, exp: Math.floor(Date.parse(NOW) / 1_000) + RUN_TOKEN_SECONDS,
  });

  assert.equal((await ownerRun.post("write", "remind_me", "wc-1", JSON.stringify({ when: "in 1 hour", text: "x" }), { auth: wrongChannel })).status, 403);

  stack.database.prepare("UPDATE bot_runs SET state = 'done' WHERE run_id = ?").run(ownerRun.runId);
  assert.equal((await ownerRun.post("write", "remind_me", "cl-1", JSON.stringify({ when: "in 1 hour", text: "x" }))).status, 409);

  assert.equal(remindSpy.mock.callCount(), 0);
  assert.equal(mySpy.mock.callCount(), 0);
  assert.equal(cancelSpy.mock.callCount(), 0);
});

test("replay, callId uniqueness, open limit, cross-member key collision, and strict wire decoders preserve reminders.ts rules", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  const [remindTool, myTool, cancelTool] = await boundTools(f.d1, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }));
  assert.ok(remindTool !== undefined && myTool !== undefined && cancelTool !== undefined);

  const firstRaw = await remindTool.run(JSON.stringify({ when: "in 1 hour", text: "item-0" }), { id: "call-0" });
  const replayRaw = await remindTool.run(JSON.stringify({ when: "in 1 hour", text: "item-0" }), { id: "call-0" });
  assert.equal(replayRaw, firstRaw);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM member_reminders").get()?.["n"], 1);

  const noIdA = JSON.parse(await remindTool.run(JSON.stringify({ when: "in 2 hours", text: "anon-a" })));
  const noIdB = JSON.parse(await remindTool.run(JSON.stringify({ when: "in 3 hours", text: "anon-b" })));
  assert.notEqual(noIdA.reminder.reminderId, noIdB.reminder.reminderId);

  for (let index = 3; index < OPEN_LIMIT; index += 1) {
    const saved = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: `call-${index}` }, { when: `in ${index + 1} hours`, text: `item-${index}` }));
    assert.equal(saved.kind, "applied");
  }

  const full = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "call-over" }, { when: "in 25 hours", text: "overflow" }));
  assert.ok(full.kind === "refused" && full.decision.reason === "limit_reached" && full.decision.status === 409 && full.decision.message === REMIND_ME_FULL_MESSAGE);

  const replayAtLimit = await remindTool.run(JSON.stringify({ when: "in 1 hour", text: "item-0" }), { id: "call-0" });
  assert.equal(replayAtLimit, firstRaw);

  const collision = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OTHER, requestId: REQUEST, channelId: OTHER_CHANNEL, now: NOW, callId: "call-0" }, { when: "in 1 hour", text: "other" }));
  assert.ok(collision.kind === "refused" && collision.decision.reason === "limit_reached");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM member_reminders WHERE member_id = ?").get(OTHER)?.["n"], 0);

  const firstId = JSON.parse(firstRaw).reminder.reminderId;
  const cancelled = await runEffect({ DB: f.d1 }, runCancelReminder({ memberId: OWNER, now: "2026-11-09T18:05:00.000Z" }, { reminderId: firstId }));
  assert.ok(cancelled.kind === "applied");
  assert.equal(f.database.prepare("SELECT finished_at FROM member_reminders WHERE id = ?").get(firstId)?.["finished_at"], "2026-11-09T18:05:00.000Z");

  const secondCancel = await runEffect({ DB: f.d1 }, runCancelReminder({ memberId: OWNER, now: NOW }, { reminderId: firstId }));
  assert.ok(secondCancel.kind === "refused" && secondCancel.decision.reason === "not_found" && secondCancel.decision.status === 404);
  assert.equal(secondCancel.decision.message, CANCEL_REMINDER_NOT_FOUND_MESSAGE);

  f.database.prepare("INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?)").run("sent0001", OWNER, REQUEST, "c-sent", CHANNEL, REQUEST, "done", "2026-11-09T17:00:00Z", "UTC", NOW);
  const sentCancel = await runEffect({ DB: f.d1 }, runCancelReminder({ memberId: OWNER, now: NOW }, { reminderId: "sent0001" }));
  assert.ok(sentCancel.kind === "refused" && sentCancel.decision.reason === "not_found");

  f.database.prepare("INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)").run("legacy01", OWNER, REQUEST, "c-legacy", CHANNEL, REQUEST, "soonest", "2026-11-09T18:30:00Z", "UTC", NOW);
  const listedWithLegacy = await runEffect({ DB: f.d1 }, runMyReminders({ memberId: OWNER, channelId: CHANNEL }));
  assert.ok(listedWithLegacy.kind === "loaded" && listedWithLegacy.decision.reminders[0]?.reminderId === "legacy01");

  const leakyRemind = projectRemindMeTool(() => Effect.promise(async () => JSON.parse(JSON.stringify({
    outcome: "saved",
    reminder: { reminderId: "r1", text: "x", due: "d", discordTime: "<t:1:F>", timeZone: "UTC", memberId: OWNER },
    zoneUsed: "z",
    message: REMIND_ME_SAVED_MESSAGE,
  }))));

  await assert.rejects(runPure(leakyRemind.run(JSON.stringify({ when: "in 1 hour", text: "x" }))));

  const leakyList = projectMyRemindersTool(() => Effect.promise(async () => JSON.parse(JSON.stringify({
    count: 1,
    limit: OPEN_LIMIT,
    reminders: [{ reminderId: "r1", text: "x", due: "d", discordTime: "<t:1:F>", timeZone: "UTC", channelId: CHANNEL }],
    untrusted: MY_REMINDERS_UNTRUSTED,
  }))));

  await assert.rejects(runPure(leakyList.run("{}")));

  const leakyCancel = projectCancelReminderTool(() => Effect.promise(async () => JSON.parse(JSON.stringify({
    outcome: "cancelled",
    message: CANCEL_REMINDER_CANCELLED_MESSAGE,
    memberId: OWNER,
  }))));

  await assert.rejects(runPure(leakyCancel.run(JSON.stringify({ reminderId: "r1" }))));
});

test("replay after lost reply with identical relative-time input at a later clock keeps the original reminder as required compatibility", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  const lostError = new Error("D1_ERROR: lost reply");

  const lost = await runEffect({ DB: commitThenThrow(f.d1, lostError, "INSERT INTO member_reminders") }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "replay-lost" }, { when: "in 2 hours", text: "bring flasks" }));

  assert.equal(lost.kind, "unknown_commit");
  assert.equal(lost.decision.message, REMIND_ME_UNKNOWN_COMMIT_MESSAGE);
  assertReminderCause(lost.cause, "reminder.insert", lostError);

  const afterLost = readReminderRows(f.database);
  assert.equal(afterLost.length, 1);
  const stored = afterLost[0];
  assert.ok(stored !== undefined);

  assert.deepEqual(stored, {
    id: stored.id,
    member_id: OWNER,
    request_id: REQUEST,
    call_id: "replay-lost",
    channel_id: CHANNEL,
    message_id: REQUEST,
    body: "bring flasks",
    due_at: TWO_HOURS_AFTER_NOW,
    time_zone: "America/Chicago",
    status: "open",
    created_at: NOW,
    finished_at: null,
  });

  const retry = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: LATER, callId: "replay-lost" }, { when: "in 2 hours", text: "bring flasks" }));

  assert.equal(retry.kind, "applied");

  const savedReply = (reminderId: string) => ({
    outcome: "saved",
    reminder: {
      reminderId,
      text: "bring flasks",
      due: TWO_HOURS_DUE_LABEL,
      discordTime: TWO_HOURS_DISCORD_TIME,
      timeZone: "America/Chicago",
    },
    zoneUsed: DEFAULT_ZONE_NOTE,
    message: REMIND_ME_SAVED_MESSAGE,
  });

  assert.deepEqual(retry.decision, savedReply(stored.id));
  assert.deepEqual(readReminderRows(f.database), [stored]);

  const stack = quietStack(41);
  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const http = await openHttpRun(stack, member, { dm: true });
  const rawArgs = JSON.stringify({ when: "in 2 hours", text: "bring flasks" });

  const httpLost = await http.post("write", "remind_me", "http-lost", rawArgs, {
    db: commitThenThrow(stack.env.DB, lostError, "INSERT INTO member_reminders"),
  });

  assert.equal(httpLost.status, 200);
  assert.equal(httpLost.body.isError, true);
  assert.equal(httpLost.body.text, unconfirmedWrite.text);

  const httpRows = readReminderRows(stack.database);
  assert.equal(httpRows.length, 1);
  const httpStored = httpRows[0];
  assert.ok(httpStored !== undefined);

  assert.deepEqual(httpStored, {
    id: httpStored.id,
    member_id: member,
    request_id: http.runId,
    call_id: "http-lost",
    channel_id: http.channel,
    message_id: http.runId,
    body: "bring flasks",
    due_at: TWO_HOURS_AFTER_NOW,
    time_zone: "America/Chicago",
    status: "open",
    created_at: NOW,
    finished_at: null,
  });

  const httpRetry = await http.post("write", "remind_me", "http-lost", rawArgs, { now: LATER_HTTP });
  assert.equal(httpRetry.status, 200);
  assert.equal(httpRetry.body.isError, false);
  assert.deepEqual(JSON.parse(httpRetry.body.text), savedReply(httpStored.id));
  assert.deepEqual(readReminderRows(stack.database), [httpStored]);
});

test("conflicting open retries refuse with 409 key_conflict without leaking stored details, while equivalent retries succeed", async t => {
  const conflicts = [
    { name: "changed body", channelId: CHANNEL, input: { when: "in 2 hours", text: "bring potions" } },
    { name: "changed time", channelId: CHANNEL, input: { when: "in 5 hours", text: "bring flasks" } },
    { name: "different explicit zone at same instant", channelId: CHANNEL, input: { when: "2026-11-09 15:00", text: "bring flasks", timeZone: "America/New_York" } },
    { name: "changed channel", channelId: OTHER_CHANNEL, input: DEFAULT_REMINDER_INPUT },
  ] as const;

  for (const scenario of conflicts) {
    await t.test(scenario.name, async st => {
      const f = makeFixture();
      st.after(() => f.database.close());
      const callId = `replay-conflict-${scenario.name.replaceAll(" ", "-")}`;
      const { stored } = await seedSavedReminder(f, callId);
      const before = readFullReminderRows(f.database);

      const replay = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, channelId: scenario.channelId, callId }, scenario.input));

      assert.deepEqual(replay, {
        kind: "refused",
        decision: { outcome: "refused", reason: "key_conflict", status: 409, message: REMIND_ME_CONFLICT_MESSAGE },
      });

      const [remindTool] = await boundTools(f.d1, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: scenario.channelId, now: NOW }));
      assert.ok(remindTool !== undefined);
      assert.equal(await remindTool.run(JSON.stringify(scenario.input), { id: callId }), JSON.stringify({ error: REMIND_ME_CONFLICT_MESSAGE }));

      for (const secret of [stored.id, stored.body, "flasks", stored.due_at, "2026-11-09", TWO_HOURS_DUE_LABEL, TWO_HOURS_DISCORD_TIME, stored.time_zone, "Chicago", stored.channel_id, REQUEST, callId, OWNER]) {
        assert.equal(REMIND_ME_CONFLICT_MESSAGE.includes(secret), false, `conflict message leaked ${secret}`);
      }

      assert.doesNotMatch(REMIND_ME_CONFLICT_MESSAGE, /^saved\.|will (?:reply|remind|send|go out)|was delivered|went out|not delivered|did not go out|could not be delivered/iu);
      assert.deepEqual(readFullReminderRows(f.database), before);
    });
  }

  await t.test("equivalent body, legacy Z timestamps, and later-clock or zone-changed retries still succeed; 1ms mismatch and quota-full conflicts fail with key_conflict", async st => {
    const f = makeFixture();
    st.after(() => f.database.close());
    const callId = "replay-equivalent";
    const { decision, stored } = await seedSavedReminder(f, callId);

    const normalized = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, callId }, { when: "in 2 hours", text: "  bring\n\tflasks " }));
    assert.equal(normalized.kind, "applied");
    assert.deepEqual(normalized.decision, decision);

    const directNoMs = await runEffect(f.d1, saveReminder({ ...OWNER_REQUEST, callId, body: "bring flasks", dueAt: "2026-11-09T20:00:00Z", zone: "America/Chicago", zoneSource: "default" }));
    assert.equal(directNoMs.kind, "saved");
    assert.deepEqual(Object.keys(directNoMs.reminder), ["id", "body", "dueAt", "timeZone"]);

    const directMsDiff = await runEffect(f.d1, saveReminder({ ...OWNER_REQUEST, callId, body: "bring flasks", dueAt: "2026-11-09T20:00:00.001Z", zone: "America/Chicago", zoneSource: "default" }));
    assert.deepEqual(directMsDiff, { kind: "conflict" });
    assert.deepEqual(Object.keys(directMsDiff), ["kind"]);

    f.database.prepare(
      "INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)",
    ).run("legz0001", OWNER, REQUEST, "replay-legacy-z", CHANNEL, REQUEST, "bring flasks", "2026-11-09T20:00:00Z", "America/Chicago", NOW);

    const legacyRetry = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, callId: "replay-legacy-z", now: LATER }, DEFAULT_REMINDER_INPUT));
    assert.equal(legacyRetry.kind, "applied");
    assert.equal(legacyRetry.decision.reminder.reminderId, "legz0001");

    f.database.prepare("UPDATE members SET timezone = 'Europe/Berlin' WHERE id = ?").run(OWNER);
    const afterZoneChange = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, callId, now: LATER }, DEFAULT_REMINDER_INPUT));
    assert.equal(afterZoneChange.kind, "applied");
    assert.equal(afterZoneChange.decision.reminder.reminderId, stored.id);
    assert.equal(afterZoneChange.decision.zoneUsed, "the time zone on the original reminder (America/Chicago)");

    for (let index = 2; index < OPEN_LIMIT; index += 1) {
      f.database.prepare(
        "INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)",
      ).run(`fill-${String(index).padStart(2, "0")}`, OWNER, OTHER_REQUEST, `fill-${index}`, CHANNEL, OTHER_REQUEST, "keep", TWO_HOURS_AFTER_NOW, "UTC", NOW);
    }

    const beforeAtLimit = readFullReminderRows(f.database);
    assert.equal(beforeAtLimit.length, OPEN_LIMIT);
    const conflictAtLimit = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, callId }, { when: "in 2 hours", text: "different" }));
    assert.deepEqual(conflictAtLimit, {
      kind: "refused",
      decision: { outcome: "refused", reason: "key_conflict", status: 409, message: REMIND_ME_CONFLICT_MESSAGE },
    });
    assert.deepEqual(readFullReminderRows(f.database), beforeAtLimit);
  });

  await t.test("concurrent conflicting write after timing read loses with 409 key_conflict", async st => {
    const f = makeFixture();
    st.after(() => f.database.close());

    const gate = () => {
      let open = () => {};

      const promise = new Promise<void>(resolve => { open = resolve; });

      return { promise, open };
    };

    const secondPrepared = gate();
    const firstInserted = gate();

    const firstDb = wrapDb(f.d1, {
      onRun: async (query, execute) => {
        if (!query.includes("INSERT INTO member_reminders")) return execute();

        await secondPrepared.promise;
        const result = await execute();
        firstInserted.open();

        return result;
      },
    });

    const secondDb = wrapDb(f.d1, {
      onRun: async (query, execute) => {
        if (!query.includes("INSERT INTO member_reminders")) return execute();

        secondPrepared.open();
        await firstInserted.promise;

        return execute();
      },
    });

    const [first, second] = await Promise.all([
      runEffect({ DB: firstDb }, runRemindMe({ ...OWNER_REQUEST, callId: "replay-race" }, DEFAULT_REMINDER_INPUT)),
      runEffect({ DB: secondDb }, runRemindMe({ ...OWNER_REQUEST, channelId: OTHER_CHANNEL, callId: "replay-race" }, { when: "in 2 hours", text: "bring potions" })),
    ]);

    assert.equal(first.kind, "applied");
    assert.equal(first.decision.reminder.text, "bring flasks");
    assert.deepEqual(second, {
      kind: "refused",
      decision: { outcome: "refused", reason: "key_conflict", status: 409, message: REMIND_ME_CONFLICT_MESSAGE },
    });

    const rows = readReminderRows(f.database);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, first.decision.reminder.reminderId);
    assert.equal(rows[0]?.body, "bring flasks");
    assert.equal(rows[0]?.channel_id, CHANNEL);
  });
});

test("an equivalent concurrent retry reports the time zone from the winning insert", async t => {
  const f = makeFixture();

  t.after(() => f.database.close());
  const request = { ...OWNER_REQUEST, callId: "zone-race" };

  const db = wrapDb(f.d1, {
    onRun: async (query, execute) => {
      if (query.includes("INSERT INTO member_reminders")) {
        f.database.prepare("UPDATE members SET timezone = 'America/Chicago' WHERE id = ?").run(OWNER);
        const winner = await runEffect({ DB: f.d1 }, runRemindMe(request, DEFAULT_REMINDER_INPUT));

        assert.equal(winner.kind, "applied");
      }

      return execute();
    },
  });

  const retry = await runEffect({ DB: db }, runRemindMe(request, DEFAULT_REMINDER_INPUT));

  assert.equal(retry.kind, "applied");
  assert.equal(retry.decision.zoneUsed, "the time zone on the original reminder (America/Chicago)");
  assert.deepEqual(f.database.prepare("SELECT zone_source FROM member_reminders").all().map(row => row.zone_source), ["saved"]);
});

test("a matching retry can recover an older open reminder while delivery is late", async t => {
  const f = makeFixture();

  t.after(() => f.database.close());
  f.database.prepare(`INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, created_at)
    VALUES ('legacy', ?, ?, 'overdue', ?, ?, 'bring flasks', ?, 'America/Chicago', ?)`).run(OWNER, REQUEST, CHANNEL, REQUEST, TWO_HOURS_AFTER_NOW, NOW);
  const before = readFullReminderRows(f.database);
  const request = { ...OWNER_REQUEST, callId: "overdue", now: "2026-11-09T20:01:00.000Z" };
  const retry = await runEffect({ DB: f.d1 }, runRemindMe(request, DEFAULT_REMINDER_INPUT));

  assert.equal(retry.kind, "applied");
  assert.equal(retry.decision.reminder.reminderId, "legacy");
  assert.deepEqual(readFullReminderRows(f.database), before);
});

test("replay of a closed reminder returns a 409 refusal without changing stored rows or leaking across members", async t => {
  const cases = [
    {
      status: "cancelled",
      reason: "already_cancelled",
      message: "This reminder was cancelled. No new reminder was set.",
      close: async (f: ReturnType<typeof makeFixture>, id: string) => {
        const cancelled = await runEffect({ DB: f.d1 }, runCancelReminder({ memberId: OWNER, now: CANCELLED_AT }, { reminderId: id }));

        assert.equal(cancelled.kind, "applied");
      },
    },
    {
      status: "sent",
      reason: "already_sent",
      message: "This reminder was already sent. No new reminder was set.",
      close: async (f: ReturnType<typeof makeFixture>) => {
        await runEffect(f.d1, runReminders(DELIVERY_ENV, withDiscordGlobalLimit(makeDiscordTransport(() => Response.json({ id: "600000000000000002" })), createDiscordGlobalLimit()), TWO_HOURS_AFTER_NOW));
      },
    },
    {
      status: "failed",
      reason: "already_failed",
      message: "I couldn't confirm delivery. This reminder is closed. No new reminder was set.",
      close: async (f: ReturnType<typeof makeFixture>) => {
        await runEffect(f.d1, runReminders(DELIVERY_ENV, withDiscordGlobalLimit(makeDiscordTransport(() => new Response("{}", { status: 403 })), createDiscordGlobalLimit()), TWO_HOURS_AFTER_NOW));
      },
    },
  ] as const;

  for (const scenario of cases) {
    await t.test(scenario.status, async st => {
      const f = makeFixture();
      st.after(() => f.database.close());
      const callId = `replay-${scenario.status}`;
      const { stored } = await seedSavedReminder(f, callId);

      const openReplay = await runEffect(f.d1, saveReminder({ ...OWNER_REQUEST, callId, body: "bring flasks", dueAt: TWO_HOURS_AFTER_NOW, zone: "America/Chicago", zoneSource: "default" }));
      assert.equal(openReplay.kind, "saved");
      assert.deepEqual(Object.keys(openReplay.reminder), ["id", "body", "dueAt", "timeZone"]);

      await scenario.close(f, stored.id);
      const before = readFullReminderRows(f.database);
      assert.equal(before.length, 1);
      assert.equal(before[0]?.["status"], scenario.status);

      const direct = await runEffect(f.d1, saveReminder({ ...OWNER_REQUEST, now: LATER, callId, body: "bring flasks", dueAt: "2026-11-09T20:30:00.000Z", zone: "America/Chicago", zoneSource: "default" }));
      assert.deepEqual(direct, { kind: "closed", status: scenario.status });

      const replay = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, now: LATER, callId }, DEFAULT_REMINDER_INPUT));
      assert.deepEqual(replay, {
        kind: "refused",
        decision: { outcome: "refused", reason: scenario.reason, status: 409, message: scenario.message },
      });

      const [remindTool] = await boundTools(f.d1, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: LATER }));
      assert.ok(remindTool !== undefined);
      assert.equal(await remindTool.run(JSON.stringify(DEFAULT_REMINDER_INPUT), { id: callId }), JSON.stringify({ error: scenario.message }));

      const crossMember = await runEffect({ DB: f.d1 }, runRemindMe({ memberId: OTHER, requestId: REQUEST, channelId: OTHER_CHANNEL, now: LATER, callId }, DEFAULT_REMINDER_INPUT));
      assert.deepEqual(crossMember, {
        kind: "refused",
        decision: { outcome: "refused", reason: "limit_reached", status: 409, message: REMIND_ME_FULL_MESSAGE },
      });

      assert.deepEqual(readFullReminderRows(f.database), before);

      const listed = await runEffect({ DB: f.d1 }, runMyReminders({ memberId: OWNER, channelId: CHANNEL }));
      assert.equal(listed.kind, "empty");
      assert.equal(listed.decision.count, 0);

      for (let index = 0; index < OPEN_LIMIT; index += 1) {
        f.database.prepare(
          "INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)",
        ).run(`open-${String(index).padStart(2, "0")}`, OWNER, OTHER_REQUEST, `open-${index}`, CHANNEL, OTHER_REQUEST, "keep", TWO_HOURS_AFTER_NOW, "UTC", NOW);
      }

      const beforeAtLimit = readFullReminderRows(f.database);
      const replayAtLimit = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, now: LATER, callId }, DEFAULT_REMINDER_INPUT));
      assert.deepEqual(replayAtLimit, {
        kind: "refused",
        decision: { outcome: "refused", reason: scenario.reason, status: 409, message: scenario.message },
      });
      assert.deepEqual(readFullReminderRows(f.database), beforeAtLimit);
    });
  }

  await t.test("unexpected stored status stays unknown_commit", async st => {
    const f = makeFixture();
    st.after(() => f.database.close());

    const wrapCorrupt = (base: D1Database): D1Database => {
      const wrap = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
        bind: (...values) => wrap(query, stmt.bind(...values)),
        first: async <T extends object>() => {
          const row = await stmt.first<T>();

          if (row !== null && query.includes("WHERE request_id = ? AND call_id = ?")) {
            return { ...row, status: "unexpected" };
          }

          return row;
        },
        all: <T extends object>() => stmt.all<T>(),
        run: () => stmt.run(),
      });

      return { prepare: query => wrap(query, base.prepare(query)) };
    };

    const outcome = await runEffect({ DB: wrapCorrupt(f.d1) }, runRemindMe({ ...OWNER_REQUEST, callId: "replay-bogus" }, DEFAULT_REMINDER_INPUT));
    assert.equal(outcome.kind, "unknown_commit");
    assert.equal(outcome.decision.message, REMIND_ME_UNKNOWN_COMMIT_MESSAGE);
    assert.equal(readReminderRows(f.database).length, 1);
  });
});

test("faults separate pre-dispatch unavailable evidence, post-dispatch unknown commit, unreadable lists, and LeaseLost", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());
  const secretError = new Error(`D1_ERROR: internal ${SECRET_MARKER}`);
  const leaseError = new LeaseLost("run lost lease");

  const isZone = (query: string) => query.includes("SELECT m.timezone");
  const isInsert = (query: string) => query.includes("INSERT INTO member_reminders");
  const isSavedSelect = (query: string) => query.includes("WHERE request_id = ? AND call_id = ?");
  const isOpenSelect = (query: string) => query.includes("WHERE member_id = ?1 AND status = 'open'");
  const isCancelUpdate = (query: string) => query.includes("UPDATE member_reminders SET status = 'cancelled'");

  const zoneFail = await runEffect({ DB: wrapDb(f.d1, { onFirst: query => { if (isZone(query)) throw secretError; } }) }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "z-fail" }, { when: "in 1 hour", text: "x" }));

  assert.ok(zoneFail.kind === "unavailable_evidence" && zoneFail.decision.reason === "zone");
  assert.equal(zoneFail.decision.message, REMIND_ME_ZONE_UNAVAILABLE_MESSAGE);
  assertReminderCause(zoneFail.cause, "reminder.readTiming", secretError);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM member_reminders").get()?.["n"], 0);

  const zonePrepFail = await runEffect({ DB: wrapDb(f.d1, { onPrepare: query => { if (isZone(query)) throw secretError; } }) }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "z-prep" }, { when: "in 1 hour", text: "x" }));

  assert.ok(zonePrepFail.kind === "unavailable_evidence" && zonePrepFail.decision.reason === "zone");
  assertReminderCause(zonePrepFail.cause, "reminder.readTiming", secretError);

  const insertPrepDb = wrapDb(f.d1, { onPrepare: query => { if (isInsert(query)) throw secretError; } });
  const insertPrep = await runEffect({ DB: insertPrepDb }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "p-fail" }, { when: "in 1 hour", text: "x" }));
  assert.ok(insertPrep.kind === "unavailable_evidence" && insertPrep.decision.reason === "prepare");
  assert.equal(insertPrep.decision.message, REMIND_ME_UNAVAILABLE_MESSAGE);
  assertReminderCause(insertPrep.cause, "reminder.insert", secretError);

  const insertBind = await runEffect({ DB: wrapDb(f.d1, { onBind: query => { if (isInsert(query)) throw secretError; } }) }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "b-fail" }, { when: "in 1 hour", text: "x" }));

  assert.ok(insertBind.kind === "unavailable_evidence" && insertBind.decision.reason === "prepare");
  assertReminderCause(insertBind.cause, "reminder.insert", secretError);

  const [prepRemindTool] = await boundTools(insertPrepDb, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }));
  assert.ok(prepRemindTool !== undefined);
  await assert.rejects(
    prepRemindTool.run(JSON.stringify({ when: "in 1 hour", text: "x" }), { id: "p-fail-2" }),
    err => err instanceof RemindMeEvidenceUnavailable && err.reason === "prepare" && err.message === REMIND_ME_UNAVAILABLE_MESSAGE && !err.message.includes(SECRET_MARKER),
  );

  const [typedRemindTool] = reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW });
  assert.ok(typedRemindTool !== undefined);
  const typed = await runExit({ DB: insertPrepDb }, typedRemindTool.run(JSON.stringify({ when: "in 1 hour", text: "x" }), { id: "p-fail-typed" }));
  assert.ok(Exit.isFailure(typed));
  assert.equal(Cause.hasDies(typed.cause), false, "a typed failure, not a defect");
  assert.ok(Cause.squash(typed.cause) instanceof RemindMeEvidenceUnavailable);

  const selectAfterDb = wrapDb(f.d1, { onFirst: query => { if (isSavedSelect(query)) throw secretError; } });
  const selectAfter = await runEffect({ DB: selectAfterDb }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "s-after" }, { when: "in 1 hour", text: "committed-2" }));
  assert.ok(selectAfter.kind === "unknown_commit" && selectAfter.decision.message === REMIND_ME_UNKNOWN_COMMIT_MESSAGE);
  assertReminderCause(selectAfter.cause, "reminder.readByCall", secretError);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM member_reminders WHERE call_id = 's-after'").get()?.["n"], 1);

  const readFailDb = wrapDb(f.d1, { onAll: query => { if (isOpenSelect(query)) throw secretError; } });
  const readFail = await runEffect({ DB: readFailDb }, runMyReminders({ memberId: OWNER, channelId: CHANNEL }));
  assert.ok(readFail.kind === "unavailable_evidence" && readFail.decision.reason === "read");
  assert.equal(readFail.decision.message, MY_REMINDERS_UNAVAILABLE_MESSAGE);
  assertReminderCause(readFail.cause, "reminder.listOpen", secretError);

  const [, readFailTool] = await boundTools(readFailDb, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }));
  assert.ok(readFailTool !== undefined);
  await assert.rejects(
    readFailTool.run("{}"),
    err => err instanceof MyRemindersEvidenceUnavailable && err.message === MY_REMINDERS_UNAVAILABLE_MESSAGE && !err.message.includes(SECRET_MARKER),
  );

  const cancelPrepDb = wrapDb(f.d1, { onPrepare: query => { if (isCancelUpdate(query)) throw secretError; } });
  const cancelPrep = await runEffect({ DB: cancelPrepDb }, runCancelReminder({ memberId: OWNER, now: NOW }, { reminderId: "rem-1" }));
  assert.ok(cancelPrep.kind === "unavailable_evidence" && cancelPrep.decision.reason === "prepare");
  assert.equal(cancelPrep.decision.message, CANCEL_REMINDER_UNAVAILABLE_MESSAGE);

  const [, , cancelPrepTool] = await boundTools(cancelPrepDb, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW }));
  assert.ok(cancelPrepTool !== undefined);
  await assert.rejects(
    cancelPrepTool.run(JSON.stringify({ reminderId: "rem-1" })),
    err => err instanceof CancelReminderEvidenceUnavailable && err.message === CANCEL_REMINDER_UNAVAILABLE_MESSAGE && !err.message.includes(SECRET_MARKER),
  );

  const cancelBind = await runEffect({ DB: wrapDb(f.d1, { onBind: query => { if (isCancelUpdate(query)) throw secretError; } }) }, runCancelReminder({ memberId: OWNER, now: NOW }, { reminderId: "rem-1" }));

  assert.ok(cancelBind.kind === "unavailable_evidence" && cancelBind.decision.reason === "prepare");
  assertReminderCause(cancelBind.cause, "reminder.cancel", secretError);

  const cancelRunDb = failOnRun(f.d1, isCancelUpdate, secretError);
  const cancelRun = await runEffect({ DB: cancelRunDb }, runCancelReminder({ memberId: OWNER, now: NOW }, { reminderId: "rem-1" }));
  assert.ok(cancelRun.kind === "unknown_commit" && cancelRun.decision.message === CANCEL_REMINDER_UNKNOWN_COMMIT_MESSAGE);
  assertReminderCause(cancelRun.cause, "reminder.cancel", secretError);

  await assert.rejects(runEffect({ DB: wrapDb(f.d1, { onFirst: query => { if (isZone(query)) throw leaseError; } }) }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "l1" }, { when: "in 1 hour", text: "x" })), err => err === leaseError);
  await assert.rejects(runEffect({ DB: failOnRun(f.d1, isInsert, leaseError) }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "l2" }, { when: "in 1 hour", text: "x" })), err => err === leaseError);
  await assert.rejects(runEffect({ DB: wrapDb(f.d1, { onFirst: query => { if (isSavedSelect(query)) throw leaseError; } }) }, runRemindMe({ memberId: OWNER, requestId: REQUEST, channelId: CHANNEL, now: NOW, callId: "l3" }, { when: "in 1 hour", text: "x" })), err => err === leaseError);
  await assert.rejects(runEffect({ DB: wrapDb(f.d1, { onAll: query => { if (isOpenSelect(query)) throw leaseError; } }) }, runMyReminders({ memberId: OWNER, channelId: CHANNEL })), err => err === leaseError);
  await assert.rejects(runEffect({ DB: wrapDb(f.d1, { onPrepare: query => { if (isCancelUpdate(query)) throw leaseError; } }) }, runCancelReminder({ memberId: OWNER, now: NOW }, { reminderId: "rem-1" })), err => err === leaseError);
  await assert.rejects(runEffect({ DB: failOnRun(f.d1, isCancelUpdate, leaseError) }, runCancelReminder({ memberId: OWNER, now: NOW }, { reminderId: "rem-1" })), err => err === leaseError);

  const stack = quietStack(41);
  t.after(() => stack.close());
  const http = await openHttpRun(stack, fixtureId("member.m08"));

  assert.equal((await http.post("write", "remind_me", "hl-1", JSON.stringify({ when: "in 1 hour", text: "x" }), {
    db: failOnRun(stack.env.DB, isInsert, leaseError),
  })).status, 409);

  assert.equal((await http.post("read", "my_reminders", "hl-2", "{}", {
    db: wrapDb(stack.env.DB, { onAll: query => { if (isOpenSelect(query)) throw leaseError; } }),
  })).status, 409);

  assert.equal((await http.post("write", "cancel_reminder", "hl-3", JSON.stringify({ reminderId: "r1" }), {
    db: failOnRun(stack.env.DB, isCancelUpdate, leaseError),
  })).status, 409);

  const apiZoneFault = await http.post("write", "remind_me", "hf-zone", JSON.stringify({ when: "in 1 hour", text: "x" }), {
    db: wrapDb(stack.env.DB, { onFirst: query => { if (isZone(query)) throw secretError; } }),
  });

  assert.equal(apiZoneFault.status, 200);
  assert.equal(apiZoneFault.body.isError, true);
  assert.equal(apiZoneFault.body.text.includes(SECRET_MARKER), false);
  assert.equal(apiZoneFault.body.text, JSON.stringify({ error: REMIND_ME_ZONE_UNAVAILABLE_MESSAGE }));

  const apiReadFault = await http.post("read", "my_reminders", "hf-read", "{}", {
    db: wrapDb(stack.env.DB, { onAll: query => { if (isOpenSelect(query)) throw secretError; } }),
  });

  assert.equal(apiReadFault.status, 200);
  assert.equal(apiReadFault.body.isError, true);
  assert.equal(apiReadFault.body.text.includes(SECRET_MARKER), false);
  assert.equal(apiReadFault.body.text, JSON.stringify({ error: MY_REMINDERS_UNAVAILABLE_MESSAGE }));
  assert.equal(stack.database.prepare("SELECT COUNT(*) AS n FROM agent_run_words WHERE request_id = ? AND call_id IN ('private:hf-read', 'member:hf-read', 'officer:hf-read')").get(http.runId)?.["n"], 0);

  const apiCancelPrepFault = await http.post("write", "cancel_reminder", "hf-cprep", JSON.stringify({ reminderId: "r1" }), {
    db: wrapDb(stack.env.DB, { onPrepare: query => { if (isCancelUpdate(query)) throw secretError; } }),
  });

  assert.equal(apiCancelPrepFault.status, 200);
  assert.equal(apiCancelPrepFault.body.isError, true);
  assert.equal(apiCancelPrepFault.body.text.includes(SECRET_MARKER), false);
  assert.equal(apiCancelPrepFault.body.text, JSON.stringify({ error: CANCEL_REMINDER_UNAVAILABLE_MESSAGE }));

  const apiCancelRunFault = await http.post("write", "cancel_reminder", "hf-crun", JSON.stringify({ reminderId: "r1" }), {
    db: failOnRun(stack.env.DB, isCancelUpdate, secretError),
  });

  assert.equal(apiCancelRunFault.status, 200);
  assert.equal(apiCancelRunFault.body.isError, true);
  assert.equal(apiCancelRunFault.body.text, unconfirmedWrite.text);
  assert.equal(apiCancelRunFault.body.text.includes(SECRET_MARKER), false);
});

test("delivery posts the reminder without calling a chat handler", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());
  const dueAt = "2026-11-09T19:00:00.000Z";
  await runEffect(f.d1, saveReminder({ memberId: OWNER, requestId: REQUEST, callId: "due-1", channelId: CHANNEL, body: "ping", dueAt, zone: "UTC", zoneSource: "given", now: NOW }));

  const remindSpy = mock.method(remindMe, "handler");
  const mySpy = mock.method(myReminders, "handler");
  const cancelSpy = mock.method(cancelReminder, "handler");
  t.after(() => {
    remindSpy.mock.restore();
    mySpy.mock.restore();
    cancelSpy.mock.restore();
  });

  const posted: string[] = [];

  await runEffect(f.d1, runReminders(DELIVERY_ENV, withDiscordGlobalLimit(makeDiscordTransport(() => Response.json({ id: "600000000000000001" }), posted), createDiscordGlobalLimit()), dueAt));
  assert.equal(posted.length, 1);
  assert.equal(remindSpy.mock.callCount(), 0);
  assert.equal(mySpy.mock.callCount(), 0);
  assert.equal(cancelSpy.mock.callCount(), 0);
});

test("reminder contracts keep lazy getters, exact parameter JSON, code point bounds, strict fields, custom invalid messages, and ignored my_reminders input", async () => {
  const unusedRemind = Context.make(RequestTime, { now: NOW }).pipe(
    Context.add(RemindMeAccess, { timing: unexpected, save: unexpected }),
  );

  const unusedCancel = Context.make(RequestTime, { now: NOW }).pipe(
    Context.add(CancelReminderAccess, { cancel: unexpected }),
  );

  const inheritedRemind: Schema.Json = Object.assign(Object.create({ extra: 1 }), { when: "in 1 hour", text: "hi" });
  const inheritedRemindFields: Schema.Json = Object.assign(Object.create({ when: "in 1 hour", text: "hi" }), {});
  const protoRemind: Schema.Json = JSON.parse('{"when":"in 1 hour","text":"hi","__proto__":{"admin":true}}');
  const ctorRemind: Schema.Json = JSON.parse('{"when":"in 1 hour","text":"hi","constructor":{}}');
  const prototypeRemind: Schema.Json = JSON.parse('{"when":"in 1 hour","text":"hi","prototype":{}}');

  for (const bad of [
    { when: "😀".repeat(61), text: "hi" },
    { when: "in 1 hour", text: "😀".repeat(2_001) },
    { when: "in 1 hour", text: "hi", timeZone: "😀".repeat(65) },
    { when: "in 1 hour", text: "hi", timeZone: null },
    inheritedRemind,
    inheritedRemindFields,
    protoRemind,
    ctorRemind,
    prototypeRemind,
  ] satisfies readonly Schema.Json[]) {
    const failed = await run(remindMe, bad, unusedRemind);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
    assert.equal(failed.failure.message, REMIND_ME_INVALID_MESSAGE);
    assert.equal(failed.failure.cause, undefined);
  }

  const maxWhen = await run(remindMe, { when: "😀".repeat(60), text: "hi" }, Context.make(RequestTime, { now: NOW }).pipe(
    Context.add(RemindMeAccess, { timing: () => Effect.succeed({ memberZone: null }), save: unexpected }),
  ));

  assert.ok(Result.isFailure(maxWhen) && !(maxWhen.failure instanceof InvalidInput) && maxWhen.failure.outcome === "refused" && maxWhen.failure.reason === "invalid_when");

  const maxText = await run(remindMe, { when: "in 1 hour", text: "😀".repeat(2_000) }, unusedRemind);

  assert.ok(Result.isFailure(maxText) && !(maxText.failure instanceof InvalidInput) && maxText.failure.outcome === "refused" && maxText.failure.reason === "text_too_long");

  const emptyText = await run(remindMe, { when: "in 1 hour", text: "" }, unusedRemind);

  assert.ok(Result.isFailure(emptyText) && !(emptyText.failure instanceof InvalidInput) && emptyText.failure.outcome === "refused" && emptyText.failure.reason === "empty_text");

  const maxZone = await run(remindMe, { when: "in 1 hour", text: "hi", timeZone: "😀".repeat(64) }, Context.make(RequestTime, { now: NOW }).pipe(
    Context.add(RemindMeAccess, { timing: () => Effect.succeed({ memberZone: null }), save: unexpected }),
  ));

  assert.ok(Result.isFailure(maxZone) && !(maxZone.failure instanceof InvalidInput) && maxZone.failure.outcome === "refused" && maxZone.failure.reason === "invalid_time_zone");

  const plainRemind: Schema.Json = Object.assign(Object.create(null), { when: " in 1 hour ", text: "hi", timeZone: " UTC " });

  assert.deepEqual(Schema.decodeUnknownSync(RemindMeInput, strictFields)(plainRemind), { when: " in 1 hour ", text: "hi", timeZone: " UTC " });

  const inheritedCancel: Schema.Json = Object.assign(Object.create({ extra: 1 }), { reminderId: "rem-1" });
  const inheritedCancelFields: Schema.Json = Object.assign(Object.create({ reminderId: "rem-1" }), {});
  const protoCancel: Schema.Json = JSON.parse('{"reminderId":"rem-1","__proto__":{"admin":true}}');
  const ctorCancel: Schema.Json = JSON.parse('{"reminderId":"rem-1","constructor":{}}');
  const prototypeCancel: Schema.Json = JSON.parse('{"reminderId":"rem-1","prototype":{}}');

  for (const bad of [
    { reminderId: "😀".repeat(41) },
    { reminderId: null },
    inheritedCancel,
    inheritedCancelFields,
    protoCancel,
    ctorCancel,
    prototypeCancel,
  ] satisfies readonly Schema.Json[]) {
    const failed = await run(cancelReminder, bad, unusedCancel);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
    assert.equal(failed.failure.message, CANCEL_REMINDER_INVALID_MESSAGE);
    assert.equal(failed.failure.cause, undefined);
  }

  const maxReminderId = "😀".repeat(40);
  const seenIds: string[] = [];
  const plainCancel: Schema.Json = Object.assign(Object.create(null), { reminderId: ` ${"r".repeat(38)} ` });

  for (const input of [{ reminderId: maxReminderId }, plainCancel] satisfies readonly Schema.Json[]) {
    const res = await run(cancelReminder, input, Context.make(RequestTime, { now: NOW }).pipe(
      Context.add(CancelReminderAccess, {
        cancel: id => {
          seenIds.push(id);

          return Effect.succeed(true);
        },
      }),
    ));

    assert.ok(Result.isSuccess(res));
  }

  assert.deepEqual(seenIds, [maxReminderId, ` ${"r".repeat(38)} `]);
  assert.deepEqual(Schema.decodeUnknownSync(CancelReminderInput, strictFields)(plainCancel), { reminderId: ` ${"r".repeat(38)} ` });

  const decodeMy = Schema.decodeUnknownSync(IgnoredArguments);

  for (const ignored of [
    undefined,
    null,
    {},
    { extra: 1 },
    "not-json",
    42,
    true,
    [1, 2],
    new Date(),
    Number.NaN,
    Symbol("ignored"),
    JSON.parse('{"__proto__":{"admin":true}}'),
    Object.assign(Object.create({ extra: 1 }), { a: 1 }),
  ]) {
    assert.equal(decodeMy(ignored), undefined);
  }

  const emptyRead = Context.make(MyRemindersAccess, { read: () => Effect.succeed([]) });

  for (const ignored of [null, {}, { extra: 1 }, "bad", 7, true, [], protoCancel, inheritedCancel] satisfies readonly Schema.Json[]) {
    const listed = await run(myReminders, ignored, emptyRead);

    assert.ok(Result.isSuccess(listed) && listed.success.outcome === "empty");
  }
});

test("a cancel retry after a lost reply confirms the same call and refuses a separate call or another member", async t => {
  const f = makeFixture();
  const { stored } = await seedSavedReminder(f, "seed-cancel");
  const args = JSON.stringify({ reminderId: stored.id });
  const lostError = new Error("D1_ERROR: lost reply");

  const [, , lostTool] = await boundTools(commitThenThrow(f.d1, lostError, "SET status = 'cancelled'"), reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: CANCELLED_AT }));
  assert.ok(lostTool !== undefined);
  await assert.rejects(lostTool.run(args, { id: "cancel-lost" }), lostError);
  const cancelledRow = readReminderRows(f.database);
  assert.deepEqual(cancelledRow, [{ ...stored, status: "cancelled", finished_at: CANCELLED_AT }]);

  const [, , retryTool] = await boundTools(f.d1, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: LATER }));
  assert.ok(retryTool !== undefined);
  assert.equal(await retryTool.run(args, { id: "cancel-lost" }), JSON.stringify({ outcome: "cancelled", message: CANCEL_REMINDER_CANCELLED_MESSAGE }), "the same call gets its committed answer");
  assert.equal(await retryTool.run(args, { id: "cancel-again" }), JSON.stringify({ error: CANCEL_REMINDER_NOT_FOUND_MESSAGE }), "a separate call is still refused");

  const [, , otherSameRequest] = await boundTools(f.d1, reminderTools({ requester: OTHER, requestId: REQUEST, channelId: CHANNEL, now: LATER }));
  assert.ok(otherSameRequest !== undefined);
  assert.equal(await otherSameRequest.run(args, { id: "cancel-lost" }), JSON.stringify({ error: CANCEL_REMINDER_NOT_FOUND_MESSAGE }), "another member with the same call ID is refused");

  const [, , otherRequest] = await boundTools(f.d1, reminderTools({ requester: OWNER, requestId: OTHER_REQUEST, channelId: CHANNEL, now: LATER }));
  assert.ok(otherRequest !== undefined);
  assert.equal(await otherRequest.run(args, { id: "cancel-lost" }), JSON.stringify({ error: CANCEL_REMINDER_NOT_FOUND_MESSAGE }), "the same call ID in another request is refused");
  assert.deepEqual(readReminderRows(f.database), cancelledRow, "retries change no stored row");

  const stack = quietStack(41);
  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const http = await openHttpRun(stack, member, { dm: true });
  const saved = await http.post("write", "remind_me", "http-seed", JSON.stringify({ when: "in 2 hours", text: "bring flasks" }));
  const reminderId = Schema.decodeUnknownSync(Schema.Struct({ reminder: Schema.Struct({ reminderId: Schema.String }) }))(JSON.parse(saved.body.text)).reminder.reminderId;
  const httpArgs = JSON.stringify({ reminderId });

  const httpLost = await http.post("write", "cancel_reminder", "http-cancel", httpArgs, { db: commitThenThrow(stack.env.DB, lostError, "SET status = 'cancelled'") });
  assert.equal(httpLost.body.text, unconfirmedWrite.text);
  assert.equal(stack.database.prepare("SELECT status FROM member_reminders WHERE id = ?").get(reminderId)?.status, "cancelled");

  const httpRetry = await http.post("write", "cancel_reminder", "http-cancel", httpArgs, { now: LATER_HTTP });
  assert.deepEqual({ isError: httpRetry.body.isError, text: httpRetry.body.text }, { isError: false, text: JSON.stringify({ outcome: "cancelled", message: CANCEL_REMINDER_CANCELLED_MESSAGE }) });

  const httpAgain = await http.post("write", "cancel_reminder", "http-cancel-2", httpArgs, { now: LATER_HTTP });
  assert.deepEqual({ isError: httpAgain.body.isError, text: httpAgain.body.text }, { isError: false, text: JSON.stringify({ error: CANCEL_REMINDER_NOT_FOUND_MESSAGE }) }, "a separate HTTP call is refused");
});

test("a cancel from an older Worker stays closed: a later retry is refused and changes nothing", async () => {
  const f = makeFixture();
  const { stored } = await seedSavedReminder(f, "seed-older");

  f.database.prepare("UPDATE member_reminders SET status = 'cancelled', finished_at = ? WHERE id = ? AND member_id = ? AND status = 'open'").run(CANCELLED_AT, stored.id, OWNER);
  const before = readFullReminderRows(f.database);
  const [, , retryTool] = await boundTools(f.d1, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: LATER }));
  assert.ok(retryTool !== undefined);

  assert.equal(await retryTool.run(JSON.stringify({ reminderId: stored.id }), { id: "older-call" }), JSON.stringify({ error: CANCEL_REMINDER_NOT_FOUND_MESSAGE }));
  assert.deepEqual(readFullReminderRows(f.database), before);
});

test("one cancel call cancels one reminder: the same call ID on another reminder is refused", async () => {
  const f = makeFixture();
  const first = await seedSavedReminder(f, "seed-first");
  const second = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, callId: "seed-second" }, { when: "in 3 hours", text: "repair gear" }));
  assert.equal(second.kind, "applied");
  const [, , cancelTool] = await boundTools(f.d1, reminderTools({ requester: OWNER, requestId: REQUEST, channelId: CHANNEL, now: CANCELLED_AT }));
  assert.ok(cancelTool !== undefined);

  assert.equal(await cancelTool.run(JSON.stringify({ reminderId: first.stored.id }), { id: "one-call" }), JSON.stringify({ outcome: "cancelled", message: CANCEL_REMINDER_CANCELLED_MESSAGE }));
  const before = readFullReminderRows(f.database);
  assert.equal(await cancelTool.run(JSON.stringify({ reminderId: second.decision.reminder.reminderId }), { id: "one-call" }), JSON.stringify({ error: CANCEL_REMINDER_NOT_FOUND_MESSAGE }));
  assert.deepEqual(readFullReminderRows(f.database), before, "the second reminder stays open");
});

test("a failed confirmation read after the cancel update reports an unknown commit", async () => {
  const f = makeFixture();
  const { stored } = await seedSavedReminder(f, "seed-confirm");
  f.database.prepare("UPDATE member_reminders SET status = 'cancelled', finished_at = ?, cancel_request_id = ?, cancel_call_id = ? WHERE id = ?").run(CANCELLED_AT, REQUEST, "confirm-call", stored.id);
  const readError = new Error("D1_ERROR: read failed");
  const db = wrapDb(f.d1, { onFirst: query => { if (query.includes("cancel_call_id = ?")) throw readError; } });

  const outcome = await runEffect({ DB: db }, runCancelReminder({ memberId: OWNER, now: LATER, call: { requestId: REQUEST, callId: "confirm-call" } }, { reminderId: stored.id }));
  assert.equal(outcome.kind, "unknown_commit");
  assertReminderCause(outcome.kind === "unknown_commit" ? outcome.cause : undefined, "reminder.confirmCancelledByCall", readError);
});

test("a store defect in reminder actions is caught by catchCause and preserved on the outcome cause", async () => {
  const defect = new Error("synthetic reminder store defect");

  const store = ReminderStore.of({
    insert: unexpected,
    readByCall: unexpected,
    listOpen: () => Effect.die(defect),
    cancel: unexpected,
    confirmCancelledByCall: unexpected,
    readDeliveryRef: unexpected,
    setDeliveryRef: unexpected,
    finish: unexpected,
    failWithAttempts: unexpected,
    retryLater: unexpected,
    readStatus: unexpected,
    setAttempts: unexpected,
    listDueIds: unexpected,
    claim: unexpected,
    readDue: unexpected,
    readTiming: unexpected,
  });

  const outcome = await runPure(
    runMyReminders({ memberId: OWNER, channelId: CHANNEL }).pipe(
      Effect.provideService(ReminderStore, store),
    ),
  );

  assert.equal(outcome.kind, "unavailable_evidence");
  assert.equal(outcome.decision.reason, "read");
  assert.ok(outcome.cause !== undefined);
  assert.equal(Cause.hasDies(outcome.cause), true);
  assert.equal(Cause.squash(outcome.cause), defect);
});

test("rejoin and rank restoration do not reopen departure-cancelled reminders, while new requests and manual cancellation keep working", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Owner', 'Main', 'warrior', 'arms', 'melee', 1)").run(OWNER);

  const saved = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, callId: "before-leave" }, DEFAULT_REMINDER_INPUT));
  assert.equal(saved.kind, "applied");
  const departedId = saved.decision.reminder.reminderId;

  const syncEnv = {
    JOBS: { async send() {} },
    DISCORD_BOT_TOKEN: "t",
    DISCORD_GUILD_ID: "200000000000000001",
  };

  const withoutOwner: typeof fetch = async () => Response.json([{ user: { id: OTHER } }, { user: { id: OFFICER } }]);

  await runEffect({ DB: f.d1 }, runMemberSync(syncEnv, LATER, withDiscordGlobalLimit(withoutOwner, createDiscordGlobalLimit())));
  assert.equal(f.database.prepare("SELECT left_at FROM members WHERE id = ?").get(OWNER)?.["left_at"], LATER);
  assert.deepEqual({ ...f.database.prepare("SELECT status, finished_at, cancel_request_id, cancel_call_id FROM member_reminders WHERE id = ?").get(departedId) }, {
    status: "cancelled",
    finished_at: LATER,
    cancel_request_id: null,
    cancel_call_id: null,
  });

  const restored = await runEffect({ DB: f.d1 }, setRank({ member_id: OFFICER }, {
    memberId: OWNER,
    displayName: "Owner",
    rank: "raider",
    now: "2026-11-09T18:45:00.000Z",
  }));

  assert.deepEqual(restored, { duties: [] });
  assert.equal(f.database.prepare("SELECT left_at FROM members WHERE id = ?").get(OWNER)?.["left_at"], null);
  assert.equal(f.database.prepare("SELECT status FROM member_reminders WHERE id = ?").get(departedId)?.["status"], "cancelled");

  const listedAfterRestore = await runEffect({ DB: f.d1 }, runMyReminders({ memberId: OWNER, channelId: CHANNEL }));
  assert.equal(listedAfterRestore.kind, "empty");

  const replayOld = await runEffect({ DB: f.d1 }, runRemindMe({ ...OWNER_REQUEST, now: "2026-11-09T18:50:00.000Z", callId: "before-leave" }, DEFAULT_REMINDER_INPUT));
  assert.ok(replayOld.kind === "refused" && replayOld.decision.reason === "already_cancelled");

  const posted: string[] = [];
  await runEffect({ DB: f.d1 }, runReminders(DELIVERY_ENV, withDiscordGlobalLimit(makeDiscordTransport(() => Response.json({ id: "600000000000000010" }), posted), createDiscordGlobalLimit()), TWO_HOURS_AFTER_NOW));
  assert.deepEqual(posted, []);

  const manualReplayOnSystemCancel = await runEffect({ DB: f.d1 }, runCancelReminder({ memberId: OWNER, now: "2026-11-09T18:51:00.000Z", call: { requestId: REQUEST, callId: "manual-after-leave" } }, { reminderId: departedId }));
  assert.ok(manualReplayOnSystemCancel.kind === "refused" && manualReplayOnSystemCancel.decision.reason === "not_found");

  const fresh = await runEffect({ DB: f.d1 }, runRemindMe({
    memberId: OWNER,
    requestId: "910000000000000099",
    channelId: CHANNEL,
    now: "2026-11-09T18:55:00.000Z",
    callId: "after-restore",
  }, { when: "in 1 hour", text: "fresh reminder" }));

  assert.equal(fresh.kind, "applied");
  const freshId = fresh.decision.reminder.reminderId;

  const cancelledManual = await runEffect({ DB: f.d1 }, runCancelReminder({
    memberId: OWNER,
    now: "2026-11-09T18:56:00.000Z",
    call: { requestId: "910000000000000099", callId: "cancel-fresh" },
  }, { reminderId: freshId }));

  assert.equal(cancelledManual.kind, "applied");

  const cancelReplay = await runEffect({ DB: f.d1 }, runCancelReminder({
    memberId: OWNER,
    now: "2026-11-09T18:57:00.000Z",
    call: { requestId: "910000000000000099", callId: "cancel-fresh" },
  }, { reminderId: freshId }));

  assert.equal(cancelReplay.kind, "applied");
});
