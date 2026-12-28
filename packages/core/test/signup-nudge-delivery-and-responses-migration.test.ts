import assert from "node:assert/strict";
import { test } from "node:test";
import { openBefore } from "./migration.ts";

test("migration 202 adds raid_member_responses, legacy_raid_signup_receipts, raids.signup_closes_at, and signup_nudges delivery columns with explicit signup backfill", t => {
  const { database, sql } = openBefore("202_signup_nudge_delivery_and_responses.sql");

  t.after(() => database.close());
  database.exec(`
    INSERT INTO members (id, display_name, joined_at) VALUES
      ('member-explicit-in', 'Explicit In', '2026-09-01T00:00:00Z'),
      ('member-explicit-late', 'Explicit Late', '2026-09-01T00:00:00Z'),
      ('member-explicit-wait', 'Explicit Wait', '2026-09-01T00:00:00Z'),
      ('member-auto-seat', 'Auto Seat', '2026-09-01T00:00:00Z'),
      ('member-omitted', 'Omitted', '2026-09-01T00:00:00Z'),
      ('member-away', 'Away', '2026-09-01T00:00:00Z');
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
      (1, 'member-auto-seat', 'Auto', 'Tank', 'warrior', 'protection', 'tank', 1);
    INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status)
    VALUES (1, '2026-09-21T01:00:00Z', '2026-09-21T03:00:00Z', 'Hyjal Summit', 'Onyx Hyjal', 20, 0, 'planned');
    INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_at)
    VALUES ('p-auto', 1, 'member-auto-seat', 'confirmed', '2026-09-21T01:00:00Z', '2026-09-18T00:00:00Z', '2026-09-18T01:00:00Z');
    INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at)
    VALUES ('p-auto', 1, 'member-auto-seat', 1, 'tank', 'main', 1, 'none', '');
    INSERT INTO signups (raid_id, member_id, character_id, state, event_place, updated_at, roster_omitted_at) VALUES
      (1, 'member-explicit-in', NULL, 'in', NULL, '2026-09-15T00:00:00Z', NULL),
      (1, 'member-explicit-late', NULL, 'late', NULL, '2026-09-15T00:00:00Z', NULL),
      (1, 'member-explicit-wait', NULL, 'reserve', 'dps:waiting', '2026-09-15T00:00:00Z', NULL),
      (1, 'member-auto-seat', 1, 'in', NULL, '2026-09-18T01:00:00Z', NULL),
      (1, 'member-omitted', NULL, 'out', NULL, '2026-09-18T01:00:00Z', '2026-09-18T01:00:00Z'),
      (1, 'member-away', NULL, 'out', NULL, '2026-09-18T02:00:00Z', NULL);
    INSERT INTO signup_nudges (raid_id, member_id, state, attempts, created_at, updated_at)
    VALUES (1, 'member-explicit-in', 'sending', 1, '2026-09-20T01:00:00Z', '2026-09-20T01:00:00Z');
  `);

  database.exec(sql);

  assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);

  const legacyNudge = database.prepare(
    "SELECT state, dm_channel_id, result_ref, claim_generation, claimed_at, next_attempt_at, schedule_version FROM signup_nudges WHERE raid_id = 1 AND member_id = 'member-explicit-in'",
  ).get();

  assert.deepEqual({ ...legacyNudge }, {
    state: "sending",
    dm_channel_id: null,
    result_ref: null,
    claim_generation: 0,
    claimed_at: null,
    next_attempt_at: null,
    schedule_version: null,
  });

  const raidRow = database.prepare("SELECT signup_closes_at FROM raids WHERE id = 1").get();

  assert.deepEqual({ ...raidRow }, { signup_closes_at: null });

  const responses = database.prepare(
    "SELECT member_id, state, source FROM raid_member_responses WHERE raid_id = 1 ORDER BY member_id",
  ).all().map(row => ({ ...row }));

  assert.deepEqual(responses, [
    { member_id: "member-auto-seat", state: "pending", source: "roster" },
    { member_id: "member-away", state: "away", source: "migration" },
    { member_id: "member-explicit-in", state: "confirmed", source: "migration" },
    { member_id: "member-explicit-late", state: "confirmed", source: "migration" },
    { member_id: "member-explicit-wait", state: "confirmed", source: "migration" },
  ]);

  database.prepare(
    "INSERT INTO legacy_raid_signup_receipts (raid_id, member_id, operation_id, digest, outcome, placement, created_at) VALUES (1, 'member-explicit-in', 'discord:reminder:op1', 'abc', 'signed', 'confirmed', '2026-09-20T01:00:00Z')",
  ).run();

  assert.throws(() => {
    database.prepare(
      "INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at) VALUES (1, 'member-omitted', 'invalid', NULL, 'roster', '2026-09-20T01:00:00Z')",
    ).run();
  });

  assert.throws(() => {
    database.prepare(
      "UPDATE raid_member_responses SET decision_seq = 0 WHERE raid_id = 1 AND member_id = 'member-explicit-in'",
    ).run();
  });

  database.prepare("DELETE FROM signup_nudges WHERE raid_id = 1").run();
  database.prepare("DELETE FROM signups WHERE raid_id = 1").run();
  database.prepare("DELETE FROM raid_roster_proposal_members WHERE raid_id = 1").run();
  database.prepare("DELETE FROM raid_roster_proposals WHERE raid_id = 1").run();
  database.prepare("DELETE FROM raids WHERE id = 1").run();
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_member_responses").get()?.["n"], 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM legacy_raid_signup_receipts").get()?.["n"], 0);
});
