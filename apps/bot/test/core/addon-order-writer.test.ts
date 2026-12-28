import assert from "node:assert/strict";
import { test } from "node:test";
import { ALREADY_WON_REASON } from "../../src/domain/addon-settlement.ts";
import { savedBatchOrder } from "../../src/domain/addon-events.ts";
import { fnv1a32 } from "../../src/stores/addon-wire.ts";
import { award, EVERYONE, claims, DEADLINE, given, handoff, INSTALL_ONE, INSTALL_TWO, lootSeen, NAMES, OFFICER_NAMES, openFixture, roster, savedOrder, UPLOAD, type Raider } from "./addon-fixture.ts";
import * as Match from "effect/Match";

const GROUP = [...EVERYONE, OFFICER_NAMES.officer, OFFICER_NAMES.standin];

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 } as const;

const HELM = { item: "Helm", itemId: 8001 } as const;

const need = (...members: readonly Raider[]) => members.map(member => ({ name: NAMES[member], claim: "main" as const }));

const LATE = "2026-09-19T01:30:00.000Z";

test("the saved batch order uses FNV-1a and the published test vectors", () => {
  assert.equal(fnv1a32(""), 2_166_136_261);
  assert.equal(fnv1a32("a"), 3_826_002_220);
  assert.equal(fnv1a32("1:57:Ragnaros:Creature-0-4372-409-11502-0000:1"), 3_892_959_406);
  assert.equal(fnv1a32("1:57:Ragnaros:Creature-0-4372-409-11502-0000:2"), 3_876_181_787);
  assert.equal(fnv1a32("1:57:Ragnaros:Creature-0-4372-409-11502-0000:3"), 3_859_404_168);

  const items = [1, 2, 3].map(slot => ({ slotKey: `Creature-0-4372-409-11502-0000:${slot}`, itemId: slot, itemName: slot === 1 ? "Crown" : `Item ${slot}`, quality: null }));
  const order = savedBatchOrder({ boss: "Ragnaros", items }, item => item.itemName === "Crown", { raidId: 1, ledgerRevision: 57 });

  assert.deepEqual(order, ["Creature-0-4372-409-11502-0000:1", "Creature-0-4372-409-11502-0000:3", "Creature-0-4372-409-11502-0000:2"], "the prized Crown first, with the highest key; then the lower key first");
  assert.deepEqual(order, savedOrder("Ragnaros", items.map(item => ({ slot: item.slotKey, prized: item.itemName === "Crown" })), 57), "the bot and the independent oracle of the tests agree");
});

test("must fail: a second settlement run still knows the winner of copy 1 that an earlier run booked", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const rule = await f.night();
    const first = rule.decide("ordinary", "main", ["m1", "m2"]);
    const loser: Raider = first.winner === "m1" ? "m2" : "m1";
    const second = rule.decide("ordinary", "main", [loser], { outside: [{ name: NAMES[first.winner], claim: "main", group: "main", included: false, reason: ALREADY_WON_REASON }] });
    const [one = "", two = ""] = savedOrder("One", [{ slot: "C-1:1" }, { slot: "C-1:2" }], f.revision());

    await f.data.storeEvents(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      lootSeen(2, 2300, "One", [{ slot: one, ...HELM }, { slot: two, ...HELM }]),
      claims(3, 2390, { slot: one, ...HELM, entries: need("m1", "m2") }),
      claims(4, 2390, { slot: two, ...HELM, entries: need("m1", "m2") }),
      award(5, 2400, { slot: one, ...HELM, order: 1, revision: f.revision(), ...first.fields }),
      given(6, 2410, NAMES[first.winner], { slot: one, ...HELM }),
      award(7, 2420, { slot: two, ...HELM, order: 2, revision: f.revision(), ...second.fields }),
    ], UPLOAD);
    assert.equal((await f.settle()).outcome, "waiting", "copy 2 waits for its delivery");
    assert.deepEqual(f.awardStates(), [`${one} delivered`]);

    await f.data.storeEvents(officer, INSTALL_ONE, [given(8, 2430, NAMES[second.winner], { slot: two, ...HELM })], "2026-09-18T20:45:00.000Z");
    await f.settle("2026-09-18T21:10:00.000Z");
    assert.deepEqual(f.awardStates(), [`${one} delivered`, `${two} delivered`], "the winner of copy 1 stays out of copy 2 in the second run");
  } finally {
    f.database.close();
  }
});

