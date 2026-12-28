import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { PublicStore } from "../src/stores/public-store.ts";
import { characterAdd } from "../src/domain/member-commands.ts";
import { setRank } from "../src/domain/members.ts";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { strictFields } from "../../../packages/core/src/schema.ts";
import { resolveDiscordAdmin, applyAdminStep, discordAdminPlanSchema } from "../src/discord-admin-plan.ts";
import { AdminPlanError } from "../src/discord-admin-http.ts";
import { FencedWrite } from "../src/operation-journal.ts";
import { memberRoleConfig } from "../src/member-roles.ts";
import { migrateMemberRoleOverrides } from "../src/member-role-overrides.ts";
import { runMemberRoleSync } from "../src/member-role-sync.ts";
import { runRoleReconciliation } from "../src/role-reconciliation.ts";
import { fixture, heldRoles, seedCharacters, MEMBER, NOW, OFFICER, REQUEST } from "./discord-admin-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run } from "./run-effect.ts";
import type { D1Database } from "@tiger/core/d1-types";

const decodeStringMap = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

const decodeGuildRoles = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, managed: Schema.Boolean, position: Schema.Finite, permissions: Schema.String })));

function main(f: ReturnType<typeof fixture>) {
  return { ...f.database.prepare("SELECT class, spec, role FROM characters WHERE member_id = ? AND is_main = 1").get(MEMBER) };
}

async function syncedRoles(f: ReturnType<typeof fixture>) {
  await run(f.env, runMemberRoleSync(f.env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), MEMBER));
  await run(f.env.DB, runRoleReconciliation(f.env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));

  return heldRoles(f);
}

for (const order of ["give-first", "remove-first"] as const) {
  for (const change of [
    { class: "druid", spec: "restoration", role: "healer", remove: "healer", give: "ranged", afterClass: "druid" },
    { class: "warrior", spec: "fury", role: "melee", remove: "warrior", give: "mage", afterClass: "mage" },
  ]) {
    test(`${change.class} replacement ${order} updates only the main and both role checks; retry and Undo are safe`, async () => {
      const pair = [
        { kind: "member_roles", member: "Rowan", role: change.give, mode: "give" },
        { kind: "member_roles", member: "Rowan", role: change.remove, mode: "remove" },
      ];

      const f = fixture({ response: { operations: order === "give-first" ? pair : pair.reverse() } });

      try {
        seedCharacters(f, change.class, change.spec, change.role);
        const before = f.database.prepare("SELECT * FROM characters ORDER BY id").all();
        await f.mention(); await f.flush();
        assert.equal(f.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST)?.state, "applied");
        assert.deepEqual(main(f), { class: change.afterClass, spec: "", role: "ranged" });
        assert.match(String(f.database.prepare("SELECT line FROM audit_outbox WHERE request_id = ? AND kind = 'change' ORDER BY step LIMIT 1").get(REQUEST)?.line), /Set main character: .*ranged, spec unknown/u);
        const publicRoster = await run(f.env.DB, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "public" })));
        assert.ok(publicRoster.characters.some(row => row.class === change.afterClass && row.role === "ranged"));
        const classIds = decodeStringMap(JSON.parse(f.env.DISCORD_CLASS_ROLE_IDS ?? "{}"));
        const raidIds = decodeStringMap(JSON.parse(f.env.DISCORD_RAID_ROLE_IDS ?? "{}"));
        const roles = await syncedRoles(f);
        assert.ok(roles.includes(classIds[change.afterClass] ?? "missing"));
        assert.ok(roles.includes(raidIds.ranged ?? "missing"));
        assert.ok(!roles.includes(raidIds[change.role] ?? "missing"));
        await f.mention(); await f.flush();
        assert.deepEqual(main(f), { class: change.afterClass, spec: "", role: "ranged" });
        await f.mention("500000000000000050", "undo that", { reply: f.replyOf(REQUEST) }); await f.flush();
        assert.match(String(f.database.prepare("SELECT result FROM discord_admin_requests WHERE message_id = '500000000000000050'").get()?.result), /Restored/u);
        assert.deepEqual(f.database.prepare("SELECT * FROM characters ORDER BY id").all(), before);
        await f.mention("500000000000000050", "undo that", { reply: f.replyOf(REQUEST) }); await f.flush();
        assert.deepEqual(f.database.prepare("SELECT * FROM characters ORDER BY id").all(), before);
      } finally { f.close(); }
    });
  }
}

