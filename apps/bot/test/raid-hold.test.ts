import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { resolveCommandRaids } from "../src/domain/raid-commands.ts";
import { whoami } from "../src/domain/member-commands.ts";
import { pickRaid } from "../src/agent-parity-shared.ts";
import { guildFactsTool } from "../src/agent-guild-facts.ts";
import { run, run as runTestEffect, runPrepared, runPure } from "./run-effect.ts";
import { autocompleteSchema, handleAutocomplete } from "../src/autocomplete.ts";
import { prepareCalendarFeed, calendarToken } from "../src/calendar.ts";
import { plannerTools } from "../src/planner-tools.ts";
import { handleRaidCommand } from "../src/raid-commands.ts";
import { handleWarcraftLogsCommand } from "../src/warcraftlogs-commands.ts";
import { handleLootRecordsCommand } from "../src/loot-records-commands.ts";
import { routeCommand } from "../src/command-routes.ts";
import type { CommandInput } from "../src/command-context.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";
import { unreadDiscord } from "./unread-discord.ts";

const decodeAutocomplete = Schema.decodeUnknownSync(autocompleteSchema);

type Options = (typeof autocompleteSchema.Encoded)["data"]["options"];

const NOW = "2026-10-07T12:00:00.000Z";

const OFFICER = "400000000000000002";

const RAIDER = "400000000000000011";

const SECRET = "synthetic-hold-signing-key-over-32-characters";

const OFFICERS_CHANNEL = "300000000000000009";

const MEMBER_CHANNEL = "300000000000000002";

const OFFICER_DM = "300000000000000077";

const SHOWN = { id: 1, title: "Karazhan", starts: "2026-10-14T01:00:00.000Z", ends: "2026-10-14T03:00:00.000Z" };

const HELD = { id: 2, title: "Hyjal Summit", starts: "2026-10-10T01:00:00.000Z", ends: "2026-10-10T03:00:00.000Z", until: "2026-10-08T17:00:00.000Z" };

function fixture() {
  const { database, d1 } = openMigratedDatabase();

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider', 'raider', '[]', ?)").run(RAIDER, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Tank', 'Alt', 'Warrior', 'Protection', 'tank', 1)").run(RAIDER);

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, held_until) VALUES (?, ?, ?, ?, ?, 20, 'planned', NULL)").run(SHOWN.id, SHOWN.starts, SHOWN.ends, SHOWN.title, SHOWN.title);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, held_until) VALUES (?, ?, ?, ?, ?, 20, 'planned', ?)").run(HELD.id, HELD.starts, HELD.ends, HELD.title, HELD.title, HELD.until);

  for (const raid of [SHOWN, HELD]) database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, 1, 'in', ?)").run(raid.id, RAIDER, NOW);

  return { database, d1 };
}

const ids = (raids: readonly { readonly id: number }[]) => raids.map(raid => raid.id);

test("raid selectors require the whole weekday or its abbreviation", async () => {
  const { database, d1 } = fixture();
  database.exec("UPDATE raids SET starts_at = '2026-10-08T01:00:00.000Z' WHERE id = 1");

  for (const selector of ["wed", "Wednesday", " next ", undefined]) assert.deepEqual(ids(await run(d1, resolveCommandRaids(selector, NOW))), [SHOWN.id]);

  for (const selector of ["wedding", "friday", "", "   "]) assert.deepEqual(await run(d1, resolveCommandRaids(selector, NOW)), []);
  database.exec("UPDATE raids SET starts_at = '2026-10-12T01:00:00.000Z' WHERE id = 1");
  assert.deepEqual(ids(await run(d1, resolveCommandRaids("sun", NOW))), [SHOWN.id]);
  assert.deepEqual(await run(d1, resolveCommandRaids("sunrise", NOW)), []);
});

