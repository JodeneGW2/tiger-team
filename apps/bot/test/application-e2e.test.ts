import assert from "node:assert/strict";
import { answers, runApplicationComponent } from "./application-fixture.ts";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import {
  acceptanceSchema,
  FALLBACK_FOLLOWUP,
  POSTING_VERSION,
  type Acceptance,
} from "@tiger/core/application";
import * as Effect from "effect/Effect";
import { KNOWN_DUTIES } from "@tiger/core/duties";
import { decideApplication, getApplication, getDraft, saveDraft, saveHumanReview, setAcceptanceSpec } from "../src/domain/application.ts";
import type { ApplicationRecord } from "../src/stores/application-store.ts";
import { type JobRecord, JobsStore } from "../src/stores/jobs-store.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { dutyLabel } from "../src/labels.ts";
import { runMemberRoleSync } from "../src/member-role-sync.ts";
import { CLASS_IDS, RAID_IDS, MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { openMigratedDatabase, selectRow } from "../../../packages/core/test/data-test-adapter.ts";
import { prepareApplicationRequest, type ApplicationEnv } from "../src/application.ts";
import {
  applicationComponentSchema,
  createApplicationComponentId,
  prepareApplicationComponent,
  processApplicationJob,
  runApplicationMaintenance,
  type ApplicationComponent,
  type ApplicationJobEnv,
} from "../src/application-jobs.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { botOperationLayer } from "../src/operation-layer.ts";
import { run, withDeferredTestLayer, type WithDb, runPrepared, runWithStores } from "./run-effect.ts";

const ORIGIN = "https://tiger.example.test";

const FORM_SECRET = "non-hex production-style secret!!";

const BOT_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const APPLICATIONS_CHANNEL_ID = "400000000000000001";

const APPLY_CHANNEL_ID = "400000000000000002";

const TRIAL_ROLE_ID = "400000000000000003";

const APPLICANT_ID = "500000000000000001";

const REVIEWER_A = "600000000000000001";

const REVIEWER_B = "600000000000000002";

const OUTSIDER = "600000000000000003";

const PRIVATE_THREAD_ID = "700000000000000001";

const CARD_ID = "700000000000000002";

const DM_CHANNEL_ID = "700000000000000003";

const DM_MESSAGE_ID = "700000000000000004";

const PRIVATE_MESSAGE_ID = "700000000000000005";

const DECISION_MESSAGE_ID = "700000000000000006";

const APPLICATION_START = "2026-09-14T18:00:00.000Z";

interface CapturedCall {
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
}

interface StoredMessage {
  readonly id: string;
  readonly channelId: string;
  readonly payload: StoredPayload;
}

interface ThreadResource {
  readonly id: string;
  readonly parentId: string;
  readonly name: string;
  readonly members: Set<string>;
}

interface DiscordFailureOptions {
  readonly memberPresent?: boolean;
  readonly memberStatus?: number | undefined;
  readonly permissionStatus?: number | undefined;
  readonly dmCode?: number | undefined;
  readonly dmSendCode?: number | undefined;
  readonly roleStatus?: number | undefined;
  readonly queueFails?: boolean;
  readonly oauthFailure?: "identity";
}

const componentResponseSchema = looseStruct({
  type: Schema.Finite,
  data: Schema.optional(looseStruct({
    content: Schema.optional(Schema.String),
    flags: Schema.optional(Schema.Finite),
    custom_id: Schema.optional(Schema.String),
    embeds: Schema.optional(Schema.Array(looseStruct({
      title: Schema.optional(Schema.String),
      description: Schema.optional(Schema.String),
      fields: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }))),
    }))),
    components: Schema.optional(Schema.Array(looseStruct({
      type: Schema.Finite,
      components: Schema.optional(Schema.Array(looseStruct({
        type: Schema.Finite,
        custom_id: Schema.optional(Schema.String),
        value: Schema.optional(Schema.String),
        label: Schema.optional(Schema.String),
      }))),
      component: Schema.optional(Schema.Struct({ type: Schema.Finite, custom_id: Schema.optional(Schema.String), options: Schema.optional(Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String, default: Schema.Boolean }))) })),
    }))),
  })),
});

const decodeComponentResponse = Schema.decodeUnknownSync(componentResponseSchema);

const decodeApplicationComponent = Schema.decodeUnknownSync(applicationComponentSchema);

const numericIdRow = Schema.Struct({ id: Schema.Finite });

const stringIdRow = Schema.Struct({ id: Schema.String });

const joinTimesRow = Schema.Struct({ join_deadline_at: Schema.String, next_join_check_at: Schema.String });

const unclaimedRow = Schema.Struct({ unclaimed_at: Schema.String });

const decodeMainCharacter = Schema.decodeUnknownSync(Schema.Struct({ class: Schema.String, role: Schema.String }));

type ComponentResponse = typeof componentResponseSchema.Type;

interface DiscordState extends DiscordFailureOptions {
  readonly calls: CapturedCall[];
  readonly messages: Map<string, StoredMessage[]>;
  readonly threads: Map<string, ThreadResource>;
  readonly roleGrants: Set<string>;
  readonly deleted: string[];
  identityCalls: number;
  queueFails: boolean;
  memberPresent: boolean;
  memberStatus: number | undefined;
  permissionStatus: number | undefined;
}

interface Browser {
  cookie(): string;
  token(): string;
  request(path: string, init?: RequestInit): Promise<Response>;
}

interface Fixture {
  readonly database: DatabaseSync;
  readonly d1: D1Database;
  readonly env: WithDb<ApplicationEnv & ApplicationJobEnv>;
  readonly state: DiscordState;
  readonly client: () => Browser;
  readonly completeDraft: (browser: Browser) => Promise<void>;
  readonly authorize: (browser: Browser) => Promise<string>;
  readonly submit: (browser: Browser) => Promise<Response>;
  readonly settle: () => Promise<void>;
  readonly application: () => Promise<ApplicationRecord | null>;
  readonly job: (kind: string) => Promise<JobRecord>;
}

const storedPayloadSchema = looseStruct({
  content: Schema.optional(Schema.String),
  flags: Schema.optional(Schema.Finite),
  embeds: Schema.optional(Schema.Array(looseStruct({
    title: Schema.optional(Schema.String),
    description: Schema.optional(Schema.String),
    fields: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }))),
    footer: Schema.optional(Schema.Struct({ text: Schema.String })),
  }))),
  components: Schema.optional(Schema.Array(Schema.Unknown)),
});

const decodeStoredPayload = Schema.decodeUnknownSync(storedPayloadSchema);

type StoredPayload = typeof storedPayloadSchema.Type;

function bodyObject(init: RequestInit | undefined): StoredPayload | undefined {
  if (init?.body === undefined) return undefined;

  if (init.body instanceof URLSearchParams) {
    return decodeStoredPayload(Object.fromEntries(init.body.entries()));
  }

  return decodeStoredPayload(JSON.parse(String(init.body)));
}

function createDiscordState(options: DiscordFailureOptions = {}): DiscordState {
  return {
    ...options,
    calls: [],
    messages: new Map(),
    threads: new Map(),
    roleGrants: new Set(),
    deleted: [],
    identityCalls: 0,
    queueFails: options.queueFails ?? false,
    memberPresent: options.memberPresent ?? true,
    memberStatus: options.memberStatus,
    permissionStatus: options.permissionStatus,
  };
}

function messagesIn(state: DiscordState, channelId: string): readonly StoredMessage[] {
  return state.messages.get(channelId) ?? [];
}

