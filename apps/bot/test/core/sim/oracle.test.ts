import assert from "node:assert/strict";
import { test } from "node:test";
import { batch, click, drop, edgeCases, generateScenario, give, guildMember, raid, raider, season } from "./generator.ts";
import { batchKey, categoryOf, firstSeason, ledgers, policyBatchOrder, retainedEvents, simulate } from "./oracle.ts";
import type { Batch, Credit, Drop, Interval, Ledger, LedgerRow, Member, Raid, Raider, Scenario, Season } from "./oracle.ts";

type Replay = ReturnType<typeof simulate>;

type RaidResult = Replay["raids"][number];

type BatchResult = RaidResult["batches"][number];

type Copy = BatchResult["copies"][number];

function getRaid(replay: Replay, index = 0): RaidResult {
  const session = replay.raids[index];
  assert.ok(session, `Missing raid ${index}`);

  return session;
}

function getBatch(replay: Replay, index = 0, raidIndex = 0): BatchResult {
  const boss = getRaid(replay, raidIndex).batches[index];
  assert.ok(boss, `Missing batch ${index}`);

  return boss;
}

function rows(replay: Replay, ledger: Ledger = "prized", id = "old"): readonly LedgerRow[] {
  const current = replay.seasons.find(({ id: candidate }) => candidate === id);
  assert.ok(current, `Missing season ${id}`);

  return current.ledgers[ledger];
}

function balances(records: readonly LedgerRow[]): Record<string, Credit> {
  return Object.fromEntries(records.map(({ member, credit: value }) => [member, value]));
}

function turns(records: readonly LedgerRow[]): string[] {
  return records.toSorted((left, right) => left.turn - right.turn).map(({ member }) => member);
}

function decision(copy: Copy | undefined) {
  assert.ok(copy && (copy.status === "pending" || copy.status === "delivered"));

  return copy.decision;
}

function winners(copies: readonly Copy[]): (string | null)[] {
  return copies.map((copy) => "decision" in copy ? copy.decision.winner : null);
}

function scenario(members: readonly Member[], batches: readonly Batch[], opening: readonly LedgerRow[] = []): Scenario {
  return { id: "example", members, seasons: [season("old", opening)],
    steps: [raid("example", members.map(({ id }) => raider(id)), batches)],
  };
}

function main(slotKey: string, names: readonly string[], category: Drop["category"] = "prized"): Drop {
  return drop(slotKey, category, names.map((member) => click(member)));
}

function consecutive(drops: readonly Drop[]): Batch[] {
  return drops.map((item, index) => {
    const offset = index * 60;
    const moved = { ...item, claims: item.claims.map((claim) => ({ ...claim, at: claim.at + offset })) };

    return batch(`boss-${index + 1}`, [moved], 100 + offset);
  });
}

const [alex, blair, casey, drew] = ["Alex", "Blair", "Casey", "Drew"] as const;

const four = [alex, blair, casey, drew].map((name) => guildMember(name));

const duo = [guildMember(alex), guildMember(blair)];

function fraction(numerator: bigint, denominator = 1n): Credit {
  return [numerator, denominator];
}

const zero = fraction(0n);

const half = fraction(1n, 2n);

const minusHalf = fraction(-1n, 2n);

function fourDrops(): Scenario {
  const opening = four.map(({ id: member }, index) => ({ member, credit: zero, turn: index + 1 }));

  return scenario(four, consecutive([
    main("1", [alex, blair, casey]), main("2", [blair, casey, drew]), main("3", [alex, casey, drew]), main("4", [alex, blair]),
  ]), opening);
}

test("Section 5: four exact contests with different claimants", () => {
  const input = fourDrops();
  const replay = simulate(input);
  const awards = getRaid(replay).batches.map(({ copies }) => decision(copies[0]));
  assert.deepEqual(awards.map(({ winner }) => winner), [alex, blair, casey, alex]);
  assert.deepEqual(awards.map(({ changes }) => balances(changes.map(({ before }) => before))), [
    { Alex: zero, Blair: zero, Casey: zero },
    { Blair: fraction(1n, 3n), Casey: fraction(1n, 3n), Drew: zero },
    { Alex: fraction(-2n, 3n), Casey: fraction(2n, 3n), Drew: fraction(1n, 3n) },
    { Alex: fraction(-1n, 3n), Blair: fraction(-1n, 3n) },
  ]);
  const step = input.steps[0];
  assert.ok(step?.kind === "raid");

  const prefixOrders = step.batches.map((_, index) => turns(rows(simulate({
    ...input, steps: [{ ...step, batches: step.batches.slice(0, index + 1) }],
  }))));

  assert.deepEqual(prefixOrders, [[blair, casey, drew, alex], [casey, drew, alex, blair], [drew, alex, blair, casey], [drew, blair, casey, alex]]);
  assert.deepEqual(balances(rows(replay)), { Alex: fraction(-5n, 6n), Blair: fraction(1n, 6n), Casey: zero, Drew: fraction(2n, 3n) });
});

const closing: readonly LedgerRow[] = [
  { member: casey, credit: fraction(-1n), turn: 1 },
  { member: alex, credit: fraction(1n), turn: 2 },
  { member: blair, credit: zero, turn: 3 },
];

const boundary = { kind: "transition", at: 0, from: "old", to: "new", version: 1 } as const;

function seasonExample(drops: readonly Drop[]): Scenario {
  const members = [alex, blair, casey].map((name) => guildMember(name));

  return { ...scenario(members, [], closing), steps: [boundary, raid("new raid", members.map(({ id }) => raider(id)), consecutive(drops))] };
}

test("Section 7: inherit the full ladder, and an old drop in a raid is an officer conflict that changes no old ledger", () => {
  const first = { ...main("first", [alex, blair, casey]), season: "new" };
  const second = { ...main("second", [blair, casey]), season: "new" };
  const old = main("old-trinket", [alex, blair]);
  const replay = simulate(seasonExample([first, second, old]));
  const snapshot = replay.snapshots[0];
  assert.ok(snapshot?.status === "saved");
  assert.deepEqual(snapshot.source.ledgers.prized, closing);

  for (const ledger of ledgers) {
    assert.deepEqual(snapshot.target.ledgers[ledger], [
      { member: alex, turn: 1, credit: zero }, { member: blair, turn: 2, credit: zero }, { member: casey, turn: 3, credit: zero },
    ]);
  }

  const afterFirst = simulate(seasonExample([first]));
  assert.deepEqual(balances(rows(afterFirst, "prized", "new")), { Alex: fraction(-2n, 3n), Blair: fraction(1n, 3n), Casey: fraction(1n, 3n) });
  assert.deepEqual(turns(rows(afterFirst, "prized", "new")), [blair, casey, alex]);
  assert.deepEqual(getRaid(replay).batches.flatMap(({ copies }) => winners(copies)), [alex, blair, null]);
  assert.equal(getRaid(replay).batches.at(-1)?.copies[0]?.status, "conflict", "decision 12: only the open season is live in a raid");
  assert.deepEqual(getRaid(replay).batches.at(-1)?.incidents.map((incident) => "kind" in incident ? incident.kind : null), ["closed-season"]);
  assert.deepEqual(rows(replay), closing, "the closed ledger is unchanged");
  assert.deepEqual(rows(replay, "prized", "new"), rows(simulate(seasonExample([first, second])), "prized", "new"));
});

test("FAQ 1: three free ordinary upgrades leave Morgan first for a fourth contested upgrade", () => {
  const members = [guildMember("Morgan", 6, -1001), guildMember(alex)];

  const replay = simulate(scenario(members, consecutive([
    ...["1", "2", "3"].map((id) => main(id, ["Morgan"], "ordinary")), main("4", ["Morgan", alex], "ordinary"),
  ])));

  const awards = getRaid(replay).batches.map(({ copies }) => decision(copies[0]));
  assert.deepEqual(awards.map(({ winner }) => winner), Array.from({ length: 4 }, () => "Morgan"));
  assert.deepEqual(awards.map(({ changes }) => changes.length), [1, 1, 1, 2]);
  assert.deepEqual(balances(rows(replay, "ordinary")), { Morgan: minusHalf, Alex: half });
  assert.deepEqual(balances(rows(replay)), { Morgan: zero, Alex: zero });
});

test("FAQ 2: Alex can win twice against Blair after other contests change their credits", () => {
  const replay = simulate(fourDrops());
  const decisive = decision(getBatch(replay, 3).copies[0]);
  assert.equal(decisive.winner, alex);
  assert.deepEqual(decisive.changes.map(({ before }) => [before.member, before.credit, before.turn]), [
    [alex, fraction(-1n, 3n), 5], [blair, fraction(-1n, 3n), 6],
  ]);
});

test("FAQ 3: the leader cannot win an item that does not meet their approved need", () => {
  const initial = [
    { member: drew, credit: fraction(3n), turn: 1 }, { member: alex, credit: fraction(-1n), turn: 2 },
    { member: blair, credit: fraction(-2n), turn: 3 },
  ];

  const item = main("drop", [drew, alex, blair]);

  const replay = simulate(scenario([alex, blair, drew].map((name) => guildMember(name)), [batch("boss", [{
    ...item, needs: item.needs.map((need) => need.member === drew ? { ...need, mainUpgradeFor: null } : need),
  }])], initial));

  const proposal = decision(getBatch(replay).initialPreview[0]);
  assert.deepEqual([proposal.winner, proposal.selected, proposal.slotKey, proposal.group, proposal.season, proposal.checkpoint],
    [alex, [alex, blair], "drop", "qualified main", "old", "example-start"]);
  assert.deepEqual(rows(replay).find(({ member }) => member === drew), initial[0]);
});

test("FAQ 4: the first season uses the published order for each exact tie", () => {
  const initial = [blair, alex].map((member, index) => ({ member, credit: zero, turn: index + 1 }));
  const replay = simulate(scenario(duo, consecutive(["1", "2", "3"].map((id) => main(id, [alex, blair]))), initial));
  assert.deepEqual(getRaid(replay).batches.flatMap(({ copies }) => winners(copies)), [blair, alex, blair]);
  assert.deepEqual(turns(rows(replay)), [alex, blair]);
});

test("FAQ 5: qualification keeps turns and credit takes priority over an earlier turn", () => {
  const start = [guildMember(alex), guildMember(blair, 5)];
  const first = raid("sixth", start.map(({ id }) => raider(id)), []);

  const next = raid("seventh", start.map(({ id }) => raider(id, [7200, 14400])), [batch("boss", [
    drop("next", "prized", [click(alex, "main", 7310), click(blair, "main", 7310)]),
  ], 7300)], [7200, 14400]);

  const input = { ...scenario(start, []), steps: [first, next] };
  const tied = simulate(input);
  const joined = decision(getBatch(tied, 0, 1).copies[0]);
  assert.deepEqual(joined.changes.map(({ before }) => [before.member, before.turn]), [[alex, 1], [blair, 2]]);
  assert.equal(joined.winner, alex);

  const ahead = simulate({ ...input, seasons: [season("old", [
    { member: alex, credit: minusHalf, turn: 1 }, { member: blair, credit: zero, turn: 2 },
  ])] });

  assert.equal(decision(getBatch(ahead, 0, 1).copies[0]).winner, blair);
});

test("FAQ 6: recruits can win a free prize or contest it in the same prized ledger", () => {
  const members = [guildMember(alex, 0), guildMember(blair, 0)];
  const replay = simulate(scenario(members, consecutive([main("free", [blair]), main("contested", [alex, blair])])));
  const free = decision(getBatch(replay).copies[0]);
  const contested = decision(getBatch(replay, 1).copies[0]);
  assert.deepEqual([free.winner, free.group, free.changes.length], [blair, "recruit main", 1]);
  assert.deepEqual(free.changes[0]?.after, free.changes[0]?.before);
  assert.deepEqual([contested.winner, contested.ledger, contested.group], [alex, "prized", "recruit main"]);
  assert.deepEqual(balances(rows(replay)), { Alex: minusHalf, Blair: half });
});

test("FAQ 7: recruit main-spec comes before qualified offspec", () => {
  const replay = simulate(scenario([guildMember(alex), guildMember(blair, 0)], [batch("boss", [
    drop("prize", "prized", [click(alex, "offspec"), click(blair)]),
  ])]));

  const award = decision(getBatch(replay).copies[0]);
  assert.deepEqual([award.winner, award.group, award.ledger, award.selected, award.changes.length], [blair, "recruit main", "prized", [blair], 1]);
  assert.deepEqual(balances(rows(replay, "offspec")), { Alex: zero, Blair: zero });
});

