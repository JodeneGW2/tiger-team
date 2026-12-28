import assert from "node:assert/strict";
import { test } from "node:test";
import { CODE, FIGHTS, OTHER_CODE, QUOTA, guildReports, testFight, reportBody, searchHit } from "./warcraftlogs-fixture.ts";
import { LIVE_NOW, liveWcl, maintain, minutes, pulse, stack } from "./live-pull-fixture.ts";

const SECOND_START = Date.parse("2026-12-14T02:03:00Z");

const SECOND_FIGHTS = [testFight(2, 601, "Rage Winterchill", false, 600, 150, 40), testFight(3, 602, "Anetheron", true, 1_200, 200, 0)];

function twoTeams() {
  const wcl = liveWcl();
  wcl.on("ReportFights", variables => ({ reportData: { report: variables["code"] === OTHER_CODE
    ? reportBody(OTHER_CODE, { start: SECOND_START, end: SECOND_START + 2 * 3_600_000, fights: SECOND_FIGHTS, clock: wcl.clock })
    : reportBody(CODE, { clock: wcl.clock }) }, rateLimitData: QUOTA }));
  wcl.on("GuildReports", () => guildReports([searchHit(CODE, { clock: wcl.clock }), searchHit(OTHER_CODE, { start: SECOND_START, end: SECOND_START + 2 * 3_600_000, clock: wcl.clock })]));

  return stack({ wcl, script: { calls: [], answer: "Focus on Fire Nova." } });
}

test("two raid teams at once: the maintenance searches once and reads each live report, and each extra minute reads only the two live reports", async () => {
  const s = twoTeams();
  const { wcl } = s;
  s.f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-14T02:05:00Z', '2026-12-14T04:05:00Z', 'Hyjal Summit', 20, 'done')").run();

  for (let minute = 0; minute < 8; minute++) {
    const now = minutes(LIVE_NOW, minute);
    const before = { search: wcl.count("GuildReports"), fights: wcl.count("ReportFights") };

    if (minute % 5 === 0) await maintain(s, now);
    else await pulse(s, now);

    assert.equal(wcl.count("GuildReports") - before.search, minute % 5 === 0 ? 1 : 0, `minute ${minute}: the search is the work of the maintenance`);
    assert.equal(wcl.count("ReportFights") - before.fights, 2, `minute ${minute}: one fight list for each live report`);
    await s.drain(now);
  }

  assert.deepEqual(wcl.unexpected, []);
  const posted = s.f.database.prepare("SELECT report_code, fight, message_ref FROM live_pulls WHERE state = 'posted'").all();
  assert.ok(posted.some(row => row["report_code"] === OTHER_CODE) && posted.some(row => row["report_code"] === CODE), "both teams get posts");
  assert.equal(s.discord.posts.length, posted.length, "one post for each posted pull, none twice");
  assert.equal(new Set(posted.map(row => row["message_ref"])).size, posted.length);
  assert.equal(s.pi.requests.length, posted.length, "one model run for each posted pull");
});

function sameTimeTeams(links: readonly (readonly [raid: number, code: string])[]) {
  const s = twoTeams();
  s.f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-12-14T02:00:00Z', '2026-12-14T04:00:00Z', 'Hyjal Summit', 20, 'done')").run();

  for (const [raid, code] of links) s.f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (?, ?, 'manual', 'officer', '2026-12-14T01:00:00Z')").run(raid, code);

  return s;
}

async function watch(s: ReturnType<typeof stack>): Promise<readonly (readonly [raid: unknown, code: unknown])[]> {
  for (let minute = 0; minute < 8; minute++) {
    const now = minutes(LIVE_NOW, minute);

    await maintain(s, now);
    await s.drain(now);
  }

  return s.f.database.prepare("SELECT report_code, raid_id FROM live_pulls WHERE state = 'posted' GROUP BY report_code, raid_id").all().map(row => [row["raid_id"], row["report_code"]] as const);
}

test("two teams with the same raid times: the links of the officers decide, and each team gets its own report in its own thread", async () => {
  for (const links of [[[1, CODE], [2, OTHER_CODE]], [[1, OTHER_CODE], [2, CODE]]] as const) {
    const s = sameTimeTeams(links);
    const rows = await watch(s);

    assert.deepEqual(s.wcl.unexpected, []);
    assert.deepEqual([...rows].sort(), [...links].sort());
  }
});

test("two teams with the same raid times and one link: the linked team keeps its report and the other report is not guessed", async () => {
  const s = sameTimeTeams([[2, OTHER_CODE]]);
  const rows = await watch(s);

  assert.deepEqual(rows, [[2, OTHER_CODE]]);
});

test("two teams with the same raid times and no links: no report is given to a team by guess", async () => {
  const s = sameTimeTeams([]);
  const rows = await watch(s);

  assert.deepEqual(rows, []);
  assert.equal(s.discord.posts.length, 0);
});

test("an unlinked report stays ambiguous after the shorter team's time ends", async () => {
  const s = sameTimeTeams([]);
  s.f.database.prepare("UPDATE raids SET ends_at = '2026-12-14T05:00:00Z' WHERE id = 2").run();
  const live = (code: string) => reportBody(code, { start: code === CODE ? Date.parse("2026-12-14T01:55:00Z") : SECOND_START, end: Date.parse("2026-12-14T04:29:00Z"), fights: code === CODE ? FIGHTS : SECOND_FIGHTS });
  s.wcl.on("GuildReports", () => guildReports([searchHit(CODE, { end: Date.parse("2026-12-14T04:29:00Z") }), searchHit(OTHER_CODE, { start: SECOND_START, end: Date.parse("2026-12-14T04:29:00Z") })]));
  s.wcl.on("ReportFights", variables => ({ reportData: { report: live(String(variables["code"])) }, rateLimitData: QUOTA }));

  for (const now of ["2026-12-14T04:30:00Z", "2026-12-14T04:32:00Z"]) {
    await maintain(s, now);
    assert.equal(s.wcl.count("ReportFights"), 0, "neither report is given to the team that is left");
  }

  assert.equal(s.wcl.count("GuildReports"), 2, "one search for each maintenance");
  s.f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (2, ?, 'manual', 'officer', '2026-12-14T04:33:00Z')").run(OTHER_CODE);
  await maintain(s, "2026-12-14T04:34:00Z");
  assert.equal(s.wcl.count("ReportFights"), 1);
  assert.deepEqual(s.f.database.prepare("SELECT DISTINCT report_code FROM live_pulls").all().map(row => row["report_code"]), [OTHER_CODE]);
});

test("outside the start and the end of a raid, neither the maintenance nor the extra minutes read Warcraft Logs", async () => {
  const s = stack();

  for (const now of ["2026-12-14T00:00:00.000Z", "2026-12-14T00:01:00.000Z", "2026-12-14T01:50:00.000Z", "2026-12-14T04:01:00.000Z", "2026-12-14T05:40:00.000Z", "2026-12-14T05:41:00.000Z"]) {
    await maintain(s, now);
    await pulse(s, now);
  }

  assert.equal(s.wcl.calls.length, 0);
  assert.equal(s.wcl.tokenCalls, 0, "no token request either");
});