function responseError(status: number, code = status): Response {
  return new Response(JSON.stringify({ code }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function addMessage(state: DiscordState, channelId: string, id: string, payload: StoredPayload): StoredMessage {
  const message = { id, channelId, payload };
  const current = state.messages.get(channelId) ?? [];
  current.push(message);
  state.messages.set(channelId, current);

  return message;
}

function syntheticDiscordTransport(state: DiscordState): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v10/u, "");
    const method = init?.method ?? "GET";
    const body = bodyObject(init);
    state.calls.push({ path: `${path}${url.search}`, method, body });

    if (path === "/oauth2/token" && method === "POST") {

      return Response.json({ access_token: "synthetic-access-token", token_type: "Bearer" });
    }

    if (path === "/users/@me" && method === "GET") {
      state.identityCalls += 1;

      if (state.oauthFailure === "identity") return responseError(403, 20013);

      return Response.json({ id: APPLICANT_ID, username: "synthetic-applicant", global_name: "Synthetic Applicant" });
    }

    if (path === `/guilds/${GUILD_ID}/members/${APPLICANT_ID}` && method === "GET") {
      if (state.memberStatus !== undefined) return responseError(state.memberStatus, 20028);

      return state.memberPresent ? Response.json({ roles: [...state.roleGrants].flatMap(value => value.startsWith(`${APPLICANT_ID}:`) ? [value.split(":")[1]] : []) }) : responseError(404, 10007);
    }

    if (method === "PUT" && path.startsWith(`/channels/${PRIVATE_THREAD_ID}/thread-members/`)) {
      if (state.permissionStatus !== undefined) return responseError(state.permissionStatus, 50013);
      const memberId = path.slice(`/channels/${PRIVATE_THREAD_ID}/thread-members/`.length);
      const thread = state.threads.get(PRIVATE_THREAD_ID);
      thread?.members.add(memberId);

      return new Response(null, { status: 204 });
    }

    if (method === "POST" && path === `/channels/${APPLY_CHANNEL_ID}/threads`) {
      state.threads.set(PRIVATE_THREAD_ID, {
        id: PRIVATE_THREAD_ID,
        parentId: APPLY_CHANNEL_ID,
        name: String(body?.name ?? "Application"),
        members: new Set(),
      });

      return Response.json({ id: PRIVATE_THREAD_ID, channel_id: APPLY_CHANNEL_ID });
    }

    if (method === "POST" && path === `/channels/${APPLICATIONS_CHANNEL_ID}/messages/${CARD_ID}/threads`) {
      state.threads.set(CARD_ID, {
        id: CARD_ID,
        parentId: APPLICATIONS_CHANNEL_ID,
        name: String(body?.name ?? "Application review"),
        members: new Set(),
      });

      return Response.json({ id: CARD_ID, channel_id: APPLICATIONS_CHANNEL_ID });
    }

    if (method === "GET" && path === `/channels/${CARD_ID}`) {
      return state.threads.has(CARD_ID)
        ? Response.json({ id: CARD_ID, channel_id: APPLICATIONS_CHANNEL_ID })
        : responseError(404, 10003);
    }

    if (method === "GET" && path === `/guilds/${GUILD_ID}/threads/active`) {
      const thread = state.threads.get(PRIVATE_THREAD_ID);

      return Response.json({ threads: thread === undefined ? [] : [{ id: thread.id, parent_id: APPLY_CHANNEL_ID, name: thread.name }] });
    }

    if (method === "GET" && path.endsWith("/messages")) {
      const channelId = path.slice("/channels/".length, -"/messages".length);

      return Response.json(messagesIn(state, channelId).map(message => ({
        id: message.id,
        channel_id: message.channelId,
        embeds: message.payload.embeds ?? [],
      })));
    }

    const edit = /^\/channels\/(\d+)\/messages\/(\d+)$/u.exec(path);

    if (method === "PATCH" && edit && (edit[1] === APPLICATIONS_CHANNEL_ID || edit[1] === CARD_ID)) {
      const message = messagesIn(state, edit[1]).find(item => item.id === edit[2]);

      if (message === undefined) return responseError(404, 10008);

      Object.assign(message.payload, body ?? {});

      return Response.json({ id: message.id, channel_id: message.channelId });
    }

    if (method === "POST" && path === `/channels/${APPLICATIONS_CHANNEL_ID}/messages`) {
      const message = addMessage(state, APPLICATIONS_CHANNEL_ID, CARD_ID, body ?? {});

      return Response.json({ id: message.id, channel_id: message.channelId, embeds: body?.embeds ?? [] });
    }

    if (method === "POST" && path === `/channels/${PRIVATE_THREAD_ID}/messages`) {
      const existing = messagesIn(state, PRIVATE_THREAD_ID);
      const id = existing.length === 0 ? PRIVATE_MESSAGE_ID : DECISION_MESSAGE_ID;
      const message = addMessage(state, PRIVATE_THREAD_ID, id, body ?? {});

      return Response.json({ id: message.id, channel_id: message.channelId, embeds: body?.embeds ?? [] });
    }

    if (method === "POST" && path === "/users/@me/channels") {
      if (state.dmCode !== undefined) return responseError(403, state.dmCode);

      return Response.json({ id: DM_CHANNEL_ID });
    }

    if (method === "POST" && path === `/channels/${DM_CHANNEL_ID}/messages`) {
      if (state.dmSendCode !== undefined) return responseError(403, state.dmSendCode);

      const message = addMessage(state, DM_CHANNEL_ID, DM_MESSAGE_ID, body ?? {});

      return Response.json({ id: message.id, channel_id: message.channelId, embeds: body?.embeds ?? [] });
    }

    if (method === "POST" && path === `/channels/${CARD_ID}/messages`) {
      const message = addMessage(state, CARD_ID, String(900000000000000000n + BigInt(state.calls.length)), body ?? {});

      return Response.json({ id: message.id, channel_id: message.channelId, embeds: body?.embeds ?? [] });
    }

    if ((method === "PUT" || method === "DELETE") && path.startsWith(`/guilds/${GUILD_ID}/members/${APPLICANT_ID}/roles/`)) {
      const role = path.split("/").at(-1);

      if (method === "PUT") state.roleGrants.add(`${APPLICANT_ID}:${role}`);
      else state.roleGrants.delete(`${APPLICANT_ID}:${role}`);

      return new Response(null, { status: 204 });
    }

    if (method === "PATCH" && path.startsWith(`/webhooks/${BOT_ID}/`)) {
      return Response.json({});
    }

    if (method === "DELETE" && path.startsWith("/channels/")) {
      state.deleted.push(path);
      const segments = path.split("/").filter(Boolean);

      if (segments.length === 2) {
        state.threads.delete(segments[1] ?? "");
      } else if (segments.length === 4) {
        const channelId = segments[1] ?? "";
        const messageId = segments[3] ?? "";
        const current = state.messages.get(channelId) ?? [];
        state.messages.set(channelId, current.filter(message => message.id !== messageId));
      }

      return new Response(null, { status: 204 });
    }

    throw new Error(`Unexpected synthetic Discord request: ${method} ${path}`);
  };
}

function seedStaff(database: Fixture["database"]): void {
  database.prepare(`
    INSERT INTO members (id, display_name, rank, duties, joined_at)
    VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)
  `).run(
    REVIEWER_A,
    "Reviewer A",
    "officer",
    '["recruitment"]',
    APPLICATION_START,
    REVIEWER_B,
    "Reviewer B",
    "officer",
    '["recruitment"]',
    APPLICATION_START,
    OUTSIDER,
    "Regular member",
    "member",
    "[]",
    APPLICATION_START,
  );
}

function fixture(t: TestContext, options: DiscordFailureOptions = {}): Fixture {
  const { database, d1 } = openMigratedDatabase();

  const state = createDiscordState(options);
  const pending: Promise<void>[] = [];
  const cached = new Map<string, Response>();
  let nowMs = Date.parse(APPLICATION_START);

  seedStaff(database);

  const env: WithDb<ApplicationEnv & ApplicationJobEnv> = {
    DB: d1,
    FORM_SECRET,
    DISCORD_APPLICATION_ID: BOT_ID,
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_INVITE_URL: "https://discord.gg/synthetic-invite",
    AI_GATEWAY_NAME: "test-gateway",
    PUBLIC_SITE_ORIGIN: ORIGIN,
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_APPLICATIONS_CHANNEL_ID: APPLICATIONS_CHANNEL_ID,
    DISCORD_APPLY_CHANNEL_ID: APPLY_CHANNEL_ID,
    DISCORD_TRIAL_ROLE_ID: TRIAL_ROLE_ID,
    JOBS: {
      async send(): Promise<void> {
        if (state.queueFails) throw new Error("synthetic queue outage");
      },
    },
  };

  const cache = {
    async match(request: Request): Promise<Response | undefined> {
      return cached.get(request.url)?.clone();
    },
    async put(request: Request, response: Response): Promise<void> {
      cached.set(request.url, response.clone());
    },
  };

  const transport = syntheticDiscordTransport(state);

  const context = {
    waitUntil(task: Promise<void>): void {
      pending.push(task);
    },
  };

  function client(): Browser {
    const cookies = new Map<string, string>();

    return {
      cookie(): string {
        return [...cookies].map(([key, value]) => `${key}=${value}`).join("; ");
      },
      token(): string {
        const token = cookies.get("tt_draft");
        assert.ok(token);

        return token;
      },
      async request(path: string, init: RequestInit = {}): Promise<Response> {
        const headers = new Headers(init.headers);

        if (!headers.has("Cookie")) headers.set("Cookie", this.cookie());

        if (init.method === "POST" && !headers.has("Origin")) headers.set("Origin", ORIGIN);

        const response = await withDeferredTestLayer(
          () => botOperationLayer(env),
          context,
          async (active, scopedContext) => runWithStores(active, await prepareApplicationRequest(
            new Request(new URL(path, ORIGIN), { ...init, headers }),
            env,
            scopedContext,
            cache,
            transport,
            () => new Date(nowMs),
          )),
        );

        for (const cookie of response.headers.getSetCookie()) {
          const field = cookie.split(";", 1)[0] ?? "";
          const separator = field.indexOf("=");
          const name = field.slice(0, separator);
          const value = field.slice(separator + 1);

          if (value.length > 0) cookies.set(name, value);
          else cookies.delete(name);
        }

        return response;
      },
    };
  }

  async function completeDraft(browser: Browser): Promise<void> {
    const started = await browser.request("/apply");
    assert.equal(started.status, 303);
    const token = browser.token();
    const draft = await run(d1, getDraft({ member_id: token }, { token, now: new Date(nowMs).toISOString() }));
    assert.ok(draft);

    const saved = await run(d1, saveDraft({ member_id: token }, {
      draft: {
        ...draft,
        answers: answers(),
        followup: FALLBACK_FOLLOWUP,
        followup_source: "fallback",
        history_rev: 1,
        posting_version: POSTING_VERSION,
      },
      expectedRevision: draft.revision,
      now: new Date(nowMs).toISOString(),
    }));

    assert.ok(saved);
  }

  async function form(browser: Browser, path: string): Promise<URLSearchParams> {
    const response = await browser.request(path);
    assert.equal(response.status, 200);
    const html = await response.text();
    const fields = new URLSearchParams();

    for (const input of html.matchAll(/<input\b[^>]*>/gu)) {
      const name = /\bname="([^"]*)"/u.exec(input[0])?.[1];
      const value = /\bvalue="([^"]*)"/u.exec(input[0])?.[1];

      if ((name === "_csrf" || name === "_revision") && value !== undefined) fields.set(name, value);
    }

    assert.ok(fields.get("_csrf"));
    assert.ok(fields.get("_revision"));

    return fields;
  }

  async function postForm(browser: Browser, path: string, values: Record<string, string>): Promise<Response> {
    const fields = await form(browser, path);

    for (const [key, value] of Object.entries(values)) fields.set(key, value);

    return browser.request(path, { method: "POST", body: fields });
  }

  async function authorize(browser: Browser): Promise<string> {
    const response = await postForm(browser, "/apply/review", {
      confirm: "yes",
      loot_policy: "yes",
      addon: "yes",
      consent: "yes",
      action: "continue",
    });

    assert.equal(response.status, 303);
    const location = response.headers.get("Location");
    assert.ok(location);
    const authorization = new URL(location);
    const stateParam = authorization.searchParams.get("state");
    assert.ok(stateParam);

    return stateParam;
  }

  async function submit(browser: Browser): Promise<Response> {
    await completeDraft(browser);
    const stateParam = await authorize(browser);
    const response = await browser.request(`/apply/callback?state=${encodeURIComponent(stateParam)}&code=synthetic-code`);
    await settle();

    return response;
  }

  async function settle(): Promise<void> {
    const tasks = pending.splice(0);
    await Promise.all(tasks);
  }

  async function application() {
    const row = selectRow(database, "SELECT id FROM applications ORDER BY id DESC LIMIT 1", [], numericIdRow);

    if (row === undefined) return null;

    return run(d1, getApplication({ member_id: "application-e2e" }, { id: row.id }));
  }

  async function job(kind: string): Promise<JobRecord> {
    const row = selectRow(database, "SELECT id FROM jobs WHERE kind = ? ORDER BY created_at DESC, id DESC LIMIT 1", [kind], stringIdRow);
    assert.ok(row, `expected ${kind} job`);
    const result = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "application-e2e" }, { id: row.id })));
    assert.ok(result);

    return result;
  }

  const result: Fixture = {
    database,
    d1,
    env,
    state,
    client,
    completeDraft,
    authorize,
    submit,
    settle,
    application,
    job,
  };

  t.after(async () => {
    await settle();
    database.close();
  });

  return result;
}

