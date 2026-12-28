import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { PRIMARY_TEXT_MODEL } from "@tiger/core/text-model";
import * as Effect from "effect/Effect";
import { Hex } from "effect/encoding";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { signCommandId } from "../src/command-context.ts";
import { decodeEventInput } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import type { Env } from "../src/index.ts";
import { StrategyStore } from "../src/stores/strategy-store.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { setEventLeaseClock } from "./event-lease-clock.ts";
import { boundTool } from "./bound-tools.ts";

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
  { guildCraftsTool, runGuildCrafts },
  { raidContext, strategyRef, strategyRevision },
  {
    beginEventRepeatCreate,
    confirmEventRepeatCreate,
    confirmEventRepeatOccurrence,
    dismissEventRepeatCreate,
    finishEventRepeatCreate,
    getEventRepeatCreate,
    listEventRepeatCreates,
    runEventRepeatMaintenance,
  },
  { consumeJobs, handleRequest },
  { runPreparationMaintenance },
  { runWelcomeBoard },
  { run },
] = await Promise.all([
  import("../src/cartridges/guild-crafts/runtime.ts"),
  import("../src/boss-strategy-commands.ts"),
  import("../src/events-repeat.ts"),
  import("../src/index.ts"),
  import("../src/preparation-commands.ts"),
  import("../src/welcome-board.ts"),
  import("./run-effect.ts"),
]);

const NOW = "2026-12-10T12:00:00.000Z";

const FUTURE = "2026-12-13T02:00:00.000Z";

const END = "2026-12-13T04:00:00.000Z";

const APP_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const PREP_CHANNEL = "300000000000000010";

const LEAD_CHANNEL = "300000000000000011";

const APPLY_CHANNEL = "300000000000000012";

const THREAD_ID = "300000000000000013";

const LEAD_ID = "400000000000000001";

const RAIDER_ID = "400000000000000002";

const SECRET = "synthetic-form-secret-at-least-32-chars";

const CLASS_SLUGS = ["warrior", "paladin", "hunter", "rogue", "priest", "shaman", "mage", "warlock", "druid"] as const;

const REPEAT_INPUT = decodeEventInput({
  title: "Rep",
  description: "",
  startsAt: FUTURE,
  endsAt: END,
  timeZone: "America/Chicago",
  channelId: PREP_CHANNEL,
  status: "published",
  repeat: { frequency: "weekly", interval: 1, count: 2 },
  options: [{ id: "yes", label: "Yes", capacity: null }],
});

const unexpected = async (): Promise<never> => {
  throw new Error("unexpected event object call");
};

const EMPTY_OBJECTS: EventNamespace = {
  getByName(): EventObjectStub {
    return {
      create: unexpected,
      peekCreate: async () => null,
      read: unexpected,
      signup: unexpected,
      edit: unexpected,
      transition: unexpected,
      wake: unexpected,
    };
  },
};

function requestUrl(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : input instanceof URL ? input.toString() : input;
}

function seedWorld(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare(`INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
    (?, 'Lead', 'officer', '["raid_lead"]', '2026-09-01T00:00:00.000Z'),
    (?, 'Raider', 'raider', '[]', '2026-09-01T00:00:00.000Z')`).run(LEAD_ID, RAIDER_ID);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alpha', 'Tank', 'warrior', 'protection', 'tank', 1)").run(RAIDER_ID);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (1, ?, ?, 'Hyjal Summit', 20, 'planned', 'Hyjal')").run(FUTURE, END);
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'Boss One', 1, 'progress')").run();
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', '2026-12-09T00:00:00.000Z')").run(RAIDER_ID);
  database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key) VALUES ('d1', 'Guide', 'https://example.test/g', 'public', 'kb/d1')").run();
}

async function signed(body: string): Promise<{ readonly publicKey: string; readonly request: Request }> {
  const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, new TextEncoder().encode(timestamp + body));
  const rawKey = await crypto.subtle.exportKey("raw", keyPair.publicKey);

  return {
    publicKey: Hex.encode(new Uint8Array(rawKey)),
    request: new Request("https://tigerteam.gg/interactions", {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-signature-ed25519": Hex.encode(new Uint8Array(signature)),
        "x-signature-timestamp": timestamp,
      },
    }),
  };
}

