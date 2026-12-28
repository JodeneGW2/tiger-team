import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { D1Failed } from "./d1.ts";

export function isoMillis(operation: string, ms: number): Effect.Effect<string, D1Failed> {
  const parsed = Number.isFinite(ms) ? DateTime.make(ms) : Option.none();

  return Option.isSome(parsed)
    ? Effect.succeed(DateTime.formatIso(parsed.value))
    : Effect.fail(new D1Failed({ operation, cause: new RangeError("Invalid time value") }));
}

export function addMinutes(value: string, minutes: number): string {
  return new Date(Date.parse(value) + minutes * 60_000).toISOString();
}
