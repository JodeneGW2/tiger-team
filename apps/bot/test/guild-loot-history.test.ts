import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { failQuery } from "../../../packages/core/test/data-test-adapter.ts";
import { signRunToken } from "@tiger/core/run-token";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { lootGearTools } from "../src/cartridges/loot-gear/runtime.ts";
import { runPrepared, runCapability as run, runPure, runFake } from "./run-effect.ts";

import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { chatTool } from "../src/capabilities/chat-tool.ts";
import { InvalidInput, RequestTime, strictFields } from "../src/capabilities/contract.ts";
import { LootBook, LootCaller, lootHistory, type GuildLootRead } from "../src/capabilities/loot.ts";
import { lootHistoryContract, noSeason, notActive } from "../src/capabilities/loot-contracts.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";

const decodeNumber = Schema.decodeUnknownSync(Schema.Finite);

const decodeToolReply = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }));

const decodeAsOf = Schema.decodeUnknownSync(looseStruct({ asOf: Schema.String }));

const decodeLootPayload = Schema.decodeUnknownSync(Schema.Struct({
  scope: Schema.Literal("guild"),
  asOf: Schema.String,
  awards: Schema.Array(Schema.Struct({ item: Schema.String, character: Schema.NullOr(Schema.String), name: Schema.String, awarded_at: Schema.String, raid: Schema.String, discord: Schema.optional(Schema.String) })),
  drops: Schema.Array(Schema.Struct({ id: Schema.Finite, boss: Schema.String, item: Schema.String, state: Schema.String, opened_at: Schema.String, winner: Schema.NullOr(Schema.String), claims: Schema.Finite })),
  note: Schema.optional(Schema.String),
}));

const NOW = "2026-12-16T12:00:00.000Z";

const CALLER = "300000000000000001";

const MEMBER = fixtureId("member.m07");

const OFFICER = fixtureId("member.m02");

const OTHER = fixtureId("member.m13");

const INVALID_MESSAGE = "Give a member name, an item name and a limit of 1 to 20, nothing, or scope guild with optional query, days (1 to 365) and limit (1 to 40).";

const EMPTY_GUILD_LOOT: GuildLootRead = { awards: [], drops: [], note: "No loot was awarded in this window." };

const idle = {
  async startBot() { return { status: "accepted" as const }; },
  async pollBot() { return { status: "unanswered" as const }; },
  async completeBotTool() { return { status: "accepted" as const }; },
  async abortBot() { return true; },
};

const unexpected = (what: string) => Effect.die(new Error(`unexpected read: ${what}`));

function makeServices(overrides: {
  readonly active?: Effect.Effect<boolean>;
  readonly guild?: LootBook["Service"]["guild"];
  readonly season?: LootBook["Service"]["season"];
  readonly now?: string;
} = {}) {
  const book: LootBook["Service"] = {
    season: overrides.season ?? unexpected("season"),
    preview: () => unexpected("preview"),
    lastAward: () => unexpected("lastAward"),
    lists: () => unexpected("lists"),
    memberByName: () => unexpected("memberByName"),
    awards: () => unexpected("awards"),
    prized: unexpected("prized"),
    guild: overrides.guild ?? (() => unexpected("guild")),
  };

  return Context.make(LootCaller, { memberId: CALLER, isActiveMember: overrides.active ?? Effect.succeed(true) }).pipe(
    Context.add(LootBook, book),
    Context.add(RequestTime, { now: overrides.now ?? NOW }),
  );
}

function daysAgo(now: string, count: number): string {
  return new Date(Date.parse(now) - count * 86_400_000).toISOString();
}

function openStack() {
  const stack = new Stack({ service: idle, gateway: { stats: new Map() } }, 4);
  stack.now = "2026-12-10T19:00:00.000Z";

  const callTool = async (requester: string, args: Schema.JsonObject, now = stack.now) => {
    const tool = (effectTools(stack.env, lootGearTools(stack.env, { requester, requestId: "synthetic-guild-loot", now })))
      .find(entry => entry.definition.function.name === "loot_history");

    assert.ok(tool !== undefined, "loot_history tool must exist");

    return runPure(tool.run(JSON.stringify(args)));
  };

  return { stack, callTool };
}