test("FAQ 8: a higher recruit balance does not make a qualified prize contested", () => {
  const members = [guildMember(alex), guildMember(blair, 0)];
  const initial = [{ member: alex, credit: minusHalf, turn: 2 }, { member: blair, credit: half, turn: 1 }];
  const replay = simulate(scenario(members, [batch("boss", [main("prize", [alex, blair])])], initial));
  const award = decision(getBatch(replay).copies[0]);
  assert.deepEqual([award.winner, award.selected, award.changes.length], [alex, [alex], 1]);
  assert.deepEqual(rows(replay), initial);
});

test("FAQ 9: passing preserves credit and keeps a later claim eligible", () => {
  const first = drop("lesser", "prized", [click(alex, "pass"), click(blair), click(casey)]);
  const replay = simulate(scenario(four, consecutive([first, main("later", [alex, blair])])));
  assert.equal(decision(getBatch(replay).copies[0]).winner, blair);
  const later = decision(getBatch(replay, 1).copies[0]);
  assert.deepEqual([later.winner, balances(later.changes.map(({ before }) => before))], [alex, { Alex: zero, Blair: minusHalf }]);
  assert.deepEqual(balances(rows(replay)), { Alex: minusHalf, Blair: zero, Casey: half, Drew: zero });
});

test("FAQ 10: a locked pass bars offspec and an invalid claim earns no losing credit", () => {
  const item = drop("drop", "ordinary", [click(alex, "pass"), click(alex, "offspec", 131), click(casey)]);

  const replay = simulate(scenario(four, [batch("boss", [{ ...item, needs: item.needs.map((need) =>
    need.member === casey ? { ...need, offspecUpgrade: false, mainUpgradeFor: null } : need),
  }])]));

  const result = getBatch(replay);

  assert.equal(result.copies[0]?.status, "unclaimed");
  assert.equal(result.claims[0]?.locked.find(({ member }) => member === alex)?.choice, "pass");
  assert.ok(result.claims[0]?.excluded.some(({ claim, reason }) => claim.member === alex && reason === "outside-claim-window"));
  assert.deepEqual(balances(rows(replay, "ordinary")), { Alex: zero, Blair: zero, Casey: zero, Drew: zero });
});

function edge(id: string): Scenario {
  const result = edgeCases.find((entry) => entry.id === id);
  assert.ok(result, `Missing edge case ${id}`);

  return result;
}

test("FAQ 11: correct a factual error before delivery and recalculate later awards", () => {
  const replay = simulate(edge("factual correction before delivery"));
  const boss = getBatch(replay);
  assert.deepEqual(winners(boss.initialPreview), [alex, blair]);
  assert.deepEqual(winners(boss.copies), [blair, alex]);
  assert.deepEqual(boss.copies.map((copy) => copy.status), ["delivered", "delivered"]);
  const [change] = decision(boss.copies[0]).changes;
  assert.deepEqual(change, { before: { member: blair, credit: zero, turn: 2 }, after: { member: blair, credit: zero, turn: 2 } });
  assert.deepEqual(balances(rows(replay)), { Alex: minusHalf, Blair: half });
});

test("FAQ 12: two and ten claimants divide one credit exactly", () => {
  for (const [size, loser, winner] of [[2, half, minusHalf], [10, fraction(1n, 10n), fraction(-9n, 10n)]] as const) {
    const names = Array.from({ length: size }, (_, index) => `Player-${index}`);
    const replay = simulate(scenario(names.map((name) => guildMember(name)), [batch("boss", [main("drop", names)])]));
    assert.deepEqual(rows(replay).map((row) => row.credit), [winner, ...Array.from({ length: size - 1 }, () => loser)]);
  }
});

test("FAQ 13: use the saved ring and trinket order instead of arrival or trade order", () => {
  const ring = main("ring", [alex, blair]);
  const trinket = main("trinket", [alex, blair]);
  const forward = batch("boss", [ring, trinket]);
  const first = simulate(scenario(duo, [{ ...forward, drops: [trinket, ring], actions: [give("trinket", 135), ...forward.actions] }]));
  const second = simulate(scenario(duo, [batch("boss", [trinket, ring])]));
  assert.deepEqual(getBatch(first).order, ["ring", "trinket"]);
  assert.deepEqual(getBatch(first).attempts.map(({ result }) => result), ["out-of-order", "accepted", "accepted"]);
  assert.deepEqual(getBatch(first).copies.map((copy) => [decision(copy).slotKey, decision(copy).winner]), [["ring", alex], ["trinket", blair]]);
  assert.deepEqual(getBatch(second).copies.map((copy) => [decision(copy).slotKey, decision(copy).winner]), [["trinket", alex], ["ring", blair]]);
});

test("FAQ 14: formal bench time counts for qualification and neither absence nor bench spends loot credit", () => {
  const members = [guildMember(alex, 5), guildMember(blair), guildMember(casey)];
  const initial = [{ member: alex, credit: minusHalf, turn: 2 }, { member: blair, credit: half, turn: 1 }];

  const session = raid("benched", [{ ...raider(alex), group: [], bench: [[60, 3660]] }, raider(casey)], [
    batch("boss", [main("prize", [alex, casey])]),
  ]);

  const replay = simulate({ ...scenario(members, [], initial), steps: [session] });
  assert.deepEqual(getRaid(replay).attendance[0], { member: alex, seconds: 3600, credited: true });
  const result = getBatch(replay);

  assert.deepEqual(decision(result.copies[0]).selected, [casey]);
  assert.ok(result.claims[0]?.excluded.some(({ claim, reason }) => claim.member === alex && reason === "absent-at-kill"));
  assert.deepEqual(rows(replay).slice(0, 2), initial);
});

test("FAQ 15: qualify at the next raid and count only the scheduled union of online and assigned bench time", () => {
  const start = [guildMember(alex, 5), guildMember(blair, 5), guildMember(casey, 5)];

  const full = raid("sixth", [
    { ...raider(alex), online: [[-100, 2700], [7300, 8000]], bench: [[1800, 3600]] },
    { ...raider(blair), online: [[0, 3599]], bench: [[0, 1000], [7200, 10000]] },
    { ...raider(casey), online: [[0, 2700]], bench: [[2100, 3000]] },
  ], [batch("sixth-boss", [main("sixth-prize", [alex, blair])])]);

  const short = raid("short", start.map(({ id }) => raider(id, [7200, 9900])), [], [7200, 9900]);
  const optional = { ...raid("optional", start.map(({ id }) => raider(id, [10000, 17200])), [], [10000, 17200]), scheduled: null };
  const next = raid("next", [], [], [18000, 25200]);
  const replay = simulate({ ...scenario(start, []), steps: [full, short, optional, next] });
  assert.equal(decision(getBatch(replay).copies[0]).group, "recruit main");
  assert.deepEqual(getRaid(replay).attendance.map(({ seconds, credited }) => [seconds, credited]), [[3600, true], [3599, false], [3000, false]]);
  assert.deepEqual(getRaid(replay, 1).attendance.map(({ seconds, credited }) => [seconds, credited]), [[2700, false], [2700, false], [2700, false]]);
  assert.deepEqual(getRaid(replay, 2).attendance.map(({ credited }) => credited), [false, false, false]);
  assert.deepEqual(getRaid(replay, 3).qualified, [alex]);
});

test("FAQ 16: changing an approved character keeps permanent credit and the raid-start role", () => {
  const initial = [{ member: alex, credit: minusHalf, turn: 2 }, { member: blair, credit: half, turn: 1 }];
  const alt = { ...raider(alex), character: "Alt", approved: { spec: "holy", role: "healer" } };
  const wrong = drop("wrong-spec", "prized", [{ ...click(alex), character: "Alt" }, click(blair)]);
  const valid = drop("right-spec", "prized", [{ ...click(alex, "main", 210), character: "Alt" }, click(alex, "offspec", 215), click(blair, "main", 210)]);
  const corrected = { ...valid, needs: valid.needs.map((need) => need.member === alex ? { ...need, mainUpgradeFor: alt.approved } : need) };
  const session = raid("raid", [alt, raider(blair)], [batch("one", [wrong]), batch("two", [corrected], 200)]);
  const replay = simulate({ ...scenario(duo, [], initial), steps: [session] });
  assert.deepEqual(decision(getBatch(replay).copies[0]).selected, [blair]);
  const award = decision(getBatch(replay, 1).copies[0]);
  assert.deepEqual([award.group, award.selected, balances(award.changes.map(({ before }) => before))], ["qualified main", [blair, alex], { Alex: minusHalf, Blair: half }]);
  assert.equal(getRaid(replay).qualified.includes(alex), true);
});

test("FAQ 17: an officer preference does not replace the policy winner", () => {
  const boss = batch("boss", [main("prize", [alex, blair])]);

  const replay = simulate(scenario(duo, [{ ...boss, actions: [
    { kind: "override", by: "lead", slotKey: "prize", to: blair, at: 135 }, ...boss.actions,
  ] }]));

  assert.deepEqual(getBatch(replay).attempts.map(({ result }) => result), ["preference", "accepted"]);
  assert.equal(decision(getBatch(replay).copies[0]).winner, alex);
});

test("FAQ 18: a failed delivery leaves both books unchanged and blocks later delivery", () => {
  const replay = simulate(edge("failed delivery blocks later copy"));
  const boss = getBatch(replay);
  assert.deepEqual(winners(boss.initialPreview), [alex, blair]);
  assert.deepEqual(boss.copies.map(({ status }) => status), ["pending", "blocked"]);
  assert.deepEqual(boss.attempts.map(({ result }) => result), ["failed-delivery", "out-of-order"]);
  assert.deepEqual(balances(rows(replay)), { Alex: zero, Blair: zero });
  assert.deepEqual(turns(rows(replay)), [alex, blair]);
});

test("FAQ 19: reject a second writer and charge a confirmed physical copy once", () => {
  const boss = batch("boss", [main("prize", [alex, blair])]);
  const given = { kind: "given", by: "lead", to: alex, at: 140, slotKey: "prize" } as const;
  const replay = simulate(scenario(duo, [{ ...boss, actions: [{ ...given, by: "stand-in" }, given, given] }]));
  assert.deepEqual(getBatch(replay).attempts.map(({ result }) => result), ["wrong-writer", "accepted", "duplicate"]);
  assert.deepEqual(balances(rows(replay)), { Alex: minusHalf, Blair: half });
  assert.deepEqual(rows(replay).map(({ turn }) => turn), [3, 2]);
  assert.equal(decision(getBatch(replay).copies[0]).checkpoint, "example-start");
});

test("FAQ 20: 1/3 beats 23/70 even when both display as 0.33", () => {
  const initial = [{ member: alex, credit: fraction(1n, 3n), turn: 2 }, { member: blair, credit: fraction(23n, 70n), turn: 1 }];
  const replay = simulate(scenario(duo, [batch("boss", [main("prize", [alex, blair])])], initial));
  const award = decision(getBatch(replay).copies[0]);
  assert.equal(award.winner, alex);
  assert.deepEqual(balances(award.changes.map(({ before }) => before)), { Alex: fraction(1n, 3n), Blair: fraction(23n, 70n) });
  assert.deepEqual(balances(rows(replay)), { Alex: fraction(-1n, 6n), Blair: fraction(29n, 35n) });
});

test("FAQ 21: three old credits determine a place and stay in the old ledger", () => {
  const initial = [{ member: alex, credit: fraction(3n), turn: 2 }, { member: blair, credit: fraction(-3n), turn: 1 }];
  const replay = simulate({ ...scenario(duo, [], initial), steps: [boundary] });
  assert.deepEqual(rows(replay), initial);
  assert.deepEqual(rows(replay, "prized", "new"), initial.map(({ member }, index) => ({ member, credit: zero, turn: index + 1 })));
});

test("FAQ 22: an old debt survives but cannot stop Casey from winning alone in a new season", () => {
  const replay = simulate(seasonExample([{ ...main("new-prize", [casey]), season: "new" }]));
  assert.deepEqual(balances(rows(replay)), { Alex: fraction(1n), Blair: zero, Casey: fraction(-1n) });
  assert.deepEqual(balances(rows(replay, "prized", "new")), { Alex: zero, Blair: zero, Casey: zero });
  assert.deepEqual(turns(rows(replay, "prized", "new")), [alex, blair, casey]);
  assert.equal(decision(getBatch(replay).copies[0]).winner, casey);
});

