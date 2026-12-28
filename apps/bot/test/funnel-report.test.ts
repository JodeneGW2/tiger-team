import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import type { CommandInput } from "../src/command-context.ts";
import { FUNNEL_FORBIDDEN, FUNNEL_NO_CHANNEL, FUNNEL_POSTED, handleFunnelCommand } from "../src/funnel-command.ts";
import { FUNNEL_REPORT_KEY, funnelMessage, readFunnelFacts, reportTimeAfter, runFunnelReport } from "../src/funnel-report.ts";
import { run } from "./run-effect.ts";

const NOW = "2026-10-10T16:00:00.000Z";

const LOG = "300000000000000011";

const hoursAgo = (hours: number) => new Date(Date.parse(NOW) - hours * 3_600_000).toISOString();

function draft(database: DatabaseSync, token: string, answers: Record<string, string>, createdHoursAgo: number, updatedHoursAgo = createdHoursAgo, followup: string | null = null): void {
  database.prepare("INSERT INTO application_drafts (token, answers, followup, followup_source, posting_version, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, 'v1', ?, ?, ?)")
    .run(token, JSON.stringify(answers), followup, followup === null ? null : "fallback", hoursAgo(createdHoursAgo), hoursAgo(updatedHoursAgo), new Date(Date.parse(hoursAgo(updatedHoursAgo)) + 90 * 60_000).toISOString());
}

interface ApplicationSeed {
  readonly id: number;
  readonly status: "open" | "accepted" | "declined" | "unclaimed";
  readonly submittedHoursAgo: number;
  readonly startedMinutesBefore?: number;
  readonly decidedHoursAgo?: number;
  readonly archived?: boolean;
}

function application(database: DatabaseSync, seed: ApplicationSeed): void {
  const submitted = hoursAgo(seed.submittedHoursAgo);
  const started = seed.startedMinutesBefore === undefined ? null : new Date(Date.parse(submitted) - seed.startedMinutesBefore * 60_000).toISOString();
  const decided = seed.decidedHoursAgo === undefined ? null : hoursAgo(seed.decidedHoursAgo);

  database.prepare(`
    INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, started_at, decided_at, unclaimed_at, archived_at)
    VALUES (?, ?, ?, '{}', 'f', 'fallback', 'v1', ?, ?, ?, ?, ?, ?)
  `).run(seed.id, `user-${seed.id}`, `User ${seed.id}`, seed.status, submitted, started, seed.status === "unclaimed" ? null : decided, seed.status === "unclaimed" ? decided : null, seed.archived === true ? decided : null);
}

function seedFunnel(database: DatabaseSync): void {
  draft(database, "d-empty", {}, 2);
  draft(database, "d-q8-a", { position: "raid-lead", age: "34", schedule: "both", timezone: "Central", availability: "Evenings are fine for me.", teams: "yes", class: "warrior" }, 5);
  draft(database, "d-q8-b", { position: "raid-lead", age: "34", schedule: "both", timezone: "Central", availability: "Evenings are fine for me.", teams: "yes", class: "warrior" }, 30, 26);
  draft(database, "d-q10-old", { position: "raid-lead", age: "34", schedule: "both", timezone: "Central", availability: "Evenings are fine for me.", teams: "yes", class: "warrior", role: "tank", character: "Old Main" }, 200, 196);
  draft(database, "d-live", { position: "raid-lead" }, 1, 0.5);
  draft(database, "d-week", { position: "loot-and-gear-officer" }, 24 * 8);

  application(database, { id: 1, status: "accepted", submittedHoursAgo: 40, startedMinutesBefore: 20, decidedHoursAgo: 10 });
  application(database, { id: 2, status: "open", submittedHoursAgo: 5, startedMinutesBefore: 40 });
  application(database, { id: 3, status: "declined", submittedHoursAgo: 200, startedMinutesBefore: 60, decidedHoursAgo: 180 });
  application(database, { id: 4, status: "declined", submittedHoursAgo: 220, decidedHoursAgo: 175, archived: true });
  application(database, { id: 5, status: "unclaimed", submittedHoursAgo: 240, startedMinutesBefore: 10, decidedHoursAgo: 230 });
}

test("the facts count the window and the total: started, submitted, outcomes, and the conversion", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  seedFunnel(database);
  const facts = await run(d1, readFunnelFacts(NOW));

  assert.deepEqual(facts.window, { started: 6, submitted: 2, accepted: 1, declined: 0, withdrawn: 0 }, "4 drafts started in the window plus 2 applications that started in it");
  assert.deepEqual(facts.total, { started: 11, submitted: 5, accepted: 1, declined: 1, withdrawn: 2 }, "an archived application and an unclaimed one are withdrawn");
  assert.match(String(funnelMessage(facts).content), /Started 6 \(11\)\nSubmitted 2 \(5\)\nCompletion rate 33% \(45%\)/u);
  assert.match(String(funnelMessage(facts).content), /Accepted 1 \(1\)\nDeclined 0 \(1\)\nWithdrawn 0 \(2\)/u);
});

