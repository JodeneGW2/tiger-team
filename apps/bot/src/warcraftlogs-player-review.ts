import { WCL_REPORT_CODE } from "./capabilities/warcraftlogs-policy.ts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TOOL_RESULT_BYTES } from "@tiger/core/pi-bot";
import { looseStruct } from "@tiger/core/schema";
import type { LeaseLost } from "./capabilities/lease.ts";
import type { Breakdown, NightLine, PlayerReview, Reference, ReviewedPlayer, ReviewRequest, ReviewRole, Window } from "./capabilities/player-review.ts";
import { CharacterStore } from "./stores/character-store.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { LogReportStore } from "./stores/log-report-store.ts";
import type { StrategyStore } from "./stores/strategy-store.ts";
import { reportUrl, type ReportFight, type ReportMeta, type WclJson } from "./warcraftlogs-client.ts";
import { bestOf, bossFights, NOT_LINKED } from "./warcraftlogs-compare.ts";
import { parseReportCode } from "./warcraftlogs-link.ts";
import { alikePct, buildNotes, buildOf, MAIN_HAND, OFF_HAND, talentDifferences, type Kit } from "./warcraftlogs-build.ts";
import { fightOf, readFight, type FightRead } from "./warcraftlogs-fight.ts";
import { momentsOf, readMoment } from "./warcraftlogs-moment.ts";
import { compareHealers, healerSheetOf, HealerSheet, type Heal, type ManaCast } from "./warcraftlogs-player-review-healer.ts";
import { BAND_CAP, compareSheets, consumablesOf, pickRanked, onPlayer, percent, round, SHARED_DEBUFF, Sheet, sheetOf, sum, uptimesOf, type AuraEvent, type Hit, type Play } from "./warcraftlogs-player-review-math.ts";
import { compareTanks, tankSheetOf, TankSheet, type Blow } from "./warcraftlogs-player-review-tank.ts";
import { SLOW_NOTE as SLOW, cacheGet, cachePut, coverageNotes, failureRead, finish, foldWclName, isRefusal, loadRaidReport, pickFight, plain, refuse, type Loaded, type Read, type Refusal, type WclRuntime } from "./warcraftlogs-reads.ts";
import { ask, AT_ONCE, decodeEvents, eventPage, flag, hasRole, isListedTank, lineOf, mergeState, namesIn, newState, note, num, openSession, percentileIn, readContext, readMaster, reportOf, roleIn, secondsInto, secondsOf, text, ttlOfFight, type Context, type Entry, type LogEvent, type Master, type Pull, type Session, type State, type Work } from "./warcraftlogs-review-reads.ts";
import { rankedFight } from "./warcraftlogs-search.ts";
import { QUOTA_FIELDS } from "./warcraftlogs-service.ts";

const MAX_KILLS = 14;

const MAX_PLAYERS = 2;

const REFERENCES = 3;

const CANDIDATES = 6;

const EVENT_PAGES = 4;

const EVENT_KINDS = { damage: { kind: "DamageDone", limit: 1_000 }, healer: { kind: "Healing", limit: 3_000 }, tank: { kind: "DamageTaken", limit: 1_000 } } as const;

const RANK_BATCH = 7;

const LAST_RANK_PAGE = 20;

const RANK_PROBES = [1, 4, LAST_RANK_PAGE];

const KILL_PAGES = [2, 7, 13, 19];

const KILLS_AT_ONCE = 25;

const KILL_ROUNDS = 3;

const PARSE_ROUNDS = 6;

const PARSE_NEAR = 10;

const NOTES_BYTES = 6_000;

const PLAYER_QUERY = `query ReviewPlayer($code: String!, $fight: Int!, $source: Int!, $filter: String!, $start: Float!, $end: Float!, $resources: Boolean!) { reportData { report(code: $code) {
  abilities: table(fightIDs: [$fight], dataType: DamageDone, sourceID: $source)
  buffs: table(fightIDs: [$fight], dataType: Buffs, sourceID: $source)
  taken: table(fightIDs: [$fight], dataType: DamageTaken, sourceID: $source)
  debuffs: events(fightIDs: [$fight], dataType: Debuffs, hostilityType: Enemies, startTime: $start, endTime: $end, filterExpression: $filter, limit: 5000) { data nextPageTimestamp }
  casts: events(fightIDs: [$fight], dataType: Casts, sourceID: $source, startTime: $start, endTime: $end, includeResources: $resources, limit: 5000) { data nextPageTimestamp }
  pull: events(fightIDs: [$fight], dataType: CombatantInfo, sourceID: $source, startTime: $start, endTime: $end, limit: 5) { data } } } ${QUOTA_FIELDS} }`;

const CHANNELED = /^(?:mind flay|arcane missiles|blizzard|drain (?:life|soul|mana)|rain of fire|hellfire|volley|hurricane|tranquility|evocation)$/iu;

const EVENTS_QUERY = `query ReviewEvents($code: String!, $fight: Int!, $source: Int!, $start: Float!, $end: Float!, $kind: EventDataType!, $resources: Boolean!, $limit: Int!) { reportData { report(code: $code) {
  events(fightIDs: [$fight], dataType: $kind, sourceID: $source, startTime: $start, endTime: $end, includeResources: $resources, limit: $limit) { data nextPageTimestamp } } } ${QUOTA_FIELDS} }`;

const hitDetail = Schema.optional(Schema.NullOr(Schema.Array(looseStruct({ type: text, count: num }))));

const abilityFields = { name: Schema.String, actor: num, total: num, hitCount: num, tickCount: num, critHitCount: num, critTickCount: num, missCount: num, tickMissCount: num, hitdetails: hitDetail };

const abilityRow = looseStruct({ ...abilityFields, subentries: Schema.optional(Schema.NullOr(Schema.Array(looseStruct(abilityFields)))) });

const decodeAbilities = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Union([Schema.Struct({ entries: Schema.Array(abilityRow) }), Schema.Tuple([])]) }));

const decodeAuras = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Struct({ auras: Schema.Array(looseStruct({ name: Schema.String, abilityIcon: text, totalUptime: num, bands: Schema.optional(Schema.NullOr(Schema.Array(looseStruct({ startTime: Schema.Finite, endTime: Schema.Finite })))) })) }) }));

const decodePull = Schema.decodeUnknownOption(eventPage(looseStruct({
  auras: Schema.optional(Schema.NullOr(Schema.Array(looseStruct({ name: text, icon: text })))),
  gear: Schema.optional(Schema.NullOr(Schema.Array(looseStruct({ id: num, permanentEnchant: num, temporaryEnchant: num })))),
  talentTree: Schema.optional(Schema.NullOr(Schema.Array(looseStruct({ id: Schema.Finite, rank: Schema.Finite })))),
  strength: num, agility: num, stamina: num, intellect: num, spirit: num, armor: num, critMelee: num, critRanged: num, critSpell: num,
})));

const decodeStruck = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Struct({ entries: Schema.Array(looseStruct({ name: Schema.String, total: num, hitCount: num, tickCount: num })) }) }));

const DamageSheet = Schema.Struct({ ...Sheet.fields, role: Schema.Literal("damage") });

const AnySheet = Schema.Union([DamageSheet, HealerSheet, TankSheet]);

export type AnySheet = typeof AnySheet.Type;

const sheetCache = { parse: Schema.decodeUnknownSync(AnySheet) };

const rankedRow = Schema.Struct({ name: Schema.String, code: Schema.String, fightID: Schema.Int, amount: Schema.Finite, seconds: Schema.NullOr(Schema.Finite), itemLevel: Schema.NullOr(Schema.Finite), guild: Schema.NullOr(Schema.Int) });

type RankedPlayer = typeof rankedRow.Type;

const rankedCache = { parse: Schema.decodeUnknownSync(Schema.Array(rankedRow)) };

const decodeReports = Schema.decodeUnknownOption(Schema.Struct({ reportData: Schema.Record(Schema.String, Schema.Json) }));

const decodeWorld = Schema.decodeUnknownOption(Schema.Struct({ worldData: Schema.Record(Schema.String, Schema.Json) }));

const decodeRankings = Schema.decodeUnknownOption(looseStruct({ characterRankings: looseStruct({ rankings: Schema.Array(Schema.Json), hasMorePages: flag }) }));

const rankPage = Schema.Struct({ rows: Schema.Array(rankedRow), more: Schema.Boolean });

const rankPageCache = { parse: Schema.decodeUnknownSync(rankPage) };

const kill = Schema.Struct({ code: Schema.String, fightID: Schema.Int, seconds: Schema.Finite, guild: Schema.NullOr(Schema.Int) });

type Kill = typeof kill.Type;

const killsCache = { parse: Schema.decodeUnknownSync(Schema.Array(kill)) };

