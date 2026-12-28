import { quietStack } from "./quiet-stack.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { searchGuildCrafts } from "../src/domain/addon-crafts.ts";
import { craftProfessionCodes } from "../src/stores/craft-format.ts";
import { CraftStore } from "../src/stores/craft-store.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { MembershipStore } from "../src/stores/membership-store.ts";
import type { D1Database, D1PreparedStatement, D1Value } from "@tiger/core/d1-types";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { craftEvent, INSTALL_ONE, NAMES, openFixture, UPLOAD } from "./core/addon-fixture.ts";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { withSkillPointer } from "../src/agent-catalog.ts";
import { guildCraftsTool, runGuildCrafts } from "../src/cartridges/guild-crafts/runtime.ts";
import { run as runTestEffect, withTestStores, runPrepared, runCapability as run } from "./run-effect.ts";

import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import {
  GUILD_CRAFTS_INVALID_MESSAGE,
  GUILD_CRAFTS_NOT_MEMBER_MESSAGE,
  GuildCraftsEvidenceUnavailable,
  GuildCraftsInput,
  GuildCraftsReadError,
  GuildCraftsStore,
  guildCraftsAction,
  guildCraftsContract,
  projectGuildCraftsOutput,
} from "../src/capabilities/crafts.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { boundIn, boundTool } from "./bound-tools.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";

const NOW = Date.parse(UPLOAD) / 1000;

const OLD = NOW - 8 * 86_400;

const BAGS = { recipe_name: "Stitch Runecloth Bag", item_name: "Runecloth Bag", item_id: 14046, recipe_id: 18405 };

const match = Schema.Struct({
  character: Schema.String, main: Schema.NullOr(Schema.String), profession: Schema.String, skill: Schema.NullOr(Schema.Finite), max_skill: Schema.NullOr(Schema.Finite),
  recipe_name: Schema.NullOr(Schema.String), item_name: Schema.NullOr(Schema.String), item_id: Schema.NullOr(Schema.Finite), recipe_id: Schema.NullOr(Schema.Finite),
  scanned_at: Schema.Finite, stale: Schema.Boolean,
});

const matches = Schema.Struct({
  basis: Schema.Literal("in_game_scan"), matches: Schema.Array(match), hasMore: Schema.Boolean, note: Schema.optional(Schema.String),
});

const error = Schema.Struct({ error: Schema.String });

test("a current member finds a crafter by text, profession label, character and explicit IDs", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const officer = await f.device("officer");

  const scans = [
    craftEvent(1, "Ash Grove", NOW, { op: "book", profession: "tailoring", recipes: [BAGS] }),
    craftEvent(2, "Ash Grove", OLD, { op: "rank", profession: "tailoring", skill: 299, max_skill: 300 }),
    craftEvent(3, NAMES.m2, NOW, { op: "rank", profession: "first_aid", skill: 200, max_skill: 225 }),
    craftEvent(4, NAMES.m3, OLD, { op: "book", profession: "tailoring", recipes: [BAGS] }),
  ];

  await f.data.storeEvents(officer, INSTALL_ONE, scans, UPLOAD);
  await withTestStores(f.d1, async testStores => {
    const tool = boundIn(testStores, guildCraftsTool("plain", UPLOAD));
    const search = async (query: string, filters: { profession?: string; character?: string } = {}) => Schema.decodeUnknownSync(matches)(JSON.parse(await tool.run(JSON.stringify({ query, ...filters }))));

  for (const query of ["Runecloth Bag", "Stitch Runecloth Bag", "item:14046", "recipe:18405"]) {
    const result = await search(query);

    assert.equal(result.basis, "in_game_scan");
    assert.deepEqual(result.matches.map(row => [row.character, row.main, row.stale, row.item_id, row.recipe_id]),
      [["Ash Grove", NAMES.m1, false, 14046, 18405], [NAMES.m3, NAMES.m3, true, 14046, 18405]]);
  }

  for (const query of ["First Aid", "first_aid", "Erste Hilfe", "Birch Vale", "Birch"]) {
    const result = await search(query);

    assert.deepEqual(result.matches.map(row => [row.character, row.profession, row.skill, row.max_skill, row.recipe_name]), [[NAMES.m2, "first_aid", 200, 225, null]]);
  }

  assert.equal((await search("tailoring", { character: "Ash Grove" })).matches[0]?.stale, true);
  assert.equal((await search("Ash Grove")).matches[0]?.scanned_at, OLD);

  for (const query of ["Tailoring", NAMES.m3]) {
    const result = await search(query, { character: NAMES.m3 });

    assert.deepEqual(result.matches.map(row => [row.character, row.profession, row.skill, row.recipe_name, row.scanned_at, row.stale]),
      [[NAMES.m3, "tailoring", null, null, OLD, true]]);
  }

  assert.equal((await search("Runecloth", { character: "Ash Grove", profession: "tailoring" })).matches.length, 1);
  assert.equal((await search("Runecloth", { character: "Ash Grove", profession: "first_aid" })).matches.length, 0);
  assert.equal((await search("Runecloth", { character: "Birch Vale", profession: "tailoring" })).matches.length, 0);

  const empty = { basis: "in_game_scan", matches: [], hasMore: false, note: "No matching shared scan" };

  assert.deepEqual(await search("who knows scripting"), empty);
  f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 9").run(UPLOAD);
  assert.deepEqual((await search("Runecloth")).matches.map(row => row.character), [NAMES.m3]);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm3'").run(UPLOAD);
  assert.deepEqual(await search("Runecloth"), empty);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'plain'").run(UPLOAD);
  assert.match(Schema.decodeUnknownSync(error)(JSON.parse(await tool.run('{"query":"ore","limit":1e400}'))).error, /active guild members/u);
  assert.match(Schema.decodeUnknownSync(error)(JSON.parse(await tool.run('{"query":"Runecloth"}'))).error, /active guild members/u);
  assert.match(Schema.decodeUnknownSync(error)(JSON.parse(await boundTool(f.d1, guildCraftsTool("stranger", UPLOAD)).run('{"query":"Runecloth"}'))).error, /active guild members/u);
  assert.deepEqual(await runTestEffect(f.d1, searchGuildCrafts({ requester: "plain", query: "First Aid", now: NOW, limit: 10 })), { status: "denied" });
  });
});

