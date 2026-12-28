import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { test } from "node:test";
import { looseStruct } from "@tiger/core/schema";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { BOT_RUN_BACKSTOP, botRunRequest } from "@tiger/core/pi-bot";
import { runAgent } from "../src/agent-request.ts";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { lookTools } from "../src/look-tools.ts";
import { runReadCache } from "../src/agent-run-reads.ts";
import { AdminHttpError } from "../src/discord-admin-http.ts";
import { NO_INTAKE, readIntake } from "../src/outside-content.ts";
import { attach, CHANNEL, fakePi, loopFixture, MEMBER, NOW, OTHER, REQUEST, type LoopFixture } from "./bot-loop-fixture.ts";
import { run as runEffect, runPrepared, runPure } from "./run-effect.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { boundTools, effectTools } from "./bound-tools.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";

const decodeBotRunRequest = Schema.decodeUnknownSync(botRunRequest, { onExcessProperty: "error" });

const near = (n: number) => String(BigInt(REQUEST) - BigInt(n) * 1_000_000n);

const row = (text = "can you adjust the groups?") => ({ message_id: REQUEST, requester_id: MEMBER, channel_id: CHANNEL, created_at: NOW, request_text: text, reference_id: null });

const listed = looseStruct({ pictures: Schema.Array(looseStruct({ handle: Schema.String, author: Schema.optional(Schema.String), text: Schema.optional(Schema.String), url: Schema.optional(Schema.String) })), note: Schema.optional(Schema.String) });

function setup(f: LoopFixture) {
  f.startRequest();

  const history = [
    { id: near(5), author: OTHER, content: "pairing one", edited: null, attachments: [attach(11)] },
    { id: near(4), author: OTHER, content: "", edited: null, attachments: [attach(12), attach(13)] },
    { id: near(3), author: OTHER, content: "a bot gif", edited: null, bot: true, attachments: [attach(14)] },
    { id: near(2), author: MEMBER, content: "thanks", edited: null },
  ];

  f.state.history = history;
}

async function intakeOf(f: LoopFixture, earlier = true) {
  return runEffect(f.env, readIntake(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), REQUEST, MEMBER, false, { earlier }));
}

const run = async (f: LoopFixture, name: string, args: Readonly<Record<string, string>>, intake: Awaited<ReturnType<typeof intakeOf>>) => {
  const tool = (effectTools(f.env, lookTools(f.env, f.transport, intake, { requestId: REQUEST, actorId: MEMBER }))).find(item => item.definition.function.name === name);
  assert.ok(tool, name);

  return runPure(tool.run(JSON.stringify(args)));
};

test("earlier_images lists the member pictures of this channel, newest first, without bot pictures and without the picture links", async t => {
  const f = loopFixture();
  t.after(f.close);
  setup(f);
  const intake = await intakeOf(f);
  const result = Schema.decodeUnknownSync(listed)(JSON.parse(await run(f, "earlier_images", {}, intake)));

  assert.deepEqual(result.pictures.map(item => item.handle), ["past1", "past2", "past3"]);
  assert.deepEqual(result.pictures.map(item => item.text), [undefined, undefined, "pairing one"], "the words of the message that holds the picture are shown, an image-only message has none");
  assert.match(result.pictures[0]?.url ?? "", new RegExp(`/channels/${f.env.DISCORD_GUILD_ID}/${CHANNEL}/${near(4)}$`, "u"));
  assert.doesNotMatch(JSON.stringify(result), /cdn\.discordapp|pic1[1-4]/u, "the bot never shows the model a media address");
  assert.deepEqual(intake.images.map(item => item.url).sort(), [attach(11).url, attach(12).url, attach(13).url].sort());
});

test("without the earlier option the intake holds no earlier picture and reads no history page", async t => {
  const f = loopFixture();
  t.after(f.close);
  setup(f);

  assert.deepEqual((await intakeOf(f, false)).images, []);
  f.state.paths.length = 0;
  await intakeOf(f, false);
  assert.ok(!f.state.paths.some(path => path.includes("limit=50")), "no history page is read for a plain intake");
});

