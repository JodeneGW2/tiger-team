import assert from "node:assert/strict";
import { benchRemovalRecount, recountBench } from "../../src/domain/addon-settlement.ts";
import { run } from "../run-effect.ts";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import type { D1Database } from "@tiger/core/d1-types";
import { LootRecordsStore } from "../../src/stores/loot-records-store.ts";
import { creditedRaids } from "../../src/domain/quartermaster.ts";
import { readAddonState } from "../../src/domain/addon-sync.ts";
import { award, DEADLINE, EVERYONE, given, INSTALL_ONE, NAMES, openFixture, RAID_START, roster, SETTLE, UPLOAD } from "./addon-fixture.ts";

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 } as const;

const LATER = "2026-09-20T00:00:00.000Z";

test("an officer records an incident once; its facts never change, it is never deleted, and it gets one resolution", async () => {
  const f = await openFixture();

  try {
    const input = { kind: "correction", raidId: 1, itemName: "Shield", fromMemberId: "m1", toMemberId: "m2", summary: "The Shield went to Birch Vale by mistake after the delivery.", key: "call-1", now: UPLOAD } as const;

    assert.deepEqual(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: "m3" }, input))), { outcome: "not_authorized" }, "a raider records nothing");
    const first = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: "standin" }, input)));
    const again = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: "standin" }, input)));

    assert.equal(first.outcome, "recorded");
    assert.equal(again.outcome, "already_recorded", "a repeat of the same call records once");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 1);
    assert.ok("incident" in first);
    const id = first.incident.id;

    assert.deepEqual({ from: first.incident.fromName, to: first.incident.toName, by: first.incident.recordedBy, source: first.incident.source }, { from: NAMES.m1, to: NAMES.m2, by: "standin", source: "officer" });
    assert.throws(() => f.database.prepare("UPDATE loot_incidents SET summary = 'other' WHERE id = ?").run(id), /append-only|keeps its facts/u, "the facts cannot change");
    assert.throws(() => f.database.prepare("DELETE FROM loot_incidents WHERE id = ?").run(id), /append-only/u, "an incident cannot be deleted");

    assert.deepEqual(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.resolve({ member_id: "m3" }, { id, resolution: "x", now: SETTLE }))), { outcome: "not_authorized" });
    const resolved = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.resolve({ member_id: "officer" }, { id, resolution: "Birch Vale traded it back.", now: SETTLE })));
    const twice = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.resolve({ member_id: "gm" }, { id, resolution: "Other text.", now: DEADLINE })));

    assert.equal(resolved.outcome, "resolved");
    assert.equal(twice.outcome, "already_resolved", "a second resolution is refused");
    assert.ok("incident" in twice);
    assert.deepEqual({ resolution: twice.incident.resolution, by: twice.incident.resolvedBy, at: twice.incident.resolvedAt, summary: twice.incident.summary }, { resolution: "Birch Vale traded it back.", by: "officer", at: SETTLE, summary: input.summary });
    assert.throws(() => f.database.prepare("UPDATE loot_incidents SET resolution = 'other' WHERE id = ?").run(id), /keeps its facts/u, "the resolution cannot change either");

    const recipientIncidents = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: "m2" }, 10)));

    assert.equal(recipientIncidents.status, "ok", "the member who got the item reads it");
    assert.deepEqual(recipientIncidents.incidents.map(incident => incident.id), [id], "the member who got the item reads it");
    assert.deepEqual(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: "m4" }, 10))), { status: "ok", incidents: [] }, "another member has none");
    assert.equal(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.list({ member_id: "m2" }, { open: false, raidId: null, limit: 10 }))), null, "the officer list is for officers");
  } finally {
    f.database.close();
  }
});