test("craft search ranks text literally, validates filters and reports the result bound", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const officer = await f.device("officer");
  const recipes = Array.from({ length: 30 }, (_, i) => ({ recipe_name: "Thread " + i, recipe_id: 1000 + i }));

  const scans = [
    craftEvent(1, NAMES.m1, OLD, { op: "book", profession: "blacksmithing", recipes: [{ recipe_name: "Shield" }] }),
    craftEvent(2, NAMES.m2, NOW, { op: "book", profession: "blacksmithing", recipes: [{ recipe_name: "Shield Case" }] }),
    craftEvent(3, NAMES.m3, NOW, { op: "book", profession: "blacksmithing", recipes: [{ recipe_name: "Fancy Shield" }] }),
    craftEvent(4, NAMES.m4, NOW, { op: "book", profession: "blacksmithing", recipes: [{ recipe_name: "Shield" }] }),
    craftEvent(5, NAMES.m5, NOW, { op: "book", profession: "tailoring", recipes: [...recipes, { recipe_name: "Needle %_\\ Case" }] }),
  ];

  await f.data.storeEvents(officer, INSTALL_ONE, scans, UPLOAD);
  await withTestStores(f.d1, async testStores => {
    const tool = boundIn(testStores, guildCraftsTool("plain", UPLOAD));
    const lookup = async (query: string, limit?: number) => Schema.decodeUnknownSync(matches)(JSON.parse(await tool.run(JSON.stringify({ query, limit }))));

  assert.deepEqual((await lookup("Shield")).matches.map(row => row.character), [NAMES.m4, NAMES.m1, NAMES.m2, NAMES.m3]);
  assert.deepEqual((await lookup("%_\\")).matches.map(row => row.recipe_name), ["Needle %_\\ Case"]);
  assert.equal((await lookup("item:2147483648")).matches.length, 0);
  assert.equal((await lookup("Thread")).matches.length, 10);
  assert.equal((await lookup("Thread", 25)).matches.length, 25);
  assert.equal((await lookup("Thread", 25)).hasMore, true);
  assert.equal((await lookup("Shield", 4)).hasMore, false);
  const after = new Date((NOW + 30 * 86_400 + 1) * 1000).toISOString();

  assert.deepEqual(Schema.decodeUnknownSync(matches)(JSON.parse(await boundTool(f.d1, guildCraftsTool("plain", after)).run('{"query":"Shield"}'))).matches, []);

  for (const value of ["{", '{"query":" "}', '{"query":"x","profession":"unknown"}', '{"query":"x","limit":26}', '{"query":"x","limit":0}', '{"query":"x","requester":"gm"}']) {
    assert.match(Schema.decodeUnknownSync(error)(JSON.parse(await tool.run(value))).error, /valid filters/u);
  }
  });
});

