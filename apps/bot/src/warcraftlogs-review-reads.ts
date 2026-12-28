import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import type { LeaseLost } from "./capabilities/lease.ts";
import type { ReviewRole } from "./capabilities/player-review.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { LogReportStore } from "./stores/log-report-store.ts";
import type { ReportFight, WclJson } from "./warcraftlogs-client.ts";
import { NOT_PLAYER } from "./warcraftlogs-names.ts";
import { roleOf, round } from "./warcraftlogs-player-review-math.ts";
import { SLOW_NOTE as SLOW, cacheGet, cachePut, failureRead, foldWclName, plain, sameWclName, type Refusal, type WclRuntime } from "./warcraftlogs-reads.ts";
import { QUOTA_FIELDS } from "./warcraftlogs-service.ts";

export const AT_ONCE = 4;

const RESERVE_MS = 5_000;

const CONTEXT_BATCH = 5;

const CONTEXT_SCOPE = "review:fight:v5";

const MASTER_SCOPE = "review:master:v2";

export const num = Schema.optional(Schema.NullOr(Schema.Finite));

export const text = Schema.optional(Schema.NullOr(Schema.String));

export const flag = Schema.optional(Schema.NullOr(Schema.Boolean));

export const decodeReport = Schema.decodeUnknownOption(Schema.Struct({ reportData: Schema.Struct({ report: Schema.Record(Schema.String, Schema.Json) }) }));

export const eventPage = <Event extends Schema.Top>(event: Event) => Schema.Struct({ data: Schema.Array(event), nextPageTimestamp: num });

export const decodeEvents = Schema.decodeUnknownOption(eventPage(looseStruct({
  timestamp: Schema.Finite, type: text, sourceID: num, sourceInstance: num, targetID: num, targetInstance: num, abilityGameID: num,
  amount: num, absorbed: num, overheal: num, hitType: num, tick: flag, isAoE: flag, hitPoints: num, maxHitPoints: num, resourceActor: num,
  classResources: Schema.optional(Schema.NullOr(Schema.Array(looseStruct({ amount: num, max: num, type: num, cost: num })))),
})));

export type LogEvent = Option.Option.Value<ReturnType<typeof decodeEvents>>["data"][number];

const decodeGuild = Schema.decodeUnknownOption(looseStruct({ id: Schema.Int }));

const decodeFights = Schema.decodeUnknownOption(Schema.Array(looseStruct({ encounterID: Schema.Int, difficulty: num, size: num, kill: flag, startTime: Schema.Finite, endTime: Schema.Finite })));

const decodeMaster = Schema.decodeUnknownOption(looseStruct({
  actors: Schema.Array(looseStruct({ id: Schema.Int, name: Schema.String, type: text, subType: text })),
  abilities: Schema.Array(looseStruct({ gameID: Schema.Finite, name: Schema.String })),
}));

const decodeDamage = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Struct({ entries: Schema.Array(looseStruct({ name: Schema.String, id: num, type: text, icon: text, itemLevel: num, total: num, activeTime: num })) }) }));

const decodeHealing = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Struct({ entries: Schema.Array(looseStruct({ name: Schema.String, id: num, type: text, icon: text, itemLevel: num, total: num, overheal: num, activeTime: num })) }) }));

const blow = Schema.optional(Schema.NullOr(looseStruct({ name: text })));

const decodeDeaths = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Struct({ entries: Schema.Array(looseStruct({ name: text, id: num, deathTime: num, timestamp: num, killingBlow: blow, killingAbility: blow, ability: blow })) }) }));

const rankedRole = Schema.optional(Schema.NullOr(looseStruct({ characters: Schema.Array(looseStruct({ name: Schema.String, rankPercent: num })) })));

const decodeRanks = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Array(looseStruct({ roles: looseStruct({ tanks: rankedRole, healers: rankedRole, dps: rankedRole }) })) }));

const Amount = Schema.Finite;

const Maybe = Schema.NullOr(Amount);

export const Context = Schema.Struct({
  whole: Schema.Boolean,
  guild: Schema.NullOr(Schema.Int),
  start: Amount,
  fight: Schema.Struct({ encounterID: Schema.Int, difficulty: Maybe, size: Maybe, kill: Schema.Boolean, startTime: Amount, endTime: Amount }),
  healingRead: Schema.Boolean,
  roster: Schema.Array(Schema.Struct({ id: Amount, name: Schema.String, class: Schema.String, spec: Schema.NullOr(Schema.String), itemLevel: Maybe, total: Amount, activeMs: Maybe, healed: Schema.NullOr(Schema.Struct({ total: Amount, overheal: Maybe, activeMs: Maybe })) })),
  deaths: Schema.NullOr(Schema.Array(Schema.Struct({ id: Amount, at: Amount, name: Schema.String, by: Schema.NullOr(Schema.String) }))),
  ranks: Schema.NullOr(Schema.Array(Schema.Struct({ name: Schema.String, role: Schema.String, percentile: Maybe }))),
});