test("a held raid is out of every default choice, and only an officer reads it by its id or its date", async () => {
  const { d1 } = fixture();

  assert.deepEqual(ids(await run(d1, resolveCommandRaids(undefined, NOW))), [SHOWN.id], "the next raid is the next one that members can see");
  assert.deepEqual(ids(await run(d1, resolveCommandRaids(undefined, NOW, "America/Chicago", OFFICER))), [SHOWN.id], "for an officer too: a default stays the same");
  assert.deepEqual(ids(await run(d1, resolveCommandRaids(String(HELD.id), NOW))), [], "no viewer, no held raid");
  assert.deepEqual(ids(await run(d1, resolveCommandRaids(String(HELD.id), NOW, "America/Chicago", RAIDER))), [], "a raider cannot read it by its id");
  assert.deepEqual(ids(await run(d1, resolveCommandRaids(String(HELD.id), NOW, "America/Chicago", OFFICER))), [HELD.id], "an officer can plan with it");
  assert.deepEqual(ids(await run(d1, resolveCommandRaids("2026-10-09", NOW, "America/Chicago", RAIDER))), []);
  assert.deepEqual(ids(await run(d1, resolveCommandRaids("2026-10-09", NOW, "America/Chicago", OFFICER))), [HELD.id]);
  assert.deepEqual(ids(await run(d1, resolveCommandRaids(String(SHOWN.id), NOW, "America/Chicago", RAIDER))), [SHOWN.id], "a raid that is not held is for everyone");

  assert.equal((await runTestEffect(d1, pickRaid(NOW, undefined, "next", OFFICER)))?.id, SHOWN.id, "the default raid of an officer is not changed by a held raid");
  assert.equal((await runTestEffect(d1, pickRaid(NOW, HELD.id, "next", OFFICER)))?.id, HELD.id);
  assert.equal(await runTestEffect(d1, pickRaid(NOW, HELD.id, "next", RAIDER)), null);
});

test("raid_schedule and raid_roster show a held raid only in a place that officers alone read: the audience of the channel decides, not the rank of the asker", async () => {
  const { database, d1 } = fixture();

  database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(OFFICER_DM, OFFICER, NOW);
  const env = { DB: d1, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL };

  const run = async (requesterId: string, channelId: string | undefined, name: string, args: string) => {
    const context = channelId === undefined ? { requesterId, now: NOW } as const : { requesterId, channelId, now: NOW } as const;
    const tool = (effectTools(env, plannerTools(env, { transport: unreadDiscord, ...context }))).find(item => item.definition.function.name === name) ?? assert.fail(`no tool ${name}`);

    const answer: unknown = JSON.parse(await runPure(tool.run(args)));

    return answer;
  };

  const schedule = Schema.Array(looseStruct({ id: Schema.Finite, held: Schema.optional(Schema.Boolean), posts_at: Schema.optional(Schema.String) }));
  const ask = async (who: string, channel: string | undefined) => Schema.decodeUnknownSync(schedule)(await run(who, channel, "raid_schedule", '{"limit":10}'));

  assert.deepEqual((await ask(RAIDER, OFFICERS_CHANNEL)).map(row => row.id), [SHOWN.id], "a member's schedule has no held raid, even in the officers channel");
  assert.deepEqual((await ask(OFFICER, MEMBER_CHANNEL)).map(row => row.id), [SHOWN.id], "an officer who asks in a channel that members read gets no held raid: members would read the answer");
  assert.deepEqual((await ask(OFFICER, undefined)).map(row => row.id), [SHOWN.id], "and with no channel, nothing is shown");

  for (const place of [OFFICERS_CHANNEL, OFFICER_DM]) {
    const officer = await ask(OFFICER, place);

    assert.deepEqual(officer.map(row => [row.id, row.held ?? false]), [[HELD.id, true], [SHOWN.id, false]], "an officer sees it, marked, in time order");
    assert.equal(officer[0]?.posts_at, `<t:${Date.parse(HELD.until) / 1_000}:F>`, "with its post time");
  }

  assert.deepEqual(Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ raid: Schema.Finite })))(await run(RAIDER, MEMBER_CHANNEL, "my_signups", '{"limit":10}')).map(row => row.raid), [SHOWN.id], "a signup of a held raid is out of the member's own list");
  assert.match(JSON.stringify(await run(RAIDER, OFFICERS_CHANNEL, "raid_roster", `{"raid":${HELD.id}}`)), /missing or you cannot read/u);
  assert.match(JSON.stringify(await run(OFFICER, MEMBER_CHANNEL, "raid_roster", `{"raid":${HELD.id}}`)), /missing or you cannot read/u, "the roster of a held raid is not read into a member channel");
  assert.doesNotMatch(JSON.stringify(await run(OFFICER, OFFICERS_CHANNEL, "raid_roster", `{"raid":${HELD.id}}`)), /missing or you cannot read/u);
});

