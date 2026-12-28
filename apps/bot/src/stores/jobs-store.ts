import type { D1Database, D1PreparedStatement, D1Value } from "@tiger/core/d1-types";
import { JobState, jobSql } from "@tiger/core/lifecycle/job";
import { sqlStateList } from "@tiger/core/lifecycle/table";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { assertActor } from "./actor.ts";
import { D1Failed, tryD1 } from "./d1.ts";
import type { PostOnceFence } from "./post-once-store.ts";

export type Actor = {
  readonly member_id: string;
};

export interface OwnApplicationStatus {
  readonly id: number;
  readonly status: string;
  readonly created_at: string;
  readonly decided_at: string | null;
  readonly thread_id: string | null;
}

export interface JobRecord {
  readonly id: string;
  readonly job_key: string;
  readonly kind: string;
  readonly payload: string;
  readonly state: JobState;
  readonly attempts: number;
  readonly lease: number;
  readonly result_ref: string | null;
  readonly error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly finished_at: string | null;
}

export interface CreateJobInput {
  readonly id: string;
  readonly job_key: string;
  readonly kind: string;
  readonly payload: string;
  readonly now: string;
}

export interface JobIdInput {
  readonly id: string;
}

export interface JobUpdateInput extends JobIdInput {
  readonly now: string;
}

export interface ClaimJobInput extends JobUpdateInput {
  readonly stale_after_ms?: number;
}

export interface ReleaseDispatchInput extends JobIdInput {
  readonly attempt: number;
  readonly reserved_at: string;
  readonly updated_at: string;
}

export interface JobAttemptInput extends JobUpdateInput {
  readonly attempt: number;
}

export interface JobResultInput extends JobAttemptInput {
  readonly result_ref: string;
}

export interface RetryJobInput extends JobAttemptInput {
  readonly retry_after?: string | null | undefined;
}

export interface CompleteJobInput extends JobAttemptInput {
  readonly result_ref?: string;
}

export interface FailJobInput extends JobAttemptInput {
  readonly countUnclaimedDelivery?: boolean;
  readonly error: string;
  readonly stale_after_ms?: number;
}

export interface CreatedJob {
  readonly created: boolean;
  readonly job: JobRecord;
}

export interface RecoverableJobsInput {
  readonly now: string;
  readonly kinds: readonly string[];
  readonly stale_after_ms?: number;
}

export interface JobLeaseBucket {
  readonly kinds: readonly string[];
  readonly stale_after_ms: number;
}

export interface ExpiredAtLimitJobsInput {
  readonly now: string;
  readonly minAttempts: number;
  readonly defaultStaleAfterMs: number;
  readonly leaseBuckets?: readonly JobLeaseBucket[];
  readonly excludeKinds?: readonly string[];
}

export interface DailyAiCallInput {
  readonly kind: string;
  readonly now: string;
  readonly limit: number;
}

export interface ReopenJobInput {
  readonly keepAttempts?: boolean;
  readonly id: string;
  readonly now: string;
  readonly notBefore: string;
}

export type JobClaimListener = (job: JobRecord) => void;

export const DEFAULT_JOB_STALE_AFTER_MS = 900_000;

export const JOB_COLUMNS = `
  id, job_key, kind, payload, state, attempts, attempt_base + attempts AS lease, result_ref,
  error, created_at, updated_at, finished_at
`;

const RECOVERABLE_JOB_SQL = `
  (
    state = ${jobSql.freshRecoverSources()}
    OR (
      state IN (${jobSql.staleRecoverSources()})
      AND julianday(updated_at) <= julianday(?) - ? / 86400000.0
    )
  )
`;

const CLAIMABLE_JOB_SQL = `
  (
    state IN (${jobSql.from("claim")})
    OR (
      state IN (${jobSql.from("claimStale")})
      AND julianday(updated_at) <= julianday(?) - ? / 86400000.0
    )
  )
`;

const BOT_RUN_DONE_STATE = "done";

const BOT_RUN_RUNNING_STATE = "running";

const BOT_RUN_DONE_SQL = sqlStateList([BOT_RUN_DONE_STATE]);

const BOT_RUN_RUNNING_SQL = sqlStateList([BOT_RUN_RUNNING_STATE]);

const SQL_JOB_KIND = /^[a-z][a-z0-9_]*$/u;

const decodeJobState = Schema.decodeUnknownSync(JobState);

export type RawJobRow = Omit<JobRecord, "state"> & { readonly state: unknown };

export function decodeJobRecord(row: RawJobRow): JobRecord {
  return {
    ...row,
    state: decodeJobState(row.state),
  };
}

function sqlJobKind(kind: string): string {
  if (!SQL_JOB_KIND.test(kind)) {
    throw new RangeError(`Invalid SQL job kind: ${kind}`);
  }

  return `'${kind}'`;
}

interface JobInsertInput {
  readonly id: string;
  readonly jobKey: string;
  readonly kind: string;
  readonly payload: string;
  readonly now: string;
}

export interface SelectJobInsertInput extends JobInsertInput {
  readonly ignore?: boolean;
  readonly whereSql: string;
  readonly whereValues?: readonly D1Value[];
}

