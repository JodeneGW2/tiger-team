import assert from "node:assert/strict";
import { test } from "node:test";
import { assignLegendaryPositions, OpeningOrderMismatchError, readLegendaryPositions } from "../../src/domain/legendary-positions.ts";
import { ledgerStandings, startSeason } from "../../src/domain/quartermaster.ts";
import { raidSnapshot } from "../../src/domain/raid-snapshot.ts";
import { readLegendaryBoard, readLegendaryState, runLegendaryMemberAction, runLegendaryOfficerAction } from "../../src/domain/legendary-actions.ts";
import { run } from "../run-effect.ts";
import { countD1, openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { openFixture } from "./addon-fixture.ts";

const NOW = "2026-12-09T12:00:00.000Z";

const CHECKS = { F1: "ok", F2: "ok", F3: "ok", F4: "ok" } as const;

test("readLegendaryBoard tracks publication, activation, effective rules, and retirement", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());

  assert.equal(await run(f.d1, readLegendaryBoard("taldramir", 1, NOW)), null, "absent before publication");
  assert.equal(await run(f.d1, readLegendaryBoard("unknown", 1, NOW)), null, "absent for unknown chain");

  const publishAt = "2026-12-09T10:00:00.000Z";

  const published = await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: publishAt, key: "pub-1" }, "taldramir", {
    action: "publish", reason: "Secret officer launch note", classes: ["WARRIOR"], roles: ["dps"], components: [],
  }));

  assert.ok("post" in published);
  assert.equal(await run(f.d1, readLegendaryBoard("taldramir", 1, "2026-12-09T09:59:59.000Z")), null, "absent before effective_at");

  const beforeActivation = await run(f.d1, readLegendaryBoard("taldramir", 1, NOW));

  assert.deepEqual(beforeActivation, {
    name: "Taldramir, the Whispering Wood",
    version: 1,
    status: "pending_activation",
    entries: [],
  });

  const activateAt = "2026-12-09T11:00:00.000Z";

  f.database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', ?, ?)")
    .run(activateAt, JSON.stringify(CHECKS));

  assert.equal((await run(f.d1, readLegendaryBoard("taldramir", 1, "2026-12-09T10:59:59.000Z")))?.status, "pending_activation");
  assert.equal((await run(f.d1, readLegendaryBoard("taldramir", 1, activateAt)))?.status, "active");

  const changeAt = "2026-12-09T11:10:00.000Z";
  const changeEffective = "2026-12-12T11:10:00.000Z";

  await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: changeAt, key: "chg-2" }, "taldramir", {
    action: "change", reason: "Switch to paladin healer", classes: ["PALADIN"], roles: ["healer"], components: [],
  }));
  await run(f.d1, runLegendaryMemberAction({ memberId: "m1", now: changeAt, key: "join-m1" }, "taldramir", { action: "join" }));
  await run(f.d1, runLegendaryMemberAction({ memberId: "officer", now: changeAt, key: "join-off" }, "taldramir", { action: "join" }));

  const duringNotice = await run(f.d1, readLegendaryBoard("taldramir", 1, "2026-12-12T11:09:59.000Z"));

  assert.equal(duringNotice?.version, 1);
  assert.deepEqual(duringNotice?.entries.map(entry => entry.name), ["Alder Stone"]);

  const afterChange = await run(f.d1, readLegendaryBoard("taldramir", 1, changeEffective));

  assert.equal(afterChange?.version, 2);
  assert.deepEqual(afterChange?.entries.map(entry => entry.name), ["Oak Warden"]);

  await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: "2026-12-09T11:20:00.000Z", key: "ret-3" }, "taldramir", {
    action: "retire", reason: "Season complete",
  }));
  assert.equal((await run(f.d1, readLegendaryBoard("taldramir", 1, "2026-12-12T11:19:59.000Z")))?.version, 2);
  assert.equal(await run(f.d1, readLegendaryBoard("taldramir", 1, "2026-12-12T11:20:00.000Z")), null, "retired chain is omitted");
});

