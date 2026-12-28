import assert from "node:assert/strict";
import { test } from "node:test";
import type { RawEvent } from "../../src/domain/addon-sync.ts";
import { award, claims, DEADLINE, given, handoff, INSTALL_ONE, INSTALL_TWO, legacyAssignment, lootSeen, NAMES, OFFICER_NAMES, OFFICERS, openFixture, RAID_CHANNEL, RAID_END, RAID_START, roster, UPLOAD, type Raider } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 } as const;

const MINUTE = 60;

const afterEnd = (seconds: number) => new Date((RAID_END + seconds) * 1000).toISOString();

const SUMMARY_SQL = "SELECT COUNT(*) AS n FROM jobs WHERE id = 'addon-loot-summary:1'";

type Fixture = Awaited<ReturnType<typeof openFixture>>;

async function shieldNight() {
  const f = await openFixture();

  f.claim("m1", "Shield", "main");
  f.claim("m2", "Shield", "main");
  const decided = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
  const loser: Raider = decided.winner === "m1" ? "m2" : "m1";
  const officer = await f.device("officer");
  const events = [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...decided.fields }), given(3, 2410, NAMES[decided.winner], SHIELD)];

  return { f, officer, events, loser, winner: decided.winner, fields: decided.fields };
}

async function dueBy(f: Fixture, moment: string) {
  const listed = (await f.settlement.dueRaids(moment)).includes(1);

  return { listed, ran: (await f.settle(moment)).outcome !== "not_due" };
}

test("the settlement runs 10 minutes after the planned end and 5 minutes after the last upload, whichever is later; dueAt, dueRaids and the run agree", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events, afterEnd(8 * MINUTE));
    const due = RAID_END + 13 * MINUTE;

    assert.equal(await f.settlement.dueAt(1), due);
    assert.deepEqual(await dueBy(f, afterEnd(13 * MINUTE - 1)), { listed: false, ran: false }, "one second early");
    assert.deepEqual(await dueBy(f, afterEnd(13 * MINUTE)), { listed: true, ran: true }, "at the second");
  } finally {
    f.database.close();
  }
});

test("an upload before the planned end waits for the 10 minutes after the end, not for the 1 hour of the Legendary freeze", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events, afterEnd(-10 * MINUTE));

    assert.equal(await f.settlement.dueAt(1), RAID_END + 10 * MINUTE);
    assert.equal((await f.settle(afterEnd(10 * MINUTE - 1))).outcome, "not_due");
    assert.deepEqual(await f.settlement.dueRaids(afterEnd(10 * MINUTE - 1)), []);
    assert.deepEqual(await f.settlement.dueRaids(afterEnd(10 * MINUTE)), [1]);
    assert.equal((await f.settle(afterEnd(10 * MINUTE))).outcome, "settled", "the awards are final: the raid closes, with no wait for the deadline");
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
    assert.equal(f.count(SUMMARY_SQL), 1, "the summary is posted at that moment");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 1);
  } finally {
    f.database.close();
  }
});

test("a new upload moves the time of the run to 5 minutes after it", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events, afterEnd(10 * MINUTE));
    assert.equal(await f.settlement.dueAt(1), RAID_END + 15 * MINUTE);

    await f.store(officer, INSTALL_ONE, [roster(40, 700, EVERYONE)], afterEnd(14 * MINUTE));
    assert.equal(await f.settlement.dueAt(1), RAID_END + 19 * MINUTE);
    assert.equal((await f.settle(afterEnd(15 * MINUTE))).outcome, "not_due", "the first quiet time is over, but the new upload came after it began");
    assert.equal((await f.settle(afterEnd(19 * MINUTE))).outcome, "settled");
  } finally {
    f.database.close();
  }
});

test("the deadline caps the time of the run: an upload just before it does not push the run past 6 hours", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events, afterEnd(6 * 3_600 - 2 * MINUTE));

    assert.equal(await f.settlement.dueAt(1), RAID_END + 6 * 3_600);
    assert.equal((await f.settle(afterEnd(6 * 3_600 - 1))).outcome, "not_due");
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
  } finally {
    f.database.close();
  }
});

test("incomplete evidence keeps the raid open at the early time and closes it at the deadline, as before", async () => {
  const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };

  const variants: readonly { readonly name: string; readonly events: (night: Awaited<ReturnType<typeof shieldNight>>) => readonly RawEvent[] }[] = [
    { name: "a roster and no award", events: () => [roster(1, 600, EVERYONE)] },
    { name: "an award that no delivery confirmed", events: ({ events }) => events.filter(event => event["kind"] !== "given") },
    { name: "a drop that was seen and has no decision", events: () => [roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: [{ name: NAMES.m1, claim: "main" }, { name: NAMES.m2, claim: "main" }] })] },
  ];

  for (const variant of variants) {
    const night = await shieldNight();
    const { f, officer } = night;

    try {
      await f.store(officer, INSTALL_ONE, variant.events(night), afterEnd(MINUTE));
      const early = afterEnd(30 * MINUTE);

      assert.equal((await f.settle(early)).outcome, "waiting", variant.name);
      assert.equal(f.count(SUMMARY_SQL), 0, `${variant.name}: no summary yet`);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_raid_settlements WHERE state = 'collecting'"), 1, variant.name);
      assert.equal((await f.settle(afterEnd(3 * 3_600))).outcome, "waiting", `${variant.name}: still open before the deadline`);
      assert.equal((await f.settleAll(DEADLINE)).outcome, "settled", `${variant.name}: closed at the deadline`);
    } finally {
      f.database.close();
    }
  }
});

test("a held Legendary assignment keeps the raid open until the deadline", async () => {
  const f = await openFixture();

  try {
    const blade = { slot: "L:1", item: "Blade of Ages", itemId: 8001 };

    await legacyAssignment(f.d1, { itemId: blade.itemId, itemName: blade.item, memberId: "m3" });
    const officer = await f.device("officer");

    await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, [NAMES.m1, NAMES.m2, NAMES.m4, NAMES.m5]), lootSeen(2, 2340, "One", [{ ...blade, quality: 5 }]),
      { seq: 5, kind: "award", at: 2400 + Date.parse("2026-09-18T17:00:00Z") / 1000, slot_key: blade.slot, item_id: blade.itemId, name: blade.item, boss: "One", assigned: true, assigned_member_id: "m3", assigned_in_raid: false,
        season_id: 1, ledger_revision: f.revision(), selected_group: null, contested: false, claimants: [], passes: [], winner: NAMES.m3, ledger: null }], afterEnd(MINUTE));

    assert.equal((await f.settle(afterEnd(30 * MINUTE))).outcome, "waiting");
    assert.deepEqual(f.awardStates(), ["L:1 held"]);
    assert.equal(f.count(SUMMARY_SQL), 0);
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
  } finally {
    f.database.close();
  }
});

test("a cancelled raid keeps its old timing: it closes at the deadline, not at the early time", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events, afterEnd(MINUTE));
    f.database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();

    assert.equal((await f.settle(afterEnd(30 * MINUTE))).outcome, "waiting");
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
  } finally {
    f.database.close();
  }
});

