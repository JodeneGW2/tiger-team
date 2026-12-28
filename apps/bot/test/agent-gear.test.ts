import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { withSkillPointer } from "../src/agent-catalog.ts";
import { guildCraftsTool } from "../src/cartridges/guild-crafts/runtime.ts";
import { memberGearTool } from "../src/cartridges/member-gear/runtime.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { MemberGearOutput, MemberGearRefusal } from "../src/cartridges/member-gear/definition.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import type { AddonJson } from "../src/stores/addon-wire.ts";
import { CharacterGearStore } from "../src/stores/character-gear-store.ts";
import { boundTool } from "./bound-tools.ts";
import { craftEvent, INSTALL_ONE, NAMES, openFixture, UPLOAD } from "./core/addon-fixture.ts";
import { run } from "./run-effect.ts";

const NOW = Date.parse(UPLOAD) / 1000;

const DAY = 86_400;

type ItemFields = { enchant_id: number; enchant_name: string | null; can_enchant: boolean; missing_enchant: boolean; quality: number; equip_loc: string };

const item = (slot: number, name: string, fields: Partial<ItemFields> = {}) => ({
  slot, item_id: 1000 + slot, item_name: name, quality: 4, enchant_id: 0, enchant_name: null, can_enchant: false, missing_enchant: false, ...fields,
});

const missing = (slot: number, name: string, equipLoc?: string) => {
  const fields: Partial<ItemFields> = { can_enchant: true, missing_enchant: true };

  if (equipLoc !== undefined) fields.equip_loc = equipLoc;

  return item(slot, name, fields);
};

const HELM = missing(1, "Helm of Light");

const NECK = item(2, "Amulet", { quality: 3 });

const CHEST = item(5, "Chestplate", { enchant_id: 1891, enchant_name: "Greater Stats +4", can_enchant: true });

const BRACERS = item(9, "Bracers", { enchant_id: 77, can_enchant: true });

const GLOVES = missing(10, "Gloves");

const decodeOutput = Schema.decodeUnknownSync(MemberGearOutput, strictFields);

const failure = Schema.decodeUnknownSync(MemberGearRefusal, strictFields);

function scanned(value: Schema.Json) {
  const output = decodeOutput(value);

  assert.ok(output.scanned, "a saved scan");

  return output;
}

async function fixture(t: { after(fn: () => void): void }) {
  const f = await openFixture();

  t.after(() => f.database.close());
  const install = await f.memberInstall("m1");
  const key = await f.authenticateUpdateKey(install.update_key, UPLOAD);

  assert.ok(key);
  const tool = boundTool(f.d1, memberGearTool("plain", UPLOAD));
  const raw = (character: string) => tool.run(JSON.stringify({ character }));
  const ask = async (character: string) => Schema.decodeUnknownSync(Schema.Json)(JSON.parse(await raw(character)));

  const scan = async (character: string, rows: AddonJson[], at: number) => assert.deepEqual(
    await run(f.d1, Effect.flatMap(CharacterGearStore, store => store.applyMember(key, [{ character, scanned_at: at, rows }], NOW + 600, UPLOAD))),
    [{ index: 0, status: "applied" }],
  );

  const enchanting = async (query: string) => Schema.decodeUnknownSync(Schema.Struct({ matches: Schema.Array(Schema.Struct({ character: Schema.String, recipe_name: Schema.NullOr(Schema.String) })) }))(
    JSON.parse(await boundTool(f.d1, guildCraftsTool("plain", UPLOAD)).run(JSON.stringify({ query, profession: "enchanting" }))),
  ).matches.map(row => `${row.character}: ${row.recipe_name}`);

  return { f, tool, raw, ask, scan, enchanting };
}

test("member_gear is a private read for current members, and its description points to its skill", async t => {
  const { tool } = await fixture(t);

  assert.deepEqual(AGENT_TOOLS.member_gear, { access: "read", who: "member", where: "anywhere", private: true });
  assert.equal(tool.definition.function.name, "member_gear");
  assert.match(withSkillPointer(tool.definition).function.description ?? "", /Skill: member-gear \(read_skill\)\.$/u);
});