test("later character and officer edits control both role checks despite old overrides", async () => {
  const f = fixture({ response: { kind: "member_roles", member: "Rowan", role: "mage", mode: "give" } });

  try {
    seedCharacters(f, "warrior", "fury", "melee");
    const classes = decodeStringMap(JSON.parse(f.env.DISCORD_CLASS_ROLE_IDS ?? "{}"));
    f.database.prepare("INSERT INTO member_discord_role_overrides(member_id, role_id, mode, set_by, set_at) VALUES (?, ?, 'give', ?, ?), (?, ?, 'remove', ?, ?)")
      .run(MEMBER, classes.mage ?? "missing", OFFICER, NOW, MEMBER, classes.druid ?? "missing", OFFICER, NOW);
    await f.mention(); await f.flush();
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_requests WHERE state = 'applied'").get()?.n, 0);
    assert.equal((await run(f.env.DB, characterAdd({ member_id: MEMBER }, { firstName: "Rowan", lastName: "Main", className: "druid", spec: "balance", role: "ranged", now: NOW }))).outcome, "updated");
    const roles = await syncedRoles(f);
    assert.ok(roles.includes(classes.druid ?? "missing"));
    assert.ok(!roles.includes(classes.mage ?? "missing"));
    assert.deepEqual(main(f), { class: "druid", spec: "balance", role: "ranged" });
    f.database.prepare("UPDATE members SET rank = 'gm' WHERE id = ?").run(OFFICER);
    assert.deepEqual(await run(f.env.DB, setRank({ member_id: OFFICER }, { memberId: MEMBER, displayName: "Rowan", rank: "trial", duties: [], className: "rogue", raidRole: "melee", now: NOW })), { duties: [] });
    const officerRoles = await syncedRoles(f);
    assert.ok(officerRoles.includes(classes.rogue ?? "missing"));
    assert.ok(!officerRoles.includes(classes.mage ?? "missing"));
  } finally { f.close(); }
});

test("compatible specs stay; missing or changed mains cannot be changed or restored", async () => {
  const f = fixture({ response: { kind: "member_roles", member: "Rowan", role: "tank", mode: "give" } });

  try {
    const op = { kind: "member_roles", member: "Rowan", role: "tank", mode: "give" } as const;
    await assert.rejects(run(f.env, resolveDiscordAdmin(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), [op])), AdminPlanError);
    seedCharacters(f, "druid", "feral", "melee");
    await f.mention(); await f.flush();
    assert.deepEqual(main(f), { class: "druid", spec: "feral", role: "tank" });
    f.database.prepare("UPDATE characters SET is_main = 0").run();
    f.database.prepare("UPDATE characters SET is_main = 1 WHERE last_name = 'Alt'").run();
    await f.mention("500000000000000050", "undo that", { reply: f.replyOf(REQUEST) }); await f.flush();
    assert.deepEqual(main(f), { class: "priest", spec: "holy", role: "healer" });
    assert.throws(() => f.database.prepare("UPDATE characters SET is_main = 1").run(), /UNIQUE/u);
  } finally { f.close(); }
});

test("current role removal and incompatible class/role choices are refused before writes", async () => {
  const f = fixture();

  try {
    seedCharacters(f, "warrior", "fury", "melee");

    for (const [role, mode] of [["warrior", "remove"], ["melee", "remove"], ["healer", "give"], ["priest", "give"]] as const) {
      await assert.rejects(run(f.env, resolveDiscordAdmin(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), [{ kind: "member_roles", member: "Rowan", role, mode }])), AdminPlanError);
    }

    assert.deepEqual(main(f), { class: "warrior", spec: "fury", role: "melee" });
  } finally { f.close(); }
});

