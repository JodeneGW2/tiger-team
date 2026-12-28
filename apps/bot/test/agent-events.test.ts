import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { discordTime, eventCard, eventZoneTime } from "../src/events-card.ts";
import { dungeonOptions, editGuildEvent, eventHeld, decodeEventInput, eventSignupOpen, type EventInput, type GuildEvent } from "../src/events-domain.ts";
import { isMemberRun } from "../src/capabilities/event-management.ts";
import type { EventActor } from "../src/events-access.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { runEventReschedule } from "../src/events-reschedule-action.ts";
import { eventTools } from "../src/agent-events.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { eventSignupOperationId, runEventSignup } from "../src/events-signup-action.ts";
import { chatTool } from "../src/capabilities/chat-tool.ts";
import { defineContract, implement } from "../src/capabilities/contract.ts";
import { MAX_EVENT_SIGNUP_OPERATION_ID } from "../src/capabilities/event-signup.ts";
import {
  CANCEL_RUN_INVALID_MESSAGE, JOIN_RUN_INVALID_MESSAGE, runView,
  type Rules, type Run,
} from "../src/capabilities/events.ts";
import { Refusal } from "../src/capabilities/events-contracts.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, runPure, withTestStores } from "./run-effect.ts";
import { runOptional, effectTools, boundIn } from "./bound-tools.ts";

const guild = "200000000000000001";

const channel = "300000000000000001";

const organizer = "400000000000000001";

const other = "400000000000000002";

const bot = "100000000000000001";

const now = "2026-11-08T18:00:00.000Z";

const permissions = String([10n, 11n, 14n, 16n, 34n, 35n, 38n].reduce((mask, bit) => mask | (1n << bit), 0n));

const env = { DB: openMigratedDatabase().d1, FORM_SECRET: "x".repeat(32), DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: guild };

function run(): GuildEvent {
  return { ...decodeEventInput({ kind: "dungeon", title: "Deadmines", startsAt: "2026-11-09T01:00:00.000Z", endsAt: "2026-11-09T02:00:00.000Z",
    timeZone: "America/Chicago", channelId: channel, status: "published", capacity: 5, options: dungeonOptions, reminderMinutes: [30] }),
  id: "abcdef0123456789", status: "published", creatorId: organizer, createdAt: now, updatedAt: now, version: 3, attendees: [] };
}

function objects(start: GuildEvent) {
  let current = start;
  const unused = async (): Promise<never> => { throw new Error("rescheduling uses only read and edit"); };

  const stub: EventObjectStub = {
    create: unused, signup: unused, transition: unused, wake: unused,
    read: async () => current,
    edit: async (input, version, at) => {
      const result = editGuildEvent(current, input, version, at);

      if ("event" in result) current = result.event;

      return result;
    },
  };

  const namespace: EventNamespace = { getByName: () => stub };

  return { namespace, saved: () => current };
}

const transport: typeof fetch = async input => {
  const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");

  if (path === `/guilds/${guild}/roles`) return Response.json([{ id: guild, permissions }]);

  if (path === `/guilds/${guild}/channels`) return Response.json([{ id: channel, guild_id: guild, name: "lfg", type: 0, permission_overwrites: [] }]);

  if (path === "/users/@me") return Response.json({ id: bot });

  if (path === `/guilds/${guild}/members/${bot}`) return Response.json({ user: { id: bot }, roles: [] });
  throw new Error(`Unexpected path ${path}`);
};

const member = (memberId: string, canManage = false): EventActor => ({ memberId, displayName: "Member", roles: [], canManage, isOwner: false });

test("the organizer moves their run to a new local time and keeps its length", async () => {
  const store = objects(run());
  const fullEnv = { ...env, EVENT_OBJECT: store.namespace };
  const result = await runEffect(fullEnv, runEventReschedule(fullEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: organizer, verifiedMember: member(organizer), eventId: "abcdef0123456789", version: 3, date: "2026-11-08", time: "19:30", source: "chat", now }));

  assert.equal(result.kind, "applied");
  assert.equal(result.decision.outcome, "rescheduled");
  assert.equal(result.event.startsAt, "2026-11-09T01:30:00.000Z");
  assert.equal(result.event.endsAt, "2026-11-09T02:30:00.000Z");
  assert.equal(result.event.version, 4);

  const again = await runEffect(fullEnv, runEventReschedule(fullEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: organizer, verifiedMember: member(organizer), eventId: "abcdef0123456789", version: 3, date: "2026-11-08", time: "19:30", source: "chat", now }));

  assert.equal(again.kind, "applied", "a repeated call after a lost reply is the same success");
  assert.equal(again.decision.outcome, "unchanged");
  assert.equal(again.event.version, 4);
});

test("a named zone reads the clock time, and the run keeps the organizer's zone", async () => {
  const store = objects(run());
  const result = await runEffect(env, runEventReschedule({ ...env, EVENT_OBJECT: store.namespace }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: organizer, verifiedMember: member(organizer), eventId: "abcdef0123456789", version: 3, date: "2026-11-08", time: "20:30", timeZone: "America/Toronto", durationMinutes: 90, source: "chat", now }));

  assert.equal(result.kind, "applied");
  assert.equal(result.event.startsAt, "2026-11-09T01:30:00.000Z");
  assert.equal(result.event.endsAt, "2026-11-09T03:00:00.000Z");
  assert.equal(result.event.timeZone, "America/Chicago");
});

