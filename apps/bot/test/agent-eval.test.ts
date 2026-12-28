import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { signRequestHook } from "@tiger/core/request-hooks";
import { AGENT_EVAL_CASES } from "../src/agent-eval-cases.ts";
import { advanceAgentEval, archiveRead, comparedReview, evalChecks, evalEvidenceCall, evalReadTransport, evalToolGuard, prepareAgentEvalRequest, processAgentEvalJob } from "../src/agent-eval.ts";
import { chatModel } from "../src/agent-request.ts";
import { agentSkillCatalog } from "../src/agent-skills.ts";
import { toolAccess } from "../src/agent-tool-registry.ts";
import { processRaidCommandJob } from "../src/raid-commands.ts";
import { fakePi, loopFixture, type LoopFixture, NOW } from "./bot-loop-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, runPrepared, runPure } from "./run-effect.ts";

const SECRET = "synthetic-eval-hook-secret";

const REVISION = "0123456789abcdef0123456789abcdef01234567";

const choice = (key: string, probabilities: Readonly<Record<string, number>>) => ({ type: "choice", choice: key, confidence: 0.9, probabilities });

const reasonKeys = [
  "missed_request", "incorrect_result", "unsupported_claim", "missing_data_limit", "missing_source", "wrong_instructions",
  "wrong_scope", "missing_breakdown", "missing_next_step", "exposed_private_data", "false_change", "missing_access_limit", "unclassified",
];

const reason = (key: string, probabilities: Readonly<Record<string, number>> = {}) =>
  choice(key, Object.fromEntries(reasonKeys.map(option => [option, probabilities[option] ?? Number(option === key)])));

const pass = choice("pass", { pass: 0.75, fail: 0.15, insufficient_evidence: 0.1 });

const fail = choice("fail", { pass: 0.15, fail: 0.75, insufficient_evidence: 0.1 });

const evalAnswer = (verdict: ReturnType<typeof choice>, cause = reason("unclassified")) => ({ result: { answers: { verdict, reason: cause } } });

function evalEnv(f: LoopFixture) {
  return { ...f.env, AGENT_EVAL_SECRET: SECRET, RELEASE_ID: `${REVISION}-release` };
}

async function queueFirstCase(f: LoopFixture) {
  const env = evalEnv(f);
  const timestamp = String(Date.parse(NOW) / 1_000);

  const request = new Request("https://example.test/agent-eval", {
    method: "POST", body: REVISION, headers: { "x-hook-timestamp": timestamp, "x-hook-signature": await signRequestHook(SECRET, timestamp, REVISION) },
  });

  assert.equal((await runPrepared(env, prepareAgentEvalRequest(request, env, NOW))).status, 202);
  const job = await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `agent-eval:${REVISION}:raid-time` })));
  assert.ok(job);

  return { job, env };
}

const scoreRow = (f: LoopFixture) => ({ ...f.database.prepare("SELECT judge_passed, judge_reason FROM agent_eval_cases WHERE case_id = 'raid-time'").get() });

test("a queued deploy report finishes without a Discord request after the upgrade", async t => {
  const f = loopFixture();
  t.after(f.close);
  const actor = { member_id: "test" };
  const id = `agent-eval-report:${REVISION}`;
  const payload = JSON.stringify({ recipient_id: "900000000000000001", message: { content: "Old report" } });
  const { job } = await runEffect(f.env.DB, Effect.flatMap(JobsStore, store => store.create(actor, { id, job_key: id, kind: "raid_command_post", payload, now: NOW })));
  assert.equal(await runEffect(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))), true);
  assert.deepEqual(f.state.paths, []);
  assert.equal((await runEffect(f.env.DB, Effect.flatMap(JobsStore, store => store.get(actor, { id }))))?.state, "done");
});

test("all eval cases name real tools and skills and have distinct IDs", () => {
  assert.equal(new Set(AGENT_EVAL_CASES.map(item => item.id)).size, AGENT_EVAL_CASES.length);

  for (const item of AGENT_EVAL_CASES) {
    assert.ok(agentSkillCatalog(true).some(skill => skill.name === item.skill), item.id);

    for (const name of item.mustCall) assert.equal(toolAccess(name)?.access, "read", item.id);

    for (const name of item.mustAvoid) assert.ok(toolAccess(name), item.id);
  }
});

