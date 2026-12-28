import type { WaitUntilContext } from "../src/stores/d1.ts";
import assert from "node:assert/strict";
import { runApplicationComponent } from "./application-fixture.ts";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseObject } from "@tiger/core/schema";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { getApplication } from "../src/domain/application.ts";
import { type JobRecord, JobsStore } from "../src/stores/jobs-store.ts";
import { ADDON_REQUIRED_TEXT } from "@tiger/core/application";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import {
  applicationComponentSchema,
  createApplicationComponentId,
  maintainApplicantAnswers,
  prepareApplicationComponent,
  processApplicationJob,
  runApplicationMaintenance,
  type ApplicationComponent,
  type ApplicationJobEnv,
} from "../src/application-jobs.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, type WithDb, runPrepared } from "./run-effect.ts";

const decodeQueuedJob = Schema.decodeUnknownSync(Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  payload: Schema.String,
  attempts: Schema.Finite,
}));

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodeStateRow = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }));

const decodeStateAttemptsRow = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String, attempts: Schema.Finite }));

const decodeStateResultRefRow = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String, result_ref: Schema.NullOr(Schema.String) }));

const decodeAtRow = Schema.decodeUnknownSync(Schema.Struct({ at: Schema.NullOr(Schema.String) }));

const decodeCountRow = Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Finite }));

const decodeContentOption = Schema.decodeUnknownOption(Schema.Struct({ content: Schema.String }));

const decodeOptionalContent = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String) }));

const decodeQuestionPayload = Schema.decodeUnknownSync(Schema.Struct({ allowed_mentions: looseObject }));

const decodeNoticePayload = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String, allowed_mentions: looseObject }));

const decodeAnswerPayload = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String, allowed_mentions: looseObject }));

const decodeMentionBody = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String, allowed_mentions: Schema.Struct({ users: Schema.Array(Schema.String) }) }));

const decodeDmBody = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String, allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }) }));

const decodeApplicationComponent = Schema.decodeUnknownSync(applicationComponentSchema);

const APPLICATION_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const APPLICATIONS_CHANNEL_ID = "400000000000000001";

const APPLY_CHANNEL_ID = "400000000000000002";

const APPLICANT_ID = "500000000000000001";

const CARD_ID = "600000000000000002";

const REVIEW_THREAD_ID = CARD_ID;

const DM_CHANNEL_ID = "600000000000000003";

const THREAD_MESSAGE_ID = "700000000000000001";

const DM_MESSAGE_ID = "700000000000000002";

interface CapturedCall {
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
}

interface DiscordFixtureOptions {
  readonly privacyRefused?: boolean;
  readonly applicantJoined?: boolean;
}

const TRIAL_ROLE_ID = "400000000000000003";

const FORM_SECRET = "non-hex production-style secret!!";

const REVIEWER_A = "300000000000000001";

const THREAD_ID = "600000000000000001";

const REVIEWER_B = "300000000000000002";

const FORGED_REVIEWER = "300000000000000003";

const componentEmbedSchema = Schema.Struct({
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
});

const decodeCardBody = Schema.decodeUnknownSync(Schema.Struct({ embeds: Schema.Array(componentEmbedSchema) }));

const componentDataSchema = Schema.Struct({
  flags: Schema.optional(Schema.Finite),
  content: Schema.optional(Schema.String),
  embeds: Schema.optional(Schema.Array(componentEmbedSchema)),
  components: Schema.optional(Schema.Array(Schema.Struct({
    type: Schema.Finite,
    components: Schema.Array(Schema.Struct({
      type: Schema.Finite,
      custom_id: Schema.optional(Schema.String),
      style: Schema.optional(Schema.Finite),
      label: Schema.optional(Schema.String),
      required: Schema.optional(Schema.Boolean),
      max_length: Schema.optional(Schema.Finite),
    })),
  }))),
});

const componentResponseSchema = Schema.Struct({
  type: Schema.Finite,
  data: componentDataSchema,
});

const decodeComponentResponse = Schema.decodeUnknownSync(componentResponseSchema);

const decodeJobPayload = Schema.decodeUnknownSync(Schema.Struct({
  application_id: Schema.Finite,
  jobKey: Schema.optional(Schema.String),
}));

const decodeChildJob = Schema.decodeUnknownSync(Schema.Struct({
  kind: Schema.String,
  state: Schema.String,
  payload: Schema.String,
}));

type ModalRows = NonNullable<ApplicationComponent["data"]["components"]>;

type ComponentResponse = typeof componentResponseSchema.Type;

const APPLICATION_ROW_ID = 1;

function seedApplication(
  database: DatabaseSync,
  threadId: string | null = null,
  consentAt: string | null = null,
  lootPolicyAgreedAt: string | null = null,
  lootPolicyVersion: string | null = null,
  addonAgreedAt: string | null = null,
): void {
  database.prepare(`
    INSERT INTO members (id, display_name, rank, duties, joined_at)
    VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)
  `).run(
    REVIEWER_A,
    "Reviewer A",
    "officer",
    '["recruitment"]',
    "2026-09-01T00:00:00Z",
    REVIEWER_B,
    "Reviewer B",
    "officer",
    '["recruitment"]',
    "2026-09-01T00:00:00Z",
  );
  database.prepare(`
    INSERT INTO applications (
      id, discord_user_id, discord_username, answers, followup, followup_source,
      posting_version, status, created_at, summary, thread_id, consent_at,
      loot_policy_agreed_at, loot_policy_version, addon_agreed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    APPLICATION_ROW_ID,
    APPLICANT_ID,
    "Applicant",
    JSON.stringify({ role: "healer", history: "A detailed raid history" }),
    "What did you observe after the change?",
    "fallback",
    "m2",
    "open",
    "2026-09-01T00:00:00Z",
    JSON.stringify({
      summary: "A concise suggested draft.",
      strengths: [],
      concerns: [],
      questions: [],
    }),
    threadId,
    consentAt,
    lootPolicyAgreedAt,
    lootPolicyVersion,
    addonAgreedAt,
  );
}

function envFor(db: D1Database): WithDb<ApplicationJobEnv> {
  return {
    DB: db,
    DISCORD_BOT_TOKEN: "test-discord-bot-token",
    DISCORD_APPLICATION_ID: APPLICATION_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_APPLICATIONS_CHANNEL_ID: APPLICATIONS_CHANNEL_ID,
    DISCORD_APPLY_CHANNEL_ID: APPLY_CHANNEL_ID,
    DISCORD_TRIAL_ROLE_ID: TRIAL_ROLE_ID,
    FORM_SECRET,
    JOBS: { async send(): Promise<void> {} },
  };
}

function createApplyJob(d1: D1Database, id: string) {
  return createJobRow(d1, id, "apply_created", { application_id: APPLICATION_ROW_ID }, `apply_created:${APPLICATION_ROW_ID}`, "2026-09-15T00:00:00Z");
}

type JobPayload = Readonly<Record<string, string | number | boolean | null>>;

async function createJobRow(
  d1: D1Database,
  id: string,
  kind: string,
  payload: JobPayload,
  jobKey = `${kind}:${APPLICATION_ROW_ID}`,
  now = "2026-09-18T00:00:00Z",
): Promise<JobRecord> {
  const created = await run(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "application-jobs" }, {
    id,
    job_key: jobKey,
    kind,
    payload: JSON.stringify(payload),
    now,
  })));

  return created.job;
}

function discordTransport(
  calls: CapturedCall[],
  options: DiscordFixtureOptions = {},
): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    url.pathname = url.pathname.replace(/^\/api\/v10/u, "");
    const method = init?.method ?? "GET";

    const body: unknown = init?.body === undefined
      ? undefined
      : JSON.parse(decodeString(init.body));

    calls.push({ path: url.pathname, method, body });

    if (url.pathname === `/guilds/${GUILD_ID}/members/${APPLICANT_ID}`) {
      return options.applicantJoined === false
        ? Response.json({ code: 10007 }, { status: 404 })
        : new Response(null, { status: 204 });
    }

    if (url.pathname === `/guilds/${GUILD_ID}/members/${APPLICANT_ID}/roles/${TRIAL_ROLE_ID}`) {
      return options.applicantJoined === false
        ? Response.json({ code: 10007 }, { status: 404 })
        : new Response(null, { status: 204 });
    }

    if (method === "GET" && url.pathname === `/guilds/${GUILD_ID}/threads/active`) {
      return Response.json({ threads: [{ id: THREAD_ID, parent_id: APPLY_CHANNEL_ID, name: "Applicant" }] });
    }

    if (method === "POST" && url.pathname === `/channels/${APPLY_CHANNEL_ID}/threads`) {
      return Response.json({ id: THREAD_ID });
    }

    if (method === "PUT" && url.pathname.startsWith(`/channels/${THREAD_ID}/thread-members/`)) {
      return new Response(null, { status: 204 });
    }

    if (method === "POST" && url.pathname === `/channels/${THREAD_ID}/messages`) {
      return Response.json({ id: THREAD_MESSAGE_ID, channel_id: THREAD_ID });
    }

    if (method === "POST" && url.pathname === `/channels/${APPLICATIONS_CHANNEL_ID}/messages`) {
      return Response.json({ id: CARD_ID, channel_id: APPLICATIONS_CHANNEL_ID });
    }

    if (method === "POST" && url.pathname === `/channels/${APPLICATIONS_CHANNEL_ID}/messages/${CARD_ID}/threads`) {
      return Response.json({ id: REVIEW_THREAD_ID, channel_id: APPLICATIONS_CHANNEL_ID });
    }

    if (method === "GET" && url.pathname === `/channels/${CARD_ID}`) {
      return Response.json({ id: REVIEW_THREAD_ID });
    }

    if (method === "GET" && url.pathname.endsWith("/messages")) {
      return Response.json([]);
    }

    if (method === "POST" && url.pathname === "/users/@me/channels") {
      if (options.privacyRefused) {
        return Response.json({ code: 50007 }, { status: 403 });
      }

      return Response.json({ id: DM_CHANNEL_ID });
    }

    if (method === "POST" && url.pathname === `/channels/${DM_CHANNEL_ID}/messages`) {
      return Response.json({ id: DM_MESSAGE_ID, channel_id: DM_CHANNEL_ID });
    }

    if ((method === "POST" && url.pathname === `/channels/${REVIEW_THREAD_ID}/messages`) ||
        (method === "PATCH" && url.pathname === `/channels/${REVIEW_THREAD_ID}/messages/${THREAD_MESSAGE_ID}`)) {
      return Response.json({ id: THREAD_MESSAGE_ID, channel_id: REVIEW_THREAD_ID });
    }

    if (method === "PUT" && url.pathname === `/channels/${REVIEW_THREAD_ID}/pins/${THREAD_MESSAGE_ID}`) {
      return new Response(null, { status: 204 });
    }

    if (method === "PATCH" && url.pathname === `/channels/${APPLICATIONS_CHANNEL_ID}/messages/${CARD_ID}`) {
      return Response.json({ id: CARD_ID, channel_id: APPLICATIONS_CHANNEL_ID });
    }

    if (method === "PATCH" && (url.pathname === `/channels/${THREAD_ID}` || url.pathname === `/channels/${REVIEW_THREAD_ID}`)) {
      return Response.json({ id: url.pathname.split("/").at(-1) });
    }

    throw new Error(`Unexpected Discord request: ${method} ${url.pathname}`);
  };
}

function componentPayload(
  customId: string,
  actor: string,
  type: 3 | 5,
  components: ModalRows = [],
): ApplicationComponent {
  return decodeApplicationComponent({
    id: "700000000000000022",
    type,
    application_id: APPLICATION_ID,
    guild_id: GUILD_ID,
    channel_id: APPLICATIONS_CHANNEL_ID,
    token: "interaction-token",
    member: {
      user: { id: actor },
      roles: ["forged-gm-role", "forged-recruitment-role"],
    },
    data: { custom_id: customId, components },
  });
}

const componentContext: WaitUntilContext = { waitUntil() {} };

async function bodyOf(response: Response): Promise<ComponentResponse> {
  return decodeComponentResponse(await response.json());
}

function dataOf(body: ComponentResponse): ComponentResponse["data"] {
  return body.data;
}

function summaryEmbed(data: ComponentResponse["data"]): typeof componentEmbedSchema.Type {
  const embed = data.embeds?.[0];
  assert.ok(embed);

  return embed;
}

function reviewSubmitPayload(customId: string, actor: string): ApplicationComponent {
  return componentPayload(customId, actor, 5, [
    { type: 1, components: [{ type: 4, custom_id: "scores", value: "3,2,3,2,3" }] },
    { type: 1, components: [{ type: 4, custom_id: "reason", value: "The officer recorded a human rationale." }] },
  ]);
}

test("officers are reminded once when an open application has no review after three days", async () => {
  const remindersIn = (calls: readonly CapturedCall[]): number => calls.filter(call => call.method === "POST" && call.path === `/channels/${REVIEW_THREAD_ID}/messages` && JSON.stringify(call.body).includes("with no review")).length;

  const waiting = openMigratedDatabase();
  seedApplication(waiting.database);
  waiting.database.prepare("UPDATE applications SET review_thread_id = ? WHERE id = ?").run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  const calls: CapturedCall[] = [];

  await run(waiting.d1, runApplicationMaintenance(envFor(waiting.d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit()), "2026-09-03T12:00:00.000Z"));
  assert.equal(remindersIn(calls), 0, "not before three days");

  await run(waiting.d1, runApplicationMaintenance(envFor(waiting.d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit()), "2026-09-04T12:00:00.000Z"));
  await run(waiting.d1, runApplicationMaintenance(envFor(waiting.d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit()), "2026-09-04T12:05:00.000Z"));
  assert.equal(remindersIn(calls), 1, "one reminder, not one per tick");
  waiting.database.close();

  const reviewed = openMigratedDatabase();
  seedApplication(reviewed.database);
  reviewed.database.prepare("UPDATE applications SET review_thread_id = ? WHERE id = ?").run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  reviewed.database.prepare("INSERT INTO application_human_reviews (application_id, officer_id, scores, reason, reviewed_at) VALUES (?, ?, '{}', 'Read it.', '2026-09-02T00:00:00Z')").run(APPLICATION_ROW_ID, REVIEWER_A);
  const reviewedCalls: CapturedCall[] = [];

  await run(reviewed.d1, runApplicationMaintenance(envFor(reviewed.d1), withDiscordGlobalLimit(discordTransport(reviewedCalls), createDiscordGlobalLimit()), "2026-09-05T12:00:00.000Z"));
  assert.equal(remindersIn(reviewedCalls), 0, "a recorded review needs no reminder");
  reviewed.database.close();
});

test("component IDs keep their signed form", async () => {
  assert.equal(await createApplicationComponentId("ask", 42, "0123456789abcdef0123456789abcdef-secret"), "tiger-team:application:ask:42:RsXHAEGhciihj90xt9zXwWZWIXmKRfoMgZRvAGuHu3Q");
  assert.equal(await createApplicationComponentId("accept_spec", "1234567890123", "another-secret-value-that-is-at-least-32-chars"), "tiger-team:application:accept_spec:1234567890123:G1Cng53IEINMrpza8HlDgHdE8zPoZc3XYP-61zIzRgo");
  await assert.rejects(createApplicationComponentId("ask", 42, "short"), /at least 32/u);
});

test("Ask works from the officer card, and says why when the applicant has no thread yet", async () => {
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const askId = await createApplicationComponentId("ask", APPLICATION_ROW_ID, FORM_SECRET);

  const joined = openMigratedDatabase();
  seedApplication(joined.database, THREAD_ID);
  const modal = await runPrepared(joined.d1, prepareApplicationComponent(componentPayload(askId, REVIEWER_A, 3), envFor(joined.d1), componentContext, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.ok(modal);
  const modalBody = await bodyOf(modal);
  assert.equal(modalBody.type, 9, "the card's Ask button opens the question form");
  joined.database.close();

  const waiting = openMigratedDatabase();
  seedApplication(waiting.database);
  const refused = await runPrepared(waiting.d1, prepareApplicationComponent(componentPayload(askId, REVIEWER_A, 3), envFor(waiting.d1), componentContext, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.ok(refused);
  assert.match(dataOf(await bodyOf(refused)).content ?? "", /haven't joined the server yet/u);
  waiting.database.close();
});

test("a new Ask can repeat a question but a retry queues it once", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedApplication(database, THREAD_ID);
  const env = envFor(d1);
  const askId = await createApplicationComponentId("ask", APPLICATION_ROW_ID, FORM_SECRET);
  const input = componentPayload(askId, REVIEWER_A, 5, [{ type: 1, components: [{ type: 4, custom_id: "message", value: "Any update?" }] }]);
  const transport = withDiscordGlobalLimit(async () => Response.json({}), createDiscordGlobalLimit());

  for (const id of ["700000000000000021", "700000000000000021", "700000000000000022"]) {
    const tasks: Promise<void>[] = [];
    await runPrepared(env, prepareApplicationComponent({ ...input, id }, env, { waitUntil(task) { tasks.push(task); } }, transport));
    await Promise.all(tasks);
  }

  assert.equal(database.prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'application_ask'").get()?.["n"], 2);
});

test("the officer's Ask answer is patched again after one Discord rate limit", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  const env = envFor(d1);
  const tasks: Promise<void>[] = [];
  const context: WaitUntilContext = { waitUntil(task): void { tasks.push(task); } };
  const patches: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    if (init?.method !== "PATCH") return Response.json({});
    patches.push(String(input));

    return patches.length === 1 ? Response.json({ retry_after: 0 }, { status: 429 }) : Response.json({});
  };

  const askId = await createApplicationComponentId("ask", APPLICATION_ROW_ID, FORM_SECRET);

  await runApplicationComponent(env,
    componentPayload(askId, REVIEWER_A, 5, [{ type: 1, components: [{ type: 4, custom_id: "message", value: "Which raid night works?" }] }]),
    context, transport,
  );
  await Promise.all(tasks);
  assert.deepEqual(patches, [`https://discord.com/api/v10/webhooks/${APPLICATION_ID}/interaction-token/messages/@original`, `https://discord.com/api/v10/webhooks/${APPLICATION_ID}/interaction-token/messages/@original`]);
  database.close();
});

