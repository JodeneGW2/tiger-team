import type { DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import * as Effect from "effect/Effect";
import type { LootBoardEnv, LootBoardStores } from "./loot-board.ts";
import { deferWork, type WaitUntilContext } from "./stores/d1.ts";

const WRITE_DELAY_MS = 500;

export function deferLootBoardRefresh(
  env: Omit<LootBoardEnv, "DB">,
  transport: DiscordFetch,
  context?: WaitUntilContext,
): Effect.Effect<void, never, LootBoardStores> {
  if (!env.DISCORD_LOOT_STANDINGS_CHANNEL_ID) return Effect.void;

  const refresh = Effect.gen(function* () {
    yield* Effect.sleep(WRITE_DELAY_MS);
    const { runLootBoard } = yield* Effect.tryPromise({ try: () => import("./loot-board.ts"), catch: toError });

    yield* runLootBoard(env, new Date().toISOString(), transport, "write");
  }).pipe(Effect.catchCause(() => Effect.sync(() => console.error(JSON.stringify({ event: "loot_standings_board", outcome: "write_refresh_failed" })))));

  return context === undefined ? refresh : deferWork(context, refresh);
}