test("must fail: evidence that arrives after the deadline never changes the result, also when the job runs late", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const shield = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);

    await f.data.storeEvents(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE), lootSeen(2, 2340, "One", [SHIELD]), claims(3, 2390, { ...SHIELD, entries: need("m1", "m2") }),
      award(4, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }),
    ], UPLOAD);
    await f.data.storeEvents(officer, INSTALL_ONE, [given(5, 2410, NAMES[shield.winner], SHIELD)], "2026-09-19T01:30:00.000Z");
    assert.equal((await f.settle("2026-09-19T02:00:00.000Z")).outcome, "settled");
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} undelivered`], "the result at the deadline: no delivery came by then");
  } finally {
    f.database.close();
  }
});

test("must fail: a roster or a claims event written after the award in the same second never applies to it", async () => {
  async function night(late: "roster" | "claims") {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const shield = (await f.night()).decide("ordinary", "main", ["m1"]);

      const after = late === "roster"
        ? roster(6, 2400, EVERYONE)
        : claims(6, 2400, { ...SHIELD, entries: need("m1", "m2") });

      await f.data.storeEvents(officer, INSTALL_ONE, [
        roster(1, 600, late === "roster" ? [NAMES.m1, NAMES.m3] : EVERYONE), lootSeen(2, 2340, "One", [SHIELD]), claims(3, 2390, { ...SHIELD, entries: need(...(late === "roster" ? ["m1", "m2"] as const : ["m1"] as const)) }),
        award(4, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }),
        after,
        given(7, 2410, NAMES.m1, SHIELD),
      ], UPLOAD);
      await f.settle();

      return f.awardStates();
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await night("roster"), [`${SHIELD.slot} delivered`], "the roster after the award does not add m2 to its group");
  assert.deepEqual(await night("claims"), [`${SHIELD.slot} delivered`], "the claims event after the award does not change its claims");
});

test("must fail: a delivery written before the award, in the same second, does not confirm it", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const shield = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);

    await f.data.storeEvents(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE), lootSeen(2, 2340, "One", [SHIELD]), claims(3, 2390, { ...SHIELD, entries: need("m1", "m2") }),
      given(4, 2400, NAMES[shield.winner], SHIELD),
      award(5, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }),
    ], UPLOAD);
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} undelivered`]);
  } finally {
    f.database.close();
  }
});

test("must fail: the writer is the install of the first loot window, not of the first award", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const standin = await f.device("standin");
    const shield = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
    const loser: Raider = shield.winner === "m1" ? "m2" : "m1";

    await f.data.storeEvents(standin, INSTALL_TWO, [roster(1, 600, GROUP), claims(2, 2380, { ...SHIELD, entries: need(loser) }), award(3, 2385, { ...SHIELD, order: 1, revision: f.revision(), winner: NAMES[loser] })], UPLOAD);
    await f.data.storeEvents(officer, INSTALL_ONE, [
      roster(1, 600, GROUP), lootSeen(2, 2340, "One", [SHIELD]), claims(3, 2390, { ...SHIELD, entries: need("m1", "m2") }),
      award(4, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(5, 2410, NAMES[shield.winner], SHIELD),
    ], UPLOAD);
    await f.settle();
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
    assert.deepEqual(f.rows("SELECT winner_member_id FROM addon_awards"), [{ winner_member_id: shield.winner }]);
  } finally {
    f.database.close();
  }
});

