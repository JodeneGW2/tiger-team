import { workerEnv } from "./scheduled-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import * as Exit from "effect/Exit";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import {
  prepareCheckApplicantJoined,
  createApplicationComponentId,
  prepareApplicationComponent,
  maintainApplicantAnswers,
  processApplicationJob,
  runApplicationMaintenance,
} from "../src/application-jobs.ts";
import { prepareApplicationRequest } from "../src/application.ts";
import { applicationSignatures } from "../src/application-security.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { beginOAuth, createDraft, getApplication, saveDraft, submitApplication } from "../src/domain/application.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { botOperationLayer } from "../src/operation-layer.ts";
import { createInteractionSigner, run, withDeferredTestLayer, runPrepared, runWithStores } from "./run-effect.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-12-13T16:00:00.000Z";

function makeEnv(d1: D1Database, sent: string[] = []): Env {
  return {
    ...workerEnv(d1, sent),
    DISCORD_INVITE_URL: "https://discord.gg/test",
    DISCORD_MENTION_HOOK_SECRET: "synthetic-mention-secret",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "400000000000000001",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000004",
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000005",
  };
}

test("U17 application jobs and HTTP routes run", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const c = countD1(d1);

  const env = {
    DB: c,
    DISCORD_BOT_TOKEN: "tok",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_CLIENT_SECRET: "sec",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "400000000000000001",
    DISCORD_INVITE_URL: "https://discord.gg/test",
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    FORM_SECRET: "synthetic-form-secret-at-least-32-chars",
    AI_GATEWAY_NAME: "local",
    JOBS: { async send() {} },
  };

  const noopFetch: typeof fetch = async () => new Response(JSON.stringify([]), { status: 200 });
  const cache = { async match() { return undefined; }, async put() {}, async delete() { return false; } };
  const tasks: Promise<unknown>[] = [];
  const ctx = { waitUntil(task: Promise<void>) { tasks.push(task); } };

  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(noopFetch, createDiscordGlobalLimit()), NOW));

  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(noopFetch, createDiscordGlobalLimit()), NOW));

  await run(env, processApplicationJob({ id: "missing", kind: "apply_created", payload: "{}", attempts: 0 }, env, withDiscordGlobalLimit(noopFetch, createDiscordGlobalLimit())));

  const wrongApp = await prepareApplicationComponent({
    id: "700000000000000025", application_id: "wrong", guild_id: env.DISCORD_GUILD_ID, channel_id: env.DISCORD_APPLICATIONS_CHANNEL_ID, token: "t", type: 3,
    member: { user: { id: "u1" } }, data: { custom_id: "bad" },
  }, env, ctx, withDiscordGlobalLimit(noopFetch, createDiscordGlobalLimit()));

  assert.equal(Exit.isExit(wrongApp), true);
  assert.deepEqual((await c.measure(() => run(env, wrongApp))).counts, { statements: 0, batches: 0 });

  const signer = await createInteractionSigner();
  const signedEnv: Env = { ...makeEnv(c), DISCORD_PUBLIC_KEY: signer.publicKey, FORM_SECRET: env.FORM_SECRET };

  const forgedRequest = await signer.sign({
    id: "810000000000000001",
    application_id: env.DISCORD_APPLICATION_ID,
    guild_id: env.DISCORD_GUILD_ID,
    channel_id: env.DISCORD_APPLICATIONS_CHANNEL_ID,
    token: "t",
    type: 3,
    member: { user: { id: "400000000000000001" } },
    data: { custom_id: "apply:view:999:deadbeef" },
  });

  const forgedResult = await c.measure(() => handleRequest(forgedRequest, signedEnv, ctx, cache, noopFetch, () => new Date(NOW)));
  assert.equal(forgedResult.value.status, 200);
  assert.deepEqual(forgedResult.counts, { statements: 0, batches: 0 });

  const customId = await createApplicationComponentId("view", 999, env.FORM_SECRET);

  await runPrepared(env, prepareApplicationComponent({
    id: "700000000000000026", application_id: env.DISCORD_APPLICATION_ID, guild_id: env.DISCORD_GUILD_ID, channel_id: env.DISCORD_APPLICATIONS_CHANNEL_ID, token: "t", type: 3,
    member: { user: { id: "u1" } }, data: { custom_id: customId },
  }, env, ctx, withDiscordGlobalLimit(noopFetch, createDiscordGlobalLimit())));

  const d = await run(d1, createDraft({ member_id: "sys" }, { token: "tok1", now: NOW, postingVersion: "2026-09-17" }));
  await run(d1, saveDraft({ member_id: "sys" }, { draft: { ...d, answers: { class: "mage" }, followup: "Q?", followup_source: "fallback" }, expectedRevision: 0, now: NOW }));
  await run(d1, beginOAuth({ member_id: "sys" }, { stateHash: "s1", token: "tok1", revision: 1, now: NOW, consent: true, lootPolicyAgreement: true, lootPolicyVersion: "0.5", addonAgreement: true }));
  const sub = await run(d1, submitApplication({ member_id: "sys" }, { token: "tok1", revision: 1, discordUserId: "u1", discordUsername: "U1", receiptToken: "r1", now: NOW }));
  assert.ok(sub !== null);
  const appId = sub.application.id;
  assert.ok(sub.jobId !== null);
  const jobId = sub.jobId;
  database.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(jobId);

  await run(env, processApplicationJob({ id: jobId, kind: "apply_created", payload: "{}", attempts: 0 }, env, withDiscordGlobalLimit(noopFetch, createDiscordGlobalLimit())));

  const openJoin = prepareCheckApplicantJoined(env, sub.application, withDiscordGlobalLimit(noopFetch, createDiscordGlobalLimit()), NOW);
  assert.equal(Exit.isExit(openJoin), true);
  assert.deepEqual((await c.measure(() => run(env, openJoin))).counts, { statements: 0, batches: 0 });

  database.prepare("UPDATE applications SET status = 'awaiting_join', card_id = 'c1' WHERE id = ?").run(appId);
  const awaiting = await run(d1, getApplication({ member_id: "sys" }, { id: appId }));
  assert.ok(awaiting !== null);

  await run(env, prepareCheckApplicantJoined(env, awaiting, withDiscordGlobalLimit(async () => new Response("{}", { status: 200 }), createDiscordGlobalLimit()), NOW));

  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(async () => new Response("{}", { status: 404 }), createDiscordGlobalLimit()), NOW));

  const nope = await prepareApplicationRequest(new Request("https://tigerteam.gg/nope"), env, ctx, cache, noopFetch, () => new Date(NOW));
  const badMethod = await prepareApplicationRequest(new Request("https://tigerteam.gg/apply", { method: "DELETE" }), env, ctx, cache, noopFetch, () => new Date(NOW));
  const health = await prepareApplicationRequest(new Request("https://tigerteam.gg/apply/health"), env, ctx, cache, noopFetch, () => new Date(NOW));
  assert.ok(Exit.isExit(nope));
  assert.ok(Exit.isExit(badMethod));
  assert.ok(Exit.isExit(health));
  assert.deepEqual((await c.measure(() => run(c, nope))).counts, { statements: 0, batches: 0 });
  assert.deepEqual((await c.measure(() => run(c, badMethod))).counts, { statements: 0, batches: 0 });
  assert.deepEqual((await c.measure(() => run(c, health))).counts, { statements: 0, batches: 0 });

  await withDeferredTestLayer(() => botOperationLayer({ DB: c }), ctx, async (active, scopedContext) => runWithStores(active, await prepareApplicationRequest(new Request("https://tigerteam.gg/apply"), env, scopedContext, cache, noopFetch, () => new Date(NOW))));

  await Promise.all(tasks);
});

