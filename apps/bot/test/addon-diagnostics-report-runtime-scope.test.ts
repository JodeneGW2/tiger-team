import { workerEnv } from "./scheduled-env.ts";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import * as Exit from "effect/Exit";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { dispatchAddonReport, type AddonReportMessage } from "../src/addon-report.ts";
import { forwardAddonDiagnostics } from "../src/alert-webhook.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { recoverSentryIssues, SENTRY_JOB } from "../src/sentry-webhook.ts";
import { pendingDiagnosticSamples, recordDiagnostics } from "../src/domain/addon-diagnostics.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { run, withTestStores, runWithStores } from "./run-effect.ts";

const NOW = "2026-12-13T16:00:00.000Z";

const EARLIER = "2026-12-13T15:00:00.000Z";

const GUILD = "200000000000000001";

const REPORT_CHAN = "300000000000000009";

const GM = "400000000000000001";

const MEM = "400000000000000002";

const GONE = "400000000000000003";

const ALERT_SECRET = "synthetic-alert-secret-value-0123456789";

const SENTRY_SECRET = "synthetic-sentry-secret-value-0123456789";

const FIXER_URL = "https://fixer.example.invalid/synthetic-hook";

const SENTRY_DSN = "https://synthetickey@o1.ingest.sentry.invalid/42";

const DETAIL = { schema: 2 as const, category: "nil_index" as const, site: "loot_target_guid" as const, hits: 1, sessions: 1 };

function makeEnv(d1: D1Database): Env {
  return {
    ...workerEnv(d1),
    DISCORD_MENTION_HOOK_SECRET: "synthetic-mention-secret",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000004",
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000005",
    DISCORD_ADDON_REPORT_CHANNEL_ID: REPORT_CHAN,
    FORM_SECRET: "synthetic-form-secret-value-0123456789",
  };
}

function sentryRequest(body: string, key = SENTRY_SECRET, resource = "issue"): Request {
  const signature = createHmac("sha256", key).update(body).digest("hex");

  return new Request("https://bot.test/hooks/sentry", {
    method: "POST",
    headers: { "sentry-hook-resource": resource, "sentry-hook-signature": signature },
    body,
  });
}

function reportMessage(id: string, overrides: Partial<AddonReportMessage> = {}): AddonReportMessage {
  return {
    id,
    guild_id: GUILD,
    channel_id: REPORT_CHAN,
    content: "Loot frame fails to open after reload.",
    author: { id: MEM },
    ...overrides,
  };
}