function seedCraft(stack: ReturnType<typeof quietStack>, target: string, first: string, last: string) {
  const alt = stack.database.prepare(`INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main)
    VALUES (?, ?, ?, 'mage', 'frost', 'ranged', 0) RETURNING id`).get(target, first, last);

  const id = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(alt).id;

  stack.database.prepare(`INSERT INTO addon_character_crafts (character_id, profession, recipes_scanned_at, recipes_hash, updated_at)
    VALUES (?, 'tailoring', ?, 'aabbccdd', ?)`).run(id, NOW, UPLOAD);
  stack.database.prepare(`INSERT INTO addon_learned_recipes (character_id, profession, recipe_key, recipe_name)
    VALUES (?, 'tailoring', '1', 'Runecloth Bag')`).run(id);
}

test("the tool API keeps craft names in protected reads and keeps the plan report officer-only", async t => {
  const stack = quietStack();

  t.after(() => stack.close());
  const officer = fixtureId("member.m02");
  const member = fixtureId("member.m08");
  const target = fixtureId("member.m03");

  stack.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(member);
  stack.database.prepare("UPDATE characters SET first_name = 'ProtectedMain', last_name = 'Keeper' WHERE member_id = ? AND is_main = 1").run(target);

  seedCraft(stack, target, "ProtectedAlt", "Stitcher");

  async function open(requester: string) {
    const channel = stack.sim.openDm(requester);
    const message = stack.sim.say(channel, requester, "hello");

    await stack.hook(message, channel, requester, "hello", null, true);
    stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(UPLOAD, message);
    stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = '2099-01-01T00:00:00Z' WHERE run_id = ?").run(message);
    const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester, guild: GUILD_ID, channel, dm: true, run: message, exp: NOW + RUN_TOKEN_SECONDS });

    return {
      message,
      call: (family: string, name: string, args: string) => runPrepared(stack.env, prepareAgentTool(new Request("https://tools.test/agent-tools/" + family + "/" + name, {
        method: "POST", headers: { authorization: "Bearer " + token },
        body: JSON.stringify({ callId: crypto.randomUUID(), arguments: args }),
      }), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), UPLOAD)),
    };
  }

  const requester = await open(member);
  const response = await requester.call("read", "guild_crafts", '{"query":"Runecloth Bag"}');
  const text = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Literal(false) }))(await response.json()).text;

  assert.equal(response.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(matches)(JSON.parse(text)).matches.map(row => [row.character, row.main]), [["ProtectedAlt Stitcher", "ProtectedMain Keeper"]]);
  const words = stack.database.prepare("SELECT words FROM agent_run_words WHERE request_id = ? AND kind = 'private'").get(requester.message);

  assert.match(Schema.decodeUnknownSync(Schema.Struct({ words: Schema.String }))(words).words, /protectedalt.*protectedmain/u);
  assert.deepEqual(AGENT_TOOLS.guild_crafts, { access: "read", who: "member", where: "anywhere", private: true });
  assert.equal((await requester.call("write", "guild_crafts", '{"query":"Runecloth Bag"}')).status, 403);
  assert.equal((await requester.call("read", "guild_professions", "{}")).status, 200);
  const officerRun = await open(officer);
  const plan = await officerRun.call("read", "guild_professions", "{}");

  assert.equal(plan.status, 200);
  const planText = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Literal(false) }))(await plan.json()).text;

  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ plannedCharacters: Schema.Finite }))(JSON.parse(planText)).plannedCharacters, 0);
});

interface CraftDbHooks {
  readonly onMemberCheckBefore?: () => void | Promise<void>;
  readonly onSearchBefore?: () => void | Promise<void>;
  readonly onRunRecordAfter?: () => void;
}

