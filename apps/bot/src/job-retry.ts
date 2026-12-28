import { afterMissedClaim } from "@tiger/core/lifecycle/job";
import * as Effect from "effect/Effect";
import { D1Failed } from "./stores/d1.ts";
import { DEFAULT_JOB_STALE_AFTER_MS, JobsStore, type Actor, type ClaimJobInput, type JobClaimListener, type JobLeaseBucket, type JobRecord } from "./stores/jobs-store.ts";
import { noopTelemetry, type TelemetryService } from "@tiger/core/telemetry";

export interface JobFailure {
  readonly status: number | null;
  readonly code: number | null;
}

export const JOB_ATTEMPT_LIMIT_ERROR = "Job attempt limit reached";

export const LAST_PULL_JOB_KINDS = ["raid_last_pull", "raid_last_pull_officers"] as const;

export const LAST_PULL_LEASE_MS = 60_000;

export const LAST_PULL_RETRY_DELAY_SECONDS = 30;

export function isLastPullJobKind(kind: string): boolean {
  return kind === "raid_last_pull" || kind === "raid_last_pull_officers";
}

export const CUSTOM_JOB_LEASES: readonly JobLeaseBucket[] = [
  { kinds: ["discord_admin_apply", "discord_admin_controls", "discord_admin_log"], stale_after_ms: 120_000 },
  { kinds: ["agent_eval_case"], stale_after_ms: 13 * 60_000 },
  { kinds: LAST_PULL_JOB_KINDS, stale_after_ms: LAST_PULL_LEASE_MS },
];

export class JobRetryError extends Error {
  public readonly delaySeconds: number;

  public constructor(delaySeconds: number, message = "Job will retry") {
    super(message);
    this.name = "JobRetryError";
    this.delaySeconds = delaySeconds;
  }
}

export function claimOrRetry(
  actor: Actor,
  input: ClaimJobInput & { readonly stale_after_ms: number },
  onClaim?: JobClaimListener,
): Effect.Effect<JobRecord | null, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const working = yield* jobs.claim(actor, input, onClaim);

    if (working !== null) return working;
    const current = yield* jobs.get(actor, { id: input.id });
    const decision = afterMissedClaim(current, input.stale_after_ms);

    if (decision.action === "ack") return null;

    return yield* Effect.fail(new D1Failed({ operation: "job-retry.claimOrRetry", cause: new JobRetryError(decision.delaySeconds, decision.message) }));
  });
}

export function jobLeaseMs(kind: string): number {
  for (const bucket of CUSTOM_JOB_LEASES) {
    if (bucket.kinds.includes(kind)) return bucket.stale_after_ms;
  }

  return DEFAULT_JOB_STALE_AFTER_MS;
}

export function logJobError(kind: string, { status, code }: JobFailure, final: boolean, name: string): void {
  console.error(JSON.stringify({ event: "job_error", kind, status, code, final, name }));
}

export function reportJobAttemptLimit(kind: string, area: "queue" | "agent-run" = "queue", report: TelemetryService = noopTelemetry): void {
  logJobError(kind, { status: null, code: null }, true, "JobAttemptLimit");
  report.event("job_failed", { kind, code: "job_attempt_limit", final: true });
  report.failure(area, kind, "job_attempt_limit", undefined);
}

export function failExpiredLimitJobEffect(
  actor: Actor,
  job: Pick<JobRecord, "id" | "kind" | "lease">,
  now: string,
): Effect.Effect<JobRecord | null, D1Failed, JobsStore> {
  return Effect.flatMap(JobsStore, jobs => jobs.fail(actor, {
    id: job.id,
    attempt: job.lease,
    now,
    error: JOB_ATTEMPT_LIMIT_ERROR,
    stale_after_ms: jobLeaseMs(job.kind),
  }));
}
