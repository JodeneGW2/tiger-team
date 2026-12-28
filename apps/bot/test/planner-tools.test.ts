import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import { KnowledgePages, MemberDirectory, OwnCharacters, OwnSignups, PlannerCaller, RaidRosters, RaidSchedule, myCharacters, raidRoster, raidSchedule, type RaidRow, type RosterView } from "../src/capabilities/planner.ts";
import { findMemberContract, noRoster, notAMember, searchKnowledgeContract } from "../src/capabilities/planner-contracts.ts";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";

import { plannerTools, searchTerms } from "../src/planner-tools.ts";
import { plannerTrace, pruneBotHistory, saveBotMessage, syncKnowledge, syncRequestSearch } from "../src/bot-history.ts";
import { runPlannerMissSummary, preparePlannerMissComponent, missWeek } from "../src/planner-misses.ts";
import { signCommandId } from "../src/command-context.ts";
import { serverMemberIds } from "../src/member-sync.ts";
import { PROD_VARS } from "../prod-vars.ts";
import type { Env } from "../src/index.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runPrepared, runCapability as run, runPure } from "./run-effect.ts";
import { runOptional, effectTools } from "./bound-tools.ts";
import { unreadDiscord } from "./unread-discord.ts";

const NOW = "2026-10-07T12:00:00.000Z";

const MEMBER = "400000000000000001";

const REQUEST = "500000000000000001";

const INDEXED = "2026-10-03T00:00:00.000Z";

const CHANNEL = "810000000000000001";

const BOT = "100000000000000001";

const ROLE = "820000000000000001";

function fixture() {
  const { database, d1 } = openMigratedDatabase();
  const sent: string[] = [];

  const env: Env = { ...BOT_ENV_DEFAULTS, AH_FILES: new MemoryAuctionBucket(), ...PROD_VARS, DB: d1, DISCORD_BOT_TOKEN: "synthetic-token", DISCORD_PUBLIC_KEY: "test", DISCORD_CLIENT_SECRET: "test",
    DISCORD_APPLICATION_ID: BOT, FORM_SECRET: "synthetic-form-secret", PUBLIC_SITE_ORIGIN: "https://tools.test",
    ASSETS: { async fetch() { return Response.json([{ title: "Raid schedule", url: "/raiding", text: "Wednesday and Sunday at 8 pm Central." }]); } },
    FILES: { async get() { return null; } }, JOBS: { async send(job) { sent.push(job.id); } }, JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { return { response: "ready" }; } },
  };

  database.prepare("INSERT INTO members(id, display_name, rank, joined_at) VALUES (?, 'Rowan', 'officer', ?)").run(MEMBER, NOW);
  database.prepare("INSERT INTO characters(member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Rowan', 'Vale', 'warrior', 'fury', 'melee', 1)").run(MEMBER);
  database.prepare("INSERT INTO bot_requests(message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Officer', ?, 'Change raid topic', '2026-10-02T12:00:00.000Z', '2026-10-02', 'refused', 'needs_clarification')").run(REQUEST, MEMBER, CHANNEL);
  const paths: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    assert.equal(init?.method ?? "GET", "GET");
    const path = new URL(String(input)).pathname;
    paths.push(path);

    if (path.endsWith("/channels")) return Response.json([{ id: CHANNEL, guild_id: env.DISCORD_GUILD_ID, name: "raid", type: 0, permission_overwrites: [{ id: ROLE, type: 0, allow: "1024", deny: "2048" }, { id: MEMBER, type: 1, allow: "65536", deny: "0" }] }]);

    if (path.endsWith(`/guilds/${env.DISCORD_GUILD_ID}`)) return Response.json({ id: env.DISCORD_GUILD_ID, owner_id: "400000000000000099" });

    if (path.endsWith("/roles")) return Response.json([{ id: env.DISCORD_GUILD_ID, name: "@everyone", managed: false, position: 0, permissions: "0" }, { id: JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer, name: "Officer", managed: false, position: 9, permissions: "8" }, { id: ROLE, name: "Raider", managed: false, position: 1, permissions: "1024" }, { id: "820000000000000002", name: "Bot", managed: true, position: 10, permissions: "0" }]);

    if (path.endsWith("/users/@me")) return Response.json({ id: BOT });

    if (path.includes("/members?")) return Response.json([]);

    return Response.json({ user: { id: path.endsWith(`/members/${BOT}`) ? BOT : MEMBER, username: "rowan" }, nick: "Rowan", roles: path.endsWith(`/members/${BOT}`) ? ["820000000000000002"] : [JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer] });
  };

  return { database, env, transport, paths, sent };
}

test("planner searches trim incoming words and encode only trimmed values", () => {
  for (const term of [findMemberContract.input.fields.name, searchKnowledgeContract.input.fields.query]) {
    assert.equal(Schema.decodeUnknownSync(term)("  Ash  "), "Ash");
    assert.throws(() => Schema.encodeSync(term)("  Ash  "));
    assert.throws(() => Schema.decodeUnknownSync(term)("   "));
    assert.throws(() => Schema.decodeUnknownSync(term)("a".repeat(201)));
  }
});

