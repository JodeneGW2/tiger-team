import { workerEnv } from "./scheduled-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Exit from "effect/Exit";
import type { D1Database } from "@tiger/core/d1-types";
import { signRunToken } from "@tiger/core/run-token";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { runGuildProfessions, runMyProfessions, runUpdateMyProfessions } from "../src/agent-professions.ts";
import { createInteractionSigner, run } from "./run-effect.ts";
import { runCreateWorkOrder } from "../src/cartridges/guild-crafts/runtime.ts";
import { signCommandId } from "../src/command-context.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { processProfessionForumJob } from "../src/profession-forum.ts";
import { handleProfessionsCommand } from "../src/professions.ts";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { ProfessionStore, ProfessionStoreError } from "../src/stores/profession-store.ts";
import { WorkOrderStore } from "../src/stores/work-order-store.ts";
import { openFixture } from "./core/addon-fixture.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-12-13T15:30:00.000Z";

const NOW_SECONDS = Math.floor(Date.parse(NOW) / 1000);

const M1 = "100000000000000001";

const M2 = "100000000000000002";

const GUILD = "200000000000000001";

const CHANNEL = "300000000000000001";

const FORM_SECRET = "synthetic-form-secret-at-least-32-chars";

const TOKEN_SECRET = "synthetic-agent-run-token-secret-32";

function makeEnv(d1: D1Database, sent: string[] = []): Env {
  return {
    ...workerEnv(d1, sent),
    DISCORD_APPLICATION_ID: "100000000000000099",
    DISCORD_OFFICERS_CHANNEL_ID: CHANNEL,
    AGENT_RUN_TOKEN_SECRET: TOKEN_SECRET,
  };
}

