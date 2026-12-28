import { TestDatabase, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { recordPosted } from "../../src/bot-delivery.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { DeliveryStore } from "../../src/stores/delivery-store.ts";

const NOW = "2026-10-18T12:00:00.000Z";

const RUN = "900000000000000010";

const TestDeliveryStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => DeliveryStore.layer(counted)),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestDeliveryStoreLayer, { buildPerTest: true })("DeliveryStore", suite => {
  suite.effect("records slot 0 atomically in one batch and records later slots without batch", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* DeliveryStore;
      database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, created_at) VALUES (?, 'runner', 'c:1', 'running', ?)")
        .run(RUN, NOW);

      assert.strictEqual(yield* store.readSavedId(RUN, 0), null);
      assert.strictEqual(yield* store.hasStarted(RUN, 0), false);

      yield* store.recordStarted(RUN, 0, NOW);

      assert.strictEqual(yield* store.hasStarted(RUN, 0), true);

      yield* store.recordPosted(RUN, 0, "700000000000000010", NOW, null);

      assert.strictEqual(yield* store.readSavedId(RUN, 0), "700000000000000010");
      assert.strictEqual(database.prepare("SELECT progress_id FROM bot_runs WHERE run_id = ?").get(RUN)?.["progress_id"], "700000000000000010");

      yield* store.recordPosted(RUN, 1, "700000000000000011", NOW, null);

      assert.strictEqual(yield* store.readSavedId(RUN, 1), "700000000000000011");
    }));

  suite.effect("refuses a delayed journal write of a worker whose lease was taken", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* DeliveryStore;
      database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, progress_id, created_at) VALUES (?, 'runner', 'c:1', 'running', 'worker-new', ?, '700000000000000020', ?)")
        .run(RUN, "2026-10-18T12:05:00.000Z", NOW);
      database.prepare("INSERT INTO bot_run_posts (run_id, slot, message_id, started_at) VALUES (?, 1, '700000000000000021', ?)").run(RUN, NOW);

      assert.strictEqual(yield* store.recordPosted(RUN, 0, "700000000000000030", NOW, "worker-old"), false);
      assert.strictEqual(yield* store.recordPosted(RUN, 1, "700000000000000031", NOW, "worker-old"), false);

      const journal = yield* Effect.exit(recordPosted({ run: RUN, slot: 0, channel: "c", reference: "r", owner: "worker-old" }, "700000000000000030"));
      assert.ok(expectD1Failure(journal, "bot-delivery.recordPosted").cause instanceof LeaseLost);
      assert.strictEqual(yield* store.readSavedId(RUN, 0), "700000000000000020");
      assert.strictEqual(yield* store.readSavedId(RUN, 1), "700000000000000021");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bot_run_posts WHERE run_id = ? AND slot = 0").get(RUN)?.["n"], 0);

      assert.strictEqual(yield* store.recordPosted(RUN, 0, "700000000000000032", NOW, "worker-new"), true);
      assert.strictEqual(yield* store.readSavedId(RUN, 0), "700000000000000032");
    }));

  suite.effect("rolls back slot 0 batch on failure and rejects when batch is absent", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* DeliveryStore;
      database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, created_at) VALUES (?, 'runner', 'c:1', 'running', ?)")
        .run(RUN, NOW);
      database.exec(`CREATE TRIGGER fail_progress_update BEFORE UPDATE OF progress_id ON bot_runs
        BEGIN SELECT RAISE(ABORT, 'Synthetic delivery batch abort'); END`);

      const batchExit = yield* Effect.exit(store.recordPosted(RUN, 0, "700000000000000099", NOW, null));

      expectD1Failure(batchExit, "delivery.recordPosted");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bot_run_posts WHERE run_id = ?").get(RUN)?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT progress_id FROM bot_runs WHERE run_id = ?").get(RUN)?.["progress_id"], null);

      const noBatch = { prepare: (query: string) => d1.prepare(query) };

      const missingExit = yield* Effect.exit(
        Effect.flatMap(DeliveryStore, target => target.recordPosted(RUN, 0, "700000000000000099", NOW, null)).pipe(
          Effect.provide(DeliveryStore.layer(noBatch)),
        ),
      );

      const failure = expectD1Failure(missingExit, "delivery.recordPosted");

      assert.ok(failure.cause instanceof Error);
      assert.strictEqual(failure.cause.message, "D1 batch is required for the delivery journal");
    }));
});

it.effect("maps synchronous prepare failures in DeliveryStore to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const exit = yield* Effect.exit(
      Effect.flatMap(DeliveryStore, store => store.recordPosted(RUN, 0, "700000000000000099", NOW, null)).pipe(
        Effect.provide(DeliveryStore.layer(failing)),
      ),
    );

    assert.strictEqual(expectD1Failure(exit, "delivery.recordPosted").cause, cause);
  }));
