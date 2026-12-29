import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { test } from "node:test";
import { looseObject, looseStruct } from "@tiger/core/schema";
import { failQuery } from "../../../packages/core/test/data-test-adapter.ts";
import { signRunToken } from "@tiger/core/run-token";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { guildFactsTool } from "../src/agent-guild-facts.ts";
import { runPrepared, runCapability as run, runPure, runFake } from "./run-effect.ts";

import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { AGENT_TOOLS, toolAccess } from "../src/agent-tool-registry.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { chatTool } from "../src/capabilities/chat-tool.ts";
import { InvalidInput, RequestTime, strictFields } from "../src/capabilities/contract.ts";
import {
  GUILD_FACTS_INVALID_MESSAGE,
  GuildFactsRecords,
  guildFacts,
  guildFactsContract,
  type GuildFactsCaller,
  type GuildFactsInput,
} from "../src/capabilities/guild-facts.ts";
import { NO_CHARACTER } from "@tiger/core/game-name";
import { SKILL_FILES } from "../src/agent-skills-data.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";

const GM = fixtureId("member.m01");

const MEMBER = fixtureId("member.m07");

const OFFICER = fixtureId("member.m02");

const AUTHOR = fixtureId("member.m13");

const GENERAL = fixtureId("channel.general");

const idle = { async startBot() { return { status: "accepted" as const }; }, async pollBot() { return { status: "unanswered" as const }; }, async completeBotTool() { return { status: "accepted" as const }; }, async abortBot() { return true; } };

function open() {
  const stack = new Stack({ service: idle, gateway: { stats: new Map() } }, 4);
  stack.now = "2026-12-10T19:00:00.000Z";
  const facts = (requester: string, args: Readonly<Record<string, string | number>>) => runPure(effectTools(stack.env.DB, guildFactsTool({ requester, now: stack.now })).run(JSON.stringify(args))).then(text => Schema.decodeUnknownSync(looseObject)(JSON.parse(text)));

  return { stack, facts };
}

const days = (stack: Stack, count: number): string => new Date(Date.parse(stack.now) - count * 86_400_000).toISOString();

test("guild facts are private reads", () => {
  assert.deepEqual(toolAccess("guild_facts"), { access: "read", who: "member", where: "anywhere", private: true });
});

test("a guild with no raid held says so, and the next raids are listed", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-10T18:00:00Z") });
  const { stack, facts } = open();
  t.after(() => stack.close());
  const raids = await facts(MEMBER, { topic: "raids" });

  assert.equal(raids["note"], "The guild has not held a raid yet.");
  assert.equal(Schema.decodeUnknownSync(looseStruct({ raidsHeld: Schema.Finite }))(raids["totals"]).raidsHeld, 0);
  assert.ok(Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(raids["upcoming"]).length > 0);
});

test("guild facts distinguish missing attendance from recorded absences even with a signup", async t => {
  const { stack, facts } = open();
  t.after(() => stack.close());
  const db = stack.database;
  const when = days(stack, 5);
  const character = Schema.decodeUnknownSync(Schema.Finite)(db.prepare("SELECT id FROM characters WHERE member_id = ?").get(MEMBER)?.["id"]);

  for (const [id, start] of [[900, days(stack, 6)], [901, days(stack, 7)]] as const) {
    db.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (?, ?, ?, 'Deeps', 'Deeps', 10, 'planned')").run(id, start, when);
    db.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, ?, 'in', ?)").run(id, MEMBER, character, days(stack, 8));
  }

  db.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, recorded_by, recorded_at) VALUES (901, ?, ?, 'no_show', ?, ?)").run(MEMBER, character, OFFICER, when);
  const raids = await facts(MEMBER, { topic: "raids", query: "Deeps" });
  const past = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.Finite, signed_in: Schema.Finite, attended: Schema.NullOr(Schema.Finite) })))(raids["past"]);

  assert.deepEqual(past, [
    { id: 900, signed_in: 1, attended: null },
    { id: 901, signed_in: 1, attended: 0 },
  ]);
});

