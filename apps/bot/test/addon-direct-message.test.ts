import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { sendDirectMessage } from "../src/discord-rest.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { guardDiscordFetch } from "../src/discord-guard.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { runPure } from "./run-effect.ts";

const USER = "300000000000000001";

const CHANNEL = "400000000000000001";

const answering = (answer: (path: string) => Response) => withDiscordGlobalLimit(async input => answer(new URL(String(input)).pathname.replace("/api/v10", "")), createDiscordGlobalLimit());

const send = (transport: ReturnType<typeof answering>) => runPure(sendDirectMessage("token", transport, USER, "hello"));

test("a direct message is true when sent, false when Discord refuses for good, and unknown on any other failure", async () => {
  assert.equal(await send(answering(path => path === "/users/@me/channels" ? Response.json({ id: CHANNEL }) : Response.json({ id: "500000000000000001" }))), true);
  assert.equal(await send(answering(() => new Response(null, { status: 403 }))), false);
  assert.equal(await send(answering(path => path === "/users/@me/channels" ? Response.json({ id: CHANNEL }) : new Response(null, { status: 403 }))), false);
  assert.equal(await send(answering(() => new Response(null, { status: 500 }))), null);
  assert.equal(await send(answering(() => Response.json({ nope: true }))), null);
  assert.equal(await send(withDiscordGlobalLimit(async () => { throw new TypeError("offline"); }, createDiscordGlobalLimit())), null);
});

test("a direct message does not hide that the run lost its lease", async () => {
  const lost = new LeaseLost("The lease of the run was taken.");
  let sent = 0;

  const guarded = guardDiscordFetch(withDiscordGlobalLimit(async () => {
    sent += 1;

    return Response.json({ id: CHANNEL });
  }, createDiscordGlobalLimit()), () => Effect.fail(new D1Failed({ operation: "test.lease", cause: lost })));

  await assert.rejects(runPure(sendDirectMessage("token", guarded, USER, "hello")), error => error === lost);
  assert.equal(sent, 0);
});