test("FAQ 23: an old trinket in a later scheduled raid is an officer conflict and changes no ledger", () => {
  const replay = simulate(seasonExample([main("trinket", [alex, blair]), { ...main("prize", [alex, blair]), season: "new" }]));
  const [trinket, prize] = getRaid(replay).batches.map(({ copies }) => copies[0]);

  assert.equal(trinket?.status, "conflict", "the trinket belongs to a closed season: an officer records it by hand");
  assert.deepEqual([decision(prize).winner, decision(prize).season], [alex, "new"]);
  assert.deepEqual(rows(replay), closing, "the old ledger does not change");
  assert.deepEqual(balances(rows(replay, "prized", "new")), { Alex: minusHalf, Blair: half, Casey: zero });
});

test("FAQ 24: a transition preserves qualification and the absent member's place", () => {
  const members = [guildMember(alex, 4), guildMember(blair), guildMember(casey, 0, 1)];
  const initial = [{ member: blair, credit: half, turn: 2 }, { member: alex, credit: minusHalf, turn: 1 }];
  const fifth = raid("fifth", [raider(alex, [100, 7300])], [], [100, 7300]);
  const sixth = raid("sixth", [raider(alex, [7400, 14600])], [], [7400, 14600]);
  const seventh = raid("seventh", [raider(blair, [14700, 21900])], [], [14700, 21900]);
  const replay = simulate({ ...scenario(members, [], initial), steps: [boundary, fifth, sixth, seventh] });
  assert.deepEqual(replay.raids.map(({ qualified }) => qualified), [[blair], [blair], [alex, blair]]);
  assert.deepEqual(turns(rows(replay, "prized", "new")), [blair, alex, casey]);
  assert.deepEqual(balances(rows(replay, "prized", "new")), { Alex: zero, Blair: zero, Casey: zero });

  for (const ledger of ledgers) assert.deepEqual(rows(replay, ledger), initial);
});

test("FAQ 25: a pending old-season award delays the snapshot", () => {
  const first = raid("first", duo.map(({ id }) => raider(id)), [batch("first-boss", [main("first", [alex, blair])])]);
  const roster = duo.map(({ id }) => raider(id, [8000, 15200]));
  const newBoss = batch("new-boss", [drop("later", "prized", [click(alex, "main", 8110), click(blair, "main", 8110)])], 8100);
  const next = raid("new raid", roster, [{ ...newBoss, actions: [] }], [8000, 15200]);
  const result = simulate({ ...scenario(duo, []), steps: [first, next, { ...boundary, at: 16000 }] });
  const pending = decision(getBatch(result, 0, 1).copies[0]);
  assert.deepEqual([pending.season, pending.winner], ["old", blair]);
  assert.equal(result.snapshots[0]?.status, "waiting");
  assert.deepEqual(balances(rows(result)), { Alex: minusHalf, Blair: half });
  assert.deepEqual(result.seasons.map(({ id }) => id), ["old"]);
});

test("FAQ 26: passing and free loot preserve the closing order, a contested win can change it", () => {
  const members = [guildMember(alex), guildMember(blair, 6, -1001)];

  for (const [claim, order] of [["pass", [blair, alex]], ["main", [alex, blair]]] as const) {
    const item = drop("late-upgrade", "prized", [click(alex), click(blair, claim)]);
    const input = scenario(members, [batch("boss", [item])]);
    const result = simulate({ ...input, steps: [...input.steps, { ...boundary, at: 8000 }] });
    assert.deepEqual(turns(rows(result, "prized", "new")), order);
    assert.deepEqual(balances(rows(result)), claim === "pass" ? { Alex: zero, Blair: zero } : { Alex: half, Blair: minusHalf });
  }
});

test("Section 7 and FAQ 25: a checked snapshot correction can change turns only before the first award", () => {
  const fixed = { ...boundary, at: 50, version: 2, correctedClosing: season("old", [
    { member: blair, credit: fraction(1n), turn: 2 }, { member: alex, credit: fraction(-1n), turn: 1 },
  ]) };

  const config = scenario(duo, []);

  const session = raid("new raid", [raider(alex), raider(blair)], [
    batch("boss", [{ ...main("prize", [alex, blair]), season: "new" }]),
  ]);

  const before = simulate({ ...config, steps: [boundary, fixed, session] });
  assert.deepEqual(before.snapshots.map(({ status }) => status), ["saved", "saved"]);
  const snapshot = before.snapshots[1];
  assert.ok(snapshot?.status === "saved");
  assert.equal(snapshot.boundaryAt, boundary.at);
  assert.equal(decision(getBatch(before).copies[0]).winner, blair);
  const after = simulate({ ...config, steps: [boundary, session, { ...fixed, at: 8000 }] });
  assert.deepEqual(after.snapshots.map(({ status }) => status), ["saved", "incident"]);
  assert.equal(decision(getBatch(after).copies[0]).winner, alex);
  assert.deepEqual(balances(rows(after, "prized", "new")), { Alex: minusHalf, Blair: half });
});

test("Public example: four ordinary main-spec claims beat the offspec and pass choices", () => {
  const initial = [
    { member: casey, credit: zero, turn: 1 }, { member: alex, credit: half, turn: 2 },
    { member: drew, credit: fraction(-1n, 3n), turn: 3 }, { member: blair, credit: half, turn: 4 },
  ];

  const item = drop("ordinary", "ordinary", [click(alex), click(blair), click(casey), click(drew), click("Erin", "offspec"), click("Finn", "pass")]);
  const replay = simulate(scenario([...four, guildMember("Erin"), guildMember("Finn")], [batch("boss", [item])], initial));
  const award = decision(getBatch(replay).copies[0]);
  assert.deepEqual([award.winner, award.ledger, award.selected], [alex, "ordinary", [alex, blair, casey, drew]]);
  assert.deepEqual(balances(rows(replay, "ordinary")), {
    Alex: fraction(-1n, 4n), Blair: fraction(3n, 4n), Casey: fraction(1n, 4n), Drew: fraction(-1n, 12n), Erin: zero, Finn: zero,
  });
});

test("Public example: all offspec awards draw on the same ledger", () => {
  const initial = [
    { member: casey, credit: zero, turn: 1 }, { member: drew, credit: minusHalf, turn: 2 }, { member: blair, credit: fraction(2n, 3n), turn: 3 },
  ];

  const claims = [click(alex, "pass"), click(blair, "offspec"), click(casey, "offspec"), click(drew, "offspec"), click("Erin", "pass"), click("Finn", "pass")];

  const replay = simulate(scenario([...four, guildMember("Erin"), guildMember("Finn")], consecutive([
    drop("fallback", "ordinary", claims), drop("prized-fallback", "prized", claims),
  ]), initial));

  const award = decision(getBatch(replay).copies[0]);
  assert.deepEqual([award.winner, award.ledger, award.selected], [blair, "offspec", [blair, casey, drew]]);
  const next = decision(getBatch(replay, 1).copies[0]);
  assert.deepEqual([next.winner, next.ledger, next.group], [casey, "offspec", "qualified offspec"]);
  assert.deepEqual(balances(next.changes.map(({ before }) => before)), { Blair: zero, Casey: fraction(1n, 3n), Drew: fraction(-1n, 6n) });
});

test("Public example: the earlier qualified turn wins and recruits keep their credit", () => {
  const initial = [
    { member: casey, credit: fraction(1n, 3n), turn: 1 }, { member: alex, credit: fraction(1n), turn: 2 },
    { member: blair, credit: fraction(1n, 3n), turn: 3 }, { member: drew, credit: zero, turn: 4 },
  ];

  const members = [guildMember(alex, 0), guildMember(blair), guildMember(casey), guildMember(drew, 0), guildMember("Erin"), guildMember("Finn")];
  const item = drop("prize", "prized", [click(alex), click(blair), click(casey), click(drew), click("Erin", "pass"), click("Finn", "pass")]);
  const replay = simulate(scenario(members, [batch("boss", [item])], initial));
  const award = decision(getBatch(replay).copies[0]);
  assert.deepEqual([award.winner, award.selected], [casey, [casey, blair]]);
  assert.deepEqual(balances(rows(replay)), {
    Casey: fraction(-1n, 6n), Alex: fraction(1n), Blair: fraction(5n, 6n), Drew: zero, Erin: zero, Finn: zero,
  });
});

test("Public examples: three equal claimants rotate and the season order follows closing credit", () => {
  const trio = four.slice(0, 3);
  const replay = simulate(scenario(trio, consecutive(["1", "2", "3"].map((id) => main(id, [alex, blair, casey])))));
  assert.deepEqual(getRaid(replay).batches.flatMap(({ copies }) => winners(copies)), [alex, blair, casey]);
  assert.deepEqual(balances(rows(replay)), { Alex: zero, Blair: zero, Casey: zero });

  const opening = [
    { member: alex, credit: fraction(-5n, 6n), turn: 1 }, { member: blair, credit: half, turn: 2 },
    { member: casey, credit: fraction(1n, 3n), turn: 3 }, { member: drew, credit: zero, turn: 4 },
  ];

  const after = simulate({ ...scenario(four, [], opening), steps: [boundary] });
  assert.deepEqual(turns(rows(after, "prized", "new")), [blair, casey, drew, alex]);
});

test("A player can change a choice during the window and late clicks count as no answer", () => {
  const item = drop("one", "ordinary", [click(alex, "pass", 102), click(alex, "main", 129), click(blair, "main", 130)]);
  const noClaims = drop("two", "ordinary", []);
  const allPass = drop("three", "prized", [click(alex, "pass"), click(blair, "pass")]);
  const replay = simulate(scenario(duo, [batch("boss", [item, noClaims, allPass])]));
  assert.deepEqual(getBatch(replay).copies.map(({ status }) => status), ["unclaimed", "delivered", "unclaimed"]);
  assert.deepEqual(winners(getBatch(replay).copies), [null, alex, null]);
  assert.deepEqual(balances(rows(replay, "ordinary")), { Alex: zero, Blair: zero });
});

test("A manual early close locks the most recent choice", () => {
  const item = drop("one", "ordinary", [click(alex, "main", 108), click(alex, "pass", 111), click(blair, "main", 125)]);
  const replay = simulate(scenario(duo, [{ ...batch("boss", [item]), closedAt: 110, closedBy: "manual" }]));
  assert.deepEqual(decision(getBatch(replay).copies[0]).selected, [alex]);
});

test("The offline winner keeps the item and the new writer delivers after reconnect", () => {
  const replay = simulate(edge("disconnect and reconnect"));
  const boss = getBatch(replay);
  assert.deepEqual(boss.attempts.map(({ result }) => result), ["offline", "accepted", "wrong-writer", "accepted"]);
  assert.deepEqual(winners(boss.initialPreview), [alex]);
  assert.deepEqual(winners(boss.copies), [alex]);
  assert.equal(getRaid(replay).writer, "stand-in");
  assert.deepEqual(getRaid(replay).attendance[0], { member: alex, seconds: 7080, credited: true });
  assert.deepEqual(balances(rows(replay)), { Alex: minusHalf, Blair: half });
});

test("A claimant who leaves before the claim window closes gives up the award", () => {
  const input = scenario(duo, []);
  const boss = batch("boss", [main("item", [alex, blair])]);
  const session = raid("raid", [{ ...raider(alex), group: [[0, 120]] }, raider(blair)], [boss]);
  const replay = simulate({ ...input, steps: [session] });
  const result = getBatch(replay);
  assert.deepEqual(decision(result.initialPreview[0]).selected, [blair]);
  assert.deepEqual(decision(result.copies[0]).selected, [blair]);
  assert.equal(result.copies[0]?.status, "delivered");
});

test("A winner who leaves before delivery gives up the award even if they rejoin", () => {
  const input = scenario(duo, []);
  const boss = batch("boss", [main("item", [alex, blair])]);
  const session = raid("raid", [{ ...raider(alex), group: [[0, 135], [160, 7200]] }, raider(blair)], [{ ...boss, actions: [give("item", 140), give("item", 165)] }]);
  const replay = simulate({ ...input, steps: [session] });
  assert.deepEqual(winners(getBatch(replay).initialPreview), [alex]);
  assert.deepEqual(getBatch(replay).attempts.map(({ result }) => result), ["accepted", "duplicate"]);
  assert.deepEqual(winners(getBatch(replay).copies), [blair]);
  assert.deepEqual(balances(rows(replay)), { Alex: zero, Blair: zero });
});

test("Prized offspec checks qualified claims first, then recruit claims", () => {
  const members = [guildMember(alex, 0), guildMember(blair)];
  const first = drop("qualified", "prized", [click(alex, "offspec"), click(blair, "offspec")]);
  const second = drop("recruit", "prized", [click(alex, "offspec"), click(blair, "pass")]);
  const replay = simulate(scenario(members, consecutive([first, second])));
  const awards = getRaid(replay).batches.map(({ copies }) => decision(copies[0]));
  assert.deepEqual(awards.map(({ winner, group, ledger, changes }) => [winner, group, ledger, changes.length]), [
    [blair, "qualified offspec", "offspec", 1], [alex, "recruit offspec", "offspec", 1],
  ]);
});

