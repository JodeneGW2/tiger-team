import { signCommandId } from "../src/command-context.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { runEventSignup } from "../src/events-signup-action.ts";
import { eventTools } from "../src/agent-events.ts";
import { loadEventActor } from "../src/events-access.ts";
import { eventCard } from "../src/events-card.ts";
import { applicationDigest } from "../src/application-security.ts";
import { decodeEventInput, decodeEventInputOption, decodeEventInputStripped, dungeonOptions, roleOptions, weeklyOccurrence, withDefaultPostTime, type EventChange, type EventInputEncoded, type GuildEvent } from "../src/events-domain.ts";
import { drainPendingSignupObligations } from "../src/events-signup-projection.ts";
import { cancelEventSeries } from "../src/events-series.ts";
import { EventStore } from "../src/events-store.ts";
import { runStoreSignupWithProjection, sqliteEventSql } from "./event-store-fixture.ts";
import { cancelRaidEvent } from "../src/events-runs.ts";
import { editGuildRun, handleEventApi, prepareEventComponent, runEventMaintenance, type EventAppEnv } from "../src/events.ts";
import { resolveCommandRaids } from "../src/domain/raid-commands.ts";
import { moveOptionalRaidCards, syncRaidRecord } from "../src/events-raid-record.ts";
import { run, run as runTestEffect, type WithDb, runPrepared, runPure } from "./run-effect.ts";
import { cancelRaidEverywhere, signupWithdraw } from "../src/raid-commands.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { applyRaidSignup, applyRaidWithdrawal } from "../src/raid-event-signup.ts";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-10-20T18:00:00.000Z";

const GUILD = "200000000000000001";

const BOT = "100000000000000001";

const OFFICER = "400000000000000002";

const MEMBERS = ["400000000000000011", "400000000000000012", "400000000000000013", "400000000000000014"] as const;

const GM = "400000000000000099";

const LFG = "300000000000000001";

const RAID = "300000000000000002";

const OPTIONAL = "300000000000000008";

const OLD_RAID = "300000000000000009";

const OFFICER_ROLE = "600000000000000001";

const SECRET = "synthetic-event-form-secret-over-32-characters";

const permissions = String([10n, 11n, 14n, 16n, 34n, 35n, 38n].reduce((mask, bit) => mask | (1n << bit), 0n));

const eventSchema = Schema.Struct({
  id: Schema.String, kind: Schema.String, channelId: Schema.String, status: Schema.String, capacity: Schema.NullOr(Schema.Finite), version: Schema.Finite, startsAt: Schema.String, endsAt: Schema.String, publishAt: Schema.NullOr(Schema.String),
  seriesId: Schema.optional(Schema.String), optional: Schema.optional(Schema.Boolean), options: Schema.Array(Schema.Struct({ id: Schema.String, capacity: Schema.NullOr(Schema.Finite) })),
  attendees: Schema.Array(Schema.Struct({ memberId: Schema.String, optionId: Schema.String, status: Schema.String })),
});

const errorSchema = Schema.Struct({ error: Schema.String });

type Payload = Schema.Json;