test("any recruitment officer can view the assistant draft; D1 authorization still applies", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const env = envFor(d1);
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const reviewId = await createApplicationComponentId("review", APPLICATION_ROW_ID, FORM_SECRET);
  const viewId = await createApplicationComponentId("view", APPLICATION_ROW_ID, FORM_SECRET);

  const reviewModal = await runApplicationComponent(env,
    componentPayload(reviewId, REVIEWER_A, 3),
    componentContext, transport,
  );

  const reviewModalBody = await bodyOf(reviewModal);
  const reviewModalData = dataOf(reviewModalBody);
  assert.ok(reviewModalData.components);
  assert.equal(reviewModalData.components.length, 2);

  const reviewSaved = await runApplicationComponent(env,
    reviewSubmitPayload(reviewId, REVIEWER_A),
    componentContext, transport,
  );

  const reviewSavedData = dataOf(await bodyOf(reviewSaved));
  assert.equal(reviewSavedData.flags, 64);
  assert.equal(summaryEmbed(reviewSavedData).title, "Draft by assistant");

  const reviewerAView = await runApplicationComponent(env,
    componentPayload(viewId, REVIEWER_A, 3),
    componentContext, transport,
  );

  const reviewerAViewData = dataOf(await bodyOf(reviewerAView));
  assert.equal(reviewerAViewData.flags, 64);
  assert.equal(summaryEmbed(reviewerAViewData).title, "Draft by assistant");

  const reviewerBBeforeReview = await runApplicationComponent(env,
    componentPayload(viewId, REVIEWER_B, 3),
    componentContext, transport,
  );

  const reviewerBBeforeReviewData = dataOf(await bodyOf(reviewerBBeforeReview));
  assert.equal(reviewerBBeforeReviewData.flags, 64);
  assert.equal(summaryEmbed(reviewerBBeforeReviewData).title, "Draft by assistant", "the draft no longer waits for the officer's own review");

  const forgedRoleBlocked = await runApplicationComponent(env,
    componentPayload(viewId, FORGED_REVIEWER, 3),
    componentContext, transport,
  );

  assert.equal(
    dataOf(await bodyOf(forgedRoleBlocked)).content,
    "Only the GM or an officer with the recruitment duty can review applications. Ask the GM for the duty.",
  );

  const tamperedViewId = `${viewId.slice(0, -1)}${viewId.endsWith("A") ? "B" : "A"}`;

  const tampered = await runApplicationComponent(env,
    componentPayload(tamperedViewId, REVIEWER_A, 3),
    componentContext, transport,
  );

  assert.equal(dataOf(await bodyOf(tampered)).content, "That button or form isn't valid anymore.");

  const reviewerBReview = await runApplicationComponent(env,
    reviewSubmitPayload(reviewId, REVIEWER_B),
    componentContext, transport,
  );

  assert.equal(summaryEmbed(dataOf(await bodyOf(reviewerBReview))).title, "Draft by assistant");

  const reviewerBView = await runApplicationComponent(env,
    componentPayload(viewId, REVIEWER_B, 3),
    componentContext, transport,
  );

  assert.equal(summaryEmbed(dataOf(await bodyOf(reviewerBView))).title, "Draft by assistant");

  database.prepare("UPDATE members SET rank = 'member', left_at = ? WHERE id = ?").run("2026-09-15T00:00:00Z", REVIEWER_A);

  const revokedReviewer = await runApplicationComponent(env,
    componentPayload(viewId, REVIEWER_A, 3),
    componentContext, transport,
  );

  assert.equal(dataOf(await bodyOf(revokedReviewer)).content, "Only the GM or an officer with the recruitment duty can review applications. Ask the GM for the duty.");
  database.close();
});

test("an old empty stored draft reads as no draft, and an old effort reading is dropped", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const env = envFor(d1);
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const viewId = await createApplicationComponentId("view", APPLICATION_ROW_ID, FORM_SECRET);

  const view = async () => {
    const response = await runPrepared(env, prepareApplicationComponent(componentPayload(viewId, REVIEWER_A, 3), env, componentContext, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

    assert.ok(response);

    return dataOf(await bodyOf(response));
  };

  database.prepare("UPDATE applications SET summary = ?").run(JSON.stringify({ summary: "", strengths: [], concerns: [], questions: [] }));
  assert.match((await view()).content ?? "", /No assistant summary this time/u);

  database.prepare("UPDATE applications SET summary = ?").run(JSON.stringify({ summary: "An old draft.", effort: { score: 2, expected: 2.1, confidence: 0.7 }, strengths: [], concerns: [], questions: [] }));
  assert.equal(summaryEmbed(await view()).description, "An old draft.");
  database.close();
});

test("a queued application rescore finishes without work after the upgrade", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedApplication(database);
  const job = await createJobRow(d1, "old-rescore", "application_rescore", { application_id: APPLICATION_ROW_ID });
  await run(d1, processApplicationJob(job, envFor(d1), withDiscordGlobalLimit(async () => assert.fail("Unexpected request"), createDiscordGlobalLimit())));
  const saved = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "application-jobs" }, { id: job.id })));
  assert.equal(saved?.state, "done");
  assert.equal(saved.attempts, 1);
});

test("concurrent deliveries claim one application job lease", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);

  const created = await createJobRow(d1, "job-concurrent", "summarize_application", { application_id: APPLICATION_ROW_ID }, "application:1:summary", "2026-09-15T00:00:00Z");

  const env = envFor(d1);
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });

  await Promise.all([
    run(env, processApplicationJob(created, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))),
    run(env, processApplicationJob(created, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))),
  ]);

  const completed = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "application-jobs" }, { id: created.id })));
  assert.ok(completed);
  assert.equal(completed.state, "done");
  assert.equal(completed.attempts, 1);
  database.close();
});

test("maintenance retries a created root outbox job after Queue send failure", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);

  const created = await createJobRow(d1, "job-outbox", "summarize_application", { application_id: APPLICATION_ROW_ID }, "application:1:summary", "2026-09-15T00:00:00Z");

  let available = false;
  let sends = 0;

  const env: WithDb<ApplicationJobEnv> = {
    ...envFor(d1),
    JOBS: {
      async send(): Promise<void> {
        sends += 1;

        if (!available) {
          throw new Error("Queue unavailable");
        }
      },
    },
  };

  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const now = "2026-09-15T00:00:00Z";

  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now));
  const afterFailure = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "application-jobs" }, { id: created.id })));
  assert.ok(afterFailure);
  assert.equal(afterFailure.state, "created");

  available = true;
  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now));
  const afterRecovery = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "application-jobs" }, { id: created.id })));
  assert.ok(afterRecovery);
  assert.equal(afterRecovery.state, "enqueued");
  assert.equal(sends, 2);
  database.close();
});

test("reply checks reach the next applicant when twenty older questions stay open", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare(`
    INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, thread_id)
    VALUES (2, '500000000000000002', 'Second', '{}', 'Q?', 'fallback', 'm2', 'open', '2026-09-01T00:00:00Z', '600000000000000022')
  `).run();

  for (let id = 1; id <= 21; id += 1) {
    database.prepare(`
      INSERT INTO application_questions (id, application_id, job_key, asked_by, question, message_id, asked_at)
      VALUES (?, ?, ?, ?, 'Ready?', ?, '2026-09-02T00:00:00Z')
    `).run(id, id === 21 ? 2 : 1, `ask-${id}`, REVIEWER_A, THREAD_MESSAGE_ID);
  }

  const transport: typeof fetch = async input => Response.json(String(input).includes("/600000000000000022/messages?")
    ? [{ id: DM_MESSAGE_ID, author: { id: "500000000000000002" }, content: "Yes" }] : []);

  await run(d1, maintainApplicantAnswers(envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-03T00:00:00Z"));
  assert.equal(database.prepare("SELECT answer FROM application_questions WHERE id = 21").get()?.["answer"], "Yes");
  database.close();
});

test("a failed join grant at the attempt limit stops membership checks", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET status = 'accepted'").run();
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('grant', 'application:1:join-grant', 'application_join_grant', '{"application_id":1}', 'failed', ?, '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')
  `).run(MAX_JOB_ATTEMPTS);
  const calls: CapturedCall[] = [];
  await run(d1, runApplicationMaintenance(envFor(d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit()), "2026-09-03T00:00:00Z"));
  assert.equal(calls.filter(call => call.path.endsWith(`/members/${APPLICANT_ID}`)).length, 0);
  database.close();
});

test("completed nudges leave room for new questions and later officer reminders", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET review_thread_id = ?").run(REVIEW_THREAD_ID);

  for (let id = 1; id <= 21; id += 1) {
    if (id > 1) {
      database.prepare(`
        INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, thread_id)
        VALUES (?, ?, 'Applicant', '{}', 'Q?', 'fallback', 'm2', 'open', '2026-09-01T00:00:00Z', ?)
      `).run(id, String(500000000000000000n + BigInt(id)), String(600000000000000000n + BigInt(id)));
    }

    database.prepare(`
      INSERT INTO application_questions (id, application_id, job_key, asked_by, question, message_id, asked_at)
      VALUES (?, ?, ?, ?, 'Ready?', ?, '2026-09-02T00:00:00Z')
    `).run(id, id, `ask-${id}`, REVIEWER_A, THREAD_MESSAGE_ID);

    if (id <= 20) {
      database.prepare(`
        INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
        VALUES (?, ?, 'application_nudge', ?, ?, 1, '2026-09-05T00:00:00Z', '2026-09-05T00:00:00Z')
      `).run(`nudge-${id}`, `application:${id}:nudge:${id}`, JSON.stringify({ application_id: id }), id === 1 ? "failed" : "done");
    }
  }

  const env = envFor(d1);

  const transport: typeof fetch = async (_input, init) => init?.method === "GET"
    ? Response.json([]) : Response.json({ id: THREAD_MESSAGE_ID });

  const state = (key: string) => database.prepare("SELECT state FROM jobs WHERE job_key = ?").get(key)?.["state"];

  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-06T00:00:00Z"));
  const checked = () => database.prepare("SELECT COUNT(*) AS n FROM application_questions WHERE last_checked_at IS NOT NULL").get()?.["n"];

  assert.equal(checked(), 20);
  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-06T00:05:00Z"));
  assert.equal(checked(), 21);
  assert.equal(state("application:21:nudge:21"), "done");
  assert.equal(state("application:1:stale:1"), undefined);
  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-10T00:00:00Z"));
  assert.equal(state("application:1:stale:1"), "done");
  assert.equal(state("application:1:nudge:1"), "failed");
  database.close();
});

for (const thread of [REVIEW_THREAD_ID, THREAD_ID]) {
  test(`filing keeps the card until thread ${thread} recovers`, async () => {
    const { database, d1 } = openMigratedDatabase();
    seedApplication(database, THREAD_ID);
    database.prepare("UPDATE applications SET card_id = ?, review_thread_id = ?, archived_at = '2026-09-18T00:00:00Z'").run(CARD_ID, REVIEW_THREAD_ID);
    const job = await createJobRow(d1, "file", "application_file", { application_id: 1 });
    const env = { ...envFor(d1), DISCORD_APPLICATION_ARCHIVE_CHANNEL_ID: "400000000000000007" };
    let offline = true;
    let posts = 0;
    let deletes = 0;

    const transport: typeof fetch = async (input, init) => {
      if (init?.method === "GET") return Response.json([]);

      if (init?.method === "POST") posts += 1;

      if (init?.method === "DELETE") deletes += 1;

      if (offline && init?.method === "PATCH" && String(input).endsWith(`/channels/${thread}`)) {
        return Response.json({}, { status: 503 });
      }

      return Response.json({ id: THREAD_MESSAGE_ID });
    };

    const card = () => database.prepare("SELECT card_id FROM applications").get()?.["card_id"];

    await assert.rejects(run(env, processApplicationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));
    assert.equal(card(), CARD_ID);
    assert.equal(deletes, 0);
    offline = false;
    database.prepare("UPDATE jobs SET updated_at = '2026-09-18T00:00:00Z' WHERE id = ?").run(job.id);
    await run(env, processApplicationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.equal(card(), null);
    assert.equal(posts, 1);
    assert.equal(deletes, 1);
    database.close();
  });
}

test("ask root and message child use separate durable jobs", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);

  const message = "Q".repeat(2000);
  const posts: string[] = [];

  const created = await createJobRow(d1, "job-ask-root", "application_ask", { application_id: APPLICATION_ROW_ID, message }, "application:1:ask:digest", "2026-09-15T00:00:00Z");

  const env = envFor(d1);

  const transport: typeof fetch = async (input, init) => {
    if ((init?.method ?? "GET") === "GET") {
      return Response.json([]);
    }

    const channelId = /\/channels\/([^/]+)\/messages$/u.exec(String(input))?.[1] ?? THREAD_ID;

    if (channelId === THREAD_ID) posts.push(String(init?.body));

    return Response.json({ id: "700000000000000001", channel_id: channelId });
  };

  await run(env, processApplicationJob(created, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.ok(posts.some(post => post.includes(message) && post.includes("Just reply in this thread.")));
  const root = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "application-jobs" }, { id: created.id })));
  assert.ok(root);
  assert.equal(root.state, "done");
  const rootPayload = decodeJobPayload(JSON.parse(root.payload));
  assert.equal(rootPayload.jobKey, undefined);

  const child = decodeChildJob(database.prepare(`
    SELECT kind, state, payload
    FROM jobs
    WHERE job_key = ?
  `).get(`${created.job_key}:post`));

  assert.ok(child);
  assert.equal(child.kind, "application_ask_post");
  assert.deepEqual(decodeJobPayload(JSON.parse(child.payload)), { application_id: APPLICATION_ROW_ID });
  assert.equal(database.prepare("SELECT state FROM jobs WHERE job_key = 'application:1:card-refresh:ask:job-ask-root'").get()?.["state"], "enqueued");
  database.prepare("UPDATE applications SET review_thread_id = ?").run(REVIEW_THREAD_ID);
  const notify = "application:1:ask:digest:notify";
  let refused = 0;
  let notices = 0;

  const restricted: typeof fetch = async (input, init) => {
    const request = new Request(input, init);

    if (request.url.includes(`/channels/${THREAD_ID}/messages?after=`)) {
      refused++;

      return Response.json({ code: 50013 }, { status: 403 });
    }

    if (request.method === "POST" && request.url.endsWith(`/channels/${REVIEW_THREAD_ID}/messages`)) notices++;

    return transport(input, init);
  };

  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(restricted, createDiscordGlobalLimit()), new Date().toISOString()));
  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(restricted, createDiscordGlobalLimit()), new Date().toISOString()));
  assert.equal(refused, 2);
  assert.equal(notices, 1);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE job_key = ?").get(notify)?.["state"], "done");
  database.close();
});

test("application questions are silent for officers and replies mention only GM and Recruiting Officer roles", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET review_thread_id = ? WHERE id = ?").run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  const RECRUITMENT_ROLE = "800000000000000001";
  const BOT_ROLE = "800000000000000002";
  const GM_ROLE = "800000000000000003";
  const OTHER_ROLE = "800000000000000004";
  const env = { ...envFor(d1), DISCORD_GM_ROLE_ID: GM_ROLE, DISCORD_DUTY_ROLE_IDS: JSON.stringify({ recruitment: RECRUITMENT_ROLE, raid_lead: OTHER_ROLE }) };
  const posts: { readonly channel: string; readonly body: string }[] = [];
  let threadReplies: readonly unknown[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.endsWith(`/channels/${APPLICATIONS_CHANNEL_ID}`)) {
      return Response.json({ permission_overwrites: [
        { id: GUILD_ID, type: 0, allow: "0" },
        { id: RECRUITMENT_ROLE, type: 0, allow: String(1n << 10n) },
        { id: BOT_ROLE, type: 0, allow: String(1n << 10n) },
        { id: OTHER_ROLE, type: 0, allow: String(1n << 10n) },
        { id: REVIEWER_B, type: 1, allow: String(1n << 10n) },
      ] });
    }

    if (url.endsWith(`/guilds/${GUILD_ID}/roles`)) return Response.json([{ id: RECRUITMENT_ROLE }, { id: BOT_ROLE, managed: true }]);

    if (url.includes(`/channels/${THREAD_ID}/messages?after=`)) return Response.json(threadReplies);

    if (init?.method === "GET") return Response.json([]);
    const channel = /\/channels\/(\d+)\/messages/u.exec(url)?.[1] ?? "";

    posts.push({ channel, body: String(init?.body) });

    return Response.json({ id: `70000000000000001${posts.length}`, channel_id: channel });
  };

  const asked = await createJobRow(d1, "job-ask-ping", "application_ask", { application_id: APPLICATION_ROW_ID, message: "Which boss did you lead?", asked_by: REVIEWER_A }, "application:1:ask:ping", "2026-09-15T00:00:00Z");

  await run(env, processApplicationJob(asked, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  const question = posts.find(post => post.channel === THREAD_ID);
  const notice = posts.find(post => post.channel === REVIEW_THREAD_ID);

  assert.ok(question && notice);
  assert.match(question.body, new RegExp(`"content":"<@${APPLICANT_ID}> Question from recruitment:\\\\nWhich boss did you lead\\?\\\\n\\\\nJust reply in this thread\\.`, "u"));
  const questionPayload = decodeQuestionPayload(JSON.parse(question.body));

  assert.deepEqual(questionPayload.allowed_mentions, { parse: [], users: [APPLICANT_ID] }, "only the applicant is pinged for a question");
  assert.doesNotMatch(question.body, /"components"/u, "the applicant just replies; there is no button");
  const noticePayload = decodeNoticePayload(JSON.parse(notice.body));

  assert.ok(noticePayload.content.startsWith("Recruitment asked **Applicant** a follow-up:"));
  assert.deepEqual(noticePayload.allowed_mentions, { parse: [] }, "the question notice has no pings");
  assert.doesNotMatch(noticePayload.content, /<@/u, "the question notice has no mentions");
  assert.equal(database.prepare("SELECT message_id FROM application_questions").get()?.["message_id"], "700000000000000011");

  posts.length = 0;
  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:05:00Z"));
  assert.equal(posts.length, 0, "no reply yet, so no ping");

  threadReplies = [
    { id: "700000000000000031", author: { id: APPLICANT_ID }, content: "as the interrupt lead." },
    { id: "700000000000000030", author: { id: APPLICANT_ID }, content: "Kael'thas," },
    { id: "700000000000000032", author: { id: REVIEWER_B }, content: "Thanks!" },
  ];
  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:10:00Z"));
  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:15:00Z"));

  assert.equal(database.prepare("SELECT answer FROM application_questions").get()?.["answer"], "Kael'thas,\nas the interrupt lead.", "only the applicant's replies, in order");
  assert.equal(posts.length, 1, "the team is pinged once per question");
  assert.equal(posts[0]?.channel, REVIEW_THREAD_ID);
  assert.match(posts[0]?.body ?? "", new RegExp(`"content":"<@&${GM_ROLE}> <@&${RECRUITMENT_ROLE}> \\*\\*Applicant\\*\\* answered\\.`, "u"));
  assert.match(posts[0]?.body ?? "", /Kael'thas,/u);
  const answerPayload = decodeAnswerPayload(JSON.parse(posts[0]?.body ?? "{}"));

  assert.deepEqual(answerPayload.allowed_mentions, { parse: [], roles: [GM_ROLE, RECRUITMENT_ROLE] }, "only the two roles are notified for an answer");
  assert.doesNotMatch(answerPayload.content, /<@!?\d+>/u, "the question author has no separate mention");

  for (const post of [notice, ...posts]) {
    assert.doesNotMatch(post.body, new RegExp(`<@&(?:${OTHER_ROLE}|${BOT_ROLE}|${GUILD_ID})>|<@${REVIEWER_B}>`, "u"));
  }

  database.close();
});

