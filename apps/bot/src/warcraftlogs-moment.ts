import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Consumable, CooldownLine, Fact, Mana, Moment, ReviewRole, Window } from "./capabilities/player-review.ts";
import { reportUrl, type WclJson } from "./warcraftlogs-client.ts";
import { abilitiesOf, enemyOf, spellNames, type FightRead } from "./warcraftlogs-fight.ts";
import { round, sum, type Sheet } from "./warcraftlogs-player-review-math.ts";
import { plain } from "./warcraftlogs-reads.ts";
import { ask, decodeEvents, note, reportOf, secondsInto, secondsOf, type Context, type Entry, type LogEvent, type Master, type Pull, type Session, type State, type Work } from "./warcraftlogs-review-reads.ts";
import { QUOTA_FIELDS } from "./warcraftlogs-service.ts";

const EVENT_LIMIT = 2_000;

const SHOWN = { casts: 200, buffs: 60, taken: 30, enemyCasts: 60 };

const FACTS = 6;

const STRETCH_SECONDS = 120;

const window = (name: string, kind: string, rest: string): string =>
  `${name}: events(fightIDs: [$pull], dataType: ${kind}, ${rest}startTime: $from, endTime: $to, limit: ${EVENT_LIMIT}) { data nextPageTimestamp }`;

const MOMENT_QUERY = `query ReviewMoment($code: String!, $pull: Int!, $source: Int!, $filter: String!, $from: Float!, $to: Float!) { reportData { report(code: $code) {
  ${window("mine", "Casts", "sourceID: $source, includeResources: true, ")}
  ${window("auras", "Buffs", "filterExpression: $filter, ")}
  ${window("hurt", "DamageTaken", "sourceID: $source, includeResources: true, ")} } } ${QUOTA_FIELDS} }`;

interface Listed<Row> {
  readonly rows: readonly Row[];
  readonly found: number;
  readonly readTo: number | null;
}

function capped<Row extends { readonly at: number }>(state: State, label: string, rows: readonly Row[], limit: number, readTo: number | null, keep: (rows: readonly Row[]) => readonly Row[] = all => all): Listed<Row> {
  if (readTo !== null) note(state, `The ${label} of the window were read only up to second ${readTo}: ${rows.length} events. Say that the rest is not known.`);

  if (rows.length > limit) note(state, `The window has ${rows.length} ${label}, and ${limit} are listed. Say so.`, false);

  return { rows: keep(rows).slice(0, limit).toSorted((a, b) => a.at - b.at), found: rows.length, readTo };
}

interface Page {
  readonly data: readonly LogEvent[];
  readonly readTo: number | null;
}

function pageOf(raw: WclJson | undefined, context: Context): Page | null {
  const page = Option.getOrNull(decodeEvents(raw));

  return page === null ? null : { data: page.data, readTo: page.nextPageTimestamp == null ? null : round(secondsInto(context, page.nextPageTimestamp)) };
}

export interface MomentInput {
  readonly pull: Pull;
  readonly entry: Entry;
  readonly role: ReviewRole;
  readonly sheet: Sheet;
  readonly master: Master | null;
  readonly fight: FightRead;
  readonly reference: { readonly label: string; readonly report: string | null; readonly sheet: Sheet } | null;
}

const MEASURES = { damage: "damage done", healer: "healing done", tank: "damage taken" } as const;

function outputOf({ role, sheet }: MomentInput, { from, to }: Window): Moment["output"] {
  const { perSecond } = sheet;

  if (perSecond === null) return null;
  const inside = sum(perSecond.slice(from, to));
  const outside = sheet.seconds - (to - from);

  return { measures: MEASURES[role], perSecond: round(inside / (to - from)), restPerSecond: sheet.deadSeconds !== 0 || outside < 1 ? null : round((sum(perSecond) - inside) / outside) };
}