test("rule 23: an incident for a physical copy attaches to its own slot key, not the latest copy of the item", async () => {
  const f = await openFixture();

  try {

    const insert = f.database.prepare(`INSERT INTO qm_drops (id, season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, closed_at, result, winner_id, delivered_by, delivered_at, revision, slot_key, item_id)
      VALUES (?, 1, 1, 'One', 'Ring', 0, 'delivered', 'officer', ?, ?, '{}', 'm1', 'officer', ?, 0, ?, 7001)`);

    insert.run(1, UPLOAD, UPLOAD, UPLOAD, "C-1:1");
    insert.run(2, UPLOAD, UPLOAD, UPLOAD, "C-1:2");

    const award = f.database.prepare(`INSERT INTO addon_awards (slot_key, raid_id, ord, item_id, item_name, boss, winner_name, winner_member_id, state, drop_id, settled_at)
      VALUES (?, 1, ?, 7001, 'Ring', 'One', 'Alder Stone', 'm1', 'delivered', ?, ?)`);

    award.run("C-1:1", 1, 1, UPLOAD);
    award.run("C-1:2", 2, 2, UPLOAD);
    const base = { kind: "correction", raidId: 1, itemName: "Ring", fromMemberId: "m1", toMemberId: null, summary: "The first Ring was already owned.", now: UPLOAD } as const;
    const first = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: "officer" }, { ...base, key: "first", slotKey: "C-1:1" })));
    const latest = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: "officer" }, { ...base, key: "latest" })));

    assert.ok("incident" in first && "incident" in latest);
    assert.deepEqual({ slot: first.incident.slotKey, drop: first.incident.dropId }, { slot: "C-1:1", drop: 1 }, "the named copy");
    assert.deepEqual({ slot: latest.incident.slotKey, drop: latest.incident.dropId }, { slot: "C-1:2", drop: 2 }, "without a slot key, the latest copy as before");

    const picked = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: "officer" }, { ...base, itemName: "", raidId: null, key: "picked", slotKey: "C-1:2" })));

    assert.ok("incident" in picked);
    assert.deepEqual({ raid: picked.incident.raidId, item: picked.incident.itemName, slot: picked.incident.slotKey }, { raid: 1, item: "Ring", slot: "C-1:2" });
    assert.equal((await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: "officer" }, { ...base, key: "unknown", slotKey: "C-9:9" })))).outcome, "unknown_copy", "a copy that no award has is refused");
    assert.equal((await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: "officer" }, { ...base, raidId: 2, key: "other-raid", slotKey: "C-1:1" })))).outcome, "unknown_copy", "the copy of another raid is refused");

    const copies = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.recentCopies({ member_id: "officer" }, { raidId: null, limit: 10 })));

    assert.deepEqual(copies?.map(({ slotKey, itemName, winnerName, state }) => [slotKey, itemName, winnerName, state]), [["C-1:2", "Ring", "Alder Stone", "delivered"], ["C-1:1", "Ring", "Alder Stone", "delivered"]]);
    assert.equal(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.recentCopies({ member_id: "m2" }, { raidId: null, limit: 10 }))), null, "the award list is for officers");
  } finally {
    f.database.close();
  }
});

test("must fail: a delivery to another player and an unbooked award write an incident once, in the settlement commit", async () => {
  const f = await openFixture();

  try {
    f.claim("m1", "Shield", "main");
    f.claim("m2", "Shield", "main");
    const night = await f.night();
    const shield = night.decide("ordinary", "main", ["m1", "m2"]);
    const officer = await f.device("officer");

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(3, 2410, NAMES.m4, SHIELD)]);
    await f.settle();
    await f.settle(DEADLINE);
    await f.settle(DEADLINE);

    assert.deepEqual(f.rows("SELECT kind, raid_id, item_name, slot_key, from_member_id, to_member_id, source, recorded_by FROM loot_incidents"), [
      { kind: "wrong_delivery", raid_id: 1, item_name: "Shield", slot_key: SHIELD.slot, from_member_id: shield.winner, to_member_id: "m4", source: "settlement", recorded_by: null },
    ]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0, "the books do not change");
  } finally {
    f.database.close();
  }
});

