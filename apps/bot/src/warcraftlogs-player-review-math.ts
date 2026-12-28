import * as Schema from "effect/Schema";
import { Numbers, type AbilityLine, type BuffLine, type BuffWindow, type Consumable, type ConsumableKind, type CooldownLine, type DebuffLine, type Gap, type Missing, type ReviewRole } from "./capabilities/player-review.ts";
import { enchantName, Kit } from "./warcraftlogs-build.ts";

export const BAND_CAP = 100;

const IDLE_SECONDS = 5;

const LATE_HIT_SECONDS = 3;

const PHASE_SECONDS = 30;

const SHARED_COOLDOWN_SECONDS = 120;

const Text = Schema.String;

const Amount = Schema.Finite;

const Maybe = Schema.NullOr(Amount);

const Aura = Schema.Struct({ name: Text, icon: Schema.NullOr(Text), pct: Amount, bands: Schema.Array(Schema.Tuple([Amount, Amount])) });

const Ability = Schema.Struct({ name: Text, pet: Schema.Boolean, damage: Amount, landed: Amount, crits: Amount, misses: Amount, glancing: Amount });

export const Sheet = Schema.Struct({
  role: Schema.Literals(["damage", "healer", "tank"]),
  seconds: Amount, dps: Amount, itemLevel: Maybe, activePct: Maybe,
  abilities: Schema.NullOr(Schema.Array(Ability)),
  casts: Schema.NullOr(Schema.Array(Schema.Struct({ name: Text, at: Amount }))),
  perSecond: Schema.NullOr(Schema.Array(Amount)),
  targets: Schema.NullOr(Schema.Array(Schema.Struct({ name: Text, damage: Amount }))),
  switches: Numbers.fields.switches,
  idle: Numbers.fields.longestIdle,
  diedAt: Maybe, deadSeconds: Maybe, executeAt: Maybe,
  buffs: Schema.NullOr(Schema.Array(Aura)),
  pulledWith: Schema.NullOr(Schema.Array(Schema.Struct({ name: Text, icon: Schema.NullOr(Text) }))),
  weapon: Schema.NullOr(Schema.Struct({ mainHand: Maybe, offHand: Maybe })),
  kit: Schema.NullOr(Kit),
  struck: Schema.NullOr(Schema.Array(Schema.Struct({ name: Text, damage: Amount, hits: Amount }))),
  debuffs: Schema.NullOr(Schema.Array(Schema.Struct({ name: Text, pct: Amount }))),
});

export type Sheet = typeof Sheet.Type;

type Aura = typeof Aura.Type;

export type Ability = typeof Ability.Type;

export interface Cast {
  readonly name: string;
  readonly at: number;
}

export interface Hit {
  readonly at: number;
  readonly target: string;
  readonly name: string;
  readonly boss: boolean;
  readonly amount: number;
  readonly tick: boolean;
  readonly area: boolean;
  readonly healthPct: number | null;
}

export interface Play {
  readonly role: ReviewRole;
  readonly seconds: number;
  readonly total: number;
  readonly activeSeconds: number | null;
  readonly itemLevel: number | null;
  readonly abilities: readonly Ability[] | null;
  readonly casts: readonly Cast[] | null;
  readonly hardCasts: boolean;
  readonly hits: readonly Hit[] | null;
  readonly deaths: readonly number[] | null;
  readonly buffs: readonly Aura[] | null;
  readonly pulledWith: Sheet["pulledWith"];
  readonly weapon: Sheet["weapon"];
  readonly kit: Sheet["kit"];
  readonly struck: Sheet["struck"];
  readonly debuffs: Sheet["debuffs"];
}

export const round = (value: number): number => Math.round(value * 10) / 10;

export const mean = (values: readonly (number | null)[]): number | null => {
  const known = values.flatMap(value => value === null ? [] : [value]);

  return known.length === 0 ? null : round(known.reduce((total, value) => total + value, 0) / known.length);
};

export const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

export const percent = (part: number, whole: number): number | null => whole <= 0 ? null : round(part / whole * 100);

export const aliveOf = (seconds: number, deadSeconds: number | null): number | null => deadSeconds === null || seconds - deadSeconds < 1 ? null : seconds - deadSeconds;

export type Span = readonly [number, number];

export const overlap = (a: Span, b: Span): number => Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]));

