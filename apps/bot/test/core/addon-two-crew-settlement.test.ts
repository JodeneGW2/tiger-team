import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import type { AddonDevice, RawEvent } from "../../src/domain/addon-sync.ts";
import { creditedRaids } from "../../src/domain/quartermaster.ts";
import { recordAttendance } from "../../src/domain/raid-commands.ts";
import { run as runEffect } from "../run-effect.ts";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { interceptDatabase, award, claims, given, INSTALL_ONE, INSTALL_TWO, lootSeen, NAMES, OFFICERS, openFixture, roster, SETTLE, UPLOAD, type AddonNight, type Raider } from "./addon-fixture.ts";

const AFTER_DEADLINE = "2026-09-19T01:30:00.000Z";

const CHANNELS = { officers: OFFICERS, raid: null } as const;

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

type Fixture = Awaited<ReturnType<typeof openFixture>>;

type Decided = ReturnType<AddonNight["decide"]>;

function bound<T extends object>(raidId: number, event: T) {
  return { ...event, raid_id: raidId, package_id: `p${raidId}-1` };
}

async function twoCrews(options: Parameters<typeof openFixture>[0] = {}) {
  const f = await openFixture(options);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'officer', NULL, 'in', ?)").run(UPLOAD);
  f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (2, 'standin', NULL, 'in', ?)").run(UPLOAD);

  return { f, onyx: await f.device("officer"), amber: await f.device("standin") };
}

interface Item {
  readonly slot: string;
  readonly item: string;
  readonly itemId: number;
}

function contest(raidId: number, number: number, item: Item, decided: Decided, claimants: readonly Raider[], revision: number, claim: "main" | "offspec" = "main") {
  const seq = number * 10;
  const boss = `Boss ${raidId}-${number}`;
  const at = 100 * number;

  return [
    bound(raidId, lootSeen(seq, 2300 + at, boss, [item])),
    bound(raidId, claims(seq + 1, 2390 + at, { ...item, batch: `batch-${raidId}-${number}`, entries: claimants.map(member => ({ name: NAMES[member], claim })) })),
    bound(raidId, award(seq + 2, 2400 + at, { ...item, boss, order: number, revision, ...decided.fields })),
    bound(raidId, given(seq + 3, 2410 + at, NAMES[decided.winner], item)),
  ];
}

const RAIDERS: readonly Raider[] = ["m1", "m2", "m3", "m4", "m5"];

function memberOf(name: string): Raider {
  const found = RAIDERS.find(member => NAMES[member] === name);

  if (found === undefined) throw new Error(`No member named ${name}`);

  return found;
}

function assertBooked(f: Fixture, ledger: string, decided: Decided, turn: number, message: string) {
  for (const claimant of decided.fields.claimants ?? []) {
    const member = memberOf(claimant.name);
    const row = f.rows("SELECT credit_num || '/' || credit_den AS credit, turn FROM qm_accounts WHERE ledger = ? AND member_id = ?", ledger, member)[0];

    assert.equal(row?.["credit"], claimant.credit_after, `${message}: exact credit of ${member}`);

    if (member === decided.winner) assert.equal(row?.["turn"], turn, `${message}: turn of the winner ${member}`);
  }
}

const decodeResult = Schema.decodeUnknownSync(Schema.Struct({ winnerId: Schema.String, entries: Schema.Array(Schema.Struct({ memberId: Schema.String, after: Schema.Struct({ turn: Schema.Finite }) })) }));

function winnerTurns(f: Fixture): readonly number[] {
  return f.rows("SELECT result FROM qm_drops WHERE state = 'delivered' ORDER BY id").map(row => {
    const result = decodeResult(JSON.parse(String(row["result"])));

    return result.entries.find(entry => entry.memberId === result.winnerId)?.after.turn ?? -1;
  });
}

const settle = (f: Fixture, raidId: number) => f.settlement.settle(raidId, AFTER_DEADLINE, CHANNELS);

const noIncident = (f: Fixture) => {
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards WHERE state = 'conflict'"), 0, "no conflict");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, "no incident");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'addon-conflict:%'"), 0, "no officer note");
};

async function upload(f: Fixture, device: AddonDevice, install: string, raidId: number, names: readonly string[], events: readonly RawEvent[]) {
  await f.data.storeEvents(device, install, [bound(raidId, roster(1, 600, names)), ...events], UPLOAD);
}

const SHIELD: Item = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 };

const CLOAK: Item = { slot: "Creature-0-1:2", item: "Cloak", itemId: 5003 };

const HELM: Item = { slot: "Creature-0-2:1", item: "Helm", itemId: 5002 };

const BELT: Item = { slot: "Creature-0-2:2", item: "Belt", itemId: 5004 };

