import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { questionNumber, type ApplicationAi } from "@tiger/core/application";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import {
  createApplicationComponentId,
  maintainApplicantAnswers,
  processApplicationJob,
  runApplicationMaintenance,
  type ApplicationComponent,
  type ApplicationJobEnv,
} from "../src/application-jobs.ts";
import { prepareApplicationRequest, type ApplicationEnv } from "../src/application.ts";
import { applicationSignatures } from "../src/application-security.ts";
import { failD1, type WaitUntilContext } from "../src/stores/d1.ts";
import type { PublicCache } from "../src/request-context.ts";
import { answers, runApplicationComponent } from "./application-fixture.ts";
import { run, runPrepared, type WithDb } from "./run-effect.ts";

const SECRET_MARKER = "SECRET_MARKER_DO_NOT_LEAK_9f2a1c";

const APPLICATION_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const REVIEWER_ID = "300000000000000001";

const APPLICATIONS_CHANNEL_ID = "400000000000000001";

const APPLY_CHANNEL_ID = "400000000000000002";

const TRIAL_ROLE_ID = "400000000000000003";

const THREAD_ID = "600000000000000001";

const REVIEW_THREAD_ID = "600000000000000002";

const FORM_SECRET = "synthetic-test-secret-with-32-chars!";

const PUBLIC_ORIGIN = "https://tiger.example.test";

const decodeRecoveryLog = Schema.decodeUnknownOption(Schema.Struct({
  event: Schema.String,
  operation: Schema.String,
  code: Schema.String,
}));

const decodeStringRow = Schema.decodeUnknownSync(Schema.Struct({ value: Schema.String }));

const decodeNullableStringRow = Schema.decodeUnknownSync(Schema.Struct({ value: Schema.NullOr(Schema.String) }));

const decodeCountRow = Schema.decodeUnknownSync(Schema.Struct({ count: Schema.Finite }));

interface RecoveryLog {
  readonly event: string;
  readonly operation: string;
  readonly code: string;
}

async function captureWarnings(action: () => Promise<void>): Promise<{ readonly raw: readonly string[]; readonly parsed: readonly RecoveryLog[] }> {
  const original = console.warn;
  const raw: string[] = [];

  console.warn = (...args: unknown[]) => {
    raw.push(args.map(String).join(" "));
  };

  try {
    await action();
  } finally {
    console.warn = original;
  }

  const parsed: RecoveryLog[] = [];

  for (const line of raw) {
    try {
      const decoded = decodeRecoveryLog(JSON.parse(line));

      if (Option.isSome(decoded)) parsed.push(decoded.value);
    } catch {
      continue;
    }
  }

  return { raw, parsed };
}

function assertNoSecretLeak(raw: readonly string[]): void {
  for (const line of raw) {
    assert.equal(line.includes(SECRET_MARKER), false, "logs must never contain raw error text");
  }
}

function createWaitUntil() {
  const pending: Promise<void>[] = [];

  const context: WaitUntilContext = {
    waitUntil(task: Promise<void>) {
      pending.push(task);
    },
  };

  return {
    context,
    async settle() {
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length);
        await Promise.all(batch);
      }
    },
  };
}

function createMemoryCache(): PublicCache {
  const entries = new Map<string, Response>();

  return {
    async match(request: string | Request) {
      const key = request instanceof Request ? request.url : request;

      return entries.get(key)?.clone();
    },
    async put(request: string | Request, response: Response) {
      const key = request instanceof Request ? request.url : request;
      entries.set(key, response.clone());
    },
  };
}

