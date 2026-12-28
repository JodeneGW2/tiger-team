import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { PROD_VARS } from "../prod-vars.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { run } from "./run-effect.ts";
import { startSeason } from "../src/domain/quartermaster.ts";
import { takeRaidSnapshots } from "../src/domain/raid-snapshot.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { award, given, INSTALL_ONE, NAMES, openFixture, roster, UPLOAD } from "./core/addon-fixture.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";

const APP_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const CHANNEL_ID = "300000000000000001";

const FORM_SECRET = "synthetic-batch-qs-runtime-secret-32";

const ORIGIN = "https://scheduled.test";

const ADDON_VERSION = "0.14.16";

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 } as const;

function makeEnv(base: ReturnType<typeof patchbotFixture>, sent: string[]): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...base.env,
    ...MEMBER_ROLE_SETTINGS,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    DISCORD_LOOT_STANDINGS_CHANNEL_ID: "",
    DISCORD_RANK_ROLE_IDS: PROD_VARS.DISCORD_RANK_ROLE_IDS,
    DISCORD_GM_ROLE_ID: PROD_VARS.DISCORD_GM_ROLE_ID,
    DISCORD_DUTY_ROLE_IDS: PROD_VARS.DISCORD_DUTY_ROLE_IDS,
    PUBLIC_SITE_ORIGIN: ORIGIN,
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "local-public-key",
    DISCORD_APPLICATION_ID: APP_ID,
    DISCORD_CLIENT_SECRET: "local-client-secret",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_RAID_CHANNEL_ID: "300000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    FILES: { async get() { return null; } },
    FORM_SECRET,
    AGENT_RUN_TOKEN_SECRET: FORM_SECRET,
    DISCORD_OFFICERS_CHANNEL_ID: CHANNEL_ID,
    JOBS: { async send(job) { sent.push(job.id); } },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("Runtime scope test must not call AI"); } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
  };
}

test("worker.scheduled shares one runtime for due raid snapshot with active Legendary chain and due settlement", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = realFetch;
    at.close();
  });

  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});

  const tickIso = "2026-10-03T16:40:00.000Z";
  const tickMs = Date.parse(tickIso);
  at.database.prepare(`INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at) VALUES
    ('qs-gm', 'GM', 'gm', '[]', '2026-01-01T00:00:00Z'),
    ('qs-m1', 'Alder Stone', 'raider', '[]', '2026-01-02T00:00:00Z')`).run();
  at.database.prepare(`INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
    (1, 'qs-m1', 'Alder', 'Stone', 'PRIEST', 'Holy', 'healer', 1)`).run();
  assert.equal((await run(at.env.DB, startSeason({ member_id: "qs-gm" }, { name: "QS Season", seed: "qs", now: "2026-09-01T00:00:00Z" }))).outcome, "ok");
  at.database.prepare(
    "INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at) VALUES (1, 1, 1, '[\"PRIEST\"]', '[\"healer\"]', '[]', 'qs-gm', 'Launch', '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z')",
  ).run();
  at.database.prepare(
    "INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'qs-gm', '2026-09-05T00:00:00Z', '{\"F1\":\"ok\"}')",
  ).run();
  at.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (1, '2026-10-03T16:55:00Z', '2026-10-03T18:55:00Z', 'Raid', 'Upcoming Raid', 10, 'scheduled')").run();
  at.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (2, '2026-10-03T12:00:00Z', '2026-10-03T14:00:00Z', 'Raid', 'Ended Raid', 10, 'done')").run();
  at.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (2, 'collecting', '2026-10-03T14:10:00.000Z', '2026-10-03T14:10:00.000Z', 1)").run();

  const sent: string[] = [];
  const env = makeEnv(at, sent);

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  await worker.scheduled({ scheduledTime: tickMs }, env);

  assert.equal(
    at.database.prepare("SELECT json_type(payload, '$.legendary') AS kind FROM raid_loot_snapshots WHERE raid_id = 1").get()?.["kind"],
    "object",
    "scheduled tick must freeze the due raid with its active Legendary chain",
  );
  assert.equal(sent.some(id => id.startsWith("addon-settle:2:")), true, "scheduled tick must enqueue due settlement for raid 2");
});

