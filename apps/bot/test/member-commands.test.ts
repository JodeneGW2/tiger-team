import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { test } from "node:test";
import { awayConfirm, awayCreate, awayEdit, awayGet, awayList, awayRemove, characterAdd, characterMain, characterRemove } from "../src/domain/member-commands.ts";
import type { ExpectedCharacter } from "../src/stores/member-command-store.ts";
import { run } from "./run-effect.ts";
import type { D1Database } from "@tiger/core/d1-types";
import type { DatabaseSync } from "node:sqlite";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";

const idRow = Schema.Struct({ id: Schema.Finite });

const archivedMainRow = Schema.Struct({ archived_at: Schema.String, is_main: Schema.Finite });

const countRow = Schema.Struct({ count: Schema.Finite });

const removalTokenRow = Schema.Struct({ removal_token: Schema.String });

const stateRow = Schema.Struct({ state: Schema.String });

const isMainRow = Schema.Struct({ is_main: Schema.Finite });

const archivedAtRow = Schema.Struct({ archived_at: Schema.String });

const specRow = Schema.Struct({ spec: Schema.String });

const NOW = "2026-09-18T16:00:00.000Z";

const MEMBER = { member_id: "member-1" } as const;

function seedMember(database: DatabaseSync, id: string, rank = "raider"): void {
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(id, id, rank, "2026-09-01T00:00:00.000Z");
}

test("character removal archives history and refuses future signups", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, MEMBER.member_id);
  assert.equal((await run(d1, characterAdd(MEMBER, { firstName: "Alpha", lastName: "Main", className: "Warrior", spec: "Protection", role: "tank", now: NOW }))).outcome, "added");
  assert.equal((await run(d1, characterAdd(MEMBER, { firstName: "Beta", lastName: "Alt", className: "Mage", spec: "Fire", role: "ranged", now: NOW }))).outcome, "added");
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, ?, ?, 'Hyjal', 20, 'planned')").run("2026-09-20T01:00:00.000Z", "2026-09-20T03:00:00.000Z");
  const beta = requireRow(database, "SELECT id FROM characters WHERE first_name = 'Beta'", [], idRow);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, 'in', ?)").run(MEMBER.member_id, beta.id, NOW);
  assert.equal((await run(d1, characterRemove(MEMBER, { firstName: "Beta", lastName: "Alt", now: NOW }))).outcome, "future_signup");
  database.prepare("UPDATE signups SET state = 'out' WHERE raid_id = 1 AND member_id = ?").run(MEMBER.member_id);
  assert.equal((await run(d1, characterRemove(MEMBER, { firstName: "Beta", lastName: "Alt", now: NOW }))).outcome, "removed");
  assert.equal(requireRow(database, "SELECT archived_at, is_main FROM characters WHERE id = ?", [beta.id], archivedMainRow).is_main, 0);
  database.close();
});

test("adding a character the member already has sets its class, spec, and role", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, MEMBER.member_id);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Nix', 'Daemon', 'warlock', '', 'ranged', 1)").run(MEMBER.member_id);

  const result = await run(d1, characterAdd(MEMBER, { firstName: "Nix", lastName: "Daemon", className: "Warlock", spec: "Destruction", role: "ranged", now: NOW }));

  assert.equal(result.outcome, "updated");
  assert.deepEqual({ ...database.prepare("SELECT class, spec, role, is_main FROM characters WHERE member_id = ?").get(MEMBER.member_id) }, { class: "warlock", spec: "destruction", role: "ranged", is_main: 1 });
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM characters WHERE member_id = ?").get(MEMBER.member_id)?.["n"], 1, "no second character");
  database.close();
});

test("a new character is stored with a lowercase class and spec, as an updated one is", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, MEMBER.member_id);

  await run(d1, characterAdd(MEMBER, { firstName: "Alpha", lastName: "Main", className: "Warrior", spec: "Protection", role: "tank", now: NOW }));
  await run(d1, characterAdd(MEMBER, { firstName: "Beta", lastName: "Alt", className: " Mage ", spec: "Fire", role: "ranged", now: NOW }));
  assert.deepEqual(database.prepare("SELECT first_name, class, spec FROM characters ORDER BY id").all().map(row => ({ ...row })), [
    { first_name: "Alpha", class: "warrior", spec: "protection" },
    { first_name: "Beta", class: "mage", spec: "fire" },
  ]);
  database.close();
});