test("Only an officer can use a handoff, including a master looter change", () => {
  const boss = batch("boss", [main("item", [alex, blair])]);

  const session = raid("raid", [raider(alex), raider(blair), raider("stand-in")], [{ ...boss, actions: [
    { kind: "handoff", from: "lead", to: "guest", at: 135, method: "officer" },
    { kind: "handoff", from: "lead", to: "stand-in", at: 136, method: "master-looter-change" },
    give("item", 140, "lead"), give("item", 141, "stand-in"),
  ] }]);

  const replay = simulate({ ...scenario(duo, []), steps: [session] });

  assert.deepEqual(getBatch(replay).attempts.map(({ result }) => result), ["invalid-handoff", "accepted", "wrong-writer", "accepted"]);
  assert.equal(getRaid(replay).writer, "stand-in");
  assert.equal(decision(getBatch(replay).copies[0]).winner, alex);
});

test("An authorized proxy can record a claim inside the window for a player without the addon", () => {
  const boss = getBatch(simulate(edge("proxy before delivery")));
  assert.deepEqual(boss.attempts.map(({ result }) => result), ["invalid-proxy", "accepted", "accepted"]);
  assert.deepEqual(winners(boss.initialPreview), [alex]);
  assert.deepEqual(decision(boss.copies[0]).selected, [alex, blair]);
});

test("One-slot and two-slot copies use the same rule with different eligibility after delivery", () => {
  const single = simulate(edge("single-slot copies"));
  const double = simulate(edge("two-slot copies"));
  assert.deepEqual(winners(getBatch(single).copies), [alex, blair]);
  assert.deepEqual(winners(getBatch(double).copies), [alex, alex]);
  assert.deepEqual(balances(rows(single)), { Alex: zero, Blair: zero });
  assert.deepEqual(balances(rows(double)), { Alex: minusHalf, Blair: half });
});

test("New members with no rows join by guild join time and member ID in each ledger", () => {
  const old = [{ member: alex, credit: minusHalf, turn: 11 }];
  const members = [guildMember(alex), guildMember("Zulu", 0, -70), guildMember("Amy", 0, -70), guildMember("Zoe", 0, -80)];
  const players = [raider(alex), raider("Zulu", [90, 7200]), raider("Amy", [80, 7200]), raider("Zoe", [70, 7200])];
  const item = main("prize", [alex, "Amy", "Zulu", "Zoe"], "ordinary");
  const run = simulate({ ...scenario(members, [], old), steps: [raid("raid", players, [batch("boss", [item])])] });
  const order = [alex, "Zoe", "Amy", "Zulu"];
  assert.deepEqual(turns(rows(run)), order);
  assert.deepEqual(turns(rows(run, "offspec")), order);
  const award = decision(getBatch(run).copies[0]);
  assert.equal(award.winner, "Zoe");
  assert.deepEqual(award.changes.map(({ before }) => [before.member, before.turn]), [["Zoe", 12], ["Amy", 13], ["Zulu", 14], [alex, 11]]);
});

test("Optional and incomplete raids leave qualification unchanged", () => {
  const members = [guildMember(alex, 5), guildMember(blair, 5)];
  const roster = [raider(alex), raider(blair)];
  const boss = batch("optional boss", [main("optional prize", [alex, blair])]);
  const optional = { ...raid("optional", roster, [boss]), scheduled: null };
  const incomplete = { ...raid("incomplete", roster, []), completed: false };
  const replay = simulate({ ...scenario(members, []), steps: [optional, incomplete] });
  assert.deepEqual(getBatch(replay).copies, [{ slotKey: "optional prize", status: "optional", allocation: "free-roll" }]);
  assert.deepEqual(balances(rows(replay)), { Alex: zero, Blair: zero });
  assert.deepEqual(getRaid(replay, 1).attendance.map(({ seconds, credited }) => [seconds, credited]), [[7200, false], [7200, false]]);
  assert.deepEqual(replay.history.map(({ raids }) => raids.length), [5, 5]);
});

test("Each scheduled raid credits a member at most once", () => {
  const session = raid("same raid", [raider(alex), raider(blair)], []);
  const replay = simulate({ ...scenario([guildMember(alex, 5), guildMember(blair, 5)], []), steps: [session, session] });
  assert.deepEqual(replay.history.map(({ raids }) => raids.filter((id) => id === session.id).length), [1, 1]);
});

test("Prized copies are processed before ordinary ones and use different turns", () => {
  const ordinary = main("ordinary", [alex, blair], "ordinary");
  const prized = main("prized", [alex, blair]);
  const boss = batch("boss", [ordinary, prized]);
  const replay = simulate(scenario(duo, [boss]));
  assert.deepEqual(getBatch(replay).order, ["prized", "ordinary"]);
  assert.deepEqual(winners(getBatch(replay).copies), [alex, alex]);
  assert.deepEqual(turns(rows(replay, "prized")), [blair, alex]);
  assert.deepEqual(turns(rows(replay, "ordinary")), [blair, alex]);
  assert.deepEqual(turns(rows(replay, "offspec")), [alex, blair]);
});

test("An exact repeat of a batch does not block a later valid boss", () => {
  const pair = consecutive([main("1", [alex, blair]), main("2", [alex, blair])]);
  const [first, second] = pair;
  assert.ok(first && second);
  const replay = simulate(scenario(duo, [first, { ...first, id: "another report", actions: [] }, second]));
  assert.deepEqual(getRaid(replay).batches.flatMap(({ copies }) => winners(copies)), [alex, blair]);
  assert.deepEqual(balances(rows(replay)), { Alex: zero, Blair: zero });
});

test("Missing saved order and unmapped items have no winner", () => {
  const one = main("one", [alex, blair]);
  const two = main("two", [alex, blair]);
  const { savedOrder, ...boss } = batch("boss", [one, two]);
  assert.deepEqual(savedOrder, ["one", "two"]);
  const unordered = getBatch(simulate(scenario(duo, [boss])));
  assert.deepEqual(winners(unordered.copies), [null, null]);
  assert.deepEqual(unordered.issues, ["batch-order"]);
  const mapped = getBatch(simulate(scenario(duo, [batch("boss", [{ ...one, season: "unpublished" }])])));
  assert.deepEqual(winners(mapped.copies), [alex]);

  const seasons = { ...scenario(duo, [batch("boss", [{ ...one, season: "unpublished" }])]), seasons: [season("old"), season("other")] };
  assert.deepEqual(getBatch(simulate(seasons)).copies, [{ slotKey: "one", status: "unresolved", reason: "item-season" }]);
});

test("An offspec duplicate excludes the prior winner and keeps the other claim", () => {
  const first = { ...drop("one", "ordinary", [click(alex, "offspec")]), multiSlot: true };
  const second = { ...drop("two", "ordinary", [click(alex, "offspec"), click(blair, "offspec")]), itemId: first.itemId, multiSlot: true };
  const replay = simulate(scenario(duo, [batch("boss", [first, second])]));
  assert.deepEqual(winners(getBatch(replay).copies), [alex, blair]);
  assert.ok(getBatch(replay).claims[1]?.excluded.some(({ claim, reason }) => claim.member === alex && reason === "already-won-copy"));
  assert.deepEqual(balances(rows(replay, "offspec")), { Alex: zero, Blair: zero });
});

test("An unresolved first boss cannot set the balance for a later boss", () => {
  const first = { ...batch("first boss", [main("pending", [alex, blair])]), actions: [] };
  const second = batch("next boss", [drop("next", "prized", [click(alex, "main", 310)])], 300);
  const replay = simulate(scenario(duo, [first, second]));
  assert.deepEqual(getBatch(replay, 1).copies, [{ slotKey: "next", status: "blocked" }]);
  assert.deepEqual(balances(rows(replay)), { Alex: zero, Blair: zero });
});

test("A batch after the scheduled end uses normal loot rules", () => {
  const boss = batch("overtime", [drop("late loot", "prized", [click(alex, "main", 7310), click(blair, "main", 7311)])], 7300);
  const next = { ...raid("raid", [raider(alex, [0, 8000]), raider(blair, [0, 8000])], [boss], [0, 8000]), scheduled: [0, 7200] } as const;
  const replay = simulate({ ...scenario(duo, []), steps: [next] });
  assert.equal(decision(getBatch(replay).copies[0]).winner, alex);
  assert.equal(getBatch(replay).copies[0]?.status, "delivered");
  assert.equal(getRaid(replay).attendance[0]?.seconds, 7200);
  assert.deepEqual(balances(rows(replay)), { Alex: minusHalf, Blair: half });
});

test("Decision 29: a real delivery to the wrong player cannot become undelivered, and nothing waits for it", () => {
  const boss = batch("boss", [main("drop", [alex, blair])]);
  const later = batch("later", [drop("next", "ordinary", [click(alex, "main", 210)])], 200);

  const result = simulate(scenario(duo, [{ ...boss, actions: [
    { kind: "given", by: "lead", slotKey: "drop", to: blair, at: 140 },
    { kind: "undelivered", by: "lead", slotKey: "drop", at: 145 },
  ] }, later]));

  const [first, second] = result.raids.at(-1)?.batches ?? [];

  assert.deepEqual(first?.attempts.map(({ result: outcome }) => outcome), ["wrong-recipient", "out-of-order"]);
  assert.equal(first?.copies[0]?.status, "conflict");
  assert.equal(second?.copies[0]?.status, "delivered", "the next boss does not wait for the copy that went to the wrong player");
  assert.deepEqual(balances(rows(result)), { Alex: zero, Blair: zero });
});

test("A wrong recipient records a conflict and keeps the ledger unchanged", () => {
  const boss = batch("boss", [main("drop", [alex, blair])]);

  const attempts = [
    { kind: "given", by: "lead", slotKey: "drop", to: blair, at: 140 },
    { kind: "failed-delivery", by: "lead", slotKey: "drop", at: 141 },
  ] as const;

  const before = simulate(scenario(duo, [{ ...boss, actions: attempts }]));
  assert.deepEqual(getBatch(before).attempts.map(({ result }) => result), ["wrong-recipient", "out-of-order"]);
  assert.deepEqual(balances(rows(before)), { Alex: zero, Blair: zero });
  const after = simulate(scenario(duo, [{ ...boss, actions: [...attempts, give("drop", 144)] }]));
  assert.equal(getBatch(after).copies[0]?.status, "conflict");
  assert.deepEqual(getBatch(after).incidents, [{ slotKey: "drop", expected: alex, actual: blair, by: "lead", at: 140 }]);
  assert.deepEqual(balances(rows(after)), { Alex: zero, Blair: zero });
});

test("Decision 2 excludes both previous winners from the third physical copy", () => {
  const one = { ...main("one", [alex]), multiSlot: true };
  const two = { ...main("two", [blair]), itemId: one.itemId, multiSlot: true };
  const three = { ...main("three", [alex, blair, casey]), itemId: one.itemId, multiSlot: true };
  const result = getBatch(simulate(scenario(four, [batch("boss", [one, two, three])])));

  assert.deepEqual(winners(result.copies), [alex, blair, casey]);
  assert.deepEqual(result.claims[2]?.excluded.map(({ claim, reason }) => [claim.member, reason]),
    [[alex, "already-won-copy"], [blair, "already-won-copy"]]);
});

test("Decision 8 records a contradictory report after delivery and keeps the original award", () => {
  const item = main("item", [alex, blair]);
  const first = batch("one", [item]);
  const report = { kind: "given", by: "lead", slotKey: "item", to: blair, at: 150 } as const;
  const repeated = { ...first, id: "upload", actions: [report, report] };
  const replay = simulate(scenario(duo, [{ ...first, actions: [give("item"), give("item", 145)] }, repeated]));
  const result = getBatch(replay);

  assert.deepEqual(result.attempts.map(({ result: outcome }) => outcome), ["accepted", "duplicate", "wrong-recipient", "duplicate"]);
  assert.deepEqual(result.incidents, [{ slotKey: "item", expected: alex, actual: blair, by: "lead", at: 150 }]);
  assert.equal(result.copies[0]?.status, "delivered");
  assert.deepEqual(balances(rows(replay)), { Alex: minusHalf, Blair: half });
  assert.equal(getRaid(replay).batches.length, 1);
});

