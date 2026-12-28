import { SyntheticFault, measureEffect, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { countD1, openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { botOperationLayer } from "../../src/operation-layer.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { JobsStore } from "../../src/stores/jobs-store.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { RunStore, RUN_LEASE_MS } from "../../src/stores/run-store.ts";
import { TickScheduleStore, type LastRuns } from "../../src/stores/tick-schedule-store.ts";
import { isDue, loadLastRuns, saveRuns } from "../../src/tick-schedule.ts";

const NOW = "2026-10-03T22:00:00.000Z";

class DependentReader extends Context.Service<DependentReader, {
  readonly runs: () => Effect.Effect<LastRuns, D1Failed>;
  readonly tickStore: TickScheduleStore["Service"];
  readonly runStore: RunStore["Service"];
}>()("tiger/bot/test/DependentReader") {
  static readonly layer = Layer.effect(
    DependentReader,
    Effect.gen(function* () {
      const tickStore = yield* TickScheduleStore;
      const runStore = yield* RunStore;

      return DependentReader.of({
        runs: () => tickStore.readLastRuns(),
        tickStore,
        runStore,
      });
    }),
  );
}

class SiblingReader extends Context.Service<SiblingReader, {
  readonly tickStore: TickScheduleStore["Service"];
}>()("tiger/bot/test/SiblingReader") {
  static readonly layer = Layer.effect(
    SiblingReader,
    Effect.map(TickScheduleStore, tickStore => SiblingReader.of({ tickStore })),
  );
}

layer(TestStoresLayer, { buildPerTest: true })("TickScheduleStore", suite => {
  suite.effect("reads tick keys, ignores invalid dates and keys past the prefix, and leaves invalid tasks due", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* TickScheduleStore;
      const insert = database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')");

      insert.run("tick:welcome board", NOW, NOW);
      insert.run("tick:history cleanup", "not-a-date", NOW);
      insert.run("tick;outside", NOW, NOW);
      insert.run("other:key", NOW, NOW);

      const measured = yield* store.readLastRuns();

      assert.deepStrictEqual([...measured.entries()], [["welcome board", Date.parse(NOW)]]);
      assert.strictEqual(isDue("welcome board", measured, "2026-10-03T22:05:00.000Z"), false);
      assert.strictEqual(isDue("history cleanup", measured, "2026-10-03T22:05:00.000Z"), true);
      assert.strictEqual(isDue("reminders", measured, "2026-10-03T22:05:00.000Z"), true);
    }));

  suite.effect("records slow tasks in one batch, replaces invalid dates, keeps newer timestamps, and skips empty writes", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* TickScheduleStore;
      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('tick:history cleanup', 'bad-date', ?, 'maintenance')").run(NOW);

      const older = "2026-10-03T22:00:00.000Z";
      const newer = "2026-10-03T22:15:00.000Z";
      const empty = yield* measureEffect(counted, store.recordRuns([], newer));

      assert.deepStrictEqual(empty.counts, { statements: 0, batches: 0 });

      yield* store.recordRuns(["welcome board", "history cleanup"], newer);

      yield* store.recordRuns(["welcome board"], older);

      const rows = database.prepare("SELECT key, value FROM settings WHERE key LIKE 'tick:%' ORDER BY key").all();

      assert.deepStrictEqual(rows.map(row => [row["key"], row["value"]]), [
        ["tick:history cleanup", newer],
        ["tick:welcome board", newer],
      ]);
    }));

  suite.effect("skips batch writes when the database handle omits batch", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const noBatch = countD1({ prepare: query => d1.prepare(query) });

      const measured = yield* measureEffect(
        noBatch,
        Effect.flatMap(TickScheduleStore, store => store.recordRuns(["welcome board"], NOW)),
      ).pipe(Effect.provide(TickScheduleStore.layer(noBatch)));

      assert.deepStrictEqual(measured.counts, { statements: 0, batches: 0 });
    }));

  suite.effect("maps sync prepare and async query failures to D1Failed and rolls back a failed batch", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* TickScheduleStore;
      const syncCause = new SyntheticFault({ stage: "prepare" });

      const syncDb: D1Database = {
        prepare() {
          throw syncCause;
        },
      };

      const syncExit = yield* Effect.exit(
        Effect.flatMap(TickScheduleStore, target => target.readLastRuns()).pipe(
          Effect.provide(TickScheduleStore.layer(syncDb)),
        ),
      );

      assert.strictEqual(expectD1Failure(syncExit, "tick-schedule.readLastRuns").cause, syncCause);

      const asyncCause = new SyntheticFault({ stage: "all" });

      const asyncDb: D1Database = {
        prepare(query) {
          let inner = d1.prepare(query);

          return {
            bind(...values) {
              inner = inner.bind(...values);

              return this;
            },
            run: () => inner.run(),
            first: <T extends object>() => inner.first<T>(),
            all: () => Promise.reject(asyncCause),
          };
        },
      };

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(TickScheduleStore, target => target.readLastRuns()).pipe(
          Effect.provide(TickScheduleStore.layer(asyncDb)),
        ),
      );

      assert.strictEqual(expectD1Failure(asyncExit, "tick-schedule.readLastRuns").cause, asyncCause);

      database.exec(`CREATE TRIGGER fail_second_tick BEFORE INSERT ON settings WHEN NEW.key = 'tick:history cleanup'
        BEGIN SELECT RAISE(ABORT, 'Synthetic batch abort'); END`);

      const batchExit = yield* Effect.exit(store.recordRuns(["welcome board", "history cleanup"], NOW));

      expectD1Failure(batchExit, "tick-schedule.recordRuns");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'tick:%'").get()?.["n"], 0);
    }));
});

