import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { createSentryTelemetry, type SentryClient } from "@tiger/core/sentry-sink";
import { ChannelContextStore } from "../src/stores/channel-context-store.ts";
import { GuildSyncStore } from "../src/stores/guild-sync-store.ts";
import { PullStore } from "../src/stores/pull-store.ts";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { applicationDigest } from "../src/application-security.ts";
import { RUN_JOB_KIND, runJobId } from "../src/stores/run-store.ts";
import { signCommandId } from "../src/command-context.ts";
import type { Env } from "../src/index.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { memoryStorage, TestSocket } from "./standby-fixture.ts";
import { createInteractionSigner, runExit } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";

const CLOUDFLARE_STUB = "data:text/javascript,export class DurableObject{constructor(c,e){this.ctx=c;this.env=e;}}export class WorkflowEntrypoint{constructor(c,e){this.ctx=c;this.env=e;}}export const env={};";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: CLOUDFLARE_STUB, shortCircuit: true };

    return next(specifier, context);
  },
});

after(() => {
  hooks.deregister();
});

const [
  { handleRequest, consumeJobs, default: worker },
  { EventObject },
  { decodeEventInput, roleOptions },
  { DiscordStandby },
  { runPrepDraftWorkflow },
  { handleLedgerRequest },
  { handleStrategiesRequest },
  { runAwayDraftCreate, runAwayDraftGet, runAwayDraftEdit },
] = await Promise.all([
  import("../src/index.ts"),
  import("../src/events-object.ts"),
  import("../src/events-domain.ts"),
  import("../src/discord-standby.ts"),
  import("../src/prep-draft-workflow.ts"),
  import("../src/addon-ledger.ts"),
  import("../src/addon-strategies.ts"),
  import("../src/away-draft-action.ts"),
]);

const NOW = "2026-12-18T18:00:00.000Z";

const LATER = "2026-12-19T18:00:00.000Z";

const SECRET = "synthetic-form-secret-at-least-32-chars";

const GUILD = "200000000000000001";

const CH = "300000000000000001";

const APP = "100000000000000099";

const M_OFFICER = "100000000000000001";

const M_MEMBER = "100000000000000002";

const SESSION_MEM = "b".repeat(32);

const TOKEN_HEX = "c".repeat(64);

const transport: typeof fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");

  if (url.endsWith("/users/@me")) return Response.json({ id: APP });

  if (url.endsWith(`/guilds/${GUILD}`)) return Response.json({ id: GUILD, owner_id: M_OFFICER });

  if (url.includes(`/guilds/${GUILD}/members/${M_OFFICER}`)) return Response.json({ user: { id: M_OFFICER, username: "officer" }, roles: [] });

  if (url.includes(`/guilds/${GUILD}/members/${M_MEMBER}`)) return Response.json({ user: { id: M_MEMBER, username: "member" }, roles: [] });

  if (url.includes(`/guilds/${GUILD}/roles`)) return Response.json([]);

  if (url.includes(`/guilds/${GUILD}/channels`)) return Response.json([{ id: CH, name: "general", type: 0, permission_overwrites: [] }]);

  if (url.includes(`/guilds/${GUILD}/emojis`)) return Response.json([]);

  if (url.includes("/webhooks/")) return Response.json({ id: "710000000000000002" });

  if (url.includes(`/channels/${CH}/messages`)) {
    return method === "GET" ? Response.json([]) : Response.json({ id: "710000000000000001", channel_id: CH });
  }

  if (url.includes(`/channels/${CH}`)) return Response.json({ id: CH, guild_id: GUILD, name: "general", type: 0, permission_overwrites: [] });

  return Response.json({});
};

const makeStep = () => ({
  async do<A>(_name: string, a: (() => Promise<A>) | Readonly<Record<string, Readonly<Record<string, string | number>> | string>>, b?: () => Promise<A>): Promise<A> {
    if (b !== undefined) return b();

    if (Predicate.isFunction(a)) return a();
    throw new Error("Missing step callback");
  },
  async sleep() {},
  async sleepUntil() {},
  async waitForEvent(): Promise<never> { throw new Error("unused"); },
});

