import type { LeaseLost } from "./capabilities/lease.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import type { TableInput, EventsInput } from "./capabilities/live-pull.ts";
import { EventRow, ExploreRow, type EventRows, type TableRows } from "./capabilities/live-pull-results.ts";
import { MAX_TABLE_ROWS } from "./capabilities/log-kinds.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { LogReportStore } from "./stores/log-report-store.ts";
import type { ReadOptions } from "./warcraftlogs-client.ts";
import { num, cacheGet, cachePut, failureRead, finish, normalizeKicks, plain, type Read, type WclRuntime } from "./warcraftlogs-reads.ts";
import { isTarget, loadActors, loadTarget, ttlOf, type Target } from "./warcraftlogs-live.ts";

const TABLE_ROWS = 15;

const EVENT_ROWS = 80;

const ROW_PARTS = 3;

const VIEW = { ability: "Ability", source: "Source", target: "Target" } as const;

function windowOf(fight: { readonly startTime: number; readonly endTime: number }, from: number | undefined, to: number | undefined) {
  const start = Math.min(fight.endTime, fight.startTime + Math.round((from ?? 0) * 1_000));
  const end = to === undefined ? fight.endTime : Math.max(start, Math.min(fight.endTime, fight.startTime + Math.round(to * 1_000)));

  return { from: start, to: end };
}

type Options = { -readonly [Key in keyof ReadOptions]: ReadOptions[Key] };

function narrowOf(input: TableInput | EventsInput): Options {
  const options: Options = {};

  if (input.enemies === true) options.enemies = true;

  if (input.source !== undefined) options.source = input.source;

  if (input.target !== undefined) options.target = input.target;

  if (input.ability !== undefined) options.ability = input.ability;

  return options;
}

const tableRow = looseStruct({
  name: Schema.String,
  id: num,
  guid: num,
  type: Schema.optional(Schema.NullOr(Schema.String)).pipe(Schema.catchDecoding(() => Effect.succeedSome(null))),
  total: num,
  totalUses: num,
  totalUptime: num,
  hitCount: num,
  uses: num,
  deathTime: num,
  timestamp: num,
  killingBlow: Schema.optional(Schema.NullOr(looseStruct({ name: Schema.optional(Schema.NullOr(Schema.String)), guid: num }))),
  killingAbility: Schema.optional(Schema.NullOr(looseStruct({ name: Schema.optional(Schema.NullOr(Schema.String)), guid: num }))),
  ability: Schema.optional(Schema.NullOr(looseStruct({ name: Schema.optional(Schema.NullOr(Schema.String)), guid: num }))),
  spellsInterrupted: num,
  entries: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  details: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  abilities: Schema.optional(Schema.NullOr(Schema.Array(looseStruct({ name: Schema.String, guid: num, total: num })))),
});

const tablePayload = Schema.Struct({ data: looseStruct({ entries: Schema.optional(Schema.Array(tableRow)), auras: Schema.optional(Schema.Array(tableRow)) }) });

const decodeTablePayload = Schema.decodeUnknownOption(tablePayload);

const tableCache = {
  parse: Schema.decodeUnknownSync(Schema.Struct({
    rows: Schema.Array(ExploreRow),
    count: Schema.Int,
    total: Schema.optional(Schema.NullOr(Schema.Finite)),
    notes: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  })),
};

const rounded = (value: number | null | undefined): number | undefined => value === null || value === undefined ? undefined : Math.round(value);

