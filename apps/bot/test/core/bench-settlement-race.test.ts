import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { benchRemovalRecount, settle } from "../../src/domain/addon-settlement.ts";
import { LootRecordsStore } from "../../src/stores/loot-records-store.ts";
import { run } from "../run-effect.ts";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import type { RawEvent } from "../../src/domain/addon-sync.ts";
import { LEDGERS } from "@tiger/core/quartermaster";
import { ALT_OF_M1, award, DEADLINE, given, INSTALL_ONE, INSTALL_TWO, NAMES, openFixture, roster, UPLOAD } from "./addon-fixture.ts";

const OFFICER = { member_id: "officer" } as const;

const AFTER_DEADLINE = "2026-09-19T02:00:00.000Z";

const LATE_SETTLE = "2026-09-19T03:00:00.000Z";

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 } as const;

const MAX_D1_BINDS = 100;

interface RaceHooks {
  readonly afterBenchRead?: (() => Promise<void>) | undefined;
  readonly duringLateReports?: (() => Promise<void>) | undefined;
  readonly beforeCloseBatch?: (() => Promise<void>) | undefined;
  readonly beforeAttendanceBatch?: (() => Promise<void>) | undefined;
  readonly beforeEnrollmentBatch?: (() => Promise<void>) | undefined;
  readonly afterEnrollmentBatch?: (() => Promise<void>) | undefined;
}

async function openRaceFixture() {
  const captured: D1Database[] = [];
  let hooks: RaceHooks = {};
  let maxBinds = 0;
  let closeBatchArmed = false;
  let attendanceBatchArmed = false;
  let enrollmentBatchArmed = false;
  const unwrapped = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  const runHook = async (key: keyof RaceHooks): Promise<void> => {
    const hook = hooks[key];

    if (hook === undefined) return;
    const next = { ...hooks };

    next[key] = undefined;
    hooks = next;
    await hook();
  };

  const f = await openFixture({
    db: base => {
      captured.push(base);
      const baseBatch = base.batch;

      assert.ok(baseBatch !== undefined, "expected batch-capable D1 base");

      const wrapStatement = (query: string, statement: D1PreparedStatement): D1PreparedStatement => {
        const wrapped: D1PreparedStatement = {
          bind: (...values: D1Value[]) => {
            if (values.length > MAX_D1_BINDS) {
              throw new Error(`too many SQL variables: ${values.length}`);
            }

            if (values.length > maxBinds) maxBinds = values.length;

            return wrapStatement(query, statement.bind(...values));
          },
          run: () => statement.run(),
          first: async <T extends object>() => {
            if (query.startsWith("SELECT starts_at FROM raids WHERE id = ?")) await runHook("duringLateReports");

            return statement.first<T>();
          },
          all: async <T extends object>() => {
            const rows = await statement.all<T>();

            if (query.includes("FROM raid_bench_marks WHERE raid_id")) await runHook("afterBenchRead");

            return rows;
          },
        };

        unwrapped.set(wrapped, statement);

        return wrapped;
      };

      return {
        prepare(query: string): D1PreparedStatement {
          if (query.startsWith("UPDATE addon_raid_settlements SET state = 'settled', settled_at = ?")) {
            closeBatchArmed = true;
          }

          if (query.includes("DELETE FROM attendance WHERE raid_id = ? AND source = 'addon'")) {
            attendanceBatchArmed = true;
          }

          if (query.startsWith("INSERT OR IGNORE INTO qm_accounts")) {
            enrollmentBatchArmed = true;
          }

          return wrapStatement(query, base.prepare(query));
        },
        batch: async (statements: readonly D1PreparedStatement[]): Promise<readonly D1Result[]> => {
          if (attendanceBatchArmed) {
            attendanceBatchArmed = false;
            await runHook("beforeAttendanceBatch");
          }

          const isEnrollmentBatch = enrollmentBatchArmed;

          if (isEnrollmentBatch) {
            enrollmentBatchArmed = false;
            await runHook("beforeEnrollmentBatch");
          }

          if (closeBatchArmed) {
            closeBatchArmed = false;
            await runHook("beforeCloseBatch");
          }

          const results = await baseBatch.call(base, statements.map(statement => unwrapped.get(statement) ?? statement));

          if (isEnrollmentBatch) await runHook("afterEnrollmentBatch");

          return results;
        },
      };
    },
  });

  const [raw] = captured;

  assert.ok(raw !== undefined, "expected openFixture to supply a base D1 database");

  const records = {
    markBench: (...args: Parameters<typeof LootRecordsStore.Service.markBench>) => run(raw, Effect.flatMap(LootRecordsStore, store => store.markBench(...args))),
    removeBenchWithRecount: (...args: Parameters<typeof LootRecordsStore.Service.removeBenchWithRecount<never>>) => run(raw, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(...args))),
  };

  const peerSettlement = {
    benchRemovalRecount: (...args: Parameters<typeof benchRemovalRecount>) => run(raw, benchRemovalRecount(...args)),
    settle: (...args: Parameters<typeof settle>) => run(raw, settle(...args)),
  };

  const removeBench = (raidId: number, memberId: string, now = DEADLINE, actor: { readonly member_id: string } = OFFICER) =>
    records.removeBenchWithRecount(actor, { raidId, memberId }, () => Effect.promise(async () => peerSettlement.benchRemovalRecount(raidId, memberId, now)));

  const attendance = (raidId = 1) =>
    f.rows("SELECT member_id, status, minutes, source FROM attendance WHERE raid_id = ? ORDER BY member_id", raidId);

  const settlementState = (raidId = 1) =>
    f.rows("SELECT state, upload_generation, late_read_generation, lease_token, commit_token FROM addon_raid_settlements WHERE raid_id = ?", raidId)[0];

  const seedFortyMinutes = async (extraEvents: readonly RawEvent[] = [], finalRosterNames: readonly string[] = [NAMES.m1], finalOffline: readonly string[] = []) => {
    const device = await f.device("officer");

    await f.store(device, INSTALL_ONE, [
      ...Array.from({ length: 7 }, (_, slot) => roster(slot + 1, slot * 300, [NAMES.m1])),
      roster(8, 2_100, finalRosterNames, finalOffline),
      ...extraEvents,
    ]);

    return device;
  };

  const seedAward = async () => {
    f.claim("m1", "Shield", "main");
    f.claim("m2", "Shield", "main");
    const night = await f.night();
    const shield = night.decide("ordinary", "main", ["m1", "m2"]);

    await seedFortyMinutes([
      award(10, 2_200, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }),
      given(11, 2_210, NAMES[shield.winner], SHIELD),
    ], [NAMES.m1, NAMES.m2], [NAMES.m2]);
  };

  return {
    f,
    raw,
    records,
    peerSettlement,
    removeBench,
    attendance,
    settlementState,
    seedFortyMinutes,
    seedAward,
    setHooks: (next: RaceHooks) => { hooks = next; },
    maxBinds: () => maxBinds,
  };
}