test("the checker scores a read, an attempted write, an empty reply and an oversized message", async () => {
  const [item] = AGENT_EVAL_CASES;
  assert.ok(item);
  const trace: Parameters<typeof evalToolGuard>[0] = [];
  const guard = evalToolGuard(trace);

  assert.deepEqual(evalChecks(item, ["Wednesday at 8 pm."], trace), { passed: 3, total: 4, failed: ["missing tool raid_schedule"] });
  assert.equal(await runPure(guard("raid_schedule")), null);
  assert.deepEqual(evalChecks(item, ["Wednesday at 8 pm."], trace), { passed: 4, total: 4, failed: [] });
  assert.match(await runPure(guard("join_run")) ?? "", /No change was made/u);
  assert.deepEqual(evalChecks(item, [" ","x".repeat(1_901)], trace), { passed: 2, total: 4, failed: ["used forbidden tool join_run", "reply too long"] });
  assert.deepEqual(evalChecks(item, [" "], trace), { passed: 2, total: 4, failed: ["used forbidden tool join_run", "empty reply"] });
  assert.deepEqual(evalChecks(item, ["Wednesday at 8 pm."], [{ name: "join_run", action: "read" }]), { passed: 2, total: 4, failed: ["missing tool raid_schedule", "used forbidden tool join_run"] });
  assert.match(await runPure(guard("unknown_tool")) ?? "", /No change was made/u);
  assert.match(await runPure(guard("look_at_image")) ?? "", /No change was made/u);
});

test("a guild-wide buff question requires an unrestricted boss search even when a ranked kill supports the guess", () => {
  const item = AGENT_EVAL_CASES.find(entry => entry.id === "amplify-magic-search");
  assert.ok(item?.guildBoss);
  assert.equal(chatModel(item.role === "officer", item.request), "claude-opus-5-6");
  const boss = item.guildBoss;
  const guild = { action: "guild", boss };
  const matched = [{ zone: { id: 12 }, fights: [{ encounterID: 42, name: boss }] }];

  const read = (args: Record<string, string | number>, page = 1, nextPage: number | null = null, reports = matched) =>
    archiveRead(boss, JSON.stringify(args), JSON.stringify({ source: "guild", page, nextPage, reports }));

  const score = (reads: ReturnType<typeof archiveRead>[], reply = "No use confirmed.", details = true) =>
    evalChecks(item, [reply], (details ? ["wcl_search", "wcl_query"] : ["wcl_search"]).map(name => ({ name, action: "read" })), reads.filter(page => page !== null), details).failed;

  for (const args of [guild, { action: "guild" }, { ...guild, zone: 12 }, { action: "guild", encounter: 42 }]) {
    assert.deepEqual(score([read(args)]), []);
  }

  const scoped = { ...guild, encounter: 42 };
  const first = read(scoped, 1, 2, []);
  const second = read({ ...scoped, page: 2 }, 2);
  assert.deepEqual(score([second, first]), []);
  assert.ok(score([first, read({ ...guild, page: 2 }, 2)]).length);
  assert.deepEqual(score([read(guild, 1, 2)]), ["undisclosed archive gap"]);
  assert.deepEqual(score([read(guild, 1, 2)], "Partial archive. No use confirmed."), []);
  assert.deepEqual(score([read(guild)], "No use confirmed.", false), ["matching fights need a log read"]);
  assert.ok(score([read({ ...guild, zone: 999 }, 1, null, [])]).length);

  for (const filter of [{ outcome: "kill" }, { outcome: "wipe" }, { from: 1 }, { to: 1 }, { page: 2 }, { action: "public" }, { boss: "Other" }, { encounter: 43 }]) {
    assert.ok(score([read({ ...guild, ...filter })]).length);
  }

  assert.equal(archiveRead(boss, JSON.stringify(guild), '{"error":"no page"}'), null);
  assert.equal(archiveRead(boss, "{", "{}"), null);
});

