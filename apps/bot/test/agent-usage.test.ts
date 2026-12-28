import { skillOutcome } from "../src/skill-usage.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { AgentUsageStore } from "../src/stores/agent-usage-store.ts";
import { JobsStore } from "../src/stores/jobs-store.ts";
import type { BotRunUsage, PiBotService } from "@tiger/core/pi-bot";
import { handleAgentUsageCommand, runAgentUsageReport, runTrackedAgent, usageReport } from "../src/agent-usage.ts";
import { processRaidCommandJob } from "../src/raid-commands.ts";
import { fakePi, loopFixture } from "./bot-loop-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect } from "./run-effect.ts";

const NOW = "2026-12-10T15:00:00.000Z";

const OWNER = "500000000000000001";

const DM = "500000000000000002";

const MESSAGE = "500000000000000003";

test("one run saves numeric usage once across a retry", async t => {
  const f = loopFixture();
  t.after(f.close);

  const counts: BotRunUsage = {
    inputTokens: 1_000, cachedInputTokens: 800, cacheWriteTokens: 100, outputTokens: 90,
    modelRounds: 3, toolCalls: 5, elapsedMs: 2_000, model: "model-a", outcome: "budget",
  };

  let legacyCalls = 0;

  const service: PiBotService = {
    async startBot(input) {
      if (input.reportUsage) return { status: "accepted" };
      legacyCalls += 1;

      return { status: "accepted" };
    },
    async pollBot() { return { status: "unanswered", limit: "time", usage: counts }; },
    async completeBotTool() { throw new Error("No tool was requested."); },
    async abortBot() { throw new Error("The agent already stopped."); },
  };

  const env = { DB: f.d1, PI_AGENT: service };
  const run = { id: "synthetic-request-key", actor: "synthetic-actor", kind: "member chat" as const };
  const prompt = { messages: [{ role: "user" as const, content: "synthetic-private-question" }] };
  const options = { tools: [], budget: { modelRounds: 40, toolCalls: 200 } };

  assert.deepEqual(await runEffect(env, runTrackedAgent(env, run, prompt, options)), { response: null, limit: "time", usage: counts });
  await runEffect(env, runTrackedAgent(env, run, prompt, options));
  const rows = f.database.prepare("SELECT kind, model, input_tokens, cached_input, cache_write, output_tokens, model_rounds, tool_calls, elapsed_ms, outcome FROM agent_run_usage").all();

  assert.equal(rows.length, 1);
  assert.equal(legacyCalls, 0);
  assert.equal(rows[0]?.outcome, "budget");
  assert.deepEqual(Object.values(rows[0] ?? {}), ["member chat", "model-a", 1_000, 800, 100, 90, 3, 5, 2_000, "budget"]);
  assert.doesNotMatch(JSON.stringify(f.database.prepare("SELECT * FROM agent_run_usage").all()), /synthetic-request-key|synthetic-actor|synthetic-private-question/u);
});

test("a retry after a thrown attempt replaces the error row with the real usage", async t => {
  const f = loopFixture();
  t.after(f.close);

  const counts: BotRunUsage = {
    inputTokens: 500, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 40,
    modelRounds: 2, toolCalls: 1, elapsedMs: 900, model: "model-a", outcome: "reply",
  };

  let polls = 0;

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() {
      polls += 1;

      if (polls === 1) throw new Error("A transient RPC error.");

      return { status: "done", text: "ok", usage: counts };
    },
    async completeBotTool() { throw new Error("No tool was requested."); },
    async abortBot() { return true; },
  };

  const env = { DB: f.d1, PI_AGENT: service };
  const run = { id: "synthetic-retry-key", actor: "synthetic-actor", kind: "member chat" as const };
  const prompt = { messages: [{ role: "user" as const, content: "synthetic question" }] };
  const options = { tools: [], timeoutMs: 60_000 };

  await assert.rejects(runEffect(env, runTrackedAgent(env, run, prompt, options)));
  assert.equal(f.database.prepare("SELECT outcome FROM agent_run_usage").get()?.outcome, "error");
  await runEffect(env, runTrackedAgent(env, run, prompt, options));
  const rows = f.database.prepare("SELECT input_tokens, output_tokens, outcome FROM agent_run_usage").all();

  assert.deepEqual(rows.map(row => Object.values(row)), [[500, 40, "reply"]]);
});