for (const fault of ["lost-lock", "changed-character", "batch-failure"] as const) {
  test(`a main character write and its journal are atomic: ${fault}`, async () => {
    const f = fixture({ response: { kind: "member_roles", member: "Rowan", role: "mage", mode: "give" } });

    try {
      seedCharacters(f, "warrior", "fury", "melee");
      await f.mention();
      const row = f.database.prepare("SELECT operation FROM discord_admin_requests WHERE message_id = ?").get(REQUEST);
      const plan = Schema.decodeUnknownSync(discordAdminPlanSchema, strictFields)(JSON.parse(String(row?.operation)));
      const step = plan.steps[0];
      assert.ok(step);
      f.database.prepare("UPDATE discord_admin_lock SET token = 'first' WHERE id = 1").run();
      f.database.prepare("INSERT INTO discord_admin_steps(message_id, step, state) VALUES (?, 0, 'running')").run(REQUEST);
      const db = f.env.DB;
      const batch = db.batch?.bind(db);
      assert.ok(batch);

      const env = { ...f.env, DB: { prepare: db.prepare.bind(db), async batch(statements: Parameters<typeof batch>[0]) {
        if (fault === "lost-lock") f.database.prepare("UPDATE discord_admin_lock SET token = 'second' WHERE id = 1").run();
        else if (fault === "changed-character") f.database.prepare("UPDATE characters SET spec = 'arms' WHERE is_main = 1").run();
        else f.database.exec("CREATE TEMP TRIGGER fail_step BEFORE UPDATE ON discord_admin_steps BEGIN SELECT RAISE(ABORT, 'synthetic batch failure'); END");

        return batch(statements);
      } } };

      await assert.rejects(run(env, applyAdminStep(env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), step, { message: REQUEST, index: 0, officer: OFFICER, now: NOW, writer: { token: "first" }, guard: Effect.void })), Match.value(fault).pipe(
        Match.when("lost-lock", () => FencedWrite),
        Match.when("changed-character", () => AdminPlanError),
        Match.orElse(() => /synthetic batch failure/u),
      ));
      assert.deepEqual(main(f), { class: "warrior", spec: fault === "changed-character" ? "arms" : "fury", role: "melee" });
      assert.equal(f.database.prepare("SELECT state FROM discord_admin_steps WHERE message_id = ?").get(REQUEST)?.state, "running");
      assert.equal(f.database.prepare("SELECT done FROM discord_admin_effects WHERE message_id = ?").get(REQUEST)?.done, 0);

      if (fault === "batch-failure") f.database.exec("DROP TRIGGER fail_step");
      f.database.prepare("UPDATE discord_admin_lock SET token = 'second' WHERE id = 1").run();
      const retry = await run(f.env, resolveDiscordAdmin(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), [step.operation]));
      const retryStep = retry.steps[0];
      assert.ok(retryStep);
      await run(f.env, applyAdminStep(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), retryStep, { message: REQUEST, index: 0, officer: OFFICER, now: NOW, writer: { token: "second" }, guard: Effect.void }));
      assert.deepEqual(main(f), { class: "mage", spec: "", role: "ranged" });
      assert.equal(f.database.prepare("SELECT state FROM discord_admin_steps WHERE message_id = ?").get(REQUEST)?.state, "done");
      assert.equal(f.database.prepare("SELECT done FROM discord_admin_effects WHERE message_id = ?").get(REQUEST)?.done, 1);
    } finally { f.close(); }
  });
}