export function deadSpans(deaths: readonly number[], activity: readonly number[] | null, seconds: number): Span[] | null {
  const spans: Span[] = [];

  for (const at of [...deaths].sort((a, b) => a - b)) {
    if (at < (spans.at(-1)?.[1] ?? 0)) continue;

    if (activity === null) return null;
    spans.push([at, activity.find(time => time > at + LATE_HIT_SECONDS) ?? seconds]);
  }

  return spans;
}

function idleGaps(activity: readonly number[], dead: readonly Span[], seconds: number): NonNullable<Sheet["idle"]> {
  const points = [0, ...activity, seconds];

  return points.slice(1).flatMap((end, index) => {
    const start = points[index] ?? 0;
    const idle = end - start - sum(dead.map(span => overlap(span, [start, end])));

    return idle > IDLE_SECONDS ? [{ at: Math.round(start), seconds: round(idle) }] : [];
  }).sort((a, b) => b.seconds - a.seconds).slice(0, 3);
}

function switchesOf(hits: readonly Hit[], dead: readonly Span[]): NonNullable<Sheet["switches"]> {
  const single = hits.filter(hit => !hit.tick && !hit.area);

  const gaps = single.slice(1).flatMap((hit, index) => {
    const before = single[index];

    if (before === undefined || before.target === hit.target) return [];
    const gap = hit.at - before.at;

    return gap > PHASE_SECONDS || dead.some(span => overlap(span, [before.at, hit.at]) > 0) ? [] : [gap];
  });

  return { count: gaps.length, averageSeconds: gaps.length === 0 ? null : round(sum(gaps) / gaps.length) };
}

function targetsOf(hits: readonly Hit[]): NonNullable<Sheet["targets"]> {
  const damage = new Map<string, number>();

  for (const hit of hits) damage.set(hit.name, (damage.get(hit.name) ?? 0) + hit.amount);

  return [...damage].map(([name, value]) => ({ name, damage: value })).sort((a, b) => b.damage - a.damage);
}

export function perSecondOf(hits: readonly { readonly at: number; readonly amount: number }[], seconds: number): number[] {
  const buckets = Array.from({ length: Math.ceil(seconds) }, () => 0);

  for (const hit of hits) {
    const index = Math.min(buckets.length - 1, Math.max(0, Math.floor(hit.at)));
    buckets[index] = (buckets[index] ?? 0) + Math.round(hit.amount);
  }

  return buckets;
}

export interface AuraEvent {
  readonly name: string;
  readonly target: string;
  readonly change: "apply" | "held" | "remove";
  readonly at: number;
}

export const SHARED_DEBUFF = /^(?:sunder armor|expose armor|faerie fire.*|demoralizing (?:shout|roar)|thunder clap|hunter's mark|judgement of .+|curse of (?:the elements|shadow|recklessness|weakness|tongues)|winter's chill|(?:fire|shadow) vulnerability|shadow weaving)$/iu;

export function coveredPct(spans: readonly Span[], seconds: number): number {
  let covered = 0;
  let until = 0;

  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    covered += Math.max(0, Math.min(to, seconds) - Math.max(from, until));
    until = Math.max(until, to);
  }

  return Math.min(100, Math.round(covered / seconds * 100));
}

export function uptimesOf(events: readonly AuraEvent[], seconds: number): NonNullable<Sheet["debuffs"]> {
  const open = new Map<string, { readonly name: string; readonly from: number }>();
  const spans = new Map<string, Span[]>();
  const seen = new Set<string>();
  const add = (name: string, span: Span): void => void spans.set(name, [...spans.get(name) ?? [], span]);

  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    const key = `${event.name}@${event.target}`;
    const from = open.get(key)?.from ?? (seen.has(key) || event.change === "apply" ? event.at : 0);
    seen.add(key);

    if (event.change !== "remove") {
      open.set(key, { name: event.name, from });
      continue;
    }

    add(event.name, [from, event.at]);
    open.delete(key);
  }

  for (const held of open.values()) add(held.name, [held.from, seconds]);

  return [...spans].map(([name, list]) => ({ name, pct: coveredPct(list, seconds) })).sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name));
}

export function onPlayer(buffs: Play["buffs"], pulledWith: Play["pulledWith"]): Play["buffs"] {
  if (buffs === null || pulledWith === null || pulledWith.length === 0) return buffs;

  return buffs.some(aura => pulledWith.some(item => item.name === aura.name)) ? buffs : null;
}

