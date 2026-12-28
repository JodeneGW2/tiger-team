import assert from "node:assert/strict";
import { test } from "node:test";
import { liveServer, resolveDiscordAdmin } from "../src/discord-admin-plan.ts";
import { adminTools } from "../src/agent-admin.ts";
import { fixture, MEMBER, OFFICER, NOW, CHANNEL, REQUEST } from "./discord-admin-fixture.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { runRoleReconciliation } from "../src/role-reconciliation.ts";
import { run, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const decodeMemberRoles = Schema.decodeUnknownSync(Schema.Struct({ roles: Schema.Array(Schema.String) }));

const ranks = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS);

function toolsFor(f: ReturnType<typeof fixture>, requestId = REQUEST, requester = OFFICER) {
  f.state(`member_fields:${MEMBER}`, { user: { id: MEMBER, username: "Rowan" }, nick: null });
  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Officer', ?, 'Give Member', ?, ?, 'gated', 'answer')").run(requestId, requester, CHANNEL, NOW, NOW.slice(0, 10));
  
  return effectTools(f.env, adminTools({ env: f.env, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), requestId, requester, channelId: CHANNEL, now: NOW }));
}

async function memberRoles(f: ReturnType<typeof fixture>) {
  return (await toolsFor(f)).find(tool => tool.definition.function.name === "member_roles") ?? assert.fail("Missing member_roles");
}

test("a current Discord member can receive Member rank without a character or prior roster row", async () => {
  const f = fixture(undefined, undefined, "absent");

  try {
    const member = await f.transport(`https://discord.com/api/v10/guilds/${f.env.DISCORD_GUILD_ID}/members/${MEMBER}`);
    assert.equal(member.status, 200);

    const plan = await run(f.env, resolveDiscordAdmin(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), [{ kind: "member_roles", member: "Rowan", role: "Member", mode: "give" }]));

    assert.equal(plan.steps[0]?.owner?.kind, "member_create");
  } finally { f.close(); }
});

