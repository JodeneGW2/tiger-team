import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { PublicStore } from "../../../src/stores/public-store.ts";
import { ledgerStandings, seasonAwards } from "../../../src/domain/quartermaster.ts";
import { run } from "../../run-effect.ts";
import { DEADLINE, INSTALL_ONE, NAMES, UPLOAD, openFixture, award, claims, given, lootSeen, roster } from "../addon-fixture.ts";

const standing = Schema.Struct({
  memberId: Schema.String, position: Schema.Finite, turn: Schema.Finite, wins: Schema.Finite, qualified: Schema.Boolean, credit: Schema.String, isNew: Schema.Boolean,
});

const decodeStandings = Schema.decodeUnknownSync(Schema.Struct({ ordinary: Schema.Array(standing), prized: Schema.Array(standing), offspec: Schema.Array(standing) }));

const decodeItems = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ itemId: Schema.Finite })));

test("ledgerStandings lists the raid-rank members of a season with no accounts as new, at zero credit, in join order", async (t) => {
  const f = await openFixture();

  t.after(() => f.database.close());
  f.database.exec("DELETE FROM qm_accounts WHERE season_id = 1");

  const { ordinary, prized, offspec } = decodeStandings(await run(f.d1, ledgerStandings(1)));
  const joinOrder = ["gm", "m1", "m2", "m3", "m4", "officer", "standin", "m5"];

  for (const rows of [ordinary, prized, offspec]) {
    assert.deepEqual(rows.map(({ memberId, position, turn }) => ({ memberId, position, turn })), joinOrder.map((memberId, index) => ({ memberId, position: index + 1, turn: index + 1 })));
    assert.ok(rows.every(({ credit, isNew, wins }) => credit === "0" && isNew && wins === 0));
  }
});

test("ledgerStandings ranks exact credit before turn and identifies a member's row", async (t) => {
  const f = await openFixture();

  t.after(() => f.database.close());
  f.database.exec("UPDATE qm_accounts SET turn = turn + 100 WHERE ledger = 'ordinary' AND member_id IN ('m1', 'm2', 'm3')");
  f.database.exec(`
    UPDATE qm_accounts SET credit_num = '23', credit_den = '70', turn = 10 WHERE ledger = 'ordinary' AND member_id = 'm1';
    UPDATE qm_accounts SET credit_num = '1', credit_den = '3', turn = 12 WHERE ledger = 'ordinary' AND member_id = 'm2';
    UPDATE qm_accounts SET credit_num = '2', credit_den = '6', turn = 11 WHERE ledger = 'ordinary' AND member_id = 'm3';
  `);
  const { ordinary } = decodeStandings(await run(f.d1, ledgerStandings(1)));

  assert.deepEqual(ordinary.slice(0, 3).map(({ memberId, position, turn }) => ({ memberId, position, turn })), [
    { memberId: "m3", position: 1, turn: 6 },
    { memberId: "m2", position: 2, turn: 7 },
    { memberId: "m1", position: 3, turn: 5 },
  ]);
});

