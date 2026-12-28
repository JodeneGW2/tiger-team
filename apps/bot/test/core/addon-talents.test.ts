import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { applyMemberCrafts } from "../../src/domain/addon-crafts.ts";
import { TalentStore } from "../../src/stores/talent-store.ts";
import { parseScanBody } from "../../src/stores/addon-wire.ts";
import { run } from "../run-effect.ts";
import { MemberKeyStore } from "../../src/stores/member-key-store.ts";
import { type CharacterTalents, groupSpec, publicTalents, talentLine, talentView } from "../../src/stores/talent-store.ts";
import { classSpecs, CHARACTER_CLASSES, treeSpec } from "@tiger/core/character-classes";
import { interceptDatabase, memberCraftOperation, openFixture, UPLOAD, type DatabaseHooks } from "./addon-fixture.ts";
import * as Match from "effect/Match";

const NOW = Date.parse(UPLOAD) / 1000;

const HOLY = [{ name: "Holy", points: 31 }, { name: "Protection", points: 0 }, { name: "Retribution", points: 20 }];

const RET = [{ name: "Holy", points: 0 }, { name: "Protection", points: 11 }, { name: "Retribution", points: 40 }];

interface Scan {
  readonly class: string;
  readonly scanned_at: number;
  readonly active_group: number;
  readonly groups: { group: number; trees: { name: string; points: number }[] }[];
}

function observation(character: string, fields: Partial<Scan> = {}) {
  return { character, class: "paladin", scanned_at: NOW, active_group: 1, groups: [{ group: 1, trees: HOLY }, { group: 2, trees: RET }], ...fields };
}

const talents: CharacterTalents = { className: "paladin", scannedAt: NOW, activeGroup: 1, groups: [{ group: 1, trees: HOLY }, { group: 2, trees: RET }] };

test("every spec of every class has a tree name, and the table gives each tree one spec", () => {
  for (const className of CHARACTER_CLASSES) {
    for (const spec of classSpecs(className)) assert.equal(treeSpec(className, spec), spec, `${className} ${spec}`);
  }

  assert.equal(treeSpec("druid", "Feral Combat"), "feral");
  assert.equal(treeSpec("priest", "Shadow Magic"), "shadow");
  assert.equal(treeSpec("mage", "Heilig"), undefined, "a localized name has no entry");
  assert.equal(treeSpec("warrior", "Holy"), undefined, "a tree of another class has no entry");
});

test("a group's spec is its tree with the most points, and a tie or no points gives no spec", () => {
  assert.equal(groupSpec("paladin", HOLY), "holy");
  assert.equal(groupSpec("paladin", RET), "retribution");
  assert.equal(groupSpec("druid", [{ name: "Balance", points: 3 }, { name: "Feral Combat", points: 30 }, { name: "Restoration", points: 18 }]), "feral");
  assert.equal(groupSpec("paladin", [{ name: "Holy", points: 20 }, { name: "Protection", points: 20 }, { name: "Retribution", points: 11 }]), null);
  assert.equal(groupSpec("paladin", [{ name: "Holy", points: 0 }, { name: "Protection", points: 0 }]), null);
  assert.equal(groupSpec("mage", [{ name: "Heilig", points: 9 }, { name: "Fire", points: 2 }]), "heilig", "an unknown name keeps the name that the game gave");
});

test("the body check takes 1 to 10 observations and nothing else", () => {
  assert.equal(parseScanBody({ observations: [observation("Alder")] })?.length, 1);
  assert.equal(parseScanBody({ observations: [] }), null);
  assert.equal(parseScanBody({ observations: Array.from({ length: 11 }, () => observation("Alder")) }), null);
  assert.equal(parseScanBody({ observations: [observation("Alder")], extra: 1 }), null);
  assert.equal(parseScanBody([observation("Alder")]), null);
});

