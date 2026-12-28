import assert from "node:assert/strict";
import test from "node:test";
import { auditDiscord, type AuditTransport } from "../scripts/discord-audit.ts";
import { channelPermissions } from "../src/discord-permissions.ts";
import { PROD_VARS } from "../prod-vars.ts";
import * as Match from "effect/Match";

const view = 1n << 10n;

const send = 1n << 11n;

const history = 1n << 16n;

const everyone = { id: "guild", permissions: String(view | send | history) };

test("a role allow wins over another role deny, then a member deny wins", () => {
  const channel = { permission_overwrites: [
    { id: "guild", type: 0, allow: "0", deny: String(view) },
    { id: "member", type: 0, allow: "0", deny: String(view) },
    { id: "raider", type: 0, allow: String(view), deny: "0" },
    { id: "person", type: 1, allow: "0", deny: String(send) },
  ] } as const;

  const roles = [everyone, { id: "member", permissions: "0" }, { id: "raider", permissions: "0" }];

  assert.equal(channelPermissions("guild", roles, channel, ["member", "raider"]) & view, view);
  assert.equal(channelPermissions("guild", roles, channel, ["member", "raider"], "person") & send, 0n);
});

test("a hidden channel denies send and history even when their bits are set", () => {
  assert.equal(channelPermissions("guild", [everyone], { permission_overwrites: [{ id: "guild", type: 0, allow: "0", deny: String(view) }] }, []), 0n);
});

test("Administrator bypasses channel and member denies", () => {
  const channel = { permission_overwrites: [{ id: "person", type: 1, allow: "0", deny: String(view | send | history) }] } as const;

  assert.equal(channelPermissions("guild", [everyone, { id: "admin", permissions: "8" }], channel, ["admin"], "person") & (view | send | history), view | send | history);
});

test("read-only parent messages do not block replies in private threads", () => {
  const threads = 1n << 38n;

  const roles = [{ id: "guild", permissions: String(view | send | history | threads | (1n << 14n)) }];

  const permissions = channelPermissions("guild", roles, { permission_overwrites: [{ id: "guild", type: 0, allow: "0", deny: String(send) }] }, []);

  assert.equal(permissions & send, 0n);
  assert.equal(permissions & threads, threads);
  assert.equal(permissions & (1n << 14n), 0n);
});

test("an unsynced child uses its own overwrites", () => {
  const category = { permission_overwrites: [{ id: "guild", type: 0, allow: "0", deny: String(view) }] } as const;

  const child = { permission_overwrites: [{ id: "guild", type: 0, allow: String(view), deny: "0" }] } as const;

  assert.equal(channelPermissions("guild", [everyone], category, []), 0n);
  assert.equal(channelPermissions("guild", [everyone], child, []) & view, view);
});