test("the private report uses guild dates, compares scores and sends a DM to the current owner once", async t => {
  const f = loopFixture();
  t.after(f.close);
  const db = f.database;
  db.exec(`INSERT INTO agent_run_usage VALUES
    (X'01', '2026-12-09', 'member chat', 'model-a', 1000, 800, 100, 100, 3, 5, 2000, 'reply'),
    (X'02', '2026-12-09', 'live pull', 'model-b', 500, 100, 0, 200, 4, 2, 3000, 'budget'),
    (X'03', '2026-12-10', 'member chat', 'model-c', 9000, 0, 0, 1000, 3, 5, 1000, 'error');
    INSERT INTO agent_eval_runs VALUES
    ('previous', '2026-12-08', 1, '2026-12-08'),
    ('current', '2026-12-09', 2, '2026-12-09'),
    ('unfinished', '2026-12-10', 1, NULL);
    INSERT INTO agent_eval_cases (revision, case_id, checks_passed, checks_total, judge_passed) VALUES
    ('previous', 'case-a', 4, 5, 1),
    ('current', 'case-a', 5, 5, 1),
    ('current', 'case-b', 5, 5, NULL);`);
  const content = await runEffect(f.d1, usageReport(NOW));
  const queued: string[] = [];
  const messages: string[] = [];
  const env = { ...f.env, AGENT_USAGE_REPORT: "on", JOBS: { async send(message: { id: string }) { queued.push(message.id); } } };

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;

    if (path.endsWith(`/guilds/${env.DISCORD_GUILD_ID}`)) return Response.json({ owner_id: OWNER });

    if (path.endsWith("/users/@me/channels")) {
      assert.deepEqual(await request.json(), { recipient_id: OWNER });

      return Response.json({ id: DM });
    }

    assert.ok(path.endsWith(`/channels/${DM}/messages`));

    if (request.method === "GET") return Response.json([]);
    messages.push(await request.text());

    return Response.json({ id: MESSAGE });
  };

  assert.match(content, /Runs 2 · Budget stops 1 · Errors 0/u);
  assert.match(content, /1,500 input · 900 cached \(60.0%\) · 100 cache write · 300 output/u);
  assert.match(content, /900 average · 1,100 largest/u);
  assert.match(content, /1\/2 passed \(1 judged, current\) · Previous 0\/1 passed/u);
  assert.doesNotMatch(content, /model-c|unfinished/u);

  await runEffect(env, runAgentUsageReport(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW));
  await runEffect(env, runAgentUsageReport(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW));
  assert.equal(queued.length, 1);
  const [id] = queued;
  assert.ok(id);
  const job = await runEffect(f.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id })));
  assert.ok(job);
  assert.equal(await runEffect(env, processRaidCommandJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW))), true);
  assert.equal(messages.length, 1);
  assert.match(messages[0] ?? "", /Agent usage/u);

  const input = { id: "1", actorId: OWNER, token: "test", channelId: null, name: "agent-usage", path: ["agent-usage"], values: new Map(), users: {} };
  const context = { env, now: NOW, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), context: { waitUntil() {} } };
  assert.match(await (await runEffect(context.env, handleAgentUsageCommand(input, context))).text(), /"flags":64/u);
  assert.match(await (await runEffect(context.env, handleAgentUsageCommand({ ...input, actorId: "500000000000000004" }, context))).text(), /Only the guild owner/u);
});

