import { sha256Hex } from "../src/sha256-hex.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { forwardAddonDiagnostics, prepareCloudflareAlert, type AlertEnv } from "../src/alert-webhook.ts";
import { dispatchAddonReport, type AddonReportMessage } from "../src/addon-report.ts";
import { incidentRoute, postIncident, type SentryRoute } from "../src/sentry-incident.ts";
import { run, type WithDb, runPrepared } from "./run-effect.ts";

const DSN = "https://publickey123@o1.ingest.example.invalid/4500";

const ENDPOINT = "https://o1.ingest.example.invalid/api/4500/envelope/";

const FIXER_URL = "https://fixer.example.invalid/synthetic-token";

const NOW = "2026-12-13T12:00:00.000Z";

const GUILD = "200000000000000001";

const CHANNEL = "300000000000000009";

const MEMBER = "400000000000000001";

const SECRET = "synthetic-alert-webhook-secret-0123456789";

const on = { SENTRY_INCIDENTS_ENABLED: "true", SENTRY_DSN: DSN, SENTRY_ENVIRONMENT: "production", SENTRY_RELEASE: "bot-1.2.3" };

const eventSchema = Schema.Struct({
  event_id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)),
  level: Schema.Literal("error"),
  message: Schema.String,
  fingerprint: Schema.Array(Schema.String),
  tags: Schema.Record(Schema.String, Schema.String),
  environment: Schema.optional(Schema.String),
  release: Schema.optional(Schema.String),
});

const decodeEvent = Schema.decodeUnknownSync(eventSchema);

const decodeEnvelopeHeader = Schema.decodeUnknownSync(Schema.Struct({ event_id: Schema.String }));

interface Sent {
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
  readonly event: typeof eventSchema.Type;
}

function network(t: TestContext, answer: (count: number) => Response = () => Response.json({ id: "x" })) {
  const sent: Sent[] = [];

  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init?.body);
    const lines = body.split("\n");

    sent.push({ url: String(url), headers: new Headers(init?.headers), body, event: decodeEvent(JSON.parse(lines[2] ?? "")) });

    return answer(sent.length);
  });

  return sent;
}

function sentryRoute(env: Parameters<typeof incidentRoute>[0]): SentryRoute {
  const route = incidentRoute(env);

  if (route?.kind !== "sentry") throw new Error("The route is not Sentry.");

  return route;
}

const sentry = sentryRoute(on);

test("an incident is one envelope with one event, a fixed fingerprint and an answer that counts", async t => {
  const sent = network(t);
  assert.equal(await postIncident(sentry, { kind: "quartermaster_addon", version: "0.14.10", code: "addon_action_failed", context: "raid_tools_tick@ClientAdapter.lua:2274" }), "sent");

  const [item] = sent;
  assert.ok(item);
  assert.equal(item.url, ENDPOINT);
  assert.equal(item.headers.get("content-type"), "application/x-sentry-envelope");
  assert.match(item.headers.get("x-sentry-auth") ?? "", /^Sentry sentry_version=7, sentry_client=\S+, sentry_key=publickey123$/u);

  const lines = item.body.split("\n");
  assert.equal(lines.length, 4, "header, item header, event and the final line break");
  assert.equal(lines[3], "");
  assert.equal(decodeEnvelopeHeader(JSON.parse(lines[0] ?? "")).event_id, item.event.event_id, "the envelope and the event name the same ID");
  assert.deepEqual(JSON.parse(lines[1] ?? ""), { type: "event", content_type: "application/json" });

  assert.deepEqual(item.event.fingerprint, ["quartermaster-addon", "0.14.10", "addon_action_failed", "raid_tools_tick@ClientAdapter.lua:2274"]);
  assert.equal(item.event.environment, "production");
  assert.equal(item.event.release, "tiger-team-quartermaster@0.14.10");

  assert.deepEqual(item.event.tags, {
    incident_source: "tiger-team-quartermaster",
    alert_type: "addon_diagnostics",
    addon_version: "0.14.10",
    addon_code: "addon_action_failed",
    addon_context: "raid_tools_tick@ClientAdapter.lua:2274",
  });

  await postIncident(sentry, { kind: "quartermaster_addon", version: "0.14.10", code: "addon_action_failed", context: "raid_tools_tick@ClientAdapter.lua:2274" });
  assert.equal(sent[1]?.event.event_id, item.event.event_id, "a repeated send is one event");
});

