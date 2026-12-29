import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { processAddonSettlementJob } from "../src/addon-api.ts";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { HEALTH_MESSAGES, runHealthCheck } from "../src/health-check.ts";
import { HealthStore } from "../src/stores/health-store.ts";
import { run } from "./run-effect.ts";

test("each pipeline problem is one console.error with a fixed message, and a healthy pipeline logs nothing", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  const errors: string[] = [];

  t.mock.method(console, "error", (message: string) => {
    errors.push(message);
  });

  const now = "2026-10-01T12:00:00.000Z";
  await run({ DB: d1 }, runHealthCheck(now));
  assert.deepEqual(errors, [], "an empty pipeline is healthy");

  const insertApplication = database.prepare(`
    INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, card_id, summary)
    VALUES (?, ?, 'Applicant', '{}', 'Follow-up?', 'fallback', 'test', ?, ?, ?, ?)
  `);

  insertApplication.run(1, "500000000000000001", "open", "2026-10-01T11:40:00.000Z", null, null);
  insertApplication.run(2, "500000000000000002", "open", "2026-10-01T11:00:00.000Z", "700000000000000002", "{}");
  insertApplication.run(3, "500000000000000003", "open", "2026-10-01T11:58:00.000Z", null, null);

  const insertJob = database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES (?, ?, 'apply_created', '{}', ?, 1, ?, ?)
  `);

  insertJob.run("job-stuck", "application:1:created", "running", "2026-10-01T11:00:00.000Z", "2026-10-01T11:00:00.000Z");
  insertJob.run("job-failed", "application:9:created", "failed", "2026-10-01T11:57:00.000Z", "2026-10-01T11:57:00.000Z");
  insertJob.run("job-old-failure", "application:8:created", "failed", "2026-10-01T09:00:00.000Z", "2026-10-01T09:00:00.000Z");
  insertJob.run("job-done", "application:2:created", "done", "2026-10-01T11:00:00.000Z", "2026-10-01T11:00:00.000Z");

  await run({ DB: d1 }, runHealthCheck(now));

  assert.deepEqual(errors.toSorted(), [
    HEALTH_MESSAGES.failedJob,
    HEALTH_MESSAGES.noCard,
    HEALTH_MESSAGES.noDraft,
    HEALTH_MESSAGES.stuckJob,
  ].toSorted(), "one error per problem; an old failure was reported by an earlier run");
  await run({ DB: d1 }, runHealthCheck(now));
  const logs = database.prepare("SELECT line FROM bot_log_events ORDER BY key").all().map(row => String(row.line));
  assert.equal(logs.length, 5, "each problem has one bot log record; an older failure is recovered after an outage");
  assert.ok(logs.some(line => line.includes("Application #1: officer card missing")));
  assert.ok(logs.some(line => line.includes("Application #1: assistant draft missing")));
  assert.ok(logs.some(line => /Background job [a-f0-9]+: failed after 1 attempt/u.test(line)));
  assert.doesNotMatch(logs.join("\n"), /application:9:created|Applicant|Follow-up/u);

  insertJob.run("log-failed", "bot-log:123", "failed", "2026-10-01T11:57:00.000Z", "2026-10-01T11:57:00.000Z");
  await run({ DB: d1 }, runHealthCheck(now));
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events").get()?.n, 5, "failed bot log posts do not cause a log loop");
  database.close();
});

test("a D1 platform error logs a warning, and another read failure stays an error", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  const errors: string[] = [];
  const warnings: string[] = [];
  t.mock.method(console, "error", (message: string) => { errors.push(message); });
  t.mock.method(console, "warn", (message: string) => { warnings.push(message); });

  const failing = (message: string) => ({ ...d1, prepare(): never { throw new Error(message); } });

  await run({ DB: failing("D1_ERROR: internal error; reference = e_private") }, runHealthCheck("2026-10-01T12:00:00.000Z"));
  assert.deepEqual(errors, [], "a platform error is not a pipeline issue");
  assert.equal(warnings.filter(line => line === "Health check: the check could not read D1").length, 4);

  warnings.length = 0;
  await run({ DB: failing("D1_ERROR: no such table: jobs: SQLITE_ERROR") }, runHealthCheck("2026-10-01T12:00:00.000Z"));
  assert.equal(errors.filter(line => line === "Health check: the check could not read D1").length, 4);
  database.close();
});

test("an addon settlement that waits for the raid's quiet period is not stuck, and a running one still is", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  const errors: string[] = [];

  t.mock.method(console, "error", (message: string) => {
    errors.push(message);
  });

  const insertJob = database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES (?, ?, 'addon_settlement', '{"raid_id":6}', ?, 1, '2026-10-01T10:00:00.000Z', '2026-10-01T10:00:00.000Z')
  `);

  insertJob.run("settle-waiting", "addon-settle:6:kick-1", "created");
  await run({ DB: d1 }, runHealthCheck("2026-10-01T12:00:00.000Z"));
  assert.deepEqual(errors, []);

  insertJob.run("settle-running", "addon-settle:6:kick-2", "running");
  await run({ DB: d1 }, runHealthCheck("2026-10-01T12:00:00.000Z"));
  assert.deepEqual(errors, [HEALTH_MESSAGES.stuckJob]);
  database.close();
});