test("a picture of the request and of its reply target is not listed again as an earlier picture", async t => {
  const f = loopFixture();
  t.after(f.close);
  setup(f);
  f.state.attachments = [attach(11)];
  const own = await intakeOf(f);
  assert.deepEqual(own.images.map(item => item.handle), ["image1", "past1", "past2"]);
  assert.equal(own.images[0]?.url, attach(11).url);

  f.state.attachments = [attach(12)];
  f.database.prepare("UPDATE bot_requests SET reference_id = ? WHERE message_id = ?").run(near(4), REQUEST);
  const intake = await intakeOf(f);

  assert.ok(!intake.images.some(item => item.message?.id === near(4)));
  assert.deepEqual(intake.images.map(item => item.handle), ["image1", "past1"]);
  assert.equal(intake.images[0]?.url, attach(12).url);
});

test("earlier pictures need the caller's own access, are limited by age and count, and take no channel from the model", async t => {
  const f = loopFixture();
  t.after(f.close);
  setup(f);
  f.state.history.push({ id: "800000000000000001", author: OTHER, content: "old", edited: null, attachments: [attach(20)] });
  f.state.history.push(...Array.from({ length: 8 }, (_, index) => ({ id: near(20 + index), author: OTHER, content: `extra ${index}`, edited: null, attachments: [attach(30 + index)] })));

  const intake = await intakeOf(f);

  assert.equal(intake.images.length, 6, "at most six earlier pictures");
  assert.ok(!intake.images.some(item => item.url === attach(20).url), "a picture older than three days is left out");

  await assert.rejects(run(f, "earlier_images", { channel_id: "300000000000000002" }, intake), "the model cannot name a channel");

  f.state.permissions = "0";
  const denied = await intakeOf(f);

  assert.deepEqual(denied.images, []);
  assert.match(Schema.decodeUnknownSync(listed)(JSON.parse(await run(f, "earlier_images", {}, denied))).note ?? "", /No earlier pictures/u);
});

test("look_at_image reads an earlier picture by its handle, and only the pictures of the list", async t => {
  const f = loopFixture();
  t.after(f.close);
  setup(f);
  const intake = await intakeOf(f);

  const first = Schema.decodeUnknownSync(looseStruct({ description: Schema.optional(Schema.String), error: Schema.optional(Schema.String) }))(JSON.parse(await run(f, "look_at_image", { handle: "past1", question: "who is paired?" }, intake)));
  assert.match(first.description ?? "", /tiger/u);

  const unknown = Schema.decodeUnknownSync(looseStruct({ error: Schema.optional(Schema.String) }))(JSON.parse(await run(f, "look_at_image", { handle: "past9" }, intake)));
  assert.match(unknown.error ?? "", /no image with that handle/u);

  const plain = Schema.decodeUnknownSync(looseStruct({ error: Schema.optional(Schema.String) }))(JSON.parse(await run(f, "look_at_image", { handle: "past1" }, NO_INTAKE)));
  assert.match(plain.error ?? "", /no image with that handle/u, "without the earlier read the handle means nothing");
});

function seedLongAnswer(f: LoopFixture, requester: string, channel = CHANNEL) {
  const parts = ["Groups, part one: " + "A".repeat(1_500), "Part two: " + "B".repeat(1_500), "Part three: " + "C".repeat(1_500)];
  const id = near(9);
  const first = near(8);
  const second = near(7);
  const third = near(6);

  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text) VALUES (?, ?, 'Other', ?, 'pair us up from these screenshots', ?, ?, 'filed', 'answer', ?, ?)")
    .run(id, requester, channel, "2026-10-18T11:00:00.000Z", NOW.slice(0, 10), first, parts.join("\n\n"));

  for (const [index, [message, reference]] of ([[first, id], [second, first], [third, first]] as const).entries()) {
    f.database.prepare("INSERT INTO bot_messages (message_id, channel_id, author_id, direction, content, reference_id, created_at) VALUES (?, ?, ?, 'posted', ?, ?, ?)").run(message, channel, f.env.DISCORD_APPLICATION_ID, parts[index] ?? "", reference, `2026-10-18T11:0${index}:30.000Z`);
  }

  return parts;
}