test("the text names the active group first, marks it, and says when it differs from the /me spec", () => {
  assert.equal(talentView({ className: "paladin", spec: "holy" }, talents).text, "Holy 31/0/20 (active) · Retribution 0/11/40");
  assert.equal(talentLine({ className: "paladin", spec: "holy" }, talents), "Addon specs: Holy 31/0/20 (active) · Retribution 0/11/40");
  const swapped = { ...talents, activeGroup: 2 };

  assert.equal(talentView({ className: "paladin", spec: "holy" }, swapped).text, "Retribution 0/11/40 (active) · Holy 31/0/20");
  assert.equal(talentView({ className: "paladin", spec: "holy" }, swapped).specDiffers, true);
  assert.equal(talentLine({ className: "paladin", spec: "holy" }, swapped), "Addon specs: Retribution 0/11/40 (active) · Holy 31/0/20 Differs from your /me spec (Holy): the active spec is Retribution. Loot still uses your /me spec.");
  assert.equal(talentView({ className: "paladin", spec: "" }, swapped).specDiffers, false, "no /me spec, nothing to differ from");
  assert.equal(talentView({ className: "Paladin", spec: "Retribution" }, swapped).specDiffers, false, "case does not matter");
  assert.match(talentLine({ className: "mage", spec: "frost" }, talents) ?? "", /The addon saw a Paladin, not a Mage\./u);
  assert.equal(talentLine({ className: "paladin", spec: "holy" }, undefined), null);
  const points = { ...talents, groups: [{ group: 1, trees: [{ name: "Holy", points: 20 }, { name: "Protection", points: 20 }, { name: "Retribution", points: 11 }] }] };

  assert.equal(talentView({ className: "paladin", spec: "holy" }, points).text, "20/20/11 (active)");
  assert.equal(talentView({ className: "paladin", spec: "holy" }, points).specDiffers, false, "no spec leads, so no mismatch is claimed");
});

test("the public shape has the spec, the points and the active flag, and no names or ids", () => {
  assert.deepEqual(publicTalents(talents), [{ spec: "holy", points: [31, 0, 20], active: true }, { spec: "retribution", points: [0, 11, 40], active: false }]);
});

test("the data layer keeps the newest scan, owns the character, and never writes the /me spec", async t => {
  const { f, key, talents: data } = await openMemberFixture();

  t.after(() => f.database.close());
  const snapshot = () => f.database.prepare("SELECT id, member_id, first_name, last_name, class, spec, role, is_main FROM characters ORDER BY id").all().map(row => ({ ...row }));
  const before = snapshot();
  const keep = (character: string, fields: Partial<Scan> = {}, at = NOW) => data.applyMember(key, [observation(character, fields)], at, UPLOAD);
  const stored = () => f.database.prepare("SELECT character_id, class, scanned_at, active_group FROM character_talents ORDER BY character_id").all().map(row => ({ ...row }));

  assert.deepEqual(await keep("Alder Stone"), [{ index: 0, status: "applied" }]);
  assert.deepEqual(await keep("Alder Stone"), [{ index: 0, status: "duplicate" }]);
  assert.deepEqual(await keep("Alder", { scanned_at: NOW - 10, active_group: 2 }), [{ index: 0, status: "superseded" }], "an older scan never replaces the newer one");
  assert.deepEqual(await keep("Alder", { active_group: 2 }), [{ index: 0, status: "superseded" }], "the same time with other content keeps the first");
  assert.deepEqual(stored(), [{ character_id: 1, class: "paladin", scanned_at: NOW, active_group: 1 }]);
  assert.deepEqual(await keep("Alder", { scanned_at: NOW + 60, active_group: 2 }), [{ index: 0, status: "applied" }]);
  assert.deepEqual(await keep("Alder", { scanned_at: NOW + 120 }), [{ index: 0, status: "applied" }], "the same content at a newer time moves the time");
  assert.deepEqual(stored(), [{ character_id: 1, class: "paladin", scanned_at: NOW + 120, active_group: 1 }]);
  assert.deepEqual(await keep("Ash Grove", { class: "priest", groups: [{ group: 1, trees: [{ name: "Discipline", points: 0 }, { name: "Holy", points: 41 }, { name: "Shadow", points: 10 }] }] }), [{ index: 0, status: "applied" }], "an alt is kept too");
  assert.equal(stored().length, 2);

  const refused = await data.applyMember(key, [
    observation("Birch Vale"), observation("Nobody Here"), observation("Alder", { class: "deathknight" }), observation("Alder", { scanned_at: NOW + 301 }),
    observation("Alder", { active_group: 3 }), observation("Alder", { groups: [{ group: 2, trees: HOLY }] }), observation("Alder", { groups: [{ group: 1, trees: [{ name: "Holy", points: 71 }] }] }),
    observation("Alder", { groups: [{ group: 1, trees: [{ name: "Holy", points: 1 }, { name: "Holy", points: 2 }] }] }), "not an object",
  ], NOW, UPLOAD);

  assert.ok(refused);
  assert.deepEqual(refused.map(result => result.status === "rejected" ? result.reason : result.status), [
    "not_owned", "unregistered", "invalid_content", "future_scan", "invalid_content", "invalid_content", "invalid_content", "invalid_content", "invalid_content",
  ]);
  assert.equal(stored().length, 2, "a refusal keeps nothing");

  f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 9").run(UPLOAD);
  assert.deepEqual(await keep("Ash Grove", { scanned_at: NOW + 500 }, NOW + 600), [{ index: 0, status: "rejected", reason: "unregistered" }], "an archived character is not active");
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(UPLOAD);
  assert.equal(await keep("Alder", { scanned_at: NOW + 500 }, NOW + 600), null, "a member who left loses update-key access");
  assert.deepEqual(stored(), [{ character_id: 1, class: "paladin", scanned_at: NOW + 120, active_group: 1 }, { character_id: 9, class: "priest", scanned_at: NOW, active_group: 1 }]);

  assert.deepEqual(snapshot(), before, "no spec, role, class or main changed");
  const read = await data.forCharacters([1, 9, 2]);

  assert.deepEqual([...read.keys()], [1, 9]);
  assert.equal(read.get(1)?.activeGroup, 1);
  assert.equal(read.get(1)?.groups[1]?.trees[2]?.points, 40);
  f.database.prepare(`UPDATE character_talents SET groups = '[{"group":7}]' WHERE character_id = 9`).run();
  assert.deepEqual([...(await data.forCharacters([1, 9])).keys()], [1], "a row that cannot be read is left out");
});

