import { AddonTestContext, TestStoresLayer, type Fixture } from "./addon-store-fixture.ts";
import { expectFailure, measureEffect } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import { benchRemovalRecount } from "../../src/domain/addon-settlement.ts";
import * as Effect from "effect/Effect";
import { AddonSettlementStore, AddonSettlementStoreError } from "../../src/stores/addon-settlement-store.ts";
import { LootRecordsStore } from "../../src/stores/loot-records-store.ts";
import { awards, dueAt, dueRaids, notes, recountBench, settle } from "../../src/domain/addon-settlement.ts";
import { run as runEffect } from "../run-effect.ts";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { D1Failed } from "../../src/stores/d1.ts";
import { award, DEADLINE, given, INSTALL_ONE, interceptDatabase, NAMES, OFFICERS, RAID_CHANNEL, roster, SETTLE, UPLOAD, type Raider } from "../core/addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3] as const;

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 } as const;

const CROWN = { slot: "Creature-0-1:2", item: "Crown", itemId: 5002 } as const;

const CHANNELS = { officers: OFFICERS, raid: RAID_CHANNEL } as const;

const AFTER_DEADLINE = "2026-09-19T02:00:00.000Z";

function seedCollectingLease(fixture: Fixture, raidId = 1, lease = "lease-1"): void {
  fixture.database.prepare(`INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation, lease_token, lease_until)
    VALUES (?, 'collecting', ?, ?, 1, ?, '2026-09-18T22:00:00.000Z')`).run(raidId, UPLOAD, SETTLE, lease);
}

