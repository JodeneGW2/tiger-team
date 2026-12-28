import assert from "node:assert/strict";
import { test } from "node:test";
import { crewOfRaidTitle } from "@tiger/core/crews";
import { openingOrder, startSeason } from "../../src/domain/quartermaster.ts";
import { run } from "../run-effect.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { roster, INSTALL_ONE, INSTALL_TWO, NAMES, openFixture, UPLOAD } from "./addon-fixture.ts";

const DURING = "2026-09-18T18:00:00.000Z";

const LATER = "2026-09-18T19:40:00.000Z";

async function twoNamedCrews() {
  const f = await openFixture();

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  f.database.prepare("UPDATE raids SET title = 'Onyx night' WHERE id = 1").run();
  f.database.prepare("UPDATE raids SET title = 'Amber night' WHERE id = 2").run();

  return f;
}

test("a raid title names one crew, or none", () => {
  assert.equal(crewOfRaidTitle("Onyx night"), "onyx");
  assert.equal(crewOfRaidTitle("amber Hyjal"), "amber");
  assert.equal(crewOfRaidTitle("Onyx and Amber together"), null);
  assert.equal(crewOfRaidTitle("Synthetic test"), null);
  assert.equal(crewOfRaidTitle("Onyxia lair"), null, "a longer word is not a crew");
});

test("two raids at one time and no sign-up: the Discord crew role of the officer picks the raid that names the crew", async () => {
  const f = await twoNamedCrews();

  try {
    f.database.prepare("UPDATE members SET crew = 'amber' WHERE id = 'officer'").run();
    f.database.prepare("UPDATE members SET crew = 'onyx' WHERE id = 'standin'").run();
    const amber = await f.device("officer");
    const onyx = await f.device("standin");

    assert.equal((await f.data.state(amber.id, DURING)).raid?.id, 2, "the Amber officer gets the Amber raid");
    assert.equal((await f.data.state(onyx.id, DURING)).raid?.id, 1, "the Onyx officer gets the Onyx raid");

    f.database.prepare("UPDATE members SET crew = NULL WHERE id = 'standin'").run();
    assert.equal((await f.data.state(onyx.id, DURING)).raid?.id, 2, "no crew role: the default raid");

    f.database.prepare("UPDATE members SET crew = 'onyx' WHERE id = 'standin'").run();
    f.database.prepare("UPDATE raids SET title = 'Onyx and Amber' WHERE id = 1").run();
    assert.equal((await f.data.state(onyx.id, DURING)).raid?.id, 2, "raid 1 names both crews, so it is not the Onyx raid");

    f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'standin', NULL, 'in', ?)").run(UPLOAD);
    assert.equal((await f.data.state(onyx.id, DURING)).raid?.id, 1, "the sign-up wins");
  } finally {
    f.database.close();
  }
});

async function heldNight() {
  const f = await twoNamedCrews();
  const onyx = await f.device("officer");
  const stored = await f.data.storeEvents(onyx, INSTALL_ONE, [roster(1, 600, [NAMES.m1]), roster(2, 700, [NAMES.m2]), roster(3, 800, [NAMES.m3])], UPLOAD);

  assert.equal(stored.ambiguous, 3);

  return { f, onyx };
}

