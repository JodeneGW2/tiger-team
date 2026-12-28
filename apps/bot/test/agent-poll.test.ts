import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { pollTools } from "../src/agent-poll.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runOptional } from "./bound-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import type { ChannelAudience } from "../src/agent-tool-registry.ts";

const guild = "200000000000000001";

const channel = "300000000000000001";

const member = "400000000000000001";

const owner = "400000000000000099";

const view = 1n << 10n;

const send = 1n << 11n;

const sendInThreads = 1n << 38n;

function discord(everyone: bigint, overwrite?: { readonly allow: bigint; readonly deny: bigint }, status = 200) {
  const posts: { readonly path: string; readonly body: typeof postSchema.Type }[] = [];

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");

    if (path === `/guilds/${guild}/roles`) return Response.json([{ id: guild, permissions: String(everyone) }]);

    if (path === `/guilds/${guild}`) return Response.json({ owner_id: owner });

    if (path === `/guilds/${guild}/members/${member}`) return Response.json({ user: { id: member }, roles: [] });

    if (path === `/channels/${channel}`) return Response.json({ id: channel, type: 0, permission_overwrites: overwrite === undefined ? [] : [{ id: guild, type: 0, allow: String(overwrite.allow), deny: String(overwrite.deny) }] });

    if (path === "/channels/300000000000000002") return Response.json({ id: "300000000000000002", type: 11, parent_id: channel, permission_overwrites: [] });

    if (init?.method === "POST") {
      posts.push({ path, body: Schema.decodeUnknownSync(postSchema)(JSON.parse(String(init.body))) });

      return status === 200 ? Response.json({ id: "900000000000000001" }) : new Response(JSON.stringify({ message: "Missing Permissions", code: 50013 }), { status });
    }

    throw new Error(`Unexpected path ${path}`);
  };

  return { transport, posts };
}

const postSchema = Schema.Struct({
  poll: Schema.Struct({ question: Schema.Struct({ text: Schema.String }), answers: Schema.Array(Schema.Struct({ poll_media: Schema.Struct({ text: Schema.String }) })), duration: Schema.Finite, allow_multiselect: Schema.Boolean }),
  allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }), nonce: Schema.String, enforce_nonce: Schema.Boolean,
});

function poll(transport: typeof fetch, channelId = channel, audience: ChannelAudience = "public", ledger = new PrivacyLedger()) {
  const tools = pollTools({ DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: guild }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requestId: "700000000000000001", requester: member, channelId, dm: false, audience, ledger });

  return async (args: Schema.Json, callId = "call-1") => {
    const [tool] = tools;

    return runOptional(tool?.run(JSON.stringify(args), { id: callId })) ?? Promise.reject(new Error("No poll tool"));
  };
}

const request = { question: "Which night?", answers: ["Wednesday", "Thursday"], durationHours: 48, multiselect: true };

test("a member posts a native poll in the channel, and a retried call carries the same nonce", async () => {
  const fake = discord(view | send);
  const run = poll(fake.transport);

  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(await run(request))).outcome, "posted");
  const first = fake.posts[0];

  assert.equal(first?.path, `/channels/${channel}/messages`);
  assert.equal(first?.body.poll.question.text, "Which night?");
  assert.deepEqual(first?.body.poll.answers.map(answer => answer.poll_media.text), ["Wednesday", "Thursday"]);
  assert.equal(first?.body.poll.duration, 48);
  assert.equal(first?.body.poll.allow_multiselect, true);
  assert.deepEqual(first?.body.allowed_mentions.parse, [], "a poll never mentions anyone");
  assert.equal(first?.body.enforce_nonce, true);

  await run(request);
  await run(request, "call-2");

  assert.equal(fake.posts[1]?.body.nonce, first?.body.nonce, "the same call gives the same nonce, so Discord drops the repeat");
  assert.notEqual(fake.posts[2]?.body.nonce, first?.body.nonce, "another call is another poll");
});

test("a member who cannot send messages in the channel gets no poll", async () => {
  const noSend = discord(view | send, { allow: 0n, deny: send });
  const refused = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(JSON.parse(await poll(noSend.transport)(request)));

  assert.match(refused.error, /cannot send messages/u);
  assert.equal(noSend.posts.length, 0);

  const hidden = discord(send);

  assert.match(Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(JSON.parse(await poll(hidden.transport)(request))).error, /cannot send messages/u);
  assert.equal(hidden.posts.length, 0);
});

test("a thread follows the permissions of its parent channel", async () => {
  const allowed = discord(view | sendInThreads);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(await poll(allowed.transport, "300000000000000002")(request))).outcome, "posted");

  const noThreadSend = discord(view | send);
  assert.match(Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(JSON.parse(await poll(noThreadSend.transport, "300000000000000002")(request))).error, /cannot send messages/u);
});

test("a Discord outage is a plain error for the tool, not a defect", async () => {
  const down: typeof fetch = async () => { throw new TypeError("fetch failed"); };

  const failure = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }));

  assert.match(failure(JSON.parse(await poll(down)(request))).error, /could not check/u);

  const base = discord(view | send);

  const postDown: typeof fetch = async (input, init) => {
    if (init?.method === "POST") throw new TypeError("fetch failed");

    return base.transport(input, init);
  };

  assert.match(failure(JSON.parse(await poll(postDown)(request))).error, /did not confirm/u);
});