for (const migrated of [false, true]) {
  test(`old override Undo truthfully refuses: migrated=${migrated}`, async () => {
    const f = fixture({ response: { kind: "member_roles", member: "Rowan", role: "mage", mode: "give" } });

    try {
      seedCharacters(f, "warrior", "fury", "melee");
      await f.mention(); await f.flush();
      const row = f.database.prepare("SELECT operation FROM discord_admin_requests WHERE message_id = ?").get(REQUEST);
      const plan = Schema.decodeUnknownSync(discordAdminPlanSchema, strictFields)(JSON.parse(String(row?.operation)));
      const legacy = { ...plan, steps: plan.steps.map(step => step.owner?.kind === "character" ? { ...step, owner: { kind: "character", before: step.owner.before } } : step) };
      f.database.prepare("UPDATE discord_admin_requests SET operation = ? WHERE message_id = ?").run(JSON.stringify(legacy), REQUEST);
      const role = plan.steps[0]?.roles[0]?.id;
      assert.ok(role);
      f.database.prepare("INSERT INTO member_discord_role_overrides(member_id, role_id, mode, set_by, set_at) VALUES (?, ?, 'give', ?, ?)").run(MEMBER, role, OFFICER, NOW);
      const snapshot = { kind: "owner", path: "override", read: MEMBER, method: "D1", before: null, after: { mode: "give", set_by: OFFICER, set_at: NOW }, target: role };
      f.database.prepare("UPDATE discord_admin_effects SET snapshot = ? WHERE message_id = ?").run(JSON.stringify(snapshot), REQUEST);
      const roles = memberRoleConfig(f.env);
      assert.ok(roles);

      if (migrated) await run(f.env.DB, migrateMemberRoleOverrides(roles, NOW));
      await f.mention("500000000000000050", "undo that", { reply: f.replyOf(REQUEST) }); await f.flush();
      assert.match(String(f.database.prepare("SELECT result FROM discord_admin_requests WHERE message_id = '500000000000000050'").get()?.result), /cannot be safely undone/u);
      assert.equal(f.database.prepare("SELECT count(*) AS n FROM member_discord_role_overrides").get()?.n, migrated ? 0 : 1);
      assert.deepEqual(main(f), { class: "mage", spec: "", role: "ranged" });
    } finally { f.close(); }
  });
}

for (const change of ["Administrator", "hierarchy"] as const) {
  for (const action of ["paired-change", "Undo"] as const) {
    test(`${action} checks the roles the main will receive after a ${change} change`, async () => {
      const give = { kind: "member_roles", member: "Rowan", role: "mage", mode: "give" };
      const f = fixture({ response: action === "Undo" ? give : { operations: [{ kind: "member_roles", member: "Rowan", role: "warrior", mode: "remove" }, give] } });

      try {
        seedCharacters(f, "warrior", "fury", "melee");
        await f.mention();

        if (action === "Undo") await f.flush();

        const roles = decodeGuildRoles(await (await f.transport(`https://discord.com/api/v10/guilds/${f.env.DISCORD_GUILD_ID}/roles`)).json());

        const target = action === "Undo" ? "warrior" : "mage";
        f.state("admin_roles", roles.map(role => role.name.toLowerCase() === target ? { ...role, ...change === "Administrator" ? { permissions: "8" } : { position: 101 } } : role));

        if (action === "Undo") await f.mention("500000000000000050", "undo that", { reply: f.replyOf(REQUEST) });
        await f.flush();
        assert.deepEqual(main(f), action === "Undo" ? { class: "mage", spec: "", role: "ranged" } : { class: "warrior", spec: "fury", role: "melee" });
        const request = action === "Undo" ? "500000000000000050" : REQUEST;
        assert.match(String(f.database.prepare("SELECT result FROM discord_admin_requests WHERE message_id = ?").get(request)?.result), change === "Administrator" ? /Administrator/u : /above/u);
      } finally { f.close(); }
    });
  }
}

for (const change of ["the old main becomes an alternate", "the old main is archived"] as const) {
  test(`a rank edit saves nothing when ${change} during the edit`, async () => {
    const f = fixture();

    try {
      seedCharacters(f);
      f.database.prepare("UPDATE members SET rank = 'gm' WHERE id = ?").run(OFFICER);
      const stored = f.env.DB;
      const batch = stored.batch?.bind(stored);
      assert.ok(batch);

      const switched: D1Database = { prepare: query => stored.prepare(query), batch: statements => {
        f.database.prepare("UPDATE characters SET is_main = 0, archived_at = ? WHERE member_id = ? AND first_name = 'Rowan' AND last_name = 'Main'")
          .run(change === "the old main is archived" ? NOW : null, MEMBER);
        f.database.prepare("UPDATE characters SET is_main = 1 WHERE member_id = ? AND last_name = 'Alt'").run(MEMBER);

        return batch(statements);
      } };

      await assert.rejects(run(switched, setRank({ member_id: OFFICER }, { memberId: MEMBER, displayName: "Rowan", rank: "raider", duties: [], className: "rogue", raidRole: "melee", now: NOW })));
      assert.equal(f.database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.["rank"], "trial");
      assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM characters WHERE member_id = ? AND class = 'rogue'").get(MEMBER)?.["n"], 0);
    } finally { f.close(); }
  });
}