test("late settlement rejects stale bench writes, keeps late_read_generation unread, and recovers on retry", async () => {
  const ctx = await openRaceFixture();
  const { f, records, removeBench, attendance, settlementState } = ctx;

  try {
    const device = await ctx.seedFortyMinutes();

    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (1, 'm2', 2, 'present', 15, 'officer', ?, 'officer')").run(UPLOAD);

    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: DEADLINE })).outcome, "marked");
    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m4", fromMinute: 0, toMinute: 30, now: DEADLINE })).outcome, "marked");
    assert.equal(await f.settlement.recountBench(1, "m1", DEADLINE), true);
    assert.equal(await f.settlement.recountBench(1, "m4", DEADLINE), true);

    assert.deepEqual(attendance(), [
      { member_id: "m1", status: "left_early", minutes: 70, source: "addon" },
      { member_id: "m2", status: "present", minutes: 15, source: "officer" },
      { member_id: "m4", status: "reserve_unused", minutes: 30, source: "addon" },
    ]);

    await f.data.storeEvents(device, INSTALL_ONE, [
      { ...roster(200, 2_400, [NAMES.m3]), raid_id: 1 },
    ], UPLOAD);
    assert.deepEqual(settlementState(), {
      state: "settled",
      upload_generation: 2,
      late_read_generation: 1,
      lease_token: null,
      commit_token: null,
    });

    ctx.setHooks({
      afterBenchRead: async () => {
        assert.deepEqual(await removeBench(1, "m1", AFTER_DEADLINE, { member_id: "m2" }), { outcome: "not_authorized" });

        const removedM1 = await removeBench(1, "m1", AFTER_DEADLINE);
        const removedM4 = await removeBench(1, "m4", AFTER_DEADLINE);

        assert.ok(removedM1.outcome === "removed");
        assert.equal(removedM1.recounted, true);
        assert.ok(removedM4.outcome === "removed");
        assert.equal(removedM4.recounted, true);
      },
    });

    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "busy");
    assert.deepEqual({
      attendance: attendance(),
      settlement: settlementState(),
    }, {
      attendance: [
        { member_id: "m1", status: "left_early", minutes: 40, source: "addon" },
        { member_id: "m2", status: "present", minutes: 15, source: "officer" },
      ],
      settlement: {
        state: "settled",
        upload_generation: 2,
        late_read_generation: 1,
        lease_token: null,
        commit_token: null,
      },
    }, "stale late attendance must not overwrite corrected m1, re-insert removed bench-only m4, or advance late_read_generation");
    assert.deepEqual(await f.settlement.dueRaids(AFTER_DEADLINE), [1], "maintenance must still see raid 1 for retry");

    f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (1, 'm4', NULL, 'reserve_unused', 30, 'officer', ?, 'addon')").run(UPLOAD);

    assert.equal((await f.settle(LATE_SETTLE)).outcome, "busy");
    assert.deepEqual(attendance(), [
      { member_id: "m1", status: "left_early", minutes: 40, source: "addon" },
      { member_id: "m2", status: "present", minutes: 15, source: "officer" },
      { member_id: "m3", status: "late", minutes: 5, source: "addon" },
    ], "retry applies recovered roster, drops stale bench-only addon row, and preserves manual attendance");
    assert.deepEqual(settlementState(), {
      state: "settled",
      upload_generation: 2,
      late_read_generation: 2,
      lease_token: null,
      commit_token: null,
    });
    assert.deepEqual(await f.settlement.dueRaids(LATE_SETTLE), []);
    assert.ok(ctx.maxBinds() <= MAX_D1_BINDS);
  } finally {
    f.database.close();
  }
});

test("initial settlement refuses to close after bench removal while collecting, then retry cleans attendance without duplicating awards", async () => {
  const ctx = await openRaceFixture();
  const { f, records, removeBench, attendance, settlementState } = ctx;

  try {
    await ctx.seedAward();
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (1, 'm2', 2, 'present', 15, 'officer', ?, 'officer')").run(UPLOAD);
    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: UPLOAD })).outcome, "marked");
    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m4", fromMinute: 0, toMinute: 30, now: UPLOAD })).outcome, "marked");

    ctx.setHooks({
      beforeCloseBatch: async () => {
        assert.equal(settlementState()?.["state"], "collecting");
        assert.deepEqual(attendance(), [
          { member_id: "m1", status: "left_early", minutes: 70, source: "addon" },
          { member_id: "m2", status: "present", minutes: 15, source: "officer" },
          { member_id: "m4", status: "reserve_unused", minutes: 30, source: "addon" },
        ]);

        const removedM1 = await removeBench(1, "m1", DEADLINE);
        const removedM4 = await removeBench(1, "m4", DEADLINE);

        assert.ok(removedM1.outcome === "removed");
        assert.equal(removedM1.recounted, false);
        assert.ok(removedM4.outcome === "removed");
        assert.equal(removedM4.recounted, false);
      },
    });

    const first = await f.settle(DEADLINE);

    assert.deepEqual({
      outcome: first.outcome,
      settlement: settlementState(),
      attendance: attendance(),
    }, {
      outcome: "retry",
      settlement: {
        state: "collecting",
        upload_generation: 1,
        late_read_generation: 0,
        lease_token: null,
        commit_token: null,
      },
      attendance: [
        { member_id: "m1", status: "left_early", minutes: 70, source: "addon" },
        { member_id: "m2", status: "present", minutes: 15, source: "officer" },
        { member_id: "m4", status: "reserve_unused", minutes: 30, source: "addon" },
      ],
    }, "close must refuse when bench marks changed after initial attendance was written");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id = 'addon-loot-summary:1'"), 0, "summary must not queue before close succeeds");
    assert.deepEqual(await f.settlement.dueRaids(DEADLINE), [1], "collecting raid remains due after close abort");

    const ledgerBeforeRetry = {
      accounts: f.accounts(),
      awards: f.awardStates(),
      drops: f.count("SELECT COUNT(*) AS n FROM qm_drops"),
      receipts: f.count("SELECT COUNT(*) AS n FROM qm_delivery_receipts"),
      loot: f.count("SELECT COUNT(*) AS n FROM loot"),
      revision: f.revision(),
    };

    const second = await f.settle(AFTER_DEADLINE);

    assert.equal(second.outcome, "settled");
    assert.deepEqual(attendance(), [
      { member_id: "m1", status: "left_early", minutes: 40, source: "addon" },
      { member_id: "m2", status: "present", minutes: 15, source: "officer" },
    ], "retry updates m1 to online-only minutes, removes stale bench-only m4, and preserves manual m2");
    assert.deepEqual({
      accounts: f.accounts(),
      awards: f.awardStates(),
      drops: f.count("SELECT COUNT(*) AS n FROM qm_drops"),
      receipts: f.count("SELECT COUNT(*) AS n FROM qm_delivery_receipts"),
      loot: f.count("SELECT COUNT(*) AS n FROM loot"),
      revision: f.revision(),
    }, ledgerBeforeRetry, "retry must not duplicate awards, drops, receipts, loot, or ledger updates");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id = 'addon-loot-summary:1'"), 1);
    assert.deepEqual(settlementState(), {
      state: "settled",
      upload_generation: 1,
      late_read_generation: 1,
      lease_token: null,
      commit_token: null,
    });
    assert.ok(ctx.maxBinds() <= MAX_D1_BINDS);
  } finally {
    f.database.close();
  }
});

