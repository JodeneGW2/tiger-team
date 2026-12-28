import assert from "node:assert/strict";
import { test } from "node:test";
import type { RawEvent } from "../../src/domain/addon-sync.ts";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { interceptDatabase, award, claims, given, handoff, INSTALL_ONE, INSTALL_TWO, lootSeen, NAMES, OFFICER_NAMES, openFixture, roster, savedOrder, UPLOAD, type AddonNight } from "./addon-fixture.ts";

const bindFirstRaid = (event: RawEvent) => ({ ...event, raid_id: 1, package_id: "p1-1" });

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 } as const;

const AFTER_DEADLINE = "2026-09-19T01:30:00.000Z";

test("recovery between the evidence read and a conflict write: the commit writes nothing, and the next run books with the recovered roster", async () => {
  let before: (() => Promise<void>) | null = null;
  let armed = false;

  const f = await openFixture({
    db: d1 => ({
      batch: async statements => {
        if (armed) {
          armed = false;
          await before?.();
        }

        return d1.batch?.(statements) ?? [];
      },
      prepare(query: string): D1PreparedStatement {
        if (query.startsWith("INSERT INTO addon_awards")) armed = before !== null;

        return d1.prepare(query);
      },
    } satisfies D1Database),
  });

  try {
    f.claim("m1", "Shield", "main");
    f.claim("m2", "Shield", "main");
    const night = await f.night();
    const shield = night.decide("ordinary", "main", ["m1", "m2"]);
    const officer = await f.device("officer");

    await f.store(officer, INSTALL_ONE, [award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(3, 2410, NAMES[shield.winner], SHIELD)]);
    before = async () => {
      before = null;
      await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, EVERYONE)], UPLOAD);
    };

    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "retry", "the guard saw the new upload");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards"), 0, "no conflict row came from the old read");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, "and no incident");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'addon-conflict:%'"), 0, "and no officer note");

    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered"]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_delivery_receipts"), 1, "the recovered roster let the award book with its receipt");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0);
  } finally {
    f.database.close();
  }
});

const DURING = "2026-09-18T18:00:00.000Z";

async function untitledCrews(options: Parameters<typeof openFixture>[0] = {}) {
  const f = await openFixture(options);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done', 'Hyjal')").run();
  f.database.prepare("UPDATE raids SET title = 'Hyjal' WHERE id = 1").run();
  f.database.prepare("UPDATE members SET crew = 'onyx' WHERE id = 'officer'").run();
  f.database.prepare("UPDATE members SET crew = 'amber' WHERE id = 'standin'").run();

  return { f, onyx: await f.device("officer"), amber: await f.device("standin") };
}

test("two raids with the same title and no sign-up: no officer gets a package id, and the events of both stay held instead of joining one raid", async () => {
  const { f, onyx, amber } = await untitledCrews();

  try {
    for (const device of [onyx, amber]) {
      const state = await f.data.state(device.id, DURING);

      assert.equal(state.package_id, null, "no package id is handed out for a guess");
      assert.ok(state.raid !== null, "the package still shows the default raid, so the addon can work");
    }

    const first = await f.data.storeEvents(onyx, INSTALL_ONE, [roster(1, 600, [NAMES.m1])], UPLOAD);
    const second = await f.data.storeEvents(amber, INSTALL_TWO, [roster(1, 600, [NAMES.m3])], UPLOAD);

    assert.deepEqual([first.ambiguous, second.ambiguous], [1, 1]);
    assert.deepEqual(f.rows("SELECT raid_id, ambiguous FROM addon_events ORDER BY install_id"), [{ raid_id: null, ambiguous: 1 }, { raid_id: null, ambiguous: 1 }]);

    assert.equal((await f.data.state(onyx.id, DURING, { raidId: 1 })).package_id, "p1-1");
  } finally {
    f.database.close();
  }
});