test("an officer puts held events in a raid: they leave the held state and the raid gets a new upload generation", async () => {
  const { f } = await heldNight();

  try {
    const generation = () => f.rows("SELECT raid_id, upload_generation, last_upload_at FROM addon_raid_settlements ORDER BY raid_id");
    const held = () => f.rows("SELECT seq, raid_id, ambiguous FROM addon_events ORDER BY seq");

    assert.deepEqual(generation(), [], "held events belong to no raid, so no raid has a generation");
    const times = f.rows("SELECT MIN(at) AS first, MAX(at) AS last FROM addon_events")[0];

    assert.deepEqual(await f.data.heldEvents("officer"), [{ installId: INSTALL_ONE, owner: "officer", events: 3, firstAt: times?.["first"], lastAt: times?.["last"] }]);
    assert.deepEqual(await f.data.heldEvents("standin"), [], "another officer has no held event of this uploader");

    const input = { installId: INSTALL_ONE, seqs: "all" as const, raidId: 2, actorId: "officer", now: LATER };

    assert.deepEqual(await f.data.assignAmbiguousEvents({ ...input, actorId: "m1" }), { outcome: "not_authorized" }, "a raider cannot");
    assert.deepEqual(await f.data.assignAmbiguousEvents({ ...input, actorId: "standin" }), { outcome: "none" }, "another officer cannot move the events of this uploader");
    assert.deepEqual(await f.data.assignAmbiguousEvents({ ...input, raidId: 99 }), { outcome: "no_raid" }, "an unknown raid");
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (3, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'cancelled')").run();
    assert.deepEqual(await f.data.assignAmbiguousEvents({ ...input, raidId: 3 }), { outcome: "no_raid" }, "a cancelled raid");
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (4, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 1, 'planned')").run();
    assert.deepEqual(await f.data.assignAmbiguousEvents({ ...input, raidId: 4 }), { outcome: "no_raid" }, "an optional run");
    assert.deepEqual(held().map(row => row["ambiguous"]), [1, 1, 1], "every refusal changed nothing");
    assert.deepEqual(generation(), []);

    assert.deepEqual(await f.data.assignAmbiguousEvents({ ...input, seqs: [2] }), { outcome: "ok", moved: 1, raidId: 2 });
    assert.deepEqual(held(), [{ seq: 1, raid_id: null, ambiguous: 1 }, { seq: 2, raid_id: 2, ambiguous: 0 }, { seq: 3, raid_id: null, ambiguous: 1 }]);
    assert.deepEqual(generation(), [{ raid_id: 2, upload_generation: 1, last_upload_at: LATER }]);

    assert.deepEqual(await f.data.assignAmbiguousEvents({ ...input, seqs: [2] }), { outcome: "none" }, "an event that moved is not held any more");
    assert.deepEqual(await f.data.assignAmbiguousEvents({ ...input, now: "2026-09-18T19:50:00.000Z" }), { outcome: "ok", moved: 2, raidId: 2 });
    assert.deepEqual(held().map(row => [row["raid_id"], row["ambiguous"]]), [[2, 0], [2, 0], [2, 0]]);
    assert.deepEqual(generation(), [{ raid_id: 2, upload_generation: 2, last_upload_at: "2026-09-18T19:50:00.000Z" }]);
    assert.deepEqual(await f.data.heldEvents("officer"), []);
  } finally {
    f.database.close();
  }
});

test("held events that an officer assigned are read by the raid of that officer's choice only", async () => {
  const { f, onyx } = await heldNight();

  try {
    assert.ok((await f.data.state(onyx.id, DURING)).notes.some(note => note.includes("3 uploaded events did not fit one raid")));
    assert.deepEqual(await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "officer", now: LATER }), { outcome: "ok", moved: 3, raidId: 1 });
    assert.equal((await f.data.state(onyx.id, DURING)).notes.some(note => note.includes("did not fit one raid")), false, "nothing is held any more");
    assert.deepEqual(f.rows("SELECT raid_id FROM addon_raid_settlements"), [{ raid_id: 1 }]);
    const second = await f.data.storeEvents(onyx, INSTALL_TWO, [roster(1, 900, [NAMES.m4])], LATER);

    assert.equal(second.ambiguous, 1);
    assert.deepEqual(await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "officer", now: LATER }), { outcome: "none" });
  } finally {
    f.database.close();
  }
});

