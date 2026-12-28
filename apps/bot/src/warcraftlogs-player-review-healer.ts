import * as Schema from "effect/Schema";
import { Mana, type Gap, type HealerNumbers, type SpellLine } from "./capabilities/player-review.ts";
import { aliveOf, deadSpans, gap, mean, orderGaps, overlap, percent, perSecondOf, round, sharedOf, Sheet, sheetOf, sum, type Play, type Span } from "./warcraftlogs-player-review-math.ts";

const LOW_MANA = 0.2;

const LOW_SHARE_GAP = 6;

const RECENT_SECONDS = 15;

const END_SECONDS = 15;

const MANA_POTION = /^(?:restore mana|demonic rune|dark rune)$|(?:mana|rejuvenation) potion/iu;

const DISPEL = /^(?:dispel magic|cleanse|purify|remove (?:lesser )?curse|abolish (?:poison|disease)|cure (?:poison|disease)|purge)$/iu;

const Amount = Schema.Finite;

const Maybe = Schema.NullOr(Amount);

const Spell = Schema.Struct({ id: Schema.Int, name: Schema.String, casts: Maybe, cost: Maybe, manaCost: Maybe, healed: Amount, direct: Amount, over: Amount });

type Spell = typeof Spell.Type;

const Healing = Schema.Struct({ hps: Amount, hpsWhileAlive: Maybe, overhealPct: Maybe, onTanksPct: Maybe, spells: Schema.Array(Spell) });

export const HealerSheet = Schema.Struct({
  ...Sheet.fields,
  role: Schema.Literal("healer"),
  healing: Schema.NullOr(Healing),
  mana: Schema.NullOr(Mana),
  firstPotion: Schema.NullOr(Schema.Struct({ name: Schema.String, at: Amount, manaPct: Maybe })),
  dispelCasts: Maybe,
});

export type HealerSheet = typeof HealerSheet.Type;

export interface Heal {
  readonly at: number;
  readonly target: number | null;
  readonly id: number;
  readonly amount: number;
  readonly overheal: number;
  readonly absorbed: boolean;
}

export interface ManaCast {
  readonly at: number;
  readonly id: number;
  readonly name: string;
  readonly mana: { readonly amount: number; readonly max: number; readonly cost: number | null } | null;
}

interface Reading {
  readonly at: number;
  readonly before: number;
  readonly after: number;
}

const readingsOf = (casts: readonly ManaCast[]): Reading[] => casts.flatMap(({ at, mana }) =>
  mana === null || mana.max <= 0 ? [] : [{ at, before: mana.amount / mana.max, after: Math.max(0, mana.amount - (mana.cost ?? 0)) / mana.max }]);

function lowSeconds(readings: readonly Reading[], dead: readonly Span[]): number {
  return sum(readings.slice(1).map((next, index) => {
    const last = readings[index];

    if (last === undefined || dead.some(span => overlap(span, [last.at, next.at]) > 0)) return 0;
    const [low, high] = [Math.min(last.after, next.before), Math.max(last.after, next.before)];
    const share = high < LOW_MANA ? 1 : low >= LOW_MANA ? 0 : (LOW_MANA - low) / (high - low);

    return (next.at - last.at) * share;
  }));
}

export function manaOf(casts: readonly ManaCast[], seconds: number, dead: readonly Span[] | null): Mana | null {
  const readings = readingsOf(casts);
  const low = [...readings].sort((a, b) => a.after - b.after)[0];
  const last = readings.at(-1);

  if (low === undefined || last === undefined) return null;
  const costs = casts.flatMap(cast => cast.mana?.cost == null ? [] : [cast.mana.cost]);
  const under = readings.find(reading => reading.after < LOW_MANA);
  const atEnd = dead !== null && seconds - last.at <= END_SECONDS && !dead.some(span => span[1] >= seconds);

  return {
    endPct: atEnd ? round(last.after * 100) : null,
    lowPct: round(low.after * 100),
    lowAt: round(low.at),
    under20At: under === undefined ? null : round(under.at),
    secondsUnder20: dead === null ? null : round(lowSeconds(readings, dead)),
    spent: costs.length === 0 ? null : sum(costs),
  };
}

function firstPotion(casts: readonly ManaCast[]): HealerSheet["firstPotion"] {
  const potion = casts.find(cast => cast.at > 1 && MANA_POTION.test(cast.name));

  if (potion === undefined) return null;
  const last = readingsOf(casts.slice(0, casts.indexOf(potion))).at(-1);
  const pct = readingsOf([potion])[0]?.before ?? (last !== undefined && potion.at - last.at <= RECENT_SECONDS ? last.after : undefined);

  return { name: potion.name, at: round(potion.at), manaPct: pct === undefined ? null : round(pct * 100) };
}

