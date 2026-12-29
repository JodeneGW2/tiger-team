import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database, D1PreparedStatement, D1Value } from "@tiger/core/d1-types";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { createTelemetry, type TelemetryAttributes } from "@tiger/core/telemetry";
import worker, { consumeJobs, type Env } from "../src/index.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import { RunStore } from "../src/stores/run-store.ts";
import { rankRoleMap } from "../src/rank-role-sync.ts";
import { TickScheduleStore } from "../src/stores/tick-schedule-store.ts";
import { saveRuns } from "../src/tick-schedule.ts";
import { run } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { CLASS_IDS, MEMBER_ROLE_SETTINGS, RAID_IDS } from "./member-role-fixtures.ts";
import { feed, feedItem, patchbotFixture } from "./patchbot-fixture.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { FakePi } from "./live-pull-fixture.ts";
import { ENV_SECRETS } from "./warcraftlogs-fixture.ts";

function scheduledEnv(at: ReturnType<typeof patchbotFixture>, db: D1Database, assets: Env["ASSETS"]): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...at.env,
    ...MEMBER_ROLE_SETTINGS,
    DB: db,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    DISCORD_RANK_ROLE_IDS: PROD_VARS.DISCORD_RANK_ROLE_IDS,
    DISCORD_GM_ROLE_ID: PROD_VARS.DISCORD_GM_ROLE_ID,
    DISCORD_DUTY_ROLE_IDS: PROD_VARS.DISCORD_DUTY_ROLE_IDS,
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
    ASSETS: assets,
    DISCORD_PUBLIC_KEY: "local-public-key",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_CLIENT_SECRET: "local-client-secret",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_RAID_CHANNEL_ID: "300000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    FILES: { async get() { return null; } },
    FORM_SECRET: "local-form-secret-at-least-32-characters",
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("Scheduled test must not call AI"); } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
  };
}

for (const failure of ["no-gm", "database-error", "knowledge-error", "expiry-error"] as const) {
  test(`a founding pass failure (${failure}) does not stop scheduled maintenance`, async t => {
    const at = patchbotFixture();
    const realFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = realFetch; at.close(); });
    const warnings = t.mock.method(console, "warn", () => {});
    const queries: string[] = [];
    let knowledgeFinished = false;
    const batch = at.env.DB.batch;
    assert.ok(batch);

    const db: D1Database = {
      prepare(query) {
        queries.push(query);

        if (failure === "knowledge-error" && query.startsWith("DELETE FROM bot_messages WHERE")) assert.equal(knowledgeFinished, true, "later job groups wait for the current group");

        if (failure === "database-error" && query.includes("job_key = ? AND state = 'done'")) throw new Error("Private database error");

        if (failure === "expiry-error" && query.startsWith("DELETE FROM bot_messages WHERE")) throw new Error("D1_ERROR: Private cleanup payload");

        return at.env.DB.prepare(query);
      },
    };

    db.batch = batch.bind(at.env.DB);

    const assets = { fetch: async () => {
      if (failure === "knowledge-error") {
        await new Promise<void>(resolve => setTimeout(resolve, 30));
        knowledgeFinished = true;
        throw new Error("Private asset error");
      }

      return new Response("Not found", { status: 404 });
    } };

    const env = scheduledEnv(at, db, assets);

    routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
    await at.setFeed(feed(feedItem(1, "Forever", "2026-10-03T21:00:00Z")));

    if (failure === "knowledge-error" || failure === "expiry-error") {
      await assert.rejects(worker.scheduled({ scheduledTime: Date.parse("2026-10-03T22:00:00Z") }, env), failure === "knowledge-error" ? /knowledge index \(unknown\)/u : /history cleanup \(database:other\)/u);
      const logs = at.database.prepare("SELECT line FROM bot_log_events WHERE key LIKE 'background-run:%'").all();
      assert.ok(logs.some(row => row.line === `• Background run failed: ${failure === "knowledge-error" ? "knowledge index (unknown)" : "history cleanup (database:other)"}.`));
      assert.doesNotMatch(JSON.stringify(logs), /Private asset error|Private cleanup payload/u);
    } else await worker.scheduled({ scheduledTime: Date.parse("2026-10-03T22:00:00Z") }, env);
    const warningLines = warnings.mock.calls.map(call => call.arguments);
    const jobWarning = failure === "knowledge-error" || failure === "expiry-error" ? [[JSON.stringify({ event: "background_run_failed", job: failure === "knowledge-error" ? "knowledge index" : "history cleanup", failure: failure === "knowledge-error" ? "unknown" : "database:other" })]] : [];
    assert.deepEqual(warningLines, [[JSON.stringify({ event: "founding_ranks", outcome: "failed" })], ...jobWarning]);
    assert.doesNotMatch(JSON.stringify(warningLines), /Private asset error|Private cleanup payload/u);
    assert.ok(queries.some(query => /FROM applications\b/u.test(query)), "application maintenance runs");
    assert.ok(queries.some(query => /FROM raids\b/u.test(query)), "raid maintenance runs");
    assert.ok(at.database.prepare("SELECT last_slot FROM member_reconciliation WHERE id = 1").get()?.["last_slot"] === Math.floor(Date.parse("2026-10-03T22:00:00Z") / 300_000), "the reconciler completes its slot");
    assert.equal(at.posts().length, 1, "patchbot maintenance posts through fake Discord");
  });
}

function tickFixture(t: TestContext) {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });

  return at;
}

interface Outage {
  error: string | null;
}

function outageEnv(at: ReturnType<typeof patchbotFixture>, outage: Outage, state: Map<string, string> | undefined): Env {
  const batch = at.env.DB.batch;
  assert.ok(batch);

  const db: D1Database = {
    prepare(query) {
      if (outage.error !== null && query.startsWith("DELETE FROM bot_messages WHERE")) throw new Error(outage.error);

      return at.env.DB.prepare(query);
    },
  };

  db.batch = batch.bind(at.env.DB);

  const env = scheduledEnv(at, db, { fetch: async () => new Response("Not found", { status: 404 }) });

  if (state === undefined) return env;

  return { ...env, TICK_STATE: tickState(state) };
}

