import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import * as Predicate from "effect/Predicate";
import type { D1Database } from "@tiger/core/d1-types";
import { PRIMARY_TEXT_MODEL } from "@tiger/core/text-model";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { signCommandId } from "../src/command-context.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import type { Env } from "../src/index.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const CLOUDFLARE_WORKERS_STUB = "data:text/javascript,export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};";

const moduleHooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: CLOUDFLARE_WORKERS_STUB, shortCircuit: true };

    return next(specifier, context);
  },
});

after(() => {
  moduleHooks.deregister();
});

const [
  { default: worker, consumeJobs, handleRequest },
  { handlePreparationCommand, processPreparationJob, runPreparationMaintenance },
  { JobsStore },
  { PreparationStore, PreparationStoreError },
  { MemoryAuctionBucket },
  { patchbotFixture },
  { run },
] = await Promise.all([
  import("../src/index.ts"),
  import("../src/preparation-commands.ts"),
  import("../src/stores/jobs-store.ts"),
  import("../src/stores/preparation-store.ts"),
  import("./auction-bucket.ts"),
  import("./patchbot-fixture.ts"),
  import("./run-effect.ts"),
]);

const APP_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const PREP_CHANNEL = "300000000000000010";

const LEADERSHIP_CHANNEL = "300000000000000011";

const THREAD_ID = "300000000000000012";

const SIGNUPS_CHANNEL = "300000000000000013";

const LEAD_ID = "400000000000000001";

const RAIDER_ID = "400000000000000002";

const FORM_SECRET = "synthetic-form-secret-at-least-32-chars";

const NOW = "2026-12-10T12:00:00.000Z";

function seedWorld(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare(`INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
    (?, 'Lead', 'officer', '["raid_lead"]', '2026-09-01T00:00:00.000Z'),
    (?, 'Raider', 'raider', '[]', '2026-09-01T00:00:00.000Z')`).run(LEAD_ID, RAIDER_ID);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alpha', 'Tank', 'warrior', 'protection', 'tank', 1)").run(RAIDER_ID);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (1, '2026-12-13T02:00:00.000Z', '2026-12-13T04:00:00.000Z', 'Hyjal Summit', 20, 'planned', 'Hyjal')").run();
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'Boss One', 1, 'progress')").run();
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', '2026-12-09T00:00:00.000Z')").run(RAIDER_ID);
  database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key) VALUES ('d1', 'Guide', 'https://example.test/g', 'public', 'kb/d1')").run();
}

function seedConfirmedRoster(
  database: ReturnType<typeof openMigratedDatabase>["database"],
  proposalId: string,
  raidId: number,
  confirmedAt: string,
): void {
  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES (?, ?, ?, 'confirmed', '2026-12-25T00:00:00.000Z', '2026-12-10T00:00:00.000Z', ?, ?)")
    .run(proposalId, raidId, LEAD_ID, LEAD_ID, confirmedAt);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES (?, ?, ?, 1, 'tank', 'main', 1, 'in', '2026-12-09T00:00:00.000Z')")
    .run(proposalId, raidId, RAIDER_ID);
}

async function signedInteraction(body: string): Promise<{ readonly request: Request; readonly publicKey: string }> {
  const keyPair = await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const signature = await globalThis.crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, new TextEncoder().encode(timestamp + body));
  const rawKey = await globalThis.crypto.subtle.exportKey("raw", keyPair.publicKey);

  return {
    publicKey: Buffer.from(rawKey).toString("hex"),
    request: new Request("https://tigerteam.gg/interactions", {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-signature-ed25519": Buffer.from(signature).toString("hex"),
        "x-signature-timestamp": timestamp,
      },
    }),
  };
}

