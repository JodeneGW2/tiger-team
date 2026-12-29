import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Exit from "effect/Exit";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { signRequestHook } from "@tiger/core/request-hooks";
import { signRunToken } from "@tiger/core/run-token";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { prepareAddonRequest, runAddonSettlementMaintenance, settleRaidsNow } from "../src/addon-api.ts";
import { handleAddonCommand } from "../src/addon-commands.ts";
import { assignHeldEvents } from "../src/addon-ops.ts";
import { handleAddonWebRequest } from "../src/addon-web.ts";
import { advanceAgentEval, prepareAgentEvalRequest, processAgentEvalJob } from "../src/agent-eval.ts";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { applicationDigest } from "../src/application-security.ts";
import { prepareDiscordMention } from "../src/bot-requests.ts";
import { RUN_JOB_KIND, runJobId } from "../src/stores/run-store.ts";
import { failBotRun, processBotRunJob, runBotRunMaintenance } from "../src/bot-runner.ts";
import type { CommandInput } from "../src/command-context.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { handleEventRequest, runEventMaintenance } from "../src/events.ts";
import { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { prepareLootCommand } from "../src/loot-commands.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { handlePrizedWebRequest } from "../src/prized-web.ts";
import type { JobRecord } from "../src/stores/jobs-store.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { boundIn } from "./bound-tools.ts";
import { createInteractionSigner, run, withTestStores, runPrepared, runWithStores } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";

const NOW = "2026-12-18T18:00:00.000Z";

const LATER = "2026-12-19T18:00:00.000Z";

const TS = String(Math.floor(Date.parse(NOW) / 1_000));

const SECRET = "synthetic-form-secret-at-least-32-chars";

const GUILD = "200000000000000001";

const CH = "300000000000000001";

const APP = "100000000000000099";

const M_OFFICER = "100000000000000001";

const M_MEMBER = "100000000000000002";

const SESSION_OFF = "a".repeat(32);

const SESSION_MEM = "b".repeat(32);

const TOKEN_HEX = "c".repeat(64);

const REVISION = "d".repeat(40);

const hookHeaders = async (body: string) => ({
  "x-hook-timestamp": TS,
  "x-hook-signature": await signRequestHook(SECRET, TS, body),
  "Content-Type": "application/json",
});

function makeTransport(withOwner: boolean) {
  const discordFetch: typeof fetch = async input => {
    const url = String(input instanceof Request ? input.url : input);

    if (withOwner && url.endsWith(`/guilds/${GUILD}`)) return Response.json({ id: GUILD, owner_id: M_OFFICER });

    if (url.includes(`/guilds/${GUILD}/members/${M_OFFICER}`)) return Response.json({ user: { id: M_OFFICER, username: "officer" }, roles: [] });

    if (url.includes(`/guilds/${GUILD}/members/${M_MEMBER}`)) return Response.json({ user: { id: M_MEMBER, username: "member" }, roles: [] });

    if (url.includes(`/guilds/${GUILD}/roles`)) return Response.json([]);

    if (url.includes(`/guilds/${GUILD}/channels`)) return Response.json([{ id: CH, name: "general", type: 0, permission_overwrites: [] }]);

    if (url.includes(`/guilds/${GUILD}/emojis`)) return Response.json([]);

    if (url.includes(`/channels/${CH}/typing`)) return new Response(null, { status: 204 });

    if (url.includes(`/channels/${CH}/messages`)) return Response.json({ id: "710000000000000001" });

    if (url.includes(`/channels/${CH}`)) return Response.json({ id: CH, guild_id: GUILD, name: "general", type: 0, permission_overwrites: [] });

    return Response.json({});
  };

  return withDiscordGlobalLimit(discordFetch, createDiscordGlobalLimit());
}

const noopStub = (): EventObjectStub => ({
  async create() { throw new Error("unexpected create"); },
  async read() { return null; },
  async signup() { throw new Error("unexpected signup"); },
  async edit() { throw new Error("unexpected edit"); },
  async transition() { throw new Error("unexpected transition"); },
  async wake() {},
});

const noopEvents: EventNamespace = { getByName: () => noopStub() };

function makeEnv(d1: Env["DB"]): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    ASSETS: {
      fetch: async req => {
        const pathname = new URL(req.url).pathname;

        if (pathname === "/downloads/manifest.json") {
          return Response.json({
            addon: { version: "1.0.0", path: "/downloads/TigerQuartermaster-1.0.0.zip", sha256: "0".repeat(64), size: 10 },
            uploader: { version: "1.0.0" },
          });
        }

        return new Response("ok", { status: 200, headers: { "Content-Type": "text/html" } });
      },
    },
    DISCORD_PUBLIC_KEY: "00".repeat(32),
    DISCORD_CLIENT_SECRET: "s",
    DISCORD_APPLICATION_ID: APP,
    DISCORD_GUILD_ID: GUILD,
    DISCORD_BOT_TOKEN: "t",
    DISCORD_MENTION_HOOK_SECRET: SECRET,
    DISCORD_OFFICERS_CHANNEL_ID: CH,
    DISCORD_RAID_CHANNEL_ID: CH,
    DISCORD_REVIEW_CHANNEL_ID: CH,
    DISCORD_APPLICATIONS_CHANNEL_ID: CH,
    DISCORD_APPLY_CHANNEL_ID: CH,
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    AGENT_RUN_TOKEN_SECRET: SECRET,
    AGENT_EVAL_SECRET: SECRET,
    RELEASE_ID: REVISION,
    FILES: { async get() { return null; } },
    FORM_SECRET: SECRET,
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("no AI"); } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
    PI_AGENT: {
      async startBot() { return { status: "accepted" }; },
      async pollBot() { return { status: "unanswered" }; },
      async completeBotTool() { return { status: "accepted" }; },
      async abortBot() { return true; },
    },
  };
}