function tickState(state: Map<string, string>) {
  return {
    async get(key: string) {
      const value = state.get(key);

      return value === undefined ? null : { async text() { return value; } };
    },
    async put(key: string, value: string) {
      state.set(key, value);

      return null;
    },
    async delete(key: string) { state.delete(key); },
  };
}

const INTERNAL = "D1_ERROR: internal error; reference = e_private";

const STREAK_KEY = "ops/transient-streak.json";

function streakOf(state: Map<string, string>): number | undefined {
  const value = state.get(STREAK_KEY);

  // SAFETY: recordTransientTick writes only JSON objects with a numeric count.
  return value === undefined ? undefined : (JSON.parse(value) as { readonly count: number }).count;
}

const tickTime = (index: number) => Date.parse("2026-10-03T22:00:00Z") + index * 5 * 60_000;

const NEXT_HOUR = 3_600_000;

test("a D1 outage of one or two ticks only warns, and the third tick in a row raises the alert", async t => {
  const at = tickFixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const state = new Map<string, string>();
  const outage: Outage = { error: INTERNAL };
  const env = outageEnv(at, outage, state);
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  await worker.scheduled({ scheduledTime: tickTime(0) }, env);
  assert.equal(streakOf(state), 1);
  const lines = warnings.mock.calls.map(call => String(call.arguments[0]));
  assert.ok(lines.includes(JSON.stringify({ event: "background_run_failed", job: "history cleanup", failure: "database:internal" })));
  assert.ok(lines.includes(JSON.stringify({ event: "background_run_transient", failures: 1, streak: 1 })));
  assert.doesNotMatch(lines.join("\n"), /e_private/u);
  assert.equal(at.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key LIKE 'background-run:%'").get()?.["n"], 0, "officers get no bot log line for a platform error");

  await worker.scheduled({ scheduledTime: tickTime(1) }, env);
  assert.equal(streakOf(state), 2);
  await assert.rejects(worker.scheduled({ scheduledTime: tickTime(2) }, env), /^Error: Background run failed: history cleanup \(database:internal\)\.$/u);
  assert.equal(streakOf(state), 3);
  await assert.rejects(worker.scheduled({ scheduledTime: tickTime(3) }, env), /database:internal/u, "a longer outage keeps alerting");
});

test("a clean tick ends the streak, so two short outages never alert", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const state = new Map<string, string>();
  const outage: Outage = { error: INTERNAL };
  const env = outageEnv(at, outage, state);
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  await worker.scheduled({ scheduledTime: tickTime(0) }, env);
  await worker.scheduled({ scheduledTime: tickTime(1) }, env);
  outage.error = null;
  await worker.scheduled({ scheduledTime: tickTime(2) }, env);
  assert.equal(state.has(STREAK_KEY), false, "the clean tick clears the streak");
  outage.error = INTERNAL;
  await worker.scheduled({ scheduledTime: tickTime(3) + NEXT_HOUR }, env);
  await worker.scheduled({ scheduledTime: tickTime(4) + NEXT_HOUR }, env);
  assert.equal(streakOf(state), 2);
});

test("a tick with a real failure still raises it at once, and so does a transient failure with no readable streak", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const state = new Map<string, string>();
  const env = outageEnv(at, { error: INTERNAL }, state);
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  const mixed: Env = { ...env, ASSETS: { fetch: async () => { throw new Error("Private asset error"); } } };
  await assert.rejects(worker.scheduled({ scheduledTime: tickTime(0) }, mixed), /knowledge index \(unknown\)/u);
  assert.equal(streakOf(state), 1, "the platform error still counts");
  assert.ok(at.database.prepare("SELECT line FROM bot_log_events WHERE key LIKE 'background-run:knowledge%'").get(), "the real failure is in the bot log");

  const withoutState: Env = { ...outageEnv(at, { error: INTERNAL }, undefined) };
  Reflect.deleteProperty(withoutState, "TICK_STATE");
  assert.equal("TICK_STATE" in withoutState, false);
  await assert.rejects(worker.scheduled({ scheduledTime: tickTime(1) }, withoutState), /history cleanup \(database:internal\)/u);

  const brokenState: Env = { ...withoutState, TICK_STATE: { async get() { throw new Error("Store unavailable"); }, async put() { return null; }, async delete() {} } };
  await assert.rejects(worker.scheduled({ scheduledTime: tickTime(2) }, brokenState), /history cleanup \(database:internal\)/u);
});

test("a real failure after the job loop still records the streak, so it cannot hide an outage tick", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const state = new Map<string, string>();
  const outage: Outage = { error: INTERNAL };
  const env = outageEnv(at, outage, state);
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  const db = env.DB;

  const boardFault: D1Database = { ...db, prepare(query) {
    if (query.includes("json_extract(settings.value, '$.run')")) throw new Error("Private board fault");

    return db.prepare(query);
  } };

  const faulty: Env = { ...env, DB: boardFault };

  await worker.scheduled({ scheduledTime: tickTime(0) }, env);
  await assert.rejects(worker.scheduled({ scheduledTime: tickTime(3) }, faulty), /^Error: Background run failed: welcome board \(unknown\)\.$/u);
  assert.equal(streakOf(state), 2, "the tick with the real failure still counts its platform error");
  await assert.rejects(worker.scheduled({ scheduledTime: tickTime(4) }, env), /database:internal/u, "the third outage tick in a row alerts");
});