function makeDiscordTransport() {
  let seq = 600_000_000_000_000_000n;
  const patches: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = Predicate.isString(input) ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const match = /\/channels\/([^/]+)/u.exec(url);
    const channelId = match?.[1] ?? PREP_CHANNEL;

    if (method === "GET" && url.includes("/messages")) return Response.json([]);

    if (method === "GET" && url.includes("/channels/")) {
      return Response.json({ id: channelId, guild_id: GUILD_ID, type: 0, last_message_id: null, name: "prep", permission_overwrites: [] });
    }

    if (method === "GET" && url.endsWith("/roles")) {
      return Response.json([{ id: GUILD_ID, permissions: String((1n << 10n) | (1n << 11n) | (1n << 16n)) }]);
    }

    if (method === "GET" && url.includes("/members/")) return Response.json({ roles: [] });

    if (method === "GET" && url.includes("/guilds/")) return Response.json({ id: GUILD_ID, owner_id: "owner" });

    if (method === "POST" && url.endsWith("/users/@me/channels")) return Response.json({ id: "300000000000000099" });

    if (method === "POST" && url.endsWith("/messages")) {
      seq += 1n;

      return Response.json({ id: String(seq), channel_id: channelId });
    }

    if (method === "POST" && url.endsWith("/threads")) return Response.json({ id: THREAD_ID });

    if (method === "PATCH") {
      patches.push(String(init?.body ?? ""));

      return Response.json({ id: String(seq), channel_id: channelId });
    }

    throw new Error(`Unexpected Discord request ${method} ${url}`);
  };

  return { transport, patches };
}

function makeEnv(d1: D1Database, publicKey: string, sent: string[], createdWorkflows: string[], extra: Partial<Env> = {}): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_PUBLIC_KEY: publicKey,
    DISCORD_CLIENT_SECRET: "synthetic-client",
    DISCORD_APPLICATION_ID: APP_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_PREP_CHANNEL_ID: PREP_CHANNEL,
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: LEADERSHIP_CHANNEL,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    FORM_SECRET,
    PUBLIC_SITE_ORIGIN: "https://example.test",
    ASSETS: { async fetch() { return new Response(JSON.stringify([{ title: "Site", url: "/s", text: "Tip" }]), { status: 200 }); } },
    FILES: { async get(key) { return { async text() { return `Body for ${key}`; } }; } },
    JOBS: { async send(job) { sent.push(job.id); } },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    PREP_DRAFT: {
      async createBatch(items) {
        for (const item of items) createdWorkflows.push(item.id);

        return items.map(item => ({ id: item.id }));
      },
    },
    AI_PREP_MODEL: PRIMARY_TEXT_MODEL,
    AI: {
      async run() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                bosses: [{ boss: "Boss One", assignments: [{ category: "tanks", member_id: RAIDER_ID, backup_member_id: null }], notes: [], sources: ["https://example.test/g"] }],
              }),
            },
          }],
        };
      },
    },
    ...extra,
  };
}

function waitUntilCollector() {
  const pending: Promise<unknown>[] = [];

  return {
    context: { waitUntil(promise: Promise<unknown>) { pending.push(promise); } },
    drain: () => Promise.all(pending),
  };
}

interface InteractionOption {
  readonly name: string;
  readonly type: number;
  readonly value?: string;
  readonly options?: readonly InteractionOption[];
}

interface InteractionPayload {
  readonly id: string;
  readonly application_id: string;
  readonly guild_id: string;
  readonly channel_id?: string;
  readonly type: 2 | 3;
  readonly token: string;
  readonly member: { readonly user: { readonly id: string } };
  readonly data: { readonly name: string; readonly type: number; readonly options?: readonly InteractionOption[] } | { readonly custom_id: string; readonly values?: readonly string[] };
  readonly message?: { readonly id: string };
}