test("two crews with one start and one ledger revision settle one after the other with no conflict, and the winners take distinct tail turns", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const revision = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const helm = amberRule.decide("ordinary", "main", ["m3", "m4"]);
    const tail = f.maxTurn("ordinary") + 1;

    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, contest(1, 1, SHIELD, shield, ["m1", "m2"], revision));
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, contest(2, 1, HELM, helm, ["m3", "m4"], revision));

    assert.equal((await settle(f, 1)).outcome, "settled");
    assert.notEqual(f.revision(), revision, "the first crew changed the ledgers");
    assert.equal((await settle(f, 2)).outcome, "settled");

    noIncident(f);
    assert.deepEqual(f.rows("SELECT raid_id, slot_key, state FROM addon_awards ORDER BY raid_id"), [{ raid_id: 1, slot_key: SHIELD.slot, state: "delivered" }, { raid_id: 2, slot_key: HELM.slot, state: "delivered" }]);
    assert.deepEqual(winnerTurns(f), [tail + 1, tail + 2]);
    assertBooked(f, "ordinary", shield, tail + 1, "Onyx");
    assertBooked(f, "ordinary", helm, tail + 2, "Amber");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 2);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_delivery_receipts"), 2);
  } finally {
    f.database.close();
  }
});

test("the order of settlement decides the tail turns, and several contested awards of one crew keep their saved order", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const revision = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const cloak = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const helm = amberRule.decide("ordinary", "main", ["m3", "m4"]);
    const belt = amberRule.decide("ordinary", "main", ["m3", "m4"]);
    const tail = f.maxTurn("ordinary") + 1;

    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, [...contest(1, 1, SHIELD, shield, ["m1", "m2"], revision), ...contest(1, 2, CLOAK, cloak, ["m1", "m2"], revision)]);
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, [...contest(2, 1, HELM, helm, ["m3", "m4"], revision), ...contest(2, 2, BELT, belt, ["m3", "m4"], revision)]);

    assert.equal((await settle(f, 2)).outcome, "settled");
    assert.equal((await settle(f, 1)).outcome, "settled");

    noIncident(f);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards WHERE state = 'delivered'"), 4);
    assert.deepEqual(winnerTurns(f), [tail + 1, tail + 2, tail + 3, tail + 4], "four winners, four distinct tail turns, Amber first and each crew in its own award order");
    assert.deepEqual(f.rows("SELECT d.slot_key FROM qm_drops d ORDER BY d.id").map(row => row["slot_key"]), [HELM.slot, BELT.slot, SHIELD.slot, CLOAK.slot]);
    assertBooked(f, "ordinary", belt, tail + 2, "Amber second award");
    assertBooked(f, "ordinary", cloak, tail + 4, "Onyx second award");
    assert.equal(f.count("SELECT COUNT(DISTINCT turn) AS n FROM qm_accounts WHERE ledger = 'ordinary'"), f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE ledger = 'ordinary'"), "no turn is used twice");
  } finally {
    f.database.close();
  }
});

test("a member who joined during the first raid and entered the ledgers at its settlement does not make a conflict of the second crew's independent award", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('m6', 'm6', 'raider', '[]', '2026-09-18T18:00:00Z')").run();
    f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (30, 'm6', 'Fir', 'Glade', 'warrior', 'arms', 'melee', 1)").run();
    const revision = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const helm = amberRule.decide("ordinary", "main", ["m3", "m4"]);
    const tail = f.maxTurn("ordinary") + 1;
    const joiner = () => f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE member_id = 'm6'");

    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, contest(1, 1, SHIELD, shield, ["m1", "m2"], revision));
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, contest(2, 1, HELM, helm, ["m3", "m4"], revision));

    assert.equal((await settle(f, 1)).outcome, "settled");
    assert.equal(joiner(), 3, "the first settlement enrolled the joiner at the back of each ledger");
    assert.equal((await settle(f, 2)).outcome, "settled");

    noIncident(f);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards WHERE state = 'delivered'"), 2);
    assert.deepEqual(winnerTurns(f), [tail + 1, tail + 3]);
    assertBooked(f, "ordinary", helm, tail + 3, "Amber");
    assert.equal(f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = 'm6'")[0]?.["turn"], tail + 2);
  } finally {
    f.database.close();
  }
});

test("must fail: a claimant that the first crew booked and the second crew contests again without a new sync makes a conflict of that award only", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const revision = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const shared = shield.winner;
    const helm = amberRule.decide("ordinary", "main", [shared, "m3"]);
    const belt = amberRule.decide("ordinary", "main", ["m4", "m5"]);
    const tail = f.maxTurn("ordinary") + 1;

    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, contest(1, 1, SHIELD, shield, ["m1", "m2"], revision));
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, [...contest(2, 1, HELM, helm, [shared, "m3"], revision), ...contest(2, 2, BELT, belt, ["m4", "m5"], revision)]);

    assert.equal((await settle(f, 1)).outcome, "settled");
    const sharedBooked = f.accounts().filter(row => row.startsWith(`ordinary ${shared} `));

    assert.equal((await settle(f, 2)).outcome, "settled");

    assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards WHERE raid_id = 2 ORDER BY ord"), [{ slot_key: HELM.slot, state: "conflict" }, { slot_key: BELT.slot, state: "delivered" }], "only the contest of the shared claimant waits for an officer");
    assert.deepEqual(f.rows("SELECT kind, slot_key FROM loot_incidents").map(row => [row["kind"], row["slot_key"]]), [["conflict", HELM.slot]], "a visible incident of that award only");
    assert.deepEqual(f.accounts().filter(row => row.startsWith(`ordinary ${shared} `)), sharedBooked, "the shared claimant keeps what Onyx booked");
    assert.match(String(f.rows("SELECT note FROM addon_awards WHERE slot_key = ?", HELM.slot)[0]?.["note"]), /ledgers changed after the addon synced/u);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops WHERE slot_key = 'Creature-0-2:1'"), 0, "nothing was booked for the contested helm");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id = 'addon-conflict:raid-2'"), 0, "no bulk note of the raid");
    assertBooked(f, "ordinary", belt, tail + 2, "Amber unrelated award");
  } finally {
    f.database.close();
  }
});

