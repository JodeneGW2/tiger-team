import { CHARACTER_CLASSES } from "./character-classes.ts";

export interface RaidBuffPlayer {
  readonly class: string;
  readonly spec: string | null;
  readonly group: number | null;
}

export interface BuffCoverage {
  provided: string[];
  missing: string[];
}

export interface RaidBuffSummary {
  raid: BuffCoverage;
  groups: Record<number, BuffCoverage>;
}

type CharacterClass = (typeof CHARACTER_CLASSES)[number];

type RaidGroup = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

type BuffRequirement =
  | { readonly kind: "class"; readonly className: CharacterClass }
  | { readonly kind: "spec"; readonly className: CharacterClass; readonly specSubstring: string }
  | { readonly kind: "pet"; readonly className: CharacterClass };

interface BuffRule {
  readonly icon: string;
  readonly name: string;
  readonly requirement: BuffRequirement;
}

interface PlacedPlayer {
  readonly className: CharacterClass | null;
  readonly spec: string | null;
  readonly group: RaidGroup;
}

const RAID_GROUPS: readonly RaidGroup[] = [1, 2, 3, 4, 5, 6, 7, 8];

export const RAID_BUFF_RULES: readonly BuffRule[] = [
  { name: "Prayer of Fortitude", icon: "fortitude", requirement: { kind: "class", className: "priest" } },
  { name: "Prayer of Spirit", icon: "spirit", requirement: { kind: "class", className: "priest" } },
  { name: "Prayer of Shadow Protection", icon: "shadowprot", requirement: { kind: "class", className: "priest" } },
  { name: "Arcane Brilliance", icon: "brilliance", requirement: { kind: "class", className: "mage" } },
  { name: "Gift of the Wild", icon: "wild", requirement: { kind: "class", className: "druid" } },
  { name: "Fire Resistance Totem", icon: "firetotem", requirement: { kind: "class", className: "shaman" } },
  { name: "Frost Resistance Totem", icon: "frosttotem", requirement: { kind: "class", className: "shaman" } },
  { name: "Nature Resistance Totem", icon: "naturetotem", requirement: { kind: "class", className: "shaman" } },
  { name: "Fire Resistance Aura", icon: "fireaura", requirement: { kind: "class", className: "paladin" } },
  { name: "Frost Resistance Aura", icon: "frostaura", requirement: { kind: "class", className: "paladin" } },
  { name: "Shadow Resistance Aura", icon: "shadowaura", requirement: { kind: "class", className: "paladin" } },
  { name: "Aspect of the Wild", icon: "aspectwild", requirement: { kind: "class", className: "hunter" } },
  { name: "Valor of Azeroth", icon: "valor", requirement: { kind: "class", className: "warrior" } },
  { name: "Greater Blessing of Might", icon: "might", requirement: { kind: "class", className: "paladin" } },
  { name: "Greater Blessing of Wisdom", icon: "wisdom", requirement: { kind: "class", className: "paladin" } },
  { name: "Greater Blessing of Kings", icon: "kings", requirement: { kind: "class", className: "paladin" } },
  { name: "Greater Blessing of Light", icon: "light", requirement: { kind: "class", className: "paladin" } },
  { name: "Salvation", icon: "salvation", requirement: { kind: "class", className: "paladin" } },
];

