import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { bossKey } from "@tiger/core/boss-strategy";
import type { Add, EnemyAbility, Fight } from "./capabilities/player-review.ts";
import { pick, planOf } from "./capabilities/strategy-read.ts";
import { BOSS_GUIDES } from "./boss-guides.ts";
import { StrategyStore } from "./stores/strategy-store.ts";
import type { ReportFight, ReportMeta, WclJson } from "./warcraftlogs-client.ts";
import { round, type Sheet } from "./warcraftlogs-player-review-math.ts";
import { loadAbilities } from "./warcraftlogs-live.ts";
import { cacheGet, cachePut, plain } from "./warcraftlogs-reads.ts";
import { ask, decodeEvents, note, num, reportOf, secondsInto, ttlOfFight, type Context, type LogEvent, type Master, type Session, type Work } from "./warcraftlogs-review-reads.ts";
import { QUOTA_FIELDS } from "./warcraftlogs-service.ts";

const CAST_LIMIT = 2_000;

const DEATH_LIMIT = 500;

const ADD_HIT_LIMIT = 1_000;

const ADDS = 8;

const ABILITIES = 14;

const FIRST_TIMES = 3;

const ENEMIES_QUERY = `query ReviewEnemies($code: String!, $pull: Int!, $start: Float!, $end: Float!) { reportData { report(code: $code) {
  fights(fightIDs: [$pull]) { enemyNPCs { id instanceCount } }
  casts: events(fightIDs: [$pull], dataType: Casts, hostilityType: Enemies, startTime: $start, endTime: $end, limit: ${CAST_LIMIT}) { data nextPageTimestamp }
  deaths: events(fightIDs: [$pull], dataType: Deaths, hostilityType: Enemies, startTime: $start, endTime: $end, limit: ${DEATH_LIMIT}) { data nextPageTimestamp } } } ${QUOTA_FIELDS} }`;

const Amount = Schema.Finite;

const Maybe = Schema.NullOr(Amount);

const Cast = Schema.Tuple([Amount, Maybe, Amount, Schema.Boolean]);

const Actor = Schema.Struct({ id: Amount, count: Amount, cut: Schema.Boolean, deaths: Schema.NullOr(Schema.Array(Schema.Tuple([Amount, Amount]))), hits: Schema.NullOr(Schema.Array(Schema.Tuple([Amount, Amount]))) });

const Enemies = Schema.Struct({ casts: Schema.NullOr(Schema.Array(Cast)), castsTo: Maybe, adds: Schema.NullOr(Schema.Array(Actor)) });

export type Enemies = typeof Enemies.Type;

const enemiesCache = { parse: Schema.decodeUnknownSync(Enemies) };

const decodeNpcs = Schema.decodeUnknownOption(Schema.Array(looseStruct({ enemyNPCs: Schema.Array(looseStruct({ id: Amount, instanceCount: num })) })));

const NOTHING: Enemies = { casts: null, castsTo: null, adds: null };

function grouped<Item, Key>(items: readonly Item[], keyOf: (item: Item) => Key): Map<Key, Item[]> {
  const groups = new Map<Key, Item[]>();

  for (const item of items) {
    const group = groups.get(keyOf(item));

    if (group === undefined) groups.set(keyOf(item), [item]);
    else group.push(item);
  }

  return groups;
}

const eventsIn = (raw: WclJson | undefined) => Option.getOrNull(decodeEvents(raw));

const instanceOf = (event: LogEvent): number => event.targetInstance ?? 1;

function firstPerInstance(events: readonly LogEvent[], id: number, context: Context): [number, number][] {
  const first = new Map<number, number>();

  for (const event of events) {
    if (event.targetID === id && !first.has(instanceOf(event))) first.set(instanceOf(event), round(secondsInto(context, event.timestamp)));
  }

  return [...first];
}

interface Hits {
  readonly first: [number, number][];
  readonly cut: boolean;
}

function addHits<R>(session: Session<R>, code: string, pull: number, context: Context, ids: readonly number[]): Work<ReadonlyMap<number, Hits>, R> {
  return Effect.gen(function*() {
    if (ids.length === 0) return new Map();
    const fields = ids.map((_, at) => `a${at}: events(fightIDs: [$pull], dataType: DamageDone, targetID: $a${at}, startTime: $start, endTime: $end, limit: ${ADD_HIT_LIMIT}) { data nextPageTimestamp }`);
    const query = `query ReviewAdds($code: String!, $pull: Int!, $start: Float!, $end: Float!, ${ids.map((_, at) => `$a${at}: Int!`).join(", ")}) { reportData { report(code: $code) { ${fields.join(" ")} } } ${QUOTA_FIELDS} }`;
    const { startTime: start, endTime: end } = context.fight;
    const report = reportOf(yield* ask(session, query, { code, pull, start, end, ...Object.fromEntries(ids.map((id, at) => [`a${at}`, id])) }));

    return new Map(ids.flatMap((id, at) => {
      const page = eventsIn(report?.[`a${at}`]);

      return page === null ? [] : [[id, { first: firstPerInstance(page.data, id, context), cut: page.nextPageTimestamp != null }] as const];
    }));
  });
}