test("qualification: raids of two crews on different days count one each", async () => {
  const f = await openFixture();

  try {
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (10, '2026-09-15T20:00:00Z', '2026-09-15T22:00:00Z', 'Synthetic test', 10, 'done')").run();
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (11, '2026-09-17T20:00:00Z', '2026-09-17T22:00:00Z', 'Synthetic test', 10, 'done')").run();
    const attendance = f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (?, ?, NULL, 'present', ?, 'officer', ?, 'addon')");

    attendance.run(10, "m1", 90, UPLOAD);
    attendance.run(11, "m1", 90, UPLOAD);
    attendance.run(10, "m2", 90, UPLOAD);
    attendance.run(11, "m2", 59, UPLOAD);

    assert.equal(await runEffect(f.d1, creditedRaids("m1", "2026-09-30T00:00:00Z", { kind: "published" })), 2);
    assert.equal(await runEffect(f.d1, creditedRaids("m2", "2026-09-30T00:00:00Z", { kind: "published" })), 1, "59 minutes do not credit the second raid");
  } finally {
    f.database.close();
  }
});

test("qualification: two crews that raid at the same time are one commitment, and a minute in both raids counts once", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const watch = (name: string) => Array.from({ length: 8 }, (_, slot) => roster(slot + 1, 300 * slot, [name]));

    await f.data.storeEvents(onyx, INSTALL_ONE, watch(NAMES.m1).map(event => bound(1, event)), UPLOAD);
    await f.data.storeEvents(amber, INSTALL_TWO, watch("Ash Grove").map(event => bound(2, event)), UPLOAD);

    assert.equal((await settle(f, 1)).outcome, "settled");
    assert.equal((await settle(f, 2)).outcome, "settled");
    assert.deepEqual(f.rows("SELECT raid_id, member_id, minutes FROM attendance ORDER BY raid_id"), [{ raid_id: 1, member_id: "m1", minutes: 40 }, { raid_id: 2, member_id: "m1", minutes: 40 }]);
    assert.equal(await runEffect(f.d1, creditedRaids("m1", "2026-09-30T00:00:00Z", { kind: "published" })), 0, "40 and 40 minutes of the same wall-clock time are 40 minutes, not 80");

    f.database.prepare("INSERT INTO raid_bench_marks (raid_id, member_id, from_minute, to_minute, recorded_by, recorded_at) VALUES (2, 'm1', 30, 80, 'officer', ?)").run(UPLOAD);
    assert.equal(await runEffect(f.d1, creditedRaids("m1", "2026-09-30T00:00:00Z", { kind: "published" })), 1);

    f.database.prepare("UPDATE attendance SET minutes = 100 WHERE raid_id = 1 AND member_id = 'm1'").run();
    f.database.prepare("UPDATE attendance SET minutes = 100 WHERE raid_id = 2 AND member_id = 'm1'").run();
    assert.equal(await runEffect(f.d1, creditedRaids("m1", "2026-09-30T00:00:00Z", { kind: "published" })), 1, "two full attendances of one hour and more at the same time credit one raid");
  } finally {
    f.database.close();
  }
});

const RING: Item = { slot: "Creature-0-2:3", item: "Ring", itemId: 5005 };

const DAY = "2026-09-30T00:00:00Z";

const otherOf = (pair: readonly [Raider, Raider], winner: Raider): Raider => (pair[0] === winner ? pair[1] : pair[0]);

interface Race {
  run: (() => Promise<void>) | null;
}

function racingDatabase(hook: Race): (d1: D1Database) => D1Database {
  return d1 => interceptDatabase(d1, {
    async beforeAll(query) {
      if (!query.startsWith("SELECT ledger, member_id, credit_num, credit_den, turn FROM qm_accounts")) return;
      const run = hook.run;

      hook.run = null;
      await run?.();
    },
  });
}

