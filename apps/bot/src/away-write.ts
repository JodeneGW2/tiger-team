import * as Effect from "effect/Effect";
import { findLeaseLost } from "./capabilities/lease.ts";
import { mapMemberCommandError } from "./domain/member-commands.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { WriteObserver } from "./stores/member-command-store.ts";

export function awayWrite<A, E>(
  work: (observer: WriteObserver) => Effect.Effect<A, D1Failed>,
  failure: (error: D1Failed, dispatched: boolean) => E,
) {
  return Effect.suspend(() => {
    let dispatched = false;

    return work({ onDispatch: () => { dispatched = true; } }).pipe(
      Effect.mapError(mapMemberCommandError),
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        return lease !== null ? Effect.die(lease) : Effect.fail(failure(error, dispatched));
      }),
    );
  });
}
