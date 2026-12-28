import { workerEnv } from "./scheduled-env.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { runDecisionModel } from "@tiger/core/decision-model";
import { PRIMARY_TEXT_MODEL, recordModelUsage, reservePrimaryTextCall } from "@tiger/core/text-model";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { applicationStatsTool } from "../src/agent-application-stats.ts";
import { parseAwayText } from "../src/away-parser.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import { postFunnelReportNow } from "../src/funnel-command.ts";
import { FUNNEL_REPORT_KEY, postFunnelReport, readFunnelFacts, runFunnelReport } from "../src/funnel-report.ts";
import worker, { type Env } from "../src/index.ts";
import { generatePrepPlan } from "../src/prep-generation.ts";
import { modelUsagePort, runTextModelWithUsage } from "../src/domain/ai-budget.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { ModelUsageStore } from "../src/stores/model-usage-store.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { run, withTestStores, runPure } from "./run-effect.ts";
import { effectToolsIn } from "./bound-tools.ts";

const NOW = "2026-12-13T16:00:00.000Z";

const NEXT = "2026-12-16T16:00:00.000Z";

const OPTS = { gateway: { id: "g", skipCache: true, collectLog: false, metadata: { feature: "test" } } };

test("U15 AI usage and funnel entry points run and open at most 1 runtime per operation", async t => {
  t.mock.method(console, "warn", () => {});
  const aiDb = openMigratedDatabase();
  t.after(() => { aiDb.database.close(); });
  const c = countD1(aiDb.d1);
  const tracker = trackAllStores(t);

  const check = (opens = 1) => {
    tracker.assertOpens(opens, "AI and funnel runtime opens");
    tracker.reset();
  };

  const reservation = Effect.flatMap(ModelUsageStore, store => store.reserveAiRequest({ kind: "k", requestId: "r1", memberId: "m1", now: NOW, guildLimit: 10, memberLimit: 2 }))

  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal(await run(c, reservation), true);
    check();
  }

  assert.equal(await run(c, reservePrimaryTextCall(modelUsagePort, 50).pipe(Effect.mapError(cause => new D1Failed({ operation: "test", cause })))), true);
  check();

  await run(c, recordModelUsage(modelUsagePort, { usage: { prompt_tokens: 10, completion_tokens: 5 } }, "feat"));
  assert.deepEqual({ ...aiDb.database.prepare("SELECT input_tokens, output_tokens FROM ai_daily_usage WHERE feature = 'feat'").get() }, { input_tokens: 10, output_tokens: 5 });
  check();
  assert.deepEqual((await c.measure(() => run(c, recordModelUsage(modelUsagePort, { response: "ok" }, "feat")))).counts, { statements: 0, batches: 0 });
  check(0);

  const primary = await run(c, runTextModelWithUsage(
    { async run() { return { response: "ok", usage: { prompt_tokens: 3, completion_tokens: 2 } }; } },
    PRIMARY_TEXT_MODEL,
    { messages: [] },
    OPTS,
  ).pipe(Effect.mapError(cause => new D1Failed({ operation: "test", cause }))));

  assert.equal(primary?.model, PRIMARY_TEXT_MODEL);
  check();

  const fallback = await run(c, runTextModelWithUsage(
    {
      async run(model) {
        if (model === PRIMARY_TEXT_MODEL) throw new Error("429");

        return { response: "ok", usage: { prompt_tokens: 3, completion_tokens: 2 } };
      },
    },
    PRIMARY_TEXT_MODEL,
    { messages: [] },
    OPTS,
  ).pipe(Effect.mapError(cause => new D1Failed({ operation: "test", cause }))));

  assert.ok(fallback !== null && fallback.model !== PRIMARY_TEXT_MODEL);
  check();

  const decision = await run(c, runDecisionModel(
    { async run() { return { answers: {}, usage: { input_tokens: 4, output_tokens: 1 } }; } },
    "@cf/cloudflare/clef-flash",
    { state: "s", questions: {} },
    OPTS,
    modelUsagePort,
  ).pipe(Effect.mapError(cause => new D1Failed({ operation: "test", cause }))));

  assert.deepEqual(decision, { result: { answers: {} } });
  check();
  assert.deepEqual((await c.measure(() => run(c, runDecisionModel(
    { async run() { return { result: { answers: {} } }; } },
    "typesafe/jev",
    { state: "s", questions: {} },
    OPTS,
    modelUsagePort,
  ).pipe(Effect.mapError(cause => new D1Failed({ operation: "test", cause })))))).counts, { statements: 0, batches: 0 });
  check();

  const funnelDb = openMigratedDatabase();
  t.after(() => { funnelDb.database.close(); });
  const fc = countD1(funnelDb.d1);
  funnelDb.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('off', 'Off', 'officer', ?)").run(NOW);
  funnelDb.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('mem', 'Mem', 'raider', ?)").run(NOW);
  funnelDb.database.prepare("INSERT INTO application_drafts (token, answers, followup, followup_source, history_rev, revision, posting_version, created_at, updated_at, expires_at) VALUES ('d1', '{}', NULL, NULL, 0, 0, '2026-09-17', ?, ?, '2026-12-10T00:00:00.000Z')").run(NOW, NOW);
  funnelDb.database.prepare("INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, started_at) VALUES (1, 'u1', 'U1', ?, 'Q?', 'fallback', '2026-09-17', 'open', ?, ?)").run(JSON.stringify({ source: "reddit" }), NOW, NOW);
  funnelDb.database.prepare("INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, started_at) VALUES (2, 'u2', 'U2', ?, 'Q?', 'fallback', '2026-09-17', 'accepted', ?, ?)").run(JSON.stringify({ source: "discord" }), NOW, NOW);
  const fenv = { DB: fc, JOBS: { async send() {} }, DISCORD_BOT_LOG_CHANNEL_ID: "ch1" };

  assert.equal((await run(fc, readFunnelFacts(NOW))).window.submitted, 2);
  check();

  const skippedFunnel = runFunnelReport({ ...fenv, DISCORD_BOT_LOG_CHANNEL_ID: "" }, NOW);
  assert.ok(Exit.isExit(skippedFunnel));
  assert.deepEqual((await fc.measure(() => run(fenv, skippedFunnel))).counts, { statements: 0, batches: 0 });
  check(0);

  for (const at of [NOW, "2026-12-14T00:00:00.000Z", NEXT]) {
    assert.equal(await run(fenv, runFunnelReport(fenv, at)), null);
    check();
  }

  assert.equal(await run(fenv, postFunnelReport(fenv, NOW, "funnel-report:k1")), "funnel-report:k1");
  check();

  const skippedPost = postFunnelReport({ ...fenv, DISCORD_BOT_LOG_CHANNEL_ID: undefined }, NOW, "funnel-report:k2");
  assert.ok(Exit.isExit(skippedPost));
  assert.deepEqual((await fc.measure(() => run(fenv, skippedPost))).counts, { statements: 0, batches: 0 });
  check(0);

  assert.equal((await run(fenv, postFunnelReportNow(fenv, "mem", "m1", NOW))).posted, false);
  check();
  assert.equal((await run(fenv, postFunnelReportNow(fenv, "off", "m2", NOW))).posted, true);
  check();
  assert.deepEqual((await fc.measure(() => withTestStores(fc, async shared => runPure(effectToolsIn(shared, applicationStatsTool("off", NOW)).run("{\"bad\":1}"))))).counts, { statements: 0, batches: 0 });
  check();
  assert.match(await withTestStores(fc, async shared => runPure(effectToolsIn(shared, applicationStatsTool("mem", NOW)).run("{}"))), /Only current officers/u);
  check();
  assert.match(await withTestStores(fc, async shared => runPure(effectToolsIn(shared, applicationStatsTool("off", NOW)).run("{}"))), /Counts from the applications/u);
  check();
});