test("a delayed settlement is healthy until its scheduled wake and alerts if the message never arrives", async t => {
  const { database, d1 } = openMigratedDatabase();
  const errors: string[] = [];
  const now = "2026-10-01T10:00:00.000Z";

  t.after(() => database.close());
  t.mock.method(console, "error", (message: string) => { errors.push(message); });
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size) VALUES (6, ?, ?, 'Test', 20)").run(now, "2026-10-01T12:00:00.000Z");
  database.prepare("INSERT INTO addon_raid_settlements (raid_id, last_upload_at, updated_at) VALUES (6, ?, ?)").run(now, now);
  const actor = { member_id: "test" };
  const { job } = await run(d1, Effect.flatMap(JobsStore, store => store.create(actor, { id: "settle", job_key: "settle", kind: "addon_settlement", payload: '{"raid_id":6}', now })));
  const delays: number[] = [];

  await run(d1, processAddonSettlementJob(job, { JOBS: { async send(_item, options) { delays.push(options?.delaySeconds ?? 0); } } }, () => new Date(now)));
  assert.deepEqual(delays, [7805]);
  await run({ DB: d1 }, runHealthCheck("2026-10-01T11:00:00.000Z"));
  await run({ DB: d1 }, runHealthCheck("2026-10-01T12:40:05.000Z"));
  assert.deepEqual(errors, []);
  await run({ DB: d1 }, runHealthCheck("2026-10-01T12:40:06.000Z"));
  assert.deepEqual(errors, [HEALTH_MESSAGES.stuckJob]);
});

test("runHealthCheck batches all 5 read queries into 1 D1 batch round-trip and binds draft since as a parameter", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const preparedSql: string[] = [];

  const rawBatch = d1.batch;

  const instrumented: D1Database = {
    prepare(query) {
      preparedSql.push(query);

      return d1.prepare(query);
    },
  };

  if (rawBatch !== undefined) instrumented.batch = statements => rawBatch.call(d1, statements);

  const observing = countD1(instrumented);

  const now = "2026-10-01T12:00:00.000Z";
  const measured = await observing.measure(() => run({ DB: observing }, runHealthCheck(now)));

  assert.deepEqual(measured.counts, { statements: 5, batches: 1 }, "all 5 health check queries execute in 1 D1 batch");
  assert.equal(preparedSql.some(sql => sql.includes("2026-09-30")), false, "timestamps are bound parameters, never SQL-interpolated");

  const safeWithQuote = await run(d1, Effect.flatMap(HealthStore, store =>
    store.readMissingDrafts("2026-10-01T11:45:00.000Z", "2026-09-30' OR 1=1 --"),
  ));

  assert.deepEqual(safeWithQuote, []);
});

test("runHealthCheck falls back to per-check queries when D1 batch returns truncated or non-true success results", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const now = "2026-10-01T12:00:00.000Z";
  database.prepare(`
    INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, card_id, summary)
    VALUES (1, '500000000000000001', 'Applicant', '{}', 'Follow-up?', 'fallback', 'test', 'open', '2026-10-01T11:40:00.000Z', NULL, NULL)
  `).run();
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('job-stuck', 'application:1:created', 'apply_created', '{}', 'running', 1, '2026-10-01T11:00:00.000Z', '2026-10-01T11:00:00.000Z')
  `).run();

  const rawBatch = d1.batch;
  assert.ok(rawBatch);

  for (const mode of ["truncated", "failed-slot", "missing-success", "null-success", "string-false-success"] as const) {
    const errors: string[] = [];
    const mockError = t.mock.method(console, "error", (message: string) => { errors.push(message); });

    const brokenBatchDb: D1Database = {
      prepare: query => d1.prepare(query),
      async batch(statements) {
        const real = await rawBatch.call(d1, statements);

        if (mode === "truncated") return real.slice(0, 2);

        const corrupted = real.map((entry, index) => {
          if (index !== 3) return entry;

          if (mode === "failed-slot") return { success: false, results: [], meta: entry.meta };

          if (mode === "missing-success") return { results: [], meta: entry.meta };

          if (mode === "null-success") return { success: null, results: [], meta: entry.meta };

          return { success: "false", results: [], meta: entry.meta };
        });

        return JSON.parse(JSON.stringify(corrupted));
      },
    };

    await run({ DB: brokenBatchDb }, runHealthCheck(now));
    mockError.mock.restore();

    assert.deepEqual(errors.toSorted(), [
      HEALTH_MESSAGES.noCard,
      HEALTH_MESSAGES.noDraft,
      HEALTH_MESSAGES.stuckJob,
    ].toSorted(), `mode=${mode} must fall back to per-check queries instead of silently hiding failures`);
  }
});