export type Context = typeof Context.Type;

export type Entry = Context["roster"][number];

const Master = Schema.Struct({
  npcs: Schema.Array(Schema.Struct({ id: Schema.Int, name: Schema.String, boss: Schema.Boolean })),
  spells: Schema.Array(Schema.Struct({ id: Amount, name: Schema.String })),
});

export type Master = typeof Master.Type;

const masterCache = { parse: Schema.decodeUnknownSync(Master) };

const contextCache = { parse: Schema.decodeUnknownSync(Context) };

export interface Pull {
  readonly fight: ReportFight;
  readonly context: Context;
}

export interface State {
  partial: boolean;
  failure: Refusal | null;
  readonly notes: Set<string>;
}

export const note = (state: State, message: string, partial = true): void => {
  state.notes.add(message);
  state.partial ||= partial;
};

export const newState = (): State => ({ partial: false, failure: null, notes: new Set() });

export function mergeState(into: State, from: State): void {
  into.partial ||= from.partial;
  into.failure ??= from.failure;

  for (const message of from.notes) into.notes.add(message);
}

export type Within = <A, E, R>(work: Effect.Effect<A, E, R>, late: A, reserveMs?: number) => Effect.Effect<A, E, R>;

export interface Session<R> {
  readonly rt: WclRuntime<R>;
  readonly state: State;
  readonly within: Within;
  readonly reserveMs: number;
}

export type Work<A, R> = Effect.Effect<A, D1Failed | LeaseLost, LogReportStore | R>;

export function openSession<R>(rt: WclRuntime<R>): Session<R> {
  const deadline = rt.clock() + rt.readMs;
  const state = newState();

  const within: Within = (work, late, reserveMs = 0) => Effect.suspend(() => {
    const left = deadline - reserveMs - rt.clock();

    const stop = Effect.sync(() => {
      note(state, SLOW);

      return late;
    });

    return left <= 0 ? stop : Effect.timeoutOrElse(work, { duration: left, orElse: () => stop });
  });

  return { rt, state, within, reserveMs: Math.min(RESERVE_MS, rt.readMs / 4) };
}

export interface Answer {
  readonly data: WclJson;
  readonly whole: boolean;
}

export function ask<R>({ rt, state }: Session<R>, query: string, variables: Readonly<Record<string, WclJson>>): Work<Answer | null, R> {
  return Effect.gen(function*() {
    if (rt.client === null) return null;
    const read = yield* rt.client.query(query, variables, "optional");

    if (!read.ok) {
      const failure = failureRead(read.reason, read.retryAfterSeconds);
      state.failure ??= failure;
      note(state, failure.message);

      return null;
    }

    if (read.partial) note(state, "Warcraft Logs sent an error with part of the data, so some values are not measured.");

    return { data: read.value.data, whole: !read.partial };
  });
}

export const reportOf = (answer: Answer | null): Readonly<Record<string, WclJson>> | null =>
  answer === null ? null : Option.getOrNull(decodeReport(answer.data))?.reportData.report ?? null;

export const ttlOfFight = <R>(rt: WclRuntime<R>, context: Context): number => rt.nowMs - (context.start + context.fight.endTime) < 300_000 ? 300 : 21_600;

export const secondsOf = (context: Context): number => Math.max(1, (context.fight.endTime - context.fight.startTime) / 1_000);

export const secondsInto = (context: Context, timestamp: number): number => (timestamp - context.fight.startTime) / 1_000;

const listedRole = (context: Context, name: string): string | null => context.ranks?.find(rank => rank.name === name)?.role ?? null;

export const isListedTank = (context: Context, name: string): boolean => listedRole(context, name) === "tanks";

export const hasRole = (context: Context, name: string): boolean => listedRole(context, name) !== null;

export const roleIn = (context: Context, entry: Entry): ReviewRole => roleOf(listedRole(context, entry.name), entry.spec);

export const percentileIn = (context: Context, name: string): number | null => context.ranks?.find(rank => rank.name === name)?.percentile ?? null;