export function prepareSelectJobInsertStatement(
  db: D1Database,
  input: SelectJobInsertInput,
): D1PreparedStatement {
  const verb = input.ignore === false ? "INSERT" : "INSERT OR IGNORE";

  return db.prepare(
    `${verb} INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) SELECT ?, ?, ${sqlJobKind(input.kind)}, ?, ${jobSql.initial()}, 0, ?, ? WHERE ${input.whereSql}`,
  ).bind(input.id, input.jobKey, input.payload, input.now, input.now, ...(input.whereValues ?? []));
}

export function prepareValuesJobInsertStatement(
  db: D1Database,
  input: JobInsertInput,
): D1PreparedStatement {
  return db.prepare(`INSERT OR IGNORE INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES (?, ?, ${sqlJobKind(input.kind)}, ?, ${jobSql.initial()}, 0, ?, ?)`)
    .bind(input.id, input.jobKey, input.payload, input.now, input.now);
}

export function prepareSupersedePendingJobsStatement(
  db: D1Database,
  input: {
    readonly kind: string;
    readonly keyPrefix: string;
    readonly keepId: string;
    readonly now: string;
  },
): D1PreparedStatement {
  return db.prepare(`
    UPDATE jobs
    SET state = ${jobSql.to("complete")}, updated_at = ?, finished_at = ?
    WHERE kind = ${sqlJobKind(input.kind)}
      AND job_key LIKE ?
      AND id <> ?
      AND state NOT IN (${jobSql.to("complete")}, ${jobSql.to("fail")})
      AND EXISTS (SELECT 1 FROM jobs WHERE id = ?)
  `).bind(input.now, input.now, `${input.keyPrefix}%`, input.keepId, input.keepId);
}

export function prepareScheduledReportJobStatement(
  db: D1Database,
  input: {
    readonly jobId: string;
    readonly payload: string;
    readonly now: string;
    readonly dueSql: string;
    readonly key: string;
    readonly stored: string;
  },
): D1PreparedStatement {
  return db.prepare(`INSERT INTO jobs (id, job_key, kind, payload, created_at, updated_at)
      SELECT ?, ?, 'raid_command_post', ?, ?, ? FROM settings WHERE ${input.dueSql}`)
    .bind(input.jobId, input.jobId, input.payload, input.now, input.now, input.key, input.stored);
}

export function prepareApplicationCreatedJobStatement(
  db: D1Database,
  now: string,
): D1PreparedStatement {
  return db.prepare(`
    INSERT OR IGNORE INTO jobs (
      id, job_key, kind, payload, state, attempts,
      created_at, updated_at
    )
    SELECT
      'apply-created:' || CAST(last_insert_rowid() AS TEXT) || ':' || ?,
      'apply_created:' || CAST(last_insert_rowid() AS TEXT) || ':' || ?,
      'apply_created',
      '{"application_id":' || CAST(last_insert_rowid() AS TEXT) || '}',
      ${jobSql.initial()}, 0, ?, ?
    WHERE changes() = 1
  `).bind(now, now, now, now);
}

export function prepareApplicationAnswerNotifyJobStatement(
  db: D1Database,
  input: {
    readonly key: string;
    readonly questionIdsJson: string;
    readonly now: string;
    readonly applicationId: number;
  },
): D1PreparedStatement {
  return db.prepare(`
    INSERT OR IGNORE INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    SELECT ?, ?, 'application_answer_notify', json_object('application_id', id, 'questions', json(?)), ${jobSql.initial()}, 0, ?, ?
    FROM applications WHERE id = ? AND changes() > 0
  `).bind(input.key, input.key, input.questionIdsJson, input.now, input.now, input.applicationId);
}

export function prepareApplicationRefreshCardJobStatement(
  db: D1Database,
  input: {
    readonly id: string;
    readonly now: string;
    readonly applicationId: number;
  },
): D1PreparedStatement {
  return db.prepare(`
    INSERT OR IGNORE INTO jobs (
      id, job_key, kind, payload, state, attempts, created_at, updated_at
    )
    SELECT ?,
      'application:' || applications.id || ':card-refresh:' ||
        (SELECT COUNT(*) FROM application_human_reviews WHERE application_id = applications.id),
      'application_refresh_card', json_object('application_id', applications.id),
      ${jobSql.initial()}, 0, ?, ?
    FROM applications
    WHERE applications.id = ? AND changes() = 1
  `).bind(input.id, input.now, input.now, input.applicationId);
}

export function prepareApplicationConditionalJobStatement(
  db: D1Database,
  input: JobInsertInput,
): D1PreparedStatement {
  return db.prepare(`
    INSERT OR IGNORE INTO jobs (
      id, job_key, kind, payload, state, attempts,
      created_at, updated_at
    )
    SELECT ?, ?, ${sqlJobKind(input.kind)}, ?, ${jobSql.initial()}, 0, ?, ?
    WHERE changes() = 1
  `).bind(input.id, input.jobKey, input.payload, input.now, input.now);
}

