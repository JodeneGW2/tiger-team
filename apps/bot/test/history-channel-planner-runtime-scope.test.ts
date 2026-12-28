import { workerEnv } from "./scheduled-env.ts";
import * as Effect from "effect/Effect";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import * as Exit from "effect/Exit";
import { signRunToken } from "@tiger/core/run-token";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { plannerTrace, pruneBotHistory, saveBotMessage, syncKnowledge, syncRequestSearch } from "../src/bot-history.ts";
import { canRead, checkChannelContext, readChannelAnchor, readSavedPreload, recordPreload, serverNames } from "../src/channel-context.ts";
import { runChannelGuide } from "../src/channel-guide.ts";
import { signCommandId } from "../src/command-context.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { handleRequest, type Env } from "../src/index.ts";
import { preparePlannerMissComponent, runPlannerMissSummary } from "../src/planner-misses.ts";
import { plannerTools, replyChain } from "../src/planner-tools.ts";
import { skillOutcome } from "../src/skill-usage.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, withTestStores, runPrepared, runWithStores, runPure } from "./run-effect.ts";
import { effectToolsIn } from "./bound-tools.ts";
import { unreadDiscord } from "./unread-discord.ts";

const NOW = "2026-12-13T16:00:00.000Z";

const GUILD = "200000000000000001";

const APP = "100000000000000001";

const CHAN = "300000000000000001";

const LOG_CHAN = "300000000000000005";

const DM_CHAN = "300000000000000009";

const OFF = "400000000000000001";

const MEM = "400000000000000002";

const REQ = "500000000000000010";

const REQ2 = "500000000000000020";

const SECRET = "synthetic-secret-value-at-least-32-chars";

function makeEnv(d1: D1Database): Env {
  return {
    ...workerEnv(d1),
    DISCORD_MENTION_HOOK_SECRET: "synthetic-mention-secret",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000004",
    DISCORD_BOT_LOG_CHANNEL_ID: LOG_CHAN,
    FORM_SECRET: SECRET,
    AGENT_RUN_TOKEN_SECRET: SECRET,
    JOBS: { async send() {} },
  };
}