function countedEnv(at: ReturnType<typeof patchbotFixture>, readFails = false) {
  const counts = { cleanup: 0, knowledge: 0, requestIndex: 0, health: 0, liveWatch: 0 };
  const batch = at.env.DB.batch;
  assert.ok(batch);

  const db: D1Database = {
    prepare(query) {
      if (query.startsWith("DELETE FROM bot_messages WHERE")) counts.cleanup++;

      if (query.startsWith("DELETE FROM past_requests_fts")) counts.requestIndex++;

      if (query.startsWith("SELECT id AS application_id FROM applications WHERE card_id IS NULL")) counts.health++;

      if (query.startsWith("SELECT scope, group_id, report_code FROM live_watch")) counts.liveWatch++;

      if (readFails && query.includes("key >= ?")) throw new Error("Private schedule error");

      return at.env.DB.prepare(query);
    },
  };

  db.batch = batch.bind(at.env.DB);

  const assets = { fetch: async () => { counts.knowledge++;

    return new Response("Not found", { status: 404 }); } };

  const env = scheduledEnv(at, db, assets);

  return { counts, env };
}

test("a slow task runs on the first tick of its slot, and a task that is not slow runs on every tick", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { counts, env } = countedEnv(at);
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  for (let tick = 0; tick < 24; tick++) await worker.scheduled({ scheduledTime: tickTime(tick) }, env);

  assert.equal(counts.cleanup, 2, "the hourly cleanup runs at 22:00 and 23:00");
  assert.equal(counts.knowledge, 8, "the knowledge index runs every 15 minutes");
  assert.equal(counts.requestIndex, 8, "the request index runs every 15 minutes");
  assert.equal(counts.health, 24, "the health check runs on every tick");
  const marks = at.database.prepare("SELECT key, value FROM settings WHERE key LIKE 'tick:%' ORDER BY key").all();
  assert.equal(marks.find(mark => mark["key"] === "tick:history cleanup")?.["value"], "2026-10-03T23:00:00.000Z");
  assert.equal(marks.find(mark => mark["key"] === "tick:welcome board")?.["value"], "2026-10-03T23:45:00.000Z");
  assert.equal(marks.some(mark => mark["key"] === "tick:reminders"), false, "a task on every tick keeps no record");
});

test("a slow task that fails is due again on the next tick, and an unreadable schedule runs every task", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const failing = outageEnv(at, { error: INTERNAL }, undefined);
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: failing.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  await assert.rejects(worker.scheduled({ scheduledTime: tickTime(0) }, failing), /history cleanup/u);
  await assert.rejects(worker.scheduled({ scheduledTime: tickTime(1) }, failing), /history cleanup/u);
  assert.equal(at.database.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'tick:history cleanup'").get()?.["n"], 0, "a failed run leaves no record");

  const { counts, env } = countedEnv(at, true);

  for (let tick = 0; tick < 6; tick++) await worker.scheduled({ scheduledTime: tickTime(tick) }, env);

  assert.equal(counts.cleanup, 6, "without a readable schedule every task runs on every tick");
});

test("an older tick that finishes late keeps the newer run time", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  const older = new Date(tickTime(0)).toISOString();
  const newer = new Date(tickTime(3)).toISOString();
  const read = at.database.prepare("SELECT value, updated_at FROM settings WHERE key = 'tick:welcome board'");

  await run(at.env.DB, saveRuns(["welcome board"], newer));
  await run(at.env.DB, saveRuns(["welcome board"], older));
  const row = read.get();
  assert.equal(row?.value, newer);
  assert.equal(row?.updated_at, newer);
});

test("a failed batch of run records leaves the tasks due for the next tick", async t => {
  const at = tickFixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { counts, env } = countedEnv(at);
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  at.database.exec(`CREATE TRIGGER fail_tick_record BEFORE INSERT ON settings WHEN NEW.key = 'tick:welcome board'
    BEGIN SELECT RAISE(ABORT, 'Synthetic schedule write failure'); END`);
  const marks = at.database.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'tick:%'");

  await worker.scheduled({ scheduledTime: tickTime(0) }, env);
  assert.equal(counts.cleanup, 1);
  assert.equal(marks.get()?.n, 0, "no run records survive a batch failure");
  assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes('"outcome":"record_failed"')));
  at.database.exec("DROP TRIGGER fail_tick_record");

  await worker.scheduled({ scheduledTime: tickTime(1) }, env);
  assert.equal(counts.cleanup, 2);
  assert.ok(Number(marks.get()?.n) > 0);
});

test("a failed member-list read counts as a failure and the next tick reads again", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  const info = t.mock.method(console, "info", () => {});
  const { env } = countedEnv(at);
  let reads = 0;

  const transport: typeof fetch = (input, init) => {
    if (!String(input).includes("/members?limit=1000")) return at.transport(input, init);
    reads++;

    return Promise.resolve(reads === 1 ? new Response(null, { status: 403 }) : Response.json([{ user: { id: env.DISCORD_APPLICATION_ID } }]));
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: transport } });
  const mark = at.database.prepare("SELECT value FROM settings WHERE key = 'tick:member check'");

  await worker.scheduled({ scheduledTime: tickTime(0) }, env);
  assert.equal(reads, 1);
  assert.equal(mark.get(), undefined);
  assert.ok(info.mock.calls.some(call => /"event":"background_run_completed".*"failures":1/u.test(String(call.arguments[0]))));
  const completed = info.mock.calls.map(call => String(call.arguments[0])).find(line => line.includes("background_run_completed")) ?? "{}";
  const { ms, steps } = JSON.parse(completed);
  assert.ok(Number.isInteger(ms));
  assert.ok(Number.isInteger(steps["member check"]));
  assert.ok(Number.isInteger(steps["expired jobs"]));

  await worker.scheduled({ scheduledTime: tickTime(1) }, env);
  assert.equal(reads, 2);
  assert.equal(mark.get(), undefined);
});

