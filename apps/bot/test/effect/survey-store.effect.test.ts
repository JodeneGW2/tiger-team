import { SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { SurveyStore, SurveyStoreError } from "../../src/stores/survey-store.ts";

const NOW = "2026-12-10T19:00:00.000Z";

const EXPIRES = "2026-12-17T19:00:00.000Z";

const GM = "100000000000000001";

const M1 = "100000000000000002";

const DM = "300000000000000001";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: ReturnType<typeof openMigratedDatabase>["d1"];
  readonly counted: CountingD1;
}>()("tiger/bot/test/SurveyStoreDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();
        database.prepare("INSERT INTO members (id, display_name, rank, joined_at, survey_optin, survey_optout) VALUES (?, 'Boss', 'gm', ?, 1, 0), (?, 'Alpha', 'raider', ?, 1, 0)")
          .run(GM, NOW, M1, NOW);
        database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(DM, GM, NOW);

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestSurveyStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => SurveyStore.layer(counted)),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestSurveyStoreLayer, { buildPerTest: true })("SurveyStore", suite => {
  suite.effect("freezes audience atomically, rolls back on trigger abort, and rejects stale rosters or missing batch", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* SurveyStore;

      yield* store.insertMonthlyDraftIfMissing({
        id: "m202612",
        period: "2026-12",
        title: "December 2026 survey",
        questionsJson: JSON.stringify([{ kind: "rating", text: "Good?" }]),
        now: NOW,
      });

      const roster = JSON.stringify([[GM, "Boss"], [M1, "Alpha"]]);

      const mismatch = yield* store.approveAndFreeze({
        id: "m202612", version: 1, gmId: GM, audience: "all",
        rosterJson: JSON.stringify([[GM, "Boss"]]), now: NOW, expiresAt: EXPIRES,
      });

      assert.strictEqual(mismatch, false);
      assert.strictEqual(database.prepare("SELECT state FROM survey_campaigns WHERE id = 'm202612'").get()?.["state"], "draft");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM survey_recipients").get()?.["n"], 0);

      database.exec(`CREATE TRIGGER fail_survey_recipient BEFORE INSERT ON survey_recipients
        BEGIN SELECT RAISE(ABORT, 'Synthetic survey batch abort'); END`);

      const aborted = yield* Effect.exit(store.approveAndFreeze({
        id: "m202612", version: 1, gmId: GM, audience: "all",
        rosterJson: roster, now: NOW, expiresAt: EXPIRES,
      }));

      expectD1Failure(aborted, "survey.approveAndFreeze");
      assert.strictEqual(database.prepare("SELECT state FROM survey_campaigns WHERE id = 'm202612'").get()?.["state"], "draft");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM survey_recipients").get()?.["n"], 0);

      database.exec("DROP TRIGGER fail_survey_recipient");

      const noBatch = { prepare: (query: string) => d1.prepare(query) };

      const missingExit = yield* Effect.exit(
        Effect.flatMap(SurveyStore, target => target.approveAndFreeze({
          id: "m202612", version: 1, gmId: GM, audience: "all",
          rosterJson: roster, now: NOW, expiresAt: EXPIRES,
        })).pipe(Effect.provide(SurveyStore.layer(noBatch))),
      );

      const failure = expectD1Failure(missingExit, "survey.approveAndFreeze");
      assert.ok(failure.cause instanceof SurveyStoreError);
      assert.strictEqual(failure.cause.message, "D1 batch is required for surveys");

      const approved = yield* store.approveAndFreeze({
        id: "m202612", version: 1, gmId: GM, audience: "all",
        rosterJson: roster, now: NOW, expiresAt: EXPIRES,
      });

      assert.strictEqual(approved, true);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM survey_recipients WHERE campaign_id = 'm202612'").get()?.["n"], 2);
    }));

  suite.effect("checks GM DM ownership, duplicate titles, and opt-out answer guards", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* SurveyStore;

      assert.strictEqual(yield* store.isGm(GM), true);
      assert.strictEqual(yield* store.isGm(M1), false);
      assert.strictEqual(yield* store.isOwnDmChannel(DM, GM), true);
      assert.strictEqual(yield* store.isOwnDmChannel(DM, M1), false);
      assert.strictEqual(yield* store.isGmDmChannel(DM, GM), true);
      assert.strictEqual(yield* store.isGmDmChannel(DM, M1), false);

      const q = JSON.stringify([{ kind: "rating", text: "Good?" }]);
      yield* store.insertOnDemandDraft({ id: "s1111111", period: "2026-12", questionsJson: q, gmId: GM, now: NOW, maxDrafts: 5 });
      database.prepare("UPDATE survey_campaigns SET title = 'Pulse', version = 2 WHERE id = 's1111111'").run();
      yield* store.insertOnDemandDraft({ id: "s2222222", period: "2026-12", questionsJson: q, gmId: GM, now: NOW, maxDrafts: 5 });
      database.prepare("UPDATE survey_campaigns SET title = 'pulse', version = 2 WHERE id = 's2222222'").run();

      const dupes = yield* store.listDuplicateTitles("2026-12");
      assert.strictEqual(dupes.length, 1);

      const roster = JSON.stringify([[GM, "Boss"], [M1, "Alpha"]]);
      assert.strictEqual(yield* store.approveAndFreeze({ id: "s1111111", version: 2, gmId: GM, audience: "all", rosterJson: roster, now: NOW, expiresAt: EXPIRES }), true);
      assert.strictEqual(yield* store.readRecipientOptOut("s1111111", M1), 0);
      assert.strictEqual(yield* store.saveAnswer({ campaignId: "s1111111", memberId: M1, answersJson: "[5]", now: NOW }), true);
      assert.strictEqual(yield* store.readAnswer("s1111111", M1), "[5]");

      database.prepare("UPDATE members SET survey_optout = 1 WHERE id = ?").run(M1);
      assert.strictEqual(yield* store.readRecipientOptOut("s1111111", M1), 1);
      assert.strictEqual(yield* store.saveAnswer({ campaignId: "s1111111", memberId: M1, answersJson: "[1]", now: NOW }), false);
    }));

  suite.effect("decodes campaign projections, returns null when missing, and rejects malformed rows", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* SurveyStore;

      assert.strictEqual(yield* store.readCampaign("missing"), null);

      const q = JSON.stringify([{ kind: "rating", text: "Good?" }]);
      yield* store.insertOnDemandDraft({ id: "s3333333", period: "2026-12", questionsJson: q, gmId: GM, now: NOW, maxDrafts: 5 });

      const one = yield* store.readCampaign("s3333333");
      assert.ok(one !== null);
      assert.strictEqual(one.id, "s3333333");
      assert.strictEqual(one.state, "draft");
      assert.strictEqual(one.audience, "all");
      assert.strictEqual(one.version, 1);

      const page = yield* store.listOnDemandPage(0);
      assert.strictEqual(page.length, 1);
      assert.strictEqual(page[0]?.id, "s3333333");

      const active = yield* store.listActiveOnDemand(0);
      assert.strictEqual(active.total, 1);
      assert.strictEqual(active.campaigns.length, 1);
      assert.strictEqual(active.campaigns[0]?.id, "s3333333");

      const emptyPage = yield* store.listActiveOnDemand(4);
      assert.strictEqual(emptyPage.total, 1);
      assert.strictEqual(emptyPage.campaigns.length, 0);

      const untouched = yield* store.listUntouchedOnDemandDraft();
      assert.strictEqual(untouched.length, 1);
      assert.strictEqual(untouched[0]?.id, "s3333333");

      database.exec("PRAGMA ignore_check_constraints = ON");
      database.prepare("UPDATE survey_campaigns SET audience = 'invalid' WHERE id = 's3333333'").run();

      expectD1Failure(yield* Effect.exit(store.readCampaign("s3333333")), "survey.readCampaign");
      expectD1Failure(yield* Effect.exit(store.listOnDemandPage(0)), "survey.listOnDemandPage");
      expectD1Failure(yield* Effect.exit(store.listActiveOnDemand(0)), "survey.listActiveOnDemand");
      expectD1Failure(yield* Effect.exit(store.listUntouchedOnDemandDraft()), "survey.listUntouchedOnDemandDraft");
    }));

  suite.effect("enforces 5-draft capacity on restore, races two restores for the last slot, and paginates active surveys", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* SurveyStore;
      const q = JSON.stringify([{ kind: "rating", text: "Good?" }]);
      const insert = database.prepare("INSERT INTO survey_campaigns (id, kind, period, title, questions, audience, state, version, created_by, created_at, updated_at, sent_at, expires_at) VALUES (?, ?, '2026-12', ?, ?, 'all', ?, 2, ?, ?, ?, ?, ?)");

      for (let i = 1; i <= 4; i += 1) insert.run(`s000000${i}`, "on_demand", `Draft ${i}`, q, "draft", GM, `2026-12-1${i}T12:00:00.000Z`, NOW, null, null);
      insert.run("s0000005", "on_demand", "Skipped A", q, "skipped", GM, "2026-12-15T12:00:00.000Z", NOW, null, null);
      insert.run("s0000006", "on_demand", "Skipped B", q, "skipped", GM, "2026-12-16T12:00:00.000Z", NOW, null, null);
      insert.run("m202612", "monthly", "December 2026 survey", q, "skipped", "bot", "2026-12-01T12:00:00.000Z", NOW, null, null);

      const [first, second] = yield* Effect.all([
        store.transitionState({ id: "s0000005", version: 2, from: "skipped", to: "draft", now: NOW, maxDrafts: 5 }),
        store.transitionState({ id: "s0000006", version: 2, from: "skipped", to: "draft", now: NOW, maxDrafts: 5 }),
      ], { concurrency: "unbounded" });

      assert.strictEqual([first, second].filter(Boolean).length, 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM survey_campaigns WHERE kind = 'on_demand' AND state = 'draft'").get()?.["n"], 5);
      assert.strictEqual(yield* store.transitionState({ id: "m202612", version: 2, from: "skipped", to: "draft", now: NOW, maxDrafts: 5 }), true);

      insert.run("s0000007", "on_demand", "Open 7", q, "open", GM, "2026-12-17T12:00:00.000Z", NOW, NOW, EXPIRES);
      const page1 = yield* store.listActiveOnDemand(0);
      const page2 = yield* store.listActiveOnDemand(4);

      assert.strictEqual(page1.total, 6);
      assert.strictEqual(page1.campaigns.length, 4);
      assert.strictEqual(page2.total, 6);
      assert.strictEqual(page2.campaigns.length, 2);
      assert.strictEqual(page1.campaigns[0]?.id, "s0000007");
    }));
});

it.effect("maps synchronous prepare failures in SurveyStore to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const exit = yield* Effect.exit(
      Effect.flatMap(SurveyStore, store => store.isGm(GM)).pipe(Effect.provide(SurveyStore.layer(failing))),
    );

    assert.strictEqual(expectD1Failure(exit, "survey.isGm").cause, cause);
  }));
