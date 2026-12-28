import assert from "node:assert/strict";
import { test } from "node:test";
import { legacyAssignment, award, claims, DEADLINE, given, INSTALL_ONE, lootSeen, NAMES, openFixture, RAID_START, roster, SETTLE, UPLOAD, type Claimant, type Raider } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const need = (...members: readonly Raider[]) => members.map(member => ({ name: NAMES[member], claim: "main" as const }));

function withTurn(claimants: readonly Claimant[], name: string, turn: number): readonly Claimant[] {
  return claimants.map(claimant => (claimant.name === name ? { ...claimant, turn_after: turn } : claimant));
}

async function ringWaitsBeltReports(beltTurn: number | null) {
  const f = await openFixture();
  const officer = await f.device("officer");
  const base = f.revision();
  const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
  const belt = { slot: "C-2:1", item: "Belt", itemId: 7002 };
  const night = await f.night();
  const ringDecision = night.decide("ordinary", "main", ["m1", "m2"]);
  const beltDecision = night.decide("ordinary", "main", ["m3", "m4"], { deliver: false });
  const beltFields = beltTurn === null ? beltDecision.fields : { ...beltDecision.fields, claimants: withTurn(beltDecision.fields.claimants ?? [], NAMES[beltDecision.winner], beltTurn) };

  await f.store(officer, INSTALL_ONE, [
    roster(1, 600, EVERYONE),
    lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }),
    award(4, 2400, { ...ring, order: 1, revision: base, ...ringDecision.fields }),
    lootSeen(6, 2500, "Two", [belt]), claims(7, 2590, { ...belt, entries: need("m3", "m4") }),
    award(8, 2600, { ...belt, boss: "Two", order: 2, revision: base, ...beltFields }),
    given(9, 2610, NAMES[beltDecision.winner], belt),
  ]);
  await f.settle(SETTLE);

  return { f, beltDecision };
}

test("item 5: a reported winner turn far above the replay turn is a conflict, not a booking, while an earlier award waits", async () => {
  const { f, beltDecision } = await ringWaitsBeltReports(999);

  try {
    const replayTurn = f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = ?", beltDecision.winner)[0]?.["turn"];

    assert.ok(replayTurn === Number(replayTurn) && replayTurn < 10, "the saved turn of the Belt winner is small");
    assert.deepEqual(f.awardStates(), ["C-2:1 conflict"], "the Belt is refused, and the Ring still waits");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops WHERE slot_key = 'C-2:1'"), 0);
  } finally {
    f.database.close();
  }
});

test("item 5: the turn that counts the waiting earlier award (replay turn plus one) is still accepted", async () => {
  const base = await ringWaitsBeltReports(null);
  const turn = Number(base.f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = ?", base.beltDecision.winner)[0]?.["turn"]);

  base.f.database.close();
  const counted = await ringWaitsBeltReports(turn + 1);

  try {
    assert.deepEqual(counted.f.awardStates(), ["C-2:1 delivered"]);
  } finally {
    counted.f.database.close();
  }
});

async function optionalRunActive() {
  const f = await openFixture();

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional) VALUES (2, '2026-09-18T19:30:00Z', '2026-09-18T21:30:00Z', 'Synthetic test', 10, 'scheduled', 1)").run();

  return f;
}

test("item 10: during an active optional run, the addon state names no raid, not the scheduled raid that is only in overtime", async () => {
  const f = await optionalRunActive();

  try {
    assert.equal((await f.data.state(null, "2026-09-18T19:40:00.000Z")).raid, null);
    assert.equal((await f.data.state(null, "2026-09-18T19:20:00.000Z")).raid?.id, 1, "before the optional run starts, the scheduled raid still has its package");
  } finally {
    f.database.close();
  }
});

test("item 10: the upload of an active optional run is routed to the optional run and books nothing against the scheduled raid", async () => {
  const f = await optionalRunActive();

  try {
    const officer = await f.device("officer");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
    const at = (minutes: number) => minutes * 60;

    await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, at(160), EVERYONE), lootSeen(2, at(165), "One", [ring]), claims(3, at(166), { ...ring, entries: need("m1") }),
      award(4, at(167), { ...ring, order: 1, revision: f.revision(), winner: NAMES.m1 }), given(5, at(168), NAMES.m1, ring)], "2026-09-18T19:45:00.000Z");
    assert.deepEqual(f.rows("SELECT DISTINCT raid_id FROM addon_events"), [{ raid_id: 2 }], "the optional run takes its own evidence");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_raid_settlements WHERE raid_id = 1"), 0, "the scheduled raid collects nothing");
    await f.settle("2026-09-19T01:00:00.000Z");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0, "no loot row is booked");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards"), 0);
  } finally {
    f.database.close();
  }
});

test("item 10: a delivery during an active optional run still belongs to the scheduled raid of its slot", async () => {
  const f = await optionalRunActive();

  try {
    const officer = await f.device("officer");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };

    await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), lootSeen(2, 6_600, "One", [ring]), claims(3, 6_650, { ...ring, entries: need("m1") }),
      award(4, 6_700, { ...ring, order: 1, revision: f.revision(), winner: NAMES.m1 })], "2026-09-18T19:00:00.000Z");
    await f.data.storeEvents(officer, INSTALL_ONE, [given(10, 9_600, NAMES.m1, ring)], "2026-09-18T19:45:00.000Z");
    assert.deepEqual(f.rows("SELECT DISTINCT raid_id FROM addon_events"), [{ raid_id: 1 }], "the slot keeps its raid");
  } finally {
    f.database.close();
  }
});

