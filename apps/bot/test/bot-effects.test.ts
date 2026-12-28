import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { GIF_MEMBER_DAILY_LIMIT, cancelEffect, cancelGifSearch, claimGif, deliverEffects, hasUnsentEffects, queueReaction, reserveGif, type EffectTarget } from "../src/bot-effects.ts";
import { pruneBotHistory } from "../src/bot-history.ts";
import { runPersistentRequest } from "../src/bot-requests.ts";
import { DEFAULT_RUN_BUDGET } from "../src/bot-run-state.ts";
import { IMAGE_LIMIT_BYTES } from "../src/image-check.ts";
import { chooseProvider, lookupGif, titleMatches, memeTheme, type GifProvider } from "../src/gif.ts";
import { reactTools } from "../src/react-tools.ts";
import { CHANNEL, MEMBER, NOW, OTHER, REQUEST, loopFixture, type LoopFixture } from "./bot-loop-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runPure } from "./run-effect.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { effectTools } from "./bound-tools.ts";

const SECOND = "900000000000000002";

const decodeGifBody = Schema.decodeUnknownSync(Schema.Struct({
  content: Schema.String,
  allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }),
  message_reference: Schema.Struct({ message_id: Schema.String, fail_if_not_exists: Schema.Boolean }),
  nonce: Schema.String,
  enforce_nonce: Schema.Boolean,
}));

const target = (requestId: string, callId: string, extra: Partial<EffectTarget> = {}): EffectTarget => ({ requestId, callId, channelId: CHANNEL, memberId: MEMBER, messageId: requestId, ...extra });

function requestTool(f: LoopFixture, slot: 0 | 1, requestId: string = REQUEST, channelId: string = CHANNEL, memberId: string = MEMBER) {
  f.startRequest(requestId);
  const tool = effectTools(f.env, reactTools(f.env, { requestId, channelId, memberId, messageId: requestId, now: NOW, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), ledger: new PrivacyLedger() }))[slot];
  assert.ok(tool);

  return tool;
}

async function finish(f: LoopFixture, transport: typeof fetch = f.transport) {
  f.startRequest();
  f.database.prepare("UPDATE bot_requests SET state = 'gated', reason = 'answer', conversation_text = 'Nice one.', reply_id = '800000000000000100' WHERE message_id = ?").run(REQUEST);

  return run(f.env, runPersistentRequest(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), REQUEST, { start: Date.now(), budget: DEFAULT_RUN_BUDGET, around: work => work }));
}

function queueBoth(f: LoopFixture) {
  f.startRequest();
  f.database.prepare("INSERT INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, payload, status, provider, link, quota_day, reserved_at) VALUES (?, ?, 'g', 'gif', ?, ?, ?, ?, 'pending', 'giphy', ?, ?, ?)")
    .run(`${REQUEST}:g`, REQUEST, CHANNEL, MEMBER, REQUEST, JSON.stringify({ content: "https://giphy.com/gifs/x\nPowered by GIPHY" }), "https://giphy.com/gifs/x", NOW.slice(0, 10), NOW);

  return run(f.d1, queueReaction(target(REQUEST, "r"), "🎉", NOW));
}

const effects = (f: LoopFixture, kind: string) => f.database.prepare("SELECT status FROM bot_effects WHERE kind = ? ORDER BY reserved_at, effect_key").all(kind).map(row => row["status"]);

