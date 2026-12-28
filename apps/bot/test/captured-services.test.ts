import assert from "node:assert/strict";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { failingD1 } from "./d1-fault-fixture.ts";
import type { D1Database } from "@tiger/core/d1-types";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { characterTools } from "../src/agent-parity-characters.ts";
import { officerMembersTools } from "../src/agent-parity-officer.ts";
import { lootGearOfficerTools, lootGearTools } from "../src/cartridges/loot-gear/runtime.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { bossStrategyTools } from "../src/agent-boss-strategy.ts";
import { auctionHouseTools } from "../src/cartridges/auction-house/runtime.ts";
import { createGameLookupCache } from "../src/game-lookup.ts";
import { lookTools } from "../src/look-tools.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { reactTools } from "../src/react-tools.ts";
import { plannerTools } from "../src/planner-tools.ts";
import { raidOfficerTools } from "../src/agent-parity-raids.ts";
import { prepTools } from "../src/agent-parity-prep.ts";
import { eventOfficerTools } from "../src/agent-parity-events.ts";
import { discordReadTools } from "../src/agent-discord.ts";
import { adminTools } from "../src/agent-admin.ts";
import { AGENT_TOOL_GROUPS } from "../src/agent-tools.ts";
import { createForeverLookupCache } from "../src/wow-macro.ts";
import { channelContextTools } from "../src/channel-context.ts";
import { channelPostTools } from "../src/channel-posts.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { guildFactsTool } from "../src/agent-guild-facts.ts";
import { surveyTools } from "../src/agent-surveys.ts";
import { botOperationLayer, type BotOperation } from "../src/operation-layer.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { runExit, runSyncPure, withTestStores } from "./run-effect.ts";
import { unreadDiscord } from "./unread-discord.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";

const transport = () => withDiscordGlobalLimit(async () => new Response("{}"), createDiscordGlobalLimit());

const GUILD = "600000000000000001";

const FULL_ENV = {
  AI: { run: () => Promise.reject(new Error("offline test must not call AI")) },
  AI_GATEWAY_NAME: "fixture",
  DISCORD_APPLICATION_ID: "920000000000000001",
  DISCORD_GUILD_ID: GUILD,
  DISCORD_BOT_TOKEN: "token",
  FORM_SECRET: "secret",
  AH_FILES: new MemoryAuctionBucket(),
};

const NOW = "2026-12-10T19:00:00.000Z";

const MEMBER = "400000000000000001";

interface CountedD1 {
  readonly db: D1Database;
  readonly calls: () => number;
}

function countedFailingD1(): CountedD1 {
  const inner = failingD1(() => new Error("synthetic store failure"));
  let calls = 0;

  return {
    db: {
      prepare: query => {
        calls += 1;

        return inner.prepare(query);
      },
      batch: statements => {
        calls += 1;

        return inner.batch?.(statements) ?? Promise.reject(new Error("synthetic store failure"));
      },
    },
    calls: () => calls,
  };
}

type GroupRequest = Parameters<(typeof AGENT_TOOL_GROUPS)[number]["tools"]>[0];

const groupTools = (name: string) => (): readonly ReadOnlyTextTool<Error | D1Failed, BotOperation>[] => {
  const group = AGENT_TOOL_GROUPS.find(item => item.name === name);
  assert.ok(group !== undefined);
  const lookupCache = createGameLookupCache();

  const request: GroupRequest = {
    env: { ...FULL_ENV, WEB_SEARCH_GATEWAY_NAME: "gateway", AI: { ...FULL_ENV.AI, async websearch() { return Response.json({ items: [] }); } } },
    transport: transport(),
    row: { message_id: "70000000000000001", channel_id: "500000000000000001", requester_id: MEMBER, request_text: "How does camping work?", created_at: NOW, reference_id: null },
    parts: { holds: rolesOf("member"), dm: false, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "How does camping work?" },
    id: "70000000000000001",
    requester: MEMBER,
    channel: "500000000000000001",
    now: NOW,
    lookupCache,
    macroCache: createForeverLookupCache(lookupCache),
  };

  const made = group.tools(request, () => []);
  assert.ok(Array.isArray(made));

  return made;
};

interface Entry {
  readonly name: string;
  readonly tools: () => readonly ReadOnlyTextTool<Error | D1Failed, BotOperation>[];
  readonly pick: number;
  readonly args: string;
}