test("must fail: an event with a raid_id and no package_id is held while two raids run together, and kept for a raid that runs alone", async () => {
  const { f, onyx } = await untitledCrews();

  try {
    const stored = await f.data.storeEvents(onyx, INSTALL_ONE, [{ ...roster(1, 600, [NAMES.m1]), raid_id: 2 }], UPLOAD);

    assert.equal(stored.ambiguous, 1, "the old Data.lua named raid 2, and nothing proves that it was this officer's raid");
    assert.deepEqual(f.rows("SELECT raid_id, ambiguous FROM addon_events"), [{ raid_id: null, ambiguous: 1 }]);

    const bound = await f.data.storeEvents(onyx, INSTALL_ONE, [{ ...roster(2, 700, [NAMES.m1]), raid_id: 2, package_id: "p2-1" }], UPLOAD);

    assert.deepEqual(bound.raids, [2]);

    f.database.prepare("UPDATE raids SET starts_at = '2026-09-18T21:00:00Z', ends_at = '2026-09-18T23:00:00Z' WHERE id = 2").run();
    const alone = await f.data.storeEvents(onyx, INSTALL_ONE, [{ ...roster(3, 600, [NAMES.m1]), raid_id: 1 }], UPLOAD);

    assert.deepEqual(alone.raids, [1]);
  } finally {
    f.database.close();
  }
});

function legacyItem(slot: string, item: string, itemId: number, boss: string, claimants: readonly string[], decided: ReturnType<AddonNight["decide"]>, revision: number) {
  return [
    roster(1, 600, EVERYONE),
    lootSeen(10, 2300, boss, [{ slot, item, itemId }]),
    claims(11, 2390, { slot, item, itemId, batch: `batch-${boss}`, entries: claimants.map(name => ({ name, claim: "main" as const })) }),
    award(12, 2400, { slot, item, itemId, boss, order: 1, revision, ...decided.fields }),
    given(13, 2410, NAMES[decided.winner], { slot, item, itemId }),
  ];
}

test("two old addons that both write loot-1:1 never share a raid: the second window stays held, and it gets a key of its own when an officer assigns it", async () => {
  const { f, onyx, amber } = await untitledCrews();

  try {
    const revision = f.revision();
    const onyxRule = await f.night();
    const amberRule = await f.night();
    const shield = onyxRule.decide("ordinary", "main", ["m1", "m2"]);
    const helm = amberRule.decide("ordinary", "main", ["m3", "m4"]);

    const first = await f.data.storeEvents(onyx, INSTALL_ONE, legacyItem("loot-1:1", "Shield", 5001, "Boss One", [NAMES.m1, NAMES.m2], shield, revision), UPLOAD);

    assert.equal(first.ambiguous, 5, "two raids run together and the old addon names none");
    assert.deepEqual(await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "officer", now: UPLOAD }), { outcome: "ok", moved: 5, raidId: 1 });

    const second = await f.data.storeEvents(amber, INSTALL_TWO, legacyItem("loot-1:1", "Helm", 5002, "Boss Two", [NAMES.m3, NAMES.m4], helm, revision), UPLOAD);

    assert.equal(second.ambiguous, 5, "the key of Onyx's raid does not take Amber's window");
    assert.deepEqual(f.rows("SELECT DISTINCT raid_id FROM addon_events WHERE install_id = ?", INSTALL_TWO), [{ raid_id: null }]);
    assert.deepEqual(await f.data.assignAmbiguousEvents({ installId: INSTALL_TWO, seqs: "all", raidId: 2, actorId: "standin", now: UPLOAD }), { outcome: "ok", moved: 5, raidId: 2 }, "no slot conflict");

    const slots = f.rows("SELECT raid_id, json_extract(payload, '$.slot_key') AS slot FROM addon_events WHERE kind = 'award' ORDER BY raid_id");

    assert.deepEqual(slots, [{ raid_id: 1, slot: `loot-${INSTALL_ONE}-1-1:1` }, { raid_id: 2, slot: `loot-${INSTALL_TWO}-2-1:1` }], "both installs get scoped keys");
    assert.equal(f.rows("SELECT json_extract(payload, '$.items[0].slot_key') AS slot FROM addon_events WHERE kind = 'loot_seen' AND raid_id = 2")[0]?.["slot"], `loot-${INSTALL_TWO}-2-1:1`, "the loot window follows");

    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, { officers: null, raid: null })).outcome, "settled");
    assert.equal((await f.settlement.settle(2, AFTER_DEADLINE, { officers: null, raid: null })).outcome, "settled");
    assert.deepEqual(f.rows("SELECT raid_id, state FROM addon_awards ORDER BY raid_id"), [{ raid_id: 1, state: "delivered" }, { raid_id: 2, state: "delivered" }], "both raids settle on their own slot");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0);
  } finally {
    f.database.close();
  }
});

