import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import type { D1Database } from "@tiger/core/d1-types";
import { ProfessionStore } from "../../src/stores/profession-store.ts";
import { parsePlanChoices, type PlanChoices } from "../../src/stores/profession-policy.ts";
import { run } from "../run-effect.ts";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

const NOW = "2026-10-27T16:00:00.000Z";

const OWNER = { member_id: "member-1" } as const;

const OTHER = { member_id: "member-2" } as const;

const PLAN: PlanChoices = { primary: ["alchemy", "herbalism"], secondary: ["cooking"], status: "tentative", flexible: true };

function seedMember(database: DatabaseSync, id: string, rank = "raider"): void {
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(id, id, rank, "2026-09-01T00:00:00.000Z");
}

function seedCharacter(database: DatabaseSync, id: number, memberId: string, name: string, isMain: number, archivedAt: string | null = null): void {
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, 'Main', 'mage', 'frost', 'ranged', ?, ?)").run(id, memberId, name, isMain, archivedAt);
}

test("form answers parse into a plan, and malformed or repeated choices are refused", () => {
  const ok = parsePlanChoices({ primary: ["Alchemy ", "undecided"], secondary: ["first_aid", "fishing"], status: ["confirmed"], flexible: ["no"] });

  assert.deepEqual(ok, { outcome: "ok", choices: { primary: ["alchemy", "undecided"], secondary: ["first_aid", "fishing"], status: "confirmed", flexible: false } });
  assert.equal(parsePlanChoices({ primary: [], secondary: [], status: ["tentative"], flexible: ["yes"] }).outcome, "invalid_primary");
  assert.equal(parsePlanChoices({ primary: ["alchemy", "mining", "skinning"], secondary: [], status: ["tentative"], flexible: ["yes"] }).outcome, "invalid_primary");
  assert.equal(parsePlanChoices({ primary: ["alchemy", "alchemy"], secondary: [], status: ["tentative"], flexible: ["yes"] }).outcome, "invalid_primary");
  assert.equal(parsePlanChoices({ primary: ["jewelcrafting"], secondary: [], status: ["tentative"], flexible: ["yes"] }).outcome, "invalid_primary");
  assert.equal(parsePlanChoices({ primary: ["cooking"], secondary: [], status: ["tentative"], flexible: ["yes"] }).outcome, "invalid_primary");
  assert.equal(parsePlanChoices({ primary: ["alchemy"], secondary: ["alchemy"], status: ["tentative"], flexible: ["yes"] }).outcome, "invalid_secondary");
  assert.equal(parsePlanChoices({ primary: ["alchemy"], secondary: ["cooking", "cooking"], status: ["tentative"], flexible: ["yes"] }).outcome, "invalid_secondary");
  assert.equal(parsePlanChoices({ primary: ["alchemy"], secondary: [], status: ["maybe"], flexible: ["yes"] }).outcome, "invalid_status");
  assert.equal(parsePlanChoices({ primary: ["alchemy"], secondary: [], status: ["tentative", "confirmed"], flexible: ["yes"] }).outcome, "invalid_status");
  assert.equal(parsePlanChoices({ primary: ["alchemy"], secondary: [], status: ["tentative"], flexible: ["maybe"] }).outcome, "invalid_flexible");
});

test("a plan is created, read back, and edited in place", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, OWNER.member_id);
  seedCharacter(database, 1, OWNER.member_id, "Alpha", 1);

  assert.deepEqual((await run(d1, Effect.flatMap(ProfessionStore, store => store.characters(OWNER)))).map(character => [character.name, character.hasPlan]), [["Alpha Main", false]]);
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 0, choices: PLAN, now: NOW }))), "created");
  const created = await run(d1, Effect.flatMap(ProfessionStore, store => store.view(OWNER, 1)));

  assert.deepEqual(created?.plan, { ...PLAN, revision: 1, updatedAt: NOW });
  assert.equal(created?.character.hasPlan, true);

  const edited: PlanChoices = { primary: ["undecided"], secondary: [], status: "confirmed", flexible: false };

  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 1, choices: edited, now: "2026-10-28T00:00:00.000Z" }))), "updated");
  assert.deepEqual((await run(d1, Effect.flatMap(ProfessionStore, store => store.view(OWNER, 1))))?.plan, { ...edited, revision: 2, updatedAt: "2026-10-28T00:00:00.000Z" });
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM profession_plan_entries").get()?.["n"], 1, "old entries are gone");
  database.close();
});

