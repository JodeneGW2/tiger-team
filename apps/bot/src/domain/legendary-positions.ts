import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { D1Failed } from "../stores/d1.ts";
import {
  LegendaryPositionsStore,
  type InvalidLegendaryOrder,
  type LegendaryPositionRow,
} from "../stores/legendary-positions-store.ts";

export class InvalidLegendaryOrderError extends Error {}

export class OpeningOrderMismatchError extends InvalidLegendaryOrderError {}

export function mapLegendaryOrderError(error: D1Failed | InvalidLegendaryOrder): D1Failed {
  if (!Predicate.isTagged(error, "InvalidLegendaryOrder")) return error;
  const options = error.cause === undefined ? undefined : { cause: error.cause };

  const cause = error.kind === "mismatch"
    ? new OpeningOrderMismatchError(error.reason, options)
    : new InvalidLegendaryOrderError(error.reason, options);

  return new D1Failed({ operation: error.operation, cause });
}

export function resolveLegendarySeasonId(raidId?: number): Effect.Effect<number | null, D1Failed, LegendaryPositionsStore> {
  return Effect.flatMap(LegendaryPositionsStore, store => store.resolveLegendarySeasonId(raidId));
}

export function readLegendaryPositions(seasonId: number): Effect.Effect<readonly LegendaryPositionRow[], D1Failed, LegendaryPositionsStore> {
  return Effect.flatMap(LegendaryPositionsStore, store => store.readLegendaryPositions(seasonId)).pipe(Effect.mapError(mapLegendaryOrderError));
}

export function assignLegendaryPositions(cutoff: string, now: string, seasonId?: number): Effect.Effect<void, D1Failed, LegendaryPositionsStore> {
  return Effect.flatMap(LegendaryPositionsStore, store => store.assignLegendaryPositions(cutoff, now, seasonId)).pipe(Effect.mapError(mapLegendaryOrderError));
}
