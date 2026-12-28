import { deferred } from "./away-fixture.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import {
  maintainApplicantAnswers,
  runApplicationMaintenance,
  type ApplicationJobEnv,
} from "../src/application-jobs.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, type WithDb } from "./run-effect.ts";

const APPLICATION_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const REVIEWER_ID = "300000000000000001";

const APPLICATIONS_CHANNEL_ID = "400000000000000001";

const APPLY_CHANNEL_ID = "400000000000000002";

const TRIAL_ROLE_ID = "400000000000000003";

const THREAD_ID = "600000000000000001";

const FORM_SECRET = "synthetic-test-secret-with-32-chars!";

const decodeJobStatus = Schema.decodeUnknownSync(Schema.Struct({
  state: Schema.String,
  attempts: Schema.Finite,
  updated_at: Schema.String,
}));

const decodePostedBody = Schema.decodeUnknownSync(Schema.Struct({
  content: Schema.String,
}));

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodeCountRow = Schema.decodeUnknownSync(Schema.Struct({ count: Schema.Finite }));

interface JobStatus {
  readonly state: string;
  readonly attempts: number;
  readonly updated_at: string;
}

function readJobStatus(database: DatabaseSync, id: string): JobStatus {
  return decodeJobStatus(
    database.prepare("SELECT state, attempts, updated_at FROM jobs WHERE id = ?").get(id),
  );
}

function seedReviewer(database: DatabaseSync): void {
  database.prepare(`
    INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at)
    VALUES (?, 'Reviewer', 'officer', '["recruitment"]', '2026-09-01T00:00:00Z')
  `).run(REVIEWER_ID);
}

interface ApplicationSeed {
  readonly id: number;
  readonly status?: string;
  readonly threadId?: string | null;
  readonly reviewThreadId?: string | null;
  readonly archivedAt?: string | null;
  readonly joinedAt?: string | null;
}

function seedApplication(database: DatabaseSync, seed: ApplicationSeed): void {
  seedReviewer(database);
  const discordUserId = String(500000000000000000n + BigInt(seed.id));

  database.prepare(`
    INSERT INTO applications (
      id, discord_user_id, discord_username, answers, followup, followup_source,
      posting_version, status, created_at, summary, thread_id, review_thread_id,
      archived_at, joined_at
    ) VALUES (?, ?, ?, ?, ?, 'fallback', 'm2', ?, '2026-09-01T00:00:00Z', ?, ?, ?, ?, ?)
  `).run(
    seed.id,
    discordUserId,
    `Applicant${seed.id}`,
    JSON.stringify({ role: "healer", history: "Synthetic test history" }),
    "Synthetic follow-up question?",
    seed.status ?? "open",
    JSON.stringify({ summary: "Synthetic summary.", strengths: [], concerns: [], questions: [] }),
    seed.threadId === undefined ? THREAD_ID : seed.threadId,
    seed.reviewThreadId ?? null,
    seed.archivedAt ?? null,
    seed.joinedAt ?? null,
  );
}

function createEnv(
  db: D1Database,
  send: (input: { readonly id: string }) => Promise<void> = async () => {},
): WithDb<ApplicationJobEnv> {
  return {
    DB: db,
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_APPLICATION_ID: APPLICATION_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_APPLICATIONS_CHANNEL_ID: APPLICATIONS_CHANNEL_ID,
    DISCORD_APPLY_CHANNEL_ID: APPLY_CHANNEL_ID,
    DISCORD_TRIAL_ROLE_ID: TRIAL_ROLE_ID,
    FORM_SECRET,
    JOBS: { send },
  };
}

function wrapStatement(
  statement: D1PreparedStatement,
  onAll?: (count: number) => Promise<void>,
  onFirst?: () => Promise<void>,
): D1PreparedStatement {
  const wrapped: D1PreparedStatement = {
    bind(...values: D1Value[]): D1PreparedStatement {
      return wrapStatement(statement.bind(...values), onAll, onFirst);
    },
    run(): Promise<D1Result> {
      return statement.run();
    },
    async first<T extends object>(): Promise<T | null> {
      if (onFirst !== undefined) {
        await onFirst();
      }

      return statement.first<T>();
    },
    async all<T extends object>(): Promise<{ readonly results: T[] }> {
      const result = await statement.all<T>();

      if (onAll !== undefined) {
        await onAll(result.results.length);
      }

      return result;
    },
  };

  return wrapped;
}

