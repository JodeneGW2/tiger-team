import assert from "node:assert/strict";
import { test } from "node:test";
import { creditedRaidCounts, creditedRaids, ledgerStandings, openingOrder, preview, readMemberStanding, seasonAwards } from "../../src/domain/quartermaster.ts";
import type { MemberStanding, Standing } from "../../src/stores/quartermaster-store.ts";
import { raidSnapshot } from "../../src/domain/raid-snapshot.ts";
import { run } from "../run-effect.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { creditText } from "@tiger/core/quartermaster";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { openFixture } from "./addon-fixture.ts";

const NOW = "2026-12-09T12:00:00.000Z";

async function standingOf(db: D1Database, memberId: string): Promise<MemberStanding | null> {
  const result = await run(db, readMemberStanding({ member_id: memberId }, NOW));

  assert.equal(result.status, "ok", memberId);

  return result.standing;
}

test("the prized list puts the qualified members first with the position counted through both groups", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());

  for (let id = 2; id <= 7; id++) {
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional) VALUES (?, ?, ?, 'Past', 10, 'done', 0)").run(id, `2026-09-0${id}T17:00:00Z`, `2026-09-0${id}T19:00:00Z`);
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'm4', 'present', 60, 'officer', ?)").run(id, `2026-09-0${id}T19:00:00Z`);
  }

  f.database.exec("UPDATE qm_accounts SET credit_num = '-3', credit_den = '1' WHERE ledger = 'prized' AND member_id = 'm4'");

  const { prized, ordinary } = await run(f.d1, ledgerStandings(undefined, NOW));

  assert.equal(prized[0]?.memberId, "m4", "a qualified member with the lowest credit is first");
  assert.equal(prized[0]?.qualified, true);
  assert.ok(prized.slice(1).every(row => !row.qualified));
  assert.deepEqual(prized.map(row => row.position), prized.map((_, index) => index + 1));
  assert.equal(ordinary.find(row => row.memberId === "m5")?.turn, ordinary.length, "a new member has the last turn");
  assert.deepEqual(ordinary.map(row => row.turn).toSorted((left, right) => left - right), ordinary.map((_, index) => index + 1), "the turn is a rank");
});

test("a main character name shows, never an alt, and a closed season adds no new member", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const open = await run(f.d1, ledgerStandings(undefined, NOW));

  assert.equal(open.ordinary.find(row => row.memberId === "m1")?.name, "Alder Stone");
  assert.ok(open.ordinary.every(row => row.name !== "Ash Grove"));
  assert.equal(open.ordinary.find(row => row.memberId === "m5")?.isNew, true, "m5 joined after the draw and has no account");

  f.database.exec("UPDATE qm_seasons SET status = 'closed'");
  const closed = await run(f.d1, ledgerStandings(1, NOW));

  assert.equal(closed.ordinary.some(row => row.memberId === "m5"), false);
  assert.deepEqual(await run(f.d1, seasonAwards({ seasonId: 1, limit: 5 })), []);
  assert.deepEqual(await run(f.d1, ledgerStandings(99, NOW)), { ordinary: [], prized: [], offspec: [] });
});

