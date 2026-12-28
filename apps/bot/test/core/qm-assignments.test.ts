import assert from "node:assert/strict";
import { test } from "node:test";
import type { RawEvent } from "../../src/domain/addon-sync.ts";
import { legacyAssignment, award, DEADLINE, given, INSTALL_ONE, lootSeen, NAMES, openFixture, RAID_START, roster, UPLOAD } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const BLADE = { slot: "L:1", item: "Blade of Ages", itemId: 8001 } as const;

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const known = (f: Fixture) => f.accounts().filter(account => !account.includes(" m5 "));

function assignedAward(seq: number, offset: number, fields: { readonly winner: string; readonly memberId: string; readonly inRaid: boolean; readonly revision: number; readonly slot?: string }) {
  return {
    seq, kind: "award", at: RAID_START + offset, slot_key: fields.slot ?? BLADE.slot, item_id: BLADE.itemId, name: BLADE.item, boss: "One", assigned: true,
    assigned_member_id: fields.memberId, assigned_in_raid: fields.inRaid, season_id: 1, ledger_revision: fields.revision, selected_group: null, contested: false,
    claimants: [], passes: [], winner: fields.winner, ledger: null,
  };
}

async function publish(f: Fixture, member = "m1") {
  await legacyAssignment(f.d1, { itemId: BLADE.itemId, itemName: BLADE.item, memberId: member });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots"), 1, "the archived snapshot exists");
}

async function upload(f: Fixture, events: readonly RawEvent[]) {
  const officer = await f.device("officer");

  await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), lootSeen(2, 2340, "One", [{ ...BLADE, quality: 5 }]), ...events], UPLOAD);
}

test("an assigned Legendary that its member received books no credit and no turn, and the public log can show it", async () => {
  const f = await openFixture();

  try {
    await publish(f);
    const before = known(f);

    await upload(f, [assignedAward(5, 2400, { winner: NAMES.m1, memberId: "m1", inRaid: true, revision: f.revision() }), given(6, 2410, NAMES.m1, BLADE)]);
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");

    assert.deepEqual(known(f), before, "no credit and no turn changed");
    assert.deepEqual(f.rows("SELECT slot_key, kind, state, ledger, winner_member_id FROM addon_awards"), [{ slot_key: BLADE.slot, kind: "assigned", state: "delivered", ledger: null, winner_member_id: "m1" }]);
    assert.deepEqual(f.rows("SELECT state, prized, winner_id FROM qm_drops"), [{ state: "delivered", prized: 1, winner_id: "m1" }]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot WHERE item_name = 'Blade of Ages'"), 1, "the delivery is in the loot history");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'gear-loot-review:%'"), 1, "the review job is saved");
    assert.deepEqual((await f.data.state(null, DEADLINE)).awards.map(row => [row.slot_key, row.state, row.assigned, row.assigned_in_raid]), [[BLADE.slot, "delivered", true, true]]);
  } finally {
    f.database.close();
  }
});

test("an assigned Legendary waits for its delivery and is undelivered at its time limit", async () => {
  const f = await openFixture();

  try {
    await publish(f);
    await upload(f, [assignedAward(5, 2400, { winner: NAMES.m1, memberId: "m1", inRaid: true, revision: f.revision() })]);
    assert.equal((await f.settle("2026-09-18T20:40:00.000Z")).outcome, "waiting");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards"), 0);
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.rows("SELECT kind, state FROM addon_awards"), [{ kind: "assigned", state: "undelivered" }]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
  } finally {
    f.database.close();
  }
});

test("a member who is not in the raid group has the item held, with no claims and no booking", async () => {
  const f = await openFixture();

  try {
    await publish(f, "m3");
    const before = known(f);
    const officer = await f.device("officer");

    await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, [NAMES.m1, NAMES.m2, NAMES.m4, NAMES.m5]), lootSeen(2, 2340, "One", [{ ...BLADE, quality: 5 }]),
      assignedAward(5, 2400, { winner: NAMES.m3, memberId: "m3", inRaid: false, revision: f.revision() })], UPLOAD);
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");

    assert.deepEqual(known(f), before);
    assert.deepEqual(f.rows("SELECT kind, state, winner_member_id FROM addon_awards"), [{ kind: "assigned", state: "held", winner_member_id: "m3" }]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0, "a held item is not a drop");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0);
    assert.match(String(f.rows("SELECT payload FROM jobs WHERE id = 'addon-loot-summary:1'")[0]?.["payload"]), /Blade of Ages \(One\): held for Cedar Moss/u);
  } finally {
    f.database.close();
  }
});

