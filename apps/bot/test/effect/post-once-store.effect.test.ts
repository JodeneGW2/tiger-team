import { TestDatabase, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { PostOnceStore, type PostOnceFence } from "../../src/stores/post-once-store.ts";

const NOW = "2026-10-18T12:00:00.000Z";

const CHANNEL = "100000000000000003";

const TestPostOnceStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => PostOnceStore.layer(counted)),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestPostOnceStoreLayer, { buildPerTest: true })("PostOnceStore", suite => {
  suite.effect("tracks attempts, origins, receipts, and clears", () =>
    Effect.gen(function* () {
      const store = yield* PostOnceStore;

      assert.strictEqual(yield* store.hasAttempt("k1"), false);
      assert.strictEqual(yield* store.hasAttempt("k1", CHANNEL), false);
      assert.strictEqual(yield* store.attemptOrigin("k1"), null);
      assert.strictEqual(yield* store.readAttempt("k1", CHANNEL), null);

      const begun = yield* store.beginAttempt("k1", CHANNEL, "100", NOW);

      assert.strictEqual(begun, true);
      assert.strictEqual(yield* store.beginAttempt("k1", CHANNEL, "100", NOW), false);
      assert.strictEqual(yield* store.hasAttempt("k1"), true);
      assert.strictEqual(yield* store.hasAttempt("k1", CHANNEL), true);
      assert.strictEqual(yield* store.attemptOrigin("k1"), "attempt");

      const updated = yield* store.updateAttempt("k1", CHANNEL, { scanAfter: "101", scanMatchId: null }, NOW, false);

      assert.strictEqual(updated, true);
      assert.deepStrictEqual(yield* store.readAttempt("k1", CHANNEL), { headBeforePost: "100", scanAfter: "101", scanMatchId: null });

      assert.strictEqual(yield* store.readReceipt("k1"), null);
      yield* store.recordReceipt("k1", `${CHANNEL}:200`, NOW);
      yield* store.recordReceipt("k1", `${CHANNEL}:201`, NOW);
      assert.strictEqual(yield* store.readReceipt("k1"), `${CHANNEL}:200`);

      yield* store.clearAttempt("k1", CHANNEL);
      assert.strictEqual(yield* store.hasAttempt("k1"), false);
    }));

  suite.effect("preserves legacy wildcard promotion and fence predicates", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* PostOnceStore;

      database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('k-legacy', '*', 'legacy', ?)").run(NOW);
      assert.strictEqual(yield* store.hasAttempt("k-legacy", CHANNEL), true);
      assert.strictEqual(yield* store.attemptOrigin("k-legacy"), "legacy");

      const promoted = yield* store.updateAttempt("k-legacy", CHANNEL, { scanAfter: "300", scanMatchId: "301" }, NOW, false);

      assert.strictEqual(promoted, true);
      assert.deepStrictEqual(yield* store.readAttempt("k-legacy", CHANNEL), {
        headBeforePost: null,
        scanAfter: "300",
        scanMatchId: "301",
        origin: "legacy",
      });

      const closedFence: PostOnceFence = { existsSql: "SELECT 1 WHERE 1 = 0", bindings: [], errorMessage: "closed" };
      const openFence: PostOnceFence = { existsSql: "SELECT 1 WHERE ? = 1", bindings: [1], errorMessage: "open" };

      assert.strictEqual(yield* store.beginAttempt("k-fenced", CHANNEL, null, NOW, closedFence), false);
      assert.strictEqual(yield* store.beginAttempt("k-fenced", CHANNEL, null, NOW, openFence), true);
      yield* store.clearAttempt("k-fenced", CHANNEL, closedFence);
      assert.strictEqual(yield* store.hasAttempt("k-fenced"), true);
      yield* store.clearAttempts("k-fenced", closedFence);
      assert.strictEqual(yield* store.hasAttempt("k-fenced"), true);
      yield* store.clearAttempts("k-fenced", openFence);
      assert.strictEqual(yield* store.hasAttempt("k-fenced"), false);

      assert.strictEqual(yield* store.updateAttempt("k-missing", CHANNEL, { scanAfter: "1", scanMatchId: null }, NOW, false), false);
      assert.strictEqual(yield* store.updateAttempt("k-missing-legacy", CHANNEL, { scanAfter: "1", scanMatchId: null }, NOW, true), true);
      yield* store.clearAttempts("k-missing-legacy");
      assert.strictEqual(yield* store.hasAttempt("k-missing-legacy"), false);
    }));
});

it.effect("maps synchronous prepare failures in PostOnceStore to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const exit = yield* Effect.exit(
      Effect.flatMap(PostOnceStore, store => store.beginAttempt("k1", CHANNEL, null, NOW)).pipe(
        Effect.provide(PostOnceStore.layer(failing)),
      ),
    );

    assert.strictEqual(expectD1Failure(exit, "post-once.beginAttempt").cause, cause);
  }));