function spellsOf(heals: readonly Heal[], casts: readonly ManaCast[] | null, names: ReadonlyMap<number, string>): Spell[] {
  const ids = new Set([...heals.map(heal => heal.id), ...casts?.map(cast => cast.id) ?? []]);

  return [...ids].map(id => {
    const mine = heals.filter(heal => heal.id === id);
    const direct = mine.filter(heal => !heal.absorbed);
    const made = casts?.filter(cast => cast.id === id) ?? null;
    const costs = made?.flatMap(cast => cast.mana?.cost ? [cast.mana.cost] : []) ?? [];
    const usual = [...costs].sort((a, b) => costs.filter(cost => cost === b).length - costs.filter(cost => cost === a).length)[0];

    return {
      id,
      name: names.get(id) ?? `Spell ${id}`,
      casts: made === null ? null : made.length,
      cost: costs.length === 0 || made?.some(cast => cast.mana === null) === true ? null : sum(costs),
      manaCost: usual ?? null,
      healed: sum(mine.map(heal => heal.amount)),
      direct: sum(direct.map(heal => heal.amount)),
      over: sum(direct.map(heal => heal.overheal)),
    };
  });
}

interface HealerReads {
  readonly heals: readonly Heal[] | null;
  readonly casts: readonly ManaCast[] | null;
  readonly names: ReadonlyMap<number, string>;
  readonly tanks: ReadonlySet<number> | null;
  readonly healingActiveSeconds: number | null;
}

export function healerSheetOf(play: Play, { heals, casts, names, tanks, healingActiveSeconds }: HealerReads): HealerSheet {
  const sheet = sheetOf({ ...play, hits: [] });
  const dead = play.deaths === null || casts === null ? null : deadSpans(play.deaths, casts.map(cast => cast.at), play.seconds);
  const alive = aliveOf(sheet.seconds, sheet.deadSeconds);
  const healed = sum(heals?.map(heal => heal.amount) ?? []);
  const over = sum(heals?.map(heal => heal.overheal) ?? []);

  return {
    ...sheet,
    role: "healer",
    perSecond: heals === null || heals.length === 0 ? null : perSecondOf(heals, play.seconds),
    targets: null,
    switches: null,
    idle: null,
    executeAt: null,
    activePct: healingActiveSeconds === null || alive === null || sheet.diedAt !== null ? null : Math.min(100, round(healingActiveSeconds / alive * 100)),
    healing: heals === null || heals.length === 0 ? null : {
      hps: round(healed / play.seconds),
      hpsWhileAlive: dead === null || alive === null ? null : round(sum(heals.flatMap(heal => dead.some(([from, to]) => heal.at > from && heal.at <= to) ? [] : [heal.amount])) / alive),
      overhealPct: percent(over, sum(heals.flatMap(heal => heal.absorbed ? [] : [heal.amount])) + over),
      onTanksPct: tanks === null ? null : percent(sum(heals.flatMap(heal => heal.target !== null && tanks.has(heal.target) ? [heal.amount] : [])), healed),
      spells: spellsOf(heals, casts, names),
    },
    mana: casts === null ? null : manaOf(casts, play.seconds, dead),
    firstPotion: casts === null ? null : firstPotion(casts),
    dispelCasts: casts === null ? null : casts.filter(cast => DISPEL.test(cast.name)).length,
  };
}

const numbersOf = (sheet: HealerSheet): HealerNumbers => ({
  hps: sheet.healing?.hps ?? null,
  hpsWhileAlive: sheet.healing?.hpsWhileAlive ?? null,
  overhealPct: sheet.healing?.overhealPct ?? null,
  onTanksPct: sheet.healing?.onTanksPct ?? null,
  dispelCasts: sheet.dispelCasts,
  itemLevel: sheet.itemLevel,
  activePct: sheet.activePct,
  diedAt: sheet.diedAt,
  deadSeconds: sheet.deadSeconds,
  mana: sheet.mana,
  firstPotion: sheet.firstPotion,
});