test("a crew that settles in several runs after the first crew keeps its shifted turns, also when one winner wins two contested awards", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const revision = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const tail = f.maxTurn("ordinary") + 1;
    const first = amberRule.decide("ordinary", "main", ["m3", "m4"]);
    const second = amberRule.decide("ordinary", "main", [first.winner, otherOf(["m3", "m4"], first.winner)]);
    const third = amberRule.decide("ordinary", "main", [first.winner, otherOf(["m3", "m4"], first.winner)]);

    assert.equal(second.winner, otherOf(["m3", "m4"], first.winner), "the other claimant has more credit");
    assert.equal(third.winner, first.winner, "equal credit again: the earlier turn wins");

    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, contest(1, 1, SHIELD, shield, ["m1", "m2"], revision));
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, [...contest(2, 1, HELM, first, ["m3", "m4"], revision), ...contest(2, 2, BELT, second, ["m3", "m4"], revision).slice(0, 3)]);

    assert.equal((await settle(f, 1)).outcome, "settled");
    assert.equal((await f.settlement.settle(2, SETTLE, CHANNELS)).outcome, "waiting", "the Belt waits for its delivery");
    assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards WHERE raid_id = 2"), [{ slot_key: HELM.slot, state: "delivered" }]);
    assert.equal(f.rows("SELECT ledgers_moved FROM addon_raid_settlements WHERE raid_id = 2")[0]?.["ledgers_moved"], 1, "Onyx moved the ledgers after the Amber package was made");

    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, [...contest(2, 2, BELT, second, ["m3", "m4"], revision), ...contest(2, 3, RING, third, ["m3", "m4"], revision)]);
    assert.equal((await f.settlement.settle(2, SETTLE, CHANNELS)).outcome, "settled", "every award is final now");

    noIncident(f);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards WHERE state = 'delivered'"), 4);
    assert.deepEqual(winnerTurns(f), [tail + 1, tail + 2, tail + 3, tail + 4], "each winner takes the next live turn, and the first winner wins again");
    assertBooked(f, "ordinary", third, tail + 4, "the last Amber award");
  } finally {
    f.database.close();
  }
});

test("must fail: a turn of an earlier Amber winner that another booking changed is not accepted as the turn that Amber booked", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const revision = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const first = amberRule.decide("ordinary", "main", ["m3", "m4"]);
    const loser = otherOf(["m3", "m4"], first.winner);
    const second = amberRule.decide("ordinary", "main", [first.winner, loser]);

    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, contest(1, 1, SHIELD, shield, ["m1", "m2"], revision));
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, [...contest(2, 1, HELM, first, ["m3", "m4"], revision), ...contest(2, 2, BELT, second, ["m3", "m4"], revision).slice(0, 3)]);
    assert.equal((await settle(f, 1)).outcome, "settled");
    assert.equal((await f.settlement.settle(2, SETTLE, CHANNELS)).outcome, "waiting");

    const moved = Number(f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = ?", first.winner)[0]?.["turn"]) + 50;

    f.database.prepare("UPDATE qm_accounts SET turn = ? WHERE ledger = 'ordinary' AND member_id = ?").run(moved, first.winner);
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, contest(2, 2, BELT, second, ["m3", "m4"], revision));
    assert.equal((await settle(f, 2)).outcome, "settled");

    assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards WHERE raid_id = 2 ORDER BY ord"), [{ slot_key: HELM.slot, state: "delivered" }, { slot_key: BELT.slot, state: "conflict" }]);
    assert.match(String(f.rows("SELECT note FROM addon_awards WHERE slot_key = ?", BELT.slot)[0]?.["note"]), /ledgers changed after the addon synced/u);
    assert.equal(f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = ?", first.winner)[0]?.["turn"], moved, "the turn that the officer set stays");
  } finally {
    f.database.close();
  }
});

test("a first booking of Onyx while Amber reads the ledgers does not make a false conflict: Amber reads again and books", async () => {
  const hook: Race = { run: null };
  const { f, onyx, amber } = await twoCrews({ db: racingDatabase(hook) });

  try {
    const revision = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const helm = amberRule.decide("ordinary", "main", ["m3", "m4"]);
    const tail = f.maxTurn("ordinary") + 1;

    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, contest(1, 1, SHIELD, shield, ["m1", "m2"], revision));
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, contest(2, 1, HELM, helm, ["m3", "m4"], revision));

    hook.run = async () => {
      assert.equal((await settle(f, 1)).outcome, "settled");
    };

    assert.equal((await settle(f, 2)).outcome, "settled");

    assert.equal(hook.run, null, "the race happened");
    noIncident(f);
    assert.deepEqual(f.rows("SELECT raid_id, state FROM addon_awards ORDER BY raid_id"), [{ raid_id: 1, state: "delivered" }, { raid_id: 2, state: "delivered" }]);
    assert.deepEqual(winnerTurns(f), [tail + 1, tail + 2]);
    assertBooked(f, "ordinary", helm, tail + 2, "Amber");
  } finally {
    f.database.close();
  }
});