test("held events with a loot slot that another raid has do not move, and the raid that they would join keeps settling", async () => {
  const { f, onyx } = await heldNight();

  try {
    const put = (seq: number, kind: string, slot: string, raidId: number | null) => f.database.prepare(`INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous)
      VALUES (?, ?, ?, ?, ?, 1789752600, ?, 1, ?, ?, ?)`).run(`${INSTALL_ONE}:${seq}`, onyx.id, INSTALL_ONE, seq, kind, JSON.stringify(kind === "loot_seen" ? { kind, items: [{ slot_key: slot }] } : { kind, slot_key: slot }), raidId, UPLOAD, raidId === null ? 1 : 0);

    put(20, "award", "Creature-0-9:1", 1);
    put(21, "award", "Creature-0-9:1", null);
    const input = { installId: INSTALL_ONE, seqs: "all" as const, actorId: "officer", now: LATER };
    const held = () => f.rows("SELECT COUNT(*) AS n FROM addon_events WHERE ambiguous = 1")[0]?.["n"];

    assert.equal(held(), 4);
    assert.deepEqual(await f.data.assignAmbiguousEvents({ ...input, raidId: 2 }), { outcome: "slot_conflict" }, "the slot is in raid 1, so raid 2 refuses it");
    assert.equal(held(), 4, "nothing moved");
    assert.deepEqual(f.rows("SELECT raid_id FROM addon_raid_settlements"), [], "the other raid has no new generation");

    put(22, "loot_seen", "Creature-0-9:2", null);
    put(23, "loot_seen", "Creature-0-9:2", 1);
    put(24, "award", "Creature-0-9:3", null);
    f.database.prepare("DELETE FROM addon_events WHERE seq IN (20, 21)").run();
    assert.deepEqual(await f.data.assignAmbiguousEvents({ ...input, raidId: 2 }), { outcome: "slot_conflict" }, "a loot window of raid 1 lists the slot");
    f.database.prepare("DELETE FROM addon_events WHERE seq IN (22, 23)").run();
    f.database.prepare(`INSERT INTO addon_awards (slot_key, raid_id, ord, item_id, item_name, boss, state, settled_at) VALUES ('Creature-0-9:3', 1, 1, 5001, 'Shield', 'One', 'unclaimed', ?)`).run(UPLOAD);
    assert.deepEqual(await f.data.assignAmbiguousEvents({ ...input, raidId: 2 }), { outcome: "slot_conflict" }, "an award row of raid 1 has the slot");

    const same = await f.data.assignAmbiguousEvents({ ...input, raidId: 1 });

    assert.deepEqual(same, { outcome: "ok", moved: 4, raidId: 1 });
  } finally {
    f.database.close();
  }
});

test("held events: the GM recovers the held events of any officer's uploader, an officer only their own, and a revoked uploader is not listed", async () => {
  const { f, onyx } = await heldNight();

  try {
    const times = f.rows("SELECT MIN(at) AS first, MAX(at) AS last FROM addon_events")[0];
    const listed = [{ installId: INSTALL_ONE, owner: "officer", events: 3, firstAt: times?.["first"], lastAt: times?.["last"] }];

    assert.deepEqual(await f.data.heldEvents("gm"), listed, "the GM sees the held events of the officer's uploader");
    assert.deepEqual(await f.data.heldEvents("standin"), [], "another officer does not");
    assert.deepEqual(await f.data.heldEvents("m1"), [], "a raider has none");

    f.database.prepare("UPDATE addon_devices SET revoked_at = ? WHERE id = ?").run(LATER, onyx.id);
    assert.deepEqual(await f.data.heldEvents("officer"), [], "a revoked uploader is not listed");
    assert.deepEqual(await f.data.heldEvents("gm"), []);
    assert.deepEqual(await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 2, actorId: "officer", now: LATER }), { outcome: "none" }, "nor assignable");
    assert.deepEqual(await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 2, actorId: "gm", now: LATER }), { outcome: "none" });
    assert.deepEqual(f.rows("SELECT raid_id, ambiguous FROM addon_events ORDER BY seq").map(row => row["ambiguous"]), [1, 1, 1], "nothing moved");

    f.database.prepare("UPDATE addon_devices SET revoked_at = NULL WHERE id = ?").run(onyx.id);
    assert.deepEqual(await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 2, actorId: "gm", now: LATER }), { outcome: "ok", moved: 3, raidId: 2 }, "the GM puts them in a raid");
    assert.deepEqual(await f.data.heldEvents("gm"), [], "they are not held any more");
  } finally {
    f.database.close();
  }
});

test("a season keeps its opening order, and later wins do not change it", async () => {
  const f = await openFixture();

  try {
    const opening = await run(f.d1, openingOrder());

    assert.ok(opening !== null);
    assert.equal(opening.season, "Test");

    const names = { ordinary: opening.ledgers.ordinary, prized: opening.ledgers.prized, offspec: opening.ledgers.offspec };

    for (const ledger of Object.values(names)) assert.equal(ledger.length, 7, "the roster of the draw: gm, officer, standin and the four raiders");

    f.database.prepare("UPDATE qm_accounts SET turn = turn + 100 WHERE ledger = 'prized' AND member_id = (SELECT member_id FROM qm_accounts WHERE ledger = 'prized' ORDER BY turn LIMIT 1)").run();
    assert.deepEqual(await run(f.d1, openingOrder("Test")), opening);
    assert.equal(await run(f.d1, openingOrder("No such season")), null);
  } finally {
    f.database.close();
  }
});