test("reading the talents of 150 characters binds one value, so D1's limit of 100 bound values never applies", async t => {
  const { f, key, talents: data } = await openMemberFixture({
    beforeBind(values) {
      if (values.length > 100) throw new Error("too many SQL variables");
    },
  });

  t.after(() => f.database.close());
  assert.deepEqual(await data.applyMember(key, [observation("Alder Stone")], NOW, UPLOAD), [{ index: 0, status: "applied" }]);
  const ids = Array.from({ length: 150 }, (_, index) => index + 1);

  assert.deepEqual([...(await data.forCharacters(ids)).keys()], [1]);
});

test("a scan that another request wrote between the read and the write, with the same time and content, is a duplicate", async t => {
  let race: (() => void) | null = null;

  const { f, key, talents: data } = await openMemberFixture({
    onPrepare(query) {
      if (query.startsWith("INSERT INTO character_talents")) {
        const run = race;

        race = null;
        run?.();
      }
    },
  });

  t.after(() => f.database.close());
  const groups = JSON.stringify([{ group: 1, trees: HOLY }, { group: 2, trees: RET }]);

  race = () => f.database.prepare("INSERT INTO character_talents (character_id, class, scanned_at, active_group, groups, received_at) VALUES (1, 'paladin', ?, 1, ?, ?)").run(NOW, groups, UPLOAD);
  assert.deepEqual(await data.applyMember(key, [observation("Alder Stone")], NOW, UPLOAD), [{ index: 0, status: "duplicate" }]);
});

async function extraKey(f: Awaited<ReturnType<typeof openFixture>>, device: string) {
  const install = await f.memberInstall("m1", device);
  const key = await f.authenticateUpdateKey(install.update_key, UPLOAD);
  assert.ok(key);

  return key;
}

async function openMemberFixture(hooks: DatabaseHooks = {}) {
  const f = await openFixture({ db: d1 => interceptDatabase(d1, hooks) });
  const firstInstall = await f.memberInstall("m1", "First PC");
  const secondInstall = await f.memberInstall("m1", "Second PC");
  const key = await f.authenticateUpdateKey(firstInstall.update_key, UPLOAD);
  const otherKey = await f.authenticateUpdateKey(secondInstall.update_key, UPLOAD);

  assert.ok(key);
  assert.ok(otherKey);

  const revoke = () => {
    f.database.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").run(key.keyHash);
  };

  return {
    f,
    key,
    otherKey,
    revoke,
    talents: {
      applyMember: (...args: Parameters<typeof TalentStore.Service.applyMember>) => run(f.d1, Effect.flatMap(TalentStore, store => store.applyMember(...args))),
      forCharacters: (...args: Parameters<typeof TalentStore.Service.forCharacters>) => run(f.d1, Effect.flatMap(TalentStore, store => store.forCharacters(...args))),
    },
    crafts: { applyMemberCrafts: (...args: Parameters<typeof applyMemberCrafts>) => run(f.d1, applyMemberCrafts(...args)) },
  };
}

