import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { rejects } from "./rejects.ts";
import { runDecisionModel, type DecisionInput } from "../../src/decision-model.ts";
import type { ApplicationAi } from "../../src/application.ts";

const input: DecisionInput = { state: "untrusted data", questions: { level: { type: "score", instructions: "Rate the state", criteria: ["Low", "Medium", "High"] } } };

const options = { gateway: { id: "default", skipCache: true, collectLog: false, metadata: { feature: "test" } } };

const result = { answers: { level: { type: "score", score: 1.8, confidence: 0.82, probabilities: { 0: 0.02, 1: 0.16, 2: 0.82 } } } };

for (const model of ["typesafe/jev", "@cf/cloudflare/clef-flash", "@cf/cloudflare/clef"]) {
  it.live(`${model} keeps state, questions, confidence and gateway options`, () => Effect.gen(function* () {
    const ai: ApplicationAi = {
      async run(actualModel, actualInput, actualOptions) {
        assert.equal(actualModel, model);
        assert.deepEqual(actualOptions, options);
        assert.deepEqual(actualInput, model === "typesafe/jev" ? input : { ...input, model: model === "@cf/cloudflare/clef" ? "clef" : "clef-flash" });

        return model === "typesafe/jev" ? { result } : { ...result, usage: { input_tokens: 30, output_tokens: 0 } };
      },
    };

    assert.deepEqual(yield* runDecisionModel(ai, model, input, options), { result });
  }));
}

it.live("invalid Clef envelopes fail at the adapter boundary", () => Effect.gen(function* () {
  yield* rejects(runDecisionModel({ async run() { return { response: "not an answer" }; } }, "@cf/cloudflare/clef", input, options));
}));

it.live("Jev accepts a Noul with choice and score questions", () => Effect.gen(function* () {
  const mixed: DecisionInput = {
    state: input.state,
    questions: {
      ...input.questions,
      hasColor: { type: "noul", instructions: "Does the request name a color?", criteria: { true: "A color is named.", false: "The request gives no color." } },
      color: { type: "choice", instructions: "Select a color.", criteria: { red: "Red", blue: "Blue" } },
    },
  };

  const output = { result: { answers: { ...result.answers, hasColor: { type: "noul", noul: 0.9 }, color: { type: "choice", choice: "red", probabilities: { red: 0.8, blue: 0.2 } } } } };

  const ai: ApplicationAi = {
    async run(model, request, config) {
      assert.equal(model, "typesafe/jev");
      assert.deepEqual(request, mixed);
      assert.deepEqual(config, options);

      return output;
    },
  };

  assert.deepEqual(yield* runDecisionModel(ai, "typesafe/jev", mixed, options), output);
}));
