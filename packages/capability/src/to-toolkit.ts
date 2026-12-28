import { Context, type Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";

type PlainSchema = Schema.Codec<unknown, unknown, never, never>;

export interface ToolkitAnnotations {
  readonly readOnly: boolean;
  readonly destructive?: boolean;
  readonly idempotent?: boolean;
  readonly openWorld?: boolean;
}

export interface ToolkitContract {
  readonly name: string;
  readonly description: string;
  readonly input: PlainSchema;
  readonly output: PlainSchema;
  readonly failure: PlainSchema;
  readonly annotations: ToolkitAnnotations;
}

export function toTool<C extends ToolkitContract>(contract: C) {
  const { readOnly, destructive, idempotent, openWorld } = contract.annotations;
  let hints = Context.make(Tool.Readonly, readOnly).pipe(Context.add(Tool.Strict, true));

  if (destructive !== undefined) hints = Context.add(hints, Tool.Destructive, destructive);

  if (idempotent !== undefined) hints = Context.add(hints, Tool.Idempotent, idempotent);

  if (openWorld !== undefined) hints = Context.add(hints, Tool.OpenWorld, openWorld);

  return Tool.make<C["name"], C["input"], C["output"], C["failure"]>(contract.name, {
    description: contract.description,
    parameters: contract.input,
    success: contract.output,
    failure: contract.failure,
  }).annotateMerge(hints);
}

export const toToolkit: typeof Toolkit.make = Toolkit.make;