test("U15 AI wrappers share 1 runtime across reservation and model usage, and preserve plain Error without batch", async t => {
  const tracker = trackAllStores(t);
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const c = countD1(d1);

  const noAiAwayProgram = parseAwayText({ AI_GATEWAY_NAME: "g", AI_REVIEW_MODEL: PRIMARY_TEXT_MODEL }, {
    text: "next week",
    actorId: "m1",
    requestId: "a0",
    memberTimeZone: "America/Chicago",
    now: NOW,
  });

  assert.equal(Exit.isExit(noAiAwayProgram), true);
  const noAiAway = await c.measure(() => run(c, noAiAwayProgram));

  assert.equal(noAiAway.value.ok, false);
  assert.deepEqual(noAiAway.counts, { statements: 0, batches: 0 });
  tracker.assertOpens(0, "wrapper runtime opens");

  const okAway = await run(d1, parseAwayText({
    AI: { async run() { return { response: JSON.stringify({ from: "2026-12-20", to: "2026-12-21", reason_class: "work", ambiguous: false }), usage: { prompt_tokens: 5, completion_tokens: 5 } }; } },
    AI_GATEWAY_NAME: "g",
    AI_REVIEW_MODEL: PRIMARY_TEXT_MODEL,
  }, {
    text: "work trip",
    actorId: "m1",
    requestId: "a1",
    memberTimeZone: "America/Chicago",
    now: NOW,
  }));

  assert.equal(okAway.ok, true);
  tracker.assertOpens(1, "wrapper runtime opens");

  const noAiPrepProgram = generatePrepPlan({ AI: { async run() { return {}; } }, AI_GATEWAY_NAME: "g" }, { id: "p0", raidId: 1, actorId: "m1", now: NOW }, {
    raid: { id: 1, instance: "MC", title: "MC", starts_at: NOW, ends_at: NOW, status: "planned" },
    bosses: ["Lucifron"],
    absences: [],
    roster: [],
    sources: [{ title: "Guide", url: "https://example.org", text: "Dispel." }],
  });

  assert.ok(Exit.isExit(noAiPrepProgram));
  const noAiPrep = await c.measure(() => run(c, noAiPrepProgram));

  assert.equal(noAiPrep.value, null);
  assert.deepEqual(noAiPrep.counts, { statements: 0, batches: 0 });
  tracker.assertOpens(1, "wrapper runtime opens");

  database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')").run(FUNNEL_REPORT_KEY, JSON.stringify({ next_at: NOW }), NOW);
  const noBatch: D1Database = { prepare: query => d1.prepare(query) };
  await assert.rejects(
    () => run(noBatch, runFunnelReport({ JOBS: { async send() {} }, DISCORD_BOT_LOG_CHANNEL_ID: "ch1" }, NOW)),
    error => error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === "D1 batch is required for the funnel report",
  );
  tracker.assertOpens(2, "wrapper runtime opens");
});

test("worker.scheduled shares one tick runtime with a due funnel report", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const tickMs = Date.parse(NOW);
  at.database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')").run(FUNNEL_REPORT_KEY, JSON.stringify({ next_at: NOW }), NOW);

  const sent: string[] = [];

  const env: Env = {
    ...workerEnv(at.env.DB, sent),
    DISCORD_MENTION_HOOK_SECRET: "synthetic-mention-secret",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000004",
    ...at.env,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000005",
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  const tracker = trackAllStores(t);
  await worker.scheduled({ scheduledTime: tickMs }, env);
  tracker.assertOpens(1, "scheduled report");

  assert.equal(at.database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = ?").get(`funnel-report:${NOW}`)?.["n"], 1);
});