test("another member cannot move the run, an officer can, and a past or stale time is refused", async () => {
  const store = objects(run());
  const fullEnv = { ...env, EVENT_OBJECT: store.namespace };
  const change = { date: "2026-11-08", time: "19:30" };

  const refused = await runEffect(fullEnv, runEventReschedule(fullEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: other, verifiedMember: member(other), eventId: "abcdef0123456789", version: 3, ...change, source: "chat", now }));

  assert.equal(refused.kind, "refused");
  assert.deepEqual({ error: refused.decision.message, status: refused.decision.status }, { error: "Only the run organizer or a current officer can change this run.", status: 403 });
  assert.equal(store.saved().version, 3);

  const past = await runEffect(fullEnv, runEventReschedule(fullEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: organizer, verifiedMember: member(organizer), eventId: "abcdef0123456789", version: 3, date: "2026-11-08", time: "09:00", source: "chat", now }));

  assert.equal(past.kind, "refused");
  assert.equal(past.decision.status, 400);

  const stale = await runEffect(fullEnv, runEventReschedule(fullEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: other, verifiedMember: member(other, true), eventId: "abcdef0123456789", version: 2, ...change, source: "chat", now }));

  assert.equal(stale.kind, "refused");
  assert.equal(stale.decision.status, 409);

  const officer = await runEffect(fullEnv, runEventReschedule(fullEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: other, verifiedMember: member(other, true), eventId: "abcdef0123456789", version: 3, ...change, source: "chat", now }));

  assert.equal(officer.kind, "applied");
  assert.equal(officer.event.creatorId, organizer, "the organizer stays the same");
});

test("Discord cards say that times show in each reader's zone and give the organizer's clock", async () => {
  const card = await eventCard(run(), { FORM_SECRET: "synthetic-dungeon-card-signing-key", PUBLIC_SITE_ORIGIN: "https://tiger.test" });
  const description = card.embeds?.[0]?.description ?? "";

  assert.match(description, /<t:\d+:F> to <t:\d+:t> \(your time zone\)/u);
  assert.match(description, /Organizer time: Sun, Nov 8, 7:00\s?PM CST/u);
});

const officerId = "400000000000000009";

const officerRole = "500000000000000001";

function world(seed: readonly GuildEvent[] = []) {
  const events = new Map<string, GuildEvent>(seed.map(event => [event.id, event]));
  const { database, d1 } = openMigratedDatabase();

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(officerId, now);
  const unused = async (): Promise<never> => { throw new Error("the run tools use only read, create, edit and transition"); };

  const stub = (id: string): EventObjectStub => ({
    signup: unused, wake: unused,
    peekCreate: async () => {
      assert.equal(events.has(id), false, "this fixture only checks new requests after the start");

      return null;
    },
    read: async () => events.get(id) ?? null,
    create: async (_id: string, input: EventInput, creatorId: string, at: string) => {
      const saved = events.get(id);

      if (saved !== undefined) return { event: saved };
      const event: GuildEvent = { ...input, id, creatorId, createdAt: at, updatedAt: at, version: 1, attendees: [] };
      events.set(id, event);

      return { event };
    },
    edit: async (input: Parameters<typeof editGuildEvent>[1], version: number, at: string) => {
      const saved = events.get(id);
      const result = saved === undefined ? { error: "Event not found.", status: 404 as const } : editGuildEvent(saved, input, version, at);

      if ("event" in result) events.set(id, result.event);

      return result;
    },
    transition: async (status: "published" | "cancelled", at: string) => {
      const saved = events.get(id);

      if (saved === undefined) return { error: "Event not found.", status: 404 as const };
      const event: GuildEvent = { ...saved, status, updatedAt: at, version: saved.version + 1 };
      events.set(id, event);

      return { event };
    },
  });

  const namespace: EventNamespace = { getByName: stub };

  return { namespace, events, db: d1, database };
}

const toolTransport: typeof fetch = async input => {
  const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");
  const member = new RegExp(`^/guilds/${guild}/members/(\\d+)$`, "u").exec(path)?.[1];

  if (path === `/guilds/${guild}/roles`) return Response.json([{ id: guild, permissions }, { id: officerRole, permissions: "0" }]);

  if (path === `/guilds/${guild}`) return Response.json({ owner_id: "400000000000000099" });

  if (path === `/guilds/${guild}/channels`) return Response.json([{ id: channel, guild_id: guild, name: "lfg", type: 0, permission_overwrites: [] }]);

  if (path === "/users/@me") return Response.json({ id: bot });

  if (member !== undefined) return Response.json({ user: { id: member }, roles: member === officerId ? [officerRole] : [] });
  throw new Error(`Unexpected path ${path}`);
};

function tools(who: string, state: ReturnType<typeof world>, requestId = "700000000000000001") {
  const env = { DB: state.db, FORM_SECRET: "x".repeat(32), DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: guild, DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: officerRole }), EVENT_OBJECT: state.namespace };
  const listPromise = effectTools(env, eventTools(env, withDiscordGlobalLimit(toolTransport, createDiscordGlobalLimit()), { requester: who, now, requestId }));

  return async (name: string, args: Schema.Json, callId = "call-1") => {
    const found = (await listPromise).find(item => item.definition.function.name === name);

    return Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.optional(Schema.String), error: Schema.optional(Schema.String), where: Schema.optional(Schema.String), run: Schema.optional(Schema.Struct({ eventId: Schema.String, version: Schema.Finite, title: Schema.String, status: Schema.String, startsAt: Schema.String, timeZone: Schema.String, organizer: Schema.String, groupLimit: Schema.NullOr(Schema.Finite), notes: Schema.String, canCancel: Schema.Boolean })) }))(JSON.parse(await (runOptional(found?.run(JSON.stringify(args), { id: callId })) ?? Promise.reject(new Error(`No tool ${name}`)))));
  };
}

test("guild_runs refuses null instead of listing upcoming runs", async () => {
  const call = tools(other, world());

  assert.equal((await call("guild_runs", null)).error, "period is upcoming, past, drafts or scheduled.");
});