test("must fail: a handoff counts only from the writer, to the officer of the device, in the raid; the writer's own evidence of that second stays", async () => {
  async function night(take: { readonly from: string | null; readonly to: string }, standinOffline: readonly string[] | "same second" = []) {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const standin = await f.device("standin");
      const shield = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);

      await f.data.storeEvents(officer, INSTALL_ONE, [
        roster(1, 600, GROUP), lootSeen(2, 2340, "One", [SHIELD]), claims(3, 2390, { ...SHIELD, entries: need("m1", "m2") }),
        award(4, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(5, 2410, NAMES[shield.winner], SHIELD),
      ], UPLOAD);

      const handoffRows = standinOffline === "same second"
        ? [roster(1, 600, GROUP), handoff(2, 2410, take.to, take.from)]
        : [roster(1, 600, GROUP), roster(2, 2300, GROUP, standinOffline), handoff(3, 2380, take.to, take.from)];

      await f.data.storeEvents(standin, INSTALL_TWO, handoffRows, UPLOAD);
      await f.settle(DEADLINE);

      return f.awardStates();
    } finally {
      f.database.close();
    }
  }

  const delivered = [`${SHIELD.slot} delivered`];

  assert.deepEqual(await night({ from: NAMES.m2, to: OFFICER_NAMES.standin }), delivered, "from is not the writer: the officer stays the writer");
  assert.deepEqual(await night({ from: null, to: OFFICER_NAMES.standin }), delivered, "a handoff with no from does not take over a raid that has a writer");
  assert.deepEqual(await night({ from: OFFICER_NAMES.officer, to: OFFICER_NAMES.officer }), delivered, "to is not a character of the officer whose device sent it");
  assert.deepEqual(await night({ from: OFFICER_NAMES.officer, to: "Nobody Here" }), delivered, "to is not in the raid");

  assert.deepEqual(await night({ from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin }, [OFFICER_NAMES.standin]), delivered, "to is in the group but offline: the original writer stays");
  assert.notDeepEqual(await night({ from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin }), delivered, "to is online in the group: the handoff is valid, so the old writer's award is not used");

  assert.deepEqual(await night({ from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin }, "same second"), delivered);
});

test("must fail: two awards with one position of the saved order are both refused", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const rule = await f.night();
    const ring = rule.decide("ordinary", "main", ["m1"]);
    const belt = rule.decide("ordinary", "main", ["m3"]);

    await f.data.storeEvents(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      lootSeen(2, 2300, "One", [{ slot: "A:1", item: "Ring", itemId: 1 }]), claims(3, 2390, { slot: "A:1", item: "Ring", itemId: 1, entries: need("m1") }),
      award(4, 2400, { slot: "A:1", item: "Ring", itemId: 1, order: 1, revision: f.revision(), ...ring.fields }), given(5, 2410, NAMES.m1, { slot: "A:1", item: "Ring", itemId: 1 }),
      lootSeen(6, 2500, "Two", [{ slot: "B:1", item: "Belt", itemId: 2 }]), claims(7, 2590, { slot: "B:1", item: "Belt", itemId: 2, entries: need("m3") }),
      award(8, 2600, { slot: "B:1", item: "Belt", itemId: 2, order: 1, revision: f.revision(), ...belt.fields }), given(9, 2610, NAMES.m3, { slot: "B:1", item: "Belt", itemId: 2 }),
    ], UPLOAD);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["A:1 conflict", "B:1 conflict"]);
    assert.match(String(f.rows("SELECT note FROM addon_awards WHERE slot_key = 'A:1'")[0]?.["note"]), /same position 1/u);
  } finally {
    f.database.close();
  }
});

