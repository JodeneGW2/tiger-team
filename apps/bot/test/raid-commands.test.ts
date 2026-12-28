import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import * as Schema from "effect/Schema";
import { looseObject } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { EventProjectionStore } from "../src/stores/event-projection-store.ts";
import { RosterCardStore } from "../src/stores/roster-card-store.ts";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { buildRosterProposal, claimRosterProposalCardIntent, confirmRosterProposal, createProposalAction, declineRaid, isRosterProposalCardCurrent, readAttendance, readMemberAttendance, readRaid, readRoster, readRosterProposal, recordAttendance, resolveCommandRaidContext, resolveRaidWrite, resolveWithdrawalRaids, setRosterProposalCardIntentState, signup, swapRosterProposal, withdrawSignup } from "../src/domain/raid-commands.ts";
import { attendanceWriteStatement } from "../src/stores/loot-records-store.ts";
import { creditedRaidCounts } from "../src/domain/quartermaster.ts";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { signCommandId } from "../src/command-context.ts";
import { handleRaidCommand, prepareRaidCommandComponent, processRaidCommandJob, rosterProposalCard, runRaidCommandMaintenance, signupWithdraw } from "../src/raid-commands.ts";
import { unreadDiscord } from "./unread-discord.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runPrepared } from "./run-effect.ts";

const rowRecordSchema = looseObject;

function readColumn<A>(database: DatabaseSync, sql: string, column: string, value: Schema.Codec<A, A>): A {
  return Schema.decodeUnknownSync(value)(requireRow(database, sql, [], rowRecordSchema)[column]);
}

const NOW = "2026-09-18T18:00:00Z";

const START = "2026-09-23T01:00:00Z";

const END = "2026-09-23T03:00:00Z";

const CUTOFF = "2026-09-20T01:00:00Z";

function seedMember(database: DatabaseSync, id: string, rank: string, duties = "[]"): void {
  database.prepare(`
    INSERT INTO members (id, display_name, rank, duties, joined_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, id, rank, duties, NOW);
}

function seedRaid(database: DatabaseSync, id = 1, optional = 0): void {
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status)
    VALUES (?, ?, ?, 'Hyjal Summit', 'Hyjal Summit', 20, ?, 'planned')
  `).run(id, START, END, optional);
}

function seedCharacter(database: DatabaseSync, id: number, memberId: string, role = "tank"): void {
  database.prepare(`
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main)
    VALUES (?, ?, ?, ?, 'Warrior', 'Protection', ?, 1)
  `).run(id, memberId, `First${id}`, `Last${id}`, role);
}

function seedSignup(database: DatabaseSync, memberId: string, characterId: number): void {
  database.prepare(`
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at)
    VALUES (1, ?, ?, 'in', ?)
  `).run(memberId, characterId, NOW);
}

test("signup cannot use a character owned by another member", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "member-a", "raider");
  seedMember(database, "member-b", "raider");
  seedRaid(database);
  seedCharacter(database, 10, "member-b");

  const outcome = await run(d1, signup({ member_id: "member-a" }, { raidId: 1, characterId: 10, role: "tank", state: "in", now: NOW, cutoffAt: CUTOFF }));

  assert.equal(outcome, "no_character");
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM signups").get()?.["count"], 0);
});

test("the member attendance read counts official raids only", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "raider", "raider");
  seedRaid(database, 1, 0);
  seedRaid(database, 2, 1);
  database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (1, 'raider', 'present', 120, 'raider', ?), (2, 'raider', 'present', 120, 'raider', ?)").run(NOW, NOW);

  const read = await run(d1, readMemberAttendance({ member_id: "raider" }, 10));

  assert.deepEqual(read, { status: "ok", raids: [{ raid: 1, title: "Hyjal Summit", starts_at: START, status: "present", minutes: 120 }], totals: [{ status: "present", n: 1 }] });
  database.close();
});

test("automatic addon attendance writes nothing for an optional raid", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "raider", "raider");
  seedCharacter(database, 20, "raider");
  seedRaid(database, 1, 0);
  seedRaid(database, 2, 1);

  for (const raidId of [1, 2]) {
    await attendanceWriteStatement(d1, { memberId: "raider", characterId: 20, status: "present", minutes: 120, spans: [] }, raidId, "raider", NOW, { sql: "1 = 1", values: [] }, "[]").run();
  }

  assert.deepEqual(database.prepare("SELECT raid_id FROM attendance ORDER BY raid_id").all().map(row => row["raid_id"]), [1]);
  database.close();
});

test("loot credit counts official raid attendance only", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "raider", "raider");
  seedRaid(database, 1, 0);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (2, '2026-09-20T01:00:00Z', '2026-09-20T03:00:00Z', 'Hyjal Summit', 'Hyjal Summit', 20, 1, 'planned')").run();
  database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (1, 'raider', 'present', 120, 'raider', ?), (2, 'raider', 'present', 120, 'raider', ?)").run(NOW, NOW);

  const counts = await run(d1, creditedRaidCounts("2026-09-24T00:00:00Z", "raider", { kind: "internal" }));

  assert.equal(counts.get("raider"), 1);
  database.close();
});

test("a Member signs up for, leaves and reads the roster of an optional raid", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "social", "member");
  seedRaid(database, 1, 1);
  seedCharacter(database, 30, "social");
  const actor = { member_id: "social" };

  assert.equal(await run(d1, signup(actor, { raidId: 1, characterId: 30, role: "tank", state: "in", now: NOW, cutoffAt: CUTOFF })), "signed");
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = 1 AND member_id = 'social'").get()?.["state"], "in");

  const roster = await run(d1, readRoster(actor, 1, "2026-09-22"));

  assert.deepEqual(roster?.members.map(member => member.member_id), ["social"]);
  assert.equal(await run(d1, withdrawSignup(actor, 1, NOW, CUTOFF)), "withdrawn");
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = 1 AND member_id = 'social'").get()?.["state"], "out");
});

test("a Member can decline an optional raid and a withdrawal row is kept for it", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "social", "member");
  seedRaid(database, 1, 1);

  assert.equal(await run(d1, declineRaid({ member_id: "social" }, 1, NOW, CUTOFF)), "withdrawn");
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = 1 AND member_id = 'social'").get()?.["state"], "out");
  database.prepare("DELETE FROM signups").run();

  const inserted = await run(d1, Effect.flatMap(EventProjectionStore, store => store.insertOptionalWithdrawal(NOW, 1, "social", 1)));

  assert.equal(inserted, true);
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = 1 AND member_id = 'social'").get()?.["state"], "out");
});

test("a Member stays out of official raids", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "social", "member");
  seedRaid(database, 1, 0);
  seedCharacter(database, 30, "social");
  const actor = { member_id: "social" };

  assert.equal(await run(d1, signup(actor, { raidId: 1, characterId: 30, role: "tank", state: "in", now: NOW, cutoffAt: CUTOFF })), "not_authorized");
  assert.equal(await run(d1, declineRaid(actor, 1, NOW, CUTOFF)), "not_authorized");
  assert.equal(await run(d1, readRoster(actor, 1, "2026-09-22")), null);
  assert.equal(await run(d1, Effect.flatMap(EventProjectionStore, store => store.insertOptionalWithdrawal(NOW, 1, "social", 1))), false);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM signups").get()?.["count"], 0);
});

test("a member who left cannot sign up for an optional raid", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "gone", "member");
  database.prepare("UPDATE members SET left_at = ? WHERE id = 'gone'").run(NOW);
  seedRaid(database, 1, 1);
  seedCharacter(database, 30, "gone");
  const actor = { member_id: "gone" };

  assert.equal(await run(d1, signup(actor, { raidId: 1, characterId: 30, role: "tank", state: "in", now: NOW, cutoffAt: CUTOFF })), "not_authorized");
  assert.equal(await run(d1, readRoster(actor, 1, "2026-09-22")), null);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM signups").get()?.["count"], 0);
});

test("an officer can seat a signed-up Member in an optional raid roster and keep the draft", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "lead", "officer", '["raid_lead"]');
  seedMember(database, "social", "member");
  seedRaid(database, 1, 1);
  seedCharacter(database, 30, "social");
  seedSignup(database, "social", 30);

  const built = await run(d1, buildRosterProposal({ member_id: "lead" }, { proposalId: "p-social", raidId: 1, localDate: "2026-09-22", now: NOW, expiresAt: "2026-09-23T00:00:00Z", seats: [{ character: "First30 Last30" }] }));

  assert.equal(built.kind, "created");
  database.prepare("INSERT INTO raid_command_actions (id, proposal_id, actor_id, action, payload, expires_at, created_at) VALUES ('confirm-social', 'p-social', 'lead', 'confirm', '{}', '2026-09-23T00:00:00Z', ?)").run(NOW);

  assert.equal(await run(d1, confirmRosterProposal({ member_id: "lead" }, { proposalId: "p-social", actionId: "confirm-social", now: NOW })), "updated");

  const board = await run(d1, Effect.flatMap(RosterCardStore, store => store.readReportBoard("p-social", 1, "2026-09-22", true, true, false)));

  assert.deepEqual(board.proposalMembers.map(member => member.blocked), [null]);
});