test("a report after the early close is still a late report: the award stays, one incident is written, and the raid posts no second summary", async () => {
  const { f, officer, events, loser, winner } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events, afterEnd(MINUTE));
    assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "settled");
    assert.deepEqual(await f.settlement.dueRaids(afterEnd(12 * MINUTE)), [], "a settled raid with no new upload is not due");

    await f.store(officer, INSTALL_ONE, [given(40, 2420, NAMES[loser], SHIELD)], afterEnd(30 * MINUTE));
    assert.deepEqual(await f.settlement.dueRaids(afterEnd(30 * MINUTE)), [1], "an upload after the close is due at once");
    assert.equal((await f.settle(afterEnd(30 * MINUTE))).outcome, "busy");

    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
    assert.deepEqual(f.rows("SELECT kind, from_member_id, to_member_id FROM loot_incidents"), [{ kind: "wrong_delivery", from_member_id: winner, to_member_id: loser }]);
    assert.equal(f.count(SUMMARY_SQL), 1);
    assert.deepEqual(await f.settlement.dueRaids(afterEnd(31 * MINUTE)), [], "the late run read the upload");
  } finally {
    f.database.close();
  }
});

test("attendance of the early close is the attendance of the deadline close", async () => {
  async function attendance(closeAt: string) {
    const { f, officer, events } = await shieldNight();

    try {
      await f.store(officer, INSTALL_ONE, events, afterEnd(MINUTE));
      await f.settleAll(closeAt);

      return f.rows("SELECT member_id, status, source FROM attendance ORDER BY member_id");
    } finally {
      f.database.close();
    }
  }

  const early = await attendance(afterEnd(11 * MINUTE));

  assert.ok(early.length > 0, "the roster of the writer gives attendance");
  assert.deepEqual(early, await attendance(DEADLINE));
});

const RING = { slot: "Creature-0-1:2", item: "Ring", itemId: 7001 } as const;

const ALERTS_SQL = "SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'addon-late:%'";

const INCIDENTS_SQL = "SELECT COUNT(*) AS n FROM loot_incidents";

async function lateRingNight() {
  const night = await shieldNight();
  const { f, officer, events } = night;

  await f.store(officer, INSTALL_ONE, events, afterEnd(MINUTE));
  assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "settled");

  f.claim("m3", "Ring", "main");
  const decided = (await f.night()).decide("ordinary", "main", ["m3"]);

  const late = [award(50, 2500, { ...RING, order: 2, revision: f.revision(), ...decided.fields }), given(51, 2510, NAMES.m3, RING)];

  return { ...night, late };
}