test("a member posts a dungeon run in #lfg from chat, and a retried call makes only one run", async () => {
  const state = world();
  const call = tools(other, state);
  const request = { kind: "dungeon", title: "Deadmines", date: "2026-11-10", time: "19:00", notes: "Need a tank" };
  const made = await call("create_run", request);

  assert.equal(made.outcome, "created");
  assert.equal(made.where, "#lfg");
  assert.equal(made.run?.organizer, "you");
  assert.equal(made.run?.startsAt, "2026-11-11T01:00:00.000Z");
  assert.equal(made.run?.timeZone, "America/Chicago");
  assert.equal(made.run?.notes, "Need a tank");

  const retry = await call("create_run", request, "call-2");

  assert.equal(retry.run?.eventId, made.run?.eventId, "the same run is not made twice");
  assert.equal(state.events.size, 1);

  const another = await call("create_run", { ...request, time: "20:00" });

  assert.notEqual(another.run?.eventId, made.run?.eventId, "a run with other details is a new run");
  assert.equal(state.events.size, 2);
});

test("a battleground run takes a group limit and a named zone, and a past start or a dungeon limit is refused", async () => {
  const state = world();
  const call = tools(other, state);
  const bg = await call("create_run", { kind: "battleground", title: "Warsong Gulch", date: "2026-11-10", time: "20:00", timeZone: "America/Toronto", groupLimit: 20 });

  assert.equal(bg.run?.groupLimit, 20);
  assert.equal(bg.run?.startsAt, "2026-11-11T01:00:00.000Z");

  const past = await call("create_run", { kind: "dungeon", title: "Stockades", date: "2026-11-08", time: "09:00" });

  assert.match(past.error ?? "", /Choose a future start time\. Nothing was created\./u);

  const limit = await call("create_run", { kind: "dungeon", title: "Stockades", date: "2026-11-10", time: "19:00", groupLimit: 4 });

  assert.match(limit.error ?? "", /five places/u);
  assert.equal(state.events.size, 1);
});

test("the organizer edits and cancels their run, and another member cannot", async () => {
  const state = world([run()]);
  const mine = tools(organizer, state);
  const theirs = tools(other, state);

  const refused = await theirs("edit_run", { eventId: "abcdef0123456789", version: 3, title: "Hijacked" });

  assert.match(refused.error ?? "", /Only the run organizer or a current officer can change this run\. Nothing was changed\./u);
  assert.equal(state.events.get("abcdef0123456789")?.title, "Deadmines");

  const stale = await mine("edit_run", { eventId: "abcdef0123456789", version: 2, title: "Deadmines speed run" });

  assert.match(stale.error ?? "", /changed after your read/u);

  const edited = await mine("edit_run", { eventId: "abcdef0123456789", version: 3, title: "Deadmines speed run", notes: "Bring food" });

  assert.equal(edited.outcome, "edited");
  assert.equal(edited.run?.title, "Deadmines speed run");
  assert.equal(edited.run?.version, 4);

  const again = await mine("edit_run", { eventId: "abcdef0123456789", version: 3, title: "Deadmines speed run", notes: "Bring food" });

  assert.equal(again.outcome, "edited", "a repeated call after a lost reply is the same success");
  assert.equal(again.run?.version, 4);

  const dungeonLimit = await mine("edit_run", { eventId: "abcdef0123456789", version: 4, groupLimit: 4 });

  assert.match(dungeonLimit.error ?? "", /five places/u);

  const refusedCancel = await theirs("cancel_run", { eventId: "abcdef0123456789", version: 4 });

  assert.match(refusedCancel.error ?? "", /Only the run organizer/u);

  const staleCancel = await mine("cancel_run", { eventId: "abcdef0123456789", version: 3 });

  assert.match(staleCancel.error ?? "", /changed after your read/u);

  const cancelled = await mine("cancel_run", { eventId: "abcdef0123456789", version: 4 });

  assert.equal(cancelled.outcome, "cancelled");
  assert.equal(state.events.get("abcdef0123456789")?.status, "cancelled");

  const repeat = await mine("cancel_run", { eventId: "abcdef0123456789", version: 4 });

  assert.equal(repeat.outcome, "cancelled", "a cancelled run stays cancelled");
  assert.equal(state.events.get("abcdef0123456789")?.version, 5);

  const afterCancel = await mine("edit_run", { eventId: "abcdef0123456789", version: 5, title: "Back again" });

  assert.match(afterCancel.error ?? "", /cancelled/u);
});

test("an officer can edit the run of another member, and a guild event takes custom roles from an officer only", async () => {
  const general: GuildEvent = { ...run(), id: "0123456789abcdef", kind: "general", capacity: null, options: [{ id: "attend", label: "Attend", capacity: null, emoji: null, requiredRoleIds: [], reminders: true }], reminderMinutes: [15], createThread: false };
  const state = world([run(), general]);

  const byOfficer = await tools(officerId, state)("edit_run", { eventId: "abcdef0123456789", version: 3, notes: "Officer note" });

  assert.equal(byOfficer.outcome, "edited");
  assert.equal(byOfficer.run?.organizer, `<@${organizer}>`);

  const roles = await tools(officerId, state)("edit_run", { eventId: "0123456789abcdef", version: 3, roles: [{ label: "attend", capacity: 10 }, { label: "Backup", capacity: null }] });

  assert.equal(roles.outcome, "edited");
  assert.deepEqual(state.events.get("0123456789abcdef")?.options.map(option => [option.id, option.label, option.capacity]), [["attend", "Attend", 10], ["role2", "Backup", null]]);

  const dungeonRoles = await tools(officerId, state)("edit_run", { eventId: "abcdef0123456789", version: 4, roles: [{ label: "Everyone", capacity: null }] });

  assert.match(dungeonRoles.error ?? "", /fixed roles/u);

  const byOrganizer = await tools(organizer, state)("edit_run", { eventId: "0123456789abcdef", version: 4, title: "Mine now" });

  assert.match(byOrganizer.error ?? "", /Only a current officer can change this event\./u);
});