test("a held sixth raid stays out of public standings and member views until publication", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());

  for (let id = 2; id <= 7; id++) {
    const heldUntil = id === 7 ? "2026-12-20T00:00:00.000Z" : null;

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional, held_until) VALUES (?, ?, ?, 'Past', 10, 'done', 0, ?)").run(id, `2026-09-0${id}T17:00:00Z`, `2026-09-0${id}T19:00:00Z`, heldUntil);
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'm4', 'present', 60, 'officer', ?)").run(id, `2026-09-0${id}T19:00:00Z`);
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'officer', 'present', 60, 'officer', ?)").run(id, `2026-09-0${id}T19:00:00Z`);
  }

  f.database.exec("UPDATE qm_accounts SET credit_num = '-3', credit_den = '1' WHERE ledger = 'prized' AND member_id = 'm4'");
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES ('former', 'former', 'officer', '[]', '2026-01-01T00:00:00Z', '2026-08-01T00:00:00Z')").run();

  assert.equal(await run(f.d1, creditedRaids("m4", NOW, { kind: "published" })), 5);
  assert.equal(await run(f.d1, creditedRaids("m4", NOW, { kind: "viewer", viewerId: "m4" })), 5);
  assert.equal(await run(f.d1, creditedRaids("m4", NOW, { kind: "viewer", viewerId: "officer" })), 6);
  assert.equal(await run(f.d1, creditedRaids("m4", NOW, { kind: "viewer", viewerId: "former" })), 5);
  assert.equal((await run(f.d1, creditedRaidCounts(NOW, null, { kind: "internal" }))).get("m4"), 6);

  const snapshot = await run(f.d1, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:35:00Z"));

  assert.equal(snapshot?.credited["m4"], 6, "internal raid snapshots keep held raids");

  const before = await run(f.d1, ledgerStandings(1, NOW));

  assert.equal(before.prized.find(row => row.memberId === "m4")?.qualified, false);
  assert.notEqual(before.prized[0]?.memberId, "m4");
  assert.equal(before.prized.find(row => row.memberId === "officer")?.qualified, false);
  assert.equal((await standingOf(f.d1, "m4"))?.creditedRaids, 5);
  assert.equal((await standingOf(f.d1, "m4"))?.qualified, false);
  assert.equal((await run(f.d1, preview("m4", "Crown", NOW))).need?.group, "recruit main");
  assert.equal((await standingOf(f.d1, "officer"))?.creditedRaids, 6);
  assert.equal((await standingOf(f.d1, "officer"))?.qualified, true);
  assert.equal((await run(f.d1, preview("officer", "Crown", NOW))).need?.group, "qualified main");

  f.database.exec("UPDATE raids SET held_until = NULL WHERE id = 7");
  const after = await run(f.d1, ledgerStandings(1, NOW));

  assert.deepEqual(after.prized.slice(0, 2).map(row => row.memberId), ["officer", "m4"]);
  assert.equal(after.prized[0]?.qualified, true);
  assert.equal(after.prized[1]?.qualified, true);
  assert.ok(after.prized.slice(2).every(row => !row.qualified));
  assert.equal((await standingOf(f.d1, "m4"))?.creditedRaids, 6);
  assert.equal((await standingOf(f.d1, "m4"))?.qualified, true);
  assert.equal((await run(f.d1, preview("m4", "Crown", NOW))).need?.group, "qualified main");
});