function wrapCraftDb(base: D1Database, hooks: CraftDbHooks = {}) {
  let memberChecks = 0;
  let searchReads = 0;
  let totalReads = 0;

  const isSearch = (query: string) => /\bFROM\s+caller\s+CROSS\s+JOIN\b/iu.test(query) || /\baddon_learned_recipes\b/iu.test(query);
  const isMemberOnly = (query: string) => /\bFROM\s+members\b/iu.test(query) && !isSearch(query) && !/\bFROM\s+bot_requests\b/iu.test(query);
  const isRunRecord = (query: string) => /\bFROM\s+bot_requests\b/iu.test(query);

  const runRead = async <T>(query: string, execute: () => Promise<T>): Promise<T> => {
    totalReads += 1;

    if (isSearch(query)) {
      searchReads += 1;
      await hooks.onSearchBefore?.();

      return execute();
    }

    if (isMemberOnly(query)) {
      memberChecks += 1;
      await hooks.onMemberCheckBefore?.();

      return execute();
    }

    if (isRunRecord(query)) {
      const value = await execute();
      hooks.onRunRecordAfter?.();

      return value;
    }

    return execute();
  };

  const wrap = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values: D1Value[]) => wrap(query, stmt.bind(...values)),
    run: () => stmt.run(),
    first: <T extends object>() => runRead(query, () => stmt.first<T>()),
    all: <T extends object>() => runRead(query, () => stmt.all<T>()),
  });

  return {
    db: { prepare: query => wrap(query, base.prepare(query)) } satisfies D1Database,
    memberChecks: () => memberChecks,
    searchReads: () => searchReads,
    totalReads: () => totalReads,
  };
}

const toolApiBody = Schema.Struct({ text: Schema.String, isError: Schema.Boolean });

test("mid-read departure is reported as denied instead of empty across SQLite, chat, and tool API", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const officer = await f.device("officer");
  await f.data.storeEvents(officer, INSTALL_ONE, [
    craftEvent(1, NAMES.m1, NOW, { op: "book", profession: "tailoring", recipes: [BAGS] }),
  ], UPLOAD);

  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'plain'").run(UPLOAD);
  const directDenied = await runTestEffect(f.d1, searchGuildCrafts({ requester: "plain", query: "Runecloth Bag", now: NOW, limit: 10 }));
  const directEmpty = await runTestEffect(f.d1, searchGuildCrafts({ requester: "m2", query: "No Such Recipe", now: NOW, limit: 10 }));

  assert.deepEqual(directDenied, { status: "denied" });
  assert.deepEqual(directEmpty, { status: "ok", matches: [], hasMore: false });

  f.database.prepare("UPDATE members SET left_at = NULL WHERE id = 'plain'").run();

  const chatWrapped = wrapCraftDb(f.d1, {
    onSearchBefore: () => {
      f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'plain'").run(UPLOAD);
    },
  });

  const chatReply = JSON.parse(await boundTool(chatWrapped.db, guildCraftsTool("plain", UPLOAD)).run('{"query":"Runecloth Bag"}'));

  assert.deepEqual(chatReply, { error: GUILD_CRAFTS_NOT_MEMBER_MESSAGE });
  assert.equal(chatWrapped.totalReads(), 1);
  assert.equal(chatWrapped.memberChecks(), 0);
  assert.equal(chatWrapped.searchReads(), 1);

  const stack = quietStack();

  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const target = fixtureId("member.m03");

  seedCraft(stack, target, "ProtectedAlt", "Stitcher");

  const channel = stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, "hello");
  await stack.hook(runId, channel, member, "hello", null, true);
  stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(UPLOAD, runId);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = '2099-01-01T00:00:00Z' WHERE run_id = ?").run(runId);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: member, guild: GUILD_ID, channel, dm: true, run: runId, exp: NOW + RUN_TOKEN_SECONDS });

  const apiWrapped = wrapCraftDb(stack.env.DB, {
    onRunRecordAfter: () => {
      stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(UPLOAD, member);
    },
  });

  const response = await runPrepared(apiWrapped.db, prepareAgentTool(new Request("https://tools.test/agent-tools/read/guild_crafts", {
    method: "POST", headers: { authorization: "Bearer " + token },
    body: JSON.stringify({ callId: "mid-read-api", arguments: '{"query":"Runecloth Bag"}' }),
  }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), UPLOAD));

  const body = Schema.decodeUnknownSync(toolApiBody, strictFields)(await response.json());

  assert.equal(response.status, 200);
  assert.equal(body.isError, false);
  assert.deepEqual(JSON.parse(body.text), { error: GUILD_CRAFTS_NOT_MEMBER_MESSAGE });
  assert.equal(apiWrapped.memberChecks(), 0);
  assert.equal(apiWrapped.searchReads(), 1);
  assert.equal(stack.database.prepare("SELECT words FROM agent_run_words WHERE request_id = ?").all(runId).length, 0);
});

