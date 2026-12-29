import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { findLeaseLost } from "./capabilities/lease.ts";
import type { D1Failed } from "./stores/d1.ts";

export type StoreQueryRunner<S> = <A>(program: Effect.Effect<A, D1Failed, S>) => Effect.Effect<A, D1Failed>;

export function catchCapabilityStoreError<A, E, R>(
  effect: Effect.Effect<A, D1Failed, R>,
  onCause: (error: D1Failed) => void,
  onFailure: (error: D1Failed) => E,
): Effect.Effect<A, E, R> {
  return effect.pipe(
    Effect.catch(error => {
      const lease = findLeaseLost(error);

      if (lease !== null) return Effect.die(lease);

      onCause(error);

      return Effect.fail(onFailure(error));
    }),
  );
}

export function runCapabilityWithStore<I, S, A, Out>(
  tag: Context.Service<I, S>,
  run: (runQuery: StoreQueryRunner<I>, onCause: (error: D1Failed) => void) => Effect.Effect<A>,
  toOutcome: (result: A, cause: D1Failed | undefined) => Out,
): Effect.Effect<Out, never, I> {
  return Effect.gen(function* () {
    const store = yield* tag;
    let cause: D1Failed | undefined;

    const result = yield* run(
      program => program.pipe(Effect.provideService(tag, store)),
      error => { cause = error; },
    );

    return toOutcome(result, cause);
  });
}
