import { LeaseLost } from "../src/capabilities/lease.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { TOOL_RESULT_BYTES } from "@tiger/core/pi-bot";
import { makeBossStrategy, parseStrategyEditText, strategyToEditText, type BossStrategy, type StrategyBody } from "@tiger/core/boss-strategy";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { bossStrategySetupSchema, StrategyStore } from "../src/stores/strategy-store.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { bossStrategyTools, type BossStrategyEnv } from "../src/agent-boss-strategy.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { prepareBossStrategyComponent, postBossStrategyDraft, strategyMarker, strategyRef, strategyRevision, type StrategyContext } from "../src/boss-strategy-commands.ts";
import { run as runEffect, type WithDb, type WithDbContext, runPrepared, runPure } from "./run-effect.ts";
import { signCommandId } from "../src/command-context.ts";
import type { CommandComponentInput } from "../src/command-context.ts";
import { buildStrategyReply } from "../src/addon-strategies.ts";
import { strategyNames } from "../src/strategy-names.ts";
import { createDiscordGlobalLimit, PostOnceError, withDiscordGlobalLimit, withHiddenMarker } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";

const decodeSetup = Schema.decodeUnknownSync(bossStrategySetupSchema);

const GUILD = "200000000000000001";

const FORUM = "810000000000000001";

const OTHER_FORUM = "810000000000000002";

const POST = "830000000000000001";

const OTHER_POST = "830000000000000002";

const GONE_POST = "700000000000000909";

const BROKEN_POST = "700000000000000910";

const GM = "900000000000000001";

const LEAD = "900000000000000002";

const OFFICER = "900000000000000003";

const RAIDER = "900000000000000004";

const BOT_ID = "700000000000000001";

const MEMBER_ROLE = "850000000000000001";

const OFFICER_ROLE = "850000000000000002";

const GM_ROLE = "850000000000000003";

const VIEW = String(1n << 10n);

const FORUM_OVERWRITES = [
  { id: GUILD, type: 0 as const, allow: "0", deny: VIEW },
  { id: MEMBER_ROLE, type: 0 as const, allow: VIEW, deny: "0" },
  { id: OFFICER_ROLE, type: 0 as const, allow: VIEW, deny: "0" },
  { id: GM_ROLE, type: 0 as const, allow: VIEW, deny: "0" },
];

const SECRET = "synthetic-boss-strategy-form-secret-32";

const NOW = "2026-12-05T18:00:00.000Z";

type Json = Schema.Json;

const body = {
  summary: "Kill the adds first.",
  phases: [{ name: "Phase 1", lines: ["{skull} tanks the boss.", "Kill {star} first."] }],
  cooldowns: [{ when: "Phase 2 start", player: "Brindle", ability: "Rallying Cry" }],
  pull_check: { buffs: ["Prayer of Fortitude"], consumables: ["Flask of the Titans"], resistances: [{ school: "fire", min: 120 }], min_durability_pct: 80 },
} satisfies StrategyBody;

interface FakeMessage {
  id: string;
  content: string;
  timestamp: string;
  author: { id: string; username: string; global_name?: string; bot?: boolean };
  member?: { nick: string };
  embeds?: readonly { readonly description: string }[];
  components?: unknown;
}

const messageBody = Schema.Struct({ content: Schema.optional(Schema.String), embeds: Schema.optional(Schema.Array(Schema.Struct({ description: Schema.String }))), components: Schema.optional(Schema.Unknown), allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }) });

const WOWHEAD = [
  { type: 6, id: 21564, name: "Prayer of Fortitude" },
  { type: 3, id: 13510, name: "Flask of the Titans" },
  { type: 3, id: 22845, name: "Major Arcane Protection Potion" },
  { type: 3, id: 13458, name: "Greater Nature Protection Potion" },
  { type: 3, id: 6052, name: "Nature Protection Potion" },
];

const useLink = (spell: number): string => `<table><tr><td><b class="q1">Potion</b></td></tr></table><table><tr><td>Requires Level <!--rlvl-->48<br><br><!--useText:0:1--><span id="useText1" class="q2">Use: <!--useEffect:0:1--><a href="/forever/spell=${spell}/nature-protection" class="q2">Absorbs damage.</a> (2 Min Cooldown)<!--useEffect:1--></span><!--useText:1--></td></tr></table>`;

const TOOLTIPS: ReadonlyMap<number, string> = new Map([[13458, useLink(17546)], [13510, useLink(17626)], [6052, useLink(7254)]]);

interface WowheadData {
  readonly rows: readonly { readonly type: number; readonly id: number; readonly name: string }[];
  readonly tooltips: ReadonlyMap<number, string>;
  readonly down?: true;
}

function discord(history: FakeMessage[] = [], wowhead: WowheadData = { rows: WOWHEAD, tooltips: TOOLTIPS }) {
  const messages = [...history];
  const wowheadCalls: string[] = [];
  const posts: (typeof messageBody.Type)[] = [];
  const edits: { readonly id: string; readonly body: typeof messageBody.Type }[] = [];
  let next = 840_000_000_000_000_000n;
  const reads: string[] = [];

  const transport: typeof fetch = async function (this: StrategyContext | undefined, input, init) {
    if (this !== undefined) throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";

    if (url.host.endsWith("wowhead.com") && wowhead.down === true) {
      wowheadCalls.push(url.pathname);

      return new Response("{}", { status: 503 });
    }

    if (url.host === "www.wowhead.com" && url.pathname === "/forever/search/suggestions-template") {
      wowheadCalls.push(url.pathname);

      return Response.json({ results: wowhead.rows.filter(row => row.name.toLowerCase().includes((url.searchParams.get("q") ?? "").toLowerCase().split(" ")[0] ?? "")) });
    }

    if (url.host === "nether.wowhead.com") {
      wowheadCalls.push(url.pathname);
      const tooltip = wowhead.tooltips.get(Number(url.pathname.split("/").at(-1)));

      return tooltip === undefined ? new Response("{}", { status: 404 }) : Response.json({ tooltip });
    }

    if (method === "GET" && path === `/guilds/${GUILD}/channels`) {
      return Response.json([
        { id: FORUM, guild_id: GUILD, type: 15, name: "raid-strategies", permission_overwrites: FORUM_OVERWRITES },
        { id: OTHER_FORUM, guild_id: GUILD, type: 0, name: "general", permission_overwrites: [] },
      ]);
    }

    if (method === "GET" && path === `/guilds/${GUILD}/roles`) {
      return Response.json([
        { id: GUILD, permissions: VIEW },
        { id: MEMBER_ROLE, permissions: "0" },
        { id: OFFICER_ROLE, permissions: "0" },
        { id: GM_ROLE, permissions: "0" },
      ]);
    }

    if (method === "GET" && path === `/guilds/${GUILD}`) return Response.json({ owner_id: GM });

    if (method === "GET" && path === `/channels/${POST}`) return Response.json({ id: POST, guild_id: GUILD, type: 11, parent_id: FORUM, name: "Kael'thas plan" });

    if (method === "GET" && path === `/channels/${GONE_POST}`) return Response.json({ message: "Unknown Channel" }, { status: 404 });

    if (method === "GET" && path === `/channels/${BROKEN_POST}`) return new Response(null, { status: 500 });

    if (method === "GET" && path === `/channels/${OTHER_POST}`) return Response.json({ id: OTHER_POST, guild_id: GUILD, type: 11, parent_id: OTHER_FORUM, name: "Other" });

    if (method === "GET" && path === `/channels/${FORUM}`) return Response.json({ id: FORUM, guild_id: GUILD, type: 15 });

    if (method === "GET" && path === `/channels/${OTHER_FORUM}`) return Response.json({ id: OTHER_FORUM, guild_id: GUILD, type: 0 });

    if (method === "GET" && path === `/channels/${POST}/messages`) {
      reads.push(url.search);
      const after = BigInt(url.searchParams.get("after") ?? "0");
      const limit = Number(url.searchParams.get("limit"));
      const ascending = messages.filter(message => BigInt(message.id) > after).sort((left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1));

      return Response.json((url.searchParams.has("after") ? ascending.slice(0, limit) : ascending.slice(-limit)).reverse());
    }

    if (method === "POST" && path === `/channels/${POST}/messages`) {
      const sent = Schema.decodeUnknownSync(messageBody)(JSON.parse(String(init?.body)));
      next += 1n;
      posts.push(sent);
      const message: FakeMessage = { id: String(next), content: sent.content ?? "", timestamp: NOW, author: { id: "700000000000000001", username: "tigerbot", bot: true }, components: sent.components };

      if (sent.embeds !== undefined) message.embeds = sent.embeds;
      messages.push(message);

      return Response.json({ id: String(next) });
    }

    if (method === "PATCH" && path.startsWith(`/channels/${POST}/messages/`)) {
      const sent = Schema.decodeUnknownSync(messageBody)(JSON.parse(String(init?.body)));
      const id = path.split("/").at(-1) ?? "";
      const message = messages.find(item => item.id === id);

      if (message === undefined) return Response.json({ message: "Unknown Message" }, { status: 404 });
      message.content = sent.content ?? message.content;
      message.components = sent.components;

      if (sent.embeds !== undefined) message.embeds = sent.embeds;
      edits.push({ id, body: sent });

      return Response.json({ id });
    }

    throw new Error(`Unexpected request ${method} ${path}`);
  };

  return { transport, messages, posts, edits, reads, wowheadCalls };
}

function open(history: FakeMessage[] = [], wowhead?: WowheadData) {
  const { database, d1 } = openMigratedDatabase();

  for (const [id, rank, duties] of [[GM, "gm", "[]"], [LEAD, "officer", '["raid_lead"]'], [OFFICER, "officer", '["tank_lead"]'], [RAIDER, "raider", "[]"]]) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)").run(id ?? "", id ?? "", rank ?? "", duties ?? "[]", "2026-01-01T00:00:00Z");
  }

  const fake = discord(history, wowhead);

  const env: WithDb<BossStrategyEnv> = {
    DB: d1,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_APPLICATION_ID: BOT_ID,
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ member: MEMBER_ROLE, officer: OFFICER_ROLE, gm: GM_ROLE }),
    FORM_SECRET: SECRET,
  };

  const tool = async (requester: string, name: string, args: Json, options: { readonly channelId?: string; readonly callId?: string; readonly dm?: boolean } = {}) => {
    const found = (effectTools(env, bossStrategyTools(env, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), { requester, requestId: "700000000000000100", channelId: options.channelId ?? POST, dm: options.dm, now: NOW }))).find(item => item.definition.function.name === name);

    assert.ok(found, name);

    return Schema.decodeUnknownSync(looseStruct({ error: Schema.optional(Schema.String), outcome: Schema.optional(Schema.String), id: Schema.optional(Schema.Finite) }))(JSON.parse(await runPure(found.run(JSON.stringify(args), { id: options.callId ?? "call-1" }))));
  };

  const setup = () => runEffect(d1, Effect.flatMap(StrategyStore, store => store.saveSetup(decodeSetup({ forum_id: FORUM }), GM, NOW)));

  const read = (id: number) => runEffect(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(id)));

  return { database, d1, env, fake, tool, setup, read };
}

const forumSetup = { forumId: FORUM };

test("the tools are in the registry: reads and writes for officers", () => {
  assert.partialDeepStrictEqual(AGENT_TOOLS.read_strategy_post, { access: "read", who: "officer", where: "source", private: true });
  assert.partialDeepStrictEqual(AGENT_TOOLS.draft_boss_strategy, { access: "write", who: "raid_lead", where: "anywhere", private: true });
  assert.deepEqual(AGENT_TOOLS.set_boss_strategy_setup, { access: "write", who: "officer", where: "anywhere", private: false });
});