test("loot_history scope guild enforces strict input rules, defaults, Unicode query bounds, and rejects guild-only fields on other scopes", async t => {
  assert.equal(lootHistory.contract, lootHistoryContract);
  assert.deepEqual(lootHistoryContract.access, AGENT_TOOLS.loot_history);
  assert.deepEqual(lootHistoryContract.annotations, { readOnly: true, destructive: false, idempotent: true, openWorld: false });

  const handler = t.mock.method(lootHistory, "handler");
  const guarded = makeServices({ active: unexpected("active") });
  const guardedTool = chatTool(lootHistory, guarded);

  const invalidCases: readonly Schema.Json[] = [
    { days: 7 },
    { query: "Crown" },
    { limit: 21 },
    { scope: "season" },
    { scope: "season", days: 7 },
    { scope: "season", query: "Crown" },
    { scope: "member" },
    { scope: "member", query: "Crown" },
    { scope: "other" },
    { scope: null },
    { scope: "guild", member: "Garrick" },
    { scope: "guild", item: "Hollow Crown" },
    { scope: "guild", days: 0 },
    { scope: "guild", days: 366 },
    { scope: "guild", days: 1.5 },
    { scope: "guild", limit: 0 },
    { scope: "guild", limit: 41 },
    { scope: "guild", limit: 1.5 },
    { scope: "guild", query: "x".repeat(121) },
    { scope: "guild", query: "🌱".repeat(121) },
    { scope: "guild", extra: 1 },
  ];

  for (const invalid of invalidCases) {
    const label = JSON.stringify(invalid);
    const viaRun = await run(lootHistory, invalid, guarded);
    assert.ok(Result.isFailure(viaRun) && viaRun.failure instanceof InvalidInput && viaRun.failure.capability === "loot_history", label);
    assert.equal(await runFake(guardedTool.run(label)), JSON.stringify({ error: INVALID_MESSAGE }), label);
  }

  assert.ok(Result.isFailure(Schema.decodeUnknownResult(lootHistoryContract.input)({ scope: undefined }, strictFields)));
  assert.equal(handler.mock.callCount(), 0, "invalid inputs must not enter lootHistory.handler");

  const seen: Parameters<LootBook["Service"]["guild"]>[0][] = [];

  const services = makeServices({
    guild: filter => Effect.sync(() => {
      seen.push(filter);

      return EMPTY_GUILD_LOOT;
    }),
  });

  const maxAscii = "Q".repeat(120);
  const maxEmoji = "🌱".repeat(120);

  for (const valid of [
    { scope: "guild" as const },
    { scope: "guild" as const, days: 1, limit: 1 },
    { scope: "guild" as const, days: 365, limit: 40 },
    { scope: "guild" as const, query: "   " },
    { scope: "guild" as const, query: `  ${maxAscii}  ` },
    { scope: "guild" as const, query: maxEmoji },
  ]) {
    const result = await run(lootHistory, valid, services);
    assert.ok(Result.isSuccess(result), JSON.stringify(valid));
    assert.deepEqual(result.success, { scope: "guild", asOf: NOW, awards: [], drops: [], note: "No loot was awarded in this window." });
  }

  assert.deepEqual(seen, [
    { now: NOW, days: 90, query: undefined, limit: 15 },
    { now: NOW, days: 1, query: undefined, limit: 1 },
    { now: NOW, days: 365, query: undefined, limit: 40 },
    { now: NOW, days: 90, query: "", limit: 15 },
    { now: NOW, days: 90, query: maxAscii, limit: 15 },
    { now: NOW, days: 90, query: maxEmoji, limit: 15 },
  ]);

  const encodeOutput = Schema.encodeUnknownSync(lootHistoryContract.output, strictFields);
  assert.throws(() => encodeOutput({ scope: "guild", asOf: NOW, awards: [{ item: "x", character: "x", name: "x", awarded_at: NOW, raid: "r", extra: true }], drops: [] }), Schema.isSchemaError);
  assert.throws(() => encodeOutput({ scope: "guild", asOf: NOW, awards: [], drops: [{ id: 1, boss: "b", item: "i", state: "open", opened_at: NOW, winner: null, claims: 0, extra: true }] }), Schema.isSchemaError);
});

