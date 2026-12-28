import type { DiscordFetch } from "@tiger/core/discord";
import type { PrivacyClass } from "./agent-tool-registry.ts";
import type { RequestEnv } from "./bot-requests.ts";
import { BOT_CARTRIDGES, type BotCartridgeId } from "./cartridges.ts";
import { guildCraftsRuntime, recipeMaterialsRuntime, workOrdersRuntime } from "./cartridges/guild-crafts/runtime.ts";
import { memberGearRuntime } from "./cartridges/member-gear/runtime.ts";
import { auctionHouseRuntime } from "./cartridges/auction-house/runtime.ts";
import { lootGearOfficerRuntime, lootGearRuntime } from "./cartridges/loot-gear/runtime.ts";
import { warcraftlogsOfficerRuntime, warcraftlogsRuntime } from "./cartridges/warcraftlogs/runtime.ts";
import type { BotCartridgeDefinition, BotCartridgeRuntime } from "./cartridges/types.ts";
import type { BotOperation } from "./operation-layer.ts";

export interface CartridgeRuntimeRequest {
  readonly env: RequestEnv;
  readonly transport: DiscordFetch<BotOperation>;
  readonly row: { readonly request_text: string };
  readonly parts: { readonly onPrivacy?: ((privacy: PrivacyClass | "channel") => void) | undefined };
  readonly id: string;
  readonly requester: string;
  readonly channel: string;
  readonly now: string;
}

export function assertCartridgeRuntimesMatch(
  definitions: readonly Pick<BotCartridgeDefinition, "id" | "audience">[],
  runtimes: readonly Pick<BotCartridgeRuntime, "id" | "audience">[],
): void {
  const seen = new Set<string>();

  for (const runtime of runtimes) {
    if (seen.has(runtime.id)) {
      throw new Error(`Duplicate bot cartridge runtime id: ${runtime.id}.`);
    }

    seen.add(runtime.id);
  }

  const definedIds = definitions.map(cartridge => cartridge.id);

  if (runtimes.length !== definedIds.length || runtimes.some((runtime, index) => runtime.id !== definedIds[index])) {
    throw new Error(`Bot cartridge runtimes [${runtimes.map(item => item.id).join(", ")}] do not match definitions [${definedIds.join(", ")}].`);
  }

  for (const [index, runtime] of runtimes.entries()) {
    const definition = definitions[index];

    if (definition !== undefined && runtime.audience !== definition.audience) {
      throw new Error(`Bot cartridge runtime ${runtime.id} audience (${runtime.audience}) does not match definition audience (${definition.audience}).`);
    }
  }
}

function registerCartridgeRuntimes<
  const Runtimes extends readonly BotCartridgeRuntime<BotCartridgeId, CartridgeRuntimeRequest, BotOperation>[],
>(
  runtimes: Exclude<BotCartridgeId, Runtimes[number]["id"]> extends never ? Runtimes : never,
): readonly BotCartridgeRuntime<BotCartridgeId, CartridgeRuntimeRequest, BotOperation>[] {
  assertCartridgeRuntimesMatch(BOT_CARTRIDGES, runtimes);

  return runtimes;
}

export const BOT_CARTRIDGE_RUNTIMES = registerCartridgeRuntimes([
  guildCraftsRuntime,
  memberGearRuntime,
  workOrdersRuntime,
  recipeMaterialsRuntime,
  auctionHouseRuntime,
  lootGearRuntime,
  lootGearOfficerRuntime,
  warcraftlogsRuntime,
  warcraftlogsOfficerRuntime,
] as const);