test("main mutation keeps one main under concurrent-style writes", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, MEMBER.member_id);
  await run(d1, characterAdd(MEMBER, { firstName: "Alpha", lastName: "Main", className: "Warrior", spec: "Protection", role: "tank", now: NOW }));
  await run(d1, characterAdd(MEMBER, { firstName: "Beta", lastName: "Alt", className: "Mage", spec: "Fire", role: "ranged", now: NOW }));
  await Promise.all([
    run(d1, characterMain(MEMBER, { firstName: "Alpha", lastName: "Main", now: NOW })),
    run(d1, characterMain(MEMBER, { firstName: "Beta", lastName: "Alt", now: NOW })),
  ]);
  const mains = requireRow(database, "SELECT COUNT(*) AS count FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL", [MEMBER.member_id], countRow);
  assert.equal(mains.count, 1);
  database.close();
});

test("away confirmation is actor-bound, expires, and is replay-safe", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, MEMBER.member_id);
  seedMember(database, "other-1");
  const draft = await run(d1, awayCreate(MEMBER, { fromDate: "2026-09-23", toDate: "2026-09-24", reasonClass: "work", now: NOW }));
  assert.ok(draft.draft);
  assert.equal((await run(d1, awayConfirm({ member_id: "other-1" }, { id: draft.draft.id, now: NOW }))).outcome, "unknown");
  const confirmed = await run(d1, awayConfirm(MEMBER, { id: draft.draft.id, now: NOW }));
  assert.equal(confirmed.outcome, "confirmed");
  assert.equal((await run(d1, awayConfirm(MEMBER, { id: draft.draft.id, now: NOW }))).outcome, "already_confirmed");
  const expired = await run(d1, awayCreate(MEMBER, { fromDate: "2026-09-23", toDate: "2026-09-24", reasonClass: "work", now: NOW }));
  assert.ok(expired.draft);
  assert.equal((await run(d1, awayConfirm(MEMBER, { id: expired.draft.id, now: "2026-09-18T16:16:00.000Z" }))).outcome, "expired");
  database.close();
});

test("only the owner can read or edit a current away draft, and confirmation closes it", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  seedMember(database, MEMBER.member_id);
  const other = { member_id: "other-1" };

  seedMember(database, other.member_id);
  const values = { fromDate: "2026-09-23", toDate: "2026-09-24", reasonClass: "work", now: NOW };
  const { draft } = await run(d1, awayCreate(MEMBER, values));

  assert.ok(draft);
  const edit = { ...values, id: draft.id, toDate: "2026-09-25" };

  assert.equal((await run(d1, awayGet(other, edit))).outcome, "unknown");
  assert.equal((await run(d1, awayEdit(other, edit))).outcome, "unknown");
  assert.equal((await run(d1, awayEdit(MEMBER, edit))).outcome, "updated");
  assert.equal((await run(d1, awayGet(MEMBER, edit))).draft?.toDate, edit.toDate);
  const late = { ...edit, now: draft.expiresAt };

  assert.equal((await run(d1, awayGet(MEMBER, late))).outcome, "expired");
  assert.equal((await run(d1, awayEdit(MEMBER, late))).outcome, "expired");
  assert.equal((await run(d1, awayConfirm(MEMBER, edit))).outcome, "confirmed");
  assert.equal((await run(d1, awayGet(MEMBER, edit))).outcome, "expired");
  assert.equal((await run(d1, awayEdit(MEMBER, edit))).outcome, "expired");
  assert.equal((await run(d1, awayConfirm(MEMBER, edit))).outcome, "already_confirmed");
});

