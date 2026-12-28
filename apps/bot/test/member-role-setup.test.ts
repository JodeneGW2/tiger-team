import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { setupMemberRoles, type SetupOptions } from "../scripts/member-roles.ts";
import { MEMBER_ROLE_NAMES, RAID_ROLES } from "../src/member-roles.ts";

const decodeRoleBody = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, permissions: Schema.optional(Schema.String), image: Schema.optional(Schema.String) }));

const decodeIconPatch = Schema.decodeUnknownSync(Schema.Struct({ icon: Schema.String.check(Schema.isPattern(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u)) }), strictFields);

const GUILD = "700000000000000001";

const APP = "700000000000000002";

interface Role {
  readonly id: string;
  readonly name: string;
  readonly position: number;
  readonly permissions: string;
  readonly managed: boolean;
  readonly icon?: string | null;
}

function discord(permissions = String((1n << 28n) | (1n << 30n) | (1n << 43n))) {
  const roles: Role[] = [{ id: GUILD, name: "@everyone", position: 0, permissions: "0", managed: false },
    { id: "800000000000000001", name: "Bot", position: 100, permissions, managed: true }];

  const emoji: { readonly id: string; readonly name: string; readonly animated: boolean; readonly available: boolean }[] = [];
  const writes: string[] = [];
  const features: string[] = [];
  const iconWrites: string[] = [];

  const transport: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;

    if (init?.method === "DELETE") {
      const index = emoji.findIndex(entry => path === `/api/v10/guilds/${GUILD}/emojis/${entry.id}`);

      assert.ok(index >= 0, "the delete targets an existing emoji");
      emoji.splice(index, 1);
      writes.push(path);

      return new Response(null, { status: 204 });
    }

    if (init?.method === "PATCH") {
      const body = decodeIconPatch(JSON.parse(String(init.body)));
      assert.ok(body.icon.length > "data:image/png;base64,".length);
      const index = roles.findIndex(role => path === `/api/v10/guilds/${GUILD}/roles/${role.id}`);
      const role = roles[index];

      assert.ok(role, "the icon edit targets an existing role");
      const updated = { ...role, icon: `icon-hash-${iconWrites.length}` };
      roles[index] = updated;
      iconWrites.push(path);
      writes.push(path);

      return Response.json(updated);
    }

    if (init?.method === "POST") {
      const body = decodeRoleBody(JSON.parse(String(init.body)));
      writes.push(path);
      const id = String(840000000000000000n + BigInt(writes.length));

      if (path.endsWith("/roles")) {
        const created = { id, name: body.name, permissions: body.permissions ?? "0", position: 1, managed: false };
        roles.push(created);

        return Response.json(created);
      }

      const created = { id, name: body.name, animated: false, available: true };
      emoji.push(created);

      return Response.json(created);
    }

    if (path.endsWith("/users/@me")) return Response.json({ id: APP });

    if (path.endsWith(`/members/${APP}`)) return Response.json({ roles: ["800000000000000001"] });

    if (path.endsWith("/roles")) return Response.json(roles);

    if (path.endsWith("/emojis")) return Response.json(emoji);

    return Response.json({ premium_tier: 2, features });
  };

  return { roles, emoji, writes, features, iconWrites, transport };
}

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function directory(t: TestContext): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "tiger-member-icons-"));
  t.after(() => rm(folder, { recursive: true, force: true }));

  return folder;
}

function options(iconDirectory: string, mode: "check" | "apply" = "check"): SetupOptions {
  return { guildId: GUILD, applicationId: APP, iconDirectory, mode };
}

test("setup checks without writes and applies roles and supplied emoji once", async t => {
  const folder = await directory(t);
  const fake = discord();

  await writeFile(join(folder, "warrior.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZQAAAABJRU5ErkJggg==", "base64"));
  const plan = await setupMemberRoles(options(folder), fake.transport);
  assert.equal(plan.changes.length, 14);
  assert.equal(plan.missingIcons.length, 12);
  assert.deepEqual(fake.writes, []);
  const applied = await setupMemberRoles(options(folder, "apply"), fake.transport);
  assert.equal(Object.keys(applied.classes).length, 9);
  assert.equal(Object.keys(applied.raids).length, 4);
  assert.equal(Object.keys(applied.emoji).length, 1);
  assert.equal(fake.writes.length, 14);
  const repeated = await setupMemberRoles(options(folder, "apply"), fake.transport);
  assert.deepEqual(repeated.changes, []);
  assert.equal(fake.writes.length, 14);
});