test("a held raid shows its bosses and attendance", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-10T18:00:00Z") });
  const { stack, facts } = open();
  t.after(() => stack.close());
  const db = stack.database;
  db.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (900, ?, ?, 'Barrow Deeps', 'Barrow Deeps', 10, 'planned')").run(days(stack, 5), days(stack, 5));
  db.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status, pulls, killed_at) VALUES (900, 'Gorrak', 1, 'killed', 4, ?)").run(days(stack, 5));
  const character = Schema.decodeUnknownSync(Schema.Finite)(db.prepare("SELECT id FROM characters WHERE member_id = ?").get(MEMBER)?.["id"]);
  db.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (900, ?, ?, 'in', ?)").run(MEMBER, character, days(stack, 6));
  db.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (900, ?, ?, 'present', 120, ?, ?)").run(MEMBER, character, OFFICER, days(stack, 5));

  const raids = await facts(MEMBER, { topic: "raids" });
  const past = Schema.decodeUnknownSync(Schema.Array(looseStruct({ instance: Schema.String, signed_in: Schema.Finite, attended: Schema.Finite })))(raids["past"]);

  assert.equal(raids["note"], undefined);
  assert.equal(past[0]?.instance, "Barrow Deeps");
  assert.equal(past[0]?.attended, 1);
  assert.equal(Schema.decodeUnknownSync(Schema.Array(looseStruct({ boss: Schema.String, pulls: Schema.Finite })))(raids["bosses"])[0]?.boss, "Gorrak");
  assert.equal(raids["attendedNames"], undefined, "a member has no tool for the names");
  assert.match(Schema.decodeUnknownSync(Schema.String)((await facts(OFFICER, { topic: "raids" }))["attendedNames"]), /raid_attendance.*Never fill them from signups/u);

  db.prepare("UPDATE members SET duties = '[]' WHERE id = ?").run(OFFICER);
  assert.equal((await facts(OFFICER, { topic: "raids" }))["attendedNames"], undefined);
});

test("the next raids count the signups of current members only", async t => {
  const { stack, facts } = open();
  t.after(() => stack.close());
  const db = stack.database;
  const soon = new Date(Date.parse(stack.now) + 3 * 86_400_000).toISOString();

  db.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (902, ?, ?, 'Barrow Deeps', 'Barrow Deeps', 10, 'planned')").run(soon, soon);
  db.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (902, ?, 'in', ?), (902, ?, 'in', ?)").run(MEMBER, stack.now, AUTHOR, stack.now);
  const count = async () => Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.Finite, signed_in: Schema.Finite })))((await facts(MEMBER, { topic: "raids" }))["upcoming"]).find(raid => raid.id === 902)?.signed_in;

  assert.equal(await count(), 2);
  db.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(stack.now, AUTHOR);
  assert.equal(await count(), 1);
});

test("members: recent joins carry a mention, and only an officer gets the counts of applications", async t => {
  const { stack, facts } = open();
  t.after(() => stack.close());
  stack.database.prepare("UPDATE members SET joined_at = ? WHERE id = ?").run(days(stack, 2), fixtureId("member.m21"));

  const member = await facts(MEMBER, { topic: "members", days: 7 });
  const joined = Schema.decodeUnknownSync(Schema.Array(looseStruct({ name: Schema.String, mention: Schema.String })))(member["joinedInWindow"]);

  assert.deepEqual(joined.map(row => row.name), ["Ulric Dale"]);
  assert.equal(joined[0]?.mention, `<@${fixtureId("member.m21")}>`);
  assert.equal(member["officerCounts"], undefined, "a raider gets no application counts");

  const officer = await facts(OFFICER, { topic: "members" });
  assert.ok(officer["officerCounts"] !== undefined, "an officer gets counts");
  assert.deepEqual(Object.keys(Schema.decodeUnknownSync(looseObject)(officer["officerCounts"])).sort(), ["applicationsByStatus", "note", "openTrialReviews"], "counts only: no application text and no score");
});

