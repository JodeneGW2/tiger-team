import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { BotLogStore } from "../../src/stores/bot-log-store.ts";

const NOW = "2026-12-13T15:30:00.000Z";

layer(TestStoresLayer, { buildPerTest: true })("BotLogStore", suite => {
  suite.effect("inserts events, reads member display names, drains fallbacks and away intents, and batches post jobs", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* BotLogStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m1', 'Alpha', 'raider', ?)").run(NOW);
      database.prepare("INSERT INTO ai_fallback_hours (hour, reason, calls) VALUES ('2026-12-13T14', 'timeout', 2)").run();
      database.prepare("INSERT INTO away_log_intents (action_id, member_id, from_date, to_date, reason_class, created_at) VALUES ('a1', 'm1', '2026-12-14', '2026-12-15', 'work', ?)").run(NOW);

      yield* store.insertEvent("ev:1", "Hello", NOW);

      const name = yield* store.readMemberDisplayName("m1");
      assert.strictEqual(name, "Alpha");

      const missingName = yield* store.readMemberDisplayName("missing");
      assert.strictEqual(missingName, null);

      const fallbacks = yield* store.listFallbackHours("2026-12-13T15");
      assert.strictEqual(fallbacks.length, 1);

      yield* store.commitFallbackHour("2026-12-13T14", "ai-fallback:2026-12-13T14", "AI fallback: 2 calls (timeout)", NOW);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM ai_fallback_hours").get()?.["n"], 0);

      const pendingAway = yield* store.listPendingAwayLogs(50);
      assert.strictEqual(pendingAway.length, 1);

      yield* store.commitAwayLog("a1", "away:a1", "Alpha away Dec 14–15 (work)", NOW);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM away_log_intents").get()?.["n"], 0);

      yield* store.pruneDelivered("2026-12-06T15:30:00.000Z");

      yield* store.assignBatch("bot-log:1", NOW);

      const open = yield* store.listOpenBatchedEvents();
      assert.strictEqual(open.length, 3);

      yield* store.enqueueBatchJobs([{ id: "bot-log:1", payload: "{}" }], NOW);

      const afterEnqueue = yield* store.listOpenBatchedEvents();
      assert.deepStrictEqual(afterEnqueue, []);
    }));

  suite.effect("rolls back each batch on synthetic trigger abort and maps D1 failures", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* BotLogStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m1', 'Alpha', 'raider', ?)").run(NOW);
      database.prepare("INSERT INTO ai_fallback_hours (hour, reason, calls) VALUES ('2026-12-13T14', 'timeout', 2)").run();
      database.exec("CREATE TRIGGER abort_fallback_delete BEFORE DELETE ON ai_fallback_hours BEGIN SELECT RAISE(ABORT, 'abort fallback'); END");

      const fallbackExit = yield* Effect.exit(store.commitFallbackHour("2026-12-13T14", "ai-fallback:2026-12-13T14", "line", NOW));
      expectD1Failure(fallbackExit, "bot-log.commitFallbackHour");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM ai_fallback_hours").get()?.["n"], 1);
      database.exec("DROP TRIGGER abort_fallback_delete");

      database.prepare("INSERT INTO away_log_intents (action_id, member_id, from_date, to_date, reason_class, created_at) VALUES ('a1', 'm1', '2026-12-14', '2026-12-15', 'work', ?)").run(NOW);
      database.exec("CREATE TRIGGER abort_away_delete BEFORE DELETE ON away_log_intents BEGIN SELECT RAISE(ABORT, 'abort away'); END");

      const awayExit = yield* Effect.exit(store.commitAwayLog("a1", "away:a1", "line", NOW));
      expectD1Failure(awayExit, "bot-log.commitAwayLog");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM away_log_intents").get()?.["n"], 1);
      database.exec("DROP TRIGGER abort_away_delete");

      database.exec("CREATE TRIGGER abort_second_job BEFORE INSERT ON jobs WHEN NEW.id = 'bot-log:1:2' BEGIN SELECT RAISE(ABORT, 'abort job'); END");

      const jobExit = yield* Effect.exit(store.enqueueBatchJobs([
        { id: "bot-log:1", payload: "{}" },
        { id: "bot-log:1:2", payload: "{}" },
      ], NOW));

      expectD1Failure(jobExit, "bot-log.enqueueBatchJobs");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 0);

      const noBatchLayer = BotLogStore.layer({ prepare: query => d1.prepare(query) });
      const noBatchFallback = yield* Effect.exit(Effect.flatMap(BotLogStore, s => s.commitFallbackHour("h", "k", "l", NOW)).pipe(Effect.provide(noBatchLayer)));
      assert.match(String(expectD1Failure(noBatchFallback, "bot-log.commitFallbackHour").cause), /D1 batch is required for fallback logs/u);

      const noBatchAway = yield* Effect.exit(Effect.flatMap(BotLogStore, s => s.commitAwayLog("a", "k", "l", NOW)).pipe(Effect.provide(noBatchLayer)));
      assert.match(String(expectD1Failure(noBatchAway, "bot-log.commitAwayLog").cause), /D1 batch is required for away log recovery/u);

      const noBatchJobs = yield* Effect.exit(Effect.flatMap(BotLogStore, s => s.enqueueBatchJobs([{ id: "b", payload: "{}" }], NOW)).pipe(Effect.provide(noBatchLayer)));
      assert.match(String(expectD1Failure(noBatchJobs, "bot-log.enqueueBatchJobs").cause), /D1 batch is required for the bot log/u);

      const fault = new SyntheticFault({ stage: "prepare" });
      const syncExit = yield* Effect.exit(Effect.flatMap(BotLogStore, s => s.readMemberDisplayName("m1")).pipe(Effect.provide(BotLogStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncExit, "bot-log.readMemberDisplayName").cause, fault);
    }));
});