export function readTableRows<R>(rt: WclRuntime<R>, raidId: number, fightId: number, input: TableInput): Effect.Effect<Read<TableRows>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const target = yield* loadTarget(rt, raidId, fightId);

    if (!isTarget(target)) return target;
    const { loaded, fight } = target;
    const recipients = input.type === "Debuffs" && input.by === "target" && input.ability !== undefined;
    const version = input.type === "Interrupts" || input.type === "Dispels" ? "x:v3" : recipients ? "x:v2" : "x";
    const scope = `${version}:${fight.id}:${input.type}:${input.by ?? ""}:${input.enemies === true ? "e" : ""}:${input.source ?? ""}:${input.target ?? ""}:${input.ability ?? ""}:${input.from ?? ""}:${input.to ?? ""}`;
    const limit = input.limit ?? TABLE_ROWS;
    const kept = yield* cacheGet(rt, loaded.meta.code, scope, tableCache);

    if (kept !== null) {
      const { notes, ...data } = kept;

      return finish(loaded.partial, { ...data, fight: fight.id, type: input.type, rows: data.rows.slice(0, limit) }, [...notes]);
    }

    if (rt.client === null) return failureRead("disabled", null);
    const window = windowOf(fight, input.from, input.to);

    const result = recipients
      ? yield* readDebuffRecipients(rt, target, input, window)
      : yield* readTable(rt, target, input, window);

    if (!("data" in result)) return result;
    const { rows, count, total } = result.data;

    if (result.status === "ok") yield* cachePut(rt, loaded.meta.code, scope, { rows: rows.slice(0, MAX_TABLE_ROWS), count, total, notes: result.notes }, ttlOf(loaded.meta, fight, rt.nowMs));

    return finish(result.status === "partial" || loaded.partial, { ...result.data, rows: rows.slice(0, limit) }, [...result.notes]);
  });
}

function readTable<R>(rt: WclRuntime<R>, target: Target, input: TableInput, window: ReturnType<typeof windowOf>): Effect.Effect<Read<TableRows>, LeaseLost, R> {
  return Effect.gen(function*() {
    const { loaded, fight } = target;

    if (rt.client === null) return failureRead("disabled", null);
    const windowed = input.from !== undefined || input.to !== undefined;
    const options = narrowOf(input);

    if (input.by !== undefined) options.by = VIEW[input.by];

    if (windowed) {
      options.from = window.from;
      options.to = window.to;
    }

    const read = yield* rt.client.table(loaded.meta.code, fight.id, input.type, "optional", options);

    if (!read.ok) return failureRead(read.reason, read.retryAfterSeconds);

    const parsed = decodeTablePayload(read.value);
    const entries = Option.isSome(parsed) ? parsed.value.data.entries ?? parsed.value.data.auras : undefined;

    if ((input.type === "Interrupts" || input.type === "Dispels") && (entries === undefined || entries.some(entry => entry.entries != null || entry.details != null))) {
      const kicks = normalizeKicks(read.value, input.by === "ability" ? "ability" : "actor");

      if (kicks === null) return failureRead("invalid_response", null);
      const rows = kicks.rows.map((row): ExploreRow => ({ name: row.name, id: row.id, total: row.value ?? undefined, parts: row.parts.length === 0 ? undefined : row.parts.slice(0, ROW_PARTS).map(part => ({ name: part.name, total: part.value })) }));

      return finish(read.partial || kicks.truncated, { fight: fight.id, type: input.type, rows, count: rows.length, total: kicks.total }, []);
    }

    if (entries === undefined) return failureRead("invalid_response", null);
    const seconds = Math.max(1, (window.to - window.from) / 1_000);
    const spellRows = input.by === "ability" || input.type === "Buffs" || input.type === "Debuffs";

    const rows = entries.map((entry): ExploreRow => {
      const diedAt = input.type === "Deaths" ? entry.deathTime ?? entry.timestamp ?? null : null;
      const blow = entry.killingBlow ?? entry.killingAbility ?? entry.ability;

      return {
        name: plain(entry.name, 60),
        id: spellRows ? entry.guid ?? entry.id ?? undefined : entry.id ?? entry.guid ?? undefined,
        type: entry.type === null || entry.type === undefined ? undefined : plain(entry.type, 20),
        total: rounded(entry.spellsInterrupted ?? entry.total),
        hits: rounded(entry.hitCount),
        uses: rounded(entry.totalUses ?? entry.uses),
        uptime: entry.totalUptime === null || entry.totalUptime === undefined ? undefined : Math.round(entry.totalUptime / 1_000),
        pct: entry.totalUptime === null || entry.totalUptime === undefined || entry.totalUptime > seconds * 1_000 ? undefined : Math.round(entry.totalUptime / 10 / seconds),
        at: diedAt === null ? undefined : Math.max(0, Math.round((diedAt - fight.startTime) / 1_000)),
        by: plain(blow?.name ?? "", 60) || undefined,
        byId: blow?.guid ?? undefined,
        parts: entry.abilities === null || entry.abilities === undefined ? undefined : entry.abilities.flatMap(part => (part.total ?? 0) > 0 ? [{ name: plain(part.name, 40), total: Math.round(part.total ?? 0), id: part.guid ?? undefined }] : []).slice(0, ROW_PARTS),
      };
    });

    const notes = entries.some(entry => (entry.totalUptime ?? 0) > seconds * 1_000) ? ["An uptime is longer than the window (the log may sum it over targets), so its pct is left out."] : [];

    return finish(read.partial, { fight: fight.id, type: input.type, rows, count: rows.length }, notes);
  });
}