test("members: each person has a crew, and crewCounts counts the active members of each crew", async t => {
  const { stack, facts } = open();
  t.after(() => stack.close());
  const db = stack.database;
  const named = db.prepare("SELECT display_name AS name FROM members WHERE id = ?").get(MEMBER)?.["name"];

  db.prepare("UPDATE members SET crew = 'onyx' WHERE id = ?").run(MEMBER);
  db.prepare("UPDATE members SET crew = 'amber' WHERE id IN (?, ?)").run(OFFICER, fixtureId("member.m21"));
  db.prepare("UPDATE members SET joined_at = ? WHERE id = ?").run(days(stack, 2), fixtureId("member.m21"));
  db.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at, crew) VALUES ('gone-from-amber', 'Gone Away', 'raider', '[]', ?, ?, 'amber')").run(stack.now, stack.now);

  const result = await facts(MEMBER, { topic: "members", days: 7 });
  const counts = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ crew: Schema.String, members: Schema.Finite })))(result["crewCounts"]);

  assert.deepEqual(counts, [{ crew: "amber", members: 2 }, { crew: "onyx", members: 1 }], "a member who left is not counted, and a member with no crew is not in the counts");
  assert.equal(Schema.decodeUnknownSync(Schema.Array(looseStruct({ crew: Schema.NullOr(Schema.String) })))(result["joinedInWindow"])[0]?.crew, "amber");

  const match = Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String, crew: Schema.NullOr(Schema.String) })))((await facts(MEMBER, { topic: "members", query: String(named) }))["matches"]).find(row => row.id === MEMBER);

  assert.equal(match?.crew, "onyx");
  db.prepare("UPDATE members SET crew = NULL WHERE id = ?").run(MEMBER);
  assert.equal(Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String, crew: Schema.NullOr(Schema.String) })))((await facts(MEMBER, { topic: "members", query: String(named) }))["matches"]).find(row => row.id === MEMBER)?.crew, null, "no crew yet shows as null");
});

test("members: a member found by name shows the specs that the addon read, and says when the active spec differs from /me", async t => {
  const { stack, facts } = open();
  t.after(() => stack.close());
  const db = stack.database;
  const named = String(db.prepare("SELECT display_name AS name FROM members WHERE id = ?").get(MEMBER)?.["name"]);
  const character = Number(db.prepare("SELECT id FROM characters WHERE member_id = ? AND archived_at IS NULL ORDER BY is_main DESC, id").get(MEMBER)?.["id"]);

  db.prepare("UPDATE characters SET class = 'paladin', spec = 'holy', role = 'healer' WHERE id = ?").run(character);

  const lookup = async () => Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String, addonSpecs: Schema.optional(Schema.Array(looseStruct({ addonSpecs: Schema.String, meSpec: Schema.String, differsFromMe: Schema.Boolean, classDiffers: Schema.Boolean }))) })))((await facts(MEMBER, { topic: "members", query: named }))["matches"]).find(row => row.id === MEMBER);

  assert.equal((await lookup())?.addonSpecs, undefined, "nothing is shown before the addon read the character");

  const groups = JSON.stringify([
    { group: 1, trees: [{ name: "Holy", points: 31 }, { name: "Protection", points: 0 }, { name: "Retribution", points: 20 }] },
    { group: 2, trees: [{ name: "Holy", points: 0 }, { name: "Protection", points: 11 }, { name: "Retribution", points: 40 }] },
  ]);

  db.prepare("INSERT INTO character_talents (character_id, class, scanned_at, active_group, groups, received_at) VALUES (?, 'paladin', 1795651200, 1, ?, ?)").run(character, groups, stack.now);
  assert.deepEqual((await lookup())?.addonSpecs?.map(row => [row.addonSpecs, row.meSpec, row.differsFromMe, row.classDiffers]), [["Holy 31/0/20 (active) · Retribution 0/11/40", "holy", false, false]]);
  db.prepare("UPDATE character_talents SET active_group = 2 WHERE character_id = ?").run(character);
  assert.deepEqual((await lookup())?.addonSpecs?.map(row => [row.addonSpecs, row.differsFromMe]), [["Retribution 0/11/40 (active) · Holy 31/0/20", true]]);
  assert.equal(db.prepare("SELECT spec FROM characters WHERE id = ?").get(character)?.["spec"], "holy", "the read never changes the /me spec");
});

test("the guild_facts description and skill name the crews, so a crew question reaches the tool", () => {
  const description = guildFactsContract.description;

  assert.match(description, /Onyx or Amber/u);
  assert.match(description, /how many members each crew has/u);
  assert.match(SKILL_FILES["guild-facts.md"], /crewCounts/u);
  assert.match(SKILL_FILES["guild-facts.md"], /Onyx or Amber/u);
});

