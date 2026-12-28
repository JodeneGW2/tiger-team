import type { LeaseLost } from "./capabilities/lease.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { type D1Failed } from "./stores/d1.ts";
import { LogReportStore } from "./stores/log-report-store.ts";
import { StrategyAccessStore } from "./stores/strategy-access-store.ts";
import { Side, TargetDamage, type IntakeGap, type PullView, type ReportCompare, type SideView } from "./capabilities/log-results.ts";
import { WCL_REPORT_CODE, parseWarcraftLogsFight } from "./capabilities/warcraftlogs-policy.ts";
import type { ReadOptions, ReportFight, ReportMeta, TableKind, WclJson } from "./warcraftlogs-client.ts";
import { parseReportCode } from "./warcraftlogs-link.ts";
import { loadAbilities, readCooldowns, ttlOf } from "./warcraftlogs-live.ts";
import { NOT_PLAYER } from "./warcraftlogs-names.ts";
import { readRosterNames, strategyNames } from "./strategy-names.ts";
import { num, cacheGet, cachePut, countOf, coverageNotes, failureRead, finish, fightLine, isBoss, isRefusal, loadRaidReport, loadTable, pickFight, plain, refuse, type Loaded, type Read, type Refusal, type TableRead, type WclRuntime } from "./warcraftlogs-reads.ts";