async function makeFixture(publicKeyHex: string) {
  const { database, d1 } = openMigratedDatabase();
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Alpha', 'officer', '[\"loot\",\"raid_lead\"]', ?), (?, 'Beta', 'raider', '[]', ?)").run(M_OFFICER, NOW, M_MEMBER, NOW);
  database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(await applicationDigest(SESSION_MEM), M_MEMBER, LATER);
  database.prepare("INSERT INTO addon_devices (id, member_id, install_name, token_hash, created_at) VALUES ('dev1', ?, 'PC', ?, ?)").run(M_OFFICER, await applicationDigest(TOKEN_HEX), NOW);
  const counted = countD1(d1);

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: counted,
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    ASSETS: {
      fetch: async req => new URL(req.url).pathname === "/kb.json"
        ? Response.json([])
        : Response.json({ addon: { version: "1.0.0", path: "/downloads/a.zip", sha256: "0".repeat(64), size: 10 }, uploader: { version: "1.0.0" } }),
    },
    DISCORD_PUBLIC_KEY: publicKeyHex,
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
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: CH,
    AGENT_RUN_TOKEN_SECRET: SECRET,
    AGENT_EVAL_SECRET: SECRET,
    RELEASE_ID: "d".repeat(40),
    FILES: { async get() { return null; } },
    FORM_SECRET: SECRET,
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { return { response: "{\"draft\":\"ok\",\"public_summary\":\"ok\"}" }; } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
    PI_AGENT: {
      async startBot() { return { status: "accepted" }; },
      async pollBot() { return { status: "unanswered" }; },
      async completeBotTool() { return { status: "accepted" }; },
      async abortBot() { return true; },
    },
  };

  return { database, counted, env, close: () => { database.close(); } };
}

const SCHEDULED_TICKS = [
  "addon diagnostics", "planner checks", "knowledge index", "request index",
  "history cleanup", "daily digest", "agent usage report", "funnel report",
  "role reconciliation", "welcome board", "loot standings board",
] as const;

function seedScheduledTicks(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  for (const name of SCHEDULED_TICKS) {
    database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')").run(`tick:${name}`, NOW, NOW);
  }
}

function scheduledBaseEnv(env: Env): Env {
  return {
    ...env,
    DISCORD_PATCHBOT_CHANNEL_ID: "",
    DISCORD_CHANGELOG_CHANNEL_ID: "",
    DISCORD_SURVEY_RESULTS_FORUM_ID: "",
    DISCORD_LIVE_PULLS_FORUM_ID: "",
    DISCORD_STANDBY: "off",
  };
}

function makeScheduledFetch(override?: (url: string, method: string) => Response | undefined): typeof fetch {
  return async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");

    if (!url.includes("discord.com")) return new Response("<rss version=\"2.0\"><channel></channel></rss>", { status: 200, headers: { "Content-Type": "application/xml" } });

    if (url.includes("/applications/") && url.endsWith("/commands")) return Response.json([]);

    if (url.includes(`/guilds/${GUILD}/members?`)) {
      return Response.json([{ user: { id: M_OFFICER, username: "Alpha" }, nick: "Alpha", roles: [] }]);
    }

    const custom = override?.(url, method);

    if (custom !== undefined) return custom;

    return transport(input, init);
  };
}

function makeSentry() {
  const captured: { readonly exception: Error; readonly tags: Readonly<Record<string, string>>; readonly fingerprint: string[] }[] = [];
  const events: string[] = [];
  const spans: string[] = [];

  const client: SentryClient = {
    captureException(exception, hint) {
      captured.push({ exception, tags: hint.tags, fingerprint: hint.fingerprint });
    },
    logger: {
      info(name) { events.push(name); },
    },
    startSpan(options, run) {
      spans.push(options.name);

      return run();
    },
  };

  return { captured, events, spans, telemetry: createSentryTelemetry(client) };
}

