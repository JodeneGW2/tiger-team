import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import type { D1Database, D1PreparedStatement, D1Value } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, withHiddenMarker } from "@tiger/core/discord";
import { createTelemetry, noopTelemetry, type TelemetryAttributes } from "@tiger/core/telemetry";
import { runApplicationMaintenance } from "../src/application-jobs.ts";
import { runRaidMaintenance } from "../src/raid-jobs.ts";
import { AdminHttpError } from "../src/discord-admin-http.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { consumeJobs, settleExpiredJobs, type Env } from "../src/index.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { run, withTestStores } from "./run-effect.ts";

function fixture() {
  const { database, d1 } = openMigratedDatabase();

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    ASSETS: { async fetch() { return new Response(null, { status: 404 }); } },
    FILES: { async get() { return null; } },
    DISCORD_PUBLIC_KEY: "test-public-key",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_CLIENT_SECRET: "test-client-secret",
    DISCORD_BOT_TOKEN: "test-token",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_RAID_CHANNEL_ID: "300000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    FORM_SECRET: "test-form-secret-at-least-32-chars",
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { return { response: "" }; } },
    AI_GATEWAY_NAME: "test-gateway",
    AI_REVIEW_MODEL: "test-model",
    PUBLIC_SITE_ORIGIN: "https://tiger.example.test",
  };

  return { database, env };
}

function seedReminder(database: ReturnType<typeof fixture>["database"], id: string, state: string, attempts: number, created: string, updated = created) {
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES (?, ?, 'raid_reminder', '{"raid_id":1}', ?, ?, ?, ?)
  `).run(id, id, state, attempts, created, updated);
}

function message(id: string) {
  let acknowledged = false;
  let retried = false;
  let delaySeconds: number | null = null;

  return {
    body: { id },
    ack() { acknowledged = true; },
    retry(options?: { readonly delaySeconds: number }) {
      retried = true;
      delaySeconds = options?.delaySeconds ?? null;
    },
    result() { return { acknowledged, retried }; },
    delay() { return delaySeconds; },
  };
}

test("queue fails a job at the shared attempt limit", async () => {
  const { database, env } = fixture();
  const now = new Date().toISOString();
  seedReminder(database, "limit-test", "enqueued", 6, now);
  const item = message("limit-test");

  await consumeJobs({ messages: [item] }, env);

  assert.deepEqual(item.result(), { acknowledged: true, retried: false });
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'limit-test'").get()?.["state"], "failed");
  database.close();
});

for (const queueName of ["tiger-team-jobs-dlq", "tiger-team-jobs-dlq-pr-123", "tiger-team-jobs-dlq-e2e-local"]) {
  test(`dead letter delivery fails its job on ${queueName}`, async () => {
    const { database, env } = fixture();
    const stageEnv = queueName === "tiger-team-jobs-dlq" ? env : { ...env, JOBS_DLQ_NAME: queueName };
    const now = new Date().toISOString();
    seedReminder(database, "dead-test", "enqueued", 1, now);
    const item = message("dead-test");

    await consumeJobs({ queue: queueName, messages: [item] }, stageEnv);

    assert.deepEqual(item.result(), { acknowledged: true, retried: false });
    assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'dead-test'").get()?.["state"], "failed");
    database.close();
  });
}

test("repeated dead letters cannot reset the cleanup attempt limit", async () => {
  const { database, env } = fixture();
  const now = new Date().toISOString();
  database.prepare(`
    INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, decided_at)
    VALUES (1, '500000000000000001', 'Applicant', '{}', 'Q?', 'fallback', 'm2', 'declined', '2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z')
  `).run();
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('cleanup', 'application:1:cleanup:declined', 'application_cleanup', '{"application_id":1}', 'enqueued', 0, ?, ?)
  `).run(now, now);
  const sent: string[] = [];
  const jobs = { async send({ id }: { id: string }) { sent.push(id); } };
  const transport: typeof fetch = async () => Response.json([]);

  for (let attempt = 1; attempt <= MAX_JOB_ATTEMPTS; attempt++) {
    const item = message("cleanup");
    await consumeJobs({ queue: "tiger-team-jobs-dlq", messages: [item] }, env, transport);
    assert.equal(item.result().acknowledged, true);
    await run(env, runApplicationMaintenance({ ...env, JOBS: jobs }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), new Date(Date.now() + 3_700_000).toISOString()));
    assert.equal(sent.filter(id => id === "cleanup").length, Math.min(attempt, MAX_JOB_ATTEMPTS - 1));
  }

  const row = database.prepare("SELECT state, attempts FROM jobs WHERE id = 'cleanup'").get();
  assert.equal(row?.["attempts"], MAX_JOB_ATTEMPTS);
  assert.equal(row?.["state"], "failed");
  database.close();
});

test("a Discord 408 retries the delivery", async () => {
  const { database, env } = fixture();
  const now = new Date();
  const starts = new Date(now.getTime() + 10 * 60_000).toISOString();
  const ends = new Date(now.getTime() + 130 * 60_000).toISOString();
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, ?, ?, 'Test Raid', 20, 'planned')")
    .run(starts, ends);
  seedReminder(database, "timeout-test", "enqueued", 0, now.toISOString());
  const item = message("timeout-test");
  const transport: typeof fetch = async () => Response.json({ code: 0 }, { status: 408 });
  await consumeJobs({ messages: [item] }, env, transport);
  assert.deepEqual(item.result(), { acknowledged: false, retried: true });
  database.close();
});

test("a terminal Discord 403 fails a raid job", async t => {
  const { database, env } = fixture();
  const now = new Date();
  const starts = new Date(now.getTime() + 10 * 60_000).toISOString();
  const ends = new Date(now.getTime() + 130 * 60_000).toISOString();
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, ?, ?, 'Test Raid', 20, 'planned')")
    .run(starts, ends);
  seedReminder(database, "forbidden-test", "enqueued", 0, now.toISOString());
  const item = message("forbidden-test");
  const transport: typeof fetch = async () => Response.json({ code: 50013 }, { status: 403 });
  const { errors: logs } = captureTelemetry(t);

  await consumeJobs({ messages: [item] }, env, transport);

  assert.deepEqual(item.result(), { acknowledged: true, retried: false });
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'forbidden-test'").get()?.["state"], "failed");
  assert.deepEqual(JSON.parse(logs[0] ?? "{}"), { event: "job_error", kind: "raid_reminder", status: 403, code: 50013, final: true, name: "Error" });
  assert.equal(logs.some(log => log.includes("forbidden-test")), false);
  database.close();
});

test("queue retries a delivery for a running job after the stale window without a failed attempt", async t => {
  const { database, env } = fixture();
  const now = new Date().toISOString();
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('running-test', 'running-test', 'discord_admin_apply', '{"message_id":"500000000000000001"}', 'running', 1, ?, ?)
  `).run(now, now);
  const item = message("running-test");
  const { errors, warnings } = captureTelemetry(t);

  await consumeJobs({ messages: [item] }, env);
  assert.deepEqual(item.result(), { acknowledged: false, retried: true });
  assert.equal(item.delay(), 120);
  assert.deepEqual(warnings.map(line => JSON.parse(line)), [{ event: "job_retry", kind: "discord_admin_apply", delay_seconds: 120 }]);
  assert.equal(errors.some(line => line.includes("job_error")), false, "a retry is not logged as an error");
  const job = database.prepare("SELECT state, attempts FROM jobs WHERE id = 'running-test'").get();
  assert.equal(job?.["state"], "running");
  assert.equal(job?.["attempts"], 1, "the retry is not a failed attempt");
  database.close();
});

test("DLQ deliveries retry when the ledger cannot be read", async () => {
  const { database, env } = fixture();
  database.close();
  const item = message("e2e-unavailable");
  const queue = "tiger-team-jobs-dlq-e2e-refusal";

  await consumeJobs({ queue, messages: [item] }, { ...env, JOBS_DLQ_NAME: queue });
  assert.deepEqual(item.result(), { acknowledged: false, retried: true });
  assert.equal(item.delay(), 30);
});

test("malformed and missing DLQ jobs are acknowledged without work", async () => {
  const { database, env } = fixture();
  let acknowledged = 0;
  let retries = 0;
  const queue = "tiger-team-jobs-dlq-e2e-refusal";

  try {
    await consumeJobs({ queue, messages: [null, {}, { id: "missing" }].map((body) => ({
      body,
      ack() { acknowledged += 1; },
      retry() { retries += 1; },
    })) }, { ...env, JOBS_DLQ_NAME: queue });

    assert.equal(acknowledged, 3);
    assert.equal(retries, 0);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.["count"], 0);
  } finally {
    database.close();
  }
});

test("unknown job kinds fail explicitly in consumeJobs without being claimed by application-jobs", async t => {
  const { database, env } = fixture();
  t.after(() => database.close());
  const now = new Date().toISOString();

  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('unknown-job-1', 'unknown-job-1', 'synthetic_unknown_kind', '{"x":1}', 'enqueued', 0, ?, ?)
  `).run(now, now);

  const item = message("unknown-job-1");
  const { errors } = captureTelemetry(t);

  await consumeJobs({ messages: [item] }, env);

  assert.deepEqual(item.result(), { acknowledged: true, retried: false });

  const row = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String, attempts: Schema.Finite, error: Schema.NullOr(Schema.String) }))(
    database.prepare("SELECT state, attempts, error FROM jobs WHERE id = 'unknown-job-1'").get(),
  );

  assert.equal(row.state, "failed");
  assert.equal(row.attempts, 0);
  assert.match(row.error ?? "", /Unknown job kind/u);
  assert.ok(errors.some(line => {
    const parsed = JSON.parse(line);

    return parsed.event === "job_error" && parsed.kind === "synthetic_unknown_kind" && parsed.final === true && parsed.name === "UnknownJobKind";
  }));
});

