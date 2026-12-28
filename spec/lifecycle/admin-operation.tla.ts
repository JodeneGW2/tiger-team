import {
  afterSendFailure,
  resolveOpenDecision,
  stepAdminEffect,
  stepAdminRequest,
  type AdminEffectMachineState,
  type AdminEffectState,
  type AdminLiveMatch,
  type AdminRequestMachineState,
  type AdminSnapshotKind,
} from "../../packages/core/src/lifecycle/admin-operation.ts";
import * as Match from "effect/Match";

type RunnerToken = "r1" | "r2";

type RunnerPhase = "idle" | "locked" | "probing" | "prepared" | "sending" | "gotAccepted" | "gotRefused" | "stepDone" | "stepFailed";

type DiscordOutcome = "accepted" | "refused" | "lostApplied" | "lostNotApplied";

type SettledRequestState = "none" | "applied" | "failed" | "expired" | "cancelled";

type EffectEvent = Parameters<typeof stepAdminEffect>[2];

interface RunnerSlot {
  phase: RunnerPhase;
  readState: AdminEffectState;
  readFence: RunnerToken | null;
}

interface RequestTrack {
  state: AdminRequestMachineState;
  confirmed: boolean;
  cancelled: boolean;
  firstSettled: SettledRequestState;
  settledChanged: boolean;
}

interface EffectTrack {
  state: AdminEffectMachineState;
  fence: RunnerToken | null;
  done: 0 | 1;
  wasApplied: boolean;
  kind: AdminSnapshotKind;
}

interface LockTrack {
  owner: RunnerToken | null;
  expired: boolean;
}

interface DiscordTrack {
  changedCount: 0 | 1 | 2;
  live: "before" | "after";
  unauthorizedSend: boolean;
}

let req: RequestTrack = { state: "none", confirmed: false, cancelled: false, firstSettled: "none", settledChanged: false };

let eff: EffectTrack = { state: "none", fence: null, done: 0, wasApplied: false, kind: "fields" };

let lock: LockTrack = { owner: null, expired: false };

let discord: DiscordTrack = { changedCount: 0, live: "before", unauthorizedSend: false };

let runners: Record<RunnerToken, RunnerSlot> = {
  r1: { phase: "idle", readState: "prepared", readFence: null },
  r2: { phase: "idle", readState: "prepared", readFence: null },
};

function setRunner(runner: RunnerToken, nextSlot: RunnerSlot): void {
  runners = { ...runners, [runner]: nextSlot };
}

function setPhase(runner: RunnerToken, phase: RunnerPhase): void {
  setRunner(runner, { ...runners[runner], phase });
}

function toSettled(state: AdminRequestMachineState): SettledRequestState {
  return state === "applied" || state === "failed" || state === "expired" || state === "cancelled" ? state : "none";
}

function updateRequestState(nextState: AdminRequestMachineState, flag?: "confirmed" | "cancelled"): void {
  const prevSettled = toSettled(req.state);
  const nextSettled = toSettled(nextState);

  req = {
    state: nextState,
    confirmed: req.confirmed || flag === "confirmed",
    cancelled: req.cancelled || flag === "cancelled",
    firstSettled: req.firstSettled === "none" && nextSettled !== "none" ? nextSettled : req.firstSettled,
    settledChanged: req.settledChanged || (prevSettled !== "none" && nextState !== prevSettled),
  };
}

function stepEffect(event: EffectEvent): boolean {
  const res = stepAdminEffect(eff.state, { fence: eff.fence, done: eff.done }, event);

  if (res === null) return false;

  const fence: RunnerToken | null = Match.value(res.context.fence).pipe(
    Match.withReturnType<RunnerToken | null>(),
    Match.when("r1", () => "r1"),
    Match.when("r2", () => "r2"),
    Match.orElse(() => null),
  );

  eff = {
    ...eff,
    state: res.value,
    fence,
    done: res.context.done,
    wasApplied: eff.wasApplied || (res.value === "applied" && res.context.done === 1),
  };

  return true;
}

