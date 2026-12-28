import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { setLivePulls } from "../src/live-pulls.ts";
import { run } from "./run-effect.ts";
import { CODE, FIGHTS, OTHER_CODE, QUOTA, guildReports, testFight, reportBody, searchHit, type FakeWcl, type Json } from "./warcraftlogs-fixture.ts";
import { FORUM, FakeEvents, LIVE_NOW, addEvent, liveWcl, maintain, minutes, pulse, stack, type Stack } from "./live-pull-fixture.ts";

const START = "2026-12-14T02:00:00Z";

const END = "2026-12-14T04:00:00Z";

const MEMBER = "e0a1b2c3d4e5f607";

const clock = (iso: string): number => Date.parse(iso);

const SECOND_FIGHTS = [testFight(2, 601, "Rage Winterchill", false, 600, 150, 40), testFight(3, 602, "Anetheron", true, 1_200, 200, 0)];

interface LiveReport {
  readonly code: string;
  readonly start: number;
  readonly end: number;
  readonly tag?: string | undefined;
  readonly fights?: Json[];
}

function serve(wcl: FakeWcl, reports: readonly LiveReport[]): void {
  wcl.on("GuildReports", () => guildReports(reports.map(report => searchHit(report.code, { start: report.start, end: report.end, tag: report.tag, clock: wcl.clock }))));
  wcl.on("ReportFights", variables => {
    const report = reports.find(item => item.code === variables["code"]);

    return { reportData: { report: report === undefined ? null : reportBody(report.code, { start: report.start, end: report.end, fights: report.fights ?? FIGHTS, clock: wcl.clock }) }, rateLimitData: QUOTA };
  });
}

const FIRST: LiveReport = { code: CODE, start: clock("2026-12-14T01:55:00Z"), end: clock("2026-12-14T03:55:00Z") };

const SECOND: LiveReport = { code: OTHER_CODE, start: clock("2026-12-14T01:58:00Z"), end: clock("2026-12-14T04:00:00Z"), fights: SECOND_FIGHTS };

const rowsOf = (s: Stack, query: string) => Schema.decodeUnknownSync(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)))(s.f.database.prepare(query).all());

const watches = (s: Stack) => rowsOf(s, "SELECT scope, group_id, report_code FROM live_watch ORDER BY scope, group_id").map(row => `${String(row["scope"])}:${String(row["group_id"])}=${String(row["report_code"])}`);

const count = (s: Stack, table: string): number => Schema.decodeUnknownSync(Schema.Finite)(s.f.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.["n"]);

function memberStack(options: { readonly reports?: readonly LiveReport[] } = {}) {
  const events = new FakeEvents();
  const wcl = liveWcl();
  const s = stack({ events, wcl });

  if (options.reports !== undefined) serve(wcl, options.reports);
  s.f.database.prepare("UPDATE raids SET status = 'cancelled'").run();
  addEvent(s.f, events, MEMBER, { startsAt: START, endsAt: END });

  return { s, events, wcl };
}

test("a member raid group is read from its start to its end, and not before or after", async () => {
  for (const [label, at, expected] of [
    ["15 minutes before", "2026-12-14T01:45:00Z", 0],
    ["one second before the start", "2026-12-14T01:59:59Z", 0],
    ["at the start", START, 1],
    ["in the run", LIVE_NOW, 1],
    ["at the end", END, 1],
    ["one second after the end", "2026-12-14T04:00:01Z", 0],
    ["30 minutes after the end", "2026-12-14T04:30:00Z", 0],
  ] as const) {
    const { s, events, wcl } = memberStack();

    await maintain(s, at);
    assert.equal(wcl.count("ReportFights"), expected, label);
    assert.equal(wcl.count("GuildReports"), expected, label);
    assert.equal(events.reads, expected, `${label}: the event object is read only inside the time`);
    assert.deepEqual(wcl.unexpected, [], label);
  }
});

test("a draft, a cancelled run, a dungeon and an official raid event are not member raid groups, and read nothing", async () => {
  for (const [label, input] of [
    ["draft", { status: "draft" }],
    ["cancelled", { status: "cancelled" }],
    ["dungeon", { kind: "dungeon", unofficial: false }],
    ["battleground", { kind: "battleground", unofficial: false }],
    ["official raid", { kind: "raid", unofficial: false }],
    ["general event", { kind: "general", unofficial: false }],
  ] as const) {
    const events = new FakeEvents();
    const s = stack({ events });

    s.f.database.prepare("UPDATE raids SET status = 'cancelled'").run();
    addEvent(s.f, events, MEMBER, { startsAt: START, endsAt: END, ...input });
    await maintain(s, LIVE_NOW);
    await pulse(s, minutes(LIVE_NOW, 1));

    assert.equal(s.wcl.count("ReportFights"), 0, label);
    assert.equal(s.wcl.count("GuildReports"), 0, label);
    assert.equal(count(s, "member_live_groups") + count(s, "live_watch"), 0, label);
  }
});

test("a raid with no guild log reads no report", async () => {
  const quiet = stack();

  serve(quiet.wcl, []);
  await maintain(quiet, LIVE_NOW);
  assert.equal(quiet.wcl.count("GuildReports"), 1, "the maintenance looks once");
  assert.equal(quiet.wcl.count("ReportFights"), 0);
  assert.deepEqual(watches(quiet), []);
});

test("with no live log an extra minute makes one small query and no call to Warcraft Logs", async () => {
  const s = stack();
  serve(s.wcl, [{ ...FIRST, end: clock("2026-12-14T02:20:00Z") }]);
  await maintain(s, LIVE_NOW);
  const calls = s.wcl.calls.length;
  assert.equal(s.wcl.count("ReportFights"), 0, "the report ended 24 minutes ago");

  for (let minute = 1; minute <= 4; minute++) await pulse(s, minutes(LIVE_NOW, minute));

  assert.equal(s.wcl.calls.length, calls, "no search and no read");
});

