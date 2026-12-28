import { assert } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";

export class SyntheticFault extends Data.TaggedError("SyntheticFault")<{ readonly stage: string }> {}

export class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: D1Database;
  readonly counted: CountingD1;
}>()("tiger/bot/test/TestDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

export const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

export function expectFailure<A, E>(exit: Exit.Exit<A, E>): E {
  assert.strictEqual(Exit.isFailure(exit), true);

  if (Exit.isSuccess(exit)) assert.fail("Expected a failing Exit.");
  const found = Cause.findErrorOption(exit.cause);

  assert.strictEqual(Option.isSome(found), true);

  if (Option.isNone(found)) assert.fail("Expected a typed failure.");

  return found.value;
}

export const measureEffect = Effect.fnUntraced(function* <A, E, R>(
  counted: CountingD1,
  effect: Effect.Effect<A, E, R>,
) {
  const before = counted.counts();
  const value = yield* effect;
  const after = counted.counts();

  return {
    value,
    counts: {
      statements: after.statements - before.statements,
      batches: after.batches - before.batches,
    },
  };
});

export function expectD1Failure<A>(exit: Exit.Exit<A, D1Failed>, operation: string): D1Failed {
  const error = expectFailure(exit);

  assert.ok(error instanceof D1Failed);
  assert.strictEqual(error.operation, operation);

  return error;
}