export function prepareDeleteApplicationJobsStatement(
  db: D1Database,
  applicationId: number,
): D1PreparedStatement {
  return db.prepare(`DELETE FROM jobs
    WHERE changes() = 1
      AND json_extract(CASE WHEN json_valid(payload) THEN payload END, '$.application_id') = ?`)
    .bind(applicationId);
}

export function prepareCompletePreparationPostStatement(
  db: D1Database,
  input: {
    readonly kind: string;
    readonly jobId: string;
    readonly attempt: number;
    readonly resultRef: string;
    readonly now: string;
  },
): D1PreparedStatement {
  return db.prepare(`
    UPDATE jobs
    SET state = ${jobSql.to("complete")}, result_ref = ?, error = NULL, finished_at = ?, updated_at = ?
    WHERE id = ? AND kind = ${sqlJobKind(input.kind)} AND state IN (${jobSql.from("complete")}) AND attempt_base + attempts = ?
  `).bind(input.resultRef, input.now, input.now, input.jobId, input.attempt);
}

export function prepareClaimPreparationPostStatement(
  db: D1Database,
  input: {
    readonly kind: string;
    readonly key: string;
    readonly payload: string;
    readonly now: string;
    readonly leaseMs: number;
    readonly allowFailed: number;
  },
): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES (lower(hex(randomblob(16))), ?, ${sqlJobKind(input.kind)}, ?, ${jobSql.to("claim")}, 1, ?, ?)
    ON CONFLICT(job_key) DO UPDATE SET
      state = ${jobSql.to("claim")},
      attempts = attempts + 1,
      error = NULL,
      finished_at = NULL,
      updated_at = excluded.updated_at
    WHERE kind = ${sqlJobKind(input.kind)}
      AND (
        state IN (${jobSql.from("claim")})
        OR (state IN (${jobSql.from("claimStale")}) AND julianday(updated_at) <= julianday(?) - ? / 86400000.0)
        OR (? = 1 AND state = ${jobSql.from("claimFailed")})
      )
    RETURNING ${JOB_COLUMNS}
  `).bind(input.key, input.payload, input.now, input.now, input.now, input.leaseMs, input.allowFailed);
}

export function prepareUpdatePreparationPostStatement(
  db: D1Database,
  input: {
    readonly kind: string;
    readonly id: string;
    readonly attempt: number;
    readonly fromState: "running" | "posting";
    readonly toState: "running" | "posting";
    readonly payload: string;
    readonly now: string;
  },
): D1PreparedStatement {
  return db.prepare(`
    UPDATE jobs
    SET state = ?, payload = ?, updated_at = ?
    WHERE id = ? AND kind = ${sqlJobKind(input.kind)} AND state = ? AND attempt_base + attempts = ?
    RETURNING ${JOB_COLUMNS}
  `).bind(input.toState, input.payload, input.now, input.id, input.fromState, input.attempt);
}

export function prepareDiscardPreparationPostStatement(
  db: D1Database,
  input: {
    readonly kind: string;
    readonly id: string;
    readonly attempt: number;
  },
): D1PreparedStatement {
  return db.prepare(`
    DELETE FROM jobs
    WHERE id = ? AND kind = ${sqlJobKind(input.kind)} AND state IN (${jobSql.from("complete")}) AND attempt_base + attempts = ?
      AND result_ref IS NULL
      AND NOT EXISTS (SELECT 1 FROM post_once_attempts WHERE job_key = jobs.job_key AND origin = 'attempt')
  `).bind(input.id, input.attempt);
}

export function prepareStartFoundingRanksJobStatement(
  db: D1Database,
  input: {
    readonly passKey: string;
    readonly token: string;
    readonly now: string;
  },
): D1PreparedStatement {
  return db.prepare(`INSERT OR IGNORE INTO jobs (id, job_key, kind, payload, state, created_at, updated_at)
      VALUES (?, ?, 'founding_ranks', ?, ${jobSql.to("claim")}, ?, ?)`)
    .bind(input.passKey, input.passKey, input.token, input.now, input.now);
}

export function prepareFoundingRanksPostsJobStatement(
  db: D1Database,
  input: {
    readonly passKey: string;
    readonly channelId: string;
    readonly now: string;
    readonly token: string;
    readonly matchSql: string;
  },
): D1PreparedStatement {
  return db.prepare(`INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at)
      SELECT ? || ':' || m.id, ? || ':' || m.id, 'raid_command_post',
        json_object('channel_id', ?, 'message', json_object(
          'content', (SELECT c.first_name || ' ' || c.last_name FROM characters c
            WHERE c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL ORDER BY c.id LIMIT 1)
            || ' (' || m.rank || ' -> Raider; Founding Member kept).',
          'allowed_mentions', json_object('parse', json('[]')))), ${jobSql.initial()}, ?, ?
      FROM members m WHERE ${input.matchSql} AND ${FOUNDING_PASS_OWNED_SQL}`)
    .bind(input.passKey, input.passKey, input.channelId, input.now, input.now, input.passKey, input.token);
}

export const FOUNDING_PASS_OWNED_SQL = `EXISTS (SELECT 1 FROM jobs WHERE job_key = ? AND payload = ? AND state = ${jobSql.from("renew")})`;

export const jobPostOnceFence = (jobId: string, attempt: number, errorMessage = "Raid post result was not stored"): PostOnceFence => ({
  existsSql: `SELECT 1 FROM jobs WHERE id = ? AND state = ${jobSql.from("setPostingResult")} AND attempt_base + attempts = ?`,
  bindings: [jobId, attempt],
  errorMessage,
});

export const jobRunningPostOnceFence = (jobId: string, attempt: number, errorMessage: string): PostOnceFence => ({
  existsSql: `SELECT 1 FROM jobs WHERE id = ? AND state = ${jobSql.from("renew")} AND attempt_base + attempts = ?`,
  bindings: [jobId, attempt],
  errorMessage,
});

export function prepareCompleteFoundingRanksJobStatement(
  db: D1Database,
  input: {
    readonly passKey: string;
    readonly token: string;
    readonly now: string;
  },
): D1PreparedStatement {
  return db.prepare(`UPDATE jobs SET state = ${jobSql.to("complete")}, updated_at = ?, finished_at = ?
      WHERE job_key = ? AND payload = ? AND state = ${jobSql.from("renew")}`)
    .bind(input.now, input.now, input.passKey, input.token);
}

const SETTLE_UNDELIVERED_RUN_JOB_SQL = `WITH run AS (SELECT state, lease_until FROM bot_runs WHERE run_id = ?)
    UPDATE jobs SET
      state = CASE WHEN (SELECT state FROM run) = ${BOT_RUN_DONE_SQL} THEN ${jobSql.to("complete")} ELSE ${jobSql.to("fail")} END,
      error = CASE WHEN (SELECT state FROM run) = ${BOT_RUN_DONE_SQL} THEN NULL ELSE ? END,
      finished_at = ?, updated_at = ?
    WHERE id = ? AND attempt_base + attempts = ? AND state IN (${jobSql.from("fail")})
      AND NOT EXISTS (SELECT 1 FROM run WHERE state = ${BOT_RUN_RUNNING_SQL} AND lease_until > ?)
    RETURNING state`;

const REOPEN_DONE_KIND_JOB_SQL = `UPDATE jobs SET state = ${jobSql.to("reopenDone")}, finished_at = NULL, attempt_base = attempt_base + attempts + 1, attempts = 0, updated_at = ? WHERE id = ? AND kind = ? AND state = ${jobSql.from("reopenDone")}`;

export function prepareSettleUndeliveredRunJobStatement(
  db: D1Database,
  input: {
    readonly runId: string;
    readonly jobId: string;
    readonly attempt: number;
    readonly error: string;
    readonly now: string;
  },
): D1PreparedStatement {
  return db.prepare(SETTLE_UNDELIVERED_RUN_JOB_SQL)
    .bind(input.runId, input.error, input.now, input.now, input.jobId, input.attempt, input.now);
}

export function prepareReopenDoneKindJobStatement(
  db: D1Database,
  input: {
    readonly jobId: string;
    readonly kind: string;
    readonly now: string;
  },
): D1PreparedStatement {
  return db.prepare(REOPEN_DONE_KIND_JOB_SQL)
    .bind(input.now, input.jobId, input.kind);
}

class JobsValidationError extends Data.TaggedError("JobsValidationError")<{
  readonly operation: string;
  readonly field: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

class JobInsertMissing extends Data.TaggedError("JobInsertMissing")<{
  readonly operation: string;
  readonly jobKey: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

async function readJob(db: D1Database, id: string): Promise<JobRecord | null> {
  const row = await db
    .prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`)
    .bind(id)
    .first<RawJobRow>();

  return row === null ? null : decodeJobRecord(row);
}