test("bench time counts from the scheduled start, adds to online minutes once, and credits the raid", async () => {
  const f = await openFixture();

  try {

    assert.deepEqual(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "m1" }, { raidId: 1, memberId: "m3", fromMinute: null, toMinute: null, now: UPLOAD }))), { outcome: "not_authorized" });
    assert.deepEqual(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "officer" }, { raidId: 1, memberId: "m3", fromMinute: 30, toMinute: 121, now: UPLOAD }))), { outcome: "invalid" }, "the bench ends at the window");
    assert.deepEqual(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "officer" }, { raidId: 1, memberId: "m3", fromMinute: 30, toMinute: 30, now: UPLOAD }))), { outcome: "invalid" });

    assert.equal((await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "officer" }, { raidId: 1, memberId: "m3", fromMinute: 20, toMinute: 60, now: UPLOAD })))).outcome, "marked");
    const whole = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "standin" }, { raidId: 1, memberId: "m4", fromMinute: null, toMinute: null, now: UPLOAD })));

    assert.ok("mark" in whole);
    assert.deepEqual({ from: whole.mark.fromMinute, to: whole.mark.toMinute }, { from: 0, to: 120 });
    const officer = await f.device("officer");
    const slots = Array.from({ length: 24 }, (_, slot) => roster(slot + 1, slot * 300, [NAMES.m1, NAMES.m3], slot >= 6 ? [NAMES.m3] : []));

    await f.store(officer, INSTALL_ONE, slots);
    await f.settle();

    assert.deepEqual(f.rows("SELECT member_id, character_id, status, minutes FROM attendance ORDER BY member_id"), [
      { member_id: "m1", character_id: 1, status: "present", minutes: 120 },
      { member_id: "m3", character_id: 3, status: "left_early", minutes: 60 },
      { member_id: "m4", character_id: null, status: "reserve_unused", minutes: 120 },
    ]);
    assert.equal(await run(f.d1, creditedRaids("m3", LATER, { kind: "published" })), 1, "30 online minutes and 40 bench minutes with 10 in common credit the raid");

    f.database.prepare("DELETE FROM attendance WHERE member_id = 'm4'").run();
    assert.equal(await run(f.d1, creditedRaids("m4", LATER, { kind: "published" })), 1);
    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "officer" }, { raidId: 1, memberId: "m4", fromMinute: 0, toMinute: 59, now: UPLOAD })));
    assert.equal(await run(f.d1, creditedRaids("m4", LATER, { kind: "published" })), 0, "59 bench minutes do not credit");
    assert.equal((await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount({ member_id: "officer" }, { raidId: 1, memberId: "m4" }, () => benchRemovalRecount(1, "m4", DEADLINE))))).outcome, "removed");
    assert.deepEqual(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount({ member_id: "officer" }, { raidId: 1, memberId: "m4" }, () => benchRemovalRecount(1, "m4", DEADLINE)))), { outcome: "not_marked" });
  } finally {
    f.database.close();
  }
});

async function onlineForFortyMinutes(f: Awaited<ReturnType<typeof openFixture>>): Promise<void> {
  const officer = await f.device("officer");

  await f.store(officer, INSTALL_ONE, Array.from({ length: 8 }, (_, slot) => roster(slot + 1, slot * 300, [NAMES.m1])));
}

