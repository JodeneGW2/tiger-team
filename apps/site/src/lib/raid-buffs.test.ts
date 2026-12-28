import assert from "node:assert/strict";
import { test } from "node:test";
import { buffHint } from "../scripts/raid-buff-strip.ts";
import { PARTY_BUFF_RULES, RAID_BUFF_RULES, raidBuffs } from "@tiger/core/raid-buffs";

const ALL_RAID_BUFFS = [
  "Prayer of Fortitude",
  "Prayer of Spirit",
  "Prayer of Shadow Protection",
  "Arcane Brilliance",
  "Gift of the Wild",
  "Fire Resistance Totem",
  "Frost Resistance Totem",
  "Nature Resistance Totem",
  "Fire Resistance Aura",
  "Frost Resistance Aura",
  "Shadow Resistance Aura",
  "Aspect of the Wild",
  "Valor of Azeroth",
  "Greater Blessing of Might",
  "Greater Blessing of Wisdom",
  "Greater Blessing of Kings",
  "Greater Blessing of Light",
  "Salvation",
];

const ALL_PARTY_BUFFS = [
  "Windfury Totem",
  "Battle Shout",
  "Strength of Earth Totem",
  "Grace of Air Totem",
  "Mana Spring Totem",
  "Trueshot Aura",
  "Leader of the Pack",
  "Moonkin Aura",
  "Devotion Aura",
  "Blood Pact",
  "Mana Tide Totem",
  "Stoneskin Totem",
  "Windwall Totem",
  "Flametongue Totem",
  "Healing Stream Totem",
  "Retribution Aura",
  "Concentration Aura",
  "Horn of Lordaeron",
  "Commanding Shout",
];

function player(className: string, spec: string | null, role: string, group: number | null) {
  return { class: className, spec, role, group };
}

test("an empty roster misses all 18 Quartermaster raid and class buffs and returns no groups", () => {
  const result = raidBuffs([]);

  assert.deepEqual(result.raid.provided, []);
  assert.deepEqual(result.raid.missing, ALL_RAID_BUFFS);
  assert.deepEqual(result.groups, {});
});

test("reserve players and invalid group numbers are excluded from raid and group coverage", () => {
  const result = raidBuffs([
    player("priest", "holy", "healer", null),
    player("paladin", "holy", "healer", null),
    player("shaman", "restoration", "healer", 0),
    player("warrior", "protection", "tank", 9),
    player("mage", "frost", "ranged", 1.5),
    player("druid", "feral", "melee", -1),
    player("hunter", "marksmanship", "ranged", Number.NaN),
  ]);

  assert.deepEqual(result.raid.provided, []);
  assert.deepEqual(result.raid.missing, ALL_RAID_BUFFS);
  assert.deepEqual(result.groups, {});
});

test("placed players cover all 18 raid and class buffs in Quartermaster order across groups 1 to 8", () => {
  const result = raidBuffs([
    player("priest", "holy", "healer", 1),
    player("mage", "fire", "ranged", 2),
    player("druid", "restoration", "healer", 3),
    player("shaman", "enhancement", "melee", 4),
    player("paladin", "holy", "healer", 5),
    player("hunter", "beast mastery", "ranged", 6),
    player("warrior", "protection", "tank", 8),
    player("rogue", "combat", "melee", 7),
    player("warlock", "destruction", "ranged", 7),
  ]);

  assert.deepEqual(result.raid.provided, ALL_RAID_BUFFS);
  assert.deepEqual(result.raid.missing, []);
  assert.deepEqual(Object.keys(result.groups), ["1", "2", "3", "4", "5", "6", "7", "8"]);
});

test("a single class provides only its Quartermaster raid and class buffs and keeps reserves excluded", () => {
  const result = raidBuffs([
    player("paladin", "retribution", "melee", 2),
    player("priest", "discipline", "healer", null),
  ]);

  assert.deepEqual(result.raid.provided, [
    "Fire Resistance Aura",
    "Frost Resistance Aura",
    "Shadow Resistance Aura",
    "Greater Blessing of Might",
    "Greater Blessing of Wisdom",
    "Greater Blessing of Kings",
    "Greater Blessing of Light",
    "Salvation",
  ]);
  assert.equal(result.raid.missing.includes("Prayer of Fortitude"), true);
  assert.equal(result.raid.missing.includes("Prayer of Spirit"), true);
  assert.equal(result.raid.missing.includes("Prayer of Shadow Protection"), true);
  assert.equal(result.raid.provided.length + result.raid.missing.length, ALL_RAID_BUFFS.length);
  assert.deepEqual(Object.keys(result.groups), ["2"]);
});

