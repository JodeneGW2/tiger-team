import { expectD1Failure, expectFailure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { countD1, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { INSTALL_ONE, openFixture } from "../core/addon-fixture.ts";
import { legendaryUploadCharacters, readLegendaryEvidence } from "../../src/domain/legendary-evidence.ts";
import { raidCrewOf, raidSnapshot, takeRaidSnapshots } from "../../src/domain/raid-snapshot.ts";
import { run as runEffect } from "../run-effect.ts";
import { type ChainSnapshot, freezeLegendaryChains } from "../../src/domain/legendary-snapshot.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { LegendaryEvidenceStore, LegendaryEvidenceStoreError } from "../../src/stores/legendary-evidence-store.ts";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly fixture: Awaited<ReturnType<typeof openFixture>>;
  readonly counted: CountingD1;
}>()("tiger/bot/test/SnapshotEvidenceTestDatabase") {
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

        return TestDatabase.of({ fixture, counted: countD1(fixture.d1) });
      }),
      ({ fixture }) => Effect.sync(() => { fixture.database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer, { buildPerTest: true })("RaidSnapshotStore, LegendarySnapshotStore, and LegendaryEvidenceStore", suite => {
  suite.effect("runs all 9 snapshot and evidence paths", () =>
    Effect.gen(function* () {
      const { counted } = yield* TestDatabase;

      yield* Effect.promise(async () => {
        assert.strictEqual(await runEffect(counted, raidCrewOf(1, "Onyx MC")), "onyx");
        assert.strictEqual(await runEffect(counted, raidCrewOf(1, "MC")), null);
        assert.strictEqual(await runEffect(counted, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T15:00:00Z")), null);
        assert.strictEqual(await runEffect(counted, takeRaidSnapshots("2026-09-18T16:40:00.000Z")), 1);
      });

      const cached = yield* Effect.promise(() => runEffect(counted, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:45:00.000Z")));

      const legendary: ChainSnapshot | undefined = cached?.legendary;

      if (legendary === undefined) assert.fail("Expected a Legendary snapshot inside the cached raid snapshot.");

      yield* Effect.promise(async () => {
        assert.strictEqual((await runEffect(counted, freezeLegendaryChains(1, "2026-09-18T16:30:00.000Z", "2026-09-18T16:40:00.000Z", new Map())))?.snapshot.id, "snapshot-1");
        assert.strictEqual((await runEffect(counted, legendaryUploadCharacters())).resolve("Alder Stone")?.memberId, "m1");
        assert.deepStrictEqual((await runEffect(counted, readLegendaryEvidence(1, legendary))).events, []);
        assert.deepStrictEqual((await runEffect(counted, readLegendaryEvidence(1, legendary, { installId: INSTALL_ONE, memberId: "officer", linkedOfficer: true, events: [] }))).events, []);
      });
    }));

  suite.effect("fails with LegendaryEvidenceStoreError in Effect and plain Error at Promise boundary when raid is missing", () =>
    Effect.gen(function* () {
      const { fixture } = yield* TestDatabase;
      const store = yield* LegendaryEvidenceStore;

      const missing = expectFailure(yield* Effect.exit(store.readEvidence(999_999)));

      assert.strictEqual(missing instanceof D1Failed, true);
      assert.strictEqual(missing.cause instanceof LegendaryEvidenceStoreError, true);

      const snapshot = yield* Effect.promise(() => runEffect(fixture.d1, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:40:00.000Z")));
      const legendary = snapshot?.legendary;

      if (legendary === undefined) assert.fail("Expected a Legendary snapshot.");

      const exit = yield* Effect.exit(Effect.tryPromise({
        try: () => runEffect(fixture.d1, readLegendaryEvidence(999_999, legendary)),
        catch: cause => new D1Failed({ operation: "test", cause }),
      }));

      const error = expectFailure(exit).cause;

      if (!(error instanceof Error)) assert.fail("Expected Error instance.");
      assert.strictEqual(Object.getPrototypeOf(error), Error.prototype);
      assert.strictEqual(error.message, "The Legendary snapshot has no raid.");
    }));

  suite.effect("decodes conflict rows without valid, upload characters, and absent active installation", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* TestDatabase;
      const store = yield* LegendaryEvidenceStore;

      const characters = yield* store.readUploadCharacters();

      assert.ok(characters.length > 0);
      assert.strictEqual(characters[0]?.member_id, "m1");
      assert.strictEqual(characters[0]?.first_name, "Alder");
      assert.strictEqual(characters[0]?.is_main, 1);

      fixture.database.prepare(
        "INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-conflict', 'officer', 'tok-conflict', 'PC', '2026-09-18T16:00:00Z')",
      ).run();
      fixture.database.prepare(
        "INSERT INTO addon_installs (install_id, device_id, created_at) VALUES (?, 'dev-conflict', '2026-09-18T16:00:00Z')",
      ).run(INSTALL_ONE);
      fixture.database.prepare(
        "INSERT INTO qm_chain_event_conflicts (raid_id, install_id, seq, rseq, at, kind, payload, imported_by) VALUES (1, ?, 7, 3, 1789751000, 'given', '{\"item\":1}', NULL)",
      ).run(INSTALL_ONE);
      fixture.database.prepare(
        "INSERT INTO qm_chain_event_conflicts (raid_id, install_id, seq, rseq, at, kind, payload, imported_by) VALUES (1, ?, 8, 4, 1789751010, 'award', '{\"item\":2}', 'officer')",
      ).run(INSTALL_ONE);

      const raw = yield* store.readEvidence(1);

      assert.strictEqual(raw.activeInstall, null);
      assert.deepStrictEqual(raw.conflicts, [
        { installId: INSTALL_ONE, seq: 7, rseq: 3, at: 1789751000, kind: "given", payload: "{\"item\":1}", imported_by: null },
        { installId: INSTALL_ONE, seq: 8, rseq: 4, at: 1789751010, kind: "award", payload: "{\"item\":2}", imported_by: "officer" },
      ]);
      const [firstConflict] = raw.conflicts;

      if (firstConflict === undefined) assert.fail("Expected a conflict row.");
      assert.strictEqual("valid" in firstConflict, false);

      const snapshot = yield* Effect.promise(() => runEffect(counted, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:40:00.000Z")));
      const legendary = snapshot?.legendary;

      if (legendary === undefined) assert.fail("Expected a Legendary snapshot.");
      const evidence = yield* Effect.promise(() => runEffect(counted, readLegendaryEvidence(1, legendary)));

      assert.strictEqual(evidence.disputed.length, 2);

      const badDb: D1Database = {
        prepare() {
          const statement = fixture.d1.prepare("SELECT 'bad' AS id, 'm1' AS member_id, 'A' AS first_name, 'B' AS last_name, 1 AS is_main");

          return {
            bind() { return statement; },
            first: statement.first.bind(statement),
            all: statement.all.bind(statement),
            run: statement.run.bind(statement),
          };
        },
      };

      const badCharsExit = yield* Effect.exit(
        Effect.flatMap(LegendaryEvidenceStore, target => target.readUploadCharacters()).pipe(
          Effect.provide(LegendaryEvidenceStore.layer(badDb)),
        ),
      );

      expectD1Failure(badCharsExit, "legendary-evidence.readUploadCharacters");
    }));
});
