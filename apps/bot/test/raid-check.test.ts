import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { raidCheckReport } from "../src/raid-check.ts";
import { run } from "./run-effect.ts";

const NOW = "2026-09-18T18:00:00Z";

function member(database: DatabaseSync, id: string, rank: string, duties = "[]"): void {
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, id, rank, duties, NOW);
}

function raid(database: DatabaseSync, id: number, startsAt: string, title: string, status = "planned"): void {
  const endsAt = new Date(Date.parse(startsAt) + 2 * 60 * 60 * 1_000).toISOString();

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (?, ?, ?, ?, ?, 20, ?)")
    .run(id, startsAt, endsAt, title, title, status);
}

test("raid check reports seats, missing replies, away members, boss reads, and mains without specs", async () => {
  const { database, d1 } = openMigratedDatabase();
  member(database, "gm", "gm");
  member(database, "officer", "officer");
  member(database, "lead", "raider", '["raid_lead"]');
  member(database, "tank", "raider");
  member(database, "healer", "raider");
  member(database, "away", "reserve");
  member(database, "silent", "trial");
  member(database, "out", "raider");
  member(database, "social", "member");
  raid(database, 1, "2026-09-23T01:00:00Z", "Hyjal Summit");
  database.prepare(`
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
      (1, 'tank', 'Tank', 'Main', 'Warrior', 'Protection', 'tank', 1),
      (2, 'healer', 'Heal', 'Main', 'Priest', '', 'healer', 1),
      (3, 'away', 'Away', 'Main', 'Warrior', 'Protection', 'tank', 1)
  `).run();
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'tank', 1, 'in', ?), (1, 'healer', 2, 'late', ?), (1, 'away', 3, 'in', ?), (1, 'out', NULL, 'out', ?)")
    .run(NOW, NOW, NOW, NOW);
  database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('away', '2026-09-22', '2026-09-22', 'travel', ?)").run(NOW);
  database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (1, 'Boss One', 'thread', 'message', ?, ?), (1, 'Boss Two', 'thread-2', 'message-2', ?, ?)")
    .run(NOW, NOW, NOW, NOW);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, read_at) VALUES (1, 'Boss One', 'tank', 'Interrupt', ?), (1, 'Boss One', 'healer', 'Heal', NULL), (1, 'Boss Three', 'away', 'Backup', NULL)")
    .run(NOW);

  const report = await run(d1, raidCheckReport("officer", undefined, NOW));

  assert.match(report, /Hyjal Summit \(#1\) · Tuesday, September 22/u);
  assert.match(report, /Tank 1\/2 · Healer 1\/5 · Melee DPS 0\/8 · Ranged DPS 0\/5/u);
  assert.match(report, /Check main character: .*no character linked \(silent\) \(Trial\)/u);
  assert.doesNotMatch(report.split("\n").find(line => line.startsWith("Check main character")) ?? "", /(?:, |: )(?:away|out|social) \(/u);
  assert.match(report, /Away: Away Main \(Reserve\)/u);
  assert.match(report, /Mains without a spec: Heal Main \(Raider\)/u);
  assert.match(report, /Boss One: 1\/2 read · Not read: Heal Main/u);
  assert.match(report, /Boss Two: 0\/0 read/u);
  assert.match(report, /Boss Three \(no plan posted\): 0\/1 read · Not read: Away Main/u);
  database.close();
});

test("raid check allows Officers and the GM and refuses other ranks, even with the Raid Lead duty", async () => {
  const { database, d1 } = openMigratedDatabase();
  member(database, "gm", "gm");
  member(database, "officer", "officer");
  member(database, "lead", "officer", '["raid_lead"]');
  member(database, "raider", "raider", '["raid_lead"]');
  raid(database, 1, "2026-09-23T01:00:00Z", "Hyjal Summit");

  for (const actor of ["gm", "officer", "lead"]) {
    assert.match(await run(d1, raidCheckReport(actor, "1", NOW)), /Raid check · Hyjal Summit/u);
  }

  assert.match(await run(d1, raidCheckReport("raider", "1", NOW)), /Only an Officer or the GM/u);
  database.prepare("UPDATE members SET left_at = ? WHERE id = 'officer'").run(NOW);
  assert.match(await run(d1, raidCheckReport("officer", "1", NOW)), /Only an Officer or the GM/u);
  database.close();
});

test("raid check uses the next raid by default and refuses cancelled and ambiguous selections", async () => {
  const { database, d1 } = openMigratedDatabase();
  member(database, "gm", "gm");
  raid(database, 1, "2026-09-23T01:00:00Z", "First raid");
  raid(database, 2, "2026-09-23T02:00:00Z", "Second raid");
  raid(database, 3, "2026-09-24T01:00:00Z", "Cancelled raid", "cancelled");

  assert.match(await run(d1, raidCheckReport("gm", undefined, NOW)), /First raid \(#1\)/u);
  assert.match(await run(d1, raidCheckReport("gm", "2", NOW)), /Second raid \(#2\)/u);
  assert.equal(await run(d1, raidCheckReport("gm", "2026-09-22", NOW)), "Pick one raid to check.");
  assert.equal(await run(d1, raidCheckReport("gm", "3", NOW)), "Couldn't find an active raid.");
  assert.equal(await run(d1, raidCheckReport("gm", "99", NOW)), "Couldn't find that raid.");
  database.close();
});

test("the officer check shows signed standby characters and limits away and spec lists to the raid crew", async () => {
  const { database, d1 } = openMigratedDatabase();
  member(database, "gm", "gm");
  member(database, "backup", "reserve");
  member(database, "other", "raider");
  raid(database, 1, "2026-09-23T01:00:00Z", "Onyx Hyjal");
  database.exec(`
    UPDATE members SET crew = CASE WHEN id = 'other' THEN 'amber' ELSE 'onyx' END;
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
      (1, 'backup', 'Willow', 'Vale', 'Priest', 'Holy', 'healer', 1),
      (2, 'other', 'Birch', 'Moss', 'Warrior', '', 'tank', 1);
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'backup', 1, 'reserve', '2026-09-18T18:00:00Z');
    INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('other', '2026-09-22', '2026-09-22', 'travel', '2026-09-18T18:00:00Z');
  `);
  const report = await run(d1, raidCheckReport("gm", "1", NOW));

  assert.match(report, /Standby: Willow Vale/u);
  assert.doesNotMatch(report, /other|Birch Moss/u);
  database.close();
});

test("raid check lists Members who have not replied for an optional raid and never for an official raid", async () => {
  const { database, d1 } = openMigratedDatabase();
  member(database, "officer", "officer");
  member(database, "silent", "raider");
  member(database, "social", "member");
  raid(database, 1, "2026-09-23T01:00:00Z", "Hyjal Summit");

  const official = await run(d1, raidCheckReport("officer", undefined, NOW));

  assert.doesNotMatch(official, /social/u);
  database.prepare("UPDATE raids SET is_optional = 1").run();

  const optional = await run(d1, raidCheckReport("officer", undefined, NOW));

  assert.match(optional, /No sign-up and no away notice: .*no character linked \(silent\) \(Raider\)/u);
  assert.match(optional, /No sign-up and no away notice: .*no character linked \(social\) \(Member\)/u);
  database.close();
});

test("raid check excludes withdrawn and departed assignments from totals while keeping reserves", async () => {
  const { database, d1 } = openMigratedDatabase();
  member(database, "officer", "officer");
  member(database, "read-out", "raider");
  member(database, "unread-out", "raider");
  member(database, "unread-left", "raider");
  member(database, "kept-reserve", "reserve");
  raid(database, 1, "2026-09-23T01:00:00Z", "Hyjal Summit");
  database.prepare(`
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
      (1, 'read-out', 'Read', 'Gone', 'Warrior', 'Protection', 'tank', 1),
      (2, 'unread-out', 'Unread', 'Gone', 'Priest', 'Holy', 'healer', 1),
      (3, 'unread-left', 'Left', 'Raider', 'Mage', 'Frost', 'ranged', 1),
      (4, 'kept-reserve', 'Kept', 'Reserve', 'Druid', 'Restoration', 'healer', 1)
  `).run();
  database.prepare(`
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES
      (1, 'read-out', 1, 'out', ?),
      (1, 'unread-out', 2, 'tentative', ?),
      (1, 'unread-left', 3, 'in', ?),
      (1, 'kept-reserve', 4, 'reserve', ?)
  `).run(NOW, NOW, NOW, NOW);
  database.prepare("UPDATE members SET left_at = ? WHERE id = 'unread-left'").run(NOW);
  database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (1, 'Boss One', 't1', 'm1', ?, ?)").run(NOW, NOW);
  database.prepare(`
    INSERT INTO assignments (raid_id, boss, member_id, role_text, read_at) VALUES
      (1, 'Boss One', 'read-out', 'Interrupt', ?),
      (1, 'Boss One', 'unread-out', 'Dispel', NULL),
      (1, 'Boss One', 'unread-left', 'Sheep', NULL),
      (1, 'Boss One', 'kept-reserve', 'Backup heal', NULL)
  `).run(NOW);

  const report = await run(d1, raidCheckReport("officer", "1", NOW));

  assert.match(report, /Boss One: 0\/1 read · Not read: Kept Reserve/u);
  assert.doesNotMatch(report, /Read Gone|Unread Gone|Left Raider/u);
  database.close();
});

test("raid check uses linked game names across all sections without Discord aliases or duplicate multi-main rows", async () => {
  const { database, d1 } = openMigratedDatabase();

  const addMember = (id: string, alias: string, rank: string) => {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(id, alias, rank, NOW);
  };

  addMember("officer", "alias-officer", "officer");
  addMember("avail", "alias-avail", "raider");
  addMember("standby", "alias-standby", "reserve");
  addMember("away-m", "alias-away", "raider");
  addMember("nospec", "alias-nospec", "raider");
  addMember("alt-duty", "alias-alt-duty", "raider");
  addMember("archived-only", "alias-archived", "raider");
  addMember("no-char", "alias-nochar", "trial");
  addMember("multi-main", "alias-multi", "raider");
  raid(database, 1, "2026-09-23T01:00:00Z", "Hyjal Summit");

  database.exec("DROP INDEX idx_characters_one_main");
  database.prepare(`
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES
      (1, 'avail', 'Avail', 'Knight', 'Warrior', 'Protection', 'tank', 1, NULL),
      (2, 'standby', 'Standby', 'Warden', 'Paladin', 'Holy', 'healer', 1, NULL),
      (3, 'away-m', 'Away', 'Ranger', 'Hunter', 'Beast Mastery', 'ranged', 1, NULL),
      (4, 'nospec', 'NoSpec', 'Priest', 'Priest', '', 'healer', 1, NULL),
      (5, 'alt-duty', 'Main', 'Shadow', 'Priest', 'Shadow', 'ranged', 1, NULL),
      (6, 'alt-duty', 'Alt', 'Frost', 'Mage', 'Frost', 'ranged', 0, NULL),
      (7, 'archived-only', 'Old', 'Ghost', 'Rogue', 'Combat', 'melee', 1, ?),
      (8, 'multi-main', 'First', 'Twin', 'Warrior', '', 'melee', 1, NULL),
      (9, 'multi-main', 'Second', 'Twin', 'Mage', '', 'ranged', 1, NULL)
  `).run(NOW);

  database.prepare(`
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES
      (1, 'nospec', 4, 'in', ?),
      (1, 'alt-duty', 6, 'in', ?)
  `).run(NOW, NOW);
  database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('away-m', '2026-09-22', '2026-09-22', 'travel', ?)").run(NOW);
  database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (1, 'Boss One', 't1', 'm1', ?, ?)").run(NOW, NOW);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, read_at) VALUES (1, 'Boss One', 'alt-duty', 'Decurse', NULL)").run();

  const report = await run(d1, raidCheckReport("officer", "1", NOW));
  const lineOf = (prefix: string) => report.split("\n").find(line => line.startsWith(prefix)) ?? "";

  assert.match(lineOf("Available by default:"), /Avail Knight \(Raider\)/u);
  assert.doesNotMatch(lineOf("Available by default:"), /alias-avail/u);
  assert.match(lineOf("Standby:"), /Standby Warden/u);
  assert.doesNotMatch(lineOf("Standby:"), /alias-standby/u);
  assert.match(lineOf("Check main character:"), /no character linked \(alias-archived\) \(Raider\)/u);
  assert.match(lineOf("Check main character:"), /no character linked \(alias-nochar\) \(Trial\)/u);
  assert.match(lineOf("Check main character:"), /First Twin \(Raider\)/u);
  assert.equal(lineOf("Check main character:").split("First Twin").length - 1, 1);
  assert.doesNotMatch(lineOf("Check main character:"), /Old Ghost|Second Twin|alias-multi/u);
  assert.match(lineOf("Away:"), /Away Ranger \(Raider\)/u);
  assert.doesNotMatch(lineOf("Away:"), /alias-away/u);
  assert.match(lineOf("Mains without a spec:"), /NoSpec Priest \(Raider\)/u);
  assert.match(lineOf("Mains without a spec:"), /First Twin \(Raider\)/u);
  assert.equal(lineOf("Mains without a spec:").split("First Twin").length - 1, 1);
  assert.doesNotMatch(lineOf("Mains without a spec:"), /alias-nospec|Second Twin/u);
  assert.match(lineOf("• Boss One:"), /0\/1 read · Not read: Alt Frost/u);
  assert.doesNotMatch(lineOf("• Boss One:"), /alias-alt-duty|Main Shadow/u);

  database.prepare("UPDATE raids SET is_optional = 1 WHERE id = 1").run();
  const optional = await run(d1, raidCheckReport("officer", "1", NOW));
  const optionalMissing = optional.split("\n").find(line => line.startsWith("No sign-up and no away notice:")) ?? "";

  assert.match(optionalMissing, /Avail Knight \(Raider\)/u);
  assert.match(optionalMissing, /Standby Warden \(Reserve\)/u);
  assert.match(optionalMissing, /no character linked \(alias-nochar\) \(Trial\)/u);
  assert.equal(optionalMissing.split("First Twin").length - 1, 1);
  assert.doesNotMatch(optionalMissing, /alias-avail|alias-standby|alias-multi/u);
  database.close();
});