test("an award that comes after the early close is not booked, not pending, and gives the officers one alert", async () => {
  const { f, officer, late } = await lateRingNight();

  try {
    await f.store(officer, INSTALL_ONE, late, afterEnd(30 * MINUTE));
    const result = await f.settle(afterEnd(30 * MINUTE));

    assert.equal(result.outcome, "busy");
    assert.equal(result.jobIds.length, 1, "the run hands the alert to the dispatch");
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`], "nothing is booked");
    assert.deepEqual(f.rows("SELECT kind, slot_key FROM loot_incidents"), [{ kind: "conflict", slot_key: RING.slot }]);
    assert.equal(f.count(ALERTS_SQL), 1);
    assert.equal(f.count(`SELECT COUNT(*) AS n FROM jobs WHERE id = '${String(result.jobIds[0])}' AND payload LIKE '%${OFFICERS}%' AND payload LIKE '%Ring%'`), 1, "private to the officers, with the item");
    assert.equal(f.count(SUMMARY_SQL), 1, "no second summary");
    assert.deepEqual((await f.settlement.awards(1, afterEnd(31 * MINUTE))).map(view => `${view.slot_key} ${view.state}`), [`${SHIELD.slot} delivered`], "the addon never sees the late slot as pending");
    assert.deepEqual(await f.settlement.notes(1), []);
  } finally {
    f.database.close();
  }
});

test("a late award gives one alert however often it is uploaded, read again, or read by two runs at once", async () => {
  const { f, officer, late } = await lateRingNight();

  try {
    await f.store(officer, INSTALL_ONE, late, afterEnd(30 * MINUTE));
    const [first, second] = await Promise.all([f.settle(afterEnd(30 * MINUTE)), f.settle(afterEnd(30 * MINUTE))]);

    assert.equal(first.outcome, "busy");
    assert.equal(second.outcome, "busy");
    assert.equal(f.count(ALERTS_SQL), 1, "two runs at once");
    assert.equal(f.count(INCIDENTS_SQL), 1);

    await f.store(officer, INSTALL_ONE, [roster(60, 800, EVERYONE), ...late.map(event => ({ ...event, seq: Number(event["seq"]) + 20 }))], afterEnd(40 * MINUTE));
    const again = await f.settle(afterEnd(41 * MINUTE));

    assert.deepEqual(again.jobIds, [], "a repeated upload hands out no job");
    assert.equal((await f.settle(afterEnd(42 * MINUTE))).outcome, "busy");
    assert.equal(f.count(ALERTS_SQL), 1);
    assert.equal(f.count(INCIDENTS_SQL), 1);
    assert.equal(f.count(SUMMARY_SQL), 1);
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
  } finally {
    f.database.close();
  }
});

test("a late wrong delivery gives the officers one alert, and a repeated report gives none", async () => {
  const { f, officer, events, loser } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events, afterEnd(MINUTE));
    assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "settled");

    await f.store(officer, INSTALL_ONE, [given(40, 2420, NAMES[loser], SHIELD)], afterEnd(30 * MINUTE));
    const result = await f.settle(afterEnd(30 * MINUTE));

    assert.equal(result.jobIds.length, 1);
    assert.equal(f.count(`SELECT COUNT(*) AS n FROM jobs WHERE id = '${String(result.jobIds[0])}' AND payload LIKE '%${OFFICERS}%' AND payload LIKE '%Shield%'`), 1);
    assert.deepEqual(f.rows("SELECT kind FROM loot_incidents"), [{ kind: "wrong_delivery" }]);

    await f.store(officer, INSTALL_ONE, [given(41, 2430, NAMES[loser], SHIELD)], afterEnd(40 * MINUTE));
    assert.deepEqual((await f.settle(afterEnd(41 * MINUTE))).jobIds, []);
    assert.equal(f.count(ALERTS_SQL), 1);
    assert.equal(f.count(INCIDENTS_SQL), 1);
    assert.equal(f.count(SUMMARY_SQL), 1);
  } finally {
    f.database.close();
  }
});

async function openWrongDeliveryNight() {
  const night = await shieldNight();
  const { f, officer, events, loser } = night;

  f.claim("m3", "Ring", "main");
  const decided = (await f.night()).decide("ordinary", "main", ["m3"]);
  const waiting = award(50, 2500, { ...RING, order: 2, revision: f.revision(), ...decided.fields });

  await f.store(officer, INSTALL_ONE, [...events, waiting], afterEnd(MINUTE));
  assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "waiting", "the Ring keeps the raid open");
  assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);

  return { ...night, wrong: [given(60, 2520, NAMES[loser], SHIELD)] };
}

test("a wrong delivery found while another award keeps the raid open gives the officers one alert, and the close adds none", async () => {
  const { f, officer, wrong } = await openWrongDeliveryNight();

  try {
    await f.store(officer, INSTALL_ONE, wrong, afterEnd(20 * MINUTE));
    const open = await f.settle(afterEnd(26 * MINUTE));

    assert.equal(open.outcome, "waiting");
    assert.deepEqual(f.rows("SELECT kind FROM loot_incidents"), [{ kind: "wrong_delivery" }]);
    assert.equal(f.count(ALERTS_SQL), 1, "the incident and its alert come in one write");
    assert.equal(open.jobIds.length, 1, "the run hands the alert to the dispatch");
    assert.equal(f.count(`SELECT COUNT(*) AS n FROM jobs WHERE id = '${String(open.jobIds[0])}' AND payload LIKE '%${OFFICERS}%' AND payload LIKE '%Shield%'`), 1);
    assert.deepEqual((await f.settle(afterEnd(27 * MINUTE))).jobIds, [], "a retry adds no alert");

    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
    assert.equal((await f.settle(afterEnd(7 * 60 * MINUTE))).jobIds.length, 0);
    assert.equal(f.count(ALERTS_SQL), 1, "the close adds none");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents WHERE kind = 'wrong_delivery'"), 1);
  } finally {
    f.database.close();
  }
});

test("without an officer channel a wrong delivery found while the raid is open writes its incident and no job", async () => {
  const { f, officer, wrong } = await openWrongDeliveryNight();

  try {
    await f.store(officer, INSTALL_ONE, wrong, afterEnd(20 * MINUTE));
    const open = await f.settlement.settle(1, afterEnd(26 * MINUTE), { officers: null, raid: RAID_CHANNEL });

    assert.deepEqual(open.jobIds, []);
    assert.deepEqual(f.rows("SELECT kind FROM loot_incidents"), [{ kind: "wrong_delivery" }]);
    assert.equal(f.count(ALERTS_SQL), 0);
  } finally {
    f.database.close();
  }
});

test("without an officer channel a late report still writes its incident and hands out no job", async () => {
  const { f, officer, late } = await lateRingNight();

  try {
    await f.store(officer, INSTALL_ONE, late, afterEnd(30 * MINUTE));
    const result = await f.settlement.settle(1, afterEnd(30 * MINUTE), { officers: null, raid: RAID_CHANNEL });

    assert.deepEqual(result.jobIds, []);
    assert.equal(f.count(INCIDENTS_SQL), 1);
    assert.equal(f.count(ALERTS_SQL), 0);
  } finally {
    f.database.close();
  }
});

test("a late trade note of an unclaimed copy is no delivery: no incident and no alert", async () => {
  const { f, officer, events, loser } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events, afterEnd(MINUTE));
    assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "settled");

    await f.store(officer, INSTALL_ONE, [{ ...given(40, 2420, NAMES[loser], SHIELD), how: "manual_unclaimed" }], afterEnd(30 * MINUTE));
    const result = await f.settle(afterEnd(30 * MINUTE));

    assert.deepEqual(result.jobIds, []);
    assert.equal(f.count(INCIDENTS_SQL), 0);
    assert.equal(f.count(ALERTS_SQL), 0);
  } finally {
    f.database.close();
  }
});

test("a held outcome that the evidence no longer lists keeps the raid open until the deadline", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events, afterEnd(MINUTE));

    f.database.prepare(`INSERT INTO addon_awards (slot_key, raid_id, ord, item_id, item_name, boss, state, settled_at, kind)
      VALUES ('L:9', 1, 9, 8001, 'Blade of Ages', 'One', 'held', ?, 'claim')`).run(afterEnd(2 * MINUTE));

    assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "waiting");
    assert.equal(f.count(SUMMARY_SQL), 0);
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
  } finally {
    f.database.close();
  }
});

test("a delivery to the winner and then to another player in one upload books the award and gives the officers one alert", async () => {
  const { f, officer, events, loser } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, [...events, given(4, 2420, NAMES[loser], SHIELD)], afterEnd(MINUTE));
    const result = await f.settle(afterEnd(11 * MINUTE));

    assert.equal(result.outcome, "settled");
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
    assert.deepEqual(f.rows("SELECT kind, slot_key FROM loot_incidents"), [{ kind: "wrong_delivery", slot_key: SHIELD.slot }]);
    assert.equal(f.count(ALERTS_SQL), 1, "the incident has its officer alert");
    assert.equal(f.count(`SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'addon-late:%' AND payload LIKE '%${OFFICERS}%' AND payload LIKE '%Shield%'`), 1);
    assert.equal(result.jobIds.filter(id => id.startsWith("addon-late:")).length, 1, "the run hands the alert to the dispatch once");

    await f.store(officer, INSTALL_ONE, [given(41, 2430, NAMES[loser], SHIELD)], afterEnd(30 * MINUTE));
    assert.deepEqual((await f.settle(afterEnd(31 * MINUTE))).jobIds, [], "a later report adds no second alert");
    assert.equal(f.count(ALERTS_SQL), 1);
    assert.equal(f.count(INCIDENTS_SQL), 1);
  } finally {
    f.database.close();
  }
});

test("without an officer channel a delivery to the winner and then to another player in one upload writes the incident and no alert", async () => {
  const { f, officer, events, loser } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, [...events, given(4, 2420, NAMES[loser], SHIELD)], afterEnd(MINUTE));
    const result = await f.settlement.settle(1, afterEnd(11 * MINUTE), { officers: null, raid: RAID_CHANNEL });

    assert.equal(result.outcome, "settled");
    assert.deepEqual(f.rows("SELECT kind FROM loot_incidents"), [{ kind: "wrong_delivery" }]);
    assert.equal(f.count(ALERTS_SQL), 0);
    assert.deepEqual(result.jobIds.filter(id => id.startsWith("addon-late:")), []);
  } finally {
    f.database.close();
  }
});

test("an assigned Legendary that is given to its member and then to another player in one upload books and gives the officers one alert", async () => {
  const f = await openFixture();

  try {
    const blade = { slot: "L:1", item: "Blade of Ages", itemId: 8001 };

    await legacyAssignment(f.d1, { itemId: blade.itemId, itemName: blade.item, memberId: "m3" });
    const officer = await f.device("officer");

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), lootSeen(2, 2340, "One", [{ ...blade, quality: 5 }]),
      { seq: 5, kind: "award", at: RAID_START + 2400, slot_key: blade.slot, item_id: blade.itemId, name: blade.item, boss: "One", assigned: true, assigned_member_id: "m3", assigned_in_raid: true,
        season_id: 1, ledger_revision: f.revision(), selected_group: null, contested: false, claimants: [], passes: [], winner: NAMES.m3, ledger: null },
      given(6, 2410, NAMES.m3, blade), given(7, 2420, NAMES.m4, blade)], UPLOAD);
    const result = await f.settle("2026-09-18T20:40:00.000Z");

    assert.equal(result.outcome, "settled");
    assert.deepEqual(f.awardStates(), ["L:1 delivered"]);
    assert.deepEqual(f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents"), [{ kind: "wrong_delivery", slot_key: blade.slot, from_member_id: "m3", to_member_id: "m4" }]);
    assert.equal(f.count(`SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'addon-late:%' AND payload LIKE '%${OFFICERS}%' AND payload LIKE '%Blade of Ages%'`), 1);
    assert.equal(result.jobIds.filter(id => id.startsWith("addon-late:")).length, 1);
    assert.deepEqual((await f.settle("2026-09-18T20:50:00.000Z")).jobIds, []);
    assert.equal(f.count(ALERTS_SQL), 1);
  } finally {
    f.database.close();
  }
});

const CLOAK = { slot: SHIELD.slot, item: "Cloak", itemId: 5003 } as const;

async function shieldReplacedByCloak(settled: boolean) {
  const night = settled ? await shieldNight() : await openWrongDeliveryNight();
  const { f, officer, events, fields } = night;

  if (settled) {
    await f.store(officer, INSTALL_ONE, events, afterEnd(MINUTE));
    assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "settled");
  }

  const replacement = award(70, 2530, { ...CLOAK, order: 1, revision: f.revision(), ...fields });

  return { ...night, replacement, upload: afterEnd(20 * MINUTE), run: afterEnd(26 * MINUTE) };
}

for (const settled of [false, true]) {
  const phase = settled ? "after the close" : "while the raid collects";

  test(`a Cloak that replaced the booked Shield and was given to another player is no wrong delivery of the Shield, ${phase}`, async () => {
    const { f, officer, replacement, loser, upload, run } = await shieldReplacedByCloak(settled);

    try {
      await f.store(officer, INSTALL_ONE, [replacement, given(71, 2540, NAMES[loser], CLOAK)], upload);
      const result = await f.settle(run);

      assert.deepEqual(result.jobIds, []);
      assert.equal(f.count(INCIDENTS_SQL), 0, "the Cloak is another item");
      assert.equal(f.count(ALERTS_SQL), 0);
    } finally {
      f.database.close();
    }
  });

  test(`a Shield that was given to another player after a Cloak replaced it in the slot is a wrong delivery of the Shield, ${phase}`, async () => {
    const { f, officer, replacement, loser, winner, upload, run } = await shieldReplacedByCloak(settled);

    try {
      await f.store(officer, INSTALL_ONE, [replacement, given(71, 2540, NAMES[loser], SHIELD)], upload);
      const result = await f.settle(run);

      assert.equal(result.jobIds.length, 1);
      const incidents = f.rows("SELECT kind, slot_key, summary FROM loot_incidents");

      assert.equal(incidents.length, 1);
      assert.equal(incidents[0]?.["kind"], "wrong_delivery");
      assert.ok(String(incidents[0]?.["summary"]).includes("Shield") && String(incidents[0]?.["summary"]).includes(NAMES[winner]) && !String(incidents[0]?.["summary"]).includes("Cloak"), String(incidents[0]?.["summary"]));
      assert.equal(f.count(ALERTS_SQL), 1);
    } finally {
      f.database.close();
    }
  });
}

async function heldBladeReplaced() {
  const f = await openFixture();
  const blade = { slot: "L:1", item: "Blade of Ages", itemId: 8001 };

  await legacyAssignment(f.d1, { itemId: blade.itemId, itemName: blade.item, memberId: "m3" });
  const officer = await f.device("officer");
  const absent = [NAMES.m1, NAMES.m2, NAMES.m4, NAMES.m5];

  await f.store(officer, INSTALL_ONE, [roster(1, 600, absent), lootSeen(2, 2340, "One", [{ ...blade, quality: 5 }]),
    { seq: 5, kind: "award", at: RAID_START + 2400, slot_key: blade.slot, item_id: blade.itemId, name: blade.item, boss: "One", assigned: true, assigned_member_id: "m3", assigned_in_raid: false,
      season_id: 1, ledger_revision: f.revision(), selected_group: null, contested: false, claimants: [], passes: [], winner: NAMES.m3, ledger: null }], UPLOAD);
  assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
  assert.deepEqual(f.awardStates(), ["L:1 held"]);

  const cloak = { ...CLOAK, slot: blade.slot };
  const replacement = { ...award(30, 2400 + 20_000, { ...cloak, order: 1, revision: f.revision(), winner: null }), assigned: false };

  return { f, officer, blade, cloak, replacement };
}

test("a held Legendary that a Cloak replaced is judged by the time limit of its own award: a Blade delivery after that limit is no incident", async () => {
  const { f, officer, blade, replacement } = await heldBladeReplaced();

  try {
    await f.store(officer, INSTALL_ONE, [replacement, given(31, 2400 + 21_700, NAMES.m4, blade)], "2026-09-19T03:00:00.000Z");
    await f.settle("2026-09-19T03:30:00.000Z");
    assert.equal(f.count(INCIDENTS_SQL), 0, "the Cloak award starts no new time limit for the Blade");
  } finally {
    f.database.close();
  }
});

test("a held Legendary that a Cloak replaced still gets a wrong delivery incident for a Blade delivery inside the time limit of its own award", async () => {
  const { f, officer, blade, replacement } = await heldBladeReplaced();

  try {
    await f.store(officer, INSTALL_ONE, [replacement, given(31, 3100, NAMES.m4, blade)], "2026-09-19T03:00:00.000Z");
    await f.settle("2026-09-19T03:30:00.000Z");
    assert.deepEqual(f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents"), [{ kind: "wrong_delivery", slot_key: blade.slot, from_member_id: "m3", to_member_id: "m4" }]);
  } finally {
    f.database.close();
  }
});

for (const seconds of [21_600, 21_601]) {
  test(`a held copy keeps its original deadline when its award disappears and another item takes its slot at +${seconds}s delivery`, async () => {
    const { f, officer, blade, replacement } = await heldBladeReplaced();

    try {
      f.database.exec("UPDATE addon_events SET valid = 0 WHERE raid_id = 1 AND kind = 'award'");
      await f.store(officer, INSTALL_ONE, [replacement, given(31, 2400 + seconds, NAMES.m4, blade)], "2026-09-19T03:00:00.000Z");
      await f.settle("2026-09-19T03:30:00.000Z");
      const expected = seconds === 21_600 ? 1 : 0;

      assert.equal(f.count(INCIDENTS_SQL), expected);
      assert.equal(f.count(ALERTS_SQL), expected);
    } finally {
      f.database.close();
    }
  });
}

test("an older held copy without a saved deadline uses its matching award", async () => {
  const { f, officer, blade } = await heldBladeReplaced();

  try {
    f.database.exec("UPDATE addon_awards SET delivery_due_at = NULL WHERE state = 'held'");
    await f.store(officer, INSTALL_ONE, [given(31, 3100, NAMES.m4, blade)], "2026-09-19T03:00:00.000Z");
    await f.settle("2026-09-19T03:30:00.000Z");
    assert.equal(f.count(INCIDENTS_SQL), 1);
    assert.equal(f.count(ALERTS_SQL), 1);
  } finally {
    f.database.close();
  }
});

const BLADE = { slot: "L:1", item: "Blade of Ages", itemId: 8001 } as const;

const OFFICER_ALERTS_SQL = "SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'addon-late:%' OR id LIKE 'addon-conflict:%'";

const WRONG_SQL = "SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents WHERE kind = 'wrong_delivery'";

function bladeAward(f: Fixture, winner: string | null, inRaid = false) {
  return { seq: 5, kind: "award", at: RAID_START + 2400, slot_key: BLADE.slot, item_id: BLADE.itemId, name: BLADE.item, boss: "One", assigned: true, assigned_member_id: "m3", assigned_in_raid: inRaid,
    season_id: 1, ledger_revision: f.revision(), selected_group: null, contested: false, claimants: [], passes: [], winner, ledger: null };
}

async function bladeNight(winner: string | null, extra: readonly RawEvent[] = []) {
  const f = await openFixture();

  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (42, 'm3', 'Pine', 'Wood', 'priest', 'holy', 'healer', 0)").run();

  await legacyAssignment(f.d1, { itemId: BLADE.itemId, itemName: BLADE.item, memberId: "m3" });
  const officer = await f.device("officer");

  await f.store(officer, INSTALL_ONE, [roster(1, 600, [NAMES.m1, NAMES.m2, NAMES.m4, NAMES.m5]), lootSeen(2, 2340, "One", [{ ...BLADE, quality: 5 }]), bladeAward(f, winner), ...extra], afterEnd(MINUTE));

  return { f, officer };
}

async function collectingHeldBlade() {
  const night = await bladeNight(NAMES.m3);

  assert.equal((await night.f.settle(afterEnd(11 * MINUTE))).outcome, "waiting");
  assert.deepEqual(night.f.awardStates(), ["L:1 held"]);

  return night;
}

const lootOf = (f: Fixture, item: string) => f.rows("SELECT c.member_id FROM loot l JOIN characters c ON c.id = l.character_id WHERE l.item_name = ?", item);

type SlotChange = "a Cloak replaces the slot" | "the award is invalidated";

function changeSlot(f: Fixture, change: SlotChange): readonly RawEvent[] {
  if (change === "the award is invalidated") {
    f.database.exec("UPDATE addon_events SET valid = 0 WHERE raid_id = 1 AND kind = 'award'");

    return [];
  }

  return [{ ...award(30, 2400 + 20_000, { ...CLOAK, slot: BLADE.slot, order: 1, revision: f.revision(), winner: null }), assigned: false }];
}

for (const change of ["a Cloak replaces the slot", "the award is invalidated"] as const) {
  test(`a held Blade that the raid still collects, after ${change}, is a wrong delivery when it is given to another player inside its time limit: one incident, one alert, none more at the close`, async () => {
    const { f, officer } = await collectingHeldBlade();

    try {
      await f.store(officer, INSTALL_ONE, [...changeSlot(f, change), given(31, 3100, NAMES.m4, BLADE)], afterEnd(20 * MINUTE));
      const open = await f.settle(afterEnd(26 * MINUTE));

      assert.notEqual(open.outcome, "retry");
      assert.deepEqual(f.rows(WRONG_SQL), [{ kind: "wrong_delivery", slot_key: BLADE.slot, from_member_id: "m3", to_member_id: "m4" }]);
      assert.equal(f.count(OFFICER_ALERTS_SQL), 1);
      assert.deepEqual(lootOf(f, BLADE.item), [], "nothing is booked for the wrong player");

      assert.notEqual((await f.settleAll(DEADLINE)).outcome, "retry");
      await f.settle(afterEnd(7 * 60 * MINUTE));
      assert.equal(f.count(INCIDENTS_SQL), 1, "the close adds no incident");
      assert.equal(f.count(OFFICER_ALERTS_SQL), 1, "the close adds no alert");
    } finally {
      f.database.close();
    }
  });

  test(`a held Blade that the raid still collects, after ${change}, is booked when it is given to its member inside its time limit`, async () => {
    const { f, officer } = await collectingHeldBlade();

    try {
      await f.store(officer, INSTALL_ONE, [...changeSlot(f, change), roster(20, 3000, EVERYONE), given(31, 3100, NAMES.m3, BLADE)], afterEnd(20 * MINUTE));
      await f.settle(afterEnd(26 * MINUTE));

      assert.deepEqual(f.awardStates(), ["L:1 delivered"]);
      assert.deepEqual(lootOf(f, BLADE.item), [{ member_id: "m3" }]);
      assert.equal(f.count(INCIDENTS_SQL), 0);
      assert.equal(f.count(OFFICER_ALERTS_SQL), 0);
      assert.notEqual((await f.settleAll(DEADLINE)).outcome, "retry");
      assert.deepEqual(lootOf(f, BLADE.item), [{ member_id: "m3" }], "the close books it once");
    } finally {
      f.database.close();
    }
  });

  test(`a held Blade that the raid still collects, after ${change}, ignores a delivery that comes after its own time limit`, async () => {
    const { f, officer } = await collectingHeldBlade();

    try {
      await f.store(officer, INSTALL_ONE, [...changeSlot(f, change), given(31, 2400 + 21_700, NAMES.m4, BLADE), given(32, 2400 + 21_800, NAMES.m3, BLADE)], afterEnd(20 * MINUTE));
      await f.settleAll(DEADLINE);

      assert.equal(f.count(INCIDENTS_SQL), 0);
      assert.equal(f.count(OFFICER_ALERTS_SQL), 0);
      assert.deepEqual(f.awardStates(), ["L:1 held"]);
      assert.deepEqual(lootOf(f, BLADE.item), []);
    } finally {
      f.database.close();
    }
  });
}

async function bookedShieldWithoutAward() {
  const night = await openWrongDeliveryNight();

  night.f.database.exec(`UPDATE addon_events SET valid = 0 WHERE raid_id = 1 AND kind = 'award' AND json_extract(payload, '$.slot_key') = '${SHIELD.slot}'`);

  return night;
}

test("a booked Shield whose award vanished is a wrong delivery when it is given to another player while the raid collects: one incident, one alert, none more at the close", async () => {
  const { f, officer, loser } = await bookedShieldWithoutAward();

  try {
    await f.store(officer, INSTALL_ONE, [given(60, 2520, NAMES[loser], SHIELD)], afterEnd(20 * MINUTE));
    const open = await f.settle(afterEnd(26 * MINUTE));

    assert.equal(open.outcome, "waiting");
    assert.deepEqual(f.rows(WRONG_SQL).map(row => row["slot_key"]), [SHIELD.slot]);
    assert.equal(f.count(ALERTS_SQL), 1);
    assert.equal(open.jobIds.length, 1);

    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
    assert.equal(f.count(SHIELD_INCIDENTS_SQL), 1);
    assert.equal(f.count(ALERTS_SQL), 1);
  } finally {
    f.database.close();
  }
});

test("a booked Shield whose award vanished is a wrong delivery when the officer who took over gives it to another player while the raid collects", async () => {
  const { f, loser } = await bookedShieldWithoutAward();

  try {
    const standin = await f.device("standin");
    const group = [...EVERYONE, OFFICER_NAMES.officer, OFFICER_NAMES.standin];

    await f.data.storeEvents(standin, INSTALL_TWO, [roster(1, 600, group), roster(2, 2300, group), handoff(3, 2380, OFFICER_NAMES.standin, OFFICER_NAMES.officer), given(4, 2520, NAMES[loser], SHIELD)], afterEnd(20 * MINUTE));
    await f.settle(afterEnd(26 * MINUTE));

    assert.deepEqual(f.rows(WRONG_SQL).map(row => row["slot_key"]), [SHIELD.slot]);
    assert.equal(f.count(ALERTS_SQL), 1);
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
    assert.equal(f.count(SHIELD_INCIDENTS_SQL), 1);
    assert.equal(f.count(ALERTS_SQL), 1);
  } finally {
    f.database.close();
  }
});

function manualShield(f: Fixture, memberCharacter: 1 | 2 | 3) {
  f.database.prepare("INSERT INTO loot (raid_id, character_id, item_id, item_name, boss, awarded_by, reason, awarded_at, interaction_id) VALUES (1, ?, NULL, 'Shield', 'One', 'officer', 'Officer record', '2026-09-18T19:30:00.000Z', 'manual-1')").run(memberCharacter);
}

const INCIDENT_KINDS_SQL = `SELECT kind, source_key FROM loot_incidents WHERE slot_key = '${SHIELD.slot}' ORDER BY kind`;

const SHIELD_INCIDENTS_SQL = `SELECT COUNT(*) AS n FROM loot_incidents WHERE slot_key = '${SHIELD.slot}'`;

test("a manual record and a wrong delivery of the same upload are two incidents with their own causes, and one alert", async () => {
  const { f, officer, events, loser } = await shieldNight();

  try {
    manualShield(f, 3);
    await f.store(officer, INSTALL_ONE, [...events, given(4, 2420, NAMES[loser], SHIELD)], afterEnd(MINUTE));
    const result = await f.settle(afterEnd(11 * MINUTE));

    assert.equal(result.outcome, "settled");
    const rows = f.rows(INCIDENT_KINDS_SQL);

    assert.deepEqual(rows.map(row => row["kind"]), ["conflict", "wrong_delivery"]);
    assert.equal(new Set(rows.map(row => row["source_key"])).size, 2, "no shared source key");
    assert.equal(f.count(ALERTS_SQL), 1);

    await f.store(officer, INSTALL_ONE, [given(41, 2430, NAMES[loser], SHIELD)], afterEnd(30 * MINUTE));
    await f.settle(afterEnd(31 * MINUTE));
    assert.equal(f.count(INCIDENTS_SQL), 2, "a later report adds none");
    assert.equal(f.count(ALERTS_SQL), 1);
  } finally {
    f.database.close();
  }
});

for (const phase of ["while the raid collects", "after the close"] as const) {
  test(`a Shield booked with a manual record still gets its wrong delivery incident when it is given to another player ${phase}`, async () => {
    const closed = phase === "after the close";
    const night = await shieldNight();
    const { f, officer, events, loser } = night;

    try {
      manualShield(f, 3);

      if (closed) {
        await f.store(officer, INSTALL_ONE, events, afterEnd(MINUTE));
        assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "settled");
      } else {
        f.claim("m3", "Ring", "main");
        const decided = (await f.night()).decide("ordinary", "main", ["m3"]);

        await f.store(officer, INSTALL_ONE, [...events, award(50, 2500, { ...RING, order: 2, revision: f.revision(), ...decided.fields })], afterEnd(MINUTE));
        assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "waiting", "the Ring keeps the raid open");
      }

      assert.deepEqual(f.rows(INCIDENT_KINDS_SQL).map(row => row["kind"]), ["conflict"], "the manual record has its incident");

      await f.store(officer, INSTALL_ONE, [given(70, 2530, NAMES[loser], SHIELD)], afterEnd(30 * MINUTE));
      await f.settle(afterEnd(36 * MINUTE));

      const rows = f.rows(INCIDENT_KINDS_SQL);

      assert.deepEqual(rows.map(row => row["kind"]), ["conflict", "wrong_delivery"]);
      assert.equal(new Set(rows.map(row => row["source_key"])).size, 2);
      assert.equal(f.count(ALERTS_SQL), 1);

      await f.settleAll(DEADLINE);
      await f.settle(afterEnd(7 * 60 * MINUTE));
      assert.equal(f.count(SHIELD_INCIDENTS_SQL), 2);
      assert.equal(f.count(ALERTS_SQL), 1);
    } finally {
      f.database.close();
    }
  });
}

test("an old wrong delivery incident with the source key of the slot still stops a second one", async () => {
  const { f, officer, events, loser } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events, afterEnd(MINUTE));
    assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "settled");
    f.database.prepare(`INSERT INTO loot_incidents (kind, raid_id, item_name, slot_key, summary, source, source_key, recorded_at)
      VALUES ('wrong_delivery', 1, 'Shield', ?, 'Already reported', 'settlement', ?, ?)`)
      .run(SHIELD.slot, `settlement:${SHIELD.slot}`, afterEnd(12 * MINUTE));

    await f.store(officer, INSTALL_ONE, [given(41, 2430, NAMES[loser], SHIELD)], afterEnd(30 * MINUTE));
    await f.settle(afterEnd(31 * MINUTE));
    assert.equal(f.count(INCIDENTS_SQL), 1);
    assert.equal(f.count(ALERTS_SQL), 0);
  } finally {
    f.database.close();
  }
});

test("an assigned Blade with no winner name and no delivery is held for its member, and the hold leaves the receiving character open", async () => {
  const { f } = await bladeNight(null);

  try {
    assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "waiting");
    assert.deepEqual(f.rows("SELECT state, winner_member_id, winner_name FROM addon_awards"), [{ state: "held", winner_member_id: "m3", winner_name: null }]);
    assert.match(String(f.rows("SELECT note FROM addon_awards")[0]?.["note"]), /Cedar Moss/u);
  } finally {
    f.database.close();
  }
});

test("an assigned Blade with no winner name that its member gets in the same upload is booked, not held", async () => {
  const { f } = await bladeNight(null, [roster(20, 3000, EVERYONE), given(31, 3100, NAMES.m3, BLADE)]);

  try {
    await f.settle(afterEnd(11 * MINUTE));
    assert.deepEqual(f.awardStates(), ["L:1 delivered"]);
    assert.deepEqual(lootOf(f, BLADE.item), [{ member_id: "m3" }]);
    assert.equal(f.count(INCIDENTS_SQL), 0);
  } finally {
    f.database.close();
  }
});

test("an assigned Blade with no winner name that goes to another player in the same upload is a wrong delivery, not a hold", async () => {
  const { f } = await bladeNight(null, [given(31, 3100, NAMES.m4, BLADE)]);

  try {
    await f.settle(afterEnd(11 * MINUTE));
    assert.deepEqual(f.awardStates(), ["L:1 conflict"]);
    assert.deepEqual(f.rows(WRONG_SQL), [{ kind: "wrong_delivery", slot_key: BLADE.slot, from_member_id: "m3", to_member_id: "m4" }]);
    assert.equal(f.count(OFFICER_ALERTS_SQL), 1);
    assert.deepEqual(lootOf(f, BLADE.item), []);
  } finally {
    f.database.close();
  }
});

for (const saved of ["a name that the addon sent", "an older row with no winner name"] as const) {
  test(`a held Blade with ${saved} is a wrong delivery when it is given to another player while the raid collects, and a booking when its member gets it`, async () => {
    for (const to of [NAMES.m4, NAMES.m3]) {
      const { f, officer } = saved === "a name that the addon sent" ? await bladeNight(NAMES.m3) : await bladeNight(null);

      try {
        await f.settle(afterEnd(11 * MINUTE));
        assert.deepEqual(f.awardStates(), ["L:1 held"]);

        if (saved !== "a name that the addon sent") assert.deepEqual(f.rows("SELECT winner_name FROM addon_awards WHERE state = 'held'"), [{ winner_name: null }]);
        await f.store(officer, INSTALL_ONE, [roster(20, 3000, EVERYONE), given(31, 3100, to, BLADE)], afterEnd(20 * MINUTE));
        await f.settle(afterEnd(26 * MINUTE));

        if (to === NAMES.m4) {
          assert.equal(f.count(INCIDENTS_SQL), 1);
          assert.deepEqual(f.rows(WRONG_SQL), [{ kind: "wrong_delivery", slot_key: BLADE.slot, from_member_id: "m3", to_member_id: "m4" }]);
          assert.equal(f.count(OFFICER_ALERTS_SQL), 1);
        } else {
          assert.deepEqual(f.awardStates(), ["L:1 delivered"]);
          assert.deepEqual(lootOf(f, BLADE.item), [{ member_id: "m3" }]);
          assert.equal(f.count(INCIDENTS_SQL), 0);
        }
      } finally {
        f.database.close();
      }
    }
  });
}

test("a held Blade with no winner name is a wrong delivery after the close, and a delivery after its time limit is none", async () => {
  for (const at of [3100, 2400 + 21_700]) {
    const { f, officer } = await bladeNight(null);

    try {
      assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
      assert.deepEqual(f.rows("SELECT winner_name FROM addon_awards WHERE state = 'held'"), [{ winner_name: null }]);
      await f.store(officer, INSTALL_ONE, [given(31, at, NAMES.m4, BLADE)], "2026-09-19T03:00:00.000Z");
      await f.settle("2026-09-19T03:30:00.000Z");

      assert.equal(f.count(INCIDENTS_SQL), at === 3100 ? 1 : 0);
      assert.equal(f.count(OFFICER_ALERTS_SQL), at === 3100 ? 1 : 0);
    } finally {
      f.database.close();
    }
  }
});

test("a manual trade note of a copy with no winner is still no delivery and no incident, and the books stay", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const rag = { slot: "Chest-0-5:1", item: "Rag", itemId: 7004 };

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(3, 2400, { ...rag, order: 1, revision: f.revision(), winner: null, ledger: null, boss: "" }), { ...given(4, 2410, NAMES.m4, rag), how: "manual_unclaimed" }]);
    const before = f.accounts();

    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["Chest-0-5:1 unclaimed"]);
    assert.equal(f.count(INCIDENTS_SQL), 0);
    assert.deepEqual(f.accounts().filter(row => !row.includes(" m5 ")), before.filter(row => !row.includes(" m5 ")));
  } finally {
    f.database.close();
  }
});

test("a resolved manual incident from an older release does not hide a later wrong delivery", async () => {
  const { f, officer, events, loser } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events, afterEnd(MINUTE));
    assert.equal((await f.settle(afterEnd(11 * MINUTE))).outcome, "settled");
    f.database.prepare(`INSERT INTO loot_incidents (kind, raid_id, item_name, slot_key, summary, source, source_key, recorded_at, resolution, resolved_by, resolved_at)
      VALUES ('conflict', 1, 'Shield', ?, 'Manual record already exists', 'settlement', ?, ?, 'Reviewed', 'officer', ?)`)
      .run(SHIELD.slot, `settlement:${SHIELD.slot}`, afterEnd(11 * MINUTE), afterEnd(12 * MINUTE));

    for (const seq of [41, 42]) {
      await f.store(officer, INSTALL_ONE, [given(seq, 2430, NAMES[loser], SHIELD)], afterEnd(seq * MINUTE));
      await f.settle(afterEnd((seq + 1) * MINUTE));
    }

    assert.deepEqual(f.rows(INCIDENT_KINDS_SQL).map(row => row["kind"]), ["conflict", "wrong_delivery"]);
    assert.equal(f.count(ALERTS_SQL), 1);
  } finally {
    f.database.close();
  }
});

test("an unnamed assignment keeps the actual receiving character when the same delivery is uploaded again", async () => {
  const { f, officer } = await bladeNight(null, [given(31, 3100, "Pine Wood", BLADE)]);

  try {
    await f.settle(afterEnd(11 * MINUTE));
    assert.deepEqual(f.awardStates(), ["L:1 delivered"]);
    await f.store(officer, INSTALL_ONE, [given(32, 3101, "Pine Wood", BLADE)], afterEnd(30 * MINUTE));
    await f.settle(afterEnd(36 * MINUTE));
    assert.deepEqual(f.rows(WRONG_SQL), []);
    assert.deepEqual(f.rows("SELECT winner_name FROM addon_awards WHERE slot_key = 'L:1'"), [{ winner_name: "Pine Wood" }]);
  } finally {
    f.database.close();
  }
});

for (const [label, winner] of [["an unnamed hold", null], ["a hold that names the main", NAMES.m3]] as const) {
  test(`${label} accepts the assigned member's alt after the original award disappears`, async () => {
    const { f, officer } = await bladeNight(winner);

    try {
      await f.settle(afterEnd(11 * MINUTE));
      assert.deepEqual(f.awardStates(), ["L:1 held"]);
      changeSlot(f, "the award is invalidated");
      await f.store(officer, INSTALL_ONE, [given(31, 3100, "Pine Wood", BLADE)], afterEnd(20 * MINUTE));
      await f.settle(afterEnd(26 * MINUTE));
      assert.deepEqual(f.awardStates(), ["L:1 delivered"]);
      assert.deepEqual(f.rows("SELECT winner_name FROM addon_awards WHERE slot_key = 'L:1'"), [{ winner_name: "Pine Wood" }]);
      assert.equal(f.count(INCIDENTS_SQL), 0);
    } finally {
      f.database.close();
    }
  });

  test(`${label} reported after close raises no alert for the assigned member's alt`, async () => {
    const { f, officer } = await bladeNight(winner);

    try {
      assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
      await f.store(officer, INSTALL_ONE, [given(31, 3100, "Pine Wood", BLADE)], "2026-09-19T03:00:00.000Z");
      await f.settle("2026-09-19T03:30:00.000Z");
      assert.equal(f.count(INCIDENTS_SQL), 0);
      assert.equal(f.count(OFFICER_ALERTS_SQL), 0);
      assert.deepEqual(f.awardStates(), ["L:1 held"]);
    } finally {
      f.database.close();
    }
  });
}