test("a lost lease stays a defect for the tool API, also when Discord is down", async () => {
  const lost = new LeaseLost("The lease of the run was taken.");
  const base = discord(view | send);
  const lostOnRead: typeof fetch = async () => { throw lost; };

  const lostOnPost: typeof fetch = async (input, init) => {
    if (init?.method === "POST") throw lost;

    return base.transport(input, init);
  };

  await assert.rejects(poll(lostOnRead)(request), error => error === lost);
  await assert.rejects(poll(lostOnPost)(request), error => error === lost);
});

test("bad answers and a Discord refusal give a plain error and no poll", async () => {
  const fake = discord(view | send);

  assert.match(Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(JSON.parse(await poll(fake.transport)({ question: "Which?", answers: ["Only one"] }))).error, /2 to 10 answers/u);
  assert.match(Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(JSON.parse(await poll(fake.transport)({ question: "Which?", answers: Array.from({ length: 11 }, (_, index) => `A${index}`) }))).error, /2 to 10 answers/u);
  assert.equal(fake.posts.length, 0);

  const forbidden = discord(view | send, undefined, 403);

  assert.match(Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(JSON.parse(await poll(forbidden.transport)(request))).error, /Create Polls/u);
});

test("a public poll may use member records and ordinary words from officer records", async () => {
  const fake = discord(view | send);
  const ledger = new PrivacyLedger();
  ledger.hold(JSON.stringify({ display_name: "Bob", text: "Tanks and healers have room." }), "member");
  ledger.hold(JSON.stringify({ text: "The trial stays undecided until next reset." }), "officer");

  const posted = JSON.parse(await poll(fake.transport, channel, "public", ledger)({ ...request, question: "Bob, is there room for tanks at the next trial?" }));

  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(posted).outcome, "posted");
  assert.equal(fake.posts.length, 1);
});

test("a public poll is refused for a person or a copied phrase from officer records, and an officers channel is not", async () => {
  const fake = discord(view | send);
  const ledger = new PrivacyLedger();
  ledger.hold(JSON.stringify({ display_name: "Bob", text: "The trial stays undecided until next reset." }), "officer");

  for (const question of ["Which night, Bob?", "Trial stays undecided until next reset?"]) {
    const refused = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(JSON.parse(await poll(fake.transport, channel, "public", ledger)({ ...request, question })));

    assert.match(refused.error, /officer records/u, question);
  }

  assert.equal(fake.posts.length, 0);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(await poll(fake.transport, channel, "officers", ledger)({ ...request, question: "Which night, Bob?" }))).outcome, "posted");
});

test("a short private name stays out of an outbound query", () => {
  const ledger = new PrivacyLedger();
  ledger.hold(JSON.stringify({ name: "The Bob" }), "member");
  ledger.knowPeople(["The Bob"]);

  assert.deepEqual(ledger.searchLeaks("bob dancing"), ["bob"]);
  assert.deepEqual(ledger.searchLeaks("the end"), []);
});

test("create_poll published schema constraints match runtime validation for lengths, counts, trimming, duration, and defaults", async () => {
  const fake = discord(view | send);
  const tools = pollTools({ DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: guild }, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), { requestId: "700000000000000001", requester: member, channelId: channel, dm: false, audience: "public", ledger: new PrivacyLedger() });
  const [tool] = tools;
  assert.ok(tool !== undefined);

  const params = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(tool.definition.function.parameters);
  assert.deepEqual(params["required"], ["question", "answers"]);
  assert.equal(params["additionalProperties"], false);
  const props = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json)))(params["properties"]);
  assert.equal(props["question"]?.["minLength"], 1);
  assert.equal(props["question"]?.["maxLength"], 300);
  assert.equal(props["answers"]?.["minItems"], 2);
  assert.equal(props["answers"]?.["maxItems"], 10);
  const itemProps = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(props["answers"]?.["items"]);
  assert.equal(itemProps["minLength"], 1);
  assert.equal(itemProps["maxLength"], 55);
  assert.equal(props["durationHours"]?.["minimum"], 1);
  assert.equal(props["durationHours"]?.["maximum"], 768);
  assert.equal(props["durationHours"]?.["default"], 24);
  assert.equal(props["multiselect"]?.["default"], false);

  const call = poll(fake.transport);
  const ok = Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.Literal("posted"), durationHours: Schema.Int, multiselect: Schema.Boolean }));
  const err = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }));

  const boundary = ok(JSON.parse(await call({ question: `  ${"Q".repeat(300)}  `, answers: [` ${"A".repeat(55)} `, "B"] }, "b1")));
  assert.equal(boundary.durationHours, 24);
  assert.equal(boundary.multiselect, false);

  const ten = ok(JSON.parse(await call({ question: "Ten", answers: Array.from({ length: 10 }, (_, index) => `O${index}`), durationHours: 1 }, "b2")));
  assert.equal(ten.durationHours, 1);

  const maxDur = ok(JSON.parse(await call({ question: "Max", answers: ["Yes", "No"], durationHours: 768 }, "b3")));
  assert.equal(maxDur.durationHours, 768);

  for (const bad of [
    { question: "Q".repeat(301), answers: ["Yes", "No"] },
    { question: "   ", answers: ["Yes", "No"] },
    { question: "Ok", answers: ["A".repeat(56), "No"] },
    { question: "Ok", answers: ["   ", "No"] },
    { question: "Ok", answers: ["One"] },
    { question: "Ok", answers: Array.from({ length: 11 }, (_, index) => `O${index}`) },
    { question: "Ok", answers: ["Yes", "No"], durationHours: 0 },
    { question: "Ok", answers: ["Yes", "No"], durationHours: 769 },
    { question: "Ok", answers: ["Yes", "No"], extra: true },
  ]) {
    assert.match(err(JSON.parse(await call(bad, "bad"))).error, /No poll was posted\./u, JSON.stringify(bad));
  }
});