test("item 8: one late upload with a delivery to the assignee and then one to another player is a wrong delivery incident for the held Legendary", async () => {
  const f = await openFixture();

  try {
    const blade = { slot: "L:1", item: "Blade of Ages", itemId: 8001 };

    await legacyAssignment(f.d1, { itemId: blade.itemId, itemName: blade.item, memberId: "m3" });

    const officer = await f.device("officer");
    const absent = [NAMES.m1, NAMES.m2, NAMES.m4, NAMES.m5];

    await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, absent), lootSeen(2, 2340, "One", [{ ...blade, quality: 5 }]),
      { seq: 5, kind: "award", at: RAID_START + 2400, slot_key: blade.slot, item_id: blade.itemId, name: blade.item, boss: "One", assigned: true, assigned_member_id: "m3", assigned_in_raid: false,
        season_id: 1, ledger_revision: f.revision(), selected_group: null, contested: false, claimants: [], passes: [], winner: NAMES.m3, ledger: null }], UPLOAD);
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["L:1 held"]);

    await f.data.storeEvents(officer, INSTALL_ONE, [given(21, 3100, NAMES.m3, { slot: blade.slot, item: blade.item, itemId: blade.itemId }), given(22, 3110, NAMES.m4, { slot: blade.slot, item: blade.item, itemId: blade.itemId })], "2026-09-19T03:00:00.000Z");
    await f.settle("2026-09-19T03:30:00.000Z");
    assert.deepEqual(f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents"), [{ kind: "wrong_delivery", slot_key: blade.slot, from_member_id: "m3", to_member_id: "m4" }]);
  } finally {
    f.database.close();
  }
});

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 };

const BELT = { slot: "Creature-0-2:1", item: "Belt", itemId: 5002 };

test("item 9: a new award decision alone is no wrong delivery against the saved correct delivery of the booked copy", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const rule = await f.night();

    f.claim("m1", "Shield", "main");
    f.claim("m2", "Shield", "main");
    f.claim("m3", "Belt", "main");
    const decided = rule.decide("ordinary", "main", ["m1", "m2"]);
    const beltDecided = rule.decide("ordinary", "main", ["m3"]);
    const loser: Raider = decided.winner === "m1" ? "m2" : "m1";

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE),
      award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...decided.fields }), given(3, 2410, NAMES[decided.winner], SHIELD),
      award(4, 2500, { ...BELT, order: 2, revision: f.revision(), ...beltDecided.fields })]);
    assert.equal((await f.settle(SETTLE)).outcome, "waiting");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered"], "the Shield is booked, and the Belt keeps the raid collecting");

    await f.data.storeEvents(officer, INSTALL_ONE, [award(500, 2600, { ...SHIELD, order: 1, revision: f.revision(), ...decided.fields, winner: NAMES[loser] })], "2026-09-18T20:50:00.000Z");
    await f.settle("2026-09-18T21:10:00.000Z");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents WHERE kind = 'wrong_delivery'"), 0, "the delivery of the saved winner is not a wrong delivery");
  } finally {
    f.database.close();
  }
});

test("item 4: claims, award and delivery arrive first (raid 2), and the earlier loot window arrives later: one slot stays in one raid across uploads", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T19:10:00Z', '2026-09-18T21:10:00Z', 'Synthetic test', 10, 'scheduled')").run();
    await f.data.storeEvents(officer, INSTALL_ONE, [claims(2, 6_100, { ...ring, entries: need("m1") }), award(3, 6_200, { ...ring, order: 1, revision: f.revision(), winner: NAMES.m1 }), given(4, 6_210, NAMES.m1, ring)], "2026-09-18T18:20:00.000Z");
    await f.data.storeEvents(officer, INSTALL_ONE, [lootSeen(1, 5_700, "One", [ring])], "2026-09-18T18:25:00.000Z");
    assert.deepEqual(f.rows("SELECT kind, raid_id FROM addon_events ORDER BY seq").map(row => `${String(row["kind"])} ${String(row["raid_id"])}`),
      ["loot_seen 2", "claims 2", "award 2", "given 2"], "the later loot window goes to the raid that already holds the slot");
  } finally {
    f.database.close();
  }
});

test("item 3a: the state lists an item that an officer mapped by name only, so the addon refuses it as the bot does", async () => {
  const f = await openFixture();

  try {
    f.database.exec(`INSERT INTO qm_seasons (name, status, seed, started_by, started_at) VALUES ('Older', 'closed', 'seed', 'gm', '2026-01-01T00:00:00Z');
      INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7101, 'Old Sword', 4, 'ordinary', 2);
      INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, 'Old Cape', NULL, 'ordinary', 2), (NULL, 'Unmapped Ring', NULL, 'ordinary', NULL)`);
    const state = await f.data.state(null, UPLOAD);

    assert.deepEqual(state.item_seasons, [{ item_id: 7101, season_id: 2 }, { name: "Old Cape", season_id: 2 }], "a name-only mapping is listed by name; an unmapped item is left out");
  } finally {
    f.database.close();
  }
});
