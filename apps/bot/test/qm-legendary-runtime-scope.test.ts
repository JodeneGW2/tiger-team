import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { trackAllStores } from "./store-runtime-tracker.ts";
import * as Schema from "effect/Schema";
import { looseObject, looseStruct } from "@tiger/core/schema";
import { runAddonSettlementMaintenance } from "../src/addon-api.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { buildLootBoard, runLootBoard } from "../src/loot-board.ts";
import { assignLegendaryPositions, InvalidLegendaryOrderError, OpeningOrderMismatchError, readLegendaryPositions, resolveLegendarySeasonId } from "../src/domain/legendary-positions.ts";
import { lootItems, mapItemSeason, reviewLootItems } from "../src/domain/quartermaster.ts";
import { readLegendaryState, runLegendaryMemberAction, runLegendaryOfficerAction } from "../src/domain/legendary-actions.ts";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { duplicateHolderStatements } from "../src/stores/legendary-holders.ts";
import { QmItemsStore } from "../src/stores/qm-items-store.ts";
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
import { scheduledEnv } from "./scheduled-env.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, withTestStores, runWithStores } from "./run-effect.ts";

const NOW = "2026-09-10T12:00:00.000Z";

const CUTOFF = "2026-09-18T16:30:00.000Z";

const AT = Date.parse("2026-09-18T17:30:00Z") / 1000;

test("standalone qm-items and legendary-positions calls each open and dispose one runtime", async t => {
  const fixture = await openFixture();
  const tracker = trackAllStores(t);

  t.after(() => { fixture.database.close(); });

  const checks: ReadonlyArray<readonly [string, () => Promise<void>]> = [
    ["prizedList", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.prizedList())); }],
    ["prizedRevision", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.prizedRevision())); }],
    ["prizedListAsOf(latest)", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.prizedListAsOf(NOW))); }],
    ["recordSeenItems", async () => {
      await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [
        { itemId: 7001, itemName: "Crown", quality: 4, boss: "One", at: AT },
        { itemId: 5001, itemName: "Shield", quality: 4, boss: "One", at: AT },
      ], NOW)));
    }],
    ["prizedListAsOf(historical)", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.prizedListAsOf("2026-09-09T00:00:00.000Z"))); }],
    ["listItems", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.listItems("all"))); }],
    ["itemSeasonEntries", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.itemSeasonEntries())); }],
    ["reviewItems", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.reviewItems([{ ref: { itemId: 5001 }, status: "ordinary" }], "officer", NOW))); }],
    ["reviewItemsOnce(first)", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.reviewItemsOnce([{ ref: { itemId: 5001 }, status: "prized" }], "officer", NOW, "rt-1"))); }],
    ["reviewItemsOnce(replay)", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.reviewItemsOnce([{ ref: { itemId: 5001 }, status: "prized" }], "officer", NOW, "rt-1"))); }],
    ["readReviewReceipt", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.readReviewReceipt("officer", "rt-1"))); }],
    ["mapItemSeasons", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.mapItemSeasons([{ ref: { itemId: 5001 }, seasonId: 1 }]))); }],
    ["mapItemSeasonsOnce", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.mapItemSeasonsOnce([{ ref: { itemId: 5001 }, seasonId: 1 }], { memberId: "officer", callKey: "rts-1", now: NOW, closed: false }))); }],
    ["readSeasonReceipt", async () => { await runEffect(fixture.d1, Effect.flatMap(QmItemsStore, store => store.readSeasonReceipt("officer", "rts-1"))); }],
    ["resolveLegendarySeasonId", async () => { await runEffect(fixture.d1, resolveLegendarySeasonId(1)); }],
    ["readLegendaryPositions", async () => { await runEffect(fixture.d1, readLegendaryPositions(1)); }],
    ["assignLegendaryPositions", async () => { await runEffect(fixture.d1, assignLegendaryPositions(CUTOFF, NOW, 1)); }],
  ];

  for (const [label, run] of checks) {
    tracker.reset();
    await run();
    tracker.assertOpens(1, label);
  }

  tracker.reset();
  const statements = duplicateHolderStatements(fixture.d1, NOW);

  assert.equal(statements.length, 2);
  assert.equal(tracker.runtimes.size, 0);
});