test("a report of the night before, a stale report and a stale link are not live", async () => {
  const stale = { ...FIRST, end: clock("2026-12-14T02:20:00Z") };
  const before = { ...FIRST, start: clock("2026-12-14T01:00:00Z"), end: clock("2026-12-14T01:50:00Z") };

  for (const [label, report] of [["stale", stale], ["before the raid", before]] as const) {
    const s = stack();

    serve(s.wcl, [report]);
    await maintain(s, LIVE_NOW);
    assert.equal(s.wcl.count("ReportFights"), 0, label);
    assert.deepEqual(watches(s), [], label);
  }

  const linked = stack();

  serve(linked.wcl, [stale]);
  linked.f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'officer', '2026-12-14T01:00:00Z')").run(CODE);
  await maintain(linked, LIVE_NOW);
  await pulse(linked, minutes(LIVE_NOW, 1));
  assert.equal(linked.wcl.count("ReportFights"), 0, "a stale link is not read");
  assert.deepEqual(rowsOf(linked, "SELECT raid_id, report_code, link_method FROM raid_wcl_reports"), [{ raid_id: 1, report_code: CODE, link_method: "manual" }], "the link of the officer stays");

  const missing = stack();

  serve(missing.wcl, []);
  missing.f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'officer', '2026-12-07T01:00:00Z')").run(CODE);
  await maintain(missing, LIVE_NOW);
  assert.equal(missing.wcl.count("ReportFights"), 0, "a link to a report that the search does not show is not read to find out");
});

test("a fresh link is read, and it is the only report of its raid", async () => {
  const s = stack();

  serve(s.wcl, [FIRST, SECOND]);
  s.f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'officer', '2026-12-14T01:00:00Z')").run(OTHER_CODE);
  await maintain(s, LIVE_NOW);

  assert.deepEqual(watches(s), [`raid:1=${OTHER_CODE}`], "the officer's link wins over a report that the search ranks nearer");
  assert.deepEqual(s.wcl.calls.filter(call => call.operation === "ReportFights").map(call => call.variables["code"]), [OTHER_CODE]);
});

test("a log that stops is read until 10 minutes after its last event, then not at all", async () => {
  const s = stack();
  const last = clock("2026-12-14T02:43:00Z");

  serve(s.wcl, [{ ...FIRST, end: last }]);
  await maintain(s, LIVE_NOW);
  assert.equal(s.wcl.count("ReportFights"), 1);

  const reads: number[] = [];

  for (let minute = 1; minute <= 14; minute++) {
    const before = s.wcl.count("ReportFights");

    await pulse(s, minutes(LIVE_NOW, minute));
    reads.push(s.wcl.count("ReportFights") - before);
  }

  assert.deepEqual(reads, [1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], "the last read is at 02:53, 10 minutes after the last event");
  const searches = s.wcl.count("GuildReports");

  await maintain(s, "2026-12-14T03:00:00Z");
  assert.equal(s.wcl.count("GuildReports"), searches + 1, "the maintenance looks again");
  assert.equal(s.wcl.count("ReportFights"), 10, "and finds a log with no new event");
});

test("a log that goes on keeps its minutes, and a break of less than 10 minutes does not end the night", async () => {
  const s = stack();

  for (const [index, end] of ["2026-12-14T02:44:00Z", "2026-12-14T02:46:00Z", "2026-12-14T02:46:00Z", "2026-12-14T03:00:00Z"].entries()) {
    serve(s.wcl, [{ ...FIRST, end: clock(end) }]);
    await (index === 0 ? maintain(s, minutes(LIVE_NOW, index)) : pulse(s, minutes(LIVE_NOW, index)));
  }

  assert.equal(s.wcl.count("ReportFights"), 4, "every minute read the report");
  assert.equal(s.wcl.count("GuildReports"), 1);
});

test("the extra minutes stop with the setting, and read nothing when the group is cancelled, ended or moved", async () => {
  const s = stack();

  await maintain(s, LIVE_NOW);
  const reads = s.wcl.count("ReportFights");

  await run(s.f.db, setLivePulls(false, "officer", LIVE_NOW));
  await pulse(s, minutes(LIVE_NOW, 1));
  assert.equal(s.wcl.count("ReportFights"), reads, "off");

  await run(s.f.db, setLivePulls(true, "officer", LIVE_NOW));
  s.f.database.prepare("UPDATE raids SET status = 'cancelled'").run();
  await pulse(s, minutes(LIVE_NOW, 2));
  assert.equal(s.wcl.count("ReportFights"), reads, "cancelled");

  s.f.database.prepare("UPDATE raids SET status = 'planned', ends_at = '2026-12-14T02:30:00Z'").run();
  await pulse(s, minutes(LIVE_NOW, 3));
  assert.equal(s.wcl.count("ReportFights"), reads, "the raid ended before this minute");

  s.f.database.prepare("UPDATE raids SET ends_at = '2026-12-14T04:00:00Z'").run();
  await pulse(s, minutes(LIVE_NOW, 4));
  assert.equal(s.wcl.count("ReportFights"), reads + 1, "back in its time, the log is read again");
});