test("find_member and search_knowledge read scoped facts and reject invalid arguments", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  await runTestEffect(f.env, syncKnowledge(f.env));
  const tools = effectTools(f.env, plannerTools(f.env, { transport: unreadDiscord, requesterId: MEMBER, channelId: CHANNEL }));

  const run = async (name: string, args: string) => {
    const tool = tools.find(tool => tool.definition.function.name === name);
    assert.ok(tool);

    return runPure(tool.run(args));
  };

  assert.deepEqual(tools.map(tool => tool.definition.function.name), ["find_member", "search_knowledge", "raid_schedule", "raid_roster", "my_characters", "my_signups"]);
  const memberRow = Schema.Array(looseStruct({ name: Schema.String, character: Schema.String, discord: Schema.String, rank: Schema.String, raiding: Schema.Boolean }));
  const foundRaider = Schema.decodeUnknownSync(memberRow)(JSON.parse(await run("find_member", '{"name":"Vale"}')));
  assert.equal(foundRaider[0]?.name, "Rowan Vale");
  assert.equal(foundRaider[0]?.character, "Rowan Vale");
  assert.equal(foundRaider[0]?.discord, "Rowan");
  assert.equal(foundRaider[0]?.raiding, true);
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000000098', 'Soren', 'member', '[]', ?)").run(NOW);
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('400000000000000098', 'Soren', 'Ash', 'paladin', 'protection', 'tank', 1)").run();
  const foundSocial = Schema.decodeUnknownSync(memberRow)(JSON.parse(await run("find_member", '{"name":"Soren"}')));
  assert.equal(foundSocial[0]?.rank, "member");
  assert.equal(foundSocial[0]?.raiding, false);
  assert.equal(await run("find_member", '{"name":"%"}'), "[]");
  assert.match(await run("search_knowledge", '{"query":"schedule OR secret"}'), /Wednesday/u);
  await assert.rejects(run("find_member", '{"name":"x","execute":"delete"}'));
  assert.equal(searchTerms('raid" OR *'), '"raid" OR "OR"');
});

test("weekly lists have no pings and only a current officer can add one durable sample", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  await runTestEffect(f.env, runPlannerMissSummary(f.env, NOW));
  await runTestEffect(f.env, runPlannerMissSummary(f.env, NOW));
  assert.equal(f.sent.length, 2);
  const jobs = f.database.prepare("SELECT payload FROM jobs WHERE kind = 'raid_command_post'").all();
  assert.equal(jobs.length, 1);
  const message = JSON.parse(String(jobs[0]?.payload)).message;
  assert.ok(message.content.split("\n").every((line: string) => line.startsWith("- ")));
  assert.deepEqual(message.allowed_mentions, { parse: [] });
  assert.doesNotMatch(message.content, /Change raid topic/u);
  assert.match(message.content, /https:\/\/discord.com\/channels\//u);
  assert.equal(message.components[0].components.length, 1);

  const input = { id: "600000000000000001", type: 3 as const, actorId: MEMBER, token: "test", channelId: f.env.DISCORD_BOT_LOG_CHANNEL_ID ?? null,
    customId: await signCommandId("miss", "sample", REQUEST, f.env.FORM_SECRET), values: new Map<string, string>(), selectedValues: [], messageId: "700000000000000001" };

  const context = { env: f.env, transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), now: NOW, context: { waitUntil() {} } };
  assert.match(JSON.stringify(await (await runPrepared(context.env, preparePlannerMissComponent({ ...input, actorId: "400000000000000099" }, context))).json()), /Only an officer/u);
  const hidden: typeof fetch = async (input, init) => String(input).endsWith("/channels") ? Response.json([]) : f.transport(input, init);
  assert.match(JSON.stringify(await (await runPrepared(context.env, preparePlannerMissComponent(input, { ...context, transport: withDiscordGlobalLimit(hidden, createDiscordGlobalLimit()) }))).json()), /cannot read that request/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) n FROM regression_samples").get()?.n, 0);
  assert.match(JSON.stringify(await (await runPrepared(context.env, preparePlannerMissComponent(input, context))).json()), /sample saved/u);
  await runPrepared(context.env, preparePlannerMissComponent(input, context));
  assert.equal(f.database.prepare("SELECT COUNT(*) n FROM regression_samples").get()?.n, 1);
  assert.deepEqual(missWeek(NOW), { start: "2026-09-28T00:00:00.000Z", end: "2026-10-05T00:00:00.000Z" });
});

test("cron snapshots reuse member reads, and old history is pruned", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const members: typeof fetch = async () => Response.json([{ user: { id: MEMBER, username: "Rowan" }, nick: "Rowan" }]);
  await runTestEffect(f.env.DB, serverMemberIds(f.env, withDiscordGlobalLimit(members, createDiscordGlobalLimit())));
  assert.equal(f.database.prepare("SELECT COUNT(*) n FROM server_snapshots").get()?.n, 1);
  await runTestEffect(f.env.DB, saveBotMessage({ id: "700000000000000001", channel: CHANNEL, author: MEMBER, direction: "received", content: "Old request", now: "2026-06-01T00:00:00.000Z" }));
  await runTestEffect(f.env.DB, saveBotMessage({ id: "700000000000000002", channel: CHANNEL, author: BOT, direction: "posted", content: "Done.", reference: "700000000000000001", now: NOW }));
  await runTestEffect(f.env.DB, Effect.flatMap(plannerTrace(REQUEST), trace => trace(0, { id: "old", type: "function", function: { name: "list_roles", arguments: "{}" } }, "[]")));
  f.database.prepare("UPDATE planner_tool_traces SET created_at = '2026-06-01T00:00:00.000Z'").run();
  await runTestEffect(f.env.DB, pruneBotHistory(NOW));
  assert.deepEqual(f.database.prepare("SELECT content FROM bot_messages").all().map(row => row.content), ["Done."]);
  assert.equal(f.database.prepare("SELECT COUNT(*) n FROM planner_tool_traces").get()?.n, 0);
  assert.equal(f.database.prepare("SELECT COUNT(*) n FROM server_snapshots").get()?.n, 1);
});

