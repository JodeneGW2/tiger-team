import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { PublicStore } from "../../src/stores/public-store.ts";
import { run } from "../run-effect.ts";
import { legacyAssignment, award, claims, DEADLINE, given, INSTALL_ONE, lootSeen, NAMES, openFixture, RAID_START, roster, SETTLE, UPLOAD, type Claimant, type Raider } from "./addon-fixture.ts";
import * as Match from "effect/Match";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const turnAfter = (claimants: readonly Claimant[] | undefined, name: string) => claimants?.find(claimant => claimant.name === name)?.turn_after;

const need = (...members: readonly Raider[]) => members.map(member => ({ name: NAMES[member], claim: "main" as const }));

async function assignBlade(f: Awaited<ReturnType<typeof openFixture>>) {
  const blade = { slot: "L:1", item: "Blade of Ages", itemId: 8001 };

  await legacyAssignment(f.d1, { itemId: blade.itemId, itemName: blade.item, memberId: "m3" });

  const officer = await f.device("officer");
  const absent = [NAMES.m1, NAMES.m2, NAMES.m4, NAMES.m5];
  const before = f.accounts();

  await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, absent), lootSeen(2, 2340, "One", [{ ...blade, quality: 5 }]),
    { seq: 5, kind: "award", at: RAID_START + 2400, slot_key: blade.slot, item_id: blade.itemId, name: blade.item, boss: "One", assigned: true, assigned_member_id: "m3", assigned_in_raid: false,
      season_id: 1, ledger_revision: f.revision(), selected_group: null, contested: false, claimants: [], passes: [], winner: NAMES.m3, ledger: null }], UPLOAD);

  return { officer, absent, before, blade };
}

async function bookShield(f: Awaited<ReturnType<typeof openFixture>>) {
  const officer = await f.device("officer");
  const rule = await f.night();
  const shield = SHIELD;
  f.claim("m1", "Shield", "main");
  f.claim("m2", "Shield", "main");
  const decided = rule.decide("ordinary", "main", ["m1", "m2"]);
  const loser: Raider = decided.winner === "m1" ? "m2" : "m1";

  await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(2, 2400, { ...shield, order: 1, revision: f.revision(), ...decided.fields }), given(3, 2410, NAMES[decided.winner], shield)]);
  assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");

  return { officer, decided, loser, shield };
}

test("finding 1: a later award that was booked first does not turn a valid earlier award into a conflict; the books follow the saved order", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const base = f.revision();
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
    const belt = { slot: "C-2:1", item: "Belt", itemId: 7002 };
    const first = await f.night();
    const ringDecision = first.decide("ordinary", "main", ["m1", "m2"], { deliver: false });
    const beltDecision = first.decide("ordinary", "main", ["m3", "m4"], { deliver: false });
    const later = await f.night();

    later.decide("ordinary", "main", ["m1", "m2"]);
    const beltFixed = later.decide("ordinary", "main", ["m3", "m4"], { deliver: false });

    assert.equal(turnAfter(beltFixed.fields.claimants, NAMES[beltFixed.winner]), Number(turnAfter(beltDecision.fields.claimants, NAMES[beltDecision.winner])) + 1);

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }),
      award(4, 2400, { ...ring, order: 1, revision: base, ...ringDecision.fields }),
      lootSeen(6, 2500, "Two", [belt]), claims(7, 2590, { ...belt, entries: need("m3", "m4") }),
      award(8, 2600, { ...belt, boss: "Two", order: 2, revision: base, ...beltDecision.fields }),
      given(9, 2610, NAMES[beltDecision.winner], belt),
    ]);
    assert.equal((await f.settle(SETTLE)).outcome, "waiting");
    assert.deepEqual(f.awardStates(), ["C-2:1 delivered"], "the Belt books, and the Ring waits for its delivery");

    await f.store(officer, INSTALL_ONE, [
      given(20, 2410, NAMES[ringDecision.winner], ring),
      { ...award(21, 2600, { ...belt, boss: "Two", order: 2, revision: base, ...beltFixed.fields }), revision: 2 },
    ], "2026-09-18T20:50:00.000Z");
    await f.settle("2026-09-18T21:15:00.000Z");

    assert.deepEqual(f.awardStates(), ["C-1:1 delivered", "C-2:1 delivered"], "the Ring is not refused: the Belt moves after it in the saved order");
    const turns = f.rows("SELECT ledger, member_id, turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id IN (?, ?) ORDER BY member_id", ringDecision.winner, beltDecision.winner);
    const ringTurn = turnAfter(ringDecision.fields.claimants, NAMES[ringDecision.winner]);
    const beltTurn = turnAfter(beltFixed.fields.claimants, NAMES[beltFixed.winner]);

    assert.equal(turns.find(row => row["member_id"] === ringDecision.winner)?.["turn"], ringTurn, "the Ring winner has the first new turn");
    assert.equal(turns.find(row => row["member_id"] === beltDecision.winner)?.["turn"], beltTurn, "the Belt winner has the next turn");
    const drop = f.rows("SELECT result FROM qm_drops WHERE slot_key = 'C-2:1'")[0];
    const saved: unknown = JSON.parse(String(drop?.["result"]));

    assert.match(JSON.stringify(saved), new RegExp(`"turn":${String(beltTurn)}`, "u"), "the saved result of the Belt has the corrected turn");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0);
  } finally {
    f.database.close();
  }
});