test("the raid roster counts active Raiders, officers and GM once, with no cap and no alts or excluded ranks", async t => {
  const { stack, facts } = open();
  t.after(() => stack.close());

  const read = async () => Schema.decodeUnknownSync(Schema.Struct({
    activeRaidRosterCount: Schema.Finite,
    activeRaidRosterRoleCounts: Schema.Struct({ tank: Schema.Finite, healer: Schema.Finite, melee: Schema.Finite, ranged: Schema.Finite, unrecorded: Schema.Finite }),
    rankCounts: Schema.Array(Schema.Struct({ rank: Schema.String, members: Schema.Finite })),
  }))(await facts(MEMBER, { topic: "members" }));

  const before = await read();
  const roles = ["tank", "healer", "melee", "ranged"] as const;
  const roleDelta = { tank: 0, healer: 0, melee: 0, ranged: 0, unrecorded: 2 };

  for (const index of Array.from({ length: 22 }, (_, value) => value)) {
    const id = `extra-raider-${index}`;
    stack.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(id, `Extra Raider ${index}`, stack.now);

    if (index === 0) continue;
    const role = index === 1 ? "healer" : roles[index % roles.length] ?? "tank";
    roleDelta[role] += 1;
    stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Main', ?, 'mage', '', ?, 1)").run(id, `Extra${index}`, role);

    if (index === 1) {
      stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'AltOne', 'Extra', 'warrior', '', 'tank', 0), (?, 'AltTwo', 'Extra', 'mage', '', 'ranged', 0)").run(id, id);
    }
  }

  stack.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('extra-officer', 'Extra Officer', 'officer', '[]', ?), ('extra-gm', 'Extra GM', 'gm', '[]', ?)").run(stack.now, stack.now);
  stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('extra-officer', 'Main', 'Officer', 'mage', '', 'ranged', 1), ('extra-officer', 'Alt', 'Officer', 'warrior', '', 'tank', 0)").run();
  roleDelta.ranged += 1;

  stack.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES ('left-raider', 'Left Raider', 'raider', '[]', ?, ?)").run(stack.now, stack.now);
  stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('left-raider', 'Left', 'Raider', 'warrior', '', 'tank', 1)").run();
  stack.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('extra-trial', 'Extra Trial', 'trial', '[]', ?), ('extra-reserve', 'Extra Reserve', 'reserve', '[]', ?), ('extra-member', 'Extra Member', 'member', '[]', ?)").run(stack.now, stack.now, stack.now);
  stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('extra-trial', 'Main', 'Trial', 'priest', '', 'healer', 1), ('extra-reserve', 'Main', 'Reserve', 'rogue', '', 'melee', 1), ('extra-member', 'Main', 'Member', 'mage', '', 'ranged', 1)").run();

  const after = await read();
  assert.equal(after.activeRaidRosterCount, before.activeRaidRosterCount + 24);
  assert.ok(after.activeRaidRosterCount > 20);
  assert.deepEqual(after.activeRaidRosterRoleCounts, {
    tank: before.activeRaidRosterRoleCounts.tank + roleDelta.tank,
    healer: before.activeRaidRosterRoleCounts.healer + roleDelta.healer,
    melee: before.activeRaidRosterRoleCounts.melee + roleDelta.melee,
    ranged: before.activeRaidRosterRoleCounts.ranged + roleDelta.ranged,
    unrecorded: before.activeRaidRosterRoleCounts.unrecorded + roleDelta.unrecorded,
  });
  assert.equal(Object.values(after.activeRaidRosterRoleCounts).reduce((total, count) => total + count, 0), after.activeRaidRosterCount);

  const page = Schema.Struct({
    members: Schema.Array(Schema.Struct({ name: Schema.String, discord: Schema.optional(Schema.String), character: Schema.NullOr(Schema.String), role: Schema.NullOr(Schema.String), mention: Schema.String })),
    nextOffset: Schema.NullOr(Schema.Finite),
  });

  const listed = [];
  let offset: number | null = 0;

  while (offset !== null) {
    const result = Schema.decodeUnknownSync(page)(await facts(MEMBER, { topic: "roster", offset, limit: 11 }));
    listed.push(...result.members);
    assert.ok(result.nextOffset === null || result.nextOffset > offset);
    offset = result.nextOffset;
  }

  assert.equal(listed.length, after.activeRaidRosterCount);
  assert.equal(new Set(listed.map(row => row.mention)).size, listed.length);
  assert.deepEqual(listed.find(row => row.mention === "<@extra-raider-1>"), {
    name: "Main Extra1", discord: "Extra Raider 1", character: "Main Extra1", role: "healer", mention: "<@extra-raider-1>",
  });
  assert.deepEqual(listed.find(row => row.mention === "<@extra-raider-0>"), { name: NO_CHARACTER, discord: "Extra Raider 0", character: null, role: null, mention: "<@extra-raider-0>" });
  assert.ok(!listed.some(row => ["Extra Trial", "Extra Reserve", "Extra Member", "Left Raider"].includes(row.discord ?? row.name)));

  for (const options of [{ query: "Example" }, { limit: 50 }]) {
    const result = await facts(MEMBER, { topic: "roster", ...options });
    const error = Schema.decodeUnknownSync(Schema.String)(result["error"]);
    assert.match(error, /members.*query/u);
    assert.match(error, /limit.*40/u);
    assert.match(error, /nextOffset/u);
  }

  const ranks = new Map(after.rankCounts.map(row => [row.rank, row.members]));
  const oldRanks = new Map(before.rankCounts.map(row => [row.rank, row.members]));
  assert.equal(ranks.get("raider"), (oldRanks.get("raider") ?? 0) + 22);
  assert.equal(ranks.get("officer"), (oldRanks.get("officer") ?? 0) + 1);
  assert.equal(ranks.get("gm"), (oldRanks.get("gm") ?? 0) + 1);

  for (const rank of ["trial", "reserve", "member"]) {
    assert.equal(ranks.get(rank), (oldRanks.get(rank) ?? 0) + 1, `${rank} keeps its separate active count`);
  }
});