test("a stale form, another member's character, and an archived character are refused", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, OWNER.member_id);
  seedMember(database, OTHER.member_id);
  seedCharacter(database, 1, OWNER.member_id, "Alpha", 1);
  seedCharacter(database, 2, OWNER.member_id, "Beta", 0, NOW);

  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OTHER, { characterId: 1, revision: 0, choices: PLAN, now: NOW }))), "unknown_character");
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.view(OTHER, 1))), null);
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 2, revision: 0, choices: PLAN, now: NOW }))), "unknown_character");
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 99, revision: 0, choices: PLAN, now: NOW }))), "unknown_character");
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 0, choices: PLAN, now: NOW }))), "created");
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 0, choices: { ...PLAN, status: "confirmed" }, now: NOW }))), "stale");
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 7, choices: PLAN, now: NOW }))), "stale");
  assert.deepEqual((await run(d1, Effect.flatMap(ProfessionStore, store => store.view(OWNER, 1))))?.plan?.status, "tentative");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 1);
  database.close();
});

test("the report counts mains and characters per profession, undecided, flexible, and mains without a plan", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, "officer-1", "officer");
  seedMember(database, "raider-1");
  seedMember(database, "raider-2");
  seedMember(database, "trial-1", "trial");
  seedMember(database, "social-1", "member");
  seedMember(database, "gone-1");
  database.prepare("UPDATE members SET left_at = ? WHERE id = 'gone-1'").run(NOW);
  seedCharacter(database, 1, "raider-1", "One", 1);
  seedCharacter(database, 2, "raider-1", "OneAlt", 0);
  seedCharacter(database, 3, "raider-2", "Two", 1);
  seedCharacter(database, 4, "trial-1", "Three", 1);
  seedCharacter(database, 5, "social-1", "Social", 1);
  seedCharacter(database, 6, "gone-1", "Gone", 1);

  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save({ member_id: "raider-1" }, { characterId: 1, revision: 0, choices: { primary: ["alchemy", "herbalism"], secondary: ["cooking"], status: "confirmed", flexible: true }, now: NOW }))), "created");
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save({ member_id: "raider-1" }, { characterId: 2, revision: 0, choices: { primary: ["alchemy"], secondary: [], status: "tentative", flexible: false }, now: NOW }))), "created");
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save({ member_id: "raider-2" }, { characterId: 3, revision: 0, choices: { primary: ["blacksmithing", "undecided"], secondary: ["cooking", "fishing"], status: "tentative", flexible: false }, now: NOW }))), "created");
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save({ member_id: "gone-1" }, { characterId: 6, revision: 0, choices: { primary: ["alchemy"], secondary: [], status: "confirmed", flexible: true }, now: NOW }))), "unknown_character");

  assert.equal((await run(d1, Effect.flatMap(ProfessionStore, store => store.report({ member_id: "raider-1" })))).status, "ok");
  assert.equal((await run(d1, Effect.flatMap(ProfessionStore, store => store.report({ member_id: "social-1" })))).status, "ok");
  assert.deepEqual(await run(d1, Effect.flatMap(ProfessionStore, store => store.report({ member_id: "gone-1" }))), { status: "denied" });
  assert.deepEqual(await run(d1, Effect.flatMap(ProfessionStore, store => store.report({ member_id: "unknown-1" }))), { status: "denied" });

  const result = await run(d1, Effect.flatMap(ProfessionStore, store => store.report({ member_id: "officer-1" })));

  assert.equal(result.status, "ok");
  const { report } = result;
  const count = (code: string) => report.counts.find(entry => entry.code === code);

  assert.equal(report.plannedCharacters, 3);
  assert.equal(report.plannedMains, 2);
  assert.equal(report.undecidedCharacters, 1);
  assert.equal(report.flexibleCharacters, 1);
  assert.equal(report.mainsWithoutPlan, 1);
  assert.deepEqual(report.missingMainPlans, [{ name: "Three Main", display_name: "trial-1", isMain: true }]);
  assert.deepEqual(report.undecidedPlans, [{ name: "Two Main", display_name: "raider-2", isMain: true }]);
  assert.deepEqual([count("alchemy")?.mains, count("alchemy")?.characters], [1, 2]);
  assert.deepEqual([count("cooking")?.mains, count("cooking")?.characters], [2, 2]);
  assert.deepEqual([count("blacksmithing")?.mains, count("fishing")?.mains, count("mining")?.mains], [1, 1, 0]);
  assert.equal(report.counts.length, 12);
  assert.deepEqual(report.shortages.map(entry => `${entry.code}:${entry.mains}`), ["alchemy:1", "blacksmithing:1", "herbalism:1", "leatherworking:0", "tailoring:0"]);
  database.close();
});

