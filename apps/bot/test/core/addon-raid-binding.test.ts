import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { award, EVERYONE, claims, given, interceptDatabase, INSTALL_ONE, INSTALL_TWO, lootSeen, NAMES, OFFICERS, openFixture, roster, UPLOAD, type Raider } from "./addon-fixture.ts";

const RAID_AT = Date.parse("2026-09-18T17:00:00Z") / 1000;

const DURING = "2026-09-18T18:00:00.000Z";

const AFTER_DEADLINE = "2026-09-19T01:30:00.000Z";

const CHANNELS = { officers: OFFICERS, raid: null } as const;

function bound<T extends object>(raidId: number, event: T, seasonId = 1) {
  return { ...event, raid_id: raidId, package_id: `p${raidId}-${seasonId}` };
}

function unclaimed(raidId: number, seq: number, slot: string, item: string, itemId: number, revision: number, order = 1) {
  return [
    bound(raidId, lootSeen(seq, 2300, "One", [{ slot, item, itemId }])),
    bound(raidId, claims(seq + 1, 2399, { slot, item, itemId, entries: [] })),
    bound(raidId, award(seq + 2, 2400, { slot, item, itemId, order, winner: null, ledger: null, revision })),
  ];
}

async function twoCrews() {
  const f = await openFixture();

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'officer', NULL, 'in', ?)").run(UPLOAD);
  f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (2, 'standin', NULL, 'in', ?)").run(UPLOAD);

  return { f, onyx: await f.device("officer"), amber: await f.device("standin") };
}

test("two raids with the same start keep packages, rosters and awards apart by raid_id", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const own = await f.data.state(onyx.id, DURING);
    const other = await f.data.state(amber.id, DURING);

    assert.equal(own.raid?.id, 1, "an officer who signed up for the first raid gets its package");
    assert.equal(other.raid?.id, 2, "an officer who signed up for the second raid gets its package");
    assert.equal(own.package_id, `p1-${own.season?.id}`);
    assert.equal(other.package_id, `p2-${own.season?.id}`);
    assert.equal((await f.data.state(onyx.id, DURING, { raidId: 2 })).raid?.id, 2, "a request can name the raid");
    assert.equal((await f.data.state(onyx.id, DURING, { raidId: 99 })).raid?.id, 1, "an unknown raid is ignored");

    const first = await f.data.storeEvents(onyx, INSTALL_ONE, [bound(1, roster(1, 600, [NAMES.m1, NAMES.m2])), ...unclaimed(1, 2, "Creature-0-1:1", "Shield", 5001, f.revision())], UPLOAD);
    const second = await f.data.storeEvents(amber, INSTALL_TWO, [bound(2, roster(1, 600, [NAMES.m3, NAMES.m4])), ...unclaimed(2, 2, "Creature-0-2:1", "Helm", 5002, f.revision())], UPLOAD);

    assert.deepEqual([first.raids, second.raids], [[1], [2]]);
    assert.deepEqual(f.rows("SELECT install_id, kind, raid_id, package_id, ambiguous FROM addon_events WHERE kind = 'roster' ORDER BY install_id"), [
      { install_id: INSTALL_ONE, kind: "roster", raid_id: 1, package_id: `p1-${own.season?.id}`, ambiguous: 0 },
      { install_id: INSTALL_TWO, kind: "roster", raid_id: 2, package_id: `p2-${own.season?.id}`, ambiguous: 0 },
    ]);

    assert.deepEqual((await f.settlement.awards(1, DURING)).map(view => view.slot_key), ["Creature-0-1:1"]);
    assert.deepEqual((await f.settlement.awards(2, DURING)).map(view => view.slot_key), ["Creature-0-2:1"]);

    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, CHANNELS)).outcome, "settled");
    assert.equal((await f.settlement.settle(2, AFTER_DEADLINE, CHANNELS)).outcome, "settled");
    assert.deepEqual(f.rows("SELECT raid_id, slot_key FROM addon_awards ORDER BY raid_id"), [{ raid_id: 1, slot_key: "Creature-0-1:1" }, { raid_id: 2, slot_key: "Creature-0-2:1" }]);
    assert.deepEqual(f.rows("SELECT raid_id, member_id FROM attendance ORDER BY raid_id, member_id"), [
      { raid_id: 1, member_id: "m1" }, { raid_id: 1, member_id: "m2" }, { raid_id: 2, member_id: "m3" }, { raid_id: 2, member_id: "m4" },
    ]);
  } finally {
    f.database.close();
  }
});