test("the channel interval and the member's daily count hold under concurrent requests", async t => {
  const f = loopFixture();
  t.after(f.close);

  const same = await Promise.all(Array.from({ length: 6 }, (_, index) => run(f.d1, reserveGif(target(`91000000000000000${index}`, "g"), { phrase: "slow clap", wow: false }, NOW))));

  assert.equal(same.filter(result => result === "reserved").length, 1, "one GIF in a channel for each interval");

  const channels = await Promise.all(Array.from({ length: 14 }, (_, index) => run(f.d1, reserveGif(target(`92000000000000000${index}`, "g", { channelId: `31000000000000000${index}` }), { phrase: "slow clap", wow: false }, NOW))));

  assert.equal(channels.filter(result => result === "reserved").length, GIF_MEMBER_DAILY_LIMIT - 1, "the member has nine slots left after the first");
  assert.equal(channels.filter(result => result === "cooldown").length, 14 - (GIF_MEMBER_DAILY_LIMIT - 1));

  assert.equal(await run(f.d1, reserveGif(target("930000000000000000", "g", { memberId: OTHER, channelId: "320000000000000000" }), { phrase: "slow clap", wow: false }, NOW)), "reserved");
  assert.equal(await run(f.d1, reserveGif(target("930000000000000001", "g", { channelId: "320000000000000001" }), { phrase: "slow clap", wow: false }, "2026-10-19T00:00:01.000Z")), "reserved");

  const keys = f.database.prepare("SELECT effect_key FROM bot_effects WHERE member_id = ? AND quota_day = '2026-10-18' LIMIT 1").get(MEMBER);
  await run(f.d1, cancelEffect(String(keys?.["effect_key"])));
  assert.equal(await run(f.d1, reserveGif(target("940000000000000000", "g", { channelId: "330000000000000000" }), { phrase: "slow clap", wow: false }, NOW)), "reserved");
});

test("a reaction has no cap but one for each message, and a repeat of a call is idempotent", async t => {
  const f = loopFixture();
  t.after(f.close);

  assert.equal(await run(f.d1, queueReaction(target(REQUEST, "a"), "🎉", NOW)), "queued");
  assert.equal(await run(f.d1, queueReaction(target(REQUEST, "a"), "🎉", NOW)), "queued", "the same call again");
  assert.equal(await run(f.d1, queueReaction(target(REQUEST, "b"), "🔥", NOW)), "cooldown", "one for each message");

  for (let index = 0; index < 15; index += 1) assert.equal(await run(f.d1, queueReaction(target(`95000000000000000${index}`, "a"), "👀", NOW)), "queued");

  assert.equal(await run(f.d1, reserveGif(target("960000000000000000", "g"), { phrase: "slow clap", wow: false }, NOW)), "reserved");
});

test("a GIF cannot start inside the interval of another GIF in the channel, such as the daily meme", async t => {
  const f = loopFixture();
  t.after(f.close);
  const earlier = new Date(Date.parse(NOW) - 300_000).toISOString();
  const recent = new Date(Date.parse(NOW) - 60_000).toISOString();

  f.database.prepare("INSERT INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, payload, status, provider, link, reserved_at, send_started_at) VALUES ('meme:1', 'meme:d', '1', 'gif', ?, 'meme', '{}', 'sent', 'giphy', 'https://giphy.com/gifs/m', ?, ?)").run(CHANNEL, recent, recent);
  f.database.prepare("INSERT INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, payload, status, provider, link, quota_day, reserved_at) VALUES ('r:g', ?, 'g', 'gif', ?, ?, ?, ?, 'pending', 'giphy', 'https://giphy.com/gifs/x', '2026-10-18', ?)")
    .run(REQUEST, CHANNEL, MEMBER, REQUEST, JSON.stringify({ content: "https://giphy.com/gifs/x\nPowered by GIPHY" }), earlier);

  await run(f.env, deliverEffects(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), REQUEST, { clock: () => NOW }));

  assert.equal(f.state.posts.length, 0, "no post inside the interval");
  assert.deepEqual(effects(f, "gif"), ["cancelled", "sent"]);
});

test("the react tool refuses an emoji from the bot's last reactions, but a retry of the same call is still queued", async t => {
  const f = loopFixture();
  t.after(f.close);
  const tool = requestTool(f, 0);

  for (const [index, emoji] of ["😂", "🔥", "💀"].entries()) await run(f.d1, queueReaction(target(`95000000000000000${index}`, "a"), emoji, `2026-10-20T10:0${index}:00.000Z`));

  const repeat = JSON.parse(await runPure(tool.run('{"emoji":"😂"}', { id: "one" })));
  assert.equal(repeat.status, "repeat");
  assert.match(repeat.hint, /😂/u);
  assert.equal(f.count(`SELECT COUNT(*) AS n FROM bot_effects WHERE request_id = '${REQUEST}'`), 0, "a repeat queues nothing");

  assert.match(await runPure(tool.run('{"emoji":"🎉"}', { id: "two" })), /queued/u);
  assert.match(await runPure(tool.run('{"emoji":"🎉"}', { id: "two" })), /queued/u, "a retry of the same call is not a repeat");
});

