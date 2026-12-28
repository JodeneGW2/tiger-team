import assert from "node:assert/strict";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

export const rejects = <A, E>(program: Effect.Effect<A, E>, expected?: Parameters<typeof assert.rejects>[1]) =>
  Effect.exit(program).pipe(Effect.flatMap(exit => Effect.promise(() => {
    const outcome = Exit.isSuccess(exit) ? Promise.resolve(exit.value) : Promise.reject(Cause.squash(exit.cause));

    return expected === undefined ? assert.rejects(outcome) : assert.rejects(outcome, expected);
  })));