test("finding 4: an assigned Legendary that is given after its member joined changes held to delivered, with no credit or turn change", async () => {
  const f = await openFixture();

  try {
    const { officer, absent, before, blade } = await assignBlade(f);
    await f.settle(SETTLE);
    assert.deepEqual(f.awardStates(), ["L:1 held"]);

    await f.data.storeEvents(officer, INSTALL_ONE, [roster(20, 3000, [...absent, NAMES.m3]), given(21, 3100, NAMES.m3, { slot: blade.slot, item: blade.item, itemId: blade.itemId })], "2026-09-18T20:50:00.000Z");
    assert.equal((await f.settle("2026-09-18T21:15:00.000Z")).outcome, "settled", "the only award is final, so the raid closes before its deadline");

    assert.deepEqual(f.awardStates(), ["L:1 delivered"]);
    assert.deepEqual(f.rows("SELECT kind, state, winner_member_id FROM addon_awards"), [{ kind: "assigned", state: "delivered", winner_member_id: "m3" }], "one award row: the held row is replaced");
    assert.deepEqual(f.accounts().filter(account => !account.includes(" m5 ")), before.filter(account => !account.includes(" m5 ")), "no credit and no turn changed");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops WHERE state = 'delivered' AND winner_id = 'm3'"), 1);
    const log = (await run(f.d1, Effect.flatMap(PublicStore, store => store.publicLoot({ member_id: "public" })))).loot;

    assert.deepEqual(log.map(row => [row.item_name, row.kind]), [["Blade of Ages", "assigned"]], "the public loot log has the row");
    assert.equal((await f.settleAll(DEADLINE)).outcome, "busy", "a settled raid takes no booking");
    assert.deepEqual(f.awardStates(), ["L:1 delivered"], "the later runs keep it");
  } finally {
    f.database.close();
  }
});

test("must fail: rules 8 and 29: a held Legendary that the writer gives to another player in a later upload becomes a conflict with a wrong delivery incident, in one commit", async () => {
  const f = await openFixture();

  try {
    const { officer, absent, before, blade } = await assignBlade(f);
    await f.settle(SETTLE);
    assert.deepEqual(f.awardStates(), ["L:1 held"]);

    await f.data.storeEvents(officer, INSTALL_ONE, [roster(20, 3000, absent), given(21, 3100, NAMES.m4, { slot: blade.slot, item: blade.item, itemId: blade.itemId })], "2026-09-18T20:50:00.000Z");
    assert.equal((await f.settle("2026-09-18T21:15:00.000Z")).outcome, "settled");

    assert.deepEqual(f.awardStates(), ["L:1 conflict"], "the held item is not lost");
    assert.deepEqual(f.rows("SELECT kind, state, winner_member_id FROM addon_awards"), [{ kind: "assigned", state: "conflict", winner_member_id: null }], "one award row: the held row is replaced");
    assert.deepEqual(f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents"), [{ kind: "wrong_delivery", slot_key: blade.slot, from_member_id: "m3", to_member_id: "m4" }], "one incident, from the assignee to the player who got it");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0, "nothing is booked");
    assert.deepEqual(f.accounts().filter(account => !account.includes(" m5 ")), before.filter(account => !account.includes(" m5 ")), "no credit and no turn changed");
    assert.equal((await f.settleAll(DEADLINE)).outcome, "busy");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 1, "later runs add no second incident");
  } finally {
    f.database.close();
  }
});