const eventRow = looseStruct({
  timestamp: Schema.Finite,
  type: Schema.String,
  sourceID: num,
  targetID: num,
  sourceInstance: num,
  targetInstance: num,
  abilityGameID: num,
  amount: num,
  unmitigatedAmount: num,
  overheal: num,
  absorbed: num,
  stack: num,
});

const decodeEventRows = Schema.decodeUnknownOption(Schema.Array(eventRow));

interface Recipient {
  uses: number;
  maxStacks: number;
  readonly active: Map<string, number>;
  since: number;
  uptime: number;
}

function readDebuffRecipients<R>(rt: WclRuntime<R>, target: Target, input: TableInput, window: ReturnType<typeof windowOf>): Effect.Effect<Read<TableRows>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const { loaded, fight } = target;

    if (rt.client === null) return failureRead("disabled", null);
    const read = yield* rt.client.events(loaded.meta.code, fight.id, "Debuffs", fight.startTime, window.to, "optional", { ...narrowOf(input), limit: 1_000 });

    if (!read.ok) return failureRead(read.reason, read.retryAfterSeconds);
    const parsed = decodeEventRows(read.value.events);

    if (Option.isNone(parsed)) return failureRead("invalid_response", null);
    const recipients = new Map<number, Recipient>();
    let partial = read.partial || read.value.next !== null;

    for (const event of parsed.value) {
      if (event.targetID == null || event.abilityGameID !== input.ability || event.timestamp > window.to) continue;
      const applies = event.type === "applydebuff";
      const removes = event.type === "removedebuff";
      const stacks = event.type === "applydebuffstack" || event.type === "removedebuffstack" || event.type === "changedebuffstack";

      if (!applies && !removes && !stacks && event.type !== "refreshdebuff") continue;
      const recipient = recipients.get(event.targetID) ?? { uses: 0, maxStacks: 0, active: new Map(), since: event.timestamp, uptime: 0 };
      const key = `${event.sourceID ?? 0}:${event.sourceInstance ?? 0}:${event.targetInstance ?? 0}`;
      const wasActive = recipient.active.size > 0;

      const previous = recipient.active.get(key);
      const next = event.stack ?? previous ?? 1;

      if (!applies && previous === undefined) partial = true;

      if (removes || next === 0) recipient.active.delete(key);
      else recipient.active.set(key, next);

      if (!wasActive && recipient.active.size > 0) recipient.since = event.timestamp;

      if (wasActive && recipient.active.size === 0) recipient.uptime += Math.max(0, event.timestamp - Math.max(window.from, recipient.since));

      if (event.timestamp >= window.from) {
        if (applies) recipient.uses += 1;
        recipient.maxStacks = Math.max(recipient.maxStacks, previous ?? 0, removes ? 0 : next);
      }

      recipients.set(event.targetID, recipient);
    }

    const names = recipients.size === 0 ? null : yield* loadActors(rt, loaded.meta);
    const rows: ExploreRow[] = [];

    for (const [id, recipient] of recipients) {
      const uptime = recipient.uptime + (recipient.active.size > 0 ? Math.max(0, window.to - Math.max(window.from, recipient.since)) : 0);

      if (uptime === 0 && recipient.uses === 0 && !partial) continue;
      rows.push({
        name: names?.get(id) ?? `#${id}`,
        id,
        uses: recipient.uses,
        maxStacks: Math.max(recipient.maxStacks, ...recipient.active.values()),
        uptime: partial ? undefined : Math.round(uptime / 1_000),
        pct: partial || window.to === window.from ? undefined : Math.round(uptime * 100 / (window.to - window.from)),
      });
    }

    rows.sort((a, b) => (b.uptime ?? 0) - (a.uptime ?? 0) || (b.uses ?? 0) - (a.uses ?? 0) || a.name.localeCompare(b.name));
    const missingNames = recipients.size > 0 && names === null;
    const notes = partial ? ["Some debuff events are missing. Applications and stacks are the counts seen. Uptime is unknown."] : [];

    if (missingNames) notes.push("The actor names could not be read. The rows show actor IDs.");

    return finish(partial || missingNames, { fight: fight.id, type: input.type, rows, count: rows.length }, notes);
  });
}