test("knowledge includes the command guide and is rewritten only when it changes; request search refreshes recent outcomes", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  let writes = 0;

  const db = { ...f.env.DB, prepare: f.env.DB.prepare.bind(f.env.DB), async batch(statements: Parameters<NonNullable<typeof f.env.DB.batch>>[0]) {
    writes++;

    return f.env.DB.batch?.(statements) ?? [];
  } };

  const env = { ...f.env, DB: db };
  await runTestEffect(env, syncKnowledge(env));
  await runTestEffect(env, syncKnowledge(env));
  assert.equal(writes, 1);
  assert.equal(f.database.prepare("SELECT COUNT(*) n FROM knowledge_sections WHERE title = 'Questions'").get()?.n, 1);
  f.database.prepare("UPDATE knowledge_sections SET url = '/changed' WHERE id = 1").run();
  await runTestEffect(env, syncKnowledge(env));
  assert.equal(writes, 2);
  assert.equal(f.database.prepare("SELECT url FROM knowledge_sections WHERE id = 1").get()?.url, "/raiding");

  const indexed = () => f.database.prepare("SELECT COUNT(*) n FROM past_requests_fts WHERE past_requests_fts MATCH 'filed'").get()?.n;
  f.database.prepare("UPDATE bot_requests SET state = 'filed', reason = 'discord_admin' WHERE message_id = ?").run(REQUEST);
  await runTestEffect(f.env.DB, syncRequestSearch("2026-10-08T12:00:00.000Z"));
  assert.equal(indexed(), 0);
  await runTestEffect(f.env.DB, syncRequestSearch(INDEXED));
  assert.equal(indexed(), 1);
});

test("request search writes only the requests whose text changed", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const changes = () => Number(f.database.prepare("SELECT total_changes() AS n").get()?.n);
  const found = (word: string) => f.database.prepare("SELECT message_id FROM past_requests_fts WHERE past_requests_fts MATCH ?").all(word).map(row => row.message_id);
  await runTestEffect(f.env.DB, syncRequestSearch(INDEXED));
  assert.deepEqual(found("clarification"), [REQUEST], "a new request is indexed");

  const before = changes();
  await runTestEffect(f.env.DB, syncRequestSearch(INDEXED));
  assert.equal(changes(), before, "an unchanged request is not written again");

  f.database.prepare("UPDATE bot_requests SET state = 'filed', reason = 'discord_admin' WHERE message_id = ?").run(REQUEST);
  const changed = changes();
  await runTestEffect(f.env.DB, syncRequestSearch(INDEXED));
  assert.ok(changes() > changed, "a changed outcome is written");
  assert.deepEqual(found("filed"), [REQUEST]);
  assert.deepEqual(found("clarification"), [], "the old text is gone from the index");
  const settled = changes();
  await runTestEffect(f.env.DB, syncRequestSearch(INDEXED));
  assert.equal(changes(), settled);
});

test("member reads use the current caller and recheck membership", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const other = "400000000000000002";
  f.database.prepare("INSERT INTO members(id, display_name, rank, joined_at) VALUES (?, 'Other', 'raider', ?)").run(other, NOW);
  f.database.prepare("INSERT INTO characters(member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Privatealt', 'Other', 'warrior', 'fury', 'melee', 1)").run(other);
  f.database.prepare("INSERT INTO raids(id, title, starts_at, ends_at, instance, size) VALUES (1, 'Next raid', '2026-10-08T12:00:00.000Z', '2026-10-08T15:00:00.000Z', 'Molten Core', 40)").run();
  f.database.prepare("INSERT INTO signups(raid_id, member_id, character_id, state, updated_at) SELECT 1, member_id, id, 'in', ? FROM characters").run(NOW);
  const tools = effectTools(f.env, plannerTools(f.env, { transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), requesterId: MEMBER, now: NOW }));

  const run = async (name: string, args = "{}") => {
    const tool = tools.find(item => item.definition.function.name === name);
    assert.ok(tool);

    return runPure(tool.run(args));
  };

  f.database.exec("INSERT INTO raids(id, title, starts_at, ends_at, instance, size) SELECT 2, 'Small raid', starts_at, ends_at, 'Other', 10 FROM raids WHERE id = 1");
  const schedule = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.Finite, size: Schema.Finite })))(JSON.parse(await run("raid_schedule")));
  assert.deepEqual(schedule, [{ id: 1, size: 40 }, { id: 2, size: 10 }]);
  assert.match(await run("raid_roster", '{"raid":1}'), /Privatealt.*Rowan/u);
  assert.match(await run("my_characters"), /Rowan/u);
  assert.doesNotMatch(await run("my_characters"), /Privatealt/u);
  assert.match(await run("my_signups"), /Next raid.*Rowan/u);
  assert.doesNotMatch(await run("my_signups"), /Privatealt/u);
  await assert.rejects(run("my_characters", JSON.stringify({ member: other })));
  await assert.rejects(run("raid_schedule", '{"limit":21}'), Schema.isSchemaError);
  await assert.rejects(run("raid_schedule", "{"), SyntaxError);
  await assert.rejects(run("raid_roster", '{"raid":"1 OR 1=1"}'));
  f.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(MEMBER);
  assert.equal(f.paths.length, 0);
  assert.match(await run("my_characters"), /Rowan/u);
  f.database.prepare("UPDATE members SET rank = 'applicant' WHERE id = ?").run(MEMBER);
  assert.match(await run("raid_roster", '{"raid":1}'), /cannot read/u);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER);
  assert.match(await run("my_characters"), /cannot use/u);
  const anonymous = effectTools(f.env, plannerTools(f.env, { transport: unreadDiscord }));
  assert.match(await runOptional(anonymous.find(tool => tool.definition.function.name === "my_signups")?.run("{}")) ?? "", /cannot use/u);
});

