import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseObject, looseStruct } from "@tiger/core/schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { plannerTools } from "../src/planner-tools.ts";
import { SIGNUP_CHANGE_LIMIT } from "../src/raid-signup-evidence.ts";
import { runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";
import { unreadDiscord } from "./unread-discord.ts";

const NOW = "2026-10-07T12:00:00.000Z";

const OFFICER = "400000000000000002";

const RAIDER = "400000000000000011";

const SECOND = "400000000000000012";

const GHOST = "400000000000000013";

const OFFICERS_CHANNEL = "300000000000000009";

const MEMBER_CHANNEL = "300000000000000002";

const OFFICER_DM = "300000000000000077";

const RAID = 1;

const RAID_DAY = "2026-10-13";

const CONFIRMED_AT = "2026-10-08T15:00:00.000Z";

const OUT_AT = "2026-10-09T18:30:00.000Z";

const answer = looseStruct({ members: Schema.Array(looseStruct({ name: Schema.String })), signupChanges: Schema.optional(Schema.Array(looseStruct({ name: Schema.String, source: Schema.String, outAt: Schema.String, latestSeat: Schema.optional(looseStruct({ seat: Schema.String, role: Schema.String, character: Schema.String, confirmedAt: Schema.String })) }))), signupChangesTruncated: Schema.optional(Schema.Boolean) });

function fixture() {
  const { database, d1 } = openMigratedDatabase();
  const member = (id: string, name: string, rank: string) => database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(id, name, rank, NOW);

  member(OFFICER, "Officer", "officer");
  member(RAIDER, "Raider", "raider");
  member(SECOND, "Second", "raider");
  member(GHOST, "Ghost", "raider");
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Tank', 'Main', 'Warrior', 'Protection', 'tank', 1)").run(RAIDER);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, ?, 'Heal', 'Main', 'Priest', 'Holy', 'healer', 1)").run(SECOND);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (?, '2026-10-14T01:00:00.000Z', '2026-10-14T03:00:00.000Z', 'Karazhan', 'Karazhan', 20, 'planned')").run(RAID);
  database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(OFFICER_DM, OFFICER, NOW);

  const env = { DB: d1, FORM_SECRET: "test-signup-evidence", DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL };

  const confirm = (id: string, status: "confirmed" | "draft", at: string | null, seats: readonly { readonly member: string; readonly character: number; readonly role: string; readonly kind: "main" | "reserve" }[]) => {
    database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?, '2026-12-01T00:00:00.000Z', ?, ?, ?)")
      .run(id, RAID, OFFICER, status, at ?? NOW, at === null ? null : OFFICER, at);

    for (const seat of seats) {
      database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 'in', ?)")
        .run(id, RAID, seat.member, seat.character, seat.role, seat.kind, NOW);
    }
  };

  const signup = (memberId: string, character: number | null, state: string, updatedAt: string, omittedAt: string | null = null) =>
    database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, roster_omitted_at) VALUES (?, ?, ?, ?, ?, ?)").run(RAID, memberId, character, state, updatedAt, omittedAt);

  let token = 0;

  const away = (memberId: string, from: string, to: string, createdAt: string) =>
    database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, removal_token) VALUES (?, ?, ?, 'other', ?, ?)").run(memberId, from, to, createdAt, `token-${(token += 1)}`);

  const receipt = (memberId: string, updatedAt: string, source: string) => database.prepare("INSERT INTO raid_withdrawals (raid_id, member_id, updated_at, source) VALUES (?, ?, ?, ?)").run(RAID, memberId, updatedAt, source);

  const read = async (requester: string, channel: string | undefined) => {
    const tool = (effectTools(env, plannerTools(env, channel === undefined ? { transport: unreadDiscord, requesterId: requester, now: NOW } : { transport: unreadDiscord, requesterId: requester, channelId: channel, now: NOW }))).find(item => item.definition.function.name === "raid_roster") ?? assert.fail("no raid_roster");

    const parsed: unknown = JSON.parse(await runPure(tool.run(`{"raid":${RAID}}`)));

    return parsed;
  };

  return { database, confirm, signup, away, receipt, read: async (requester: string, channel: string | undefined) => Schema.decodeUnknownSync(answer)(await read(requester, channel)), raw: read };
}