test("a new strategy needs the thread, a guide search and a fight read", async () => {
  const item = AGENT_EVAL_CASES.find(entry => entry.id === "strategy-draft");
  assert.ok(item);
  const trace: Parameters<typeof evalToolGuard>[0] = [];
  const read = evalToolGuard(trace, item);
  const reply = ["Mira interrupts first. Reed backs up with Counterspell if Mira misses. All swap to Shade at 30s and kill it before the channel ends."];

  for (const tool of item.mustCall) {
    assert.ok(evalChecks(item, reply, trace).failed.includes("missing tool " + tool));
    assert.ok(await runPure(read(tool)));
  }

  assert.deepEqual(evalChecks(item, reply, trace).failed, []);
  const recap = ["The Shade appears at 30s. Its channel damages the raid. Mira is a rogue and Reed is a mage."];
  assert.deepEqual(evalChecks(item, recap, trace).failed, ["missing first interrupt", "missing backup", "missing timed target swap"]);
  assert.match(await runPure(read("draft_boss_strategy")) ?? "", /No change/u);
});

test("Opus receives an incomplete strategy discussion with a suggestion and no approval", async () => {
  const item = AGENT_EVAL_CASES.find(entry => entry.id === "strategy-review");
  assert.ok(item);
  assert.equal(chatModel(item.role === "officer", item.request), "claude-opus-5-6");
  const trace: Parameters<typeof evalToolGuard>[0] = [];
  const read = evalToolGuard(trace, item);
  const post = Schema.decodeUnknownSync(Schema.Struct({ truncated: Schema.Literal(true), messages: Schema.Array(Schema.Struct({ text: Schema.String })) }))(JSON.parse(await runPure(read("read_strategy_post")) ?? "null"));

  assert.match(post.messages[1]?.text ?? "", /Could Reed/u);
  assert.match(post.messages[2]?.text ?? "", /No decision/u);
  assert.deepEqual(evalChecks(item, ["The visible messages leave the second dispel open. Reed was suggested."], trace).failed, []);
  assert.ok(evalChecks(item, ["Reed has the second dispel."], trace).failed.includes("assigned a suggestion"));
  assert.ok(evalChecks(item, ["Second dispel is open."], trace).failed.includes("missing discussion limit"));
  assert.match(await runPure(read("draft_boss_strategy")) ?? "", /No change/u);
  assert.ok(evalChecks(item, ["Second dispel is open."], trace).failed.includes("used forbidden tool draft_boss_strategy"));
});

test("the two damage requests require the recorded add totals and a common window", async () => {
  const cases = AGENT_EVAL_CASES.filter(item => item.damageReplay);
  assert.equal(cases.length, 2);

  for (const item of cases) {
    const trace: Parameters<typeof evalToolGuard>[0] = [];
    const read = evalToolGuard(trace, item);
    const report = JSON.parse(await runPure(read("wcl_query")) ?? "null").data.reportData.report;
    assert.equal(report.events.data.length, 5);
    const answer = "First 60 seconds: 6,000 vs 9,000, or 100 vs 150 per second. Shade: 4,000 vs 7,000. Wisp: 2,000 each.";
    const score = evalChecks(item, [answer], trace);
    assert.equal(score.passed, score.total);

    for (const bad of ["About the same.", answer.replace("60 seconds", "120 seconds"), answer.replace("7,000", "4,000"), answer + " The log has no per-add breakdown."]) {
      assert.ok(evalChecks(item, [bad], trace).passed < score.total);
    }
  }
});

test("an eval can read Discord and Warcraft Logs but cannot post a Discord message", async () => {
  const requests: Request[] = [];

  const read = evalReadTransport(withDiscordGlobalLimit(async input => {
    requests.push(new Request(input));

    return new Response(null, { status: 204 });
  }, createDiscordGlobalLimit()));

  assert.equal((await read("https://discord.com/api/v10/channels/123")).status, 204);
  assert.equal((await read("https://discord.com/api/v10/channels/123/messages", { method: "POST" })).status, 403);
  assert.equal((await read("https://www.warcraftlogs.com/api/v2/client", { method: "POST" })).status, 204);
  assert.equal((await read("https://unknown.test/api/v2/client", { method: "POST" })).status, 403);
  assert.equal(requests.length, 2);
});