test("an official raid and an optional raid are watched, and a member raid group is watched in its own tables", async () => {
  const official = stack();

  await official.night();
  assert.deepEqual(watches(official), [`raid:1=${CODE}`]);
  assert.ok(count(official, "live_pulls") > 0 && count(official, "member_live_pulls") === 0);

  const optional = stack();

  optional.f.database.prepare("UPDATE raids SET is_optional = 1").run();
  await optional.night();
  assert.deepEqual(watches(optional), [`raid:1=${CODE}`]);

  const { s } = memberStack();
  const before = ["raids", "signups", "attendance", "loot", "raid_wcl_reports"].map(table => count(s, table));

  await s.night();
  assert.deepEqual(watches(s), [`member:${MEMBER}=${CODE}`]);
  assert.equal(count(s, "live_pulls") + count(s, "live_pull_nights"), 0, "no row of an official raid");
  assert.ok(count(s, "member_live_pulls") > 0);
  assert.deepEqual(rowsOf(s, "SELECT state FROM member_live_pulls WHERE state = 'posted' GROUP BY state").length, 1, "the pulls are posted");
  assert.deepEqual(rowsOf(s, "SELECT event_id, active FROM member_live_groups"), [{ event_id: MEMBER, active: 1 }]);
  assert.deepEqual(["raids", "signups", "attendance", "loot", "raid_wcl_reports"].map(table => count(s, table)), before, "no raid record, signup, attendance, loot or link is made");
  assert.equal(count(s, "raids WHERE event_id IS NOT NULL"), 0);
  assert.equal(s.discord.threads.length, 1);
  assert.equal(s.discord.threads[0]?.name, "Friday Karazhan run · 2026-12-13 · #m-e0a1b2c3d4e5f607", "a member group has its own forum post, with no team");
  assert.equal(s.discord.threads[0]?.parent_id, FORUM, "in the live pull forum");
  assert.deepEqual(s.discord.starters.get(s.discord.threads[0]?.id ?? "")?.applied_tags, [], "a member group never gets a crew tag");
  assert.ok(s.discord.posts.length > 0 && s.discord.posts.every(post => post.channel === s.discord.threads[0]?.id));

  for (const post of s.discord.posts) assert.deepEqual(post.payload.allowed_mentions, { parse: [] }, "no mention");
});

test("a member group gets the tag of its title only when it is an instance tag, and never a crew tag", async () => {
  for (const [title, tag, expected] of [["Onyx", "Onyx", 0], ["Karazhan", "Karazhan", 1], ["Friday Karazhan run", "Karazhan", 0]] as const) {
    const { s, events } = memberStack();
    events.events.set(MEMBER, { kind: "raid", unofficial: true, status: "published", title });
    s.f.database.prepare("INSERT OR REPLACE INTO member_live_groups (event_id, title, seen_at, active) VALUES (?, ?, '2026-12-14T01:00:00Z', 1)").run(MEMBER, title);
    s.discord.tags = [{ id: "600000000000000001", name: tag }];
    await s.night();

    assert.equal(s.discord.starters.get(s.discord.threads[0]?.id ?? "")?.applied_tags.length, expected, title);
  }
});

test("a member night gets one summary after its end, once, and no raid row", async () => {
  const { s } = memberStack();

  await s.night();
  const posts = s.discord.posts.length;
  await s.tick("2026-12-14T03:00:00.000Z");
  assert.equal(rowsOf(s, "SELECT summary_state FROM member_live_nights")[0]?.["summary_state"], null, "the run has not ended");

  await s.tick("2026-12-14T04:20:00.000Z");
  assert.equal(rowsOf(s, "SELECT summary_state FROM member_live_nights")[0]?.["summary_state"], "posted");
  assert.equal(s.discord.posts.length, posts + 1);
  assert.match(String(s.discord.posts.at(-1)?.payload.content), /^\*\*Night summary · Friday Karazhan run · 2026-12-13\*\*\n/u);

  await s.tick("2026-12-14T04:25:00.000Z");
  await s.tick("2026-12-14T04:50:00.000Z");
  assert.equal(s.discord.posts.length, posts + 1, "once");
  assert.equal(count(s, "live_pull_nights"), 0);
});

test("a night that stopped logging is not stuck: its summary comes after the last tick, in the maintenance alone", async () => {
  const s = stack();
  const going = { ...testFight(7, 603, "Archimonde", false, 600, 60, 80), inProgress: true };

  serve(s.wcl, [{ ...FIRST, fights: [...FIGHTS, going] }]);
  await s.night();
  await s.minute("2026-12-14T03:59:00.000Z");
  assert.equal(rowsOf(s, "SELECT fight_live FROM live_pull_nights")[0]?.["fight_live"], 1);

  await s.tick("2026-12-14T04:00:00.000Z");
  assert.equal(rowsOf(s, "SELECT summary_state FROM live_pull_nights")[0]?.["summary_state"], null, "a fight is going in a live log");

  await s.minute("2026-12-14T04:20:00.000Z");
  assert.equal(rowsOf(s, "SELECT summary_state FROM live_pull_nights")[0]?.["summary_state"], null, "the extra minutes never queue a summary");
  await s.tick("2026-12-14T04:20:00.000Z");
  assert.equal(rowsOf(s, "SELECT summary_state FROM live_pull_nights")[0]?.["summary_state"], "posted");
});

test("the queue of a night that left its time still moves: the maintenance sends the next pull and closes the stuck one", async () => {
  const s = stack();

  await s.tick(LIVE_NOW);
  await s.tick("2026-12-14T05:00:00.000Z");
  await s.tick("2026-12-14T05:10:00.000Z");
  assert.equal(rowsOf(s, "SELECT COUNT(*) AS n FROM live_pulls WHERE state IN ('queued', 'running')")[0]?.["n"], 0);
});

test("a member group that stops being one, or is cancelled, is read no more", async () => {
  const { s, events } = memberStack();

  await s.tick(LIVE_NOW);
  const reads = s.wcl.count("ReportFights");

  assert.equal(reads, 1);
  await pulse(s, minutes(LIVE_NOW, 1));
  assert.equal(s.wcl.count("ReportFights"), reads + 1);
  assert.equal(events.reads, 1, "the extra minutes never read the event object");

  s.f.database.prepare("UPDATE event_index SET status = 'cancelled'").run();
  await pulse(s, minutes(LIVE_NOW, 2));
  assert.equal(s.wcl.count("ReportFights"), reads + 1, "cancelled");

  s.f.database.prepare("UPDATE event_index SET status = 'published'").run();
  const known = events.events.get(MEMBER);

  assert.ok(known);
  events.events.set(MEMBER, { ...known, unofficial: false });
  await maintain(s, minutes(LIVE_NOW, 5));
  await pulse(s, minutes(LIVE_NOW, 6));
  assert.equal(s.wcl.count("ReportFights"), reads + 1, "an officer made it official: the next maintenance stops it");
  assert.deepEqual(rowsOf(s, "SELECT event_id, active FROM member_live_groups"), [{ event_id: MEMBER, active: 0 }], "the row and its pulls stay");
  assert.ok(count(s, "member_live_pulls") > 0);
});