function seedCore(database: ReturnType<typeof openMigratedDatabase>["database"]) {
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Alpha', 'raider', ?), (?, 'Beta', 'officer', ?)")
    .run(M1, NOW, M2, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Al', 'Pha', 'Warrior', 'Fury', 'melee', 1)")
    .run(M1);
  database.prepare("INSERT INTO addon_character_crafts (character_id, profession, skill, max_skill, recipes_scanned_at, updated_at) VALUES (1, 'tailoring', 300, 300, ?, ?)")
    .run(NOW_SECONDS, NOW);
  database.prepare("INSERT INTO addon_learned_recipes (character_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id) VALUES (1, 'tailoring', 'r1', 'Runecloth Bag', 'Runecloth Bag', 14046, 18406)")
    .run();
}

test("rejected and invalid profession and work-order inputs open zero runtimes", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  seedCore(database);

  const env = makeEnv(d1);
  const tracker = trackAllStores(t);

  const assertReleased = () => {
    tracker.assertAllReleased();
    tracker.reset();
  };

  const zeroDb = countD1(d1);

  const emptyGuild = runGuildProfessions({ memberId: "   " });
  assert.equal(Exit.isExit(emptyGuild), true);
  assert.deepEqual((await zeroDb.measure(async () => { await assert.rejects(() => run(zeroDb, emptyGuild)); })).counts, { statements: 0, batches: 0 });
  assertReleased();

  const invalidGuild = runGuildProfessions({ memberId: M1 }, { extra: 1 });
  assert.equal(Exit.isExit(invalidGuild), true);
  const invalidGuildMeasured = await zeroDb.measure(() => run(zeroDb, invalidGuild));
  assert.equal(invalidGuildMeasured.value.kind, "invalid");
  assert.deepEqual(invalidGuildMeasured.counts, { statements: 0, batches: 0 });
  assertReleased();

  const emptyMine = runMyProfessions(env, { memberId: "", source: "chat" });
  assert.equal(Exit.isExit(emptyMine), true);
  assert.deepEqual((await zeroDb.measure(async () => { await assert.rejects(() => run(zeroDb, emptyMine)); })).counts, { statements: 0, batches: 0 });
  assertReleased();

  const missingSecretMine = await zeroDb.measure(() => run(zeroDb, runMyProfessions({}, { memberId: M1, source: "chat" })));
  assert.equal(missingSecretMine.value.kind, "refused");
  assert.deepEqual(missingSecretMine.counts, { statements: 0, batches: 0 });
  assertReleased();

  const invalidMine = runMyProfessions(env, { memberId: M1, source: "chat" }, { characterId: -1 });
  assert.equal(Exit.isExit(invalidMine), true);
  const invalidMineMeasured = await zeroDb.measure(() => run(zeroDb, invalidMine));
  assert.equal(invalidMineMeasured.value.kind, "invalid");
  assert.deepEqual(invalidMineMeasured.counts, { statements: 0, batches: 0 });
  assertReleased();

  const emptyUpdate = runUpdateMyProfessions(env, { memberId: "", source: "discord", now: NOW }, {});
  assert.equal(Exit.isExit(emptyUpdate), true);
  assert.deepEqual((await zeroDb.measure(async () => { await assert.rejects(() => run(zeroDb, emptyUpdate)); })).counts, { statements: 0, batches: 0 });
  assertReleased();

  const invalidUpdate = runUpdateMyProfessions(env, { memberId: M1, source: "discord", now: NOW }, {});
  assert.equal(Exit.isExit(invalidUpdate), true);
  const invalidUpdateMeasured = await zeroDb.measure(() => run(zeroDb, invalidUpdate));
  assert.equal(invalidUpdateMeasured.value.kind, "invalid");
  assert.deepEqual(invalidUpdateMeasured.counts, { statements: 0, batches: 0 });
  assertReleased();

  const missingSecretUpdate = await zeroDb.measure(() => run(zeroDb, runUpdateMyProfessions({}, { memberId: M1, source: "chat", now: NOW, requestId: "r1", readToken: "bad" }, { characterId: 1, revision: 0, primary: ["mining"] })));
  assert.equal(missingSecretUpdate.value.kind, "refused");
  assert.deepEqual(missingSecretUpdate.counts, { statements: 0, batches: 0 });
  assertReleased();

  const badTokenUpdate = await zeroDb.measure(() => run(zeroDb, runUpdateMyProfessions(env, { memberId: M1, source: "chat", now: NOW, requestId: "r1", readToken: "bad" }, { characterId: 1, revision: 0, primary: ["mining"] })));
  assert.equal(badTokenUpdate.value.kind, "refused");
  assert.deepEqual(badTokenUpdate.counts, { statements: 0, batches: 0 });
  assertReleased();

  const woCounted = countD1(d1);
  const emptyActor = runCreateWorkOrder({ memberId: "", requestId: "r1", now: NOW }, {});
  assert.equal(Exit.isExit(emptyActor), true, "runCreateWorkOrder empty actor");
  await assert.rejects(() => woCounted.measure(() => run(woCounted, emptyActor)));
  assert.deepEqual(woCounted.counts(), { statements: 0, batches: 0 }, "runCreateWorkOrder empty actor");
  assertReleased();

  const emptyRequestId = runCreateWorkOrder({ memberId: M1, requestId: "  ", now: NOW }, {});
  assert.equal(Exit.isExit(emptyRequestId), true, "runCreateWorkOrder empty requestId");
  await assert.rejects(() => woCounted.measure(() => run(woCounted, emptyRequestId)));
  assert.deepEqual(woCounted.counts(), { statements: 0, batches: 0 }, "runCreateWorkOrder empty requestId");
  assertReleased();

  const invalidWorkOrder = runCreateWorkOrder({ memberId: M1, requestId: "r1", now: NOW, callId: "c1" }, {});
  assert.equal(Exit.isExit(invalidWorkOrder), true, "runCreateWorkOrder invalid input");
  const invalidWorkOrderMeasured = await woCounted.measure(() => run(woCounted, invalidWorkOrder));
  assert.equal(invalidWorkOrderMeasured.value.kind, "invalid");
  assert.deepEqual(invalidWorkOrderMeasured.counts, { statements: 0, batches: 0 }, "runCreateWorkOrder invalid input");
  assertReleased();


  const deniedReport = await run(d1, handleProfessionsCommand({
    id: "cmd-1", actorId: M1, token: "t", channelId: CHANNEL, name: "professions", path: ["professions", "report"], values: new Map(), users: {},
  }, { env: { ...env }, now: NOW }));

  assert.ok(deniedReport !== null);
  assertReleased();

  const signer = await createInteractionSigner();
  const signedEnv: Env = { ...env, DB: zeroDb, DISCORD_PUBLIC_KEY: signer.publicKey };
  const ctx = { waitUntil() {} };

  const forgedRequest = await signer.sign({
    id: "810000000000000006",
    type: 3,
    application_id: env.DISCORD_APPLICATION_ID,
    guild_id: GUILD,
    channel_id: CHANNEL,
    token: "t",
    member: { user: { id: M1 } },
    data: { custom_id: "tiger-team:command:professions:open:bad:sig" },
  });

  const forgedComponent = await zeroDb.measure(() => handleRequest(forgedRequest, signedEnv, ctx, undefined, fetch, () => new Date(NOW)));
  assert.equal(forgedComponent.value.status, 200);
  assert.deepEqual(forgedComponent.counts, { statements: 0, batches: 0 });
  assertReleased();

  assert.equal((await handleRequest(new Request("https://tigerteam.gg/interactions", { method: "POST", body: "{}", headers: { "X-Signature-Ed25519": "00", "X-Signature-Timestamp": "1" } }), env, ctx)).status, 401);
  assertReleased();

  assert.equal((await handleRequest(new Request("https://tigerteam.gg/agent-tools/write/create_work_order", { method: "POST", headers: { Authorization: "Bearer bad" }, body: "{}" }), env, ctx)).status, 401);
  assertReleased();

  const assertRateLimitOpen = (label: string) => {
    assert.equal(tracker.addonSync.calls, 1, `${label}: expected 1 addonSync call, got ${tracker.addonSync.calls}`);
    tracker.assertAllReleased();
    tracker.reset();
  };

  assert.equal((await handleRequest(new Request("https://tigerteam.gg/api/addon/orders", { method: "POST", body: "{}" }), env, ctx)).status, 401);
  assertRateLimitOpen("handleRequest /api/addon/orders unauthorized");

  assert.equal((await handleRequest(new Request("https://tigerteam.gg/api/addon/orders/lists"), env, ctx)).status, 401);
  assertRateLimitOpen("handleRequest /api/addon/orders/lists unauthorized");

  const wrongKindProgram = processProfessionForumJob({
    id: "j1", job_key: "j1", kind: "other_kind", payload: "{}", state: "created", attempts: 0, lease: 0, result_ref: null, error: null, created_at: NOW, updated_at: NOW, finished_at: null,
  }, env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()));

  assert.equal(Exit.isExit(wrongKindProgram), true);
  const wrongKindMeasured = await zeroDb.measure(() => run(zeroDb, wrongKindProgram));
  assert.equal(wrongKindMeasured.value, false);
  assert.deepEqual(wrongKindMeasured.counts, { statements: 0, batches: 0 });
  tracker.assertAllReleased();
  tracker.reset();

  await consumeJobs({ messages: [] }, env);
  assertReleased();
});

