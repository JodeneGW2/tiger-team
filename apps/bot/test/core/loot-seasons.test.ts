import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { QmItemsStore } from "../../src/stores/qm-items-store.ts";
import { memberIdByName, mapItemSeason, pendingSeasonAwards, seasons, startSeason } from "../../src/domain/quartermaster.ts";
import { run } from "../run-effect.ts";
import { beforeFirstBatch, award, claims, DEADLINE, given, INSTALL_ONE, lootSeen, NAMES, openFixture, roster, SETTLE } from "./addon-fixture.ts";

const OFFICER = { member_id: "officer" } as const;

const NOW = "2026-09-12T12:00:00.000Z";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const need = (...members: readonly (keyof typeof NAMES)[]) => members.map(member => ({ name: NAMES[member], claim: "main" as const }));

function record(f: Awaited<ReturnType<typeof openFixture>>, seasonId: number, ledger: string, member: string): string {
  const row = f.rows("SELECT credit_num, credit_den, turn FROM qm_accounts WHERE season_id = ? AND ledger = ? AND member_id = ?", seasonId, ledger, member)[0];

  return `${String(row?.["credit_num"])}/${String(row?.["credit_den"])} ${String(row?.["turn"])}`;
}

test("season awards match one active member by name", async t => {
  const f = await openFixture();
  t.after(() => f.database.close());
  f.database.exec("UPDATE members SET display_name = 'Vex' WHERE id IN ('m1', 'm2')");
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(NOW);
  assert.equal(await run(f.d1, memberIdByName("Vex")), "m2");
  f.database.exec("UPDATE members SET left_at = NULL WHERE id = 'm1'");
  assert.equal(await run(f.d1, memberIdByName("Vex")), null);
  assert.equal(await run(f.d1, memberIdByName("m2")), "m2");
});

test("rule 20 and policy sections 6 and 7: the next season copies each closing ladder (credit, then turn), sets credit to zero, draws nothing and never changes the closed ledgers", async () => {
  const f = await openFixture();

  try {
    const season = f.rows("SELECT id, seed FROM qm_seasons")[0];

    f.database.exec(`UPDATE qm_accounts SET credit_num = '1', credit_den = '1', turn = 903 WHERE ledger = 'prized' AND member_id = 'm1';
      UPDATE qm_accounts SET turn = 901 WHERE ledger = 'prized' AND member_id = 'm2';
      UPDATE qm_accounts SET credit_num = '-1', credit_den = '1', turn = 902 WHERE ledger = 'prized' AND member_id = 'm3'`);

    const refused = await run(f.d1, startSeason({ member_id: "standin" }, { name: "Season 2", seed: "unused", now: NOW }));

    assert.equal(refused.outcome, "not_authorized", "an officer without the loot duty does not open a season");
    assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Test", seed: "unused", now: NOW }))).outcome, "already_open", "the name of the open season repeats the same command");

    const opened = await run(f.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: NOW }));

    assert.equal(opened.outcome, "ok");
    assert.equal(opened.outcome === "ok" && opened.value.from, "Test");
    assert.deepEqual(f.rows("SELECT name, status, seed FROM qm_seasons ORDER BY id"), [{ name: "Test", status: "closed", seed: season?.["seed"] }, { name: "Season 2", status: "open", seed: season?.["seed"] }], "no new draw: the seed is the old one");

    const order = f.rows("SELECT member_id FROM qm_accounts WHERE season_id = 2 AND ledger = 'prized' ORDER BY turn").map(row => String(row["member_id"]));

    assert.equal(order[0], "m1", "the higher credit goes first, also with the latest old turn");
    assert.equal(order.at(-1), "m5", "a member with no record joins at the back (rule D)");
    assert.equal(order.at(-2), "m3", "the lowest credit goes last of the old records");
    assert.equal(order.indexOf("m2"), order.length - 3, "equal credit keeps the old turn: m2 (901) after the members with earlier turns");
    assert.equal(record(f, 2, "prized", "m1"), "0/1 1", "the leader of the old ladder is first, with zero credit");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = 2 AND (credit_num <> '0' OR credit_den <> '1')"), 0, "every new credit is zero");
    assert.equal(f.rows("SELECT member_id FROM qm_accounts WHERE season_id = 2 AND ledger = 'ordinary'").length, 8, "every raid-rank member, m5 included, has an account");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = 1 AND member_id = 'm5'"), 0, "a closed season never gets a new member (rule 12)");
    assert.equal(record(f, 1, "prized", "m1"), "1/1 903", "the closed ledger is unchanged");
    assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Test", seed: "unused", now: NOW }))).outcome, "name_taken", "an old name is not reused");
    assert.deepEqual((await run(f.d1, seasons())).map(row => [row.name, row.status]), [["Test", "closed"], ["Season 2", "open"]]);
  } finally {
    f.database.close();
  }
});