test("an event object that cannot be read gives no member group and breaks nothing", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  const { s, events } = memberStack();

  events.namespace.getByName = () => ({ read: async () => { throw new Error("object down"); } });
  await maintain(s, LIVE_NOW);
  assert.equal(s.wcl.count("ReportFights"), 0);
  assert.equal(count(s, "member_live_groups"), 0);
  assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes("member_check_failed")));
});

test("a member group and an official raid that start together: nothing is guessed before the raid has its link, and then the member group takes the report that is left", async () => {
  const { s, wcl } = memberStack({ reports: [FIRST, SECOND] });

  s.f.database.prepare("UPDATE raids SET status = 'planned'").run();
  await s.tick(LIVE_NOW);
  assert.deepEqual(watches(s), [], "two groups at the same start and no link: nobody guesses");
  assert.equal(wcl.count("ReportFights"), 0);

  s.f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'officer', '2026-12-14T01:00:00Z')").run(CODE);
  await s.tick(minutes(LIVE_NOW, 1));
  assert.deepEqual(watches(s), [`member:${MEMBER}=${OTHER_CODE}`, `raid:1=${CODE}`], "the link decides for the raid, and the one report that is left goes to the one group that is open");
  assert.equal(count(s, "live_pulls WHERE report_code = '" + OTHER_CODE + "'") + count(s, "member_live_pulls WHERE report_code = '" + CODE + "'"), 0, "each report has pulls of its own group only");
});

test("two member groups that start together get no report by guess, and a dungeon at the same time does not count", async () => {
  const { s, events } = memberStack({ reports: [FIRST] });

  addEvent(s.f, events, "ffffeeeedddd0001", { startsAt: START, endsAt: END, title: "Second run" });
  await s.tick(LIVE_NOW);
  assert.deepEqual(watches(s), []);

  const alone = memberStack({ reports: [FIRST] });

  addEvent(alone.s.f, alone.events, "ffffeeeedddd0002", { startsAt: START, endsAt: END, kind: "dungeon", unofficial: false, title: "Dungeon" });
  await alone.s.tick(LIVE_NOW);
  assert.deepEqual(watches(alone.s), [`member:${MEMBER}=${CODE}`]);
});

test("a raid and a member group at different starts each get their own report, in their own threads", async () => {
  const events = new FakeEvents();
  const s = stack({ events });
  const second = { ...SECOND, start: clock("2026-12-14T02:31:00Z"), end: clock("2026-12-14T04:30:00Z"), fights: [testFight(2, 601, "Rage Winterchill", false, 60, 120, 40), testFight(3, 602, "Anetheron", true, 300, 200, 0)] };

  serve(s.wcl, [FIRST, second]);
  addEvent(s.f, events, MEMBER, { startsAt: "2026-12-14T02:30:00Z", endsAt: "2026-12-14T04:30:00Z" });
  await s.night();

  assert.deepEqual(watches(s), [`member:${MEMBER}=${OTHER_CODE}`, `raid:1=${CODE}`]);
  assert.ok(count(s, "live_pulls") > 0 && count(s, "member_live_pulls") > 0);
  assert.equal(s.discord.threads.length, 2);
  assert.equal(s.discord.posts.length, count(s, "live_pulls WHERE state = 'posted'") + count(s, "member_live_pulls WHERE state = 'posted'"), "one post for each posted pull");
});

function crewNight(tags: readonly [string | undefined, string | undefined], options: { readonly reversed?: boolean; readonly secondRaid?: boolean; readonly onlyFirstReport?: boolean } = {}) {
  const s = stack();

  s.f.database.prepare("UPDATE raids SET title = 'Onyx Hyjal' WHERE id = 1").run();

  if (options.secondRaid !== false) s.f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (2, ?, ?, 'Hyjal Summit', 20, 'planned', 'Amber Hyjal')").run(START, END);
  const reports = options.onlyFirstReport === true ? [{ ...FIRST, tag: tags[0] }] : [{ ...FIRST, tag: tags[0] }, { ...SECOND, tag: tags[1] }];

  serve(s.wcl, options.reversed === true ? reports.reverse() : reports);

  return s;
}

test("a report that the guild tagged with a crew goes to the raid of that crew, even when two crews start together, in any order", async () => {
  for (const reversed of [false, true]) {
    const s = crewNight(["amber", " ONYX "], { reversed });

    await maintain(s, LIVE_NOW);
    assert.deepEqual(watches(s), [`raid:1=${OTHER_CODE}`, `raid:2=${CODE}`], `reversed ${reversed}`);
    assert.equal(s.wcl.count("GuildReports"), 1, "the tag comes with the search: no extra call");
    assert.equal(s.wcl.count("ReportFights"), 2);
  }
});

test("a tag that is missing, unknown or not exactly a crew name does not decide, and simultaneous raids then take no report by guess", async () => {
  for (const tags of [[undefined, undefined], ["Casuals", "Onyx Amber"], ["Onyxia", "Amber Hyjal"], ["", " "]] as const) {
    for (const reversed of [false, true]) {
      const s = crewNight(tags, { reversed });

      await maintain(s, LIVE_NOW);
      assert.deepEqual(watches(s), [], `${tags.join("|")} reversed ${reversed}`);
      assert.equal(s.wcl.count("ReportFights"), 0);
    }
  }

  const half = crewNight(["Onyx", undefined]);

  await maintain(half, LIVE_NOW);
  assert.deepEqual(watches(half), [`raid:1=${CODE}`], "the tagged report is placed, and the untagged one is left");
});

test("two reports with the same crew tag, or two raids of one crew, are not guessed", async () => {
  const twice = crewNight(["Onyx", "ONYX"]);

  await maintain(twice, LIVE_NOW);
  assert.deepEqual(watches(twice), [], "one raid with two live reports waits for the officers");

  const same = crewNight(["Onyx", undefined]);

  same.f.database.prepare("UPDATE raids SET title = 'Onyx Hyjal late' WHERE id = 2").run();
  await maintain(same, LIVE_NOW);
  assert.deepEqual(watches(same), [], "two Onyx raids in their time: the tag cannot choose");
});