test("an event with no raid_id that fits two raids, or that names a raid it does not fit, is kept for an officer and joins no raid", async () => {
  const { f, onyx } = await twoCrews();

  try {
    const result = await f.data.storeEvents(onyx, INSTALL_ONE, [
      roster(1, 600, [NAMES.m1]),
      bound(2, roster(2, 700, [NAMES.m1])),
      { ...roster(3, 800, [NAMES.m1]), raid_id: 2, package_id: "p1-1" },
      { ...roster(4, 900, [NAMES.m1]), raid_id: 99 },
      bound(1, roster(5, 1000, [NAMES.m2])),
    ], UPLOAD);

    assert.equal(result.stored, 5);
    assert.equal(result.ambiguous, 3);
    assert.deepEqual([...result.raids].sort(), [1, 2]);
    assert.deepEqual(f.rows("SELECT seq, raid_id, ambiguous FROM addon_events ORDER BY seq"), [
      { seq: 1, raid_id: null, ambiguous: 1 }, { seq: 2, raid_id: 2, ambiguous: 0 }, { seq: 3, raid_id: null, ambiguous: 1 },
      { seq: 4, raid_id: null, ambiguous: 1 }, { seq: 5, raid_id: 1, ambiguous: 0 },
    ]);
    assert.ok((await f.data.state(onyx.id, DURING)).notes.some(note => note.includes("3 uploaded events did not fit one raid")));
  } finally {
    f.database.close();
  }
});

test("an older event with no raid_id is placed when only one raid fits it", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const result = await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, [NAMES.m1])], UPLOAD);

    assert.equal(result.ambiguous, undefined);
    assert.deepEqual(f.rows("SELECT raid_id, ambiguous, package_id FROM addon_events"), [{ raid_id: 1, ambiguous: 0, package_id: null }]);
  } finally {
    f.database.close();
  }
});

test("a resend stores nothing, so it does not advance the upload generation or the quiet period", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const events = [bound(1, roster(1, 600, [NAMES.m1]))];
    const generation = () => f.rows("SELECT upload_generation, last_upload_at FROM addon_raid_settlements WHERE raid_id = 1")[0];

    await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);
    assert.equal(generation()?.["upload_generation"], 1);

    const resend = await f.data.storeEvents(officer, INSTALL_ONE, events, "2026-09-18T19:30:00.000Z");

    assert.equal(resend.stored, 0);
    assert.deepEqual(generation(), { upload_generation: 1, last_upload_at: UPLOAD });

    await f.data.storeEvents(officer, INSTALL_ONE, [...events, bound(1, roster(2, 700, [NAMES.m2]))], "2026-09-18T19:40:00.000Z");
    assert.deepEqual(generation(), { upload_generation: 2, last_upload_at: "2026-09-18T19:40:00.000Z" });
  } finally {
    f.database.close();
  }
});

function storeRaw(f: Awaited<ReturnType<typeof openFixture>>, deviceId: string, events: readonly (object & { readonly seq: number; readonly kind: string; readonly at: number; readonly raid_id: number })[], receivedAt: string) {
  for (const event of events) {
    f.database.prepare(`INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, package_id, ambiguous)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0)`).run(`${INSTALL_ONE}:${event.seq}`, deviceId, INSTALL_ONE, event.seq, event.kind, event.at, JSON.stringify(event), event.raid_id, receivedAt, `p${event.raid_id}-1`);
  }

  f.database.prepare("UPDATE addon_raid_settlements SET upload_generation = upload_generation + 1, last_upload_at = ? WHERE raid_id = 1").run(receivedAt);
}