test("rule 19: the season change waits while an award of the old season is pending, and saves nothing", async () => {
  const g = await openFixture();

  try {
    const officer = await g.device("officer");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
    const decided = (await g.night()).decide("ordinary", "main", ["m1", "m2"], { deliver: false });

    await g.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }), award(4, 2400, { ...ring, order: 1, revision: g.revision(), ...decided.fields })]);
    assert.equal(await run(g.d1, pendingSeasonAwards(NOW)), 1, "a raid with addon awards that are not settled is pending");
    assert.equal((await run(g.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: NOW }))).outcome, "waiting");
    assert.deepEqual(g.rows("SELECT name, status FROM qm_seasons"), [{ name: "Test", status: "open" }], "nothing was saved");
  } finally {
    g.database.close();
  }
});

test("rules 18, 31 and 36: with two seasons a new drop is held, an officer maps it, and the held award books on the mapped season with normal credit and turns", async () => {
  const f = await openFixture();

  try {

    assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: NOW }))).outcome, "ok");
    const officer = await f.device("officer");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
    const night = await f.night();
    const first = night.decide("ordinary", "main", ["m1", "m2"], { deliver: false });
    const winner = first.winner;

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }),
      award(4, 2400, { ...ring, order: 1, revision: f.revision(), season: 2, ...first.fields }),
      given(5, 2410, NAMES[winner], ring),
    ]);

    assert.equal((await f.settleAll(SETTLE)).outcome, "waiting");
    assert.equal((await f.settleAll(DEADLINE)).outcome, "waiting", "no time limit");
    assert.deepEqual(f.awardStates(), []);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, "a held award is not a conflict");
    assert.equal(f.rows("SELECT state FROM addon_raid_settlements")[0]?.["state"], "collecting");
    const notice = f.rows("SELECT payload FROM jobs WHERE id = 'prized-review:raid-1'");

    assert.equal(notice.length, 1);
    assert.match(String(notice[0]?.["payload"]), /1 needs a season/u);
    assert.match(String(notice[0]?.["payload"]), /Ring \(id 7001/u);
    assert.match(String(notice[0]?.["payload"]), /officers\/prized/u);
    assert.equal(f.rows("SELECT season_id FROM qm_items WHERE item_id = 7001")[0]?.["season_id"], null);
    assert.equal(record(f, 2, "ordinary", winner), `0/1 ${f.rows("SELECT turn FROM qm_accounts WHERE season_id = 2 AND ledger = 'ordinary' AND member_id = ?", winner)[0]?.["turn"]}`);

    assert.equal((await run(f.d1, mapItemSeason({ member_id: "standin" }, { refs: [{ itemId: 7001 }], season: "Season 2", now: NOW }))).outcome, "not_authorized");
    assert.equal((await run(f.d1, mapItemSeason(OFFICER, { refs: [{ itemId: 7001 }], season: "Nope", now: NOW }))).outcome, "no_season");
    const mapped = await run(f.d1, mapItemSeason(OFFICER, { refs: [{ itemId: 7001 }, { name: "Missing item" }], season: "Season 2", now: NOW }));

    assert.deepEqual(mapped, { outcome: "ok", value: { changed: 1, missing: 1, raidIds: [1] } }, "the raid that holds an award for the item is named");

    const closedBefore = f.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 1 ORDER BY ledger, member_id");

    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["C-1:1 delivered"]);
    assert.deepEqual(f.rows("SELECT season_id FROM qm_drops"), [{ season_id: 2 }], "the drop is in the mapped season");
    assert.equal(record(f, 2, "ordinary", winner), `0/1 ${f.rows("SELECT MAX(turn) AS turn FROM qm_accounts WHERE season_id = 2 AND ledger = 'ordinary'")[0]?.["turn"]}`.replace("0/1", "-1/2"), "the winner of a contest of two pays half a credit and takes the next turn");
    assert.deepEqual(f.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 1 ORDER BY ledger, member_id"), closedBefore, "rule 12: the closed ledgers do not change");
    assert.equal(f.rows("SELECT state FROM addon_raid_settlements")[0]?.["state"], "settled");

  } finally {
    f.database.close();
  }
});

