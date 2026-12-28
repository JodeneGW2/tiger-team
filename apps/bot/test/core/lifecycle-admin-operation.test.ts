import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Schema from "effect/Schema";
import { next, sourcesOf, targetOf } from "@tiger/core/lifecycle/table";
import {
  ADMIN_EFFECT_STATES,
  ADMIN_REQUEST_NON_DELIVERY_STATES,
  ADMIN_REQUEST_SETTLED_LOG_STATES,
  ADMIN_REQUEST_STATES,
  AdminEffectState,
  AdminRequestState,
  adminEffectMachine,
  adminEffectStates,
  adminRequestMachine,
  adminRequestStates,
  adminSourcesSql,
  adminTargetSql,
  afterSendFailure,
  canAppendRequest,
  canBeginSendingEffect,
  canInsertApplyingRequest,
  canOwnerCommitEffect,
  canOwnerPrepareEffect,
  canSettleAdminApplied,
  canSettleAdminFailed,
  canSettleFailureUncertain,
  canTakeEffect,
  hasEffectFence,
  resolveOpenDecision,
  stepAdminEffect,
  stepAdminRequest,
  type AdminEffectContext,
  type AdminEffectEventType,
  type AdminEffectMachineState,
  type AdminEffectState as AdminEffectStateType,
  type AdminLiveMatch,
  type AdminRequestContext,
  type AdminRequestEventType,
  type AdminRequestMachineState,
  type AdminSnapshotKind,
} from "@tiger/core/lifecycle/admin-operation";

const EFFECT_EVENTS: readonly AdminEffectEventType[] = [
  "prepare",
  "takePrepared",
  "takeSending",
  "beginSending",
  "complete",
  "reopen",
  "closeFailed",
  "closeUncertain",
  "settleFailureUncertain",
  "settleFailureFailed",
  "ownerPrepare",
  "ownerCommit",
];

const REQUEST_EVENTS: readonly AdminRequestEventType[] = [
  "insertPending",
  "insertApplying",
  "insertUndo",
  "confirm",
  "expire",
  "cancel",
  "append",
  "settleApplied",
  "settleFailed",
];

const decodeEffectState = Schema.decodeUnknownSync(AdminEffectState);

const decodeRequestState = Schema.decodeUnknownSync(AdminRequestState);