const parsed = Schema.Struct({ name: Schema.String, class: Schema.String, spec: Schema.String, percentile: Schema.Finite });

type Parsed = typeof parsed.Type;

const parsedCache = { parse: Schema.decodeUnknownSync(Schema.Array(Schema.Array(parsed))) };

const decodeKills = Schema.decodeUnknownOption(looseStruct({ fightRankings: looseStruct({ rankings: Schema.Array(Schema.Json) }) }));

const reportCode = Schema.String.check(Schema.isPattern(WCL_REPORT_CODE));

const rankedIn = {
  report: Schema.optional(Schema.NullOr(looseStruct({ code: reportCode, fightID: Schema.Int }))),
  reportID: Schema.optional(Schema.NullOr(reportCode)),
  fightID: Schema.optional(Schema.NullOr(Schema.Int)),
  guild: Schema.optional(Schema.NullOr(looseStruct({ id: num }))),
};

const decodeRankedRow = Schema.decodeUnknownOption(looseStruct({ ...rankedIn, name: Schema.String, amount: Schema.Finite, duration: num, bracketData: num }));

const decodeKill = Schema.decodeUnknownOption(looseStruct({ ...rankedIn, duration: Schema.Finite }));

const decodeParses = Schema.decodeUnknownOption(looseStruct({ ranks: Schema.Struct({ data: Schema.Array(looseStruct({ roles: looseStruct({ dps: Schema.optional(Schema.NullOr(looseStruct({ characters: Schema.Array(Schema.Json) }))) }) })) }) }));

const decodeParse = Schema.decodeUnknownOption(looseStruct({ name: Schema.String, class: Schema.String, spec: Schema.String, rankPercent: Schema.Finite }));

type Tables = Pick<Play, "abilities" | "buffs" | "debuffs" | "casts" | "hardCasts" | "pulledWith" | "weapon" | "kit" | "struck">;

const NO_TABLES: Tables = { abilities: null, buffs: null, debuffs: null, casts: null, hardCasts: false, pulledWith: null, weapon: null, kit: null, struck: null };

interface OwnTables {
  readonly tables: Tables;
  readonly manaCasts: readonly ManaCast[] | null;
}

const NOTHING: OwnTables = { tables: NO_TABLES, manaCasts: null };

function aurasOf(raw: WclJson | undefined, context: Context): Play["buffs"] {
  const table = Option.getOrNull(decodeAuras(raw));
  const length = context.fight.endTime - context.fight.startTime;
  const at = (time: number): number => round(Math.min(length, Math.max(0, time - context.fight.startTime)) / 1_000);

  return table === null ? null : table.data.auras.flatMap(aura => {
    const pct = (aura.totalUptime ?? 0) / length * 100;

    return pct > 0 && pct <= 100.5 ? [{ name: plain(aura.name, 60), icon: aura.abilityIcon ?? null, pct: Math.round(pct), bands: (aura.bands ?? []).slice(0, BAND_CAP).map(band => [at(band.startTime), at(band.endTime)] as const) }] : [];
  });
}

function abilitiesOf(raw: WclJson | undefined, source: number): Play["abilities"] {
  const table = Option.getOrNull(decodeAbilities(raw));

  if (table === null) return null;

  const rows = ("length" in table.data ? [] : table.data.entries).flatMap(entry =>
    entry.subentries != null && entry.subentries.length > 0
      ? entry.subentries.map(sub => ({ ...sub, actor: sub.actor ?? entry.actor }))
      : [entry],
  );

  const abilities: NonNullable<Play["abilities"]>[number][] = [];

  for (const row of rows) {
    if (
      row.total == null
      || row.hitCount === null
      || row.tickCount === null
      || row.critHitCount === null
      || row.critTickCount === null
      || row.missCount === null
      || row.tickMissCount === null
      || (row.hitdetails?.some(detail => detail.type?.startsWith("Glancing") === true && detail.count === null) ?? false)
    ) return null;

    abilities.push({
      name: plain(row.name, 60),
      pet: row.actor != null && row.actor !== source,
      damage: row.total,
      landed: (row.hitCount ?? 0) + (row.tickCount ?? 0),
      crits: (row.critHitCount ?? 0) + (row.critTickCount ?? 0),
      misses: (row.missCount ?? 0) + (row.tickMissCount ?? 0),
      glancing: (row.hitdetails ?? []).reduce((total, detail) => total + (detail.type?.startsWith("Glancing") === true ? detail.count ?? 0 : 0), 0),
    });
  }

  return abilities;
}

const changeOf = (type: string): AuraEvent["change"] => Match.value(type).pipe(
  Match.withReturnType<AuraEvent["change"]>(),
  Match.when("applydebuff", () => "apply"),
  Match.when("removedebuff", () => "remove"),
  Match.orElse(() => "held"),
);

function debuffsOf(raw: WclJson | undefined, context: Context, names: ReadonlyMap<number, string>, source: number): Play["debuffs"] {
  const page = Option.getOrNull(decodeEvents(raw));
  const mine = page?.data.filter(event => event.sourceID === source) ?? [];

  if (page === null || page.nextPageTimestamp != null || mine.length === 0) return null;

  return uptimesOf(mine.flatMap((event): AuraEvent[] => {
    const name = event.abilityGameID == null ? undefined : names.get(event.abilityGameID);

    if (name === undefined || SHARED_DEBUFF.test(name) || event.type == null) return [];

    return [{ name, target: `${event.targetID ?? ""}:${event.targetInstance ?? 0}`, change: changeOf(event.type), at: secondsInto(context, event.timestamp) }];
  }), secondsOf(context));
}

type PullInfo = Option.Option.Value<ReturnType<typeof decodePull>>["data"][number];

function kitOf(pull: PullInfo | undefined): Kit | null {
  if (pull === undefined) return null;
  const { strength, agility, stamina, intellect, spirit, armor, critMelee, critRanged, critSpell } = pull;

  const kit: Kit = {
    talents: pull.talentTree == null || pull.talentTree.length === 0 ? null : pull.talentTree.map(({ id, rank }) => ({ id, rank })),
    stats: strength == null && intellect == null ? null : { strength: strength ?? null, agility: agility ?? null, stamina: stamina ?? null, intellect: intellect ?? null, spirit: spirit ?? null, armor: armor ?? null, critMelee: critMelee ?? null, critRanged: critRanged ?? null, critSpell: critSpell ?? null },
    gear: pull.gear == null || pull.gear.length === 0 ? null : pull.gear.map(item => ({ worn: item.id == null || item.id > 0, permanent: item.permanentEnchant || null, temporary: item.temporaryEnchant || null })),
  };

  return kit.talents === null && kit.stats === null && kit.gear === null ? null : kit;
}

function struckOf(raw: WclJson | undefined): Play["struck"] {
  const table = Option.getOrNull(decodeStruck(raw));

  if (table === null) return null;
  const struck: NonNullable<Play["struck"]>[number][] = [];

  for (const entry of table.data.entries) {
    if (entry.total == null || entry.hitCount === null || entry.tickCount === null) return null;
    struck.push({ name: plain(entry.name, 60), damage: Math.round(entry.total), hits: (entry.hitCount ?? 0) + (entry.tickCount ?? 0) });
  }

  return struck;
}

function manaCastOf(event: LogEvent, context: Context, names: ReadonlyMap<number, string>): ManaCast[] {
  const id = event.abilityGameID;
  const name = id == null ? undefined : names.get(id);

  if (event.type !== "cast" || id == null || name === undefined) return [];
  const pool = event.resourceActor === 1 ? event.classResources?.find(item => item.type === 0) : undefined;

  return [{ id, name, at: round(Math.max(0, secondsInto(context, event.timestamp))), mana: pool?.amount == null || pool.max == null ? null : { amount: pool.amount, max: pool.max, cost: pool.cost ?? null } }];
}

function tablesOf(data: WclJson, context: Context, master: Master, source: number): OwnTables {
  const report = reportOf({ data, whole: true });

  if (report === null) return NOTHING;
  const names = new Map(master.spells.map(spell => [spell.id, spell.name] as const));
  const page = Option.getOrNull(decodeEvents(report["casts"]));
  const own = page?.data.filter(event => event.sourceID == null || event.sourceID === source) ?? [];
  const pull = Option.getOrNull(decodePull(report["pull"]))?.data[0];
  const enchant = (slot: number): number | null => pull?.gear?.[slot]?.temporaryEnchant ?? null;
  const pulledWith = pull?.auras == null ? null : pull.auras.flatMap(aura => aura.name == null ? [] : [{ name: plain(aura.name, 60), icon: aura.icon ?? null }]);
  const manaCasts = page === null || page.nextPageTimestamp != null ? null : own.flatMap(event => manaCastOf(event, context, names));

  return {
    manaCasts,
    tables: {
      abilities: abilitiesOf(report["abilities"], source),
      buffs: onPlayer(aurasOf(report["buffs"], context), pulledWith),
      debuffs: debuffsOf(report["debuffs"], context, names, source),
      casts: manaCasts === null ? null : manaCasts.map(cast => ({ name: cast.name, at: cast.at })),
      hardCasts: own.some(event => event.type === "begincast" || CHANNELED.test(names.get(event.abilityGameID ?? 0) ?? "")),
      pulledWith,
      weapon: pull?.gear == null ? null : { mainHand: enchant(MAIN_HAND), offHand: enchant(OFF_HAND) },
      kit: kitOf(pull),
      struck: struckOf(report["taken"]),
    },
  };
}

