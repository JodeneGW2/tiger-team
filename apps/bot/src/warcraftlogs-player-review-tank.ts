import * as Schema from "effect/Schema";
import type { CastLine, DeathWindow, Gap, IncomingLine, TankNumbers } from "./capabilities/player-review.ts";
import { aliveOf, BAND_CAP, consumableKind, debuffLines, gap, mean, orderGaps, percent, perSecondOf, round, sharedOf, Sheet, sheetOf, sum, type Play } from "./warcraftlogs-player-review-math.ts";

const SWING_GAP = 4;

const SWING_SECONDS = 2;

const MIN_TANK_SECONDS = 10;

const COMPARABLE_TANK_PCT = 25;

const DEATH_SECONDS = 8;

const DEATH_HITS = 8;

const MAX_DEATHS = 3;

const MELEE = 1;

const MISS = 0;

const CRIT = 2;

const BLOCK = 4;

const BLOCKED_CRIT = 5;

const DODGE = 7;

const PARRY = 8;

const IMMUNE = 10;

const CRUSH = 15;

const KNOWN_HITS: ReadonlySet<number> = new Set([MISS, 1, CRIT, 3, BLOCK, BLOCKED_CRIT, DODGE, PARRY, IMMUNE, 14, CRUSH, 16]);

const KINDS = new Map<number, DeathWindow["hits"][number]["kind"]>([[MISS, "miss"], [CRIT, "critical"], [BLOCK, "blocked"], [BLOCKED_CRIT, "critical"], [DODGE, "dodge"], [PARRY, "parry"], [CRUSH, "crushing"]]);

const DEFENSIVE = /^(?:shield wall|last stand|shield block|holy shield|barkskin|frenzied regeneration|survival instincts|divine shield|divine protection|evasion|gift of life)$/iu;

const Amount = Schema.Finite;

const Maybe = Schema.NullOr(Amount);

const Taken = Schema.Struct({
  tankSeconds: Amount, swings: Amount, takenPerSecond: Maybe, meleePct: Maybe,
  dodgePct: Maybe, parryPct: Maybe, missPct: Maybe, blockPct: Maybe, crits: Maybe, critPct: Maybe, crushPct: Maybe,
  abilities: Schema.Array(Schema.Struct({ name: Schema.String, melee: Schema.Boolean, amount: Amount })),
});

type Taken = typeof Taken.Type;

const Hurt = Schema.Struct({ at: Amount, ability: Schema.String, amount: Amount, healthPct: Maybe, kind: Schema.NullOr(Schema.Literals(["critical", "crushing", "blocked", "dodge", "parry", "miss"])) });

export const TankSheet = Schema.Struct({
  ...Sheet.fields,
  role: Schema.Literal("tank"),
  taken: Schema.NullOr(Taken),
  lastHits: Schema.NullOr(Schema.Array(Schema.Struct({ at: Amount, hits: Schema.Array(Hurt) }))),
});

export type TankSheet = typeof TankSheet.Type;

export interface Blow {
  readonly at: number;
  readonly enemy: "boss" | "add" | null;
  readonly id: number;
  readonly ability: string;
  readonly hitType: number | null;
  readonly amount: number;
  readonly healthPct: number | null;
}

function tankingSpans(swings: readonly Blow[]): (readonly [number, number])[] {
  return swings.map((swing, index) => {
    const gapTo = (swings[index + 1]?.at ?? Infinity) - swing.at;

    return [swing.at, swing.at + (gapTo <= SWING_GAP ? gapTo : SWING_SECONDS)] as const;
  });
}

export function takenOf(blows: readonly Blow[], seconds: number): Taken | null {
  const enemy = blows.filter(blow => blow.enemy !== null).sort((a, b) => a.at - b.at);

  if (enemy.length === 0) return null;
  const swings = enemy.filter(blow => blow.enemy === "boss" && blow.id === MELEE);
  const spans = tankingSpans(swings);
  const tankSeconds = round(sum(spans.map(([from, to]) => Math.max(0, Math.min(to, seconds) - from))));
  const inside = enemy.filter(blow => spans.some(([from, to]) => blow.at >= from && blow.at <= to));
  const understood = swings.every(blow => blow.hitType !== null && KNOWN_HITS.has(blow.hitType));
  const tries = swings.filter(blow => blow.hitType !== IMMUNE);
  const count = (...types: readonly number[]): number => tries.filter(blow => blow.hitType !== null && types.includes(blow.hitType)).length;
  const shareOf = (...types: readonly number[]): number | null => understood ? percent(count(...types), tries.length) : null;
  const total = sum(inside.map(blow => blow.amount));
  const byName = new Map<string, { name: string; melee: boolean; amount: number }>();

  for (const blow of inside) byName.set(blow.ability, { name: blow.ability, melee: blow.id === MELEE, amount: (byName.get(blow.ability)?.amount ?? 0) + blow.amount });

  return {
    tankSeconds,
    swings: swings.length,
    takenPerSecond: tankSeconds < MIN_TANK_SECONDS ? null : round(total / tankSeconds),
    meleePct: percent(sum(inside.flatMap(blow => blow.id === MELEE ? [blow.amount] : [])), total),
    dodgePct: shareOf(DODGE),
    parryPct: shareOf(PARRY),
    missPct: shareOf(MISS),
    blockPct: shareOf(BLOCK, BLOCKED_CRIT),
    crits: understood && swings.length > 0 ? count(CRIT, BLOCKED_CRIT) : null,
    critPct: shareOf(CRIT, BLOCKED_CRIT),
    crushPct: shareOf(CRUSH),
    abilities: [...byName.values()].sort((a, b) => b.amount - a.amount).slice(0, 10),
  };
}