test("U46 diagnostics, webhooks, and addon reports run, preserve plain Error, keep redaction, and open 0 or 1 runtime", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const outbound: string[] = [];

  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.body !== undefined) outbound.push(String(init.body));

    return new Response(null, { status: 200 });
  });

  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const tracker = trackAllStores(t);
  const env = makeEnv(d1);
  const ctx = { waitUntil(work: Promise<void>) { void work; } };
  const clock = () => new Date(NOW);

  database.prepare("INSERT INTO members (id, display_name, joined_at) VALUES (?, 'Mem', ?)").run(MEM, NOW);
  database.prepare("INSERT INTO members (id, display_name, joined_at, left_at) VALUES (?, 'Gone', ?, ?)").run(GONE, EARLIER, NOW);


  const batchBody = {
    reports: [
      { version: "0.14.10", code: "addon_action_failed" as const, context: "action" },
      { version: "0.14.10", code: "addon_action_failed" as const, context: "slash", detail: DETAIL },
    ],
    uploader: { kind: "member" as const, version: "1.0.0" },
  };

  await run(d1, recordDiagnostics(batchBody, NOW));
  tracker.assertAllReleased();
  tracker.reset();

  const samples = await run(d1, pendingDiagnosticSamples(8));
  assert.equal(samples.length, 1);
  tracker.assertAllReleased();
  tracker.reset();

  const idleForward = forwardAddonDiagnostics({});
  assert.equal(Exit.isExit(idleForward) && Exit.isSuccess(idleForward), true);
  assert.equal(tracker.opens, 0);

  const noBatch: D1Database = { prepare: query => d1.prepare(query) };
  await assert.rejects(
    () => run(noBatch, recordDiagnostics(batchBody, NOW)),
    error => error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === "D1 batch is required for the addon diagnostics",
  );
  tracker.assertAllReleased();
  tracker.reset();

  await assert.rejects(
    () => run(noBatch, forwardAddonDiagnostics({ INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL })),
    error => error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === "D1 batch is required for addon diagnostics",
  );
  tracker.assertAllReleased();
  tracker.reset();

  await run(d1, forwardAddonDiagnostics({ INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL }));
  tracker.assertAllReleased();
  tracker.reset();

  database.prepare("INSERT INTO addon_diagnostics (version, code, context, first_seen, last_seen, state) VALUES ('0.14.11', 'addon_action_failed', 'minimap', ?, ?, 'pending')").run(NOW, NOW);

  await run(d1, forwardAddonDiagnostics({ SENTRY_INCIDENTS_ENABLED: "true", SENTRY_DSN }));
  assert.equal(database.prepare("SELECT state FROM addon_diagnostics WHERE context = 'minimap'").get()?.state, "sent");
  assert.equal(database.prepare("SELECT state FROM addon_diagnostic_samples").get()?.state, "sent");
  tracker.assertAllReleased();
  tracker.reset();

  const alertEnv: Env = { ...env, ALERT_WEBHOOK_SECRET: ALERT_SECRET, ALERT_DM_USER_ID: GM };
  assert.equal((await handleRequest(new Request("https://bot.test/hooks/cloudflare-alert", { method: "POST" }), env, ctx, undefined, undefined, clock)).status, 404);
  assert.equal((await handleRequest(new Request("https://bot.test/hooks/cloudflare-alert", { method: "POST", headers: { "cf-webhook-auth": "wrong" }, body: "{}" }), alertEnv, ctx, undefined, undefined, clock)).status, 401);
  assert.equal((await handleRequest(new Request("https://bot.test/hooks/cloudflare-alert", { method: "POST", headers: { "cf-webhook-auth": ALERT_SECRET }, body: "{bad" }), alertEnv, ctx, undefined, undefined, clock)).status, 400);
  assert.equal(tracker.opens, 0);

  const alertRes = await handleRequest(new Request("https://bot.test/hooks/cloudflare-alert", {
    method: "POST",
    headers: { "cf-webhook-auth": ALERT_SECRET, "content-type": "application/json" },
    body: JSON.stringify({ name: "Alert", text: "Synthetic event" }),
  }), alertEnv, ctx, undefined, undefined, clock);

  assert.equal(alertRes.status, 200);
  tracker.assertAllReleased();
  tracker.reset();

  const sentryEnv: Env = { ...env, SENTRY_WEBHOOK_SECRET: SENTRY_SECRET, SENTRY_INCIDENTS_ENABLED: "true", INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL };
  const validIssue = JSON.stringify({ action: "created", data: { issue: { id: "901", project: { id: "4512593025761280", slug: "tiger-team-bot" }, status: "unresolved", lastSeen: NOW } } });
  const ignoredIssue = JSON.stringify({ action: "resolved", data: { issue: { id: "902", project: { id: "4512593025761280", slug: "tiger-team-bot" }, status: "resolved", lastSeen: NOW } } });

  assert.equal((await handleRequest(sentryRequest(validIssue), env, ctx, undefined, undefined, clock)).status, 404);
  assert.equal((await handleRequest(sentryRequest(validIssue, "wrong"), sentryEnv, ctx, undefined, undefined, clock)).status, 401);
  assert.equal((await handleRequest(sentryRequest(validIssue, SENTRY_SECRET, "comment"), sentryEnv, ctx, undefined, undefined, clock)).status, 204);
  assert.equal((await handleRequest(sentryRequest(ignoredIssue), sentryEnv, ctx, undefined, undefined, clock)).status, 204);
  assert.equal((await handleRequest(sentryRequest(validIssue), { ...sentryEnv, INCIDENT_FIXER_WEBHOOK_URL: "" }, ctx, undefined, undefined, clock)).status, 503);
  assert.equal(tracker.opens, 0);

  const sentryRes = await handleRequest(sentryRequest(validIssue), sentryEnv, ctx, undefined, undefined, clock);
  assert.equal(sentryRes.status, 202);
  tracker.assertAllReleased();
  tracker.reset();

  const reportEnv = { DB: d1, DISCORD_GUILD_ID: GUILD, DISCORD_ADDON_REPORT_CHANNEL_ID: REPORT_CHAN, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL };
  const botReport = dispatchAddonReport(reportMessage("500000000000000001", { author: { id: MEM, bot: true } }), reportEnv, NOW);
  assert.equal(Exit.isExit(botReport) && Exit.isSuccess(botReport) && botReport.value === "ignored", true);
  const blankReport = dispatchAddonReport(reportMessage("500000000000000002", { content: "   " }), reportEnv, NOW);
  assert.equal(Exit.isExit(blankReport) && Exit.isSuccess(blankReport) && blankReport.value === "ignored", true);
  assert.equal(tracker.opens, 0);

  const inactive = await run(reportEnv, dispatchAddonReport(reportMessage("500000000000000003", { author: { id: GONE } }), reportEnv, NOW));
  assert.equal(inactive, "ignored");
  tracker.assertAllReleased();
  tracker.reset();

  const validReport = await run(reportEnv, dispatchAddonReport(reportMessage("500000000000000004"), reportEnv, NOW));
  assert.equal(validReport, "done");
  tracker.assertAllReleased();
  tracker.reset();

  outbound.length = 0;

  const redacted = await run(d1, dispatchAddonReport(
    reportMessage("500000000000000005", {
      content: `See https://example.invalid/x or synthetic@example.invalid id 123456789012345 token=syntheticvalue ${"a".repeat(32)}`,
    }),
    { DISCORD_GUILD_ID: GUILD, DISCORD_ADDON_REPORT_CHANNEL_ID: REPORT_CHAN, SENTRY_INCIDENTS_ENABLED: "true", SENTRY_DSN },
    NOW,
  ));

  assert.equal(redacted, "done");
  const envelope = outbound.join("\n");
  assert.equal(envelope.includes(MEM), false);
  assert.equal(envelope.includes("example.invalid"), false);
  assert.equal(envelope.includes("synthetic@example.invalid"), false);
  assert.equal(envelope.includes("123456789012345"), false);
  assert.equal(envelope.includes("syntheticvalue"), false);
  assert.equal(envelope.includes("a".repeat(32)), false);
  tracker.assertAllReleased();
  tracker.reset();

  await withTestStores(d1, async stores => {
    await runWithStores(stores, forwardAddonDiagnostics({ INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL }));
    await runWithStores(stores, dispatchAddonReport(reportMessage("500000000000000004"), { ...reportEnv }, NOW));
  });
  tracker.assertAllReleased();
});

