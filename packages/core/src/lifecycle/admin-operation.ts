import * as Schema from "effect/Schema";
import { createFSM, type FSM } from "xstate/fsm";
import { next, sourcesOf, sqlStateList, targetOf } from "./table.ts";

export const ADMIN_EFFECT_STATES = [
  "prepared",
  "sending",
  "applied",
  "failed",
  "uncertain",
] as const;

export const AdminEffectState = Schema.Literals(ADMIN_EFFECT_STATES);

export type AdminEffectState = typeof AdminEffectState.Type;

export type AdminEffectMachineState = "none" | AdminEffectState;

export interface AdminEffectContext {
  readonly fence: string | null;
  readonly done: 0 | 1;
}

export const adminEffectStates = {
  none: {
    on: {
      prepare: { target: "prepared" },
      ownerPrepare: { target: "prepared" },
    },
  },
  prepared: {
    on: {
      beginSending: { target: "sending" },
      takePrepared: { target: "prepared" },
      takeSending: { target: "sending" },
      settleFailureFailed: { target: "failed" },
      ownerPrepare: { target: "prepared" },
      ownerCommit: { target: "applied" },
    },
  },
  sending: {
    on: {
      complete: { target: "applied" },
      reopen: { target: "prepared" },
      closeFailed: { target: "failed" },
      closeUncertain: { target: "uncertain" },
      takePrepared: { target: "prepared" },
      takeSending: { target: "sending" },
      settleFailureUncertain: { target: "uncertain" },
      ownerPrepare: { target: "prepared" },
      ownerCommit: { target: "applied" },
    },
  },
  applied: {
    on: {
      takePrepared: { target: "prepared" },
      takeSending: { target: "sending" },
      ownerPrepare: { target: "prepared" },
      ownerCommit: { target: "applied" },
    },
  },
  failed: {
    on: {
      takePrepared: { target: "prepared" },
      takeSending: { target: "sending" },
      ownerPrepare: { target: "prepared" },
      ownerCommit: { target: "applied" },
    },
  },
  uncertain: {
    on: {
      complete: { target: "applied" },
      takePrepared: { target: "prepared" },
      takeSending: { target: "sending" },
      settleFailureUncertain: { target: "uncertain" },
      ownerPrepare: { target: "prepared" },
      ownerCommit: { target: "applied" },
    },
  },
} as const;

export type AdminEffectEventType = {
  [K in keyof typeof adminEffectStates]: keyof (typeof adminEffectStates)[K]["on"];
}[keyof typeof adminEffectStates];

type AdminEffectEvent =
  | { readonly type: "prepare"; readonly token: string; readonly lockHeld: boolean }
  | { readonly type: "takePrepared"; readonly expectedState: AdminEffectState; readonly expectedFence: string | null; readonly token: string; readonly lockHeld: boolean }
  | { readonly type: "takeSending"; readonly expectedState: AdminEffectState; readonly expectedFence: string | null; readonly token: string; readonly lockHeld: boolean }
  | { readonly type: "beginSending"; readonly token: string; readonly lockHeld: boolean }
  | { readonly type: "complete"; readonly fence: string }
  | { readonly type: "reopen"; readonly fence: string }
  | { readonly type: "closeFailed"; readonly fence: string }
  | { readonly type: "closeUncertain"; readonly fence: string }
  | { readonly type: "settleFailureUncertain"; readonly guardPassed: boolean }
  | { readonly type: "settleFailureFailed"; readonly guardPassed: boolean }
  | { readonly type: "ownerPrepare"; readonly token: string; readonly lockHeld: boolean }
  | { readonly type: "ownerCommit"; readonly token: string; readonly stepMarkedDone: boolean };

export const adminEffectMachine: FSM<
  AdminEffectContext,
  { readonly type: AdminEffectEventType },
  AdminEffectMachineState
> = createFSM<AdminEffectContext, { readonly type: AdminEffectEventType }, typeof adminEffectStates>({
  initial: "none",
  context: { fence: null, done: 0 },
  states: adminEffectStates,
});