const ENTRIES: readonly Entry[] = [
  { name: "guild facts", tools: () => [guildFactsTool({ requester: MEMBER, now: NOW })], pick: 0, args: '{"topic":"members"}' },
  { name: "surveys", tools: () => surveyTools({ DISCORD_BOT_TOKEN: "token" }, transport(), { requester: MEMBER, requestId: "70000000000000001", channelId: "500000000000000001", now: NOW }), pick: 0, args: '{"action":"view"}' },
  { name: "event officer", tools: () => eventOfficerTools({ FORM_SECRET: "secret", DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD, JOBS: { async send() {} } }, transport(), { requester: MEMBER, requestId: "70000000000000001", now: NOW, ledger: new PrivacyLedger() }), pick: 2, args: '{"action":"preview","text":"hello"}' },
  { name: "raid prep", tools: () => prepTools({ DISCORD_GUILD_ID: GUILD, DISCORD_BOT_TOKEN: "token" }, { transport: unreadDiscord, requester: MEMBER, channelId: "500000000000000001", now: NOW }), pick: 0, args: '{"boss":"Moroes"}' },
  { name: "characters", tools: () => characterTools({ DISCORD_BOT_TOKEN: "token" }, transport(), { requester: MEMBER, requestId: "70000000000000001", now: NOW }), pick: 0, args: '{"action":"add","name":"Nix Daemon","class":"rogue","spec":"subtlety"}' },
  { name: "raid officer", tools: () => raidOfficerTools(FULL_ENV, transport(), { requester: MEMBER, requestId: "70000000000000001", now: NOW }), pick: 2, args: '{"raid":1}' },
  { name: "loot and gear", tools: () => lootGearTools(FULL_ENV, { requester: MEMBER, requestId: "70000000000000001", now: NOW }), pick: 2, args: "{}" },
  { name: "officer loot", tools: () => lootGearOfficerTools(FULL_ENV, transport(), { requester: MEMBER, requestId: "70000000000000001", now: NOW }), pick: 1, args: '{"filter":"all"}' },
  { name: "officer members", tools: () => officerMembersTools(FULL_ENV, transport(), { requester: MEMBER, requestId: "70000000000000001", now: NOW }), pick: 2, args: `{"memberId":"${MEMBER}"}` },
  { name: "planner", tools: () => plannerTools(FULL_ENV, { transport: unreadDiscord, requesterId: MEMBER, channelId: "500000000000000001", now: NOW, requestId: "70000000000000001" }), pick: 4, args: "{}" },
  { name: "reactions", tools: () => reactTools(FULL_ENV, { requestId: "70000000000000001", channelId: "500000000000000001", memberId: MEMBER, messageId: "70000000000000002", now: NOW, transport: transport(), ledger: new PrivacyLedger() }), pick: 1, args: '{"phrase":"slow clap"}' },
  { name: "look", tools: () => lookTools(FULL_ENV, async () => new Response(null, { status: 404 }), NO_INTAKE, { requestId: "70000000000000001", actorId: MEMBER }), pick: 1, args: '{"handle":"web1-1"}' },
  { name: "auction house", tools: () => runSyncPure(auctionHouseTools({ ...FULL_ENV, BLIZZARD_CLIENT_ID: "client-id-fixture", BLIZZARD_CLIENT_SECRET: "client-secret-fixture" }, async () => new Response("{}"), NOW).pipe(Effect.provide(botOperationLayer({ DB: failingD1(() => new Error("unexpected build-time store read")), BLIZZARD_CLIENT_ID: "client-id-fixture", BLIZZARD_CLIENT_SECRET: "client-secret-fixture" })))), pick: 0, args: '{"item":"flask"}' },
  { name: "boss strategy", tools: () => bossStrategyTools(FULL_ENV, transport(), { requester: MEMBER, requestId: "70000000000000001", channelId: "500000000000000001", now: NOW }), pick: 2, args: '{"forumId":"600000000000000009"}' },
  { name: "discord reads", tools: () => discordReadTools(FULL_ENV, transport(), MEMBER), pick: 0, args: "{}" },
  { name: "discord admin", tools: () => adminTools({ env: FULL_ENV, transport: transport(), requestId: "70000000000000001", requester: MEMBER, channelId: "500000000000000001", now: NOW }), pick: 0, args: '{"name":"raids","type":"text"}' },
  { name: "channel context", tools: () => channelContextTools(FULL_ENV, transport(), "70000000000000001", MEMBER), pick: 0, args: "{}" },
  { name: "channel posts", tools: () => channelPostTools(FULL_ENV, transport(), { requester: MEMBER, requestId: "70000000000000001", channelId: "500000000000000001", now: NOW, ledger: new PrivacyLedger() }), pick: 0, args: '{"channel":"raids","text":"Hello"}' },
  { name: "own history", tools: groupTools("history"), pick: 0, args: '{"before":"70000000000000009"}' },
  { name: "public search", tools: groupTools("web-search"), pick: 0, args: '{"scope":"forever","query":"camping"}' },
  { name: "forever news", tools: groupTools("forever-news"), pick: 0, args: "{}" },
  { name: "application stats", tools: groupTools("application-stats"), pick: 0, args: "{}" },
];

for (const entry of ENTRIES) {
  const toolOf = () => {
    const tool = entry.tools()[entry.pick];
    assert.ok(tool !== undefined);

    return tool;
  };

  test(`${entry.name}: a failed store read is a typed failure of the tool call, not a defect`, async () => {
    const exit = await runExit(failingD1(() => new Error("synthetic store failure")), toolOf().run(entry.args, { id: "call" }));

    assert.ok(Exit.isFailure(exit));
    assert.ok(Cause.hasFails(exit.cause) && !Cause.hasDies(exit.cause), "the store failure stays in the failure channel");
  });

  test(`${entry.name}: a tool built in a closed entry reads the stores of the entry that calls it`, async () => {
    const first = countedFailingD1();
    const second = countedFailingD1();
    const tool = await withTestStores(first.db, async () => toolOf());
    const exit = await runExit(second.db, tool.run(entry.args, { id: "second" }));

    assert.equal(first.calls(), 0, "the closed entry is not read");
    assert.ok(second.calls() > 0, "the calling entry is read");
    assert.ok(Exit.isFailure(exit));
    assert.ok(Cause.hasFails(exit.cause) && !Cause.hasDies(exit.cause), "the store failure stays in the failure channel");
    assert.ok(Cause.squash(exit.cause) instanceof D1Failed);
  });
}
