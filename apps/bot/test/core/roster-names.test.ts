import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { MemberKeyStore, type MemberUpdateKey } from "../../src/stores/member-key-store.ts";
import { TalentStore } from "../../src/stores/talent-store.ts";
import { characterAdd, characterRemove } from "../../src/domain/member-commands.ts";
import { planRosterRenames, RosterNameStore, type SeenCharacter } from "../../src/stores/roster-name-store.ts";
import { run as runEffect } from "../run-effect.ts";
import { syncAddonCrafts } from "../../src/domain/addon-sync.ts";
import { memberCraftOperation, NAMES, openFixture, UPLOAD } from "./addon-fixture.ts";

const NOW = Date.parse(UPLOAD) / 1000;

const HOLY = [{ name: "Holy", points: 31 }, { name: "Protection", points: 0 }, { name: "Retribution", points: 20 }];

async function open() {
  const f = await openFixture();

  for (const [member, name] of Object.entries(NAMES)) f.database.prepare("UPDATE members SET display_name = ? WHERE id = ?").run(name, member);
  const keys = new Map<string, MemberUpdateKey>();

  async function keyFor(memberId: string): Promise<MemberUpdateKey> {
    const existing = keys.get(memberId);

    if (existing !== undefined) return existing;
    const key = await f.authenticateUpdateKey((await f.memberInstall(memberId, `${memberId} PC`)).update_key, UPLOAD);

    assert.ok(key);
    keys.set(memberId, key);

    return key;
  }

  const names = {
    async observe(memberId: string, characters: readonly SeenCharacter[], now: string): Promise<void> {
      const key = await keyFor(memberId);
      assert.equal(await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.observeMemberRosterNames(key, characters, now))), true);
    },
  };

  const roster = (member: string) => f.database.prepare("SELECT id, first_name || ' ' || last_name AS name FROM characters WHERE member_id = ? AND archived_at IS NULL ORDER BY id").all(member).map(row => ({ ...row }));
  const rename = (id: number, first: string, last: string) => f.database.prepare("UPDATE characters SET first_name = ?, last_name = ? WHERE id = ?").run(first, last, id);
  const log = () => f.database.prepare("SELECT line FROM bot_log_events ORDER BY key").all().map(row => String(row.line));

  return { f, names, keyFor, roster, rename, log };
}

test("fancy letters or other case take the game's text, with no class and the same row id", async t => {
  const { f, names, roster, rename, log } = await open();

  t.after(() => f.database.close());
  rename(2, "𝔟𝔦𝔯𝔠𝔥", "𝔳𝔞𝔩𝔢");
  rename(3, "cedar", "MOSS");

  await names.observe("m2", [{ name: "Birch Vale" }], UPLOAD);
  await names.observe("m3", [{ name: "Cedar Moss" }], UPLOAD);

  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }]);
  assert.deepEqual(roster("m3"), [{ id: 3, name: "Cedar Moss" }]);
  assert.equal(log().length, 2);
  assert.match(log()[0] ?? "", /is now Birch Vale/u);

  rename(4, "dusk", "FERN");
  await names.observe("m4", [{ name: "dusk fern" }], UPLOAD);
  await names.observe("m4", [{ name: "DUSK FERN" }], UPLOAD);
  assert.deepEqual(roster("m4"), [{ id: 4, name: "dusk FERN" }]);

  await names.observe("m2", [{ name: "Birch Vale" }], "2026-09-18T19:20:00.000Z");
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }]);
  assert.equal(log().length, 2);
});

test("a corrected alt name is saved but not logged", async t => {
  const { f, names, roster, rename, log } = await open();

  t.after(() => f.database.close());
  rename(2, "birch", "VALE");
  f.database.prepare("UPDATE characters SET is_main = 0 WHERE id = 2").run();
  await names.observe("m2", [{ name: "Birch Vale" }], UPLOAD);

  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }]);
  assert.deepEqual(log(), []);
});

test("an unrelated name renames nothing even if only one character matches the class", async t => {
  const { f, names, roster, rename, log } = await open();

  t.after(() => f.database.close());
  rename(1, "Wrong", "Name");

  await names.observe("m1", [{ name: "Ash Grove", className: "priest" }, { name: "Alder Stone", className: "warrior" }], UPLOAD);

  assert.deepEqual(roster("m1"), [{ id: 1, name: "Wrong Name" }, { id: 9, name: "Ash Grove" }]);
  assert.equal(log().length, 0);

  await names.observe("m1", [{ name: "Ash Grove", className: "priest" }, { name: "Alder Stone", className: "warrior" }], "2026-09-18T19:30:00.000Z");
  assert.deepEqual(roster("m1"), [{ id: 1, name: "Wrong Name" }, { id: 9, name: "Ash Grove" }]);
  assert.equal(log().length, 0);
});

