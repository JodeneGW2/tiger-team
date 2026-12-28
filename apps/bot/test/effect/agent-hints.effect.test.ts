import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { ackOf, type HintAi } from "../../src/agent-hints.ts";

const hanging: HintAi = { run: () => new Promise<object>(() => undefined) };

it.effect("a hint call that never answers gives no ack after the hint time, with no timer left", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(ackOf(hanging, "default", "checks out"));

    yield* TestClock.adjust(3_999);
    assert.isUndefined(fiber.pollUnsafe());
    yield* TestClock.adjust(1);
    assert.isNull(yield* Fiber.join(fiber));
  }));

it.effect("a hint call that answers at once leaves nothing waiting for the timeout", () =>
  Effect.gen(function* () {
    const fast: HintAi = { run: () => Promise.resolve({ data: [] }) };

    assert.isNull(yield* ackOf(fast, "default", "checks out"));
    assert.deepStrictEqual(yield* TestClock.testClockWith(clock => Effect.succeed(clock.stateUnsafe().sleeps)), []);
  }));
