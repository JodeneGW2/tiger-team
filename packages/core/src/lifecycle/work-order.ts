import * as Schema from "effect/Schema";
import { createFSM } from "xstate/fsm";
import { next, targetOf, type StateTable } from "./table.ts";

export const WORK_ORDER_STATES = [
  "open",
  "claimed",
  "ready",
  "completed",
  "cancelled",
  "expired",
] as const;

export const WorkOrderState = Schema.Literals(WORK_ORDER_STATES);

export type WorkOrderState = typeof WorkOrderState.Type;

export const WORK_ORDER_ACTORS = ["requester", "crafter", "other"] as const;

export const WorkOrderActor = Schema.Literals(WORK_ORDER_ACTORS);

export type WorkOrderActor = typeof WorkOrderActor.Type;

export const WORK_ORDER_EVENTS = [
  "claim",
  "ready",
  "complete",
  "cancel",
  "release",
  "expire",
] as const;

export const WorkOrderEventType = Schema.Literals(WORK_ORDER_EVENTS);

export type WorkOrderEventType = typeof WorkOrderEventType.Type;

export interface WorkOrderEvent {
  readonly type: WorkOrderEventType;
  readonly by: WorkOrderActor;
  readonly expired: boolean;
}

export const WORK_ORDER_INITIAL_STATE: WorkOrderState = "open";

export const workOrderStates = {
  open: {
    on: {
      claim: { target: "claimed" },
      cancel: { target: "cancelled" },
      expire: { target: "expired" },
    },
  },
  claimed: {
    on: {
      ready: { target: "ready" },
      cancel: { target: "cancelled" },
      release: { target: "open" },
      expire: { target: "expired" },
    },
  },
  ready: {
    on: {
      complete: { target: "completed" },
    },
  },
  completed: {},
  cancelled: {},
  expired: {},
} as const satisfies StateTable<WorkOrderState>;

const CLAIMED_STATE = targetOf(workOrderStates, "claim");

const READY_STATE = targetOf(workOrderStates, "ready");

export const WORK_ORDER_CRAFTER_ACTIVE_STATES: readonly WorkOrderState[] =
  CLAIMED_STATE !== null && READY_STATE !== null ? [CLAIMED_STATE, READY_STATE] : [];

export const workOrderMachine = createFSM<Record<never, never>, WorkOrderEvent, typeof workOrderStates>({
  initial: WORK_ORDER_INITIAL_STATE,
  states: workOrderStates,
});

export function canClaimWorkOrder(by: WorkOrderActor, expired: boolean): boolean {
  return by !== "requester" && !expired;
}

export function canReadyWorkOrder(by: WorkOrderActor, expired: boolean): boolean {
  return by === "crafter" && !expired;
}

export function canCompleteWorkOrder(by: WorkOrderActor): boolean {
  return by === "requester";
}

export function canCancelWorkOrder(by: WorkOrderActor, expired: boolean): boolean {
  return by === "requester" && !expired;
}

export function canReleaseWorkOrder(by: WorkOrderActor, expired: boolean): boolean {
  return by === "crafter" && !expired;
}

export function canExpireWorkOrder(expired: boolean): boolean {
  return expired;
}

export function canApplyWorkOrderEvent(event: WorkOrderEvent): boolean {
  if (event.type === "claim") return canClaimWorkOrder(event.by, event.expired);

  if (event.type === "ready") return canReadyWorkOrder(event.by, event.expired);

  if (event.type === "complete") return canCompleteWorkOrder(event.by);

  if (event.type === "cancel") return canCancelWorkOrder(event.by, event.expired);

  if (event.type === "release") return canReleaseWorkOrder(event.by, event.expired);

  if (event.type === "expire") return canExpireWorkOrder(event.expired);

  return false;
}

export function step(value: WorkOrderState, event: WorkOrderEvent): WorkOrderState | null {
  if (!canApplyWorkOrderEvent(event)) return null;

  if (next(workOrderStates, value, event.type) === null) return null;

  const snapshot = { ...workOrderMachine.initialState, value };
  const [after] = workOrderMachine.transition(snapshot, event);

  return after.value;
}