test("drop-off names the question an abandoned draft stopped at, sorted by count, top three", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  seedFunnel(database);
  const facts = await run(d1, readFunnelFacts(NOW));

  assert.deepEqual(facts.dropOff, [
    { question: 8, window: 2, total: 2 },
    { question: 1, window: 1, total: 1 },
    { question: 2, window: 0, total: 1 },
    { question: 10, window: 0, total: 1 },
  ], "the live draft is not abandoned yet; ties sort by question");
  assert.match(String(funnelMessage(facts).content), /\*\*Where people stopped\*\*\n• Q8 \(role\): 2 \(2\)\n• Q1 \(position\): 1 \(1\)\n• Q2 \(age\): 0 \(1\)$/u, "only the top three are named");
});

test("the median start-to-submit time counts only timed submissions", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  seedFunnel(database);
  const facts = await run(d1, readFunnelFacts(NOW));

  assert.deepEqual(facts.medianMinutes, { window: 30, total: 30, windowCount: 2, totalCount: 4 }, "the archived application has no start time");
  const content = String(funnelMessage(facts).content);

  assert.match(content, /Median time: 30 min over 2 \(30 min over 4\)/u);
  assert.doesNotMatch(content, /Jev|score/u, "no AI scores");
  assert.doesNotMatch(content, /Next report|Unfinished drafts|tokens/u);
  assert.ok(!content.includes("User "), "no names");
});

test("an empty funnel leaves out the empty sections", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const facts = await run(d1, readFunnelFacts(NOW));

  assert.deepEqual(funnelMessage(facts), {
    content: "**Application funnel**\nLast 7 days (since launch)\nStarted 0 (0)\nSubmitted 0 (0)\nCompletion rate – (–)\nMedian time: no submissions (none timed)",
    allowed_mentions: { parse: [] },
  });
});

test("the window is seven days, and a decision row with no count is left out", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  draft(database, "d-six-days", { position: "raid-lead" }, 6 * 24);
  draft(database, "d-eight-days", { position: "raid-lead" }, 8 * 24);
  application(database, { id: 1, status: "accepted", submittedHoursAgo: 150, decidedHoursAgo: 140 });
  const facts = await run(d1, readFunnelFacts(NOW));

  assert.deepEqual(facts.window, { started: 2, submitted: 1, accepted: 1, declined: 0, withdrawn: 0 });
  assert.match(String(funnelMessage(facts).content), /\*\*Decisions\*\*\nAccepted 1 \(1\)\n\n\*\*Where people stopped\*\*/u);
});

test("records survive the purge: totals keep a decided application after its row is deleted", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  seedFunnel(database);
  await run(d1, readFunnelFacts(NOW));
  database.prepare("DELETE FROM applications WHERE id IN (3, 4, 5)").run();
  const facts = await run(d1, readFunnelFacts(NOW));

  assert.deepEqual(facts.total, { started: 11, submitted: 5, accepted: 1, declined: 1, withdrawn: 2 });
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM funnel_records").get()?.["n"], 5);
});

function env(d1: ReturnType<typeof openMigratedDatabase>["d1"], sent: string[], channel = LOG) {
  return { DB: d1, JOBS: { async send(input: { readonly id: string }) { sent.push(input.id); } }, DISCORD_BOT_LOG_CHANNEL_ID: channel };
}