test("paused role reconciliation resumes within the same quarter hour", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { env } = countedEnv(at);
  const member = "400000000000000002";
  at.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Raider', 'raider', ?)").run(member, new Date(tickTime(0)).toISOString());
  const lease = at.database.prepare("SELECT lease_token FROM member_reconciliation");
  let reads = 0;

  const transport: typeof fetch = (input, init) => {
    if (String(input).endsWith(`/members/${member}`) && (init?.method ?? "GET") === "GET" && lease.get()?.lease_token !== null) {
      reads++;

      if (reads === 1) return Promise.resolve(Response.json({ retry_after: 3_600 }, { status: 429 }));
    }

    return at.transport(input, init);
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: transport } });
  const mark = at.database.prepare("SELECT value FROM settings WHERE key = 'tick:role reconciliation'");

  await worker.scheduled({ scheduledTime: tickTime(0) }, env);
  assert.equal(reads, 1);
  assert.equal(mark.get(), undefined);
  await worker.scheduled({ scheduledTime: tickTime(1) }, env);
  assert.equal(reads, 1, "the pass respects the Discord backoff");
  assert.equal(mark.get(), undefined);
  at.database.exec("UPDATE member_reconciliation SET retry_at = 0");
  await worker.scheduled({ scheduledTime: tickTime(2) }, env);
  assert.equal(reads, 2);
  assert.equal(mark.get()?.value, new Date(tickTime(2)).toISOString());
});

test("a tick between slots runs fewer queries than a tick at the start of a slot", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  let queries = 0;
  const batch = at.env.DB.batch;
  assert.ok(batch);

  const db: D1Database = { prepare(query) {
    queries++;

    return at.env.DB.prepare(query);
  } };

  db.batch = batch.bind(at.env.DB);
  const env = scheduledEnv(at, db, { fetch: async () => new Response("Not found", { status: 404 }) });
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  await worker.scheduled({ scheduledTime: tickTime(0) }, env);
  queries = 0;
  await worker.scheduled({ scheduledTime: tickTime(1) }, env);
  const between = queries;
  queries = 0;
  await worker.scheduled({ scheduledTime: tickTime(3) }, env);
  assert.ok(between < queries, `${between} queries between slots, ${queries} at the start of one`);
});

