import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { setupMemberRoles } from "../scripts/member-roles.ts";
import { RANK_ICONS, setRankIcons } from "../scripts/rank-icons.ts";
import { CLASS_COLORS, setRoleColors, UNCOLORED_RANKS } from "../scripts/role-colors.ts";
import { MEMBER_ROLE_NAMES, RAID_ROLES } from "../src/member-roles.ts";

const GUILD = "700000000000000001";

const APP = "700000000000000002";

const BOT_ROLE = "800000000000000001";

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const PNG_URI = `data:image/png;base64,${PNG.toString("base64")}`;

interface Role {
  readonly id: string;
  readonly name: string;
  readonly position: number;
  readonly managed: boolean;
  readonly permissions: string;
  readonly icon?: string | null;
  readonly color: number;
}

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly type: string | null;
  readonly body: string | null;
}

interface FakeDiscord {
  readonly roles: Role[];
  readonly sent: Sent[];
  readonly features: string[];
  self: string;
  failOn: string | null;
  redirect: boolean;
}

function fakeDiscord(roles: readonly Role[]): FakeDiscord & { readonly transport: typeof fetch } {
  const state: FakeDiscord = { roles: [...roles], sent: [], features: ["ROLE_ICONS"], self: APP, failOn: null, redirect: false };

  const reply = (response: Response): Response => {
    if (state.redirect) Object.defineProperty(response, "redirected", { value: true });

    return response;
  };

  const transport: typeof fetch = async (url, init) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(url)).pathname.replace("/api/v10", "");
    const body = init?.body === null || init?.body === undefined ? null : String(init.body);

    state.sent.push({ method, path, type: new Headers(init?.headers).get("Content-Type"), body });

    if (state.failOn === `${method} ${path}`) return new Response(null, { status: 403 });

    if (path === "/users/@me") return reply(Response.json({ id: state.self }));

    if (path === `/guilds/${GUILD}`) return reply(Response.json({ premium_tier: 2, features: state.features }));

    if (path === `/guilds/${GUILD}/roles`) return reply(Response.json(state.roles));

    if (path === `/guilds/${GUILD}/members/${APP}`) return reply(Response.json({ roles: [BOT_ROLE] }));

    if (path === `/guilds/${GUILD}/emojis`) return reply(Response.json([]));
    const index = state.roles.findIndex(role => path === `/guilds/${GUILD}/roles/${role.id}`);
    const role = state.roles[index];

    assert.ok(method === "PATCH" && role !== undefined, `unexpected request ${method} ${path}`);
    const updated = { ...role, ...JSON.parse(body ?? "{}") };
    state.roles[index] = updated;

    return reply(Response.json(updated));
  };

  return Object.assign(state, { transport });
}

function role(id: number, name: string, position: number, extra: Partial<Role> = {}): Role {
  return { id: String(810000000000000000n + BigInt(id)), name, position, managed: false, permissions: "0", color: 0, ...extra };
}

function reads(...paths: readonly string[]): Sent[] {
  return paths.map(path => ({ method: "GET", path, type: null, body: null }));
}

function patch(target: Role, body: Readonly<Record<string, string | number | undefined>>): Sent {
  return { method: "PATCH", path: `/guilds/${GUILD}/roles/${target.id}`, type: "application/json", body: JSON.stringify(body) };
}

async function withFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "tiger-role-scripts-"));

  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

const IDENTITY = reads("/users/@me");

function rankRoles(): Role[] {
  return [
    role(1, "GM", 20),
    { ...role(2, "Tiger Team", 15, { managed: true }), id: BOT_ROLE },
    role(3, "Officer", 14, { icon: "hash" }),
    role(4, "Raider", 13),
    role(5, "Trial", 12),
    role(6, "Reserve", 11),
    role(7, "Member", 10),
    role(8, "Founding Member", 9),
  ];
}

function byName(roles: readonly Role[], name: string): Role {
  const found = roles.find(entry => entry.name === name);

  assert.ok(found, `role ${name} exists`);

  return found;
}

test("rank icons: check reads only, apply uploads each missing icon, force also replaces present ones", async () => {
  await withFolder(async folder => {
    for (const code of RANK_ICONS.values()) if (code !== "reserve") await writeFile(join(folder, `${code}.png`), PNG);
    const fake = fakeDiscord(rankRoles());
    const options = { guildId: GUILD, applicationId: APP, mode: "check" as const, force: false, iconDirectory: folder };
    const startReads = [...IDENTITY, ...reads(`/guilds/${GUILD}`, `/guilds/${GUILD}/roles`, `/guilds/${GUILD}/members/${APP}`)];

    const plan = await setRankIcons(options, fake.transport);
    assert.deepEqual(plan, {
      changes: ["Upload role icon: Raider", "Upload role icon: Trial", "Upload role icon: Member", "Upload role icon: Founding Member"],
      byHand: ["GM", "Tiger Team"],
      missing: ["reserve.png"],
      withIcon: ["Officer"],
    });
    assert.deepEqual(fake.sent, startReads);

    fake.sent.length = 0;
    const roles = rankRoles();
    const applied = await setRankIcons({ ...options, mode: "apply" }, fake.transport);
    assert.deepEqual(applied, { ...plan, withIcon: ["Officer", "Raider", "Trial", "Member", "Founding Member"] });
    assert.deepEqual(fake.sent, [...startReads, ...["Raider", "Trial", "Member", "Founding Member"].map(name => patch(byName(roles, name), { icon: PNG_URI }))]);

    fake.sent.length = 0;
    const forced = await setRankIcons({ ...options, mode: "apply", force: true }, fake.transport);
    assert.deepEqual(forced.changes, ["Officer", "Raider", "Trial", "Member", "Founding Member"].map(name => `Upload role icon: ${name}`));
    assert.deepEqual(forced.byHand, ["GM", "Tiger Team"]);
    assert.deepEqual(forced.withIcon, ["Officer", "Raider", "Trial", "Member", "Founding Member"]);
    assert.equal(fake.sent.filter(entry => entry.method === "PATCH").length, 5);
  });
});

