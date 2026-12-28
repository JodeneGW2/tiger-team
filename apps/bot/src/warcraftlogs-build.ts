import * as Schema from "effect/Schema";
import { lazyValue } from "./capabilities/contract.ts";
import type { Build, TalentDifference } from "./capabilities/player-review.ts";
import { ENCHANT_ROWS, TALENT_ROWS } from "./game-data.ts";

const Amount = Schema.Finite;

const Maybe = Schema.NullOr(Amount);

const Stats = Schema.Struct({
  strength: Maybe, agility: Maybe, stamina: Maybe, intellect: Maybe, spirit: Maybe, armor: Maybe,
  critMelee: Maybe, critRanged: Maybe, critSpell: Maybe,
});

export const Kit = Schema.Struct({
  talents: Schema.NullOr(Schema.Array(Schema.Struct({ id: Amount, rank: Amount }))),
  stats: Schema.NullOr(Stats),
  gear: Schema.NullOr(Schema.Array(Schema.Struct({ worn: Schema.Boolean, permanent: Maybe, temporary: Maybe }))),
});

export type Kit = typeof Kit.Type;

const SLOTS = ["Head", "Neck", "Shoulder", "Shirt", "Chest", "Waist", "Legs", "Feet", "Wrist", "Hands", "Finger 1", "Finger 2", "Trinket 1", "Trinket 2", "Back", "Main hand", "Off hand", "Ranged", "Tabard"];

export const MAIN_HAND = 15;

export const OFF_HAND = 16;

const DIFFERENT_PCT = 60;

const DIFFERENCES = 16;

const decodeTalents = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Tuple([Schema.String, Amount, Amount, Schema.String, Schema.String, Schema.Array(Schema.Array(Schema.String))])));

const decodeEnchants = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

const talentTable = lazyValue(() => new Map(Object.entries(decodeTalents(JSON.parse(TALENT_ROWS)))));

const enchantTable = lazyValue(() => new Map(Object.entries(decodeEnchants(JSON.parse(ENCHANT_ROWS)))));

export const enchantName = (id: number | null): string | null => id === null || id <= 0 ? null : enchantTable().get(String(id)) ?? `unknown enchant ${id}`;

interface Talent {
  readonly name: string;
  readonly max: number;
  readonly effect: string | null;
}

export function talentAt(id: number, rank: number): Talent | null {
  const row = talentTable().get(String(id));

  if (row === undefined) return null;
  const [name, , max, , template, ranks] = row;
  const values = ranks.length === 0 ? [] : ranks[rank - 1];
  let at = 0;
  const effect = values === undefined || rank < 1 || rank > max ? "" : template.replace(/\{\}/gu, () => values[at++] ?? "");

  return { name, max, effect: effect === "" ? null : effect };
}

const ranksOf = (kit: Kit): Map<number, number> | null => kit.talents === null ? null : new Map(kit.talents.map(talent => [talent.id, talent.rank]));

const total = (ranks: ReadonlyMap<number, number>): number => [...ranks.values()].reduce((sum, rank) => sum + rank, 0);

export function alikePct(you: Kit, ref: Kit): number | null {
  const mine = ranksOf(you);
  const theirs = ranksOf(ref);

  if (mine === null || theirs === null) return null;
  const most = Math.max(total(mine), total(theirs));
  const shared = [...mine].reduce((sum, [id, rank]) => sum + Math.min(rank, theirs.get(id) ?? 0), 0);

  return most === 0 ? null : Math.round(shared / most * 100);
}

export function talentDifferences(you: Kit, refs: readonly Kit[]): TalentDifference[] | null {
  const mine = ranksOf(you);

  const theirs = refs.flatMap(ref => {
    const ranks = ranksOf(ref);

    return ranks === null ? [] : [ranks];
  });

  if (mine === null || theirs.length === 0) return null;
  const ids = new Set([mine, ...theirs].flatMap(ranks => [...ranks.keys()]));

  return [...ids].flatMap(id => {
    const rank = mine.get(id) ?? 0;
    const references = theirs.map(ranks => ranks.get(id) ?? 0);

    if (references.every(other => other === rank)) return [];
    const talent = talentAt(id, Math.max(rank, ...references));

    return [{ talent: talent?.name ?? `unknown talent ${id}`, you: rank, references, max: talent?.max ?? null, effect: talent?.effect ?? null }];
  }).sort((a, b) => Math.max(...b.references.map(other => Math.abs(other - b.you))) - Math.max(...a.references.map(other => Math.abs(other - a.you))) || a.talent.localeCompare(b.talent)).slice(0, DIFFERENCES);
}

const offHand = (kit: Kit): boolean | null => kit.gear?.[OFF_HAND]?.worn ?? null;

export function buildNotes(you: Kit, refs: readonly Kit[]): string[] {
  const notes: string[] = [];
  const alike = refs.flatMap(ref => alikePct(you, ref) ?? []);

  if (alike.length > 0 && Math.max(...alike) < DIFFERENT_PCT) notes.push("The talent builds of the references differ a lot from the member's, so part of each rotation gap is the build. Say so.");

  if (offHand(you) !== null && refs.some(ref => offHand(ref) !== null && offHand(ref) !== offHand(you))) notes.push("A reference uses another weapon setup (with or without an off-hand item), so part of the gap is the weapon style. Say so.");

  return notes;
}

function unenchanted(you: Kit, refs: readonly Kit[]): string[] | null {
  if (you.gear === null || refs.every(ref => ref.gear === null)) return null;

  return you.gear.flatMap((item, slot) => !item.worn || item.permanent !== null || !refs.some(ref => ref.gear?.[slot]?.permanent != null) ? [] : [SLOTS[slot] ?? `Slot ${slot}`]);
}

export function buildOf(you: Kit, refs: readonly Kit[], spec: string | null): Build {
  const weapon = (slot: number) => {
    const item = you.gear?.[slot];

    return item === undefined || !item.worn ? null : { enchant: enchantName(item.permanent), temporary: enchantName(item.temporary) };
  };

  const talents = you.talents === null ? null : you.talents.map(({ id, rank }) => ({ id, rank, known: talentAt(id, rank) }));

  return {
    spec,
    talents: talents === null ? null : talents.flatMap(({ rank, known }) => known === null ? [] : [{ talent: known.name, rank, max: known.max, effect: known.effect }]),
    unknownTalents: talents === null ? [] : talents.flatMap(({ id, known }) => known === null ? [id] : []),
    stats: you.stats,
    mainHand: weapon(MAIN_HAND),
    offHand: weapon(OFF_HAND),
    unenchanted: unenchanted(you, refs),
  };
}