test("passing a shared StoreRuntime across qm-items, legendary-positions, and buildLootBoard reuses one runtime", async t => {
  const fixture = await openFixture();
  const tracker = trackAllStores(t);

  t.after(() => { fixture.database.close(); });

  fixture.database.prepare("UPDATE qm_seasons SET status = 'closed' WHERE id = 1").run();
  fixture.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (2, 'Bad', 'closed', 's2', 'gm', '2026-10-01T00:00:00Z', '{')").run();
  fixture.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (3, 'Mismatch', 'open', 's3', 'gm', '2026-11-01T00:00:00Z', '{\"ordinary\":[\"gm\"],\"prized\":[\"gm\"],\"offspec\":[\"gm\"]}')").run();

  await withTestStores(fixture.d1, async stores => {
    await runWithStores(stores, Effect.flatMap(QmItemsStore, store => store.prizedList()));
    await runWithStores(stores, Effect.flatMap(QmItemsStore, store => store.prizedRevision()));
    await runWithStores(stores, Effect.flatMap(QmItemsStore, store => store.prizedListAsOf(NOW)));
    await runWithStores(stores, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [{ itemId: 5001, itemName: "Shield", quality: 4, boss: "One", at: AT }], NOW)));
    await runWithStores(stores, Effect.flatMap(QmItemsStore, store => store.listItems("all", undefined)));
    await runWithStores(stores, Effect.flatMap(QmItemsStore, store => store.itemSeasonEntries()));
    await runWithStores(stores, Effect.flatMap(QmItemsStore, store => store.reviewItemsOnce([{ ref: { itemId: 5001 }, status: "prized" }], "officer", NOW, "shared-1")));
    await runWithStores(stores, Effect.flatMap(QmItemsStore, store => store.readReviewReceipt("officer", "shared-1")));
    await runWithStores(stores, Effect.flatMap(QmItemsStore, store => store.mapItemSeasonsOnce([{ ref: { itemId: 5001 }, seasonId: 1 }], { memberId: "officer", callKey: "shared-s1", now: NOW, closed: true })));
    await runWithStores(stores, Effect.flatMap(QmItemsStore, store => store.readSeasonReceipt("officer", "shared-s1")));
    await runWithStores(stores, resolveLegendarySeasonId(1));
    await runWithStores(stores, readLegendaryPositions(1));
    await runWithStores(stores, assignLegendaryPositions(CUTOFF, NOW, 1));
    await runWithStores(stores, buildLootBoard(NOW));
    await assert.rejects(() => runWithStores(stores, readLegendaryPositions(2)), InvalidLegendaryOrderError);
    await assert.rejects(() => runWithStores(stores, readLegendaryPositions(3)), OpeningOrderMismatchError);

  });

  tracker.assertOpens(1, "shared StoreRuntime sequence");
});

test("Worker scheduled entry point freezes a due raid and Legendary positions in one runtime", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;

  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});

  const tickIso = "2026-10-03T16:40:00.000Z";
  const tickMs = Date.parse(tickIso);
  const opening = JSON.stringify({ ordinary: ["gm", "m1"], prized: ["gm", "m1"], offspec: ["gm", "m1"] });

  at.database.prepare("INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at) VALUES ('gm', 'gm', 'gm', '[]', '2026-01-01T00:00:00Z'), ('m1', 'm1', 'raider', '[]', '2026-01-01T00:00:00Z'), ('late1', 'late1', 'raider', '[]', '2026-10-02T00:00:00Z')").run();
  at.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (1, 'Season 1', 'open', 'seed-1', 'gm', '2026-09-01T00:00:00Z', ?)").run(opening);
  at.database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn) VALUES (1, 'prized', 'gm', '0', '1', 1), (1, 'prized', 'm1', '0', '1', 2), (1, 'prized', 'late1', '0', '1', 3)").run();
  at.database.prepare("INSERT INTO qm_items (name, status, first_seen_at, reviewed_by, reviewed_at) VALUES ('Crown', 'prized', '2026-09-01T00:00:00Z', 'gm', '2026-09-01T00:00:00Z')").run();
  at.database.prepare("INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at) VALUES (1, 1, 1, '[\"PRIEST\"]', '[\"healer\"]', '[]', 'gm', 'Launch', '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z')").run();
  at.database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', '2026-09-05T00:00:00Z', '{\"F1\":\"ok\"}')").run();
  at.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, season_id) VALUES (1, '2026-10-03T17:00:00Z', '2026-10-03T19:00:00Z', 'Synthetic', 10, 0, 'planned', 1)").run();

  const sent: string[] = [];
  const env = scheduledEnv(at, sent);
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  const tracker = trackAllStores(t);

  await worker.scheduled({ scheduledTime: tickMs }, env);

  const snapshotRow = at.database.prepare("SELECT payload FROM raid_loot_snapshots WHERE raid_id = 1").get();

  assert.ok(snapshotRow !== undefined, "due raid snapshot must be saved during scheduled tick");
  const snapshot = Schema.decodeUnknownSync(looseStruct({ legendary: looseObject }))(JSON.parse(String(snapshotRow["payload"])));

  assert.ok(snapshot.legendary !== undefined);
  assert.equal(at.database.prepare("SELECT COUNT(*) AS n FROM qm_legendary_positions WHERE season_id = 1 AND member_id = 'late1'").get()?.["n"], 1);
  tracker.assertAllReleased();

  tracker.reset();
  at.database.prepare("DELETE FROM raid_loot_snapshots WHERE raid_id = 1").run();

  await withTestStores(env, async stores => {
    await runWithStores(stores, runAddonSettlementMaintenance(env, tickIso));
    await runWithStores(stores, runLootBoard(env, tickIso, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()), "cron"));
  });

  tracker.assertOpens(1, "runAddonSettlementMaintenance + runLootBoard");
});