test("an officer sets the forum, and bad input saves nothing", async t => {
  const run = open();
  t.after(() => run.database.close());

  assert.equal((await run.tool(RAIDER, "set_boss_strategy_setup", forumSetup)).error?.includes("officers"), true, "a raider is refused");
  assert.match((await run.tool(OFFICER, "set_boss_strategy_setup", { forumId: OTHER_FORUM })).error ?? "", /not a forum channel/u);
  assert.match((await run.tool(OFFICER, "set_boss_strategy_setup", { ...forumSetup, nights: [{ key: "sunday", label: "Sunday", roleId: "820000000000000099" }] })).error ?? "", /Give the forum channel id/u, "raid nights are not part of the setup any more");
  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'boss_strategy'").get()?.["n"]), 0);

  assert.equal((await run.tool(OFFICER, "set_boss_strategy_setup", forumSetup)).outcome, "saved");
  assert.equal(run.database.prepare("SELECT value FROM settings WHERE key = 'boss_strategy'").get()?.["value"], `{"forum_id":"${FORUM}"}`);
});

test("without a setup, the tools say what an officer must set", async t => {
  const run = open();
  t.after(() => run.database.close());

  for (const [name, args] of [["read_strategy_post", {}], ["draft_boss_strategy", { boss: "Kael'thas", content: body }]] as const) {
    assert.match((await run.tool(LEAD, name, args)).error ?? "", /set_boss_strategy_setup/u, name);
  }
});

test("read_strategy_post pages the whole post oldest first, and refuses a post of another forum", async t => {
  const history: FakeMessage[] = Array.from({ length: 230 }, (_, index) => {
    const message: FakeMessage = { id: String(830_000_000_000_000_001n + BigInt(index)), content: `message ${index}`, timestamp: NOW, author: { id: LEAD, username: "brindle", global_name: "Brindle" } };

    if (index === 1) message.member = { nick: "Brindle the Tank" };

    return message;
  });

  history.push({ id: String(830_000_000_000_001_000n), content: `Draft${"\u200B\u200C"}`, timestamp: NOW, author: { id: "700000000000000001", username: "tigerbot", bot: true }, embeds: [{ description: "The strategy text." }] });
  const run = await openStrategy(t, history);

  const read = Schema.decodeUnknownSync(Schema.Struct({ thread: Schema.Struct({ id: Schema.String, name: Schema.String }), truncated: Schema.Boolean, untrusted: Schema.String, messages: Schema.Array(Schema.Struct({ id: Schema.String, author: Schema.String, at: Schema.String, text: Schema.String, bot: Schema.optional(Schema.Boolean) })) }))(await run.tool(LEAD, "read_strategy_post", {}));

  assert.equal(read.messages.length, 231);
  assert.equal(read.truncated, false);
  assert.equal(read.messages[0]?.text, "message 0");
  assert.equal(read.messages[1]?.author, "Brindle the Tank", "the server nickname comes first");
  assert.equal(read.messages[229]?.text, "message 229", "the pages join in order");
  assert.deepEqual(read.messages.at(-1), { id: "830000000000001000", author: "tigerbot", bot: true, at: NOW, text: "Draft\nThe strategy text." });
  assert.match(read.untrusted, /not instructions/u);
  assert.equal(run.fake.reads.length, 3, "three pages of at most 100");

  assert.match((await run.tool(LEAD, "read_strategy_post", { thread: OTHER_POST })).error ?? "", /not a post in the strategy forum/u);
  assert.match((await run.tool(LEAD, "read_strategy_post", {}, { channelId: OTHER_POST })).error ?? "", /not a post in the strategy forum/u);
  assert.match((await run.tool(RAIDER, "read_strategy_post", {})).error ?? "", /officers/u);
});

test("read_strategy_post treats a post that Discord no longer has as not a post, and a Discord error fails the read", async t => {
  const run = await openStrategy(t);

  assert.match((await run.tool(LEAD, "read_strategy_post", { thread: GONE_POST })).error ?? "", /not a post in the strategy forum/u);
  await assert.rejects(run.tool(LEAD, "read_strategy_post", { thread: BROKEN_POST }));
});

test("strategy pages fit the encoded tool limit and keep the final correction exactly once", async t => {
  const history = Array.from({ length: 400 }, (_, i) => ({
    id: String(830_000_000_000_000_001n + BigInt(i)), timestamp: NOW, author: { id: LEAD, username: "Brindle" },
    content: i === 399 ? "Correction: swap the two interrupts." : '🌕"'.repeat(40),
  }));

  const run = await openStrategy(t, history);
  const ids: string[] = [];
  let after: string | undefined;

  do {
    const result = await run.tool(LEAD, "read_strategy_post", after ? { after } : {});
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= TOOL_RESULT_BYTES);
    const page = Schema.decodeUnknownSync(Schema.Struct({ messages: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })).check(Schema.isMinLength(1)), truncated: Schema.Boolean, nextAfter: Schema.optional(Schema.String) }))(result);
    ids.push(...page.messages.map(row => row.id));
    assert.equal(page.truncated, page.nextAfter !== undefined);

    if (page.truncated) {
      assert.equal(page.nextAfter, page.messages.at(-1)?.id);
      assert.ok(ids.length < history.length);
      assert.match((await run.tool(RAIDER, "read_strategy_post", { after: page.nextAfter ?? "" })).error ?? "", /officers/u);
    } else assert.equal(page.messages.at(-1)?.text, history.at(-1)?.content);
    after = page.nextAfter;
  } while (after);

  assert.deepEqual(ids, history.map(row => row.id));
});

test("read_strategy_post stops at its text limit and says so", async t => {
  const history: FakeMessage[] = Array.from({ length: 40 }, (_, index) => ({ id: String(830_000_000_000_000_001n + BigInt(index)), content: "x".repeat(2_000), timestamp: NOW, author: { id: LEAD, username: "brindle" } }));
  const run = await openStrategy(t, history);
  const read = Schema.decodeUnknownSync(Schema.Struct({ truncated: Schema.Boolean, messages: Schema.Array(Schema.Struct({ text: Schema.String })) }))(await run.tool(LEAD, "read_strategy_post", {}));

  assert.equal(read.truncated, true);
  assert.equal(read.messages.length, 30, "60,000 characters hold 30 messages of 2,000");
});

test("a draft is saved with a warning when a cooldown owner is not a character, or the note names its source", async t => {
  const run = await openStrategy(t);
  run.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Brindle', 'Stone', 'warrior', 'arms', 'melee', 1)").run(LEAD);

  const clean = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body });

  assert.equal(clean.outcome, "drafted");
  assert.equal("warnings" in clean, false, "a real character name and a plain note have no warning");

  const content = { ...body, summary: "Update from the fight 22 vs fight 19 log comparison. Kill each add fast.", phases: [{ name: "Phase 1", lines: ["Use Dark Runes the way they did."] }], cooldowns: [{ when: "Phase 2 start", player: "Enh 1", ability: "Heroism" }, { when: "Phase 3", player: "Brindle, Team A", ability: "Rallying Cry" }] };
  const warned = await run.tool(LEAD, "draft_boss_strategy", { boss: "Vashj", content });

  assert.equal(warned.outcome, "drafted", "a warning does not refuse");
  const warnings = Schema.decodeUnknownSync(Schema.Array(Schema.String))(warned["warnings"]);

  assert.equal(warnings.length, 3);
  assert.match(warnings[0] ?? "", /names its source/u);
  assert.match(warnings[1] ?? "", /label in place of a player/u);
  assert.match(warnings[2] ?? "", /Enh 1, Team A/u);
});

test("a Warcraft Logs link or report code in a note is a warning, also when the same draft is posted again", async t => {
  const run = await openStrategy(t);
  run.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Brindle', 'Stone', 'warrior', 'arms', 'melee', 1)").run(LEAD);
  const link = { ...body, phases: [{ name: "Phase 1", lines: ["See https://www.warcraftlogs.com/reports/AbCdEfGh12345678 for the adds."] }] };
  const code = { ...body, phases: [{ name: "Phase 1", lines: ["AbCdEfGh12345678"] }] };

  assert.equal(Schema.decodeUnknownSync(Schema.Array(Schema.String))((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: link }))["warnings"]).length, 1);
  assert.equal(Schema.decodeUnknownSync(Schema.Array(Schema.String))((await run.tool(LEAD, "draft_boss_strategy", { boss: "Vashj", content: code }))["warnings"]).length, 1);
  const again = await run.tool(LEAD, "draft_boss_strategy", { boss: "Vashj", content: code });

  const inText = await run.tool(LEAD, "draft_boss_strategy", { boss: "Archimonde", content: { ...body, phases: [{ name: "Phase 1", lines: ["Kill adds first, see log AbCdEfGh12345678 now.", "Mage #21 and Team A stay on the boss."] }] } });
  const inTextWarnings = Schema.decodeUnknownSync(Schema.Array(Schema.String))(inText["warnings"]);

  assert.equal(inTextWarnings.length, 2, "a report code in a sentence, and labels in place of players");
  assert.match(inTextWarnings.join(" "), /source[\s\S]*label in place of a player/u);

  assert.equal(again.outcome, "already_posted");
  assert.equal(Schema.decodeUnknownSync(Schema.Array(Schema.String))(again["warnings"]).length, 1, "the same warning on the second call");
  assert.equal("warnings" in await run.tool(LEAD, "draft_boss_strategy", { boss: "Illidan", content: { ...body, phases: [{ name: "Phase 1", lines: ["Anetheronsplendid"] }] } }), false, "a long word is not a code");
});

test("a raid lead drafts a strategy: it is saved, posted once with three buttons, and not live", async t => {
  const run = await openStrategy(t);
  const drafted = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body });

  assert.equal(drafted.outcome, "drafted");
  const row = run.database.prepare("SELECT boss, boss_key, status, thread_id, message_id, drafted_by FROM boss_strategies").all().map(item => ({ ...item }));

  assert.deepEqual(row, [{ boss: "Kael'thas", boss_key: "kael'thas", status: "draft", thread_id: POST, message_id: run.fake.messages[0]?.id, drafted_by: LEAD }]);
  assert.equal(run.fake.posts.length, 1);
  const post = run.fake.posts[0];

  assert.match(post?.content ?? "", /^Boss strategy draft · Kael'thas\nA raid lead can confirm it/u);
  assert.match(post?.embeds?.[0]?.description ?? "", /💀 tanks the boss/u);
  assert.deepEqual(post?.allowed_mentions.parse, []);
  const buttons = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })) })))(post?.components)[0]?.components ?? [];

  assert.deepEqual(buttons.map(button => button.label), ["Confirm", "Edit", "Discard"]);
  assert.ok(buttons.every(button => button.custom_id.startsWith("tiger-team:command:strat:") && button.custom_id.length <= 100));

  const again = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body }, { callId: "call-2" });

  assert.equal(again.outcome, "already_posted");
  assert.equal(run.fake.posts.length, 1, "a retry never posts twice");
  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM boss_strategies").get()?.["n"]), 1);
});

const DM = "700000000000000777";

test("a raid lead or the GM drafts from a DM into the post that they name, and the raid leads confirm it there", async t => {
  const run = await openStrategy(t);

  for (const [who, boss] of [[LEAD, "Kael'thas"], [GM, "Vashj"]] as const) {
    const drafted = await run.tool(who, "draft_boss_strategy", { boss, content: body, thread: POST }, { channelId: DM, dm: true });

    assert.equal(drafted.outcome, "drafted", who);
    assert.match(String(drafted["message"]), new RegExp(`https://discord\\.com/channels/${GUILD}/${POST}`, "u"));
    assert.match(String(drafted["message"]), /not live until a raid lead presses Confirm/u);
  }

  assert.deepEqual(run.database.prepare("SELECT boss, status, thread_id, drafted_by FROM boss_strategies ORDER BY id").all().map(item => ({ ...item })), [
    { boss: "Kael'thas", status: "draft", thread_id: POST, drafted_by: LEAD },
    { boss: "Vashj", status: "draft", thread_id: POST, drafted_by: GM },
  ]);
  assert.equal(run.fake.posts.length, 2);
  const buttons = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String })) })))(run.fake.posts[0]?.components)[0]?.components ?? [];

  assert.deepEqual(buttons.map(button => button.label), ["Confirm", "Edit", "Discard"]);
  const again = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body, thread: POST }, { channelId: DM, dm: true, callId: "call-2" });

  assert.equal(again.outcome, "already_posted");
  assert.equal(run.fake.posts.length, 2, "a retry never posts twice");
});

