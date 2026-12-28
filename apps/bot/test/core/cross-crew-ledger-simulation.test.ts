import assert from "node:assert/strict";
import { test } from "node:test";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { run } from "../run-effect.ts";
import { startSeason } from "../../src/domain/quartermaster.ts";
import { LEDGERS, type Ledger } from "@tiger/core/quartermaster";
import { award, claims, given, INSTALL_ONE, INSTALL_TWO, lootSeen, NAMES, OFFICER_NAMES, openFixture, RAID_START, roster, type Raider } from "./addon-fixture.ts";
import { randomUint32, seasonClaimants } from "./sim/generator.ts";
import { addCredit, credit, type Credit, type LedgerRow } from "./sim/oracle.ts";

const DAY = 86_400;

const RAID_SECONDS = 7200;

const SEEDS = [0xdec01, 0xdec02, 0xdec03, 0xdec04];

const RAIDS = 24;

const MEMBERS: readonly Raider[] = ["m1", "m2", "m3", "m4", "m5"];

const CHANNELS = { officers: null, raid: null };

const ZERO = credit(0n);

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const decodeAccountRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ member: Schema.String, num: Schema.String, den: Schema.String, turn: Schema.Finite })));

const iso = (offset: number) => new Date((RAID_START + offset) * 1000).toISOString();

function accountBook(f: Fixture, season: number) {
  return new Map(LEDGERS.map(ledger => [ledger, decodeAccountRows(f.rows(`
    SELECT member_id AS member, credit_num AS num, credit_den AS den, turn
    FROM qm_accounts WHERE season_id = ? AND ledger = ? ORDER BY member_id
  `, season, ledger)).map(({ member, num, den, turn }): LedgerRow => ({ member, credit: [BigInt(num), BigInt(den)], turn }))]));
}

function priority(left: LedgerRow, right: LedgerRow) {
  const difference = right.credit[0] * left.credit[1] - left.credit[0] * right.credit[1];

  return difference === 0n ? left.turn - right.turn : difference > 0n ? 1 : -1;
}