test("two possible characters of the class change nothing", async t => {
  const { f, names, roster, rename } = await open();

  t.after(() => f.database.close());
  rename(1, "Wrong", "Name");
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (30, 'm1', 'Other', 'Warrior', 'warrior', 'fury', 'melee', 0)").run();
  const before = roster("m1");

  await names.observe("m1", [{ name: "Alder Stone", className: "warrior" }], UPLOAD);
  assert.deepEqual(roster("m1"), before, "two unreported warriors: no guess");

  f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 30").run(UPLOAD);
  await names.observe("m1", [{ name: "Alder Stone", className: "warrior" }], "2026-09-18T19:20:00.000Z");
  assert.deepEqual(roster("m1"), [{ id: 1, name: "Wrong Name" }, { id: 9, name: "Ash Grove" }]);
});

test("a reported name with no class is not matched by class", async t => {
  const { f, names, roster, rename } = await open();

  t.after(() => f.database.close());
  rename(2, "Wrong", "Name");
  await names.observe("m2", [{ name: "Birch Vale" }], UPLOAD);

  assert.deepEqual(roster("m2"), [{ id: 2, name: "Wrong Name" }]);

  await names.observe("m2", [{ name: "Birch Vale", className: "warrior" }], "2026-09-18T19:20:00.000Z");
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Wrong Name" }]);
});

test("a name that another member's character has is not taken, and a name of two words is needed", async t => {
  const { f, names, roster, rename } = await open();

  t.after(() => f.database.close());
  rename(2, "Wrong", "Name");
  await names.observe("m2", [{ name: "Alder Stone", className: "warrior" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Wrong Name" }], "m1 has Alder Stone");

  await names.observe("m2", [{ name: "Birch", className: "warrior" }], "2026-09-18T19:20:00.000Z");
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Wrong Name" }], "one word is not a first and a last name");
});

test("the plan leaves a name alone when two reported names compete for one character", () => {
  const mine = [{ id: 1, first: "Wrong", last: "Name", className: "mage" }];
  const seen = [{ key: "alpha one", name: "Alpha One", className: "mage" }, { key: "beta two", name: "Beta Two", className: "mage" }];

  assert.deepEqual(planRosterRenames(mine, seen, mine), []);
  assert.deepEqual(planRosterRenames(mine, seen.slice(0, 1), mine), []);
});

test("the talent route keeps the row id, so the same scan applies after the rename", async t => {
  const { f, keyFor, roster, rename } = await open();

  t.after(() => f.database.close());
  const key = await keyFor("m2");
  const scan = { character: "Birch Vale", class: "warrior", scanned_at: NOW, active_group: 1, groups: [{ group: 1, trees: HOLY }] };

  rename(2, "𝔟𝔦𝔯𝔠𝔥", "𝔳𝔞𝔩𝔢");
  f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'm2', 2, 'in', ?)").run(UPLOAD);

  assert.deepEqual(await runEffect(f.d1, Effect.flatMap(TalentStore, store => store.applyMember(key, [scan], NOW, UPLOAD))), [{ index: 0, status: "rejected", reason: "unregistered" }], "the old name does not resolve");
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }], "the scan names the character, so the roster fixes it");
  assert.deepEqual(await runEffect(f.d1, Effect.flatMap(TalentStore, store => store.applyMember(key, [scan], NOW, UPLOAD))), [{ index: 0, status: "applied" }], "the retry resolves");
  assert.equal(f.database.prepare("SELECT character_id FROM signups WHERE member_id = 'm2'").get()?.character_id, 2);
  assert.equal(f.database.prepare("SELECT character_id FROM character_talents").get()?.character_id, 2);
});