test("an emoji from more than 7 days ago is not a repeat", async t => {
  const f = loopFixture();
  t.after(f.close);
  const tool = requestTool(f, 0);

  await run(f.d1, queueReaction(target("950000000000000010", "a"), "😂", new Date(Date.parse(NOW) - 10 * 86_400_000).toISOString()));
  assert.match(await runPure(tool.run('{"emoji":"😂"}', { id: "old" })), /queued/u, "ten days ago is outside the window");
});

test("a GIF title can match a phrase of short words", () => {
  assert.ok(titleMatches("oh no gif", "oh no"));
  assert.ok(titleMatches("yes sir!", "yes sir"));
  assert.equal(titleMatches("no thanks", "oh no"), false);
});

test("GIF selection cancels an oversized still without a length header", async t => {
  const f = loopFixture();
  t.after(f.close);
  let cancelled = false;

  const transport: typeof fetch = async url => {
    if (String(url).endsWith(".jpg")) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(IMAGE_LIMIT_BYTES + 1)); },
      pull(controller) { controller.error(new Error("Read past the image limit")); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }));

    return Response.json({ data: { data: [{ file: { md: { gif: { url: "https://static.klipy.com/one.gif" }, jpg: { url: "https://static.klipy.com/one.jpg" } } } }] } });
  };

  assert.equal(await run(f.env, lookupGif(f.env, transport, { providerSeed: "test", callKey: REQUEST, query: "slow clap", now: NOW })), null);
  assert.equal(cancelled, true);
});

test("the post_gif tool takes one GIF for each request, even from a second call with a new id", async t => {
  const f = loopFixture();
  t.after(f.close);
  const tool = requestTool(f, 1);

  assert.match(await runPure(tool.run('{"phrase":"slow clap"}', { id: "one" })), /queued/u);
  assert.match(await runPure(tool.run('{"phrase":"slow clap"}', { id: "one" })), /queued/u);
  assert.match(await runPure(tool.run('{"phrase":"mind blown"}', { id: "two" })), /queued/u);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM bot_effects WHERE kind = 'gif'"), 1);
  assert.equal(f.providers.requests.filter(url => url.startsWith("https://api.")).length, 1, "one search");
});

test("history cleanup removes effects and loop state after 90 days and keeps the 60-day GIF list", async t => {
  const f = loopFixture();
  t.after(f.close);
  const ago = (days: number) => new Date(Date.parse(NOW) - days * 86_400_000).toISOString();
  const insert = f.database.prepare("INSERT INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, payload, reserved_at) VALUES (?, ?, 'g', 'gif', ?, ?, '{}', ?)");

  insert.run("old", "old", CHANNEL, MEMBER, ago(100));
  insert.run("recent", "recent", CHANNEL, MEMBER, ago(70));
  f.database.prepare("INSERT INTO bot_loop_requests (request_id, pipeline, created_at) VALUES ('old', 'unified', ?), ('new', 'unified', ?)").run(ago(100), ago(1));

  await run(f.d1, pruneBotHistory(NOW));

  assert.deepEqual(f.database.prepare("SELECT effect_key FROM bot_effects").all().map(row => row["effect_key"]), ["recent"]);
  assert.deepEqual(f.database.prepare("SELECT request_id FROM bot_loop_requests").all().map(row => row["request_id"]), ["new"]);
});

test("the GIF send time is the clock at the send, so the channel interval counts from it", async t => {
  const f = loopFixture();
  t.after(f.close);
  const later = new Date(Date.parse(NOW) + 10 * 60_000).toISOString();
  const soon = new Date(Date.parse(later) + 1_000).toISOString();
  const insert = f.database.prepare("INSERT INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, payload, status, provider, link, quota_day, reserved_at) VALUES (?, ?, 'g', 'gif', ?, ?, ?, ?, 'pending', 'giphy', ?, '2026-10-18', ?)");

  insert.run("a:g", REQUEST, CHANNEL, MEMBER, REQUEST, JSON.stringify({ content: "https://giphy.com/gifs/a\nPowered by GIPHY" }), "https://giphy.com/gifs/a", NOW);
  await run(f.env, deliverEffects(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), REQUEST, { clock: () => later }));

  assert.equal(f.database.prepare("SELECT send_started_at FROM bot_effects WHERE effect_key = 'a:g'").get()?.["send_started_at"], later);
  assert.equal(f.database.prepare("SELECT sent_at FROM bot_effects WHERE effect_key = 'a:g'").get()?.["sent_at"], later);

  insert.run("b:g", SECOND, CHANNEL, OTHER, SECOND, JSON.stringify({ content: "https://giphy.com/gifs/b\nPowered by GIPHY" }), "https://giphy.com/gifs/b", soon);
  await run(f.env, deliverEffects(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), SECOND, { clock: () => soon }));

  assert.equal(f.state.posts.length, 1, "one GIF only");
  assert.deepEqual(effects(f, "gif").sort(), ["cancelled", "sent"]);
});

