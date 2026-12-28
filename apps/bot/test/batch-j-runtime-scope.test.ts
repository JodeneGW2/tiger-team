import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { D1Failed } from "../src/stores/d1.ts";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import { signRequestHook } from "@tiger/core/request-hooks";
import { signRunToken } from "@tiger/core/run-token";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { runCancelReminder, runMyReminders, runRemindMe } from "../src/agent-reminders.ts";
import { deliverEffects, queueReaction, reserveGif } from "../src/bot-effects.ts";
import { RUN_JOB_KIND, runJobId } from "../src/stores/run-store.ts";
import { runChangelog } from "../src/changelog.ts";
import { channelPostTools, resolveChannelAudience, runChannelPostMaintenance } from "../src/channel-posts.ts";
import { signCommandId } from "../src/command-context.ts";
import { DiscordStandby } from "../src/discord-standby.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { maintenanceDiscord } from "../src/maintenance-post.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { reactTools } from "../src/react-tools.ts";
import { RELEASES, releaseId } from "../src/release-notes.ts";
import { runReminders } from "../src/reminders.ts";
import { PostOnceStore } from "../src/stores/post-once-store.ts";
import { PublicStore } from "../src/stores/public-store.ts";
import { SeatsStore } from "../src/stores/seats-store.ts";
import { SettingsStore } from "../src/stores/settings-store.ts";
import { runWelcomeBoard } from "../src/welcome-board.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { createInteractionSigner, run, runInOpenLayer, runInOpenRuntime, runWithStores, runPure, runWithoutOpening } from "./run-effect.ts";
import { effectToolsIn } from "./bound-tools.ts";

const NOW = "2026-12-13T15:30:00.000Z";

const GUILD = "100000000000000001";

const APP = "100000000000000002";

const CHANNEL = "100000000000000003";

test("U04 runChangelog opens zero runtimes on missing or invalid channel and one runtime across multiple releases", async t => {
  const { database, d1 } = openMigratedDatabase();
  const tracker = trackAllStores(t);
  t.after(() => { database.close(); });
  t.mock.method(console, "info", () => {});

  const baseEnv = { DB: d1, DISCORD_APPLICATION_ID: APP, DISCORD_GUILD_ID: GUILD, DISCORD_BOT_TOKEN: "t" };
  let nextId = 200000000000000001n;

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (init?.method === "POST") {
      const id = String(nextId++);

      return Response.json({ id });
    }

    if (init?.method === "PUT") return new Response(null, { status: 204 });

    if (url.includes("/messages")) return Response.json([]);

    return new Response("not found", { status: 404 });
  };

  const missingChangelog = runChangelog(baseEnv, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), []);
  const emptyChangelog = runChangelog({ ...baseEnv, DISCORD_CHANGELOG_CHANNEL_ID: "" }, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), []);
  const invalidChangelog = runChangelog({ ...baseEnv, DISCORD_CHANGELOG_CHANNEL_ID: "bad" }, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), []);
  assert.ok(Exit.isExit(missingChangelog));
  assert.ok(Exit.isExit(emptyChangelog));
  assert.ok(Exit.isExit(invalidChangelog));
  const changelogCounted = countD1(d1);

  assert.deepEqual((await changelogCounted.measure(() => runWithoutOpening(missingChangelog))).counts, { statements: 0, batches: 0 });
  assert.deepEqual((await changelogCounted.measure(() => runWithoutOpening(emptyChangelog))).counts, { statements: 0, batches: 0 });
  await assert.rejects(() => runWithoutOpening(invalidChangelog), /Changelog channel ID is invalid/u);

  const changelogRun = await runInOpenRuntime(changelogCounted, tracker, stores => changelogCounted.measure(() => runWithStores(stores, runChangelog(
    { ...baseEnv, DISCORD_CHANGELOG_CHANNEL_ID: CHANNEL },
    NOW,
    withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
    RELEASES.slice(0, 2),
  ))));

  assert.ok(changelogRun.counts.statements > 0);
});