test("a character with a fresh scan gives its items, the missing enchants, and when the gear changed", async t => {
  const { ask, scan } = await fixture(t);

  await scan("Alder Stone", [HELM, NECK, CHEST, BRACERS, GLOVES], NOW - 3 * 3_600);
  const reply = scanned(await ask("Alder Stone"));

  assert.equal(reply.character, NAMES.m1);
  assert.equal(reply.main, NAMES.m1);
  assert.equal(reply.gearChangedAgo, "3 hours");
  assert.equal(reply.stale, false);
  assert.equal(reply.note, undefined);
  assert.equal(reply.gearChangedAt, new Date((NOW - 3 * 3_600) * 1000).toISOString());
  assert.deepEqual(reply.missingEnchants, [
    { slot: "Head", item: "Helm of Light", itemId: 1001, equipLoc: null, craftQueries: [] },
    { slot: "Hands", item: "Gloves", itemId: 1010, equipLoc: null, craftQueries: ["Enchant Gloves"] },
  ]);
  assert.deepEqual(reply.items.map(row => [row.slot, row.quality, row.enchant, row.takesEnchant]), [
    ["Head", "epic", null, true], ["Neck", "rare", null, false], ["Chest", "epic", "Greater Stats +4", true], ["Wrist", "epic", "Enchant #77", true], ["Hands", "epic", null, true],
  ]);

  for (const name of ["Alder", "alder stone", "  ALDER  "]) assert.equal(scanned(await ask(name)).character, NAMES.m1, name);
});

test("every slot that the addon reads has a name", async t => {
  const { ask, scan } = await fixture(t);

  await scan("Alder Stone", [1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18].map(slot => item(slot, `Item ${slot}`)), NOW - 60);
  assert.deepEqual(scanned(await ask("Alder Stone")).items.map(row => row.slot), [
    "Head", "Neck", "Shoulder", "Chest", "Waist", "Legs", "Feet", "Wrist", "Hands", "Finger", "Finger", "Trinket", "Trinket", "Back", "Main hand", "Off hand", "Ranged",
  ]);
});

test("a stale scan says so, and a scan of a character with nothing worn says that", async t => {
  const { ask, scan } = await fixture(t);

  await scan("Alder Stone", [HELM], NOW - 10 * DAY);
  const stale = scanned(await ask("Alder Stone"));

  assert.equal(stale.stale, true);
  assert.equal(stale.gearChangedAgo, "10 days");
  assert.match(stale.note ?? "", /last changed more than seven days ago/u);
  await scan("Alder Stone", [HELM], NOW - 7 * DAY);
  assert.equal(scanned(await ask("Alder Stone")).stale, false, "seven days exactly is not stale");
  await scan("Alder Stone", [HELM], NOW - 60);
  assert.equal(scanned(await ask("Alder Stone")).gearChangedAgo, "under an hour");
  await scan("Alder Stone", [], NOW - 1);
  const naked = scanned(await ask("Alder Stone"));

  assert.deepEqual([naked.items, naked.missingEnchants, naked.itemsNote], [[], [], "The scan found nothing worn."]);
});

test("a character with no scan says that they need the addon and the Tiger app, and never that nothing is missing", async t => {
  const { ask } = await fixture(t);

  assert.deepEqual(await ask("Birch Vale"), {
    character: NAMES.m2, main: NAMES.m2, class: "warrior", spec: "arms", scanned: false,
    note: "No gear scan yet. They need the current addon and the Tiger app, then log out or type /reload once, so the game writes the file.",
  });
});

test("an alt is found by its own name and names its main, and an archived character is not found", async t => {
  const { f, ask, scan } = await fixture(t);

  await scan("Ash Grove", [HELM], NOW - 60);
  const alt = scanned(await ask("Ash Grove"));

  assert.deepEqual([alt.character, alt.main, alt.class], ["Ash Grove", NAMES.m1, "priest"]);
  f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 9").run(UPLOAD);
  assert.match(failure(await ask("Ash Grove")).error, /No active guild character/u);
});

test("an unknown name, an unclear name and a bad input give a plain error", async t => {
  const { tool, ask } = await fixture(t);

  assert.match(failure(await ask("Zzzz Nobody")).error, /No active guild character/u);
  const unclear = failure(await ask("e"));

  assert.match(unclear.error, /More than one/u);
  assert.ok((unclear.candidates?.length ?? 0) > 1);

  for (const args of ["{}", "not json", JSON.stringify({ character: "" }), JSON.stringify({ character: "x".repeat(49) }), JSON.stringify({ character: "Alder", extra: 1 })]) {
    assert.equal(failure(JSON.parse(await tool.run(args))).error, "Give the name of a character.", args);
  }
});

