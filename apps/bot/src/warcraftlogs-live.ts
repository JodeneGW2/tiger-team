import type { LeaseLost } from "./capabilities/lease.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import {
  CooldownUse, DeathRecap, IntakeBody,
  type CooldownTimeline, type DeathRecaps, type FightRef, type IntakeSpike, type IntakeTimeline, type NightTrend, type TrendRow,
} from "./capabilities/live-pull-results.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { LogReportStore } from "./stores/log-report-store.ts";
import type { Priority, ReportFight, ReportMeta, WclJson } from "./warcraftlogs-client.ts";
import { cooldownOf, type CooldownKind } from "./raid-cooldowns.ts";
import { num as optNum, cacheGet, cachePut, failureRead, finish, fightLine, isBoss, isRecent, isRefusal, loadRaidReport, loadTable, pickFight, plain, refuse, type Loaded, type Read, type Refusal, type WclRuntime } from "./warcraftlogs-reads.ts";

const NOT_BOSS = "That fight is not a boss fight of the report.";

export function ttlOf(meta: ReportMeta, fight: ReportFight, nowMs: number): number {
  const ageMs = nowMs - (meta.startTime + fight.endTime);

  return fight.inProgress === true || ageMs < 300_000 ? 300 : 21_600;
}

export interface Target {
  readonly loaded: Pick<Loaded, "meta" | "partial">;
  readonly fight: ReportFight;
}

export function loadTarget<R>(rt: WclRuntime<R>, raidId: number, fightId: number): Effect.Effect<Target | Refusal, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.map(loadRaidReport(rt, raidId), loaded => {
    if (isRefusal(loaded)) return loaded;
    const fight = pickFight(loaded.meta, fightId);

    return fight === null ? refuse("no_such_fight", NOT_BOSS) : { loaded, fight };
  });
}

export const isTarget = (value: Target | Refusal): value is Target => "loaded" in value;

function fightRef(meta: ReportMeta, fight: ReportFight): FightRef {
  const line = fightLine(meta, fight);

  return { id: fight.id, boss: line.boss, result: line.result, durationSeconds: line.durationSeconds };
}

type Cached<T> = { readonly ok: true; readonly value: T; readonly partial: boolean } | { readonly ok: false; readonly failure: Refusal };

const optText = Schema.optional(Schema.NullOr(Schema.String));

const abilityEntries = <T extends typeof optNum | typeof Schema.Finite>(total: T) => Schema.Struct({
  data: Schema.Struct({ entries: Schema.Array(looseStruct({ name: Schema.String, guid: optNum, total, hitCount: optNum, uses: optNum })) }),
});

const decodeAbilityEntries = Schema.decodeUnknownOption(abilityEntries(optNum));

const decodeStrictAbilityEntries = Schema.decodeUnknownOption(abilityEntries(Schema.Finite));

const abilityCacheSchema = Schema.Struct({ total: Schema.Finite, cut: Schema.optional(Schema.Boolean), rows: Schema.Array(Schema.Struct({ id: Schema.NullOr(Schema.Finite), ability: Schema.String, damage: Schema.Finite, hits: Schema.NullOr(Schema.Finite) })) });

const abilityCache = { parse: Schema.decodeUnknownSync(abilityCacheSchema) };

type AbilityCache = typeof abilityCacheSchema.Type & { readonly cut: boolean };

const ABILITY_ROWS = 40;

