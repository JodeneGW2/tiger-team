import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { auctionHouseTools } from "../src/cartridges/auction-house/runtime.ts";
import { foreverNewsTool } from "../src/agent-forever-news.ts";
import { run, type WithDb, runPrepared, runPure, withTestStores } from "./run-effect.ts";
import { characterTools } from "../src/agent-parity-characters.ts";
import { handleAhCommand } from "../src/ah-commands.ts";
import { readAhPrice, readCraftCost } from "../src/auction-house.ts";
import type { BlizzardAhEnv } from "../src/blizzard-ah-client.ts";
import { BackgroundJobError } from "../src/background-failures.ts";
import { runAuctionHouseSync } from "../src/blizzard-ah-client.ts";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import type { CommandComponentInput, CommandContext, CommandInput } from "../src/command-context.ts";
import { findNewsRole, prepareNewsComponent, newsButtonId, NEWS_ROLE_NAME } from "../src/forever-news-role.ts";
import { dayItems, ensureDayThread, newsSummaryDue, runForeverNewsSummary, type NewsPayload } from "../src/forever-news-run.ts";
import { newsDayOf } from "../src/forever-news-rules.ts";
import { chooseProvider, lookupGif, reserveProviderCall } from "../src/gif.ts";
import worker, { type Env } from "../src/index.ts";
import { lookTools } from "../src/look-tools.ts";
import { adoptForward, NO_INTAKE } from "../src/outside-content.ts";
import { runPatchbot } from "../src/patchbot-jobs.ts";
import { reactTools } from "../src/react-tools.ts";
import { createWebSearch, readWebSource, type WebResearchEnv } from "../src/web-research.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { dayItems as fixtureDayItems, NEWS_ROLE } from "./forever-news-fixture.ts";
import { changesEntry, changesPage, feed, feedItem, icyList, icyPost, PATCHBOT_CHANNEL, patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools, effectToolsIn } from "./bound-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";

const NOW = "2026-12-07T15:30:00.000Z";

const SYNCED = "2026-12-07T15:00:00.000Z";

const MEMBER = "400000000000000001";

const BOT = "100000000000000001";

const GUILD = "200000000000000001";

const CHANNEL = "300000000000000001";

const SECRET = "test-form-secret-at-least-32-characters";

const AH_SECRETS = { BLIZZARD_CLIENT_ID: "client-id-fixture", BLIZZARD_CLIENT_SECRET: "client-secret-fixture" } as const;

function makeWorkerEnv(d1: D1Database, bucket: MemoryAuctionBucket): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: bucket,
    DB: d1,
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "00".repeat(32),
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_GUILD_ID: GUILD,
    DISCORD_BOT_TOKEN: "local-test-token",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000002",
    DISCORD_RAID_CHANNEL_ID: "300000000000000002",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000002",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000002",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_PATCHBOT_CHANNEL_ID: PATCHBOT_CHANNEL,
    FILES: { async get() { return null; } },
    FORM_SECRET: SECRET,
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { return {}; } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
    ...AH_SECRETS,
  };
}

function makeCommandContext(env: CommandContext["env"], transport: typeof fetch, now: string): CommandContext {
  return {
    env,
    context: { waitUntil() {} },
    transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
    now,
  };
}

function ahTransport(): typeof fetch {
  return async input => {
    const url = new URL(String(input));

    if (url.pathname === "/forever/search/suggestions-template") {
      return Response.json({ results: [{ type: 3, id: 13510, name: "Flask of the Titans" }] });
    }

    return new Response(null, { status: 404 });
  };
}

function blizzardTransport(): typeof fetch {
  return async input => {
    const url = String(input);

    if (url === "https://oauth.battle.net/token") return Response.json({ access_token: "tok", expires_in: 86_400 });

    if (url.includes("/index?")) return Response.json({ auctions: [{ id: 222, name: "Horde Auction House" }] });

    if (url.includes("/222/commodities?")) return new Response(null, { status: 404 });

    return Response.json(
      { auctions: [{ item: { id: 13510 }, quantity: 2, buyout: 2000 }] },
      { headers: { "last-modified": "Sun, 07 Dec 2026 14:00:00 GMT" } },
    );
  };
}

