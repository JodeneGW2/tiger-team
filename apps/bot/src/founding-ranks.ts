import * as Effect from "effect/Effect";
import type { D1Failed } from "./stores/d1.ts";
import { mapRoleError, RoleStore } from "./stores/role-store.ts";

interface FoundingRankEnv {
  readonly DISCORD_BOT_LOG_CHANNEL_ID?: string | undefined;
}

export function runFoundingRanks(
  env: FoundingRankEnv,
  now: string,
): Effect.Effect<void, D1Failed, RoleStore> {
  const channelId = env.DISCORD_BOT_LOG_CHANNEL_ID;

  if (!channelId) return Effect.void;
  const token = crypto.randomUUID();

  return Effect.flatMap(RoleStore, store => store.runFoundingRanksPass(channelId, now, token)).pipe(
    Effect.mapError(mapRoleError),
  );
}