test("a Member signup is not seated or kept once the raid becomes official", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "lead", "officer", '["raid_lead"]');
  seedMember(database, "raider", "raider");
  seedMember(database, "social", "member");
  seedRaid(database, 1, 1);
  seedCharacter(database, 20, "raider");
  seedCharacter(database, 30, "social");
  seedSignup(database, "raider", 20);
  seedSignup(database, "social", 30);

  const draft = await run(d1, buildRosterProposal({ member_id: "lead" }, { proposalId: "p-optional", raidId: 1, localDate: "2026-09-22", now: NOW, expiresAt: "2026-09-23T00:00:00Z" }));

  assert.equal(draft.kind, "created");
  assert.deepEqual(database.prepare("SELECT member_id FROM raid_roster_proposal_members WHERE proposal_id = 'p-optional' ORDER BY member_id").all().map(row => row["member_id"]), ["raider", "social"]);
  database.prepare("UPDATE raids SET is_optional = 0 WHERE id = 1").run();
  database.prepare("INSERT INTO raid_command_actions (id, proposal_id, actor_id, action, payload, expires_at, created_at) VALUES ('confirm-optional', 'p-optional', 'lead', 'confirm', '{}', '2026-09-23T00:00:00Z', ?)").run(NOW);

  assert.equal(await run(d1, confirmRosterProposal({ member_id: "lead" }, { proposalId: "p-optional", actionId: "confirm-optional", now: NOW })), "stale");
  assert.equal(readColumn(database, "SELECT status FROM raid_roster_proposals WHERE id = 'p-optional'", "status", Schema.String), "draft");

  const rebuilt = await run(d1, buildRosterProposal({ member_id: "lead" }, { proposalId: "p-official", raidId: 1, localDate: "2026-09-22", now: NOW, expiresAt: "2026-09-23T00:00:00Z" }));

  assert.equal(rebuilt.kind, "created");
  assert.deepEqual(database.prepare("SELECT member_id FROM raid_roster_proposal_members WHERE proposal_id = 'p-official' ORDER BY member_id").all().map(row => row["member_id"]), ["raider"]);
});

test("an officer cannot seat a Member in an official raid roster", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "lead", "officer", '["raid_lead"]');
  seedMember(database, "social", "member");
  seedRaid(database, 1, 0);
  seedCharacter(database, 30, "social");
  seedSignup(database, "social", 30);

  const built = await run(d1, buildRosterProposal({ member_id: "lead" }, { proposalId: "p-social", raidId: 1, localDate: "2026-09-22", now: NOW, expiresAt: "2026-09-23T00:00:00Z", seats: [{ character: "First30 Last30" }] }));

  assert.deepEqual(built, { kind: "invalid", reason: "First30 Last30 is not on a raid rank." });
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM raid_roster_proposals").get()?.["count"], 0);
});

test("roster build stores a proposal and does not change signup decisions", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "lead", "officer", '["raid_lead"]');
  seedMember(database, "raider", "raider");
  seedRaid(database);
  seedCharacter(database, 20, "raider");
  seedSignup(database, "raider", 20);

  const result = await run(d1, buildRosterProposal({ member_id: "lead" }, { proposalId: "proposal-1", raidId: 1, localDate: "2026-09-22", now: NOW, expiresAt: "2026-09-23T00:00:00Z" }));

  assert.equal(result.kind, "created");
  assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = 'proposal-1'").get()?.["status"], "draft");
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = 1 AND member_id = 'raider'").get()?.["state"], "in");
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM raid_roster_proposal_members WHERE proposal_id = 'proposal-1'").get()?.["count"], 1);
});

test("attendance requires Raid Lead duty and persists the latest real state", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "lead", "officer", '["raid_lead"]');
  seedMember(database, "member", "raider");
  seedRaid(database);
  seedCharacter(database, 30, "member");
  seedSignup(database, "member", 30);

  const denied = await run(d1, recordAttendance({ member_id: "member" }, { raidId: 1, memberId: "member", status: "present", minutes: null, now: START }));

  assert.equal(denied, "not_authorized");

  const recorded = await run(d1, recordAttendance({ member_id: "lead" }, { raidId: 1, memberId: "member", status: "late", minutes: 75, now: START }));

  assert.equal(recorded, "recorded");

  const rows = await run(d1, readAttendance({ member_id: "lead" }, 1));
  assert.deepEqual(rows?.map(row => ({ member_id: row.member_id, status: row.status, minutes: row.minutes })), [
    { member_id: "member", status: "late", minutes: 75 },
  ]);
});

test("attendance returns invalid_target when no sign-up matches", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  seedMember(database, "lead", "officer", '["raid_lead"]');
  seedMember(database, "member", "raider");
  seedRaid(database);
  seedCharacter(database, 30, "member");

  const result = await run(d1, recordAttendance({ member_id: "lead" }, { raidId: 1, memberId: "member", status: "late", minutes: 75, now: START }));

  assert.equal(result, "invalid_target");
  assert.deepEqual(await run(d1, readAttendance({ member_id: "lead" }, 1)), []);
});

test("operational context prefers the stored review thread over future context", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "member", "raider");
  seedRaid(database);
  database.prepare("UPDATE raids SET discord_thread = 'review-thread-1'").run();

  const linked = await run(d1, resolveCommandRaidContext("review-thread-1", "2026-09-23T01:30:00Z"));
  assert.equal(linked?.id, 1);

  const missing = await run(d1, resolveCommandRaidContext("other-channel", NOW));
  assert.equal(missing, null);
});

test("a draft that ran out is retired so the next build can take its place", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "lead", "officer", '["raid_lead"]');
  seedMember(database, "raider", "raider");
  seedRaid(database);
  seedCharacter(database, 20, "raider");
  seedSignup(database, "raider", 20);

  const first = await run(d1, buildRosterProposal({ member_id: "lead" }, { proposalId: "proposal-old", raidId: 1, localDate: "2026-09-22", now: NOW, expiresAt: "2026-09-18T19:00:00Z" }));

  assert.equal(first.kind, "created");

  const later = "2026-09-19T18:00:00Z";

  const second = await run(d1, buildRosterProposal({ member_id: "lead" }, { proposalId: "proposal-new", raidId: 1, localDate: "2026-09-22", now: later, expiresAt: "2026-09-20T18:00:00Z" }));

  assert.equal(second.kind, "created");
  assert.equal(readColumn(database, "SELECT status FROM raid_roster_proposals WHERE id = 'proposal-old'", "status", Schema.String), "superseded");
  assert.equal(readColumn(database, "SELECT status FROM raid_roster_proposals WHERE id = 'proposal-new'", "status", Schema.String), "draft");
  assert.equal(readColumn(database, "SELECT COUNT(*) AS count FROM raid_roster_proposal_members WHERE proposal_id = 'proposal-new'", "count", Schema.Finite), 1);
});

test("a roster confirm refuses while a raider signed up after the roster was built", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "lead", "officer", '["raid_lead"]');
  seedMember(database, "raider", "raider");
  seedMember(database, "latecomer", "raider");
  seedRaid(database);
  seedCharacter(database, 20, "raider");
  seedCharacter(database, 21, "latecomer", "healer");
  seedSignup(database, "raider", 20);

  const built = await run(d1, buildRosterProposal({ member_id: "lead" }, { proposalId: "proposal-1", raidId: 1, localDate: "2026-09-22", now: NOW, expiresAt: "2026-09-22T00:00:00Z" }));

  assert.equal(built.kind, "created");

  const after = "2026-09-19T18:00:00Z";

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, 'in', ?)")
    .run("latecomer", 21, after);
  database.prepare("INSERT INTO raid_command_actions (id, proposal_id, actor_id, action, payload, expires_at, created_at) VALUES (?, ?, ?, 'confirm', '{}', ?, ?)")
    .run("action-1", "proposal-1", "lead", "2026-09-22T00:00:00Z", NOW);

  const outcome = await run(d1, confirmRosterProposal({ member_id: "lead" }, { proposalId: "proposal-1", actionId: "action-1", now: after }));

  assert.equal(outcome, "stale");
  assert.equal(readColumn(database, "SELECT state FROM signups WHERE member_id = 'latecomer'", "state", Schema.String), "in");
  assert.equal(readColumn(database, "SELECT status FROM raid_roster_proposals WHERE id = 'proposal-1'", "status", Schema.String), "draft");
});

test("an old founding-rank row gets the Founding Member mark", async () => {
  const { database } = openMigratedDatabase();
  seedMember(database, "founder", "founding");
  seedMember(database, "raider", "raider");
  database.exec(readFileSync(new URL("../../../packages/core/migrations/039_founding_mark_backfill.sql", import.meta.url), "utf8"));

  assert.equal(database.prepare("SELECT founding FROM members WHERE id = 'founder'").get()?.["founding"], 1);
  assert.equal(database.prepare("SELECT founding FROM members WHERE id = 'raider'").get()?.["founding"], 0);
});

test("serving officers share a draft but a demoted officer cannot swap or confirm it", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  seedMember(database, "author", "officer");
  seedMember(database, "second", "officer");
  seedMember(database, "third", "gm");
  seedRaid(database);

  for (const [id, name] of [[20, "main"], [21, "backup"]] as const) {
    seedMember(database, name, "raider");
    seedCharacter(database, id, name);
    seedSignup(database, name, id);
  }

  database.exec("UPDATE signups SET state = 'reserve' WHERE member_id = 'backup'");
  const input = { proposalId: "shared", raidId: 1, localDate: "2026-09-22", now: NOW, expiresAt: "2026-09-22T00:00:00Z" };
  const author = { member_id: "author" };
  const second = { member_id: "second" };
  const third = { member_id: "third" };

  assert.equal((await run(d1, buildRosterProposal(author, input))).kind, "created");

  for (const action of ["swap", "confirm"] as const) {
    assert.equal(await run(d1, createProposalAction(author, { ...input, actorId: "author", id: action, action, payload: "" })), "created");
  }

  const swap = { ...input, actionId: "swap", mainMember: "First20 Last20", reserveMember: "First21 Last21" };

  database.exec("UPDATE members SET rank = 'raider' WHERE id = 'author'");
  assert.equal(await run(d1, swapRosterProposal(author, swap)), "not_authorized");
  assert.equal(await run(d1, confirmRosterProposal(author, { ...input, actionId: "confirm" })), "not_authorized");
  assert.equal(await run(d1, swapRosterProposal(second, swap)), "updated");
  assert.equal(await run(d1, confirmRosterProposal(third, { ...input, actionId: "confirm" })), "already_done");
  assert.equal(await run(d1, createProposalAction(second, { ...input, actorId: "second", id: "fresh", action: "confirm", payload: "" })), "created");
  assert.equal(await run(d1, confirmRosterProposal(third, { ...input, actionId: "fresh" })), "updated");
  assert.equal(database.prepare("SELECT confirmed_by FROM raid_roster_proposals WHERE id = 'shared'").get()?.["confirmed_by"], "third");
  assert.equal(database.prepare("SELECT state FROM signups WHERE member_id = 'backup'").get()?.["state"], "in");
  assert.equal(await run(d1, readAttendance(second, 1)), null);
});