test("a saved answer still alerts reviewers once after Discord recovers", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET review_thread_id = ? WHERE id = ?").run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  database.prepare(`INSERT INTO application_questions (application_id, job_key, asked_by, question, message_id, asked_at)
    VALUES (?, 'ask-recovery', ?, 'When can you join?', '700000000000000010', '2026-09-15T00:00:00Z')`).run(APPLICATION_ROW_ID, REVIEWER_A);
  const env = envFor(d1);
  let offline = true;
  const notices: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    if (String(input).includes(`/channels/${THREAD_ID}/messages?after=`)) {
      return Response.json([{ id: "700000000000000011", author: { id: APPLICANT_ID }, content: "Tuesday evening." }]);
    }

    if (init?.method !== "POST") return Response.json([]);

    if (offline) return new Response("unavailable", { status: 403 });
    notices.push(String(init.body));

    return Response.json({ id: "700000000000000012", channel_id: REVIEW_THREAD_ID });
  };

  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:05:00Z"));
  assert.equal(database.prepare("SELECT answer FROM application_questions").get()?.["answer"], "Tuesday evening.");
  assert.equal(notices.length, 0);
  offline = false;
  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:25:00Z"));
  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:45:00Z"));
  assert.equal(notices.length, 1);
  assert.match(notices[0] ?? "", /Tuesday evening/u);
  database.close();
});

test("one reply answers every open question with a single ping, not one per question", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET review_thread_id = ? WHERE id = ?").run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  const env = envFor(d1);
  const posts: { readonly channel: string; readonly body: string }[] = [];
  let threadReplies: readonly unknown[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.includes(`/channels/${THREAD_ID}/messages?after=`)) return Response.json(threadReplies);

    if ((init?.method ?? "GET") === "GET") return Response.json([]);
    const channel = /\/channels\/(\d+)\/messages/u.exec(url)?.[1] ?? "";

    posts.push({ channel, body: String(init?.body) });

    return Response.json({ id: `70000000000000002${posts.length}`, channel_id: channel });
  };

  for (const [key, message, now] of [
    ["first", "Would you be available for an interview tonight?", "2026-09-15T00:00:00Z"],
    ["reminder", "Just checking in about tonight.", "2026-09-16T00:00:00Z"],
  ] as const) {
    const asked = await createJobRow(d1, `job-ask-${key}`, "application_ask", { application_id: APPLICATION_ROW_ID, message, asked_by: REVIEWER_A }, `application:1:ask:${key}`, now);

    await run(env, processApplicationJob(asked, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  }

  posts.length = 0;
  threadReplies = [{ id: "700000000000000099", author: { id: APPLICANT_ID }, content: "Yes, 8:30 works." }];
  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-16T00:05:00Z"));
  await run(env, maintainApplicantAnswers(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-16T00:10:00Z"));

  assert.equal(posts.length, 1, "one reply, one ping");
  assert.match(posts[0]?.body ?? "", /\*\*Applicant\*\* answered\.\\n\*\*Questions:\*\*/u);
  assert.match(posts[0]?.body ?? "", /available for an interview tonight/u);
  assert.match(posts[0]?.body ?? "", /Just checking in about tonight/u);
  assert.equal(database.prepare("SELECT count(*) AS open FROM application_questions WHERE answered_at IS NULL").get()?.["open"], 0, "both questions are answered");
  database.close();
});

test("both application threads are named after the applicant, preferring the character name", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  database.prepare("UPDATE applications SET answers = json_set(answers, '$.character', 'Nix Daemon') WHERE id = ?").run(APPLICATION_ROW_ID);
  const calls: CapturedCall[] = [];
  const created = await createApplyJob(d1, "job-apply-names");

  await run(d1, processApplicationJob(created, envFor(d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit())));

  const threads = calls.filter(call => call.method === "POST" && call.path.endsWith("/threads"));

  assert.deepEqual(threads.map(call => [call.path, call.body]), [
    [`/channels/${APPLY_CHANNEL_ID}/threads`, { name: "Nix Daemon", type: 12, auto_archive_duration: 10080, invitable: false }],
    [`/channels/${APPLICATIONS_CHANNEL_ID}/messages/${CARD_ID}/threads`, { name: "Nix Daemon", auto_archive_duration: 10080 }],
  ]);
  assert.ok(calls.every(call => !JSON.stringify(call.body ?? null).includes("Application 1")), "no generic label anywhere");
  database.close();
});

for (const recorded of [false, true]) {
  test(`a retry recovers both application threads from ${recorded ? "saved references" : "Discord"} without another post`, async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedApplication(database);
    const calls: CapturedCall[] = [];
    const created = await createApplyJob(d1, "apply-recovery");

    for (const [key, kind, parent, id] of [
      ["thread", "application_thread", APPLY_CHANNEL_ID, THREAD_ID],
      ["review-thread", "application_review_thread", APPLICATIONS_CHANNEL_ID, REVIEW_THREAD_ID],
    ] as const) {
      await run(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "application-jobs" }, {
        id: key, job_key: `application:${APPLICATION_ROW_ID}:${key}`, kind,
        payload: JSON.stringify({ application_id: APPLICATION_ROW_ID }), now: "2019-01-01T00:00:00Z",
      })));
      database.prepare("UPDATE jobs SET state = 'posting', attempts = 1, result_ref = ? WHERE id = ?").run(recorded ? `${parent}:${id}` : null, key);
    }

    await run(d1, processApplicationJob(created, envFor(d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit())));
    assert.equal(calls.some(call => call.method === "POST" && call.path.endsWith("/threads")), false);
    assert.equal(calls.some(call => call.path.endsWith("/threads/active")), !recorded);
    assert.equal(calls.some(call => call.path === `/channels/${CARD_ID}`), !recorded);
    const results = database.prepare("SELECT result_ref FROM jobs WHERE id IN ('thread', 'review-thread') AND state = 'done' ORDER BY id").all();

    assert.deepEqual(results.map(row => row.result_ref), [`${APPLICATIONS_CHANNEL_ID}:${REVIEW_THREAD_ID}`, `${APPLY_CHANNEL_ID}:${THREAD_ID}`]);
  });
}

test("maintenance renames an open application's old threads after the applicant, once", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET review_thread_id = ?, answers = json_set(answers, '$.character', 'Nix Daemon') WHERE id = ?").run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  const calls: CapturedCall[] = [];
  const transport = discordTransport(calls);

  await run(d1, runApplicationMaintenance(envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:00:00Z"));
  await run(d1, runApplicationMaintenance(envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:05:00Z"));

  const renames = calls.flatMap(call => (call.method === "PATCH" && /^\/channels\/\d+$/u.test(call.path) ? [[call.path, call.body]] : []));

  assert.deepEqual(renames, [
    [`/channels/${THREAD_ID}`, { name: "Nix Daemon" }],
    [`/channels/${REVIEW_THREAD_ID}`, { name: "Nix Daemon" }],
  ], "each thread is renamed once, not on every tick");
  database.close();
});

test("apply-created delivers officer card, private mention, and link-only DM", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const calls: CapturedCall[] = [];
  const created = await createApplyJob(d1, "job-apply-delivery");

  await run(d1, processApplicationJob(created, envFor(d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit())));

  const saved = await run(d1, getApplication({ member_id: "application-jobs" }, { id: APPLICATION_ROW_ID }));

  assert.ok(saved);
  assert.equal(saved.thread_id, THREAD_ID);
  assert.equal(saved.review_thread_id, REVIEW_THREAD_ID);
  assert.equal(saved.card_id, CARD_ID);
  assert.equal(saved.applicant_mention_status, "sent");
  assert.equal(saved.applicant_dm_status, "sent");

  const mentionIndex = calls.findIndex((call) => call.method === "POST" && call.path === `/channels/${THREAD_ID}/messages`);
  assert.notEqual(mentionIndex, -1);
  const mentionCall = calls[mentionIndex];
  assert.ok(mentionCall);

  const mentionBody = decodeMentionBody(mentionCall.body);

  assert.match(mentionBody.content, new RegExp(`<@${APPLICANT_ID}>`, "u"));
  assert.doesNotMatch(mentionBody.content, new RegExp(`<@${REVIEWER_A}>`, "u"));
  assert.deepEqual(mentionBody.allowed_mentions.users, [APPLICANT_ID]);

  const memberIndexes = calls.flatMap((call, index) => (
    call.method === "PUT" && call.path.startsWith(`/channels/${THREAD_ID}/thread-members/`) ? [index] : []
  ));

  assert.equal(memberIndexes.length, 3, "the applicant and the staff are members; only the applicant is mentioned");
  assert.equal(memberIndexes.every((index) => index < mentionIndex), true);

  const cardIndex = calls.findIndex((call) => call.method === "POST" && call.path === `/channels/${APPLICATIONS_CHANNEL_ID}/messages`);
  const cardCall = calls[cardIndex];
  assert.ok(cardCall);

  const cardBody = decodeCardBody(cardCall.body);

  assert.match(cardBody.embeds[0]?.description ?? "", /Consent: not recorded/u);
  assert.match(cardBody.embeds[0]?.description ?? "", /Loot policy: agreement not recorded/u);
  assert.match(cardBody.embeds[0]?.description ?? "", /Guild addon: not recorded/u);
  const attachedThreadIndex = calls.findIndex((call) => call.method === "POST" && call.path === `/channels/${APPLICATIONS_CHANNEL_ID}/messages/${CARD_ID}/threads`);
  assert.ok(cardIndex >= 0 && attachedThreadIndex > cardIndex);

  const dmCall = calls.find((call) => call.method === "POST" && call.path === `/channels/${DM_CHANNEL_ID}/messages`);
  assert.ok(dmCall);

  const dmBody = decodeDmBody(dmCall.body);

  assert.match(dmBody.content, new RegExp(`^Your application thread: https://discord\\.com/channels/${GUILD_ID}/${THREAD_ID} \\u2060[\\u200B\\u200C]{64}$`, "u"));
  assert.equal(dmBody.content.includes("A detailed raid history"), false);
  database.close();
});