test("must fail: the awards of one loot window follow the shuffle of the saved seed, or none is booked", async () => {
  async function night(order: "saved" | "reversed") {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const rule = await f.night();
      const items = [{ slot: "W-1:1", item: "Ring", itemId: 1 }, { slot: "W-1:2", item: "Belt", itemId: 2 }];
      const saved = savedOrder("One", items, f.revision());
      const sequence = order === "saved" ? saved : [...saved].reverse();
      const [first, second] = sequence.map(slot => items.find(item => item.slot === slot) ?? items[0]);

      if (first === undefined || second === undefined) throw new Error("two items");
      const one = rule.decide("ordinary", "main", ["m1"]);
      const two = rule.decide("ordinary", "main", ["m3"]);

      await f.data.storeEvents(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", items),
        claims(3, 2390, { ...first, entries: need("m1") }), claims(4, 2390, { ...second, entries: need("m3") }),
        award(5, 2400, { ...first, order: 1, revision: f.revision(), ...one.fields }), given(6, 2410, NAMES.m1, first),
        award(7, 2420, { ...second, order: 2, revision: f.revision(), ...two.fields }), given(8, 2430, NAMES.m3, second),
      ], UPLOAD);
      await f.settle();

      return f.awardStates().map(line => line.split(" ")[1]);
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await night("saved"), ["delivered", "delivered"]);
  assert.deepEqual(await night("reversed"), ["conflict", "conflict"]);
});

test("must fail: an award of a PC that is not the writer fills no position of the saved order", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const standin = await f.device("standin");
    const rule = await f.night();
    const ring = rule.decide("ordinary", "main", ["m1"]);
    const boots = rule.decide("ordinary", "main", ["m3"]);

    await f.data.storeEvents(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      lootSeen(2, 2300, "One", [{ slot: "A:1", item: "Ring", itemId: 1 }]), claims(3, 2390, { slot: "A:1", item: "Ring", itemId: 1, entries: need("m1") }),
      award(4, 2400, { slot: "A:1", item: "Ring", itemId: 1, order: 1, revision: f.revision(), ...ring.fields }), given(5, 2410, NAMES.m1, { slot: "A:1", item: "Ring", itemId: 1 }),
      lootSeen(6, 2700, "Three", [{ slot: "C:1", item: "Boots", itemId: 3 }]), claims(7, 2790, { slot: "C:1", item: "Boots", itemId: 3, entries: need("m3") }),
      award(8, 2800, { slot: "C:1", item: "Boots", itemId: 3, order: 3, revision: f.revision(), ...boots.fields }), given(9, 2810, NAMES.m3, { slot: "C:1", item: "Boots", itemId: 3 }),
    ], UPLOAD);
    await f.data.storeEvents(standin, INSTALL_TWO, [roster(1, 600, GROUP), claims(2, 2590, { slot: "B:1", item: "Belt", itemId: 2, entries: need("m4") }), award(3, 2600, { slot: "B:1", item: "Belt", itemId: 2, order: 2, revision: f.revision(), winner: NAMES.m4 })], UPLOAD);
    assert.equal((await f.settle()).outcome, "waiting");
    assert.deepEqual(f.awardStates(), ["A:1 delivered", "B:1 conflict"], "the Boots wait: position 2 has no decision of the writer, and the Belt of the other PC is refused");
  } finally {
    f.database.close();
  }
});

test("must fail: the batch of a copy is the loot window that listed it, not the batch that its claims event names", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const rule = await f.night();
    const first = rule.decide("ordinary", "main", ["m1", "m2"]);
    const second = rule.decide("ordinary", "main", ["m1", "m2"]);
    const [one = "", two = ""] = savedOrder("One", [{ slot: "C-1:1" }, { slot: "C-1:2" }], f.revision());

    await f.data.storeEvents(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      lootSeen(2, 2300, "One", [{ slot: one, ...HELM }, { slot: two, ...HELM }]),
      claims(3, 2390, { slot: one, ...HELM, entries: need("m1", "m2") }),
      claims(4, 2390, { slot: two, ...HELM, batch: "another-batch", entries: need("m1", "m2") }),
      award(5, 2400, { slot: one, ...HELM, order: 1, revision: f.revision(), ...first.fields }), given(6, 2410, NAMES[first.winner], { slot: one, ...HELM }),
      award(7, 2420, { slot: two, ...HELM, order: 2, revision: f.revision(), ...second.fields }), given(8, 2430, NAMES[second.winner], { slot: two, ...HELM }),
    ], UPLOAD);
    await f.settle();
    assert.deepEqual(f.awardStates(), [`${one} delivered`, `${two} conflict`]);
  } finally {
    f.database.close();
  }
});