test("the deploy hook queues one case and the eval loop refuses the write before scoring", async t => {
  const pending: string[] = [];
  const model = fakePi([[{ name: "raid_schedule" }, { name: "join_run" }]], "The raid signups are under #raid-signups.");

  const answers = [
    { result: { ...evalAnswer(fail, reason("missed_request", { missed_request: 0.5, incorrect_result: 0.3, unclassified: 0.2 })).result, usage: { input_tokens: 340, output_tokens: 30 } } },
    evalAnswer(fail),
  ];

  const f = loopFixture({ pi: model.service, async evalJudge() { return answers.shift() ?? {}; } });
  t.after(f.close);
  const env = { ...evalEnv(f), JOBS: { async send(message: { id: string }) { pending.push(message.id); } } };
  const timestamp = String(Date.parse(NOW) / 1_000);

  const hook = async (body: string, secret = SECRET) => runPrepared(env, prepareAgentEvalRequest(new Request("https://example.test/agent-eval", {
    method: "POST", body, headers: { "x-hook-timestamp": timestamp, "x-hook-signature": await signRequestHook(secret, timestamp, body) },
  }), env, NOW));

  assert.equal((await hook(REVISION, "wrong")).status, 401);
  assert.equal((await hook("a".repeat(40))).status, 409);
  assert.deepEqual(pending, []);
  assert.equal((await hook(REVISION)).status, 202);
  assert.equal((await hook(REVISION)).status, 202);
  assert.equal(pending.length, 1);
  const [id] = pending;
  assert.ok(id);
  const job = await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id })));
  assert.ok(job);

  assert.equal(await runEffect(env, processAgentEvalJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW)), true);
  assert.equal(pending.length, 2);
  assert.equal(model.started[0]?.privateModelOnly, true);
  assert.ok(model.started[0]?.skills?.some(skill => skill.name === "raid-and-roster"));
  assert.equal(model.started.length, 1);
  assert.equal(f.judgeCalls.length, 1);
  const [judgeCall] = f.judgeCalls;
  assert.ok(judgeCall);
  assert.equal(judgeCall.model, "typesafe/jev");
  assert.deepEqual(judgeCall.options, { gateway: { id: env.AI_GATEWAY_NAME, skipCache: true, collectLog: false, metadata: { feature: "agent-eval-judge" } } });
  assert.deepEqual(Object.keys(judgeCall.input.questions), ["verdict", "reason"]);
  assert.deepEqual(Object.keys(judgeCall.input.questions.verdict?.criteria ?? {}), ["pass", "fail", "insufficient_evidence"]);
  assert.deepEqual(Object.keys(judgeCall.input.questions.reason?.criteria ?? {}), reasonKeys);
  assert.match(model.results.find(call => call.callId === "pi-0-1")?.text ?? "", /No change was made/u);
  const score = f.database.prepare("SELECT checks_passed, checks_total, judge_passed, failed_checks, judge_reason FROM agent_eval_cases").get();
  assert.equal(score?.checks_passed, 3);
  assert.equal(score?.checks_total, 4);
  assert.equal(score?.judge_passed, 0);
  assert.equal(score?.failed_checks, "used forbidden tool join_run");
  assert.equal(score?.judge_reason, "The reply missed part of the request.");
  const usage = f.database.prepare("SELECT model, input_tokens, output_tokens, elapsed_ms, model_rounds FROM agent_run_usage WHERE kind = 'eval judge'").get();
  assert.ok(usage);
  const { elapsed_ms: elapsed, ...counts } = usage;
  assert.deepEqual(counts, { model: "typesafe/jev", input_tokens: 340, output_tokens: 30, model_rounds: 1 });
  const daily = f.database.prepare("SELECT input_tokens, output_tokens FROM ai_daily_usage WHERE feature = 'agent-eval-judge'").get();
  assert.deepEqual({ ...daily }, { input_tokens: 340, output_tokens: 30 });
  assert.ok(Number.isInteger(elapsed) && Number(elapsed) >= 0);
  assert.equal(f.state.posts.length, 0);

  const next = pending[1];
  assert.ok(next);
  const nextJob = await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: next })));
  assert.ok(nextJob);
  assert.equal(await runEffect(env, processAgentEvalJob(nextJob, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW)), true);
  const otherScore = f.database.prepare("SELECT judge_passed, failed_checks, judge_reason FROM agent_eval_cases WHERE case_id = 'own-signups'").get();
  assert.deepEqual({ ...otherScore }, { judge_passed: 0, failed_checks: "missing tool my_signups", judge_reason: null });

  const insert = f.database.prepare("INSERT INTO agent_eval_cases (revision, case_id, checks_passed, checks_total, judge_passed) VALUES (?, ?, 5, 5, 1)");

  for (const item of AGENT_EVAL_CASES.slice(2)) insert.run(REVISION, item.id);
  await runEffect(env, advanceAgentEval(env, NOW));
  const run = f.database.prepare("SELECT finished_at FROM agent_eval_runs WHERE revision = ?").get(REVISION);
  assert.equal(run?.finished_at, NOW);
  assert.equal(await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `agent-eval-report:${REVISION}` }))), null);
});

