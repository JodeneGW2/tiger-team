import assert from "node:assert/strict";
import { test } from "node:test";
import { award, claims, DEADLINE, given, INSTALL_ONE, lootSeen, NAMES, openFixture, roster, SETTLE, UPLOAD, type Raider } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const RING = { slot: "C-1:1", item: "Ring", itemId: 7001 };

const BELT = { slot: "C-2:1", item: "Belt", itemId: 7002 };

const need = (name: string) => [{ name, claim: "main" as const }];

function raidsOf(f: Awaited<ReturnType<typeof openFixture>>): readonly string[] {
  return f.rows("SELECT kind, seq, raid_id FROM addon_events ORDER BY seq").map(row => `${String(row["kind"])} ${String(row["seq"])} ${String(row["raid_id"])}`);
}

function overlappingRaid(f: Awaited<ReturnType<typeof openFixture>>): void {
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T19:10:00Z', '2026-09-18T21:10:00Z', 'Synthetic test', 10, 'scheduled')").run();
}

test("item 4: a loot window with two slots, one of them stored in raid 2 already, moves with that slot, and the other slot of the same upload follows it", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");

    overlappingRaid(f);
    await f.data.storeEvents(officer, INSTALL_ONE, [claims(2, 6_100, { ...RING, entries: need(NAMES.m1) }), award(3, 6_200, { ...RING, order: 1, revision: f.revision(), winner: NAMES.m1 }), given(4, 6_210, NAMES.m1, RING)], "2026-09-18T18:20:00.000Z");
    await f.data.storeEvents(officer, INSTALL_ONE, [lootSeen(1, 5_700, "One", [RING, BELT]), claims(5, 6_150, { ...BELT, entries: need(NAMES.m2) }), award(6, 6_250, { ...BELT, order: 2, revision: f.revision(), winner: NAMES.m2 }), given(7, 6_260, NAMES.m2, BELT)], "2026-09-18T18:25:00.000Z");
    assert.deepEqual(raidsOf(f), ["loot_seen 1 2", "claims 2 2", "award 3 2", "given 4 2", "claims 5 2", "award 6 2", "given 7 2"], "every event of both slots is in raid 2");
  } finally {
    f.database.close();
  }
});

test("item 4: a loot window with slots of two raids does not move the slot that is stored in the other raid", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");

    overlappingRaid(f);
    await f.data.storeEvents(officer, INSTALL_ONE, [claims(2, 6_100, { ...RING, entries: need(NAMES.m1) }), claims(3, 5_750, { ...BELT, entries: need(NAMES.m2) })], "2026-09-18T18:20:00.000Z");
    assert.deepEqual(raidsOf(f), ["claims 2 2", "claims 3 1"]);
    await f.data.storeEvents(officer, INSTALL_ONE, [lootSeen(1, 5_700, "One", [RING, BELT])], "2026-09-18T18:25:00.000Z");
    await f.data.storeEvents(officer, INSTALL_ONE, [given(4, 6_120, NAMES.m2, BELT), given(5, 6_130, NAMES.m1, RING)], "2026-09-18T18:26:00.000Z");
    assert.deepEqual(raidsOf(f), ["loot_seen 1 2", "claims 2 2", "claims 3 1", "given 4 1", "given 5 2"], "each slot keeps the raid of its own first event");
  } finally {
    f.database.close();
  }
});

function twoScheduledRaidsAndAnOptionalRun(f: Awaited<ReturnType<typeof openFixture>>): void {
  f.database.exec(`INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional) VALUES
    (2, '2026-09-18T19:30:00Z', '2026-09-18T21:30:00Z', 'Synthetic test', 10, 'scheduled', 0),
    (3, '2026-09-18T18:30:00Z', '2026-09-18T20:30:00Z', 'Synthetic test', 10, 'scheduled', 1)`);
}

