import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { fixtureId } from "../../corpus/world.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { InvalidInput, RequestTime, runEffect } from "../../src/capabilities/contract.ts";
import {
  CREATE_WORK_ORDER_AMBIGUOUS_MESSAGE,
  CREATE_WORK_ORDER_INVALID_CALL_ID_MESSAGE,
  CREATE_WORK_ORDER_INVALID_MESSAGE,
  CREATE_WORK_ORDER_UNKNOWN_COMMIT_MESSAGE,
  CreateWorkOrderAccess,
  CreateWorkOrderCommitUnknown,
  createWorkOrder,
  type CreateWorkOrderFailure,
  type CreateWorkOrderOutput,
  type CreateWorkOrderServices,
  type CreateWorkOrderWriter,
} from "../../src/capabilities/work-orders.ts";
import { UPLOAD } from "../core/addon-fixture.ts";

const CRAFTER = fixtureId("member.m09");

function makeStubServices(
  callId: string | undefined,
  create: CreateWorkOrderWriter,
  now = UPLOAD,
): Context.Context<CreateWorkOrderServices> {
  return Context.make(RequestTime, { now }).pipe(
    Context.add(CreateWorkOrderAccess, { callId, create }),
  );
}

it.effect("createWorkOrder runEffect validates input, refuses malformed callId, stays lazy, and maps failures", () =>
  Effect.gen(function* () {
    const unusedServices = makeStubServices("c-unused", () => Effect.die(new Error("must not run")));

    const invalidJsonInputs: readonly Schema.Json[] = [
      null,
      true,
      1,
      [],
      {},
      { recipe: "Stitch Runecloth Bag", materials: "have", quantity: 0 },
      { recipe: "Stitch Runecloth Bag", materials: "have", extra: true },
    ];

    for (const bad of invalidJsonInputs) {
      const effectInvalid = yield* Effect.result(runEffect(createWorkOrder, bad, unusedServices));
      assert.ok(Result.isFailure(effectInvalid) && effectInvalid.failure instanceof InvalidInput);
      assert.equal(effectInvalid.failure.message, CREATE_WORK_ORDER_INVALID_MESSAGE);
      assert.equal(effectInvalid.failure.cause, undefined);
    }

    const validInput: Schema.Json = { recipe: "Stitch Runecloth Bag", materials: "have" };

    for (const malformedId of ["bad\nid", "bad\0id", "bad\u007fid", "x".repeat(257)]) {
      const effectMalformed: Result.Result<CreateWorkOrderOutput, CreateWorkOrderFailure | InvalidInput> = yield* Effect.result(runEffect(createWorkOrder, validInput, makeStubServices(malformedId, () => Effect.die(new Error("must not run")))));
      assert.deepEqual(effectMalformed, Result.fail({ outcome: "refused", reason: "invalid_call_id", status: 400, message: CREATE_WORK_ORDER_INVALID_CALL_ID_MESSAGE }));
    }

    const stubNullItem = makeStubServices("call-null-item", () => Effect.succeed({
      outcome: "refused",
      reason: "recipe_ambiguous",
      candidates: [{ profession: "enchanting", recipe_key: "1", recipe_name: "Enchant Bracer", item_name: null, item_id: null, recipe_id: 1 }],
    }));

    const lazyEffect = runEffect(createWorkOrder, { recipe: "Enchant", materials: "none" }, stubNullItem);
    const effectNullItem = yield* Effect.result(lazyEffect);

    assert.deepEqual(effectNullItem, Result.fail({
      outcome: "clarify",
      reason: "recipe_ambiguous",
      status: 409,
      message: CREATE_WORK_ORDER_AMBIGUOUS_MESSAGE,
      candidates: [{ reference: "enchanting:1", recipe: "Enchant Bracer", item: null, profession: "enchanting" }],
    }));

    const baseInput: Schema.Json = { recipe: "Stitch Runecloth Bag", materials: "have", crafter: CRAFTER };

    const directUnknown = yield* Effect.result(runEffect(createWorkOrder, baseInput, makeStubServices("d-unknown", () =>
      Effect.fail(new CreateWorkOrderCommitUnknown({ message: CREATE_WORK_ORDER_UNKNOWN_COMMIT_MESSAGE })),
    )));

    assert.ok(Result.isFailure(directUnknown) && !(directUnknown.failure instanceof InvalidInput));
    assert.equal(directUnknown.failure.outcome, "unknown_commit");

    const leaseErr = new LeaseLost("run closed");
    const exit = yield* Effect.exit(runEffect(createWorkOrder, baseInput, makeStubServices("l-eff", () => Effect.die(leaseErr))));
    assert.equal(Exit.isFailure(exit) && Cause.squash(exit.cause) === leaseErr, true);
  }));