test("on-time rosters that an officer recovers after the raid closed give the member the full attendance, and an open award is not changed", async () => {
  const { f, onyx } = await untitledCrews();

  try {
    const minutes = () => f.rows("SELECT minutes FROM attendance WHERE raid_id = 1 AND member_id = 'm1'")[0]?.["minutes"];

    await f.data.storeEvents(onyx, INSTALL_ONE, [bindFirstRaid(roster(1, 600, [NAMES.m1])), bindFirstRaid(roster(2, 900, [NAMES.m1]))], UPLOAD);
    const hour = Array.from({ length: 12 }, (_, index) => roster(index + 3, 1_200 + index * 300, [NAMES.m1]));

    await f.data.storeEvents(onyx, INSTALL_ONE, hour, UPLOAD);
    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, { officers: null, raid: null })).outcome, "settled");
    const closed = Number(minutes());

    assert.ok(closed > 0 && closed <= 10, "the close saw only the bound rosters");

    assert.deepEqual(await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "officer", now: AFTER_DEADLINE }), { outcome: "ok", moved: 12, raidId: 1 });
    assert.equal((await f.settlement.settle(1, AFTER_DEADLINE, { officers: null, raid: null })).outcome, "busy", "a closed raid is read late, never booked again");
    assert.ok(Number(minutes()) >= 55, `the recovered hour counts: ${String(minutes())} minutes`);
    assert.equal(f.rows("SELECT source FROM attendance WHERE raid_id = 1 AND member_id = 'm1'")[0]?.["source"], "addon");

    f.database.prepare("UPDATE attendance SET source = 'officer', minutes = 7 WHERE raid_id = 1 AND member_id = 'm1'").run();
    await f.data.storeEvents(onyx, INSTALL_ONE, [roster(20, 1_200 + 12 * 300, [NAMES.m1])], UPLOAD);
    await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "officer", now: AFTER_DEADLINE });
    await f.settlement.settle(1, AFTER_DEADLINE, { officers: null, raid: null });
    assert.equal(minutes(), 7, "the manual record stays");
  } finally {
    f.database.close();
  }
});

test("a held roster recovered immediately before a delivered award commits forces a fresh booking decision", async () => {
  let recover: (() => Promise<void>) | undefined;
  let booking = false;

  const { f, onyx } = await untitledCrews({ db: db => ({
    prepare(query) {
      if (query.includes("INSERT INTO qm_drops")) booking = true;

      return db.prepare(query);
    },
    async batch(statements) {
      if (booking && recover !== undefined) {
        const move = recover;

        recover = undefined;
        await move();
      }

      return db.batch?.(statements) ?? [];
    },
  }) });

  try {
    const rule = await f.night();
    const item = legacyItem(SHIELD.slot, SHIELD.item, SHIELD.itemId, "Boss", [NAMES.m1, NAMES.m2], rule.decide("ordinary", "main", ["m1", "m2"]), f.revision());
    await f.data.storeEvents(onyx, INSTALL_ONE, item.map(bindFirstRaid), UPLOAD);
    await f.data.storeEvents(onyx, INSTALL_ONE, [roster(9, 2200, [])], UPLOAD);
    recover = async () => {
      assert.equal((await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: [9], raidId: 1, actorId: "officer", now: AFTER_DEADLINE })).outcome, "ok");
    };

    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "retry");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_delivery_receipts"), 0);
    assert.deepEqual(f.awardStates(), []);
    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), [`${SHIELD.slot} conflict`]);
  } finally {
    f.database.close();
  }
});