test("must fail: a ledger change after Amber read its books makes a retry, never a saved conflict", async () => {
  let interfere: (() => void) | null = null;

  const { f, onyx, amber } = await twoCrews({
    db: d1 => ({
      batch: statements => d1.batch?.(statements) ?? Promise.resolve([]),
      prepare(query: string): D1PreparedStatement {
        if (query.startsWith("SELECT item_id, season_id FROM qm_items")) interfere?.();

        return d1.prepare(query);
      },
    } satisfies D1Database),
  });

  try {
    const revision = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const shared = shield.winner;
    const helm = amberRule.decide("ordinary", "main", [shared, "m3"]);
    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, contest(1, 1, SHIELD, shield, ["m1", "m2"], revision));
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, contest(2, 1, HELM, helm, [shared, "m3"], revision));
    assert.equal((await settle(f, 1)).outcome, "settled");

    interfere = () => {
      interfere = null;
      f.database.prepare("UPDATE qm_accounts SET credit_num = '1', credit_den = '7' WHERE ledger = 'prized' AND member_id = 'm4'").run();
    };

    assert.equal((await settle(f, 2)).outcome, "retry");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards WHERE raid_id = 2"), 0, "no conflict was saved from the old read");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, "and no incident that nobody can delete");

    assert.equal((await settle(f, 2)).outcome, "settled");
    assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards WHERE raid_id = 2"), [{ slot_key: HELM.slot, state: "conflict" }], "the next run reads the books again and decides");
  } finally {
    f.database.close();
  }
});

test("conflicts of earlier Amber awards do not make a conflict of an unrelated later award on the same ledger", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const revision = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("offspec", "offspec", ["m1", "m2"]);
    const tail = f.maxTurn("ordinary") + 1;
    const helm = amberRule.decide("ordinary", "main", ["m3", "m4"]);
    const belt = amberRule.decide("ordinary", "main", ["m3", "m4"]);
    const ring = amberRule.decide("ordinary", "main", ["m1", "m2"]);

    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, contest(1, 1, SHIELD, shield, ["m1", "m2"], revision, "offspec"));
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, [
      ...contest(2, 1, HELM, { ...helm, winner: otherOf(["m3", "m4"], helm.winner) }, ["m3", "m4"], revision),
      ...contest(2, 2, BELT, belt, ["m3", "m4"], revision),
      ...contest(2, 3, RING, ring, ["m1", "m2"], revision),
    ]);

    assert.equal((await settle(f, 1)).outcome, "settled");
    assert.equal((await settle(f, 2)).outcome, "settled");

    assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards WHERE raid_id = 2 ORDER BY ord"), [{ slot_key: HELM.slot, state: "conflict" }, { slot_key: BELT.slot, state: "conflict" }, { slot_key: RING.slot, state: "delivered" }]);
    assertBooked(f, "ordinary", ring, tail + 1, "Amber unrelated award");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 2, "one incident for each conflict, none for the unrelated award");
  } finally {
    f.database.close();
  }
});

test("a loser of Onyx who gained credit flips the Amber winner: only that award is a conflict", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const revision = f.revision();
    const order = (["m1", "m2", "m3", "m4"] as const).toSorted((left, right) => Number(f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = ?", left)[0]?.["turn"]) - Number(f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = ?", right)[0]?.["turn"]));

    const inLine = (index: number): Raider => {
      const member = order[index];

      if (member === undefined) throw new Error("No member in line");

      return member;
    };

    const [early, middle, late] = [inLine(0), inLine(1), inLine(2)];
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("ordinary", "main", [early, late]);
    const helm = amberRule.decide("ordinary", "main", [middle, late]);

    assert.equal(shield.winner, early);
    assert.equal(helm.winner, middle, "the addon picks the earlier turn at equal credit");

    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, contest(1, 1, SHIELD, shield, [early, late], revision));
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, contest(2, 1, HELM, helm, [middle, late], revision));
    assert.equal((await settle(f, 1)).outcome, "settled");
    const before = f.accounts();

    assert.equal((await settle(f, 2)).outcome, "settled");
    assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards WHERE raid_id = 2"), [{ slot_key: HELM.slot, state: "conflict" }]);
    assert.match(String(f.rows("SELECT note FROM addon_awards WHERE slot_key = ?", HELM.slot)[0]?.["note"]), /ledgers changed after the addon synced.*picked/u);
    assert.deepEqual(f.accounts(), before, "nothing of the Amber contest was booked");
  } finally {
    f.database.close();
  }
});

test("a later booking is not moved onto a turn that another booking took since", async () => {
  const { f, onyx } = await twoCrews();

  try {
    const revision = f.revision();
    const rule = await f.night();
    const helm = rule.decide("ordinary", "main", ["m1", "m2"]);
    const belt = rule.decide("ordinary", "main", ["m3", "m4"]);
    const tail = f.maxTurn("ordinary") + 1;
    const events = [...contest(1, 1, HELM, helm, ["m1", "m2"], revision), ...contest(1, 2, BELT, belt, ["m3", "m4"], revision)];
    const delivery = events[3];

    if (delivery === undefined) throw new Error("No delivery event");
    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, events.filter(event => event !== delivery));

    assert.equal((await f.settlement.settle(1, SETTLE, CHANNELS)).outcome, "waiting");
    assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards"), [{ slot_key: BELT.slot, state: "delivered" }], "the second award books first");

    const external = tail + 30;

    f.database.prepare("UPDATE qm_accounts SET turn = ? WHERE ledger = 'ordinary' AND member_id = ?").run(external, belt.winner);
    await f.data.storeEvents(onyx, INSTALL_ONE, [bound(1, delivery)], UPLOAD);
    assert.equal((await settle(f, 1)).outcome, "settled");

    noIncident(f);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards WHERE state = 'delivered'"), 2);
    assert.equal(f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = ?", belt.winner)[0]?.["turn"], external, "the booking that came later keeps its turn");
  } finally {
    f.database.close();
  }
});