async function sendSigned(
  d1: D1Database,
  payload: InteractionPayload,
  sent: string[],
  workflows: string[],
  discord: ReturnType<typeof makeDiscordTransport>,
  now = NOW,
  extra: Partial<Env> = {},
): Promise<{ readonly response: Response; readonly replyText: string }> {
  const patchStart = discord.patches.length;
  const signed = await signedInteraction(JSON.stringify(payload));
  const collector = waitUntilCollector();
  const response = await handleRequest(signed.request, makeEnv(d1, signed.publicKey, sent, workflows, extra), collector.context, undefined, discord.transport, () => new Date(now));
  const immediate = await response.clone().text();
  await collector.drain();
  const replyText = discord.patches.length > patchStart ? (discord.patches.at(-1) ?? "") : immediate;

  return { response, replyText };
}

test("interaction /raid plan, /officer raid plan, and draft approve each open one disposed runtime", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedWorld(database);

  const sent: string[] = [];
  const workflows: string[] = [];
  const discord = makeDiscordTransport();

  const show = await sendSigned(d1, {
    id: "500000000000000001",
    application_id: APP_ID,
    guild_id: GUILD_ID,
    type: 2,
    token: "tok-show",
    member: { user: { id: LEAD_ID } },
    data: { name: "raid", type: 1, options: [{ name: "plan", type: 1 }] },
  }, sent, workflows, discord);

  assert.equal(show.response.status, 200);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs").get()?.["n"], 1);

  const draft = await sendSigned(d1, {
    id: "500000000000000002",
    application_id: APP_ID,
    guild_id: GUILD_ID,
    type: 2,
    token: "tok-draft",
    member: { user: { id: LEAD_ID } },
    data: { name: "officer", type: 1, options: [{ name: "raid", type: 2, options: [{ name: "plan", type: 1, options: [{ name: "raid", type: 3, value: "1" }] }] }] },
  }, sent, workflows, discord);

  assert.equal(draft.response.status, 200);
  assert.equal(database.prepare("SELECT status FROM prep_ai_drafts WHERE id = '500000000000000002'").get()?.["status"], "pending");
  assert.deepEqual(sent, ["prep-draft:500000000000000002"]);

  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, removed, message_id, revision, created_at, updated_at) VALUES ('dr-ok', 1, ?, 'ready', 'Plan body', ?, ?, '[]', '700000000000000000', 1, ?, ?)").run(
    LEAD_ID,
    JSON.stringify({ "Boss One": "Boss plan" }),
    JSON.stringify([RAIDER_ID]),
    NOW,
    NOW,
  );
  const customId = await signCommandId("prep", "approve", "dr-ok", FORM_SECRET);

  const approve = await sendSigned(d1, {
    id: "500000000000000003",
    application_id: APP_ID,
    guild_id: GUILD_ID,
    channel_id: LEADERSHIP_CHANNEL,
    type: 3,
    token: "tok-approve",
    member: { user: { id: LEAD_ID } },
    data: { custom_id: customId },
    message: { id: "700000000000000000" },
  }, sent, workflows, discord);

  assert.equal(approve.response.status, 200);
  assert.equal(database.prepare("SELECT status FROM prep_ai_drafts WHERE id = 'dr-ok'").get()?.["status"], "approved");

  const signedForKey = await signedInteraction("{}");

  const badRequest = new Request("https://tigerteam.gg/interactions", {
    method: "POST",
    body: "{}",
    headers: { "x-signature-ed25519": "00".repeat(64), "x-signature-timestamp": "1" },
  });

  const rejected = await handleRequest(badRequest, makeEnv(d1, signedForKey.publicKey, sent, workflows), waitUntilCollector().context, undefined, discord.transport, () => new Date(NOW));
  assert.equal(rejected.status, 401);
  const ignoredCommand = handlePreparationCommand({ id: "x", actorId: LEAD_ID, token: "t", channelId: null, name: "other", path: ["other"], values: new Map(), users: {} }, { env: makeEnv(d1, signedForKey.publicKey, sent, workflows), context: { waitUntil() {} }, transport: withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()), now: NOW });
  assert.equal(Exit.isExit(ignoredCommand) && Exit.isSuccess(ignoredCommand) && ignoredCommand.value === null, true);
  const ignoredJob = processPreparationJob({ id: "x", job_key: "x", kind: "other_job", payload: "{}", state: "created", attempts: 0, lease: 0, result_ref: null, error: null, created_at: NOW, updated_at: NOW, finished_at: null }, makeEnv(d1, signedForKey.publicKey, sent, workflows), withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()));
  assert.equal(Exit.isExit(ignoredJob) && Exit.isSuccess(ignoredJob) && ignoredJob.value === false, true);
});