async function lateArrival() {
  let arrive: (() => void) | null = null;

  const f = await openFixture({
    db: d1 => interceptDatabase(d1, {
      onPrepare(query) {
        if (query.startsWith("UPDATE addon_raid_settlements SET state = 'settled', settled_at = ?, commit_token") && arrive !== null) {
          const land = arrive;

          arrive = null;
          land();
        }
      },
    }),
  });

  const officer = await f.device("officer");
  const synced = f.revision();

  await f.data.storeEvents(officer, INSTALL_ONE, [bound(1, roster(1, 600, [NAMES.m1])), ...unclaimed(1, 2, "Creature-0-1:1", "Shield", 5001, synced)], UPLOAD);

  return {
    f,
    arriveAtClose() {
      arrive = () => storeRaw(f, officer.id, unclaimed(1, 10, "Creature-0-1:2", "Helm", 5002, synced, 2), "2026-09-19T00:59:59.000Z");
    },
    storeNow() {
      storeRaw(f, officer.id, unclaimed(1, 10, "Creature-0-1:2", "Helm", 5002, synced, 2), "2026-09-19T00:59:59.000Z");
    },
    assignAtClose() {
      storeRaw(f, officer.id, unclaimed(1, 10, "Creature-0-1:2", "Helm", 5002, synced, 2), "2026-09-19T00:59:59.000Z");
      f.database.prepare("UPDATE addon_events SET raid_id = NULL, ambiguous = 1 WHERE received_at = '2026-09-19T00:59:59.000Z'").run();
      storeRaw(f, officer.id, [bound(1, roster(50, 650, [NAMES.m1]))], "2026-09-18T20:00:00.000Z");
      arrive = () => {
        f.database.prepare("UPDATE addon_events SET raid_id = 1, ambiguous = 0 WHERE ambiguous = 1").run();
        f.database.prepare("UPDATE addon_raid_settlements SET upload_generation = upload_generation + 1 WHERE raid_id = 1").run();
      };
    },
  };
}

test("an on-time award stored while the run closes the raid is not lost: the raid stays open and the next run books it", async () => {
  const { f, arriveAtClose } = await lateArrival();

  try {
    arriveAtClose();
    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, CHANNELS)).outcome, "retry", "the run did not read the new award, so it does not close");
    assert.equal(f.rows("SELECT state FROM addon_raid_settlements WHERE raid_id = 1")[0]?.["state"], "collecting");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 unclaimed"]);

    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, CHANNELS)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 unclaimed", "Creature-0-1:2 unclaimed"]);
    assert.equal(f.rows("SELECT state, late_read_generation, upload_generation FROM addon_raid_settlements WHERE raid_id = 1")[0]?.["late_read_generation"], 2);
  } finally {
    f.database.close();
  }
});

test("a held award that an officer assigns while the run closes the raid is not lost: the raid stays open and the next run books it", async () => {
  const { f, assignAtClose } = await lateArrival();

  try {
    assignAtClose();
    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, CHANNELS)).outcome, "retry", "the assigned events were not in the evidence, so the raid does not close");
    assert.equal(f.rows("SELECT state FROM addon_raid_settlements WHERE raid_id = 1")[0]?.["state"], "collecting");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 unclaimed"]);

    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, CHANNELS)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 unclaimed", "Creature-0-1:2 unclaimed"]);
  } finally {
    f.database.close();
  }
});

test("an on-time award that lands after the raid closed is a visible incident, not a silent loss", async () => {
  const { f, storeNow } = await lateArrival();

  try {
    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, CHANNELS)).outcome, "settled");
    storeNow();
    assert.deepEqual(await f.settlement.dueRaids(AFTER_DEADLINE), [1], "a settled raid with an unread upload is due");
    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, CHANNELS)).outcome, "busy", "a settled raid takes no booking, but it reads the new upload");

    assert.deepEqual(f.rows("SELECT kind, raid_id FROM loot_incidents WHERE source_key = 'settlement:Creature-0-1:2'"), [{ kind: "conflict", raid_id: 1 }]);
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 unclaimed"], "the award is not booked after the close");
  } finally {
    f.database.close();
  }
});