function markRequestEffectsFailed(): void {
  stepEffect({ type: "settleFailureUncertain", guardPassed: true });
  stepEffect({ type: "settleFailureFailed", guardPassed: true });
}

function releaseAndIdle(runner: RunnerToken): void {
  if (lock.owner === runner) lock = { owner: null, expired: false };
  setPhase(runner, "idle");
}

export const createPending = (): void => {
  const res = stepAdminRequest(req.state, { isUndo: false }, { type: "insertPending" });

  if (res !== null) updateRequestState(res.value);
};

export const confirmRequest = (): void => {
  const res = stepAdminRequest(req.state, { isUndo: false }, { type: "confirm", requesterIsActiveOfficer: true });

  if (res !== null) updateRequestState(res.value, "confirmed");
};

export const cancelRequest = (): void => {
  const res = stepAdminRequest(req.state, { isUndo: false }, { type: "cancel", botRequestCancelled: true });

  if (res !== null) updateRequestState(res.value, "cancelled");
};

export const expireRequest = (): void => {
  const res = stepAdminRequest(req.state, { isUndo: false }, { type: "expire", expired: true });

  if (res !== null) updateRequestState(res.value);
};

export const acquireLock = (runner: RunnerToken): void => {
  if (req.state !== "applying" || runners[runner].phase !== "idle") return;

  if (lock.owner !== null && !lock.expired) return;

  if (runner === "r2" && runners.r1.phase === "idle" && eff.state === "none" && lock.owner === null) return;

  lock = { owner: runner, expired: false };
  setPhase(runner, "locked");
};

export const expireLock = (): void => {
  if (lock.owner === null || lock.expired) return;

  lock = { ...lock, expired: true };
};

export const prepareOrInspect = (runner: RunnerToken, kind: "fields" | "create"): void => {
  if (runners[runner].phase !== "locked") return;

  if (eff.state === "applied") {
    setPhase(runner, "stepDone");

    return;
  }

  const lockHeld = lock.owner === runner;

  if (eff.state === "none" || eff.state === "failed") {
    const ok = eff.state === "none"
      ? stepEffect({ type: "prepare", token: runner, lockHeld })
      : stepEffect({ type: "takePrepared", expectedState: "failed", expectedFence: eff.fence, token: runner, lockHeld });

    if (ok) {
      eff = { ...eff, kind };
      setPhase(runner, "prepared");
    } else {
      setPhase(runner, "idle");
    }

    return;
  }

  if (resolveOpenDecision(eff.state, eff.kind, "unread") === "take_prepared") {
    const ok = stepEffect({ type: "takePrepared", expectedState: eff.state, expectedFence: eff.fence, token: runner, lockHeld });
    setPhase(runner, ok ? "prepared" : "idle");

    return;
  }

  setRunner(runner, { phase: "probing", readState: eff.state, readFence: eff.fence });
};

export const resolveProbed = (runner: RunnerToken): void => {
  const slot = runners[runner];

  if (slot.phase !== "probing") return;

  const lockHeld = lock.owner === runner;
  const expectedState = slot.readState;
  const expectedFence = slot.readFence;
  setRunner(runner, { phase: "probing", readState: "prepared", readFence: null });

  const liveMatch: AdminLiveMatch = eff.kind === "create"
    ? (discord.live === "after" ? "created_found" : "created_missing")
    : (discord.live === "after" ? "matches_after" : "matches_before");

  const decision = resolveOpenDecision(expectedState, eff.kind, liveMatch);

  if (decision === "adopt_and_complete" || decision === "complete_from_live") {
    const took = stepEffect({ type: "takeSending", expectedState, expectedFence, token: runner, lockHeld });
    setPhase(runner, took && stepEffect({ type: "complete", fence: runner }) ? "stepDone" : "idle");

    return;
  }

  if (decision === "take_prepared") {
    const ok = stepEffect({ type: "takePrepared", expectedState, expectedFence, token: runner, lockHeld });
    setPhase(runner, ok ? "prepared" : "idle");

    return;
  }

  if (!stepEffect({ type: "takeSending", expectedState, expectedFence, token: runner, lockHeld })) {
    setPhase(runner, "idle");

    return;
  }

  stepEffect({ type: "closeUncertain", fence: runner });
  setPhase(runner, "stepFailed");
};

