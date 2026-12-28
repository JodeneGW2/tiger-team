import { guildCraftsCartridge, recipeMaterialsCartridge, workOrdersCartridge } from "./cartridges/guild-crafts/definition.ts";
import { memberGearCartridge } from "./cartridges/member-gear/definition.ts";
import { auctionHouseCartridge } from "./cartridges/auction-house/definition.ts";
import { lootGearCartridge, lootGearOfficerCartridge } from "./cartridges/loot-gear/definition.ts";
import { warcraftlogsCartridge, warcraftlogsOfficerCartridge } from "./cartridges/warcraftlogs/definition.ts";
import { createCartridgeRegistry } from "./cartridges/types.ts";

export const CARTRIDGE_REGISTRY = createCartridgeRegistry()
  .with(guildCraftsCartridge)
  .with(memberGearCartridge)
  .with(workOrdersCartridge)
  .with(recipeMaterialsCartridge)
  .with(auctionHouseCartridge)
  .with(lootGearCartridge)
  .with(lootGearOfficerCartridge)
  .with(warcraftlogsCartridge)
  .with(warcraftlogsOfficerCartridge);

export const BOT_CARTRIDGES = CARTRIDGE_REGISTRY.definitions;

export const CARTRIDGE_ACCESS = CARTRIDGE_REGISTRY.access;

export const CARTRIDGE_PROGRESS = CARTRIDGE_REGISTRY.progress;

export type BotCartridgeId = (typeof BOT_CARTRIDGES)[number]["id"];
