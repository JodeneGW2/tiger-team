import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { legacyAssignment, award, DEADLINE, given, INSTALL_ONE, lootSeen, NAMES, openFixture, RAID_START, roster, savedOrder, SETTLE, UPLOAD } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 } as const;

const BLADE = { slot: "L:1", item: "Blade of Ages", itemId: 8001 } as const;

const MAIN_OF = { m1: 1, m2: 2, m3: 3 } as const;

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const BEFORE_BOOKING = "SELECT COALESCE(MAX(id), 0) + 1 AS next FROM qm_drops";

interface Hook {
  run: (() => void) | null;
}

function racingDatabase(hook: Hook) {
  return (d1: D1Database): D1Database => ({
    batch: statements => d1.batch?.(statements) ?? Promise.resolve([]),
    prepare(query: string): D1PreparedStatement {
      if (query.startsWith(BEFORE_BOOKING)) {
        const run = hook.run;

        hook.run = null;
        run?.();
      }

      return d1.prepare(query);
    },
  });
}

function manualRecord(f: Fixture, memberId: keyof typeof MAIN_OF, item: string, boss = "One", interaction = "manual-1"): void {
  f.database.prepare("INSERT INTO loot (raid_id, character_id, item_id, item_name, boss, awarded_by, reason, awarded_at, interaction_id) VALUES (1, ?, NULL, ?, ?, 'officer', 'Officer record', '2026-09-18T19:30:00.000Z', ?)")
    .run(MAIN_OF[memberId], item, boss, interaction);
}

const known = (f: Fixture) => f.accounts().filter(account => !account.includes(" m5 "));

const lootRows = (f: Fixture) => f.rows("SELECT l.item_name, c.member_id, l.interaction_id FROM loot l JOIN characters c ON c.id = l.character_id ORDER BY l.id");

const receiptRow = (f: Fixture, slot: string) => f.rows("SELECT l.item_name, l.interaction_id FROM qm_delivery_receipts r JOIN qm_drops d ON d.id = r.drop_id JOIN loot l ON l.id = r.loot_id WHERE d.slot_key = ?", slot);

const incidentNote = (item: string, winner: string) => `The addon gave ${item} to ${winner}, and a manual record of ${item} already exists, so the loot log keeps that record. Check it, then resolve this incident with /officer loot resolve.`;

function assertManualKept(f: Fixture, slot: string, item: string, winner: string, manual: { readonly item_name: string; readonly interaction_id: string } = { item_name: item, interaction_id: "manual-1" }, otherBookings = 0): void {
  assert.deepEqual(receiptRow(f, slot), [manual], "the receipt links the manual row");
  const incidents = f.rows("SELECT kind, slot_key, source, summary FROM loot_incidents");

  assert.equal(incidents.length, 1, "one incident");
  assert.equal(incidents[0]?.["kind"], "conflict");
  assert.equal(incidents[0]?.["slot_key"], slot);
  assert.equal(incidents[0]?.["source"], "settlement");
  assert.equal(incidents[0]?.["summary"], incidentNote(item, winner));
  assert.equal(f.count("SELECT COUNT(*) AS n FROM gear_deliveries WHERE key LIKE 'gear-loot-%'"), otherBookings, "no review delivery for the missing loot row");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'gear-loot-%'"), otherBookings, "no review job for the missing loot row");
}

async function contestedShield(f: Fixture) {
  f.claim("m1", "Shield", "main");
  f.claim("m2", "Shield", "main");
  const shield = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
  const loser = shield.winner === "m1" ? "m2" : "m1";
  const officer = await f.device("officer");

  await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(3, 2410, NAMES[shield.winner], SHIELD)]);

  return { winner: shield.winner, loser } as const;
}

async function twoAwards(f: Fixture) {
  f.claim("m1", "Shield", "main");
  f.claim("m2", "Shield", "main");
  f.claim("m3", "Cloak", "main");
  f.claim("m4", "Cloak", "main");
  const [one = "", two = ""] = savedOrder("One", [{ slot: "S:1" }, { slot: "S:2" }], f.revision());
  const shield = { slot: one, item: "Shield", itemId: 5001 };
  const cloak = { slot: two, item: "Cloak", itemId: 5002 };
  const rule = await f.night();
  const first = rule.decide("ordinary", "main", ["m1", "m2"]);
  const second = rule.decide("ordinary", "main", ["m3", "m4"]);
  const officer = await f.device("officer");

  await f.store(officer, INSTALL_ONE, [
    roster(1, 600, EVERYONE),
    lootSeen(2, 2300, "One", [shield, cloak]),
    award(4, 2400, { ...shield, order: 1, revision: f.revision(), ...first.fields }), given(5, 2410, NAMES[first.winner], shield),
    award(6, 2420, { ...cloak, order: 2, revision: f.revision(), ...second.fields }), given(7, 2430, NAMES[second.winner], cloak),
  ]);

  return { shield, cloak, first, second, shieldLoser: first.winner === "m1" ? "m2" : "m1" } as const;
}