function app(postCards = true, syncSignups = true) {
  const { database, d1 } = openMigratedDatabase();

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Guild Master', 'gm', '[]', ?)").run(GM, NOW);

  for (const [index, member] of MEMBERS.slice(0, 3).entries()) database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(member, `Raider ${index}`, NOW);

  for (const [id, member, name, role, main] of [[1, MEMBERS[0], "Tank", "tank", 1], [2, MEMBERS[1], "Healer", "healer", 1], [3, MEMBERS[1], "Melee", "melee", 0], [4, MEMBERS[2], "Ranged", "ranged", 1]] as const) {
    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'Alt', 'warrior', 'arms', ?, ?)").run(id, member, name, role, main);
  }

  const stores = new Map<string, EventStore>();
  const state = { raidChannels: 1, signupsName: "official-raids", answers: 0 };

  const copied = async (store: EventStore, change: EventChange): Promise<EventChange> => {
    if ("event" in change) {
      if (postCards && change.event.status === "published") store.savePostRef(`event:${change.event.id}:card`, `${change.event.channelId}:900000000000000001`);
      await run(d1, syncRaidRecord(store.read() ?? change.event, NOW, undefined, { decisionSeq: id => store.memberDecisionSeq(id) }));
    }

    return change;
  };

  const env: WithDb<EventAppEnv> = {
    DB: d1, FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test", DISCORD_APPLICATION_ID: BOT,
    DISCORD_CLIENT_SECRET: "synthetic-client-secret", DISCORD_BOT_TOKEN: "synthetic-bot-token", DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
    ASSETS: { async fetch() { return new Response("private event app"); } },
    EVENT_OBJECT: {
      getByName(id) {
        const store = stores.get(id) ?? new EventStore(sqliteEventSql());

        stores.set(id, store);

        return {
          create: async (eventId, input, creatorId, now, seriesId) => {
            const result = store.create(eventId, input, creatorId, now, seriesId);

            if ("event" in result) await d1.prepare("INSERT OR IGNORE INTO event_index (id, channel_id, starts_at, status, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, result.event.channelId, result.event.startsAt, result.event.status, result.event.createdAt).run();

            return copied(store, result);
          },
          read: async () => store.read(), signup: async (...args) => {
            state.answers += 1;

            const result = await runStoreSignupWithProjection(store, d1, ...args);

            if (syncSignups && result.replayed !== true) await copied(store, result);

            return result;
          }, edit: async (...args) => copied(store, store.edit(...args)),
          transition: async (...args) => copied(store, store.transition(...args)), wake: async () => {},
          moveCard: async (channelId, now) => {
            store.moveChannel(channelId, now);
            await d1.prepare("UPDATE event_index SET channel_id = ? WHERE id = ?").bind(channelId, id).run();

            return copied(store, { event: store.read() ?? assert.fail("no event") });
          },
        };
      },
    },
  };

  const transport: typeof fetch = async input => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");
    const member = new RegExp(`^/guilds/${GUILD}/members/(\\d+)$`, "u").exec(path)?.[1];

    if (member !== undefined) return Response.json({ user: { id: member, username: `Member ${member.slice(-2)}` }, roles: member === OFFICER ? [OFFICER_ROLE] : [] });

    if (path === `/guilds/${GUILD}`) return Response.json({ owner_id: "400000000000000099" });

    if (path === `/guilds/${GUILD}/roles`) return Response.json([{ id: GUILD, permissions }, { id: OFFICER_ROLE, permissions }]);

    if (path === `/guilds/${GUILD}/channels`) return Response.json([
      { id: LFG, guild_id: GUILD, type: 0, name: "lfg", permission_overwrites: [] },
      { id: OLD_RAID, guild_id: GUILD, type: 0, name: "raid", permission_overwrites: [] },
      { id: OPTIONAL, guild_id: GUILD, type: 0, name: "optional-raids", permission_overwrites: [] },
      ...Array.from({ length: state.raidChannels }, (_, index) => ({ id: String(BigInt(RAID) + BigInt(index)), guild_id: GUILD, type: 0, name: state.signupsName, permission_overwrites: [] })),
    ]);

    if (path === "/users/@me") return Response.json({ id: BOT });
    throw new Error(`Unexpected event transport path ${path}`);
  };

  let keys = 0;

  async function call(memberId: string, method: string, path: string, body?: Payload, key: string | null = `raid-request-key-${keys++}`, now = NOW, surface: "website" | "activity" = "website"): Promise<Response> {
    const actor = await runTestEffect(env, loadEventActor(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), memberId));

    if (actor instanceof Response) assert.fail("the member check failed");
    const headers = new Headers({ "Content-Type": "application/json" });

    if (key !== null) headers.set("Idempotency-Key", key);
    const request = new Request(`https://tiger.test/events/api/${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) });

    return run(env, handleEventApi(request, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now, { actor, csrfToken: "csrf", surface }));
  }

  const saved = async (response: Response, status = 200) => {
    const body: unknown = await response.json();

    assert.equal(response.status, status, JSON.stringify(body));

    return Schema.decodeUnknownSync(eventSchema)(body);
  };

  const refusal = async (response: Response, status: number) => {
    assert.equal(response.status, status);

    return Schema.decodeUnknownSync(errorSchema)(await response.json()).error;
  };

  const series = () => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ status: Schema.String, next_index: Schema.Finite, until_date: Schema.NullOr(Schema.String) })))(database.prepare("SELECT status, next_index, until_date FROM event_series ORDER BY id").all());
  const occurrences = () => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, starts_at: Schema.String })))(database.prepare("SELECT id, starts_at FROM event_index ORDER BY starts_at").all());

  const signups = (raidId: number) => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ member_id: Schema.String, character_id: Schema.NullOr(Schema.Finite), state: Schema.String, event_place: Schema.NullOr(Schema.String) })))(database.prepare("SELECT member_id, character_id, state, event_place FROM signups WHERE raid_id = ? ORDER BY member_id").all(raidId));

  const raids = () => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.Finite, title: Schema.String, starts_at: Schema.String, size: Schema.Finite, status: Schema.String, event_id: Schema.NullOr(Schema.String), event_moved_at: Schema.NullOr(Schema.String) })))(database.prepare("SELECT id, title, starts_at, size, status, event_id, event_moved_at FROM raids ORDER BY id").all());

  const record = async () => (await run(d1, resolveCommandRaids("1", NOW, "America/Chicago")))[0] ?? assert.fail("no raid record");

  return { env, d1, database, transport, state, stores, record, call, saved, refusal, series, occurrences, signups, raids };
}

const raid = { title: "Karazhan", description: "Bring flasks.", startsAt: "2026-10-29T01:00:00Z", endsAt: "2026-10-29T04:00:00Z", timeZone: "America/Chicago" };

test("a restart completes an optional reminder opt-out and saves its reply without another delivery", async t => {
  const { database, d1, signups } = app();
  const local = new DatabaseSync(":memory:");

  t.after(() => {
    local.close();
    database.close();
  });

  const sql = sqliteEventSql(local);
  const store = new EventStore(sql);

  const input = decodeEventInput({
    ...raid, kind: "raid", optional: true, channelId: OPTIONAL, status: "published", capacity: 10,
    options: roleOptions({ tank: 2, healer: 3, dps: 5 }), reminderMinutes: [30],
  });

  const created = store.create("abcdef1234567890", input, OFFICER, NOW);

  assert.ok("event" in created);
  await run(d1, syncRaidRecord(created.event, NOW));
  const operation = { id: "reminder:out", digest: "a".repeat(64) };

  for (const [member, source] of [[MEMBERS[0], "command"], [MEMBERS[1], "reminder"], [MEMBERS[3], "reminder"]] as const) {
    const result = store.signup(member, "Member", null, NOW, [], undefined, { updateRaidMarkers: true, operation, source });

    assert.ok("event" in result);
    assert.equal(result.withdrawalOutcome, "pending");
  }

  assert.deepEqual(signups(1), []);
  const restarted = new EventStore(sql);

  assert.equal(await run(d1, drainPendingSignupObligations(restarted)), 3);
  assert.deepEqual(signups(1), [{ member_id: MEMBERS[1], character_id: null, state: "out", event_place: null }]);
  const replay = restarted.peekSignupReplay(MEMBERS[1], operation);

  assert.ok(replay && "event" in replay);
  assert.equal(replay.withdrawalOutcome, "released");
  assert.equal(database.prepare("SELECT source FROM raid_withdrawals WHERE raid_id = 1").get()?.["source"], "reminder");
  assert.equal(await run(d1, drainPendingSignupObligations(restarted)), 0);
});

test("a raid has 10, 20 or 40 places, and its role places must add up to the size", () => {
  const input = (capacity: number, places: { tank: number; healer: number; dps: number }) => Option.isSome(decodeEventInputOption({ ...raid, kind: "raid", channelId: RAID, status: "published", capacity, options: roleOptions(places), reminderMinutes: [30] }));

  assert.equal(input(10, { tank: 2, healer: 3, dps: 5 }), true);
  assert.equal(input(20, { tank: 3, healer: 5, dps: 12 }), true);
  assert.equal(input(40, { tank: 5, healer: 10, dps: 25 }), true);
  assert.equal(input(20, { tank: 2, healer: 6, dps: 12 }), true, "an officer can move places between roles");
  assert.equal(input(20, { tank: 3, healer: 5, dps: 11 }), false, "fewer places than the size");
  assert.equal(input(20, { tank: 3, healer: 5, dps: 13 }), false, "more places than the size");
  assert.equal(input(25, { tank: 5, healer: 5, dps: 15 }), false, "an unknown size");
});

test("a weekly occurrence keeps the weekday and local time over both clock changes and keeps its length", () => {
  const first = decodeEventInput({ ...raid, kind: "raid", channelId: RAID, status: "published", capacity: 10, options: roleOptions({ tank: 2, healer: 3, dps: 5 }), reminderMinutes: [30] });
  const week = (index: number) => weeklyOccurrence(first, index);

  assert.deepEqual([week(0).startsAt, week(1).startsAt, week(2).startsAt], ["2026-10-29T01:00:00.000Z", "2026-11-05T02:00:00.000Z", "2026-11-12T02:00:00.000Z"]);
  assert.equal(week(1).endsAt, "2026-11-05T05:00:00.000Z");
  assert.deepEqual([week(19).startsAt, week(20).startsAt], ["2027-03-11T02:00:00.000Z", "2027-03-18T01:00:00.000Z"]);

  const night = weeklyOccurrence({ ...first, startsAt: "2027-03-07T08:30:00Z", endsAt: "2027-03-07T09:00:00Z" }, 1);

  assert.deepEqual([night.startsAt, night.endsAt], ["2027-03-14T08:30:00.000Z", "2027-03-14T09:00:00.000Z"]);
});

test("only an officer creates a raid, the card goes to the one #official-raids channel, and each size has default places", async () => {
  const { call, saved, refusal, state } = app();

  assert.equal(await refusal(await call(MEMBERS[0], "POST", "raids", { ...raid, size: 20 }), 403), "Only a current officer can manage raid events.");
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }), 201);

  assert.equal(created.kind, "raid");
  assert.equal(created.channelId, RAID, "the raid card goes to #official-raids, not #raid or #lfg");
  assert.equal(created.capacity, 20);
  assert.deepEqual(created.options.map(option => [option.id, option.capacity]), [["tank", 2], ["healer", 5], ["dps", 13]]);
  assert.equal(created.seriesId, undefined);

  const custom = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10, roles: { tank: 1, healer: 2, dps: 7 } }), 201);

  assert.deepEqual(custom.options.map(option => option.capacity), [1, 2, 7]);
  assert.equal((await call(OFFICER, "POST", "raids", { ...raid, size: 10, roles: { tank: 1, healer: 2, dps: 8 } })).status, 400);
  assert.equal((await call(OFFICER, "POST", "raids", { ...raid, size: 25 })).status, 400);
  assert.equal((await call(OFFICER, "POST", "dungeons", { ...raid, kind: "raid" })).status, 400, "the dungeon path cannot make a raid");

  state.raidChannels = 0;
  assert.equal(await refusal(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }), 409), "A single #official-raids channel with posting access is required.");
  state.raidChannels = 2;
  assert.equal(await refusal(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }), 409), "A single #official-raids channel with posting access is required.");
});

test("official raid cards go to #official-raids by its id, also after a rename, and never to #raid", async () => {
  const { env, call, saved, refusal, state } = app();

  Object.assign(env, { DISCORD_RAID_SIGNUPS_CHANNEL_ID: RAID });
  state.signupsName = "renamed-signups";
  assert.equal((await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }), 201)).channelId, RAID, "the id finds the channel, whatever its name");

  const site = (channelId: string) => call(OFFICER, "POST", "events", { ...raid, kind: "raid", channelId, status: "published", capacity: 10, options: roleOptions({ tank: 2, healer: 3, dps: 5 }), reminderMinutes: [30], unofficial: false });

  assert.equal(await refusal(await site(OLD_RAID), 409), "A single #official-raids channel with posting access is required.");
  assert.equal(await refusal(await site(LFG), 409), "A single #official-raids channel with posting access is required.");
  assert.equal((await site(RAID)).status, 201, "the raid in #official-raids is accepted");

  Object.assign(env, { DISCORD_RAID_SIGNUPS_CHANNEL_ID: "300000000000000077" });
  state.signupsName = "raid-signups";
  assert.equal(await refusal(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }), 409), "A single #official-raids channel with posting access is required.");
});

test("every member signs up for a raid, a full role has a waiting list, and only an officer edits or cancels", async () => {
  const { call, saved, refusal } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
  const path = `raids/${created.id}`;

  for (const member of MEMBERS.slice(0, 3)) await saved(await call(member, "POST", `${path}/signup`, { optionId: "tank" }));
  const full = await saved(await call(MEMBERS[0], "GET", path));

  assert.deepEqual(full.attendees.map(attendee => attendee.status), ["confirmed", "confirmed", "waiting"], "the third tank waits for one of two places");
  const promoted = await saved(await call(MEMBERS[0], "POST", `${path}/signup`, { optionId: null }));

  assert.deepEqual(promoted.attendees.map(attendee => [attendee.memberId, attendee.status]), [[MEMBERS[1], "confirmed"], [MEMBERS[2], "confirmed"]]);

  const details = { ...raid, title: "Karazhan 20", size: 20, expectedVersion: promoted.version };

  assert.equal(await refusal(await call(MEMBERS[1], "PATCH", path, details), 403), "Only a current officer can manage raid events.");
  assert.equal(await refusal(await call(MEMBERS[1], "POST", `events/${created.id}/cancel`, {}), 403), "Only a current officer can manage raid events.");
  assert.equal((await call(OFFICER, "PATCH", `dungeons/${created.id}`, details)).status, 404, "a raid is not a dungeon run");
  assert.equal((await call(OFFICER, "PATCH", path, { ...details, roles: { tank: 3, healer: 5, dps: 13 } })).status, 400);
  const edited = await saved(await call(OFFICER, "PATCH", path, details));

  assert.equal(edited.capacity, 20);
  assert.deepEqual(edited.options.map(option => option.capacity), [2, 5, 13]);
  assert.equal(edited.attendees.length, 2, "an edit keeps the signups");
  assert.equal((await saved(await call(OFFICER, "POST", `events/${created.id}/cancel`, {}))).status, "cancelled");
});

test("a weekly raid creates each next week from maintenance, once, at the same local time", async () => {
  const { env, call, saved, series, occurrences } = app();
  const weekly = { ...raid, size: 20, repeat: { until: "2026-11-11" } };
  const first = await saved(await call(OFFICER, "POST", "raids", weekly, "weekly-raid-request-key"), 201);

  assert.ok(first.seriesId !== undefined);
  assert.deepEqual(series(), [{ status: "active", next_index: 1, until_date: "2026-11-11" }]);
  const retried = await saved(await call(OFFICER, "POST", "raids", weekly, "weekly-raid-request-key"), 201);

  assert.equal(retried.id, first.id, "a retried request finds the same first raid");
  assert.equal((await call(OFFICER, "POST", "raids", { ...weekly, title: "Other raid" }, "weekly-raid-request-key")).status, 409);
  assert.equal(occurrences().length, 1, "the second week is more than one week ahead");

  await run(env, runEventMaintenance(env, "2026-10-27T18:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(occurrences().length, 1);
  await run(env, runEventMaintenance(env, "2026-10-30T18:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  await run(env, runEventMaintenance(env, "2026-10-30T18:05:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(occurrences().map(row => row.starts_at), ["2026-10-29T01:00:00.000Z", "2026-11-05T02:00:00.000Z"], "the same local time after the clock change, created once");
  const second = await saved(await call(MEMBERS[0], "GET", `raids/${occurrences()[1]?.id}`));

  assert.equal(second.seriesId, first.seriesId);
  assert.equal(second.attendees.length, 0, "each week has its own signup list");
  assert.deepEqual(second.options.map(option => option.capacity), [2, 5, 13]);

  await run(env, runEventMaintenance(env, "2026-11-06T18:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  await run(env, runEventMaintenance(env, "2026-11-13T18:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(occurrences().length, 3);
  assert.deepEqual(series().map(row => row.status), ["ended"]);
  await run(env, runEventMaintenance(env, "2026-11-20T18:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(occurrences().length, 3);
});

test("only an official raid that counts has a fixed 48-hour roster deadline", () => {
  const official = (startsAt: string, endsAt: string, extra: Partial<EventInputEncoded> = {}) => decodeEventInput({ ...raid, startsAt, endsAt, kind: "raid", channelId: RAID, status: "published", capacity: 10, options: roleOptions({ tank: 2, healer: 3, dps: 5 }), reminderMinutes: [30], ...extra });
  const post = (startsAt: string, endsAt: string, extra: Partial<EventInputEncoded> = {}) => withDefaultPostTime(official(startsAt, endsAt, extra)).publishAt;

  assert.equal(post("2026-12-10T02:00:00Z", "2026-12-10T05:00:00Z"), "2026-12-08T02:00:00.000Z", "Wednesday 8:00 pm posts on Monday 8:00 pm");
  assert.equal(post("2026-12-14T02:00:00Z", "2026-12-14T05:00:00Z"), "2026-12-12T02:00:00.000Z", "Sunday 8:00 pm posts on Friday 8:00 pm");
  assert.equal(post("2027-03-16T01:00:00Z", "2027-03-16T04:00:00Z", { timeZone: "UTC" }), "2027-03-14T01:00:00.000Z", "the deadline does not depend on the event zone");
  assert.equal(post("2027-03-16T01:00:00Z", "2027-03-16T04:00:00Z"), "2027-03-14T01:00:00.000Z", "the interval stays 48 hours across the clock change");
  assert.equal(post("2026-12-10T02:00:00Z", "2026-12-10T05:00:00Z", { publishAt: "2026-12-09T15:00:00Z" }), "2026-12-08T02:00:00.000Z", "a custom time cannot override the official deadline");
  assert.equal(post("2026-12-10T02:00:00Z", "2026-12-10T05:00:00Z", { optional: true }), null, "an optional raid posts at once");
  assert.equal(post("2026-12-10T02:00:00Z", "2026-12-10T05:00:00Z", { unofficial: true }), null, "a member raid group posts at once");
  assert.equal(post("2026-12-10T02:00:00Z", "2026-12-10T05:00:00Z", { kind: "general", capacity: null, options: [{ id: "attend", label: "Attend", capacity: null }], unofficial: false }), null, "a guild event keeps its own rule");
});

test("a new official raid waits for its default post time, an optional raid and a member group post at once, and a late retry finds the same raid", async () => {
  const { call, saved } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }, "default-post-time-key-1"), 201);

  assert.equal(created.publishAt, "2026-10-27T01:00:00.000Z", "Monday 26 October, 8:00 pm Central Daylight Time, for a Wednesday raid");
  const retried = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }, "default-post-time-key-1", "2026-10-26T12:00:00.000Z"), 201);

  assert.equal(retried.id, created.id);
  assert.equal(retried.publishAt, created.publishAt, "the post time follows the raid, not the clock of the retry");
  assert.equal((await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20, optional: true }), 201)).publishAt, null);
  assert.equal((await saved(await call(MEMBERS[0], "POST", "raids", { ...raid, size: 10, official: false }), 201)).publishAt, null);
});

test("every week of a weekly raid posts two days before its start, and a week that an older pass made stays as it is", async () => {
  const { env, database, call, saved, series, occurrences } = app();
  const weekly = { ...raid, size: 20, repeat: { until: "2026-11-11" } };
  const first = await saved(await call(OFFICER, "POST", "raids", weekly, "weekly-default-post-key"), 201);

  assert.equal(first.publishAt, "2026-10-27T01:00:00.000Z");
  await run(env, runEventMaintenance(env, "2026-10-30T18:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const week = async (index: number) => saved(await call(OFFICER, "GET", `raids/${occurrences()[index]?.id}`));

  assert.equal((await week(1)).publishAt, "2026-11-03T02:00:00.000Z", "Monday 2 November, 8:00 pm Central Standard Time");

  await run(env, runEventMaintenance(env, "2026-11-10T12:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal((await week(2)).publishAt, "2026-11-10T02:00:00.000Z");

  const row = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String, input_json: Schema.String }))(database.prepare("SELECT id, input_json FROM event_series").get());
  const older = weeklyOccurrence(decodeEventInput(JSON.parse(row.input_json)), 3);
  const id = (await applicationDigest(`event-series:${row.id}:3`)).slice(0, 16);

  assert.equal(older.publishAt, "2026-11-17T02:00:00.000Z");
  const stub = env.EVENT_OBJECT?.getByName(id) ?? assert.fail("no event objects");

  assert.ok("event" in await stub.create(id, { ...older, publishAt: null }, OFFICER, NOW, row.id));
  database.prepare("UPDATE event_series SET until_date = '2026-11-18', next_index = 3, status = 'active' WHERE id = ?").run(row.id);
  await run(env, runEventMaintenance(env, "2026-11-12T12:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(series().map(item => item.next_index), [4], "a stopped pass is finished, and the series goes on");
  assert.equal((await week(3)).publishAt, null, "the week that an older pass made keeps its settings");
});

test("maintenance finishes a stopped weekly raid after a failed owner read or a lost raid update", async () => {
  for (const fault of ["read", "projection"] as const) {
    const { env, d1, database, call, saved, series, raids } = app();
    const first = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10, repeat: { until: null } }), 201);
    const objects = env.EVENT_OBJECT;

    assert.ok(objects && first.seriesId);

    const interrupted = {
      getByName(id: string) {
        const stub = objects.getByName(id);

        if (id !== first.id || fault !== "read") return stub;

        return { ...stub, read: async () => { throw new Error("read failed"); } };
      },
    };

    if (fault === "projection") database.exec("CREATE TRIGGER fail_raid BEFORE UPDATE ON raids WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'projection failed'); END");
    await assert.rejects(runTestEffect(d1, cancelEventSeries(interrupted, first.seriesId, NOW)), new RegExp(fault + " failed", "u"));
    assert.equal(series()[0]?.status, "cancelled");
    assert.equal(raids()[0]?.status, "planned");
    database.exec("DROP TRIGGER IF EXISTS fail_raid");

    await run(env, runEventMaintenance(env, "2026-10-20T18:05:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
    const recovered = await objects.getByName(first.id).read();

    assert.equal(recovered?.status, "cancelled", fault);
    assert.equal(raids()[0]?.status, "cancelled", fault);
    assert.equal(database.prepare("SELECT cancel_due_at FROM event_series").get()?.["cancel_due_at"], null);
    await run(env, runEventMaintenance(env, "2026-10-30T18:05:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
    assert.equal(raids().length, 1);
    assert.equal((await objects.getByName(first.id).read())?.version, recovered.version);
  }
});

test("an officer cancels one week or the whole weekly raid", async () => {
  const { env, call, saved, refusal, series, occurrences } = app();
  const first = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10, repeat: { until: null } }), 201);

  assert.equal((await saved(await call(OFFICER, "POST", `events/${first.id}/cancel`, {}))).status, "cancelled");
  assert.deepEqual(series().map(row => row.status), ["active"], "one cancelled week does not stop the series");
  await run(env, runEventMaintenance(env, "2026-10-30T18:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const [, second] = occurrences();

  assert.ok(second !== undefined, "the next week still appears");
  const later = "2026-10-30T19:00:00.000Z";

  assert.equal(await refusal(await call(MEMBERS[0], "POST", `raids/${second.id}/cancel-series`, {}, undefined, later), 403), "Only a current officer can manage raid events.");
  assert.equal((await saved(await call(OFFICER, "POST", `raids/${second.id}/cancel-series`, {}, undefined, later))).status, "cancelled");
  assert.deepEqual(series().map(row => row.status), ["cancelled"]);
  assert.equal((await saved(await call(OFFICER, "POST", `raids/${second.id}/cancel-series`, {}, undefined, later))).status, "cancelled", "a repeated call is the same success");
  await run(env, runEventMaintenance(env, "2026-11-06T18:00:00.000Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(occurrences().length, 2, "a stopped series posts no new week");

  const single = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);

  assert.equal((await call(OFFICER, "POST", `raids/${single.id}/cancel-series`, {})).status, 400, "a raid that does not repeat has no series");
});

test("the raid card shows the role places, lists every name and names the weekly repeat", async () => {
  const attendees = Array.from({ length: 12 }, (_, index) => ({ memberId: `4000000000000001${String(index).padStart(2, "0")}`, displayName: `Raider ${index + 1}`, optionId: "dps", status: "confirmed" as const, joinedAt: NOW, sequence: index + 1 }));

  const event: GuildEvent = { ...decodeEventInput({ ...raid, kind: "raid", channelId: RAID, status: "published", capacity: 20, options: roleOptions({ tank: 3, healer: 5, dps: 12 }), reminderMinutes: [30] }),
    id: "abcdef0123456789", status: "published", creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: 2, attendees, seriesId: "0123456789abcdef" };

  const card = await eventCard(event, { FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test" });
  const embed = card.embeds?.[0];

  assert.equal(card.content, "@here");
  assert.match(embed?.description ?? "", /Repeats every week\./u);
  assert.deepEqual(embed?.fields?.map(field => field.name), ["🛡 Tank (0/3)", "➕ Healer (0/5)", "⚔ DPS (12/12)"]);
  assert.equal(embed?.fields?.[0]?.value, "3 open places");
  assert.match(embed?.fields?.[2]?.value ?? "", /^`1` Raider 1\n[\s\S]*`12` Raider 12$/u, "a raid shows every name");
  assert.ok((embed?.fields ?? []).every(field => field.value.length <= 1024));
});

test("the bot tools post, change and stop raids for officers only", async () => {
  const { env, transport } = app();

  const tools = eventCalls(env, transport, Schema.decodeUnknownSync(Schema.Struct({ error: Schema.optional(Schema.String), outcome: Schema.optional(Schema.String), where: Schema.optional(Schema.String),
    run: Schema.optional(Schema.Struct({ eventId: Schema.String, version: Schema.Finite, kind: Schema.String, groupLimit: Schema.NullOr(Schema.Finite), repeatsWeekly: Schema.Boolean, canCancel: Schema.Boolean, status: Schema.String, roles: Schema.Array(Schema.Struct({ capacity: Schema.NullOr(Schema.Finite) })) })),
    runs: Schema.optional(Schema.Array(Schema.Struct({ eventId: Schema.String, kind: Schema.String, canCancel: Schema.Boolean }))),
  })));

  const member = tools(MEMBERS[0], "request-member");
  const officer = tools(OFFICER, "request-officer");
  const sizeless = { kind: "raid", title: "Karazhan", date: "2026-10-28", time: "20:00", repeatWeekly: true };
  const draft = { ...sizeless, raidSize: 10 };

  assert.match((await member("create_run", { ...draft, official: true })).error ?? "", /Only a current officer can manage raid events\. Nothing was created\./u);
  assert.match((await member("create_run", draft)).error ?? "", /does not repeat\. Only an official raid/u, "a member raid group has no weekly repeat");
  assert.match((await officer("create_run", sizeless)).error ?? "", /raidSize/u);
  assert.match((await officer("create_run", { ...draft, kind: "dungeon" })).error ?? "", /Only a raid takes raidSize/u);
  const created = await officer("create_run", draft);

  assert.equal(created.outcome, "created");
  assert.equal(created.where, "#official-raids");
  assert.equal(created.run?.repeatsWeekly, true);
  assert.deepEqual(created.run?.roles.map(role => role.capacity), [2, 3, 5]);
  const run = created.run ?? assert.fail("no run");

  assert.equal((await officer("create_run", draft)).run?.eventId, run.eventId, "the same call in one request makes one raid");
  assert.deepEqual((await member("guild_runs", {})).runs?.map(item => [item.kind, item.canCancel]), [["raid", false]], "a member sees the raid and cannot cancel it");

  const target = { eventId: run.eventId, version: run.version };

  assert.match((await member("edit_run", { ...target, title: "Mine" })).error ?? "", /Only a current officer/u);
  assert.match((await member("cancel_run", target)).error ?? "", /Only a current officer/u);
  assert.match((await member("cancel_raid_series", { eventId: run.eventId })).error ?? "", /Only a current officer/u);
  assert.match((await officer("edit_run", { ...target, raidRoles: { tanks: 2, healers: 2, dps: 5 } })).error ?? "", /must add up/u);
  assert.match((await officer("edit_run", { ...target, groupLimit: 12 })).error ?? "", /Change a raid with its size/u);
  const edited = await officer("edit_run", { ...target, raidSize: 20, raidRoles: { tanks: 2, healers: 6, dps: 12 } });

  assert.equal(edited.outcome, "edited");
  assert.equal(edited.run?.groupLimit, 20);
  assert.deepEqual(edited.run?.roles.map(role => role.capacity), [2, 6, 12]);

  const stopped = await officer("cancel_raid_series", { eventId: run.eventId });

  assert.equal(stopped.outcome, "series_cancelled");
  assert.equal(stopped.run?.status, "cancelled");
});

test("a raid event keeps one raid record and its signup rows current for the roster, attendance and loot flows", async () => {
  const { call, saved, d1, database, raids, signups } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10, roles: { tank: 1, healer: 2, dps: 7 } }), 201);
  const [record] = raids();

  assert.deepEqual(record, { id: 1, title: "Karazhan", starts_at: "2026-10-29T01:00:00.000Z", size: 10, status: "planned", event_id: created.id, event_moved_at: NOW });
  assert.deepEqual((await run(d1, resolveCommandRaids(undefined, NOW, "America/Chicago"))).map(item => item.id), [1], "the raid commands find the raid by its record");

  const path = `raids/${created.id}`;

  await call(MEMBERS[0], "POST", `${path}/signup`, { optionId: "tank" });
  await call(MEMBERS[1], "POST", `${path}/signup`, { optionId: "dps" });
  await call(MEMBERS[2], "POST", `${path}/signup`, { optionId: "tank" });
  await call(MEMBERS[3], "POST", `${path}/signup`, { optionId: "healer" });
  assert.deepEqual(signups(1), [
    { member_id: MEMBERS[0], character_id: 1, state: "in", event_place: "tank:confirmed" },
    { member_id: MEMBERS[1], character_id: 3, state: "in", event_place: "dps:confirmed" },
    { member_id: MEMBERS[2], character_id: 4, state: "reserve", event_place: "tank:waiting" },
  ], "the melee alt fits DPS, a member with no tank keeps their main, the waiting list is reserve, and a non-roster member has no row");

  database.prepare("UPDATE signups SET state = 'late' WHERE raid_id = 1 AND member_id = ?").run(MEMBERS[1]);
  await call(MEMBERS[0], "POST", `${path}/signup`, { optionId: null });
  assert.deepEqual(signups(1).map(row => [row.state, row.event_place]), [["out", null], ["late", "dps:confirmed"], ["in", "tank:confirmed"]], "a withdrawal promotes the waiting tank and keeps the late state");

  const edited = await saved(await call(OFFICER, "PATCH", path, { ...raid, title: "Karazhan late", size: 20, expectedVersion: (await saved(await call(OFFICER, "GET", path))).version }));

  assert.deepEqual(raids().map(row => [row.title, row.size]), [["Karazhan late", 20]]);

  const stale: GuildEvent = { ...decodeEventInput({ ...raid, title: "Stale", kind: "raid", channelId: RAID, status: "published", capacity: 20, options: roleOptions({ tank: 3, healer: 5, dps: 12 }), reminderMinutes: [30] }),
    id: created.id, status: "published", creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: edited.version - 1, attendees: [] };

  await run(d1, syncRaidRecord(stale, NOW));
  assert.equal(raids()[0]?.title, "Karazhan late");
  assert.equal(signups(1).filter(row => row.state !== "out").length, 2, "the older copy removes no signup");

  await call(OFFICER, "POST", `events/${created.id}/cancel`, {});
  assert.deepEqual(raids().map(row => row.status), ["cancelled"]);
  assert.equal(raids().length, 1, "every change updates the same record");
});

test("a raid has its record from the start: held while its first card is not posted, then free, and the record follows every change", async () => {
  const { d1, database } = openMigratedDatabase();
  const id = "abcdef0123456789";

  const first: GuildEvent = { ...decodeEventInput({ ...raid, kind: "raid", channelId: RAID, status: "published", capacity: 20, options: roleOptions({ tank: 2, healer: 5, dps: 13 }), reminderMinutes: [], publishAt: "2026-10-20T20:00:00.000Z" }),
    id, status: "published", creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [], cardPosted: false };

  const rows = () => database.prepare("SELECT status, starts_at, event_version, held_until FROM raids WHERE event_id = ?").all(id).map(row => ({ ...row }));

  await run(d1, syncRaidRecord(first, NOW));
  assert.deepEqual(rows(), [{ status: "planned", starts_at: first.startsAt, event_version: 1, held_until: "2026-10-20T20:00:00.000Z" }], "a record exists from the start and is held until its post time");

  await run(d1, syncRaidRecord({ ...first, version: 2 }, "2026-10-21T00:00:00.000Z"));
  assert.equal(rows()[0]?.held_until, "2026-10-20T20:00:00.000Z");

  await run(d1, syncRaidRecord({ ...first, version: 3, publishAt: "2026-10-21T00:00:00.000Z" }, "2026-10-21T00:00:00.000Z"));
  assert.equal(rows()[0]?.held_until, "2026-10-21T00:00:00.000Z");

  await run(d1, syncRaidRecord({ ...first, version: 3, publishAt: "2026-10-21T00:00:00.000Z", cardPosted: true }, NOW));
  assert.equal(rows()[0]?.held_until, null, "the receipt of the first card ends the hold, with no new version");

  const moved = { ...first, version: 4, startsAt: "2026-10-27T01:00:00.000Z", endsAt: "2026-10-27T03:00:00.000Z", cardPosted: true };

  await run(d1, syncRaidRecord(moved, NOW));
  assert.deepEqual(rows(), [{ status: "planned", starts_at: moved.startsAt, event_version: 4, held_until: null }]);
  await run(d1, syncRaidRecord({ ...moved, version: 5, status: "cancelled" }, NOW));
  assert.deepEqual(rows(), [{ status: "cancelled", starts_at: moved.startsAt, event_version: 5, held_until: null }]);
});

test("a raid that the events app creates plays in the loot season that is open when it is created (loot rule 19)", async () => {
  const { d1, database } = openMigratedDatabase();
  const id = "abcdef0123456780";

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('gm', 'gm', 'gm', '[]', '2026-01-01T00:00:00Z')").run();
  database.prepare("INSERT INTO qm_seasons (name, status, seed, started_by, started_at) VALUES ('Season 1', 'open', 'seed', 'gm', '2026-09-01T00:00:00Z')").run();

  const event: GuildEvent = { ...decodeEventInput({ ...raid, kind: "raid", channelId: RAID, status: "published", capacity: 20, options: roleOptions({ tank: 2, healer: 5, dps: 13 }), reminderMinutes: [] }),
    id, status: "published", creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [], cardPosted: true };

  await run(d1, syncRaidRecord(event, NOW));
  assert.deepEqual(database.prepare("SELECT season_id FROM raids WHERE event_id = ?").all(id).map(row => ({ ...row })), [{ season_id: 1 }], "the raid has the open season, so a season change cannot move it while it is live");
});

test("raid commands and the signup tool write through the raid event", async () => {
  const { env, transport, call, saved, record: loadRecord, signups, state } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
  const record = await loadRecord();
  const attendees = async () => (await saved(await call(OFFICER, "GET", `raids/${created.id}`))).attendees.map(attendee => [attendee.memberId, attendee.optionId]);

  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidSignup(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[1], record, { id: 3, role: "melee" }, NOW)), { kind: "outcome", outcome: "signed" });
  assert.deepEqual(await attendees(), [[MEMBERS[1], "dps"]], "the signup is on the event card");
  assert.deepEqual(signups(1).map(row => [row.character_id, row.state]), [[3, "in"]]);
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidSignup(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[1], record, { id: 1, role: "tank" }, NOW)), { kind: "outcome", outcome: "no_character" }, "another member's character is refused");
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidSignup(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[1], record, { id: 3, role: "melee" }, "2026-10-29T01:00:00.000Z")), { kind: "outcome", outcome: "past" }, "signups close at the start");

  const chat = runTools(env, transport)(MEMBERS[0], "request-signup");
  const answer = (args: Payload) => chat("join_run", args);

  assert.equal((await answer({ raid: 1, state: "in" })).outcome, "signed");
  const answers = state.answers;

  assert.equal((await answer({ raid: 1, state: "in" })).outcome, "unchanged");
  assert.equal(state.answers, answers + 1, "the event sees a manual choice even when the character already has a seat");
  assert.deepEqual(await attendees(), [[MEMBERS[1], "dps"], [MEMBERS[0], "tank"]]);
  assert.equal((await answer({ raid: 1, state: "out" })).outcome, "withdrawn");
  assert.deepEqual(await attendees(), [[MEMBERS[1], "dps"]]);

  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[1], record, NOW, "command")), { kind: "outcome", outcome: "withdrawn" });
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[1], record, NOW, "command")), { kind: "outcome", outcome: "no_character" }, "a second withdrawal finds no signup");
  assert.deepEqual(await attendees(), []);
  assert.deepEqual(signups(1).map(row => row.state), ["out", "out"]);

  const memberCancel = await runTestEffect(env, cancelRaidEvent(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), created.id, MEMBERS[0], NOW));

  assert.match("error" in memberCancel ? memberCancel.error : "", /Only a current officer/u, "a member cannot cancel the event card");
  const officerCancel = await runTestEffect(env, cancelRaidEvent(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), created.id, OFFICER, NOW));

  assert.equal("error" in officerCancel, false);
  assert.equal((await saved(await call(OFFICER, "GET", `raids/${created.id}`))).status, "cancelled");
});

test("an eligible member can opt out of an official raid before any signup, and the answer is only theirs to give", async () => {
  const { env, transport, call, saved, record, signups } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
  const attendees = async () => (await saved(await call(OFFICER, "GET", `raids/${created.id}`))).attendees;

  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[2], await record(), NOW, "reminder")), { kind: "outcome", outcome: "withdrawn" }, "no signup and no event place yet");
  assert.deepEqual(signups(1), [{ member_id: MEMBERS[2], character_id: null, state: "out", event_place: null }], "an out row with no character and no place");
  assert.deepEqual(await attendees(), [], "the event card has no new place");
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[2], await record(), NOW, "reminder")), { kind: "outcome", outcome: "no_character" }, "the member is already out");

  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidSignup(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[2], await record(), { id: 4, role: "ranged" }, NOW)), { kind: "outcome", outcome: "signed" });
  assert.deepEqual(signups(1).map(row => [row.state, row.character_id, row.event_place]), [["in", 4, "dps:confirmed"]], "a later signup replaces the out row");

  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[3], await record(), NOW, "reminder")), { kind: "outcome", outcome: "no_character" });
  assert.deepEqual(signups(1).map(row => row.member_id), [MEMBERS[2]]);

  const current = await saved(await call(OFFICER, "GET", `raids/${created.id}`));

  await saved(await call(OFFICER, "PATCH", `raids/${created.id}`, { ...raid, size: 10, optional: true, expectedVersion: current.version }));
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[0], await record(), NOW, "command")), { kind: "outcome", outcome: "no_character" });
  assert.deepEqual(signups(1).map(row => row.member_id), [MEMBERS[2]]);
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[0], await record(), NOW, "reminder")), { kind: "outcome", outcome: "withdrawn" });
  assert.equal(signups(1).find(member => member.member_id === MEMBERS[0])?.state, "out");
});

for (const optionId of ["dps", null]) {
  test(`event sync clears an officer omission on a same-time ${optionId === null ? "withdrawal" : "signup"}`, async () => {
    const { call, saved, database } = app();
    const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
    const path = `raids/${created.id}/signup`;
    const member = MEMBERS[2];

    await call(member, "POST", path, { optionId: "healer" });
    const omitted = database.prepare("UPDATE signups SET state = 'out', roster_omitted_at = updated_at WHERE raid_id = 1 AND member_id = ? AND event_place = 'healer:confirmed' AND updated_at = ?").run(member, NOW);

    assert.equal(omitted.changes, 1);
    await call(member, "POST", path, { optionId });
    const row = database.prepare("SELECT state, event_place, roster_omitted_at FROM signups WHERE raid_id = 1 AND member_id = ?").get(member);

    assert.deepEqual({ ...row }, { state: optionId === null ? "out" : "in", event_place: optionId === null ? null : "dps:confirmed", roster_omitted_at: null });
  });
}

test("a member can decline an event after an officer left them off the roster", async () => {
  const { env, transport, call, saved, record: loadRecord, database } = app();
  await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
  const record = await loadRecord();

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, roster_omitted_at) VALUES (1, ?, 4, 'out', ?, ?)").run(MEMBERS[2], NOW, NOW);
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[2], record, NOW, "command")), { kind: "outcome", outcome: "withdrawn" });
  assert.equal(database.prepare("SELECT roster_omitted_at FROM signups WHERE raid_id = 1 AND member_id = ?").get(MEMBERS[2])?.["roster_omitted_at"], null);
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[2], record, NOW, "command")), { kind: "outcome", outcome: "no_character" });
});

for (const optional of [true, false]) {
  for (const copy of ["absent", "out", "omitted"] as const) {
    test(`a withdrawal of an event place is reported and kept as the member's answer (${optional ? "optional" : "counting"} raid, raid record ${copy})`, async () => {
      const { env, transport, call, saved, record, database, signups } = app();
      const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10, optional }), 201);
      const member = MEMBERS[2];

      await call(member, "POST", `raids/${created.id}/signup`, { optionId: "dps" });

      if (copy === "absent") database.prepare("DELETE FROM signups WHERE raid_id = 1 AND member_id = ?").run(member);
      else database.prepare("UPDATE signups SET state = 'out', roster_omitted_at = CASE WHEN ? = 'omitted' THEN updated_at END WHERE raid_id = 1 AND member_id = ?").run(copy, member);

      assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), member, await record(), NOW, "command")), { kind: "outcome", outcome: "withdrawn" }, "the member left the event");
      assert.deepEqual((await saved(await call(OFFICER, "GET", `raids/${created.id}`))).attendees, []);
      assert.deepEqual(signups(1).filter(row => row.member_id === member).map(row => [row.state, row.event_place]), [["out", null]]);
      assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), member, await record(), NOW, "command")), { kind: "outcome", outcome: "no_character" }, "a repeat changes nothing");
    });
  }
}