test("readLegendaryBoard filters opt-in, eligibility, holders, pending winners, held raids, and late enrollees", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());

  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('departed', 'DepartedAlias', 'raider', '[]', '2026-01-01T00:00:00Z')").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('departed', 'Gone', 'Hero', 'warrior', 'arms', 'melee', 1)").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('plain', 'Plain', 'Member', 'warrior', 'arms', 'melee', 1)").run();
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('nomain', 'NoMainAlias', 'raider', '[]', '2026-01-01T00:00:00Z')").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('nomain', 'Only', 'Alt', 'warrior', 'arms', 'melee', 0)").run();
  f.database.prepare("INSERT INTO qm_chains (id, slug, name, precursor_id) VALUES (2, 'emberfang', 'Emberfang', 266999)").run();

  const season = await run(f.d1, startSeason({ member_id: "gm" }, { name: "Season 2", seed: "fixed", now: "2026-10-01T00:00:00Z" }));

  assert.equal(season.outcome, "ok");
  const seasonId = season.value.season.id;

  f.database.prepare("UPDATE members SET left_at = '2026-10-05T00:00:00Z' WHERE id = 'departed'").run();
  f.database.prepare("UPDATE members SET rank = 'member' WHERE id = 'standin'").run();
  f.database.prepare("UPDATE characters SET class = 'warrior', role = 'tank' WHERE member_id = 'officer' AND is_main = 1").run();

  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('late_a', 'LateAliasA', 'raider', '[]', '2026-10-10T00:00:00Z')").run();
  f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('late_a', 'Late', 'Alpha', 'warrior', 'arms', 'ranged', 1)").run();
  f.database.prepare("UPDATE qm_chain_member_history SET at = '2026-10-10T00:00:00.000Z' WHERE member_id = 'late_a'").run();

  f.database.prepare("UPDATE qm_seasons SET opening_order = ? WHERE id = ?").run(
    JSON.stringify({
      ordinary: ["m4", "m3", "m2", "m1", "m5", "gm", "officer", "standin", "departed", "nomain"],
      prized: ["m4", "m3", "m2", "m1", "m5", "gm", "officer", "standin", "departed", "nomain"],
      offspec: ["m4", "m3", "m2", "m1", "m5", "gm", "officer", "standin", "departed", "nomain"],
    }),
    seasonId,
  );
  f.database.prepare("DELETE FROM qm_accounts WHERE season_id = ? AND ledger = 'prized'").run(seasonId);

  for (const [index, memberId] of ["m4", "m3", "m2", "m1", "m5", "gm", "officer", "standin", "departed", "nomain"].entries()) {
    f.database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, turn) VALUES (?, 'prized', ?, ?)").run(seasonId, memberId, index + 1);
  }

  f.database.prepare("DELETE FROM qm_legendary_positions WHERE season_id = ?").run(seasonId);

  await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: "2026-11-01T00:00:00.000Z", key: "pub" }, "taldramir", {
    action: "publish", reason: "Internal reason text", classes: ["WARRIOR"], roles: ["dps"], components: [],
  }));
  f.database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', '2026-11-01T00:05:00.000Z', ?)").run(JSON.stringify(CHECKS));

  for (const memberId of ["m1", "m2", "m3", "m5", "gm", "officer", "standin", "departed", "nomain", "plain", "late_a"]) {
    f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'opt_in', 'member', ?, '2026-11-02T00:00:00.000Z')").run(memberId, memberId);
  }

  f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm4', 'invite', 'officer', 'gm', '2026-11-02T00:00:00.000Z')").run();
  f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm4', 'opt_in', 'officer', 'gm', '2026-11-02T00:01:00.000Z')").run();

  f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm3', 'leave', 'member', 'm3', '2026-11-02T00:02:00.000Z')").run();

  f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (2, 'm1', 'holder', 'member', 'm1', '2026-11-02T00:03:00.000Z')").run();

  const holder = f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm2', 'holder', 'member', 'm2', '2026-11-02T00:03:00.000Z') RETURNING id").get();
  const holderId = Number(holder?.["id"]);

  f.database.prepare("UPDATE raids SET held_until = '2026-12-20T00:00:00.000Z' WHERE id = 1").run();
  f.database.prepare("INSERT INTO qm_chain_copies (copy_key, raid_id, chain_id, first_slot_key, decision, recorded_at) VALUES ('1:slot:266151:1', 1, 1, 'slot', ?, '2026-11-03T00:00:00.000Z')")
    .run(JSON.stringify({ winner: "m5", unresolved: true }));

  for (let day = 1; day <= 6; day++) {
    const raidId = 10 + day;
    const held = day === 6 ? "2026-12-20T00:00:00.000Z" : null;

    f.database.prepare("INSERT INTO raids (id, season_id, starts_at, ends_at, instance, size, status, is_optional, held_until) VALUES (?, ?, ?, ?, 'Past', 20, 'done', 0, ?)")
      .run(raidId, seasonId, `2026-11-1${day}T17:00:00Z`, `2026-11-1${day}T19:00:00Z`, held);
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'm1', 'present', 60, 'gm', ?)")
      .run(raidId, NOW);
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'm5', 'present', 60, 'gm', ?)")
      .run(raidId, NOW);
  }

  f.database.prepare("INSERT INTO raids (id, season_id, starts_at, ends_at, instance, size, status, is_optional) VALUES (17, ?, '2026-11-17T17:00:00Z', '2026-11-17T19:00:00Z', 'Past', 20, 'done', 0)").run(seasonId);
  f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (17, 'm5', 'present', 60, 'gm', ?)").run(NOW);

  const beforeLateAssign = await run(f.d1, readLegendaryBoard("taldramir", seasonId, NOW));

  assert.deepEqual(beforeLateAssign?.entries, [
    { rank: 1, position: 5, name: "Elm Reed", qualified: true },
    { rank: 2, position: 4, name: "Alder Stone", qualified: false },
  ], "qualified member comes first, held unresolved copy stays hidden, unassigned late enrollee waits");

  await run(f.d1, assignLegendaryPositions("2026-11-05T00:00:00.000Z", "2026-11-05T00:00:00.000Z", seasonId));
  f.database.prepare("UPDATE raids SET held_until = NULL WHERE id IN (1, 16)").run();

  const afterPublish = await run(f.d1, readLegendaryBoard("taldramir", seasonId, NOW));

  assert.equal((await run(f.d1, readLegendaryPositions(seasonId))).find(row => row.member_id === "late_a")?.position, 11, "raw seasonal position of late_a stays #11");
  assert.deepEqual(afterPublish?.entries, [
    { rank: 1, position: 4, name: "Alder Stone", qualified: true },
    { rank: 2, position: 9, name: "Late Alpha", qualified: false },
  ], "published unresolved copy excludes m5, published 6th raid qualifies m1, assigned late enrollee compacts to #9 (standin demoted, departed left, nomain active)");

  await run(f.d1, runLegendaryMemberAction({ memberId: "m2", now: "2026-11-20T00:00:00.000Z", key: "cv-m2" }, "taldramir", { action: "confirm_void", record: holderId }));
  await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: "2026-11-20T00:01:00.000Z", key: "hv-m2" }, "taldramir", { action: "holder_void", record: holderId, reason: "Mistake" }));
  f.database.prepare("UPDATE qm_chain_copies SET decision = ? WHERE copy_key = '1:slot:266151:1'")
    .run(JSON.stringify({ winner: "m5", unresolved: false }));

  const delivery = f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm1', 'holder', 'delivery', 'gm', '2026-11-21T00:00:00.000Z') RETURNING id").get();

  f.database.prepare("INSERT INTO qm_chain_fact_states (fact_id, active, at) VALUES (?, 0, '2026-11-21T00:01:00.000Z')").run(Number(delivery?.["id"]));

  const restored = await run(f.d1, readLegendaryBoard("taldramir", seasonId, NOW));

  assert.deepEqual(restored?.entries, [
    { rank: 1, position: 4, name: "Alder Stone", qualified: true },
    { rank: 2, position: 5, name: "Elm Reed", qualified: true },
    { rank: 3, position: 3, name: "Birch Vale", qualified: false },
    { rank: 4, position: 9, name: "Late Alpha", qualified: false },
  ]);

  assert.deepEqual(Object.keys(restored ?? {}).sort(), ["entries", "name", "status", "version"]);

  const withPrecomputed = await run(f.d1, readLegendaryBoard("taldramir", seasonId, NOW, new Set(["m1", "m5"])));

  assert.deepEqual(withPrecomputed, restored);

  f.database.prepare("UPDATE qm_seasons SET opening_order = ? WHERE id = ?").run(
    JSON.stringify({ ordinary: ["m1"], prized: ["m1"], offspec: ["m1"] }),
    seasonId,
  );
  await assert.rejects(() => run(f.d1, readLegendaryBoard("taldramir", seasonId, NOW)), OpeningOrderMismatchError);
});