test("applyMember keeps ordered results, owns characters, and records roster name evidence when live", async t => {
  const { f, key, talents } = await openMemberFixture();

  t.after(() => f.database.close());

  const reply = await talents.applyMember(key, [
    observation("Alder Stone"),
    observation("Birch Vale"),
    observation("Nobody Here"),
    "not an object",
    observation("Alder Stone", { scanned_at: NOW + 301 }),
    observation("Alder Stone"),
    observation("Alder", { scanned_at: NOW - 10 }),
  ], NOW, UPLOAD);

  assert.deepEqual(reply, [
    { index: 0, status: "applied" },
    { index: 1, status: "rejected", reason: "not_owned" },
    { index: 2, status: "rejected", reason: "unregistered" },
    { index: 3, status: "rejected", reason: "invalid_content" },
    { index: 4, status: "rejected", reason: "future_scan" },
    { index: 5, status: "duplicate" },
    { index: 6, status: "superseded" },
  ]);
  assert.deepEqual(f.rows("SELECT character_id, active_group FROM character_talents ORDER BY character_id"), [{ character_id: 1, active_group: 1 }]);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters WHERE member_id = 'm1' ORDER BY name_key"), [
    { name_key: "alder" },
    { name_key: "alder stone" },
    { name_key: "nobody here" },
  ]);
});

test("applyMember returns null and writes nothing when revoked before running, across every payload shape", async t => {
  const { f, key, otherKey, revoke, talents } = await openMemberFixture();

  t.after(() => f.database.close());
  assert.deepEqual(await talents.applyMember(otherKey, [observation("Alder Stone")], NOW, UPLOAD), [{ index: 0, status: "applied" }]);
  f.database.prepare("DELETE FROM addon_seen_characters").run();
  f.database.prepare("UPDATE characters SET last_name = '' WHERE id = 9").run();
  revoke();

  const payloads: readonly (readonly unknown[])[] = [
    [observation("Ash")],
    [observation("Alder Stone", { scanned_at: NOW + 60, active_group: 2 })],
    [observation("Alder Stone")],
    [observation("Alder Stone", { scanned_at: NOW - 10 })],
    [observation("Ash Grove", { class: "priest" })],
    [observation("Birch Vale")],
    [observation("Alder Stone", { scanned_at: NOW + 600 })],
    ["not an object"],
    [],
  ];

  for (const payload of payloads) {
    assert.equal(await talents.applyMember(key, payload, NOW, UPLOAD), null);
  }

  assert.equal(await talents.applyMember({ memberId: "m2", keyHash: otherKey.keyHash }, [observation("Birch Vale")], NOW, UPLOAD), null, "key must match member");
  assert.deepEqual(f.rows("SELECT character_id, scanned_at, active_group FROM character_talents"), [{ character_id: 1, scanned_at: NOW, active_group: 1 }]);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters"), []);
  assert.deepEqual(f.rows("SELECT last_name FROM characters WHERE id = 9"), [{ last_name: "" }]);

  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(UPLOAD);
  assert.equal(await talents.applyMember(otherKey, [observation("Alder Stone")], NOW, UPLOAD), null, "departed member loses access");
  assert.equal(await talents.applyMember(otherKey, [observation("Unknown Alt")], NOW, UPLOAD), null);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters"), []);
  assert.deepEqual(f.rows("SELECT character_id FROM character_talents"), [{ character_id: 1 }]);

  f.database.prepare("UPDATE members SET left_at = NULL WHERE id = 'm1'").run();
  assert.deepEqual(await talents.applyMember(otherKey, [observation("Alder Stone", { scanned_at: NOW + 60, active_group: 2 })], NOW, UPLOAD), [{ index: 0, status: "applied" }]);
});