for (const optional of [true, false]) {
  test(`the shared join withdraws a signup that only the raid record has, and answers for the member only (${optional ? "optional" : "counting"} raid)`, async () => {
    const { env, transport, call, saved, database, signups } = app();
    const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10, optional }), 201);
    let attempt = 0;

    const leave = (memberId: string, now = NOW) => runTestEffect(env, runEventSignup(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
      memberId, eventId: created.id, now, source: "chat", operationId: `leave-${++attempt}`, choice: { kind: "withdraw" },
    }));

    const released = async (member: string, now?: string) => {
      const result = await leave(member, now);

      assert.equal(result.kind, "applied");

      return result.released;
    };

    const rows = () => signups(1).map(row => [row.member_id, row.state, row.event_place]);
    const insert = database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, ?, ?)");

    insert.run(MEMBERS[0], 1, "in", NOW);
    insert.run(MEMBERS[1], 2, "late", "2026-10-20T18:00:01.000Z");

    assert.equal(await released(MEMBERS[0]), true, "an active signup of the record is withdrawn");
    assert.deepEqual(rows(), [[MEMBERS[0], "out", null], [MEMBERS[1], "late", null]], "a newer answer of another member stays, and so does a reply that is newer than the call");
    assert.equal(await released(MEMBERS[1]), false, "a reply from after the call is not undone");
    assert.equal(await released(MEMBERS[0]), false, "a repeat changes nothing");

    assert.equal(await released(MEMBERS[2]), !optional, "a counting raid saves the opt-out of a member who has not answered, an optional raid has nothing to answer");
    assert.deepEqual(signups(1).filter(row => row.member_id === MEMBERS[2]).map(row => [row.state, row.character_id, row.event_place]), optional ? [] : [["out", null, null]]);
    assert.equal(await released(MEMBERS[3]), false, "a member who is not on the roster has no answer to give");
    assert.equal(signups(1).some(row => row.member_id === MEMBERS[3]), false);
    assert.deepEqual((await saved(await call(OFFICER, "GET", `raids/${created.id}`))).attendees, []);

    database.prepare("UPDATE signups SET state = 'in' WHERE raid_id = 1 AND member_id = ?").run(MEMBERS[0]);
    const closed = await leave(MEMBERS[0], "2026-10-29T01:00:00.000Z");

    assert.equal(closed.kind === "refused" && closed.decision.message, "Signups are closed.");
    assert.deepEqual(signups(1).filter(row => row.member_id === MEMBERS[0]).map(row => row.state), ["in"], "a refused withdrawal changes nothing");
  });
}