test("apply-created officer card shows recorded consent, loot-policy and addon agreement timestamps", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, null, "2026-09-15T12:34:56.000Z", "2026-09-15T12:34:56.000Z", "0.4", "2026-09-15T12:35:00.000Z");
  const calls: CapturedCall[] = [];
  const created = await createApplyJob(d1, "job-apply-consent");

  await run(d1, processApplicationJob(created, envFor(d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit())));

  const cardCall = calls.find((call) => call.method === "POST" && call.path === `/channels/${APPLICATIONS_CHANNEL_ID}/messages`);
  assert.ok(cardCall);

  const cardBody = decodeCardBody(cardCall.body);

  assert.match(cardBody.embeds[0]?.description ?? "", /Consent: yes, 2026-09-15T12:34:56\.000Z/u);
  assert.match(cardBody.embeds[0]?.description ?? "", /Loot policy: agreed to v0\.4, 2026-09-15T12:34:56\.000Z/u);
  assert.match(cardBody.embeds[0]?.description ?? "", /Guild addon: agreed, 2026-09-15T12:35:00\.000Z/u);
  database.close();
});

test("Discord privacy refusal records refusal and preserves officer review", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const calls: CapturedCall[] = [];
  const created = await createApplyJob(d1, "job-apply-privacy");

  await run(d1, processApplicationJob(created, envFor(d1), withDiscordGlobalLimit(discordTransport(calls, { privacyRefused: true }), createDiscordGlobalLimit())));

  const saved = await run(d1, getApplication({ member_id: "application-jobs" }, { id: APPLICATION_ROW_ID }));

  const root = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "application-jobs" }, { id: created.id })));

  assert.ok(saved);
  assert.ok(root);
  assert.equal(root.state, "done");
  assert.equal(saved.applicant_mention_status, "sent");
  assert.equal(saved.applicant_dm_status, "refused");
  assert.equal(saved.card_id, CARD_ID);
  assert.equal(saved.review_thread_id, REVIEW_THREAD_ID);
  assert.equal(
    calls.some((call) => call.method === "POST" && call.path === `/channels/${DM_CHANNEL_ID}/messages`),
    false,
  );
  database.close();
});

test("replaying a successful apply-created job does not duplicate notifications", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const calls: CapturedCall[] = [];
  const created = await createApplyJob(d1, "job-apply-replay");
  const env = envFor(d1);
  const transport = discordTransport(calls);

  await run(env, processApplicationJob(created, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  const beforeReplay = calls.length;

  await run(env, processApplicationJob(created, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.equal(calls.length, beforeReplay);
  assert.equal(calls.filter((call) => call.method === "POST" && call.path === `/channels/${THREAD_ID}/messages`).length, 2);
  assert.equal(calls.filter((call) => call.method === "POST" && call.path === `/channels/${DM_CHANNEL_ID}/messages`).length, 1);
  database.close();
});

const retryEmbedSchema = Schema.Struct({
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  fields: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }))),
  footer: Schema.optional(Schema.Struct({ text: Schema.String })),
});

const decodeRetryResponse = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.Finite,
  data: Schema.Struct({
    custom_id: Schema.optional(Schema.String),
    content: Schema.optional(Schema.String),
    flags: Schema.optional(Schema.Finite),
    embeds: Schema.optional(Schema.Array(retryEmbedSchema)),
    components: Schema.optional(Schema.Array(Schema.Struct({
      type: Schema.Finite,
      components: Schema.Array(Schema.Struct({
        type: Schema.Finite,
        custom_id: Schema.optional(Schema.String),
        label: Schema.optional(Schema.String),
        style: Schema.optional(Schema.Finite),
        value: Schema.optional(Schema.String),
        disabled: Schema.optional(Schema.Boolean),
      })),
    }))),
  }),
}));

interface KeptMessage {
  readonly flags?: number;
  readonly author?: { readonly id: string };
  readonly embeds?: readonly {
    readonly title?: string;
    readonly description?: string;
    readonly fields?: readonly { readonly name: string; readonly value: string }[];
  }[];
}

function retryPayload(customId: string, actor: string, message: KeptMessage | undefined, type: 3 | 5 = 3): ApplicationComponent {
  const interaction = {
    id: "700000000000000023",
    type,
    application_id: APPLICATION_ID,
    guild_id: GUILD_ID,
    channel_id: APPLICATIONS_CHANNEL_ID,
    token: "interaction-token",
    member: { user: { id: actor } },
    data: { custom_id: customId },
  };

  if (message === undefined) return decodeApplicationComponent(interaction);

  return decodeApplicationComponent({ ...interaction, message });
}

function keptMessage(scores: string, reason: string, overrides: Partial<KeptMessage> = {}): KeptMessage {
  return {
    flags: 64,
    author: { id: APPLICATION_ID },
    embeds: [{ title: "Review not saved", description: reason, fields: [{ name: "Scores", value: scores }] }],
    ...overrides,
  };
}

test("a rejected score keeps the officer's entry and offers a retry", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const env = envFor(d1);
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const reviewId = await createApplicationComponentId("review", APPLICATION_ROW_ID, FORM_SECRET);

  const rejected = await runPrepared(env, prepareApplicationComponent(
    componentPayload(reviewId, REVIEWER_A, 5, [
      { type: 1, components: [{ type: 4, custom_id: "scores", value: "9 9 9" }] },
      { type: 1, components: [{ type: 4, custom_id: "reason", value: "A long rationale that must survive the typo." }] },
    ]),
    env,
    componentContext,
    withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
  ));

  assert.ok(rejected);

  const body = decodeRetryResponse(await rejected.json());

  assert.equal(body.type, 4, "an error is a message, never a modal: type 9 is refused for MODAL_SUBMIT");
  assert.equal(body.data.flags, 64, "the kept entry stays ephemeral");

  const embed = body.data.embeds?.[0];

  assert.equal(embed?.fields?.find(field => field.name === "Scores")?.value, "9 9 9");
  assert.equal(embed?.description, "A long rationale that must survive the typo.");

  const button = body.data.components?.[0]?.components[0];

  assert.match(button?.custom_id ?? "", /^tiger-team:application:retry:1:/u);
  database.close();
});

test("the retry button reopens the modal with the kept entry", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const env = envFor(d1);
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const retryId = await createApplicationComponentId("retry", APPLICATION_ROW_ID, FORM_SECRET);

  const reopened = await runApplicationComponent(env,
    retryPayload(retryId, REVIEWER_A, keptMessage("9 9 9", "A long rationale that must survive the typo.")),
    componentContext, transport,
  );

  const body = decodeRetryResponse(await reopened.json());

  assert.equal(body.type, 9, "a component may answer with a modal");
  assert.match(body.data.custom_id ?? "", /^tiger-team:application:review:1:/u, "the modal submits as a review, not a retry");

  const inputs = (body.data.components ?? []).map(row => row.components[0]);

  assert.equal(inputs.find(input => input?.custom_id === "scores")?.value, "9 9 9");
  assert.equal(inputs.find(input => input?.custom_id === "reason")?.value, "A long rationale that must survive the typo.");
  database.close();
});

test("retry refuses a message it did not author, a public one, or a missing one", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const env = envFor(d1);
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const retryId = await createApplicationComponentId("retry", APPLICATION_ROW_ID, FORM_SECRET);

  const cases: readonly (readonly [string, KeptMessage | undefined])[] = [
    ["another author", keptMessage("1 1 1", "text", { author: { id: "999000000000000001" } })],
    ["not ephemeral", keptMessage("1 1 1", "text", { flags: 0 })],
    ["wrong embed title", keptMessage("1 1 1", "text", { embeds: [{ title: "Something else", description: "text", fields: [{ name: "Scores", value: "1 1 1" }] }] })],
    ["no message at all", undefined],
  ];

  for (const [label, message] of cases) {
    const refused = await runPrepared(env, prepareApplicationComponent(retryPayload(retryId, REVIEWER_A, message), env, componentContext, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

    assert.ok(refused, label);

    const body = decodeRetryResponse(await refused.json());

    assert.equal(body.type, 4, label);
    assert.equal(body.data.content, "Start the review again from the application card.", label);
    assert.equal(body.data.components, undefined, `${label}: a refusal must not hand back a retry button`);
  }

  database.close();
});

test("retry is refused outside a component interaction", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const env = envFor(d1);
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const retryId = await createApplicationComponentId("retry", APPLICATION_ROW_ID, FORM_SECRET);

  const refused = await runApplicationComponent(env,
    retryPayload(retryId, REVIEWER_A, keptMessage("1 1 1", "text"), 5),
    componentContext, transport,
  );

  const body = decodeRetryResponse(await refused.json());

  assert.equal(body.data.content, "That button or form isn't valid anymore.", "retry must never reach decision handling");
  database.close();
});

test("a forged retry signature is refused", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const env = envFor(d1);
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const genuine = await createApplicationComponentId("retry", APPLICATION_ROW_ID, FORM_SECRET);
  const forged = `${genuine.slice(0, genuine.lastIndexOf(":"))}:forgedsignature`;

  const refused = await runApplicationComponent(env,
    retryPayload(forged, REVIEWER_A, keptMessage("1 1 1", "text")),
    componentContext, transport,
  );

  const body = decodeRetryResponse(await refused.json());

  assert.equal(body.data.content, "That button or form isn't valid anymore.");
  database.close();
});

test("an officer without recruitment authorization cannot retry", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const env = envFor(d1);
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const retryId = await createApplicationComponentId("retry", APPLICATION_ROW_ID, FORM_SECRET);

  const refused = await runApplicationComponent(env,
    retryPayload(retryId, FORGED_REVIEWER, keptMessage("1 1 1", "text")),
    componentContext, transport,
  );

  const body = decodeRetryResponse(await refused.json());

  assert.match(body.data.content ?? "", /^Only the GM or an officer with the recruitment duty/u);
  database.close();
});

const officerCardContract = Schema.Struct({
  embeds: Schema.Array(Schema.Struct({ title: Schema.optional(Schema.String), description: Schema.optional(Schema.String) })),
  components: Schema.optional(Schema.Undefined),
});

const decodeOfficerCard = Schema.decodeUnknownSync(officerCardContract);

const decodeClearedOfficerCard = Schema.decodeUnknownSync(Schema.Struct({
  ...officerCardContract.fields,
  components: Schema.Array(Schema.Never),
}));

const officerActionsContract = Schema.Struct({
  content: Schema.String.check(Schema.isStartingWith("**Officer actions")),
  components: Schema.Array(Schema.Struct({
    type: Schema.Finite,
    components: Schema.Array(Schema.Struct({
      type: Schema.Finite,
      label: Schema.optional(Schema.String),
      style: Schema.optional(Schema.Finite),
      disabled: Schema.optional(Schema.Boolean),
    })),
  })),
});

const decodeOfficerActions = Schema.decodeUnknownSync(officerActionsContract);

const decodeOfficerActionsOption = Schema.decodeUnknownOption(officerActionsContract);

async function officerCard(d1: D1Database, jobId: string): Promise<{ readonly card: typeof officerCardContract.Type; readonly actions: typeof officerActionsContract.Type }> {
  const calls: CapturedCall[] = [];
  const created = await createApplyJob(d1, jobId);

  await run(d1, processApplicationJob(created, envFor(d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit())));

  const card = calls.find(call => call.method === "POST" && call.path === `/channels/${APPLICATIONS_CHANNEL_ID}/messages`);

  assert.ok(card, "the officer card was posted");

  const actions = calls.find(call => call.method === "POST" && call.path === `/channels/${REVIEW_THREAD_ID}/messages` && Option.isSome(decodeOfficerActionsOption(call.body)));

  assert.ok(actions, "the officer thread actions were posted");

  return { card: decodeOfficerCard(card.body), actions: decodeOfficerActions(actions.body) };
}

test("the officer card profile shows the stated age, time zone and team moves, and marks an earlier yes answer", async () => {
  const cases = [
    { answers: { age: "34", timezone: "Central", schedule: "both", teams: "yes" }, profile: "Age: 34 · Time zone: Central · Schedule: Eligible · Team moves: OK" },
    { answers: { age: "34", schedule: "both", teams: "prefer" }, profile: "Schedule: Eligible · Team moves: OK, prefers to stay with friends" },
    { answers: { age: "34", schedule: "both", teams: "no" }, profile: "Schedule: Eligible · Team moves: Must raid with certain people" },
    { answers: { age: "yes", schedule: "both" }, profile: "Age: 18 or older (earlier form) · Time zone: Not supplied · Schedule: Eligible · Team moves: Not asked" },
  ];

  for (const [index, item] of cases.entries()) {
    const { database, d1 } = openMigratedDatabase();
    seedApplication(database);
    database.prepare("UPDATE applications SET answers = ? WHERE id = ?").run(JSON.stringify(item.answers), APPLICATION_ROW_ID);

    const { card: body } = await officerCard(d1, `job-card-profile-${index}`);

    assert.ok((body.embeds[0]?.description ?? "").includes(item.profile), item.profile);
    database.close();
  }
});

test("the card has no buttons and the officer thread keeps decisions closed until a review exists", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);

  const { card: body, actions } = await officerCard(d1, "job-card-shape");

  assert.equal(body.components, undefined);
  assert.match(actions.content, /^\*\*Officer actions · Applicant\*\*\nReview, ask, and decide here\./u);

  assert.equal(actions.components.length, 2, "review actions and decisions are different kinds of act");
  assert.deepEqual(actions.components[0]?.components.map(button => button.label), ["Record review", "View assistant draft", "Ask", "Join applicant thread"]);
  assert.deepEqual(actions.components[1]?.components.map(button => button.label), ["Accept", "Decline", "Archive"]);
  assert.deepEqual(actions.components.map(row => row.type), [1, 1]);
  assert.deepEqual(actions.components[0]?.components.map(button => [button.type, button.style, button.disabled]), [[2, 1, false], [2, 1, false], [2, 1, false], [2, 2, false]]);
  assert.deepEqual(actions.components[1]?.components.map(button => [button.type, button.style]), [[2, 3], [2, 4], [2, 2]]);

  for (const button of actions.components[1]?.components ?? []) {
    assert.equal(button.disabled, button.label !== "Archive", `${button.label} must not invite a decision the server will refuse`);
  }

  assert.match(body.embeds[0]?.title ?? "", /^Application #1 · original answers$/u, "the first embed names the application like the rest");

  const description = body.embeds[0]?.description ?? "";

  assert.match(description, /Reviews recorded: 0/u);
  assert.match(description, /Actions are in this card's thread\./u);
  assert.match(description, /You need your own review before Accept or Decline/u, "a shared row cannot show a per-officer gate, so the card says it");
  const cardText = body.embeds.map(embed => embed.description ?? "").join("\n");
  assert.ok(cardText.includes("**Q1 · Posting**") && cardText.includes("**Q17 · Feedback**"), "every answer is in the card post itself");
  database.close();
});