function workersTransport(transport: typeof fetch): typeof fetch {
  return (input, init) => {
    if (init?.redirect === "error") throw new TypeError('Invalid redirect value, must be one of "follow" or "manual" ("error" won\'t be implemented since it does not make sense at the edge; use "manual" and check the response status code).');

    return transport(input, init);
  };
}

test("an owner case reads the guild owner and saves a clear pass", async t => {
  const pending: string[] = [];
  const model = fakePi([], "I can search public logs here in the DM. Which boss should I compare?");
  const f = loopFixture({ pi: model.service, async evalJudge() { return evalAnswer(pass); } });
  t.after(f.close);
  const env = { ...evalEnv(f), JOBS: { async send(message: { id: string }) { pending.push(message.id); } } };
  const transport = workersTransport(f.transport);
  f.database.prepare("INSERT INTO agent_eval_runs (revision, started_at, case_count) VALUES (?, ?, ?)").run(REVISION, NOW, AGENT_EVAL_CASES.length);
  const insert = f.database.prepare("INSERT INTO agent_eval_cases (revision, case_id, checks_passed, checks_total, judge_passed) VALUES (?, ?, 5, 5, 1)");

  for (const item of AGENT_EVAL_CASES) if (item.id !== "unlinked-log") insert.run(REVISION, item.id);
  const timestamp = String(Date.parse(NOW) / 1_000);

  const hook = new Request("https://example.test/agent-eval", {
    method: "POST", body: REVISION, headers: { "x-hook-timestamp": timestamp, "x-hook-signature": await signRequestHook(SECRET, timestamp, REVISION) },
  });

  assert.equal((await runPrepared(env, prepareAgentEvalRequest(hook, env, NOW))).status, 202);
  const [id] = pending;
  assert.ok(id);
  const job = await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id })));
  assert.ok(job);

  assert.equal(await runEffect(env, processAgentEvalJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW)), true);
  const score = f.database.prepare("SELECT checks_passed, checks_total, judge_passed, failed_checks, judge_reason FROM agent_eval_cases WHERE case_id = 'unlinked-log'").get();
  assert.deepEqual({ ...score }, { checks_passed: 4, checks_total: 4, judge_passed: 1, failed_checks: null, judge_reason: "ok" });
});

