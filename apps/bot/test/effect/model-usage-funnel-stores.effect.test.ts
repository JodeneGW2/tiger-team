import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FunnelStore } from "../../src/stores/funnel-store.ts";
import { ModelUsageStore } from "../../src/stores/model-usage-store.ts";

const NOW = "2026-12-13T16:00:00.000Z";

const NEXT = "2026-12-16T16:00:00.000Z";

layer(TestStoresLayer, { buildPerTest: true })("ModelUsageStore and FunnelStore", suite => {
  suite.effect("records AI reservations, primary calls, daily usage, and fallbacks", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* ModelUsageStore;

      const first = yield* store.reserveAiRequest({
        kind: "prep_draft",
        requestId: "r1",
        memberId: "m1",
        now: NOW,
        guildLimit: 2,
        memberLimit: 1,
      });

      assert.strictEqual(first, true);

      const replay = yield* store.reserveAiRequest({
        kind: "prep_draft",
        requestId: "r1",
        memberId: "m1",
        now: NOW,
        guildLimit: 2,
        memberLimit: 1,
      });

      assert.strictEqual(replay, true);

      const memberCapped = yield* store.reserveAiRequest({
        kind: "prep_draft",
        requestId: "r2",
        memberId: "m1",
        now: NOW,
        guildLimit: 2,
        memberLimit: 1,
      });

      assert.strictEqual(memberCapped, false);

      const primary = yield* store.reservePrimaryCall(1, "c1", 100_000);
      assert.strictEqual(primary, true);
      assert.strictEqual(yield* store.reservePrimaryCall(1, "c2", 120_000), false);
      assert.strictEqual(yield* store.reservePrimaryCall(1, "c3", 160_001), true);

      yield* store.recordUsage("2026-12-13", "test", 10, 5);
      yield* store.recordUsage("2026-12-13", "test", 4, 2);

      assert.deepStrictEqual({ ...database.prepare("SELECT input_tokens, output_tokens FROM ai_daily_usage WHERE day = '2026-12-13' AND feature = 'test'").get() }, { input_tokens: 14, output_tokens: 7 });

      yield* store.countFallback("2026-12-13T16", "rate limit");
      yield* store.countFallback("2026-12-13T16", "rate limit");
      assert.strictEqual(database.prepare("SELECT calls FROM ai_fallback_hours WHERE hour = '2026-12-13T16'").get()?.["calls"], 2);
    }));

  suite.effect("commits scheduled funnel reports in one batch and rolls back on last-statement trigger abort", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* FunnelStore;

      yield* store.seedState("funnel_report", JSON.stringify({ next_at: NOW }), "2026-12-10T16:00:00.000Z");
      assert.strictEqual(yield* store.readState("funnel_report"), JSON.stringify({ next_at: NOW }));

      database.exec("CREATE TRIGGER abort_funnel_settings_update BEFORE UPDATE ON settings WHEN NEW.key = 'funnel_report' BEGIN SELECT RAISE(ABORT, 'abort settings'); END");

      const aborted = yield* Effect.exit(store.commitScheduledReport({
        key: "funnel_report",
        stored: NOW,
        following: NEXT,
        jobId: "funnel-report:abort",
        payload: "{}",
        now: NOW,
      }));

      expectD1Failure(aborted, "funnel.commitScheduledReport");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT value FROM settings WHERE key = 'funnel_report'").get()?.["value"], JSON.stringify({ next_at: NOW }));
      database.exec("DROP TRIGGER abort_funnel_settings_update");

      const committed = yield* store.commitScheduledReport({
        key: "funnel_report",
        stored: NOW,
        following: NEXT,
        jobId: "funnel-report:ok",
        payload: "{}",
        now: NOW,
      });

      assert.strictEqual(committed, true);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 1);
      assert.strictEqual(database.prepare("SELECT value FROM settings WHERE key = 'funnel_report'").get()?.["value"], JSON.stringify({ next_at: NEXT }));

      const stale = yield* store.commitScheduledReport({
        key: "funnel_report",
        stored: NOW,
        following: NEXT,
        jobId: "funnel-report:stale",
        payload: "{}",
        now: NOW,
      });

      assert.strictEqual(stale, false);

      const noBatchLayer = FunnelStore.layer({ prepare: query => d1.prepare(query) });
      const noBatchAssert = yield* Effect.exit(Effect.flatMap(FunnelStore, s => s.assertBatch()).pipe(Effect.provide(noBatchLayer)));
      assert.match(String(expectD1Failure(noBatchAssert, "funnel.assertBatch").cause), /D1 batch is required for the funnel report/u);

      const noBatchCommit = yield* Effect.exit(Effect.flatMap(FunnelStore, s => s.commitScheduledReport({
        key: "funnel_report",
        stored: NOW,
        following: NEXT,
        jobId: "j",
        payload: "{}",
        now: NOW,
      })).pipe(Effect.provide(noBatchLayer)));

      assert.match(String(expectD1Failure(noBatchCommit, "funnel.commitScheduledReport").cause), /D1 batch is required for the funnel report/u);

      const fault = new SyntheticFault({ stage: "prepare" });
      const syncModel = yield* Effect.exit(Effect.flatMap(ModelUsageStore, s => s.countFallback("2026-12-13T16", "error")).pipe(Effect.provide(ModelUsageStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncModel, "model-usage.countFallback").cause, fault);

      const syncFunnel = yield* Effect.exit(Effect.flatMap(FunnelStore, s => s.readState("funnel_report")).pipe(Effect.provide(FunnelStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncFunnel, "funnel.readState").cause, fault);
    }));
});