test("two requests at the same time cannot claim the same GIF", async t => {
  const f = loopFixture();
  t.after(f.close);
  const ids: string[] = [];
  const provider: GifProvider = await chooseProvider("910000000000000000");

  for (let n = 0; ids.length < 2; n += 1) {
    const id = `91000000000000${String(1000 + n)}`;

    if (await chooseProvider(id) === provider) ids.push(id);
  }

  const tools = ids.map((id, index) => requestTool(f, 1, id, `31000000000000000${index}`, index === 0 ? MEMBER : OTHER));

  const results = await Promise.all(tools.map((tool, index) => runPure(tool.run('{"phrase":"slow clap"}', { id: `call${index}` }))));

  assert.ok(results.every(result => /queued/u.test(result)), results.join(" "));
  const links = f.database.prepare("SELECT link FROM bot_effects WHERE kind = 'gif' ORDER BY request_id").all().map(row => row["link"]);

  assert.equal(links.length, 2);
  assert.equal(new Set(links).size, 2, `two different GIFs, got ${links.join(" ")}`);
});

test("a delivery deadline with too little time left starts no effect and cancels the rest", async t => {
  const f = loopFixture();
  t.after(f.close);

  assert.equal(await run(f.d1, queueReaction(target(REQUEST, "a"), "🎉", NOW)), "queued");
  await run(f.env, deliverEffects(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), REQUEST, { clock: () => NOW, deadline: Date.now() + 1_000 }));

  assert.deepEqual(f.state.reactions, [], "no reaction after the deadline");
  assert.deepEqual(effects(f, "react"), ["cancelled"]);
});

test("the reaction and the GIF go out after the text; the GIF never pings and replies to the member's message", async t => {
  const f = loopFixture();
  t.after(f.close);
  assert.equal(await queueBoth(f), "queued");

  assert.equal(await finish(f), "done");

  assert.deepEqual(f.state.events, ["react", "gif"], "the text is already posted: the run posts it no more");
  assert.deepEqual(f.state.reactions, ["🎉"]);
  const gif = decodeGifBody(f.state.posts[0]?.body);

  assert.match(gif.content, /^https:\/\/giphy\.com\/gifs\/x\nPowered by GIPHY$/u);
  assert.deepEqual(gif.allowed_mentions, { parse: [] });
  assert.deepEqual(gif.message_reference, { message_id: REQUEST, fail_if_not_exists: false });
  assert.equal(gif.enforce_nonce, true);
  assert.deepEqual(effects(f, "gif"), ["sent"]);
  assert.deepEqual(effects(f, "react"), ["sent"]);
});

test("a repeated run sends nothing twice, and an uncertain GIF stays closed", async t => {
  const f = loopFixture();
  t.after(f.close);
  await queueBoth(f);
  await finish(f);
  await finish(f);
  assert.deepEqual(f.state.events, ["react", "gif"], "a repeat of a finished request sends nothing");

  f.database.prepare("UPDATE bot_effects SET status = 'pending' WHERE kind = 'react'").run();
  f.database.prepare("UPDATE bot_effects SET status = 'sending' WHERE kind = 'gif'").run();
  await finish(f);

  assert.deepEqual(f.state.events, ["react", "gif", "react"], "the reaction is sent again (it is idempotent); the GIF is not");
  assert.deepEqual(effects(f, "gif"), ["uncertain"]);
  await finish(f);
  assert.equal(f.state.posts.length, 1, "an uncertain GIF stays closed");
});