test("a tag of a crew that has no raid in its time is never given to another crew or to a group with no crew", async () => {
  const conflict = crewNight(["Onyx", undefined], { secondRaid: false, onlyFirstReport: true });

  conflict.f.database.prepare("UPDATE raids SET title = 'Amber Hyjal' WHERE id = 1").run();
  await maintain(conflict, LIVE_NOW);
  assert.deepEqual(watches(conflict), [], "an Onyx report and an Amber raid conflict");

  const after = crewNight(["Onyx", undefined], { reversed: true });

  after.f.database.prepare("UPDATE raids SET ends_at = '2026-12-14T03:00:00Z' WHERE id = 1").run();
  serve(after.wcl, [{ ...FIRST, tag: "Onyx", end: clock("2026-12-14T03:29:00Z") }, { ...SECOND, end: clock("2026-12-14T03:29:00Z") }]);
  await maintain(after, "2026-12-14T03:30:00Z");
  assert.deepEqual(watches(after), [], "the remaining team gets neither the tagged nor the untagged report of the team that left");

  const none = crewNight(["Amber", undefined], { secondRaid: false, onlyFirstReport: true });

  none.f.database.prepare("UPDATE raids SET title = 'Hyjal' WHERE id = 1").run();
  await maintain(none, LIVE_NOW);
  assert.deepEqual(watches(none), [], "a raid with no crew in its title or its sign-ups takes no tagged report");

  const events = new FakeEvents();
  const member = crewNight(["Onyx", "Amber"]);

  member.f.database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 2").run();
  addEvent(member.f, events, MEMBER, { startsAt: START, endsAt: END });
  await maintain(member, LIVE_NOW, { ...member.env, EVENT_OBJECT: events.namespace });
  assert.deepEqual(watches(member), [`raid:1=${CODE}`], "the Amber report is not given to a member group");
});

test("the crew of a raid can come from its sign-ups, and a link of an officer is kept over a tag", async () => {
  const signed = crewNight(["Amber", undefined], { secondRaid: false, onlyFirstReport: true });

  signed.f.database.prepare("UPDATE raids SET title = 'Hyjal' WHERE id = 1").run();
  signed.f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, crew) VALUES ('400000000000000009', 'Ambera', 'raider', '[]', '2026-09-01T00:00:00Z', 'amber')").run();
  signed.f.database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, '400000000000000009', 'in', '2026-12-10T00:00:00Z')").run();
  await maintain(signed, LIVE_NOW);
  assert.deepEqual(watches(signed), [`raid:1=${CODE}`]);

  const kept = crewNight(["Amber", "Onyx"]);

  kept.f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (2, ?, 'manual', 'officer', '2026-12-14T01:00:00Z')").run(OTHER_CODE);
  await maintain(kept, LIVE_NOW);
  assert.deepEqual(watches(kept), [`raid:2=${OTHER_CODE}`], "the Amber raid keeps the report that an officer linked, and the Onyx raid is not given the Amber report");
  assert.deepEqual(rowsOf(kept, "SELECT raid_id, report_code, link_method FROM raid_wcl_reports"), [{ raid_id: 2, report_code: OTHER_CODE, link_method: "manual" }]);
});

test("ticks that repeat or overlap post each pull once, in a raid and in a member group", async () => {
  for (const kind of ["raid", "member"] as const) {
    const s = kind === "raid" ? stack() : memberStack().s;

    for (let round = 0; round < 3; round++) {
      await s.tick(LIVE_NOW);
      await s.tick(LIVE_NOW);
      await s.minute(minutes(LIVE_NOW, 1));
      await s.minute(minutes(LIVE_NOW, 1));
    }

    const table = kind === "raid" ? "live_pulls" : "member_live_pulls";
    const posted = count(s, `${table} WHERE state = 'posted'`);

    assert.ok(posted > 0, kind);
    assert.equal(s.discord.posts.length, posted, `${kind}: one post for each posted pull`);
    assert.equal(s.pi.requests.length, posted, `${kind}: one model run for each posted pull`);
    assert.equal(count(s, "live_watch"), 1);
  }
});

test("a report that has pulls of one group is never taken over by another group", async () => {
  const events = new FakeEvents();
  const s = stack({ events });

  addEvent(s.f, events, MEMBER, { startsAt: "2026-12-14T02:30:00Z", endsAt: "2026-12-14T04:30:00Z" });
  await s.tick("2026-12-14T02:31:00Z");
  const reads = s.wcl.count("ReportFights");

  s.f.database.prepare("DELETE FROM live_watch").run();
  s.f.database.prepare("DELETE FROM live_pulls").run();
  s.f.database.prepare("INSERT INTO member_live_pulls (report_code, fight, event_id, boss, pull_number, state, created_at, updated_at) VALUES (?, 2, ?, 'Rage Winterchill', 1, 'posted', '2026-12-14T02:31:00Z', '2026-12-14T02:31:00Z')").run(CODE, MEMBER);
  await maintain(s, minutes(LIVE_NOW, 0));

  assert.deepEqual(watches(s).filter(line => line.endsWith(CODE)), [], "the report stays with the group that has pulls of it");
  assert.equal(count(s, "live_pulls"), 0);

  s.f.database.prepare("INSERT INTO live_watch (scope, group_id, report_code, evidence_at) VALUES ('raid', '1', ?, '2026-12-14T02:43:00.000Z')").run(CODE);
  await pulse(s, minutes(LIVE_NOW, 1));
  assert.deepEqual(watches(s), [], "a minute does not read it for the other group either");
  assert.equal(s.wcl.count("ReportFights"), reads, "no read for the maintenance and none for the minute");
});

const THIRD = "QwErTyUi24681357";