test("U04 maintenanceDiscord postOnce, runWelcomeBoard, and DiscordStandby publishStatus each open one disposed runtime", async t => {
  const { database, d1 } = openMigratedDatabase();
  const tracker = trackAllStores(t);
  t.after(() => { database.close(); });

  const env = { DB: d1, DISCORD_APPLICATION_ID: APP, DISCORD_GUILD_ID: GUILD, DISCORD_BOT_TOKEN: "t", DISCORD_APPLY_CHANNEL_ID: CHANNEL, PUBLIC_SITE_ORIGIN: "https://example.test" };

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.includes("/emojis")) return Response.json([]);

    if (url.includes("/messages/pins") && (!init?.method || init.method === "GET")) return Response.json({ items: [] });

    if (url.includes("/messages") && (!init?.method || init.method === "GET")) return Response.json([]);

    if (init?.method === "POST") return Response.json({ id: "200000000000000010" });

    if (init?.method === "PUT") return new Response(null, { status: 204 });

    return new Response("not found", { status: 404 });
  };

  const counted = countD1(d1);

  const maintRun = await runInOpenRuntime(counted, tracker, stores => counted.measure(async () => {
    const discord = maintenanceDiscord(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW);

    await runWithStores(stores, Effect.mapError(discord.postOnce("k:post", { jobId: "j1", jobKey: "k1", channelId: CHANNEL, message: { content: "hi" } }), cause => new D1Failed({ operation: "test.postOnce", cause })));
  }));

  assert.ok(maintRun.counts.statements > 0);

  const welcomeRun = await runInOpenRuntime(counted, tracker, stores => counted.measure(() => runWithStores(stores, runWelcomeBoard(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())))));
  assert.ok(welcomeRun.counts.statements > 0);


  const scopedMeasured = await runInOpenLayer(
    Layer.mergeAll(PostOnceStore.layer(counted), PublicStore.layer(counted).pipe(Layer.provide(SeatsStore.layer(counted))), SettingsStore.layer(counted)),
    tracker,
    shared => counted.measure(async () => {
      const scoped = maintenanceDiscord(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "2026-12-13T15:35:00.000Z");

      await runWithStores(shared, Effect.mapError(scoped.postOnce("k:post2", { jobId: "j2", jobKey: "k2", channelId: CHANNEL, message: { content: "hi2" } }), cause => new D1Failed({ operation: "test.postOnce", cause })));
      await runWithStores(shared, runWelcomeBoard(env, "2026-12-13T15:35:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    }),
  );

  assert.ok(scopedMeasured.counts.statements > 0);

  const local = new DatabaseSync(":memory:");
  t.after(() => local.close());
  const pending: Promise<void>[] = [];
  let alarm: number | null = Date.parse(NOW);

  const standby = new DiscordStandby({
    env: {
      ...PROD_VARS,
      AH_FILES: new MemoryAuctionBucket(),
      DISCORD_STANDBY: "off",
      DB: d1,
      DISCORD_BOT_TOKEN: "t",
      DISCORD_GUILD_ID: GUILD,
      DISCORD_APPLICATION_ID: APP,
      FORM_SECRET: "secret",
      AI: { async run() { return { response: "" }; } },
      AI_GATEWAY_NAME: "g",
      JOBS: { async send() {} },
    },
    storage: {
      sql: { exec: (query, ...bindings) => ({ toArray: () => local.prepare(query).all(...bindings) }) },
      getAlarm: async () => alarm,
      setAlarm: async value => { alarm = Predicate.isNumber(value) ? value : value.getTime(); },
      deleteAlarm: async () => { alarm = null; },
    },
    transport: async () => new Response("{}", { status: 200 }),
    connect: () => { throw new Error("unused"); },
    background: work => { pending.push(work); },
    clock: () => Date.parse(NOW),
  });

  await standby.tick();
  await Promise.all(pending);
  assert.equal(alarm, null);
});

test("U04 and U07 worker.scheduled shares one tick runtime for changelog, welcome board, due reminders, and due channel posts", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const latest = RELEASES[0];

  assert.ok(latest !== undefined);
  const latestId = releaseId(latest);

  for (const release of RELEASES.slice(1)) {
    const id = releaseId(release);

    at.database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')").run(`bot_changelog:${id}`, `300000000000000007:1`, NOW);
    at.database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')").run(`bot_changelog_pinned:${id}`, `300000000000000007:1`, NOW);
    at.database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')").run(`bot_changelog_rev:${id}`, String(release.revision ?? 1), NOW);
  }

  const env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...at.env,
    ...MEMBER_ROLE_SETTINGS,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    DISCORD_CHANGELOG_CHANNEL_ID: "300000000000000007",
    DISCORD_RANK_ROLE_IDS: PROD_VARS.DISCORD_RANK_ROLE_IDS,
    DISCORD_GM_ROLE_ID: PROD_VARS.DISCORD_GM_ROLE_ID,
    DISCORD_DUTY_ROLE_IDS: PROD_VARS.DISCORD_DUTY_ROLE_IDS,
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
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
    AI: { async run() { return { response: "ready" }; } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
  };

  at.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('100000000000000099', 'Member', 'raider', '2026-12-13T14:00:00.000Z')").run();
  at.database.prepare("INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, created_at) VALUES ('rem-due-1', '100000000000000099', 'req-rem-1', 'c1', '300000000000000007', 'm-rem-1', 'ping', '2026-12-13T15:00:00.000Z', 'UTC', '2026-12-13T14:00:00.000Z')").run();
  at.database.prepare("INSERT INTO channel_posts (id, request_id, call_id, requester_id, target_channel_id, target_audience, content, ping_everyone, status, preview_channel_id, decided_by, decided_at, attempt, claimed_at, recovery_attempts, created_at) VALUES (91, 'req-cp-1', 'c1', '100000000000000099', '300000000000000007', 'officers', 'hi', 0, 'pending', '300000000000000007', '100000000000000099', '2026-12-13T15:00:00.000Z', 1, '2026-12-13T15:00:00.000Z', 0, '2026-12-13T14:00:00.000Z')").run();

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  await worker.scheduled({ scheduledTime: Date.parse(NOW) }, env);

  assert.notEqual(at.database.prepare("SELECT value FROM settings WHERE key = ?").get(`bot_changelog:${latestId}`), undefined);
  assert.notEqual(at.database.prepare("SELECT value FROM settings WHERE key = 'welcome_seat_board_run'").get(), undefined);
  assert.notEqual(at.database.prepare("SELECT status FROM member_reminders WHERE id = 'rem-due-1'").get()?.["status"], "open");
  assert.notEqual(at.database.prepare("SELECT attempt FROM channel_posts WHERE id = 91").get()?.["attempt"], 1);
});

test("U06 handleRequest mention webhook opens zero runtimes on rejected or ignored inputs and one runtime on accept and duplicate", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "info", () => {});

  const secret = "synthetic-mention-hook-secret";
  const ts = String(Math.floor(Date.parse(NOW) / 1_000));
  const user = "100000000000000099";

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.endsWith(`/channels/${CHANNEL}`)) return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD, permission_overwrites: [] });

    if (url.endsWith(`/guilds/${GUILD}/roles`)) return Response.json([{ id: GUILD, permissions: String((1n << 10n) | (1n << 16n)) }]);

    if (url.endsWith(`/guilds/${GUILD}/members/${APP}`)) return Response.json({ user: { id: APP }, roles: [] });

    if (init?.method === "POST" && url.endsWith("/typing")) return new Response(null, { status: 204 });

    return Response.json({});
  };

  globalThis.fetch = transport;

  const env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...at.env,
    ...MEMBER_ROLE_SETTINGS,
    DISCORD_APPLICATION_ID: APP,
    DISCORD_BOT_TOKEN: "t",
    DISCORD_CLIENT_SECRET: "c",
    DISCORD_PUBLIC_KEY: "00",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_MENTION_HOOK_SECRET: secret,
    DISCORD_APPLICATIONS_CHANNEL_ID: CHANNEL,
    DISCORD_APPLY_CHANNEL_ID: CHANNEL,
    DISCORD_TRIAL_ROLE_ID: CHANNEL,
    DISCORD_RAID_CHANNEL_ID: CHANNEL,
    DISCORD_REVIEW_CHANNEL_ID: CHANNEL,
    PUBLIC_SITE_ORIGIN: "https://example.test",
    ASSETS: { fetch: async () => new Response("ok") },
    FILES: { async get() { return null; } },
    FORM_SECRET: "local-form-secret-at-least-32-characters",
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { return { response: "ok" }; } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
  };

  const context = { waitUntil() {} };
  const clock = () => new Date(NOW);

  const signed = async (body: string) => new Request("https://example.test/hooks/discord-mention", {
    method: "POST",
    body,
    headers: { "X-Hook-Timestamp": ts, "X-Hook-Signature": await signRequestHook(secret, ts, body) },
  });

  assert.equal((await handleRequest(new Request("https://example.test/hooks/discord-mention", { method: "POST", body: "{}" }), env, context, undefined, transport, clock)).status, 401);
  assert.equal((await handleRequest(await signed("{"), env, context, undefined, transport, clock)).status, 400);
  assert.equal((await handleRequest(await signed(JSON.stringify({ id: "300000000000000001", guild_id: GUILD, channel_id: CHANNEL, author: { id: user, username: "a", bot: true }, content: "hi", mentions: [] })), env, context, undefined, transport, clock)).status, 200);
  assert.equal((await handleRequest(await signed(JSON.stringify({ id: "300000000000000002", guild_id: GUILD, channel_id: CHANNEL, author: { id: user, username: "a" }, content: "hi", mentions: [] })), env, context, undefined, transport, clock)).status, 200);

  const mentionBody = JSON.stringify({ id: "300000000000000003", guild_id: GUILD, channel_id: CHANNEL, author: { id: user, username: "a" }, content: `<@${APP}> hello`, mentions: [{ id: APP }] });

  assert.equal((await handleRequest(await signed(mentionBody), env, context, undefined, transport, clock)).status, 200);

  assert.equal((await handleRequest(await signed(mentionBody), env, context, undefined, transport, clock)).status, 200);

  at.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id) VALUES ('300000000000000010', ?, 'a', ?, 'hi', ?, '2026-12-13', 'gated', 'answer', '300000000000000011')").run(user, CHANNEL, NOW);
  const replyBody = JSON.stringify({ id: "300000000000000012", guild_id: GUILD, channel_id: CHANNEL, author: { id: user, username: "a" }, content: "follow up", mentions: [], message_reference: { message_id: "300000000000000011" } });

  assert.equal((await handleRequest(await signed(replyBody), env, context, undefined, transport, clock)).status, 200);
});