const ADDRESS = /https:\/\/[^\s<>()[\]|"']+/giu;

function ownText(text: string): string {
  const own: string[] = [];

  for (const line of text.split(/\r?\n/u)) {
    if (/^>>>(?:\s|$)/u.test(line)) break;

    if (!/^>(?:\s|$)/u.test(line)) own.push(line);
  }

  return own.join("\n");
}

function reportLinks(text: string) {
  const linked = new Map<string, number | null>();
  const invalid = new Set<string>();

  for (const match of ownText(text).matchAll(ADDRESS)) {
    const address = match[0].replace(/[.,;:!?]+$/u, "");
    const code = parseReportCode(address);

    if (code === null || invalid.has(code)) continue;
    const fight = parseWarcraftLogsFight(address);

    if (fight === "invalid") {
      invalid.add(code);
      linked.delete(code);
      continue;
    }

    if (!linked.has(code)) {
      linked.set(code, fight);
      continue;
    }

    const existing = linked.get(code) ?? null;

    if (existing === null && fight !== null) linked.set(code, fight);
    else if (existing !== null && fight !== null && existing !== fight) {
      invalid.add(code);
      linked.delete(code);
    }
  }

  return { linked, invalid };
}

export function linkedReports(text: string): ReadonlyMap<string, number | null> {
  return reportLinks(text).linked;
}

const LINK_DAYS = 7;

export function linkedFor(channelId: string | undefined, now: string, text: string, code: string | null): Effect.Effect<ReadonlyMap<string, number | null>, D1Failed, LogReportStore> {
  const { linked, invalid } = reportLinks(text);

  if (code === null || invalid.has(code) || linked.has(code) || channelId === undefined || !WCL_REPORT_CODE.test(code)) return Effect.succeed(linked);
  const since = new Date(Date.parse(now) - LINK_DAYS * 86_400_000).toISOString();

  return Effect.map(
    Effect.flatMap(LogReportStore, store => store.readLinkedRequestTexts({
      channelId,
      since,
      now,
      codePattern: `%${code}%`,
    })),
    earlier => {
      for (const requestText of earlier) {
        const previous = reportLinks(requestText);

        if (previous.invalid.has(code)) break;
        const fight = previous.linked.get(code);

        if (fight !== undefined) {
          linked.set(code, fight);

          break;
        }
      }

      return linked;
    },
  );
}

const text = Schema.optional(Schema.NullOr(Schema.String)).pipe(Schema.catchDecoding(() => Effect.succeedSome(null)));

const playerTable = Schema.Struct({ data: Schema.Struct({ entries: Schema.Array(looseStruct({ name: Schema.String, type: text, icon: text })) }) });

const targetTable = Schema.Struct({ data: Schema.Struct({ entries: Schema.Array(looseStruct({ name: Schema.String, type: text, total: Schema.Finite })) }) });

const auraTable = Schema.Struct({ data: Schema.Struct({ auras: Schema.Array(looseStruct({ name: Schema.String, guid: num, totalUptime: Schema.Finite })) }) });

const deathTable = Schema.Struct({ data: Schema.Struct({ entries: Schema.Array(looseStruct({ killingBlow: Schema.optional(Schema.NullOr(looseStruct({ name: text, guid: num }))), killingAbility: Schema.optional(Schema.NullOr(looseStruct({ name: text, guid: num }))), ability: Schema.optional(Schema.NullOr(looseStruct({ name: text, guid: num }))) })) }) });

const decodePlayerTable = Schema.decodeUnknownOption(playerTable);

const decodeTargetTable = Schema.decodeUnknownOption(targetTable);

const decodeAuraTable = Schema.decodeUnknownOption(auraTable);

const decodeDeathTable = Schema.decodeUnknownOption(deathTable);

const sideSchema = { parse: Schema.decodeUnknownSync(Side) };

type Intake = NonNullable<Side["intake"]>;

type Got<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

const miss = (refusal: Refusal): Got<never> => ({ ok: false, message: refusal.message });

const PARTIAL = "Warcraft Logs sent an error with part of this data, so it is left out.";

const INTAKE_ROWS = 20;

const ADD_ROWS = 6;

const AURA_ROWS = 8;

const KILLER_ROWS = 5;

function readTable<T, R>(rt: WclRuntime<R>, code: string, fight: number, kind: TableKind, options: ReadOptions | undefined, decode: (value: WclJson) => Option.Option<T>): Effect.Effect<Got<T>, LeaseLost, R> {
  if (rt.client === null) return Effect.succeed(miss(failureRead("disabled", null)));

  return Effect.map(rt.client.table(code, fight, kind, "optional", options), read => {
    if (!read.ok) return miss(failureRead(read.reason, read.retryAfterSeconds));
    const parsed = decode(read.value);

    if (read.partial) return miss(refuse("unavailable", PARTIAL));

    return Option.isSome(parsed) ? { ok: true, value: parsed.value } : miss(failureRead("invalid_response", null));
  });
}

interface Players {
  readonly names: ReadonlySet<string>;
  readonly comp: Side["comp"];
  readonly list: NonNullable<Side["players"]>;
}

function playersOf(tables: readonly (typeof playerTable.Type)[]): Players {
  const seen = new Map<string, { readonly class: string; readonly spec: string | null }>();

  for (const table of tables) {
    for (const entry of table.data.entries) {
      if (entry.type === null || entry.type === undefined || NOT_PLAYER.has(entry.type) || seen.has(entry.name)) continue;
      const spec = entry.icon?.split("-")[1];
      seen.set(entry.name, { class: plain(entry.type, 20), spec: spec === undefined || spec === "" ? null : plain(spec, 20) });
    }
  }

  const counts = new Map<string, { readonly class: string; readonly spec: string | null; n: number }>();

  for (const player of seen.values()) {
    const key = `${player.class}/${player.spec ?? ""}`;
    const row = counts.get(key);

    if (row === undefined) counts.set(key, { ...player, n: 1 });
    else row.n += 1;
  }

  return { names: new Set(seen.keys()), list: [...seen.entries()].map(([name, player]) => ({ name: plain(name), ...player })).sort((a, b) => a.name.localeCompare(b.name)), comp: [...counts.values()].sort((a, b) => b.n - a.n || a.class.localeCompare(b.class) || (a.spec ?? "").localeCompare(b.spec ?? "")) };
}

const targetDamage = Schema.Struct({ damage: TargetDamage, unnamed: Schema.Boolean });

const damageSchema = { parse: Schema.decodeUnknownSync(targetDamage) };

type Damage = typeof targetDamage.Type;

function damageOf(entries: (typeof targetTable.Type)["data"]["entries"], fight: ReportFight, seconds: number): Damage {
  const boss = plain(fight.name, 60).toLowerCase();
  const adds = new Map<string, number>();
  let bossTotal = 0;
  let unnamed = 0;

  for (const entry of entries) {
    const total = entry.total;
    const name = plain(entry.name, 60);

    if (total <= 0) continue;

    if (entry.type === "Boss" || name.toLowerCase() === boss) bossTotal += total;
    else if (entry.type === "NPC") adds.set(name, (adds.get(name) ?? 0) + total);
    else if (entry.type === null || entry.type === undefined) unnamed += total;
  }

  const rows = [...adds.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, ADD_ROWS).map(([name, value]) => ({ name, perSecond: Math.round(value / seconds) }));
  const all = [...adds.values()].reduce((total, value) => total + value, 0) + unnamed;

  return { unnamed: unnamed > 0, damage: { bossPerSecond: Math.round(bossTotal / seconds), addsPerSecond: Math.round(all / seconds), byAdd: unnamed > 0 ? [...rows, { name: "unnamed", perSecond: Math.round(unnamed / seconds) }] : rows } };
}

export function readTargetDamage<R>(rt: WclRuntime<R>, meta: Loaded["meta"], fight: ReportFight): Effect.Effect<Got<Damage>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const scope = `damage-targets:${fight.id}`;
    const kept = yield* cacheGet(rt, meta.code, scope, damageSchema);

    if (kept !== null) return { ok: true, value: kept };
    const read = yield* readTable(rt, meta.code, fight.id, "DamageDone", { by: "Target" }, decodeTargetTable);

    if (!read.ok) return read;
    const value = damageOf(read.value.data.entries, fight, Math.max(1, (fight.endTime - fight.startTime) / 1_000));
    yield* cachePut(rt, meta.code, scope, value, ttlOf(meta, fight, rt.nowMs));

    return { ok: true, value };
  });
}

