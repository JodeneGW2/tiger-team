import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { forwardAddonDiagnostics, prepareCloudflareAlert, type AlertEnv } from "../src/alert-webhook.ts";
import { run, type WithDb, runPrepared } from "./run-effect.ts";

const SECRET = "synthetic-alert-webhook-secret-0123456789";

const GM = "701000000000000001";

const NOW = "2026-10-01T12:00:00.000Z";

const FIXER_URL = "https://fixer.example.invalid/synthetic-token";

const ALERT = JSON.stringify({
  name: "tiger-team issues",
  text: "New issue in tiger-team: Health check: a job is stuck",
  alert_type: "workers_observability_real_time_issue",
});

function alertRequest(secret: string | null, body = ALERT): Request {
  const headers = new Headers({ "content-type": "application/json" });

  if (secret !== null) headers.set("cf-webhook-auth", secret);

  return new Request("https://tigerteam.gg/hooks/cloudflare-alert", { method: "POST", headers, body });
}

test("a Cloudflare alert with the webhook secret becomes one DM to the GM", async (t) => {
  const forward = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const { database, d1 } = openMigratedDatabase();
  const sent: string[] = [];

  const env = {
    DB: d1,
    JOBS: { async send(message: { readonly id: string }) { sent.push(message.id); } },
    DISCORD_BOT_TOKEN: "synthetic-token",
    ALERT_WEBHOOK_SECRET: SECRET,
    ALERT_DM_USER_ID: GM,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000001",
  };

  assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest(null), env, NOW))).status, 401, "no secret, no DM");
  assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest("wrong-secret"), env, NOW))).status, 401);
  assert.deepEqual(sent, [], "refused requests create no delivery jobs");
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count, 0);

  assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest(SECRET), env, NOW))).status, 200);
  assert.equal(sent.length, 1, "the message goes out as a durable job");

  const payload = String(database.prepare("SELECT payload FROM jobs WHERE id = ?").get(sent[0] ?? "")?.payload ?? "");
  assert.match(payload, /tiger-team issues/u);
  assert.match(payload, /Health check: a job is stuck/u);

  assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest(SECRET), env, NOW))).status, 200);
  assert.equal(sent.length, 1, "Cloudflare retrying the same delivery sends no second DM");

  assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest(SECRET, "not json"), env, NOW))).status, 400);
  const { ALERT_WEBHOOK_SECRET: _secret, ...withoutSecret } = env;
  assert.equal((await runPrepared(withoutSecret, prepareCloudflareAlert(alertRequest(SECRET), withoutSecret, NOW))).status, 404, "a stage without the secret has no route");
  assert.equal(forward.mock.callCount(), 0);
  database.close();
});

test("only valid alerts reach the incident fixer after the GM job is queued", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const sent: string[] = [];
  const requests: Request[] = [];
  const queuedAtForward: number[] = [];
  let release = (): void => {};

  const reply = new Promise<Response>((resolve) => {
    release = () => { resolve(new Response(null, { status: 204 })); };
  });

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    queuedAtForward.push(sent.length);
    requests.push(new Request(input, init));

    return reply;
  });

  const env: WithDb<AlertEnv> = {
    DB: d1,
    JOBS: { async send(message) { sent.push(message.id); } },
    DISCORD_BOT_TOKEN: "synthetic-token",
    ALERT_WEBHOOK_SECRET: SECRET,
    ALERT_DM_USER_ID: GM,
    INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL,
  };

  const work: Promise<void>[] = [];
  const waitUntil = (task: Promise<void>) => { work.push(task); };

  assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest("wrong-secret"), env, NOW, waitUntil))).status, 401);
  assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest(SECRET, "not json"), env, NOW, waitUntil))).status, 400);
  assert.equal(requests.length, 0);

  const body = JSON.stringify({ name: "N".repeat(151), text: "T".repeat(1_701), alert_type: "A".repeat(81) });
  const response = await runPrepared(env, prepareCloudflareAlert(alertRequest(SECRET, body), env, NOW, waitUntil));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(queuedAtForward, [1]);
  assert.equal(work.length, 1);

  const [forward] = requests;
  assert.ok(forward);
  assert.equal(forward.url, FIXER_URL);
  assert.equal(forward.method, "POST");
  assert.equal(forward.headers.get("content-type"), "application/json");
  assert.deepEqual(await forward.json(), {
    source: "tiger-team-alert",
    name: "N".repeat(150),
    text: "T".repeat(1_700),
    alert_type: "A".repeat(80),
  });

  release();
  await Promise.all(work);
});

