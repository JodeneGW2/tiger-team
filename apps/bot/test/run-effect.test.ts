import assert from "node:assert/strict";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { TickScheduleStore } from "../src/stores/tick-schedule-store.ts";
import { run, runExit, withTestStores, runWithStores, runExitWithStores } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";

const NOW = "2026-12-10T19:00:00.000Z";

test("run accepts a D1Database or bindings, returns values, and disposes its runtime", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const tracker = trackAllStores(t);

  await run(d1, Effect.flatMap(TickScheduleStore, store => store.recordRuns(["welcome board"], NOW)));
  tracker.assertAllReleased();

  tracker.reset();
  const runs = await run({ DB: d1 }, Effect.flatMap(TickScheduleStore, store => store.readLastRuns()));
  assert.deepEqual([...runs.entries()], [["welcome board", Date.parse(NOW)]]);
  tracker.assertAllReleased();
});

test("run throws D1Failed.cause and runExit preserves the Exit value", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const tracker = trackAllStores(t);
  const rootCause = new RangeError("bad tick value");
  const failing = Effect.fail(new D1Failed({ operation: "tick.record", cause: rootCause }));

  await assert.rejects(() => run(d1, failing), error => error === rootCause);

  tracker.reset();
  const exit = await runExit({ DB: d1 }, failing);
  assert.equal(Exit.isFailure(exit), true);

  if (Exit.isFailure(exit)) {
    const found = Cause.findErrorOption(exit.cause);
    assert.equal(Option.isSome(found), true);

    if (Option.isSome(found)) {
      assert.equal(found.value.cause, rootCause);
    }
  }

  tracker.assertAllReleased();
});

test("withTestStores shares one runtime across calls and disposes it after errors", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const tracker = trackAllStores(t);

  const count = await withTestStores(d1, async stores => {
    await runWithStores(stores, Effect.flatMap(TickScheduleStore, store => store.recordRuns(["welcome board"], NOW)));
    const second = await runExitWithStores(stores, Effect.flatMap(TickScheduleStore, store => store.readLastRuns()));
    assert.equal(Exit.isSuccess(second), true);

    return Exit.isSuccess(second) ? second.value.size : 0;
  });

  assert.equal(count, 1);
  tracker.assertAllReleased();

  tracker.reset();
  const boom = new Error("body failed");

  await assert.rejects(
    () => withTestStores({ DB: d1 }, async () => { throw boom; }),
    error => error === boom,
  );

  tracker.assertAllReleased();
});