test("only HTTP 200 counts as sent, and every refusal keeps the retry rules of the old route", async t => {
  const answers = [200, 202, 204, 429, 408, 500, 503, 400, 401, 403, 404, 302];

  const sent = network(t, count => {
    const status = answers[count - 1];

    if (status === undefined) throw new TypeError("network down");

    return new Response(status === 204 ? null : "{}", { status, headers: status === 302 ? { location: "https://other.example.invalid/" } : {} });
  });

  t.mock.method(console, "warn", () => undefined);
  const incident = { kind: "discord_addon_report", reportKey: "a".repeat(24), report: "panel froze" } as const;
  const outcomes: string[] = [];

  for (let count = 0; count < answers.length; count += 1) outcomes.push(await postIncident(sentry, incident));
  assert.deepEqual(outcomes, ["sent", "stop", "stop", "retry", "unknown", "unknown", "unknown", "stop", "stop", "stop", "stop", "stop"]);
  assert.equal(sent.length, answers.length);

  assert.equal(await postIncident(sentry, incident), "unknown", "a network failure is retried");
});

test("the switch is the exact text true, and an unusable DSN never falls back to the old route", t => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });

  assert.deepEqual(incidentRoute({ INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, SENTRY_DSN: DSN }), { kind: "fixer", url: FIXER_URL }, "without the switch the old route stays");
  assert.deepEqual(incidentRoute({ INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, SENTRY_DSN: DSN, SENTRY_INCIDENTS_ENABLED: "TRUE" }), { kind: "fixer", url: FIXER_URL });
  assert.deepEqual(incidentRoute({ INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, SENTRY_DSN: DSN, SENTRY_INCIDENTS_ENABLED: "false" }), { kind: "fixer", url: FIXER_URL });
  assert.equal(incidentRoute({}), null);
  assert.deepEqual(warnings, []);

  const route = incidentRoute({ ...on, SENTRY_ENVIRONMENT: undefined, SENTRY_RELEASE: undefined });
  assert.deepEqual(route, { kind: "sentry", endpoint: ENDPOINT, key: "publickey123", environment: undefined, release: undefined });
  assert.equal(sentryRoute({ ...on, SENTRY_DSN: "https://key@sentry.example.invalid/proxy/prefix/77" }).endpoint, "https://sentry.example.invalid/proxy/prefix/api/77/envelope/");

  for (const dsn of [undefined, "", "not a url", "http://key@o1.ingest.example.invalid/4500", "https://o1.ingest.example.invalid/4500", "https://key@o1.ingest.example.invalid/", "https://key@o1.ingest.example.invalid/abc"]) {
    assert.equal(incidentRoute({ ...on, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, SENTRY_DSN: dsn }), null, String(dsn));
  }

  assert.equal(warnings.length, 7);
  assert.equal(warnings.every(line => line === JSON.stringify({ event: "sentry_incident_failed", code: "invalid_dsn" })), true, "the log names no DSN");
});

test("Quartermaster diagnostics become one Sentry issue each and never reach the old route", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const insert = database.prepare("INSERT INTO addon_diagnostics (version,code,context,first_seen,last_seen) VALUES (?,?,?,?,?)");
  insert.run("0.14.10", "addon_action_failed", "action", NOW, NOW);
  insert.run("0.14.10", "addon_action_failed", "raid_tools_tick@ClientAdapter.lua:2274", NOW, NOW);
  insert.run("0.14.9", "addon_action_failed", "OLD_EVENT", NOW, NOW);
  const sent = network(t, count => new Response("{}", { status: count === 2 ? 503 : 200 }));
  t.mock.method(console, "warn", () => undefined);

  const env = { DB: d1, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, ...on };
  const states = () => database.prepare("SELECT context, state FROM addon_diagnostics ORDER BY context").all().map(row => `${String(row.context)}:${String(row.state)}`);

  await run(env, forwardAddonDiagnostics(env));
  assert.equal(sent.length, 2, "the second send failed, so the batch stops there");
  assert.deepEqual(states(), ["OLD_EVENT:obsolete", "action:sent", "raid_tools_tick@ClientAdapter.lua:2274:pending"], "a report that Sentry took stays sent");

  await run(env, forwardAddonDiagnostics(env));
  assert.equal(sent.length, 3, "the next run sends only the one that is left");
  assert.deepEqual(states(), ["OLD_EVENT:obsolete", "action:sent", "raid_tools_tick@ClientAdapter.lua:2274:sent"]);

  assert.equal(sent.every(item => item.url === ENDPOINT), true, "the old route is never called");
  assert.deepEqual(sent.map(item => item.event.tags["addon_context"]), ["action", "raid_tools_tick@ClientAdapter.lua:2274", "raid_tools_tick@ClientAdapter.lua:2274"]);
  assert.deepEqual(sent.map(item => item.event.fingerprint[3]), ["action", "raid_tools_tick@ClientAdapter.lua:2274", "raid_tools_tick@ClientAdapter.lua:2274"]);

  await run(env, forwardAddonDiagnostics({ ...env, SENTRY_DSN: "https://bad" }));
  assert.equal(sent.length, 3, "an unusable DSN sends nothing, also with the fixer URL set");
});

