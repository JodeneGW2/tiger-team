import {
  WORK_ORDER_INITIAL_STATE,
  step,
  type WorkOrderActor,
  type WorkOrderState,
} from "../../packages/core/src/lifecycle/work-order.ts";

type Participant = "requester" | "c1" | "c2";

type CrafterSlot = "none" | "c1" | "c2";

type TerminalState = "none" | "completed" | "cancelled" | "expired";

let state: WorkOrderState = WORK_ORDER_INITIAL_STATE;

let crafter: CrafterSlot = "none";

let expired = false;

let doubleClaimed = false;

let terminalReached: TerminalState = "none";

function roleOf(actor: Participant): WorkOrderActor {
  if (actor === "requester") return "requester";

  return crafter === actor ? "crafter" : "other";
}

function recordTerminal(nextState: WorkOrderState): void {
  if (
    terminalReached === "none" &&
    (nextState === "completed" || nextState === "cancelled" || nextState === "expired")
  ) {
    terminalReached = nextState;
  }
}

export const claim = (actor: Participant): void => {
  const after = step(state, { type: "claim", by: roleOf(actor), expired });

  if (after === null) return;

  if (crafter !== "none" && crafter !== actor) {
    doubleClaimed = true;
  }

  state = after;
  crafter = actor === "requester" ? "none" : actor;
  recordTerminal(after);
};

export const ready = (actor: Participant): void => {
  const after = step(state, { type: "ready", by: roleOf(actor), expired });

  if (after === null) return;

  state = after;
  recordTerminal(after);
};

export const complete = (actor: Participant): void => {
  const after = step(state, { type: "complete", by: roleOf(actor), expired });

  if (after === null) return;

  state = after;
  recordTerminal(after);
};

export const cancel = (actor: Participant): void => {
  const after = step(state, { type: "cancel", by: roleOf(actor), expired });

  if (after === null) return;

  state = after;
  recordTerminal(after);
};

export const release = (actor: Participant): void => {
  const after = step(state, { type: "release", by: roleOf(actor), expired });

  if (after === null) return;

  state = after;
  crafter = "none";
  recordTerminal(after);
};

export const markExpired = (): void => {
  if (expired) return;

  expired = true;
};

export const expireOrder = (): void => {
  const after = step(state, { type: "expire", by: "other", expired });

  if (after === null) return;

  state = after;
  recordTerminal(after);
};

export const oneCrafter = (): boolean => !doubleClaimed;

export const endStatesFinal = (): boolean =>
  terminalReached === "none" || state === terminalReached;

export const crafterMatchesState = (): boolean => {
  if (state === "open") return crafter === "none";

  if (state === "claimed" || state === "ready" || state === "completed") {
    return crafter === "c1" || crafter === "c2";
  }

  return true;
};
