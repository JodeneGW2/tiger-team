import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { chatTool } from "./capabilities/chat-tool.ts";
import { CapabilityCatalog, discoverCapabilities } from "./capabilities/discovery.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { COMMAND_DEFINITIONS, OFFICER_PERMISSION } from "./commands.ts";
import { blockedTools, type ToolCallerContext } from "./agent-tool-registry.ts";

const COMMAND_FIELD_GUIDE = {
  commandTypes: { 1: "slash_command" },
  optionTypes: { 1: "subcommand", 2: "subcommand_group", 3: "string", 4: "integer", 5: "boolean", 6: "user", 7: "channel", 8: "role" },
  integrationTypes: { 0: "server_installation" },
  contexts: { 0: "server_channel", 1: "direct_message" },
  defaults: { required: false, autocomplete: false, default_member_permissions: "no extra Discord permission" },
  permissions: { [OFFICER_PERMISSION]: "Manage Events. The /officer handlers also require a current officer or the GM." },
  limits: "max_length is a character limit; min_value and max_value bound integers; channel_types lists the Discord channel types offered by the picker.",
} as const;

export function capabilityDiscoveryTool(caller: ToolCallerContext, tools: () => readonly ReadOnlyTextTool<Error, unknown>[]): ReadOnlyTextTool {
  const officer = caller.holds.has("officer");

  const services = Context.make(CapabilityCatalog, {
    blocked: blockedTools(caller),
    commandFieldGuide: COMMAND_FIELD_GUIDE,
    commands: COMMAND_DEFINITIONS.filter(command => officer || !("default_member_permissions" in command)),
    tools: () => Effect.sync(() => tools().map(tool => tool.definition.function)),
  });

  return chatTool(discoverCapabilities, services);
}
