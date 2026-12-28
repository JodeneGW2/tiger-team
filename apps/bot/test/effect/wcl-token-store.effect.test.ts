import assert from "node:assert/strict";
import { layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { WclTokenStore } from "../../src/stores/wcl-token-store.ts";

class TestDb extends Context.Service<TestDb, ReturnType<typeof openMigratedDatabase>>()("test/WclTokenStoreDb") {}

const TestLayer = Layer.provideMerge(
  Layer.unwrap(Effect.map(TestDb, ({ d1 }) => WclTokenStore.layer(d1))),
  Layer.effect(
    TestDb,
    Effect.acquireRelease(
      Effect.sync(() => openMigratedDatabase()),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  ),
);

layer(TestLayer, { buildPerTest: true })("WclTokenStore", suite => {
  suite.effect("reads unexpired tokens, rejects expired rows, keeps newer expiry, and clears matching tokens only", () =>
    Effect.gen(function* () {
      const store = yield* WclTokenStore;
      const { database } = yield* TestDb;

      assert.equal(yield* store.readValid(1_000), null);

      yield* store.save("synthetic-token-1", 5_000);
      assert.deepEqual(yield* store.readValid(4_999), { token: "synthetic-token-1", expiresAt: 5_000 });
      assert.equal(yield* store.readValid(5_000), null);

      yield* store.save("synthetic-token-older", 4_000);
      assert.deepEqual(yield* store.readValid(1_000), { token: "synthetic-token-1", expiresAt: 5_000 });

      yield* store.save("synthetic-token-2", 9_000);
      assert.deepEqual(yield* store.readValid(1_000), { token: "synthetic-token-2", expiresAt: 9_000 });

      yield* store.clearIfMatches("synthetic-token-1");
      assert.deepEqual(yield* store.readValid(1_000), { token: "synthetic-token-2", expiresAt: 9_000 });

      yield* store.clearIfMatches("synthetic-token-2");
      assert.equal(yield* store.readValid(1_000), null);

      assert.throws(() => {
        database.prepare("INSERT INTO wcl_token (id, token, expires_at) VALUES (2, 'synthetic-token-bad', 10000)").run();
      }, /CHECK constraint failed/u);
    }));
});
