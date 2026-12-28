import { SyntheticFault, expectFailure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { InvalidLegendaryOrder, LegendaryPositionsStore } from "../../src/stores/legendary-positions-store.ts";

class ConflictFault extends Data.TaggedError("ConflictFault")<{ readonly reason: string; readonly attempt: number }> {
  override get message(): string {
    return this.reason;
  }
}

const NOW = "2026-09-10T12:00:00.000Z";

const CUTOFF = "2026-09-18T16:30:00.000Z";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: D1Database;
  readonly counted: CountingD1;
}>()("tiger/bot/test/LegendaryPositionsTestDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();
        database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('gm', 'gm', 'gm', '[]', '2026-01-01T00:00:00Z'), ('m1', 'm1', 'raider', '[]', '2026-01-01T00:00:00Z'), ('m2', 'm2', 'raider', '[]', '2026-01-01T00:00:00Z')").run();
        const opening = JSON.stringify({ ordinary: ["gm", "m1", "m2"], prized: ["gm", "m1", "m2"], offspec: ["gm", "m1", "m2"] });
        database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (1, 'Season 1', 'open', 'seed-1', 'gm', '2026-09-01T00:00:00Z', ?)").run(opening);
        database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn) VALUES (1, 'prized', 'gm', '0', '1', 1), (1, 'prized', 'm1', '0', '1', 2), (1, 'prized', 'm2', '0', '1', 3)").run();
        database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, season_id) VALUES (1, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic', 10, 'done', 1)").run();

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer, { buildPerTest: true })("LegendaryPositionsStore", suite => {
  suite.effect("resolves seasons, reads verified positions, and assigns late enrollees", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* LegendaryPositionsStore;

      const byRaid = yield* store.resolveLegendarySeasonId(1);

      assert.strictEqual(byRaid, 1);

      const byOpen = yield* store.resolveLegendarySeasonId();

      assert.strictEqual(byOpen, 1);

      const missingSeason = yield* store.readLegendaryPositions(999);

      assert.deepStrictEqual(missingSeason, []);

      const initial = yield* store.readLegendaryPositions(1);

      assert.deepStrictEqual(initial.map(row => [row.member_id, row.position, row.basis]), [
        ["gm", 1, "founding"],
        ["m1", 2, "founding"],
        ["m2", 3, "founding"],
      ]);

      yield* store.assignLegendaryPositions(CUTOFF, NOW, 1);

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('late1', 'late1', 'raider', '[]', '2026-09-05T00:00:00Z')").run();
      database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn) VALUES (1, 'prized', 'late1', '0', '1', 4)").run();

      yield* store.assignLegendaryPositions(CUTOFF, NOW, 1);

      const updated = yield* store.readLegendaryPositions(1);

      assert.deepStrictEqual(updated.map(row => [row.member_id, row.position, row.basis]), [
        ["gm", 1, "founding"],
        ["m1", 2, "founding"],
        ["m2", 3, "founding"],
        ["late1", 4, "enrolled"],
      ]);
    }));

  suite.effect("returns InvalidLegendaryOrder for invalid JSON, duplicate entries, and ledger mismatches", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* LegendaryPositionsStore;

      database.prepare("UPDATE qm_seasons SET status = 'closed' WHERE id = 1").run();
      database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (2, 'Bad Json', 'closed', 's2', 'gm', '2026-10-01T00:00:00Z', '{')").run();

      const badJsonErr = expectFailure(yield* Effect.exit(store.readLegendaryPositions(2)));

      assert.ok(badJsonErr instanceof InvalidLegendaryOrder);
      assert.strictEqual(badJsonErr.kind, "invalid");
      assert.strictEqual(badJsonErr.message, "The saved opening order is not valid JSON.");

      database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (3, 'Dup', 'closed', 's3', 'gm', '2026-11-01T00:00:00Z', '{\"ordinary\":[\"gm\"],\"prized\":[\"gm\",\"gm\"],\"offspec\":[\"gm\"]}')").run();

      const dupErr = expectFailure(yield* Effect.exit(store.readLegendaryPositions(3)));

      assert.ok(dupErr instanceof InvalidLegendaryOrder);
      assert.strictEqual(dupErr.kind, "invalid");
      assert.strictEqual(dupErr.message, "The saved prized opening order contains duplicate members.");

      database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (4, 'Mismatch', 'open', 's4', 'gm', '2026-12-01T00:00:00Z', '{\"ordinary\":[\"gm\"],\"prized\":[\"gm\"],\"offspec\":[\"gm\"]}')").run();

      const mismatchErr = expectFailure(yield* Effect.exit(store.readLegendaryPositions(4)));

      assert.ok(mismatchErr instanceof InvalidLegendaryOrder);
      assert.strictEqual(mismatchErr.kind, "mismatch");
      assert.strictEqual(mismatchErr.message, "Saved opening order for season 4 contains a member without a prized ledger account.");
    }));

  suite.effect("rolls back assignLegendaryPositions batch on abort, retries once on seq conflict, and maps D1 faults", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* LegendaryPositionsStore;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('late1', 'late1', 'raider', '[]', '2026-09-05T00:00:00Z'), ('late2', 'late2', 'raider', '[]', '2026-09-06T00:00:00Z')").run();
      database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn) VALUES (1, 'prized', 'late1', '0', '1', 4), (1, 'prized', 'late2', '0', '1', 5)").run();

      database.exec(`CREATE TRIGGER fail_second_late_position BEFORE INSERT ON qm_legendary_positions
        WHEN NEW.member_id = 'late2'
        BEGIN SELECT RAISE(ABORT, 'Synthetic late position abort'); END`);

      const abortErr = expectFailure(yield* Effect.exit(store.assignLegendaryPositions(CUTOFF, NOW, 1)));

      assert.ok(abortErr instanceof D1Failed);
      assert.strictEqual(abortErr.operation, "legendary-positions.assignLegendaryPositions");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM qm_legendary_positions WHERE season_id = 1").get()?.["n"], 0);

      database.exec("DROP TRIGGER fail_second_late_position");

      const noBatchDb: D1Database = { prepare: query => d1.prepare(query) };

      const noBatchErr = expectFailure(yield* Effect.exit(
        Effect.flatMap(LegendaryPositionsStore, target => target.assignLegendaryPositions(CUTOFF, NOW, 1)).pipe(Effect.provide(LegendaryPositionsStore.layer(noBatchDb))),
      ));

      assert.ok(noBatchErr instanceof D1Failed);
      assert.strictEqual(noBatchErr.operation, "legendary-positions.assignLegendaryPositions");
      assert.ok(noBatchErr.cause instanceof Error);
      assert.strictEqual(noBatchErr.cause.message, "D1 batch is required to assign Legendary positions.");

      let attempts = 0;

      const retryDb: D1Database = {
        prepare: query => d1.prepare(query),
        batch: async (statements: readonly D1PreparedStatement[]) => {
          attempts += 1;

          if (attempts === 1) {
            return Promise.reject(new ConflictFault({
              reason: "UNIQUE constraint failed: qm_legendary_positions.season_id, qm_legendary_positions.seq",
              attempt: attempts,
            }));
          }

          if (d1.batch === undefined) assert.fail("Expected batch support.");

          return d1.batch(statements);
        },
      };

      yield* Effect.flatMap(LegendaryPositionsStore, target => target.assignLegendaryPositions(CUTOFF, NOW, 1)).pipe(Effect.provide(LegendaryPositionsStore.layer(retryDb)));
      assert.strictEqual(attempts, 2);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM qm_legendary_positions WHERE season_id = 1").get()?.["n"], 2);

      const badCutoffErr = expectFailure(yield* Effect.exit(store.assignLegendaryPositions("not-a-date", NOW, 1)));

      assert.ok(badCutoffErr instanceof D1Failed);
      assert.ok(badCutoffErr.cause instanceof Error);
      assert.strictEqual(badCutoffErr.cause.message, "The Legendary position cutoff time is invalid.");

      const syncCause = new SyntheticFault({ stage: "prepare" });
      const syncDb: D1Database = { prepare() { throw syncCause; } };

      const syncErr = expectFailure(yield* Effect.exit(
        Effect.flatMap(LegendaryPositionsStore, target => target.resolveLegendarySeasonId(1)).pipe(Effect.provide(LegendaryPositionsStore.layer(syncDb))),
      ));

      assert.ok(syncErr instanceof D1Failed);
      assert.strictEqual(syncErr.operation, "legendary-positions.resolveLegendarySeasonId");
      assert.strictEqual(syncErr.cause, syncCause);
    }));
});