test("an unknown GIF outcome is uncertain and still holds the channel interval", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.state.postThrows = true;
  await queueBoth(f);

  await finish(f);

  assert.deepEqual(effects(f, "gif"), ["uncertain"]);
  assert.deepEqual(f.state.events, ["react"]);
  assert.equal(await run(f.d1, reserveGif(target(SECOND, "g"), { phrase: "mind blown", wow: false }, new Date(Date.parse(NOW) + 60_000).toISOString())), "cooldown", "a second GIF a minute later in the channel waits");
});

test("each effect is checked just before it is sent: lost access or a deleted message cancels the rest", async t => {
  const cases = [
    ["lost access", (f: LoopFixture) => { f.state.permissions = "0"; }],
    ["a deleted message", (f: LoopFixture) => { f.state.deleted = true; }],
  ] as const;

  for (const [name, change] of cases) {
    const f = loopFixture();
    t.after(f.close);
    await queueBoth(f);
    change(f);

    await finish(f);

    assert.deepEqual(f.state.events, [], name);
    assert.deepEqual(effects(f, "gif"), ["cancelled"], name);
    assert.deepEqual(effects(f, "react"), ["cancelled"], name);
  }
});

test("post_gif cancels a failed search and logs only the error class", async t => {
  const f = loopFixture();
  t.after(f.close);
  const warn = t.mock.method(console, "warn", () => undefined);
  const prepare = f.env.DB.prepare.bind(f.env.DB);

  t.mock.method(f.env.DB, "prepare", (sql: string) => {
    if (sql.includes("FROM meme_post_ledger")) throw new TypeError("private details");

    return prepare(sql);
  });

  const tool = requestTool(f, 1);
  assert.equal(await runPure(tool.run('{"phrase":"slow clap"}', { id: "g1" })), '{"status":"unavailable"}');
  assert.deepEqual(effects(f, "gif"), ["cancelled"]);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [['{"event":"bot_gif_search_failed","error":"TypeError"}']]);
});

test("post_gif: a missing key uses no slot, no match frees the slot, and wow picks a Warcraft theme and skips a GIF from the last 60 days", async t => {
  const none = loopFixture({ noKeys: true });
  t.after(none.close);
  assert.match(await runPure(requestTool(none, 1).run('{"phrase":"slow clap"}', { id: "g1" })), /"status":"unavailable"/u);
  assert.equal(none.count("SELECT COUNT(*) AS n FROM bot_effects"), 0);

  const off = loopFixture({ provider: { offTopic: 3 } });
  t.after(off.close);
  assert.match(await runPure(requestTool(off, 1).run('{"phrase":"slow clap"}', { id: "g1" })), /"status":"no_match"/u);
  assert.deepEqual(effects(off, "gif"), ["cancelled"], "a search with no match gives the slot back");

  const wow = loopFixture();
  t.after(wow.close);
  const provider = await chooseProvider(REQUEST);
  const theme = memeTheme(NOW.slice(0, 10), 1);
  const first = provider === "giphy" ? "https://giphy.com/gifs/synthetic-1" : "https://static.klipy.com/ii/1.gif";
  wow.database.prepare("INSERT INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, payload, status, provider, link, reserved_at) VALUES ('old', 'old', 'g', 'gif', '399', 'x', '{}', 'sent', ?, ?, ?)").run(provider, first, new Date(Date.parse(NOW) - 10 * 86_400_000).toISOString());

  assert.match(await runPure(requestTool(wow, 1).run('{"wow":true}', { id: "g1" })), /"status":"queued"/u);
  assert.equal(new URL(wow.providers.requests[0] ?? "").searchParams.get("q"), theme, "wow with no phrase uses the meme theme");
  assert.notEqual(wow.database.prepare("SELECT link FROM bot_effects WHERE request_id = ?").get(REQUEST)?.["link"], first, "a GIF of the last 60 days is not used again");
});

test("a pending legacy remember intent stays inactive while a queued reaction still sends", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.startRequest();
  f.database.prepare("INSERT INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, payload, reserved_at) VALUES (?, ?, 'm1', 'remember', ?, ?, ?, ?, ?)")
    .run(`${REQUEST}:m1`, REQUEST, CHANNEL, MEMBER, REQUEST, JSON.stringify({ fact: "I main a rogue" }), NOW);

  assert.equal(await run(f.d1, hasUnsentEffects(REQUEST)), false);
  await run(f.d1, queueReaction(target(REQUEST, "r1"), "🎉", NOW));

  await finish(f);
  await run(f.env, deliverEffects(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), REQUEST));

  assert.deepEqual(effects(f, "react"), ["sent"]);
  assert.deepEqual(effects(f, "remember"), ["pending"]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM member_memory"), 0);
  assert.equal(await run(f.d1, hasUnsentEffects(REQUEST)), false);
});