test("loot_history scope guild checks active membership before reading, propagates faults and LeaseLost, and does not require an open season", async () => {
  const inactive = makeServices({ active: Effect.succeed(false), guild: () => unexpected("guild") });
  const refusedRun = await run(lootHistory, { scope: "guild" }, inactive);
  assert.deepEqual(refusedRun, Result.fail(notActive));
  assert.equal(await runFake(chatTool(lootHistory, inactive).run('{"scope":"guild"}')), JSON.stringify(notActive));

  for (const fault of [new Error("synthetic-guild-loot-fault"), new LeaseLost("lease lost")]) {
    for (const broken of [
      makeServices({ active: Effect.promise(() => Promise.reject(fault)), guild: () => unexpected("guild") }),
      makeServices({ guild: () => Effect.promise(() => Promise.reject(fault)) }),
    ]) {
      await assert.rejects(run(lootHistory, { scope: "guild" }, broken), error => error === fault);
      await assert.rejects(runFake(chatTool(lootHistory, broken).run('{"scope":"guild"}')), error => error === fault);
    }
  }

  const withData = makeServices({
    season: unexpected("season"),
    guild: () => Effect.succeed({
      awards: [{ item: "Hollow Crown", character: "Aster Brook", name: "Aster Brook", awarded_at: NOW, raid: "Barrow Deeps", discord: "Old Alias" }],
      drops: [{ id: 1, boss: "Gorrak", item: "Addon Shield", state: "delivered", opened_at: NOW, winner: "Aster Brook", claims: 2 }],
      note: undefined,
    }),
  });

  const wire = await runFake(chatTool(lootHistory, withData).run('{"scope":"guild"}'));
  assert.equal(wire, JSON.stringify({
    scope: "guild",
    asOf: NOW,
    awards: [{ item: "Hollow Crown", character: "Aster Brook", name: "Aster Brook", awarded_at: NOW, raid: "Barrow Deeps", discord: "Old Alias" }],
    drops: [{ id: 1, boss: "Gorrak", item: "Addon Shield", state: "delivered", opened_at: NOW, winner: "Aster Brook", claims: 2 }],
  }));
});

