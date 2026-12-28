import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { parseAddonJson } from "../src/domain/addon-sync.ts";
import { type DiagnosticDetail, type DiagnosticsBody, parseDiagnosticsBody as parseBody, RAID_TOOLS_EVENTS, recordDiagnostics, reproductionKey } from "../src/domain/addon-diagnostics.ts";
import { openFixture, UPLOAD } from "./core/addon-fixture.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { prepareAddonRequest } from "../src/addon-api.ts";
import { forwardAddonDiagnostics } from "../src/alert-webhook.ts";
import { pruneBotHistory } from "../src/bot-history.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runPreparedAddon } from "./run-effect.ts";

const PATH = "/api/addon/diagnostics";

const NOW = "2026-12-13T12:00:00.000Z";

const ENDPOINT = "https://o1.ingest.example.invalid/api/4500/envelope/";

const FIXER_URL = "https://fixer.example.invalid/synthetic-token";

const SENTRY = { SENTRY_INCIDENTS_ENABLED: "true", SENTRY_DSN: "https://publickey123@o1.ingest.example.invalid/4500", SENTRY_ENVIRONMENT: "production", SENTRY_RELEASE: "bot-1.2.3" };

const DETAIL: DiagnosticDetail = {
  schema: 2, category: "nil_index", site: "claim_view", hits: 1, sessions: 1, trigger: "OnClick", stack: ["UI.lua:6050", "ClientAdapter.lua:2274", "Main.lua:100"],
  build: 58000, interface: 120000, combat: false, encounter: true, group: "raid", size: 25, role: "officer", lootMethod: "master", instance: "raid", panel: "loot",
  trail: [{ event: "LOOT_OPENED", ago: 30 }, { event: "OnClick", ago: 2 }], span: 40,
};

const QA = { seconds: 600, frames: 36_000, stalls: 2, frame_max_ms: 95, events: 1_200, slow_events: 3, slow_max_ms: 40, restricted: 0, messages_in: 10, messages_out: 100_000_000, memory_high_kb: 51_200 };

const filled = (value: number): typeof QA => ({
  seconds: value, frames: value, stalls: value, frame_max_ms: value, events: value, slow_events: value, slow_max_ms: value, restricted: value,
  messages_in: value, messages_out: value, memory_high_kb: value,
});

const base = { version: "0.14.10", code: "addon_action_failed" as const, context: "ui_callback@UI.lua:6050" };

const report = (detail: Partial<DiagnosticDetail> = {}, extra: Partial<typeof base> = {}) => ({ ...base, ...extra, detail: { ...DETAIL, ...detail } });

function parseDiagnosticsBody(body: Parameters<typeof JSON.stringify>[0]) {
  return parseBody(parseAddonJson(JSON.stringify(body)));
}

function parsed(...reports: readonly object[]): DiagnosticsBody {
  const body = parseDiagnosticsBody({ reports });

  if (body === null) throw new Error("The body is not valid.");

  return body;
}

test("only the fixed fields of the detail are kept, and an empty list is not one", () => {
  assert.ok(parseDiagnosticsBody({ reports: [report()], uploader: { kind: "member", version: "1.2.3" } }));
  assert.ok(parseDiagnosticsBody({ reports: [report({ stack: undefined, trail: undefined, trigger: undefined, size: 1, hits: 1_000_000, span: 31_536_000 })] }));

  const detail: readonly object[] = [
    { schema: 1 }, { schema: undefined }, { category: "secret" }, { site: "elsewhere" }, { hits: 0 }, { hits: 1_000_001 }, { hits: 1.5 }, { sessions: 0 }, { sessions: undefined },
    { trigger: "NOT_A_EVENT" }, { trigger: "ONCLICK" }, { stack: [] }, { stack: Array.from({ length: 7 }, () => "Main.lua:1") }, { stack: ["Evil.lua:5"] }, { stack: ["Main.lua:0"] },
    { stack: ["Main.lua"] }, { build: 0 }, { build: 100_000_000 }, { interface: 0 }, { combat: "yes" }, { combat: 1 }, { size: 3 }, { size: "25" }, { group: "guild" },
    { role: "gm" }, { lootMethod: "x" }, { instance: "x" }, { panel: "x" }, { trail: [] }, { trail: Array.from({ length: 9 }, () => ({ event: "OnClick", ago: 1 })) },
    { trail: [{ event: "OnClick", ago: 3_601 }] }, { trail: [{ event: "OnClick", ago: -1 }] }, { trail: [{ event: "Hello", ago: 1 }] }, { trail: [{ event: "OnClick", ago: 1, text: "x" }] },
    { span: -1 }, { span: 31_536_001 },
  ];

  for (const change of detail) assert.equal(parseDiagnosticsBody({ reports: [{ ...base, detail: { ...DETAIL, ...change } }] }), null, JSON.stringify(change));

  assert.equal(parseDiagnosticsBody({ reports: [{ ...base, detail: { ...DETAIL, error: "attempt to index a nil value" } }] }), null, "no raw error text");
  assert.equal(parseDiagnosticsBody({ reports: [{ ...report(), extra: 1 }] }), null);
  assert.equal(parseDiagnosticsBody({ reports: [report()], extra: 1 }), null);
  assert.equal(parseDiagnosticsBody({ reports: [report()], uploader: { kind: "guest", version: "1" } }), null);
  assert.equal(parseDiagnosticsBody({ reports: [report()], uploader: { kind: "member" } }), null);
  assert.equal(parseDiagnosticsBody({ reports: [report()], uploader: { kind: "member", version: "1", host: "pc" } }), null);
  assert.equal(parseDiagnosticsBody({ reports: [report()], uploader: { kind: "member", version: "PrivateName" } }), null);
});

