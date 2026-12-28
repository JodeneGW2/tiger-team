import { workerEnv } from "./scheduled-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { signRunToken } from "@tiger/core/run-token";
import * as Exit from "effect/Exit";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { signCommandId } from "../src/command-context.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { handleRequest, type Env } from "../src/index.ts";
import {
  handleReviewCommand,
  prepareReviewComponent,
  queueTrialOutcome,
  runReviewCommandMaintenance,
  type ReviewCommandEnv,
} from "../src/review-commands.ts";
import * as reviewDomain from "../src/domain/review-commands.ts";
import { botStoresLayer } from "../src/stores/layers.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, withDeferredTestLayer, withTestStores, type WithDb, runPrepared, runWithStores } from "./run-effect.ts";

const NOW = "2026-09-18T12:00:00.000Z";

const LATER = "2026-09-20T05:00:00.000Z";

const SYS = { member_id: "review-automation" } as const;


const REC = { member_id: "recruiter" } as const;

function seed(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.exec(`
    INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
      ('gm', 'GM', 'gm', '[]', '${NOW}'),
      ('recruiter', 'Rec', 'officer', '["recruitment"]', '${NOW}'),
      ('officer', 'Off', 'officer', '[]', '${NOW}'),
      ('trial', 'Trial', 'trial', '[]', '${NOW}'),
      ('trial2', 'Trial2', 'trial', '[]', '${NOW}');
    INSERT INTO raids (starts_at, ends_at, instance, size, status, discord_thread) VALUES
      ('2026-09-20T01:00:00.000Z', '2026-09-20T03:00:00.000Z', 'Hyjal Summit', 20, 'done', '500000000000000001');
    INSERT INTO applications (discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, thread_id) VALUES
      ('trial', 'trial', '{}', 'f', 'fallback', 'v', 'accepted', '${NOW}', '700000000000000009');
  `);
}

function makeEnv(d1: D1Database, sent: string[] = []): Env {
  return {
    ...workerEnv(d1, sent),
    DISCORD_INVITE_URL: "https://discord.gg/test",
    DISCORD_MENTION_HOOK_SECRET: "synthetic-mention-secret",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "400000000000000001",
    DISCORD_RAIDER_ROLE_ID: "400000000000000002",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000004",
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000005",
  };
}

