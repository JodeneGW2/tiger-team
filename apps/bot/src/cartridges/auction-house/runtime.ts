import * as Effect from "effect/Effect";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import type { BotOperation } from "../../operation-layer.ts";
import type { D1Failed } from "../../stores/d1.ts";
import { defineCartridgeRuntime } from "../types.ts";
import { auctionHouseCartridge } from "./definition.ts";
import { AuctionHouse, type AuctionHouseEnv } from "./service.ts";

export const auctionHouseTools = (
  env: AuctionHouseEnv,
  transport: typeof fetch,
  now: string,
): Effect.Effect<readonly ReadOnlyTextTool<Error | D1Failed, BotOperation>[], never, AuctionHouse> =>
  Effect.flatMap(AuctionHouse, service => service.buildTools(env, transport, now));

export const auctionHouseRuntime = defineCartridgeRuntime({
  id: auctionHouseCartridge.id,
  audience: auctionHouseCartridge.audience,
  placement: auctionHouseCartridge.placement,
  buildTools: ({ env, transport, now }: {
    readonly env: AuctionHouseEnv;
    readonly transport: typeof fetch;
    readonly now: string;
  }) => auctionHouseTools(env, transport, now),
});