test("a different member's follow-up gets the whole earlier answer, once, even when it went out in several messages", async t => {
  const pi = fakePi([]);
  const f = loopFixture({ pi: pi.service });
  t.after(f.close);
  f.startRequest();
  seedLongAnswer(f, OTHER);
  f.database.prepare("INSERT INTO bot_messages (message_id, channel_id, author_id, direction, content, reference_id, created_at) VALUES (?, ?, ?, 'posted', 'A news post.', NULL, '2026-10-18T11:30:00.000Z')").run(near(1), CHANNEL, f.env.DISCORD_APPLICATION_ID);

  await runEffect(f.env, runAgent(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), row(), { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } }));
  const prompt = Schema.decodeUnknownSync(looseStruct({ yourRecentReplies: looseStruct({ replies: Schema.Array(looseStruct({ to: Schema.optional(Schema.String), text: Schema.String, cut: Schema.optional(Schema.Boolean) })) }) }))(JSON.parse(decodeBotRunRequest(pi.started[0]).prompt));
  const replies = prompt.yourRecentReplies.replies;

  assert.equal(replies.length, 2, "three messages of one answer are one entry, and a post that no request asked for is its own entry");
  assert.equal(replies[0]?.to, `<@${OTHER}>`, "the prompt says whom the answer was for");
  assert.match(replies[0]?.text ?? "", /Groups, part one: A+\n\nPart two: B+\n\nPart three: C+$/u, "all three parts, in order");
  assert.equal(replies[0]?.cut, undefined);
  assert.equal(replies[1]?.to, undefined);
});

test("older replies are cut in the prompt and say so, and earlier_answers reads them whole for the same channel only", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.startRequest();
  const parts = seedLongAnswer(f, OTHER);
  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text) VALUES (?, ?, 'Other', ?, 'private channel', ?, ?, 'filed', 'answer', ?, 'OTHER-CHANNEL-ANSWER')")
    .run(near(30), OTHER, "300000000000000002", "2026-10-18T11:10:00.000Z", NOW.slice(0, 10), near(29));

  const tools = boundTools(f.env, await runEffect(f.env, toolbox(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), row(), { holds: rolesOf("member"), dm: false, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "adjust the groups" })));
  const answers = tools.find(item => item.definition.function.name === "earlier_answers");
  assert.ok(answers);
  assert.equal(await answers.run("{"), await answers.run("{}"), "Malformed history arguments use the default page.");
  const result = Schema.decodeUnknownSync(looseStruct({ answers: Schema.Array(looseStruct({ from: Schema.optional(Schema.String), request: Schema.String, answer: Schema.String })) }))(JSON.parse(await answers.run("{}")));

  assert.equal(result.answers.length, 1, "only the answers of this channel");
  assert.equal(result.answers[0]?.from, "Other");
  assert.equal(result.answers[0]?.answer, parts.join("\n\n"));
  assert.doesNotMatch(JSON.stringify(result), /OTHER-CHANNEL-ANSWER/u);

  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text) VALUES (?, ?, 'Other', ?, 'newer', ?, ?, 'filed', 'answer', ?, 'LATER-ANSWER')")
    .run(near(-1), OTHER, CHANNEL, NOW, NOW.slice(0, 10), near(-2));
  const future = await answers.run(JSON.stringify({ before: near(-3) }));
  assert.doesNotMatch(future, /LATER-ANSWER/u);
  assert.match(future, /Groups, part one/u);

  f.state.permissions = "0";
  assert.match(await answers.run("{}"), /cannot read message history/u, "the caller needs access to the channel");
});

test("a request that was cancelled or never answered is not an earlier answer", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.startRequest();

  for (const [index, state] of (["cancelled", "filed"] as const).entries()) {
    f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text) VALUES (?, ?, 'Other', ?, 'x', ?, ?, ?, 'answer', ?, ?)")
      .run(near(40 + index), OTHER, CHANNEL, "2026-10-18T11:00:00.000Z", NOW.slice(0, 10), state, index === 0 ? near(50) : null, `ANSWER-${state}`);
  }

  const tools = boundTools(f.env, await runEffect(f.env, toolbox(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), row(), { holds: rolesOf("member"), dm: false, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "q" })));
  const answers = tools.find(item => item.definition.function.name === "earlier_answers");
  assert.ok(answers);

  assert.deepEqual(Schema.decodeUnknownSync(looseStruct({ answers: Schema.Array(Schema.Unknown) }))(JSON.parse(await answers.run("{}"))).answers, []);
});

test("a caller who cannot read the channel gets none of its earlier replies in the prompt", async t => {
  const pi = fakePi([]);
  const f = loopFixture({ pi: pi.service });
  t.after(f.close);
  f.startRequest();
  seedLongAnswer(f, OTHER);
  f.state.permissions = "0";

  await runEffect(f.env, runAgent(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), row(), { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } }));

  assert.doesNotMatch(decodeBotRunRequest(pi.started[0]).prompt, /Groups, part one/u);
});

