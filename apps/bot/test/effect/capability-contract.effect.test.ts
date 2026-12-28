import assert from "node:assert/strict";
import { it, vi } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { AuctionHouse, GameData, ahPrice, type AuctionServices } from "../../src/capabilities/auction.ts";
import { InvalidInput, RequestTime, defineContract, implement, runEffect, strictFields } from "../../src/capabilities/contract.ts";

import { runCapability as run, withFakeOperation } from "../run-effect.ts";

const NOW = "2026-12-07T15:30:00.000Z";

class ClosedRun extends Error {}

function brokenServices(closed: ClosedRun): Context.Context<AuctionServices> {
  return Context.make(AuctionHouse, { snapshot: Effect.promise(() => Promise.reject(closed)) }).pipe(
    Context.add(GameData, { items: () => Effect.succeed([]), recipe: () => Effect.succeed(null), recipes: () => Effect.succeed([]) }),
    Context.add(RequestTime, { now: NOW }),
  );
}

it.effect("runEffect shares decoding, handler execution, refusals, and defects with run", () =>
  withFakeOperation(Effect.gen(function* () {
    const echoCountContract = defineContract({
      name: "echo_count",
      description: "Test capability for runEffect.",
      input: Schema.Struct({ count: Schema.Number }),
      decodeOptions: strictFields,
      output: Schema.Struct({ doubled: Schema.Number }),
      failure: Schema.Struct({ reason: Schema.Literal("negative") }),
      annotations: { readOnly: true },
    });

    const capability = implement(echoCountContract, ({ count }) =>
      count < 0 ? Effect.fail({ reason: "negative" as const }) : Effect.succeed({ doubled: count * 2 }));

    const built = runEffect(capability, { count: 4 }, Context.empty());
    const spy = vi.spyOn(capability, "handler");

    const composed = yield* Effect.gen(function* () {
      const first = yield* built;
      const second = yield* runEffect(capability, { count: 7 }, Context.empty());

      return [first.doubled, second.doubled];
    });

    assert.deepEqual(composed, [8, 14]);
    assert.equal(spy.mock.calls.length, 2);

    for (const bad of [{ count: "nope" }, { count: 1, extra: true }]) {
      const effectRes = yield* Effect.result(runEffect(capability, bad, Context.empty()));
      const promiseRes = yield* Effect.promise(() => run(capability, bad, Context.empty()));

      assert.ok(Result.isFailure(effectRes) && effectRes.failure instanceof InvalidInput);
      assert.ok(Result.isFailure(promiseRes) && promiseRes.failure instanceof InvalidInput);
      assert.equal(effectRes.failure.capability, "echo_count");
      assert.equal(promiseRes.failure.capability, "echo_count");
    }

    assert.equal(spy.mock.calls.length, 2, "invalid input must not call handler");

    const refusedEffect = yield* Effect.result(runEffect(capability, { count: -1 }, Context.empty()));
    const refusedRun = yield* Effect.promise(() => run(capability, { count: -1 }, Context.empty()));

    assert.deepEqual(refusedEffect, Result.fail({ reason: "negative" }));
    assert.deepEqual(refusedRun, Result.fail({ reason: "negative" }));

    const closed = new ClosedRun("closed");
    const broken = brokenServices(closed);
    const exit = yield* Effect.exit(runEffect(ahPrice, { item: "13510" }, broken));

    assert.equal(Exit.isFailure(exit) && Cause.squash(exit.cause) === closed, true);
    yield* Effect.promise(() => assert.rejects(run(ahPrice, { item: "13510" }, broken), error => error === closed));
  })));
