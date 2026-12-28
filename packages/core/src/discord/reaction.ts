import * as Effect from "effect/Effect";
import { discordFetchWithRetry, discordHttpError, type DiscordFetch } from "./client.ts";

export function addReaction<R = never>(transport: DiscordFetch<R>, token: string, channel: string, message: string, emoji: string, deadline?: number): Effect.Effect<void, Error, R> {
  return Effect.flatMap(
    discordFetchWithRetry(transport, `https://discord.com/api/v10/channels/${channel}/messages/${message}/reactions/${encodeURIComponent(emoji)}/@me`, {
      method: "PUT",
      headers: { Authorization: `Bot ${token}` },
    }, { deadline }),
    response => response.ok ? Effect.void : Effect.flatMap(Effect.promise(() => discordHttpError(response)), Effect.fail),
  );
}