test("C5-1 main entry paths keep their results", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const realFetch = globalThis.fetch;
  globalThis.fetch = transport;
  t.after(() => { globalThis.fetch = realFetch; });

  const { publicKey: pubHex, sign: signInteraction } = await createInteractionSigner();
  const clock = () => new Date(NOW);

  const check = async (
    name: string,
    expected: number | string,
    fn: (fixture: Awaited<ReturnType<typeof makeFixture>>) => Promise<number | string>,
  ) => {
    const fixture = await makeFixture(pubHex);

    try {
      const measured = await fixture.counted.measure(() => fn(fixture));
      assert.equal(measured.value, expected, name);
    } finally {
      fixture.close();
    }
  };

  await check("http_addon_api_state", 200, async ({ env }) =>
    (await handleRequest(new Request("https://tigerteam.gg/api/addon/state", { headers: { Authorization: `Bearer ${TOKEN_HEX}` } }), env, { waitUntil() {} }, undefined, transport, clock)).status);

  await check("http_addon_web", 200, async ({ env }) =>
    (await handleRequest(new Request("https://tigerteam.gg/addon", { headers: { Cookie: `tt_event_session=${SESSION_MEM}` } }), env, { waitUntil() {} }, undefined, transport, clock)).status);

  await check("http_events_session", 200, async ({ env }) =>
    (await handleRequest(new Request("https://tigerteam.gg/events/api/session", { headers: { Cookie: `tt_event_session=${SESSION_MEM}` } }), env, { waitUntil() {} }, undefined, transport, clock)).status);

  await check("http_slash_me_settings", 200, async ({ env }) => {
    const pending: Promise<void>[] = [];
    const req = await signInteraction({ id: "800000000000000001", application_id: APP, guild_id: GUILD, channel_id: CH, token: "tok", type: 2, member: { user: { id: M_MEMBER, username: "Beta" } }, data: { name: "me", options: [{ type: 1, name: "settings", options: [{ type: 3, name: "timezone", value: "America/Chicago" }] }] } });
    const res = await handleRequest(req, env, { waitUntil(work) { pending.push(work); } }, undefined, transport, clock);
    await Promise.allSettled(pending);

    return res.status;
  });

  await check("http_component_news_toggle", 200, async ({ env }) => {
    const pending: Promise<void>[] = [];
    const customId = await signCommandId("news", "toggle", "1", SECRET);
    const req = await signInteraction({ id: "800000000000000002", application_id: APP, guild_id: GUILD, channel_id: CH, token: "tok", type: 3, member: { user: { id: M_MEMBER, username: "Beta" } }, data: { custom_id: customId } });
    const res = await handleRequest(req, env, { waitUntil(work) { pending.push(work); } }, undefined, transport, clock);
    await Promise.allSettled(pending);

    return res.status;
  });

  await check("queue_two_jobs", 2, async ({ database, env }) => {
    const r1 = "900000000000000001";
    const r2 = "900000000000000002";
    const j1 = runJobId(r1);
    const j2 = runJobId(r2);
    database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'enqueued', 0, ?, ?), (?, ?, ?, ?, 'enqueued', 0, ?, ?)")
      .run(j1, j1, RUN_JOB_KIND, JSON.stringify({ message_id: r1 }), NOW, NOW, j2, j2, RUN_JOB_KIND, JSON.stringify({ message_id: r2 }), NOW, NOW);
    let acks = 0;

    await consumeJobs({
      queue: "jobs",
      messages: [
        { body: { id: j1 }, ack() { acks += 1; }, retry() {} },
        { body: { id: j2 }, ack() { acks += 1; }, retry() {} },
      ],
    }, env, transport);

    return acks;
  });

  await check("scheduled_minute_tick", "ok", async ({ env }) => {
    await worker.scheduled({ scheduledTime: Date.parse("2026-12-18T18:01:00.000Z") }, { ...env, WCL_CLIENT_ID: "id", WCL_CLIENT_SECRET: "sec", WCL_GUILD_ID: "1" });

    return "ok";
  });

  {
    const fixture = await makeFixture(pubHex);

    try {
      let alarm: number | null = null;
      const storage = { sql: sqliteEventSql(), setAlarm: async (at: number) => { alarm = at; }, getAlarm: async () => alarm, deleteAlarm: async () => { alarm = null; } };
      const obj: InstanceType<typeof EventObject> = Reflect.construct(EventObject, [{ storage, waitUntil() {} }, fixture.env]);
      const input = decodeEventInput({ title: "Parity Run", description: "Synth", startsAt: "2027-02-10T02:00:00.000Z", endsAt: "2027-02-10T04:00:00.000Z", timeZone: "America/Chicago", channelId: CH, status: "published", options: [{ id: "yes", label: "Yes", capacity: null }] });
      const created = await fixture.counted.measure(() => obj.create("1234567890abcdef", input, M_MEMBER, NOW));
      assert.ok("event" in created.value);
      await obj.alarm();
    } finally {
      fixture.close();
    }
  }

  await check("workflow_prep_draft", "failed", async ({ database, env }) => {
    database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (1, '2027-02-10T02:00:00.000Z', '2027-02-10T04:00:00.000Z', 'Vault', 40, 'planned', 'Vault')").run();
    database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('dr-1', 1, ?, 'pending', ?, ?)").run(M_OFFICER, NOW, NOW);
    const step = makeStep();
    // SAFETY: runPrepDraftWorkflow invokes only step.do with (name, fn) or (name, config, fn).
    const res = await runPrepDraftWorkflow(env, { payload: { id: "dr-1", raidId: 1, actorId: M_OFFICER, now: NOW }, timestamp: new Date(NOW), instanceId: "i1" }, step as Parameters<typeof runPrepDraftWorkflow>[2]);

    return res.status;
  });

  await check("standby_mention", 202, async ({ env }) => {
    const mem = memoryStorage();
    const pending: Promise<void>[] = [];
    const standby = new DiscordStandby({ env, storage: mem.storage, transport, connect: () => new TestSocket(), background: work => { pending.push(work); }, clock: () => Date.parse(NOW) });
    const res = await standby.handle({ type: "event", message: { id: "910000000000000001", channel_id: CH, guild_id: GUILD, content: `<@${APP}> hello`, author: { id: M_MEMBER, username: "Beta", bot: false }, mentions: [{ id: APP }] } });

    for (let index = 0; index < 4; index += 1) await Promise.allSettled(pending.splice(0));

    return res.status;
  });
});

