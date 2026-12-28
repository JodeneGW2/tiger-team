import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as Effect from "effect/Effect";
import { D1Failed } from "../../src/stores/d1.ts";
import type { Actor } from "../../src/stores/jobs-store.ts";
import {
  openTrialReview,
  stopRoleDelivery,
} from "../../src/domain/review-commands.ts";

const NOW = "2026-11-01T18:00:00.000Z";

const ACTOR = { member_id: "400000000000000001" };

function isSettledExit<A, E, R>(program: Effect.Effect<A, E, R>): program is Exit.Exit<A, E> {
  return Exit.isExit(program);
}

function expectSettledError<A, R>(
  program: Effect.Effect<A, D1Failed, R>,
  expectedOperation: string,
  expectedPrototype: Error | RangeError,
  expectedMessage: string,
): void {
  assert.strictEqual(isSettledExit(program) && Exit.isFailure(program), true);

  if (!isSettledExit(program) || !Exit.isFailure(program)) return;
  assert.strictEqual(Cause.hasDies(program.cause), false);
  const error = Cause.findErrorOption(program.cause);
  assert.strictEqual(Option.isSome(error), true);

  if (Option.isNone(error)) return;
  assert.strictEqual(error.value instanceof D1Failed, true);
  assert.strictEqual(error.value.operation, expectedOperation);
  const cause = error.value.cause;
  assert.strictEqual(cause instanceof Error, true);

  if (!(cause instanceof Error)) return;
  assert.strictEqual(Object.getPrototypeOf(cause), expectedPrototype);
  assert.strictEqual(cause.message, expectedMessage);
}

describe("domain/review-commands settled prechecks", () => {
  it("returns a settled success Exit for an empty target", () => {
    const empty = openTrialReview(ACTOR, { targetId: "", now: NOW });
    assert.strictEqual(isSettledExit(empty) && Exit.isSuccess(empty), true);

    if (isSettledExit(empty) && Exit.isSuccess(empty)) assert.deepStrictEqual(empty.value, { outcome: "not_trial" });
  });

  it("returns a settled failure Exit with plain Error or RangeError for invalid input", () => {
    expectSettledError(
      openTrialReview({ member_id: "" }, { targetId: "", now: NOW }),
      "trial.openTrialReview",
      Error.prototype,
      "actor.member_id must not be empty",
    );

    expectSettledError(
      stopRoleDelivery(ACTOR, { reviewId: 1, memberId: ACTOR.member_id, now: NOW, reason: "   " }),
      "trial.stopRoleDelivery",
      RangeError.prototype,
      "reason must not be empty",
    );
  });

  it("captures unexpected synchronous exceptions as settled failures with operation and cause identity", () => {
    const unexpected = new TypeError("getter exploded");

    const throwingActor: Actor = {
      get member_id(): string {
        throw unexpected;
      },
    };

    const program = openTrialReview(throwingActor, { targetId: "123", now: NOW });
    assert.strictEqual(isSettledExit(program) && Exit.isFailure(program), true);

    if (!isSettledExit(program) || !Exit.isFailure(program)) return;
    assert.strictEqual(Cause.hasDies(program.cause), false);
    const error = Cause.findErrorOption(program.cause);
    assert.strictEqual(Option.isSome(error), true);

    if (Option.isNone(error)) return;
    assert.strictEqual(error.value instanceof D1Failed, true);
    assert.strictEqual(error.value.operation, "trial.openTrialReview");
    assert.strictEqual(error.value.cause, unexpected);
  });
});
