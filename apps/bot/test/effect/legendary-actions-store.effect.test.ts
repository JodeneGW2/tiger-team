import { expectFailure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { countD1, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { openFixture, SETTLE, UPLOAD } from "../core/addon-fixture.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { readLegendaryBoard, readLegendaryState, runLegendaryMemberAction, runLegendaryOfficerAction } from "../../src/domain/legendary-actions.ts";
import { replayLegendaryRaid } from "../../src/domain/legendary-reconciliation.ts";
import { run as runEffect } from "../run-effect.ts";
import { takeRaidSnapshots } from "../../src/domain/raid-snapshot.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { LegendaryActionsStore, LegendaryActionsStoreError } from "../../src/stores/legendary-actions-store.ts";

const NOW = "2026-09-10T12:00:00.000Z";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly fixture: Awaited<ReturnType<typeof openFixture>>;
  readonly counted: CountingD1;
}>()("tiger/bot/test/LegendaryActionsTestDatabase") {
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
        await runEffect(fixture.d1, replayLegendaryRaid(1, UPLOAD));

        return TestDatabase.of({ fixture, counted: countD1(fixture.d1) });
      }),
      ({ fixture }) => Effect.sync(() => { fixture.database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer, { buildPerTest: true })("LegendaryActionsStore", suite => {
  suite.effect("runs all 10 Legendary action paths", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* TestDatabase;

      yield* Effect.promise(async () => {
        assert.strictEqual((await runEffect(counted, readLegendaryBoard("taldramir", 1, SETTLE, new Set(["m1"]))))?.status, "active");
        assert.strictEqual((await runEffect(counted, readLegendaryBoard("taldramir", 1, SETTLE)))?.status, "active");
        assert.strictEqual((await runEffect(counted, readLegendaryState("m1", "taldramir", undefined, 0, SETTLE)))?.chain.id, 1);
        assert.match((await runEffect(counted, runLegendaryMemberAction({ memberId: "m1", now: SETTLE, key: "k-st" }, "taldramir", { action: "status" }))).text, /Season position #3/u);
        assert.match((await runEffect(counted, runLegendaryMemberAction({ memberId: "m1", now: SETTLE, key: "k-join" }, "taldramir", { action: "join" }))).text, /You're in/u);
        assert.match((await runEffect(counted, runLegendaryMemberAction({ memberId: "m1", now: SETTLE, key: "k-dec" }, "taldramir", { action: "declare" }))).text, /recorded that you have the Bough/u);
        const invite = await runEffect(counted, runLegendaryOfficerAction("chan-1", { memberId: "gm", now: SETTLE, key: "k-inv" }, "taldramir", { action: "invite", memberId: "m2", reason: "Good" }));
        assert.ok("dm" in invite && invite.dm?.memberId === "m2");
      });

      fixture.database.prepare(
        "INSERT INTO qm_chain_events (id, chain_id, member_id, kind, source, raid_id, copy_key, by, at) VALUES (100, 1, 'm2', 'holder', 'officer', NULL, 'c-a', 'gm', ?), (101, 1, 'm2', 'holder', 'officer', NULL, 'c-b', 'gm', ?)",
      ).run(NOW, NOW);
      fixture.database.prepare(
        "INSERT INTO qm_chain_events (id, chain_id, member_id, kind, source, voids_id, by, at) VALUES (102, 1, 'm2', 'confirm_void', 'member', 101, 'm2', ?)",
      ).run(NOW);

      yield* Effect.promise(async () => {
        assert.match((await runEffect(counted, runLegendaryOfficerAction("chan-1", { memberId: "gm", now: SETTLE, key: "k-void" }, "taldramir", { action: "holder_void", record: 101, reason: "Dup" }))).text, /corrected holder record #101/u);
        assert.match((await runEffect(counted, runLegendaryOfficerAction("chan-1", { memberId: "gm", now: SETTLE, key: "k-chk" }, "taldramir", { action: "check" }))).text, /0 verified receipts/u);
        assert.match((await runEffect(counted, runLegendaryOfficerAction("chan-1", { memberId: "gm", now: SETTLE, key: "k-act" }, "taldramir", { action: "activate", checks: { F1: "ok", F2: "ok", F3: "ok", F4: "ok" } }))).text, /already saved/u);
      });
    }));

  suite.effect("rolls back holder_void when the final duplicate_holder incident update aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* TestDatabase;
      fixture.database.prepare(
        "INSERT INTO qm_chain_events (id, chain_id, member_id, kind, source, raid_id, copy_key, by, at) VALUES (100, 1, 'm2', 'holder', 'officer', NULL, 'c-a', 'gm', ?), (101, 1, 'm2', 'holder', 'officer', NULL, 'c-b', 'gm', ?)",
      ).run(NOW, NOW);
      fixture.database.prepare(
        "INSERT INTO qm_chain_events (id, chain_id, member_id, kind, source, voids_id, by, at) VALUES (102, 1, 'm2', 'confirm_void', 'member', 101, 'm2', ?)",
      ).run(NOW);
      fixture.database.prepare(
        "INSERT INTO qm_chain_incidents (incident_key, raid_id, copy_key, kind, evidence, projected) VALUES ('[\"duplicate_holder\",1,\"m2\",\"c-a\",\"c-b\"]', 1, 'c-b', 'duplicate_holder', 'm2', 1)",
      ).run();
      fixture.database.exec(`CREATE TRIGGER fail_dup_incident_update BEFORE UPDATE ON qm_chain_incidents
        BEGIN SELECT RAISE(ABORT, 'Synthetic duplicate abort'); END`);

      const exit = yield* Effect.exit(Effect.tryPromise({
        try: async () => {
          counted.reset();
          await runEffect(counted, runLegendaryOfficerAction("chan-1", { memberId: "gm", now: SETTLE, key: "k-void-rb" }, "taldramir", { action: "holder_void", record: 101, reason: "Dup" }));
        },
        catch: cause => new D1Failed({ operation: "test", cause }),
      }));

      const error = expectFailure(exit).cause;

      if (!(error instanceof Error)) assert.fail("Expected Error instance.");
      assert.strictEqual(error.message.includes("Synthetic duplicate abort"), true);
      assert.strictEqual(counted.counts().batches, 1);
      assert.strictEqual(fixture.database.prepare("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'").get()?.["n"], 0);
      assert.strictEqual(fixture.database.prepare("SELECT superseded_at FROM qm_chain_incidents WHERE kind = 'duplicate_holder'").get()?.["superseded_at"], null);
    }));

  suite.effect("writes nothing for a replay-only condition without a saved event", () =>
    Effect.gen(function* () {
      const { fixture } = yield* TestDatabase;
      const store = yield* LegendaryActionsStore;
      const count = () => fixture.database.prepare("SELECT COUNT(*) AS n FROM qm_chain_events").get()?.["n"];
      const before = count();

      const saved = yield* store.saveEvent({ memberId: "gm", now: SETTLE, key: "k-replay-only" }, 1, "m1", "writer_lost", "officer", { condition: { kind: "replay_only" } });

      assert.strictEqual(saved, null);
      assert.strictEqual(count(), before);
    }));

  suite.effect("preserves LegendaryActionsStoreError in Effect and plain Error at Promise boundary", () =>
    Effect.gen(function* () {
      const { fixture } = yield* TestDatabase;
      const noBatch: D1Database = { prepare: query => fixture.d1.prepare(query) };

      const storeExit = yield* Effect.exit(
        Effect.flatMap(LegendaryActionsStore, store =>
          store.saveEvent({ memberId: "m1", now: SETTLE, key: "k-nb-store" }, 1, "m1", "holder", "member", { evidence: "declared" }),
        ).pipe(Effect.provide(LegendaryActionsStore.layer(noBatch))),
      );

      const storeFailure = expectFailure(storeExit);

      assert.strictEqual(storeFailure instanceof D1Failed, true);
      assert.strictEqual(storeFailure.cause instanceof LegendaryActionsStoreError, true);

      const boundaryExit = yield* Effect.exit(Effect.tryPromise({
        try: () => runEffect(noBatch, runLegendaryMemberAction({ memberId: "m1", now: SETTLE, key: "k-nb-pub" }, "taldramir", { action: "declare" })),
        catch: cause => new D1Failed({ operation: "test", cause }),
      }));

      const boundaryError = expectFailure(boundaryExit).cause;

      if (!(boundaryError instanceof Error)) assert.fail("Expected Error instance.");
      assert.strictEqual(Object.getPrototypeOf(boundaryError), Error.prototype);
      assert.strictEqual(boundaryError.message, "D1 batch is required for Legendary writes.");

      const failedBatch: D1Database = {
        prepare: query => fixture.d1.prepare(query),
        batch: async statements => statements.map(() => ({ success: false, results: [], meta: { changes: 0, last_row_id: 0 } })),
      };

      const failedBatchExit = yield* Effect.exit(Effect.tryPromise({
        try: () => runEffect(failedBatch, runLegendaryMemberAction({ memberId: "m1", now: SETTLE, key: "k-fb-pub" }, "taldramir", { action: "declare" })),
        catch: cause => new D1Failed({ operation: "test", cause }),
      }));

      const failedBatchError = expectFailure(failedBatchExit).cause;

      if (!(failedBatchError instanceof Error)) assert.fail("Expected Error instance.");
      assert.strictEqual(Object.getPrototypeOf(failedBatchError), Error.prototype);
      assert.strictEqual(failedBatchError.message, "Legendary duplicate-holder batch failed.");
    }));
});