test("a new alt cannot rename an existing character even when the alias matches", async t => {
  const { f, names, roster, rename } = await open();

  t.after(() => f.database.close());
  const setDisplay = f.database.prepare("UPDATE members SET display_name = ? WHERE id = ?");

  setDisplay.run("Shox", "m2");
  setDisplay.run("Kefka", "m3");
  rename(2, "Wrong", "Name");
  rename(3, "Wrong", "Name");

  await names.observe("m2", [{ name: "Shox Therapy", className: "warrior" }], UPLOAD);
  await names.observe("m3", [{ name: "New Alt", className: "warrior" }], UPLOAD);

  assert.deepEqual(roster("m2"), [{ id: 2, name: "Wrong Name" }]);
  assert.deepEqual(roster("m3"), [{ id: 3, name: "Wrong Name" }], "the main keeps its name");

  rename(9, "Old", "Alt");
  await names.observe("m1", [{ name: NAMES.m1, className: "warrior" }, { name: "Fresh Alt", className: "priest" }], UPLOAD);
  assert.deepEqual(roster("m1"), [{ id: 1, name: NAMES.m1 }, { id: 9, name: "Old Alt" }]);
});

test("a main whose name already agrees with the display name keeps it when a new alt shares a word", async t => {
  const { f, names, roster, rename } = await open();

  t.after(() => f.database.close());
  f.database.prepare("UPDATE members SET display_name = ? WHERE id = ?").run("Shox-Therapy", "m2");
  rename(2, "Shox", "Therapy");

  await names.observe("m2", [{ name: "Kefka Therapy", className: "warrior" }], UPLOAD);
  await names.observe("m2", [{ name: "Shox Two", className: "warrior" }], "2026-09-18T19:20:00.000Z");
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Shox Therapy" }]);
});

test("an archived character with the same folded name does not hide the report of an active one", async t => {
  const { f, names, roster } = await open();

  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (40, 'm2', 'birch', 'vale', 'warrior', 'arms', 'melee', 0, ?)").run(UPLOAD);
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (41, 'm2', 'Wrong', 'Alt', 'warrior', 'arms', 'melee', 0)").run();

  await names.observe("m2", [{ name: "Birch Vale", className: "warrior" }, { name: "Other Alt", className: "warrior" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }, { id: 41, name: "Wrong Alt" }], "a new report cannot replace the alt");
});

test("a member who re-rolls does not get the old name back", async t => {
  const { f, names, roster } = await open();

  t.after(() => f.database.close());
  const actor = { member_id: "m2" };
  const alt = (name: string) => ({ firstName: name.split(" ")[0] ?? "", lastName: name.split(" ")[1] ?? "", className: "warrior", spec: "arms", role: "melee", now: UPLOAD });

  assert.equal((await runEffect(f.d1, characterAdd(actor, alt("Old Name")))).outcome, "added");
  await names.observe("m2", [{ name: "Birch Vale", className: "warrior" }, { name: "Old Name", className: "warrior" }], UPLOAD);
  assert.deepEqual(seenKeys(f, "m2"), ["birch vale", "old name"]);

  assert.equal((await runEffect(f.d1, characterRemove(actor, { firstName: "Old", lastName: "Name", now: UPLOAD }))).outcome, "removed");
  assert.deepEqual(seenKeys(f, "m2"), ["birch vale"], "the report of the old name goes with the character");
  assert.equal((await runEffect(f.d1, characterAdd(actor, alt("New Name")))).outcome, "added");

  await names.observe("m2", [{ name: "Birch Vale", className: "warrior" }], "2026-09-18T19:20:00.000Z");
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }, { id: roster("m2")[1]?.id, name: "New Name" }]);

  f.database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name, class) VALUES ('m2', 'old name', 'Old Name', 'warrior')").run();
  await names.observe("m2", [{ name: "Birch Vale", className: "warrior" }], "2026-09-18T19:30:00.000Z");
  assert.deepEqual(roster("m2").map(row => row.name), ["Birch Vale", "New Name"]);
});

