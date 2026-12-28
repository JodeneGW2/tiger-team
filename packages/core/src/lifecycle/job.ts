import * as Schema from "effect/Schema";
import { createFSM } from "xstate/fsm";
import { next, sourcesOf, sqlStateList, targetSql, type StateTable } from "./table.ts";

export const MAX_JOB_ATTEMPTS = 6;

export const JOB_STATES = [
  "created",
  "enqueued",
  "running",
  "posting",
  "done",
  "failed",
] as const;

export const JobState = Schema.Literals(JOB_STATES);

export type JobState = typeof JobState.Type;

export const JobContext = Schema.Struct({
  attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  attemptBase: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type JobContext = typeof JobContext.Type;

export const jobStates = {
  created: {
    on: {
      enqueue: { target: "enqueued" },
      recover: { target: "enqueued" },
      claim: { target: "running" },
      fail: { target: "failed" },
    },
  },
  enqueued: {
    on: {
      recover: { target: "enqueued" },
      releaseDispatch: { target: "created" },
      claim: { target: "running" },
      fail: { target: "failed" },
    },
  },
  running: {
    on: {
      recover: { target: "enqueued" },
      claimStale: { target: "running" },
      renew: {},
      startPosting: { target: "posting" },
      complete: { target: "done" },
      retry: { target: "created" },
      releaseRunning: { target: "created" },
      defer: { target: "enqueued" },
      deferCreated: { target: "created" },
      fail: { target: "failed" },
    },
  },
  posting: {
    on: {
      recover: { target: "enqueued" },
      claimStale: { target: "running" },
      setPostingResult: {},
      complete: { target: "done" },
      retry: { target: "created" },
      deferCreated: { target: "created" },
      fail: { target: "failed" },
    },
  },
  done: {
    on: {
      reopenDone: { target: "created" },
    },
  },
  failed: {
    on: {
      reopen: { target: "created" },
      claimFailed: { target: "running" },
    },
  },
} as const satisfies StateTable<JobState>;

export type JobEvent =
  | { readonly type: "enqueue" }
  | { readonly type: "recover"; readonly stale: boolean }
  | { readonly type: "releaseDispatch"; readonly attempt: number; readonly reservedAtMatches: boolean }
  | { readonly type: "claim" }
  | { readonly type: "claimStale"; readonly stale: boolean }
  | { readonly type: "claimFailed" }
  | { readonly type: "renew"; readonly attempt: number }
  | { readonly type: "startPosting"; readonly attempt: number }
  | { readonly type: "setPostingResult"; readonly attempt: number }
  | { readonly type: "complete"; readonly attempt: number }
  | { readonly type: "retry"; readonly attempt: number }
  | { readonly type: "releaseRunning"; readonly attempt: number }
  | { readonly type: "defer"; readonly attempt: number }
  | { readonly type: "deferCreated"; readonly attempt: number }
  | {
    readonly type: "fail";
    readonly attempt: number;
    readonly stale?: boolean | undefined;
    readonly owned?: boolean | undefined;
    readonly countUnclaimedDelivery?: boolean | undefined;
  }
  | { readonly type: "reopen"; readonly eligible: boolean; readonly keepAttempts: boolean }
  | { readonly type: "reopenDone"; readonly keepAttempts: boolean };

export type JobEventType = JobEvent["type"];

export const jobMachine = createFSM<JobContext, JobEvent, typeof jobStates>({
  initial: "created",
  context: { attempts: 0, attemptBase: 0 },
  states: jobStates,
});

export interface JobStepResult {
  readonly value: JobState;
  readonly context: JobContext;
}

export function isOpenJobState(state: JobState): boolean {
  return next(jobStates, state, "fail") !== null;
}

export function isTerminalJobState(state: JobState): boolean {
  return !isOpenJobState(state);
}

export function isUnclaimedJobState(state: JobState): boolean {
  return next(jobStates, state, "claim") !== null;
}

export function leaseFence(attempts: number, attemptBase: number): number {
  return attemptBase + attempts;
}

export function matchesAttempt(currentFence: number, expectedAttempt: number): boolean {
  return currentFence === expectedAttempt;
}

export function canRecoverJob(state: JobState, stale: boolean): boolean {
  if (next(jobStates, state, "recover") === null) return false;

  if (next(jobStates, state, "enqueue") !== null) return true;

  return stale;
}

export function canClaimJob(state: JobState, stale: boolean): boolean {
  if (next(jobStates, state, "claim") !== null) return true;

  return stale && next(jobStates, state, "claimStale") !== null;
}

export function canClaimStaleJob(state: JobState, stale: boolean): boolean {
  return stale && next(jobStates, state, "claimStale") !== null;
}

export function canReleaseDispatch(
  state: JobState,
  currentFence: number,
  expectedAttempt: number,
  reservedAtMatches: boolean,
): boolean {
  return next(jobStates, state, "releaseDispatch") !== null
    && matchesAttempt(currentFence, expectedAttempt)
    && reservedAtMatches;
}

export function canFailJob(
  state: JobState,
  currentFence: number,
  expectedAttempt: number,
  stale?: boolean,
): boolean {
  if (next(jobStates, state, "fail") === null) return false;

  if (!matchesAttempt(currentFence, expectedAttempt)) return false;

  if (stale === undefined) return true;

  return canClaimJob(state, stale);
}

export function canFailOwnedJob(state: JobState, currentFence: number, expectedAttempt: number): boolean {
  return canFailJob(state, currentFence, expectedAttempt) && state !== "enqueued";
}

export function canReopenJob(state: JobState, eligible: boolean): boolean {
  return next(jobStates, state, "reopen") !== null && eligible;
}

export function nextAttemptsOnClaim(attempts: number): number {
  return attempts + 1;
}

export function nextAttemptsOnDefer(attempts: number): number {
  return attempts - 1;
}

export function nextAttemptsOnFail(
  state: JobState,
  attempts: number,
  countUnclaimedDelivery: boolean,
): number {
  return countUnclaimedDelivery && isUnclaimedJobState(state) ? attempts + 1 : attempts;
}

export function nextAttemptsOnReopen(attempts: number, keepAttempts: boolean): number {
  return keepAttempts ? attempts : 0;
}

export function canStepJob(value: JobState, context: JobContext, event: JobEvent): boolean {
  if (next(jobStates, value, event.type) === null) return false;

  if (
    event.type === "enqueue"
    || event.type === "claim"
    || event.type === "claimFailed"
    || event.type === "reopenDone"
  ) {
    return true;
  }

  if (event.type === "recover") return canRecoverJob(value, event.stale);

  if (event.type === "claimStale") return canClaimStaleJob(value, event.stale);

  if (event.type === "reopen") return canReopenJob(value, event.eligible);

  const fence = leaseFence(context.attempts, context.attemptBase);

  if (event.type === "releaseDispatch") {
    return canReleaseDispatch(value, fence, event.attempt, event.reservedAtMatches);
  }

  if (event.type === "fail") return event.owned === true ? canFailOwnedJob(value, fence, event.attempt) : canFailJob(value, fence, event.attempt, event.stale);

  if (event.type === "deferCreated") return context.attempts > 0 && matchesAttempt(fence, event.attempt);

  return matchesAttempt(fence, event.attempt);
}

export function nextJobAttempts(value: JobState, attempts: number, event: JobEvent): number {
  if (event.type === "claim" || event.type === "claimStale" || event.type === "claimFailed") {
    return nextAttemptsOnClaim(attempts);
  }

  if (event.type === "defer") return nextAttemptsOnDefer(attempts);

  if (event.type === "deferCreated") return nextAttemptsOnDefer(attempts);

  if (event.type === "fail") {
    return nextAttemptsOnFail(value, attempts, event.countUnclaimedDelivery === true);
  }

  if (event.type === "reopen" || event.type === "reopenDone") {
    return nextAttemptsOnReopen(attempts, event.keepAttempts);
  }

  return attempts;
}

export function nextJobAttemptBase(context: JobContext, event: JobEvent): number {
  if (event.type === "defer") return context.attemptBase + 1;

  if (event.type === "deferCreated") return context.attemptBase + 1;

  if (event.type === "reopen" || event.type === "reopenDone") {
    return event.keepAttempts ? context.attemptBase + 1 : context.attemptBase + context.attempts + 1;
  }

  return context.attemptBase;
}

export function step(value: JobState, context: JobContext, event: JobEvent): JobStepResult | null {
  if (!canStepJob(value, context, event)) return null;

  const [transitioned] = jobMachine.transition(
    { ...jobMachine.initialState, value, context },
    event,
  );

  return {
    value: transitioned.value,
    context: {
      attempts: nextJobAttempts(value, context.attempts, event),
      attemptBase: nextJobAttemptBase(context, event),
    },
  };
}

export const jobSql = {
  initial: (): string => sqlStateList([jobMachine.initialState.value]),
  from: (eventType: JobEventType): string => sqlStateList(sourcesOf(jobStates, eventType)),
  to: (eventType: JobEventType): string => targetSql(jobStates, eventType, "Job"),
  failOwned: (): string => sqlStateList(sourcesOf(jobStates, "fail").filter(state => canFailOwnedJob(state, 0, 0))),
  freshRecoverSources: (): string => sqlStateList(
    sourcesOf(jobStates, "recover").filter(state => canRecoverJob(state, false)),
  ),
  staleRecoverSources: (): string => sqlStateList(
    sourcesOf(jobStates, "recover").filter(state => !canRecoverJob(state, false) && canRecoverJob(state, true)),
  ),
} as const;

export function isTerminalDiscordStatus(status: number | null, code: number | null): boolean {
  return code === 50007 || (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429);
}

export interface AttemptLimitInput {
  readonly attempts: number;
  readonly deadLetter?: boolean | undefined;
  readonly preparationPost?: boolean | undefined;
}

export function attemptLimitReached(job: AttemptLimitInput): boolean {
  if (job.preparationPost === true) return false;

  return job.deadLetter === true || job.attempts >= MAX_JOB_ATTEMPTS;
}

export type MissedClaimDecision =
  | { readonly action: "ack" }
  | { readonly action: "retry"; readonly delaySeconds: number; readonly message: string };

export function afterMissedClaim(
  current: { readonly state: JobState } | null,
  staleAfterMs: number,
): MissedClaimDecision {
  if (current === null || isTerminalJobState(current.state)) {
    return { action: "ack" };
  }

  return {
    action: "retry",
    delaySeconds: Math.ceil(staleAfterMs / 1000),
    message: `Job ${current.state} by another attempt`,
  };
}

export interface JobFailureInput {
  readonly retryDelaySeconds: number | null;
  readonly status: number | null;
  readonly code: number | null;
  readonly claimedAttempt: number | null;
  readonly preparationPost: boolean;
  readonly defaultRetryDelaySeconds: number;
}

export type JobFailureDecision =
  | {
    readonly action: "ack";
    readonly logRetryDelaySeconds: number | null;
    readonly reportError: boolean;
    readonly reportFinal: boolean;
  }
  | {
    readonly action: "retry";
    readonly delaySeconds: number;
    readonly logRetry: boolean;
    readonly reportError: boolean;
  }
  | {
    readonly action: "fail";
    readonly ownsAttempt: boolean;
  };

export function afterFailure(
  current: { readonly state: JobState; readonly attempts: number; readonly lease: number } | null,
  error: JobFailureInput,
): JobFailureDecision {
  const retryRequested = error.retryDelaySeconds !== null;

  const ownsAttempt = current !== null
    && error.claimedAttempt !== null
    && matchesAttempt(current.lease, error.claimedAttempt);

  const final = !error.preparationPost && !retryRequested && (
    (ownsAttempt && isTerminalDiscordStatus(error.status, error.code))
    || attemptLimitReached({ attempts: current?.attempts ?? 0 })
  );

  if (error.retryDelaySeconds !== null) {
    if (current !== null && isTerminalJobState(current.state)) {
      return {
        action: "ack",
        logRetryDelaySeconds: error.retryDelaySeconds,
        reportError: false,
        reportFinal: false,
      };
    }

    return {
      action: "retry",
      delaySeconds: error.retryDelaySeconds,
      logRetry: true,
      reportError: false,
    };
  }

  if (current !== null && isTerminalJobState(current.state)) {
    return {
      action: "ack",
      logRetryDelaySeconds: null,
      reportError: ownsAttempt,
      reportFinal: final && current.state === "failed",
    };
  }

  if (final && current !== null) {
    return {
      action: "fail",
      ownsAttempt,
    };
  }

  return {
    action: "retry",
    delaySeconds: error.defaultRetryDelaySeconds,
    logRetry: false,
    reportError: true,
  };
}