test("buildRosterProposal records scoped card intent atomically and clears it on supersede or confirm", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  seedMember(database, "lead", "officer", '["raid_lead"]');
  seedMember(database, "one", "raider");
  seedMember(database, "two", "raider");
  seedRaid(database);
  seedCharacter(database, 20, "one");
  seedCharacter(database, 21, "two", "healer");
  seedSignup(database, "one", 20);
  seedSignup(database, "two", 21);

  const intentRow = (proposalId: string) => requireRow(
    database,
    "SELECT status, card_channel_id, card_actor_id, card_intent_state, card_intent_attempts, card_intent_updated_at FROM raid_roster_proposals WHERE id = ?",
    [proposalId],
    Schema.Struct({
      status: Schema.String,
      card_channel_id: Schema.NullOr(Schema.String),
      card_actor_id: Schema.NullOr(Schema.String),
      card_intent_state: Schema.NullOr(Schema.String),
      card_intent_attempts: Schema.Finite,
      card_intent_updated_at: Schema.NullOr(Schema.String),
    }),
  );

  const blank = await run(d1, buildRosterProposal({ member_id: "lead" }, {
    proposalId: "p-blank",
    raidId: 1,
    localDate: "2026-09-22",
    now: NOW,
    expiresAt: "2026-09-18T18:30:00Z",
    cardChannelId: "   ",
  }));

  assert.equal(blank.kind, "invalid");
  assert.equal(readColumn(database, "SELECT COUNT(*) AS n FROM raid_roster_proposals", "n", Schema.Finite), 0);

  const plain = await run(d1, buildRosterProposal({ member_id: "lead" }, {
    proposalId: "p-plain",
    raidId: 1,
    localDate: "2026-09-22",
    now: NOW,
    expiresAt: "2026-09-18T18:30:00Z",
    seats: [{ character: "First20 Last20" }],
  }));

  assert.equal(plain.kind, "created");
  assert.deepEqual(intentRow("p-plain"), {
    status: "draft",
    card_channel_id: null,
    card_actor_id: null,
    card_intent_state: null,
    card_intent_attempts: 0,
    card_intent_updated_at: null,
  });

  const scoped = await run(d1, buildRosterProposal({ member_id: "lead" }, {
    proposalId: "p-web",
    raidId: 1,
    localDate: "2026-09-22",
    now: NOW,
    expiresAt: "2026-09-18T18:30:00Z",
    seats: [{ character: "First21 Last21" }],
    cardChannelId: "300000000000000002",
  }));

  assert.equal(scoped.kind, "created");
  assert.deepEqual(intentRow("p-web"), {
    status: "draft",
    card_channel_id: "300000000000000002",
    card_actor_id: "lead",
    card_intent_state: "pending",
    card_intent_attempts: 0,
    card_intent_updated_at: NOW,
  });

  const [firstClaim, secondClaim] = await Promise.all([
    run(d1, claimRosterProposalCardIntent("p-web", 0, 6, "2026-09-18T18:01:00Z", 60_000)),
    run(d1, claimRosterProposalCardIntent("p-web", 0, 6, "2026-09-18T18:01:00Z", 60_000)),
  ]);

  assert.deepEqual([firstClaim, secondClaim].sort(), [false, true], "only one concurrent claim wins an attempt");

  const replaced = await run(d1, buildRosterProposal({ member_id: "lead" }, {
    proposalId: "p-confirm",
    raidId: 1,
    localDate: "2026-09-22",
    now: "2026-09-18T18:02:00Z",
    expiresAt: "2026-09-18T18:32:00Z",
    seats: [{ character: "First20 Last20" }],
    cardChannelId: "300000000000000002",
  }));

  assert.equal(replaced.kind, "created");
  assert.equal(intentRow("p-web").status, "superseded");
  assert.equal(intentRow("p-web").card_intent_state, "skipped");
  assert.equal(intentRow("p-confirm").card_intent_state, "pending");

  assert.equal(await run(d1, createProposalAction({ member_id: "lead" }, {
    id: "confirm-p",
    proposalId: "p-confirm",
    actorId: "lead",
    action: "confirm",
    payload: "",
    now: "2026-09-18T18:03:00Z",
    expiresAt: "2026-09-18T18:32:00Z",
  })), "created");

  assert.equal(await run(d1, confirmRosterProposal({ member_id: "lead" }, {
    proposalId: "p-confirm",
    actionId: "confirm-p",
    now: "2026-09-18T18:03:00Z",
  })), "updated");

  assert.equal(intentRow("p-confirm").status, "confirmed");
  assert.equal(intentRow("p-confirm").card_intent_state, "skipped");
});

function raidJobEnv(d1: D1Database) {
  return {
    DB: d1,
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_BOT_TOKEN: "synthetic-token",
  };
}

function createRaidJob(d1: D1Database, id: string, payload: string, now: string) {
  return run(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "raid-command" }, {
    id,
    job_key: id,
    kind: "raid_command_post",
    payload,
    now,
  })));
}

test("isRosterProposalCardCurrent and processRaidCommandJob enforce swap revisions, expiry precision, malformed ids, and leave non-proposal jobs active", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  seedMember(database, "lead", "officer", '["raid_lead"]');
  seedMember(database, "main-a", "raider");
  seedMember(database, "sub-a", "raider");
  seedRaid(database);
  seedCharacter(database, 20, "main-a", "tank");
  seedCharacter(database, 21, "sub-a", "tank");
  seedSignup(database, "main-a", 20);
  seedSignup(database, "sub-a", 21);
  database.exec("UPDATE signups SET state = 'reserve' WHERE member_id = 'sub-a'");

  const built = await run(d1, buildRosterProposal({ member_id: "lead" }, {
    proposalId: "p-rev",
    raidId: 1,
    localDate: "2026-09-22",
    now: NOW,
    expiresAt: "2026-09-18T18:30:00Z",
  }));

  assert.equal(built.kind, "created");
  assert.equal(await run(d1, isRosterProposalCardCurrent("missing", 0, NOW)), false);
  assert.equal(await run(d1, isRosterProposalCardCurrent("p-rev", 0, "2026-09-18T18:29:59.999Z")), true);
  assert.equal(await run(d1, isRosterProposalCardCurrent("p-rev", 0, "2026-09-18T18:30:00.000Z")), false, "mixed fractional ISO boundary counts as expired");

  await run(d1, createProposalAction({ member_id: "lead" }, {
    id: "swap-1",
    proposalId: "p-rev",
    actorId: "lead",
    action: "swap",
    payload: "",
    now: NOW,
    expiresAt: "2026-09-18T18:30:00Z",
  }));

  assert.equal(await run(d1, isRosterProposalCardCurrent("p-rev", 0, NOW)), true, "unconsumed swap action does not invalidate revision 0");
  assert.equal(await run(d1, swapRosterProposal({ member_id: "lead" }, {
    proposalId: "p-rev",
    actionId: "swap-1",
    mainMember: "main-a",
    reserveMember: "sub-a",
    now: "2026-09-18T18:05:00Z",
  })), "updated");

  assert.equal(await run(d1, isRosterProposalCardCurrent("p-rev", 0, "2026-09-18T18:05:00Z")), false);
  assert.equal(await run(d1, isRosterProposalCardCurrent("p-rev", 1, "2026-09-18T18:05:00Z")), true);

  await run(d1, createProposalAction({ member_id: "lead" }, {
    id: "swap-2",
    proposalId: "p-rev",
    actorId: "lead",
    action: "swap",
    payload: "",
    now: "2026-09-18T18:06:00Z",
    expiresAt: "2026-09-18T18:30:00Z",
  }));

  assert.equal(await run(d1, swapRosterProposal({ member_id: "lead" }, {
    proposalId: "p-rev",
    actionId: "swap-2",
    mainMember: "sub-a",
    reserveMember: "main-a",
    now: "2026-09-18T18:06:00Z",
  })), "updated");

  assert.equal(await run(d1, isRosterProposalCardCurrent("p-rev", 1, "2026-09-18T18:06:00Z")), false);
  assert.equal(await run(d1, isRosterProposalCardCurrent("p-rev", 2, "2026-09-18T18:06:00Z")), true);

  const payload = JSON.stringify({ channel_id: "300000000000000002", message: { content: "card" } });

  const env = raidJobEnv(d1);

  for (const staleId of [
    "raid-command:roster-proposal:p-rev:1",
    "raid-command:roster-proposal:p-rev:0",
    "raid-command:roster-proposal:",
    "raid-command:roster-proposal:p-rev:abc",
  ]) {
    const created = await createRaidJob(d1, staleId, payload, "2026-09-18T18:06:00Z");

    let calls = 0;

    assert.equal(await run(env, processRaidCommandJob(created.job, env, withDiscordGlobalLimit(async () => {
      calls += 1;

      return Response.json({ id: "900000000000000300" });
    }, createDiscordGlobalLimit()), () => new Date("2026-09-18T18:06:00Z"))), true);

    assert.equal(calls, 0, `${staleId}: suppressed with zero Discord calls`);
    const finished = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: staleId })));

    assert.equal(finished?.state, "done");
    assert.equal(finished?.result_ref, null);
  }

  const confirmedJob = await createRaidJob(d1, "raid-command:roster-confirmed:1", payload, "2026-09-18T18:06:00Z");

  const posted: string[] = [];

  assert.equal(await run(env, processRaidCommandJob(confirmedJob.job, env, withDiscordGlobalLimit(async (input, init) => {
    const method = init?.method ?? "GET";

    if (method === "GET") return Response.json([]);
    posted.push(`${method} ${String(input)}`);

    return Response.json({ id: "900000000000000301" });
  }, createDiscordGlobalLimit()), () => new Date("2026-09-18T18:06:00Z"))), true);

  assert.equal(posted.length, 1, "non-proposal roster-confirmed job still delivers");

  const staleLease = await createRaidJob(d1, "raid-command:roster-proposal:p-rev", payload, NOW);

  database.prepare("UPDATE jobs SET state = 'enqueued', updated_at = ? WHERE id = ?").run(NOW, staleLease.job.id);
  const sent: string[] = [];

  await run(d1, runRaidCommandMaintenance({ JOBS: { async send({ id }) { sent.push(id); } } }, "2026-09-18T18:20:00Z"));

  assert.deepEqual(sent, [], "stale-lease enqueued revision-0 job is suppressed without re-enqueue");
  assert.equal((await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: staleLease.job.id }))))?.state, "done");
});