test("applyMember guards talent inserts, updates, and concurrent duplicate races at SQL write time", async t => {
  const hooks: DatabaseHooks = {};
  const { f, key, otherKey, revoke, talents } = await openMemberFixture(hooks);

  t.after(() => f.database.close());

  let fired = false;

  hooks.beforeRun = query => {
    if (!fired && query.startsWith("INSERT INTO character_talents")) {
      fired = true;
      revoke();
    }
  };

  assert.equal(await talents.applyMember(key, [observation("Alder Stone"), observation("Unknown Name")], NOW, UPLOAD), null);
  assert.equal(fired, true);
  assert.deepEqual(f.rows("SELECT character_id FROM character_talents"), []);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters"), []);

  assert.deepEqual(await talents.applyMember(otherKey, [observation("Alder Stone")], NOW, UPLOAD), [{ index: 0, status: "applied" }]);
  f.database.prepare("DELETE FROM addon_seen_characters").run();
  const thirdKey = await extraKey(f, "Third PC");
  fired = false;
  hooks.beforeRun = query => {
    if (!fired && query.startsWith("INSERT INTO character_talents")) {
      fired = true;
      f.database.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").run(thirdKey.keyHash);
    }
  };

  assert.equal(await talents.applyMember(thirdKey, [observation("Alder Stone", { scanned_at: NOW + 60, active_group: 2 })], NOW, UPLOAD), null);
  assert.equal(fired, true);
  assert.deepEqual(f.rows("SELECT character_id, scanned_at, active_group FROM character_talents"), [{ character_id: 1, scanned_at: NOW, active_group: 1 }]);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters"), []);

  const groups = JSON.stringify([{ group: 1, trees: HOLY }, { group: 2, trees: RET }]);
  let raced = false;

  hooks.beforeRun = query => {
    if (!raced && query.startsWith("INSERT INTO character_talents")) {
      raced = true;
      f.database.prepare("INSERT INTO character_talents (character_id, class, scanned_at, active_group, groups, received_at) VALUES (9, 'paladin', ?, 1, ?, ?)").run(NOW, groups, UPLOAD);
    }
  };

  assert.deepEqual(await talents.applyMember(otherKey, [observation("Ash Grove")], NOW, UPLOAD), [{ index: 0, status: "duplicate" }]);
  assert.equal(raced, true);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters"), [{ name_key: "ash grove" }]);

  f.database.prepare("DELETE FROM character_talents WHERE character_id = 9").run();
  f.database.prepare("DELETE FROM addon_seen_characters").run();
  raced = false;
  hooks.beforeRun = query => {
    if (!raced && query.startsWith("INSERT INTO character_talents")) {
      raced = true;
      f.database.prepare("INSERT INTO character_talents (character_id, class, scanned_at, active_group, groups, received_at) VALUES (9, 'paladin', ?, 1, ?, ?)").run(NOW, groups, UPLOAD);
      f.database.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").run(otherKey.keyHash);
    }
  };

  assert.equal(await talents.applyMember(otherKey, [observation("Ash Grove")], NOW, UPLOAD), null);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters"), []);
});

for (const second of ["new", "duplicate", "invalid", "unregistered"] as const) {
  test(`applyMember keeps an earlier authorized write and stops with null when revoked mid-batch before ${second}`, async t => {
    const { f, key, otherKey, talents } = await openMemberFixture();

    t.after(() => f.database.close());
    f.database.exec(`CREATE TRIGGER revoke_after_first AFTER INSERT ON character_talents WHEN NEW.character_id = 1
      BEGIN DELETE FROM addon_update_keys WHERE key_hash = '${key.keyHash}'; END;`);

    const followUp = Match.value(second).pipe(
      Match.when("new", () => observation("Ash Grove")),
      Match.when("duplicate", () => observation("Alder Stone")),
      Match.when("invalid", () => "not an object"),
      Match.orElse(() => observation("Unknown Name")),
    );

    assert.equal(await talents.applyMember(key, [observation("Alder Stone"), followUp], NOW, UPLOAD), null);
    assert.deepEqual(f.rows("SELECT character_id FROM character_talents ORDER BY character_id"), [{ character_id: 1 }]);
    assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters"), []);
    assert.deepEqual(await talents.applyMember(otherKey, [observation("Ash Grove")], NOW, UPLOAD), [{ index: 0, status: "applied" }]);
  });
}