test("the web search check treats every character name of a result as a person", async t => {
  const { raw, scan } = await fixture(t);

  await scan("Ash Grove", [HELM], NOW - 60);

  for (const [wanted, names] of [["Ash Grove", ["ash", "grove", "alder", "stone"]], ["e", ["alder", "stone"]]] as const) {
    const ledger = new PrivacyLedger();

    ledger.hold(await raw(wanted), "member");

    for (const name of names) assert.deepEqual(ledger.searchLeaks(`${name} enchant`), [name], `${wanted}: ${name}`);
  }
});

test("a member who left cannot read it", async t => {
  const { f, ask, scan } = await fixture(t);

  await scan("Alder Stone", [HELM], NOW - 60);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'plain'").run(UPLOAD);
  assert.deepEqual(await ask("Alder Stone"), { error: "This read is for active guild members." });
});

test("the missing slots carry their own recipe names, and each one finds its enchanter, the caller's own included", async t => {
  const { f, ask, scan, enchanting } = await fixture(t);
  const officer = await f.device("officer");

  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (50, 'plain', 'Plain', 'Crafter', 'mage', 'frost', 'ranged', 1)").run();
  await scan("Alder Stone", [HELM, missing(8, "Boots"), missing(9, "Bracers"), missing(10, "Gloves"), missing(15, "Cloak"), missing(17, "Buckler")], NOW - 60);
  await f.data.storeEvents(officer, INSTALL_ONE, [
    craftEvent(1, NAMES.m3, NOW, { op: "book", profession: "enchanting", recipes: [
      { recipe_name: "Enchant Gloves - Threat", item_name: "Enchant Gloves - Threat", recipe_id: 25072 },
      { recipe_name: "Enchant Bracer - Strength", recipe_id: 13661 },
      { recipe_name: "Enchant Boots - Stamina", recipe_id: 13836 },
    ] }),
    craftEvent(2, NAMES.m3, NOW, { op: "rank", profession: "enchanting", skill: 300, max_skill: 300 }),
    craftEvent(3, "Plain Crafter", NOW, { op: "book", profession: "enchanting", recipes: [
      { recipe_name: "Enchant Cloak - Lesser Agility", recipe_id: 13882 },
      { recipe_name: "Enchant Shield - Stamina", recipe_id: 13817 },
    ] }),
    craftEvent(4, "Plain Crafter", NOW, { op: "rank", profession: "enchanting", skill: 300, max_skill: 300 }),
  ], UPLOAD);

  const reply = scanned(await ask("Alder Stone"));

  assert.deepEqual(reply.missingEnchants.map(row => [row.slot, row.craftQueries]), [
    ["Head", []], ["Feet", ["Enchant Boots"]], ["Wrist", ["Enchant Bracer"]], ["Hands", ["Enchant Gloves"]], ["Back", ["Enchant Cloak"]],
    ["Off hand", ["Enchant Shield", "Enchant Weapon"]],
  ], "a scan with no equip location gives both recipes of the slot");

  assert.deepEqual(await enchanting("Enchant Gloves"), [`${NAMES.m3}: Enchant Gloves - Threat`]);
  assert.deepEqual(await enchanting("Enchant Bracer"), [`${NAMES.m3}: Enchant Bracer - Strength`]);
  assert.deepEqual(await enchanting("Enchant Boots"), [`${NAMES.m3}: Enchant Boots - Stamina`]);
  assert.deepEqual(await enchanting("Enchant Cloak"), ["Plain Crafter: Enchant Cloak - Lesser Agility"], "the fifth missing slot is made by a character of the caller");
  assert.deepEqual(await enchanting("Enchant Shield"), ["Plain Crafter: Enchant Shield - Stamina"]);
  assert.deepEqual(await enchanting("Enchant Weapon"), [], "nobody has a weapon recipe: the answer says so, and gives no guess");
});