function componentPayload(
  customId: string,
  actor: string,
  type: 3 | 5,
  channelId = CARD_ID,
  components?: readonly NonNullable<ApplicationComponent["data"]["components"]>[number][],
  message?: KeptMessage,
): ApplicationComponent {
  const interaction = {
    id: "700000000000000024",
    type,
    application_id: BOT_ID,
    guild_id: GUILD_ID,
    channel_id: channelId,
    token: "interaction-token",
    member: { user: { id: actor } },
    data: components === undefined ? { custom_id: customId } : { custom_id: customId, components },
  };

  if (message === undefined) return decodeApplicationComponent(interaction);

  return decodeApplicationComponent({ ...interaction, message });
}

function reviewSubmit(customId: string, actor: string, scores: string, reason: string): ApplicationComponent {
  return componentPayload(customId, actor, 5, CARD_ID, [
    { type: 1, components: [{ type: 4, custom_id: "scores", value: scores }] },
    { type: 1, components: [{ type: 4, custom_id: "reason", value: reason }] },
  ]);
}

function decisionSubmit(customId: string, actor: string, reason: string, message: string, acceptance?: Acceptance, founding?: "yes" | "no"): ApplicationComponent {
  return componentPayload(customId, actor, 5, CARD_ID, [
    ...(acceptance === undefined ? [] : [
      { type: 18 as const, component: { type: 3 as const, custom_id: "rank", values: [acceptance.rank] } },
      { type: 18 as const, component: { type: 3 as const, custom_id: "duty", values: [acceptance.duty ?? "none"] } },
    ]),
    ...(founding === undefined ? [] : [{ type: 18 as const, component: { type: 3 as const, custom_id: "founding", values: [founding] } }]),
    { type: 1, components: [{ type: 4, custom_id: "reason", value: reason }] },
    { type: 1, components: [{ type: 4, custom_id: "message", value: message }] },
  ]);
}

async function responseBody(response: Response): Promise<ComponentResponse> {
  return decodeComponentResponse(await response.json());
}

async function openedAcceptForm(setup: Fixture): Promise<string> {
  const button = await createApplicationComponentId("accept", 1, FORM_SECRET);
  const opened = await runPrepared(setup.env, prepareApplicationComponent(componentPayload(button, REVIEWER_A, 3), setup.env, { waitUntil() {} }, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit())));
  assert.ok(opened);
  const form = (await responseBody(opened)).data?.custom_id;
  assert.ok(form);

  return form;
}

interface KeptMessage {
  readonly flags?: number | undefined;
  readonly author: { readonly id: string };
  readonly embeds: readonly {
    readonly title?: string | undefined;
    readonly description?: string | undefined;
    readonly fields?: readonly { readonly name: string; readonly value: string }[] | undefined;
  }[];
}

function keptMessage(body: ComponentResponse): KeptMessage {
  const embed = body.data?.embeds?.[0];

  return {
    flags: body.data?.flags,
    author: { id: BOT_ID },
    embeds: [{
      title: embed?.title,
      description: embed?.description,
      fields: embed?.fields,
    }],
  };
}

async function process(fixtureValue: Fixture, kind: string): Promise<JobRecord> {
  const job = await fixtureValue.job(kind);
  await run(fixtureValue.env, processApplicationJob(job, fixtureValue.env, withDiscordGlobalLimit(syntheticDiscordTransport(fixtureValue.state), createDiscordGlobalLimit())));

  return job;
}

async function staleJobForRetry(fixtureValue: Fixture, job: JobRecord): Promise<void> {
  fixtureValue.database.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", job.id);
}