export function loadAbilities<R>(rt: WclRuntime<R>, meta: ReportMeta, fight: ReportFight, priority: Priority = "essential", strict = false): Effect.Effect<Cached<AbilityCache>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const scope = strict ? `abilities:strict:${fight.id}` : `abilities:v2:${fight.id}`;
    const kept = yield* cacheGet(rt, meta.code, scope, abilityCache);

    if (kept !== null) return { ok: true, value: { ...kept, cut: kept.cut ?? kept.rows.length >= ABILITY_ROWS }, partial: false };

    if (rt.client === null) return { ok: false, failure: failureRead("disabled", null) };
    const read = yield* rt.client.abilityTable(meta.code, fight.id, "DamageTaken", priority);

    if (!read.ok) return { ok: false, failure: failureRead(read.reason, read.retryAfterSeconds) };
    const parsed = strict ? decodeStrictAbilityEntries(read.value) : decodeAbilityEntries(read.value);

    if (Option.isNone(parsed)) return { ok: false, failure: failureRead("invalid_response", null) };

    const all = parsed.value.data.entries.flatMap(entry => (entry.total ?? 0) > 0 ? [{ id: entry.guid ?? null, ability: plain(entry.name, 60), damage: Math.round(entry.total ?? 0), hits: entry.hitCount ?? entry.uses ?? null }] : [])
      .sort((a, b) => b.damage - a.damage);

    const value: AbilityCache = { total: all.reduce((sum, row) => sum + row.damage, 0), cut: all.length > ABILITY_ROWS, rows: all.slice(0, ABILITY_ROWS) };

    if (!read.partial) yield* cachePut(rt, meta.code, scope, value, ttlOf(meta, fight, rt.nowMs));

    return { ok: true, value, partial: read.partial };
  });
}

const BUCKET_SECONDS = 10;

const MAX_EVENT_PAGES = 3;

const SPIKES = 5;

const decodeDamageEvents = Schema.decodeUnknownOption(Schema.Array(looseStruct({ timestamp: Schema.Finite, type: Schema.String, abilityGameID: optNum, amount: optNum })));

interface Bucket {
  total: number;
  byAbility: Map<number, number>;
}

const intakeCache = {
  parse: Schema.decodeUnknownSync(Schema.Struct({ body: IntakeBody, notes: Schema.Array(Schema.String) })),
};