const MEMBER_ID = fixtureId("member.m07");

const SPARE = fixtureId("member.m08");

async function openDm(author: string, stack: Stack, picture: boolean) {
  const channel = stack.sim.openDm(author);

  if (picture) stack.sim.say(channel, author, "my pairing screenshot", { attachments: [{ url: "https://cdn.discordapp.com/attachments/1/2/pair.png", content_type: "image/png", size: 100, filename: "pair.png" }] });
  const id = stack.sim.say(channel, author, "adjust the groups");
  await stack.hook(id, channel, author, "adjust the groups", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), id);
  const claims = { v: 1, requester: author, guild: GUILD_ID, channel, dm: true, run: id } as const;

  const call = async (tool: string, args: Readonly<Record<string, string>>, family = "read", transport = stack.transport) => {
    const token = await signRunToken(RUN_TOKEN_SECRET, { ...claims, exp: Math.floor(Date.now() / 1_000) + RUN_TOKEN_SECONDS });
    const response = await runPrepared(stack.env, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: crypto.randomUUID(), arguments: JSON.stringify(args) }) }), stack.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), new Date().toISOString()));
    const body: { text?: string } = await response.json();

    return { status: response.status, text: body.text ?? "" };
  };

  return { id, call };
}

test("the tool API serves earlier pictures of a DM to its own caller only, and reads each once", async t => {
  const stack = quietStack();
  t.after(() => stack.close());
  const mine = await openDm(MEMBER_ID, stack, true);
  const other = await openDm(SPARE, stack, false);

  const unavailable: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.includes("limit=50")) return new Response("Unavailable", { status: 503 });

    return stack.transport(input, init);
  };

  const failed = await mine.call("look_at_image", { handle: "past1" }, "read", unavailable);
  assert.match(failed.text, /could not read the message history/u);

  const list = await mine.call("earlier_images", {});
  assert.equal(list.status, 200);
  const pictures = Schema.decodeUnknownSync(listed)(JSON.parse(list.text)).pictures;
  assert.deepEqual(pictures.map(item => item.handle), ["past1"]);
  assert.equal(pictures[0]?.text, "my pairing screenshot");
  assert.match(pictures[0]?.url ?? "", /channels\/@me\//u);
  assert.doesNotMatch(list.text, /cdn\.discordapp/u);

  assert.deepEqual(Schema.decodeUnknownSync(listed)(JSON.parse((await other.call("earlier_images", {})).text)).pictures, [], "another person's DM shows none of it");
  assert.match((await other.call("look_at_image", { handle: "past1" })).text, /no image with that handle/u);

  assert.doesNotMatch((await mine.call("look_at_image", { handle: "past1" })).text, /no image with that handle/u);
  assert.ok(Number(stack.database.prepare("SELECT COUNT(*) AS n FROM agent_run_words WHERE request_id = ? AND call_id LIKE 'channel:%'").get(mine.id)?.["n"]) >= 1, "the words of the list are channel words");
});