test("processRaidCommandJob stops a roster proposal card that expires between the check and the send", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  seedMember(database, "lead", "officer", '["raid_lead"]');
  seedMember(database, "main-a", "raider");
  seedRaid(database);
  seedCharacter(database, 20, "main-a", "tank");
  seedSignup(database, "main-a", 20);

  assert.equal((await run(d1, buildRosterProposal({ member_id: "lead" }, {
    proposalId: "p-send",
    raidId: 1,
    localDate: "2026-09-22",
    now: NOW,
    expiresAt: "2026-09-18T18:30:00Z",
  }))).kind, "created");

  const id = "raid-command:roster-proposal:p-send";

  const created = await createRaidJob(d1, id, JSON.stringify({ channel_id: "300000000000000002", message: { content: "card" } }), NOW);

  const env = raidJobEnv(d1);

  const methods: string[] = [];
  let clockCalls = 0;

  await run(env, processRaidCommandJob(created.job, env, withDiscordGlobalLimit(async (_input, init) => {
    const method = init?.method ?? "GET";

    methods.push(method);

    return Response.json(method === "GET" ? [] : { id: "900000000000000302" });
  }, createDiscordGlobalLimit()), () => {
    clockCalls += 1;

    return new Date(clockCalls > 2 ? "2026-09-18T18:31:00Z" : "2026-09-18T18:06:00Z");
  }));

  const finished = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id })));

  assert.deepEqual(methods, ["GET"]);
  assert.equal(finished?.state, "done");
  assert.equal(finished?.result_ref, null);
  assert.equal(readColumn(database, "SELECT COUNT(*) AS n FROM post_once_attempts", "n", Schema.Number), 0);
});

const SWAP_SECRET = "synthetic-swap-recovery-secret-over-32-chars";

const CHIEF_CHANNEL = "300000000000000002";

const OFFICERS_CHANNEL = "300000000000000001";

const OTHER_CHANNEL = "300000000000000099";

const replyContentSchema = Schema.Struct({ data: Schema.Struct({ content: Schema.String }) });

const cardIntentSchema = Schema.Struct({
  card_channel_id: Schema.NullOr(Schema.String),
  card_actor_id: Schema.NullOr(Schema.String),
  card_intent_state: Schema.NullOr(Schema.String),
  card_intent_attempts: Schema.Finite,
  card_intent_updated_at: Schema.NullOr(Schema.String),
});

const discordPostSchema = Schema.Struct({
  channelId: Schema.String,
  body: Schema.Struct({
    embeds: Schema.Array(looseObject),
    components: Schema.Array(Schema.Struct({
      type: Schema.Literal(1),
      components: Schema.Array(Schema.Struct({
        type: Schema.Literal(2),
        style: Schema.Finite,
        label: Schema.optional(Schema.String),
        custom_id: Schema.optional(Schema.String),
        disabled: Schema.optional(Schema.Boolean),
      })),
    })),
    allowed_mentions: Schema.optional(looseObject),
  }),
});

interface DbHookState {
  onBefore?: ((sql: string) => void) | undefined;
  onBatchBefore?: (() => void) | undefined;
  onBatchAfter?: (() => void | Promise<void>) | undefined;
}

function wrapD1(d1: D1Database, hooks: DbHookState): D1Database {
  const raw = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  const wrapStatement = (sql: string, stmt: D1PreparedStatement): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind(...values: D1Value[]) {
        return wrapStatement(sql, stmt.bind(...values));
      },
      async run(): Promise<D1Result> {
        hooks.onBefore?.(sql);

        return stmt.run();
      },
      async first<T extends object>(): Promise<T | null> {
        hooks.onBefore?.(sql);

        return stmt.first<T>();
      },
      async all<T extends object>(): Promise<{ readonly results: T[] }> {
        hooks.onBefore?.(sql);

        return stmt.all<T>();
      },
    };

    raw.set(wrapped, stmt);

    return wrapped;
  };

  return {
    prepare(query: string) {
      return wrapStatement(query, d1.prepare(query));
    },
    async batch(statements: readonly D1PreparedStatement[]): Promise<readonly D1Result[]> {
      if (d1.batch === undefined) throw new Error("Expected batch support in test D1");
      hooks.onBatchBefore?.();
      const results = await d1.batch(statements.map(stmt => raw.get(stmt) ?? stmt));

      await hooks.onBatchAfter?.();

      return results;
    },
  };
}

function createSwapFixture(options: { readonly channelId?: null; readonly officersChannelId?: string } = {}) {
  const { database, d1 } = openMigratedDatabase();
  const hooks: DbHookState = {};
  const db = wrapD1(d1, hooks);
  const sent: string[] = [];
  const posts: (typeof discordPostSchema.Type)[] = [];
  const requests: string[] = [];
  let messageSeq = 500;
  let onQueueSend: ((id: string) => void) | undefined;

  seedMember(database, "officer-1", "officer", '["raid_lead"]');
  seedMember(database, "officer-2", "officer");
  seedMember(database, "raider-main", "raider");
  seedMember(database, "raider-sub", "raider");
  seedMember(database, "raider-heal", "raider");
  seedRaid(database);
  seedCharacter(database, 20, "raider-main", "tank");
  seedCharacter(database, 21, "raider-sub", "tank");
  seedCharacter(database, 22, "raider-heal", "healer");
  seedSignup(database, "raider-main", 20);
  seedSignup(database, "raider-sub", 21);
  seedSignup(database, "raider-heal", 22);
  database.exec("UPDATE signups SET state = 'reserve' WHERE member_id IN ('raider-sub', 'raider-heal')");

  const queue = {
    async send({ id }: { readonly id: string }) {
      onQueueSend?.(id);
      sent.push(id);
    },
  };

  const transport: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const url = new URL(String(input));

    requests.push(`${method} ${url.pathname}`);

    if (method === "GET") return Response.json([]);
    const match = /^\/api\/v10\/channels\/([^/]+)\/messages$/u.exec(url.pathname);
    const channelId = match?.[1] ?? "";
    const parsedBody = Schema.decodeUnknownSync(discordPostSchema.fields.body)(JSON.parse(String(init?.body ?? "{}")));

    posts.push({ channelId, body: parsedBody });
    messageSeq += 1;

    return Response.json({ id: `900000000000000${messageSeq}` });
  };

  const baseEnv = {
    DB: db,
    JOBS: queue,
    FORM_SECRET: SWAP_SECRET,
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_GM_ROLE_ID: "600000000000000001",
    DISCORD_RANK_ROLE_IDS: "{}",
    DISCORD_RAID_SIGNUPS_CHANNEL_ID: "300000000000000003",
    DISCORD_OPTIONAL_RAIDS_CHANNEL_ID: "300000000000000004",
  };

  const withChief = options.channelId === null
    ? baseEnv
    : { ...baseEnv, DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: CHIEF_CHANNEL };

  const env = options.officersChannelId === undefined
    ? withChief
    : { ...withChief, DISCORD_OFFICERS_CHANNEL_ID: options.officersChannelId };

  const press = async (customId: string, params: {
    readonly actorId?: string;
    readonly channelId?: string | null;
    readonly id?: string;
    readonly now?: string;
    readonly type?: 3 | 5;
    readonly values?: ReadonlyMap<string, string>;
  } = {}) => {
    const response = await runPrepared(env, prepareRaidCommandComponent(
      {
        id: params.id ?? "interaction-swap-1",
        type: params.type ?? 5,
        actorId: params.actorId ?? "officer-1",
        token: "synthetic-token",
        channelId: params.channelId === undefined ? OTHER_CHANNEL : params.channelId,
        customId,
        values: params.values ?? new Map<string, string>(),
        selectedValues: [],
        messageId: "800000000000000001",
      },
      { env, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: params.now ?? "2026-09-18T18:05:00.000Z", context: { waitUntil() {} } },
    ));

    assert.ok(response !== null);

    return Schema.decodeUnknownSync(replyContentSchema)(await response.json()).data.content;
  };

  const buildInitialCard = async (proposalId = "p-swap", cardChannelId?: string) => {
    const buildInput = {
      proposalId,
      raidId: 1,
      localDate: "2026-09-22",
      now: NOW,
      expiresAt: "2026-09-18T18:30:00.000Z",
    };

    const built = await run(d1, buildRosterProposal({ member_id: "officer-1" }, cardChannelId === undefined ? buildInput : { ...buildInput, cardChannelId }));

    assert.equal(built.kind, "created");
    const raid = await run(d1, readRaid(1));

    assert.ok(raid !== null);
    const card = await run(d1, rosterProposalCard(built.proposal, raid, "officer-1", NOW, SWAP_SECRET, 0));

    assert.ok(card !== null);
    const buttons = card.payload.components?.[0]?.components ?? [];
    const swapCustomId = buttons.find(button => button.label === "Swap")?.custom_id;
    const confirmCustomId = buttons.find(button => button.label === "Confirm")?.custom_id;

    assert.ok(swapCustomId !== undefined && confirmCustomId !== undefined);

    return { proposal: built.proposal, raid, card, swapCustomId, confirmCustomId };
  };

  const intentOf = (proposalId: string) => requireRow(
    database,
    "SELECT card_channel_id, card_actor_id, card_intent_state, card_intent_attempts, card_intent_updated_at FROM raid_roster_proposals WHERE id = ?",
    [proposalId],
    cardIntentSchema,
  );

  const seatOf = (proposalId: string, memberId: string) => requireRow(
    database,
    "SELECT seat_kind FROM raid_roster_proposal_members WHERE proposal_id = ? AND member_id = ?",
    [proposalId, memberId],
    Schema.Struct({ seat_kind: Schema.String }),
  ).seat_kind;

  return {
    database,
    d1,
    db,
    env,
    hooks,
    queue,
    sent,
    posts,
    requests,
    transport,
    setOnQueueSend(fn: ((id: string) => void) | undefined) {
      onQueueSend = fn;
    },
    press,
    buildInitialCard,
    intentOf,
    seatOf,
    close: () => database.close(),
  };
}