test("multi-step actions, HTTP routes, and queue batches open one disposed runtime", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  seedCore(database);

  const runId = "710000000000000001";
  const sent: string[] = [];
  const env = makeEnv(d1, sent);
  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state) VALUES (?, ?, 'Alpha#0', ?, 'prof', ?, '2026-12-13', 'received')")
    .run(runId, M1, CHANNEL, NOW);
  database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_until, lease_owner, created_at) VALUES (?, 'runner', 'c:1', 'running', '2026-12-13T16:00:00.000Z', 'owner-1', ?)")
    .run(runId, NOW);

  const tracker = trackAllStores(t);

  const mine = await run(env, runMyProfessions(env, { memberId: M1, source: "chat" }));
  assert.equal(mine.kind, "loaded");
  tracker.assertAllReleased();

  tracker.reset();
  const readToken = await signCommandId("prof", "read", "1_0", `${FORM_SECRET}:${M1}:${runId}`);
  const updateArgs = { characterId: 1, revision: 0, primary: ["alchemy"], secondary: [], status: "confirmed", flexible: true };

  const updated = await run(env, runUpdateMyProfessions(env, {
    memberId: M1, source: "chat", now: NOW, requestId: runId, readToken,
    call: { id: "call-1", rawArguments: JSON.stringify(updateArgs) },
  }, updateArgs));

  assert.equal(updated.kind, "applied");
  tracker.assertAllReleased();

  tracker.reset();
  const runToken = await signRunToken(TOKEN_SECRET, { v: 1, run: runId, requester: M1, channel: CHANNEL, guild: GUILD, dm: false, exp: Math.floor(Date.parse("2026-12-13T16:00:00.000Z") / 1_000) });
  const ctx = { waitUntil() {} };

  t.mock.method(console, "info", () => {});

  const toolRead = await handleRequest(new Request("https://tigerteam.gg/agent-tools/read/guild_professions", {
    method: "POST",
    headers: { Authorization: `Bearer ${runToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ callId: "c-read", arguments: "{}" }),
  }), env, ctx, undefined, fetch, () => new Date(NOW));

  assert.equal(toolRead.status, 200);
  tracker.assertAllReleased();

  tracker.reset();

  const toolWo = await handleRequest(new Request("https://tigerteam.gg/agent-tools/write/create_work_order", {
    method: "POST",
    headers: { Authorization: `Bearer ${runToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ callId: "c-wo-1", arguments: JSON.stringify({ recipe: "Runecloth Bag", materials: "have", quantity: 1 }) }),
  }), env, ctx, undefined, fetch, () => new Date(NOW));

  assert.equal(toolWo.status, 200);
  tracker.assertAllReleased();

  tracker.reset();
  await run(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "profession-forum" }, { id: "profession_forum", job_key: "profession_forum", kind: "profession_forum", payload: "{}", now: NOW })));
  tracker.reset();

  let acks = 0;

  await consumeJobs({
    messages: [
      { body: { id: "profession_forum" }, ack() { acks += 1; }, retry() {} },
      { body: { id: "profession_forum" }, ack() { acks += 1; }, retry() {} },
    ],
  }, env, fetch);

  assert.equal(acks, 2);
  tracker.assertAllReleased();
});