function failStatementOnSql(
  db: D1Database,
  predicate: (sql: string) => boolean,
  errorFactory: () => Error,
): D1Database {
  const failingStatements = new WeakSet<D1PreparedStatement>();
  const originalStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  const wrap = (sql: string, stmt: D1PreparedStatement): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind(...values: D1Value[]): D1PreparedStatement {
        return wrap(sql, stmt.bind(...values));
      },
      async run(): Promise<D1Result> {
        if (predicate(sql)) throw errorFactory();

        return stmt.run();
      },
      async first<T extends object>(): Promise<T | null> {
        if (predicate(sql)) throw errorFactory();

        return stmt.first<T>();
      },
      async all<T extends object>(): Promise<{ readonly results: T[] }> {
        if (predicate(sql)) throw errorFactory();

        return stmt.all<T>();
      },
    };

    originalStatements.set(wrapped, stmt);

    if (predicate(sql)) failingStatements.add(wrapped);

    return wrapped;
  };

  const originalBatch = db.batch?.bind(db);

  if (originalBatch === undefined) {
    return {
      prepare(sql: string): D1PreparedStatement {
        return wrap(sql, db.prepare(sql));
      },
    };
  }

  return {
    prepare(sql: string): D1PreparedStatement {
      return wrap(sql, db.prepare(sql));
    },
    async batch(statements: readonly D1PreparedStatement[]) {
      if (statements.some(statement => failingStatements.has(statement))) throw errorFactory();

      return originalBatch(statements.map(statement => originalStatements.get(statement) ?? statement));
    },
  };
}

