import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { toolDefinition } from "./agent.ts";
import type { Capability, FailureOf, Contract, Stop } from "./contract.ts";
import { projection } from "./projection.ts";
import { callIdOrNew, parseArguments } from "./tool-call.ts";
import type { D1Failed } from "../stores/d1.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

export function adminTool<C extends Contract, R, E extends FailureOf<C> | Stop, P>(capability: Capability<C, R, E>, services: (callId: string) => Context.Context<P>, invalid: string): ReadOnlyTextTool<Error | D1Failed, Exclude<R, P>> {
  const { contract } = capability;
  const reply = projection(capability);

  return {
    definition: toolDefinition(contract),
    run: (args, call) => Effect.gen(function* () {
      let input: Schema.Json;

      try {
        input = parseArguments(args, "strict");
      } catch {
        return invalid;
      }

      const result = yield* reply(input, services(callIdOrNew(call?.id)));

      return Result.isSuccess(result) ? JSON.stringify(result.success.json) : invalid;
    }),
  };
}