test("a full scheduled tick acquires each store layer once and keeps its scope open through the schedule write", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const tickMs = tickTime(0);
  const startedAt = new Date(tickMs - 60_000).toISOString();

  at.database.prepare(`
    INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state)
    VALUES ('800000000000000099', '700000000000000001', 'tester', '300000000000000004', 'hello', ?, '2026-10-03', 'received')
  `).run(startedAt);
  at.database.prepare(`
    INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at)
    VALUES ('800000000000000099', 'runner', 'c:99', 'running', 'dead-worker', ?, ?)
  `).run(new Date(tickMs - 1_000).toISOString(), startedAt);
  at.database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('bot-run:800000000000000099', 'bot-run:800000000000000099', 'bot_request_run', '{"message_id":"800000000000000099"}', 'running', ?, ?, ?)
  `).run(MAX_JOB_ATTEMPTS, startedAt, startedAt);

  const tracker = trackAllStores(t);
  const originalRunLayer = RunStore.layer.bind(RunStore);
  const originalTickLayer = TickScheduleStore.layer.bind(TickScheduleStore);
  let openRunsCalls = 0;
  let claimFailureCalls = 0;
  let releasesDuringRecord: number | undefined;

  t.mock.method(RunStore, "layer", (db: D1Database) => {
    return Layer.effect(
      RunStore,
      Effect.gen(function* () {
        const base = yield* RunStore;

        return RunStore.of({
          ...base,
          openRuns: now => Effect.suspend(() => {
            openRunsCalls += 1;

            return base.openRuns(now);
          }),
          claimFailure: (runId, owner, nowMs) => Effect.suspend(() => {
            claimFailureCalls += 1;

            return base.claimFailure(runId, owner, nowMs);
          }),
        });
      }),
    ).pipe(Layer.provide(originalRunLayer(db)));
  });

  t.mock.method(TickScheduleStore, "layer", (db: D1Database) => {
    return Layer.effect(
      TickScheduleStore,
      Effect.gen(function* () {
        const base = yield* TickScheduleStore;

        return TickScheduleStore.of({
          readLastRuns: () => base.readLastRuns(),
          recordRuns: (names, now) => Effect.suspend(() => {
            releasesDuringRecord = tracker.tick.releases + tracker.run.releases;

            return base.recordRuns(names, now);
          }),
        });
      }),
    ).pipe(Layer.provide(originalTickLayer(db)));
  });

  const env = scheduledEnv(at, at.env.DB, { fetch: async () => new Response("Not found", { status: 404 }) });
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  await worker.scheduled({ scheduledTime: tickMs }, env);

  assert.equal(tracker.run.calls, 1);
  assert.equal(tracker.run.acquisitions, 1);
  assert.equal(tracker.tick.calls, 1);
  assert.equal(tracker.tick.acquisitions, 1);
  assert.equal(openRunsCalls >= 1, true);
  assert.equal(claimFailureCalls, 1);
  assert.equal(releasesDuringRecord, 0);
  assert.equal(tracker.run.releases, 1);
  assert.equal(tracker.tick.releases, 1);

  await worker.scheduled({ scheduledTime: tickTime(1) }, env);

  assert.equal(tracker.run.calls, 2);
  assert.equal(tracker.run.acquisitions, 2);
  assert.equal(tracker.tick.calls, 2);
  assert.equal(tracker.tick.acquisitions, 2);
  assert.equal(tracker.run.releases, 2);
  assert.equal(tracker.tick.releases, 2);
});

function liveWatchSettings() {
  return {
    ...ENV_SECRETS,
    PI_AGENT: new FakePi({ calls: [], answer: null }),
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000009",
    DISCORD_LIVE_PULLS_FORUM_ID: "300000000000000009",
  };
}

test("the cron fires every minute: an extra minute makes one small query for live logs, and all other work runs only on each fifth minute", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { counts, env: scheduled } = countedEnv(at);
  const env = { ...scheduled, ...liveWatchSettings() };
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  for (let minute = 0; minute < 10; minute++) await worker.scheduled({ scheduledTime: Date.parse("2026-10-03T22:00:00Z") + minute * 60_000 }, env);

  assert.equal(env.PI_AGENT.requests.length, 0);
  assert.equal(counts.liveWatch, 10, "each minute asks once for a live log: the extra minutes ask nothing else, because none is live");
  assert.deepEqual(at.database.prepare("SELECT DISTINCT value FROM settings WHERE key LIKE 'tick:%' ORDER BY value").all().map(row => row["value"]), ["2026-10-03T22:00:00.000Z"], "the slow tasks of the :00 tick are recorded, and the extra minutes record nothing");
});

test("a failing watcher on an extra minute does not throw, does not touch the outage streak, and logs a real failure once for the hour", async t => {
  const at = tickFixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const state = new Map<string, string>();
  const outage: Outage = { error: null };
  const batch = at.env.DB.batch;
  assert.ok(batch);

  const db: D1Database = { prepare(query) {
    if (outage.error !== null && query.startsWith("SELECT scope, group_id, report_code FROM live_watch")) throw new Error(outage.error);

    return at.env.DB.prepare(query);
  } };

  db.batch = batch.bind(at.env.DB);

  const env = { ...scheduledEnv(at, db, { fetch: async () => new Response("Not found", { status: 404 }) }), ...liveWatchSettings(), TICK_STATE: tickState(state) };

  const at01 = Date.parse("2026-10-03T22:01:00Z");
  outage.error = INTERNAL;
  await worker.scheduled({ scheduledTime: at01 }, env);
  await worker.scheduled({ scheduledTime: at01 + 60_000 }, env);
  assert.equal(state.size, 0, "extra minutes do not count toward the three-tick alert");
  assert.equal(at.database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key LIKE 'background-run:%'").get()?.["n"], 0, "a platform error makes no bot log line");

  outage.error = "Private watcher bug";
  await worker.scheduled({ scheduledTime: at01 + 2 * 60_000 }, env);
  await worker.scheduled({ scheduledTime: at01 + 3 * 60_000 }, env);
  assert.equal(env.PI_AGENT.requests.length, 0);
  const lines = at.database.prepare("SELECT key, line FROM bot_log_events WHERE key LIKE 'background-run:%'").all();
  assert.equal(lines.length, 1, "the key holds the hour, so a minute-by-minute failure logs one line");
  assert.equal(lines[0]?.["key"], "background-run:live pulls:2026-10-03T22");
  assert.doesNotMatch(String(lines[0]?.["line"]), /Private watcher bug/u);
  assert.doesNotMatch(warnings.mock.calls.map(call => String(call.arguments[0])).join("\n"), /Private watcher bug|e_private/u);
});

test("full scheduled tick runs channel post maintenance without prior ID", async t => {
  const at = tickFixture(t);
  const env = scheduledEnv(at, at.env.DB, { fetch: async () => new Response("Not found", { status: 404 }) });
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if ((init?.method ?? "GET") === "GET" && url.pathname === "/api/v10/channels/300000000000000102/messages") return Response.json([]);

    return at.transport(input, init);
  } } });
  await at.setFeed(feed(feedItem(1, "Forever", "2026-10-03T21:00:00Z")));

  at.database.prepare(`
    INSERT INTO channel_posts (request_id, call_id, requester_id, target_channel_id, content, status, preview_channel_id, decided_by, created_at, decided_at, attempt, claimed_at)
    VALUES ('req-sched', 'call-sched', '900000000000000003', '300000000000000102', 'Secret herb text', 'pending', '300000000000000100', '900000000000000003', '2026-10-03T21:50:00.000Z', '2026-10-03T21:50:00.000Z', 1, '2026-10-03T21:50:00.000Z')
  `).run();
  at.database.prepare(`
    INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at)
    VALUES ('channel-post:1', '300000000000000102', 'attempt', '2026-10-03T21:50:00.000Z')
  `).run();

  await worker.scheduled({ scheduledTime: Date.parse("2026-10-03T22:00:00Z") }, env);

  const row = at.database.prepare("SELECT status, recovery_reason, posted_message_id FROM channel_posts WHERE request_id = 'req-sched'").get();
  assert.deepEqual(row === undefined ? null : { ...row }, { status: "unknown", recovery_reason: "unconfirmed", posted_message_id: null });
  const alert = at.database.prepare("SELECT key, line FROM bot_log_events WHERE key = 'channel-post-unknown:1'").get();
  assert.ok(alert);
  assert.equal(String(alert["line"]).includes("Secret herb text"), false);
  assert.equal(at.posts().filter(post => post.path === "/api/v10/channels/300000000000000102/messages").length, 0);
});

test("full scheduled tick settles expired sixth-attempt jobs without later delivery and preserves special handling", async t => {
  const start = Date.parse("2026-10-03T21:40:00.000Z");
  const startedAt = new Date(start).toISOString();
  const tickMs = Date.parse("2026-10-03T22:00:00.000Z");
  const tickAt = new Date(tickMs).toISOString();
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  const events: { readonly name: string; readonly attributes: TelemetryAttributes }[] = [];
  const failures: { readonly area: string; readonly step: string; readonly code: string }[] = [];

  t.mock.timers.enable({ apis: ["Date"], now: start });
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});

  const report = createTelemetry({
    event(name, attributes) { events.push({ name, attributes }); },
    failure(area, step, code) { failures.push({ area, step, code }); },
    step(_area, _step, run) { return run(); },
  });

  t.after(() => {
    globalThis.fetch = realFetch;
    at.close();
  });

  const sent: string[] = [];
  const baseEnv = scheduledEnv(at, at.env.DB, { fetch: async () => new Response("Not found", { status: 404 }) });
  const env: Env = { ...baseEnv, JOBS: { async send({ id }) { sent.push(id); } } };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  await at.setFeed(feed(feedItem(1, "Forever", "2026-10-03T21:00:00Z")));

  at.database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('raid-crashed', 'raid-crashed', 'raid_reminder', '{"raid_id":1}', 'running', ?, ?, ?)
  `).run(MAX_JOB_ATTEMPTS, startedAt, startedAt);

  let duplicateAcked = false;
  let duplicateRetried = false;

  await consumeJobs({
    messages: [{
      body: { id: "raid-crashed" },
      ack() { duplicateAcked = true; },
      retry() { duplicateRetried = true; },
    }],
  }, env);
  assert.equal(duplicateAcked, true);
  assert.equal(duplicateRetried, false);
  assert.equal(at.database.prepare("SELECT state FROM jobs WHERE id = 'raid-crashed'").get()?.["state"], "running");

  const insertJob = at.database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertJob.run("admin-expired", "admin-expired", "discord_admin_apply", '{"message_id":"500000000000000010"}', "running", MAX_JOB_ATTEMPTS, startedAt, new Date(tickMs - 120_000).toISOString());
  insertJob.run("admin-live", "admin-live", "discord_admin_apply", '{"message_id":"500000000000000011"}', "running", MAX_JOB_ATTEMPTS, startedAt, new Date(tickMs - 119_000).toISOString());
  insertJob.run("eval-expired", "eval-expired", "agent_eval_case", '{"revision":"r1","caseId":"c1"}', "running", MAX_JOB_ATTEMPTS, startedAt, new Date(tickMs - 13 * 60_000).toISOString());
  insertJob.run("eval-live", "eval-live", "agent_eval_case", '{"revision":"r1","caseId":"c2"}', "running", MAX_JOB_ATTEMPTS, startedAt, new Date(tickMs - 13 * 60_000 + 1_000).toISOString());
  insertJob.run("pull-expired", "pull-expired", "live_pull_analysis", '{"report":"r","fight":1,"scope":"raid"}', "posting", MAX_JOB_ATTEMPTS, startedAt, new Date(tickMs - 15 * 60_000).toISOString());
  insertJob.run("pull-renewed", "pull-renewed", "live_pull_analysis", '{"report":"r","fight":2,"scope":"raid"}', "running", MAX_JOB_ATTEMPTS, startedAt, startedAt);
  insertJob.run("below-limit", "below-limit", "live_pull_analysis", '{"report":"r","fight":3,"scope":"raid"}', "running", MAX_JOB_ATTEMPTS - 1, startedAt, startedAt);

  at.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead', 'Raid Lead', 'officer', '[\"raid_lead\"]', '2026-09-01T00:00:00Z')").run();
  at.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (99, '2026-10-10T02:00:00Z', '2026-10-10T04:00:00Z', 'Hyjal Summit', 20, 'planned')").run();

  const prepPayload = JSON.stringify({
    target: "brief",
    raid_id: 99,
    channel_id: "300000000000000007",
    doc_links: [],
    actor_id: "lead",
  });

  insertJob.run("prep-expired", "prep-expired", "preparation_post", prepPayload, "posting", MAX_JOB_ATTEMPTS, startedAt, startedAt);
  at.database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('prep-expired', '300000000000000007', 'attempt', ?)").run(startedAt);

  const insertRequest = at.database.prepare(`
    INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state)
    VALUES (?, '700000000000000001', 'tester', '300000000000000004', 'hello', ?, '2026-10-03', 'received')
  `);

  const insertRun = at.database.prepare(`
    INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at)
    VALUES (?, 'runner', ?, ?, ?, ?, ?)
  `);

  insertRequest.run("800000000000000001", startedAt);
  insertRun.run("800000000000000001", "c:1", "running", "live-worker", new Date(tickMs + 30_000).toISOString(), startedAt);
  insertJob.run("bot-run:800000000000000001", "bot-run:800000000000000001", "bot_request_run", '{"message_id":"800000000000000001"}', "running", MAX_JOB_ATTEMPTS, startedAt, startedAt);

  insertRequest.run("800000000000000002", startedAt);
  insertRun.run("800000000000000002", "c:2", "done", null, null, startedAt);
  insertJob.run("bot-run:800000000000000002", "bot-run:800000000000000002", "bot_request_run", '{"message_id":"800000000000000002"}', "running", MAX_JOB_ATTEMPTS, startedAt, startedAt);

  insertRequest.run("800000000000000003", startedAt);
  insertRun.run("800000000000000003", "c:3", "running", "dead-worker", new Date(tickMs - 1_000).toISOString(), startedAt);
  insertJob.run("bot-run:800000000000000003", "bot-run:800000000000000003", "bot_request_run", '{"message_id":"800000000000000003"}', "running", MAX_JOB_ATTEMPTS, startedAt, startedAt);

  let renewedPull = false;
  const rawBatch = at.env.DB.batch;

  const racedDb: D1Database = {
    prepare(query: string): D1PreparedStatement {
      let statement = at.env.DB.prepare(query);

      if (!/^\s*UPDATE\s+jobs\b/iu.test(query)) return statement;

      const wrapped: D1PreparedStatement = {
        bind(...values: D1Value[]): D1PreparedStatement {
          statement = statement.bind(...values);

          return {
            ...wrapped,
            async first<T extends object>() {
              if (!renewedPull && values.includes("pull-renewed")) {
                renewedPull = true;
                at.database.prepare("UPDATE jobs SET updated_at = ? WHERE id = 'pull-renewed'").run(tickAt);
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

  if (rawBatch !== undefined) racedDb.batch = rawBatch.bind(at.env.DB);

  events.length = 0;
  failures.length = 0;
  t.mock.timers.setTime(tickMs);

  await worker.scheduled({ scheduledTime: tickMs }, { ...env, DB: racedDb }, report);

  const stateOf = (id: string) => at.database.prepare("SELECT state, error, finished_at FROM jobs WHERE id = ?").get(id);

  assert.equal(stateOf("raid-crashed")?.["state"], "failed");
  assert.equal(stateOf("raid-crashed")?.["error"], "Job attempt limit reached");
  assert.equal(stateOf("raid-crashed")?.["finished_at"], tickAt);
  assert.equal(sent.includes("raid-crashed"), false);

  assert.equal(stateOf("admin-expired")?.["state"], "failed");
  assert.equal(stateOf("admin-live")?.["state"], "running");
  assert.equal(stateOf("eval-expired")?.["state"], "failed");
  assert.equal(stateOf("eval-live")?.["state"], "running");
  assert.equal(stateOf("pull-expired")?.["state"], "failed");
  assert.equal(stateOf("pull-renewed")?.["state"], "running");
  assert.equal(stateOf("below-limit")?.["state"], "running");

  assert.notEqual(stateOf("prep-expired")?.["error"], "Job attempt limit reached");
  assert.equal(stateOf("prep-expired")?.["state"], "enqueued");
  assert.equal(sent.includes("prep-expired"), true);

  assert.equal(stateOf("bot-run:800000000000000001")?.["state"], "running");
  assert.equal(stateOf("bot-run:800000000000000002")?.["state"], "done");
  assert.equal(stateOf("bot-run:800000000000000003")?.["state"], "failed");
  assert.equal(at.database.prepare("SELECT state FROM bot_runs WHERE run_id = '800000000000000003'").get()?.["state"], "done");

  const limitEvents = events.filter(entry => entry.name === "job_failed" && entry.attributes["code"] === "job_attempt_limit");
  assert.equal(limitEvents.length, 5);
  assert.equal(failures.filter(entry => entry.code === "job_attempt_limit").length, 5);
});

test("a scheduled tick with due work opens and disposes exactly one runtime", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});

  const now = "2026-12-13T15:30:00.000Z";
  const old = "2026-12-13T14:00:00.000Z";
  at.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m1', 'Alpha', 'raider', ?)").run(old);
  at.database.prepare("INSERT INTO ai_fallback_hours (hour, reason, calls) VALUES ('2026-12-13T14', 'timeout', 1)").run();

  const env = scheduledEnv(at, at.env.DB, { fetch: async () => new Response("Not found", { status: 404 }) });
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  const tracker = trackAllStores(t);

  await worker.scheduled({ scheduledTime: Date.parse(now) }, env);

  assert.equal(at.database.prepare("SELECT COUNT(*) AS n FROM ai_fallback_hours").get()?.["n"], 0);
  tracker.assertOpens(1);
});

test("scheduled silent failures emit structured telemetry events without duplicate exceptions and survive throwing telemetry", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});

  const events: { readonly name: string; readonly attributes: TelemetryAttributes }[] = [];
  const failures: { readonly area: string; readonly step: string; readonly code: string }[] = [];

  const recorder = createTelemetry({
    event(name, attributes) { events.push({ name, attributes }); },
    failure(area, step, code) { failures.push({ area, step, code }); },
    step(_area, _step, run) { return run(); },
  });

  const throwing = createTelemetry({
    event() { throw new Error("telemetry event failed"); },
    failure() { throw new Error("telemetry failure failed"); },
    step() { throw new Error("telemetry step failed"); },
  });

  const state = new Map<string, string>();
  const batch = at.env.DB.batch;
  assert.ok(batch);

  const db: D1Database = {
    prepare(query) {
      if (query.includes("job_key = ? AND state = 'done'")) throw new Error("D1_ERROR: database is locked");

      if (query.includes("key >= ?")) throw new Error("Private schedule read error");

      if (query.startsWith("DELETE FROM bot_messages WHERE")) throw new Error(INTERNAL);

      if (query.includes("FROM bot_log_events")) throw new Error("D1_ERROR: SQLITE_BUSY");

      return at.env.DB.prepare(query);
    },
  };

  db.batch = batch.bind(at.env.DB);
  at.database.exec(`CREATE TRIGGER fail_tick_record BEFORE INSERT ON settings WHEN NEW.key = 'tick:welcome board'
    BEGIN SELECT RAISE(ABORT, 'Synthetic schedule write failure'); END`);

  const env: Env = {
    ...scheduledEnv(at, db, { fetch: async () => new Response("Not found", { status: 404 }) }),
    TICK_STATE: tickState(state),
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  await worker.scheduled({ scheduledTime: tickTime(0) }, env, recorder);

  assert.ok(events.some(entry => entry.name === "maintenance_failed" && entry.attributes["operation"] === "founding_ranks" && entry.attributes["code"] === "database:locked"));
  assert.ok(events.some(entry => entry.name === "schedule_state_failed" && entry.attributes["stage"] === "read"));
  assert.ok(events.some(entry => entry.name === "schedule_state_failed" && entry.attributes["stage"] === "write"));
  assert.ok(events.some(entry => entry.name === "maintenance_failed" && entry.attributes["operation"] === "bot_log" && entry.attributes["code"] === "database:busy"));
  assert.ok(events.some(entry => entry.name === "background_run_transient" && entry.attributes["failures"] === 1 && entry.attributes["streak"] === 1));
  assert.equal(failures.some(entry => entry.step === "founding_ranks" || entry.step === "bot_log" || entry.step === "tick_schedule"), false);

  await worker.scheduled({ scheduledTime: tickTime(1) }, env, throwing);
  assert.equal(streakOf(state), 2, "a throwing telemetry sink does not change scheduled tick behavior");
});