test("must fail: an assigned Legendary given to another player while the assignee was absent is a wrong delivery, not a hold", async () => {
  const f = await openFixture();

  try {
    await publish(f, "m3");
    const before = known(f);
    const officer = await f.device("officer");

    await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, [NAMES.m1, NAMES.m2, NAMES.m4, NAMES.m5]), lootSeen(2, 2340, "One", [{ ...BLADE, quality: 5 }]),
      assignedAward(5, 2400, { winner: NAMES.m3, memberId: "m3", inRaid: false, revision: f.revision() }), given(6, 2410, NAMES.m1, BLADE)], UPLOAD);
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");

    assert.deepEqual(known(f), before, "nothing was booked");
    assert.deepEqual(f.rows("SELECT kind, state FROM addon_awards"), [{ kind: "assigned", state: "conflict" }]);
    assert.deepEqual(f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents"), [{ kind: "wrong_delivery", slot_key: BLADE.slot, from_member_id: "m3", to_member_id: "m1" }], "an incident for the officers");
  } finally {
    f.database.close();
  }
});

test("must fail: an assignment that the snapshot does not hold, or a wrong member or presence, is a conflict", async () => {
  const none = await openFixture();

  try {
    await upload(none, [assignedAward(5, 2400, { winner: NAMES.m1, memberId: "m1", inRaid: true, revision: none.revision() }), given(6, 2410, NAMES.m1, BLADE)]);
    await none.settleAll(DEADLINE);
    assert.deepEqual(none.rows("SELECT state FROM addon_awards"), [{ state: "conflict" }], "no published assignment");
    assert.equal(none.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
  } finally {
    none.database.close();
  }

  const wrong = await openFixture();

  try {
    await publish(wrong, "m1");
    await upload(wrong, [assignedAward(5, 2400, { winner: NAMES.m2, memberId: "m2", inRaid: true, revision: wrong.revision() }), given(6, 2410, NAMES.m2, BLADE)]);
    await wrong.settleAll(DEADLINE);
    assert.deepEqual(wrong.rows("SELECT state FROM addon_awards"), [{ state: "conflict" }], "the addon named another member");
  } finally {
    wrong.database.close();
  }

  const absent = await openFixture();

  try {
    await publish(absent, "m1");
    await upload(absent, [assignedAward(5, 2400, { winner: NAMES.m1, memberId: "m1", inRaid: false, revision: absent.revision() })]);
    await absent.settleAll(DEADLINE);
    assert.deepEqual(absent.rows("SELECT state FROM addon_awards"), [{ state: "conflict" }], "the addon says absent, the roster has the member");
  } finally {
    absent.database.close();
  }

  const claimed = await openFixture();

  try {
    await publish(claimed, "m1");
    await upload(claimed, [award(5, 2400, { ...BLADE, order: 1, revision: claimed.revision(), winner: NAMES.m2, ledger: "prized", selectedGroup: "recruit main" })]);
    await claimed.settleAll(DEADLINE);
    assert.deepEqual(claimed.rows("SELECT state FROM addon_awards"), [{ state: "conflict" }], "the addon ran claims for an assigned item");
  } finally {
    claimed.database.close();
  }
});

test("a second copy of the assigned Legendary is a normal prized item", async () => {
  const f = await openFixture();

  try {
    await publish(f);
    const night = await f.night();
    const decision = night.decide("prized", "recruit main", ["m2", "m3"]);
    const second = { slot: "L:2", item: BLADE.item, itemId: BLADE.itemId };

    f.claim("m2", BLADE.item, "main");
    f.claim("m3", BLADE.item, "main");
    const officer = await f.device("officer");

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), lootSeen(2, 2340, "One", [{ ...BLADE, quality: 5 }, { ...second, quality: 5 }]),
      assignedAward(5, 2400, { winner: NAMES.m1, memberId: "m1", inRaid: true, revision: f.revision() }), given(6, 2410, NAMES.m1, BLADE),
      award(7, 2420, { ...second, order: 1, revision: f.revision(), ...decision.fields }), given(8, 2430, NAMES[decision.winner], second)], UPLOAD);
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.rows("SELECT slot_key, kind, state, ledger FROM addon_awards ORDER BY slot_key"), [
      { slot_key: "L:1", kind: "assigned", state: "delivered", ledger: null },
      { slot_key: "L:2", kind: "claim", state: "delivered", ledger: "prized" },
    ]);
  } finally {
    f.database.close();
  }
});