function post(id: string, overrides: Partial<AddonReportMessage> = {}): AddonReportMessage {
  return { id, guild_id: GUILD, channel_id: CHANNEL, content: "The loot window is empty after a reload. <@400000000000000001> name@example.net https://private.example/abc 123456789012345678 token=Secretname", author: { id: MEMBER }, has_attachments: true, ...overrides };
}

test("a Discord report is one Sentry issue with its report key and cleaned text", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  database.prepare("INSERT INTO members(id, display_name, joined_at) VALUES (?, 'Member', ?)").run(MEMBER, NOW);

  const sent = network(t, count => new Response("{}", { status: Match.value(count).pipe(
    Match.when(1, () => 503),
    Match.when(2, () => 400),
    Match.orElse(() => 200),
  ) }));

  t.mock.method(console, "warn", () => undefined);

  const env = { DB: d1, DISCORD_GUILD_ID: GUILD, DISCORD_ADDON_REPORT_CHANNEL_ID: CHANNEL, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, ...on };
  const id = "500000000000000001";
  const key = (await sha256Hex(id)).slice(0, 24);

  assert.equal(await run(env, dispatchAddonReport(post(id), env, NOW)), "retry", "a refused send is tried again, and the old route is not used");
  assert.equal(database.prepare("SELECT state FROM addon_reports WHERE message_id = ?").get(id)?.state, "pending");
  assert.equal(await run(env, dispatchAddonReport(post(id), env, NOW)), "stopped", "a definite refusal stops that report");
  assert.equal(database.prepare("SELECT state FROM addon_reports WHERE message_id = ?").get(id)?.state, "failed");

  const other = "500000000000000002";
  const otherKey = (await sha256Hex(other)).slice(0, 24);
  assert.equal(await run(env, dispatchAddonReport(post(other), env, NOW)), "done");
  assert.equal(await run(env, dispatchAddonReport(post(other), env, NOW)), "done");
  assert.equal(sent.length, 3, "a repeated delivery sends nothing again");

  const [, , item] = sent;
  assert.ok(item);
  assert.equal(item.url, ENDPOINT);
  assert.deepEqual(item.event.fingerprint, ["discord-addon-report", otherKey]);
  assert.deepEqual(item.event.tags, { incident_source: "tiger-team-addon-report", alert_type: "addon_bug_report", report_key: otherKey });
  assert.equal(sent[0]?.event.tags["report_key"], key);
  assert.equal(sent.some(entry => entry.url !== ENDPOINT), false, "the fixer URL is never called");

  for (const entry of sent) {
    assert.ok(entry.body.includes("The loot window is empty after a reload."));

    for (const secret of [MEMBER, id, other, "Secretname", "name@example.net", "private.example", "123456789012345678", GUILD, CHANNEL]) assert.equal(entry.body.includes(secret), false, `no ${secret} in the event`);
  }
});

test("redaction cannot leave half an emoji in the Sentry report", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  database.prepare("INSERT INTO members(id, display_name, joined_at) VALUES (?, 'Member', ?)").run(MEMBER, NOW);
  const sent = network(t);
  const env = { DB: d1, DISCORD_GUILD_ID: GUILD, DISCORD_ADDON_REPORT_CHANNEL_ID: CHANNEL, ...on };
  const content = "token=a " + "a ".repeat(743) + "🐯";

  assert.equal(await run(env, dispatchAddonReport(post("500000000000000003", { content }), env, NOW)), "done");
  assert.ok(sent[0]?.body.includes("[credential]"));
  assert.equal(sent[0]?.body.includes("\\ud83d"), false);
});

