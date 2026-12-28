import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { LootRecordsStore } from "../src/stores/loot-records-store.ts";
import { authenticateAddonDevice, issueLinkCode, redeemLinkCode, storeAddonEvents } from "../src/domain/addon-sync.ts";
import { recountBench, settle } from "../src/domain/addon-settlement.ts";
import { wrapBenchDb } from "./bench-db-fixture.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { officerRecordsAccess } from "../src/agent-parity-officer.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { chatTool } from "../src/capabilities/chat-tool.ts";
import { markBenchAction } from "../src/capabilities/officer-records.ts";
import type { CommandContext, CommandInput } from "../src/command-context.ts";
import { routeCommand } from "../src/command-routes.ts";
import { BENCH_RECOUNTED, BENCH_REFUSALS, handleLootRecordsCommand } from "../src/loot-records-commands.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, type WithDb, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const GM = "400000000000000001";

const OFFICER = "400000000000000002";

const SECOND_OFFICER = "400000000000000003";

const MEMBER = "400000000000000004";

const BENCH_ONLY = "400000000000000005";

const RAID_START = Date.parse("2026-09-18T17:00:00.000Z") / 1000;

const UPLOAD = "2026-09-18T19:10:00.000Z";

const SETTLE_AT = "2026-09-19T01:00:00.000Z";

const NOW = "2026-09-21T01:00:00.000Z";

const DISCORD_FAILED = "The bot didn't get an answer. Try again in a minute.";

const CHAT_DENIED = JSON.stringify({ error: "Only current officers and the GM can do this. Nothing was changed." });

const DiscordReply = Schema.Struct({
  type: Schema.Literal(4),
  data: Schema.Struct({
    content: Schema.String,
    flags: Schema.Literal(64),
    allowed_mentions: Schema.Struct({ parse: Schema.Tuple([]) }),
  }),
});

type Surface = "discord" | "chat";

const SURFACES: readonly Surface[] = ["discord", "chat"];

function commandContext(db: D1Database, now: string): CommandContext {
  // SAFETY: synthetic CommandEnv supplies only the D1 binding read by handleLootRecordsCommand.
  const env = { DB: db } as WithDb<CommandContext["env"]>;

  return {
    env,
    context: { waitUntil: () => {} },
    transport: withDiscordGlobalLimit(() => Promise.reject(new Error("unexpected transport call")), createDiscordGlobalLimit()),
    now,
  };
}