test("must fail: an award with no loot window of the writer before it is not booked", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const shield = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);

    await f.data.storeEvents(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE), lootSeen(2, 2000, "Other", [{ slot: "O:1", item: "Other", itemId: 9 }]), claims(3, 2390, { ...SHIELD, entries: need("m1", "m2") }),
      award(4, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(5, 2410, NAMES[shield.winner], SHIELD),
    ], UPLOAD);
    await f.settle(LATE);
    assert.equal(f.rows("SELECT state FROM addon_awards WHERE slot_key = ?", SHIELD.slot)[0]?.["state"], "conflict");
    assert.match(String(f.rows("SELECT note FROM addon_awards WHERE slot_key = ?", SHIELD.slot)[0]?.["note"]), /No loot window/u);
  } finally {
    f.database.close();
  }
});

test("a corrected award after the delivery gives the numbers of its decision, and a change of winner, ledger or group is a conflict", async () => {
  type Correction = "none" | "numbers" | "wrong numbers" | "winner" | "ledger" | "group" | "two corrections";

  async function night(correction: Correction) {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const shield = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
      const other: Raider = shield.winner === "m1" ? "m2" : "m1";
      const stale = (shield.fields.claimants ?? []).map(claimant => (claimant.name === NAMES[shield.winner] ? { ...claimant, turn_after: (claimant.turn_after ?? 1) - 1 } : claimant));
      const decision = award(5, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields, claimants: stale });
      const corrected = (seq: number, fields: Partial<Parameters<typeof award>[2]>) => ({ ...award(seq, 2500, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields, ...fields }), revision: 2 });

      const extra = {
        none: [],
        numbers: [corrected(7, {})],
        "wrong numbers": [corrected(7, { claimants: stale })],
        winner: [corrected(7, { winner: NAMES[other] })],
        ledger: [corrected(7, { ledger: "offspec" })],
        group: [corrected(7, { selectedGroup: "offspec" })],
        "two corrections": [corrected(7, { claimants: stale }), corrected(8, {})],
      }[correction];

      await f.data.storeEvents(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [SHIELD]), claims(3, 2390, { ...SHIELD, entries: need("m1", "m2") }), decision,
        given(6, 2410, NAMES[shield.winner], SHIELD), ...extra,
      ], UPLOAD);
      await f.settle();

      return f.awardStates();
    } finally {
      f.database.close();
    }
  }

  const slot = SHIELD.slot;

  assert.deepEqual(await night("none"), [`${slot} conflict`], "the first numbers are stale, so the replay of the bot refuses them");
  assert.deepEqual(await night("numbers"), [`${slot} delivered`], "the correction after the delivery gives the numbers that the replay finds");
  assert.deepEqual(await night("two corrections"), [`${slot} delivered`], "the latest correction counts");
  assert.deepEqual(await night("wrong numbers"), [`${slot} conflict`], "a correction that is wrong is still checked against the replay");

  for (const moved of ["winner", "ledger", "group"] as const) assert.deepEqual(await night(moved), [`${slot} conflict`], `a correction that changes the ${moved} is a conflict`);
});

