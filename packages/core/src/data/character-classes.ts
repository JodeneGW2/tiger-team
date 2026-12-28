export const CHARACTER_CLASSES = ["warrior", "paladin", "hunter", "rogue", "priest", "shaman", "mage", "warlock", "druid"] as const;

export type SpecRole = "tank" | "healer" | "melee" | "ranged";

const SPEC_ROLES = new Map<string, SpecRole>([
  ["warrior arms", "melee"],
  ["warrior fury", "melee"],
  ["warrior protection", "tank"],
  ["paladin holy", "healer"],
  ["paladin protection", "tank"],
  ["paladin retribution", "melee"],
  ["hunter beast mastery", "ranged"],
  ["hunter marksmanship", "ranged"],
  ["hunter survival", "melee"],
  ["rogue assassination", "melee"],
  ["rogue combat", "melee"],
  ["rogue subtlety", "melee"],
  ["priest discipline", "healer"],
  ["priest holy", "healer"],
  ["priest shadow", "ranged"],
  ["shaman elemental", "ranged"],
  ["shaman enhancement", "melee"],
  ["shaman restoration", "healer"],
  ["mage arcane", "ranged"],
  ["mage fire", "ranged"],
  ["mage frost", "ranged"],
  ["warlock affliction", "ranged"],
  ["warlock demonology", "ranged"],
  ["warlock destruction", "ranged"],
  ["druid balance", "ranged"],
  ["druid restoration", "healer"],
]);

export function specRole(className: string, spec: string): SpecRole | undefined {
  return SPEC_ROLES.get(`${className} ${spec}`);
}

const CLASS_SPECS = {
  warrior: ["arms", "fury", "protection"],
  paladin: ["holy", "protection", "retribution"],
  hunter: ["beast mastery", "marksmanship", "survival"],
  rogue: ["assassination", "combat", "subtlety"],
  priest: ["discipline", "holy", "shadow"],
  shaman: ["elemental", "enhancement", "restoration"],
  mage: ["arcane", "fire", "frost"],
  warlock: ["affliction", "demonology", "destruction"],
  druid: ["balance", "feral", "restoration"],
};

export function classSpecs(className: string): readonly string[] {
  for (const [name, specs] of Object.entries(CLASS_SPECS)) {
    if (name === className) return specs;
  }

  return [];
}

const TREE_SPECS = new Map<string, string>([
  ...Object.entries(CLASS_SPECS).flatMap(([name, specs]) => specs.map(spec => [name + " " + spec, spec] as const)),
  ["priest shadow magic", "shadow"],
  ["druid feral combat", "feral"],
]);

export function treeSpec(className: string, treeName: string): string | undefined {
  return TREE_SPECS.get(`${className} ${treeName.trim().toLowerCase().replace(/\s+/gu, " ")}`);
}