export function sheetOf(play: Play): Sheet {
  const { seconds, casts, hits, deaths } = play;
  const activity = casts === null || hits === null ? null : [...casts.map(cast => cast.at), ...hits.flatMap(hit => hit.tick ? [] : [hit.at])].sort((a, b) => a - b);
  const dead = deaths === null ? null : deadSpans(deaths, activity, seconds);
  const deadSeconds = dead === null ? null : round(sum(dead.map(span => span[1] - span[0])));
  const alive = aliveOf(seconds, deadSeconds);

  return {
    role: play.role,
    seconds: round(seconds),
    dps: round(play.total / seconds),
    itemLevel: play.itemLevel,
    activePct: play.activeSeconds === null || alive === null ? null : Math.min(100, round(play.activeSeconds / alive * 100)),
    abilities: play.abilities,
    casts,
    perSecond: hits === null ? null : perSecondOf(hits, seconds),
    targets: hits === null ? null : targetsOf(hits),
    switches: hits === null || dead === null ? null : switchesOf(hits, dead),
    idle: activity === null || dead === null || play.hardCasts ? null : idleGaps(activity, dead, seconds),
    diedAt: deaths?.[0] === undefined ? null : round(Math.min(...deaths)),
    deadSeconds,
    executeAt: hits?.find(hit => hit.boss && hit.healthPct !== null && hit.healthPct <= 20)?.at ?? null,
    buffs: play.buffs,
    pulledWith: play.pulledWith,
    weapon: play.weapon,
    kit: play.kit,
    struck: play.struck,
    debuffs: play.debuffs,
  };
}

const KINDS: readonly (readonly [ConsumableKind, RegExp])[] = [
  ["flask", /^flask\b|^supreme power$|^distilled wisdom$/iu],
  ["food", /well fed$|^food$|^drink$|rumsey rum|gordok green grog|dumplings|runn tum tuber|sagefish|nightfin|blessed sunfruit|squid/iu],
  ["rune", /^(?:demonic|dark) rune$/iu],
  ["drums", /\bdrums of\b/iu],
  ["engineering", /dynamite|sapper charge|grenade|\bbomb\b|explosive sheep/iu],
  ["scroll", /^scroll of|^(?:agility|strength|intellect|spirit|stamina|armor)$/iu],
  ["health", /healing potion|healthstone/iu],
  ["potion", /potion|^mighty rage$|^great rage$|^restore mana$|^free action$|^invulnerability$|^(?:greater )?stoneshield$/iu],
  ["elixir", /elixir|^juju |firewater|mongoose|^rage of ages$|^strike of the scorpok$|^mageblood|spirit of zanza|^mana regeneration$|^greater armor$|^health ii$|^gift of arthas$/iu],
];

export function consumableKind(name: string, icon: string | null): ConsumableKind | null {
  const named = KINDS.find(([, pattern]) => pattern.test(name))?.[0];

  if (named !== undefined) return named;

  if (icon?.startsWith("inv_potion") === true) return "elixir";

  return icon?.includes("misc_food") === true ? "food" : null;
}

const ON_USE: ReadonlySet<ConsumableKind> = new Set(["potion", "rune", "drums", "engineering", "health"]);

const LUST = /^(?:bloodlust|heroism|time warp)$/iu;

const EXTERNAL = /^(?:power infusion|innervate|unholy frenzy|tricks of the trade)$/iu;