type TestDb = ReturnType<typeof openMigratedDatabase>["database"];

async function seed(db: TestDb) {
  db.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Alpha', 'officer', '[\"loot\"]', ?), (?, 'Beta', 'raider', '[]', ?)").run(M_OFFICER, NOW, M_MEMBER, NOW);
  db.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?), (?, ?, ?)").run(await applicationDigest(SESSION_OFF), M_OFFICER, LATER, await applicationDigest(SESSION_MEM), M_MEMBER, LATER);
  db.prepare("INSERT INTO addon_devices (id, member_id, install_name, token_hash, created_at) VALUES ('dev1', ?, 'PC', ?, ?)").run(M_OFFICER, await applicationDigest(TOKEN_HEX), NOW);
}

function seedOpenRun(db: TestDb, runId: string, memberId: string, tag: string) {
  db.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state) VALUES (?, ?, ?, ?, 'hi', ?, '2026-12-18', 'received')").run(runId, memberId, tag, CH, NOW);
  db.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, mentioned, lease_owner, lease_until, created_at, budget) VALUES (?, 'runner', ?, 'running', 1, 'w1', ?, ?, '{}')").run(runId, `${CH}:${memberId}`, LATER, NOW);
}

function makeCommand(id: string, name: string, path: readonly string[], actorId: string): CommandInput {
  return { id, actorId, token: "tok", channelId: CH, guildId: GUILD, name, path, values: new Map(), users: {} };
}

function makeJob(id: string, kind: string, payload: string): JobRecord {
  return { id, job_key: id, kind, payload, state: "enqueued", attempts: 0, lease: 0, result_ref: null, error: null, created_at: NOW, updated_at: NOW, finished_at: null };
}

function singleBatch(jobId: string, acked: string[]): Parameters<typeof consumeJobs>[0] {
  return {
    queue: "jobs",
    messages: [{ body: { id: jobId }, ack() { acked.push(jobId); }, retry() {} }],
  };
}