test("a new name does not take a first name that another active character has", async t => {
  const { f, names, roster, rename } = await open();

  t.after(() => f.database.close());
  f.database.prepare("UPDATE members SET display_name = 'Alder Linden' WHERE id = 'm2'").run();
  rename(2, "Wrong", "Name");
  await names.observe("m2", [{ name: "Alder Vale", className: "warrior" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Wrong Name" }], "uploads find Alder by first name, and m1 has it");

  f.database.prepare("DELETE FROM addon_seen_characters").run();
  await names.observe("m2", [{ name: "Linden Vale", className: "warrior" }], "2026-09-18T19:20:00.000Z");
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Wrong Name" }]);
});

test("a failing name check does not change the talent and craft replies", async t => {
  const f = await openFixture({ db: d1 => ({
    prepare(sql) {
      if (sql.includes("addon_seen_characters")) throw new Error("names are down");

      return d1.prepare(sql);
    },
    batch: statements => d1.batch?.(statements) ?? Promise.resolve([]),
  }) });

  t.after(() => f.database.close());
  t.mock.method(console, "warn", () => undefined);
  const scan = { character: NAMES.m1, class: "warrior", scanned_at: NOW, active_group: 1, groups: [{ group: 1, trees: HOLY }] };
  const key = await f.authenticateUpdateKey((await f.memberInstall("m1")).update_key, UPLOAD);

  assert.ok(key);
  assert.deepEqual(await runEffect(f.d1, Effect.flatMap(TalentStore, store => store.applyMember(key, [scan], NOW, UPLOAD))), [{ index: 0, status: "applied" }]);
  assert.deepEqual((await runEffect(f.d1, syncAddonCrafts(undefined, key, { operations: [memberCraftOperation(NAMES.m1, NOW, { op: "rank", profession: "mining", skill: 225, max_skill: 300 })] }, UPLOAD)))?.results, [{ index: 0, status: "applied" }]);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_seen_characters").get()?.n, 0);
});

test("the craft route records the names of the member's scans", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const key = await f.authenticateUpdateKey((await f.memberInstall("m1")).update_key, UPLOAD);

  assert.ok(key);
  await runEffect(f.d1, syncAddonCrafts(undefined, key, { operations: [memberCraftOperation("Unknown Smith", NOW, { op: "rank", profession: "mining", skill: 225, max_skill: 300 })] }, UPLOAD));
  assert.deepEqual(f.database.prepare("SELECT name_key, name, class FROM addon_seen_characters WHERE member_id = 'm1'").all().map(row => ({ ...row })), [{ name_key: "unknown smith", name: "Unknown Smith", class: null }]);
});

const officerDevices = new WeakMap<object, Awaited<ReturnType<Awaited<ReturnType<typeof openFixture>>["device"]>>>();

async function scanOf(f: Awaited<ReturnType<typeof openFixture>>, change: Readonly<Record<string, string | null>> = {}, options: { readonly firstOnly?: boolean; readonly seq: number }) {
  const device = officerDevices.get(f) ?? await f.device("officer");

  const names = f.rows("SELECT first_name, last_name FROM characters WHERE archived_at IS NULL ORDER BY id").flatMap(row => {
    const full = `${String(row["first_name"])} ${String(row["last_name"])}`.trim();
    const changed = full in change ? change[full] : full;

    return changed === null || changed === undefined ? [] : [options.firstOnly === true ? changed.split(" ")[0] ?? changed : changed];
  });

  const at = NOW - 600 + options.seq * 10;

  officerDevices.set(f, device);

  await f.data.storeEvents(device, "install-one-0123456789", [{ seq: options.seq, kind: "guild_roster", at, guild: "Tiger Team", count: names.length, names }], UPLOAD);
  const stored = await f.d1.prepare("SELECT event_id FROM addon_events WHERE kind = 'guild_roster' AND seq = ?").bind(options.seq).first<{ event_id: string }>();

  assert.ok(stored);
  assert.equal((await runEffect(f.d1, Effect.flatMap(MemberKeyStore, store => store.applyGuildRoster({ eventId: stored.event_id, memberId: "officer", at, roster: { kind: "guild_roster", guild: "Tiger Team", count: names.length, names }, now: UPLOAD })))).outcome, "applied");
}

test("a surname that the game changed reaches the roster when the old name left the game, with no class and the same row id", async t => {
  const { f, names, roster, log } = await open();

  t.after(() => f.database.close());

  await names.observe("m2", [{ name: "Birch Moss" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }], "no guess without the game roster");

  await scanOf(f, { "Birch Vale": "Birch Moss" }, { seq: 1 });
  await names.observe("m2", [{ name: "Birch Moss" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Moss" }]);
  assert.equal(log().length, 1);
});

test("a surname is never erased or changed from first-only data, or while the old name is still in the game", async t => {
  const { f, names, roster } = await open();

  t.after(() => f.database.close());
  await scanOf(f, {}, { firstOnly: true, seq: 1 });
  await names.observe("m2", [{ name: "Birch Moss" }, { name: "Birch" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }], "a first-name roster and a first-name report keep the surname");

  await scanOf(f, { "Birch Vale": "Birch Vale" }, { seq: 2 });
  await names.observe("m2", [{ name: "Birch Moss" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }], "the old name is still on the roster");
});

test("a surname change is not taken when another character has the first name, or the member has two characters with it", async t => {
  const { f, names, roster } = await open();

  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (50, 'm2', 'Birch', 'Twin', 'mage', 'fire', 'ranged', 0)").run();
  await scanOf(f, { "Birch Vale": "Birch Moss" }, { seq: 1 });
  await names.observe("m2", [{ name: "Birch Moss" }], UPLOAD);
  assert.deepEqual(roster("m2").map(row => row.name), ["Birch Vale", "Birch Twin"], "two Birch characters: no guess");

  f.database.prepare("DELETE FROM characters WHERE id = 50").run();
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (51, 'm3', 'Birch', 'Elsewhere', 'mage', 'fire', 'ranged', 0)").run();
  await names.observe("m2", [{ name: "Birch Moss" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }], "another member has a Birch");
});

test("a one-word roster name takes the full name when the first name is only theirs and the game gave one full name", async t => {
  const { f, names, roster, rename } = await open();

  t.after(() => f.database.close());
  rename(2, "Birch", "");
  await names.observe("m2", [{ name: "Birch Vale" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }], "the member's addon gave the full name");

  rename(3, "Cedar", "");
  await scanOf(f, { Cedar: "Cedar Moss" }, { seq: 1 });
  await names.observe("m3", [{ name: "Cedar" }], UPLOAD);
  assert.deepEqual(roster("m3"), [{ id: 3, name: "Cedar Moss" }], "a game roster with one Cedar gave it too");

  rename(4, "Dusk", "");
  await scanOf(f, { Dusk: "Dusk Fern", "Elm Reed": "Dusk Ash" }, { seq: 2 });
  await names.observe("m4", [{ name: "Dusk" }], UPLOAD);
  assert.deepEqual(roster("m4"), [{ id: 4, name: "Dusk " }]);
});

test("the next officer scan fixes every member, with the same text rules as the member's own report", async t => {
  const { f, roster, rename, log } = await open();

  t.after(() => f.database.close());
  rename(2, "birch", "vale");
  rename(3, "Cedar", "");
  rename(4, "Dusk", "Fern");
  await scanOf(f, { "birch vale": "Birch Vale", Cedar: "Cedar Moss", "Dusk Fern": "dusk FERN" }, { seq: 1 });
  await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(UPLOAD)));

  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }]);
  assert.deepEqual(roster("m3"), [{ id: 3, name: "Cedar Moss" }]);
  assert.deepEqual(roster("m4"), [{ id: 4, name: "Dusk Fern" }], "odd capitals in the scan set no name");
  assert.equal(log().length, 2);

  await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(UPLOAD)));
  assert.equal(log().length, 2, "a second run changes nothing");
});