test("withdraw both names the successful raid and the failed raid", async () => {
  const { database, d1 } = fixture();
  database.exec(`
    UPDATE raids SET starts_at = '2026-10-08T01:00:00.000Z', ends_at = '2026-10-08T03:00:00.000Z' WHERE id = 1;
    UPDATE raids SET starts_at = '2026-10-12T01:00:00.000Z', ends_at = '2026-10-12T03:00:00.000Z', held_until = NULL, is_optional = 1 WHERE id = 2;
    DELETE FROM signups WHERE raid_id = 2;
  `);
  const env = { DB: d1, FORM_SECRET: SECRET, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_RAID_CHANNEL_ID: "300000000000000003", DISCORD_BOT_TOKEN: "test", JOBS: { async send() {} } };
  const input: CommandInput = { id: "700000000000000003", actorId: RAIDER, token: "t", channelId: MEMBER_CHANNEL, name: "signup", path: ["signup", "withdraw"], values: new Map([["raid", "both"]]), users: {} };
  const reply = await runTestEffect(env, handleRaidCommand(input, { env, transport: unreadDiscord, now: NOW }));
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = 1").get()?.["state"], "out");
  const text = await reply?.text() ?? "";
  assert.match(text, /Marked away for Karazhan/u);
  assert.match(text, /Hyjal Summit.*no active signup/u);
});