test("rank icons: refuse another identity, a server without role icons, duplicate roles, bad files and failed requests", async () => {
  await withFolder(async folder => {
    for (const code of RANK_ICONS.values()) await writeFile(join(folder, `${code}.png`), PNG);
    const options = { guildId: GUILD, applicationId: APP, mode: "apply" as const, force: false, iconDirectory: folder };

    const stranger = fakeDiscord(rankRoles());
    stranger.self = "700000000000000999";
    await assert.rejects(setRankIcons(options, stranger.transport), { message: "Use the Tiger Team bot's Agent Vault service." });
    assert.deepEqual(stranger.sent, IDENTITY);

    const badId = fakeDiscord(rankRoles());
    await assert.rejects(setRankIcons({ ...options, guildId: "guild" }, badId.transport));
    await assert.rejects(setRankIcons({ ...options, applicationId: "app" }, badId.transport));
    assert.deepEqual(badId.sent, []);

    const plain = fakeDiscord(rankRoles());
    plain.features.length = 0;
    await assert.rejects(setRankIcons(options, plain.transport), { message: "The server has no role icons; it needs boost level 2." });

    const twice = fakeDiscord([...rankRoles(), role(9, "Raider", 1)]);
    await assert.rejects(setRankIcons(options, twice.transport), { message: "Expected one role named Raider, found 2." });

    const failed = fakeDiscord(rankRoles());
    failed.failOn = `GET /guilds/${GUILD}/roles`;
    await assert.rejects(setRankIcons(options, failed.transport), { message: "Discord GET failed with HTTP 403." });

    const moved = fakeDiscord(rankRoles());
    moved.redirect = true;
    await assert.rejects(setRankIcons(options, moved.transport), { message: "Discord GET failed with HTTP 200." });

    const denied = fakeDiscord(rankRoles());
    denied.failOn = `PATCH /guilds/${GUILD}/roles/${byName(rankRoles(), "Raider").id}`;
    await assert.rejects(setRankIcons(options, denied.transport), { message: "Discord PATCH failed with HTTP 403." });

    await writeFile(join(folder, "officer.png"), "This is not PNG data.");
    const text = fakeDiscord(rankRoles());
    await assert.rejects(setRankIcons(options, text.transport), { message: "Supply a PNG of at most 256 KiB: officer.png" });

    await writeFile(join(folder, "officer.png"), Buffer.concat([PNG, Buffer.alloc(256 * 1024)]));
    const large = fakeDiscord(rankRoles());
    await assert.rejects(setRankIcons(options, large.transport), { message: "Supply a PNG of at most 256 KiB: officer.png" });
    assert.ok(large.sent.every(entry => entry.method === "GET"), "a bad file stops the run before the next write");
  });
});

function colorRoles(): Role[] {
  const classes = [...CLASS_COLORS.keys()].map((name, index) => role(20 + index, name, 2 + index));
  const ranks = UNCOLORED_RANKS.map((name, index) => role(40 + index, name, 30 + index));
  const roles = [...ranks, ...classes, { ...role(60, "Tiger Team", 40, { managed: true }), id: BOT_ROLE }];

  const set = (name: string, extra: Partial<Role>) => {
    const index = roles.findIndex(entry => entry.name === name);
    const current = roles[index];

    assert.ok(current);
    roles[index] = { ...current, ...extra };
  };

  set("Warrior", { color: 0xc79c6e });
  set("Mage", { managed: true });
  set("Druid", { position: 50 });
  set("Officer", { color: 0x123456 });
  set("GM", { position: 60, color: 0xabcdef });

  return roles;
}

