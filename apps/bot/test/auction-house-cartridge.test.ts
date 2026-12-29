import assert from "node:assert/strict";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { looseStruct } from "@tiger/core/schema";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { evaluateStackOffline, extractWorkerSnapshot } from "../../../tools/infra-contract/alchemy-extract.ts";
import { BOT_RETAINED_MIGRATION_STUBS, botContractRootFiles } from "../../../tools/infra-contract/check.ts";
import { formatFindings, verifyWorkerBindings } from "../../../tools/infra-contract/model.ts";
import { createProgramForConfig, extractConsumerContract } from "../../../tools/infra-contract/ts-extract.ts";
import BotStack from "../alchemy.run.ts";
import {
  AUCTION_HOUSE_BINDING_NAMES,
  auctionHouseInheritedBindings,
  auctionHouseSecretNames,
} from "../cartridges/auction-house.infra.ts";
import { PRODUCTION_SECRET_NAMES } from "../production-secrets.ts";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { handleAhCommand } from "../src/ah-commands.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { DISABLED } from "../src/capabilities/auction.ts";
import { AuctionHouseOff } from "../src/cartridges/auction-house/off.ts";
import { AuctionHouse } from "../src/cartridges/auction-house/service.ts";
import type { CommandContext, CommandInput } from "../src/command-context.ts";
import { botOperationLayer, type BotOperation } from "../src/operation-layer.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { quietStack } from "./quiet-stack.ts";
import { runLayer } from "./run-effect.ts";

const runTool = (
  layer: Layer.Layer<BotOperation>,
  tool: { readonly run: (args: string, call?: { readonly id: string }) => Effect.Effect<string, Error, BotOperation> },
  args: string,
  id: string,
): Promise<string> =>
  runLayer(layer, Effect.orDie(tool.run(args, { id })));

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const NOW = "2026-12-07T15:30:00.000Z";

const SYNCED = "2026-12-07T15:00:00.000Z";

const MEMBER = fixtureId("member.m07");

const TITANS = 13510;

const GROMSBLOOD = 8846;

const SECRETS = {
  BLIZZARD_CLIENT_ID: "synthetic-blizzard-client-id",
  BLIZZARD_CLIENT_SECRET: "synthetic-blizzard-client-secret",
} as const;

const decodeCommandReply = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.Literal(4),
  data: Schema.Struct({ content: Schema.String }),
}));

const decodeToolApi = Schema.decodeUnknownSync(Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
}));

const decodeAhToolReply = Schema.decodeUnknownSync(looseStruct({
  status: Schema.String,
  message: Schema.optional(Schema.String),
  text: Schema.String,
}));

function countingBucket() {
  const bucket = new MemoryAuctionBucket();
  let calls = 0;

  return {
    bucket,
    tracked: {
      get: async (key: string, options?: { range: { offset: number; length: number } }) => {
        calls += 1;

        return bucket.get(key, options);
      },
      put: async (key: string, value: Uint8Array) => {
        calls += 1;

        return bucket.put(key, value);
      },
      list: async (options: { prefix: string; limit: number }) => {
        calls += 1;

        return bucket.list(options);
      },
      delete: async (keys: string[]) => {
        calls += 1;

        return bucket.delete(keys);
      },
    },
    calls: () => calls,
  };
}

