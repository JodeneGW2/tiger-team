import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import type { D1Database } from "@tiger/core/d1-types";
import { countD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { processAddonSettlementJob, runAddonSettlementMaintenance } from "../src/addon-api.ts";
import { dueRaids, settle } from "../src/domain/addon-settlement.ts";
import { OpeningOrderMismatchError } from "../src/domain/legendary-positions.ts";
import { closedSeasonPrecursors, replayLegendaryRaid } from "../src/domain/legendary-reconciliation.ts";
import { readMemberStanding, startSeason } from "../src/domain/quartermaster.ts";
import { raidCrewOf, raidSnapshot } from "../src/domain/raid-snapshot.ts";
import { consumeJobs, type Env } from "../src/index.ts";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import {
  award,
  claims,
  given,
  INSTALL_ONE,
  lootSeen,
  NAMES,
  OFFICERS,
  interceptDatabase,
  openFixture,
  RAID_CHANNEL,
  RAID_END,
  RAID_START,
  roster,
  SETTLE,
  UPLOAD,
} from "./core/addon-fixture.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { run } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";

const MINUTE = 60;

const DAY = 86_400;

const iso = (seconds: number) => new Date(seconds * 1_000).toISOString();

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const CHANNELS = { officers: OFFICERS, raid: RAID_CHANNEL } as const;

const ORIGIN = "https://scheduled.test";

const FORM_SECRET = "synthetic-measure-secret-32-chars";

function makeEnv(base: ReturnType<typeof patchbotFixture>, db: D1Database, sent: string[]): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...base.env,
    ...MEMBER_ROLE_SETTINGS,
    DB: db,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    DISCORD_LOOT_STANDINGS_CHANNEL_ID: "",
    DISCORD_RANK_ROLE_IDS: PROD_VARS.DISCORD_RANK_ROLE_IDS,
    DISCORD_GM_ROLE_ID: PROD_VARS.DISCORD_GM_ROLE_ID,
    DISCORD_DUTY_ROLE_IDS: PROD_VARS.DISCORD_DUTY_ROLE_IDS,
    PUBLIC_SITE_ORIGIN: ORIGIN,
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "local-public-key",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_CLIENT_SECRET: "local-client-secret",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL,
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    FILES: { async get() { return null; } },
    FORM_SECRET,
    AGENT_RUN_TOKEN_SECRET: FORM_SECRET,
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS,
    JOBS: { async send(job) { sent.push(job.id); } },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("Parity test must not call AI"); } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
  };
}

function insertRaid(
  f: Awaited<ReturnType<typeof openFixture>>,
  input: {
    readonly id: number;
    readonly start: number;
    readonly end: number;
    readonly seasonId?: number | null;
    readonly optional?: boolean;
    readonly state?: "collecting" | "settled";
    readonly lastUpload: number;
    readonly uploadGeneration?: number;
    readonly lateReadGeneration?: number;
  },
) {
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, season_id) VALUES (?, ?, ?, 'Synthetic test', 10, ?, 'done', ?)")
    .run(input.id, iso(input.start), iso(input.end), input.optional ? 1 : 0, input.seasonId === undefined ? 1 : input.seasonId);
  f.database.prepare(`INSERT INTO addon_raid_settlements
    (raid_id, state, last_upload_at, lease_token, lease_until, settled_at, updated_at, upload_generation, late_read_generation)
    VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?)`)
    .run(
      input.id,
      input.state ?? "collecting",
      iso(input.lastUpload),
      input.state === "settled" ? iso(input.end + 10 * MINUTE) : null,
      iso(input.lastUpload),
      input.uploadGeneration ?? 1,
      input.lateReadGeneration ?? 0,
    );
}