function toolEnv(state: ReturnType<typeof world>) {
  return { DB: state.db, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: guild, DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: officerRole }) };
}

async function raw(who: string, env: Parameters<typeof eventTools>[0] & { readonly DB: ReturnType<typeof world>["db"] }, name: string, args: string, options: { readonly callId?: string; readonly requestId?: string } = {}) {
  const found = (effectTools(env, eventTools(env, withDiscordGlobalLimit(toolTransport, createDiscordGlobalLimit()), { requester: who, now, requestId: options.requestId ?? "700000000000000001" }))).find(item => item.definition.function.name === name);

  return runOptional(found?.run(args, { id: options.callId ?? "call-1" })) ?? Promise.reject(new Error(`No tool ${name}`));
}

const whole = (state: ReturnType<typeof world>) => ({ ...toolEnv(state), FORM_SECRET: "x".repeat(32), EVENT_OBJECT: state.namespace });

const NINE = ["guild_runs", "join_run", "reschedule_run", "edit_run", "cancel_run", "delete_run", "publish_run", "cancel_raid_series", "create_run"];

test("the model catalog keeps its nine names, order and text", async () => {
  const list = (effectTools(world().db, eventTools({ FORM_SECRET: "x".repeat(32), DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: guild }, withDiscordGlobalLimit(toolTransport, createDiscordGlobalLimit()), { requester: other, now, requestId: "r" })));

  assert.deepEqual(list.map(item => item.definition.function.name), NINE);
  const parameters = (name: string) => list.find(item => item.definition.function.name === name)?.definition.function.parameters;
  Schema.decodeUnknownSync(Schema.Struct({ properties: Schema.Struct({
    eventId: Schema.Struct({ pattern: Schema.Literal("^[a-f0-9]{16}$") }),
    postNow: Schema.Struct({ const: Schema.Literal(true) }),
    notes: Schema.Struct({ maxLength: Schema.Literal(2000) }),
  }) }))(parameters("edit_run"));
  Schema.decodeUnknownSync(Schema.Struct({ properties: Schema.Struct({
    title: Schema.Struct({ maxLength: Schema.Literal(120) }),
    timeZone: Schema.Struct({ maxLength: Schema.Literal(64) }),
    signupOptions: Schema.Struct({ items: Schema.Struct({ required: Schema.Tuple([Schema.Literal("label")]) }) }),
    raidRoles: Schema.Struct({ properties: Schema.Struct({ tanks: Schema.Struct({ maximum: Schema.Literal(40) }) }) }),
  }) }))(parameters("create_run"));
  Schema.decodeUnknownSync(Schema.Struct({ properties: Schema.Struct({
    eventId: Schema.Struct({ pattern: Schema.Literal("^[a-f0-9]{16}$") }),
    version: Schema.Struct({ type: Schema.Literal("integer"), exclusiveMinimum: Schema.Literal(0) }),
    raid: Schema.Struct({ type: Schema.Literal("integer"), minimum: Schema.Literal(1), maximum: Schema.Literal(999_999_999) }),
    reason: Schema.Struct({ type: Schema.Literal("string"), minLength: Schema.Literal(1), maxLength: Schema.Literal(200) }),
  }), additionalProperties: Schema.Literal(false) }))(parameters("cancel_run"));
  assert.equal(Object.hasOwn(parameters("cancel_run") ?? {}, "required"), false);
  assert.equal(Object.hasOwn(parameters("cancel_run") ?? {}, "anyOf"), false);
  Schema.decodeUnknownSync(Schema.Struct({ properties: Schema.Struct({
    eventId: Schema.Struct({ pattern: Schema.Literal("^[a-f0-9]{16}$") }),
    option: Schema.Struct({ maxLength: Schema.Literal(60) }),
    withdraw: Schema.Struct({ type: Schema.Literal("boolean") }),
    raid: Schema.Struct({ minimum: Schema.Literal(1), maximum: Schema.Literal(999_999_999) }),
    state: Schema.Struct({ enum: Schema.Tuple([Schema.Literal("in"), Schema.Literal("out")]) }),
    characterId: Schema.Struct({ minimum: Schema.Literal(1), maximum: Schema.Literal(999_999_999_999) }),
  }) }))(parameters("join_run"));
});

const INVALID = {
  guild_runs: '{"error":"period is upcoming, past, drafts or scheduled."}',
  join_run: JSON.stringify({ error: JOIN_RUN_INVALID_MESSAGE }),
  reschedule_run: '{"error":"Give eventId and version from guild_runs, date YYYY-MM-DD and time HH:MM. Nothing was changed."}',
  edit_run: '{"error":"Give eventId and version from guild_runs, and the title, notes, groupLimit, roles, kind, official, optional, raidSize, raidRoles, postDate, postTime or postNow to change. Nothing was changed."}',
  cancel_run: JSON.stringify({ error: CANCEL_RUN_INVALID_MESSAGE }),
  delete_run: '{"error":"Give eventId and version from guild_runs, and confirm true after the member says yes. Nothing was changed."}',
  publish_run: '{"error":"Give eventId and version from guild_runs with period drafts. Nothing was changed."}',
  cancel_raid_series: '{"error":"Give the eventId of one week of the raid from guild_runs. Nothing was changed."}',
  create_run: '{"error":"Give kind (dungeon, battleground or raid), a title, date YYYY-MM-DD and time HH:MM. A raid also needs raidSize (10 to 40). Nothing was created."}',
};

