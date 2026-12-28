import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import {
  AwayConfirmAccess,
  awayConfirm,
  type AuthorizedAwayConfirm,
} from "../../src/capabilities/away-file.ts";
import { InvalidInput, RequestTime, runEffect } from "../../src/capabilities/contract.ts";

const NOW = "2026-12-16T18:00:00.000Z";

const OWNER = "400000000000000001";

function makeStubConfirmHandle(overrides: Partial<AuthorizedAwayConfirm> = {}): AuthorizedAwayConfirm {
  return {
    memberId: OWNER,
    rank: "raider",
    confirm: () => Effect.die(new Error("Confirmation before authorization")),
    ...overrides,
  };
}

it.effect("awayConfirm runEffect rejects invalid input before authorization, enforces raid rank, and dies on empty memberId", () =>
  Effect.gen(function* () {
    let authorizeCalls = 0;

    const confirmServices = (handle: AuthorizedAwayConfirm = makeStubConfirmHandle()) =>
      Context.make(AwayConfirmAccess, {
        authorize: () => {
          authorizeCalls += 1;

          return Effect.succeed(handle);
        },
      }).pipe(Context.add(RequestTime, { now: NOW }));

    for (const bad of [{}, { draftId: "" }, { draftId: "bad/id" }, { draftId: "a".repeat(65) }, { draftId: "abc", extra: true }]) {
      const failed = yield* Effect.result(runEffect(awayConfirm, bad, confirmServices()));

      assert.ok(Result.isFailure(failed));
      assert.ok(failed.failure instanceof InvalidInput, JSON.stringify(bad));
    }

    assert.equal(authorizeCalls, 0);

    let confirmCalls = 0;

    const plainConfirm = yield* Effect.result(runEffect(
      awayConfirm,
      { draftId: "draft00000000001" },
      confirmServices(makeStubConfirmHandle({
        rank: "member",
        confirm: () => {
          confirmCalls += 1;

          return Effect.die(new Error("must not run"));
        },
      })),
    ));

    assert.ok(Result.isFailure(plainConfirm));
    assert.ok(!(plainConfirm.failure instanceof InvalidInput));
    assert.equal(plainConfirm.failure.outcome, "refused");
    assert.equal(plainConfirm.failure.reason, "forbidden");
    assert.equal(confirmCalls, 0);

    const exit = yield* Effect.exit(runEffect(awayConfirm, { draftId: "draft00000000001" }, confirmServices(makeStubConfirmHandle({ memberId: "" }))));
    assert.ok(Exit.isFailure(exit));
    const failure = Cause.squash(exit.cause);
    assert.match(failure instanceof Error ? failure.message : String(failure), /empty memberId/u);
  }));