test("voice chat accepts the caller's own attachment without reading replies or history", async t => {
  const f = loopFixture();
  t.after(f.close);
  setup(f);
  f.state.attachments = [attach(1)];
  f.database.prepare("UPDATE bot_requests SET reference_id = ? WHERE message_id = ?").run(near(10), REQUEST);

  const voice: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/channels/${CHANNEL}`)) {
      return Response.json({ id: CHANNEL, guild_id: f.env.DISCORD_GUILD_ID, type: 2, permission_overwrites: [] });
    }

    return f.transport(input, init);
  };

  const intake = await runEffect(f.env, readIntake(f.env, withDiscordGlobalLimit(voice, createDiscordGlobalLimit()), REQUEST, MEMBER, false, { earlier: true }));
  assert.equal(intake.images.length, 1);
  assert.deepEqual(f.state.paths.filter(path => path.includes("/messages")), [`GET /channels/${CHANNEL}/messages/${REQUEST}`]);

  f.state.permissions = "0";
  f.state.paths.length = 0;
  assert.deepEqual(await runEffect(f.env, readIntake(f.env, withDiscordGlobalLimit(voice, createDiscordGlobalLimit()), REQUEST, MEMBER)), NO_INTAKE);
  assert.deepEqual(f.state.paths.filter(path => path.includes("/messages")), []);
});

test("readIntake blocks message reads after lost access, checks live cache, and deduplicates permission checks", async t => {
  const f = loopFixture();
  t.after(f.close);
  setup(f);
  f.state.attachments = [attach(1)];
  f.state.reference = { content: "reply", author: OTHER, attachments: [attach(2)] };
  f.database.prepare("UPDATE bot_requests SET reference_id = ? WHERE message_id = ?").run("800000000000000005", REQUEST);
  f.state.permissions = "0";

  for (const earlier of [false, true]) {
    f.state.paths.length = 0;
    assert.deepEqual(await runEffect(f.env, readIntake(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), REQUEST, MEMBER, false, { earlier })), NO_INTAKE, `earlier=${earlier}`);
    assert.deepEqual(f.state.paths.filter(path => path.includes("/messages")), [], `lost guild access earlier=${earlier} performs no message read`);
  }

  const cachedFixture = loopFixture();
  t.after(cachedFixture.close);
  setup(cachedFixture);
  cachedFixture.state.attachments = [attach(1)];
  const cached = runReadCache(REQUEST, cachedFixture.env.DISCORD_GUILD_ID, withDiscordGlobalLimit(cachedFixture.transport, createDiscordGlobalLimit()), { maxAgeMs: 30_000, now: () => Date.parse(NOW) });
  await cached(`https://discord.com/api/v10/guilds/${cachedFixture.env.DISCORD_GUILD_ID}/roles`);
  cachedFixture.state.permissions = "0";
  cachedFixture.state.paths.length = 0;

  assert.deepEqual(await runEffect(cachedFixture.env, readIntake(cachedFixture.env, cached, REQUEST, MEMBER)), NO_INTAKE);
  assert.deepEqual(cachedFixture.state.paths.filter(path => path.includes("/messages")), [], "revoked cached access performs no message read");

  const threadFixture = loopFixture();
  t.after(threadFixture.close);
  setup(threadFixture);
  const reference = near(10);
  const parent = "300000000000000002";
  threadFixture.database.prepare("UPDATE bot_requests SET reference_id = ? WHERE message_id = ?").run(reference, REQUEST);
  const guild = threadFixture.env.DISCORD_GUILD_ID;

  const threadTransport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace("/api/v10", "");

    if (path === `/channels/${CHANNEL}`) {
      threadFixture.state.paths.push(`GET ${path}`);

      return Response.json({ id: CHANNEL, guild_id: guild, type: 11, parent_id: parent, permission_overwrites: [] });
    }

    if (path === `/guilds/${guild}/channels`) {
      threadFixture.state.paths.push(`GET ${path}`);

      return Response.json([{ id: parent, guild_id: guild, type: 15, name: "forum", permission_overwrites: [] }]);
    }

    if (path === `/channels/${CHANNEL}/messages/${CHANNEL}`) {
      threadFixture.state.paths.push(`GET ${path}`);

      return Response.json({ id: CHANNEL, channel_id: CHANNEL, guild_id: guild, type: 0, author: { id: OTHER, username: "Starter" }, content: "", attachments: [attach(9)], embeds: [], timestamp: NOW, edited_timestamp: null });
    }

    if (path === `/channels/${CHANNEL}/messages/${reference}`) {
      threadFixture.state.paths.push(`GET ${path}`);

      return Response.json({ id: reference, channel_id: CHANNEL, guild_id: guild, type: 0, author: { id: OTHER, username: "Other" }, content: "ref", attachments: [attach(8)], embeds: [], timestamp: NOW, edited_timestamp: null });
    }

    return threadFixture.transport(input, init);
  };

  const intake = await runEffect(threadFixture.env, readIntake(threadFixture.env, withDiscordGlobalLimit(threadTransport, createDiscordGlobalLimit()), REQUEST, MEMBER, false, { earlier: true }));
  assert.equal(intake.images.length, 5, "reply, starter, and three earlier images are all returned");
  assert.equal(threadFixture.state.paths.filter(path => path === `GET /channels/${CHANNEL}`).length, 1, "channel metadata is read once");
  assert.equal(threadFixture.state.paths.filter(path => path === `GET /guilds/${guild}/roles`).length, 1, "guild roles are read once");
  assert.equal(threadFixture.state.paths.filter(path => path === `GET /guilds/${guild}/members/${MEMBER}`).length, 1, "caller membership is read once");

  const firstMessage = threadFixture.state.paths.findIndex(path => path.includes("/messages"));
  const channelRead = threadFixture.state.paths.indexOf(`GET /channels/${CHANNEL}`);
  assert.ok(channelRead >= 0 && firstMessage > channelRead, "message reads run after the channel access check");
});