describe("botStoresLayer and RunStore", () => {
  it.effect("builds lazily and shares TickScheduleStore and RunStore over one binding", () =>
    Effect.gen(function* () {
      const { d1 } = yield* Effect.acquireRelease(
        Effect.sync(() => openMigratedDatabase()),
        ({ database }) => Effect.sync(() => { database.close(); }),
      );

      const counted = countD1(d1);
      const stores = botStoresLayer({ DB: counted });

      yield* Effect.gen(function* () {
        yield* saveRuns(["welcome board", "reminders"], NOW);
        const runs = yield* loadLastRuns();

        assert.deepStrictEqual([...runs.entries()], [["welcome board", Date.parse(NOW)]]);

        const runStore = yield* RunStore;
        const request = yield* runStore.readRequest("missing");

        assert.strictEqual(request, null);
        assert.deepStrictEqual(yield* runStore.openRuns(NOW), []);
      }).pipe(Effect.provide(stores));

      const cause = new SyntheticFault({ stage: "readRequest" });
      const failingStores = botStoresLayer({ DB: { prepare() { throw cause; } } });

      const exit = yield* Effect.exit(
        Effect.flatMap(RunStore, store => store.readRequest("missing")).pipe(
          Effect.provide(failingStores),
        ),
      );

      assert.strictEqual(expectD1Failure(exit, "run.readRequest").cause, cause);
    }));

  it.effect("uses caller-supplied timestamps in RunStore.renewLease and RunStore.finishRun", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* Effect.acquireRelease(
        Effect.sync(() => openMigratedDatabase()),
        ({ database: handle }) => Effect.sync(() => { handle.close(); }),
      );

      const startMs = Date.now() + 600_000;
      const renewOneMs = startMs + 10_000;
      const renewTwoMs = startMs + 25_000;
      const finishedAt = "2030-01-02T03:04:05.678Z";
      const runId = "900000000000000001";
      const owner = "worker-a";

      database.prepare(`INSERT INTO bot_runs (run_id, owner, conversation_key, state, created_at)
        VALUES (?, 'runner', 'c:9', 'queued', ?)`).run(runId, NOW);

      yield* Effect.gen(function* () {
        const store = yield* RunStore;
        const lease = yield* store.takeLease(runId, owner, startMs);

        assert.deepStrictEqual(lease, { status: "taken" });
        assert.strictEqual(yield* store.renewLease(runId, owner, renewOneMs), true);

        const afterOne = database.prepare("SELECT lease_until FROM bot_runs WHERE run_id = ?").get(runId);

        assert.strictEqual(afterOne?.["lease_until"], new Date(renewOneMs + RUN_LEASE_MS).toISOString());
        assert.strictEqual(yield* store.renewLease(runId, owner, renewTwoMs), true);

        const afterTwo = database.prepare("SELECT lease_until FROM bot_runs WHERE run_id = ?").get(runId);

        assert.strictEqual(afterTwo?.["lease_until"], new Date(renewTwoMs + RUN_LEASE_MS).toISOString());
        assert.strictEqual(yield* store.finishRun(runId, owner, finishedAt), true);

        const finished = database.prepare("SELECT state, finished_at FROM bot_runs WHERE run_id = ?").get(runId);

        assert.strictEqual(finished?.["state"], "done");
        assert.strictEqual(finished?.["finished_at"], finishedAt);
      }).pipe(Effect.provide(RunStore.layer(d1).pipe(Layer.provide(JobsStore.layer(d1)))));
    }));

  it.effect("resolves dependent stores through botStoresLayer and reuses one shared dependency layer instance", () =>
    Effect.gen(function* () {
      const { d1 } = yield* Effect.acquireRelease(
        Effect.sync(() => openMigratedDatabase()),
        ({ database }) => Effect.sync(() => { database.close(); }),
      );

      const sharedStores = botStoresLayer({ DB: d1 });

      const composed = Layer.mergeAll(
        DependentReader.layer,
        SiblingReader.layer,
      ).pipe(Layer.provideMerge(sharedStores));

      yield* Effect.gen(function* () {
        const dependent = yield* DependentReader;
        const directTick = yield* TickScheduleStore;
        assert.strictEqual(dependent.tickStore, directTick);
        assert.strictEqual((yield* SiblingReader).tickStore, directTick);
        assert.strictEqual(dependent.runStore, yield* RunStore);

        yield* directTick.recordRuns(["welcome board"], NOW);
        const runs = yield* dependent.runs();

        assert.deepStrictEqual([...runs.entries()], [["welcome board", Date.parse(NOW)]]);
      }).pipe(Effect.provide(composed));
    }));

  it.effect("exposes the same store services lazily through botOperationLayer", () =>
    Effect.gen(function* () {
      const { d1 } = yield* Effect.acquireRelease(
        Effect.sync(() => openMigratedDatabase()),
        ({ database }) => Effect.sync(() => { database.close(); }),
      );

      const counted = countD1(d1);
      const operationLayer = botOperationLayer({ DB: counted });

      yield* Effect.gen(function* () {
        yield* saveRuns(["welcome board"], NOW);
        const runs = yield* loadLastRuns();
        const runStore = yield* RunStore;

        assert.deepStrictEqual([...runs.entries()], [["welcome board", Date.parse(NOW)]]);
        assert.strictEqual(yield* runStore.readRequest("missing"), null);
      }).pipe(Effect.provide(operationLayer));
    }));
});