export const beginSend = (runner: RunnerToken): void => {
  if (runners[runner].phase !== "prepared") return;

  setPhase(runner, stepEffect({ type: "beginSending", token: runner, lockHeld: lock.owner === runner }) ? "sending" : "idle");
};

export const sendDiscord = (runner: RunnerToken, outcome: DiscordOutcome): void => {
  if (runners[runner].phase !== "sending") return;

  if (lock.owner !== runner) {
    if (afterSendFailure("fenced") === "reopen") stepEffect({ type: "reopen", fence: runner });
    setPhase(runner, "idle");

    return;
  }

  const unauthorized = discord.unauthorizedSend || eff.fence !== runner;

  if (outcome === "accepted") {
    discord = { changedCount: discord.changedCount === 0 ? 1 : 2, live: "after", unauthorizedSend: unauthorized };
    setPhase(runner, "gotAccepted");

    return;
  }

  if (outcome === "refused") {
    discord = { ...discord, unauthorizedSend: unauthorized };
    setPhase(runner, "gotRefused");

    return;
  }

  discord = outcome === "lostApplied"
    ? { changedCount: discord.changedCount === 0 ? 1 : 2, live: "after", unauthorizedSend: unauthorized }
    : { ...discord, unauthorizedSend: unauthorized };

  if (afterSendFailure("other") === "keep_sending") setPhase(runner, "idle");
};

export const finishAccepted = (runner: RunnerToken): void => {
  if (runners[runner].phase !== "gotAccepted") return;

  setPhase(runner, stepEffect({ type: "complete", fence: runner }) ? "stepDone" : "idle");
};

export const finishRefused = (runner: RunnerToken): void => {
  if (runners[runner].phase !== "gotRefused") return;

  if (afterSendFailure("refused") === "close_failed_and_check_lock") {
    stepEffect({ type: "closeFailed", fence: runner });
    setPhase(runner, lock.owner === runner ? "stepFailed" : "idle");
  }
};

export const settleApplied = (runner: RunnerToken): void => {
  if (runners[runner].phase !== "stepDone") return;

  const res = stepAdminRequest(req.state, { isUndo: false }, {
    type: "settleApplied",
    writerSupplied: false,
    lockHeld: lock.owner === runner,
    requireNotUndo: false,
    otherActiveUndo: false,
  });

  if (res !== null) updateRequestState(res.value);
  releaseAndIdle(runner);
};

export const settleFailed = (runner: RunnerToken): void => {
  if (runners[runner].phase !== "stepFailed") return;

  const res = stepAdminRequest(req.state, { isUndo: false }, {
    type: "settleFailed",
    writerSupplied: false,
    lockHeld: lock.owner === runner,
    requireNotUndo: false,
  });

  if (res !== null) {
    updateRequestState(res.value);
    markRequestEffectsFailed();
  }

  releaseAndIdle(runner);
};

export const maintenanceFailApplying = (): void => {
  const res = stepAdminRequest(req.state, { isUndo: false }, {
    type: "settleFailed",
    writerSupplied: false,
    lockHeld: false,
    requireNotUndo: false,
  });

  if (res === null) return;

  updateRequestState(res.value);
  markRequestEffectsFailed();
};

export const appliedIsFinal = (): boolean => !eff.wasApplied || (eff.state === "applied" && eff.done === 1);

export const oneSender = (): boolean => !discord.unauthorizedSend;

export const noSecondChange = (): boolean => discord.changedCount <= 1;

export const cancelOrConfirm = (): boolean => !(req.confirmed && req.cancelled);

export const settledStateStable = (): boolean =>
  !req.settledChanged && (req.firstSettled === "none" || req.state === req.firstSettled);

export const doneMeansLiveAfter = (): boolean => eff.done === 0 || discord.live === "after";
