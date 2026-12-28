import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "../../run-effect.ts";
import { startSeason } from "../../../src/domain/quartermaster.ts";
import { award, DEADLINE, given, INSTALL_ONE, NAMES, openFixture, roster, type Raider } from "../addon-fixture.ts";
import { randomUint32 } from "./generator.ts";

const SEEDS = [0x5101, 0x5102, 0x5103, 0x5104, 0x5105];

const LEDGER_NAMES = ["ordinary", "prized", "offspec"] as const;

const CLAIMANTS: readonly Raider[] = ["m1", "m2", "m3", "m4"];

for (const seed of SEEDS) {
  test(`the first season has one draw, one account per member and ledger, and books each award once, seed ${seed}`, async () => {
    const random = randomUint32(seed);
    const f = await openFixture();

    try {
      f.database.exec("PRAGMA foreign_keys = OFF; DELETE FROM qm_accounts; DELETE FROM qm_seasons; UPDATE raids SET season_id = NULL, status = 'planned'; PRAGMA foreign_keys = ON");
      f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-25T17:00:00Z', '2026-09-25T19:00:00Z', 'Synthetic test', 10, 'planned')").run();

      const requests = 2 + random() % 3;
      const sameName = random() % 2 === 0;

      const outcomes = await Promise.all(Array.from({ length: requests }, (_, index) =>
        run(f.d1, startSeason({ member_id: "gm" }, { name: sameName ? "Season One" : `Season ${index + 1}`, seed: `seed-${random()}`, now: "2026-09-01T00:00:00Z" }))));

      assert.equal(outcomes.filter(result => result.outcome === "ok").length, 1, "one request draws");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_seasons"), 1, "one season");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_seasons WHERE status = 'open'"), 1);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM raids WHERE season_id IS NOT (SELECT id FROM qm_seasons WHERE status = 'open')"), 0, "every planned raid plays in it");

      const roster10 = f.count("SELECT COUNT(*) AS n FROM members WHERE rank IN ('gm', 'officer', 'raider', 'trial') AND left_at IS NULL");

      for (const ledger of LEDGER_NAMES) {
        assert.equal(f.count(`SELECT COUNT(*) AS n FROM qm_accounts WHERE ledger = '${ledger}'`), roster10, `${ledger}: one account per eligible member`);
        assert.equal(f.count(`SELECT COUNT(DISTINCT member_id) AS n FROM qm_accounts WHERE ledger = '${ledger}'`), roster10, `${ledger}: no member twice`);
        assert.equal(f.count(`SELECT COUNT(DISTINCT turn) AS n FROM qm_accounts WHERE ledger = '${ledger}'`), roster10, `${ledger}: every turn once`);
      }

      const first = CLAIMANTS[random() % CLAIMANTS.length] ?? "m1";
      const second = CLAIMANTS.filter(member => member !== first)[random() % 3] ?? "m2";
      const shield = { slot: "first:1", item: "Contract Shield", itemId: 55_001 };
      const rule = await f.night();
      const decided = rule.decide("ordinary", "main", [first, second]);
      const officer = await f.device("officer");

      f.claim(first, shield.item, "main");
      f.claim(second, shield.item, "main");
      await f.store(officer, INSTALL_ONE, [roster(1, 0, [NAMES[first], NAMES[second]]), award(2, 2400, { ...shield, order: 1, revision: f.revision(), ...decided.fields }), given(3, 2410, NAMES[decided.winner], shield)]);

      assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
      const booked = f.accounts();

      for (let again = 0; again < 2 + random() % 2; again++) {
        await f.settleAll(DEADLINE);
        await f.store(officer, INSTALL_ONE, [roster(1, 0, [NAMES[first], NAMES[second]]), award(2, 2400, { ...shield, order: 1, revision: f.revision(), ...decided.fields }), given(3, 2410, NAMES[decided.winner], shield)]);
        await f.settleAll(DEADLINE);
      }

      assert.deepEqual(f.accounts(), booked, "nothing is booked twice");
      assert.deepEqual(f.awardStates(), ["first:1 delivered"], "one award, delivered");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_seasons"), 1);

      for (const ledger of LEDGER_NAMES) {
        assert.equal(f.count(`SELECT COUNT(*) AS n FROM (SELECT member_id FROM qm_accounts WHERE ledger = '${ledger}' GROUP BY member_id HAVING COUNT(*) > 1)`), 0, `${ledger}: no member twice after the upload`);
      }

      for (const claimant of decided.fields.claimants ?? []) {
        const row = f.rows("SELECT credit_num, credit_den FROM qm_accounts WHERE ledger = 'ordinary' AND member_id IN (SELECT member_id FROM characters WHERE first_name || ' ' || last_name = ?)", claimant.name)[0];
        const [num = "0", den = "1"] = (claimant.credit_after ?? "0/1").split("/");

        assert.ok(row !== undefined, claimant.name);
        assert.equal(BigInt(String(row["credit_num"])) * BigInt(den), BigInt(num) * BigInt(String(row["credit_den"])), `${claimant.name} has the credit of one booking`);
      }
    } finally {
      f.database.close();
    }
  });
}