test("every trigger of RaidTools is accepted, and the list is the one of the file", () => {
  const raidTools = readFileSync(new URL("../../../addon/TigerQuartermaster/RaidTools.lua", import.meta.url), "utf8");
  const registered = /for _, ev in ipairs\(\{([^}]*)\}\) do\s+if unit_events/u.exec(raidTools)?.[1] ?? "";
  const events = [...registered.matchAll(/"([A-Z_]+)"/gu)].map(match => match[1]);

  assert.ok(events.length > 20);
  assert.deepEqual([...RAID_TOOLS_EVENTS].sort(), events.sort());

  for (const trigger of [...RAID_TOOLS_EVENTS, "OnClick", "OnCheckButtonClicked", "loot", "other", "slash", "ADDON_LOADED"]) assert.ok(parseDiagnosticsBody({ reports: [report({ trigger })] }), trigger);
});

test("the Worker accepts each UI and Raid Tools script label", () => {
  for (const file of ["UI", "RaidTools"]) {
    const source = readFileSync(new URL(`../../../addon/TigerQuartermaster/${file}.lua`, import.meta.url), "utf8");
    const scripts = new Set([...source.matchAll(/"(?:SetScript|HookScript)",\s*"(On[A-Za-z]+)"/gu)].map(match => match[1]));

    assert.ok(scripts.size > 0);

    for (const trigger of scripts) assert.ok(parseDiagnosticsBody({ reports: [report({ trigger })] }), trigger);
  }
});

async function fixture() {
  const f = await openFixture();
  const env = { DB: f.d1, JOBS: { async send() {} } };
  const installer = await f.memberInstall("m1");
  const officerToken = await f.deviceToken("officer", UPLOAD, "Officer PC");

  const send = (text: string, key: string = installer.update_key, now = UPLOAD) => runPreparedAddon(env, prepareAddonRequest(
    new Request(`https://tigerteam.gg${PATH}`, { method: "POST", body: text, headers: new Headers({ "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", authorization: `Bearer ${key}` }) }), env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()),
  ));

  const samples = () => f.database.prepare("SELECT * FROM addon_diagnostic_samples ORDER BY id").all().map(row => ({ ...row }));

  return { f, installer, officerToken, send, samples };
}

test("a failed diagnostics-detail write logs only the service and failure class", async t => {
  const { f, send } = await fixture();
  t.after(() => f.database.close());
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => errors.push(line));
  f.database.exec("CREATE TRIGGER fail_write BEFORE INSERT ON addon_diagnostic_samples BEGIN SELECT RAISE(ABORT, 'private fixture text'); END");

  assert.equal((await send(JSON.stringify({ reports: [report()] })))?.status, 503);
  assert.equal(errors.length, 1);
  assert.match(errors.join(""), /addon_diagnostics_sync/u);
  assert.doesNotMatch(errors.join(""), /private fixture text/u);
});