test("role colors: check reads only and apply sends one color edit per changed role", async () => {
  const fake = fakeDiscord(colorRoles());
  const options = { guildId: GUILD, applicationId: APP, mode: "check" as const };
  const startReads = [...IDENTITY, ...reads(`/guilds/${GUILD}/roles`, `/guilds/${GUILD}/members/${APP}`)];
  const colored = ["Paladin", "Hunter", "Rogue", "Priest", "Shaman", "Warlock"];

  const plan = await setRoleColors(options, fake.transport);
  assert.deepEqual(plan, {
    changes: [...colored.map(name => `Color ${name}: #${(CLASS_COLORS.get(name) ?? 0).toString(16).padStart(6, "0")}`), "Clear color: Officer"],
    byHand: ["Mage", "Druid", "GM"],
    unchanged: ["Warrior", "Raider", "Trial", "Reserve", "Member", "Founding Member"],
  });
  assert.deepEqual(plan.changes[3], "Color Priest: #ffffff");
  assert.deepEqual(fake.sent, startReads);

  fake.sent.length = 0;
  const roles = colorRoles();
  const applied = await setRoleColors({ ...options, mode: "apply" }, fake.transport);
  assert.deepEqual(applied, plan);
  assert.deepEqual(fake.sent, [...startReads, ...colored.map(name => patch(byName(roles, name), { color: CLASS_COLORS.get(name) })), patch(byName(roles, "Officer"), { color: 0 })]);

  fake.sent.length = 0;
  const repeated = await setRoleColors({ ...options, mode: "apply" }, fake.transport);
  assert.deepEqual(repeated.changes, []);
  assert.deepEqual(repeated.byHand, ["Mage", "Druid", "GM"]);
  assert.deepEqual(fake.sent, startReads);
});

test("role colors: refuse another identity, missing roles and failed edits", async () => {
  const options = { guildId: GUILD, applicationId: APP, mode: "apply" as const };

  const stranger = fakeDiscord(colorRoles());
  stranger.self = "700000000000000999";
  await assert.rejects(setRoleColors(options, stranger.transport), { message: "Use the Tiger Team bot's Agent Vault service." });
  assert.deepEqual(stranger.sent, IDENTITY);

  const missing = fakeDiscord(colorRoles().filter(entry => entry.name !== "Rogue"));
  await assert.rejects(setRoleColors(options, missing.transport), { message: "Expected one role named Rogue, found 0." });

  const denied = fakeDiscord(colorRoles());
  denied.failOn = `PATCH /guilds/${GUILD}/roles/${byName(colorRoles(), "Paladin").id}`;
  await assert.rejects(setRoleColors(options, denied.transport), { message: "Discord PATCH failed with HTTP 403." });
});

test("member roles: requests keep their order, methods, headers and bodies", async () => {
  await withFolder(async folder => {
    await writeFile(join(folder, "warrior.png"), PNG);
    const bot = { ...role(0, "Bot", 100, { managed: true, permissions: String((1n << 28n) | (1n << 30n) | (1n << 43n)) }), id: BOT_ROLE };
    const fake = fakeDiscord([{ ...role(0, "@everyone", 0), id: GUILD }, bot]);
    const created: Role[] = [];
    const base = fake.transport;

    const transport: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname.replace("/api/v10", "");

      if (init?.method !== "POST") return base(url, init);
      fake.sent.push({ method: "POST", path, type: new Headers(init.headers).get("Content-Type"), body: String(init.body) });
      const body: { readonly name: string } = JSON.parse(String(init.body));
      const made = role(70 + created.length, body.name, 1);

      if (path.endsWith("/roles")) {
        created.push(made);
        fake.roles.push(made);
      }

      return Response.json(made);
    };

    const options = { guildId: GUILD, applicationId: APP, iconDirectory: folder, mode: "apply" as const };
    await setupMemberRoles(options, transport);

    const json = (method: string, path: string, body: Readonly<Record<string, string | boolean>>): Sent => ({ method, path, type: "application/json", body: JSON.stringify(body) });

    const writes = [...CHARACTER_CLASSES, ...RAID_ROLES].flatMap(code => {
      const name = MEMBER_ROLE_NAMES.get(code) ?? "";
      const made = created.find(entry => entry.name === name);

      assert.ok(made, `role ${name} was created`);
      const createRole = json("POST", `/guilds/${GUILD}/roles`, { name, permissions: "0", mentionable: false, hoist: false });

      return code === "warrior"
        ? [createRole, json("PATCH", `/guilds/${GUILD}/roles/${made.id}`, { icon: PNG_URI }), json("POST", `/guilds/${GUILD}/emojis`, { name: "tt_warrior", image: PNG_URI })]
        : [createRole];
    });

    assert.deepEqual(fake.sent, [...IDENTITY, ...reads(`/guilds/${GUILD}/roles`, `/guilds/${GUILD}/members/${APP}`, `/guilds/${GUILD}/emojis`, `/guilds/${GUILD}`), ...writes]);

    const stranger = fakeDiscord([]);
    stranger.self = "700000000000000999";
    await assert.rejects(setupMemberRoles(options, stranger.transport), { message: "Use the Tiger Team bot's Agent Vault service." });
    assert.deepEqual(stranger.sent, IDENTITY);

    const failed = fakeDiscord([]);
    failed.failOn = `GET /guilds/${GUILD}/roles`;
    await assert.rejects(setupMemberRoles(options, failed.transport), { message: "Discord GET failed with HTTP 403." });
  });
});