test("actively leased running and posting unknown jobs retry without false final failure reports", async t => {
  const { database, env } = fixture();
  t.after(() => database.close());
  const now = new Date().toISOString();

  for (const state of ["running", "posting"] as const) {
    const id = `unknown-active-${state}`;

    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES (?, ?, 'synthetic_unknown_kind', '{"x":1}', ?, 1, ?, ?)
    `).run(id, id, state, now, now);

    const item = message(id);
    const { errors, warnings } = captureTelemetry(t);

    await consumeJobs({ messages: [item] }, env);

    assert.deepEqual(item.result(), { acknowledged: false, retried: true }, state);
    assert.equal(errors.some(line => line.includes("job_error")), false, `${state} must not log a false final error`);
    assert.ok(warnings.some(line => line.includes('"event":"job_retry"')), `${state} logs retry`);

    const row = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String, attempts: Schema.Finite }))(
      database.prepare("SELECT state, attempts FROM jobs WHERE id = ?").get(id),
    );

    assert.equal(row.state, state, `${state} preserves active lease state`);
    assert.equal(row.attempts, 1, `${state} preserves attempt count`);
  }
});

test("a queued job of a retired kind is closed without work in any state, with no error and no stuck-job alert", async t => {
  const { database, env } = fixture();
  const now = new Date().toISOString();

  const rows = [
    ["plan-created", "bot_request_plan", "created"], ["plan-running", "bot_request_plan", "running"],
    ["shadow-run-1", "shadow_run", "enqueued"], ["shadow-run-2", "shadow_run", "posting"], ["shadow-preview-1", "shadow_preview", "running"],
  ] as const;

  for (const [id, kind, state] of rows) {
    database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, '{\"message_id\":\"500000000000000001\"}', ?, 1, ?, ?)").run(id, id, kind, state, now, now);
  }

  const items = rows.map(([id]) => message(id));
  const { errors } = captureTelemetry(t);

  await consumeJobs({ messages: items }, env);

  assert.deepEqual(items.map((item) => item.result()), rows.map(() => ({ acknowledged: true, retried: false })));
  assert.deepEqual(errors, []);
  assert.deepEqual(database.prepare("SELECT id, state FROM jobs ORDER BY id").all().map((row) => [row["id"], row["state"]]), rows.map(([id]) => id).sort().map((id) => [id, "done"]));
  database.close();
});

test("settlement waits for new uploads without using the delivery retry budget", async t => {
  const { database, env } = fixture();
  const end = Date.parse("2026-09-18T19:00:00Z");
  const at = (minutes: number) => new Date(end + minutes * 60_000).toISOString();
  const delayed: number[] = [];

  t.after(() => database.close());
  t.mock.timers.enable({ apis: ["Date"], now: end });
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size) VALUES (1, ?, ?, 'Test', 20)").run(at(-120), at(0));
  database.prepare("INSERT INTO addon_raid_settlements (raid_id, last_upload_at, updated_at) VALUES (1, ?, ?)").run(at(10), at(10));
  database.prepare(`INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('quiet', 'quiet', 'addon_settlement', '{"raid_id":1}', 'enqueued', 0, ?, ?)`).run(at(10), at(10));

  const queue = { async send({ id }: { id: string }, options?: { delaySeconds: number }) {
    assert.equal(id, "quiet");
    delayed.push(options?.delaySeconds ?? 0);
  } };

  t.mock.timers.setTime(Date.parse(at(10)));
  const failed = message("quiet");

  await consumeJobs({ messages: [failed] }, { ...env, JOBS: { async send() { throw new Error("Queue unavailable"); } } });
  assert.deepEqual(failed.result(), { acknowledged: false, retried: true });
  assert.deepEqual({ ...database.prepare("SELECT state, attempts FROM jobs WHERE id = 'quiet'").get() }, { state: "created", attempts: 1 });

  for (let i = 0; i < 7; i++) {
    const minute = 10 + i * 6;

    t.mock.timers.setTime(Date.parse(at(minute)));
    database.prepare("UPDATE addon_raid_settlements SET last_upload_at = ? WHERE raid_id = 1").run(at(minute));
    const item = message("quiet");

    await consumeJobs({ messages: [item] }, { ...env, JOBS: queue });
    assert.deepEqual(item.result(), { acknowledged: true, retried: false });
    assert.deepEqual({ ...database.prepare("SELECT state, attempts FROM jobs WHERE id = 'quiet'").get() }, { state: "enqueued", attempts: 1 });
  }

  assert.deepEqual(delayed, Array(7).fill(305));
  t.mock.timers.setTime(Date.parse(at(52)));
  await consumeJobs({ messages: [message("quiet")] }, { ...env, JOBS: queue });
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'quiet'").get()?.["state"], "done");
});

test("duplicate deliveries cannot retire a live preparation post at the attempt limit", async t => {
  const { database, env } = fixture();
  t.after(() => database.close());
  const now = new Date().toISOString();
  const id = "preparation:post:brief:1";
  const payload = { target: "brief", raid_id: 1, channel_id: "300000000000000007", doc_links: [] };

  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES (?, ?, 'preparation_post', ?, 'posting', ?, ?, ?)
  `).run(id, id, JSON.stringify(payload), MAX_JOB_ATTEMPTS, now, now);
  database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES (?, '300000000000000007', 'attempt', ?)").run(id, now);

  for (const queue of ["tiger-team-jobs", "tiger-team-jobs-dlq"]) {
    const item = message(id);
    await consumeJobs({ queue, messages: [item] }, env);
    assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(id)?.state, "posting");
    assert.deepEqual(item.result(), { acknowledged: true, retried: false });
  }

  database.prepare("UPDATE jobs SET updated_at = '2025-01-01T00:00:00Z' WHERE id = ?").run(id);
  await consumeJobs({ messages: [message(id)] }, env);
  const saved = database.prepare("SELECT state, error FROM jobs WHERE id = ?").get(id);
  assert.equal(saved?.state, "failed");
  assert.match(String(saved?.error), /preparation post.*unconfirmed/iu);
});

test("sixth delivery of a preparation post completes on recovery and fails closed on error", async t => {
  const prepChannel = "300000000000000007";
  const now = new Date().toISOString();
  const id = "preparation:post:brief:1";
  const marker = "tiger-team:job:preparation:post:brief:1";
  const head = "500000000000000001";
  const accepted = "500000000000000002";
  const payload = { target: "brief", raid_id: 1, channel_id: prepChannel, doc_links: [], actor_id: "lead" };

  for (const outcome of ["recover", "error"] as const) {
    const { database, env } = fixture();
    t.after(() => database.close());
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead', 'Raid Lead', 'officer', '[\"raid_lead\"]', '2026-09-01T00:00:00Z')").run();
    database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-13T02:00:00Z', '2026-12-13T04:00:00Z', 'Hyjal Summit', 20, 'planned')").run();
    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES (?, ?, 'preparation_post', ?, 'enqueued', ?, ?, ?)
    `).run(id, id, JSON.stringify(payload), MAX_JOB_ATTEMPTS - 1, now, now);
    database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, origin, updated_at) VALUES (?, ?, ?, 'attempt', ?)").run(id, prepChannel, head, now);

    const marked = withHiddenMarker({ content: "Plan" }, marker).content ?? "";
    const item = message(id);

    const transport: typeof fetch = async () => outcome === "recover"
      ? Response.json([{ id: accepted, channel_id: prepChannel, author: { id: env.DISCORD_APPLICATION_ID }, content: marked }])
      : Response.json({ message: "upstream failure" }, { status: 500 });

    await consumeJobs({ messages: [item] }, { ...env, DISCORD_PREP_CHANNEL_ID: prepChannel }, transport);
    assert.deepEqual(item.result(), { acknowledged: true, retried: false }, outcome);
    const saved = database.prepare("SELECT state, attempts, error FROM jobs WHERE id = ?").get(id);
    assert.equal(saved?.attempts, MAX_JOB_ATTEMPTS, outcome);

    if (outcome === "recover") {
      assert.equal(saved?.state, "done");
      assert.equal(database.prepare("SELECT message_id FROM prep_briefs WHERE raid_id = 1").get()?.["message_id"], accepted);
    } else {
      assert.equal(saved?.state, "failed");
      assert.match(String(saved?.error), /preparation post unconfirmed/iu);
    }
  }
});

async function deliverBossPost(t: TestContext, status: "planned" | "cancelled", owner: "lead" | "missing" | "demoted") {
  const prepChannel = "300000000000000007";
  const starterId = "500000000000000002";
  const now = new Date().toISOString();
  const id = "preparation:post:boss:1:Boss One";

  const post = {
    target: "boss",
    raid_id: 1,
    boss: "Boss One",
    channel_id: prepChannel,
    thread_name: "Prep · Boss One · Hyjal Summit",
  };

  const payload = owner === "missing" ? post : { ...post, actor_id: "lead" };

  const { database, env } = fixture();
  t.after(() => database.close());
  const rank = owner === "demoted" ? "raider" : "officer";
  const name = owner === "demoted" ? "Former Officer" : "Raid Lead";
  const duties = owner === "lead" ? '["raid_lead"]' : "[]";
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead', ?, ?, ?, '2026-09-01T00:00:00Z')").run(name, rank, duties);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-12-13T02:00:00Z', '2026-12-13T04:00:00Z', 'Hyjal Summit', 20, ?)").run(status);
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'Boss One', 1, 'progress')").run();
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
    VALUES (?, ?, 'preparation_post', ?, 'enqueued', ?, ?, ?, ?)
  `).run(id, id, JSON.stringify(payload), MAX_JOB_ATTEMPTS - 1, `${prepChannel}:${starterId}`, now, now);

  const calls: string[] = [];
  const item = message(id);

  const transport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);

    return Response.json({ id: starterId });
  };

  await consumeJobs({ messages: [item] }, { ...env, DISCORD_PREP_CHANNEL_ID: prepChannel }, transport);

  return { database, id, payload, calls, item, prepChannel, starterId };
}