interface Auras {
  readonly rows: NonNullable<Side["auras"]>;
  readonly over: boolean;
}

function aurasOf(table: typeof auraTable.Type, seconds: number): Auras {
  const rows = table.data.auras.flatMap(aura => {
    const pct = (aura.totalUptime ?? 0) / (seconds * 10);

    return pct > 0 && pct <= 100.5 ? [{ id: aura.guid ?? null, name: plain(aura.name, 60), pct: Math.round(pct) }] : [];
  });

  return { rows: rows.sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name)).slice(0, AURA_ROWS), over: table.data.auras.some(aura => (aura.totalUptime ?? 0) / (seconds * 10) > 100.5) };
}

function deathsOf(table: typeof deathTable.Type): NonNullable<Side["deaths"]> {
  const killers = new Map<string, { readonly id: number | null; readonly ability: string; n: number }>();

  for (const entry of table.data.entries) {
    const blow = entry.killingBlow ?? entry.killingAbility ?? entry.ability;
    const name = plain(blow?.name ?? "", 60);

    if (name === "") continue;
    const key = `${blow?.guid ?? name}`;
    const row = killers.get(key);

    if (row === undefined) killers.set(key, { id: blow?.guid ?? null, ability: name, n: 1 });
    else row.n += 1;
  }

  return { count: table.data.entries.length, top: [...killers.values()].sort((a, b) => b.n - a.n || a.ability.localeCompare(b.ability)).slice(0, KILLER_ROWS) };
}

interface SideRead {
  readonly side: Side | null;
  readonly notes: readonly string[];
  readonly partial: boolean;
}

