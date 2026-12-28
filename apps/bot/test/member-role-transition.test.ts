import assert from "node:assert/strict";
import { test } from "node:test";
import { memberRoleConfig } from "../src/member-roles.ts";
import { migrateMemberRoleOverrides } from "../src/member-role-overrides.ts";
import { runMemberRoleSync } from "../src/member-role-sync.ts";
import { runRoleReconciliation } from "../src/role-reconciliation.ts";
import { characterAdd, characterMain, characterRemove } from "../src/domain/member-commands.ts";
import { setRank } from "../src/domain/members.ts";
import { fixture, heldRoles, seedCharacters, MEMBER, OFFICER, NOW } from "./discord-admin-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run } from "./run-effect.ts";

type Fixture = ReturnType<typeof fixture>;

function config(f: Fixture) {
  const result = memberRoleConfig(f.env);
  assert.ok(result);

  return result;
}

function save(f: Fixture, code: string, mode: "give" | "remove") {
  const maps = config(f);
  const id = maps.classes[code] ?? maps.raids[code] ?? code;
  f.database.prepare("INSERT INTO member_discord_role_overrides(member_id, role_id, mode, set_by, set_at) VALUES (?, ?, ?, ?, ?)").run(MEMBER, id, mode, OFFICER, NOW);
}

function main(f: Fixture) {
  return { ...f.database.prepare("SELECT class, spec, role FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL").get(MEMBER) };
}

function count(f: Fixture) {
  return f.database.prepare("SELECT count(*) AS n FROM member_discord_role_overrides").get()?.n;
}

const held = async (f: Fixture) => new Set(await heldRoles(f));