test("the officer commands cancel and roster show tell a held raid to the officer alone: nothing is posted in #raid", async () => {
  const { database, d1 } = fixture();
  const sent: string[] = [];
  const env = { DB: d1, FORM_SECRET: SECRET, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_RAID_CHANNEL_ID: "300000000000000003", DISCORD_BOT_TOKEN: "test", JOBS: { async send(job: { readonly id: string }) { sent.push(job.id); } } };
  const transport: typeof fetch = async () => { throw new Error("no Discord call is expected"); };

  const command = async (name: string, path: readonly string[], values: Record<string, string>) => {
    const input: CommandInput = { id: "700000000000000001", actorId: OFFICER, token: "t", channelId: MEMBER_CHANNEL, name, path, values: new Map(Object.entries(values)), users: {} };
    const response = await runTestEffect(env, handleRaidCommand(input, { env, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: NOW }));

    return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String, flags: Schema.Finite }) }))(await response?.json()).data;
  };

  for (const raid of ["friday", "", "   "]) {
    const unknown = await command("raid", ["raid", "cancel"], { raid, reason: "test" });

    assert.equal(unknown.content, "Couldn't find that raid.");
    assert.equal(database.prepare("SELECT status FROM raids WHERE id = ?").get(SHOWN.id)?.["status"], "planned");
  }

  const roster = await command("roster", ["roster", "show"], { raid: String(HELD.id) });

  assert.equal(roster.content, "That raid is still held. Its roster stays private until its card posts.");
  assert.equal(roster.flags, 64, "the reply is private to the officer");

  const cancelled = await command("raid", ["raid", "cancel"], { raid: String(HELD.id), reason: "our tank is out" });

  assert.match(cancelled.content, /^Cancelled held raid .*Hyjal Summit.*\. Nothing was posted in #raid\.$/u);
  assert.equal(database.prepare("SELECT status FROM raids WHERE id = ?").get(HELD.id)?.["status"], "cancelled");
  assert.equal(Number(database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"]), 0, "no post job exists for #raid");
  assert.deepEqual(sent, []);

  const failedPost = await command("raid", ["raid", "cancel"], { raid: "next", reason: "test" });

  assert.equal(database.prepare("SELECT status FROM raids WHERE id = 1").get()?.["status"], "cancelled");
  assert.match(failedPost.content, /Raid cancelled.*notice/u);
  assert.doesNotMatch(failedPost.content, /Try again/u);
});

test("the signup reminder list, the personal calendar, /me whoami, the raid choices and guild_facts leave a held raid out", async () => {
  const { d1 } = fixture();

  const token = await calendarToken(RAIDER, SECRET);
  const env = { DB: d1, FORM_SECRET: SECRET, DISCORD_GUILD_ID: "200000000000000001", DISCORD_RAID_CHANNEL_ID: "300000000000000002" };
  const feed = await (await runPrepared(env, prepareCalendarFeed(new Request(`https://tiger.test/calendar/${token}.ics`), env, NOW))).text();

  assert.match(feed, /SUMMARY:Karazhan/u);
  assert.doesNotMatch(feed, /Hyjal/u);

  const who = await run(d1, whoami({ member_id: RAIDER }, { now: NOW }));

  assert.deepEqual(who?.nextSignups.map(raid => raid.raidId), [SHOWN.id]);

  const choices = async (member: string, name: string, options: Options) => Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ choices: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) }) }))(await (await run(d1, handleAutocomplete(decodeAutocomplete({ id: "500000000000000001", type: 4, application_id: "100000000000000001", member: { user: { id: member } }, data: { name, options } }), NOW))).json()).data.choices;

  const memberChoices = await choices(RAIDER, "signup", [{ type: 1, name: "add", options: [{ type: 3, name: "raid", value: "", focused: true }] }]);

  assert.deepEqual(memberChoices.map(choice => choice.value), [String(SHOWN.id)]);

  const officerChoices = await choices(OFFICER, "officer", [{ type: 2, name: "raid", options: [{ type: 1, name: "cancel", options: [{ type: 3, name: "raid", value: "", focused: true }] }] }]);

  assert.deepEqual(officerChoices.map(choice => choice.value), [String(HELD.id), String(SHOWN.id)]);
  assert.match(officerChoices[0]?.name ?? "", /Hyjal Summit \(held\)/u);

  const read = Schema.decodeUnknownSync(Schema.Struct({ upcoming: Schema.Array(Schema.Struct({ id: Schema.Finite })), totals: Schema.Struct({ raidsUpcoming: Schema.Finite }) }))(JSON.parse(await runPure(effectTools(d1, guildFactsTool({ requester: RAIDER, now: NOW })).run('{"topic":"raids"}'))));

  assert.deepEqual(read.upcoming.map(raid => raid.id), [SHOWN.id]);
  assert.equal(read.totals.raidsUpcoming, 1);
});

