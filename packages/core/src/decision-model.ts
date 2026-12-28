import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseObject } from "./schema.ts";
import { toError } from "./error.ts";
import { recordModelUsage, type ModelUsagePort } from "./text-model.ts";
import type { AiRunOptions, ApplicationAi } from "./application.ts";

type DecisionQuestion =
  | { readonly type: "noul"; readonly instructions: string; readonly criteria: { readonly true: string; readonly false: string } }
  | { readonly type: "score"; readonly instructions: string; readonly criteria: readonly string[] }
  | { readonly type: "choice"; readonly instructions: string; readonly criteria: Readonly<Record<string, string>> };

export interface DecisionInput {
  readonly state: string;
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly model?: "clef" | "clef-flash";
  readonly images?: readonly string[];
}

const nestedUsage = Schema.Struct({ result: Schema.Struct({ usage: looseObject }) });

const clefOutput = Schema.Struct({ answers: looseObject });

const decodeNestedUsage = Schema.decodeUnknownOption(nestedUsage);

const decodeClefOutput = Schema.decodeUnknownSync(clefOutput);

const callDecision = (ai: ApplicationAi, model: string, input: DecisionInput, options: AiRunOptions): Effect.Effect<object, Error> =>
  Effect.tryPromise({ try: () => ai.run(model, input, options), catch: toError });

export const runDecisionModel = <R = never>(ai: ApplicationAi, model: string, input: DecisionInput, options: AiRunOptions, usage?: ModelUsagePort<R>): Effect.Effect<object, Error, R> =>
  Effect.gen(function* () {
    if (model !== "@cf/cloudflare/clef" && model !== "@cf/cloudflare/clef-flash") {
      const output = yield* callDecision(ai, model, input, options);

      if (usage) {
        const nested = decodeNestedUsage(output);

        yield* recordModelUsage(usage, Option.isSome(nested) ? nested.value.result : output, options.gateway.metadata.feature);
      }

      return output;
    }

    const output = yield* callDecision(ai, model, { ...input, model: model === "@cf/cloudflare/clef" ? "clef" : "clef-flash" }, options);

    if (usage) yield* recordModelUsage(usage, output, options.gateway.metadata.feature);

    return { result: yield* Effect.try({ try: () => decodeClefOutput(output), catch: toError }) };
  });