export function readIntake<R>(rt: WclRuntime<R>, raidId: number, fightId: number): Effect.Effect<Read<IntakeTimeline>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const target = yield* loadTarget(rt, raidId, fightId);

    if (!isTarget(target)) return target;
    const { loaded, fight } = target;
    const scope = `intake:v2:${fight.id}`;
    const kept = yield* cacheGet(rt, loaded.meta.code, scope, intakeCache);

    if (kept !== null) return finish(loaded.partial, { raid: raidId, fight: fightRef(loaded.meta, fight), bucketSeconds: BUCKET_SECONDS, ...kept.body }, [...kept.notes]);

    const client = rt.client;

    if (client === null) return failureRead("disabled", null);

    const readDamage = (): Effect.Effect<Refusal | { readonly buckets: Map<number, Bucket>; readonly notes: string[]; readonly partial: boolean; readonly incomplete: boolean; readonly truncated: boolean; readonly coveredTo: number; readonly firstIncompleteBucket: number | null }, LeaseLost, R> => Effect.gen(function*() {
      const buckets = new Map<number, Bucket>();
      const notes: string[] = [];
      let partial = loaded.partial;
      let incomplete = false;
      let truncated = false;
      let partialEvents = false;
      let missingAmount = false;
      let firstIncompleteBucket: number | null = null;
      let from = fight.startTime;
      let confirmedTo = fight.startTime;

      for (let page = 1; page <= MAX_EVENT_PAGES; page += 1) {
        const read = yield* client.events(loaded.meta.code, fight.id, "DamageTaken", from, fight.endTime, "essential");

        if (!read.ok) {
          if (page === 1) return failureRead(read.reason, read.retryAfterSeconds);
          partial = true;
          incomplete = true;
          truncated = true;
          notes.push("Warcraft Logs stopped answering. The end of the fight is missing.");
          break;
        }

        const events = decodeDamageEvents(read.value.events);

        if (Option.isNone(events)) {
          if (page === 1) return failureRead("invalid_response", null);
          partial = true;
          incomplete = true;
          truncated = true;
          notes.push("Warcraft Logs sent malformed damage events. The end of the fight is missing.");
          break;
        }

        if (read.partial) {
          partial = true;
          incomplete = true;
          truncated = true;
          partialEvents = true;
        }

        for (const event of events.value) {
          if (event.type !== "damage") continue;

          if (event.amount === null || event.amount === undefined) {
            const index = Math.max(0, Math.floor((event.timestamp - fight.startTime) / 1_000 / BUCKET_SECONDS));

            if (firstIncompleteBucket === null || index < firstIncompleteBucket) firstIncompleteBucket = index;
            missingAmount = true;
            incomplete = true;
            truncated = true;
            continue;
          }

          if (event.amount <= 0) continue;
          const index = Math.max(0, Math.floor((event.timestamp - fight.startTime) / 1_000 / BUCKET_SECONDS));
          const bucket = buckets.get(index) ?? { total: 0, byAbility: new Map<number, number>() };
          bucket.total += event.amount;

          if (event.abilityGameID !== null && event.abilityGameID !== undefined) bucket.byAbility.set(event.abilityGameID, (bucket.byAbility.get(event.abilityGameID) ?? 0) + event.amount);
          buckets.set(index, bucket);
        }

        if (read.value.next === null) break;

        if (read.value.next <= from) {
          partial = true;
          incomplete = true;
          truncated = true;
          notes.push("Warcraft Logs returned a non-advancing event cursor. The end of the fight is missing.");
          break;
        }

        from = read.value.next;

        if (!incomplete) confirmedTo = from;

        if (page === MAX_EVENT_PAGES) {
          partial = true;
          incomplete = true;
          truncated = true;
          notes.push(`The fight has more than ${MAX_EVENT_PAGES * 10_000} damage events. Only the start of it is counted.`);
        }
      }

      if (partialEvents) notes.push("Warcraft Logs returned partial damage events for this fight.");

      if (missingAmount) {
        partial = true;
        incomplete = true;
        notes.push("Some damage events had no damage amount, so totals are incomplete.");
      }

      return { buckets, notes, partial, incomplete, truncated, coveredTo: confirmedTo, firstIncompleteBucket };
    });

    const [paged, abilities, deaths] = yield* Effect.all([readDamage(), loadAbilities(rt, loaded.meta, fight), loadTable(rt, loaded.meta, fight, "deaths", "optional")], { concurrency: "unbounded" });

    if ("status" in paged) return paged;
    const { buckets, notes } = paged;
    let partial = paged.partial;
    const names = new Map(abilities.ok ? abilities.value.rows.flatMap(row => row.id === null ? [] : [[row.id, row.ability] as const]) : []);

    if (!abilities.ok) {
      partial = true;
      notes.push("The ability names are missing: an ability shows as its game number.");
    } else {
      if (abilities.partial) {
        partial = true;
        notes.push("The ability names are partial: some abilities may show as game numbers.");
      }

      if (abilities.value.cut) {
        partial = true;
        notes.push("The ability list was cut short: some abilities may show as game numbers.");
      }
    }

    const duration = Math.max(1, Math.round((fight.endTime - fight.startTime) / 1_000));
    const count = Math.ceil(duration / BUCKET_SECONDS);
    const totalTaken = [...buckets.values()].reduce((sum, bucket) => sum + bucket.total, 0);
    const average = totalTaken / duration;

    const spikes = [...buckets.entries()].sort((a, b) => b[1].total - a[1].total).slice(0, SPIKES).sort((a, b) => a[0] - b[0]).map(([index, bucket]): IntakeSpike => ({
      atSeconds: index * BUCKET_SECONDS,
      taken: Math.round(bucket.total),
      perSecond: Math.round(bucket.total / BUCKET_SECONDS),
      timesAverage: average === 0 ? 0 : Math.round(bucket.total / BUCKET_SECONDS / average * 10) / 10,
      abilities: [...bucket.byAbility.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id, damage]) => ({ id, ability: names.get(id) ?? `ability ${id}`, damage: Math.round(damage) })),
    }));

    if (!deaths.ok) {
      partial = true;
      notes.push(deaths.failure.message);
    } else {
      if (deaths.partial) {
        partial = true;
        notes.push("The death table is partial, so some deaths may be missing.");
      }

      if (deaths.rows.truncated) {
        partial = true;
        notes.push("The death table was truncated, so later deaths may be missing.");
      }

      if (deaths.rows.rows.some(row => row.value === null)) {
        partial = true;
        notes.push("Some deaths had no timestamp and were omitted from the timeline.");
      }
    }

    const timedDeaths = deaths.ok ? deaths.rows.rows.flatMap(row => row.value === null ? [] : [{ name: row.name, atSeconds: row.value }]) : [];

    if (timedDeaths.length > 10) {
      partial = true;
      notes.push("The fight has more than 10 deaths, so only the first 10 are shown.");
    }

    const baseMeasuredCount = paged.truncated
      ? Math.min(count, Math.max(Math.max(0, Math.floor((paged.coveredTo - fight.startTime) / 1_000 / BUCKET_SECONDS)), buckets.size === 0 ? 0 : Math.max(...buckets.keys()) + 1))
      : count;

    const measuredCount = paged.firstIncompleteBucket === null ? baseMeasuredCount : Math.min(baseMeasuredCount, paged.firstIncompleteBucket);

    if (count > 120) {
      partial = true;
      notes.push("The timeline exceeds 120 buckets, so only the first 120 buckets are shown.");
    }

    if (buckets.size === 0 && !paged.incomplete) notes.push("The log has no damage taken events for this fight.");

    const body = {
      totalTaken: Math.round(totalTaken),
      averagePerSecond: Math.round(average),
      bucketsK: Array.from({ length: Math.min(measuredCount, 120) }, (_, index) => Math.round((buckets.get(index)?.total ?? 0) / 1_000)),
      spikes,
      deaths: timedDeaths.slice(0, 10),
    };

    if (!partial) yield* cachePut(rt, loaded.meta.code, scope, { body, notes }, ttlOf(loaded.meta, fight, rt.nowMs));

    return finish(partial, { raid: raidId, fight: fightRef(loaded.meta, fight), bucketSeconds: BUCKET_SECONDS, ...body }, notes);
  });
}

