import { TestDatabase, TestStoresLayer, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { AddonDiagnosticsBatchRequired, AddonDiagnosticsStore } from "../../src/stores/addon-diagnostics-store.ts";
import { AddonReportStore } from "../../src/stores/addon-report-store.ts";

const NOW = "2026-12-13T16:00:00.000Z";

const DETAIL_JSON = JSON.stringify({ schema: 2, category: "nil_index", site: "loot_target_guid", hits: 1, sessions: 1 });

layer(TestStoresLayer, { buildPerTest: true })("U46 stores", suite => {
  suite.effect("rolls back record and finishReportsBatch batches on last-statement trigger abort", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const diagnostics = yield* AddonDiagnosticsStore;

      database.exec("CREATE TRIGGER abort_sample_insert BEFORE INSERT ON addon_diagnostic_samples BEGIN SELECT RAISE(ABORT, 'abort sample'); END");

      const recordAttempt = yield* Effect.exit(diagnostics.record([
        { kind: "plain", version: "0.14.10", code: "addon_action_failed", context: "action" },
        {
          kind: "sample",
          version: "0.14.10",
          category: "nil_index",
          operation: "loot_target_guid",
          sampleKey: "shape:0000000000000001",
          milestone: 1,
          context: "action",
          detailJson: DETAIL_JSON,
          uploaderKind: "member",
          uploaderVersion: "1.0.0",
          milestoneKey: "hits:1",
        },
      ], NOW));

      expectD1Failure(recordAttempt, "addon-diagnostics.record");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM addon_diagnostics").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM addon_diagnostic_samples").get()?.["n"], 0);
      database.exec("DROP TRIGGER abort_sample_insert");

      const insert = database.prepare("INSERT INTO addon_diagnostics (version, code, context, first_seen, last_seen, state) VALUES ('0.14.10', 'addon_action_failed', ?, ?, ?, 'pending')");
      insert.run("action", NOW, NOW);
      insert.run("slash", NOW, NOW);
      database.exec("CREATE TRIGGER abort_slash_update BEFORE UPDATE ON addon_diagnostics WHEN OLD.context = 'slash' BEGIN SELECT RAISE(ABORT, 'abort slash'); END");

      const finishAttempt = yield* Effect.exit(diagnostics.finishReportsBatch([
        { version: "0.14.10", code: "addon_action_failed", context: "action" },
        { version: "0.14.10", code: "addon_action_failed", context: "slash" },
      ], "sent"));

      expectD1Failure(finishAttempt, "addon-diagnostics.finishReportsBatch");
      assert.strictEqual(database.prepare("SELECT state FROM addon_diagnostics WHERE context = 'action'").get()?.["state"], "pending");
      assert.strictEqual(database.prepare("SELECT state FROM addon_diagnostics WHERE context = 'slash'").get()?.["state"], "pending");
      database.exec("DROP TRIGGER abort_slash_update");
    }));

  suite.effect("reports AddonDiagnosticsBatchRequired and maps synchronous D1 prepare failures", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const noBatchLayer = AddonDiagnosticsStore.layer({ prepare: query => d1.prepare(query) });

      const recordExit = yield* Effect.exit(Effect.flatMap(AddonDiagnosticsStore, store => store.record([
        { kind: "plain", version: "0.14.10", code: "addon_action_failed", context: "action" },
      ], NOW)).pipe(Effect.provide(noBatchLayer)));

      const recordFailure = expectD1Failure(recordExit, "addon-diagnostics.record");
      assert.ok(recordFailure.cause instanceof AddonDiagnosticsBatchRequired);
      assert.strictEqual(recordFailure.cause.message, "D1 batch is required for the addon diagnostics");

      const emptyExit = yield* Effect.exit(Effect.flatMap(AddonDiagnosticsStore, store => store.listPendingReportsForForward(8)).pipe(Effect.provide(noBatchLayer)));
      assert.strictEqual(Exit.isSuccess(emptyExit), true);

      database.prepare("INSERT INTO addon_diagnostics (version, code, context, first_seen, last_seen, state) VALUES ('0.14.10', 'addon_action_failed', 'action', ?, ?, 'pending')").run(NOW, NOW);

      const forwardExit = yield* Effect.exit(Effect.flatMap(AddonDiagnosticsStore, store => store.listPendingReportsForForward(8)).pipe(Effect.provide(noBatchLayer)));
      const forwardFailure = expectD1Failure(forwardExit, "addon-diagnostics.listPendingReportsForForward");
      assert.ok(forwardFailure.cause instanceof AddonDiagnosticsBatchRequired);
      assert.strictEqual(forwardFailure.cause.message, "D1 batch is required for addon diagnostics");

      const finishExit = yield* Effect.exit(Effect.flatMap(AddonDiagnosticsStore, store => store.finishReportsBatch([
        { version: "0.14.10", code: "addon_action_failed", context: "action" },
      ], "sent")).pipe(Effect.provide(noBatchLayer)));

      const finishFailure = expectD1Failure(finishExit, "addon-diagnostics.finishReportsBatch");
      assert.ok(finishFailure.cause instanceof AddonDiagnosticsBatchRequired);
      assert.strictEqual(finishFailure.cause.message, "D1 batch is required for addon diagnostics");

      const fault = new SyntheticFault({ stage: "prepare" });
      const broken: D1Database = { prepare() { throw fault; } };

      const diagExit = yield* Effect.exit(Effect.flatMap(AddonDiagnosticsStore, store => store.listPendingSamples(8)).pipe(Effect.provide(AddonDiagnosticsStore.layer(broken))));
      assert.strictEqual(expectD1Failure(diagExit, "addon-diagnostics.listPendingSamples").cause, fault);

      const reportExit = yield* Effect.exit(Effect.flatMap(AddonReportStore, store => store.isActiveMember("400000000000000001")).pipe(Effect.provide(AddonReportStore.layer(broken))));
      assert.strictEqual(expectD1Failure(reportExit, "addon-report.isActiveMember").cause, fault);
    }));
});