function lastHitsOf(blows: readonly Blow[], deaths: readonly number[]): NonNullable<TankSheet["lastHits"]> {
  return [...deaths].sort((a, b) => a - b).slice(0, MAX_DEATHS).map(at => ({
    at: round(at),
    hits: blows.filter(blow => blow.at >= at - DEATH_SECONDS && blow.at <= at + 0.5).sort((a, b) => a.at - b.at).slice(-DEATH_HITS)
      .map(blow => ({ at: blow.at, ability: blow.ability, amount: blow.amount, healthPct: blow.healthPct === null ? null : round(blow.healthPct), kind: KINDS.get(blow.hitType ?? -1) ?? null })),
  }));
}

export function tankSheetOf(play: Play, blows: readonly Blow[] | null): TankSheet {
  const sheet = sheetOf({ ...play, hits: [] });
  const taken = blows === null ? null : takenOf(blows, play.seconds);

  return {
    ...sheet,
    role: "tank",
    perSecond: taken === null || blows === null ? null : perSecondOf(blows, play.seconds),
    targets: null,
    switches: null,
    idle: null,
    executeAt: null,
    taken,
    lastHits: blows === null || taken === null || play.deaths === null ? null : lastHitsOf(blows, play.deaths),
  };
}

const numbersOf = (sheet: TankSheet): TankNumbers => ({
  dps: sheet.dps,
  tankSeconds: sheet.taken?.tankSeconds ?? null,
  tankPct: sheet.taken === null ? null : percent(sheet.taken.tankSeconds, sheet.seconds),
  takenPerSecond: sheet.taken?.takenPerSecond ?? null,
  meleePct: sheet.taken?.meleePct ?? null,
  dodgePct: sheet.taken?.dodgePct ?? null,
  parryPct: sheet.taken?.parryPct ?? null,
  missPct: sheet.taken?.missPct ?? null,
  blockPct: sheet.taken?.blockPct ?? null,
  crits: sheet.taken?.crits ?? null,
  critPct: sheet.taken?.critPct ?? null,
  crushPct: sheet.taken?.crushPct ?? null,
  itemLevel: sheet.itemLevel,
  activePct: sheet.activePct,
  diedAt: sheet.diedAt,
  deadSeconds: sheet.deadSeconds,
});

function averageOf(refs: readonly TankSheet[]): TankNumbers | null {
  if (refs.length === 0) return null;
  const all = refs.map(numbersOf);
  const of = (key: keyof TankNumbers): number | null => mean(all.map(numbers => numbers[key]));

  return {
    dps: of("dps") ?? 0, tankSeconds: of("tankSeconds"), tankPct: of("tankPct"), takenPerSecond: of("takenPerSecond"), meleePct: of("meleePct"),
    dodgePct: of("dodgePct"), parryPct: of("parryPct"), missPct: of("missPct"), blockPct: of("blockPct"), crits: of("crits"), critPct: of("critPct"), crushPct: of("crushPct"),
    itemLevel: of("itemLevel"), activePct: of("activePct"), diedAt: of("diedAt"), deadSeconds: of("deadSeconds"),
  };
}

function incomingOf(you: TankSheet, refs: readonly TankSheet[]): IncomingLine[] | null {
  if (you.taken === null) return null;
  const all = [you, ...refs].flatMap(sheet => sheet.taken?.abilities ?? []);

  const lineOf = (sheet: TankSheet, name: string) => {
    const { taken } = sheet;
    const amount = taken?.abilities.find(ability => ability.name === name)?.amount ?? 0;

    return taken === null || taken.tankSeconds < MIN_TANK_SECONDS ? { sharePct: null, perSecond: null } : { sharePct: percent(amount, sum(taken.abilities.map(ability => ability.amount))), perSecond: round(amount / taken.tankSeconds) };
  };

  return [...new Map(all.map(ability => [ability.name, ability.melee] as const))].map(([ability, melee]) => {
    const mine = lineOf(you, ability);
    const theirs = refs.map(sheet => lineOf(sheet, ability));

    return { ability, melee, sharePct: { you: mine.sharePct, ref: mean(theirs.map(line => line.sharePct)) }, perSecond: { you: mine.perSecond, ref: mean(theirs.map(line => line.perSecond)) } };
  }).sort((a, b) => Math.max(b.perSecond.you ?? 0, b.perSecond.ref ?? 0) - Math.max(a.perSecond.you ?? 0, a.perSecond.ref ?? 0) || a.ability.localeCompare(b.ability)).slice(0, 8);
}