test("a person who is not a member of the guild gets no facts", async t => {
  const { stack, facts } = open();
  t.after(() => stack.close());

  assert.match(JSON.stringify(await facts("700900000000000001", { topic: "raids" })), /members of the guild/u);
  assert.match(JSON.stringify(await facts("700900000000000001", { topic: "roster" })), /members of the guild/u);
  assert.match(JSON.stringify(await facts(MEMBER, { topic: "nonsense" })), /Give a topic/u);
});

test("members: member-rank social players are marked raiding: false in matches and joinedInWindow", async t => {
  const { stack, facts } = open();
  t.after(() => stack.close());
  const db = stack.database;

  db.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('social-tank-1', 'Soren', 'member', '[]', ?)").run(days(stack, 1));
  db.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('social-tank-1', 'Soren', 'Ash', 'paladin', 'protection', 'tank', 1)").run();

  const result = await facts(MEMBER, { topic: "members", days: 7 });
  const lookup = await facts(MEMBER, { topic: "members", query: "Soren" });
  const matches = Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String, rank: Schema.String, raiding: Schema.Boolean })))(lookup["matches"]);
  const joined = Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String, rank: Schema.String, raiding: Schema.Boolean })))(result["joinedInWindow"]);

  assert.equal(matches.find(row => row.id === "social-tank-1")?.raiding, false);
  assert.equal(joined.find(row => row.id === "social-tank-1")?.raiding, false);
  assert.match(String(result["note"]), /non-raiding social rank/u);

  const raiderName = String(db.prepare("SELECT display_name AS name FROM members WHERE id = ?").get(MEMBER)?.["name"]);
  const raiderMatches = Schema.decodeUnknownSync(Schema.Array(looseStruct({ id: Schema.String, raiding: Schema.Boolean })))((await facts(MEMBER, { topic: "members", query: raiderName }))["matches"]);
  assert.equal(raiderMatches.find(row => row.id === MEMBER)?.raiding, true);
});

test("the same main appears in matches, trials and joins when a Discord alias differs", async t => {
  const { stack, facts } = open();
  t.after(() => stack.close());
  stack.database.prepare("UPDATE members SET display_name = 'Old Alias', rank = 'trial', joined_at = ? WHERE id = ?").run(stack.now, MEMBER);
  stack.database.prepare("UPDATE characters SET first_name = 'Cedar', last_name = 'Pine' WHERE member_id = ? AND is_main = 1").run(MEMBER);
  const data = { ...await facts(MEMBER, { topic: "members" }), ...await facts(MEMBER, { topic: "members", query: "Old Alias" }) };

  for (const key of ["matches", "trials", "joinedInWindow"]) {
    const rows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, discord: Schema.optional(Schema.String) })))(data[key]);
    assert.deepEqual(rows.find(row => row.id === MEMBER), { id: MEMBER, name: "Cedar Pine", discord: "Old Alias" });
  }
});