const THIRD_REPORT: LiveReport = { code: THIRD, start: clock("2026-12-14T01:57:00Z"), end: clock("2026-12-14T04:00:00Z"), fights: SECOND_FIGHTS };

function teamsAndMember(reports: readonly LiveReport[], options: { readonly amberLink?: string; readonly onyxLink?: string } = {}) {
  const events = new FakeEvents();
  const s = stack({ events });

  s.f.database.prepare("UPDATE raids SET title = 'Onyx Hyjal' WHERE id = 1").run();
  s.f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (2, ?, ?, 'Hyjal Summit', 20, 'planned', 'Amber Hyjal')").run(START, END);
  addEvent(s.f, events, MEMBER, { startsAt: START, endsAt: END });
  serve(s.wcl, reports);

  for (const [raid, code] of [[1, options.onyxLink], [2, options.amberLink]] as const) {
    if (code !== undefined) s.f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (?, ?, 'manual', 'officer', '2026-12-14T01:00:00Z')").run(raid, code);
  }

  return { s, events };
}

test("an untagged report goes to the one member group that is left when the team raids have their tagged or linked reports", async () => {
  const { s } = teamsAndMember([{ ...FIRST, tag: "Onyx" }, SECOND, THIRD_REPORT], { amberLink: OTHER_CODE });

  await maintain(s, LIVE_NOW);
  assert.deepEqual(watches(s), [`member:${MEMBER}=${THIRD}`, `raid:1=${CODE}`, `raid:2=${OTHER_CODE}`], "the Onyx tag and the Amber link decide for their raids; the untagged report is the member group's");

  const linked = teamsAndMember([FIRST, SECOND, THIRD_REPORT], { onyxLink: CODE, amberLink: OTHER_CODE });

  await maintain(linked.s, LIVE_NOW);
  assert.deepEqual(watches(linked.s), [`member:${MEMBER}=${THIRD}`, `raid:1=${CODE}`, `raid:2=${OTHER_CODE}`], "two links, and the same result");
  assert.equal(count(linked.s, "raids WHERE event_id IS NOT NULL") + count(linked.s, "attendance") + count(linked.s, "loot"), 0, "no member attendance or loot");
});

test("a team raid that has no report yet keeps its place: the member group is given nothing by guess", async () => {
  const { s } = teamsAndMember([{ ...FIRST, tag: "Onyx" }, THIRD_REPORT]);

  await maintain(s, LIVE_NOW);
  assert.deepEqual(watches(s), [`raid:1=${CODE}`], "the Amber raid is still open at the start, so the untagged report waits");

  const second = teamsAndMember([THIRD_REPORT], { onyxLink: CODE });

  await maintain(second.s, LIVE_NOW);
  assert.deepEqual(watches(second.s), [], "one raid is linked, one is open, and a member group starts with them");
});

test("two member groups that start with decided team raids tie, and a group of the same start that ended is still a rival", async () => {
  const both = teamsAndMember([{ ...FIRST, tag: "Onyx" }, SECOND, THIRD_REPORT], { amberLink: OTHER_CODE });

  addEvent(both.s.f, both.events, "ffffeeeedddd0003", { startsAt: START, endsAt: END, title: "Second run" });
  await maintain(both.s, LIVE_NOW);
  assert.deepEqual(watches(both.s), [`raid:1=${CODE}`, `raid:2=${OTHER_CODE}`], "two member groups tie for the report");

  const ended = teamsAndMember([{ ...FIRST, tag: "Onyx" }, THIRD_REPORT], { amberLink: OTHER_CODE });

  ended.s.f.database.prepare("UPDATE raids SET ends_at = '2026-12-14T02:30:00Z' WHERE id = 2").run();
  await maintain(ended.s, LIVE_NOW);
  assert.deepEqual(watches(ended.s), [`raid:1=${CODE}`], "the Amber raid ended: its report may be this one, so the member group waits for an officer");
});

test("a crew tag is for team raids only: a member group is never given a tagged report, and no crew is read from its title", async () => {
  const { s, events } = memberStack({ reports: [{ ...FIRST, tag: "Onyx" }] });

  events.events.set(MEMBER, { kind: "raid", unofficial: true, status: "published", title: "Onyx Hyjal run" });
  await maintain(s, LIVE_NOW);
  assert.deepEqual(watches(s), []);
  assert.equal(s.wcl.count("ReportFights"), 0);

  const untagged = memberStack({ reports: [FIRST] });

  untagged.events.events.set(MEMBER, { kind: "raid", unofficial: true, status: "published", title: "Onyx Hyjal run" });
  await maintain(untagged.s, LIVE_NOW);
  assert.deepEqual(watches(untagged.s), [`member:${MEMBER}=${CODE}`], "an untagged report goes to the one member group, whatever its title says");
});

test("a held raid is not read, and it is no rival of the group that starts with it", async () => {
  const held = stack();

  serve(held.wcl, [FIRST]);
  held.f.database.prepare("UPDATE raids SET held_until = '2026-12-14T01:00:00Z'").run();
  await held.night();
  await pulse(held, minutes(LIVE_NOW, 1));
  assert.equal(held.wcl.calls.length, 0, "no search and no read: nobody has seen this raid");
  assert.equal(count(held, "live_pulls") + count(held, "live_watch"), 0);

  const events = new FakeEvents();
  const s = stack({ events });

  serve(s.wcl, [FIRST]);
  s.f.database.prepare("UPDATE raids SET held_until = '2026-12-14T01:00:00Z'").run();
  addEvent(s.f, events, MEMBER, { startsAt: START, endsAt: END });
  await maintain(s, LIVE_NOW);
  assert.deepEqual(watches(s), [`member:${MEMBER}=${CODE}`]);

  s.f.database.prepare("UPDATE raids SET held_until = NULL").run();
  await maintain(s, minutes(LIVE_NOW, 5));
  assert.deepEqual(watches(s), [], "the raid has its first card now, so it is a rival again, and the report is no one's by guess");
});