test("a member who joined during the raid is never dropped when the enrollment commit loses its guard: the run retries", async () => {
  let interfere: (() => void) | null = null;

  const f = await openFixture({
    db: d1 => ({
      batch: statements => d1.batch?.(statements) ?? Promise.resolve([]),
      prepare(query: string): D1PreparedStatement {
        if (query.startsWith("INSERT OR IGNORE INTO qm_accounts")) interfere?.();

        return d1.prepare(query);
      },
    } satisfies D1Database),
  });

  try {
    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('m6', 'm6', 'raider', '[]', '2026-09-18T18:00:00Z')").run();
    f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (30, 'm6', 'Fir', 'Glade', 'warrior', 'arms', 'melee', 1)").run();
    await f.data.storeEvents(await f.device("officer"), INSTALL_ONE, [roster(1, 600, EVERYONE)], UPLOAD);
    interfere = () => {
      interfere = null;
      f.database.prepare("UPDATE qm_accounts SET credit_num = '1', credit_den = '7' WHERE ledger = 'prized' AND member_id = 'm4'").run();
    };

    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "retry");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE member_id IN ('m5', 'm6')"), 0, "the guard refused the whole enrollment");
    assert.equal(f.rows("SELECT state FROM addon_raid_settlements WHERE raid_id = 1")[0]?.["state"], "collecting", "the raid is not settled without its joiners");

    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE member_id IN ('m5', 'm6')"), 6, "both joiners are in the three ledgers");
  } finally {
    f.database.close();
  }
});

test("must fail: an award of a PC that is not the raid's writer, sent at the live revision, never sets the revision of the night", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const stranger = await f.device("gm");
    const revision = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const helm = amberRule.decide("ordinary", "main", ["m3", "m4"]);
    const outsider = amberRule.decide("offspec", "offspec", ["m3"], { deliver: false });

    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, contest(1, 1, SHIELD, shield, ["m1", "m2"], revision));
    assert.equal((await settle(f, 1)).outcome, "settled");
    assert.notEqual(f.revision(), revision);

    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, contest(2, 1, HELM, helm, ["m3", "m4"], revision));
    await f.data.storeEvents(stranger, "install-three-0123456789", [bound(2, roster(1, 600, EVERYONE)), ...contest(2, 2, BELT, outsider, ["m3"], f.revision(), "offspec")], UPLOAD);

    assert.equal((await settle(f, 2)).outcome, "settled");
    assert.equal(f.rows("SELECT state FROM addon_awards WHERE slot_key = ?", HELM.slot)[0]?.["state"], "delivered", "the writer's award books");
    assert.equal(f.rows("SELECT base_revision FROM addon_raid_settlements WHERE raid_id = 2")[0]?.["base_revision"], revision, "the base is the writer's revision");
  } finally {
    f.database.close();
  }
});

test("an officer's attendance record replaces the spans of the addon: the old minutes no longer cover another raid", async () => {
  const { f } = await twoCrews();

  try {
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (10, '2026-09-15T17:00:00Z', '2026-09-15T19:00:00Z', 'Synthetic test', 10, 'done')").run();
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (11, '2026-09-15T18:00:00Z', '2026-09-15T20:00:00Z', 'Synthetic test', 10, 'done')").run();
    f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (10, 'm1', 1, 'in', ?)").run(UPLOAD);
    const at = (time: string) => Date.parse(`2026-09-15T${time}:00Z`) / 1000;
    const attendance = f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source, spans) VALUES (?, 'm1', NULL, 'late', 30, 'officer', ?, 'addon', ?)");

    attendance.run(10, UPLOAD, JSON.stringify([[at("17:00"), at("17:30")]]));
    attendance.run(11, UPLOAD, JSON.stringify([[at("18:30"), at("19:00")]]));
    assert.equal(await runEffect(f.d1, creditedRaids("m1", DAY, { kind: "published" })), 1, "30 and 30 minutes that do not overlap cover one hour of the commitment");

    assert.equal(await runEffect(f.d1, recordAttendance({ member_id: "gm" }, { raidId: 10, memberId: "m1", status: "left_early", minutes: 10, now: UPLOAD })), "recorded");
    assert.equal(f.rows("SELECT source, spans FROM attendance WHERE raid_id = 10")[0]?.["spans"], null, "the manual record has no spans of the addon");
    assert.equal(f.rows("SELECT source FROM attendance WHERE raid_id = 10")[0]?.["source"], "officer");
    assert.equal(await runEffect(f.d1, creditedRaids("m1", DAY, { kind: "published" })), 0, "10 and 30 minutes are not an hour: the old span of the addon is gone");
  } finally {
    f.database.close();
  }
});