export function readEnemies<R>(session: Session<R>, code: string, pull: number, context: Context, master: Master): Work<Enemies, R> {
  return Effect.gen(function*() {
    const scope = `review:enemies:v1:${pull}`;
    const kept = yield* cacheGet(session.rt, code, scope, enemiesCache);

    if (kept !== null) return kept;
    const { startTime: start, endTime: end } = context.fight;
    const answer = yield* ask(session, ENEMIES_QUERY, { code, pull, start, end });
    const report = reportOf(answer);

    if (report === null) return NOTHING;
    const casts = eventsIn(report["casts"]);
    const deaths = eventsIn(report["deaths"]);
    const npcs = Option.getOrNull(decodeNpcs(report["fights"]))?.[0]?.enemyNPCs;
    const bosses = new Set(master.npcs.flatMap(npc => npc.boss ? [npc.id] : []));
    const others = (npcs ?? []).filter(npc => !bosses.has(npc.id)).sort((a, b) => (b.instanceCount ?? 1) - (a.instanceCount ?? 1));

    if (others.length > ADDS) note(session.state, `${others.length} kinds of adds were in the fight, and the ${ADDS} with the most are listed.`, false);

    const hits = yield* addHits(session, code, pull, context, others.slice(0, ADDS).map(npc => npc.id));

    const enemies: Enemies = {
      casts: casts === null ? null : casts.data.flatMap(event => event.abilityGameID == null || (event.type !== "cast" && event.type !== "begincast") ? [] : [[round(secondsInto(context, event.timestamp)), event.sourceID == null ? null : event.sourceID * 1_000 + (event.sourceInstance ?? 0), event.abilityGameID, event.type === "begincast"] as const]),
      castsTo: casts?.nextPageTimestamp == null ? null : round(secondsInto(context, casts.nextPageTimestamp)),
      adds: npcs === undefined ? null : others.slice(0, ADDS).map(npc => ({
        id: npc.id,
        count: npc.instanceCount ?? 1,
        deaths: deaths === null || deaths.nextPageTimestamp != null ? null : deaths.data.flatMap(event => event.targetID === npc.id ? [[instanceOf(event), round(secondsInto(context, event.timestamp))] as const] : []),
        hits: hits.get(npc.id)?.first ?? null,
        cut: hits.get(npc.id)?.cut ?? true,
      })),
    };

    if (answer?.whole === true && casts !== null && deaths !== null && npcs !== undefined && hits.size === Math.min(others.length, ADDS)) yield* cachePut(session.rt, code, scope, enemies, ttlOfFight(session.rt, context));
    else note(session.state, "Some enemy casts or adds of the fight could not be read, so they are missing from the fight facts.");

    return enemies;
  });
}

export const enemyOf = (master: Master, source: number | null): string | null => source === null ? null : master.npcs.find(npc => npc.id === Math.floor(source / 1_000))?.name ?? null;

export const spellNames = (master: Master): ReadonlyMap<number, string> => new Map(master.spells.map(spell => [spell.id, spell.name] as const));

function addsOf(enemies: Enemies, master: Master): Add[] | null {
  if (enemies.adds === null) return null;
  const named = grouped(enemies.adds, actor => enemyOf(master, actor.id * 1_000) ?? `enemy ${actor.id}`);

  return [...named].map(([name, actors]) => {
    const deathsRead = actors.every(actor => actor.deaths !== null);
    const firstHits = actors.flatMap(actor => actor.hits?.map(hit => hit[1]) ?? []);

    const lived = actors.some(actor => actor.cut) ? [] : actors.flatMap(actor => (actor.hits ?? []).flatMap(([instance, from]) => {
      const died = actor.deaths?.find(death => death[0] === instance)?.[1];

      return died === undefined || died < from ? [] : [round(died - from)];
    }));

    const count = actors.reduce((total, actor) => total + actor.count, 0);
    const died = deathsRead ? actors.reduce((total, actor) => total + (actor.deaths?.length ?? 0), 0) : null;

    return {
      name,
      count,
      firstHitAt: firstHits.length === 0 ? null : Math.min(...firstHits),
      died,
      shortestLived: lived.length === 0 ? null : Math.min(...lived),
      longestLived: lived.length === 0 ? null : Math.max(...lived),
      aliveAtEnd: died === null ? null : Math.max(0, count - died),
    };
  });
}