export const PARTY_BUFF_RULES: readonly BuffRule[] = [
  { name: "Windfury Totem", icon: "windfury", requirement: { kind: "class", className: "shaman" } },
  { name: "Battle Shout", icon: "battleshout", requirement: { kind: "class", className: "warrior" } },
  { name: "Strength of Earth Totem", icon: "strengthofearth", requirement: { kind: "class", className: "shaman" } },
  { name: "Grace of Air Totem", icon: "graceofair", requirement: { kind: "class", className: "shaman" } },
  { name: "Mana Spring Totem", icon: "manaspring", requirement: { kind: "class", className: "shaman" } },
  { name: "Trueshot Aura", icon: "trueshot", requirement: { kind: "spec", className: "hunter", specSubstring: "marksman" } },
  { name: "Leader of the Pack", icon: "leaderofthepack", requirement: { kind: "spec", className: "druid", specSubstring: "feral" } },
  { name: "Moonkin Aura", icon: "moonkin", requirement: { kind: "spec", className: "druid", specSubstring: "balance" } },
  { name: "Devotion Aura", icon: "devotion", requirement: { kind: "class", className: "paladin" } },
  { name: "Blood Pact", icon: "bloodpact", requirement: { kind: "pet", className: "warlock" } },
  { name: "Mana Tide Totem", icon: "manatide", requirement: { kind: "spec", className: "shaman", specSubstring: "restoration" } },
  { name: "Stoneskin Totem", icon: "stoneskin", requirement: { kind: "class", className: "shaman" } },
  { name: "Windwall Totem", icon: "windwall", requirement: { kind: "class", className: "shaman" } },
  { name: "Flametongue Totem", icon: "flametongue", requirement: { kind: "class", className: "shaman" } },
  { name: "Healing Stream Totem", icon: "healingstream", requirement: { kind: "class", className: "shaman" } },
  { name: "Retribution Aura", icon: "retribution", requirement: { kind: "class", className: "paladin" } },
  { name: "Concentration Aura", icon: "concentration", requirement: { kind: "class", className: "paladin" } },
  { name: "Horn of Lordaeron", icon: "horn", requirement: { kind: "class", className: "paladin" } },
  { name: "Commanding Shout", icon: "commandingshout", requirement: { kind: "class", className: "warrior" } },
];

function parseRaidGroup(group: number | null): RaidGroup | null {
  for (const valid of RAID_GROUPS) {
    if (group === valid) return valid;
  }

  return null;
}

function parseCharacterClass(value: string): CharacterClass | null {
  const normalized = value.trim().toLowerCase();

  for (const candidate of CHARACTER_CLASSES) {
    if (candidate === normalized) return candidate;
  }

  return null;
}

function normalizeSpec(spec: string | null): string | null {
  if (spec === null) return null;

  const normalized = spec.trim().toLowerCase();

  return normalized.length > 0 ? normalized : null;
}

function providesBuff(player: PlacedPlayer, rule: BuffRule): boolean {
  const { requirement } = rule;

  if (player.className !== requirement.className) return false;

  return requirement.kind === "class"
    || (requirement.kind === "spec" && player.spec !== null && player.spec.includes(requirement.specSubstring));
}

function evaluateRules(players: readonly PlacedPlayer[], rules: readonly BuffRule[]): BuffCoverage {
  const provided: string[] = [];
  const missing: string[] = [];

  for (const rule of rules) {
    if (players.some(player => providesBuff(player, rule))) {
      provided.push(rule.name);
    } else {
      missing.push(rule.name);
    }
  }

  return { provided, missing };
}

export function raidBuffs(players: readonly RaidBuffPlayer[]): RaidBuffSummary {
  const placed: PlacedPlayer[] = [];
  const byGroup = new Map<RaidGroup, PlacedPlayer[]>();

  for (const player of players) {
    const group = parseRaidGroup(player.group);

    if (group === null) continue;

    const entry: PlacedPlayer = {
      className: parseCharacterClass(player.class),
      spec: normalizeSpec(player.spec),
      group,
    };

    placed.push(entry);

    const members = byGroup.get(group);

    if (members === undefined) {
      byGroup.set(group, [entry]);
    } else {
      members.push(entry);
    }
  }

  const groups: Record<number, BuffCoverage> = {};

  for (const group of RAID_GROUPS) {
    const members = byGroup.get(group);

    if (members !== undefined) {
      groups[group] = evaluateRules(members, PARTY_BUFF_RULES);
    }
  }

  return {
    raid: evaluateRules(placed, RAID_BUFF_RULES),
    groups,
  };
}
