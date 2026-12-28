import assert from "node:assert/strict";
import { test } from "node:test";
import { add, awardInLedger, compare, decide, formatCredit, fraction, type Claimant, type Ledger } from "./quartermaster.ts";

function at(name: string, num: number, den: number, turn: number): Claimant {
  return { name, credit: fraction(num, den), turn };
}

test("credit stays exact and prints with the policy's signs", () => {
  assert.equal(formatCredit(fraction(0, 3)), "0");
  assert.equal(formatCredit(add(fraction(1, 3), fraction(-1, 1))), "−2/3");
  assert.equal(formatCredit(add(fraction(1, 2), fraction(-1, 3))), "+1/6");
  assert.equal(formatCredit(fraction(-2, 2)), "−1");
  assert.equal(compare(fraction(1, 3), fraction(2, 6)), 0);
});

test("equal credit is decided by the earliest turn, not by order in the list", () => {
  const award = decide([at("Casey", 0, 1, 3), at("Alex", 0, 1, 1), at("Blair", 0, 1, 2)]);

  assert.equal(award.winner, "Alex");
  assert.equal(award.reason, "turn");
  assert.deepEqual(award.leaders, ["Alex", "Blair", "Casey"]);
});

test("higher credit wins even from the latest turn", () => {
  const award = decide([at("Alex", 0, 1, 1), at("Blair", 0, 1, 2), at("Casey", 1, 3, 3)]);

  assert.equal(award.winner, "Casey");
  assert.equal(award.reason, "credit");
  assert.deepEqual(award.leaders, ["Casey"]);
});

test("every claimant gains a share, the winner spends one, and the total does not move", () => {
  const award = decide([at("Alex", 0, 1, 1), at("Blair", 0, 1, 2), at("Casey", 0, 1, 3)]);
  const credit = award.after.map(claimant => formatCredit(claimant.credit));

  assert.deepEqual(credit, ["−2/3", "+1/3", "+1/3"]);

  const total = award.after.reduce((sum, claimant) => add(sum, claimant.credit), fraction(0, 1));

  assert.equal(formatCredit(total), "0");
});

test("the winner moves to the back and everyone behind moves up one place", () => {
  const award = decide([at("Alex", 0, 1, 1), at("Blair", 0, 1, 2), at("Casey", 0, 1, 3)]);

  assert.deepEqual(award.after.map(claimant => [claimant.name, claimant.turn]), [["Alex", 3], ["Blair", 1], ["Casey", 2]]);
});

test("an award changes only the selected ledger's balances and turns", () => {
  const claimants = [at("Alex", 0, 1, 1), at("Blair", 0, 1, 2), at("Casey", 0, 1, 3), at("Drew", 0, 1, 4)];

  const ledgers: readonly Ledger[] = [
    { id: "ordinary", claimants },
    { id: "prized", claimants },
    { id: "offspec", claimants },
  ];

  const result = awardInLedger(ledgers, "prized");

  assert.equal(result.award.winner, "Alex");
  assert.equal(formatCredit(result.award.share), "+1/4");
  assert.deepEqual(result.after[1]?.claimants.map(claimant => [claimant.name, formatCredit(claimant.credit), claimant.turn]), [
    ["Alex", "−3/4", 4],
    ["Blair", "+1/4", 1],
    ["Casey", "+1/4", 2],
    ["Drew", "+1/4", 3],
  ]);
  assert.deepEqual(result.after[0], ledgers[0]);
  assert.deepEqual(result.after[2], ledgers[2]);
});

test("an uncontested item is not an award this model makes", () => {
  assert.throws(() => decide([at("Alex", 0, 1, 1)]), RangeError);
});