test("a recorded review opens the decision row without standing in for another officer", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  database.prepare(
    "INSERT INTO application_human_reviews (application_id, officer_id, scores, reason, reviewed_at) VALUES (?, ?, ?, ?, ?)",
  ).run(APPLICATION_ROW_ID, REVIEWER_A, JSON.stringify({ role: 3, judgment: 3, reliability: 3, conduct: 3, fit: 3 }), "Reviewer A recorded a rationale.", "2026-09-18T00:00:00.000Z");

  const { card: body, actions } = await officerCard(d1, "job-card-reviewed");

  assert.equal(body.components, undefined);

  for (const button of actions.components[1]?.components ?? []) {
    assert.notEqual(button.disabled, true, `${button.label} opens once any review exists`);
  }

  assert.match(body.embeds[0]?.description ?? "", /Reviews recorded: 1/u);

  const env = envFor(d1);
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const acceptId = await createApplicationComponentId("accept", APPLICATION_ROW_ID, FORM_SECRET);

  const blocked = await runPrepared(env, prepareApplicationComponent(componentPayload(acceptId, REVIEWER_B, 3), env, componentContext, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.ok(blocked);
  assert.equal(dataOf(await bodyOf(blocked)).content, "Record your review before you decide.");
  database.close();
});

test("a rationale at the full 2000 characters survives the round trip inside Discord's limits", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const env = envFor(d1);
  const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
  const reviewId = await createApplicationComponentId("review", APPLICATION_ROW_ID, FORM_SECRET);
  const longReason = "r".repeat(2_000);

  const rejected = await runPrepared(env, prepareApplicationComponent(
    componentPayload(reviewId, REVIEWER_A, 5, [
      { type: 1, components: [{ type: 4, custom_id: "scores", value: "9 9 9" }] },
      { type: 1, components: [{ type: 4, custom_id: "reason", value: longReason }] },
    ]),
    env,
    componentContext,
    withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
  ));

  assert.ok(rejected);

  const body = decodeRetryResponse(await rejected.json());
  const embed = body.data.embeds?.[0];

  assert.ok(embed);

  for (const field of embed.fields ?? []) {
    assert.ok(field.value.length <= 1_024, `field ${field.name} is ${field.value.length}, over Discord's 1024`);
    assert.ok(field.name.length <= 256, `field name ${field.name} is over 256`);
  }

  assert.ok((embed.description ?? "").length <= 4_096, "description is over Discord's 4096");
  assert.ok((embed.title ?? "").length <= 256, "title is over Discord's 256");
  assert.ok((embed.footer?.text ?? "").length <= 2_048, "footer is over Discord's 2048");

  const total = (embed.title ?? "").length
    + (embed.description ?? "").length
    + (embed.footer?.text ?? "").length
    + (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);

  assert.ok(total <= 6_000, `embed totals ${total}, over Discord's 6000`);

  assert.equal(embed.description, longReason, "all 2000 allowed characters are kept, not truncated");

  const reopened = await runPrepared(env, prepareApplicationComponent(
    retryPayload(
      await createApplicationComponentId("retry", APPLICATION_ROW_ID, FORM_SECRET),
      REVIEWER_A,
      keptMessage("9 9 9", longReason),
    ),
    env,
    componentContext,
    withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
  ));

  assert.ok(reopened);

  const modal = decodeRetryResponse(await reopened.json());
  const inputs = (modal.data.components ?? []).map(row => row.components[0]);

  assert.equal(modal.type, 9);
  assert.equal(inputs.find(input => input?.custom_id === "reason")?.value, longReason, "the prefill is exact, not shortened");
  assert.equal(inputs.find(input => input?.custom_id === "scores")?.value, "9 9 9");
  database.close();
});

function awaitableContext() {
  const tasks: Promise<unknown>[] = [];
  const context: WaitUntilContext = { waitUntil(task): void { tasks.push(task); } };

  return { context, settle: async (): Promise<void> => { await Promise.all(tasks); } };
}

function findRow<Row>(
  database: DatabaseSync,
  sql: string,
  values: readonly (string | number)[],
  decode: (value: Parameters<typeof decodeQueuedJob>[0]) => Row,
): Row | undefined {
  const row = database.prepare(sql).get(...values);

  return row === undefined ? undefined : decode(row);
}

function requireRow<Row>(
  database: DatabaseSync,
  sql: string,
  values: readonly (string | number)[],
  decode: (value: Parameters<typeof decodeQueuedJob>[0]) => Row,
): Row {
  const row = findRow(database, sql, values, decode);

  assert.ok(row, `the query selected no row: ${sql}`);

  return row;
}

test("recording a review opens the posted officer thread decisions and refreshes the card", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  const env = envFor(d1);
  const calls: CapturedCall[] = [];
  const transport = discordTransport(calls);

  const delivery = await createApplyJob(d1, "job-refresh-delivery");
  await run(env, processApplicationJob(delivery, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  const posted = calls.find(call => call.method === "POST" && call.path === `/channels/${APPLICATIONS_CHANNEL_ID}/messages`);

  assert.ok(posted, "the card was posted");

  const before = decodeOfficerCard(posted.body);

  assert.equal(before.components, undefined);
  const postedActions = calls.find(call => call.method === "POST" && call.path === `/channels/${REVIEW_THREAD_ID}/messages` && Option.isSome(decodeOfficerActionsOption(call.body)));

  assert.ok(postedActions);
  const beforeActions = decodeOfficerActions(postedActions.body);

  assert.equal(beforeActions.components[1]?.components.filter(button => button.label !== "Archive").every(button => button.disabled === true), true, "decisions start closed");
  assert.match(before.embeds[0]?.description ?? "", /Reviews recorded: 0/u);

  const { context, settle } = awaitableContext();
  const reviewId = await createApplicationComponentId("review", APPLICATION_ROW_ID, FORM_SECRET);

  const saved = await runPrepared(env, prepareApplicationComponent(
    componentPayload(reviewId, REVIEWER_A, 5, [
      { type: 1, components: [{ type: 4, custom_id: "scores", value: "3 2 3 2 3" }] },
      { type: 1, components: [{ type: 4, custom_id: "reason", value: "Reviewer A recorded a rationale." }] },
    ]),
    env,
    context,
    withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
  ));

  assert.ok(saved, "the review was accepted");
  await settle();

  const refresh = findRow(
    database,
    "SELECT id, kind, payload, attempts FROM jobs WHERE kind = 'application_refresh_card' ORDER BY created_at DESC LIMIT 1",
    [],
    decodeQueuedJob,
  );

  assert.ok(refresh, "recording a review must schedule a card refresh");

  const posts = calls.length;

  await run(env, processApplicationJob(refresh, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  const edited = calls.slice(posts).find(call => call.method === "PATCH" && call.path === `/channels/${APPLICATIONS_CHANNEL_ID}/messages/${CARD_ID}`);

  assert.ok(edited, `the refresh must edit the posted card. Calls it actually made: ${JSON.stringify(calls.slice(posts).map(call => `${call.method} ${call.path}`))}`);

  const after = decodeClearedOfficerCard(edited.body);

  assert.deepEqual(after.components, [], "the edit removes any old card buttons");
  const editedActions = calls.slice(posts).find(call => call.method === "PATCH" && call.path === `/channels/${REVIEW_THREAD_ID}/messages/${THREAD_MESSAGE_ID}`);

  assert.ok(editedActions, "the existing thread actions were refreshed");
  const afterActions = decodeOfficerActions(editedActions.body);

  assert.equal(afterActions.components[1]?.components.some(button => button.disabled === true), false, "decisions are open once a review exists");
  assert.match(after.embeds[0]?.description ?? "", /Reviews recorded: 1/u);
  database.close();
});

test("thread action refresh keeps the closed, archived, and missing applicant thread rules", async () => {
  const cases = [
    { status: "accepted", archived: null, thread: THREAD_ID, disabled: [[true, true, true, true], [true, true, false]] },
    { status: "declined", archived: null, thread: THREAD_ID, disabled: [[true, true, true, true], [true, true, false]] },
    { status: "declined", archived: "2026-09-18T00:00:00Z", thread: THREAD_ID, disabled: [[true, true, true, true], [true, true, true]] },
    { status: "open", archived: null, thread: null, disabled: [[false, false, false, true], [true, true, false]] },
  ];

  for (const [index, item] of cases.entries()) {
    const { database, d1 } = openMigratedDatabase();
    seedApplication(database);
    await officerCard(d1, `job-action-rules-${index}`);
    database.prepare("UPDATE applications SET status = ?, archived_at = ?, thread_id = ? WHERE id = ?")
      .run(item.status, item.archived, item.thread, APPLICATION_ROW_ID);
    const refresh = await createJobRow(d1, `job-action-refresh-${index}`, "application_refresh_card", { application_id: APPLICATION_ROW_ID });
    const calls: CapturedCall[] = [];

    await run(d1, processApplicationJob(refresh, envFor(d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit())));
    const edited = calls.find(call => call.method === "PATCH" && call.path === `/channels/${REVIEW_THREAD_ID}/messages/${THREAD_MESSAGE_ID}`);

    assert.ok(edited, "the thread action message was refreshed");
    const actions = decodeOfficerActions(edited.body);

    assert.deepEqual(actions.components.map(row => row.components.map(button => button.disabled)), item.disabled);
    database.close();
  }
});

test("an applicant accepted before joining is served once they arrive, without burning attempts", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database);
  database.prepare("UPDATE applications SET answers = json_set(answers, '$.character', 'Maple Vale') WHERE id = ?").run(APPLICATION_ROW_ID);
  const env = envFor(d1);
  const absent: CapturedCall[] = [];
  const awayTransport = discordTransport(absent, { applicantJoined: false });

  await run(env, processApplicationJob(await createApplyJob(d1, "job-join-delivery"), env, withDiscordGlobalLimit(awayTransport, createDiscordGlobalLimit())));
  database.prepare(
    "INSERT INTO application_human_reviews (application_id, officer_id, scores, reason, reviewed_at) VALUES (?, ?, ?, ?, ?)",
  ).run(APPLICATION_ROW_ID, REVIEWER_A, JSON.stringify({ role: 3, judgment: 3, reliability: 3, conduct: 3, fit: 3 }), "Ready for a trial.", "2026-09-18T00:00:00.000Z");
  database.prepare(
    "UPDATE applications SET status = 'accepted', decided_at = ?, decision_message = ?, decision_by = ?, thread_id = NULL WHERE id = ?",
  ).run("2026-09-18T00:00:00.000Z", "Welcome aboard.", REVIEWER_A, APPLICATION_ROW_ID);

  const decided = await createJobRow(d1, "job-decided", "apply_decided", { application_id: APPLICATION_ROW_ID, decision: "accepted" });

  await run(env, processApplicationJob(decided, env, withDiscordGlobalLimit(awayTransport, createDiscordGlobalLimit())));

  assert.equal(absent.some(call => call.method === "PUT" && call.path.includes("/roles/")), false, "a role grant that cannot succeed is never attempted");

  const afterDecision = requireRow(database, "SELECT state, attempts FROM jobs WHERE id = ?", [decided.id], decodeStateAttemptsRow);

  assert.equal(afterDecision.state, "done", "waiting for a join is a normal outcome, not a failure");

  const scheduled = requireRow(database, "SELECT next_join_check_at AS at FROM applications WHERE id = ?", [APPLICATION_ROW_ID], decodeAtRow);

  assert.notEqual(scheduled.at, null, "the applicant is waited for, not retried");

  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(awayTransport, createDiscordGlobalLimit()), scheduled.at ?? ""));

  assert.equal(absent.some(call => call.method === "PUT" && call.path.includes("/roles/")), false, "still waiting, still not attempting");

  const stillPending = requireRow(database, "SELECT COUNT(*) AS n FROM jobs WHERE state = 'failed'", [], decodeCountRow);

  assert.equal(stillPending.n, 0, "no job burned itself out while the applicant took their time");

  const arrived: CapturedCall[] = [];
  const joinedTransport = discordTransport(arrived);

  const rescheduled = requireRow(database, "SELECT next_join_check_at AS at FROM applications WHERE id = ?", [APPLICATION_ROW_ID], decodeAtRow);

  assert.notEqual(rescheduled.at, scheduled.at, "each miss pushes the next check out");

  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(joinedTransport, createDiscordGlobalLimit()), rescheduled.at ?? ""));

  const grant = findRow(database, "SELECT id, kind, payload, attempts FROM jobs WHERE kind = 'application_join_grant'", [], decodeQueuedJob);

  assert.ok(grant, "arriving queues the grant");

  await run(env, processApplicationJob(grant, env, withDiscordGlobalLimit(joinedTransport, createDiscordGlobalLimit())));

  assert.equal(arrived.some(call => call.method === "PATCH" && call.path === `/guilds/${GUILD_ID}/members/${APPLICANT_ID}`), false, "an application cannot confirm a nickname");
  assert.equal(arrived.filter(call => call.method === "PUT" && call.path === `/guilds/${GUILD_ID}/members/${APPLICANT_ID}/roles/${TRIAL_ROLE_ID}`).length, 1, "the trial role is granted exactly once");
  assert.equal(arrived.some(call => call.method === "POST" && call.path === `/channels/${APPLICATIONS_CHANNEL_ID}/messages/${CARD_ID}/threads`) || arrived.some(call => call.method === "POST" && call.path.endsWith("/threads")), true, "a private thread is created for the late joiner");

  const saved = await run(d1, getApplication({ member_id: "test" }, { id: APPLICATION_ROW_ID }));

  assert.ok(saved);
  assert.equal(saved.status, "accepted", "the acceptance is preserved");
  assert.notEqual(saved.joined_at, null, "the join is recorded");
  const card = arrived.find(call => call.method === "PATCH" && call.path === `/channels/${APPLICATIONS_CHANNEL_ID}/messages/${CARD_ID}`);
  assert.ok(card);
  assert.match(JSON.stringify(card.body), /Told in their private thread/u);

  const acceptance = arrived
    .map(call => decodeContentOption(call.body))
    .flatMap(parsed => Option.isSome(parsed) && parsed.value.content.includes("Your application was accepted") ? [parsed.value.content] : []);

  assert.ok(acceptance.length > 0, "the applicant gets the acceptance");

  for (const content of acceptance) {
    assert.ok(content.includes(ADDON_REQUIRED_TEXT), "every acceptance says that the addon is mandatory");
    assert.ok(content.includes("https://tigerteam.gg/addon"), "every acceptance links the addon page");
  }

  const before = arrived.length;

  await run(env, processApplicationJob(grant, env, withDiscordGlobalLimit(joinedTransport, createDiscordGlobalLimit())));

  assert.equal(arrived.length, before, "a replay delivers nothing twice");
  database.close();
});

