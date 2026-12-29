import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Exit from "effect/Exit";
import { countD1, openMigratedDatabase, type D1Counts } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { applicationDigest } from "../src/application-security.ts";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import { runCommandSync } from "../src/command-sync.ts";
import { e2eRoute, type E2eStageEnv } from "../src/e2e-stage.ts";
import worker, { handleRequest, type Env } from "../src/index.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { createInteractionSigner, run } from "./run-effect.ts";
import type * as Schema from "effect/Schema";

const NOW = "2026-09-02T00:00:00.000Z";

const ORIGIN = "https://tigerteam.gg";

const STAGE_ORIGIN = "https://stage.test";

const APP_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const GM_ID = "300000000000000001";

const NEW_ID = "300000000000000002";

const RAIDER_ID = "300000000000000003";

function expectCounts(label: string, actual: D1Counts, expected: D1Counts): void {
  assert.deepEqual(actual, expected, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function makeEnv(db: Env["DB"], publicKey: string, extra: Partial<Env> = {}): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    DISCORD_LOOT_STANDINGS_CHANNEL_ID: "",
    AH_FILES: new MemoryAuctionBucket(),
    DB: db,
    DISCORD_PUBLIC_KEY: publicKey,
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_APPLICATION_ID: APP_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_RAID_CHANNEL_ID: "300000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    FORM_SECRET: "0".repeat(32),
    PUBLIC_SITE_ORIGIN: ORIGIN,
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    FILES: { get: async () => null },
    JOBS: { send: async () => undefined },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { run: async () => ({ response: "ok" }) },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
    ...extra,
  };
}

test("e2eRoute opens zero runtimes on refused/invalid requests and one runtime on /__e2e/sql", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const counted = countD1(d1);

  const prepared = new WeakMap<object, ReturnType<typeof counted.prepare>>();

  const wrap = (stmt: ReturnType<typeof counted.prepare>): ReturnType<ReturnType<E2eStageEnv["DB"]["prepare"]>["bind"]> => {
    const token = { bind: (...values: readonly (string | number | null)[]) => wrap(stmt.bind(...values)) };
    prepared.set(token, stmt);

    return token;
  };

  const stageDb: E2eStageEnv["DB"] = {
    prepare: sql => ({
      bind: (...values) => wrap(counted.prepare(sql).bind(...values)),
    }),
    batch: async statements => {
      const batch = counted.batch;
      assert.ok(batch !== undefined);

      const unwrapped = statements.map(item => {
        const stmt = prepared.get(item);
        assert.ok(stmt !== undefined);

        return stmt;
      });

      const results = await batch.call(counted, unwrapped);

      return results.map(row => row.results === undefined ? {} : { results: row.results });
    },
  };

  const env: E2eStageEnv = { PUBLIC_SITE_ORIGIN: STAGE_ORIGIN, E2E_KEY: "stage-key", DB: stageDb };
  const prodEnv: E2eStageEnv = { PUBLIC_SITE_ORIGIN: ORIGIN, E2E_KEY: "stage-key", DB: stageDb };
  const noKeyEnv: E2eStageEnv = { PUBLIC_SITE_ORIGIN: STAGE_ORIGIN, DB: stageDb };
  const sched = { async scheduled() {} };

  const postSql = (origin: string, body: { readonly statements: readonly { readonly sql: string; readonly params?: readonly (string | number | null)[] }[] | string }, auth?: string) => new Request(`${origin}/__e2e/sql`, {
    method: "POST",
    headers: auth === undefined ? {} : { Authorization: auth },
    body: JSON.stringify(body),
  });

  const prod = await counted.measure(() => e2eRoute(postSql(ORIGIN, { statements: [{ sql: "SELECT 1" }] }, "Bearer stage-key"), prodEnv, sched));
  assert.equal(prod.value, null);
  expectCounts("e2e:prod", prod.counts, { statements: 0, batches: 0 });

  const noKey = await counted.measure(() => e2eRoute(postSql(STAGE_ORIGIN, { statements: [{ sql: "SELECT 1" }] }, "Bearer stage-key"), noKeyEnv, sched));
  assert.equal(noKey.value, null);
  expectCounts("e2e:noKey", noKey.counts, { statements: 0, batches: 0 });

  const wrongMethod = await counted.measure(() => e2eRoute(new Request(`${STAGE_ORIGIN}/__e2e/sql`, { method: "GET", headers: { Authorization: "Bearer stage-key" } }), env, sched));
  assert.equal(wrongMethod.value?.status, 404);
  expectCounts("e2e:get", wrongMethod.counts, { statements: 0, batches: 0 });

  const unauth = await counted.measure(() => e2eRoute(postSql(STAGE_ORIGIN, { statements: [{ sql: "SELECT 1" }] }), env, sched));
  assert.equal(unauth.value?.status, 404);
  expectCounts("e2e:unauth", unauth.counts, { statements: 0, batches: 0 });

  await assert.rejects(() => e2eRoute(postSql(STAGE_ORIGIN, { statements: "bad" }, "Bearer stage-key"), env, sched));

  const one = await counted.measure(() => e2eRoute(postSql(STAGE_ORIGIN, { statements: [{ sql: "SELECT 1 AS n" }] }, "Bearer stage-key"), env, sched));
  assert.equal(one.value?.status, 200);
  assert.deepEqual(await one.value?.json(), [[{ n: 1 }]]);

  const two = await counted.measure(() => e2eRoute(postSql(STAGE_ORIGIN, {
    statements: [
      { sql: "INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)", params: ["k1", "v1", "2026-01-01T00:00:00Z", "t"] },
      { sql: "SELECT value FROM settings WHERE key = ?", params: ["k1"] },
    ],
  }, "Bearer stage-key"), env, sched));

  assert.equal(two.value?.status, 200);

  const empty = await counted.measure(() => e2eRoute(postSql(STAGE_ORIGIN, { statements: [] }, "Bearer stage-key"), env, sched));
  assert.equal(empty.value?.status, 200);
  assert.deepEqual(await empty.value?.json(), []);
});