test("guild facts reject extra fields inside a roster row before chat can display them", async () => {
  const unexpected = () => Effect.die(new Error("unexpected read"));
  const row = { name: "Ember", character: "Ember", mention: "<@1>", role: "tank", extra: "unexpected" };

  const services = Context.make(GuildFactsRecords, {
    caller: () => Effect.succeed({ rank: "member", lead: 0 }),
    roster: () => Effect.succeed({ members: [row], nextOffset: null }),
    raids: unexpected, members: unexpected,
  }).pipe(Context.add(RequestTime, { now: "2026-12-15T00:00:00Z" }));

  const tool = chatTool(guildFacts, services);

  await assert.rejects(runFake(tool.run('{"topic":"roster"}')), { name: "SchemaError" });
});

test("the GM can read counts and attendance guidance", async t => {
  const { stack, facts } = open();
  t.after(() => stack.close());
  const gmMembers = await facts(GM, { topic: "members" });
  assert.ok(gmMembers["officerCounts"] !== undefined);
  const gmRaids = await facts(GM, { topic: "raids" });
  assert.match(Schema.decodeUnknownSync(Schema.String)(gmRaids["attendedNames"]), /raid_attendance/u);
});

const INVALID_ERROR = "Give a topic from roster, raids or members. For one player use members with query. For roster start with topic alone. The optional limit is 1 to 40. Pass nextOffset as offset until null.";


test("query faults let unrelated bound batches run", async t => {
  const { stack } = open();
  t.after(() => stack.close());
  const db = failQuery(stack.env.DB, query => query.includes("blocked"), new Error("blocked"));
  assert.ok(db.batch);
  const results = await db.batch([db.prepare("SELECT ? AS value").bind(7)]);
  assert.equal(results.length, 1);
});