test("a drop id that another settlement took between the read and the write is read again, and nothing is half written", async () => {
  let taken: (() => void) | null = null;

  const f = await openFixture({
    db: d1 => ({
      batch: statements => d1.batch?.(statements) ?? Promise.resolve([]),
      prepare(query: string): D1PreparedStatement {
        const statement = d1.prepare(query);

        if (!query.startsWith("SELECT COALESCE(MAX(id), 0) + 1 AS next FROM qm_drops")) return statement;

        return {
          bind: (...values) => statement.bind(...values),
          first: async <T extends object>() => {
            const row = await statement.first<T>();
            const take = taken;

            taken = null;
            take?.();

            return row;
          },
          run: () => statement.run(),
          all: <T extends object>() => statement.all<T>(),
        } satisfies D1PreparedStatement;
      },
    } satisfies D1Database),
  });

  try {
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
    const officer = await f.device("officer");

    await f.data.storeEvents(officer, INSTALL_ONE, [bound(1, roster(1, 600, [NAMES.m1])), ...unclaimed(1, 2, "Creature-0-1:1", "Shield", 5001, f.revision())], UPLOAD);
    taken = () => {
      f.database.prepare(`INSERT INTO qm_drops (id, season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, slot_key, item_id)
        SELECT COALESCE(MAX(id), 0) + 1, 1, 2, 'One', 'Helm', 0, 'unallocated', 'gm', '2026-09-18T18:00:00Z', 'Creature-0-2:1', 5002 FROM qm_drops`).run();
    };

    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, CHANNELS)).outcome, "settled");
    assert.deepEqual(f.rows("SELECT id, raid_id, item_name FROM qm_drops ORDER BY id"), [{ id: 1, raid_id: 2, item_name: "Helm" }, { id: 2, raid_id: 1, item_name: "Shield" }]);
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 unclaimed"]);
  } finally {
    f.database.close();
  }
});

test("the state is one snapshot: a ledger change during the read starts the read again", async () => {
  let bump: (() => void) | null = null;
  let reads = 0;

  const f = await openFixture({
    db: d1 => interceptDatabase(d1, {
      onPrepare(query) {
        if (query.startsWith("SELECT note FROM addon_awards")) {
          reads += 1;
          bump?.();
          bump = null;
        }
      },
    }),
  });

  try {
    const officer = await f.device("officer");
    const before = f.revision();

    bump = () => {
      f.database.prepare("UPDATE qm_accounts SET credit_num = '1', credit_den = '3' WHERE ledger = 'offspec' AND member_id = 'm3'").run();
    };

    const state = await f.data.state(officer.id, DURING);

    assert.equal(reads, 2, "the read ran again");
    assert.ok(f.revision() > before);
    assert.equal(state.season?.ledger_revision, f.revision(), "the package has the revision of its ledgers");
    assert.ok(state.ledgers.offspec.some(row => row.credit === "1/3"), "and the ledgers of that revision");
  } finally {
    f.database.close();
  }
});

test("the package goes to the crew's own raid before the start, at staggered starts and in the overtime", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const packages = async (at: string, uploadedRaidId: number | null = null) => [(await f.data.state(onyx.id, at, { uploadedRaidId })).raid?.id, (await f.data.state(amber.id, at, { uploadedRaidId })).raid?.id];

    assert.deepEqual(await packages("2026-09-18T15:30:00.000Z"), [1, 2], "inside the 2 hour lead, with no raid yet in its window");
    assert.deepEqual(await packages("2026-09-18T16:45:00.000Z"), [1, 2], "before the start, inside the 30 minute window");
    assert.deepEqual(await packages("2026-09-18T19:05:00.000Z"), [1, 2], "in the overtime of both raids");
    assert.deepEqual(await packages("2026-09-18T16:45:00.000Z", 2), [1, 2], "the events that were just uploaded do not override the sign-up");

    f.database.prepare("UPDATE raids SET starts_at = '2026-09-18T17:30:00Z', ends_at = '2026-09-18T19:30:00Z' WHERE id = 2").run();
    assert.deepEqual(await packages("2026-09-18T17:10:00.000Z"), [1, 2], "the first raid is active and the second starts within 30 minutes");
    assert.deepEqual(await packages("2026-09-18T19:10:00.000Z"), [1, 2], "the first raid is in its overtime and the second is active");
  } finally {
    f.database.close();
  }
});

