import assert from "node:assert/strict";
import { test } from "node:test";
import { addCredit, credit, creditText, drawOrder, outsideReason, rankGroup, selectGroup, ZERO, type Claim, type Credit, type Standing } from "../src/quartermaster.ts";

test("credit is exact and reduced", () => {
  assert.equal(creditText(addCredit(credit(1n, 3n), credit(1n, 6n))), "+1/2");
  assert.equal(creditText(addCredit(credit(1n, 3n), credit(-1n, 1n))), "-2/3");
  assert.equal(creditText(ZERO), "0");
  assert.equal(creditText(credit(2n, -4n)), "-1/2");
});

test("the policy's four-drop example gives the published balances and order (section 5)", () => {
  const records = new Map<string, { credit: Credit; turn: number }>([
    ["Alex", { credit: ZERO, turn: 1 }],
    ["Blair", { credit: ZERO, turn: 2 }],
    ["Casey", { credit: ZERO, turn: 3 }],
    ["Drew", { credit: ZERO, turn: 4 }],
  ]);

  let nextTurn = 5;
  const winners: string[] = [];

  for (const claimants of [["Alex", "Blair", "Casey"], ["Blair", "Casey", "Drew"], ["Alex", "Casey", "Drew"], ["Alex", "Blair"]]) {
    const group: Standing[] = claimants.map(memberId => ({ memberId, credit: records.get(memberId)?.credit ?? ZERO, turn: records.get(memberId)?.turn ?? 0 }));
    const ranked = rankGroup(group);

    assert.ok(ranked?.contested);
    winners.push(ranked.winner.memberId);

    for (const [memberId, change] of ranked.changes) {
      const record = records.get(memberId);

      assert.ok(record);
      record.credit = addCredit(record.credit, change);
    }

    const winner = records.get(ranked.winner.memberId);

    assert.ok(winner);
    winner.turn = nextTurn;
    nextTurn += 1;
  }

  assert.deepEqual(winners, ["Alex", "Blair", "Casey", "Alex"]);
  assert.deepEqual([...records].map(([name, record]) => [name, creditText(record.credit)]), [["Alex", "-5/6"], ["Blair", "+1/6"], ["Casey", "0"], ["Drew", "+2/3"]]);
  assert.deepEqual([...records].sort((left, right) => left[1].turn - right[1].turn).map(([name]) => name), ["Drew", "Blair", "Casey", "Alex"]);
});

test("reasons match the loot-system page", () => {
  const tie = rankGroup([
    { memberId: "Alex", credit: credit(1n, 2n), turn: 2 },
    { memberId: "Blair", credit: credit(1n, 2n), turn: 4 },
    { memberId: "Casey", credit: ZERO, turn: 1 },
  ]);

  assert.equal(tie?.reasons.get("Alex"), "Wins: equal credit, earlier turn.");
  assert.equal(tie?.reasons.get("Blair"), "Equal credit, later turn.");
  assert.equal(tie?.reasons.get("Casey"), "Lower credit.");

  const alone = rankGroup([{ memberId: "Erin", credit: credit(-3n, 1n), turn: 9 }]);

  assert.equal(alone?.contested, false);
  assert.equal(alone?.changes.size, 0, "an uncontested award changes no credit or turn");
});

test("main spec comes before offspec; on a prized item, qualified before recruit in each group", () => {
  const recruit: Claim = { memberId: "recruit", claim: "main", qualified: false };
  const offspec: Claim = { memberId: "offspec", claim: "offspec", qualified: true };
  const passer: Claim = { memberId: "passer", claim: "pass", qualified: true };
  const claims = [recruit, offspec, passer];

  assert.deepEqual(selectGroup(false, claims), { name: "main", ledger: "ordinary", memberIds: ["recruit"] });
  assert.deepEqual(selectGroup(true, claims), { name: "recruit main", ledger: "prized", memberIds: ["recruit"] });
  assert.deepEqual(selectGroup(true, [...claims, { memberId: "vet", claim: "main", qualified: true }]), { name: "qualified main", ledger: "prized", memberIds: ["vet"] });
  assert.deepEqual(selectGroup(false, [offspec, passer]), { name: "offspec", ledger: "offspec", memberIds: ["offspec"] });
  assert.equal(selectGroup(false, [passer]), null, "a pass is not a claim");
  assert.equal(outsideReason("qualified main", { memberId: "recruit", claim: "main", qualified: false }), "Qualified claims exist.");
  assert.equal(outsideReason("main", { memberId: "offspec", claim: "offspec", qualified: true }), "Main-spec claims exist.");
});

test("the first-season draw repeats from its seed and differs by ledger", async () => {
  const members = ["a", "b", "c", "d", "e", "f"];
  const first = await drawOrder("seed-1", "ordinary", members);

  assert.deepEqual(await drawOrder("seed-1", "ordinary", [...members].reverse()), first, "input order does not matter");
  assert.deepEqual([...first].sort(), members);
  assert.notDeepEqual(await drawOrder("seed-1", "prized", members), first);
});