test("an old scan decides nothing", async t => {
  const { f, names, roster } = await open();

  t.after(() => f.database.close());
  await scanOf(f, { "Birch Vale": "Birch Moss" }, { seq: 1 });
  await names.observe("m2", [{ name: "Birch Moss" }], "2026-09-19T19:10:00.000Z");
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }], "the scan is a day old");
});

test("the plan takes no name from a scan that lists it twice", () => {
  const mine = [{ id: 1, first: "Birch", last: "Vale", className: "mage" }];
  const seen = [{ key: "birch moss", name: "Birch Moss", className: null }];
  const game = (names: readonly (readonly [string, string | null])[]) => ({ names: new Map(names) });

  assert.equal(planRosterRenames(mine, seen, mine, game([["birch moss", "Birch Moss"]])).length, 1);
  assert.deepEqual(planRosterRenames(mine, seen, mine, game([["birch moss", null]])), []);
  assert.deepEqual(planRosterRenames(mine, seen, mine, game([["birch moss", "Birch Moss"], ["birch", "Birch"]])), [], "a first name alone may be the old character");
});

test("a stored class match cannot replace an alt on the current guild scan", () => {
  const alt = { id: 80, first: "Willow", last: "Brook", className: "mage" };
  const seen = [{ key: "aspen vale", name: "Aspen Vale", className: "mage" }];
  const game = { names: new Map([["willow brook", "Willow Brook"]]) };

  assert.deepEqual(planRosterRenames([alt], seen, [alt], game), []);
});

