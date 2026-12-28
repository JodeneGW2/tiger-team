import {
  MAX_JOB_ATTEMPTS,
  afterFailure,
  afterMissedClaim,
  attemptLimitReached,
  isTerminalJobState,
  leaseFence,
  step,
  type JobEvent,
  type JobState,
} from "../../packages/core/src/lifecycle/job.ts";

type ConsumerId = 1 | 2;

type ConsumerPhase = "idle" | "claiming" | "working" | "failingLimit";

type ErrorKind = "transient" | "terminalDiscord" | "retryError";

interface ConsumerSlot {
  phase: ConsumerPhase;
  attempt: number;
  superseded: boolean;
  rowId: number;
}

const ATTEMPT_EXPLORATION_CAP = MAX_JOB_ATTEMPTS + 3;

const REOPENED_ATTEMPT_CAP = 2;

const DISCARD_CAP = 1;

let state: JobState = "created";

let attempts = 0;

let attemptBase = 0;

let rowId = 1;

let discards = 0;

let stale = false;

let consumers: Record<ConsumerId, ConsumerSlot> = {
  1: { phase: "idle", attempt: 0, superseded: false, rowId: 0 },
  2: { phase: "idle", attempt: 0, superseded: false, rowId: 0 },
};

let staleWriteHappened = false;

let leftEndWithoutReopen = false;

let leaseCollision = false;

let fenceDropped = false;

let terminalUnsettled = false;

function otherOf(consumer: ConsumerId): ConsumerId {
  return consumer === 1 ? 2 : 1;
}

function setConsumer(consumer: ConsumerId, phase: ConsumerPhase, attempt: number, superseded: boolean, row = consumers[consumer].rowId): void {
  consumers = { ...consumers, [consumer]: { phase, attempt, superseded, rowId: row } };
}

function applyOwn(slot: ConsumerSlot, event: JobEvent): boolean {
  return slot.rowId === rowId && applyStep(event, false);
}

function applyStep(event: JobEvent, isReopen: boolean): boolean {
  const beforeTerminal = isTerminalJobState(state);
  const beforeFence = leaseFence(attempts, attemptBase);
  const res = step(state, { attempts, attemptBase }, event);

  if (res === null) return false;

  if (beforeTerminal && !isReopen && res.value !== state) leftEndWithoutReopen = true;

  const afterFence = leaseFence(res.context.attempts, res.context.attemptBase);

  if (
    afterFence < beforeFence
    || ((isReopen || event.type === "claim" || event.type === "claimStale" || event.type === "claimFailed") && afterFence <= beforeFence)
  ) {
    fenceDropped = true;
  }

  state = res.value;
  attempts = res.context.attempts;
  attemptBase = res.context.attemptBase;

  return true;
}

export const enqueue = (): void => {
  if (applyStep({ type: "enqueue" }, false)) stale = false;
};

export const recover = (): void => {
  if (applyStep({ type: "recover", stale }, false)) stale = false;
};

export const deliver = (consumer: ConsumerId): void => {
  if (consumers[consumer].phase !== "idle" || isTerminalJobState(state)) return;

  setConsumer(consumer, attemptLimitReached({ attempts }) ? "failingLimit" : "claiming", leaseFence(attempts, attemptBase), false, rowId);
};

export const claim = (consumer: ConsumerId): void => {
  const currentFence = leaseFence(attempts, attemptBase);
  const attemptCap = attemptBase === 0 && rowId === 1 ? ATTEMPT_EXPLORATION_CAP : REOPENED_ATTEMPT_CAP;

  if (consumers[consumer].phase !== "claiming" || attempts >= attemptCap) return;

  if (consumers[consumer].rowId !== rowId) {
    setConsumer(consumer, "idle", 0, false);

    return;
  }

  const otherId = otherOf(consumer);
  const other = consumers[otherId];
  const liveLeaseHeld = !stale && (state === "running" || state === "posting") && other.phase === "working" && other.attempt === currentFence;
  const event: JobEvent = state === "running" || state === "posting" ? { type: "claimStale", stale } : { type: "claim" };

  if (!applyStep(event, false)) {
    const missed = afterMissedClaim({ state }, 120_000);

    if (missed.action === "ack" || missed.action === "retry") setConsumer(consumer, "idle", 0, false);

    return;
  }

  if (liveLeaseHeld) leaseCollision = true;

  if (other.phase === "working") setConsumer(otherId, other.phase, other.attempt, true);
  stale = false;
  setConsumer(consumer, "working", leaseFence(attempts, attemptBase), false);
};