test("concurrent recovery of two old loot-1:1 windows books one receipt for each crew", async () => {
  const { f, onyx, amber } = await untitledCrews();

  try {
    for (const [device, install, names, itemId] of [[onyx, INSTALL_ONE, ["m1", "m2"], 5001], [amber, INSTALL_TWO, ["m3", "m4"], 5002]] as const) {
      const rule = await f.night();
      const contents = legacyItem("loot-1:1", `Item ${itemId}`, itemId, "Boss", names.map(member => NAMES[member]), rule.decide("ordinary", "main", names), f.revision());

      assert.equal((await f.data.storeEvents(device, install, contents, UPLOAD)).ambiguous, 5);
    }

    const results = await Promise.all([
      f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "officer", now: UPLOAD }),
      f.data.assignAmbiguousEvents({ installId: INSTALL_TWO, seqs: "all", raidId: 2, actorId: "standin", now: UPLOAD }),
    ]);

    assert.deepEqual(results.map(result => result.outcome), ["ok", "ok"]);

    for (const id of [1, 2]) assert.equal((await f.settlement.settle(id, AFTER_DEADLINE, { officers: null, raid: null })).outcome, "settled");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_delivery_receipts"), 2);
    assert.equal(f.count("SELECT COUNT(DISTINCT slot_key) AS n FROM addon_awards WHERE state = 'delivered'"), 2);
  } finally {
    f.database.close();
  }
});

test("an older recount cannot replace 65 recovered minutes with its earlier five minutes", async () => {
  let afterRead: (() => Promise<void>) | undefined;

  const { f, onyx } = await untitledCrews({ db: db => interceptDatabase(db, {
    async afterAll(query) {
      if (!query.includes("FROM raid_bench_marks WHERE raid_id")) return;
      const pending = afterRead;

      afterRead = undefined;
      await pending?.();
    },
  }) });

  try {
    const minutes = () => f.count("SELECT minutes AS n FROM attendance WHERE raid_id = 1 AND member_id = 'm1'");
    await f.data.storeEvents(onyx, INSTALL_ONE, [bindFirstRaid(roster(1, 600, [NAMES.m1]))], UPLOAD);
    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled");
    assert.equal(minutes(), 5);
    await f.data.storeEvents(onyx, INSTALL_ONE, Array.from({ length: 12 }, (_, i) => roster(i + 2, 900 + 300 * i, [NAMES.m1])), UPLOAD);
    afterRead = async () => {
      assert.equal((await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "officer", now: AFTER_DEADLINE })).outcome, "ok");
      await f.settle(AFTER_DEADLINE);
      assert.equal(minutes(), 65);
    };

    await f.settle(AFTER_DEADLINE);
    assert.equal(minutes(), 65);
    assert.deepEqual(f.rows("SELECT upload_generation, late_read_generation FROM addon_raid_settlements WHERE raid_id = 1"), [{ upload_generation: 2, late_read_generation: 2 }]);
  } finally {
    f.database.close();
  }
});

test("a roster recovered after close clears addon attendance below one minute", async () => {
  const { f, onyx } = await untitledCrews();

  try {
    await f.data.storeEvents(onyx, INSTALL_ONE, [bindFirstRaid(roster(1, 600, [NAMES.m1, NAMES.m2])), roster(2, 630, [])], UPLOAD);
    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM attendance WHERE minutes = 5"), 2);
    f.database.prepare("UPDATE attendance SET source = 'officer' WHERE member_id = 'm2'").run();
    assert.equal((await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "officer", now: AFTER_DEADLINE })).outcome, "ok");
    await f.settle(AFTER_DEADLINE);
    assert.deepEqual(f.rows("SELECT member_id, minutes FROM attendance WHERE raid_id = 1"), [{ member_id: "m2", minutes: 5 }]);
  } finally {
    f.database.close();
  }
});