const stale = (s: Stack, scope: string, group: string, code: string, evidence: string) => s.f.database.prepare("INSERT INTO live_watch (scope, group_id, report_code, evidence_at) VALUES (?, ?, ?, ?)").run(scope, group, code, evidence);

test("a watch with no fresh log, and a watch of a group that left its time, are deleted, and they never block another group", async () => {
  const s = stack();

  serve(s.wcl, [FIRST]);
  stale(s, "member", MEMBER, CODE, "2026-12-14T01:30:00.000Z");
  stale(s, "raid", "9", OTHER_CODE, "2026-12-14T02:43:00.000Z");
  await maintain(s, LIVE_NOW);
  assert.deepEqual(watches(s), [`raid:1=${CODE}`], "the old watch held the report for ever before; now the raid takes it");

  s.f.database.prepare("UPDATE raids SET status = 'cancelled'").run();
  await maintain(s, minutes(LIVE_NOW, 5));
  assert.deepEqual(watches(s), [], "the raid was cancelled, so its watch goes with it");

  const quiet = stack();

  quiet.wcl.on("GuildReports", () => { throw new Error("no search was planned"); });
  stale(quiet, "raid", "1", CODE, "2026-12-14T01:30:00.000Z");
  await maintain(quiet, "2026-12-14T05:00:00.000Z");
  assert.deepEqual(watches(quiet), [], "out of time, with no search at all");
});

test("a watch follows the link, the tag and the number of live reports after a complete search, and stays after a failed one", async () => {
  const s = stack();

  serve(s.wcl, [FIRST]);
  await maintain(s, LIVE_NOW);
  assert.deepEqual(watches(s), [`raid:1=${CODE}`]);

  serve(s.wcl, [FIRST, SECOND]);
  s.f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'officer', '2026-12-14T02:45:00Z')").run(OTHER_CODE);
  await maintain(s, minutes(LIVE_NOW, 5));
  assert.deepEqual(watches(s), [`raid:1=${OTHER_CODE}`], "an officer linked another report: the raid follows it");

  s.f.database.prepare("DELETE FROM raid_wcl_reports").run();
  await maintain(s, minutes(LIVE_NOW, 6));
  assert.deepEqual(watches(s), [], "the link is gone and two untagged reports are open: the raid waits for the officers, and the old watch is not kept");

  serve(s.wcl, [FIRST]);
  await maintain(s, minutes(LIVE_NOW, 7));
  assert.deepEqual(watches(s), [`raid:1=${CODE}`]);

  s.wcl.on("GuildReports", () => new Response("down", { status: 500 }));
  await maintain(s, minutes(LIVE_NOW, 8));
  assert.deepEqual(watches(s), [`raid:1=${CODE}`], "a failed search proves nothing");

  const crews = crewNight(["Onyx", undefined], { onlyFirstReport: true });

  await maintain(crews, LIVE_NOW);
  assert.deepEqual(watches(crews), [`raid:1=${CODE}`]);
  serve(crews.wcl, [{ ...FIRST, tag: "Amber" }]);
  await maintain(crews, minutes(LIVE_NOW, 5));
  assert.deepEqual(watches(crews), [], "the guild changed the tag: the report has pulls of the Onyx raid, so the Amber raid is not given it, and the Onyx raid no longer watches it");
  assert.equal(count(crews, "live_pulls WHERE raid_id = 2"), 0);
});

test("the watcher checks later pages before it assigns a report", async () => {
  for (const mode of ["second page", "two matches", "truncated"]) {
    const s = stack();
    const hit = (code: string) => searchHit(code, { start: FIRST.start, end: FIRST.end, clock: s.wcl.clock });

    s.wcl.on("GuildReports", variables => {
      if (variables["page"] === 1) return guildReports(mode === "second page" ? [] : [hit(OTHER_CODE)], true);

      return guildReports(mode === "truncated" ? [] : [hit(CODE)], mode === "truncated");
    });
    await maintain(s, LIVE_NOW);
    assert.deepEqual(watches(s), mode === "second page" ? [`raid:1=${CODE}`] : [], mode);
    assert.equal(s.wcl.count("GuildReports"), mode === "truncated" ? 3 : 2);
  }
});

test("a partial Warcraft Logs reply cannot assign a report even on the last page", async () => {
  const s = stack();
  const data = guildReports([searchHit(CODE, { start: FIRST.start, end: Date.parse(LIVE_NOW) })]);

  s.wcl.on("GuildReports", () => Response.json({ data, errors: [{ message: "A tag could not be read." }] }));
  await maintain(s, LIVE_NOW);
  assert.deepEqual(watches(s), []);
  assert.equal(s.wcl.count("ReportFights"), 0);
});

test("an incomplete search deletes no watch that it does not show", async () => {
  const s = stack();

  serve(s.wcl, [FIRST]);
  await maintain(s, LIVE_NOW);
  s.wcl.on("GuildReports", () => guildReports([], true));
  await maintain(s, minutes(LIVE_NOW, 5));
  assert.deepEqual(watches(s), [`raid:1=${CODE}`]);
});

test("an extra minute checks the link of the officers before it reads", async () => {
  const s = stack();

  serve(s.wcl, [FIRST, SECOND]);
  s.f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'officer', '2026-12-14T01:00:00Z')").run(CODE);
  await maintain(s, LIVE_NOW);
  const reads = s.wcl.count("ReportFights");

  s.f.database.prepare("UPDATE raid_wcl_reports SET report_code = ?").run(OTHER_CODE);
  await pulse(s, minutes(LIVE_NOW, 1));
  assert.equal(s.wcl.count("ReportFights"), reads, "the officer linked another report to the raid");
  assert.deepEqual(watches(s), []);

  const member = memberStack({ reports: [FIRST] });

  await maintain(member.s, LIVE_NOW);
  assert.deepEqual(watches(member.s), [`member:${MEMBER}=${CODE}`]);
  const before = member.wcl.count("ReportFights");

  member.s.f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'officer', '2026-12-14T02:45:00Z')").run(CODE);
  await pulse(member.s, minutes(LIVE_NOW, 1));
  assert.equal(member.wcl.count("ReportFights"), before, "the officer linked the report to a raid");
  assert.deepEqual(watches(member.s), []);
});