function averageOf(refs: readonly HealerSheet[]): HealerNumbers | null {
  if (refs.length === 0) return null;
  const all = refs.map(numbersOf);
  const of = (pick: (numbers: HealerNumbers) => number | null | undefined): number | null => mean(all.map(numbers => pick(numbers) ?? null));
  const lowPct = of(numbers => numbers.mana?.lowPct);
  const lowAt = of(numbers => numbers.mana?.lowAt);

  return {
    hps: of(numbers => numbers.hps),
    hpsWhileAlive: of(numbers => numbers.hpsWhileAlive),
    overhealPct: of(numbers => numbers.overhealPct),
    onTanksPct: of(numbers => numbers.onTanksPct),
    dispelCasts: of(numbers => numbers.dispelCasts),
    itemLevel: of(numbers => numbers.itemLevel),
    activePct: of(numbers => numbers.activePct),
    diedAt: of(numbers => numbers.diedAt),
    deadSeconds: of(numbers => numbers.deadSeconds),
    mana: lowPct === null || lowAt === null ? null : { lowPct, lowAt, under20At: of(numbers => numbers.mana?.under20At), endPct: of(numbers => numbers.mana?.endPct), secondsUnder20: of(numbers => numbers.mana?.secondsUnder20), spent: of(numbers => numbers.mana?.spent) },
    firstPotion: null,
  };
}

function spellLine(sheet: HealerSheet, id: number, cast: boolean) {
  const { healing } = sheet;

  if (healing === null) return { sharePct: null, perMinute: null, healPerCast: null, overhealPct: null, healPerMana: null };
  const spell = healing.spells.find(item => item.id === id);
  const alive = aliveOf(sheet.seconds, sheet.deadSeconds);
  const healed = spell?.healed ?? 0;

  return {
    sharePct: percent(healed, sum(healing.spells.map(item => item.healed))),
    perMinute: !cast || sheet.casts === null || alive === null ? null : round((spell?.casts ?? 0) / alive * 60),
    healPerCast: spell?.casts ? Math.round(healed / spell.casts) : null,
    overhealPct: spell === undefined ? null : percent(spell.over, spell.direct + spell.over),
    healPerMana: spell?.cost ? round(healed / spell.cost) : null,
  };
}

function spellLines(you: HealerSheet, refs: readonly HealerSheet[]): SpellLine[] | null {
  if (you.healing === null) return null;
  const spells = [you, ...refs].flatMap(sheet => sheet.healing?.spells ?? []);
  const ids = [...new Set(spells.flatMap(spell => spell.healed > 0 || spell.over > 0 ? [spell.id] : []))];

  return ids.map(id => {
    const same = spells.filter(spell => spell.id === id);
    const cast = same.some(spell => (spell.casts ?? 0) > 0);
    const mine = spellLine(you, id, cast);
    const theirs = refs.map(sheet => spellLine(sheet, id, cast));
    const pair = (key: keyof typeof mine) => ({ you: mine[key], ref: mean(theirs.map(line => line[key])) });

    return { ability: same[0]?.name ?? "", id, manaCost: same.find(spell => spell.manaCost !== null)?.manaCost ?? null, sharePct: pair("sharePct"), perMinute: pair("perMinute"), healPerCast: pair("healPerCast"), overhealPct: pair("overhealPct"), healPerMana: pair("healPerMana") };
  }).sort((a, b) => Math.max(b.sharePct.you ?? 0, b.sharePct.ref ?? 0) - Math.max(a.sharePct.you ?? 0, a.sharePct.ref ?? 0) || a.id - b.id).slice(0, 10);
}

function lowShareOf(sheet: HealerSheet): number | null {
  const low = sheet.mana?.secondsUnder20;
  const alive = aliveOf(sheet.seconds, sheet.deadSeconds);

  return low == null || alive === null || sheet.diedAt !== null ? null : percent(low, alive);
}

function healerGaps(you: HealerNumbers, ref: HealerNumbers, kill: boolean): Gap[] {
  const over = (area: Gap["area"], what: string, mine: number | null | undefined, theirs: number | null | undefined, by: number): Gap[] =>
    mine == null || theirs == null || mine - theirs < by ? [] : [gap(area, what, mine, theirs)];

  return [
    ...over("dead", "seconds dead", you.deadSeconds, ref.deadSeconds, 5),
    ...over("overheal", "overheal %", you.overhealPct, ref.overhealPct, 10),
    ...kill ? over("mana", "mana % left at the end", you.mana?.endPct, ref.mana?.endPct, 20) : [],
  ];
}

export function compareHealers(you: HealerSheet, refs: readonly HealerSheet[], kill: boolean) {
  const { fought, upkeep, extras } = sharedOf(you, refs);
  const own = numbersOf(you);
  const reference = averageOf(refs);
  const [low, refLow] = [lowShareOf(you), mean(refs.map(lowShareOf))];
  const drained = low === null || refLow === null || low - refLow < LOW_SHARE_GAP ? [] : [gap("mana", "% of the fight under 20 % mana", low, refLow)];

  return { role: "healer" as const, ...fought, you: own, reference, spells: spellLines(you, refs), gaps: orderGaps([], [...reference === null ? [] : healerGaps(own, reference, kill), ...drained, ...upkeep(null)]), extras };
}