test("maintenance recovers exactly one replacement card without interaction ID when a Discord swap is interrupted after committing", async t => {
  for (const breakAt of ["after-batch", "before-job"] as const) {
    const f = createSwapFixture();

    t.after(() => f.close());
    const { swapCustomId, confirmCustomId } = await f.buildInitialCard("p-swap-int");
    const values = new Map([["main", "raider-main"], ["reserve", "raider-sub"]]);

    if (breakAt === "after-batch") {
      f.hooks.onBatchAfter = () => { throw new Error("interrupted right after swap commit"); };
    } else {
      f.hooks.onBefore = sql => {
        if (sql.includes("INSERT OR IGNORE INTO jobs")) {
          throw new Error("interrupted before replacement card job");
        }
      };
    }

    await assert.rejects(
      () => f.press(swapCustomId, { values, channelId: OTHER_CHANNEL }),
      /interrupted/u,
      `${breakAt}: swap handler stops after commit`,
    );

    f.hooks.onBatchAfter = undefined;
    f.hooks.onBefore = undefined;

    assert.equal(f.seatOf("p-swap-int", "raider-main"), "reserve", `${breakAt}: main seat swapped`);
    assert.equal(f.seatOf("p-swap-int", "raider-sub"), "main", `${breakAt}: reserve seat swapped`);
    assert.match(await f.press(swapCustomId, { values }), /out of date/u, `${breakAt}: old swap button disabled`);
    assert.match(await f.press(confirmCustomId), /out of date/u, `${breakAt}: old confirm button disabled`);
    assert.equal(readColumn(f.database, "SELECT COUNT(*) AS n FROM jobs", "n", Schema.Finite), 0, `${breakAt}: no job before maintenance`);
    assert.deepEqual(f.sent, [], `${breakAt}: nothing queued before maintenance`);
    assert.equal(f.posts.length, 0, `${breakAt}: nothing posted before maintenance`);

    assert.deepEqual(f.intentOf("p-swap-int"), {
      card_channel_id: CHIEF_CHANNEL,
      card_actor_id: "officer-1",
      card_intent_state: "pending",
      card_intent_attempts: 0,
      card_intent_updated_at: "2026-09-18T18:05:00.000Z",
    }, `${breakAt}: scoped pending intent committed with swap`);

    const rawRow = JSON.stringify(f.database.prepare("SELECT * FROM raid_roster_proposals WHERE id = 'p-swap-int'").get());

    assert.equal(rawRow.includes(SWAP_SECRET), false, `${breakAt}: signing secret stays out of D1`);
    assert.equal(rawRow.includes("synthetic-bot-token"), false, `${breakAt}: bot token stays out of D1`);

    await run(f.d1, runRaidCommandMaintenance({ JOBS: f.queue }, "2026-09-18T18:06:00.000Z"));
    assert.equal(readColumn(f.database, "SELECT COUNT(*) AS n FROM jobs", "n", Schema.Finite), 0, `${breakAt}: maintenance without FORM_SECRET creates no job`);
    assert.equal(f.intentOf("p-swap-int").card_intent_attempts, 0, `${breakAt}: missing FORM_SECRET burns no attempt`);

    await run(f.d1, runRaidCommandMaintenance({ JOBS: f.queue, FORM_SECRET: SWAP_SECRET }, "2026-09-18T18:06:00.000Z"));
    const expectedJobId = "raid-command:roster-proposal:p-swap-int:1";

    assert.deepEqual(f.sent, [expectedJobId], `${breakAt}: maintenance enqueues revision-1 card once without interaction ID`);
    assert.equal(f.intentOf("p-swap-int").card_intent_state, "queued");
    const job = await run(f.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: expectedJobId })));

    assert.ok(job !== null);
    assert.equal(await run(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date("2026-09-18T18:06:00.000Z"))), true);
    assert.equal(f.posts.length, 1, `${breakAt}: replacement card posted once`);
    assert.equal(f.posts[0]?.channelId, CHIEF_CHANNEL, `${breakAt}: posted to configured officer channel, not interaction channel`);

    const updatedProposal = await run(f.d1, readRosterProposal("p-swap-int"));
    const raid = await run(f.d1, readRaid(1));

    assert.ok(updatedProposal !== null && raid !== null);
    const expectedCard = await run(f.d1, rosterProposalCard(updatedProposal, raid, "officer-1", "2026-09-18T18:06:00.000Z", SWAP_SECRET, 1));

    assert.ok(expectedCard !== null);
    assert.deepEqual(f.posts[0]?.body.embeds, expectedCard.payload.embeds, `${breakAt}: recovered card embed matches rosterProposalCard`);
    assert.deepEqual(f.posts[0]?.body.components, expectedCard.payload.components, `${breakAt}: recovered card buttons match rosterProposalCard`);

    await run(f.d1, runRaidCommandMaintenance({ JOBS: f.queue, FORM_SECRET: SWAP_SECRET }, "2026-09-18T18:10:00.000Z"));
    await run(f.d1, runRaidCommandMaintenance({ JOBS: f.queue, FORM_SECRET: SWAP_SECRET }, "2026-09-18T18:20:00.000Z"));
    assert.deepEqual(f.sent, [expectedJobId], `${breakAt}: repeated maintenance creates no duplicate queue message`);
    assert.equal(f.posts.length, 1, `${breakAt}: repeated maintenance posts no duplicate card`);
    assert.equal(readColumn(f.database, "SELECT COUNT(*) AS n FROM jobs", "n", Schema.Finite), 1);

    const newConfirm = f.posts[0]?.body.components[0]?.components.find(button => button.label === "Confirm")?.custom_id;

    assert.ok(newConfirm !== undefined);
    const confirmedReply = await f.press(newConfirm, { type: 3, now: "2026-09-18T18:21:00.000Z" });

    assert.match(confirmedReply, /^Roster confirmed\./u, `${breakAt}: fresh confirm control works`);
    assert.equal(f.database.prepare("SELECT state FROM signups WHERE member_id = 'raider-sub'").get()?.["state"], "in");
  }
});

test("normal Discord swap, post-job-create interruption, channel fallback, and unconfigured channel preserve delivery and intent state", async t => {
  const normal = createSwapFixture({ channelId: null, officersChannelId: OFFICERS_CHANNEL });

  t.after(() => normal.close());
  const { swapCustomId } = await normal.buildInitialCard("p-normal");
  const values = new Map([["main", "raider-main"], ["reserve", "raider-sub"]]);
  const reply = await normal.press(swapCustomId, { values, channelId: OTHER_CHANNEL });

  assert.equal(reply, "Seats swapped. Review the new card in #chief-of-staff. The old buttons are off.");
  assert.equal(normal.posts.length, 1);
  assert.equal(normal.posts[0]?.channelId, OFFICERS_CHANNEL, "falls back to officers channel when chief-of-staff is unset");
  assert.equal(normal.intentOf("p-normal").card_intent_state, "queued");
  await run(normal.d1, runRaidCommandMaintenance({ JOBS: normal.queue, FORM_SECRET: SWAP_SECRET }, "2026-09-18T18:10:00.000Z"));
  assert.deepEqual(normal.sent, ["raid-command:roster-proposal:p-normal:1"]);
  assert.equal(normal.posts.length, 1);

  const afterJob = createSwapFixture();

  t.after(() => afterJob.close());
  const afterJobCard = await afterJob.buildInitialCard("p-after-job");
  let sawJobCreate = false;

  afterJob.hooks.onBefore = sql => {
    if (sql.includes("INSERT OR IGNORE INTO jobs")) sawJobCreate = true;
    else if (sawJobCreate && sql.includes("SET card_intent_state = ?")) {
      throw new Error("interrupted before clearing pending intent");
    }
  };

  afterJob.setOnQueueSend(() => {
    throw new Error("interrupted before queue send");
  });

  await assert.rejects(() => afterJob.press(afterJobCard.swapCustomId, { values }), /queue send/u);
  afterJob.hooks.onBefore = undefined;
  afterJob.setOnQueueSend(undefined);
  assert.equal(afterJob.intentOf("p-after-job").card_intent_state, "pending");
  assert.equal(readColumn(afterJob.database, "SELECT COUNT(*) AS n FROM jobs", "n", Schema.Finite), 1);

  await run(afterJob.d1, runRaidCommandMaintenance({ JOBS: afterJob.queue, FORM_SECRET: SWAP_SECRET }, "2026-09-18T18:06:00.000Z"));
  assert.equal(afterJob.intentOf("p-after-job").card_intent_state, "queued");
  assert.deepEqual(afterJob.sent, ["raid-command:roster-proposal:p-after-job:1"]);
  const recoveredJob = await run(afterJob.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: "raid-command:roster-proposal:p-after-job:1" })));

  assert.ok(recoveredJob !== null);
  assert.equal(await run(afterJob.env, processRaidCommandJob(recoveredJob, afterJob.env, withDiscordGlobalLimit(afterJob.transport, createDiscordGlobalLimit()), () => new Date("2026-09-18T18:06:00.000Z"))), true);
  assert.equal(afterJob.posts.length, 1);

  const noChannel = createSwapFixture({ channelId: null });

  t.after(() => noChannel.close());
  const noChannelCard = await noChannel.buildInitialCard("p-no-channel", CHIEF_CHANNEL);

  assert.equal(noChannel.intentOf("p-no-channel").card_intent_state, "pending");
  const noChannelReply = await noChannel.press(noChannelCard.swapCustomId, { values });

  assert.equal(noChannelReply, "Seats swapped. Ask me to show the updated roster before you confirm.");
  assert.equal(noChannel.seatOf("p-no-channel", "raider-sub"), "main");
  assert.equal(noChannel.intentOf("p-no-channel").card_intent_state, "skipped");
  await run(noChannel.d1, runRaidCommandMaintenance({ JOBS: noChannel.queue, FORM_SECRET: SWAP_SECRET }, "2026-09-18T18:06:00.000Z"));
  assert.equal(readColumn(noChannel.database, "SELECT COUNT(*) AS n FROM jobs", "n", Schema.Finite), 0);
  assert.deepEqual(noChannel.sent, []);
});

