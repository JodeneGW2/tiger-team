import { discordFetchWithRetry, type DiscordFetch, DISCORD_API } from "@tiger/core/discord";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";

export const withDiscordTyping = <A, E, R, RT = never>(env: { readonly DISCORD_BOT_TOKEN: string }, transport: DiscordFetch<RT>, channel: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | RT> =>
  Effect.gen(function* () {
    const typing = discordFetchWithRetry(transport, `${DISCORD_API}/channels/${channel}/typing`, { method: "POST", headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` } }, { retryRateLimits: false }).pipe(
      Effect.map(response => response.ok),
      Effect.catch(() => Effect.succeed(false)),
    );

    const fiber = yield* Effect.forkChild(Effect.repeat(typing, { schedule: Schedule.spaced(Duration.seconds(8)), until: ok => !ok }));

    return yield* Effect.ensuring(work, Fiber.interrupt(fiber));
  });
