import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { AddonStore } from "../../src/stores/addon-store.ts";
import { JobsStore } from "../../src/stores/jobs-store.ts";
import { LootBoardStore } from "../../src/stores/loot-board-store.ts";

const NOW = "2026-09-10T12:00:00.000Z";

const AFTER_RAID = "2026-09-19T02:00:00.000Z";

layer(TestStoresLayer, { buildPerTest: true })("U45 stores", suite => {
  suite.effect("AddonStore executes all 12 operations with exact SQL counts and results", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const addon = yield* AddonStore;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('gm1', 'GM', 'gm', '[]', ?), ('off1', 'Loot Off', 'officer', '[\"loot\"]', ?), ('off2', 'Other Off', 'officer', '[\"roster\"]', ?), ('m1', 'Raider', 'raider', '[]', ?)").run(NOW, NOW, NOW, NOW);
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Keep', 10, 0, 'planned')").run();
      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', 'off1', 'h1', 'PC', ?)").run(NOW);
      database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES ('inst-1', 'dev1', ?)").run(NOW);
      database.prepare("INSERT INTO raid_loot_snapshots (raid_id, payload, taken_at) VALUES (1, '{\"legendary\":{\"slug\":\"taldramir\"}}', ?)").run(NOW);
      database.prepare("INSERT INTO qm_chain_reports (raid_id, state, history, gaps, updated_at) VALUES (1, 'incomplete', '[\"inst-1\"]', '[]', ?)").run(NOW);
      database.prepare("INSERT INTO qm_chain_incidents (incident_key, raid_id, copy_key, kind, evidence, pending) VALUES ('inc-1', 1, 'copy-1', 'missing_receipt', '{}', 1)").run();
      database.prepare("INSERT INTO qm_chain_member_notices (notice_key, member_id, kind, at) VALUES ('not-1', 'm1', 'pass', 100)").run();
      database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'settled', ?, ?, 1)").run(NOW, NOW);
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at, raid_id) VALUES ('ev1', 'dev1', 'inst-1', 7, 'award', 100, '{\"slot_key\":\"s1\",\"name\":\"Sunshield\"}', 1, ?, 1)").run(NOW);

      const officers = yield* addon.listLootOfficerIds();
      assert.deepStrictEqual(officers, ["gm1", "off1"]);

      const isOff = yield* addon.isActiveOfficer("off1");
      const isMember = yield* addon.isActiveOfficer("m1");
      assert.strictEqual(isOff, true);
      assert.strictEqual(isMember, false);

      const beforeRelease = yield* addon.listPendingChainIncidents();
      assert.strictEqual(beforeRelease.length, 0);

      yield* addon.releasePendingChainIncidents(AFTER_RAID);

      const incidents = yield* addon.listPendingChainIncidents();
      assert.strictEqual(incidents.length, 1);
      assert.strictEqual(incidents[0]?.incident_key, "inc-1");

      yield* addon.markChainIncidentNotified("inc-1", AFTER_RAID);
      assert.strictEqual((yield* addon.listPendingChainIncidents()).length, 0);

      const notices = yield* addon.listPendingChainMemberNotices(AFTER_RAID);
      assert.strictEqual(notices.length, 1);
      assert.strictEqual(notices[0]?.notice_key, "not-1");

      yield* addon.markChainMemberNoticeNotified("not-1", AFTER_RAID);
      assert.strictEqual((yield* addon.listPendingChainMemberNotices(AFTER_RAID)).length, 0);

      const unreported = yield* addon.listUnreportedLegendaryRaids(AFTER_RAID);
      assert.strictEqual(unreported.length, 1);
      assert.strictEqual(unreported[0]?.id, 1);

      const writers = yield* addon.listInstallWriterMemberIds("[\"inst-1\"]");
      assert.deepStrictEqual(writers, ["off1"]);

      yield* addon.markLegendaryRaidUnreported(1, AFTER_RAID);
      assert.strictEqual((yield* addon.listUnreportedLegendaryRaids(AFTER_RAID)).length, 0);

      const state = yield* addon.readSettlementState(1);
      const missingState = yield* addon.readSettlementState(999);
      assert.strictEqual(state, "settled");
      assert.strictEqual(missingState, null);

      const openItems = yield* addon.listOpenClosedRaidItems(1, "inst-1", "[7]");
      assert.deepStrictEqual(openItems, [{ item_name: "Sunshield", copies: 1 }]);
    }));

  suite.effect("LootBoardStore executes all 8 operations and preserves write_token race invalidation", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const board = yield* LootBoardStore;

      const sig = yield* board.readSignature(NOW);
      assert.ok(sig !== null);
      assert.strictEqual(sig.signature, null);

      const gate = yield* board.readCronGate(NOW);
      assert.ok(gate !== null);
      assert.strictEqual(gate.raid_start, null);

      const initial = JSON.stringify({ channel_id: "c1", signature: "v1:abc", write_token: "tok-1" });
      yield* board.writeState("loot_standings_board", initial, NOW);

      yield* board.invalidateSignature({
        key: "loot_standings_board",
        writeToken: "tok-2",
        signature: "v1:changed",
        channel: "c1",
      });

      const staleWrite = JSON.stringify({ channel_id: "c1", signature: "v1:abc", write_token: "tok-1" });
      yield* board.writeState("loot_standings_board", staleWrite, NOW);
      const saved = String(database.prepare("SELECT value FROM settings WHERE key = 'loot_standings_board'").get()?.["value"]);
      assert.strictEqual(saved.includes("\"signature\":null"), true);
      assert.strictEqual(saved.includes("\"write_token\":\"tok-2\""), true);

      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('loot_standings_board_run', ?, ?, 'maintenance')")
        .run(JSON.stringify({ run: NOW, until: "2026-09-10T12:05:00.000Z" }), NOW);

      const owner = yield* board.readRunOwner("loot_standings_board_run");
      assert.strictEqual(owner, NOW);

      const pending = yield* board.markRefreshPending("loot_standings_board_run", "2026-09-10T12:01:00.000Z");
      assert.strictEqual(pending, true);

      const blockedRelease = yield* board.releaseRefresh("loot_standings_board_run", NOW);
      assert.strictEqual(blockedRelease, false);

      const cleared = yield* board.clearRefreshPending("loot_standings_board_run", NOW);
      assert.strictEqual(cleared, true);

      const released = yield* board.releaseRefresh("loot_standings_board_run", NOW);
      assert.strictEqual(released, true);
    }));

  suite.effect("JobsStore settlement lifecycle methods keep exact SQL and counts", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const jobs = yield* JobsStore;

      const first = yield* jobs.claimSettlement({
        id: "addon-settle:1:k1",
        kind: "addon_settlement",
        payload: JSON.stringify({ raid_id: 1 }),
        now: NOW,
      });

      assert.strictEqual(first, "addon-settle:1:k1");

      const duplicate = yield* jobs.claimSettlement({
        id: "addon-settle:1:k1",
        kind: "addon_settlement",
        payload: JSON.stringify({ raid_id: 1 }),
        now: NOW,
      });

      assert.strictEqual(duplicate, null);

      database.prepare("UPDATE jobs SET state = 'created', attempts = 0 WHERE id = 'addon-settle:1:k1'").run();

      const reclaimed = yield* jobs.claimSettlement({
        id: "addon-settle:1:k1",
        kind: "addon_settlement",
        payload: JSON.stringify({ raid_id: 1 }),
        now: AFTER_RAID,
      });

      assert.strictEqual(reclaimed, "addon-settle:1:k1");

      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('follow:1', 'follow:1', 'raid_command_post', '{}', 'created', 0, ?, ?)").run(NOW, NOW);
      yield* jobs.markCreatedEnqueued("follow:1", AFTER_RAID);
      assert.strictEqual(database.prepare("SELECT state FROM jobs WHERE id = 'follow:1'").get()?.["state"], "enqueued");

      database.prepare("UPDATE jobs SET state = 'running', attempts = 1 WHERE id = 'addon-settle:1:k1'").run();

      yield* jobs.deferRunningWithWakeAt({
        id: "addon-settle:1:k1",
        attempt: 1,
        now: NOW,
        wakeAt: AFTER_RAID,
      });

      const deferredRow = database.prepare("SELECT state, attempts, attempt_base, payload FROM jobs WHERE id = 'addon-settle:1:k1'").get();
      assert.strictEqual(deferredRow?.["state"], "enqueued");
      assert.strictEqual(deferredRow?.["attempts"], 0);
      assert.strictEqual(deferredRow?.["attempt_base"], 1);
      assert.strictEqual(String(deferredRow?.["payload"]).includes(AFTER_RAID), true);

      database.prepare("UPDATE jobs SET state = 'running', attempts = 2 WHERE id = 'addon-settle:1:k1'").run();

      yield* jobs.releaseRunningToCreated({
        id: "addon-settle:1:k1",
        attempt: 3,
        now: AFTER_RAID,
      });

      assert.strictEqual(database.prepare("SELECT state FROM jobs WHERE id = 'addon-settle:1:k1'").get()?.["state"], "created");
    }));

  suite.effect("maps synchronous D1 prepare throws to D1Failed across AddonStore, LootBoardStore, and JobsStore", () =>
    Effect.gen(function* () {
      const fault = new SyntheticFault({ stage: "prepare" });
      const broken: D1Database = { prepare() { throw fault; } };

      const addonExit = yield* Effect.exit(
        Effect.flatMap(AddonStore, store => store.isActiveOfficer("gm1")).pipe(Effect.provide(AddonStore.layer(broken))),
      );

      assert.strictEqual(expectD1Failure(addonExit, "addon.isActiveOfficer").cause, fault);

      const boardExit = yield* Effect.exit(
        Effect.flatMap(LootBoardStore, store => store.readSignature(NOW)).pipe(Effect.provide(LootBoardStore.layer(broken))),
      );

      assert.strictEqual(expectD1Failure(boardExit, "loot-board.readSignature").cause, fault);

      const jobsExit = yield* Effect.exit(
        Effect.flatMap(JobsStore, store => store.claimSettlement({ id: "j1", kind: "addon_settlement", payload: "{}", now: NOW })).pipe(Effect.provide(JobsStore.layer(broken))),
      );

      assert.strictEqual(expectD1Failure(jobsExit, "jobs.claimSettlement").cause, fault);
    }));
});
