import { expectFailure, measureEffect } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { canRunLoot, creditedRaidCounts, creditedRaids, currentSeason, lastAward, ledgerStandings, lootItems, mapItemSeason, memberIdByName, openingOrder, pendingSeasonAwards, preview, prizedItemCount, raidEnrollees, readMemberStanding, reviewLootItems, seasonAccounts, seasonAwardCount, seasonAwards, seasons, setPrized, startSeason } from "../../src/domain/quartermaster.ts";
import { run as runEffect } from "../run-effect.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { NO_CHARACTER } from "../../src/game-name.ts";
import { QuartermasterStore, QuartermasterStoreError } from "../../src/stores/quartermaster-store.ts";

const NOW = "2026-09-10T12:00:00.000Z";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: D1Database;
  readonly counted: CountingD1;
}>()("tiger/bot/test/QuartermasterTestDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();
        database.prepare(`INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
          ('gm', 'GM', 'gm', '[]', '2026-01-01T00:00:00Z'),
          ('officer', 'Officer', 'officer', '["loot"]', '2026-01-01T00:00:00Z'),
          ('m1', 'Member One', 'raider', '[]', '2026-01-02T00:00:00Z'),
          ('m2', 'Member Two', 'raider', '[]', '2026-01-03T00:00:00Z')`).run();
        database.prepare(`INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
          (1, 'm1', 'Alder', 'Stone', 'PRIEST', 'Holy', 'healer', 1),
          (2, 'm2', 'Birch', 'Vale', 'DRUID', 'Restoration', 'healer', 1)`).run();
        database.prepare("INSERT INTO qm_items (name, status, first_seen_at, reviewed_by, reviewed_at) VALUES ('Crown', 'prized', '2026-09-01T00:00:00Z', 'gm', '2026-09-01T00:00:00Z'), ('Shield', 'ordinary', '2026-09-01T00:00:00Z', 'gm', '2026-09-01T00:00:00Z')").run();
        database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_thread) VALUES (1, '2026-09-05T17:00:00Z', '2026-09-05T19:00:00Z', 'Raid', 'Raid One', 10, 0, 'done', 'thread-1')").run();
        database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'BossOne', 1, 'killed')").run();
        database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (1, 'm1', 'present', 120, 'officer', '2026-09-05T19:05:00Z')").run();

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer, { buildPerTest: true })("QuartermasterStore", suite => {
  suite.effect("runs all 28 ledger paths", () =>
    Effect.gen(function* () {
      const { counted } = yield* TestDatabase;

      yield* Effect.promise(async () => {
        assert.strictEqual(await runEffect(counted, currentSeason()), null);
        assert.strictEqual(await runEffect(counted, canRunLoot({ member_id: "gm" })), true);
        assert.strictEqual((await runEffect(counted, startSeason({ member_id: "gm" }, { name: "S1", seed: "seed-1", now: NOW }))).outcome, "ok");
        assert.strictEqual((await runEffect(counted, currentSeason()))?.name, "S1");
        await runEffect(counted, openingOrder());
        await runEffect(counted, openingOrder("S1"));
        await runEffect(counted, seasons());
        await runEffect(counted, pendingSeasonAwards(NOW));
        assert.strictEqual(await runEffect(counted, Effect.flatMap(QuartermasterStore, store => store.isPrized("Crown"))), true);
        assert.strictEqual(await runEffect(counted, prizedItemCount()), 1);
        await runEffect(counted, raidEnrollees(NOW));
        await runEffect(counted, seasonAccounts(1));
        await runEffect(counted, creditedRaidCounts(NOW, null, { kind: "published" }));
        await runEffect(counted, creditedRaids("m1", NOW, { kind: "viewer", viewerId: "m1" }));
        assert.strictEqual((await runEffect(counted, readMemberStanding({ member_id: "m1" }, NOW))).status, "ok");
        assert.strictEqual((await runEffect(counted, readMemberStanding({ member_id: "nobody" }, NOW))).status, "denied");
        await runEffect(counted, ledgerStandings(1, NOW));
        assert.strictEqual(await runEffect(counted, memberIdByName("Alder Stone")), "m1");
        assert.strictEqual(await runEffect(counted, seasonAwardCount()), 0);
        assert.strictEqual((await runEffect(counted, seasonAwards({ limit: 10 }))).length, 0);
        await runEffect(counted, preview("m1", "Crown", NOW));
        assert.strictEqual(await runEffect(counted, lastAward("Crown")), null);
        await runEffect(counted, mapItemSeason({ member_id: "officer" }, { refs: [{ name: "Crown" }], season: "S1", now: NOW, callKey: "k1" }));
        await runEffect(counted, mapItemSeason({ member_id: "officer" }, { refs: [{ name: "Crown" }], season: "S1", now: NOW, callKey: "k1" }));
        await runEffect(counted, reviewLootItems({ member_id: "officer" }, [{ ref: { name: "Shield" }, status: "prized" }], NOW, "r1"));
        await runEffect(counted, lootItems("prized"));
        await runEffect(counted, setPrized({ member_id: "officer" }, { itemName: "Shield", prized: false, now: NOW, callKey: "sp1" }));
        assert.strictEqual((await runEffect(counted, startSeason({ member_id: "officer" }, { name: "S2", seed: "ignored", now: "2026-09-11T12:00:00.000Z" }))).outcome, "ok");
      });
    }));

  suite.effect("rolls back drawFirstSeason when the final opening_order update aborts", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* QuartermasterStore;

      database.exec(`CREATE TRIGGER fail_first_season_opening BEFORE UPDATE OF opening_order ON qm_seasons
        BEGIN SELECT RAISE(ABORT, 'Synthetic first season abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.startSeason({ member_id: "gm" }, { name: "S1", seed: "seed-1", now: NOW })),
      );

      const failure = expectFailure(measured.value);

      assert.strictEqual(failure instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM qm_seasons").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM qm_accounts").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT season_id FROM raids WHERE id = 1").get()?.["season_id"], null);
    }));

  suite.effect("rolls back startSeason rollover when the final opening_order update aborts", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* QuartermasterStore;

      const opened = yield* store.startSeason({ member_id: "gm" }, { name: "S1", seed: "seed-1", now: NOW });

      assert.strictEqual(opened.outcome, "ok");

      database.exec(`CREATE TRIGGER fail_rollover_opening BEFORE UPDATE OF opening_order ON qm_seasons
        WHEN NEW.name = 'S2'
        BEGIN SELECT RAISE(ABORT, 'Synthetic rollover abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.startSeason({ member_id: "officer" }, { name: "S2", seed: "ignored", now: "2026-09-11T12:00:00.000Z" })),
      );

      const failure = expectFailure(measured.value);

      assert.strictEqual(failure instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM qm_seasons").get()?.["n"], 1);
      assert.strictEqual(database.prepare("SELECT status FROM qm_seasons WHERE name = 'S1'").get()?.["status"], "open");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM qm_accounts").get()?.["n"], 12);
    }));

  suite.effect("preserves plain Error class at Promise boundary and tagged error in Effect", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const noBatch: D1Database = { prepare: query => d1.prepare(query) };
      const store = yield* QuartermasterStore;

      const badActor = expectFailure(yield* Effect.exit(store.readMemberStanding({ member_id: "  " }, NOW)));

      assert.strictEqual(badActor instanceof D1Failed, true);
      assert.strictEqual(badActor.cause instanceof QuartermasterStoreError, true);

      const boundaryExit = yield* Effect.exit(Effect.tryPromise({
        try: () => runEffect(noBatch, startSeason({ member_id: "gm" }, { name: "S1", seed: "seed-1", now: NOW })),
        catch: cause => new D1Failed({ operation: "test", cause }),
      }));

      const boundaryError = expectFailure(boundaryExit).cause;

      if (!(boundaryError instanceof Error)) assert.fail("Expected Error instance.");
      assert.strictEqual(Object.getPrototypeOf(boundaryError), Error.prototype);
      assert.strictEqual(boundaryError.message, "D1 batch is required for the season draw");
    }));

  suite.effect("evaluates prized items using quality and published list without mixing variants", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* QuartermasterStore;

      assert.strictEqual((yield* store.startSeason({ member_id: "gm" }, { name: "S1", seed: "seed-1", now: NOW })).outcome, "ok");

      database.prepare(`INSERT INTO qm_items (item_id, name, quality, status, first_seen_at) VALUES
        (5001, 'Sulfuras', 5, 'unreviewed', ?),
        (6001, 'Atiesh', 6, 'ordinary', ?),
        (4001, 'Epic Sword', 4, 'ordinary', ?),
        (4002, 'Prized Epic', 4, 'prized', ?),
        (4003, 'Null Quality', NULL, 'ordinary', ?),
        (4004, 'Variant Blade', 4, 'ordinary', ?),
        (4005, 'Variant Blade', 5, 'unreviewed', ?)`).run(NOW, NOW, NOW, NOW, NOW, NOW, NOW);

      assert.strictEqual(yield* store.isPrized("Sulfuras"), true);
      assert.strictEqual(yield* store.isPrized("Atiesh"), true);
      assert.strictEqual(yield* store.isPrized("Epic Sword"), false);
      assert.strictEqual(yield* store.isPrized("Prized Epic"), true);
      assert.strictEqual(yield* store.isPrized("Crown"), true);
      assert.strictEqual(yield* store.isPrized("Null Quality"), false);
      assert.strictEqual(yield* store.isPrized("Unknown Item"), false);
      assert.strictEqual(yield* store.isPrized("Variant Blade"), true);

      const legendaryPreview = yield* preview("m1", "Sulfuras", NOW);
      const artifactPreview = yield* preview("m1", "Atiesh", NOW);
      const epicPreview = yield* preview("m1", "Epic Sword", NOW);
      const prizedEpicPreview = yield* preview("m1", "Prized Epic", NOW);
      const nameOnlyPreview = yield* preview("m1", "Crown", NOW);
      const nullQualityPreview = yield* preview("m1", "Null Quality", NOW);
      const unknownPreview = yield* preview("m1", "Unknown Item", NOW);

      assert.strictEqual(legendaryPreview.prized, true);
      assert.strictEqual(legendaryPreview.need?.ledger, "prized");
      assert.strictEqual(artifactPreview.prized, true);
      assert.strictEqual(artifactPreview.need?.ledger, "prized");
      assert.strictEqual(epicPreview.prized, false);
      assert.strictEqual(epicPreview.need?.ledger, "ordinary");
      assert.strictEqual(prizedEpicPreview.prized, true);
      assert.strictEqual(prizedEpicPreview.need?.ledger, "prized");
      assert.strictEqual(nameOnlyPreview.prized, true);
      assert.strictEqual(nameOnlyPreview.need?.ledger, "prized");
      assert.strictEqual(nullQualityPreview.prized, false);
      assert.strictEqual(nullQualityPreview.need?.ledger, "ordinary");
      assert.strictEqual(unknownPreview.prized, false);
      assert.strictEqual(unknownPreview.need?.ledger, "ordinary");
    }));

  suite.effect("keeps game names separate from Discord aliases across standings, winners, claimants, and lookup", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* QuartermasterStore;

      database.prepare(`INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
        ('m3', 'Discord Unlinked A', 'raider', '[]', '2026-01-04T00:00:00Z'),
        ('m4', 'Discord Unlinked B', 'raider', '[]', '2026-01-05T00:00:00Z'),
        ('m5', 'Discord Archived', 'raider', '[]', '2026-01-06T00:00:00Z')`).run();
      database.prepare(`INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES
        (5, 'm5', 'Old', 'Main', 'MAGE', 'Frost', 'ranged', 1, '2026-02-01T00:00:00Z')`).run();

      assert.strictEqual((yield* store.startSeason({ member_id: "gm" }, { name: "S1", seed: "seed-1", now: NOW })).outcome, "ok");

      const standings = yield* store.ledgerStandings(1, NOW);
      const ordinaryById = new Map(standings.ordinary.map(row => [row.memberId, row]));

      assert.strictEqual(ordinaryById.get("m1")?.name, "Alder Stone");
      assert.strictEqual(ordinaryById.get("m1")?.displayName, "Member One");
      assert.strictEqual(ordinaryById.get("m3")?.name, NO_CHARACTER);
      assert.strictEqual(ordinaryById.get("m3")?.displayName, "Discord Unlinked A");
      assert.strictEqual(ordinaryById.get("m4")?.name, NO_CHARACTER);
      assert.strictEqual(ordinaryById.get("m4")?.displayName, "Discord Unlinked B");
      assert.strictEqual(ordinaryById.get("m5")?.name, NO_CHARACTER);
      assert.strictEqual(ordinaryById.get("m5")?.displayName, "Discord Archived");

      assert.strictEqual(yield* store.memberIdByName(NO_CHARACTER), null);
      assert.strictEqual(yield* store.memberIdByName("Alder Stone"), "m1");
      assert.strictEqual(yield* store.memberIdByName("Discord Unlinked A"), "m3");

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('m6', ?, 'raider', '[]', '2026-01-07T00:00:00Z')").run(NO_CHARACTER);
      assert.strictEqual(yield* store.memberIdByName(NO_CHARACTER), null);
      assert.strictEqual(yield* store.memberIdByName("  NO CHARACTER LINKED  "), null);

      const dropResult = JSON.stringify({
        group: "main",
        ledger: "ordinary",
        contested: true,
        winnerId: "m3",
        entries: [
          { memberId: "m3", name: "Discord Unlinked A", claim: "main", qualified: true, inGroup: true, reason: "Won", before: { num: "0", den: "1", turn: 1 }, after: { num: "-1", den: "1", turn: 2 } },
          { memberId: "m5", name: "Discord Archived", claim: "main", qualified: true, inGroup: true, reason: "Lost", before: { num: "0", den: "1", turn: 2 }, after: { num: "1", den: "1", turn: 2 } },
          { memberId: "m1", name: "Member One", claim: "main", qualified: true, inGroup: true, reason: "Lost", before: { num: "0", den: "1", turn: 3 }, after: { num: "1", den: "1", turn: 3 } },
        ],
      });

      database.prepare(`INSERT INTO qm_drops (id, season_id, raid_id, boss, item_id, item_name, prized, state, opened_by, opened_at, closed_at, winner_id, result) VALUES
        (10, 1, 1, 'BossOne', 4001, 'Shield', 0, 'delivered', 'officer', '2026-09-05T18:00:00Z', '2026-09-05T18:05:00Z', 'm3', ?),
        (11, 1, 1, 'BossOne', 4002, 'Unallocated Helm', 0, 'delivered', 'officer', '2026-09-05T18:10:00Z', '2026-09-05T18:15:00Z', NULL, NULL)`).run(dropResult);

      const awards = yield* store.seasonAwards({ seasonId: 1, limit: 10 });
      const won = awards.find(award => award.id === 10);
      const unallocated = awards.find(award => award.id === 11);

      assert.strictEqual(won?.winner, NO_CHARACTER);
      assert.deepEqual(won?.claimants.map(claimant => [claimant.memberId, claimant.name]), [
        ["m3", NO_CHARACTER],
        ["m5", NO_CHARACTER],
        ["m1", "Alder Stone"],
      ]);
      assert.strictEqual(unallocated?.winner, "");
      assert.strictEqual(unallocated?.winnerId, null);
    }));
});