test("the signup tool withdraws an event place whatever the raid record says, and a repeat is unchanged", async () => {
  const { env, transport, call, saved, database, signups } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10, optional: true }), 201);
  const chat = runTools(env, transport)(MEMBERS[2], "request-withdraw");
  const out = () => chat("join_run", { raid: 1, state: "out" });

  for (const copy of ["absent", "out"] as const) {
    await call(MEMBERS[2], "POST", `raids/${created.id}/signup`, { optionId: "dps" });

    if (copy === "absent") database.prepare("DELETE FROM signups WHERE raid_id = 1 AND member_id = ?").run(MEMBERS[2]);
    else database.prepare("UPDATE signups SET state = 'out', event_place = NULL WHERE raid_id = 1 AND member_id = ?").run(MEMBERS[2]);

    assert.equal((await out()).outcome, "withdrawn", `the event has the place, the record is ${copy}`);
    assert.deepEqual((await saved(await call(OFFICER, "GET", `raids/${created.id}`))).attendees, []);
    assert.equal((await out()).outcome, "unchanged", "a repeat");
  }

  assert.deepEqual(signups(1).map(row => [row.state, row.event_place]), [["out", null]]);
});

test("an opt-out before any signup follows the time and raid state rules of the event", async () => {
  const { env, transport, call, saved, record, signups } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);

  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[2], await record(), "2026-10-29T01:00:00.000Z", "command")), { kind: "outcome", outcome: "past" }, "signups close at the start");
  assert.deepEqual(signups(1), [], "a refused opt-out saves nothing");

  assert.equal("error" in await runTestEffect(env, cancelRaidEvent(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), created.id, OFFICER, NOW)), false);
  assert.equal((await saved(await call(OFFICER, "GET", `raids/${created.id}`))).status, "cancelled");
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[1], await record(), NOW, "command")), { kind: "outcome", outcome: "cancelled" });
  assert.deepEqual(signups(1), []);
});

