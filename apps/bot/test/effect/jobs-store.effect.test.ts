import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure, measureEffect } from "./store-fixture.ts";
import { assert, describe, it, layer } from "@effect/vitest";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { JobsStore, type Actor } from "../../src/stores/jobs-store.ts";

const ACTOR: Actor = { member_id: "300000000000000001" };

const NOW = "2026-12-13T15:30:00.000Z";

function emptySelectDb(inner: D1Database): D1Database {
  return {
    prepare(query: string): D1PreparedStatement {
      let statement = inner.prepare(query);

      if (!query.includes("WHERE job_key = ?")) return statement;

      const wrapped: D1PreparedStatement = {
        bind(...values: D1Value[]) {
          statement = statement.bind(...values);

          return wrapped;
        },
        run: (): Promise<D1Result> => statement.run(),
        first: async () => null,
        all: () => statement.all(),
      };

      return wrapped;
    },
  };
}

layer(TestStoresLayer, { buildPerTest: true })("JobsStore", suite => {
  suite.effect("preserves exact statement counts across the job ledger lifecycle", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* JobsStore;

      const created = yield* store.create(ACTOR, { id: "j1", job_key: "k1", kind: "raid_reminder", payload: "{}", now: NOW });
      assert.strictEqual(created.created, true);
      assert.strictEqual(created.job.state, "created");

      const duplicate = yield* store.create(ACTOR, { id: "j2", job_key: "k1", kind: "raid_reminder", payload: "{}", now: NOW });
      assert.strictEqual(duplicate.created, false);
      assert.strictEqual(duplicate.job.id, "j1");

      const fetched = yield* store.get(ACTOR, { id: "j1" });
      assert.strictEqual(fetched?.id, "j1");

      const emptyKinds = yield* measureEffect(counted, store.listRecoverable(ACTOR, { now: NOW, kinds: [] }));
      assert.deepStrictEqual(emptyKinds.value, []);
      assert.deepStrictEqual(emptyKinds.counts, { statements: 0, batches: 0 });

      const recoverable = yield* store.listRecoverable(ACTOR, { now: NOW, kinds: ["raid_reminder"] });
      assert.strictEqual(recoverable.length, 1);

      const enqueued = yield* store.markEnqueued(ACTOR, { id: "j1", now: NOW });
      assert.strictEqual(enqueued?.state, "enqueued");

      const released = yield* store.releaseDispatch(ACTOR, { id: "j1", attempt: 0, reserved_at: NOW, updated_at: NOW });
      assert.strictEqual(released?.state, "created");

      const reserved = yield* store.reserveDispatch(ACTOR, { id: "j1", now: NOW });
      assert.strictEqual(reserved?.state, "enqueued");

      const seen: string[] = [];
      const claimed = yield* store.claim(ACTOR, { id: "j1", now: NOW }, job => { seen.push(`${job.id}:${job.attempts}`); });
      assert.strictEqual(claimed?.attempts, 1);
      assert.deepStrictEqual(seen, ["j1:1"]);

      const contended = yield* store.claim(ACTOR, { id: "j1", now: NOW }, job => { seen.push(`${job.id}:${job.attempts}`); });
      assert.strictEqual(contended, null);
      assert.deepStrictEqual(seen, ["j1:1"]);

      const posting = yield* store.startPosting(ACTOR, { id: "j1", attempt: 1, now: NOW });
      assert.strictEqual(posting?.state, "posting");

      const withRef = yield* store.setPostingResult(ACTOR, { id: "j1", attempt: 1, result_ref: "r1", now: NOW });
      assert.strictEqual(withRef?.result_ref, "r1");

      const retried = yield* store.retry(ACTOR, { id: "j1", attempt: 1, now: NOW });
      assert.strictEqual(retried?.state, "created");

      yield* store.claim(ACTOR, { id: "j1", now: NOW });
      const failed = yield* store.fail(ACTOR, { id: "j1", attempt: 2, now: NOW, error: "err" });
      assert.strictEqual(failed?.state, "failed");

      const reopened = yield* store.reopen(ACTOR, { id: "j1", now: NOW, notBefore: NOW });
      assert.strictEqual(reopened?.attempts, 0);
      assert.strictEqual(reopened?.lease, 3);

      const reclaimed = yield* store.claim(ACTOR, { id: "j1", now: NOW });
      assert.strictEqual(reclaimed?.attempts, 1);
      assert.strictEqual(reclaimed?.lease, 4);
      assert.strictEqual(yield* store.complete(ACTOR, { id: "j1", attempt: 1, now: NOW, result_ref: "stale" }), null);

      const completed = yield* store.complete(ACTOR, { id: "j1", attempt: reclaimed === null ? 0 : reclaimed.lease, now: NOW, result_ref: "r2" });
      assert.strictEqual(completed?.state, "done");
      assert.strictEqual(completed?.result_ref, "r2");

      const expired = yield* store.listExpiredAtLimit(ACTOR, { now: NOW, minAttempts: 6, defaultStaleAfterMs: 60_000 });
      assert.deepStrictEqual(expired, []);

      const budget = yield* store.reserveDailyAiCall(ACTOR, { kind: "sum", now: "2026-12-13T15:30:00Z", limit: 1 });
      assert.strictEqual(budget, true);

      const budgetRow = database.prepare("SELECT created_at FROM jobs WHERE id = 'ai-budget:2026-12-13:sum'").get();
      assert.strictEqual(budgetRow?.["created_at"], NOW);
    }));

  suite.effect("notifies onClaim once per acquired claim without module state and skips failures", () =>
    Effect.gen(function* () {
      const store = yield* JobsStore;
      const observed: string[] = [];

      const onClaim = (job: { readonly id: string; readonly attempts: number }): void => {
        observed.push(`${job.id}:${job.attempts}`);
      };

      yield* store.create(ACTOR, { id: "c0", job_key: "c0", kind: "raid_reminder", payload: "{}", now: NOW });
      yield* store.create(ACTOR, { id: "c1", job_key: "c1", kind: "raid_reminder", payload: "{}", now: NOW });
      assert.strictEqual((yield* store.claim(ACTOR, { id: "c0", now: NOW }))?.attempts, 1);
      assert.deepStrictEqual(observed, []);

      const first = yield* store.claim(ACTOR, { id: "c1", now: NOW }, onClaim);
      const second = yield* store.claim(ACTOR, { id: "c1", now: NOW }, onClaim);

      assert.strictEqual(first?.attempts, 1);
      assert.strictEqual(second, null);
      assert.deepStrictEqual(observed, ["c1:1"]);

      const fault = new SyntheticFault({ stage: "claim" });
      const failedEvents: string[] = [];
      const failingDb: D1Database = { prepare() { throw fault; } };

      const exit = yield* Effect.exit(
        Effect.flatMap(JobsStore, target => target.claim(ACTOR, { id: "c1", now: NOW }, job => { failedEvents.push(job.id); })).pipe(
          Effect.provide(JobsStore.layer(failingDb)),
        ),
      );

      assert.strictEqual(expectD1Failure(exit, "jobs.claim").cause, fault);
      assert.deepStrictEqual(failedEvents, []);
    }));
});