test("the audit uses only GET with no credential and renders Discord metadata", async () => {
  const guildId = PROD_VARS.DISCORD_GUILD_ID;

  const botId = PROD_VARS.DISCORD_APPLICATION_ID;

  const jockieId = "800000000000000009";

  const roles = ["@everyone", "Trial", "Member", "Raider", "Officer", "Tiger Team", "Server Booster", "Jockie Music"].map((name, position) => ({
    id: position === 0 ? guildId : String(800000000000000100n + BigInt(position)), name, position,
    permissions: String(view | send | history), hoist: false, mentionable: false, color: 0, icon: null,
  }));

  const botRole = roles.find(role => role.name === "Tiger Team");

  const musicRole = roles.find(role => role.name === "Jockie Music");

  assert.ok(botRole);
  assert.ok(musicRole);

  const responses = new Map([
    ["/users/@me", JSON.stringify({ id: botId })],
    [`/guilds/${guildId}/roles`, JSON.stringify(roles.map(role => ({ ...role, tags: { bot_id: Match.value(role.name).pipe(
      Match.when("Tiger Team", () => botId),
      Match.when("Jockie Music", () => jockieId),
      Match.orElse(() => undefined),
    ) } })))],
    [`/guilds/${guildId}/channels`, JSON.stringify([{ id: PROD_VARS.DISCORD_APPLY_CHANNEL_ID, name: "welcome", type: 0, position: 0, parent_id: null, topic: "Current topic | exact", permission_overwrites: [] }])],
    [`/guilds/${guildId}/members/${botId}`, JSON.stringify({ roles: [botRole.id] })],
    [`/guilds/${guildId}/members/${jockieId}`, JSON.stringify({ roles: [musicRole.id] })],
  ]);

  const requests: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    assert.equal(init?.method, "GET");
    assert.equal(init?.body, undefined);
    assert.equal(new Headers(init?.headers).has("Authorization"), false);
    const path = new URL(String(input)).pathname.replace("/api/v10", "");

    assert.ok(responses.has(path));
    requests.push(path);

    return new Response(responses.get(path));
  };

  const report = await auditDiscord(transport);

  assert.match(report, /The configured #review channel/u);
  assert.equal(requests.length, 5);
  assert.match(report, /Current topic &#124; exact/u);
  assert.match(report, /## Drift/u);
  assert.match(report, /#welcome is meant to be read-only/u);
});

test("the Member role may view the optional raids channel and no other raid channel", async () => {
  const guildId = PROD_VARS.DISCORD_GUILD_ID;

  const botId = PROD_VARS.DISCORD_APPLICATION_ID;

  const jockieId = "800000000000000009";

  const roles = ["@everyone", "Trial", "Member", "Raider", "Officer", "Founding Member", "Tiger Team", "Server Booster", "Jockie Music"].map((name, position) => ({
    id: position === 0 ? guildId : String(800000000000000100n + BigInt(position)), name, position,
    permissions: "0", hoist: false, mentionable: false, color: 0, icon: null,
  }));

  const botRole = roles.find(role => role.name === "Tiger Team");

  const musicRole = roles.find(role => role.name === "Jockie Music");

  const memberRole = roles.find(role => role.name === "Member");

  const raidRoleIds = roles.flatMap(role => ["Trial", "Raider", "Officer", "Founding Member"].includes(role.name) ? [role.id] : []);

  assert.ok(botRole);
  assert.ok(musicRole);
  assert.ok(memberRole);

  const channel = (id: string, name: string, ids: readonly string[]) => ({
    id, name, type: 0, position: 0, parent_id: null, topic: null,
    permission_overwrites: ids.map(roleId => ({ id: roleId, type: 0, allow: String(view), deny: "0" })),
  });

  const audit = async (official: readonly string[], optional: readonly string[]) => {
    const responses = new Map([
      ["/users/@me", JSON.stringify({ id: botId })],
      [`/guilds/${guildId}/roles`, JSON.stringify(roles.map(role => ({ ...role, tags: { bot_id: Match.value(role.name).pipe(
        Match.when("Tiger Team", () => botId),
        Match.when("Jockie Music", () => jockieId),
        Match.orElse(() => undefined),
      ) } })))],
      [`/guilds/${guildId}/channels`, JSON.stringify([
        channel(PROD_VARS.DISCORD_RAID_SIGNUPS_CHANNEL_ID, "official-raids", official),
        channel(PROD_VARS.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID, "optional-raids", optional),
      ])],
      [`/guilds/${guildId}/members/${botId}`, JSON.stringify({ roles: [botRole.id] })],
      [`/guilds/${guildId}/members/${jockieId}`, JSON.stringify({ roles: [musicRole.id] })],
    ]);

    const transport: AuditTransport = async input => new Response(responses.get(new URL(String(input)).pathname.replace("/api/v10", "")));

    return (await auditDiscord(transport)).split("\n").filter(line => line.includes("is meant for raid ranks") || line.includes("is hidden from these raid role"));
  };

  assert.deepEqual(await audit(raidRoleIds, [...raidRoleIds, memberRole.id]), []);

  assert.deepEqual(await audit([...raidRoleIds, memberRole.id], [...raidRoleIds, memberRole.id]), [
    "- #official-raids is meant for raid ranks, but these other role profiles can view it: Member.",
  ]);

  assert.deepEqual(await audit(raidRoleIds.slice(0, 3), raidRoleIds), [
    "- #official-raids is hidden from these raid role profiles: Founding Member.",
  ]);
});