test("guild_facts leaves out a raid whose card never posted: not in the past list, the totals or the cancelled count", async () => {
  const { database, d1 } = fixture();

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, held_until) VALUES (3, '2026-10-01T01:00:00.000Z', '2026-10-01T03:00:00.000Z', 'Hyjal Summit', 'Old held', 20, 'planned', '2026-09-30T17:00:00.000Z')").run();
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, held_until) VALUES (4, '2026-10-20T01:00:00.000Z', '2026-10-20T03:00:00.000Z', 'Hyjal Summit', 'Cancelled held', 20, 'cancelled', '2026-10-15T17:00:00.000Z')").run();
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, held_until) VALUES (5, '2026-10-02T01:00:00.000Z', '2026-10-02T03:00:00.000Z', 'Hyjal Summit', 'Posted then cancelled', 20, 'cancelled', NULL)").run();
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, held_until) VALUES (6, '2026-09-25T01:00:00.000Z', '2026-09-25T03:00:00.000Z', 'Hyjal Summit', 'Past shown', 20, 'done', NULL)").run();

  const read = Schema.decodeUnknownSync(Schema.Struct({ past: Schema.Array(Schema.Struct({ id: Schema.Finite })), bosses: Schema.Array(Schema.Struct({ raid: Schema.Finite })), totals: Schema.Struct({ raidsHeld: Schema.Finite, raidsCancelled: Schema.Finite, latestRaid: Schema.NullOr(Schema.String) }) }))(JSON.parse(await runPure(effectTools(d1, guildFactsTool({ requester: RAIDER, now: NOW })).run('{"topic":"raids"}'))));

  assert.deepEqual(read.past.map(raid => raid.id), [5, 6], "the past list has the raids that members saw (newest first), and not the held raid that is over");
  assert.equal(read.totals.raidsHeld, 1, "one raid was held for members");
  assert.equal(read.totals.raidsCancelled, 1, "the cancelled raid whose card never posted is not counted");
  assert.equal(read.totals.latestRaid, "2026-09-25T01:00:00.000Z");
});

test("the schedule separates crews and optional raids, with current drafts and confirmations only for officers in private", async t => {
  const { database, d1 } = fixture();

  t.after(() => database.close());
  database.exec(`
    UPDATE raids SET title = CASE id WHEN 1 THEN 'Amber Tower' ELSE 'Onyx Tower' END;
    INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status)
      SELECT 3, starts_at, ends_at, instance, 'Onyx pickup', 10, 1, status FROM raids WHERE id = 1;
    INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status)
      SELECT 4, starts_at, ends_at, instance, 'Joint raid', 20, 0, status FROM raids WHERE id = 1;
  `);
  const save = database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?)");

  save.run("confirmed", 1, OFFICER, "confirmed", NOW, NOW, NOW);
  save.run("new", 1, OFFICER, "draft", HELD.until, NOW, null);
  save.run("expired", 2, OFFICER, "draft", NOW, NOW, null);
  save.run("optional", 3, OFFICER, "draft", HELD.until, NOW, null);

  const schedule = async (requesterId: string, channelId: string, args = "{}") => {
    const tool = (effectTools(d1, plannerTools({ DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL }, { transport: unreadDiscord, requesterId, channelId, now: NOW }))).find(item => item.definition.function.name === "raid_schedule");

    assert.ok(tool);

    return Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.Finite, kind: Schema.String, crew: Schema.NullOr(Schema.String), roster: Schema.optional(Schema.Struct({ draftExpiresAt: Schema.NullOr(Schema.String), confirmedAt: Schema.NullOr(Schema.String) })) })))(JSON.parse(await runPure(tool.run(args))));
  };

  const rows = await schedule(OFFICER, OFFICERS_CHANNEL);

  assert.deepEqual(rows.map(r => [r.id, r.kind, r.crew, r.roster?.draftExpiresAt, r.roster?.confirmedAt]), [
    [2, "official", "onyx", null, null],
    [1, "official", "amber", HELD.until, NOW],
    [3, "optional", null, HELD.until, null],
    [4, "official", null, null, null],
  ]);
  assert.deepEqual(await schedule(OFFICER, OFFICERS_CHANNEL, '{"limit":2,"offset":2}'), rows.slice(2));

  for (const visible of [await schedule(RAIDER, OFFICERS_CHANNEL), await schedule(OFFICER, MEMBER_CHANNEL)]) {
    assert.deepEqual(visible.map(r => r.id), [1, 3, 4]);
    assert.ok(visible.every(r => r.roster === undefined));
  }
});