function makeTransport(): typeof fetch {
  let sequence = 600_000_000_000_000_000n;

  return async (input, init) => {
    const url = requestUrl(input);
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "GET" && url.includes("/emojis")) {
      return Response.json(CLASS_SLUGS.map((slug, index) => ({ id: String(900_000_000_000_000_000 + index), name: `class_${slug}` })));
    }

    if (method === "GET" && url.includes("/messages/pins")) return Response.json({ items: [] });

    if (method === "GET" && url.includes("/messages")) return Response.json([]);

    if (method === "GET" && url.includes("/channels/")) {
      return Response.json({ id: PREP_CHANNEL, guild_id: GUILD_ID, type: 0, last_message_id: null, name: "prep", permission_overwrites: [] });
    }

    if (method === "GET" && url.endsWith("/roles")) {
      return Response.json([{ id: GUILD_ID, permissions: String((1n << 10n) | (1n << 11n) | (1n << 16n)) }]);
    }

    if (method === "GET" && url.includes("/members/")) return Response.json({ roles: [] });

    if (method === "GET" && url.includes("/guilds/")) return Response.json({ id: GUILD_ID, owner_id: "owner" });

    if (method === "POST" && url.endsWith("/users/@me/channels")) return Response.json({ id: "300000000000000099" });

    if (method === "POST" && url.endsWith("/messages")) {
      sequence += 1n;

      return Response.json({ id: String(sequence), channel_id: PREP_CHANNEL });
    }

    if (method === "POST" && url.endsWith("/threads")) return Response.json({ id: THREAD_ID });

    if (method === "PATCH") return Response.json({ id: String(sequence), channel_id: PREP_CHANNEL });

    if (method === "PUT") return new Response(null, { status: 204 });

    return new Response("not found", { status: 404 });
  };
}

function makeEnv(d1: D1Database, publicKey: string, workflows: string[] = []): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    DISCORD_BOT_TOKEN: "tok",
    DISCORD_PUBLIC_KEY: publicKey,
    DISCORD_CLIENT_SECRET: "sec",
    DISCORD_APPLICATION_ID: APP_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_PREP_CHANNEL_ID: PREP_CHANNEL,
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: LEAD_CHANNEL,
    DISCORD_APPLY_CHANNEL_ID: APPLY_CHANNEL,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: "https://example.test",
    ASSETS: { async fetch() { return Response.json([]); } },
    FILES: { async get(key) { return { async text() { return `Body ${key}`; } }; } },
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    PREP_DRAFT: {
      async createBatch(items) {
        for (const item of items) workflows.push(item.id);

        return items.map(item => ({ id: item.id }));
      },
    },
    AI_PREP_MODEL: PRIMARY_TEXT_MODEL,
    AI: { async run() { return { choices: [{ message: { content: "{}" } }] }; } },
  };
}