test("a report with a time in the future is not live, and a read of one queues nothing", async () => {
  const s = stack();

  const future = (end: number) => {
    s.wcl.on("GuildReports", () => guildReports([searchHit(CODE, { start: FIRST.start, end })]));
    s.wcl.on("ReportFights", () => ({ reportData: { report: reportBody(CODE, { start: FIRST.start, end }) }, rateLimitData: QUOTA }));
  };

  s.wcl.clock = clock(LIVE_NOW);
  future(clock("2026-12-14T03:55:00Z"));
  await maintain(s, LIVE_NOW);
  assert.deepEqual(watches(s), [], "the log ends at 03:55 and it is 02:44");
  assert.equal(s.wcl.count("ReportFights"), 0);

  serve(s.wcl, [FIRST]);
  await maintain(s, LIVE_NOW);
  assert.deepEqual(watches(s), [`raid:1=${CODE}`]);
  const posts = count(s, "live_pulls");

  future(clock("2026-12-14T03:55:00Z"));
  await pulse(s, minutes(LIVE_NOW, 1));
  assert.equal(count(s, "live_pulls"), posts, "a read with a time in the future queues no pull");
  assert.equal(rowsOf(s, "SELECT evidence_at FROM live_watch")[0]?.["evidence_at"], new Date(clock(LIVE_NOW)).toISOString(), "and does not move the evidence");
});

test("a pull from before the start of the group is skipped, so the team before it keeps its own pulls", async () => {
  const s = stack();
  const early = { code: CODE, start: clock("2026-12-14T01:30:00Z"), end: clock("2026-12-14T04:00:00Z"), fights: [testFight(2, 601, "Rage Winterchill", false, 600, 180, 31), testFight(3, 601, "Rage Winterchill", false, 3_400, 200, 12), testFight(4, 602, "Anetheron", true, 4_000, 250, 0)] };

  serve(s.wcl, [early]);
  await maintain(s, LIVE_NOW);
  assert.deepEqual(rowsOf(s, "SELECT fight, state, reason FROM live_pulls ORDER BY fight"), [
    { fight: 2, state: "skipped", reason: "before_start" },
    { fight: 3, state: "queued", reason: null },
    { fight: 4, state: "queued", reason: null },
  ], "the first pull started at 01:40, before the raid at 02:00, and its wipe is not posted");
  assert.equal(s.jobs.sent.length, 1, "the pulls of one report go one at a time");
});

test("an earlier raid cannot widen the search window of a later team or member group", async () => {
  for (const member of [false, true]) {
    const events = new FakeEvents();
    const s = crewNight(["Amber", undefined], { secondRaid: !member, onlyFirstReport: true });
    const later = "2026-12-14T02:40:00Z";

    if (member) {
      addEvent(s.f, events, MEMBER, { startsAt: later, endsAt: END });
      serve(s.wcl, [{ ...SECOND, tag: "Onyx" }, FIRST]);
    } else s.f.database.prepare("UPDATE raids SET starts_at = ? WHERE id = 2").run(later);

    await maintain(s, LIVE_NOW, { ...s.env, EVENT_OBJECT: events.namespace });
    assert.deepEqual(watches(s), member ? [`raid:1=${OTHER_CODE}`] : []);
  }
});

test("one report read is enough to summarize a single posted pull", async () => {
  for (const member of [false, true]) {
    const s = member ? memberStack().s : stack();

    serve(s.wcl, [{ ...FIRST, fights: [testFight(2, 601, "Rage Winterchill", true, 600, 150, 0)] }]);
    await s.tick(LIVE_NOW);
    assert.equal(s.discord.posts.length, 1);
    await s.tick("2026-12-14T04:20:00Z");
    assert.equal(s.wcl.count("ReportFights"), 1);
    assert.match(String(s.discord.posts.at(-1)?.payload.content), /^\*\*Night summary/u);
  }
});

test("a minute with a fresh member log leaves another raid's queue to maintenance", async () => {
  const { s } = memberStack();

  await maintain(s, LIVE_NOW);
  s.f.database.prepare("INSERT INTO live_pulls (report_code, fight, raid_id, boss, pull_number, state, created_at, updated_at) VALUES (?, 2, 1, 'Anetheron', 1, 'queued', ?, ?)").run(OTHER_CODE, LIVE_NOW, LIVE_NOW);
  const sent = s.jobs.sent.length;

  await pulse(s, minutes(LIVE_NOW, 1));
  assert.equal(s.jobs.sent.length, sent);
});

test("a partial fight read leaves the pull and night untouched until a complete read", async () => {
  const s = stack();
  const fight = testFight(2, 601, "Rage Winterchill", false, 600, 150, 40);

  s.wcl.on("ReportFights", () => {
    const report = reportBody(CODE, { start: FIRST.start, end: clock(LIVE_NOW), fights: [{ ...fight, inProgress: null }] });

    return Response.json({ data: { reportData: { report }, rateLimitData: QUOTA }, errors: [{ message: "The fight status is unavailable." }] });
  });
  await maintain(s, LIVE_NOW);
  assert.equal(s.wcl.count("ReportFights"), 1);
  assert.equal(count(s, "live_pulls"), 0);
  assert.equal(count(s, "live_pull_nights"), 0);
  assert.equal(s.jobs.sent.length, 0);

  serve(s.wcl, [{ ...FIRST, fights: [{ ...fight, inProgress: true }] }]);
  await pulse(s, minutes(LIVE_NOW, 1));
  assert.equal(count(s, "live_pulls"), 0);
  assert.equal(count(s, "live_pull_nights WHERE fight_live = 1"), 1);

  serve(s.wcl, [{ ...FIRST, fights: [{ ...fight, inProgress: false }] }]);
  await pulse(s, minutes(LIVE_NOW, 2));
  assert.equal(count(s, "live_pulls"), 1);
  assert.equal(s.jobs.sent.length, 1);
});
