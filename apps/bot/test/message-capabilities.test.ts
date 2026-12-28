import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import { pollTools } from "../src/agent-poll.ts";
import * as Schema from "effect/Schema";
import { chatTool, plannerTool } from "../src/capabilities/chat-tool.ts";
import { InvalidInput } from "../src/capabilities/contract.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { createPollAction, Polls } from "../src/capabilities/poll.ts";
import { GifQueue, postGifAction, reactAction, Reacting, serverEmojiLabels, type ServerEmoji } from "../src/capabilities/reactions.ts";
import { reactTools, serverEmojiNames } from "../src/react-tools.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { runCapability, runPure, runFake } from "./run-effect.ts";

import { createDiscordGlobalLimit, withDiscordGlobalLimit, type DiscordFetch } from "@tiger/core/discord";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { effectTools } from "./bound-tools.ts";

const UUID = /^[0-9a-f-]{36}$/u;

function unexpected(): never {
  return assert.fail("The action called a job before the required check.");
}

type CapabilityOutput = typeof createPollAction.contract.output.Type | typeof reactAction.contract.output.Type;

function refusal(result: Result.Result<CapabilityOutput, { readonly error: string } | InvalidInput>): string {
  assert.ok(Result.isFailure(result) && !(result.failure instanceof InvalidInput));

  return result.failure.error;
}

const poll = { question: "Which night?", answers: ["Wednesday", "Thursday"] };

const POLL_INVALID = "Give a question and 2 to 10 answers (each up to 55 characters). No poll was posted.";

function pollContext(over: Partial<Polls["Service"]> = {}): Context.Context<Polls> {
  return Context.make(Polls, {
    canSend: () => Effect.succeed(true),
    leaks: () => [],
    post: unexpected,
    ...over,
  });
}

function pollTool(over: Partial<Polls["Service"]> = {}) {
  return chatTool(createPollAction, call => pollContext({ ...over, callId: call?.id }));
}

test("contracts keep exact names, access, annotations, and parameter schemas", () => {
  assert.equal(createPollAction.contract.name, "create_poll");
  assert.partialDeepStrictEqual(createPollAction.contract.access, { access: "write", who: "member", where: "anywhere", private: false });
  assert.deepEqual(createPollAction.contract.annotations, { readOnly: false });
  assert.deepEqual(createPollAction.contract.parameters, {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      question: { type: "string", minLength: 1, maxLength: 300, description: "The poll question." },
      answers: { type: "array", items: { type: "string", minLength: 1, maxLength: 55 }, minItems: 2, maxItems: 10, description: "The answers, 2 to 10." },
      durationHours: { type: "integer", minimum: 1, maximum: 768, default: 24, description: "How long the poll stays open, in hours. Default 24." },
      multiselect: { type: "boolean", default: false, description: "True to allow more than one answer. Default false." },
    },
    required: ["question", "answers"],
    additionalProperties: false,
  });
  const properties = createPollAction.contract.parameters["properties"];

  assert.ok(Predicate.isObject(properties));
  assert.deepEqual(Object.keys(properties), ["question", "answers", "durationHours", "multiselect"]);
});

test("pollTools and reactTools are lazy at construction and keep separate tools", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const builtPolls = pollTools(
    { get DISCORD_BOT_TOKEN(): string { return unexpected(); }, get DISCORD_GUILD_ID(): string { return unexpected(); } },
    withDiscordGlobalLimit(unexpected, createDiscordGlobalLimit()),
    { get requestId(): string { return unexpected(); }, get requester(): string { return unexpected(); }, get channelId(): string { return unexpected(); }, get dm(): boolean { return unexpected(); }, get audience(): undefined { return unexpected(); }, get ledger(): PrivacyLedger { return unexpected(); } },
  );

  const builtReactions = effectTools(d1, reactTools(
    {
      get AI(): Parameters<typeof reactTools>[0]["AI"] { return unexpected(); },
      get AI_GATEWAY_NAME(): string { return unexpected(); },
      get GIPHY_API_KEY(): string { return unexpected(); },
      get KLIPY_API_KEY(): string { return unexpected(); },
      get DISCORD_GUILD_ID(): string { return unexpected(); },
      get DISCORD_BOT_TOKEN(): string { return unexpected(); },
    },
    {
      get requestId(): string { return unexpected(); },
      get channelId(): string { return unexpected(); },
      get memberId(): string { return unexpected(); },
      get messageId(): string { return unexpected(); },
      get now(): string { return unexpected(); },
      get transport(): DiscordFetch { return unexpected(); },
      get ledger(): PrivacyLedger { return unexpected(); },
    },
  ));

  assert.deepEqual(builtPolls.map(tool => tool.definition.function.name), ["create_poll"]);
  assert.deepEqual(builtReactions.map(tool => tool.definition.function.name), ["react", "post_gif"]);
});