test("a revoked officer scan cannot supply a new game name during a member upload", async t => {
  const { f, names, roster, rename } = await open();
  t.after(() => f.database.close());
  rename(3, "Cedar", "");
  await scanOf(f, { Cedar: "Cedar Moss" }, { seq: 1 });
  f.database.prepare("UPDATE addon_devices SET revoked_at = ? WHERE member_id = 'officer'").run(UPLOAD);
  await names.observe("m3", [{ name: "Cedar" }], UPLOAD);
  assert.equal(roster("m3")[0]?.name, "Cedar ");
});

test("a class conflict or two spellings cannot move the same character between names", () => {
  const main = { id: 1, first: "Birch", last: "Vale", className: "mage" };
  const game = { names: new Map([["birch moss", "Birch Moss"]]) };
  const report = { key: "birch moss", name: "Birch Moss", className: "warrior" };
  const bare = { ...main, last: "" };

  assert.deepEqual(planRosterRenames([main], [report], [main], game), []);
  assert.deepEqual(planRosterRenames([bare], [report], [bare], game), []);
  const accented = { ...report, name: "Birch Móss", className: "mage" };

  for (const last of ["Moss", "Móss", "", "Vale"]) {
    const current = { ...main, last };
    assert.deepEqual(planRosterRenames([current], [accented], [current], game), []);
  }
});

const seenKeys = (f: Awaited<ReturnType<typeof openFixture>>, member: string) => f.database.prepare("SELECT name_key FROM addon_seen_characters WHERE member_id = ? ORDER BY name_key").all(member).map(row => String(row.name_key));

test("a surname change with both proofs beats the member's own older report, keeps the row id, and retires that report", async t => {
  const { f, names, roster, log } = await open();

  t.after(() => f.database.close());
  await names.observe("m2", [{ name: "Birch Vale", className: "warrior" }], UPLOAD);
  await scanOf(f, { "Birch Vale": "Birch Moss" }, { seq: 1 });
  await names.observe("m2", [{ name: "Birch Moss", className: "warrior" }], UPLOAD);

  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Moss" }]);
  assert.equal(log().length, 1);
  assert.deepEqual(seenKeys(f, "m2"), ["birch moss"], "the old report cannot reverse the name");

  await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(UPLOAD)));
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Moss" }]);
  assert.equal(log().length, 1);
});

test("an older report of the old name does not rename while the game still has the old full name or the bare first name", async t => {
  const { f, names, roster } = await open();

  t.after(() => f.database.close());
  await names.observe("m2", [{ name: "Birch Vale", className: "warrior" }], UPLOAD);
  await scanOf(f, { "Birch Vale": "Birch Moss" }, { seq: 1 });
  await scanOf(f, {}, { seq: 2 });
  await names.observe("m2", [{ name: "Birch Moss", className: "warrior" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }], "the scan still has Birch Vale");

  await scanOf(f, { "Birch Vale": "Birch" }, { seq: 3 });
  await names.observe("m2", [{ name: "Birch Moss", className: "warrior" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }], "a bare Birch may be the old character");
  assert.deepEqual(seenKeys(f, "m2"), ["birch moss", "birch vale"], "nothing was renamed, so nothing is retired");
});

test("the class of the new report must match, and a report of another class never takes the surname", async t => {
  const { f, names, roster } = await open();

  t.after(() => f.database.close());
  await names.observe("m2", [{ name: "Birch Vale", className: "warrior" }], UPLOAD);
  await scanOf(f, { "Birch Vale": "Birch Moss" }, { seq: 1 });
  await names.observe("m2", [{ name: "Birch Moss", className: "mage" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }]);
  assert.deepEqual(seenKeys(f, "m2"), ["birch moss", "birch vale"]);
});

test("a rename that the guard refuses keeps the older report", async t => {
  const { f, names, roster } = await open();

  t.after(() => f.database.close());
  await names.observe("m2", [{ name: "Birch Vale", className: "warrior" }], UPLOAD);
  await scanOf(f, { "Birch Vale": "Birch Moss" }, { seq: 1 });
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (60, 'm3', 'Birch', 'Moss', 'mage', 'fire', 'ranged', 0)").run();
  await names.observe("m2", [{ name: "Birch Moss", className: "warrior" }], UPLOAD);
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }]);
  assert.deepEqual(seenKeys(f, "m2"), ["birch moss", "birch vale"]);
});