test("two drafts with the same dates never file two notices", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, MEMBER.member_id);
  const one = await run(d1, awayCreate(MEMBER, { fromDate: "2026-09-23", toDate: "2026-09-24", reasonClass: "work", now: NOW }));
  const two = await run(d1, awayCreate(MEMBER, { fromDate: "2026-09-23", toDate: "2026-09-24", reasonClass: "travel", now: NOW }));
  assert.ok(one.draft && two.draft);
  assert.equal((await run(d1, awayConfirm(MEMBER, { id: one.draft.id, now: NOW }))).outcome, "confirmed");
  assert.equal((await run(d1, awayConfirm(MEMBER, { id: two.draft.id, now: NOW }))).outcome, "already_confirmed", "the write refuses a notice with the same dates");
  const count = requireRow(database, "SELECT COUNT(*) AS count FROM absences WHERE member_id = ?", [MEMBER.member_id], countRow);
  assert.equal(count.count, 1);
  database.close();
});

test("absence list uses local date and immutable removal token", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, MEMBER.member_id);
  database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, action_id, removal_token) VALUES (?, '2026-09-17', '2026-09-17', 'medical', ?, NULL, 'legacy-token')").run(MEMBER.member_id, NOW);
  const list = await run(d1, awayList(MEMBER, { now: "2026-09-18T02:00:00.000Z" }));
  assert.ok(list);
  assert.equal(list.absences[0]?.reasonClass, "other");
  assert.equal(list.absences[0]?.removalToken, "legacy-token");
  assert.equal(await run(d1, awayRemove(MEMBER, { removalToken: "legacy-token" })), "removed");
  database.close();
});

test("old removal control cannot delete a replacement absence", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, MEMBER.member_id);
  const first = await run(d1, awayCreate(MEMBER, { fromDate: "2026-09-23", toDate: "2026-09-23", reasonClass: "work", now: NOW }));
  assert.ok(first.draft);
  assert.equal((await run(d1, awayConfirm(MEMBER, { id: first.draft.id, now: NOW }))).outcome, "confirmed");
  const firstRow = requireRow(database, "SELECT removal_token FROM absences WHERE action_id = ?", [first.draft.id], removalTokenRow);
  assert.equal(await run(d1, awayRemove(MEMBER, { removalToken: firstRow.removal_token })), "removed");
  const second = await run(d1, awayCreate(MEMBER, { fromDate: "2026-09-24", toDate: "2026-09-24", reasonClass: "work", now: NOW }));
  assert.ok(second.draft);
  assert.equal((await run(d1, awayConfirm(MEMBER, { id: second.draft.id, now: NOW }))).outcome, "confirmed");
  assert.equal(await run(d1, awayRemove(MEMBER, { removalToken: firstRow.removal_token })), "not_found");
  const remaining = requireRow(database, "SELECT COUNT(*) AS count FROM absences WHERE member_id = ?", [MEMBER.member_id], countRow);
  assert.equal(remaining.count, 1);
  database.close();
});