test("a poll checks the caller can send before it posts, and gives trimmed input, defaults, and the call ID to the post", async () => {
  const denied = await runCapability(createPollAction, poll, pollContext({ canSend: () => Effect.succeed(false), callId: "call" }));

  assert.equal(refusal(denied), "The caller cannot send messages in this channel, so no poll was posted.");

  const recorded: [typeof createPollAction.contract.input.Type, string][] = [];

  const posted = await runCapability(createPollAction, {
    question: `  ${"Q".repeat(300)}  `,
    answers: [` ${"A".repeat(55)} `, "Thursday"],
  }, pollContext({
    callId: "call-1",
    post: (request, callId) => {
      recorded.push([request, callId]);

      return Effect.succeed({ messageId: "900000000000000001" });
    },
  }));

  assert.ok(Result.isSuccess(posted));
  assert.deepEqual(posted.success, { outcome: "posted", messageId: "900000000000000001", answers: 2, durationHours: 24, multiselect: false });
  assert.deepEqual(recorded, [[{ question: "Q".repeat(300), answers: ["A".repeat(55), "Thursday"], durationHours: 24, multiselect: false }, "call-1"]]);

  const unicodeOk = await runCapability(createPollAction, { question: "😂".repeat(150), answers: ["Yes", "No"] }, pollContext({
    post: () => Effect.succeed({ messageId: "900000000000000003" }),
  }));

  assert.ok(Result.isSuccess(unicodeOk));
  const unicodeTooLong = await runCapability(createPollAction, { question: "😂".repeat(151), answers: ["Yes", "No"] }, pollContext({ canSend: unexpected }));

  assert.ok(Result.isFailure(unicodeTooLong) && unicodeTooLong.failure instanceof InvalidInput);
});

test("a poll with no call ID gets a fresh UUID, refuses bad input and Discord 403/404, and propagates faults and LeaseLost", async () => {
  const ids: string[] = [];

  const tool = pollTool({
    post: (_request, callId) => {
      ids.push(callId);

      return Effect.succeed({ messageId: "900000000000000002" });
    },
  });

  assert.equal(await runFake(tool.run(JSON.stringify({ ...poll, durationHours: 48, multiselect: true }))), '{"outcome":"posted","messageId":"900000000000000002","answers":2,"durationHours":48,"multiselect":true}');
  await runFake(tool.run(JSON.stringify(poll)));
  assert.equal(ids.length, 2);
  assert.match(ids[0] ?? "", UUID, "a call with no ID gets a random one");
  assert.match(ids[1] ?? "", UUID);
  assert.notEqual(ids[0], ids[1]);

  const refused = await runCapability(createPollAction, poll, pollContext({ post: () => Effect.succeed("refused") }));

  assert.match(refusal(refused), /Create Polls permission\)\. No poll was posted\.$/u);

  const lease = new LeaseLost("run closed");
  const down = new TypeError("down");

  for (const fault of [down, lease]) {
    await assert.rejects(runFake(pollTool({ post: () => Effect.promise(() => Promise.reject(fault)) }).run(JSON.stringify(poll))), error => error === fault);
    await assert.rejects(runFake(pollTool({ canSend: () => Effect.die(fault) }).run(JSON.stringify(poll))), error => error === fault);
  }

  const invalidTool = pollTool({ canSend: unexpected, post: unexpected });

  for (const raw of ["{", "null", JSON.stringify({ question: "Which?", answers: ["Only one"] }), JSON.stringify({ ...poll, extra: 1 }), JSON.stringify({ ...poll, durationHours: 1.5 })]) {
    assert.equal(await runFake(invalidTool.run(raw)), JSON.stringify({ error: POLL_INVALID }), raw);
  }

  const invalid = await runCapability(createPollAction, { question: "Which?", answers: ["Only one"] }, pollContext({ canSend: unexpected }));

  assert.ok(Result.isFailure(invalid) && invalid.failure instanceof InvalidInput);
});

const EMOJIS: readonly ServerEmoji[] = [{ id: "700000000000000001", name: "CatLaughing" }, { id: "700000000000000002", name: "pog" }];

