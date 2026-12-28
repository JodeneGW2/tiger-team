import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { runEffect } from "../../src/capabilities/contract.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { EarlierImages, earlierImagesAction } from "../../src/capabilities/look.ts";
import { withFakeOperation } from "../run-effect.ts";

it.effect("earlierImagesAction runEffect propagates LeaseLost and unexpected defects untouched", () =>
  withFakeOperation(Effect.gen(function* () {
    const lease = new LeaseLost("run closed");
    const fault = new Error("synthetic fault");

    for (const boom of [lease, fault]) {
      const earlierExit = yield* Effect.exit(runEffect(earlierImagesAction, {}, Context.make(EarlierImages, { list: () => Effect.die(boom) })));

      assert.equal(Exit.isFailure(earlierExit) && Cause.squash(earlierExit.cause) === boom, true);
    }
  })));
