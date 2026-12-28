import assert from "node:assert/strict";
import { test } from "node:test";
import { JOB_STATES } from "../src/lifecycle/job.ts";
import { openBefore } from "./migration.ts";

const MIGRATION_191 = "191_job_attempt_base.sql";

const NOW = "2026-12-19T12:00:00.000Z";

test("migration 191 adds non-negative attempt_base defaulting to 0 across all job states", t => {
  const { database, sql } = openBefore(MIGRATION_191);

  t.after(() => { database.close(); });

  const insertJob = database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, error, created_at, updated_at, finished_at)
    VALUES (?, ?, 'raid_reminder', '{}', ?, ?, ?, ?, ?, ?, ?)
  `);

  const seeded = JOB_STATES.map((state, index) => ({
    id: `job-${state}`,
    state,
    attempts: index,
    resultRef: state === "done" || state === "posting" ? `ref:${index}` : null,
    error: state === "failed" ? "synthetic error" : null,
    finishedAt: state === "done" || state === "failed" ? NOW : null,
  }));

  for (const row of seeded) {
    insertJob.run(row.id, row.id, row.state, row.attempts, row.resultRef, row.error, NOW, NOW, row.finishedAt);
  }

  database.exec(sql);

  for (const expected of seeded) {
    const row = database.prepare(`
      SELECT state, attempts, attempt_base, result_ref, error, finished_at
      FROM jobs
      WHERE id = ?
    `).get(expected.id);

    assert.deepEqual(row === undefined ? undefined : { ...row }, {
      state: expected.state,
      attempts: expected.attempts,
      attempt_base: 0,
      result_ref: expected.resultRef,
      error: expected.error,
      finished_at: expected.finishedAt,
    });
  }

  assert.throws(() => {
    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, attempt_base, created_at, updated_at)
      VALUES ('job-neg', 'job-neg', 'raid_reminder', '{}', 'created', 0, -1, ?, ?)
    `).run(NOW, NOW);
  });
});