function createJobEnv(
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

function createAppEnv(
  db: D1Database,
  options: {
    readonly send?: (body: { readonly id: string }) => Promise<void>;
    readonly ai?: ApplicationAi;
  } = {},
): WithDb<ApplicationEnv> {
  const base: WithDb<ApplicationEnv> = {
    DB: db,
    FORM_SECRET,
    DISCORD_APPLICATION_ID: APPLICATION_ID,
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_GUILD_ID: GUILD_ID,
    PUBLIC_SITE_ORIGIN: PUBLIC_ORIGIN,
    JOBS: { send: options.send ?? (async () => {}) },
    AI_GATEWAY_NAME: "synthetic-gateway",
  };

  if (options.ai === undefined) return base;

  return { ...base, AI: options.ai, AI_APPLICATION_MODEL: "@cf/meta/llama-3.1-8b-instruct" };
}

function seedReviewer(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare(`
    INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at)
    VALUES (?, 'Reviewer', 'officer', '["recruitment"]', '2026-09-01T00:00:00Z')
  `).run(REVIEWER_ID);
}

function seedApplication(
  database: ReturnType<typeof openMigratedDatabase>["database"],
  options: {
    readonly id: number;
    readonly status?: string;
    readonly threadId?: string | null;
    readonly reviewThreadId?: string | null;
    readonly cardId?: string | null;
    readonly createdAt?: string;
    readonly joinedAt?: string | null;
    readonly nextJoinCheckAt?: string | null;
  },
): void {
  seedReviewer(database);
  const discordUserId = String(500000000000000000n + BigInt(options.id));

  database.prepare(`
    INSERT INTO applications (
      id, discord_user_id, discord_username, answers, followup, followup_source,
      posting_version, status, created_at, summary, thread_id, review_thread_id,
      card_id, joined_at, next_join_check_at
    ) VALUES (?, ?, ?, ?, ?, 'fallback', 'm2', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    options.id,
    discordUserId,
    `Applicant${options.id}`,
    JSON.stringify(answers()),
    "Synthetic follow-up?",
    options.status ?? "open",
    options.createdAt ?? "2026-09-01T00:00:00Z",
    JSON.stringify({ summary: "Synthetic summary.", strengths: [], concerns: [], questions: [] }),
    options.threadId === undefined ? THREAD_ID : options.threadId,
    options.reviewThreadId === undefined ? REVIEW_THREAD_ID : options.reviewThreadId,
    options.cardId ?? null,
    options.joinedAt ?? null,
    options.nextJoinCheckAt ?? null,
  );
}

test("application.ts logs structured recovery without leaking secrets for receipt join check", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedApplication(database, { id: 1, status: "awaiting_join", threadId: null });

  const signatures = applicationSignatures(FORM_SECRET);
  const token = `1.${await signatures.sign("status", "1")}`;
  const env = createAppEnv(d1);
  const wait = createWaitUntil();

  const { raw, parsed } = await captureWarnings(async () => {
    const response = await runPrepared(env, prepareApplicationRequest(
      new Request(`${PUBLIC_ORIGIN}/apply/status?t=${token}`),
      env,
      wait.context,
      createMemoryCache(),
      fetch,
      () => new Date("2026-09-10T00:00:00Z"),
      () => failD1("join-check", new Error(`network connection lost ${SECRET_MARKER}`)),
    ));

    assert.equal(response.status, 200);
    assert.ok(response.headers.get("Refresh"));
    await wait.settle();
  });

  assertNoSecretLeak(raw);
  assert.ok(parsed.some(entry =>
    entry.event === "application_recovery"
    && entry.operation === "receipt_join_check"
    && entry.code === "network",
  ), "receipt_join_check emits controlled network failure code");
});

test("application.ts logs structured recovery when deferred job enqueue fails on callback", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const draftToken = "a".repeat(32);
  const stateToken = "b".repeat(32);
  const signatures = applicationSignatures(FORM_SECRET);
  const stateSig = await signatures.sign("oauth", `${draftToken}:1:${stateToken}`);
  const digestBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stateToken));
  const stateHash = [...new Uint8Array(digestBuffer)].map(byte => byte.toString(16).padStart(2, "0")).join("");

  database.prepare(`
    INSERT INTO application_drafts (
      token, revision, answers, followup, followup_source, history_rev,
      posting_version, consent_at, loot_policy_version, loot_policy_agreed_at,
      addon_agreed_at, created_at, updated_at, expires_at
    ) VALUES (?, 1, ?, 'Follow-up?', 'fallback', 1, 'm2', '2026-09-10T00:00:00Z', 'v1', '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z', '2026-09-10T05:00:00Z')
  `).run(draftToken, JSON.stringify({ ...answers(), followup: "My followup answer" }));

  database.prepare(`
    INSERT INTO application_oauth_states (state_hash, token, revision, created_at, expires_at)
    VALUES (?, ?, 1, '2026-09-10T00:00:00Z', '2026-09-10T05:00:00Z')
  `).run(stateHash, draftToken);

  const env = createAppEnv(d1, {
    send: async () => {
      throw new Error(`network connection lost ${SECRET_MARKER}`);
    },
  });

  const transport: typeof fetch = async (input) => {
    const url = String(input);

    if (url.includes("/oauth2/token")) {
      return Response.json({ access_token: "synthetic-token", token_type: "Bearer" });
    }

    return Response.json({ id: "500000000000000099", username: "SyntheticApplicant" });
  };

  const wait = createWaitUntil();

  const { raw, parsed } = await captureWarnings(async () => {
    const response = await runPrepared(env, prepareApplicationRequest(
      new Request(`${PUBLIC_ORIGIN}/apply/callback?state=${encodeURIComponent(`${stateToken}.${stateSig}`)}&code=synthetic-code`, {
        headers: { Cookie: `tt_draft=${draftToken}` },
      }),
      env,
      wait.context,
      createMemoryCache(),
      transport,
      () => new Date("2026-09-10T00:01:00Z"),
    ));

    assert.equal(response.status, 303);
    assert.equal(response.headers.get("Location"), "/apply/sent");
    await wait.settle();
  });

  assertNoSecretLeak(raw);
  assert.ok(parsed.some(entry =>
    entry.event === "application_recovery"
    && entry.operation === "submit_enqueue_job"
    && entry.code === "network",
  ), "submit_enqueue_job emits controlled network failure code");

  const jobState = decodeStringRow(database.prepare("SELECT state AS value FROM jobs WHERE kind = 'apply_created'").get());
  assert.equal(jobState.value, "created", "failed queue send leaves outbox job in created state");
});

test("application.ts logs structured recovery when followup AI reservation fails", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const draftToken = "c".repeat(32);
  const historyNum = questionNumber("history");
  const signatures = applicationSignatures(FORM_SECRET);
  const csrf = await signatures.sign("csrf", `${draftToken}:0`);
  const partialAnswers = answers();
  delete partialAnswers.history;
  delete partialAnswers.followup;

  database.prepare(`
    INSERT INTO application_drafts (
      token, revision, answers, followup, followup_source, history_rev,
      posting_version, created_at, updated_at, expires_at
    ) VALUES (?, 0, ?, NULL, NULL, 0, 'm2', '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z', '2026-09-10T05:00:00Z')
  `).run(draftToken, JSON.stringify(partialAnswers));

  const failingDb = failStatementOnSql(
    d1,
    sql => sql.includes("INTO jobs"),
    () => new Error(`D1_ERROR: SQLITE_BUSY ${SECRET_MARKER}`),
  );

  const ai: ApplicationAi = {
    async run() {
      return { response: "Unused" };
    },
  };

  const env = createAppEnv(failingDb, { ai });
  const wait = createWaitUntil();
  const body = new URLSearchParams({ _revision: "0", _csrf: csrf, answer: "Raided mythic for three tiers.", action: "continue" });

  const { raw, parsed } = await captureWarnings(async () => {
    const response = await runPrepared(env, prepareApplicationRequest(
      new Request(`${PUBLIC_ORIGIN}/apply/q/${historyNum}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: PUBLIC_ORIGIN,
          Cookie: `tt_draft=${draftToken}`,
        },
        body: body.toString(),
      }),
      env,
      wait.context,
      createMemoryCache(),
      fetch,
      () => new Date("2026-09-10T00:01:00Z"),
    ));

    assert.equal(response.status, 303);
    await wait.settle();
  });

  assertNoSecretLeak(raw);
  assert.ok(parsed.some(entry =>
    entry.event === "application_recovery"
    && entry.operation === "generate_followup"
    && entry.code === "database:busy",
  ), "generate_followup emits controlled database:busy failure code");

  const followupSource = decodeStringRow(database.prepare("SELECT followup_source AS value FROM application_drafts WHERE token = ?").get(draftToken));
  assert.equal(followupSource.value, "fallback", "draft preserves fallback followup when AI reservation fails");
});