test("an absence recorded for past dates leaves a finished raid alone", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, MEMBER.member_id);
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES
      (1, '2026-09-16T01:00:00.000Z', '2026-09-16T03:00:00.000Z', 'Past Instance', 20, 'done'),
      (2, '2026-09-23T01:00:00.000Z', '2026-09-23T03:00:00.000Z', 'Later Instance', 20, 'planned')
  `).run();
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alpha', 'Main', 'Warrior', 'Protection', 'tank', 1)").run(MEMBER.member_id);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', ?), (2, ?, 1, 'in', ?)")
    .run(MEMBER.member_id, NOW, MEMBER.member_id, NOW);

  const draft = await run(d1, awayCreate(MEMBER, { fromDate: "2026-09-15", toDate: "2026-09-24", reasonClass: "work", now: NOW }));

  assert.ok(draft.draft);
  assert.equal((await run(d1, awayConfirm(MEMBER, { id: draft.draft.id, now: NOW }))).outcome, "confirmed");

  assert.equal(requireRow(database, "SELECT state FROM signups WHERE raid_id = 1", [], stateRow).state, "in");
  assert.equal(requireRow(database, "SELECT state FROM signups WHERE raid_id = 2", [], stateRow).state, "out");
  database.close();
});

test("a name in fancy letters, other case or without its accent is the character the member already has", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, MEMBER.member_id);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Alder', 'Stone', 'priest', '', 'healer', 1)").run(MEMBER.member_id);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Bramwell', 'Möss', 'rogue', '', 'melee', 0)").run(MEMBER.member_id);

  for (const [firstName, lastName] of [["𝔞𝔩𝔡𝔢𝔯", "𝔰𝔱𝔬𝔫𝔢"], ["ALDER", "stone"], ["Bramwell", "Moss"]] as const) {
    const role = firstName === "Bramwell" ? "melee" : "healer";
    const result = await run(d1, characterAdd(MEMBER, { firstName, lastName, className: firstName === "Bramwell" ? "Rogue" : "Priest", spec: firstName === "Bramwell" ? "Combat" : "Discipline", role, now: NOW }));

    assert.equal(result.outcome, "updated", `${firstName} ${lastName}`);
  }

  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM characters WHERE member_id = ?").get(MEMBER.member_id)?.["n"], 2, "no second row");
  database.close();
});

test("a new character in fancy letters is stored in plain letters", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, MEMBER.member_id);

  assert.equal((await run(d1, characterAdd(MEMBER, { firstName: "𝔑𝔦𝔵", lastName: "𝔇𝔞𝔢𝔪𝔬𝔫", className: "Warlock", spec: "Destruction", role: "ranged", now: NOW }))).outcome, "added");
  assert.deepEqual({ ...database.prepare("SELECT first_name, last_name FROM characters WHERE member_id = ?").get(MEMBER.member_id) }, { first_name: "Nix", last_name: "Daemon" });
  database.close();
});

test("characterMain and characterRemove match spelling variants without expected and enforce expected state verbatim when supplied", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  seedMember(database, MEMBER.member_id);
  seedMember(database, "member-2");
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Alpha', 'Main', 'warrior', 'protection', 'tank', 1)").run(MEMBER.member_id);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Bramwell', 'Möss', 'Warrior', 'Fury', 'dps', 0)").run(MEMBER.member_id);
  const bramwellId = requireRow(database, "SELECT id FROM characters WHERE first_name = 'Bramwell'", [], idRow).id;
  const expected: ExpectedCharacter = { id: bramwellId, firstName: "Bramwell", lastName: "Möss", className: "Warrior", spec: "Fury", role: "dps", isMain: false };

  assert.equal((await run(d1, characterAdd(MEMBER, { firstName: "Alpha", lastName: "Main", className: "warrior", spec: "arms", role: "melee", now: NOW, expected }))).outcome, "unknown_character");
  assert.equal((await run(d1, characterAdd(MEMBER, { firstName: "bramwell", lastName: "moss", className: "warrior", spec: "arms", role: "melee", now: NOW, expected: { ...expected, className: "warrior" } }))).outcome, "stale");
  assert.equal((await run(d1, characterAdd(MEMBER, { firstName: "bramwell", lastName: "mo\u0308ss", className: "warrior", spec: "arms", role: "melee", now: NOW, expected: "none" }))).outcome, "stale");
  assert.equal((await run(d1, characterMain({ member_id: "member-2" }, { firstName: "Bramwell", lastName: "Möss", now: NOW, expected }))).outcome, "unknown_character");
  assert.equal((await run(d1, characterMain(MEMBER, { firstName: "Bramwell", lastName: "Möss", now: NOW, expected: { ...expected, role: "melee" } }))).outcome, "stale");
  assert.equal((await run(d1, characterRemove(MEMBER, { firstName: "Bramwell", lastName: "Möss", now: NOW, expected: { ...expected, isMain: true } }))).outcome, "stale");

  assert.equal((await run(d1, characterMain(MEMBER, { firstName: "BRAMWELL", lastName: "MOSS", now: NOW }))).outcome, "main_set");
  assert.equal(requireRow(database, "SELECT is_main FROM characters WHERE id = ?", [bramwellId], isMainRow).is_main, 1);
  assert.equal((await run(d1, characterRemove(MEMBER, { firstName: "𝔟𝔯𝔞𝔪𝔴𝔢𝔩𝔩", lastName: "𝔪𝔬𝔰𝔰", now: NOW }))).outcome, "removed");
  assert.equal(requireRow(database, "SELECT archived_at FROM characters WHERE id = ?", [bramwellId], archivedAtRow).archived_at, NOW);
});

test("writeCharacter clears all overrides on a winning main write and preserves them after a 0-row raced write", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  seedMember(database, MEMBER.member_id);
  seedMember(database, "officer-1", "officer");
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Alpha', 'Main', 'warrior', 'protection', 'tank', 1)").run(MEMBER.member_id);
  const mainId = requireRow(database, "SELECT id FROM characters WHERE first_name = 'Alpha'", [], idRow).id;

  const seed = () => {
    database.prepare("DELETE FROM member_discord_role_overrides").run();
    database.prepare("INSERT INTO member_discord_role_overrides (member_id, role_id, mode, set_by, set_at) VALUES (?, 'r1', 'give', 'officer-1', ?), (?, 'r2', 'give', 'officer-1', ?)").run(MEMBER.member_id, NOW, MEMBER.member_id, NOW);
  };

  const overrides = () => Number(database.prepare("SELECT COUNT(*) AS n FROM member_discord_role_overrides").get()?.["n"]);

  seed();
  let raced = false;

  const racing: D1Database = {
    prepare: query => d1.prepare(query),
    batch: async statements => {
      if (!raced) {
        raced = true;
        database.prepare("UPDATE characters SET spec = 'fury' WHERE id = ?").run(mainId);
      }

      return d1.batch?.(statements) ?? [];
    },
  };

  const expected: ExpectedCharacter = { id: mainId, firstName: "Alpha", lastName: "Main", className: "warrior", spec: "protection", role: "tank", isMain: true };

  assert.equal((await run(racing, characterAdd(MEMBER, { firstName: "Alpha", lastName: "Main", className: "warrior", spec: "arms", role: "melee", now: NOW, expected }))).outcome, "stale");
  assert.equal(raced, true);
  assert.equal(overrides(), 2);
  assert.equal(requireRow(database, "SELECT spec FROM characters WHERE id = ?", [mainId], specRow).spec, "fury");

  assert.equal((await run(d1, characterAdd(MEMBER, { firstName: "Alpha", lastName: "Main", className: "warrior", spec: "arms", role: "melee", now: NOW, expected: { ...expected, spec: "fury" } }))).outcome, "updated");
  assert.equal(overrides(), 0);

  seed();
  assert.equal((await run(d1, characterAdd(MEMBER, { firstName: "Beta", lastName: "Alt", className: "mage", spec: "frost", role: "ranged", now: NOW, expected: "none" }))).outcome, "added");
  assert.equal(overrides(), 2);

  database.prepare("UPDATE characters SET archived_at = ?, is_main = 0 WHERE member_id = ?").run(NOW, MEMBER.member_id);
  seed();
  assert.equal((await run(d1, characterAdd(MEMBER, { firstName: "Gamma", lastName: "First", className: "priest", spec: "holy", role: "healer", now: NOW, expected: "none" }))).outcome, "added");
  assert.equal(overrides(), 0);
});

test("a failed character insert propagates the database fault without retrying as an alt", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedMember(database, MEMBER.member_id);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Alpha', 'Main', 'warrior', 'protection', 'tank', 1)").run(MEMBER.member_id);
  database.exec("CREATE TRIGGER fail_character BEFORE INSERT ON characters BEGIN SELECT RAISE(ABORT, 'fixture insert failed'); END;");

  for (const expected of ["none", undefined] as const) {
    let attempts = 0;

    const dataDb: D1Database = {
      prepare: query => d1.prepare(query),
      batch: async statements => {
        attempts += 1;

        assert.ok(d1.batch);

        return d1.batch(statements);
      },
    };

    await assert.rejects(run(dataDb, characterAdd(MEMBER, { firstName: "Fern", lastName: "Moss", className: "druid", spec: "feral", role: "tank", now: NOW, expected })), /fixture insert failed/u);
    assert.equal(attempts, 1);
  }
});