const deathAbility = looseStruct({ name: optText, guid: optNum });

const deathEvents = Schema.Array(looseStruct({
  type: Schema.String, timestamp: Schema.Finite, targetID: optNum,
  killingAbility: Schema.optional(Schema.NullOr(deathAbility)), abilityGameID: optNum,
}));

const decodeDeathEvents = Schema.decodeUnknownOption(deathEvents);

const deathEntries = Schema.Struct({
  data: Schema.Struct({
    entries: Schema.Array(looseStruct({
      name: Schema.String,
      id: optNum,
      type: optText,
      deathTime: optNum,
      timestamp: optNum,
      killingBlow: Schema.optional(Schema.NullOr(deathAbility)),
      killingAbility: Schema.optional(Schema.NullOr(deathAbility)),
      ability: Schema.optional(Schema.NullOr(deathAbility)),
      events: Schema.optional(Schema.NullOr(Schema.Array(looseStruct({ timestamp: optNum, type: optText, amount: optNum, ability: Schema.optional(Schema.NullOr(deathAbility)), source: Schema.optional(Schema.NullOr(looseStruct({ name: optText }))) })))),
    })),
  }),
});

const decodeDeathEntries = Schema.decodeUnknownOption(deathEntries);

const recapCacheSchema = Schema.Struct({ count: Schema.Int, rows: Schema.Array(DeathRecap) });

const recapCache = { parse: Schema.decodeUnknownSync(recapCacheSchema) };

type RecapCache = typeof recapCacheSchema.Type;

const RECAP_DEATHS = 10;

const RECAP_HITS = 4;

export function readDeathRecaps<R>(rt: WclRuntime<R>, raidId: number, fightId: number): Effect.Effect<Read<DeathRecaps>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.flatMap(loadTarget(rt, raidId, fightId), target =>
    isTarget(target) ? readDeaths(rt, target, "essential") : Effect.succeed(target));
}