test("incident fixer HTTP errors and timeouts still return success and queue the GM job", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const sent: string[] = [];

  const env: WithDb<AlertEnv> = {
    DB: d1,
    JOBS: { async send(message) { sent.push(message.id); } },
    DISCORD_BOT_TOKEN: "synthetic-token",
    ALERT_WEBHOOK_SECRET: SECRET,
    ALERT_DM_USER_ID: GM,
    INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL,
  };

  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });

  const timeouts: number[] = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    timeouts.push(milliseconds);

    return AbortSignal.abort(new DOMException(FIXER_URL, "TimeoutError"));
  });

  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);

    if (requests.length === 1) return new Response(null, { status: 503 });
    request.signal.throwIfAborted();

    return new Response(null, { status: 204 });
  });

  for (const body of [ALERT, JSON.stringify({ name: "Timeout alert" })]) {
    const response = await runPrepared(env, prepareCloudflareAlert(alertRequest(SECRET, body), env, NOW));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  }

  assert.equal(sent.length, 2);
  assert.deepEqual(timeouts, [5_000, 5_000]);
  const [, timedOut] = requests;
  assert.ok(timedOut);
  assert.deepEqual(await timedOut.json(), { source: "tiger-team-alert", name: "Timeout alert", text: "", alert_type: null });
  assert.deepEqual(warnings, [
    JSON.stringify({ event: "incident_fixer_forward_failed", status: 503 }),
    JSON.stringify({ event: "incident_fixer_forward_failed", code: "request_failed" }),
  ]);
});

test("a very long title, text and type still fit one Discord message", async () => {
  const { database, d1 } = openMigratedDatabase();
  const sent: string[] = [];
  const env = { DB: d1, JOBS: { async send(message: { readonly id: string }) { sent.push(message.id); } }, DISCORD_BOT_TOKEN: "synthetic-token", ALERT_WEBHOOK_SECRET: SECRET, ALERT_DM_USER_ID: GM };
  const long = JSON.stringify({ name: "N".repeat(5_000), text: "T".repeat(5_000), alert_type: "A".repeat(5_000) });
  const emoji = JSON.stringify({ name: "😀".repeat(3_000), text: "😀".repeat(3_000), alert_type: "😀".repeat(3_000) });

  for (const body of [long, emoji]) {
    assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest(SECRET, body), env, NOW))).status, 200);
  }

  const rows = database.prepare("SELECT payload FROM jobs").all();
  assert.equal(rows.length, 2);

  for (const row of rows) {
    const content = Schema.decodeUnknownSync(Schema.Struct({ message: Schema.Struct({ content: Schema.String }) }))(JSON.parse(String(row.payload))).message.content;
    assert.ok(content.length <= 2_000, `content has ${content.length} characters`);
    assert.match(content, /^\*\*[N😀]+\*\*\n[T😀]+\n-# [A😀]+$/u, "all three parts stay in the message");
    assert.doesNotMatch(content, /[\ud800-\udbff](?![\udc00-\udfff])/u, "no character is cut in half");
  }

  database.close();
});

