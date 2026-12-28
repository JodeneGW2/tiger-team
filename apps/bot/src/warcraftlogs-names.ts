import type { LeaseLost } from "./capabilities/lease.ts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { D1Failed } from "./stores/d1.ts";
import type { LogReportStore } from "./stores/log-report-store.ts";
import type { WclJson } from "./warcraftlogs-client.ts";
import { cacheGet, cachePut, plain, type WclRuntime } from "./warcraftlogs-reads.ts";

const roster = { parse: Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.Finite, name: Schema.String, subType: Schema.NullOr(Schema.String) }))) };

const ROSTER_SECONDS = 600;

export function foreignNames<R>(rt: WclRuntime<R>, codes: readonly string[], fresh = false): Effect.Effect<ReadonlyMap<string, string> | null, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const rosters = yield* Effect.all(codes.map(code => Effect.gen(function*() {
      const kept = fresh ? null : yield* cacheGet(rt, code, "roster:v1", roster);

      if (kept !== null) return kept;

      if (rt.client === null) return null;
      const read = yield* rt.client.actors(code, "optional");

      if (!read.ok || read.partial) return null;
      const list = read.value.flatMap(actor => actor.type === "Player" ? [{ id: actor.id, name: actor.name, subType: actor.subType }] : []);
      yield* cachePut(rt, code, "roster:v1", list, ROSTER_SECONDS);

      return list;
    })), { concurrency: "unbounded" });

    const labels = new Map<string, string>();

    for (const list of rosters) {
      if (list === null) return null;

      for (const player of list) labels.set(player.name, `${plain(player.subType ?? "", 20) || "Player"} #${player.id}`);
    }

    return labels;
  });
}

function nameMatcher(names: ReadonlyMap<string, string>): RegExp | null {
  const found = [...names.keys()].sort((x, y) => y.length - x.length || x.localeCompare(y)).map(name => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));

  return found.length === 0 ? null : new RegExp(`(?<![\\p{L}\\p{N}_])(${found.join("|")})(?:-[\\p{L}\\p{N}']+)?(?![\\p{L}\\p{N}_])`, "giu");
}

const byLowerCase = (names: ReadonlyMap<string, string>): ReadonlyMap<string, string> => new Map([...names].map(([name, label]) => [name.toLowerCase(), label] as const));

export function redactNames(value: WclJson, names: ReadonlyMap<string, string>): WclJson {
  const matcher = nameMatcher(names);

  if (matcher === null) return value;
  const labels = byLowerCase(names);
  const swap = (text: string): string => text.replace(matcher, (_, name: string) => labels.get(name.toLowerCase()) ?? "player");

  const walk = (item: WclJson): WclJson => {
    if (Predicate.isString(item)) return swap(item);

    if (Array.isArray(item)) return item.map(walk);

    return item instanceof Object ? Object.fromEntries(Object.entries(item).map(([key, inner]) => [swap(key), walk(inner)])) : item;
  };

  return walk(value);
}

export const NOT_PLAYER: ReadonlySet<string> = new Set(["NPC", "Pet", "Boss", "Unknown", "Enemy"]);

type Actor = { readonly name: string; readonly id: number; readonly type: string };

const isActor = (item: WclJson): item is Actor => Predicate.isObject(item) && !Array.isArray(item) && Predicate.isString(item["name"]) && Predicate.isNumber(item["id"]) && Predicate.isString(item["type"]);

export function hasUnknownPlayer(value: WclJson, names: ReadonlyMap<string, string>): boolean {
  const known = byLowerCase(names);

  const unknown = (item: WclJson): boolean => {
    if (Array.isArray(item)) return item.some(unknown);

    if (!(item instanceof Object)) return false;

    if (isActor(item) && !NOT_PLAYER.has(item.type) && !known.has(item.name.toLowerCase().split("-")[0] ?? "")) return true;

    return Object.values(item).some(unknown);
  };

  return unknown(value);
}
