import { workerEnv } from "./scheduled-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { signRequestHook } from "@tiger/core/request-hooks";
import * as Exit from "effect/Exit";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { advanceAgentEval } from "../src/agent-eval.ts";
import { readPreviousTurn } from "../src/agent-followup.ts";
import { logHint } from "../src/agent-hints.ts";
import { ROUTE_JUDGE, routeChatModel } from "../src/agent-route.ts";
import { runAgentUsageReport, usageReport, writeAgentUsage } from "../src/agent-usage.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createInteractionSigner, run, runInOpenRuntime, runWithStores } from "./run-effect.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-12-13T16:00:00.000Z";

const GUILD = "200000000000000001";

const APP = "100000000000000001";

const CHAN = "300000000000000001";

const OFF = "400000000000000001";

const MEM = "400000000000000002";

const REQ = "500000000000000010";

const REQ2 = "500000000000000020";

const SECRET = "synthetic-secret-value-at-least-32-chars";

function makeEnv(d1: D1Database, sent: string[] = []): Env {
  return {
    ...workerEnv(d1, sent),
    DISCORD_MENTION_HOOK_SECRET: "synthetic-mention-secret",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000004",
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000005",
    FORM_SECRET: SECRET,
  };
}

test("U52 entry points run, preserve plain Error without batch, and open 0 or 1 runtime", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const c = countD1(d1);
  const tracker = trackAllStores(t);
  const env = makeEnv(c);

  const discordOk: typeof fetch = async input => {
    const url = String(input instanceof Request ? input.url : input);

    if (url.endsWith(`/guilds/${GUILD}`)) return Response.json({ id: GUILD, owner_id: OFF });

    return Response.json({});
  };

  const routeAi = {
    async run() {
      return {
        answers: {
          route: { type: "choice", choice: "complex", probabilities: { simple: 0.1, complex: 0.9 } },
          needs_card: { type: "noul", noul: 0.8 },
          needs_skill: { type: "noul", noul: 0.9 },
          skill: { type: "choice", choice: "raid-log", probabilities: { "raid-log": 0.9, other: 0.1 } },
        },
        usage: { input_tokens: 10, output_tokens: 5 },
      };
    },
  };

  const simpleAi = { async run() { return { answers: { route: { type: "choice", choice: "simple", probabilities: { simple: 0.9, complex: 0.1 } } } }; } };
  const signals = { repliesToMessage: false, mentionedMembers: 0, links: 0, attachments: 0 };
  const skills = [{ name: "raid-log", description: "logs" }, { name: "other", description: "other" }];

  const skippedRoute = routeChatModel({ AI: routeAi, AI_GATEWAY_NAME: "g" }, { id: "r0", now: NOW, direct: false, officer: true, base: "claude-opus-5-6", input: { text: "hello there", signals } });
  assert.ok(Exit.isExit(skippedRoute));
  assert.deepEqual((await c.measure(() => run(c, skippedRoute))).counts, { statements: 0, batches: 0 });
  tracker.reset();

  await runInOpenRuntime(c, tracker, stores => runWithStores(stores, routeChatModel({ AI: routeAi, AI_GATEWAY_NAME: "g" }, { id: "r1", now: NOW, direct: false, officer: false, base: undefined, input: { text: "compare the wipe pulls please", signals, skills } })));
  tracker.reset();

  await runInOpenRuntime(c, tracker, stores => runWithStores(stores, routeChatModel({ AI: routeAi, AI_GATEWAY_NAME: "g" }, { id: "r1", now: NOW, direct: false, officer: false, base: undefined, input: { text: "compare the wipe pulls please", signals, skills } })));
  tracker.reset();

  await runInOpenRuntime(c, tracker, stores => runWithStores(stores, routeChatModel({ AI: simpleAi, AI_GATEWAY_NAME: "g" }, { id: "r2", now: NOW, direct: false, officer: false, base: undefined, input: { text: "what time is raid tonight", signals } })));
  tracker.reset();

  const noBatch: D1Database = { prepare: query => d1.prepare(query) };
  await assert.rejects(
    () => run(noBatch, routeChatModel({ AI: routeAi, AI_GATEWAY_NAME: "g" }, { id: "r3", now: NOW, direct: false, officer: false, base: undefined, input: { text: "compare the wipe pulls please", signals, skills } })),
    error => error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === "D1 batch is required for route hints",
  );
  tracker.assertAllReleased();
  tracker.reset();

  await runInOpenRuntime(c, tracker, stores => runWithStores(stores, logHint("r2", { kind: "ack", model: ROUTE_JUDGE, verdict: "ack", score: 0.9, action: "hint" }, NOW)));
  tracker.reset();

  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id) VALUES (?, ?, 'Mem', ?, 'hi', ?, '2026-12-13', 'gated', 'answer', '500000000000000011')").run(REQ, MEM, CHAN, "2026-12-13T15:00:00.000Z");
  database.prepare("INSERT INTO agent_hints (request_id, kind, model, verdict, score, action, created_at) VALUES (?, 'route', 'jev', 'simple', 0.9, 'none', ?)").run(REQ, NOW);

  const skippedFollowup = readPreviousTurn({ id: REQ2, requester: MEM, channel: CHAN, now: NOW, reference: null });
  assert.ok(Exit.isExit(skippedFollowup));
  assert.deepEqual((await c.measure(() => run(c, skippedFollowup))).counts, { statements: 0, batches: 0 });
  tracker.reset();

  await runInOpenRuntime(c, tracker, stores => runWithStores(stores, readPreviousTurn({ id: REQ2, requester: MEM, channel: CHAN, now: NOW, reference: "500000000000000011" })));
  tracker.reset();

  await runInOpenRuntime(c, tracker, stores => runWithStores(stores, writeAgentUsage({ id: "u1", kind: "member chat", model: "m" }, Date.parse(NOW), { elapsedMs: 100, outcome: "reply" })));
  tracker.reset();

  const rev = "a".repeat(40);
  const rev2 = "b".repeat(40);
  database.prepare("INSERT INTO agent_eval_runs (revision, started_at, finished_at, case_count) VALUES (?, ?, ?, 1), (?, ?, ?, 1)").run(rev, "2026-12-11T00:00:00.000Z", "2026-12-11T01:00:00.000Z", rev2, "2026-12-12T00:00:00.000Z", "2026-12-12T01:00:00.000Z");
  database.prepare("INSERT INTO agent_eval_cases (revision, case_id, checks_passed, checks_total, judge_passed) VALUES (?, 'c1', 1, 1, 1), (?, 'c1', 0, 1, 0)").run(rev, rev2);

  await runInOpenRuntime(c, tracker, stores => runWithStores(stores, usageReport(NOW)));
  tracker.reset();

  const signer = await createInteractionSigner("https://bot.test");
  const signedEnv: Env = { ...env, DISCORD_PUBLIC_KEY: signer.publicKey };

  const runUsageSlash = async (id: string, actorId: string) => {
    const pending: Promise<void>[] = [];

    const req = await signer.sign({
      id,
      type: 2,
      application_id: APP,
      guild_id: GUILD,
      channel_id: CHAN,
      token: "t",
      member: { user: { id: actorId } },
      data: { name: "officer", options: [{ name: "agent-usage", type: 1, options: [] }] },
    });

    const res = await handleRequest(req, signedEnv, { waitUntil(task) { pending.push(task); } }, undefined, discordOk, () => new Date(NOW));
    await Promise.all(pending);

    return res;
  };

  assert.deepEqual((await c.measure(() => runUsageSlash("600000000000000001", MEM))).counts, { statements: 0, batches: 0 });
  tracker.assertAllReleased();
  tracker.reset();

  const ownerCmd = await runUsageSlash("600000000000000002", OFF);
  assert.equal(ownerCmd.status, 200);
  tracker.assertAllReleased();
  tracker.reset();

  const usageOff = runAgentUsageReport({ ...env, AGENT_USAGE_REPORT: "off" }, withDiscordGlobalLimit(discordOk, createDiscordGlobalLimit()), NOW);
  assert.ok(Exit.isExit(usageOff));
  assert.deepEqual((await c.measure(() => run(env, usageOff))).counts, { statements: 0, batches: 0 });
  tracker.reset();

  const usageEarly = runAgentUsageReport({ ...env, AGENT_USAGE_REPORT: "on" }, withDiscordGlobalLimit(discordOk, createDiscordGlobalLimit()), "2026-12-13T10:00:00.000Z");
  assert.ok(Exit.isExit(usageEarly));
  assert.deepEqual((await c.measure(() => run(env, usageEarly))).counts, { statements: 0, batches: 0 });
  tracker.reset();

  await runInOpenRuntime(env, tracker, stores => runWithStores(stores, runAgentUsageReport({ ...env, AGENT_USAGE_REPORT: "on" }, withDiscordGlobalLimit(discordOk, createDiscordGlobalLimit()), NOW)));
  tracker.reset();

  const rev3 = "c".repeat(40);

  const piAgent = {
    async startBot() { return { status: "accepted" as const }; },
    async pollBot() { throw new Error("Test must not poll Pi"); },
    async completeBotTool() { return { status: "accepted" as const }; },
    async abortBot() { return false; },
  };

  const evalEnv: Env = { ...env, AGENT_EVAL_SECRET: SECRET, RELEASE_ID: rev3, PI_AGENT: piAgent };
  assert.equal((await handleRequest(new Request("https://bot.test/agent-eval", { method: "GET" }), evalEnv, { waitUntil() {} }, undefined, discordOk, () => new Date(NOW))).status, 404);
  assert.equal((await handleRequest(new Request("https://bot.test/agent-eval", { method: "POST", body: rev3 }), evalEnv, { waitUntil() {} }, undefined, discordOk, () => new Date(NOW))).status, 401);
  const hookTs = String(Math.floor(Date.parse(NOW) / 1000));
  const badRev = "d".repeat(40);
  const badSig = await signRequestHook(SECRET, hookTs, badRev);
  assert.equal((await handleRequest(new Request("https://bot.test/agent-eval", { method: "POST", headers: { "X-Hook-Timestamp": hookTs, "X-Hook-Signature": badSig }, body: badRev }), evalEnv, { waitUntil() {} }, undefined, discordOk, () => new Date(NOW))).status, 409);
  const hookSig = await signRequestHook(SECRET, hookTs, rev3);
  await handleRequest(new Request("https://bot.test/agent-eval", { method: "POST", headers: { "X-Hook-Timestamp": hookTs, "X-Hook-Signature": hookSig }, body: rev3 }), evalEnv, { waitUntil() {} }, undefined, discordOk, () => new Date(NOW));
  tracker.assertAllReleased();
  tracker.reset();

  await runInOpenRuntime(evalEnv, tracker, stores => runWithStores(stores, advanceAgentEval(evalEnv, NOW)));
  tracker.reset();

  await runInOpenRuntime(c, tracker, async stores => {
    await runWithStores(stores, logHint("r2", { kind: "ack", model: ROUTE_JUDGE, verdict: "ack", score: 0.9, action: "hint" }, NOW));
    await runWithStores(stores, usageReport(NOW));
  });

});

test("consumeJobs and worker.scheduled share one runtime with U52 eval and usage report tasks", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const rev = "e".repeat(40);
  const jobId = `agent-eval:${rev}:missing-case`;
  at.database.prepare("INSERT INTO agent_eval_runs (revision, started_at, case_count) VALUES (?, ?, 1)").run(rev, NOW);
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'agent_eval_case', ?, 'enqueued', 0, ?, ?)").run(jobId, jobId, JSON.stringify({ revision: rev, caseId: "missing-case" }), NOW, NOW);

  const env: Env = {
    ...makeEnv(at.env.DB),
    ...at.env,
    AGENT_EVAL_SECRET: SECRET,
    RELEASE_ID: rev,
    AGENT_USAGE_REPORT: "on",
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  const tracker = trackAllStores(t);
  let acked = 0;
  let retried = 0;

  await consumeJobs({ messages: [{ body: { id: jobId }, ack() { acked += 1; }, retry() { retried += 1; } }] }, env, at.transport);
  assert.equal(acked, 1);
  assert.equal(retried, 0);
  tracker.assertAllReleased();

  tracker.reset();
  await worker.scheduled({ scheduledTime: Date.parse(NOW) }, env);

  tracker.assertAllReleased();
});