test("valid searches run one read, invalid filters check access before searching, and LeaseLost or faults stay distinct", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const officer = await f.device("officer");
  await f.data.storeEvents(officer, INSTALL_ONE, [
    craftEvent(1, NAMES.m1, NOW, { op: "book", profession: "tailoring", recipes: [BAGS] }),
  ], UPLOAD);

  const loadedWrapped = wrapCraftDb(f.d1);
  const loadedRaw = await boundTool(loadedWrapped.db, guildCraftsTool("plain", UPLOAD)).run('{"query":"Runecloth Bag"}');

  assert.equal(loadedWrapped.totalReads(), 1);
  assert.equal(loadedWrapped.memberChecks(), 0);
  assert.equal(loadedWrapped.searchReads(), 1);
  assert.deepEqual(Object.keys(Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(loadedRaw))), ["basis", "matches", "hasMore"]);

  const emptyWrapped = wrapCraftDb(f.d1);
  const emptyRaw = await boundTool(emptyWrapped.db, guildCraftsTool("plain", UPLOAD)).run('{"query":"missing"}');

  assert.equal(emptyWrapped.totalReads(), 1);
  assert.equal(emptyWrapped.searchReads(), 1);
  assert.deepEqual(Object.keys(Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(emptyRaw))), ["basis", "matches", "hasMore", "note"]);

  const invalidInputs = [
    "{", "", "null", "{}", '{"query":" "}', '{"query":"x","profession":"unknown"}', '{"query":"x","profession":null}',
    '{"query":"x","character":" "}', `{"query":"x","character":"${"a".repeat(49)}"}`, `{"query":"${"a".repeat(121)}"}`,
    '{"query":"x","limit":0}', '{"query":"x","limit":26}', '{"query":"x","limit":1.5}', '{"query":"x","limit":1e400}',
    '{"query":"x","requester":"gm"}',
  ];

  for (const raw of invalidInputs) {
    const activeWrapped = wrapCraftDb(f.d1);
    const activeReply = await boundTool(activeWrapped.db, guildCraftsTool("plain", UPLOAD)).run(raw);

    assert.equal(activeReply, JSON.stringify({ error: GUILD_CRAFTS_INVALID_MESSAGE }), raw);
    assert.equal(activeWrapped.memberChecks(), 1, raw);
    assert.equal(activeWrapped.searchReads(), 0, raw);

    const strangerWrapped = wrapCraftDb(f.d1);
    const strangerReply = await boundTool(strangerWrapped.db, guildCraftsTool("stranger", UPLOAD)).run(raw);

    assert.equal(strangerReply, JSON.stringify({ error: GUILD_CRAFTS_NOT_MEMBER_MESSAGE }), raw);
    assert.equal(strangerWrapped.memberChecks(), 1, raw);
    assert.equal(strangerWrapped.searchReads(), 0, raw);
  }

  const leaseSearch = new LeaseLost("search closed");
  const leaseAccess = new LeaseLost("access closed");

  await assert.rejects(
    boundTool(wrapCraftDb(f.d1, { onSearchBefore: () => { throw leaseSearch; } }).db, guildCraftsTool("plain", UPLOAD)).run('{"query":"Runecloth Bag"}'),
    caught => caught === leaseSearch,
  );
  await assert.rejects(
    boundTool(wrapCraftDb(f.d1, { onMemberCheckBefore: () => { throw leaseAccess; } }).db, guildCraftsTool("plain", UPLOAD)).run("{}"),
    caught => caught === leaseAccess,
  );

  const readFault = new Error("D1_ERROR: secret_scan_row");
  const accessFault = new Error("D1_ERROR: secret_member_row");

  const readOutcome = await runTestEffect(
    wrapCraftDb(f.d1, { onSearchBefore: () => { throw readFault; } }).db,
    runGuildCrafts({ memberId: "plain", now: UPLOAD, input: { query: "Runecloth Bag" } }),
  );

  assert.equal(readOutcome.outcome, "unavailable_evidence");
  assert.equal(readOutcome.reason, "read");
  assert.ok(readOutcome.cause instanceof D1Failed);
  assert.equal(readOutcome.cause.operation, "craft.searchGuildCrafts");
  assert.equal(readOutcome.cause.cause, readFault);

  const accessOutcome = await runTestEffect(
    wrapCraftDb(f.d1, { onMemberCheckBefore: () => { throw accessFault; } }).db,
    runGuildCrafts({ memberId: "plain", now: UPLOAD, input: {} }),
  );

  assert.equal(accessOutcome.outcome, "unavailable_evidence");
  assert.equal(accessOutcome.reason, "access");
  assert.ok(accessOutcome.cause instanceof D1Failed);
  assert.equal(accessOutcome.cause.operation, "membership.isActiveMember");
  assert.equal(accessOutcome.cause.cause, accessFault);

  const undefinedReadOutcome = await runTestEffect(
    wrapCraftDb(f.d1, { onSearchBefore: () => { throw undefined; } }).db,
    runGuildCrafts({ memberId: "plain", now: UPLOAD, input: { query: "Runecloth Bag" } }),
  );

  assert.equal(undefinedReadOutcome.outcome, "unavailable_evidence");
  assert.equal(undefinedReadOutcome.reason, "read");
  assert.equal("cause" in undefinedReadOutcome, false);

  const defect = new Error("unexpected craft defect");

  await assert.rejects(
    runTestEffect(
      f.d1,
      runGuildCrafts({ memberId: "plain", now: UPLOAD, input: {} }).pipe(
        Effect.provideServiceEffect(MembershipStore, Effect.map(MembershipStore, store => ({
          ...store,
          isActiveMember: () => Effect.die(defect),
        }))),
      ),
    ),
    caught => caught === defect,
  );
  await assert.rejects(
    runTestEffect(
      f.d1,
      runGuildCrafts({ memberId: "plain", now: UPLOAD, input: { query: "Runecloth Bag" } }).pipe(
        Effect.provideServiceEffect(CraftStore, Effect.map(CraftStore, store => ({
          ...store,
          searchGuildCrafts: () => Effect.die(defect),
        }))),
      ),
    ),
    caught => caught === defect,
  );

  await assert.rejects(
    boundTool(wrapCraftDb(f.d1, { onSearchBefore: () => { throw readFault; } }).db, guildCraftsTool("plain", UPLOAD)).run('{"query":"Runecloth Bag"}'),
    caught => caught instanceof GuildCraftsReadError && caught.reason === "read" && caught.cause === readFault && !caught.message.includes("secret_scan_row"),
  );
  await assert.rejects(
    boundTool(wrapCraftDb(f.d1, { onMemberCheckBefore: () => { throw accessFault; } }).db, guildCraftsTool("plain", UPLOAD)).run("{}"),
    caught => caught instanceof GuildCraftsReadError && caught.reason === "access" && caught.cause === accessFault && !caught.message.includes("secret_member_row"),
  );

  await assert.rejects(
    runTestEffect(f.d1, runGuildCrafts({ memberId: "   ", now: UPLOAD, input: { query: "Runecloth Bag" } })),
    /memberId/u,
  );
  await assert.rejects(
    runTestEffect(f.d1, runGuildCrafts({ memberId: "plain", now: "not-a-date", input: { query: "Runecloth Bag" } })),
    /timestamp/u,
  );

  const stack = quietStack();

  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const channel = stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, "crafts");
  await stack.hook(runId, channel, member, "crafts", null, true);
  stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(UPLOAD, runId);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = '2099-01-01T00:00:00Z' WHERE run_id = ?").run(runId);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: member, guild: GUILD_ID, channel, dm: true, run: runId, exp: NOW + RUN_TOKEN_SECONDS });

  const callApi = async (db: D1Database, callId: string, args: string) => {
    const response = await runPrepared(db, prepareAgentTool(new Request("https://tools.test/agent-tools/read/guild_crafts", {
      method: "POST", headers: { authorization: "Bearer " + token },
      body: JSON.stringify({ callId, arguments: args }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), UPLOAD));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiBody, strictFields)(await response.json()) };
  };

  for (const [label, hooks, args] of [
    ["search-fault", { onSearchBefore: () => { throw readFault; } }, '{"query":"Bag"}'],
    ["access-fault", { onMemberCheckBefore: () => { throw accessFault; } }, "{}"],
  ] as const) {
    const failed = await callApi(wrapCraftDb(stack.env.DB, hooks).db, label, args);

    assert.equal(failed.status, 200, label);
    assert.equal(failed.body.isError, true, label);
    assert.equal(failed.body.text.includes("secret_"), false, label);
  }

  for (const [label, hooks, args] of [
    ["search-lease", { onSearchBefore: () => { throw new LeaseLost("closed"); } }, '{"query":"Bag"}'],
    ["access-lease", { onMemberCheckBefore: () => { throw new LeaseLost("closed"); } }, "{}"],
  ] as const) {
    const closed = await callApi(wrapCraftDb(stack.env.DB, hooks).db, label, args);

    assert.equal(closed.status, 409, label);
    assert.equal(closed.body.isError, true, label);
  }
});