test("Optional and outside-raid reports leave the physical copy available for valid replay", () => {
  const item = main("item", [alex, blair]);
  const boss = batch("boss", [item]);
  const roster = duo.map(({ id }) => raider(id));
  const optional = { ...raid("optional", roster, [boss]), scheduled: null };
  const outside = raid("outside", roster, [boss], [200, 7200]);
  const official = raid("official", roster, [boss]);
  const replay = simulate({ ...scenario(duo, []), steps: [optional, outside, official] });

  assert.equal(getBatch(replay, 0, 0).copies[0]?.status, "optional");
  assert.deepEqual(getBatch(replay, 0, 1).issues, ["outside-window"]);
  assert.equal(getBatch(replay, 0, 2).copies[0]?.status, "delivered");
});

test("A blocked copy can be reported again after its earlier dependency clears", () => {
  const first = batch("first", [main("pending", [alex, blair])]);
  const blocked = batch("blocked", [drop("copy", "prized", [click(alex, "main", 210), click(blair, "main", 211)])], 200);
  const retry = { ...blocked, id: "retry", actions: [give("copy", 350)] };
  const independent = batch("next", [drop("next", "ordinary", [click(alex, "main", 410)])], 400);

  const replay = simulate(scenario(duo, [
    { ...first, actions: [{ kind: "undelivered", by: "lead", slotKey: "pending", at: 300 }] },
    blocked, retry, independent,
  ]));

  const second = getBatch(replay, 1);

  assert.equal(getBatch(replay).copies[0]?.status, "undelivered");
  assert.equal(second.initialPreview[0]?.status, "blocked");
  assert.deepEqual(second.attempts.map(({ result }) => result), ["out-of-order", "accepted"]);
  assert.equal(second.copies[0]?.status, "delivered");
  assert.equal(getBatch(replay, 2).id, "next");
  assert.equal(getBatch(replay, 2).copies[0]?.status, "delivered");
});

test("Decision E records a checkpoint turn mismatch before booking", () => {
  const item = main("item", [alex, blair]);
  const boss = batch("boss", [item]);

  const input = scenario(duo, [{ ...boss, actions: [
    { kind: "given", by: "lead", to: alex, at: 140, slotKey: "item", checkpointTurn: 3 }, give("item", 145),
  ] }]);

  const replay = simulate(input);
  const result = getBatch(replay);

  assert.equal(result.copies[0]?.status, "conflict");
  assert.deepEqual(result.incidents, [{ slotKey: "item", member: alex, expectedTurn: 1, reportedTurn: 3, by: "lead", at: 140 }]);
  assert.deepEqual(result.attempts.map(({ result: outcome }) => outcome), ["turn-mismatch", "out-of-order"]);
  assert.deepEqual(balances(rows(replay)), { Alex: zero, Blair: zero });
});

test("Decision 27: a member who joins during the raid does not enter the live ledger, with or without a correction on a later copy", () => {
  const members = [...duo, guildMember(casey, 0, 138)];
  const boss = batch("boss", [main("one", [alex, blair]), main("two", [alex, blair])]);

  const correction = { kind: "correction", by: "lead", slotKey: "two", member: blair, revision: 1,
    reason: "breaks-set-bonus", at: 139 } as const;

  for (const actions of [[give("one", 140)], [correction, give("one", 140)]]) {
    const replay = simulate(scenario(members, [{ ...boss, actions }]));
    const { changes } = decision(getBatch(replay).copies[0]);

    assert.equal(changes[0]?.after.turn, 3, "the winner takes the turn after the roster of the start");
    assert.equal(rows(replay).find(({ member }) => member === casey)?.turn, 4, "Casey joins the back at the end of the raid");
  }

  const replay = simulate(scenario(members, [{ ...boss, actions: [
    { ...correction, at: 150 }, give("one", 140), give("one", 151),
  ] }]));

  assert.deepEqual(getBatch(replay).attempts.map(({ result }) => result), ["accepted", "out-of-order", "accepted"]);
});

test("Rule E: a claim of a member who joined during the raid is a conflict for an officer, and a late member who did not claim causes none", () => {
  const members = [...duo, guildMember(casey, 0, 50), guildMember(drew, 0, 60)];
  const roster = members.map(({ id }) => raider(id));
  const claimed = getBatch(simulate({ ...scenario(members, []), steps: [raid("raid", roster, [batch("boss", [main("item", [alex, casey])]), batch("next", [main("later", [alex, blair])], 200)])] }));

  assert.equal(claimed.copies[0]?.status, "conflict");
  assert.deepEqual(claimed.incidents.map((incident) => "kind" in incident && incident.kind === "late-claim" ? [incident.kind, incident.slotKey, incident.member] : null), [["late-claim", "item", casey]]);

  const quiet = simulate({ ...scenario(members, []), steps: [raid("raid", roster, [batch("boss", [main("item", [alex])])])] });
  const result = getBatch(quiet);

  assert.deepEqual(decision(result.copies[0]).selected, [alex]);
  assert.deepEqual(result.incidents, []);
  assert.deepEqual(turns(rows(quiet)), [alex, blair, casey, drew], "Casey and Drew join the back by join time at the end of the raid");
});

test("Rule E: a conflict for a late member's claim holds no later award", () => {
  const members = [...duo, guildMember(casey, 0, 50)];
  const roster = members.map(({ id }) => raider(id));
  const replay = simulate({ ...scenario(members, []), steps: [raid("raid", roster, [batch("boss", [main("item", [alex, casey])]), batch("next", [{ ...drop("later", "prized", [click(alex, "main", 210), click(blair, "main", 210)]), needs: main("later", [alex, blair]).needs }], 200)])] });
  const copies = replay.raids[0]?.batches.flatMap((result) => result.copies.map((copy) => copy.status)) ?? [];

  assert.deepEqual(copies, ["conflict", "delivered"]);
});

test("Decision 17 requires an online officer in the group and an ordered handoff", () => {
  const boss = batch("boss", [main("item", [alex, blair])]);

  const actions = [
    { kind: "handoff", from: "lead", to: "stand-in", method: "officer", at: 135 },
    { kind: "handoff", from: "lead", to: "stand-in", method: "officer", at: 141 },
    { kind: "handoff", from: "lead", to: "stand-in", method: "officer", at: 145 },
    { kind: "handoff", from: "stand-in", to: "lead", method: "officer", at: 140 },
    give("item", 141, "stand-in"), give("item", 146, "stand-in"),
  ] as const;

  const roster: Raider[] = [raider(alex), raider(blair), raider("lead"), { ...raider("stand-in"), online: [[140, 7200]], group: [[142, 7200]] }];
  const official = raid("official", roster, [{ ...boss, actions }]);
  const optional = { ...official, id: "optional", scheduled: null };
  const replay = simulate({ ...scenario(duo, []), steps: [optional, official] });

  assert.equal(getRaid(replay).writer, "lead");
  assert.deepEqual(getBatch(replay, 0, 1).attempts.map(({ result }) => result),
    ["invalid-handoff", "invalid-handoff", "accepted", "out-of-order", "out-of-order", "accepted"]);
  assert.equal(getRaid(replay, 1).writer, "stand-in");
});

test("Guests and members without a row at close have saved exclusions", () => {
  const guest = "Guest";
  const members = [...duo, guildMember(casey, 0, 135)];
  const boss = batch("boss", [main("item", [alex, guest])]);
  const roster = [raider(alex), raider(blair), raider(guest), raider(casey)];
  const replay = simulate({ ...scenario(members, []), steps: [raid("raid", roster, [boss])] });
  const result = getBatch(replay);

  assert.deepEqual(decision(result.copies[0]).selected, [alex]);
  assert.deepEqual(result.claims[0]?.excluded.map(({ claim, reason }) => [claim.member, reason]),
    [[guest, "guest"]], "a guest has no character in the downloaded roster");
});

test("A new member can claim in the open season and has no old-season row, and an old copy is a conflict", () => {
  const members = [...duo, guildMember(casey, 0, 50)];
  const item = main("old copy", [casey, blair], "ordinary");
  const fresh = { ...main("new copy", [casey, blair], "ordinary"), season: "new" };
  const session = raid("raid", members.map(({ id }) => raider(id)), [batch("boss", [item, fresh])], [100, 7300]);
  const replay = simulate({ ...scenario(members, []), steps: [boundary, session] });
  const result = getBatch(replay);

  assert.equal(result.copies[0]?.status, "conflict", "decision 12: an old-season copy is not booked in a raid");
  assert.deepEqual(decision(result.copies[1]).selected, [blair, casey]);
  assert.deepEqual(rows(replay, "ordinary").map(({ member }) => member), [alex, blair]);
});

test("Decisions 9 and 13 check membership at the kill and cap the proxy window", () => {
  const item = drop("item", "prized", [click(alex), click(casey, "main", 120)]);
  const { needs } = main("item", [alex, blair, casey]);
  const boss = batch("boss", [{ ...item, needs }]);
  const roster = [raider(alex), { ...raider(blair, [115, 7200]), hasAddon: false }, raider(casey, [115, 7200])];
  const proxy = { kind: "proxy", by: "lead", slotKey: "item", member: blair, at: 120, choice: "main" } as const;

  const replay = simulate({ ...scenario(four, []), steps: [raid("raid", roster, [{
    ...boss, closedAt: 200, actions: [proxy, { ...proxy, at: 130 }, give("item", 140)],
  }])] });

  const result = getBatch(replay);

  assert.equal(result.closedAt, 130);
  assert.deepEqual(result.attempts.map(({ result: outcome }) => outcome), ["invalid-proxy", "invalid-proxy", "accepted"]);
  assert.deepEqual(result.claims[0]?.excluded.map(({ claim, reason }) => [claim.member, reason]), [[casey, "absent-at-kill"]]);
  assert.deepEqual(decision(result.copies[0]).selected, [alex]);
});

test("A factual pass can change the winner after a failed Give", () => {
  const boss = batch("boss", [main("item", [alex, blair])]);
  const roster: Raider[] = [raider(alex), raider(blair)];

  const pass = { kind: "correction", by: "lead", slotKey: "item", member: alex, revision: 1, at: 145,
    reason: "breaks-set-bonus" } as const;

  const session = raid("raid", roster, [{ ...boss, actions: [{ kind: "failed-delivery", slotKey: "item", at: 140, by: "lead" }, pass, give("item", 150), { ...pass, revision: 2, at: 155 }] }]);
  const replay = simulate({ ...scenario(duo, []), steps: [session] });
  const result = getBatch(replay);

  assert.deepEqual(result.attempts.map(({ result: outcome }) => outcome), ["failed-delivery", "accepted", "accepted", "invalid-correction"]);
  assert.equal(decision(result.copies[0]).winner, blair);
  assert.equal(result.claims[0]?.locked.find(({ member }) => member === alex)?.choice, "main");
  assert.deepEqual(result.claims[0]?.entries.find(({ member }) => member === alex),
    { member: alex, character: alex, choice: "pass", source: "correction", at: 145, reason: "breaks-set-bonus" });
  assert.deepEqual(balances(rows(replay)), { Alex: zero, Blair: zero });
});

test("Decision 4 holds an offline winner during the raid and selects the next claimant at raid end", () => {
  const boss = batch("boss", [main("item", [alex, blair])]);
  const roster: Raider[] = [{ ...raider(alex), online: [[0, 120]] }, raider(blair)];
  const replay = simulate({ ...scenario(duo, []), steps: [raid("raid", roster, [boss])] });
  const result = getBatch(replay);

  assert.equal(decision(result.initialPreview[0]).winner, alex);
  assert.deepEqual(result.attempts.map(({ result: outcome }) => outcome), ["offline"]);
  assert.equal(result.copies[0]?.status, "pending");
  assert.equal(decision(result.copies[0]).winner, blair);
  assert.ok(result.claims[0]?.excluded.some(({ reason }) => reason === "offline-at-raid-end"));
  assert.deepEqual(balances(rows(replay)), { Alex: zero, Blair: zero });
});

test("Decision 16 counts the bench from scheduled start and caps attendance at two hours", () => {
  const roster = [{ ...raider(alex, [1000, 9000]), bench: [[0, 1200]] } satisfies ReturnType<typeof raider>];
  const session = { ...raid("late start", roster, [], [1000, 9000]), scheduled: [0, 8000] } as const;
  const replay = simulate({ ...scenario(duo, []), steps: [session] });

  assert.deepEqual(getRaid(replay).attendance, [{ member: alex, seconds: 7200, credited: true }]);
});

