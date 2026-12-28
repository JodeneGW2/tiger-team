import { LeaseLost } from "./capabilities/lease.ts";
import { Temporal } from "@js-temporal/polyfill";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { Row } from "./capabilities/log-results.ts";
import type { LogRead } from "./capabilities/warcraftlogs.ts";
import type {
  Baseline, BossLine, BossStats, CompareLine, Comparison, Counted, DeathCluster, FightLine, FightSection, LogFailure, MostHit, NightSummary, PlayerFight, PlayerNight, PullCard, PullDeaths, PullPosition,
} from "./capabilities/log-results.ts";
import * as Option from "effect/Option";
import { looseStruct } from "@tiger/core/schema";
import { recoverEffectVoid } from "./background-failures.ts";
import { D1Failed } from "./stores/d1.ts";
import { LogReportStore, type LinkedRaidRow } from "./stores/log-report-store.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import type { WclClientStores } from "./warcraftlogs-service.ts";
import { createWclClient, d1Budget, reportSchema, reportUrl, wclConfig, type WclTransport, type Priority, type ReportFight, type ReportMeta, type TableKind, type WclClient, type WclEnv, type WclFailure, type WclJson, type WclResult } from "./warcraftlogs-client.ts";
import type { Section } from "./capabilities/warcraftlogs-sections.ts";
import { readLink, readLiveReport } from "./warcraftlogs-link.ts";

const MAX_CACHE_ROWS = 400;

const MAX_TABLE_ROWS = 40;

const SHOWN_ROWS = 12;

const RECENT_MS = 2 * 60 * 60_000;

const SETTLED_MS = 300_000;

const MAX_FIGHTS = 30;

const MAX_PLAYER_FIGHTS = 14;

const MAX_CACHE_BYTES = 64_000;

const CONCURRENCY = 6;

const DEFAULT_READ_MS = 90_000;

export const dieOnLease = <A, R>(program: Effect.Effect<A, D1Failed | LeaseLost, R>): Effect.Effect<A, D1Failed, R> =>
  Effect.catch(program, error => error instanceof D1Failed ? Effect.fail(error) : Effect.die(error));

export type WclStores = WclClientStores | LogReportStore;

export interface WclRuntime<R = never> {
  readonly client: WclClient<R> | null;
  readonly guildId: number;
  readonly nowMs: number;
  readonly clock: () => number;
  readonly readMs: number;
  readonly pinned?: string | undefined;
}

export interface WclRuntimeOptions {
  readonly clock?: () => number;
  readonly readMs?: number;
  readonly timeoutMs?: number | undefined;
  readonly pinned?: string | undefined;
}

export function wclRuntime<R = never>(env: WclEnv, transport: WclTransport<R>, now: string, options: WclRuntimeOptions = {}): Effect.Effect<WclRuntime<R | WclClientStores>> {
  const config = wclConfig(env);
  const nowMs = Date.parse(now);

  const base = {
    guildId: config?.guildId ?? 0,
    nowMs,
    clock: options.clock ?? Date.now,
    readMs: options.readMs ?? DEFAULT_READ_MS,
    pinned: options.pinned,
  };

  if (config === null) return Effect.succeed({ ...base, client: null });

  return Effect.succeed({ ...base, client: createWclClient(config, { fetch: transport, now: () => nowMs, budget: d1Budget(() => nowMs), timeoutMs: options.timeoutMs }) });
}

const MISSING_NOTE = "Some log data is missing.";

export const SLOW_NOTE = "Warcraft Logs was slow, so the read stopped early. Ask again for the rest.";

export function finish<T>(partial: boolean, data: T, notes: string[]): Read<T> {
  if (partial && !notes.includes(MISSING_NOTE)) notes.push(MISSING_NOTE);

  return { status: partial ? "partial" : "ok", data, notes };
}

function forEachBounded<T, E, R>(
  rt: Pick<WclRuntime, "clock">,
  deadline: number,
  items: readonly T[],
  work: (item: T, index: number) => Effect.Effect<"go" | "stop", E, R>,
): Effect.Effect<"done" | "late" | "stopped", E, R> {
  return Effect.gen(function*() {
    let next = 0;
    let stopped = false;
    let late = false;

    const worker: Effect.Effect<void, E, R> = Effect.gen(function*() {
      while (!stopped && !late && next < items.length) {
        if (rt.clock() >= deadline) {
          late = true;

          return;
        }

        const index = next;
        const item = items[index];
        next += 1;

        if (item !== undefined && (yield* work(item, index)) === "stop") stopped = true;
      }
    });

    yield* Effect.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker), { concurrency: "unbounded" });

    return stopped ? "stopped" : late ? "late" : "done";
  });
}

export type Read<T> = LogRead<T>;

export type Refusal = typeof LogFailure.Type;

export function refuse(status: Refusal["status"], message: string, retryAfterSeconds: number | null = null): Refusal {
  return { status, message, retryAfterSeconds };
}

export function failureRead(reason: WclFailure, retryAfterSeconds: number | null): Refusal {
  return Match.value(reason).pipe(
    Match.when("disabled", () => refuse("disabled", "Warcraft Logs is not set up for the bot yet.")),
    Match.whenOr("deferred", "rate_limited", () => refuse("deferred", `Warcraft Logs reads are paused because the points of this hour are nearly spent.${retryAfterSeconds === null ? "" : ` Try again in about ${Math.ceil(retryAfterSeconds / 60)} minutes.`}`, retryAfterSeconds)),
    Match.when("not_found", () => refuse("not_found", "Warcraft Logs has no report for the linked code.")),
    Match.when("access_denied", () => refuse("access_denied", "Warcraft Logs refused the read. The report may not be public.")),
    Match.whenOr("temporary_failure", "invalid_response", () => refuse("unavailable", "Warcraft Logs gave no usable answer. Try again in a few minutes.")),
    Match.exhaustive,
  );
}