function readSide<R>(rt: WclRuntime<R>, loaded: Loaded, fight: ReportFight, named: boolean): Effect.Effect<SideRead, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const meta = loaded.meta;
    const scope = `compare:v2:${fight.id}:${named ? "named" : "plain"}`;
    const kept = yield* cacheGet(rt, meta.code, scope, sideSchema);

    if (kept !== null) return { side: kept, notes: [], partial: loaded.partial };
    const code = meta.code;
    const seconds = Math.max(1, Math.round((fight.endTime - fight.startTime) / 1_000));

    const [damage, healing, targets, taken, cooldowns, debuffs, interrupts, dispels, deaths] = yield* Effect.all([
      readTable(rt, code, fight.id, "DamageDone", undefined, decodePlayerTable),
      readTable(rt, code, fight.id, "Healing", undefined, decodePlayerTable),
      readTargetDamage(rt, meta, fight),
      loadAbilities(rt, meta, fight, "optional", true),
      readCooldowns(rt, { loaded, fight }),
      readTable(rt, code, fight.id, "Debuffs", { enemies: true }, decodeAuraTable),
      loadTable(rt, meta, fight, "interrupts", "optional"),
      loadTable(rt, meta, fight, "dispels", "optional"),
      readTable(rt, code, fight.id, "Deaths", undefined, decodeDeathTable),
    ], { concurrency: "unbounded" });

    const notes: string[] = [];
    let partial = loaded.partial;

    const lost = (part: string, message: string): null => {
      partial = true;
      notes.push(`${part}: ${message}`);

      return null;
    };

    const used = <T>(part: string, got: Got<T>): T | null => got.ok ? got.value : lost(part, got.message);

    const damageDone = used("damage done", damage);
    const healed = used("healing", healing);
    const roster = damageDone === null || healed === null ? null : playersOf([damageDone, healed]);
    const hit = used("damage by target", targets);
    const aura = used("debuffs", debuffs);
    const killed = used("deaths", deaths);
    const auras = aura === null ? null : aurasOf(aura, seconds);

    const count = (part: string, table: TableRead): number | null => {
      if (!table.ok) return lost(part, table.failure.message);

      if (table.partial) return lost(part, PARTIAL);
      const total = countOf(table.rows);

      if (total !== null) return total;

      return lost(part, table.rows.rows.some(row => row.value === null) || table.rows.total === null ? "a row has no total, so the count is not known." : PARTIAL);
    };

    if (auras?.over === true) notes.push("debuffs: an uptime above the fight length (summed over targets) is left out.");

    if ("data" in cooldowns && cooldowns.data.truncated === true) lost("cooldowns", "the log has more rows than are listed, so the latest are cut off.");

    if (hit?.unnamed === true) lost("damage by target", "the log gives no type for some targets, so their damage is in the adds with no name.");

    const found: Omit<Side, "players"> = {
      seconds,
      size: roster === null ? null : roster.names.size,
      comp: roster === null ? null : roster.comp,
      intake: !taken.ok ? lost("damage taken", taken.failure.message) : taken.partial ? lost("damage taken", PARTIAL) : { perSecond: Math.round(taken.value.total / seconds), cut: taken.value.rows.length >= INTAKE_ROWS, rows: taken.value.rows.slice(0, INTAKE_ROWS).map(row => ({ id: row.id, ability: row.ability, perSecond: Math.round(row.damage / seconds), hits: row.hits })) },
      cooldowns: !("data" in cooldowns) ? lost("cooldowns", cooldowns.message) : cooldowns.status === "partial" ? lost("cooldowns", PARTIAL) : cooldowns.data.uses.map(use => ({ spell: use.spell, id: use.id, kind: use.kind, t: use.t, pct: use.t === null ? null : Math.round(use.t / seconds * 100) })),
      damage: hit === null ? null : hit.damage,
      auras: auras === null ? null : auras.rows,
      interrupts: count("interrupts", interrupts),
      dispels: count("dispels", dispels),
      deaths: killed === null ? null : deathsOf(killed),
    };

    const side: Side = named ? { ...found, players: roster === null ? null : roster.list } : found;

    const parts = [side.comp, side.intake, side.cooldowns, side.damage, side.auras, side.interrupts, side.dispels, side.deaths];

    if (parts.every(part => part === null)) return { side: null, notes, partial: true };

    if (!partial && parts.every(part => part !== null)) yield* cachePut(rt, code, scope, side, ttlOf(meta, fight, rt.nowMs));

    return { side, notes, partial };
  });
}

const GAP_ROWS = 8;

type IntakeRow = Intake["rows"][number];

const sameName = (a: IntakeRow, b: IntakeRow): boolean => a.ability.toLowerCase() === b.ability.toLowerCase();

interface Paired {
  readonly pairs: readonly (readonly [IntakeRow, IntakeRow])[];
  readonly ourOnly: readonly IntakeRow[];
  readonly theirOnly: readonly IntakeRow[];
}

function pairRows(ours: readonly IntakeRow[], theirs: readonly IntakeRow[]): Paired {
  const pairs: (readonly [IntakeRow, IntakeRow])[] = [];
  const done = new Set<IntakeRow>();
  const ourOnly: IntakeRow[] = [];
  const theirOnly: IntakeRow[] = [];
  const count = (rows: readonly IntakeRow[], row: IntakeRow): number => rows.filter(item => sameName(item, row)).length;
  const eligible = (a: IntakeRow, b: IntakeRow): boolean => sameName(a, b) && (a.id === null || b.id === null);

  for (const our of ours) {
    const their = our.id === null ? undefined : theirs.find(item => item.id === our.id);

    if (their !== undefined) {
      pairs.push([our, their]);
      done.add(our);
      done.add(their);
    }
  }

  for (const our of ours) {
    if (done.has(our)) continue;
    const candidates = theirs.filter(item => !done.has(item) && eligible(our, item));
    const [only] = candidates;
    done.add(our);

    for (const item of candidates) done.add(item);

    if (only !== undefined && candidates.length === 1 && count(ours, our) === 1 && count(theirs, our) === 1) pairs.push([our, only]);
    else if (candidates.length === 0 && !theirs.some(item => eligible(our, item))) ourOnly.push(our);
  }

  for (const their of theirs) {
    if (!done.has(their) && !ours.some(item => eligible(item, their))) theirOnly.push(their);
  }

  return { pairs, ourOnly, theirOnly };
}