test("HTTP submission flows through one database, notification resources, review retry, and acceptance delivery", async t => {
  const setup = fixture(t, { memberPresent: true });
  const browser = setup.client();

  const submitted = await setup.submit(browser);
  assert.equal(submitted.headers.get("Location"), "/apply/sent");
  assert.equal(setup.state.identityCalls, 1);
  assert.deepEqual(setup.database.prepare("SELECT kind, state FROM jobs").all().map(row => ({ ...row })), [
    { kind: "apply_created", state: "enqueued" },
  ]);

  const beforeJobs = await setup.application();
  assert.ok(beforeJobs);
  assert.equal(beforeJobs.status, "open");
  assert.equal(beforeJobs.thread_id, null);
  assert.equal(beforeJobs.card_id, null);

  await process(setup, "apply_created");
  const delivered = await setup.application();
  assert.ok(delivered);
  assert.equal(delivered.status, "open");
  assert.equal(delivered.thread_id, PRIVATE_THREAD_ID);
  assert.equal(delivered.review_thread_id, CARD_ID);
  assert.equal(delivered.card_id, CARD_ID);
  assert.equal(delivered.applicant_mention_status, "sent");
  assert.equal(delivered.applicant_dm_status, "sent");
  assert.equal(delivered.human_review_count, 0);
  assert.deepEqual(setup.state.threads.get(PRIVATE_THREAD_ID)?.members, new Set([APPLICANT_ID, REVIEWER_A, REVIEWER_B]));
  assert.equal(messagesIn(setup.state, PRIVATE_THREAD_ID).length, 2);
  assert.match(String(messagesIn(setup.state, PRIVATE_THREAD_ID)[1]?.payload.content), /^Officers: the buttons for this application are in <#/u);
  assert.equal(messagesIn(setup.state, DM_CHANNEL_ID).length, 1);
  assert.match(String(messagesIn(setup.state, DM_CHANNEL_ID)[0]?.payload.content), new RegExp(`https://discord\\.com/channels/${GUILD_ID}/${PRIVATE_THREAD_ID}`, "u"));

  await process(setup, "summarize_application");
  const root = await setup.job("apply_created");
  assert.equal(root.state, "done");
  const summary = await setup.job("summarize_application");
  assert.equal(summary.state, "done");

  const reviewId = await createApplicationComponentId("review", 1, FORM_SECRET);

  const invalidReview = await runApplicationComponent(setup.env,
    reviewSubmit(reviewId, REVIEWER_A, "9 9 9", "The rationale must survive this correction."),
    { waitUntil() {} }, syntheticDiscordTransport(setup.state),
  );

  const retryBody = await responseBody(invalidReview);
  assert.equal(retryBody.type, 4);
  assert.equal(retryBody.data?.flags, 64);
  assert.equal(retryBody.data?.embeds?.[0]?.fields?.find(field => field.name === "Scores")?.value, "9 9 9");
  assert.equal(retryBody.data?.embeds?.[0]?.description, "The rationale must survive this correction.");
  const retryId = retryBody.data?.components?.[0]?.components?.[0]?.custom_id;
  assert.match(retryId ?? "", /^tiger-team:application:retry:1:/u);

  const reopened = await runApplicationComponent(setup.env,
    componentPayload(retryId ?? "", REVIEWER_A, 3, CARD_ID, undefined, keptMessage(retryBody)),
    { waitUntil() {} }, syntheticDiscordTransport(setup.state),
  );

  const reopenedBody = await responseBody(reopened);
  assert.equal(reopenedBody.type, 9);
  assert.equal(reopenedBody.data?.components?.[0]?.components?.[0]?.value, "9 9 9");
  assert.equal(reopenedBody.data?.components?.[1]?.components?.[0]?.value, "The rationale must survive this correction.");

  const reviewed = await runApplicationComponent(setup.env,
    reviewSubmit(reopenedBody.data?.custom_id ?? reviewId, REVIEWER_A, "3 2 3 2 3", "Evidence from the applicant's own answers."),
    { waitUntil() {} }, syntheticDiscordTransport(setup.state),
  );

  assert.equal((await responseBody(reviewed)).type, 4);
  const afterReview = await setup.application();
  assert.ok(afterReview);
  assert.equal(afterReview.human_review_count, 1);

  const acceptId = await createApplicationComponentId("accept", 1, FORM_SECRET);

  const secondOfficerBlocked = await runApplicationComponent(setup.env,
    componentPayload(acceptId, REVIEWER_B, 3),
    { waitUntil() {} }, syntheticDiscordTransport(setup.state),
  );

  assert.equal((await responseBody(secondOfficerBlocked)).data?.content, "Record your review before you decide.");

  const outsider = await runApplicationComponent(setup.env,
    componentPayload(await createApplicationComponentId("view", 1, FORM_SECRET), OUTSIDER, 3),
    { waitUntil() {} }, syntheticDiscordTransport(setup.state),
  );

  assert.match((await responseBody(outsider)).data?.content ?? "", /^Only the GM or an officer with the recruitment duty/u);

  assert.equal(await run(setup.env.DB, setAcceptanceSpec({ member_id: REVIEWER_A }, { id: 1, spec: "protection" })), true);

  const acceptModal = await runApplicationComponent(setup.env,
    componentPayload(acceptId, REVIEWER_A, 3),
    { waitUntil() {} }, syntheticDiscordTransport(setup.state),
  );

  const acceptModalBody = await responseBody(acceptModal);
  assert.equal(acceptModalBody.type, 9);
  assert.deepEqual(acceptModalBody.data?.components?.[0]?.component?.options?.filter(option => option.default).map(option => option.value), ["trial"]);
  assert.deepEqual(acceptModalBody.data?.components?.[1]?.component?.options?.filter(option => option.default).map(option => option.value), ["raid_lead"]);

  const decisionTasks: Promise<void>[] = [];

  const decisionResponse = await runApplicationComponent(setup.env,
    decisionSubmit(acceptModalBody.data?.custom_id ?? acceptId, REVIEWER_A, "Ready for a trial.", "Welcome to the trial.", { rank: "trial", duty: null }),
    { waitUntil(task) { decisionTasks.push(task); } }, syntheticDiscordTransport(setup.state),
  );

  assert.equal((await responseBody(decisionResponse)).type, 5);
  await Promise.all(decisionTasks);

  const accepted = await setup.application();
  assert.ok(accepted);
  assert.equal(accepted.status, "accepted");
  assert.equal(setup.database.prepare("SELECT rank FROM members WHERE id = ?").get(APPLICANT_ID)?.rank, "trial");
  assert.deepEqual(accepted.acceptance, { rank: "trial", duty: null });
  const decisionJob = await setup.job("apply_decided");
  assert.equal(decisionJob.state, "enqueued");
  await run(setup.env, processApplicationJob(decisionJob, setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit())));
  assert.equal(setup.state.roleGrants.has(`${APPLICANT_ID}:${TRIAL_ROLE_ID}`), true);
  assert.equal(messagesIn(setup.state, PRIVATE_THREAD_ID).length, 3);
  assert.match(String(messagesIn(setup.state, PRIVATE_THREAD_ID)[2]?.payload.content), /accepted for a trial/u);
  assert.match(String(messagesIn(setup.state, PRIVATE_THREAD_ID)[2]?.payload.content), /Your next steps are in a DM from \*\*Tiger Team\*\*/u);
  const welcome = messagesIn(setup.state, DM_CHANNEL_ID).at(-1)?.payload;
  assert.match(String(welcome?.content), /accepted for a trial/u);
  const steps = welcome?.embeds?.[0];
  assert.equal(steps?.title, "Next steps in Discord");
  assert.match(steps?.description ?? "", /Main: \*\*Test Raider\*\* \(Protection Warrior\), already set/u);

  const callCount = setup.state.calls.length;
  await run(setup.env, processApplicationJob(decisionJob, setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit())));
  assert.equal(setup.state.calls.length, callCount, "a duplicate queue delivery must not post or grant the role twice");
  const rankLogs = setup.database.prepare("SELECT line FROM bot_log_events WHERE key LIKE 'rank:application:%'").all();
  assert.equal(rankLogs.length, 1, "acceptance rank is logged once");
  assert.match(String(rankLogs[0]?.line), /accepted application #/u);

  const main = decodeMainCharacter(setup.database.prepare("SELECT class, role FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL").get(APPLICANT_ID));
  assert.equal(main.class, accepted.answers.class);
  assert.equal(main.role, accepted.answers.role);
  const assigned = new Set<string>([TRIAL_ROLE_ID]);

  const roleTransport: typeof fetch = async (url, init) => {
    if (!String(url).includes(`/members/${APPLICANT_ID}`)) return Response.json({ roles: [] });

    if (init?.method === "GET") return Response.json({ roles: [...assigned] });
    const roleId = String(url).split("/").at(-1) ?? "";

    if (init?.method === "PUT") assigned.add(roleId);
    else if (init?.method === "DELETE") assigned.delete(roleId);

    return new Response(null, { status: 204 });
  };

  await run(setup.env, runMemberRoleSync({ ...setup.env, ...MEMBER_ROLE_SETTINGS, DISCORD_GUILD_ID: GUILD_ID }, new Date().toISOString(), withDiscordGlobalLimit(roleTransport, createDiscordGlobalLimit())));
  assert.equal(setup.database.prepare("SELECT last_error FROM member_role_sync WHERE member_id = ?").get(APPLICANT_ID)?.["last_error"], null);
  assert.deepEqual(assigned, new Set([TRIAL_ROLE_ID, CLASS_IDS[main.class.toLowerCase()], RAID_IDS[main.role]]), "acceptance uses the main character and keeps the rank role");

  const stale = await runApplicationComponent(setup.env,
    componentPayload(await createApplicationComponentId("review", 1, FORM_SECRET), REVIEWER_A, 3),
    { waitUntil() {} }, syntheticDiscordTransport(setup.state),
  );

  assert.equal((await responseBody(stale)).data?.content, "This application is already decided, so it can't be reviewed anymore.");
});

test("OAuth cancel, identity failure, and queue outage preserve the draft or outbox without losing state", async t => {
  const cancelled = fixture(t, { memberPresent: true });
  const cancelledBrowser = cancelled.client();
  await cancelled.completeDraft(cancelledBrowser);
  const cancelledState = await cancelled.authorize(cancelledBrowser);
  const cancelResponse = await cancelledBrowser.request(`/apply/callback?state=${encodeURIComponent(cancelledState)}&error=access_denied`);
  assert.equal(cancelResponse.headers.get("Location"), "/apply/review?discord=cancelled");
  assert.equal(cancelled.database.prepare("SELECT COUNT(*) AS count FROM applications").get()?.count, 0);
  assert.equal(cancelled.database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count, 0);

  const failed = fixture(t, { oauthFailure: "identity" });
  const failedBrowser = failed.client();
  await failed.completeDraft(failedBrowser);
  const failedState = await failed.authorize(failedBrowser);
  const failedResponse = await failedBrowser.request(`/apply/callback?state=${encodeURIComponent(failedState)}&code=bad-code`);
  assert.equal(failedResponse.headers.get("Location"), "/apply/review?discord=failed");
  assert.equal(failed.state.identityCalls, 1);
  assert.equal(failed.database.prepare("SELECT COUNT(*) AS count FROM applications").get()?.count, 0);
  assert.equal(failed.database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count, 0);

  const queueOutage = fixture(t, { queueFails: true });
  const queueBrowser = queueOutage.client();
  const submitted = await queueOutage.submit(queueBrowser);
  assert.equal(submitted.headers.get("Location"), "/apply/sent");
  const created = await queueOutage.job("apply_created");
  assert.equal(created.state, "created");
  await run(queueOutage.env, runApplicationMaintenance(queueOutage.env, withDiscordGlobalLimit(syntheticDiscordTransport(queueOutage.state), createDiscordGlobalLimit()), "2026-09-14T18:02:00.000Z"));
  assert.equal((await queueOutage.job("apply_created")).state, "created");
  queueOutage.state.queueFails = false;
  await run(queueOutage.env, runApplicationMaintenance(queueOutage.env, withDiscordGlobalLimit(syntheticDiscordTransport(queueOutage.state), createDiscordGlobalLimit()), "2026-09-14T18:03:00.000Z"));
  assert.equal((await queueOutage.job("apply_created")).state, "enqueued");
  await process(queueOutage, "apply_created");
  assert.equal((await queueOutage.application())?.thread_id, PRIVATE_THREAD_ID);
});

test("an applicant who joins after submitting gets the thread link by direct message", async t => {
  const late = fixture(t, { memberPresent: false });
  await late.submit(late.client());
  await process(late, "apply_created");
  assert.equal((await late.application())?.status, "awaiting_join");
  assert.equal(messagesIn(late.state, DM_CHANNEL_ID).length, 0, "no link before there is a thread");

  late.state.memberPresent = true;
  await run(late.env, runApplicationMaintenance(late.env, withDiscordGlobalLimit(syntheticDiscordTransport(late.state), createDiscordGlobalLimit()), new Date(Date.now() + 10 * 60_000).toISOString()));
  await process(late, "apply_created");

  const joined = await late.application();

  assert.equal(joined?.thread_id, PRIVATE_THREAD_ID);
  assert.equal(joined?.applicant_dm_status, "sent");
  assert.equal(messagesIn(late.state, DM_CHANNEL_ID).length, 1, "the late joiner gets the link once");
});