test("handleRequest shares one index runtime across rank, routed commands, addon/prized web routes, and preserves zero opens on rejection", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const counted = countD1(d1);
  const tracker = trackAllStores(t);
  const { publicKey, sign } = await createInteractionSigner(ORIGIN);

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding) VALUES (?, 'GM', 'gm', '[]', '2026-09-01T00:00:00.000Z', 0)").run(GM_ID);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding) VALUES (?, 'Existing', 'raider', '[]', '2026-09-01T00:00:00.000Z', 1)").run(RAIDER_ID);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (1, '2026-09-01T17:00:00.000Z', '2026-09-01T20:00:00.000Z', 'Vault', 'Vault', 20, 0, 'done')").run();
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (2, '2026-09-03T17:00:00.000Z', '2026-09-03T20:00:00.000Z', 'Vault', 'Vault Next', 20, 0, 'planned')").run();

  const sessionToken = "a".repeat(32);
  database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, '2026-09-10T00:00:00.000Z')").run(await applicationDigest(sessionToken), GM_ID);

  const env = makeEnv(counted, publicKey);
  const clock = () => new Date(NOW);
  const replies: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.includes("/webhooks/") && init?.body !== undefined) replies.push(String(init.body));

    if (url.includes("/members/")) return Response.json({ user: { id: GM_ID }, roles: [] });

    if (url.endsWith(`/guilds/${GUILD_ID}`)) return Response.json({ owner_id: GM_ID });

    return Response.json({ id: "600000000000000001" });
  };

  const runInteraction = async (body: Schema.Json) => {
    const tasks: Promise<void>[] = [];

    const measured = await counted.measure(async () => {
      const request = await sign(body);
      request.headers.set("Content-Type", "text/plain;charset=UTF-8");
      const response = await handleRequest(request, env, { waitUntil: task => { tasks.push(task); } }, undefined, transport, clock);

      while (tasks.length > 0) await tasks.shift();

      return response.status;
    });

    tracker.assertAllReleased();

    return measured;
  };

  const interaction = (id: string, actor: string, data: Schema.Json) => ({
    id,
    type: 2,
    application_id: APP_ID,
    guild_id: GUILD_ID,
    channel_id: "400000000000000001",
    token: "tok",
    member: { user: { id: actor } },
    data,
  });

  const rankBody = (id: string, actor: string, target: string, rank: string, duties: string, extra: readonly Schema.Json[] = []) => interaction(id, actor, {
    name: "officer",
    options: [{
      type: 2,
      name: "members",
      options: [{
        type: 1,
        name: "rank",
        options: [
          { type: 6, name: "member", value: target },
          { type: 3, name: "rank", value: rank },
          { type: 3, name: "duties", value: duties },
          ...extra,
        ],
      }],
    }],
    resolved: { users: { [target]: { id: target, username: "Target" } } },
  });

  const invalidRank = await runInteraction(rankBody("500000000000000004", GM_ID, NEW_ID, "king", ""));
  assert.equal(invalidRank.value, 200);
  expectCounts("rank:invalid", invalidRank.counts, { statements: 0, batches: 0 });

  const notGm = await runInteraction(rankBody("500000000000000003", RAIDER_ID, NEW_ID, "raider", ""));
  assert.equal(notGm.value, 200);

  const promoted = await runInteraction(rankBody("500000000000000001", GM_ID, NEW_ID, "officer", "recruitment", [
    { type: 3, name: "name", value: "Rec Main" },
    { type: 3, name: "class", value: "priest" },
    { type: 3, name: "role", value: "healer" },
  ]));

  assert.equal(promoted.value, 200);

  const existing = await runInteraction(rankBody("500000000000000002", GM_ID, RAIDER_ID, "raider", "loot", [
    { type: 3, name: "name", value: "Ex Main" },
    { type: 3, name: "class", value: "mage" },
    { type: 3, name: "role", value: "ranged" },
  ]));

  assert.equal(existing.value, 200);

  const changeId = "500000000000000099";
  await runInteraction(rankBody(changeId, NEW_ID, RAIDER_ID, "reserve", ""));
  assert.match(replies.at(-1) ?? "", /Existing is now Reserve with Loot & Gear Officer/u);
  const log = database.prepare("SELECT line FROM bot_log_events WHERE key = ?").get(`rank:${changeId}`);
  const dm = database.prepare("SELECT payload FROM jobs WHERE id = ?").get(`raid-command:rank:${RAIDER_ID}:${changeId}`);
  assert.match(String(log?.["line"]), /Reserve \(Loot & Gear Officer\)/u);
  assert.match(String(dm?.["payload"]), /Your duties: Loot & Gear Officer/u);

  const benchBody = interaction("500000000000000005", GM_ID, {
    name: "officer",
    options: [{
      type: 2,
      name: "raid",
      options: [{
        type: 1,
        name: "bench",
        options: [
          { type: 6, name: "member", value: RAIDER_ID },
          { type: 4, name: "from", value: 0 },
          { type: 4, name: "to", value: 30 },
        ],
      }],
    }],
  });

  const bench = await runInteraction(benchBody);
  assert.equal(bench.value, 200);

  const addonBody = interaction("500000000000000006", GM_ID, {
    name: "officer",
    options: [{ type: 2, name: "addon", options: [{ type: 1, name: "link", options: [] }] }],
  });

  const addonLink = await runInteraction(addonBody);
  assert.equal(addonLink.value, 200);

  const raidCheckBody = interaction("500000000000000007", GM_ID, {
    name: "officer",
    options: [{ type: 2, name: "raid", options: [{ type: 1, name: "check", options: [] }] }],
  });

  const raidCheck = await runInteraction(raidCheckBody);
  assert.equal(raidCheck.value, 200);

  const wclShowBody = interaction("500000000000000008", GM_ID, {
    name: "raid",
    options: [{ type: 1, name: "log", options: [] }],
  });

  const wclShow = await runInteraction(wclShowBody);
  assert.equal(wclShow.value, 200);

  const webCtx = { waitUntil() {} };

  assert.equal((await handleRequest(new Request(`${ORIGIN}/addon`), env, webCtx, undefined, transport, clock)).status, 200);
  assert.equal((await handleRequest(new Request(`${ORIGIN}/addon`, { headers: { Cookie: `tt_event_session=${sessionToken}` } }), env, webCtx, undefined, transport, clock)).status, 200);

  assert.equal((await handleRequest(new Request(`${ORIGIN}/officers/prized`), env, webCtx, undefined, transport, clock)).status, 302);
  assert.equal((await handleRequest(new Request(`${ORIGIN}/officers/prized`, { headers: { Cookie: `tt_event_session=${sessionToken}` } }), env, webCtx, undefined, transport, clock)).status, 200);
  tracker.assertAllReleased();
});