function qualify(f: Fixture, raids: readonly { readonly id: number; readonly day: string; readonly start: string; readonly end: string; readonly minutes: number; readonly spans: readonly (readonly [string, string])[] }[]) {
  const at = (day: string, time: string) => Date.parse(`${day}T${time}:00Z`) / 1000;

  for (const raid of raids) {
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, 'Synthetic test', 10, 'done')").run(raid.id, `${raid.day}T${raid.start}:00Z`, `${raid.day}T${raid.end}:00Z`);
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source, spans) VALUES (?, 'm1', NULL, 'late', ?, 'officer', ?, 'addon', ?)")
      .run(raid.id, raid.minutes, UPLOAD, JSON.stringify(raid.spans.map(([from, to]) => [at(raid.day, from), at(raid.day, to)])));
  }
}

test("qualification: back-to-back raids with no gap count one each, partly overlapping raids are one commitment, and a bridging raid changes neither", async () => {
  const day = "2026-10-01";

  const cases: readonly { readonly name: string; readonly credited: number; readonly raids: Parameters<typeof qualify>[1] }[] = [
    { name: "17:00-19:00 and 19:00-21:00", credited: 2, raids: [
      { id: 20, day, start: "17:00", end: "19:00", minutes: 120, spans: [["17:00", "19:00"]] },
      { id: 21, day, start: "19:00", end: "21:00", minutes: 120, spans: [["19:00", "21:00"]] },
    ] },
    { name: "17:00-19:00 and 17:30-19:30, each one with a full record", credited: 1, raids: [
      { id: 20, day, start: "17:00", end: "19:00", minutes: 120, spans: [["17:00", "19:00"]] },
      { id: 21, day, start: "17:30", end: "19:30", minutes: 120, spans: [["17:30", "19:30"]] },
    ] },
    { name: "17:00-19:00 and 17:30-19:30 with 40 minutes in each that do not overlap", credited: 1, raids: [
      { id: 20, day, start: "17:00", end: "19:00", minutes: 40, spans: [["17:00", "17:40"]] },
      { id: 21, day, start: "17:30", end: "19:30", minutes: 40, spans: [["18:30", "19:10"]] },
    ] },
    { name: "5 minutes in the middle raid never reduce two full raids from two to one", credited: 2, raids: [
      { id: 20, day, start: "17:00", end: "19:00", minutes: 120, spans: [["17:00", "19:00"]] },
      { id: 21, day, start: "18:00", end: "20:00", minutes: 5, spans: [["18:00", "18:05"]] },
      { id: 22, day, start: "19:00", end: "21:00", minutes: 120, spans: [["19:00", "21:00"]] },
    ] },
    { name: "a bridge of 1 minute never joins two raids of 30 minutes that are hours apart", credited: 0, raids: [
      { id: 20, day, start: "17:00", end: "17:30", minutes: 30, spans: [["17:00", "17:30"]] },
      { id: 21, day, start: "17:20", end: "20:10", minutes: 1, spans: [["18:00", "18:01"]] },
      { id: 22, day, start: "20:00", end: "20:30", minutes: 30, spans: [["20:00", "20:30"]] },
    ] },
    { name: "one raid with 40 online minutes and 30 more minutes of bench time in the same hour", credited: 1, raids: [
      { id: 20, day, start: "17:00", end: "19:00", minutes: 40, spans: [["17:00", "17:40"], ["18:00", "18:30"]] },
    ] },
  ];

  for (const { name, credited, raids } of cases) {
    const f = await openFixture();

    try {
      qualify(f, raids);
      assert.equal(await runEffect(f.d1, creditedRaids("m1", "2026-10-30T00:00:00Z", { kind: "published" })), credited, name);
    } finally {
      f.database.close();
    }
  }
});

test("a delayed Onyx delivery books before the second Onyx award and never takes the turn of the Amber winner who is the loser of that award", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const revision = f.revision();
    const onyxRule = await f.night();
    const helm = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const belt = onyxRule.decide("ordinary", "main", ["m3", "m4"]);
    const loser = otherOf(["m3", "m4"], belt.winner);
    const events = [...contest(1, 1, HELM, helm, ["m1", "m2"], revision), ...contest(1, 2, BELT, belt, ["m3", "m4"], revision)];
    const delivery = events[3];

    if (delivery === undefined) throw new Error("No delivery event");
    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, events.filter(event => event !== delivery));
    assert.equal((await f.settlement.settle(1, SETTLE, CHANNELS)).outcome, "waiting");
    assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards"), [{ slot_key: BELT.slot, state: "delivered" }], "the second award books first");

    const amberRule = await f.night();
    const shield = amberRule.decide("ordinary", "main", [loser, "m5"]);

    assert.equal(shield.winner, loser, "the loser of the belt has the credit now");
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, contest(2, 1, SHIELD, shield, [loser, "m5"], f.revision()));
    assert.equal((await settle(f, 2)).outcome, "settled");
    const amberTurn = f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = ?", loser)[0]?.["turn"];

    await f.data.storeEvents(onyx, INSTALL_ONE, [bound(1, delivery)], UPLOAD);
    assert.equal((await settle(f, 1)).outcome, "settled");

    noIncident(f);
    assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards ORDER BY raid_id, ord").map(row => `${String(row["slot_key"])} ${String(row["state"])}`), [`${HELM.slot} delivered`, `${BELT.slot} delivered`, `${SHIELD.slot} delivered`]);
    assert.equal(f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = ?", loser)[0]?.["turn"], amberTurn, "the Amber winner keeps its turn");
    assert.equal(f.count("SELECT COUNT(DISTINCT turn) AS n FROM qm_accounts WHERE ledger = 'ordinary'"), f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE ledger = 'ordinary'"), "no turn is used twice");
    const turns = (member: string) => Number(f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = ?", member)[0]?.["turn"]);

    assert.ok(turns(helm.winner) < turns(belt.winner), "the helm still books before the belt in the saved order");
  } finally {
    f.database.close();
  }
});

