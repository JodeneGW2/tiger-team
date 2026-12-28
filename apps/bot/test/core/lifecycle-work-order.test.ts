import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { next, sourcesOf, targetOf } from "@tiger/core/lifecycle/table";
import {
  WORK_ORDER_ACTORS,
  WORK_ORDER_CRAFTER_ACTIVE_STATES,
  WORK_ORDER_EVENTS,
  WORK_ORDER_INITIAL_STATE,
  WORK_ORDER_STATES,
  WorkOrderActor,
  WorkOrderEventType,
  WorkOrderState,
  canApplyWorkOrderEvent,
  canCancelWorkOrder,
  canClaimWorkOrder,
  canCompleteWorkOrder,
  canExpireWorkOrder,
  canReadyWorkOrder,
  canReleaseWorkOrder,
  step,
  workOrderMachine,
  workOrderStates,
  type WorkOrderActor as WorkOrderActorType,
  type WorkOrderEvent,
  type WorkOrderEventType as WorkOrderEventName,
  type WorkOrderState as WorkOrderStateType,
} from "@tiger/core/lifecycle/work-order";

const decodeWorkOrderState = Schema.decodeUnknownOption(WorkOrderState);

const decodeWorkOrderActor = Schema.decodeUnknownOption(WorkOrderActor);

const decodeWorkOrderEventType = Schema.decodeUnknownOption(WorkOrderEventType);

function expectedStep(
  state: WorkOrderStateType,
  event: WorkOrderEvent,
): WorkOrderStateType | null {
  if (state === "open") {
    if (event.type === "claim" && event.by !== "requester" && !event.expired) return "claimed";

    if (event.type === "cancel" && event.by === "requester" && !event.expired) return "cancelled";

    if (event.type === "expire" && event.expired) return "expired";

    return null;
  }

  if (state === "claimed") {
    if (event.type === "ready" && event.by === "crafter" && !event.expired) return "ready";

    if (event.type === "cancel" && event.by === "requester" && !event.expired) return "cancelled";

    if (event.type === "release" && event.by === "crafter" && !event.expired) return "open";

    if (event.type === "expire" && event.expired) return "expired";

    return null;
  }

  if (state === "ready") {
    if (event.type === "complete" && event.by === "requester") return "completed";

    return null;
  }

  return null;
}