test("C4-1 entry paths keep their replies and refused paths use no database", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  const ctx = { waitUntil() {} };
  const clock = () => new Date(NOW);
  const transport = makeTransport(true);
  const rawTransport = makeTransport(false);

  async function probe(name: string, { detail, noDb }: { detail: number | string; noDb?: true }, fn: (env: Env, db: TestDb) => Promise<number | string | undefined>) {
    const { database, d1 } = openMigratedDatabase();

    try {
      await seed(database);
      const counted = countD1(d1);
      const env = makeEnv(counted);
      const prevFetch = globalThis.fetch;
      globalThis.fetch = transport;

      try {
        const measured = await counted.measure(() => fn(env, database));

        assert.equal(measured.value, detail, name);

        if (noDb) assert.deepEqual(measured.counts, { statements: 0, batches: 0 }, name);
      } finally {
        globalThis.fetch = prevFetch;
      }
    } finally {
      database.close();
    }
  }

  await probe("addon_api_state_401", { detail: 401, noDb: true }, async env => (await handleRequest(new Request("https://tigerteam.gg/api/addon/state"), env, ctx, undefined, rawTransport, clock)).status);
  await probe("addon_api_state_ok", { detail: 200 }, async env => (await handleRequest(new Request("https://tigerteam.gg/api/addon/state", { headers: { Authorization: `Bearer ${TOKEN_HEX}` } }), env, ctx, undefined, rawTransport, clock)).status);
  await probe("addon_api_link_start", { detail: 200 }, async env => (await handleRequest(new Request("https://tigerteam.gg/api/addon/link/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ install_name: "PC" }) }), env, ctx, undefined, rawTransport, clock)).status);
  await probe("addon_api_orders_401", { detail: 401 }, async env => (await handleRequest(new Request("https://tigerteam.gg/api/addon/orders/available"), env, ctx, undefined, rawTransport, clock)).status);
  await probe("addon_settlement_maint", { detail: "ok" }, env => run(env, runAddonSettlementMaintenance(env, NOW)).then(() => "ok"));
  await probe("addon_web_signed_out", { detail: 200, noDb: true }, async env => (await handleRequest(new Request("https://tigerteam.gg/addon"), env, ctx, undefined, rawTransport, clock)).status);
  await probe("addon_web_member_ok", { detail: 200 }, async env => (await handleRequest(new Request("https://tigerteam.gg/addon", { headers: { Cookie: `tt_event_session=${SESSION_MEM}` } }), env, ctx, undefined, transport, clock)).status);
  await probe("addon_web_officer_ok", { detail: 200 }, async env => (await handleRequest(new Request("https://tigerteam.gg/officers/addon", { headers: { Cookie: `tt_event_session=${SESSION_OFF}` } }), env, ctx, undefined, transport, clock)).status);
  await probe("prized_web_signed_out", { detail: 302, noDb: true }, async env => (await handleRequest(new Request("https://tigerteam.gg/officers/prized"), env, ctx, undefined, rawTransport, clock)).status);
  await probe("prized_web_officer_ok", { detail: 200 }, async env => (await handleRequest(new Request("https://tigerteam.gg/officers/prized", { headers: { Cookie: `tt_event_session=${SESSION_OFF}` } }), env, ctx, undefined, transport, clock)).status);
  await probe("events_signed_out", { detail: 200, noDb: true }, async env => (await handleRequest(new Request("https://tigerteam.gg/events"), env, ctx, undefined, rawTransport, clock)).status);
  await probe("events_api_session_ok", { detail: 200 }, async env => (await handleRequest(new Request("https://tigerteam.gg/events/api/session", { headers: { Cookie: `tt_event_session=${SESSION_OFF}` } }), env, ctx, undefined, transport, clock)).status);
  await probe("events_api_presets_ok", { detail: 200 }, async env => (await handleRequest(new Request("https://tigerteam.gg/events/api/presets", { headers: { Cookie: `tt_event_session=${SESSION_OFF}` } }), env, ctx, undefined, transport, clock)).status);
  await probe("events_maint_with_obj", { detail: "ok" }, env => run(env, runEventMaintenance({ ...env, EVENT_OBJECT: noopEvents }, NOW, transport)).then(() => "ok"));
  await probe("activity_attempt_ok", { detail: 200 }, async env => (await handleRequest(new Request("https://tigerteam.gg/activity/api/attempt", { method: "POST", headers: { Origin: `https://${APP}.discordsays.com`, "Content-Type": "application/json" }, body: "{}" }), env, ctx, undefined, rawTransport, clock)).status);

  await probe("mention_bot_ignored", { detail: 200, noDb: true }, async env => {
    const payload = JSON.stringify({ id: "700000000000000001", guild_id: GUILD, channel_id: CH, author: { id: "900000000000000001", username: "bot", bot: true }, content: "hi", mentions: [] });

    return (await handleRequest(new Request("https://tigerteam.gg/hooks/discord-mention", { method: "POST", headers: await hookHeaders(payload), body: payload }), env, ctx, undefined, rawTransport, clock)).status;
  });

  await probe("mention_accepted", { detail: 200 }, async env => {
    const payload = JSON.stringify({ id: "700000000000000002", guild_id: GUILD, channel_id: CH, author: { id: M_MEMBER, username: "member" }, content: `<@${APP}> hello`, mentions: [{ id: APP }] });

    return (await handleRequest(new Request("https://tigerteam.gg/hooks/discord-mention", { method: "POST", headers: await hookHeaders(payload), body: payload }), env, ctx, undefined, rawTransport, clock)).status;
  });

  await probe("agent_tool_401", { detail: 401, noDb: true }, async env => (await handleRequest(new Request("https://tigerteam.gg/agent-tools/read/read_skill", { method: "POST", body: "{}" }), env, ctx, undefined, rawTransport, clock)).status);

  const member = { requester: M_MEMBER, tag: "Beta", dm: false };
  const officer = { requester: M_OFFICER, tag: "Alpha", dm: true };

  function toolRequest(runId: string, { requester, tag, dm }: typeof member, path: string, callId: string, args: Record<string, string>) {
    return async (env: Env, db: TestDb) => {
      seedOpenRun(db, runId, requester, tag);
      const tok = await signRunToken(SECRET, { v: 1, requester, guild: GUILD, channel: CH, dm, run: runId, exp: Math.floor(Date.parse(NOW) / 1_000) + 300 });

      const request = new Request(`https://tigerteam.gg/agent-tools/${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ callId, arguments: JSON.stringify(args) }),
      });

      return (await handleRequest(request, env, ctx, undefined, transport, clock)).status;
    };
  }

  await probe("agent_tool_read_skill", { detail: 200 }, toolRequest("700000000000000003", member, "read/read_skill", "c1", { name: "loot" }));
  await probe("agent_tool_guild_facts", { detail: 200 }, toolRequest("700000000000000004", member, "read/guild_facts", "c2", { topic: "roster" }));
  await probe("agent_tool_planner", { detail: 200 }, toolRequest("700000000000000005", member, "read/raid_schedule", "c3", {}));
  await probe("agent_tool_boss_strategy", { detail: 200 }, toolRequest("700000000000000006", officer, "read/read_strategy_post", "c4", { boss: "Onyxia" }));
  await probe("agent_tool_survey", { detail: 403 }, toolRequest("700000000000000007", officer, "write/manage_surveys", "c5", { action: "list" }));

  await probe("agent_eval_start", { detail: 202 }, async env => (await handleRequest(new Request("https://tigerteam.gg/agent-eval", { method: "POST", headers: await hookHeaders(REVISION), body: REVISION }), env, ctx, undefined, rawTransport, clock)).status);

  await probe("consume_bot_run_gone", { detail: 1 }, async (env, db) => {
    const runId = "700000000000000099";
    const jobId = runJobId(runId);
    db.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'enqueued', 0, ?, ?)").run(jobId, jobId, RUN_JOB_KIND, JSON.stringify({ message_id: runId }), NOW, NOW);
    const acked: string[] = [];
    await consumeJobs(singleBatch(jobId, acked), env, transport);

    return acked.length;
  });

  await probe("consume_bot_run_cancelled", { detail: 1 }, async (env, db) => {
    const runId = "700000000000000098";
    const jobId = runJobId(runId);
    db.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state) VALUES (?, ?, 'Beta', ?, 'hi', ?, '2026-12-18', 'cancelled')").run(runId, M_MEMBER, CH, NOW);
    db.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, mentioned, created_at, budget) VALUES (?, 'runner', ?, 'queued', 1, ?, '{}')").run(runId, `${CH}:${M_MEMBER}`, NOW);
    db.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'enqueued', 0, ?, ?)").run(jobId, jobId, RUN_JOB_KIND, JSON.stringify({ message_id: runId }), NOW, NOW);
    const acked: string[] = [];
    await consumeJobs(singleBatch(jobId, acked), env, transport);

    return acked.length;
  });

  await probe("bot_run_maintenance_idle", { detail: "ok" }, env => run(env, runBotRunMaintenance(env, rawTransport, NOW)).then(() => "ok"));
  await probe("addon_cmd_link", { detail: 200 }, async env => (await run(env, handleAddonCommand(makeCommand("i1", "addon", ["addon", "link"], M_OFFICER), { env, now: NOW })))?.status);
  await probe("loot_cmd_published", { detail: 200 }, async env => (await runPrepared(env, prepareLootCommand(makeCommand("i2", "qm", ["qm", "published"], M_MEMBER), { env, now: NOW, transport: rawTransport, context: ctx })))?.status);
  await probe("loot_cmd_me", { detail: 200 }, async env => (await runPrepared(env, prepareLootCommand(makeCommand("i3", "qm", ["qm", "me"], M_MEMBER), { env, now: NOW, transport: rawTransport, context: ctx })))?.status);
});

test("C4-1 keeps built tool runtime alive after build returns and disposes cleanly", async t => {
  t.mock.method(console, "info", () => {});
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  await seed(database);
  const counted = countD1(d1);
  const env = makeEnv(counted);
  const transport = makeTransport(true);
  const tracker = trackAllStores(t);
  const runId = "700000000000000010";
  seedOpenRun(database, runId, M_OFFICER, "Alpha");

  const tok = await signRunToken(SECRET, { v: 1, requester: M_OFFICER, guild: GUILD, channel: CH, dm: true, run: runId, exp: Math.floor(Date.parse(NOW) / 1_000) + 300 });

  const prod = await counted.measure(() => handleRequest(
    new Request("https://tigerteam.gg/agent-tools/read/raid_schedule", {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ callId: "life-1", arguments: "{}" }),
    }),
    env,
    { waitUntil() {} },
    undefined,
    transport,
    () => new Date(NOW),
  ));

  assert.equal(prod.value.status, 200);
  assert.equal(tracker.disposes, 1);
  tracker.assertAllReleased();
  tracker.reset();

  const row = { message_id: runId, channel_id: CH, requester_id: M_OFFICER, request_text: "hi", created_at: NOW, reference_id: null };

  const afterBuild = await withTestStores(env, async stores => {
    const built = (await runWithStores(stores, toolbox(env, transport, row, {
      holds: rolesOf("gm"),
      dm: true,
      intake: NO_INTAKE,
      ledger: new PrivacyLedger(),
      question: "hi",
    }))).map(tool => boundIn(stores, tool));

    assert.equal(tracker.disposes, 0);
    const planner = built.find(item => item.definition.function.name === "raid_schedule");
    const strategy = built.find(item => item.definition.function.name === "read_strategy_post");
    const surveys = built.find(item => item.definition.function.name === "manage_surveys");
    assert.ok(planner && strategy && surveys);

    const measured = await counted.measure(async () => [
      await planner.run("{}", { id: "life-2" }),
      await strategy.run(JSON.stringify({ boss: "Onyxia" }), { id: "life-3" }),
      await surveys.run(JSON.stringify({ action: "list" }), { id: "life-4" }),
    ]);

    assert.equal(tracker.disposes, 0);

    return measured;
  });

  assert.equal(afterBuild.value.length, 3);
  assert.ok(afterBuild.counts.statements > 0);
  assert.equal(tracker.disposes, 1);
  tracker.assertAllReleased();
});

test("C4-1 verifies signed component IDs and request guards before opening a runtime", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const env = makeEnv(d1);
  const transport = makeTransport(false);
  const tracker = trackAllStores(t);
  const signer = await createInteractionSigner();
  const signedEnv: Env = { ...env, DISCORD_PUBLIC_KEY: signer.publicKey };
  const ctx = { waitUntil() {} };
  const clock = () => new Date(NOW);

  for (const customId of [
    "tiger-team:command:event:join:1:deadbeef",
    "tiger-team:command:dungeon:open:1:deadbeef",
    "tiger-team:command:request:cancel:1:deadbeef",
  ]) {
    const req = await signer.sign({
      id: "810000000000000002",
      type: 3,
      application_id: APP,
      guild_id: GUILD,
      channel_id: CH,
      token: "tok",
      member: { user: { id: M_MEMBER } },
      data: { custom_id: customId },
      message: { id: "810000000000000012" },
    });

    const forgedRes = await handleRequest(req, signedEnv, ctx, undefined, transport, clock);
    assert.equal(forgedRes.status, 200, customId);
  }

  assert.equal(tracker.opens, 0);

  assert.equal((await handleRequest(new Request("https://tigerteam.gg/agent-tools/bad"), env, ctx, undefined, transport, clock)).status, 404);
  assert.equal((await handleRequest(new Request("https://tigerteam.gg/agent-tools/read/read_skill", { method: "GET" }), env, ctx, undefined, transport, clock)).status, 405);
  assert.equal((await handleRequest(new Request("https://tigerteam.gg/agent-tools/read/read_skill", { method: "POST" }), { ...env, AGENT_RUN_TOKEN_SECRET: undefined }, ctx, undefined, transport, clock)).status, 503);
  assert.equal((await handleRequest(new Request("https://tigerteam.gg/agent-tools/read/read_skill", { method: "POST", headers: { Authorization: "Bearer nope" } }), env, ctx, undefined, transport, clock)).status, 401);
  const tok = await signRunToken(SECRET, { v: 1, requester: M_MEMBER, guild: GUILD, channel: CH, dm: false, run: "700000000000000011", exp: Math.floor(Date.parse(NOW) / 1_000) + 300 });
  assert.equal((await handleRequest(new Request("https://tigerteam.gg/agent-tools/read/read_skill", { method: "POST", headers: { Authorization: `Bearer ${tok}` }, body: "{" }), env, ctx, undefined, transport, clock)).status, 400);
  assert.equal(tracker.opens, 0);

  const { DISCORD_MENTION_HOOK_SECRET: _mentionSecret, ...noMentionEnv } = env;
  const { PI_AGENT: _piAgent, ...noPiEnv } = env;
  const { AGENT_EVAL_SECRET: _evalSecret, ...noEvalEnv } = env;
  const { JOBS: _jobs, ...noJobsEnv } = env;

  assert.equal((await handleRequest(new Request("https://tigerteam.gg/hooks/discord-mention", { method: "POST" }), { ...env, DISCORD_MENTION_HOOK_SECRET: "" }, ctx, undefined, transport, clock)).status, 404);
  assert.equal((await handleRequest(new Request("https://tigerteam.gg/hooks/discord-mention", { method: "POST" }), env, ctx, undefined, transport, clock)).status, 401);
  const plainBody = JSON.stringify({ id: "700000000000000012", guild_id: GUILD, channel_id: CH, author: { id: M_MEMBER, username: "member" }, content: "no ping", mentions: [] });
  assert.equal((await handleRequest(new Request("https://tigerteam.gg/hooks/discord-mention", { method: "POST", headers: await hookHeaders(plainBody), body: plainBody }), env, ctx, undefined, transport, clock)).status, 200);
  assert.equal(tracker.opens, 0);

  assert.equal((await handleRequest(new Request("https://tigerteam.gg/agent-eval", { method: "GET" }), env, ctx, undefined, transport, clock)).status, 404);
  assert.equal((await handleRequest(new Request("https://tigerteam.gg/agent-eval", { method: "POST" }), env, ctx, undefined, transport, clock)).status, 401);
  assert.equal((await handleRequest(new Request("https://tigerteam.gg/agent-eval", { method: "POST", headers: await hookHeaders(REVISION), body: REVISION }), noPiEnv, ctx, undefined, transport, clock)).status, 503);
  assert.equal(tracker.opens, 0);

  const wrongJob = makeJob("j1", "other_kind", "{}");
  assert.ok(Exit.isExit(settleRaidsNow(env, [], NOW)));
  assert.ok(Exit.isExit(assignHeldEvents({ env, now: NOW }, M_OFFICER, 1, "Raid", "bad")));
  const otherAddon = await prepareAddonRequest(new Request("https://tigerteam.gg/api/other"), env, NOW, () => NOW, transport);
  assert.ok(otherAddon.kind === "response" || Exit.isExit(otherAddon.effect));
  assert.ok(Exit.isExit(handleAddonWebRequest(new Request("https://tigerteam.gg/addon"), env, transport, NOW)));
  assert.ok(Exit.isExit(handlePrizedWebRequest(new Request("https://tigerteam.gg/officers/prized"), env, transport, NOW)));
  assert.ok(Exit.isExit(handleEventRequest(new Request("https://tigerteam.gg/other"), env, transport)));
  const { EVENT_OBJECT: _eventObject, ...noEventsEnv } = env;
  assert.ok(Exit.isExit(runEventMaintenance(noEventsEnv, NOW, transport)));
  assert.ok(Exit.isExit(await prepareLootCommand(makeCommand("i4", "other", ["other"], M_MEMBER), { env, now: NOW, transport, context: { waitUntil() {} } })));
  assert.ok(Exit.isExit(await prepareDiscordMention(new Request("https://tigerteam.gg/hooks/discord-mention", { method: "POST" }), noMentionEnv, transport, NOW)));
  assert.ok(Exit.isExit(await prepareAgentEvalRequest(new Request("https://tigerteam.gg/agent-eval", { method: "GET" }), env, NOW)));
  assert.ok(Exit.isExit(advanceAgentEval(noEvalEnv, NOW)));
  assert.ok(Exit.isExit(processAgentEvalJob(wrongJob, env, transport, NOW)));
  assert.ok(Exit.isExit(await prepareAgentTool(new Request("https://tigerteam.gg/agent-tools/bad"), env, transport, NOW)));
  assert.ok(Exit.isExit(processBotRunJob(wrongJob, env, transport, NOW)));
  assert.ok(Exit.isExit(failBotRun(env, transport, wrongJob, NOW)));
  assert.ok(Exit.isExit(runBotRunMaintenance(noJobsEnv, transport, NOW)));
  assert.equal(tracker.opens, 0);
});

test("C4-1 preserves failing-path replies and payload decode errors", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  await seed(database);
  const env = makeEnv(d1);
  const transport = makeTransport(false);

  const mentionBody = JSON.stringify({ id: "700000000000000020", guild_id: GUILD, channel_id: CH, author: { id: M_MEMBER, username: "member" }, content: `<@${APP}> ping`, mentions: [{ id: APP }] });

  const queueDown = await handleRequest(
    new Request("https://tigerteam.gg/hooks/discord-mention", { method: "POST", headers: await hookHeaders(mentionBody), body: mentionBody }),
    { ...env, JOBS: { async send() { throw new Error("queue unavailable"); } } },
    { waitUntil() {} },
    undefined,
    transport,
    () => new Date(NOW),
  );

  assert.equal(queueDown.status, 503);

  const badRunJob = makeJob(runJobId("700000000000000021"), RUN_JOB_KIND, "{bad");
  await assert.rejects(() => run(env, processBotRunJob(badRunJob, env, transport, NOW)));
  await assert.rejects(() => run(env, failBotRun(env, transport, badRunJob, NOW)));

  const badEvalId = "agent-eval:bad:1";
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'agent_eval_case', '{bad', 'enqueued', 0, ?, ?)").run(badEvalId, badEvalId, NOW, NOW);
  await assert.rejects(() => run(env, processAgentEvalJob(makeJob(badEvalId, "agent_eval_case", "{bad"), env, transport, NOW)));
});