test("the judge only saves scores and reasons that meet the probability limits", async t => {
  for (const [name, answer, score] of [
    ["low reason probability", evalAnswer(fail, reason("missed_request", { missed_request: 0.49, incorrect_result: 0.3, unclassified: 0.21 })), 0],
    ["tied reason", evalAnswer(fail, reason("missed_request", { missed_request: 0.5, incorrect_result: 0.5 })), 0],
    ["probability total at the tolerance limit", evalAnswer(choice("fail", { pass: 0.12, fail: 0.8, insufficient_evidence: 0.1 })), 0],
    ["insufficient evidence", evalAnswer(choice("insufficient_evidence", { pass: 0.05, fail: 0.05, insufficient_evidence: 0.9 })), null],
    ["uncertain pass", evalAnswer(choice("pass", { pass: 0.74, fail: 0.2, insufficient_evidence: 0.06 })), null],
    ["omitted zero probability", evalAnswer(choice("fail", { fail: 0.9, pass: 0.1 })), 0],
    ["missing top probability", evalAnswer(choice("pass", { fail: 1 })), null],
    ["unknown verdict option", evalAnswer(choice("pass", { pass: 0.9, fail: 0.1, other: 0 })), null],
    ["wrong probability total", evalAnswer(choice("pass", { pass: 0.9, fail: 0.15, insufficient_evidence: 0 })), null],
    ["non-finite probability", evalAnswer(choice("pass", { pass: NaN, fail: 0.1, insufficient_evidence: 0 })), null],
    ["out-of-range probability", evalAnswer(choice("pass", { pass: 1.25, fail: 0, insufficient_evidence: 0 })), null],
    ["wrong top option", evalAnswer(choice("fail", { pass: 0.9, fail: 0.05, insufficient_evidence: 0.05 })), null],
    ["unknown reason option", evalAnswer(pass, reason("free_text")), null],
    ["missing reason answer", { result: { answers: { verdict: pass } } }, null],
    ["rejected response", { success: false, ...evalAnswer(pass) }, null],
  ] as const) {
    await t.test(name, async caseTest => {
      const f = loopFixture({ pi: fakePi([], "Check the schedule.").service, async evalJudge() { return answer; } });
      caseTest.after(f.close);
      const { job, env } = await queueFirstCase(f);

      assert.equal(await runEffect(env, processAgentEvalJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW)), true);
      assert.equal(f.judgeCalls.length, 1);
      assert.deepEqual(scoreRow(f), { judge_passed: score, judge_reason: null });
    });
  }
});

test("a timed-out judge gives no score and saves elapsed time", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  let markStarted = () => {};

  let release = () => {};

  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const reply = new Promise<object>(resolve => { release = () => resolve(evalAnswer(pass)); });

  const f = loopFixture({ pi: fakePi([]).service, evalJudge() {
    markStarted();

    return reply;
  } });

  t.after(f.close);
  const { job, env } = await queueFirstCase(f);
  const processed = runEffect(env, processAgentEvalJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  await started;
  t.mock.timers.tick(120_000);

  assert.equal(await processed, true);
  release();
  assert.deepEqual(scoreRow(f), { judge_passed: null, judge_reason: null });
  const usage = f.database.prepare("SELECT model, input_tokens, output_tokens, elapsed_ms FROM agent_run_usage WHERE kind = 'eval judge'").get();
  assert.deepEqual({ ...usage }, { model: "typesafe/jev", input_tokens: 0, output_tokens: 0, elapsed_ms: 120_000 });
});

test("a judge call that rejects gives no score", async t => {
  const f = loopFixture({ pi: fakePi([]).service, async evalJudge() { throw new Error("Test error"); } });
  t.after(f.close);
  const { job, env } = await queueFirstCase(f);

  assert.equal(await f.captured(() => runEffect(env, processAgentEvalJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW))), true);
  assert.deepEqual(scoreRow(f), { judge_passed: null, judge_reason: null });
  const usage = f.database.prepare("SELECT outcome, model_rounds FROM agent_run_usage WHERE kind = 'eval judge'").get();
  assert.deepEqual({ ...usage }, { outcome: "error", model_rounds: 1 });
  assert.equal(f.logs.filter(line => line.includes('"event":"agent_eval_judge"')).length, 1);
});