test("C5-1 converts unexpected defects in handleLedgerRequest and handleStrategiesRequest into HTTP 503", async t => {
  const errorSpy = t.mock.method(console, "error", () => {});
  const fixture = await makeFixture("00".repeat(32));

  try {
    const throwingRequest = (url: string): Request => {
      const request = new Request(url);

      Object.defineProperty(request, "headers", {
        get() { throw new Error("synthetic defect"); },
      });

      return request;
    };

    const ledgerExit = await runExit(fixture.env, handleLedgerRequest(throwingRequest("https://tigerteam.gg/api/addon/ledger"), NOW));
    assert.ok(Exit.isSuccess(ledgerExit));
    assert.equal(ledgerExit.value.status, 503);
    assert.deepEqual(await ledgerExit.value.json(), { error: "retryable" });
    assert.equal(errorSpy.mock.callCount(), 1);
    assert.deepEqual(JSON.parse(String(errorSpy.mock.calls[0]?.arguments[0] ?? "")), { event: "addon_ledger_request", outcome: "defect", name: "Error", failure: "unknown" });

    const strategiesExit = await runExit(fixture.env, handleStrategiesRequest(throwingRequest("https://tigerteam.gg/api/addon/strategies"), NOW));
    assert.ok(Exit.isSuccess(strategiesExit));
    assert.equal(strategiesExit.value.status, 503);
    assert.deepEqual(await strategiesExit.value.json(), { error: "retryable" });
    assert.equal(errorSpy.mock.callCount(), 2);
    assert.deepEqual(JSON.parse(String(errorSpy.mock.calls[1]?.arguments[0] ?? "")), { event: "addon_strategies_request", outcome: "defect", name: "Error", failure: "unknown" });

    const sink = makeSentry();
    const httpDefect = new Error("synthetic http defect");
    const httpRequest = new Request("https://tigerteam.gg/api/addon/ledger");

    Object.defineProperty(httpRequest, "headers", {
      get() { throw httpDefect; },
    });

    const httpResponse = await handleRequest(httpRequest, fixture.env, { waitUntil() {} }, undefined, async () => new Response("{}", { status: 200 }), () => new Date(NOW), sink.telemetry);
    assert.equal(httpResponse.status, 503);
    assert.deepEqual(await httpResponse.json(), { error: "retryable" });
    assert.equal(errorSpy.mock.callCount(), 3);
    assert.deepEqual(JSON.parse(String(errorSpy.mock.calls[2]?.arguments[0] ?? "")), { event: "addon_ledger_request", outcome: "defect", name: "Error", failure: "unknown" });
    assert.equal(sink.captured.length, 1);
    assert.equal(sink.captured[0]?.exception, httpDefect);
    assert.deepEqual(sink.captured[0]?.tags, { area: "http", step: "addon_ledger_request", failure: "unknown" });
    assert.deepEqual(sink.captured[0]?.fingerprint, ["http", "addon_ledger_request", "unknown"]);
  } finally {
    fixture.close();
  }
});