test("arguments that do not fit give the same refusal on every tool, whether they are text, null or an unknown field", async () => {
  const env = whole(world());

  assert.deepEqual(Object.keys(INVALID), NINE);

  for (const [name, refusal] of Object.entries(INVALID)) {
    for (const args of ["not json", "null", "[]", '{"extra":1}']) assert.equal(await raw(other, env, name, args), refusal, `${name} ${args}`);
  }

  assert.equal(await raw(other, env, "guild_runs", "{}"), '{"runs":[],"more":false}', "an empty filter is the upcoming runs");
  assert.equal(await raw(other, env, "join_run", '{"eventId":"abcdef0123456789","option":"tank","withdraw":true}'), INVALID.join_run);
  assert.equal(await raw(other, env, "join_run", '{"eventId":"abcdef0123456789","raid":1,"state":"in"}'), INVALID.join_run);

  for (const bad of [
    "{}",
    '{"raid":7}',
    '{"raid":7,"reason":"   "}',
    `{"raid":7,"reason":"${"x".repeat(201)}"}`,
    '{"raid":7,"version":1,"reason":"x"}',
    '{"eventId":"abcdef0123456789","version":1,"raid":7,"reason":"x"}',
    '{"eventId":"abcdef0123456789","version":1,"reason":""}',
    '{"eventId":"abcdef0123456789","version":1,"reason":"   "}',
    '{"eventId":"abcdef0123456789","version":0}',
    '{"eventId":"abcdef0123456789","version":1,"extra":true}',
  ]) assert.equal(await raw(other, env, "cancel_run", bad), INVALID.cancel_run, bad);
});

test("a stage without the event objects or the form secret changes nothing and says so on every tool", async () => {
  const ref = '"eventId":"abcdef0123456789"';

  const valid = {
    guild_runs: "{}", join_run: `{${ref}}`, reschedule_run: `{${ref},"version":3,"date":"2026-11-09","time":"19:00"}`, edit_run: `{${ref},"version":3,"title":"x"}`, cancel_run: `{${ref},"version":3}`,
    delete_run: `{${ref},"version":3}`, publish_run: `{${ref},"version":3}`, cancel_raid_series: `{${ref}}`, create_run: '{"kind":"dungeon","title":"Deadmines","date":"2026-11-10","time":"19:00"}',
  };

  const state = world();
  const stages = [{ ...toolEnv(state), FORM_SECRET: "x".repeat(32) }, { ...toolEnv(state), EVENT_OBJECT: state.namespace }, { ...toolEnv(state), FORM_SECRET: "", EVENT_OBJECT: state.namespace }];

  for (const env of stages) {
    for (const [name, args] of Object.entries(valid)) {
      const suffix = Match.value(name).pipe(
        Match.when("guild_runs", () => ""),
        Match.when("create_run", () => " Nothing was created."),
        Match.orElse(() => " Nothing was changed."),
      );

      assert.equal(await raw(other, env, name, args), `{"error":"Events are not available here.${suffix}"}`, name);
    }
  }
});

test("the reply bytes of a post, a repeat, an edit, a refusal, a cancellation and an unconfirmed deletion are fixed", async () => {
  const state = world([run()]);
  const env = whole(state);
  const request = '{"kind":"dungeon","title":"Stockades","date":"2026-11-10","time":"19:00","notes":"Need a tank"}';
  const posted = '{"outcome":"created","where":"#lfg","run":{"eventId":"ffce67dc19ace952","version":1,"kind":"dungeon","title":"Stockades","status":"published","startsAt":"2026-11-11T01:00:00.000Z","endsAt":"2026-11-11T03:00:00.000Z","timeZone":"America/Chicago","organizerTime":"Tue, Nov 10, 7:00 PM CST","discordStart":"<t:1794358800:F>","discordEnd":"<t:1794366000:t>","organizer":"you","canReschedule":true,"canCancel":true,"canDelete":false,"canPublish":false,"signupsOpen":true,"held":false,"postsAt":null,"yourSignup":null,"repeatsWeekly":false,"official":null,"optional":null,"groupLimit":5,"roles":[{"label":"Tank","capacity":1},{"label":"Healer","capacity":1},{"label":"DPS","capacity":3}],"notes":"Need a tank","confirmed":0,"waiting":0}}';
  const edited = '{"outcome":"edited","run":{"eventId":"abcdef0123456789","version":4,"kind":"dungeon","title":"Deadmines fast","status":"published","startsAt":"2026-11-09T01:00:00.000Z","endsAt":"2026-11-09T02:00:00.000Z","timeZone":"America/Chicago","organizerTime":"Sun, Nov 8, 7:00 PM CST","discordStart":"<t:1794186000:F>","discordEnd":"<t:1794189600:t>","organizer":"you","canReschedule":true,"canCancel":true,"canDelete":false,"canPublish":false,"signupsOpen":true,"held":false,"postsAt":null,"yourSignup":null,"repeatsWeekly":false,"official":null,"optional":null,"groupLimit":5,"roles":[{"label":"Tank","capacity":1},{"label":"Healer","capacity":1},{"label":"DPS","capacity":3}],"notes":"","confirmed":0,"waiting":0}}';

  assert.equal(await raw(other, env, "create_run", request), posted);
  assert.equal(await raw(other, env, "create_run", request, { callId: "call-9" }), posted, "the call id does not change the run: the request does");
  assert.equal(state.events.size, 2);
  assert.equal(await raw(organizer, env, "edit_run", '{"eventId":"abcdef0123456789","version":3,"title":"Deadmines fast"}'), edited);
  assert.equal(await raw(organizer, env, "edit_run", '{"eventId":"abcdef0123456789","version":4}'), '{"error":"Say what to change: the title, notes, group limit, roles, kind, raid size, raid role places or post time. Nothing was changed."}');
  assert.equal(await raw(other, env, "cancel_run", '{"eventId":"abcdef0123456789","version":4}'), '{"error":"Only the run organizer or a current officer can change this run. Nothing was changed."}');
  assert.equal(await raw(organizer, env, "edit_run", '{"eventId":"abcdef0123456789","version":2,"title":"Stale"}'), '{"error":"The run changed after your read. Read guild_runs again and check before one more try. Nothing was changed."}');
  assert.equal(JSON.parse(await raw(organizer, env, "cancel_run", '{"eventId":"abcdef0123456789","version":4}')).outcome, "cancelled");
  assert.equal(await raw(organizer, env, "delete_run", '{"eventId":"abcdef0123456789","version":5}'), '{"error":"Ask the member to confirm the deletion first: it cannot be undone. Then call again with confirm true. Nothing was changed."}');
  assert.equal(await raw(organizer, env, "reschedule_run", '{"eventId":"abcdef0123456789","version":5,"date":"2026-11-08","time":"09:00"}'), '{"error":"This run is cancelled. Post a new one instead. Nothing was changed."}');
});