test("a DM refusal for no shared server permits a late join to finish", async t => {
  const late = fixture(t, { memberPresent: false, dmSendCode: 50278 });
  await late.submit(late.client());
  await process(late, "apply_created");
  assert.equal((await late.application())?.status, "awaiting_join");

  late.state.memberPresent = true;
  await run(late.env, runApplicationMaintenance(late.env, withDiscordGlobalLimit(syntheticDiscordTransport(late.state), createDiscordGlobalLimit()), new Date(Date.now() + 10 * 60_000).toISOString()));
  await process(late, "apply_created");

  const joined = await late.application();
  assert.equal(joined?.status, "open");
  assert.equal(joined?.thread_id, PRIVATE_THREAD_ID);
  assert.equal(joined?.applicant_mention_status, "sent");
  assert.equal(joined?.applicant_dm_status, "refused");
  assert.equal((await late.job("apply_created")).state, "done");
  assert.equal((await late.job("application_dm")).state, "done");
  assert.equal(messagesIn(late.state, DM_CHANNEL_ID).length, 0);
});

test("join, privacy, permission, rate-limit, and transient Discord failures remain retryable and observable", async t => {
  const privacy = fixture(t, { memberPresent: true, dmCode: 50007 });
  const privacyBrowser = privacy.client();
  await privacy.submit(privacyBrowser);
  await process(privacy, "apply_created");
  const privacyApplication = await privacy.application();
  assert.ok(privacyApplication);
  assert.equal(privacyApplication.applicant_mention_status, "sent");
  assert.equal(privacyApplication.applicant_dm_status, "refused");
  assert.equal(messagesIn(privacy.state, DM_CHANNEL_ID).length, 0);
  assert.equal(privacy.state.threads.get(PRIVATE_THREAD_ID)?.members.has(APPLICANT_ID), true);

  const awaiting = fixture(t, { memberPresent: false });
  const awaitingBrowser = awaiting.client();
  await awaiting.submit(awaitingBrowser);
  await process(awaiting, "apply_created");
  const waitingApplication = await awaiting.application();
  assert.ok(waitingApplication);
  assert.equal(waitingApplication.status, "awaiting_join");
  assert.equal(waitingApplication.thread_id, null);
  assert.equal(waitingApplication.applicant_dm_status, null);

  const failures: readonly number[] = [429, 500];

  for (const status of failures) {
    const retryable = fixture(t, { memberPresent: true, memberStatus: status });
    const retryBrowser = retryable.client();
    await retryable.submit(retryBrowser);
    const root = await retryable.job("apply_created");
    await assert.rejects(
      run(retryable.env, processApplicationJob(root, retryable.env, withDiscordGlobalLimit(syntheticDiscordTransport(retryable.state), createDiscordGlobalLimit()))),
      /Discord request failed/u,
    );
    const failedRoot = await retryable.job("apply_created");
    assert.equal(failedRoot.state, "posting");
    assert.equal(retryable.state.calls.some(call => call.path.includes(`/guilds/${GUILD_ID}/members/${APPLICANT_ID}`)), true);

    retryable.state.memberStatus = undefined;
    retryable.state.memberPresent = true;
    await staleJobForRetry(retryable, failedRoot);
    await run(retryable.env, processApplicationJob(failedRoot, retryable.env, withDiscordGlobalLimit(syntheticDiscordTransport(retryable.state), createDiscordGlobalLimit())));
    assert.equal((await retryable.job("apply_created")).state, "done");
    assert.equal((await retryable.application())?.applicant_mention_status, "sent");
  }

  const permission = fixture(t, { memberPresent: true, permissionStatus: 403 });
  const permissionBrowser = permission.client();
  await permission.submit(permissionBrowser);
  const permissionRoot = await permission.job("apply_created");
  await assert.rejects(
    run(permission.env, processApplicationJob(permissionRoot, permission.env, withDiscordGlobalLimit(syntheticDiscordTransport(permission.state), createDiscordGlobalLimit()))),
    /Discord request failed/u,
  );
  assert.equal((await permission.application())?.thread_id, PRIVATE_THREAD_ID);
  permission.state.permissionStatus = undefined;
  const permissionFailedRoot = await permission.job("apply_created");
  await staleJobForRetry(permission, permissionFailedRoot);
  await run(permission.env, processApplicationJob(permissionFailedRoot, permission.env, withDiscordGlobalLimit(syntheticDiscordTransport(permission.state), createDiscordGlobalLimit())));
  assert.equal((await permission.job("apply_created")).state, "done");
  assert.equal((await permission.application())?.applicant_mention_status, "sent");
});

test("decline delivers the applicant decision, does not grant a role, and closes stale actions", async t => {
  const setup = fixture(t, { memberPresent: true });
  const submitted = await setup.submit(setup.client());
  assert.equal(submitted.headers.get("Location"), "/apply/sent");
  await process(setup, "apply_created");

  const reviewId = await createApplicationComponentId("review", 1, FORM_SECRET);

  const review = await runApplicationComponent(setup.env,
    reviewSubmit(reviewId, REVIEWER_A, "2 2 2 2 2", "The evidence does not meet this posting."),
    { waitUntil() {} }, syntheticDiscordTransport(setup.state),
  );

  assert.equal((await responseBody(review)).type, 4);

  const declineId = await createApplicationComponentId("decline", 1, FORM_SECRET);

  const modal = await runApplicationComponent(setup.env,
    componentPayload(declineId, REVIEWER_A, 3),
    { waitUntil() {} }, syntheticDiscordTransport(setup.state),
  );

  const modalBody = await responseBody(modal);
  assert.equal(modalBody.type, 9);

  const tasks: Promise<void>[] = [];

  const decided = await runApplicationComponent(setup.env,
    decisionSubmit(modalBody.data?.custom_id ?? declineId, REVIEWER_A, "Not ready for this posting.", "D".repeat(2000)),
    { waitUntil(task) { tasks.push(task); } }, syntheticDiscordTransport(setup.state),
  );

  assert.equal((await responseBody(decided)).type, 5);
  await Promise.all(tasks);
  const record = await setup.application();
  assert.ok(record);
  assert.equal(record.status, "declined");
  const job = await setup.job("apply_decided");
  await run(setup.env, processApplicationJob(job, setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit())));
  assert.equal(setup.state.roleGrants.size, 0);
  const delivered = JSON.stringify(messagesIn(setup.state, PRIVATE_THREAD_ID).at(-1)?.payload);
  assert.match(delivered, /not accepted at this time/u);
  assert.ok(delivered.includes("D".repeat(2000)));

  const stale = await runApplicationComponent(setup.env,
    componentPayload(await createApplicationComponentId("decline", 1, FORM_SECRET), REVIEWER_A, 3),
    { waitUntil() {} }, syntheticDiscordTransport(setup.state),
  );

  assert.equal((await responseBody(stale)).data?.content, "This application is already decided, so it can't be reviewed anymore.");
});

test("unjoined applications become unclaimed and purge Discord resources only after retention", async t => {
  const setup = fixture(t, { memberPresent: false });
  const browser = setup.client();
  await setup.submit(browser);
  assert.equal(setup.state.memberPresent, false);
  await process(setup, "apply_created");

  const awaiting = await setup.application();
  assert.ok(awaiting);
  assert.equal(awaiting.status, "awaiting_join");
  const joinTimes = selectRow(setup.database, "SELECT join_deadline_at, next_join_check_at FROM applications WHERE id = 1", [], joinTimesRow);
  assert.ok(joinTimes);
  const deadline = Date.parse(joinTimes.join_deadline_at);
  const nextCheck = Date.parse(joinTimes.next_join_check_at);
  await run(setup.env, runApplicationMaintenance(setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit()), new Date(deadline - 60_000).toISOString()));
  assert.equal((await setup.application())?.status, "awaiting_join");
  await run(setup.env, runApplicationMaintenance(setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit()), new Date(Math.max(deadline, nextCheck) + 60_000).toISOString()));
  const unclaimed = await setup.application();
  assert.ok(unclaimed);
  assert.equal(unclaimed.status, "unclaimed");
  const unclaimedTime = selectRow(setup.database, "SELECT unclaimed_at FROM applications WHERE id = 1", [], unclaimedRow);
  assert.ok(unclaimedTime);
  const unclaimedJob = await setup.job("application_unclaimed");
  assert.equal(unclaimedJob.state, "enqueued");
  await run(setup.env, processApplicationJob(unclaimedJob, setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit())));
  assert.equal(messagesIn(setup.state, APPLICATIONS_CHANNEL_ID).some(message => {
    return message.payload.embeds?.some(embed => embed.title?.includes("unclaimed") === true) === true;
  }), true);

  const purgeAt = Date.parse(unclaimedTime.unclaimed_at) + 30 * 24 * 60 * 60 * 1_000;
  await run(setup.env, runApplicationMaintenance(setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit()), new Date(purgeAt - 60_000).toISOString()));
  assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE kind = 'application_cleanup'").get()?.count, 0);
  await run(setup.env, runApplicationMaintenance(setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit()), new Date(purgeAt + 60_000).toISOString()));
  const cleanup = await setup.job("application_cleanup");
  setup.database.prepare("UPDATE applications SET unclaimed_at = ? WHERE id = 1").run("2020-01-01T00:00:00.000Z");
  await run(setup.env, processApplicationJob(cleanup, setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit())));
  assert.equal(await setup.application(), null);
  assert.ok(setup.state.deleted.some(path => path === `/channels/${CARD_ID}`));
  assert.ok(setup.state.deleted.some(path => path.includes(`/channels/${APPLICATIONS_CHANNEL_ID}/messages/${CARD_ID}`)));
  assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE json_extract(payload, '$.application_id') = 1").get()?.count, 0);
});