test("C5-1 rejects forged signed IDs, invalid application tokens, bad timezone, and invalid away draft input before opening a runtime", async t => {
  const signer = await createInteractionSigner();
  const fixture = await makeFixture(signer.publicKey);
  t.after(() => { fixture.close(); });
  const tracker = trackAllStores(t);
  const clock = () => new Date(NOW);
  const cache = { async match() { return undefined; }, async put() {}, async delete() { return false; } };

  const forgedSig = "A".repeat(43);
  const openingId = String(BigInt(Date.parse(NOW) - 1_420_070_400_000) << 22n);
  const dungeonBytes = new Uint8Array(16);
  const dungeonView = new DataView(dungeonBytes.buffer);
  dungeonView.setBigUint64(0, BigInt(M_MEMBER));
  dungeonView.setBigUint64(8, BigInt(openingId));
  const dungeonRef = Buffer.from(dungeonBytes).toString("base64url");
  const componentEnv: Env = { ...fixture.env, DISCORD_BOT_LOG_CHANNEL_ID: CH };

  for (const customId of [
    `tiger-team:command:plan:details:1:${forgedSig}`,
    `tiger-team:command:plan:rows:800000000000000011_1:${forgedSig}`,
    `tiger-team:command:member:edit:1:${forgedSig}`,
    `tiger-team:command:strat:confirm:1:${forgedSig}`,
    `tiger-team:command:prep:approve:1:${forgedSig}`,
    `tiger-team:command:cpost:discard:1:${forgedSig}`,
    `tiger-team:command:miss:sample:1:${forgedSig}`,
    `tiger-team:command:event:rosters:1:${forgedSig}`,
    `tiger-team:command:dungeon:post:${dungeonRef}:${forgedSig}`,
    `tiger-team:command:request:cancel:1:${forgedSig}`,
    `tiger-team:command:raid:confirm:1:${forgedSig}`,
    `tiger-team:command:review:score:1:${forgedSig}`,
    `tiger-team:command:legend:invite:1:${forgedSig}`,
    `tiger-team:command:survey:off:1-0:${forgedSig}`,
    `tiger-team:command:bounty:claim:1:${forgedSig}`,
    `tiger-team:command:news:toggle:1:${forgedSig}`,
    `tiger-team:command:nudge:in:1:${forgedSig}`,
    `tiger-team:command:professions:open:1:${forgedSig}`,
    `tiger-team:command:wcl:pull:1_1_card:${forgedSig}`,
    `tiger-team:application:review:1:${forgedSig}`,
  ]) {
    tracker.reset();
    const pending: Promise<void>[] = [];

    const req = await signer.sign({
      id: "800000000000000010",
      application_id: APP,
      guild_id: GUILD,
      channel_id: CH,
      token: "tok",
      type: 3,
      member: { user: { id: M_MEMBER, username: "Beta" } },
      data: { custom_id: customId },
      message: { id: "800000000000000011", author: { id: APP } },
    });

    const measured = await fixture.counted.measure(() => handleRequest(req, componentEnv, { waitUntil(work) { pending.push(work); } }, cache, transport, clock));
    await Promise.allSettled(pending);
    assert.equal(measured.value.status, 200, customId);
    assert.deepEqual(measured.counts, { statements: 0, batches: 0 }, customId);
    assert.equal(tracker.opens, 0, `${customId} opened ${tracker.opens} runtimes`);
    tracker.assertAllReleased();
  }

  for (const [label, request] of [
    ["forged /apply/status", new Request(`https://tigerteam.gg/apply/status?t=1.${"a".repeat(64)}`)],
    ["forged /apply/sent", new Request("https://tigerteam.gg/apply/sent", { headers: { Cookie: `sent=${"b".repeat(32)}.${"a".repeat(64)}` } })],
  ] as const) {
    tracker.reset();
    const pending: Promise<void>[] = [];
    const measured = await fixture.counted.measure(() => handleRequest(request, fixture.env, { waitUntil(work) { pending.push(work); } }, cache, transport, clock));
    await Promise.allSettled(pending);
    assert.equal(measured.value.status, 303, label);
    assert.equal(measured.value.headers.get("Location"), "/", label);
    assert.deepEqual(measured.counts, { statements: 0, batches: 0 }, label);
    assert.equal(tracker.opens, 0, `${label} opened ${tracker.opens} runtimes`);
    tracker.assertAllReleased();
  }

  tracker.reset();
  const tzPending: Promise<void>[] = [];
  const tzBody: string[] = [];

  const tzTransport: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);

    if (url.includes("/webhooks/")) tzBody.push(String(init?.body ?? ""));

    return transport(input, init);
  };

  const tzReq = await signer.sign({
    id: "800000000000000012",
    application_id: APP,
    guild_id: GUILD,
    channel_id: CH,
    token: "tok",
    type: 2,
    member: { user: { id: M_MEMBER, username: "Beta" } },
    data: { name: "me", options: [{ type: 1, name: "settings", options: [{ type: 3, name: "timezone", value: "Mars/Olympus" }] }] },
  });

  const tzRes = await fixture.counted.measure(() => handleRequest(tzReq, fixture.env, { waitUntil(work) { tzPending.push(work); } }, cache, tzTransport, clock));
  await Promise.allSettled(tzPending);
  assert.equal(tzRes.value.status, 200);
  const tzImmediate = Schema.decodeUnknownSync(Schema.Unknown)(await tzRes.value.json());
  assert.match(`${JSON.stringify(tzImmediate)} ${tzBody.join(" ")}`, /time zone|timezone|IANA/iu);
  assert.deepEqual(tzRes.counts, { statements: 0, batches: 0 });
  assert.equal(tracker.opens, 0);
  tracker.assertAllReleased();

  tracker.reset();
  const badCreate = runAwayDraftCreate(JSON.parse(JSON.stringify({ memberId: M_MEMBER, source: "discord", now: NOW, fromDate: 123, toDate: null, reasonClass: null })));
  const badGet = runAwayDraftGet({ memberId: M_MEMBER, source: "discord", now: NOW, draftId: "" });
  const badEdit = runAwayDraftEdit({ memberId: M_MEMBER, source: "discord", now: NOW, draftId: "", fromDate: null, toDate: null, reasonClass: null });

  for (const outcome of [badCreate, badGet, badEdit]) {
    assert.equal(Exit.isExit(outcome) && Exit.isSuccess(outcome), true);

    if (Exit.isExit(outcome) && Exit.isSuccess(outcome)) {
      assert.equal(Predicate.hasProperty(outcome.value, "kind") && outcome.value.kind === "invalid", true);
    }
  }

  assert.equal(tracker.opens, 0);
});