test("scheduled maintenance handlers survive circular error causes and classify them as unknown", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});

  const events: { readonly name: string; readonly attributes: TelemetryAttributes }[] = [];

  const recorder = createTelemetry({
    event(name, attributes) { events.push({ name, attributes }); },
    failure() {},
    step(_area, _step, run) { return run(); },
  });

  const makeCircular = (label: string): Error => {
    const outer = new Error(`${label} outer`);
    const inner = new Error(`${label} inner`, { cause: outer });
    outer.cause = inner;

    return outer;
  };

  const batch = at.env.DB.batch;
  assert.ok(batch);

  const db: D1Database = {
    prepare(query) {
      if (query.includes("job_key = ? AND state = 'done'")) throw makeCircular("founding");

      if (query.includes("FROM bot_log_events")) throw makeCircular("bot_log");

      return at.env.DB.prepare(query);
    },
  };

  db.batch = batch.bind(at.env.DB);
  const env = scheduledEnv(at, db, { fetch: async () => new Response("Not found", { status: 404 }) });
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  await worker.scheduled({ scheduledTime: tickTime(0) }, env, recorder);

  assert.ok(events.some(entry => entry.name === "maintenance_failed" && entry.attributes["operation"] === "founding_ranks" && entry.attributes["code"] === "unknown"));
  assert.ok(events.some(entry => entry.name === "maintenance_failed" && entry.attributes["operation"] === "bot_log" && entry.attributes["code"] === "unknown"));
});

