import assert from "node:assert/strict";
import { test } from "node:test";
import { openFixture, DEADLINE, INSTALL_ONE, NAMES, RAID_START, UPLOAD, award, given, roster } from "./addon-fixture.ts";
import { creditedRaidCounts, proposeResult, seasonAwardCount } from "../../src/domain/quartermaster.ts";
import { type LedgerRecord, withNewMembers } from "../../src/stores/quartermaster-store.ts";
import { run } from "../run-effect.ts";
import { LEDGERS, ZERO, type Claim } from "@tiger/core/quartermaster";
import { addCredit, credit } from "./sim/oracle.ts";
import { randomUint32, seasonClaimants } from "./sim/generator.ts";

const choices: readonly Claim["claim"][] = ["main", "offspec", "pass"];

for (const size of [0, 1, 24, 200]) {
  test(`seeded claims preserve exact credit and unique turns for ${size} members`, () => {
    const ids = Array.from({ length: size }, (_, index) => `Member${index}`);
    const names = new Map(ids.map(id => [id, id]));
    const next = randomUint32(0xdec2026 + size);

    for (let season = 0; season < 12; season++) {
      const opened = ids.slice(0, Math.ceil(size / 2));

      const book = new Map(LEDGERS.map(ledger => [
        ledger, new Map(opened.map((id, index): [string, LedgerRecord] => [id, { credit: ZERO, turn: index + 1 }])),
      ]));

      const enrollees = ids.map((memberId, index) => ({ memberId, joinedAt: new Date(Math.floor(index / 2) * 1000).toISOString() }));

      for (let raid = 0; raid < 20; raid++) {
        const active = enrollees.slice(0, Math.min(size, opened.length + raid * 6));
        const { ledgers, nextTurns, added } = withNewMembers(book, LEDGERS, active, ZERO);

        for (const row of added) {
          const previous = book.get(row.ledger) ?? assert.fail(row.ledger);

          assert.ok([...previous.values()].every(record => record.turn < row.turn));
          assert.deepEqual(ledgers.get(row.ledger)?.get(row.memberId)?.credit, ZERO);
        }

        for (const ledger of LEDGERS) book.set(ledger, ledgers.get(ledger) ?? assert.fail(ledger));
        const prized = raid % 2 === 0;
        const members = seasonClaimants(next, active.map(row => row.memberId), next() % (size + 1));

        const claims = members.map((memberId): Claim => ({
          memberId, claim: choices[next() % choices.length] ?? assert.fail("Unknown claim"), qualified: next() % 4 !== 0,
        }));

        const read = (ledger: typeof LEDGERS[number]) => ({ records: book.get(ledger) ?? assert.fail(ledger), nextTurn: nextTurns[ledger] });
        const result = proposeResult(prized, claims, names, read);
        const repeated = proposeResult(prized, claims.toReversed(), names, read);
        const group = result.entries.filter(entry => entry.inGroup);
        const main = claims.filter(entry => entry.claim === "main");
        const eligible = main.length > 0 ? main : claims.filter(entry => entry.claim === "offspec");
        const qualified = eligible.filter(entry => entry.qualified);
        const expected = prized && qualified.length > 0 ? qualified : eligible;
        const context = `size ${size}, season ${season}, raid ${raid}`;

        assert.deepEqual(group.map(entry => entry.memberId).sort(), expected.map(entry => entry.memberId).sort(), context);
        assert.equal(new Set(result.entries.map(entry => entry.memberId)).size, claims.length, context);
        assert.equal(result.winnerId, repeated.winnerId, context);
        assert.equal(result.contested, expected.length > 1, context);

        if (result.ledger === null) {
          assert.equal(expected.length, 0, context);
          continue;
        }

        assert.equal(result.ledger, main.length === 0 ? "offspec" : prized ? "prized" : "ordinary", context);
        assert.deepEqual(group, repeated.entries.filter(entry => entry.inGroup), context);
        const records = book.get(result.ledger) ?? assert.fail(result.ledger);
        const ranked = expected.map(({ memberId }) => ({ memberId, ...(records.get(memberId) ?? assert.fail(memberId)) })).sort(compareCredit);

        assert.deepEqual(group.map(row => row.memberId), ranked.map(row => row.memberId), context);
        let net = credit(0n);

        for (const row of group) {
          const before = row.before ?? assert.fail(row.memberId);
          const after = row.after ?? assert.fail(row.memberId);
          const balance = credit(BigInt(after.num), BigInt(after.den));
          const delta = addCredit(balance, credit(-BigInt(before.num), BigInt(before.den)));
          const won = row.memberId === result.winnerId;
          const amount = BigInt(group.length);

          assert.deepEqual(delta, result.contested ? credit(won ? 1n - amount : 1n, amount) : credit(0n), context);
          assert.equal(after.turn, won && result.contested ? nextTurns[result.ledger] : before.turn, context);
          net = addCredit(net, delta);
          records.set(row.memberId, { credit: { num: balance[0], den: balance[1] }, turn: after.turn });
        }

        assert.deepEqual(net, credit(0n), context);
        assert.equal(new Set([...records.values()].map(row => row.turn)).size, records.size, context);
      }
    }
  });
}

function compareCredit(left: LedgerRecord, right: LedgerRecord): number {
  const difference = left.credit.num * right.credit.den - right.credit.num * left.credit.den;

  return difference === 0n ? left.turn - right.turn : difference > 0n ? -1 : 1;
}

for (const overlap of [false, true]) {
  test(`an optional raid leaves attendance and loot unchanged with ${overlap ? "an overlapping" : "no overlapping"} scheduled raid`, async t => {
    const f = await openFixture();

    t.after(() => f.database.close());
    const rule = await f.night();
    const item = { slot: "optional-overlap:1", item: "Synthetic Shield", itemId: 55_002 };
    const decided = rule.decide("ordinary", "main", ["m1", "m2"]);
    const before = f.accounts();

    f.database.exec(`
      INSERT INTO raids (id, season_id, starts_at, ends_at, instance, size, status, is_optional)
      VALUES (2, 1, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Optional run', 10, 'done', 1);
    `);

    if (!overlap) f.database.exec("UPDATE raids SET status = 'cancelled' WHERE id = 1");
    const officer = await f.device("officer");
    const state = await f.data.state(officer.id, new Date(RAID_START * 1000).toISOString(), { raidId: 2 });
    const observed = [NAMES.m1, NAMES.m2];
    const events = Array.from({ length: 13 }, (_, index) => roster(index + 1, index * 300, observed));

    f.claim("m1", item.item, "main");
    f.claim("m2", item.item, "main");
    await f.store(officer, INSTALL_ONE, [...events, award(14, 3900, { ...item, order: 1, revision: f.revision(), ...decided.fields }), given(15, 3910, NAMES[decided.winner], item)], UPLOAD);
    await f.settleAll(DEADLINE);

    assert.deepEqual({
      packageRaid: state.raid?.id ?? null,
      credited: (await run(f.d1, creditedRaidCounts(DEADLINE, null, { kind: "published" }))).get("m1") ?? 0,
      accountsChanged: JSON.stringify(before) !== JSON.stringify(f.accounts()),
      awards: await run(f.d1, seasonAwardCount()),
    }, { packageRaid: null, credited: 0, accountsChanged: false, awards: 0 });
  });
}