const DEFINITIONS = [
  { name: "find_member", description: "Find active members by Discord name or character. Returns public rank, raiding (false for non-raiding social 'member' rank), duties and characters with class, spec and role. Never suggest raiding: false members for raid roles or compositions.", parameters: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 200 } }, required: ["name"], additionalProperties: false } },
  { name: "search_knowledge", description: "Search public FAQ, loot rules, raid schedule and commands built from the site.", parameters: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 200 } }, required: ["query"], additionalProperties: false } },
  { name: "raid_schedule", description: "Current and planned raids. Match by date, name, size, kind and crew. Ask which raid if several fit. Officers in private see held raids and roster draft and confirmation times. When the page is full, increase offset by limit for more raids.", parameters: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { limit: { default: 10, type: "integer", minimum: 1, maximum: 20 }, offset: { default: 0, type: "integer", minimum: 0, maximum: 9_007_199_254_740_991 } }, required: ["limit", "offset"], additionalProperties: false } },
  { name: "raid_roster", description: "Read names, characters, roles, signup states and absence flags for one raid. Use this list to find replacements by role. For signup or thread removals, officers in private can read signupChanges. It gives the last confirmed seat, out time and recorded source. An unknown source or leftGuild flag does not explain why someone went out. Never guess who acted. For officers in private, pendingProposal is the saved roster draft that still waits for Confirm: its id, expiry and every seat with seat, role and ids. It is a draft, not who is seated. Pass its id to draft_raid to change one seat.", parameters: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { raid: { type: "integer", exclusiveMinimum: 0, maximum: 9_007_199_254_740_991 } }, required: ["raid"], additionalProperties: false } },
  { name: "my_characters", description: "Read only the current caller's active characters, with the id and readToken that set_my_character_spec needs. The caller is fixed by the bot.", parameters: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {}, additionalProperties: false } },
  { name: "my_signups", description: "Read only the current caller's upcoming raid signups. The caller is fixed by the bot.", parameters: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { limit: { default: 10, type: "integer", minimum: 1, maximum: 20 } }, required: ["limit"], additionalProperties: false } },
];

const SCAN_AT = Math.floor(Date.parse(NOW) / 1_000) - 60;

const RAIDER = "400000000000000011";

const SOCIAL = "400000000000000012";