export function readDeaths<R>(rt: WclRuntime<R>, target: Target, priority: Priority): Effect.Effect<Read<DeathRecaps>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const { loaded, fight } = target;
    const scope = `recaps:v2:${fight.id}`;
    const kept = yield* cacheGet(rt, loaded.meta.code, scope, recapCache);
    const client = rt.client;

    if (kept !== null) return deathResult(target, kept, kept.count, false);

    if (client === null) return failureRead("disabled", null);
    const read = yield* client.table(loaded.meta.code, fight.id, "Deaths", priority);

    if (!read.ok) return failureRead(read.reason, read.retryAfterSeconds);
    const parsed = decodeDeathEntries(read.value);

    if (Option.isNone(parsed)) return failureRead("invalid_response", null);
    const entries = parsed.value.data.entries;
    const data = entries.map(entry => ({ entry, at: entry.deathTime ?? entry.timestamp ?? null, blow: entry.killingBlow ?? entry.killingAbility ?? entry.ability }));
    let incomplete = read.partial;

    if (data.some(row => row.at === null || row.blow?.name == null)) {
      const [eventsRead, actors] = yield* Effect.all([
        client.events(loaded.meta.code, fight.id, "Deaths", fight.startTime, fight.endTime, priority, { limit: 200 }),
        data.some(row => row.entry.id == null) ? loadActors(rt, loaded.meta) : Effect.succeed(null),
      ], { concurrency: "unbounded" });

      const events = eventsRead.ok ? decodeDeathEvents(eventsRead.value.events) : null;

      if (eventsRead.ok && !eventsRead.partial && eventsRead.value.next === null && events !== null && Option.isSome(events)) {
        const deaths = events.value.filter(event => event.type === "death");
        const byName = new Map<string, number | null>();

        for (const [id, name] of actors ?? []) byName.set(name, byName.has(name) ? null : id);
        const actorOf = (row: typeof data[number]) => row.entry.id ?? byName.get(plain(row.entry.name)) ?? null;

        const ids = new Set(data.flatMap(row => {
          const id = actorOf(row);

          return id === null ? [] : [id];
        }));

        const needsNames = deaths.some(event => event.killingAbility?.name == null && event.abilityGameID != null);
        const abilities = needsNames ? yield* loadAbilities(rt, loaded.meta, fight, priority) : null;
        const names = new Map(abilities?.ok === true ? abilities.value.rows.map(row => [row.id, row.ability]) : []);

        for (const id of ids) {
          const rows = data.filter(row => actorOf(row) === id);
          const matches = deaths.filter(event => event.targetID === id).sort((a, b) => a.timestamp - b.timestamp);

          for (const row of rows) {
            if (row.at === null) continue;
            const index = matches.findIndex(event => event.timestamp === row.at);
            const event = index < 0 ? undefined : matches.splice(index, 1)[0];

            if (event !== undefined) row.blow = deathBlow(row.blow, event, names);
          }

          const missing = rows.filter(row => row.at === null);

          if (missing.length !== matches.length) continue;

          for (const [index, row] of missing.entries()) {
            const event = matches[index];

            if (event === undefined) continue;
            row.at = event.timestamp;
            row.blow = deathBlow(row.blow, event, names);
          }
        }
      } else {
        incomplete = true;
      }
    }

    const rows = data.map(({ entry, at, blow }): DeathRecap => {
      const hits = entry.events?.filter(event => event.type === "damage" && (event.amount ?? 0) > 0 && event.timestamp != null).slice(-RECAP_HITS);

      return {
        name: plain(entry.name),
        class: entry.type == null ? null : plain(entry.type, 20),
        atSeconds: at === null ? null : Math.max(0, Math.round((at - fight.startTime) / 100) / 10),
        killedBy: plain(blow?.name ?? "", 60) || null,
        killedById: blow?.guid ?? null,
        lastHits: hits === undefined || at === null ? null : hits.map(event => ({ id: event.ability?.guid ?? null, ability: plain(event.ability?.name ?? "unknown", 60), amount: Math.round(event.amount ?? 0), from: event.source?.name == null ? null : plain(event.source.name, 40), secondsBefore: Math.max(0, Math.round((at - (event.timestamp ?? at)) / 100) / 10) })),
      };
    }).sort((a, b) => (a.atSeconds ?? Number.MAX_SAFE_INTEGER) - (b.atSeconds ?? Number.MAX_SAFE_INTEGER));

    const recap = { count: rows.length, rows: rows.slice(0, RECAP_DEATHS) };

    if (!incomplete) yield* cachePut(rt, loaded.meta.code, scope, recap, ttlOf(loaded.meta, fight, rt.nowMs));

    return deathResult(target, recap, read.partial ? null : recap.count, incomplete);
  });
}