test("a delayed Discord swap cannot queue a newer card in the earlier channel", async t => {
  const f = createSwapFixture();

  t.after(() => f.close());
  const proposalId = "p-delayed";
  const initial = await f.buildInitialCard(proposalId);
  const now = "2026-09-18T18:06:00.000Z";

  f.hooks.onBatchAfter = async () => {
    await run(f.d1, runRaidCommandMaintenance({ JOBS: f.queue, FORM_SECRET: SWAP_SECRET }, now));
    const actionId = requireRow(f.database, "SELECT id FROM raid_command_actions WHERE proposal_id = ? AND action = 'swap' AND consumed_at IS NULL", [proposalId], Schema.Struct({ id: Schema.String })).id;

    assert.equal(await run(f.d1, swapRosterProposal({ member_id: "officer-2" }, {
      proposalId, actionId, mainMember: "raider-sub", reserveMember: "raider-main", now, cardChannelId: OTHER_CHANNEL,
    })), "updated");
  };

  await f.press(initial.swapCustomId, { values: new Map([["main", "raider-main"], ["reserve", "raider-sub"]]) });
  assert.equal(f.intentOf(proposalId).card_intent_state, "pending");
  assert.equal(f.posts.length, 0);
  await run(f.d1, runRaidCommandMaintenance({ JOBS: f.queue, FORM_SECRET: SWAP_SECRET }, now));
  const job = await run(f.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: "raid-command:roster-proposal:p-delayed:2" })));

  assert.ok(job);
  await run(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(now)));
  assert.deepEqual(f.posts.map(post => post.channelId), [OTHER_CHANNEL]);
});

test("swap card recovery handles stale revisions, consecutive swaps, queued prior revisions, and concurrent revision races", async t => {
  const f = createSwapFixture();

  t.after(() => f.close());
  const initial = await f.buildInitialCard("p-multi", CHIEF_CHANNEL);

  await createRaidJob(f.d1, "raid-command:roster-proposal:p-multi", JSON.stringify({ channel_id: CHIEF_CHANNEL, message: initial.card.payload }), NOW);

  assert.equal(await run(f.d1, setRosterProposalCardIntentState("p-multi", "queued", NOW, undefined, 0)), true);

  f.hooks.onBatchAfter = () => { throw new Error("interrupted swap 1"); };

  await assert.rejects(
    () => f.press(initial.swapCustomId, { values: new Map([["main", "raider-main"], ["reserve", "raider-sub"]]) }),
    /interrupted swap 1/u,
  );

  f.hooks.onBatchAfter = undefined;
  assert.equal(f.intentOf("p-multi").card_intent_state, "pending");

  assert.equal(await run(f.d1, setRosterProposalCardIntentState("p-multi", "skipped", "2026-09-18T18:05:30.000Z")), false, "default revision 0 cannot clobber revision 1");
  assert.equal(f.intentOf("p-multi").card_intent_state, "pending");

  const rev1Proposal = await run(f.d1, readRosterProposal("p-multi"));

  assert.ok(rev1Proposal !== null);
  const rev1Card = await run(f.d1, rosterProposalCard(rev1Proposal, initial.raid, "officer-1", "2026-09-18T18:06:00.000Z", SWAP_SECRET, 1));

  assert.ok(rev1Card !== null);
  const rev1Swap = rev1Card.payload.components?.[0]?.components.find(button => button.label === "Swap")?.custom_id;

  assert.ok(rev1Swap !== undefined);

  await createRaidJob(f.d1, "raid-command:roster-proposal:p-multi:1", JSON.stringify({ channel_id: CHIEF_CHANNEL, message: rev1Card.payload }), "2026-09-18T18:06:00.000Z");

  f.database.prepare("UPDATE raid_roster_proposals SET card_intent_state = 'failed', card_intent_attempts = ?, card_intent_updated_at = ? WHERE id = 'p-multi'")
    .run(MAX_JOB_ATTEMPTS, "2026-09-18T18:06:00.000Z");

  f.database.exec("UPDATE members SET rank = 'raider' WHERE id = 'officer-1'");
  f.hooks.onBatchAfter = () => { throw new Error("interrupted swap 2"); };

  await assert.rejects(
    () => f.press(rev1Swap, {
      actorId: "officer-2",
      now: "2026-09-18T18:06:10.000Z",
      values: new Map([["main", "raider-sub"], ["reserve", "raider-main"]]),
    }),
    /interrupted swap 2/u,
  );

  f.hooks.onBatchAfter = undefined;
  assert.deepEqual(f.intentOf("p-multi"), {
    card_channel_id: CHIEF_CHANNEL,
    card_actor_id: "officer-2",
    card_intent_state: "pending",
    card_intent_attempts: 0,
    card_intent_updated_at: "2026-09-18T18:06:10.000Z",
  }, "new swap resets failed/exhausted attempts and attributes card intent to swapping officer");

  for (const staleRevision of [0, 1]) {
    assert.equal(await run(f.d1, claimRosterProposalCardIntent("p-multi", 0, MAX_JOB_ATTEMPTS, "2026-09-18T18:06:15.000Z", 60_000, staleRevision)), false);
    assert.equal(await run(f.d1, setRosterProposalCardIntentState("p-multi", "queued", "2026-09-18T18:06:15.000Z", undefined, staleRevision)), false);
    assert.equal(await run(f.d1, setRosterProposalCardIntentState("p-multi", "skipped", "2026-09-18T18:06:15.000Z", undefined, staleRevision)), false);
  }

  assert.equal(f.intentOf("p-multi").card_intent_attempts, 0);

  await run(f.d1, runRaidCommandMaintenance({ JOBS: f.queue, FORM_SECRET: SWAP_SECRET }, "2026-09-18T18:06:15.000Z"));
  assert.deepEqual(f.sent, ["raid-command:roster-proposal:p-multi:2"], "only revision-2 card is queued immediately without backoff");

  for (const id of ["raid-command:roster-proposal:p-multi", "raid-command:roster-proposal:p-multi:1"]) {
    const prior = await run(f.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id })));
    assert.equal(prior?.state, "done", id);
    assert.equal(prior?.result_ref, null, id);
  }

  const rev2Job = await run(f.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: "raid-command:roster-proposal:p-multi:2" })));

  assert.ok(rev2Job !== null);
  assert.equal(await run(f.env, processRaidCommandJob(rev2Job, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date("2026-09-18T18:06:15.000Z"))), true);
  assert.equal(f.posts.length, 1);

  for (const racePoint of ["before-claim", "during-build", "before-queue", "during-queue"] as const) {
    const race = createSwapFixture();

    t.after(() => race.close());
    const start = await race.buildInitialCard("p-race");

    race.hooks.onBatchAfter = () => { throw new Error("interrupted rev 1"); };

    await assert.rejects(
      () => race.press(start.swapCustomId, { values: new Map([["main", "raider-main"], ["reserve", "raider-sub"]]) }),
      /interrupted rev 1/u,
    );

    race.hooks.onBatchAfter = undefined;
    assert.equal(await run(race.d1, createProposalAction({ member_id: "officer-2" }, {
      id: "swap-race-2",
      proposalId: "p-race",
      actorId: "officer-2",
      action: "swap",
      payload: "",
      now: "2026-09-18T18:05:30.000Z",
      expiresAt: "2026-09-18T18:30:00.000Z",
    })), "created");

    let raced = false;

    const commitRev2 = () => {
      if (raced) return;
      raced = true;
      race.database.prepare("UPDATE raid_roster_proposal_members SET seat_kind = CASE WHEN member_id = 'raider-sub' THEN 'reserve' ELSE 'main' END WHERE proposal_id = 'p-race' AND member_id IN ('raider-sub', 'raider-main')").run();
      race.database.prepare("UPDATE raid_command_actions SET consumed_at = '2026-09-18T18:06:01.000Z' WHERE id = 'swap-race-2'").run();
      race.database.prepare("UPDATE raid_roster_proposals SET card_channel_id = ?, card_actor_id = 'officer-2', card_intent_state = 'pending', card_intent_attempts = 0, card_intent_updated_at = '2026-09-18T18:06:01.000Z' WHERE id = 'p-race'")
        .run(CHIEF_CHANNEL);
    };

    let sawClaim = false;
    let sawActionInsert = 0;

    race.hooks.onBefore = sql => {
      if (sql.includes("card_intent_attempts = card_intent_attempts + 1")) {
        if (racePoint === "before-claim") commitRev2();
        sawClaim = true;
      } else if (racePoint === "during-build" && sawClaim && sql.includes("SELECT COUNT(*) AS n FROM raid_command_actions")) {
        commitRev2();
      } else if (racePoint === "before-queue" && sawClaim && sql.includes("INSERT OR IGNORE INTO raid_command_actions")) {
        sawActionInsert += 1;

        if (sawActionInsert === 2) commitRev2();
      } else if (racePoint === "during-queue" && sawClaim && sql.includes("INSERT OR IGNORE INTO jobs")) {
        commitRev2();
      }
    };

    await run(race.db, runRaidCommandMaintenance({ JOBS: race.queue, FORM_SECRET: SWAP_SECRET }, "2026-09-18T18:06:00.000Z"));
    race.hooks.onBefore = undefined;
    assert.equal(raced, true, `${racePoint}: injected rev-2 commit ran`);
    assert.equal(race.intentOf("p-race").card_intent_state, "pending", `${racePoint}: stale rev-1 recovery must not clear rev-2 pending intent`);
    assert.equal(race.intentOf("p-race").card_intent_attempts, 0, `${racePoint}: stale rev-1 recovery must not burn rev-2 attempt count`);

    await run(race.d1, runRaidCommandMaintenance({ JOBS: race.queue, FORM_SECRET: SWAP_SECRET }, "2026-09-18T18:06:05.000Z"));
    assert.deepEqual(race.sent.filter(id => id === "raid-command:roster-proposal:p-race:2"), ["raid-command:roster-proposal:p-race:2"]);

    for (const queuedId of race.sent) {
      const queuedJob = await run(race.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: queuedId })));

      if (queuedJob !== null) {
        await run(race.env, processRaidCommandJob(queuedJob, race.env, withDiscordGlobalLimit(race.transport, createDiscordGlobalLimit()), () => new Date("2026-09-18T18:06:05.000Z")));
      }
    }

    assert.equal(race.posts.length, 1, `${racePoint}: only rev-2 card posts to Discord`);
  }

  for (const reason of ["confirmed", "superseded", "expired", "cancelled", "started", "demoted", "direct-no-channel"] as const) {
    const stale = createSwapFixture();

    t.after(() => stale.close());
    const start = await stale.buildInitialCard("p-stale", reason === "direct-no-channel" ? CHIEF_CHANNEL : undefined);

    if (reason === "direct-no-channel") {
      const swapActionId = requireRow(stale.database, "SELECT id FROM raid_command_actions WHERE proposal_id = 'p-stale' AND action = 'swap'", [], Schema.Struct({ id: Schema.String })).id;

      assert.equal(await run(stale.d1, swapRosterProposal({ member_id: "officer-1" }, {
        proposalId: "p-stale",
        actionId: swapActionId,
        mainMember: "raider-main",
        reserveMember: "raider-sub",
        now: "2026-09-18T18:05:00.000Z",
      })), "updated");

      assert.equal(stale.intentOf("p-stale").card_intent_state, "skipped");
    } else {
      stale.hooks.onBatchAfter = () => { throw new Error("interrupted"); };

      await assert.rejects(
        () => stale.press(start.swapCustomId, { values: new Map([["main", "raider-main"], ["reserve", "raider-sub"]]) }),
        /interrupted/u,
      );

      stale.hooks.onBatchAfter = undefined;

      if (reason === "confirmed") {
        assert.equal(await run(stale.d1, createProposalAction({ member_id: "officer-1" }, {
          id: "confirm-stale",
          proposalId: "p-stale",
          actorId: "officer-1",
          action: "confirm",
          payload: "",
          now: "2026-09-18T18:06:00.000Z",
          expiresAt: "2026-09-18T18:30:00.000Z",
        })), "created");

        assert.equal(await run(stale.d1, confirmRosterProposal({ member_id: "officer-1" }, {
          proposalId: "p-stale",
          actionId: "confirm-stale",
          now: "2026-09-18T18:06:00.000Z",
        })), "updated");
      } else if (reason === "superseded") {
        stale.database.exec("UPDATE raid_roster_proposals SET status = 'superseded' WHERE id = 'p-stale'");
      } else if (reason === "cancelled") {
        stale.database.exec("UPDATE raids SET status = 'cancelled' WHERE id = 1");
      } else if (reason === "started") {
        stale.database.exec("UPDATE raids SET starts_at = '2026-09-18T18:05:00.000Z' WHERE id = 1");
      } else if (reason === "demoted") {
        stale.database.exec("UPDATE members SET rank = 'raider' WHERE id = 'officer-1'");
      }
    }

    const tick = reason === "expired" ? "2026-09-18T18:30:00.000Z" : "2026-09-18T18:07:00.000Z";

    await run(stale.d1, runRaidCommandMaintenance({ JOBS: stale.queue, FORM_SECRET: SWAP_SECRET }, tick));
    assert.equal(stale.intentOf("p-stale").card_intent_state, "skipped", `${reason}: intent is skipped`);
    assert.equal(readColumn(stale.database, "SELECT COUNT(*) AS n FROM jobs", "n", Schema.Finite), 0, `${reason}: no job created`);
    assert.deepEqual(stale.sent, [], `${reason}: nothing queued`);
  }
});