function reactContext(over: Partial<Reacting["Service"]> = {}): Context.Context<Reacting> {
  return Context.make(Reacting, {
    serverEmojis: () => Effect.succeed(EMOJIS),
    recent: () => Effect.succeed([]),
    queue: () => Effect.succeed("queued"),
    ...over,
  });
}

function reactTool(over: Partial<Reacting["Service"]> = {}) {
  return plannerTool(reactAction, call => reactContext({ ...over, callId: call?.id }));
}

test("a standard emoji needs no server read, and a bad emoji is refused before any job", async () => {
  const queued: [string, string][] = [];

  const unicode = await runCapability(reactAction, { emoji: " 😂 " }, reactContext({
    serverEmojis: unexpected,
    callId: "call",
    queue: (emoji, callId) => {
      queued.push([emoji, callId]);

      return Effect.succeed("queued");
    },
  }));

  assert.ok(Result.isSuccess(unicode));
  assert.deepEqual(unicode.success, { status: "queued" });
  assert.deepEqual(queued, [["😂", "call"]]);

  const generated: string[] = [];

  await runFake(reactTool({
    serverEmojis: unexpected,
    queue: (_emoji, callId) => {
      generated.push(callId);

      return Effect.succeed("queued");
    },
  }).run('{"emoji":"😂"}'));
  assert.match(generated[0] ?? "", UUID);

  const bad = await runCapability(reactAction, { emoji: "!!" }, reactContext({ serverEmojis: unexpected, recent: unexpected, queue: unexpected, callId: "call" }));

  assert.equal(refusal(bad), "Give one standard emoji, or the name of a custom emoji of this server.");
});

test("a custom emoji is matched by name or ID, faults keep their text, and the 60-emoji cap is shared", async () => {
  const queued: string[] = [];

  const tool = reactTool({
    queue: emoji => {
      queued.push(emoji);

      return Effect.succeed("cooldown");
    },
  });

  assert.equal(await runFake(tool.run('{"emoji":":catlaughing:"}')), '{"status":"cooldown"}');
  assert.equal(await runFake(tool.run('{"emoji":"<:renamed:700000000000000002>"}')), '{"status":"cooldown"}');
  assert.deepEqual(queued, ["CatLaughing:700000000000000001", "pog:700000000000000002"]);

  assert.equal(refusal(await runCapability(reactAction, { emoji: "pog" }, reactContext({ serverEmojis: () => Effect.succeed(null), recent: unexpected }))), "The server emojis could not be read. Use a standard emoji.");
  assert.equal(refusal(await runCapability(reactAction, { emoji: "nope" }, reactContext({ recent: unexpected }))), "No custom emoji of this server has that name. Server emojis: :CatLaughing: :pog:. Or use a standard emoji.");
  assert.match(refusal(await runCapability(reactAction, { emoji: "nope" }, reactContext({ serverEmojis: () => Effect.succeed([]), recent: unexpected }))), /Server emojis: none\./u);

  const many = Array.from({ length: 65 }, (_, index) => ({ id: String(700000000000000000n + BigInt(index)), name: `e${index}` }));
  const labels = serverEmojiLabels(many);

  assert.equal(labels.length, 60);
  assert.equal(labels[59], ":e59:");
  assert.equal(refusal(await runCapability(reactAction, { emoji: "missing" }, reactContext({ serverEmojis: () => Effect.succeed(many), recent: unexpected }))), `No custom emoji of this server has that name. Server emojis: ${labels.join(" ")}. Or use a standard emoji.`);

  const fakeEnv = {
    DB: { prepare: unexpected, batch: unexpected },
    AI: { run: unexpected },
    AI_GATEWAY_NAME: "gw",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_BOT_TOKEN: "token",
  };

  assert.deepEqual(await runPure(serverEmojiNames(fakeEnv, withDiscordGlobalLimit(async () => Response.json(many), createDiscordGlobalLimit()))), labels);
  assert.deepEqual(await runPure(serverEmojiNames(fakeEnv, withDiscordGlobalLimit(async () => new Response("no", { status: 500 }), createDiscordGlobalLimit()))), []);
  assert.deepEqual(await runPure(serverEmojiNames(fakeEnv, withDiscordGlobalLimit(async () => Promise.reject(new TypeError("net")), createDiscordGlobalLimit()))), []);
});

