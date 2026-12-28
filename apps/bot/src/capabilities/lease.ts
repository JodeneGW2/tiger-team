import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";

export class LeaseLost extends Error {}

const MAX_CAUSE_DEPTH = 16;

export function findLeaseLost<E>(error: E): LeaseLost | null {
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current != null && !seen.has(current); depth += 1) {
    if (current instanceof LeaseLost) return current;
    seen.add(current);

    if (current instanceof Error) {
      current = current.cause;
      continue;
    }

    if (Predicate.isObject(current) && "cause" in current) {
      current = current["cause"];
      continue;
    }

    break;
  }

  return null;
}

export const isLeaseStop = (cause: Cause.Cause<unknown>): boolean =>
  findLeaseLost(Cause.squash(cause)) !== null;