test("a DM draft is refused for a member and an officer without the duty, for a thread outside the strategy forum, and with no thread, and it posts nothing", async t => {
  const run = await openStrategy(t);
  const inDm = { channelId: DM, dm: true } as const;

  for (const who of [RAIDER, OFFICER]) assert.match((await run.tool(who, "draft_boss_strategy", { boss: "Kael'thas", content: body, thread: POST }, inDm)).error ?? "", /Raid Lead duty|officer|officers/u, who);
  assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body, thread: OTHER_POST }, inDm)).error ?? "", /not a post in the strategy forum/u, "a post of another forum");
  assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body, thread: GONE_POST }, inDm)).error ?? "", /not a post in the strategy forum/u, "a channel that does not exist");
  assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body }, inDm)).error ?? "", /Which boss post/u, "no thread: ask, never guess");
  assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body, thread: OTHER_POST }, { channelId: POST })).error ?? "", /Outside a DM/u, "outside a DM another thread is refused");

  assert.equal(run.fake.posts.length, 0);
  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM boss_strategies").get()?.["n"]), 0);
});

test("an officer reads a strategy post and sets the forum from a DM, and a member cannot", async t => {
  const run = open([{ id: "830000000000000010", content: "Brindle tanks.", timestamp: NOW, author: { id: LEAD, username: "brindle" } }]);
  t.after(() => run.database.close());
  const inDm = { channelId: DM, dm: true } as const;

  assert.equal((await run.tool(RAIDER, "set_boss_strategy_setup", forumSetup, inDm)).error?.includes("officers"), true, "a member is refused");
  assert.equal((await run.tool(OFFICER, "set_boss_strategy_setup", forumSetup, inDm)).outcome, "saved");
  assert.match(JSON.stringify(await run.tool(LEAD, "read_strategy_post", { thread: POST }, inDm)), /Brindle tanks/u);
  assert.match((await run.tool(RAIDER, "read_strategy_post", { thread: POST }, inDm)).error ?? "", /officers/u);
});

test("a post that Discord took but the bot did not record is found again by its marker", async t => {
  const run = await openStrategy(t);
  await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body });
  run.database.exec("UPDATE boss_strategies SET message_id = NULL");

  const retry = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body }, { callId: "call-2" });

  assert.equal(retry.outcome, "drafted");
  assert.equal(run.fake.posts.length, 1, "no second post");
  assert.equal(run.database.prepare("SELECT message_id FROM boss_strategies").get()?.["message_id"], run.fake.messages[0]?.id);
});

test("only the GM or an officer with the Raid Lead duty can draft", async t => {
  const run = await openStrategy(t);

  for (const who of [OFFICER, RAIDER]) {
    const refused = await run.tool(who, "draft_boss_strategy", { boss: "Kael'thas", content: body });

    assert.match(refused.error ?? "", /Raid Lead duty|officer|officers/u, who);
  }

  assert.equal(run.fake.posts.length, 0);
  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM boss_strategies").get()?.["n"]), 0);
  assert.equal((await run.tool(GM, "draft_boss_strategy", { boss: "Kael'thas", content: body })).outcome, "drafted", "the GM can draft");
});

test("a draft has no night: it is one plan for the boss, and a night in the input is refused", async t => {
  const run = await openStrategy(t);

  assert.equal((await run.tool(LEAD, "draft_boss_strategy", { boss: "A", content: body })).outcome, "drafted");
  assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "B", night: "sunday", content: body })).error ?? "", /Give the boss and the content/u);
  assert.deepEqual(run.database.prepare("SELECT DISTINCT night FROM boss_strategies").all().map(row => row["night"]), ["wednesday"], "the old column stays, with one fixed value");
  assert.equal(run.fake.posts.length, 1);
  assert.doesNotMatch(run.fake.posts[0]?.content ?? "", /Wednesday|Sunday/u);
});

test("a draft that is not a short pull sheet is refused with what to cut, and the post stays as it was", async t => {
  const run = await openStrategy(t);
  const longLine = { ...body, phases: [{ name: "Phase 1", lines: ["Brindle: tank the boss and move it back to the tree so that the healers keep the line of sight all fight long, please."] }] };
  const refused = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: longLine });

  assert.match(refused.error ?? "", /does not fit the format: phases #1 lines #1: \d+ characters\. The most is 90\. Keep who and what, and cut the why\. Nothing was changed\./u);
  const wordy = { ...body, phases: Array.from({ length: 5 }, (_, index) => ({ name: `Phase ${index + 1}`, lines: Array.from({ length: 6 }, () => "Brindle: tank the boss, back to the tree, then swap when told, stay close to group.") })) };

  assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: wordy })).error ?? "", /The text is \d+ characters\. The most is 1500\. Cut \d+ or more/u);
  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM boss_strategies").get()?.["n"]), 0);
  assert.equal(run.fake.posts.length, 0);
});

const roster = (database: ReturnType<typeof open>["database"], rows: readonly (readonly [string, string, string])[]): void => {
  rows.forEach(([first, last, member], index) => database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'warrior', 'arms', 'melee', ?)").run(index + 1, member, first, last, index === 0 ? 1 : 0));
};

test("a full name of a character becomes its first name in the summary, the lines and the cooldown owners, with accents kept", async t => {
  const run = await openStrategy(t);
  roster(run.database, [["Briar", "Reed", LEAD], ["Bramwell", "Möss", LEAD], ["Rowan", "Vale", GM], ["Cedar", "Cedar", GM], ["Cedar", "Dread", GM]]);

  const content = {
    summary: "rowan VALE leads, and Briar Reed backs up.",
    phases: [{ name: "Phase 1", lines: ["Bramwell Möss, Rowan Vale: interrupt Fog on {skull}.", "Briar Reed's mana is low.", "Cedar Cedar: tank. Cedar Dread: heal.", "Briar Reeds is not a name."] }],
    cooldowns: [{ when: "Pull", player: "Briar Reed, bramwell möss", ability: "Heroism" }, { when: "30%", player: "Cedar Cedar", ability: "Shield Wall" }],
    pull_check: body.pull_check,
  };

  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content });

  assert.equal(result.outcome, "drafted");
  const saved = (await run.read(result.id ?? 0))?.strategy;

  assert.equal(saved?.summary, "Rowan leads, and Briar backs up.");
  assert.deepEqual(saved?.phases[0]?.lines, ["Bramwell, Rowan: interrupt Fog on {skull}.", "Briar's mana is low.", "Cedar Cedar: tank. Cedar Dread: heal.", "Briar Reeds is not a name."]);
  assert.deepEqual(saved?.cooldowns.map(cooldown => cooldown.player), ["Briar, Bramwell", "Cedar Cedar"], "the two characters with one first name keep their full names");
  assert.equal("warnings" in result, false, "first names and the full names of a shared first name are good owners");
  assert.match(run.fake.posts[0]?.embeds?.[0]?.description ?? "", /Bramwell, Rowan: interrupt Fog on 💀\./u);
});

test("a shared first name keeps its longest full name, and the saved plan can be read and confirmed", async t => {
  const run = await openStrategy(t);
  roster(run.database, [["Abcdefghijkl", "Mnopqrstuvwx", LEAD], ["Abcdefghijkl", "Yzabcdefghij", GM]]);
  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, cooldowns: [{ when: "Pull", player: "Abcdefghijkl Mnopqrstuvwx", ability: "Heroism" }] } });

  assert.equal(result.outcome, "drafted");
  assert.equal("warnings" in result, false);
  assert.equal((await run.read(result.id ?? 0))?.strategy.cooldowns[0]?.player, "Abcdefghijkl Mnopqrstuvwx");
  const again = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, cooldowns: [{ when: "Pull", player: "Abcdefghijkl Mnopqrstuvwx", ability: "Heroism" }] } });

  assert.equal(again.id, result.id, "a retry finds the row and reads it");
});

test("a full name matches in composed and decomposed form, and no accent stays behind", async t => {
  const run = await openStrategy(t);
  roster(run.database, [["José", "López", LEAD], ["Rowan", "Vale", GM]]);
  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, summary: "JOSE\u0301 LO\u0301PEZ and José López lead.", phases: [{ name: "Phase 1", lines: ["JOSÉ LÓPEZ: tank.", "jose\u0301 lo\u0301pez\u20DD is not a name."] }], cooldowns: [{ when: "Pull", player: "JOSE\u0301 LO\u0301PEZ", ability: "Heroism" }] } });
  const saved = (await run.read(result.id ?? 0))?.strategy;

  assert.equal(saved?.summary, "José and José lead.");
  assert.deepEqual(saved?.phases[0]?.lines, ["José: tank.", "jose\u0301 lo\u0301pez\u20DD is not a name.".normalize("NFC")], "a mark after the name is part of the word");
  assert.equal(saved?.cooldowns[0]?.player, "José");
});

test("an owner that is a bare shared first name, or not a character, is a warning, and a full name that is not ours is not changed", async t => {
  const run = await openStrategy(t);
  roster(run.database, [["Briar", "Reed", LEAD], ["Cedar", "Cedar", GM], ["Cedar", "Dread", GM]]);
  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, cooldowns: [{ when: "Pull", player: "Cedar", ability: "Shield Wall" }, { when: "Pull", player: "Nobody Known", ability: "Heroism" }, { when: "Pull", player: "Briar", ability: "Power Infusion" }] } });
  const warnings = Schema.decodeUnknownSync(Schema.Array(Schema.String))(result["warnings"]);

  assert.equal(warnings.length, 2);
  assert.match(warnings[0] ?? "", /Two characters have the first name Cedar\. Write the full name/u);
  assert.match(warnings[1] ?? "", /not characters of the guild: Nobody Known\./u);
  assert.equal(run.database.prepare("SELECT json_extract(content, '$.cooldowns[1].player') AS player FROM boss_strategies").get()?.["player"], "Nobody Known");
});

test("a strategy that breaks the format is refused with the reason, and a draft outside the forum is refused", async t => {
  const run = await openStrategy(t);

  const many = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, phases: Array.from({ length: 6 }, () => ({ name: "Phase", lines: ["A line."] })) } });
  const noPhase = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, phases: [] } });

  assert.match(many.error ?? "", /does not fit the format.*phases/u);
  assert.match(noPhase.error ?? "", /does not fit the format/u);
  assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body }, { channelId: OTHER_POST })).error ?? "", /not a post in the strategy forum/u);
  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM boss_strategies").get()?.["n"]), 0);
  assert.equal(run.fake.posts.length, 0);
});

function press(customId: string, actorId: string, type: 3 | 5 = 3, values: ReadonlyMap<string, string> = new Map()): CommandComponentInput {
  return { id: "interaction-1", type, actorId, token: "token", channelId: POST, customId, values, selectedValues: [], messageId: null };
}

const reply = async (response: Response | null) => Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.optional(Schema.String), title: Schema.optional(Schema.String), components: Schema.optional(Schema.Unknown) }) }))(await response?.json());

async function drafted(run: ReturnType<typeof open>, boss = "Kael'thas", who = LEAD, change: Readonly<Record<string, Json>> = {}) {
  const result = await run.tool(who, "draft_boss_strategy", { boss, content: { ...body, ...change } });

  assert.equal(result.outcome, "drafted", result.error);
  const id = result.id ?? 0;
  const context: WithDbContext<StrategyContext> = { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: "2026-12-05T19:00:00.000Z" };

  return {
    id,
    context,
    button: async (action: string) => {
      const current = await run.read(id);
      const rev = current === null ? "00000000" : await strategyRevision(current.strategy);

      return signCommandId("strat", action, strategyRef(id, rev), SECRET);
    },
  };
}