const WIRE = {
  find_member: "[{\"name\":\"Tank Main\",\"rank\":\"raider\",\"duties\":\"[\\\"loot_master\\\"]\",\"character\":\"Tank Main\",\"class\":\"warrior\",\"spec\":\"protection\",\"role\":\"tank\",\"discord\":\"Rae\",\"raiding\":true}]",
  find_member_social: "[{\"name\":\"Social Pally\",\"rank\":\"member\",\"duties\":\"[]\",\"character\":\"Social Pally\",\"class\":\"paladin\",\"spec\":\"holy\",\"role\":\"healer\",\"discord\":\"Sam\",\"raiding\":false}]",
  search_knowledge: "[{\"title\":\"Raid schedule\",\"url\":\"/raiding\",\"text\":\"Wednesday and Sunday at 8 pm Central.\"},{\"title\":\"Commands\",\"url\":\"/\",\"text\":\"1. Type **/** in any channel or in a DM\\n2. Pick a command\\n3. Only you see the reply\\n\\n• `/me character set`: name, class, spec (do first)\\n• `/me settings timezone:` → raid times in your time\\n• `/raid signup` · `/away` · `/raid schedule`\\n• `/events browse`: the guild event calendar and signups\\n• `/events create`: organize a dungeon or battleground run\\n• `/loot me`: your loot credit and turn. You claim loot in the game, with the addon\\n• `/raid` · `/me` · `/loot`: everything else is in those menus\"}]",
  schedule_member: "[{\"id\":1,\"title\":\"Onyx Karazhan\",\"instance\":\"Karazhan\",\"size\":10,\"starts_at\":\"2026-10-08T01:00:00.000Z\",\"ends_at\":\"2026-10-08T03:00:00.000Z\",\"is_optional\":0,\"status\":\"planned\",\"kind\":\"official\",\"crew\":\"onyx\",\"discord_start\":\"<t:1791421200:F>\"}]",
  schedule_officer: "[{\"id\":1,\"title\":\"Onyx Karazhan\",\"instance\":\"Karazhan\",\"size\":10,\"starts_at\":\"2026-10-08T01:00:00.000Z\",\"ends_at\":\"2026-10-08T03:00:00.000Z\",\"is_optional\":0,\"status\":\"planned\",\"kind\":\"official\",\"crew\":\"onyx\",\"roster\":{\"draftExpiresAt\":\"2026-10-07T20:00:00.000Z\",\"confirmedAt\":\"2026-10-06T10:00:00.000Z\"},\"discord_start\":\"<t:1791421200:F>\"},{\"id\":2,\"title\":\"Held Gruul\",\"instance\":\"Gruul\",\"size\":25,\"starts_at\":\"2026-10-09T01:00:00.000Z\",\"ends_at\":\"2026-10-09T03:00:00.000Z\",\"is_optional\":1,\"status\":\"planned\",\"kind\":\"optional\",\"crew\":null,\"roster\":{\"draftExpiresAt\":null,\"confirmedAt\":null},\"discord_start\":\"<t:1791507600:F>\",\"held\":true,\"posts_at\":\"<t:1791396000:F>\"}]",
  schedule_page: "[{\"id\":2,\"title\":\"Held Gruul\",\"instance\":\"Gruul\",\"size\":25,\"starts_at\":\"2026-10-09T01:00:00.000Z\",\"ends_at\":\"2026-10-09T03:00:00.000Z\",\"is_optional\":1,\"status\":\"planned\",\"kind\":\"optional\",\"crew\":null,\"roster\":{\"draftExpiresAt\":null,\"confirmedAt\":null},\"discord_start\":\"<t:1791507600:F>\",\"held\":true,\"posts_at\":\"<t:1791396000:F>\"}]",
  roster_member: "{\"members\":[{\"name\":\"Rowan Vale\",\"character\":\"Rowan Vale\",\"discord\":\"Rowan\",\"role\":\"melee\",\"state\":\"in\",\"absent\":false},{\"name\":\"Tank Main\",\"character\":\"Tank Main\",\"discord\":\"Rae\",\"role\":\"tank\",\"state\":\"in\",\"absent\":false}],\"gaps\":{\"tank\":1,\"healer\":5,\"melee\":7,\"ranged\":5}}",
  roster_officer: "{\"members\":[{\"name\":\"Rowan Vale\",\"character\":\"Rowan Vale\",\"discord\":\"Rowan\",\"role\":\"melee\",\"state\":\"in\",\"absent\":false,\"level\":null},{\"name\":\"Tank Main\",\"character\":\"Tank Main\",\"discord\":\"Rae\",\"role\":\"tank\",\"state\":\"in\",\"absent\":false,\"level\":60}],\"gaps\":{\"tank\":1,\"healer\":5,\"melee\":7,\"ranged\":5},\"levelsObservedAt\":\"2026-10-07T11:59:00.000Z\",\"signupChanges\":[{\"name\":\"Social Pally\",\"character\":\"Social Pally\",\"discord\":\"Sam\",\"outAt\":\"2026-10-07T13:00:00.000Z\",\"source\":\"unknown\"}],\"pendingProposal\":{\"id\":\"draft-1\",\"expiresAt\":\"2026-10-07T20:00:00.000Z\",\"list\":\"signups and crew defaults\",\"seats\":[{\"name\":\"Tank Main\",\"character\":\"Tank Main\",\"discord\":\"Rae\",\"memberId\":\"400000000000000011\",\"characterId\":11,\"seat\":\"main\",\"role\":\"tank\",\"group\":null,\"source\":\"signup\"}]}}",
  roster_held: "{\"members\":[{\"name\":\"Tank Main\",\"character\":\"Tank Main\",\"discord\":\"Rae\",\"role\":\"tank\",\"state\":\"in\",\"absent\":false,\"level\":60}],\"gaps\":{\"tank\":1,\"healer\":5,\"melee\":8,\"ranged\":5},\"levelsObservedAt\":\"2026-10-07T11:59:00.000Z\"}",
  roster_hidden: "{\"error\":\"The raid is missing or you cannot read its roster.\"}",
  characters_receipt: "[{\"id\":11,\"first_name\":\"Tank\",\"last_name\":\"Main\",\"class\":\"warrior\",\"spec\":\"protection\",\"role\":\"tank\",\"is_main\":1,\"level\":70,\"readToken\":\"tiger-team:command:chars:read:11_d2e699c3eb:jPJJWCdPc_BCdpujZwH5YxwauZUB1wLkNzVaDGfBHE8\"}]",
  characters_no_run: "[{\"id\":11,\"first_name\":\"Tank\",\"last_name\":\"Main\",\"class\":\"warrior\",\"spec\":\"protection\",\"role\":\"tank\",\"is_main\":1,\"level\":70}]",
  characters_no_secret: "[{\"id\":11,\"first_name\":\"Tank\",\"last_name\":\"Main\",\"class\":\"warrior\",\"spec\":\"protection\",\"role\":\"tank\",\"is_main\":1,\"level\":70}]",
  signups: "[{\"raid\":1,\"title\":\"Onyx Karazhan\",\"instance\":\"Karazhan\",\"starts_at\":\"2026-10-08T01:00:00.000Z\",\"status\":\"planned\",\"state\":\"in\",\"character\":\"Tank Main\"}]",
  signups_officer: "[{\"raid\":1,\"title\":\"Onyx Karazhan\",\"instance\":\"Karazhan\",\"starts_at\":\"2026-10-08T01:00:00.000Z\",\"status\":\"planned\",\"state\":\"in\",\"character\":\"Tank Main\"}]",
  gone: "{\"error\":\"You cannot use this read tool.\"}",
  anonymous: "{\"error\":\"You cannot use this read tool.\"}",
};

