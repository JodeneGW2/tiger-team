import assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import { toError } from "@tiger/core/error";
import { toolFailure } from "../src/store-effects.ts";
import type { Call } from "../src/capabilities/tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import type { BotOperation } from "../src/operation-layer.ts";
import { D1Failed } from "../src/stores/d1.ts";
import type { EntryRun } from "../src/stores/d1.ts";
import { run, runFake, runWithStores, type TestStoreSource } from "./run-effect.ts";

const asD1Failed = (cause: unknown): D1Failed => cause instanceof D1Failed ? cause : new D1Failed({ operation: "test.tool", cause });

type StoreRunner = (program: Effect.Effect<string, D1Failed, BotOperation>) => Promise<string>;

export type BoundTool = Omit<ReadOnlyTextTool, "run"> & { run(args: string, call?: Call): Promise<string> };

const bind = (runner: StoreRunner, tool: ReadOnlyTextTool<Error, BotOperation>): BoundTool =>
  ({ ...tool, run: (args, call) => runner(Effect.mapError(tool.run(args, call), asD1Failed)) });

export const boundIn = (stores: EntryRun<BotOperation>, tool: ReadOnlyTextTool<Error, BotOperation>): BoundTool =>
  bind(program => runWithStores(stores, program), tool);

export const boundTool = (source: TestStoreSource, tool: ReadOnlyTextTool<Error, BotOperation>): BoundTool =>
  bind(program => run(source, program), tool);

export const boundTools = (source: TestStoreSource, tools: readonly ReadOnlyTextTool<Error, BotOperation>[]): BoundTool[] =>
  tools.map(tool => boundTool(source, tool));

export const boundRun = (source: TestStoreSource, tools: () => readonly ReadOnlyTextTool<Error, BotOperation>[], pick: number) =>
  async (args: string, call?: Call): Promise<string> => {
    const list = boundTools(source, tools());
    const tool = list[pick];

    if (tool === undefined) throw new Error("missing tool");

    return tool.run(args, call);
  };

export const runOptional = <R>(program: Effect.Effect<string, unknown, R> | undefined): Promise<string> | undefined =>
  program === undefined ? undefined : runFake(program);

type OperationTool = ReadOnlyTextTool<Error | D1Failed, BotOperation>;

const isList = (tools: OperationTool | readonly OperationTool[]): tools is readonly OperationTool[] => Array.isArray(tools);

const inEntry = (runner: StoreRunner, tool: OperationTool): ReadOnlyTextTool<Error> => {
  const bound = bind(runner, tool);

  return { ...tool, run: (args, call) => Effect.tryPromise({ try: () => bound.run(args, call), catch: error => toError(toolFailure(error)) }) };
};

export function effectTools(source: TestStoreSource, tools: readonly OperationTool[]): ReadOnlyTextTool<Error>[];
export function effectTools(source: TestStoreSource, tools: OperationTool): ReadOnlyTextTool<Error>;
export function effectTools(source: TestStoreSource, tools: OperationTool | readonly OperationTool[]) {
  return isList(tools) ? tools.map(tool => inEntry(program => run(source, program), tool)) : inEntry(program => run(source, program), tools);
}

export function effectToolsIn(stores: EntryRun<BotOperation>, tools: readonly OperationTool[]): ReadOnlyTextTool<Error>[];
export function effectToolsIn(stores: EntryRun<BotOperation>, tools: OperationTool): ReadOnlyTextTool<Error>;
export function effectToolsIn(stores: EntryRun<BotOperation>, tools: OperationTool | readonly OperationTool[]) {
  return isList(tools) ? tools.map(tool => inEntry(program => runWithStores(stores, program), tool)) : inEntry(program => runWithStores(stores, program), tools);
}

export const present = <T>(value: T | null): T => {
  assert.ok(value !== null);

  return value;
};
