import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AGENT_TOOLS, type AgentToolName } from "../agent-tool-registry.ts";
import type { Chat } from "./chat-tool.ts";
import { defineContract, implement, strictFields } from "./contract.ts";
import { strictParameters } from "./effect-parameters.ts";

const MacroLine = Schema.Struct({ n: Schema.Int, text: Schema.String, explanation: Schema.String });

const MacroIssue = Schema.Struct({ line: Schema.Int, severity: Schema.Literals(["error", "warning"]), message: Schema.String });

const NameCheck = Schema.Struct({
  name: Schema.String, line: Schema.Int, kind: Schema.Literals(["spell", "item", "unknown"]), found: Schema.Boolean,
  source: Schema.optional(Schema.Literals(["lookup", "local list"])), category: Schema.optional(Schema.String), url: Schema.optional(Schema.String),
  rank: Schema.optional(Schema.Int), ranksKnown: Schema.optional(Schema.Array(Schema.Int)), suggestions: Schema.optional(Schema.Array(Schema.String)),
});

const MacroReport = Schema.Struct({
  ok: Schema.Boolean, characters: Schema.Int, bytes: Schema.Int, limit: Schema.Int,
  lines: Schema.Array(MacroLine), issues: Schema.Array(MacroIssue), names: Schema.Array(NameCheck), codeBlock: Schema.optional(Schema.String),
});

export type MacroReport = typeof MacroReport.Type;

export type MacroIssue = typeof MacroIssue.Type;

export type NameCheck = typeof NameCheck.Type;

export type MacroLine = typeof MacroLine.Type;

const MacroInput = Schema.Struct({ macro: Schema.String.check(Schema.isMinLength(1), Schema.isMaxCodePoints(4000)) });

export class MacroChecker extends Context.Service<MacroChecker, (macro: string) => Effect.Effect<MacroReport>>()("tiger/capabilities/MacroChecker") {}

export const checkMacroContract = defineContract({
  name: "check_macro" satisfies AgentToolName,
  description: "Validate a WoW macro for the WoW Forever client before you show it. It checks the 255-character limit, #showtooltip, slash commands, [conditionals] and @units, every spell, item and rank against the Wowhead Forever database, and the Lua API of /run and /script. It returns the issues, a line-by-line parse for your explanation, and a code block (`codeBlock`) when the macro has no error. Always call it on a macro you write or change, fix every error, and call it again. A warning (for example a spell that could not be verified because the lookup is down) is not an error: show the macro with one short note. Never show a macro that has an error.",
  access: AGENT_TOOLS.check_macro,
  parameters: strictParameters(MacroInput),
  chat: { arguments: "required", json: "plain", invalid: "Give the macro text in the macro field." } as const satisfies Chat,
  input: MacroInput,
  decodeOptions: strictFields,
  output: Schema.Struct({ source: Schema.String, ...MacroReport.fields }),
  failure: Schema.Never,
  annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: true },
});

export const checkMacro = implement(checkMacroContract, ({ macro }) => Effect.gen(function*() {
  const check = yield* MacroChecker;

  return { source: "WoW Forever client rules and the Wowhead Forever database", ...(yield* check(macro)) };
}));