test("an officer with no sign-up follows the raid of the upload, then the last upload, before the pre-start window", async () => {
  const { f, onyx } = await twoCrews();

  try {
    f.database.prepare("DELETE FROM signups").run();
    assert.equal((await f.data.state(onyx.id, "2026-09-18T16:45:00.000Z")).raid?.id, 2, "with nothing else, the latest start");
    assert.equal((await f.data.state(onyx.id, "2026-09-18T16:45:00.000Z", { uploadedRaidId: 1 })).raid?.id, 1, "the raid of the events just uploaded");

    await f.data.storeEvents(onyx, INSTALL_ONE, [bound(1, roster(1, 600, [NAMES.m1]))], UPLOAD);
    assert.equal((await f.data.state(onyx.id, "2026-09-18T19:20:00.000Z")).raid?.id, 1, "the raid of the last upload");
  } finally {
    f.database.close();
  }
});

async function overlapping() {
  const f = await openFixture();
  const officer = await f.device("officer");
  const rule = await f.night();
  const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T20:45:00Z', '2026-09-18T22:00:00Z', 'Synthetic test', 10, 'scheduled')").run();
  const decided = rule.decide("ordinary", "main", ["m1", "m2"]);
  const loser: Raider = decided.winner === "m1" ? "m2" : "m1";

  await f.data.storeEvents(officer, INSTALL_ONE, [
    bound(1, roster(1, 600, EVERYONE)),
    bound(1, lootSeen(2, 2300, "One", [ring])),
    bound(1, claims(3, 2390, { ...ring, entries: [{ name: NAMES.m1, claim: "main" }, { name: NAMES.m2, claim: "main" }] })),
    bound(1, award(4, 2400, { ...ring, order: 1, revision: f.revision(), ...decided.fields })),
    bound(1, given(5, 2410, NAMES[decided.winner], ring)),
  ], UPLOAD);

  return { f, officer, ring, decided, loser };
}

test("an updated addon's event for a known slot stays with the raid of the slot across overlapping windows and past the 6 hour limit", async () => {
  const { f, officer, ring, decided, loser } = await overlapping();

  try {
    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled");
    const books = f.accounts();
    const incidents = () => f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents");

    assert.deepEqual(incidents(), []);

    const result = await f.data.storeEvents(officer, INSTALL_ONE, [
      bound(2, given(6, 4 * 3_600, NAMES[loser], ring)),
      bound(1, given(7, 9 * 3_600, NAMES[decided.winner], ring)),
    ], "2026-09-19T03:00:00.000Z");

    assert.equal(result.ambiguous, undefined, "nothing is held for an officer");
    assert.deepEqual(result.raids, [1]);
    assert.deepEqual(f.rows("SELECT seq, raid_id, ambiguous FROM addon_events WHERE seq >= 6 ORDER BY seq"), [{ seq: 6, raid_id: 1, ambiguous: 0 }, { seq: 7, raid_id: 1, ambiguous: 0 }]);

    assert.equal((await f.settle("2026-09-19T03:30:00.000Z")).outcome, "busy", "a settled raid books nothing, but it reads the late report");
    assert.deepEqual(incidents(), [{ kind: "wrong_delivery", slot_key: ring.slot, from_member_id: decided.winner, to_member_id: loser }], "the delivery to the other player is a wrong delivery of raid 1");
    assert.deepEqual(f.accounts(), books, "the books stay");
  } finally {
    f.database.close();
  }
});