test("an overlapping post_gif call leaves an in-flight search intact and reserveGif classifies searching, replay and cooldown", async t => {
  const f = loopFixture();
  t.after(f.close);

  let enteredSearch!: () => void;
  const searchStarted = new Promise<void>(resolve => { enteredSearch = resolve; });
  let releaseSearch!: () => void;
  const searchGate = new Promise<void>(resolve => { releaseSearch = resolve; });
  const baseTransport = f.transport;
  let providerCalls = 0;

  const pausingTransport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.startsWith("https://api.")) {
      providerCalls += 1;

      if (providerCalls === 1) {
        enteredSearch();
        await searchGate;
      }
    }

    return baseTransport(input, init);
  };

  f.startRequest(REQUEST);

  const tool = effectTools(f.env, reactTools(f.env, {
    requestId: REQUEST,
    channelId: CHANNEL,
    memberId: MEMBER,
    messageId: REQUEST,
    now: NOW,
    transport: withDiscordGlobalLimit(pausingTransport, createDiscordGlobalLimit()),
    ledger: new PrivacyLedger(),
  }))[1];

  assert.ok(tool);

  const firstCall = runPure(tool.run('{"phrase":"slow clap"}', { id: "first" }));
  await searchStarted;

  assert.equal(await run(f.d1, reserveGif(target(REQUEST, "race"), { phrase: "mind blown", wow: false }, NOW)), "searching");
  assert.equal(await runPure(tool.run('{"phrase":"mind blown"}', { id: "second" })), '{"status":"no_match"}');
  assert.equal(providerCalls, 1, "the overlapping call makes no second provider request");

  releaseSearch();
  assert.equal(await firstCall, '{"status":"queued"}');

  assert.equal(await run(f.d1, reserveGif(target(REQUEST, "after"), { phrase: "mind blown", wow: false }, NOW)), "replay");
  assert.equal(await run(f.d1, reserveGif(target(SECOND, "other"), { phrase: "mind blown", wow: false }, NOW)), "cooldown");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM bot_effects WHERE kind = 'gif'"), 1);
  assert.deepEqual(effects(f, "gif"), ["pending"]);
  assert.ok(f.database.prepare("SELECT link FROM bot_effects WHERE request_id = ? AND kind = 'gif'").get(REQUEST)?.["link"]);

  await run(f.d1, cancelGifSearch(`${REQUEST}:first`));
  assert.deepEqual(effects(f, "gif"), ["pending"], "search cleanup cannot cancel a claimed GIF");
});

test("cancelGifSearch cancels only an unclaimed pending GIF and leaves claimed GIFs and reactions intact", async t => {
  const f = loopFixture();
  t.after(f.close);

  assert.equal(await run(f.d1, queueReaction(target(REQUEST, "r1"), "🎉", NOW)), "queued");
  assert.equal(await run(f.d1, reserveGif(target(REQUEST, "g1"), { phrase: "slow clap", wow: false }, NOW)), "reserved");
  assert.equal(await run(f.d1, reserveGif(target(SECOND, "g2", { channelId: "310000000000000009", memberId: OTHER }), { phrase: "mind blown", wow: false }, NOW)), "reserved");
  assert.equal(await run(f.d1, claimGif(`${SECOND}:g2`, { provider: "giphy", link: "https://giphy.com/gifs/claimed", content: "https://giphy.com/gifs/claimed\nPowered by GIPHY" }, NOW)), true);

  await run(f.d1, cancelGifSearch(`${REQUEST}:r1`));
  await run(f.d1, cancelGifSearch(`${REQUEST}:g1`));
  await run(f.d1, cancelGifSearch(`${SECOND}:g2`));

  assert.deepEqual(effects(f, "react"), ["pending"]);
  assert.deepEqual(effects(f, "gif"), ["cancelled", "pending"]);
});