test("L785 scheduled tick awaits roster loot refresh and EventObject passes scoped context to deferLootBoardRefresh", async t => {
  const realFetch = globalThis.fetch;
  const fixture = await makeFixture("00".repeat(32));
  const sql = sqliteEventSql();
  t.after(() => {
    globalThis.fetch = realFetch;
    fixture.close();
  });
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});

  const lootChannel = "300000000000000099";
  seedScheduledTicks(fixture.database);
  let lootPosts = 0;

  globalThis.fetch = makeScheduledFetch((url, method) => {
    if (!url.includes(`/channels/${lootChannel}/messages`)) return undefined;

    if (method === "POST" || method === "PATCH") {
      lootPosts += 1;

      return Response.json({ id: `7100000000000001${lootPosts}`, channel_id: lootChannel });
    }

    return Response.json([]);
  });

  const lootEnv: Env = {
    ...scheduledBaseEnv(fixture.env),
    DISCORD_LOOT_STANDINGS_CHANNEL_ID: lootChannel,
  };

  const tracker = trackAllStores(t);

  await worker.scheduled({ scheduledTime: Date.parse(NOW) }, lootEnv);

  assert.ok(lootPosts >= 1, "scheduled tick must await deferred roster loot refresh before returning");
  assert.equal(fixture.database.prepare("SELECT left_at FROM members WHERE id = ?").get(M_MEMBER)?.["left_at"], NOW);
  tracker.assertAllReleased();

  tracker.reset();
  fixture.database.prepare("DELETE FROM settings WHERE key IN ('loot_standings_board', 'loot_standings_board_run')").run();
  lootPosts = 0;
  const pending: Promise<void>[] = [];
  let alarm: number | null = null;

  const storage = {
    sql,
    async getAlarm() { return alarm; },
    async setAlarm(value: number | Date) { alarm = value instanceof Date ? value.getTime() : value; },
    async deleteAlarm() { alarm = null; },
  };

  const obj: InstanceType<typeof EventObject> = Reflect.construct(EventObject, [{ storage, waitUntil(work: Promise<void>) { pending.push(work); } }, lootEnv]);

  await obj.create(
    "abcdef0123456791",
    decodeEventInput({
      kind: "raid",
      title: "Karazhan",
      startsAt: "2026-12-20T01:00:00.000Z",
      endsAt: "2026-12-20T04:00:00.000Z",
      timeZone: "America/Chicago",
      channelId: CH,
      status: "published",
      capacity: 10,
      options: roleOptions({ tank: 2, healer: 2, dps: 6 }),
      reminderMinutes: [30],
    }),
    M_OFFICER,
    NOW,
  );

  assert.ok(pending.length >= 1, "EventObject must schedule deferred loot refresh on waitUntil");
  assert.equal(tracker.disposes, 0, "EventObject must pass scopedContext so the DO runtime stays open until deferLootBoardRefresh completes");

  await Promise.all(pending);
  assert.ok(lootPosts >= 1);
  assert.equal(tracker.disposes, 1);
  tracker.assertAllReleased();
});