export function canTakeEffect(
  state: AdminEffectMachineState,
  context: AdminEffectContext,
  expectedState: AdminEffectState,
  expectedFence: string | null,
  lockHeld: boolean,
): boolean {
  return context.done === 0 && lockHeld && state === expectedState && context.fence === expectedFence;
}

export function canBeginSendingEffect(
  context: AdminEffectContext,
  token: string,
  lockHeld: boolean,
): boolean {
  return lockHeld && context.fence === token;
}

export function hasEffectFence(context: AdminEffectContext, fence: string): boolean {
  return context.fence === fence;
}

export function canSettleFailureUncertain(context: AdminEffectContext, guardPassed: boolean): boolean {
  return context.done === 0 && guardPassed;
}

export function canOwnerPrepareEffect(
  state: AdminEffectMachineState,
  context: AdminEffectContext,
  lockHeld: boolean,
): boolean {
  return lockHeld && (state === "none" || context.done === 0);
}

export function canOwnerCommitEffect(
  context: AdminEffectContext,
  token: string,
  stepMarkedDone: boolean,
): boolean {
  return stepMarkedDone && context.fence === token;
}

function effectGuardAllows(
  value: AdminEffectMachineState,
  context: AdminEffectContext,
  event: AdminEffectEvent,
): boolean {
  if (event.type === "prepare") return event.lockHeld;

  if (event.type === "takePrepared" || event.type === "takeSending") {
    return canTakeEffect(value, context, event.expectedState, event.expectedFence, event.lockHeld);
  }

  if (event.type === "beginSending") return canBeginSendingEffect(context, event.token, event.lockHeld);

  if (
    event.type === "complete"
    || event.type === "reopen"
    || event.type === "closeFailed"
    || event.type === "closeUncertain"
  ) {
    return hasEffectFence(context, event.fence);
  }

  if (event.type === "settleFailureUncertain") return canSettleFailureUncertain(context, event.guardPassed);

  if (event.type === "settleFailureFailed") return event.guardPassed;

  if (event.type === "ownerPrepare") return canOwnerPrepareEffect(value, context, event.lockHeld);

  return canOwnerCommitEffect(context, event.token, event.stepMarkedDone);
}

function nextAdminEffectContext(
  context: AdminEffectContext,
  event: AdminEffectEvent,
): AdminEffectContext {
  if (event.type === "prepare" || event.type === "ownerPrepare") {
    return { fence: event.token, done: 0 };
  }

  if (event.type === "takePrepared" || event.type === "takeSending") {
    return { fence: event.token, done: context.done };
  }

  if (event.type === "complete" || event.type === "ownerCommit") {
    return { fence: context.fence, done: 1 };
  }

  return context;
}

export function stepAdminEffect(
  value: AdminEffectMachineState,
  context: AdminEffectContext,
  event: AdminEffectEvent,
): { readonly value: AdminEffectMachineState; readonly context: AdminEffectContext } | null {
  if (!effectGuardAllows(value, context, event)) return null;

  if (next(adminEffectStates, value, event.type) === null) return null;

  const [transitioned] = adminEffectMachine.transition(
    { ...adminEffectMachine.initialState, value, context },
    { type: event.type },
  );

  return {
    value: transitioned.value,
    context: nextAdminEffectContext(context, event),
  };
}

export const ADMIN_REQUEST_STATES = [
  "pending",
  "applying",
  "applied",
  "rejected",
  "expired",
  "failed",
  "cancelled",
] as const;

export const AdminRequestState = Schema.Literals(ADMIN_REQUEST_STATES);

export type AdminRequestMachineState = "none" | typeof AdminRequestState.Type;

export const ADMIN_REQUEST_NON_DELIVERY_STATES = ["pending", "cancelled"] as const;

export const ADMIN_REQUEST_SETTLED_LOG_STATES = ["applied", "failed"] as const;

export interface AdminRequestContext {
  readonly isUndo: boolean;
}