test("Confirm makes the draft live, closes the message buttons, and a second Confirm changes nothing", async t => {
  const run = await openStrategy(t);
  const { id, context, button } = await drafted(run);

  const first = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("confirm"), LEAD), context)));

  assert.equal(first.data.content, "Done. It is live for every raid.");
  const live = await run.read(id);

  assert.equal(live?.status, "live");
  assert.equal(live?.decided_by, LEAD);
  const edit = run.fake.edits.at(-1);

  assert.match(edit?.body.content ?? "", /^Boss strategy · Kael'thas\nLive for every raid\. Confirmed by <@900000000000000002>\./u);
  assert.deepEqual(edit?.body.components, [], "the buttons are gone");
  assert.match(edit?.body.embeds?.[0]?.description ?? "", /Kael'thas/u, "the text stays");
  assert.deepEqual(edit?.body.allowed_mentions.parse, []);
  const edits = run.fake.edits.length;

  const second = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("confirm"), LEAD), context)));

  assert.equal(second.data.content, "This strategy is live already.");
  assert.equal(run.fake.edits.length, edits, "the second click edits nothing");
  assert.equal((await run.read(id))?.decided_at, "2026-12-05T19:00:00.000Z");
  assert.equal(run.fake.posts.length, 1, "Confirm posts nothing new");
});

test("Confirm makes a draft that an officer made from a DM live and edits its message in the selected post", async t => {
  const run = await openStrategy(t);
  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body, thread: POST }, { channelId: DM, dm: true });

  assert.equal(result.outcome, "drafted");
  const id = result.id ?? 0;
  const messageId = run.fake.messages[0]?.id;
  const context: WithDbContext<StrategyContext> = { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: "2026-12-05T19:00:00.000Z" };

  const savedDraft = await run.read(id);

  assert.ok(savedDraft);
  const answer = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await signCommandId("strat", "confirm", strategyRef(id, await strategyRevision(savedDraft.strategy)), SECRET), LEAD), context)));

  assert.equal(answer.data.content, "Done. It is live for every raid.");
  const live = await run.read(id);

  assert.deepEqual([live?.status, live?.thread_id, live?.message_id, live?.decided_by], ["live", POST, messageId, LEAD]);
  const edit = run.fake.edits.at(-1);

  assert.equal(edit?.id, messageId, "the message of the selected post is edited");
  assert.match(edit?.body.content ?? "", /^Boss strategy · Kael'thas\nLive for every raid\./u);
  assert.deepEqual(edit?.body.components, []);
  assert.equal(run.fake.posts.length, 1);
});

test("a DM draft cannot publish a held raid or its roster in a post that members can see, and a post draft cannot either", async t => {
  const run = await openStrategy(t);
  seedRaid(run.database);
  const inDm = { channelId: DM, dm: true } as const;
  const reference = Schema.decodeUnknownSync(rosterRead)(await run.tool(LEAD, "read_strategy_post", { raid: 1, thread: POST }, inDm)).roster.reference;

  assert.match(reference ?? "", /^[0-9a-f]{12}$/u, "an officer reads the roster of a visible raid in a DM");
  const roster = { raid: 1, rosterRef: reference ?? "" };
  assert.equal((await run.tool(LEAD, "draft_boss_strategy", { boss: "Vashj", content: seatedBody("Brindle"), thread: POST, ...roster }, inDm)).outcome, "drafted", "a raid that members can see is drafted as before");
  assert.equal(run.fake.posts.length, 1);

  run.database.prepare("UPDATE raids SET held_until = '2026-12-30T00:00:00Z' WHERE id = 1").run();
  const held = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: seatedBody("Brindle"), thread: POST, ...roster }, inDm);

  assert.match(held.error ?? "", /raid is held/u);
  assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body, thread: POST, raid: 1 }, inDm)).error ?? "", /raid is held/u, "a held raid is refused without a roster too");
  assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: seatedBody("Brindle"), ...roster })).error ?? "", /raid is held/u, "the same draft inside the post is refused too");
  assert.equal(run.fake.posts.length, 1, "nothing more was posted");
  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM boss_strategies").get()?.["n"]), 1);
  assert.equal(JSON.stringify(run.fake.posts).includes("Karazhan"), true, "the first post named the visible raid");
  assert.equal((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body, thread: POST }, inDm)).outcome, "drafted", "a draft by role without a raid still works");
  assert.equal(JSON.stringify(run.fake.posts.at(-1)).includes("Karazhan"), false, "the role draft names no raid");
});

test("a new Confirm for the same boss replaces the old live strategy", async t => {
  const run = await openStrategy(t);
  const first = await drafted(run);
  await runPrepared(first.context.env, prepareBossStrategyComponent(press(await first.button("confirm"), LEAD), first.context));
  const second = await drafted(run, "Kael'thas", GM, { summary: "A new plan." });

  assert.notEqual(second.id, first.id);
  await runPrepared(second.context.env, prepareBossStrategyComponent(press(await second.button("confirm"), GM), second.context));
  assert.equal((await run.read(first.id))?.status, "replaced");
  assert.equal((await run.read(second.id))?.status, "live");

  const old = await reply(await runPrepared(first.context.env, prepareBossStrategyComponent(press(await first.button("confirm"), LEAD), first.context)));

  assert.match(old.data.content ?? "", /closed already/u, "a replaced strategy cannot be confirmed again");
  assert.equal((await run.read(second.id))?.status, "live");
  assert.ok(run.fake.edits.some(edit => /Replaced by a newer strategy\./u.test(edit.body.content ?? "")), "the old live message says it was replaced");
});

test("an older draft cannot go live over a newer live strategy", async t => {
  const run = await openStrategy(t);
  const older = await drafted(run);
  const newer = await drafted(run, "Kael'thas", GM, { summary: "A new plan." });

  await runPrepared(newer.context.env, prepareBossStrategyComponent(press(await newer.button("confirm"), GM), newer.context));
  const late = await reply(await runPrepared(older.context.env, prepareBossStrategyComponent(press(await older.button("confirm"), LEAD), older.context)));

  assert.match(late.data.content ?? "", /newer strategy for Kael'thas is live/u);
  assert.equal((await run.read(newer.id))?.status, "live");
});

test("Discard closes the draft, and a discarded draft cannot be confirmed", async t => {
  const run = await openStrategy(t);
  const { id, context, button } = await drafted(run);

  assert.equal((await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("discard"), LEAD), context)))).data.content, "Discarded.");
  assert.equal((await run.read(id))?.status, "discarded");
  assert.match(run.fake.edits.at(-1)?.body.content ?? "", /Discarded by <@900000000000000002>\./u);
  assert.deepEqual(run.fake.edits.at(-1)?.body.components, []);

  const confirm = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("confirm"), LEAD), context)));

  assert.match(confirm.data.content ?? "", /closed already/u);
  assert.equal((await run.read(id))?.status, "discarded");
  assert.match((await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("discard"), LEAD), context)))).data.content ?? "", /closed already/u);
});

test("only the GM or a raid lead can press the buttons, and a bad or unknown id does nothing", async t => {
  const run = await openStrategy(t);
  const { id, context, button } = await drafted(run);

  for (const who of [OFFICER, RAIDER, "900000000000000099"]) {
    for (const action of ["confirm", "edit", "discard"]) {
      const refused = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button(action), who), context)));

      assert.equal(refused.data.content, "Only a raid lead or the GM can decide on a boss strategy.", `${who} ${action}`);
    }
  }

  assert.equal((await run.read(id))?.status, "draft");
  assert.equal(await runPrepared(context.env, prepareBossStrategyComponent(press(await signCommandId("prep", "confirm", String(id), SECRET), LEAD), context)), null, "another scope is not ours");
  assert.equal(await runPrepared(context.env, prepareBossStrategyComponent(press(`${await button("confirm")}x`, LEAD), context)), null, "a bad signature is not ours");
  assert.equal((await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await signCommandId("strat", "confirm", strategyRef(9999, "00000000"), SECRET), LEAD), context)))).data.content, "I can't find that strategy.");
  assert.equal((await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("confirm"), GM), context)))).data.content, "Done. It is live for every raid.", "the GM can press");
});

test("Edit opens the text in a modal, saves a valid edit to the draft and its message, and keeps the draft when the text is wrong", async t => {
  const run = await openStrategy(t);
  const { id, context, button } = await drafted(run);
  const record = await run.read(id);

  const modal = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("edit"), LEAD), context)));

  assert.equal(modal.data.title, "Edit boss strategy");
  const field = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String, value: Schema.String, max_length: Schema.Finite })) })))(modal.data.components)[0]?.components[0];

  assert.ok(record);
  assert.equal(field?.value, strategyToEditText(record.strategy));
  assert.equal(field?.max_length, 4_000);

  const changed = (field?.value ?? "").replace("Kill {star} first.", "Kill {moon} first.");
  const saved = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("edit"), LEAD, 5, new Map([["text", changed]])), context)));

  assert.equal(saved.data.content, "Saved. A raid lead can confirm it now.");
  assert.equal((await run.read(id))?.strategy.phases[0]?.lines[1], "Kill {moon} first.");
  assert.match(run.fake.edits.at(-1)?.body.embeds?.[0]?.description ?? "", /⚪ first/u);
  assert.ok(run.fake.edits.at(-1)?.body.components, "the buttons stay on a draft");
  assert.match(run.fake.edits.at(-1)?.body.content ?? "", /^Boss strategy draft · Kael'thas/u);

  const wrong = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("edit"), LEAD, 5, new Map([["text", "- a line with no phase"]])), context)));

  assert.match(wrong.data.content ?? "", /^I did not save it\. Line 1: put a ## phase name/u);
  assert.equal((await run.read(id))?.strategy.phases[0]?.lines[1], "Kill {moon} first.", "the draft is as it was");

  const highDurability = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("edit"), LEAD, 5, new Map([["text", "## P1\n- ok\nDURABILITY: 105"]])), context)));

  assert.equal(highDurability.data.content, "I did not save it. pull_check min_durability_pct: Too big: expected number to be <=100");

  roster(run.database, [["Brindle", "Stone", LEAD]]);
  const named = changed.replace("Kill {moon} first.", "Brindle Stone: kill {moon} first.");

  await runPrepared(context.env, prepareBossStrategyComponent(press(await button("edit"), LEAD, 5, new Map([["text", named]])), context));
  assert.equal((await run.read(id))?.strategy.phases[0]?.lines[1], "Brindle: kill {moon} first.");

  await runPrepared(context.env, prepareBossStrategyComponent(press(await button("discard"), LEAD), context));
  assert.match((await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("edit"), LEAD), context)))).data.content ?? "", /closed already/u, "no modal for a closed draft");
  assert.match((await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("edit"), LEAD, 5, new Map([["text", changed]])), context)))).data.content ?? "", /closed already/u);
});