function ownLists(state: State, input: MomentInput, master: Master, report: Readonly<Record<string, WclJson>> | null): Pick<Moment, "casts" | "buffs" | "taken"> {
  const { pull: { context }, entry } = input;
  const spells = spellNames(master);
  const players = new Map(context.roster.map(player => [player.id, player.name] as const));
  const npcs = new Map(master.npcs.map(npc => [npc.id, npc.name] as const));
  const nameOf = (event: LogEvent): string => spells.get(event.abilityGameID ?? 0) ?? (event.abilityGameID === 1 ? "Melee" : `Spell ${event.abilityGameID ?? "unknown"}`);
  const at = (event: LogEvent): number => round(secondsInto(context, event.timestamp));
  const [mine, auras, hurt] = [pageOf(report?.["mine"], context), pageOf(report?.["auras"], context), pageOf(report?.["hurt"], context)];

  const casts = mine === null ? null : mine.data.flatMap(event => {
    if (event.type !== "cast" || (event.sourceID != null && event.sourceID !== entry.id)) return [];
    const pool = event.resourceActor === 1 ? event.classResources?.find(item => item.type === 0) : undefined;
    const target = event.targetID == null ? null : players.get(event.targetID) ?? npcs.get(event.targetID) ?? null;

    return [{ at: at(event), ability: nameOf(event), target, manaPct: pool?.amount == null || pool.max == null || pool.max <= 0 ? null : round(pool.amount / pool.max * 100) }];
  });

  const buffs = auras === null ? null : auras.data.flatMap(event => event.targetID !== entry.id || (event.type !== "applybuff" && event.type !== "removebuff") ? [] : [{ at: at(event), buff: nameOf(event), change: event.type === "applybuff" ? "gained" as const : "lost" as const }]);

  const taken = hurt === null ? null : hurt.data.flatMap(event => {
    if (event.type !== "damage" || event.targetID !== entry.id || event.amount == null) return [];
    const health = event.resourceActor === 2 && event.hitPoints != null && event.maxHitPoints != null && event.maxHitPoints > 0 ? round(event.hitPoints / event.maxHitPoints * 100) : null;

    return [{ at: at(event), enemy: event.sourceID == null ? null : npcs.get(event.sourceID) ?? null, ability: nameOf(event), amount: Math.round(event.amount + (event.absorbed ?? 0)), healthPct: health }];
  });

  if (casts === null || buffs === null || taken === null) note(state, "Some of the casts, buffs or hits of the window could not be read. Each missing list is null, not empty.");

  return {
    casts: casts === null ? null : capped(state, "casts", casts, SHOWN.casts, mine?.readTo ?? null),
    buffs: buffs === null ? null : capped(state, "buff changes", buffs, SHOWN.buffs, auras?.readTo ?? null),
    taken: taken === null ? null : capped(state, "hits", taken, SHOWN.taken, hurt?.readTo ?? null, rows => rows.toSorted((a, b) => b.amount - a.amount)),
  };
}

