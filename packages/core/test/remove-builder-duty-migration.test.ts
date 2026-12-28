import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { storedAcceptanceSchema } from "../src/application.ts";
import { openMigratedDatabase } from "./data-test-adapter.ts";
import { openBefore } from "./migration.ts";

const MIGRATION_190 = "190_remove_builder_duty.sql";

const NOW = "2026-12-19T12:00:00.000Z";

const decodeStoredAcceptance = Schema.decodeUnknownSync(storedAcceptanceSchema);

test("migration 190 removes builder from member duties and application acceptance_duty idempotently", t => {
  const { database, sql } = openBefore(MIGRATION_190, "189_preparation_post_once.sql");

  t.after(() => database.close());

  const insertMember = database.prepare(`
    INSERT INTO members (id, display_name, rank, duties, joined_at, left_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  insertMember.run("m-mixed", "Mixed Officer", "officer", '["recruitment","builder"]', NOW, null);
  insertMember.run("m-only", "Only Builder", "officer", '["builder"]', NOW, null);
  insertMember.run("m-order", "Order Officer", "officer", '["raid_lead","builder","loot","builder"]', NOW, null);
  insertMember.run("m-left", "Left Officer", "officer", '["builder","logistics"]', NOW, NOW);
  insertMember.run("m-keep", "Keep Officer", "officer", '["recruitment","loot"]', NOW, null);
  insertMember.run("m-empty", "Plain Member", "raider", "[]", NOW, null);
  insertMember.run("m-bad", "Bad Json", "raider", "[", NOW, null);

  const insertApplication = database.prepare(`
    INSERT INTO applications (
      id, discord_user_id, discord_username, answers, followup, followup_source,
      posting_version, status, created_at, acceptance_rank, acceptance_duty
    ) VALUES (?, ?, ?, '{}', 'Question?', 'fallback', '2026-09-17', 'accepted', ?, 'officer', ?)
  `);

  insertApplication.run(1, "400000000000000011", "ApplicantOne", NOW, "builder");
  insertApplication.run(2, "400000000000000012", "ApplicantTwo", NOW, "recruitment");
  insertApplication.run(3, "400000000000000013", "ApplicantThree", NOW, null);

  database.exec(sql);
  database.exec(sql);

  const memberDuties = (id: string) => database.prepare("SELECT duties FROM members WHERE id = ?").get(id)?.["duties"];

  assert.equal(memberDuties("m-mixed"), '["recruitment"]');
  assert.equal(memberDuties("m-only"), "[]");
  assert.equal(memberDuties("m-order"), '["raid_lead","loot"]');
  assert.equal(memberDuties("m-left"), '["logistics"]');
  assert.equal(memberDuties("m-keep"), '["recruitment","loot"]');
  assert.equal(memberDuties("m-empty"), "[]");
  assert.equal(memberDuties("m-bad"), "[");

  const appRow = (id: number) => database.prepare("SELECT acceptance_rank, acceptance_duty FROM applications WHERE id = ?").get(id);

  assert.equal(appRow(1)?.["acceptance_duty"], null);
  assert.equal(appRow(2)?.["acceptance_duty"], "recruitment");
  assert.equal(appRow(3)?.["acceptance_duty"], null);

  const cleared = appRow(1);
  assert.deepEqual(
    decodeStoredAcceptance({ rank: cleared?.["acceptance_rank"], duty: cleared?.["acceptance_duty"] }),
    { rank: "officer", duty: null },
  );

  const fresh = openMigratedDatabase();
  t.after(() => fresh.database.close());
  assert.equal(fresh.database.prepare("SELECT COUNT(*) AS n FROM members").get()?.["n"], 0);
});

test("migration 193 refuses the retired builder duty on insert and update", t => {
  const { database } = openMigratedDatabase();

  t.after(() => database.close());

  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'officer', ?, ?, NULL)");

  insertMember.run("m-ok", "Allowed Officer", '["recruitment","loot"]', NOW);
  insertMember.run("m-bad-json", "Bad Json", "[", NOW);
  assert.throws(() => insertMember.run("m-builder", "Builder Insert", '["recruitment","builder"]', NOW), /retired duty/u);
  assert.throws(() => database.prepare("UPDATE members SET duties = '[\"builder\"]' WHERE id = 'm-ok'").run(), /retired duty/u);
  assert.equal(database.prepare("SELECT duties FROM members WHERE id = 'm-ok'").get()?.["duties"], '["recruitment","loot"]');
  database.prepare("UPDATE members SET duties = '[\"logistics\"]' WHERE id = 'm-ok'").run();
  assert.equal(database.prepare("SELECT duties FROM members WHERE id = 'm-ok'").get()?.["duties"], '["logistics"]');

  const insertApplication = database.prepare(`
    INSERT INTO applications (
      id, discord_user_id, discord_username, answers, followup, followup_source,
      posting_version, status, created_at, acceptance_rank, acceptance_duty
    ) VALUES (?, ?, ?, '{}', 'Question?', 'fallback', '2026-09-17', 'accepted', ?, 'officer', ?)
  `);

  insertApplication.run(1, "400000000000000021", "ApplicantOne", NOW, "recruitment");
  assert.throws(() => insertApplication.run(2, "400000000000000022", "ApplicantTwo", NOW, "builder"), /retired duty/u);
  assert.throws(() => database.prepare("UPDATE applications SET acceptance_duty = 'builder' WHERE id = 1").run(), /retired duty/u);
  assert.equal(database.prepare("SELECT acceptance_duty FROM applications WHERE id = 1").get()?.["acceptance_duty"], "recruitment");
});