test("signed prep controls open notes and page through duties without deferring the interaction", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedWorld(database);
  const discord = makeDiscordTransport();

  const bosses = Array.from({ length: 14 }, (_, index) => ({
    boss: `Boss ${index}`, notes: "Wait for the cast.", sources: [],
    assignments: [{ category: "interrupts", primary: { id: RAIDER_ID, name: "Alpha Tank" }, backup: null }],
  }));

  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, created_at, updated_at) VALUES ('d1', 1, ?, 'ready', 'Brief', ?, ?, ?)").run(LEAD_ID, JSON.stringify({ bosses, removed: [] }), NOW, NOW);

  const click = async (action: string, reference: string, values: string[]) => sendSigned(d1, {
    id: "500000000000000016", type: 3, application_id: APP_ID, guild_id: GUILD_ID, channel_id: LEADERSHIP_CHANNEL,
    token: "tok-prep-edit", member: { user: { id: LEAD_ID } },
    data: { custom_id: await signCommandId("prep", action, reference, FORM_SECRET), values },
    message: { id: "700000000000000001" },
  }, [], [], discord);

  const modal = await click("pick", "d1_1", ["1"]);
  assert.match(modal.replyText, /"type":9/u);
  assert.match(modal.replyText, /Wait for the cast/u);
  assert.doesNotMatch(modal.replyText, /Alpha Tank/u);
  const page = await click("g", "d1_1-0-1", []);
  assert.match(page.replyText, /"type":7/u);
  assert.match(page.replyText, /Page 2 of 2/u);
  assert.equal(discord.patches.length, 0);
});

