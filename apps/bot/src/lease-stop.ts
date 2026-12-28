import * as Effect from "effect/Effect";
import { findLeaseLost, type LeaseLost } from "./capabilities/lease.ts";
import { D1Failed } from "./stores/d1.ts";

export const dieOnLeaseStop = <A, E, R>(program: Effect.Effect<A, E, R>): Effect.Effect<A, Exclude<E, LeaseLost>, R> =>
  Effect.catch(program, (error): Effect.Effect<never, Exclude<E, LeaseLost>> => {
    const lease = findLeaseLost(error);

    if (lease !== null) return Effect.die(lease);

    // SAFETY: a LeaseLost failure was handled above, so what remains is not a LeaseLost.
    return Effect.fail(error as Exclude<E, LeaseLost>);
  });

export const dieUnlessLeaseStop = <A, E, R>(program: Effect.Effect<A, E, R>): Effect.Effect<A, LeaseLost | D1Failed, R> =>
  Effect.catch(program, (error): Effect.Effect<never, LeaseLost | D1Failed> => {
    const lease = findLeaseLost(error);

    if (lease !== null) return Effect.fail(error instanceof D1Failed ? error : lease);

    return Effect.die(error);
  });