test("rules 18 and 31: with one season a new drop maps to it at once, and with two seasons it is saved with no season", async () => {
  const f = await openFixture();

  try {
    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [{ itemId: 7101, itemName: "Cape", quality: 4, boss: "One", at: 1_000 }], NOW)));
    assert.equal(f.rows("SELECT season_id FROM qm_items WHERE item_id = 7101")[0]?.["season_id"], 1);
    assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: NOW }))).outcome, "ok");
    await run(f.d1, Effect.flatMap(QmItemsStore, store => store.recordSeenItems(1, [{ itemId: 7102, itemName: "Hood", quality: 4, boss: "One", at: 1_000 }], NOW)));
    assert.equal(f.rows("SELECT season_id FROM qm_items WHERE item_id = 7102")[0]?.["season_id"], null, "an officer maps it");
    assert.equal(f.rows("SELECT season_id FROM qm_items WHERE item_id = 7101")[0]?.["season_id"], 1, "an item of the old season stays in it");
  } finally {
    f.database.close();
  }
});

test("rule 18 and the saved order: a later award with the same claimants waits behind a held award, and both book in order after the mapping", async () => {
  const f = await openFixture();

  try {

    assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: NOW }))).outcome, "ok");
    f.database.exec("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7002, 'Belt', 4, 'ordinary', 2)");
    const officer = await f.device("officer");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
    const belt = { slot: "C-2:1", item: "Belt", itemId: 7002 };
    const night = await f.night();
    const first = night.decide("ordinary", "main", ["m1", "m2"]);
    const second = night.decide("ordinary", "main", ["m1", "m2"]);

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }),
      award(4, 2400, { ...ring, order: 1, revision: f.revision(), season: 2, ...first.fields }),
      given(5, 2410, NAMES[first.winner], ring),
      lootSeen(6, 2500, "Two", [belt]), claims(7, 2590, { ...belt, entries: need("m1", "m2") }),
      award(8, 2600, { ...belt, order: 2, boss: "Two", revision: f.revision(), season: 2, ...second.fields }),
      given(9, 2610, NAMES[second.winner], belt),
    ]);

    assert.equal((await f.settleAll(DEADLINE)).outcome, "waiting");
    assert.deepEqual(f.awardStates(), [], "the Belt waits behind the held Ring: they share claimants on the ordinary ledger");

    await run(f.d1, mapItemSeason(OFFICER, { refs: [{ itemId: 7001 }], season: "Season 2", now: NOW }));
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["C-1:1 delivered", "C-2:1 delivered"]);
    assert.deepEqual(f.rows("SELECT slot_key FROM qm_drops ORDER BY id").map(row => row["slot_key"]), ["C-1:1", "C-2:1"], "booked in the saved order");
  } finally {
    f.database.close();
  }
});

const AFTER_RAID = "2026-09-18T20:00:00.000Z";

const PAST_UPLOAD_LIMIT = "2026-09-19T01:30:00.000Z";

test("rule 19: a season cannot close while its last raid can still upload awards, and the raid keeps its season", async () => {
  const f = await openFixture();

  try {

    assert.deepEqual(f.rows("SELECT season_id FROM raids"), [{ season_id: 1 }], "the raid has the season that was open when the first season started");
    assert.equal(await run(f.d1, pendingSeasonAwards(AFTER_RAID)), 1, "a raid of the open season that started and may still upload is pending");
    assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: AFTER_RAID }))).outcome, "waiting");
    assert.deepEqual(f.rows("SELECT name, status FROM qm_seasons"), [{ name: "Test", status: "open" }], "nothing was saved");

    f.database.exec("UPDATE raids SET status = 'cancelled'");
    assert.equal(await run(f.d1, pendingSeasonAwards(AFTER_RAID)), 0, "a cancelled raid has no loot");
    f.database.exec("UPDATE raids SET status = 'done', is_optional = 1");
    assert.equal(await run(f.d1, pendingSeasonAwards(AFTER_RAID)), 0, "rule 22: an optional run is outside the loot system");
    f.database.exec("UPDATE raids SET is_optional = 0");
    assert.equal(await run(f.d1, pendingSeasonAwards("2026-09-17T12:00:00.000Z")), 0, "a raid that has not started has no awards yet");

    assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: PAST_UPLOAD_LIMIT }))).outcome, "ok", "after the upload limit nothing can come any more");
  } finally {
    f.database.close();
  }
});