function readEvents<R>(session: Session<R>, code: string, fight: number, source: number, context: Context, role: ReviewRole): Work<LogEvent[] | null, R> {
  return Effect.gen(function*() {
    const events: LogEvent[] = [];
    let from = context.fight.startTime;

    for (let page = 0; page < EVENT_PAGES; page += 1) {
      const answer = yield* ask(session, EVENTS_QUERY, { code, fight, source, start: from, end: context.fight.endTime, resources: role !== "healer", ...EVENT_KINDS[role] });
      const read = answer?.whole === true ? Option.getOrNull(decodeEvents(reportOf(answer)?.["events"])) : null;

      if (read === null) return null;
      events.push(...read.data);
      const next = read.nextPageTimestamp;

      if (next == null) return events;

      if (next <= from) return null;
      from = next;
    }

    note(session.state, "A player has more events than are read, so the numbers from those events are not measured.");

    return null;
  });
}

function hitsOf(events: readonly LogEvent[], context: Context, master: Master, source: number): Hit[] {
  const npcs = new Map(master.npcs.map(npc => [npc.id, npc] as const));

  return events.flatMap(event => {
    const npc = event.targetID == null ? undefined : npcs.get(event.targetID);

    if (event.type !== "damage" || event.sourceID !== source || npc === undefined) return [];
    const onTarget = event.resourceActor === 2 && event.hitPoints != null && event.maxHitPoints != null && event.maxHitPoints > 0;

    return [{
      at: secondsInto(context, event.timestamp),
      target: `${event.targetID}:${event.targetInstance ?? 0}`,
      name: npc.name,
      boss: npc.boss,
      amount: (event.amount ?? 0) + (event.absorbed ?? 0),
      tick: event.tick === true,
      area: event.isAoE === true,
      healthPct: onTarget ? (event.hitPoints ?? 0) / (event.maxHitPoints ?? 1) * 100 : null,
    }];
  });
}

function healsOf(events: readonly LogEvent[], context: Context, { id: source, healed }: Entry): Heal[] | null {
  const own = events.filter(event => event.sourceID === source && (event.type === "heal" || event.type === "absorbed"));

  if (healed === null || own.some(event => event.amount == null || event.abilityGameID == null) || sum(own.map(event => event.amount ?? 0)) < healed.total / 2) return null;

  return own.map(event => ({ at: secondsInto(context, event.timestamp), target: event.targetID ?? null, id: event.abilityGameID ?? 0, amount: event.amount ?? 0, overheal: event.overheal ?? 0, absorbed: event.type === "absorbed" }));
}

function blowsOf(events: readonly LogEvent[], context: Context, master: Master, source: number): Blow[] | null {
  const npcs = new Map(master.npcs.map(npc => [npc.id, npc] as const));
  const names = new Map(master.spells.map(spell => [spell.id, spell.name] as const));
  const own = events.filter(event => event.type === "damage" && event.targetID === source);

  if (own.some(event => event.amount == null || event.abilityGameID == null)) return null;

  return own.map(event => {
    const npc = event.sourceID == null ? undefined : npcs.get(event.sourceID);
    const id = event.abilityGameID ?? 0;
    const health = event.resourceActor === 2 && event.hitPoints != null && event.maxHitPoints != null && event.maxHitPoints > 0 ? event.hitPoints / event.maxHitPoints * 100 : null;

    return { at: secondsInto(context, event.timestamp), enemy: npc === undefined ? null : npc.boss ? "boss" : "add", id, ability: names.get(id) ?? (id === 1 ? "Melee" : "Unknown ability"), hitType: event.hitType ?? null, amount: (event.amount ?? 0) + (event.absorbed ?? 0), healthPct: health };
  });
}

const usable = (sheet: AnySheet): boolean =>
  sheet.casts !== null && (Match.value(sheet).pipe(
    Match.discriminator("role")("healer", healer => healer.healing),
    Match.discriminator("role")("tank", tank => tank.taken),
    Match.orElse(damage => damage.abilities),
  )) !== null;

const measured = (sheet: AnySheet, events: readonly LogEvent[] | null): boolean =>
  usable(sheet) && sheet.buffs !== null && (sheet.role === "healer" ? sheet.mana !== null : sheet.role === "tank" || events !== null);

export function readSheet<R>(session: Session<R>, code: string, fight: number, context: Context, master: Master | null, entry: Entry): Work<AnySheet, R> {
  return Effect.gen(function*() {
    const role = roleIn(context, entry);
    const scope = `review:sheet:v4:${fight}:${entry.id}:${role}`;
    const kept = yield* cacheGet(session.rt, code, scope, sheetCache);

    if (kept !== null) return kept;
    const { startTime, endTime } = context.fight;

    const [answer, events] = master === null ? [null, null] : yield* Effect.all([
      ask(session, PLAYER_QUERY, { code, fight, source: entry.id, filter: `source.name = ${JSON.stringify(entry.name)}`, start: startTime, end: endTime, resources: role === "healer" }),
      readEvents(session, code, fight, entry.id, context, role),
    ], { concurrency: "unbounded" });

    const { tables, manaCasts } = answer === null || master === null ? NOTHING : tablesOf(answer.data, context, master, entry.id);

    const play: Play = {
      ...tables,
      role,
      seconds: secondsOf(context),
      total: entry.total,
      activeSeconds: entry.activeMs === null ? null : entry.activeMs / 1_000,
      itemLevel: entry.itemLevel,
      hits: role !== "damage" || events === null || master === null ? null : hitsOf(events, context, master, entry.id),
      deaths: context.deaths === null ? null : context.deaths.flatMap(death => death.id === entry.id ? [(death.at - startTime) / 1_000] : []),
    };

    const sheet: AnySheet = Match.value(role).pipe(
      Match.when("healer", () => healerSheetOf(play, {
        heals: events === null ? null : healsOf(events, context, entry),
        casts: manaCasts,
        names: new Map(master?.spells.map(spell => [spell.id, spell.name] as const)),
        tanks: context.ranks === null || !context.ranks.some(rank => rank.role === "tanks") ? null : new Set(context.roster.flatMap(other => isListedTank(context, other.name) ? [other.id] : [])),
        healingActiveSeconds: entry.healed?.activeMs == null ? null : entry.healed.activeMs / 1_000,
      })),
      Match.when("tank", () => tankSheetOf(play, events === null || master === null ? null : blowsOf(events, context, master, entry.id))),
      Match.orElse(damage => ({ ...sheetOf(play), role: damage })),
    );

    if (!measured(sheet, events)) note(session.state, "Some of a player's ability, cast, buff, mana, healing or damage data could not be read, so those values are not measured.");
    else if (answer?.whole === true && context.whole && context.healingRead && context.deaths !== null && context.ranks !== null) yield* cachePut(session.rt, code, scope, sheet, ttlOfFight(session.rt, context));

    return sheet;
  });
}

interface Encounter {
  readonly encounter: number;
  readonly difficulty: number | null;
  readonly class: string;
  readonly spec: string;
  readonly metric: "dps" | "hps";
}

const rankScope = (item: Encounter): string => `${item.encounter}:${item.difficulty ?? ""}:${item.class}:${item.spec}:${item.metric}`;

function rankedRows(raw: WclJson | undefined): RankedPlayer[] {
  const rows = Option.getOrNull(decodeRankings(raw))?.characterRankings.rankings ?? [];

  return rows.flatMap(row => {
    const found = Option.getOrNull(decodeRankedRow(row));
    const at = found === null ? null : rankedFight(found);

    return found === null || at === null || at.fightID === null ? [] : [{ name: plain(found.name), code: at.code, fightID: at.fightID, amount: found.amount, seconds: found.duration == null ? null : found.duration / 1_000, itemLevel: found.bracketData ?? null, guild: found.guild?.id ?? null }];
  });
}