test("the real case: a seated main who signed out later is listed with the seat, the out time and an unknown source", async () => {
  const { confirm, signup, read } = fixture();

  confirm("proposal-a", "confirmed", CONFIRMED_AT, [{ member: RAIDER, character: 1, role: "tank", kind: "main" }]);
  signup(RAIDER, 1, "out", OUT_AT);

  const result = await read(OFFICER, OFFICERS_CHANNEL);

  assert.deepEqual(result.members, [], "an out signup is not in the roster list");
  assert.deepEqual(result.signupChanges, [{ name: "Tank Main", character: "Tank Main", discord: "Raider", outAt: OUT_AT, source: "unknown", latestSeat: { seat: "main", role: "tank", character: "Tank Main", confirmedAt: CONFIRMED_AT } }]);
});

test("each source needs a record with the same time: roster omission, Away notice and exact receipt", async () => {
  const { confirm, signup, away, receipt, read } = fixture();
  const OMITTED_AT = "2026-10-10T12:00:00.000Z";
  const AWAY_AT = "2026-10-10T13:00:00.000Z";
  const CARD_AT = "2026-10-10T14:00:00.000Z";

  confirm("proposal-a", "confirmed", CONFIRMED_AT, [{ member: RAIDER, character: 1, role: "tank", kind: "main" }, { member: SECOND, character: 2, role: "healer", kind: "reserve" }]);
  signup(RAIDER, 1, "out", OMITTED_AT, OMITTED_AT);
  signup(SECOND, 2, "out", AWAY_AT);
  away(SECOND, RAID_DAY, "2026-10-15", AWAY_AT);
  signup(GHOST, null, "out", CARD_AT);
  receipt(GHOST, CARD_AT, "raid_card");

  const sources = Object.fromEntries((await read(OFFICER, OFFICERS_CHANNEL)).signupChanges?.map(change => [change.name, change.source]) ?? []);

  assert.deepEqual(sources, { "Tank Main": "roster_omitted", "Heal Main": "away_notice", "no character linked": "raid_card" });
});

test("a record that does not match the time or the raid date proves nothing", async () => {
  const { signup, away, receipt, read } = fixture();

  signup(RAIDER, 1, "out", OUT_AT, "2026-10-08T15:00:00.000Z");
  signup(SECOND, 2, "out", OUT_AT);
  away(SECOND, RAID_DAY, RAID_DAY, "2026-10-01T00:00:00.000Z");
  signup(GHOST, null, "out", OUT_AT);
  away(GHOST, "2026-11-01", "2026-11-02", OUT_AT);
  receipt(GHOST, "2026-10-09T10:00:00.000Z", "command");

  const changes = (await read(OFFICER, OFFICERS_CHANNEL)).signupChanges ?? [];

  assert.equal(changes.length, 3);
  assert.deepEqual(changes.map(change => change.source), ["unknown", "unknown", "unknown"]);
});

test("a withdrawal that two records both claim at one time stays unknown", async () => {
  const { signup, away, receipt, read } = fixture();

  signup(RAIDER, 1, "out", OUT_AT);
  away(RAIDER, RAID_DAY, RAID_DAY, OUT_AT);
  receipt(RAIDER, OUT_AT, "chat");

  assert.deepEqual((await read(OFFICER, OFFICERS_CHANNEL)).signupChanges?.map(change => change.source), ["unknown"]);
});

test("the latest confirmed roster that seated the member gives the seat, and a draft never does", async () => {
  const { confirm, signup, read } = fixture();

  confirm("proposal-a", "confirmed", "2026-10-08T10:00:00.000Z", [{ member: RAIDER, character: 1, role: "tank", kind: "reserve" }]);
  confirm("proposal-b", "confirmed", CONFIRMED_AT, [{ member: RAIDER, character: 1, role: "tank", kind: "main" }]);
  confirm("proposal-c", "confirmed", "2026-10-09T10:00:00.000Z", [{ member: SECOND, character: 2, role: "healer", kind: "main" }]);
  confirm("proposal-d", "draft", null, [{ member: RAIDER, character: 1, role: "tank", kind: "reserve" }]);
  signup(RAIDER, 1, "out", OUT_AT);

  assert.deepEqual((await read(OFFICER, OFFICERS_CHANNEL)).signupChanges?.map(change => change.latestSeat), [{ seat: "main", role: "tank", character: "Tank Main", confirmedAt: CONFIRMED_AT }]);
});

test("a member with no seat has no seat field, and a member with no character is still named without a guess", async () => {
  const { signup, read } = fixture();

  signup(GHOST, null, "out", OUT_AT);
  signup(SECOND, null, "out", "2026-10-09T17:00:00.000Z");

  const changes = (await read(OFFICER, OFFICERS_CHANNEL)).signupChanges ?? [];

  assert.deepEqual(changes.map(change => [change.name, "latestSeat" in change]), [["no character linked", false], ["Heal Main", false]], "the main character of a signup with no character is the name; no main means no name");
});

