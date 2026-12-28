import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { GearStore } from "../../src/stores/gear-store.ts";
import { run } from "../run-effect.ts";
import { lootRecordStatements } from "../../src/stores/gear-store.ts";
import { award, DEADLINE, given, NAMES, openFixture, roster, INSTALL_ONE, SETTLE, UPLOAD } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 } as const;

const DURING = "2026-09-18T18:00:00.000Z";

const BEFORE_UPLOAD = "2026-09-18T19:05:00.000Z";

const IN_DEADLINE_SECOND = "2026-09-19T01:00:00.500Z";

const JUST_AFTER_DEADLINE = "2026-09-19T01:00:01.000Z";

const AFTER_MARGIN = "2026-09-19T01:10:01.000Z";

const AFTER = "2026-09-19T02:00:00.000Z";

const ACTOR = { member_id: "officer" };

let sequence = 0;

async function night() {
  const f = await openFixture();

  f.database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status, pulls) VALUES (1, 'One', 1, 'killed', 1)").run();
  f.claim("m1", "Shield", "main");
  f.claim("m2", "Shield", "main");
  const shield = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
  const winner = shield.winner;
  const loser = winner === "m1" ? "m2" : "m1";
  const officer = await f.device("officer");
  const events = [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(3, 2410, NAMES[winner], SHIELD)];

  const manual = (memberId: string, itemName: string, now: string) => {
    sequence += 1;

    return run(f.d1, Effect.flatMap(GearStore, store => store.recordLoot(ACTOR, { raidId: 1, memberId, itemName, boss: "One", reason: "Officer record", interactionId: `manual-${sequence}`, now })));
  };

  const loot = () => f.rows("SELECT l.item_name, c.member_id FROM loot l JOIN characters c ON c.id = l.character_id ORDER BY l.id");

  return { f, winner, loser, officer, events, manual, loot };
}

test("a manual award during a live addon raid is refused, so the settlement books the copy once", async () => {
  const { f, winner, loser, officer, events, manual, loot } = await night();

  try {
    const refused = await manual(loser, "Shield", DURING);

    assert.equal(refused.outcome, "raid_open");
    assert.equal(refused.record, null);
    assert.deepEqual(loot(), [], "the live raid took no manual award");

    await f.store(officer, INSTALL_ONE, events);
    await f.settle();

    assert.deepEqual(loot(), [{ item_name: "Shield", member_id: winner }], `one recipient for the one copy; got ${JSON.stringify(loot())}`);
  } finally {
    f.database.close();
  }
});

test("a manual award after the raid is refused until the addon settlement is final", async () => {
  const { f, loser, officer, events, manual, loot } = await night();

  try {
    await f.store(officer, INSTALL_ONE, events);

    const collecting = await manual(loser, "Cloak", UPLOAD);

    assert.equal(collecting.outcome, "raid_open", "the raid ended and the addon still collects");
    assert.deepEqual(loot(), []);

    assert.equal((await f.settle(UPLOAD)).outcome, "not_due", "the quiet time of the upload has not passed");
    assert.equal((await manual(loser, "Cloak", AFTER)).outcome, "raid_open", "the addon collects until its settlement runs");

    assert.equal((await f.settle(SETTLE)).outcome, "settled", "the Shield is final and nothing else waits");
    const settled = await manual(loser, "Cloak", AFTER);

    assert.equal(settled.outcome, "ok", "a correction of another item is open after the settlement");
    assert.equal(loot().length, 2);
  } finally {
    f.database.close();
  }
});

test("a manual award of an addon-booked copy of the same raid, boss and item is refused for any recipient", async () => {
  const { f, winner, loser, officer, events, manual, loot } = await night();

  try {
    await f.store(officer, INSTALL_ONE, events);
    await f.settleAll(DEADLINE);
    const before = loot();

    assert.deepEqual(before, [{ item_name: "Shield", member_id: winner }]);

    for (const member of [winner, loser]) {
      const result = await manual(member, "shield", AFTER);

      assert.equal(result.outcome, "addon_booked");
      assert.equal(result.record, null);
    }

    assert.deepEqual(loot(), before, "the public loot log keeps one recipient");
  } finally {
    f.database.close();
  }
});