test("guildCraftsAction, tool API, and catalog share one typed decision and definition", async t => {
  const stack = quietStack();

  t.after(() => stack.close());
  const row = { message_id: "700000000000000210", channel_id: "700000000000000211", requester_id: fixtureId("member.m02"), request_text: "x", created_at: stack.now, reference_id: null };
  const parts = (officer: boolean) => ({ holds: rolesOf(officer ? "officer" : "member"), dm: false, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" });
  const expected = withSkillPointer(toolDefinition(guildCraftsContract));

  for (const [audience, officer] of [["member", false], ["officer", true]] as const) {
    const offline = agentToolDefinitions(audience).find(entry => entry.function.name === "guild_crafts");
    const runtime = (await runTestEffect(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, parts(officer)))).find(entry => entry.definition.function.name === "guild_crafts")?.definition;

    assert.equal(JSON.stringify(offline), JSON.stringify(expected), `${audience} offline`);
    assert.equal(JSON.stringify(runtime), JSON.stringify(expected), `${audience} runtime`);
  }

  const unexpected = () => assert.fail("unexpected store call");

  const deniedInvalid = await run(guildCraftsAction, {}, Context.make(GuildCraftsStore, {
    checkAccess: () => Effect.succeed(false),
    search: unexpected,
  }));

  assert.ok(Result.isFailure(deniedInvalid));
  assert.deepEqual(deniedInvalid.failure, { outcome: "refused", reason: "not_member", status: 403, message: GUILD_CRAFTS_NOT_MEMBER_MESSAGE });

  const deniedValid = await run(guildCraftsAction, { query: "Bag" }, Context.make(GuildCraftsStore, {
    checkAccess: unexpected,
    search: () => Effect.succeed({ status: "denied" }),
  }));

  assert.ok(Result.isFailure(deniedValid));
  assert.deepEqual(deniedValid.failure, { outcome: "refused", reason: "not_member", status: 403, message: GUILD_CRAFTS_NOT_MEMBER_MESSAGE });

  const contradictoryEmpty = await run(guildCraftsAction, { query: "Bag" }, Context.make(GuildCraftsStore, {
    checkAccess: unexpected,
    search: () => Effect.succeed({ status: "ok", matches: [], hasMore: true }),
  }));

  assert.ok(Result.isFailure(contradictoryEmpty));
  assert.deepEqual(contradictoryEmpty.failure, {
    outcome: "unavailable_evidence",
    reason: "read",
    message: "Shared craft scans are unavailable. Try again.",
  });

  const unavailableAccess = await run(guildCraftsAction, {}, Context.make(GuildCraftsStore, {
    checkAccess: () => Effect.fail(new GuildCraftsEvidenceUnavailable({ reason: "access", message: "down" })),
    search: unexpected,
  }));

  assert.ok(Result.isFailure(unavailableAccess));
  assert.deepEqual(unavailableAccess.failure, {
    outcome: "unavailable_evidence",
    reason: "access",
    message: "down",
  });

  const sampleMatch = {
    character: "Ash Grove", main: null, profession: "tailoring", skill: 300, max_skill: 300,
    recipe_name: "Bag", item_name: null, item_id: null, recipe_id: null, category: null, scanned_at: NOW, stale: false,
  };

  const trimmed = await run(guildCraftsAction, { query: " Bag ", limit: 1 }, Context.make(GuildCraftsStore, {
    checkAccess: unexpected,
    search: input => {
      assert.deepEqual(input, { query: "Bag", limit: 1 });

      return Effect.succeed({ status: "ok", matches: [sampleMatch, sampleMatch], hasMore: false });
    },
  }));

  assert.ok(Result.isSuccess(trimmed));
  assert.deepEqual(trimmed.success, { outcome: "loaded", basis: "in_game_scan", matches: [sampleMatch], hasMore: true });

  const member = fixtureId("member.m08");
  const target = fixtureId("member.m03");

  seedCraft(stack, target, "ParityAlt", "Weaver");

  const channel = stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, "crafts");
  await stack.hook(runId, channel, member, "crafts", null, true);
  stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(UPLOAD, runId);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = '2099-01-01T00:00:00Z' WHERE run_id = ?").run(runId);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: member, guild: GUILD_ID, channel, dm: true, run: runId, exp: NOW + RUN_TOKEN_SECONDS });

  const checkParity = async (label: string, args: string, input: { readonly query?: string; readonly limit?: number } | null) => {
    const decision = await runTestEffect(stack.env.DB, runGuildCrafts({ memberId: member, now: UPLOAD, input }));

    const projected = decision.outcome === "loaded" || decision.outcome === "empty"
      ? JSON.stringify(projectGuildCraftsOutput(decision))
      : JSON.stringify({ error: decision.message });

    const chat = await boundTool(stack.env.DB, guildCraftsTool(member, UPLOAD)).run(args);

    const apiResponse = await runPrepared(stack.env, prepareAgentTool(new Request("https://tools.test/agent-tools/read/guild_crafts", {
      method: "POST", headers: { authorization: "Bearer " + token },
      body: JSON.stringify({ callId: `parity-${label}`, arguments: args }),
    }), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), UPLOAD));

    const api = Schema.decodeUnknownSync(toolApiBody, strictFields)(await apiResponse.json());

    assert.equal(apiResponse.status, 200, label);
    assert.equal(api.isError, false, label);
    assert.equal(chat, projected, `${label} chat`);
    assert.equal(api.text, projected, `${label} api`);
  };

  await checkParity("loaded", '{"query":"Runecloth Bag"}', { query: "Runecloth Bag" });
  await checkParity("empty", '{"query":"No Match"}', { query: "No Match" });
  await checkParity("invalid", '{"limit":0}', { limit: 0 });
  stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(UPLOAD, member);
  await checkParity("denied-valid", '{"query":"Runecloth Bag"}', { query: "Runecloth Bag" });
  await checkParity("denied-invalid", "null", null);
});