function readRankings<R>(session: Session<R>, wanted: readonly Encounter[]): Work<ReadonlyMap<string, readonly RankedPlayer[]>, R> {
  return Effect.gen(function*() {
    const found = new Map<string, readonly RankedPlayer[]>();
    const unread: Encounter[] = [];

    for (const item of new Map(wanted.map(item => [rankScope(item), item] as const)).values()) {
      const kept = yield* cacheGet(session.rt, "review:rank:v2", rankScope(item), rankedCache);

      if (kept === null) unread.push(item);
      else found.set(rankScope(item), kept);
    }

    const bySpec = new Map<string, Encounter[]>();

    for (const item of unread) bySpec.set(`${item.class}:${item.spec}:${item.metric}`, [...bySpec.get(`${item.class}:${item.spec}:${item.metric}`) ?? [], item]);
    const batches = [...bySpec.values()].flatMap(group => Array.from({ length: Math.ceil(group.length / RANK_BATCH) }, (_, index) => group.slice(index * RANK_BATCH, (index + 1) * RANK_BATCH)));

    for (const batch of batches) {
      const fields = batch.map((item, index) => `e${index}: encounter(id: ${Math.trunc(item.encounter)}) { characterRankings(className: $class, specName: $spec, metric: ${item.metric}, page: 1${item.difficulty === null ? "" : `, difficulty: ${Math.trunc(item.difficulty)}`}) }`);
      const answer = yield* ask(session, `query ReviewRankings($class: String!, $spec: String!) { worldData { ${fields.join(" ")} } ${QUOTA_FIELDS} }`, { class: batch[0]?.class.replaceAll(" ", "") ?? "", spec: batch[0]?.spec ?? "" });
      const world = answer === null ? null : Option.getOrNull(decodeWorld(answer.data))?.worldData;

      if (world == null) continue;

      for (const [index, item] of batch.entries()) {
        const rows = rankedRows(world[`e${index}`]);
        found.set(rankScope(item), rows);

        if (answer?.whole === true && rows.length > 0) yield* cachePut(session.rt, "review:rank:v2", rankScope(item), rows, 3_600);
      }
    }

    return found;
  });
}

type RankPage = typeof rankPage.Type;

function readRankPages<R>(session: Session<R>, item: Encounter, numbers: readonly number[]): Work<ReadonlyMap<number, RankPage> | null, R> {
  return Effect.gen(function*() {
    const pages = new Map<number, RankPage>();

    for (const page of numbers) {
      const kept = yield* cacheGet(session.rt, "review:rank:v2", `${rankScope(item)}:page${page}`, rankPageCache);

      if (kept !== null) pages.set(page, kept);
    }

    const unread = numbers.filter(page => !pages.has(page));

    if (unread.length === 0) return pages;
    const fields = unread.map(page => `p${page}: encounter(id: ${Math.trunc(item.encounter)}) { characterRankings(className: $class, specName: $spec, metric: ${item.metric}, page: ${page}${item.difficulty === null ? "" : `, difficulty: ${Math.trunc(item.difficulty)}`}) }`);
    const answer = yield* ask(session, `query ReviewRankingPages($class: String!, $spec: String!) { worldData { ${fields.join(" ")} } ${QUOTA_FIELDS} }`, { class: item.class.replaceAll(" ", ""), spec: item.spec });

    if (answer === null) return null;
    const world = Option.getOrNull(decodeWorld(answer.data))?.worldData;

    for (const page of unread) {
      const rows = rankedRows(world?.[`p${page}`]);
      const read = { rows, more: rows.length > 0 && Option.getOrNull(decodeRankings(world?.[`p${page}`]))?.characterRankings.hasMorePages === true };
      pages.set(page, read);

      if (rows.length > 0 || answer.whole) yield* cachePut(session.rt, "review:rank:v2", `${rankScope(item)}:page${page}`, read, 3_600);
    }

    return pages;
  });
}

const UNREAD_KILLS = "The kills of other raids could not be read, so fewer players near the parse were found.";

const joined = (value: string): string => value.replaceAll(" ", "").toLowerCase();

function readKills<R>(session: Session<R>, { encounter, difficulty }: Encounter): Work<readonly Kill[], R> {
  return Effect.gen(function*() {
    const scope = `kills:${encounter}:${difficulty ?? ""}`;
    const kept = yield* cacheGet(session.rt, "review:rank:v2", scope, killsCache);

    if (kept !== null) return kept;
    const fields = KILL_PAGES.map(page => `p${page}: encounter(id: ${Math.trunc(encounter)}) { fightRankings(page: ${page}${difficulty === null ? "" : `, difficulty: ${Math.trunc(difficulty)}`}) }`);
    const answer = yield* ask(session, `query ReviewKills { worldData { ${fields.join(" ")} } ${QUOTA_FIELDS} }`, {});
    const world = answer === null ? undefined : Option.getOrNull(decodeWorld(answer.data))?.worldData;

    const kills = KILL_PAGES.flatMap(page => Option.getOrNull(decodeKills(world?.[`p${page}`]))?.fightRankings.rankings ?? []).flatMap((row): Kill[] => {
      const found = Option.getOrNull(decodeKill(row));
      const place = found === null ? null : rankedFight(found);

      return found === null || place === null || place.fightID === null ? [] : [{ code: place.code, fightID: place.fightID, seconds: found.duration / 1_000, guild: found.guild?.id ?? null }];
    });

    if (answer !== null && kills.length === 0) note(session.state, UNREAD_KILLS);

    if (answer?.whole === true && kills.length > 0) yield* cachePut(session.rt, "review:rank:v2", scope, kills, 3_600);

    return kills;
  });
}

function readParses<R>(session: Session<R>, kills: readonly Kill[]): Work<readonly (readonly Parsed[])[] | null, R> {
  return Effect.gen(function*() {
    const scope = `parses:${kills.map(item => `${item.code}.${item.fightID}`).join(":")}`;
    const kept = yield* cacheGet(session.rt, "review:rank:v2", scope, parsedCache);

    if (kept !== null) return kept;
    const fields = kills.map((item, index) => `r${index}: report(code: ${JSON.stringify(item.code)}) { ranks: rankings(fightIDs: [${item.fightID}], playerMetric: dps, compare: Parses) }`);
    const answer = yield* ask(session, `query ReviewParses { reportData { ${fields.join(" ")} } ${QUOTA_FIELDS} }`, {});

    if (answer === null) return null;
    const reports = Option.getOrNull(decodeReports(answer.data))?.reportData;

    const parses = kills.map((_, index) => (Option.getOrNull(decodeParses(reports?.[`r${index}`]))?.ranks.data ?? []).flatMap(item => item.roles.dps?.characters ?? []).flatMap((row): Parsed[] => {
      const player = Option.getOrNull(decodeParse(row));

      return player === null ? [] : [{ name: plain(player.name), class: joined(player.class), spec: joined(player.spec), percentile: player.rankPercent }];
    }));

    if (parses.every(players => players.length === 0)) note(session.state, UNREAD_KILLS);
    else if (answer.whole) yield* cachePut(session.rt, "review:rank:v2", scope, parses, 3_600);

    return parses;
  });
}

const sameSpec = (a: Entry, b: Entry): boolean => a.class === b.class && a.spec === b.spec;

const dpsOf = (entry: Entry, context: Context): number => entry.total / secondsOf(context);

const ahead = (theirs: number, yours: number): number | null => yours <= 0 ? null : Math.round((theirs / yours - 1) * 100);

const healedOf = (entry: Entry): number => entry.healed?.total ?? 0;

const encounterOf = (context: Context, entry: Entry): Encounter | null => entry.spec === null ? null : { encounter: context.fight.encounterID, difficulty: context.fight.difficulty, class: entry.class, spec: entry.spec, metric: roleIn(context, entry) === "healer" ? "hps" : "dps" };

const rankedFor = (rankings: ReadonlyMap<string, readonly RankedPlayer[]>, context: Context, entry: Entry): readonly RankedPlayer[] => {
  const item = encounterOf(context, entry);

  return item === null ? [] : rankings.get(rankScope(item)) ?? [];
};

const strong = (context: Context, entry: Entry, theirs: Context, other: Entry): boolean => {
  const role = roleIn(context, entry);

  return roleIn(theirs, other) === role && (role !== "damage" || dpsOf(other, theirs) > dpsOf(entry, context));
};

const outputOf = (context: Context, entry: Entry): number => roleIn(context, entry) === "healer" ? healedOf(entry) / secondsOf(context) : dpsOf(entry, context);

const bestInRaid = (context: Context, entry: Entry): Entry | null =>
  context.roster.filter(other => other.id !== entry.id && sameSpec(other, entry) && strong(context, entry, context, other)).sort((a, b) => outputOf(context, b) - outputOf(context, a))[0] ?? null;

