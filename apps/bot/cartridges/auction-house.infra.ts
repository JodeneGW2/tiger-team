import type { WorkerBinding } from "@alchemy.run/cloudflare";
import { runtimeConfig } from "../runtime-config.ts";

export const AUCTION_HOUSE_BINDING_NAMES = ["BLIZZARD_CLIENT_ID", "BLIZZARD_CLIENT_SECRET"] as const;

export type AuctionHouseBindingName = (typeof AUCTION_HOUSE_BINDING_NAMES)[number];

export function auctionHouseSecretNames(
  environment: NodeJS.ProcessEnv = process.env,
): readonly AuctionHouseBindingName[] {
  return runtimeConfig(environment).switches.blizzardAh ? AUCTION_HOUSE_BINDING_NAMES : [];
}

export function auctionHouseInheritedBindings(
  environment: NodeJS.ProcessEnv = process.env,
): Extract<WorkerBinding, { type: "inherit" }>[] {
  return auctionHouseSecretNames(environment).map(name => ({ type: "inherit", name }));
}
