import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import * as Exit from "effect/Exit";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { runBotLog } from "../src/bot-log.ts";
import { runJobId } from "../src/stores/run-store.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import { processDiscordAdminJob } from "../src/discord-admin.ts";
import { runHealthCheck } from "../src/health-check.ts";
import worker, { consumeJobs, handleRequest, settleExpiredJobs, type Env } from "../src/index.ts";
import { runOfficerDigest } from "../src/officer-digest.ts";
import * as Effect from "effect/Effect";
import { prepareSentryIssue, recoverSentryIssues } from "../src/sentry-webhook.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { fakePi, loopFixture, REQUEST as LOOP_REQUEST } from "./bot-loop-fixture.ts";
import { fixture as adminFixture, NOW as ADMIN_NOW, REQUEST as ADMIN_REQUEST } from "./discord-admin-fixture.ts";
import { scheduledEnv } from "./scheduled-env.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, withTestStores, runPrepared, runWithStores } from "./run-effect.ts";

function queueMessage(body: { readonly id: string }) {
  let acked = false;
  let retried = false;

  return {
    body,
    ack() { acked = true; },
    retry() { retried = true; },
    status() { return { acked, retried }; },
  };
}

const now = "2026-12-13T15:30:00.000Z";

const old = "2026-12-13T14:00:00.000Z";

function seedLog(database: ReturnType<typeof openMigratedDatabase>["database"], calls: number) {
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m1', 'Alpha', 'raider', ?)").run(old);
  database.prepare("INSERT INTO ai_fallback_hours (hour, reason, calls) VALUES ('2026-12-13T14', 'timeout', ?)").run(calls);
  database.prepare("INSERT INTO away_log_intents (action_id, member_id, from_date, to_date, reason_class, created_at) VALUES ('a1', 'm1', '2026-12-14', '2026-12-15', 'work', ?)").run(old);
}

test("a full scheduled tick runs the migrated tick stores", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const tickMs = Date.parse(now);

  seedLog(at.database, 2);
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('expired-1', 'expired-1', 'raid_reminder', '{\"raid_id\":1}', 'enqueued', ?, ?, ?)").run(MAX_JOB_ATTEMPTS, old, old);
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('failed-1', 'failed-1', 'raid_reminder', '{\"raid_id\":1}', 'failed', 1, ?, '2026-12-13T15:27:00.000Z')").run(old);

  const sent: string[] = [];
  const env = scheduledEnv(at, sent);
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  await worker.scheduled({ scheduledTime: tickMs }, env);

  assert.equal(sent.includes("raid-command:officer-digest:2026-12-13"), true);
  assert.equal(at.database.prepare("SELECT state FROM jobs WHERE id = 'expired-1'").get()?.["state"], "failed");
  assert.equal(at.database.prepare("SELECT COUNT(*) AS n FROM ai_fallback_hours").get()?.["n"], 0);
  assert.equal(at.database.prepare("SELECT COUNT(*) AS n FROM away_log_intents").get()?.["n"], 0);
});

test("all migrated scheduled tasks run when passed stores explicitly", async t => {
  const at = patchbotFixture();
  t.after(() => { at.close(); });
  t.mock.method(console, "error", () => {});

  seedLog(at.database, 1);
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('expired-m', 'expired-m', 'raid_reminder', '{\"raid_id\":1}', 'enqueued', ?, ?, ?)").run(MAX_JOB_ATTEMPTS, old, old);
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('failed-m', 'failed-m', 'raid_reminder', '{\"raid_id\":1}', 'failed', 1, ?, '2026-12-13T15:27:00.000Z')").run(old);
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('sentry-m', 'sentry-m', 'sentry_issue', '{}', 'created', 0, ?, ?)").run(old, old);

  const sent: string[] = [];
  const env: Env = { ...scheduledEnv(at, sent), SENTRY_INCIDENTS_ENABLED: "true", INCIDENT_FIXER_WEBHOOK_URL: "https://fixer.invalid/" };

  await withTestStores(env, async stores => {
    await runWithStores(stores, runOfficerDigest(env, now));
    await runWithStores(stores, runHealthCheck(now));
    await runWithStores(stores, recoverSentryIssues(env, now));
    await settleExpiredJobs(env, now, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()), stores);
    await runWithStores(stores, runBotLog(env, now));
  });

  const stateOf = (id: string) => at.database.prepare("SELECT state FROM jobs WHERE id = ?").get(id)?.["state"];

  assert.equal(stateOf("expired-m"), "failed");
  assert.equal(stateOf("sentry-m"), "enqueued");
  assert.ok(sent.includes("sentry-m"));
});

test("a one-minute scheduled tick opens at most one disposed runtime", async t => {
  const at = patchbotFixture();
  t.after(() => { at.close(); });
  t.mock.method(console, "warn", () => {});

  const env = scheduledEnv(at, []);
  const tracker = trackAllStores(t);

  await worker.scheduled({ scheduledTime: Date.parse("2026-12-13T15:31:00.000Z") }, env);

  assert.equal(tracker.runtimes.size <= 1, true);
  tracker.assertAllReleased();
});