const eventsCache = { parse: Schema.decodeUnknownSync(Schema.Struct({ rows: Schema.Array(EventRow), next: Schema.NullOr(Schema.Finite) })) };

export function readEventRows<R>(rt: WclRuntime<R>, raidId: number, fightId: number, input: EventsInput): Effect.Effect<Read<EventRows>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const target = yield* loadTarget(rt, raidId, fightId);

    if (!isTarget(target)) return target;
    const { loaded, fight } = target;
    const scope = `ev2:${fight.id}:${input.type}:${input.enemies === true ? "e" : ""}:${input.source ?? ""}:${input.target ?? ""}:${input.ability ?? ""}:${input.from ?? ""}:${input.to ?? ""}:${input.limit ?? ""}:${input.filter ?? ""}`;
    const kept = yield* cacheGet(rt, loaded.meta.code, scope, eventsCache);

    if (kept !== null) return finish(loaded.partial, { fight: fight.id, type: input.type, ...kept }, []);

    if (rt.client === null) return failureRead("disabled", null);
    const window = windowOf(fight, input.from, input.to);
    const limit = input.limit ?? EVENT_ROWS;
    const options = narrowOf(input);
    options.limit = limit;

    if (input.filter !== undefined) options.filter = input.filter;

    const [read, names] = yield* Effect.all([rt.client.events(loaded.meta.code, fight.id, input.type, window.from, window.to, "optional", options), loadActors(rt, loaded.meta)], { concurrency: "unbounded" });

    if (!read.ok) return failureRead(read.reason, read.retryAfterSeconds);
    const parsed = decodeEventRows(read.value.events);

    if (Option.isNone(parsed)) return failureRead("invalid_response", null);
    const name = (id: number | null | undefined): string | undefined => id === null || id === undefined ? undefined : id < 0 ? "environment" : names?.get(id) ?? `#${id}`;
    const notes = names === null ? ["The actor names could not be read: a name shows as #id."] : [];

    const rows = parsed.value.slice(0, limit).map((event): EventRow => ({
      t: Math.round((event.timestamp - fight.startTime) / 100) / 10,
      type: event.type,
      src: name(event.sourceID),
      tgt: name(event.targetID),
      id: event.abilityGameID ?? undefined,
      amount: rounded(event.amount),
      unmit: rounded(event.unmitigatedAmount),
      over: rounded(event.overheal),
      stack: event.stack ?? undefined,
    }));

    const next = read.value.next === null ? null : (read.value.next - fight.startTime) / 1_000;

    if (!read.partial && names !== null) yield* cachePut(rt, loaded.meta.code, scope, { rows, next }, ttlOf(loaded.meta, fight, rt.nowMs));

    return finish(loaded.partial || read.partial, { fight: fight.id, type: input.type, rows, next }, notes);
  });
}
