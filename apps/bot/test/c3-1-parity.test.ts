import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { countD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import worker, { consumeJobs, type Env } from "../src/index.ts";
import { processLivePullJob, runLivePullWatcher } from "../src/live-pulls.ts";
import { D1Failed } from "../src/stores/d1.ts";
import type { JobRecord } from "../src/stores/jobs-store.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { FORUM, GUILD_ID, NIGHT_TICKS, stack } from "./live-pull-fixture.ts";
import { run, runExit } from "./run-effect.ts";
import { ENV_SECRETS } from "./warcraftlogs-fixture.ts";

const LIVE_PULL_JOB_KIND = "live_pull_analysis";

function makeWorkerEnv(live: ReturnType<typeof stack>, db: Env["DB"]): Env {
  const base: Env = {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: db,
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "00".repeat(32),
    DISCORD_CLIENT_SECRET: "s",
    DISCORD_APPLICATION_ID: live.env.DISCORD_APPLICATION_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_BOT_TOKEN: live.env.DISCORD_BOT_TOKEN,
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000002",
    DISCORD_RAID_CHANNEL_ID: "300000000000000002",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000002",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000002",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_LIVE_PULLS_FORUM_ID: FORUM,
    FILES: { async get() { return null; } },
    FORM_SECRET: "synthetic-form-secret-at-least-32-chars",
    JOBS: live.env.JOBS ?? { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("no AI"); } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
    ...ENV_SECRETS,
  };

  if (live.env.PI_AGENT !== undefined) {
    return { ...base, PI_AGENT: live.env.PI_AGENT };
  }

  return base;
}

test("C3-1 one live pull tick queues, consumes and completes the pull job", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const live = stack();
  t.after(() => { live.f.database.close(); });

  const previousFetch = globalThis.fetch;
  globalThis.fetch = live.transport;
  t.after(() => { globalThis.fetch = previousFetch; });

  const counted = countD1(live.f.db);
  const env = makeWorkerEnv(live, counted);
  const { DB: _db, ...liveEffectEnv } = live.env;
  const firstTick = NIGHT_TICKS[0];
  assert.ok(firstTick !== undefined);

  const jobStates = () => live.f.database.prepare("SELECT id, state FROM jobs WHERE id LIKE 'live-pull:%' ORDER BY id").all().map(row => ({ ...row }));

  const idleAt = "2026-12-14T02:01:00.000Z";
  live.wcl.clock = Date.parse(idleAt);
  await worker.scheduled({ scheduledTime: Date.parse(idleAt) }, env);
  assert.deepEqual(live.jobs.sent, []);

  live.wcl.clock = Date.parse(firstTick);

  await run(counted, runLivePullWatcher(
    liveEffectEnv,
    firstTick,
    withDiscordGlobalLimit(live.transport, createDiscordGlobalLimit()),
  ));

  const firstJobId = live.jobs.sent[0];
  assert.ok(firstJobId !== undefined);
  assert.deepEqual(jobStates(), [{ id: firstJobId, state: "enqueued" }]);

  const activeAt = "2026-12-14T02:11:00.000Z";
  live.wcl.clock = Date.parse(activeAt);
  await worker.scheduled({ scheduledTime: Date.parse(activeAt) }, env);
  assert.deepEqual(live.jobs.sent, [firstJobId]);

  await consumeJobs({
    queue: "tiger-team-jobs",
    messages: [{ body: { id: firstJobId }, ack() {}, retry() {} }],
  }, env, live.transport);
  assert.deepEqual(jobStates(), [{ id: firstJobId, state: "done" }]);

  const fullAt = "2026-12-14T02:15:00.000Z";
  live.wcl.clock = Date.parse(fullAt);
  const before = counted.counts();
  await worker.scheduled({ scheduledTime: Date.parse(fullAt) }, env).catch(() => undefined);
  assert.deepEqual(jobStates().map(job => job.state), ["done", "enqueued"]);
  assert.ok(counted.counts().statements - before.statements < 2_000);
});

test("C3-1 processLivePullJob retries and returns a typed failure on malformed JSON payload", async t => {
  t.mock.method(console, "warn", () => {});

  const live = stack();
  t.after(() => { live.f.database.close(); });

  const now = "2026-12-14T02:20:00.000Z";
  const jobId = "live-pull:malformed:1";
  live.f.database.prepare(
    "INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'enqueued', 0, ?, ?)",
  ).run(jobId, jobId, LIVE_PULL_JOB_KIND, "{bad-json", now, now);

  const job: JobRecord = {
    id: jobId,
    job_key: jobId,
    kind: LIVE_PULL_JOB_KIND,
    payload: "{bad-json",
    state: "enqueued",
    attempts: 0,
    lease: 0,
    result_ref: null,
    error: null,
    created_at: now,
    updated_at: now,
    finished_at: null,
  };

  const { DB: _db, ...liveEffectEnv } = live.env;
  const transport = withDiscordGlobalLimit(live.transport, createDiscordGlobalLimit());
  const exit = await runExit(live.f.db, processLivePullJob(job, liveEffectEnv, transport, now));

  if (!Exit.isFailure(exit)) assert.fail("expected typed failure exit");
  assert.equal(Cause.hasFails(exit.cause), true);
  assert.equal(Cause.hasDies(exit.cause), false);
  const failure = Cause.squash(exit.cause);
  assert.ok(failure instanceof D1Failed);
  assert.equal(failure.operation, "live-pulls.decodePayload");

  const row = live.f.database.prepare("SELECT state, attempts FROM jobs WHERE id = ?").get(jobId);
  assert.deepEqual(row === undefined ? undefined : { ...row }, { state: "created", attempts: 1 });
});
