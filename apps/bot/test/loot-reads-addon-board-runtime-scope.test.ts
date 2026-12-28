import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { signRunToken } from "@tiger/core/run-token";
import { countD1, type D1Counts } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import {
  prepareAddonRequest,
  processAddonSettlementJob,
  runAddonSettlementMaintenance,
  settleRaidsNow,
} from "../src/addon-api.ts";
import { handleAddonCommand } from "../src/addon-commands.ts";
import { assignHeldEvents } from "../src/addon-ops.ts";
import { handleAddonWebRequest } from "../src/addon-web.ts";
import { applicationDigest, applicationSignatures } from "../src/application-security.ts";
import type { CommandContext, CommandInput } from "../src/command-context.ts";
import { routeCommand } from "../src/command-routes.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { runLootBoard } from "../src/loot-board.ts";
import { handleLootRecordsCommand } from "../src/loot-records-commands.ts";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import {
  INSTALL_ONE,
  lootSeen,
  NAMES,
  OFFICERS,
  openFixture,
  RAID_CHANNEL,
  roster,
  SETTLE,
  UPLOAD,
} from "./core/addon-fixture.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { createInteractionSigner, run, withTestStores, runWithStores } from "./run-effect.ts";

const NOW = "2026-09-10T12:00:00.000Z";

const AFTER_SIX = "2026-09-19T02:00:00.000Z";

const ORIGIN = "https://tigerteam.gg";

const SECRET = "local-form-secret-at-least-32-characters";

const BOARD_CHANNEL = "300000000000000009";

const GM_ID = "100000000000000001";

const decodeToken = Schema.Struct({ token: Schema.String });

const decodeBoardBody = Schema.Struct({ content: Schema.String });

function makeEnv(db: D1Database, sent: Array<{ readonly id: string; readonly delaySeconds?: number | undefined }> = [], boardChannel?: string): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    DB: db,
    AH_FILES: new MemoryAuctionBucket(),
    ...MEMBER_ROLE_SETTINGS,
    DISCORD_BOT_TOKEN: "tok",
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    DISCORD_RANK_ROLE_IDS: PROD_VARS.DISCORD_RANK_ROLE_IDS,
    DISCORD_GM_ROLE_ID: PROD_VARS.DISCORD_GM_ROLE_ID,
    DISCORD_DUTY_ROLE_IDS: PROD_VARS.DISCORD_DUTY_ROLE_IDS,
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS,
    DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL,
    DISCORD_LOOT_STANDINGS_CHANNEL_ID: boardChannel ?? "",
    PUBLIC_SITE_ORIGIN: ORIGIN,
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "local-public-key",
    DISCORD_APPLICATION_ID: "100000000000000099",
    DISCORD_CLIENT_SECRET: "local-client-secret",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    FILES: { async get() { return null; } },
    FORM_SECRET: SECRET,
    JOBS: { async send(job: { readonly id: string }, options?: { readonly delaySeconds?: number }) { sent.push({ id: job.id, delaySeconds: options?.delaySeconds }); } },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("Test must not call AI"); } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
  };
}

function makeCommandInput(path: readonly string[], actorId: string, values: Readonly<Record<string, string | number | boolean>> = {}): CommandInput {
  return {
    id: "cmd-1",
    actorId,
    token: "t",
    channelId: "300000000000000010",
    guildId: "200000000000000001",
    name: path[0] ?? "",
    path,
    values: new Map(Object.entries(values)),
    users: {},
  };
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  return input instanceof Request ? input.url : input instanceof URL ? input.href : input;
}

function makeBoardTransport() {
  const messages = new Map<string, string>();
  let seq = 1;

  const transport: typeof fetch = async (input, init) => {
    const url = requestUrl(input);
    const method = init?.method ?? "GET";

    if (url.endsWith("/users/@me")) return Response.json({ id: "bot-1" });

    if (method === "GET" && url.includes("?limit=100")) return Response.json([]);

    if (method === "POST") {
      const id = `msg-${seq++}`;
      const body = Schema.decodeUnknownSync(decodeBoardBody)(JSON.parse(String(init?.body ?? "{}")));
      messages.set(id, body.content);

      return Response.json({ id });
    }

    if (method === "PATCH") {
      const id = url.split("/").pop() ?? "msg-0";
      const body = Schema.decodeUnknownSync(decodeBoardBody)(JSON.parse(String(init?.body ?? "{}")));
      messages.set(id, body.content);

      return Response.json({ id });
    }

    return new Response(null, { status: 204 });
  };

  return { transport, messages };
}

function expectCounts(label: string, actual: D1Counts, expected: D1Counts): void {
  assert.deepEqual(actual, expected, `${label} countD1 mismatch`);
}