test("a Discord report needs a usable DSN when Sentry is on", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  database.prepare("INSERT INTO members(id, display_name, joined_at) VALUES (?, 'Member', ?)").run(MEMBER, NOW);
  const sent = network(t);
  t.mock.method(console, "warn", () => undefined);

  const env = { DB: d1, DISCORD_GUILD_ID: GUILD, DISCORD_ADDON_REPORT_CHANNEL_ID: CHANNEL, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL };

  assert.equal(await run(env, dispatchAddonReport(post("500000000000000003"), { ...env, ...on, SENTRY_DSN: undefined }, NOW)), "ignored", "no DSN, no fall through to the fixer");
  assert.equal(await run(env, dispatchAddonReport(post("500000000000000004"), { ...env, ...on, SENTRY_DSN: "http://key@insecure.example.invalid/1" }, NOW)), "ignored");
  assert.equal(sent.length, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM addon_reports").get()?.n, 0);

});

test("with the switch off the reports keep the old route", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  database.prepare("INSERT INTO members(id, display_name, joined_at) VALUES (?, 'Member', ?)").run(MEMBER, NOW);
  const urls: string[] = [];

  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
    urls.push(String(url));

    return new Response(null, { status: 204 });
  });

  const env = { DB: d1, DISCORD_GUILD_ID: GUILD, DISCORD_ADDON_REPORT_CHANNEL_ID: CHANNEL, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, SENTRY_DSN: DSN, SENTRY_INCIDENTS_ENABLED: "false" };

  assert.equal(await run(env, dispatchAddonReport(post("500000000000000005"), env, NOW)), "done");
  assert.deepEqual(urls, [FIXER_URL]);
});

function alertRequest(body: string): Request {
  return new Request("https://tigerteam.gg/hooks/cloudflare-alert", { method: "POST", headers: { "cf-webhook-auth": SECRET }, body });
}

test("a Cloudflare alert still sends the DM and gives Sentry only its type and a delivery hash", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const jobs: string[] = [];
  const sent = network(t, count => new Response("{}", { status: count === 2 ? 503 : 200 }));
  t.mock.method(console, "warn", () => undefined);

  const env: WithDb<AlertEnv> = { DB: d1, JOBS: { async send(message) { jobs.push(message.id); } }, DISCORD_BOT_TOKEN: "synthetic-token", ALERT_WEBHOOK_SECRET: SECRET, ALERT_DM_USER_ID: "701000000000000001", INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, ...on };
  const text = "New issue in tiger-team: Health check: a job is stuck for Secretname";
  const body = JSON.stringify({ name: "tiger-team issues", text, alert_type: "workers_observability_real_time_issue" });

  assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest(body), env, NOW))).status, 200);
  assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest(body), env, NOW))).status, 503, "request a retry without a second DM");
  assert.equal(jobs.length, 1, "one DM for one delivery");

  const odd = JSON.stringify({ name: "odd", text, alert_type: "Has Free Text: Secretname" });
  assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest(odd), env, NOW))).status, 200);
  assert.equal((await runPrepared(env, prepareCloudflareAlert(alertRequest(JSON.stringify({ name: "no type" })), env, NOW))).status, 200);
  assert.equal(jobs.length, 3);

  assert.equal(sent.length, 4);
  assert.equal(sent.every(item => item.url === ENDPOINT), true, "the fixer URL is never called");
  assert.deepEqual(sent[0]?.event.fingerprint, ["cloudflare-alert", "workers_observability_real_time_issue", (await sha256Hex(body)).slice(0, 24)]);
  assert.deepEqual(sent[0]?.event.tags, { incident_source: "tiger-team-alert", alert_type: "workers_observability_real_time_issue" });
  assert.equal(sent[1]?.event.event_id, sent[0]?.event.event_id, "the same delivery is the same event");
  assert.deepEqual(sent[2]?.event.tags, { incident_source: "tiger-team-alert", alert_type: "unknown" }, "an alert type outside the fixed shape is not sent");
  assert.deepEqual(sent[3]?.event.fingerprint, ["cloudflare-alert", "unknown", (await sha256Hex(JSON.stringify({ name: "no type" }))).slice(0, 24)]);
  assert.notEqual(sent[2]?.event.event_id, sent[3]?.event.event_id);

  for (const entry of sent) {
    for (const secret of ["Secretname", "stuck", "tiger-team issues", SECRET]) assert.equal(entry.body.includes(secret), false, `no ${secret} in the event`);
  }
});