test("a mid-raid joiner does not shift the turns of a contested on-time award that arrives while the raid closes", async () => {
  let arrive: (() => void) | null = null;
  let arrived = 0;

  const f = await openFixture({
    db: d1 => interceptDatabase(d1, {
      onPrepare(query) {
        if (query.startsWith("INSERT OR IGNORE INTO qm_accounts") && arrive !== null) {
          const land = arrive;

          arrive = null;
          arrived += 1;
          land();
        }
      },
    }),
  });

  try {
    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('m6', 'm6', 'raider', '[]', '2026-09-18T18:00:00Z')").run();
    f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (30, 'm6', 'Fir', 'Glade', 'warrior', 'arms', 'melee', 1)").run();
    const officer = await f.device("officer");
    const rule = await f.night();
    const synced = f.revision();
    const helm = { slot: "Creature-0-1:2", item: "Helm", itemId: 5002 };
    const decided = rule.decide("ordinary", "main", ["m1", "m2"]);

    await f.data.storeEvents(officer, INSTALL_ONE, [bound(1, roster(1, 600, EVERYONE)), ...unclaimed(1, 2, "Creature-0-1:1", "Shield", 5001, synced)], UPLOAD);

    arrive = () => storeRaw(f, officer.id, [
      bound(1, lootSeen(10, 4300, "One", [helm])),
      bound(1, claims(11, 4390, { ...helm, entries: [{ name: NAMES.m1, claim: "main" }, { name: NAMES.m2, claim: "main" }] })),
      bound(1, award(12, 4400, { ...helm, order: 2, revision: synced, ...decided.fields })),
      bound(1, given(13, 4410, NAMES[decided.winner], helm)),
    ], "2026-09-19T00:59:59.000Z");

    const accountsOfJoiner = () => f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE member_id = 'm6'");

    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, CHANNELS)).outcome, "retry", "the run did not read the new award, so it neither closes nor enrolls");
    assert.equal(arrived, 1);
    assert.equal(accountsOfJoiner(), 0, "the joiner did not take a turn before the award was booked");
    assert.equal(f.rows("SELECT state FROM addon_raid_settlements WHERE raid_id = 1")[0]?.["state"], "collecting");

    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, CHANNELS)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 unclaimed", "Creature-0-1:2 delivered"], "the award is booked with the turns that the package had");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards WHERE state = 'conflict'"), 0, "no replay mismatch");
    assert.equal(accountsOfJoiner(), 3, "the joiner enters the back of each ledger after the award");
  } finally {
    f.database.close();
  }
});

test("an older event with no raid_id in the pre-start or the overtime window of two concurrent raids is held; an invalid event keeps the time rule", async () => {
  const { f, onyx } = await twoCrews();

  try {
    const result = await f.data.storeEvents(onyx, INSTALL_ONE, [
      roster(1, -900, [NAMES.m1]),
      roster(2, 2 * 3_600 + 300, [NAMES.m1]),
      { seq: 3, kind: "roster", at: RAID_AT + 600, members: "not a list" },
      { ...roster(4, 900, [NAMES.m1]), raid_id: 99 },
    ], UPLOAD);

    assert.equal(result.stored, 4);
    assert.equal(result.ambiguous, 3);
    assert.deepEqual(f.rows("SELECT seq, valid, raid_id, ambiguous FROM addon_events ORDER BY seq"), [
      { seq: 1, valid: 1, raid_id: null, ambiguous: 1 },
      { seq: 2, valid: 1, raid_id: null, ambiguous: 1 },
      { seq: 3, valid: 0, raid_id: 2, ambiguous: 0 },
      { seq: 4, valid: 1, raid_id: null, ambiguous: 1 },
    ]);
  } finally {
    f.database.close();
  }
});

test("an optional run is never the raid that an event names", async () => {
  const { f, onyx } = await twoCrews();

  try {
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional) VALUES (3, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done', 1)").run();
    const result = await f.data.storeEvents(onyx, INSTALL_ONE, [{ ...roster(1, 600, [NAMES.m1]), raid_id: 3, package_id: "p3-1" }], UPLOAD);

    assert.equal(result.ambiguous, 1);
    assert.deepEqual(f.rows("SELECT raid_id, ambiguous FROM addon_events"), [{ raid_id: null, ambiguous: 1 }]);
  } finally {
    f.database.close();
  }
});

test("a null, zero or empty raid_id or package_id still stores the event and advances the acked seq", async () => {
  const { f, onyx } = await twoCrews();

  try {
    const result = await f.data.storeEvents(onyx, INSTALL_ONE, [
      bound(1, roster(1, 600, [NAMES.m1])),
      { ...roster(2, 700, [NAMES.m1]), raid_id: null },
      { ...roster(3, 800, [NAMES.m1]), raid_id: 1, package_id: "" },
      { ...roster(4, 900, [NAMES.m1]), raid_id: 0, package_id: "p1-1" },
      { ...roster(5, 1000, [NAMES.m1]), raid_id: "1" },
      { ...roster(6, 1100, [NAMES.m1]), package_id: null },
    ], UPLOAD);

    assert.equal(result.stored, 6);
    assert.equal(result.rejected, 0);
    assert.equal(await f.data.ackedSeq(INSTALL_ONE), 6, "no event is left out of the acked seq");
    assert.deepEqual(f.rows("SELECT seq, raid_id, ambiguous FROM addon_events ORDER BY seq"), [
      { seq: 1, raid_id: 1, ambiguous: 0 },
      { seq: 2, raid_id: null, ambiguous: 1 },
      { seq: 3, raid_id: null, ambiguous: 1 },
      { seq: 4, raid_id: null, ambiguous: 1 },
      { seq: 5, raid_id: null, ambiguous: 1 },
      { seq: 6, raid_id: null, ambiguous: 1 },
    ]);
  } finally {
    f.database.close();
  }
});

