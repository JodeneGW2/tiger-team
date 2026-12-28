import {
  SIGNUP_OBLIGATION_PENDING,
  dischargeDecision,
  withdrawalOutcomeOf,
  type DischargedWithdrawalOutcome,
  type SignupObligationStatus,
} from "../../packages/core/src/lifecycle/signup-obligation.ts";

let exists = false;

let status: SignupObligationStatus | null = null;

let hadPlace = false;

let keepOutcome = false;

let storedOutcome: DischargedWithdrawalOutcome | null = null;

let drain1: "idle" | "read" | "done" = "idle";

let drain2: "idle" | "read" | "done" = "idle";

let dischargeCount: 0 | 1 | 2 = 0;

let observedFinal: DischargedWithdrawalOutcome | null = null;

let outcomeChanged = false;

function recordObservedOutcome(): void {
  if (!keepOutcome) return;

  const current = withdrawalOutcomeOf(status, storedOutcome, exists ? hadPlace : null);

  if (current === "released" || current === "unchanged") {
    if (observedFinal === null) {
      observedFinal = current;
    } else if (observedFinal !== current) {
      outcomeChanged = true;
    }
  } else if (observedFinal !== null) {
    outcomeChanged = true;
  }
}

export const createObligation = (place: boolean, keep: boolean): void => {
  if (exists || dischargeCount > 0) return;

  exists = true;
  status = SIGNUP_OBLIGATION_PENDING;
  hadPlace = place;
  keepOutcome = keep;
  storedOutcome = null;
  recordObservedOutcome();
};

export const readPending = (drainer: 1 | 2): void => {
  if (!exists || status !== SIGNUP_OBLIGATION_PENDING) return;

  if (drainer === 1) {
    if (drain1 !== "idle") return;
    drain1 = "read";
  } else {
    if (drain2 !== "idle") return;
    drain2 = "read";
  }
};

export const discharge = (drainer: 1 | 2, released: boolean): void => {
  if (drainer === 1) {
    if (drain1 !== "read") return;
    drain1 = "done";
  } else {
    if (drain2 !== "read") return;
    drain2 = "done";
  }

  const row = exists && status !== null
    ? { status, hadPlace, keepOutcome }
    : null;

  const decision = dischargeDecision(row, released);

  if (decision.action === "noop") {
    recordObservedOutcome();

    return;
  }

  dischargeCount = dischargeCount === 0 ? 1 : 2;

  if (decision.action === "keep") {
    status = decision.nextStatus;
    storedOutcome = decision.outcome;
  } else {
    exists = false;
    status = null;
    storedOutcome = null;
  }

  recordObservedOutcome();
};

export const dischargedOnce = (): boolean => dischargeCount <= 1;

export const outcomeStable = (): boolean => {
  if (outcomeChanged) return false;

  if (!keepOutcome || observedFinal === null) return true;

  const current = withdrawalOutcomeOf(status, storedOutcome, exists ? hadPlace : null);

  return current === observedFinal;
};
