import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import { isoMillis } from "./iso-millis.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { D1Failed, tryD1 } from "./d1.ts";
import {
  JobsStore,
  prepareReopenDoneKindJobStatement,
  prepareSettleUndeliveredRunJobStatement,
  type JobClaimListener,
  type JobRecord,
} from "./jobs-store.ts";

export const RUN_JOB_KIND = "bot_request_run";

export const RUN_LEASE_MS = 45_000;

export const RUN_JOB_PREFIX = "bot-run:";

export const runJobId = (runId: string): string => RUN_JOB_PREFIX + runId;

export const BOT_RUNNER_ACTOR = { member_id: "bot-runner" } as const;

export type RunOwner = "hook" | "runner";

export interface RunRecord {
  readonly run_id: string;
  readonly owner: RunOwner;
  readonly conversation_key: string;
  readonly state: "queued" | "running" | "done";
  readonly budget: string | null;
  readonly lease_owner: string | null;
  readonly lease_until: string | null;
  readonly started_ms: number | null;
  readonly progress_id: string | null;
  readonly progress_text: string | null;
  readonly created_at: string;
}

export interface PinRunInput {
  readonly id: string;
  readonly channel: string;
  readonly requester: string;
  readonly budget: string;
  readonly now: string;
}

export type LeaseResult =
  | { readonly status: "taken" | "gone" | "blocked" }
  | { readonly status: "busy"; readonly until: string };

export type RunJobSettlement =
  | { readonly state: "done" | "failed" | "unchanged" }
  | { readonly state: "busy"; readonly leaseUntil: string };

export interface RequestState {
  readonly channel_id: string;
  readonly requester_id: string;
  readonly reply_id: string | null;
  readonly lease_until: string | null;
}

export interface OpenRun {
  readonly run_id: string;
  readonly conversation_key: string;
}

const READ_RUN_SQL = "SELECT * FROM bot_runs WHERE run_id = ?";

const PIN_RUN_SQL = `INSERT INTO bot_runs (run_id, owner, conversation_key, state, budget, loop, created_at)
    VALUES (?, 'runner', ?, 'queued', ?, 'agent', ?) ON CONFLICT(run_id) DO UPDATE SET owner = owner RETURNING *`;

const TAKE_LEASE_SQL = `UPDATE bot_runs SET state = 'running', lease_owner = ?, lease_until = ?, started_ms = COALESCE(started_ms, ?)
    WHERE run_id = ? AND owner = 'runner' AND state IN ('queued', 'running') AND (lease_until IS NULL OR lease_until <= ?)
    AND NOT EXISTS (SELECT 1 FROM bot_runs older WHERE older.conversation_key = bot_runs.conversation_key AND older.owner = 'runner' AND older.state != 'done'
      AND CAST(older.run_id AS INTEGER) < CAST(bot_runs.run_id AS INTEGER))`;

const RENEW_LEASE_SQL = `UPDATE bot_runs SET lease_until = ?
    WHERE run_id = ? AND lease_owner = ? AND state = 'running'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', lease_until) > max(?, strftime('%Y-%m-%dT%H:%M:%fZ', unixepoch('now', 'subsec'), 'unixepoch'))`;

const RELEASE_LEASE_SQL = "UPDATE bot_runs SET state = 'queued', lease_owner = NULL, lease_until = NULL WHERE run_id = ? AND lease_owner = ? AND state = 'running'";

const FINISH_RUN_SQL = `UPDATE bot_runs SET state = 'done', lease_owner = NULL, lease_until = NULL, finished_at = ?
    WHERE run_id = ? AND state != 'done' AND lease_owner = ?`;

const LEASE_HELD_SQL = "SELECT 1 AS held FROM bot_runs WHERE run_id = ? AND lease_owner = ? AND state = 'running' AND lease_until > ?";

const RUN_OPEN_SQL = "SELECT 1 AS open FROM bot_runs WHERE run_id = ? AND state = 'running' AND lease_until > ?";

const CLAIM_FAILURE_SQL = `UPDATE bot_runs SET state = 'running', lease_owner = ?, lease_until = ?
    WHERE run_id = ? AND owner = 'runner' AND state != 'done' AND (lease_until IS NULL OR lease_until <= ?)`;

const NEXT_RUN_SQL = `SELECT run_id FROM bot_runs WHERE conversation_key = ? AND owner = 'runner' AND state != 'done'
    AND CAST(run_id AS INTEGER) > CAST(? AS INTEGER) ORDER BY CAST(run_id AS INTEGER) LIMIT 1`;