test("raid cancellation keeps the version used for the start check", async () => {
  const { env, database, transport, call, saved } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
  const stub = env.EVENT_OBJECT?.getByName(created.id) ?? assert.fail("missing owner");
  let first = true;

  const raced = { ...stub, read: async () => {
    const event = await stub.read() ?? assert.fail("missing event");

    if (first) {
      first = false;
      const moved = await stub.edit({ ...event, status: "published", startsAt: NOW, endsAt: "2026-10-20T20:00:00.000Z", publishAt: null }, event.version, "2026-10-19T18:00:00.000Z");

      assert.ok("event" in moved);
    }

    return event;
  } };

  const result = await runTestEffect(env, cancelRaidEverywhere({ ...env, EVENT_OBJECT: { getByName: () => raced } }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), 1, OFFICER, "Moved", NOW));

  assert.deepEqual(result, { error: "This event changed. Reload it before saving." });
  assert.equal((await stub.read())?.status, "published");
  assert.equal(database.prepare("SELECT status FROM raids WHERE id = 1").get()?.["status"], "planned");
});

test("a raid cancel changes the event first: a refused member changes nothing, and a retry after a split keeps the officer's reason", async () => {
  const { env, database, transport, call, saved } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
  const record = () => Schema.decodeUnknownSync(Schema.Struct({ status: Schema.String, cancel_reason: Schema.NullOr(Schema.String) }))(database.prepare("SELECT status, cancel_reason FROM raids WHERE id = 1").get());
  const eventStatus = async () => (await saved(await call(OFFICER, "GET", `raids/${created.id}`))).status;

  const refused = await runTestEffect(env, cancelRaidEverywhere(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), 1, MEMBERS[0], "No tanks.", NOW));

  assert.match("error" in refused ? refused.error : "", /Only a current officer/u, "a member is refused by the event step");
  assert.deepEqual(record(), { status: "planned", cancel_reason: null }, "the record did not change");
  assert.equal(await eventStatus(), "published");

  assert.equal("error" in await runTestEffect(env, cancelRaidEvent(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), created.id, OFFICER, NOW)), false);
  assert.equal(await eventStatus(), "cancelled");
  assert.deepEqual(await runTestEffect(env, cancelRaidEverywhere(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), 1, OFFICER, "Server maintenance.", NOW)), { outcome: "cancelled" }, "the retry completes the cancel");
  assert.deepEqual(record(), { status: "cancelled", cancel_reason: "Server maintenance." });
  assert.deepEqual(await runTestEffect(env, cancelRaidEverywhere(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), 1, OFFICER, "Again.", NOW)), { outcome: "already_cancelled" }, "a later repeat changes nothing");
  assert.equal(record().cancel_reason, "Server maintenance.");
});

function cardMovers(d1: WithDb<EventAppEnv>["DB"], moved: string[]): NonNullable<EventAppEnv["EVENT_OBJECT"]> {
  const unused = async (): Promise<never> => { throw new Error("the card move uses only moveCard"); };

  return { getByName: name => ({
    create: unused, read: unused, signup: unused, edit: unused, transition: unused, wake: async () => {},
    moveCard: async (channelId: string): Promise<EventChange> => {
      moved.push(`${name}>${channelId}`);
      await d1.prepare("UPDATE event_index SET channel_id = ? WHERE id = ?").bind(channelId, name).run();

      return { event: { ...decodeEventInput({ ...raid, kind: "raid", channelId, status: "published", capacity: 10, options: roleOptions({ tank: 2, healer: 3, dps: 5 }), reminderMinutes: [30] }),
        id: name, creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [] } };
    },
  }) };
}

test("an optional raid card in #official-raids moves to #optional-raids on its own, once", async () => {
  const { env, database, d1 } = app();
  const moved: string[] = [];

  const eventId = (letter: string) => letter.repeat(16);
  const insertEvent = database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at) VALUES (?, ?, ?, ?, ?)");
  const insertRaid = database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, event_id) VALUES (?, ?, 'Karazhan', 'Karazhan', 10, ?, 'planned', ?)");
  const FUTURE = "2026-12-11T02:00:00.000Z";

  for (const [letter, channel, startsAt, optional] of [
    ["a", RAID, FUTURE, 1], ["b", RAID, FUTURE, 0], ["c", RAID, "2026-10-01T02:00:00.000Z", 1], ["d", LFG, FUTURE, 1],
  ] as const) {
    insertEvent.run(eventId(letter), channel, startsAt, "published", NOW);
    insertRaid.run(startsAt, startsAt, optional, eventId(letter));
  }

  const objects = cardMovers(d1, moved);

  const moveEnv = { ...env, EVENT_OBJECT: objects, DISCORD_RAID_SIGNUPS_CHANNEL_ID: RAID };

  await run(moveEnv, runEventMaintenance(moveEnv, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(moved, [], "without #optional-raids nothing moves");
  await run(moveEnv, runEventMaintenance({ ...moveEnv, DISCORD_OPTIONAL_RAIDS_CHANNEL_ID: OPTIONAL }, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(moved, [`${eventId("a")}>${OPTIONAL}`], "only the future optional raid in #official-raids moves");
  await run(moveEnv, runEventMaintenance({ ...moveEnv, DISCORD_OPTIONAL_RAIDS_CHANNEL_ID: OPTIONAL }, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(moved.length, 1, "a second run finds nothing left");
});

test("the optional card move sends the next weeks of an optional official raid series to #optional-raids, and no other series", async () => {
  const { env, database } = app();
  const insert = database.prepare("INSERT INTO event_series (id, creator_id, input_json, status, created_at, updated_at) VALUES (?, 'officer', ?, ?, ?, ?)");

  for (const [id, input, status] of [
    ["a", { kind: "raid", optional: true, channelId: RAID }, "active"], ["b", { kind: "raid", optional: false, channelId: RAID }, "active"],
    ["c", { kind: "raid", optional: true, unofficial: true, channelId: RAID }, "active"], ["d", { kind: "raid", optional: true, channelId: RAID }, "ended"],
    ["e", { kind: "raid", optional: true, channelId: LFG }, "active"],
  ] as const) insert.run(id, JSON.stringify(input), status, NOW, NOW);
  await run(env.DB, moveOptionalRaidCards({ getByName: () => assert.fail("no event moves") }, RAID, OPTIONAL, NOW));
  const channels = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, channel: Schema.String })))(database.prepare("SELECT id, json_extract(input_json, '$.channelId') AS channel FROM event_series ORDER BY id").all());

  assert.deepEqual(channels.map(row => row.channel), [OPTIONAL, RAID, RAID, RAID, LFG]);
});

function eventCalls<A>(env: WithDb<EventAppEnv>, transport: typeof fetch, decode: (input: Payload) => A) {
  return (requester: string, requestId: string) => {
    const list = effectTools(env, eventTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester, now: NOW, requestId }));

    return async (name: string, args: Payload) => {
      const tool = list.find(item => item.definition.function.name === name) ?? assert.fail(`no tool ${name}`);

      return decode(JSON.parse(await runPure(tool.run(JSON.stringify(args)))));
    };
  };
}

function runTools(env: WithDb<EventAppEnv>, transport: typeof fetch) {
  return eventCalls(env, transport, Schema.decodeUnknownSync(Schema.Struct({ error: Schema.optional(Schema.String), outcome: Schema.optional(Schema.String), where: Schema.optional(Schema.String),
    run: Schema.optional(Schema.Struct({ eventId: Schema.String, version: Schema.Finite, kind: Schema.String, official: Schema.NullOr(Schema.Boolean), optional: Schema.optional(Schema.NullOr(Schema.Boolean)), groupLimit: Schema.NullOr(Schema.Finite), status: Schema.String, confirmed: Schema.Finite, waiting: Schema.Finite, roles: Schema.Array(Schema.Struct({ label: Schema.String, capacity: Schema.NullOr(Schema.Finite) })) })),
  })));
}

const places = { tanks: 2, healers: 2, dps: 6 };

const group = { kind: "raid", title: "UBRS", date: "2026-10-28", time: "20:00", raidSize: 10, raidRoles: places };