export function readMoment<R>(session: Session<R>, code: string, input: MomentInput, asked: Window): Work<Moment, R> {
  return Effect.gen(function*() {
    const { pull: { context, fight }, entry, master, fight: facts, reference } = input;
    const seconds = secondsOf(context);
    const span = { from: asked.from, to: Math.min(asked.to, Math.ceil(seconds)) };

    if (span.to < asked.to) note(session.state, `The fight ended at second ${round(seconds)}, so the window stops there.`, false);

    const answer = master === null ? null : yield* session.within(ask(session, MOMENT_QUERY, {
      code, pull: fight.id, source: entry.id, filter: `target.name = ${JSON.stringify(entry.name)}`,
      from: context.fight.startTime + span.from * 1_000, to: Math.min(context.fight.endTime, context.fight.startTime + span.to * 1_000),
    }), null);

    const lists = master === null ? { casts: null, buffs: null, taken: null } : ownLists(session.state, input, master, reportOf(answer));
    const names = master === null ? null : spellNames(master);
    const { casts: enemy, castsTo } = facts.enemies;

    const enemyCasts = enemy === null || master === null ? null : enemy.flatMap(([at, source, ability, starts]) =>
      at < span.from || at > span.to ? [] : [{ at, enemy: enemyOf(master, source), ability: names?.get(ability) ?? `Spell ${ability}`, starts }]);

    const present = new Set([...enemyCasts?.map(cast => cast.ability) ?? [], ...lists.taken?.rows.map(hit => hit.ability) ?? []]);

    note(session.state, "A buff gained before the window shows only when it is lost.", false);

    return {
      fight: fight.id, boss: plain(fight.name, 60), kill: context.fight.kill, seconds: round(seconds), from: span.from, to: span.to,
      ...lists,
      enemyCasts: enemyCasts === null ? null : capped(session.state, "enemy casts", enemyCasts, SHOWN.enemyCasts, castsTo !== null && castsTo < span.to ? castsTo : null),
      deaths: context.deaths === null ? null : context.deaths.flatMap(death => {
        const at = round(secondsInto(context, death.at));

        return death.id !== entry.id || at < span.from || at > span.to ? [] : [{ at, by: death.by }];
      }),
      output: outputOf(input, span),
      reference: reference === null || reference.sheet.casts === null ? null : { label: reference.label, report: reference.report, casts: reference.sheet.casts.flatMap(cast => cast.at < span.from || cast.at > span.to ? [] : [{ at: round(cast.at), ability: cast.name }]) },
      abilities: master === null ? [] : abilitiesOf(facts.enemies, master, facts.damage, input.sheet.struck).filter(ability => present.has(ability.ability)),
      guide: facts.guide,
    };
  });
}

export interface Facts {
  readonly code: string;
  readonly fight: number;
  readonly sheet: Sheet;
  readonly potions: readonly Consumable[] | null;
  readonly cooldowns: readonly CooldownLine[] | null;
  readonly mana: Mana | null;
  readonly manaPotion: { readonly name: string; readonly at: number; readonly manaPct: number | null } | null;
}

type Found = Omit<Fact, "link">;

const fact = (at: number, what: string, seconds: number | null = null, value: number | null = null): Found => ({ at: round(at), seconds: seconds === null ? null : round(seconds), what, value });

function stretches({ sheet, cooldowns }: Facts): Found[] {
  const end = sheet.diedAt ?? sheet.seconds;

  return (cooldowns ?? []).flatMap(({ name }) => {
    const uses = sheet.casts?.flatMap(cast => cast.name === name && cast.at <= end ? [cast.at] : []) ?? [];

    if (uses.length === 0) return [];
    const points = [0, ...uses, end];
    const [longest] = points.slice(1).map((to, index) => ({ from: points[index] ?? 0, seconds: to - (points[index] ?? 0) })).sort((a, b) => b.seconds - a.seconds);

    return longest === undefined || longest.seconds < STRETCH_SECONDS ? [] : [fact(longest.from, `no use of ${name}`, longest.seconds, uses.length)];
  }).sort((a, b) => (b.seconds ?? 0) - (a.seconds ?? 0)).slice(0, 2);
}

function firstPotion({ manaPotion, potions }: Facts): Found[] {
  if (manaPotion !== null) return [fact(manaPotion.at, `first mana potion or rune: ${manaPotion.name}`, null, manaPotion.manaPct)];
  const [first] = (potions ?? []).flatMap(item => item.kind === "potion" && item.at?.[0] !== undefined ? [{ name: item.name, at: item.at[0] }] : []).sort((a, b) => a.at - b.at);

  return first === undefined ? [] : [fact(first.at, `first potion: ${first.name}`)];
}

export function momentsOf(facts: Facts): Fact[] {
  const { sheet, mana } = facts;
  const link = `${reportUrl(facts.code)}#fight=${facts.fight}`;

  return [
    ...sheet.diedAt === null ? [] : [fact(sheet.diedAt, "death")],
    ...mana?.under20At == null ? [] : [fact(mana.under20At, "mana first under 20%")],
    ...firstPotion(facts),
    ...stretches(facts),
    ...(sheet.idle ?? []).map(gap => fact(gap.at, "no cast and no hit", gap.seconds)),
  ].slice(0, FACTS).sort((a, b) => a.at - b.at).map(found => ({ ...found, link }));
}