test("a decision recorded before queued cleanup preserves the application and Discord resources", async t => {
  const setup = fixture(t, { memberPresent: true });
  await setup.submit(setup.client());
  await process(setup, "apply_created");
  setup.database.prepare("UPDATE applications SET status = 'unclaimed', unclaimed_at = ? WHERE id = 1").run("2020-01-01T00:00:00.000Z");
  const now = new Date().toISOString();
  await run(setup.d1, saveHumanReview({ member_id: REVIEWER_A }, {
    id: 1,
    scores: { role: 3, judgment: 3, reliability: 3, conduct: 3, fit: 3 },
    reason: "The applicant has returned.",
    now,
  }));
  await run(setup.env, runApplicationMaintenance(setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit()), now));
  const cleanup = await setup.job("application_cleanup");
  assert.equal(await run(setup.d1, decideApplication({ member_id: REVIEWER_A }, {
    id: 1, decision: "accepted", reason: "Human review complete.", message: "Welcome.", now,
  })), true);
  const deletedBefore = [...setup.state.deleted];

  await run(setup.env, processApplicationJob(cleanup, setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit())));

  assert.equal((await setup.application())?.status, "accepted");
  assert.deepEqual(setup.state.deleted, deletedBefore);
  assert.equal((await setup.application())?.human_review_count, 1);

  setup.database.prepare("UPDATE applications SET decided_at = ? WHERE id = 1").run("2020-01-01T00:00:00.000Z");
  await run(setup.env, runApplicationMaintenance(setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit()), new Date(Date.parse(now) + 1_000).toISOString()));
  const laterCleanup = await setup.job("application_cleanup");
  assert.notEqual(laterCleanup.id, cleanup.id);
  await run(setup.env, processApplicationJob(laterCleanup, setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit())));
  assert.equal(await setup.application(), null);
});

