import * as Layer from "effect/Layer";
import { AuctionTableCache } from "./auction-house.ts";
import { DefectTelemetryRef, type DefectTelemetry } from "./background-failures.ts";
import { AuctionHouseLive } from "./cartridges/auction-house/live.ts";
import { AuctionHouseOff } from "./cartridges/auction-house/off.ts";
import type { AuctionHouse } from "./cartridges/auction-house/service.ts";
import { GoogleCalendarLive } from "./cartridges/google-calendar/live.ts";
import { GoogleCalendarOff } from "./cartridges/google-calendar/off.ts";
import type { GoogleCalendar } from "./cartridges/google-calendar/service.ts";
import { WarcraftLogsLive } from "./cartridges/warcraftlogs/live.ts";
import { WarcraftLogsOff } from "./cartridges/warcraftlogs/off.ts";
import type { WarcraftLogs } from "./cartridges/warcraftlogs/service.ts";
import { ClassEmojiCache } from "./events-card-icons.ts";
import { EntryScope } from "./entry-scope.ts";
import { GameLookupCache } from "./game-lookup.ts";
import { botStoresLayer, type BotStores, type StoreBindings } from "./stores/layers.ts";

export type BotOperation = BotStores | GoogleCalendar | AuctionHouse | WarcraftLogs | GameLookupCache | AuctionTableCache | ClassEmojiCache | EntryScope;

export interface OperationBindings extends StoreBindings {
  readonly GOOGLE_CLIENT_ID?: string | undefined;
  readonly GOOGLE_CLIENT_SECRET?: string | undefined;
  readonly BLIZZARD_CLIENT_ID?: string | undefined;
  readonly BLIZZARD_CLIENT_SECRET?: string | undefined;
  readonly WCL_CLIENT_ID?: string | undefined;
  readonly WCL_CLIENT_SECRET?: string | undefined;
}

declare module "./capabilities/contract.ts" {
  interface OperationRegistry {
    readonly services: BotOperation;
  }
}

function hasGoogleCalendarCredentials(env: OperationBindings): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}

function hasAuctionHouseCredentials(env: OperationBindings): boolean {
  return Boolean(env.BLIZZARD_CLIENT_ID?.trim() && env.BLIZZARD_CLIENT_SECRET?.trim());
}

function hasWarcraftLogsCredentials(env: OperationBindings): boolean {
  return Boolean(env.WCL_CLIENT_ID?.trim() && env.WCL_CLIENT_SECRET?.trim());
}

export const botOperationLayer = (env: OperationBindings, telemetry?: DefectTelemetry): Layer.Layer<BotOperation> => {
  const stores = botStoresLayer(env);

  const storesWithCalendar = hasGoogleCalendarCredentials(env)
    ? GoogleCalendarLive.pipe(Layer.provideMerge(stores))
    : Layer.merge(stores, GoogleCalendarOff);

  const core = Layer.mergeAll(storesWithCalendar, GameLookupCache.layer, AuctionTableCache.layer, ClassEmojiCache.layer, EntryScope.layer);

  const withLogs = hasWarcraftLogsCredentials(env)
    ? WarcraftLogsLive.pipe(Layer.provideMerge(core))
    : Layer.merge(core, WarcraftLogsOff);

  const base = hasAuctionHouseCredentials(env)
    ? AuctionHouseLive.pipe(Layer.provideMerge(withLogs))
    : Layer.merge(withLogs, AuctionHouseOff);

  return telemetry === undefined ? base : Layer.merge(base, Layer.succeed(DefectTelemetryRef, telemetry));
};