test("application-jobs.ts logs structured recovery on enqueue releaseDispatch failure", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  seedApplication(database, { id: 1, status: "accepted", joinedAt: "2026-09-18T00:00:00Z" });
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('stale-1', 'application:1:join-grant', 'application_join_grant', '{"application_id":1}', 'created', 0, '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z')
  `).run();

  const failingDb = failStatementOnSql(
    d1,
    sql => sql.includes("SET state = 'created'") && sql.includes("WHERE id = ?"),
    () => new Error(`D1_ERROR: SQLITE_BUSY ${SECRET_MARKER}`),
  );

  const env = createJobEnv(failingDb, async () => {
    throw new Error(`network connection lost ${SECRET_MARKER}`);
  });

  const { raw, parsed } = await captureWarnings(async () => {
    await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(async () => Response.json([]), createDiscordGlobalLimit()), "2026-09-18T00:30:00Z"));
  });

  assertNoSecretLeak(raw);
  assert.ok(parsed.some(entry =>
    entry.event === "application_job_recovery"
    && entry.operation === "enqueue_release_dispatch"
    && entry.code === "database:busy",
  ), "enqueue_release_dispatch emits controlled database:busy failure code");
});

test("application-jobs.ts refuses to create duplicate threads when thread discovery fails", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  seedApplication(database, { id: 1, status: "open", threadId: null, reviewThreadId: null, cardId: null });
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES
      ('apply-1', 'application:1:created', 'apply_created', '{"application_id":1}', 'created', 0, '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z'),
      ('thread-1', 'application:1:thread', 'application_thread', '{"application_id":1}', 'created', 1, '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z')
  `).run();

  const env = createJobEnv(d1);
  let threadCreates = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v10/u, "");
    const method = init?.method ?? "GET";

    if (method === "GET" && path.includes("/members/")) {
      return Response.json({ user: { id: "500000000000000001" }, roles: [] });
    }

    if (method === "GET" && path.endsWith("/threads/active")) {
      throw new Error(`network connection lost ${SECRET_MARKER}`);
    }

    if (method === "POST" && path === `/channels/${APPLY_CHANNEL_ID}/threads`) {
      threadCreates += 1;

      return Response.json({ id: "600000000000000011" });
    }

    return Response.json([]);
  };

  const { raw } = await captureWarnings(async () => {
    await assert.rejects(() => run(env, processApplicationJob({
      id: "apply-1",
      kind: "apply_created",
      payload: '{"application_id":1}',
      attempts: 0,
    }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));
  });

  assertNoSecretLeak(raw);
  assert.equal(threadCreates, 0);

  const threadRow = decodeNullableStringRow(database.prepare("SELECT thread_id AS value FROM applications WHERE id = 1").get());
  assert.equal(threadRow.value, null);
});