test("U45 addon API, maintenance, and settlement job run and runtime opens", async t => {
  const tracker = trackAllStores(t);
  const ctx = { waitUntil() {} };

  {
    const f = await openFixture();
    t.after(() => { f.database.close(); });
    const counted = countD1(f.d1);
    const sent: Array<{ readonly id: string; readonly delaySeconds?: number | undefined }> = [];

    const env = {
      DB: counted,
      JOBS: { async send(m: { readonly id: string }) { sent.push(m); } },
      DISCORD_OFFICERS_CHANNEL_ID: OFFICERS,
      DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL,
      DISCORD_BOT_TOKEN: "tok",
    };

    const emptySettle = settleRaidsNow(env, [], NOW);
    assert.ok(Exit.isExit(emptySettle));
    expectCounts("settleRaidsNow:empty", (await counted.measure(() => run(env, emptySettle))).counts, { statements: 0, batches: 0 });

    const noJobsSettle = settleRaidsNow({ ...env, JOBS: undefined }, [1], NOW);
    assert.ok(Exit.isExit(noJobsSettle));
    await run(env, noJobsSettle);

    tracker.reset();
    await run(env, settleRaidsNow(env, [1], NOW, "k1"));
    tracker.assertOpens(1);

    tracker.reset();
    await run(env, settleRaidsNow(env, [1], NOW, "k1"));
    tracker.assertOpens(1);

    tracker.reset();
    await run(env, settleRaidsNow(env, [1, 2], NOW, "k2"));
    tracker.assertOpens(1);

    const failEnv = { ...env, JOBS: { async send() { throw new Error("queue down"); } } };
    tracker.reset();
    counted.reset();
    await assert.rejects(
      () => run(failEnv, settleRaidsNow(failEnv, [1], NOW, "k-fail")),
      error => error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === "queue down",
    );
    tracker.assertOpens(1);

    tracker.reset();
    await run(env, runAddonSettlementMaintenance(env, NOW));
    tracker.assertOpens(1);

    f.database.prepare("INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at) VALUES (1, 1, 1, '[\"PRIEST\"]', '[\"healer\"]', '[]', 'gm', 'Launch', '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z')").run();
    f.database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', '2026-09-05T00:00:00Z', '{\"F1\":\"ok\"}')").run();
    f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', 'officer', 'h1', 'PC', ?)").run(NOW);
    f.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES ('inst-1', 'dev1', ?)").run(NOW);
    f.database.prepare("INSERT INTO raid_loot_snapshots (raid_id, payload, taken_at) VALUES (1, '{\"legendary\":{\"slug\":\"taldramir\"}}', ?)").run(NOW);
    f.database.prepare("INSERT INTO qm_chain_reports (raid_id, state, history, gaps, updated_at) VALUES (1, 'incomplete', '[\"inst-1\"]', '[]', ?)").run(NOW);
    f.database.prepare("INSERT INTO qm_chain_incidents (incident_key, raid_id, copy_key, kind, evidence, pending) VALUES ('inc-1', 1, 'copy-1', 'missing_receipt', '{}', 1)").run();
    f.database.prepare("INSERT INTO qm_chain_member_notices (notice_key, member_id, kind, at) VALUES ('not-1', 'm1', 'pass', 100)").run();

    tracker.reset();
    await run(env, runAddonSettlementMaintenance(env, AFTER_SIX));
    tracker.assertOpens(1);
  }

  {
    const f = await openFixture();
    t.after(() => { f.database.close(); });
    const counted = countD1(f.d1);
    const sent: Array<{ readonly id: string; readonly delaySeconds?: number | undefined }> = [];
    const env = makeEnv(counted, sent);
    const clock = () => new Date(UPLOAD);

    const issued = await f.data.issueLinkCode("officer", UPLOAD);
    assert.equal(issued.outcome, "ok");

    const linked = await handleRequest(new Request(`${ORIGIN}/api/addon/link`, {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7" },
      body: JSON.stringify({ code: issued.code, install_name: "Test PC" }),
    }), env, ctx, undefined, fetch, clock);

    const { token } = Schema.decodeUnknownSync(decodeToken)(await linked.json());

    const stateUnauth = await counted.measure(() => handleRequest(new Request(`${ORIGIN}/api/addon/state`), env, ctx, undefined, fetch, clock));
    assert.equal(stateUnauth.value.status, 401);
    expectCounts("addon:state_unauth", stateUnauth.counts, { statements: 0, batches: 0 });

    tracker.reset();

    const stateOk = await handleRequest(new Request(`${ORIGIN}/api/addon/state?install_id=${INSTALL_ONE}&addon_version=0.14.16`, {
      headers: { authorization: `Bearer ${token}` },
    }), env, ctx, undefined, fetch, clock);

    assert.equal(stateOk.status, 200);
    tracker.assertOpens(1);

    const syncWrongMethod = await handleRequest(new Request(`${ORIGIN}/api/addon/sync`, { method: "GET" }), env, ctx, undefined, fetch, clock);
    assert.equal(syncWrongMethod.status, 405);

    const syncUnauth = await counted.measure(() => handleRequest(new Request(`${ORIGIN}/api/addon/sync`, { method: "POST", body: "{}" }), env, ctx, undefined, fetch, clock));
    assert.equal(syncUnauth.value.status, 401);
    expectCounts("addon:sync_unauth", syncUnauth.counts, { statements: 0, batches: 0 });

    tracker.reset();

    const syncBad = await handleRequest(new Request(`${ORIGIN}/api/addon/sync`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: "{bad",
    }), env, ctx, undefined, fetch, clock);

    assert.equal(syncBad.status, 400);
    tracker.assertOpens(1);

    tracker.reset();

    const syncOk = await handleRequest(new Request(`${ORIGIN}/api/addon/sync`, {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        install_id: INSTALL_ONE,
        addon_version: "0.14.16",
        events: [
          roster(1, 600, [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4]),
          lootSeen(2, 1200, "One", [{ slot: "Creature-0-1:1", item: "Shield", itemId: 5001 }]),
        ],
      }),
    }), env, ctx, undefined, fetch, clock);

    assert.equal(syncOk.status, 200);
    tracker.assertOpens(1);

    const jobId = sent.find(item => item.id.startsWith("addon-settle:"))?.id;
    assert.ok(jobId !== undefined);
    const job = await run(f.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: jobId })));
    assert.ok(job !== null);

    const unrelatedJob = processAddonSettlementJob({ ...job, kind: "other" }, env);
    assert.ok(Exit.isExit(unrelatedJob));
    expectCounts("settlementJob:unrelated", (await counted.measure(() => run(env, unrelatedJob))).counts, { statements: 0, batches: 0 });

    tracker.reset();
    await run(env, processAddonSettlementJob(job, env, clock));
    tracker.assertOpens(1);

    const jobAfterDefer = await run(f.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: jobId })));
    assert.ok(jobAfterDefer !== null);
    tracker.reset();
    await run(env, processAddonSettlementJob(jobAfterDefer, env, () => new Date(SETTLE)));
    tracker.assertOpens(1);

    const badJob = (await run(f.d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "test" }, {
      id: "addon-settle:1:bad-json",
      job_key: "addon-settle:1:bad-json",
      kind: "addon_settlement",
      payload: "{bad",
      now: SETTLE,
    })))).job;

    tracker.reset();
    counted.reset();
    await assert.rejects(() => run(env, processAddonSettlementJob(badJob, env, () => new Date(SETTLE))), SyntaxError);
    assert.equal(f.database.prepare("SELECT state FROM jobs WHERE id = 'addon-settle:1:bad-json'").get()?.["state"], "created");
    tracker.assertOpens(1);

    const importUnauth = await counted.measure(() => handleRequest(new Request(`${ORIGIN}/api/addon/legendary/import`, { method: "POST", body: "{}" }), env, ctx, undefined, fetch, clock));
    assert.equal(importUnauth.value.status, 401);
    expectCounts("addon:import_unauth", importUnauth.counts, { statements: 0, batches: 0 });

    tracker.reset();

    const importBad = await handleRequest(new Request(`${ORIGIN}/api/addon/legendary/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ install_id: INSTALL_ONE, events: [] }),
    }), env, ctx, undefined, fetch, clock);

    assert.equal(importBad.status, 400);
    tracker.assertOpens(1);

    tracker.reset();
    const diagUnauth = await handleRequest(new Request(`${ORIGIN}/api/addon/diagnostics`, { method: "POST", body: "{}" }), env, ctx, undefined, fetch, clock);
    assert.equal(diagUnauth.status, 401);
    tracker.assertOpens(1);

    tracker.reset();

    const diagBad = await handleRequest(new Request(`${ORIGIN}/api/addon/diagnostics`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ version: "0.14.16", reports: [{ code: "addon_action_failed", context: "action" }] }),
    }), env, ctx, undefined, fetch, clock);

    assert.equal(diagBad.status, 400);
    tracker.assertOpens(1);

    tracker.reset();

    const diagOk = await handleRequest(new Request(`${ORIGIN}/api/addon/diagnostics`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ reports: [{ version: "0.14.16", code: "addon_action_failed", context: "action" }] }),
    }), env, ctx, undefined, fetch, clock);

    assert.equal(diagOk.status, 200);
    tracker.assertOpens(1);

    tracker.reset();
    await withTestStores(counted, async shared => {
      const preparedDiag = await prepareAddonRequest(new Request(`${ORIGIN}/api/addon/diagnostics`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ reports: [{ version: "0.14.16", code: "addon_action_failed", context: "slash" }] }),
      }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()));

      const diagShared = preparedDiag.kind === "response" ? preparedDiag.response : await runWithStores(shared, preparedDiag.effect);

      assert.equal(diagShared?.status, 200);
    });
    tracker.assertOpens(1);
  }
});

test("U45 addon commands, loot board, web routes, records, and command routing run and runtime opens", async t => {
  const tracker = trackAllStores(t);
  const ctx = { waitUntil() {} };

  {
    const f = await openFixture();
    t.after(() => { f.database.close(); });
    const counted = countD1(f.d1);
    const sent: Array<{ readonly id: string }> = [];
    const cmdCtx = { env: { DB: counted, JOBS: { async send(m: { readonly id: string }) { sent.push(m); } } }, now: UPLOAD };

    const signer = await createInteractionSigner(ORIGIN);
    const cmdEnv: Env = { ...makeEnv(counted, sent), DISCORD_PUBLIC_KEY: signer.publicKey };
    const uploadClock = () => new Date(UPLOAD);
    const raiderSnow = "400000000000000021";
    const officerSnow = "400000000000000022";
    f.database.prepare("INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider Snow', 'raider', '[]', ?), (?, 'Officer Snow', 'officer', '[\"loot\"]', ?)").run(raiderSnow, NOW, officerSnow, NOW);
    let addonSeq = 0;

    const invokeAddonSlash = async (sub: string, actorId: string, options: ReadonlyArray<{ readonly name: string; readonly type: number; readonly value: string }> = []) => {
      addonSeq += 1;

      const req = await signer.sign({
        id: `8300000000000000${String(addonSeq).padStart(2, "0")}`,
        type: 2,
        application_id: cmdEnv.DISCORD_APPLICATION_ID,
        guild_id: cmdEnv.DISCORD_GUILD_ID,
        channel_id: OFFICERS,
        token: "t",
        member: { user: { id: actorId } },
        data: { name: "officer", options: [{ name: "addon", type: 2, options: [{ name: sub, type: 1, options }] }] },
      });

      const tasks: Promise<unknown>[] = [];
      const res = await handleRequest(req, cmdEnv, { waitUntil(task) { tasks.push(task); } }, undefined, fetch, uploadClock);
      await Promise.all(tasks);

      return res;
    };

    const unknownCmd = handleAddonCommand(makeCommandInput(["addon", "other"], "officer"), cmdCtx);
    assert.ok(Exit.isExit(unknownCmd));
    expectCounts("addonCmd:unknown", (await counted.measure(() => invokeAddonSlash("other", officerSnow))).counts, { statements: 0, batches: 0 });

    tracker.reset();
    await invokeAddonSlash("unlink", raiderSnow);
    tracker.assertOpens(1);

    tracker.reset();
    await invokeAddonSlash("unlink", officerSnow);
    tracker.assertOpens(1);

    tracker.reset();
    await invokeAddonSlash("held", raiderSnow);
    tracker.assertOpens(1);

    tracker.reset();
    await invokeAddonSlash("held", officerSnow);
    tracker.assertOpens(1);

    tracker.reset();
    await invokeAddonSlash("held", officerSnow, [{ name: "raid", type: 3, value: "nope" }]);
    tracker.assertOpens(1);

    tracker.reset();
    await invokeAddonSlash("held", officerSnow, [{ name: "raid", type: 3, value: "999" }]);
    tracker.assertOpens(1);

    const badUploader = assignHeldEvents(cmdCtx, "officer", 1, "Raid 1", "x");
    assert.ok(Exit.isExit(badUploader));
    expectCounts("assignHeld:bad_uploader", (await counted.measure(() => run(cmdCtx.env, badUploader))).counts, { statements: 0, batches: 0 });

    f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', ?, 'h1', 'PC', ?)").run(officerSnow, NOW);
    f.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES (?, 'dev1', ?)").run(INSTALL_ONE, NOW);
    f.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'settled', ?, ?, 1)").run(UPLOAD, UPLOAD);
    f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, ambiguous, received_at) VALUES ('ev-h1', 'dev1', ?, 1, 'loot_award', ?, ?, 1, 1, ?)")
      .run(INSTALL_ONE, Date.parse("2026-09-18T17:30:00Z") / 1000, JSON.stringify({ slot_key: "s1", name: "Shield" }), UPLOAD);

    tracker.reset();
    await invokeAddonSlash("held", officerSnow, [{ name: "raid", type: 3, value: "1" }]);
    tracker.assertOpens(1);
  }

  {
    const f = await openFixture();
    t.after(() => { f.database.close(); });
    const counted = countD1(f.d1);
    const { transport } = makeBoardTransport();
    const env = { DB: counted, DISCORD_BOT_TOKEN: "tok", DISCORD_LOOT_STANDINGS_CHANNEL_ID: BOARD_CHANNEL };

    tracker.reset();
    const noChannel = runLootBoard({ DISCORD_BOT_TOKEN: "tok" }, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()));
    assert.ok(Exit.isExit(noChannel));
    expectCounts("lootBoard:no_channel", (await counted.measure(() => run(counted, noChannel))).counts, { statements: 0, batches: 0 });

    tracker.reset();
    await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    tracker.assertOpens(1);

    tracker.reset();
    await run(env.DB, runLootBoard(env, "2026-09-10T12:15:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    tracker.assertOpens(1);

    tracker.reset();
    await run(env.DB, runLootBoard(env, "2026-09-18T17:30:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    tracker.assertOpens(1);

    tracker.reset();
    await run(env.DB, runLootBoard(env, "2026-09-10T12:20:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "write"));
    tracker.assertOpens(1);

    f.database.prepare("UPDATE qm_seasons SET name = 'Test Edited' WHERE id = 1").run();
    tracker.reset();
    await run(env.DB, runLootBoard(env, "2026-09-10T12:25:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "write"));
    tracker.assertOpens(1);

    f.database.prepare("UPDATE qm_seasons SET name = 'Test Locked' WHERE id = 1").run();
    f.database.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by) VALUES ('loot_standings_board_run', ?, ?, 'maintenance')")
      .run(JSON.stringify({ run: "2026-09-10T12:29:00.000Z", until: "2026-09-10T12:35:00.000Z" }), "2026-09-10T12:29:00.000Z");
    tracker.reset();
    await run(env.DB, runLootBoard(env, "2026-09-10T12:30:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "write"));
    tracker.assertOpens(1);

    f.database.prepare("DELETE FROM settings WHERE key = 'loot_standings_board_run'").run();

    const brokenDb: D1Database = {
      prepare(sql) {
        if (sql.startsWith("SELECT id, name, seed, started_at, ledger_revision FROM qm_seasons")) throw new Error("Board build failed");

        return f.d1.prepare(sql);
      },
    };

    tracker.reset();
    await assert.rejects(
      () => run(brokenDb, runLootBoard(env, "2026-09-10T12:40:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "write")),
      error => error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === "Board build failed",
    );
    tracker.assertOpens(1);
  }

  {
    const f = await openFixture();
    t.after(() => { f.database.close(); });
    const counted = countD1(f.d1);
    const token = "a".repeat(32);
    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'GM Two', 'gm', '[]', ?)").run(GM_ID, NOW);
    f.database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, '2026-09-11T00:00:00.000Z')")
      .run(await applicationDigest(token), GM_ID);

    const transport: typeof fetch = async input => {
      const url = requestUrl(input);

      if (url.includes("/members/")) return Response.json({ user: { id: GM_ID }, roles: [] });

      return Response.json({ owner_id: GM_ID });
    };

    const sent: Array<{ readonly id: string }> = [];
    const env = makeEnv(counted, sent);
    const clock = () => new Date(NOW);

    const prizedOut = await counted.measure(() => handleRequest(new Request(`${ORIGIN}/officers/prized`), env, ctx, undefined, transport, clock));
    assert.equal(prizedOut.value.status, 302);
    expectCounts("prizedWeb:signed_out", prizedOut.counts, { statements: 0, batches: 0 });

    const prizedBadCookie = await handleRequest(new Request(`${ORIGIN}/officers/prized`, { headers: { Cookie: "tt_event_session=not-hex" } }), env, ctx, undefined, transport, clock);
    assert.equal(prizedBadCookie.status, 302);

    const prizedMethod = await handleRequest(new Request(`${ORIGIN}/officers/prized`, { method: "DELETE" }), env, ctx, undefined, transport, clock);
    assert.equal(prizedMethod.status, 405);

    tracker.reset();

    const prizedGet = await handleRequest(new Request(`${ORIGIN}/officers/prized`, {
      headers: { Cookie: `tt_event_session=${token}` },
    }), env, ctx, undefined, transport, clock);

    assert.equal(prizedGet.status, 200);
    tracker.assertOpens(1);

    const csrf = await applicationSignatures(SECRET).sign("csrf", `officer-prized:${token}`);
    tracker.reset();

    const prizedAdd = await handleRequest(new Request(`${ORIGIN}/officers/prized`, {
      method: "POST",
      headers: { Cookie: `tt_event_session=${token}`, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: csrf, action: "add_prized", item: "Sunblade" }).toString(),
    }), env, ctx, undefined, transport, clock);

    assert.equal(prizedAdd.status, 303);
    tracker.assertOpens(1);

    f.database.prepare("UPDATE qm_seasons SET status = 'closed' WHERE id = 1").run();
    f.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (2, 'Season Two', 'open', 's2', ?, ?)").run(GM_ID, NOW);
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_boss) VALUES (60123, 'Waiting Blade', 4, 'unreviewed', 'Boss')").run();
    f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-p', ?, 'hp', 'PC', ?)").run(GM_ID, NOW);
    f.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES ('inst-p', 'dev-p', ?)").run(NOW);
    f.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'collecting', ?, ?, 1)").run(NOW, NOW);
    f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, raid_id) VALUES ('ev-w1', 'dev-p', 'inst-p', 1, 'award', 100, '{\"item_id\":60123}', 1, ?, 1)").run(NOW);

    tracker.reset();

    const prizedSeason = await handleRequest(new Request(`${ORIGIN}/officers/prized`, {
      method: "POST",
      headers: { Cookie: `tt_event_session=${token}`, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: csrf, action: "set_season", item_id: "60123", season: "Season Two" }).toString(),
    }), env, ctx, undefined, transport, clock);

    assert.equal(prizedSeason.status, 303);
    assert.ok(sent.some(item => item.id.startsWith("addon-settle:1:season-")));
    tracker.assertOpens(1);

    const addonWebOut = await counted.measure(() => handleRequest(new Request(`${ORIGIN}/addon`), env, ctx, undefined, transport, clock));
    assert.equal(addonWebOut.value.status, 302);
    expectCounts("addonWeb:signed_out", addonWebOut.counts, { statements: 0, batches: 0 });

    tracker.reset();

    const addonWebOk = await handleRequest(new Request(`${ORIGIN}/addon`, {
      headers: { Cookie: `tt_event_session=${token}` },
    }), env, ctx, undefined, transport, clock);

    assert.equal(addonWebOk.status, 200);
    tracker.assertOpens(1);

    tracker.reset();
    await withTestStores(counted, async shared => {
      const sharedWeb = await runWithStores(shared, handleAddonWebRequest(new Request(`${ORIGIN}/addon`, {
        headers: { Cookie: `tt_event_session=${token}` },
      }), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW));

      assert.equal(sharedWeb?.status, 200);
    });
    tracker.assertOpens(1);
  }

  {
    const f = await openFixture();
    t.after(() => { f.database.close(); });
    const counted = countD1(f.d1);

    tracker.reset();
    const plainRoute = routeCommand(makeCommandInput(["raid", "schedule"], "officer"), NOW);
    assert.ok(Exit.isExit(plainRoute));
    expectCounts("routeCommand:plain", (await counted.measure(() => run(counted, plainRoute))).counts, { statements: 0, batches: 0 });

    tracker.reset();
    await run(counted, routeCommand(makeCommandInput(["officer", "raid", "check"], "officer"), NOW));
    tracker.assertOpens(1);

    tracker.reset();
    await run(counted, routeCommand(makeCommandInput(["raid", "log"], "officer"), NOW));
    tracker.assertOpens(1);

    tracker.reset();
    await withTestStores(counted, async shared => {
      await runWithStores(shared, routeCommand(makeCommandInput(["officer", "raid", "check"], "officer"), NOW));
      await runWithStores(shared, routeCommand(makeCommandInput(["raid", "log"], "officer"), NOW));
    });
    tracker.assertOpens(1);

    const env = makeEnv(counted);
    const commandContext: CommandContext = { env, context: ctx, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), now: NOW };

    tracker.reset();
    const wrongName = handleLootRecordsCommand(makeCommandInput(["other", "mine"], "officer"), commandContext);
    assert.ok(Exit.isExit(wrongName));
    expectCounts("lootRecords:wrong_name", (await counted.measure(() => run(counted, wrongName))).counts, { statements: 0, batches: 0 });

    tracker.reset();
    await run(counted, handleLootRecordsCommand(makeCommandInput(["records", "mine"], "officer"), commandContext));
    tracker.assertOpens(1);

    tracker.reset();
    const missingId = handleLootRecordsCommand(makeCommandInput(["records", "resolve"], "officer"), commandContext);
    assert.ok(Exit.isExit(missingId));
    expectCounts("lootRecords:resolve_missing_id", (await counted.measure(() => run(counted, missingId))).counts, { statements: 0, batches: 0 });

    tracker.reset();
    const badKind = handleLootRecordsCommand(makeCommandInput(["records", "incident"], "officer", { kind: "not_a_kind", raid: "1" }), commandContext);
    assert.ok(Exit.isExit(badKind));
    expectCounts("lootRecords:incident_bad_kind", (await counted.measure(() => run(counted, badKind))).counts, { statements: 0, batches: 0 });

    tracker.reset();
    const missingMember = handleLootRecordsCommand(makeCommandInput(["records", "bench"], "officer", { raid: "1" }), commandContext);
    assert.ok(Exit.isExit(missingMember));
    expectCounts("lootRecords:bench_missing_member", (await counted.measure(() => run(counted, missingMember))).counts, { statements: 0, batches: 0 });

    tracker.reset();
    await run(counted, handleLootRecordsCommand(makeCommandInput(["records", "incident"], "officer", { kind: "other", raid: "1", item: "Sword", what: "Misdelivered" }), commandContext));
    tracker.assertOpens(1);

    tracker.reset();
    await run(counted, handleLootRecordsCommand(makeCommandInput(["records", "bench"], "officer", { raid: "1", member: "m1", from: 0, to: 30 }), commandContext));
    tracker.assertOpens(1);
  }
});

test("U45 officerLootTools reuses one runtime for assignHeldEvents and settleRaidsNow", async t => {
  const f = await openFixture();
  t.after(() => { f.database.close(); });
  const sent: Array<{ readonly id: string }> = [];
  const env = makeEnv(f.d1, sent);
  const tracker = trackAllStores(t);

  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', 'gm', 'h1', 'PC', ?)").run(NOW);
  f.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES (?, 'dev1', ?)").run(INSTALL_ONE, NOW);
  f.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'settled', ?, ?, 1)").run(UPLOAD, UPLOAD);
  f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, ambiguous, received_at) VALUES ('ev-h1', 'dev1', ?, 1, 'loot_award', ?, ?, 1, 1, ?)")
    .run(INSTALL_ONE, Date.parse("2026-09-18T17:30:00Z") / 1000, JSON.stringify({ slot_key: "s1", name: "Shield" }), UPLOAD);

  t.mock.method(console, "info", () => {});
  const runId = "730000000000000001";
  f.database.prepare("INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'GM Snow', 'gm', '[]', ?)").run(GM_ID, NOW);
  f.database.prepare("UPDATE addon_devices SET member_id = ? WHERE id = 'dev1'").run(GM_ID);
  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'GM', ?, 'loot', ?, '2026-09-18')").run(runId, GM_ID, OFFICERS, UPLOAD);
  f.database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'k-held', 'running', 'w1', '2026-09-18T21:00:00.000Z', ?)").run(runId, UPLOAD);
  const runToken = await signRunToken(SECRET, { v: 1, run: runId, requester: GM_ID, channel: OFFICERS, guild: env.DISCORD_GUILD_ID, dm: true, exp: Math.floor(Date.parse(UPLOAD) / 1_000) + 300 });
  const toolEnv: Env = { ...env, AGENT_RUN_TOKEN_SECRET: SECRET };

  const gmFetch: typeof fetch = async input => {
    const url = String(input instanceof Request ? input.url : input);

    if (url.endsWith(`/guilds/${env.DISCORD_GUILD_ID}`)) return Response.json({ id: env.DISCORD_GUILD_ID, owner_id: GM_ID });

    return Response.json({});
  };

  tracker.reset();

  const heldRes = await handleRequest(new Request(`${ORIGIN}/agent-tools/write/manage_loot_addon`, {
    method: "POST",
    headers: { Authorization: `Bearer ${runToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ callId: "call-held-1", arguments: JSON.stringify({ action: "held", raid: 1 }) }),
  }), toolEnv, { waitUntil() {} }, undefined, gmFetch, () => new Date(UPLOAD));

  assert.equal(heldRes.status, 200);
  const heldOut = await heldRes.text();

  assert.equal(heldOut.includes("Done."), true);
  tracker.assertOpens(1);

  f.database.prepare("UPDATE qm_seasons SET status = 'closed' WHERE id = 1").run();
  f.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (2, 'Season Two', 'open', 's2', 'gm', ?)").run(NOW);
  f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_boss) VALUES (60124, 'Waiting Axe', 4, 'unreviewed', 'Boss')").run();
  f.database.prepare("UPDATE addon_raid_settlements SET state = 'collecting' WHERE raid_id = 1").run();
  f.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, raid_id) VALUES ('ev-w2', 'dev1', ?, 2, 'award', 100, '{\"item_id\":60124}', 1, ?, 1)").run(INSTALL_ONE, NOW);

  tracker.reset();
  sent.length = 0;

  const reviewRes = await handleRequest(new Request(`${ORIGIN}/agent-tools/write/review_loot_items`, {
    method: "POST",
    headers: { Authorization: `Bearer ${runToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ callId: "call-season-1", arguments: JSON.stringify({ season: { name: "Season Two", items: ["60124"] } }) }),
  }), toolEnv, { waitUntil() {} }, undefined, gmFetch, () => new Date(UPLOAD));

  assert.equal(reviewRes.status, 200);
  const reviewOut = await reviewRes.text();

  assert.equal(reviewOut.includes("error"), false);
  assert.ok(sent.some(item => item.id.startsWith("addon-settle:1:season-call:")));
  tracker.assertOpens(1);
});

test("U45 consumeJobs and worker.scheduled share one runtime with due settlement and loot board work", async t => {
  const tracker = trackAllStores(t);

  {
    const f = await openFixture();
    t.after(() => { f.database.close(); });
    const env = makeEnv(f.d1);
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, season_id) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Keep Two', 10, 0, 'planned', 1)").run();
    f.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'collecting', ?, ?, 1), (2, 'collecting', ?, ?, 1)").run(UPLOAD, UPLOAD, UPLOAD, UPLOAD);
    await run(f.d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "test" }, {
      id: "addon-settle:1:b1",
      job_key: "addon-settle:1:b1",
      kind: "addon_settlement",
      payload: JSON.stringify({ raid_id: 1 }),
      now: SETTLE,
    })));
    await run(f.d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "test" }, {
      id: "addon-settle:2:b1",
      job_key: "addon-settle:2:b1",
      kind: "addon_settlement",
      payload: JSON.stringify({ raid_id: 2 }),
      now: SETTLE,
    })));

    let acks = 0;
    tracker.reset();
    await consumeJobs({
      messages: [
        { body: { id: "addon-settle:1:b1" }, ack() { acks += 1; }, retry() {} },
        { body: { id: "addon-settle:2:b1" }, ack() { acks += 1; }, retry() {} },
      ],
    }, env, async () => Response.json({ id: "1" }));

    assert.equal(acks, 2);
    tracker.assertOpens(1);
  }

  const runTick = async (withDueWork: boolean) => {
    const at = patchbotFixture();
    const realFetch = globalThis.fetch;
    const sent: Array<{ readonly id: string }> = [];

    try {
      const env: Env = { ...makeEnv(at.env.DB, sent, withDueWork ? BOARD_CHANNEL : undefined), ...at.env, PUBLIC_SITE_ORIGIN: "https://scheduled.test" };
      const { transport: boardTransport } = makeBoardTransport();

      const combinedTransport: typeof fetch = async (input, init) => {
        const url = requestUrl(input);

        if (url.includes(`/channels/${BOARD_CHANNEL}/messages`) || url.endsWith("/users/@me")) {
          return boardTransport(input, init);
        }

        return at.transport(input, init);
      };

      if (withDueWork) {
        at.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('100000000000000011', 'GM', 'gm', '[]', ?), ('100000000000000012', 'Raider', 'raider', '[]', ?)").run(NOW, NOW);
        at.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Keep', 10, 0, 'planned')").run();
        at.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', '100000000000000011', 'h1', 'PC', ?)").run(NOW);
        at.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES ('inst-1', 'dev1', ?)").run(NOW);
        at.database.prepare("INSERT INTO raid_loot_snapshots (raid_id, payload, taken_at) VALUES (1, '{\"legendary\":{\"slug\":\"taldramir\"}}', ?)").run(NOW);
        at.database.prepare("INSERT INTO qm_chain_reports (raid_id, state, history, gaps, updated_at) VALUES (1, 'incomplete', '[\"inst-1\"]', '[]', ?)").run(NOW);
        at.database.prepare("INSERT INTO qm_chain_incidents (incident_key, raid_id, copy_key, kind, evidence, pending) VALUES ('inc-1', 1, 'copy-1', 'missing_receipt', '{}', 1)").run();
        at.database.prepare("INSERT INTO qm_chain_member_notices (notice_key, member_id, kind, at) VALUES ('not-1', '100000000000000012', 'pass', 100)").run();
        at.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'collecting', ?, ?, 1)").run(UPLOAD, UPLOAD);
      }

      routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: combinedTransport } });
      tracker.reset();
      await worker.scheduled({ scheduledTime: Date.parse(AFTER_SIX) }, env);

      const result = {
        incidentNotified: at.database.prepare("SELECT notified_at FROM qm_chain_incidents WHERE incident_key = 'inc-1'").get()?.["notified_at"] ?? null,
        noticeNotified: at.database.prepare("SELECT notified_at FROM qm_chain_member_notices WHERE notice_key = 'not-1'").get()?.["notified_at"] ?? null,
        reportMarked: at.database.prepare("SELECT unreported_at FROM qm_chain_reports WHERE raid_id = 1").get()?.["unreported_at"] ?? null,
        boardSaved: at.database.prepare("SELECT value FROM settings WHERE key = 'loot_standings_board'").get()?.["value"] ?? null,
        queuedSettlement: sent.some(item => item.id.startsWith("addon-settle:1:tick-")),
      };

      tracker.assertOpens(1);

      return result;
    } finally {
      globalThis.fetch = realFetch;
      at.close();
    }
  };

  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  await runTick(false);
  const due = await runTick(true);

  assert.equal(due.incidentNotified, AFTER_SIX);
  assert.equal(due.noticeNotified, AFTER_SIX);
  assert.equal(due.reportMarked, AFTER_SIX);
  assert.ok(due.boardSaved !== null);
  assert.equal(due.queuedSettlement, true);
});

test("loot standings board renders linked game names and distinguishes multiple unlinked members", async t => {
  const f = await openFixture();
  t.after(() => { f.database.close(); });

  f.database.prepare(`INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
    ('unlinked-a', 'Alias Alpha', 'raider', '[]', '2026-01-05T00:00:00Z'),
    ('unlinked-b', 'Alias Beta', 'raider', '[]', '2026-01-06T00:00:00Z'),
    ('archived-m', 'Alias Archived', 'raider', '[]', '2026-01-07T00:00:00Z')`).run();
  f.database.prepare(`INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES
    ('archived-m', 'Retired', 'Hero', 'WARRIOR', 'Arms', 'melee', 1, '2026-02-01T00:00:00Z')`).run();
  f.database.prepare(`INSERT INTO qm_drops (id, season_id, raid_id, boss, item_id, item_name, prized, state, opened_by, opened_at, closed_at, winner_id, result) VALUES
    (99, 1, 1, 'One', 5001, 'Test Blade', 0, 'delivered', 'officer', '2026-09-05T18:00:00Z', '2026-09-05T18:05:00Z', 'unlinked-a', NULL)`).run();

  const { transport, messages } = makeBoardTransport();
  const env = makeEnv(f.d1, [], BOARD_CHANNEL);

  await run(env.DB, runLootBoard(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  const combined = [...messages.values()].join("\n");

  assert.match(combined, /no character linked \\\(Alias Alpha\\\)/u);
  assert.match(combined, /no character linked \\\(Alias Beta\\\)/u);
  assert.match(combined, /no character linked \\\(Alias Archived\\\)/u);
  assert.doesNotMatch(combined, /\*\*Alias Alpha\*\*/u);
  assert.doesNotMatch(combined, /Retired Hero/u);
});