const median = (values: readonly number[]): number | null => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? null;

interface Damage {
  readonly cut: boolean;
  readonly rows: readonly { readonly id: number | null; readonly ability: string; readonly damage: number }[];
}

export function abilitiesOf(enemies: Enemies, master: Master, damage: Damage | null, struck: Sheet["struck"]): EnemyAbility[] {
  const names = spellNames(master);
  const casts = grouped((enemies.casts ?? []).filter(cast => !cast[3]), cast => names.get(cast[2]) ?? `Spell ${cast[2]}`);
  const all = new Set([...damage?.rows.map(row => row.ability) ?? [], ...casts.keys()]);

  return [...all].map(ability => {
    const made = casts.get(ability) ?? [];
    const row = damage?.rows.find(item => item.ability === ability);
    const mine = struck?.find(item => item.name === ability);
    const oneCaster = made.every(cast => cast[1] === made[0]?.[1]);
    const gaps = made.slice(1).map((cast, index) => round(cast[0] - (made[index]?.[0] ?? 0)));

    return {
      ability,
      spell: made[0]?.[2] ?? row?.id ?? null,
      casts: enemies.casts === null || enemies.castsTo !== null ? null : made.length,
      firstAt: made.slice(0, FIRST_TIMES).map(cast => cast[0]),
      usualGap: oneCaster && gaps.length >= 2 ? median(gaps) : null,
      raidDamage: row?.damage ?? (damage === null || damage.cut ? null : 0),
      hitsOnYou: struck === null ? null : mine?.hits ?? 0,
      damageOnYou: struck === null ? null : mine?.damage ?? 0,
    };
  }).sort((a, b) => (b.raidDamage ?? 0) - (a.raidDamage ?? 0) || (b.casts ?? 0) - (a.casts ?? 0) || a.ability.localeCompare(b.ability)).slice(0, ABILITIES);
}

export function guideFor(encounter: string): Fight["guide"] {
  const key = bossKey(encounter);
  const names = (test: (known: string) => boolean) => BOSS_GUIDES.filter(entry => entry.encounterNames.some(name => test(bossKey(name))));
  const exact = names(known => known === key);
  const found = exact.length > 0 ? exact : names(known => known.includes(key) || key.includes(known));
  const [only] = found;

  if (found.length !== 1 || only === undefined) return null;
  const { encounterNames: _names, ...guide } = only;

  return guide;
}

function planFor<R>(session: Session<R>, boss: string): Effect.Effect<Fight["plan"], never, StrategyStore> {
  return Effect.flatMap(StrategyStore, store => store.listLive()).pipe(
    Effect.map(records => {
      const found = pick(records, boss);

      return found.length === 1 && found[0] !== undefined ? planOf(found[0]) : null;
    }),
    Effect.catch(() => Effect.sync(() => {
      note(session.state, "The confirmed strategy could not be read. That is not proof that there is none.");

      return null;
    })),
  );
}

export interface FightRead {
  readonly enemies: Enemies;
  readonly damage: Damage | null;
  readonly plan: Fight["plan"];
  readonly guide: Fight["guide"];
}

export function readFight<R>(session: Session<R>, meta: ReportMeta, fight: ReportFight, context: Context, master: Master | null): Work<FightRead, R | StrategyStore> {
  return Effect.gen(function*() {
    const boss = plain(fight.name, 60);
    const [plan, guide] = [yield* planFor(session, boss), guideFor(boss)];

    if (master === null) return { enemies: NOTHING, damage: null, plan, guide };
    const damage = yield* loadAbilities(session.rt, meta, fight, "optional");

    if (!damage.ok) note(session.state, "The raid's damage taken by ability could not be read, so it is not in the fight facts.");

    else if (damage.partial) note(session.state, "Part of the raid's damage taken by ability is missing, so those totals can be too low.");
    const enemies = yield* readEnemies(session, meta.code, fight.id, context, master);

    if (enemies.castsTo !== null) note(session.state, `The enemy casts were read only to second ${enemies.castsTo}, so cast counts are null. An ability with no cast time shown can still have come later.`);

    if (enemies.adds?.some(add => add.cut || add.deaths === null)) note(session.state, "Some adds had more hits or deaths than one read holds, so their lived times or deaths are null. Do not say that an add lived or died from a null.", false);

    return { enemies, damage: damage.ok ? damage.value : null, plan, guide };
  });
}

export const fightOf = (read: FightRead, master: Master, struck: Sheet["struck"]): Fight =>
  ({ abilities: abilitiesOf(read.enemies, master, read.damage, struck), adds: addsOf(read.enemies, master), plan: read.plan, guide: read.guide });