test("sixth delivery of a boss preparation post stops on cancelled raid without creating a thread and succeeds when active", async t => {
  for (const status of ["cancelled", "planned"] as const) {
    const { database, id, calls, item, prepChannel, starterId } = await deliverBossPost(t, status, "lead");

    assert.deepEqual(item.result(), { acknowledged: true, retried: false }, status);
    const saved = database.prepare("SELECT state, attempts, result_ref, error, finished_at FROM jobs WHERE id = ?").get(id);
    assert.equal(saved?.["attempts"], MAX_JOB_ATTEMPTS, status);
    assert.equal(saved?.["result_ref"], `${prepChannel}:${starterId}`, status);

    if (status === "cancelled") {
      assert.deepEqual(calls, [], "cancelled raid must not call Discord or create a thread");
      assert.equal(saved?.["state"], "failed");
      assert.match(String(saved?.["error"]), /cancelled/iu);
      assert.ok(saved?.["finished_at"]);
      assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_boss_threads WHERE raid_id = 1").get()?.["n"], 0);
      assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = ?").get(`prep-post-stopped:${id}:${MAX_JOB_ATTEMPTS}`)?.["n"], 1);
    } else {
      assert.equal(calls.length, 1);
      assert.match(calls[0] ?? "", /POST .*\/threads$/u);
      assert.equal(saved?.["state"], "done");
      assert.equal(database.prepare("SELECT thread_id FROM prep_boss_threads WHERE raid_id = 1 AND boss = 'Boss One'").get()?.["thread_id"], starterId);
    }
  }
});

test("sixth delivery of a boss preparation post stops without creating a thread when owner provenance is missing on an active raid", async t => {
  const { database, id, payload, calls, item, prepChannel, starterId } = await deliverBossPost(t, "planned", "missing");

  assert.deepEqual(item.result(), { acknowledged: true, retried: false });
  assert.deepEqual(calls, [], "missing owner provenance must not create a Discord thread");
  const saved = database.prepare("SELECT state, attempts, result_ref, payload, error, finished_at FROM jobs WHERE id = ?").get(id);
  assert.equal(saved?.["state"], "failed");
  assert.equal(saved?.["attempts"], MAX_JOB_ATTEMPTS);
  assert.equal(saved?.["result_ref"], `${prepChannel}:${starterId}`);
  assert.deepEqual(JSON.parse(String(saved?.["payload"])), payload);
  assert.match(String(saved?.["error"]), /unknown/iu);
  assert.match(String(saved?.["error"]), /owner/iu);
  assert.ok(saved?.["finished_at"]);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_boss_threads WHERE raid_id = 1").get()?.["n"], 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = ?").get(`prep-post-stopped:${id}:${MAX_JOB_ATTEMPTS}`)?.["n"], 1);
});

test("sixth delivery of a standalone boss preparation post stops when the owner lost officer rank", async t => {
  const { database, id, calls, item, prepChannel, starterId } = await deliverBossPost(t, "planned", "demoted");

  assert.deepEqual(item.result(), { acknowledged: true, retried: false });
  assert.deepEqual(calls, []);
  const saved = database.prepare("SELECT state, attempts, result_ref, error FROM jobs WHERE id = ?").get(id);
  assert.equal(saved?.["state"], "failed");
  assert.equal(saved?.["attempts"], MAX_JOB_ATTEMPTS);
  assert.equal(saved?.["result_ref"], `${prepChannel}:${starterId}`);
  assert.match(String(saved?.["error"]), /officer/iu);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_boss_threads WHERE raid_id = 1").get()?.["n"], 0);
});

const SYSTEM_ACTOR = { member_id: "100000000000000001" } as const;

function captureTelemetry(t: TestContext) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const events: { readonly name: string; readonly attributes: TelemetryAttributes }[] = [];
  const failures: { readonly area: string; readonly step: string; readonly code: string }[] = [];
  const previousError = console.error;
  const previousWarn = console.warn;

  console.error = (value) => { errors.push(String(value)); };

  console.warn = (value) => { warnings.push(String(value)); };

  const report = createTelemetry({
    event(name, attributes) { events.push({ name, attributes }); },
    failure(area, step, code) { failures.push({ area, step, code }); },
    step(_area, _step, run) { return run(); },
  });

  t.after(() => {
    console.error = previousError;
    console.warn = previousWarn;
  });

  return {
    report,
    errors,
    warnings,
    events,
    failures,
    clear() {
      errors.length = 0;
      warnings.length = 0;
      events.length = 0;
      failures.length = 0;
    },
  };
}

function beforeFirstJobUpdate(db: D1Database, onUpdate: () => Promise<void> | void): D1Database {
  let triggered = false;

  const intercept = async (): Promise<void> => {
    if (triggered) return;
    triggered = true;
    await onUpdate();
  };

  return {
    prepare(query: string): D1PreparedStatement {
      let statement = db.prepare(query);

      if (!/^\s*UPDATE\s+jobs\b/iu.test(query)) return statement;

      const wrapped: D1PreparedStatement = {
        bind(...values: D1Value[]): D1PreparedStatement {
          statement = statement.bind(...values);

          return wrapped;
        },
        async run() {
          await intercept();

          return statement.run();
        },
        async first<T extends object>() {
          await intercept();

          return statement.first<T>();
        },
        async all<T extends object>() {
          await intercept();

          return statement.all<T>();
        },
      };

      return wrapped;
    },
  };
}

