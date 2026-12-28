import * as Effect from "effect/Effect";
import type { D1Failed } from "./stores/d1.ts";
import { TickScheduleStore, type LastRuns } from "./stores/tick-schedule-store.ts";

export function patchbotPollSlot(at: string): number {
  return Math.floor((Date.parse(at) - 10 * 60_000) / (30 * 60_000));
}

const TASK_EVERY_MINUTES = new Map<string, number>([
  ["addon diagnostics", 15],
  ["planner checks", 15],
  ["knowledge index", 15],
  ["request index", 15],
  ["history cleanup", 60],
  ["daily digest", 60],
  ["agent usage report", 60],
  ["funnel report", 60],
  ["role reconciliation", 15],
  ["welcome board", 15],
  ["loot standings board", 15],
]);

export function isDue(name: string, runs: LastRuns, now: string): boolean {
  const minutes = TASK_EVERY_MINUTES.get(name);
  const last = runs.get(name);

  if (minutes === undefined || last === undefined) return true;
  const slot = minutes * 60_000;

  return Math.floor(last / slot) < Math.floor(Date.parse(now) / slot);
}

export const loadLastRuns = Effect.fnUntraced(function* () {
  const store = yield* TickScheduleStore;

  return yield* store.readLastRuns();
});

export function saveRuns(names: readonly string[], now: string): Effect.Effect<void, D1Failed, TickScheduleStore> {
  const slow = names.filter(name => TASK_EVERY_MINUTES.has(name));

  if (slow.length === 0) return Effect.void;

  return Effect.flatMap(TickScheduleStore, store => store.recordRuns(slow, now));
}