test("a member posts a raid group of 10 to 40 in #lfg, and it feeds no raid record, schedule or loot", async () => {
  const { env, transport, call, saved, d1, raids } = app();
  const tools = runTools(env, transport);
  const member = tools(MEMBERS[0], "request-member");
  const officer = tools(OFFICER, "request-officer");
  const made = await member("create_run", group);

  assert.deepEqual([made.outcome, made.where, made.run?.kind, made.run?.official, made.run?.groupLimit], ["created", "#lfg", "raid", false, 10]);
  assert.deepEqual(made.run?.roles.map(role => role.capacity), [null, null, null]);
  const run = made.run ?? assert.fail("no run");
  const event = await saved(await call(MEMBERS[1], "GET", `events/${run.eventId}`));

  assert.equal(event.channelId, LFG);
  await saved(await call(MEMBERS[1], "POST", `events/${run.eventId}/signup`, { optionId: "dps" }));
  assert.deepEqual(raids(), [], "no raid record: roster, attendance, prep, loot and the raid schedule never see it");
  assert.deepEqual(await runTestEffect(d1, resolveCommandRaids(undefined, NOW, "America/Chicago")), []);

  assert.match((await member("create_run", { ...group, official: true })).error ?? "", /Only a current officer can manage raid events\./u);
  assert.match((await member("create_run", { ...group, repeatWeekly: true })).error ?? "", /does not repeat/u);
  assert.equal((await member("create_run", { kind: "raid", title: "UBRS", date: "2026-10-28", time: "20:00", raidSize: 25 })).run?.groupLimit, 25);
  assert.match((await member("create_run", { ...group, raidSize: 9 })).error ?? "", /Nothing was created/u);
  assert.match((await member("create_run", { ...group, raidRoles: { tanks: 5, healers: 5, dps: 5 } })).error ?? "", /add up/u);
  assert.equal((await member("create_run", { ...group, raidSize: 25, raidRoles: { tanks: 3, healers: 4, dps: 18 } })).run?.groupLimit, 25);
  assert.match((await member("edit_run", { eventId: run.eventId, version: run.version, official: true })).error ?? "", /Only a current officer can make a raid official/u);
  const signed = await saved(await call(MEMBERS[1], "GET", `events/${run.eventId}`));

  assert.equal((await member("edit_run", { eventId: run.eventId, version: signed.version, raidRoles: { tanks: 1, healers: 1, dps: 8 } })).outcome, "edited", "the organizer changes the places");

  const official = await officer("create_run", { ...group, title: "Karazhan" });

  assert.deepEqual([official.where, official.run?.official], ["#official-raids", true]);
  assert.equal(raids().length, 1, "only the official raid has a record");
  const unofficial = await officer("create_run", { ...group, title: "Public run", official: false });

  assert.deepEqual([unofficial.where, unofficial.run?.official], ["#lfg", false]);
  assert.equal(raids().length, 1);

  const card = JSON.stringify(await eventCard(await env.EVENT_OBJECT?.getByName(run.eventId).read() ?? assert.fail("no event"), { FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test" }));

  assert.match(card, /Member raid group/u);
});

test("an officer makes a raid unofficial and official again, and its raid record follows", async () => {
  const { env, transport, database, raids } = app();
  const tools = runTools(env, transport);
  const member = tools(MEMBERS[0], "request-member");
  const officer = tools(OFFICER, "request-officer");
  const official = (await officer("create_run", group)).run ?? assert.fail("no raid");

  assert.deepEqual(raids().map(row => row.status), ["planned"]);
  assert.match((await member("edit_run", { eventId: official.eventId, version: official.version, official: false })).error ?? "", /Only a current officer can manage raid events\./u);
  const down = await officer("edit_run", { eventId: official.eventId, version: official.version, official: false });

  assert.deepEqual([down.outcome, down.run?.official], ["edited", false]);
  assert.deepEqual(raids().map(row => row.status), ["cancelled"], "an unofficial group leaves the raid record");
  assert.equal(database.prepare("SELECT cancel_reason FROM raids").get()?.cancel_reason, "Made an unofficial group.");
  const up = await officer("edit_run", { eventId: official.eventId, version: down.run?.version ?? 0, official: true });

  assert.deepEqual([up.outcome, up.run?.official], ["edited", true]);
  assert.deepEqual(raids().map(row => row.status), ["planned"], "an official raid is back in the raid record");
  assert.equal(database.prepare("SELECT cancel_reason FROM raids").get()?.cancel_reason, null);

  const another = await officer("edit_run", { eventId: official.eventId, version: up.run?.version ?? 0, kind: "dungeon" });

  assert.match(another.error ?? "", /cannot change to another kind/u);

  const lfg = (await member("create_run", group)).run ?? assert.fail("no group");

  assert.match((await officer("edit_run", { eventId: lfg.eventId, version: lfg.version, official: true })).error ?? "", /posts in #official-raids/u);
});

test("the organizer changes a dungeon run into a 10-player raid group on the same card, and every signup stays", async () => {
  const { env, transport, call, saved, raids } = app();
  const tools = runTools(env, transport);
  const member = tools(MEMBERS[0], "request-member");
  const made = (await member("create_run", { kind: "dungeon", title: "LBRS, UBRS, BRD Weekly", date: "2026-10-28", time: "20:00" })).run ?? assert.fail("no run");
  const before = await saved(await call(MEMBERS[0], "GET", `events/${made.eventId}`));

  for (const [index, role] of ["tank", "healer", "dps", "tank"].entries()) await saved(await call(MEMBERS[index] ?? assert.fail("member"), "POST", `events/${made.eventId}/signup`, { optionId: role }));
  const full = await saved(await call(MEMBERS[0], "GET", `events/${made.eventId}`));

  assert.deepEqual(full.attendees.map(attendee => attendee.status), ["confirmed", "confirmed", "confirmed", "waiting"], "the second tank waits for a full dungeon");

  assert.match((await member("edit_run", { eventId: made.eventId, version: full.version, kind: "event" })).error ?? "", /Only a current officer can change a run to a guild event/u);
  const raided = await member("edit_run", { eventId: made.eventId, version: full.version, kind: "raid", raidSize: 10, raidRoles: places });

  assert.deepEqual([raided.outcome, raided.run?.kind, raided.run?.official, raided.run?.groupLimit, raided.run?.confirmed, raided.run?.waiting], ["edited", "raid", false, 10, 4, 0]);
  const after = await saved(await call(MEMBERS[0], "GET", `events/${made.eventId}`));

  assert.deepEqual([after.id, after.channelId, after.startsAt, after.endsAt], [before.id, before.channelId, before.startsAt, before.endsAt], "the same card: id, channel and times");
  assert.deepEqual(after.options.map(option => option.capacity), [2, 2, 6]);
  assert.deepEqual(after.attendees.map(attendee => [attendee.memberId, attendee.optionId, attendee.status]), [[MEMBERS[0], "tank", "confirmed"], [MEMBERS[1], "healer", "confirmed"], [MEMBERS[2], "dps", "confirmed"], [MEMBERS[3], "tank", "confirmed"]]);
  assert.deepEqual(raids(), [], "a member raid group has no raid record");
  const current = await env.EVENT_OBJECT?.getByName(made.eventId).read() ?? assert.fail("no event");
  const card = JSON.stringify(await eventCard(current, { FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test" }));

  assert.match(card, /Member raid group/u);
  assert.match(card, /Tank[^"]*\(2\)/u);
  assert.match(card, /Join as Tank/u);
  assert.match(card, /4\/10 attending/u);

  const filled = { ...current, attendees: Array.from({ length: 10 }, (_, i) => ({ ...(current.attendees[0] ?? assert.fail("missing tank")), memberId: String(i), sequence: i + 1 })) };

  const queue = [
    { memberId: "second", displayName: "Second", optionId: "tank", sequence: 12, status: "waiting", joinedAt: NOW },
    { memberId: "first", displayName: "First", optionId: "dps", sequence: 11, status: "waiting", joinedAt: NOW },
  ] as const;

  const fullCard = JSON.stringify(await eventCard({ ...filled, attendees: [...filled.attendees, ...queue] }, { FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test" }));

  assert.match(fullCard, /Players waiting \(2\).*First.*Second/u);
  assert.match(fullCard, /Join waiting list as Healer/u);
  assert.match(fullCard, /Join waiting list as DPS/u);

  assert.match((await member("edit_run", { eventId: made.eventId, version: after.version, kind: "dungeon", groupLimit: 4 })).error ?? "", /five places/u);
  assert.match((await tools(MEMBERS[1], "request-other")("edit_run", { eventId: made.eventId, version: after.version, title: "Mine" })).error ?? "", /Only the run organizer or a current officer/u);
  const dungeon = await member("edit_run", { eventId: made.eventId, version: after.version, kind: "dungeon" });

  assert.deepEqual([dungeon.outcome, dungeon.run?.kind, dungeon.run?.confirmed, dungeon.run?.waiting], ["edited", "dungeon", 3, 1], "back to five places, the latest signup waits");
  const player = await member("edit_run", { eventId: made.eventId, version: dungeon.run?.version ?? 0, kind: "battleground", groupLimit: 3 });

  assert.deepEqual([player.run?.kind, player.run?.confirmed, player.run?.waiting], ["battleground", 3, 1], "one list: nobody is dropped, the latest signup waits");
  assert.match((await member("edit_run", { eventId: made.eventId, version: player.run?.version ?? 0, kind: "raid" })).error ?? "", /raid size/u);
});

test("an edit that changes the kind or the official status of a run is refused with a plain reason", async () => {
  const { env, transport } = app();
  const tools = runTools(env, transport);
  const member = tools(MEMBERS[0], "request-member");
  const other = tools(MEMBERS[1], "request-other");
  const officer = tools(OFFICER, "request-officer");
  const target = (run: { readonly eventId: string; readonly version: number } | undefined) => ({ eventId: run?.eventId ?? "", version: run?.version ?? 0 });
  const lfg = target((await member("create_run", group)).run);
  const dungeon = target((await member("create_run", { kind: "dungeon", title: "Deadmines", date: "2026-10-28", time: "20:00" })).run);
  const raid = target((await officer("create_run", group)).run);
  const weekly = target((await officer("create_run", { ...group, title: "Weekly raid", repeatWeekly: true })).run);

  const refusals = [
    ["a member makes a raid official", member, { ...lfg, official: true }, /Only a current officer can make a raid official/u],
    ["a member edits the group of another member", other, { ...lfg, title: "Mine" }, /Only the run organizer or a current officer/u],
    ["a member changes a run to a guild event", member, { ...dungeon, kind: "event" }, /Only a current officer can change a run to a guild event/u],
    ["an officer changes the kind of an official raid", officer, { ...raid, kind: "dungeon" }, /cannot change to another kind/u],
    ["an officer makes a run in #lfg official", officer, { ...lfg, official: true }, /posts in #official-raids/u],
    ["an officer makes a weekly raid unofficial", officer, { ...weekly, official: false }, /Stop the weekly repeat first/u],
  ] as const;

  for (const [name, caller, args, reason] of refusals) assert.match((await caller("edit_run", args)).error ?? "", reason, name);
});

test("a raid that waits for its post time cannot become a member raid group until its card is posted", async () => {
  const { env, transport } = app();
  const officer = await runTestEffect(env, loadEventActor(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), OFFICER));
  const objects = env.EVENT_OBJECT ?? assert.fail("no event objects");

  if (officer instanceof Response) assert.fail("the member check failed");
  const made = (await runTools(env, transport)(OFFICER, "request-officer")("create_run", { ...group, title: "Held raid", date: "2027-03-10", postDate: "2027-03-05", postTime: "12:00" })).run ?? assert.fail("no raid");

  const unposted = { getByName: (id: string) => ({ ...objects.getByName(id), read: async () => ({ ...(await objects.getByName(id).read() ?? assert.fail("no event")), cardPosted: false }) }) };
  const held = await run(env, editGuildRun(env, unposted, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), officer, made.eventId, { official: false }, made.version, NOW));

  assert.match("error" in held ? held.error : "", /Post it first or drop the post time/u);
  assert.equal("event" in await run(env, editGuildRun(env, objects, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), officer, made.eventId, { official: false }, made.version, NOW)), true, "after the card is posted the raid can change");
});

test("with #optional-raids set, optional raids and member raid groups post there, and turning Optional on or off moves the card", async () => {
  const { env, transport, call, saved, refusal, series } = app();
  const first = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20, optional: true }), 201);

  assert.equal(first.channelId, RAID, "without the setting an optional raid stays in #official-raids");
  Object.assign(env, { DISCORD_OPTIONAL_RAIDS_CHANNEL_ID: OPTIONAL });
  const tools = runTools(env, transport);
  const member = tools(MEMBERS[0], "request-member");
  const officer = tools(OFFICER, "request-officer");

  const normal = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }), 201);
  const optional = await saved(await call(OFFICER, "POST", "raids", { ...raid, title: "Optional Karazhan", size: 20, optional: true }), 201);
  const weekly = await saved(await call(OFFICER, "POST", "raids", { ...raid, title: "Weekly extra", size: 20, optional: true, repeat: { until: null } }), 201);

  assert.deepEqual([normal.channelId, optional.channelId, weekly.channelId], [RAID, OPTIONAL, OPTIONAL]);
  assert.equal(series().length, 1, "the weekly optional raid is one series");

  const made = await member("create_run", group);

  assert.equal(made.where, "#optional-raids");
  assert.equal((await saved(await call(MEMBERS[0], "GET", `events/${made.run?.eventId}`))).channelId, OPTIONAL);
  assert.equal((await officer("create_run", { ...group, title: "Karazhan" })).where, "#official-raids");
  assert.equal((await officer("create_run", { ...group, title: "Karazhan extra", optional: true })).where, "#optional-raids");
  assert.equal((await officer("create_run", { ...group, title: "Public run", official: false })).where, "#optional-raids");
  assert.equal((await member("create_run", { kind: "dungeon", title: "Ramparts", date: "2026-10-28", time: "20:00" })).where, "#lfg", "a dungeon stays in #lfg");
  assert.equal((await call(MEMBERS[1], "POST", `events/${optional.id}/signup`, { optionId: "dps" })).status, 200, "members sign up from #optional-raids");

  const signed = await saved(await call(OFFICER, "GET", `events/${optional.id}`));
  const off = await saved(await call(OFFICER, "PATCH", `raids/${optional.id}`, { ...raid, title: "Optional Karazhan", size: 20, optional: false, expectedVersion: signed.version }));

  assert.deepEqual([off.channelId, off.optional], [RAID, false], "Optional off sends the card to #official-raids");
  assert.equal((await saved(await call(MEMBERS[1], "GET", `events/${optional.id}`))).attendees.length, 1, "the signups move with the card");
  const on = await saved(await call(OFFICER, "PATCH", `raids/${normal.id}`, { ...raid, size: 20, optional: true, expectedVersion: normal.version }));

  assert.deepEqual([on.channelId, on.optional], [OPTIONAL, true], "Optional on sends the card to #optional-raids");
  const current = await saved(await call(OFFICER, "GET", `events/${off.id}`));
  const edited = await officer("edit_run", { eventId: off.id, version: current.version, optional: true });

  assert.equal(edited.outcome, "edited", edited.error);
  assert.equal((await saved(await call(OFFICER, "GET", `events/${off.id}`))).channelId, OPTIONAL, "the chat tool moves the card too");

  const group2 = await member("create_run", { ...group, title: "Open night" });
  const there = group2.run ?? assert.fail("no group");

  assert.match((await officer("edit_run", { eventId: there.eventId, version: there.version, official: true })).error ?? "", /posts in #official-raids/u);
  assert.equal((await officer("edit_run", { eventId: there.eventId, version: there.version, official: true, optional: true })).outcome, "edited");
  assert.match(await refusal(await call(MEMBERS[0], "PATCH", `raids/${optional.id}`, { ...raid, size: 20, optional: true, expectedVersion: off.version }), 403), /officer/u);
});

test("an officer makes an optional raid on the site: its record has is_optional until the raid starts, and the officer can change it before then", async () => {
  const { call, saved, refusal, database } = app();
  const flag = () => database.prepare("SELECT is_optional FROM raids").all().map(row => row["is_optional"]);

  const normal = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }), 201);

  assert.deepEqual([normal.optional, flag()], [false, [0]], "a raid is not optional unless the officer says so");
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, title: "Barrow Dens (Optional)", size: 20, optional: true }), 201);

  assert.deepEqual([created.optional, flag()], [true, [0, 1]]);

  const fixed = await saved(await call(OFFICER, "PATCH", `raids/${created.id}`, { ...raid, title: "Barrow Dens", size: 20, optional: false, expectedVersion: created.version }));

  assert.deepEqual([fixed.optional, flag()], [false, [0, 0]], "an optional raid becomes a normal raid again while it is planned");
  const again = await saved(await call(OFFICER, "PATCH", `raids/${normal.id}`, { ...raid, size: 20, optional: true, expectedVersion: normal.version }));

  assert.deepEqual([again.optional, flag()], [true, [1, 0]], "an officer fixes a raid that was made before the flag existed");
  assert.match(await refusal(await call(OFFICER, "POST", "raids", { ...raid, size: 20, optional: true, official: false }), 400), /Only an official raid can be an optional run/u);
  assert.equal((await call(OFFICER, "POST", "dungeons", { ...raid, optional: true })).status, 400, "a dungeon is never optional");
});

