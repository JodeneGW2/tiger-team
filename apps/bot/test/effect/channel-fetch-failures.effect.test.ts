import { BOT_ENV_DEFAULTS } from "../bot-env-defaults.ts";
import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../../prod-vars.ts";
import { CHANNEL_READ_FAILED, ChannelSession, channelSession, readChannelContext, type ChannelReads } from "../../src/capabilities/channel-reads.ts";
import { runEffect } from "../../src/capabilities/contract.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { channelContextTools } from "../../src/channel-context.ts";
import type { Env } from "../../src/index.ts";
import { botOperationLayer } from "../../src/operation-layer.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { MemoryAuctionBucket } from "../auction-bucket.ts";
import { singleChannelRead } from "../channel-read-fixture.ts";
import { withFakeOperation } from "../run-effect.ts";

const NOW = "2026-10-17T19:00:00.000Z";

const MEMBER = "400000000000000001";

const CHANNEL = "300000000000000001";

const REQUEST = "900000000000000001";

const BOT = "100000000000000001";

function runContextTool(transport: typeof fetch, args: string) {
  return Effect.acquireRelease(
    Effect.sync(() => openMigratedDatabase()),
    ({ database }) => Effect.sync(() => database.close()),
  ).pipe(
    Effect.flatMap(({ database, d1 }) => {
      const env: Env = {
        ...BOT_ENV_DEFAULTS,
        AH_FILES: new MemoryAuctionBucket(),
        ...PROD_VARS,
        DB: d1,
        DISCORD_BOT_TOKEN: "synthetic-token",
        DISCORD_PUBLIC_KEY: "test",
        DISCORD_CLIENT_SECRET: "test",
        DISCORD_APPLICATION_ID: BOT,
        FORM_SECRET: "synthetic-form-secret",
        PUBLIC_SITE_ORIGIN: "https://context.test",
        ASSETS: { async fetch() { return new Response(null, { status: 404 }); } },
        FILES: { async get() { return null; } },
        JOBS: { async send() {} },
        JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
        AI: { async run() { return { response: "ready" }; } },
      };

      database.prepare("INSERT INTO members(id, display_name, rank, joined_at) VALUES (?, 'Member', 'member', ?)").run(MEMBER, NOW);
      database.prepare("INSERT INTO bot_requests(message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state) VALUES (?, ?, 'Member', ?, 'What did we decide?', ?, '2026-10-17', 'received')").run(REQUEST, MEMBER, CHANNEL, NOW);

      const [tool] = channelContextTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), REQUEST, MEMBER);
      assert.ok(tool);

      return tool.run(args, { id: "fetch-call-1" }).pipe(Effect.provide(botOperationLayer(env)));
    }),
  );
}

function readableTransport(onFetch: (path: string) => Response): typeof fetch {
  const guild = PROD_VARS.DISCORD_GUILD_ID;

  return async (input, init) => {
    const url = new URL(new Request(input, init).url);
    const path = url.pathname.replace(/^\/api\/v10/u, "");

    if (path === "/users/@me") return Response.json({ id: BOT });

    if (path === `/guilds/${guild}`) return Response.json({ id: guild, owner_id: MEMBER });

    if (path === `/guilds/${guild}/roles`) return Response.json([{ id: guild, name: "@everyone", position: 0, permissions: "66560", managed: false }]);

    if (path === `/guilds/${guild}/channels`) return Response.json([{ id: CHANNEL, guild_id: guild, type: 0, name: "general", permission_overwrites: [] }]);

    if (path === `/guilds/${guild}/members/${MEMBER}`) return Response.json({ user: { id: MEMBER, username: "Member" }, roles: [] });

    if (path === `/guilds/${guild}/members/${BOT}`) return Response.json({ user: { id: BOT, username: "Bot" }, roles: [] });

    if (path === `/channels/${CHANNEL}`) return Response.json({ id: CHANNEL, guild_id: guild, type: 0, permission_overwrites: [] });

    return onFetch(path);
  };
}

