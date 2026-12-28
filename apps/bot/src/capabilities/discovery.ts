import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AGENT_TOOLS, toolAccess, type AgentToolName, type BlockedTools } from "../agent-tool-registry.ts";
import type { Chat } from "./chat-tool.ts";
import { CommandList } from "./command-definition.ts";
import { defineContract, implement, strictFields } from "./contract.ts";
import { effectParameters } from "./effect-parameters.ts";

const SUMMARY_CHARS = 80;

const DESCRIPTION = "Discover exact Discord slash-command help and the bot capabilities available to this caller. Use for 'what commands or tools can you use', '/away options', or how to invoke a capability. Returns public registration metadata: subcommands, option types, required flags, choices, limits, autocomplete, contexts and permissions, plus caller-accessible tool names, a one-sentence summary of each tool, read/write effects and result privacy. It also lists the names of tools that this caller cannot use here, with the reason: give that reason, never say you cannot do it. Read-only: runs no command or other tool. Never returns tool parameter schemas or private records, or officer-only commands to members.";

const DISCOVERY_NOTE = "Read-only discovery. This runs no command or other tool. tools lists what this caller can use here. blocked lists the other tools with the reason to give. Tool input schemas are not included.";

const READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false } as const;

export function toolSummary(description: string): string {
  const first = description.trim().split(/(?<=[.!?])\s/u)[0] ?? "";

  return first.length <= SUMMARY_CHARS ? first : `${first.slice(0, SUMMARY_CHARS - 1).trimEnd()}…`;
}

export const DiscoverCapabilitiesInput = Schema.Record(Schema.String, Schema.Never);

export type DiscoverCapabilitiesInput = typeof DiscoverCapabilitiesInput.Type;

const Labels = Schema.Record(Schema.String, Schema.String);

export const CommandFieldGuide = Schema.Struct({
  commandTypes: Labels, optionTypes: Labels, integrationTypes: Labels, contexts: Labels,
  defaults: Schema.Struct({ required: Schema.Boolean, autocomplete: Schema.Boolean, default_member_permissions: Schema.String }),
  permissions: Labels, limits: Schema.String,
});

export const DiscoveredTool = Schema.Struct({
  name: Schema.String, description: Schema.String, access: Schema.Literals(["read", "write"]),
  resultPrivacy: Schema.Literals(["private_to_the_caller", "no_private_result_data"]),
});

export const DiscoverCapabilitiesOutput = Schema.Struct({
  note: Schema.String, commandFieldGuide: CommandFieldGuide, commands: CommandList,
  tools: Schema.Array(DiscoveredTool),
  blocked: Schema.Array(Schema.Struct({ reason: Schema.String, tools: Schema.mutable(Schema.Array(Schema.String)) })),
});

export type DiscoverCapabilitiesOutput = typeof DiscoverCapabilitiesOutput.Type;

export interface ListedTool {
  readonly name: string;
  readonly description?: string | undefined;
}

export class CapabilityCatalog extends Context.Service<CapabilityCatalog, {
  readonly commands: typeof CommandList.Type;
  readonly commandFieldGuide: typeof CommandFieldGuide.Type;
  readonly tools: () => Effect.Effect<readonly ListedTool[]>;
  readonly blocked: readonly BlockedTools[];
}>()("tiger/capabilities/CapabilityCatalog") {}

const DISCOVER_CAPABILITIES_PARAMETERS = effectParameters(DiscoverCapabilitiesInput, strictFields);

export const discoverCapabilitiesContract = defineContract({
  name: "discover_capabilities" satisfies AgentToolName,
  description: DESCRIPTION,
  access: AGENT_TOOLS.discover_capabilities,
  parameters: DISCOVER_CAPABILITIES_PARAMETERS,
  chat: { arguments: "none" } as const satisfies Chat,
  decodeOptions: strictFields,
  input: DiscoverCapabilitiesInput,
  output: DiscoverCapabilitiesOutput,
  failure: Schema.Never,
  annotations: READ,
});

export const discoverCapabilities = implement(discoverCapabilitiesContract, () => Effect.gen(function*() {
  const { commands, commandFieldGuide, tools, blocked } = yield* CapabilityCatalog;
  const listed = yield* tools();
  const summarized: (typeof DiscoveredTool.Type)[] = [];

  for (const { name, description } of listed) {
    const access = toolAccess(name);

    if (access === undefined) {
      return yield* Effect.die(new Error(`The tool ${name} is not in the registry of the agent tools.`));
    }

    summarized.push({
      name,
      description: toolSummary(description ?? ""),
      access: access.access,
      resultPrivacy: access.private ? "private_to_the_caller" : "no_private_result_data",
    });
  }

  return { note: DISCOVERY_NOTE, commandFieldGuide, commands, tools: summarized, blocked };
}));