test("named plan gaps match counts and exclude inactive characters and unrelated missing plans", async () => {
  const { database, d1 } = openMigratedDatabase();

  for (const [member, rank] of [["officer-1", "officer"], ["active", "raider"], ["missing", "trial"], ["social", "member"], ["gone", "raider"], ["archived", "raider"]] as const) seedMember(database, member, rank);

  seedCharacter(database, 1, "active", "Unchosen", 1);
  seedCharacter(database, 2, "active", "UndecidedAlt", 0);
  seedCharacter(database, 3, "active", "UnplannedAlt", 0);
  seedCharacter(database, 4, "missing", "Missing", 1);
  seedCharacter(database, 5, "social", "Social", 1);
  seedCharacter(database, 6, "gone", "Gone", 1);
  seedCharacter(database, 7, "archived", "Archived", 1);
  seedCharacter(database, 8, "archived", "ArchivedMissing", 1, NOW);
  const undecided: PlanChoices = { primary: ["undecided"], secondary: [], status: "tentative", flexible: false };

  for (const [member, characterId] of [["active", 1], ["active", 2], ["gone", 6], ["archived", 7]] as const) {
    assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save({ member_id: member }, { characterId, revision: 0, choices: undecided, now: NOW }))), "created");
  }

  database.prepare("UPDATE members SET left_at = ? WHERE id = 'gone'").run(NOW);
  database.prepare("UPDATE characters SET archived_at = ? WHERE id = 7").run(NOW);
  const result = await run(d1, Effect.flatMap(ProfessionStore, store => store.report({ member_id: "officer-1" })));

  assert.equal(result.status, "ok");
  const { report } = result;

  assert.deepEqual(report.missingMainPlans, [{ name: "Missing Main", display_name: "missing", isMain: true }]);
  assert.deepEqual(report.undecidedPlans, [
    { name: "Unchosen Main", display_name: "active", isMain: true },
    { name: "UndecidedAlt Main", display_name: "active", isMain: false },
  ]);
  assert.equal(report.mainsWithoutPlan, report.missingMainPlans.length);
  assert.equal(report.undecidedCharacters, report.undecidedPlans.length);
  database.close();
});


test("two forms with the same revision keep the winning plan and its entries whole", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, OWNER.member_id);
  seedCharacter(database, 1, OWNER.member_id, "Alpha", 1);
  const otherPlan: PlanChoices = { primary: ["mining"], secondary: ["fishing"], status: "confirmed", flexible: false };

  assert.deepEqual(await Promise.all([
    run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 0, choices: PLAN, now: NOW }))),
    run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 0, choices: otherPlan, now: NOW }))),
  ]), ["created", "stale"]);
  assert.deepEqual((await run(d1, Effect.flatMap(ProfessionStore, store => store.view(OWNER, 1))))?.plan, { ...PLAN, revision: 1, updatedAt: NOW });
  assert.deepEqual(await Promise.all([
    run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 1, choices: otherPlan, now: NOW }))),
    run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 1, choices: PLAN, now: NOW }))),
  ]), ["updated", "stale"]);
  assert.deepEqual((await run(d1, Effect.flatMap(ProfessionStore, store => store.view(OWNER, 1))))?.plan, { ...otherPlan, revision: 2, updatedAt: NOW });
  database.close();
});

test("active ownership is checked inside the write batch and invalid plans cannot be saved", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, OWNER.member_id);
  seedCharacter(database, 1, OWNER.member_id, "Alpha", 1);

  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 0, choices: { ...PLAN, primary: ["cooking"] }, now: NOW }))), "invalid_choices");
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 0, choices: { ...PLAN, primary: ["alchemy", "alchemy"] }, now: NOW }))), "invalid_choices");
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: -1, choices: PLAN, now: NOW }))), "invalid_choices");

  const racedDb: D1Database = {
    prepare: query => d1.prepare(query),
    batch: statements => {
      database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OWNER.member_id);

      return d1.batch(statements);
    },
  };

  assert.equal(await run(racedDb, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 0, choices: PLAN, now: NOW }))), "stale");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 0);
  assert.deepEqual(await run(d1, Effect.flatMap(ProfessionStore, store => store.characters(OWNER))), []);
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.view(OWNER, 1))), null);
  assert.equal(await run(d1, Effect.flatMap(ProfessionStore, store => store.save(OWNER, { characterId: 1, revision: 0, choices: PLAN, now: NOW }))), "unknown_character");
  database.close();
});