test("maintainThreadNames retries transient failures after stale lease, caps attempts, and closes terminal refusals", async () => {
  const transient = openMigratedDatabase();
  seedApplication(transient.database, THREAD_ID);
  transient.database.prepare("UPDATE applications SET review_thread_id = ?, answers = json_set(answers, '$.character', 'Nix Daemon') WHERE id = ?")
    .run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  let reviewStatus = 503;
  const patches: string[] = [];

  const transientTransport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v10/u, "");

    if (init?.method === "PATCH" && (path === `/channels/${THREAD_ID}` || path === `/channels/${REVIEW_THREAD_ID}`)) {
      patches.push(path);

      if (path === `/channels/${REVIEW_THREAD_ID}` && reviewStatus !== 200) {
        return new Response("unavailable", { status: reviewStatus });
      }

      return Response.json({ id: path.split("/").at(-1) });
    }

    return discordTransport([])(input, init);
  };

  await run(transient.d1, runApplicationMaintenance(envFor(transient.d1), withDiscordGlobalLimit(transientTransport, createDiscordGlobalLimit()), "2026-09-15T00:00:00.000Z"));
  const afterFail = requireRow(transient.database, "SELECT state, attempts FROM jobs WHERE job_key = 'application:1:thread-names'", [], decodeStateAttemptsRow);
  assert.notEqual(afterFail.state, "done", "a transient 503 must not mark thread-names done");
  assert.equal(afterFail.attempts, 1);

  const countBeforeStale = patches.length;
  await run(transient.d1, runApplicationMaintenance(envFor(transient.d1), withDiscordGlobalLimit(transientTransport, createDiscordGlobalLimit()), "2026-09-15T00:05:00.000Z"));
  assert.equal(patches.length, countBeforeStale, "active lease prevents immediate retry");

  reviewStatus = 200;
  await run(transient.d1, runApplicationMaintenance(envFor(transient.d1), withDiscordGlobalLimit(transientTransport, createDiscordGlobalLimit()), "2026-09-15T00:16:00.000Z"));
  const afterRecover = requireRow(transient.database, "SELECT state, attempts FROM jobs WHERE job_key = 'application:1:thread-names'", [], decodeStateAttemptsRow);
  assert.equal(afterRecover.state, "done");
  assert.equal(afterRecover.attempts, 2);

  const countAfterRecover = patches.length;
  await run(transient.d1, runApplicationMaintenance(envFor(transient.d1), withDiscordGlobalLimit(transientTransport, createDiscordGlobalLimit()), "2026-09-15T00:40:00.000Z"));
  assert.equal(patches.length, countAfterRecover, "completed rename is not repeated");
  transient.database.close();

  const refused = openMigratedDatabase();
  seedApplication(refused.database, THREAD_ID);
  refused.database.prepare("UPDATE applications SET review_thread_id = ? WHERE id = ?").run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  let refusedPatches = 0;

  const refusedTransport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v10/u, "");

    if (init?.method === "PATCH" && path === `/channels/${THREAD_ID}`) {
      refusedPatches += 1;

      return Response.json({ code: 50083 }, { status: 400 });
    }

    if (init?.method === "PATCH" && path === `/channels/${REVIEW_THREAD_ID}`) {
      refusedPatches += 1;

      return Response.json({ id: REVIEW_THREAD_ID });
    }

    return discordTransport([])(input, init);
  };

  await run(refused.d1, runApplicationMaintenance(envFor(refused.d1), withDiscordGlobalLimit(refusedTransport, createDiscordGlobalLimit()), "2026-09-15T00:00:00.000Z"));
  const refusedJob = requireRow(refused.database, "SELECT state FROM jobs WHERE job_key = 'application:1:thread-names'", [], decodeStateRow);
  assert.equal(refusedJob.state, "done", "an archived-thread 400 refusal completes without retrying");
  await run(refused.d1, runApplicationMaintenance(envFor(refused.d1), withDiscordGlobalLimit(refusedTransport, createDiscordGlobalLimit()), "2026-09-15T00:20:00.000Z"));
  assert.equal(refusedPatches, 2);
  refused.database.close();

  const exhausted = openMigratedDatabase();
  seedApplication(exhausted.database, THREAD_ID);
  let exhaustedPatches = 0;

  const exhaustedTransport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v10/u, "");

    if (init?.method === "PATCH" && path === `/channels/${THREAD_ID}`) {
      exhaustedPatches += 1;

      return new Response("unavailable", { status: 503 });
    }

    return discordTransport([])(input, init);
  };

  for (let tick = 0; tick <= MAX_JOB_ATTEMPTS; tick += 1) {
    const now = new Date(Date.parse("2026-09-15T00:00:00.000Z") + tick * 20 * 60_000).toISOString();
    await run(exhausted.d1, runApplicationMaintenance(envFor(exhausted.d1), withDiscordGlobalLimit(exhaustedTransport, createDiscordGlobalLimit()), now));
  }

  const exhaustedJob = requireRow(exhausted.database, "SELECT state, attempts FROM jobs WHERE job_key = 'application:1:thread-names'", [], decodeStateAttemptsRow);
  assert.equal(exhaustedJob.state, "failed");
  assert.equal(exhaustedJob.attempts, MAX_JOB_ATTEMPTS);
  assert.equal(exhaustedPatches, MAX_JOB_ATTEMPTS);
  exhausted.database.close();
});

test("refreshThreadActions retries transient edits and ignores terminal refusals", async () => {
  const transient = openMigratedDatabase();
  seedApplication(transient.database);
  await officerCard(transient.d1, "job-refresh-transient-seed");
  const refresh = await createJobRow(transient.d1, "job-refresh-transient", "application_refresh_card", { application_id: APPLICATION_ROW_ID });
  let actionStatus = 503;

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v10/u, "");

    if (init?.method === "PATCH" && path === `/channels/${REVIEW_THREAD_ID}/messages/${THREAD_MESSAGE_ID}`) {
      return actionStatus === 200
        ? Response.json({ id: THREAD_MESSAGE_ID, channel_id: REVIEW_THREAD_ID })
        : new Response("unavailable", { status: actionStatus });
    }

    return discordTransport([])(input, init);
  };

  await assert.rejects(run(transient.d1, processApplicationJob(refresh, envFor(transient.d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));
  const pending = requireRow(transient.database, "SELECT state, attempts FROM jobs WHERE id = ?", [refresh.id], decodeStateAttemptsRow);
  assert.equal(pending.state, "posting");
  assert.equal(pending.attempts, 1);

  transient.database.prepare("UPDATE jobs SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(refresh.id);
  actionStatus = 200;
  await run(transient.d1, processApplicationJob(refresh, envFor(transient.d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  const done = requireRow(transient.database, "SELECT state FROM jobs WHERE id = ?", [refresh.id], decodeStateRow);
  assert.equal(done.state, "done");
  transient.database.close();

  const refused = openMigratedDatabase();
  seedApplication(refused.database);
  await officerCard(refused.d1, "job-refresh-refused-seed");
  const refusedRefresh = await createJobRow(refused.d1, "job-refresh-refused", "application_refresh_card", { application_id: APPLICATION_ROW_ID });

  const refusedTransport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v10/u, "");

    if (init?.method === "PATCH" && path === `/channels/${REVIEW_THREAD_ID}/messages/${THREAD_MESSAGE_ID}`) {
      return Response.json({ code: 10008 }, { status: 404 });
    }

    return discordTransport([])(input, init);
  };

  await run(refused.d1, processApplicationJob(refusedRefresh, envFor(refused.d1), withDiscordGlobalLimit(refusedTransport, createDiscordGlobalLimit())));
  const refusedDone = requireRow(refused.database, "SELECT state FROM jobs WHERE id = ?", [refusedRefresh.id], decodeStateRow);
  assert.equal(refusedDone.state, "done");
  refused.database.close();
});

test("deliverAnswerNotices waits while the officer thread is not ready and delivers once ready, with a bounded stop", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare(`
    INSERT INTO application_questions (id, application_id, job_key, asked_by, question, message_id, asked_at)
    VALUES (10, ?, 'ask-waiting-thread', ?, 'Which days work?', '700000000000000010', '2026-09-15T00:00:00Z')
  `).run(APPLICATION_ROW_ID, REVIEWER_A);
  const notices: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.includes(`/channels/${THREAD_ID}/messages?after=`)) {
      return Response.json([{ id: "700000000000000011", author: { id: APPLICANT_ID }, content: "Wednesday and Thursday." }]);
    }

    if ((init?.method ?? "GET") === "GET") return Response.json([]);

    if (init?.method === "POST" && url.includes(`/channels/${REVIEW_THREAD_ID}/messages`)) {
      notices.push(String(init.body));

      return Response.json({ id: "700000000000000012", channel_id: REVIEW_THREAD_ID });
    }

    throw new Error(`Unexpected Discord request: ${init?.method ?? "GET"} ${url}`);
  };

  await run(d1, maintainApplicantAnswers(envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:05:00Z"));
  const waiting = requireRow(database, "SELECT state, attempts FROM jobs WHERE job_key = 'application:1:answer:10'", [], decodeStateAttemptsRow);
  assert.equal(waiting.state, "created", "notice waits while review_thread_id is null");
  assert.equal(waiting.attempts, 0, "waiting does not consume delivery attempts");
  assert.equal(notices.length, 0);

  await run(d1, maintainApplicantAnswers(envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:10:00Z"));
  assert.equal(notices.length, 0);

  database.prepare("UPDATE applications SET review_thread_id = ? WHERE id = ?").run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  await run(d1, maintainApplicantAnswers(envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:15:00Z"));
  await run(d1, maintainApplicantAnswers(envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:20:00Z"));
  assert.equal(notices.length, 1, "notice is delivered once after review_thread_id is ready");
  assert.match(notices[0] ?? "", /Wednesday and Thursday/u);
  database.close();

  const archived = openMigratedDatabase();
  seedApplication(archived.database, THREAD_ID);
  archived.database.prepare("UPDATE applications SET archived_at = '2026-09-15T00:10:00Z' WHERE id = ?").run(APPLICATION_ROW_ID);
  archived.database.prepare(`
    INSERT INTO application_questions (id, application_id, job_key, asked_by, question, answer, answered_at, message_id, asked_at)
    VALUES (11, ?, 'ask-archived', ?, 'Ready?', 'Yes', '2026-09-15T00:05:00Z', '700000000000000010', '2026-09-15T00:00:00Z')
  `).run(APPLICATION_ROW_ID, REVIEWER_A);
  archived.database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('application:1:answer:11', 'application:1:answer:11', 'application_answer_notify', '{"application_id":1,"questions":[11]}', 'created', 0, '2026-09-15T00:05:00Z', '2026-09-15T00:05:00Z')
  `).run();
  await run(archived.d1, maintainApplicantAnswers(envFor(archived.d1), withDiscordGlobalLimit(async () => Response.json([]), createDiscordGlobalLimit()), "2026-09-15T00:15:00Z"));
  const archivedJob = requireRow(archived.database, "SELECT state FROM jobs WHERE id = 'application:1:answer:11'", [], decodeStateRow);
  assert.equal(archivedJob.state, "failed", "archived application with no review thread stops waiting");
  archived.database.close();

  const expired = openMigratedDatabase();
  seedApplication(expired.database, THREAD_ID);
  expired.database.prepare(`
    INSERT INTO application_questions (id, application_id, job_key, asked_by, question, answer, answered_at, message_id, asked_at)
    VALUES (12, ?, 'ask-expired', ?, 'Ready?', 'Yes', '2026-09-01T00:00:00Z', '700000000000000010', '2026-09-01T00:00:00Z')
  `).run(APPLICATION_ROW_ID, REVIEWER_A);
  expired.database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('application:1:answer:12', 'application:1:answer:12', 'application_answer_notify', '{"application_id":1,"questions":[12]}', 'created', 0, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z')
  `).run();
  await run(expired.d1, maintainApplicantAnswers(envFor(expired.d1), withDiscordGlobalLimit(async () => Response.json([]), createDiscordGlobalLimit()), "2026-09-16T00:00:00Z"));
  const expiredJob = requireRow(expired.database, "SELECT state FROM jobs WHERE id = 'application:1:answer:12'", [], decodeStateRow);
  assert.equal(expiredJob.state, "failed", "waiting beyond the answer window fails instead of staying stuck");
  expired.database.close();
});

test("postOfficerNote and sendGuildsForeverDm recover after parent completes and settle terminal or DM refusals", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET review_thread_id = ?, card_id = ?, status = 'accepted', decided_at = '2026-09-18T00:00:00Z', decision_message = 'Welcome!', decision_by = ? WHERE id = ?")
    .run(REVIEW_THREAD_ID, CARD_ID, REVIEWER_A, APPLICATION_ROW_ID);
  const env: WithDb<ApplicationJobEnv> = { ...envFor(d1), DISCORD_PROFILE_CONTACT_ID: REVIEWER_A };
  let failOptional = true;
  let dmPosts = 0;
  let notePosts = 0;
  let guildsForeverPosts = 0;

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v10/u, "");

    if (init?.method === "GET" && path === `/channels/${DM_CHANNEL_ID}/messages` && failOptional && dmPosts >= 1) {
      return new Response("unavailable", { status: 503 });
    }

    if (init?.method === "GET" && path === `/channels/${REVIEW_THREAD_ID}/messages` && failOptional && dmPosts >= 1) {
      return new Response("unavailable", { status: 503 });
    }

    if (init?.method === "POST" && path === `/channels/${DM_CHANNEL_ID}/messages`) {
      dmPosts += 1;

      if (String(init.body).includes("Guilds Forever")) guildsForeverPosts += 1;

      return Response.json({ id: `${700000000000000050n + BigInt(dmPosts)}`, channel_id: DM_CHANNEL_ID });
    }

    if (init?.method === "POST" && path === `/channels/${REVIEW_THREAD_ID}/messages`) {
      const bodyText = String(init.body ?? "");

      if (bodyText.includes("Done:")) {
        notePosts += 1;

        return Response.json({ id: "700000000000000060", channel_id: REVIEW_THREAD_ID });
      }

      return Response.json({ id: THREAD_MESSAGE_ID, channel_id: REVIEW_THREAD_ID });
    }

    if (init?.method === "GET" && path === `/channels/${DM_CHANNEL_ID}/messages`) return Response.json([]);

    return discordTransport([])(input, init);
  };

  const decided = await createJobRow(d1, "job-decided-optional", "apply_decided", { application_id: APPLICATION_ROW_ID, decision: "accepted" });
  await run(env, processApplicationJob(decided, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  const root = requireRow(database, "SELECT state FROM jobs WHERE id = ?", [decided.id], decodeStateRow);
  assert.equal(root.state, "done", "optional transient failures must not block acceptance completion");

  const gfPending = requireRow(database, "SELECT state, attempts FROM jobs WHERE job_key = 'application:1:guilds-forever-dm'", [], decodeStateAttemptsRow);
  const notePending = requireRow(database, "SELECT state, attempts FROM jobs WHERE job_key = 'application:1:decision-done'", [], decodeStateAttemptsRow);
  assert.equal(gfPending.state, "posting");
  assert.equal(notePending.state, "posting");

  const fiveMinutesLater = new Date(Date.now() + 5 * 60_000).toISOString();
  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), fiveMinutesLater));
  assert.equal(guildsForeverPosts, 0);
  assert.equal(notePosts, 0);

  failOptional = false;
  const twentyMinutesLater = new Date(Date.now() + 20 * 60_000).toISOString();
  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), twentyMinutesLater));
  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), new Date(Date.now() + 40 * 60_000).toISOString()));

  assert.equal(guildsForeverPosts, 1);
  assert.equal(notePosts, 1);
  assert.equal(requireRow(database, "SELECT state FROM jobs WHERE job_key = 'application:1:guilds-forever-dm'", [], decodeStateRow).state, "done");
  assert.equal(requireRow(database, "SELECT state FROM jobs WHERE job_key = 'application:1:decision-done'", [], decodeStateRow).state, "done");
  database.close();

  const refused = openMigratedDatabase();
  seedApplication(refused.database, THREAD_ID);
  refused.database.prepare("UPDATE applications SET review_thread_id = ?, card_id = ?, status = 'accepted', decided_at = '2026-09-18T00:00:00Z', decision_message = 'Welcome!', decision_by = ? WHERE id = ?")
    .run(REVIEW_THREAD_ID, CARD_ID, REVIEWER_A, APPLICATION_ROW_ID);
  const refusedEnv: WithDb<ApplicationJobEnv> = { ...envFor(refused.d1), DISCORD_PROFILE_CONTACT_ID: REVIEWER_A };
  let refusedDmPosts = 0;

  const refusedTransport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v10/u, "");

    if (init?.method === "POST" && path === `/channels/${DM_CHANNEL_ID}/messages`) {
      refusedDmPosts += 1;

      if (refusedDmPosts >= 2) return Response.json({ code: 50007 }, { status: 403 });

      return Response.json({ id: DM_MESSAGE_ID, channel_id: DM_CHANNEL_ID });
    }

    if (init?.method === "POST" && path === `/channels/${REVIEW_THREAD_ID}/messages`) {
      return Response.json({ code: 50013 }, { status: 403 });
    }

    return discordTransport([])(input, init);
  };

  const refusedDecided = await createJobRow(refused.d1, "job-decided-refused", "apply_decided", { application_id: APPLICATION_ROW_ID, decision: "accepted" });
  await run(refusedEnv, processApplicationJob(refusedDecided, refusedEnv, withDiscordGlobalLimit(refusedTransport, createDiscordGlobalLimit())));

  const gfRefused = requireRow(refused.database, "SELECT state, result_ref FROM jobs WHERE job_key = 'application:1:guilds-forever-dm'", [], decodeStateResultRefRow);
  const noteRefused = requireRow(refused.database, "SELECT state FROM jobs WHERE job_key = 'application:1:decision-done'", [], decodeStateRow);
  assert.deepEqual(gfRefused, { state: "done", result_ref: "refused" });
  assert.equal(noteRefused.state, "failed");
  refused.database.close();

  const superseded = openMigratedDatabase();
  seedApplication(superseded.database, THREAD_ID);
  superseded.database.prepare("UPDATE applications SET review_thread_id = ?, status = 'accepted', joined_at = '2026-09-18T00:05:00Z' WHERE id = ?")
    .run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  superseded.database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('note-waiting', 'application:1:decision-waiting', 'application_officer_note', '{"application_id":1}', 'posting', 1, '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z')
  `).run();
  const supersededCalls: CapturedCall[] = [];
  await run(superseded.d1, runApplicationMaintenance(envFor(superseded.d1), withDiscordGlobalLimit(discordTransport(supersededCalls), createDiscordGlobalLimit()), "2026-09-18T00:20:00Z"));
  assert.equal(requireRow(superseded.database, "SELECT state FROM jobs WHERE id = 'note-waiting'", [], decodeStateRow).state, "done");
  assert.equal(supersededCalls.some(call => call.method === "POST" && call.path === `/channels/${REVIEW_THREAD_ID}/messages` && JSON.stringify(call.body).includes("has not joined")), false);

  superseded.database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
    VALUES ('gf-saved', 'application:1:guilds-forever-dm', 'application_guilds_forever_dm', '{"application_id":1}', 'posting', 1, '${DM_CHANNEL_ID}:700000000000000077', '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z'),
           ('note-exhausted', 'application:1:decision-done', 'application_officer_note', '{"application_id":1}', 'posting', ?, NULL, '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z')
  `).run(MAX_JOB_ATTEMPTS);
  const recoveryCalls: CapturedCall[] = [];
  await run(superseded.d1, runApplicationMaintenance({ ...envFor(superseded.d1), DISCORD_PROFILE_CONTACT_ID: REVIEWER_A }, withDiscordGlobalLimit(discordTransport(recoveryCalls), createDiscordGlobalLimit()), "2026-09-18T00:40:00Z"));
  assert.equal(requireRow(superseded.database, "SELECT state FROM jobs WHERE id = 'gf-saved'", [], decodeStateRow).state, "done");
  assert.equal(requireRow(superseded.database, "SELECT state FROM jobs WHERE id = 'note-exhausted'", [], decodeStateRow).state, "failed");
  assert.equal(recoveryCalls.some(call => call.method === "POST" && call.path === `/channels/${DM_CHANNEL_ID}/messages`), false);
  superseded.database.close();
});