test("finding 6: a delivery after the first hour past the scheduled end is linked to the raid of its award, and the award's own time limit decides", async () => {
  async function night(deliveredAt: number) {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const rule = await f.night();
      const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
      const decided = rule.decide("ordinary", "main", ["m1", "m2"], { deliver: false });

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE),
        lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }),
        award(4, 2400, { ...ring, order: 1, revision: f.revision(), ...decided.fields }),
      ], UPLOAD);
      await f.store(officer, INSTALL_ONE, [given(20, deliveredAt, NAMES[decided.winner], ring)], "2026-09-18T22:30:00.000Z");
      await f.settleAll(DEADLINE);

      return { states: f.awardStates(), linked: f.count("SELECT COUNT(*) AS n FROM addon_events WHERE kind = 'given' AND raid_id = 1") };
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await night(11_000), { states: ["C-1:1 delivered"], linked: 1 }, "inside the six hours of the award");
  assert.deepEqual((await night(2400 + 6 * 3_600 + 60)).states, ["C-1:1 undelivered"], "must fail: after the six hours of the award, the delivery does not count");
});

test("finding 7: after the claims close, a revision can only be a factual pass or the undo of one; Pass to Need cannot book", async () => {
  type Variant = "late need ignored" | "late need booked" | "undo of a factual pass";

  async function night(variant: Variant) {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const rule = await f.night();
      const slot = "C-1:1";
      const item = { slot, item: "Helm", itemId: 7100 };

      const original = variant === "undo of a factual pass" ? [{ name: NAMES.m1, claim: "main" as const }, { name: NAMES.m2, claim: "main" as const }] : [{ name: NAMES.m1, claim: "main" as const }, { name: NAMES.m2, claim: "pass" as const, source: "timeout" as const }];

      const revisions = variant === "undo of a factual pass"
        ? [claims(4, 2392, { ...item, revision: 2, entries: [{ name: NAMES.m2, claim: "pass", source: "lm_self", reason: "already-owned" }] }), claims(5, 2394, { ...item, revision: 3, entries: [{ name: NAMES.m2, claim: "main" }] })]
        : [claims(4, 2392, { ...item, revision: 2, entries: [{ name: NAMES.m2, claim: "main", source: "lm_self", reason: "factual-pass" }] })];

      const decided = variant === "late need ignored" ? rule.decide("ordinary", "main", ["m1"], { deliver: false }) : rule.decide("ordinary", "main", ["m1", "m2"], { deliver: false });

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [item]),
        claims(3, 2390, { ...item, revision: 1, entries: original }),
        ...revisions,
        award(6, 2400, { ...item, order: 1, revision: f.revision(), ...decided.fields }),
        given(7, 2410, NAMES[decided.winner], item),
      ]);
      await f.settle();

      return f.awardStates();
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await night("late need ignored"), ["C-1:1 delivered"], "the Need of m2 after the close does not count, so m1 wins alone");
  assert.deepEqual(await night("late need booked"), ["C-1:1 conflict"], "must fail: an award that counts the late Need is not booked");
  assert.deepEqual(await night("undo of a factual pass"), ["C-1:1 delivered"], "the undo of a factual pass restores the locked claim");
});

test("finding 8: a report that gives a booked copy to another player after the final settlement is a wrong delivery incident, and the books stay", async () => {
  const f = await openFixture();

  try {
    const { officer, decided, loser, shield } = await bookShield(f);
    const books = f.accounts();

    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0);

    await f.data.storeEvents(officer, INSTALL_ONE, [given(400, 2420, NAMES[loser], shield)], "2026-09-19T03:00:00.000Z");
    assert.equal((await f.settle("2026-09-19T03:30:00.000Z")).outcome, "busy", "a settled raid is not booked again");
    assert.equal((await f.settle("2026-09-19T03:40:00.000Z")).outcome, "busy");

    assert.deepEqual(f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents"), [{ kind: "wrong_delivery", slot_key: shield.slot, from_member_id: decided.winner, to_member_id: loser }], "one incident, also after a second run");
    assert.deepEqual(f.accounts(), books, "the books do not change");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered"]);
  } finally {
    f.database.close();
  }
});