export function intakeGaps(ours: Intake, theirs: Intake): IntakeGap[] {
  const { pairs, ourOnly, theirOnly } = pairRows(ours.rows, theirs.rows);
  const gap = (row: IntakeRow, ourRate: number | null, theirRate: number | null): IntakeGap[] => ourRate === null || theirRate === null ? [] : [{ id: row.id, ability: row.ability, ours: ourRate, theirs: theirRate, gap: ourRate - theirRate }];

  const gaps = [
    ...pairs.flatMap(([our, their]) => gap({ ...our, id: our.id ?? their.id }, our.perSecond, their.perSecond)),
    ...ourOnly.flatMap(row => gap(row, row.perSecond, theirs.cut ? null : 0)),
    ...theirOnly.flatMap(row => gap(row, ours.cut ? null : 0, row.perSecond)),
  ];

  return gaps.sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap) || a.ability.localeCompare(b.ability)).slice(0, GAP_ROWS);
}

function withFirstNames(read: SideRead): Effect.Effect<SideRead, never, StrategyAccessStore> {
  const side = read.side;
  const players = side?.players;

  if (side === null || players === null || players === undefined) return Effect.succeed(read);

  return readRosterNames().pipe(
    Effect.map(roster => {
      const names = strategyNames(roster);

      return { ...read, side: { ...side, players: players.map(player => ({ ...player, name: names.shorten(player.name) })) } };
    }),
    Effect.catch(() => Effect.succeed(read)),
  );
}

const duration = (fight: ReportFight): number => fight.endTime - fight.startTime;

export function bestOf(fights: readonly ReportFight[]): { readonly fight: ReportFight; readonly pick: "kill" | "best_wipe" } | null {
  const ended = fights.filter(fight => fight.inProgress !== true);
  const [kill] = ended.filter(fight => fight.kill === true).sort((a, b) => duration(a) - duration(b));

  if (kill !== undefined) return { fight: kill, pick: "kill" };
  const [wipe] = [...ended].sort((a, b) => (a.bossPercentage ?? 101) - (b.bossPercentage ?? 101) || duration(b) - duration(a));

  return wipe === undefined ? null : { fight: wipe, pick: "best_wipe" };
}

const sameBoss = (a: ReportFight, b: ReportFight): boolean => a.encounterID === b.encounterID;

function chooseBoss(ours: readonly ReportFight[], theirs: readonly ReportFight[], named: ReportFight | null, wanted: string | null, theirNamed: ReportFight | null): ReportFight | null {
  if (named !== null) return named;

  if (wanted !== null) return [...ours, ...theirs].find(fight => plain(fight.name, 60).toLowerCase().includes(wanted)) ?? null;

  return theirNamed ?? [...ours].reverse().find(fight => theirs.some(item => sameBoss(item, fight))) ?? null;
}

export const bossFights = (meta: ReportMeta): ReportFight[] => (meta.fights ?? []).filter(isBoss);

export interface ChosenPull {
  readonly loaded: Loaded;
  readonly fight: ReportFight;
  readonly pick: PullView["pick"];
}

export function comparePulls<R>(rt: WclRuntime<R>, ours: ChosenPull, other: WclRuntime<R>, theirs: ChosenPull, boss = plain(ours.fight.name, 60)): Effect.Effect<Read<ReportCompare>, D1Failed | LeaseLost, LogReportStore | StrategyAccessStore | R> {
  return Effect.gen(function*() {
    const [ourRead, theirSide] = yield* Effect.all([readSide(rt, ours.loaded, ours.fight, true), readSide(other, theirs.loaded, theirs.fight, false)], { concurrency: "unbounded" });
    const ourSide = yield* withFirstNames(ourRead);

    if (ourSide.side === null && theirSide.side === null) return refuse("unavailable", `Warcraft Logs gave no data for either pull of ${boss}. ${[...ourSide.notes.map(note => `Ours, ${note}`), ...theirSide.notes.map(note => `Theirs, ${note}`)].join(" ")}`.trim());

    const view = (found: ChosenPull, read: SideRead): SideView => {
      const line = fightLine(found.loaded.meta, found.fight);
      const pull: PullView = { fight: found.fight.id, result: line.result, left: line.result === "kill" ? 0 : line.wipePercent, pick: found.pick, difficulty: found.fight.difficulty ?? null };

      return read.side === null ? { ...pull, unavailable: true } : { ...pull, ...read.side };
    };

    const ourIntake = ourSide.side?.intake ?? null;
    const theirIntake = theirSide.side?.intake ?? null;

    const gaps = ourSide.side === null || theirSide.side === null || ourIntake === null || theirIntake === null ? null : {
      seconds: { ours: ourSide.side.seconds, theirs: theirSide.side.seconds },
      intakePerSecond: { ours: ourIntake.perSecond, theirs: theirIntake.perSecond },
      abilities: intakeGaps(ourIntake, theirIntake),
    };

    const notes = [...coverageNotes(ours.loaded), ...ourSide.notes.map(note => `Ours, ${note}`), ...theirSide.notes.map(note => `Theirs, ${note}`)];

    return finish(ourSide.partial || theirSide.partial || ourSide.side === null || theirSide.side === null, { boss, ours: view(ours, ourSide), theirs: view(theirs, theirSide), gaps }, notes);
  });
}