test("consumeJobs handles a multi-message batch and tracks claimed attempts via callback", async t => {
  const at = patchbotFixture();
  t.after(() => { at.close(); });
  t.mock.method(console, "error", () => {});

  const now = new Date();
  const nowIso = now.toISOString();
  const starts = new Date(now.getTime() + 10 * 60_000).toISOString();
  const ends = new Date(now.getTime() + 130 * 60_000).toISOString();
  at.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, ?, ?, 'Test Raid', 20, 'planned')").run(starts, ends);
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('retired-1', 'retired-1', 'shadow_run', '{}', 'enqueued', 0, ?, ?)").run(nowIso, nowIso);
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('post-403', 'post-403', 'raid_reminder', '{\"raid_id\":1}', 'enqueued', 0, ?, ?)").run(nowIso, nowIso);
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('run-gone', 'run-gone', 'bot_request_run', '{\"message_id\":\"800000000000000011\"}', 'enqueued', 0, ?, ?)").run(nowIso, nowIso);

  const env = scheduledEnv(at, []);
  const transport: typeof fetch = async () => Response.json({ code: 50013 }, { status: 403 });

  const bad = queueMessage({ id: "" });
  await consumeJobs({ messages: [bad] }, env, transport);
  assert.deepEqual(bad.status(), { acked: true, retried: false });

  const m1 = queueMessage({ id: "retired-1" });
  const m2 = queueMessage({ id: "post-403" });
  const m3 = queueMessage({ id: "run-gone" });

  await consumeJobs({ messages: [m1, m2, m3] }, env, transport);

  assert.deepEqual(m1.status(), { acked: true, retried: false });
  assert.deepEqual(m2.status(), { acked: true, retried: false });
  assert.deepEqual(m3.status(), { acked: true, retried: false });
  assert.equal(at.database.prepare("SELECT state FROM jobs WHERE id = 'retired-1'").get()?.["state"], "done");
  assert.equal(at.database.prepare("SELECT state FROM jobs WHERE id = 'post-403'").get()?.["state"], "failed");
  assert.equal(at.database.prepare("SELECT state FROM jobs WHERE id = 'run-gone'").get()?.["state"], "done");
});

test("a queued bot answer delivery builds a prompt and posts the answer", async t => {
  const f = loopFixture();
  t.after(f.close);
  t.mock.method(console, "info", () => {});

  const pi = fakePi([], "Raids start Wednesday.");
  const queued: string[] = [];

  f.state.dedupeNonces = true;
  Object.assign(f.env, {
    JOBS: { async send(message: { readonly id: string }) { queued.push(message.id); } },
    PI_AGENT: pi.service,
  });

  await f.mention();
  assert.deepEqual(queued, [runJobId(LOOP_REQUEST)]);

  const message = queueMessage({ id: runJobId(LOOP_REQUEST) });

  await f.captured(() => consumeJobs({ messages: [message] }, f.env, f.transport));

  assert.deepEqual(message.status(), { acked: true, retried: false });
  assert.equal(f.state.posts.length, 1);
  assert.match(String(f.state.posts[0]?.body["content"]), /Raids start Wednesday/u);
});