test("the owner gets a separate alert when every run of a job failed on its last two days", async t => {
  const f = loopFixture();
  t.after(f.close);
  const insert = f.database.prepare("INSERT INTO agent_run_usage VALUES (?, ?, ?, 'model-a', 0, 0, 0, 0, 1, 0, 700, ?)");

  const runs = [
    ["2026-12-05", "news", "reply"], ["2026-12-07", "news", "error"], ["2026-12-09", "news", "error"],
    ["2026-12-08", "member chat", "error"], ["2026-12-09", "member chat", "error"], ["2026-12-09", "member chat", "reply"],
    ["2026-12-09", "roster help", "error"],
    ["2026-12-06", "live pull", "error"], ["2026-12-07", "live pull", "error"],
  ] as const;

  for (const [index, run] of runs.entries()) insert.run(Uint8Array.of(index), ...run);
  const queued: string[] = [];
  const env = { ...f.env, AGENT_USAGE_REPORT: "on", JOBS: { async send(message: { id: string }) { queued.push(message.id); } } };
  const transport = withDiscordGlobalLimit(async () => Response.json({ owner_id: OWNER }), createDiscordGlobalLimit());

  await runEffect(env, runAgentUsageReport(env, transport, NOW));
  await runEffect(env, runAgentUsageReport(env, transport, NOW));

  assert.deepEqual(queued, ["agent-failing:2026-12-10", "agent-usage:2026-12-10"]);
  const payload = String(f.database.prepare("SELECT payload FROM jobs WHERE id = 'agent-failing:2026-12-10'").get()?.["payload"]);
  assert.match(payload, /news: every try failed on the last 2 days it ran/u);
  assert.doesNotMatch(payload, /member chat|roster help|live pull/u);
});

test("the report shows new failures and drops in the passed count", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.database.exec(`INSERT INTO agent_eval_runs VALUES
    ('before1', '2026-12-08', 2, '2026-12-08'),
    ('after01', '2026-12-09', 2, '2026-12-09');
    INSERT INTO agent_eval_cases (revision, case_id, checks_passed, checks_total, judge_passed, failed_checks, judge_reason) VALUES
    ('before1', 'latest-log', 4, 4, 1, NULL, NULL),
    ('before1', 'own-signups', 3, 4, 1, NULL, NULL),
    ('after01', 'own-signups', 4, 4, 1, NULL, 'ok'),
    ('after01', 'latest-log', 3, 4, 0, 'missing tool raid_log_summary', 'The reply left out the source.');`);

  assert.match(await runEffect(f.d1, usageReport(NOW)), /^\*\*Needs a look\*\*\nEval · 1\/2 passed \(2 judged, after01\) · Previous 1\/2 passed \(2 judged, before1\)\nlatest-log → raid-logs: missing tool raid_log_summary; judge: The reply left out the source\.\n\*\*Agent usage/u);

  f.database.exec(`UPDATE agent_eval_cases SET checks_passed = 3, judge_passed = 0 WHERE revision = 'before1' AND case_id = 'latest-log';
    UPDATE agent_eval_cases SET checks_passed = 4 WHERE revision = 'before1' AND case_id = 'own-signups';`);
  assert.match(await runEffect(f.d1, usageReport(NOW)), /^\*\*Agent usage · 2026-12-09\*\*\nNo runs\.\nEval · 1\/2 passed \(2 judged, after01\) · Previous 1\/2 passed \(2 judged, before1\)$/u);

  f.database.exec("UPDATE agent_eval_cases SET checks_passed = 3 WHERE revision = 'after01' AND case_id = 'own-signups';");
  assert.match(await runEffect(f.d1, usageReport(NOW)), /own-signups → raid-and-roster: checks failed; judge: ok/u);
  f.database.exec(`UPDATE agent_eval_cases SET case_id = 'old-signups' WHERE revision = 'before1' AND case_id = 'own-signups';
    INSERT INTO agent_eval_cases (revision, case_id, checks_passed, checks_total, judge_passed) VALUES ('before1', 'old-case', 4, 4, 1);
    UPDATE agent_eval_runs SET case_count = 3 WHERE revision = 'before1';`);
  assert.match(await runEffect(f.d1, usageReport(NOW)), /^\*\*Needs a look\*\*\nEval · 0\/2 passed \(2 judged, after01\) · Previous 2\/3 passed \(3 judged, before1\)\n\*\*Agent usage/u);
});