test("item 10: an upcoming scheduled raid does not hide the active scheduled raid: the state names it, and the upload routing agrees", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");

    twoScheduledRaidsAndAnOptionalRun(f);
    assert.equal((await f.data.state(null, "2026-09-18T18:40:00.000Z")).raid?.id, 1, "the state shows the active scheduled raid, with the optional run active too");
    const bound = <T extends object>(event: T) => ({ ...event, raid_id: 1, package_id: "p1-1" });

    await f.data.storeEvents(officer, INSTALL_ONE, [bound(roster(1, 5_400, EVERYONE)), bound(lootSeen(2, 5_410, "One", [RING])), roster(3, 5_420, EVERYONE)], "2026-09-18T18:41:00.000Z");
    assert.deepEqual(raidsOf(f), ["roster 1 1", "loot_seen 2 1", "roster 3 null"], "the upload routing takes the same raid, and holds an event with no stamp");
  } finally {
    f.database.close();
  }
});

test("item 10: with a scheduled raid in its overtime and the next one still upcoming, the state shows the raid that the upload routing takes", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T20:00:00Z', '2026-09-18T22:00:00Z', 'Synthetic test', 10, 'scheduled')").run();
    await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 7_800, EVERYONE)], UPLOAD);
    assert.deepEqual(raidsOf(f), ["roster 1 1"], "19:10 is the overtime of raid 1: raid 2 only takes events from 19:30");
    assert.equal((await f.data.state(null, UPLOAD)).raid?.id, 1);
    assert.equal((await f.data.state(null, "2026-09-18T19:35:00.000Z")).raid?.id, 2, "from 19:30 both take raid 2");
  } finally {
    f.database.close();
  }
});

test("item 10: with no raid around now, the state still shows the scheduled raid that starts within 2 hours", async () => {
  const f = await openFixture();

  try {
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-19T20:00:00Z', '2026-09-19T22:00:00Z', 'Synthetic test', 10, 'scheduled')").run();
    assert.equal((await f.data.state(null, "2026-09-19T18:10:00.000Z")).raid?.id, 2);
    assert.equal((await f.data.state(null, "2026-09-19T17:50:00.000Z")).raid, null, "more than 2 hours before the start");
  } finally {
    f.database.close();
  }
});

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 };

const WITH_BELT = { slot: "Creature-0-2:1", item: "Belt", itemId: 5002 };

async function shieldWithNewDecisionAndDelivery(options: { readonly settled: boolean }) {
  const f = await openFixture();
  const officer = await f.device("officer");
  const rule = await f.night();

  f.claim("m1", "Shield", "main");
  f.claim("m2", "Shield", "main");
  f.claim("m3", "Belt", "main");
  const decided = rule.decide("ordinary", "main", ["m1", "m2"]);
  const loser: Raider = decided.winner === "m1" ? "m2" : "m1";
  const events = [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...decided.fields }), given(3, 2410, NAMES[decided.winner], SHIELD)];

  await f.store(officer, INSTALL_ONE, options.settled ? events : [...events, award(4, 2500, { ...WITH_BELT, order: 2, revision: f.revision(), ...rule.decide("ordinary", "main", ["m3"]).fields })]);
  await f.settleAll(options.settled ? DEADLINE : SETTLE);
  await f.data.storeEvents(officer, INSTALL_ONE, [award(500, 2600, { ...SHIELD, order: 1, revision: f.revision(), ...decided.fields, winner: NAMES[loser] }), given(501, 2610, NAMES[loser], SHIELD)], options.settled ? "2026-09-19T03:00:00.000Z" : "2026-09-18T20:50:00.000Z");
  await f.settle(options.settled ? "2026-09-19T03:30:00.000Z" : "2026-09-18T21:10:00.000Z");

  return { f, winner: NAMES[decided.winner], other: NAMES[loser] };
}

for (const settled of [false, true]) {
  test(`item 9: the wrong delivery text of a ${settled ? "settled" : "collecting"} raid names the saved winner, not the winner of the new decision`, async () => {
    const { f, winner, other } = await shieldWithNewDecisionAndDelivery({ settled });

    try {
      const incidents = f.rows("SELECT kind, slot_key, summary FROM loot_incidents WHERE kind = 'wrong_delivery'");

      assert.equal(incidents.length, 1, "the delivery to the other claimant is a wrong delivery against the saved winner");
      assert.ok(String(incidents[0]?.["summary"]).includes(`first given to ${winner}`), `the text names the saved winner: ${String(incidents[0]?.["summary"])}`);
      assert.ok(String(incidents[0]?.["summary"]).includes(`went to ${other}`));
    } finally {
      f.database.close();
    }
  });
}