test("Quartermaster sends only the validated report to T3 and retries a failed delivery", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const env = { DB: d1, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL };
  const report = { version: "0.14.10", code: "addon_action_failed", context: "raid_tools_tick@ClientAdapter.lua:2274" };
  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init));

    return new Response(null, { status: requests.length === 1 ? 503 : 202 });
  });
  await run(env, forwardAddonDiagnostics(env));
  database.prepare("INSERT INTO addon_diagnostics (version,code,context,first_seen,last_seen) VALUES (?,?,?,?,?)")
    .run(report.version, report.code, report.context, NOW, NOW);
  await run(d1, forwardAddonDiagnostics({}));
  assert.equal(requests.length, 0);
  await run(env, forwardAddonDiagnostics(env));
  assert.equal(database.prepare("SELECT state FROM addon_diagnostics").get()?.state, "pending");
  await run(env, forwardAddonDiagnostics(env));
  await run(env, forwardAddonDiagnostics(env));
  assert.equal(database.prepare("SELECT state FROM addon_diagnostics").get()?.state, "sent");
  assert.equal(requests.length, 2);
  const [first, second] = requests;
  assert.ok(first && second);
  assert.equal(first.redirect, "manual");

  const body = Schema.decodeUnknownSync(Schema.Struct({
    source: Schema.Literal("tiger-team-quartermaster"),
    delivery_key: Schema.String,
    name: Schema.String.check(Schema.isPattern(/^Quartermaster-[a-f0-9]{24}$/u)),
    alert_type: Schema.Literal("addon_diagnostics"),
    text: Schema.String,
  }), strictFields)(await first.json());

  assert.equal(body.delivery_key, body.name);
  assert.equal(body.text, JSON.stringify([report]));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.text));
  assert.equal(body.name, `Quartermaster-${Buffer.from(digest).toString("hex").slice(0, 24)}`);
  assert.deepEqual(await second.json(), body);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count, 0);
});

test("an obsolete event cannot block later reports or reach the webhook", async t => {
  const { database, d1 } = openMigratedDatabase();
  const env = { DB: d1, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL };

  t.after(() => database.close());
  const insert = database.prepare("INSERT INTO addon_diagnostics (version,code,context,first_seen,last_seen) VALUES (?,?,?,?,?)");

  insert.run("0.14.9", "addon_action_failed", "OLD_EVENT", NOW, NOW);
  insert.run("0.14.9", "addon_action_failed", "action", NOW, NOW);
  const sent: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push(new Request(url, init));

    return new Response(null, { status: 202 });
  });
  await run(env, forwardAddonDiagnostics(env));
  assert.equal(sent.length, 1);
  assert.ok(sent[0]);
  assert.doesNotMatch(await sent[0].text(), /OLD_EVENT/u);
  assert.equal(database.prepare("SELECT state FROM addon_diagnostics WHERE context = 'OLD_EVENT'").get()?.state, "obsolete");
  assert.equal(database.prepare("SELECT state FROM addon_diagnostics WHERE context = 'action'").get()?.state, "sent");
});

test("a permanent automated issue triage refusal retires the full direct batch and lets the next report through", async t => {
  const { database, d1 } = openMigratedDatabase();
  const env = { DB: d1, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, SENTRY_INCIDENTS_ENABLED: "false" };

  t.after(() => database.close());
  const insert = database.prepare("INSERT INTO addon_diagnostics (version,code,context,first_seen,last_seen) VALUES (?,?,?,?,?)");

  for (let line = 1; line <= 9; line++) {
    insert.run("0.14.11", "addon_action_failed", `action@Main.lua:${line}`, NOW, NOW);
  }

  const statuses = [400, 202];
  const post = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: statuses.shift() ?? 500 }));

  await run(env, forwardAddonDiagnostics(env));
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM addon_diagnostics WHERE state = 'obsolete'").get()?.count, 8);
  await run(env, forwardAddonDiagnostics(env));
  await run(env, forwardAddonDiagnostics(env));
  assert.equal(post.mock.callCount(), 2);
  assert.equal(database.prepare("SELECT state FROM addon_diagnostics WHERE context = 'action@Main.lua:9'").get()?.state, "sent");
});