test("rule 19: a raid that starts after the season change plays in the new season", async () => {
  const f = await openFixture();

  try {
    assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: NOW }))).outcome, "ok");
    assert.deepEqual(f.rows("SELECT season_id FROM raids"), [{ season_id: 2 }]);
  } finally {
    f.database.close();
  }
});

test("rule 19: an upload that is committed between the pending check and the season write keeps the old season open", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
    const decided = (await f.night()).decide("ordinary", "main", ["m1", "m2"], { deliver: false });

    const racing = beforeFirstBatch(f.d1, async () => {
      await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }), award(4, 2400, { ...ring, order: 1, revision: f.revision(), ...decided.fields })]);
    });

    assert.equal((await run(racing, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: PAST_UPLOAD_LIMIT }))).outcome, "waiting", "the write checks the awards again");
    assert.deepEqual(f.rows("SELECT name, status FROM qm_seasons"), [{ name: "Test", status: "open" }], "the guarded write closed nothing");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id <> 1"), 0, "no account of the new season was written");
  } finally {
    f.database.close();
  }
});

test("rule 12: the inherited order is guarded by the ledger revision of the season that closes", async () => {
  const f = await openFixture();

  try {
    const racing = beforeFirstBatch(f.d1, () => {
      f.database.exec("UPDATE qm_seasons SET ledger_revision = ledger_revision + 1 WHERE status = 'open'");
    });

    assert.equal((await run(racing, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: PAST_UPLOAD_LIMIT }))).outcome, "waiting", "the order was read from an older revision: run the command again");
    assert.deepEqual(f.rows("SELECT name, status FROM qm_seasons"), [{ name: "Test", status: "open" }]);
    assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: PAST_UPLOAD_LIMIT }))).outcome, "ok", "the next run reads the new revision");
  } finally {
    f.database.close();
  }
});

const SECOND_DEADLINE = "2026-09-21T01:00:00.000Z";

async function storeEarlierRaid(f: Awaited<ReturnType<typeof openFixture>>) {
  assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: NOW }))).outcome, "ok");
  f.database.exec(`INSERT INTO raids (id, starts_at, ends_at, instance, size, status, season_id) VALUES (2, '2026-09-20T17:00:00Z', '2026-09-20T19:00:00Z', 'Synthetic test', 10, 'done', 2);
    INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7002, 'Belt', 4, 'ordinary', 2)`);
  const officer = await f.device("officer");
  const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
  const belt = { slot: "C-2:1", item: "Belt", itemId: 7002 };
  const night = await f.night();
  const first = night.decide("ordinary", "main", ["m1", "m2"], { deliver: false });
  const second = night.decide("ordinary", "main", ["m1", "m3"], { deliver: false });
  const day = 2 * 86_400;

  await f.store(officer, INSTALL_ONE, [
    roster(1, 600, EVERYONE),
    lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }),
    award(4, 2400, { ...ring, order: 1, revision: f.revision(), season: 2, ...first.fields }),
    given(5, 2410, NAMES[first.winner], ring),
  ]);

  return () => f.store(officer, INSTALL_ONE, [
    roster(11, day + 600, EVERYONE),
    lootSeen(12, day + 2300, "Two", [belt]), claims(13, day + 2390, { ...belt, entries: need("m1", "m3") }),
    award(14, day + 2400, { ...belt, order: 1, boss: "Two", revision: f.revision(), season: 2, ...second.fields }),
    given(15, day + 2410, NAMES[second.winner], belt),
  ]);
}