test("a duplicate claim position on a replacement cannot block a held assignment", async () => {
  const { f, officer } = await collectingHeldBlade();

  try {
    const other = award(29, 2500, { ...SHIELD, order: 1, revision: f.revision(), winner: null });

    await f.store(officer, INSTALL_ONE, [other, ...changeSlot(f, "a Cloak replaces the slot"), given(31, 3100, NAMES.m3, BLADE)], afterEnd(20 * MINUTE));
    await f.settle(afterEnd(26 * MINUTE));
    assert.deepEqual(lootOf(f, BLADE.item), [{ member_id: "m3" }]);
  } finally {
    f.database.close();
  }
});

test("an absent member gets the assignment on the character that received it after the award", async () => {
  const { f } = await bladeNight(NAMES.m3, [given(4, 2350, NAMES.m3, BLADE), given(6, 2500, "Pine Wood", BLADE)]);

  try {
    await f.settle(afterEnd(11 * MINUTE));
    assert.deepEqual(f.rows("SELECT winner_name FROM addon_awards WHERE slot_key = 'L:1'"), [{ winner_name: "Pine Wood" }]);
    assert.equal(f.count(INCIDENTS_SQL), 0);
  } finally {
    f.database.close();
  }
});

test("a gap before a replacement cannot delay a wrong delivery alert for a booked item", async () => {
  const { f, officer, replacement, loser, upload, run } = await shieldReplacedByCloak(false);

  try {
    await f.store(officer, INSTALL_ONE, [{ ...replacement, order: 3 }, given(71, 2540, NAMES[loser], SHIELD)], upload);
    await f.settle(run);
    assert.equal(f.count(OFFICER_ALERTS_SQL), 1);
  } finally {
    f.database.close();
  }
});

