import assert from "node:assert/strict";
import test from "node:test";
import { checkDiscordOverwrites, overwritePlanHash, runDiscordOverwrites } from "../scripts/discord-overwrites.ts";
import { PROD_VARS } from "../prod-vars.ts";

const view = 1n << 10n;

const managed = view | (1n << 11n) | (1n << 16n) | (1n << 6n) | (1n << 14n) | (1n << 15n);

const privateThreads = 1n << 36n;

const manageRoles = 1n << 28n;

const manageChannels = 1n << 4n;

const unrelated = 1n << 40n;

const botRoleId = "800000000000000001";

const jockieRoleId = "800000000000000002";

const memberRoleId = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).member;

function fixture() {
  const roles = [
    { id: PROD_VARS.DISCORD_GUILD_ID, name: "@everyone", permissions: String(managed | privateThreads | (1n << 20n) | (1n << 21n)) },
    { id: memberRoleId, name: "Member", permissions: "0" },
    { id: botRoleId, name: "Tiger Team", permissions: String(manageRoles | manageChannels), tags: { bot_id: PROD_VARS.DISCORD_APPLICATION_ID } },
    { id: jockieRoleId, name: "Jockie Music", permissions: "0", tags: { bot_id: "800000000000000003" } },
  ];

  const channels = [
    [PROD_VARS.DISCORD_RAID_CHANNEL_ID, "raid", 0],
    [PROD_VARS.DISCORD_PREP_CHANNEL_ID, "prep", 0],
    ["1549179524544077964", "Raid Voice", 2],
    [PROD_VARS.DISCORD_PATCHBOT_CHANNEL_ID, "patchbot", 0],
    ["1549180102372237342", "Officer Voice", 2],
    [PROD_VARS.DISCORD_APPLY_CHANNEL_ID, "welcome", 0],
  ].map(([id, name, type]) => ({
    id, name, type, parent_id: null, guild_id: PROD_VARS.DISCORD_GUILD_ID,
    permission_overwrites: [
      { id: memberRoleId, type: 0, allow: String(managed | unrelated), deny: String(managed | (1n << 22n)) },
      { id: jockieRoleId, type: 0, allow: String(view | unrelated), deny: String((1n << 20n) | (1n << 21n)) },
      { id: PROD_VARS.DISCORD_GUILD_ID, type: 0, allow: String(managed | privateThreads), deny: "0" },
      { id: botRoleId, type: 0, allow: String(view | (1n << 11n)), deny: String(privateThreads) },
      { id: "800000000000000004", type: 1, allow: "16", deny: "0" },
    ],
  }));

  const requests: { method: string; path: string; body?: object }[] = [];

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";
    assert.equal(new Headers(init?.headers).has("Authorization"), false, "Agent Vault supplies authentication outside the script");
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    requests.push({ method, path, body });

    if (method === "PUT") {
      const parts = path.split("/");
      const channel = channels.find(item => item.id === parts[2]);
      assert.ok(channel);
      const held = channel.permission_overwrites.find(item => item.id === parts[4] && item.type === 0);
      assert.ok(held);
      assert.deepEqual(Object.keys(body).sort(), ["allow", "deny", "type"]);
      Object.assign(held, body);

      return new Response(null, { status: 204 });
    }

    assert.equal(method, "GET");

    if (path === "/users/@me") return Response.json({ id: PROD_VARS.DISCORD_APPLICATION_ID });

    if (path.endsWith("/roles")) return Response.json(roles);

    if (path.endsWith("/channels")) return Response.json(channels);

    if (path.includes("/members/")) return Response.json({ roles: [botRoleId] });
    const channel = channels.find(item => path === `/channels/${item.id}`);
    assert.ok(channel);

    return Response.json(channel);
  };

  return { roles, channels, requests, transport };
}

test("check computes exact overwrites and uses only GET", async () => {
  const at = fixture();
  const plan = await checkDiscordOverwrites(at.transport);
  assert.equal(plan.length, 7);
  assert.ok(at.requests.every(call => call.method === "GET"));
  assert.deepEqual(plan[0]?.after, { allow: String(unrelated), deny: String(1n << 22n) });
  assert.deepEqual(plan[3]?.after, { allow: String(unrelated), deny: String(view | (1n << 20n) | (1n << 21n)) });
  assert.deepEqual(plan[4]?.after, { allow: String(unrelated | view | (1n << 20n) | (1n << 21n)), deny: "0" });
  assert.deepEqual(plan[5]?.after, { allow: String(managed), deny: String(privateThreads) });
  assert.deepEqual(plan[6]?.after, { allow: String(view | (1n << 11n) | privateThreads), deny: "0" });
  assert.ok(plan.every(row => row.action === "apply" && row.manageRoles && row.manageChannels));
});

