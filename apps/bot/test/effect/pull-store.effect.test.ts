import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { PostOnceStore } from "../../src/stores/post-once-store.ts";
import { PullStore } from "../../src/stores/pull-store.ts";
import { SettingsStore } from "../../src/stores/settings-store.ts";

const NOW = "2026-12-14T02:30:00.000Z";

const CODE = "AbCdEfGh12345678";

layer(TestStoresLayer, { buildPerTest: true })("PullStore", suite => {
  suite.effect("manages watches, member groups, and raid/member pull lifecycles separately", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const pulls = yield* PullStore;
      const settings = yield* SettingsStore;

      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-14T02:00:00Z', '2026-12-14T04:00:00Z', 'Hyjal Summit', 20, 'open')").run();
      database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at, ends_at, publish_at, indexed_version) VALUES ('ev-1', '300000000000000001', '2026-12-14T02:00:00Z', 'published', '2026-12-01T00:00:00Z', '2026-12-14T04:00:00Z', NULL, 1)").run();

      yield* settings.upsertByActor("live_pull_analysis", "off", NOW, "400000000000000001");
      assert.strictEqual(yield* settings.read("live_pull_analysis"), "off");

      const eventIds = yield* pulls.listActiveMemberEventIds(NOW, 50);
      assert.deepStrictEqual(eventIds, ["ev-1"]);

      yield* pulls.upsertMemberGroup("ev-1", "Friday Kara", NOW);
      const memberGroup = yield* pulls.readGroup({ scope: "member", id: "ev-1" });
      assert.strictEqual(memberGroup?.instance, "Friday Kara");

      const raidGroup = yield* pulls.readGroup({ scope: "raid", id: 1 });
      assert.strictEqual(raidGroup?.instance, "Hyjal Summit");

      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, held_until) VALUES (2, '2026-12-14T02:00:00Z', '2026-12-14T04:00:00Z', 'Held Raid', 20, 'planned', '2026-12-14T01:00:00Z')").run();
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, held_until) VALUES (3, '2026-12-14T02:00:00Z', '2026-12-14T04:00:00Z', 'Cancelled Raid', 20, 'cancelled', NULL)").run();
      assert.strictEqual(yield* pulls.readGroup({ scope: "raid", id: 2 }), null);
      assert.strictEqual(yield* pulls.readGroup({ scope: "raid", id: 3 }), null);
      assert.strictEqual((yield* pulls.readGroup({ scope: "member", id: "ev-1" }))?.instance, "Friday Kara");

      const candidates = yield* pulls.listGroupsInTime(NOW, null);
      assert.strictEqual(candidates.length, 2);

      yield* pulls.upsertWatch("raid", "1", CODE, NOW);
      assert.strictEqual((yield* pulls.listFreshWatches("2026-12-14T02:20:00.000Z")).length, 1);
      assert.strictEqual((yield* pulls.findWatchOwner(CODE))?.group_id, "1");

      yield* pulls.updateWatchEvidence("raid", "1", "2026-12-14T02:31:00.000Z");
      assert.strictEqual((yield* pulls.listWatchEvidence())[0]?.evidence_at, "2026-12-14T02:31:00.000Z");

      const first = yield* pulls.insertPull({ ref: { scope: "raid", id: 1 }, reportCode: CODE, fight: 2, boss: "Rage", pullNumber: 1, state: "queued", reason: null, now: NOW });
      const dup = yield* pulls.insertPull({ ref: { scope: "raid", id: 1 }, reportCode: CODE, fight: 2, boss: "Rage", pullNumber: 1, state: "queued", reason: null, now: NOW });
      assert.strictEqual(first, true);
      assert.strictEqual(dup, false);

      const memberInsert = yield* pulls.insertPull({ ref: { scope: "member", id: "ev-1" }, reportCode: "OtherCode1234567", fight: 1, boss: "Attumen", pullNumber: 1, state: "queued", reason: null, now: NOW });
      assert.strictEqual(memberInsert, true);
      assert.deepStrictEqual(yield* pulls.listKnownFights("raid", CODE), [2]);
      assert.deepStrictEqual(yield* pulls.listKnownFights("member", "OtherCode1234567"), [1]);

      assert.strictEqual(yield* pulls.startPull("raid", CODE, 2, NOW), true);
      yield* pulls.savePullAnalysis("raid", CODE, 2, "analysis");
      yield* pulls.savePullMessageRef("raid", CODE, 2, "1:2");
      yield* pulls.markPullPosted("raid", CODE, 2, NOW);
      assert.strictEqual(yield* pulls.failPull("raid", CODE, 2, "stalled", NOW), false);
      assert.strictEqual(yield* pulls.startPull("raid", CODE, 2, NOW), false);
      yield* pulls.skipPull("raid", CODE, 2, "no_raid", NOW, { id: "job-1", lease: 1 });

      const posted = yield* pulls.readPull("raid", CODE, 2);
      assert.strictEqual(posted?.state, "posted");
      assert.strictEqual(posted?.analysis, "analysis");
      assert.strictEqual(posted?.message_ref, "1:2");

      yield* pulls.saveFightState({ ref: { scope: "raid", id: 1 }, threadName: "Hyjal · #1", now: NOW, fightsEndAt: NOW, fightLive: false });
      yield* pulls.dropWatch("raid", "1");
      assert.strictEqual((yield* pulls.listWatches()).length, 0);

      yield* pulls.deactivateMemberGroup("ev-1");
      assert.strictEqual((yield* pulls.listGroupsInTime(NOW, { scope: "member", id: "ev-1" })).length, 0);

      const fault = new SyntheticFault({ stage: "prepare" });
      const syncExit = yield* Effect.exit(Effect.flatMap(PullStore, store => store.listWatches()).pipe(Effect.provide(PullStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncExit, "pull.listWatches").cause, fault);
    }));

  suite.effect("skips a pull only for the live job attempt", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const pulls = yield* PullStore;
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-14T02:00:00Z', '2026-12-14T04:00:00Z', 'Hyjal Summit', 20, 'open')").run();
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, attempt_base, created_at, updated_at) VALUES ('job-live', 'job-live', 'live_pull_analysis', '{}', 'running', 2, 1, ?, ?)").run(NOW, NOW);

      for (const [index, reason] of ["off", "no_raid"].entries()) {
        const fight = index + 1;
        yield* pulls.insertPull({ ref: { scope: "raid", id: 1 }, reportCode: CODE, fight, boss: "Rage", pullNumber: fight, state: "queued", reason: null, now: NOW });

        yield* pulls.skipPull("raid", CODE, fight, reason, NOW, { id: "job-live", lease: 2 });
        assert.strictEqual((yield* pulls.readPull("raid", CODE, fight))?.state, "queued", `old attempt ${reason}`);

        yield* pulls.skipPull("raid", CODE, fight, reason, NOW, { id: "job-other", lease: 3 });
        assert.strictEqual((yield* pulls.readPull("raid", CODE, fight))?.state, "queued", `other job ${reason}`);

        yield* pulls.skipPull("raid", CODE, fight, reason, NOW, { id: "job-live", lease: 3 });
        assert.strictEqual((yield* pulls.readPull("raid", CODE, fight))?.state, "skipped", `live attempt ${reason}`);
        assert.strictEqual(database.prepare("SELECT reason FROM live_pulls WHERE report_code = ? AND fight = ?").get(CODE, fight)?.["reason"], reason);
      }
    }));

  suite.effect("manages night threads, summaries, reactions, and wildcard post-once cleanup", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const pulls = yield* PullStore;
      const postOnce = yield* PostOnceStore;

      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (1, '2026-12-14T02:00:00Z', '2026-12-14T04:00:00Z', 'Hyjal Summit', 'Onyx', 20, 'done')").run();
      assert.strictEqual(yield* pulls.readRaidCrewTitle(1), "Onyx");

      yield* pulls.insertPull({ ref: { scope: "raid", id: 1 }, reportCode: CODE, fight: 2, boss: "Rage", pullNumber: 1, state: "queued", reason: null, now: NOW });
      yield* pulls.startPull("raid", CODE, 2, NOW);
      yield* pulls.savePullAnalysis("raid", CODE, 2, "header\nbody\nfooter");
      yield* pulls.savePullMessageRef("raid", CODE, 2, "900:901");
      yield* pulls.markPullPosted("raid", CODE, 2, NOW);
      yield* pulls.savePullReactions("raid", CODE, 2, 4, 1);

      const reactionRow = database.prepare("SELECT up, down FROM live_pulls WHERE report_code = ? AND fight = 2").get(CODE);
      assert.strictEqual(reactionRow?.["up"], 4);
      assert.strictEqual(reactionRow?.["down"], 1);
      assert.strictEqual(yield* pulls.readFirstPullReportCode({ scope: "raid", id: 1 }), CODE);

      assert.strictEqual(yield* pulls.claimNightForumThread({ scope: "raid", id: 1 }, "Hyjal · #1", NOW, null), true);
      assert.strictEqual(yield* pulls.claimNightForumThread({ scope: "raid", id: 1 }, "Hyjal · #1", NOW, null), false);

      yield* pulls.saveNightForumThread({ scope: "raid", id: 1 }, "900", "Hyjal · #1", NOW);
      assert.strictEqual(yield* pulls.readNightThreadId({ scope: "raid", id: 1 }), "900");

      yield* pulls.saveFightState({ ref: { scope: "raid", id: 1 }, threadName: "Hyjal · #1", now: NOW, fightsEndAt: "2026-12-14T02:35:00.000Z", fightLive: false });

      const due = yield* pulls.listDueNights("raid", {
        now: "2026-12-14T04:05:00.000Z",
        minEndAt: "2026-12-13T16:05:00.000Z",
        maxFightsEndAt: "2026-12-14T03:35:00.000Z",
        freshWatchCutoff: "2026-12-14T03:55:00.000Z",
      });

      assert.strictEqual(due.length, 1);

      yield* pulls.queueNightSummary({ scope: "raid", id: 1 }, "2026-12-14T04:05:00.000Z");
      assert.deepStrictEqual(yield* pulls.listStalledNightIds("raid", "2026-12-14T04:40:00.000Z"), [1]);

      yield* pulls.startNight({ scope: "raid", id: 1 }, "2026-12-14T04:06:00.000Z");
      yield* pulls.saveNightSummary({ scope: "raid", id: 1 }, "summary");
      yield* pulls.saveNightSummaryRef({ scope: "raid", id: 1 }, "900:902");
      assert.strictEqual(yield* pulls.readNightSummaryRef({ scope: "raid", id: 1 }), "900:902");
      yield* pulls.markNightPosted({ scope: "raid", id: 1 }, "2026-12-14T04:07:00.000Z");
      assert.strictEqual(yield* pulls.failNight({ scope: "raid", id: 1 }, "2026-12-14T04:08:00.000Z"), false);

      const night = yield* pulls.readNight({ scope: "raid", id: 1 });
      assert.strictEqual(night?.summary_state, "posted");

      database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('k#*', '*', 'legacy', ?)").run(NOW);
      database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('k#*', '900', 'attempt', ?)").run(NOW);
      yield* postOnce.clearWildcardAttempt("k#*");
      assert.strictEqual(yield* postOnce.hasAttempt("k#*"), true);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'k#*' AND channel_id = '*'").get()?.["n"], 0);
    }));
});