function candidatesFor(rt: WclRuntime<unknown>, code: string, rows: readonly RankedPlayer[], context: Context, entry: Entry, dps: number | null): RankedPlayer[] {
  const others = rows.filter(row => row.code !== code && row.name.toLowerCase() !== entry.name.toLowerCase());

  return pickRanked(others, { dps, seconds: secondsOf(context), itemLevel: entry.itemLevel }, rt.guildId);
}

interface Found {
  readonly percentile: number | null;
  readonly label: string;
  readonly from: Reference["from"];
  readonly report: string | null;
  readonly sheet: AnySheet;
}

type Row = Pick<RankedPlayer, "name" | "code" | "fightID" | "guild">;

interface Opened {
  readonly row: Row;
  readonly theirs: Context;
  readonly player: Entry;
}

function openRanked<R>(session: Session<R>, row: Row, context: Context, entry: Entry): Work<Opened | null, R> {
  return Effect.map(readContext(session, row.code, row.fightID), theirs => {
    if (theirs === null || theirs.guild === session.rt.guildId) return null;
    const { fight } = theirs;
    const same = fight.kill && fight.encounterID === context.fight.encounterID && fight.difficulty === context.fight.difficulty && fight.size === context.fight.size;
    const player = same ? theirs.roster.find(other => other.name.toLowerCase() === row.name.toLowerCase() && sameSpec(other, entry)) : undefined;

    return player === undefined || roleIn(theirs, player) !== roleIn(context, entry) ? null : { row, theirs, player };
  });
}

function addPublic<R>(session: Session<R>, { row, theirs, player }: Opened, found: Found[]): Work<boolean, R> {
  return Effect.gen(function*() {
    const sheet = yield* readSheet(session, row.code, row.fightID, theirs, yield* readMaster(session, row.code, theirs), player);

    if (!usable(sheet)) return false;
    found.push({ label: `Public reference ${found.length + 1}`, from: "public", report: `${reportUrl(row.code)}#fight=${row.fightID}`, percentile: percentileIn(theirs, player.name), sheet });

    return true;
  });
}

function addApart<R>(session: Session<R>, { opened, state, unused }: { readonly opened: Opened; readonly state: State; readonly unused: Set<State> }, found: Found[]): Work<boolean, R> {
  return Effect.map(addPublic({ ...session, state }, opened, found), added => {
    if (added) {
      unused.delete(state);
      mergeState(session.state, state);
    }

    return added;
  });
}

interface Spot {
  readonly place: number;
  readonly percentile: number;
}

function placeOf(parse: number, above: Spot, below: Spot | null): number {
  if (below === null) return above.place * (100 - parse) / Math.max(1, 100 - above.percentile);

  return above.place + (below.place - above.place) * (above.percentile - parse) / Math.max(1, above.percentile - below.percentile);
}

interface ParseSearch {
  readonly ours: string;
  readonly context: Context;
  readonly entry: Entry;
  readonly parse: number;
  readonly found: Found[];
  readonly unused: Set<State>;
  readonly guilds: Set<number | string>;
}

function addAlike<R>(session: Session<R>, batch: readonly Row[], { context, entry, parse, found, unused, guilds }: ParseSearch): Work<readonly number[], R> {
  return Effect.gen(function*() {
    const tries = (yield* Effect.all(batch.map(row => {
      const state = newState();
      unused.add(state);

      return Effect.map(openRanked({ ...session, state }, row, context, entry), opened => opened === null ? [] : [{ opened, state, unused, percentile: percentileIn(opened.theirs, opened.player.name) }]);
    }), { concurrency: "unbounded" })).flat();

    const guildOf = ({ row, theirs }: Opened): number | string => theirs.guild ?? row.guild ?? row.code;
    const near = tries.filter(one => one.percentile !== null && Math.abs(one.percentile - parse) <= PARSE_NEAR && !guilds.has(guildOf(one.opened)));
    const alike = [...new Map(near.map(one => [guildOf(one.opened), one] as const)).values()];

    while (alike.length > 0 && found.length < REFERENCES) {
      yield* Effect.all(alike.splice(0, REFERENCES - found.length).map(one => Effect.map(addApart(session, one, found), added => {
        if (added) guilds.add(guildOf(one.opened));
      })), { concurrency: "unbounded" });
    }

    return tries.flatMap(one => one.percentile ?? []);
  });
}

function addFromKills<R>(session: Session<R>, lists: Session<R>, item: Encounter, search: ParseSearch): Work<null, R> {
  return Effect.gen(function*() {
    const { ours, context, entry, parse, found, guilds } = search;
    const seconds = secondsOf(context);
    const seen = new Set<number | string>(guilds);

    const kills = [...yield* readKills(lists, item)].sort((a, b) => Math.abs(a.seconds - seconds) - Math.abs(b.seconds - seconds)).filter(one => {
      const key = one.guild ?? one.code;
      const fresh = one.code !== ours && one.guild !== session.rt.guildId && !seen.has(key);
      seen.add(key);

      return fresh;
    });

    for (let round = 0; round < KILL_ROUNDS && found.length < REFERENCES; round += 1) {
      const batch = kills.slice(round * KILLS_AT_ONCE, (round + 1) * KILLS_AT_ONCE);

      if (batch.length === 0) break;

      const parses = yield* readParses(lists, batch);

      if (parses === null) break;

      const perKill = batch.flatMap((one, index) => {
        const [closest] = (parses[index] ?? []).filter(player => player.class === joined(item.class) && player.spec === joined(item.spec) && player.name.toLowerCase() !== entry.name.toLowerCase())
          .map(player => ({ ...one, name: player.name, off: Math.abs(player.percentile - parse) })).sort((a, b) => a.off - b.off);

        return closest !== undefined && closest.off <= PARSE_NEAR ? [closest] : [];
      }).sort((a, b) => a.off - b.off);

      while (perKill.length > 0 && found.length < REFERENCES) yield* addAlike(session, perKill.splice(0, REFERENCES - found.length), search);
    }

    return null;
  });
}

function parseReferences<R>(session: Session<R>, ours: string, context: Context, entry: Entry, parse: number, found: Found[]): Work<null, R> {
  return Effect.gen(function*() {
    const item = encounterOf(context, entry);
    const listState = newState();
    const unused = new Set([listState]);
    const list = { ...session, state: listState };
    const probes = item === null ? null : yield* readRankPages(list, item, RANK_PROBES);
    const size = probes?.get(1)?.rows.length ?? 0;

    if (item === null || probes === null || size === 0) {
      mergeState(session.state, listState);

      return null;
    }

    const pages = new Map(probes);
    const tried = new Set<RankedPlayer>();
    const guilds = new Set<number | string>();
    const search: ParseSearch = { ours, context, entry, parse, found, unused, guilds };
    const filled = Math.max(...[...pages].flatMap(([page, { rows }]) => rows.length > 0 ? [page] : []));
    const last = pages.get(filled);
    const lastPlace = (filled - 1) * size + (last?.rows.length ?? 0);
    let above: Spot = { place: 0, percentile: 100 };
    const cut = pages.get(LAST_RANK_PAGE)?.more === true;
    const end = Math.min(...[...pages].flatMap(([page, { rows }]) => rows.length === 0 ? [(page - 1) * size] : []));
    let below: Spot | null = cut ? null : { place: last?.more === true ? end : lastPlace, percentile: 0 };
    let place = lastPlace * (1 - parse / 100);

    for (let round = 0; round < PARSE_ROUNDS && found.length < REFERENCES; round += 1) {
      if (cut && place >= lastPlace) {
        if (above.place >= lastPlace - size) break;
        place = lastPlace - 1;
      }

      const number = Math.floor(place / size) + 1;
      const page = pages.get(number) ?? (yield* readRankPages(list, item, [number]))?.get(number);

      if (page === undefined) break;
      pages.set(number, page);
      const start = (number - 1) * size;

      if (page.rows.length === 0) {
        below = { place: start, percentile: 0 };
        place = placeOf(parse, above, below);
        continue;
      }

      const at = Math.min(Math.round(place) - start, page.rows.length - 1);
      const reach = Math.max(15, Math.ceil((below?.place ?? lastPlace) * 0.04));
      const near = page.rows.slice(Math.max(0, at - reach), at + reach).filter(row => !tried.has(row) && !guilds.has(row.guild ?? row.code));
      const batch = candidatesFor(session.rt, ours, near, context, entry, null).slice(0, REFERENCES);

      if (batch.length === 0) break;

      for (const row of batch) tried.add(row);
      const measured = yield* addAlike(session, batch, search);

      if (measured.length === 0) continue;
      const spot = { place: start + at, percentile: sum(measured) / measured.length };

      if (spot.percentile > parse) above = spot;
      else below = spot;

      place = Math.max(0, placeOf(parse, above, below));
    }

    if (found.length < REFERENCES && cut && listState.failure === null) yield* addFromKills(session, list, item, search);

    if (found.length === 0) for (const state of unused) mergeState(session.state, state);

    return null;
  });
}