test("duplicate and DLQ deliveries preserve live running or posting jobs without failure telemetry", async t => {
  const start = Date.parse("2026-09-18T12:00:00.000Z");
  const now = new Date(start).toISOString();
  const observed = captureTelemetry(t);

  t.mock.timers.enable({ apis: ["Date"], now: start });

  const cases = [
    { state: "running", queue: "tiger-team-jobs", attempts: MAX_JOB_ATTEMPTS },
    { state: "posting", queue: "tiger-team-jobs", attempts: MAX_JOB_ATTEMPTS },
    { state: "running", queue: "tiger-team-jobs-dlq", attempts: MAX_JOB_ATTEMPTS },
    { state: "posting", queue: "tiger-team-jobs-dlq", attempts: MAX_JOB_ATTEMPTS },
    { state: "running", queue: "tiger-team-jobs-dlq", attempts: 1 },
    { state: "posting", queue: "tiger-team-jobs-dlq", attempts: 1 },
  ] as const;

  for (const entry of cases) {
    const { database, env } = fixture();
    const id = `live-${entry.state}-${entry.queue}-${entry.attempts}`;

    observed.clear();

    try {
      seedReminder(database, id, entry.state, entry.attempts, now);

      const item = message(id);

      await consumeJobs({ queue: entry.queue, messages: [item] }, env, undefined, undefined, observed.report);
      assert.deepEqual(item.result(), { acknowledged: true, retried: false }, id);
      const saved = database.prepare("SELECT state, attempts, error, finished_at FROM jobs WHERE id = ?").get(id);

      assert.equal(saved?.["state"], entry.state, id);
      assert.equal(saved?.["attempts"], entry.attempts, id);
      assert.equal(saved?.["error"], null, id);
      assert.equal(saved?.["finished_at"], null, id);
      assert.deepEqual(observed.errors, [], id);
      assert.deepEqual(observed.events, [], id);
      assert.deepEqual(observed.failures, [], id);

      const completed = await run(env.DB, Effect.flatMap(JobsStore, store => store.complete(SYSTEM_ACTOR, {
        id,
        attempt: entry.attempts,
        result_ref: "300000000000000004:900",
        now: new Date(start + 1_000).toISOString(),
      })));

      assert.equal(completed?.state, "done", id);
      assert.equal(completed?.result_ref, "300000000000000004:900", id);
    } finally {
      database.close();
    }
  }

  const { database, env } = fixture();

  observed.clear();

  try {
    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES ('live-cleanup', 'live-cleanup', 'application_cleanup', '{"application_id":1}', 'running', 1, ?, ?)
    `).run(now, now);

    const item = message("live-cleanup");

    await consumeJobs({ queue: "tiger-team-jobs-dlq", messages: [item] }, env, undefined, undefined, observed.report);
    assert.deepEqual(item.result(), { acknowledged: true, retried: false });
    assert.deepEqual({ ...database.prepare("SELECT state, attempts, error FROM jobs WHERE id = 'live-cleanup'").get() }, { state: "running", attempts: 1, error: null });
    assert.deepEqual(observed.errors, []);
    assert.deepEqual(observed.failures, []);
  } finally {
    database.close();
  }
});

test("per-kind leases guard active jobs and fail them once expired", async t => {
  const start = Date.parse("2026-09-18T12:00:00.000Z");
  const createdAt = new Date(start).toISOString();
  const observed = captureTelemetry(t);

  t.mock.timers.enable({ apis: ["Date"], now: start });

  const cases = [
    { kind: "raid_reminder", state: "running", leaseMs: 15 * 60_000, queue: "tiger-team-jobs", attempts: MAX_JOB_ATTEMPTS, code: "job_attempt_limit" },
    { kind: "raid_reminder", state: "posting", leaseMs: 15 * 60_000, queue: "tiger-team-jobs-dlq", attempts: 1, code: "queue_delivery_limit" },
    { kind: "discord_admin_apply", state: "running", leaseMs: 2 * 60_000, queue: "tiger-team-jobs", attempts: MAX_JOB_ATTEMPTS, code: "job_attempt_limit" },
    { kind: "discord_admin_controls", state: "running", leaseMs: 2 * 60_000, queue: "tiger-team-jobs-dlq", attempts: 1, code: "queue_delivery_limit" },
    { kind: "discord_admin_log", state: "running", leaseMs: 2 * 60_000, queue: "tiger-team-jobs", attempts: MAX_JOB_ATTEMPTS, code: "job_attempt_limit" },
    { kind: "raid_last_pull", state: "running", leaseMs: 60_000, queue: "tiger-team-jobs", attempts: MAX_JOB_ATTEMPTS, code: "job_attempt_limit" },
    { kind: "raid_last_pull_officers", state: "posting", leaseMs: 60_000, queue: "tiger-team-jobs-dlq", attempts: 1, code: "queue_delivery_limit" },
    { kind: "agent_eval_case", state: "running", leaseMs: 13 * 60_000, queue: "tiger-team-jobs", attempts: MAX_JOB_ATTEMPTS, code: "job_attempt_limit" },
  ] as const;

  for (const entry of cases) {
    const { database, env } = fixture();
    const id = `lease-${entry.kind}-${entry.state}`;

    observed.clear();

    try {
      t.mock.timers.setTime(start + entry.leaseMs - 1_000);
      database.prepare(`
        INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
        VALUES (?, ?, ?, '{}', ?, ?, ?, ?)
      `).run(id, id, entry.kind, entry.state, entry.attempts, createdAt, createdAt);

      const beforeExpiry = message(id);

      await consumeJobs({ queue: entry.queue, messages: [beforeExpiry] }, env, undefined, undefined, observed.report);
      assert.deepEqual(beforeExpiry.result(), { acknowledged: true, retried: false }, `${id}:before`);
      assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(id)?.["state"], entry.state, `${id}:before`);
      assert.deepEqual(observed.errors, [], `${id}:before`);
      assert.deepEqual(observed.failures, [], `${id}:before`);

      t.mock.timers.setTime(start + entry.leaseMs);
      const atExpiry = message(id);

      await consumeJobs({ queue: entry.queue, messages: [atExpiry] }, env, undefined, undefined, observed.report);
      assert.deepEqual(atExpiry.result(), { acknowledged: true, retried: false }, `${id}:at`);
      const saved = database.prepare("SELECT state, attempts, error, finished_at FROM jobs WHERE id = ?").get(id);

      assert.equal(saved?.["state"], "failed", `${id}:at`);
      assert.equal(saved?.["attempts"], entry.attempts, `${id}:at`);
      assert.ok(saved?.["finished_at"], `${id}:at`);
      assert.equal(observed.errors.length, 1, `${id}:at`);
      assert.deepEqual(observed.events, [{ name: "job_failed", attributes: { kind: entry.kind, code: entry.code, final: true } }], `${id}:at`);
      assert.deepEqual(observed.failures, [{ area: "queue", step: entry.kind, code: entry.code }], `${id}:at`);

      observed.clear();
      const repeat = message(id);

      await consumeJobs({ queue: entry.queue, messages: [repeat] }, env, undefined, undefined, observed.report);
      assert.deepEqual(repeat.result(), { acknowledged: true, retried: false }, `${id}:repeat`);
      assert.deepEqual(observed.errors, [], `${id}:repeat`);
      assert.deepEqual(observed.failures, [], `${id}:repeat`);
    } finally {
      database.close();
    }
  }
});

test("limit and DLQ writes respect completed, renewed, reclaimed, and already-failed claims", async t => {
  const start = Date.parse("2026-09-18T12:00:00.000Z");
  const nowMs = start + 20 * 60_000;
  const staleAt = new Date(start).toISOString();
  const now = new Date(nowMs).toISOString();
  const observed = captureTelemetry(t);

  t.mock.timers.enable({ apis: ["Date"], now: nowMs });

  const cases = [
    ["completed", "done", MAX_JOB_ATTEMPTS, "300000000000000004:77", null],
    ["renewed_posting", "posting", MAX_JOB_ATTEMPTS, null, null],
    ["renewed_heartbeat", "running", MAX_JOB_ATTEMPTS, null, null],
    ["reclaimed", "running", MAX_JOB_ATTEMPTS + 1, null, null],
    ["already_failed", "failed", MAX_JOB_ATTEMPTS, null, "owner failed first"],
    ["dlq_reclaimed", "running", 2, null, null],
  ] as const;

  for (const [scenario, state, attempts, result_ref, error] of cases) {
    const { database, env } = fixture();
    const id = `race-${scenario}`;
    const isDlq = scenario === "dlq_reclaimed";

    observed.clear();

    try {
      seedReminder(database, id, isDlq ? "enqueued" : "running", isDlq ? 1 : MAX_JOB_ATTEMPTS, staleAt, isDlq ? now : staleAt);

      const racedDb = beforeFirstJobUpdate(env.DB, async () => {
        if (scenario === "completed") {
          await run(env.DB, Effect.flatMap(JobsStore, store => store.complete(SYSTEM_ACTOR, { id, attempt: MAX_JOB_ATTEMPTS, result_ref: "300000000000000004:77", now })));
        } else if (scenario === "renewed_posting") {
          await run(env.DB, Effect.flatMap(JobsStore, store => store.startPosting(SYSTEM_ACTOR, { id, attempt: MAX_JOB_ATTEMPTS, now })));
        } else if (scenario === "renewed_heartbeat") {
          database.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").run(now, id);
        } else if (scenario === "reclaimed" || scenario === "dlq_reclaimed") {
          await run(env.DB, Effect.flatMap(JobsStore, store => store.claim(SYSTEM_ACTOR, { id, now })));
        } else {
          await run(env.DB, Effect.flatMap(JobsStore, store => store.fail(SYSTEM_ACTOR, { id, attempt: MAX_JOB_ATTEMPTS, now, error: "owner failed first" })));
        }
      });

      const item = message(id);

      await consumeJobs({ queue: isDlq ? "tiger-team-jobs-dlq" : "tiger-team-jobs", messages: [item] }, { ...env, DB: racedDb }, undefined, undefined, observed.report);
      assert.deepEqual(item.result(), { acknowledged: true, retried: false }, scenario);
      const saved = database.prepare("SELECT state, attempts, result_ref, error FROM jobs WHERE id = ?").get(id);

      assert.deepEqual({ ...saved }, { state, attempts, result_ref, error }, scenario);
      assert.deepEqual(observed.errors, [], scenario);
      assert.deepEqual(observed.events, [], scenario);
      assert.deepEqual(observed.failures, [], scenario);
    } finally {
      database.close();
    }
  }
});

test("current owner can fail its live claim and expired claims recover before the limit", async t => {
  const start = Date.parse("2026-09-18T12:00:00.000Z");
  const observed = captureTelemetry(t);

  t.mock.timers.enable({ apis: ["Date"], now: start });

  {
    const { database, env } = fixture();
    const now = new Date(start).toISOString();
    const starts = new Date(start + 10 * 60_000).toISOString();
    const ends = new Date(start + 130 * 60_000).toISOString();

    try {
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, ?, ?, 'Test Raid', 20, 'planned')").run(starts, ends);
      seedReminder(database, "owner-sixth", "enqueued", MAX_JOB_ATTEMPTS - 1, now);

      const item = message("owner-sixth");
      const transport: typeof fetch = async () => Response.json({ code: 0 }, { status: 408 });

      await consumeJobs({ messages: [item] }, env, transport, undefined, observed.report);
      assert.deepEqual(item.result(), { acknowledged: true, retried: false });
      const saved = database.prepare("SELECT state, attempts, error FROM jobs WHERE id = 'owner-sixth'").get();

      assert.equal(saved?.["state"], "failed");
      assert.equal(saved?.["attempts"], MAX_JOB_ATTEMPTS);
      assert.equal(saved?.["error"], "Job could not be delivered");
      assert.equal(observed.errors.length, 1);
      assert.equal(JSON.parse(observed.errors[0] ?? "{}").final, true);
      assert.equal(observed.failures.length, 1);
    } finally {
      database.close();
    }
  }

  {
    const { database, env } = fixture();
    const now = new Date(start).toISOString();

    try {
      seedReminder(database, "direct-fail", "running", 1, now);

      for (const invalid of [0, -1, Number.NaN]) {
        await assert.rejects(
          run(env.DB, Effect.flatMap(JobsStore, store => store.fail(SYSTEM_ACTOR, { id: "direct-fail", attempt: 1, now, error: "bad", stale_after_ms: invalid }))),
          /stale_after_ms must be a positive number/u,
        );
      }

      assert.equal(
        await run(env.DB, Effect.flatMap(JobsStore, store => store.fail(SYSTEM_ACTOR, { id: "direct-fail", attempt: 1, now, error: "stale only", stale_after_ms: 60_000 }))),
        null,
      );
      const ownerFailed = await run(env.DB, Effect.flatMap(JobsStore, store => store.fail(SYSTEM_ACTOR, { id: "direct-fail", attempt: 1, now, error: "owner stopped" })));

      assert.equal(ownerFailed?.state, "failed");
      assert.equal(ownerFailed?.error, "owner stopped");
    } finally {
      database.close();
    }
  }

  {
    const { database, env } = fixture();
    const staleAt = new Date(start).toISOString();
    const pastStart = new Date(start + 5 * 60_000).toISOString();
    const ends = new Date(start + 130 * 60_000).toISOString();

    try {
      t.mock.timers.setTime(start + 15 * 60_000);
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, ?, ?, 'Test Raid', 20, 'planned')").run(pastStart, ends);
      seedReminder(database, "recover-expired", "running", MAX_JOB_ATTEMPTS - 1, staleAt);

      const item = message("recover-expired");

      await consumeJobs({ messages: [item] }, env, undefined, undefined, observed.report);
      assert.deepEqual(item.result(), { acknowledged: true, retried: false });
      const saved = database.prepare("SELECT state, attempts FROM jobs WHERE id = 'recover-expired'").get();

      assert.equal(saved?.["state"], "done");
      assert.equal(saved?.["attempts"], MAX_JOB_ATTEMPTS);
    } finally {
      database.close();
    }
  }
});

test("losing a claim race or failing after takeover does not fail the live sixth attempt", async t => {
  const start = Date.parse("2026-09-18T12:00:00.000Z");
  const observed = captureTelemetry(t);

  t.mock.timers.enable({ apis: ["Date"], now: start });

  {
    const { database, env } = fixture();
    const now = new Date(start).toISOString();

    try {
      database.prepare(`
        INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
        VALUES ('admin-race', 'admin-race', 'discord_admin_apply', '{"message_id":"500000000000000001"}', 'enqueued', ?, ?, ?)
      `).run(MAX_JOB_ATTEMPTS - 1, now, now);

      const racedDb = beforeFirstJobUpdate(env.DB, async () => {
        await run(env.DB, Effect.flatMap(JobsStore, store => store.claim(SYSTEM_ACTOR, { id: "admin-race", now, stale_after_ms: 120_000 })));
      });

      const item = message("admin-race");

      await consumeJobs({ messages: [item] }, { ...env, DB: racedDb }, undefined, undefined, observed.report);
      assert.deepEqual(item.result(), { acknowledged: false, retried: true });
      assert.equal(item.delay(), 120);
      const saved = database.prepare("SELECT state, attempts, error FROM jobs WHERE id = 'admin-race'").get();

      assert.equal(saved?.["state"], "running");
      assert.equal(saved?.["attempts"], MAX_JOB_ATTEMPTS);
      assert.equal(saved?.["error"], null);
      assert.deepEqual(observed.warnings.map(line => JSON.parse(line)), [{ event: "job_retry", kind: "discord_admin_apply", delay_seconds: 120 }]);
      assert.deepEqual(observed.events, [{ name: "job_retry", attributes: { kind: "discord_admin_apply", delay_seconds: 120 } }]);
      assert.deepEqual(observed.errors, []);
      assert.deepEqual(observed.failures, []);
    } finally {
      database.close();
    }
  }

  for (const finishTakeover of [false, true] as const) {
    const { database, env } = fixture();
    const now = new Date(start).toISOString();
    const starts = new Date(start + 20 * 60_000).toISOString();
    const ends = new Date(start + 140 * 60_000).toISOString();

    observed.clear();
    t.mock.timers.setTime(start);

    try {
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, ?, ?, 'Test Raid', 20, 'planned')").run(starts, ends);
      seedReminder(database, "superseded-raid", "enqueued", MAX_JOB_ATTEMPTS - 2, now);

      const item = message("superseded-raid");

      const transport: typeof fetch = async () => {
        const takeoverMs = start + 15 * 60_000;
        const takeoverAt = new Date(takeoverMs).toISOString();

        t.mock.timers.setTime(takeoverMs);
        const claimed = await run(env.DB, Effect.flatMap(JobsStore, store => store.claim(SYSTEM_ACTOR, { id: "superseded-raid", now: takeoverAt })));

        if (finishTakeover && claimed !== null) {
          await run(env.DB, Effect.flatMap(JobsStore, store => store.complete(SYSTEM_ACTOR, { id: claimed.id, attempt: claimed.attempts, result_ref: "300000000000000004:99", now: takeoverAt })));
        }

        return Response.json({ code: 0 }, { status: 408 });
      };

      await consumeJobs({ messages: [item] }, env, transport, undefined, observed.report);
      assert.deepEqual(item.result(), { acknowledged: true, retried: false });
      const saved = database.prepare("SELECT state, attempts, error FROM jobs WHERE id = 'superseded-raid'").get();

      assert.equal(saved?.["state"], finishTakeover ? "done" : "running");
      assert.equal(saved?.["attempts"], MAX_JOB_ATTEMPTS);
      assert.equal(saved?.["error"], null);
      assert.deepEqual(observed.warnings, []);
      assert.deepEqual(observed.events, []);
      assert.deepEqual(observed.errors, []);
      assert.deepEqual(observed.failures, []);
    } finally {
      database.close();
    }
  }
});

function failClaimThenRaceReread(
  db: D1Database,
  claimError: Error,
  onBeforeReread: () => Promise<void> | void,
): D1Database {
  let claimFailed = false;
  let raced = false;

  return {
    prepare(query: string): D1PreparedStatement {
      let statement = db.prepare(query);
      const isJobUpdate = /^\s*UPDATE\s+jobs\b/iu.test(query);
      const isJobSelect = /\bFROM\s+jobs\b/iu.test(query);

      const intercept = async (): Promise<void> => {
        if (!claimFailed && isJobUpdate) {
          claimFailed = true;
          throw claimError;
        }

        if (claimFailed && !raced && isJobSelect) {
          raced = true;
          await onBeforeReread();
        }
      };

      const wrapped: D1PreparedStatement = {
        bind(...values: D1Value[]): D1PreparedStatement {
          statement = statement.bind(...values);

          return wrapped;
        },
        async run() {
          await intercept();

          return statement.run();
        },
        async first<T extends object>() {
          await intercept();

          return statement.first<T>();
        },
        async all<T extends object>() {
          await intercept();

          return statement.all<T>();
        },
      };

      return wrapped;
    },
  };
}

test("a thrown claim never steals ownership when a peer claims attempt six before reread", async t => {
  const start = Date.parse("2026-09-18T12:00:00.000Z");
  const now = new Date(start).toISOString();
  const observed = captureTelemetry(t);

  t.mock.timers.enable({ apis: ["Date"], now: start });

  const terminalError = Object.assign(new Error("Forbidden"), { status: 403, code: 50013 });
  const d1Error = new Error("D1_ERROR: internal error");

  const cases = [
    { name: "raid_live_d1", kind: "raid_reminder", payload: '{"raid_id":1}', error: d1Error, peerOutcome: "live", leaseMs: 15 * 60_000 },
    { name: "raid_live_403", kind: "raid_reminder", payload: '{"raid_id":1}', error: terminalError, peerOutcome: "live", leaseMs: 15 * 60_000 },
    { name: "raid_done", kind: "raid_reminder", payload: '{"raid_id":1}', error: d1Error, peerOutcome: "done", leaseMs: 15 * 60_000 },
    { name: "raid_failed", kind: "raid_reminder", payload: '{"raid_id":1}', error: d1Error, peerOutcome: "failed", leaseMs: 15 * 60_000 },
    { name: "admin_live", kind: "discord_admin_apply", payload: '{"message_id":"500000000000000001"}', error: d1Error, peerOutcome: "live", leaseMs: 120_000 },
  ] as const;

  for (const entry of cases) {
    const { database, env } = fixture();
    const id = `claim-throw-${entry.name}`;

    observed.clear();

    try {
      database.prepare(`
        INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'enqueued', ?, ?, ?)
      `).run(id, id, entry.kind, entry.payload, MAX_JOB_ATTEMPTS - 1, now, now);

      const racedDb = failClaimThenRaceReread(env.DB, entry.error, async () => {
        const peerClaim = await run(env.DB, Effect.flatMap(JobsStore, store => store.claim(SYSTEM_ACTOR, { id, now, stale_after_ms: entry.leaseMs })));
        assert.equal(peerClaim?.attempts, MAX_JOB_ATTEMPTS, entry.name);

        if (entry.peerOutcome === "done") {
          await run(env.DB, Effect.flatMap(JobsStore, store => store.complete(SYSTEM_ACTOR, { id, attempt: MAX_JOB_ATTEMPTS, result_ref: "300000000000000004:55", now })));
        } else if (entry.peerOutcome === "failed") {
          await run(env.DB, Effect.flatMap(JobsStore, store => store.fail(SYSTEM_ACTOR, { id, attempt: MAX_JOB_ATTEMPTS, now, error: "peer error" })));
        }
      });

      const item = message(id);

      await consumeJobs({ messages: [item] }, { ...env, DB: racedDb }, undefined, undefined, observed.report);
      assert.deepEqual(item.result(), { acknowledged: true, retried: false }, entry.name);

      const saved = database.prepare("SELECT state, attempts, error, finished_at FROM jobs WHERE id = ?").get(id);
      const expectedState = entry.peerOutcome === "live" ? "running" : entry.peerOutcome;

      assert.equal(saved?.["state"], expectedState, entry.name);
      assert.equal(saved?.["attempts"], MAX_JOB_ATTEMPTS, entry.name);
      assert.equal(saved?.["error"], entry.peerOutcome === "failed" ? "peer error" : null, entry.name);

      if (entry.peerOutcome === "live") {
        assert.equal(saved?.["finished_at"], null, entry.name);

        const completed = await run(env.DB, Effect.flatMap(JobsStore, store => store.complete(SYSTEM_ACTOR, {
          id,
          attempt: MAX_JOB_ATTEMPTS,
          result_ref: "300000000000000004:88",
          now: new Date(start + 1_000).toISOString(),
        })));

        assert.equal(completed?.state, "done", entry.name);
      }

      assert.deepEqual(observed.errors, [], entry.name);
      assert.deepEqual(observed.events, [], entry.name);
      assert.deepEqual(observed.failures, [], entry.name);
    } finally {
      database.close();
    }
  }

  {
    const { database, env } = fixture();
    const id = "claim-throw-no-peer";

    observed.clear();

    try {
      seedReminder(database, id, "enqueued", MAX_JOB_ATTEMPTS - 1, now);

      const racedDb = failClaimThenRaceReread(env.DB, terminalError, () => {});
      const item = message(id);

      await consumeJobs({ messages: [item] }, { ...env, DB: racedDb }, undefined, undefined, observed.report);
      assert.deepEqual(item.result(), { acknowledged: false, retried: true });
      const saved = await run(env.DB, Effect.flatMap(JobsStore, store => store.get(SYSTEM_ACTOR, { id })));
      assert.equal(saved?.state, "enqueued");
      assert.equal(saved?.attempts, MAX_JOB_ATTEMPTS - 1);
      assert.equal(observed.events[0]?.attributes["final"], false);
    } finally {
      database.close();
    }
  }

  {
    const { database, env } = fixture();
    const runId = "600000000000000001";
    const id = `bot-run:${runId}`;
    const leaseUntil = new Date(start + 45_000).toISOString();

    observed.clear();

    try {
      database.prepare(`
        INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state)
        VALUES (?, '700000000000000001', 'tester', '300000000000000004', 'hello', ?, '2026-09-18', 'received')
      `).run(runId, now);
      database.prepare(`
        INSERT INTO bot_runs (run_id, owner, conversation_key, state, created_at)
        VALUES (?, 'runner', '300000000000000004:700000000000000001', 'queued', ?)
      `).run(runId, now);
      database.prepare(`
        INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
        VALUES (?, ?, 'bot_request_run', ?, 'enqueued', ?, ?, ?)
      `).run(id, id, JSON.stringify({ message_id: runId }), MAX_JOB_ATTEMPTS - 1, now, now);

      const delayed: string[] = [];

      const racedDb = failClaimThenRaceReread(env.DB, d1Error, async () => {
        database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'peer', lease_until = ? WHERE run_id = ?").run(leaseUntil, runId);
        await run(env.DB, Effect.flatMap(JobsStore, store => store.claim(SYSTEM_ACTOR, { id, now, stale_after_ms: 0 })));
      });

      const item = message(id);

      await consumeJobs({ messages: [item] }, { ...env, DB: racedDb, JOBS: { async send({ id: sentId }) { delayed.push(sentId); } } }, undefined, undefined, observed.report);
      assert.deepEqual(item.result(), { acknowledged: true, retried: false });
      assert.deepEqual(delayed, [id]);
      const saved = await run(env.DB, Effect.flatMap(JobsStore, store => store.get(SYSTEM_ACTOR, { id })));
      assert.equal(saved?.state, "running");
      assert.equal(saved?.attempts, MAX_JOB_ATTEMPTS);
      assert.equal(saved?.error, null);
      assert.deepEqual(observed.errors, []);
      assert.deepEqual(observed.events, []);
      assert.deepEqual(observed.failures, []);
    } finally {
      database.close();
    }
  }

  {
    const { database, env } = fixture();
    const starts = new Date(start + 10 * 60_000).toISOString();
    const ends = new Date(start + 130 * 60_000).toISOString();

    observed.clear();

    try {
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, ?, ?, 'Test Raid', 20, 'planned')").run(starts, ends);
      seedReminder(database, "owner-terminal-5", "enqueued", MAX_JOB_ATTEMPTS - 2, now);

      const item = message("owner-terminal-5");
      const transport: typeof fetch = async () => Response.json({ code: 50013 }, { status: 403 });

      await consumeJobs({ messages: [item] }, env, transport, undefined, observed.report);
      assert.deepEqual(item.result(), { acknowledged: true, retried: false });
      const saved = database.prepare("SELECT state, attempts, error FROM jobs WHERE id = 'owner-terminal-5'").get();

      assert.equal(saved?.["state"], "failed");
      assert.equal(saved?.["attempts"], MAX_JOB_ATTEMPTS - 1);
      assert.equal(saved?.["error"], "Job could not be delivered");
      assert.equal(observed.errors.length, 1);
      assert.equal(JSON.parse(observed.errors[0] ?? "{}").final, true);
      assert.equal(observed.events.length, 1);
      assert.equal(observed.failures.length, 1);
    } finally {
      database.close();
    }
  }
});

test("settleExpiredJobs skips preparation posts and retired kinds and guards concurrent bot run renewals", async t => {
  const start = Date.parse("2026-09-18T12:00:00.000Z");
  const startedAt = new Date(start).toISOString();
  const now = new Date(start + 20 * 60_000).toISOString();
  const observed = captureTelemetry(t);
  const { database, env } = fixture();
  t.after(() => database.close());

  const insertJob = database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertJob.run("prep-direct", "prep-direct", "preparation_post", "{}", "posting", MAX_JOB_ATTEMPTS, startedAt, startedAt);
  insertJob.run("retired-direct", "retired-direct", "shadow_run", "{}", "running", MAX_JOB_ATTEMPTS, startedAt, startedAt);
  insertJob.run("sentry-direct", "sentry-direct", "sentry_issue", "{}", "running", MAX_JOB_ATTEMPTS, startedAt, startedAt);

  const runId = "900000000000000001";
  database.prepare(`
    INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state)
    VALUES (?, '700000000000000001', 'tester', '300000000000000004', 'hello', ?, '2026-09-18', 'received')
  `).run(runId, startedAt);
  database.prepare(`
    INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at)
    VALUES (?, 'runner', 'c:9', 'running', 'worker', ?, ?)
  `).run(runId, new Date(start + 10 * 60_000).toISOString(), startedAt);
  insertJob.run(`bot-run:${runId}`, `bot-run:${runId}`, "bot_request_run", JSON.stringify({ message_id: runId }), "running", MAX_JOB_ATTEMPTS, startedAt, startedAt);

  let renewed = false;

  const racedDb: D1Database = {
    prepare(query: string): D1PreparedStatement {
      let statement = env.DB.prepare(query);

      if (!/\bUPDATE\s+jobs\b/iu.test(query)) return statement;

      const wrapped: D1PreparedStatement = {
        bind(...values: D1Value[]): D1PreparedStatement {
          statement = statement.bind(...values);

          return {
            ...wrapped,
            async first<T extends object>() {
              if (!renewed && values.includes(`bot-run:${runId}`)) {
                renewed = true;
                database.prepare("UPDATE bot_runs SET lease_until = ? WHERE run_id = ?").run(new Date(start + 25 * 60_000).toISOString(), runId);
              }

              return statement.first<T>();
            },
          };
        },
        run: () => statement.run(),
        first: <T extends object>() => statement.first<T>(),
        all: <T extends object>() => statement.all<T>(),
      };

      return wrapped;
    },
  };

  const racedEnv = { ...env, DB: racedDb };
  await withTestStores(racedEnv, stores => settleExpiredJobs(racedEnv, now, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), stores, observed.report));

  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'prep-direct'").get()?.["state"], "posting");
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'retired-direct'").get()?.["state"], "running");
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'sentry-direct'").get()?.["state"], "failed");
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(`bot-run:${runId}`)?.["state"], "running");
  assert.equal(observed.errors.length, 1);
  assert.deepEqual(observed.events, []);
  assert.deepEqual(observed.failures, []);
});

test("consumeJobs shares one Discord global limit across jobs in one batch without an injected limit", async t => {
  const { database, env } = fixture();
  t.after(() => database.close());
  const started = Date.parse("2026-12-16T00:00:00.000Z");
  let monotonicNanos = 1_000_000_000n;
  t.mock.method(process.hrtime, "bigint", () => monotonicNanos);
  t.mock.timers.enable({ apis: ["Date"], now: started });
  const now = new Date(started).toISOString();

  for (const [id, replyId] of [["500000000000000001", "600000000000000001"], ["500000000000000002", "600000000000000002"]] as const) {
    database.prepare(`
      INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reply_id)
      VALUES (?, '400000000000000001', 'officer-tag', '300000000000000009', 'update', ?, '2026-12-16', 'filed', ?)
    `).run(id, now, replyId);
    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES (?, ?, 'discord_admin_controls', ?, 'enqueued', 0, ?, ?)
    `).run(`ctrl-${id}`, `ctrl-${id}`, JSON.stringify({ message_id: id }), now, now);
  }

  let calls = 0;
  const retryAfterValues: (number | undefined)[] = [];

  const transport: typeof fetch = async () => {
    calls += 1;

    return Response.json({ retry_after: 90, global: true }, { status: 429 });
  };

  const report = createTelemetry({
    event() {},
    failure(_area, _step, _code, cause) {
      retryAfterValues.push(cause instanceof AdminHttpError ? cause.retryAfterMs : undefined);

      if (retryAfterValues.length === 1) {
        monotonicNanos += 30_000_000_000n;
        t.mock.timers.setTime(started + 30_000);
      }
    },
    step(_area, _step, run) { return run(); },
  });

  const first = message("ctrl-500000000000000001");
  const second = message("ctrl-500000000000000002");

  await consumeJobs({ messages: [first, second] }, env, transport, undefined, report);

  assert.equal(calls, 1, "the second job must not send while the batch global limit is active");
  assert.deepEqual(retryAfterValues, [90_000, 60_000]);
  assert.deepEqual(first.result(), { acknowledged: false, retried: true });
  assert.deepEqual(second.result(), { acknowledged: false, retried: true });
});