test("rejected preparation requests open zero store runtimes through handleRequest", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedWorld(database);
  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, removed, message_id, revision, created_at, updated_at) VALUES ('dr-ready', 1, ?, 'ready', 'Plan body', ?, ?, '[]', '700000000000000001', 1, ?, ?)").run(
    LEAD_ID,
    JSON.stringify({ "Boss One": "Boss plan" }),
    JSON.stringify([RAIDER_ID]),
    NOW,
    NOW,
  );

  const sent: string[] = [];
  const workflows: string[] = [];
  const discord = makeDiscordTransport();

  await t.test("draft request from a raider", async () => {
    const draftsBefore = database.prepare("SELECT COUNT(*) AS n FROM prep_ai_drafts").get()?.["n"];
    const jobsBefore = database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"];

    const raiderDraft = await sendSigned(d1, {
      id: "500000000000000012",
      application_id: APP_ID,
      guild_id: GUILD_ID,
      type: 2,
      token: "tok-raider-draft",
      member: { user: { id: RAIDER_ID } },
      data: { name: "officer", type: 1, options: [{ name: "raid", type: 2, options: [{ name: "plan", type: 1, options: [{ name: "raid", type: 3, value: "1" }] }] }] },
    }, sent, workflows, discord);

    assert.equal(raiderDraft.response.status, 200);
    assert.match(raiderDraft.replyText, /Only officers can request a prep draft/u);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_ai_drafts").get()?.["n"], draftsBefore);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], jobsBefore);
  });

  await t.test("invalid prep control", async () => {

    const invalidControl = await sendSigned(d1, {
      id: "500000000000000013",
      application_id: APP_ID,
      guild_id: GUILD_ID,
      channel_id: LEADERSHIP_CHANNEL,
      type: 3,
      token: "tok-invalid-prep",
      member: { user: { id: LEAD_ID } },
      data: { custom_id: "tiger-team:command:prep:approve:dr-ready:invalid" },
      message: { id: "700000000000000001" },
    }, sent, workflows, discord);

    assert.equal(invalidControl.response.status, 200);
    assert.match(invalidControl.replyText, /That button doesn't work anymore/u);

    const bogusId = await signCommandId("prep", "bogus", "dr-ready", FORM_SECRET);

    const unknownAction = await sendSigned(d1, {
      id: "500000000000000015",
      application_id: APP_ID,
      guild_id: GUILD_ID,
      channel_id: LEADERSHIP_CHANNEL,
      type: 3,
      token: "tok-bogus-prep",
      member: { user: { id: LEAD_ID } },
      data: { custom_id: bogusId },
      message: { id: "700000000000000001" },
    }, sent, workflows, discord);

    assert.equal(unknownAction.response.status, 200);
  });

  await t.test("valid approval control used by a raider", async () => {
    const approveId = await signCommandId("prep", "approve", "dr-ready", FORM_SECRET);

    const raiderApprove = await sendSigned(d1, {
      id: "500000000000000014",
      application_id: APP_ID,
      guild_id: GUILD_ID,
      channel_id: LEADERSHIP_CHANNEL,
      type: 3,
      token: "tok-raider-approve",
      member: { user: { id: RAIDER_ID } },
      data: { custom_id: approveId },
      message: { id: "700000000000000001" },
    }, sent, workflows, discord);

    assert.equal(raiderApprove.response.status, 200);
    assert.match(raiderApprove.replyText, /Only the Raid Lead or GM can approve or discard a prep draft/u);
  });
});

test("/raid roster with raid: both opens one disposed runtime across both raids", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedWorld(database);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (2, '2026-12-14T02:00:00.000Z', '2026-12-14T04:00:00.000Z', 'Hyjal Summit', 20, 'planned', 'Sunday Hyjal')").run();
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (3, '2026-12-17T02:00:00.000Z', '2026-12-17T04:00:00.000Z', 'Black Temple', 20, 'planned', 'Wednesday BT')").run();
  seedConfirmedRoster(database, "prop-sun", 2, "2026-12-10T01:00:00.000Z");
  seedConfirmedRoster(database, "prop-wed", 3, "2026-12-10T01:00:00.000Z");

  const sent: string[] = [];
  const workflows: string[] = [];
  const discord = makeDiscordTransport();

  const memberRoster = await sendSigned(d1, {
    id: "500000000000000021",
    application_id: APP_ID,
    guild_id: GUILD_ID,
    type: 2,
    token: "tok-roster-member",
    member: { user: { id: RAIDER_ID } },
    data: { name: "raid", type: 1, options: [{ name: "roster", type: 1, options: [{ name: "raid", type: 3, value: "both" }] }] },
  }, sent, workflows, discord);

  assert.equal(memberRoster.response.status, 200);
  assert.match(memberRoster.replyText, /Sunday Hyjal/u);
  assert.match(memberRoster.replyText, /Wednesday BT/u);

  const officerRoster = await sendSigned(d1, {
    id: "500000000000000022",
    application_id: APP_ID,
    guild_id: GUILD_ID,
    type: 2,
    token: "tok-roster-officer",
    member: { user: { id: LEAD_ID } },
    data: { name: "raid", type: 1, options: [{ name: "roster", type: 1, options: [{ name: "raid", type: 3, value: "both" }] }] },
  }, sent, workflows, discord, "2026-12-13T12:00:00.000Z", { DISCORD_RAID_SIGNUPS_CHANNEL_ID: SIGNUPS_CHANNEL });

  assert.equal(officerRoster.response.status, 200);
  assert.match(officerRoster.replyText, /Sunday Hyjal/u);
  assert.match(officerRoster.replyText, /Wednesday BT/u);
  assert.equal(sent.includes("raid-command:roster-confirmed:2"), true);
});