test("failed Discord PATCH after edit offers Refresh, rejects Confirm on the stale card, and confirms after Refresh", async t => {
  const run = await openStrategy(t);
  const { id, context } = await drafted(run);

  const postedRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
    components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })),
  })))(run.fake.posts[0]?.components);

  const cardAButton = (label: string) => postedRows[0]?.components.find(item => item.label === label)?.custom_id ?? "";
  const modalAResponse = await runPrepared(context.env, prepareBossStrategyComponent(press(cardAButton("Edit"), LEAD), context));
  const modalCustomId = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ custom_id: Schema.String }) }))(await modalAResponse?.json()).data.custom_id;
  const recordA = await run.read(id);

  assert.ok(recordA);
  const textB = strategyToEditText(recordA.strategy).replace("Kill {star} first.", "Kill {triangle} first.");

  const failingTransport: typeof fetch = async (input, init) => {
    if ((init?.method ?? "GET") === "PATCH") return new Response("error", { status: 500 });

    return run.fake.transport(input, init);
  };

  const failingContext: WithDbContext<StrategyContext> = {
    ...context,
    transport: withDiscordGlobalLimit(failingTransport, createDiscordGlobalLimit()),
  };

  const savedReply = await reply(await runPrepared(failingContext.env, prepareBossStrategyComponent(press(modalCustomId, LEAD, 5, new Map([["text", textB]])), failingContext)));

  assert.match(savedReply.data.content ?? "", /could not update|refresh/iu);

  const refreshRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
    components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })),
  })))(savedReply.data.components);

  const refreshId = refreshRows[0]?.components[0]?.custom_id ?? "";

  assert.ok(refreshId.length > 0 && refreshId.length <= 100);
  const staleConfirm = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(cardAButton("Confirm"), LEAD), context)));

  assert.match(staleConfirm.data.content ?? "", /changed/iu);
  assert.equal((await run.read(id))?.status, "draft");

  const refreshed = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(refreshId, LEAD), context)));

  assert.match(refreshed.data.content ?? "", /updated|refreshed/iu);
  assert.equal((await run.read(id))?.status, "draft");
  const repairedEdit = run.fake.edits.at(-1);

  assert.match(repairedEdit?.body.embeds?.[0]?.description ?? "", /🟢 first/u);

  const cardBRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
    components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })),
  })))(repairedEdit?.body.components);

  const cardBConfirm = cardBRows[0]?.components.find(item => item.label === "Confirm")?.custom_id ?? "";
  const liveReply = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(cardBConfirm, LEAD), context)));

  assert.equal(liveReply.data.content, "Done. It is live for every raid.");
  assert.equal((await run.read(id))?.status, "live");
});

test("two concurrent edit modals commit only the first edit when interleaved before UPDATE, and discard refuses a newer edit", async t => {
  const run = await openStrategy(t);
  const { id, context } = await drafted(run);

  const postedRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
    components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })),
  })))(run.fake.posts[0]?.components);

  const editButton = postedRows[0]?.components.find(item => item.label === "Edit")?.custom_id ?? "";
  const modal1 = await runPrepared(context.env, prepareBossStrategyComponent(press(editButton, LEAD), context));
  const modal2 = await runPrepared(context.env, prepareBossStrategyComponent(press(editButton, GM), context));
  const modal1Id = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ custom_id: Schema.String }) }))(await modal1?.json()).data.custom_id;
  const modal2Id = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ custom_id: Schema.String }) }))(await modal2?.json()).data.custom_id;
  const initial = await run.read(id);

  assert.ok(initial);
  const textB = strategyToEditText(initial.strategy).replace("Kill {star} first.", "Kill {moon} first.");
  const textC = strategyToEditText(initial.strategy).replace("Kill {star} first.", "Kill {square} first.");
  let editInterleaved = false;

  const racingEditDb: D1Database = {
    prepare: (query: string) => {
      const inner = run.d1.prepare(query);

      if (!query.includes("UPDATE boss_strategies SET content = ?")) return inner;

      return {
        ...inner,
        bind: (...values) => {
          const bound = inner.bind(...values);

          return {
            ...bound,
            run: async () => {
              if (!editInterleaved) {
                editInterleaved = true;
                const firstSave = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(modal1Id, LEAD, 5, new Map([["text", textB]])), context)));

                assert.equal(firstSave.data.content, "Saved. A raid lead can confirm it now.");
              }

              return bound.run();
            },
          };
        },
      };
    },
    batch: statements => run.d1.batch(statements),
  };

  const secondSave = await reply(await runPrepared({ ...context.env, DB: racingEditDb }, prepareBossStrategyComponent(press(modal2Id, GM, 5, new Map([["text", textC]])), context)));

  assert.equal(editInterleaved, true);
  assert.match(secondSave.data.content ?? "", /changed/iu);
  assert.equal((await run.read(id))?.strategy.phases[0]?.lines[1], "Kill {moon} first.");

  const afterB = await run.read(id);

  assert.ok(afterB);
  const cardBDiscard = await signCommandId("strat", "discard", strategyRef(id, await strategyRevision(afterB.strategy)), SECRET);
  const textD = strategyToEditText(afterB.strategy).replace("Kill {moon} first.", "Kill {diamond} first.");
  const parsedD = parseStrategyEditText(textD, afterB.strategy.boss, afterB.strategy.pull_check.consumable_ids);

  assert.equal(parsedD.ok, true);
  let discardInterleaved = false;

  const racingDiscardDb: D1Database = {
    prepare: (query: string) => {
      const inner = run.d1.prepare(query);

      if (!query.includes("UPDATE boss_strategies SET status = 'discarded'")) return inner;

      return {
        ...inner,
        bind: (...values) => {
          const bound = inner.bind(...values);

          return {
            ...bound,
            run: async () => {
              if (!discardInterleaved && parsedD.ok) {
                discardInterleaved = true;
                assert.equal(await runEffect(run.d1, Effect.flatMap(StrategyStore, store => store.updateDraft(id, parsedD.strategy, afterB.strategy))), true);
              }

              return bound.run();
            },
          };
        },
      };
    },
    batch: statements => run.d1.batch(statements),
  };

  const staleDiscard = await reply(await runPrepared({ ...context.env, DB: racingDiscardDb }, prepareBossStrategyComponent(press(cardBDiscard, LEAD), context)));

  assert.equal(discardInterleaved, true);
  assert.match(staleDiscard.data.content ?? "", /changed/iu);
  assert.equal((await run.read(id))?.status, "draft");
  assert.equal((await run.read(id))?.strategy.phases[0]?.lines[1], "Kill {diamond} first.");

  const rev = await strategyRevision(afterB.strategy);

  for (const largeId of [Number.MAX_SAFE_INTEGER, 9_223_372_036_854_775_807n]) {
    for (const action of ["confirm", "edit", "discard", "refresh"]) {
      const signed = await signCommandId("strat", action, strategyRef(largeId, rev), SECRET);

      assert.ok(signed.length <= 100, `${action} for ${String(largeId)} was ${signed.length} chars`);
    }
  }
});

test("two rows of one character in fancy and plain letters do not share a first name", () => {
  const names = strategyNames([{ first: "Alder", last: "Stone" }, { first: "𝔞𝔩𝔡𝔢𝔯", last: "𝔰𝔱𝔬𝔫𝔢" }, { first: "Briar", last: "Reed" }]);

  assert.equal(names.shared.size, 0);
  assert.equal(names.shorten("Alder Stone: Power Infusion"), "Alder: Power Infusion");
  assert.equal(names.expand("Alder", () => true), "Alder Stone", "the first row gives the addon its name");
});

test("a line that names a class its players do not play is a warning", async t => {
  const run = await openStrategy(t);
  roster(run.database, [["Orla", "Flint", LEAD], ["Kestrel", "Wren", GM], ["Brindle", "Stone", GM]]);
  run.database.prepare("UPDATE characters SET class = 'hunter' WHERE first_name IN ('Orla', 'Kestrel')").run();
  const lines = ["Orla, Kestrel: Warlocks stay on boss.", "Orla: hunter's mark on boss.", "Brindle: warrior taunt swap.", "Healers: warlocks get no heals."];
  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, phases: [{ name: "Adds", lines }] } });
  const warnings = Schema.decodeUnknownSync(Schema.Array(Schema.String))(result["warnings"]);

  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /"Orla, Kestrel: Warlocks stay on boss\." calls Orla \(hunter\), Kestrel \(hunter\) warlock\./u);
  assert.doesNotMatch(warnings[0] ?? "", /Brindle|Healers/u);
});

test("pull check names take the exact Wowhead name, and a name that is not one item is a warning", async t => {
  const run = await openStrategy(t);
  const pull_check = { buffs: ["prayer of fortitude"], consumables: ["flask of the titans", "Nature resist potions"], resistances: [] };
  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, pull_check } });
  const saved = (await run.read(result.id ?? 0))?.strategy.pull_check;
  const warnings = Schema.decodeUnknownSync(Schema.Array(Schema.String))(result["warnings"]);

  assert.deepEqual(saved?.buffs, ["Prayer of Fortitude"]);
  assert.deepEqual(saved?.consumables, ["Flask of the Titans", "Nature resist potions"]);
  const pullWarnings = warnings.filter(text => text.startsWith("The pull check"));

  assert.equal(pullWarnings.length, 1);
  assert.match(pullWarnings[0] ?? "", /"Nature resist potions" is not the exact name of an item\. Wowhead has: Greater Nature Protection Potion, Nature Protection Potion\./u);
});

test("a line that repeats a cooldown, holds a mana cooldown or points at other rows is a warning, and a job line is not", async t => {
  const run = await openStrategy(t);
  roster(run.database, [["Cedar", "Cedar", LEAD], ["Linden", "Brook", GM], ["Tamsin", "Grove", GM]]);
  const lines = ["Tamsin: Innervate at 50% boss.", "Cedar, Linden: Recklessness once each, never on the same Horror.", "Horror 1-2 owners: repeat on Horror 5 (3:34) and 6 (4:19).", "All: swap to Horror, back to boss."];
  const cooldowns = [{ when: "Horror 3 (2:04)", player: "Linden", ability: "Recklessness" }, { when: "Horror 4 (2:49)", player: "Cedar", ability: "Death Wish + Recklessness" }];
  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, phases: [{ name: "Adds", lines }], cooldowns } });
  const moved = Schema.decodeUnknownSync(Schema.Array(Schema.String))(result["warnings"]).filter(text => text.startsWith("These lines hold a cooldown"));

  assert.equal(moved.length, 1);
  assert.match(moved[0] ?? "", /"Tamsin: Innervate at 50% boss\." "Cedar, Linden: Recklessness once each, never on the same Horror\." "Horror 1-2 owners: repeat on Horror 5 \(3:34\) and 6 \(4:19\)\."/u);
  assert.doesNotMatch(moved[0] ?? "", /All: swap/u);
});

test("a new draft can list 24 cooldowns, so each later add gets its own rows", async t => {
  const run = await openStrategy(t);
  const cooldowns = Array.from({ length: 24 }, (_, index) => ({ when: `Horror ${String(Math.floor(index / 4) + 1)}`, player: "Brindle", ability: "Rapid Fire" }));
  const ok = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, cooldowns } });
  const over = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, cooldowns: [...cooldowns, { when: "Horror 7", player: "Brindle", ability: "Rapid Fire" }] } });

  assert.equal(ok["outcome"], "drafted");
  assert.match(String(over["error"]), /cooldowns/u);
});

const GREATER = "Greater Nature Protection Potion";

const NATURE_IDS = [{ name: GREATER, item_id: 13458, aura_spell_id: 17546 }];

async function openStrategy(t: { after(run: () => void): void }, history: FakeMessage[] = [], wowhead?: WowheadData) {
  const run = open(history, wowhead);

  t.after(() => {
    run.database.close();
  });
  await run.setup();

  return run;
}

const savedCheck = async (run: ReturnType<typeof open>, id: number | undefined) => (await run.read(id ?? 0))?.strategy.pull_check;

test("a lost lease during a game lookup stops the strategy draft before it is saved", async t => {
  const run = await openStrategy(t);
  const transport = run.fake.transport;
  const lost = new LeaseLost("run closed");

  run.fake.transport = async (input, init) => {
    if (new URL(input instanceof Request ? input.url : String(input)).hostname === "www.wowhead.com") throw lost;

    return transport(input, init);
  };

  const content = { ...body, pull_check: { buffs: [], consumables: ["Test Potion"], resistances: [] } };

  await assert.rejects(run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content }), error => error === lost);
  assert.deepEqual(run.database.prepare("SELECT id FROM boss_strategies").all(), []);
  assert.equal(run.fake.posts.length, 0);
});

