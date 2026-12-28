import assert from "node:assert/strict";
import { test } from "node:test";
import { awardInLedger, fraction, type Claimant, type Ledger } from "./quartermaster.ts";
import {
  contestSteps,
  dropSeries,
  ledgerAwardReadout,
  ledgerStartReadout,
  nameList,
  seasonReadout,
  waterfallReadout,
  type Raider,
  type Readout,
} from "./loot-system-steps.ts";

const CHECKS = [
  "Check who can claim",
  "Compare credit",
  "Resolve a tie",
  "Deliver the item",
  "Record the result",
] as const;

const DROP: readonly Raider[] = [
  { name: "Alex", claim: "Need", credit: "+1/2", turn: "2", out: 0, reason: "Wins: equal credit, earlier turn" },
  { name: "Blair", claim: "Need", credit: "+1/2", turn: "4", out: 3, reason: "Equal credit, later turn" },
  { name: "Casey", claim: "Need", credit: "0", turn: "1", out: 2, reason: "Lower credit" },
  { name: "Drew", claim: "Need", credit: "−1/3", turn: "3", out: 2, reason: "Lower credit" },
  { name: "Erin", claim: "Offspec", credit: "—", turn: "—", out: 1, reason: "Main-spec claims exist" },
  { name: "Finn", claim: "Pass", credit: "—", turn: "—", out: 1, reason: "Passed" },
];

function at(name: string, num: number, den: number, turn: number): Claimant {
  return { name, credit: fraction(num, den), turn };
}


test("a list of names reads as a sentence, whatever its length", () => {
  assert.equal(nameList([]), "");
  assert.equal(nameList(["Alex"]), "Alex");
  assert.equal(nameList(["Alex", "Blair"]), "Alex and Blair");
  assert.equal(nameList(["Alex", "Blair", "Casey"]), "Alex, Blair and Casey");
});

function diagramReadouts(): readonly Readout[] {
  return [
    ...DROP.map((_, frame) => waterfallReadout(DROP, CHECKS, frame)),
    ...contestSteps([at("Alex", 0, 1, 1), at("Blair", 0, 1, 2), at("Casey", 0, 1, 3)]),
    ledgerStartReadout(3),
    seasonReadout(0),
    seasonReadout(1),
    seasonReadout(2),
  ];
}

test("every diagram step ends on a sentence that says what it decided", () => {
  for (const readout of diagramReadouts()) {
    assert.ok(readout.result.length > 0, `empty result in ${JSON.stringify(readout)}`);
    assert.ok(readout.result.trimEnd().endsWith("."), `result is not a sentence: ${readout.result}`);
  }
});

test("no readout explains the picture, because the picture has to explain itself", () => {
  for (const { label, result } of diagramReadouts()) {
    for (const line of [label, result]) {
      assert.doesNotMatch(line, /\b(?:orange|gr[ae]y|columns?|rows?|lights up|from step)\b/iu, `readout describes the marks: ${line}`);
    }
  }
});

test("the drop table counts the field before any check has run", () => {
  const readout = waterfallReadout(DROP, CHECKS, 0);

  assert.equal(readout.label, "Before the checks");
  assert.equal(readout.result, "No check has run. All 6 raiders are still in.");
});

test("each check names the raiders it removes and the field that is left", () => {
  assert.equal(waterfallReadout(DROP, CHECKS, 1).result, "Erin is out: main-spec claims exist. Finn is out: passed. 4 of 6 raiders are still in.");
  assert.equal(waterfallReadout(DROP, CHECKS, 2).result, "Casey and Drew are out: lower credit. 2 of 6 raiders are still in.");
  assert.equal(waterfallReadout(DROP, CHECKS, 3).result, "Blair is out: equal credit, later turn. Alex is the only raider still in.");
});

test("a check that removes nobody says so and names the winner", () => {
  const readout = waterfallReadout(DROP, CHECKS, 4);

  assert.equal(readout.label, "Check 4 of 5: Deliver the item");
  assert.equal(readout.result, "No raider leaves this check. Alex receives the item.");
});

test("the last check reports the record, not another removal", () => {
  assert.match(waterfallReadout(DROP, CHECKS, 5).result, /^The record keeps the claims, the winner Alex,/);
});

test("the contest narrates a tie on credit and the turn that breaks it", () => {
  const steps = contestSteps([at("Alex", 0, 1, 1), at("Blair", 0, 1, 2), at("Casey", 0, 1, 3)]);

  assert.equal(steps.length, 5);
  assert.equal(steps[2]?.result, "Alex, Blair and Casey hold the same credit, so credit cannot decide it.");
  assert.equal(steps[3]?.label, "The earlier turn decides");
  assert.equal(steps[3]?.result, "Alex holds the earlier turn, so Alex receives the item.");
  assert.equal(steps[4]?.winner, "Alex");
});