test("a manual award after the raid and before the first upload is refused, so the settlement books the copy once", async () => {
  const { f, winner, loser, officer, events, manual, loot } = await night();

  try {
    const early = await manual(loser, "Shield", BEFORE_UPLOAD);

    assert.equal(early.outcome, "raid_open", "the addon can still upload evidence until its deadline");
    assert.deepEqual(loot(), []);

    await f.store(officer, INSTALL_ONE, events);
    await f.settleAll(DEADLINE);

    assert.deepEqual(loot(), [{ item_name: "Shield", member_id: winner }], `one recipient for the one copy; got ${JSON.stringify(loot())}`);
  } finally {
    f.database.close();
  }
});

test("a manual award in the deadline second is refused, because the settlement still takes an upload from that second", async () => {
  const { f, winner, loser, officer, events, manual, loot } = await night();

  try {
    assert.equal((await manual(loser, "Shield", DEADLINE)).outcome, "raid_open", "the deadline second still belongs to the addon");

    await f.store(officer, INSTALL_ONE, events, IN_DEADLINE_SECOND);
    await f.settleAll(AFTER);

    assert.deepEqual(loot(), [{ item_name: "Shield", member_id: winner }], `one recipient for the one copy; got ${JSON.stringify(loot())}`);
    assert.equal((await manual(loser, "Cloak", AFTER)).outcome, "ok", "the next second is open for another item");
  } finally {
    f.database.close();
  }
});

test("a manual award just after the deadline is refused, because a slow first upload from the deadline second can still settle", async () => {
  const { f, winner, loser, officer, events, manual, loot } = await night();

  try {
    assert.equal((await manual(loser, "Shield", JUST_AFTER_DEADLINE)).outcome, "raid_open", "an upload request from the deadline second can still be writing");

    await f.store(officer, INSTALL_ONE, events, IN_DEADLINE_SECOND);
    await f.settleAll(AFTER);

    assert.deepEqual(loot(), [{ item_name: "Shield", member_id: winner }], `one recipient for the one copy; got ${JSON.stringify(loot())}`);
  } finally {
    f.database.close();
  }
});

test("a raid with no addon upload takes a manual award once the deadline and its margin passed", async () => {
  const { f, loser, manual, loot } = await night();

  try {
    assert.equal((await manual(loser, "Shield", JUST_AFTER_DEADLINE)).outcome, "raid_open");

    const result = await manual(loser, "Shield", AFTER_MARGIN);

    assert.equal(result.outcome, "ok");
    assert.deepEqual(loot(), [{ item_name: "Shield", member_id: loser }]);
  } finally {
    f.database.close();
  }
});

test("a raid with no addon evidence takes a manual award once the addon deadline passed", async () => {
  const { f, loser, manual, loot } = await night();

  try {
    assert.equal((await manual(loser, "Shield", DURING)).outcome, "raid_open");
    assert.equal((await manual(loser, "Shield", BEFORE_UPLOAD)).outcome, "raid_open", "no upload yet, and the deadline is still ahead");

    const result = await manual(loser, "Shield", AFTER);

    assert.equal(result.outcome, "ok");
    assert.deepEqual(loot(), [{ item_name: "Shield", member_id: loser }]);
  } finally {
    f.database.close();
  }
});

test("the write statement itself refuses a live raid, an open settlement and a booked copy", async () => {
  const { f, winner, loser, officer, events, loot } = await night();

  try {
    const write = async (now: string) => {
      sequence += 1;

      return f.d1.batch?.(lootRecordStatements(f.d1, ACTOR, { raidId: 1, memberId: loser, characterId: loser === "m1" ? 1 : 2, itemName: "Shield", boss: "One", reason: "Officer record", interactionId: `direct-${sequence}`, now, commitToken: null }));
    };

    assert.equal((await write(DURING))?.[0]?.meta.changes, 0, "a live raid");
    assert.equal((await write(BEFORE_UPLOAD))?.[0]?.meta.changes, 0, "no upload yet, before the deadline");
    await f.store(officer, INSTALL_ONE, events);
    assert.equal((await write(UPLOAD))?.[0]?.meta.changes, 0, "an open settlement");
    await f.settleAll(DEADLINE);
    assert.equal((await write(AFTER))?.[0]?.meta.changes, 0, "a booked copy");
    assert.deepEqual(loot(), [{ item_name: "Shield", member_id: winner }]);
  } finally {
    f.database.close();
  }
});