test("initial settlement skips writing stale attendance when bench marks are removed between read and batch", async () => {
  const ctx = await openRaceFixture();
  const { f, records, removeBench, attendance, settlementState } = ctx;

  try {
    await ctx.seedFortyMinutes();
    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: UPLOAD })).outcome, "marked");
    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m4", fromMinute: 0, toMinute: 30, now: UPLOAD })).outcome, "marked");

    ctx.setHooks({
      afterBenchRead: async () => {
        const removedM1 = await removeBench(1, "m1", DEADLINE);
        const removedM4 = await removeBench(1, "m4", DEADLINE);

        assert.ok(removedM1.outcome === "removed");
        assert.equal(removedM1.recounted, false);
        assert.ok(removedM4.outcome === "removed");
        assert.equal(removedM4.recounted, false);
      },
    });

    assert.deepEqual({
      outcome: (await f.settle(DEADLINE)).outcome,
      attendance: attendance(),
      settlement: settlementState(),
    }, {
      outcome: "retry",
      attendance: [],
      settlement: {
        state: "collecting",
        upload_generation: 1,
        late_read_generation: 0,
        lease_token: null,
        commit_token: null,
      },
    }, "stale attendance batch must write zero rows when bench marks changed after read");

    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled");
    assert.deepEqual(attendance(), [
      { member_id: "m1", status: "left_early", minutes: 40, source: "addon" },
    ]);
  } finally {
    f.database.close();
  }
});

test("bench addition during collecting forces retry, while another raid's bench change does not", async () => {
  const ctx = await openRaceFixture();
  const { f, records, attendance } = ctx;

  try {
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-20T17:00:00Z', '2026-09-20T19:00:00Z', 'Other raid', 10, 'done')").run();
    await ctx.seedFortyMinutes();

    ctx.setHooks({
      beforeCloseBatch: async () => {
        assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: DEADLINE })).outcome, "marked");
      },
    });

    assert.equal((await f.settle(DEADLINE)).outcome, "retry");

    ctx.setHooks({
      beforeCloseBatch: async () => {
        assert.equal((await records.markBench(OFFICER, { raidId: 2, memberId: "m1", fromMinute: 0, toMinute: 60, now: AFTER_DEADLINE })).outcome, "marked");
      },
    });

    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled", "bench change on raid 2 must not block raid 1");
    assert.deepEqual(attendance(), [
      { member_id: "m1", status: "left_early", minutes: 70, source: "addon" },
    ]);
  } finally {
    f.database.close();
  }
});

test("stolen lease prevents initial attendance batch from writing or clearing the new lease", async () => {
  const ctx = await openRaceFixture();
  const { f, attendance, settlementState } = ctx;

  try {
    await ctx.seedFortyMinutes();

    ctx.setHooks({
      beforeAttendanceBatch: async () => {
        f.database.prepare("UPDATE addon_raid_settlements SET lease_token = 'other-lease', lease_until = '2026-09-19T05:00:00.000Z' WHERE raid_id = 1").run();
      },
    });

    assert.equal((await f.settle(DEADLINE)).outcome, "retry");
    assert.deepEqual(attendance(), []);
    assert.equal(settlementState()?.["lease_token"], "other-lease");
  } finally {
    f.database.close();
  }
});

test("recountBench skips stale write when the target member's mark is removed, while allowing another member's mark change", async () => {
  const ctx = await openRaceFixture();
  const { f, records, removeBench, attendance } = ctx;

  try {
    await ctx.seedFortyMinutes();
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: DEADLINE })).outcome, "marked");
    assert.equal(await f.settlement.recountBench(1, "m1", DEADLINE), true);

    ctx.setHooks({
      afterBenchRead: async () => {
        const removed = await removeBench(1, "m1", AFTER_DEADLINE);

        assert.ok(removed.outcome === "removed");
        assert.equal(removed.recounted, true);
      },
    });

    assert.equal(await f.settlement.recountBench(1, "m1", AFTER_DEADLINE), false);
    assert.deepEqual(attendance(), [
      { member_id: "m1", status: "left_early", minutes: 40, source: "addon" },
    ], "stale recountBench must not overwrite corrected m1");

    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: AFTER_DEADLINE })).outcome, "marked");
    ctx.setHooks({
      afterBenchRead: async () => {
        assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m4", fromMinute: 0, toMinute: 30, now: AFTER_DEADLINE })).outcome, "marked");
      },
    });

    assert.equal(await f.settlement.recountBench(1, "m1", AFTER_DEADLINE), true);
    assert.equal(attendance().find(row => row["member_id"] === "m1")?.["minutes"], 70, "unrelated member mark change must not block recountBench for m1");

    ctx.setHooks({
      afterBenchRead: async () => {
        f.database.prepare("UPDATE addon_raid_settlements SET upload_generation = upload_generation + 1 WHERE raid_id = 1").run();
      },
    });

    assert.equal(await f.settlement.recountBench(1, "m1", AFTER_DEADLINE), false, "a newer upload invalidates the recount");
    assert.equal(await f.settlement.recountBench(1, "m1", AFTER_DEADLINE), true, "a fresh recount uses the new generation");
  } finally {
    f.database.close();
  }
});