test("An unusable pass counts as an answer and a no-addon player prevents all_answered", () => {
  const item = drop("item", "ordinary", [click(alex), { ...click(blair, "pass"), reason: "unusable" }]);
  const boss = { ...batch("boss", [item]), closedAt: 115, closedBy: "all_answered" } as const;
  const valid = getBatch(simulate(scenario(duo, [boss])));

  assert.equal(valid.closedBy, "all_answered");
  assert.equal(valid.copies[0]?.status, "delivered");
  assert.equal(valid.claims[0]?.entries.find(({ member }) => member === blair)?.reason, "unusable");

  const roster = [raider(alex), { ...raider(blair), hasAddon: false }];
  const invalid = raid("raid", roster, [boss]);
  const replay = simulate({ ...scenario(duo, []), steps: [invalid] });
  assert.deepEqual(getBatch(replay).issues, ["invalid-all-answered"]);
  assert.equal(getBatch(replay).copies[0]?.status, "unresolved");
});

test("A proxy can change to Pass inside the window", () => {
  const item = main("item", [alex, blair]);
  const proxy = { kind: "proxy", by: "lead", slotKey: "item", member: alex, at: 112, choice: "main" } as const;
  const boss = { ...batch("boss", [item]), actions: [proxy, { ...proxy, at: 129, choice: "pass" }, give("item")] } as const;
  const session = raid("raid", [{ ...raider(alex), hasAddon: false }, raider(blair)], [boss]);
  const result = getBatch(simulate({ ...scenario(duo, []), steps: [session] }));

  assert.deepEqual(result.attempts.map(({ result: outcome }) => outcome), ["accepted", "accepted", "accepted"]);
  assert.equal(decision(result.copies[0]).winner, blair);
  assert.deepEqual(result.claims[0]?.entries.find(({ member }) => member === alex),
    { member: alex, choice: "pass", at: 129, source: "lm_proxy" });
});

test("Decision 10 counts both characters once and locks one character for claims", () => {
  const primary = { ...raider(alex, [0, 2000]), character: "Approved", approved: { spec: "holy", role: "healer" } };
  const alt = raider(alex, [1000, 3600]);

  const boss = batch("boss", [{
    ...drop("item", "prized", [{ ...click(alex), character: "Approved" }, click(alex, "offspec", 120), click(blair)]),
    needs: [{ member: alex, entitled: true, offspecUpgrade: true, mainUpgradeFor: primary.approved },
      { member: blair, entitled: true, offspecUpgrade: false, mainUpgradeFor: raider(blair).approved }],
  }]);

  const session = raid("raid", [primary, alt, raider(blair)], [boss]);
  const replay = simulate({ ...scenario(duo, []), steps: [session] });

  assert.equal(decision(getBatch(replay).copies[0]).winner, alex);
  assert.equal(getBatch(replay).claims[0]?.excluded[0]?.reason, "wrong-character");
  assert.deepEqual(getRaid(replay).attendance[0], { member: alex, seconds: 3600, credited: true });
  assert.equal(getRaid(replay).attendance.length, 2);
});

test("The order function uses the seed and rejects saved orders that disagree or violate category priority", () => {
  const ordinary = main("ordinary", [alex, blair], "ordinary");
  const prizes = [main("first", [alex, blair]), main("second", [alex, blair])];
  const { savedOrder, ...boss } = batch("boss", [ordinary, ...prizes]);
  assert.ok(savedOrder);

  const standIn = (source: Batch, seed: number) => {
    assert.equal(source.id, "boss");
    assert.equal(seed, 0);

    return ["second", "first", "ordinary"];
  };

  const replay = simulate(scenario(duo, [boss]), standIn);
  assert.deepEqual(getBatch(replay).order, ["second", "first", "ordinary"]);
  assert.deepEqual(getBatch(simulate(scenario(duo, [{ ...boss, savedOrder }]), standIn)).issues, ["batch-order"]);
  assert.deepEqual(getBatch(simulate(scenario(duo, [{ ...boss, savedOrder: ["ordinary", "first", "second"] }]))).issues, ["batch-order"]);
});

test("Decision 6 permits disjoint and different-ledger awards while an earlier delivery waits", () => {
  const first = { ...batch("first", [main("pending", [alex, blair])]), actions: [give("pending", 600)] };
  const independent = batch("independent", [drop("disjoint", "prized", [click(casey, "main", 210), click(drew, "main", 211)])], 200);
  const ordinary = batch("ordinary", [drop("ordinary", "ordinary", [click(alex, "main", 310)])], 300);
  const dependent = batch("dependent", [drop("overlap", "prized", [click(alex, "main", 410)])], 400);

  const result = simulate(scenario(four, [first, independent, ordinary,
    { ...dependent, actions: [...dependent.actions, give("overlap", 650)] },
  ]));

  assert.deepEqual(getRaid(result).batches.map(({ copies }) => copies[0]?.status), ["delivered", "delivered", "delivered", "delivered"]);
  assert.deepEqual(getBatch(result, 3).attempts.map(({ result: outcome }) => outcome), ["out-of-order", "accepted"]);
});

test("Decision 6 lets a disjoint item of the same boss go ahead, and holds a later item that shares a claimant", () => {
  const boss = batch("boss", [main("held", [alex, blair], "ordinary"), main("disjoint", [casey, drew], "ordinary"), main("shared", [blair, casey], "ordinary")]);
  const open = { ...boss, actions: [give("disjoint", 140), give("shared", 141), give("held", 1240), give("shared", 1250)] };
  const replay = simulate(scenario(four, [open]));

  assert.deepEqual(getBatch(replay).order, ["held", "disjoint", "shared"]);
  assert.deepEqual(getBatch(replay).copies.map(({ status }) => status), ["delivered", "delivered", "delivered"]);
  assert.deepEqual(getBatch(replay).attempts.map(({ result: outcome }) => outcome), ["accepted", "out-of-order", "accepted", "accepted"]);
  assert.deepEqual(turns(rows(replay, "ordinary")).slice(-3), ["Alex", "Casey", "Blair"]);
});

test("Decision 6 does not hold a later award that shares a claimant only with a blocked item", () => {
  const first = { ...batch("first", [main("pending", [alex])]), actions: [] };
  const blocked = batch("blocked", [drop("blocked", "prized", [click(alex, "main", 210), click(blair, "main", 210)])], 200);
  const independent = batch("last", [drop("last", "prized", [click(blair, "main", 310)])], 300);
  const replay = simulate(scenario(duo, [first, blocked, independent]));

  assert.equal(getBatch(replay, 0).copies[0]?.status, "pending");
  assert.equal(getBatch(replay, 1).copies[0]?.status, "blocked");
  assert.equal(getBatch(replay, 2).copies[0]?.status, "delivered");
});

test("Decisions 5, 6 and 19 keep a prior raid pending until an officer resolves it", () => {
  const first = raid("first", duo.map(({ id }) => raider(id)), [{ ...batch("one", [main("carry", [alex, blair])]), actions: [] }]);
  const secondBoss = batch("second", [drop("overlap", "prized", [click(alex, "main", 8110)])], 8100);
  const roster = duo.map(({ id }) => raider(id, [8000, 15200]));

  const second = { ...raid("second", roster, [{ ...secondBoss, actions: [...secondBoss.actions, give("overlap", 8160)] }], [8000, 15200]),
    actions: [
      { kind: "undelivered", by: "lead", slotKey: "carry", at: 8150 },
      { kind: "dispose", by: "lead", slotKey: "carry", disposition: "bank", at: 8155 },
    ],
  } as const;

  const result = simulate({ ...scenario(duo, []), steps: [first, { ...boundary, at: 7500 }, second] });
  const snapshot = result.snapshots[0];

  assert.ok(snapshot?.status === "saved");
  assert.equal(snapshot.boundaryAt, 15200, "rule 19: the season change waits until the scheduled raid ends");
  assert.equal(getBatch(result).copies[0]?.status, "undelivered");
  assert.deepEqual(getBatch(result).dispositions, [{ slotKey: "carry", disposition: "bank" }]);
  assert.deepEqual(getBatch(result, 0, 1).attempts.map(({ result: outcome }) => outcome), ["out-of-order", "accepted"]);
  assert.deepEqual(balances(rows(result)), { Alex: zero, Blair: zero });
});

test("Decision 18 holds an unmapped item until an officer supplies its variant's season", () => {
  const one = { ...main("item", [alex, blair]), season: "unknown" };
  const two = { ...one, slotKey: "copy" };
  const boss = batch("boss", [one, two]);
  const later = batch("next", [{ ...one, slotKey: "next", claims: [click(alex, "main", 310), click(blair, "main", 311)] }], 300);

  const replay = simulate({ ...scenario(duo, [{ ...boss, actions: [
    give("item", 140), { kind: "map-season", by: "lead", slotKey: "item", season: "old", at: 145 }, give("item", 150), give("copy", 151),
  ] }, later]), seasons: [season("old"), season("other")], openSeason: "old" });

  const result = getBatch(replay);

  assert.deepEqual(result.initialPreview, [
    { slotKey: "item", status: "unresolved", reason: "item-season" }, { slotKey: "copy", status: "blocked" },
  ]);
  assert.deepEqual(result.attempts.map(({ result: outcome }) => outcome), ["out-of-order", "accepted", "accepted", "accepted"]);
  assert.deepEqual(winners(result.copies), [alex, blair]);
  assert.equal(getBatch(replay, 1).copies[0]?.status, "delivered");
  assert.deepEqual(balances(rows(replay)), { Alex: zero, Blair: zero });
});

function savedOrderAt(deliveries: readonly { readonly at: number; readonly raid: unknown }[], index: number): number {
  const delivery = deliveries[index];
  let at = delivery?.at ?? 0;

  for (const earlier of deliveries.slice(0, index)) {
    if (earlier.raid === delivery?.raid) at = Math.max(at, earlier.at);
  }

  return at;
}

function exactCompare(left: Credit, right: Credit): number {
  const difference = left[0] * right[1] - right[0] * left[1];

  return difference === 0n ? 0 : difference < 0n ? -1 : 1;
}

function priority(left: LedgerRow, right: LedgerRow): number {
  return exactCompare(right.credit, left.credit) || left.turn - right.turn;
}

function verifyRows(actual: readonly LedgerRow[], expected: readonly LedgerRow[], context: string): void {
  assert.deepEqual(actual.map(({ member, turn }) => [member, turn]), expected.map(({ member, turn }) => [member, turn]), context);

  for (const [index, row] of actual.entries()) {
    const expectedCredit = expected[index]?.credit;
    assert.ok(expectedCredit, context);
    assert.ok(row.credit[1] > 0n, context);
    assert.equal(exactCompare(row.credit, expectedCredit), 0, context);
  }
}

function active(intervals: readonly Interval[], at: number): boolean {
  return intervals.some(([from, to]) => from <= at && at < to);
}

function expectedAttendance(session: Raid, characters: readonly Raider[]): number {
  if (!session.scheduled) return 0;
  const [start, scheduledEnd] = session.scheduled;
  const end = Math.min(scheduledEnd, start + 7200, session.actual[1]);
  const times = new Set([start, end, session.actual[0]]);

  for (const { bench, group, online } of characters) {
    for (const [from, to] of [...bench, ...group, ...online]) {
      times.add(from);
      times.add(to);
    }
  }

  const edges = [...times].sort((a, b) => a - b);
  let seconds = 0;

  for (const [index, from] of edges.entries()) {
    const to = edges[index + 1];

    if (to === undefined || from < start || to > end) continue;

    if (characters.some(({ bench, group, online }) => active(bench, from) ||
      (from >= session.actual[0] && active(group, from) && active(online, from)))) seconds += to - from;
  }

  return seconds;
}

type Award = ReturnType<typeof decision>;

type Delivery = {
  readonly at: number;
  readonly award: Award;
  readonly batch: Batch;
  readonly drop: Drop;
  readonly raid: Raid;
  readonly qualified: ReadonlySet<string>;
};

