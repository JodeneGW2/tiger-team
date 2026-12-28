import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import { changeEventSignup, decodeEventInput, decodeEventInputOption, dungeonOptions, editGuildEvent, roleOptions, type EventAttendee, type EventInput, type GuildEvent } from "../src/events-domain.ts";
import { isMemberRun } from "../src/capabilities/event-management.ts";

const channel = "300000000000000001";

const now = "2026-11-08T18:00:00.000Z";

const base = { title: "UBRS", startsAt: "2026-11-09T01:00:00.000Z", endsAt: "2026-11-09T04:00:00.000Z", timeZone: "America/Chicago", channelId: channel, status: "published", reminderMinutes: [30] };

const raidInput = (places: { tank: number; healer: number; dps: number }, unofficial = true) =>
  decodeEventInput({ ...base, kind: "raid", unofficial, capacity: places.tank + places.healer + places.dps, options: roleOptions(places) });

const attendee = (index: number, optionId: string, status: EventAttendee["status"] = "confirmed"): EventAttendee =>
  ({ memberId: `4000000000000001${String(index).padStart(2, "0")}`, displayName: `Member ${index}`, optionId, status, joinedAt: now, sequence: index });

function saved(input: EventInput, attendees: readonly EventAttendee[]): GuildEvent {
  return { ...input, id: "abcdef0123456789", creatorId: "400000000000000001", createdAt: now, updatedAt: now, version: 1, attendees };
}

const statuses = (event: GuildEvent) => event.attendees.map(item => `${item.optionId}:${item.status}`);

test("a raid group has 10 to 40 places with a tank and a healer, and an official raid keeps 10, 20 or 40", () => {
  assert.equal(raidInput({ tank: 2, healer: 2, dps: 6 }).unofficial, true);
  assert.equal(raidInput({ tank: 3, healer: 4, dps: 18 }).capacity, 25, "a member raid group can have 25 places");

  const refused = [
    ["under 10", 9, { tank: 1, healer: 1, dps: 7 }], ["over 40", 41, { tank: 5, healer: 5, dps: 31 }],
    ["no tank", 10, { tank: 0, healer: 2, dps: 8 }], ["no healer", 10, { tank: 1, healer: 0, dps: 9 }],
  ] as const;

  for (const [name, capacity, places] of refused) assert.equal(Option.isSome(decodeEventInputOption({ ...base, kind: "raid", unofficial: true, capacity, options: roleOptions(places) })), false, name);
  assert.equal(Option.isSome(decodeEventInputOption({ ...base, kind: "raid", unofficial: false, capacity: 25, options: roleOptions({ tank: 3, healer: 4, dps: 18 }) })), false, "an official raid has 10, 20 or 40");
  assert.equal(Option.isSome(decodeEventInputOption({ ...base, kind: "dungeon", unofficial: true, capacity: 5, options: dungeonOptions })), false, "only a raid can be unofficial");
  assert.equal(decodeEventInput({ ...base, kind: "raid", capacity: 10, options: roleOptions({ tank: 2, healer: 3, dps: 5 }) }).unofficial, false, "a raid without the field is official, so old raids stay official");
});

test("only an unofficial raid belongs to its organizer, like a dungeon run", () => {
  assert.equal(isMemberRun({ kind: "raid", unofficial: true }), true);
  assert.equal(isMemberRun({ kind: "raid", unofficial: false }), false);
  assert.equal(isMemberRun({ kind: "raid" }), false);
  assert.equal(isMemberRun({ kind: "dungeon" }), true);
  assert.equal(isMemberRun({ kind: "general" }), false);
});

test("an official raid moves signups in arrival order when a role limit changes", () => {
  const crowd = [1, 2, 3, 4, 5, 6].map(index => attendee(index, "dps"));
  const raid = saved(raidInput({ tank: 2, healer: 2, dps: 6 }, false), crowd);

  const shrunk = editGuildEvent(raid, raidInput({ tank: 3, healer: 3, dps: 4 }, false), 1, now);

  assert.ok("event" in shrunk);
  assert.deepEqual(statuses(shrunk.event), ["dps:confirmed", "dps:confirmed", "dps:confirmed", "dps:confirmed", "dps:waiting", "dps:waiting"], "the last two signups wait");

  const grown = editGuildEvent(shrunk.event, raidInput({ tank: 3, healer: 2, dps: 5 }, false), 2, now);

  assert.ok("event" in grown);
  assert.deepEqual(grown.event.attendees.map(item => item.status), ["confirmed", "confirmed", "confirmed", "confirmed", "confirmed", "waiting"]);
});