test("a corrected award of the officer who took over counts for the decision of the writer before, and a correction before the handoff does not", async () => {
  async function night(correctedBy: "standin" | "standin-before-handoff" | "officer") {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const standin = await f.device("standin");
      const shield = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
      const stale = (shield.fields.claimants ?? []).map(claimant => (claimant.name === NAMES[shield.winner] ? { ...claimant, turn_after: (claimant.turn_after ?? 1) - 1 } : claimant));
      const decision = award(4, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields, claimants: stale });
      const at = correctedBy === "standin" ? 2500 : 2420;
      const correction = { ...award(correctedBy === "officer" ? 6 : 4, at, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), revision: 2 };

      await f.data.storeEvents(officer, INSTALL_ONE, [
        roster(1, 600, GROUP), lootSeen(2, 2340, "One", [SHIELD]), claims(3, 2390, { ...SHIELD, entries: need("m1", "m2") }), decision,
        given(5, 2410, NAMES[shield.winner], SHIELD), ...(correctedBy === "officer" ? [correction] : []),
      ], UPLOAD);
      await f.data.storeEvents(standin, INSTALL_TWO, [roster(1, 600, GROUP), handoff(2, 2450, OFFICER_NAMES.standin, OFFICER_NAMES.officer), ...(correctedBy === "officer" ? [] : [correction])], UPLOAD);
      await f.settle(DEADLINE);

      return f.awardStates();
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await night("standin"), [`${SHIELD.slot} delivered`], "the officer who took over corrects the decision of the writer before (rule 6, reverse delivery after a handoff)");
  assert.deepEqual(await night("officer"), [`${SHIELD.slot} delivered`], "the correction of the writer's own install, before the handoff, still counts");
  assert.deepEqual(await night("standin-before-handoff"), [`${SHIELD.slot} conflict`], "must fail: a PC that is not yet the writer corrects nothing, so the stale numbers stay");
});

test("a pre-start handoff without a roster succeeds while offline, absent, same-second offline, and unauthorized takeovers stay refused", async t => {
  type RosterMode = "none" | "prior-online" | "prior-offline" | "prior-absent" | "same-second-online" | "same-second-offline";

  async function settlePreStart(options: {
    readonly rosters: RosterMode;
    readonly from?: string | null;
    readonly to?: string;
  }) {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const standin = await f.device("standin");
      const helm = { slot: "Creature-pre-b:1", ...HELM } as const;
      const decision = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);

      const priorRosters = () => {
        if (options.rosters === "prior-online" || options.rosters === "same-second-offline") return [roster(1, -1700, GROUP)];

        if (options.rosters === "prior-offline" || options.rosters === "same-second-online") return [roster(1, -1700, GROUP, [OFFICER_NAMES.standin])];

        return options.rosters === "prior-absent" ? [roster(1, -1700, [...EVERYONE, OFFICER_NAMES.officer])] : [];
      };

      const officerEvents = [
        ...priorRosters(),
        lootSeen(2, -1690, "Trash", [SHIELD]),
      ];

      const standinEvents = [
        handoff(1, -900, options.to ?? OFFICER_NAMES.standin, options.from === undefined ? OFFICER_NAMES.officer : options.from),
        ...(Match.value(options.rosters).pipe(
          Match.when("same-second-online", () => [roster(2, -900, GROUP)]),
          Match.when("same-second-offline", () => [roster(2, -900, GROUP, [OFFICER_NAMES.standin])]),
          Match.orElse(() => []),
        )),
        roster(3, 100, GROUP),
        lootSeen(4, 110, "Boss", [helm]),
        claims(5, 120, { ...helm, entries: need("m1", "m2") }),
        award(6, 121, { ...helm, boss: "Boss", order: 1, revision: f.revision(), ...decision.fields }),
        given(7, 122, NAMES[decision.winner], helm),
      ];

      await f.data.storeEvents(officer, INSTALL_ONE, officerEvents, UPLOAD);
      await f.data.storeEvents(standin, INSTALL_TWO, standinEvents, UPLOAD);
      await f.settle(DEADLINE);

      return f.awardStates().toSorted();
    } finally {
      f.database.close();
    }
  }

  for (const mode of ["none", "prior-online", "same-second-online"] as const) {
    await t.test(`accepts ${mode}`, async () => {
      assert.deepEqual(await settlePreStart({ rosters: mode }), [`${SHIELD.slot} conflict`, "Creature-pre-b:1 delivered"]);
    });
  }

  for (const mode of ["prior-offline", "prior-absent", "same-second-offline"] as const) {
    await t.test(`refuses ${mode}`, async () => {
      assert.deepEqual(await settlePreStart({ rosters: mode }), [`${SHIELD.slot} conflict`, "Creature-pre-b:1 conflict"]);
    });
  }

  await t.test("keeps officer authority checks when no pre-start roster exists", async () => {
    assert.deepEqual(await settlePreStart({ rosters: "none", from: NAMES.m2 }), [`${SHIELD.slot} conflict`, "Creature-pre-b:1 conflict"]);
    assert.deepEqual(await settlePreStart({ rosters: "none", from: null }), [`${SHIELD.slot} conflict`, "Creature-pre-b:1 conflict"]);
    assert.deepEqual(await settlePreStart({ rosters: "none", to: OFFICER_NAMES.officer }), [`${SHIELD.slot} conflict`, "Creature-pre-b:1 conflict"]);
  });
});