test("U18 TrialStore facade and review commands run", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  seed(database);
  const c = countD1(d1);
  const tracker = trackAllStores(t);

  await withTestStores(c, async stores => {


    const opened = await c.measure(() => runWithStores(stores, reviewDomain.openTrialReview(REC, { targetId: "trial", now: NOW })));

    if (opened.value.outcome !== "opened") assert.fail("expected opened");
    const rid = opened.value.review.id;

    await runWithStores(stores, reviewDomain.openTrialReview(REC, { targetId: "trial", now: NOW }));
    assert.deepEqual((await c.measure(() => runWithStores(stores, reviewDomain.openTrialReview(REC, { targetId: "", now: NOW })))).counts, { statements: 0, batches: 0 });
    await runWithStores(stores, reviewDomain.createTrialScoreAction(REC, { reviewId: rid, reference: "score-ref-1", now: NOW }));
    await runWithStores(stores, reviewDomain.createTrialScoreAction(REC, { reviewId: rid, reference: "score-ref-1", now: NOW }));
    await runWithStores(stores, reviewDomain.getTrialScoreAction(REC, { reference: "score-ref-1", now: NOW }));
    await runWithStores(stores, reviewDomain.saveTrialScore(REC, { reviewId: rid, reference: "score-ref-1", preparation: 3, execution: 3, communication: 3, reliability: 3, rationale: "solid", now: NOW }));
    await runWithStores(stores, reviewDomain.setTrialThread(REC, { reviewId: rid, threadId: "800000000000000001", now: NOW }));
    await runWithStores(stores, reviewDomain.getTrialReview(REC, rid));
    await runWithStores(stores, reviewDomain.createTrialDecisionAction(REC, { reviewId: rid, reference: "dec-ref-1", decision: "raider", now: NOW }));
    await runWithStores(stores, reviewDomain.getTrialDecisionAction(REC, { reference: "dec-ref-1", now: NOW }));
    await runWithStores(stores, reviewDomain.decideTrial(REC, { reviewId: rid, reference: "dec-ref-1", decision: "raider", now: NOW }));
    await runWithStores(stores, reviewDomain.listPendingDecisionDeliveries(SYS, { limit: 10, now: NOW }));
    await runWithStores(stores, reviewDomain.getPendingDecisionDelivery(SYS, { reviewId: rid }));
    await runWithStores(stores, reviewDomain.readDecisionNoticeRef(SYS, rid));
    await runWithStores(stores, reviewDomain.recordDecisionNoticeFailure(SYS, { reviewId: rid, now: NOW }));
    await runWithStores(stores, reviewDomain.recordDecisionNoticeAlert(SYS, { reviewId: rid, key: "k-notice-1", line: "notice failed", now: NOW }));
    await runWithStores(stores, reviewDomain.saveDecisionNoticeRef(SYS, { reviewId: rid, receiptRef: "msg-1", now: NOW }));
    await runWithStores(stores, reviewDomain.saveDecisionNoticeRef(SYS, { reviewId: rid, receiptRef: "msg-1", now: NOW }));
    await runWithStores(stores, reviewDomain.markDecisionNoticeDelivered(SYS, { reviewId: rid, receiptRef: "msg-1", now: NOW }));
    await runWithStores(stores, reviewDomain.markDecisionOutcomeQueued(SYS, { reviewId: rid, now: NOW }));
    await runWithStores(stores, reviewDomain.listPendingRoleDeliveries(SYS, { limit: 10, now: NOW }));
    await runWithStores(stores, reviewDomain.checkRoleDelivery(SYS, { reviewId: rid, memberId: "trial", decision: "raider" }));

    for (let i = 0; i < 4; i += 1) {
      await runWithStores(stores, reviewDomain.recordRoleDeliveryFailure(SYS, { reviewId: rid, memberId: "trial", reason: "err", now: NOW }));
    }

    await runWithStores(stores, reviewDomain.recordRoleDeliveryFailure(SYS, { reviewId: rid, memberId: "trial", reason: "err", now: NOW }));
    await runWithStores(stores, reviewDomain.recordRoleDeliveryAlert(SYS, { reviewId: rid, memberId: "trial", key: "k-role-1", line: "role failed", now: NOW }));
    await runWithStores(stores, reviewDomain.markRoleDelivered(SYS, { reviewId: rid, memberId: "trial", now: NOW }));

    const opened2 = await runWithStores(stores, reviewDomain.openTrialReview(REC, { targetId: "trial2", now: NOW }));

    if (opened2.outcome !== "opened") assert.fail("expected opened2");
    await runWithStores(stores, reviewDomain.createTrialScoreAction(REC, { reviewId: opened2.review.id, reference: "score-ref-2", now: NOW }));
    await runWithStores(stores, reviewDomain.saveTrialScore(REC, { reviewId: opened2.review.id, reference: "score-ref-2", preparation: 3, execution: 3, communication: 3, reliability: 3, rationale: "ok", now: NOW }));
    await runWithStores(stores, reviewDomain.createTrialDecisionAction(REC, { reviewId: opened2.review.id, reference: "dec-ref-2", decision: "decline", now: NOW }));
    await runWithStores(stores, reviewDomain.decideTrial(REC, { reviewId: opened2.review.id, reference: "dec-ref-2", decision: "decline", now: NOW }));
    await runWithStores(stores, reviewDomain.stopRoleDelivery(SYS, { reviewId: opened2.review.id, memberId: "trial2", reason: "manual", now: NOW }));
    await runWithStores(stores, reviewDomain.markDecisionOutcomeQueued(SYS, { reviewId: opened2.review.id, now: NOW }));
  });

  tracker.assertAllReleased();

  const env: WithDb<ReviewCommandEnv> = {
    DB: c,
    FORM_SECRET: "secret-key-for-test",
    DISCORD_APPLICATION_ID: "app-1",
    DISCORD_GUILD_ID: "guild-1",
    DISCORD_BOT_TOKEN: "tok",
    DISCORD_OFFICERS_CHANNEL_ID: "off-ch",
    DISCORD_TRIAL_ROLE_ID: "role-trial",
    DISCORD_RAIDER_ROLE_ID: "role-raider",
    JOBS: { async send() {} },
  };

  const ctx = { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(async () => new Response("{}", { status: 200 }), createDiscordGlobalLimit()), now: LATER };

  await run(env, queueTrialOutcome(env, { id: 1, targetId: "trial", extensionNights: 0 }, "raider", NOW));

  tracker.reset();
  await run(env, runReviewCommandMaintenance(env, NOW, withDiscordGlobalLimit(ctx.transport, createDiscordGlobalLimit())));
  tracker.assertAllReleased();

  tracker.reset();
  assert.equal(Exit.isExit(handleReviewCommand({ id: "i0", actorId: "gm", token: "t", channelId: null, name: "ping", path: ["ping"], values: new Map(), users: {} }, ctx)), true);
  assert.equal(Exit.isExit(await prepareReviewComponent({ id: "c0", type: 3, actorId: "gm", token: "t", channelId: null, customId: "other:x", values: new Map(), selectedValues: [], messageId: null }, ctx)), true);

  assert.deepEqual((await c.measure(() => runPrepared(ctx.env, prepareReviewComponent({ id: "c1", type: 3, actorId: "gm", token: "t", channelId: null, customId: "tiger-team:command:review:score:bad", values: new Map(), selectedValues: [], messageId: null }, ctx)))).counts, { statements: 0, batches: 0 });
  const badScoreId = await signCommandId("review", "score", "score-ref-x", env.FORM_SECRET);
  assert.deepEqual((await c.measure(() => runPrepared(ctx.env, prepareReviewComponent({ id: "c2", type: 5, actorId: "gm", token: "t", channelId: null, customId: badScoreId, values: new Map([["preparation", "9"]]), selectedValues: [], messageId: null }, ctx)))).counts, { statements: 0, batches: 0 });
  tracker.assertAllReleased();
});

