import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const runFake = <A, E = never, R = never>(program: Effect.Effect<A, E, R>): Promise<A> =>
  // SAFETY: the service fakes of these tests implement every method, so no program reads a store tag.
  Effect.runPromise(Effect.provideContext(program, Context.empty() as Context.Context<R>));