test("standing and preview match active ledgerStandings turn and total across hidden members, enrolled newcomers, and wins", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());

  const ids = Array.from({ length: 18 }, (_, index) => `r${index + 1}`);

  for (const [index, id] of ids.entries()) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2026-01-01T00:00:00Z')")
      .run(id, `Alias-${id}`, index === 0 ? "gm" : "raider");
  }

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('plain', 'Plain', 'member', '[]', '2026-01-01T00:00:00Z')").run();
  database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (1, 'Season 1', 'open', 'fixed', 'r1', '2026-09-01T00:00:00Z', ?)")
    .run(JSON.stringify({ ordinary: ids, prized: ids, offspec: ids }));
  database.prepare("INSERT INTO qm_items (name, status, first_seen_at, reviewed_by, reviewed_at) VALUES ('Crown', 'prized', '2026-09-01T00:00:00Z', 'r1', '2026-09-01T00:00:00Z')").run();

  for (const [index, id] of ids.entries()) {
    for (const ledger of ["ordinary", "prized", "offspec"] as const) {
      database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, turn) VALUES (1, ?, ?, ?)").run(ledger, id, index + 1);
    }
  }

  database.prepare("UPDATE members SET left_at = '2026-10-01T00:00:00Z' WHERE id IN ('r2', 'r7')").run();
  database.prepare("UPDATE members SET rank = 'member' WHERE id = 'r11'").run();
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('r19', 'Newcomer', 'trial', '[]', '2026-10-10T00:00:00Z')").run();
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('r20', 'Future', 'trial', '[]', '2026-12-20T00:00:00Z')").run();

  const standings = await run(d1, ledgerStandings(1, NOW));

  assert.equal(standings.prized.length, 16);
  assert.equal(standings.prized.find(row => row.memberId === "r18")?.turn, 15);
  assert.equal(standings.prized.find(row => row.memberId === "r19")?.turn, 16);

  const r18Standing = await standingOf(d1, "r18");

  assert.ok(r18Standing !== null);

  for (const ledger of ["ordinary", "prized", "offspec"] as const) {
    const entry: Standing | undefined = r18Standing.ledgers.find(row => row.ledger === ledger);
    const boardRow = standings[ledger].find(row => row.memberId === "r18");

    assert.deepEqual(entry === undefined ? null : { credit: creditText(entry.credit), position: entry.position, members: entry.members }, {
      credit: boardRow?.credit,
      position: 15,
      members: 16,
    });
  }

  const r18Preview = await run(d1, preview("r18", "Crown", NOW));

  assert.equal(r18Preview.standing?.position, 15);
  assert.equal(r18Preview.standing?.members, 16);

  const r19Standing = await standingOf(d1, "r19");

  assert.equal(r19Standing?.ledgers.find(row => row.ledger === "prized")?.position, 16);
  assert.equal(r19Standing?.ledgers.find(row => row.ledger === "prized")?.members, 16);
  assert.equal((await run(d1, preview("r19", "Crown", NOW))).standing?.position, 16);
  assert.equal((await run(d1, preview("r19", "Crown", NOW))).standing?.members, 16);

  for (const departed of ["r2", "r7"]) {
    assert.deepEqual(await run(d1, readMemberStanding({ member_id: departed }, NOW)), { status: "denied" }, `${departed} is denied after departure`);
    assert.equal((await run(d1, preview(departed, "Crown", NOW))).standing, null, `${departed} has no active preview standing`);
  }

  for (const hidden of ["r11", "r20", "plain"]) {
    assert.deepEqual((await standingOf(d1, hidden))?.ledgers, [], `${hidden} is omitted from active ledgers`);
    assert.equal((await run(d1, preview(hidden, "Crown", NOW))).standing, null, `${hidden} has no active preview standing`);
  }

  database.prepare("UPDATE qm_accounts SET turn = 100 WHERE season_id = 1 AND ledger = 'ordinary' AND member_id = 'r1'").run();
  const ordinaryBoard = (await run(d1, ledgerStandings(1, NOW))).ordinary;

  for (const [id, turn] of [["r18", 14], ["r1", 15], ["r19", 16]] as const) {
    const personal = (await standingOf(d1, id))?.ledgers.find(row => row.ledger === "ordinary");

    assert.equal(ordinaryBoard.find(row => row.memberId === id)?.turn, turn);
    assert.equal(personal?.position, turn);
    assert.equal(personal?.members, ordinaryBoard.length);
  }

  assert.equal((await run(d1, preview("r18", "Crown", NOW))).standing?.position, 15);

  database.prepare("UPDATE qm_accounts SET credit_num = '-1', credit_den = '2', turn = 100 WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'r1'").run();
  database.prepare("UPDATE qm_accounts SET credit_num = '1', credit_den = '2' WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'r18'").run();

  const afterWin = await run(d1, ledgerStandings(1, NOW));

  assert.equal(afterWin.prized.find(row => row.memberId === "r18")?.turn, 14);
  assert.equal(afterWin.prized.find(row => row.memberId === "r1")?.turn, 15);
  assert.equal(afterWin.prized.find(row => row.memberId === "r19")?.turn, 16);

  const r18After = (await standingOf(d1, "r18"))?.ledgers.find(row => row.ledger === "prized");
  const r1After = (await standingOf(d1, "r1"))?.ledgers.find(row => row.ledger === "prized");

  assert.deepEqual(r18After === undefined ? null : { credit: creditText(r18After.credit), position: r18After.position, members: r18After.members }, {
    credit: "+1/2", position: 14, members: 16,
  });
  assert.deepEqual(r1After === undefined ? null : { credit: creditText(r1After.credit), position: r1After.position, members: r1After.members }, {
    credit: "-1/2", position: 15, members: 16,
  });
  assert.equal((await run(d1, preview("r18", "Crown", NOW))).standing?.position, 14);
  assert.equal((await run(d1, preview("r1", "Crown", NOW))).standing?.position, 15);

  database.prepare("UPDATE members SET left_at = NULL WHERE id IN ('r2', 'r7')").run();
  database.prepare("UPDATE members SET rank = 'raider' WHERE id = 'r11'").run();
  assert.equal((await standingOf(d1, "r18"))?.ledgers.find(row => row.ledger === "prized")?.position, 17);
  assert.equal((await standingOf(d1, "r18"))?.ledgers.find(row => row.ledger === "prized")?.members, 19);
  assert.equal((await run(d1, openingOrder()))?.ledgers.prized[0], "Alias-r1", "opening order stays untouched after wins");
  assert.equal((await run(d1, openingOrder()))?.ledgers.prized[17], "Alias-r18", "opening order stays untouched after wins");
});