test("handleRequest /apply/status with waitUntil joinCheck, consumeJobs, and worker.scheduled run", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const env = makeEnv(d1);
  const d = await run(d1, createDraft({ member_id: "sys" }, { token: "tok2", now: NOW, postingVersion: "2026-09-17" }));
  await run(d1, saveDraft({ member_id: "sys" }, { draft: { ...d, answers: { class: "mage" }, followup: "Q?", followup_source: "fallback" }, expectedRevision: 0, now: NOW }));
  await run(d1, beginOAuth({ member_id: "sys" }, { stateHash: "s2", token: "tok2", revision: 1, now: NOW, consent: true, lootPolicyAgreement: true, lootPolicyVersion: "0.5", addonAgreement: true }));
  const sub = await run(d1, submitApplication({ member_id: "sys" }, { token: "tok2", revision: 1, discordUserId: "u2", discordUsername: "U2", receiptToken: "r2", now: NOW }));
  assert.ok(sub !== null);
  const appId = sub.application.id;
  database.prepare("UPDATE applications SET status = 'awaiting_join', card_id = 'c2' WHERE id = ?").run(appId);
  const tasks: Promise<unknown>[] = [];
  const ctx = { waitUntil(task: Promise<unknown>) { tasks.push(task); } };
  const cache = { async match() { return undefined; }, async put() {}, async delete() { return false; } };

  const missingSent = await handleRequest(
    new Request("https://tigerteam.gg/apply/sent", { headers: { Cookie: "tt_draft=tok2" } }),
    env,
    ctx,
    cache,
    async () => new Response("{}", { status: 200 }),
    () => new Date(NOW),
  );

  assert.equal(missingSent.status, 303);
  await Promise.all(tasks);
  const statusSig = await applicationSignatures(env.FORM_SECRET).sign("status", String(appId));

  const statusResponse = await handleRequest(
    new Request(`https://tigerteam.gg/apply/status?t=${appId}.${statusSig}`),
    env,
    ctx,
    cache,
    async () => new Response("{}", { status: 200 }),
    () => new Date(NOW),
  );

  assert.equal(statusResponse.status, 200);
  await Promise.all(tasks);
  const refreshJobId = "job-refresh-1";
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, 'application:1:card-refresh:test', 'application_refresh_card', ?, 'created', 0, ?, ?)").run(refreshJobId, JSON.stringify({ application_id: appId }), NOW, NOW);

  let acked = 0;
  let retried = 0;

  await consumeJobs(
    { queue: "jobs", messages: [{ body: { id: refreshJobId }, ack() { acked += 1; }, retry() { retried += 1; } }] },
    env,
    async () => new Response("{}", { status: 200 }),
    ctx,
  );
  assert.equal(acked, 1);
  assert.equal(retried, 0);

  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  at.database.prepare("INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, card_id) VALUES (1, 'u3', 'U3', '{}', 'Q?', 'fallback', '2026-09-17', 'open', ?, 'c3')").run(NOW);

  const schedEnv: Env = {
    ...makeEnv(at.env.DB),
    ...at.env,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000005",
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: schedEnv.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  await worker.scheduled({ scheduledTime: Date.parse(NOW) }, schedEnv);

  assert.equal(at.database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE job_key = 'application:1:card-refresh:layout:no-scores'").get()?.["n"], 1);
});