test("rogues and warlocks provide no raid buffs and leave Blood Pact missing without a live Imp scan", () => {
  const result = raidBuffs([
    player("rogue", "combat", "melee", 1),
    player("warlock", "affliction", "ranged", 1),
    player("warlock", "demonology", "ranged", 1),
    player("warlock", "destruction", "ranged", 1),
    player("warlock", null, "ranged", 1),
  ]);

  assert.deepEqual(result.raid.provided, []);
  assert.deepEqual(result.raid.missing, ALL_RAID_BUFFS);
  assert.deepEqual(result.groups[1]?.provided, []);
  assert.deepEqual(result.groups[1]?.missing, ALL_PARTY_BUFFS);
});

test("party buffs apply only to the group of their giver and omit empty groups", () => {
  const result = raidBuffs([
    player("shaman", "enhancement", "melee", 1),
    player("warrior", "fury", "melee", 1),
    player("paladin", "holy", "healer", 3),
    player("mage", "arcane", "ranged", 4),
  ]);

  assert.deepEqual(Object.keys(result.groups), ["1", "3", "4"]);
  assert.equal(result.groups[2], undefined);
  assert.deepEqual(result.groups[1]?.provided, [
    "Windfury Totem",
    "Battle Shout",
    "Strength of Earth Totem",
    "Grace of Air Totem",
    "Mana Spring Totem",
    "Stoneskin Totem",
    "Windwall Totem",
    "Flametongue Totem",
    "Healing Stream Totem",
    "Commanding Shout",
  ]);
  assert.equal(result.groups[1]?.missing.includes("Devotion Aura"), true);
  assert.equal(result.groups[1]?.missing.includes("Mana Tide Totem"), true);
  assert.deepEqual(result.groups[3]?.provided, [
    "Devotion Aura",
    "Retribution Aura",
    "Concentration Aura",
    "Horn of Lordaeron",
  ]);
  assert.equal(result.groups[3]?.missing.includes("Windfury Totem"), true);
  assert.equal(result.groups[3]?.missing.includes("Battle Shout"), true);
  assert.deepEqual(result.groups[4]?.provided, []);
  assert.deepEqual(result.groups[4]?.missing, ALL_PARTY_BUFFS);
});

test("talent party buffs require the matching Quartermaster spec and never trigger from class or role alone", () => {
  const result = raidBuffs([
    player("shaman", "restoration", "healer", 1),
    player("druid", "feral", "tank", 1),
    player("hunter", "marksmanship", "ranged", 1),
    player("shaman", "elemental", "ranged", 2),
    player("druid", "balance", "ranged", 2),
    player("hunter", "beast mastery", "ranged", 2),
    player("shaman", null, "healer", 3),
    player("druid", null, "tank", 3),
    player("hunter", null, "ranged", 3),
    player("druid", "Feral Combat", "melee", 4),
    player("hunter", "Marksman", "ranged", 4),
    player("druid", "restoration", "healer", 5),
    player("hunter", "survival", "melee", 5),
  ]);

  assert.equal(result.groups[1]?.provided.includes("Mana Tide Totem"), true);
  assert.equal(result.groups[1]?.provided.includes("Leader of the Pack"), true);
  assert.equal(result.groups[1]?.provided.includes("Trueshot Aura"), true);
  assert.equal(result.groups[1]?.missing.includes("Moonkin Aura"), true);

  assert.equal(result.groups[2]?.missing.includes("Mana Tide Totem"), true);
  assert.equal(result.groups[2]?.provided.includes("Moonkin Aura"), true);
  assert.equal(result.groups[2]?.missing.includes("Leader of the Pack"), true);
  assert.equal(result.groups[2]?.missing.includes("Trueshot Aura"), true);

  assert.equal(result.groups[3]?.missing.includes("Mana Tide Totem"), true);
  assert.equal(result.groups[3]?.missing.includes("Leader of the Pack"), true);
  assert.equal(result.groups[3]?.missing.includes("Moonkin Aura"), true);
  assert.equal(result.groups[3]?.missing.includes("Trueshot Aura"), true);
  assert.equal(result.groups[3]?.provided.includes("Windfury Totem"), true);

  assert.equal(result.groups[4]?.provided.includes("Leader of the Pack"), true);
  assert.equal(result.groups[4]?.provided.includes("Trueshot Aura"), true);

  assert.equal(result.groups[5]?.missing.includes("Leader of the Pack"), true);
  assert.equal(result.groups[5]?.missing.includes("Moonkin Aura"), true);
  assert.equal(result.groups[5]?.missing.includes("Trueshot Aura"), true);

  assert.equal(result.raid.provided.includes("Gift of the Wild"), true);
  assert.equal(result.raid.provided.includes("Aspect of the Wild"), true);
});