test("U51 entry points run and open 0 runtimes on rejected input and 1 on valid work", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const c = countD1(d1);
  const tracker = trackAllStores(t);
  const env = makeEnv(c);

  function checkRuntimes(expected: 0 | 1) {
    assert.equal(tracker.opens, expected);
    assert.equal(tracker.runtimes.size, expected);
    tracker.assertAllReleased();
    tracker.reset();
  }

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Off', 'officer', ?), (?, 'Mem', 'raider', ?)").run(OFF, NOW, MEM, NOW);
  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Mem', ?, 'hello world question', ?, '2026-12-13', 'gated', 'answer')").run(REQ, MEM, CHAN, "2026-12-13T15:00:00.000Z");
  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES ('500000000000000005', ?, 'Mem', ?, 'missed', '2026-12-03T12:00:00.000Z', '2026-12-03', 'refused', 'out_of_scope')").run(MEM, CHAN);
  database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(DM_CHAN, MEM, NOW);

  const discordOk: typeof fetch = async input => {
    const url = String(input instanceof Request ? input.url : input);

    if (url.endsWith(`/channels/${DM_CHAN}`)) return Response.json({ id: DM_CHAN, type: 1, recipients: [{ id: MEM }] });

    if (url.endsWith(`/guilds/${GUILD}`)) return Response.json({ id: GUILD, owner_id: OFF });

    if (url.endsWith(`/guilds/${GUILD}/roles`)) return Response.json([{ id: GUILD, permissions: "0", position: 0 }]);

    if (url.endsWith(`/guilds/${GUILD}/channels`)) return Response.json([{ id: CHAN, guild_id: GUILD, type: 0, name: "general", position: 0, permission_overwrites: [] }]);

    if (url.endsWith(`/guilds/${GUILD}/members/${OFF}`)) return Response.json({ user: { id: OFF }, roles: [] });

    if (url.includes("/users/@me")) return Response.json({ id: APP });

    return Response.json({});
  };

  const assets = { fetch: async () => Response.json([{ title: "Doc", url: "/doc", text: "Body" }]) };

  await run(c, saveBotMessage({ id: REQ, channel: CHAN, author: MEM, direction: "received", content: "hi", now: NOW }));
  checkRuntimes(1);
  await withTestStores(c, async shared => runWithStores(shared, Effect.flatMap(plannerTrace(REQ), trace => trace(0, { id: "c1", type: "function", function: { name: "find_member", arguments: "{}" } }, "{}"))));
  checkRuntimes(1);

  const noAssetsKnowledge = syncKnowledge({});
  assert.ok(Exit.isExit(noAssetsKnowledge));
  assert.deepEqual((await c.measure(() => run(c, noAssetsKnowledge))).counts, { statements: 0, batches: 0 });
  checkRuntimes(0);

  assert.deepEqual((await c.measure(() => run(c, syncKnowledge({ ASSETS: { fetch: async () => new Response(null, { status: 404 }) } })))).counts, { statements: 0, batches: 0 });
  checkRuntimes(1);
  await run(c, syncKnowledge({ ASSETS: assets }));
  checkRuntimes(1);
  await run(c, syncKnowledge({ ASSETS: assets }));
  checkRuntimes(1);
  await run(c, syncRequestSearch(NOW));
  checkRuntimes(1);
  await run(c, pruneBotHistory(NOW));
  checkRuntimes(1);

  const emptyNames = serverNames([]);
  assert.ok(Exit.isExit(emptyNames));
  assert.deepEqual((await c.measure(() => run(c, emptyNames))).counts, { statements: 0, batches: 0 });
  checkRuntimes(0);

  await run(c, serverNames([{ id: MEM, username: "m" }]));
  checkRuntimes(1);
  await run(env, canRead(env, withDiscordGlobalLimit(discordOk, createDiscordGlobalLimit()), MEM, DM_CHAN));
  checkRuntimes(1);

  assert.equal(await run(env, canRead(env, withDiscordGlobalLimit(discordOk, createDiscordGlobalLimit()), OFF, DM_CHAN)), false);
  checkRuntimes(1);
  await run(c, readChannelAnchor(REQ, MEM));
  checkRuntimes(1);

  const skippedPreload = recordPreload(REQ, { error: "no" });
  assert.ok(Exit.isExit(skippedPreload));
  assert.deepEqual((await c.measure(() => run(c, skippedPreload))).counts, { statements: 0, batches: 0 });
  checkRuntimes(0);

  await run(c, recordPreload(REQ, { messages: [], replyTarget: { id: "500000000000000001", channel_id: CHAN, author: "Mem", timestamp: NOW, edited_timestamp: null, content: "x", url: `https://discord.com/channels/${GUILD}/${CHAN}/500000000000000001` }, replyTo: `https://discord.com/channels/${GUILD}/${CHAN}/500000000000000001` }));
  checkRuntimes(1);
  await run(c, readSavedPreload(REQ));
  checkRuntimes(1);
  await run(env, checkChannelContext(env, withDiscordGlobalLimit(discordOk, createDiscordGlobalLimit()), REQ2, MEM));
  checkRuntimes(1);

  const invalidGuide = runChannelGuide(env, { slug: "test-guide", channelName: "general", channelOverride: "not-a-snowflake", message: { content: "hi" } }, 1, NOW, withDiscordGlobalLimit(discordOk, createDiscordGlobalLimit()));
  assert.ok(Exit.isExit(invalidGuide));
  c.reset();
  await assert.rejects(() => run(c, invalidGuide));
  assert.deepEqual(c.counts(), { statements: 0, batches: 0 });
  checkRuntimes(0);

  await withTestStores(c, async stores => {
    const tools = effectToolsIn(stores, plannerTools({ FORM_SECRET: SECRET }, { transport: unreadDiscord, requesterId: MEM, channelId: CHAN, now: NOW, requestId: REQ }));

    const toolByName = (name: string) => {
      const found = tools.find(item => item.definition.function.name === name);
      assert.ok(found, `missing tool ${name}`);

      return found;
    };

    c.reset();
    await assert.rejects(() => runPure(toolByName("find_member").run("{bad")));
    assert.deepEqual(c.counts(), { statements: 0, batches: 0 });
    await runPure(toolByName("find_member").run(JSON.stringify({ name: "Off" })));
    await runPure(toolByName("search_knowledge").run(JSON.stringify({ query: "Doc" })));
    await runPure(toolByName("raid_schedule").run(JSON.stringify({})));
    await runPure(toolByName("my_characters").run(JSON.stringify({})));
    await runPure(toolByName("my_signups").run(JSON.stringify({})));
  });
  checkRuntimes(1);

  database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'k1', 'running', 'w1', '2026-12-13T17:00:00.000Z', ?)").run(REQ, NOW);
  const runToken = await signRunToken(SECRET, { v: 1, run: REQ, requester: MEM, channel: CHAN, guild: GUILD, dm: false, exp: Math.floor(Date.parse(NOW) / 1_000) + 300 });

  for (const [toolName, args] of [
    ["find_member", { name: "Off" }],
    ["search_knowledge", { query: "Doc" }],
    ["raid_schedule", {}],
    ["my_characters", {}],
    ["my_signups", {}],
  ] as const) {

    const res = await handleRequest(new Request(`https://tigerteam.gg/agent-tools/read/${toolName}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${runToken}` },
      body: JSON.stringify({ callId: `c-${toolName}`, arguments: JSON.stringify(args) }),
    }), env, { waitUntil() {} }, undefined, discordOk, () => new Date(NOW));

    assert.equal(res.status, 200, toolName);
    checkRuntimes(1);
  }


  await run(c, replyChain(REQ, CHAN, MEM));
  checkRuntimes(1);

  const { DISCORD_BOT_LOG_CHANNEL_ID: droppedLogChannel, ...envWithoutLog } = env;
  void droppedLogChannel;
  const skippedMissSummary = runPlannerMissSummary(envWithoutLog, "2026-12-08T12:00:00.000Z");
  assert.ok(Exit.isExit(skippedMissSummary));
  assert.deepEqual((await c.measure(() => run(envWithoutLog, skippedMissSummary))).counts, { statements: 0, batches: 0 });
  checkRuntimes(0);

  await run(env, runPlannerMissSummary(env, "2026-12-08T12:00:00.000Z"));
  checkRuntimes(1);

  const component = (customId: string, actorId: string, channelId: string) => ({
    id: "1", type: 3 as const, actorId, token: "t", channelId, customId, values: new Map<string, string>(), selectedValues: [], messageId: "1",
  });

  const ctx = { env, transport: withDiscordGlobalLimit(discordOk, createDiscordGlobalLimit()), now: NOW, context: { waitUntil() {} } };
  assert.deepEqual((await c.measure(() => runPrepared(ctx.env, preparePlannerMissComponent(component("bad", OFF, LOG_CHAN), ctx)))).counts, { statements: 0, batches: 0 });
  checkRuntimes(0);

  const goodId = await signCommandId("miss", "sample", "500000000000000005", SECRET);
  assert.deepEqual((await c.measure(() => runPrepared(ctx.env, preparePlannerMissComponent(component(goodId, OFF, CHAN), ctx)))).counts, { statements: 0, batches: 0 });
  checkRuntimes(0);

  const nonOfficerMiss = await runPrepared(ctx.env, preparePlannerMissComponent(component(goodId, MEM, LOG_CHAN), ctx));
  assert.match(await nonOfficerMiss.text(), /Only an officer or the GM/u);
  checkRuntimes(1);
  await runPrepared(ctx.env, preparePlannerMissComponent(component(goodId, OFF, LOG_CHAN), ctx));
  checkRuntimes(1);
  await run(c, skillOutcome(REQ, false, null));
  checkRuntimes(1);
  await withTestStores(d1, async stores => {
    await runWithStores(stores, saveBotMessage({ id: REQ2, channel: CHAN, author: MEM, direction: "received", content: "hi", now: NOW }));
    await runWithStores(stores, skillOutcome(REQ, false, null));
    await runWithStores(stores, replyChain(REQ, CHAN, MEM));
  });
  checkRuntimes(1);
});

test("worker.scheduled runs history cleanup, request index, and planner checks", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const env: Env = {
    ...makeEnv(at.env.DB),
    ...at.env,
    DISCORD_BOT_LOG_CHANNEL_ID: LOG_CHAN,
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  const tracker = trackAllStores(t);

  await worker.scheduled({ scheduledTime: Date.parse(NOW) }, env);

  tracker.assertAllReleased();
});