export function plain(text: string, max = 40): string {
  const cleaned = text.replace(/[\p{Cc}​-‏‪-‮]/gu, " ").replace(/[@#<>*_~`|\\[\]()]/gu, "").replace(/\s+/gu, " ").trim();

  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1).trimEnd()}…`;
}

export const foldWclName = (name: string): string => plain(name, 40).toLowerCase();

export const sameWclName = (left: string, right: string): boolean => foldWclName(left) === foldWclName(right);

const metaCacheSchema = { parse: Schema.decodeUnknownSync(reportSchema) };

const tableRows = Schema.Struct({
  rows: Schema.Array(Row),
  truncated: Schema.Boolean,
  total: Schema.optional(Schema.NullOr(Schema.Finite)),
});

export type Rows = typeof tableRows.Type;

const rowsSchema = { parse: Schema.decodeUnknownSync(tableRows) };

const kickRowsSchema = { parse: Schema.decodeUnknownSync(Schema.Struct({ ...tableRows.fields, total: Schema.NullOr(Schema.Finite) })) };

export function cacheGet<T>(rt: Pick<WclRuntime, "nowMs">, code: string, scope: string, schema: { readonly parse: (data: Schema.Json) => T }, maxAgeMs?: number): Effect.Effect<T | null, D1Failed, LogReportStore> {
  return Effect.map(
    Effect.flatMap(LogReportStore, store => store.readCache(code, scope, new Date(rt.nowMs).toISOString())),
    row => {
      if (row === null) return null;

      if (maxAgeMs !== undefined && Date.parse(row.fetched_at) <= rt.nowMs - maxAgeMs) return null;

      try {
        return schema.parse(JSON.parse(row.body));
      } catch {
        return null;
      }
    },
  );
}

export function cachePut<T>(rt: Pick<WclRuntime, "nowMs">, code: string, scope: string, value: T, ttlSeconds: number): Effect.Effect<void, never, LogReportStore> {
  const body = JSON.stringify(value);

  if (body.length > MAX_CACHE_BYTES) return Effect.void;
  const now = new Date(rt.nowMs).toISOString();

  return recoverEffectVoid(
    "warcraftlogs_reads_recovery",
    "put_cache",
    Effect.flatMap(LogReportStore, store => store.putCache({
      reportCode: code,
      scope,
      body,
      now,
      expiresAt: new Date(rt.nowMs + ttlSeconds * 1_000).toISOString(),
      maxRows: MAX_CACHE_ROWS,
    })),
  );
}

export function isRecent(meta: ReportMeta, nowMs: number): boolean {
  return nowMs - meta.endTime < RECENT_MS || (meta.fights ?? []).some(fight => fight.inProgress === true);
}

const FIGHTS_SCOPE = "fights";

export function refreshReport<R>(rt: WclRuntime<R>, code: string, priority: Priority): Effect.Effect<WclResult<ReportMeta>, LeaseLost, LogReportStore | R> {
  const { client } = rt;

  if (client === null) return Effect.succeed({ ok: false, reason: "disabled", retryAfterSeconds: null });

  return Effect.gen(function*() {
    const read = yield* client.reportFights(code, priority);

    if (read.ok && !read.partial) yield* cachePut(rt, code, FIGHTS_SCOPE, read.value, isRecent(read.value, rt.nowMs) ? 300 : 3_600);

    return read;
  });
}

function loadMeta<R>(rt: WclRuntime<R>, code: string, priority: Priority): Effect.Effect<WclResult<ReportMeta>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const kept = yield* cacheGet(rt, code, FIGHTS_SCOPE, metaCacheSchema);

    if (kept !== null) return { ok: true, value: kept, partial: false };

    return yield* refreshReport(rt, code, priority);
  });
}

export const num = Schema.optional(Schema.NullOr(Schema.Finite));

const nullishText = Schema.optional(Schema.NullOr(Schema.String));

const entryTable = Schema.Struct({
  data: Schema.Struct({
    entries: Schema.Array(looseStruct({
      name: Schema.String,
      total: num,
      deathTime: num,
      timestamp: num,
      killingBlow: Schema.optional(Schema.NullOr(looseStruct({ name: nullishText }))),
      killingAbility: Schema.optional(Schema.NullOr(looseStruct({ name: nullishText }))),
      ability: Schema.optional(Schema.NullOr(looseStruct({ name: nullishText }))),
      abilities: Schema.optional(Schema.NullOr(Schema.Array(looseStruct({ name: Schema.String, total: num })))),
    })),
  }),
});

const decodeEntryTableOption = Schema.decodeUnknownOption(entryTable);

const auraTable = Schema.Struct({
  data: Schema.Struct({
    auras: Schema.Array(looseStruct({ name: Schema.String, totalUptime: num, totalUses: num })),
  }),
});

const decodeAuraTableOption = Schema.decodeUnknownOption(auraTable);

const rankingsTable = Schema.Struct({
  data: Schema.Array(looseStruct({
    roles: Schema.Record(Schema.String, looseStruct({
      characters: Schema.Array(looseStruct({ name: Schema.String, rankPercent: num, amount: num, spec: nullishText })),
    })),
  })),
});

const decodeRankingsTableOption = Schema.decodeUnknownOption(rankingsTable);

const CONSUMABLE = /^(?:flask of|elixir of|greater .* elixir|spirit of zanza|juju|mageblood|greater .* potion|major .* potion|well fed|winterfall firewater|rumsey rum|dense dynamite|blessed sunfruit|sagefish delight|smoked desert dumplings|nightfin soup|runn tum tuber)/iu;

const KIND_OF: Readonly<Record<Exclude<Section, "consumables" | "parses">, TableKind>> = {
  deaths: "Deaths", damage_done: "DamageDone", healing: "Healing", damage_taken: "DamageTaken", buffs: "Buffs", interrupts: "Interrupts", dispels: "Dispels",
};

const sortDesc = (rows: readonly Row[]): Row[] => [...rows].sort((a, b) => (b.value ?? -1) - (a.value ?? -1));

function cap(rows: readonly Row[]): Rows {
  return { rows: rows.slice(0, MAX_TABLE_ROWS), truncated: rows.length > MAX_TABLE_ROWS };
}

interface KickEntry {
  readonly id?: number | null | undefined;
  readonly name?: string | null | undefined;
  readonly total?: number | null | undefined;
  readonly spellsInterrupted?: number | null | undefined;
  readonly details?: readonly { readonly name: string; readonly id?: number | null | undefined; readonly total?: number | null | undefined }[] | null | undefined;
  readonly entries?: readonly KickEntry[] | null | undefined;
}

const kickEntry: Schema.Codec<KickEntry> = Schema.suspend(() => looseStruct({
  id: num,
  name: nullishText,
  total: num,
  spellsInterrupted: num,
  details: Schema.optional(Schema.NullOr(Schema.Array(looseStruct({ name: Schema.String, id: num, total: num })))),
  entries: Schema.optional(Schema.NullOr(Schema.Array(kickEntry))),
}));

const kickTable = Schema.Struct({ data: Schema.Union([Schema.Struct({ entries: Schema.Array(kickEntry) }), Schema.Tuple([])]) });

const decodeKickTableOption = Schema.decodeUnknownOption(kickTable);

interface KickRow {
  id?: number | undefined;
  value: number | null;
  readonly spells: Map<string, number>;
}

interface Kicks {
  readonly rows: Map<string, KickRow>;
  readonly by: "actor" | "ability";
  total: number | null;
}

function addKicks(entries: readonly KickEntry[], kicks: Kicks): boolean {
  for (const entry of entries) {
    if (entry.entries !== null && entry.entries !== undefined && entry.entries.length > 0) {
      if (!addKicks(entry.entries, kicks)) return false;
      continue;
    }

    if (entry.name == null && entry.entries !== undefined) continue;

    const spell = plain(entry.name ?? "", 60);
    const details = entry.details ?? [];
    const players = kicks.by === "actor" && details.length > 0 && details.every(detail => detail.total !== null && detail.total !== undefined) ? details : null;
    const count = entry.spellsInterrupted ?? entry.total ?? null;

    if (count === null) {
      if (entry.name === null || entry.name === undefined) return false;
      kicks.total = null;

      if (players === null) {
        kicks.rows.set(spell, { id: entry.id ?? undefined, value: null, spells: new Map<string, number>() });
        continue;
      }
    } else if (kicks.total !== null) {
      kicks.total += count;
    }

    if (players === null) {
      const row = kicks.rows.get(spell) ?? { value: 0, spells: new Map<string, number>() };
      row.id ??= entry.id ?? undefined;
      row.value = (row.value ?? 0) + (count ?? 0);
      kicks.rows.set(spell, row);
      continue;
    }

    for (const detail of players) {
      const name = plain(detail.name);
      const row = kicks.rows.get(name) ?? { value: 0, spells: new Map<string, number>() };
      row.id ??= detail.id ?? undefined;
      row.value = (row.value ?? 0) + (detail.total ?? 0);
      row.spells.set(spell, (row.spells.get(spell) ?? 0) + (detail.total ?? 0));
      kicks.rows.set(name, row);
    }
  }

  return true;
}

export function normalizeKicks(raw: WclJson, by: Kicks["by"] = "actor"): Rows | null {
  const parsed = decodeKickTableOption(raw);
  const kicks: Kicks = { rows: new Map(), by, total: 0 };

  if (Option.isNone(parsed) || !addKicks("length" in parsed.value.data ? [] : parsed.value.data.entries, kicks)) return null;

  const rows = [...kicks.rows.entries()].map(([name, row]): Row => ({ name, id: row.id, value: row.value, count: null, label: null, parts: [...row.spells.entries()].flatMap(([part, value]) => part === "" ? [] : [{ name: part, value }]).sort((a, b) => b.value - a.value || a.name.localeCompare(b.name)).slice(0, 5) }));

  return { ...cap(sortDesc(rows)), total: kicks.total };
}

function normalize(section: Section, raw: WclJson, fight: ReportFight): Rows | null {
  if (section === "interrupts" || section === "dispels") return normalizeKicks(raw);

  if (section === "buffs" || section === "consumables") {
    const parsed = decodeAuraTableOption(raw);

    if (Option.isNone(parsed)) return null;

    const rows = parsed.value.data.auras
      .filter(aura => section === "buffs" || CONSUMABLE.test(aura.name))
      .map((aura): Row => ({ name: plain(aura.name, 60), value: aura.totalUptime === null || aura.totalUptime === undefined ? null : Math.round(aura.totalUptime / 1_000), count: aura.totalUses ?? null, label: null, parts: [] }));

    return cap(sortDesc(rows));
  }

  const parsed = decodeEntryTableOption(raw);

  if (Option.isNone(parsed)) return null;

  if (section === "deaths") {
    const rows = parsed.value.data.entries.map((entry): Row => {
      const at = entry.deathTime ?? entry.timestamp ?? null;

      return {
        name: plain(entry.name),
        value: at === null ? null : Math.max(0, Math.round((at - fight.startTime) / 1_000)),
        count: null,
        label: plain(entry.killingBlow?.name ?? entry.killingAbility?.name ?? entry.ability?.name ?? "", 60) || null,
        parts: [],
      };
    }).sort((a, b) => (a.value ?? Number.MAX_SAFE_INTEGER) - (b.value ?? Number.MAX_SAFE_INTEGER));

    return cap(rows);
  }

  const rows = parsed.value.data.entries.map((entry): Row => ({
    name: plain(entry.name),
    value: entry.total ?? null,
    count: null,
    label: null,
    parts: (entry.abilities ?? []).flatMap(part => part.total === null || part.total === undefined ? [] : [{ name: plain(part.name, 60), value: part.total }]).sort((a, b) => b.value - a.value).slice(0, 5),
  }));

  return cap(sortDesc(rows));
}

function normalizeParses(raw: WclJson): Rows | null {
  const parsed = decodeRankingsTableOption(raw);

  if (Option.isNone(parsed)) return null;

  const rows = parsed.value.data.flatMap(item => Object.entries(item.roles).flatMap(([role, group]) => group.characters.map((character): Row => ({
    name: plain(character.name), value: character.rankPercent ?? null, count: character.amount ?? null, label: plain(`${character.spec ?? ""} ${role}`.trim(), 30) || null, parts: [],
  }))));

  return cap(sortDesc(rows));
}

export type TableRead = { readonly ok: true; readonly rows: Rows; readonly partial: boolean } | { readonly ok: false; readonly failure: Refusal };

export function loadTable<R>(rt: WclRuntime<R>, meta: ReportMeta, fight: ReportFight, section: Section, priority: Priority): Effect.Effect<TableRead, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const kicks = section === "interrupts" || section === "dispels";

    const variantOf = () => {
      if (section === "consumables") return "c";

      if (kicks) return "k2";

      return section === "deaths" ? "d2" : "a";
    };

    const scope = `table:${fight.id}:${section === "consumables" ? "buffs" : section}:${variantOf()}`;
    const settled = rt.pinned !== undefined && rt.nowMs - (meta.startTime + fight.endTime) >= SETTLED_MS;
    const shortLife = fight.inProgress === true || (isRecent(meta, rt.nowMs) && !settled);
    const ttlSeconds = shortLife ? 300 : section === "parses" ? 3_600 : 21_600;
    const kept = yield* cacheGet(rt, meta.code, scope, kicks ? kickRowsSchema : rowsSchema, ttlSeconds * 1_000);

    if (kept !== null) return { ok: true, rows: kept, partial: false };

    if (rt.client === null) return { ok: false, failure: failureRead("disabled", null) };

    const read: WclResult<WclJson> = section === "parses"
      ? yield* rt.client.rankings(meta.code, fight.id, priority)
      : yield* rt.client.table(meta.code, fight.id, KIND_OF[section === "consumables" ? "buffs" : section], priority);

    if (!read.ok) return { ok: false, failure: failureRead(read.reason, read.retryAfterSeconds) };
    const rows = section === "parses" ? normalizeParses(read.value) : normalize(section, read.value, fight);

    if (rows === null) return { ok: false, failure: refuse("unavailable", `Warcraft Logs sent the ${section} table in a shape that the bot does not understand.`) };

    if (!read.partial) yield* cachePut(rt, meta.code, scope, rows, ttlSeconds);

    return { ok: true, rows, partial: read.partial };
  });
}

export const isBoss = (fight: ReportFight): boolean => fight.encounterID !== 0;

function resultOf(fight: ReportFight): FightLine["result"] {
  if (fight.inProgress === true) return "in_progress";

  return Match.value(fight.kill).pipe(
    Match.withReturnType<FightLine["result"]>(),
    Match.when(true, () => "kill"),
    Match.when(false, () => "wipe"),
    Match.orElse(() => "unknown"),
  );
}

export function fightLine(meta: ReportMeta, fight: ReportFight): FightLine {
  const result = resultOf(fight);

  return {
    fight: fight.id,
    boss: plain(fight.name, 60),
    result,
    pullAt: new Date(meta.startTime + fight.startTime).toISOString(),
    durationSeconds: Math.max(0, Math.round((fight.endTime - fight.startTime) / 1_000)),
    wipePercent: result === "wipe" && fight.bossPercentage !== null && fight.bossPercentage !== undefined ? Math.round(fight.bossPercentage * 10) / 10 : null,
  };
}

function bossLines(fights: readonly ReportFight[]): BossLine[] {
  const order: string[] = [];
  const map = new Map<string, { kills: number; wipes: number; best: number | null; kill: number | null }>();

  for (const fight of fights.filter(isBoss)) {
    const name = plain(fight.name, 60);
    const entry = map.get(name) ?? { kills: 0, wipes: 0, best: null, kill: null };

    if (!map.has(name)) order.push(name);
    const result = resultOf(fight);
    const seconds = Math.round((fight.endTime - fight.startTime) / 1_000);

    if (result === "kill") {
      entry.kills += 1;
      entry.kill = entry.kill === null ? seconds : Math.min(entry.kill, seconds);
    } else if (result === "wipe") {
      entry.wipes += 1;

      if (fight.bossPercentage !== null && fight.bossPercentage !== undefined) entry.best = entry.best === null ? fight.bossPercentage : Math.min(entry.best, fight.bossPercentage);
    }

    map.set(name, entry);
  }

  return order.flatMap(name => {
    const entry = map.get(name);

    return entry === undefined ? [] : [{ boss: name, kills: entry.kills, wipes: entry.wipes, pulls: entry.kills + entry.wipes, bestWipePercent: entry.best === null ? null : Math.round(entry.best * 10) / 10, killDurationSeconds: entry.kill }];
  });
}

export interface Loaded {
  readonly link: { readonly code: string; readonly method: NightSummary["report"]["linkedBy"] };
  readonly meta: ReportMeta;
  readonly partial: boolean;
}

export const LIVE_COVERAGE = "Only pulls tracked live are shown.";

export function coverageNotes(loaded: Loaded): string[] {
  return loaded.link.method === "live" ? [LIVE_COVERAGE] : [];
}

export interface ResolvedRaidReport {
  readonly link: Loaded["link"];
  readonly liveFights: ReadonlySet<number> | null;
}

export function resolveRaidReport(raidId: number, source: "available" | "linked" = "available"): Effect.Effect<ResolvedRaidReport | null, D1Failed, LogReportStore> {
  return Effect.gen(function*() {
    const linked = yield* readLink(raidId);

    if (linked !== null) return { link: linked, liveFights: null };

    if (source !== "available") return null;
    const live = yield* readLiveReport(raidId);

    return live === null ? null : { link: { code: live.code, method: "live" as const }, liveFights: live.fights };
  });
}

export function loadRaidReport<R>(rt: WclRuntime<R>, raidId: number, priority: Priority = "essential", source: "available" | "linked" = "available", preResolved?: ResolvedRaidReport): Effect.Effect<Loaded | Refusal, D1Failed | LeaseLost, LogReportStore | R> {
  if (rt.client === null) return Effect.succeed(failureRead("disabled", null));

  return Effect.gen(function*() {
    const resolved = preResolved ?? (rt.pinned === undefined
      ? yield* resolveRaidReport(raidId, source)
      : { link: { code: rt.pinned, method: "discovered" as const }, liveFights: null });

    if (resolved === null) return refuse("no_report", "No Warcraft Logs report is linked to this raid yet. An officer can link one with /officer raid log.");
    const read = yield* loadMeta(rt, resolved.link.code, priority);

    if (!read.ok) return failureRead(read.reason, read.retryAfterSeconds);
    const meta = resolved.liveFights === null ? read.value : { ...read.value, fights: (read.value.fights ?? []).filter(fight => resolved.liveFights?.has(fight.id) === true) };

    if (!(meta.fights ?? []).some(isBoss)) return refuse("not_ready", "The report has no boss fight for this raid yet. The upload may still be running.");

    return { link: resolved.link, meta, partial: read.partial };
  });
}

export const isRefusal = (value: Loaded | Refusal): value is Refusal => "status" in value;

export function readSummary<R>(rt: WclRuntime<R>, raidId: number): Effect.Effect<Read<NightSummary>, D1Failed | LeaseLost, LogReportStore | R> {
  if (rt.client === null) return Effect.succeed(failureRead("disabled", null));

  return Effect.gen(function*() {
    const deadline = rt.clock() + rt.readMs;
    const loaded = yield* loadRaidReport(rt, raidId);

    if (isRefusal(loaded)) return loaded;
    const { link, meta } = loaded;
    const bossFights = (meta.fights ?? []).filter(isBoss);
    const counted = bossFights.slice(0, MAX_FIGHTS);
    const notes = coverageNotes(loaded);
    let partial = loaded.partial;
    let deaths = 0;
    let known = 0;

    const tables: (TableRead | undefined)[] = [];

    const pool = yield* forEachBounded(rt, deadline, counted, (fight, index) => Effect.map(
      loadTable(rt, meta, fight, "deaths", "optional"),
      table => {
        tables[index] = table;

        return !table.ok && table.failure.status === "deferred" ? "stop" : "go";
      },
    ));

    if (pool === "late") {
      partial = true;
      notes.push(SLOW_NOTE);
    }

    for (const table of tables) {
      if (table === undefined) continue;

      if (!table.ok) {
        partial = true;

        if (!notes.includes(table.failure.message)) notes.push(table.failure.message);
        continue;
      }

      partial = partial || table.partial || table.rows.truncated;
      deaths += table.rows.rows.length;
      known += 1;
    }

    if (bossFights.length > counted.length) {
      partial = true;
      notes.push(`The night has ${bossFights.length} boss fights. The deaths of the first ${counted.length} are counted.`);
    }

    const lines = bossFights.map(fight => fightLine(meta, fight));
    const kills = lines.filter(line => line.result === "kill").length;
    const wipes = lines.filter(line => line.result === "wipe").length;

    const data: NightSummary = {
      raid: raidId,
      report: { code: link.code, url: reportUrl(link.code), title: plain(meta.title, 80), zone: meta.zone === null || meta.zone === undefined ? null : plain(meta.zone.name, 60), startedAt: new Date(meta.startTime).toISOString(), endedAt: new Date(meta.endTime).toISOString(), linkedBy: link.method },
      live: isRecent(meta, rt.nowMs),
      totals: { pulls: lines.length, kills, wipes },
      bosses: bossLines(bossFights),
      fights: lines.slice(-40),
      fightsShown: Math.min(40, lines.length),
      deaths: { total: known === 0 ? null : deaths, fightsCounted: known, fightsTotal: counted.length },
    };

    return finish(partial || known < counted.length, data, notes);
  });
}

function pullPosition(meta: ReportMeta, fight: ReportFight): PullPosition {
  const name = plain(fight.name, 60);
  const same = (meta.fights ?? []).filter(item => isBoss(item) && plain(item.name, 60) === name);
  const index = same.findIndex(item => item.id === fight.id);

  return { number: index + 1, of: same.length, prev: same[index - 1]?.id ?? null, next: same[index + 1]?.id ?? null };
}

const UNITS: Readonly<Record<Section, string>> = {
  deaths: "seconds into the fight", damage_done: "damage", healing: "healing", damage_taken: "damage taken", buffs: "seconds of uptime (count is uses)", consumables: "seconds of uptime (count is uses)", interrupts: "interrupts", dispels: "dispels", parses: "percent rank of the character (count is damage or healing per second)",
};

export function pickFight(meta: ReportMeta, id: number): ReportFight | null {
  return (meta.fights ?? []).find(fight => fight.id === id && isBoss(fight)) ?? null;
}

export function readFight<R>(rt: WclRuntime<R>, raidId: number, fightId: number, section: Section, resolved?: ResolvedRaidReport): Effect.Effect<Read<FightSection>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const loaded = yield* loadRaidReport(rt, raidId, "essential", "available", resolved);

    if (isRefusal(loaded)) return loaded;
    const fight = pickFight(loaded.meta, fightId);

    if (fight === null) return refuse("no_such_fight", "That fight is not a boss fight of the linked report. Read the summary for the fight numbers.");
    const table = yield* loadTable(rt, loaded.meta, fight, section, section === "parses" ? "optional" : "essential");

    if (!table.ok) return table.failure;
    const line = fightLine(loaded.meta, fight);
    const notes = coverageNotes(loaded);

    if (table.rows.rows.length === 0) notes.push("The log has no row for this section in this fight. That is not proof that nothing happened: the log can start late or lack coverage.");

    if (section === "consumables" || section === "buffs") notes.push("The log shows auras that ran during the fight. A buff used before the pull may be missing.");

    return finish<FightSection>(loaded.partial || table.partial, {
      raid: raidId, fight: { id: fight.id, boss: line.boss, result: line.result, durationSeconds: line.durationSeconds }, pull: pullPosition(loaded.meta, fight), section, unit: UNITS[section], rows: table.rows.rows.slice(0, SHOWN_ROWS), totalRows: table.rows.rows.length, truncated: table.rows.truncated || table.rows.rows.length > SHOWN_ROWS,
    }, notes);
  });
}

const CLUSTER_SECONDS = 10;

const CLUSTER_DEATHS = 4;

export function deathCluster(times: readonly number[]): DeathCluster | null {
  const sorted = [...times].sort((a, b) => a - b);
  let best: DeathCluster | null = null;

  for (const [start, at] of sorted.entries()) {
    let end = start;

    while (end + 1 < sorted.length && (sorted[end + 1] ?? Infinity) - at <= CLUSTER_SECONDS) end += 1;
    const count = end - start + 1;

    if (count >= CLUSTER_DEATHS && (best === null || count > best.count)) best = { count, at };
  }

  return best;
}

export function mostHit(rows: readonly Row[]): MostHit | null {
  const hit = new Map<string, { players: number; total: number }>();

  for (const row of rows) {
    for (const [name, value] of new Map(row.parts.map(item => [item.name, item.value] as const))) {
      const entry = hit.get(name) ?? { players: 0, total: 0 };
      hit.set(name, { players: entry.players + 1, total: entry.total + value });
    }
  }

  const [top] = [...hit.entries()].sort((a, b) => b[1].players - a[1].players || b[1].total - a[1].total || a[0].localeCompare(b[0]));

  return top === undefined ? null : { name: top[0], players: top[1].players };
}

function topCounts(counts: ReadonlyMap<string, number>, size: number): Counted[] {
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, size).map(([name, count]) => ({ name, count }));
}

function pullDeaths(rows: Rows): PullDeaths {
  const timed = rows.rows.flatMap(row => row.value === null ? [] : [row.value]);
  const first = rows.rows.find(row => row.value !== null);
  const causes = new Map<string, number>();

  for (const row of rows.rows) if (row.label !== null) causes.set(row.label, (causes.get(row.label) ?? 0) + 1);

  return {
    total: rows.rows.length,
    first: first === undefined || first.value === null ? null : { name: first.name, at: first.value, by: first.label },
    cluster: deathCluster(timed),
    causes: topCounts(causes, 3),
  };
}

function pullDamage(rows: Rows): NonNullable<PullCard["damageTaken"]> {
  const total = new Map<string, number>();

  for (const row of rows.rows) for (const part of row.parts) total.set(part.name, (total.get(part.name) ?? 0) + part.value);

  return { top: [...total.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([name, value]) => ({ name, value })), mostHit: mostHit(rows.rows) };
}

export function countOf(rows: Rows): number | null {
  if (rows.total !== undefined) return rows.total;

  return rows.truncated || rows.rows.some(row => row.value === null) ? null : rows.rows.reduce((total, row) => total + (row.value ?? 0), 0);
}

export function readPull<R>(rt: WclRuntime<R>, raidId: number, fightId: number, resolved?: ResolvedRaidReport): Effect.Effect<Read<PullCard>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const loaded = yield* loadRaidReport(rt, raidId, "essential", "available", resolved);

    if (isRefusal(loaded)) return loaded;
    const fight = pickFight(loaded.meta, fightId);

    if (fight === null) return refuse("no_such_fight", "That fight is not a boss fight of the linked report. Read the summary for the fight numbers.");

    const [deaths, taken, interrupts, dispels] = yield* Effect.all([
      loadTable(rt, loaded.meta, fight, "deaths", "essential"),
      loadTable(rt, loaded.meta, fight, "damage_taken", "essential"),
      loadTable(rt, loaded.meta, fight, "interrupts", "optional"),
      loadTable(rt, loaded.meta, fight, "dispels", "optional"),
    ], { concurrency: "unbounded" });

    if (!deaths.ok && !taken.ok) return deaths.failure;
    const notes = coverageNotes(loaded);
    let partial = loaded.partial;

    for (const table of [deaths, taken, interrupts, dispels]) {
      if (table.ok) {
        partial = partial || table.partial || (table.rows.truncated && table.rows.total === undefined);
      } else {
        partial = true;

        if (!notes.includes(table.failure.message)) notes.push(table.failure.message);
      }
    }

    const line = fightLine(loaded.meta, fight);
    const boss = bossLines((loaded.meta.fights ?? []).filter(isBoss)).find(item => item.boss === line.boss);

    const data: PullCard = {
      raid: raidId,
      fight: { id: fight.id, boss: line.boss, result: line.result, durationSeconds: line.durationSeconds, wipePercent: line.wipePercent },
      pull: pullPosition(loaded.meta, fight),
      best: { killed: (boss?.kills ?? 0) > 0, wipePercent: boss?.bestWipePercent ?? null },
      deaths: deaths.ok ? pullDeaths(deaths.rows) : null,
      damageTaken: taken.ok ? pullDamage(taken.rows) : null,
      interrupts: interrupts.ok && !interrupts.partial ? countOf(interrupts.rows) : null,
      dispels: dispels.ok && !dispels.partial ? countOf(dispels.rows) : null,
    };

    for (const [part, count] of [["interrupts", interrupts], ["dispels", dispels]] as const) {
      if (count.ok && (count.partial || countOf(count.rows) === null)) {
        partial = true;
        notes.push(`${part}: the table came back in part, or a spell has no count, so the total is not known.`);
      }
    }

    return finish(partial, data, notes);
  });
}

const sum = (values: readonly (number | null)[]): number | null => values.every(value => value === null) ? null : values.reduce<number>((total, value) => total + (value ?? 0), 0);

const PLAYER_SECTIONS = ["damage_done", "healing", "damage_taken", "deaths"] as const;

export function readPlayer<R>(rt: WclRuntime<R>, raidId: number, player: string): Effect.Effect<Read<PlayerNight>, D1Failed | LeaseLost, LogReportStore | R> {
  const wanted = foldWclName(player);

  if (wanted === "") return Effect.succeed(refuse("no_such_player", "Give a character name."));

  if (rt.client === null) return Effect.succeed(failureRead("disabled", null));

  return Effect.gen(function*() {
    const deadline = rt.clock() + rt.readMs;
    const loaded = yield* loadRaidReport(rt, raidId);

    if (isRefusal(loaded)) return loaded;
    const { meta } = loaded;
    const all = (meta.fights ?? []).filter(isBoss);
    const fights = all.slice(0, MAX_PLAYER_FIGHTS);
    const notes = coverageNotes(loaded);
    const lines: PlayerFight[] = [];
    let partial = loaded.partial || all.length > fights.length;
    let firstFailure: Refusal | null = null;

    const jobs = fights.flatMap(fight => PLAYER_SECTIONS.map(section => ({ fight, section })));
    const reads: (TableRead | undefined)[] = [];

    const pool = yield* forEachBounded(rt, deadline, jobs, (job, index) => Effect.map(
      loadTable(rt, meta, job.fight, job.section, "optional"),
      table => {
        reads[index] = table;

        return !table.ok && table.failure.status === "deferred" ? "stop" : "go";
      },
    ));

    if (pool === "late") {
      partial = true;
      notes.push(SLOW_NOTE);
    }

    if (pool === "stopped") partial = true;

    type SectionRead = { readonly rows: Rows; readonly incomplete: boolean } | null;

    const fightTables: Record<typeof PLAYER_SECTIONS[number], SectionRead>[] = [];

    for (const [position] of fights.entries()) {
      const tables: Record<typeof PLAYER_SECTIONS[number], SectionRead> = { damage_done: null, healing: null, damage_taken: null, deaths: null };

      for (const [offset, section] of PLAYER_SECTIONS.entries()) {
        const table = reads[position * PLAYER_SECTIONS.length + offset];

        if (table === undefined) {
          partial = true;
          continue;
        }

        if (!table.ok) {
          partial = true;
          firstFailure ??= table.failure;

          if (!notes.includes(table.failure.message)) notes.push(table.failure.message);
          continue;
        }

        const incomplete = table.partial || table.rows.truncated;

        if (incomplete) partial = true;
        tables[section] = { rows: table.rows, incomplete };
      }

      fightTables.push(tables);
    }

    const completeEvidence = !partial && loaded.link.method !== "live";
    const names = new Set(reads.flatMap(table => table?.ok ? table.rows.rows.map(row => row.name) : []));
    const exact = [...names].find(name => sameWclName(name, wanted));
    const matches = exact === undefined ? [...names].filter(name => foldWclName(name).startsWith(wanted)) : [exact];

    if (exact === undefined) {
      if (!completeEvidence) {
        if (firstFailure !== null && (matches.length === 0 || firstFailure.status === "deferred")) return firstFailure;

        return refuse(
          "unavailable",
          matches.length > 0
            ? "Some log data is missing or cut off, so a short name cannot be matched safely. Give the full character name."
            : pool === "late" ? SLOW_NOTE : "Some log data is missing or cut off, so I cannot confirm whether that player is in the report.",
        );
      }

      if (matches.length > 1) return refuse("no_such_player", "More than one player matches. Give the full character name.");
    }

    const resolved = exact ?? (matches.length === 1 ? matches[0] : undefined);

    if (resolved === undefined) {
      return refuse("no_such_player", "No player with that name has a row in the linked report. Check the spelling of the character name.");
    }

    for (const [position, fight] of fights.entries()) {
      const tables = fightTables[position];

      if (tables === undefined) continue;

      const value = (entry: SectionRead): number | null => {
        if (entry === null) return null;
        const row = entry.rows.rows.find(item => item.name === resolved);

        return row === undefined ? entry.incomplete ? null : 0 : row.value;
      };

      const died = tables.deaths === null ? [] : tables.deaths.rows.rows.filter(row => row.name === resolved);
      const line = fightLine(meta, fight);

      lines.push({
        fight: fight.id, boss: line.boss, result: line.result,
        damage: value(tables.damage_done),
        healing: value(tables.healing),
        damageTaken: value(tables.damage_taken),
        deaths: tables.deaths === null || (died.length === 0 && tables.deaths.incomplete) ? null : died.length,
        diedAtSeconds: died[0]?.value ?? null,
        diedTo: died[0]?.label ?? null,
      });
    }

    if (all.length > fights.length) {
      notes.push(`The night has ${all.length} boss fights. The first ${fights.length} are read.`);
    }

    const fightsRead = lines.filter(line => line.damage !== null || line.healing !== null || line.damageTaken !== null || line.deaths !== null).length;

    const data: PlayerNight = {
      raid: raidId, player: resolved, fights: lines,
      totals: { damage: sum(lines.map(line => line.damage)), healing: sum(lines.map(line => line.healing)), deaths: sum(lines.map(line => line.deaths)), fightsRead, fightsTotal: all.length },
    };

    return finish(partial, data, notes);
  });
}

const WEEK_MS = 7 * 86_400_000;

const BEST_LOOKBACK_WEEKS = 8;

const BEST_MAX_REPORTS = 8;

const LAST_WEEK_MAX_CANDIDATES = 50;

const guildDate = new Intl.DateTimeFormat("en-CA", { timeZone: GUILD_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

function linkedRaids(raidId: number, from: string, to: string, viewer: string, limit: number, excludeReportCode?: string): Effect.Effect<readonly LinkedRaidRow[], D1Failed, LogReportStore> {
  return Effect.flatMap(LogReportStore, store => store.readLinkedRaids({
    raidId,
    from,
    to,
    viewer,
    limit,
    excludeReportCode,
  }));
}

function previousGuildWeek(startsAt: string) {
  const local = Temporal.Instant.from(startsAt).toZonedDateTimeISO(GUILD_TIME_ZONE);
  const weekStartDate = local.toPlainDate().subtract({ days: local.dayOfWeek - 1 });
  const currentWeekStart = weekStartDate.toZonedDateTime({ timeZone: GUILD_TIME_ZONE, plainTime: Temporal.PlainTime.from("00:00") });
  const prevWeekStart = weekStartDate.subtract({ days: 7 }).toZonedDateTime({ timeZone: GUILD_TIME_ZONE, plainTime: Temporal.PlainTime.from("00:00") });
  const target = local.toPlainDate().subtract({ days: 7 }).toZonedDateTime({ timeZone: GUILD_TIME_ZONE, plainTime: local.toPlainTime() });

  return {
    from: prevWeekStart.toInstant().toString(),
    to: currentWeekStart.toInstant().toString(),
    targetMs: target.epochMilliseconds,
  };
}

function guildDayStart(startsAt: string): string {
  const local = Temporal.Instant.from(startsAt).toZonedDateTimeISO(GUILD_TIME_ZONE);

  return local.toPlainDate().toZonedDateTime({ timeZone: GUILD_TIME_ZONE, plainTime: Temporal.PlainTime.from("00:00") }).toInstant().toString();
}

function pickLastWeekRaid(candidates: readonly LinkedRaidRow[], targetMs: number): LinkedRaidRow | undefined {
  return [...candidates].sort((left, right) => {
    const leftDistance = Math.abs(Date.parse(left.starts_at) - targetMs);
    const rightDistance = Math.abs(Date.parse(right.starts_at) - targetMs);

    return leftDistance - rightDistance || Date.parse(right.starts_at) - Date.parse(left.starts_at) || right.raid_id - left.raid_id;
  })[0];
}

const stat = (line: BossLine): BossStats => ({ kills: line.kills, wipes: line.wipes, killDurationSeconds: line.killDurationSeconds, bestWipePercent: line.bestWipePercent });

function comparisonMetas<R>(rt: WclRuntime<R>, deadline: number, raids: readonly LinkedRaidRow[]): Effect.Effect<{ readonly metas: (WclResult<ReportMeta> | undefined)[]; readonly pool: "done" | "late" | "stopped" }, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const metas: (WclResult<ReportMeta> | undefined)[] = [];

    const pool = yield* forEachBounded(rt, deadline, raids, (item, index) => Effect.map(
      loadMeta(rt, item.report_code, "optional"),
      meta => {
        metas[index] = meta;

        return !meta.ok && (meta.reason === "deferred" || meta.reason === "rate_limited") ? "stop" : "go";
      },
    ));

    return { metas, pool };
  });
}

export function sameEncounter(first: ReportFight, second: ReportFight): boolean {
  return first.encounterID === second.encounterID && (first.difficulty == null || second.difficulty == null || first.difficulty === second.difficulty);
}

export function betterPull(candidate: ReportFight, best: ReportFight | undefined): boolean {
  if (candidate.inProgress === true || (candidate.kill !== true && (candidate.kill !== false || candidate.bossPercentage == null))) return false;

  if (best === undefined) return true;

  if (candidate.kill !== best.kill) return candidate.kill === true;

  return candidate.kill === true ? candidate.endTime - candidate.startTime < best.endTime - best.startTime : (candidate.bossPercentage ?? 100) < (best.bossPercentage ?? 100);
}

export function bestEarlierPull<R>(rt: WclRuntime<R>, raidId: number, report: ReportMeta, fight: ReportFight) {
  return Effect.gen(function*() {
    const deadline = rt.clock() + rt.readMs;
    const startsAt = yield* Effect.flatMap(LogReportStore, store => store.readRaidStartsAt(raidId));

    if (startsAt === null) return finish(true, { pick: null }, ["The current raid has no start time."]);
    const from = new Date(Date.parse(startsAt) - BEST_LOOKBACK_WEEKS * WEEK_MS).toISOString();
    const to = guildDayStart(startsAt);
    const eligible = yield* linkedRaids(raidId, from, to, "", BEST_MAX_REPORTS + 1, report.code);
    const truncated = eligible.length > BEST_MAX_REPORTS;
    const raids = eligible.slice(0, BEST_MAX_REPORTS);
    const { metas, pool } = yield* comparisonMetas(rt, deadline, raids);
    const notes: string[] = [];
    let partial = truncated || pool !== "done";
    let unreadable = pool !== "done";
    let pick: { readonly loaded: Pick<Loaded, "meta" | "partial">; readonly fight: ReportFight; readonly date: string } | null = null;

    for (const [index, item] of raids.entries()) {
      const meta = metas[index];

      if (meta?.ok !== true) {
        partial = true;
        unreadable = true;
        continue;
      }

      if (meta.partial || meta.value.fights == null) {
        partial = true;
        unreadable = true;
      }

      for (const prior of meta.value.fights ?? []) {
        if (!sameEncounter(prior, fight) || !betterPull(prior, pick?.fight)) continue;

        if (meta.value.startTime + prior.endTime > report.startTime + fight.startTime) continue;
        pick = { loaded: { meta: meta.value, partial: meta.partial }, fight: prior, date: guildDate.format(new Date(item.starts_at)) };
      }
    }

    if (truncated) notes.push(`Only the latest ${BEST_MAX_REPORTS} earlier reports in the last ${BEST_LOOKBACK_WEEKS} weeks were checked; older eligible reports were not read.`);

    if (unreadable) notes.push("Some earlier raid reports could not be read.");

    return finish(partial, { pick }, notes);
  });
}

export function readComparison<R>(rt: WclRuntime<R>, raidId: number, baseline: Baseline, fightId: number | null, viewer = ""): Effect.Effect<Read<Comparison>, D1Failed | LeaseLost, LogReportStore | R> {
  if (rt.client === null) return Effect.succeed(failureRead("disabled", null));

  return Effect.gen(function*() {
    const deadline = rt.clock() + rt.readMs;
    const loaded = yield* loadRaidReport(rt, raidId);

    if (isRefusal(loaded)) return loaded;
    const startsAt = yield* Effect.flatMap(LogReportStore, store => store.readRaidStartsAt(raidId));

    if (startsAt === null) return refuse("no_report", "That raid is not found.");
    const start = Date.parse(startsAt);
    let fights = (loaded.meta.fights ?? []).filter(isBoss);

    if (fightId !== null) {
      const one = pickFight(loaded.meta, fightId);

      if (one === null) return refuse("no_such_fight", "That fight is not a boss fight of the linked report. Read the summary for the fight numbers.");
      fights = (loaded.meta.fights ?? []).filter(item => isBoss(item) && item.name === one.name);
    }

    const current = bossLines(fights);
    const notes = coverageNotes(loaded);
    let partial = loaded.partial;
    let picked: readonly LinkedRaidRow[];

    if (baseline === "last_week") {
      const week = previousGuildWeek(startsAt);
      const candidates = yield* linkedRaids(raidId, week.from, week.to, viewer, LAST_WEEK_MAX_CANDIDATES, loaded.meta.code);
      const chosen = pickLastWeekRaid(candidates, week.targetMs);
      picked = chosen === undefined ? [] : [chosen];
    } else {
      const from = new Date(start - BEST_LOOKBACK_WEEKS * WEEK_MS).toISOString();
      const candidates = yield* linkedRaids(raidId, from, startsAt, viewer, BEST_MAX_REPORTS + 1, loaded.meta.code);

      if (candidates.length > BEST_MAX_REPORTS) {
        partial = true;
        notes.push(`Only the latest ${BEST_MAX_REPORTS} reports in the last ${BEST_LOOKBACK_WEEKS} weeks were checked; older eligible reports were not read.`);
      }

      picked = candidates.slice(0, BEST_MAX_REPORTS);
    }

    if (picked.length === 0) {
      return refuse("no_baseline", baseline === "last_week" ? "No raid of the same instance with a linked report ran in the week before this raid." : `No earlier raid of the same instance with a linked report ran in the last ${BEST_LOOKBACK_WEEKS} weeks.`);
    }

    const best = new Map<string, BossLine>();
    let checked = 0;
    const { metas, pool } = yield* comparisonMetas(rt, deadline, picked);

    if (pool === "late") {
      partial = true;
      notes.push(SLOW_NOTE);
    }

    for (const meta of metas) {
      if (meta === undefined) continue;

      if (!meta.ok) {
        partial = true;
        notes.push(failureRead(meta.reason, meta.retryAfterSeconds).message);
        continue;
      }

      if (meta.value.fights == null) {
        partial = true;
        notes.push("Some earlier raid reports had no fight list.");
        continue;
      }

      partial = partial || meta.partial;
      checked += 1;

      for (const line of bossLines((meta.value.fights ?? []).filter(isBoss))) {
        const old = best.get(line.boss);

        if (old === undefined) best.set(line.boss, line);
        else best.set(line.boss, { ...old, kills: old.kills + line.kills, wipes: old.wipes + line.wipes,
          killDurationSeconds: line.killDurationSeconds === null ? old.killDurationSeconds : old.killDurationSeconds === null ? line.killDurationSeconds : Math.min(old.killDurationSeconds, line.killDurationSeconds),
          bestWipePercent: line.bestWipePercent === null ? old.bestWipePercent : old.bestWipePercent === null ? line.bestWipePercent : Math.min(old.bestWipePercent, line.bestWipePercent) });
      }
    }

    const lines: CompareLine[] = current.map(line => {
      const other = best.get(line.boss);
      const bothKills = other !== undefined && line.killDurationSeconds !== null && other.killDurationSeconds !== null;
      const bothWipes = other !== undefined && line.killDurationSeconds === null && other.killDurationSeconds === null && line.bestWipePercent !== null && other.bestWipePercent !== null;

      return {
        boss: line.boss, current: stat(line), baseline: other === undefined ? null : stat(other),
        killDeltaSeconds: bothKills ? line.killDurationSeconds - other.killDurationSeconds : null,
        wipeDeltaPercent: bothWipes ? Math.round((line.bestWipePercent - other.bestWipePercent) * 10) / 10 : null,
      };
    });

    const first = picked[0];

    return finish<Comparison>(partial, { raid: raidId, baseline, against: baseline === "last_week" && first !== undefined ? { raid: first.raid_id, url: reportUrl(first.report_code) } : null, reportsChecked: checked, lines }, notes);
  });
}
