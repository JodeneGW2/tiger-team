import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import * as Option from "effect/Option";
import { decodeEventInput, decodeEventInputOption, dungeonOptions, eventOccurrences, changeEventSignup, roleOptions, type GuildEvent } from "../src/events-domain.ts";
import { EventStore } from "../src/events-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";

const MEMBER = "400000000000000001";

const ROLE = "600000000000000001";

const OPTION_ROLE = "600000000000000002";

const NOW = "2026-11-02T18:00:00.000Z";

function input() {
  return decodeEventInput({ title: "Raid", startsAt: "2026-11-04T02:00:00Z", endsAt: "2026-11-04T04:00:00Z", timeZone: "America/Chicago", channelId: "300000000000000001", status: "published", options: [{ id: "yes", label: "Attend", capacity: null }] });
}

function snapshot(): GuildEvent {
  return { ...input(), id: "abcdef0123456789", creatorId: MEMBER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [] };
}

test("legacy SQLite snapshots and creation keys acquire defaults without losing attendees", () => {
  const database = new DatabaseSync(":memory:");
  const store = new EventStore(sqliteEventSql(database));
  const legacy = { title: "Raid", description: "", startsAt: "2026-11-04T02:00:00.000Z", endsAt: "2026-11-04T04:00:00.000Z", timeZone: "America/Chicago", channelId: "300000000000000001", status: "published", capacity: null, options: [{ id: "yes", label: "Attend", capacity: null }], reminderMinutes: [15], repeat: null };
  database.prepare("INSERT INTO event_state (id,snapshot,initial_input) VALUES (1,?,?)").run(JSON.stringify({ ...legacy, id: "abcdef0123456789", creatorId: MEMBER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [] }), JSON.stringify(legacy));
  assert.equal(store.read()?.attendeeRole.mode, "none");
  assert.equal(store.read()?.options[0]?.reminders, true);
  assert.ok("event" in store.signup(MEMBER, "Member", "yes", NOW));
  const retried = store.create("abcdef0123456789", input(), MEMBER, NOW);
  assert.ok("event" in retried);
  assert.equal(retried.event.attendees.length, 1);
});

test("event and option role restrictions both apply, and withdrawal remains possible", () => {
  const event = { ...snapshot(), requiredRoleIds: [ROLE], options: [{ ...input().options[0], id: "yes", label: "Attend", capacity: null, requiredRoleIds: [OPTION_ROLE], emoji: null, reminders: true }] };
  assert.ok("error" in changeEventSignup(event, MEMBER, "Member", "yes", NOW, [ROLE]));
  assert.ok("error" in changeEventSignup(event, MEMBER, "Member", "yes", NOW, [OPTION_ROLE]));
  const allowed = changeEventSignup(event, MEMBER, "Member", "yes", NOW, [ROLE, OPTION_ROLE]);
  assert.ok("event" in allowed);
  const withdrawn = changeEventSignup(allowed.event, MEMBER, "Member", null, NOW, []);
  assert.ok("event" in withdrawn);
  assert.equal(withdrawn.event.attendees.length, 0);
});

test("scheduled publication and explicit before or after start deadlines control signups", () => {
  const event = { ...snapshot(), publishAt: "2026-11-03T00:00:00Z", signupClosesAt: "2026-11-04T03:00:00Z", cardPosted: true };
  assert.ok("error" in changeEventSignup({ ...event, cardPosted: false }, MEMBER, "Member", "yes", NOW));
  assert.ok("error" in changeEventSignup({ ...event, cardPosted: false }, MEMBER, "Member", "yes", "2026-11-04T02:30:00Z"), "a post time that has passed opens no signup: only the receipt of the card does");
  assert.ok("event" in changeEventSignup(event, MEMBER, "Member", "yes", "2026-11-04T02:30:00Z"));
  assert.ok("error" in changeEventSignup(event, MEMBER, "Member", "yes", "2026-11-04T03:00:00Z"));
  assert.ok("error" in changeEventSignup({ ...event, signupClosesAt: "2026-11-04T01:00:00Z" }, MEMBER, "Member", "yes", "2026-11-04T01:00:00Z"));
  assert.equal(Option.isSome(decodeEventInputOption({ ...input(), signupClosesAt: "2026-11-04T05:00:00Z" })), false);
  assert.equal(Option.isSome(decodeEventInputOption({ ...input(), publishAt: "2026-11-04T05:00:00Z" })), false);
});

test("daily and monthly repeats keep local times and shift publication and cutoff dates", () => {
  const daily = eventOccurrences({ ...input(), startsAt: "2026-11-01T00:00:00Z", endsAt: "2026-11-01T02:00:00Z", publishAt: "2026-10-31T23:00:00Z", signupClosesAt: "2026-11-01T00:30:00Z", repeat: { frequency: "daily", interval: 1, count: 3 } });
  assert.deepEqual(daily.map(event => event.startsAt), ["2026-11-01T00:00:00Z", "2026-11-02T01:00:00Z", "2026-11-03T01:00:00Z"]);
  assert.equal(daily[1]?.publishAt, "2026-11-02T00:00:00Z");
  assert.equal(daily[1]?.signupClosesAt, "2026-11-02T01:30:00Z");
  const monthly = eventOccurrences({ ...input(), startsAt: "2027-01-31T20:00:00Z", endsAt: "2027-01-31T21:00:00Z", repeat: { frequency: "monthly", interval: 1, count: 3 } });
  assert.deepEqual(monthly.map(event => event.startsAt), ["2027-01-31T20:00:00Z", "2027-02-28T20:00:00Z", "2027-03-31T19:00:00Z"]);
});

test("monthly overnight repeats keep their day span and relative settings", () => {
  const occurrences = eventOccurrences({ ...input(), startsAt: "2027-01-31T05:00:00Z", endsAt: "2027-01-31T07:00:00Z", publishAt: "2027-01-31T04:00:00Z", signupClosesAt: "2027-01-31T06:00:00Z", repeat: { frequency: "monthly", interval: 1, count: 3 } });
  assert.ok(occurrences.every(event => Option.isSome(decodeEventInputOption(event))));
  assert.equal(occurrences[1]?.startsAt, "2027-03-01T05:00:00Z");
  assert.equal(occurrences[1]?.endsAt, "2027-03-01T07:00:00Z");
  assert.equal(occurrences[1]?.publishAt, "2027-03-01T04:00:00Z");
  assert.equal(occurrences[1]?.signupClosesAt, "2027-03-01T06:00:00Z");
});

test("a raid or a guild event can have a post time before its start, and a dungeon or battleground run cannot", () => {
  const base = { ...input(), publishAt: "2026-11-03T00:00:00Z", reminderMinutes: [30] };
  const raid = { ...base, kind: "raid", capacity: 10, options: roleOptions({ tank: 2, healer: 3, dps: 5 }) };

  assert.equal(Option.isSome(decodeEventInputOption(raid)), true);
  assert.equal(Option.isSome(decodeEventInputOption({ ...raid, publishAt: "2026-11-04T02:00:00Z" })), false, "the post time must precede the start");
  assert.equal(Option.isSome(decodeEventInputOption(base)), true);
  assert.equal(Option.isSome(decodeEventInputOption({ ...base, kind: "dungeon", capacity: 5, options: dungeonOptions })), false);
  assert.equal(Option.isSome(decodeEventInputOption({ ...base, kind: "battleground", capacity: null, options: [{ id: "player", label: "Player", capacity: null }] })), false);
});