test("readIntake separates unknown guild and DM failures from denials and allows own DMs only", async t => {
  const guildOutage = loopFixture();
  t.after(guildOutage.close);
  setup(guildOutage);
  guildOutage.state.attachments = [attach(1)];
  const outagePaths: string[] = [];

  const guildDown: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    outagePaths.push(url.pathname + url.search);

    if (url.pathname.endsWith("/roles")) return new Response("Unavailable", { status: 503 });

    return guildOutage.transport(input, init);
  };

  assert.deepEqual(await runEffect(guildOutage.env, readIntake(guildOutage.env, withDiscordGlobalLimit(guildDown, createDiscordGlobalLimit()), REQUEST, MEMBER, false, { earlier: false })), NO_INTAKE);
  await assert.rejects(() => runEffect(guildOutage.env, readIntake(guildOutage.env, withDiscordGlobalLimit(guildDown, createDiscordGlobalLimit()), REQUEST, MEMBER, false, { earlier: true })), error => error instanceof AdminHttpError && error.status === 503);
  assert.deepEqual(outagePaths.filter(path => path.includes("/messages")), [], "guild outage performs no message read");

  const leftGuild = loopFixture();
  t.after(leftGuild.close);
  setup(leftGuild);
  const leftPaths: string[] = [];

  const missingMember: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    leftPaths.push(url.pathname);

    if (url.pathname.endsWith(`/members/${MEMBER}`)) return new Response(null, { status: 404 });

    return leftGuild.transport(input, init);
  };

  assert.deepEqual(await runEffect(leftGuild.env, readIntake(leftGuild.env, withDiscordGlobalLimit(missingMember, createDiscordGlobalLimit()), REQUEST, MEMBER, false, { earlier: false })), NO_INTAKE);
  await assert.rejects(() => runEffect(leftGuild.env, readIntake(leftGuild.env, withDiscordGlobalLimit(missingMember, createDiscordGlobalLimit()), REQUEST, MEMBER, false, { earlier: true })), error => error instanceof AdminHttpError && error.status === 404);
  assert.deepEqual(leftPaths.filter(path => path.includes("/messages")), [], "missing guild member performs no message read");

  const leftThread = loopFixture();
  t.after(leftThread.close);
  setup(leftThread);
  const leftThreadPaths: string[] = [];
  const leftParent = "300000000000000002";

  const removedFromThread: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace("/api/v10", "");
    leftThreadPaths.push(path);

    if (path === `/channels/${CHANNEL}`) return Response.json({ id: CHANNEL, guild_id: leftThread.env.DISCORD_GUILD_ID, type: 12, parent_id: leftParent, permission_overwrites: [] });

    if (path === `/guilds/${leftThread.env.DISCORD_GUILD_ID}/channels`) return Response.json([{ id: leftParent, guild_id: leftThread.env.DISCORD_GUILD_ID, type: 0, name: "parent", permission_overwrites: [] }]);

    if (path === `/channels/${CHANNEL}/thread-members/${MEMBER}`) return new Response(null, { status: 404 });

    return leftThread.transport(input, init);
  };

  assert.deepEqual(await runEffect(leftThread.env, readIntake(leftThread.env, withDiscordGlobalLimit(removedFromThread, createDiscordGlobalLimit()), REQUEST, MEMBER, false, { earlier: false })), NO_INTAKE);
  await assert.rejects(() => runEffect(leftThread.env, readIntake(leftThread.env, withDiscordGlobalLimit(removedFromThread, createDiscordGlobalLimit()), REQUEST, MEMBER, false, { earlier: true })), error => error instanceof AdminHttpError && error.status === 404);
  assert.deepEqual(leftThreadPaths.filter(path => path.includes("/messages")), [], "removed private thread member performs no message read");

  const dmFixture = (dmOwner: string | null, recipient: string | null, channelStatus = 200) => {
    const f = loopFixture();
    t.after(f.close);
    setup(f);
    f.state.permissions = "0";
    f.state.attachments = [attach(1)];

    if (dmOwner !== null) f.database.prepare("INSERT INTO dm_channels(channel_id, user_id, created_at) VALUES (?, ?, ?)").run(CHANNEL, dmOwner, NOW);

    const transport: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const path = url.pathname.replace("/api/v10", "");

      if (path === `/channels/${CHANNEL}`) {
        f.state.paths.push(`GET ${path}`);

        if (channelStatus !== 200) return new Response(null, { status: channelStatus });

        return Response.json({ id: CHANNEL, type: 1, recipients: recipient === null ? [] : [{ id: recipient, username: "dm" }] });
      }

      return f.transport(input, init);
    };

    return { f, transport };
  };

  const own = dmFixture(MEMBER, MEMBER);
  const ownIntake = await runEffect(own.f.env, readIntake(own.f.env, withDiscordGlobalLimit(own.transport, createDiscordGlobalLimit()), REQUEST, MEMBER, true, { earlier: true }));
  assert.deepEqual(ownIntake.images.map(image => image.handle), ["image1", "past1", "past2", "past3"]);
  assert.equal(own.f.state.paths.filter(path => path === `GET /channels/${CHANNEL}`).length, 1, "own DM metadata is read once");
  assert.ok(!own.f.state.paths.some(path => path.includes("/guilds/")), "own DM skips guild permission reads");

  const ownWithoutFlag = dmFixture(MEMBER, MEMBER);
  assert.equal((await runEffect(ownWithoutFlag.f.env, readIntake(ownWithoutFlag.f.env, withDiscordGlobalLimit(ownWithoutFlag.transport, createDiscordGlobalLimit()), REQUEST, MEMBER, false))).images.length, 1, "own DM works when direct flag is omitted");

  const dmDown = dmFixture(MEMBER, MEMBER, 503);
  assert.deepEqual(await runEffect(dmDown.f.env, readIntake(dmDown.f.env, withDiscordGlobalLimit(dmDown.transport, createDiscordGlobalLimit()), REQUEST, MEMBER, true, { earlier: false })), NO_INTAKE);
  await assert.rejects(() => runEffect(dmDown.f.env, readIntake(dmDown.f.env, withDiscordGlobalLimit(dmDown.transport, createDiscordGlobalLimit()), REQUEST, MEMBER, true, { earlier: true })), error => error instanceof AdminHttpError && error.status === 503);
  assert.deepEqual(dmDown.f.state.paths.filter(path => path.includes("/messages")), [], "DM outage performs no message read");

  const otherOwner = dmFixture(OTHER, MEMBER);
  assert.deepEqual(await runEffect(otherOwner.f.env, readIntake(otherOwner.f.env, withDiscordGlobalLimit(otherOwner.transport, createDiscordGlobalLimit()), REQUEST, MEMBER, true, { earlier: true })), NO_INTAKE);
  assert.deepEqual(otherOwner.f.state.paths, [], "other user DM row calls no Discord endpoint");

  const otherRecipient = dmFixture(MEMBER, OTHER);
  assert.deepEqual(await runEffect(otherRecipient.f.env, readIntake(otherRecipient.f.env, withDiscordGlobalLimit(otherRecipient.transport, createDiscordGlobalLimit()), REQUEST, MEMBER, true, { earlier: true })), NO_INTAKE);
  assert.deepEqual(otherRecipient.f.state.paths.filter(path => path.includes("/messages")), [], "other user DM recipient performs no message read");

  const unregistered = dmFixture(null, MEMBER);
  assert.deepEqual(await runEffect(unregistered.f.env, readIntake(unregistered.f.env, withDiscordGlobalLimit(unregistered.transport, createDiscordGlobalLimit()), REQUEST, MEMBER, true, { earlier: false })), NO_INTAKE);
  await assert.rejects(() => runEffect(unregistered.f.env, readIntake(unregistered.f.env, withDiscordGlobalLimit(unregistered.transport, createDiscordGlobalLimit()), REQUEST, MEMBER, true, { earlier: true })));
  assert.deepEqual(unregistered.f.state.paths.filter(path => path.includes("/messages")), [], "unregistered DM performs no message read");

  const dmStack = quietStack();
  t.after(() => dmStack.close());
  const mineDm = await openDm(MEMBER_ID, dmStack, true);
  const dmChannel = dmStack.sim.openDm(MEMBER_ID);

  const dmChannelDown: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith(`/channels/${dmChannel}`)) return new Response("Unavailable", { status: 503 });

    return dmStack.transport(input, init);
  };

  const dmToolFailure = await mineDm.call("earlier_images", {}, "read", dmChannelDown);
  assert.match(dmToolFailure.text, /could not read the message history/u, "DM metadata outage stays distinct from an empty image list");
});