test("setup adds only class role icons when available and uploads them again only with force", async t => {
  const folder = await directory(t);
  const fake = discord();

  for (const code of [...CHARACTER_CLASSES, ...RAID_ROLES]) {
    await writeFile(join(folder, `${code}.png`), PNG);
  }

  const unavailable = await setupMemberRoles(options(folder, "apply"), fake.transport);
  assert.equal(unavailable.canUseRoleIcons, false);
  assert.deepEqual(unavailable.roleIcons, []);
  assert.deepEqual(fake.iconWrites, []);
  const unsupported = await setupMemberRoles({ ...options(folder), iconsForce: true }, fake.transport);
  assert.equal(unsupported.canUseRoleIcons, false);
  const replaced = CHARACTER_CLASSES.flatMap(code => [`Replace emoji: tt_${code}`, `Upload emoji: tt_${code}`]);
  assert.deepEqual(unsupported.changes, replaced);
  const classEmojiIds = fake.emoji.filter(entry => CHARACTER_CLASSES.some(code => entry.name === `tt_${code}`)).map(entry => entry.id);
  await setupMemberRoles({ ...options(folder, "apply"), iconsForce: true }, fake.transport);
  assert.deepEqual(fake.iconWrites, []);
  assert.equal(fake.emoji.length, CHARACTER_CLASSES.length + RAID_ROLES.length, "a forced run replaces class emoji and keeps one per code");
  assert.ok(fake.emoji.every(entry => !classEmojiIds.includes(entry.id)), "each class emoji is new");

  fake.features.push("ROLE_ICONS");
  const writesBefore = fake.writes.length;
  const plan = await setupMemberRoles(options(folder), fake.transport);
  assert.deepEqual(plan.changes, CHARACTER_CLASSES.map(code => `Upload role icon: ${MEMBER_ROLE_NAMES.get(code)}`));
  assert.deepEqual(plan.roleIcons, []);
  assert.equal(fake.writes.length, writesBefore);
  const applied = await setupMemberRoles(options(folder, "apply"), fake.transport);
  assert.deepEqual(applied.roleIcons, CHARACTER_CLASSES);
  assert.deepEqual(fake.iconWrites, CHARACTER_CLASSES.map(code => `/api/v10/guilds/${GUILD}/roles/${applied.classes[code]}`));
  assert.equal(fake.writes.length, writesBefore + 9);
  assert.ok(fake.roles.filter(role => RAID_ROLES.some(code => MEMBER_ROLE_NAMES.get(code) === role.name)).every(role => role.icon === undefined));

  const repeated = await setupMemberRoles(options(folder, "apply"), fake.transport);
  assert.deepEqual(repeated.changes, []);
  assert.deepEqual(repeated.roleIcons, CHARACTER_CLASSES);
  assert.equal(fake.iconWrites.length, 9);
  const forced = await setupMemberRoles({ ...options(folder, "apply"), iconsForce: true }, fake.transport);
  assert.equal(forced.changes.length, 9 + replaced.length);
  assert.deepEqual(forced.roleIcons, CHARACTER_CLASSES);
  assert.equal(fake.iconWrites.length, 18);
});

test("a forced icon run checks the emoji permissions before the first write", async t => {
  const folder = await directory(t);

  for (const code of [...CHARACTER_CLASSES, ...RAID_ROLES]) await writeFile(join(folder, `${code}.png`), PNG);
  const create = (1n << 28n) | (1n << 43n);
  const manage = (1n << 28n) | (1n << 30n);

  const seeded = discord(String(create | manage));
  await setupMemberRoles(options(folder, "apply"), seeded.transport);
  const emoji = seeded.emoji.map(entry => ({ ...entry }));
  const roles = seeded.roles.map(role => ({ ...role }));

  const withoutManage = discord(String(create));
  withoutManage.roles.push(...roles.filter(role => role.id !== GUILD && role.managed === false));
  withoutManage.emoji.push(...emoji);
  await assert.rejects(setupMemberRoles({ ...options(folder, "apply"), iconsForce: true }, withoutManage.transport), /Manage Expressions/u);
  assert.deepEqual(withoutManage.writes, [], "no role was created and no emoji was deleted");

  const withoutCreate = discord(String(manage));
  withoutCreate.roles.push(...roles.filter(role => role.id !== GUILD && role.managed === false));
  withoutCreate.emoji.push(...emoji);
  await assert.rejects(setupMemberRoles({ ...options(folder, "apply"), iconsForce: true }, withoutCreate.transport), /Create Expressions/u);
  assert.deepEqual(withoutCreate.writes, [], "no emoji was deleted without the right to upload its replacement");

  const plain = discord(String(1n << 28n));
  plain.roles.push(...roles.filter(role => role.id !== GUILD && role.managed === false));
  plain.emoji.push(...emoji);
  assert.deepEqual((await setupMemberRoles(options(folder, "apply"), plain.transport)).changes, [], "a run without force needs neither permission");
});

test("setup refuses missing Manage Roles and roles above the bot", async t => {
  const folder = await directory(t);

  const missing = discord("0");
  await assert.rejects(setupMemberRoles(options(folder, "apply"), missing.transport), /Manage Roles/u);
  assert.deepEqual(missing.writes, []);
  const high = discord();
  high.roles.push({ id: "840000000000000002", name: "Warrior", position: 101, permissions: "0", managed: false });
  await assert.rejects(setupMemberRoles(options(folder, "apply"), high.transport), /below the bot/u);
  assert.deepEqual(high.writes, []);
});

test("setup does not upload placeholders, and checks supplied files before any write", async t => {
  const folder = await directory(t);
  const fake = discord();

  await writeFile(join(folder, "warrior.png.placeholder"), "Supply warrior.png.");
  const plan = await setupMemberRoles(options(folder), fake.transport);
  assert.equal(plan.missingIcons.length, 13);
  await writeFile(join(folder, "warrior.png"), "This is not PNG data.");
  await assert.rejects(setupMemberRoles(options(folder, "apply"), fake.transport), /Supply a PNG/u);
  assert.deepEqual(fake.writes, []);
});

test("setup refuses emoji upload without Create Expressions before it creates roles", async t => {
  const folder = await directory(t);
  const fake = discord(String(1n << 28n));

  await writeFile(join(folder, "warrior.png"), PNG);
  await assert.rejects(setupMemberRoles(options(folder, "apply"), fake.transport), /Create Expressions/u);
  assert.deepEqual(fake.writes, []);
});
