import { SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { countD1, openMigratedDatabase, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { AuditOutboxStore, prepareAuditEntryStatement } from "../../src/stores/audit-outbox-store.ts";
import { prepareRequestFailureEffectStatements } from "../../src/stores/operation-journal-store.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { JobsStore } from "../../src/stores/jobs-store.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";

const NOW = "2026-10-05T02:00:00.000Z";

const LATER = "2026-10-05T02:15:00.000Z";

const OFFICER = "400000000000000001";

const CHANNEL = "820000000000000000";

const DM_CHANNEL = "820000000000000009";

const REQUEST = "500000000000000001";

const REPLY = "820000000000000099";

class TestDatabase extends Context.Service<TestDatabase, {
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly d1: D1Database;
  readonly counted: CountingD1;
}>()("tiger/bot/test/AuditOutboxTestDatabase") {
  static readonly layer = Layer.effect(
    TestDatabase,
    Effect.acquireRelease(
      Effect.sync(() => {
        const { database, d1 } = openMigratedDatabase();
        database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, reply_id) VALUES (?, ?, 'Officer', ?, 'test', ?, ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, NOW.slice(0, 10), REPLY);
        database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at) VALUES (?, ?, ?, '{}', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, LATER);

        return TestDatabase.of({ database, d1, counted: countD1(d1) });
      }),
      ({ database }) => Effect.sync(() => { database.close(); }),
    ),
  );
}

const TestStoresLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestStoresLayer, { buildPerTest: true })("AuditOutboxStore", suite => {
  suite.effect("reads step effects, request steps, undone state, DM origin, and reply targets", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* AuditOutboxStore;

      database.prepare("INSERT INTO discord_admin_steps (message_id, step, state, resource_id, result) VALUES (?, 0, 'done', '820000000000000010', 'ok')").run(REQUEST);
      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 0, 0, '{\"kind\":\"fields\"}', 1, 'applied', 'tok', 'op', ?)").run(REQUEST, NOW);
      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 0, 1, '{\"kind\":\"irreversible\"}', 0, 'sending', 'tok', 'op', ?)").run(REQUEST, NOW);

      const effects = yield* store.readStepEffects(REQUEST, 0);

      assert.deepStrictEqual(effects, [
        { state: "applied", kind: "fields" },
        { state: "sending", kind: "irreversible" },
      ]);

      const steps = yield* store.readRequestSteps(REQUEST);

      assert.deepStrictEqual(steps, [{ step: 0, state: "done", resource_id: "820000000000000010", result: "ok" }]);

      const noUndo = yield* store.hasUndoneStep(REQUEST, 0);

      assert.strictEqual(noUndo, false);

      database.prepare("INSERT INTO discord_admin_undo_effects (message_id, step, action, state) VALUES (?, 0, 0, 'done')").run(REQUEST);
      database.prepare("INSERT INTO discord_admin_undo_effects (message_id, step, action, state) VALUES (?, 0, 1, 'done')").run(REQUEST);

      const undoneSteps = yield* store.readUndoneSteps(REQUEST);

      assert.deepStrictEqual(undoneSteps, [0]);

      const hasUndo = yield* store.hasUndoneStep(REQUEST, 0);

      assert.strictEqual(hasUndo, true);

      const guildOrigin = yield* store.isFromDm(REQUEST);

      assert.strictEqual(guildOrigin, false);

      database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(DM_CHANNEL, OFFICER, NOW);
      database.prepare("UPDATE bot_requests SET channel_id = ? WHERE message_id = ?").run(DM_CHANNEL, REQUEST);

      const dmOrigin = yield* store.isFromDm(REQUEST);

      assert.strictEqual(dmOrigin, true);

      const replyTarget = yield* store.readReplyTarget(REQUEST);

      assert.deepStrictEqual(replyTarget, { reply_id: REPLY, channel_id: DM_CHANNEL, reply_job_id: null });
      assert.strictEqual(yield* store.readReplyTarget("missing"), null);
    }));

  suite.effect("prepares guarded outbox and failure statements, truncates long lines, and rolls back in a batch", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;
      const longLine = "x".repeat(2_050);

      const blocked = prepareAuditEntryStatement(
        counted,
        { requestId: REQUEST, step: 0, kind: "change", result: "applied", line: longLine },
        NOW,
        { sql: "0 = ?", binds: [1] },
      );

      yield* Effect.promise(() => blocked.run());
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM audit_outbox").get()?.["n"], 0);

      const allowed = prepareAuditEntryStatement(
        counted,
        { requestId: REQUEST, step: 0, kind: "change", result: "applied", line: longLine },
        NOW,
        { sql: "1 = ?", binds: [1] },
      );

      const duplicate = prepareAuditEntryStatement(
        counted,
        { requestId: REQUEST, step: 0, kind: "change", result: "failed", line: "ignored" },
        LATER,
      );

      yield* Effect.promise(() => counted.batch?.([allowed, duplicate]) ?? Promise.resolve([]));
      const saved = database.prepare("SELECT id, operation_id, result, LENGTH(line) AS len FROM audit_outbox WHERE id = ?").get(`${REQUEST}:0:change`);

      assert.deepStrictEqual({ ...saved }, { id: `${REQUEST}:0:change`, operation_id: `${REQUEST}.0`, result: "applied", len: 1_900 });

      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 0, 0, '{}', 0, 'sending', 'tok', 'op0', ?)").run(REQUEST, NOW);
      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 0, 1, '{}', 0, 'prepared', 'tok', 'op1', ?)").run(REQUEST, NOW);
      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 0, 2, '{}', 1, 'applied', 'tok', 'op2', ?)").run(REQUEST, NOW);

      const failureUpdates = prepareRequestFailureEffectStatements(counted, REQUEST, LATER, { sql: "1 = ?", binds: [1] });

      yield* Effect.promise(() => counted.batch?.(failureUpdates) ?? Promise.resolve([]));
      const states = database.prepare("SELECT action, state FROM discord_admin_effects WHERE message_id = ? ORDER BY action").all(REQUEST);

      assert.deepStrictEqual(states.map(row => [row["action"], row["state"]]), [
        [0, "uncertain"],
        [1, "failed"],
        [2, "applied"],
      ]);

      database.exec(`CREATE TRIGGER fail_audit_step_marker BEFORE INSERT ON discord_admin_steps
        BEGIN SELECT RAISE(ABORT, 'Synthetic batch abort'); END`);

      const rollbackEntry = prepareAuditEntryStatement(
        counted,
        { requestId: REQUEST, step: 1, kind: "change", result: "applied", line: "rollback-me" },
        NOW,
      );

      const failingMarker = d1.prepare("INSERT INTO discord_admin_steps (message_id, step, state) VALUES (?, 1, 'done')").bind(REQUEST);

      const batchExit = yield* Effect.exit(
        Effect.tryPromise({
          try: () => counted.batch?.([rollbackEntry, failingMarker]) ?? Promise.resolve([]),
          catch: cause => new D1Failed({ operation: "audit-outbox.testBatch", cause }),
        }),
      );

      expectD1Failure(batchExit, "audit-outbox.testBatch");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM audit_outbox WHERE step = 1").get()?.["n"], 0);
    }));

  suite.effect("keeps pending rows until delivery and records jobs via core jobs data", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* AuditOutboxStore;

      const insert = prepareAuditEntryStatement(
        counted,
        { requestId: REQUEST, step: 0, kind: "change", result: "applied", line: "line" },
        NOW,
      );

      yield* Effect.promise(() => insert.run());

      const pending = yield* store.pendingFor(REQUEST);

      assert.strictEqual(pending.length, 1);

      const batch = yield* store.pendingBatch();

      assert.strictEqual(batch.length, 1);

      const jobId = `audit-log:${REQUEST}:0:change`;
      const created = yield* store.createJob({ id: jobId, job_key: jobId, kind: "raid_command_post", payload: "{}", now: NOW });

      assert.strictEqual(created.created, true);

      const fetched = yield* store.getJob(jobId);

      assert.strictEqual(fetched?.id, jobId);

      yield* store.recordJob(`${REQUEST}:0:change`, jobId, 0);

      assert.strictEqual((yield* store.pendingFor(REQUEST))[0]?.job_id, jobId);

      yield* store.markDelivered(`${REQUEST}:0:change`, NOW);

      assert.deepStrictEqual(yield* store.pendingFor(REQUEST), []);
      assert.deepStrictEqual(yield* store.pendingBatch(), []);

      yield* store.markDelivered(`${REQUEST}:0:change`, LATER);
      assert.strictEqual(database.prepare("SELECT delivered_at FROM audit_outbox WHERE id = ?").get(`${REQUEST}:0:change`)?.["delivered_at"], NOW);
    }));

  suite.effect("maps sync prepare and async failures to D1Failed", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const syncCause = new SyntheticFault({ stage: "prepare" });
      const syncDb: D1Database = { prepare() { throw syncCause; } };

      const syncBatchExit = yield* Effect.exit(
        Effect.flatMap(AuditOutboxStore, target => target.pendingBatch()).pipe(
          Effect.provide(AuditOutboxStore.layer(syncDb).pipe(Layer.provide(JobsStore.layer(syncDb)))),
        ),
      );

      assert.strictEqual(expectD1Failure(syncBatchExit, "audit-outbox.pendingBatch").cause, syncCause);

      assert.throws(
        () => prepareAuditEntryStatement(syncDb, { requestId: REQUEST, step: 0, kind: "change", result: "applied", line: "x" }, NOW),
        syncCause,
      );

      const asyncCause = new SyntheticFault({ stage: "all" });

      const asyncDb: D1Database = {
        prepare(query) {
          let inner = d1.prepare(query);

          return {
            bind(...values) {
              inner = inner.bind(...values);

              return this;
            },
            run: () => inner.run(),
            first: <T extends object>() => inner.first<T>(),
            all: () => Promise.reject(asyncCause),
          };
        },
      };

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(AuditOutboxStore, target => target.pendingFor(REQUEST)).pipe(
          Effect.provide(AuditOutboxStore.layer(asyncDb).pipe(Layer.provide(JobsStore.layer(asyncDb)))),
        ),
      );

      assert.strictEqual(expectD1Failure(asyncExit, "audit-outbox.pendingFor").cause, asyncCause);
    }));
});