test("duplicate classes never duplicate buff names and mixed casing or unknown classes stay safe", () => {
  const result = raidBuffs([
    player("  SHAMAN  ", "  Restoration ", "healer", 1),
    player("Shaman", "enhancement", "melee", 1),
    player("PRIEST", null, "healer", 1),
    player("priest", "shadow", "ranged", 2),
    player("unknown", "anything", "melee", 2),
  ]);

  const raidCombined = [...result.raid.provided, ...result.raid.missing];
  const groupOne = result.groups[1];
  const groupTwo = result.groups[2];

  assert.ok(groupOne !== undefined && groupTwo !== undefined);
  assert.equal(new Set(raidCombined).size, ALL_RAID_BUFFS.length);
  assert.equal(raidCombined.length, ALL_RAID_BUFFS.length);
  assert.equal(new Set([...groupOne.provided, ...groupOne.missing]).size, ALL_PARTY_BUFFS.length);
  assert.equal(groupOne.provided.length + groupOne.missing.length, ALL_PARTY_BUFFS.length);
  assert.equal(groupOne.provided.includes("Mana Tide Totem"), true);
  assert.deepEqual(groupTwo.provided, []);
  assert.deepEqual(groupTwo.missing, ALL_PARTY_BUFFS);
});

test("every non-Blood-Pact party buff can be provided in one group while keeping Quartermaster priority order", () => {
  const result = raidBuffs([
    player("shaman", "restoration", "healer", 1),
    player("warrior", "protection", "tank", 1),
    player("hunter", "marksmanship", "ranged", 1),
    player("druid", "feral", "melee", 1),
    player("druid", "balance", "ranged", 1),
    player("paladin", "holy", "healer", 1),
  ]);

  assert.deepEqual(result.groups[1]?.provided, ALL_PARTY_BUFFS.filter(name => name !== "Blood Pact"));
  assert.deepEqual(result.groups[1]?.missing, ["Blood Pact"]);
});

test("Quartermaster icons cover every spell and all group options are available together", async () => {
  const { readFile } = await import("node:fs/promises");
  const rules = [...RAID_BUFF_RULES, ...PARTY_BUFF_RULES];
  assert.equal(new Set(rules.map(rule => rule.icon)).size, 37);
  assert.deepEqual(PARTY_BUFF_RULES.map(rule => rule.name), ALL_PARTY_BUFFS);
  assert.deepEqual(RAID_BUFF_RULES.map(rule => rule.name), ALL_RAID_BUFFS);

  for (const rule of rules) {
    const image = await readFile(new URL(`../../public/images/buffs/${rule.icon}.jpg`, import.meta.url));
    assert.equal(image.readUInt16BE(0), 0xffd8);
  }
});

test("buff hints name the missing buff and the class or talent that can supply it", () => {
  const rules = [...RAID_BUFF_RULES, ...PARTY_BUFF_RULES];
  const rule = (name: string) => rules.find(item => item.name === name) ?? assert.fail(name);

  assert.equal(buffHint(rule("Horn of Lordaeron"), false, false), "Horn of Lordaeron is missing. Add a Paladin.");
  assert.equal(buffHint(rule("Trueshot Aura"), true, false), "A Marksmanship Hunter can provide Trueshot Aura.");
  assert.match(buffHint(rule("Blood Pact"), false, true), /Check which pet/u);
});