test("sequential raids on the same night return the active second raid package, not the earlier raid", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional) VALUES (2, '2026-09-18T20:00:00Z', '2026-09-18T22:00:00Z', 'Synthetic test', 10, 'done', 0)").run();
    f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'officer', NULL, 'in', ?), (2, 'officer', NULL, 'in', ?)").run(UPLOAD, UPLOAD);
    await f.data.storeEvents(officer, INSTALL_ONE, [bound(1, roster(1, 7800, [NAMES.m1]))], "2026-09-18T19:10:00Z");

    const stateBoth = await f.data.state(officer.id, "2026-09-18T20:30:00Z");

    assert.equal(stateBoth.raid?.id, 2);
    assert.equal(stateBoth.package_id, "p2-1");

    f.database.prepare("DELETE FROM signups WHERE raid_id = 2 AND member_id = 'officer'").run();
    const stateStandIn = await f.data.state(officer.id, "2026-09-18T20:30:00Z");

    assert.equal(stateStandIn.raid?.id, 2);
  } finally {
    f.database.close();
  }
});

test("zero-gap back-to-back raids route legacy second-raid events to raid 2 without ambiguity", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional) VALUES (2, '2026-09-18T19:00:00Z', '2026-09-18T21:00:00Z', 'Synthetic test', 10, 'done', 0)").run();
    const result = await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 9000, [NAMES.m1])], "2026-09-18T19:35:00Z");

    assert.equal(result.ambiguous ?? 0, 0);
    assert.deepEqual(f.rows("SELECT seq, raid_id, ambiguous FROM addon_events"), [{ seq: 1, raid_id: 2, ambiguous: 0 }]);
  } finally {
    f.database.close();
  }
});

test("an active optional run over two concurrent overtime raids routes legacy events to the optional run", async () => {
  const { f, onyx } = await twoCrews();

  try {
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional) VALUES (3, '2026-09-18T19:30:00Z', '2026-09-18T21:30:00Z', 'Synthetic optional', 10, 'done', 1)").run();
    const result = await f.data.storeEvents(onyx, INSTALL_ONE, [roster(1, 9600, [NAMES.m1])], "2026-09-18T19:45:00Z");

    assert.equal(result.ambiguous ?? 0, 0);
    assert.deepEqual(f.rows("SELECT seq, raid_id, ambiguous FROM addon_events"), [{ seq: 1, raid_id: 3, ambiguous: 0 }]);
  } finally {
    f.database.close();
  }
});

test("an unbound loot window follows the one raid that bound claims and award of its slot name in the same upload", async () => {
  const { f, onyx } = await twoCrews();

  try {
    const slot = "Creature-0-2:1";
    const item = { slot, item: "Helm", itemId: 5002 };

    const result = await f.data.storeEvents(onyx, INSTALL_ONE, [
      lootSeen(1, 2300, "One", [item]),
      bound(2, claims(2, 2399, { ...item, entries: [] })),
      bound(2, award(3, 2400, { ...item, order: 1, winner: null, ledger: null, revision: f.revision() })),
    ], UPLOAD);

    assert.equal(result.ambiguous, undefined);
    assert.deepEqual(f.rows("SELECT seq, kind, raid_id, ambiguous FROM addon_events ORDER BY seq"), [
      { seq: 1, kind: "loot_seen", raid_id: 2, ambiguous: 0 },
      { seq: 2, kind: "claims", raid_id: 2, ambiguous: 0 },
      { seq: 3, kind: "award", raid_id: 2, ambiguous: 0 },
    ]);
  } finally {
    f.database.close();
  }
});

