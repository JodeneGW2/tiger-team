import { SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { BountyStore, BountyStoreError } from "../../src/stores/bounty-store.ts";
import { SurveyForumStore, SurveyForumStoreError } from "../../src/stores/survey-forum-store.ts";

const NOW = "2026-12-10T19:00:00.000Z";

const LATER = "2026-12-10T19:05:00.000Z";

const M1 = "100000000000000001";

const M2 = "100000000000000002";

const M3 = "100000000000000003";

const TANK1 = "100000000000000004";

const TANK2 = "100000000000000005";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: ReturnType<typeof openMigratedDatabase>["d1"];
  readonly counted: CountingD1;
}>()("tiger/bot/test/BountySurveyForumStoreDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();
        database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Alpha', 'trial', ?), (?, 'Bravo', 'trial', ?), (?, 'Charlie', 'trial', ?), (?, 'ShieldOne', 'raider', ?), (?, 'ShieldTwo', 'raider', ?)")
          .run(M1, NOW, M2, NOW, M3, NOW, TANK1, NOW, TANK2, NOW);
        database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES (?, 1, 'brd hand of justice', 'BRD', ?), (?, 1, 'brd hand of justice', 'BRD', ?), (?, 1, 'brd hand of justice', 'BRD', ?)")
          .run(M1, NOW, M2, NOW, M3, NOW);

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => Layer.merge(BountyStore.layer(counted), SurveyForumStore.layer(counted))),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoreLayer, { buildPerTest: true })("BountyStore", suite => {
  suite.effect("rolls back createGroup, joinRun, saveProfileAndNeeds, and rejects missing batch", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* BountyStore;
      const noBatch = { prepare: (query: string) => d1.prepare(query) };

      const missingExit = yield* Effect.exit(
        Effect.flatMap(BountyStore, target => target.createGroup({
          id: "run000000001",
          needKey: "brd hand of justice",
          label: "BRD",
          channelId: "300000000000000001",
          members: [{ memberId: M1, needKey: "brd hand of justice" }],
          now: NOW,
        })).pipe(Effect.provide(BountyStore.layer(noBatch))),
      );

      const missing = expectD1Failure(missingExit, "bounty.createGroup");
      assert.ok(missing.cause instanceof BountyStoreError);
      assert.strictEqual(missing.cause.message, "D1 batch is required for the Bounty Board");

      database.exec("CREATE TRIGGER fail_bounty_member BEFORE INSERT ON bounty_run_members BEGIN SELECT RAISE(ABORT, 'Synthetic member abort'); END");

      const abortedCreate = yield* Effect.exit(store.createGroup({
        id: "run000000001",
        needKey: "brd hand of justice",
        label: "BRD",
        channelId: "300000000000000001",
        members: [
          { memberId: M1, needKey: "brd hand of justice" },
          { memberId: M2, needKey: "brd hand of justice" },
        ],
        now: NOW,
      }));

      expectD1Failure(abortedCreate, "bounty.createGroup");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bounty_runs").get()?.["n"], 0);
      database.exec("DROP TRIGGER fail_bounty_member");

      yield* store.createGroup({
        id: "run000000001",
        needKey: "brd hand of justice",
        label: "BRD",
        channelId: "300000000000000001",
        members: [
          { memberId: M1, needKey: "brd hand of justice" },
          { memberId: M2, needKey: "brd hand of justice" },
        ],
        now: NOW,
      });

      database.exec("CREATE TRIGGER fail_bounty_run_update BEFORE UPDATE ON bounty_runs BEGIN SELECT RAISE(ABORT, 'Synthetic update abort'); END");

      const abortedJoin = yield* Effect.exit(store.joinRun({
        runId: "run000000001", memberId: M3, needKey: "brd hand of justice", now: LATER,
      }));

      expectD1Failure(abortedJoin, "bounty.joinRun");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bounty_run_members WHERE run_id = 'run000000001'").get()?.["n"], 2);
      assert.strictEqual(database.prepare("SELECT revision FROM bounty_runs WHERE id = 'run000000001'").get()?.["revision"], 1);
      database.exec("DROP TRIGGER fail_bounty_run_update");

      database.exec("CREATE TRIGGER fail_bounty_need BEFORE INSERT ON bounty_needs BEGIN SELECT RAISE(ABORT, 'Synthetic need abort'); END");

      const abortedSave = yield* Effect.exit(store.saveProfileAndNeeds({
        memberId: M1,
        character: "HeroA",
        goals: [{ key: "brd hand of justice", label: "BRD", updatedAt: NOW }],
        now: NOW,
      }));

      expectD1Failure(abortedSave, "bounty.saveProfileAndNeeds");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bounty_profiles WHERE member_id = ?").get(M1)?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT revision FROM bounty_runs WHERE id = 'run000000001'").get()?.["revision"], 1);
      database.exec("DROP TRIGGER fail_bounty_need");
    }));

  suite.effect("allows only one claim per volunteer seat and rolls back drop, departure, and close batches", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* BountyStore;

      yield* store.createGroup({
        id: "run000000002",
        needKey: "brd hand of justice",
        label: "BRD",
        channelId: "300000000000000001",
        members: [
          { memberId: M1, needKey: "brd hand of justice" },
          { memberId: M2, needKey: "brd hand of justice" },
          { memberId: M3, needKey: "brd hand of justice" },
        ],
        now: NOW,
      });

      yield* store.saveProfileAndNeeds({
        memberId: M1,
        character: "HeroA",
        goals: [{ key: "brd hand of justice", label: "BRD", updatedAt: NOW }],
        now: NOW,
      });

      const [firstClaim, secondClaim] = yield* Effect.all([
        Effect.exit(store.claimSeat({ runId: "run000000002", memberId: TANK1, role: "tank", now: NOW })),
        Effect.exit(store.claimSeat({ runId: "run000000002", memberId: TANK2, role: "tank", now: NOW })),
      ], { concurrency: 2 });

      const wins = [firstClaim, secondClaim].filter(exit => Exit.isSuccess(exit) && exit.value);
      const failures = [firstClaim, secondClaim].filter(Exit.isFailure);

      assert.strictEqual(wins.length, 1);
      assert.strictEqual(failures.length, 1);

      const loser = failures[0];
      assert.ok(loser !== undefined);
      expectD1Failure(loser, "bounty.claimSeat");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bounty_run_members WHERE run_id = 'run000000002' AND role = 'tank' AND ended_at IS NULL").get()?.["n"], 1);
      assert.strictEqual(database.prepare("SELECT revision FROM bounty_runs WHERE id = 'run000000002'").get()?.["revision"], 3);

      database.exec("CREATE TRIGGER fail_run_rev BEFORE UPDATE ON bounty_runs BEGIN SELECT RAISE(ABORT, 'Synthetic rev abort'); END");

      const abortedDrop = yield* Effect.exit(store.dropRecruitFromRun("run000000002", M3, LATER));
      expectD1Failure(abortedDrop, "bounty.dropRecruitFromRun");
      assert.strictEqual(database.prepare("SELECT ended_at FROM bounty_run_members WHERE run_id = 'run000000002' AND member_id = ?").get(M3)?.["ended_at"], null);

      database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(LATER, M3);
      const abortedDepart = yield* Effect.exit(store.releaseDeparturesFromRun("run000000002", LATER, 2));
      expectD1Failure(abortedDepart, "bounty.releaseDeparturesFromRun");
      assert.strictEqual(database.prepare("SELECT ended_at FROM bounty_run_members WHERE run_id = 'run000000002' AND member_id = ?").get(M3)?.["ended_at"], null);

      const abortedClose = yield* Effect.exit(store.closeRun({ id: "run000000002", state: "done", now: LATER, clearGoals: true }));
      expectD1Failure(abortedClose, "bounty.closeRun");
      assert.strictEqual(database.prepare("SELECT state FROM bounty_runs WHERE id = 'run000000002'").get()?.["state"], "open");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bounty_needs WHERE member_id = ?").get(M1)?.["n"], 1);
      database.exec("DROP TRIGGER fail_run_rev");

      const closed = yield* store.closeRun({ id: "run000000002", state: "done", now: LATER, clearGoals: true });
      assert.strictEqual(closed, true);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bounty_needs WHERE member_id = ?").get(M1)?.["n"], 0);

      const lateClaim = yield* store.claimSeat({ runId: "run000000002", memberId: TANK2, role: "healer", now: LATER });
      assert.strictEqual(lateClaim, false);
      assert.strictEqual(database.prepare("SELECT revision FROM bounty_runs WHERE id = 'run000000002'").get()?.["revision"], 4);
    }));
});