test("Member assignment creates the roster once, saves a journal and audit, and replays the saved result", async () => {
  const f = fixture(undefined, undefined, "absent");

  try {
    f.database.exec(`
      CREATE TABLE member_history (id TEXT);
      CREATE TRIGGER save_member AFTER INSERT ON members
      BEGIN INSERT INTO member_history VALUES (NEW.id); END;
    `);
    const tool = await memberRoles(f);
    const args = JSON.stringify({ memberId: MEMBER, roleId: ranks.member, mode: "give" });
    const first = await runPure(tool.run(args, { id: "member-1" }));
    assert.equal(JSON.parse(first).ok, true, first);
    assert.equal(JSON.parse(first).undo, "not available");
    assert.match(JSON.parse(first).undoNote, /Automatic undo is not available for a new roster record/u);
    assert.deepEqual(JSON.parse(first).changes[0].verified, { memberRecordCreated: true, rosterRank: "member", discordRolePending: true });
    assert.deepEqual({ ...f.database.prepare("SELECT rank, founding, duties, rank_set_by FROM members WHERE id = ?").get(MEMBER) }, { rank: "member", founding: 0, duties: "[]", rank_set_by: OFFICER });
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM characters WHERE member_id = ?").get(MEMBER)?.n, 0);
    assert.equal(f.database.prepare("SELECT state FROM discord_admin_effects").get()?.state, "applied");
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM audit_outbox").get()?.n, 1);
    assert.match(String(f.database.prepare("SELECT line FROM audit_outbox").get()?.line), /Create Member roster entry.*Undo not available/u);
    assert.equal(await runPure(tool.run(args, { id: "member-1" })), first);
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_effects").get()?.n, 1);
    await run(f.env.DB, runRoleReconciliation(f.env, NOW, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
    const member = decodeMemberRoles(await (await f.transport(`https://discord.com/api/v10/guilds/${f.env.DISCORD_GUILD_ID}/members/${MEMBER}`)).json());
    assert.deepEqual(member.roles, [ranks.member]);
  } finally { f.close(); }
});

test("Member creation requires a current officer and keeps the GM-only Officer rule", async () => {
  for (const scenario of ["caller_lost_role", "officer_rank"] as const) {
    const f = fixture(undefined, undefined, scenario === "officer_rank" ? "trial" : "absent");

    try {
      if (scenario === "officer_rank") {
        const server = await runPure(liveServer(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));

        f.state("admin_roles", server.roles.map(role => ({ ...role, permissions: role.id === ranks.officer ? "0" : role.permissions })));
      }

      if (scenario === "caller_lost_role") {
        f.state(`member_roles:${OFFICER}`, []);
      }

      const tool = await memberRoles(f);
      const result = JSON.parse(await runPure(tool.run(JSON.stringify({ memberId: MEMBER, roleId: scenario === "officer_rank" ? ranks.officer : ranks.member, mode: "give" }), { id: "permission-1" })));
      assert.equal(result.ok, false);
      assert.match(result.error, scenario === "officer_rank" ? /only the GM can give or take the Officer rank/u : /current officer or the GM/u);
      assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_effects WHERE state = 'applied'").get()?.n, 0);
      assert.equal(f.database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.rank, scenario === "officer_rank" ? "trial" : undefined);
    } finally { f.close(); }
  }
});

test("a mixed request keeps its earlier reversible change available for undo", async () => {
  const f = fixture(undefined, undefined, "absent");

  try {
    const tools = await toolsFor(f);
    const nickname = tools.find(tool => tool.definition.function.name === "member_nickname");
    const member = tools.find(tool => tool.definition.function.name === "member_roles");
    assert.ok(nickname);
    assert.ok(member);
    assert.equal(JSON.parse(await runPure(nickname.run(JSON.stringify({ memberId: MEMBER, nickname: "Kae" }), { id: "nick-1" }))).ok, true);
    const result = JSON.parse(await runPure(member.run(JSON.stringify({ memberId: MEMBER, roleId: ranks.member, mode: "give" }), { id: "member-1" })));
    assert.equal(result.ok, true);
    assert.match(result.undo, /available/u);
    assert.match(result.undoNote, /Automatic undo is not available for a new roster record/u);
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_effects WHERE json_extract(snapshot, '$.kind') = 'irreversible'").get()?.n, 1);
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_effects WHERE json_extract(snapshot, '$.kind') = 'fields'").get()?.n, 1);
  } finally { f.close(); }
});

test("missing roster requests explain the refusal and do not restore departed records", async () => {
  for (const scenario of ["duty", "officer", "departed", "live_officer"] as const) {
    const f = fixture(undefined, undefined, scenario === "departed" ? "trial" : "absent");

    try {
      if (scenario === "departed") f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);

      if (scenario === "live_officer") f.state(`member_roles:${MEMBER}`, [ranks.officer]);

      const tool = await memberRoles(f);

      const roleId = Match.value(scenario).pipe(
        Match.when("duty", () => Object.values(JSON.parse(PROD_VARS.DISCORD_DUTY_ROLE_IDS))[0]),
        Match.when("officer", () => ranks.officer),
        Match.orElse(() => ranks.member),
      );

      const result = JSON.parse(await runPure(tool.run(JSON.stringify({ memberId: MEMBER, roleId, mode: "give" }), { id: "refusal-1" })));
      assert.equal(result.ok, false, scenario);
      assert.match(result.error, Match.value(scenario).pipe(
        Match.when("departed", () => /departed roster record/u),
        Match.when("live_officer", () => /already has a role owned by the roster/u),
        Match.orElse(() => /no roster record/u),
      ));
      assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_effects").get()?.n, 0);
      assert.equal(f.database.prepare("SELECT count(*) AS n FROM members WHERE id = ? AND left_at IS NULL").get(MEMBER)?.n, 0);
    } finally { f.close(); }
  }
});

test("member_roles refuses the Onyx and Amber crew roles and points to set_member_crew", async () => {
  const crews: Record<string, string> = JSON.parse(PROD_VARS.DISCORD_CREW_ROLE_IDS);

  for (const [slug, roleId] of Object.entries(crews)) {
    for (const mode of ["give", "remove"] as const) {
      const f = fixture();

      try {
        const server = await runPure(liveServer(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));

        if (!server.roles.some(role => role.id === roleId)) f.state("admin_roles", [...server.roles, { id: roleId, name: slug === "onyx" ? "Onyx" : "Amber", managed: false, position: 1, permissions: "0" }]);
        const tool = await memberRoles(f);
        const result = JSON.parse(await runPure(tool.run(JSON.stringify({ memberId: MEMBER, roleId, mode }), { id: `crew-${slug}-${mode}` })));
        assert.equal(result.ok, false, `${slug} ${mode}`);
        assert.match(result.error, /set_member_crew/u);
        assert.equal(f.database.prepare("SELECT count(*) AS n FROM discord_admin_effects").get()?.n, 0);
        assert.equal(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method IN ('PUT', 'DELETE') AND path LIKE '%/roles/%'").get()?.n, 0, "no Discord role was changed");
      } finally { f.close(); }
    }
  }
});