test("bench snapshot guard stays within D1 bind limits with many bench marks", async () => {
  const ctx = await openRaceFixture();
  const { f, records, attendance } = ctx;

  try {
    const device = await ctx.seedFortyMinutes();

    for (let index = 1; index <= 60; index++) {
      const id = `bench-${index}`;

      f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'member', '[]', '2026-01-01T00:00:00Z')").run(id, id);
      assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: id, fromMinute: 0, toMinute: 30, now: UPLOAD })).outcome, "marked");
    }

    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.equal(attendance().length, 61);
    await f.data.storeEvents(device, INSTALL_ONE, [
      { ...roster(200, 2_400, [NAMES.m3]), raid_id: 1 },
    ], UPLOAD);
    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "busy");
    assert.equal(attendance().length, 62);
    assert.ok(ctx.maxBinds() <= MAX_D1_BINDS, `expected at most ${MAX_D1_BINDS} binds per statement, saw ${ctx.maxBinds()}`);
  } finally {
    f.database.close();
  }
});

test("large raid-rank joiner enrollment stays within D1 bind limits, retries on missed pairs, and is idempotent", async () => {
  const ctx = await openRaceFixture();
  const { f, settlementState } = ctx;

  try {
    await ctx.seedFortyMinutes();
    const initialCount = f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = 1");

    for (let index = 1; index <= 60; index++) {
      const id = `joiner-${index}`;

      f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', '2026-09-18T18:00:00Z')").run(id, id);
    }

    const expectedAdded = 61 * LEDGERS.length;

    ctx.setHooks({
      beforeEnrollmentBatch: async () => {
        f.database.prepare("UPDATE qm_accounts SET credit_num = '1', credit_den = '7' WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'm4'").run();
      },
    });

    assert.equal((await f.settle(DEADLINE)).outcome, "retry", "stale ledger revision must refuse joiner enrollment and retry");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = 1"), initialCount, "guard refusal writes no joiner rows");
    assert.deepEqual(settlementState(), {
      state: "collecting",
      upload_generation: 1,
      late_read_generation: 0,
      lease_token: null,
      commit_token: null,
    });
    assert.deepEqual(await f.settlement.dueRaids(DEADLINE), [1]);

    ctx.setHooks({
      afterEnrollmentBatch: async () => {
        f.database.prepare("DELETE FROM qm_accounts WHERE season_id = 1 AND ledger = 'offspec' AND member_id = 'joiner-60'").run();
      },
    });

    assert.equal((await f.settle(DEADLINE)).outcome, "retry", "a single missing ledger/member pair must force retry");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = 1"), initialCount + expectedAdded - 1);
    assert.equal(settlementState()?.["state"], "collecting");
    assert.deepEqual(await f.settlement.dueRaids(DEADLINE), [1]);

    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled", "retry inserts the missed pair and settles the raid");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = 1"), initialCount + expectedAdded);
    assert.equal(
      f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = 1 AND (member_id = 'm5' OR member_id LIKE 'joiner-%') AND credit_num = '0' AND credit_den = '1'"),
      expectedAdded,
      "each joiner gets one zero-credit account in each ledger",
    );
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = 1 AND ledger = 'offspec' AND member_id = 'joiner-60'"), 1);
    assert.deepEqual(await f.settlement.dueRaids(AFTER_DEADLINE), []);

    const settledAccounts = f.accounts();

    assert.equal((await f.settle(LATE_SETTLE)).outcome, "busy", "re-running after settlement makes no extra changes");
    assert.deepEqual(f.accounts(), settledAccounts, "settled accounts stay identical without duplicates");
    assert.ok(ctx.maxBinds() <= MAX_D1_BINDS, `expected at most ${MAX_D1_BINDS} binds per statement, saw ${ctx.maxBinds()}`);
  } finally {
    f.database.close();
  }
});