function createHarness(mode: "live" | "off") {
  const stack = quietStack();
  const r2 = countingBucket();
  let outboundCalls = 0;

  r2.bucket.objects.set("v1/current", {
    data: gzipSync(JSON.stringify([
      [TITANS, "commodity", 124_500, 131_000, 48, 9, SYNCED, SYNCED],
      [GROMSBLOOD, "commodity", 2_150, 2_300, 300, 12, SYNCED, SYNCED],
    ])),
    uploaded: new Date(SYNCED),
  });

  stack.database.prepare("UPDATE ah_sync_state SET last_synced_at = ?, snapshot_version = ? WHERE id = 1").run(SYNCED, "v1");
  stack.database.prepare("INSERT INTO addon_recipe_reagents (recipe_id, profession, recipe_name, item_name, reagents, observed_at, member_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(17635, "alchemy", "Flask of the Titans", "Flask of the Titans", JSON.stringify([{ item_id: GROMSBLOOD, name: "Gromsblood", count: 30 }]), 1_795_651_200, "900000000000000001");

  const env = {
    ...stack.env,
    ...SECRETS,
    BLIZZARD_FOREVER_AH_ID: "222",
    AH_FILES: r2.tracked,
  };

  const layer: Layer.Layer<BotOperation> = mode === "off"
    ? Layer.merge(botOperationLayer(env), AuctionHouseOff)
    : botOperationLayer(env);

  const outboundTransport: typeof fetch = async input => {
    outboundCalls += 1;
    const url = new URL(String(input));

    if (url.host === "www.wowhead.com" && url.pathname === "/forever/search/suggestions-template") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const ids = new Map([["flask of the titans", TITANS], ["gromsblood", GROMSBLOOD]]);
      const id = ids.get(q);

      return Response.json({ results: id === undefined ? [] : [{ type: 3, id, name: url.searchParams.get("q") ?? "" }] });
    }

    if (url.href === "https://oauth.battle.net/token") {
      return Response.json({ access_token: "synthetic-token", expires_in: 3600 });
    }

    if (url.host === "us.api.blizzard.com" && url.pathname.endsWith("/index")) {
      return Response.json({ auctions: [{ id: 222, name: "Horde Auction House" }] });
    }

    if (url.host === "us.api.blizzard.com" && url.pathname.includes("/222")) {
      return Response.json({ auctions: [{ id: 1, item: { id: TITANS }, quantity: 10, unit_price: 120_000 }] });
    }

    throw new Error(`Unexpected outbound request: ${url.href}`);
  };

  return {
    stack,
    env,
    layer,
    r2,
    outboundTransport,
    outboundCalls: () => outboundCalls,
    close: () => stack.close(),
  };
}