test("an Amber package that was refreshed after an Onyx booking keeps its earlier award: both Amber awards of the night book with no conflict", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const first = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const helm = amberRule.decide("ordinary", "main", ["m3", "m4"]);
    const shield = onyxRule.decide("offspec", "offspec", ["m1", "m2"]);
    const belt = amberRule.decide("ordinary", "main", ["m1", "m2"]);
    const tail = f.maxTurn("ordinary") + 1;

    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, contest(1, 1, SHIELD, shield, ["m1", "m2"], first, "offspec"));
    assert.equal((await settle(f, 1)).outcome, "settled");
    const second = f.revision();

    assert.notEqual(second, first, "Onyx moved the ledgers");
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, [...contest(2, 1, HELM, helm, ["m3", "m4"], first), ...contest(2, 2, BELT, belt, ["m1", "m2"], second)]);
    assert.equal((await settle(f, 2)).outcome, "settled");

    noIncident(f);
    assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards WHERE raid_id = 2 ORDER BY ord"), [{ slot_key: HELM.slot, state: "delivered" }, { slot_key: BELT.slot, state: "delivered" }]);
    assert.deepEqual(winnerTurns(f).slice(1), [tail + 1, tail + 2]);
    assertBooked(f, "ordinary", helm, tail + 1, "the award of the first package");
    assertBooked(f, "ordinary", belt, tail + 2, "the award of the refreshed package");
  } finally {
    f.database.close();
  }
});

test("two Amber wins keep turns 11 and 12 when Onyx replays two later bookings", async () => {
  const { f, onyx, amber } = await twoCrews();

  try {
    const rule = await f.night();
    const revision = f.revision();
    const one = contest(1, 1, HELM, rule.decide("ordinary", "main", ["m1"]), ["m1"], revision);
    const two = rule.decide("ordinary", "main", ["m3", "m4"]);
    const three = rule.decide("ordinary", "main", ["m3", "m4"]);
    const delivery = one.at(-1);

    assert.ok(delivery);
    await upload(f, onyx, INSTALL_ONE, 1, EVERYONE, [...one.slice(0, -1), ...contest(1, 2, BELT, two, ["m3", "m4"], revision), ...contest(1, 3, RING, three, ["m3", "m4"], revision)]);
    assert.equal((await f.settlement.settle(1, SETTLE, CHANNELS)).outcome, "waiting");
    assert.deepEqual(winnerTurns(f), [9, 10]);
    const refreshed = await f.night();
    const four = refreshed.decide("ordinary", "main", ["m2", "m5"]);
    const five = refreshed.decide("ordinary", "main", [two.winner, four.winner]);

    assert.equal(five.winner, two.winner);
    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, [...contest(2, 1, SHIELD, four, ["m2", "m5"], f.revision()), ...contest(2, 2, CLOAK, five, [two.winner, four.winner], f.revision())]);
    assert.equal((await settle(f, 2)).outcome, "settled");
    assert.deepEqual(winnerTurns(f), [9, 10, 11, 12]);

    await f.data.storeEvents(onyx, INSTALL_ONE, [delivery], UPLOAD);
    assert.equal((await settle(f, 1)).outcome, "settled");
    const turn = (member: Raider) => f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = ?", member)[0]?.["turn"];

    assert.deepEqual([turn(four.winner), turn(five.winner)], [11, 12]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_delivery_receipts"), 5);
    noIncident(f);
  } finally {
    f.database.close();
  }
});

test("Amber books a refreshed package after its own first booking", async () => {
  const { f, amber } = await twoCrews();

  try {
    const rule = await f.night();
    const first = f.revision();
    const one = contest(2, 1, HELM, rule.decide("ordinary", "main", ["m1", "m2"]), ["m1", "m2"], first);
    const held = contest(2, 2, BELT, rule.decide("ordinary", "main", ["m3"]), ["m3"], first);

    await upload(f, amber, INSTALL_TWO, 2, EVERYONE, [...one, ...held.slice(0, -1)]);
    assert.equal((await f.settlement.settle(2, SETTLE, CHANNELS)).outcome, "waiting");
    const second = f.revision();

    assert.ok(second > first);
    const fresh = await f.night();
    await f.data.storeEvents(amber, INSTALL_TWO, [...held.slice(-1), ...contest(2, 3, RING, fresh.decide("ordinary", "main", ["m1", "m2"]), ["m1", "m2"], second)], UPLOAD);
    assert.equal((await settle(f, 2)).outcome, "settled");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_delivery_receipts"), 3);
    noIncident(f);
  } finally {
    f.database.close();
  }
});