test("joiner enrollment checks exact season ledger member pairs and keeps a stolen lease", async () => {
  const ctx = await openRaceFixture();
  const { f, settlementState } = ctx;

  try {
    await ctx.seedFortyMinutes();

    const seasonAccounts = (seasonId: number) =>
      f.rows("SELECT ledger, member_id, turn FROM qm_accounts WHERE season_id = ? ORDER BY ledger, member_id", seasonId);

    const nextTurn = (ledger: string) =>
      Number(f.rows("SELECT MAX(turn) AS turn FROM qm_accounts WHERE season_id = 1 AND ledger = ?", ledger)[0]?.["turn"]) + 1;

    for (const ledger of LEDGERS) {
      f.database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, turn) VALUES (1, ?, 'm5', ?)").run(ledger, nextTurn(ledger));
    }

    f.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (2, 'Closed', 'closed', 'other', 'gm', '2026-08-01T00:00:00Z')").run();

    const partial = [
      { id: "pair-a", present: ["ordinary", "prized"], missing: "offspec" },
      { id: "pair-b", present: ["prized", "offspec"], missing: "ordinary" },
      { id: "pair-c", present: ["ordinary", "offspec"], missing: "prized" },
    ] as const;

    for (const entry of partial) {
      f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', '2026-09-18T18:00:00Z')").run(entry.id, entry.id);

      for (const ledger of entry.present) {
        f.database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, turn) VALUES (1, ?, ?, ?)").run(ledger, entry.id, nextTurn(ledger));
      }

      f.database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, turn) VALUES (2, ?, ?, 1)").run(entry.missing, entry.id);
    }

    const seasonOneBefore = seasonAccounts(1);
    const seasonTwoBefore = seasonAccounts(2);

    ctx.setHooks({
      beforeEnrollmentBatch: async () => {
        f.database.prepare("UPDATE addon_raid_settlements SET lease_token = 'other-lease', lease_until = '2026-09-19T05:00:00.000Z' WHERE raid_id = 1").run();
      },
    });

    assert.equal((await f.settle(DEADLINE)).outcome, "retry", "the worker that lost its lease cannot finish enrollment");
    assert.equal(settlementState()?.["state"], "collecting");
    assert.equal(settlementState()?.["lease_token"], "other-lease", "stolen lease must remain intact");
    assert.deepEqual(seasonAccounts(1), seasonOneBefore);
    assert.deepEqual(seasonAccounts(2), seasonTwoBefore);

    const numericId = "00123456789012345678";

    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', '2026-09-18T18:30:00Z')").run(numericId, numericId);

    const afterLease = "2026-09-19T06:00:00.000Z";

    ctx.setHooks({
      afterEnrollmentBatch: async () => {
        assert.ok(settlementState()?.["lease_token"]);
        const removed = f.database.prepare("DELETE FROM qm_accounts WHERE season_id = 1 AND ledger = 'offspec' AND member_id = 'pair-a'").run();

        assert.equal(removed.changes, 1);
      },
    });

    assert.equal((await f.settle(afterLease)).outcome, "retry", "the same pair in a closed season cannot replace the missing account");
    assert.equal(settlementState()?.["state"], "collecting");
    assert.equal(settlementState()?.["lease_token"], null);
    assert.equal(seasonAccounts(1).length, seasonOneBefore.length + partial.length + LEDGERS.length - 1);
    assert.deepEqual(seasonAccounts(2), seasonTwoBefore);

    assert.equal((await f.settle(afterLease)).outcome, "settled");
    assert.equal(seasonAccounts(1).length, seasonOneBefore.length + partial.length + LEDGERS.length);

    for (const entry of partial) {
      assert.equal(f.rows("SELECT 1 FROM qm_accounts WHERE season_id = 1 AND ledger = ? AND member_id = ?", entry.missing, entry.id).length, 1);
    }

    assert.equal(f.rows("SELECT ledger FROM qm_accounts WHERE season_id = 1 AND member_id = ? ORDER BY ledger", numericId).length, LEDGERS.length);
    assert.deepEqual(seasonAccounts(2), seasonTwoBefore, "closed season must not change");
    assert.ok(ctx.maxBinds() <= MAX_D1_BINDS, `expected at most ${MAX_D1_BINDS} binds per statement, saw ${ctx.maxBinds()}`);
  } finally {
    f.database.close();
  }
});

test("recountBench preserves manual rows, removes stale addon-only bench rows, and refuses non-eligible raids", async () => {
  const ctx = await openRaceFixture();
  const { f, attendance } = ctx;

  try {
    await ctx.seedFortyMinutes();
    assert.equal(await f.settlement.recountBench(1, "m1", UPLOAD), false, "collecting raid is not recounted");
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");

    const insertRow = f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (1, ?, ?, ?, ?, 'officer', ?, ?)");

    insertRow.run("m2", 2, "present", 15, UPLOAD, "officer");
    insertRow.run("m3", null, "reserve_unused", 30, UPLOAD, "addon");
    insertRow.run("m4", null, "reserve_unused", 30, UPLOAD, "officer");

    assert.equal(await f.settlement.recountBench(1, "m2", DEADLINE), true, "manual row recount stays valid");
    assert.equal(await f.settlement.recountBench(1, "m3", DEADLINE), true, "stale addon-only bench row recounts");
    assert.equal(await f.settlement.recountBench(1, "m4", DEADLINE), true, "manual reserve_unused row recounts cleanly");
    assert.deepEqual(attendance(), [
      { member_id: "m1", status: "left_early", minutes: 40, source: "addon" },
      { member_id: "m2", status: "present", minutes: 15, source: "officer" },
      { member_id: "m4", status: "reserve_unused", minutes: 30, source: "officer" },
    ]);

    f.database.prepare("UPDATE raids SET is_optional = 1 WHERE id = 1").run();
    assert.equal(await f.settlement.recountBench(1, "m1", DEADLINE), false, "optional raid is not recounted");
    f.database.prepare("UPDATE raids SET is_optional = 0, status = 'cancelled' WHERE id = 1").run();
    assert.equal(await f.settlement.recountBench(1, "m1", DEADLINE), false, "cancelled raid is not recounted");

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-20T17:00:00Z', '2026-09-20T19:00:00Z', 'No roster', 10, 'done')").run();
    f.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, settled_at, updated_at, upload_generation, late_read_generation) VALUES (2, 'settled', ?, ?, ?, 2, 1)").run(UPLOAD, DEADLINE, DEADLINE);
    assert.equal(await f.settlement.recountBench(2, "m1", DEADLINE), false, "settled raid without roster officer is not recounted");
  } finally {
    f.database.close();
  }
});

test("late settlement keeps generation unread when an upload arrives during lateReports and advances cancelled or rosterless raids", async () => {
  const ctx = await openRaceFixture();
  const { f, attendance, settlementState } = ctx;

  try {
    const device = await ctx.seedFortyMinutes();

    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    await f.data.storeEvents(device, INSTALL_ONE, [{ ...roster(200, 2_400, [NAMES.m3]), raid_id: 1 }], UPLOAD);

    ctx.setHooks({
      duringLateReports: async () => {
        await f.data.storeEvents(device, INSTALL_ONE, [{ ...roster(201, 2_700, [NAMES.m4]), raid_id: 1 }], UPLOAD);
      },
    });

    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "busy");
    assert.equal(settlementState()?.["upload_generation"], 3);
    assert.equal(settlementState()?.["late_read_generation"], 1, "upload during lateReports must not be marked read early");
    assert.deepEqual(attendance(), [{ member_id: "m1", status: "left_early", minutes: 40, source: "addon" }]);

    assert.equal((await f.settle(LATE_SETTLE)).outcome, "busy");
    assert.equal(settlementState()?.["late_read_generation"], 3);
    assert.deepEqual(attendance().map(row => row["member_id"]), ["m1", "m3", "m4"]);

    const beforeCancel = attendance();

    f.database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();
    f.database.prepare("UPDATE addon_raid_settlements SET upload_generation = 4 WHERE raid_id = 1").run();
    assert.equal((await f.settle(LATE_SETTLE)).outcome, "busy");
    assert.equal(settlementState()?.["late_read_generation"], 4, "cancelled settled raid advances late_read_generation");
    assert.deepEqual(attendance(), beforeCancel, "cancelled settled raid keeps existing attendance");

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-20T17:00:00Z', '2026-09-20T19:00:00Z', 'No roster', 10, 'done')").run();
    f.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, settled_at, updated_at, upload_generation, late_read_generation) VALUES (2, 'settled', ?, ?, ?, 2, 1)").run(UPLOAD, DEADLINE, DEADLINE);
    assert.equal((await f.settlement.settle(2, LATE_SETTLE, { officers: null, raid: null })).outcome, "busy");
    assert.equal(settlementState(2)?.["late_read_generation"], 2, "rosterless settled raid advances late_read_generation");
    assert.deepEqual(attendance(2), []);
  } finally {
    f.database.close();
  }
});