describe("JobsStore validation and failure mapping", () => {
  it.effect("returns D1Failed with original messages for invalid input and missing insert row", () =>
    Effect.gen(function* () {
      const { d1 } = yield* Effect.acquireRelease(
        Effect.sync(() => openMigratedDatabase()),
        ({ database }) => Effect.sync(() => { database.close(); }),
      );

      const storeLayer = JobsStore.layer(d1);
      const emptyActor: Actor = { member_id: "" };

      const actorExit = yield* Effect.exit(Effect.flatMap(JobsStore, s => s.listRecoverable(emptyActor, { now: NOW, kinds: [] })).pipe(Effect.provide(storeLayer)));
      assert.match(String(expectD1Failure(actorExit, "jobs.listRecoverable").cause), /actor\.member_id must not be empty/u);

      const minExit = yield* Effect.exit(Effect.flatMap(JobsStore, s => s.listExpiredAtLimit(ACTOR, { now: NOW, minAttempts: 0, defaultStaleAfterMs: 60_000 })).pipe(Effect.provide(storeLayer)));
      assert.match(String(expectD1Failure(minExit, "jobs.listExpiredAtLimit").cause), /minAttempts must be a positive integer/u);

      const staleExit = yield* Effect.exit(Effect.flatMap(JobsStore, s => s.listExpiredAtLimit(ACTOR, { now: NOW, minAttempts: 1, defaultStaleAfterMs: 0 })).pipe(Effect.provide(storeLayer)));
      assert.match(String(expectD1Failure(staleExit, "jobs.listExpiredAtLimit").cause), /defaultStaleAfterMs must be a positive number/u);

      const bucketExit = yield* Effect.exit(Effect.flatMap(JobsStore, s => s.listExpiredAtLimit(ACTOR, { now: NOW, minAttempts: 1, defaultStaleAfterMs: 10, leaseBuckets: [{ kinds: ["a"], stale_after_ms: -1 }] })).pipe(Effect.provide(storeLayer)));
      assert.match(String(expectD1Failure(bucketExit, "jobs.listExpiredAtLimit").cause), /stale_after_ms must be a non-negative number/u);

      const kindExit = yield* Effect.exit(Effect.flatMap(JobsStore, s => s.reserveDailyAiCall(ACTOR, { kind: "", now: NOW, limit: 1 })).pipe(Effect.provide(storeLayer)));
      assert.match(String(expectD1Failure(kindExit, "jobs.reserveDailyAiCall").cause), /kind must not be empty/u);

      const limitExit = yield* Effect.exit(Effect.flatMap(JobsStore, s => s.reserveDailyAiCall(ACTOR, { kind: "a", now: NOW, limit: 0 })).pipe(Effect.provide(storeLayer)));
      assert.match(String(expectD1Failure(limitExit, "jobs.reserveDailyAiCall").cause), /limit must be a positive integer/u);

      const nowExit = yield* Effect.exit(Effect.flatMap(JobsStore, s => s.reserveDailyAiCall(ACTOR, { kind: "a", now: "not-a-date", limit: 1 })).pipe(Effect.provide(storeLayer)));
      assert.match(String(expectD1Failure(nowExit, "jobs.reserveDailyAiCall").cause), /now must be an ISO timestamp/u);

      const reserveExit = yield* Effect.exit(Effect.flatMap(JobsStore, s => s.reserveDispatch(ACTOR, { id: "j", now: NOW, stale_after_ms: 0 })).pipe(Effect.provide(storeLayer)));
      assert.match(String(expectD1Failure(reserveExit, "jobs.reserveDispatch").cause), /stale_after_ms must be a positive number/u);

      const failExit = yield* Effect.exit(Effect.flatMap(JobsStore, s => s.fail(ACTOR, { id: "j", attempt: 1, now: NOW, error: "e", stale_after_ms: -5 })).pipe(Effect.provide(storeLayer)));
      assert.match(String(expectD1Failure(failExit, "jobs.fail").cause), /stale_after_ms must be a positive number/u);

      const missingExit = yield* Effect.exit(Effect.flatMap(JobsStore, s => s.create(ACTOR, { id: "m1", job_key: "m1", kind: "x", payload: "{}", now: NOW })).pipe(Effect.provide(JobsStore.layer(emptySelectDb(d1)))));
      assert.match(String(expectD1Failure(missingExit, "jobs.create").cause), /job ledger insert did not return a row/u);
    }));
});