test("readLegendaryBoard runs a constant number of queries as the roster grows", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());

  await run(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: "2026-11-01T00:00:00.000Z", key: "pub" }, "taldramir", {
    action: "publish", reason: "Launch", classes: ["WARRIOR"], roles: ["dps"], components: [],
  }));
  await run(f.d1, runLegendaryMemberAction({ memberId: "m1", now: "2026-11-02T00:00:00.000Z", key: "j-m1" }, "taldramir", { action: "join" }));

  const meter = countD1(f.d1);

  await run(meter, readLegendaryBoard("taldramir", 1, NOW));
  const smallCount = meter.counts().statements;

  for (let index = 0; index < 36; index++) {
    const id = `extra${index}`;

    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(id, id, `2026-10-${String(1 + (index % 20)).padStart(2, "0")}T00:00:00Z`);
    f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Runner', 'warrior', 'arms', 'melee', 1)").run(id, `Extra${index}`);
    f.database.prepare("INSERT INTO qm_legendary_positions (season_id, member_id, seq, basis, recorded_at) VALUES (1, ?, ?, 'raid_rank', ?)").run(id, index + 1, "2026-11-01T00:00:00Z");
    f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'opt_in', 'member', ?, '2026-11-02T00:00:00.000Z')").run(id, id);
  }

  meter.reset();
  const large = await run(meter, readLegendaryBoard("taldramir", 1, NOW));

  assert.equal(large?.entries.length, 37);
  assert.equal(meter.counts().statements, smallCount, "query count must not grow with opted-in member count");

  meter.reset();
  await run(meter, readLegendaryBoard("taldramir", 1, NOW, new Set(["m1"])));
  assert.equal(meter.counts().statements, smallCount - 1, "passing qualifiedMembers skips the duplicate creditedRaidCounts query");
});