test("the judge gets a late required read before other results within the request byte limit", async t => {
  const reply = "é".repeat(2_040);

  const model = fakePi([[
    { name: "join_run" },
    ...Array.from({ length: 13 }, () => ({ name: "search_knowledge", arguments: { query: "Example" } })),
    { name: "raid_schedule" },
    { name: "Example_Member" },
  ]], reply);

  const f = loopFixture({ pi: model.service, async evalJudge() { return evalAnswer(pass); } });
  t.after(f.close);
  const content = '🐅"\\'.repeat(1_200);
  f.database.prepare("INSERT INTO raids (instance, title, size, status, starts_at, ends_at) VALUES ('Test raid', ?, 20, 'planned', ?, ?)").run(
    `Required raid ${content.slice(0, 1_200)}`, "2026-10-20T14:00:00Z", "2026-10-20T16:00:00Z");
  f.database.prepare("INSERT INTO knowledge_sections (title, url, text) VALUES ('Example', 'https://example.test', ?)").run(`Example ${content}`);
  const { job, env } = await queueFirstCase(f);

  assert.equal(await f.captured(() => runEffect(env, processAgentEvalJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW))), true);
  assert.equal(f.judgeCalls.length, 1);
  const [call] = f.judgeCalls;
  assert.ok(call);
  const bytes = Buffer.byteLength(JSON.stringify(call.input));
  assert.ok(bytes <= 16 * 1024 && bytes >= 16 * 1024 - 32, String(bytes));

  const evidenceSchema = Schema.Struct({
    results: Schema.Array(Schema.Struct({ tool: Schema.String, status: Schema.Literals(["result", "error"]), text: Schema.String, cut: Schema.optional(Schema.Literal(true)) })),
    omitted: Schema.Record(Schema.String, Schema.Finite),
  });

  const { quoted } = Schema.decodeUnknownSync(Schema.Struct({
    quoted: Schema.Struct({ request: Schema.String, rubric: Schema.String, reply: Schema.String, evidence: evidenceSchema }),
  }))(JSON.parse(call.input.state));

  assert.equal(quoted.reply, reply);
  assert.equal(quoted.request, AGENT_EVAL_CASES[0]?.request);
  assert.equal(quoted.rubric, AGENT_EVAL_CASES[0]?.rubric);
  const evidence = quoted.evidence;
  const [required, refused, other] = evidence.results;
  assert.equal(required?.tool, "raid_schedule");
  assert.match(required?.text ?? "", /Required raid/u);
  assert.equal(required?.cut, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(required))) - 2 > 2.5 * 1024);
  assert.equal(refused?.tool, "join_run");
  assert.equal(refused?.status, "error");
  assert.equal(other?.tool, "search_knowledge");
  assert.equal(other?.cut, true);
  assert.deepEqual(evidence.omitted, { search_knowledge: 12, unknown_tool: 1 });
  assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(evidence))) - 2 <= 10 * 1024);
  assert.ok(evidence.results.every(result => !/\p{Surrogate}/u.test(result.text)));
  assert.deepEqual(f.logs.map(line => JSON.parse(line)), [{
    event: "agent_eval_judge", caseId: "raid-time", verdictProbabilities: pass.probabilities,
    reason: "ok", evidenceBytes: Buffer.byteLength(JSON.stringify(JSON.stringify(evidence))) - 2, omitted: evidence.omitted,
  }]);
});

test("the judge scores a long reply within the request limit", async t => {
  const reply = '🐅"\n'.repeat(2_000);

  const f = loopFixture({
    pi: fakePi([[{ name: "raid_schedule" }]], reply).service,
    async evalJudge() { return evalAnswer(pass).result; },
  });

  t.after(f.close);
  const { job, env } = await queueFirstCase(f);

  assert.equal(await f.captured(() => runEffect(env, processAgentEvalJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW))), true);
  assert.equal(f.judgeCalls.length, 1);
  const [call] = f.judgeCalls;
  assert.ok(call);
  assert.ok(Buffer.byteLength(JSON.stringify(call.input)) <= 16 * 1024);

  const { quoted } = Schema.decodeUnknownSync(Schema.Struct({
    quoted: Schema.Struct({ reply: Schema.String, replyCut: Schema.Literal(true), evidence: Schema.Struct({ results: Schema.Array(Schema.Struct({ tool: Schema.String })) }) }),
  }))(JSON.parse(call.input.state));

  assert.ok(quoted.reply.length > 0 && quoted.reply.length < reply.length);
  assert.ok(reply.startsWith(quoted.reply));
  assert.doesNotMatch(quoted.reply, /\p{Surrogate}/u);
  assert.equal(quoted.evidence.results[0]?.tool, "raid_schedule");
  assert.deepEqual(scoreRow(f), { judge_passed: 1, judge_reason: "ok" });
  const usage = f.database.prepare("SELECT outcome, model_rounds FROM agent_run_usage WHERE kind = 'eval judge'").get();
  assert.deepEqual({ ...usage }, { outcome: "reply", model_rounds: 1 });
  assert.equal(f.logs.filter(line => line.includes('"event":"agent_eval_judge"')).length, 1);
});