test("a detail makes a sample of its own issue, not a row of the old table, and the credential decides the uploader kind", async t => {
  const { f, send, officerToken, samples } = await fixture();

  t.after(() => f.database.close());
  const member = await send(JSON.stringify({ reports: [report()], uploader: { kind: "member", version: "0.3.1" } }));

  assert.equal(member?.status, 200);
  assert.deepEqual(await member?.json(), { ok: true });
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_diagnostics").get()?.n, 0, "the old row is not used");
  const [row] = samples();

  assert.deepEqual({ ...row, detail: JSON.parse(String(row?.detail)) }, {
    id: 1, version: "0.14.10", category: "nil_index", operation: "claim_view", sample_key: String(row?.sample_key), reason: "shape", milestone: 1, context: base.context,
    detail: DETAIL, uploader_kind: "member", uploader_version: "0.3.1", created_at: UPLOAD, state: "pending",
  });

  assert.match(String(row?.sample_key), /^shape:[0-9a-f]{16}$/u);
  assert.equal((await send(JSON.stringify({ reports: [report({}, { context: "slash" })], uploader: { kind: "officer", version: "0.3.1" } })))?.status, 400, "a member key cannot say officer");
  assert.equal((await send(JSON.stringify({ reports: [report({}, { context: "slash" })], uploader: { kind: "member", version: "0.3.1" } }), officerToken))?.status, 400, "an officer token cannot say member");
  assert.equal((await send(JSON.stringify({ reports: [report({ site: "other" }, { context: "slash" })], uploader: { kind: "officer", version: "0.3.1" } }), officerToken))?.status, 200);
  assert.equal((await send(JSON.stringify({ reports: [report({ site: "startup" }, { context: "startup" })] }), officerToken))?.status, 200);
  assert.deepEqual(samples().map(item => [item.operation, item.uploader_kind, item.uploader_version]), [["claim_view", "member", "0.3.1"], ["slash", "officer", "0.3.1"], ["startup", "officer", null]]);
  assert.equal((await send(JSON.stringify({ reports: [report()] }), "0".repeat(64)))?.status, 401);
});

test("a report of schema 1 and a report with a detail can share a body, and each keeps its own place", async t => {
  const { f, send, samples } = await fixture();

  t.after(() => f.database.close());
  assert.equal((await send(JSON.stringify({ reports: [{ ...base }, report()] })))?.status, 200);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM addon_diagnostics").get()?.n, 1);
  assert.equal(samples().length, 1);
});

test("a body of eight reports keeps every sample with its own key, in the order of the reports, beside the rows of schema 1", async t => {
  const database = openMigratedDatabase();

  t.after(() => database.database.close());

  const reports = Array.from({ length: 8 }, (_, index) => (index === 2 || index === 5
    ? { ...base, context: index === 2 ? "slash" : "action" }
    : report({ site: "other", stack: [`Main.lua:${index + 1}`], hits: index + 1 }, { context: `action@Main.lua:${index + 1}` })));

  const body = parsed(...reports);

  await record(database, body, "member");
  const rows = sampleRows(database);
  const detailed = body.reports.flatMap(item => (item.detail === undefined ? [] : [item]));

  assert.deepEqual(rows.map(row => row["operation"]), detailed.map(item => item.context), "one sample for each detail, in the order of the reports");
  assert.deepEqual(rows.map(row => row["sample_key"]), await Promise.all(detailed.map(item => item.detail === undefined ? "" : reproductionKey(item.detail))), "each sample has the key of its own detail");
  assert.equal(new Set(rows.map(row => row["sample_key"])).size, 6);
  assert.deepEqual(database.database.prepare("SELECT context FROM addon_diagnostics ORDER BY context").all().map(row => row["context"]), ["action", "slash"]);
});

test("a body with a detail has 16 KB, and any other body keeps 2 KB", async t => {
  const { f, send, samples } = await fixture();

  t.after(() => f.database.close());
  const eight = Array.from({ length: 8 }, (_, index) => report({}, { version: `0.14.${index}`, context: `OnUpdate@UI.lua:${100 + index}` }));
  const text = JSON.stringify({ reports: eight, uploader: { kind: "member", version: "0.3.1" } });

  assert.ok(text.length > 2_048 && text.length < 16_384, String(text.length));
  assert.equal((await send(text))?.status, 200);
  assert.equal(samples().length, 8);
  assert.equal((await send(`${text}${" ".repeat(16_384)}`))?.status, 413);
  assert.equal((await send(JSON.stringify({ reports: [{ ...base }], pad: "x".repeat(3_000) })))?.status, 413, "a body of schema 1 with a big field");
  assert.equal((await send(`${JSON.stringify({ reports: [{ ...base }] })}${" ".repeat(2_048)}`))?.status, 413, "a body of schema 1 over 2048 bytes");
  assert.equal((await send(JSON.stringify({ reports: [{ ...base }] })))?.status, 200);
});