test("non-chain handoff requires exact target character online and cuts off former writer after the handoff second", async t => {
  for (const mode of ["alt-only", "alt-online-main-offline"] as const) {
    await t.test(`refuses takeover when roster has ${mode}`, async () => {
      const f = await openFixture();

      try {
        f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (22, 'standin', 'Stand', 'Alt', 'priest', 'holy', 'healer', 0)").run();
        const officer = await f.device("officer");
        const standin = await f.device("standin");
        const shield = (await f.night()).decide("ordinary", "main", ["m1"]);
        const names = mode === "alt-only" ? [...EVERYONE, OFFICER_NAMES.officer, "Stand Alt"] : [...GROUP, "Stand Alt"];
        const offline = mode === "alt-online-main-offline" ? [OFFICER_NAMES.standin] : [];

        await f.data.storeEvents(officer, INSTALL_ONE, [
          roster(1, 600, names, offline), lootSeen(2, 2340, "One", [SHIELD]), claims(3, 2390, { ...SHIELD, entries: need("m1") }),
          award(4, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(5, 2410, NAMES.m1, SHIELD),
        ], UPLOAD);
        await f.data.storeEvents(standin, INSTALL_TWO, [handoff(1, 2380, OFFICER_NAMES.standin, OFFICER_NAMES.officer)], UPLOAD);
        await f.settle(DEADLINE);
        assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`]);
      } finally {
        f.database.close();
      }
    });
  }

  await t.test("accepts an unbound roster on a non-chain raid and keeps former writer decisions before and at takeover only", async () => {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const standin = await f.device("standin");
      const night = await f.night();
      const before = { slot: "Creature-nc:1", item: "Before Boots", itemId: 6001 };
      const at = { slot: "Creature-nc:2", item: "At Belt", itemId: 6002 };
      const after = { slot: "Creature-nc:3", item: "After Bracers", itemId: 6003 };
      const d1 = night.decide("ordinary", "main", ["m1"]);
      const d2 = night.decide("ordinary", "main", ["m2"]);
      const d3 = night.decide("ordinary", "main", ["m3"]);

      await f.data.storeEvents(officer, INSTALL_ONE, [
        roster(1, 50, GROUP),
        lootSeen(2, 98, "One", [before]), claims(3, 99, { ...before, entries: need("m1") }),
        award(4, 100, { ...before, order: 1, revision: f.revision(), ...d1.fields }), given(5, 100, NAMES.m1, before),
        lootSeen(6, 198, "One", [at]), claims(7, 199, { ...at, entries: need("m2") }),
        award(8, 200, { ...at, order: 2, revision: f.revision(), ...d2.fields }), given(9, 200, NAMES.m2, at),
        lootSeen(10, 298, "One", [after]), claims(11, 299, { ...after, entries: need("m3") }),
        award(12, 300, { ...after, order: 3, revision: f.revision(), ...d3.fields }), given(13, 300, NAMES.m3, after),
      ], UPLOAD);
      await f.data.storeEvents(standin, INSTALL_TWO, [handoff(1, 200, OFFICER_NAMES.standin, OFFICER_NAMES.officer)], UPLOAD);
      await f.settle(DEADLINE);
      assert.deepEqual(f.awardStates(), [`${before.slot} delivered`, `${at.slot} delivered`, `${after.slot} conflict`]);
      assert.match(String(f.rows("SELECT note FROM addon_awards WHERE slot_key = ?", after.slot)[0]?.["note"] ?? ""), /not the raid's loot writer/u);
    } finally {
      f.database.close();
    }
  });
});