for (const change of ["cancelled", "optional"]) {
  test(`initial settlement retries when the raid becomes ${change} before close and keeps only manual attendance`, async () => {
    const ctx = await openRaceFixture();
    const { f, attendance, settlementState } = ctx;

    try {
      await ctx.seedAward();
      f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (1, 'm2', 2, 'present', 15, 'officer', ?, 'officer')").run(UPLOAD);
      ctx.setHooks({
        beforeCloseBatch: async () => {
          assert.equal(attendance().length, 2);
          const update = change === "cancelled" ? "status = 'cancelled'" : "is_optional = 1";

          f.database.prepare(`UPDATE raids SET ${update} WHERE id = 1`).run();
        },
      });
      assert.equal((await f.settle(DEADLINE)).outcome, "retry");
      assert.equal(settlementState()?.["state"], "collecting");
      assert.deepEqual(await f.settlement.dueRaids(AFTER_DEADLINE), [1]);
      const booked = f.awardStates();
      const revision = f.revision();

      assert.equal(booked.length, 1);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id = 'addon-loot-summary:1'"), 0);
      ctx.setHooks({
        beforeCloseBatch: async () => {
          f.database.prepare("UPDATE addon_raid_settlements SET lease_token = 'next-worker', lease_until = ? WHERE raid_id = 1").run(LATE_SETTLE);
        },
      });
      assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "retry");
      assert.equal(settlementState()?.["lease_token"], "next-worker");
      assert.equal(attendance().length, 2);
      assert.equal((await f.settle(LATE_SETTLE)).outcome, "settled");
      assert.deepEqual(f.awardStates(), booked);
      assert.equal(f.revision(), revision);
      assert.equal(settlementState()?.["commit_token"], null);
      assert.deepEqual(attendance(), [{ member_id: "m2", status: "present", minutes: 15, source: "officer" }]);
    } finally {
      f.database.close();
    }
  });
}

test("single-member recount clears obsolete addon attendance after a recovered roster removes minutes", async () => {
  const ctx = await openRaceFixture();
  const { f, records, removeBench, attendance, settlementState } = ctx;

  try {
    const shortOffset = 2 * 86_400;
    const shortUpload = "2026-09-20T17:15:00.000Z";
    const shortDeadline = "2026-09-20T23:10:00.000Z";
    const shortAfter = "2026-09-21T00:00:00.000Z";

    f.database.prepare("UPDATE raids SET title = 'Hyjal' WHERE id = 1").run();
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done', 'Hyjal')").run();
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (3, '2026-09-20T17:00:00Z', '2026-09-20T17:10:00Z', 'Short raid', 10, 'done', 'Short')").run();
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (4, '2026-09-20T17:00:00Z', '2026-09-20T17:10:00Z', 'Short raid', 10, 'done', 'Short')").run();

    const officer = await f.device("officer");

    const stored = await f.data.storeEvents(officer, INSTALL_ONE, [
      { ...roster(1, 0, [NAMES.m1, NAMES.m3, NAMES.m4]), raid_id: 1, package_id: "p1-1" },
      { ...roster(2, 600, [NAMES.m2, NAMES.m3, NAMES.m5]), raid_id: 1, package_id: "p1-1" },
      roster(3, 30, [NAMES.m3]),
      roster(4, 630, [NAMES.m3]),
    ], UPLOAD);

    assert.equal(stored.ambiguous, 2);
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: DEADLINE })).outcome, "marked");
    assert.equal(await f.settlement.recountBench(1, "m1", DEADLINE), true);
    f.database.prepare("UPDATE attendance SET source = 'officer' WHERE raid_id = 1 AND member_id IN ('m4', 'm5')").run();
    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m4", fromMinute: 40, toMinute: 70, now: DEADLINE })).outcome, "marked");

    assert.deepEqual(attendance(1), [
      { member_id: "m1", status: "left_early", minutes: 35, source: "addon" },
      { member_id: "m2", status: "late", minutes: 5, source: "addon" },
      { member_id: "m3", status: "left_early", minutes: 10, source: "addon" },
      { member_id: "m4", status: "left_early", minutes: 5, source: "officer" },
      { member_id: "m5", status: "late", minutes: 5, source: "officer" },
    ]);

    assert.deepEqual(
      await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: [3, 4], raidId: 1, actorId: "officer", now: AFTER_DEADLINE }),
      { outcome: "ok", moved: 2, raidId: 1 },
    );

    assert.equal(await f.settlement.recountBench(1, "m2", AFTER_DEADLINE), true);
    assert.deepEqual(attendance(1), [
      { member_id: "m1", status: "left_early", minutes: 35, source: "addon" },
      { member_id: "m3", status: "left_early", minutes: 10, source: "addon" },
      { member_id: "m4", status: "left_early", minutes: 5, source: "officer" },
      { member_id: "m5", status: "late", minutes: 5, source: "officer" },
    ], "recountBench must delete obsolete late addon attendance without modifying other members");
    assert.equal(settlementState(1)?.["late_read_generation"], 1);

    const removedAddon = await removeBench(1, "m1", AFTER_DEADLINE);

    assert.ok(removedAddon.outcome === "removed");
    assert.equal(removedAddon.recounted, true);
    assert.deepEqual(attendance(1), [
      { member_id: "m3", status: "left_early", minutes: 10, source: "addon" },
      { member_id: "m4", status: "left_early", minutes: 5, source: "officer" },
      { member_id: "m5", status: "late", minutes: 5, source: "officer" },
    ], "removeBenchWithRecount must delete obsolete left_early addon attendance");

    const removedManual = await removeBench(1, "m4", AFTER_DEADLINE);

    assert.ok(removedManual.outcome === "removed");
    assert.equal(removedManual.recounted, true);
    assert.equal(await f.settlement.recountBench(1, "m5", AFTER_DEADLINE), true);
    assert.deepEqual(attendance(1), [
      { member_id: "m3", status: "left_early", minutes: 10, source: "addon" },
      { member_id: "m4", status: "left_early", minutes: 5, source: "officer" },
      { member_id: "m5", status: "late", minutes: 5, source: "officer" },
    ], "single-member recounts must keep manual left_early and late rows");

    assert.deepEqual(await f.settlement.dueRaids(AFTER_DEADLINE), [1]);
    assert.equal((await f.settle(LATE_SETTLE)).outcome, "busy");
    assert.equal(settlementState(1)?.["late_read_generation"], 2);
    assert.deepEqual(attendance(1), [
      { member_id: "m3", status: "left_early", minutes: 11, source: "addon" },
      { member_id: "m4", status: "left_early", minutes: 5, source: "officer" },
      { member_id: "m5", status: "late", minutes: 5, source: "officer" },
    ]);

    const shortStored = await f.data.storeEvents(officer, INSTALL_ONE, [
      { ...roster(5, shortOffset, [NAMES.m1, NAMES.m3, NAMES.m4]), raid_id: 3, package_id: "p3-1" },
      roster(6, shortOffset + 30, [NAMES.m3]),
    ], shortUpload);

    assert.equal(shortStored.ambiguous, 1);
    assert.equal((await f.settlement.settle(3, shortDeadline, { officers: null, raid: null })).outcome, "settled");
    f.database.prepare("UPDATE attendance SET source = 'officer' WHERE raid_id = 3 AND member_id = 'm4'").run();
    assert.deepEqual(attendance(3), [
      { member_id: "m1", status: "present", minutes: 5, source: "addon" },
      { member_id: "m3", status: "present", minutes: 5, source: "addon" },
      { member_id: "m4", status: "present", minutes: 5, source: "officer" },
    ]);

    assert.deepEqual(
      await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: [6], raidId: 3, actorId: "officer", now: shortAfter }),
      { outcome: "ok", moved: 1, raidId: 3 },
    );
    assert.equal(await f.settlement.recountBench(3, "m1", shortAfter), true);
    assert.equal(await f.settlement.recountBench(3, "m4", shortAfter), true);
    assert.deepEqual(attendance(3), [
      { member_id: "m3", status: "present", minutes: 5, source: "addon" },
      { member_id: "m4", status: "present", minutes: 5, source: "officer" },
    ], "recountBench must delete obsolete present addon attendance while keeping manual present rows");
  } finally {
    f.database.close();
  }
});