async function updateJob(
  db: D1Database,
  query: string,
  values: readonly D1Value[],
): Promise<JobRecord | null> {
  const row = await db.prepare(`${query} RETURNING ${JOB_COLUMNS}`).bind(...values).first<RawJobRow>();

  return row === null ? null : decodeJobRecord(row);
}

export interface JobsService {
  readonly listRecoverable: (actor: Actor, input: RecoverableJobsInput) => Effect.Effect<readonly JobRecord[], D1Failed>;
  readonly listExpiredAtLimit: (actor: Actor, input: ExpiredAtLimitJobsInput) => Effect.Effect<readonly JobRecord[], D1Failed>;
  readonly reserveDailyAiCall: (actor: Actor, input: DailyAiCallInput) => Effect.Effect<boolean, D1Failed>;
  readonly create: (actor: Actor, input: CreateJobInput) => Effect.Effect<CreatedJob, D1Failed>;
  readonly get: (actor: Actor, input: JobIdInput) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly markEnqueued: (actor: Actor, input: JobUpdateInput) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly reserveDispatch: (actor: Actor, input: ClaimJobInput) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly releaseDispatch: (actor: Actor, input: ReleaseDispatchInput) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly claim: (actor: Actor, input: ClaimJobInput, onClaim?: JobClaimListener | undefined) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly startPosting: (actor: Actor, input: JobAttemptInput) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly setPostingResult: (actor: Actor, input: JobResultInput) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly complete: (actor: Actor, input: CompleteJobInput) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly retry: (actor: Actor, input: RetryJobInput) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly deferToCreated: (input: JobAttemptInput) => Effect.Effect<void, D1Failed>;
  readonly requeue: (input: JobAttemptInput) => Effect.Effect<void, D1Failed>;
  readonly reopen: (actor: Actor, input: ReopenJobInput) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly resetDone: (id: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly reopenDone: (id: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly markCreatedEnqueued: (id: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly renewRunning: (id: string, attempt: number, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly upsertRetryDirectMessage: (input: { readonly id: string; readonly payload: string; readonly now: string; readonly recipientId: string }) => Effect.Effect<boolean, D1Failed>;
  readonly claimSettlement: (input: { readonly id: string; readonly kind: string; readonly payload: string; readonly now: string }) => Effect.Effect<string | null, D1Failed>;
  readonly deferRunningWithWakeAt: (input: { readonly id: string; readonly attempt: number; readonly now: string; readonly wakeAt: string }) => Effect.Effect<void, D1Failed>;
  readonly releaseRunningToCreated: (input: { readonly id: string; readonly attempt: number; readonly now: string }) => Effect.Effect<void, D1Failed>;
  readonly fail: (actor: Actor, input: FailJobInput) => Effect.Effect<JobRecord | null, D1Failed>;
}

function createJobsService(db: D1Database): JobsService {
  return JobsStore.of({
    create: (actor, input) => tryD1("jobs.create", async () => {
      assertActor(actor);

      const result = await db
        .prepare(`
          INSERT OR IGNORE INTO jobs (
            id, job_key, kind, payload, state, attempts,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ${jobSql.initial()}, 0, ?, ?)
        `)
        .bind(
          input.id,
          input.job_key,
          input.kind,
          input.payload,
          input.now,
          input.now,
        )
        .run();

      const rawJob = await db
        .prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE job_key = ?`)
        .bind(input.job_key)
        .first<RawJobRow>();

      return { created: result.meta.changes === 1, job: rawJob === null ? null : decodeJobRecord(rawJob) };
    }).pipe(Effect.flatMap(({ created, job }) =>
      job === null
        ? Effect.fail(new D1Failed({
          operation: "jobs.create",
          cause: new JobInsertMissing({
            operation: "jobs.create",
            jobKey: input.job_key,
            reason: "job ledger insert did not return a row",
          }),
        }))
        : Effect.succeed({ created, job }))),

    get: (actor, input) => tryD1("jobs.get", async () => {
      assertActor(actor);

      return readJob(db, input.id);
    }),

    listRecoverable: (actor, input) => tryD1("jobs.listRecoverable", async () => {
      assertActor(actor);

      if (input.kinds.length === 0) {
        return [];
      }

      const placeholders = input.kinds.map(() => "?").join(", ");

      const rows = await db
        .prepare(`
          SELECT ${JOB_COLUMNS}
          FROM jobs
          WHERE kind IN (${placeholders})
            AND ${RECOVERABLE_JOB_SQL}
          ORDER BY updated_at ASC, created_at ASC, id ASC
          LIMIT 100
        `)
        .bind(...input.kinds, input.now, input.stale_after_ms ?? DEFAULT_JOB_STALE_AFTER_MS)
        .all<RawJobRow>();

      return rows.results.map(decodeJobRecord);
    }),

    listExpiredAtLimit: (actor, input) => tryD1("jobs.listExpiredAtLimit", async () => {
      assertActor(actor);

      if (!Number.isInteger(input.minAttempts) || input.minAttempts < 1) {
        throw new JobsValidationError({ operation: "jobs.listExpiredAtLimit", field: "minAttempts", reason: "minAttempts must be a positive integer" });
      }

      if (!Number.isFinite(input.defaultStaleAfterMs) || input.defaultStaleAfterMs <= 0) {
        throw new JobsValidationError({ operation: "jobs.listExpiredAtLimit", field: "defaultStaleAfterMs", reason: "defaultStaleAfterMs must be a positive number" });
      }

      const excluded = input.excludeKinds ?? [];
      const customKinds: string[] = [];
      const conditions: string[] = [];
      const values: D1Value[] = [input.minAttempts];
      let excludeClause = "";

      if (excluded.length > 0) {
        excludeClause = `AND kind NOT IN (${excluded.map(() => "?").join(", ")})`;
        values.push(...excluded);
      }

      for (const bucket of input.leaseBuckets ?? []) {
        if (bucket.kinds.length === 0) continue;

        if (!Number.isFinite(bucket.stale_after_ms) || bucket.stale_after_ms < 0) {
          throw new JobsValidationError({ operation: "jobs.listExpiredAtLimit", field: "stale_after_ms", reason: "stale_after_ms must be a non-negative number" });
        }

        customKinds.push(...bucket.kinds);
        const placeholders = bucket.kinds.map(() => "?").join(", ");

        if (bucket.stale_after_ms === 0) {
          conditions.push(`kind IN (${placeholders})`);
          values.push(...bucket.kinds);
        } else {
          conditions.push(`(kind IN (${placeholders}) AND julianday(updated_at) <= julianday(?) - ? / 86400000.0)`);
          values.push(...bucket.kinds, input.now, bucket.stale_after_ms);
        }
      }

      if (customKinds.length > 0) {
        const placeholders = customKinds.map(() => "?").join(", ");
        conditions.push(`(kind NOT IN (${placeholders}) AND julianday(updated_at) <= julianday(?) - ? / 86400000.0)`);
        values.push(...customKinds, input.now, input.defaultStaleAfterMs);
      } else {
        conditions.push("julianday(updated_at) <= julianday(?) - ? / 86400000.0");
        values.push(input.now, input.defaultStaleAfterMs);
      }

      const rows = await db
        .prepare(`
          SELECT ${JOB_COLUMNS}
          FROM jobs
          WHERE state IN (${jobSql.from("fail")})
            AND attempts >= ?
            ${excludeClause}
            AND (${conditions.join(" OR ")})
          ORDER BY updated_at ASC, created_at ASC, id ASC
          LIMIT 100
        `)
        .bind(...values)
        .all<RawJobRow>();

      return rows.results.map(decodeJobRecord);
    }),

    reserveDailyAiCall: (actor, input) => tryD1("jobs.reserveDailyAiCall", async () => {
      assertActor(actor);

      if (input.kind.length === 0) {
        throw new JobsValidationError({ operation: "jobs.reserveDailyAiCall", field: "kind", reason: "kind must not be empty" });
      }

      if (!Number.isInteger(input.limit) || input.limit < 1) {
        throw new JobsValidationError({ operation: "jobs.reserveDailyAiCall", field: "limit", reason: "limit must be a positive integer" });
      }

      const timestamp = Date.parse(input.now);
      const parsed = Number.isFinite(timestamp) ? DateTime.make(timestamp) : Option.none();

      if (Option.isNone(parsed)) {
        throw new JobsValidationError({ operation: "jobs.reserveDailyAiCall", field: "now", reason: "now must be an ISO timestamp" });
      }

      const now = DateTime.formatIso(parsed.value);
      const day = now.slice(0, 10);
      const id = `ai-budget:${day}:${input.kind}`;

      const result = await db
        .prepare(`
          INSERT INTO jobs (
            id, job_key, kind, payload, state, attempts,
            created_at, updated_at, finished_at
          ) VALUES (?, ?, 'ai_budget', ?, ${jobSql.to("complete")}, 1, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            state = ${jobSql.to("complete")},
            attempts = attempts + 1,
            updated_at = excluded.updated_at,
            finished_at = excluded.finished_at,
            result_ref = NULL,
            error = NULL
          WHERE kind = 'ai_budget'
            AND job_key = excluded.job_key
            AND attempts < ?
        `)
        .bind(
          id,
          id,
          JSON.stringify({ kind: input.kind }),
          now,
          now,
          now,
          input.limit,
        )
        .run();

      return result.meta.changes === 1;
    }),

    markEnqueued: (actor, input) => tryD1("jobs.markEnqueued", async () => {
      assertActor(actor);

      return updateJob(db, `
        UPDATE jobs
        SET state = ${jobSql.to("enqueue")}, updated_at = ?
        WHERE id = ? AND state = ${jobSql.from("enqueue")}
      `, [input.now, input.id]);
    }),

    reserveDispatch: (actor, input) => tryD1("jobs.reserveDispatch", async () => {
      assertActor(actor);

      const staleAfterMs = input.stale_after_ms ?? DEFAULT_JOB_STALE_AFTER_MS;

      if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0) {
        throw new JobsValidationError({ operation: "jobs.reserveDispatch", field: "stale_after_ms", reason: "stale_after_ms must be a positive number" });
      }

      return updateJob(
        db,
        `
          UPDATE jobs
          SET state = ${jobSql.to("recover")}, updated_at = ?
          WHERE id = ? AND ${RECOVERABLE_JOB_SQL}
        `,
        [input.now, input.id, input.now, staleAfterMs],
      );
    }),

    releaseDispatch: (actor, input) => tryD1("jobs.releaseDispatch", async () => {
      assertActor(actor);

      return updateJob(
        db,
        `
          UPDATE jobs
          SET state = ${jobSql.to("releaseDispatch")}, updated_at = ?
          WHERE id = ? AND state = ${jobSql.from("releaseDispatch")} AND updated_at = ? AND attempt_base + attempts = ?
        `,
        [input.updated_at, input.id, input.reserved_at, input.attempt],
      );
    }),

    claim: (actor, input, onClaim) => tryD1("jobs.claim", async () => {
      assertActor(actor);

      return updateJob(
        db,
        `
          UPDATE jobs
          SET state = ${jobSql.to("claim")}, attempts = attempts + 1, updated_at = ?
          WHERE id = ? AND ${CLAIMABLE_JOB_SQL}
        `,
        [input.now, input.id, input.now, input.stale_after_ms ?? DEFAULT_JOB_STALE_AFTER_MS],
      );
    }).pipe(Effect.tap(claimed => {
      if (claimed === null || onClaim === undefined) return Effect.void;

      return Effect.sync(() => { onClaim(claimed); });
    })),

    startPosting: (actor, input) => tryD1("jobs.startPosting", async () => {
      assertActor(actor);

      return updateJob(db, `
        UPDATE jobs
        SET state = ${jobSql.to("startPosting")}, updated_at = ?
        WHERE id = ? AND state = ${jobSql.from("startPosting")} AND attempt_base + attempts = ?
      `, [input.now, input.id, input.attempt]);
    }),

    setPostingResult: (actor, input) => tryD1("jobs.setPostingResult", async () => {
      assertActor(actor);

      return updateJob(db, `
        UPDATE jobs
        SET result_ref = ?, updated_at = ?
        WHERE id = ? AND state = ${jobSql.from("setPostingResult")} AND attempt_base + attempts = ?
      `, [input.result_ref, input.now, input.id, input.attempt]);
    }),

    complete: (actor, input) => tryD1("jobs.complete", async () => {
      assertActor(actor);

      const result = input.result_ref === undefined ? "" : "result_ref = ?, ";
      const values: D1Value[] = [input.now, input.now, input.id, input.attempt];

      if (input.result_ref !== undefined) values.unshift(input.result_ref);

      return updateJob(db, `
        UPDATE jobs
        SET state = ${jobSql.to("complete")}, ${result}finished_at = ?, updated_at = ?
        WHERE id = ? AND state IN (${jobSql.from("complete")}) AND attempt_base + attempts = ?
      `, values);
    }),

    retry: (actor, input) => tryD1("jobs.retry", async () => {
      assertActor(actor);

      if (input.retry_after === undefined) {
        return updateJob(db, `
          UPDATE jobs
          SET state = ${jobSql.to("retry")}, error = NULL, finished_at = NULL, updated_at = ?
          WHERE id = ? AND state IN (${jobSql.from("retry")}) AND attempt_base + attempts = ?
        `, [input.now, input.id, input.attempt]);
      }

      if (input.retry_after === null) {
        return updateJob(db, `
          UPDATE jobs
          SET state = ${jobSql.to("retry")}, error = NULL, finished_at = NULL,
              payload = CASE WHEN json_valid(payload) = 1 THEN json_remove(payload, '$.retry_after') ELSE payload END,
              updated_at = ?
          WHERE id = ? AND state IN (${jobSql.from("retry")}) AND attempt_base + attempts = ?
        `, [input.now, input.id, input.attempt]);
      }

      return updateJob(db, `
        UPDATE jobs
        SET state = ${jobSql.to("retry")}, error = NULL, finished_at = NULL,
            payload = CASE WHEN json_valid(payload) = 1 THEN json_set(payload, '$.retry_after', ?) ELSE payload END,
            updated_at = ?
        WHERE id = ? AND state IN (${jobSql.from("retry")}) AND attempt_base + attempts = ?
      `, [input.retry_after, input.now, input.id, input.attempt]);
    }),

    deferToCreated: input => Effect.asVoid(tryD1("jobs.deferToCreated", () =>
      db.prepare(`
        UPDATE jobs
        SET state = ${jobSql.to("deferCreated")}, attempt_base = attempt_base + 1, attempts = attempts - 1,
            error = NULL, finished_at = NULL, updated_at = ?
        WHERE id = ? AND state IN (${jobSql.from("deferCreated")}) AND attempt_base + attempts = ? AND attempts > 0
      `).bind(input.now, input.id, input.attempt).run())),

    requeue: input => Effect.asVoid(tryD1("jobs.requeue", () => (
      db.prepare(`
      UPDATE jobs SET state = ${jobSql.to("retry")}, error = NULL, updated_at = ?
      WHERE id = ? AND state IN (${jobSql.from("retry")}) AND attempt_base + attempts = ?
    `).bind(input.now, input.id, input.attempt).run()
    ))),

    reopen: (actor, input) => tryD1("jobs.reopen", async () => {
      assertActor(actor);
      const keepAttempts = input.keepAttempts ? 1 : 0;

      return updateJob(db, `
        UPDATE jobs
        SET state = ${jobSql.to("reopen")}, error = NULL, finished_at = NULL,
            attempt_base = attempt_base + 1 + CASE WHEN ? THEN 0 ELSE attempts END,
            attempts = CASE WHEN ? THEN attempts ELSE 0 END,
            updated_at = ?
        WHERE id = ? AND state = ${jobSql.from("reopen")}
          AND (finished_at IS NULL OR julianday(finished_at) <= julianday(?))
      `, [keepAttempts, keepAttempts, input.now, input.id, input.notBefore]);
    }),

    resetDone: (id, now) => tryD1("jobs.resetDone", async () => {
      await db.prepare(`UPDATE jobs SET state = ${jobSql.to("reopenDone")}, attempt_base = attempt_base + attempts + 1, attempts = 0, finished_at = NULL, updated_at = ? WHERE id = ? AND state = ${jobSql.from("reopenDone")}`)
        .bind(now, id).run();
    }),

    reopenDone: (id, now) => tryD1("jobs.reopenDone", async () => {
      await db.prepare(`UPDATE jobs SET state = ${jobSql.to("reopenDone")}, attempt_base = attempt_base + 1, finished_at = NULL, updated_at = ? WHERE id = ? AND state = ${jobSql.from("reopenDone")}`)
        .bind(now, id).run();
    }),

    markCreatedEnqueued: (id, now) => tryD1("jobs.markCreatedEnqueued", async () => {
      await db.prepare(`UPDATE jobs SET state = ${jobSql.to("enqueue")}, updated_at = ? WHERE id = ? AND state = ${jobSql.from("enqueue")}`)
        .bind(now, id).run();
    }),

    renewRunning: (id, attempt, now) => tryD1("jobs.renewRunning", async () => {
      const result = await db.prepare(`UPDATE jobs SET updated_at = ? WHERE id = ? AND attempt_base + attempts = ? AND state = ${jobSql.from("renew")}`)
        .bind(now, id, attempt).run();

      return result.meta.changes === 1;
    }),

    upsertRetryDirectMessage: input => tryD1("jobs.upsertRetryDirectMessage", async () => {
      const queued = await db.prepare(`
        INSERT INTO jobs (
          id, job_key, kind, payload, state, attempts,
          created_at, updated_at
        ) VALUES (?, ?, 'raid_command_post', ?, ${jobSql.initial()}, 0, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          payload = excluded.payload,
          state = ${jobSql.to("reopenDone")},
          attempt_base = jobs.attempt_base + jobs.attempts + 1,
          attempts = 0,
          error = NULL,
          finished_at = NULL,
          updated_at = excluded.updated_at
        WHERE jobs.kind = 'raid_command_post'
          AND jobs.job_key = excluded.job_key
          AND jobs.state = ${jobSql.from("reopenDone")}
          AND jobs.result_ref IS NULL
          AND jobs.error IS NULL
          AND json_valid(jobs.payload) = 1
          AND json_extract(jobs.payload, '$.recipient_id') = ?
          AND json_extract(jobs.payload, '$.channel_id') IS NULL
          AND json_extract(jobs.payload, '$.fallback_channel_id') IS NULL
      `).bind(input.id, input.id, input.payload, input.now, input.now, input.recipientId).run();

      return queued.meta.changes === 1;
    }),

    claimSettlement: input => tryD1("jobs.claimSettlement", async () =>
      (await db.prepare(`INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES (?, ?, ?, ?, ${jobSql.to("enqueue")}, 0, ?, ?)
    ON CONFLICT(id) DO UPDATE SET state = ${jobSql.to("enqueue")}, updated_at = excluded.updated_at
    WHERE jobs.job_key = excluded.job_key AND jobs.kind = excluded.kind AND jobs.state = ${jobSql.from("enqueue")} AND jobs.attempt_base + jobs.attempts = 0
    RETURNING id`).bind(input.id, input.id, input.kind, input.payload, input.now, input.now).first<{ readonly id: string }>())?.id ?? null),

    deferRunningWithWakeAt: input => Effect.asVoid(tryD1("jobs.deferRunningWithWakeAt", () =>
      db.prepare(`UPDATE jobs SET state = ${jobSql.to("defer")}, attempt_base = attempt_base + 1, attempts = attempts - 1, updated_at = ?,
                payload = json_set(payload, '$.wake_at', ?)
              WHERE id = ? AND state = ${jobSql.from("defer")} AND attempt_base + attempts = ?`).bind(input.now, input.wakeAt, input.id, input.attempt).run())),

    releaseRunningToCreated: input => Effect.asVoid(tryD1("jobs.releaseRunningToCreated", () =>
      db.prepare(`UPDATE jobs SET state = ${jobSql.to("releaseRunning")}, updated_at = ? WHERE id = ? AND state = ${jobSql.from("releaseRunning")} AND attempt_base + attempts = ?`).bind(input.now, input.id, input.attempt).run())),

    fail: (actor, input) => tryD1("jobs.fail", async () => {
      assertActor(actor);
      const stale = input.stale_after_ms;

      if (stale !== undefined && (!Number.isFinite(stale) || stale <= 0)) {
        throw new JobsValidationError({ operation: "jobs.fail", field: "stale_after_ms", reason: "stale_after_ms must be a positive number" });
      }

      const guard = stale === undefined
        ? `state IN (${jobSql.failOwned()}) AND attempt_base + attempts = ?`
        : `attempt_base + attempts = ? AND ${CLAIMABLE_JOB_SQL}`;

      const values: D1Value[] = [input.error, input.now, input.now, input.countUnclaimedDelivery ? 1 : 0, input.id, input.attempt];

      if (stale !== undefined) values.push(input.now, stale);

      return updateJob(db, `
        UPDATE jobs
        SET state = ${jobSql.to("fail")}, error = ?, finished_at = ?, updated_at = ?,
            attempts = attempts + CASE WHEN ? AND state IN (${jobSql.from("claim")}) THEN 1 ELSE 0 END
        WHERE id = ? AND ${guard}
      `, values);
    }),
  });
}

export class JobsStore extends Context.Service<JobsStore, JobsService>()("tiger/bot/JobsStore") {
  static layer(db: D1Database): Layer.Layer<JobsStore> {
    return Layer.succeed(JobsStore, createJobsService(db));
  }
}