test("officer writes refuse parallel crews at the latest start", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  const raidStart = "2026-10-06T01:00:00.000Z";
  const raidEnd = "2026-10-06T03:00:00.000Z";

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[\"raid_lead\"]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider', 'raider', '[]', ?)").run(RAIDER, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Tank', 'Alt', 'Warrior', 'Protection', 'tank', 1)").run(RAIDER);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, held_until) VALUES (41, ?, ?, 'Karazhan', 'Onyx Karazhan', 10, 'done', NULL), (42, ?, ?, 'Karazhan', 'Amber Karazhan', 10, 'done', NULL)")
    .run(raidStart, raidEnd, raidStart, raidEnd);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (41, ?, 1, 'in', ?)").run(RAIDER, raidStart);
  database.prepare("INSERT INTO raid_bench_marks (raid_id, member_id, from_minute, to_minute, recorded_by, recorded_at) VALUES (41, ?, 0, 60, ?, ?)")
    .run(RAIDER, OFFICER, NOW);

  let wclCalls = 0;

  const transport: typeof fetch = async () => {
    wclCalls += 1;
    throw new Error("no external call expected on ambiguous raid");
  };

  const limited = withDiscordGlobalLimit(transport, createDiscordGlobalLimit());

  const env = {
    DB: d1,
    FORM_SECRET: SECRET,
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_RAID_CHANNEL_ID: "300000000000000003",
    DISCORD_BOT_TOKEN: "test",
    WCL_CLIENT_ID: "id",
    WCL_CLIENT_SECRET: "secret",
    JOBS: { async send() {} },
  };

  const replyText = async (response: Response | null) =>
    Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response?.json()).data.content;

  const routedAttendance = await run(d1, routeCommand({ id: "700000000000000011", actorId: OFFICER, token: "t", channelId: OFFICERS_CHANNEL, name: "officer", path: ["officer", "raid", "attendance"], values: new Map([["member", RAIDER], ["status", "present"]]), users: {} }, NOW));
  const attendanceText = await replyText(await runTestEffect(env, handleRaidCommand(routedAttendance, { env, transport: limited, now: NOW })));

  const routedLogPreview = await run(d1, routeCommand({ id: "700000000000000012", actorId: OFFICER, token: "t", channelId: OFFICERS_CHANNEL, name: "officer", path: ["officer", "raid", "log"], values: new Map([["report", "https://forever.warcraftlogs.com/reports/AbCdEf1234567890"]]), users: {} }, NOW));
  const logPreviewText = await replyText(await runTestEffect(env, handleWarcraftLogsCommand(routedLogPreview, { env, transport: limited, now: NOW })));

  const routedLogConfirm = await run(d1, routeCommand({ id: "700000000000000013", actorId: OFFICER, token: "t", channelId: OFFICERS_CHANNEL, name: "officer", path: ["officer", "raid", "log"], values: new Map<string, string | number | boolean>([["report", "https://forever.warcraftlogs.com/reports/AbCdEf1234567890"], ["confirm", true]]), users: {} }, NOW));
  const logConfirmText = await replyText(await runTestEffect(env, handleWarcraftLogsCommand(routedLogConfirm, { env, transport: limited, now: NOW })));

  const routedBenchMark = await run(d1, routeCommand({ id: "700000000000000014", actorId: OFFICER, token: "t", channelId: OFFICERS_CHANNEL, name: "officer", path: ["officer", "raid", "bench"], values: new Map<string, string | number | boolean>([["member", RAIDER], ["to", 90]]), users: {} }, NOW));
  const benchMarkText = await replyText(await runTestEffect(env, handleLootRecordsCommand(routedBenchMark, { now: NOW })));

  const routedBenchRemove = await run(d1, routeCommand({ id: "700000000000000015", actorId: OFFICER, token: "t", channelId: OFFICERS_CHANNEL, name: "officer", path: ["officer", "raid", "bench"], values: new Map<string, string | number | boolean>([["member", RAIDER], ["remove", true]]), users: {} }, NOW));
  const benchRemoveText = await replyText(await runTestEffect(env, handleLootRecordsCommand(routedBenchRemove, { now: NOW })));

  for (const text of [attendanceText, logPreviewText, logConfirmText, benchMarkText, benchRemoveText]) {
    assert.match(text, /#41/u);
    assert.match(text, /Onyx Karazhan/u);
    assert.match(text, /#42/u);
    assert.match(text, /Amber Karazhan/u);
    assert.match(text, /Nothing changed\.$/u);
  }

  assert.equal(wclCalls, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM attendance").get()?.["n"], 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0);
  assert.equal(database.prepare("SELECT to_minute FROM raid_bench_marks WHERE raid_id = 41 AND member_id = ?").get(RAIDER)?.["to_minute"], 60);
});

test("held and cancelled raids cannot win implicit selection", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[\"raid_lead\"]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider', 'raider', '[]', ?)").run(RAIDER, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Tank', 'Alt', 'Warrior', 'Protection', 'tank', 1)").run(RAIDER);
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, held_until) VALUES
      (50, '2026-10-05T01:00:00.000Z', '2026-10-05T03:00:00.000Z', 'Karazhan', 'Eligible Raid', 10, 'done', NULL),
      (51, '2026-10-06T01:00:00.000Z', '2026-10-06T03:00:00.000Z', 'Karazhan', 'Held Newer', 10, 'planned', '2026-10-08T17:00:00.000Z'),
      (52, '2026-10-06T02:00:00.000Z', '2026-10-06T04:00:00.000Z', 'Karazhan', 'Cancelled Newer', 10, 'cancelled', NULL),
      (53, '2026-10-08T01:00:00.000Z', '2026-10-08T03:00:00.000Z', 'Karazhan', 'Future Raid', 10, 'planned', NULL)
  `).run();
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (50, ?, 1, 'in', ?)").run(RAIDER, NOW);

  const env = {
    DB: d1,
    FORM_SECRET: SECRET,
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_RAID_CHANNEL_ID: "300000000000000003",
    DISCORD_BOT_TOKEN: "test",
    JOBS: { async send() {} },
  };

  const replyText = async (response: Response | null) =>
    Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response?.json()).data.content;

  const memberLogRoute = await run(d1, routeCommand({ id: "700000000000000020", actorId: RAIDER, token: "t", channelId: MEMBER_CHANNEL, name: "raid", path: ["raid", "log"], values: new Map(), users: {} }, NOW));

  assert.equal(memberLogRoute.values.get("raid"), "50");

  const attendanceRoute = await run(d1, routeCommand({ id: "700000000000000021", actorId: OFFICER, token: "t", channelId: OFFICERS_CHANNEL, name: "officer", path: ["officer", "raid", "attendance"], values: new Map([["member", RAIDER], ["status", "present"]]), users: {} }, NOW));
  const saved = await replyText(await runTestEffect(env, handleRaidCommand(attendanceRoute, { env, transport: unreadDiscord, now: NOW })));

  assert.match(saved, /Attendance saved/u);
  assert.equal(database.prepare("SELECT raid_id FROM attendance WHERE member_id = ?").get(RAIDER)?.["raid_id"], 50);

  database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 50").run();
  const noneRoute = await run(d1, routeCommand({ id: "700000000000000022", actorId: OFFICER, token: "t", channelId: OFFICERS_CHANNEL, name: "officer", path: ["officer", "raid", "attendance"], values: new Map([["member", RAIDER], ["status", "present"]]), users: {} }, NOW));
  const noneText = await replyText(await runTestEffect(env, handleRaidCommand(noneRoute, { env, transport: unreadDiscord, now: NOW })));

  assert.match(noneText, /No matching raid has started/u);
});