function seedAh(database: ReturnType<typeof openMigratedDatabase>["database"]): MemoryAuctionBucket {
  const bucket = new MemoryAuctionBucket();

  bucket.objects.set("v1/current", {
    data: gzipSync(JSON.stringify([
      [13510, "commodity", 1000, 1000, 5, 1, SYNCED, SYNCED],
      [8846, "commodity", 100, 100, 50, 2, SYNCED, SYNCED],
    ])),
    uploaded: new Date(SYNCED),
  });

  database.prepare("UPDATE ah_sync_state SET last_synced_at = ?, snapshot_version = ? WHERE id = 1").run(SYNCED, "v1");
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Alpha', 'member', ?)").run(MEMBER, NOW);
  database.prepare("INSERT INTO addon_recipe_reagents (recipe_id, profession, recipe_name, item_name, reagents, observed_at, member_id) VALUES (17635, 'alchemy', 'Flask of the Titans', 'Flask of the Titans', ?, 1795651200, ?)")
    .run(JSON.stringify([{ item_id: 8846, name: "Gromsblood", count: 30 }]), MEMBER);

  return bucket;
}

function makeForwardFixture(database: ReturnType<typeof openMigratedDatabase>["database"]) {
  const t = Date.parse("2026-10-22T16:31:00.000Z");
  const idAt = (ms: number) => String((BigInt(ms) - 1_420_070_400_000n) << 22n);
  const reqId = idAt(t);
  const prevId = idAt(t - 5_000);

  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Alpha', ?, 'hi', ?, '2026-10-22')")
    .run(reqId, MEMBER, CHANNEL, new Date(t).toISOString());

  const transport: typeof fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace("/api/v10", "");

    if (path === `/guilds/${GUILD}/roles`) return Response.json([{ id: GUILD, name: "@everyone", managed: false, position: 0, permissions: "66560" }]);

    if (path === "/users/@me") return Response.json({ id: BOT });

    if (path === `/guilds/${GUILD}`) return Response.json({ id: GUILD, owner_id: "400000000000000099" });

    if (path === `/guilds/${GUILD}/channels`) return Response.json([{ id: CHANNEL, type: 0, guild_id: GUILD, name: "general", permission_overwrites: [] }]);

    if (path.includes("/members/")) return Response.json({ user: { id: path.endsWith(BOT) ? BOT : MEMBER }, roles: [] });

    if (path === `/channels/${CHANNEL}`) return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD, parent_id: null, permission_overwrites: [] });

    if (path === `/channels/${CHANNEL}/messages`) {
      return Response.json([{
        id: prevId,
        channel_id: CHANNEL,
        type: 0,
        author: { id: MEMBER, username: "Alpha" },
        content: "",
        attachments: [],
        embeds: [],
        timestamp: new Date(t - 5_000).toISOString(),
        edited_timestamp: null,
        message_reference: { type: 1, message_id: "500000000000000001", channel_id: "300000000000000009" },
        message_snapshots: [{ message: { content: "hi", attachments: [], embeds: [] } }],
      }]);
    }

    return new Response(null, { status: 404 });
  };

  return { reqId, prevId, transport };
}

const cmd = (actorId: string, name: string, values: ReadonlyMap<string, string | number | boolean>): CommandInput => ({
  id: "i1", actorId, token: "t", channelId: CHANNEL, name, path: [], values, users: {},
});

async function seededPatchbot(t: TestContext) {
  const pf = patchbotFixture();
  t.after(() => { pf.close(); });
  await pf.setFeed(feed(feedItem(1001, "Forever", "2026-10-03T22:10:00Z", "Hotfix 1")));
  await pf.setFeed(icyList(icyPost(2001)), 200, "icy-veins");
  await pf.setFeed(changesPage(changesEntry("hotfix-2026-10-03", "2026-10-03", "Hotfix")), 200, "foreverchanges");

  return pf;
}

function newsTransport(fallback: typeof fetch): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname.replace("/api/v10", "");

    if (path.endsWith("/roles") && req.method === "GET") return Response.json([{ id: NEWS_ROLE, name: NEWS_ROLE_NAME }]);

    if (path.includes("/members/") && req.method === "GET") return Response.json({ roles: [] });

    if (path.includes("/members/") && req.method === "PUT") return new Response(null, { status: 204 });

    return fallback(req);
  };
}