export const adminRequestStates = {
  none: {
    on: {
      insertPending: { target: "pending" },
      insertApplying: { target: "applying" },
      insertUndo: { target: "applying" },
    },
  },
  pending: {
    on: {
      confirm: { target: "applying" },
      expire: { target: "expired" },
      cancel: { target: "cancelled" },
    },
  },
  applying: {
    on: {
      append: { target: "applying" },
      settleApplied: { target: "applied" },
      settleFailed: { target: "failed" },
    },
  },
  applied: {
    on: {
      append: { target: "applying" },
    },
  },
  rejected: {
    on: {},
  },
  expired: {
    on: {},
  },
  failed: {
    on: {
      append: { target: "applying" },
    },
  },
  cancelled: {
    on: {},
  },
} as const;

export type AdminRequestEventType = {
  [K in keyof typeof adminRequestStates]: keyof (typeof adminRequestStates)[K]["on"];
}[keyof typeof adminRequestStates];

type AdminRequestEvent =
  | { readonly type: "insertPending" }
  | { readonly type: "insertApplying"; readonly requesterIsActiveOfficer: boolean; readonly isUndo: boolean; readonly otherActiveUndo: boolean }
  | { readonly type: "insertUndo"; readonly otherActiveUndo: boolean }
  | { readonly type: "confirm"; readonly requesterIsActiveOfficer: boolean }
  | { readonly type: "expire"; readonly expired: boolean }
  | { readonly type: "cancel"; readonly botRequestCancelled: boolean }
  | { readonly type: "append" }
  | { readonly type: "settleApplied"; readonly writerSupplied: boolean; readonly lockHeld: boolean; readonly requireNotUndo: boolean; readonly otherActiveUndo: boolean }
  | { readonly type: "settleFailed"; readonly writerSupplied: boolean; readonly lockHeld: boolean; readonly requireNotUndo: boolean };

export const adminRequestMachine: FSM<
  AdminRequestContext,
  { readonly type: AdminRequestEventType },
  AdminRequestMachineState
> = createFSM<AdminRequestContext, { readonly type: AdminRequestEventType }, typeof adminRequestStates>({
  initial: "none",
  context: { isUndo: false },
  states: adminRequestStates,
});

export function canInsertApplyingRequest(
  requesterIsActiveOfficer: boolean,
  isUndo: boolean,
  otherActiveUndo: boolean,
): boolean {
  return requesterIsActiveOfficer && (!isUndo || !otherActiveUndo);
}

export function canAppendRequest(context: AdminRequestContext): boolean {
  return !context.isUndo;
}

export function canSettleAdminApplied(
  writerSupplied: boolean,
  lockHeld: boolean,
  context: AdminRequestContext,
  requireNotUndo: boolean,
  otherActiveUndo: boolean,
): boolean {
  return (!writerSupplied || lockHeld) && (!requireNotUndo || !context.isUndo) && (!context.isUndo || !otherActiveUndo);
}

export function canSettleAdminFailed(
  writerSupplied: boolean,
  lockHeld: boolean,
  context: AdminRequestContext,
  requireNotUndo: boolean,
): boolean {
  return (!writerSupplied || lockHeld) && (!requireNotUndo || !context.isUndo);
}

function requestGuardAllows(
  context: AdminRequestContext,
  event: AdminRequestEvent,
): boolean {
  if (event.type === "insertPending") return true;

  if (event.type === "insertApplying") {
    return canInsertApplyingRequest(event.requesterIsActiveOfficer, event.isUndo, event.otherActiveUndo);
  }

  if (event.type === "insertUndo") return !event.otherActiveUndo;

  if (event.type === "confirm") return event.requesterIsActiveOfficer;

  if (event.type === "expire") return event.expired;

  if (event.type === "cancel") return event.botRequestCancelled;

  if (event.type === "append") return canAppendRequest(context);

  if (event.type === "settleApplied") {
    return canSettleAdminApplied(event.writerSupplied, event.lockHeld, context, event.requireNotUndo, event.otherActiveUndo);
  }

  return canSettleAdminFailed(event.writerSupplied, event.lockHeld, context, event.requireNotUndo);
}

