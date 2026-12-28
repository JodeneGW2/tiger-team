export const MATERIALS = {
  10940: "Strange Dust", 11083: "Soul Dust", 11137: "Vision Dust", 11176: "Dream Dust", 16204: "Illusion Dust",
  10938: "Lesser Magic Essence", 10939: "Greater Magic Essence", 10998: "Lesser Astral Essence", 11082: "Greater Astral Essence", 11134: "Lesser Mystic Essence",
  11135: "Greater Mystic Essence", 11174: "Lesser Nether Essence", 11175: "Greater Nether Essence", 16202: "Lesser Eternal Essence", 16203: "Greater Eternal Essence",
  10978: "Small Glimmering Shard", 11084: "Large Glimmering Shard", 11138: "Small Glowing Shard", 11139: "Large Glowing Shard", 11177: "Small Radiant Shard",
  11178: "Large Radiant Shard", 14343: "Small Brilliant Shard", 14344: "Large Brilliant Shard", 20725: "Nexus Crystal",
} as const satisfies Readonly<Record<number, string>>;

export type MaterialId = keyof typeof MATERIALS;

export interface Drop {
  readonly itemId: MaterialId;
  readonly chance: number;
  readonly min: number;
  readonly max: number;
}

export type Gear = "armor" | "weapon";

export const QUALITIES = ["uncommon", "rare", "epic"] as const;

export type Quality = (typeof QUALITIES)[number];

export interface LevelRange {
  readonly quality: Quality;
  readonly from: number;
  readonly to: number;
  readonly drops: Readonly<Record<Gear, readonly Drop[]>>;
}

type Counted = readonly [itemId: MaterialId, min: number, max: number];

type Split = readonly [dust: number, essence: number, shard: number];

function green(from: number, to: number, dust: Counted, essence: Counted, shard: MaterialId | null, armor: Split, weapon: Split): LevelRange {
  const drops = ([dustChance, essenceChance, shardChance]: Split): Drop[] => [
    { itemId: dust[0], chance: dustChance, min: dust[1], max: dust[2] },
    { itemId: essence[0], chance: essenceChance, min: essence[1], max: essence[2] },
    ...(shard === null ? [] : [{ itemId: shard, chance: shardChance, min: 1, max: 1 }]),
  ];

  return { quality: "uncommon", from, to, drops: { armor: drops(armor), weapon: drops(weapon) } };
}

function same(quality: Quality, from: number, to: number, drops: readonly Drop[]): LevelRange {
  return { quality, from, to, drops: { armor: drops, weapon: drops } };
}

const shard = (from: number, to: number, itemId: MaterialId) => same("rare", from, to, [{ itemId, chance: 100, min: 1, max: 1 }]);

const epic = (from: number, to: number, itemId: MaterialId, min: number, max: number) => same("epic", from, to, [{ itemId, chance: 100, min, max }]);

const HIGH_RARE: readonly Drop[] = [{ itemId: 14344, chance: 99.5, min: 1, max: 1 }, { itemId: 20725, chance: 0.5, min: 1, max: 1 }];

const USUAL: Split = [75, 20, 5];

const WEAPON: Split = [20, 75, 5];

const HIGH_WEAPON: Split = [22, 75, 3];

export const LEVEL_RANGES: readonly LevelRange[] = [
  green(5, 15, [10940, 1, 2], [10938, 1, 2], null, [80, 20, 0], [20, 80, 0]),
  green(16, 20, [10940, 2, 3], [10939, 1, 2], 10978, USUAL, WEAPON),
  green(21, 25, [10940, 4, 6], [10998, 1, 2], 10978, [75, 15, 10], [15, 75, 10]),
  green(26, 30, [11083, 1, 2], [11082, 1, 2], 11084, USUAL, WEAPON),
  green(31, 35, [11083, 2, 5], [11134, 1, 2], 11138, USUAL, WEAPON),
  green(36, 40, [11137, 1, 2], [11135, 1, 2], 11139, USUAL, WEAPON),
  green(41, 45, [11137, 2, 5], [11174, 1, 2], 11177, USUAL, WEAPON),
  green(46, 50, [11176, 1, 2], [11175, 1, 2], 11178, USUAL, WEAPON),
  green(51, 55, [11176, 2, 5], [16202, 1, 2], 14343, USUAL, HIGH_WEAPON),
  green(56, 60, [16204, 1, 2], [16203, 1, 2], 14344, USUAL, HIGH_WEAPON),
  green(61, 99, [16204, 2, 5], [16203, 2, 3], 14344, USUAL, HIGH_WEAPON),
  shard(5, 25, 10978),
  shard(26, 30, 11084),
  shard(31, 35, 11138),
  shard(36, 40, 11139),
  shard(41, 45, 11177),
  shard(46, 50, 11178),
  shard(51, 55, 14343),
  same("rare", 56, 60, HIGH_RARE),
  same("rare", 61, 99, HIGH_RARE),
  epic(40, 45, 11177, 2, 4),
  epic(46, 50, 11178, 2, 4),
  epic(51, 55, 14343, 2, 4),
  epic(56, 60, 20725, 1, 1),
  epic(61, 99, 20725, 1, 2),
];

export function levelRange(quality: number, itemLevel: number): LevelRange | null {
  const name = QUALITIES[quality - 2];

  return LEVEL_RANGES.find(range => range.quality === name && itemLevel >= range.from && itemLevel <= range.to) ?? null;
}

export function requiredSkill(quality: Quality, itemLevel: number): number {
  const skill = Math.min(225, (Math.ceil(itemLevel / 5) - 4) * 25);

  return Math.max(quality === "uncommon" ? 1 : 25, skill);
}

function isMaterialId(id: number): id is MaterialId {
  return Object.hasOwn(MATERIALS, id);
}

export function material(input: string): MaterialId | null {
  const wanted = input.trim().toLowerCase();
  const found = Object.entries(MATERIALS).find(([id, name]) => id === wanted || name.toLowerCase() === wanted);

  if (found === undefined) return null;

  const id = Number(found[0]);

  return isMaterialId(id) ? id : null;
}
