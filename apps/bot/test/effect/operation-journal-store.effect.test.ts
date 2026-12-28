import { SyntheticFault, expectFailure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { JournalFenced, OperationJournalStore } from "../../src/stores/operation-journal-store.ts";

const NOW = "2026-10-05T02:00:00.000Z";

const LATER = "2026-10-05T02:15:00.000Z";

const OFFICER = "400000000000000001";

const CHANNEL = "820000000000000000";

const REQUEST = "500000000000000001";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: D1Database;
  readonly counted: CountingD1;
}>()("tiger/bot/test/OperationJournalTestDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();
        database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'test', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, NOW.slice(0, 10));
        database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at) VALUES (?, ?, ?, '{}', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, LATER);
        database.prepare("UPDATE discord_admin_lock SET token = 'worker-a', lease_until = ? WHERE id = 1").run(Date.now() + 60_000);

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer, { buildPerTest: true })("OperationJournalStore", suite => {
  suite.effect("runs the journal lifecycle with exact statement and batch counts", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* OperationJournalStore;
      const key = { message: REQUEST, step: 0, action: 0 };
      const retryKey = { message: REQUEST, step: 0, action: 1 };

      const holds = yield* store.writerHolds({ token: "worker-a" });

      assert.strictEqual(holds, true);

      const missing = yield* store.readEntry(key);

      assert.strictEqual(missing, null);

      yield* store.prepareEntry(key, { snapshot: "{\"step\":1}", writer: { token: "worker-a" }, now: NOW });

      yield* store.beginSending(key, { writer: { token: "worker-a" }, now: NOW });

      database.prepare("UPDATE discord_admin_lock SET token = 'worker-b' WHERE id = 1").run();

      yield* store.takeEntry(key, {
        from: { state: "sending", fence: "worker-a" },
        to: "sending",
        writer: { token: "worker-b" },
        now: LATER,
      });

      yield* store.completeEntry(key, { snapshot: "{\"done\":true}", fence: "worker-b", now: LATER });

      assert.deepStrictEqual(yield* store.readEntry(key), { snapshot: "{\"done\":true}", state: "applied", fence: "worker-b" });

      yield* store.prepareEntry(retryKey, { snapshot: "{}", writer: { token: "worker-b" }, now: LATER });
      yield* store.beginSending(retryKey, { writer: { token: "worker-b" }, now: LATER });

      yield* store.reopenEntry(retryKey, { fence: "worker-b", now: LATER });

      assert.strictEqual((yield* store.readEntry(retryKey))?.state, "prepared");

      yield* store.beginSending(retryKey, { writer: { token: "worker-b" }, now: LATER });
      yield* store.closeEntry(retryKey, { state: "failed", fence: "worker-b", now: LATER });

      assert.strictEqual((yield* store.readEntry(retryKey))?.state, "failed");
    }));

  suite.effect("rejects stale lock tokens and stale fences with JournalFenced", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* OperationJournalStore;
      const key = { message: REQUEST, step: 0, action: 0 };

      assert.strictEqual(yield* store.writerHolds({ token: "stale" }), false);

      const prepareExit = yield* Effect.exit(store.prepareEntry(key, { snapshot: "{}", writer: { token: "stale" }, now: NOW }));
      const prepareErr = expectFailure(prepareExit);

      assert.ok(prepareErr instanceof JournalFenced);
      assert.strictEqual(prepareErr.operation, "operation-journal.prepareEntry");

      yield* store.prepareEntry(key, { snapshot: "{\"owner\":\"a\"}", writer: { token: "worker-a" }, now: NOW });
      database.prepare("UPDATE discord_admin_lock SET token = 'worker-b' WHERE id = 1").run();

      const beginExit = yield* Effect.exit(store.beginSending(key, { writer: { token: "worker-a" }, now: NOW }));

      assert.ok(expectFailure(beginExit) instanceof JournalFenced);

      const takeExit = yield* Effect.exit(store.takeEntry(key, {
        from: { state: "prepared", fence: "worker-a" },
        to: "sending",
        writer: { token: "worker-a" },
        now: NOW,
      }));

      assert.ok(expectFailure(takeExit) instanceof JournalFenced);

      yield* store.takeEntry(key, {
        from: { state: "prepared", fence: "worker-a" },
        to: "sending",
        writer: { token: "worker-b" },
        now: NOW,
      });

      const completeExit = yield* Effect.exit(store.completeEntry(key, { snapshot: "{\"stale\":true}", fence: "worker-a", now: NOW }));

      assert.ok(expectFailure(completeExit) instanceof JournalFenced);
      assert.deepStrictEqual(yield* store.readEntry(key), { snapshot: "{\"owner\":\"a\"}", state: "sending", fence: "worker-b" });
    }));

  suite.effect("rolls back the completeEntry batch on D1 failure and rejects missing batch support", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;
      const store = yield* OperationJournalStore;
      const key = { message: REQUEST, step: 0, action: 0 };

      yield* store.prepareEntry(key, { snapshot: "{\"before\":true}", writer: { token: "worker-a" }, now: NOW });
      yield* store.beginSending(key, { writer: { token: "worker-a" }, now: NOW });

      database.exec(`CREATE TRIGGER fail_journal_companion BEFORE INSERT ON audit_outbox
        BEGIN SELECT RAISE(ABORT, 'Synthetic journal batch abort'); END`);

      const companion = counted.prepare(`INSERT INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at)
        VALUES ('bad', ?, 0, 'change', 'applied', 'op', 'line', ?)`).bind(REQUEST, NOW);

      const batchExit = yield* Effect.exit(store.completeEntry(key, {
        snapshot: "{\"after\":true}",
        fence: "worker-a",
        now: LATER,
        with: [companion],
      }));

      const batchErr = expectFailure(batchExit);

      assert.ok(batchErr instanceof D1Failed);
      assert.strictEqual(batchErr.operation, "operation-journal.completeEntry");
      assert.deepStrictEqual(yield* store.readEntry(key), { snapshot: "{\"before\":true}", state: "sending", fence: "worker-a" });
      assert.strictEqual(database.prepare("SELECT done FROM discord_admin_effects WHERE message_id = ?").get(REQUEST)?.["done"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM audit_outbox").get()?.["n"], 0);

      const noBatchDb: D1Database = { prepare: query => d1.prepare(query) };

      const noBatchExit = yield* Effect.exit(
        Effect.flatMap(OperationJournalStore, target => target.completeEntry(key, { snapshot: "{}", fence: "worker-a", now: LATER })).pipe(
          Effect.provide(OperationJournalStore.layer(noBatchDb)),
        ),
      );

      const noBatchErr = expectFailure(noBatchExit);

      assert.ok(noBatchErr instanceof D1Failed);
      assert.strictEqual(noBatchErr.operation, "operation-journal.completeEntry");
      assert.ok(noBatchErr.cause instanceof Error);
      assert.strictEqual(noBatchErr.cause.message, "D1 batch is required for the operation journal");
    }));

  suite.effect("maps sync prepare and async query failures to D1Failed", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const syncCause = new SyntheticFault({ stage: "prepare" });
      const syncDb: D1Database = { prepare() { throw syncCause; } };

      const syncExit = yield* Effect.exit(
        Effect.flatMap(OperationJournalStore, target => target.writerHolds({ token: "worker-a" })).pipe(
          Effect.provide(OperationJournalStore.layer(syncDb)),
        ),
      );

      const syncErr = expectFailure(syncExit);

      assert.ok(syncErr instanceof D1Failed);
      assert.strictEqual(syncErr.operation, "operation-journal.writerHolds");
      assert.strictEqual(syncErr.cause, syncCause);

      const asyncCause = new SyntheticFault({ stage: "first" });

      const asyncDb: D1Database = {
        prepare(query) {
          let inner = d1.prepare(query);

          return {
            bind(...values) {
              inner = inner.bind(...values);

              return this;
            },
            run: () => inner.run(),
            first: () => Promise.reject(asyncCause),
            all: <T extends object>() => inner.all<T>(),
          };
        },
      };

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(OperationJournalStore, target => target.readEntry({ message: REQUEST, step: 0, action: 0 })).pipe(
          Effect.provide(OperationJournalStore.layer(asyncDb)),
        ),
      );

      const asyncErr = expectFailure(asyncExit);

      assert.ok(asyncErr instanceof D1Failed);
      assert.strictEqual(asyncErr.operation, "operation-journal.readEntry");
      assert.strictEqual(asyncErr.cause, asyncCause);
    }));
});