test("single-member recount keeps guards when deleting obsolete addon attendance and handles revoked officer rosters", async () => {
  const ctx = await openRaceFixture();
  const { f, records, peerSettlement, attendance, settlementState } = ctx;

  try {
    f.database.prepare("UPDATE raids SET title = 'Hyjal' WHERE id = 1").run();
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done', 'Hyjal')").run();

    const officer = await f.device("officer");
    const standin = await f.device("standin");

    await f.data.storeEvents(officer, INSTALL_ONE, [
      { ...roster(1, 0, [NAMES.m1, NAMES.m3]), raid_id: 1, package_id: "p1-1" },
      { ...roster(2, 600, [NAMES.m2, NAMES.m3]), raid_id: 1, package_id: "p1-1" },
      roster(3, 30, [NAMES.m3]),
      roster(4, 630, [NAMES.m3]),
    ], UPLOAD);
    await f.data.storeEvents(standin, INSTALL_TWO, [
      { ...roster(1, 1_800, [NAMES.m5]), raid_id: 1, package_id: "p1-1" },
    ], UPLOAD);
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.deepEqual(
      await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: [3, 4], raidId: 1, actorId: "officer", now: AFTER_DEADLINE }),
      { outcome: "ok", moved: 2, raidId: 1 },
    );

    ctx.setHooks({
      afterBenchRead: async () => {
        assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: AFTER_DEADLINE })).outcome, "marked");
      },
    });
    assert.equal(await f.settlement.recountBench(1, "m1", AFTER_DEADLINE), false);
    assert.equal(attendance().find(row => row["member_id"] === "m1")?.["minutes"], 5, "bench mark change blocks deleting m1");

    ctx.setHooks({
      afterBenchRead: async () => {
        await f.data.storeEvents(officer, INSTALL_ONE, [
          { ...roster(20, 1_200, [NAMES.m2]), raid_id: 1, package_id: "p1-1" },
        ], UPLOAD);
        await peerSettlement.settle(1, AFTER_DEADLINE, { officers: null, raid: null });
      },
    });
    assert.equal(await f.settlement.recountBench(1, "m2", AFTER_DEADLINE), false);
    assert.deepEqual(attendance().find(row => row["member_id"] === "m2"), { member_id: "m2", status: "late", minutes: 5, source: "addon" }, "newer upload generation blocks stale deletion");

    assert.equal(await f.data.revokeDevices("standin", LATE_SETTLE), 1);
    assert.deepEqual(await f.settlement.dueRaids(LATE_SETTLE), []);

    ctx.setHooks({
      afterBenchRead: async () => {
        f.database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();
      },
    });
    assert.equal(await f.settlement.recountBench(1, "m5", LATE_SETTLE), false);
    assert.equal(attendance().find(row => row["member_id"] === "m5")?.["minutes"], 5, "cancelled raid blocks deletion");
    f.database.prepare("UPDATE raids SET status = 'done' WHERE id = 1").run();

    ctx.setHooks({
      afterBenchRead: async () => {
        f.database.prepare("UPDATE raids SET is_optional = 1 WHERE id = 1").run();
      },
    });
    assert.equal(await f.settlement.recountBench(1, "m5", LATE_SETTLE), false);
    assert.equal(attendance().find(row => row["member_id"] === "m5")?.["minutes"], 5, "optional raid blocks deletion");
    f.database.prepare("UPDATE raids SET is_optional = 0 WHERE id = 1").run();

    ctx.setHooks({
      afterBenchRead: async () => {
        f.database.prepare("UPDATE addon_raid_settlements SET state = 'collecting', lease_token = 'active-lease', lease_until = '2026-09-19T05:00:00.000Z' WHERE raid_id = 1").run();
      },
    });
    assert.equal(await f.settlement.recountBench(1, "m5", LATE_SETTLE), false);
    assert.equal(settlementState()?.["lease_token"], "active-lease");
    assert.equal(attendance().find(row => row["member_id"] === "m5")?.["minutes"], 5, "leased collecting raid blocks deletion");
    f.database.prepare("UPDATE addon_raid_settlements SET state = 'settled', lease_token = NULL, lease_until = NULL WHERE raid_id = 1").run();

    assert.equal(await f.settlement.recountBench(1, "m5", LATE_SETTLE), true);
    assert.equal(attendance().find(row => row["member_id"] === "m5"), undefined, "revoked officer roster row is deleted on recount");
  } finally {
    f.database.close();
  }
});