function castsOf(you: TankSheet, refs: readonly TankSheet[]): CastLine[] | null {
  if (you.casts === null) return null;
  const names = [...new Set([you, ...refs].flatMap(sheet => sheet.casts?.flatMap(cast => consumableKind(cast.name, null) === null ? [cast.name] : []) ?? []))];

  const perMinute = (sheet: TankSheet, name: string): number | null => {
    const alive = aliveOf(sheet.seconds, sheet.deadSeconds);

    return sheet.casts === null || alive === null ? null : round(sheet.casts.filter(cast => cast.name === name).length / alive * 60);
  };

  return names.map(ability => ({ ability, perMinute: { you: perMinute(you, ability), ref: mean(refs.map(sheet => perMinute(sheet, ability))) } }))
    .sort((a, b) => Math.max(b.perMinute.you ?? 0, b.perMinute.ref ?? 0) - Math.max(a.perMinute.you ?? 0, a.perMinute.ref ?? 0) || a.ability.localeCompare(b.ability)).slice(0, 10);
}

function upAt(buffs: TankSheet["buffs"], name: string, at: number): boolean | null {
  if (buffs === null) return null;
  const bands = buffs.find(aura => aura.name === name)?.bands ?? [];

  if (bands.some(([from, to]) => from <= at && to >= at - 0.5)) return true;

  return bands.length >= BAND_CAP ? null : false;
}

function deathsOf(you: TankSheet, refs: readonly TankSheet[]): DeathWindow[] | null {
  if (you.lastHits === null) return null;
  const names = [...new Set([you, ...refs].flatMap(sheet => sheet.casts?.flatMap(cast => DEFENSIVE.test(cast.name) ? [cast.name] : []) ?? []))].sort((a, b) => a.localeCompare(b));

  return you.lastHits.map(death => ({
    at: death.at,
    hits: death.hits.map(({ at, ...hit }) => ({ secondsBefore: round(Math.max(0, death.at - at)), ...hit })),
    defensives: names.map(name => ({
      name,
      up: upAt(you.buffs, name, death.at),
      usedBefore: you.casts === null ? null : you.casts.filter(cast => cast.name === name && cast.at <= death.at).length,
    })),
  }));
}

function tankGaps(you: TankNumbers, ref: TankNumbers | null, comparable: boolean): Gap[] {
  const gaps: Gap[] = [];
  const tanked = (you.tankSeconds ?? 0) >= MIN_TANK_SECONDS;

  if (tanked && you.critPct !== null && you.critPct > 0) gaps.push(gap("critical", "critical hits, % of boss swings", you.critPct, ref?.critPct ?? null));

  if (ref === null) return gaps;

  if (you.deadSeconds !== null && ref.deadSeconds !== null && you.deadSeconds - ref.deadSeconds >= 5) gaps.push(gap("dead", "seconds dead", you.deadSeconds, ref.deadSeconds));

  if (tanked && you.crushPct !== null && ref.crushPct !== null && you.crushPct - ref.crushPct >= 5) gaps.push(gap("crushing", "crushing blows, % of boss swings", you.crushPct, ref.crushPct));

  if (comparable && you.takenPerSecond !== null && ref.takenPerSecond !== null && you.takenPerSecond >= ref.takenPerSecond * 1.1) gaps.push(gap("taken", "damage taken per second as the boss's target", you.takenPerSecond, ref.takenPerSecond));

  return gaps;
}

export function compareTanks(you: TankSheet, refs: readonly TankSheet[]) {
  const { fought, upkeep, extras } = sharedOf(you, refs);
  const own = numbersOf(you);
  const { tankPct } = own;

  const alike = refs.filter(sheet => {
    const theirs = numbersOf(sheet).tankPct;

    return tankPct !== null && theirs !== null && Math.abs(tankPct - theirs) <= COMPARABLE_TANK_PCT;
  });

  const comparable = alike.length > 0;
  const peers = comparable ? alike : refs;
  const reference = averageOf(peers);
  const casts = castsOf(you, peers);
  const debuffs = refs.length === 0 ? null : debuffLines(you, refs);
  const slower = !comparable || casts === null ? [] : casts.flatMap(({ ability, perMinute }) => perMinute.you === null || perMinute.ref === null || perMinute.ref - perMinute.you < 1 ? [] : [gap("ability", `${ability} casts per minute`, perMinute.you, perMinute.ref)]);

  return {
    role: "tank" as const, ...fought, you: own, reference, casts, debuffs, incoming: incomingOf(you, peers), deaths: deathsOf(you, refs),
    gaps: orderGaps([], [...tankGaps(own, reference, comparable), ...slower, ...upkeep(debuffs)]), extras,
  };
}