test("denied and invalid swap controls and inputs change no seats, controls, or card intent", async t => {
  const f = createSwapFixture();

  t.after(() => f.close());
  const { swapCustomId } = await f.buildInitialCard("p-deny");
  const validValues = new Map([["main", "raider-main"], ["reserve", "raider-sub"]]);

  const expectUnchanged = (label: string) => {
    assert.equal(f.seatOf("p-deny", "raider-main"), "main", `${label}: main unchanged`);
    assert.equal(f.seatOf("p-deny", "raider-sub"), "reserve", `${label}: reserve unchanged`);
    assert.equal(readColumn(f.database, "SELECT COUNT(*) AS n FROM raid_command_actions WHERE proposal_id = 'p-deny' AND consumed_at IS NOT NULL", "n", Schema.Finite), 0, `${label}: controls remain active`);
    assert.deepEqual(f.intentOf("p-deny"), {
      card_channel_id: null,
      card_actor_id: null,
      card_intent_state: null,
      card_intent_attempts: 0,
      card_intent_updated_at: null,
    }, `${label}: intent unchanged`);
  };

  assert.match(await f.press(swapCustomId, { actorId: "raider-main", values: validValues }), /Only current officers/u);
  expectUnchanged("raider");

  f.database.exec("UPDATE members SET left_at = '2026-09-18T18:01:00.000Z' WHERE id = 'officer-2'");
  assert.match(await f.press(swapCustomId, { actorId: "officer-2", values: validValues }), /Only current officers/u);
  expectUnchanged("archived officer");
  f.database.exec("UPDATE members SET left_at = NULL WHERE id = 'officer-2'");

  assert.match(await f.press(`${swapCustomId}tampered`, { values: validValues }), /isn't valid/u);
  expectUnchanged("tampered signature");

  const missingRef = await signCommandId("raid", "swap", "missing-action-id", SWAP_SECRET);

  assert.match(await f.press(missingRef, { values: validValues }), /out of date/u);
  expectUnchanged("missing action");

  const confirmActionId = requireRow(f.database, "SELECT id FROM raid_command_actions WHERE proposal_id = 'p-deny' AND action = 'confirm'", [], Schema.Struct({ id: Schema.String })).id;
  const wrongAction = await signCommandId("raid", "swap", confirmActionId, SWAP_SECRET);

  assert.match(await f.press(wrongAction, { values: validValues }), /out of date/u);
  expectUnchanged("wrong action type");

  for (const [label, values] of [
    ["same member", new Map([["main", "raider-main"], ["reserve", "raider-main"]])],
    ["both main", new Map([["main", "raider-main"], ["reserve", "First20 Last20"]])],
    ["both reserve", new Map([["main", "raider-sub"], ["reserve", "raider-heal"]])],
    ["mismatched role", new Map([["main", "raider-main"], ["reserve", "raider-heal"]])],
    ["unknown member", new Map([["main", "ghost"], ["reserve", "raider-sub"]])],
  ] as const) {
    assert.match(await f.press(swapCustomId, { values }), /same role/u, label);
    expectUnchanged(label);
  }

  assert.match(await f.press(swapCustomId, { now: "2026-09-18T18:30:00.000Z", values: validValues }), /expired/u);
  expectUnchanged("expired proposal");

  const swapActionId = requireRow(f.database, "SELECT id FROM raid_command_actions WHERE proposal_id = 'p-deny' AND action = 'swap'", [], Schema.Struct({ id: Schema.String })).id;

  assert.equal(await run(f.d1, swapRosterProposal({ member_id: "raider-main" }, {
    proposalId: "p-deny",
    actionId: swapActionId,
    mainMember: "raider-main",
    reserveMember: "raider-sub",
    now: "2026-09-18T18:05:00.000Z",
    cardChannelId: "   ",
  })), "not_authorized", "authorization precedes cardChannelId validation");

  for (const badChannel of ["   ", "1".repeat(101)]) {
    assert.equal(await run(f.d1, swapRosterProposal({ member_id: "officer-1" }, {
      proposalId: "p-deny",
      actionId: swapActionId,
      mainMember: "raider-main",
      reserveMember: "raider-sub",
      now: "2026-09-18T18:05:00.000Z",
      cardChannelId: badChannel,
    })), "invalid_selection");
    expectUnchanged(`bad channel length ${badChannel.length}`);
  }

  assert.equal(await run(f.d1, swapRosterProposal({ member_id: "officer-1" }, {
    proposalId: "p-deny",
    actionId: swapActionId,
    mainMember: "raider-main",
    reserveMember: "raider-sub",
    now: "not-a-date",
    cardChannelId: CHIEF_CHANNEL,
  })), "invalid_selection");
  expectUnchanged("invalid now");

  const noBatchDb: D1Database = { prepare: query => f.d1.prepare(query) };

  await assert.rejects(() => run(noBatchDb, swapRosterProposal({ member_id: "officer-1" }, {
    proposalId: "p-deny",
    actionId: swapActionId,
    mainMember: "raider-main",
    reserveMember: "raider-sub",
    now: "2026-09-18T18:05:00.000Z",
    cardChannelId: CHIEF_CHANNEL,
  })), /batch support/u);
  expectUnchanged("missing batch");

  f.hooks.onBatchBefore = () => {
    f.database.exec("UPDATE members SET rank = 'raider' WHERE id = 'officer-2'");
  };

  assert.equal(await run(f.db, swapRosterProposal({ member_id: "officer-2" }, {
    proposalId: "p-deny",
    actionId: swapActionId,
    mainMember: "raider-main",
    reserveMember: "raider-sub",
    now: "2026-09-18T18:05:00.000Z",
    cardChannelId: CHIEF_CHANNEL,
  })), "already_done");
  f.hooks.onBatchBefore = undefined;
  expectUnchanged("demoted before batch");

  await run(f.d1, runRaidCommandMaintenance({ JOBS: f.queue, FORM_SECRET: SWAP_SECRET }, "2026-09-18T18:06:00.000Z"));
  assert.equal(readColumn(f.database, "SELECT COUNT(*) AS n FROM jobs", "n", Schema.Finite), 0);
  assert.deepEqual(f.sent, []);
});

test("a guild date with different start times requires a raid ID", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  const officer = "400000000000000002";
  const raider = "400000000000000011";
  const now = "2026-09-23T06:00:00.000Z";

  seedMember(database, officer, "officer", '["raid_lead"]');
  seedMember(database, raider, "raider");
  seedCharacter(database, 10, raider, "tank");
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES
      (31, '2026-09-23T00:00:00.000Z', '2026-09-23T02:00:00.000Z', 'Karazhan', 'Onyx Karazhan', 10, 0, 'done'),
      (32, '2026-09-23T02:30:00.000Z', '2026-09-23T04:30:00.000Z', 'Karazhan', 'Amber Karazhan', 10, 0, 'done')
  `).run();
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (31, ?, 10, 'in', ?)").run(raider, NOW);

  const resolved = await run(d1, resolveRaidWrite("2026-09-22", now, officer));

  assert.equal(resolved.kind, "ambiguous");

  if (resolved.kind === "ambiguous") assert.deepEqual(resolved.raids.map(item => item.id), [31, 32]);

  const env = {
    DB: d1,
    FORM_SECRET: "synthetic-raid-commands-secret-over-32-chars",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_RAID_CHANNEL_ID: "300000000000000003",
    DISCORD_BOT_TOKEN: "test",
    JOBS: { async send() {} },
  };

  const reply = await run(env, handleRaidCommand({
    id: "900000000000000101",
    actorId: officer,
    token: "t",
    channelId: null,
    name: "raid",
    path: ["raid", "attendance"],
    values: new Map([["raid", "2026-09-22"], ["member", raider], ["status", "present"]]),
    users: {},
  }, { env, transport: unreadDiscord, now }));

  const text = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await reply?.json()).data.content;

  assert.match(text, /#31/u);
  assert.match(text, /#32/u);
  assert.match(text, /Nothing changed\.$/u);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM attendance").get()?.["n"], 0);
});

test("a reserve who played can receive explicit attendance", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  const officer = "400000000000000002";
  const reserve = "400000000000000012";
  const afterStart = "2026-09-23T02:00:00.000Z";

  seedMember(database, officer, "officer", '["raid_lead"]');
  seedMember(database, reserve, "reserve");
  seedCharacter(database, 11, reserve, "healer");
  seedRaid(database, 1, 0);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 11, 'reserve', ?)").run(reserve, NOW);

  const env = {
    DB: d1,
    FORM_SECRET: "synthetic-raid-commands-secret-over-32-chars",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_RAID_CHANNEL_ID: "300000000000000003",
    DISCORD_BOT_TOKEN: "test",
    JOBS: { async send() {} },
  };

  const reply = await run(env, handleRaidCommand({
    id: "900000000000000102",
    actorId: officer,
    token: "t",
    channelId: null,
    name: "raid",
    path: ["raid", "attendance"],
    values: new Map([["raid", "1"], ["member", reserve], ["status", "present"]]),
    users: {},
  }, { env, transport: unreadDiscord, now: afterStart }));

  assert.match(await reply?.text() ?? "", /Attendance saved/u);
  assert.deepEqual(
    { ...database.prepare("SELECT status, minutes FROM attendance WHERE raid_id = 1 AND member_id = ?").get(reserve) },
    { status: "present", minutes: 120 },
  );
});

test("guild-date selection compares timestamps as instants across midnight boundaries and formats", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  const officer = "400000000000000002";
  seedMember(database, officer, "officer", '["raid_lead"]');

  database.prepare(
    "INSERT INTO raids (id, title, instance, size, starts_at, ends_at, status, is_optional) VALUES (1, 'Sep 22 Midnight', 'Karazhan', 10, '2026-09-22T05:00:00.000Z', '2026-09-22T07:00:00.000Z', 'planned', 0)",
  ).run();
  database.prepare(
    "INSERT INTO raids (id, title, instance, size, starts_at, ends_at, status, is_optional) VALUES (2, 'Sep 23 Midnight', 'Karazhan', 10, '2026-09-23T05:00:00.000Z', '2026-09-23T07:00:00.000Z', 'planned', 0)",
  ).run();

  const writeSel = await run(d1, resolveRaidWrite("2026-09-22", "2026-09-23T12:00:00Z", officer));
  assert.equal(writeSel.kind, "selected");
  assert.equal(writeSel.raid.id, 1);

  const withdrawSel = await run(d1, resolveWithdrawalRaids("2026-09-22", "2026-09-22T04:00:00Z"));
  assert.equal(withdrawSel.kind, "selected");
  assert.deepEqual(withdrawSel.raids.map(r => r.id), [1]);

  database.prepare("UPDATE raids SET starts_at = '2026-09-22T05:00:00Z' WHERE id = 1").run();
  database.prepare("UPDATE raids SET starts_at = '2026-09-23T05:00:00Z' WHERE id = 2").run();

  const writeSelNoMs = await run(d1, resolveRaidWrite("2026-09-22", "2026-09-23T12:00:00.000Z", officer));
  assert.equal(writeSelNoMs.kind, "selected");
  assert.equal(writeSelNoMs.raid.id, 1);

  const withdrawSelNoMs = await run(d1, resolveWithdrawalRaids("2026-09-22", "2026-09-22T04:00:00.000Z"));
  assert.equal(withdrawSelNoMs.kind, "selected");
  assert.deepEqual(withdrawSelNoMs.raids.map(r => r.id), [1]);
});

test("long ambiguity replies stay within Discord content limits for officer writes and withdrawals", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  const officer = "400000000000000002";
  const raider = "400000000000000012";
  seedMember(database, officer, "officer", '["raid_lead"]');
  seedMember(database, raider, "raider");

  const longTitle = "Very Long Parallel Raid Crew Title ".repeat(3).slice(0, 80);

  for (let id = 100; id < 125; id += 1) {
    database.prepare(
      "INSERT INTO raids (id, title, instance, size, starts_at, ends_at, status, is_optional) VALUES (?, ?, 'Karazhan', 10, '2026-09-23T01:00:00.000Z', '2026-09-23T03:00:00.000Z', 'planned', 0)",
    ).run(id, `${longTitle} ${id}`);
  }

  const env = {
    DB: d1,
    FORM_SECRET: "synthetic-raid-commands-secret-over-32-chars",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_RAID_CHANNEL_ID: "300000000000000003",
    DISCORD_BOT_TOKEN: "test",
    JOBS: { async send() {} },
  };

  const writeReply = await run(env, handleRaidCommand({
    id: "900000000000000103",
    actorId: officer,
    token: "t",
    channelId: null,
    name: "raid",
    path: ["raid", "attendance"],
    values: new Map([["member", raider], ["status", "present"]]),
    users: {},
  }, { env, transport: unreadDiscord, now: "2026-09-23T02:00:00.000Z" }));

  const writeText = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await writeReply?.json()).data.content;
  assert.ok(writeText.length <= 2_000, `length=${writeText.length}`);
  assert.match(writeText, /and 15 more\./u);
  assert.match(writeText, /Nothing changed\.$/u);

  const withdrawReply = await run(env, signupWithdraw({
    id: "900000000000000104",
    actorId: raider,
    token: "t",
    channelId: null,
    name: "raid",
    path: ["raid", "withdraw"],
    values: new Map([["raid", "2026-09-22"]]),
    users: {},
  }, { env, transport: unreadDiscord, now: "2026-09-22T12:00:00.000Z" }));

  const withdrawText = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await withdrawReply?.json()).data.content;
  assert.ok(withdrawText.length <= 2_000, `length=${withdrawText.length}`);
  assert.match(withdrawText, /and 15 more\./u);
  assert.match(withdrawText, /Your signups are unchanged\./u);
});
