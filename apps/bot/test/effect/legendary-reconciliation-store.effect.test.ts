import { expectFailure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { countD1, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { openFixture, UPLOAD } from "../core/addon-fixture.ts";
import type { D1Database } from "@tiger/core/d1-types";
import type { ChainSnapshot } from "../../src/domain/legendary-snapshot.ts";
import { closedSeasonPrecursors, legendaryCopyDecisions, legendaryIngestPlan, legendaryRaidSnapshot, replayLegendaryRaid } from "../../src/domain/legendary-reconciliation.ts";
import { raidSnapshot, takeRaidSnapshots } from "../../src/domain/raid-snapshot.ts";
import { run as runEffect } from "../run-effect.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { LegendaryReconciliationStore, LegendaryReconciliationStoreError } from "../../src/stores/legendary-reconciliation-store.ts";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly fixture: Awaited<ReturnType<typeof openFixture>>;
  readonly counted: CountingD1;
}>()("tiger/bot/test/LegendaryReconciliationTestDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.promise(async () => {
        const fixture = await openFixture();
        fixture.database.prepare(
          "INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at) VALUES (1, 1, 1, '[\"PRIEST\"]', '[\"healer\"]', '[]', 'gm', 'Launch', '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z')",
        ).run();
        fixture.database.prepare(
          "INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', '2026-09-05T00:00:00Z', '{\"F1\":\"ok\"}')",
        ).run();
        await runEffect(fixture.d1, takeRaidSnapshots("2026-09-18T16:40:00.000Z"));

        return TestDatabase.of({ fixture, counted: countD1(fixture.d1) });
      }),
      ({ fixture }) => Effect.sync(() => { fixture.database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

function stripPrecursorSeasons(snapshot: ChainSnapshot): ChainSnapshot {
  const { precursor_seasons: _omitted, ...rest } = snapshot;

  return rest;
}

layer(TestStoresLayer, { buildPerTest: true })("LegendaryReconciliationStore", suite => {
  suite.effect("runs all 6 reconciliation paths", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* TestDatabase;
      const snap = yield* Effect.promise(() => runEffect(fixture.d1, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:45:00.000Z")));
      const legendary = snap?.legendary;

      if (legendary === undefined) assert.fail("Expected a Legendary snapshot.");
      const unfrozen = stripPrecursorSeasons(legendary);

      yield* Effect.promise(async () => {
        assert.strictEqual((await runEffect(counted, legendaryRaidSnapshot(1)))?.snapshot.id, "snapshot-1");
        assert.strictEqual((await runEffect(counted, closedSeasonPrecursors(1, legendary))).size, 0);
        assert.strictEqual((await runEffect(counted, closedSeasonPrecursors(1, unfrozen))).size, 0);
        assert.strictEqual((await runEffect(counted, legendaryIngestPlan(1, legendary, UPLOAD))).revision, 0);
        await runEffect(counted, replayLegendaryRaid(1, UPLOAD));
        assert.strictEqual((await runEffect(counted, legendaryCopyDecisions(1))).size, 0);
      });
    }));

  suite.effect("rolls back replayLegendaryRaid when the final qm_chain_reports update aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* TestDatabase;
      fixture.database.prepare(
        "INSERT INTO qm_chain_reports (raid_id, state, history, gaps, updated_at) VALUES (1, 'incomplete', '[\"synthetic-old\"]', '[]', ?)",
      ).run("2026-09-18T16:50:00.000Z");
      fixture.database.exec(`CREATE TRIGGER fail_chain_report_update BEFORE UPDATE ON qm_chain_reports
        BEGIN SELECT RAISE(ABORT, 'Synthetic report abort'); END`);

      const exit = yield* Effect.exit(Effect.tryPromise({
        try: async () => {
          counted.reset();
          await runEffect(counted, replayLegendaryRaid(1, UPLOAD));
        },
        catch: cause => new D1Failed({ operation: "test", cause }),
      }));

      const error = expectFailure(exit).cause;

      if (!(error instanceof Error)) assert.fail("Expected Error instance.");
      assert.strictEqual(error.message.includes("Synthetic report abort"), true);
      assert.strictEqual(counted.counts().batches, 1);
      assert.strictEqual(fixture.database.prepare("SELECT COUNT(*) AS n FROM qm_chain_raid_revision WHERE raid_id = 1").get()?.["n"], 0);
      assert.strictEqual(fixture.database.prepare("SELECT COUNT(*) AS n FROM qm_chain_report_states WHERE raid_id = 1").get()?.["n"], 0);
      assert.strictEqual(fixture.database.prepare("SELECT history FROM qm_chain_reports WHERE raid_id = 1").get()?.["history"], "[\"synthetic-old\"]");
    }));

  suite.effect("retries chain_raid_changed and skips replay when D1 batch is absent", () =>
    Effect.gen(function* () {
      const { fixture } = yield* TestDatabase;
      const noBatch: D1Database = { prepare: query => fixture.d1.prepare(query) };
      yield* Effect.promise(() => runEffect(noBatch, replayLegendaryRaid(1, UPLOAD)));
      assert.strictEqual(fixture.database.prepare("SELECT COUNT(*) AS n FROM qm_chain_raid_revision WHERE raid_id = 1").get()?.["n"], 0);

      const storeExit = yield* Effect.exit(
        Effect.flatMap(LegendaryReconciliationStore, store => store.commitIngest({
          raidId: 1,
          revision: 0,
          now: UPLOAD,
          disputed: [],
          chains: [],
          incidents: [],
          copyKeys: [],
          holderKeys: [],
          transferIds: [],
          incidentKeys: [],
          noticeKeys: [],
          report: { kind: "incomplete", historyJson: "[]", gapsJson: "[]" },
        })).pipe(
          Effect.provide(LegendaryReconciliationStore.layer(noBatch)),
        ),
      );

      const storeFailure = expectFailure(storeExit);

      assert.strictEqual(storeFailure instanceof D1Failed, true);
      assert.strictEqual(storeFailure.cause instanceof LegendaryReconciliationStoreError, true);

      const originalBatch = fixture.d1.batch?.bind(fixture.d1);

      if (originalBatch === undefined) assert.fail("Expected batch on fixture D1.");
      let attempts = 0;

      const flaky: D1Database = {
        prepare: query => fixture.d1.prepare(query),
        batch: statements => {
          attempts += 1;

          if (attempts === 1) return Promise.reject(new Error("chain_raid_changed"));

          return originalBatch(statements);
        },
      };

      yield* Effect.promise(() => runEffect(flaky, replayLegendaryRaid(1, UPLOAD)));
      assert.strictEqual(attempts, 2);
      assert.strictEqual(fixture.database.prepare("SELECT revision FROM qm_chain_raid_revision WHERE raid_id = 1").get()?.["revision"], 1);
    }));
});