test("consumeJobs and worker.scheduled share one runtime with U46 Sentry issues and addon diagnostics", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const env: Env = {
    ...makeEnv(at.env.DB),
    ...at.env,
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
    SENTRY_INCIDENTS_ENABLED: "true",
    SENTRY_DSN,
    INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL,
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  const routedFetch = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);

    if (url.includes("sentry.invalid") || url.includes("fixer.example.invalid")) {
      return new Response(null, { status: 200 });
    }

    return routedFetch(input, init);
  };

  const deliverId = "sentry:tiger-team-bot:777:created";
  const recoverId = "sentry:tiger-team-bot:778:created";
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'enqueued', 0, ?, ?)").run(deliverId, deliverId, SENTRY_JOB, JSON.stringify({ project: "tiger-team-bot", issueId: "777", action: "created" }), NOW, NOW);
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'created', 0, ?, ?)").run(recoverId, recoverId, SENTRY_JOB, JSON.stringify({ project: "tiger-team-bot", issueId: "778", action: "created" }), EARLIER, EARLIER);
  at.database.prepare("INSERT INTO addon_diagnostics (version, code, context, first_seen, last_seen, state) VALUES ('0.14.12', 'addon_action_failed', 'action', ?, ?, 'pending')").run(EARLIER, EARLIER);

  const tracker = trackAllStores(t);
  let acked = 0;
  let retried = 0;
  await consumeJobs({ messages: [{ body: { id: deliverId }, ack() { acked += 1; }, retry() { retried += 1; } }] }, env, at.transport);
  assert.equal(acked, 1);
  assert.equal(retried, 0);
  tracker.assertAllReleased();

  tracker.reset();
  const recoverOnlyId = "sentry:tiger-team-bot:779:created";
  at.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'created', 0, ?, ?)").run(recoverOnlyId, recoverOnlyId, SENTRY_JOB, JSON.stringify({ project: "tiger-team-bot", issueId: "779", action: "created" }), EARLIER, EARLIER);
  await run(env, recoverSentryIssues(env, NOW));
  assert.equal(at.database.prepare("SELECT state FROM jobs WHERE id = ?").get(recoverOnlyId)?.state, "enqueued");
  tracker.assertAllReleased();

  tracker.reset();
  await worker.scheduled({ scheduledTime: Date.parse(NOW) }, env);

  assert.equal(at.database.prepare("SELECT state FROM addon_diagnostics WHERE version = '0.14.12'").get()?.state, "sent");
  tracker.assertAllReleased();
});
