import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import { createEffectActor, sendAndAwait, setupEffect } from "@xstate/effect";
import { Effect } from "effect";

const machine = setupEffect({}).createMachine({
  initial: "open",
  states: {
    open: { on: { close: { target: "closed" } } },
    closed: { type: "final" },
  },
});

it.effect("@xstate/effect runs a machine in process on the installed effect and xstate versions", () =>
  Effect.gen(function* () {
    const actor = yield* createEffectActor(machine);
    const before = actor.getSnapshot().value;
    const after = yield* sendAndAwait(actor, { type: "close" });

    assert.deepEqual([before, after.value], ["open", "closed"]);
  }),
);