test("a fault of the event objects rejects the tool with its own error and is no refusal", async () => {
  const broken: EventNamespace = { getByName: () => { throw new Error("The event object is down"); } };
  const env = { ...toolEnv(world()), FORM_SECRET: "x".repeat(32), EVENT_OBJECT: broken };
  const ref = '"eventId":"abcdef0123456789"';

  const args = {
    edit_run: `{${ref},"version":1,"title":"x"}`, cancel_run: `{${ref},"version":1}`, delete_run: `{${ref},"version":1,"confirm":true}`,
    publish_run: `{${ref},"version":1}`, cancel_raid_series: `{${ref}}`, create_run: '{"kind":"dungeon","title":"x","date":"2026-11-10","time":"19:00"}',
  };

  for (const [name, text] of Object.entries(args)) await assert.rejects(raw(other, env, name, text), /The event object is down/u, name);

  assert.equal(await raw(other, env, "join_run", `{${ref}}`), '{"error":"The event could not be read. Try again. Nothing was changed."}');
  assert.equal(await raw(other, env, "reschedule_run", `{${ref},"version":1,"date":"2026-11-10","time":"19:00"}`), '{"error":"The event could not be read. Try again. Nothing was changed."}');
});

const actorOf = (memberId: string, canManage = false): EventActor => ({ memberId, displayName: "Member", roles: [], canManage, isOwner: false });

const rules: Rules = { discordTime, zoneTime: eventZoneTime, memberRun: isMemberRun };

const known = (event: GuildEvent): Run => ({ event, held: eventHeld(event), signupOpen: eventSignupOpen(event, now) });

const ref = { eventId: "abcdef0123456789", version: 3 };

test("the run view gives each caller the actions that they may take", () => {
  const view = (event: GuildEvent, who: EventActor) => runView(rules, known(event), who, now);
  const mine = { ...run(), startsAt: "2026-11-09T01:00:00.000Z", endsAt: "2026-11-09T02:00:00.000Z" };
  const raid: GuildEvent = { ...mine, kind: "raid", unofficial: false };
  const group: GuildEvent = { ...mine, kind: "raid", unofficial: true };
  const gone: GuildEvent = { ...mine, status: "cancelled" };
  const meeting: GuildEvent = { ...mine, kind: "general", status: "cancelled" };
  const draft: GuildEvent = { ...mine, kind: "general", status: "draft" };

  const can = (event: GuildEvent, who: EventActor) => {
    const shown = view(event, who);

    return [shown.canReschedule, shown.canCancel, shown.canDelete, shown.canPublish];
  };

  assert.deepEqual(can(mine, actorOf(organizer)), [true, true, false, false]);
  assert.deepEqual(can(mine, actorOf(other)), [false, false, false, false]);
  assert.deepEqual(can(mine, actorOf(other, true)), [true, true, false, false]);
  assert.deepEqual(can(raid, actorOf(organizer)), [false, false, false, false], "an official raid needs an officer");
  assert.deepEqual(can(group, actorOf(organizer)), [true, true, false, false], "a member raid group belongs to its organizer");
  assert.deepEqual(can(gone, actorOf(organizer)), [false, false, true, false]);
  assert.deepEqual(can(meeting, actorOf(other, true)), [false, false, false, false], "a guild event is never deleted");
  assert.deepEqual(can(draft, actorOf(other, true)), [true, true, false, true]);
  assert.deepEqual(can({ ...mine, startsAt: "2026-11-08T17:00:00.000Z" }, actorOf(organizer)).slice(0, 2), [false, true], "a run that started can still be cancelled until it ends");
  assert.equal(view({ ...mine, organizerName: null }, actorOf(other)).organizer, "unknown");
  assert.equal(view(mine, actorOf(other)).organizer, `<@${organizer}>`);
  assert.deepEqual([view(raid, actorOf(other)).official, view(group, actorOf(other)).official, view(mine, actorOf(other)).official], [true, false, null]);
});

test("chatTool builds isolated per-invocation services with the tool call id", async () => {
  class CallTag extends Context.Service<CallTag, { readonly id: string | undefined }>()("test/CallTag") {}

  let releaseFirst: (() => void) | undefined;

  const firstGate = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });

  const echoCallContract = defineContract({
    name: "echo_call",
    description: "echo call id",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    input: Schema.Struct({}),
    output: Schema.Struct({ id: Schema.NullOr(Schema.String) }),
    failure: Refusal,
    annotations: { readOnly: true },
    chat: { arguments: "optional", invalid: "Bad." },
  });

  const capability = implement(echoCallContract, () => Effect.gen(function*() {
    const { id } = yield* CallTag;

    if (id === "call-a") yield* Effect.promise(() => firstGate);

    return { id: id ?? null };
  }));

  const tool = chatTool(capability, call => Context.make(CallTag, { id: call?.id }));
  const first = runPure(tool.run("{}", { id: "call-a" }));
  const second = runPure(tool.run("{}", { id: "call-b" }));
  const omitted = runPure(tool.run("{}"));

  assert.equal(await second, '{"id":"call-b"}');
  assert.equal(await omitted, '{"id":null}');
  releaseFirst?.();
  assert.equal(await first, '{"id":"call-a"}');
});