test("addon sync, addon state, settlement job, quartermaster, and legendary data each open one runtime", async t => {
  const fixture = await openFixture();
  const base = patchbotFixture();
  const queued: string[] = [];

  t.after(() => { base.close(); fixture.database.close(); });

  const env: Env = {
    ...scheduledEnv(base, queued),
    DB: fixture.d1,
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS,
    DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL,
  };

  const ctx = { waitUntil() {} };
  const uploadClock = () => new Date(UPLOAD);

  fixture.database.prepare("INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at) VALUES (1, 1, 1, '[\"PRIEST\"]', '[\"healer\"]', '[]', 'gm', 'Launch', '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z')").run();
  fixture.database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', '2026-09-05T00:00:00Z', '{\"F1\":\"ok\"}')").run();

  const issued = await fixture.data.issueLinkCode("officer", UPLOAD);

  assert.equal(issued.outcome, "ok");

  const linked = await handleRequest(new Request("https://tigerteam.gg/api/addon/link", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7" },
    body: JSON.stringify({ code: issued.code, install_name: "Test PC" }),
  }), env, ctx, undefined, fetch, uploadClock);

  const token = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }))(await linked.json()).token;
  const tracker = trackAllStores(t);

  const stateRes = await handleRequest(new Request(`https://tigerteam.gg/api/addon/state?install_id=${INSTALL_ONE}&addon_version=0.14.16`, {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
  }), env, ctx, undefined, fetch, uploadClock);

  assert.equal(stateRes.status, 200);
  tracker.assertOpens(1, "GET /api/addon/state");

  tracker.reset();

  const syncRes = await handleRequest(new Request("https://tigerteam.gg/api/addon/sync", {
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
  }), env, ctx, undefined, fetch, uploadClock);

  assert.equal(syncRes.status, 200);
  tracker.assertOpens(1, "POST /api/addon/sync");

  const settleJobId = queued.find(id => id.startsWith("addon-settle:"));

  assert.ok(settleJobId !== undefined, "sync must enqueue a settlement job");
  const job = await runEffect(fixture.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: settleJobId })));

  assert.ok(job !== null);
  tracker.reset();
  let handled = false;

  await consumeJobs({
    messages: [{ body: { id: settleJobId }, ack() { handled = true; }, retry() {} }],
  }, env, async () => Response.json({ id: "1" }));

  assert.equal(handled, true);
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS n FROM qm_items WHERE item_id = 5001").get()?.["n"], 1);
  tracker.assertOpens(1, "processAddonSettlementJob");


  const dataChecks: ReadonlyArray<readonly [string, () => Promise<void>]> = [
    ["quartermaster.lootItems", async () => { await runEffect(fixture.d1, lootItems("all")); }],
    ["quartermaster.reviewLootItems", async () => { await runEffect(fixture.d1, reviewLootItems({ member_id: "officer" }, [{ ref: { itemId: 5001 }, status: "prized" }], SETTLE)); }],
    ["quartermaster.mapItemSeason", async () => { await runEffect(fixture.d1, mapItemSeason({ member_id: "officer" }, { refs: [{ itemId: 5001 }], season: "Test", now: SETTLE, callKey: "qm-s1" })); }],
    ["legendary.read", async () => { await runEffect(fixture.d1, readLegendaryState("m1", "taldramir", undefined, 0, SETTLE)); }],
    ["legendary.member(status)", async () => { await runEffect(fixture.d1, runLegendaryMemberAction({ memberId: "m1", now: SETTLE, key: "st-1" }, "taldramir", { action: "status" })); }],
  ];

  for (const [label, run] of dataChecks) {
    tracker.reset();
    await run();
    tracker.assertOpens(1, label);
  }
});