test("receiveSentryIssue and recoverSentryIssues validate before they act", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const secret = "synthetic-signing-key";
  const now = "2026-12-13T09:11:12.000Z";
  const sent: string[] = [];

  const env = {
    DB: d1,
    SENTRY_WEBHOOK_SECRET: secret,
    SENTRY_INCIDENTS_ENABLED: "true",
    DISCORD_BOT_TOKEN: "synthetic",
    DISCORD_GUILD_ID: "900000000000000000",
    DISCORD_ADDON_REPORT_CHANNEL_ID: "123456789012345678",
    INCIDENT_FIXER_WEBHOOK_URL: "https://fixer.invalid/",
    JOBS: { async send(input: { readonly id: string }) { sent.push(input.id); } },
  };

  const signedRequest = (body: string, resource = "issue", key = secret): Request =>
    new Request("https://example.test/hooks/sentry", {
      method: "POST",
      body,
      headers: {
        "sentry-hook-resource": resource,
        "sentry-hook-signature": createHmac("sha256", key).update(body).digest("hex"),
      },
    });

  const payload = JSON.stringify({
    action: "created",
    data: {
      issue: {
        id: "345",
        project: { id: "4512593025761280", slug: "tiger-team-bot" },
        title: "synthetic issue",
        status: "unresolved",
        lastSeen: now,
      },
    },
  });

  const counted = countD1(d1);
  const at = patchbotFixture();
  t.after(() => at.close());
  const countedEnv: Env = { ...scheduledEnv(at, sent), ...env, DB: counted };
  const ctx = { waitUntil() {} };
  const clock = () => new Date(now);
  const badSig = await counted.measure(() => handleRequest(signedRequest(payload, "issue", "wrong-key"), countedEnv, ctx, undefined, fetch, clock));
  assert.equal(badSig.value.status, 401);
  assert.deepEqual(badSig.counts, { statements: 0, batches: 0 });
  const ignoredRes = await counted.measure(() => handleRequest(signedRequest(payload, "event_alert"), countedEnv, ctx, undefined, fetch, clock));
  assert.equal(ignoredRes.value.status, 204);
  assert.deepEqual(ignoredRes.counts, { statements: 0, batches: 0 });
  const unconfigured = await counted.measure(() => handleRequest(signedRequest(payload), { ...countedEnv, INCIDENT_FIXER_WEBHOOK_URL: "" }, ctx, undefined, fetch, clock));
  assert.equal(unconfigured.value.status, 503);
  assert.deepEqual(unconfigured.counts, { statements: 0, batches: 0 });

  assert.equal((await runPrepared(env, prepareSentryIssue(signedRequest(payload), env, now))).status, 202);
  assert.deepEqual(sent, ["sentry:tiger-team-bot:345:created"]);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'sentry:tiger-team-bot:345:created'").get()?.["state"], "enqueued");

  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('s-rec-1', 's-rec-1', 'sentry_issue', '{}', 'created', 0, ?, ?)").run(now, now);
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('s-rec-2', 's-rec-2', 'sentry_issue', '{}', 'created', 0, ?, ?)").run(now, now);

  await run(env, recoverSentryIssues(env, now));
  assert.deepEqual(sent.slice(1), ["s-rec-1", "s-rec-2"]);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id IN ('s-rec-1', 's-rec-2') AND state = 'enqueued'").get()?.["n"], 2);
});

test("standalone runBotLog, runHealthCheck, runOfficerDigest, and settleExpiredJobs complete", async t => {
  const { database, d1 } = openMigratedDatabase();
  const at = patchbotFixture();
  t.after(() => { database.close(); at.close(); });
  t.mock.method(console, "error", () => {});

  seedLog(database, 1);
  await run(d1, runBotLog({ DISCORD_BOT_LOG_CHANNEL_ID: "123", JOBS: { send: async () => {} } }, now));
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM away_log_intents").get()?.["n"], 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM ai_fallback_hours").get()?.["n"], 0);

  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('jf', 'kf', 'x', '{}', 'failed', 1, ?, '2026-12-13T15:28:00.000Z')").run(old);
  await run({ DB: d1 }, runHealthCheck(now));
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key LIKE 'health:%'").get()?.["n"], 1);

  const earlyDigest = runOfficerDigest({ DISCORD_BOT_LOG_CHANNEL_ID: "123", JOBS: { send: async () => {} } }, "2026-12-13T14:30:00.000Z");
  assert.equal(Exit.isExit(earlyDigest), true);
  assert.equal(await run(d1, earlyDigest), null);

  assert.equal(await run(d1, runOfficerDigest({ DISCORD_BOT_LOG_CHANNEL_ID: "123", JOBS: { send: async () => {} } }, now)), "raid-command:officer-digest:2026-12-13");

  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('exp', 'exp', 'raid_reminder', '{\"raid_id\":1}', 'enqueued', ?, ?, ?)").run(MAX_JOB_ATTEMPTS, old, old);
  const expiredEnv = scheduledEnv(at, []);
  await withTestStores(expiredEnv, stores => settleExpiredJobs(expiredEnv, now, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), stores));
  assert.equal(at.database.prepare("SELECT state FROM jobs WHERE id = 'exp'").get()?.["state"], "failed");
});

test("processDiscordAdminJob settles done jobs", async t => {
  const f = adminFixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });
  t.after(() => { f.close(); });
  await f.mention();

  const applyId = `discord-admin:${ADMIN_REQUEST}`;
  const logId = `discord-admin-log:${ADMIN_REQUEST}`;
  const controlsId = `discord-admin-controls:${ADMIN_REQUEST}`;

  f.database.prepare("UPDATE jobs SET state = 'done', finished_at = ? WHERE id = ?").run(ADMIN_NOW, applyId);
  f.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at, finished_at) VALUES (?, ?, 'discord_admin_log', '{}', 'done', 1, ?, ?, ?)").run(logId, logId, ADMIN_NOW, ADMIN_NOW, ADMIN_NOW);
  f.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at, finished_at) VALUES (?, ?, 'discord_admin_controls', '{}', 'done', 1, ?, ?, ?)").run(controlsId, controlsId, ADMIN_NOW, ADMIN_NOW, ADMIN_NOW);

  for (const id of [applyId, logId, controlsId]) {
    const row = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id })));
    assert.ok(row);
    assert.equal(await run(f.env, processDiscordAdminJob(row, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(ADMIN_NOW))), true);
  }
});