test("an idle extra-minute tick skips botOperationLayer construction while an active live watch opens the runtime", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { counts, env: scheduled } = countedEnv(at);
  const env = { ...scheduled, ...liveWatchSettings() };
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  const tracker = trackAllStores(t);
  const extraMinute = Date.parse("2026-10-03T22:01:00.000Z");

  await worker.scheduled({ scheduledTime: extraMinute }, env);

  assert.equal(counts.liveWatch, 1, "one lightweight live_watch query ran");
  assert.equal(tracker.totalCalls(), 0, "zero store layers were built when no watch was active");
  tracker.assertOpens(0, "zero runtimes opened on idle extra minute");

  at.database.prepare("INSERT INTO live_watch (scope, group_id, report_code, evidence_at) VALUES ('raid', '1', 'AbCdEfGh12345678', '2026-10-03T22:00:00.000Z')").run();
  await worker.scheduled({ scheduledTime: extraMinute + 60_000 }, env);

  assert.ok(tracker.totalCalls() > 0, "active live watch constructs the operation layer");
  tracker.assertOpens(1, "active live watch opens and disposes one runtime");
});

test("scheduled member role sync invalidates mutated members in the bulk snapshot before role reconciliation", async t => {
  const at = tickFixture(t);
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});

  const { env } = countedEnv(at);
  const raiderRole = rankRoleMap(env)?.get("raider");
  const warriorRole = CLASS_IDS["warrior"];
  const tankRole = RAID_IDS["tank"];
  const mageRole = CLASS_IDS["mage"];
  const rangedRole = RAID_IDS["ranged"];
  assert.ok(raiderRole && warriorRole && tankRole && mageRole && rangedRole);

  const mutatedId = "400000000000000010";
  const steadyId = "400000000000000011";
  const joinedAt = new Date(tickTime(0)).toISOString();

  at.database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Tanker', 'raider', 0, '[]', ?), (?, 'Steady', 'raider', 0, '[]', ?)").run(mutatedId, joinedAt, steadyId, joinedAt);
  at.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Tanker', 'Main', 'Warrior', 'protection', 'tank', 1), (?, 'Steady', 'Main', 'Warrior', 'protection', 'tank', 1)").run(mutatedId, steadyId);

  const memberRoles = new Map<string, Set<string>>([
    [mutatedId, new Set([raiderRole, mageRole, rangedRole])],
    [steadyId, new Set([raiderRole, warriorRole, tankRole])],
  ]);

  const roleWrites: Array<{ readonly memberId: string; readonly method: string; readonly roleId: string }> = [];
  const reconcileGets: string[] = [];
  const lease = at.database.prepare("SELECT lease_token FROM member_reconciliation");

  const transport: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";

    if (method === "GET" && url.pathname.endsWith("/members") && url.search.includes("limit=1000")) {
      return Promise.resolve(Response.json([
        { user: { id: mutatedId, username: "Tanker" }, nick: "Tanker", roles: [...(memberRoles.get(mutatedId) ?? [])] },
        { user: { id: steadyId, username: "Steady" }, nick: "Steady", roles: [...(memberRoles.get(steadyId) ?? [])] },
      ]));
    }

    const memberMatch = /\/members\/(\d+)$/u.exec(url.pathname);

    if (method === "GET" && memberMatch !== null) {
      const id = memberMatch[1] ?? "";

      if (lease.get()?.["lease_token"] !== null && lease.get() !== undefined) reconcileGets.push(id);
      const held = memberRoles.get(id);

      if (held !== undefined) return Promise.resolve(Response.json({ roles: [...held] }));
    }

    const roleMatch = /\/members\/(\d+)\/roles\/(\d+)$/u.exec(url.pathname);

    if ((method === "PUT" || method === "DELETE") && roleMatch !== null) {
      const id = roleMatch[1] ?? "";
      const roleId = roleMatch[2] ?? "";
      roleWrites.push({ memberId: id, method, roleId });
      const held = memberRoles.get(id);

      if (held !== undefined) {
        if (method === "PUT") held.add(roleId);
        else held.delete(roleId);
      }

      return Promise.resolve(new Response(null, { status: 204 }));
    }

    return at.transport(input, init);
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: transport } });

  await worker.scheduled({ scheduledTime: tickTime(0) }, env);

  const mutatedWrites = roleWrites.filter(entry => entry.memberId === mutatedId);
  assert.equal(mutatedWrites.length, 4, "exact 4 role changes from member role sync with 0 duplicate writes from role reconciliation");
  assert.deepEqual(memberRoles.get(mutatedId), new Set([raiderRole, warriorRole, tankRole]));
  assert.deepEqual(reconcileGets, [mutatedId], "only the mutated member does a fresh GET during role reconciliation; steady member incurs 0 reconciliation GETs");
  assert.equal(at.database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'role-reconciled:%'").get()?.["n"], 0, "no false role reconciliation summary queued");
});