test("a bench mark after the raid is settled recounts the raid time of that member once, and a removal takes it away", async () => {
  const f = await openFixture();

  try {
    const officer = { member_id: "officer" };
    const minutes = () => f.rows("SELECT member_id, status, minutes, source FROM attendance ORDER BY member_id");

    await onlineForFortyMinutes(f);
    await f.settle();
    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench(officer, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: UPLOAD })));
    assert.equal(await run(f.d1, recountBench(1, "m1", UPLOAD)), false, "before the settlement nothing is recounted: the settlement combines the marks itself");
    assert.deepEqual(minutes(), [{ member_id: "m1", status: "left_early", minutes: 40, source: "addon" }]);

    await f.settle(DEADLINE);
    assert.deepEqual(minutes(), [{ member_id: "m1", status: "left_early", minutes: 70, source: "addon" }], "the settlement counted 40 online and 30 bench minutes");
    assert.equal(await run(f.d1, creditedRaids("m1", LATER, { kind: "published" })), 1);

    assert.equal((await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(officer, { raidId: 1, memberId: "m1" }, () => benchRemovalRecount(1, "m1", DEADLINE))))).outcome, "removed");
    assert.equal(await run(f.d1, recountBench(1, "m1", DEADLINE)), true);
    assert.deepEqual(minutes(), [{ member_id: "m1", status: "left_early", minutes: 40, source: "addon" }], "without the mark only the online minutes count");
    assert.equal(await run(f.d1, creditedRaids("m1", LATER, { kind: "published" })), 0, "40 minutes do not credit the raid");

    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench(officer, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: DEADLINE })));
    assert.equal(await run(f.d1, recountBench(1, "m1", DEADLINE)), true);
    assert.equal(f.rows("SELECT minutes FROM attendance WHERE member_id = 'm1'")[0]?.["minutes"], 70, "a late mark of 30 minutes with 40 online minutes qualifies");
    assert.equal(await run(f.d1, creditedRaids("m1", LATER, { kind: "published" })), 1);

    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench(officer, { raidId: 1, memberId: "m1", fromMinute: 30, toMinute: 70, now: DEADLINE })));
    await run(f.d1, recountBench(1, "m1", DEADLINE));
    assert.equal(f.rows("SELECT minutes FROM attendance WHERE member_id = 'm1'")[0]?.["minutes"], 70, "10 minutes in the group and on the bench count once");

    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench(officer, { raidId: 1, memberId: "m4", fromMinute: 0, toMinute: 30, now: DEADLINE })));
    await run(f.d1, recountBench(1, "m4", DEADLINE));
    assert.deepEqual(f.rows("SELECT member_id, status, minutes FROM attendance WHERE member_id = 'm4'"), [{ member_id: "m4", status: "reserve_unused", minutes: 30 }], "a member that was only on the bench gets a row");
    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(officer, { raidId: 1, memberId: "m4" }, () => benchRemovalRecount(1, "m4", DEADLINE))));
    await run(f.d1, recountBench(1, "m4", DEADLINE));
    assert.deepEqual(f.rows("SELECT member_id FROM attendance WHERE member_id = 'm4'"), [], "and loses it when the mark goes");
  } finally {
    f.database.close();
  }
});

test("must fail: a late bench mark changes no manual attendance, award, ledger or loot credit", async () => {
  const f = await openFixture();

  try {

    await onlineForFortyMinutes(f);
    await f.settle(DEADLINE);
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (1, 'm2', 2, 'present', 10, 'officer', ?)").run(UPLOAD);

    const books = () => ({
      accounts: f.accounts(), awards: f.awardStates(), drops: f.count("SELECT COUNT(*) AS n FROM qm_drops"), seasons: f.rows("SELECT id, ledger_revision FROM qm_seasons"),
      credit: f.rows("SELECT * FROM attendance WHERE member_id = 'm2'"),
    });

    const before = books();

    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "officer" }, { raidId: 1, memberId: "m2", fromMinute: 0, toMinute: 120, now: DEADLINE })));
    assert.equal(await run(f.d1, recountBench(1, "m2", DEADLINE)), true, "the recount ran");
    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount({ member_id: "officer" }, { raidId: 1, memberId: "m2" }, () => benchRemovalRecount(1, "m2", DEADLINE))));
    await run(f.d1, recountBench(1, "m2", DEADLINE));

    assert.deepEqual(books(), before, "the manual record of m2 and the books stay as they were");
    assert.equal(f.rows("SELECT source FROM attendance WHERE member_id = 'm2'")[0]?.["source"], "officer");
    assert.equal(await run(f.d1, recountBench(2, "m1", DEADLINE)), false, "a raid with no settlement is left alone");
  } finally {
    f.database.close();
  }
});

