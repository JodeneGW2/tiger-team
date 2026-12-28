import { TestDatabase, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { JobsStore } from "../../src/stores/jobs-store.ts";
import { RUN_JOB_KIND, RUN_LEASE_MS, RunStore, runJobId } from "../../src/stores/run-store.ts";
import { setEventLeaseClock } from "../event-lease-clock.ts";

const NOW = "2026-10-18T12:00:00.000Z";

const AT = Date.parse(NOW);

const CHANNEL = "300000000000000001";

const MEMBER = "400000000000000001";

const TestRunStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => RunStore.layer(counted).pipe(Layer.provide(JobsStore.layer(counted)))),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestRunStoreLayer, { buildPerTest: true })("RunStore", suite => {
  suite.effect("pins runs once, enforces lease ownership, rejects stale owners, and tracks progress", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* RunStore;
      setEventLeaseClock(database, () => AT);

      const first = "900000000000000001";
      const second = "900000000000000002";
      const budget = JSON.stringify({ modelRounds: 160, toolCalls: 200, elapsedMs: 840_000 });

      const pinned = yield* store.pinRun({ id: first, channel: CHANNEL, requester: MEMBER, budget, now: NOW });

      assert.strictEqual(pinned?.state, "queued");
      assert.strictEqual(pinned?.conversation_key, `${CHANNEL}:${MEMBER}`);

      yield* store.pinRun({ id: first, channel: CHANNEL, requester: MEMBER, budget, now: NOW });

      yield* store.pinRun({ id: second, channel: CHANNEL, requester: MEMBER, budget, now: NOW });

      const taken = yield* store.takeLease(first, "worker-a", AT);

      assert.deepStrictEqual(taken, { status: "taken" });

      const busy = yield* store.takeLease(first, "worker-b", AT + 1_000);

      assert.strictEqual(busy.status, "busy");

      const blocked = yield* store.takeLease(second, "worker-b", AT + 1_000);

      assert.deepStrictEqual(blocked, { status: "blocked" });

      assert.strictEqual(yield* store.renewLease(first, "worker-b", AT + 1_000), false);
      assert.strictEqual(yield* store.renewLease(first, "worker-a", AT + 1_000), true);
      assert.strictEqual(yield* store.leaseHeld(first, "worker-b", new Date(AT + 2_000).toISOString()), false);
      assert.strictEqual(yield* store.leaseHeld(first, "worker-a", new Date(AT + 2_000).toISOString()), true);
      assert.strictEqual(yield* store.runOpen(first, new Date(AT + 2_000).toISOString()), true);
      assert.strictEqual(yield* store.runOpen(first, new Date(AT + RUN_LEASE_MS + 10_000).toISOString()), false);

      yield* store.saveProgress(first, "worker-a", "700000000000000001", "Working.");

      yield* store.saveProgress(first, "worker-b", "700000000000000002", "Late.");
      assert.strictEqual((yield* store.readRun(first))?.progress_id, "700000000000000001");
      database.prepare("UPDATE bot_runs SET tool_now = 'Checking logs.' WHERE run_id = ?").run(first);

      const line = yield* store.readToolNow(first);

      assert.strictEqual(line, "Checking logs.");

      const following = yield* store.nextRun({ run_id: first, conversation_key: `${CHANNEL}:${MEMBER}` });

      assert.strictEqual(following, second);

      yield* store.releaseLease(first, "worker-b");
      assert.strictEqual((yield* store.readRun(first))?.lease_owner, "worker-a");
      assert.strictEqual(yield* store.finishRun(first, "worker-b", NOW), false);
      assert.strictEqual(yield* store.finishRun(first, "worker-a", NOW), true);

      const gone = yield* store.takeLease(first, "worker-c", AT + 5_000);

      assert.deepStrictEqual(gone, { status: "gone" });
    }));

  suite.effect("claims failures, settles undelivered run jobs, and reopens done jobs", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* RunStore;
      const runId = "900000000000000010";
      const jobId = runJobId(runId);

      yield* store.pinRun({ id: runId, channel: CHANNEL, requester: MEMBER, budget: "{}", now: NOW });
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, '{}', 'running', 1, ?, ?)")
        .run(jobId, jobId, RUN_JOB_KIND, NOW, NOW);

      assert.strictEqual(yield* store.claimFailure(runId, "claim-1", AT), true);
      assert.strictEqual(yield* store.claimFailure(runId, "claim-2", AT + 1_000), false);

      const busy = yield* store.settleUndeliveredRunJob({ id: jobId, lease: 1 }, NOW, "limit");

      assert.strictEqual(busy.state, "busy");

      yield* store.finishRun(runId, "claim-1", NOW);

      const done = yield* store.settleUndeliveredRunJob({ id: jobId, lease: 1 }, NOW, "limit");

      assert.deepStrictEqual(done, { state: "done" });

      const unchanged = yield* store.settleUndeliveredRunJob({ id: jobId, lease: 1 }, NOW, "limit");

      assert.deepStrictEqual(unchanged, { state: "unchanged" });

      yield* store.reopenDoneJob(runId, NOW);

      assert.strictEqual(database.prepare("SELECT state, attempts FROM jobs WHERE id = ?").get(jobId)?.["state"], "created");
    }));

  suite.effect("maps invalid epoch timestamps to D1Failed wrapping RangeError", () =>
    Effect.gen(function* () {
      const store = yield* RunStore;
      const exit = yield* Effect.exit(store.takeLease("900000000000000099", "w", Number.NaN));
      const failure = expectD1Failure(exit, "run.takeLease");

      assert.ok(failure.cause instanceof RangeError);
      assert.strictEqual(failure.cause.message, "Invalid time value");
    }));
});

it.effect("maps synchronous D1 errors in RunStore to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const exit = yield* Effect.exit(
      Effect.flatMap(RunStore, store => store.readToolNow("900000000000000001")).pipe(
        Effect.provide(RunStore.layer(failing).pipe(Layer.provide(JobsStore.layer(failing)))),
      ),
    );

    assert.strictEqual(expectD1Failure(exit, "run.readToolNow").cause, cause);
  }));