test("application-jobs.ts logs structured recovery on applicant answer fetch and save failures", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  seedApplication(database, { id: 1, status: "open", threadId: THREAD_ID, reviewThreadId: REVIEW_THREAD_ID });
  database.prepare(`
    INSERT INTO application_questions (id, application_id, job_key, asked_by, question, message_id, asked_at)
    VALUES (1, 1, 'ask-1', ?, 'Any logs?', '700000000000000001', '2026-09-10T00:00:00Z')
  `).run(REVIEWER_ID);

  const env = createJobEnv(d1);

  const fetchFailureResult = await captureWarnings(async () => {
    await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(async () => {
      throw new Error(`network connection lost ${SECRET_MARKER}`);
    }, createDiscordGlobalLimit()), "2026-09-10T01:00:00Z"));
  });

  assertNoSecretLeak(fetchFailureResult.raw);
  assert.ok(fetchFailureResult.parsed.some(entry =>
    entry.event === "application_job_recovery"
    && entry.operation === "fetch_applicant_thread_messages"
    && entry.code === "network",
  ), "fetch_applicant_thread_messages emits controlled network failure code");

  const stillOpen = decodeCountRow(database.prepare("SELECT COUNT(*) AS count FROM application_questions WHERE answered_at IS NULL").get());
  assert.equal(stillOpen.count, 1, "question remains unanswered after Discord fetch failure");

  const failingSaveDb = failStatementOnSql(
    d1,
    sql => sql.includes("UPDATE application_questions") && sql.includes("answered_at"),
    () => new Error(`D1_ERROR: SQLITE_BUSY ${SECRET_MARKER}`),
  );

  const saveEnv = createJobEnv(failingSaveDb);

  const saveFailureResult = await captureWarnings(async () => {
    await run(saveEnv, maintainApplicantAnswers(saveEnv, withDiscordGlobalLimit(async () => Response.json([{
      id: "700000000000000002",
      author: { id: "500000000000000001" },
      content: "Here are my logs",
    }]), createDiscordGlobalLimit()), "2026-09-10T01:05:00Z"));
  });

  assertNoSecretLeak(saveFailureResult.raw);
  assert.ok(saveFailureResult.parsed.some(entry =>
    entry.event === "application_job_recovery"
    && entry.operation === "maintain_applicant_answers"
    && entry.code === "database:busy",
  ), "maintain_applicant_answers emits controlled database:busy failure code");
});