test("settlement backlog release path settles the whole backlog", async t => {
  const f = await openFixture();
  const base = patchbotFixture();
  const sent: string[] = [];

  t.after(base.close);
  t.after(() => f.database.close());

  const started = await run(f.d1, startSeason({ member_id: "officer" }, { name: "Season 2", seed: "unused", now: "2026-09-12T00:00:00.000Z" }));

  assert.equal(started.outcome, "ok");
  const officer = await f.device("officer");
  const ring = { slot: "C-1:1", item: "Unmapped Ring", itemId: 7901 };
  const decided = (await f.night()).decide("ordinary", "main", ["m1", "m2"], { deliver: false });

  await f.store(officer, INSTALL_ONE, [
    roster(1, 600, EVERYONE),
    lootSeen(2, 2300, "One", [ring]),
    claims(3, 2390, { ...ring, entries: [{ name: NAMES.m1, claim: "main" }, { name: NAMES.m2, claim: "main" }] }),
    award(4, 2400, { ...ring, order: 1, revision: f.revision(), season: 2, ...decided.fields }),
    given(5, 2410, NAMES[decided.winner], ring),
  ], iso(RAID_END + MINUTE));

  for (let id = 2; id <= 20; id += 1) {
    insertRaid(f, { id, start: RAID_START + (id - 1) * DAY, end: RAID_END + (id - 1) * DAY, seasonId: 2, lastUpload: RAID_END + (id - 1) * DAY + MINUTE });
  }

  insertRaid(f, { id: 21, start: RAID_START + 20 * DAY, end: RAID_END + 20 * DAY, seasonId: 2, optional: true, lastUpload: RAID_END + 20 * DAY + MINUTE });
  insertRaid(f, { id: 22, start: RAID_START + 21 * DAY, end: RAID_END + 21 * DAY, seasonId: 2, optional: false, lastUpload: RAID_END + 21 * DAY + MINUTE });

  for (let id = 23; id <= 47; id += 1) {
    insertRaid(f, { id, start: RAID_START + (id - 1) * DAY, end: RAID_END + (id - 1) * DAY, state: "settled", lastUpload: RAID_END + MINUTE, uploadGeneration: 2, lateReadGeneration: 1 });
  }

  const now = iso(RAID_END + 22 * DAY);
  const due = await run(f.d1, dueRaids(now));

  assert.equal(due.length, 22);
  const env = makeEnv(base, f.d1, sent);

  await run(env, runAddonSettlementMaintenance(env, now));
  assert.equal(sent.length, 22);

  const job1Id = sent.find(id => id.startsWith("addon-settle:1:"));
  const job21Id = sent.find(id => id.startsWith("addon-settle:21:"));

  assert.ok(job1Id !== undefined && job21Id !== undefined);
  await consumeJobs({ messages: [{ body: { id: job1Id }, ack() {}, retry() {} }] }, env, fetch);
  assert.equal(f.database.prepare("SELECT state FROM addon_raid_settlements WHERE raid_id = 1").get()?.["state"], "collecting");
  assert.equal(f.database.prepare("SELECT state FROM jobs WHERE id = ?").get(job1Id)?.["state"], "done");
  await consumeJobs({ messages: [{ body: { id: job21Id }, ack() {}, retry() {} }] }, env, fetch);
  assert.equal(f.database.prepare("SELECT state FROM addon_raid_settlements WHERE raid_id = 21").get()?.["state"], "settled");
  assert.equal(f.database.prepare("SELECT state FROM jobs WHERE id = ?").get(job21Id)?.["state"], "done");
});

test("settlement delivery records the Shield award and completes the job", async t => {
  const f = await openFixture();
  const base = patchbotFixture();

  t.after(base.close);
  t.after(() => f.database.close());

  f.database.exec(`UPDATE qm_chain_member_history SET at = '2026-09-01T00:00:00.000Z';
    UPDATE qm_chain_character_history SET at = '2026-09-01T00:00:00.000Z';`);
  f.database.prepare("INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at) VALUES (1, 1, 1, '[\"PRIEST\"]', '[\"healer\"]', '[]', 'gm', 'Launch', '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z')").run();
  f.database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', '2026-09-05T00:00:00Z', '{\"F1\":\"ok\"}')").run();
  const env = makeEnv(base, f.d1, []);

  await run(env, runAddonSettlementMaintenance(env, "2026-09-18T16:40:00.000Z"));

  const officer = await f.device("officer");
  const shield = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 };
  const decided = (await f.night(UPLOAD)).decide("ordinary", "main", ["m1", "m2"]);

  await f.store(officer, INSTALL_ONE, [
    roster(1, 600, [NAMES.m1, NAMES.m2, NAMES.m3]),
    lootSeen(2, 2300, "One", [shield]),
    claims(3, 2390, { ...shield, entries: [{ name: NAMES.m1, claim: "main" }, { name: NAMES.m2, claim: "main" }] }),
    award(4, 2400, { ...shield, order: 1, revision: f.revision(), ...decided.fields }),
    given(5, 2410, NAMES[decided.winner], shield),
  ], UPLOAD);

  const created = await run(f.d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "test" }, {
    id: "addon-settle:1:m1",
    job_key: "addon-settle:1:m1",
    kind: "addon_settlement",
    payload: JSON.stringify({ raid_id: 1 }),
    now: SETTLE,
  })));

  assert.ok(created.job !== undefined);
  assert.equal(await run(env, processAddonSettlementJob(created.job, env, () => new Date(SETTLE))), true);
  assert.equal(f.database.prepare("SELECT state FROM jobs WHERE id = ?").get(created.job.id)?.["state"], "done");
  assert.equal(f.database.prepare("SELECT state FROM addon_raid_settlements WHERE raid_id = 1").get()?.["state"], "settled");
  assert.equal(f.count("SELECT json_array_length(payload, '$.characters') AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 8);
  assert.deepEqual(f.rows("SELECT slot_key, state, winner_member_id FROM addon_awards WHERE raid_id = 1"), [{ slot_key: shield.slot, state: "delivered", winner_member_id: "m1" }]);
});