test("L809 queue and scheduled entrypoints wire telemetry and DefectTelemetryRef in index.ts", async t => {
  const realFetch = globalThis.fetch;
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  t.after(() => { globalThis.fetch = realFetch; });

  for (const withContext of [true, false]) {
    const fixture = await makeFixture("00".repeat(32));

    try {
      const reqId = withContext ? "920000000000000001" : "920000000000000002";
      const jobId = runJobId(reqId);
      fixture.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, conversation_text) VALUES (?, ?, 'Beta', ?, 'hi', ?, '2026-12-18', 'filed', 'answer', '920000000000000099', 'ok')").run(reqId, M_MEMBER, CH, NOW);
      fixture.database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, created_at) VALUES (?, 'runner', 'c:q', 'running', ?)").run(reqId, NOW);
      fixture.database.prepare("INSERT INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, payload, reserved_at) VALUES ('eff:key-1', ?, 'eff-1', 'react', ?, ?, ?, '{\"emoji\":\"👍\"}', ?)").run(reqId, CH, M_MEMBER, reqId, NOW);
      fixture.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'enqueued', 0, ?, ?)").run(jobId, jobId, RUN_JOB_KIND, JSON.stringify({ message_id: reqId }), NOW, NOW);

      const queueDefect = new Error(`synthetic queue defect ${withContext}`);
      const origLayer = ChannelContextStore.layer.bind(ChannelContextStore);

      const patchedChannelCtx = t.mock.method(ChannelContextStore, "layer", (db: Env["DB"]) =>
        Layer.effect(ChannelContextStore, Effect.map(ChannelContextStore, base => ({
          ...base,
          listChannelContextTraces: () => Effect.die(queueDefect),
        }))).pipe(Layer.provide(origLayer(db))),
      );

      const sink = makeSentry();
      globalThis.fetch = transport;
      const dlqJobId = `dlq-job-${withContext ? "1" : "2"}`;
      fixture.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_command_post', '{}', 'enqueued', 5, ?, ?)").run(dlqJobId, dlqJobId, NOW, NOW);

      try {
        const msg = { body: { id: jobId }, ack() {}, retry() {} };
        const dlqMsg = { body: { id: dlqJobId }, ack() {}, retry() {} };

        if (withContext) {
          const pending: Promise<void>[] = [];
          await worker.queue({ queue: "tiger-team-jobs-dlq", messages: [dlqMsg] }, fixture.env, { waitUntil(work) { pending.push(work); } }, sink.telemetry);
          await worker.queue({ messages: [msg] }, fixture.env, { waitUntil(work) { pending.push(work); } }, sink.telemetry);
          await Promise.all(pending);
        } else {
          await consumeJobs({ queue: "tiger-team-jobs-dlq", messages: [dlqMsg] }, fixture.env, transport, undefined, sink.telemetry);
          await consumeJobs({ messages: [msg] }, fixture.env, transport, undefined, sink.telemetry);
        }
      } finally {
        patchedChannelCtx.mock.restore();
      }

      assert.ok(sink.events.includes("job_failed"), `queue job_failed event missing (withContext=${withContext})`);
      assert.ok(sink.captured.some(item => item.tags["area"] === "queue" && item.tags["step"] === "raid_command_post" && item.tags["failure"] === "queue_delivery_limit"), `queue failure telemetry missing (withContext=${withContext})`);
      assert.ok(sink.captured.some(item => item.exception === queueDefect && item.tags["area"] === "queue" && item.tags["step"] === "bot_request_effects_allowed"), `queue defect telemetry missing (withContext=${withContext})`);
    } finally {
      fixture.close();
    }
  }

  {
    const fixture = await makeFixture("00".repeat(32));

    try {
      seedScheduledTicks(fixture.database);

      fixture.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, M_MEMBER);
      fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, event_id, event_version) VALUES (55, '2026-12-25T01:00:00.000Z', '2026-12-25T04:00:00.000Z', 'Karazhan', 'Karazhan', 10, 'planned', 'ev-dep-1', 1)").run();
      fixture.database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at, event_place) VALUES (55, ?, 'in', ?, 'dps:confirmed')").run(M_MEMBER, NOW);

      const scheduledDefect = new Error("synthetic scheduled defect");
      const origSyncLayer = GuildSyncStore.layer.bind(GuildSyncStore);

      const patchedSync = t.mock.method(GuildSyncStore, "layer", (db: Env["DB"]) =>
        Layer.effect(GuildSyncStore, Effect.map(GuildSyncStore, base => ({
          ...base,
          markDepartedSignupOut: () => Effect.die(scheduledDefect),
        }))).pipe(Layer.provide(origSyncLayer(db))),
      );

      const sink = makeSentry();
      globalThis.fetch = makeScheduledFetch();

      const departedEvent = {
        ...decodeEventInput({
          kind: "raid",
          title: "Karazhan",
          startsAt: "2026-12-25T01:00:00.000Z",
          endsAt: "2026-12-25T04:00:00.000Z",
          timeZone: "America/Chicago",
          channelId: CH,
          status: "published",
          capacity: 10,
          options: roleOptions({ tank: 2, healer: 2, dps: 6 }),
          reminderMinutes: [30],
        }),
        id: "ev-dep-1",
        creatorId: M_OFFICER,
        createdAt: NOW,
        updatedAt: NOW,
        version: 2,
        attendees: [],
      };

      const schedEnv: Env = {
        ...scheduledBaseEnv(fixture.env),
        EVENT_OBJECT: {
          getByName: () => ({
            create: async () => { throw new Error("unused"); },
            read: async () => null,
            edit: async () => { throw new Error("unused"); },
            transition: async () => { throw new Error("unused"); },
            wake: async () => {},
            signup: async () => ({
              event: departedEvent,
              outcome: "withdrawn",
              status: null,
            }),
          }),
        },
      };

      try {
        await worker.scheduled({ scheduledTime: Date.parse(NOW) }, schedEnv, sink.telemetry);
      } finally {
        patchedSync.mock.restore();
      }

      assert.ok(sink.spans.includes("scheduled member check"));
      assert.ok(sink.events.includes("background_run_completed"));
      assert.ok(sink.captured.some(item => item.exception === scheduledDefect && item.tags["area"] === "scheduled" && item.tags["step"] === "member_sync_release"));

      const liveSink = makeSentry();
      const liveError = new Error("synthetic live pull fault");
      const origPullLayer = PullStore.layer.bind(PullStore);

      fixture.database.prepare(
        "INSERT INTO live_watch (scope, group_id, report_code, evidence_at) VALUES ('raid', '1', 'AbCdEfGh12345678', '2026-12-18T18:00:00.000Z')",
      ).run();

      const patchedPull = t.mock.method(PullStore, "layer", (db: Env["DB"]) =>
        Layer.effect(PullStore, Effect.map(PullStore, base => ({
          ...base,
          listFreshWatches: () => Effect.die(liveError),
        }))).pipe(Layer.provide(origPullLayer(db))),
      );

      const liveEnv: Env = {
        ...fixture.env,
        DISCORD_LIVE_PULLS_FORUM_ID: "300000000000000088",
        WCL_CLIENT_ID: "synthetic-client",
        WCL_CLIENT_SECRET: "synthetic-secret",
        WCL_GUILD_ID: "12345",
        PI_AGENT: {
          async startBot() { return { status: "accepted" as const }; },
          async pollBot() { throw new Error("unused"); },
          async completeBotTool() { return { status: "accepted" as const }; },
          async abortBot() { return false; },
        },
      };

      try {
        await worker.scheduled({ scheduledTime: Date.parse("2026-12-18T18:01:00.000Z") }, liveEnv, liveSink.telemetry);
      } finally {
        patchedPull.mock.restore();
      }

      assert.ok(liveSink.spans.includes("scheduled live pull minute"));
      assert.ok(liveSink.events.includes("background_run_failed"));
      assert.ok(liveSink.captured.some(item => item.exception === liveError && item.tags["area"] === "scheduled" && item.tags["step"] === "live pulls"));
    } finally {
      fixture.close();
    }
  }
});