test("handler entry: chat, tool API, run, and runEffect share guildFacts.handler with strict contract and no serviceAction", async t => {
  const now = "2026-12-16T12:00:00.000Z";
  const unexpected = () => Effect.die(new Error("unexpected read"));

  const emptyRaids = { totals: { raidsHeld: 0, raidsUpcoming: 0, raidsCancelled: 0, firstRaid: null, latestRaid: null }, upcoming: [], past: [], bosses: [] };
  const emptyRoster = { members: [], nextOffset: null };

  const emptyMembers = {
    activeRaidRosterCount: 0,
    activeRaidRosterRoleCounts: { tank: 0, healer: 0, melee: 0, ranged: 0, unrecorded: 0 },
    rankCounts: [],
    note: "note",
    crewCounts: [],
    joinedInWindow: [],
    leftInWindow: 0,
    trials: [],
  };

  const { stack } = open();
  t.after(() => stack.close());

  assert.equal(guildFacts.contract, guildFactsContract);
  assert.deepEqual(guildFactsContract.access, AGENT_TOOLS.guild_facts);
  assert.deepEqual(guildFactsContract.annotations, { readOnly: true, destructive: false, idempotent: true, openWorld: false });
  assert.equal(GUILD_FACTS_INVALID_MESSAGE, INVALID_ERROR);
  assert.deepEqual(guildFactsTool({ requester: MEMBER, now }).definition, toolDefinition(guildFactsContract));

  const seen: ({ readonly input: GuildFactsInput } | { readonly input: GuildFactsInput; readonly flag: boolean })[] = [];

  const record = <T>(entry: (typeof seen)[number], value: T) => Effect.sync(() => {
    seen.push(entry);

    return value;
  });

  const makeServices = (overrides: {
    readonly caller?: () => Effect.Effect<GuildFactsCaller | null>;
    readonly roster?: () => Effect.Effect<typeof emptyRoster>;
    readonly raids?: () => Effect.Effect<typeof emptyRaids>;
    readonly members?: () => Effect.Effect<typeof emptyMembers>;
  } = {}) => Context.make(GuildFactsRecords, {
    caller: overrides.caller ?? (() => Effect.succeed({ rank: "raider", lead: 0 })),
    roster: overrides.roster ?? (input => record({ input: { ...input } }, emptyRoster)),
    raids: overrides.raids ?? ((input, flag) => record({ input: { ...input }, flag }, emptyRaids)),
    members: overrides.members ?? ((input, flag) => record({ input: { ...input }, flag }, emptyMembers)),
  }).pipe(Context.add(RequestTime, { now }));

  const handler = t.mock.method(guildFacts, "handler");
  const guarded = makeServices({ caller: unexpected });
  const guardedTool = chatTool(guildFacts, guarded);

  for (const raw of ["not json", "null", "[]", "{}"]) {
    assert.equal(await runFake(guardedTool.run(raw)), JSON.stringify({ error: INVALID_ERROR }), raw);
  }

  for (const invalid of [
    null,
    {},
    { topic: "loot" },
    { topic: "quotes" },
    { topic: "channel" },
    { topic: "roster", query: "Alder" },
    { topic: "roster", days: 7 },
    { topic: "roster", offset: -1 },
    { topic: "roster", offset: Number.MAX_SAFE_INTEGER + 1 },
    { topic: "roster", limit: 41 },
    { topic: "raids", offset: 0 },
    { topic: "raids", days: 0 },
    { topic: "raids", days: 366 },
    { topic: "raids", days: 1.5 },
    { topic: "raids", limit: 0 },
    { topic: "raids", query: "x".repeat(121) },
    { topic: "raids", extra: 1 },
  ]) {
    const label = JSON.stringify(invalid);
    const viaRun = await run(guildFacts, invalid, guarded);
    assert.ok(Result.isFailure(viaRun) && viaRun.failure instanceof InvalidInput && viaRun.failure.capability === "guild_facts", label);
    assert.equal(await runFake(guardedTool.run(label)), JSON.stringify({ error: INVALID_ERROR }), label);
  }

  assert.equal(handler.mock.callCount(), 0, "invalid input must not enter guildFacts.handler");

  const nonMember = makeServices({ caller: () => Effect.succeed(null), roster: unexpected, raids: unexpected, members: unexpected });
  const refusedRun = await run(guildFacts, { topic: "raids" }, nonMember);
  assert.ok(Result.isFailure(refusedRun));
  assert.deepEqual(refusedRun.failure, { error: "Guild facts are for members of the guild." });

  const base = makeServices();
  const maxQuery = "Q".repeat(120);
  const rosterRun = await run(guildFacts, { topic: "roster" }, base);
  assert.ok(Result.isSuccess(rosterRun) && rosterRun.success.topic === "roster" && rosterRun.success.asOf === now);

  await run(guildFacts, { topic: "raids" }, base);
  await run(guildFacts, { topic: "raids", query: `  ${maxQuery}  ` }, makeServices({ caller: () => Effect.succeed({ rank: "officer", lead: 1 }) }));
  await run(guildFacts, { topic: "raids", query: "   " }, base);
  await run(guildFacts, { topic: "members" }, base);
  await run(guildFacts, { topic: "members" }, makeServices({ caller: () => Effect.succeed({ rank: "officer", lead: 0 }) }));
  await run(guildFacts, { topic: "members" }, makeServices({ caller: () => Effect.succeed({ rank: "gm", lead: 1 }) }));

  assert.deepEqual(seen, [
    { input: { topic: "roster", offset: 0, limit: 40 } },
    { input: { topic: "raids", limit: 15 }, flag: false },
    { input: { topic: "raids", query: maxQuery, limit: 15 }, flag: true },
    { input: { topic: "raids", query: "", limit: 15 }, flag: false },
    { input: { topic: "members", limit: 15 }, flag: false },
    { input: { topic: "members", limit: 15 }, flag: true },
    { input: { topic: "members", limit: 15 }, flag: true },
  ]);

  for (const fault of [new Error("synthetic-facts-secret"), new LeaseLost("facts lease lost")]) {
    for (const broken of [
      makeServices({ caller: () => Effect.promise(() => Promise.reject(fault)) }),
      makeServices({ roster: () => Effect.promise(() => Promise.reject(fault)) }),
    ]) {
      await assert.rejects(run(guildFacts, { topic: "roster" }, broken), error => error === fault);
    }
  }

  const encodeOutput = Schema.encodeUnknownSync(guildFactsContract.output, strictFields);
  assert.throws(() => encodeOutput({ topic: "roster", asOf: now, members: [], nextOffset: null, extra: true }), Schema.isSchemaError);

  const dm = stack.sim.openDm(MEMBER);
  const runId = stack.sim.say(dm, MEMBER, "facts");
  await stack.hook(runId, dm, MEMBER, "facts", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), runId);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: MEMBER, guild: GUILD_ID, channel: dm, dm: true, run: runId, exp: Math.floor(Date.now() / 1_000) + 600 });

  const post = (family: "read" | "write", callId: string, args: string) => new Request(`https://tools.test/agent-tools/${family}/guild_facts`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ callId, arguments: args }),
  });

  const beforeApi = handler.mock.callCount();
  const writeResponse = await runPrepared(stack.env, prepareAgentTool(post("write", "call-w", '{"topic":"roster"}'), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  assert.equal(writeResponse.status, 403);
  assert.equal(handler.mock.callCount(), beforeApi, "write family refusal must not enter guildFacts.handler");

  const readResponse = await runPrepared(stack.env, prepareAgentTool(post("read", "call-r", '{"topic":"roster"}'), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  const readBody = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }))(await readResponse.json());
  assert.equal(readResponse.status, 200);
  assert.equal(readBody.isError, false);
  assert.equal(handler.mock.callCount(), beforeApi + 1, "tool API enters guildFacts.handler once");

  const savedAt = Schema.decodeUnknownSync(Schema.String)(JSON.parse(readBody.text)["asOf"]);
  const chatReply = await runPure(effectTools(stack.env.DB, guildFactsTool({ requester: MEMBER, now: savedAt })).run('{"topic":"roster"}'));
  assert.equal(readBody.text, chatReply, "tool API and chat tool produce identical wire JSON");
  assert.equal(handler.mock.callCount(), beforeApi + 2, "chat tool enters guildFacts.handler once");

  const lostDb = failQuery(stack.env.DB, query => query.includes("FROM members m LEFT JOIN"), new LeaseLost("lost during roster read"));
  assert.equal((await runPrepared(lostDb, prepareAgentTool(post("read", "call-lost", '{"topic":"roster"}'), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()))).status, 409);

  const faultDb = failQuery(stack.env.DB, query => query.includes("FROM members m LEFT JOIN"), new Error("secret-facts-db-marker"));
  const faultResponse = await runPrepared(faultDb, prepareAgentTool(post("read", "call-fault", '{"topic":"roster"}'), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  const faultBody = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }))(await faultResponse.json());
  assert.equal(faultResponse.status, 200);
  assert.equal(faultBody.isError, true);
  assert.equal(faultBody.text.includes("secret-facts-db-marker"), false);
});