test("eventSignupOperationId stays stable, bounded, and unambiguous for long or special ids", async () => {
  const short = await eventSignupOperationId("join_run", "req-1", "call-1");
  const repeat = await eventSignupOperationId("join_run", "req-1", "call-1");
  const otherCall = await eventSignupOperationId("join_run", "req-1", "call-2");
  const otherScope = await eventSignupOperationId("other_scope", "req-1", "call-1");

  assert.equal(short, repeat);
  assert.notEqual(short, otherCall);
  assert.notEqual(short, otherScope);
  assert.ok(short.length <= MAX_EVENT_SIGNUP_OPERATION_ID);

  const prefix = "x".repeat(260);
  const longA = await eventSignupOperationId("join_run", prefix, `${prefix}a`);
  const longARetry = await eventSignupOperationId("join_run", prefix, `${prefix}a`);
  const longB = await eventSignupOperationId("join_run", prefix, `${prefix}b`);

  assert.equal(longA, longARetry);
  assert.notEqual(longA, longB);
  assert.ok(longA.length <= MAX_EVENT_SIGNUP_OPERATION_ID);
  assert.match(longA, /^h:[a-f0-9]{64}$/u);

  const colonA = await eventSignupOperationId("join_run", "a", "b:c");
  const colonB = await eventSignupOperationId("join_run", "a:b", "c");
  const spaced = await eventSignupOperationId("join_run", "req 1", "call\n1");
  const empty = await eventSignupOperationId("join_run", "", "");

  assert.notEqual(colonA, colonB);

  for (const key of [short, longA, colonA, colonB, spaced, empty]) {
    assert.ok(key.length >= 1 && key.length <= MAX_EVENT_SIGNUP_OPERATION_ID, key);
    assert.match(key, /^[^\s\p{Cc}]+$/u, key);
  }
});