function wireFixture() {
  const f = fixture();
  const { database } = f;
  const member = (id: string, name: string, rank: string, duties = "[]") => database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)").run(id, name, rank, duties, NOW);

  member(RAIDER, "Rae", "raider", '["loot_master"]');
  member(SOCIAL, "Sam", "member");
  member("400000000000000013", "Gone", "raider");
  database.prepare("UPDATE members SET left_at = ? WHERE id = '400000000000000013'").run(NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, level) VALUES (11, ?, 'Tank', 'Main', 'warrior', 'protection', 'tank', 1, 70)").run(RAIDER);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (12, ?, 'Social', 'Pally', 'paladin', 'holy', 'healer', 1)").run(SOCIAL);
  database.prepare("INSERT INTO raids (id, title, starts_at, ends_at, instance, size, is_optional) VALUES (1, 'Onyx Karazhan', '2026-10-08T01:00:00.000Z', '2026-10-08T03:00:00.000Z', 'Karazhan', 10, 0)").run();
  database.prepare("INSERT INTO raids (id, title, starts_at, ends_at, instance, size, is_optional, held_until) VALUES (2, 'Held Gruul', '2026-10-09T01:00:00.000Z', '2026-10-09T03:00:00.000Z', 'Gruul', 25, 1, '2026-10-07T18:00:00.000Z')").run();
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 11, 'in', ?), (1, ?, 12, 'out', ?), (2, ?, 11, 'in', ?), (1, ?, 1, 'in', ?)").run(RAIDER, NOW, SOCIAL, "2026-10-07T13:00:00.000Z", RAIDER, NOW, MEMBER, NOW);
  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at) VALUES ('draft-1', 1, ?, 'draft', '2026-10-07T20:00:00.000Z', ?)").run(MEMBER, NOW);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('draft-1', 1, ?, 11, 'tank', 'main', 0, 'in', ?)").run(RAIDER, NOW);
  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES ('done-1', 1, ?, 'confirmed', '2026-10-07T20:00:00.000Z', ?, ?, '2026-10-06T10:00:00.000Z')").run(MEMBER, NOW, MEMBER);
  database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-1', ?, 'hash-1', 'test', ?)").run(MEMBER, NOW);
  database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('scan-1', 'dev-1', 'install-1', 1, 'guild_roster', ?, ?, 1, ?)").run(SCAN_AT, JSON.stringify({ kind: "guild_roster", guild: "Tiger Team", count: 1, names: ["Tank"], levels: [60] }), NOW);
  database.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES ('scan-1', 'applied', ?)").run(NOW);
  database.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'scan-1')").run(SCAN_AT);

  const officersChannel = PROD_VARS.DISCORD_OFFICERS_CHANNEL_ID;

  const ask = async (requesterId: string | undefined, channelId: string | undefined, name: string, args: string, requestId?: string, env: Env = f.env) => {
    const tools = effectTools(env, plannerTools(env, { transport: unreadDiscord, now: NOW, requesterId, channelId, requestId }));
    const tool = tools.find(item => item.definition.function.name === name) ?? assert.fail(`no tool ${name}`);

    return runPure(tool.run(args));
  };

  return { ...f, officersChannel, ask };
}

test("the tools keep their definitions and their order", async () => {
  const f = fixture();
  const tools = effectTools(f.env, plannerTools(f.env, { transport: unreadDiscord }));
  f.database.close();
  assert.deepEqual(tools.map(tool => ({ name: tool.definition.function.name, description: tool.definition.function.description, parameters: tool.definition.function.parameters })), DEFINITIONS);
  assert.ok(tools.every(tool => tool.definition.type === "function" && tool.access === undefined));
});

test("every tool answers with the same JSON text for the same state", async t => {
  const f = wireFixture();
  t.after(() => f.database.close());
  await runTestEffect(f.env, syncKnowledge(f.env));

  const wire = {
    find_member: await f.ask(undefined, undefined, "find_member", '{"name":"  tank "}'),
    find_member_social: await f.ask(undefined, undefined, "find_member", '{"name":"sam"}'),
    search_knowledge: await f.ask(undefined, undefined, "search_knowledge", '{"query":"schedule"}'),
    schedule_member: await f.ask(RAIDER, "810000000000000001", "raid_schedule", "{}"),
    schedule_officer: await f.ask(MEMBER, f.officersChannel, "raid_schedule", '{"limit":5,"offset":0}'),
    schedule_page: await f.ask(MEMBER, f.officersChannel, "raid_schedule", '{"limit":1,"offset":1}'),
    roster_member: await f.ask(RAIDER, "810000000000000001", "raid_roster", '{"raid":1}'),
    roster_officer: await f.ask(MEMBER, f.officersChannel, "raid_roster", '{"raid":1}'),
    roster_held: await f.ask(MEMBER, f.officersChannel, "raid_roster", '{"raid":2}'),
    roster_hidden: await f.ask(MEMBER, "810000000000000001", "raid_roster", '{"raid":2}'),
    characters_receipt: await f.ask(RAIDER, undefined, "my_characters", "{}", REQUEST),
    characters_no_run: await f.ask(RAIDER, undefined, "my_characters", "{}"),
    characters_no_secret: await f.ask(RAIDER, undefined, "my_characters", "{}", REQUEST, { ...f.env, FORM_SECRET: "" }),
    signups: await f.ask(RAIDER, "810000000000000001", "my_signups", '{"limit":10}'),
    signups_officer: await f.ask(RAIDER, f.officersChannel, "my_signups", '{"limit":10}'),
    gone: await f.ask("400000000000000013", undefined, "my_characters", "{}"),
    anonymous: await f.ask(undefined, undefined, "raid_schedule", "{}"),
  };

  assert.deepEqual(wire, WIRE);
});