test("two active members never take the same name, even when each plan was made before the other rename", async t => {
  const { f, names, roster, rename } = await open();

  t.after(() => f.database.close());
  rename(2, "birch", "moss");
  rename(3, "BIRCH", "MOSS");
  await names.observe("m2", [{ name: "Birch Moss" }], UPLOAD);
  await names.observe("m3", [{ name: "Birch Moss" }], UPLOAD);

  assert.deepEqual(roster("m2"), [{ id: 2, name: "birch moss" }]);
  assert.deepEqual(roster("m3"), [{ id: 3, name: "BIRCH MOSS" }], "the folded name is ambiguous");
});

test("one plan never gives two characters the same first name or the same name", () => {
  const first = { id: 1, first: "Birch", last: "", className: "mage" };
  const second = { id: 2, first: "Ash", last: "", className: "priest" };
  const mine = [first, second];
  const seen = [{ key: "birch vale", name: "Birch Vale", className: "mage" }, { key: "birch moss", name: "Birch Moss", className: "priest" }];

  assert.deepEqual(planRosterRenames(mine, seen, mine), []);
  assert.equal(planRosterRenames(mine, seen.slice(0, 1), mine).length, 1);
  assert.equal(planRosterRenames(mine, [seen[0], { key: "ash vale", name: "Ash Vale", className: "priest" }].flatMap(row => row ? [row] : []), mine).length, 2, "two different first names are fine");
});

test("a scan that arrives while a plan without a scan is applied stops that plan", async t => {
  let fire: (() => Promise<void>) | null = null;
  let armed = false;

  const f = await openFixture({ db: d1 => ({
    prepare(sql) {
      if (sql.includes("UPDATE characters SET first_name")) armed = true;

      return d1.prepare(sql);
    },
    async batch(statements) {
      if (armed && fire !== null) {
        const run = fire;

        fire = null;
        await run();
      }

      return d1.batch?.(statements) ?? [];
    },
  }) });

  t.after(() => f.database.close());
  f.database.prepare("UPDATE members SET display_name = 'Birch Vale' WHERE id = 'm2'").run();
  f.database.prepare("UPDATE characters SET first_name = 'birch', last_name = 'vale' WHERE id = 2").run();
  fire = async () => {
    await scanOf(f, {}, { seq: 1 });
  };

  const key = await f.authenticateUpdateKey((await f.memberInstall("m2")).update_key, UPLOAD);

  assert.ok(key);
  assert.equal(await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.observeMemberRosterNames(key, [{ name: "Birch Vale", className: "warrior" }], UPLOAD))), true);
  assert.equal(fire, null, "the scan arrived during the write");
  assert.equal(f.database.prepare("SELECT first_name || ' ' || last_name AS name FROM characters WHERE id = 2").get()?.name, "birch vale");
});

test("reconcile returns the scan id, null without a usable scan, and throws when the database fails", async t => {
  const { f, rename } = await open();

  t.after(() => f.database.close());
  assert.equal(await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(UPLOAD))), null);
  rename(2, "birch", "vale");
  await scanOf(f, { "birch vale": "Birch Vale" }, { seq: 1 });
  const eventId = f.database.prepare("SELECT event_id FROM guild_roster_scan WHERE id = 1").get()?.event_id;

  assert.equal(await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(UPLOAD))), eventId);
  assert.equal(await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames("2026-09-19T19:10:00.000Z"))), null, "an old scan");

  const broken: D1Database = {
    prepare(sql) {
      if (sql.includes("addon_seen_characters")) throw new Error("down");

      return f.d1.prepare(sql);
    },
    batch: statements => f.d1.batch?.(statements) ?? Promise.resolve([]),
  };

  await assert.rejects(runEffect(broken, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(UPLOAD))), /down/u);
  await assert.rejects(runEffect({ prepare: sql => f.d1.prepare(sql) }, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(UPLOAD))), /batch/u);
});

