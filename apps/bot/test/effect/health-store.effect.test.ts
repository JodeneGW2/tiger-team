import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure, measureEffect } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { D1Database, D1Result } from "@tiger/core/d1-types";
import { HealthStore } from "../../src/stores/health-store.ts";

const NOW = "2026-12-13T15:30:00.000Z";

layer(TestStoresLayer, { buildPerTest: true })("HealthStore", suite => {
  suite.effect("runs health check and digest reads and stale limits", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* HealthStore;

      database.prepare(`INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at)
        VALUES (1, '500000000000000001', 'Applicant', '{}', 'Q?', 'fallback', 'v1', 'open', '2026-12-13T15:00:00.000Z')`).run();
      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('a', 'Alpha', 'raider', ?), ('b', 'Beta', 'raider', ?)").run(NOW, NOW);
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (1, '2026-12-14T02:00:00.000Z', '2026-12-14T04:00:00.000Z', 'Hyjal', 'Hyjal', 20, 'planned')").run();
      database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, 'a', 'in', ?), (1, 'b', 'reserve', ?)").run(NOW, NOW);
      database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('b', '2026-12-13', '2026-12-13', 'work', ?)").run(NOW);
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('jf', 'kf', 'x', '{}', 'failed', 1, ?, '2026-12-13T15:27:00.000Z')").run(NOW);
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('jm', 'km', 'x', '{}', 'failed', 1, ?, '2026-12-13T10:00:00.000Z')").run(NOW);
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('js', 'ks', 'x', '{}', 'running', 1, ?, '2026-12-13T14:00:00.000Z')").run(NOW);
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('jw', 'kw', 'addon_settlement', '{\"wake_at\":\"2026-12-13T16:00:00.000Z\"}', 'enqueued', 1, ?, '2026-12-13T14:00:00.000Z')").run(NOW);

      const cards = yield* store.readMissingCards("2026-12-13T15:20:00.000Z");
      assert.deepStrictEqual(cards, [{ application_id: 1 }]);

      const drafts = yield* store.readMissingDrafts("2026-12-13T15:15:00.000Z", "2026-12-12T15:30:00.000Z");
      assert.deepStrictEqual(drafts, [{ application_id: 1 }]);

      const failed = yield* store.readFailedJobs("2026-12-13T15:25:00.000Z");
      assert.deepStrictEqual(failed, [{ kind: "x", job_key: "kf", attempts: 1 }]);

      const stuck = yield* store.readStuckJobs("2026-12-13T15:00:00.000Z");
      assert.deepStrictEqual(stuck, [{ kind: "x", job_key: "ks", state: "running", attempts: 1 }]);

      const missed = yield* store.readMissedFailedJobs("2026-12-06T15:30:00.000Z", "2026-12-13T15:25:00.000Z");
      assert.deepStrictEqual(missed, [{ kind: "x", job_key: "km", attempts: 1 }]);

      const summary = yield* store.readDigestSummary(NOW);
      assert.strictEqual(summary.oldestApplicationAt, "2026-12-13T15:00:00.000Z");
      assert.deepStrictEqual(summary.nextRaid, { id: 1, title: "Hyjal", starts_at: "2026-12-14T02:00:00.000Z" });

      const raidCounts = yield* store.readNextRaidCounts(1, "2026-12-13");
      assert.deepStrictEqual(raidCounts, { signedUp: 1, reserves: 1, absent: 1 });

      const digestCounts = yield* store.readDigestCounts("2026-12-12T15:30:00.000Z", "2026-12-13T15:15:00.000Z");
      assert.deepStrictEqual(digestCounts, {
        applicationsOpen: 1,
        rosterProposals: 0,
        trialReviews: 0,
        returnedMembers: 0,
        failedJobs: 2,
        stuckJobs: 1,
      });

      const { counted } = yield* TestDatabase;

      const snapshotRun = yield* measureEffect(counted, store.readHealthCheckSnapshot({
        cardBefore: "2026-12-13T15:20:00.000Z",
        draftBefore: "2026-12-13T15:15:00.000Z",
        draftSince: "2026-12-12T15:30:00.000Z",
        failedSince: "2026-12-13T15:25:00.000Z",
        stuckBefore: "2026-12-13T15:00:00.000Z",
        missedSince: "2026-12-06T15:30:00.000Z",
      }));

      assert.deepStrictEqual(snapshotRun.counts, { statements: 5, batches: 1 });
      assert.deepStrictEqual(snapshotRun.value, {
        missingCards: cards,
        missingDrafts: drafts,
        failedJobs: failed,
        stuckJobs: stuck,
        missedFailedJobs: missed,
      });

      const digestSummaryRun = yield* measureEffect(counted, store.readDigestSummary(NOW));
      assert.deepStrictEqual(digestSummaryRun.counts, { statements: 2, batches: 1 });
      assert.deepStrictEqual(digestSummaryRun.value, summary);

      const raidCountsRun = yield* measureEffect(counted, store.readNextRaidCounts(1, "2026-12-13"));
      assert.deepStrictEqual(raidCountsRun.counts, { statements: 1, batches: 0 });
      assert.deepStrictEqual(raidCountsRun.value, raidCounts);

      const digestCountsRun = yield* measureEffect(counted, store.readDigestCounts("2026-12-12T15:30:00.000Z", "2026-12-13T15:15:00.000Z"));
      assert.deepStrictEqual(digestCountsRun.counts, { statements: 1, batches: 0 });
      assert.deepStrictEqual(digestCountsRun.value, digestCounts);
    }));

  suite.effect("maps sync prepare failures to D1Failed", () =>
    Effect.gen(function* () {
      const fault = new SyntheticFault({ stage: "prepare" });

      const exit = yield* Effect.exit(
        Effect.flatMap(HealthStore, store => store.readMissingCards(NOW)).pipe(
          Effect.provide(HealthStore.layer({ prepare() { throw fault; } })),
        ),
      );

      assert.strictEqual(expectD1Failure(exit, "health.readMissingCards").cause, fault);
    }));

  suite.effect("rejects truncated, failed, or non-array D1 batch results in readHealthCheckSnapshot and readDigestSummary", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const rawBatch = d1.batch;
      assert.ok(rawBatch);

      const snapshotInput = {
        cardBefore: "2026-12-13T15:20:00.000Z",
        draftBefore: "2026-12-13T15:15:00.000Z",
        draftSince: "2026-12-12T15:30:00.000Z",
        failedSince: "2026-12-13T15:25:00.000Z",
        stuckBefore: "2026-12-13T15:00:00.000Z",
        missedSince: "2026-12-06T15:30:00.000Z",
      };

      const badBatchDb = (transform: (results: readonly D1Result[]) => readonly unknown[]): D1Database => ({
        prepare: query => d1.prepare(query),
        batch: async statements => JSON.parse(JSON.stringify(transform(await rawBatch.call(d1, statements)))),
      });

      const snapshotCases: readonly (readonly [string, (results: readonly D1Result[]) => readonly unknown[]])[] = [
        ["truncated", results => results.slice(0, 2)],
        ["success:false", results => results.map((entry, index) => (index === 2 ? { success: false, results: [], meta: entry.meta } : entry))],
        ["success:missing", results => results.map((entry, index) => (index === 2 ? { results: [], meta: entry.meta } : entry))],
        ["success:null", results => results.map((entry, index) => (index === 2 ? { success: null, results: [], meta: entry.meta } : entry))],
        ["success:string-false", results => results.map((entry, index) => (index === 2 ? { success: "false", results: [], meta: entry.meta } : entry))],
        ["missing-results", results => results.map((entry, index) => (index === 1 ? { success: true, meta: entry.meta } : entry))],
      ];

      for (const [_label, transform] of snapshotCases) {
        const exit = yield* Effect.exit(
          Effect.flatMap(HealthStore, store => store.readHealthCheckSnapshot(snapshotInput)).pipe(
            Effect.provide(HealthStore.layer(badBatchDb(transform))),
          ),
        );

        expectD1Failure(exit, "health.readHealthCheckSnapshot");
      }

      const digestCases: readonly (readonly [string, (results: readonly D1Result[]) => readonly unknown[]])[] = [
        ["truncated", results => results.slice(0, 1)],
        ["success:false", results => results.map((entry, index) => (index === 1 ? { success: false, results: [], meta: entry.meta } : entry))],
        ["success:missing", results => results.map((entry, index) => (index === 1 ? { results: [], meta: entry.meta } : entry))],
        ["success:null", results => results.map((entry, index) => (index === 1 ? { success: null, results: [], meta: entry.meta } : entry))],
        ["success:string-false", results => results.map((entry, index) => (index === 1 ? { success: "false", results: [], meta: entry.meta } : entry))],
        ["missing-results", results => results.map((entry, index) => (index === 0 ? { success: true, meta: entry.meta } : entry))],
      ];

      for (const [_label, transform] of digestCases) {
        const exit = yield* Effect.exit(
          Effect.flatMap(HealthStore, store => store.readDigestSummary(NOW)).pipe(
            Effect.provide(HealthStore.layer(badBatchDb(transform))),
          ),
        );

        expectD1Failure(exit, "health.readDigestSummary");
      }
    }));
});