export function consumablesOf(sheet: Sheet): Consumable[] | null {
  const { buffs, casts, pulledWith } = sheet;

  if (casts === null || (buffs === null && pulledWith === null)) return null;
  const names = new Map<string, ConsumableKind>();

  for (const item of [...buffs ?? [], ...pulledWith ?? [], ...casts.map(cast => ({ name: cast.name, icon: null }))]) {
    const kind = consumableKind(item.name, item.icon);

    if (kind !== null && (kind !== "health" || sheet.role === "tank")) names.set(item.name, names.get(item.name) ?? kind);
  }

  return [...names].map(([name, kind]) => {
    const aura = buffs?.find(item => item.name === name);
    const atPull = pulledWith?.some(item => item.name === name) === true || (aura?.bands.some(band => band[0] <= 1) ?? false);
    const uptimePct = aura?.pct ?? null;

    if (!ON_USE.has(kind)) return { name, kind, uses: null, at: null, uptimePct, atPull };
    const cast = casts.filter(item => item.name === name).map(item => item.at);
    const seen = cast.length > 0 ? cast : (aura?.bands ?? []).flatMap(band => band[0] > 1 ? [band[0]] : []);
    const at = atPull && !seen.some(time => time <= 2) ? [0, ...seen] : seen;

    return { name, kind, uses: at.length, at: at.map(round), uptimePct, atPull };
  }).sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

const externalsOf = (sheet: Sheet): string[] | null => sheet.buffs === null ? null : sheet.buffs.flatMap(aura => EXTERNAL.test(aura.name) ? [aura.name] : []);

function castNames(sheets: readonly Sheet[]): ReadonlySet<string> {
  return new Set(sheets.flatMap(sheet => sheet.casts?.map(cast => cast.name) ?? []));
}

function cooldownNames(sheets: readonly Sheet[]): string[] {
  const names = new Set<string>();
  const passive = new Set(sheets.flatMap(sheet => sheet.buffs ?? []).flatMap(aura => aura.pct >= 95 ? [aura.name] : []));

  for (const sheet of sheets) {
    for (const aura of sheet.buffs ?? []) {
      const uses = sheet.casts?.filter(cast => cast.name === aura.name).length ?? 0;

      if (!passive.has(aura.name) && uses > 0 && uses <= Math.ceil(sheet.seconds / 50) + 1 && aura.pct < 60 && consumableKind(aura.name, aura.icon) === null && !LUST.test(aura.name)) names.add(aura.name);
    }
  }

  return [...names].sort((a, b) => a.localeCompare(b)).slice(0, 12);
}

interface Use {
  readonly name: string;
  readonly from: number;
  readonly to: number;
}

function usesOf(sheet: Sheet, cooldowns: readonly string[]): Use[] {
  const consumables = consumablesOf(sheet) ?? [];
  const wanted = new Set([...cooldowns, ...consumables.flatMap(item => ON_USE.has(item.kind) ? [item.name] : [])]);

  return (sheet.buffs ?? []).flatMap(aura => wanted.has(aura.name) || LUST.test(aura.name) ? aura.bands.map(([from, to]) => ({ name: aura.name, from, to })) : [])
    .sort((a, b) => a.from - b.from || a.name.localeCompare(b.name));
}

export function windowsOf(sheet: Sheet, cooldowns: readonly string[]): BuffWindow[] | null {
  if (sheet.buffs === null) return null;
  const uses = usesOf(sheet, cooldowns);
  const { perSecond, casts, executeAt } = sheet;
  const alive = aliveOf(sheet.seconds, sheet.deadSeconds);

  return uses.slice(0, 12).map(use => {
    const seconds = Math.max(1, use.to - use.from);
    const [first, last] = [Math.floor(use.from), Math.min(Math.ceil(use.to), perSecond?.length ?? 0)];
    const width = Math.max(1, last - first);
    const inside = perSecond === null ? null : sum(perSecond.slice(first, last));
    const counts = new Map<string, number>();

    for (const cast of casts ?? []) {
      if (cast.at >= use.from && cast.at <= use.to && cast.name !== use.name) counts.set(cast.name, (counts.get(cast.name) ?? 0) + 1);
    }

    return {
      name: use.name,
      at: round(use.from),
      seconds: round(seconds),
      perSecond: inside === null ? null : round(inside / width),
      restPerSecond: inside === null || perSecond === null || alive === null || alive - width < 1 ? null : round((sum(perSecond) - inside) / (alive - width)),
      casts: casts === null ? null : [...counts].map(([ability, n]) => ({ ability, n })).sort((a, b) => b.n - a.n || a.ability.localeCompare(b.ability)).slice(0, 4),
      with: [...new Set(uses.flatMap(other => other.name !== use.name && overlap([use.from, use.to], [other.from, other.to]) > 0 ? [other.name] : []))].slice(0, 6),
      inExecute: executeAt === null ? null : use.to > executeAt,
    };
  });
}

interface Line {
  readonly sharePct: number | null;
  readonly perMinute: number | null;
  readonly critPct: number | null;
  readonly missPct: number | null;
  readonly glancePct: number | null;
  readonly damage: number | null;
}

const label = (ability: Ability): string => ability.pet ? `Pet: ${ability.name}` : ability.name;

function lineOf(sheet: Sheet, name: string, cast: boolean): Line {
  const { abilities, casts } = sheet;
  const rows = abilities?.filter(ability => label(ability) === name);
  const damage = rows === undefined ? null : sum(rows.map(row => row.damage));
  const landed = sum(rows?.map(row => row.landed) ?? []);
  const tries = landed + sum(rows?.map(row => row.misses) ?? []);
  const glancing = sum(rows?.map(row => row.glancing) ?? []);
  const alive = aliveOf(sheet.seconds, sheet.deadSeconds);

  return {
    damage,
    sharePct: damage === null || abilities === null ? null : percent(damage, sum(abilities.map(row => row.damage))),
    perMinute: !cast || casts === null || alive === null ? null : round(casts.filter(item => item.name === name).length / alive * 60),
    critPct: percent(sum(rows?.map(row => row.crits) ?? []), landed),
    missPct: percent(sum(rows?.map(row => row.misses) ?? []), tries),
    glancePct: glancing === 0 ? null : percent(glancing, tries),
  };
}

function average(lines: readonly Line[]): Line {
  return {
    damage: mean(lines.map(line => line.damage)),
    sharePct: mean(lines.map(line => line.sharePct)),
    perMinute: mean(lines.map(line => line.perMinute)),
    critPct: mean(lines.map(line => line.critPct)),
    missPct: mean(lines.map(line => line.missPct)),
    glancePct: mean(lines.map(line => line.glancePct)),
  };
}

interface Compared {
  readonly name: string;
  readonly you: Line;
  readonly ref: Line;
}

function compareAbilities(you: Sheet, refs: readonly Sheet[]): Compared[] {
  const all = [you, ...refs];
  const cast = castNames(all);
  const names = new Set(all.flatMap(sheet => sheet.abilities?.map(label) ?? []));

  return [...names].map(name => ({ name, you: lineOf(you, name, cast.has(name)), ref: average(refs.map(sheet => lineOf(sheet, name, cast.has(name)))) }))
    .sort((a, b) => Math.max(b.you.sharePct ?? 0, b.ref.sharePct ?? 0) - Math.max(a.you.sharePct ?? 0, a.ref.sharePct ?? 0) || a.name.localeCompare(b.name))
    .slice(0, 10);
}

const abilityLine = ({ name, you, ref }: Compared): AbilityLine => ({
  ability: name,
  sharePct: { you: you.sharePct, ref: ref.sharePct },
  perMinute: { you: you.perMinute, ref: ref.perMinute },
  critPct: { you: you.critPct, ref: ref.critPct },
  missPct: { you: you.missPct, ref: ref.missPct },
  glancePct: { you: you.glancePct, ref: ref.glancePct },
});

const uptimeIn = (auras: readonly { readonly name: string; readonly pct: number }[] | null, name: string): number | null =>
  auras === null ? null : auras.find(aura => aura.name === name)?.pct ?? 0;

const byDifference = <T extends { readonly you: number | null; readonly ref: number | null }>(a: T, b: T): number =>
  Math.abs((b.ref ?? 0) - (b.you ?? 0)) - Math.abs((a.ref ?? 0) - (a.you ?? 0));

function buffLines(you: Sheet, refs: readonly Sheet[], cooldowns: readonly string[]): BuffLine[] | null {
  if (you.buffs === null) return null;
  const all = [you, ...refs];
  const cast = castNames(all);
  const auras = all.flatMap(sheet => sheet.buffs ?? []);
  const names = [...new Set(auras.flatMap(aura => consumableKind(aura.name, aura.icon) === null && !cooldowns.includes(aura.name) ? [aura.name] : []))];

  return names.flatMap(name => {
    const line = { name, kind: cast.has(name) ? "self" as const : "unknown" as const, you: uptimeIn(you.buffs, name), ref: mean(refs.map(sheet => uptimeIn(sheet.buffs, name))) };

    return Math.max(line.you ?? 0, line.ref ?? 0) >= 20 ? [line] : [];
  })
    .sort((a, b) => byDifference(a, b) || a.name.localeCompare(b.name))
    .slice(0, 12);
}

export function debuffLines(you: Sheet, refs: readonly Sheet[]): DebuffLine[] | null {
  if (you.debuffs === null) return null;
  const names = [...new Set([you, ...refs].flatMap(sheet => sheet.debuffs?.map(aura => aura.name) ?? []))];

  return names.map(name => ({ name, you: uptimeIn(you.debuffs, name), ref: mean(refs.map(sheet => uptimeIn(sheet.debuffs, name))) }))
    .sort((a, b) => byDifference(a, b) || a.name.localeCompare(b.name))
    .slice(0, 8);
}

function cooldownUses(sheet: Sheet, name: string, until: number | null) {
  const at = until === null ? undefined : sheet.casts?.filter(cast => cast.name === name && cast.at <= until).map(cast => cast.at);

  return { uses: at === undefined ? null : at.length, firstAt: at?.[0] === undefined ? null : round(at[0]) };
}

function cooldownLines(you: Sheet, refs: readonly Sheet[], names: readonly string[]): CooldownLine[] | null {
  if (you.casts === null) return null;

  const alive = aliveOf(you.seconds, you.deadSeconds);

  return names.map(name => {
    const theirs = refs.map(sheet => cooldownUses(sheet, name, alive));

    return { name, you: cooldownUses(you, name, you.seconds), ref: { uses: mean(theirs.map(use => use.uses)), firstAt: mean(theirs.map(use => use.firstAt)) } };
  });
}

function missingOf(mine: readonly Consumable[], refs: readonly Consumable[][]): Missing[] {
  const have = new Set(mine.map(item => item.name));
  const theirs = refs.flat();
  const names = new Set(theirs.flatMap(item => have.has(item.name) ? [] : [item.name]));

  return [...names].flatMap(name => {
    const rows = theirs.filter(item => item.name === name);
    const kind = rows[0]?.kind;

    return kind === undefined ? [] : [{ name, kind, usedBy: rows.length, of: refs.length, uptimePct: mean(rows.map(row => row.uptimePct)), uses: mean(rows.map(row => row.uses)) }];
  }).sort((a, b) => b.usedBy - a.usedBy || a.name.localeCompare(b.name)).slice(0, 12);
}

function numbersOf(sheet: Sheet): Numbers {
  const damage = sum(sheet.abilities?.map(ability => ability.damage) ?? []);
  const alive = aliveOf(sheet.seconds, sheet.deadSeconds);
  const total = sum(sheet.targets?.map(target => target.damage) ?? []);

  return {
    dps: sheet.dps,
    dpsWhileAlive: alive === null ? null : round(sheet.dps * sheet.seconds / alive),
    itemLevel: sheet.itemLevel,
    activePct: sheet.activePct,
    longestIdle: sheet.idle,
    diedAt: sheet.diedAt,
    deadSeconds: sheet.deadSeconds,
    petPct: sheet.abilities === null ? null : percent(sum(sheet.abilities.flatMap(ability => ability.pet ? [ability.damage] : [])), damage),
    targets: sheet.targets === null ? null : sheet.targets.map(target => ({ name: target.name, sharePct: percent(target.damage, total) ?? 0 })).slice(0, 6),
    switches: sheet.switches,
    executeAt: sheet.executeAt === null ? null : round(sheet.executeAt),
  };
}

function referenceNumbers(refs: readonly Sheet[]): Numbers | null {
  if (refs.length === 0) return null;
  const all = refs.map(numbersOf);
  const names = [...new Set(all.flatMap(item => item.targets?.map(target => target.name) ?? []))];
  const targeted = all.flatMap(item => item.targets === null ? [] : [item.targets]);

  return {
    dps: mean(all.map(item => item.dps)) ?? 0,
    dpsWhileAlive: mean(all.map(item => item.dpsWhileAlive)),
    itemLevel: mean(all.map(item => item.itemLevel)),
    activePct: mean(all.map(item => item.activePct)),
    longestIdle: null,
    diedAt: mean(all.map(item => item.diedAt)),
    deadSeconds: mean(all.map(item => item.deadSeconds)),
    petPct: mean(all.map(item => item.petPct)),
    targets: targeted.length === 0 ? null : names.map(name => ({ name, sharePct: mean(targeted.map(targets => targets.find(target => target.name === name)?.sharePct ?? 0)) ?? 0 })).sort((a, b) => b.sharePct - a.sharePct).slice(0, 6),
    switches: all.every(item => item.switches === null) ? null : { count: mean(all.map(item => item.switches?.count ?? null)) ?? 0, averageSeconds: mean(all.map(item => item.switches?.averageSeconds ?? null)) },
    executeAt: mean(all.map(item => item.executeAt)),
  };
}

export const gap = (area: Gap["area"], what: string, you: number | null, ref: number | null, damagePerSecond: number | null = null): Gap =>
  ({ area, what, you, ref, damagePerSecond: damagePerSecond === null ? null : Math.round(damagePerSecond) });

function timeGaps(you: Numbers, ref: Numbers, sheet: Sheet): Gap[] {
  const gaps: Gap[] = [];
  const rate = you.dpsWhileAlive ?? you.dps;

  if (you.deadSeconds !== null && ref.deadSeconds !== null && you.deadSeconds - ref.deadSeconds >= 5) gaps.push(gap("dead", "seconds dead", you.deadSeconds, ref.deadSeconds, rate * (you.deadSeconds - ref.deadSeconds) / sheet.seconds));

  if (you.activePct !== null && you.activePct > 0 && ref.activePct !== null && ref.activePct - you.activePct >= 5) gaps.push(gap("idle", "active time %", you.activePct, ref.activePct, you.dps * (ref.activePct / you.activePct - 1)));
  const mine = you.switches?.averageSeconds ?? null;
  const theirs = ref.switches?.averageSeconds ?? null;

  if (mine !== null && theirs !== null && mine - theirs >= 0.5) gaps.push(gap("switching", "seconds from one target to the next", mine, theirs, rate * (mine - theirs) * (you.switches?.count ?? 0) / sheet.seconds));

  return gaps;
}

function abilityGaps(you: Numbers, sheet: Sheet, lines: readonly Compared[]): Gap[] {
  return lines.flatMap(({ name, you: mine, ref: theirs }) => {
    const found: Gap[] = [];
    const behind = theirs.perMinute === null || mine.perMinute === null ? 0 : theirs.perMinute - mine.perMinute;

    if (behind >= 0.5 && (theirs.sharePct ?? 0) >= 3 && theirs.perMinute !== null && mine.perMinute !== null && theirs.sharePct !== null) {
      const perCast = mine.perMinute > 0 && mine.damage !== null && mine.damage > 0
        ? mine.damage / (mine.perMinute * sheet.seconds / 60)
        : you.dps * (theirs.sharePct / 100) * 60 / Math.max(theirs.perMinute, 0.1);

      found.push(gap("ability", `${name} casts per minute`, mine.perMinute, theirs.perMinute, perCast * behind / 60));
    }

    if (mine.missPct !== null && theirs.missPct !== null && mine.missPct - theirs.missPct >= 5 && (mine.sharePct ?? 0) >= 10) found.push(gap("miss", `${name} miss, dodge and parry %`, mine.missPct, theirs.missPct, you.dps * (mine.sharePct ?? 0) / 100 * (mine.missPct - theirs.missPct) / (100 - mine.missPct)));

    return found;
  });
}

interface Comparison {
  readonly cooldowns: readonly CooldownLine[] | null;
  readonly buffs: readonly BuffLine[] | null;
  readonly debuffs: readonly DebuffLine[] | null;
  readonly missing: readonly Missing[] | null;
  readonly potionUses: number | null;
  readonly refPotionUses: number | null;
}

function upkeepGaps(found: Comparison): Gap[] {
  const gaps: Gap[] = [];
  const behind = (line: { readonly you: number | null; readonly ref: number | null }): boolean => line.you !== null && line.ref !== null && line.ref - line.you >= 15;

  for (const line of found.cooldowns ?? []) {
    if (line.you.uses !== null && line.ref.uses !== null && line.ref.uses - line.you.uses >= 0.5) gaps.push(gap("cooldown", `${line.name} uses`, line.you.uses, line.ref.uses));
    else if (line.you.firstAt !== null && line.ref.firstAt !== null && line.you.firstAt - line.ref.firstAt >= 15) gaps.push(gap("cooldown", `${line.name} first use, seconds into the fight`, line.you.firstAt, line.ref.firstAt));
  }

  if (found.potionUses !== null && found.refPotionUses !== null && found.refPotionUses - found.potionUses >= 0.5) gaps.push(gap("potion", "combat potions used, against the references in the same time", found.potionUses, found.refPotionUses));

  for (const item of found.missing ?? []) {
    if (item.usedBy * 2 >= item.of) gaps.push(gap("consumable", `${item.name} not seen on you, references that had it`, 0, item.usedBy));
  }

  for (const line of (found.debuffs ?? []).filter(behind)) gaps.push(gap("debuff", `${line.name} uptime % from you`, line.you, line.ref));

  for (const line of (found.buffs ?? []).filter(behind)) gaps.push(gap("buff", `${line.name} uptime %${line.kind === "self" ? " (your own buff)" : ""}`, line.you, line.ref));

  return gaps;
}

const DEAR: ReadonlySet<Gap["area"]> = new Set(["consumable", "potion"]);

export function orderGaps(estimated: readonly Gap[], others: readonly Gap[]): Gap[] {
  const known = estimated.filter(item => item.damagePerSecond !== null && item.damagePerSecond > 0).sort((a, b) => (b.damagePerSecond ?? 0) - (a.damagePerSecond ?? 0));
  const free = others.filter(item => !DEAR.has(item.area));
  const paid = others.filter(item => DEAR.has(item.area));

  return [...known.slice(0, 6), ...free.slice(0, 5), ...paid.slice(0, 4)];
}

const potionsIn = (items: readonly Consumable[], until: number): number =>
  sum(items.map(item => item.kind === "potion" ? item.at?.filter(time => time <= until).length ?? 0 : 0));

export function sharedOf(you: Sheet, refs: readonly Sheet[]) {
  const names = cooldownNames([you, ...refs]);
  const mine = consumablesOf(you);

  const theirs = refs.flatMap(sheet => {
    const items = consumablesOf(sheet);

    return items === null ? [] : [items];
  });

  const missing = mine === null || theirs.length === 0 ? null : missingOf(mine, theirs);
  const potionUses = mine === null ? null : potionsIn(mine, you.seconds);
  const alive = aliveOf(you.seconds, you.deadSeconds);
  const enchanted = refs.flatMap(sheet => sheet.weapon === null ? [] : [sheet.weapon.mainHand === null && sheet.weapon.offHand === null ? 0 : 1]);
  const cooldowns = cooldownLines(you, refs, names);
  const buffs = refs.length === 0 ? null : buffLines(you, refs, names);
  const whole = you.deadSeconds !== null && you.diedAt === null;
  const refPotionUses = alive === null ? null : mean(theirs.map(items => potionsIn(items, alive)));

  return {
    fought: {
      buffs,
      cooldowns,
      consumables: { seen: mine, missing, potionUses, potionsPossible: alive === null ? null : 1 + Math.floor(Math.max(0, alive - 20) / SHARED_COOLDOWN_SECONDS), weaponEnchant: you.weapon === null ? null : { mainHand: enchantName(you.weapon.mainHand), offHand: enchantName(you.weapon.offHand) }, referencesWithWeaponEnchant: refs.length === 0 || enchanted.length < refs.length ? null : sum(enchanted) },
      windows: windowsOf(you, names),
    },
    upkeep: (debuffs: readonly DebuffLine[] | null): Gap[] => refs.length === 0 ? [] : upkeepGaps({ cooldowns, buffs: whole ? buffs : null, debuffs: whole ? debuffs : null, missing, potionUses, refPotionUses }),
    extras: refs.map(sheet => ({ externals: externalsOf(sheet), consumables: consumablesOf(sheet), windows: windowsOf(sheet, names) })),
  };
}

export function compareSheets(you: Sheet, refs: readonly Sheet[]) {
  const { fought, upkeep, extras } = sharedOf(you, refs);
  const lines = compareAbilities(you, refs);
  const own = numbersOf(you);
  const reference = referenceNumbers(refs);
  const debuffs = refs.length === 0 ? null : debuffLines(you, refs);
  const estimated = reference === null ? [] : [...timeGaps(own, reference, you), ...abilityGaps(own, you, lines)];

  return { role: "damage" as const, ...fought, you: own, reference, abilities: lines.map(abilityLine), debuffs, gaps: orderGaps(estimated, upkeep(debuffs)), extras };
}

export interface Ranked {
  readonly code: string;
  readonly fightID: number;
  readonly amount: number;
  readonly seconds: number | null;
  readonly itemLevel: number | null;
  readonly guild: number | null;
}

export function pickRanked<Row extends Ranked>(rows: readonly Row[], you: { readonly dps: number | null; readonly seconds: number; readonly itemLevel: number | null }, ownGuild: number): Row[] {
  const others = rows.filter(row => row.guild !== ownGuild);
  const { dps } = you;
  const clear = dps === null ? others : others.filter(row => row.amount >= dps * 1.15);
  const ahead = dps === null || clear.length > 0 ? clear : others.filter(row => row.amount > dps);
  const unlike = (row: Row): number => (row.seconds === null ? 0.5 : Math.abs(Math.log(row.seconds / you.seconds))) + (row.itemLevel === null || you.itemLevel === null ? 0.5 : Math.abs(row.itemLevel - you.itemLevel) / 15);
  const sorted = [...ahead].sort((a, b) => unlike(a) - unlike(b) || a.amount - b.amount);

  return sorted.filter((row, index) => sorted.findIndex(other => (other.guild ?? other.code) === (row.guild ?? row.code)) === index);
}

const HEALER_SPECS: ReadonlySet<string> = new Set(["Holy", "Restoration", "Discipline"]);

export function roleOf(listed: string | null, spec: string | null): ReviewRole {
  if (listed === "healers") return "healer";

  if (listed === "tanks") return "tank";

  if (listed !== null) return "damage";

  if (spec !== null && HEALER_SPECS.has(spec)) return "healer";

  return spec === "Protection" || spec === "Guardian" || spec === "Warden" ? "tank" : "damage";
}