test("loot_history scope guild reads awards, drops, states, claim counts, winner resolution, window, query escaping, and limit against D1", async t => {
  const { stack, callTool } = openStack();
  t.after(() => stack.close());
  const db = stack.database;

  assert.deepEqual(JSON.parse(await callTool(MEMBER, {})), noSeason);

  db.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (900, ?, ?, 'Barrow Deeps', 'Barrow Deeps', 10, 'done')").run(daysAgo(stack.now, 5), daysAgo(stack.now, 5));
  db.prepare("INSERT INTO qm_seasons (id, name, seed, status, started_by, started_at) VALUES (900, 'Closed Season', 'seed', 'closed', ?, ?)").run(OFFICER, daysAgo(stack.now, 150));

  const mainChar = decodeNumber(db.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(MEMBER)?.["id"]);
  const otherChar = decodeNumber(db.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(OTHER)?.["id"]);
  db.prepare("UPDATE members SET display_name = 'Old Alias' WHERE id = ?").run(MEMBER);
  db.prepare("UPDATE characters SET first_name = 'Aster', last_name = 'Brook' WHERE id = ?").run(mainChar);
  db.prepare("UPDATE members SET display_name = 'Cedar Pine', left_at = ? WHERE id = ?").run(daysAgo(stack.now, 1), OTHER);
  db.prepare("UPDATE characters SET first_name = 'Cedar', last_name = 'Pine' WHERE id = ?").run(otherChar);
  const altChar = Number(db.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Birch', 'Vale', 'rogue', 'subtlety', 'melee', 0)").run(MEMBER).lastInsertRowid);

  const insertAward = db.prepare("INSERT INTO loot (raid_id, character_id, item_name, awarded_by, awarded_at) VALUES (900, ?, ?, ?, ?)");
  insertAward.run(mainChar, "Hollow Crown", OFFICER, daysAgo(stack.now, 3));
  insertAward.run(otherChar, "100%_Edge\\Blade", OFFICER, daysAgo(stack.now, 12));
  insertAward.run(mainChar, "100XEdgeYBlade", OFFICER, daysAgo(stack.now, 11));
  insertAward.run(mainChar, "Ancient Relic", OFFICER, daysAgo(stack.now, 100));

  const insertDrop = db.prepare("INSERT INTO qm_drops (id, season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, slot_key, winner_id, winner_character_id) VALUES (?, 900, 900, ?, ?, 0, ?, ?, ?, ?, ?, ?)");
  insertDrop.run(9001, "Gorrak", "Addon Shield", "delivered", OFFICER, daysAgo(stack.now, 2), "slot-addon", MEMBER, altChar);
  insertDrop.run(9002, "Vaelen", "Discord Blade", "open", OFFICER, daysAgo(stack.now, 4), "slot-bad-json", MEMBER, null);
  insertDrop.run(9003, "Morrow", "Unclaimed Ring", "unallocated", OFFICER, daysAgo(stack.now, 6), null, null, null);
  insertDrop.run(9004, "Old Boss", "Old Drop", "delivered", OFFICER, daysAgo(stack.now, 95), null, MEMBER, null);

  db.prepare("INSERT INTO addon_awards (slot_key, raid_id, ord, item_id, item_name, boss, state, drop_id, settled_at, claims) VALUES ('slot-addon', 900, 1, 5001, 'Addon Shield', 'Gorrak', 'delivered', 9001, ?, ?)")
    .run(daysAgo(stack.now, 2), JSON.stringify([{ name: "Aster Brook", claim: "main" }, { name: "Cedar Pine", claim: "pass" }]));
  db.prepare("INSERT INTO addon_awards (slot_key, raid_id, ord, item_id, item_name, boss, state, drop_id, settled_at, claims) VALUES ('slot-bad-json', 900, 2, 5002, 'Discord Blade', 'Vaelen', 'delivered', 9002, ?, '{not-json')")
    .run(daysAgo(stack.now, 4));
  db.prepare("INSERT INTO qm_claims (drop_id, member_id, claim, claimed_at) VALUES (9002, ?, 'main', ?)").run(MEMBER, daysAgo(stack.now, 4));

  const recent = decodeLootPayload(JSON.parse(await callTool(MEMBER, { scope: "guild" })));
  assert.equal(recent.asOf, stack.now);
  assert.equal(recent.note, undefined);
  assert.deepEqual(recent.awards.map(award => award.item), ["Hollow Crown", "100XEdgeYBlade", "100%_Edge\\Blade"]);
  assert.deepEqual(recent.awards[0], { item: "Hollow Crown", character: "Aster Brook", name: "Aster Brook", awarded_at: daysAgo(stack.now, 3), raid: "Barrow Deeps", discord: "Old Alias" });
  assert.equal(recent.awards[2]?.name, "Cedar Pine");
  assert.equal("discord" in (recent.awards[2] ?? {}), false, "matching alias is omitted and departed member award remains visible");

  assert.deepEqual(recent.drops, [
    { id: 9001, boss: "Gorrak", item: "Addon Shield", state: "delivered", opened_at: daysAgo(stack.now, 2), winner: "Birch Vale", claims: 2 },
    { id: 9002, boss: "Vaelen", item: "Discord Blade", state: "open", opened_at: daysAgo(stack.now, 4), winner: "Aster Brook", claims: 1 },
    { id: 9003, boss: "Morrow", item: "Unclaimed Ring", state: "unallocated", opened_at: daysAgo(stack.now, 6), winner: null, claims: 0 },
  ]);

  const wide = decodeLootPayload(JSON.parse(await callTool(MEMBER, { scope: "guild", days: 120 })));
  assert.ok(wide.awards.some(award => award.item === "Ancient Relic"));
  assert.ok(wide.drops.some(drop => drop.item === "Old Drop"));

  const narrow = decodeLootPayload(JSON.parse(await callTool(MEMBER, { scope: "guild", days: 1 })));
  assert.deepEqual(narrow, { scope: "guild", asOf: stack.now, awards: [], drops: [], note: "No loot was awarded in this window." });

  const escaped = decodeLootPayload(JSON.parse(await callTool(MEMBER, { scope: "guild", query: "100%_edge\\blade" })));
  assert.deepEqual(escaped.awards.map(award => award.item), ["100%_Edge\\Blade"]);
  assert.deepEqual(escaped.drops, []);

  const byAlias = decodeLootPayload(JSON.parse(await callTool(MEMBER, { scope: "guild", query: "  old alias " })));
  assert.deepEqual(byAlias.awards.map(award => award.item), ["Hollow Crown", "100XEdgeYBlade"]);

  const byBoss = decodeLootPayload(JSON.parse(await callTool(MEMBER, { scope: "guild", query: "VAELEN" })));
  assert.deepEqual(byBoss.drops.map(drop => drop.item), ["Discord Blade"]);

  const blank = decodeLootPayload(JSON.parse(await callTool(MEMBER, { scope: "guild", query: "   " })));
  assert.deepEqual(blank, recent);

  const capped = decodeLootPayload(JSON.parse(await callTool(MEMBER, { scope: "guild", limit: 1 })));
  assert.equal(capped.awards.length, 1);
  assert.equal(capped.drops.length, 1);

  assert.deepEqual(JSON.parse(await callTool(OTHER, { scope: "guild" })), notActive);
  assert.deepEqual(JSON.parse(await callTool("999999999999999999", { scope: "guild" })), notActive);
});

test("loot_history scope guild shares handler on tool API, refuses write family, and preserves 409 LeaseLost and opaque D1 errors", async t => {
  const { stack, callTool } = openStack();
  t.after(() => stack.close());

  const dm = stack.sim.openDm(MEMBER);
  const runId = stack.sim.say(dm, MEMBER, "loot");
  await stack.hook(runId, dm, MEMBER, "loot", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), runId);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: MEMBER, guild: GUILD_ID, channel: dm, dm: true, run: runId, exp: Math.floor(Date.now() / 1_000) + 600 });

  const post = (family: "read" | "write", callId: string, args: string) => new Request(`https://tools.test/agent-tools/${family}/loot_history`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ callId, arguments: args }),
  });

  const handler = t.mock.method(lootHistory, "handler");

  const writeResponse = await runPrepared(stack.env, prepareAgentTool(post("write", "call-w", '{"scope":"guild"}'), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), stack.now));
  assert.equal(writeResponse.status, 403);
  assert.equal(handler.mock.callCount(), 0, "write family refusal must not enter lootHistory.handler");

  const readResponse = await runPrepared(stack.env, prepareAgentTool(post("read", "call-r", '{"scope":"guild"}'), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), stack.now));
  const readBody = decodeToolReply(await readResponse.json());
  assert.equal(readResponse.status, 200);
  assert.equal(readBody.isError, false);
  assert.equal(handler.mock.callCount(), 1);

  const asOf = decodeAsOf(JSON.parse(readBody.text)).asOf;
  const chatReply = await callTool(MEMBER, { scope: "guild" }, asOf);
  assert.equal(readBody.text, chatReply, "tool API and chat tool produce identical wire JSON");
  assert.equal(handler.mock.callCount(), 2);

  const lostDb = failQuery(stack.env.DB, query => query.includes("FROM loot"), new LeaseLost("lost during guild loot read"));
  assert.equal((await runPrepared(lostDb, prepareAgentTool(post("read", "call-lost", '{"scope":"guild"}'), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), stack.now))).status, 409);

  const faultDb = failQuery(stack.env.DB, query => query.includes("FROM loot"), new Error("secret-guild-loot-db-marker"));
  const faultResponse = await runPrepared(faultDb, prepareAgentTool(post("read", "call-fault", '{"scope":"guild"}'), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), stack.now));
  const faultBody = decodeToolReply(await faultResponse.json());
  assert.equal(faultResponse.status, 200);
  assert.equal(faultBody.isError, true);
  assert.equal(faultBody.text.includes("secret-guild-loot-db-marker"), false);
});
