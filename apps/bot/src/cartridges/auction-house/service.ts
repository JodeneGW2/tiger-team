import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import type { AhPriceResult, CraftCostResult } from "../../auction-house.ts";
import type { BlizzardAhEnv } from "../../blizzard-ah-client.ts";
import type { AhHistoryWindow } from "../../capabilities/auction-contracts.ts";
import type { BotOperation } from "../../operation-layer.ts";
import type { D1Failed } from "../../stores/d1.ts";

export type AuctionHouseEnv = BlizzardAhEnv;

export interface AuctionHouseService {
  readonly readPrice: (
    env: AuctionHouseEnv,
    transport: typeof fetch,
    item: string | number,
    options?: { readonly history?: AhHistoryWindow | undefined; readonly now?: string | undefined },
  ) => Effect.Effect<AhPriceResult, D1Failed>;
  readonly readCraftCost: (
    env: AuctionHouseEnv,
    transport: typeof fetch,
    recipe: string,
    count?: number,
    now?: string,
  ) => Effect.Effect<CraftCostResult, D1Failed>;
  readonly buildTools: (
    env: AuctionHouseEnv,
    transport: typeof fetch,
    now: string,
  ) => Effect.Effect<readonly ReadOnlyTextTool<Error | D1Failed, BotOperation>[]>;
  readonly runMaintenance: (
    env: AuctionHouseEnv,
    now: string,
    transport?: typeof fetch,
    clock?: () => number,
  ) => Effect.Effect<void, D1Failed>;
}

export class AuctionHouse extends Context.Service<AuctionHouse, AuctionHouseService>()(
  "@tiger/bot/cartridges/AuctionHouse",
) {}