async function openWorld() {
  const { database, d1 } = openMigratedDatabase();
  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, ?, ?, ?, ?, ?, ?)");

  insertMember.run(GM, "Leader", "gm", "[]", "2026-01-01T00:00:00.000Z", 0, null);
  insertMember.run(OFFICER, "StandIn", "officer", "[]", "2026-01-01T00:00:00.000Z", 0, null);
  insertMember.run(SECOND_OFFICER, "OtherOfficer", "officer", "[]", "2026-01-01T00:00:00.000Z", 0, null);
  insertMember.run(MEMBER, "Tess", "raider", "[]", "2026-01-01T00:00:00.000Z", 0, null);
  insertMember.run(BENCH_ONLY, "Bram", "raider", "[]", "2026-01-01T00:00:00.000Z", 0, null);

  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Tess', 'Thorn', 'mage', '', 'ranged', 1)").run(MEMBER);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, ?, 'Bram', 'Vale', 'warrior', '', 'melee', 1)").run(BENCH_ONLY);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (3, ?, 'Stand', 'In', 'priest', '', 'healer', 1)").run(OFFICER);

  const insertRaid = database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, ?, 10, ?)");

  insertRaid.run(1, "2026-09-18T17:00:00.000Z", "2026-09-18T19:00:00.000Z", "Settled", "done");
  insertRaid.run(2, "2026-09-19T17:00:00.000Z", "2026-09-19T19:00:00.000Z", "Unsettled", "done");

  const issued = await run(d1, issueLinkCode(OFFICER, UPLOAD));

  if (issued.outcome !== "ok") assert.fail("expected link code");
  const redeemed = await run(d1, redeemLinkCode(issued.code, "Synthetic PC", UPLOAD));

  if (redeemed.outcome !== "ok") assert.fail("expected redeem token");
  const authenticated = await run(d1, authenticateAddonDevice(redeemed.token));

  if (authenticated.outcome !== "ok") assert.fail("expected authenticated device");

  const events = Array.from({ length: 8 }, (_, index) => ({
    seq: (index + 1) * 10,
    kind: "roster",
    at: RAID_START + index * 300,
    members: [{ name: "Tess Thorn", class: "MAGE", online: true, zone: "Settled" }],
  }));

  await run(d1, storeAddonEvents(authenticated.device, "install-recovery-0123", events, UPLOAD));

  for (;;) {
    const settled = await run(d1, settle(1, SETTLE_AT, { officers: "500000000000000001", raid: "500000000000000002" }));

    if (settled.outcome !== "more") break;
  }

  assert.equal(database.prepare("SELECT state FROM addon_raid_settlements WHERE raid_id = 1").get()?.["state"], "settled");

  const snapshot = () => ({
    marks: database.prepare("SELECT raid_id, member_id, from_minute, to_minute, recorded_by, recorded_at FROM raid_bench_marks ORDER BY raid_id, member_id").all().map(row => ({ ...row })),
    attendance: database.prepare("SELECT raid_id, member_id, status, minutes, source FROM attendance ORDER BY raid_id, member_id").all().map(row => ({ ...row })),
    revision: Number(database.prepare("SELECT revision FROM loot_board_revision WHERE id = 1").get()?.["revision"]),
  });

  const runRemove = async (surface: Surface, actorId: string, raidId: number, memberId: string, db: D1Database = d1, now = NOW): Promise<string> => {
    if (surface === "discord") {
      const input: CommandInput = {
        id: "810000000000000001",
        actorId,
        token: "synthetic-token",
        channelId: "810000000000000002",
        guildId: "210000000000000001",
        name: "officer",
        path: ["officer", "raid", "bench"],
        values: new Map<string, string | number | boolean>([["raid", String(raidId)], ["member", memberId], ["remove", true]]),
        users: {},
      };

      const routed = await run(db, routeCommand(input, now));
      const response = await run(db, handleLootRecordsCommand(routed, commandContext(db, now)));

      assert.ok(response !== null);

      return Schema.decodeUnknownSync(DiscordReply)(await response.json()).data.content;
    }

    return runPure(effectTools(db, chatTool(markBenchAction, (officerRecordsAccess({ requester: actorId, requestId: "req-recovery", now })).bench)
      ).run(JSON.stringify({ raid: raidId, memberId, remove: true }), { id: "call-recovery" }));
  };

  const markSettled = async (raidId: number, memberId: string, fromMinute: number, toMinute: number, recordedBy = OFFICER, at = NOW) => {
    const saved = await run(d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: recordedBy }, { raidId, memberId, fromMinute, toMinute, now: at })));

    assert.equal(saved.outcome, "marked");
    await run(d1, recountBench(raidId, memberId, at));
  };

  return {
    database,
    d1,
    snapshot,
    runRemove,
    markSettled,
    close: () => database.close(),
  };
}