function expectedGroup(delivery: Delivery, rows: Season, members: readonly Member[]) {
  const { raid, batch, drop, qualified } = delivery;
  const close = Math.min(batch.closedAt, batch.openedAt + 30);
  const eligible: { member: string; group: Award["group"]; ledger: Ledger; rank: number }[] = [];

  for (const member of members) {
    const player = raid.raiders.find((raider) => raider.member === member.id);
    const need = drop.needs.find((candidate) => candidate.member === member.id);

    if (member.joinedAt > close || !player || !need?.entitled || !active(player.group, batch.openedAt) || !active(player.group, delivery.at)) continue;

    const chosen = player.hasAddon
      ? drop.claims.filter((claim) => claim.member === member.id && claim.character === player.character &&
        claim.at >= batch.openedAt && claim.at < close && active(player.online, claim.at)).sort((a, b) => b.at - a.at)[0]
      : batch.actions.filter((action) => action.kind === "proxy" && action.slotKey === drop.slotKey &&
        action.member === member.id && action.at >= batch.openedAt && action.at < close).at(-1);

    const choice = chosen && "choice" in chosen ? chosen.choice : "pass";

    if (choice === "pass" || (chosen && member.joinedAt > chosen.at)) continue;

    if (batch.actions.some((action) => action.kind === "correction" && action.slotKey === drop.slotKey &&
      action.member === member.id && action.at < delivery.at)) continue;

    if (choice === "main" && (need.mainUpgradeFor?.spec !== player.approved.spec ||
      need.mainUpgradeFor.role !== player.approved.role)) continue;

    if (choice === "offspec" && !need.offspecUpgrade) continue;
    const category = categoryOf(drop);
    const ledger = choice === "main" ? category : "offspec";

    if (!rows.ledgers[ledger].some((row) => row.member === member.id)) continue;
    const rank = (choice === "main" ? 0 : 2) + Number(category === "prized" && !qualified.has(member.id));

    const group = category === "ordinary" ? choice : qualified.has(member.id)
      ? `qualified ${choice}` as const : `recruit ${choice}` as const;

    eligible.push({ member: member.id, group, ledger, rank });
  }

  const [first] = eligible.sort((left, right) => left.rank - right.rank);
  assert.ok(first, `No valid claim for ${drop.slotKey}`);

  return { group: first.group, ledger: first.ledger, members: eligible.flatMap((entry) => entry.rank === first.rank ? [entry.member] : []) };
}

const requiredAwards = [
  "near", "chain-1", "chain-2", "chain-3", "recruit-main", "recruit-offspec", "ordinary-offspec",
  "edits", "factual", "disjoint", "other-ledger", "overtime", "qualification", "legend",
];

function checkRaidInvariants(seed: number) {
  const input = generateScenario(seed);
  const before = structuredClone(input);
  const replay = simulate(input);
  const context = `seed ${seed}`;
  assert.deepEqual(input, before, `Changed inputs for ${context}`);
  assert.deepEqual(generateScenario(seed), before, `Changed generator for ${context}`);
  assert.deepEqual(simulate(before), replay, `Changed replay for ${context}`);
  const members = input.members.toSorted((left, right) => left.joinedAt - right.joinedAt || left.id.localeCompare(right.id));
  const history = new Map(members.map(({ id, creditedRaids }) => [id, new Set(creditedRaids)]));
  const deliveries: Delivery[] = [];
  const delivered = new Set<string>();
  let raidIndex = 0;

  for (const step of before.steps) {
    if (step.kind !== "raid") continue;
    const session = getRaid(replay, raidIndex++);
    assert.equal(session.id, step.id, context);
    const qualified = new Set(members.flatMap(({ id }) => (history.get(id)?.size ?? 0) >= 6 ? [id] : []));
    assert.deepEqual(session.qualified, [...qualified], `Qualification for ${step.id}, ${context}`);

    const attendance = [...new Set(step.raiders.map(({ member }) => member))].map((member) => {
      const seconds = expectedAttendance(step, step.raiders.filter((raider) => raider.member === member));
      const visits = history.get(member);

      if (step.completed && seconds >= 3600) visits?.add(step.id);

      return { member, seconds, credited: visits?.has(step.id) ?? false };
    });

    assert.deepEqual(session.attendance, attendance, `Attendance for ${step.id}, ${context}`);

    for (const boss of session.batches) {
      const source: Batch | undefined = step.batches.find(({ id }) => id === boss.id);
      assert.ok(source, context);

      for (const copy of boss.copies) {
        if (copy.status !== "delivered") continue;
        const { decision: award } = copy;
        const { slotKey } = award;
        const drop: Drop | undefined = source.drops.find((candidate) => candidate.slotKey === slotKey);
        assert.ok(drop, context);
        assert.ok(!delivered.has(slotKey), `Duplicate delivery of ${slotKey}, ${context}`);
        delivered.add(slotKey);

        const confirmations = boss.attempts.flatMap(({ action, result }) => result === "accepted" &&
          (action.kind === "give-selected" || action.kind === "given") && action.slotKey === slotKey ? [action] : []);

        assert.equal(confirmations.length, 1, `Delivery proof for ${slotKey}, ${context}`);
        const [confirmed] = confirmations;
        assert.ok(confirmed, context);

        if (confirmed.kind === "given") assert.equal(confirmed.to, award.winner, context);
        deliveries.push({ at: confirmed.at, award, batch: source, drop, raid: step, qualified });
      }
    }
  }

  assert.equal(replay.raids.length, raidIndex, context);
  assert.deepEqual(replay.history, [...history].map(([member, raids]) => ({ member, raids: [...raids] })), `History for ${context}`);

  for (const slot of requiredAwards) {
    assert.ok(delivered.has(slot), `Missing expected delivery for ${slot}, ${context}`);
  }

  const carriedSeed = before.steps.some((step) => step.kind === "raid" && (step.actions ?? []).some(({ kind }) => kind === "undelivered"));
  const oldItem = replay.raids.flatMap(({ batches }) => batches.flatMap(({ copies }) => copies)).find((copy) => ("decision" in copy ? copy.decision.slotKey : copy.slotKey) === "old-item");

  assert.equal(oldItem?.status, carriedSeed ? "delivered" : "conflict", `The old item, ${context}`);

  const books = new Map(before.seasons.map((source) => [source.id, source]));
  let openSeason = "old";

  function enrollUntil(at: number): void {
    const source = books.get(openSeason);
    assert.ok(source, context);
    const accounts = { ...source.ledgers };

    for (const ledger of ledgers) {
      const rows = [...accounts[ledger]];
      let next = Math.max(0, ...rows.map(({ turn }) => turn)) + 1;

      for (const { id: member, joinedAt } of members) {
        if (joinedAt <= at && !rows.some((row) => row.member === member)) rows.push({ member, credit: zero, turn: next++ });
      }

      accounts[ledger] = rows;
    }

    books.set(source.id, { ...source, ledgers: accounts });
  }

  const transitions = before.steps.flatMap((step) => step.kind === "transition" ? [step] : []);
  const boundary = carriedSeed ? 15200 : 7600;
  assert.deepEqual(replay.snapshots.map(({ transition }) => transition), transitions, context);

  const enrollments = before.steps.flatMap((step) => step.kind === "raid" && step.scheduled
    ? [{ kind: "enroll" as const, at: step.actual[0], until: step.scheduled[0] }, { kind: "enroll" as const, at: step.actual[1], until: step.actual[1] }] : []);

  const entries = [
    ...transitions.map((step, index) => ({ kind: "transition" as const, at: index === 0 ? boundary : step.at, step, index })),
    ...deliveries.map((delivery, index) => ({ kind: "delivery" as const, at: savedOrderAt(deliveries, index), delivery })),
    ...enrollments,
  ].sort((left, right) => left.at - right.at);

  for (const entry of entries) {
    if (entry.kind === "enroll") {
      enrollUntil(entry.until);
      continue;
    }

    if (entry.kind === "transition") {
      enrollUntil(entry.at);
      const { step, index } = entry;
      const snapshot = replay.snapshots[index];
      const label = `Snapshot ${step.version}, ${context}`;

      if (step.at > 15200 && !carriedSeed) {
        assert.equal(snapshot?.status, "incident", label);
        continue;
      }

      assert.ok(snapshot?.status === "saved", label);
      assert.equal(snapshot.boundaryAt, boundary, label);
      const source = step.correctedClosing ?? books.get(step.from);
      assert.ok(source, label);
      const target = season(step.to);
      assert.equal(snapshot.source.id, source.id, label);
      assert.equal(snapshot.target.id, target.id, label);

      for (const ledger of ledgers) {
        verifyRows(snapshot.source.ledgers[ledger], source.ledgers[ledger], label);
        target.ledgers[ledger] = source.ledgers[ledger].toSorted(priority).map(({ member }, index) =>
          ({ member, credit: zero, turn: index + 1 }));
        verifyRows(snapshot.target.ledgers[ledger], target.ledgers[ledger], label);
      }

      books.set(step.to, target);
      openSeason = step.to;
      continue;
    }

    const { delivery } = entry;
    const { award, drop } = delivery;
    const label = `${drop.slotKey}, ${context}`;
    const current = books.get(drop.season);
    assert.ok(current, label);
    const expected = expectedGroup(delivery, current, members);
    assert.equal(award.season, current.id, `Wrong season for ${label}`);
    assert.equal(award.group, expected.group, `Wrong group for ${label}`);
    assert.equal(award.ledger, expected.ledger, `Wrong ledger for ${label}`);
    const ladder = current.ledgers[expected.ledger];
    const selected = ladder.filter(({ member }) => expected.members.includes(member)).toSorted(priority);
    const [winner] = selected;
    assert.ok(winner, label);
    assert.deepEqual(award.selected, selected.map(({ member }) => member), `Wrong claimants for ${label}`);
    assert.equal(award.winner, winner.member, `Wrong winner for ${label}`);
    verifyRows(award.changes.map(({ before }) => before), selected, `Before rows for ${label}`);
    const shares = BigInt(selected.length);
    const back = Math.max(...ladder.map(({ turn }) => turn)) + 1;

    const updated = selected.map(({ member, credit: [numerator, denominator], turn }): LedgerRow => {
      const won = member === winner.member;

      return {
        member, credit: [numerator * shares + denominator * (won ? 1n - shares : 1n), denominator * shares],
        turn: won && shares > 1n ? back : turn,
      };
    });

    verifyRows(award.changes.map(({ after }) => after), updated, `After rows for ${label}`);
    books.set(current.id, { ...current, ledgers: { ...current.ledgers, [expected.ledger]:
      ladder.map((row) => updated.find(({ member }) => member === row.member) ?? row),
    } });
  }

  enrollUntil(15200);
  assert.deepEqual(replay.seasons.map(({ id }) => id), [...books.keys()], context);

  for (const [id, expected] of books) {
    for (const ledger of ledgers) {
      verifyRows(rows(replay, ledger, id), expected.ledgers[ledger], `Final ${id} ${ledger} ledger for ${context}`);
    }
  }

  return generatedCoverage(input, replay);
}