function seedStaleGrant(database: DatabaseSync, initialState: "posting" | "running" | "enqueued") {
  seedApplication(database, { id: 1, status: "accepted", joinedAt: "2026-09-18T00:00:00Z" });
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('stale-join-grant', 'application:1:join-grant', 'application_join_grant', '{"application_id":1}', ?, 1, '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z')
  `).run(initialState);
}

const idleTransport: typeof fetch = async () => Response.json([]);

test("repeated maintenance queues stale join grants once before claim and re-queues only after lease expiry", async (t) => {
  for (const initialState of ["posting", "running", "enqueued"] as const) {
    await t.test(`initial state ${initialState}`, async () => {
      const { database, d1 } = openMigratedDatabase();
      t.after(() => database.close());

      seedStaleGrant(database, initialState);

      const sent: string[] = [];

      const env = createEnv(d1, async ({ id }) => {
        sent.push(id);
      });

      await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:20:00Z"));
      assert.deepEqual(sent, ["stale-join-grant"], "first stale sweep queues the join grant once");
      assert.deepEqual(readJobStatus(database, "stale-join-grant"), {
        state: "enqueued",
        attempts: 1,
        updated_at: "2026-09-18T00:20:00Z",
      });

      await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:20:00Z"));
      await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:25:00Z"));
      assert.deepEqual(sent, ["stale-join-grant"], "repeated maintenance inside the lease does not duplicate the send");

      await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:35:00Z"));
      assert.deepEqual(sent, ["stale-join-grant", "stale-join-grant"], "unclaimed grant queues again once its dispatch lease expires");

      const claimed = await run(d1, Effect.flatMap(JobsStore, store => store.claim({ member_id: "application-jobs" }, { id: "stale-join-grant", now: "2026-09-18T00:35:01Z" })));

      assert.equal(claimed?.state, "running", "consumer can claim a reserved join grant right away");
      assert.equal(claimed?.attempts, 2);
    });
  }
});

test("concurrent maintenance sweeps dispatch a stale join grant once", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  seedStaleGrant(database, "posting");

  let listedCount = 0;
  const bothListed = deferred();
  const finishSend = deferred();
  const sent: string[] = [];

  const coordinatedDb: D1Database = {
    prepare(query: string): D1PreparedStatement {
      const statement = d1.prepare(query);

      if (query.includes("FROM jobs") && query.includes("ORDER BY updated_at ASC") && query.includes("kind IN")) {
        return wrapStatement(statement, async (count) => {
          if (count === 0) {
            return;
          }

          listedCount += 1;

          if (listedCount === 2) {
            bothListed.resolve();
          }

          await bothListed.promise;
        });
      }

      return statement;
    },
  };

  const env = createEnv(coordinatedDb, async ({ id }) => {
    sent.push(id);
    await finishSend.promise;
  });

  const firstSweep = run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:20:00Z"));
  const secondSweep = run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:20:00Z"));

  await bothListed.promise;
  await Promise.resolve();
  await Promise.resolve();
  finishSend.resolve();
  await Promise.all([firstSweep, secondSweep]);

  assert.equal(listedCount, 2, "both concurrent sweeps read the stale row before reserving");
  assert.deepEqual(sent, ["stale-join-grant"], "only the winning concurrent sweep calls JOBS.send");
});

test("failed dispatch releases for retry, fences against concurrent claim, and recovers after release failure", async (t) => {
  await t.test("send failure releases reservation for the next sweep", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());

    seedStaleGrant(database, "posting");

    let shouldFail = true;
    const sent: string[] = [];

    const env = createEnv(d1, async ({ id }) => {
      sent.push(id);

      if (shouldFail) {
        throw new Error("Queue unavailable");
      }
    });

    await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:20:00Z"));
    assert.deepEqual(readJobStatus(database, "stale-join-grant"), {
      state: "created",
      attempts: 1,
      updated_at: "2026-09-18T00:00:00Z",
    });

    shouldFail = false;
    await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:21:00Z"));
    await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:22:00Z"));
    assert.deepEqual(sent, ["stale-join-grant", "stale-join-grant"]);
    assert.deepEqual(readJobStatus(database, "stale-join-grant"), {
      state: "enqueued",
      attempts: 1,
      updated_at: "2026-09-18T00:21:00Z",
    });
  });

  await t.test("release failure recovers after the stale dispatch lease expires", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());

    seedStaleGrant(database, "posting");

    let failSend = true;
    let failRelease = true;
    const sent: string[] = [];

    const dbWithReleaseError: D1Database = {
      prepare(query: string): D1PreparedStatement {
        const statement = d1.prepare(query);

        if (query.includes("UPDATE jobs") && query.includes("SET state = 'created'")) {
          return wrapStatement(statement, undefined, async () => {
            if (failRelease) {
              throw new Error("Synthetic release write failure");
            }
          });
        }

        return statement;
      },
    };

    const env = createEnv(dbWithReleaseError, async ({ id }) => {
      sent.push(id);

      if (failSend) {
        throw new Error("Queue unavailable");
      }
    });

    await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:20:00Z"));
    assert.deepEqual(readJobStatus(database, "stale-join-grant"), {
      state: "enqueued",
      attempts: 1,
      updated_at: "2026-09-18T00:20:00Z",
    });

    failSend = false;
    failRelease = false;
    await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:25:00Z"));
    assert.deepEqual(sent, ["stale-join-grant"], "reserved row waits for its lease before retrying");

    await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:35:00Z"));
    assert.deepEqual(sent, ["stale-join-grant", "stale-join-grant"], "reserved row recovers once its lease expires");
  });

  await t.test("failed send does not overwrite a job claimed while sending", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());

    seedStaleGrant(database, "posting");

    const env = createEnv(d1, async ({ id }) => {
      const claimed = await run(d1, Effect.flatMap(JobsStore, store => store.claim({ member_id: "application-jobs" }, { id, now: "2026-09-18T00:20:01Z" })));

      assert.equal(claimed?.state, "running");
      throw new Error("Queue response timed out after delivery");
    });

    await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(idleTransport, createDiscordGlobalLimit()), "2026-09-18T00:20:00Z"));
    assert.deepEqual(readJobStatus(database, "stale-join-grant"), {
      state: "running",
      attempts: 2,
      updated_at: "2026-09-18T00:20:01Z",
    });
  });
});

test("waiting missing-thread application_answer_notify rows past LIMIT 100 do not hide ready, expired, terminal, or invalid rows", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const insertQuestion = database.prepare(`
    INSERT INTO application_questions (id, application_id, job_key, asked_by, question, answer, answered_at, message_id, asked_at)
    VALUES (?, ?, ?, ?, ?, ?, '2026-09-15T00:00:00Z', ?, '2026-09-14T23:00:00Z')
  `);

  const insertJob = database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES (?, ?, 'application_answer_notify', ?, 'created', ?, ?, ?)
  `);

  const waitingCount = 105;

  for (let index = 1; index <= waitingCount; index += 1) {
    seedApplication(database, { id: index, reviewThreadId: null });
    insertQuestion.run(index, index, `ask-${index}`, REVIEWER_ID, `Question ${index}?`, `Answer ${index}`, String(700000000000000000n + BigInt(index)));
    const timestamp = new Date(Date.parse("2026-09-15T00:00:00Z") + index * 1_000).toISOString();
    insertJob.run(`waiting-${index}`, `waiting-${index}`, JSON.stringify({ application_id: index, questions: [index] }), 0, timestamp, timestamp);
  }

  const readyReviewThreadId = "600000000000000906";
  seedApplication(database, { id: 106, reviewThreadId: readyReviewThreadId });
  insertQuestion.run(106, 106, "ask-106", REVIEWER_ID, "Ready question?", "Ready answer", "700000000000000106");
  insertJob.run("ready-106", "ready-106", JSON.stringify({ application_id: 106, questions: [106] }), 0, "2026-09-15T01:00:01Z", "2026-09-15T01:00:01Z");

  seedApplication(database, { id: 107, reviewThreadId: null });
  insertQuestion.run(107, 107, "ask-107", REVIEWER_ID, "Expired?", "Yes", "700000000000000107");
  insertJob.run("expired-107", "expired-107", JSON.stringify({ application_id: 107, questions: [107] }), 0, "2026-09-01T02:00:00Z", "2026-09-15T01:00:02Z");

  seedApplication(database, { id: 108, reviewThreadId: null, archivedAt: "2026-09-15T00:30:00Z" });
  insertQuestion.run(108, 108, "ask-108", REVIEWER_ID, "Archived?", "Yes", "700000000000000108");
  insertJob.run("archived-108", "archived-108", JSON.stringify({ application_id: 108, questions: [108] }), 0, "2026-09-15T01:00:03Z", "2026-09-15T01:00:03Z");

  seedApplication(database, { id: 109, status: "unclaimed", reviewThreadId: null });
  insertQuestion.run(109, 109, "ask-109", REVIEWER_ID, "Unclaimed?", "Yes", "700000000000000109");
  insertJob.run("unclaimed-109", "unclaimed-109", JSON.stringify({ application_id: 109, questions: [109] }), 0, "2026-09-15T01:00:04Z", "2026-09-15T01:00:04Z");

  seedApplication(database, { id: 110, threadId: null, reviewThreadId: null });
  insertQuestion.run(110, 110, "ask-110", REVIEWER_ID, "No thread?", "Yes", "700000000000000110");
  insertJob.run("no-thread-110", "no-thread-110", JSON.stringify({ application_id: 110, questions: [110] }), 0, "2026-09-15T01:00:05Z", "2026-09-15T01:00:05Z");

  seedApplication(database, { id: 111, reviewThreadId: null });
  insertQuestion.run(111, 111, "ask-111", REVIEWER_ID, "Exhausted?", "Yes", "700000000000000111");
  insertJob.run("exhausted-111", "exhausted-111", JSON.stringify({ application_id: 111, questions: [111] }), MAX_JOB_ATTEMPTS, "2026-09-15T01:00:06Z", "2026-09-15T01:00:06Z");

  seedApplication(database, { id: 112, reviewThreadId: null });
  insertQuestion.run(112, 112, "ask-112", REVIEWER_ID, "Bad date?", "Yes", "700000000000000112");
  insertJob.run("bad-date-112", "bad-date-112", JSON.stringify({ application_id: 112, questions: [112] }), 0, "not-a-date", "2026-09-15T01:00:07Z");

  insertJob.run("malformed-json", "malformed-json", "not-json", 0, "2026-09-15T01:00:08Z", "2026-09-15T01:00:08Z");
  insertJob.run("invalid-shape", "invalid-shape", JSON.stringify({ application_id: 1, questions: "bad" }), 0, "2026-09-15T01:00:09Z", "2026-09-15T01:00:09Z");
  insertJob.run("missing-question", "missing-question", JSON.stringify({ application_id: 1, questions: [999999] }), 0, "2026-09-15T01:00:10Z", "2026-09-15T01:00:10Z");
  insertJob.run("missing-app", "missing-app", JSON.stringify({ application_id: 999999, questions: [1] }), 0, "2026-09-15T01:00:11Z", "2026-09-15T01:00:11Z");
  insertJob.run("empty-questions", "empty-questions", JSON.stringify({ application_id: 1, questions: [] }), 0, "2026-09-15T01:00:12Z", "2026-09-15T01:00:12Z");
  insertJob.run("float-question", "float-question", JSON.stringify({ application_id: 1, questions: [1.5] }), 0, "2026-09-15T01:00:13Z", "2026-09-15T01:00:13Z");
  insertJob.run("string-question", "string-question", JSON.stringify({ application_id: 1, questions: ["1"] }), 0, "2026-09-15T01:00:14Z", "2026-09-15T01:00:14Z");
  insertJob.run("zero-app", "zero-app", JSON.stringify({ application_id: 0, questions: [1] }), 0, "2026-09-15T01:00:15Z", "2026-09-15T01:00:15Z");
  insertJob.run("array-payload", "array-payload", "[]", 0, "2026-09-15T01:00:16Z", "2026-09-15T01:00:16Z");

  const posted: Array<{ readonly channelId: string; readonly content: string }> = [];
  let messageCounter = 0n;

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v10/u, "");
    const match = /^\/channels\/([^/]+)\/messages$/u.exec(path);

    if (init?.method === "POST" && match !== null) {
      const channelId = match[1] ?? "";
      const body = decodePostedBody(JSON.parse(decodeString(init.body)));
      messageCounter += 1n;
      posted.push({ channelId, content: body.content });

      return Response.json({ id: String(800000000000000000n + messageCounter), channel_id: channelId });
    }

    return Response.json([]);
  };

  await run(d1, maintainApplicantAnswers(createEnv(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T02:00:00Z"));

  assert.equal(posted.length, 1, "ready notice past 105 waiting rows is delivered");
  assert.equal(posted[0]?.channelId, readyReviewThreadId);
  assert.match(posted[0]?.content ?? "", /Ready answer/u);
  assert.equal(readJobStatus(database, "ready-106").state, "done");

  for (const id of [
    "expired-107",
    "archived-108",
    "unclaimed-109",
    "no-thread-110",
    "exhausted-111",
    "bad-date-112",
    "malformed-json",
    "invalid-shape",
    "missing-question",
    "missing-app",
    "empty-questions",
    "float-question",
    "string-question",
    "zero-app",
    "array-payload",
  ]) {
    assert.equal(readJobStatus(database, id).state, "failed", `${id} is marked failed`);
  }

  const stillWaiting = decodeCountRow(
    database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE id LIKE 'waiting-%' AND state = 'created'").get(),
  );

  assert.equal(stillWaiting.count, waitingCount, "all 105 valid waiting notices remain created");

  const lateReviewThreadId = "600000000000000901";
  database.prepare("UPDATE applications SET review_thread_id = ? WHERE id = 1").run(lateReviewThreadId);
  await run(d1, maintainApplicantAnswers(createEnv(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T02:05:00Z"));

  assert.equal(posted.length, 2, "a waiting notice delivers once its review thread appears");
  assert.equal(posted[1]?.channelId, lateReviewThreadId);
  assert.match(posted[1]?.content ?? "", /Answer 1/u);
  assert.equal(readJobStatus(database, "waiting-1").state, "done");
});