function makeWebEnv(d1: D1Database): WithDb<WebResearchEnv> {
  return {
    DB: d1,
    WEB_SEARCH_GATEWAY_NAME: "gw",
    AI: { async websearch() { return Response.json({ items: [{ title: "Guide", url: "https://www.wowhead.com/forever/guide/test", description: "Desc" }] }); } },
  };
}

test("U50 checks runtime counts for early exits, tool bindings, active calls and worker.scheduled", async t => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const bucket = seedAh(database);
  const tracker = trackAllStores(t);

  const checkOpens = (expected: number) => {
    tracker.assertOpens(expected, "runtime opens");
    tracker.reset();
  };

  const transport = ahTransport();
  const fullEnv = makeWorkerEnv(d1, bucket);
  const ctx = makeCommandContext(fullEnv, transport, NOW);

  const disabledAhProgram = readAhPrice({ AH_FILES: bucket }, transport, 13510, { now: NOW });
  assert.equal(Exit.isExit(disabledAhProgram), true, "readAhPrice disabled");
  const disabledAhCounted = countD1(d1);
  assert.deepEqual((await disabledAhCounted.measure(() => run(disabledAhCounted, disabledAhProgram))).counts, { statements: 0, batches: 0 }, "readAhPrice disabled");
  const otherAhProgram = handleAhCommand(cmd(MEMBER, "raid", new Map()), ctx);
  assert.equal(Exit.isExit(otherAhProgram), true, "handleAhCommand other");
  const otherAhMeasured = await disabledAhCounted.measure(() => run(disabledAhCounted, otherAhProgram));
  assert.equal(otherAhMeasured.value, null);
  assert.deepEqual(otherAhMeasured.counts, { statements: 0, batches: 0 }, "handleAhCommand other");
  checkOpens(0);
  const skippedAh = runAuctionHouseSync({ AH_FILES: bucket }, "2026-12-07T14:00:00Z", blizzardTransport());
  assert.equal(Exit.isExit(skippedAh), true, "runAuctionHouseSync disabled");
  assert.deepEqual((await disabledAhCounted.measure(() => run(disabledAhCounted, skippedAh))).counts, { statements: 0, batches: 0 }, "runAuctionHouseSync disabled");
  checkOpens(0);
  const emptyPatch = runPatchbot({ DISCORD_APPLICATION_ID: BOT, DISCORD_GUILD_ID: GUILD, DISCORD_BOT_TOKEN: "tok", DISCORD_PATCHBOT_CHANNEL_ID: "" }, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()));
  assert.equal(Exit.isExit(emptyPatch), true, "runPatchbot empty");
  assert.deepEqual((await disabledAhCounted.measure(() => run(disabledAhCounted, emptyPatch))).counts, { statements: 0, batches: 0 }, "runPatchbot empty");
  const invalidPatch = runPatchbot({ DISCORD_APPLICATION_ID: BOT, DISCORD_GUILD_ID: GUILD, DISCORD_BOT_TOKEN: "tok", DISCORD_PATCHBOT_CHANNEL_ID: "bad" }, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()));
  assert.equal(Exit.isExit(invalidPatch), true, "runPatchbot invalid");
  disabledAhCounted.reset();
  await assert.rejects(() => run(disabledAhCounted, invalidPatch), /invalid/u);
  assert.deepEqual(disabledAhCounted.counts(), { statements: 0, batches: 0 }, "runPatchbot invalid");

  const badComponent: CommandComponentInput = { id: "i", type: 3, actorId: MEMBER, token: "t", channelId: PATCHBOT_CHANNEL, customId: "bad", values: new Map(), selectedValues: [], messageId: "1" };
  const newsCounted = countD1(d1);
  const forgedNewsProgram = await prepareNewsComponent(badComponent, { env: fullEnv, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: NOW });
  assert.ok(Exit.isExit(forgedNewsProgram), "handleNewsComponent forged");
  const forgedNews = await newsCounted.measure(() => run(newsCounted, forgedNewsProgram));
  assert.equal(forgedNews.value, null);
  assert.deepEqual(forgedNews.counts, { statements: 0, batches: 0 }, "handleNewsComponent forged");
  const noGuildNewsProgram = findNewsRole({ DISCORD_BOT_TOKEN: "tok", DISCORD_GUILD_ID: "" }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW);
  assert.ok(Exit.isExit(noGuildNewsProgram), "findNewsRole no guild");
  const noGuildNews = await newsCounted.measure(() => run(newsCounted, noGuildNewsProgram));
  assert.equal(noGuildNews.value, null);
  assert.deepEqual(noGuildNews.counts, { statements: 0, batches: 0 }, "findNewsRole no guild");

  const webEnv = makeWebEnv(d1);
  assert.equal(createWebSearch({ ...webEnv, WEB_SEARCH_ENABLED: "0" }), null);
  const search = createWebSearch(webEnv);
  assert.ok(search !== null);
  const webCounted = countD1(d1);
  const wclProgram = search({ requestId: "r0", requesterId: MEMBER, question: "warcraftlogs report", now: NOW, timeoutMs: 1_000 }, "forever");
  assert.equal(Exit.isExit(wclProgram) && Exit.isSuccess(wclProgram), true, "webSearch wcl");
  assert.deepEqual((await webCounted.measure(() => run(webCounted, wclProgram))).counts, { statements: 0, batches: 0 }, "webSearch wcl");
  const invalidSourceProgram = readWebSource("r1", "not-a-handle");
  assert.equal(Exit.isExit(invalidSourceProgram) && Exit.isSuccess(invalidSourceProgram), true, "readWebSource invalid");
  const invalidSourceMeasured = await webCounted.measure(() => run(webCounted, invalidSourceProgram));
  assert.equal(invalidSourceMeasured.value, null);
  assert.deepEqual(invalidSourceMeasured.counts, { statements: 0, batches: 0 }, "readWebSource invalid");
  const gifDb = countD1(d1);
  const noGifProgram = lookupGif({ AI: { async run() { return {}; } }, AI_GATEWAY_NAME: "gw" }, transport, { providerSeed: "m1", callKey: "m2", query: "slow clap", now: NOW });
  assert.ok(Exit.isExit(noGifProgram), "lookupGif no key");
  const noGif = await gifDb.measure(() => run(gifDb, noGifProgram));
  assert.equal(noGif.value, null);
  assert.deepEqual(noGif.counts, { statements: 0, batches: 0 });

  checkOpens(0);

  assert.deepEqual((await newsCounted.measure(async () => runPure(effectTools(newsCounted, foreverNewsTool(NOW)).run(JSON.stringify({ date: "tomorrow" }))))).counts, { statements: 0, batches: 0 }, "foreverNewsTool invalid");
  checkOpens(1);
  const ahCount = countD1(d1);
  assert.deepEqual((await ahCount.measure(async () => {
    const [priceTool] = effectTools(ahCount, await run({ DB: ahCount, ...AH_SECRETS }, auctionHouseTools({ AH_FILES: bucket, ...AH_SECRETS }, transport, NOW)));
    assert.ok(priceTool !== undefined);

    return runPure(priceTool.run("[]"));
  })).counts, { statements: 0, batches: 0 }, "ahTools invalid");
  checkOpens(2);

  const craftReply = await run(fullEnv, handleAhCommand(cmd(MEMBER, "ah", new Map([["item", "Flask of the Titans"], ["mode", "craft"]])), ctx));
  assert.ok(craftReply !== null);
  checkOpens(1);

  await withTestStores({ DB: d1, ...AH_SECRETS }, async stores => {
    const [, craftTool] = effectToolsIn(stores, await stores(auctionHouseTools({ AH_FILES: bucket, ...AH_SECRETS }, transport, NOW)));
    assert.ok(craftTool !== undefined);
    await runPure(craftTool.run('{"recipe":"Flask of the Titans"}'));
  });
  checkOpens(1);

  await run({ DB: d1 }, runAuctionHouseSync({ AH_FILES: bucket, ...AH_SECRETS }, "2026-12-07T14:00:00Z", blizzardTransport(), () => Date.parse("2026-12-07T14:00:00Z")));
  checkOpens(1);

  await run(d1, search({ requestId: "r1.1", requesterId: MEMBER, question: "How does camping work?", now: NOW, timeoutMs: 1_000 }, "forever"));
  checkOpens(1);

  const [earlierTool, readSourceTool] = effectTools(d1, lookTools(
    { AI: { async run() { return {}; } }, AI_GATEWAY_NAME: "gw" },
    async () => new Response(null, { status: 404 }),
    NO_INTAKE,
    { requestId: "r1", actorId: MEMBER },
  ));

  assert.ok(earlierTool !== undefined && readSourceTool !== undefined);
  await runPure(readSourceTool.run('{"handle":"web1-1"}', { id: "c1" }));
  checkOpens(1);

  assert.equal(await run(d1, reserveProviderCall("giphy", "gif-1", NOW)), true);
  checkOpens(1);

  const provider = await chooseProvider("gif-seed-1");

  const gifEnv = {
    ...fullEnv,
    GIPHY_API_KEY: provider === "giphy" ? "key-g" : undefined,
    KLIPY_API_KEY: provider === "klipy" ? "key-k" : undefined,
  };

  const gifTools = effectTools(gifEnv, reactTools(gifEnv, {
    requestId: "req-gif-1",
    channelId: CHANNEL,
    memberId: MEMBER,
    messageId: "gif-seed-1",
    now: NOW,
    transport: withDiscordGlobalLimit(async () => Response.json(provider === "giphy" ? { data: [] } : { data: { data: [] } }), createDiscordGlobalLimit()),
    ledger: new PrivacyLedger(),
  }));

  const postGif = gifTools.find(item => item.definition.function.name === "post_gif");
  assert.ok(postGif !== undefined);
  await runPure(postGif.run(JSON.stringify({ phrase: "slow clap" }), { id: "g1" }));
  checkOpens(1);

  const fwd = makeForwardFixture(database);
  await run(d1, adoptForward({ AI: { async run() { return {}; } }, AI_GATEWAY_NAME: "local", DISCORD_APPLICATION_ID: BOT, DISCORD_BOT_TOKEN: "tok", DISCORD_GUILD_ID: GUILD }, withDiscordGlobalLimit(fwd.transport, createDiscordGlobalLimit()), fwd.reqId, MEMBER));
  checkOpens(1);

  const roleTransport = newsTransport(async () => new Response(null, { status: 404 }));
  const btn = await newsButtonId(SECRET);
  assert.ok(await runPrepared(fullEnv, prepareNewsComponent({ ...badComponent, customId: btn }, { env: fullEnv, transport: withDiscordGlobalLimit(roleTransport, createDiscordGlobalLimit()), now: NOW })) !== null);
  checkOpens(1);

  const charTools = effectTools(fullEnv, characterTools(fullEnv, withDiscordGlobalLimit(roleTransport, createDiscordGlobalLimit()), { requester: MEMBER, requestId: "req-char-news", now: NOW }));
  const settingsTool = charTools.find(item => item.definition.function.name === "set_my_settings");
  assert.ok(settingsTool !== undefined);
  await runPure(settingsTool.run(JSON.stringify({ newsPing: "on" }), { id: "cn-1" }));
  checkOpens(1);

  const newsTool = effectTools(d1, foreverNewsTool(NOW));
  await runPure(newsTool.run('{"query":"NPC"}'));
  checkOpens(1);

  const pf = await seededPatchbot(t);
  await run(pf.env, runPatchbot(pf.env, "2026-10-03T22:15:00Z", withDiscordGlobalLimit(pf.transport, createDiscordGlobalLimit())));
  checkOpens(1);

  const noBatchDb: D1Database = { prepare: sql => pf.env.DB.prepare(sql) };

  let batchErr: BackgroundJobError | null = null;

  try {
    await run(noBatchDb, runPatchbot(pf.env, "2026-10-03T23:00:00Z", withDiscordGlobalLimit(pf.transport, createDiscordGlobalLimit())));
  } catch (error) {
    assert.ok(error instanceof BackgroundJobError);
    batchErr = error;
  }

  assert.ok(batchErr !== null);
  assert.strictEqual(batchErr.failure, "patchbot_save:unknown");
  assert.strictEqual(batchErr.message, "patchbot_save: unknown; saved items remain available");
  checkOpens(1);

  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const blizz = blizzardTransport();

  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const parsed = new URL(url);

    if (url.startsWith("https://oauth.battle.net/") || url.includes(".api.blizzard.com/")) return blizz(input, init);

    if (parsed.pathname.endsWith("/commands")) {
      if ((init?.method ?? "GET") === "GET") return Response.json(parsed.pathname.includes("/guilds/") ? [] : structuredClone(COMMAND_DEFINITIONS));

      return Response.json(JSON.parse(String(init?.body)));
    }

    return pf.transport(input, init);
  };

  const schedEnv = makeWorkerEnv(pf.env.DB, new MemoryAuctionBucket());
  const schedAt = "2026-10-04T00:00:00.000Z";
  await worker.scheduled({ scheduledTime: Date.parse(schedAt) }, schedEnv);
  assert.equal(tracker.patch.calls, 1);
  assert.equal(tracker.news.calls, 1);
  assert.equal(tracker.auction.calls, 1);
  assert.equal(tracker.research.calls, 1);
  checkOpens(1);
});