test("handleRequest addon state and sync and consumeJobs settlement share one runtime", async t => {
  const fixture = await openFixture();
  const base = patchbotFixture();
  const sent: string[] = [];

  t.after(() => {
    base.close();
    fixture.database.close();
  });

  fixture.database.prepare(
    "INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at) VALUES (1, 1, 1, '[\"PRIEST\"]', '[\"healer\"]', '[]', 'gm', 'Launch', '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z')",
  ).run();
  fixture.database.prepare(
    "INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', '2026-09-05T00:00:00Z', '{\"F1\":\"ok\"}')",
  ).run();
  fixture.database.prepare("UPDATE qm_chain_character_history SET at = '2026-01-01T00:00:00Z'").run();
  fixture.database.prepare("UPDATE qm_chain_member_history SET at = '2026-01-01T00:00:00Z'").run();
  await run(fixture.d1, takeRaidSnapshots("2026-09-18T16:40:00.000Z"));

  const issued = await fixture.data.issueLinkCode("officer", UPLOAD, "qs-link");

  assert.equal(issued.outcome, "ok");

  if (issued.outcome !== "ok") assert.fail("Expected link code.");
  const redeemed = await fixture.data.redeemLinkCode(issued.code, "Test PC", UPLOAD);

  assert.equal(redeemed.outcome, "ok");

  if (redeemed.outcome !== "ok") assert.fail("Expected token.");
  const token = redeemed.token;
  const auth = await fixture.data.authenticate(token);

  assert.equal(auth.outcome, "ok");

  if (auth.outcome !== "ok") assert.fail("Expected officer device.");
  const officer = auth.device;

  fixture.claim("m1", "Shield", "main");
  fixture.claim("m2", "Shield", "main");
  const night = await fixture.night(UPLOAD);
  const shield = night.decide("ordinary", "main", ["m1", "m2"]);

  await fixture.store(officer, INSTALL_ONE, [
    roster(1, 600, [NAMES.m1, NAMES.m2, NAMES.m3]),
    award(2, 2400, { ...SHIELD, order: 1, revision: fixture.revision(), ...shield.fields }),
    given(3, 2410, NAMES[shield.winner], SHIELD),
  ]);

  const env: Env = { ...makeEnv(base, sent), DB: fixture.d1 };
  const ctx = { waitUntil() {} };
  const tracker = trackAllStores(t);

  const unauthState = await handleRequest(new Request(`${ORIGIN}/api/addon/state`), env, ctx, undefined, fetch, () => new Date(UPLOAD));

  assert.equal(unauthState.status, 401);
  assert.equal(tracker.opens, 0);

  const stateResponse = await handleRequest(new Request(`${ORIGIN}/api/addon/state?install_id=${INSTALL_ONE}&addon_version=${ADDON_VERSION}`, {
    headers: { Authorization: `Bearer ${token}` },
  }), env, ctx, undefined, fetch, () => new Date(UPLOAD));

  assert.equal(stateResponse.status, 200);
  sent.length = 0;

  const syncResponse = await handleRequest(new Request(`${ORIGIN}/api/addon/sync`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      install_id: INSTALL_ONE,
      addon_version: ADDON_VERSION,
      events: [
        roster(40, 2500, [NAMES.m1, NAMES.m2, NAMES.m3]),
        roster(41, 2510, [NAMES.m1, NAMES.m2, NAMES.m3]),
      ],
    }),
  }), env, ctx, undefined, fetch, () => new Date(UPLOAD));

  assert.equal(syncResponse.status, 200);

  const jobId = sent.find(id => id.startsWith("addon-settle:1:"));

  assert.ok(jobId !== undefined, "expected settlement job id from sync");
  const job = await run(fixture.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: jobId })));

  assert.ok(job !== null);

  let acked = 0;

  await consumeJobs({
    messages: [{ body: { id: job.id }, ack() { acked += 1; }, retry() {} }],
  }, env, fetch);

  assert.equal(acked, 1);
  assert.equal(fixture.database.prepare("SELECT state FROM addon_raid_settlements WHERE raid_id = 1").get()?.["state"], "settled");
  assert.equal(fixture.count("SELECT COUNT(*) AS n FROM qm_drops"), 1, JSON.stringify(fixture.rows("SELECT slot_key, state, note FROM addon_awards")));
});
