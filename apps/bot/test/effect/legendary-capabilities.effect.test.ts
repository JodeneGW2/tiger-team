import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { runEffect } from "../../src/capabilities/contract.ts";
import {
  LegendaryMember, LegendaryOfficer, LegendaryReads,
  legendaryChainsAction, manageLegendaryChainAction, myLegendaryAction,
  type LegendaryMemberJobs, type LegendaryOfficerJobs, type LegendaryReadJobs,
} from "../../src/capabilities/legendary.ts";
import type { Call } from "../../src/capabilities/tool-call.ts";
import { withFakeOperation } from "../run-effect.ts";

const unexpected = (): never => assert.fail("unexpected job");

const readServices = (read: LegendaryReadJobs["read"]) => Context.make(LegendaryReads, { read });

const memberServices = (
  member: LegendaryMemberJobs["member"],
  keyFor: (call: Call) => Effect.Effect<string> = call => Effect.succeed(`member-${call?.id ?? "none"}`),
) => (call: Call) => Context.make(LegendaryMember, { callKey: () => keyFor(call), member });

const officerServices = (
  overrides: Partial<Omit<LegendaryOfficerJobs, "callKey">> = {},
  keyFor: (call: Call) => Effect.Effect<string> = call => Effect.succeed(`key-${call?.id ?? "none"}`),
) => (call: Call) => Context.make(LegendaryOfficer, {
  officer: () => Effect.succeed(true),
  callKey: () => keyFor(call),
  legendary: { officer: unexpected, notify: unexpected },
  ...overrides,
});

it.effect("Legendary capability runEffect calls preserve faults and LeaseLost untouched", () =>
  withFakeOperation(Effect.gen(function* () {
    const fault = new Error("synthetic read fault");
    const leaseLost = new LeaseLost("The run is closed.");

    for (const defect of [fault, leaseLost]) {
      const failing = readServices(() => Effect.promise(() => Promise.reject(defect)));
      const exit = yield* Effect.exit(runEffect(legendaryChainsAction, {}, failing));

      assert.ok(Exit.isFailure(exit) && Cause.squash(exit.cause) === defect);
    }

    const memberFault = new LeaseLost("The run is closed.");
    const failingMember = memberServices(() => Effect.promise(() => Promise.reject(memberFault)));
    const memberExit = yield* Effect.exit(runEffect(myLegendaryAction, { action: "join" }, failingMember({ id: "c1" })));

    assert.ok(Exit.isFailure(memberExit) && Cause.squash(memberExit.cause) === memberFault);

    const notifyFault = new LeaseLost("The run is closed.");
    const failingNotify = officerServices({ legendary: { officer: () => Effect.succeed({ text: "Checked." }), notify: () => Effect.promise(() => Promise.reject(notifyFault)) } });
    const officerExit = yield* Effect.exit(runEffect(manageLegendaryChainAction, { action: "check" }, failingNotify({ id: "c1" })));

    assert.ok(Exit.isFailure(officerExit) && Cause.squash(officerExit.cause) === notifyFault);
  })));