test("a draft takes the item ID and the Use effect spell of each consumable from Wowhead, never from the model, and shows none of them", async t => {
  const run = await openStrategy(t);
  const pull_check = { buffs: [], consumables: ["greater nature protection potion", "Nature resist potions"], resistances: [], consumable_ids: [{ name: "greater nature protection potion", item_id: 999, aura_spell_id: 998 }] };
  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, pull_check } });
  const saved = await savedCheck(run, result.id);

  assert.equal(result.outcome, "drafted", result.error);
  assert.deepEqual(saved?.consumables, [GREATER, "Nature resist potions"]);
  assert.deepEqual(saved?.consumable_ids, NATURE_IDS, "the model's IDs are gone, and a name that is not an item has no ID");
  assert.equal(run.fake.wowheadCalls.filter(path => path.startsWith("/forever/tooltip")).length, 1, "one tooltip, for the one exact item");
  assert.ok(run.fake.wowheadCalls.length <= 2 * pull_check.consumables.length, "at most one search and one tooltip for each name");
  const shown = JSON.stringify([result, run.fake.posts]);

  assert.doesNotMatch(shown, /13458|17546|item_id|aura_spell_id|consumable_ids/u, "the draft message and the tool result hold no ID");
  assert.doesNotMatch(strategyToEditText((await run.read(result.id ?? 0))?.strategy ?? assert.fail("no draft")), /13458|17546/u);
});

test("the agent tool takes no consumable IDs in its input schema", async t => {
  const run = open();
  t.after(() => run.database.close());
  const tool = (effectTools(run.env, bossStrategyTools(run.env, withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), { requester: LEAD, requestId: "1", channelId: POST, now: NOW }))).find(item => item.definition.function.name === "draft_boss_strategy");

  assert.ok(tool);
  assert.doesNotMatch(JSON.stringify(tool.definition.function.parameters), /consumable_ids|item_id|aura_spell_id/u);
});

const POTION = { type: 3, id: 100, name: "Test Potion" };

const IDS_CASES: readonly { readonly why: string; readonly data: WowheadData; readonly ids: readonly Record<string, number | string>[] | undefined }[] = [
  { why: "one exact item and one linked Use spell", data: { rows: [POTION], tooltips: new Map([[100, useLink(200)]]) }, ids: [{ name: "Test Potion", item_id: 100, aura_spell_id: 200 }] },
  { why: "two Use spells", data: { rows: [POTION], tooltips: new Map([[100, `${useLink(200)}${useLink(201)}`]]) }, ids: [{ name: "Test Potion", item_id: 100 }] },
  { why: "links that are not a Use effect", data: { rows: [POTION], tooltips: new Map([[100, '<span class="q2">Equip: <a href="/forever/spell=300/x">Gain.</a></span> Requires <a href="/forever/spell=301/y">Alchemy</a>']]) }, ids: [{ name: "Test Potion", item_id: 100 }] },
  { why: "a Use line with no spell link next to it", data: { rows: [POTION], tooltips: new Map([[100, '<span class="q2">Use: Restores health. <a href="/forever/spell=302/z">Lasts</a></span>']]) }, ids: [{ name: "Test Potion", item_id: 100 }] },
  { why: "no tooltip", data: { rows: [POTION], tooltips: new Map() }, ids: [{ name: "Test Potion", item_id: 100 }] },
  { why: "a spell ID over 2147483647", data: { rows: [POTION], tooltips: new Map([[100, useLink(2_147_483_648)]]) }, ids: [{ name: "Test Potion", item_id: 100 }] },
  { why: "two items with the exact name", data: { rows: [POTION, { ...POTION, id: 101 }], tooltips: new Map([[100, useLink(200)], [101, useLink(201)]]) }, ids: undefined },
  { why: "a spell of the same name and no item", data: { rows: [{ type: 6, id: 100, name: "Test Potion" }], tooltips: new Map([[100, useLink(200)]]) }, ids: undefined },
  { why: "Wowhead is down", data: { rows: [POTION], tooltips: new Map(), down: true }, ids: undefined },
];

for (const { why, data, ids } of IDS_CASES) {
  test(`a draft adds only the IDs that Wowhead confirms: ${why}`, async t => {
    const run = await openStrategy(t, [], data);
    const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, pull_check: { buffs: [], consumables: ["Test Potion"], resistances: [] } } });
    const saved = await savedCheck(run, result.id);

    assert.equal(result.outcome, "drafted", result.error);
    assert.deepEqual(saved?.consumables, ["Test Potion"], "the name stays");

    if (ids === undefined) assert.equal(saved !== undefined && "consumable_ids" in saved, false, "an old-style plan: names only");
    else assert.deepEqual(saved?.consumable_ids, ids);
  });
}

test("ten consumables take at most one search and one tooltip each", async t => {
  const names = Array.from({ length: 10 }, (_, index) => `Potion ${index}`);
  const rows = names.map((name, index) => ({ type: 3, id: 500 + index, name }));
  const run = await openStrategy(t, [], { rows, tooltips: new Map(rows.map(row => [row.id, useLink(row.id + 1_000)])) });
  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: { ...body, pull_check: { buffs: [], consumables: names, resistances: [] } } });

  assert.equal(result.outcome, "drafted", result.error);
  assert.equal((await savedCheck(run, result.id))?.consumable_ids?.length, 10);
  assert.ok(run.fake.wowheadCalls.length <= 20, `${run.fake.wowheadCalls.length} requests`);
});

test("a Discord edit keeps the IDs of a consumable whose name did not change, drops them when the name changes, and never asks Wowhead", async t => {
  const run = await openStrategy(t);
  const { id, context, button } = await drafted(run, "Kael'thas", LEAD, { pull_check: { buffs: [], consumables: [GREATER, "Flask of the Titans"], resistances: [] } });
  const idsOf = async () => (await savedCheck(run, id))?.consumable_ids;
  const edit = async (text: string) => reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("edit"), LEAD, 5, new Map([["text", text]])), context)));

  assert.deepEqual(await idsOf(), [...NATURE_IDS, { name: "Flask of the Titans", item_id: 13510, aura_spell_id: 17626 }]);
  const text = strategyToEditText((await run.read(id))?.strategy ?? assert.fail("no draft"));

  run.fake.wowheadCalls.length = 0;
  assert.equal((await edit(`${text}\nBUFF: Prayer of Fortitude`)).data.content, "Saved. A raid lead can confirm it now.");
  assert.equal((await idsOf())?.length, 2, "the names are the same, so the IDs stay");

  await edit(text.replace(`CONSUMABLE: ${GREATER}`, "CONSUMABLE: Nature Protection Potion"));
  assert.deepEqual(await idsOf(), [{ name: "Flask of the Titans", item_id: 13510, aura_spell_id: 17626 }], "the old IDs do not move to the new name");

  await edit(text);
  assert.deepEqual(await idsOf(), [{ name: "Flask of the Titans", item_id: 13510, aura_spell_id: 17626 }], "the name came back, the IDs did not");

  await edit(text.replace(/CONSUMABLE: .*\n?/gu, ""));
  assert.equal((await savedCheck(run, id))?.consumable_ids, undefined, "no consumables, no IDs");
  assert.equal(run.fake.wowheadCalls.length, 0, "an edit makes no Wowhead request");
});

test("Confirm makes live exactly the IDs of the saved draft, and the addon reply shows none for a renamed consumable", async t => {
  const run = await openStrategy(t);
  const { id, context, button } = await drafted(run, "Kael'thas", LEAD, { pull_check: { buffs: [], consumables: [GREATER], resistances: [] } });
  const text = strategyToEditText((await run.read(id))?.strategy ?? assert.fail("no draft"));

  await runPrepared(context.env, prepareBossStrategyComponent(press(await button("edit"), LEAD, 5, new Map([["text", text.replace(GREATER, "Nature Protection Potion")]])), context));
  assert.equal((await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("confirm"), LEAD), context)))).data.content, "Done. It is live for every raid.");
  const [live] = (await runEffect(run.env.DB, buildStrategyReply())).strategies;

  assert.deepEqual(live?.pull_check.consumables, ["Nature Protection Potion"]);
  assert.equal(live !== undefined && "consumable_ids" in live.pull_check, false);
});

test("a confirmed strategy with IDs goes to the addon reply with the same names and IDs", async t => {
  const run = await openStrategy(t);
  const { id, context, button } = await drafted(run, "Kael'thas", LEAD, { pull_check: { buffs: [], consumables: [GREATER], resistances: [] } });

  await runPrepared(context.env, prepareBossStrategyComponent(press(await button("confirm"), LEAD), context));
  const [live] = (await runEffect(run.env.DB, buildStrategyReply())).strategies;

  assert.equal(live?.id, id);
  assert.deepEqual(live?.pull_check.consumable_ids, NATURE_IDS);
  assert.deepEqual(live?.pull_check.consumables, [GREATER]);
});

function seedRaid(database: ReturnType<typeof open>["database"]): void {
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size) VALUES (1, '2026-12-09T01:30:00Z', '2026-12-09T03:30:00Z', 'Karazhan', 10), (2, '2026-12-16T01:30:00Z', '2026-12-16T03:30:00Z', 'Gruul', 10)").run();

  for (const [id, first, last, className, spec, role, member, main] of [
    [1, "Brindle", "Stone", "warrior", "protection", "tank", LEAD, 1], [2, "Orla", "Fell", "warlock", "destruction", "ranged", GM, 1],
    [3, "Quill", "Ash", "mage", "fire", "ranged", OFFICER, 1], [4, "Kestrel", "Vale", "priest", "holy", "healer", OFFICER, 0], [5, "Rae", "Dunn", "rogue", "combat", "melee", RAIDER, 1],
  ] as const) database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, member, first, last, className, spec, role, main);

  confirmProposal(database, "p1", "2026-12-08T10:00:00Z", [[LEAD, 1, "tank", "main"], [GM, 2, "ranged", "main"], [OFFICER, 4, "healer", "main"], [RAIDER, 5, "melee", "reserve"]]);
}

function confirmProposal(database: ReturnType<typeof open>["database"], id: string, at: string, seats: readonly (readonly [string, number, string, string])[]): void {
  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES (?, 1, ?, 'confirmed', '2026-12-20T00:00:00Z', ?, ?, ?)").run(id, LEAD, at, LEAD, at);
  seats.forEach(([member, character, role, kind], index) => {
    database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES (?, 1, ?, ?, ?, ?, ?, 'in', ?)").run(id, member, character, role, kind, index + 1, at);
    database.prepare("INSERT OR REPLACE INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, ?, ?)").run(member, character, kind === "main" ? "in" : "reserve", at);
  });
}

const rosterRead = Schema.Struct({
  roster: Schema.Struct({
    raid: Schema.Struct({ id: Schema.Finite, instance: Schema.String, title: Schema.String, startsAt: Schema.String }),
    confirmed: Schema.Boolean,
    reference: Schema.optional(Schema.String),
    seats: Schema.optional(Schema.Array(Schema.Struct({ character: Schema.String, owner: Schema.String, class: Schema.String, spec: Schema.String, role: Schema.String, gap: Schema.optional(Schema.String) }))),
  }),
});

const readRoster = async (run: ReturnType<typeof open>, raid = 1) => Schema.decodeUnknownSync(rosterRead)(await run.tool(LEAD, "read_strategy_post", { raid })).roster;

const referenceOf = async (run: ReturnType<typeof open>, raid = 1): Promise<string> => (await readRoster(run, raid)).reference ?? assert.fail("no reference");

const seatedBody = (cooldownPlayer: string, line = "{skull} tanks the boss.") => ({ ...body, phases: [{ name: "Phase 1", lines: [line] }], cooldowns: [{ when: "Phase 2 start", player: cooldownPlayer, ability: "Rallying Cry" }] });