export function lineOf({ context, fight }: Pull, entry: Entry, activeMs: number | null) {
  const seconds = secondsOf(context);
  const died = context.deaths?.filter(death => death.id === entry.id).map(death => death.at) ?? [];

  return {
    fight: fight.id, boss: plain(fight.name, 60), seconds: round(seconds), spec: entry.spec,
    activePct: activeMs === null || context.deaths === null || died.length > 0 ? null : Math.min(100, round(activeMs / 10 / seconds)),
    diedAt: died.length === 0 ? null : round((Math.min(...died) - context.fight.startTime) / 1_000),
  };
}

export type NameLookup =
  | { readonly kind: "matched"; readonly names: readonly string[] }
  | { readonly kind: "incomplete_prefix" }
  | { readonly kind: "missing" };

export function namesIn(pulls: readonly Pull[], wanted: string, complete = true): NameLookup {
  const all = [...new Set(pulls.flatMap(pull => pull.context.roster.map(entry => entry.name)))];
  const lower = foldWclName(wanted);
  const exact = all.filter(name => sameWclName(name, lower));

  if (exact.length > 0) return { kind: "matched", names: exact };
  const first = all.filter(name => foldWclName(name).split(" ")[0] === lower);

  if (first.length === 1) return complete ? { kind: "matched", names: first } : { kind: "incomplete_prefix" };

  return { kind: "missing" };
}

function deathsOf(raw: WclJson | undefined): Context["deaths"] {
  const deaths = Option.getOrNull(decodeDeaths(raw));

  if (deaths === null) return null;
  const rows: NonNullable<Context["deaths"]>[number][] = [];

  for (const entry of deaths.data.entries) {
    const at = entry.deathTime ?? entry.timestamp;

    if (entry.id == null || at == null) return null;
    const by = plain((entry.killingBlow ?? entry.killingAbility ?? entry.ability)?.name ?? "", 60);

    rows.push({ id: entry.id, at, name: plain(entry.name ?? ""), by: by || null });
  }

  return rows;
}

function contextOf(report: Readonly<Record<string, WclJson>>, whole: boolean): Context | null {
  const fight = Option.getOrNull(decodeFights(report["fights"]))?.[0];
  const damage = Option.getOrNull(decodeDamage(report["damage"]));
  const start = Schema.decodeUnknownOption(Schema.Finite)(report["startTime"]);

  if (fight === undefined || damage === null || Option.isNone(start)) return null;
  const healing = Option.getOrNull(decodeHealing(report["healing"]));
  const healed = new Map((healing?.data.entries ?? []).flatMap(entry => entry.id == null ? [] : [[entry.id, entry] as const]));
  const dealt = new Map(damage.data.entries.flatMap(entry => entry.id == null ? [] : [[entry.id, entry] as const]));
  const ranks = Option.getOrNull(decodeRanks(report["ranks"]));

  return {
    whole,
    guild: Option.getOrNull(decodeGuild(report["guild"]))?.id ?? null,
    start: start.value,
    fight: { encounterID: fight.encounterID, difficulty: fight.difficulty ?? null, size: fight.size ?? null, kill: fight.kill === true, startTime: fight.startTime, endTime: fight.endTime },
    healingRead: healing !== null,
    roster: [...new Set([...dealt.keys(), ...healed.keys()])].flatMap(id => {
      const done = dealt.get(id);
      const mend = healed.get(id);

      if (done !== undefined && done.total == null) return [];
      const entry = done ?? mend;

      return entry?.type == null || NOT_PLAYER.has(entry.type) ? [] : [{
        id, name: plain(entry.name), class: plain(entry.type, 20), spec: plain(entry.icon?.split("-")[1] ?? "", 20) || null,
        itemLevel: entry.itemLevel ?? null, total: done?.total ?? 0, activeMs: done?.activeTime ?? null,
        healed: mend?.total == null ? null : { total: mend.total, overheal: mend.overheal ?? null, activeMs: mend.activeTime ?? null },
      }];
    }),
    deaths: deathsOf(report["deaths"]),
    ranks: ranks === null ? null : ranks.data.flatMap(item => (["tanks", "healers", "dps"] as const).flatMap(role => (item.roles[role]?.characters ?? []).map(character => ({ name: plain(character.name), role, percentile: character.rankPercent ?? null })))),
  };
}

const fightFields = (suffix: string, variable: string): string =>
  `fights${suffix}: fights(fightIDs: [${variable}]) { encounterID difficulty size kill startTime endTime }
  damage${suffix}: table(fightIDs: [${variable}], dataType: DamageDone) healing${suffix}: table(fightIDs: [${variable}], dataType: Healing) deaths${suffix}: table(fightIDs: [${variable}], dataType: Deaths)
  ranks${suffix}: rankings(fightIDs: [${variable}], playerMetric: dps, compare: Parses)`;