test("root retries recover stale join grants after join, respect attempt limits, and avoid starving maintenance on failed rows", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET status = 'accepted', joined_at = '2026-09-18T00:00:00Z' WHERE id = ?").run(APPLICATION_ROW_ID);
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('stale-join-grant', 'application:1:join-grant', 'application_join_grant', '{"application_id":1}', 'posting', 1, '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z')
  `).run();
  const sent: string[] = [];

  const env: WithDb<ApplicationJobEnv> = {
    ...envFor(d1),
    JOBS: { async send({ id }): Promise<void> { sent.push(id); } },
  };

  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(discordTransport([]), createDiscordGlobalLimit()), "2026-09-18T00:20:00Z"));
  assert.equal(sent.includes("stale-join-grant"), true, "stale application_join_grant after joined_at is swept");

  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('exhausted-root', 'application:1:card-refresh:exhausted', 'application_refresh_card', '{"application_id":1}', 'posting', ?, '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z')
  `).run(MAX_JOB_ATTEMPTS);
  database.prepare("UPDATE applications SET card_id = ? WHERE id = ?").run(CARD_ID, APPLICATION_ROW_ID);
  let discordCalls = 0;
  await assert.rejects(run(env, processApplicationJob(
    { id: "exhausted-root", kind: "application_refresh_card", payload: JSON.stringify({ application_id: APPLICATION_ROW_ID }), attempts: MAX_JOB_ATTEMPTS },
    env,
    withDiscordGlobalLimit(async () => {
      discordCalls += 1;

      return Response.json({});
    }, createDiscordGlobalLimit()),
  )));
  assert.equal(discordCalls, 0);
  assert.equal(requireRow(database, "SELECT state FROM jobs WHERE id = 'exhausted-root'", [], decodeStateRow).state, "failed");
  database.close();

  const starve = openMigratedDatabase();
  seedApplication(starve.database, THREAD_ID);

  for (let id = 1; id <= 11; id += 1) {
    if (id > 1) {
      starve.database.prepare(`
        INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, card_id, review_thread_id)
        VALUES (?, ?, ?, '{}', 'Q?', 'fallback', 'm2', 'open', '2026-09-18T00:00:00Z', ?, ?)
      `).run(id, `${500000000000000000n + BigInt(id)}`, `User ${id}`, `${600000000000000100n + BigInt(id)}`, `${600000000000000100n + BigInt(id)}`);
    } else {
      starve.database.prepare("UPDATE applications SET card_id = ?, review_thread_id = ? WHERE id = 1")
        .run("600000000000000101", "600000000000000101");
    }

    if (id <= 10) {
      starve.database.prepare(`
        INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at, finished_at)
        VALUES (?, ?, 'application_thread_actions', ?, 'failed', ?, '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z')
      `).run(`ta-${id}`, `application:${id}:thread-actions`, JSON.stringify({ application_id: id }), MAX_JOB_ATTEMPTS);
    }

    starve.database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at, finished_at)
      VALUES (?, ?, 'application_thread_names', ?, 'done', 1, '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z')
    `).run(`tn-${id}`, `application:${id}:thread-names`, JSON.stringify({ application_id: id }));
  }

  let postedEleventh = false;

  const starveTransport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v10/u, "");

    if ((init?.method ?? "GET") === "GET") return Response.json([]);

    if (init?.method === "POST" && path === "/channels/600000000000000111/messages") {
      postedEleventh = true;

      return Response.json({ id: "700000000000000111", channel_id: "600000000000000111" });
    }

    if (init?.method === "PUT" && path.includes("/pins/")) return new Response(null, { status: 204 });

    return discordTransport([])(input, init);
  };

  await run(starve.d1, runApplicationMaintenance(envFor(starve.d1), withDiscordGlobalLimit(starveTransport, createDiscordGlobalLimit()), "2026-09-18T00:20:00Z"));
  assert.equal(postedEleventh, true, "ten failed thread-actions rows must not starve application 11");
  starve.database.close();
});

test("maintainFiledApplicantThreads retries transient 503 and enqueueRecoverableJob skips failed or fresh fixed-key jobs", async () => {
  const filed = openMigratedDatabase();
  seedApplication(filed.database, THREAD_ID);
  filed.database.prepare("UPDATE applications SET status = 'declined', archived_at = '2026-09-18T00:00:00Z' WHERE id = ?").run(APPLICATION_ROW_ID);
  let archiveStatus = 503;

  const archiveTransport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v10/u, "");

    if (init?.method === "PATCH" && path === `/channels/${THREAD_ID}`) {
      return archiveStatus === 200 ? Response.json({ id: THREAD_ID }) : new Response("unavailable", { status: archiveStatus });
    }

    return discordTransport([])(input, init);
  };

  await run(filed.d1, runApplicationMaintenance(envFor(filed.d1), withDiscordGlobalLimit(archiveTransport, createDiscordGlobalLimit()), "2026-09-18T00:00:00Z"));
  const afterArchiveFail = requireRow(filed.database, "SELECT state, attempts FROM jobs WHERE job_key = 'application:1:applicant-thread-closed'", [], decodeStateAttemptsRow);
  assert.notEqual(afterArchiveFail.state, "done", "transient 503 must not mark applicant-thread-closed done");
  assert.equal(afterArchiveFail.attempts, 1);

  archiveStatus = 200;
  await run(filed.d1, runApplicationMaintenance(envFor(filed.d1), withDiscordGlobalLimit(archiveTransport, createDiscordGlobalLimit()), "2026-09-18T00:20:00Z"));
  assert.equal(requireRow(filed.database, "SELECT state FROM jobs WHERE job_key = 'application:1:applicant-thread-closed'", [], decodeStateRow).state, "done");
  filed.database.close();

  const fixed = openMigratedDatabase();
  seedApplication(fixed.database, THREAD_ID);
  fixed.database.prepare("UPDATE applications SET status = 'declined', decided_at = '2020-01-01T00:00:00Z' WHERE id = 1").run();
  fixed.database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, error, created_at, updated_at, finished_at)
    VALUES ('cleanup-fresh', 'application:1:cleanup:declined', 'application_cleanup', '{"application_id":1}', 'enqueued', 0, NULL, '2026-09-18T00:00:00Z', '2026-09-18T00:00:00Z', NULL)
  `).run();
  const sent: string[] = [];
  const env: WithDb<ApplicationJobEnv> = { ...envFor(fixed.d1), JOBS: { async send({ id }): Promise<void> { sent.push(id); } } };

  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(discordTransport([]), createDiscordGlobalLimit()), "2026-09-18T00:05:00Z"));
  assert.deepEqual(sent, [], "fresh enqueued cleanup job must not be re-sent before stale window");

  fixed.database.prepare("UPDATE jobs SET state = 'failed', attempts = ?, error = 'Application job failed', finished_at = '2026-09-18T00:00:00Z' WHERE id = 'cleanup-fresh'").run(MAX_JOB_ATTEMPTS);
  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(discordTransport([]), createDiscordGlobalLimit()), "2026-09-18T02:00:00Z"));
  assert.deepEqual(sent, [], "exhausted fixed-key cleanup must not reopen");

  fixed.database.prepare("UPDATE jobs SET state = 'failed', attempts = 1, error = 'Job could not be delivered', finished_at = '2026-09-18T00:00:00Z' WHERE id = 'cleanup-fresh'").run();
  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(discordTransport([]), createDiscordGlobalLimit()), "2026-09-18T02:00:00Z"));
  assert.deepEqual(sent, [], "terminally failed fixed-key cleanup must not reopen");

  fixed.database.prepare("UPDATE jobs SET state = 'failed', attempts = 1, error = 'Queue delivery limit reached', finished_at = '2026-09-18T00:00:00Z' WHERE id = 'cleanup-fresh'").run();
  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(discordTransport([]), createDiscordGlobalLimit()), "2026-09-18T00:30:00Z"));
  assert.deepEqual(sent, [], "DLQ cleanup waits for backoff");
  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(discordTransport([]), createDiscordGlobalLimit()), "2026-09-18T01:05:00Z"));
  assert.deepEqual(sent, ["cleanup-fresh"], "DLQ cleanup reopens once backoff passes");
  fixed.database.close();
});

test("application-jobs postOnce transport pages with limit=100 and recovers past 125 newer messages", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET review_thread_id = ?, card_id = ?, status = 'accepted', decided_at = '2026-09-18T00:00:00Z', decision_message = 'Welcome!', decision_by = ? WHERE id = ?")
    .run(REVIEW_THREAD_ID, CARD_ID, REVIEWER_A, APPLICATION_ROW_ID);
  const env = envFor(d1);

  const history: { id: string; channel_id: string; author: { id: string }; content?: string | undefined }[] = [];
  const readLimits: number[] = [];
  let noteCreates = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v10/u, "");

    if ((init?.method ?? "GET") === "GET" && path === `/channels/${REVIEW_THREAD_ID}/messages`) {
      const limit = Number(url.searchParams.get("limit") ?? "25");
      readLimits.push(limit);
      const after = url.searchParams.get("after");

      const page = after !== null
        ? history.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit).reverse()
        : [...history].reverse().slice(0, limit);

      return Response.json(page);
    }

    if (init?.method === "POST" && path === `/channels/${REVIEW_THREAD_ID}/messages`) {
      const bodyText = String(init.body ?? "");

      if (bodyText.includes("Done:")) {
        noteCreates += 1;
        const body = decodeOptionalContent(JSON.parse(bodyText));
        history.push({ id: "700000000000000001", channel_id: REVIEW_THREAD_ID, author: { id: APPLICATION_ID }, content: body.content });

        return new Response("bad gateway", { status: 502 });
      }

      return Response.json({ id: THREAD_MESSAGE_ID, channel_id: REVIEW_THREAD_ID });
    }

    return discordTransport([])(input, init);
  };

  const decided = await createJobRow(d1, "job-decided-125", "apply_decided", { application_id: APPLICATION_ROW_ID, decision: "accepted" });
  await run(env, processApplicationJob(decided, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(noteCreates, 1);

  for (let index = 0; index < 125; index += 1) {
    history.push({ id: String(700_000_000_000_000_002n + BigInt(index)), channel_id: REVIEW_THREAD_ID, author: { id: REVIEWER_A }, content: `noise-${index}` });
  }

  await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), new Date(Date.now() + 20 * 60_000).toISOString()));
  assert.equal(noteCreates, 1, "accepted note recovers without resending");
  assert.ok(readLimits.includes(100), "recovery requests limit=100 without the old 25-message clamp");
  assert.deepEqual(
    { ...database.prepare("SELECT state, result_ref FROM jobs WHERE job_key = 'application:1:decision-done'").get() },
    { state: "done", result_ref: `${REVIEW_THREAD_ID}:700000000000000001` },
  );
  database.close();
});

for (const scenario of [
  { name: "the attempt limit is reached", kind: "application_officer_note", jobKey: "application:1:decision-done", payload: `{"application_id":${APPLICATION_ROW_ID}}`, attempts: 6, thread: REVIEW_THREAD_ID },
  { name: "the payload is invalid", kind: "application_officer_note", jobKey: "application:1:decision-done", payload: "{}", attempts: 1, thread: REVIEW_THREAD_ID },
  { name: "the application is missing", kind: "application_officer_note", jobKey: "application:1:decision-done", payload: '{"application_id":999999}', attempts: 1, thread: REVIEW_THREAD_ID },
  { name: "the Guilds Forever contact is not set", kind: "application_guilds_forever_dm", jobKey: "application:1:guilds-forever-dm", payload: `{"application_id":${APPLICATION_ROW_ID}}`, attempts: 1, thread: REVIEW_THREAD_ID },
  { name: "the review thread is missing", kind: "application_officer_note", jobKey: "application:1:decision-done", payload: `{"application_id":${APPLICATION_ROW_ID}}`, attempts: 1, thread: null },
  { name: "the officer note is unavailable", kind: "application_officer_note", jobKey: "unrelated-key", payload: `{"application_id":${APPLICATION_ROW_ID}}`, attempts: 1, thread: REVIEW_THREAD_ID },
]) {
  test(`recovery fails an invalid child post when ${scenario.name}, and keeps a fresh running job`, async () => {
    const { database, d1 } = openMigratedDatabase();
    seedApplication(database, scenario.thread);
    const env = envFor(d1);
    const transport: typeof fetch = async () => new Response("unexpected Discord request", { status: 500 });
    const now = "2026-09-15T00:00:00Z";

    for (const [id, state, updatedAt] of [["stale-job", "enqueued", "2026-09-01T00:00:00Z"], ["fresh-job", "running", now]] as const) {
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, id === "stale-job" ? scenario.jobKey : `${scenario.jobKey}:fresh`, scenario.kind, scenario.payload, state, scenario.attempts, updatedAt, updatedAt);
    }

    await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now));
    assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'stale-job'").get()?.["state"], "failed");
    assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'fresh-job'").get()?.["state"], "running");
    database.close();
  });
}