test("active cleanup excludes a concurrent decision and leaves unrelated malformed jobs intact", async t => {
  const setup = fixture(t, { memberPresent: true });
  await setup.submit(setup.client());
  await process(setup, "apply_created");
  setup.database.prepare("UPDATE applications SET status = 'unclaimed', unclaimed_at = ? WHERE id = 1").run("2020-01-01T00:00:00.000Z");
  const now = new Date().toISOString();
  await run(setup.d1, saveHumanReview({ member_id: REVIEWER_A }, {
    id: 1,
    scores: { role: 3, judgment: 3, reliability: 3, conduct: 3, fit: 3 },
    reason: "Human review complete.",
    now,
  }));
  await run(setup.env, runApplicationMaintenance(setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit()), now));
  const cleanup = await setup.job("application_cleanup");
  setup.database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at)
    VALUES ('unrelated-job', 'unrelated-job', 'raid_reminder', 'not-json', 'done', ?, ?)
  `).run(now, now);
  const transport = syntheticDiscordTransport(setup.state);
  let attemptedDecision = false;

  const concurrentTransport: typeof fetch = async (input, init) => {
    if (init?.method === "DELETE" && !attemptedDecision) {
      attemptedDecision = true;
      assert.equal(await run(setup.d1, decideApplication({ member_id: REVIEWER_A }, {
        id: 1, decision: "accepted", reason: "Too late.", message: "Welcome.", now,
      })), false);
    }

    return transport(input, init);
  };

  await run(setup.env, processApplicationJob(cleanup, setup.env, withDiscordGlobalLimit(concurrentTransport, createDiscordGlobalLimit())));

  assert.equal(attemptedDecision, true);
  assert.equal(await setup.application(), null);
  assert.equal(setup.database.prepare("SELECT payload FROM jobs WHERE id = 'unrelated-job'").get()?.payload, "not-json");
});

test("failed database purge retains the application and job so Discord deletion can retry", async t => {
  const setup = fixture(t, { memberPresent: true });
  await setup.submit(setup.client());
  await process(setup, "apply_created");
  setup.database.prepare("UPDATE applications SET status = 'unclaimed', unclaimed_at = ? WHERE id = 1").run("2020-01-01T00:00:00.000Z");
  const now = new Date().toISOString();
  const transport = syntheticDiscordTransport(setup.state);
  await run(setup.env, runApplicationMaintenance(setup.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now));
  const cleanup = await setup.job("application_cleanup");
  setup.database.exec(`
    CREATE TRIGGER reject_application_job_purge BEFORE DELETE ON jobs
    WHEN old.kind = 'application_cleanup'
    BEGIN SELECT RAISE(ABORT, 'Synthetic database failure'); END;
  `);

  await assert.rejects(run(setup.env, processApplicationJob(cleanup, setup.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));

  assert.equal((await setup.application())?.status, "unclaimed");
  assert.equal((await setup.job("application_cleanup")).id, cleanup.id);
  setup.database.exec("DROP TRIGGER reject_application_job_purge");
  await staleJobForRetry(setup, cleanup);
  await run(setup.env, processApplicationJob(cleanup, setup.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(await setup.application(), null);
});

const ACCEPTANCE_RANK_IDS = { founding: "840000000000000003", trial: TRIAL_ROLE_ID, member: "840000000000000001", officer: "840000000000000002", raider: "840000000000000004", reserve: "840000000000000005" };

const ACCEPTANCE_DUTY_IDS = Object.fromEntries(KNOWN_DUTIES.map((duty, index) => [duty, `85000000000000000${index}`]));

async function reviewedAcceptance(t: TestContext): Promise<Fixture> {
  const setup = fixture(t);
  await setup.submit(setup.client());
  await process(setup, "apply_created");
  await run(setup.env.DB, saveHumanReview({ member_id: REVIEWER_A }, {
    id: 1, scores: { role: 3, judgment: 3, reliability: 3, conduct: 3, fit: 3 },
    reason: "Reviewed the applicant answers.", now: new Date().toISOString(),
  }));
  assert.equal(await run(setup.env.DB, setAcceptanceSpec({ member_id: REVIEWER_A }, { id: 1, spec: "protection" })), true);

  return setup;
}

const ACCEPTANCE_CASES: readonly Acceptance[] = [
  { rank: "trial", duty: null }, { rank: "member", duty: null }, { rank: "raider", duty: null }, { rank: "reserve", duty: null }, { rank: "officer", duty: null },
  { rank: "trial", duty: "raid_lead" }, { rank: "member", duty: "logistics" },
  ...KNOWN_DUTIES.map(duty => ({ rank: "officer" as const, duty })),
];

for (const choice of ACCEPTANCE_CASES) {
  test(`Accept saves ${choice.rank} with ${choice.duty ?? "no duty"} and uses the choices for grants and messages`, async t => {
    const setup = await reviewedAcceptance(t);

    const env = { ...setup.env, ...MEMBER_ROLE_SETTINGS, DISCORD_GUILD_ID: GUILD_ID,
      DISCORD_RANK_ROLE_IDS: JSON.stringify(ACCEPTANCE_RANK_IDS), DISCORD_DUTY_ROLE_IDS: JSON.stringify(ACCEPTANCE_DUTY_IDS) };

    const customId = await createApplicationComponentId("accept", 1, FORM_SECRET);
    const transport = syntheticDiscordTransport(setup.state);
    const opened = await runPrepared(env, prepareApplicationComponent(componentPayload(customId, REVIEWER_A, 3), env, { waitUntil() {} }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.ok(opened);
    const form = await responseBody(opened);
    assert.deepEqual(form.data?.components?.[0]?.component?.options?.map(option => option.value), ["raider", "trial", "reserve", "member", "officer"]);
    assert.deepEqual(form.data?.components?.[1]?.component?.options?.map(option => option.value), ["none", ...KNOWN_DUTIES]);
    const formId = form.data?.custom_id ?? "";
    const pending: Promise<void>[] = [];

    const saved = await runPrepared(env, prepareApplicationComponent(decisionSubmit(formId, REVIEWER_A, "Ready to join.", "Welcome to Tiger Team.", choice), env,
      { waitUntil(task) { pending.push(task); } }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

    assert.ok(saved);
    assert.equal((await responseBody(saved)).type, 5);
    await Promise.all(pending);
    const application = await setup.application();
    assert.ok(application);
    assert.deepEqual(application.acceptance, choice);
    const member = setup.database.prepare("SELECT rank, duties, rank_set_by FROM members WHERE id = ?").get(APPLICANT_ID);
    assert.equal(member?.rank, choice.rank);
    assert.equal(member?.duties, JSON.stringify(choice.duty === null ? [] : [choice.duty]));
    assert.equal(member?.rank_set_by, REVIEWER_A, "a recruitment officer can choose Officer and a duty on Accept");
    const job = await setup.job("apply_decided");
    await run(env, processApplicationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.equal((await setup.job("apply_decided")).state, "done");
    const main = decodeMainCharacter(setup.database.prepare("SELECT class, role FROM characters WHERE member_id = ? AND is_main = 1").get(APPLICANT_ID));
    const expected = new Set([`${APPLICANT_ID}:${ACCEPTANCE_RANK_IDS[choice.rank]}`, `${APPLICANT_ID}:${CLASS_IDS[main.class]}`, `${APPLICANT_ID}:${RAID_IDS[main.role]}`]);

    if (choice.duty !== null) expected.add(`${APPLICANT_ID}:${ACCEPTANCE_DUTY_IDS[choice.duty]}`);
    assert.deepEqual(setup.state.roleGrants, expected);
    const rankText = choice.rank === "trial" ? "accepted for a trial" : `Your rank is ${choice.rank[0]?.toUpperCase() + choice.rank.slice(1)}`;
    assert.ok(String(messagesIn(setup.state, DM_CHANNEL_ID).at(-1)?.payload.content).includes(rankText));
    assert.ok(String(messagesIn(setup.state, PRIVATE_THREAD_ID).at(-1)?.payload.content).includes(rankText));
    const note = String(messagesIn(setup.state, CARD_ID).at(-1)?.payload.content);
    assert.ok(note.includes(choice.rank === "trial" ? "Trial role" : choice.rank[0]?.toUpperCase() + choice.rank.slice(1)));

    if (choice.duty !== null) {
      assert.ok(note.includes(dutyLabel(choice.duty)));
      assert.ok(String(messagesIn(setup.state, DM_CHANNEL_ID).at(-1)?.payload.content).includes(dutyLabel(choice.duty)));
      assert.ok(String(messagesIn(setup.state, PRIVATE_THREAD_ID).at(-1)?.payload.content).includes(dutyLabel(choice.duty)));
    }

    await run(env, runApplicationMaintenance(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2030-01-01T00:00:00.000Z"));
    assert.equal(setup.database.prepare("SELECT rank FROM members WHERE id = ?").get(APPLICANT_ID)?.rank, choice.rank, "maintenance must not derive the rank from the posting again");
    const calls = setup.state.calls.length;
    await run(env, processApplicationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.equal(setup.state.calls.length, calls, "a duplicate decision does not repeat delivery");
    const stale = await runPrepared(env, prepareApplicationComponent(decisionSubmit(formId, REVIEWER_A, "Different rank.", "Again.", { rank: "member", duty: null }), env, { waitUntil() {} }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.ok(stale);
    assert.equal((await setup.application())?.acceptance?.rank, choice.rank, "a stale form cannot overwrite the saved choice");
  });
}

test("Accept refuses missing, unknown, duplicate, and multiple rank choices without saving the decision", async t => {
  const setup = await reviewedAcceptance(t);
  const customId = await openedAcceptForm(setup);
  const valid = decisionSubmit(customId, REVIEWER_A, "Ready.", "Welcome.", { rank: "officer", duty: "logistics" });
  const textRows = valid.data.components?.filter(row => row.type === 1) ?? [];

  const cases = [
    textRows,
    [...textRows, { type: 18 as const, component: { type: 3 as const, custom_id: "rank", values: ["gm"] } }, { type: 18 as const, component: { type: 3 as const, custom_id: "duty", values: ["none"] } }],
    [...textRows, { type: 18 as const, component: { type: 3 as const, custom_id: "rank", values: ["trial", "officer"] } }, { type: 18 as const, component: { type: 3 as const, custom_id: "duty", values: ["none"] } }],
    [...(valid.data.components ?? []), { type: 18 as const, component: { type: 3 as const, custom_id: "rank", values: ["member"] } }],
    [...textRows, { type: 18 as const, component: { type: 3 as const, custom_id: "rank", values: ["trial"] } }, { type: 18 as const, component: { type: 3 as const, custom_id: "duty", values: ["unknown"] } }],
  ];

  for (const components of cases) {
    const reply = await runPrepared(setup.env, prepareApplicationComponent(componentPayload(customId, REVIEWER_A, 5, CARD_ID, components), setup.env, { waitUntil() {} }, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit())));
    assert.ok(reply);
    assert.equal((await responseBody(reply)).type, 4);
    assert.equal((await setup.application())?.status, "open");
    assert.equal((await setup.application())?.acceptance, null);
  }
});

test("Accept defaults to no duty for a non-lead posting", async t => {
  const setup = await reviewedAcceptance(t);
  setup.database.prepare("UPDATE applications SET answers = json_set(answers, '$.position', 'healer') WHERE id = 1").run();
  const customId = await createApplicationComponentId("accept", 1, FORM_SECRET);
  const opened = await runPrepared(setup.env, prepareApplicationComponent(componentPayload(customId, REVIEWER_A, 3), setup.env, { waitUntil() {} }, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit())));
  assert.ok(opened);
  const form = await responseBody(opened);
  assert.deepEqual(form.data?.components?.[1]?.component?.options?.filter(option => option.default).map(option => option.value), ["none"]);
});

test("a missing selected role mapping retains the decision and can be retried after configuration is repaired", async t => {
  const setup = await reviewedAcceptance(t);
  const choice: Acceptance = { rank: "officer", duty: "logistics" };
  const customId = await openedAcceptForm(setup);
  const pending: Promise<void>[] = [];
  const transport = syntheticDiscordTransport(setup.state);
  await runPrepared(setup.env, prepareApplicationComponent(decisionSubmit(customId, REVIEWER_A, "Ready.", "Welcome.", choice), setup.env, { waitUntil(task) { pending.push(task); } }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  await Promise.all(pending);
  const job = await setup.job("apply_decided");
  await assert.rejects(run(setup.env, processApplicationJob(job, setup.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), /Application job failed/u);
  assert.deepEqual((await setup.application())?.acceptance, choice);
  assert.notEqual((await setup.job("apply_decided")).state, "done");
  assert.equal(setup.state.roleGrants.size, 0, "a missing Officer mapping must not substitute Trial");
  const env = { ...setup.env, DISCORD_RANK_ROLE_IDS: JSON.stringify(ACCEPTANCE_RANK_IDS), DISCORD_DUTY_ROLE_IDS: JSON.stringify(ACCEPTANCE_DUTY_IDS) };
  await staleJobForRetry(setup, job);
  await run(env, processApplicationJob(await setup.job("apply_decided"), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal((await setup.job("apply_decided")).state, "done");
  assert.ok(setup.state.roleGrants.has(`${APPLICANT_ID}:${ACCEPTANCE_RANK_IDS.officer}`));
  assert.ok(setup.state.roleGrants.has(`${APPLICANT_ID}:${ACCEPTANCE_DUTY_IDS.logistics}`));
});

for (const rank of ["raider", "trial", "reserve", "member", "officer"] as const) {
  for (const [open, override, expected] of [[true, undefined, true], [true, "no", false], [false, "yes", true], [false, undefined, false]] as const) {
    test(`Accept ${rank} founding flag: open=${open}, override=${override ?? "default"}`, async t => {
      const setup = await reviewedAcceptance(t);
      const env = { ...setup.env, FOUNDING_ROSTER_OPEN: String(open), DISCORD_RANK_ROLE_IDS: JSON.stringify(ACCEPTANCE_RANK_IDS) };
      const transport = syntheticDiscordTransport(setup.state);
      const customId = await createApplicationComponentId("accept", 1, FORM_SECRET);
      const opened = await runPrepared(env, prepareApplicationComponent(componentPayload(customId, REVIEWER_A, 3), env, { waitUntil() {} }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
      assert.ok(opened);
      const form = await responseBody(opened);

      assert.deepEqual(form.data?.components?.[2]?.component?.options?.filter(option => option.default).map(option => option.value), [open ? "yes" : "no"]);
      const pending: Promise<void>[] = [];

      const saved = await runPrepared(env, prepareApplicationComponent(decisionSubmit(form.data?.custom_id ?? "", REVIEWER_A, "Ready.", "Welcome.", { rank, duty: null }, override), env,
        { waitUntil(task) { pending.push(task); } }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

      assert.ok(saved);
      await Promise.all(pending);
      assert.equal((await setup.application())?.acceptance_founding, expected);
      assert.equal(setup.database.prepare("SELECT founding FROM members WHERE id = ?").get(APPLICANT_ID)?.founding, Number(expected));
      await run(env, processApplicationJob(await setup.job("apply_decided"), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
      assert.equal(setup.state.roleGrants.has(`${APPLICANT_ID}:${ACCEPTANCE_RANK_IDS[rank]}`), true);
      assert.equal(setup.state.roleGrants.has(`${APPLICANT_ID}:${ACCEPTANCE_RANK_IDS.founding}`), expected);
    });
  }
}

test("Accept requires a class spec before a decision and keeps all five acceptance fields", async t => {
  const setup = await reviewedAcceptance(t);
  setup.database.prepare("UPDATE applications SET acceptance_spec = NULL WHERE id = 1").run();
  const transport = syntheticDiscordTransport(setup.state);
  const acceptId = await createApplicationComponentId("accept", 1, FORM_SECRET);
  const missing = await runPrepared(setup.env, prepareApplicationComponent(decisionSubmit(acceptId, REVIEWER_A, "Ready.", "Welcome.", { rank: "trial", duty: null }), setup.env, { waitUntil() {} }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(missing);
  assert.match((await responseBody(missing)).data?.content ?? "", /Choose the raid spec first/u);
  assert.equal((await setup.application())?.status, "open");
  const opened = await runPrepared(setup.env, prepareApplicationComponent(componentPayload(acceptId, REVIEWER_A, 3), setup.env, { waitUntil() {} }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(opened);
  const form = await responseBody(opened);
  assert.deepEqual(form.data?.components?.[0]?.component?.options?.map(option => option.value), ["arms", "fury", "protection"]);
  const customId = form.data?.custom_id ?? "";
  const select = (value: string) => componentPayload(customId, REVIEWER_A, 5, CARD_ID, [{ type: 18, component: { type: 3, custom_id: "spec", values: [value] } }]);
  const wrong = await runPrepared(setup.env, prepareApplicationComponent(select("frost"), setup.env, { waitUntil() {} }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(wrong);
  assert.match((await responseBody(wrong)).data?.content ?? "", /Choose a spec for this class/u);
  assert.equal((await setup.application())?.acceptance_spec, null);
  const saved = await runPrepared(setup.env, prepareApplicationComponent(select("arms"), setup.env, { waitUntil() {} }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(saved);
  assert.equal((await responseBody(saved)).type, 4, "a modal submit returns a Continue button, not a second modal");
  assert.equal((await setup.application())?.acceptance_spec, "arms");
  const accept = await runPrepared(setup.env, prepareApplicationComponent(componentPayload(acceptId, REVIEWER_A, 3), setup.env, { waitUntil() {} }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(accept);
  assert.equal((await responseBody(accept)).data?.components?.length, 5);
  const tasks: Promise<void>[] = [];
  const decision = await runPrepared(setup.env, prepareApplicationComponent(decisionSubmit(await openedAcceptForm(setup), REVIEWER_A, "Ready.", "Welcome.", { rank: "trial", duty: null }), setup.env, { waitUntil(task) { tasks.push(task); } }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(decision);
  assert.equal((await responseBody(decision)).type, 5);
  await Promise.all(tasks);
  const main = setup.database.prepare("SELECT spec, role FROM characters WHERE member_id = ? AND is_main = 1").get(APPLICANT_ID);
  assert.equal(main?.spec, "arms");
  assert.equal(main?.role, "melee");
});

test("an officer cannot accept a raid spec that another officer saved after their choice", async t => {
  const setup = await reviewedAcceptance(t);
  await run(setup.env.DB, saveHumanReview({ member_id: REVIEWER_B }, {
    id: 1, scores: { role: 3, judgment: 3, reliability: 3, conduct: 3, fit: 3 },
    reason: "Second review of the applicant answers.", now: new Date().toISOString(),
  }));
  setup.database.prepare("UPDATE applications SET acceptance_spec = NULL WHERE id = 1").run();
  const transport = withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit());

  const send = async (input: ApplicationComponent): Promise<ComponentResponse> => {
    const tasks: Promise<void>[] = [];
    const response = await runPrepared(setup.env, prepareApplicationComponent(input, setup.env, { waitUntil(task) { tasks.push(task); } }, transport));
    assert.ok(response);
    const body = await responseBody(response);
    await Promise.all(tasks);

    return body;
  };

  const acceptId = await createApplicationComponentId("accept", 1, FORM_SECRET);
  const picker = await send(componentPayload(acceptId, REVIEWER_A, 3));
  const saved = await send(componentPayload(picker.data?.custom_id ?? "", REVIEWER_A, 5, CARD_ID, [{ type: 18, component: { type: 3, custom_id: "spec", values: ["arms"] } }]));
  const continueId = saved.data?.components?.[0]?.components?.[0]?.custom_id ?? "";
  const form = await send(componentPayload(continueId, REVIEWER_A, 3));
  assert.equal(form.type, 9);
  assert.equal(await run(setup.env.DB, setAcceptanceSpec({ member_id: REVIEWER_B }, { id: 1, spec: "protection" })), true);

  const submitted = await send(decisionSubmit(form.data?.custom_id ?? "", REVIEWER_A, "Ready.", "Welcome.", { rank: "trial", duty: null }));
  assert.match(submitted.data?.content ?? "", /spec changed/u);
  const stale = await send(componentPayload(continueId, REVIEWER_A, 3));
  assert.notEqual(stale.type, 9);
  assert.match(stale.data?.content ?? "", /spec changed/u);
  assert.equal(await run(setup.env.DB, decideApplication({ member_id: REVIEWER_A }, {
    id: 1, decision: "accepted", reason: "Ready.", message: "Welcome.", now: new Date().toISOString(), spec: "arms",
  })), false, "the saved decision refuses a spec that is no longer saved");
  assert.equal((await setup.application())?.status, "open");
});

test("acceptance spec uses the same review and self-decision controls", async t => {
  const setup = await reviewedAcceptance(t);
  assert.equal(await run(setup.env.DB, setAcceptanceSpec({ member_id: OUTSIDER }, { id: 1, spec: "arms" })), false);
  assert.equal(await run(setup.env.DB, setAcceptanceSpec({ member_id: REVIEWER_B }, { id: 1, spec: "arms" })), false);
  assert.equal(await run(setup.env.DB, setAcceptanceSpec({ member_id: APPLICANT_ID }, { id: 1, spec: "arms" })), false);
  assert.equal((await setup.application())?.acceptance_spec, "protection");
  setup.database.prepare("UPDATE applications SET status = 'declined' WHERE id = 1").run();
  assert.equal(await run(setup.env.DB, setAcceptanceSpec({ member_id: REVIEWER_A }, { id: 1, spec: "arms" })), false);
});

test("a founding acceptance saves the Raider default from the form", async t => {
  const setup = await reviewedAcceptance(t);
  const env = { ...setup.env, FOUNDING_ROSTER_OPEN: "true", DISCORD_RANK_ROLE_IDS: JSON.stringify(ACCEPTANCE_RANK_IDS) };
  const customId = await createApplicationComponentId("accept", 1, FORM_SECRET);
  const transport = syntheticDiscordTransport(setup.state);
  const opened = await runPrepared(env, prepareApplicationComponent(componentPayload(customId, REVIEWER_A, 3), env, { waitUntil() {} }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(opened);
  const form = await responseBody(opened);
  const rank = form.data?.components?.[0]?.component?.options?.find(option => option.default)?.value;
  assert.equal(rank, "raider");
  const choice = decodeAcceptance({ rank, duty: null });
  const pending: Promise<void>[] = [];
  await runPrepared(env, prepareApplicationComponent(decisionSubmit(form.data?.custom_id ?? "", REVIEWER_A, "Trial waived.", "Welcome.", choice), env, { waitUntil(task) { pending.push(task); } }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  await Promise.all(pending);
  assert.deepEqual((await setup.application())?.acceptance, { rank: "raider", duty: null });
  assert.equal(setup.database.prepare("SELECT rank, founding FROM members WHERE id = ?").get(APPLICANT_ID)?.rank, "raider");
  assert.equal(setup.database.prepare("SELECT founding FROM members WHERE id = ?").get(APPLICANT_ID)?.founding, 1);
  await run(env, processApplicationJob(await setup.job("apply_decided"), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(setup.state.roleGrants.has(`${APPLICANT_ID}:${ACCEPTANCE_RANK_IDS.raider}`));
  assert.ok(setup.state.roleGrants.has(`${APPLICANT_ID}:${ACCEPTANCE_RANK_IDS.founding}`));
  assert.ok(!setup.state.roleGrants.has(`${APPLICANT_ID}:${TRIAL_ROLE_ID}`));
  assert.match(String(messagesIn(setup.state, DM_CHANNEL_ID).at(-1)?.payload.content), /Your rank is Raider\./u);
  assert.match(String(messagesIn(setup.state, PRIVATE_THREAD_ID).at(-1)?.payload.content), /Your rank is Raider\./u);
  assert.match(String(messagesIn(setup.state, CARD_ID).at(-1)?.payload.content), /is now a Raider/u);
});

test("a founding acceptance without a rank defaults to Raider in D1", async t => {
  const setup = await reviewedAcceptance(t);
  assert.equal(await run(setup.env.DB, decideApplication({ member_id: REVIEWER_A }, {
    id: 1, decision: "accepted", reason: "Trial waived.", message: "Welcome.", now: new Date().toISOString(), founding: true,
  })), true);
  assert.deepEqual((await setup.application())?.acceptance, { rank: "raider", duty: null });
});

const decodeAcceptance = Schema.decodeUnknownSync(acceptanceSchema);

const decodeAcceptanceOption = Schema.decodeUnknownOption(acceptanceSchema);

test("old Founding acceptance rows remain readable but the rank cannot be assigned", async t => {
  const setup = await reviewedAcceptance(t);
  setup.database.prepare("UPDATE applications SET accepted_rank = 'founding' WHERE id = 1").run();
  assert.deepEqual((await setup.application())?.acceptance, { rank: "founding", duty: null });
  assert.equal(Option.isSome(decodeAcceptanceOption({ rank: "founding", duty: null })), false);
});

test("an acceptance retry keeps the member's later Raider rank", async t => {
  const setup = await reviewedAcceptance(t);
  assert.equal(await run(setup.env.DB, decideApplication({ member_id: REVIEWER_A }, {
    id: 1, decision: "accepted", reason: "Ready.", message: "Welcome.", now: new Date().toISOString(),
    acceptance: { rank: "trial", duty: null }, founding: true,
  })), true);
  setup.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(APPLICANT_ID);
  const env = { ...setup.env, DISCORD_RANK_ROLE_IDS: JSON.stringify(ACCEPTANCE_RANK_IDS) };
  await run(env, processApplicationJob(await setup.job("apply_decided"), env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit())));
  assert.ok(setup.state.roleGrants.has(`${APPLICANT_ID}:${ACCEPTANCE_RANK_IDS.raider}`));
  assert.ok(setup.state.roleGrants.has(`${APPLICANT_ID}:${ACCEPTANCE_RANK_IDS.founding}`));
  assert.ok(!setup.state.roleGrants.has(`${APPLICANT_ID}:${TRIAL_ROLE_ID}`));
});

test("a missing role map cannot make an old acceptance retry replace Raider with Trial", async t => {
  const setup = await reviewedAcceptance(t);
  assert.equal(await run(setup.env.DB, decideApplication({ member_id: REVIEWER_A }, {
    id: 1, decision: "accepted", reason: "Ready.", message: "Welcome.", now: new Date().toISOString(),
    acceptance: { rank: "trial", duty: null },
  })), true);
  setup.database.prepare("UPDATE applications SET acceptance_rank = NULL, accepted_rank = NULL, accepted_rank_v2 = NULL WHERE id = 1").run();
  setup.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(APPLICANT_ID);
  await assert.rejects(run(setup.env, processApplicationJob(await setup.job("apply_decided"), setup.env, withDiscordGlobalLimit(syntheticDiscordTransport(setup.state), createDiscordGlobalLimit()))), /Application job failed/u);
  assert.equal(setup.state.roleGrants.size, 0);
  assert.equal(setup.database.prepare("SELECT rank FROM members WHERE id = ?").get(APPLICANT_ID)?.rank, "raider");
});