for (const seed of SEEDS) {
  test(`Shared loot ledger across ${RAIDS} raids, seed ${seed}`, async t => {
    const f = await openFixture();
    t.after(() => f.database.close());
    const next = randomUint32(seed);
    const gm = { member_id: "gm" };
    const onyx = await f.device("officer");
    const amber = await f.device("standin");
    const setLeft = f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?");

    const insertRaid = f.database.prepare(`INSERT OR REPLACE INTO raids
      (id, season_id, starts_at, ends_at, instance, title, size, status) VALUES (?, ?, ?, ?, 'Synthetic', ?, 10, 'done')`);

    const mapItem = f.database.prepare("INSERT INTO qm_items (item_id, name, status, season_id) VALUES (?, ?, 'ordinary', ?)");

    f.database.prepare("UPDATE members SET joined_at = ? WHERE id = 'm5'").run(iso(5 * DAY - 3600));
    f.database.exec("UPDATE members SET crew = 'onyx' WHERE id IN ('officer', 'm1', 'm3'); UPDATE members SET crew = 'amber' WHERE id IN ('standin', 'm2', 'm4', 'm5')");

    let season = 1;
    let book = accountBook(f, season);
    let closed: typeof book | undefined;

    async function upload(round: number, start: number, claimants: readonly Raider[], ledger: Ledger) {
      const id = round + 1;
      const isOnyx = round % 2 === 0;
      const device = isOnyx ? onyx : amber;
      const state = await f.data.state(device.id, iso(start), { raidId: id });
      const context = `seed ${seed}, raid ${id}`;

      assert.equal(state.raid?.id, id, context);
      assert.equal(state.season?.id, season, context);

      if (round === 10) assert.equal(state.characters.some(row => row.member_id === "m1"), false, context);

      if (round === 21) assert.equal(state.characters.some(row => row.member_id === "m2"), false, context);

      if (round === 5 || round === 16 || round === 22) {
        const member = Match.value(round).pipe(
          Match.withReturnType<keyof typeof NAMES>(),
          Match.when(5, () => "m5"),
          Match.when(16, () => "m1"),
          Match.orElse(() => "m2"),
        );

        for (const key of LEDGERS) {
          const row = book.get(key)?.find(entry => entry.member === member);

          assert.ok(row, context);
          assert.deepEqual(state.ledgers[key].find(entry => entry.name === NAMES[member]), {
            name: NAMES[member], credit: row.credit.join("/"), turn: row.turn,
          }, context);
        }
      }

      const item = { slot: `Raid-${id}:1`, item: `Test item ${id}`, itemId: 80_000 + id, quality: ledger === "prized" ? 5 : 4 };
      const claim = ledger === "offspec" ? "offspec" : "main";
      const group = ledger === "prized" ? "recruit main" : claim;
      const boss = `Test boss ${id}`;
      const revision = f.revision();
      const rule = await f.night(iso(start));
      const decided = rule.decide(ledger, group, claimants);
      const names = [isOnyx ? OFFICER_NAMES.officer : OFFICER_NAMES.standin, ...claimants.map(member => NAMES[member])];

      if (round === 5) names.push(NAMES.m5);

      if (season > 1) mapItem.run(item.itemId, item.item, season);

      const events = [
        roster(1, start + 60, names), roster(2, start + 300, names),
        lootSeen(3, start + 330, boss, [item]),
        claims(4, start + 360, { ...item, entries: claimants.map(member => ({ name: NAMES[member], claim })) }),
        award(5, start + 361, { ...item, boss, season, order: 1, revision, ...decided.fields }),
        given(6, start + 370, NAMES[decided.winner], item),
      ].map(event => ({ ...event, seq: event.seq + round * 10, raid_id: id, package_id: state.package_id }));

      const uploaded = await f.data.storeEvents(device, isOnyx ? INSTALL_ONE : INSTALL_TWO, events, iso(start + RAID_SECONDS + 60));

      assert.equal(uploaded.stored, events.length, context);
      assert.deepEqual(uploaded.raids, [id], context);

      return { id, start, ledger, claimants, context };
    }

    for (let round = 0; round < RAIDS;) {
      const offset = round * DAY;

      if (round === 4) f.database.exec("UPDATE members SET crew = 'amber' WHERE id = 'm1'");

      if (round === 10) setLeft.run(iso(offset - 3600), "m1");

      if (round === 16) setLeft.run(null, "m1");

      if (round === 21) {
        setLeft.run(iso(offset - 7200), "m2");
        const closing = book;
        closed = closing;
        const opened = await run(f.d1, startSeason(gm, { name: "Next season", seed: "unused", now: iso(offset - 3600) }));

        assert.equal(opened.outcome, "ok");
        season = opened.value.season.id;
        book = new Map(LEDGERS.map(ledger => [ledger, [...closing.get(ledger) ?? []].sort(priority)
          .map((row, index) => ({ member: row.member, credit: ZERO, turn: index + 1 }))
          .sort((left, right) => left.member.localeCompare(right.member))]));
        assert.deepEqual(accountBook(f, season), book, `seed ${seed}, season change`);
      }

      if (round === 22) setLeft.run(null, "m2");

      if (round === 5) {
        for (const rows of book.values()) {
          rows.push({ member: "m5", credit: ZERO, turn: Math.max(...rows.map(({ turn }) => turn)) + 1 });
          rows.sort((left, right) => left.member.localeCompare(right.member));
        }
      }

      const overlap = round === 6 || round === 8;
      const starts = overlap ? [offset, offset + (round === 6 ? 0 : 1800)] : [offset];

      for (const [index, start] of starts.entries()) {
        const id = round + index + 1;

        insertRaid.run(id, season, iso(start), iso(start + RAID_SECONDS), `${id % 2 === 1 ? "Onyx" : "Amber"} synthetic raid`);
      }

      const uploads: Awaited<ReturnType<typeof upload>>[] = [];

      for (const [index, start] of starts.entries()) {
        const number = round + index;
        const pool = number <= 5 ? MEMBERS.slice(0, 4) : number < 18 || number === 21 ? MEMBERS.slice(2) : MEMBERS;

        const ledgerOf = () => {
          if (overlap || number < 2) return "ordinary";

          if (number === 18 || number === 19) return "prized";

          return next() % 2 === 0 ? "ordinary" : "offspec";
        };

        const ledger = ledgerOf();
        const returningPair = number === 18 || number === 19;

        const sameWeek = number < 2 || number === 5;

        const picked = overlap ? MEMBERS.slice(index * 2, index * 2 + 2)
          : sameWeek || returningPair ? ["m1", "m2"] : seasonClaimants(next, pool, 2 + next() % 3);

        const claimants = picked.map(member => MEMBERS.find(candidate => candidate === member) ?? assert.fail(member));

        uploads.push(await upload(number, start, claimants, ledger));
      }

      for (const { id, start, ledger, claimants, context } of uploads) {
        const rows = book.get(ledger) ?? assert.fail(ledger);
        const ranked = rows.filter(row => claimants.some(member => member === row.member)).sort(priority);
        const [winner, runnerUp] = ranked;

        assert.ok(winner && runnerUp, context);

        if (id === 19) {
          assert.deepEqual(winner.credit, runnerUp.credit, context);
          assert.ok(winner.turn < runnerUp.turn, context);
        }

        if (id === 20) {
          assert.deepEqual(winner.credit, credit(1n, 2n), context);
          assert.deepEqual(runnerUp.credit, credit(-1n, 2n), context);
        }

        const n = BigInt(ranked.length);
        const tail = Math.max(...rows.map(({ turn }) => turn)) + 1;
        book.set(ledger, rows.map(row => {
          if (row === winner) return { ...row, credit: addCredit(row.credit, credit(1n - n, n)), turn: tail };

          if (ranked.includes(row)) return { ...row, credit: addCredit(row.credit, credit(1n, n)) };

          return row;
        }));

        assert.equal((await f.settlement.settle(id, iso(start + RAID_SECONDS + 6 * 3600), CHANNELS)).outcome, "settled", context);
        assert.deepEqual(f.rows("SELECT ledger, winner_member_id, state FROM addon_awards WHERE raid_id = ?", id), [
          { ledger, winner_member_id: winner.member, state: "delivered" },
        ], context);
        const saved = accountBook(f, season);

        assert.deepEqual(saved, book, context);

        for (const entries of saved.values()) {
          assert.deepEqual(entries.reduce((sum: Credit, entry) => addCredit(sum, entry.credit), ZERO), ZERO, context);
          assert.equal(new Set(entries.map(({ turn }) => turn)).size, entries.length, context);
        }

        if (closed) assert.deepEqual(accountBook(f, 1), closed, context);
      }

      round += starts.length;
    }
  });
}