test("applyMember guards roster name writes, mid-batch triggers, and renames at SQL write time", async t => {
  const hooks: DatabaseHooks = {};
  const { f, key, otherKey, revoke, talents } = await openMemberFixture(hooks);

  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name, class) VALUES ('m1', 'alder stone', 'alder stone', NULL)").run();
  f.database.prepare("UPDATE characters SET is_main = 0 WHERE member_id = 'm1'").run();
  f.database.prepare("UPDATE characters SET is_main = 1 WHERE id = 9").run();
  f.database.prepare("UPDATE characters SET last_name = '' WHERE id = 9").run();

  let revoked = false;

  hooks.beforeBatch = queries => {
    if (!revoked && queries.some(query => query.includes("INSERT INTO addon_seen_characters"))) {
      revoked = true;
      revoke();
    }
  };

  assert.equal(await talents.applyMember(key, [observation("Alder Stone"), observation("Ash Grove", { class: "priest" })], NOW, UPLOAD), null);
  assert.equal(revoked, true);
  assert.deepEqual(f.rows("SELECT name_key, name, class FROM addon_seen_characters ORDER BY name_key"), [
    { name_key: "alder stone", name: "alder stone", class: null },
  ]);
  assert.deepEqual(f.rows("SELECT last_name FROM characters WHERE id = 9"), [{ last_name: "" }]);

  f.database.prepare("DELETE FROM addon_seen_characters").run();
  hooks.beforeBatch = undefined;
  f.database.exec(`CREATE TRIGGER revoke_after_seen AFTER INSERT ON addon_seen_characters WHEN NEW.name_key = 'alpha one'
    BEGIN DELETE FROM addon_update_keys WHERE key_hash = '${otherKey.keyHash}'; END;`);
  assert.equal(await talents.applyMember(otherKey, [observation("Alpha One"), observation("Ash Grove", { class: "priest" })], NOW, UPLOAD), null);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters"), [{ name_key: "alpha one" }]);
  assert.deepEqual(f.rows("SELECT last_name FROM characters WHERE id = 9"), [{ last_name: "" }]);
  f.database.exec("DROP TRIGGER revoke_after_seen");

  const thirdKey = await extraKey(f, "Third PC");
  f.database.prepare("DELETE FROM addon_seen_characters").run();
  revoked = false;
  hooks.beforeBatch = queries => {
    if (!revoked && queries.some(query => query.includes("UPDATE characters SET first_name"))) {
      revoked = true;
      f.database.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").run(thirdKey.keyHash);
    }
  };

  assert.equal(await talents.applyMember(thirdKey, [observation("Ash Grove", { class: "priest" })], NOW, UPLOAD), null);
  assert.equal(revoked, true);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters"), [{ name_key: "ash grove" }]);
  assert.deepEqual(f.rows("SELECT last_name FROM characters WHERE id = 9"), [{ last_name: "" }]);
  assert.deepEqual(f.rows("SELECT key FROM bot_log_events"), []);

  const fourthKey = await extraKey(f, "Fourth PC");
  hooks.beforeBatch = undefined;
  assert.deepEqual(await talents.applyMember(fourthKey, [observation("Ash Grove", { class: "priest" })], NOW, UPLOAD), [{ index: 0, status: "rejected", reason: "unregistered" }]);
  assert.deepEqual(f.rows("SELECT last_name FROM characters WHERE id = 9"), [{ last_name: "Grove" }]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM bot_log_events"), 1);
});

test("applyMember handles revocation on invalid or whitespace-only batches and distinguishes roster name errors from revocation", async t => {
  const hooks: DatabaseHooks = {};
  const { f, key, otherKey, revoke, talents, crafts } = await openMemberFixture(hooks);

  t.after(() => f.database.close());
  t.mock.method(console, "warn", () => undefined);

  let revoked = false;

  hooks.onPrepare = query => {
    if (!revoked && query.includes("json_group_array")) {
      revoked = true;
      revoke();
    }
  };

  assert.equal(await talents.applyMember(key, ["not an object"], NOW, UPLOAD), null);
  assert.equal(revoked, true);

  const thirdKey = await extraKey(f, "Third PC");
  revoked = false;
  hooks.onPrepare = query => {
    if (!revoked && query.includes("json_group_array")) {
      revoked = true;
      f.database.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").run(thirdKey.keyHash);
    }
  };

  assert.equal(await talents.applyMember(thirdKey, [observation("   ")], NOW, UPLOAD), null);

  hooks.onPrepare = query => {
    if (query.includes("addon_seen_characters")) throw new Error("names are down");
  };

  assert.deepEqual(await talents.applyMember(otherKey, [observation("Alder Stone")], NOW, UPLOAD), [{ index: 0, status: "applied" }]);

  hooks.onPrepare = query => {
    if (query.includes("addon_seen_characters")) {
      f.database.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").run(otherKey.keyHash);
      throw new Error("names are down");
    }
  };

  assert.equal(await talents.applyMember(otherKey, [observation("Ash Grove")], NOW, UPLOAD), null);

  const fourthKey = await extraKey(f, "Fourth PC");
  hooks.onPrepare = undefined;
  revoked = false;
  hooks.beforeBatch = queries => {
    if (!revoked && queries.some(query => query.includes("INSERT INTO addon_seen_characters"))) {
      revoked = true;
      f.database.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").run(fourthKey.keyHash);
    }
  };

  assert.equal(await crafts.applyMemberCrafts(fourthKey, [memberCraftOperation("Unknown Smith", NOW, { op: "rank", profession: "mining", skill: 225, max_skill: 300 })], UPLOAD, NOW), null);
  assert.equal(revoked, true);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters"), []);
});