test("application-jobs.ts logs structured recovery on maintenance loops without marking jobs done", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  seedApplication(database, { id: 1, status: "awaiting_join", threadId: null, reviewThreadId: null, createdAt: "2026-09-01T00:00:00Z" });
  seedApplication(database, { id: 2, status: "accepted", threadId: null, reviewThreadId: null, joinedAt: null, nextJoinCheckAt: "2026-09-09T00:00:00Z" });
  seedApplication(database, { id: 3, status: "open", threadId: THREAD_ID, reviewThreadId: REVIEW_THREAD_ID, createdAt: "2026-09-01T00:00:00Z" });

  const env = createJobEnv(d1);

  const { raw, parsed } = await captureWarnings(async () => {
    await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(async () => {
      throw new Error(`network connection lost ${SECRET_MARKER}`);
    }, createDiscordGlobalLimit()), "2026-09-10T00:00:00Z"));
  });

  assertNoSecretLeak(raw);

  for (const [operation, expectedCode] of [
    ["maintain_due_application", "unknown"],
    ["maintain_pending_join", "unknown"],
    ["maintain_review_reminder", "unknown"],
  ] as const) {
    assert.ok(parsed.some(entry =>
      entry.event === "application_job_recovery"
      && entry.operation === operation
      && entry.code === expectedCode,
    ), `${operation} emits controlled ${expectedCode} failure code`);
  }

  const reminderJob = decodeStringRow(database.prepare("SELECT state AS value FROM jobs WHERE job_key = 'application:3:review-reminder'").get());
  assert.notEqual(reminderJob.value, "done", "failed review reminder is not marked done");
});