test("domain guards return settled Exit values with zero D1 work and preserve failure semantics", async t => {
  const f = await openFixture();

  t.after(() => {
    f.database.close();
  });

  const tracker = trackAllStores(t);
  const counted = countD1(f.d1);

  const crewProgram = raidCrewOf(1, "Onyx MC");
  const earlyProgram = raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T15:00:00Z");
  const emptyChainsProgram = closedSeasonPrecursors(1, { snapshot: { id: "s", version: 3 }, min_writer_version: "0.14.16", chains: [], unreported_raids: [] });
  const badActorProgram = readMemberStanding({ member_id: "  " }, SETTLE);
  const badNowProgram = readMemberStanding({ member_id: "m1" }, "not-a-date");

  assert.equal(tracker.opens, 0);

  assert.equal(await run(counted, crewProgram), "onyx");
  assert.equal(await run(counted, earlyProgram), null);
  assert.equal((await run(counted, emptyChainsProgram)).size, 0);
  await assert.rejects(() => run(counted, badActorProgram), error =>
    error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === "actor must be identified");
  await assert.rejects(() => run(counted, badNowProgram), error =>
    error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === "now must be an ISO timestamp");
  assert.deepEqual(counted.counts(), { statements: 0, batches: 0 });
  tracker.assertAllReleased();

  const noBatch: D1Database = { prepare: sql => f.d1.prepare(sql) };
  const originalOpening = String(f.database.prepare("SELECT opening_order FROM qm_seasons WHERE id = 1").get()?.["opening_order"] ?? "");
  const originalEnd = String(f.database.prepare("SELECT ends_at FROM raids WHERE id = 1").get()?.["ends_at"] ?? "");

  f.database.prepare("UPDATE raids SET ends_at = '2026-09-01T00:00:00Z' WHERE id = 1").run();
  await assert.rejects(
    () => run(noBatch, startSeason({ member_id: "gm" }, { name: "S2", seed: "seed", now: SETTLE })),
    error => error instanceof Error && Object.getPrototypeOf(error) === Error.prototype,
  );
  f.database.prepare("UPDATE raids SET ends_at = ? WHERE id = 1").run(originalEnd);

  f.database.prepare("INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at) VALUES (1, 1, 1, '[\"PRIEST\"]', '[\"healer\"]', '[]', 'gm', 'Launch', '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z')").run();
  f.database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', '2026-09-05T00:00:00Z', '{\"F1\":\"ok\"}')").run();
  f.database.prepare("UPDATE qm_seasons SET opening_order = '{\"ordinary\":[\"gm\"],\"prized\":[\"gm\"],\"offspec\":[\"gm\"]}' WHERE id = 1").run();

  await assert.rejects(
    () => run(f.d1, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:45:00.000Z")),
    OpeningOrderMismatchError,
  );

  f.database.prepare("INSERT OR REPLACE INTO raid_loot_snapshots (raid_id, taken_at, payload) VALUES (1, ?, ?)").run(iso(RAID_START), "{bad");
  f.database.prepare("INSERT OR REPLACE INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'collecting', ?, ?, 1)").run(UPLOAD, UPLOAD);
  await assert.rejects(() => run(f.d1, settle(1, SETTLE, CHANNELS)), SyntaxError);
  assert.equal(f.database.prepare("SELECT lease_token FROM addon_raid_settlements WHERE raid_id = 1").get()?.["lease_token"], null);

  f.database.prepare("UPDATE qm_seasons SET opening_order = ? WHERE id = 1").run(originalOpening);
  f.database.prepare("DELETE FROM raid_loot_snapshots WHERE raid_id = 1").run();
  const frozen = await run(f.d1, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:45:00.000Z"));

  assert.ok(frozen !== null && frozen.legendary !== undefined);

  f.database.exec("CREATE TRIGGER fail_chain_raid_always BEFORE INSERT ON qm_chain_reports BEGIN SELECT RAISE(ABORT, 'chain_raid_changed'); END");
  const exhaustDb = countD1(f.d1);

  await assert.rejects(() => run(exhaustDb, replayLegendaryRaid(1, UPLOAD)), /chain_raid_changed/u);
  assert.equal(exhaustDb.counts().batches, 3);
  f.database.exec("DROP TRIGGER fail_chain_raid_always");

  f.database.exec("CREATE TRIGGER fail_chain_raid_other BEFORE INSERT ON qm_chain_reports BEGIN SELECT RAISE(ABORT, 'unexpected_boom'); END");
  const otherDb = countD1(f.d1);

  await assert.rejects(() => run(otherDb, replayLegendaryRaid(1, UPLOAD)), /unexpected_boom/u);
  assert.equal(otherDb.counts().batches, 1);
  f.database.exec("DROP TRIGGER fail_chain_raid_other");

  let attempts = 0;

  f.database.exec("CREATE TRIGGER fail_chain_raid_changed BEFORE INSERT ON qm_chain_reports BEGIN SELECT RAISE(ABORT, 'chain_raid_changed'); END");

  const retryDb = interceptDatabase(f.d1, {
    beforeBatch() {
      attempts += 1;

      if (attempts === 2) f.database.exec("DROP TRIGGER fail_chain_raid_changed");
    },
  });

  await run(retryDb, replayLegendaryRaid(1, UPLOAD));
  assert.equal(attempts, 2);
});