describe("work-order lifecycle module", () => {
  it("keeps static table transitions equal to workOrderMachine.transition across every state and event", () => {
    assert.equal(WORK_ORDER_INITIAL_STATE, "open");
    assert.equal(workOrderMachine.initialState.value, "open");
    assert.deepEqual(WORK_ORDER_CRAFTER_ACTIVE_STATES, ["claimed", "ready"]);

    assert.deepEqual(sourcesOf(workOrderStates, "claim"), ["open"]);
    assert.equal(targetOf(workOrderStates, "claim"), "claimed");

    assert.deepEqual(sourcesOf(workOrderStates, "ready"), ["claimed"]);
    assert.equal(targetOf(workOrderStates, "ready"), "ready");

    assert.deepEqual(sourcesOf(workOrderStates, "complete"), ["ready"]);
    assert.equal(targetOf(workOrderStates, "complete"), "completed");

    assert.deepEqual(sourcesOf(workOrderStates, "cancel"), ["open", "claimed"]);
    assert.equal(targetOf(workOrderStates, "cancel"), "cancelled");

    assert.deepEqual(sourcesOf(workOrderStates, "release"), ["claimed"]);
    assert.equal(targetOf(workOrderStates, "release"), "open");

    assert.deepEqual(sourcesOf(workOrderStates, "expire"), ["open", "claimed"]);
    assert.equal(targetOf(workOrderStates, "expire"), "expired");

    for (const endState of ["completed", "cancelled", "expired"] as const) {
      for (const eventType of WORK_ORDER_EVENTS) {
        assert.equal(next(workOrderStates, endState, eventType), null, `${endState} + ${eventType}`);
      }
    }

    for (const state of WORK_ORDER_STATES) {
      const snapshot = { ...workOrderMachine.initialState, value: state };

      for (const eventType of WORK_ORDER_EVENTS) {
        const [after, effects] = workOrderMachine.transition(snapshot, {
          type: eventType,
          by: "other",
          expired: false,
        });

        const tableNext = next(workOrderStates, state, eventType);

        assert.deepEqual(effects, []);
        assert.equal(tableNext ?? state, after.value, `${state} + ${eventType}`);
      }
    }
  });

  it("checks every guard function and all 216 state-event-actor-expiry combinations", () => {
    for (const by of WORK_ORDER_ACTORS) {
      for (const expired of [false, true] as const) {
        assert.equal(canClaimWorkOrder(by, expired), by !== "requester" && !expired, `claim ${by} ${String(expired)}`);
        assert.equal(canReadyWorkOrder(by, expired), by === "crafter" && !expired, `ready ${by} ${String(expired)}`);
        assert.equal(canCompleteWorkOrder(by), by === "requester", `complete ${by}`);
        assert.equal(canCancelWorkOrder(by, expired), by === "requester" && !expired, `cancel ${by} ${String(expired)}`);
        assert.equal(canReleaseWorkOrder(by, expired), by === "crafter" && !expired, `release ${by} ${String(expired)}`);
        assert.equal(canExpireWorkOrder(expired), expired, `expire ${String(expired)}`);
      }
    }

    let checked = 0;

    for (const state of WORK_ORDER_STATES) {
      for (const type of WORK_ORDER_EVENTS) {
        for (const by of WORK_ORDER_ACTORS) {
          for (const expired of [false, true] as const) {
            const event: WorkOrderEvent = { type, by, expired };
            const expected = expectedStep(state, event);
            const actual = step(state, event);
            const tableAndGuard = canApplyWorkOrderEvent(event) ? next(workOrderStates, state, type) : null;

            assert.equal(actual, expected, `${state} + ${type} (${by}, expired=${String(expired)})`);
            assert.equal(tableAndGuard, expected, `guard+next ${state} + ${type} (${by}, expired=${String(expired)})`);
            checked += 1;
          }
        }
      }
    }

    assert.equal(checked, 6 * 6 * 3 * 2);
  });

  it("decodes valid lifecycle literals and rejects unknown values", () => {
    for (const state of WORK_ORDER_STATES) {
      const decoded = decodeWorkOrderState(state);

      assert.equal(Option.isSome(decoded), true);
      assert.equal(Option.getOrNull(decoded), state);
    }

    for (const actor of WORK_ORDER_ACTORS) {
      const decoded = decodeWorkOrderActor(actor);

      assert.equal(Option.isSome(decoded), true);
      assert.equal(Option.getOrNull(decoded), actor);
    }

    for (const eventType of WORK_ORDER_EVENTS) {
      const decoded = decodeWorkOrderEventType(eventType);

      assert.equal(Option.isSome(decoded), true);
      assert.equal(Option.getOrNull(decoded), eventType);
    }

    for (const bad of ["", "OPEN", "pending", "done", "closed", null, 42]) {
      assert.equal(Option.isNone(decodeWorkOrderState(bad)), true, String(bad));
      assert.equal(Option.isNone(decodeWorkOrderActor(bad)), true, String(bad));
      assert.equal(Option.isNone(decodeWorkOrderEventType(bad)), true, String(bad));
    }

    // SAFETY: test exercises runtime defense when an unvalidated event name arrives.
    const unknownEvent = { type: "unknown" as WorkOrderEventName, by: "other" as WorkOrderActorType, expired: false };

    assert.equal(canApplyWorkOrderEvent(unknownEvent), false);
    assert.equal(step("open", unknownEvent), null);
  });
});