test("application-jobs.ts logs structured recovery when failing an exhausted job fails and still rejects", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  seedApplication(database, { id: 1, status: "open" });
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('exhausted-1', 'application:1:refresh', 'application_refresh_card', '{"application_id":1}', 'created', ?, '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z')
  `).run(MAX_JOB_ATTEMPTS);

  const failingDb = failStatementOnSql(
    d1,
    sql => sql.includes("SET state = 'failed'"),
    () => new Error(`D1_ERROR: SQLITE_BUSY ${SECRET_MARKER}`),
  );

  const env = createJobEnv(failingDb);

  const { raw, parsed } = await captureWarnings(async () => {
    await assert.rejects(
      () => run(env, processApplicationJob({
        id: "exhausted-1",
        kind: "application_refresh_card",
        payload: '{"application_id":1}',
        attempts: MAX_JOB_ATTEMPTS,
      }, env, withDiscordGlobalLimit(async () => Response.json({}), createDiscordGlobalLimit()))),
      /Application job failed/u,
    );
  });

  assertNoSecretLeak(raw);
  assert.ok(parsed.some(entry =>
    entry.event === "application_job_recovery"
    && entry.operation === "fail_exhausted_application_job"
    && entry.code === "database:busy",
  ), "fail_exhausted_application_job emits controlled database:busy failure code");
});

test("application-jobs.ts logs structured recovery on deferred component patch and card refresh failures", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  seedApplication(database, { id: 1, status: "open", threadId: THREAD_ID, reviewThreadId: REVIEW_THREAD_ID });
  const askId = await createApplicationComponentId("ask", 1, FORM_SECRET);
  const reviewId = await createApplicationComponentId("review", 1, FORM_SECRET);

  const askInput: ApplicationComponent = {
    id: "900000000000000001",
    type: 5,
    application_id: APPLICATION_ID,
    guild_id: GUILD_ID,
    channel_id: APPLICATIONS_CHANNEL_ID,
    token: "synthetic-interaction-token",
    member: { user: { id: REVIEWER_ID } },
    data: {
      custom_id: askId,
      components: [{ type: 1, components: [{ type: 4, custom_id: "message", value: "What specs do you play?" }] }],
    },
  };

  const waitAsk = createWaitUntil();
  const askEnv = createJobEnv(d1);

  const askLogs = await captureWarnings(async () => {
    const response = await runApplicationComponent(askEnv, askInput, waitAsk.context, async () => {
      throw new Error(`network connection lost ${SECRET_MARKER}`);
    });

    assert.equal(response.status, 200);
    await waitAsk.settle();
  });

  assertNoSecretLeak(askLogs.raw);
  assert.ok(askLogs.parsed.some(entry =>
    entry.event === "application_job_recovery"
    && entry.operation === "patch_deferred_response"
    && entry.code === "network",
  ), "patch_deferred_response emits controlled network failure code");

  const reviewInput: ApplicationComponent = {
    id: "900000000000000002",
    type: 5,
    application_id: APPLICATION_ID,
    guild_id: GUILD_ID,
    channel_id: APPLICATIONS_CHANNEL_ID,
    token: "synthetic-interaction-token-2",
    member: { user: { id: REVIEWER_ID } },
    data: {
      custom_id: reviewId,
      components: [
        { type: 1, components: [{ type: 4, custom_id: "scores", value: "3 3 3 3 3" }] },
        { type: 1, components: [{ type: 4, custom_id: "reason", value: "Solid logs and attitude." }] },
      ],
    },
  };

  const failingRefreshDb = failStatementOnSql(
    d1,
    sql => sql.includes("SET state = 'enqueued'"),
    () => new Error(`D1_ERROR: SQLITE_BUSY ${SECRET_MARKER}`),
  );

  const waitReview = createWaitUntil();
  const reviewEnv = createJobEnv(failingRefreshDb);

  const reviewLogs = await captureWarnings(async () => {
    const response = await runApplicationComponent(reviewEnv, reviewInput, waitReview.context, async () => Response.json({}));

    assert.equal(response.status, 200);
    await waitReview.settle();
  });

  assertNoSecretLeak(reviewLogs.raw);
  assert.ok(reviewLogs.parsed.some(entry =>
    entry.event === "application_job_recovery"
    && entry.operation === "queue_review_card_refresh"
    && entry.code === "database:busy",
  ), "queue_review_card_refresh emits controlled database:busy failure code");

  const reviewCount = decodeCountRow(database.prepare("SELECT COUNT(*) AS count FROM application_human_reviews WHERE application_id = 1").get());
  assert.equal(reviewCount.count, 1, "human review remains persisted when deferred card refresh fails");
});

test("processApplicationJob refuses unknown job kinds before claiming work", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('unknown-1', 'unknown-1', 'synthetic_unknown_kind', '{"foo":"bar"}', 'enqueued', 0, '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z')
  `).run();

  const env = createJobEnv(d1);
  let claimed = 0;

  const handled = await run(env, processApplicationJob(
    { id: "unknown-1", kind: "synthetic_unknown_kind", payload: '{"foo":"bar"}', attempts: 0 },
    env,
    withDiscordGlobalLimit(async () => Response.json({}), createDiscordGlobalLimit()),
    () => { claimed += 1; },
  ));

  assert.equal(handled, false);
  assert.equal(claimed, 0);

  const row = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String, attempts: Schema.Finite }))(
    database.prepare("SELECT state, attempts FROM jobs WHERE id = 'unknown-1'").get(),
  );

  assert.equal(row.state, "enqueued");
  assert.equal(row.attempts, 0);
});

test("runApplicationMaintenance propagates D1 read failures instead of swallowing them", async (t) => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const failingDueDb = failStatementOnSql(
    d1,
    sql => sql.includes("FROM applications") && sql.includes("awaiting_join"),
    () => new Error(`D1_ERROR: SQLITE_BUSY ${SECRET_MARKER}`),
  );

  const dueEnv = createJobEnv(failingDueDb);

  await assert.rejects(
    () => run(dueEnv, runApplicationMaintenance(dueEnv, withDiscordGlobalLimit(async () => Response.json([]), createDiscordGlobalLimit()), "2026-09-18T00:30:00Z")),
  );

  const failingSweepDb = failStatementOnSql(
    d1,
    sql => sql.includes("FROM jobs") && sql.includes("kind IN ("),
    () => new Error(`D1_ERROR: SQLITE_BUSY ${SECRET_MARKER}`),
  );

  const sweepEnv = createJobEnv(failingSweepDb);

  await assert.rejects(
    () => run(sweepEnv, runApplicationMaintenance(sweepEnv, withDiscordGlobalLimit(async () => Response.json([]), createDiscordGlobalLimit()), "2026-09-18T00:30:00Z")),
  );
});