test("retired topics reject requests and leave saved quotes intact", async t => {
  const { stack, facts } = open();
  t.after(() => stack.close());
  stack.database.prepare("INSERT INTO guild_quotes (message_id, channel_id, author_id, author_name, text, said_at, saved_by, saved_at) VALUES (?, ?, ?, 'Example', 'Stored line', ?, ?, ?)").run("700000000000009201", GENERAL, MEMBER, stack.now, MEMBER, stack.now);
  const saved = () => stack.database.prepare("SELECT * FROM guild_quotes").all();
  const before = saved();

  for (const topic of ["quotes", "channel", "loot"]) {
    assert.deepEqual(await facts(MEMBER, { topic }), { error: GUILD_FACTS_INVALID_MESSAGE });
  }

  assert.deepEqual(saved(), before);
});

test("a named lookup returns only matches, even for an officer", async t => {
  const { stack } = open();
  t.after(() => stack.close());
  const db = failQuery(stack.env.DB, query => /FROM (applications|trial_reviews)|GROUP BY crew/u.test(query), new Error("Unexpected summary read"));
  const found = Schema.decodeUnknownSync(looseStruct({ matches: Schema.Array(Schema.Unknown) }))(JSON.parse(await runPure(effectTools(db, guildFactsTool({ requester: OFFICER, now: stack.now })).run('{"topic":"members","query":"Garrick"}'))));
  assert.deepEqual(Object.keys(found).sort(), ["asOf", "matches", "topic"]);
});