test("a bad argument throws before any read, and an unknown key is a bad argument", async t => {
  const f = wireFixture();
  t.after(() => f.database.close());

  const cases: readonly (readonly [string, string])[] = [
    ["find_member", "not json"], ["find_member", "null"], ["find_member", '{"name":"   "}'], ["find_member", '{"name":"x","extra":1}'], ["find_member", `{"name":"${"x".repeat(201)}"}`],
    ["search_knowledge", "{}"], ["search_knowledge", '{"query":1}'],
    ["raid_schedule", '{"limit":0}'], ["raid_schedule", '{"limit":21}'], ["raid_schedule", '{"limit":1.5}'], ["raid_schedule", '{"offset":-1}'], ["raid_schedule", '{"offset":"1"}'], ["raid_schedule", '{"extra":1}'], ["raid_schedule", "[]"],
    ["raid_roster", "{}"], ["raid_roster", '{"raid":0}'], ["raid_roster", '{"raid":"1"}'], ["raid_roster", '{"raid":1.5}'], ["raid_roster", '{"raid":1,"extra":true}'],
    ["my_characters", '{"member":"x"}'], ["my_characters", "not json"], ["my_characters", "[]"], ["my_characters", "1"], ["my_signups", '{"limit":21}'], ["my_signups", '{"limit":null}'],
  ];

  const DB = countD1(f.env.DB);

  for (const [name, args] of cases) {
    await assert.rejects(f.ask(RAIDER, undefined, name, args, REQUEST, { ...f.env, DB }), args === "not json" ? SyntaxError : Schema.isSchemaError, `${name} ${args}`);
    assert.deepEqual(DB.counts(), { statements: 0, batches: 0 }, name);
  }
});

const RAID_ROW: RaidRow = { id: 1, title: "Onyx Karazhan", instance: "Karazhan", size: 10, starts_at: "2026-10-08T01:00:00.000Z", ends_at: "2026-10-08T03:00:00.000Z", is_optional: 0, status: "planned", held_until: null, draftExpiresAt: "2026-10-07T20:00:00.000Z", confirmedAt: null };

const TANK = { names: { name: "Tank Main", character: "Tank Main", discord: undefined }, role: "tank", state: "in", absent: false, level: 60 };

function refusalOf<F>(answer: Result.Result<unknown, F>): F {
  assert.ok(Result.isFailure(answer));

  return answer.failure;
}

function fixedPlanner(options: { readonly member?: boolean; readonly officer?: boolean; readonly roster?: RosterView | null }) {
  const calls: unknown[] = [];

  const services = Context.make(PlannerCaller, { isActiveMember: Effect.succeed(options.member ?? true) }).pipe(
    Context.add(RaidSchedule, { page: request => Effect.sync(() => {
      calls.push(request);

      return { officer: options.officer ?? false, raids: [RAID_ROW, { ...RAID_ROW, id: 2, is_optional: 1, held_until: "2026-10-07T18:00:00.000Z" }] };
    }) }),
    Context.add(RaidRosters, { read: request => Effect.sync(() => {
      calls.push(request);

      return options.roster ?? null;
    }) }),
    Context.add(OwnCharacters, {
      list: Effect.succeed([{ id: 11, first_name: "Tank", last_name: "Main", class: "warrior", spec: "protection", role: "tank", is_main: 1, level: null }]),
      receipt: null,
    }),
    Context.add(MemberDirectory, { active: Effect.succeed([]) }),
    Context.add(KnowledgePages, { search: () => Effect.succeed([]) }),
    Context.add(OwnSignups, { upcoming: () => Effect.succeed([]) }),
    Context.add(RequestTime, { now: NOW }),
  );

  return { services, calls };
}

test("the schedule shows an officer the roster times and a held raid, and nobody else", async () => {
  const member = fixedPlanner({});
  const answer = await run(raidSchedule, {}, member.services);
  assert.ok(Result.isSuccess(answer));
  assert.deepEqual(member.calls, [{ limit: 10, offset: 0, now: NOW }], "the defaults and the time of the request reach the service");
  assert.deepEqual(answer.success.map(raid => raid.roster), [undefined, undefined]);
  assert.deepEqual(answer.success.map(raid => [raid.kind, raid.crew, raid.held]), [["official", "onyx", undefined], ["optional", null, true]]);

  const officer = await run(raidSchedule, { limit: 5, offset: 1 }, fixedPlanner({ officer: true }).services);
  assert.ok(Result.isSuccess(officer));
  assert.deepEqual(officer.success[0]?.roster, { draftExpiresAt: "2026-10-07T20:00:00.000Z", confirmedAt: null });
  assert.equal(officer.success[1]?.posts_at, "<t:1791396000:F>");
});

test("a caller who is not an active member gets a refusal as a value, and the services read nothing", async () => {
  const f = fixedPlanner({ member: false, roster: { members: [TANK], gaps: { tank: 0, healer: 0, melee: 0, ranged: 0 }, levels: null, outs: null, pending: null } });

  const answers = [await run(raidSchedule, {}, f.services), await run(raidRoster, { raid: 1 }, f.services), await run(myCharacters, {}, f.services)];

  for (const answer of answers) assert.deepEqual(refusalOf(answer), notAMember);

  assert.deepEqual(f.calls, []);
});

test("a roster is read as the viewer's view of it: levels and outs only when the service gives them, and no roster is a refusal", async () => {
  const gaps = { tank: 1, healer: 0, melee: 0, ranged: 0 };
  const everyone = await run(raidRoster, { raid: 1 }, fixedPlanner({ roster: { members: [TANK], gaps, levels: null, outs: null, pending: null } }).services);
  assert.ok(Result.isSuccess(everyone));
  assert.deepEqual(everyone.success, { members: [{ name: "Tank Main", character: "Tank Main", discord: undefined, role: "tank", state: "in", absent: false, level: undefined }], gaps, levelsObservedAt: undefined, signupChanges: undefined, signupChangesTruncated: undefined, pendingProposal: undefined });

  const officer = await run(raidRoster, { raid: 1 }, fixedPlanner({ roster: { members: [TANK], gaps, levels: { observedAt: null }, outs: { changes: [], truncated: true }, pending: null } }).services);
  assert.ok(Result.isSuccess(officer));
  assert.equal(officer.success.members[0]?.level, 60);
  assert.equal(officer.success.levelsObservedAt, null, "a scan that shows no time is still a scan");
  assert.equal(officer.success.signupChanges, undefined, "no one is out");
  assert.equal(officer.success.signupChangesTruncated, true);

  const none = fixedPlanner({ roster: null });
  const refused = await run(raidRoster, { raid: 9 }, none.services);
  assert.ok(Result.isFailure(refused));
  assert.deepEqual(refused.failure, noRoster);
  assert.deepEqual(none.calls, [{ raid: 9, now: NOW }]);
});