describe("admin operation lifecycle module", () => {
  it("decodes valid effect and request states and rejects invalid values", () => {
    for (const state of ADMIN_EFFECT_STATES) assert.equal(decodeEffectState(state), state);

    for (const bad of [null, undefined, "", "none", "pending", "done", 1]) {
      assert.throws(() => decodeEffectState(bad));
    }

    for (const state of ADMIN_REQUEST_STATES) assert.equal(decodeRequestState(state), state);

    for (const bad of [null, undefined, "", "none", "sending", "done", 0]) {
      assert.throws(() => decodeRequestState(bad));
    }

    assert.deepEqual(ADMIN_REQUEST_NON_DELIVERY_STATES, ["pending", "cancelled"]);
    assert.deepEqual(ADMIN_REQUEST_SETTLED_LOG_STATES, ["applied", "failed"]);
  });

  it("matches xstate/fsm machine.transition with table next for every state and event", () => {
    assert.equal(adminEffectMachine.initialState.value, "none");
    assert.deepEqual(adminEffectMachine.initialState.context, { fence: null, done: 0 });

    const effectStates: readonly AdminEffectMachineState[] = ["none", ...ADMIN_EFFECT_STATES];

    for (const state of effectStates) {
      const snapshot = { ...adminEffectMachine.initialState, value: state };

      for (const eventType of EFFECT_EVENTS) {
        const [after, effects] = adminEffectMachine.transition(snapshot, { type: eventType });
        const computed = next<AdminEffectMachineState>(adminEffectStates, state, eventType);

        assert.deepEqual(effects, []);
        assert.equal(computed ?? state, after.value, `${state} + ${eventType}`);
        assert.equal(computed !== null, sourcesOf<AdminEffectMachineState>(adminEffectStates, eventType).includes(state));
      }
    }

    assert.equal(adminRequestMachine.initialState.value, "none");
    assert.deepEqual(adminRequestMachine.initialState.context, { isUndo: false });

    const requestStates: readonly AdminRequestMachineState[] = ["none", ...ADMIN_REQUEST_STATES];

    for (const state of requestStates) {
      const snapshot = { ...adminRequestMachine.initialState, value: state };

      for (const eventType of REQUEST_EVENTS) {
        const [after, effects] = adminRequestMachine.transition(snapshot, { type: eventType });
        const computed = next<AdminRequestMachineState>(adminRequestStates, state, eventType);

        assert.deepEqual(effects, []);
        assert.equal(computed ?? state, after.value, `${state} + ${eventType}`);
        assert.equal(computed !== null, sourcesOf<AdminRequestMachineState>(adminRequestStates, eventType).includes(state));
      }
    }
  });

  it("exposes exact SQL targets and source lists for effect and request events", () => {
    const allEffects = "'prepared', 'sending', 'applied', 'failed', 'uncertain'";

    const effectTargets: readonly (readonly [AdminEffectEventType, string])[] = [
      ["prepare", "'prepared'"],
      ["takePrepared", "'prepared'"],
      ["takeSending", "'sending'"],
      ["beginSending", "'sending'"],
      ["complete", "'applied'"],
      ["reopen", "'prepared'"],
      ["closeFailed", "'failed'"],
      ["closeUncertain", "'uncertain'"],
      ["settleFailureUncertain", "'uncertain'"],
      ["settleFailureFailed", "'failed'"],
      ["ownerPrepare", "'prepared'"],
      ["ownerCommit", "'applied'"],
    ];

    const effectSources: readonly (readonly [AdminEffectEventType, string])[] = [
      ["beginSending", "'prepared'"],
      ["complete", "'sending', 'uncertain'"],
      ["reopen", "'sending'"],
      ["closeFailed", "'sending'"],
      ["closeUncertain", "'sending'"],
      ["settleFailureUncertain", "'sending', 'uncertain'"],
      ["settleFailureFailed", "'prepared'"],
      ["takePrepared", allEffects],
      ["takeSending", allEffects],
      ["ownerPrepare", allEffects],
      ["ownerCommit", allEffects],
    ];

    for (const [event, sql] of effectTargets) assert.equal(adminTargetSql(adminEffectStates, event), sql);

    for (const [event, sql] of effectSources) assert.equal(adminSourcesSql(adminEffectStates, event), sql);

    assert.equal(targetOf(adminEffectStates, "prepare"), "prepared");
    assert.deepEqual(sourcesOf(adminEffectStates, "prepare"), ["none"]);
    assert.throws(() => adminSourcesSql(adminEffectStates, "prepare"), RangeError);

    const requestTargets: readonly (readonly [AdminRequestEventType, string])[] = [
      ["insertPending", "'pending'"],
      ["insertApplying", "'applying'"],
      ["insertUndo", "'applying'"],
      ["confirm", "'applying'"],
      ["expire", "'expired'"],
      ["cancel", "'cancelled'"],
      ["append", "'applying'"],
      ["settleApplied", "'applied'"],
      ["settleFailed", "'failed'"],
    ];

    const requestSources: readonly (readonly [AdminRequestEventType, string])[] = [
      ["confirm", "'pending'"],
      ["expire", "'pending'"],
      ["cancel", "'pending'"],
      ["append", "'applying', 'applied', 'failed'"],
      ["settleApplied", "'applying'"],
      ["settleFailed", "'applying'"],
    ];

    for (const [event, sql] of requestTargets) assert.equal(adminTargetSql(adminRequestStates, event), sql);

    for (const [event, sql] of requestSources) assert.equal(adminSourcesSql(adminRequestStates, event), sql);

    assert.throws(() => adminSourcesSql(adminRequestStates, "insertPending"), RangeError);
  });

  it("reaches every effect and request table step and checks exported guard contracts", () => {
    const openA: AdminEffectContext = { fence: "a", done: 0 };
    const openNull: AdminEffectContext = { fence: null, done: 0 };
    const changeCtx: AdminRequestContext = { isUndo: false };
    const undoCtx: AdminRequestContext = { isUndo: true };

    assert.equal(canTakeEffect("none", openNull, "sending", null, true), false);
    assert.equal(canBeginSendingEffect(openA, "a", true), true);
    assert.equal(hasEffectFence(openA, "a"), true);
    assert.equal(canSettleFailureUncertain(openA, true), true);
    assert.equal(canOwnerPrepareEffect("none", openNull, true), true);
    assert.equal(canOwnerCommitEffect(openA, "a", true), true);
    assert.equal(canInsertApplyingRequest(true, false, false), true);
    assert.equal(canAppendRequest(changeCtx), true);
    assert.equal(canSettleAdminApplied(true, true, undoCtx, false, true), false);
    assert.equal(canSettleAdminFailed(true, true, changeCtx, true), true);

    assert.deepEqual(stepAdminEffect("none", openNull, { type: "prepare", token: "a", lockHeld: true }), { value: "prepared", context: openA });
    assert.deepEqual(stepAdminEffect("prepared", openA, { type: "beginSending", token: "a", lockHeld: true }), { value: "sending", context: openA });
    assert.deepEqual(stepAdminEffect("sending", openA, { type: "complete", fence: "a" }), { value: "applied", context: { fence: "a", done: 1 } });
    assert.deepEqual(stepAdminEffect("uncertain", openA, { type: "complete", fence: "a" }), { value: "applied", context: { fence: "a", done: 1 } });
    assert.deepEqual(stepAdminEffect("sending", openA, { type: "reopen", fence: "a" }), { value: "prepared", context: openA });
    assert.deepEqual(stepAdminEffect("sending", openA, { type: "closeFailed", fence: "a" }), { value: "failed", context: openA });
    assert.deepEqual(stepAdminEffect("sending", openA, { type: "closeUncertain", fence: "a" }), { value: "uncertain", context: openA });
    assert.deepEqual(stepAdminEffect("failed", openA, { type: "takePrepared", expectedState: "failed", expectedFence: "a", token: "b", lockHeld: true }), { value: "prepared", context: { fence: "b", done: 0 } });
    assert.deepEqual(stepAdminEffect("uncertain", openA, { type: "takeSending", expectedState: "uncertain", expectedFence: "a", token: "b", lockHeld: true }), { value: "sending", context: { fence: "b", done: 0 } });
    assert.deepEqual(stepAdminEffect("sending", openA, { type: "settleFailureUncertain", guardPassed: true }), { value: "uncertain", context: openA });
    assert.deepEqual(stepAdminEffect("prepared", openA, { type: "settleFailureFailed", guardPassed: true }), { value: "failed", context: openA });
    assert.deepEqual(stepAdminEffect("none", openNull, { type: "ownerPrepare", token: "a", lockHeld: true }), { value: "prepared", context: openA });
    assert.deepEqual(stepAdminEffect("prepared", openA, { type: "ownerCommit", token: "a", stepMarkedDone: true }), { value: "applied", context: { fence: "a", done: 1 } });

    assert.deepEqual(stepAdminRequest("none", changeCtx, { type: "insertPending" }), { value: "pending", context: changeCtx });
    assert.deepEqual(stepAdminRequest("none", changeCtx, { type: "insertApplying", requesterIsActiveOfficer: true, isUndo: true, otherActiveUndo: false }), { value: "applying", context: undoCtx });
    assert.deepEqual(stepAdminRequest("none", changeCtx, { type: "insertUndo", otherActiveUndo: false }), { value: "applying", context: undoCtx });
    assert.deepEqual(stepAdminRequest("pending", changeCtx, { type: "confirm", requesterIsActiveOfficer: true }), { value: "applying", context: changeCtx });
    assert.deepEqual(stepAdminRequest("pending", changeCtx, { type: "expire", expired: true }), { value: "expired", context: changeCtx });
    assert.deepEqual(stepAdminRequest("pending", changeCtx, { type: "cancel", botRequestCancelled: true }), { value: "cancelled", context: changeCtx });
    assert.equal(stepAdminRequest("pending", changeCtx, { type: "cancel", botRequestCancelled: false }), null);
    assert.deepEqual(stepAdminRequest("failed", changeCtx, { type: "append" }), { value: "applying", context: changeCtx });
    assert.deepEqual(stepAdminRequest("applying", changeCtx, { type: "settleApplied", writerSupplied: false, lockHeld: false, requireNotUndo: false, otherActiveUndo: false }), { value: "applied", context: changeCtx });
    assert.deepEqual(stepAdminRequest("applying", changeCtx, { type: "settleFailed", writerSupplied: false, lockHeld: false, requireNotUndo: false }), { value: "failed", context: changeCtx });
    assert.equal(stepAdminRequest("applying", undoCtx, { type: "settleApplied", writerSupplied: false, lockHeld: false, requireNotUndo: false, otherActiveUndo: true }), null);
    assert.equal(stepAdminRequest("failed", changeCtx, { type: "settleApplied", writerSupplied: false, lockHeld: false, requireNotUndo: false, otherActiveUndo: false }), null);
    assert.equal(stepAdminRequest("applied", changeCtx, { type: "settleFailed", writerSupplied: false, lockHeld: false, requireNotUndo: false }), null);
  });

  it("reproduces resolveOpenDecision and afterSendFailure branch order across all inputs", () => {
    const kinds: readonly AdminSnapshotKind[] = ["fields", "overwrite", "roles", "create", "owner", "pin", "irreversible"];
    const matches: readonly AdminLiveMatch[] = ["unread", "created_found", "created_missing", "matches_after", "matches_before", "diverged"];

    for (const kind of kinds) {
      for (const liveMatch of matches) {
        assert.equal(resolveOpenDecision("prepared", kind, liveMatch), "take_prepared");
      }
    }

    const openStates: readonly AdminEffectStateType[] = ["sending", "uncertain"];

    for (const state of openStates) {
      for (const liveMatch of matches) {
        assert.equal(resolveOpenDecision(state, "irreversible", liveMatch), "take_prepared");
      }

      assert.equal(resolveOpenDecision(state, "create", "unread"), "probe_create");
      assert.equal(resolveOpenDecision(state, "create", "created_found"), "adopt_and_complete");
      assert.equal(resolveOpenDecision(state, "create", "created_missing"), "mark_uncertain_create");

      for (const kind of ["fields", "overwrite", "roles", "owner", "pin"] as const) {
        assert.equal(resolveOpenDecision(state, kind, "unread"), "probe_snapshot");
        assert.equal(resolveOpenDecision(state, kind, "matches_after"), "complete_from_live");
        assert.equal(resolveOpenDecision(state, kind, "matches_before"), "take_prepared");
        assert.equal(resolveOpenDecision(state, kind, "diverged"), "mark_uncertain_changed");
      }
    }

    assert.equal(afterSendFailure("refused"), "close_failed_and_check_lock");
    assert.equal(afterSendFailure("fenced"), "reopen");
    assert.equal(afterSendFailure("other"), "keep_sending");
  });
});