test("reconcile saves every member in one batch", async t => {
  let batches = 0;

  const f = await openFixture({ db: d1 => ({
    prepare: sql => d1.prepare(sql),
    batch(statements) {
      batches++;

      return d1.batch?.(statements) ?? Promise.resolve([]);
    },
  }) });

  t.after(() => f.database.close());
  const rename = f.database.prepare("UPDATE characters SET first_name = ?, last_name = ? WHERE id = ?");

  rename.run("birch", "vale", 2);
  rename.run("cedar", "moss", 3);
  rename.run("dusk", "fern", 4);
  await scanOf(f, { "birch vale": "Birch Vale", "cedar moss": "Cedar Moss", "dusk fern": "Dusk Fern" }, { seq: 1 });
  batches = 0;
  await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(UPLOAD)));

  assert.equal(batches, 1);
  assert.deepEqual(f.rows("SELECT first_name || ' ' || last_name AS name FROM characters WHERE id IN (2, 3, 4) ORDER BY id").map(row => String(row["name"])), ["Birch Vale", "Cedar Moss", "Dusk Fern"]);
});

test("a talent or craft report that the server refused as not owned or from the future is not evidence", async t => {
  const { f, keyFor, roster } = await open();

  t.after(() => f.database.close());
  const key = await keyFor("m2");
  const scan = (character: string, scanned_at = NOW) => ({ character, class: "warrior", scanned_at, active_group: 1, groups: [{ group: 1, trees: HOLY }] });

  assert.deepEqual(await runEffect(f.d1, Effect.flatMap(TalentStore, store => store.applyMember(key, [scan("Alder Stone"), scan("Birch Moss", NOW + 3600)], NOW, UPLOAD))), [
    { index: 0, status: "rejected", reason: "not_owned" },
    { index: 1, status: "rejected", reason: "future_scan" },
  ]);

  const reply = await runEffect(f.d1, syncAddonCrafts(undefined, key, { operations: [memberCraftOperation("Alder Stone", NOW, { op: "rank", profession: "mining", skill: 225, max_skill: 300 }), memberCraftOperation("Unknown Smith", NOW, { op: "rank", profession: "mining", skill: 225, max_skill: 300 })] }, UPLOAD));

  assert.deepEqual(reply?.results.map(row => row.status === "rejected" ? row.reason : row.status), ["not_owned", "unregistered"]);
  assert.deepEqual(seenKeys(f, "m2"), ["unknown smith"], "an unregistered name is still a report; a name of another member's character is not");
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }]);
});

test("a second active member's report blocks a surname correction until ownership is clear", async t => {
  const { f, names, roster } = await open();
  t.after(() => f.database.close());
  await names.observe("m3", [{ name: "Birch Moss" }], UPLOAD);
  await scanOf(f, { "Birch Vale": "Birch Moss" }, { seq: 1 });
  await names.observe("m2", [{ name: "Birch Moss" }], UPLOAD);
  await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(UPLOAD)));
  assert.equal(roster("m2")[0]?.name, "Birch Vale");
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm3'").run(UPLOAD);
  await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(UPLOAD)));
  assert.equal(roster("m2")[0]?.name, "Birch Moss");
});

test("member observation requires a live key while officer reconciliation stays independent", async t => {
  const { f, keyFor, roster, rename } = await open();

  t.after(() => f.database.close());
  const warn = t.mock.method(console, "warn", () => undefined);
  const m2Key = await keyFor("m2");
  const m3Key = await keyFor("m3");
  const withoutBatch: D1Database = { prepare: sql => f.d1.prepare(sql) };

  assert.equal(await runEffect(withoutBatch, Effect.flatMap(RosterNameStore, store => store.observeMemberRosterNames(m2Key, [{ name: "Birch Vale" }], UPLOAD))), true);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(seenKeys(f, "m2"), []);

  f.database.prepare("DELETE FROM addon_update_keys WHERE key_hash = ?").run(m2Key.keyHash);
  assert.equal(await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.observeMemberRosterNames(m2Key, [{ name: "Birch Vale" }], UPLOAD))), false);
  assert.equal(await runEffect(withoutBatch, Effect.flatMap(RosterNameStore, store => store.observeMemberRosterNames(m2Key, [{ name: "Birch Vale" }], UPLOAD))), false);
  assert.deepEqual(seenKeys(f, "m2"), []);

  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm3'").run(UPLOAD);
  assert.equal(await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.observeMemberRosterNames(m3Key, [{ name: "Cedar Moss" }], UPLOAD))), false);
  assert.deepEqual(seenKeys(f, "m3"), []);

  rename(2, "birch", "vale");
  await scanOf(f, { "birch vale": "Birch Vale" }, { seq: 1 });
  assert.ok(await runEffect(f.d1, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(UPLOAD))));
  assert.deepEqual(roster("m2"), [{ id: 2, name: "Birch Vale" }]);
});