test("must fail: the maintenance run picks up a settled raid with an upload that no run has read, so a missed kick or two uploads in one minute lose no contradiction", async () => {
  const f = await openFixture();

  try {
    const { officer, loser, shield } = await bookShield(f);
    assert.deepEqual(await f.settlement.dueRaids("2026-09-19T02:00:00.000Z"), [], "a settled raid with no new upload is not due");

    await f.data.storeEvents(officer, INSTALL_ONE, [given(400, 2420, NAMES[loser], shield)], "2026-09-19T03:00:00.000Z");
    assert.deepEqual(await f.settlement.dueRaids("2026-09-19T03:05:00.000Z"), [1], "an upload after the settlement is due");
    assert.equal((await f.settle("2026-09-19T03:05:00.000Z")).outcome, "busy");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 1);
    assert.deepEqual(await f.settlement.dueRaids("2026-09-19T03:10:00.000Z"), [], "the run read the upload");

    await f.data.storeEvents(officer, INSTALL_ONE, [given(401, 2430, NAMES[loser], shield)], "2026-09-19T03:05:30.000Z");
    assert.deepEqual(await f.settlement.dueRaids("2026-09-19T03:10:00.000Z"), [1]);
  } finally {
    f.database.close();
  }
});

test("must fail: rules 8 and 28: a late report to another player with an earlier game time than the saved receipt is a wrong delivery incident, and the books stay", async () => {
  const f = await openFixture();

  try {
    const { officer, decided, loser, shield } = await bookShield(f);
    const books = f.accounts();

    await f.data.storeEvents(officer, INSTALL_ONE, [given(500, 2405, NAMES[loser], shield)], "2026-09-19T03:00:00.000Z");
    assert.equal((await f.settle("2026-09-19T03:30:00.000Z")).outcome, "busy");
    assert.deepEqual(f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents"), [{ kind: "wrong_delivery", slot_key: shield.slot, from_member_id: decided.winner, to_member_id: loser }], "one incident against the saved receipt");
    assert.deepEqual(f.accounts(), books, "the books do not change");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered"]);
  } finally {
    f.database.close();
  }
});

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 };

const BELT = { slot: "Creature-0-2:1", item: "Belt", itemId: 5002 };

async function shieldBookedBeltWaiting() {
  const f = await openFixture();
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
  assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered"], "one copy is booked, and the other keeps the raid collecting");

  return { f, officer, decided, loser };
}

test("must fail: rules 8 and 28: while the raid is still collecting, a later report with an earlier game time that gives a booked copy to another player is an incident", async () => {
  const { f, officer, decided, loser } = await shieldBookedBeltWaiting();

  try {
    const books = f.accounts();

    await f.data.storeEvents(officer, INSTALL_ONE, [given(500, 2405, NAMES[loser], SHIELD)], "2026-09-18T20:50:00.000Z");
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents WHERE slot_key = ?", SHIELD.slot), [{ kind: "wrong_delivery", slot_key: SHIELD.slot, from_member_id: decided.winner, to_member_id: loser }], "one incident against the saved receipt");
    assert.deepEqual(f.accounts().filter(account => account.startsWith("ordinary") && !account.includes(" m3 ")), books.filter(account => account.startsWith("ordinary") && !account.includes(" m3 ")), "the books do not change");
    assert.deepEqual(await f.settlement.dueRaids("2026-09-19T03:00:00.000Z"), [], "the upload is read");
  } finally {
    f.database.close();
  }
});

test("must fail: rules 8 and 28: the final settlement does not mark an upload as read when its evidence came after the receipt limit", async () => {
  const { f, officer, decided, loser } = await shieldBookedBeltWaiting();

  try {
    await f.data.storeEvents(officer, INSTALL_ONE, [given(500, 2405, NAMES[loser], SHIELD)], "2026-09-19T01:00:30.000Z");
    assert.equal((await f.settle("2026-09-19T01:05:00.000Z")).outcome, "settled");
    assert.deepEqual(await f.settlement.dueRaids("2026-09-19T01:10:00.000Z"), [1], "no run read this upload yet");
    assert.equal((await f.settle("2026-09-19T01:10:00.000Z")).outcome, "busy");
    assert.deepEqual(f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents WHERE slot_key = ?", SHIELD.slot), [{ kind: "wrong_delivery", slot_key: SHIELD.slot, from_member_id: decided.winner, to_member_id: loser }]);
    assert.deepEqual(await f.settlement.dueRaids("2026-09-19T01:20:00.000Z"), [], "the late run read it");
  } finally {
    f.database.close();
  }
});

test("must fail: rules 8 and 29: after the final settlement, an in-time delivery of a held Legendary to another player is a wrong delivery incident, and the item stays held", async () => {
  const f = await openFixture();

  try {
    const { officer, before, blade } = await assignBlade(f);
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["L:1 held"]);

    await f.data.storeEvents(officer, INSTALL_ONE, [given(21, 3100, NAMES.m4, { slot: blade.slot, item: blade.item, itemId: blade.itemId })], "2026-09-19T03:00:00.000Z");
    assert.equal((await f.settle("2026-09-19T03:30:00.000Z")).outcome, "busy");
    assert.deepEqual(f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents"), [{ kind: "wrong_delivery", slot_key: blade.slot, from_member_id: "m3", to_member_id: "m4" }], "one incident, from the assignee to the player who got it");
    assert.deepEqual(f.awardStates(), ["L:1 held"], "a settled raid changes no outcome");
    assert.deepEqual(f.accounts().filter(account => !account.includes(" m5 ")), before.filter(account => !account.includes(" m5 ")), "no credit and no turn changed");
    assert.equal((await f.settle("2026-09-19T03:40:00.000Z")).outcome, "busy");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 1, "a later run adds no second incident");
  } finally {
    f.database.close();
  }
});

