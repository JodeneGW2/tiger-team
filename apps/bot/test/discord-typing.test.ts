import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as Effect from "effect/Effect";
import { aroundDiscordFetch, createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runPure } from "./run-effect.ts";
import { withDiscordTyping } from "../src/discord-typing.ts";

test("typing continues during work and stops when the answer is ready", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const paths: string[] = [];
  let complete: ((value: string) => void) | undefined;
  const work = new Promise<string>(resolve => { complete = resolve; });

  const transport: typeof fetch = async (input, init) => {
    paths.push(String(input));
    assert.equal(init?.method, "POST");

    return new Response(null, { status: 204 });
  };

  const result = runPure(withDiscordTyping({ DISCORD_BOT_TOKEN: "synthetic-token" }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "300000000000000001", Effect.promise(() => work)));
  await nextTurn();
  assert.equal(paths.length, 1);
  t.mock.timers.tick(8_000);
  await nextTurn();
  assert.equal(paths.length, 2);
  assert.ok(complete);
  complete("An answer.");
  assert.equal(await result, "An answer.");
  t.mock.timers.tick(16_000);
  await nextTurn();
  assert.equal(paths.length, 2);
  assert.ok(paths.every(path => path === "https://discord.com/api/v10/channels/300000000000000001/typing"));
});

test("a typing failure does not hide the answer or the original work failure", async () => {
  const transport: typeof fetch = async () => { throw new Error("Typing unavailable."); };

  assert.equal(await runPure(withDiscordTyping({ DISCORD_BOT_TOKEN: "synthetic-token" }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "300000000000000001", Effect.succeed("An answer."))), "An answer.");
  await assert.rejects(runPure(withDiscordTyping({ DISCORD_BOT_TOKEN: "synthetic-token" }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "300000000000000001", Effect.fail(new Error("The work failed.")))), /The work failed/u);
});

test("a lost lease stops every typing send and the answer still returns", async () => {
  let sends = 0;

  const transport: typeof fetch = async () => {
    sends += 1;

    return new Response(null, { status: 204 });
  };

  const guarded = aroundDiscordFetch(withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => Effect.fail(new Error("The lease is lost.")));

  assert.equal(await runPure(withDiscordTyping({ DISCORD_BOT_TOKEN: "synthetic-token" }, guarded, "300000000000000001", Effect.promise(() => nextTurn().then(() => "An answer.")))), "An answer.");
  assert.equal(sends, 0);
});