function deathBlow(blow: typeof deathAbility.Type | null | undefined, event: (typeof deathEvents.Type)[number], names: ReadonlyMap<number | null, string>) {
  const guid = blow?.guid ?? event.killingAbility?.guid ?? event.abilityGameID ?? null;

  return { guid, name: blow?.name ?? event.killingAbility?.name ?? names.get(guid) ?? null };
}

function deathResult(target: Target, recap: RecapCache, count: number | null, incomplete: boolean): Read<DeathRecaps> {
  const { loaded, fight } = target;
  const { rows } = recap;
  const notes: string[] = [];

  if (rows.length === 0) notes.push("The log has no deaths for this fight.");

  if (rows.some(row => row.atSeconds === null || row.killedBy === null)) notes.push("The log has no time or cause for some deaths.");

  if (rows.length > 0 && rows.every(row => row.lastHits === null)) notes.push("The log has no events before the deaths, so the last hits are missing.");

  return finish(loaded.partial || incomplete || rows.some(row => row.atSeconds === null || row.killedBy === null), { fight: fightRef(loaded.meta, fight), count, deaths: rows }, notes);
}

const actorCache = { parse: Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.Finite, name: Schema.String }))) };

export function loadActors<R>(rt: WclRuntime<R>, meta: ReportMeta): Effect.Effect<ReadonlyMap<number, string> | null, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    let list = yield* cacheGet(rt, meta.code, "actors", actorCache);

    if (list === null) {
      if (rt.client === null) return null;
      const read = yield* rt.client.actors(meta.code, "optional");

      if (!read.ok) return null;
      list = read.value.map(actor => ({ id: actor.id, name: plain(actor.name, 40) }));

      if (!read.partial) yield* cachePut(rt, meta.code, "actors", list, isRecent(meta, rt.nowMs) ? 300 : 21_600);
    }

    return new Map(list.map(actor => [actor.id, actor.name] as const));
  });
}

const decodeCastAbilities = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Struct({ entries: Schema.Array(looseStruct({ name: Schema.String, guid: optNum, total: optNum })) }) }));

const decodeCastEvents = Schema.decodeUnknownOption(Schema.Array(looseStruct({ timestamp: Schema.Finite, sourceID: optNum, abilityGameID: optNum })));

const decodePlayerEntries = Schema.decodeUnknownOption(Schema.Struct({
  data: Schema.Struct({ entries: Schema.Array(looseStruct({ name: Schema.String, abilities: Schema.optional(Schema.NullOr(Schema.Array(looseStruct({ name: Schema.String, guid: optNum, total: optNum })))) })) }),
}));

const decodeAuraEntries = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Struct({ auras: Schema.Array(looseStruct({ name: Schema.String, guid: optNum, totalUses: optNum })) }) }));

const cooldownCache = { parse: Schema.decodeUnknownSync(Schema.Struct({ uses: Schema.Array(CooldownUse), truncated: Schema.Boolean })) };

const USES = 40;

const COOLDOWN_EVENTS = 100;

type Seen = { readonly who: string | null; readonly spell: string; readonly id: number | null; readonly kind: CooldownKind };