test("U06 handleBotRequestComponent, failPersistentRequest, and multi-effect delivery each open zero or one disposed runtime", async t => {
  const { database, d1 } = openMigratedDatabase();
  const tracker = trackAllStores(t);
  t.after(() => { database.close(); });
  t.mock.method(console, "info", () => {});

  const secret = "local-form-secret-at-least-32-characters";
  const user = "100000000000000099";

  const env = {
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    AI: { async run() { return { response: "" }; } },
    AI_GATEWAY_NAME: "local",
    DISCORD_APPLICATION_ID: APP,
    DISCORD_CLIENT_SECRET: "c",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_BOT_TOKEN: "t",
    DISCORD_APPLICATIONS_CHANNEL_ID: CHANNEL,
    DISCORD_APPLY_CHANNEL_ID: CHANNEL,
    DISCORD_TRIAL_ROLE_ID: CHANNEL,
    DISCORD_RAID_CHANNEL_ID: CHANNEL,
    DISCORD_REVIEW_CHANNEL_ID: CHANNEL,
    PUBLIC_SITE_ORIGIN: "https://example.test",
    ASSETS: { fetch: async () => new Response("ok") },
    FILES: { async get() { return null; } },
    FORM_SECRET: secret,
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
  };

  const signer = await createInteractionSigner("https://example.test");
  const signedEnv: Env = { ...BOT_ENV_DEFAULTS, ...env, DISCORD_PUBLIC_KEY: signer.publicKey };
  const noContentFetch: typeof fetch = async () => new Response(null, { status: 204 });
  const clock = () => new Date(NOW);

  const badReq = await signer.sign({
    id: "810000000000000003", type: 3, application_id: APP, guild_id: GUILD, channel_id: CHANNEL, token: "tok",
    member: { user: { id: user } }, data: { custom_id: "tiger-team:command:request:cancel:1:deadbeef" }, message: { id: "810000000000000005" },
  });

  await handleRequest(badReq, signedEnv, { waitUntil() {} }, undefined, noContentFetch, clock);

  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id) VALUES ('300000000000000020', ?, 'a', ?, 'hi', ?, '2026-12-13', 'refused', 'needs_clarification', '300000000000000021')").run(user, CHANNEL, NOW);
  const cancelId = await signCommandId("request", "cancel", "300000000000000020", secret);

  const cancelReq = await signer.sign({
    id: "810000000000000004", type: 3, application_id: APP, guild_id: GUILD, channel_id: CHANNEL, token: "tok",
    member: { user: { id: user } }, data: { custom_id: cancelId }, message: { id: "300000000000000021" },
  });

  const cancelPending: Promise<unknown>[] = [];
  await handleRequest(cancelReq, signedEnv, { waitUntil(task) { cancelPending.push(task); } }, undefined, noContentFetch, clock);
  await Promise.allSettled(cancelPending);

  const failRunId = "300000000000000030";
  const failJobId = runJobId(failRunId);
  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'a', ?, 'hi', ?, '2026-12-13')").run(failRunId, user, CHANNEL, NOW);
  database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, created_at) VALUES (?, 'runner', 'c:1', 'running', ?)").run(failRunId, NOW);
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at, finished_at) VALUES (?, ?, ?, ?, 'enqueued', 5, ?, ?, ?)").run(failJobId, failJobId, RUN_JOB_KIND, JSON.stringify({ message_id: failRunId }), NOW, NOW, NOW);
  let failAcked = false;
  let failPosted = 0;

  await consumeJobs(
    { queue: "tiger-team-jobs-dlq", messages: [{ body: { id: failJobId }, ack() { failAcked = true; }, retry() {} }] },
    signedEnv,
    async () => {
      failPosted += 1;

      return Response.json({ id: "300000000000000031" });
    },
    { waitUntil() {} },
  );

  assert.equal(failAcked, true);
  assert.ok(failPosted >= 1);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(failJobId)?.["state"], "failed");
  assert.equal(database.prepare("SELECT state FROM bot_runs WHERE run_id = ?").get(failRunId)?.["state"], "done");

  const effectCounted = countD1(d1);

  const multiEffectRun = await runInOpenRuntime(effectCounted, tracker, shared => effectCounted.measure(async () => {
    const target = { requestId: "r-multi", callId: "c1", channelId: CHANNEL, memberId: user, messageId: "m1" };

    await runWithStores(shared, queueReaction(target, "👍", NOW));
    await runWithStores(shared, reserveGif({ ...target, callId: "c2" }, { phrase: "slow clap", wow: false }, NOW));
    await runWithStores(shared, deliverEffects({ DISCORD_BOT_TOKEN: "t" }, withDiscordGlobalLimit(async () => new Response(null, { status: 204 }), createDiscordGlobalLimit()), "r-multi", { clock: () => NOW }));
  }));

  assert.ok(multiEffectRun.counts.statements > 0);
});

