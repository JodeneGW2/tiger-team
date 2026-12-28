import { SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { JobsStore } from "../../src/stores/jobs-store.ts";
import { ProfessionForumStore } from "../../src/stores/profession-forum-store.ts";
import { ProfessionStore, ProfessionStoreError } from "../../src/stores/profession-store.ts";
import { WorkOrderStore } from "../../src/stores/work-order-store.ts";

const NOW = "2026-12-10T19:00:00.000Z";

const NOW_SECONDS = Math.floor(Date.parse(NOW) / 1000);

const M1 = "100000000000000001";

const M2 = "100000000000000002";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: ReturnType<typeof openMigratedDatabase>["d1"];
  readonly counted: CountingD1;
}>()("tiger/bot/test/U19StoreDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();
        database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)")
          .run(M1, "Alpha", "raider", NOW, M2, "Beta", "officer", NOW);
        database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, ?, ?, ?, ?, 'melee', 1)")
          .run(M1, "Al", "Pha", "Warrior", "Fury");
        database.prepare("INSERT INTO addon_character_crafts (character_id, profession, skill, max_skill, recipes_scanned_at, updated_at) VALUES (1, 'tailoring', 300, 300, ?, ?)")
          .run(NOW_SECONDS, NOW);
        database.prepare("INSERT INTO addon_learned_recipes (character_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id) VALUES (1, 'tailoring', 'r1', 'Runecloth Bag', 'Runecloth Bag', 14046, 18406)")
          .run();
        database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state) VALUES ('req-1', ?, 'Alpha#0', '300000000000000001', 'prof', ?, '2026-12-10', 'received')")
          .run(M1, NOW);

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => Layer.mergeAll(
    JobsStore.layer(counted),
    ProfessionStore.layer(counted),
    ProfessionForumStore.layer(counted),
    WorkOrderStore.layer(counted),
  )),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer, { buildPerTest: true })("ProfessionStore, ProfessionForumStore, WorkOrderStore", suite => {
  suite.effect("saves profession plan atomically, records dispatch, reads receipt, and rolls back on batch failure", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* ProfessionStore;

      let dispatched = 0;

      const created = yield* store.save({ member_id: M1 }, {
        characterId: 1,
        revision: 0,
        choices: { primary: ["alchemy", "herbalism"], secondary: ["cooking"], status: "confirmed", flexible: true },
        now: NOW,
        toolCall: { requestId: "req-1", callId: "call-1", arguments: "{}", result: "{\"ok\":true}" },
      }, { onBatchDispatch: () => { dispatched += 1; } });

      assert.strictEqual(created, "created");
      assert.strictEqual(dispatched, 1);

      const receipt = yield* store.readToolCallReceipt("req-1", "call-1");
      assert.deepStrictEqual(receipt, { requester_id: M1, arguments: "{}", result: "{\"ok\":true}" });
      assert.strictEqual(yield* store.readToolCallReceipt("req-1", "missing"), null);

      const allowed = yield* store.report({ member_id: M1 });
      assert.strictEqual(allowed.status, "ok");
      const denied = yield* store.report({ member_id: "999999999999999999" });
      assert.strictEqual(denied.status, "denied");

      database.exec(`CREATE TRIGGER fail_prof_forum_bump BEFORE UPDATE ON profession_forum
        BEGIN SELECT RAISE(ABORT, 'Synthetic profession batch abort'); END`);

      let rollbackDispatched = 0;

      const failed = yield* Effect.exit(store.save({ member_id: M1 }, {
        characterId: 1,
        revision: 1,
        choices: { primary: ["mining"], secondary: [], status: "tentative", flexible: false },
        now: NOW,
        toolCall: { requestId: "req-1", callId: "call-2", arguments: "{}", result: "{}" },
      }, { onBatchDispatch: () => { rollbackDispatched += 1; } }));

      expectD1Failure(failed, "profession.save");
      assert.strictEqual(rollbackDispatched, 1);
      assert.strictEqual(database.prepare("SELECT revision FROM profession_plans WHERE character_id = 1").get()?.["revision"], 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM profession_tool_calls WHERE call_id = 'call-2'").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM profession_plan_entries WHERE character_id = 1").get()?.["n"], 3);

      const noBatch = { prepare: (query: string) => d1.prepare(query) };
      let missingBatchDispatched = 0;

      const missingExit = yield* Effect.exit(
        Effect.flatMap(ProfessionStore, target => target.save({ member_id: M1 }, {
          characterId: 1,
          revision: 1,
          choices: { primary: ["mining"], secondary: [], status: "tentative", flexible: false },
          now: NOW,
        }, { onBatchDispatch: () => { missingBatchDispatched += 1; } })).pipe(
          Effect.provide(ProfessionStore.layer(noBatch)),
        ),
      );

      const failure = expectD1Failure(missingExit, "profession.save");
      assert.strictEqual(missingBatchDispatched, 0);
      assert.ok(failure.cause instanceof ProfessionStoreError);
      assert.strictEqual(failure.cause.message, "D1 batch support is required for profession writes");
    }));

  suite.effect("updates profession forum state, pages, survey rows, and job lease helpers", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const forum = yield* ProfessionForumStore;
      const jobs = yield* JobsStore;

      assert.strictEqual(yield* forum.readConfigRaw(), null);
      yield* forum.markRevisionDirtyIfPublished();
      yield* forum.markThreadCreateStarted("300000000000000001");
      yield* forum.upsertPage(0, "400000000000000001");
      yield* forum.setThread("300000000000000001", "500000000000000001");
      yield* forum.upsertPage(1, "400000000000000002");
      assert.strictEqual(yield* forum.readPageMessage(1), "400000000000000002");
      assert.strictEqual(yield* forum.readPageMessage(2), null);
      yield* forum.upsertPage(3, "400000000000000003");
      yield* forum.setRetryAfter("2026-12-10T19:05:00.000Z");
      yield* forum.markPublished(1, NOW, "hash-1");

      const pages = yield* forum.listPages();
      assert.deepStrictEqual(pages, [
        { page: 0, message_id: "400000000000000001" },
        { page: 1, message_id: "400000000000000002" },
        { page: 3, message_id: "400000000000000003" },
      ]);
      const rows = yield* forum.listSurveyRows();
      assert.strictEqual(rows.length, 2);
      assert.strictEqual(rows[0]?.member_id, M1);
      assert.strictEqual(rows[0]?.character_id, 1);

      yield* forum.clearThreadCreateStarted();
      const state = yield* forum.readState();
      assert.strictEqual(state.forum_id, "300000000000000001");
      assert.strictEqual(state.thread_id, "500000000000000001");
      assert.strictEqual(state.published_hash, "hash-1");

      database.prepare("UPDATE profession_forum_pages SET message_id = 'not-a-snowflake' WHERE page = 0").run();
      expectD1Failure(yield* Effect.exit(forum.listPages()), "profession-forum.listPages");
      database.prepare("UPDATE profession_forum_pages SET message_id = '400000000000000001' WHERE page = 0").run();

      database.prepare("UPDATE profession_forum SET forum_id = 'not-a-snowflake' WHERE id = 1").run();
      expectD1Failure(yield* Effect.exit(forum.readState()), "profession-forum.readState");
      database.prepare("UPDATE profession_forum SET forum_id = '300000000000000001' WHERE id = 1").run();

      const actor = { member_id: "profession-forum" };
      yield* jobs.create(actor, { id: "profession_forum", job_key: "profession_forum", kind: "profession_forum", payload: "{}", now: NOW });
      const claimed = yield* jobs.claim(actor, { id: "profession_forum", now: NOW });
      assert.ok(claimed !== null);

      assert.strictEqual(yield* jobs.renewRunning("profession_forum", claimed.attempts, "2026-12-10T19:01:00.000Z"), true);
      assert.strictEqual(yield* jobs.renewRunning("profession_forum", claimed.attempts + 1, "2026-12-10T19:02:00.000Z"), false);

      yield* jobs.complete(actor, { id: "profession_forum", attempt: claimed.attempts, now: NOW });
      yield* jobs.resetDone("profession_forum", "2026-12-10T19:03:00.000Z");
      const reset = database.prepare("SELECT state, attempts, finished_at FROM jobs WHERE id = 'profession_forum'").get();
      assert.deepStrictEqual(reset, { state: "created", attempts: 0, finished_at: null });
    }));

  suite.effect("guards work-order action batch with rollback, replay, dispatch callback, and date range error", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* WorkOrderStore;

      let writeDispatched = 0;

      const created = yield* store.create({
        source: "addon",
        key: "key-12345678",
        requesterId: M1,
        recipe: "Runecloth Bag",
        quantity: 1,
        materials: "have",
        now: NOW,
      }, { onWriteDispatch: () => { writeDispatched += 1; } });

      assert.strictEqual(created.outcome, "created");

      if (created.outcome !== "created") assert.fail("expected created");
      assert.strictEqual(writeDispatched, 1);
      const orderId = created.order.id;

      const claimed = yield* store.action("claim", { orderId, memberId: M2, now: NOW, commandId: "cmd-12345678" });
      assert.strictEqual(claimed.outcome, "ok");

      const replayed = yield* store.action("claim", { orderId, memberId: M2, now: NOW, commandId: "cmd-12345678" });
      assert.strictEqual(replayed.outcome, "ok");

      database.exec(`CREATE TRIGGER fail_wo_action_update BEFORE UPDATE OF response ON guild_work_order_actions
        BEGIN SELECT RAISE(ABORT, 'Synthetic work-order batch abort'); END`);

      const rolledBack = yield* Effect.exit(store.action("ready", { orderId, memberId: M2, now: NOW, commandId: "cmd-rollback" }));
      expectD1Failure(rolledBack, "work-order.ready");
      assert.strictEqual(database.prepare("SELECT state FROM guild_work_orders WHERE id = ?").get(orderId)?.["state"], "claimed");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM guild_work_order_actions WHERE command_id = 'cmd-rollback'").get()?.["n"], 0);

      database.exec("DROP TRIGGER fail_wo_action_update");

      const noBatch = { prepare: (query: string) => d1.prepare(query) };

      const releasedNoBatch = yield* Effect.flatMap(
        WorkOrderStore,
        target => target.action("release", { orderId, memberId: M2, now: NOW, commandId: "cmd-nobatch" }),
      ).pipe(Effect.provide(WorkOrderStore.layer(noBatch)));

      assert.strictEqual(releasedNoBatch.outcome, "ok");

      const badDate = yield* Effect.exit(store.expireStale("not-a-date"));
      const dateFailure = expectD1Failure(badDate, "work-order.expireStale");
      assert.ok(dateFailure.cause instanceof RangeError);
      assert.strictEqual(dateFailure.cause.message, "Invalid time value");
    }));
});

it.effect("maps synchronous prepare failures to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const profExit = yield* Effect.exit(
      Effect.flatMap(ProfessionStore, store => store.characters({ member_id: M1 })).pipe(Effect.provide(ProfessionStore.layer(failing))),
    );

    assert.strictEqual(expectD1Failure(profExit, "profession.characters").cause, cause);

    const forumExit = yield* Effect.exit(
      Effect.flatMap(ProfessionForumStore, store => store.readConfigRaw()).pipe(Effect.provide(ProfessionForumStore.layer(failing))),
    );

    assert.strictEqual(expectD1Failure(forumExit, "profession-forum.readConfigRaw").cause, cause);

    const woExit = yield* Effect.exit(
      Effect.flatMap(WorkOrderStore, store => store.read("wo_0")).pipe(Effect.provide(WorkOrderStore.layer(failing))),
    );

    assert.strictEqual(expectD1Failure(woExit, "work-order.read").cause, cause);
  }));