test("an earlier reply does not answer a question that was posted after it", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare(`INSERT INTO application_questions (id, application_id, job_key, asked_by, question, message_id, asked_at)
    VALUES (1, 1, 'ask-first', ?, 'First?', '700000000000000100', '2026-09-15T00:00:00Z'),
      (2, 1, 'ask-second', ?, 'Second?', '700000000000000120', '2026-09-15T00:02:00Z')`).run(REVIEWER_A, REVIEWER_A);
  const replies = [{ id: "700000000000000110", author: { id: APPLICANT_ID }, content: "First answer." }];

  const transport: typeof fetch = async input => {
    const after = new URL(String(input)).searchParams.get("after");

    return Response.json(after === null ? [] : replies.filter(reply => BigInt(reply.id) > BigInt(after)));
  };

  const poll = (at: string) => run(d1, maintainApplicantAnswers(envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), at));
  const answers = () => database.prepare("SELECT answer FROM application_questions ORDER BY id").all().map(row => row["answer"]);

  await poll("2026-09-15T00:05:00Z");
  assert.deepEqual(answers(), ["First answer.", null]);
  replies.push({ id: "700000000000000130", author: { id: APPLICANT_ID }, content: "Second answer." });
  await poll("2026-09-15T00:10:00Z");
  assert.deepEqual(answers(), ["First answer.", "Second answer."]);
  database.close();
});

test("a failed application file job does not leave an archive that cannot be retried", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET status = 'declined'").run();
  database.exec("CREATE TRIGGER block_file_job BEFORE INSERT ON jobs WHEN NEW.kind = 'application_file' BEGIN SELECT RAISE(ABORT, 'synthetic job failure'); END;");
  const env = envFor(d1);
  const archiveId = await createApplicationComponentId("archive", APPLICATION_ROW_ID, FORM_SECRET);

  const archive = async (): Promise<void> => {
    const deferred: Promise<unknown>[] = [];
    await runPrepared(env, prepareApplicationComponent(componentPayload(archiveId, REVIEWER_A, 3), env,
      { waitUntil(task) { deferred.push(task); } }, withDiscordGlobalLimit(discordTransport([]), createDiscordGlobalLimit())));
    await Promise.all(deferred);
  };

  await archive();
  database.exec("DROP TRIGGER block_file_job");
  await archive();

  assert.notEqual(database.prepare("SELECT archived_at FROM applications").get()?.["archived_at"], null);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE job_key = 'application:1:file' AND kind = 'application_file'").get()?.["n"], 1);
  database.close();
});

test("a failed active-thread lookup after a lost creation response does not create a duplicate applicant thread", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedApplication(database);
  const created = await createApplyJob(d1, "job-apply-lost-thread");
  let threadCreates = 0;
  let activeLookups = 0;
  const activePaths: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v10/u, "");
    const method = init?.method ?? "GET";

    if (method === "POST" && path === `/channels/${APPLY_CHANNEL_ID}/threads`) {
      threadCreates += 1;

      if (threadCreates === 1) {
        throw new Error("connection dropped after create");
      }

      return Response.json({ id: "600000000000000099" });
    }

    if (method === "GET" && path.endsWith("/threads/active")) {
      activeLookups += 1;
      activePaths.push(path);

      if (activeLookups === 1) {
        return new Response("service unavailable", { status: 503 });
      }

      return Response.json({
        threads: [
          { id: "600000000000000088", parent_id: APPLICATIONS_CHANNEL_ID, name: "Applicant" },
          { id: THREAD_ID, parent_id: APPLY_CHANNEL_ID, name: "Applicant" },
        ],
      });
    }

    return discordTransport([])(input, init);
  };

  const limited = withDiscordGlobalLimit(transport, createDiscordGlobalLimit());

  await assert.rejects(() => run(d1, processApplicationJob(created, envFor(d1), limited)));
  database.prepare("UPDATE jobs SET created_at = '2019-01-01T00:00:00Z', updated_at = '2026-09-17T00:00:00Z'").run();

  await assert.rejects(() => run(d1, processApplicationJob(created, envFor(d1), limited)));
  assert.equal(threadCreates, 1);
  database.prepare("UPDATE jobs SET updated_at = '2026-09-17T00:00:00Z'").run();

  await run(d1, processApplicationJob(created, envFor(d1), limited));

  assert.equal(threadCreates, 1);
  assert.deepEqual(activePaths, [`/guilds/${GUILD_ID}/threads/active`, `/guilds/${GUILD_ID}/threads/active`]);
  const stored = await run(d1, getApplication({ member_id: "application-jobs" }, { id: APPLICATION_ROW_ID }));
  assert.equal(stored?.thread_id, THREAD_ID);
});

test("applicant answer polling starts at the lowest question message ID and paginates past 50 staff messages", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET review_thread_id = ? WHERE id = ?").run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  database.prepare(`INSERT INTO application_questions (id, application_id, job_key, asked_by, question, message_id, asked_at)
    VALUES (1, 1, 'ask-higher-id', ?, 'First asked, higher ID?', '700000000000000200', '2026-09-15T00:00:00Z'),
      (2, 1, 'ask-lower-id', ?, 'Second asked, lower ID?', '700000000000000100', '2026-09-15T00:01:00Z')`).run(REVIEWER_A, REVIEWER_A);

  const threadMessages = [
    ...Array.from({ length: 50 }, (_, index) => ({
      id: String(700000000000000201n + BigInt(index)),
      author: { id: REVIEWER_A },
      content: `Staff note ${index + 1}`,
    })),
    {
      id: "700000000000000251",
      author: { id: APPLICANT_ID },
      content: "Both answered here.",
    },
  ];

  const requestedAfter: string[] = [];
  const reviewPosts: unknown[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v10/u, "");
    const method = init?.method ?? "GET";

    if (method === "GET" && path === `/channels/${THREAD_ID}/messages`) {
      const after = url.searchParams.get("after") ?? "0";
      const limit = Number(url.searchParams.get("limit") ?? "50");
      requestedAfter.push(after);
      const slice = threadMessages.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit).reverse();

      return Response.json(slice);
    }

    if (method === "POST" && path === `/channels/${REVIEW_THREAD_ID}/messages`) {
      reviewPosts.push(init?.body === undefined ? null : JSON.parse(decodeString(init.body)));

      return Response.json({ id: "700000000000000900", channel_id: REVIEW_THREAD_ID });
    }

    if (method === "GET" && path === `/channels/${REVIEW_THREAD_ID}/messages`) {
      return Response.json([]);
    }

    throw new Error(`Unexpected Discord request: ${method} ${path}`);
  };

  await run(d1, maintainApplicantAnswers(envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-15T00:05:00Z"));

  assert.equal(requestedAfter[0], "700000000000000100");
  assert.ok(requestedAfter.length >= 2);
  const answers = database.prepare("SELECT answer FROM application_questions ORDER BY id").all().map(row => row["answer"]);
  assert.deepEqual(answers, ["Both answered here.", "Both answered here."]);
  assert.equal(reviewPosts.length, 1);
});

test("cleanup deletes a thread from its job receipt even when application thread_id is null", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedApplication(database, null);
  database.prepare("UPDATE applications SET status = 'declined', decided_at = '2025-01-01T00:00:00Z', card_id = NULL, review_thread_id = NULL WHERE id = ?").run(APPLICATION_ROW_ID);
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at, finished_at)
    VALUES ('thread-receipt', 'application:1:thread', 'application_thread', '{"application_id":1}', 'done', 1, ?, '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z')
  `).run(`${APPLY_CHANNEL_ID}:${THREAD_ID}`);

  const cleanupJob = await createJobRow(d1, "cleanup-partial-thread", "application_cleanup", { application_id: APPLICATION_ROW_ID }, "application:1:cleanup", "2026-09-18T00:00:00Z");
  const deletedPaths: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v10/u, "");
    const method = init?.method ?? "GET";

    if (method === "DELETE") {
      deletedPaths.push(path);

      return path === `/channels/${THREAD_ID}` ? new Response(null, { status: 204 }) : new Response(null, { status: 404 });
    }

    throw new Error(`Unexpected Discord request: ${method} ${path}`);
  };

  await run(d1, processApplicationJob(cleanupJob, envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.ok(deletedPaths.includes(`/channels/${THREAD_ID}`));
  assert.equal(deletedPaths.includes(`/channels/${APPLY_CHANNEL_ID}/messages/${THREAD_ID}`), false);
  const remaining = decodeCountRow(database.prepare("SELECT COUNT(*) AS n FROM applications WHERE id = ?").get(APPLICATION_ROW_ID));
  assert.equal(remaining.n, 0);
});

test("queued ask jobs skip decided or archived applications unless a post receipt already exists", async t => {
  for (const state of ["decided", "archived"] as const) {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedApplication(database, THREAD_ID);
    const askJob = await createJobRow(d1, `ask-${state}`, "application_ask", { application_id: APPLICATION_ROW_ID, message: "Any logs?", asked_by: REVIEWER_A }, `application:1:ask:${state}`);

    if (state === "decided") {
      database.prepare("UPDATE applications SET status = 'declined', decided_at = '2026-09-18T00:00:00Z' WHERE id = ?").run(APPLICATION_ROW_ID);
    } else {
      database.prepare("UPDATE applications SET archived_at = '2026-09-18T00:00:00Z' WHERE id = ?").run(APPLICATION_ROW_ID);
    }

    const calls: CapturedCall[] = [];
    await run(d1, processApplicationJob(askJob, envFor(d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit())));

    assert.equal(calls.some(call => call.method === "POST" && call.path === `/channels/${THREAD_ID}/messages`), false);
    const count = decodeCountRow(database.prepare("SELECT COUNT(*) AS n FROM application_questions WHERE application_id = ?").get(APPLICATION_ROW_ID));
    assert.equal(count.n, 0);
  }

  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET status = 'declined', decided_at = '2026-09-18T00:00:00Z' WHERE id = ?").run(APPLICATION_ROW_ID);
  const askJob = await createJobRow(d1, "ask-recover", "application_ask", { application_id: APPLICATION_ROW_ID, message: "Already posted?", asked_by: REVIEWER_A }, "application:1:ask:recover");
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
    VALUES ('ask-recover-post', 'application:1:ask:recover:post', 'application_ask_post', '{"application_id":1}', 'posting', 1, ?, '2026-09-18T00:00:00Z', '2026-09-17T00:00:00Z')
  `).run(`${THREAD_ID}:${THREAD_MESSAGE_ID}`);

  const calls: CapturedCall[] = [];
  await run(d1, processApplicationJob(askJob, envFor(d1), withDiscordGlobalLimit(discordTransport(calls), createDiscordGlobalLimit())));

  assert.equal(calls.some(call => call.method === "POST" && call.path === `/channels/${THREAD_ID}/messages`), false);
  const postState = decodeStateRow(database.prepare("SELECT state FROM jobs WHERE id = 'ask-recover-post'").get());
  assert.equal(postState.state, "done");
  const questionRow = database.prepare("SELECT message_id FROM application_questions WHERE job_key = 'application:1:ask:recover'").get();
  assert.equal(questionRow?.["message_id"], THREAD_MESSAGE_ID);
});

test("private thread retry skips threads assigned to another applicant and recovers archived private threads", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedApplication(database, THREAD_ID);
  database.prepare(`
    INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, summary, review_thread_id)
    SELECT 2, '333333333333333333', 'applicant2', json_set(answers, '$.character', 'Nix Daemon'), followup, followup_source, posting_version, 'open', '2026-09-17T00:00:00Z', 'Summary', '700000000000000202'
    FROM applications WHERE id = 1
  `).run();
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('thread-2', 'application:2:thread', 'application_thread', '{"application_id":2}', 'posting', 1, '2019-01-01T00:00:00Z', '2019-01-01T00:00:00Z')
  `).run();

  const archivedThreadId = "700000000000000999";
  const calls: CapturedCall[] = [];
  const baseTransport = discordTransport(calls);

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v10/u, "");
    const method = init?.method ?? "GET";

    if (method === "GET" && path === `/guilds/${GUILD_ID}/members/333333333333333333`) {
      calls.push({ path, method, body: undefined });

      return new Response(null, { status: 204 });
    }

    if (method === "GET" && path === `/guilds/${GUILD_ID}/threads/active`) {
      calls.push({ path, method, body: undefined });

      return Response.json({ threads: [{ id: THREAD_ID, name: "Nix Daemon", parent_id: APPLY_CHANNEL_ID }] });
    }

    if (method === "GET" && path === `/channels/${APPLY_CHANNEL_ID}/threads/archived/private`) {
      calls.push({ path, method, body: undefined });

      return Response.json({ threads: [{ id: archivedThreadId, name: "Nix Daemon", parent_id: APPLY_CHANNEL_ID }] });
    }

    if (method === "PUT" && path.startsWith(`/channels/${archivedThreadId}/thread-members/`)) {
      calls.push({ path, method, body: undefined });

      return new Response(null, { status: 204 });
    }

    if (method === "POST" && path === `/channels/${archivedThreadId}/messages`) {
      calls.push({ path, method, body: undefined });

      return Response.json({ id: THREAD_MESSAGE_ID, channel_id: archivedThreadId });
    }

    return baseTransport(input, init);
  };

  const applyJob = await createJobRow(d1, "apply-2", "apply_created", { application_id: 2 }, "apply_created:2");
  await run(d1, processApplicationJob(applyJob, envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.equal(calls.some(call => call.method === "POST" && call.path === `/channels/${APPLY_CHANNEL_ID}/threads`), false, "archived private thread is recovered without creating a duplicate");
  assert.equal(calls.some(call => call.method === "PUT" && call.path.startsWith(`/channels/${THREAD_ID}/thread-members/`)), false, "never adds applicant 2 to applicant 1's private thread");
  assert.equal(calls.some(call => call.method === "PUT" && call.path === `/channels/${archivedThreadId}/thread-members/333333333333333333`), true);
  const stored = database.prepare("SELECT thread_id FROM applications WHERE id = 2").get();
  assert.equal(stored?.["thread_id"], archivedThreadId);
});

test("answer polling persists its scan cursor across ticks past 1,000 staff messages", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedApplication(database, THREAD_ID);
  database.prepare("UPDATE applications SET review_thread_id = ? WHERE id = ?").run(REVIEW_THREAD_ID, APPLICATION_ROW_ID);
  database.prepare(`
    INSERT INTO application_questions (id, application_id, job_key, asked_by, question, asked_at, message_id)
    VALUES (1, ?, 'ask:1', ?, 'Can you make Tuesdays?', '2026-09-17T00:00:00Z', '700000000000000100')
  `).run(APPLICATION_ROW_ID, REVIEWER_A);

  const requestedAfter: string[] = [];
  const baseId = 700000000000000100n;
  const staffCount = 1_005;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v10/u, "");
    const method = init?.method ?? "GET";

    if (method === "GET" && path === `/channels/${THREAD_ID}/messages`) {
      const after = BigInt(url.searchParams.get("after") ?? "0");
      requestedAfter.push(after.toString());
      const startIndex = Number(after - baseId);
      const batch: Array<{ id: string; content: string; author: { id: string } }> = [];

      for (let idx = startIndex + 1; idx <= staffCount && batch.length < 50; idx += 1) {
        batch.push({ id: (baseId + BigInt(idx)).toString(), content: `staff ${idx}`, author: { id: REVIEWER_A } });
      }

      if (batch.length < 50 && startIndex + batch.length >= staffCount) {
        batch.push({ id: (baseId + BigInt(staffCount + 1)).toString(), content: "Yes, Tuesdays work!", author: { id: APPLICANT_ID } });
      }

      return Response.json(batch);
    }

    if (method === "POST" && path.endsWith("/messages")) {
      return Response.json({ id: THREAD_MESSAGE_ID });
    }

    return Response.json([]);
  };

  await run(d1, runApplicationMaintenance(envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-18T00:00:00Z"));
  const afterFirstTick = database.prepare("SELECT answer, last_scanned_message_id FROM application_questions WHERE id = 1").get();
  assert.equal(afterFirstTick?.["answer"], null);
  assert.equal(afterFirstTick?.["last_scanned_message_id"], (baseId + 1_000n).toString());

  await run(d1, runApplicationMaintenance(envFor(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-09-18T00:05:00Z"));
  const afterSecondTick = database.prepare("SELECT answer FROM application_questions WHERE id = 1").get();
  assert.equal(afterSecondTick?.["answer"], "Yes, Tuesdays work!");
  assert.ok(requestedAfter.includes((baseId + 1_000n).toString()));
});