test("Data.lua records hold the raid's incidents, every open incident, the corrections and the bench marks", async () => {
  const f = await openFixture();

  try {
    const base = { raidId: 1, itemName: "Shield", fromMemberId: "m1", toMemberId: null, now: UPLOAD } as const;

    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: "officer" }, { ...base, kind: "undelivered", summary: "The winner left before the trade.", key: "a" })));
    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: "officer" }, { ...base, kind: "correction", summary: "Given to the wrong player, traded back.", key: "b" })));
    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: "officer" }, { raidId: 1, memberId: "m2", fromMinute: 0, toMinute: 90, now: UPLOAD })));
    const state = await run(f.d1, readAddonState(null, new Date((RAID_START + 1_800) * 1000).toISOString()));

    assert.deepEqual(state.records.incidents.map(record => ({ kind: record.kind, member: record.member, summary: record.summary, recorded_by: record.recorded_by })), [
      { kind: "undelivered", member: NAMES.m1, summary: "Shield: The winner left before the trade.", recorded_by: "Oak Warden" },
    ]);
    assert.deepEqual(state.records.corrections.map(record => record.kind), ["correction"]);
    assert.deepEqual(state.records.bench_marks.map(mark => ({ member: mark.member, from: mark.from_minute, to: mark.to_minute })), [{ member: NAMES.m2, from: 0, to: 90 }]);

    const outside = await run(f.d1, readAddonState(null, LATER));

    assert.equal(outside.records.incidents.length, 1, "an open incident shows with no raid too");
    assert.deepEqual(outside.records.bench_marks, []);
  } finally {
    f.database.close();
  }
});

