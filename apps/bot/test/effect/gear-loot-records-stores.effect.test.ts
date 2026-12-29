import { benchRemovalRecount } from "../../src/domain/addon-settlement.ts";
import { expectFailure, measureEffect } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import type { BenchRecountFacts } from "../../src/stores/loot-records-store.ts";
import type { JobRecord } from "../../src/stores/jobs-store.ts";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { processGearCommandJob, runGearCommandMaintenance } from "../../src/gear-commands.ts";
import { enqueueGearJob } from "../../src/gear-jobs.ts";
import { run as runTestEffect } from "../run-effect.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { GearStore, GearStoreError } from "../../src/stores/gear-store.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { LootRecordsStore, LootRecordsStoreError } from "../../src/stores/loot-records-store.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-09-10T12:00:00.000Z";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: D1Database;
  readonly counted: CountingD1;
}>()("tiger/bot/test/GearLootRecordsTestDatabase") {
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
        database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_thread) VALUES (1, '2026-09-05T17:00:00Z', '2026-09-05T19:00:00Z', 'Raid', 'Raid One', 10, 0, 'done', 'thread-1')").run();
        database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'BossOne', 1, 'killed')").run();

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer, { buildPerTest: true })("GearStore and LootRecordsStore", suite => {
  suite.effect("runs gear and incident store operations", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'settled', ?, ?, 1)").run(NOW, NOW);
      const gearEnv = { DB: counted, JOBS: { async send() {} }, DISCORD_APPLICATION_ID: "1", DISCORD_GUILD_ID: "2", DISCORD_BOT_TOKEN: "t" };

      const reviewJob: JobRecord = {
        id: "gear-loot-review:int-1",
        job_key: "gear-loot-review:int-1",
        kind: "gear_review_delivery",
        payload: JSON.stringify({ delivery_key: "gear-loot-review:int-1" }),
        state: "created",
        attempts: 0,
        lease: 0,
        created_at: NOW,
        updated_at: NOW,
        result_ref: null,
        error: null,
        finished_at: null,
      };

      yield* Effect.promise(async () => {
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(GearStore, store => store.bis({ member_id: "m1" }, {})))).outcome, "not_approved");
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(GearStore, store => store.recordLoot({ member_id: "officer" }, { raidId: 1, memberId: "m1", itemName: "Blade", boss: "BossOne", reason: "Need", interactionId: "int-1", now: NOW })))).outcome, "ok");
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(GearStore, store => store.recordLoot({ member_id: "officer" }, { raidId: 1, memberId: "m1", itemName: "Blade", boss: "BossOne", reason: "Need", interactionId: "int-1", now: NOW })))).outcome, "already_recorded");
        const delivery = await runTestEffect(counted, Effect.flatMap(GearStore, store => store.getDelivery("gear-loot-review:int-1")));

        assert.strictEqual(delivery?.interaction_id, "int-1");
        assert.strictEqual(delivery?.key, "gear-loot-review:int-1");
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(GearStore, store => store.getLoot(1))))?.member_id, "m1");
        assert.strictEqual(await runTestEffect(counted, Effect.flatMap(GearStore, store => store.setDeliveryThread("gear-loot-review:int-1", "thread-1", NOW))), true);
        assert.strictEqual(await runTestEffect(counted, Effect.flatMap(GearStore, store => store.setDeliveryWaiting("gear-loot-review:int-1", NOW))), true);
        assert.strictEqual(await runTestEffect(counted, Effect.flatMap(GearStore, store => store.setDeliveryResult("gear-loot-review:int-1", "msg-1", NOW))), true);
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(GearStore, store => store.getLoot(1))))?.review_post_ref, "msg-1");
        await runTestEffect(counted, enqueueGearJob({ JOBS: { async send() {} } }, "gear-loot-review:int-1", NOW));
        await runTestEffect(counted, runGearCommandMaintenance(gearEnv, NOW));
        assert.strictEqual(await runTestEffect(counted, processGearCommandJob(reviewJob, gearEnv, withDiscordGlobalLimit(async () => new Response("ok", { status: 200 }), createDiscordGlobalLimit()), () => new Date(NOW))), true);
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: "officer" }, { kind: "wrong_delivery", raidId: 1, itemName: "Blade", fromMemberId: "m1", toMemberId: "m2", summary: "oops", key: "inc-1", now: NOW })))).outcome, "recorded");
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(LootRecordsStore, store => store.list({ member_id: "officer" }, { open: true, raidId: 1, limit: 10 }))))?.[0]?.kind, "wrong_delivery");
        assert.deepStrictEqual(await runTestEffect(counted, Effect.flatMap(LootRecordsStore, store => store.recentCopies({ member_id: "officer" }, { raidId: 1, limit: 10 }))), []);
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: "m1" }, 10)))).status, "ok");
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(LootRecordsStore, store => store.resolve({ member_id: "officer" }, { id: 1, resolution: "fixed", now: NOW })))).outcome, "resolved");
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "officer" }, { raidId: 1, memberId: "m2", fromMinute: 0, toMinute: 60, now: NOW })))).outcome, "marked");
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(LootRecordsStore, store => store.benchMarks(1))))[0]?.memberId, "m2");
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(LootRecordsStore, store => store.addonRecords(1)))).incidents[0]?.item, "Blade");
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount({ member_id: "officer" }, { raidId: 1, memberId: "m2" }, () => Effect.promise(async (): Promise<BenchRecountFacts> => ({ kind: "delete", uploadGeneration: 1, onlineIds: "[]", benchMarkGuard: null })))))).outcome, "removed");
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "officer" }, { raidId: 1, memberId: "m2", fromMinute: 0, toMinute: 60, now: NOW })))).outcome, "marked");
        assert.strictEqual((await runTestEffect(counted, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount({ member_id: "officer" }, { raidId: 1, memberId: "m2" }, () => benchRemovalRecount(1, "m2", NOW))))).outcome, "removed");
      });
    }));

  suite.effect("rolls back GearStore.recordLoot when the final jobs insert aborts", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* GearStore;

      database.exec(`CREATE TRIGGER fail_gear_review_job BEFORE INSERT ON jobs
        WHEN NEW.kind = 'gear_review_delivery'
        BEGIN SELECT RAISE(ABORT, 'Synthetic gear job abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.recordLoot({ member_id: "officer" }, { raidId: 1, memberId: "m1", itemName: "Blade", boss: "BossOne", reason: "Need", interactionId: "int-abort", now: NOW })),
      );

      const failure = expectFailure(measured.value);

      assert.strictEqual(failure instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM loot").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM gear_deliveries").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 0);
    }));

  suite.effect("rolls back LootRecordsStore.removeBenchWithRecount when the recount statement aborts", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* LootRecordsStore;

      const marked = yield* store.markBench({ member_id: "officer" }, { raidId: 1, memberId: "m2", fromMinute: 0, toMinute: 60, now: NOW });

      assert.strictEqual(marked.outcome, "marked");
      database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'settled', ?, ?, 1)").run(NOW, NOW);
      database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source, spans) VALUES (1, 'm2', 2, 'present', 60, 'officer', ?, 'addon', '[]')").run(NOW);
      database.exec(`CREATE TRIGGER fail_recount_update BEFORE UPDATE ON attendance
        BEGIN SELECT RAISE(ABORT, 'Synthetic recount abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.removeBenchWithRecount({ member_id: "officer" }, { raidId: 1, memberId: "m2" }, () => Effect.promise(async () => ({
          kind: "upsert",
          uploadGeneration: 1,
          onlineIds: "[]",
          benchMarkGuard: null,
          officer: "officer",
          now: NOW,
          draft: { memberId: "m2", characterId: 2, status: "present", minutes: 0, spans: [] },
        })))),
      );

      const failure = expectFailure(measured.value);

      assert.strictEqual(failure instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM raid_bench_marks WHERE raid_id = 1 AND member_id = 'm2'").get()?.["n"], 1);
      assert.strictEqual(database.prepare("SELECT minutes FROM attendance WHERE raid_id = 1 AND member_id = 'm2'").get()?.["minutes"], 60);
    }));

  suite.effect("preserves plain Error class at Promise boundaries and tagged errors in Effect", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const noBatch: D1Database = { prepare: query => d1.prepare(query) };
      const gearStore = yield* GearStore;
      const lrStore = yield* LootRecordsStore;

      const badActor = expectFailure(yield* Effect.exit(gearStore.bis({ member_id: "" }, {})));

      assert.strictEqual(badActor.cause instanceof GearStoreError, true);

      const badLimit = expectFailure(yield* Effect.exit(lrStore.readMemberLootIncidents({ member_id: "m1" }, 0)));

      assert.strictEqual(badLimit.cause instanceof LootRecordsStoreError, true);

      const gearExit = yield* Effect.exit(Effect.tryPromise({
        try: () => runTestEffect(noBatch, Effect.flatMap(GearStore, store => store.recordLoot({ member_id: "officer" }, { raidId: 1, memberId: "m1", itemName: "Blade", boss: "BossOne", reason: "Need", interactionId: "int-nb", now: NOW }))),
        catch: cause => new D1Failed({ operation: "test", cause }),
      }));

      const gearError = expectFailure(gearExit).cause;

      if (!(gearError instanceof GearStoreError)) assert.fail("Expected GearStoreError instance.");
      assert.strictEqual(gearError.reason, "D1 batch is required for gear writes");

      const lrExit = yield* Effect.exit(Effect.tryPromise({
        try: () => runTestEffect(noBatch, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount({ member_id: "officer" }, { raidId: 1, memberId: "m2" }, () => Effect.promise(async () => ({ kind: "unsettled" }))))),
        catch: cause => new D1Failed({ operation: "test", cause }),
      }));

      const lrError = expectFailure(lrExit).cause;

      if (!(lrError instanceof LootRecordsStoreError)) assert.fail("Expected LootRecordsStoreError instance.");
      assert.strictEqual(lrError.reason, "D1 batch is required for bench removal with recount");
    }));

  suite.effect("batches addonRecords actor display name lookups into 1 D1 query", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* LootRecordsStore;

      for (let index = 1; index <= 10; index += 1) {
        const actorId = `actor-${index}`;
        database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'officer', '[]', ?)").run(actorId, `Actor Display ${index}`, NOW);

        if (index % 2 === 0) {
          database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Main', 'WARRIOR', 'Arms', 'melee', 1)").run(actorId, `Hero${index}`);
        }

        database.prepare(`INSERT INTO loot_incidents (kind, raid_id, item_name, from_member_id, to_member_id, summary, source, source_key, recorded_by, recorded_at, resolution, resolved_by, resolved_at)
          VALUES ('wrong_delivery', 1, ?, 'm1', 'm2', 'note', 'officer', ?, ?, ?, 'done', ?, ?)`)
          .run(`Item ${index}`, `k-batch-${index}`, actorId, NOW, index === 10 ? "officer" : actorId, NOW);
      }

      const measured = yield* measureEffect(counted, store.addonRecords(1));

      assert.strictEqual(measured.counts.statements, 3, "1 incident SELECT + 1 batched actor name SELECT + 1 benchMarks SELECT");
      assert.strictEqual(measured.counts.batches, 0);
      assert.strictEqual(measured.value.incidents.length, 10);
      assert.strictEqual(measured.value.incidents.find(item => item.item === "Item 2")?.recorded_by, "Hero2 Main");
      assert.strictEqual(measured.value.incidents.find(item => item.item === "Item 1")?.recorded_by, "Actor Display 1");
      assert.strictEqual(measured.value.incidents.find(item => item.item === "Item 10")?.resolved_by, "Officer");
    }));
});