test("C2-4 main paths run", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedWorld(database);
  const transport = makeTransport();

  const send = async (body: string): Promise<number> => {
    const signedRequest = await signed(body);
    const pending: Promise<unknown>[] = [];

    const response = await handleRequest(
      signedRequest.request,
      makeEnv(d1, signedRequest.publicKey),
      { waitUntil(promise: Promise<unknown>) { pending.push(promise); } },
      undefined,
      transport,
      () => new Date(NOW),
    );

    await Promise.all(pending);

    return response.status;
  };

  await assert.rejects(() => run(d1, runGuildCrafts({ memberId: " ", now: NOW, input: { query: "Bag" } })));
  const outsider = await run(d1, runGuildCrafts({ memberId: "outsider", now: NOW, input: { query: "Bag" } }));
  assert.equal(outsider.outcome, "refused");
  const active = await run(d1, runGuildCrafts({ memberId: RAIDER_ID, now: NOW, input: { query: "Bag" } }));
  assert.equal(active.outcome, "empty");
  await boundTool(d1, guildCraftsTool(RAIDER_ID, NOW)).run("{}");

  const draft = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({
    strategy: {
      v: 1,
      boss: "Attumen",
      phases: [{ name: "P1", lines: ["Stack"] }],
      cooldowns: [],
      pull_check: { buffs: [], consumables: [], resistances: [] },
    },
    threadId: THREAD_ID,
    draftedBy: LEAD_ID,
    now: NOW,
  })));

  assert.equal(await run(d1, raidContext({ ...draft, raid_id: null })), undefined);
  assert.equal(await run(d1, raidContext({ ...draft, raid_id: 1 })), `Hyjal · <t:${Date.parse(FUTURE) / 1_000}:F>`);
  assert.equal(await send(JSON.stringify({ id: "500000000000000001", application_id: APP_ID, guild_id: GUILD_ID, type: 3, token: "t1", member: { user: { id: LEAD_ID } }, data: { custom_id: "tiger-team:command:strat:confirm:1:bad" }, message: { id: "700000000000000001" } })), 200);
  const stratConfirmId = await signCommandId("strat", "confirm", strategyRef(draft.id, await strategyRevision(draft.strategy)), SECRET);
  assert.equal(await send(JSON.stringify({ id: "500000000000000002", application_id: APP_ID, guild_id: GUILD_ID, type: 3, token: "t2", member: { user: { id: RAIDER_ID } }, data: { custom_id: stratConfirmId }, message: { id: "700000000000000001" } })), 200);
  assert.equal(await send(JSON.stringify({ id: "500000000000000003", application_id: APP_ID, guild_id: GUILD_ID, type: 3, token: "t3", member: { user: { id: LEAD_ID } }, data: { custom_id: stratConfirmId }, message: { id: "700000000000000001" } })), 200);
  assert.equal(database.prepare("SELECT status FROM boss_strategies WHERE id = ?").get(draft.id)?.["status"], "live");

  const badBegin = await run(d1, beginEventRepeatCreate(EMPTY_OBJECTS, { actorId: LEAD_ID, key: "k", input: REPEAT_INPUT, occurrenceIds: ["bad"], now: NOW }));
  assert.equal(badBegin.kind, "denied");
  const begun = await run(d1, beginEventRepeatCreate(EMPTY_OBJECTS, { actorId: LEAD_ID, key: "k", input: REPEAT_INPUT, occurrenceIds: ["1111111111111111", "2222222222222222"], now: NOW }));
  assert.equal(begun.kind, "ok");
  assert.ok(begun.claim.leaseOwner !== null);
  const expiredLeaseOwner = begun.claim.leaseOwner;

  setEventLeaseClock(database, () => Date.parse("2026-12-10T12:10:00.000Z"));
  const confirmExpired = await run(d1, confirmEventRepeatCreate(begun.claim, NOW));
  assert.equal(confirmExpired.kind, "denied");
  const occInvalid = await run(d1, confirmEventRepeatOccurrence({ writer: { batchId: "bad", leaseOwner: "x", resumed: false }, eventId: "1111111111111111", creatorId: LEAD_ID, channelId: PREP_CHANNEL, nowMs: Date.parse(NOW) }));
  assert.equal(occInvalid.kind, "denied");
  const occExpired = await run(d1, confirmEventRepeatOccurrence({ writer: { batchId: "1111111111111111", leaseOwner: expiredLeaseOwner, resumed: false }, eventId: "1111111111111111", creatorId: LEAD_ID, channelId: PREP_CHANNEL, nowMs: Date.parse(NOW) }));
  assert.equal(occExpired.kind, "denied");
  assert.deepEqual(await run(d1, listEventRepeatCreates(LEAD_ID, [], "open", NOW)), []);
  await run(d1, listEventRepeatCreates(LEAD_ID, [PREP_CHANNEL], "open", NOW));
  assert.equal(await run(d1, getEventRepeatCreate("bad")), null);
  await run(d1, finishEventRepeatCreate(begun.claim, { kind: "completed", now: NOW }));
  assert.deepEqual(await run(d1, dismissEventRepeatCreate("bad", NOW)), { kind: "not_found" });
  assert.deepEqual(await run(d1, dismissEventRepeatCreate("aaaaaaaaaaaaaaaa", NOW)), { kind: "not_found" });
  await run(d1, runEventRepeatMaintenance(EMPTY_OBJECTS, NOW));

  assert.equal(await send(JSON.stringify({ id: "500000000000000005", application_id: APP_ID, guild_id: GUILD_ID, type: 2, token: "t5", member: { user: { id: LEAD_ID } }, data: { name: "raid", type: 1, options: [{ name: "plan", type: 1 }] } })), 200);
  assert.equal(await send(JSON.stringify({ id: "500000000000000006", application_id: APP_ID, guild_id: GUILD_ID, type: 2, token: "t6", member: { user: { id: LEAD_ID } }, data: { name: "officer", type: 1, options: [{ name: "raid", type: 2, options: [{ name: "plan", type: 1, options: [{ name: "raid", type: 3, value: "1" }] }] }] } })), 200);

  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, removed, message_id, revision, created_at, updated_at) VALUES ('dr-ok', 1, ?, 'ready', 'Body', ?, ?, '[]', '700000000000000000', 1, ?, ?)").run(LEAD_ID, JSON.stringify({ "Boss One": "Plan" }), JSON.stringify([RAIDER_ID]), NOW, NOW);
  const approveId = await signCommandId("prep", "approve", "dr-ok", SECRET);
  assert.equal(await send(JSON.stringify({ id: "500000000000000007", application_id: APP_ID, guild_id: GUILD_ID, channel_id: LEAD_CHANNEL, type: 3, token: "t7", member: { user: { id: LEAD_ID } }, data: { custom_id: "tiger-team:command:prep:approve:dr-ok:invalid" }, message: { id: "700000000000000000" } })), 200);
  assert.equal(await send(JSON.stringify({ id: "500000000000000008", application_id: APP_ID, guild_id: GUILD_ID, channel_id: LEAD_CHANNEL, type: 3, token: "t8", member: { user: { id: LEAD_ID } }, data: { custom_id: approveId }, message: { id: "700000000000000000" } })), 200);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs").get()?.["n"], 1);
  assert.equal(database.prepare("SELECT status FROM prep_ai_drafts WHERE id = 'dr-ok'").get()?.["status"], "approved");

  const workflows: string[] = [];
  const queueEnv = makeEnv(d1, "00".repeat(32), workflows);
  await consumeJobs({ messages: [{ body: { id: "prep-draft:500000000000000006" }, ack() {}, retry() {} }] }, queueEnv, transport);
  assert.deepEqual(workflows, ["prep-500000000000000006"]);

  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('dr-stale', 1, ?, 'pending', '2026-12-10T11:00:00.000Z', '2026-12-10T11:00:00.000Z')").run(LEAD_ID);
  const maintEnv = makeEnv(d1, "00".repeat(32));
  await run(d1, runPreparationMaintenance(maintEnv, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT status FROM prep_ai_drafts WHERE id = 'dr-stale'").get()?.["status"], "failed");
});