async function assignedBlade(f: Fixture) {
  await legacyAssignment(f.d1, { itemId: BLADE.itemId, itemName: BLADE.item, memberId: "m1" });

  const officer = await f.device("officer");

  await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), lootSeen(2, 2340, "One", [{ ...BLADE, quality: 5 }]),
    { seq: 5, kind: "award", at: RAID_START + 2400, slot_key: BLADE.slot, item_id: BLADE.itemId, name: BLADE.item, boss: "One", assigned: true, assigned_member_id: "m1", assigned_in_raid: true,
      season_id: 1, ledger_revision: f.revision(), selected_group: null, contested: false, claimants: [], passes: [], winner: NAMES.m1, ledger: null },
    given(6, 2410, NAMES.m1, BLADE)], UPLOAD);
}

async function heldBlade(f: Fixture) {
  await legacyAssignment(f.d1, { itemId: BLADE.itemId, itemName: BLADE.item, memberId: "m3" });

  const officer = await f.device("officer");
  const absent = [NAMES.m1, NAMES.m2, NAMES.m4, NAMES.m5];

  await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, absent), lootSeen(2, 2340, "One", [{ ...BLADE, quality: 5 }]),
    { seq: 5, kind: "award", at: RAID_START + 2400, slot_key: BLADE.slot, item_id: BLADE.itemId, name: BLADE.item, boss: "One", assigned: true, assigned_member_id: "m3", assigned_in_raid: false,
      season_id: 1, ledger_revision: f.revision(), selected_group: null, contested: false, claimants: [], passes: [], winner: NAMES.m3, ledger: null }], UPLOAD);
  await f.settle(SETTLE);
  assert.deepEqual(f.awardStates(), [`${BLADE.slot} held`]);

  return async () => {
    await f.data.storeEvents(officer, INSTALL_ONE, [roster(20, 3000, [...absent, NAMES.m3]), given(21, 3100, NAMES.m3, BLADE)], "2026-09-18T20:50:00.000Z");
  };
}

test("a manual record of the copy does not stop the booking: the receipt links it, no second loot row is written, and one incident asks the officers to check it", async () => {
  const f = await openFixture();

  try {
    const { loser, winner } = await contestedShield(f);
    const control = await openFixture();

    try {
      await contestedShield(control);
      await control.settle();
      manualRecord(f, loser, "shield");
      await f.settle();

      assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
      assert.deepEqual(lootRows(f), [{ item_name: "shield", member_id: loser, interaction_id: "manual-1" }], "the manual row is the only loot row");
      assertManualKept(f, SHIELD.slot, "Shield", NAMES[winner], { item_name: "shield", interaction_id: "manual-1" });
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops WHERE state = 'delivered'"), 1, "the drop is delivered");
      assert.deepEqual(f.accounts(), control.accounts(), "credit and turns are the addon's, as without the manual record");
      assert.equal(f.revision(), control.revision(), "the ledger revision moved as it does without the manual record");
    } finally {
      control.database.close();
    }
  } finally {
    f.database.close();
  }
});

test("a manual record of the first of two awards does not turn the second award into a conflict: it books with its own loot row", async () => {
  const f = await openFixture();

  try {
    const { shield, cloak, first, shieldLoser } = await twoAwards(f);
    const control = await openFixture();

    try {
      await twoAwards(control);
      await control.settle();
      manualRecord(f, shieldLoser, "Shield");
      await f.settle();

      assert.deepEqual(f.awardStates(), [`${shield.slot} delivered`, `${cloak.slot} delivered`], "no conflict state");
      assert.deepEqual(lootRows(f).map(row => [row["item_name"], row["interaction_id"]]), [["Shield", "manual-1"], ["Cloak", "qm-drop-2"]], "one loot row of the Shield and one of the Cloak");
      assertManualKept(f, shield.slot, "Shield", NAMES[first.winner], { item_name: "Shield", interaction_id: "manual-1" }, 1);
      assert.deepEqual(receiptRow(f, cloak.slot), [{ item_name: "Cloak", interaction_id: "qm-drop-2" }], "the Cloak links its own loot row");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id = 'gear-loot-review:qm-drop-2'"), 1, "the Cloak has its review job");
      assert.deepEqual(f.accounts(), control.accounts(), "the ledgers are the addon's");
      assert.equal(f.revision(), control.revision());
    } finally {
      control.database.close();
    }
  } finally {
    f.database.close();
  }
});