const SAVE_PROGRESS_SQL = "UPDATE bot_runs SET progress_id = ?, progress_text = ? WHERE run_id = ? AND lease_owner = ? AND state = 'running'";

const READ_TOOL_NOW_SQL = "SELECT tool_now FROM bot_runs WHERE run_id = ?";

const SET_TOOL_NOW_SQL = "UPDATE bot_runs SET tool_now = ? WHERE run_id = ? AND lease_owner IS ? AND state != 'done'";

const READ_REQUEST_SQL = "SELECT channel_id, requester_id, reply_id, lease_until FROM bot_requests WHERE message_id = ?";

const OPEN_RUNS_SQL = `SELECT run_id, conversation_key FROM bot_runs WHERE owner = 'runner' AND state != 'done'
      AND (lease_until IS NULL OR lease_until <= ?) ORDER BY CAST(run_id AS INTEGER) LIMIT 100`;

const withOperation = (operation: string) => (error: D1Failed): D1Failed =>
  new D1Failed({ operation, cause: error.cause });

function selectRun(db: D1Database, runId: string): Promise<RunRecord | null> {
  return db.prepare(READ_RUN_SQL).bind(runId).first<RunRecord>();
}

export class RunStore extends Context.Service<RunStore, {
  readonly pinRun: (input: PinRunInput) => Effect.Effect<RunRecord | null, D1Failed>;
  readonly takeLease: (runId: string, owner: string, nowMs: number) => Effect.Effect<LeaseResult, D1Failed>;
  readonly renewLease: (runId: string, owner: string, nowMs: number) => Effect.Effect<boolean, D1Failed>;
  readonly releaseLease: (runId: string, owner: string) => Effect.Effect<void, D1Failed>;
  readonly finishRun: (runId: string, owner: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly leaseHeld: (runId: string, owner: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly runOpen: (runId: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly claimFailure: (runId: string, owner: string, nowMs: number) => Effect.Effect<boolean, D1Failed>;
  readonly settleUndeliveredRunJob: (job: Pick<JobRecord, "id" | "lease">, now: string, error: string) => Effect.Effect<RunJobSettlement, D1Failed>;
  readonly readRun: (runId: string) => Effect.Effect<RunRecord | null, D1Failed>;
  readonly readToolNow: (runId: string) => Effect.Effect<string | null, D1Failed>;
  readonly setToolNow: (runId: string, owner: string | null, line: string) => Effect.Effect<void, D1Failed>;
  readonly readRequest: (runId: string) => Effect.Effect<RequestState | null, D1Failed>;
  readonly nextRun: (run: Pick<RunRecord, "run_id" | "conversation_key">) => Effect.Effect<string | null, D1Failed>;
  readonly saveProgress: (runId: string, owner: string, messageId: string, text: string) => Effect.Effect<void, D1Failed>;
  readonly reopenDoneJob: (runId: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly openRuns: (now: string) => Effect.Effect<readonly OpenRun[], D1Failed>;
  readonly readJob: (jobId: string) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly claimJob: (jobId: string, now: string, onClaim?: JobClaimListener | undefined) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly completeJob: (jobId: string, attempt: number, now: string) => Effect.Effect<void, D1Failed>;
  readonly retryJob: (jobId: string, attempt: number, now: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/RunStore") {
  static layer(db: D1Database): Layer.Layer<RunStore, never, JobsStore> {
    return Layer.effect(RunStore, Effect.map(JobsStore, jobs => RunStore.of({
      pinRun: input => tryD1("run.pinRun", () =>
        db.prepare(PIN_RUN_SQL).bind(input.id, `${input.channel}:${input.requester}`, input.budget, input.now).first<RunRecord>()),

      takeLease: (runId, owner, nowMs) => Effect.gen(function* () {
        const now = yield* isoMillis("run.takeLease", nowMs);
        const until = yield* isoMillis("run.takeLease", nowMs + RUN_LEASE_MS);

        return yield* tryD1("run.takeLease", async (): Promise<LeaseResult> => {
          const taken = await db.prepare(TAKE_LEASE_SQL).bind(owner, until, nowMs, runId, now).run();

          if (taken.meta.changes === 1) return { status: "taken" };
          const run = await selectRun(db, runId);

          if (run === null || run.owner !== "runner" || run.state === "done") return { status: "gone" };

          if (run.lease_until !== null && run.lease_until > now) return { status: "busy", until: run.lease_until };

          return { status: "blocked" };
        });
      }),

      renewLease: (runId, owner, nowMs) => Effect.gen(function* () {
        const until = yield* isoMillis("run.renewLease", nowMs + RUN_LEASE_MS);
        const now = yield* isoMillis("run.renewLease", nowMs);

        return yield* tryD1("run.renewLease", async () =>
          (await db.prepare(RENEW_LEASE_SQL).bind(until, runId, owner, now).run()).meta.changes === 1);
      }),

      releaseLease: (runId, owner) => Effect.asVoid(tryD1("run.releaseLease", () =>
        db.prepare(RELEASE_LEASE_SQL).bind(runId, owner).run())),

      finishRun: (runId, owner, now) => tryD1("run.finishRun", async () =>
        (await db.prepare(FINISH_RUN_SQL).bind(now, runId, owner).run()).meta.changes === 1),

      leaseHeld: (runId, owner, now) => tryD1("run.leaseHeld", async () =>
        await db.prepare(LEASE_HELD_SQL).bind(runId, owner, now).first() !== null),

      runOpen: (runId, now) => tryD1("run.runOpen", async () =>
        await db.prepare(RUN_OPEN_SQL).bind(runId, now).first() !== null),

      claimFailure: (runId, owner, nowMs) => Effect.gen(function* () {
        const until = yield* isoMillis("run.claimFailure", nowMs + RUN_LEASE_MS);
        const now = yield* isoMillis("run.claimFailure", nowMs);

        return yield* tryD1("run.claimFailure", async () =>
          (await db.prepare(CLAIM_FAILURE_SQL).bind(owner, until, runId, now).run()).meta.changes === 1);
      }),

      settleUndeliveredRunJob: (job, now, error) => tryD1("run.settleUndeliveredRunJob", async (): Promise<RunJobSettlement> => {
        const id = job.id.slice(RUN_JOB_PREFIX.length);

        const settled = await prepareSettleUndeliveredRunJobStatement(db, {
          runId: id,
          jobId: job.id,
          attempt: job.lease,
          error,
          now,
        }).first<{ readonly state: "done" | "failed" }>();

        if (settled !== null) return settled;
        const run = await selectRun(db, id);

        if (run?.state === "running" && run.lease_until !== null && run.lease_until > now) return { state: "busy", leaseUntil: run.lease_until };

        return { state: "unchanged" };
      }),

      readRun: runId => tryD1("run.readRun", () => selectRun(db, runId)),

      readToolNow: runId => tryD1("run.readToolNow", async () =>
        (await db.prepare(READ_TOOL_NOW_SQL).bind(runId).first<{ readonly tool_now: string | null }>())?.tool_now ?? null),

      setToolNow: (runId, owner, line) => Effect.asVoid(tryD1("run.setToolNow", () =>
        db.prepare(SET_TOOL_NOW_SQL).bind(line, runId, owner).run())),

      readRequest: runId => tryD1("run.readRequest", () =>
        db.prepare(READ_REQUEST_SQL).bind(runId).first<RequestState>()),

      nextRun: run => tryD1("run.nextRun", async () =>
        (await db.prepare(NEXT_RUN_SQL).bind(run.conversation_key, run.run_id).first<{ readonly run_id: string }>())?.run_id ?? null),

      saveProgress: (runId, owner, messageId, text) => Effect.asVoid(tryD1("run.saveProgress", () =>
        db.prepare(SAVE_PROGRESS_SQL).bind(messageId, text, runId, owner).run())),

      reopenDoneJob: (runId, now) => Effect.asVoid(tryD1("run.reopenDoneJob", () =>
        prepareReopenDoneKindJobStatement(db, { jobId: runJobId(runId), kind: RUN_JOB_KIND, now }).run())),

      openRuns: now => tryD1("run.openRuns", async () =>
        (await db.prepare(OPEN_RUNS_SQL).bind(now).all<OpenRun>()).results),

      readJob: jobId => jobs.get(BOT_RUNNER_ACTOR, { id: jobId }).pipe(Effect.mapError(withOperation("run.readJob"))),
      claimJob: (jobId, now, onClaim) => jobs.claim(BOT_RUNNER_ACTOR, { id: jobId, now, stale_after_ms: 0 }, onClaim).pipe(Effect.mapError(withOperation("run.claimJob"))),
      completeJob: (jobId, attempt, now) => Effect.asVoid(jobs.complete(BOT_RUNNER_ACTOR, { id: jobId, attempt, now }).pipe(Effect.mapError(withOperation("run.completeJob")))),
      retryJob: (jobId, attempt, now) => Effect.asVoid(jobs.retry(BOT_RUNNER_ACTOR, { id: jobId, attempt, now }).pipe(Effect.mapError(withOperation("run.retryJob")))),
    })));
  }
}