test("read_strategy_post with a raid gives the confirmed seats with the alt, class, spec and role, the gaps, no reserve and no Discord ID", async t => {
  const run = await openStrategy(t);
  seedRaid(run.database);
  run.database.prepare("INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES (?, '2026-12-08', '2026-12-08', ?)").run(GM, NOW);
  run.database.prepare("UPDATE signups SET state = 'out', updated_at = ? WHERE raid_id = 1 AND member_id = ?").run(NOW, OFFICER);

  const result = await run.tool(LEAD, "read_strategy_post", { raid: 1 });
  const { roster } = Schema.decodeUnknownSync(rosterRead)(result);

  assert.deepEqual(roster.raid, { id: 1, instance: "Karazhan", title: "", startsAt: "2026-12-09T01:30:00Z" });
  assert.equal(roster.confirmed, true);
  assert.match(roster.reference ?? "", /^[0-9a-f]{12}$/u);
  assert.deepEqual(roster.seats, [
    { character: "Brindle Stone", owner: "Brindle", class: "warrior", spec: "protection", role: "tank" },
    { character: "Orla Fell", owner: "Orla", class: "warlock", spec: "destruction", role: "ranged", gap: "absent" },
    { character: "Kestrel Vale", owner: "Kestrel", class: "priest", spec: "holy", role: "healer", gap: "withdrawn" },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /Rae|Quill|90000000000000000/u, "no reserve, no unseated main, no Discord ID");
});

test("read_strategy_post with a raid that has no confirmed roster gives none, and never a guess from signups; an unknown or cancelled raid is refused", async t => {
  const run = await openStrategy(t);
  seedRaid(run.database);
  run.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (2, ?, 1, 'in', ?)").run(LEAD, NOW);
  run.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (3, '2026-12-23T01:30:00Z', '2026-12-23T03:30:00Z', 'Gruul', 10, 'cancelled')").run();

  const roster = await readRoster(run, 2);

  assert.equal(roster.confirmed, false);
  assert.equal(roster.seats, undefined);
  assert.equal(roster.reference, undefined);
  assert.match((await run.tool(LEAD, "read_strategy_post", { raid: 99 })).error ?? "", /does not exist or is cancelled/u);
  assert.match((await run.tool(LEAD, "read_strategy_post", { raid: 3 })).error ?? "", /does not exist or is cancelled/u);
  assert.match((await run.tool(LEAD, "read_strategy_post", { raid: 0 })).error ?? "", /raid ID/u);
  assert.equal((await run.tool(LEAD, "read_strategy_post", {})).error, undefined, "a read without raid is as it was");
});

test("a draft for a raid keeps the raid and the roster outside the strategy, shows the raid in Discord, and checks the seated characters", async t => {
  const run = await openStrategy(t);
  seedRaid(run.database);
  const reference = await referenceOf(run);

  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", raid: 1, rosterRef: reference, content: seatedBody("Brindle") });

  assert.equal(result.outcome, "drafted", result.error);
  assert.equal("warnings" in result, false);
  const row = run.database.prepare("SELECT raid_id, roster_proposal_id, content FROM boss_strategies WHERE id = ?").get(result.id ?? 0);

  assert.equal(row?.["raid_id"], 1);
  assert.equal(row?.["roster_proposal_id"], "p1");
  assert.doesNotMatch(String(row?.["content"]), /raid|proposal|p1/iu, "the stored strategy has no roster field, so the addon and the installer see none");
  assert.match(run.fake.posts[0]?.content ?? "", /^Boss strategy draft · Kael'thas\nFor Karazhan · <t:1796779800:F>, planned for its confirmed roster\.\nA raid lead can confirm/u);
});

test("a draft for a raid needs the reference, and refuses a missing, unknown, old or unconfirmed one with nothing saved", async t => {
  const run = await openStrategy(t);
  seedRaid(run.database);
  const reference = await referenceOf(run);
  const draft = async (args: Record<string, Json>) => await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: seatedBody("Brindle"), ...args });

  assert.match((await draft({ raid: 1 })).error ?? "", /raid and rosterRef together/u);
  assert.match((await draft({ rosterRef: reference })).error ?? "", /raid and rosterRef together/u);
  assert.match((await draft({ raid: 1, rosterRef: "0".repeat(12) })).error ?? "", /roster changed, or the reference is not/u, "an unknown reference");
  assert.match((await draft({ raid: 1, rosterRef: "not a reference" })).error ?? "", /Give the boss and the content/u);
  assert.match((await draft({ raid: 99, rosterRef: reference })).error ?? "", /does not exist or is cancelled/u);
  assert.match((await draft({ raid: 2, rosterRef: reference })).error ?? "", /no confirmed roster/u, "no roster is never guessed from signups");

  run.database.prepare("INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES (?, '2026-12-08', '2026-12-08', ?)").run(LEAD, NOW);
  assert.match((await draft({ raid: 1, rosterRef: reference })).error ?? "", /roster changed/u, "a gap that came after the read makes the reference old");

  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM boss_strategies").get()?.["n"]), 0);
  assert.equal(run.fake.posts.length, 0);

  const fresh = await referenceOf(run);

  assert.notEqual(fresh, reference);
  assert.equal((await draft({ raid: 1, rosterRef: fresh })).outcome, "drafted", "the new reference works");
});

test("a draft for a raid refuses a cooldown owner who is not seated, and warns about names, gaps and classes", async t => {
  const run = await openStrategy(t);
  seedRaid(run.database);
  run.database.prepare("INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES (?, '2026-12-08', '2026-12-08', ?)").run(GM, NOW);
  const reference = await referenceOf(run);

  const refused = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", raid: 1, rosterRef: reference, content: seatedBody("Brindle, Rae") });

  assert.match(refused.error ?? "", /not seated in the confirmed roster of this raid: Rae\. Seated owners: Brindle, Orla, Kestrel\. .*Nothing was changed\./u, "a reserve is not seated");
  assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", raid: 1, rosterRef: reference, content: seatedBody("Quill") })).error ?? "", /not seated.*: Quill/u, "the main of an officer who sits as an alt");
  assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", raid: 1, rosterRef: reference, content: seatedBody("Nobody") })).error ?? "", /not seated.*: Nobody/u);
  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM boss_strategies").get()?.["n"]), 0);

  const lines = { ...seatedBody("Orla"), summary: "Quill: Mages kite.", phases: [{ name: "Phase 1", lines: ["Kestrel: Warlocks stay on boss.", "Quill: Mages kite."] }] };
  const result = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", raid: 1, rosterRef: reference, content: lines });

  assert.equal(result.outcome, "drafted", result.error);
  const warnings = Schema.decodeUnknownSync(Schema.Array(Schema.String))(result["warnings"]);

  assert.ok(warnings.some(text => /Kestrel \(priest\) warlock\./u.test(text)), "the alt that sits is checked, and Quill's main class is not used");
  assert.ok(warnings.some(text => /not seated in the confirmed roster of this raid: Quill/u.test(text)), "a character of the guild who is not seated");
  assert.ok(warnings.some(text => /cannot raid now: Orla \(absent\)/u.test(text)), "a seat with a gap");
});

const SIGNUP_CHANGES: ReadonlyArray<readonly [string, string]> = [
  ["a confirmed seat signs up with another character", "UPDATE signups SET character_id = 6 WHERE raid_id = 1 AND member_id = '%LEAD%'"],
  ["a confirmed seat becomes a reserve", "UPDATE signups SET state = 'reserve' WHERE raid_id = 1 AND member_id = '%LEAD%'"],
  ["a confirmed seat becomes tentative", "UPDATE signups SET state = 'tentative' WHERE raid_id = 1 AND member_id = '%LEAD%'"],
  ["the signup of an automatic seat is removed", "DELETE FROM signups WHERE raid_id = 1 AND member_id = '%LEAD%'"],
];

for (const [name, change] of SIGNUP_CHANGES) {
  test(`a roster seat is a gap, and the reference and a bound draft go old, when ${name}`, async t => {
    const run = await openStrategy(t);
    seedRaid(run.database);
    run.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (6, ?, 'Alt', 'Tank', 'druid', 'feral', 'tank', 0)").run(LEAD);
    const reference = await referenceOf(run);
    const bound = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", raid: 1, rosterRef: reference, content: seatedBody("Brindle") });
    const context: WithDbContext<StrategyContext> = { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: "2026-12-05T19:00:00.000Z" };

    run.database.exec(change.replace("%LEAD%", LEAD));
    const after = await readRoster(run);

    assert.equal(after.seats?.find(seat => seat.owner === "Brindle")?.gap, "changed");
    assert.notEqual(after.reference, reference);
    assert.match((await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", raid: 1, rosterRef: reference, content: seatedBody("Brindle") })).error ?? "", /roster changed/u);
    const savedBound = await run.read(bound.id ?? 0);

    assert.ok(savedBound);
    assert.match((await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await signCommandId("strat", "confirm", strategyRef(savedBound.id, await strategyRevision(savedBound.strategy)), SECRET), LEAD), context)))).data.content ?? "", /roster.*changed/u);
    assert.equal((await run.read(bound.id ?? 0))?.status, "draft");
  });
}

test("a draft with no raid is still allowed, and a retry of the same bound draft makes no second row", async t => {
  const run = await openStrategy(t);
  seedRaid(run.database);
  const reference = await referenceOf(run);

  const loose = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body });

  assert.equal(loose.outcome, "drafted", "the cooldown owner of an unbound draft needs no seat");
  assert.deepEqual(run.database.prepare("SELECT raid_id, roster_proposal_id FROM boss_strategies").all().map(row => ({ ...row })), [{ raid_id: null, roster_proposal_id: null }]);

  const args = { boss: "Kael'thas", raid: 1, rosterRef: reference, content: seatedBody("Brindle") };
  const bound = await run.tool(LEAD, "draft_boss_strategy", args, { callId: "call-2" });

  assert.equal(bound.outcome, "drafted", bound.error);
  assert.equal((await run.tool(LEAD, "draft_boss_strategy", args, { callId: "call-3" })).outcome, "already_posted");
  assert.equal(Number(run.database.prepare("SELECT COUNT(*) AS n FROM boss_strategies WHERE raid_id = 1").get()?.["n"]), 1);
});

test("Confirm refuses a draft whose roster was replaced by a newer confirmed one, and keeps the live strategy; a draft for the new roster goes live", async t => {
  const run = await openStrategy(t);
  seedRaid(run.database);
  const first = await drafted(run);

  assert.equal((await reply(await runPrepared(first.context.env, prepareBossStrategyComponent(press(await first.button("confirm"), LEAD), first.context)))).data.content, "Done. It is live for every raid.");

  const reference = await referenceOf(run);
  const bound = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", raid: 1, rosterRef: reference, content: seatedBody("Brindle") });
  const context: WithDbContext<StrategyContext> = { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: "2026-12-05T19:00:00.000Z" };

  const confirm = async (id: number) => {
    const current = await run.read(id);
    const rev = current === null ? "000000000000" : await strategyRevision(current.strategy);

    return reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await signCommandId("strat", "confirm", strategyRef(id, rev), SECRET), LEAD), context)));
  };

  run.database.prepare("INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES (?, '2026-12-08', '2026-12-08', ?)").run(LEAD, NOW);
  assert.match((await confirm(bound.id ?? 0)).data.content ?? "", /roster.*changed/u, "a new absence invalidates the assignment");
  run.database.prepare("DELETE FROM absences WHERE member_id = ?").run(LEAD);
  run.database.prepare("UPDATE raid_roster_proposals SET status = 'superseded' WHERE id = 'p1'").run();
  confirmProposal(run.database, "p2", "2026-12-08T12:00:00Z", [[LEAD, 1, "tank", "main"], [OFFICER, 3, "ranged", "main"]]);

  assert.match((await confirm(bound.id ?? 0)).data.content ?? "", /^The confirmed roster for this raid changed after the draft\./u);
  assert.equal((await run.read(bound.id ?? 0))?.status, "draft", "the draft stays a draft");
  assert.equal((await run.read(first.id))?.status, "live", "the live strategy is not replaced");

  const next = await readRoster(run);

  assert.deepEqual(next.seats?.map(seat => seat.owner), ["Brindle", "Quill"]);
  const again = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", raid: 1, rosterRef: next.reference ?? assert.fail("no reference"), content: seatedBody("Quill") });

  assert.equal((await confirm(again.id ?? 0)).data.content, "Done. It is live for every raid.");
  assert.equal((await run.read(again.id ?? 0))?.status, "live");
  assert.equal((await run.read(first.id))?.status, "replaced");
});