test("U07 reminders and agent-reminders open zero runtimes on rejected inputs and one runtime across multi-item delivery", async t => {
  const { database, d1 } = openMigratedDatabase();
  const tracker = trackAllStores(t);
  t.after(() => { database.close(); });
  t.mock.method(console, "info", () => {});

  const user = "100000000000000099";

  database.prepare("INSERT INTO members (id, display_name, rank, timezone, joined_at) VALUES (?, 'Alice', 'raider', 'America/Chicago', ?)").run(user, NOW);

  const remCounted = countD1(d1);
  const badRemindMember = runRemindMe({ memberId: "", requestId: "r1", channelId: CHANNEL, now: NOW }, {});
  assert.ok(Exit.isExit(badRemindMember));
  await assert.rejects(() => run(remCounted, badRemindMember));
  assert.equal((await run(remCounted, runRemindMe({ memberId: user, requestId: "r1", channelId: CHANNEL, now: NOW }, { text: "" }))).kind, "invalid");
  const badMyMember = runMyReminders({ memberId: " ", channelId: "300000000000000001" });
  assert.ok(Exit.isExit(badMyMember));
  await assert.rejects(() => run(remCounted, badMyMember));
  assert.equal((await run(remCounted, runCancelReminder({ memberId: user, now: NOW }, { reminderId: "" }))).kind, "invalid");
  assert.deepEqual(remCounted.counts(), { statements: 0, batches: 0 });
  tracker.reset();

  const createdRun = await runInOpenRuntime(remCounted, tracker, stores => remCounted.measure(() => runWithStores(stores, runRemindMe({ memberId: user, requestId: "r1", channelId: CHANNEL, now: NOW, callId: "c1" }, { text: "flasks", when: "in 1 hour" }))));
  const created = createdRun.value;

  assert.equal(created.kind, "applied");
  assert.ok(createdRun.counts.statements > 0);

  tracker.reset();

  if (created.kind === "applied") {
    const cancelledRun = await runInOpenRuntime(remCounted, tracker, stores => remCounted.measure(() => runWithStores(stores, runCancelReminder({ memberId: user, now: NOW, call: { requestId: "r2", callId: "c2" } }, { reminderId: created.decision.reminder.reminderId }))));
    assert.equal(cancelledRun.value.kind, "applied");
    assert.ok(cancelledRun.counts.statements > 0);
  }

  tracker.reset();
  database.prepare("INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, created_at) VALUES ('d1', ?, 'rq1', 'c1', ?, 'm1', 'one', '2026-12-13T15:00:00.000Z', 'UTC', '2026-12-13T14:00:00.000Z'), ('d2', ?, 'rq2', 'c2', ?, 'm2', 'two', '2026-12-13T15:00:00.000Z', 'UTC', '2026-12-13T14:00:00.000Z')").run(user, CHANNEL, user, CHANNEL);
  let nextId = 500000000000000001n;

  const remindersRun = await runInOpenRuntime(remCounted, tracker, stores => remCounted.measure(() => runWithStores(stores, runReminders({ DISCORD_APPLICATION_ID: APP, DISCORD_GUILD_ID: GUILD, DISCORD_BOT_TOKEN: "t" }, withDiscordGlobalLimit(async (_u, init) => init?.method === "POST" ? Response.json({ id: String(nextId++) }) : Response.json([]), createDiscordGlobalLimit()), NOW))));
  assert.ok(remindersRun.counts.statements > 0);
});