const FIGHT_KEYS = ["fights", "damage", "healing", "deaths", "ranks"] as const;

const FIGHT_QUERY = `query ReviewFight($code: String!, $fight: Int!) { reportData { report(code: $code) { startTime guild { id }
  ${fightFields("", "$fight")} } } ${QUOTA_FIELDS} }`;

function keepContext<R>(session: Session<R>, code: string, fight: number, context: Context | null): Work<Context | null, R> {
  return Effect.gen(function*() {
    if (context === null) note(session.state, "Warcraft Logs sent a fight in a shape that the bot does not understand.");
    else if (context.deaths === null || context.ranks === null || !context.healingRead) note(session.state, "The deaths, ranks or healing of a fight could not be read, so those values are not measured.");
    else if (context.whole) yield* cachePut(session.rt, code, `${CONTEXT_SCOPE}:${fight}`, context, ttlOfFight(session.rt, context));

    return context;
  });
}

export function readContext<R>(session: Session<R>, code: string, fight: number): Work<Context | null, R> {
  return Effect.gen(function*() {
    const kept = yield* cacheGet(session.rt, code, `${CONTEXT_SCOPE}:${fight}`, contextCache);

    if (kept !== null) return kept;
    const answer = yield* ask(session, FIGHT_QUERY, { code, fight });
    const report = reportOf(answer);

    if (answer === null) return null;

    return yield* keepContext(session, code, fight, report === null ? null : contextOf(report, answer.whole));
  });
}

export function readContexts<R>(session: Session<R>, code: string, fights: readonly number[], found: Map<number, Context>): Work<null, R> {
  return Effect.gen(function*() {
    const unread: number[] = [];

    for (const fight of fights) {
      const kept = yield* cacheGet(session.rt, code, `${CONTEXT_SCOPE}:${fight}`, contextCache);

      if (kept === null) unread.push(fight);
      else found.set(fight, kept);
    }

    for (let index = 0; index < unread.length && session.state.failure === null; index += CONTEXT_BATCH) {
      const batch = unread.slice(index, index + CONTEXT_BATCH);
      const variables = Object.fromEntries(batch.map((fight, at) => [`f${at}`, fight]));

      const query = `query ReviewFights($code: String!, ${batch.map((_, at) => `$f${at}: Int!`).join(", ")}) { reportData { report(code: $code) { startTime guild { id }
        ${batch.map((_, at) => fightFields(String(at), `$f${at}`)).join(" ")} } } ${QUOTA_FIELDS} }`;

      const answer = yield* session.within(ask(session, query, { code, ...variables }), null);
      const report = reportOf(answer);

      if (answer === null || report === null) continue;

      for (const [at, fight] of batch.entries()) {
        const one = Object.fromEntries(FIGHT_KEYS.flatMap(key => report[`${key}${at}`] === undefined ? [] : [[key, report[`${key}${at}`] ?? null]]));
        const context = yield* keepContext(session, code, fight, contextOf({ ...report, ...one }, answer.whole));

        if (context !== null) found.set(fight, context);
      }
    }

    return null;
  });
}

const MASTER_QUERY = `query ReviewMaster($code: String!) { reportData { report(code: $code) { masterData { actors { id name type subType } abilities { gameID name } } } } ${QUOTA_FIELDS} }`;

function masterOf(report: Readonly<Record<string, WclJson>> | null): Master | null {
  const master = Option.getOrNull(decodeMaster(report?.["masterData"]));

  return master === null ? null : {
    npcs: master.actors.flatMap(actor => actor.type === "NPC" ? [{ id: actor.id, name: plain(actor.name, 60), boss: actor.subType === "Boss" }] : []),
    spells: master.abilities.map(ability => ({ id: ability.gameID, name: plain(ability.name, 60) })),
  };
}

export function readMaster<R>(session: Session<R>, code: string, context: Context, refreshIf?: (master: Master) => boolean): Work<Master | null, R> {
  return Effect.gen(function*() {
    const sinceFight = session.rt.nowMs - (context.start + context.fight.endTime);
    const kept = yield* cacheGet(session.rt, code, MASTER_SCOPE, masterCache, sinceFight);

    if (kept !== null && refreshIf?.(kept) !== true) return kept;
    const answer = yield* ask(session, MASTER_QUERY, { code });
    const master = answer?.whole === true ? masterOf(reportOf(answer)) : null;

    if (master === null) note(session.state, "The names in a report could not be read, so casts, debuffs and damage events are not measured.");
    else yield* cachePut(session.rt, code, MASTER_SCOPE, master, ttlOfFight(session.rt, context));

    return master;
  });
}