test("a manual record of an assigned Legendary does not stop the assignment: no second loot row, and one incident", async () => {
  const f = await openFixture();

  try {
    await assignedBlade(f);
    const before = known(f);

    manualRecord(f, "m2", BLADE.item);
    await f.settleAll(DEADLINE);

    assert.deepEqual(f.awardStates(), [`${BLADE.slot} delivered`]);
    assert.deepEqual(lootRows(f), [{ item_name: BLADE.item, member_id: "m2", interaction_id: "manual-1" }]);
    assertManualKept(f, BLADE.slot, BLADE.item, NAMES.m1);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops WHERE state = 'delivered'"), 1);
    assert.deepEqual(known(f), before, "no credit and no turn changed");
  } finally {
    f.database.close();
  }
});

test("must fail: a manual record that lands between the read and the booking batch is kept: the batch books, writes no second loot row and records the incident", async () => {
  const hook: Hook = { run: null };
  const f = await openFixture({ db: racingDatabase(hook) });

  try {
    const { loser, winner } = await contestedShield(f);
    const control = await openFixture();

    try {
      await contestedShield(control);
      await control.settle();
      hook.run = () => manualRecord(f, loser, "Shield");
      await f.settle();

      assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
      assert.deepEqual(lootRows(f), [{ item_name: "Shield", member_id: loser, interaction_id: "manual-1" }], "one loot row");
      assertManualKept(f, SHIELD.slot, "Shield", NAMES[winner]);
      assert.deepEqual(f.accounts(), control.accounts(), "the ledger is booked");

      await f.settle("2026-09-18T20:45:00.000Z");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 1);
      assert.equal(lootRows(f).length, 1);
    } finally {
      control.database.close();
    }
  } finally {
    f.database.close();
  }
});

test("must fail: the same race for an assigned Legendary books the assignment, with one loot row and one incident", async () => {
  const hook: Hook = { run: null };
  const f = await openFixture({ db: racingDatabase(hook) });

  try {
    await assignedBlade(f);
    const before = known(f);

    hook.run = () => manualRecord(f, "m2", BLADE.item);
    await f.settleAll(DEADLINE);

    assert.deepEqual(f.awardStates(), [`${BLADE.slot} delivered`]);
    assert.deepEqual(lootRows(f), [{ item_name: BLADE.item, member_id: "m2", interaction_id: "manual-1" }]);
    assertManualKept(f, BLADE.slot, BLADE.item, NAMES.m1);
    assert.deepEqual(known(f), before, "no credit and no turn changed");
  } finally {
    f.database.close();
  }
});

test("must fail: a held Legendary with a manual record that lands before the booking batch is not left held: it is booked, with one loot row and an incident", async () => {
  const hook: Hook = { run: null };
  const f = await openFixture({ db: racingDatabase(hook) });

  try {
    const deliver = await heldBlade(f);
    const before = known(f);

    await deliver();
    hook.run = () => manualRecord(f, "m2", BLADE.item);
    assert.equal((await f.settle("2026-09-18T21:15:00.000Z")).outcome, "settled", "the booked award is the last one, so the raid closes");

    assert.deepEqual(f.awardStates(), [`${BLADE.slot} delivered`], "not held any more");
    assert.deepEqual(f.rows("SELECT kind, state, winner_member_id FROM addon_awards"), [{ kind: "assigned", state: "delivered", winner_member_id: "m3" }], "one award row: the held row is replaced");
    assert.deepEqual(lootRows(f), [{ item_name: BLADE.item, member_id: "m2", interaction_id: "manual-1" }]);
    assertManualKept(f, BLADE.slot, BLADE.item, NAMES.m3);
    assert.deepEqual(known(f), before, "no credit and no turn changed");

    assert.equal((await f.settleAll(DEADLINE)).outcome, "busy");
    assert.deepEqual(f.awardStates(), [`${BLADE.slot} delivered`], "the raid is final, with no held award");
  } finally {
    f.database.close();
  }
});

test("a manual record of another item or another boss does not stop the normal booking, and no incident is written", async () => {
  const f = await openFixture();

  try {
    const { winner, loser } = await contestedShield(f);

    manualRecord(f, loser, "Cloak", "One", "manual-1");
    manualRecord(f, loser, "Shield", "Two", "manual-2");
    await f.settle();

    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
    assert.deepEqual(lootRows(f).map(row => [row["item_name"], row["member_id"]]), [["Cloak", loser], ["Shield", loser], ["Shield", winner]]);
    assert.deepEqual(receiptRow(f, SHIELD.slot), [{ item_name: "Shield", interaction_id: "qm-drop-1" }]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0);
  } finally {
    f.database.close();
  }
});

test("a settlement booking of the same item and boss is not a manual record", async () => {
  const f = await openFixture();

  try {
    const { winner } = await contestedShield(f);

    await f.settle();
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
    assert.deepEqual(lootRows(f).map(row => [row["item_name"], row["member_id"], String(row["interaction_id"]).startsWith("qm-drop-")]), [["Shield", winner, true]]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0);
  } finally {
    f.database.close();
  }
});