for (const surface of SURFACES) {
  async function failed(reply: Promise<string>, cause: Error | RegExp) {
    if (surface === "discord") assert.equal(await reply, DISCORD_FAILED);
    else if (cause instanceof Error) await assert.rejects(reply, error => error === cause);
    else await assert.rejects(reply, cause);
  }

  function removed(reply: string, player: string, recounted: boolean) {
    if (surface === "chat") {
      const result = JSON.parse(reply);
      assert.equal(result.outcome, "removed");
      assert.equal(result.message, recounted ? `Taken off the bench. ${BENCH_RECOUNTED}` : "Taken off the bench.");
    } else {
      assert.equal(reply, `Taken off the bench: ${player}.${recounted ? `\n${BENCH_RECOUNTED}` : ""}`);
    }
  }

  test(`${surface}: recount read failure with LeaseLost leaves bench mark intact so retry clears settled attendance`, async t => {
    const world = await openWorld();
    t.after(world.close);

    await world.markSettled(1, MEMBER, 40, 70);
    await world.markSettled(1, BENCH_ONLY, 0, 30);

    const before = world.snapshot();

    assert.deepEqual(before.attendance, [
      { raid_id: 1, member_id: MEMBER, status: "left_early", minutes: 70, source: "addon" },
      { raid_id: 1, member_id: BENCH_ONLY, status: "reserve_unused", minutes: 30, source: "addon" },
    ]);

    const leaseError = new LeaseLost("recount read lost lease");
    const failing = wrapBenchDb(world.d1, { onRecountRead: () => { throw leaseError; } });

    await failed(world.runRemove(surface, OFFICER, 1, MEMBER, failing.db), leaseError);
    await failed(world.runRemove(surface, OFFICER, 1, BENCH_ONLY, failing.db), leaseError);

    assert.equal(failing.writeStatements(), 0, "failed recount read must perform zero writes");
    assert.deepEqual(world.snapshot(), before, "bench marks and attendance stay unchanged after failed recount read");

    const retryMixed = await world.runRemove(surface, OFFICER, 1, MEMBER);
    const retryOnly = await world.runRemove(surface, OFFICER, 1, BENCH_ONLY);

    removed(retryMixed, "Tess Thorn", true);
    removed(retryOnly, "Bram Vale", true);

    assert.deepEqual(world.snapshot().marks, []);
    assert.deepEqual(world.snapshot().attendance, [
      { raid_id: 1, member_id: MEMBER, status: "left_early", minutes: 40, source: "addon" },
    ]);
  });

  test(`${surface}: mid-batch attendance write failure rolls back bench deletion so retry clears settled attendance`, async t => {
    const world = await openWorld();
    t.after(world.close);

    await world.markSettled(1, MEMBER, 40, 70);
    await world.markSettled(1, BENCH_ONLY, 0, 30);

    const before = world.snapshot();

    world.database.exec(`
      CREATE TEMP TRIGGER fail_attendance_update BEFORE UPDATE ON attendance
      BEGIN SELECT RAISE(ABORT, 'injected attendance update failure'); END;
      CREATE TEMP TRIGGER fail_attendance_delete BEFORE DELETE ON attendance
      BEGIN SELECT RAISE(ABORT, 'injected attendance delete failure'); END;
    `);

    await failed(world.runRemove(surface, OFFICER, 1, MEMBER), /injected attendance update failure/u);
    await failed(world.runRemove(surface, OFFICER, 1, BENCH_ONLY), /injected attendance delete failure/u);

    assert.deepEqual(world.snapshot(), before, "SQLite rollback restores bench marks, attendance, and loot board revision");

    world.database.exec("DROP TRIGGER fail_attendance_update; DROP TRIGGER fail_attendance_delete;");

    const retryMixed = await world.runRemove(surface, OFFICER, 1, MEMBER);
    const retryOnly = await world.runRemove(surface, OFFICER, 1, BENCH_ONLY);

    removed(retryMixed, "Tess Thorn", true);
    removed(retryOnly, "Bram Vale", true);

    assert.deepEqual(world.snapshot().marks, []);
    assert.deepEqual(world.snapshot().attendance, [
      { raid_id: 1, member_id: MEMBER, status: "left_early", minutes: 40, source: "addon" },
    ]);
  });

  test(`${surface}: batch-level LeaseLost leaves state unchanged and retry completes cleanly`, async t => {
    const world = await openWorld();
    t.after(world.close);

    await world.markSettled(1, MEMBER, 40, 70);
    const before = world.snapshot();
    const leaseError = new LeaseLost("batch lease lost");
    const failing = wrapBenchDb(world.d1, { onBatch: () => { throw leaseError; } });

    await failed(world.runRemove(surface, OFFICER, 1, MEMBER, failing.db), leaseError);

    assert.deepEqual(world.snapshot(), before);

    await world.runRemove(surface, OFFICER, 1, MEMBER);
    assert.deepEqual(world.snapshot().marks, []);
    assert.deepEqual(world.snapshot().attendance, [
      { raid_id: 1, member_id: MEMBER, status: "left_early", minutes: 40, source: "addon" },
    ]);
  });

  test(`${surface}: ordinary not_marked and authorization refusals do zero writes and skip blind recount`, async t => {
    const world = await openWorld();
    t.after(world.close);

    const beforeUnmarked = world.snapshot();
    const observed = wrapBenchDb(world.d1);
    const notMarked = await world.runRemove(surface, OFFICER, 1, MEMBER, observed.db);

    assert.equal(notMarked, surface === "chat" ? JSON.stringify({ error: `${BENCH_REFUSALS.not_marked} Nothing was changed.` }) : BENCH_REFUSALS.not_marked);

    assert.equal(observed.writeStatements(), 0);
    assert.equal(observed.batchCalls(), 0);
    assert.equal(observed.recountReads(), 0);
    assert.deepEqual(world.snapshot(), beforeUnmarked);

    await world.markSettled(1, MEMBER, 40, 70);
    const beforeDenied = world.snapshot();
    const deniedObserved = wrapBenchDb(world.d1);
    const denied = await world.runRemove(surface, MEMBER, 1, MEMBER, deniedObserved.db);

    assert.equal(denied, surface === "chat" ? CHAT_DENIED : BENCH_REFUSALS.not_authorized);

    assert.equal(deniedObserved.writeStatements(), 0);
    assert.equal(deniedObserved.batchCalls(), 0);
    assert.equal(deniedObserved.recountReads(), 0);
    assert.deepEqual(world.snapshot(), beforeDenied);

    let demoted = false;

    const demoteBeforeCommit = wrapBenchDb(world.d1, {
      onBatch: () => {
        if (demoted) return;
        demoted = true;
        world.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);
      },
    });

    const raceDenied = await world.runRemove(surface, OFFICER, 1, MEMBER, demoteBeforeCommit.db);

    assert.equal(raceDenied, surface === "chat" ? JSON.stringify({ error: `${BENCH_REFUSALS.not_authorized} Nothing was changed.` }) : BENCH_REFUSALS.not_authorized);

    assert.deepEqual(world.snapshot(), beforeDenied, "demoted officer commit writes nothing");
  });

  test(`${surface}: manual attendance is preserved when removing a bench mark`, async t => {
    const world = await openWorld();
    t.after(world.close);

    world.database.prepare("UPDATE attendance SET source = 'officer', status = 'present', minutes = 120 WHERE raid_id = 1 AND member_id = ?").run(MEMBER);
    world.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (1, ?, 2, 'reserve_unused', 95, ?, ?, 'officer')").run(BENCH_ONLY, OFFICER, UPLOAD);
    await world.markSettled(1, MEMBER, 40, 70);
    await world.markSettled(1, BENCH_ONLY, 0, 30);

    await world.runRemove(surface, OFFICER, 1, MEMBER);
    await world.runRemove(surface, OFFICER, 1, BENCH_ONLY);

    assert.deepEqual(world.snapshot().marks, []);
    assert.deepEqual(world.snapshot().attendance, [
      { raid_id: 1, member_id: MEMBER, status: "present", minutes: 120, source: "officer" },
      { raid_id: 1, member_id: BENCH_ONLY, status: "reserve_unused", minutes: 95, source: "officer" },
    ]);
  });

  test(`${surface}: stale removal does not delete or overwrite a newer bench mark and handles concurrent removal`, async t => {
    const world = await openWorld();
    t.after(world.close);

    await world.markSettled(1, MEMBER, 40, 70, OFFICER, "2026-09-21T01:00:00.000Z");

    let replaced = false;

    const staleReplace = wrapBenchDb(world.d1, {
      onBatch: () => {
        if (replaced) return;
        replaced = true;
        world.database.prepare("UPDATE raid_bench_marks SET from_minute = 40, to_minute = 100, recorded_by = ?, recorded_at = ? WHERE raid_id = 1 AND member_id = ?")
          .run(SECOND_OFFICER, "2026-09-21T02:00:00.000Z", MEMBER);
        world.database.prepare("UPDATE attendance SET minutes = 100 WHERE raid_id = 1 AND member_id = ?").run(MEMBER);
      },
    });

    await failed(world.runRemove(surface, OFFICER, 1, MEMBER, staleReplace.db), /Bench mark changed/u);

    assert.deepEqual(world.snapshot().marks, [{
      raid_id: 1,
      member_id: MEMBER,
      from_minute: 40,
      to_minute: 100,
      recorded_by: SECOND_OFFICER,
      recorded_at: "2026-09-21T02:00:00.000Z",
    }]);
    assert.deepEqual(world.snapshot().attendance, [
      { raid_id: 1, member_id: MEMBER, status: "left_early", minutes: 100, source: "addon" },
    ]);

    let removedConcurrently = false;

    const concurrentRemove = wrapBenchDb(world.d1, {
      onBatch: () => {
        if (removedConcurrently) return;
        removedConcurrently = true;
        world.database.prepare("DELETE FROM raid_bench_marks WHERE raid_id = 1 AND member_id = ?").run(MEMBER);
        world.database.prepare("UPDATE attendance SET minutes = 40 WHERE raid_id = 1 AND member_id = ?").run(MEMBER);
        world.database.exec(`CREATE TRIGGER reject_stale_recount BEFORE UPDATE ON attendance
          BEGIN SELECT RAISE(ABORT, 'The losing removal must not rewrite attendance'); END`);
      },
    });

    const raceNotMarked = await world.runRemove(surface, OFFICER, 1, MEMBER, concurrentRemove.db);

    assert.equal(raceNotMarked, surface === "chat" ? JSON.stringify({ error: `${BENCH_REFUSALS.not_marked} Nothing was changed.` }) : BENCH_REFUSALS.not_marked);

    assert.deepEqual(world.snapshot().marks, []);
    assert.deepEqual(world.snapshot().attendance, [
      { raid_id: 1, member_id: MEMBER, status: "left_early", minutes: 40, source: "addon" },
    ]);
  });

  test(`${surface}: retries safely when raid settlement state changes between prepare and batch`, async t => {
    const world = await openWorld();
    t.after(world.close);

    await world.markSettled(1, MEMBER, 40, 70);

    let bumped = false;

    const bumpGeneration = wrapBenchDb(world.d1, {
      onBatch: () => {
        if (bumped) return;
        bumped = true;
        world.database.prepare("UPDATE addon_raid_settlements SET upload_generation = upload_generation + 1 WHERE raid_id = 1").run();
      },
    });

    const afterBump = await world.runRemove(surface, OFFICER, 1, MEMBER, bumpGeneration.db);

    assert.equal(bumpGeneration.batchCalls(), 2);

    removed(afterBump, "Tess Thorn", true);

    assert.deepEqual(world.snapshot().marks, []);
    assert.deepEqual(world.snapshot().attendance, [
      { raid_id: 1, member_id: MEMBER, status: "left_early", minutes: 40, source: "addon" },
    ]);

    await world.markSettled(1, BENCH_ONLY, 0, 30);
    let cancelled = false;

    const cancelDuringRemove = wrapBenchDb(world.d1, {
      onBatch: () => {
        if (cancelled) return;
        cancelled = true;
        world.database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();
      },
    });

    const afterCancel = await world.runRemove(surface, OFFICER, 1, BENCH_ONLY, cancelDuringRemove.db);

    assert.equal(cancelDuringRemove.batchCalls(), 2);

    removed(afterCancel, "Bram Vale", false);

    assert.deepEqual(world.snapshot().marks, []);
    assert.equal(world.snapshot().attendance.some(row => row["member_id"] === BENCH_ONLY && row["minutes"] === 30), true, "cancelled raid keeps existing attendance");

    await run(world.d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: OFFICER }, { raidId: 2, memberId: MEMBER, fromMinute: 0, toMinute: 60, now: NOW })));
    const unsettledRemoved = await world.runRemove(surface, OFFICER, 2, MEMBER);

    removed(unsettledRemoved, "Tess Thorn", false);
  });
}
