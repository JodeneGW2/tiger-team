import type { LeaseLost } from "./capabilities/lease.ts";
import { sha256Hex } from "@tiger/core/crypto";
import * as Effect from "effect/Effect";
import { callIdOrNew, type Call } from "./capabilities/tool-call.ts";
import { OFFICERS_ONLY } from "./capabilities/raid-common.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import { isServingOfficer } from "./domain/members.ts";
import { resolveCommandRaids } from "./domain/raid-commands.ts";
import type { RaidCommandRecord } from "./stores/raid-store.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import type { ChannelAudience } from "./agent-tool-registry.ts";
import { replyAudience, type ChannelAudienceEnv } from "./channel-posts.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";
import type { PreparationEnv } from "./preparation-commands.ts";
import type { ChannelPostStore } from "./stores/channel-post-store.ts";
import { type D1Failed } from "./stores/d1.ts";
import { GuildFactsStore } from "./stores/guild-facts-store.ts";
import { MembershipStore } from "./stores/membership-store.ts";
import { RaidStore } from "./stores/raid-store.ts";
import { RaidViewStore } from "./stores/raid-view-store.ts";

export type ParityBindings = Partial<Pick<RaidJobEnv, "DISCORD_RAID_CHANNEL_ID">>
  & Partial<Pick<PreparationEnv, "PREP_DRAFT" | "DISCORD_PREP_CHANNEL_ID">>
  & { readonly DISCORD_LOOT_STANDINGS_CHANNEL_ID?: string | undefined; readonly DISCORD_CHIEF_OF_STAFF_CHANNEL_ID?: string; readonly DISCORD_RAID_LEADERSHIP_CHANNEL_ID?: string | undefined };

export type HeldViewerEnv = Partial<ChannelAudienceEnv>;

export function heldViewer<R>(env: HeldViewerEnv, requester: string, channelId: string | undefined, transport: DiscordFetch<R>, known?: ChannelAudience): Effect.Effect<string, D1Failed | LeaseLost, GuildFactsStore | ChannelPostStore | MembershipStore | R> {
  if (channelId === undefined) return Effect.succeed("");

  return Effect.gen(function* () {
    if (known === "officers" || (yield* Effect.flatMap(GuildFactsStore, store => store.isDmChannel(channelId, requester)))) return requester;

    if (known !== undefined || !(yield* isServingOfficer(requester))) return "";

    return (yield* replyAudience(env, transport, channelId)) === "officers" ? requester : "";
  });
}

export async function callDigest(requestId: string, call: Call): Promise<string> {
  return (await sha256Hex(`${requestId}:${callIdOrNew(call?.id)}`)).slice(0, 20);
}

export function callKeyOf(requestId: string, call: Call) {
  return () => Effect.promise(() => callDigest(requestId, call));
}

export function pickRaid(now: string, raid: number | undefined, which: "next" | "last", viewer: string): Effect.Effect<RaidCommandRecord | null, D1Failed, RaidStore | RaidViewStore> {
  if (raid !== undefined) return Effect.map(resolveCommandRaids(String(raid), now, GUILD_TIME_ZONE, viewer), rows => rows[0] ?? null);

  if (which === "next") return Effect.map(resolveCommandRaids(undefined, now, GUILD_TIME_ZONE, undefined), rows => rows[0] ?? null);

  return Effect.gen(function* () {
    const lastId = yield* Effect.flatMap(RaidViewStore, store => store.readLatestStartedRaidId(now));

    return lastId === null ? null : (yield* resolveCommandRaids(String(lastId), now, GUILD_TIME_ZONE, viewer))[0] ?? null;
  });
}

export function officerRefusal(requester: string): Effect.Effect<typeof OFFICERS_ONLY | null, D1Failed, MembershipStore> {
  return Effect.map(isServingOfficer(requester), serving => serving ? null : OFFICERS_ONLY);
}
