import { SyntheticFault, expectFailure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { ApplicationStore } from "../../src/stores/application-store.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { TrialStore, TrialStoreError } from "../../src/stores/trial-store.ts";

const NOW = "2026-09-18T12:00:00.000Z";

const SYS = { member_id: "review-automation" } as const;

const REC = { member_id: "recruiter" } as const;

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: D1Database;
  readonly counted: CountingD1;
}>()("tiger/bot/test/TrialTestDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();
        database.exec(`
          INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
            ('recruiter', 'Rec', 'officer', '["recruitment"]', '${NOW}'),
            ('trial', 'Trial', 'trial', '[]', '${NOW}');
          INSERT INTO applications (discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, thread_id) VALUES
            ('trial', 'trial', '{}', 'f', 'fallback', 'v', 'accepted', '${NOW}', '700000000000000001'),
            ('trial', 'trial', '{}', 'f', 'fallback', 'v', 'accepted', '2026-09-19T12:00:00.000Z', '700000000000000002');
        `);

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer)("TrialStore", it => {
  it.effect("keeps all four batches atomic on last-statement abort and preserves batch count", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* TrialStore;
      const apps = yield* ApplicationStore;

      const thread = yield* apps.readApplicantThreadId("trial");
      assert.strictEqual(thread, "700000000000000002");
      assert.isNull(yield* apps.readApplicantThreadId("missing"));

      const opened = yield* store.openTrialReview(REC, { targetId: "trial", now: NOW });
      assert.strictEqual(opened.outcome, "opened");

      if (opened.outcome !== "opened") return;
      const reviewId = opened.review.id;

      yield* store.createTrialScoreAction(REC, { reviewId, reference: "score-abort-1", now: NOW });
      database.exec("CREATE TRIGGER abort_score_action BEFORE UPDATE ON review_command_actions BEGIN SELECT RAISE(ABORT, 'boom-score'); END;");

      const scoreAbort = yield* Effect.exit(
        store.saveTrialScore(REC, {
          reviewId,
          reference: "score-abort-1",
          preparation: 3,
          execution: 3,
          communication: 3,
          reliability: 3,
          rationale: "ok",
          now: NOW,
        }),
      );

      assert.isTrue(Exit.isFailure(scoreAbort));
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM trial_review_scores").get()?.["n"], 0);
      assert.isNull(database.prepare("SELECT consumed_at FROM review_command_actions WHERE reference = 'score-abort-1'").get()?.["consumed_at"]);
      database.exec("DROP TRIGGER abort_score_action;");

      const scoreBefore = counted.counts();

      const saved = yield* store.saveTrialScore(REC, {
        reviewId,
        reference: "score-abort-1",
        preparation: 3,
        execution: 3,
        communication: 3,
        reliability: 3,
        rationale: "ok",
        now: NOW,
      });

      assert.strictEqual(saved, "saved");
      assert.strictEqual(counted.counts().batches - scoreBefore.batches, 1);

      yield* store.setTrialThread(REC, { reviewId, threadId: "800000000000000001", now: NOW });
      yield* store.createTrialDecisionAction(REC, { reviewId, reference: "dec-abort-1", decision: "raider", now: NOW });
      database.exec("CREATE TRIGGER abort_decide_action BEFORE UPDATE ON review_command_actions BEGIN SELECT RAISE(ABORT, 'boom-decide'); END;");

      const decideAbort = yield* Effect.exit(
        store.decideTrial(REC, { reviewId, reference: "dec-abort-1", decision: "raider", now: NOW }),
      );

      assert.isTrue(Exit.isFailure(decideAbort));
      assert.strictEqual(database.prepare("SELECT status FROM trial_reviews WHERE id = ?").get(reviewId)?.["status"], "open");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM review_role_deliveries").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT rank FROM members WHERE id = 'trial'").get()?.["rank"], "trial");
      database.exec("DROP TRIGGER abort_decide_action;");

      const decideBefore = counted.counts();
      const decided = yield* store.decideTrial(REC, { reviewId, reference: "dec-abort-1", decision: "raider", now: NOW });
      assert.strictEqual(decided, "decided");
      assert.strictEqual(counted.counts().batches - decideBefore.batches, 1);

      database.exec("CREATE TRIGGER abort_notice_alert BEFORE UPDATE ON trial_reviews BEGIN SELECT RAISE(ABORT, 'boom-notice'); END;");

      const noticeAbort = yield* Effect.exit(
        store.recordDecisionNoticeAlert(SYS, { reviewId, key: "notice-key-1", line: "notice alert", now: NOW }),
      );

      assert.isTrue(Exit.isFailure(noticeAbort));
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = 'notice-key-1'").get()?.["n"], 0);
      assert.isNull(database.prepare("SELECT decision_notice_alerted_at FROM trial_reviews WHERE id = ?").get(reviewId)?.["decision_notice_alerted_at"]);
      database.exec("DROP TRIGGER abort_notice_alert;");

      const noticeBefore = counted.counts();
      const noticeAlerted = yield* store.recordDecisionNoticeAlert(SYS, { reviewId, key: "notice-key-1", line: "notice alert", now: NOW });
      assert.isTrue(noticeAlerted);
      assert.strictEqual(counted.counts().batches - noticeBefore.batches, 1);

      for (let i = 0; i < 5; i += 1) {
        yield* store.recordRoleDeliveryFailure(SYS, { reviewId, memberId: "trial", reason: "err", now: NOW });
      }

      database.exec("CREATE TRIGGER abort_role_alert BEFORE UPDATE ON review_role_deliveries BEGIN SELECT RAISE(ABORT, 'boom-role'); END;");

      const roleAbort = yield* Effect.exit(
        store.recordRoleDeliveryAlert(SYS, { reviewId, memberId: "trial", key: "role-key-1", line: "role alert", now: NOW }),
      );

      assert.isTrue(Exit.isFailure(roleAbort));
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = 'role-key-1'").get()?.["n"], 0);
      assert.isNull(database.prepare("SELECT alerted_at FROM review_role_deliveries WHERE trial_review_id = ?").get(reviewId)?.["alerted_at"]);
      database.exec("DROP TRIGGER abort_role_alert;");

      const roleBefore = counted.counts();
      const roleAlerted = yield* store.recordRoleDeliveryAlert(SYS, { reviewId, memberId: "trial", key: "role-key-1", line: "role alert", now: NOW });
      assert.isTrue(roleAlerted);
      assert.strictEqual(counted.counts().batches - roleBefore.batches, 1);
    }),
  );

  it.effect("maps missing batch and synchronous prepare throws to D1Failed", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const noBatchDb: D1Database = { prepare: query => d1.prepare(query) };

      const missingBatch = yield* Effect.exit(
        Effect.flatMap(TrialStore, store =>
          store.recordRoleDeliveryAlert(SYS, { reviewId: 1, memberId: "trial", key: "k", line: "l", now: NOW }),
        ).pipe(Effect.provide(TrialStore.layer(noBatchDb))),
      );

      const batchErr = expectFailure(missingBatch);
      assert.isTrue(batchErr instanceof D1Failed);
      assert.isTrue(batchErr.cause instanceof TrialStoreError);

      const fault = new SyntheticFault({ stage: "prepare" });
      const throwingDb: D1Database = { prepare() { throw fault; } };

      const syncThrow = yield* Effect.exit(
        Effect.flatMap(TrialStore, store => store.openTrialReview({ member_id: "400000000000000001" }, { targetId: "400000000000000002", now: NOW })).pipe(
          Effect.provide(TrialStore.layer(throwingDb)),
        ),
      );

      const syncErr = expectFailure(syncThrow);
      assert.isTrue(syncErr instanceof D1Failed);
      assert.strictEqual(syncErr.cause, fault);
    }),
  );
});