test("rules 6 and 18: a later raid books nothing in the season while an earlier raid holds an award for a mapping, so the held award still books", async () => {
  const f = await openFixture();

  try {
    const storeLaterRaid = await storeEarlierRaid(f);
    await storeLaterRaid();

    assert.equal((await f.settleAll(DEADLINE)).outcome, "waiting", "the Ring waits for its season");
    const books = f.accounts();
    const second1 = await f.settlement.settle(2, SECOND_DEADLINE, { officers: "500000000000000001", raid: "500000000000000002" });

    assert.equal(second1.outcome, "waiting", "the later raid waits behind the held Ring");
    assert.deepEqual(f.awardStates(), [], "the Belt is not booked, so the ledgers stay as the Ring needs them");
    assert.deepEqual(f.accounts(), books);

    await run(f.d1, mapItemSeason(OFFICER, { refs: [{ itemId: 7001 }], season: "Season 2", now: NOW }));

    const early = await f.settlement.settle(2, SECOND_DEADLINE, { officers: "500000000000000001", raid: "500000000000000002" });

    assert.equal(early.outcome, "waiting", "the later raid waits until the earlier award has its outcome");
    assert.deepEqual(f.rows("SELECT slot_key FROM addon_awards WHERE raid_id = 2"), [], "the Belt is not booked before the Ring");
    assert.deepEqual(f.accounts(), books);
    assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates().filter(state => state.startsWith("C-1")), ["C-1:1 delivered"], "the Ring books after the mapping, not as a conflict");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents WHERE raid_id = 1"), 0);
    const released = await f.settlement.settle(2, SECOND_DEADLINE, { officers: "500000000000000001", raid: "500000000000000002" });

    assert.equal(released.outcome, "settled");
    assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards WHERE raid_id = 2"), [{ slot_key: "C-2:1", state: "conflict" }], "the Belt was decided without the Ring, so an officer fixes it: nothing is booked from stale ledgers");
  } finally {
    f.database.close();
  }
});

test("rules 6 and 18: the booking commit of a later raid checks again that no earlier raid holds an award", async () => {
  let interfere: (() => void) | null = null;

  const f = await openFixture({
    db: d1 => ({
      batch: statements => d1.batch?.(statements) ?? Promise.resolve([]),
      prepare(query: string): D1PreparedStatement {
        if (query.startsWith("SELECT COALESCE(MAX(id), 0) + 1 AS next FROM qm_drops")) interfere?.();

        return d1.prepare(query);
      },
    } satisfies D1Database),
  });

  try {
    const storeLaterRaid = await storeEarlierRaid(f);
    f.database.exec("UPDATE addon_events SET valid = 0 WHERE raid_id = 1 AND kind = 'award'");
    await storeLaterRaid();
    interfere = () => {
      interfere = null;
      f.database.exec("UPDATE addon_events SET valid = 1 WHERE raid_id = 1 AND kind = 'award'");
    };

    const books = f.accounts();
    const result = await f.settlement.settle(2, SECOND_DEADLINE, { officers: "500000000000000001", raid: "500000000000000002" });

    assert.equal(result.outcome, "retry", "the guarded commit refused");
    assert.deepEqual(f.rows("SELECT slot_key FROM addon_awards WHERE raid_id = 2"), [], "the Belt is not booked");
    assert.deepEqual(f.accounts(), books);
  } finally {
    f.database.close();
  }
});