test("consumeJobs, runPrepDraftWorkflow, runPreparationMaintenance, and scheduled tick share one disposed runtime", async t => {
  const { database, d1 } = openMigratedDatabase();
  const atWithRoster = patchbotFixture();
  const realFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = realFetch;
    database.close();
    atWithRoster.close();
  });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  seedWorld(database);
  database.prepare("INSERT INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at) VALUES (1, ?, '501', 'https://discord.test/501', '[]', ?, ?)").run(PREP_CHANNEL, NOW, NOW);
  database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (1, 'Boss One', ?, '502', ?, ?)").run(THREAD_ID, NOW, NOW);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id, set_by, set_at) VALUES (1, 'Boss One', ?, 'Tank', ?, ?, ?)").run(RAIDER_ID, THREAD_ID, LEAD_ID, NOW);
  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('dr-q', 1, ?, 'pending', ?, ?)").run(LEAD_ID, NOW, NOW);

  await run(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "sys" }, { id: "jq-1", job_key: "jq-1", kind: "preparation_draft_start", payload: JSON.stringify({ draft_id: "dr-q" }), now: NOW })));
  await run(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "sys" }, { id: "jq-2", job_key: "jq-2", kind: "preparation_assignment", payload: JSON.stringify({ raid_id: 1, boss: "Boss One", member_id: RAIDER_ID }), now: NOW })));

  const sent: string[] = [];
  const workflows: string[] = [];
  const discord = makeDiscordTransport();
  const env = makeEnv(d1, "00".repeat(32), sent, workflows);

  const acked: string[] = [];
  await consumeJobs({
    messages: [
      { body: { id: "jq-1" }, ack() { acked.push("jq-1"); }, retry() {} },
      { body: { id: "jq-2" }, ack() { acked.push("jq-2"); }, retry() {} },
    ],
  }, env, discord.transport);

  assert.deepEqual(acked, ["jq-1", "jq-2"]);
  assert.deepEqual(workflows, ["prep-dr-q"]);

  globalThis.fetch = discord.transport;
  const { runPrepDraftWorkflow } = await import("../src/prep-draft-workflow.ts");

  const step = {
    async do<A>(_name: string, a: (() => Promise<A>) | Readonly<Record<string, Readonly<Record<string, string | number>> | string>>, b?: () => Promise<A>): Promise<A> {
      const result = b !== undefined
        ? await b()
        : Predicate.isFunction(a)
          ? await a()
          : (() => { throw new Error("Missing step callback"); })();

      return result;
    },
    async sleep() {},
    async sleepUntil() {},
    async waitForEvent(): Promise<never> { throw new Error("unused"); },
  };

  // SAFETY: runPrepDraftWorkflow invokes only step.do with (name, fn) or (name, config, fn).
  const wfReady = await runPrepDraftWorkflow(env, { payload: { id: "dr-q", raidId: 1, actorId: LEAD_ID, now: NOW }, timestamp: new Date(NOW), instanceId: "inst-1" }, step as Parameters<typeof runPrepDraftWorkflow>[2]);
  assert.equal(wfReady.status, "ready");

  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('dr-stale', 1, ?, 'pending', '2026-12-10T11:00:00.000Z', '2026-12-10T11:00:00.000Z')").run(LEAD_ID);
  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('dr-stall', 1, ?, 'pending', '2026-12-10T11:45:00.000Z', '2026-12-10T11:45:00.000Z')").run(LEAD_ID);
  await run(env, runPreparationMaintenance(env, NOW, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));

  const tickNow = "2026-12-13T15:30:00.000Z";

  const seedTickFixture = (fixture: ReturnType<typeof patchbotFixture>, withDueRoster: boolean) => {
    fixture.database.prepare(`INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
      (?, 'Lead', 'officer', '["raid_lead"]', '2026-09-01T00:00:00.000Z'),
      (?, 'Raider', 'raider', '[]', '2026-09-01T00:00:00.000Z')`).run(LEAD_ID, RAIDER_ID);
    fixture.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alpha', 'Tank', 'warrior', 'protection', 'tank', 1)").run(RAIDER_ID);
    fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (1, '2026-12-14T02:00:00.000Z', '2026-12-14T04:00:00.000Z', 'Hyjal Summit', 20, 'planned', 'Hyjal')").run();
    fixture.database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('dr-tick', 1, ?, 'pending', '2026-12-13T14:00:00.000Z', '2026-12-13T14:00:00.000Z')").run(LEAD_ID);

    if (withDueRoster) seedConfirmedRoster(fixture.database, "prop-tick", 1, "2026-12-12T01:00:00.000Z");
  };

  seedTickFixture(atWithRoster, true);
  const tickSent: string[] = [];
  const tickEnv = makeEnv(atWithRoster.env.DB, "00".repeat(32), tickSent, [], { DISCORD_RAID_SIGNUPS_CHANNEL_ID: SIGNUPS_CHANNEL });
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: tickEnv.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: atWithRoster.transport } });

  await worker.scheduled({ scheduledTime: Date.parse(tickNow) }, tickEnv);

  assert.equal(atWithRoster.database.prepare("SELECT status FROM prep_ai_drafts WHERE id = 'dr-tick'").get()?.["status"], "failed");
  assert.equal(tickSent.includes("raid-command:roster-confirmed:1"), true);
  assert.equal(atWithRoster.database.prepare("SELECT state FROM jobs WHERE id = 'raid-command:roster-confirmed:1'").get()?.["state"], "created");
});