function publicReferences<R>(session: Session<R>, ours: string, context: Context, entry: Entry, found: Found[]): Work<null, R> {
  return Effect.gen(function*() {
    const rankings = yield* readRankings(session, [encounterOf(context, entry)].flatMap(item => item === null ? [] : [item]));
    const candidates = candidatesFor(session.rt, ours, rankedFor(rankings, context, entry), context, entry, roleIn(context, entry) === "damage" ? dpsOf(entry, context) : null).slice(0, CANDIDATES);
    const unused = new Set<State>();

    for (let index = 0; index < candidates.length && found.length < REFERENCES;) {
      const batch = candidates.slice(index, index + REFERENCES - found.length);
      index += batch.length;

      yield* Effect.all(batch.map(row => Effect.gen(function*() {
        const state = newState();
        unused.add(state);
        const opened = yield* openRanked({ ...session, state }, row, context, entry);

        if (opened !== null && strong(context, entry, opened.theirs, opened.player)) yield* addApart(session, { opened, state, unused }, found);
      })), { concurrency: "unbounded" });
    }

    if (found.length === 0) for (const state of unused) mergeState(session.state, state);

    return null;
  });
}

interface Link {
  readonly code: string;
  readonly fight: number;
}

function linkedReferences<R>(session: Session<R>, ours: string, context: Context, entry: Entry, link: Link, found: Found[]): Work<null, R> {
  return Effect.gen(function*() {
    const theirs = yield* readContext(session, link.code, link.fight);

    if (theirs === null || theirs.fight.encounterID !== context.fight.encounterID) return null;
    const own = theirs.guild === session.rt.guildId;
    const others = theirs.roster.filter(other => !(link.code === ours && other.id === entry.id) && other.class === entry.class && strong(context, entry, theirs, other)).sort((a, b) => outputOf(theirs, b) - outputOf(theirs, a));
    const matched = others.filter(other => sameSpec(other, entry));
    const chosen = (matched.length > 0 ? matched : others).slice(0, REFERENCES);

    if (matched.length === 0 && chosen.length > 0) note(session.state, `The linked kill has no ${entry.spec ?? ""} ${entry.class}, so another spec of the class is compared. Say so.`, false);

    if (chosen.length === 0) note(session.state, `The linked kill has no ${entry.class} ${roleIn(context, entry) === "damage" ? "with higher damage" : `who played ${roleIn(context, entry)}`}.`, false);

    if (theirs.fight.difficulty !== context.fight.difficulty || theirs.fight.size !== context.fight.size) note(session.state, "The linked kill has another raid size or difficulty, which changes the numbers. Say so.", false);

    const master = chosen.length === 0 ? null : yield* readMaster(session, link.code, theirs);

    yield* Effect.all(chosen.map((other, index) => Effect.map(readSheet(session, link.code, link.fight, theirs, master, other), sheet => {
      found.push({ label: own ? other.name : `Linked reference ${index + 1}`, from: "link", report: `${reportUrl(link.code)}#fight=${link.fight}`, percentile: percentileIn(theirs, other.name), sheet });
    })), { concurrency: "unbounded" });

    return null;
  });
}

const NO_REFERENCE: Readonly<Record<ReviewRole, string>> = {
  damage: "No higher-damage player of the same class and spec could be read in public rankings or in our raid. Say that there is no reference; give only their own numbers.",
  healer: "No healer of the same class and spec could be read in public rankings or in our raid. Say that there is no reference; give only their own numbers.",
  tank: "No tank of the same class and spec could be read in public rankings or in our raid. Say that there is no reference; give only their own numbers.",
};

function comparedOf(you: AnySheet, sheets: readonly AnySheet[], kill: boolean) {
  if (you.role === "healer") return compareHealers(you, sheets.flatMap(sheet => sheet.role === "healer" ? [sheet] : []), kill);

  if (you.role === "tank") return compareTanks(you, sheets.flatMap(sheet => sheet.role === "tank" ? [sheet] : []));

  return compareSheets(you, sheets.flatMap(sheet => sheet.role === "damage" ? [sheet] : []));
}

interface Reviewed {
  readonly context: Context;
  readonly fight: ReportFight;
  readonly master: Master | null;
  readonly you: AnySheet;
  readonly found: readonly Found[];
}

function referencesOf<R>(session: Session<R>, code: string, pull: Pull, entry: Entry, link: Link | null, wanted: number | null): Work<Reviewed, R> {
  return Effect.gen(function*() {
    const { context, fight } = pull;
    const parse = link === null && roleIn(context, entry) === "damage" ? wanted : null;
    const master = yield* readMaster(session, code, context);
    const you = yield* readSheet(session, code, fight.id, context, master, entry);
    const found: Found[] = [];

    yield* session.within(link !== null ? linkedReferences(session, code, context, entry, link, found) : parse === null ? publicReferences(session, code, context, entry, found) : parseReferences(session, code, context, entry, parse, found), null, session.reserveMs);

    if (wanted !== null && parse === null) note(session.state, link === null ? "A parse target works only for damage, so this review uses strong kills of the same spec instead. Say so." : "The pasted link is the comparison, so the parse target was not used. Say so.", false);

    if (parse !== null) {
      note(session.state, found.length === 0
        ? `No public kill of the same class and spec with a parse near ${parse} could be read. Say so, and give only their own numbers. Do not search for one by hand.`
        : `Each reference is a public kill whose own log shows a parse within ${PARSE_NEAR} points of ${parse}. A reference can have lower damage than the member: raid size, kill time and gear also change a parse.`, false);
    }

    if (found.length === 0 && link === null && parse === null) {
      const best = bestInRaid(context, entry);

      if (best !== null) {
        const sheet = yield* session.within(readSheet(session, code, fight.id, context, master, best), null);

        if (sheet !== null) found.push({ label: best.name, from: "raid", report: null, percentile: percentileIn(context, best.name), sheet });
        note(session.state, `No public kill to compare with could be read, so the best ${you.role === "damage" ? "player" : you.role} of the same spec in our raid is the reference.`, false);
      } else {
        note(session.state, NO_REFERENCE[you.role], false);
      }
    }

    found.sort((a, b) => likeness(you, b) - likeness(you, a) || a.label.localeCompare(b.label));

    return { context, fight, master, you, found };
  });
}

const likeness = (you: AnySheet, item: Found): number => you.kit === null || item.sheet.kit === null ? -1 : alikePct(you.kit, item.sheet.kit) ?? -1;

const NO_FIGHT: FightRead = { enemies: { casts: null, castsTo: null, adds: null }, damage: null, plan: null, guide: null };

const fightFacts = <R>(session: Session<R>, meta: ReportMeta, { context, fight, master }: Reviewed): Work<FightRead, R | StrategyStore> =>
  session.within(readFight(session, meta, fight, context, master), NO_FIGHT);

function breakdownOf<R>(session: Session<R>, meta: ReportMeta, pull: Pull, entry: Entry, link: Link | null, wanted: number | null): Work<Breakdown, R | StrategyStore> {
  return Effect.gen(function*() {
    const code = meta.code;
    const reviewed = yield* referencesOf(session, code, pull, entry, link, wanted);
    const { context, fight, master, you, found } = reviewed;
    const facts = yield* fightFacts(session, meta, reviewed);

    if (you.role === "damage" && !hasRole(context, entry.name)) note(session.state, "The log lists no role for this pull, so this is a damage review. If the member tanked or healed here, say that it does not fit, and offer a kill instead.", false);

    if (you.role !== "healer" && you.debuffs === null) note(session.state, "No debuff event of yours could be read, so your debuff uptime is not measured.", false);
    const kill = fight.kill === true;
    const { extras, ...compared } = comparedOf(you, found.map(item => item.sheet), kill);
    const shown = compared.role === "damage" ? { ...compared, percentile: percentileIn(context, entry.name) } : compared;
    const kit = you.kit;
    const kits = found.flatMap(item => item.sheet.kit === null ? [] : [item.sheet.kit]);
    const alike = kit === null ? [] : kits.flatMap(other => alikePct(kit, other) ?? []);

    if (kit === null) note(session.state, "The log has no talents or gear for this pull, so the build is not known. Do not guess it.", false);
    else for (const message of buildNotes(kit, kits)) note(session.state, message, false);

    const references = found.flatMap((item, index): Reference[] => {
      const extra = extras[index];

      if (extra === undefined) return [];
      const reference = { alikePct: kit === null || item.sheet.kit === null ? null : alikePct(kit, item.sheet.kit), label: item.label, from: item.from, report: item.report, seconds: item.sheet.seconds, itemLevel: item.sheet.itemLevel, ...extra };

      return [you.role === "damage" ? { ...reference, percentile: item.percentile, dps: item.sheet.dps, aheadPct: ahead(item.sheet.dps, you.dps) } : reference];
    });

    const moments = momentsOf({
      code, fight: fight.id, sheet: you, potions: consumablesOf(you), cooldowns: compared.cooldowns,
      mana: you.role === "healer" ? you.mana : null, manaPotion: you.role === "healer" ? you.firstPotion : null,
    });

    return {
      fight: fight.id, boss: plain(fight.name, 60), kill, seconds: you.seconds, references, ...shown, moments,
      build: kit === null ? null : buildOf(kit, kits, entry.spec),
      talentDifferences: kit === null ? null : talentDifferences(kit, kits),
      buildAlikePct: alike.length === 0 ? null : Math.round(sum(alike) / alike.length),
      fightContext: master === null ? null : fightOf(facts, master, you.struck),
    };
  });
}