test("runCommandSync and production-origin worker.scheduled open zero when skipped and one runtime when active", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const counted = countD1(d1);
  t.mock.method(console, "info", () => {});

  const syncTransport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";

    if (url.pathname.endsWith("/commands")) {
      if (method === "GET") return Response.json(url.pathname.includes("/guilds/") ? [] : structuredClone(COMMAND_DEFINITIONS));

      return Response.json(JSON.parse(String(init?.body)));
    }

    return Response.json({});
  };

  const stageSyncProgram = runCommandSync({ DISCORD_BOT_TOKEN: "tok", DISCORD_APPLICATION_ID: APP_ID, DISCORD_GUILD_ID: GUILD_ID, PUBLIC_SITE_ORIGIN: STAGE_ORIGIN }, NOW, withDiscordGlobalLimit(syncTransport, createDiscordGlobalLimit()));
  assert.ok(Exit.isExit(stageSyncProgram));
  const stageResult = await counted.measure(() => run(counted, stageSyncProgram));
  assert.equal(stageResult.value, false);
  expectCounts("commandSync:stage", stageResult.counts, { statements: 0, batches: 0 });

  const prodResult = await counted.measure(() => run(counted, runCommandSync({ DISCORD_BOT_TOKEN: "tok", DISCORD_APPLICATION_ID: APP_ID, DISCORD_GUILD_ID: GUILD_ID, PUBLIC_SITE_ORIGIN: ORIGIN }, NOW, withDiscordGlobalLimit(syncTransport, createDiscordGlobalLimit()))));
  assert.equal(prodResult.value, true);

  const at = patchbotFixture();
  const realFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = realFetch;
    at.close();
  });

  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});

  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname.endsWith("/commands")) return syncTransport(input, init);

    return at.transport(input, init);
  };

  const schedEnv = makeEnv(at.env.DB, "00".repeat(32), {
    ...at.env,
    PUBLIC_SITE_ORIGIN: ORIGIN,
    DISCORD_APPLICATION_ID: APP_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_CHANGELOG_CHANNEL_ID: "",
  });

  await worker.scheduled({ scheduledTime: Date.parse("2026-12-13T15:30:00.000Z") }, schedEnv);
  assert.notEqual(at.database.prepare("SELECT value FROM settings WHERE key = 'command_sync'").get(), undefined);
});