test("ledgerStandings counts only contested wins and requires six credited non-optional raids", async (t) => {
  const f = await openFixture();

  t.after(() => f.database.close());

  for (let id = 2; id <= 7; id++) {
    const starts = `2026-09-0${id}T17:00:00Z`;
    const ends = `2026-09-0${id}T19:00:00Z`;

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional) VALUES (?, ?, ?, 'Past', 10, 'done', ?)").run(id, starts, ends, Number(id === 7));
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'm1', 'present', 60, 'officer', ?)").run(id, ends);
  }

  const officer = await f.device("officer");
  const rule = await f.night();
  const contested = { slot: "contract:1", item: "Contract Shield", itemId: 55_001 };
  const solo = { slot: "contract:2", item: "Contract Ring", itemId: 55_002 };
  const winner = rule.decide("ordinary", "main", ["m1", "m2"]);

  f.claim("m1", contested.item, "main");
  f.claim("m2", contested.item, "main");
  f.claim(winner.winner, solo.item, "main");
  await f.store(officer, INSTALL_ONE, [
    roster(1, 0, [NAMES.m1, NAMES.m2]),
    award(2, 2400, { ...contested, order: 1, revision: f.revision(), ...winner.fields }),
    given(3, 2410, NAMES[winner.winner], contested),
    award(4, 2700, { ...solo, order: 2, revision: f.revision(), ...rule.decide("ordinary", "main", [winner.winner]).fields }),
    given(5, 2710, NAMES[winner.winner], solo),
  ]);
  assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
  assert.deepEqual(f.awardStates(), ["contract:1 delivered", "contract:2 delivered"]);

  let { ordinary, prized } = decodeStandings(await run(f.d1, ledgerStandings(undefined)));

  assert.equal(ordinary.find(({ memberId }) => memberId === winner.winner)?.wins, 1);
  assert.equal(prized.find(({ memberId }) => memberId === winner.winner)?.wins, 0);
  assert.equal(prized.find(({ memberId }) => memberId === "m1")?.qualified, false);

  f.database.exec("UPDATE raids SET is_optional = 0 WHERE id = 7");
  ({ prized } = decodeStandings(await run(f.d1, ledgerStandings(undefined))));
  assert.equal(prized.find(({ memberId }) => memberId === "m1")?.qualified, true);

  f.database.exec("UPDATE raids SET is_optional = 1 WHERE id = 1");
  ({ ordinary } = decodeStandings(await run(f.d1, ledgerStandings(undefined))));
  assert.equal(ordinary.find(({ memberId }) => memberId === winner.winner)?.wins, 0);
});

test("seasonAwards filters by member and item and returns delivered awards newest first", async (t) => {
  const f = await openFixture();

  t.after(() => f.database.close());

  const older = { slot: "history:1", item: "Shield", itemId: 55_100 };
  const newer = { slot: "history:2", item: "Ring", itemId: 55_101 };
  const missing = { slot: "history:3", item: "Missing", itemId: 55_102 };
  const officer = await f.device("officer");
  const rule = await f.night();
  const revision = f.revision();
  const need = (name: string) => [{ name, claim: "main" as const }];
  const one = rule.decide("ordinary", "main", ["m1"]);
  const two = rule.decide("ordinary", "main", ["m2"]);

  await f.data.storeEvents(officer, INSTALL_ONE, [
    roster(1, 0, [NAMES.m1, NAMES.m2]),
    lootSeen(2, 2300, "One", [older]),
    claims(3, 2390, { ...older, entries: need(NAMES.m1) }),
    award(4, 2400, { ...older, order: 1, revision, ...one.fields }),
    given(5, 2410, NAMES.m1, older),
    lootSeen(6, 2600, "Two", [newer]),
    claims(7, 2690, { ...newer, entries: need(NAMES.m2) }),
    award(8, 2700, { ...newer, order: 2, revision, ...two.fields }),
    given(9, 2710, NAMES.m2, newer),
    lootSeen(10, 2900, "Three", [missing]),
    claims(11, 2990, { ...missing, entries: need(NAMES.m1) }),
    award(12, 3000, { ...missing, order: 3, revision, ...one.fields }),
  ], UPLOAD);
  assert.equal((await f.settle()).outcome, "waiting");
  assert.deepEqual(f.awardStates(), ["history:1 delivered", "history:2 delivered"]);

  const itemIds = async (filters: Parameters<typeof seasonAwards>[0]) => decodeItems(await run(f.d1, seasonAwards(filters))).map(({ itemId }) => itemId);

  assert.deepEqual(await itemIds({ limit: 10 }), [newer.itemId, older.itemId]);
  assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
  assert.deepEqual(await itemIds({ limit: 10 }), [newer.itemId, older.itemId]);
  assert.deepEqual(await itemIds({ memberId: "m1", limit: 10 }), [older.itemId]);
  assert.deepEqual(await itemIds({ seasonId: 1, itemId: newer.itemId, limit: 10 }), [newer.itemId]);
  assert.deepEqual(await itemIds({ memberId: "m1", itemId: newer.itemId, limit: 10 }), []);
  assert.deepEqual(await itemIds({ limit: 1 }), [newer.itemId]);

  f.database.exec("UPDATE raids SET is_optional = 1 WHERE id = 1");
  assert.deepEqual((await run(f.d1, Effect.flatMap(PublicStore, store => store.publicLoot({ member_id: "public" })))).loot, []);
  assert.deepEqual(await itemIds({ limit: 10 }), []);
});