test("a member raid uses the group size and signup order across roles", () => {
  const crowd = Array.from({ length: 12 }, (_, i) => attendee(i + 1, i === 11 ? "tank" : "dps"));
  const raid = saved(raidInput({ tank: 2, healer: 2, dps: 8 }), crowd);
  const shrunk = editGuildEvent(raid, raidInput({ tank: 3, healer: 3, dps: 4 }), 1, now);

  assert.ok("event" in shrunk);
  assert.deepEqual(statuses(shrunk.event), [...Array.from({ length: 10 }, () => "dps:confirmed"), "dps:waiting", "tank:waiting"]);

  const grown = editGuildEvent(shrunk.event, raidInput({ tank: 4, healer: 3, dps: 4 }), 2, now);

  assert.ok("event" in grown);
  assert.deepEqual(statuses(grown.event), [...Array.from({ length: 11 }, () => "dps:confirmed"), "tank:waiting"]);
  assert.deepEqual(grown.event.attendees.map(item => item.memberId), crowd.map(item => item.memberId));
});

test("a kind with one list keeps every signup, and a kind with several lists puts a signup with no role on the waiting list", () => {
  const dungeon = saved(decodeEventInput({ ...base, kind: "dungeon", capacity: 5, options: dungeonOptions }), [attendee(1, "tank"), attendee(2, "healer"), attendee(3, "dps"), attendee(4, "dps")]);

  const battleground = editGuildEvent(dungeon, decodeEventInput({ ...base, kind: "battleground", capacity: 3, options: [{ id: "player", label: "Player", capacity: null }] }), 1, now);

  assert.ok("event" in battleground);
  assert.deepEqual(statuses(battleground.event), ["player:confirmed", "player:confirmed", "player:confirmed", "player:waiting"], "the latest signup waits, nobody is dropped");

  const back = editGuildEvent(battleground.event, raidInput({ tank: 2, healer: 2, dps: 6 }), 2, now);

  assert.ok("event" in back);
  assert.deepEqual(statuses(back.event), ["dps:confirmed", "dps:confirmed", "dps:confirmed", "dps:confirmed"], "a signup with no role joins the DPS list and takes a DPS place by arrival, as after any signup");

  const lists = [{ id: "a", label: "A", capacity: null }, { id: "b", label: "B", capacity: null }];
  const general = saved(decodeEventInput({ ...base, kind: "general", capacity: null, options: lists }), [attendee(1, "a"), attendee(2, "b")]);
  const same = editGuildEvent(general, decodeEventInput({ ...base, kind: "general", capacity: null, options: lists.slice(0, 1) }), 1, now);

  assert.equal("error" in same, true, "the same kind still cannot drop an option that has signups");
});

test("after a kind change a new signup does not reorder the places", () => {
  const battleground = saved(decodeEventInput({ ...base, kind: "battleground", capacity: null, options: [{ id: "player", label: "Player", capacity: null }] }),
    [1, 2, 3, 4, 5].map(index => attendee(index, "player")));

  const dungeon = editGuildEvent(battleground, decodeEventInput({ ...base, kind: "dungeon", capacity: 5, options: dungeonOptions }), 1, now);

  assert.ok("event" in dungeon);
  assert.deepEqual(statuses(dungeon.event), ["dps:confirmed", "dps:confirmed", "dps:confirmed", "dps:waiting", "dps:waiting"], "three DPS places, so the two latest wait");

  const joined = changeEventSignup(dungeon.event, "400000000000000199", "Late tank", "tank", now);

  assert.ok("event" in joined);
  assert.deepEqual(statuses(joined.event), [...statuses(dungeon.event), "tank:confirmed"], "the new tank takes the tank place and nobody else moves");
});

test("the channel and the status still cannot change in an edit", () => {
  const dungeon = saved(decodeEventInput({ ...base, kind: "dungeon", capacity: 5, options: dungeonOptions }), []);

  assert.equal("error" in editGuildEvent(dungeon, { ...raidInput({ tank: 2, healer: 2, dps: 6 }), channelId: "300000000000000002" }, 1, now), true);
  assert.equal("error" in editGuildEvent(dungeon, { ...raidInput({ tank: 2, healer: 2, dps: 6 }), status: "draft" }, 1, now), true);
});