for (const scenario of [
  { name: "a terminal Discord 403", attempts: 0, status: 403, body: { code: 50013 } },
  { name: "a sixth-attempt Discord 503", attempts: 5, status: 503, body: {} },
]) {
  test(`${scenario.name} fails a raid command post that released its claim`, async t => {
    const { database, env } = fixture();
    const now = new Date().toISOString();
    const payload = JSON.stringify({ channel_id: "300000000000000004", message: { content: "synthetic post" } });

    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES ('released-post', 'released-post', 'raid_command_post', ?, 'enqueued', ?, ?, ?)
    `).run(payload, scenario.attempts, now, now);
    const item = message("released-post");
    const transport: typeof fetch = async () => Response.json(scenario.body, { status: scenario.status });
    captureTelemetry(t);
    await consumeJobs({ messages: [item] }, env, transport);

    const saved = database.prepare("SELECT state, error FROM jobs WHERE id = 'released-post'").get();
    assert.deepEqual(item.result(), { acknowledged: true, retried: false });
    assert.equal(saved?.["state"], "failed");
    assert.equal(saved?.["error"], "Job could not be delivered");
    database.close();
  });
}

test("queue lookup failure emits queue_lookup_retry without duplicate exception and retries even if telemetry throws", async t => {
  const { database, env } = fixture();
  database.close();
  const observed = captureTelemetry(t);
  const first = message("lookup-unavailable");

  await consumeJobs({ messages: [first] }, env, undefined, undefined, observed.report);

  assert.deepEqual(first.result(), { acknowledged: false, retried: true });
  assert.equal(first.delay(), 30);
  assert.equal(observed.events.length, 1);
  assert.equal(observed.events[0]?.name, "queue_lookup_retry");
  assert.equal(observed.events[0]?.attributes["delay_seconds"], 30);
  assert.match(String(observed.events[0]?.attributes["code"]), /^[a-z0-9_:]+$/u);
  assert.deepEqual(observed.failures, []);

  const throwing = createTelemetry({
    event() { throw new Error("telemetry failed"); },
    failure() { throw new Error("telemetry failed"); },
    step() { throw new Error("telemetry failed"); },
  });

  const second = message("lookup-unavailable-throwing");

  await consumeJobs({ messages: [second] }, env, undefined, undefined, throwing);

  assert.deepEqual(second.result(), { acknowledged: false, retried: true });
  assert.equal(second.delay(), 30);
});

test("queue lookup failure with a circular error cause still retries and classifies as unknown", async t => {
  const { database, env } = fixture();
  t.after(() => database.close());
  const observed = captureTelemetry(t);
  const circular = new Error("outer lookup failure");
  const inner = new Error("inner lookup failure", { cause: circular });
  circular.cause = inner;

  const failingDb: D1Database = {
    prepare() {
      throw circular;
    },
  };

  const item = message("lookup-circular");

  await consumeJobs({ messages: [item] }, { ...env, DB: failingDb }, undefined, undefined, observed.report);

  assert.deepEqual(item.result(), { acknowledged: false, retried: true });
  assert.equal(item.delay(), 30);
  assert.deepEqual(observed.events, [{ name: "queue_lookup_retry", attributes: { code: "unknown", delay_seconds: 30 } }]);
  assert.deepEqual(observed.failures, []);
});

test("last-pull transient failure retries before raid end", async t => {
  const { database, env } = fixture();
  t.after(() => database.close());
  const startMs = Date.parse("2026-12-14T02:00:00.000Z");
  const endMs = Date.parse("2026-12-14T04:00:00.000Z");
  const openMs = endMs - 10 * 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: openMs });
  captureTelemetry(t);

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', 20, 0, 'live')")
    .run(new Date(startMs).toISOString(), new Date(endMs).toISOString());
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('raid_last_pull:1', 'raid_last_pull:1', 'raid_last_pull', '{"raid_id":1}', 'enqueued', 0, ?, ?)
  `).run(new Date(openMs).toISOString(), new Date(openMs).toISOString());

  let listAttempts = 0;
  let postAttempts = 0;

  const transport: typeof fetch = async (_input, init) => {
    if ((init?.method ?? "GET") === "GET") {
      listAttempts += 1;

      if (listAttempts === 1) return Response.json({ message: "unavailable" }, { status: 503 });

      return Response.json([]);
    }

    postAttempts += 1;

    return Response.json({ id: "600000000000000081", channel_id: env.DISCORD_RAID_CHANNEL_ID });
  };

  const first = message("raid_last_pull:1");
  await consumeJobs({ messages: [first] }, env, transport);
  assert.deepEqual(first.result(), { acknowledged: false, retried: true });
  assert.equal(first.delay(), 30, "transient last-pull failure retries in 30 seconds");
  assert.equal(postAttempts, 0);

  t.mock.timers.setTime(openMs + 30_000);
  const second = message("raid_last_pull:1");
  await consumeJobs({ messages: [second] }, env, transport);
  assert.deepEqual(second.result(), { acknowledged: true, retried: false });
  assert.equal(postAttempts, 1);
  assert.deepEqual(
    { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_last_pull:1'").get() },
    { state: "done", result_ref: `${env.DISCORD_RAID_CHANNEL_ID}:600000000000000081` },
  );

  const officersEnv = { ...env, DISCORD_OFFICERS_CHANNEL_ID: "300000000000000009" };
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('raid_last_pull_officers:1', 'raid_last_pull_officers:1', 'raid_last_pull_officers', '{"raid_id":1}', 'enqueued', 0, ?, ?)
  `).run(new Date(openMs).toISOString(), new Date(openMs).toISOString());

  const retryLater = message("raid_last_pull_officers:1");
  await consumeJobs({ messages: [retryLater] }, officersEnv, async () => Response.json({ retry_after: 45 }, { status: 429, headers: { "retry-after": "45" } }));
  assert.deepEqual(retryLater.result(), { acknowledged: false, retried: true });
  assert.equal(retryLater.delay(), 45, "Discord rate limit retry-after is honored");

  const nearEndMs = endMs - 40_000;
  t.mock.timers.setTime(nearEndMs);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (2, ?, ?, 'Hyjal Summit', 20, 0, 'live')")
    .run(new Date(startMs).toISOString(), new Date(endMs).toISOString());
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('raid_last_pull:2', 'raid_last_pull:2', 'raid_last_pull', '{"raid_id":2}', 'enqueued', 0, ?, ?)
  `).run(new Date(nearEndMs).toISOString(), new Date(nearEndMs).toISOString());

  const transientNearEnd = message("raid_last_pull:2");
  await consumeJobs({ messages: [transientNearEnd] }, env, async () => Response.json({ message: "unavailable" }, { status: 503 }));
  assert.deepEqual(transientNearEnd.result(), { acknowledged: false, retried: true });
  assert.equal(transientNearEnd.delay(), 30, "ordinary 30s retry still fits with 40s remaining");

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (3, ?, ?, 'Hyjal Summit', 20, 0, 'live')")
    .run(new Date(startMs).toISOString(), new Date(endMs).toISOString());
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('raid_last_pull:3', 'raid_last_pull:3', 'raid_last_pull', '{"raid_id":3}', 'enqueued', 0, ?, ?)
  `).run(new Date(nearEndMs).toISOString(), new Date(nearEndMs).toISOString());

  const rateLimitedTransport: typeof fetch = async () => Response.json({ retry_after: 45 }, { status: 429, headers: { "retry-after": "45" } });

  const expiredByDeadline = message("raid_last_pull:3");
  await consumeJobs({ messages: [expiredByDeadline] }, env, rateLimitedTransport);
  assert.deepEqual(expiredByDeadline.result(), { acknowledged: true, retried: false });
  assert.deepEqual(
    { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_last_pull:3'").get() },
    { state: "done", result_ref: "skipped:expired" },
  );
});

test("maintenance respects last-pull rate-limit retry-after delay", async t => {
  const sent: string[] = [];
  const { database, env: baseEnv } = fixture();
  const env: Env = { ...baseEnv, JOBS: { async send(item: { readonly id: string }) { sent.push(item.id); } } };
  t.after(() => database.close());

  const startMs = Date.parse("2026-12-14T02:00:00.000Z");
  const endMs = Date.parse("2026-12-14T04:00:00.000Z");
  const openMs = endMs - 10 * 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: openMs });
  captureTelemetry(t);

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', 20, 0, 'live')")
    .run(new Date(startMs).toISOString(), new Date(endMs).toISOString());
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('raid_last_pull:1', 'raid_last_pull:1', 'raid_last_pull', '{"raid_id":1}', 'enqueued', 0, ?, ?)
  `).run(new Date(openMs).toISOString(), new Date(openMs).toISOString());

  let discordCalls = 0;

  const rateLimited: typeof fetch = async () => {
    discordCalls += 1;

    return Response.json({ retry_after: 360 }, { status: 429, headers: { "retry-after": "360" } });
  };

  const first = message("raid_last_pull:1");
  await consumeJobs({ messages: [first] }, env, rateLimited);
  assert.deepEqual(first.result(), { acknowledged: false, retried: true });
  assert.equal(first.delay(), 360);

  t.mock.timers.setTime(openMs + 300_000);
  await run(env, runRaidMaintenance(env, new Date(openMs + 300_000).toISOString(), noopTelemetry));
  assert.deepEqual(sent, [], "maintenance must not re-enqueue before the 360s rate limit expires");

  const earlyDelivery = message("raid_last_pull:1");
  await consumeJobs({ messages: [earlyDelivery] }, env, rateLimited);
  assert.equal(discordCalls, 1, "early delivery must not hit Discord before retry-after");
  assert.deepEqual(earlyDelivery.result(), { acknowledged: false, retried: true });
  assert.equal(earlyDelivery.delay(), 60);

  t.mock.timers.setTime(openMs + 360_000);
  const ready = message("raid_last_pull:1");

  await consumeJobs({ messages: [ready] }, env, async (_input, init) => {
    if ((init?.method ?? "GET") === "GET") return Response.json([]);

    return Response.json({ id: "600000000000000088", channel_id: env.DISCORD_RAID_CHANNEL_ID });
  });

  assert.deepEqual(ready.result(), { acknowledged: true, retried: false });
  assert.deepEqual(
    { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_last_pull:1'").get() },
    { state: "done", result_ref: `${env.DISCORD_RAID_CHANNEL_ID}:600000000000000088` },
  );
});