test("runEventSignup separates unavailable evidence from unknown commit, rejects LeaseLost, and refuses control characters", async () => {
  const state = world([run()]);
  const baseEnv = whole(state);
  const signupError = new Error("owner timeout");
  const readError = new Error("read timeout");
  const leaseError = new LeaseLost("run closed");

  const makeEnv = (overrides: Partial<EventObjectStub>): Parameters<typeof runEventSignup>[0] => ({
    ...baseEnv,
    EVENT_OBJECT: {
      getByName: id => ({
        ...state.namespace.getByName(id),
        ...overrides,
      }),
    },
  });

  const missingBinding = await runEffect(baseEnv, runEventSignup({ ...baseEnv, FORM_SECRET: "" }, withDiscordGlobalLimit(toolTransport, createDiscordGlobalLimit()), {
    memberId: other, eventId: ref.eventId, choice: { kind: "withdraw" }, operationId: "op-1", source: "chat", now,
  }));

  assert.equal(missingBinding.kind, "unavailable_evidence");

  const readFailed = await runEffect(baseEnv, runEventSignup(makeEnv({ read: async () => { throw readError; } }), withDiscordGlobalLimit(toolTransport, createDiscordGlobalLimit()), {
    memberId: other, eventId: ref.eventId, choice: { kind: "signup", option: "Tank" }, operationId: "op-2", source: "chat", now,
  }));

  assert.equal(readFailed.kind, "unavailable_evidence");
  assert.equal(readFailed.cause, readError);

  const membershipOutage: typeof fetch = async () => new Response("unavailable", { status: 503 });

  const membershipFailed = await runEffect(baseEnv, runEventSignup(baseEnv, withDiscordGlobalLimit(membershipOutage, createDiscordGlobalLimit()), {
    memberId: other, eventId: ref.eventId, choice: { kind: "signup", option: "Tank" }, operationId: "op-3", source: "chat", now,
  }));

  assert.equal(membershipFailed.kind, "unavailable_evidence");
  assert.equal(membershipFailed.decision.message, "Guild membership could not be checked. Try again.");

  const rankError = new Error("rank read timeout");
  const raidState = world([{ ...run(), kind: "raid" }]);

  const rankDb: D1Database = {
    ...raidState.db,
    prepare: sql => {
      if (sql.includes("FROM members")) throw rankError;

      return raidState.db.prepare(sql);
    },
  };

  const logged: unknown[] = [];
  const capture = Logger.layer([Logger.make(entry => { logged.push(entry.message); })]);

  const rankFailed = await runEffect(rankDb, runEventSignup(whole(raidState), withDiscordGlobalLimit(toolTransport, createDiscordGlobalLimit()), {
    memberId: other, eventId: ref.eventId, choice: { kind: "signup", option: "Tank" }, operationId: "op-rank", source: "chat", now,
    verified: { actor: member(other), stub: raidState.namespace.getByName(ref.eventId), event: { ...run(), kind: "raid" } },
  }).pipe(Effect.provide(capture)));

  assert.equal(rankFailed.kind, "unavailable_evidence");
  assert.deepEqual(rankFailed.decision, { outcome: "unavailable_evidence", eventId: ref.eventId, source: "chat", message: "Guild membership could not be checked. Try again." });
  assert.equal("cause" in rankFailed, false);
  assert.deepEqual(logged, [["event_signup_rank_read_failed", "event-access.readActiveMemberRank"]]);

  const rankLeaseDb: D1Database = {
    ...raidState.db,
    prepare: sql => {
      if (sql.includes("FROM members")) throw leaseError;

      return raidState.db.prepare(sql);
    },
  };

  await assert.rejects(
    runEffect(rankLeaseDb, runEventSignup(whole(raidState), withDiscordGlobalLimit(toolTransport, createDiscordGlobalLimit()), {
      memberId: other, eventId: ref.eventId, choice: { kind: "signup", option: "Tank" }, operationId: "op-rank-lease", source: "chat", now,
      verified: { actor: member(other), stub: raidState.namespace.getByName(ref.eventId), event: { ...run(), kind: "raid" } },
    })),
    error => error === leaseError,
  );

  const commitUnknown = await runEffect(baseEnv, runEventSignup(makeEnv({ signup: async () => { throw signupError; } }), withDiscordGlobalLimit(toolTransport, createDiscordGlobalLimit()), {
    memberId: other, eventId: ref.eventId, choice: { kind: "signup", option: "Tank" }, operationId: "op-4", source: "chat", now,
  }));

  assert.equal(commitUnknown.kind, "unknown_commit");
  assert.equal(commitUnknown.cause, signupError);
  assert.equal(commitUnknown.decision.operation.id, "chat:op-4");

  const nonErrorRejection = { code: "E_OWNER_RAW" };

  const nonErrorTool = raw(other, { ...baseEnv, EVENT_OBJECT: { getByName: id => ({ ...state.namespace.getByName(id), signup: () => Promise.reject(nonErrorRejection) }) } }, "join_run", `{"eventId":"${ref.eventId}","option":"Tank"}`, { callId: "call-raw" });

  await assert.rejects(nonErrorTool, error => error instanceof Error && error.cause === nonErrorRejection);

  await assert.rejects(
    runEffect(baseEnv, runEventSignup(makeEnv({ read: async () => { throw leaseError; } }), withDiscordGlobalLimit(toolTransport, createDiscordGlobalLimit()), {
      memberId: other, eventId: ref.eventId, choice: { kind: "withdraw" }, operationId: "op-5", source: "chat", now,
    })),
    error => error === leaseError,
  );

  await assert.rejects(
    runEffect(baseEnv, runEventSignup(makeEnv({ signup: async () => { throw leaseError; } }), withDiscordGlobalLimit(toolTransport, createDiscordGlobalLimit()), {
      memberId: other, eventId: ref.eventId, choice: { kind: "withdraw" }, operationId: "op-6", source: "chat", now,
    })),
    error => error === leaseError,
  );

  const invalidControl = await raw(other, baseEnv, "join_run", `{"eventId":"${ref.eventId}","option":"tank\\nhealer"}`, { callId: "call-ctrl" });

  assert.equal(invalidControl, INVALID.join_run);

  const unknownViaTool = raw(other, { ...baseEnv, EVENT_OBJECT: { getByName: id => ({ ...state.namespace.getByName(id), signup: async () => { throw signupError; } }) } }, "join_run", `{"eventId":"${ref.eventId}","option":"Tank"}`, { callId: "call-unk" });

  await assert.rejects(unknownViaTool, error => error === signupError);

  const legacyState = world();
  legacyState.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Member', 'raider', '[]', ?)").run(other, now);
  legacyState.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alder', 'Stone', 'warrior', 'protection', 'tank', 1)").run(other);
  legacyState.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (1, '2026-11-15T19:00:00.000Z', '2026-11-15T22:00:00.000Z', 'Karazhan', 'Karazhan', 10, 0, 'planned')").run();
  const legacyReply = JSON.parse(await raw(other, toolEnv(legacyState), "join_run", '{"raid":1,"state":"in"}', { callId: "call-legacy" }));

  assert.equal(legacyReply.outcome, "signed");

  legacyState.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, event_id) VALUES (2, '2026-11-16T19:00:00.000Z', '2026-11-16T22:00:00.000Z', 'Karazhan', 'Linked', 10, 0, 'planned', 'abcdef0123456789')").run();
  assert.equal(await raw(other, toolEnv(legacyState), "cancel_run", '{"raid":1,"reason":"out"}'), '{"error":"Only current officers and the GM can do this. Nothing was changed."}');
  assert.equal(await raw(officerId, toolEnv(legacyState), "cancel_run", '{"raid":2,"reason":"out"}'), '{"error":"Events are not available yet. Nothing was changed."}');
  assert.equal(await raw(officerId, { ...toolEnv(legacyState), EVENT_OBJECT: legacyState.namespace }, "cancel_run", '{"eventId":"abcdef0123456789","version":1,"reason":"out"}'), '{"error":"Events are not available here. Nothing was changed."}');
  const legacyCancelled = JSON.parse(await raw(officerId, toolEnv(legacyState), "cancel_run", '{"raid":1,"reason":"  tank out  "}'));

  assert.equal(legacyCancelled.outcome, "cancelled");
  assert.equal(legacyCancelled.noticeQueued, false);
  assert.equal(legacyState.database.prepare("SELECT cancel_reason FROM raids WHERE id = 1").get()?.["cancel_reason"], "tank out");
});

test("an event tool call needs an open entry and is refused after the entry closed", async () => {
  const stage = world();
  const env = { FORM_SECRET: "x".repeat(32), DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: guild, EVENT_OBJECT: stage.namespace };
  const tools = eventTools(env, withDiscordGlobalLimit(toolTransport, createDiscordGlobalLimit()), { requester: officerId, now, requestId: "req-closed", channelId: channel });
  const list = tools[0];
  assert.ok(list !== undefined);
  let closed: Parameters<Parameters<typeof withTestStores>[1]>[0] | undefined;

  await withTestStores(stage.db, async stores => {
    closed = stores;
    await stores(Effect.void);
  });

  assert.ok(closed !== undefined);
  await assert.rejects(boundIn(closed, list).run("{}", { id: "closed" }), /scope is closed/u);
});