test("the contest narrates a clear lead on credit without a tie", () => {
  const steps = contestSteps([at("Alex", 0, 1, 1), at("Blair", 0, 1, 2), at("Casey", 1, 3, 3)]);

  assert.equal(steps[2]?.result, "Casey holds the highest credit.");
  assert.equal(steps[3]?.label, "Casey leads on credit");
  assert.equal(steps[3]?.result, "No tie to break. Casey receives the item.");
});

test("the contest steps carry the same lists the diagram draws", () => {
  const people = [at("Alex", 0, 1, 1), at("Blair", 0, 1, 2), at("Casey", 0, 1, 3)];
  const steps = contestSteps(people);

  assert.deepEqual(steps[0]?.people, people);
  assert.deepEqual(steps[1]?.people.map(claimant => claimant.credit), [fraction(1, 3), fraction(1, 3), fraction(1, 3)]);
  assert.deepEqual(steps[4]?.people.map(claimant => [claimant.name, claimant.turn]), [["Alex", 3], ["Blair", 1], ["Casey", 2]]);
  assert.equal(steps[0]?.won, false);
  assert.equal(steps[3]?.won, true);
});

test("the category readout names the awarded ledger and leaves the others alone", () => {
  const claimants = [at("Alex", 0, 1, 1), at("Blair", 0, 1, 2), at("Casey", 0, 1, 3), at("Drew", 0, 1, 4)];

  const ledgers: readonly Ledger[] = [
    { id: "ordinary", claimants },
    { id: "prized", claimants },
    { id: "offspec", claimants },
  ];

  const readout = ledgerAwardReadout(awardInLedger(ledgers, "prized"), "Prized main-spec");

  assert.equal(readout.label, "One contested item in Prized main-spec");
  assert.equal(
    readout.result,
    "Alex, Blair, Casey and Drew have equal credit, so Alex wins on the earlier turn. Each of the 4 members gains 1/4 of a credit, and Alex spends one and moves to turn 4. The other two categories do not change.",
  );
});

test("the category table states the starting ledger count", () => {
  assert.match(ledgerStartReadout(3).result, /^All 3 categories start at zero/);
});

test("the season readout has one step for each frame and clamps beyond the last", () => {
  assert.notEqual(seasonReadout(0).result, seasonReadout(1).result);
  assert.notEqual(seasonReadout(1).result, seasonReadout(2).result);
  assert.equal(seasonReadout(9).result, seasonReadout(2).result);
  assert.equal(seasonReadout(-1).result, seasonReadout(0).result);
});

test("three drops among three equal claimants go to each of them once and leave every balance at zero", () => {
  const frames = dropSeries([at("Alex", 0, 1, 1), at("Blair", 0, 1, 2), at("Casey", 0, 1, 3)], 3);
  const winners = frames.filter(frame => frame.label.endsWith("moves back")).map(frame => frame.winner);

  assert.deepEqual(winners, ["Alex", "Blair", "Casey"]);
  assert.equal(frames.length, 1 + 3 * 4 + 1);
  assert.deepEqual(frames.at(-1)?.people.map(claimant => claimant.credit), [fraction(0, 1), fraction(0, 1), fraction(0, 1)]);
  assert.equal(frames.at(-1)?.result, "Alex, Blair and Casey each won one item. Every balance is back to zero.");
});

test("each drop starts from the balances and turns the drop before it left", () => {
  const frames = dropSeries([at("Alex", 0, 1, 1), at("Blair", 0, 1, 2), at("Casey", 0, 1, 3)], 2);
  const endOfFirst = frames.filter(frame => frame.drop === 1).at(-1);
  const startOfSecond = frames.find(frame => frame.drop === 2);

  assert.deepEqual(startOfSecond?.people.map(claimant => claimant.turn), endOfFirst?.people.map(claimant => claimant.turn));
  assert.match(startOfSecond?.label ?? "", /^Drop 2 of 2: /u);
});

test("a series that starts uneven says who won what and keeps the group total", () => {
  const even = dropSeries([at("Alex", 1, 1, 1), at("Blair", 0, 1, 2)], 2);

  assert.equal(even.at(-1)?.result, "Alex and Blair each won one item. The group total is the same as before the first drop.");

  const repeat = dropSeries([at("Alex", 2, 1, 1), at("Blair", 0, 1, 2)], 2);

  assert.equal(repeat.at(-1)?.result, "Alex won 2 items and Blair won 0 items. The group total is the same as before the first drop.");
});