function nextAdminRequestContext(
  context: AdminRequestContext,
  event: AdminRequestEvent,
): AdminRequestContext {
  if (event.type === "insertPending") return { isUndo: false };

  if (event.type === "insertApplying") return { isUndo: event.isUndo };

  if (event.type === "insertUndo") return { isUndo: true };

  return context;
}

export function stepAdminRequest(
  value: AdminRequestMachineState,
  context: AdminRequestContext,
  event: AdminRequestEvent,
): { readonly value: AdminRequestMachineState; readonly context: AdminRequestContext } | null {
  if (!requestGuardAllows(context, event)) return null;

  if (next(adminRequestStates, value, event.type) === null) return null;

  const [transitioned] = adminRequestMachine.transition(
    { ...adminRequestMachine.initialState, value, context },
    { type: event.type },
  );

  return {
    value: transitioned.value,
    context: nextAdminRequestContext(context, event),
  };
}

export function adminTargetSql(states: typeof adminEffectStates, eventType: AdminEffectEventType): string;
export function adminTargetSql(states: typeof adminRequestStates, eventType: AdminRequestEventType): string;
export function adminTargetSql(
  states: typeof adminEffectStates | typeof adminRequestStates,
  eventType: AdminEffectEventType | AdminRequestEventType,
): string {
  const target = targetOf<string>(states, eventType);

  if (target === null || target === "none") {
    throw new RangeError(`Admin lifecycle event "${eventType}" has no stored target state.`);
  }

  return sqlStateList([target]);
}

export function adminSourcesSql(states: typeof adminEffectStates, eventType: AdminEffectEventType): string;
export function adminSourcesSql(states: typeof adminRequestStates, eventType: AdminRequestEventType): string;
export function adminSourcesSql(
  states: typeof adminEffectStates | typeof adminRequestStates,
  eventType: AdminEffectEventType | AdminRequestEventType,
): string {
  const sources = sourcesOf<string>(states, eventType);

  return sqlStateList(sources.filter(state => state !== "none"));
}

export type AdminSnapshotKind =
  | "fields"
  | "overwrite"
  | "roles"
  | "create"
  | "owner"
  | "pin"
  | "irreversible";

export type AdminLiveMatch =
  | "unread"
  | "created_found"
  | "created_missing"
  | "matches_after"
  | "matches_before"
  | "diverged";

type ResolveOpenOutcome =
  | "take_prepared"
  | "probe_create"
  | "probe_snapshot"
  | "adopt_and_complete"
  | "mark_uncertain_create"
  | "complete_from_live"
  | "mark_uncertain_changed";

export function resolveOpenDecision(
  entryState: AdminEffectState,
  snapshotKind: AdminSnapshotKind,
  liveMatch: AdminLiveMatch,
): ResolveOpenOutcome {
  if (entryState === "prepared" || snapshotKind === "irreversible") {
    return "take_prepared";
  }

  if (liveMatch === "unread") {
    return snapshotKind === "create" ? "probe_create" : "probe_snapshot";
  }

  if (snapshotKind === "create") {
    return liveMatch === "created_found" ? "adopt_and_complete" : "mark_uncertain_create";
  }

  if (liveMatch === "matches_after") {
    return "complete_from_live";
  }

  if (liveMatch === "matches_before") {
    return "take_prepared";
  }

  return "mark_uncertain_changed";
}

type AdminSendFailureKind = "refused" | "fenced" | "other";

type AdminSendFailureOutcome =
  | "close_failed_and_check_lock"
  | "reopen"
  | "keep_sending";

export function afterSendFailure(errorKind: AdminSendFailureKind): AdminSendFailureOutcome {
  if (errorKind === "refused") return "close_failed_and_check_lock";

  if (errorKind === "fenced") return "reopen";

  return "keep_sending";
}