function momentOf<R>(session: Session<R>, meta: ReportMeta, pull: Pull, entry: Entry, chosen: Chosen, parse: number | null, window: Window): Work<NonNullable<ReviewedPlayer["moment"]>, R | StrategyStore> {
  return Effect.gen(function*() {
    const reviewed = yield* referencesOf(session, meta.code, pull, entry, chosen.link, parse);
    const { context, master, you, found } = reviewed;
    const facts = yield* fightFacts(session, meta, reviewed);
    const [best] = found;

    return yield* readMoment(session, meta.code, {
      pull, entry, role: roleIn(context, entry), sheet: you, master, fight: facts,
      reference: best === undefined ? null : { label: best.label, report: best.report, sheet: best.sheet },
    }, window);
  });
}

interface Played {
  readonly pull: Pull;
  readonly entry: Entry;
  readonly role: ReviewRole;
}

function damageLine<R>(session: Session<R>, code: string, { pull, entry }: Played, rankings: ReadonlyMap<string, readonly RankedPlayer[]> | null): NightLine {
  const { context } = pull;
  const dps = round(dpsOf(entry, context));
  const top = rankings === null ? [] : candidatesFor(session.rt, code, rankedFor(rankings, context, entry), context, entry, dpsOf(entry, context)).slice(0, REFERENCES);
  const best = rankings === null ? null : bestInRaid(context, entry);
  const publicDps = top.length === 0 ? null : round(top.reduce((total, row) => total + row.amount, 0) / top.length);
  const raidDps = best === null ? null : round(dpsOf(best, context));
  const reference = publicDps !== null ? { dps: publicDps, from: "public" as const, aheadPct: ahead(publicDps, dps) } : raidDps === null ? null : { dps: raidDps, from: "raid" as const, aheadPct: ahead(raidDps, dps) };

  return { role: "damage", ...lineOf(pull, entry, entry.activeMs), dps, percentile: percentileIn(context, entry.name), reference };
}

function healerLine({ pull, entry }: Played): NightLine {
  const { healed } = entry;

  return {
    role: "healer", ...lineOf(pull, entry, healed?.activeMs ?? null),
    hps: healed === null ? null : round(healed.total / secondsOf(pull.context)),
    overhealPct: healed === null || healed.overheal === null ? null : percent(healed.overheal, healed.total + healed.overheal),
  };
}

function nightOf<R>(session: Session<R>, code: string, played: readonly Played[], parse: number | null): Work<Pick<ReviewedPlayer, "fights" | "mostToGain">, R> {
  return Effect.gen(function*() {
    const wanted = played.flatMap(({ pull, entry, role }) => role === "damage" && parse === null ? [encounterOf(pull.context, entry)].flatMap(item => item === null ? [] : [item]) : []);
    const rankings = yield* session.within(readRankings(session, wanted), new Map());

    const fights = played.map((item): NightLine => Match.value(item.role).pipe(
      Match.withReturnType<NightLine>(),
      Match.when("damage", () => damageLine(session, code, item, parse === null ? rankings : null)),
      Match.when("healer", () => healerLine(item)),
      Match.orElse(() => ({ role: "tank", ...lineOf(item.pull, item.entry, item.entry.activeMs), dps: round(dpsOf(item.entry, item.pull.context)) })),
    ));

    const behind = fights.flatMap(line => line.role !== "damage" || line.reference === null || line.reference.dps <= line.dps ? [] : [{ boss: line.boss, damagePerSecond: Math.round(line.reference.dps - line.dps) }])
      .sort((a, b) => b.damagePerSecond - a.damagePerSecond).slice(0, 3);

    const died = fights.flatMap(line => line.role === "damage" || line.diedAt === null ? [] : [{ boss: line.boss, diedAt: line.diedAt }])
      .sort((a, b) => a.diedAt - b.diedAt).slice(0, 3);

    const below = fights.flatMap(line => parse === null || line.role !== "damage" || line.percentile === null || line.percentile >= parse ? [] : [{ boss: line.boss, percentile: line.percentile }])
      .sort((a, b) => a.percentile - b.percentile).slice(0, 3);

    return { fights, mostToGain: [...behind, ...below, ...died] };
  });
}

function ownNames(pulls: readonly Pull[], requester: string): Effect.Effect<string[], D1Failed, CharacterStore> {
  return Effect.map(Effect.flatMap(CharacterStore, store => store.listActiveCharacters(requester)), characters => {
    const wanted = new Set(characters.flatMap(character => [foldWclName(`${character.first_name} ${character.last_name}`), foldWclName(character.first_name)]));

    return [...new Set(pulls.flatMap(pull => pull.context.roster.flatMap(entry => wanted.has(foldWclName(entry.name)) ? [entry.name] : [])))];
  });
}

function reviewOne<R>(session: Session<R>, meta: ReportMeta, pulls: readonly Pull[], name: string, chosen: Chosen, { parse = null, window }: { readonly parse?: number | null; readonly window: Window | null }): Work<ReviewedPlayer | null, R | StrategyStore> {
  return Effect.gen(function*() {
    const played = pulls.flatMap((pull): Played[] => {
      const entry = pull.context.roster.find(item => item.name === name);

      return entry === undefined ? [] : [{ pull, entry, role: roleIn(pull.context, entry) }];
    });

    const times = (role: ReviewRole): number => played.filter(item => item.role === role).length;
    const usual = [...played].sort((a, b) => times(b.role) - times(a.role))[0];

    if (usual === undefined) return null;
    const { pull, entry, role } = usual;
    const player = { name, class: entry.class, spec: entry.spec, role };

    if (chosen.scope === "night") return { ...player, ...yield* nightOf(session, meta.code, played, parse) };

    if (window !== null) return { ...player, moment: yield* momentOf(session, meta, pull, entry, chosen, parse, window) };

    return { ...player, breakdown: yield* breakdownOf(session, meta, pull, entry, chosen.link, parse) };
  });
}

interface Chosen {
  readonly fights: readonly ReportFight[];
  readonly scope: PlayerReview["scope"];
  readonly link: Link | null;
}

function chooseFights<R>(rt: WclRuntime<R>, raidId: number, loaded: Loaded, request: ReviewRequest, linked: ReadonlyMap<string, number | null>): Work<Chosen | Refusal, R> {
  return Effect.gen(function*() {
    const ours = bossFights(loaded.meta).filter(fight => fight.inProgress !== true);
    const wanted = request.boss === undefined ? null : plain(request.boss, 60).toLowerCase();
    const named = request.fight === undefined ? null : pickFight(loaded.meta, request.fight);

    if (request.fight !== undefined && (named === null || named.inProgress === true)) return refuse("no_such_fight", "That fight is not an ended boss fight of our report. Read the summary for the fight numbers.");
    const ofBoss = wanted === null ? [] : ours.filter(fight => plain(fight.name, 60).toLowerCase().includes(wanted));
    let pull = named ?? bestOf(ofBoss)?.fight ?? null;

    if (wanted !== null && pull === null) return refuse("no_such_fight", "Our report has no ended pull of that boss.");

    if (request.compareWith === undefined) {
      if (pull !== null) return { fights: [pull], scope: "boss", link: null };
      const kills = ours.filter(fight => fight.kill === true);

      return kills.length === 0 ? refuse("no_such_fight", "Our report has no boss kill. Name a boss or a fight number.") : { fights: kills.slice(0, MAX_KILLS), scope: "night", link: null };
    }

    const code = parseReportCode(request.compareWith);

    if (code === null || !linked.has(code)) return refuse("no_report", NOT_LINKED);
    const theirs = yield* loadRaidReport({ ...rt, pinned: code }, raidId, "optional");

    if (isRefusal(theirs)) return refuse(theirs.status, `Their report: ${theirs.message}`, theirs.retryAfterSeconds);
    const theirBoss = bossFights(theirs.meta).filter(fight => fight.inProgress !== true);
    const hint = linked.get(code);
    const hinted = hint == null ? null : pickFight(theirs.meta, hint);

    if (hint != null && (hinted === null || hinted.inProgress === true)) return refuse("no_such_fight", `Their link names fight ${hint}, but their report has no ended boss fight with that number.`);
    pull ??= hinted === null
      ? [...ours].reverse().find(fight => fight.kill === true && theirBoss.some(item => item.encounterID === fight.encounterID)) ?? null
      : bestOf(ours.filter(fight => fight.encounterID === hinted.encounterID))?.fight ?? null;
    const encounter = pull?.encounterID;

    if (pull === null || encounter === undefined) return refuse("no_such_fight", "Their report and ours have no boss in common.");
    const match = hinted?.encounterID === encounter ? hinted : bestOf(theirBoss.filter(fight => fight.encounterID === encounter))?.fight ?? null;

    if (match === null) return refuse("no_such_fight", `Their report has no ended pull of ${plain(pull.name, 60)}.`);

    return { fights: [pull], scope: "boss", link: { code, fight: match.id } };
  });
}