function tableUses(table: "healing" | "buffs", raw: WclJson): Seen[] | null {
  if (table === "buffs") {
    const parsed = decodeAuraEntries(raw);

    return Option.isSome(parsed) ? parsed.value.data.auras.flatMap(aura => {
      const known = cooldownOf(aura.name);

      return known !== null && (aura.totalUses ?? 0) > 0 ? [{ who: null, spell: known.name, id: aura.guid ?? null, kind: known.kind }] : [];
    }) : null;
  }

  const parsed = decodePlayerEntries(raw);

  return Option.isSome(parsed) ? parsed.value.data.entries.flatMap(entry => (entry.abilities ?? []).flatMap(ability => {
    const known = cooldownOf(ability.name);

    return known !== null && (ability.total ?? 0) > 0 ? [{ who: plain(entry.name), spell: known.name, id: ability.guid ?? null, kind: known.kind }] : [];
  })) : null;
}

export function readCooldownTimeline<R>(rt: WclRuntime<R>, raidId: number, fightId: number): Effect.Effect<Read<CooldownTimeline>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.flatMap(loadTarget(rt, raidId, fightId), target =>
    isTarget(target) ? readCooldowns(rt, target) : Effect.succeed(target));
}

export function readCooldowns<R>(rt: WclRuntime<R>, target: Target): Effect.Effect<Read<CooldownTimeline>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const { loaded, fight } = target;
    const scope = `cooldowns:v4:${fight.id}`;
    const kept = yield* cacheGet(rt, loaded.meta.code, scope, cooldownCache);

    if (kept !== null) return finish(loaded.partial, kept.truncated ? { fight: fight.id, uses: kept.uses, truncated: true } : { fight: fight.id, uses: kept.uses }, []);
    const client = rt.client;

    if (client === null) return failureRead("disabled", null);
    const code = loaded.meta.code;
    const [casts, healing, buffs] = yield* Effect.all([client.abilityTable(code, fight.id, "Casts", "optional"), client.table(code, fight.id, "Healing", "optional"), client.table(code, fight.id, "Buffs", "optional")], { concurrency: "unbounded" });

    if (!casts.ok && !healing.ok && !buffs.ok) return failureRead(casts.reason, casts.retryAfterSeconds);
    const castsRead = casts.ok ? decodeCastAbilities(casts.value) : null;
    const notes: string[] = [];
    const listed = new Map<number, NonNullable<ReturnType<typeof cooldownOf>>>();
    const uses: CooldownUse[] = [];
    let partial = loaded.partial;

    if (!casts.ok || castsRead === null || Option.isNone(castsRead)) {
      partial = true;
      notes.push("The casts could not be read, so the cast times are missing.");
    } else {
      partial = partial || casts.partial;

      for (const entry of castsRead.value.data.entries) {
        const known = cooldownOf(entry.name);

        if (known === null || (entry.total ?? 0) <= 0) continue;

        if (entry.guid === null || entry.guid === undefined) {
          partial = true;
          notes.push(`The casts table has no spell id for ${plain(known.name, 40)}, so its cast time is missing.`);
        } else {
          listed.set(entry.guid, known);
        }
      }
    }

    const ids = new Map([...listed].map(([id, known]) => [known.name, id] as const));

    if (listed.size > 0) {
      const [read, names] = yield* Effect.all([
        client.events(code, fight.id, "Casts", fight.startTime, fight.endTime, "optional", { limit: COOLDOWN_EVENTS, filter: `type = "cast" and ability.id in (${[...listed.keys()].join(",")})` }),
        loadActors(rt, loaded.meta),
      ], { concurrency: "unbounded" });

      const events = read.ok ? decodeCastEvents(read.value.events) : null;

      if (!read.ok || events === null || Option.isNone(events)) {
        partial = true;
        notes.push("The cast events could not be read, so the cast times are missing.");
      } else {
        partial = partial || read.partial || read.value.next !== null;

        for (const event of events.value) {
          const known = event.abilityGameID === null || event.abilityGameID === undefined ? undefined : listed.get(event.abilityGameID);

          if (known !== undefined) uses.push({ who: event.sourceID === null || event.sourceID === undefined ? null : names?.get(event.sourceID) ?? `#${event.sourceID}`, spell: known.name, id: event.abilityGameID ?? null, kind: known.kind, t: Math.max(0, Math.round((event.timestamp - fight.startTime) / 100) / 10), seen: "cast" });
        }
      }
    }

    for (const [table, read] of [["healing", healing], ["buffs", buffs]] as const) {
      const rows = read.ok ? tableUses(table, read.value) : null;

      if (rows === null || !read.ok || read.partial) partial = true;

      for (const row of rows ?? []) {
        const seen = uses.some(use => use.spell === row.spell && (row.who === null || use.who === row.who));

        if (!seen) uses.push({ ...row, id: row.id ?? ids.get(row.spell) ?? null, t: null, seen: table });
      }
    }

    uses.sort((a, b) => (a.t ?? Number.MAX_SAFE_INTEGER) - (b.t ?? Number.MAX_SAFE_INTEGER) || a.spell.localeCompare(b.spell));
    const shown = uses.slice(0, USES);
    const truncated = uses.length > USES;

    if (truncated) notes.push(`The log has ${uses.length} cooldown rows. Only the first ${USES} are listed: the latest ones are cut off.`);

    if (!partial) yield* cachePut(rt, code, scope, { uses: shown, truncated }, ttlOf(loaded.meta, fight, rt.nowMs));

    if (shown.length === 0) notes.push("No listed raid cooldown or battle resurrection was seen in the casts, healing or buffs of this fight, as far as the log shows. Say \"not seen\", not \"not used\".");

    return finish(partial, truncated ? { fight: fight.id, uses: shown, truncated: true } : { fight: fight.id, uses: shown }, notes);
  });
}