test("addon order endpoints reject bad input with zero opens and run lists in one open", async t => {
  const fixture = await openFixture();
  t.after(() => { fixture.database.close(); });
  const env = makeEnv(fixture.d1);
  const { update_key: key } = await fixture.memberInstall("m1");
  fixture.database.prepare("INSERT INTO addon_character_crafts (character_id, profession, skill, max_skill, recipes_scanned_at, updated_at) VALUES (1, 'tailoring', 300, 300, ?, ?)")
    .run(NOW_SECONDS, NOW);
  fixture.database.prepare("INSERT INTO addon_learned_recipes (character_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id) VALUES (1, 'tailoring', 'r1', 'Runecloth Bag', 'Runecloth Bag', 14046, 18406)")
    .run();

  const tracker = trackAllStores(t);
  const ctx = { waitUntil() {} };

  const badJson = await handleRequest(new Request("https://tigerteam.gg/api/addon/orders", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: "{bad",
  }), env, ctx, undefined, fetch, () => new Date(NOW));

  assert.equal(badJson.status, 400);
  tracker.assertAllReleased();
  tracker.reset();

  const created = await handleRequest(new Request("https://tigerteam.gg/api/addon/orders", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ request_key: "req-key-1234", recipe: "Runecloth Bag", quantity: 1, materials: "have" }),
  }), env, ctx, undefined, fetch, () => new Date(NOW));

  assert.equal(created.status, 200);
  tracker.assertAllReleased();

  tracker.reset();

  const lists = await handleRequest(new Request("https://tigerteam.gg/api/addon/orders/lists", {
    headers: { Authorization: `Bearer ${key}` },
  }), env, ctx, undefined, fetch, () => new Date(NOW));

  assert.equal(lists.status, 200);
  tracker.assertAllReleased();
});