test("AuctionHouseOff returns typed disabled responses and no-op maintenance with zero R2 or Blizzard calls while core bot operations keep working", async t => {
  const h = createHarness("off");
  t.after(() => h.close());

  const directPrice = await runLayer(
    AuctionHouseOff,
    Effect.flatMap(AuctionHouse, service => service.readPrice(h.env, h.outboundTransport, "Flask of the Titans", { now: NOW })),
  );

  assert.deepEqual(directPrice, DISABLED);

  const directCraft = await runLayer(
    AuctionHouseOff,
    Effect.flatMap(AuctionHouse, service => service.readCraftCost(h.env, h.outboundTransport, "Flask of the Titans", 2, NOW)),
  );

  assert.deepEqual(directCraft, DISABLED);

  await runLayer(
    AuctionHouseOff,
    Effect.flatMap(AuctionHouse, service => service.runMaintenance(h.env, NOW, h.outboundTransport, () => Date.parse(NOW))),
  );

  const offTools = await runLayer(
    AuctionHouseOff,
    Effect.flatMap(AuctionHouse, service => service.buildTools(h.env, h.outboundTransport, NOW)),
  );

  assert.deepEqual(offTools.map(tool => tool.definition.function.name), ["ah_price", "craft_cost", "craft_profit"]);

  const [priceTool, craftTool, profitTool] = offTools;
  assert.ok(priceTool && craftTool && profitTool);

  for (const [tool, args] of [
    [priceTool, JSON.stringify({ item: "Flask of the Titans", history: "7d" })],
    [craftTool, JSON.stringify({ recipe: "Flask of the Titans", count: 2 })],
    [profitTool, JSON.stringify({ sellAs: "auction" })],
  ] as const) {
    const reply = decodeAhToolReply(JSON.parse(await runTool(h.layer, tool, args, "off-call")));

    assert.equal(reply.status, "disabled");
    assert.equal(reply.message, DISABLED.message);
    assert.equal(reply.text, DISABLED.message);
  }

  assert.deepEqual(
    JSON.parse(await runTool(h.layer, priceTool, "[]", "off-bad")),
    { error: "The arguments must be a JSON object." },
  );

  const ctx: CommandContext = {
    env: h.env,
    context: { waitUntil() {} },
    transport: withDiscordGlobalLimit(h.outboundTransport, createDiscordGlobalLimit()),
    now: NOW,
  };

  const ahInput = (values: readonly (readonly [string, string | number])[]): CommandInput => ({
    id: "1",
    actorId: MEMBER,
    token: "tok",
    channelId: null,
    name: "ah",
    path: ["ah"],
    values: new Map(values),
    users: {},
  });

  const priceCmd = await runLayer(h.layer, handleAhCommand(ahInput([["item", "Flask of the Titans"]]), ctx));
  assert.equal(decodeCommandReply(await priceCmd?.json()).data.content, DISABLED.message);

  const craftCmd = await runLayer(h.layer, handleAhCommand(ahInput([["item", "Flask of the Titans"], ["mode", "craft"]]), ctx));
  assert.equal(decodeCommandReply(await craftCmd?.json()).data.content, DISABLED.message);

  const channel = h.stack.sim.openDm(MEMBER);
  const runId = h.stack.sim.say(channel, MEMBER, "hello");
  await h.stack.hook(runId, channel, MEMBER, "hello", null, true);
  h.stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?")
    .run(new Date(Date.now() + 60_000).toISOString(), runId);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1,
    requester: MEMBER,
    guild: GUILD_ID,
    channel,
    dm: true,
    run: runId,
    exp: Math.floor(Date.now() / 1_000) + RUN_TOKEN_SECONDS,
  });

  const callTool = async (toolName: string, args: Readonly<Record<string, string>>) => {
    const request = new Request(`https://tools.test/agent-tools/read/${toolName}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId: `call-${toolName}`, arguments: JSON.stringify(args) }),
    });

    const program = await prepareAgentTool(
      request,
      h.env,
      withDiscordGlobalLimit(h.stack.transport, createDiscordGlobalLimit()),
      new Date().toISOString(),
    );

    const response = await runLayer(h.layer, program);

    return { status: response.status, body: decodeToolApi(await response.json()) };
  };

  const coreResult = await callTool("guild_facts", { topic: "roster" });
  assert.equal(coreResult.status, 200);
  assert.equal(coreResult.body.isError, false);

  const ahResult = await callTool("ah_price", { item: "Flask of the Titans" });
  assert.equal(ahResult.status, 200);
  assert.equal(ahResult.body.isError, false);
  assert.equal(decodeAhToolReply(JSON.parse(ahResult.body.text)).status, "disabled");

  assert.equal(h.r2.calls(), 0);
  assert.equal(h.outboundCalls(), 0);
});

test("botOperationLayer wires AuctionHouseOff automatically when Blizzard credentials are omitted or blank", async t => {
  const h = createHarness("live");
  t.after(() => h.close());

  h.stack.database.exec("DROP TABLE ah_sync_state");

  const { BLIZZARD_CLIENT_ID: _id, BLIZZARD_CLIENT_SECRET: _secret, ...unconfiguredEnv } = h.env;

  for (const variant of [unconfiguredEnv, { ...unconfiguredEnv, BLIZZARD_CLIENT_ID: "   ", BLIZZARD_CLIENT_SECRET: "   " }]) {
    const offLayer = botOperationLayer(variant);

    const price = await runLayer(
      offLayer,
      Effect.flatMap(AuctionHouse, service => service.readPrice(h.env, h.outboundTransport, TITANS, { now: NOW })),
    );

    assert.deepEqual(price, DISABLED);

    const craft = await runLayer(
      offLayer,
      Effect.flatMap(AuctionHouse, service => service.readCraftCost(h.env, h.outboundTransport, "Flask of the Titans", 1, NOW)),
    );

    assert.deepEqual(craft, DISABLED);

    await runLayer(
      offLayer,
      Effect.flatMap(AuctionHouse, service => service.runMaintenance(h.env, NOW, h.outboundTransport, () => Date.parse(NOW))),
    );

    const tools = await runLayer(
      offLayer,
      Effect.flatMap(AuctionHouse, service => service.buildTools(h.env, h.outboundTransport, NOW)),
    );

    const first = tools[0];
    assert.ok(first !== undefined);
    const reply = decodeAhToolReply(JSON.parse(await runTool(offLayer, first, JSON.stringify({ item: String(TITANS) }), "off-auto")));
    assert.equal(reply.status, "disabled");
  }

  assert.equal(h.r2.calls(), 0);
  assert.equal(h.outboundCalls(), 0);
});

test("AuctionHouseLive delegates price reads, craft costs, agent tools, and maintenance sync", async t => {
  const h = createHarness("live");
  t.after(() => h.close());

  const price = await runLayer(
    h.layer,
    Effect.flatMap(AuctionHouse, service => service.readPrice(h.env, h.outboundTransport, "Flask of the Titans", { now: NOW })),
  );

  assert.equal(price.status, "ok");
  assert.equal(price.minPrice, 124_500);

  const craft = await runLayer(
    h.layer,
    Effect.flatMap(AuctionHouse, service => service.readCraftCost(h.env, h.outboundTransport, "Flask of the Titans", 1, NOW)),
  );

  assert.equal(craft.status, "ok");
  assert.equal(craft.reagentCost, 64_500);

  const tools = await runLayer(
    h.layer,
    Effect.flatMap(AuctionHouse, service => service.buildTools(h.env, h.outboundTransport, NOW)),
  );

  assert.deepEqual(tools.map(tool => tool.definition.function.name), ["ah_price", "craft_cost", "craft_profit"]);
  const [priceTool] = tools;
  assert.ok(priceTool !== undefined);
  const liveReply = decodeAhToolReply(JSON.parse(await runTool(h.layer, priceTool, JSON.stringify({ item: String(TITANS) }), "live-call")));
  assert.equal(liveReply.status, "ok");
  assert.match(liveReply.text, /12g 45s/u);

  const nextHour = "2026-12-07T16:00:00.000Z";
  h.stack.database.prepare("UPDATE ah_sync_state SET snapshot_version = NULL, last_slot = 0 WHERE id = 1").run();
  await runLayer(
    h.layer,
    Effect.flatMap(AuctionHouse, service => service.runMaintenance(h.env, nextHour, h.outboundTransport, () => Date.parse(nextHour))),
  );

  const row = h.stack.database.prepare("SELECT last_synced_at FROM ah_sync_state WHERE id = 1").get();
  assert.equal(row?.["last_synced_at"], nextHour);
  assert.ok(h.r2.calls() > 0);
  assert.ok(h.outboundCalls() > 0);
});

test("removing Auction House infrastructure bindings drops only its optional credentials and leaves core bindings intact", async () => {
  assert.deepEqual(AUCTION_HOUSE_BINDING_NAMES, ["BLIZZARD_CLIENT_ID", "BLIZZARD_CLIENT_SECRET"]);
  assert.deepEqual(auctionHouseSecretNames({}), []);
  assert.deepEqual(auctionHouseSecretNames({ TIGER_TEAM_BLIZZARD_AH: "1" }), AUCTION_HOUSE_BINDING_NAMES);
  assert.deepEqual(auctionHouseInheritedBindings({}), []);
  assert.deepEqual(auctionHouseInheritedBindings({ TIGER_TEAM_BLIZZARD_AH: "1" }), [
    { type: "inherit", name: "BLIZZARD_CLIENT_ID" },
    { type: "inherit", name: "BLIZZARD_CLIENT_SECRET" },
  ]);

  const enabledStack = await evaluateStackOffline(BotStack, {
    stage: "prod",
    processEnv: { TIGER_TEAM_BLIZZARD_AH: "1" },
  });

  const disabledStack = await evaluateStackOffline(BotStack, {
    stage: "prod",
    processEnv: {},
  });

  const enabledBot = extractWorkerSnapshot(enabledStack, "Bot", "bot");
  const disabledBot = extractWorkerSnapshot(disabledStack, "Bot", "bot");

  const removedNames = [...enabledBot.bindings.keys()].filter(name => !disabledBot.bindings.has(name)).toSorted();
  const addedNames = [...disabledBot.bindings.keys()].filter(name => !enabledBot.bindings.has(name)).toSorted();

  assert.deepEqual(removedNames, ["BLIZZARD_CLIENT_ID", "BLIZZARD_CLIENT_SECRET"]);
  assert.deepEqual(addedNames, []);

  assert.equal(disabledBot.bindings.get("DB")?.kind, "d1");
  assert.equal(disabledBot.bindings.get("FILES")?.kind, "r2_bucket");
  assert.equal(disabledBot.bindings.get("AH_FILES")?.kind, "r2_bucket");
  assert.equal(disabledBot.bindings.get("CRAFT_FILES")?.kind, "r2_bucket");
  assert.equal(disabledBot.bindings.get("TICK_STATE")?.kind, "r2_bucket");
  assert.equal(disabledBot.bindings.get("JOBS")?.kind, "queue");
  assert.equal(disabledBot.bindings.get("JOBS_DLQ_NAME")?.kind, "text");
  assert.equal(disabledBot.bindings.get("EVENT_OBJECT")?.kind, "durable_object_namespace");

  for (const secretName of PRODUCTION_SECRET_NAMES) {
    assert.equal(disabledBot.bindings.get(secretName)?.kind, "inherit", `core secret ${secretName} must remain inherited`);
  }

  const program = createProgramForConfig(
    path.join(REPO_ROOT, "tools/infra-contract/tsconfig.json"),
    botContractRootFiles(REPO_ROOT),
  );

  const botConsumer = extractConsumerContract(program, {
    envFilePath: path.join(REPO_ROOT, "apps/bot/src/index.ts"),
    envTypeName: "Env",
    entryFilePath: path.join(REPO_ROOT, "apps/bot/src/main.ts"),
  });

  const findings = verifyWorkerBindings({
    snapshot: disabledBot,
    consumer: botConsumer,
    allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
    stageKindOverrides: new Map([["AI", ["ai"]]]),
  });

  assert.deepEqual(findings, [], formatFindings(findings));
});