test("a departure or character archive cannot erase recorded online time during recount or late settlement", async () => {
  const ctx = await openRaceFixture();
  const { f, attendance, records } = ctx;

  try {
    const officer = await ctx.seedFortyMinutes([], [NAMES.m1, NAMES.m2]);

    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    const before = attendance();

    assert.equal(before.length, 2);
    f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(AFTER_DEADLINE);
    f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 2").run(AFTER_DEADLINE);
    assert.equal(await f.settlement.recountBench(1, "m1", AFTER_DEADLINE), false);
    assert.equal(await f.settlement.recountBench(1, "m2", AFTER_DEADLINE), false);
    assert.deepEqual(attendance(), before);

    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m2", fromMinute: 60, toMinute: 70, now: AFTER_DEADLINE })).outcome, "marked");
    await f.data.storeEvents(officer, INSTALL_ONE, [{ ...roster(200, 2_400, [NAMES.m3]), raid_id: 1 }], UPLOAD);
    assert.equal((await f.settle(LATE_SETTLE)).outcome, "busy");
    assert.deepEqual(attendance().slice(0, 2), before);
    assert.equal(attendance().length, 3);
    const removed = await ctx.removeBench(1, "m2", LATE_SETTLE);

    assert.ok(removed.outcome === "removed");
    assert.equal(removed.recounted, false);
    assert.deepEqual(attendance().slice(0, 2), before);
  } finally {
    f.database.close();
  }
});

for (const path of ["recount", "late settlement"] as const) {
  for (const timing of ["before planning", "before commit"] as const) {
    test(`${path} preserves both characters' online minutes when the shorter-played character is archived ${timing}`, async () => {
      const ctx = await openRaceFixture();
      const { f, records } = ctx;

      try {
        const officer = await ctx.seedFortyMinutes(Array.from({ length: 4 }, (_, i) => roster(9 + i, 2_400 + i * 300, [ALT_OF_M1])));

        assert.equal((await f.settle(DEADLINE)).outcome, "settled");
        const history = () => f.rows("SELECT * FROM attendance WHERE raid_id = 1 AND member_id = 'm1'");
        const before = history();

        assert.equal(before[0]?.minutes, 60);
        assert.equal(before[0]?.character_id, 1);
        assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m1", fromMinute: 70, toMinute: 80, now: AFTER_DEADLINE })).outcome, "marked");

        const archive = async () => {
          f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 9").run(AFTER_DEADLINE);
        };

        if (timing === "before planning") await archive();
        else ctx.setHooks(path === "recount" ? { afterBenchRead: archive } : { beforeAttendanceBatch: archive });

        if (path === "recount") {
          assert.equal(await f.settlement.recountBench(1, "m1", AFTER_DEADLINE), false);
        } else {
          await f.data.storeEvents(officer, INSTALL_ONE, [{ ...roster(200, 3_600, [NAMES.m3]), raid_id: 1 }], UPLOAD);
          assert.equal((await f.settle(LATE_SETTLE)).outcome, "busy");
          assert.equal(ctx.attendance().find(row => row.member_id === "m3")?.minutes, 5);
        }

        assert.deepEqual(history(), before);
      } finally {
        f.database.close();
      }
    });
  }
}

test("archiving a character seen online only after the attendance window still allows a bench recount", async () => {
  const ctx = await openRaceFixture();
  const { f, records } = ctx;

  try {
    f.database.prepare("UPDATE raids SET ends_at = '2026-09-18T19:30:00Z' WHERE id = 1").run();
    await ctx.seedFortyMinutes([roster(9, 7_200, [ALT_OF_M1])], [NAMES.m1, ALT_OF_M1], [ALT_OF_M1]);
    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled");
    f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 9").run(AFTER_DEADLINE);
    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m1", fromMinute: 70, toMinute: 80, now: AFTER_DEADLINE })).outcome, "marked");
    assert.equal(await f.settlement.recountBench(1, "m1", AFTER_DEADLINE), true);
    assert.equal(ctx.attendance()[0]?.minutes, 50);
  } finally {
    f.database.close();
  }
});

test("an ambiguous first name does not block a recount when an unused character is archived", async () => {
  const ctx = await openRaceFixture();
  const { f, records } = ctx;

  try {
    f.database.exec("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role) VALUES (99, 'm2', 'Ash', 'Vale', 'mage', 'frost', 'ranged')");
    const officer = await ctx.seedFortyMinutes([roster(9, 2_400, ["Ash"])]);
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.equal(ctx.attendance()[0]?.minutes, 40);
    f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 9").run(AFTER_DEADLINE);
    assert.equal((await records.markBench(OFFICER, { raidId: 1, memberId: "m1", fromMinute: 70, toMinute: 80, now: AFTER_DEADLINE })).outcome, "marked");
    assert.equal(await f.settlement.recountBench(1, "m1", AFTER_DEADLINE), true);
    assert.equal(ctx.attendance()[0]?.minutes, 50);
    await f.data.storeEvents(officer, INSTALL_ONE, [{ ...roster(200, 3_600, [NAMES.m3]), raid_id: 1 }], UPLOAD);
    assert.equal((await f.settle(LATE_SETTLE)).outcome, "busy");
    assert.deepEqual(ctx.attendance().map(row => row.member_id), ["m1", "m3"]);
  } finally {
    f.database.close();
  }
});