function sampleRows(db: ReturnType<typeof openMigratedDatabase>) {
  return db.database.prepare("SELECT * FROM addon_diagnostic_samples ORDER BY id").all().map(row => ({ ...row }));
}

test("a new shape and a new milestone make a sample, and a repeat, a copy or a bigger count alone makes none", async t => {
  const db = openMigratedDatabase();

  t.after(() => db.database.close());
  const samples = () => sampleRows(db);
  const post = (...reports: readonly object[]) => record(db, parsed(...reports));
  const keys = () => samples().map(row => String(row.sample_key).replace(/^shape:.*/u, "shape"));

  await post(report());
  await post(report());
  await post(report({ hits: 1, sessions: 1, span: 0, trail: [{ event: "LOOT_OPENED", ago: 100 }, { event: "OnClick", ago: 90 }] }));
  assert.deepEqual(keys(), ["shape"], "the same report, and the same shape with other times, add nothing");
  await post(report({ hits: 4, sessions: 4 }));
  assert.deepEqual(keys(), ["shape"], "4 hits is not a milestone");
  await post(report({ hits: 5, sessions: 2 }));
  await post(report({ hits: 5, sessions: 2 }));
  await post(report({ hits: 7, sessions: 3 }));
  assert.deepEqual(keys(), ["shape", "hits:5"], "a milestone is one sample, however often the count comes again");
  await post(report({ hits: 1_000, sessions: 9 }));
  await post(report({ hits: 999, sessions: 9 }));
  await post(report({ hits: 25, sessions: 9 }));
  assert.deepEqual(keys(), ["shape", "hits:5", "hits:100"], "a milestone that a sample passed is never made later");
  assert.deepEqual(samples().map(row => row.reason), ["shape", "milestone", "milestone"]);

  await post(report({ combat: true }));
  await post(report({ trail: [{ event: "OnClick", ago: 2 }] }));
  await post(report({ stack: ["Main.lua:100"] }));
  assert.equal(samples().length, 6, "a flag, a trail and a stack each make another shape");
  await post(report({}, { version: "0.14.11" }));
  await post(report({ category: "nil_call" }));
  await post(report({ site: "other" }, { context: "slash@Main.lua:2164" }), report({ site: "other" }, { context: "slash@Main.lua:2165" }), report({ site: "other" }, { context: "slash@Main.lua:2165" }));
  assert.deepEqual(samples().slice(6).map(row => [row.version, row.category, row.operation]), [
    ["0.14.11", "nil_index", "claim_view"], ["0.14.10", "nil_call", "claim_view"], ["0.14.10", "nil_index", "slash@Main.lua:2164"], ["0.14.10", "nil_index", "slash@Main.lua:2165"],
  ], "an issue is a version, a category and an operation, and the location only names an issue of the site other");
  assert.equal(db.database.prepare("SELECT COUNT(*) AS n FROM addon_diagnostics").get()?.n, 0);
});