export interface CompareRequest {
  readonly theirs: string;
  readonly linked: ReadonlyMap<string, number | null>;
  readonly boss?: string | undefined;
  readonly fight?: number | undefined;
}

const blame = (who: string, refusal: Refusal): Refusal => refuse(refusal.status, `${who}: ${refusal.message}`, refusal.retryAfterSeconds);

export const NOT_LINKED = "That report is not linked in this channel. The bot reads another guild's report only when someone pasted its link in this request, or in an earlier request of the same channel or thread in the last 7 days. Paste the link again.";

export function readReportCompare<R>(rt: WclRuntime<R>, raidId: number, request: CompareRequest): Effect.Effect<Read<ReportCompare>, D1Failed | LeaseLost, LogReportStore | StrategyAccessStore | R> {
  const code = parseReportCode(request.theirs);

  if (code === null || !request.linked.has(code)) return Effect.succeed(refuse("no_report", NOT_LINKED));

  return Effect.gen(function*() {
    const other: WclRuntime<R> = { ...rt, pinned: code };
    const [ours, theirs] = yield* Effect.all([loadRaidReport(rt, raidId, "optional"), loadRaidReport(other, raidId, "optional")], { concurrency: "unbounded" });

    if (isRefusal(ours)) return blame("Our report", ours);

    if (isRefusal(theirs)) return blame("Their report", theirs);
    const ourBoss = bossFights(ours.meta);
    const theirBoss = bossFights(theirs.meta);
    const named = request.fight === undefined ? null : pickFight(ours.meta, request.fight);

    if (request.fight !== undefined && named === null) return refuse("no_such_fight", "That fight is not a boss fight of our report. Read the summary for the fight numbers.");
    const wanted = request.boss === undefined ? null : plain(request.boss, 60).toLowerCase();
    const hint = request.linked.get(code);
    const theirNamed = hint === null || hint === undefined ? null : pickFight(theirs.meta, hint);

    if (hint !== null && hint !== undefined && theirNamed === null) return refuse("no_such_fight", `Their link names fight ${hint}, but their report has no boss fight with that number. Link a boss pull, or leave the fight number out.`);

    const reference = chooseBoss(ourBoss, theirBoss, named, wanted, theirNamed);

    if (reference === null) {
      const names = [...new Set(theirBoss.map(fight => plain(fight.name, 60)))].slice(0, 12).join(", ");

      return refuse("no_such_fight", wanted === null ? `Their report and ours have no boss in common. Their report has: ${names}.` : `No boss of that name is in either report. Their report has: ${names}.`);
    }

    const boss = plain(reference.name, 60);

    if (theirNamed !== null && !sameBoss(theirNamed, reference)) return refuse("no_such_fight", `Their link names fight ${hint}, which is ${plain(theirNamed.name, 60)}, not ${boss}. Link a pull of ${boss}, or ask for ${plain(theirNamed.name, 60)}.`);
    const ourPull = named === null ? bestOf(ourBoss.filter(fight => sameBoss(fight, reference))) : { fight: named, pick: "named" as const };
    const theirPull = theirNamed !== null ? { fight: theirNamed, pick: "named" as const } : bestOf(theirBoss.filter(fight => sameBoss(fight, reference)));

    if (ourPull === null) return refuse("no_such_fight", `Our report has no ended pull of ${boss}.`);

    if (theirPull === null) return refuse("no_such_fight", `Their report has no ended pull of ${boss}. Their report has: ${[...new Set(theirBoss.map(fight => plain(fight.name, 60)))].slice(0, 12).join(", ")}.`);

    return yield* comparePulls(rt, { loaded: ours, ...ourPull }, other, { loaded: theirs, ...theirPull }, boss);
  });
}