test("must fail: two uploads with the same receipt time: the second one that is stored after the first run read the first stays unread", async () => {
  const f = await openFixture();

  try {
    const { officer, decided, loser, shield } = await bookShield(f);

    const same = "2026-09-19T03:00:00.000Z";
    await f.data.storeEvents(officer, INSTALL_ONE, [given(400, 2420, NAMES[decided.winner], shield)], same);
    assert.equal((await f.settle("2026-09-19T03:05:00.000Z")).outcome, "busy", "the run reads the first upload");
    assert.deepEqual(await f.settlement.dueRaids("2026-09-19T03:10:00.000Z"), [], "the first upload is read");

    await f.data.storeEvents(officer, INSTALL_ONE, [given(401, 2430, NAMES[loser], shield)], same);
    assert.deepEqual(await f.settlement.dueRaids("2026-09-19T03:10:00.000Z"), [1], "the maintenance run finds the unread upload");
    assert.equal((await f.settle("2026-09-19T03:11:00.000Z")).outcome, "busy");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 1);
    assert.deepEqual(await f.settlement.dueRaids("2026-09-19T03:20:00.000Z"), [], "now both are read");
  } finally {
    f.database.close();
  }
});

test("finding 10: with two loot seasons an unmapped item is held for review, and an item mapped to another season is not booked", async () => {
  type Mapping = "open season" | "no season" | "closed season";

  async function night(mapping: Mapping, now: string) {
    const f = await openFixture();

    try {
      f.database.prepare("INSERT INTO qm_seasons (name, status, seed, started_at, started_by, ledger_revision) VALUES ('Old', 'closed', 'old', '2026-06-01T00:00:00Z', 'gm', 0)").run();
      f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7001, 'Ring', 4, 'ordinary', ?)").run(Match.value(mapping).pipe(
        Match.when("open season", () => 1),
        Match.when("closed season", () => 2),
        Match.orElse(() => null),
      ));
      const officer = await f.device("officer");
      const rule = await f.night();
      const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
      const decided = rule.decide("ordinary", "main", ["m1", "m2"], { deliver: false });

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE),
        lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }),
        award(4, 2400, { ...ring, order: 1, revision: f.revision(), ...decided.fields }),
        given(5, 2410, NAMES[decided.winner], ring),
      ]);
      const known = () => f.accounts().filter(account => !account.includes(" m5 ")).join();
      const before = known();

      await f.settleAll(now);

      return { states: f.awardStates(), booked: known() !== before, incidents: f.count("SELECT COUNT(*) AS n FROM loot_incidents") };
    } finally {
      f.database.close();
    }
  }

  assert.equal((await night("open season", SETTLE)).states.join(), "C-1:1 delivered", "an item that is mapped to the open season books");
  assert.deepEqual(await night("no season", SETTLE), { states: [], booked: false, incidents: 0 }, "an unmapped item waits for an officer to map it, and books nothing");
  assert.deepEqual(await night("no season", DEADLINE), { states: [], booked: false, incidents: 0 }, "rule 18: the award waits for the mapping, also after the deadline, with no conflict and no booking");
  assert.deepEqual(await night("closed season", SETTLE), { states: ["C-1:1 conflict"], booked: false, incidents: 1 }, "an item of another season is not booked in the open season");
});