layer(TestStoreLayer, { buildPerTest: true })("SurveyForumStore", suite => {
  suite.effect("resets deleted threads atomically, checks claim token, and rejects missing batch", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* SurveyForumStore;
      const noBatch = { prepare: (query: string) => d1.prepare(query) };

      database.prepare("INSERT INTO survey_forum_threads (key, forum_id, thread_id, create_started, claim_token, claim_until) VALUES ('bounty', '300000000000000002', '800000000000000001', 1, 'tok-1', ?)")
        .run(LATER);
      database.prepare("INSERT INTO survey_forum_pages (key, page, message_id, content_hash) VALUES ('bounty', 0, '800000000000000001', 'h0')")
        .run();

      const missingExit = yield* Effect.exit(
        Effect.flatMap(SurveyForumStore, target => target.resetDeletedThread("bounty", "800000000000000001", "tok-1"))
          .pipe(Effect.provide(SurveyForumStore.layer(noBatch))),
      );

      const missing = expectD1Failure(missingExit, "survey-forum.resetDeletedThread");
      assert.ok(missing.cause instanceof SurveyForumStoreError);
      assert.strictEqual(missing.cause.message, "Board recovery requires a D1 batch");

      const wrongToken = yield* store.resetDeletedThread("bounty", "800000000000000001", "tok-other");
      assert.strictEqual(wrongToken, false);
      assert.strictEqual(database.prepare("SELECT thread_id FROM survey_forum_threads WHERE key = 'bounty'").get()?.["thread_id"], "800000000000000001");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM survey_forum_pages WHERE key = 'bounty'").get()?.["n"], 1);

      database.exec("CREATE TRIGGER fail_page_delete BEFORE DELETE ON survey_forum_pages BEGIN SELECT RAISE(ABORT, 'Synthetic page delete abort'); END");

      const abortedReset = yield* Effect.exit(store.resetDeletedThread("bounty", "800000000000000001", "tok-1"));
      expectD1Failure(abortedReset, "survey-forum.resetDeletedThread");
      assert.strictEqual(database.prepare("SELECT thread_id FROM survey_forum_threads WHERE key = 'bounty'").get()?.["thread_id"], "800000000000000001");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM survey_forum_pages WHERE key = 'bounty'").get()?.["n"], 1);
      database.exec("DROP TRIGGER fail_page_delete");

      const reset = yield* store.resetDeletedThread("bounty", "800000000000000001", "tok-1");
      assert.strictEqual(reset, true);
      assert.strictEqual(database.prepare("SELECT thread_id FROM survey_forum_threads WHERE key = 'bounty'").get()?.["thread_id"], null);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM survey_forum_pages WHERE key = 'bounty'").get()?.["n"], 0);
    }));

  suite.effect("decodes thread and page projections, returns null when missing, and rejects malformed rows", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* SurveyForumStore;

      assert.strictEqual(yield* store.readThread("missing"), null);

      database.prepare("INSERT INTO survey_forum_threads (key, forum_id, thread_id, create_started) VALUES ('survey:2026-12', '300000000000000002', '800000000000000001', 1)")
        .run();
      database.prepare("INSERT INTO survey_forum_pages (key, page, message_id, content_hash) VALUES ('survey:2026-12', 0, '800000000000000001', 'h0')")
        .run();

      const thread = yield* store.readThread("survey:2026-12");
      assert.deepStrictEqual(thread, {
        forum_id: "300000000000000002",
        thread_id: "800000000000000001",
        create_started: 1,
      });

      const pages = yield* store.listPages("survey:2026-12");
      assert.deepStrictEqual(pages, [{
        page: 0,
        message_id: "800000000000000001",
        content_hash: "h0",
      }]);

      database.prepare("UPDATE survey_forum_threads SET forum_id = 'not-a-snowflake' WHERE key = 'survey:2026-12'").run();
      database.prepare("UPDATE survey_forum_pages SET message_id = 'not-a-snowflake' WHERE key = 'survey:2026-12'").run();

      expectD1Failure(yield* Effect.exit(store.readThread("survey:2026-12")), "survey-forum.readThread");
      expectD1Failure(yield* Effect.exit(store.listPages("survey:2026-12")), "survey-forum.listPages");
    }));
});

it.effect("maps synchronous prepare failures in BountyStore and SurveyForumStore to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const bountyExit = yield* Effect.exit(
      Effect.flatMap(BountyStore, store => store.readRunState("r1")).pipe(Effect.provide(BountyStore.layer(failing))),
    );

    const forumExit = yield* Effect.exit(
      Effect.flatMap(SurveyForumStore, store => store.readThread("bounty")).pipe(Effect.provide(SurveyForumStore.layer(failing))),
    );

    assert.strictEqual(expectD1Failure(bountyExit, "bounty.readRunState").cause, cause);
    assert.strictEqual(expectD1Failure(forumExit, "survey-forum.readThread").cause, cause);
  }));