test("worker.scheduled with due profession forum and expired work order shares the single tick runtime", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const old = "2026-12-01T12:00:00.000Z";
  at.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Alpha', 'raider', ?)").run(M1, old);
  at.database.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('member_role_sync', ?, ?)")
    .run(JSON.stringify(MEMBER_ROLE_SETTINGS), old);
  at.database.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('profession_forum', ?, ?)")
    .run(JSON.stringify({ enabled: true, forum_id: "300000000000000001", category_id: "300000000000000002", allowed_role_ids: ["300000000000000003"], bot_user_id: "300000000000000004" }), old);
  at.database.prepare(`INSERT INTO guild_work_orders
    (id, request_key, requester_id, profession, recipe_key, recipe_name, quantity, materials, state, created_at, updated_at, expires_at)
    VALUES ('wo_00000000000000000000000000000001', 'addon:m1:k1', ?, 'tailoring', 'r1', 'Runecloth Bag', 1, 'have', 'open', ?, ?, ?)`)
    .run(M1, old, old, "2026-12-10T00:00:00.000Z");

  const sent: string[] = [];

  const env: Env = {
    ...makeEnv(at.env.DB, sent),
    ...at.env,
    ...MEMBER_ROLE_SETTINGS,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    DISCORD_RANK_ROLE_IDS: PROD_VARS.DISCORD_RANK_ROLE_IDS,
    DISCORD_GM_ROLE_ID: PROD_VARS.DISCORD_GM_ROLE_ID,
    DISCORD_DUTY_ROLE_IDS: PROD_VARS.DISCORD_DUTY_ROLE_IDS,
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_RAID_CHANNEL_ID: "300000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    JOBS: { async send(job) { sent.push(job.id); } },
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  const tracker = trackAllStores(t);

  await worker.scheduled({ scheduledTime: Date.parse(NOW) }, env);

  assert.equal(at.database.prepare("SELECT state FROM guild_work_orders WHERE id = 'wo_00000000000000000000000000000001'").get()?.["state"], "expired");
  assert.equal(sent.includes("profession_forum"), true);
  tracker.assertAllReleased();
});

test("profession and work order store failures keep their error class and exact messages", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  seedCore(database);

  const noBatch: D1Database = { prepare: query => d1.prepare(query) };
  await assert.rejects(
    () => run(noBatch, Effect.flatMap(ProfessionStore, store => store.save({ member_id: M1 }, {
      characterId: 1, revision: 0, choices: { primary: ["mining"], secondary: [], status: "confirmed", flexible: false }, now: NOW,
    }))),
    error => error instanceof ProfessionStoreError && error.message === "D1 batch support is required for profession writes",
  );

  await assert.rejects(
    () => run(d1, Effect.flatMap(ProfessionStore, store => store.report({ member_id: "   " }))),
    error => error instanceof ProfessionStoreError && error.message === "actor.member_id must not be empty",
  );

  await assert.rejects(
    () => run(d1, Effect.flatMap(WorkOrderStore, store => store.expireStale("invalid"))),
    error => error instanceof RangeError && error.message === "Invalid time value",
  );
});