for (const first of ["member-sync", "reconciliation"] as const) {
  test(`${first} first moves the saved druid role to the main and keeps its effective roles`, async () => {
    const f = fixture();

    try {
      seedCharacters(f);
      save(f, "ranged", "give"); save(f, "healer", "remove");
      const maps = config(f);
      f.state(`member_roles:${MEMBER}`, [maps.classes.druid ?? "", maps.raids.ranged ?? ""]);

      if (first === "member-sync") await run(f.env, runMemberRoleSync(f.env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), MEMBER));
      else await run(f.env.DB, runRoleReconciliation(f.env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
      assert.deepEqual(main(f), { class: "druid", spec: "", role: "ranged" });
      assert.equal(count(f), 0);
      const roles = await held(f);
      assert.ok(roles.has(maps.raids.ranged ?? ""));
      assert.ok(!roles.has(maps.raids.healer ?? ""));
      const before = f.database.prepare("SELECT * FROM characters ORDER BY id").all();
      await run(f.env.DB, migrateMemberRoleOverrides(maps, NOW));
      assert.deepEqual(f.database.prepare("SELECT * FROM characters ORDER BY id").all(), before);
      assert.deepEqual({ ...before[1] }, { ...f.database.prepare("SELECT * FROM characters WHERE is_main = 0").get() });
    } finally { f.close(); }
  });
}

for (const corrected of [false, true]) {
  test(`the Rowan and Jim choices migrate without losing corrected specs: corrected=${corrected}`, async () => {
    for (const person of ["Rowan", "Jim"] as const) {
      const f = fixture();

      try {
        if (person === "Rowan") {
          seedCharacters(f, "druid", corrected ? "balance" : "restoration", corrected ? "ranged" : "healer");
          save(f, "healer", "remove"); save(f, "ranged", "give");
        } else {
          seedCharacters(f, corrected ? "mage" : "warrior", corrected ? "" : "fury", corrected ? "ranged" : "melee");
          save(f, "warrior", "remove"); save(f, "mage", "give");
          save(f, "melee", "remove"); save(f, "ranged", "give");
        }

        await run(f.env.DB, migrateMemberRoleOverrides(config(f), NOW));
        assert.deepEqual(main(f), { class: person === "Rowan" ? "druid" : "mage", spec: person === "Rowan" && corrected ? "balance" : "", role: "ranged" });
        assert.equal(count(f), 0);
        assert.equal((await run(f.env.DB, characterAdd({ member_id: MEMBER }, { firstName: "Rowan", lastName: "Main", className: "warlock", spec: "affliction", role: "ranged", now: NOW }))).outcome, "updated");
        await run(f.env.DB, migrateMemberRoleOverrides(config(f), NOW));
        assert.deepEqual(main(f), { class: "warlock", spec: "affliction", role: "ranged" });
      } finally { f.close(); }
    }
  });
}

for (const unresolved of ["two-classes", "two-roles", "incompatible", "unknown-role", "no-main"] as const) {
  test(`unresolved ${unresolved} keeps saved choices and their effective roles through both checks`, async () => {
    const f = fixture();

    try {
      seedCharacters(f, "warrior", "fury", "melee");

      if (unresolved === "two-classes") save(f, "mage", "give");
      else if (unresolved === "two-roles") save(f, "tank", "give");
      else if (unresolved === "incompatible") { save(f, "melee", "remove"); save(f, "healer", "give"); }
      else if (unresolved === "unknown-role") save(f, "999000000000000001", "give");
      else { f.database.prepare("UPDATE characters SET is_main = 0").run(); save(f, "ranged", "give"); }

      const before = f.database.prepare("SELECT * FROM member_discord_role_overrides ORDER BY role_id").all();
      const mainBefore = main(f);
      await run(f.env, runMemberRoleSync(f.env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), MEMBER));
      const roles = await held(f);
      await run(f.env.DB, runRoleReconciliation(f.env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
      assert.deepEqual(main(f), mainBefore);
      assert.deepEqual(f.database.prepare("SELECT * FROM member_discord_role_overrides ORDER BY role_id").all(), before);
      const managed = new Set(config(f).ids);
      assert.deepEqual(new Set([...(await held(f))].filter(role => managed.has(role))), new Set([...roles].filter(role => managed.has(role))));

      if (unresolved === "two-classes") assert.ok(roles.has(config(f).classes.mage ?? ""));

      if (unresolved === "two-roles") assert.ok(roles.has(config(f).raids.tank ?? ""));

      if (unresolved === "no-main") assert.ok(roles.has(config(f).raids.ranged ?? ""));

      if (unresolved === "incompatible") { assert.ok(roles.has(config(f).raids.healer ?? "")); assert.ok(!roles.has(config(f).raids.melee ?? "")); }

      await run(f.env.DB, migrateMemberRoleOverrides(config(f), NOW));
      assert.deepEqual(f.database.prepare("SELECT * FROM member_discord_role_overrides ORDER BY role_id").all(), before);
    } finally { f.close(); }
  });
}

for (const fault of ["character-edit", "choice-edit", "explicit-resolution", "batch-failure"] as const) {
  test(`migration checks concurrent state and rolls back both writes: ${fault}`, async () => {
    const f = fixture();

    try {
      seedCharacters(f);
      save(f, "healer", "remove"); save(f, "ranged", "give");
      const db = f.env.DB;
      const batch = db.batch?.bind(db);
      assert.ok(batch);

      const raced = { prepare: db.prepare.bind(db), async batch(statements: Parameters<typeof batch>[0]) {
        if (fault === "character-edit") f.database.prepare("UPDATE characters SET spec = 'balance', role = 'ranged' WHERE is_main = 1").run();
        else if (fault === "choice-edit") f.database.prepare("UPDATE member_discord_role_overrides SET set_at = '2026-10-06T00:00:00Z'").run();
        else if (fault === "explicit-resolution") await run(db, characterAdd({ member_id: MEMBER }, { firstName: "Rowan", lastName: "Main", className: "druid", spec: "restoration", role: "healer", now: NOW }));
        else f.database.exec("CREATE TEMP TRIGGER reject_retirement BEFORE DELETE ON member_discord_role_overrides BEGIN SELECT RAISE(ABORT, 'synthetic retirement failure'); END");

        return batch(statements);
      } };

      if (fault === "batch-failure") await assert.rejects(run(raced, migrateMemberRoleOverrides(config(f), NOW)), /synthetic retirement failure/u);
      else await run(raced, migrateMemberRoleOverrides(config(f), NOW));
      assert.equal(count(f), fault === "explicit-resolution" ? 0 : 2);
      assert.deepEqual(main(f), fault === "character-edit" ? { class: "druid", spec: "balance", role: "ranged" } : { class: "druid", spec: "restoration", role: "healer" });

      if (fault === "batch-failure") f.database.exec("DROP TRIGGER reject_retirement");
      await run(db, migrateMemberRoleOverrides(config(f), NOW));
      assert.equal(count(f), 0);
      assert.equal(main(f).role, fault === "explicit-resolution" ? "healer" : "ranged");
    } finally { f.close(); }
  });
}

for (const resolution of ["main-edit", "main-choice", "main-remove", "first-main", "officer"] as const) {
  test(`an explicit ${resolution} resolves pending choices; alt and rank-only changes keep them`, async () => {
    const f = fixture();

    try {
      seedCharacters(f, "warrior", "fury", "melee");
      save(f, "mage", "give");
      assert.equal((await run(f.env.DB, characterAdd({ member_id: MEMBER }, { firstName: "Rowan", lastName: "Alt", className: "priest", spec: "holy", role: "healer", now: NOW }))).outcome, "updated");
      assert.equal(count(f), 1);
      f.database.prepare("UPDATE members SET rank = 'gm' WHERE id = ?").run(OFFICER);
      assert.deepEqual(await run(f.env.DB, setRank({ member_id: OFFICER }, { memberId: MEMBER, displayName: "Rowan", rank: "trial", duties: [], now: NOW })), { duties: [] });
      assert.equal(count(f), 1);

      assert.equal(await run(f.env.DB, setRank({ member_id: OFFICER }, { memberId: MEMBER, displayName: "Rowan", rank: "trial", duties: [], className: "mage", now: NOW })), "missing_character");
      assert.equal(count(f), 1);
      assert.deepEqual(main(f), { class: "warrior", spec: "fury", role: "melee" });

      if (resolution === "main-edit") await run(f.env.DB, characterAdd({ member_id: MEMBER }, { firstName: "Rowan", lastName: "Main", className: "druid", spec: "balance", role: "ranged", now: NOW }));
      else if (resolution === "main-choice") await run(f.env.DB, characterMain({ member_id: MEMBER }, { firstName: "Rowan", lastName: "Alt", now: NOW }));
      else if (resolution === "main-remove") await run(f.env.DB, characterRemove({ member_id: MEMBER }, { firstName: "Rowan", lastName: "Main", now: NOW }));
      else if (resolution === "first-main") {
        f.database.prepare("DELETE FROM characters").run();
        await run(f.env.DB, characterAdd({ member_id: MEMBER }, { firstName: "Rowan", lastName: "New", className: "mage", spec: "frost", role: "ranged", now: NOW }));
      } else await run(f.env.DB, setRank({ member_id: OFFICER }, { memberId: MEMBER, displayName: "Rowan", rank: "trial", duties: [], className: "rogue", raidRole: "melee", now: NOW }));
      assert.equal(count(f), 0);
    } finally { f.close(); }
  });
}

for (const firstMain of [false, true]) {
  test(`a failed explicit resolution keeps the main and saved choices together: first-main=${firstMain}`, async () => {
    const f = fixture();

    try {
      if (!firstMain) seedCharacters(f, "warrior", "fury", "melee");
      save(f, "mage", "give");
      const before = f.database.prepare("SELECT * FROM characters ORDER BY id").all();
      f.database.exec("CREATE TEMP TRIGGER reject_resolution BEFORE DELETE ON member_discord_role_overrides BEGIN SELECT RAISE(ABORT, 'synthetic resolution failure'); END");
      await assert.rejects(run(f.env.DB, characterAdd({ member_id: MEMBER }, { firstName: "Rowan", lastName: "Main", className: "mage", spec: "frost", role: "ranged", now: NOW })), /synthetic resolution failure/u);
      assert.deepEqual(f.database.prepare("SELECT * FROM characters ORDER BY id").all(), before);
      assert.equal(count(f), 1);
    } finally { f.close(); }
  });
}

for (const completeSpec of [false, true]) {
  test(`migration before a rank-only batch keeps the migrated main and sync: complete-spec=${completeSpec}`, async () => {
    const f = fixture();

    try {
      seedCharacters(f, "warrior", "fury", "melee");
      save(f, "warrior", "remove"); save(f, "mage", "give");
      save(f, "melee", "remove"); save(f, "ranged", "give");
      const db = f.env.DB;
      const batch = db.batch?.bind(db);
      assert.ok(batch);
      let migrated = false;

      const interleaved = { prepare: db.prepare.bind(db), async batch(statements: Parameters<typeof batch>[0]) {
        await run(db, migrateMemberRoleOverrides(config(f), NOW));

        if (completeSpec) await run(db, characterAdd({ member_id: MEMBER }, { firstName: "Rowan", lastName: "Main", className: "mage", spec: "frost", role: "ranged", now: NOW }));
        migrated = true;
        f.database.exec("CREATE TEMP TRIGGER reject_rank_character_write BEFORE UPDATE OF class, spec, role ON characters BEGIN SELECT RAISE(ABORT, 'rank-only changed character fields'); END");

        return batch(statements);
      } };

      assert.deepEqual(await run(interleaved, setRank({ member_id: OFFICER }, { memberId: MEMBER, displayName: "Rowan", rank: "raider", now: NOW })), { duties: [] });
      assert.equal(migrated, true);
      assert.equal(count(f), 0);
      assert.deepEqual(main(f), { class: "mage", spec: completeSpec ? "frost" : "", role: "ranged" });
      assert.deepEqual({ ...f.database.prepare("SELECT rank, rank_set_by, rank_set_at, duties FROM members WHERE id = ?").get(MEMBER) }, { rank: "raider", rank_set_by: OFFICER, rank_set_at: NOW, duties: "[]" });
      await run(f.env, runMemberRoleSync(f.env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), MEMBER));
      await run(f.env.DB, runRoleReconciliation(f.env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
      const roles = await held(f);
      assert.ok(roles.has(config(f).classes.mage ?? ""));
      assert.ok(roles.has(config(f).raids.ranged ?? ""));
      assert.ok(!roles.has(config(f).classes.warrior ?? ""));
      assert.ok(!roles.has(config(f).raids.melee ?? ""));
      assert.deepEqual(main(f), { class: "mage", spec: completeSpec ? "frost" : "", role: "ranged" });
    } finally { f.close(); }
  });
}

for (const field of ["class", "role"] as const) {
  for (const changesCurrent of [false, true]) {
    test(`a partial ${field} edit keeps concurrent unspecified values: changes-current=${changesCurrent}`, async () => {
      const f = fixture();

      try {
        seedCharacters(f, "warrior", "fury", "melee");
        const db = f.env.DB;
        const batch = db.batch?.bind(db);
        assert.ok(batch);

        const current = field === "class"
          ? changesCurrent ? { class: "warlock", spec: "affliction", role: "ranged" } : { class: "druid", spec: "balance", role: "ranged" }
          : changesCurrent ? { class: "shaman", spec: "restoration", role: "healer" } : { class: "mage", spec: "fire", role: "ranged" };

        const interleaved = { prepare: db.prepare.bind(db), async batch(statements: Parameters<typeof batch>[0]) {
          f.database.prepare("UPDATE characters SET class = ?, spec = ?, role = ?, last_name = 'Latest' WHERE member_id = ? AND is_main = 1").run(current.class, current.spec, current.role, MEMBER);

          return batch(statements);
        } };

        const requested = field === "class" ? { className: "druid" } : { raidRole: "ranged" };
        assert.deepEqual(await run(interleaved, setRank({ member_id: OFFICER }, { memberId: MEMBER, displayName: "Rowan", rank: "raider", now: NOW, ...requested })), { duties: [] });
        assert.deepEqual(main(f), { class: field === "class" ? "druid" : current.class, spec: changesCurrent ? "" : current.spec, role: "ranged" });
        assert.equal(f.database.prepare("SELECT last_name FROM characters WHERE member_id = ? AND is_main = 1").get(MEMBER)?.last_name, "Latest");
        assert.equal(f.database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.rank, "raider");
      } finally { f.close(); }
    });
  }
}