test("arguments that do not fit the input are refused before the handler runs", async () => {
  const f = fixedPlanner({});

  const answers = [await run(raidRoster, { raid: 0 }, f.services), await run(raidRoster, { raid: 1, extra: true }, f.services), await run(raidRoster, [], f.services), await run(raidSchedule, { limit: 21 }, f.services), await run(myCharacters, { member: "x" }, f.services)];

  for (const answer of answers) assert.ok(refusalOf(answer) instanceof InvalidInput);

  assert.deepEqual(f.calls, []);
});

test("find_member ranks exact full character and Discord alias matches before partials and before the 20-result cap", async t => {
  const f = fixture();
  t.after(() => f.database.close());

  for (let index = 1; index <= 24; index += 1) {
    const id = `4000000000000010${String(index).padStart(2, "0")}`;
    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(id, `Partial${index}`, `2026-09-${String(index).padStart(2, "0")}T12:00:00.000Z`);
    f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'mage', 'fire', 'ranged', 1)").run(id, `Sam${index}`, "Smithstone");
  }

  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000002001', 'ExactDiscord', 'raider', '[]', '2026-10-01T12:00:00.000Z')").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('400000000000002001', 'Sam', 'Smith', 'warrior', 'arms', 'melee', 1)").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('400000000000002001', 'Bram', 'Vale', 'priest', 'holy', 'healer', 0)").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES ('400000000000002001', 'Archived', 'Alt', 'rogue', 'combat', 'melee', 0, ?)").run(NOW);

  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES ('400000000000002002', 'DepartedSam', 'raider', '[]', '2026-09-01T00:00:00.000Z', ?)").run(NOW);
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('400000000000002002', 'Sam', 'Smith', 'hunter', 'survival', 'ranged', 1)").run();

  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000002003', 'PlainSelene', 'raider', '[]', '2026-10-02T12:00:00.000Z')").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('400000000000002003', 'Selene', 'Star', 'druid', 'restoration', 'healer', 1)").run();
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000002004', 'AccentedSelene', 'raider', '[]', '2026-10-03T12:00:00.000Z')").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('400000000000002004', 'Sélène', 'Star', 'druid', 'balance', 'ranged', 1)").run();

  const tools = effectTools(f.env, plannerTools(f.env, { transport: unreadDiscord, requesterId: MEMBER, channelId: CHANNEL }));
  const findTool = tools.find(tool => tool.definition.function.name === "find_member");
  assert.ok(findTool);
  const rowSchema = Schema.Array(looseStruct({ name: Schema.String, character: Schema.NullOr(Schema.String), discord: Schema.optional(Schema.String) }));
  const search = async (name: string) => Schema.decodeUnknownSync(rowSchema)(JSON.parse(await runPure(findTool.run(JSON.stringify({ name })))));

  const exactChar = await search("Sam Smith");
  assert.equal(exactChar[0]?.character, "Sam Smith");
  assert.equal(exactChar[0]?.discord, "ExactDiscord");
  assert.equal(exactChar.some(row => row.discord === "DepartedSam"), false);

  const exactAlias = await search("ExactDiscord");
  assert.deepEqual(exactAlias.map(row => ({ character: row.character, discord: row.discord })), [
    { character: "Sam Smith", discord: "ExactDiscord" },
    { character: "Bram Vale", discord: "ExactDiscord" },
  ]);

  const accented = await search("Sélène Star");
  assert.deepEqual(accented.map(row => row.character), ["Sélène Star", "Selene Star"]);
});

test("find_member ranks exact Discord alias spelling ahead of folded character matches", async t => {
  const f = fixture();
  t.after(() => f.database.close());

  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000003001', 'OtherAlias', 'raider', '[]', '2026-09-01T12:00:00.000Z')").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('400000000000003001', 'Sélène', 'Star', 'druid', 'balance', 'ranged', 1)").run();
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000003002', 'Selene Star', 'raider', '[]', '2026-10-01T12:00:00.000Z')").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('400000000000003002', 'Bram', 'Vale', 'priest', 'holy', 'healer', 1)").run();

  const tools = effectTools(f.env, plannerTools(f.env, { transport: unreadDiscord, requesterId: MEMBER, channelId: CHANNEL }));
  const findTool = tools.find(tool => tool.definition.function.name === "find_member");
  assert.ok(findTool);
  const rowSchema = Schema.Array(looseStruct({ character: Schema.NullOr(Schema.String), discord: Schema.optional(Schema.String) }));
  const rows = Schema.decodeUnknownSync(rowSchema)(JSON.parse(await runPure(findTool.run(JSON.stringify({ name: "Selene Star" })))));

  assert.deepEqual(rows.map(row => ({ character: row.character, discord: row.discord })), [
    { character: "Bram Vale", discord: "Selene Star" },
    { character: "Sélène Star", discord: "OtherAlias" },
  ]);
});
