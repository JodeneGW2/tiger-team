import * as Cause from "effect/Cause";
import { D1Failed } from "./stores/d1.ts";

const MAX_UNWRAP_DEPTH = 16;

export function toolFailure<E>(error: E): E | D1Failed["cause"] {
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth < MAX_UNWRAP_DEPTH && current instanceof D1Failed && !seen.has(current); depth += 1) {
    seen.add(current);
    current = current.cause;
  }

  return current === error ? error : current;
}

export const storeFailure = <E>(cause: Cause.Cause<E>): D1Failed["cause"] => toolFailure(Cause.squash(cause));

export function failureOutcome<
  Kind extends "unknown_commit" | "unavailable_evidence",
  Decision,
  Failure,
>(
  kind: Kind,
  decision: Decision,
  cause: Failure | undefined,
) {
  return cause === undefined
    ? { kind, decision }
    : { kind, decision, cause };
}