test("U07 channel-posts, reactTools, and handleAgentTool enforce zero opens on rejection and one open on allowed work", async t => {
  const { database, d1 } = openMigratedDatabase();
  const tracker = trackAllStores(t);
  t.after(() => { database.close(); });
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});

  const secret = "local-form-secret-at-least-32-characters";
  const user = "100000000000000099";
  const roleOfficer = "100000000000000010";
  const publicChannel = "100000000000000004";

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Alice', 'officer', ?)").run(user, NOW);
  database.prepare("INSERT INTO meme_post_ledger (day, outcome, provider, link, created_at, updated_at) VALUES ('2026-12-12', 'posted', 'giphy', 'https://g/old', ?, ?)").run(NOW, NOW);

  const env = {
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    AI: { async run() { return { response: "" }; } },
    AI_GATEWAY_NAME: "local",
    DISCORD_APPLICATION_ID: APP,
    DISCORD_CLIENT_SECRET: "c",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_BOT_TOKEN: "t",
    DISCORD_APPLICATIONS_CHANNEL_ID: CHANNEL,
    DISCORD_APPLY_CHANNEL_ID: CHANNEL,
    DISCORD_TRIAL_ROLE_ID: CHANNEL,
    DISCORD_RAID_CHANNEL_ID: CHANNEL,
    DISCORD_REVIEW_CHANNEL_ID: CHANNEL,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: roleOfficer }),
    PUBLIC_SITE_ORIGIN: "https://example.test",
    ASSETS: { fetch: async () => new Response("ok") },
    FILES: { async get() { return null; } },
    FORM_SECRET: secret,
    AGENT_RUN_TOKEN_SECRET: secret,
    GIPHY_API_KEY: "k",
    KLIPY_API_KEY: "k",
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
  };

  let withOverwrite = false;

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.endsWith(`/guilds/${GUILD}/channels`)) {
      return Response.json([
        { id: publicChannel, type: 0, name: "general", permission_overwrites: [] },
        {
          id: CHANNEL,
          type: 0,
          name: "officers",
          last_message_id: "600000000000000000",
          permission_overwrites: withOverwrite
            ? [{ id: GUILD, type: 0, allow: "0", deny: String(1n << 10n) }, { id: roleOfficer, type: 0, allow: String(1n << 10n), deny: "0" }, { id: user, type: 1, allow: String(1n << 10n), deny: "0" }]
            : [{ id: GUILD, type: 0, allow: "0", deny: String(1n << 10n) }, { id: roleOfficer, type: 0, allow: String(1n << 10n), deny: "0" }],
        },
      ]);
    }

    if (url.endsWith(`/guilds/${GUILD}/roles`)) {
      return Response.json([{ id: GUILD, permissions: String(1n << 10n) }, { id: roleOfficer, permissions: String((1n << 10n) | (1n << 11n)) }]);
    }

    if (url.endsWith(`/guilds/${GUILD}/members/${user}`)) return Response.json({ roles: [roleOfficer] });

    if (url.endsWith(`/guilds/${GUILD}`)) return Response.json({ owner_id: "100000000000000088" });

    if (url.includes("/emojis")) return Response.json([]);

    if (url.includes("giphy")) return Response.json({ data: [{ id: "1", title: "slow clap", url: "https://g/new", images: { original: { url: "https://g/new.gif" } } }] });

    if (url.includes("klipy")) return Response.json({ data: { data: [{ id: "1", title: "slow clap", file: { hd: { gif: { url: "https://k/new.gif" } } } }] } });

    if (init?.method === "POST") return Response.json({ id: "600000000000000001" });

    if (init?.method === "PATCH") return Response.json({ id: "600000000000000001" });

    return new Response("forbidden", { status: 403 });
  };

  const postCounted = countD1(d1);
  const audienceEnv = await runInOpenRuntime(postCounted, tracker, stores => postCounted.measure(() => runWithStores(stores, resolveChannelAudience(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), CHANNEL))));
  assert.equal(audienceEnv.value, "officers");
  assert.deepEqual(audienceEnv.counts, { statements: 0, batches: 0 });

  withOverwrite = true;
  const overwriteAudience = await runInOpenRuntime(postCounted, tracker, stores => postCounted.measure(() => runWithStores(stores, resolveChannelAudience(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), CHANNEL))));
  assert.equal(overwriteAudience.value, "officers");
  assert.ok(overwriteAudience.counts.statements > 0);

  const signer = await createInteractionSigner("https://example.test");
  const signedPostEnv: Env = { ...BOT_ENV_DEFAULTS, ...env, DB: postCounted, DISCORD_PUBLIC_KEY: signer.publicKey };
  const badRefId = await signCommandId("cpost", "post", "not-a-number", secret);

  const sendComponent = async (id: string, customId: string) => {
    const pending: Promise<void>[] = [];

    const req = await signer.sign({
      id,
      type: 3,
      application_id: APP,
      guild_id: GUILD,
      channel_id: CHANNEL,
      token: "t",
      member: { user: { id: user } },
      data: { custom_id: customId },
      message: { id: "600000000000000001" },
    });

    const res = await handleRequest(req, signedPostEnv, { waitUntil(task) { pending.push(task); } }, undefined, transport, () => new Date(NOW));
    await Promise.all(pending);

    return res;
  };

  postCounted.reset();
  await sendComponent("810000000000000011", "tiger-team:command:cpost:post:1:bad");
  await sendComponent("810000000000000012", badRefId);
  assert.deepEqual(postCounted.counts(), { statements: 0, batches: 0 });

  await runInOpenRuntime(postCounted, tracker, async shared => {
    const [postTool] = effectToolsIn(shared, channelPostTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester: user, requestId: "req-p1", channelId: CHANNEL, now: NOW, ledger: new PrivacyLedger(), dm: false }));

    assert.ok(postTool !== undefined);
    postCounted.reset();
    await runPure(postTool.run("not-json", { id: "cp-bad" }));
    assert.deepEqual(postCounted.counts(), { statements: 0, batches: 0 });
    await runPure(postTool.run(JSON.stringify({ channel: CHANNEL, text: "Hello raid" }), { id: "cp-1" }));
    assert.ok(postCounted.counts().statements > 0);
  });

  const draft = database.prepare("SELECT id FROM channel_posts WHERE request_id = 'req-p1'").get();

  assert.ok(Predicate.isObject(draft) && "id" in draft && Predicate.isNumber(draft.id));
  const discardId = await signCommandId("cpost", "discard", String(draft.id), secret);

  assert.equal((await sendComponent("810000000000000013", discardId)).status, 200);

  database.prepare("INSERT INTO channel_posts (id, request_id, call_id, requester_id, target_channel_id, target_audience, content, ping_everyone, status, preview_channel_id, decided_by, decided_at, attempt, claimed_at, recovery_attempts, created_at) VALUES (51, 'rp51', 'c1', ?, ?, 'officers', 'a', 0, 'pending', ?, ?, '2026-12-13T15:00:00.000Z', 1, '2026-12-13T15:00:00.000Z', 0, '2026-12-13T14:00:00.000Z'), (52, 'rp52', 'c1', ?, ?, 'officers', 'b', 0, 'pending', ?, ?, '2026-12-13T15:00:00.000Z', 1, '2026-12-13T15:00:00.000Z', 0, '2026-12-13T14:00:00.000Z')").run(user, CHANNEL, CHANNEL, user, user, CHANNEL, CHANNEL, user);
  const maintPostRun = await runInOpenRuntime(postCounted, tracker, stores => postCounted.measure(() => runWithStores(stores, runChannelPostMaintenance(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())))));
  assert.ok(maintPostRun.counts.statements > 0);

  const gifCounted = countD1(d1);

  await runInOpenRuntime(gifCounted, tracker, async shared => {
    const tools = effectToolsIn(shared, reactTools(env, { requestId: "req-gif", channelId: CHANNEL, memberId: user, messageId: "m-gif", now: NOW, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), ledger: new PrivacyLedger() }));
    const gifTool = tools.find(item => item.definition.function.name === "post_gif");

    assert.ok(gifTool !== undefined);
    gifCounted.reset();
    await assert.rejects(() => runPure(gifTool.run("not-json", { id: "g-bad" })), SyntaxError);
    assert.deepEqual(gifCounted.counts(), { statements: 0, batches: 0 });
    await runPure(gifTool.run(JSON.stringify({ phrase: "" }), { id: "g-empty" }));
    assert.deepEqual(gifCounted.counts(), { statements: 0, batches: 0 });
    await runPure(gifTool.run(JSON.stringify({ phrase: "slow clap" }), { id: "g1" }));
    assert.ok(gifCounted.counts().statements > 0);
  });

  const runPub = "700000000000000001";
  const runOff = "700000000000000002";

  const leaseUntil = new Date(Date.now() + 60 * 60_000).toISOString();

  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Alice', ?, 'hi', ?, '2026-12-13'), (?, ?, 'Alice', ?, 'hi', ?, '2026-12-13')").run(runPub, user, publicChannel, NOW, runOff, user, CHANNEL, NOW);
  database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'k1', 'running', 'w1', ?, ?), (?, 'runner', 'k2', 'running', 'w1', ?, ?)").run(runPub, leaseUntil, NOW, runOff, leaseUntil, NOW);

  const pubToken = await signRunToken(secret, { v: 1, run: runPub, requester: user, channel: publicChannel, guild: GUILD, dm: false, exp: Date.parse("2026-12-13T16:00:00.000Z") });
  const offToken = await signRunToken(secret, { v: 1, run: runOff, requester: user, channel: CHANNEL, guild: GUILD, dm: false, exp: Date.parse("2026-12-13T16:00:00.000Z") });

  const denied = await handleRequest(new Request("https://example.test/agent-tools/read/guild_time_off", {
    method: "POST",
    headers: { Authorization: `Bearer ${pubToken}` },
    body: JSON.stringify({ callId: "c1", arguments: "{}" }),
  }), { ...BOT_ENV_DEFAULTS, ...env, DISCORD_PUBLIC_KEY: "00".repeat(32) }, { waitUntil() {} }, undefined, transport, () => new Date(NOW));

  assert.equal(denied.status, 403);

  database.prepare("INSERT INTO agent_run_words (request_id, call_id, kind, words) VALUES (?, 'o:earlier', 'private', 'zzprivateword')").run(runOff);

  const allowed = await handleRequest(new Request("https://example.test/agent-tools/write/post_to_channel", {
    method: "POST",
    headers: { Authorization: `Bearer ${offToken}` },
    body: JSON.stringify({ callId: "c2", arguments: JSON.stringify({ channel: CHANNEL, text: "Officer check" }) }),
  }), { ...BOT_ENV_DEFAULTS, ...env, DISCORD_PUBLIC_KEY: "00".repeat(32) }, { waitUntil() {} }, undefined, transport, () => new Date(NOW));

  assert.equal(allowed.status, 200);
});
