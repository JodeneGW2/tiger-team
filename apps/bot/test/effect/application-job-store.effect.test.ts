import { TestDatabase, TestStoresLayer, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ApplicationJobStore } from "../../src/stores/application-job-store.ts";

const NOW = "2026-12-13T16:00:00.000Z";

layer(TestStoresLayer, { buildPerTest: true })("ApplicationJobStore", suite => {
  suite.effect("inserts questions, updates check state, reads job refs, promotes trials, and lists maintenance queues", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* ApplicationJobStore;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('u1', 'U1', 'trial', '[]', ?)").run(NOW);
      database.prepare("INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, thread_id, review_thread_id, card_id) VALUES (1, 'u1', 'U1', '{}', 'Q?', 'fallback', '2026-09-17', 'open', ?, 'th1', 'rth1', 'c1')").run(NOW);
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at) VALUES ('j1', 'application:1:thread-actions', 'application_thread_actions', '{}', 'done', 1, 'rth1:m1', ?, ?)").run(NOW, NOW);

      assert.strictEqual(yield* store.readJobResultRef("application:1:thread-actions"), "rth1:m1");
      assert.strictEqual(yield* store.readJobResultRef("application:1:thread-actions"), "rth1:m1");
      assert.strictEqual(yield* store.readJobResultRef("missing"), undefined);

      yield* store.insertQuestion({
        applicationId: 1,
        jobKey: "application:1:ask:1",
        askedBy: "rev",
        question: "Why?",
        askedAt: NOW,
      });

      yield* store.setQuestionMessageId("msg1", "application:1:ask:1");
      const open = yield* store.listOpenQuestions("2026-12-01T00:00:00.000Z");
      assert.strictEqual(open.length, 1);
      const firstId = open[0]?.id ?? 0;
      yield* store.markQuestionsChecked(NOW, JSON.stringify([firstId]));
      assert.strictEqual((yield* store.readQuestionTiming(firstId, 1))?.asked_at, NOW);
      assert.strictEqual((yield* store.listAnsweredQuestions(1, JSON.stringify([firstId]))).length, 1);

      const info = yield* store.readMemberRoleInfo("u1");
      assert.strictEqual(info?.rank, "trial");
      yield* store.promoteTrialToOfficer('["raid_lead"]', "u1");
      assert.strictEqual((yield* store.readMemberRoleInfo("u1"))?.rank, "officer");

      assert.strictEqual((yield* store.listUnnamedThreads()).length, 1);
      assert.strictEqual((yield* store.listPendingThreadActions()).length, 0);
      assert.strictEqual((yield* store.listPendingThreadStaff()).length, 1);
      assert.strictEqual((yield* store.listPendingFiledApplicantThreads()).length, 0);
      assert.strictEqual((yield* store.listPendingThreadExtras()).length, 1);
      assert.strictEqual((yield* store.listPendingArchiveButtons("no-scores")).length, 1);
      assert.strictEqual((yield* store.listPendingAcceptedSetup()).length, 0);
      assert.strictEqual((yield* store.listPendingAnswerNotices({ now: NOW, staleAfterMs: 900_000, maxAttempts: 5, windowCutoff: NOW })).length, 0);
      assert.strictEqual((yield* store.listWaitingReminders(NOW, NOW)).length, 1);
      assert.strictEqual((yield* store.listReviewReminders(NOW)).length, 1);

      const fault = new SyntheticFault({ stage: "prepare" });
      const syncExit = yield* Effect.exit(Effect.flatMap(ApplicationJobStore, s => s.listUnnamedThreads()).pipe(Effect.provide(ApplicationJobStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncExit, "application-job.listUnnamedThreads").cause, fault);
    }));
});