test("the raid record of a started or live raid keeps its is_optional flag", async () => {
  const { d1, database } = openMigratedDatabase();
  const id = "abcdef0123456781";

  const first: GuildEvent = { ...decodeEventInput({ ...raid, kind: "raid", channelId: RAID, status: "published", capacity: 20, options: roleOptions({ tank: 2, healer: 5, dps: 13 }), reminderMinutes: [] }),
    id, status: "published", creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [], cardPosted: true };

  const flag = () => database.prepare("SELECT is_optional FROM raids WHERE event_id = ?").get(id)?.["is_optional"];

  await run(d1, syncRaidRecord(first, NOW));
  assert.equal(flag(), 0);
  await run(d1, syncRaidRecord({ ...first, version: 2, optional: true }, NOW));
  assert.equal(flag(), 1, "a planned raid that starts later follows the event");

  await run(d1, syncRaidRecord({ ...first, version: 3, optional: false }, "2026-10-29T01:30:00.000Z"));
  assert.equal(flag(), 1);

  database.prepare("UPDATE raids SET is_optional = 0 WHERE event_id = ?").run(id);
  await run(d1, syncRaidRecord({ ...first, version: 4, optional: true }, "2026-10-29T01:30:00.000Z"));
  assert.equal(flag(), 0);

  database.prepare("UPDATE raids SET status = 'live' WHERE event_id = ?").run(id);
  await run(d1, syncRaidRecord({ ...first, version: 5, optional: true, startsAt: "2026-11-05T01:00:00.000Z", endsAt: "2026-11-05T04:00:00.000Z" }, NOW));
  assert.equal(flag(), 0);
});

test("the bot tools make and change an optional raid, only an official raid can be optional, and the card says so", async () => {
  const { env, transport, database, call, saved } = app();
  const tools = runTools(env, transport);
  const member = tools(MEMBERS[0], "request-member");
  const officer = tools(OFFICER, "request-officer");
  const flag = () => database.prepare("SELECT is_optional FROM raids").all().map(row => row["is_optional"]);

  const made = await officer("create_run", { kind: "raid", title: "Barrow Dens (Optional)", date: "2026-10-28", time: "20:00", raidSize: 20, optional: true });
  const run = made.run ?? assert.fail("no run");

  assert.deepEqual([made.outcome, run.official, run.optional, flag()], ["created", true, true, [1]]);
  const event = await saved(await call(OFFICER, "GET", `events/${run.eventId}`));

  assert.equal(event.optional, true);
  assert.match(JSON.stringify(await eventCard(await env.EVENT_OBJECT?.getByName(run.eventId).read() ?? assert.fail("no event"), { FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test" })), /Optional run: free roll loot/u);

  const normal = await officer("edit_run", { eventId: run.eventId, version: run.version, optional: false });

  assert.deepEqual([normal.outcome, normal.run?.optional, flag()], ["edited", false, [0]]);
  const back = await officer("edit_run", { eventId: run.eventId, version: normal.run?.version ?? 0, optional: true });

  assert.deepEqual([back.outcome, back.run?.optional, flag()], ["edited", true, [1]]);
  assert.match((await member("edit_run", { eventId: run.eventId, version: back.run?.version ?? 0, optional: false })).error ?? "", /Only a current officer can manage raid events\./u);

  assert.match((await officer("create_run", { ...group, official: false, optional: true })).error ?? "", /Only an official raid can be an optional run/u);
  assert.match((await officer("create_run", { kind: "dungeon", title: "Deadmines", date: "2026-10-28", time: "20:00", optional: true })).error ?? "", /Only a raid takes raidSize/u);
  const down = await officer("edit_run", { eventId: run.eventId, version: back.run?.version ?? 0, official: false, optional: true });

  assert.match(down.error ?? "", /Only an official raid can be an optional run/u);
  const unofficial = await officer("edit_run", { eventId: run.eventId, version: back.run?.version ?? 0, official: false });

  assert.deepEqual([unofficial.outcome, unofficial.run?.optional], ["edited", false]);
});

test("only an official raid can have the optional flag in the event settings", () => {
  const input = { ...raid, kind: "raid", channelId: RAID, status: "published", capacity: 20, options: roleOptions({ tank: 3, healer: 5, dps: 12 }), reminderMinutes: [] };

  assert.equal(decodeEventInput(input).optional, undefined, "an old event has no flag: its raid record keeps its own");
  assert.equal(Option.isSome(decodeEventInputOption({ ...input, optional: true })), true);
  assert.equal(Option.isSome(decodeEventInputOption({ ...input, optional: true, unofficial: true })), false);
  assert.equal(Option.isSome(decodeEventInputOption({ ...input, kind: "dungeon", capacity: 5, options: dungeonOptions, optional: true })), false);
});

test("website edits move the unposted roster deadline earlier and later", async () => {
  const { call, saved, database } = app(false);
  let current = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }), 201);

  for (const day of [25, 31]) {
    const startsAt = `2026-10-${day}T01:00:00Z`;
    const endsAt = `2026-10-${day}T04:00:00Z`;
    const deadline = `2026-10-${day - 2}T01:00:00.000Z`;

    current = await saved(await call(OFFICER, "PATCH", `raids/${current.id}`, { ...raid, size: 20, startsAt, endsAt, expectedVersion: current.version }));
    assert.equal(current.publishAt, deadline);
    assert.equal(database.prepare("SELECT held_until FROM raids WHERE event_id = ?").get(current.id)?.["held_until"], deadline);
  }
});

for (const website of [true, false]) {
  test(`${website ? "website" : "bot"} switches the unposted raid schedule in both directions`, async () => {
    const { call, saved, env, transport } = app(false);
    const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }), 201);
    const actor = await runTestEffect(env, loadEventActor(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), OFFICER));
    const objects = env.EVENT_OBJECT ?? assert.fail("no objects");

    if (actor instanceof Response) assert.fail("no officer");
    let version: number = created.version;

    for (const optional of [true, false]) {
      const result: { event: { publishAt: string | null; version: number } } | { error: string } = website ? { event: await saved(await call(OFFICER, "PATCH", `raids/${created.id}`, { ...raid, size: 20, optional, expectedVersion: version })) }
        : await run(env, editGuildRun(env, objects, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), actor, created.id, { optional }, version, NOW));

      if ("error" in result) assert.fail(result.error);
      assert.equal(result.event.publishAt, optional ? null : created.publishAt);
      version = result.event.version;
    }
  });
}

test("Away on the official card records a reserve without an event place", async () => {
  const { call, saved, database, env, transport, signups } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }), 201);

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'reserve', ?)").run(MEMBERS[0], NOW);
  const customId = await signCommandId("event", "w", created.id, SECRET);
  const reply = await runPrepared(env, prepareEventComponent({ actorId: MEMBERS[0], customId, channelId: created.channelId, token: "synthetic", id: "synthetic", type: 3, values: new Map(), selectedValues: [], messageId: null }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW));

  assert.match(await reply?.text() ?? "", /marked away/u);
  assert.equal(signups(1)[0]?.state, "out");
});

test("the website records an optional raid withdrawal before the first signup sync", async () => {
  const { call, saved, database, signups } = app(true, false);
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, optional: true, size: 20 }), 201);
  const path = `events/${created.id}/signup`;
  const member = MEMBERS[0];

  await saved(await call(member, "POST", path, { optionId: null }));
  assert.deepEqual(signups(1), [], "no signup means there is nothing to withdraw");
  await saved(await call(member, "POST", path, { optionId: "tank" }));
  assert.deepEqual(signups(1), [], "the signup is still only in the event");
  await saved(await call(member, "POST", path, { optionId: null }));
  assert.equal(withdrawalEvidence(database, member).evidence?.["source"], "website");
  assert.equal(withdrawalEvidence(database, member).signup?.["state"], "out");
  const later = "2026-10-20T18:03:00.000Z";

  await saved(await call(member, "POST", path, { optionId: null }, "repeat", later));
  assert.equal(withdrawalEvidence(database, member).evidence?.["updated_at"], NOW, "a repeat keeps the first withdrawal");
  await saved(await call(member, "POST", path, { optionId: "tank" }, "return", later));
  await saved(await call(member, "POST", path, { optionId: null }, "leave-again", later, "activity"));
  assert.equal(withdrawalEvidence(database, member).evidence?.["source"], "activity");
  assert.equal(withdrawalEvidence(database, member).signup?.["updated_at"], later);
});

test("Discord and the website remove optional raid signups missing from the event", async () => {
  const { call, saved, database, env, transport, signups } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, optional: true, size: 20 }), 201);
  const insert = database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, 'reserve', ?)");

  insert.run(MEMBERS[0], 1, NOW);
  insert.run(MEMBERS[1], 2, NOW);
  const event = await env.EVENT_OBJECT?.getByName(created.id).read() ?? assert.fail("no event");
  const card = await eventCard({ ...event, startsAt: new Date(Date.now() + 3600000).toISOString(), endsAt: new Date(Date.now() + 7200000).toISOString() }, env);
  const button = card.components?.flatMap(row => row.components).find(item => item.label === "Withdraw");

  assert.ok(button?.custom_id && !button.disabled);
  const customId = button.custom_id;
  const press = async (id: string) => runPrepared(env, prepareEventComponent({ actorId: MEMBERS[0], customId, channelId: created.channelId, token: "synthetic", id, type: 3, values: new Map(), selectedValues: [], messageId: null }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW));

  assert.match(await (await press("withdraw-first"))?.text() ?? "", /signup was removed/u);
  assert.deepEqual(signups(1).map(row => row.state), ["out", "reserve"]);
  assert.equal(withdrawalEvidence(database, MEMBERS[0]).evidence?.["source"], "raid_card");
  assert.match(await (await press("withdraw-first"))?.text() ?? "", /Your signup was removed/u);
  assert.match(await (await press("withdraw-again"))?.text() ?? "", /No signup was removed/u);
  await saved(await call(MEMBERS[1], "POST", `events/${created.id}/signup`, { optionId: null }));
  assert.deepEqual(signups(1).map(row => row.state), ["out", "out"]);
  assert.equal(withdrawalEvidence(database, MEMBERS[1]).evidence?.["source"], "website");
});