export const failAtLimit = (consumer: ConsumerId): void => {
  if (consumers[consumer].phase !== "failingLimit") return;

  if (applyOwn(consumers[consumer], { type: "fail", attempt: consumers[consumer].attempt, stale })) {
    const otherId = otherOf(consumer);
    const other = consumers[otherId];

    if (other.phase === "working") setConsumer(otherId, other.phase, other.attempt, true);
    stale = false;
  }

  setConsumer(consumer, "idle", 0, false);
};

export const leaseExpire = (): void => {
  if (!stale && (state === "enqueued" || state === "running" || state === "posting")) stale = true;
};

export const startPosting = (consumer: ConsumerId): void => {
  const slot = consumers[consumer];

  if (slot.phase !== "working") return;

  if (applyOwn(slot, { type: "startPosting", attempt: slot.attempt })) {
    if (slot.superseded) staleWriteHappened = true;
  } else if (slot.superseded) {
    setConsumer(consumer, "idle", 0, false);
  }
};

export const complete = (consumer: ConsumerId): void => {
  const slot = consumers[consumer];

  if (slot.phase !== "working") return;

  if (applyOwn(slot, { type: "complete", attempt: slot.attempt })) {
    if (slot.superseded) staleWriteHappened = true;
    stale = false;
  }

  setConsumer(consumer, "idle", 0, false);
};

export const defer = (consumer: ConsumerId): void => {
  const slot = consumers[consumer];

  if (slot.phase !== "working" || attemptBase > 0 || rowId > 1) return;

  if (applyOwn(slot, { type: "defer", attempt: slot.attempt })) {
    if (slot.superseded) staleWriteHappened = true;
    stale = false;
    setConsumer(consumer, "working", slot.attempt, true);

    return;
  }

  setConsumer(consumer, "idle", 0, false);
};

export const failOrRetry = (consumer: ConsumerId, errorKind: ErrorKind): void => {
  const slot = consumers[consumer];

  if (slot.phase !== "working") return;

  if (slot.rowId !== rowId) {
    setConsumer(consumer, "idle", 0, false);

    return;
  }

  const released = applyStep({ type: "retry", attempt: slot.attempt }, false);

  if (released) {
    if (slot.superseded) staleWriteHappened = true;
    stale = false;
  }

  const decision = afterFailure(
    { state, attempts, lease: leaseFence(attempts, attemptBase) },
    {
      retryDelaySeconds: errorKind === "retryError" ? 60 : null,
      status: errorKind === "terminalDiscord" ? 403 : 503,
      code: errorKind === "terminalDiscord" ? 50013 : null,
      claimedAttempt: slot.attempt,
      preparationPost: false,
      defaultRetryDelaySeconds: 900,
    },
  );

  if (decision.action === "fail") {
    const currentFence = leaseFence(attempts, attemptBase);

    const failEvent: JobEvent = decision.ownsAttempt
      ? { type: "fail", attempt: currentFence, owned: true }
      : { type: "fail", attempt: currentFence, stale };

    if (applyStep(failEvent, false)) {
      if (decision.ownsAttempt && slot.superseded) staleWriteHappened = true;
      stale = false;
    } else if (released && decision.ownsAttempt && !slot.superseded) {
      terminalUnsettled = true;
    }
  }

  setConsumer(consumer, "idle", 0, false);
};

export const reopen = (keepAttempts: boolean): void => {
  if (attemptBase > 0 || rowId > 1) return;

  if (state === "failed" && applyStep({ type: "reopen", eligible: true, keepAttempts }, true)) {
    stale = false;
  } else if (state === "done" && applyStep({ type: "reopenDone", keepAttempts }, true)) {
    stale = false;
  }
};

export const discard = (): void => {
  if (discards >= DISCARD_CAP) return;

  discards += 1;
  rowId += 1;
  state = "created";
  attempts = 0;
  attemptBase = 0;
  stale = false;

  for (const id of [1, 2] as const) {
    const slot = consumers[id];

    if (slot.phase === "working") setConsumer(id, slot.phase, slot.attempt, true);
  }
};

export const oneLiveLease = (): boolean => {
  if (leaseCollision) return false;
  const active = state === "running" || state === "posting";
  const fence = leaseFence(attempts, attemptBase);
  const c1Live = active && consumers[1].phase === "working" && consumers[1].rowId === rowId && consumers[1].attempt === fence;
  const c2Live = active && consumers[2].phase === "working" && consumers[2].rowId === rowId && consumers[2].attempt === fence;

  return !(c1Live && c2Live);
};

export const staleWriteRefused = (): boolean => !staleWriteHappened;

export const retryBound = (): boolean => attempts <= MAX_JOB_ATTEMPTS + 1;

export const endStateNeedsReopen = (): boolean => !leftEndWithoutReopen;

export const fenceMonotonic = (): boolean => !fenceDropped;

export const terminalSettles = (): boolean => !terminalUnsettled;