test("a repeated reaction is not queued, strict JSON/schema errors throw, and LeaseLost propagates", async () => {
  const repeat = await runFake(reactTool({ recent: () => Effect.succeed(["😂", "pog:700000000000000002"]), queue: unexpected }).run('{"emoji":"pog"}'));

  assert.equal(repeat, '{"status":"repeat","hint":"You used 😂 :pog: in your last reactions. Pick a different emoji that fits this message, or skip the reaction."}');

  const strict = reactTool({ serverEmojis: unexpected, recent: unexpected, queue: unexpected });

  await assert.rejects(runFake(strict.run("{")), SyntaxError);

  for (const raw of ["{}", JSON.stringify({ emoji: "x".repeat(101) }), JSON.stringify({ emoji: "😂", extra: 1 })]) {
    await assert.rejects(runFake(strict.run(raw)), Schema.isSchemaError);
  }

  const invalid = await runCapability(reactAction, { emoji: "x".repeat(101) }, reactContext({ serverEmojis: unexpected, recent: unexpected, queue: unexpected }));

  assert.ok(Result.isFailure(invalid) && invalid.failure instanceof InvalidInput);

  const lease = new LeaseLost("run closed");

  await assert.rejects(runFake(reactTool({ serverEmojis: () => Effect.die(lease) }).run('{"emoji":"pog"}')), error => error === lease);
  await assert.rejects(runFake(reactTool({ recent: () => Effect.die(lease) }).run('{"emoji":"😂"}')), error => error === lease);
  await assert.rejects(runFake(reactTool({ queue: () => Effect.die(lease) }).run('{"emoji":"😂"}')), error => error === lease);
});

function gifContext(over: Partial<GifQueue["Service"]> = {}, log: string[] = []): Context.Context<GifQueue> {
  return Context.make(GifQueue, {
    leaks: () => [],
    query: (phrase, wow) => wow && !phrase ? "theme" : phrase ?? null,
    keyFor: callId => `request:${callId}`,
    live: () => Effect.succeed(null),
    available: () => Effect.succeed(true),
    reserve: () => Effect.succeed("reserved"),
    recent: () => Effect.succeed(new Set()),
    pick: () => Effect.succeed(null),
    reportFailure: unexpected,
    cancel: key => Effect.sync(() => {
      log.push(`cancel ${key}`);
    }),
    ...over,
  });
}

function gifTool(over: Partial<GifQueue["Service"]> = {}, log: string[] = []) {
  return plannerTool(postGifAction, call => gifContext({ ...over, callId: call?.id }, log));
}

const runGif = (over: Partial<GifQueue["Service"]> = {}, input: { readonly phrase?: string; readonly wow?: boolean } = { phrase: "slow clap" }, id = "call", log: string[] = []) => (
  runFake(gifTool(over, log).run(JSON.stringify(input), { id }))
);

test("a GIF with no usable phrase stops first, and a live GIF row of the request decides without cancelling another search", async () => {
  assert.equal(await runGif({ live: unexpected }, {}), '{"status":"no_match","hint":"Use a phrase of 2 to 5 plain words."}');
  assert.equal(await runGif({ live: () => Effect.succeed({ key: "request:first", link: "https://example.test/a" }), available: unexpected }), '{"status":"queued"}');

  const log: string[] = [];

  assert.equal(await runGif({ live: () => Effect.succeed({ key: "request:first", link: null }), available: unexpected }, undefined, "call", log), '{"status":"no_match"}');
  assert.deepEqual(log, []);
});

test("a missing provider key uses no slot, a cap or replay answers before search, and omitted call ID gets a UUID", async () => {
  assert.equal(await runGif({ available: () => Effect.succeed(false), reserve: unexpected }), '{"status":"unavailable"}');
  assert.equal(await runGif({ reserve: () => Effect.succeed("cooldown"), recent: unexpected }), '{"status":"cooldown"}');
  assert.equal(await runGif({ reserve: () => Effect.succeed("replay"), recent: unexpected }), '{"status":"queued"}');
  assert.equal(await runGif({ reserve: () => Effect.succeed("searching"), recent: unexpected, cancel: unexpected }), '{"status":"no_match"}');

  const reserved: [string, string, boolean][] = [];

  await runGif({
    reserve: (callId, query, wow) => {
      reserved.push([callId, query, wow]);

      return Effect.succeed("cooldown");
    },
  }, { wow: true }, "c9");
  await runFake(gifTool({
    reserve: (callId, query, wow) => {
      reserved.push([callId, query, wow]);

      return Effect.succeed("cooldown");
    },
  }).run(JSON.stringify({ phrase: "slow clap" })));

  assert.deepEqual(reserved[0], ["c9", "theme", true]);
  assert.match(reserved[1]?.[0] ?? "", UUID);
});