async function assertStillCollecting(f: Fixture, moment: string, label: string) {
  const result = await f.settle(moment);

  assert.ok(result.outcome === "waiting" || result.outcome === "not_due", `${label}: expected waiting or not_due, got ${result.outcome}`);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_raid_settlements WHERE raid_id = 1 AND state = 'collecting'"), 1, `${label}: raid stays collecting`);
  assert.equal(f.count(SUMMARY_SQL), 0, `${label}: no summary yet`);
}

test("an overtime raid group roster keeps the raid collecting so a later overtime award books automatically with no conflict or duplicate", async () => {
  const { f, officer, events, winner } = await shieldNight();

  try {
    const baseRevision = f.revision();

    f.claim("m3", "Ring", "main");
    const ring = (await f.night()).decide("ordinary", "main", ["m3"]);

    await f.store(officer, INSTALL_ONE, [...events, roster(20, 7860, EVERYONE)], afterEnd(12 * MINUTE));
    await assertStillCollecting(f, afterEnd(17 * MINUTE), "at upload quiet time after +11m overtime roster");

    await f.store(officer, INSTALL_ONE, [
      roster(49, 8640, EVERYONE),
      award(50, 8700, { ...RING, order: 2, revision: baseRevision, ...ring.fields }),
      given(51, 8710, NAMES.m3, RING),
    ], afterEnd(30 * MINUTE));

    await assertStillCollecting(f, afterEnd(35 * MINUTE), "at upload quiet time after overtime Ring upload");
    await assertStillCollecting(f, afterEnd(41 * MINUTE), "after first overtime roster grace but before latest overtime roster grace");
    await assertStillCollecting(f, afterEnd(54 * MINUTE - 1), "one second before latest overtime roster grace ends");

    assert.ok((await f.settlement.dueRaids(afterEnd(54 * MINUTE))).includes(1), "raid is due once latest overtime roster grace ends");
    assert.equal((await f.settle(afterEnd(54 * MINUTE))).outcome, "settled");
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`, `${RING.slot} delivered`]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 2);
    assert.deepEqual(lootOf(f, SHIELD.item), [{ member_id: winner }]);
    assert.deepEqual(lootOf(f, RING.item), [{ member_id: "m3" }]);
    assert.equal(f.count(INCIDENTS_SQL), 0);
    assert.equal(f.count(OFFICER_ALERTS_SQL), 0);
    assert.equal(f.count(SUMMARY_SQL), 1);

    const repeat = await f.settle(afterEnd(55 * MINUTE));

    assert.equal(repeat.outcome, "busy");
    assert.deepEqual(repeat.jobIds, []);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 2);
    assert.equal(f.count(INCIDENTS_SQL), 0);
    assert.equal(f.count(OFFICER_ALERTS_SQL), 0);
    assert.equal(f.count(SUMMARY_SQL), 1);
  } finally {
    f.database.close();
  }
});

test("a real raid group roster at the scheduled end keeps the raid collecting for 30 minutes and then settles", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, [...events, roster(20, 7200, EVERYONE)], afterEnd(MINUTE));

    await assertStillCollecting(f, afterEnd(10 * MINUTE), "at normal 10-minute early settlement time");
    await assertStillCollecting(f, afterEnd(30 * MINUTE - 1), "one second before 30-minute overtime grace ends");

    assert.ok((await f.settlement.dueRaids(afterEnd(30 * MINUTE))).includes(1));
    assert.equal((await f.settle(afterEnd(30 * MINUTE))).outcome, "settled");
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
    assert.equal(f.count(SUMMARY_SQL), 1);
  } finally {
    f.database.close();
  }
});

test("the six-hour deadline still caps the overtime grace after a late raid group roster", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, [...events, roster(20, 7200 + 6 * 3_600 - 10 * MINUTE, EVERYONE)], afterEnd(6 * 3_600 - 9 * MINUTE));

    await assertStillCollecting(f, afterEnd(6 * 3_600 - 1), "after upload quiet time but before the six-hour deadline");

    assert.ok((await f.settlement.dueRaids(DEADLINE)).includes(1));
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
    assert.equal(f.count(SUMMARY_SQL), 1);
  } finally {
    f.database.close();
  }
});

test("empty or solo rosters after the scheduled end and pre-end rosters do not delay early settlement", async () => {
  const cases: readonly { readonly name: string; readonly extra: readonly RawEvent[]; readonly uploadAt: string; readonly settleAt: string }[] = [
    { name: "empty roster after scheduled end", extra: [roster(20, 7860, [])], uploadAt: afterEnd(12 * MINUTE), settleAt: afterEnd(17 * MINUTE) },
    { name: "solo roster after scheduled end", extra: [roster(20, 7860, [NAMES.m1])], uploadAt: afterEnd(12 * MINUTE), settleAt: afterEnd(17 * MINUTE) },
    { name: "pre-end roster uploaded after scheduled end", extra: [roster(20, 7199, EVERYONE)], uploadAt: afterEnd(12 * MINUTE), settleAt: afterEnd(17 * MINUTE) },
    { name: "ordinary pre-end evidence uploaded right after scheduled end", extra: [roster(20, 7199, EVERYONE)], uploadAt: afterEnd(MINUTE), settleAt: afterEnd(10 * MINUTE) },
  ];

  for (const variant of cases) {
    const { f, officer, events } = await shieldNight();

    try {
      await f.store(officer, INSTALL_ONE, [...events, ...variant.extra], variant.uploadAt);

      assert.equal((await f.settle(variant.settleAt)).outcome, "settled", variant.name);
      assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`], variant.name);
      assert.equal(f.count(SUMMARY_SQL), 1, variant.name);
    } finally {
      f.database.close();
    }
  }
});