test("active Legendary display position compacts only departed and non-raid ranks while preserving raw seasonal order", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => database.close());

  const ids = Array.from({ length: 18 }, (_, index) => `r${index + 1}`);
  const mainName = (id: string) => `Main ${id.toUpperCase()}`;

  for (const [index, id] of ids.entries()) {
    const rank = index === 0 ? "gm" : "raider";
    const className = id === "r4" ? "warrior" : "priest";
    const role = id === "r4" ? "melee" : "healer";

    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2026-01-01T00:00:00Z')")
      .run(id, `Alias-${id}`, rank);

    if (id !== "r5") {
      database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Main', ?, ?, 'holy', ?, 1)")
        .run(id, id.toUpperCase(), className, role);
    }
  }

  database.exec(`UPDATE qm_chain_member_history SET at = '2026-01-01T00:00:00.000Z';
    UPDATE qm_chain_character_history SET at = '2026-01-01T00:00:00.000Z';`);

  database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (1, 'Season 1', 'open', 'fixed', 'r1', '2026-09-01T00:00:00Z', ?)")
    .run(JSON.stringify({ ordinary: ids, prized: ids, offspec: ids }));

  for (const [index, id] of ids.entries()) {
    for (const ledger of ["ordinary", "prized", "offspec"] as const) {
      database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, turn) VALUES (1, ?, ?, ?)").run(ledger, id, index + 1);
    }
  }


  const published = await run(d1, runLegendaryOfficerAction(undefined, { memberId: "r1", now: "2026-10-01T00:00:00.000Z", key: "pub" }, "taldramir", {
    action: "publish", reason: "Synthetic publish", classes: ["PRIEST"], roles: ["healer"], components: [],
  }));

  assert.ok("post" in published);
  database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'r1', '2026-10-01T00:05:00.000Z', ?)")
    .run(JSON.stringify(CHECKS));

  for (const id of ["r1", "r3", "r18"]) {
    await run(d1, runLegendaryMemberAction({ memberId: id, now: "2026-10-02T00:00:00.000Z", key: `join-${id}` }, "taldramir", { action: "join" }));
  }

  for (let raidId = 1; raidId <= 6; raidId++) {
    database.prepare("INSERT INTO raids (id, season_id, starts_at, ends_at, instance, size, status, is_optional) VALUES (?, 1, ?, ?, 'Past', 20, 'done', 0)")
      .run(raidId, `2026-10-1${raidId}T17:00:00Z`, `2026-10-1${raidId}T19:00:00Z`);
    database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'r6', 'present', 60, 'r1', ?)")
      .run(raidId, NOW);
  }

  database.prepare("UPDATE members SET left_at = '2026-10-20T00:00:00Z' WHERE id IN ('r2', 'r7')").run();
  database.prepare("UPDATE members SET rank = 'member' WHERE id = 'r11'").run();

  for (const id of ["r2", "r7", "r11"]) {
    database.prepare("UPDATE qm_chain_member_history SET at = '2026-10-20T00:00:00.000Z' WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = ?)").run(id);
  }

  const standings = await run(d1, ledgerStandings(1, NOW));

  assert.equal(standings.prized.find(row => row.memberId === "r18")?.turn, 15, "active Prized turn matches 15");

  const raw = await run(d1, readLegendaryPositions(1));

  assert.equal(raw.find(row => row.member_id === "r18")?.position, 18, "raw storage position remains 18");

  database.prepare("INSERT INTO raids (id, season_id, starts_at, ends_at, instance, size, status, is_optional) VALUES (20, 1, '2026-12-09T17:00:00Z', '2026-12-09T19:00:00Z', 'Snap', 20, 'scheduled', 0)").run();
  const frozen = await run(d1, raidSnapshot({ id: 20, startsAt: "2026-12-09T17:00:00Z" }, "2026-12-09T16:30:00.000Z"));

  assert.equal(frozen?.legendary?.chains[0]?.candidates.find(row => row.member_id === "r18")?.position, 18, "frozen snapshot retains raw position 18");

  const status = await run(d1, runLegendaryMemberAction({ memberId: "r18", now: NOW, key: "st-r18" }, "taldramir", { action: "status" }));

  assert.ok("status" in status);
  assert.equal(status.status.position?.position, 15);
  assert.equal(status.text, "Season position #15\nYour main is eligible. You're on the list.");

  const demotedStatus = await run(d1, runLegendaryMemberAction({ memberId: "r11", now: NOW, key: "st-r11" }, "taldramir", { action: "status" }));

  assert.ok("status" in demotedStatus);
  assert.equal(demotedStatus.status.position, null, "demoted non-raid member has no active display position");

  const list = await run(d1, readLegendaryState("r1", "taldramir", undefined, 0, NOW));

  assert.ok(list !== null);
  assert.equal(list.list.find(row => row.id === "r18")?.position, 15);
  assert.equal(list.list.some(row => row.id === "r2" || row.id === "r7" || row.id === "r11"), false, "live list omits departed and demoted members");
  assert.equal(list.list.some(row => row.id === "r5"), false, "live list omits member without a main while keeping their slot");

  const board = await run(d1, readLegendaryBoard("taldramir", 1, NOW));

  assert.ok(board !== null);
  assert.equal(board.entries.find(entry => entry.name === mainName("r18"))?.position, 15);

  await run(d1, runLegendaryMemberAction({ memberId: "r3", now: NOW, key: "leave-r3" }, "taldramir", { action: "leave" }));
  const afterOptOut = await run(d1, runLegendaryMemberAction({ memberId: "r18", now: NOW, key: "st-r18-optout" }, "taldramir", { action: "status" }));

  assert.ok("status" in afterOptOut);
  assert.equal(afterOptOut.status.position?.position, 15);
  assert.equal((await run(d1, readLegendaryBoard("taldramir", 1, NOW)))?.entries.find(entry => entry.name === mainName("r18"))?.position, 15);

  database.prepare("UPDATE qm_accounts SET credit_num = '-1', credit_den = '2', turn = 100 WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'r1'").run();
  database.prepare("UPDATE qm_accounts SET credit_num = '1', credit_den = '2' WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'r18'").run();
  const afterWinStandings = await run(d1, ledgerStandings(1, NOW));

  assert.equal(afterWinStandings.prized.find(row => row.memberId === "r1")?.turn, 15);
  assert.equal(afterWinStandings.prized.find(row => row.memberId === "r18")?.turn, 14);
  const r1AfterWin = await run(d1, runLegendaryMemberAction({ memberId: "r1", now: NOW, key: "st-r1-win" }, "taldramir", { action: "status" }));
  const r18AfterWin = await run(d1, runLegendaryMemberAction({ memberId: "r18", now: NOW, key: "st-r18-win" }, "taldramir", { action: "status" }));

  assert.ok("status" in r1AfterWin && "status" in r18AfterWin);
  assert.equal(r1AfterWin.status.position?.position, 1);
  assert.equal(r18AfterWin.status.position?.position, 15);
  assert.equal((await run(d1, readLegendaryBoard("taldramir", 1, NOW)))?.entries.find(entry => entry.name === mainName("r1"))?.position, 1);

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('r19', 'Alias-r19', 'raider', '[]', '2026-10-25T00:00:00Z')").run();
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('r19', 'Main', 'R19', 'priest', 'holy', 'healer', 1)").run();
  database.prepare("UPDATE qm_chain_member_history SET at = '2026-10-25T00:00:00.000Z' WHERE member_id = 'r19'").run();
  await run(d1, assignLegendaryPositions("2026-10-26T00:00:00.000Z", "2026-10-26T00:00:00.000Z", 1));

  database.prepare("UPDATE members SET left_at = NULL WHERE id IN ('r2', 'r7')").run();
  database.prepare("UPDATE members SET rank = 'raider' WHERE id = 'r11'").run();

  for (const id of ["r2", "r7", "r11"]) {
    database.prepare("UPDATE qm_chain_member_history SET at = '2026-11-01T00:00:00.000Z' WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = ?)").run(id);
  }

  await run(d1, assignLegendaryPositions("2026-11-02T00:00:00.000Z", "2026-11-02T00:00:00.000Z", 1));

  const r2Returned = await run(d1, runLegendaryMemberAction({ memberId: "r2", now: NOW, key: "st-r2-ret" }, "taldramir", { action: "status" }));
  const r18Restored = await run(d1, runLegendaryMemberAction({ memberId: "r18", now: NOW, key: "st-r18-ret" }, "taldramir", { action: "status" }));
  const r19Late = await run(d1, runLegendaryMemberAction({ memberId: "r19", now: NOW, key: "st-r19-ret" }, "taldramir", { action: "status" }));

  assert.ok("status" in r2Returned && "status" in r18Restored && "status" in r19Late);
  assert.equal(r2Returned.status.position?.position, 2);
  assert.equal(r18Restored.status.position?.position, 18);
  assert.equal(r19Late.status.position?.position, 19);
});