test("C2-4 leased repeat and welcome board paths run", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  setEventLeaseClock(database, () => Date.parse(NOW));

  const begun = await run(d1, beginEventRepeatCreate(EMPTY_OBJECTS, {
    actorId: LEAD_ID,
    key: "k",
    input: REPEAT_INPUT,
    occurrenceIds: ["1111111111111111", "2222222222222222"],
    now: NOW,
  }));

  assert.equal(begun.kind, "ok");
  assert.ok(begun.claim.leaseOwner !== null);
  const leaseOwner = begun.claim.leaseOwner;

  const confirmCreate = await run(d1, confirmEventRepeatCreate(begun.claim, NOW));
  assert.equal(confirmCreate.kind, "ok");
  const confirmOcc = await run(d1, confirmEventRepeatOccurrence({ writer: { batchId: "1111111111111111", leaseOwner, resumed: false }, eventId: "1111111111111111", creatorId: LEAD_ID, channelId: PREP_CHANNEL, nowMs: Date.parse(NOW) }));
  assert.equal(confirmOcc.kind, "ok");
  await run(d1, finishEventRepeatCreate(begun.claim, { kind: "stopped", committedCount: 1, failedIndex: 1, failureKind: "unavailable_evidence", now: NOW }));
  await run(d1, runEventRepeatMaintenance(EMPTY_OBJECTS, "2026-12-10T12:05:00.000Z"));

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, crew) VALUES ('m1', 'One', 'raider', '[]', '2026-01-01T00:00:00Z', 'onyx')").run();
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('m1', 'Alpha', 'Tank', 'warrior', 'protection', 'tank', 1)").run();

  const welcomeTransport: typeof fetch = async (input, init) => {
    const url = requestUrl(input);
    const method = init?.method ?? "GET";

    if (url.endsWith("/emojis")) return Response.json(CLASS_SLUGS.map((slug, index) => ({ id: `90000000000000000${index}`, name: `tt_${slug}` })));

    if (url.includes("/messages/pins")) return Response.json({ items: [] });

    if (url.includes("/messages?")) return Response.json([]);

    if (method === "POST") return Response.json({ id: "201", channel_id: PREP_CHANNEL, author: { id: "100", bot: true }, pinned: false });

    return new Response(null, { status: 204 });
  };

  const welcomeEnv = {
    DISCORD_BOT_TOKEN: "t",
    DISCORD_GUILD_ID: "200",
    DISCORD_APPLICATION_ID: "100",
    DISCORD_APPLY_CHANNEL_ID: PREP_CHANNEL,
    PUBLIC_SITE_ORIGIN: "https://example.test",
  };

  await run(d1, runWelcomeBoard(welcomeEnv, NOW, withDiscordGlobalLimit(welcomeTransport, createDiscordGlobalLimit())));
  assert.ok(database.prepare("SELECT value FROM settings WHERE key = 'welcome_seat_board'").get() !== undefined);
  await run(d1, runWelcomeBoard(welcomeEnv, NOW, withDiscordGlobalLimit(welcomeTransport, createDiscordGlobalLimit())));
  await run(d1, runWelcomeBoard(welcomeEnv, "2026-12-10T12:05:00.000Z", withDiscordGlobalLimit(welcomeTransport, createDiscordGlobalLimit())));
});