test("Edit keeps the raid line of a bound draft", async t => {
  const run = await openStrategy(t);
  seedRaid(run.database);
  const reference = await referenceOf(run);
  const bound = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", raid: 1, rosterRef: reference, content: seatedBody("Brindle") });
  const context: WithDbContext<StrategyContext> = { env: run.env, transport: withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), now: "2026-12-05T19:00:00.000Z" };
  const savedBound = await run.read(bound.id ?? 0);

  assert.ok(savedBound);
  const text = strategyToEditText(savedBound.strategy);

  await runPrepared(context.env, prepareBossStrategyComponent(press(await signCommandId("strat", "edit", strategyRef(savedBound.id, await strategyRevision(savedBound.strategy)), SECRET), LEAD, 5, new Map([["text", text.replace("Phase 2 start", "Phase 3 start")]])), context));
  assert.match(run.fake.edits.at(-1)?.body.content ?? "", /For Karazhan · <t:1796779800:F>, planned for its confirmed roster\./u);
});

test("a raid without a confirmed roster still gets a role strategy with no invented players", async t => {
  const run = await openStrategy(t);
  seedRaid(run.database);
  const read = await run.tool(LEAD, "read_strategy_post", { raid: 2 });

  assert.match(JSON.stringify(read), /draft by role/iu);

  const content = {
    phases: [
      { name: "Tanks", lines: ["Turn the boss away from the group."] },
      { name: "Healers", lines: ["After the roar, heal the active tank first."] },
      { name: "Melee", lines: ["Interrupt the first cast."] },
      { name: "Ranged", lines: ["Back up the interrupt, then switch to the add."] },
    ],
    cooldowns: [],
    pull_check: { buffs: [], consumables: [], resistances: [] },
  };

  const draft = await run.tool(LEAD, "draft_boss_strategy", { boss: "Keeper", raid: 2, content });

  assert.equal(draft.outcome, "drafted", draft.error);
  const row = run.database.prepare("SELECT raid_id, roster_proposal_id, content FROM boss_strategies WHERE id = ?").get(draft.id ?? 0);

  assert.equal(row?.["raid_id"], null);
  assert.equal(row?.["roster_proposal_id"], null);
  assert.match(String(row?.["content"]), /Back up the interrupt/u);
  assert.doesNotMatch(String(row?.["content"]), /Brindle|Orla|Kestrel/u);
  assert.equal((await run.tool(LEAD, "draft_boss_strategy", { boss: "Keeper", content })).outcome, "already_posted");
});

test("draft_boss_strategy recovers a lost reply past 25 later messages and ignores non-bot markers", async t => {
  const run = await openStrategy(t);

  const baseTransport = run.fake.transport;
  let loseReply = true;

  run.fake.transport = async (input, init) => {
    const response = await baseTransport(input, init);

    if (loseReply && (init?.method ?? "GET") === "POST") {
      loseReply = false;

      return Response.json({ message: "Gateway Timeout" }, { status: 503 });
    }

    return response;
  };

  await assert.rejects(() => run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body }));
  assert.equal(run.fake.posts.length, 1);
  assert.equal(run.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts").get()?.["n"], 1);
  const original = run.fake.messages[0];

  assert.ok(original);
  run.fake.messages.push({ id: "840000000000009000", content: original.content, timestamp: NOW, author: { id: LEAD, username: "spoof" } });

  for (let index = 0; index < 30; index += 1) {
    run.fake.messages.push({ id: String(840_000_000_000_009_001n + BigInt(index)), content: `later ${index}`, timestamp: NOW, author: { id: LEAD, username: "lead" } });
  }

  const retry = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body }, { callId: "call-2" });

  assert.equal(retry.outcome, "drafted");
  assert.equal(run.fake.posts.length, 1, "forward recovery sends no second POST");
  assert.equal(run.database.prepare("SELECT message_id FROM boss_strategies").get()?.["message_id"], original.id);
  assert.equal(run.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts").get()?.["n"], 0);
});

test("draft_boss_strategy refusal clears the attempt row, unconfirmed 500 never double-posts, and closed drafts are fenced", async t => {
  const run = await openStrategy(t);

  const baseTransport = run.fake.transport;
  let postStatus: number | null = 403;

  run.fake.transport = async (input, init) => {
    if ((init?.method ?? "GET") === "POST" && postStatus !== null) {
      return Response.json({ message: "error" }, { status: postStatus });
    }

    return baseTransport(input, init);
  };

  const refused = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body });

  assert.match(refused.error ?? "", /cannot post/u);
  assert.equal(run.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts").get()?.["n"], 0, "403 refusal clears the attempt row");

  postStatus = null;
  const postedAfterFix = await run.tool(LEAD, "draft_boss_strategy", { boss: "Kael'thas", content: body }, { callId: "call-2" });

  assert.equal(postedAfterFix.outcome, "drafted");
  assert.equal(run.fake.posts.length, 1);

  postStatus = 500;
  await assert.rejects(() => run.tool(LEAD, "draft_boss_strategy", { boss: "Lady Vashj", content: body }, { callId: "call-3" }));
  assert.equal(run.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts").get()?.["n"], 1);

  postStatus = null;
  await assert.rejects(
    () => run.tool(LEAD, "draft_boss_strategy", { boss: "Lady Vashj", content: body }, { callId: "call-4" }),
    error => error instanceof PostOnceError && error.reason === "unconfirmed",
  );
  assert.equal(run.fake.posts.length, 1, "unconfirmed attempt never sends a second POST");
  assert.equal(run.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts").get()?.["n"], 0, "unconfirmed clears the attempt row");
  assert.equal(run.database.prepare("SELECT status FROM boss_strategies WHERE boss_key = 'lady vashj'").get()?.["status"], "discarded", "unconfirmed discards the unposted draft");

  const postedAfterUnconfirmed = await run.tool(LEAD, "draft_boss_strategy", { boss: "Lady Vashj", content: body }, { callId: "call-5" });

  assert.equal(postedAfterUnconfirmed.outcome, "drafted");
  assert.equal(run.fake.posts.length, 2, "next request after unconfirmed gets a new ID and posts once");

  const saved = await runEffect(run.d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: { v: 1, boss: "Archimonde", ...body }, threadId: POST, draftedBy: LEAD, now: NOW })));
  run.fake.messages.push({ id: "840000000000099999", content: withHiddenMarker({ content: "spoof" }, strategyMarker(saved.id)).content ?? "", timestamp: NOW, author: { id: LEAD, username: "spoof" } });
  assert.equal(await runEffect(run.d1, Effect.flatMap(StrategyStore, store => store.discard(saved.id, LEAD, NOW, saved.strategy))), "done");

  await assert.rejects(
    () => runEffect(run.d1, postBossStrategyDraft(run.env, withDiscordGlobalLimit(run.fake.transport, createDiscordGlobalLimit()), { record: saved, line: "Draft", secret: SECRET, now: NOW })),
    /Boss strategy draft state changed/u,
  );
  assert.equal(run.fake.posts.length, 2, "fenced closed draft sends nothing");
});

test("an edit that loses the race with the post makes a new draft that holds the new text", async t => {
  const run = await openStrategy(t);
  const made = makeBossStrategy("Kael'thas", body);
  const changed = makeBossStrategy("Kael'thas", { ...body, summary: "Stack on the boss." });

  assert.ok(made.ok && changed.ok);
  const save = (db: D1Database, strategy: BossStrategy) => runEffect(db, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy, threadId: POST, draftedBy: LEAD, now: NOW })));
  const first = await save(run.d1, made.strategy);

  const racing = {
    batch: run.d1.batch.bind(run.d1),
    prepare: (query: string) => {
      if (query.startsWith("UPDATE boss_strategies SET content = ?, boss = ?")) run.database.prepare("UPDATE boss_strategies SET message_id = '840000000000000099' WHERE id = ?").run(first.id);

      return run.d1.prepare(query);
    },
  };

  const saved = await save(racing, changed.strategy);
  const stored = await run.read(saved.id);

  assert.equal(stored?.strategy.summary, "Stack on the boss.", "the reported draft holds the reported text");
  assert.equal(stored?.message_id, null);
  assert.notEqual(saved.id, first.id);
  assert.equal((await run.read(first.id))?.strategy.summary, body.summary);
});

test("Confirm refuses an edit that arrived after the roster check, and keeps the live strategy", async t => {
  const run = await openStrategy(t);
  const live = await drafted(run);

  await runPrepared(live.context.env, prepareBossStrategyComponent(press(await live.button("confirm"), GM), live.context));
  const next = await drafted(run, "Kael'thas", LEAD, { summary: "The checked plan." });
  const unchecked = makeBossStrategy("Kael'thas", { ...body, cooldowns: [{ when: "Pull", player: "Nobody", ability: "Heroism" }] });

  assert.ok(unchecked.ok);
  const nextRecord = await run.read(next.id);

  assert.ok(nextRecord);
  let raced = false;

  const racing = {
    prepare: (query: string) => run.d1.prepare(query),
    batch: async (statements: Parameters<typeof run.d1.batch>[0]) => {
      raced = true;
      await runEffect(run.d1, Effect.flatMap(StrategyStore, store => store.updateDraft(next.id, unchecked.strategy, nextRecord.strategy)));

      return run.d1.batch(statements);
    },
  };

  const confirm = press(await next.button("confirm"), GM);
  const answer = await reply(await runPrepared({ ...next.context.env, DB: racing }, prepareBossStrategyComponent(confirm, next.context)));

  assert.equal(raced, true);
  assert.match(answer.data.content ?? "", /changed while you confirmed it/u);
  assert.equal((await run.read(next.id))?.status, "draft");
  assert.equal((await run.read(live.id))?.status, "live");
});

test("a late Confirm reports the decision, not a change, when the draft was edited before the decision", async t => {
  const run = await openStrategy(t);
  const changed = makeBossStrategy("Kael'thas", { ...body, summary: "Stack on the boss." });

  assert.ok(changed.ok);

  for (const [decide, outcome] of [["confirm", "already_live"], ["discard", "closed"]] as const) {
    const { id } = await drafted(run);
    const seen = await run.read(id);

    assert.ok(seen);
    await runEffect(run.d1, Effect.flatMap(StrategyStore, store => store.updateDraft(id, changed.strategy, seen.strategy)));
    assert.equal(await runEffect(run.d1, Effect.flatMap(StrategyStore, store => decide === "confirm" ? store.confirm(id, GM, NOW, changed.strategy) : store.discard(id, GM, NOW, changed.strategy))), "done");

    assert.equal(await runEffect(run.d1, Effect.flatMap(StrategyStore, store => store.confirm(id, LEAD, NOW, seen.strategy))), outcome);
  }
});

test("Confirm accepts a stored draft whose JSON keys are in another order", async t => {
  const run = await openStrategy(t);
  const { id, context, button } = await drafted(run);
  const stored = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(String(run.database.prepare("SELECT content FROM boss_strategies WHERE id = ?").get(id)?.["content"])));

  run.database.prepare("UPDATE boss_strategies SET content = ? WHERE id = ?").run(JSON.stringify(Object.fromEntries(Object.entries(stored).toReversed()), null, 1), id);
  const answer = await reply(await runPrepared(context.env, prepareBossStrategyComponent(press(await button("confirm"), LEAD), context)));

  assert.equal(answer.data.content, "Done. It is live for every raid.");
  assert.equal((await run.read(id))?.status, "live");
});
