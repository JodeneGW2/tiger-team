import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { generateFollowup, type ApplicationAi, type ModelConfig } from "../../src/application.ts";

it.effect("a model call that outlives its deadline is stopped and records no usage afterwards", () => Effect.gen(function* () {
  const recorded: string[] = [];
  let finish = (): void => undefined;

  const answer = new Promise<object>(resolve => {
    finish = () => resolve({ response: "Late answer?", usage: { prompt_tokens: 3, completion_tokens: 2 } });
  });

  const ai: ApplicationAi = { run: () => answer };

  const config: ModelConfig = {
    ai,
    gateway: "g",
    textModel: "@cf/test/text",
    usage: {
      reservePrimaryCall: () => Effect.succeed(true),
      recordUsage: (_day, feature) => Effect.sync(() => { recorded.push(feature); }),
      countFallback: () => Effect.void,
    },
  };

  const fiber = yield* Effect.forkChild(generateFollowup("I moved the raid spread marks.", config));
  yield* TestClock.adjust(6_000);
  const result = yield* Fiber.join(fiber);

  assert.equal(result.source, "fallback");
  finish();
  yield* Effect.promise(() => sleep(30));
  assert.deepEqual(recorded, []);
}));