test("guildCraftsContract keeps lazy cached parameters, code point bounds, and strict decoding to null", async () => {
  const parameters = guildCraftsContract.parameters;

  assert.equal(JSON.stringify(parameters), JSON.stringify({
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: 120 },
      profession: { type: "string", enum: craftProfessionCodes },
      character: { type: "string", minLength: 1, maxLength: 48 },
      limit: { default: 10, type: "integer", minimum: 1, maximum: 25 },
    },
    required: ["query"],
    additionalProperties: false,
  }));

  const unexpected = () => assert.fail("unexpected store call");
  const maxQuery = "😀".repeat(120);
  const maxCharacter = "😀".repeat(48);
  const seen: { readonly query: string; readonly character: string | undefined; readonly limit: number }[] = [];

  const accepted = await run(guildCraftsAction, { query: `  ${maxQuery}  `, character: `  ${maxCharacter}  ` }, Context.make(GuildCraftsStore, {
    checkAccess: unexpected,
    search: input => {
      seen.push({ query: input.query, character: input.character, limit: input.limit });

      return Effect.succeed({ status: "ok", matches: [], hasMore: false });
    },
  }));

  assert.ok(Result.isSuccess(accepted));
  assert.deepEqual(seen, [{ query: maxQuery, character: maxCharacter, limit: 10 }]);

  const decodeInput = Schema.decodeUnknownSync(GuildCraftsInput);

  for (const invalid of [
    undefined,
    new Date(),
    { query: "x", extra: 1 },
    { query: "x", limit: Infinity },
    { query: "😀".repeat(121) },
    { query: "x", character: "😀".repeat(49) },
    JSON.parse('{"query":"x","__proto__":{"admin":true}}'),
    JSON.parse('{"query":"x","constructor":{}}'),
    JSON.parse('{"query":"x","prototype":{}}'),
    Object.assign(Object.create({ extra: 1 }), { query: "x" }),
  ]) {
    assert.equal(decodeInput(invalid), null);
  }

  for (const invalid of [
    { query: "😀".repeat(121) },
    { query: "x", character: "😀".repeat(49) },
    { query: "x", constructor: {} },
    { query: "x", prototype: {} },
  ] as const) {
    const denied = await run(guildCraftsAction, invalid, Context.make(GuildCraftsStore, {
      checkAccess: () => Effect.succeed(false),
      search: unexpected,
    }));

    assert.ok(Result.isFailure(denied));
    assert.deepEqual(denied.failure, { outcome: "refused", reason: "not_member", status: 403, message: GUILD_CRAFTS_NOT_MEMBER_MESSAGE });

    const refused = await run(guildCraftsAction, invalid, Context.make(GuildCraftsStore, {
      checkAccess: () => Effect.succeed(true),
      search: unexpected,
    }));

    assert.ok(Result.isFailure(refused));
    assert.deepEqual(refused.failure, { outcome: "refused", reason: "invalid_input", status: 400, message: GUILD_CRAFTS_INVALID_MESSAGE });
  }
});