test("a taken link is searched again once with its own call key, and the second miss frees the slot", async () => {
  const log: string[] = [];
  const attempts: { readonly callKey: string; readonly skipped: boolean }[] = [];

  const miss = await runGif({
    recent: () => Effect.succeed(new Set(["giphy first"])),
    pick: ({ callKey, recent }) => {
      attempts.push({ callKey, skipped: recent.has("giphy first") });

      return Effect.succeed(attempts.length === 1 ? { provider: "klipy", link: "taken", claimed: false } : { provider: "klipy", link: "also", claimed: false });
    },
  }, undefined, "call", log);

  assert.equal(miss, '{"status":"no_match"}');
  assert.deepEqual(attempts, [{ callKey: "request:call", skipped: true }, { callKey: "request:call:1", skipped: true }]);
  assert.deepEqual(log, ["cancel request:call"]);

  const found = await runGif({
    pick: ({ callKey, recent }) => Effect.succeed(callKey === "request:call" ? { provider: "klipy", link: "taken", claimed: false } : { provider: "klipy", link: recent.has("klipy taken") ? "free" : "taken", claimed: true }),
  }, undefined, "call", log);

  assert.equal(found, '{"status":"queued"}', "the taken link joins the recent list for the second search");
  assert.equal(await runGif({ pick: () => Effect.succeed(null) }, undefined, "call", log), '{"status":"no_match"}');
});

test("a search fault frees the slot before reporting its class, interruption and LeaseLost propagate without cancel or report, and strict input throws", async () => {
  for (const [fault, expectedClass] of [[new TypeError("secret text"), "TypeError"], ["raw", "unknown"]] as const) {
    const log: string[] = [];

    const reply = await runGif({
      pick: () => Effect.promise(() => Promise.reject(fault)),
      reportFailure: name => log.push(name),
    }, undefined, "call", log);

    assert.equal(reply, '{"status":"unavailable"}');
    assert.deepEqual(log, ["cancel request:call", expectedClass]);
  }

  for (const fault of [new LeaseLost("search"), new Error("wrapped lease", { cause: new LeaseLost("wrapped") })]) {
    const recentLog: string[] = [];
    await assert.rejects(runGif({
      recent: () => Effect.promise(() => Promise.reject(fault)),
      reportFailure: name => recentLog.push(name),
    }, undefined, "call", recentLog), error => error === fault);
    assert.deepEqual(recentLog, []);

    const pickLog: string[] = [];
    await assert.rejects(runGif({
      pick: () => Effect.promise(() => Promise.reject(fault)),
      reportFailure: name => pickLog.push(name),
    }, undefined, "call", pickLog), error => error === fault);
    assert.deepEqual(pickLog, []);
  }

  const cancelFailLog: string[] = [];
  let cancels = 0;

  const cancelFaultReply = await runGif({
    pick: () => Effect.succeed(null),
    cancel: key => {
      cancels += 1;
      cancelFailLog.push(`cancel ${key} #${cancels}`);

      return cancels === 1 ? Effect.die(new RangeError("first cancel")) : Effect.void;
    },
    reportFailure: name => cancelFailLog.push(name),
  });

  assert.equal(cancelFaultReply, '{"status":"unavailable"}');
  assert.deepEqual(cancelFailLog, ["cancel request:call #1", "cancel request:call #2", "RangeError"]);

  const lease = new LeaseLost("run closed");

  await assert.rejects(runGif({ live: () => Effect.die(lease) }), error => error === lease);
  await assert.rejects(runGif({ available: () => Effect.die(lease) }), error => error === lease);
  await assert.rejects(runGif({ reserve: () => Effect.die(lease) }), error => error === lease);

  const strict = gifTool({ query: unexpected, live: unexpected, available: unexpected, reserve: unexpected });

  await assert.rejects(runFake(strict.run("{")), SyntaxError);

  for (const raw of [JSON.stringify({ phrase: "x".repeat(81) }), JSON.stringify({ wow: "yes" }), JSON.stringify({ extra: 1 })]) {
    await assert.rejects(runFake(strict.run(raw)), Schema.isSchemaError);
  }

  const invalid = await runCapability(postGifAction, { extra: 1 }, gifContext({ query: unexpected }));

  assert.ok(Result.isFailure(invalid) && invalid.failure instanceof InvalidInput);
});
