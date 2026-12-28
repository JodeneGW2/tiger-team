import { TestDatabase, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { MembershipStore } from "../../src/stores/membership-store.ts";
import { StageProductionRefused, StageStore } from "../../src/stores/stage-store.ts";

const StageLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => StageStore.layer({
    prepare: sql => counted.prepare(sql),
    batch: statements => {
      const batch = counted.batch;

      if (batch === undefined) {
        return Promise.reject(new Error("batch is required"));
      }

      return batch.call(counted, statements);
    },
  })),
).pipe(Layer.provideMerge(TestDatabase.layer));

const BotLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(StageLayer, { buildPerTest: true })("StageStore", suite => {
  suite.effect("runs batches and supports empty batches", () =>
    Effect.gen(function* () {
      const store = yield* StageStore;

      const one = yield* store.runBatch("https://stage.test", [{ sql: "SELECT 1 AS n" }]);
      assert.deepStrictEqual(one, [[{ n: 1 }]]);

      const two = yield* store.runBatch("https://stage.test", [
        { sql: "INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)", params: ["k1", "v1", "2026-01-01T00:00:00Z", "t"] },
        { sql: "SELECT value FROM settings WHERE key = ?", params: ["k1"] },
      ]);

      assert.deepStrictEqual(two, [undefined, [{ value: "v1" }]]);

      const empty = yield* store.runBatch("https://stage.test", []);
      assert.deepStrictEqual(empty, []);
    }));

  suite.effect("refuses production origin before preparing or batching any statement", () =>
    Effect.gen(function* () {
      const { counted } = yield* TestDatabase;
      const store = yield* StageStore;

      const exit = yield* Effect.exit(store.runBatch("https://tigerteam.gg", [{ sql: "SELECT 1 AS n" }]));
      assert.ok(expectD1Failure(exit, "stage.runBatch").cause instanceof StageProductionRefused);

      assert.deepStrictEqual(counted.counts(), { statements: 0, batches: 0 });
    }));

  suite.effect("rolls back the first table when the last statement fails via a RAISE(ABORT) trigger", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* StageStore;

      database.exec(`
        CREATE TRIGGER abort_stage_last
        BEFORE INSERT ON bot_log_events
        WHEN NEW.key = 'trigger-abort'
        BEGIN
          SELECT RAISE(ABORT, 'synthetic stage failure');
        END;
      `);

      const exit = yield* Effect.exit(store.runBatch("https://stage.test", [
        { sql: "INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)", params: ["rolled-back", "1", "2026-01-01T00:00:00Z", "t"] },
        { sql: "INSERT INTO bot_log_events (key, line, created_at) VALUES (?, ?, ?)", params: ["trigger-abort", "boom", "2026-01-01T00:00:00Z"] },
      ]));

      assert.strictEqual(Exit.isFailure(exit), true);
      assert.strictEqual(counted.counts().batches, 1);
      assert.strictEqual(database.prepare("SELECT value FROM settings WHERE key = 'rolled-back'").get(), undefined);
    }));
});

layer(BotLayer, { buildPerTest: true })("MembershipStore rank reads", suite => {
  suite.effect("reads display_name and founding including departed members and returns null/false when absent", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* MembershipStore;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding) VALUES ('m-active', 'Active One', 'raider', '[]', '2026-01-01T00:00:00Z', 1)").run();
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at, founding) VALUES ('m-left', 'Departed One', 'member', '[]', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', 0)").run();

      assert.strictEqual(yield* store.readMemberDisplayName("m-active"), "Active One");
      assert.strictEqual(yield* store.readMemberDisplayName("m-left"), "Departed One");
      assert.strictEqual(yield* store.readMemberDisplayName("m-missing"), null);
      assert.strictEqual(yield* store.readMemberFounding("m-active"), true);
      assert.strictEqual(yield* store.readMemberFounding("m-left"), false);
      assert.strictEqual(yield* store.readMemberFounding("m-missing"), false);
    }));
});