function generatedCoverage(input: Scenario, replay: Replay) {
  const [first, , , last] = input.steps;
  assert.ok(first?.kind === "raid");
  const initial = getRaid(replay);
  const next = getRaid(replay, 1);
  const attempts = initial.batches.flatMap(({ attempts }) => attempts);
  const report = (id: string) => initial.batches.find((boss) => boss.id === id);
  const dropped = initial.batches.flatMap(({ copies }) => copies);
  const awarded = (slot: string) => decision(dropped.find((copy) => "decision" in copy && copy.decision.slotKey === slot));
  const entries = report("edits")?.claims[0];
  const excludes = new Set(entries?.excluded.map(({ reason }) => reason));
  const held = report("delivery");
  const blocked = report("dependent");
  const prior = replay.snapshots[0];
  assert.deepEqual(report("unclaimed")?.copies.map(({ status }) => status), ["unclaimed", "unclaimed"]);
  assert.equal(awarded("factual").winner, "Jules");

  const offlineReplay = held?.attempts.some(({ result }) => result === "offline") &&
    held.claims[0]?.excluded.some(({ reason }) => reason === "offline-at-raid-end");

  const second = input.steps.find((step) => step.kind === "raid" && step.id === "second");
  const nextAward = decision(next.batches[0]?.copies[0]);

  return {
    "recruit main": awarded("recruit-main").group === "recruit main",
    "recruit offspec": awarded("recruit-offspec").group === "recruit offspec",
    "ordinary offspec": awarded("ordinary-offspec").group === "offspec",
    "contested fractional chain": [1, 2, 3].every((index) => awarded(`chain-${index}`).changes.length > 1) &&
      [1, 2, 3].some((index) => awarded(`chain-${index}`).changes.some(({ after }) => after.credit[1] > 2n)),
    "exact near tie": awarded("near").changes.some(({ before }) => exactCompare(before.credit, [23n, 70n]) === 0) &&
      awarded("near").winner === alex,
    "claim edit": entries?.entries.some(({ member, choice, at }) => member === alex && choice === "offspec" && at === 515),
    "late click": excludes.has("outside-claim-window"),
    "factual pass": report("factual")?.claims[0]?.entries.some(({ source }) => source === "correction"),
    "all-pass and unanswered": report("unclaimed")?.copies.every(({ status }) => status === "unclaimed"),
    "no-addon with proxy": entries?.entries.some(({ source }) => source === "lm_proxy"),
    "proxy back to pass": entries?.entries.some(({ source, choice }) => source === "lm_proxy" && choice === "pass"),
    "late proxy refused": attempts.some(({ action, result }) => action.kind === "proxy" && action.at === 531 && result === "invalid-proxy"),
    "several specs": new Set(first.raiders.map(({ approved }) => approved.spec)).size >= 3,
    "approved alt and swap": first.raiders.some(({ character }) => character === "Approved-A") &&
      second?.kind === "raid" && second.raiders.some(({ character }) => character === "Approved-B") &&
      (next.batches[0]?.copies[1]?.status === "delivered" && next.batches[0].copies[1].decision.selected.includes("Swap")) && excludes.has("wrong-character"),
    "non-entitled claim": excludes.has("not-entitled"),
    "guest claim": excludes.has("guest"),
    "failed delivery": attempts.some(({ result }) => result === "failed-delivery"),
    "wrong recipient": (held?.incidents.length ?? 0) > 0,
    "out-of-order trade": report("chain")?.attempts.some(({ result }) => result === "out-of-order"),
    override: attempts.some(({ result }) => result === "preference"),
    handoff: initial.writer === "stand-in",
    "departure and rejoin": held?.claims[0]?.excluded.some(({ reason }) => reason === "recipient-left") && held?.copies[0]?.status === "delivered",
    "offline through raid end": offlineReplay,
    "bench overlap": initial.attendance.some(({ member, seconds }) => member === "Dana" && seconds === 3700 - first.actual[0]),
    "bench before a late start": first.actual[0] > 0 && initial.attendance.some(({ member, seconds }) => member === "Standby" && seconds === 3600),
    "qualification in a later contest": !initial.qualified.includes("Dana") && next.qualified.includes("Dana") &&
      nextAward.group === "qualified main" && nextAward.selected.includes("Dana"),
    "same-boss held then disjoint": held?.order[0] === "held" && held.order[1]?.startsWith("later-") === true &&
      held.attempts[0]?.action.kind === "give-selected" && held.attempts[0].action.slotKey === held.order[1] && held.attempts[0].result === "accepted" &&
      held.copies[1]?.status === "delivered",
    "blocked with a later boss": blocked?.initialPreview[0]?.status === "blocked" && report("independent")?.copies[0]?.status === "delivered",
    "pending from a prior raid": prior?.status === "saved" && prior.boundaryAt > prior.transition.at,
    "snapshot correction saved": replay.snapshots[1]?.status === "saved",
    "snapshot correction refused": last?.kind === "transition" && replay.snapshots[1]?.status === "incident",
    "old-season drop after transition": next.batches[0]?.copies[1]?.status === "conflict" || decision(next.batches[0]?.copies[1]).season === "old",
    "non-empty starting ledger": (input.seasons[0]?.ledgers.prized.length ?? 0) > 0,
    "duplicate upload": first.batches.some(({ id }) => id === "upload") && report("upload") === undefined,
  };
}

const scenarioCount = Number(process.env.LOOT_SIM_RAIDS ?? "500");

test(`Generated raids preserve policy invariants (${scenarioCount} seeds)`, (t) => {
  assert.ok(Number.isSafeInteger(scenarioCount) && scenarioCount > 0, "LOOT_SIM_RAIDS must be a positive integer.");
  assert.notDeepEqual(generateScenario(0).steps, generateScenario(1).steps);
  const totals = new Map<string, number>();

  for (let seed = 0; seed < scenarioCount; seed += 1) {
    try {
      for (const [name, covered] of Object.entries(checkRaidInvariants(seed))) {
        totals.set(name, (totals.get(name) ?? 0) + Number(Boolean(covered)));
      }
    } catch (cause) {
      throw new Error(`Raid invariant failed for seed ${seed}.`, { cause });
    }
  }

  for (const [name, count] of totals) {
    if (scenarioCount >= 12) assert.ok(count > 0, `No generated case covered ${name}`);
    t.diagnostic(`${name}: ${count}/${scenarioCount}`);
  }
});

test("Decision 20 saves a reproducible initial draw and inherits a later ladder", () => {
  const firstDraw = { season: "old", seed: "fixed", roster: [blair, alex, casey, drew] };
  const opening = firstSeason(firstDraw);

  assert.deepEqual(turns(opening.ledgers.ordinary), [blair, drew, alex, casey]);
  assert.deepEqual(firstSeason({ ...firstDraw, roster: firstDraw.roster.toReversed() }), opening);

  const result = simulate({ id: "draw", members: four, seasons: [], firstDraw,
    steps: [raid("first", four.map(({ id }) => raider(id)), []),
      { kind: "transition", at: 7300, from: "old", to: "new", version: 1 }],
  });

  assert.deepEqual(result.seasons, [opening, { ...opening, id: "new" }]);
});

test("Decision 21 changes a later need only with a factual pass", () => {
  const [first, second] = consecutive([main("set", [alex]), main("other", [alex, blair])]);
  assert.ok(first && second);
  const input = scenario(duo, [first, second]);
  assert.deepEqual(winners(getBatch(simulate(input), 1).copies), [alex]);

  const corrected = { ...second, actions: [{ kind: "correction", by: "lead", slotKey: "other",
    at: 195, member: alex, reason: "breaks-set-bonus", revision: 1 } as const, ...second.actions] };

  assert.deepEqual(winners(getBatch(simulate(scenario(duo, [first, corrected])), 1).copies), [blair]);
});

test("Decision 23 records a factual correction after delivery without changing the award", () => {
  const boss = batch("boss", [main("drop", [alex, blair])]);

  const action = { kind: "correction", by: "lead", slotKey: "drop", at: 150, member: alex,
    reason: "already-owned", revision: 1 } as const;

  const input = scenario(duo, [boss]);
  const original = simulate(input);
  const corrected = simulate(scenario(duo, [{ ...boss, actions: [...boss.actions, action, action] }]));
  const result = getBatch(corrected);
  const award = decision(getBatch(original).copies[0]);

  assert.deepEqual(corrected.seasons, original.seasons);
  assert.deepEqual(result.copies, getBatch(original).copies);
  assert.deepEqual(result.attempts.map(({ result: outcome }) => outcome), ["accepted", "correction-incident", "duplicate"]);
  assert.deepEqual(result.incidents, [{ kind: "correction-after-delivery", slotKey: "drop", itemId: boss.drops[0]?.itemId, award,
    from: alex, to: alex, member: alex, reason: "already-owned", by: "lead", at: 150, resolution: null }]);
});

test("Decision 24 keeps unacknowledged events and keeps acknowledged events for 30 days", () => {
  const pending = { id: "pending", acknowledgedAt: undefined };
  const expired = { id: "expired", acknowledgedAt: 200 };
  const recent = { id: "recent", acknowledgedAt: 201 };

  assert.deepEqual(retainedEvents([pending, expired, recent], 200 + 30 * 86400), [pending, recent]);
});

test("Decision 1 uses the published unsigned FNV-1a vectors and prize order", () => {
  const slot = "Creature-0-4372-409-11502-0000:";
  assert.equal(batchKey(""), 2166136261n);
  assert.equal(batchKey("a"), 3826002220n);
  assert.equal(batchKey(`1:57:Ragnaros:${slot}1`), 3892959406n);
  assert.equal(batchKey(`1:57:Ragnaros:${slot}2`), 3876181787n);
  assert.equal(batchKey(`1:57:Ragnaros:${slot}3`), 3859404168n);
  const boss = batch("Ragnaros", [main(`${slot}1`, [alex]), main(`${slot}2`, [alex], "ordinary"), main(`${slot}3`, [alex])]);
  assert.deepEqual(policyBatchOrder(boss, 1, 57), [`${slot}3`, `${slot}1`, `${slot}2`]);
});

test("Rules 31 and 32: a Legendary drop is prized when it is not on the list, and an Epic drop that is not on it is ordinary", () => {
  const legend = { ...main("legend", [alex, blair], "ordinary"), quality: 5 };
  const epic = { ...main("epic", [alex, blair], "ordinary"), quality: 4 };
  const result = getBatch(simulate(scenario(duo, [batch("boss", [legend, epic])])));

  assert.deepEqual(result.order, ["legend", "epic"], "the Legendary comes first, with the prized items");
  assert.deepEqual(result.copies.map((copy) => decision(copy).ledger), ["prized", "ordinary"]);
  assert.deepEqual(result.copies.map((copy) => decision(copy).group), ["qualified main", "main"]);
});

test("Rule 32: an assigned Legendary needs no claims, changes no ledger, and is held for a member who is not in the group", () => {
  const legend = { ...main("legend", [alex, blair], "ordinary"), quality: 5 };
  const gift = { ...drop("gift", "ordinary", []), quality: 5, assigned: alex };
  const keep = { ...drop("keep", "ordinary", []), quality: 5, assigned: blair };
  const boss = batch("boss", [legend, gift, keep]);
  const replay = simulate({ ...scenario(duo, [boss]), steps: [raid("example", [raider(alex)], [boss])] });
  const result = getBatch(replay);

  assert.deepEqual(result.order, ["legend"], "an assigned item is outside the saved order");
  assert.deepEqual(result.assigned, [
    { slotKey: "gift", itemId: gift.itemId, member: alex, held: false, delivered: true, wrongRecipient: false },
    { slotKey: "keep", itemId: keep.itemId, member: blair, held: true, delivered: false, wrongRecipient: false },
  ]);
  assert.deepEqual(result.attempts.filter(({ action }) => action.kind === "given").map(({ result: outcome }) => outcome), ["accepted", "recipient-left"], "a member who is not in the group yet gets nothing");
  assert.deepEqual(balances(rows(replay, "prized")), { Alex: zero, Blair: zero }, "a lone claimant changes no credit");
  assert.deepEqual(turns(rows(replay, "prized")), [alex, blair]);
});

test("Rule 32: a held assignment is delivered when the writer gives it after the member joined, and the absence stays on record", () => {
  const keep = { ...drop("keep", "ordinary", []), quality: 5, assigned: blair };
  const boss = { ...batch("boss", [keep]), actions: [{ kind: "given", by: "lead", slotKey: "keep", to: blair, at: 300 } as const] };
  const interval: [number, number] = [200, 7200];
  const joined = { ...raider(blair), group: [interval], online: [interval] };
  const replay = simulate({ ...scenario(duo, [boss]), steps: [raid("example", [raider(alex), joined], [boss])] });

  assert.deepEqual(getBatch(replay).assigned, [{ slotKey: "keep", itemId: keep.itemId, member: blair, held: true, delivered: true, wrongRecipient: false }]);
  assert.deepEqual(getBatch(replay).attempts.map(({ result: outcome }) => outcome), ["accepted"]);
  assert.deepEqual(balances(rows(replay, "prized")), { Alex: zero, Blair: zero }, "no credit changes");
  assert.deepEqual(turns(rows(replay, "prized")), [alex, blair], "no turn changes");
});

test("Rule 32: a second copy of the assigned item is a normal prized drop, and an assigned item given to another member is a wrong recipient", () => {
  const gift = { ...drop("gift", "ordinary", []), quality: 5, assigned: alex };
  const wrong = { ...batch("boss", [gift]), actions: [{ kind: "given", by: "lead", slotKey: "gift", to: blair, at: 140 } as const] };
  const replay = simulate(scenario(duo, [wrong]));

  assert.deepEqual(getBatch(replay).attempts.map(({ result: outcome }) => outcome), ["wrong-recipient"]);
  assert.deepEqual(getBatch(replay).assigned.map(({ delivered }) => delivered), [false]);
});

test("Rule 8 and 32: an assigned item that is given to another player while its member is absent is a wrong delivery with an incident, not a hold", () => {
  const keep = { ...drop("keep", "ordinary", []), quality: 5, assigned: blair };
  const boss = { ...batch("boss", [keep]), actions: [{ kind: "given", by: "lead", slotKey: "keep", to: alex, at: 140 } as const] };
  const interval: [number, number] = [200, 7200];
  const replay = simulate({ ...scenario(duo, [boss]), steps: [raid("example", [raider(alex), { ...raider(blair), group: [interval], online: [interval] }], [boss])] });

  assert.deepEqual(getBatch(replay).attempts.map(({ result: outcome }) => outcome), ["wrong-recipient"]);
  assert.deepEqual(getBatch(replay).assigned.map(({ held, wrongRecipient }) => [held, wrongRecipient]), [[true, true]]);
  assert.equal(getBatch(replay).incidents.length, 1);
});