layer(TestStoresLayer, { buildPerTest: true })("AddonSettlementStore", suite => {
  suite.effect("runs settlement paths", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;

      assert.deepStrictEqual(yield* Effect.promise(() => runEffect(counted, dueRaids(SETTLE))), []);
      assert.deepStrictEqual(yield* Effect.promise(() => runEffect(counted, dueAt(1))), null);

      const officer = yield* Effect.promise(async () => {
        fixture.claim("m1", "Shield", "main");
        fixture.claim("m2", "Shield", "main");
        const night = await fixture.night();
        const shield = night.decide("ordinary", "main", ["m1", "m2"]);
        const device = await fixture.device("officer");

        await fixture.store(device, INSTALL_ONE, [
          roster(1, 600, EVERYONE),
          award(2, 2400, { ...SHIELD, order: 1, revision: fixture.revision(), ...shield.fields }),
          given(3, 2410, NAMES[shield.winner], SHIELD),
        ]);

        return device;
      });

      assert.deepStrictEqual(yield* Effect.promise(() => runEffect(counted, dueRaids(SETTLE))), [1]);
      assert.deepStrictEqual((yield* Effect.promise(() => runEffect(counted, awards(1, SETTLE)))).map(row => [row.item_id, row.state]), [[SHIELD.itemId, "pending"]]);
      assert.deepStrictEqual(yield* Effect.promise(() => runEffect(counted, notes(1))), []);
      yield* Effect.promise(async () => {
        const result = await runEffect(counted, settle(1, SETTLE, CHANNELS));

        assert.strictEqual(result.outcome, "settled");
      });
      assert.deepStrictEqual((yield* Effect.promise(() => runEffect(counted, awards(1, SETTLE)))).map(row => [row.item_id, row.state]), [[SHIELD.itemId, "delivered"]]);
      yield* Effect.promise(async () => {
        const result = await runEffect(counted, settle(1, SETTLE, CHANNELS));

        assert.strictEqual(result.outcome, "busy");
      });

      yield* Effect.promise(async () => {
        await fixture.store(officer, INSTALL_ONE, [roster(20, 2500, EVERYONE)], SETTLE);
        const marked = await runEffect(counted, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "officer" }, { raidId: 1, memberId: "m4", fromMinute: 0, toMinute: 30, now: DEADLINE })));

        assert.strictEqual(marked.outcome, "marked");
      });

      yield* Effect.promise(async () => {
        assert.strictEqual(await runEffect(counted, recountBench(1, "m4", DEADLINE)), true);
      });

      yield* Effect.promise(async () => {
        const removed = await runEffect(counted, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount({ member_id: "officer" }, { raidId: 1, memberId: "m4" }, () => Effect.promise(async () => runEffect(counted, benchRemovalRecount(1, "m4", AFTER_DEADLINE))))));

        assert.strictEqual(removed.outcome, "removed");
      });

      const conflictRaid = yield* Effect.promise(async () => {
        const dayOffset = 7 * 86_400;

        fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-25T17:00:00Z', '2026-09-25T19:00:00Z', 'Conflict', 10, 'done')").run();
        const night = await fixture.night("2026-09-25T19:10:00.000Z");
        const crown = night.decide("ordinary", "main", ["m1", "m2"]);
        const loser: Raider = crown.winner === "m1" ? "m2" : "m1";
        const item = { slot: "Creature-0-2:1", item: "Crown", itemId: 5002 } as const;

        await fixture.data.storeEvents(officer, INSTALL_ONE, [
          roster(30, dayOffset + 600, EVERYONE),
          { kind: "loot_seen", seq: 31, at: Date.parse("2026-09-25T17:39:00Z") / 1000, boss: "One", items: [{ item_id: item.itemId, name: item.item, quality: 4, slot_key: item.slot }] },
          { kind: "claims", seq: 32, at: Date.parse("2026-09-25T17:39:59Z") / 1000, slot_key: item.slot, batch_id: "batch-2", item_id: item.itemId, name: item.item, opened_at: Date.parse("2026-09-25T17:39:29Z") / 1000, closed_at: Date.parse("2026-09-25T17:39:59Z") / 1000, closed_by: "timer", multi_slot: false, entries: [{ name: NAMES.m1, claim: "main", source: "addon", at: Date.parse("2026-09-25T17:39:49Z") / 1000, reason: "" }, { name: NAMES.m2, claim: "main", source: "addon", at: Date.parse("2026-09-25T17:39:49Z") / 1000, reason: "" }] },
          award(33, dayOffset + 2400, { ...item, order: 1, winner: NAMES[loser], revision: fixture.revision() }),
          given(34, dayOffset + 2410, NAMES[loser], item),
        ], "2026-09-25T19:10:00.000Z");

        return 2;
      });

      yield* Effect.promise(async () => {
        const result = await runEffect(counted, settle(conflictRaid, "2026-09-25T20:40:00.000Z", CHANNELS));

        assert.strictEqual(result.outcome, "settled");
      });
      yield* Effect.promise(async () => {
        assert.strictEqual((await runEffect(counted, notes(conflictRaid))).length, 1);
      });

      yield* Effect.promise(async () => {
        fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (3, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Optional', 10, 1, 'done')").run();
        fixture.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (3, 'collecting', ?, ?, 1)").run(UPLOAD, UPLOAD);
      });

      yield* Effect.promise(async () => {
        const result = await runEffect(counted, settle(3, SETTLE, CHANNELS));

        assert.strictEqual(result.outcome, "settled");
      });
    }));

  suite.effect("rolls back commitBookOrUnclaimedAward when addon_awards insert aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSettlementStore;
      const revision = fixture.revision();

      seedCollectingLease(fixture);
      fixture.database.exec(`CREATE TRIGGER fail_book_award BEFORE INSERT ON addon_awards
        BEGIN SELECT RAISE(ABORT, 'Synthetic book abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.commitBookOrUnclaimedAward({
          gate: { raidId: 1, lease: "lease-1", commit: "commit-book", now: SETTLE, base: revision, ledger: { seasonId: 1, expected: revision }, generation: 1 },
          seasonId: 1,
          boss: "One",
          itemName: SHIELD.item,
          itemId: SHIELD.itemId,
          slotKey: SHIELD.slot,
          prized: false,
          actorMemberId: "officer",
          openedAt: UPLOAD,
          resultJson: "{}",
          revisionBooked: revision,
          provenanceJson: "{}",
          moves: [],
          booking: null,
          award: {
            slotKey: SHIELD.slot, order: 1, itemId: SHIELD.itemId, itemName: SHIELD.item, boss: "One",
            state: "unclaimed", winner: null, winnerMember: null, ledger: null, note: null,
            revisionBefore: revision, seasonId: 1, claimsJson: "[]", deliveryDueAt: null,
          },
        })),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_awards"), 0);
      assert.strictEqual(fixture.database.prepare("SELECT commit_token FROM addon_raid_settlements WHERE raid_id = 1").get()?.["commit_token"], null);
    }));

  suite.effect("rolls back commitAssignAward when addon_awards insert aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSettlementStore;
      const revision = fixture.revision();

      seedCollectingLease(fixture);
      fixture.database.exec(`CREATE TRIGGER fail_assign_award BEFORE INSERT ON addon_awards
        BEGIN SELECT RAISE(ABORT, 'Synthetic assign abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.commitAssignAward({
          gate: { raidId: 1, lease: "lease-1", commit: "commit-assign", now: SETTLE, base: revision, ledger: null, generation: 1 },
          deleteHeldSlotKey: null,
          seasonId: 1,
          boss: "One",
          itemName: CROWN.item,
          itemId: CROWN.itemId,
          slotKey: CROWN.slot,
          actorMemberId: "officer",
          winnerMemberId: "m1",
          winnerCharacterId: 1,
          openedAt: UPLOAD,
          resultJson: "{}",
          revision,
          provenanceJson: "{}",
          reason: "Assigned",
          contradiction: null,
          manualSummary: "Manual copy",
          award: {
            slotKey: CROWN.slot, order: 1, itemId: CROWN.itemId, itemName: CROWN.item, boss: "One",
            state: "delivered", winner: NAMES.m1, winnerMember: "m1", ledger: "prized", note: null,
            revisionBefore: revision, seasonId: 1, claimsJson: "[]", kind: "assigned", deliveryDueAt: null,
          },
        })),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM loot"), 0);
      assert.strictEqual(fixture.database.prepare("SELECT commit_token FROM addon_raid_settlements WHERE raid_id = 1").get()?.["commit_token"], null);
    }));

  suite.effect("rolls back commitAttendance when attendance insert aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSettlementStore;

      seedCollectingLease(fixture);
      fixture.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source, spans) VALUES (1, 'm2', 2, 'present', 60, 'officer', ?, 'addon', '[]')").run(UPLOAD);
      fixture.database.exec(`CREATE TRIGGER fail_attendance_insert BEFORE INSERT ON attendance
        BEGIN SELECT RAISE(ABORT, 'Synthetic attendance abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.commitAttendance({
          raidId: 1,
          commit: "commit-att",
          now: SETTLE,
          stateGuard: { kind: "collecting", lease: "lease-1", generation: 1 },
          benchSnapshot: "[]",
          onlineIds: "[]",
          drafts: [{ memberId: "m1", characterId: 1, status: "present", minutes: 90, spans: [] }],
          officer: "officer",
          lateGeneration: null,
        })),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM attendance WHERE raid_id = 1 AND member_id = 'm2'"), 1);
      assert.strictEqual(fixture.database.prepare("SELECT commit_token FROM addon_raid_settlements WHERE raid_id = 1").get()?.["commit_token"], null);
    }));

  suite.effect("rolls back closeSettledRaid when summary job insert aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSettlementStore;

      seedCollectingLease(fixture);
      fixture.database.exec(`CREATE TRIGGER fail_close_job BEFORE INSERT ON jobs
        BEGIN SELECT RAISE(ABORT, 'Synthetic close abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.closeSettledRaid({
          raidId: 1,
          lease: "lease-1",
          commit: "commit-close",
          now: SETTLE,
          deadline: Date.parse(DEADLINE) / 1000,
          generation: 1,
          outcomesCount: 0,
          evidenceRowid: 0,
          cancelled: false,
          benchSnapshot: "[]",
          summaryJob: { id: "addon-summary:1", payload: "{}" },
          noticeJob: null,
        })),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(fixture.database.prepare("SELECT state FROM addon_raid_settlements WHERE raid_id = 1").get()?.["state"], "collecting");
    }));

  suite.effect("rolls back commitRefuseAward when loot_incidents insert aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSettlementStore;

      seedCollectingLease(fixture);
      fixture.database.exec(`CREATE TRIGGER fail_refuse_incident BEFORE INSERT ON loot_incidents
        BEGIN SELECT RAISE(ABORT, 'Synthetic refuse abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.commitRefuseAward({
          gate: { raidId: 1, lease: "lease-1", commit: "commit-refuse", now: SETTLE, base: null, ledger: null, generation: 1 },
          deleteHeldSlotKey: null,
          award: {
            slotKey: SHIELD.slot, order: 1, itemId: SHIELD.itemId, itemName: SHIELD.item, boss: "One",
            state: "conflict", winner: null, winnerMember: null, ledger: null, note: "Conflict",
            revisionBefore: null, seasonId: null, claimsJson: "[]", deliveryDueAt: null,
          },
          incident: { kind: "conflict", itemName: SHIELD.item, slotKey: SHIELD.slot, fromMemberId: null, toMemberId: null, summary: "Conflict" },
          alert: null,
        })),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_awards"), 0);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0);
    }));

  suite.effect("rolls back commitLateIncident when alert job insert aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSettlementStore;

      fixture.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'settled', ?, ?, 1)").run(UPLOAD, SETTLE);
      fixture.database.exec(`CREATE TRIGGER fail_late_job BEFORE INSERT ON jobs
        BEGIN SELECT RAISE(ABORT, 'Synthetic late abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.commitLateIncident({
          raidId: 1,
          now: SETTLE,
          incident: { kind: "wrong_delivery", itemName: SHIELD.item, slotKey: SHIELD.slot, fromMemberId: "m1", toMemberId: "m2", summary: "Late" },
          alert: { id: "addon-late:1", payload: "{}" },
        })),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM jobs"), 0);
    }));

  suite.effect("surfaces tagged AddonSettlementStoreError in Effect and plain Error when db.batch is absent", () =>
    Effect.gen(function* () {
      const { raw } = yield* AddonTestContext;
      const noBatch: D1Database = { prepare: (query: string): D1PreparedStatement => raw.prepare(query) };

      const effectExit = yield* Effect.exit(
        Effect.flatMap(AddonSettlementStore, store => store.closeOptionalRaid(1, "lease-1", "commit-1", SETTLE)).pipe(
          Effect.provide(AddonSettlementStore.layer(noBatch)),
        ),
      );

      const failure = expectFailure(effectExit);

      assert.strictEqual(failure.cause instanceof AddonSettlementStoreError, true);

      if (failure.cause instanceof AddonSettlementStoreError) {
        assert.strictEqual(failure.cause.code, "batch_required");
      }
    }));

  suite.effect("maps missing db.batch to plain Error at Promise boundary and returns plain data from benchRemovalRecount", () =>
    Effect.gen(function* () {
      const { fixture, raw } = yield* AddonTestContext;
      const noBatch: D1Database = { prepare: (query: string): D1PreparedStatement => raw.prepare(query) };

      fixture.database.prepare("UPDATE raids SET is_optional = 1 WHERE id = 1").run();
      fixture.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (1, 'collecting', ?, ?, 1)").run(UPLOAD, UPLOAD);

      const promiseExit = yield* Effect.exit(Effect.tryPromise({
        try: () => runEffect(noBatch, settle(1, SETTLE, CHANNELS)),
        catch: cause => new D1Failed({ operation: "test", cause }),
      }));

      const thrown = expectFailure(promiseExit).cause;

      if (!(thrown instanceof Error)) assert.fail("Expected Error instance.");
      assert.strictEqual(Object.getPrototypeOf(thrown), Error.prototype);
      assert.strictEqual(thrown.message, "D1 batch is required for the addon settlement");

      fixture.database.prepare("UPDATE raids SET is_optional = 0 WHERE id = 1").run();
      fixture.database.prepare("UPDATE addon_raid_settlements SET state = 'settled' WHERE raid_id = 1").run();
      fixture.database.prepare("INSERT INTO raid_bench_marks (raid_id, member_id, from_minute, to_minute, recorded_by, recorded_at) VALUES (1, 'm4', 0, 30, 'officer', ?)").run(DEADLINE);
      const facts = yield* Effect.promise(() => runEffect(raw, benchRemovalRecount(1, "m4", DEADLINE)));

      const serialized = JSON.stringify(facts);
      const parsed: object = JSON.parse(serialized);

      assert.deepStrictEqual(parsed, facts);
      assert.strictEqual(/sql|statement/iu.test(serialized), false);
    }));

  suite.effect("books one award on lease-loss replay", () =>
    Effect.gen(function* () {
      const { fixture, raw } = yield* AddonTestContext;
      let stole = false;

      const intercepted = interceptDatabase(raw, {
        beforeBatch: queries => {
          if (!stole && queries.some(query => query.startsWith("INSERT INTO qm_drops"))) {
            stole = true;
            fixture.database.prepare("UPDATE addon_raid_settlements SET lease_token = 'other-worker', lease_until = '2026-09-18T22:00:00.000Z' WHERE raid_id = 1").run();
          }
        },
      });

      yield* Effect.promise(async () => {
        fixture.claim("m1", "Shield", "main");
        fixture.claim("m2", "Shield", "main");
        const night = await fixture.night();
        const shield = night.decide("ordinary", "main", ["m1", "m2"]);
        const officer = await fixture.device("officer");

        await fixture.store(officer, INSTALL_ONE, [
          roster(1, 600, EVERYONE),
          award(2, 2400, { ...SHIELD, order: 1, revision: fixture.revision(), ...shield.fields }),
          given(3, 2410, NAMES[shield.winner], SHIELD),
        ]);

        await runEffect(intercepted, settle(1, SETTLE, CHANNELS));
        assert.strictEqual(stole, true);
        assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
        assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_awards"), 0);

        fixture.database.prepare("UPDATE addon_raid_settlements SET lease_until = '2026-09-18T20:00:00.000Z' WHERE raid_id = 1").run();
        const replayed = await runEffect(raw, settle(1, SETTLE, CHANNELS));

        assert.strictEqual(replayed.outcome, "settled");
        assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM qm_drops"), 1);
        assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_awards"), 1);
      });
    }));
});