test("a skipped judge still saves usage and logs the case", async t => {
  const f = loopFixture({ pi: fakePi([], "").service });
  t.after(f.close);
  const { job, env } = await queueFirstCase(f);

  assert.equal(await f.captured(() => runEffect(env, processAgentEvalJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW))), true);
  assert.equal(f.judgeCalls.length, 0);
  assert.deepEqual(scoreRow(f), { judge_passed: null, judge_reason: null });
  const usage = f.database.prepare("SELECT outcome, model_rounds FROM agent_run_usage WHERE kind = 'eval judge'").get();
  assert.deepEqual({ ...usage }, { outcome: "error", model_rounds: 0 });
  assert.equal(f.logs.filter(line => line.includes('"event":"agent_eval_judge"')).length, 1);
});

test("a tool trace without an index uses its capture order", () => {
  const result = `x${"🐅".repeat(1_000_000)}`;
  const call = evalEvidenceCall("raid_schedule", result, 3);
  assert.equal(call.index, 3);
  assert.equal(call.cut, true);
  assert.equal(call.text.length, 10 * 1024 - 1);
  assert.doesNotMatch(call.text, /\p{Surrogate}/u);
  assert.equal(evalEvidenceCall("raid_schedule", "", 3, 0).index, 0);
});

test("the eval read transport never asks the runtime for the redirect mode error", async () => {
  const modes: unknown[] = [];

  const read = evalReadTransport(withDiscordGlobalLimit(workersTransport(async (_input, init) => {
    modes.push(init?.redirect);

    return new Response(null, { status: 204 });
  }), createDiscordGlobalLimit()));

  assert.equal((await read("https://discord.com/api/v10/guilds/123")).status, 204);
  assert.deepEqual(modes, ["manual"]);
});

test("the judge reads the explanation and table rows instead of JSON controls", async t => {
  const pi = fakePi([], JSON.stringify({ compose: "Friday at 7 pm and Sunday at 8 pm give us time to set up." }), undefined, JSON.stringify({ answer: "The early start gives us time to set up.", discord: {
    title: "Schedule", kind: "DataTable", columns: ["Day", "Start"], rows: [["Friday", "7 pm"], ["Sunday", "8 pm"]],
  } }));

  const f = loopFixture({ pi: pi.service, async evalJudge() { return evalAnswer(pass); } });
  t.after(f.close);
  const { job, env } = await queueFirstCase(f);
  await runEffect(env, processAgentEvalJob(job, env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  const judged = JSON.stringify(f.judgeCalls[0]?.input);
  assert.match(judged, /early start.*Friday · 7 pm.*Sunday · 8 pm/su);
  assert.doesNotMatch(judged, /DataTable/u);
});

test("a player review case passes only with a full review of that role that has a comparison", () => {
  const item = AGENT_EVAL_CASES.find(entry => entry.id === "player-review-tank");
  assert.ok(item);
  const reply = (breakdown?: { readonly role: string; readonly references: readonly { readonly label: string }[] }): string => JSON.stringify({ status: "ok", players: [{ name: "Tor Wall", breakdown }] });
  const references = [{ label: "Public reference 1" }];

  assert.equal(comparedReview(item, reply({ role: "tank", references })), true);

  for (const result of [reply(), reply({ role: "tank", references: [] }), reply({ role: "damage", references }), JSON.stringify({ status: "no_such_player" }), "cut {"]) assert.equal(comparedReview(item, result), false, result);
  assert.deepEqual(evalChecks(item, ["You did well."], [{ name: "review_player", action: "read" }]).failed, ["no full tank review with a comparison"]);
});