test("lost response near raid end still recovers accepted receipt after deadline", async t => {
  const { database, env } = fixture();
  t.after(() => database.close());
  const startMs = Date.parse("2026-12-14T02:00:00.000Z");
  const endMs = Date.parse("2026-12-14T04:00:00.000Z");
  const nearEndMs = endMs - 15_000;
  t.mock.timers.enable({ apis: ["Date"], now: nearEndMs });
  captureTelemetry(t);

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', 20, 0, 'live')")
    .run(new Date(startMs).toISOString(), new Date(endMs).toISOString());
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('raid_last_pull:1', 'raid_last_pull:1', 'raid_last_pull', '{"raid_id":1}', 'enqueued', 0, ?, ?)
  `).run(new Date(nearEndMs).toISOString(), new Date(nearEndMs).toISOString());

  const channel = env.DISCORD_RAID_CHANNEL_ID;
  const messages: { id: string; channel_id: string; author: { id: string }; content?: string | undefined }[] = [];
  let postCalls = 0;

  const transport: typeof fetch = async (_input, init) => {
    if ((init?.method ?? "GET") === "GET") return Response.json([...messages].reverse());
    postCalls += 1;
    const raw = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String) }))(JSON.parse(String(init?.body ?? "{}")));
    messages.push({ id: "600000000000000095", channel_id: channel, author: { id: env.DISCORD_APPLICATION_ID }, content: raw.content });

    return Response.json({ message: "lost reply" }, { status: 503 });
  };

  const first = message("raid_last_pull:1");
  await consumeJobs({ messages: [first] }, env, transport);
  assert.equal(postCalls, 1);
  assert.deepEqual(first.result(), { acknowledged: false, retried: true }, "uncertain post near raid end must retry recovery instead of expiring");
  assert.equal(first.delay(), 30);

  t.mock.timers.setTime(endMs + 15_000);
  const second = message("raid_last_pull:1");
  await consumeJobs({ messages: [second] }, env, transport);
  assert.equal(postCalls, 1, "recovery after raid end must not send a second message");
  assert.deepEqual(second.result(), { acknowledged: true, retried: false });
  assert.deepEqual(
    { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_last_pull:1'").get() },
    { state: "done", result_ref: `${channel}:600000000000000095` },
  );
});

test("last-pull accepted post survives a lost response", async t => {
  const { database, env } = fixture();
  t.after(() => database.close());
  const startMs = Date.parse("2026-12-14T02:00:00.000Z");
  const endMs = Date.parse("2026-12-14T04:00:00.000Z");
  const openMs = endMs - 10 * 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: openMs });
  captureTelemetry(t);

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', 20, 0, 'live')")
    .run(new Date(startMs).toISOString(), new Date(endMs).toISOString());
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('raid_last_pull:1', 'raid_last_pull:1', 'raid_last_pull', '{"raid_id":1}', 'enqueued', 0, ?, ?)
  `).run(new Date(openMs).toISOString(), new Date(openMs).toISOString());

  const channel = env.DISCORD_RAID_CHANNEL_ID;
  const messages: { id: string; channel_id: string; author: { id: string }; content?: string | undefined }[] = [];
  let postCalls = 0;

  const transport: typeof fetch = async (_input, init) => {
    if ((init?.method ?? "GET") === "GET") {
      return Response.json([...messages].reverse());
    }

    postCalls += 1;
    const raw = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String) }))(JSON.parse(String(init?.body ?? "{}")));
    messages.push({
      id: "600000000000000091",
      channel_id: channel,
      author: { id: env.DISCORD_APPLICATION_ID },
      content: raw.content,
    });

    return Response.json({ message: "lost reply" }, { status: 503 });
  };

  const first = message("raid_last_pull:1");
  await consumeJobs({ messages: [first] }, env, transport);
  assert.equal(postCalls, 1);
  assert.deepEqual(first.result(), { acknowledged: false, retried: true });
  assert.equal(first.delay(), 30);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'raid_last_pull:1'").get()?.["n"], 1);

  t.mock.timers.setTime(openMs + 30_000);
  const second = message("raid_last_pull:1");
  await consumeJobs({ messages: [second] }, env, transport);
  assert.equal(postCalls, 1, "recovery finds the accepted post without sending a duplicate");
  assert.deepEqual(second.result(), { acknowledged: true, retried: false });
  assert.deepEqual(
    { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_last_pull:1'").get() },
    { state: "done", result_ref: `${channel}:600000000000000091` },
  );

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (2, ?, ?, 'Hyjal Summit', 20, 0, 'live')")
    .run(new Date(startMs).toISOString(), new Date(endMs).toISOString());
  const crashedAt = new Date(openMs).toISOString();
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('raid_last_pull:2', 'raid_last_pull:2', 'raid_last_pull', '{"raid_id":2}', 'posting', 1, ?, ?)
  `).run(crashedAt, crashedAt);
  database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, origin, updated_at) VALUES ('raid_last_pull:2', ?, NULL, 'attempt', ?)")
    .run(channel, crashedAt);

  const staleMsg = withHiddenMarker({ content: "Last pull window." }, "tiger-team:job:raid_last_pull:2").content ?? "";
  messages.push({ id: "600000000000000092", channel_id: channel, author: { id: env.DISCORD_APPLICATION_ID }, content: staleMsg });

  t.mock.timers.setTime(openMs + 59_000);
  const beforeStale = message("raid_last_pull:2");
  await consumeJobs({ messages: [beforeStale] }, env, transport);
  assert.deepEqual(beforeStale.result(), { acknowledged: false, retried: true });
  assert.equal(beforeStale.delay(), 60);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'raid_last_pull:2'").get()?.["n"], 1);

  t.mock.timers.setTime(openMs + 60_000);
  const afterStale = message("raid_last_pull:2");
  await consumeJobs({ messages: [afterStale] }, env, transport);
  assert.equal(postCalls, 1, "stale 60s recovery finds the accepted post without resending");
  assert.deepEqual(afterStale.result(), { acknowledged: true, retried: false });
  assert.deepEqual(
    { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_last_pull:2'").get() },
    { state: "done", result_ref: `${channel}:600000000000000092` },
  );
});