test("consumeJobs shares one runtime for an addon settlement job batch", async t => {
  const fixture = await openFixture();
  const base = patchbotFixture();

  t.after(() => {
    base.close();
    fixture.database.close();
  });

  const env = scheduledEnv(base, []);
  const settlementEnv: Env = { ...env, DB: fixture.d1, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS, DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL };

  fixture.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'collecting', ?, ?, 1)").run(UPLOAD, UPLOAD);
  await runEffect(fixture.d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "test" }, {
    id: "addon-settle:1:batch-1",
    job_key: "addon-settle:1:batch-1",
    kind: "addon_settlement",
    payload: JSON.stringify({ raid_id: 1 }),
    now: SETTLE,
  })));

  const tracker = trackAllStores(t);
  let acked = false;

  await consumeJobs({
    messages: [{ body: { id: "addon-settle:1:batch-1" }, ack() { acked = true; }, retry() {} }],
  }, settlementEnv, async () => new Response(JSON.stringify({ id: "1" }), { status: 200 }));

  assert.equal(acked, true);
  tracker.assertOpens(1, "consumeJobs addon_settlement");
});

test("duplicateHolderStatements rolls back atomically with holder_void through createLegendaryData", async t => {
  const fixture = await openFixture();

  t.after(() => { fixture.database.close(); });

  fixture.database.prepare("INSERT INTO qm_chain_events (id, chain_id, member_id, kind, source, raid_id, copy_key, by, at) VALUES (1, 1, 'm1', 'holder', 'officer', NULL, 'copy-a', 'gm', ?), (2, 1, 'm1', 'holder', 'officer', NULL, 'copy-b', 'gm', ?)").run(NOW, NOW);
  fixture.database.prepare("INSERT INTO qm_chain_events (id, chain_id, member_id, kind, source, voids_id, by, at) VALUES (3, 1, 'm1', 'confirm_void', 'member', 2, 'm1', ?)").run(NOW);

  assert.ok(fixture.d1.batch !== undefined);
  await fixture.d1.batch(duplicateHolderStatements(fixture.d1, NOW));
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'duplicate_holder' AND superseded_at IS NULL").get()?.["n"], 1);

  fixture.database.exec(`CREATE TRIGGER fail_duplicate_holder_supersede BEFORE UPDATE ON qm_chain_incidents
    BEGIN SELECT RAISE(ABORT, 'Synthetic duplicate holder abort'); END`);


  await assert.rejects(
    () => runEffect(fixture.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: CUTOFF, key: "void-dup-1" }, "taldramir", { action: "holder_void", record: 2, reason: "Synthetic rollback" })),
    /Synthetic duplicate holder abort/u,
  );

  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'").get()?.["n"], 0);
  assert.equal(fixture.database.prepare("SELECT superseded_at FROM qm_chain_incidents WHERE kind = 'duplicate_holder'").get()?.["superseded_at"], null);

  fixture.database.exec("DROP TRIGGER fail_duplicate_holder_supersede");

  const result = await runEffect(fixture.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: CUTOFF, key: "void-dup-1" }, "taldramir", { action: "holder_void", record: 2, reason: "Synthetic rollback" }));

  assert.match(result.text, /corrected holder record #2/u);
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'").get()?.["n"], 1);
  assert.equal(fixture.database.prepare("SELECT superseded_at FROM qm_chain_incidents WHERE kind = 'duplicate_holder'").get()?.["superseded_at"], CUTOFF);
});