test("must fail: mapItemSeason refuses ambiguous names before writing any item and replays saved receipts after another variant drops", async () => {
  const f = await openFixture();

  try {
    assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: NOW }))).outcome, "ok");
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7101, 'Unique Belt', 4, 'ordinary', NULL), (7202, 'Twin Ring', 4, 'ordinary', NULL), (7201, 'Twin Ring', 4, 'unreviewed', NULL), (7301, 'Crown', 4, 'unreviewed', NULL)").run();

    const multi = await run(f.d1, mapItemSeason(OFFICER, { refs: [{ itemId: 7101 }, { name: "Twin Ring" }], season: "Season 2", now: NOW, callKey: "map-ambig-1" }));

    assert.deepEqual(multi, { outcome: "ambiguous", ambiguous: { name: "Twin Ring", itemIds: [7201, 7202] } });
    assert.equal(f.rows("SELECT season_id FROM qm_items WHERE item_id = 7101")[0]?.["season_id"], null, "earlier valid ref in batch is not mutated");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_item_review_calls WHERE kind = 'season'"), 0);

    const nameOnlyPlusId = await run(f.d1, mapItemSeason(OFFICER, { refs: [{ name: "Crown" }], season: "Season 2", now: NOW, callKey: "map-ambig-2" }));

    assert.deepEqual(nameOnlyPlusId, { outcome: "ambiguous", ambiguous: { name: "Crown", itemIds: [7301] } });

    const exact = await run(f.d1, mapItemSeason(OFFICER, { refs: [{ itemId: 7201 }], season: "Season 2", now: NOW, callKey: "map-exact-1" }));

    assert.deepEqual(exact, { outcome: "ok", value: { changed: 1, missing: 0, raidIds: [] }, revision: 0 });
    assert.equal(f.rows("SELECT season_id FROM qm_items WHERE item_id = 7201")[0]?.["season_id"], 2);
    assert.equal(f.rows("SELECT season_id FROM qm_items WHERE item_id = 7202")[0]?.["season_id"], null);

    const first = await run(f.d1, mapItemSeason(OFFICER, { refs: [{ name: "Unique Belt" }], season: "Season 2", now: NOW, callKey: "map-replay-1" }));

    assert.deepEqual(first, { outcome: "ok", value: { changed: 1, missing: 0, raidIds: [] }, revision: 0 });
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7102, 'Unique Belt', 4, 'unreviewed', NULL)").run();
    const replayed = await run(f.d1, mapItemSeason(OFFICER, { refs: [{ name: "Unique Belt" }], season: "Season 2", now: NOW, callKey: "map-replay-1" }));

    assert.deepEqual(replayed, { outcome: "ok", value: { changed: 1, missing: 0, raidIds: [] }, revision: 0, replayed: true, closed: false });
    assert.equal(f.rows("SELECT season_id FROM qm_items WHERE item_id = 7102")[0]?.["season_id"], null);
  } finally {
    f.database.close();
  }
});

test("must fail: a concurrent second variant inserted before the season mapping batch aborts with ambiguous and leaves all rows untouched", async () => {
  const f = await openFixture();

  try {
    assert.equal((await run(f.d1, startSeason(OFFICER, { name: "Season 2", seed: "unused", now: NOW }))).outcome, "ok");
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7400, 'Clean Cloak', 4, 'ordinary', NULL), (7401, 'Race Belt', 4, 'ordinary', NULL)").run();

    const racingKeyed = beforeFirstBatch(f.d1, () => {
      f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7402, 'Race Belt', 4, 'unreviewed', NULL)").run();
    });

    const keyedOutcome = await run(racingKeyed, mapItemSeason(OFFICER, {
      refs: [{ itemId: 7400 }, { name: "Race Belt" }],
      season: "Season 2",
      now: NOW,
      callKey: "race-ambig-season",
    }));

    assert.deepEqual(keyedOutcome, { outcome: "ambiguous", ambiguous: { name: "Race Belt", itemIds: [7401, 7402] } });
    assert.deepEqual(
      f.rows("SELECT item_id, season_id FROM qm_items WHERE item_id IN (7400, 7401, 7402) ORDER BY item_id"),
      [
        { item_id: 7400, season_id: null },
        { item_id: 7401, season_id: null },
        { item_id: 7402, season_id: null },
      ],
    );
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_item_review_calls WHERE kind = 'season'"), 0);

    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7411, 'Race Boots', 4, 'ordinary', NULL)").run();

    const racingNoKey = beforeFirstBatch(f.d1, () => {
      f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7412, 'Race Boots', 4, 'unreviewed', NULL)").run();
    });

    const noKeyOutcome = await run(racingNoKey, mapItemSeason(OFFICER, {
      refs: [{ name: "Race Boots" }],
      season: "Season 2",
      now: NOW,
    }));

    assert.deepEqual(noKeyOutcome, { outcome: "ambiguous", ambiguous: { name: "Race Boots", itemIds: [7411, 7412] } });
    assert.deepEqual(
      f.rows("SELECT item_id, season_id FROM qm_items WHERE item_id IN (7411, 7412) ORDER BY item_id"),
      [
        { item_id: 7411, season_id: null },
        { item_id: 7412, season_id: null },
      ],
    );
  } finally {
    f.database.close();
  }
});