test("a writer handoff with a refreshed package keeps the opening revision of a two-item window", async () => {
  const { f, onyx, amber } = await untitledCrews();

  try {
    const first = { slot: "C:1", item: "Shield", itemId: 5001 };
    const second = { slot: "C:2", item: "Helm", itemId: 5002 };
    const boss = "Boss 12";
    const rule = await f.night();
    const opening = f.revision();

    await f.data.storeEvents(onyx, INSTALL_ONE, [roster(1, 600, EVERYONE), lootSeen(2, 2300, boss, [first, second]),
      claims(3, 2350, { ...first, entries: [{ name: NAMES.m1, claim: "main" }] }),
      award(4, 2400, { ...first, boss, order: 1, revision: opening, ...rule.decide("ordinary", "main", ["m1"]).fields }),
      given(5, 2410, NAMES.m1, first)].map(bindFirstRaid), UPLOAD);
    f.database.prepare("UPDATE qm_seasons SET ledger_revision = ledger_revision + 5 WHERE id = 1").run();
    const fresh = f.revision();

    assert.deepEqual(savedOrder(boss, [first, second], opening), [first.slot, second.slot]);
    assert.deepEqual(savedOrder(boss, [first, second], fresh), [second.slot, first.slot]);

    for (const device of [onyx, amber]) assert.equal((await f.data.state(device.id, DURING, { raidId: 1 })).season?.ledger_revision, fresh);
    await f.data.storeEvents(amber, INSTALL_TWO, [roster(1, 600, [...EVERYONE, OFFICER_NAMES.standin]),
      handoff(2, 2420, OFFICER_NAMES.standin, OFFICER_NAMES.officer),
      claims(3, 2450, { ...second, entries: [{ name: NAMES.m2, claim: "main" }] }),
      award(4, 2500, { ...second, boss, order: 2, revision: fresh, ...rule.decide("ordinary", "main", ["m2"]).fields }),
      given(5, 2510, NAMES.m2, second)].map(bindFirstRaid), UPLOAD);

    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["C:1 delivered", "C:2 delivered"]);
  } finally {
    f.database.close();
  }
});

test("the shuffle of a recovered two-item window uses the two keys that the writer saw", async () => {
  const { f, onyx, amber } = await untitledCrews();

  try {
    const boss = "Boss 1";
    const items = [{ slot: "loot-1:1", item: "Shield", itemId: 5001 }, { slot: "loot-1:2", item: "Helm", itemId: 5002 }];
    const rule = await f.night();
    const rev = f.revision();

    assert.deepEqual(savedOrder(boss, items, rev), items.map(item => item.slot));
    await f.data.storeEvents(amber, INSTALL_TWO, [{ ...lootSeen(1, 2300, boss, items), raid_id: 2, package_id: "p2-1" }], UPLOAD);
    await f.data.storeEvents(onyx, INSTALL_ONE, [roster(1, 600, EVERYONE), lootSeen(2, 2300, boss, items), ...items.flatMap((item, i) => [
      claims(3 + i * 3, 2350 + i * 100, { ...item, entries: [{ name: NAMES.m1, claim: "main" }] }),
      award(4 + i * 3, 2400 + i * 100, { ...item, boss, order: i + 1, revision: rev, ...rule.decide("ordinary", "main", ["m1"]).fields }),
      given(5 + i * 3, 2410 + i * 100, NAMES.m1, item),
    ])], UPLOAD);
    assert.equal((await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "officer", now: UPLOAD })).outcome, "ok");
    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled");
    assert.deepEqual(f.rows("SELECT state FROM addon_awards WHERE raid_id = 1 ORDER BY ord"), [{ state: "delivered" }, { state: "delivered" }]);
  } finally {
    f.database.close();
  }
});

test("a later delivery from a long install ID finds its recovered legacy slot", async () => {
  const { f, onyx } = await untitledCrews();

  try {
    const install = "a".repeat(64);
    const slot = "loot-123456789:1";
    const rule = await f.night();
    const contents = legacyItem(slot, "Shield", 5001, "One", [NAMES.m1, NAMES.m2], rule.decide("ordinary", "main", ["m1", "m2"]), f.revision());

    await f.data.storeEvents(onyx, install, contents.slice(0, -1), UPLOAD);
    assert.equal((await f.data.assignAmbiguousEvents({ installId: install, seqs: "all", raidId: 1, actorId: "officer", now: UPLOAD })).outcome, "ok");
    assert.deepEqual((await f.data.storeEvents(onyx, install, contents.slice(-1), UPLOAD)).raids, [1]);
    assert.equal((await f.settle(AFTER_DEADLINE)).outcome, "settled");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_delivery_receipts"), 1);

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (3, '2026-09-25T17:00:00Z', '2026-09-25T19:00:00Z', 'Hyjal', 10, 'done')").run();
    const nextWeek = lootSeen(20, 7 * 86400 + 2300, "One", [{ ...SHIELD, slot }]);

    assert.deepEqual((await f.data.storeEvents(onyx, install, [nextWeek], "2026-09-25T19:10:00Z")).raids, [3]);
  } finally {
    f.database.close();
  }
});