function sessionServices(fetch: ChannelReads["fetch"]) {
  const session = channelSession({
    anchor: () => Effect.succeed({ channelId: CHANNEL, referenceId: null }),
    canRead: () => Effect.succeed(true),
    fetch,
  }, singleChannelRead());

  return Context.make(ChannelSession, { ...session, callId: "call-1" });
}

it.effect("channelContextTools maps recent-message HTTP 503, search HTTP 503, invalid JSON, invalid schema, and HTTP 202 to safe replies", () =>
  Effect.scoped(Effect.gen(function* () {
    const fetchedPaths: string[] = [];

    const recent503 = yield* runContextTool(
      readableTransport(path => {
        fetchedPaths.push(path);

        return new Response('{"message":"unavailable"}', { status: 503 });
      }),
      "{}",
    );

    assert.deepEqual(JSON.parse(recent503), { error: CHANNEL_READ_FAILED });

    const search503 = yield* runContextTool(
      readableTransport(path => {
        fetchedPaths.push(path);

        return new Response('{"message":"unavailable"}', { status: 503 });
      }),
      JSON.stringify({ query: "loot" }),
    );

    assert.deepEqual(JSON.parse(search503), { error: CHANNEL_READ_FAILED });

    const invalidJson = yield* runContextTool(
      readableTransport(path => {
        fetchedPaths.push(path);

        return new Response("{bad-json", { status: 200 });
      }),
      JSON.stringify({ query: "loot" }),
    );

    assert.deepEqual(JSON.parse(invalidJson), { error: CHANNEL_READ_FAILED });

    const invalidSchema = yield* runContextTool(
      readableTransport(path => {
        fetchedPaths.push(path);

        return Response.json({ messages: "wrong-shape" });
      }),
      JSON.stringify({ query: "loot" }),
    );

    assert.deepEqual(JSON.parse(invalidSchema), { error: CHANNEL_READ_FAILED });

    const indexing202 = yield* runContextTool(
      readableTransport(path => {
        fetchedPaths.push(path);

        return new Response('{"message":"indexing"}', { status: 202 });
      }),
      JSON.stringify({ query: "loot" }),
    );

    assert.deepEqual(JSON.parse(indexing202), { error: "Discord is preparing the message search index. Try again later." });
    assert.equal(fetchedPaths.length, 5);
  })));

it.effect("ChannelReads.fetch lets unrelated defects escape instead of returning CHANNEL_READ_FAILED", () =>
  withFakeOperation(Effect.gen(function* () {
    const defect = new Error("unexpected fetch bug");
    const exit = yield* Effect.exit(runEffect(readChannelContext, {}, sessionServices(() => Effect.die(defect))));

    assert.ok(Exit.isFailure(exit));
    assert.deepEqual(Cause.findDefect(exit.cause), Result.succeed(defect));
  })));

it.effect("ChannelReads.fetch re-fails direct LeaseLost, wrapped LeaseLost, and lets interruption escape", () =>
  withFakeOperation(Effect.gen(function* () {
    const directLost = new LeaseLost("direct lease lost");
    const directExit = yield* Effect.exit(runEffect(readChannelContext, {}, sessionServices(() => Effect.fail(directLost))));

    assert.ok(Exit.isFailure(directExit));
    assert.deepEqual(Cause.findErrorOption(directExit.cause), Option.some(directLost));

    const wrappedLost = new LeaseLost("wrapped lease lost");
    const wrappedError = new D1Failed({ operation: "channel-context.fetch", cause: wrappedLost });
    const wrappedExit = yield* Effect.exit(runEffect(readChannelContext, {}, sessionServices(() => Effect.fail(wrappedError))));

    assert.ok(Exit.isFailure(wrappedExit));
    assert.deepEqual(Cause.findErrorOption(wrappedExit.cause), Option.some(wrappedError));

    const interruptedExit = yield* Effect.exit(runEffect(readChannelContext, {}, sessionServices(() => Effect.interrupt)));

    assert.ok(Exit.isFailure(interruptedExit));
    assert.ok(Cause.hasInterruptsOnly(interruptedExit.cause));
  })));