const fits = (players: readonly ReviewedPlayer[]): boolean => new TextEncoder().encode(JSON.stringify(players)).length <= TOOL_RESULT_BYTES - NOTES_BYTES;

type Trim = (breakdown: Breakdown) => Breakdown;

const references = (breakdown: Breakdown, change: Partial<Reference>): Breakdown => ({ ...breakdown, references: breakdown.references.map(item => ({ ...item, ...change })) });

const TRIMS: readonly Trim[] = [
  breakdown => references(breakdown, { windows: null }),
  breakdown => references(breakdown, { consumables: null }),
  breakdown => ({ ...breakdown, talentDifferences: breakdown.talentDifferences?.map(item => ({ ...item, effect: null })) ?? null }),
  breakdown => ({ ...breakdown, windows: null }),
  breakdown => ({ ...breakdown, build: breakdown.build === null ? null : { ...breakdown.build, talents: breakdown.build.talents?.map(item => ({ ...item, effect: null })) ?? null } }),
];

function fitted(state: State, players: readonly ReviewedPlayer[]): readonly ReviewedPlayer[] {
  let shown = players;

  for (const trim of TRIMS) {
    if (fits(shown)) return shown;
    note(state, "The answer was too long, so details are left out, from the references first. A null is not measured here, not zero. Review one character with player to see them.", false);
    shown = shown.map(player => player.breakdown === undefined ? player : { ...player, breakdown: trim(player.breakdown) });
  }

  return shown;
}

export function readPlayerReview<R>(rt: WclRuntime<R>, raidId: number, request: ReviewRequest & { readonly requester: string; readonly linked: ReadonlyMap<string, number | null> }): Effect.Effect<Read<PlayerReview>, D1Failed | LeaseLost, LogReportStore | CharacterStore | StrategyStore | R> {
  if (rt.client === null) return Effect.succeed(failureRead("disabled", null));

  return Effect.gen(function*() {
    const session = openSession(rt);
    const { state, within } = session;
    const loaded = yield* loadRaidReport(rt, raidId, "optional");

    if (isRefusal(loaded)) return loaded;
    const chosen = yield* chooseFights(rt, raidId, loaded, request, request.linked);

    if ("status" in chosen) return chosen;
    const code = loaded.meta.code;
    const window = request.window;

    if (window !== null) {
      const fight = chosen.fights[0];
      const seconds = fight === undefined ? 0 : Math.ceil((fight.endTime - fight.startTime) / 1_000);

      if (window.from >= seconds) return refuse("no_such_fight", `That fight lasted ${seconds} seconds, so no window starts at second ${window.from}. Ask for a window inside the fight.`);
    }

    const contexts: (Pull | undefined)[] = [];

    yield* within(Effect.asVoid(Effect.forEach(chosen.fights, (fight, index) => Effect.map(readContext(session, code, fight.id), context => {
      if (context !== null) contexts[index] = { fight, context };
    }), { concurrency: AT_ONCE })), undefined);

    const pulls = contexts.flatMap(pull => pull === undefined ? [] : [pull]);

    if (pulls.length === 0) return state.failure ?? refuse("unavailable", [...state.notes].join(" ") || SLOW);
    const truncatedNight = chosen.scope === "night" && bossFights(loaded.meta).filter(fight => fight.kill === true).length > MAX_KILLS;

    const completeEvidence = !loaded.partial && !state.partial && loaded.link.method !== "live"
      && pulls.length === chosen.fights.length
      && pulls.every(pull => pull.context.whole && pull.context.healingRead)
      && !truncatedNight;

    let names: readonly string[];

    if (request.player === undefined) {
      names = yield* ownNames(pulls, request.requester);

      if (names.length === 0) {
        if (!completeEvidence) return state.failure ?? refuse("unavailable", [...state.notes].join(" ") || SLOW);

        return refuse("no_such_player", "None of your characters on record is in those fights. Say which character to review and pass it as player.");
      }
    } else {
      const lookup = namesIn(pulls, plain(request.player, 40), completeEvidence);

      if (lookup.kind === "incomplete_prefix") {
        return state.failure !== null && state.failure.status === "deferred"
          ? state.failure
          : refuse("unavailable", "Some fight data is missing, so a short name cannot be matched safely. Give the full character name.");
      }

      if (lookup.kind === "missing") {
        if (!completeEvidence) return state.failure ?? refuse("unavailable", [...state.notes].join(" ") || SLOW);

        return refuse("no_such_player", "No player with that name is in those fights. Check the spelling of the character name.");
      }

      names = lookup.names;
    }

    if (names.length > MAX_PLAYERS) note(state, `More than ${MAX_PLAYERS} characters match, so only the first ${MAX_PLAYERS} are reviewed.`, false);

    if (truncatedNight) note(state, `Only the first ${MAX_KILLS} boss kills are reviewed.`);

    if (chosen.scope === "boss" && chosen.fights[0]?.kill !== true) note(state, "Our pull is a wipe and the references are kills. Compare rates, and say that our pull was a wipe.", false);
    const players: ReviewedPlayer[] = [];

    for (const name of names.slice(0, MAX_PLAYERS)) {
      const player = yield* within(reviewOne(session, loaded.meta, pulls, name, chosen, { parse: request.parse ?? null, window }), null);

      if (player !== null) players.push(player);
    }

    if (players.length === 0) return state.failure ?? refuse("unavailable", SLOW);

    const roles = new Set(players.flatMap(player => player.breakdown === undefined ? player.fights?.map(line => line.role) ?? [player.role] : [player.breakdown.role]));

    if (chosen.scope === "night" && request.parse !== undefined && roles.has("damage")) note(state, `The night view gives the member's own parse for each kill and no reference. mostToGain has the damage kills below ${request.parse}. Call again with boss and parse to compare with players who parse near ${request.parse}.`, false);

    if (chosen.scope === "night" && request.parse !== undefined && (roles.has("healer") || roles.has("tank"))) note(state, "A parse target works only for damage, so it was not used for the healer or tank kills. Say so.", false);

    if (chosen.scope === "boss" && window === null) note(state, "A buff or consumable that is not seen is not proof that it was not used: one from before the pull can be missing.", false);

    if (chosen.scope === "boss" && window === null && roles.has("damage")) note(state, "The damage per second estimates of the gaps overlap, so do not add them.", false);

    if (chosen.scope === "boss" && window === null && (roles.has("damage") || roles.has("tank"))) note(state, "Debuffs that several raiders share, such as Sunder Armor, are left out, because the log cannot show who kept them up.", false);

    if (roles.has("healer")) note(state, "Healing per second depends on the damage taken and on the other healers, so it is not a score. A full review reads mana at each cast and leaves out totem and pet healing. The night view uses the table totals.", false);

    if (roles.has("tank")) note(state, "Warcraft Logs has no threat data. Time as the boss's target is the time with boss melee on the player, and damage taken is compared per second of that time.", false);

    if (chosen.scope === "boss" && (roles.has("healer") || roles.has("tank"))) note(state, "Healer and tank references are strong public kills of the same spec with the nearest fight length and item level, not players with a higher number.", false);

    const bossPulls = bossFights(loaded.meta).length;
    const shown = fitted(state, players);

    return finish<PlayerReview>(state.partial || loaded.partial, {
      raid: raidId,
      report: reportUrl(code),
      scope: chosen.scope,
      raidHours: round((loaded.meta.endTime - loaded.meta.startTime) / 3_600_000),
      bossPulls,
      players: shown,
    }, [...coverageNotes(loaded), ...state.notes]);
  });
}
