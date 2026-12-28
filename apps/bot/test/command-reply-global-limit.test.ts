import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { createDiscordGlobalLimit, discordFetchWithRetry, withDiscordGlobalLimit } from "@tiger/core/discord";
import { deferCommandReply, type CommandContext } from "../src/command-context.ts";
import { runPure } from "./run-effect.ts";

const PAUSE_MS = 400;

test("a deferred command reply waits for a global rate limit that another call set", async () => {
  let limitedAt = 0;
  let patchedAt = 0;

  const transport: typeof fetch = async input => {
    const url = String(input);

    if (url.endsWith("/channels/1") && limitedAt === 0) {
      limitedAt = Date.now();

      return Response.json({ retry_after: PAUSE_MS / 1_000, global: true }, { status: 429 });
    }

    if (url.endsWith("/messages/@original")) patchedAt = Date.now();

    return Response.json({});
  };

  const shared = withDiscordGlobalLimit(transport, createDiscordGlobalLimit());
  const other = runPure(discordFetchWithRetry(shared, "https://discord.com/api/v10/channels/1", { method: "GET" }).pipe(Effect.ignore));

  while ((await runPure(Ref.get(shared.globalLimitUntil))) === 0) await new Promise(resolve => setTimeout(resolve, 2));

  const tasks: Promise<void>[] = [];

  // SAFETY: the deferred reply reads only DISCORD_APPLICATION_ID from the environment.
  const ctx = { env: { DISCORD_APPLICATION_ID: "100000000000000001" } as CommandContext["env"], now: "2026-01-01T00:00:00.000Z", context: { waitUntil(task: Promise<void>) { tasks.push(task); } }, transport: shared } satisfies CommandContext;

  deferCommandReply({ token: "synthetic" }, ctx, async () => Response.json({ type: 4, data: { content: "Done" } }));
  await Promise.all([other, ...tasks]);

  assert.ok(patchedAt > 0, "the reply is sent");
  assert.ok(patchedAt - limitedAt >= PAUSE_MS - 50, `the reply waited for the global pause (${patchedAt - limitedAt} ms)`);
});