test("apply skips a channel that needs work by hand and keeps every other overwrite", async () => {
  const at = fixture();
  const blocked = at.channels[0];
  assert.ok(blocked);
  blocked.permission_overwrites.push({ id: PROD_VARS.DISCORD_APPLICATION_ID, type: 1, allow: "0", deny: String(manageRoles | manageChannels) });
  const plan = await checkDiscordOverwrites(at.transport);
  assert.equal(plan[0]?.action, "by hand");
  const before = structuredClone(at.channels);
  const printed: string[] = [];
  await runDiscordOverwrites("apply", at.transport, line => printed.push(line), overwritePlanHash(plan));
  const writes = at.requests.filter(call => call.method === "PUT");
  assert.equal(writes.length, 6);
  assert.ok(writes.every(call => !call.path.startsWith(`/channels/${blocked.id}/`)));
  assert.deepEqual(blocked, before[0]);

  for (const [index, channel] of at.channels.entries()) {
    for (const held of channel.permission_overwrites) {
      if (plan.some(row => row.action === "apply" && row.channel.id === channel.id && row.role.id === held.id && held.type === 0)) continue;
      assert.deepEqual(held, before[index]?.permission_overwrites.find(item => item.id === held.id && item.type === held.type));
    }
  }

  assert.ok(printed[0]?.includes("Bits before"));
  assert.ok(printed.some(line => line.includes("Bits read back") && line.includes("verified") && line.includes("by hand")));
});

test("an explicit channel Manage Permissions allow works without Manage Channels", async () => {
  const at = fixture();
  const bot = at.roles.find(role => role.id === botRoleId);
  assert.ok(bot);
  bot.permissions = "0";
  const raid = at.channels[0];
  assert.ok(raid);
  raid.permission_overwrites.push({ id: PROD_VARS.DISCORD_APPLICATION_ID, type: 1, allow: String(manageRoles), deny: String(manageChannels) });
  const plan = await checkDiscordOverwrites(at.transport);
  assert.equal(plan[0]?.explicitManagePermissions, true);
  assert.equal(plan[0]?.manageChannels, false);
  assert.equal(plan[0]?.action, "apply");
  assert.equal(plan[1]?.action, "by hand");
});

test("apply refuses a stale or missing reviewed hash before any PUT", async () => {
  const at = fixture();
  const hash = overwritePlanHash(await checkDiscordOverwrites(at.transport));
  const welcome = at.channels.at(-1);
  assert.ok(welcome);
  const held = welcome.permission_overwrites.find(item => item.id === PROD_VARS.DISCORD_GUILD_ID);
  assert.ok(held);
  held.allow = String(unrelated);
  await assert.rejects(runDiscordOverwrites("apply", at.transport, () => {}, hash), /reviewed plan/u);
  await assert.rejects(runDiscordOverwrites("apply", at.transport, () => {}), /reviewed plan/u);
  assert.ok(at.requests.every(call => call.method === "GET"));
});

test("check reports an unavailable channel by hand", async () => {
  const at = fixture();
  at.channels.splice(0, 1);
  const plan = await checkDiscordOverwrites(at.transport);
  assert.equal(plan.length, 7);
  assert.equal(plan[0]?.action, "by hand");
  assert.equal(plan[0]?.before.allow, "unavailable");
  assert.match(plan[0]?.reason ?? "", /unavailable/u);
  assert.ok(at.requests.every(call => call.method === "GET"));
});

test("apply stops before a PUT when channel management is lost during the run", async () => {
  const at = fixture();
  const hash = overwritePlanHash(await checkDiscordOverwrites(at.transport));
  let reads = 0;

  const transport: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/roles") && ++reads === 3) {
      const bot = at.roles.find(role => role.id === botRoleId);
      assert.ok(bot);
      bot.permissions = "0";
    }

    return at.transport(input, init);
  };

  const printed: string[] = [];
  await assert.rejects(runDiscordOverwrites("apply", transport, line => printed.push(line), hash), /management changed/u);
  assert.ok(printed.some(line => line.includes("by hand") && line.includes("no PUT attempted")));
  assert.ok(at.requests.every(call => call.method === "GET"));
});