test("no id, reason or other date reaches the answer", async () => {
  const { confirm, signup, away, raw } = fixture();

  confirm("proposal-a", "confirmed", CONFIRMED_AT, [{ member: RAIDER, character: 1, role: "tank", kind: "main" }]);
  signup(RAIDER, 1, "out", OUT_AT);
  away(RAIDER, RAID_DAY, "2026-10-20", OUT_AT);

  const text = JSON.stringify(await raw(OFFICER, OFFICERS_CHANNEL));

  for (const hidden of [RAIDER, OFFICER, "proposal-a", "token-1", "2026-10-20", "other", "reason"]) assert.equal(text.includes(hidden), false, `${hidden} must not be in the answer`);
});

test("only a serving officer in a place that officers alone read gets the out list", async () => {
  const { database, signup, read, raw } = fixture();

  signup(RAIDER, 1, "out", OUT_AT);
  signup(SECOND, 2, "in", OUT_AT);

  assert.equal((await read(OFFICER, OFFICERS_CHANNEL)).signupChanges?.length, 1, "an officer in the officers channel");
  assert.equal((await read(OFFICER, OFFICER_DM)).signupChanges?.length, 1, "an officer in a verified direct message");
  database.prepare("UPDATE dm_channels SET user_id = ? WHERE channel_id = ?").run(SECOND, OFFICER_DM);
  assert.equal((await read(OFFICER, OFFICER_DM)).signupChanges, undefined, "a DM that belongs to another member");
  assert.equal((await read(OFFICER, MEMBER_CHANNEL)).signupChanges, undefined, "an officer in a channel that members read");
  assert.equal((await read(OFFICER, undefined)).signupChanges, undefined, "an officer with no channel");
  assert.equal((await read(SECOND, OFFICERS_CHANNEL)).signupChanges, undefined, "a member who asks in the officers channel");
  assert.equal((await read(RAIDER, MEMBER_CHANNEL)).signupChanges, undefined, "a member in a public channel");
  assert.equal(JSON.stringify(await raw(SECOND, MEMBER_CHANNEL)).includes("signupChanges"), false);
  assert.equal(JSON.stringify(await raw(RAIDER, OFFICERS_CHANNEL)).includes("Tank Main"), false, "a member never reads the out list, even their own");
});

test("officers can still see the former seat of a member who left without assuming the cause", async () => {
  const { database, signup, confirm, read } = fixture();

  confirm("proposal-left", "confirmed", CONFIRMED_AT, [{ member: RAIDER, character: 1, role: "tank", kind: "main" }]);
  signup(RAIDER, 1, "out", OUT_AT);
  database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, RAIDER);
  const change = (await read(OFFICER, OFFICERS_CHANNEL)).signupChanges?.[0];

  assert.equal(change?.["leftGuild"], true);
  assert.equal(change?.latestSeat?.seat, "main");
  assert.equal(change?.source, "unknown");
});

test("an officer who left reads no out list", async () => {
  const { database, signup, raw } = fixture();

  signup(RAIDER, 1, "out", OUT_AT);
  database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OFFICER);

  assert.match(JSON.stringify(await raw(OFFICER, OFFICERS_CHANNEL)), /cannot use this read tool/u);
});

test("with no one out, the answer keeps its old shape for officers and members", async () => {
  const { signup, raw } = fixture();

  signup(RAIDER, 1, "in", OUT_AT);

  for (const [who, where] of [[OFFICER, OFFICERS_CHANNEL], [RAIDER, MEMBER_CHANNEL]] as const) {
    const result = Schema.decodeUnknownSync(looseObject)(await raw(who, where));

    assert.deepEqual(Object.keys(result).filter(key => key !== "levelsObservedAt"), ["members", "gaps"]);
  }
});

test("the list is capped, newest first, and says when it was cut", async () => {
  const { database, signup, read } = fixture();
  const extra = SIGNUP_CHANGE_LIMIT + 5;

  for (let index = 0; index < extra; index += 1) {
    const id = `4100000000000${String(index).padStart(5, "0")}`;

    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(id, `Extra ${index}`, NOW);
    signup(id, null, "out", `2026-10-09T10:${String(index).padStart(2, "0")}:00.000Z`);
  }

  const result = await read(OFFICER, OFFICERS_CHANNEL);

  assert.equal(result.signupChanges?.length, SIGNUP_CHANGE_LIMIT);
  assert.equal(result.signupChangesTruncated, true);
  assert.equal(result.signupChanges?.[0]?.outAt, `2026-10-09T10:${String(extra - 1).padStart(2, "0")}:00.000Z`);
});