test("the first run after a deploy sets the first report a week on at 16:00 UTC; a run at that time posts once and moves the time", async () => {
  const { database, d1 } = openMigratedDatabase();
  const sent: string[] = [];

  try {
    assert.equal(reportTimeAfter("2026-10-04T23:50:00.000Z", 7), "2026-10-11T16:00:00Z");
    assert.equal(await run(env(d1, sent), runFunnelReport(env(d1, sent), "2026-10-04T23:50:00.000Z")), null);
    const state = () => JSON.parse(String(database.prepare("SELECT value FROM settings WHERE key = ?").get(FUNNEL_REPORT_KEY)?.["value"]));

    assert.equal(state().next_at, "2026-10-11T16:00:00Z");
    assert.equal(await run(env(d1, sent), runFunnelReport(env(d1, sent), "2026-10-11T15:55:00.000Z")), null, "not yet");
    assert.deepEqual(sent, []);

    const [first, second] = await Promise.all([run(env(d1, sent), runFunnelReport(env(d1, sent), "2026-10-11T16:00:00.000Z")), run(env(d1, sent), runFunnelReport(env(d1, sent), "2026-10-11T16:00:00.000Z"))]);

    assert.deepEqual([first, second].filter(Boolean), ["funnel-report:2026-10-11T16:00:00Z"], "one lease, one post");
    assert.equal(sent.length, 1);
    assert.equal(state().next_at, "2026-10-18T16:00:00Z");
    assert.equal(await run(env(d1, sent), runFunnelReport(env(d1, sent), "2026-10-11T16:05:00.000Z")), null, "the same boundary never posts twice");
    const payload = JSON.parse(String(database.prepare("SELECT payload FROM jobs WHERE id = 'funnel-report:2026-10-11T16:00:00Z'").get()?.["payload"]));

    assert.equal(payload.channel_id, LOG);
    assert.match(payload.message.content, /Last 7 days/u);

    assert.equal(await run(env(d1, sent), runFunnelReport(env(d1, sent), "2026-10-28T16:10:00.000Z")), "funnel-report:2026-10-18T16:00:00Z");
    assert.equal(state().next_at, "2026-11-01T16:00:00Z");
    assert.equal(await run(env(d1, sent, ""), runFunnelReport(env(d1, sent, ""), "2026-11-02T16:10:00.000Z")), null, "no channel, no post");
  } finally {
    database.close();
  }
});

test("a failed funnel write keeps the report due and the next run can post", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const sent: string[] = [];
  const report = env(d1, sent);
  const saved = JSON.stringify({ next_at: NOW });
  const jobId = `funnel-report:${NOW}`;
  const state = database.prepare("SELECT value FROM settings WHERE key = ?");
  const job = database.prepare("SELECT id FROM jobs WHERE id = ?");
  database.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run(FUNNEL_REPORT_KEY, saved, NOW);
  database.exec(`CREATE TRIGGER fail_funnel_job BEFORE INSERT ON jobs WHEN NEW.id LIKE 'funnel-report:%'
    BEGIN SELECT RAISE(ABORT, 'Synthetic job insert failure'); END`);

  await assert.rejects(run(report, runFunnelReport(report, NOW)), /Synthetic job insert failure/u);
  assert.equal(state.get(FUNNEL_REPORT_KEY)?.value, saved);
  assert.deepEqual(sent, []);
  database.exec("DROP TRIGGER fail_funnel_job");
  database.exec(`CREATE TRIGGER fail_funnel_time BEFORE UPDATE ON settings WHEN OLD.key = '${FUNNEL_REPORT_KEY}'
    BEGIN SELECT RAISE(ABORT, 'Synthetic time update failure'); END`);

  await assert.rejects(run(report, runFunnelReport(report, NOW)), /Synthetic time update failure/u);
  assert.equal(state.get(FUNNEL_REPORT_KEY)?.value, saved);
  assert.equal(job.get(jobId), undefined);
  assert.deepEqual(sent, []);
  database.exec("DROP TRIGGER fail_funnel_time");
  assert.equal(await run(report, runFunnelReport(report, "2026-10-10T16:05:00.000Z")), jobId);
  assert.equal(job.get(jobId)?.id, jobId);
  assert.deepEqual(sent, [jobId]);
});

test("/officer members funnel posts for officers and the GM only", async () => {
  const { database, d1 } = openMigratedDatabase();
  const sent: string[] = [];

  try {
    for (const [id, rank] of [["gm", "gm"], ["off", "officer"], ["raider", "raider"]] as const) {
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2026-01-01T00:00:00Z')").run(id, id, rank);
    }

    const input = (actorId: string, id: string): CommandInput => ({ id, actorId, token: "t", channelId: "c", name: "funnel", path: ["funnel"], values: new Map(), users: {} });
    const reply = async (actorId: string, id: string, channel = LOG) => String(JSON.parse(await (await run(({ env: env(d1, sent, channel), now: NOW }).env.DB, handleFunnelCommand(input(actorId, id), { env: env(d1, sent, channel), now: NOW }))).text()).data.content);

    assert.equal(await reply("raider", "1"), FUNNEL_FORBIDDEN);
    assert.equal(await reply("off", "2"), FUNNEL_POSTED);
    assert.equal(await reply("gm", "3"), FUNNEL_POSTED);
    assert.equal(await reply("gm", "4", ""), FUNNEL_NO_CHANNEL);
    assert.deepEqual(sent, ["funnel-report:manual:2", "funnel-report:manual:3"]);
    const payload = JSON.parse(String(database.prepare("SELECT payload FROM jobs WHERE id = 'funnel-report:manual:2'").get()?.["payload"]));

    assert.match(payload.message.content, /^\*\*Application funnel\*\*/u);
  } finally {
    database.close();
  }
});