function failingBatches(flag: { failing: boolean }): (d1: D1Database) => D1Database {
  return d1 => ({
    prepare: query => d1.prepare(query),
    batch: statements => d1.batch?.(flag.failing ? [...statements, d1.prepare("SELECT * FROM no_such_table")] : statements) ?? Promise.resolve([]),
  } satisfies D1Database);
}

test("the first season opens with its draw or not at all: a failed batch leaves no empty season, and the retry draws", async () => {
  const flag = { failing: false };
  const f = await openFixture({ db: failingBatches(flag) });

  try {
    f.database.exec("UPDATE raids SET season_id = NULL; DELETE FROM qm_accounts; DELETE FROM qm_seasons");

    flag.failing = true;
    await assert.rejects(run(f.d1, startSeason({ member_id: "gm" }, { name: "First", seed: "fixed", now: "2026-09-01T00:00:00Z" })));
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_seasons"), 0, "no season opened without its accounts");

    flag.failing = false;
    const started = await run(f.d1, startSeason({ member_id: "gm" }, { name: "First", seed: "fixed", now: "2026-09-01T00:00:00Z" }));

    assert.equal(started.outcome, "ok", "the retry is not answered with already_open");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = (SELECT id FROM qm_seasons WHERE name = 'First')"), 24, "8 raid-rank members in 3 ledgers");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_seasons WHERE opening_order IS NOT NULL"), 1, "the opening order is saved with the season");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM raids WHERE season_id IS NULL"), 0, "the planned raids play in the season");
  } finally {
    f.database.close();
  }
});

test("the next season keeps the opening order that it inherited, joiners at the back, and a turn change right after the batch cannot rewrite it", async () => {
  let afterBatch: (() => void) | null = null;

  const f = await openFixture({
    db: d1 => ({
      prepare: query => d1.prepare(query),
      batch: async statements => {
        const done = await (d1.batch?.(statements) ?? Promise.resolve([]));

        afterBatch?.();

        return done;
      },
    } satisfies D1Database),
  });

  try {
    const closing = f.rows("SELECT member_id FROM qm_accounts WHERE ledger = 'ordinary' ORDER BY turn").map(row => String(row["member_id"]));

    afterBatch = () => {
      afterBatch = null;
      f.database.prepare("UPDATE qm_accounts SET turn = turn + 100 WHERE ledger = 'ordinary' AND season_id = (SELECT id FROM qm_seasons WHERE status = 'open') AND member_id = ?").run(closing[0] ?? "");
    };

    const next = await run(f.d1, startSeason({ member_id: "gm" }, { name: "Second", seed: "fixed", now: "2026-09-19T20:00:00.000Z" }));

    assert.equal(next.outcome, "ok");
    assert.equal(afterBatch, null, "the turn changed after the batch");
    const opening = await run(f.d1, openingOrder("Second"));
    const names = new Map(f.rows("SELECT id, display_name FROM members").map(row => [String(row["id"]), String(row["display_name"])]));

    assert.deepEqual(opening?.ledgers.ordinary, [...closing, "m5"].map(id => names.get(id)), "the first member stays first, and the member who joined after the draw is last");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE member_id = 'm5' AND season_id = (SELECT id FROM qm_seasons WHERE name = 'Second')"), 3, "the joiner is in the three ledgers");
  } finally {
    f.database.close();
  }
});

test("an Amber signup gets the Amber package before its start while Onyx is raiding", async () => {
  const f = await twoNamedCrews();

  try {
    f.database.prepare("UPDATE raids SET starts_at = '2026-09-18T18:00:00Z' WHERE id = 2").run();
    f.database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (2, 'officer', 'in', ?)").run(UPLOAD);
    const device = await f.device("officer");

    assert.equal((await f.data.state(device.id, "2026-09-18T17:15:00Z")).package_id, "p2-1");
  } finally {
    f.database.close();
  }
});

test("concurrent rollover requests return one opening order and one already_open outcome", async () => {
  for (const other of ["Second", "Third"]) {
    const f = await openFixture();

    try {
      const start = (name: string) => run(f.d1, startSeason({ member_id: "gm" }, { name, seed: "fixed", now: "2026-09-19T20:00:00Z" }));
      const results = await Promise.all([start("Second"), start(other)]);

      assert.deepEqual(results.map(result => result.outcome).sort(), ["already_open", "ok"]);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_seasons"), 2);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = (SELECT id FROM qm_seasons WHERE status = 'open')"), 24);
    } finally {
      f.database.close();
    }
  }
});