test("an issue keeps at most 6 shapes and 4 milestones, and the table keeps at most 2000 samples", async t => {
  const db = openMigratedDatabase();

  t.after(() => db.database.close());
  const samples = () => sampleRows(db);

  for (let build = 1; build <= 8; build += 1) await record(db, parsed(report({ build })));
  assert.equal(samples().length, 6);

  for (const hits of [5, 25, 100, 1_000_000]) await record(db, parsed(report({ hits })));
  assert.deepEqual(samples().slice(6).map(row => row.sample_key), ["hits:5", "hits:25", "hits:100"], "a milestone is made when the shapes are used up");
  db.database.exec("DELETE FROM addon_diagnostic_samples");
  db.database.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO addon_diagnostic_samples (version, category, operation, sample_key, reason, milestone, context, detail, created_at)
    SELECT '0.1.' || i, 'unknown', 'startup', 'hits:1', 'milestone', 1, 'startup', '{}', '${UPLOAD}' FROM n`);
  await record(db, parsed(report()));
  assert.equal(samples().length, 2_000, "a full table drops a new sample");
});

test("history cleanup removes samples after 30 days", async t => {
  const { f, send, samples } = await fixture();

  t.after(() => f.database.close());
  await send(JSON.stringify({ reports: [report(), report({}, { version: "0.14.11" })] }));
  f.database.exec("UPDATE addon_diagnostic_samples SET created_at = '2020-01-01T00:00:00.000Z' WHERE version = '0.14.11'");
  await run(f.d1, pruneBotHistory(UPLOAD));
  assert.deepEqual(samples().map(row => row.version), ["0.14.10"]);
});

const eventSchema = looseStruct({
  event_id: Schema.String,
  fingerprint: Schema.Array(Schema.String),
  tags: Schema.Record(Schema.String, Schema.String),
  release: Schema.optional(Schema.String),
  exception: Schema.optional(Schema.Struct({ values: Schema.Array(looseStruct({ stacktrace: Schema.optional(Schema.Json) })) })),
});

interface Sent { readonly url: string; readonly event: typeof eventSchema.Type; readonly body: string }

function network(t: TestContext, answer: (count: number) => Response = () => Response.json({ id: "x" })): Sent[] {
  const sent: Sent[] = [];

  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init?.body);

    sent.push({ url: String(url), event: Schema.decodeUnknownSync(eventSchema)(JSON.parse(body.split("\n")[2] ?? "")), body });

    return answer(sent.length);
  });

  return sent;
}

function record(database: ReturnType<typeof openMigratedDatabase>, body: DiagnosticsBody, kind?: "member" | "officer") {
  return run(database.d1, recordDiagnostics(body, NOW, kind));
}

test("a sample is one Sentry event with the exception, the frames, the trail and the contexts of the addon", async t => {
  const db = openMigratedDatabase();
  t.after(() => db.database.close());
  const sent = network(t);

  await record(db, { ...parsed(report()), uploader: { kind: "officer", version: "0.3.1" } });
  await run(db.d1, forwardAddonDiagnostics({ INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, ...SENTRY }));
  assert.equal(sent.length, 1);
  const [item] = sent;
  assert.ok(item);
  assert.equal(item.url, ENDPOINT);
  const event = item.event;

  assert.deepEqual(event["fingerprint"], ["quartermaster-addon", "0.14.10", "nil_index", "claim_view"]);
  assert.equal(event["release"], "tiger-team-quartermaster@0.14.10", "the release is the addon, not the Worker");
  assert.equal(event["environment"], "production");
  assert.equal(event["timestamp"], NOW);
  assert.equal(event["level"], "error");
  assert.equal(event["message"], "Quartermaster addon nil_index 0.14.10 claim_view");

  assert.deepEqual(event["tags"], {
    incident_source: "tiger-team-quartermaster", alert_type: "addon_diagnostics", addon_version: "0.14.10", addon_code: "addon_action_failed", addon_context: base.context,
    addon_category: "nil_index", addon_site: "claim_view", addon_schema: "2", addon_sample: "shape", addon_trigger: "OnClick", addon_group: "raid", addon_role: "officer",
    addon_instance: "raid", uploader_kind: "officer",
  });

  assert.deepEqual(event["exception"], { values: [{
    type: "nil_index", value: "nil_index in claim_view", mechanism: { type: "generic", handled: true },
    stacktrace: { frames: [
      { filename: "Main.lua", lineno: 100, in_app: true }, { filename: "ClientAdapter.lua", lineno: 2274, in_app: true }, { filename: "UI.lua", lineno: 6050, in_app: true },
    ] },
  }] }, "the last frame is the newest, so the stack of the addon is turned around");

  assert.deepEqual(event["breadcrumbs"], { values: [
    { timestamp: "2026-12-13T11:59:30.000Z", type: "default", category: "addon.event", level: "info", message: "LOOT_OPENED" },
    { timestamp: "2026-12-13T11:59:58.000Z", type: "default", category: "addon.event", level: "info", message: "OnClick" },
  ] });

  assert.deepEqual(event["contexts"], {
    addon: { version: "0.14.10", build: 58000, interface: 120000 },
    occurrence: { schema: 2, sample: "shape", trigger: "OnClick", site: "claim_view", hits: 1, sessions: 1, span: 40 },
    state: { combat: false, encounter: true },
    group: { group: "raid", size: 25, role: "officer", lootMethod: "master", instance: "raid", panel: "loot" },
    uploader: { kind: "officer", version: "0.3.1" },
  });

  assert.equal(JSON.stringify(event).includes("bot-1.2.3"), false);
  assert.equal(db.database.prepare("SELECT state FROM addon_diagnostic_samples").get()?.state, "sent");
});

test("without a stack the frame comes from the context, and without a trail there are no breadcrumbs", async t => {
  const db = openMigratedDatabase();
  t.after(() => db.database.close());
  const sent = network(t);

  await record(db, parsed(report({ stack: undefined, trail: undefined, trigger: undefined, build: undefined, interface: undefined, combat: undefined, encounter: undefined }, { context: "OnUpdate@UI.lua:99999" })));
  await record(db, parsed(report({ stack: undefined, site: "other" }, { context: "slash" })));
  await run(db.d1, forwardAddonDiagnostics({ ...SENTRY, SENTRY_RELEASE: undefined }));
  const [located, plain] = sent.map(item => item.event);

  assert.deepEqual(located?.["exception"], { values: [{ type: "nil_index", value: "nil_index in claim_view", mechanism: { type: "generic", handled: true }, stacktrace: { frames: [{ filename: "UI.lua", lineno: 99_999, in_app: true }] } }] });
  assert.equal("breadcrumbs" in (located ?? {}), false);
  assert.deepEqual(located?.["contexts"], { addon: { version: "0.14.10" }, occurrence: { schema: 2, sample: "shape", site: "claim_view", hits: 1, sessions: 1, span: 40 }, state: {}, group: { group: "raid", size: 25, role: "officer", lootMethod: "master", instance: "raid", panel: "loot" } });
  assert.deepEqual(plain?.fingerprint, ["quartermaster-addon", "0.14.10", "nil_index", "slash"], "the location names the issue of the site other");
  assert.equal(plain?.exception?.values[0]?.stacktrace, undefined);
  assert.equal(located?.release, "tiger-team-quartermaster@0.14.10", "the addon release is set when the Worker has none");
  assert.equal(located?.tags["addon_trigger"], undefined);
});

test("event IDs follow the sample, so a resend is one event and each sample of an issue has its own", async t => {
  const db = openMigratedDatabase();
  t.after(() => db.database.close());
  const sent = network(t, count => new Response("{}", { status: count === 2 ? 503 : 200 }));
  t.mock.method(console, "warn", () => undefined);
  const env = { DB: db.d1, INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, ...SENTRY };

  await record(db, parsed(report()));
  await record(db, parsed(report({ hits: 25 })));
  await record(db, parsed(report({ combat: true })));
  await run(env, forwardAddonDiagnostics(env));
  assert.equal(sent.length, 2, "the second send failed, so the batch stops there");
  assert.deepEqual(db.database.prepare("SELECT state FROM addon_diagnostic_samples ORDER BY id").all().map(row => row.state), ["sent", "pending", "pending"]);

  await run(env, forwardAddonDiagnostics(env));
  assert.equal(sent.length, 4, "the next run sends the two that are left, and the one that Sentry took is not sent again");
  const ids = sent.map(item => item.event.event_id);

  assert.equal(ids[1], ids[2], "a retry of the same sample is the same event");
  assert.equal(new Set(ids).size, 3);
  assert.equal(sent.every(item => item.url === ENDPOINT), true, "the old route is never called");
  assert.deepEqual(sent.map(item => item.event.tags["addon_sample"]), ["shape", "hits", "hits", "shape"]);
  assert.deepEqual(new Set(sent.map(item => JSON.stringify(item.event.fingerprint))).size, 1, "all samples are one issue");

  await run(env, forwardAddonDiagnostics(env));
  assert.equal(sent.length, 4);
});

test("a report of schema 1 goes first with its old fingerprint, and the samples follow", async t => {
  const db = openMigratedDatabase();
  t.after(() => db.database.close());
  const sent = network(t);

  await record(db, parsed({ ...base }, report()));
  await run(db.d1, forwardAddonDiagnostics({ ...SENTRY }));
  assert.deepEqual(sent.map(item => item.event.fingerprint), [["quartermaster-addon", "0.14.10", "addon_action_failed", base.context], ["quartermaster-addon", "0.14.10", "nil_index", "claim_view"]]);
  assert.equal(sent[0]?.event.release, "tiger-team-quartermaster@0.14.10", "a plain report also belongs to the addon release");
  assert.equal("exception" in (sent[0]?.event ?? {}), false);
});

test("a failed report of schema 1 holds the samples back, and a Sentry failure never falls back to the old route", async t => {
  const db = openMigratedDatabase();
  t.after(() => db.database.close());
  const sent = network(t, () => new Response("{}", { status: 503 }));
  t.mock.method(console, "warn", () => undefined);

  await record(db, parsed({ ...base }, report()));
  await run(db.d1, forwardAddonDiagnostics({ INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL, ...SENTRY }));
  assert.equal(sent.length, 1);
  assert.equal(sent.every(item => item.url === ENDPOINT), true);
  assert.equal(db.database.prepare("SELECT state FROM addon_diagnostic_samples").get()?.state, "pending");
});

test("with the old route the samples wait, and a sample that the schema no longer knows is obsolete", async t => {
  const db = openMigratedDatabase();
  t.after(() => db.database.close());
  const sent = network(t);

  await record(db, parsed(report()));
  await run(db.d1, forwardAddonDiagnostics({ INCIDENT_FIXER_WEBHOOK_URL: FIXER_URL }));
  assert.equal(sent.length, 0, "no sample reaches the old webhook");
  assert.equal(db.database.prepare("SELECT state FROM addon_diagnostic_samples").get()?.state, "pending");

  db.database.prepare("UPDATE addon_diagnostic_samples SET detail = ?").run(JSON.stringify({ ...DETAIL, stack: ["Gone.lua:1"] }));
  await run(db.d1, forwardAddonDiagnostics({ ...SENTRY }));
  assert.equal(sent.length, 0);
  assert.equal(db.database.prepare("SELECT state FROM addon_diagnostic_samples").get()?.state, "obsolete");
});

test("no sample event holds a person, a device or text", async t => {
  const db = openMigratedDatabase();
  t.after(() => db.database.close());
  const sent = network(t);

  await record(db, parsed(report()), "officer");
  await run(db.d1, forwardAddonDiagnostics({ ...SENTRY }));
  const keys = Object.keys(sent[0]?.event ?? {}).sort();

  assert.deepEqual(keys, ["breadcrumbs", "contexts", "environment", "event_id", "exception", "fingerprint", "level", "logger", "message", "platform", "release", "sdk", "tags", "timestamp"]);
  assert.equal(/user|server_name|request|extra/u.test(keys.join(" ")), false);
});

test("the order of the fields and the install that sends them do not make another sample", async t => {
  const db = openMigratedDatabase();
  t.after(() => db.database.close());
  const reordered = parseAddonJson(JSON.stringify({ reports: [{ detail: Object.fromEntries(Object.entries(DETAIL).reverse()), context: base.context, code: base.code, version: base.version }] }));
  const other = parseBody(reordered);

  assert.ok(other);
  await record(db, { ...parsed(report()), uploader: { kind: "member", version: "0.3.1" } });
  await record(db, { ...other, uploader: { kind: "officer", version: "0.3.2" } }, "officer");
  await record(db, { ...parsed(report({ hits: 1 })), uploader: { kind: "member", version: "0.3.3" } });
  assert.equal(sampleRows(db).length, 1, "two installs with 1 hit each are not 2 hits");
});

test("a burst of distinct addon failures leaves the fourth issue pending for the next batch", async t => {
  const db = openMigratedDatabase();
  t.after(() => db.database.close());
  const sent = network(t);

  const sites = ["claim_view", "cooldown_target", "craft_scan", "strategy_load"] as const;
  await record(db, parsed(...sites.map(site => report({ site }))));
  await run(db.d1, forwardAddonDiagnostics({ ...SENTRY }));
  assert.equal(sent.length, 3);
  assert.equal(sampleRows(db).filter(row => row.state === "pending").length, 1);
  await run(db.d1, forwardAddonDiagnostics({ ...SENTRY }));
  assert.equal(new Set(sent.map(item => JSON.stringify(item.event.fingerprint))).size, 4);
});

test("permanent refusals retire only the rejected plain report and sample", async t => {
  const db = openMigratedDatabase();

  t.after(() => db.database.close());
  const sent = network(t, count => new Response(null, { status: count <= 2 ? 400 : 200 }));

  await record(db, parsed({ ...base }, report(), report({ site: "craft_scan" })));
  await run(db.d1, forwardAddonDiagnostics({ ...SENTRY }));
  await run(db.d1, forwardAddonDiagnostics({ ...SENTRY }));
  assert.equal(sent.length, 3);
  assert.equal(db.database.prepare("SELECT state FROM addon_diagnostics").get()?.state, "obsolete");
  assert.deepEqual(sampleRows(db).map(row => row.state), ["obsolete", "sent"]);
});

test("a QA of exactly the eleven counters is accepted, and any other QA rejects the body", () => {
  assert.ok(parseDiagnosticsBody({ reports: [report({ qa: QA })] }));
  assert.ok(parseDiagnosticsBody({ reports: [report({ qa: filled(0) })] }));
  assert.ok(parseDiagnosticsBody({ reports: [report({ qa: filled(100_000_000) })] }));
  assert.ok(parseDiagnosticsBody({ reports: [report({ qa: undefined })] }));

  const { seconds: _seconds, ...partial } = QA;

  const bad: readonly unknown[] = [
    {}, partial, { ...QA, extra: 1 }, { ...QA, name: "x" }, { ...QA, frames: -1 }, { ...QA, frames: 100_000_001 }, { ...QA, frames: 1.5 }, { ...QA, frames: "1" },
    { ...QA, frames: null }, { ...QA, restricted: true }, { ...QA, stalls: undefined }, { ...QA, memory_high_kb: Number.NaN }, [], "qa", null,
  ];

  for (const qa of bad) assert.equal(parseDiagnosticsBody({ reports: [{ ...base, detail: { ...DETAIL, qa } }] }), null, JSON.stringify(qa));
  assert.equal(parseDiagnosticsBody({ reports: [{ ...base, qa: QA }] }), null, "a QA beside no detail is not a field of the report");
});

test("a QA is context of the same sample: no new shape, issue or row, and the same fingerprint", async t => {
  const db = openMigratedDatabase();
  t.after(() => db.database.close());

  await record(db, parsed(report({ qa: QA })));
  await record(db, parsed(report({ qa: { ...QA, frames: 1 } })));
  await record(db, parsed(report()));
  assert.equal(sampleRows(db).length, 1, "the QA is not part of the reproduction key");
  assert.equal(await reproductionKey({ ...DETAIL, qa: QA }), await reproductionKey(DETAIL));
  assert.equal(db.database.prepare("SELECT COUNT(*) AS n FROM addon_diagnostics").get()?.n, 0);
});

test("a QA goes to Sentry as one more context and changes no tag, fingerprint, message or limit", async t => {
  const plain = openMigratedDatabase();
  const withQa = openMigratedDatabase();
  t.after(() => { plain.database.close(); withQa.database.close(); });
  const sent = network(t);

  await record(plain, parsed(report()));
  await record(withQa, { ...parsed(report({ qa: QA })), uploader: { kind: "officer", version: "0.3.1" } });
  await run(plain.d1, forwardAddonDiagnostics({ ...SENTRY }));
  await run(withQa.d1, forwardAddonDiagnostics({ ...SENTRY }));
  const [without, qa] = sent;

  assert.ok(without && qa);
  assert.equal(without.event["fingerprint"].join("|"), qa.event["fingerprint"].join("|"));
  assert.equal(without.event["event_id"], qa.event["event_id"], "the event is the same sample");
  assert.equal(without.event["message"], qa.event["message"]);
  assert.deepEqual(Object.keys(without.event["tags"]).sort(), Object.keys(qa.event["tags"]).filter(key => key !== "uploader_kind").sort());
  assert.equal(JSON.stringify(qa.event["tags"]).includes("seconds"), false);

  const contexts = Schema.decodeUnknownSync(looseStruct({ qa: Schema.optional(Schema.Json) }))(JSON.parse(qa.body.split("\n")[2] ?? "")["contexts"]);

  assert.deepEqual(contexts.qa, QA);
  assert.equal("qa" in Schema.decodeUnknownSync(looseStruct({ qa: Schema.optional(Schema.Json) }))(JSON.parse(without.body.split("\n")[2] ?? "")["contexts"]), false);
  assert.equal(qa.body.length - without.body.length < 600, true, "eleven counters fit well inside the event");
});

test("a sample row with a QA that the schema no longer knows is obsolete, not sent", async t => {
  const db = openMigratedDatabase();
  t.after(() => db.database.close());
  const sent = network(t);

  await record(db, parsed(report({ qa: QA })));
  db.database.prepare("UPDATE addon_diagnostic_samples SET detail = ?").run(JSON.stringify({ ...DETAIL, qa: { ...QA, name: "x" } }));
  await run(db.d1, forwardAddonDiagnostics({ ...SENTRY }));
  assert.equal(sent.length, 0);
  assert.equal(db.database.prepare("SELECT state FROM addon_diagnostic_samples").get()?.state, "obsolete");
});