test("the equip location fits the recipe to the item: shield, two-hander, weapon, held item and unknown", async t => {
  const { ask, scan } = await fixture(t);
  const queries = async (character: string) => scanned(await ask(character)).missingEnchants.map(row => [row.slot, row.craftQueries]);

  await scan("Alder Stone", [missing(16, "Greatsword", "INVTYPE_2HWEAPON"), missing(17, "Buckler", "INVTYPE_SHIELD")], NOW - 60);
  await scan("Ash Grove", [missing(16, "Sword", "INVTYPE_WEAPON"), missing(17, "Dagger", "INVTYPE_WEAPONOFFHAND")], NOW - 60);
  assert.deepEqual(await queries("Alder Stone"), [["Main hand", ["Enchant 2H Weapon"]], ["Off hand", ["Enchant Shield"]]]);
  assert.deepEqual(await queries("Ash Grove"), [["Main hand", ["Enchant Weapon"]], ["Off hand", ["Enchant Weapon"]]]);

  await scan("Alder Stone", [missing(17, "Orb", "INVTYPE_HOLDABLE"), missing(18, "Bow", "INVTYPE_RANGED")], NOW);
  await scan("Ash Grove", [missing(16, "Odd", "INVTYPE_FUTURE"), missing(17, "Odder", "INVTYPE_FUTURE")], NOW);
  assert.deepEqual(await queries("Alder Stone"), [["Off hand", []], ["Ranged", ["Scope"]]]);
  assert.deepEqual(await queries("Ash Grove"), [["Main hand", ["Enchant Weapon", "Enchant 2H Weapon"]], ["Off hand", ["Enchant Shield", "Enchant Weapon"]]]);
});

test("surname-only and substring matches require confirmation without reading equipment, while exact full or first names resolve with accent and case folding", async t => {
  const { f, scan } = await fixture(t);

  f.database.prepare("UPDATE characters SET first_name = 'Sélène', last_name = 'Moon' WHERE member_id = 'm2' AND is_main = 1").run();
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (60, 'm3', 'Dup', 'One', 'mage', 'frost', 'ranged', 0), (61, 'm4', 'Dup', 'Two', 'rogue', 'combat', 'melee', 0)").run();
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (62, 'm3', 'Ghost', 'Unique', 'priest', 'holy', 'healer', 0, ?)").run(UPLOAD);

  for (let i = 0; i < 10; i++) {
    f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'm4', ?, 'Crowd', 'warrior', 'arms', 'melee', 0)").run(70 + i, `Crowd${i}`);
  }

  await scan("Alder Stone", [HELM], NOW - 60);

  let gearReads = 0;

  const wrappedDb = {
    prepare: (sql: string) => {
      if (sql.includes("FROM character_gear")) gearReads += 1;

      return f.d1.prepare(sql);
    },
  };

  const trackedTool = boundTool(wrappedDb, memberGearTool("plain", UPLOAD));
  const askTracked = async (character: string) => Schema.decodeUnknownSync(Schema.Json)(JSON.parse(await trackedTool.run(JSON.stringify({ character }))));

  const surname = failure(await askTracked("Stone"));
  assert.deepEqual(surname.candidates, [{ character: "Alder Stone", class: "warrior" }]);
  assert.equal(gearReads, 0, "surname-only suggestion must not read equipment");

  const uniqueSub = failure(await askTracked("lder"));
  assert.deepEqual(uniqueSub.candidates, [{ character: "Alder Stone", class: "warrior" }]);
  assert.equal(gearReads, 0, "unique substring suggestion must not read equipment");

  const dupFirst = failure(await askTracked("Dup"));
  assert.deepEqual(dupFirst.candidates?.map(c => c.character), ["Dup One", "Dup Two"]);
  assert.equal(gearReads, 0, "duplicate first names must not read equipment");

  const capped = failure(await askTracked("Crowd"));
  assert.equal(capped.candidates?.length, 8, "candidate list stays capped at 8");
  assert.equal(gearReads, 0);

  const archived = failure(await askTracked("Ghost Unique"));
  assert.match(archived.error, /No active guild character/u);
  assert.equal(archived.candidates, undefined);
  assert.equal(gearReads, 0);

  const noMatch = failure(await askTracked("Nobody At All"));
  assert.match(noMatch.error, /No active guild character/u);
  assert.equal(noMatch.candidates, undefined);
  assert.equal(gearReads, 0);

  const exactAccentFull = decodeOutput(await askTracked("selene moon"));
  assert.equal(exactAccentFull.character, "Sélène Moon");
  assert.equal(gearReads, 1);

  const exactAccentFirst = decodeOutput(await askTracked("SELENE"));
  assert.equal(exactAccentFirst.character, "Sélène Moon");
  assert.equal(gearReads, 2);

  const exactFirst = scanned(await askTracked("Alder"));
  assert.equal(exactFirst.character, "Alder Stone");
  assert.equal(gearReads, 3);
});