const TREND_ROWS = 12;

export function readNightTrend<R>(rt: WclRuntime<R>, raidId: number, boss: string | null): Effect.Effect<Read<NightTrend>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const loaded = yield* loadRaidReport(rt, raidId);

    if (isRefusal(loaded)) return loaded;
    const wanted = boss === null ? null : plain(boss, 60).toLowerCase();
    const seen = new Map<string, number>();

    const matches = (loaded.meta.fights ?? []).filter(isBoss).flatMap(fight => {
      const name = plain(fight.name, 60);
      const number = (seen.get(name) ?? 0) + 1;
      seen.set(name, number);

      return fight.inProgress !== true && (wanted === null || name.toLowerCase() === wanted) ? [{ fight, number }] : [];
    });

    const ended = matches.slice(-TREND_ROWS);
    const truncated = matches.length > ended.length;

    const tables = yield* Effect.all(ended.map(({ fight }) => loadTable(rt, loaded.meta, fight, "deaths", "optional")), { concurrency: "unbounded" });
    let partial = loaded.partial;

    const pulls = ended.map(({ fight, number }, index): TrendRow => {
      const line = fightLine(loaded.meta, fight);
      const table = tables[index];
      const rows = table?.ok === true ? table.rows.rows : null;

      if (table?.ok !== true || table.partial || table.rows.truncated) partial = true;
      const counts = new Map<string, number>();

      for (const row of rows ?? []) if (row.label !== null) counts.set(row.label, (counts.get(row.label) ?? 0) + 1);
      const [top] = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      const first = rows?.find(row => row.value !== null);

      return {
        pull: number, fight: fight.id, boss: line.boss, result: line.result, left: line.result === "kill" ? 0 : line.wipePercent, seconds: line.durationSeconds,
        deaths: rows === null ? null : rows.length,
        first: first === undefined || first.value === null ? null : { who: first.name, by: first.label, at: first.value },
        top: top === undefined ? null : { ability: top[0], deaths: top[1] },
      };
    });

    const notes = pulls.length === 0 ? ["No ended boss pull matches."] : [];

    if (truncated) notes.push(`Only the last ${ended.length} of ${matches.length} matching pulls are shown.`);

    return finish(partial || truncated, { pulls, totalPulls: matches.length, truncated }, notes);
  });
}