test("applyMember guards rename cleanup and guild roster flag resolution when revoked and completes them when live", async t => {
  const hooks: DatabaseHooks = {};
  const { f, key, otherKey, revoke, talents } = await openMemberFixture(hooks);

  t.after(() => f.database.close());
  const device = await f.device("officer");
  const names = ["Alder Stone", "Ash Moss", "Birch Vale", "Cedar Moss", "Dusk Fern", "Elm Reed", "Oak Warden", "Stand In"];
  const at = NOW - 60;

  await f.data.storeEvents(device, "install-one-0123456789", [{ seq: 1, kind: "guild_roster", at, guild: "Tiger Team", count: names.length, names }], UPLOAD);
  const stored = await f.d1.prepare("SELECT event_id FROM addon_events WHERE kind = 'guild_roster' AND seq = 1").first<{ readonly event_id: string }>();

  assert.ok(stored);
  assert.equal((await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.applyGuildRoster({ eventId: stored.event_id, memberId: "officer", at, roster: { kind: "guild_roster", guild: "Tiger Team", count: names.length, names }, now: UPLOAD })))).outcome, "applied");
  f.database.prepare("UPDATE characters SET is_main = 0 WHERE member_id = 'm1'").run();
  f.database.prepare("UPDATE characters SET is_main = 1 WHERE id = 9").run();
  f.database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name, class) VALUES ('m1', 'ash grove', 'Ash Grove', 'priest')").run();
  f.database.prepare("INSERT INTO guild_roster_flags (member_id, missing, opened_at, opened_event_id) VALUES ('m1', '[\"Ash Grove\"]', ?, ?)").run(UPLOAD, stored.event_id);

  let revoked = false;

  hooks.beforeBatch = queries => {
    if (!revoked && queries.some(query => query.includes("UPDATE characters SET first_name"))) {
      revoked = true;
      revoke();
    }
  };

  assert.equal(await talents.applyMember(key, [observation("Ash Moss", { class: "priest" })], NOW, UPLOAD), null);
  assert.equal(revoked, true);
  assert.deepEqual(f.rows("SELECT last_name FROM characters WHERE id = 9"), [{ last_name: "Grove" }]);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters ORDER BY name_key"), [{ name_key: "ash grove" }, { name_key: "ash moss" }]);
  assert.deepEqual(f.rows("SELECT resolved_by FROM guild_roster_flags WHERE member_id = 'm1'"), [{ resolved_by: null }]);
  assert.deepEqual(f.rows("SELECT key FROM bot_log_events"), []);

  hooks.beforeBatch = undefined;
  assert.deepEqual(await talents.applyMember(otherKey, [observation("Ash Moss", { class: "priest" })], NOW, UPLOAD), [{ index: 0, status: "rejected", reason: "unregistered" }]);
  assert.deepEqual(f.rows("SELECT last_name FROM characters WHERE id = 9"), [{ last_name: "Moss" }]);
  assert.deepEqual(f.rows("SELECT name_key FROM addon_seen_characters ORDER BY name_key"), [{ name_key: "ash moss" }]);
  assert.deepEqual(f.rows("SELECT resolved_by FROM guild_roster_flags WHERE member_id = 'm1'"), [{ resolved_by: "seen" }]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM bot_log_events"), 1);
});