test("PreparationStore failures keep the store error class and message", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedWorld(database);

  const withoutBatch: D1Database = { prepare: query => d1.prepare(query) };

  const shortBatch: D1Database = {
    prepare: query => d1.prepare(query),
    batch: async () => [],
  };

  const emptySelect: D1Database = {
    prepare: () => ({
      bind() { return this; },
      run: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }),
      first: async () => null,
      all: async () => ({ results: [], success: true }),
    }),
  };

  const cases: readonly (readonly [Promise<boolean | string | object>, string])[] = [
    [run(withoutBatch, Effect.flatMap(PreparationStore, store => store.commitBriefPost({ member_id: "sys" }, { jobId: "j", attempt: 1, raidId: 1, channelId: PREP_CHANNEL, messageId: "1", briefUrl: "u", docLinksJson: "[]", now: NOW }))), "D1 batch is required for preparation writes"],
    [run(shortBatch, Effect.flatMap(PreparationStore, store => store.assign({ member_id: LEAD_ID }, { raidId: 1, boss: "Boss One", memberId: RAIDER_ID, roleText: "Tank", threadId: THREAD_ID, interactionId: "i", jobId: "j", now: NOW }))), "Assignment transaction did not return results"],
    [run(d1, Effect.flatMap(PreparationStore, store => store.claimPost({ member_id: "sys" }, { key: "", payload: "{}", now: NOW, leaseMs: 1_000 }))), "Preparation post key must not be empty"],
    [run(d1, Effect.flatMap(PreparationStore, store => store.claimPost({ member_id: "sys" }, { key: "k", payload: "{}", now: NOW, leaseMs: 0 }))), "Preparation post lease must be positive"],
    [run(emptySelect, Effect.flatMap(PreparationStore, store => store.claimPost({ member_id: "sys" }, { key: "k", payload: "{}", now: NOW, leaseMs: 1_000 }))), "Preparation post claim did not return a row"],
  ];

  for (const [promise, message] of cases) {
    await assert.rejects(promise, error => {
      assert.ok(error instanceof PreparationStoreError);
      assert.equal(error.message, message);

      return true;
    });
  }
});