test("a withdrawal from the Discord Activity records the Activity as the source", async () => {
  const { call, saved, database } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 20 }), 201);

  await saved(await call(MEMBERS[0], "POST", `events/${created.id}/signup`, { optionId: null }, "withdraw-activity", NOW, "activity"));
  assert.equal(withdrawalEvidence(database, MEMBERS[0]).evidence?.["source"], "activity");
});

test("join_run reports a withdrawal when only the optional raid record has the signup", async () => {
  const { call, saved, database, env, transport, signups } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, optional: true, size: 20 }), 201);

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', ?)").run(MEMBERS[0], NOW);
  const chat = eventCalls(env, transport, Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String })))(MEMBERS[0], "withdraw");
  const leave = () => chat("join_run", { eventId: created.id, withdraw: true });

  assert.equal((await leave()).outcome, "withdrawn");
  assert.equal(signups(1)[0]?.state, "out");
  assert.equal((await leave()).outcome, "unchanged");
  assert.equal(withdrawalEvidence(database, MEMBERS[0]).evidence?.["source"], "chat");
});

test("the Events page gets the organizer of an official or optional raid even without a signup", async () => {
  for (const optional of [false, true]) {
    const { call, saved } = app();
    const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, optional, size: 20 }), 201);
    const response = await call(MEMBERS[0], "GET", `events/${created.id}`);

    assert.equal(Schema.decodeUnknownSync(Schema.Struct({ organizerName: Schema.String }))(await response?.json()).organizerName, "Officer");
  }
});

function withdrawalEvidence(database: DatabaseSync, member: string) {
  const evidence = database.prepare("SELECT updated_at, source FROM raid_withdrawals WHERE raid_id = 1 AND member_id = ?").get(member);
  const signup = database.prepare("SELECT state, updated_at FROM signups WHERE raid_id = 1 AND member_id = ?").get(member);

  return { evidence: evidence && { ...evidence }, signup: signup && { ...signup } };
}

test("a withdrawal keeps the surface that saved it as evidence that matches the out signup", async () => {
  const { env, transport, call, saved, record, database } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
  const expected = (source: string) => ({ evidence: { updated_at: NOW, source }, signup: { state: "out", updated_at: NOW } });
  const member = (index: number) => MEMBERS[index] ?? assert.fail("no member");

  await call(member(0), "POST", `raids/${created.id}/signup`, { optionId: "dps" });
  const customId = await signCommandId("event", "w", created.id, SECRET);

  assert.match(await (await runPrepared(env, prepareEventComponent({ actorId: member(0), customId, channelId: created.channelId, token: "synthetic", id: "synthetic", type: 3, values: new Map(), selectedValues: [], messageId: null }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW)))?.text() ?? "", /marked away/u);
  assert.deepEqual(withdrawalEvidence(database, member(0)), expected("raid_card"));

  await call(member(1), "POST", `raids/${created.id}/signup`, { optionId: "dps" });
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), member(1), await record(), NOW, "command")), { kind: "outcome", outcome: "withdrawn" });
  assert.deepEqual(withdrawalEvidence(database, member(1)), expected("command"));

  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), member(2), await record(), NOW, "reminder")), { kind: "outcome", outcome: "withdrawn" }, "an official raid counts the member available, so they can answer first");
  assert.deepEqual(withdrawalEvidence(database, member(2)), expected("reminder"));

  await call(member(1), "POST", `raids/${created.id}/signup`, { optionId: "dps" });
  const chat = runTools(env, transport)(member(1), "request-withdraw");

  assert.equal((await chat("join_run", { raid: 1, state: "out" })).outcome, "withdrawn");
  assert.deepEqual(withdrawalEvidence(database, member(1)), expected("chat"));

  const asCommand = (actorId: string) => ({ id: "synthetic", actorId, token: "synthetic", channelId: null, name: "raid", path: ["withdraw"], values: new Map([["raid", "1"]]), users: {} });
  const ctx = { env, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: NOW };

  await call(member(0), "POST", `raids/${created.id}/signup`, { optionId: "dps" });
  assert.match(await (await runTestEffect(ctx.env, signupWithdraw(asCommand(member(0)), ctx))).text(), /withdrawn|away|out/iu);
  assert.deepEqual(withdrawalEvidence(database, member(0)), expected("command"), "the latest withdrawal replaces the card row");
  await call(member(0), "POST", `raids/${created.id}/signup`, { optionId: "dps" });
  await runTestEffect(ctx.env, signupWithdraw(asCommand(member(0)), ctx, "away"));
  assert.deepEqual(withdrawalEvidence(database, member(0)), expected("reminder"));
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_withdrawals WHERE member_id = ?").get(member(0))?.["n"], 1, "one row for each raid and member");
});

test("a stale or failed withdrawal leaves the evidence and the signup alone", async () => {
  const { env, transport, call, saved, record, database } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
  const later = "2026-10-20T19:00:00.000Z";
  const member = MEMBERS[1];

  await call(member, "POST", `raids/${created.id}/signup`, { optionId: "dps" });
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), member, await record(), NOW, "command")), { kind: "outcome", outcome: "withdrawn" });
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidSignup(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), member, await record(), { id: 3, role: "melee" }, later)), { kind: "outcome", outcome: "signed" });
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = 1 AND member_id = ?").get(member)?.["state"], "in");
  assert.equal(database.prepare("SELECT source FROM raid_withdrawals WHERE raid_id = 1 AND member_id = ?").get(member)?.["source"], "command");

  const officerAt = "2026-10-20T20:00:00.000Z";

  database.prepare("UPDATE signups SET state = 'out', event_place = NULL, updated_at = ? WHERE raid_id = 1 AND member_id = ?").run(officerAt, member);
  await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), member, await record(), NOW, "chat"));
  assert.deepEqual(withdrawalEvidence(database, member), { evidence: { updated_at: NOW, source: "command" }, signup: { state: "out", updated_at: officerAt } });

  database.prepare("DROP TABLE raid_withdrawals").run();
  await call(MEMBERS[2], "POST", `raids/${created.id}/signup`, { optionId: "dps" });
  assert.partialDeepStrictEqual(await runTestEffect(env, applyRaidWithdrawal(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBERS[2], await record(), NOW, "command")), { kind: "outcome", outcome: "withdrawn" });
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = 1 AND member_id = ?").get(MEMBERS[2])?.["state"], "out");
});

for (const surface of ["website", "activity"] as const) {
  test(`${surface} treats a repeated signup without a key as a new choice`, async () => {
    const { call, saved } = app();
    const event = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
    const choose = (optionId: string | null) => call(MEMBERS[0], "POST", `events/${event.id}/signup`, { optionId }, null, NOW, surface);

    const first = await saved(await choose("tank"));
    const left = await saved(await choose(null));
    const repeated = await saved(await choose("tank"));

    assert.deepEqual(first.attendees.map(row => row.memberId), [MEMBERS[0]]);
    assert.deepEqual(left.attendees, []);
    assert.deepEqual(repeated.attendees, first.attendees);
    assert.equal(repeated.version, left.version + 1);
  });

  test(`${surface} signup retries return the current roster without undoing a later choice`, async () => {
    const { call, saved } = app();
    const event = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
    const path = `events/${event.id}/signup`;
    const choose = (optionId: string | null, key: string) => call(MEMBERS[0], "POST", path, { optionId }, key, NOW, surface);

    await saved(await choose("tank", "signup-action-001"));
    const left = await saved(await choose(null, "signup-action-002"));
    const replay = await saved(await choose("tank", "signup-action-001"));

    assert.deepEqual(replay.attendees, left.attendees);
    assert.equal(replay.version, left.version);
    assert.equal((await choose("healer", "signup-action-001")).status, 409);
    assert.equal((await choose("tank", "bad key")).status, 400);
    const rejoined = await saved(await choose("healer", "signup-action-003"));

    assert.deepEqual((await saved(await choose(null, "signup-action-002"))).attendees, rejoined.attendees);
  });
}

test("stopping a weekly raid includes an early week moved beyond the last eight weeks", async () => {
  const { env, call, saved, series, occurrences } = app();
  const first = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10, repeat: { until: null } }), 201);
  const owner = env.EVENT_OBJECT?.getByName(first.id) ?? assert.fail("missing owner");
  const event = await owner.read() ?? assert.fail("missing first raid");

  const moved = decodeEventInputStripped({
    ...event, startsAt: "2027-03-12T01:00:00.000Z", endsAt: "2027-03-12T03:00:00.000Z",
  });

  assert.ok("event" in await owner.edit(moved, event.version, NOW));

  for (let week = 0; week < 10; week++) {
    await run(env, runEventMaintenance(env, new Date(Date.parse("2026-10-30T18:00:00Z") + week * 7 * 86_400_000).toISOString(), withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  }

  assert.ok((series()[0]?.next_index ?? 0) > 8);
  const latest = occurrences().at(-1) ?? assert.fail("missing last raid");
  const stop = "2027-01-01T19:00:00.000Z";

  assert.equal((await saved(await call(OFFICER, "POST", `raids/${latest.id}/cancel-series`, {}, undefined, stop))).status, "cancelled");
  assert.equal((await owner.read())?.status, "cancelled");
});

test("withdraw requires a D1 signup or an event place", async () => {
  const { env, transport, call, saved, record, database, signups, stores } = app();
  const created = await saved(await call(OFFICER, "POST", "raids", { ...raid, size: 10 }), 201);
  const limited = withDiscordGlobalLimit(transport, createDiscordGlobalLimit());
  const store = stores.get(created.id) ?? assert.fail("missing event store");

  const neither = await runTestEffect(env, applyRaidWithdrawal(env, limited, MEMBERS[2], await record(), NOW, "command", { kind: "interaction", interaction: { id: "w-neither", source: "command" } }));

  assert.deepEqual(neither, { kind: "outcome", outcome: "no_character", replayed: false });
  assert.deepEqual(signups(1), []);
  assert.equal(store.postRef(`chose:${MEMBERS[2]}`), null);

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 4, 'in', ?)").run(MEMBERS[2], NOW);
  const d1Only = await runTestEffect(env, applyRaidWithdrawal(env, limited, MEMBERS[2], await record(), NOW, "command", { kind: "interaction", interaction: { id: "w-d1-only", source: "command" } }));

  assert.deepEqual(d1Only, { kind: "outcome", outcome: "withdrawn", replayed: false });
  assert.equal(signups(1).find(row => row.member_id === MEMBERS[2])?.state, "out");

  await call(MEMBERS[0], "POST", `raids/${created.id}/signup`, { optionId: "tank" });
  database.prepare("DELETE FROM signups WHERE raid_id = 1 AND member_id = ?").run(MEMBERS[0]);
  const eventOnly = await runTestEffect(env, applyRaidWithdrawal(env, limited, MEMBERS[0], await record(), NOW, "command", { kind: "interaction", interaction: { id: "w-event-only", source: "command" } }));

  assert.deepEqual(eventOnly, { kind: "outcome", outcome: "withdrawn", replayed: false });
  assert.equal(signups(1).find(row => row.member_id === MEMBERS[0])?.state, "out");

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (99, '2026-10-29T01:00:00.000Z', '2026-10-29T03:00:00.000Z', 'Hyjal Summit', 'Legacy Hyjal', 20, 0, 'planned')").run();
  const legacyRaid = (await run(env.DB, resolveCommandRaids("99", NOW, "America/Chicago")))[0] ?? assert.fail("missing legacy raid");

  const legacyNeither = await runTestEffect(env, applyRaidWithdrawal(env, limited, MEMBERS[1], legacyRaid, NOW, "command"));

  assert.deepEqual(legacyNeither, { kind: "outcome", outcome: "no_character", replayed: false });
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups WHERE raid_id = 99").get()?.["n"], 0);

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (99, ?, 2, 'in', ?)").run(MEMBERS[1], NOW);
  const legacyWithSignup = await runTestEffect(env, applyRaidWithdrawal(env, limited, MEMBERS[1], legacyRaid, NOW, "command"));

  assert.deepEqual(legacyWithSignup, { kind: "outcome", outcome: "withdrawn", replayed: false });
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = 99 AND member_id = ?").get(MEMBERS[1])?.["state"], "out");
});