test("a mismatched raid package on a loot window stays held even with a bound award in the upload", async () => {
  const { f, onyx } = await twoCrews();

  try {
    const item = { slot: "Creature-0-2:1", item: "Helm", itemId: 5002 };

    await f.data.storeEvents(onyx, INSTALL_ONE, [
      { ...bound(1, lootSeen(1, 2300, "One", [item])), package_id: "p2-1" },
      bound(2, award(2, 2400, { ...item, order: 1, winner: null, ledger: null, revision: f.revision() })),
    ], UPLOAD);
    assert.deepEqual(f.rows("SELECT raid_id, ambiguous FROM addon_events WHERE seq = 1"), [{ raid_id: null, ambiguous: 1 }]);
  } finally {
    f.database.close();
  }
});

test("an unbound loot window stays held when its slots are named by two raids, or by no event of the upload", async () => {
  const { f, onyx } = await twoCrews();

  try {
    const one = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 };
    const two = { slot: "Creature-0-2:1", item: "Helm", itemId: 5002 };

    const result = await f.data.storeEvents(onyx, INSTALL_ONE, [
      lootSeen(1, 2300, "One", [one, two]),
      bound(1, claims(2, 2399, { ...one, entries: [] })),
      bound(2, claims(3, 2399, { ...two, entries: [] })),
      lootSeen(4, 2310, "Two", [{ slot: "Creature-0-3:1", item: "Ring", itemId: 5003 }]),
    ], UPLOAD);

    assert.equal(result.ambiguous, 2);
    assert.deepEqual(f.rows("SELECT seq, kind, raid_id, ambiguous FROM addon_events ORDER BY seq"), [
      { seq: 1, kind: "loot_seen", raid_id: null, ambiguous: 1 },
      { seq: 2, kind: "claims", raid_id: 1, ambiguous: 0 },
      { seq: 3, kind: "claims", raid_id: 2, ambiguous: 0 },
      { seq: 4, kind: "loot_seen", raid_id: null, ambiguous: 1 },
    ]);
  } finally {
    f.database.close();
  }
});

test("the same upload at the same time again stores nothing and does not move the generation or the quiet period", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const events = [bound(1, roster(1, 600, [NAMES.m1]))];
    const generation = () => f.rows("SELECT upload_generation, last_upload_at FROM addon_raid_settlements WHERE raid_id = 1")[0];

    await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);

    const resend = await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);

    assert.equal(resend.stored, 0);
    assert.deepEqual(generation(), { upload_generation: 1, last_upload_at: UPLOAD });

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
    const mixed = await f.data.storeEvents(officer, INSTALL_ONE, [...events, bound(2, roster(2, 700, [NAMES.m2]))], UPLOAD);

    assert.deepEqual(mixed.generations, [{ raid_id: 2, upload_generation: 1 }]);
    assert.deepEqual(generation(), { upload_generation: 1, last_upload_at: UPLOAD });
    assert.deepEqual(f.rows("SELECT raid_id, upload_generation FROM addon_raid_settlements ORDER BY raid_id"), [{ raid_id: 1, upload_generation: 1 }, { raid_id: 2, upload_generation: 1 }]);
  } finally {
    f.database.close();
  }
});

test("a repeated sequence in one upload advances only the raid that stored it", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
    const conflicting = await f.data.storeEvents(officer, INSTALL_ONE, [bound(1, roster(1, 600, [NAMES.m1])), bound(2, roster(1, 700, [NAMES.m2]))], UPLOAD);

    assert.equal(conflicting.refused, "conflicting_seq");
    assert.equal(conflicting.stored, 0);
    assert.equal(conflicting.generations, undefined);

    const duplicate = await f.data.storeEvents(officer, INSTALL_ONE, [bound(1, roster(1, 600, [NAMES.m1])), bound(1, roster(1, 600, [NAMES.m1]))], UPLOAD);

    assert.equal(duplicate.stored, 1);
    assert.deepEqual(duplicate.generations, [{ raid_id: 1, upload_generation: 1 }]);
  } finally {
    f.database.close();
  }
});