test("U50 paths keep their results", async t => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});

  {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });
    const bucket = seedAh(database);
    const c = countD1(d1);
    const env: WithDb<BlizzardAhEnv> = { DB: c, AH_FILES: bucket, ...AH_SECRETS };
    const transport = ahTransport();

    assert.deepEqual((await c.measure(() => run(c, readAhPrice({ AH_FILES: bucket }, transport, 13510, { now: NOW })))).counts, { statements: 0, batches: 0 });
    const price = await run(c, readAhPrice(env, transport, 13510, { now: NOW }));
    assert.ok(price.status === "ok" && price.minPrice === 1000);
    const craft = await run(c, readCraftCost(env, transport, "Flask of the Titans", 1, NOW));
    assert.ok(craft.status === "ok" && craft.reagentCost === 3000);
    const [priceTool] = effectTools(env, await run(env, auctionHouseTools(env, transport, NOW)));
    assert.ok(priceTool !== undefined);
    assert.match(await runPure(priceTool.run('{"item":13510}')), /Cheapest: 10s/u);

    const ctx = makeCommandContext(makeWorkerEnv(c, bucket), transport, NOW);
    assert.deepEqual((await c.measure(() => run(env, handleAhCommand(cmd(MEMBER, "raid", new Map()), ctx)))).counts, { statements: 0, batches: 0 });
    assert.match(await (await run(env, handleAhCommand(cmd("400000000000000099", "ah", new Map([["item", "Flask of the Titans"]])), ctx)))?.text() ?? "", /for active members/u);
    assert.match(await (await run(env, handleAhCommand(cmd(MEMBER, "ah", new Map([["item", "Flask of the Titans"]])), ctx)))?.text() ?? "", /Cheapest: 10s/u);
    assert.match(await (await run(env, handleAhCommand(cmd(MEMBER, "ah", new Map([["item", "Flask of the Titans"], ["mode", "craft"]])), ctx)))?.text() ?? "", /Reagents total: 30s/u);
  }

  {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });
    const bucket = new MemoryAuctionBucket();
    const c = countD1(d1);
    const blizz = blizzardTransport();
    const at = "2026-12-07T14:00:00Z";
    const clock = () => Date.parse(at);

    assert.deepEqual((await c.measure(() => run(c, runAuctionHouseSync({ AH_FILES: bucket }, at, blizz, clock)))).counts, { statements: 0, batches: 0 });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await run(c, runAuctionHouseSync({ AH_FILES: bucket, ...AH_SECRETS }, at, blizz, clock));
      assert.equal(database.prepare("SELECT auction_house_id FROM ah_sync_state WHERE id = 1").get()?.["auction_house_id"], 222);
    }
  }

  {
    const f = await seededPatchbot(t);
    const c = countD1(f.env.DB);

    assert.deepEqual((await c.measure(() => run(c, runPatchbot({ ...f.env, DISCORD_PATCHBOT_CHANNEL_ID: "" }, "2026-10-03T22:15:00Z", withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()))))).counts, { statements: 0, batches: 0 });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await run(c, runPatchbot(f.env, "2026-10-03T22:15:00Z", withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit())));
      assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM patchbot_items").get()?.["n"], 3);
    }
  }

  {
    const f = patchbotFixture();
    t.after(() => { f.close(); });
    const items = fixtureDayItems().slice(0, 2);
    const summaryNow = "2026-11-07T00:00:00.000Z";
    const day = newsDayOf("2026-11-06T12:00:00.000Z");
    const otherDay = newsDayOf("2026-11-08T12:00:00.000Z");
    f.database.prepare("INSERT INTO forever_news_days (day, thread_id, thread_name, created_at) VALUES (?, '500000000000000001', 'Forever news', '2026-11-06T00:00:00Z')").run(day.day);

    for (const item of items) {
      f.database.prepare("INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'posted', ?)")
        .run(item.id, item.title, item.summary, item.content, item.url, "2026-11-06T15:00:00.000Z", "2026-11-06T15:05:00.000Z");
    }

    const transport = newsTransport(f.transport);

    const discord = {
      channel: PATCHBOT_CHANNEL,
      request: (path: string, payload?: NewsPayload) => Effect.promise(() => transport(`https://discord.com/api/v10${path}`, { method: payload === undefined ? "GET" : "POST", body: payload === undefined ? null : JSON.stringify(payload) })),
      transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
    };

    const c = countD1(f.env.DB);
    assert.equal(await run(c, ensureDayThread(f.env, discord, day, summaryNow)), "500000000000000001");
    assert.equal((await run(c, dayItems(day))).length, items.length);
    assert.equal(await run(c, newsSummaryDue(summaryNow)), true);
    assert.equal(await run(c, ensureDayThread(f.env, discord, otherDay, summaryNow)), "700000000000000002");
    await run(c, runForeverNewsSummary({ ...f.env, FORM_SECRET: SECRET }, discord, summaryNow));
    assert.equal(await run(c, newsSummaryDue(summaryNow)), false);
    assert.match(await runPure(effectTools(c, foreverNewsTool(summaryNow)).run('{"query":"NPC"}')), /"count":2/u);

    const baseComp: CommandComponentInput = { id: "i", type: 3, actorId: MEMBER, token: "t", channelId: PATCHBOT_CHANNEL, customId: "bad", values: new Map(), selectedValues: [], messageId: "1" };
    assert.deepEqual((await c.measure(() => runPrepared(c, prepareNewsComponent(baseComp, { env: { ...f.env, FORM_SECRET: SECRET }, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: summaryNow })))).counts, { statements: 0, batches: 0 });
    const btn = await newsButtonId(SECRET);
    assert.ok(await runPrepared(c, prepareNewsComponent({ ...baseComp, customId: btn }, { env: { ...f.env, FORM_SECRET: SECRET }, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: summaryNow })) !== null);
  }

  {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });
    const c = countD1(d1);

    const search = createWebSearch(makeWebEnv(c));
    assert.ok(search !== null);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.deepEqual((await run(c, search({ requestId: "r1.1", requesterId: "u1", question: "How does camping work?", now: NOW, timeoutMs: 1_000 }, "forever"))).items, [{ title: "Guide", url: "https://www.wowhead.com/forever/guide/test", description: "Desc" }]);
    }

    assert.deepEqual((await c.measure(() => run(c, search({ requestId: "r0", requesterId: "u1", question: "warcraftlogs report", now: NOW, timeoutMs: 1_000 }, "forever")))).counts, { statements: 0, batches: 0 });
    assert.deepEqual((await c.measure(() => run(c, readWebSource("r1", "not-a-handle")))).counts, { statements: 0, batches: 0 });
    assert.equal(await run(c, readWebSource("r1", "web1-1")), "https://www.wowhead.com/forever/guide/test");
    assert.equal(await run(c, reserveProviderCall("giphy", "m1", NOW)), true);
    assert.equal(await run(c, reserveProviderCall("giphy", "m1", NOW)), false);
    assert.deepEqual((await c.measure(() => run(c, lookupGif({ AI: { async run() { return {}; } }, AI_GATEWAY_NAME: "gw" }, fetch, { providerSeed: "m1", callKey: "m2", query: "slow clap", now: NOW })))).counts, { statements: 0, batches: 0 });
  }

  {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });
    const fwd = makeForwardFixture(database);
    const c = countD1(d1);

    const fwdEnv = { DB: c, AI: { async run() { return {}; } }, AI_GATEWAY_NAME: "local", DISCORD_APPLICATION_ID: BOT, DISCORD_BOT_TOKEN: "tok", DISCORD_GUILD_ID: GUILD };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await run(c, adoptForward(fwdEnv, withDiscordGlobalLimit(fwd.transport, createDiscordGlobalLimit()), fwd.reqId, MEMBER));
      assert.equal(database.prepare("SELECT reference_id FROM bot_requests WHERE message_id = ?").get(fwd.reqId)?.["reference_id"], fwd.prevId);
    }
  }
});