test("removeBenchWithRecount commits deletion and recount atomically, rolls back on fault, and guards concurrent changes", async () => {
  const f = await openFixture();

  try {
    const officer = { member_id: "officer" };
    let prepareCalls = 0;

    const prepare = (raidId: number, memberId: string, now = DEADLINE) => () => {
      prepareCalls += 1;

      return Effect.promise(() => run(f.d1, benchRemovalRecount(raidId, memberId, now)));
    };

    const withoutBatchDb: D1Database = { prepare: query => f.d1.prepare(query) };

    await assert.rejects(run(withoutBatchDb, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(officer, { raidId: 1, memberId: "m1" }, prepare(1, "m1")))), /D1 batch is required/u);
    assert.equal(prepareCalls, 0);

    await onlineForFortyMinutes(f);
    await f.settle(DEADLINE);

    assert.deepEqual(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(officer, { raidId: 1, memberId: "m1" }, prepare(1, "m1")))), { outcome: "not_marked" });
    assert.equal(prepareCalls, 0, "ordinary not_marked skips recount preparation");

    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench(officer, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: UPLOAD })));
    await run(f.d1, recountBench(1, "m1", DEADLINE));
    assert.deepEqual(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount({ member_id: "m2" }, { raidId: 1, memberId: "m1" }, prepare(1, "m1")))), { outcome: "not_authorized" });
    assert.equal(prepareCalls, 0, "authorization refusal skips recount preparation");

    f.database.exec("CREATE TEMP TRIGGER fail_update BEFORE UPDATE ON attendance BEGIN SELECT RAISE(ABORT, 'boom'); END;");
    await assert.rejects(run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(officer, { raidId: 1, memberId: "m1" }, prepare(1, "m1")))), /boom/u);
    assert.equal((await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.benchMarks(1, "m1")))).length, 1);
    assert.equal(f.rows("SELECT minutes FROM attendance WHERE member_id = 'm1'")[0]?.["minutes"], 70);
    f.database.exec("DROP TRIGGER fail_update;");

    const removed = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(officer, { raidId: 1, memberId: "m1" }, prepare(1, "m1"))));

    assert.ok(removed.outcome === "removed");
    assert.equal(removed.recounted, true);
    assert.deepEqual(await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.benchMarks(1, "m1"))), []);
    assert.equal(f.rows("SELECT minutes FROM attendance WHERE member_id = 'm1'")[0]?.["minutes"], 40);

    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench(officer, { raidId: 1, memberId: "m4", fromMinute: 0, toMinute: 30, now: UPLOAD })));
    await run(f.d1, recountBench(1, "m4", DEADLINE));
    f.database.exec("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON attendance BEGIN SELECT RAISE(ABORT, 'boom-del'); END;");
    await assert.rejects(run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(officer, { raidId: 1, memberId: "m4" }, prepare(1, "m4")))), /boom-del/u);
    assert.equal((await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.benchMarks(1, "m4")))).length, 1);
    assert.deepEqual(f.rows("SELECT status, minutes FROM attendance WHERE member_id = 'm4'"), [{ status: "reserve_unused", minutes: 30 }]);
    f.database.exec("DROP TRIGGER fail_delete;");

    const removedOnly = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(officer, { raidId: 1, memberId: "m4" }, prepare(1, "m4"))));

    assert.ok(removedOnly.outcome === "removed");
    assert.equal(removedOnly.recounted, true);
    assert.deepEqual(f.rows("SELECT member_id FROM attendance WHERE member_id = 'm4'"), []);

    await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.markBench(officer, { raidId: 1, memberId: "m1", fromMinute: 40, toMinute: 70, now: UPLOAD })));
    await run(f.d1, recountBench(1, "m1", DEADLINE));
    await assert.rejects(
      run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(officer, { raidId: 1, memberId: "m1" }, () => Effect.promise(async () => {
        const plan = await run(f.d1, benchRemovalRecount(1, "m1", DEADLINE));

        f.database.prepare("UPDATE raid_bench_marks SET to_minute = 100, recorded_by = 'gm', recorded_at = ? WHERE raid_id = 1 AND member_id = 'm1'").run(DEADLINE);
        f.database.prepare("UPDATE attendance SET minutes = 100 WHERE raid_id = 1 AND member_id = 'm1'").run();

        return plan;
      })))),
      /Bench mark changed/u,
    );
    assert.deepEqual(f.rows("SELECT to_minute, recorded_by FROM raid_bench_marks WHERE raid_id = 1 AND member_id = 'm1'"), [{ to_minute: 100, recorded_by: "gm" }]);
    assert.equal(f.rows("SELECT minutes FROM attendance WHERE member_id = 'm1'")[0]?.["minutes"], 100);

    assert.equal(f.rows("SELECT rowid FROM raid_bench_marks").length, 1);
    await assert.rejects(
      run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(officer, { raidId: 1, memberId: "m1" }, () => Effect.promise(async () => {
        const plan = await run(f.d1, benchRemovalRecount(1, "m1", DEADLINE));

        f.database.prepare("DELETE FROM raid_bench_marks WHERE raid_id = 1 AND member_id = 'm1'").run();
        f.database.prepare("INSERT INTO raid_bench_marks (raid_id, member_id, from_minute, to_minute, recorded_by, recorded_at) VALUES (1, 'm1', 40, 100, 'gm', ?)").run(DEADLINE);

        return plan;
      })))),
      /Bench mark changed/u,
    );
    assert.equal((await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.benchMarks(1, "m1")))).length, 1);

    f.database.prepare("UPDATE addon_raid_settlements SET state = 'collecting' WHERE raid_id = 1").run();
    let settledOnce = false;

    const afterSettle = await run(f.d1, Effect.flatMap(LootRecordsStore, store => store.removeBenchWithRecount(officer, { raidId: 1, memberId: "m1" }, () => Effect.promise(async () => {
      const plan = await run(f.d1, benchRemovalRecount(1, "m1", DEADLINE));

      if (!settledOnce) {
        settledOnce = true;
        f.database.prepare("UPDATE addon_raid_settlements SET state = 'settled' WHERE raid_id = 1").run();
      }

      return plan;
    }))));

    assert.ok(afterSettle.outcome === "removed");
    assert.equal(afterSettle.recounted, true);
    assert.equal(f.rows("SELECT minutes FROM attendance WHERE member_id = 'm1'")[0]?.["minutes"], 40);
  } finally {
    f.database.close();
  }
});