test("the report caps case details and model groups at the DM limit", async t => {
  const f = loopFixture();
  t.after(f.close);
  f.database.exec(`INSERT INTO agent_eval_runs VALUES
    ('before1', '2026-12-08', 5, '2026-12-08'),
    ('after01', '2026-12-09', 5, '2026-12-09');`);

  const insertCase = f.database.prepare(`INSERT INTO agent_eval_cases
    (revision, case_id, checks_passed, checks_total, judge_passed, failed_checks, judge_reason) VALUES (?, ?, ?, 4, ?, ?, ?)`);

  for (const id of ["actual-damage", "amplify-magic-search", "amplify-magic-ticks", "application-count", "channel-access"]) {
    insertCase.run("before1", id, 4, 1, null, null);
    insertCase.run("after01", id, 1, 0, "missing check, ".repeat(30), "The reply left out a required breakdown.");
  }

  const insertUsage = f.database.prepare("INSERT INTO agent_run_usage VALUES (?, '2026-12-09', 'member chat', ?, 1000, 800, 100, 100, 3, 5, 2000, 'reply')");

  for (let i = 0; i < 30; i++) insertUsage.run(Uint8Array.of(i), `model-${i}-${"x".repeat(80)}`);

  const content = await runEffect(f.d1, usageReport(NOW));
  assert.ok(content.length < 1_800);
  assert.match(content, /\n\+2 more\n\*\*Agent usage/u);
  assert.match(content, /… \d+ more groups$/u);
  assert.doesNotMatch(content, /application-count|channel-access/u);
});

test("chat outcome counts delivered guides and uncovered tools without logging tool data", async t => {
  const f = loopFixture();
  t.after(f.close);
  const insert = f.database.prepare("INSERT INTO planner_tool_traces (request_id, round, call_id, tool, arguments, result, created_at) VALUES (?, 1, ?, ?, 'private arguments', ?, ?)");
  insert.run(MESSAGE, "a", "read_skill", JSON.stringify({ skills: [{ name: "raid-logs", instructions: "private text" }], deferred: ["guild-crafts"] }), NOW);
  insert.run(MESSAGE, "b", "wcl_query", "private result", NOW);
  insert.run(MESSAGE, "c", "guild_crafts", "private result", NOW);
  insert.run(MESSAGE, "d", "read_skill", "cut result", NOW);
  insert.run(OWNER, "e", "read_skill", JSON.stringify({ skills: [{ name: "guild-crafts", instructions: "other request" }] }), NOW);

  assert.deepEqual(await runEffect(f.d1, skillOutcome(MESSAGE, false, "raid-logs")), {
    suggested: "raid-logs", loaded: ["raid-logs"], followed: true, uncoveredTools: 1, unusedGuides: 0,
  });
  assert.equal((await runEffect(f.d1, skillOutcome(MESSAGE, false, "guild-crafts"))).followed, false);
  assert.equal((await runEffect(f.d1, skillOutcome(MESSAGE, false, "officer-raid-logs"))).suggested, null);
});

test("a failed skill observation leaves the reply and numeric usage intact", async t => {
  const f = loopFixture();
  t.after(f.close);
  const pi = fakePi([], "ready");
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => warnings.push(line));
  f.database.exec("DROP TABLE planner_tool_traces");

  const output = await runEffect(f.d1, runTrackedAgent({ PI_AGENT: pi.service }, {
    id: "agent-test", actor: "fixture", kind: "member chat", chat: { requestId: MESSAGE, suggested: "guild-crafts" },
  }, { messages: [{ role: "user", content: "private request" }] }, { tools: [], budget: { modelRounds: 4, toolCalls: 5 } }));

  assert.equal(output.response, "ready");
  assert.deepEqual(warnings, [JSON.stringify({ event: "agent_skill_outcome_unavailable", run: MESSAGE })]);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM agent_run_usage").get()?.n, 1);
});

test("an empty day returns null usage totals and reports no runs", async t => {
  const f = loopFixture();
  t.after(f.close);

  const totals = await runEffect(f.d1, Effect.flatMap(AgentUsageStore, store => store.readUsageTotals("2026-12-09")));
  assert.equal(totals, null);
  assert.equal(await runEffect(f.d1, usageReport(NOW)), "**Agent usage · 2026-12-09**\nNo runs.\nEval has no scores yet.");
});
