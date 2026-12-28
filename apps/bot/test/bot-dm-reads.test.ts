import assert from "node:assert/strict";
import { test } from "node:test";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { guildMembership, isDirectChannel, readDirectPreload } from "../src/bot-dm.ts";
import { runPure } from "./run-effect.ts";

const env = { DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: "200000000000000001" };

const USER = "300000000000000001";

const CHANNEL = "400000000000000001";

const REQUEST = "500000000000000009";

const REFERENCE = "500000000000000001";

const answering = (answer: (path: string) => Response) => withDiscordGlobalLimit(async input => answer(new URL(String(input)).pathname.replace("/api/v10", "")), createDiscordGlobalLimit());

test("a member lookup that Discord answers with 404 is a stranger, and any other failure is unknown", async () => {
  assert.equal(await runPure(guildMembership(env, answering(() => Response.json({ user: { id: USER } })), USER)), "member");
  assert.equal(await runPure(guildMembership(env, answering(() => Response.json({ user: { id: CHANNEL } })), USER)), "unknown");
  assert.equal(await runPure(guildMembership(env, answering(() => new Response(null, { status: 404 })), USER)), "other");
  assert.equal(await runPure(guildMembership(env, answering(() => new Response(null, { status: 500 })), USER)), "unknown");
  assert.equal(await runPure(guildMembership(env, withDiscordGlobalLimit(async () => { throw new TypeError("offline"); }, createDiscordGlobalLimit()), USER)), "unknown");
});

test("a channel is direct only when Discord shows one DM with the member, and a failed read stays unknown", async () => {
  const direct = { id: CHANNEL, type: 1, recipients: [{ id: USER }] };
  const read = (response: Response) => runPure(isDirectChannel(env, answering(() => response.clone()), CHANNEL, USER));

  assert.equal(await read(Response.json(direct)), "direct");
  assert.equal(await read(Response.json({ ...direct, recipients: [{ id: CHANNEL }] })), "other");
  assert.equal(await read(new Response(null, { status: 403 })), "other");
  assert.equal(await read(new Response(null, { status: 404 })), "other");
  assert.equal(await read(new Response(null, { status: 500 })), "unknown");
});

test("a reply target that Discord no longer has is skipped, and any other read failure gives the plain error", async () => {
  const message = { id: REFERENCE, channel_id: CHANNEL, content: "earlier", timestamp: "2026-12-19T10:00:00.000Z", author: { id: USER } };

  const reads = (reference: Response) => answering(path => path.includes("/messages/") ? reference.clone() : Response.json([message]));
  const preload = (reference: Response) => runPure(readDirectPreload(env, reads(reference), CHANNEL, REQUEST, USER, REFERENCE, "Member"));

  const found = await preload(Response.json(message));
  assert.ok("replyTarget" in found);
  assert.equal(found.replyTarget?.content, "earlier");

  const gone = await preload(new Response(null, { status: 404 }));
  assert.ok("replyTarget" in gone);
  assert.equal(gone.replyTarget, null);

  assert.deepEqual(await preload(new Response(null, { status: 500 })), { error: "I could not read this DM's history. Try again later." });
});