test("U18 preserves plain Error and RangeError, defers component runtime, shares parity tool and tick runtime", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  seed(database);
  const tracker = trackAllStores(t);

  const noBatch: D1Database = { prepare: query => d1.prepare(query) };

  await assert.rejects(
    () => run(noBatch, reviewDomain.recordRoleDeliveryAlert(SYS, { reviewId: 1, memberId: "trial", key: "k", line: "l", now: NOW })),
    error => Object.getPrototypeOf(error) === Error.prototype,
  );

  tracker.reset();
  const opened = await run(d1, reviewDomain.openTrialReview(REC, { targetId: "trial", now: NOW }));

  if (opened.outcome !== "opened") assert.fail("expected opened");
  const rid = opened.review.id;
  await run(d1, reviewDomain.createTrialScoreAction(REC, { reviewId: rid, reference: "score-defer-1", now: NOW }));
  await run(d1, reviewDomain.saveTrialScore(REC, { reviewId: rid, reference: "score-defer-1", preparation: 4, execution: 4, communication: 4, reliability: 4, rationale: "good", now: NOW }));
  await run(d1, reviewDomain.createTrialDecisionAction(REC, { reviewId: rid, reference: "dec-defer-1", decision: "raider", now: NOW }));
  const existingJobId = `raid-command:trial-outcome:${rid}:raider:0`;
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'discord_dm', '{}', 'created', 0, ?, ?)").run(existingJobId, existingJobId, NOW, NOW);

  const env = makeEnv(d1);
  const tasks: Promise<unknown>[] = [];
  const ctx = { env, context: { waitUntil(task: Promise<unknown>) { tasks.push(task); } }, transport: withDiscordGlobalLimit(async () => new Response("{}", { status: 200 }), createDiscordGlobalLimit()), now: NOW };
  const decideId = await signCommandId("review", "decide", "dec-defer-1", env.FORM_SECRET);

  tracker.reset();

  const res = await withDeferredTestLayer(() => botStoresLayer(ctx.env), ctx.context, async (getStores, scopedContext) =>
    runWithStores(getStores, await prepareReviewComponent({ id: "c-dec", type: 3, actorId: "recruiter", token: "t", channelId: null, customId: decideId, values: new Map(), selectedValues: [], messageId: null }, { ...ctx, context: scopedContext })));

  assert.ok(res !== null);
  assert.equal(tasks.length, 2);
  await Promise.all(tasks);
  assert.equal(database.prepare("SELECT decision_outcome_state FROM trial_reviews WHERE id = ?").get(rid)?.["decision_outcome_state"], "done");
  assert.equal(database.prepare("SELECT state FROM review_role_deliveries WHERE trial_review_id = ?").get(rid)?.["state"], "done");
  tracker.assertAllReleased();

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('900000000000000002', 'TrialThree', 'trial', '[]', ?)").run(NOW);
  const recSnow = "400000000000000031";
  database.prepare("INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Rec Snow', 'officer', '[\"recruitment\"]', ?)").run(recSnow, NOW);
  const trialRunId = "710000000000000055";
  const tokenSecret = env.FORM_SECRET;
  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Rec', '300000000000000004', 'open trial', ?, '2026-09-18')").run(trialRunId, recSnow, NOW);
  database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'k-trial', 'running', 'w1', '2026-09-18T13:00:00.000Z', ?)").run(trialRunId, NOW);
  const trialToken = await signRunToken(tokenSecret, { v: 1, run: trialRunId, requester: recSnow, channel: "300000000000000004", guild: env.DISCORD_GUILD_ID, dm: true, exp: Math.floor(Date.parse(NOW) / 1_000) + 300 });
  const toolEnv: Env = { ...env, AGENT_RUN_TOKEN_SECRET: tokenSecret };

  const toolFetch: typeof fetch = async input => {
    const url = String(input instanceof Request ? input.url : input);

    if (url.endsWith(`/guilds/${env.DISCORD_GUILD_ID}`)) return Response.json({ id: env.DISCORD_GUILD_ID, owner_id: recSnow });

    return Response.json({ id: "800000000000000055" });
  };

  tracker.reset();

  const openRes = await handleRequest(new Request("https://tigerteam.gg/agent-tools/write/open_trial_review", {
    method: "POST",
    headers: { Authorization: `Bearer ${trialToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ callId: "call-open-trial", arguments: JSON.stringify({ memberId: "900000000000000002" }) }),
  }), toolEnv, { waitUntil() {} }, undefined, toolFetch, () => new Date(NOW));

  assert.equal(openRes.status, 200);
  const out = await openRes.text();
  assert.ok(out.includes("opened") || out.includes("Trial"), out);

  tracker.assertAllReleased();

  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  seed(at.database);
  const schedOpen = await run(at.env.DB, reviewDomain.openTrialReview(REC, { targetId: "trial", now: NOW }));

  if (schedOpen.outcome !== "opened") assert.fail("expected schedOpen");
  const srid = schedOpen.review.id;
  await run(at.env.DB, reviewDomain.createTrialScoreAction(REC, { reviewId: srid, reference: "score-sched-1", now: NOW }));
  await run(at.env.DB, reviewDomain.saveTrialScore(REC, { reviewId: srid, reference: "score-sched-1", preparation: 4, execution: 4, communication: 4, reliability: 4, rationale: "good", now: NOW }));
  await run(at.env.DB, reviewDomain.createTrialDecisionAction(REC, { reviewId: srid, reference: "dec-sched-1", decision: "raider", now: NOW }));
  await run(at.env.DB, reviewDomain.decideTrial(REC, { reviewId: srid, reference: "dec-sched-1", decision: "raider", now: NOW }));
  const schedJobId = `raid-command:trial-outcome:${srid}:raider:0`;
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'discord_dm', '{}', 'created', 0, ?, ?)").run(schedJobId, schedJobId, NOW, NOW);

  const schedEnv: Env = {
    ...makeEnv(at.env.DB),
    ...at.env,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000005",
    DISCORD_RAIDER_ROLE_ID: "400000000000000002",
    DISCORD_TRIAL_ROLE_ID: "400000000000000001",
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: schedEnv.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  tracker.reset();

  await worker.scheduled({ scheduledTime: Date.parse(NOW) }, schedEnv);

  assert.equal(at.database.prepare("SELECT decision_outcome_state FROM trial_reviews WHERE id = ?").get(srid)?.["decision_outcome_state"], "done");
  assert.equal(at.database.prepare("SELECT state FROM review_role_deliveries WHERE trial_review_id = ?").get(srid)?.["state"], "done");
  tracker.assertAllReleased();
});
