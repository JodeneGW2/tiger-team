import { batch, click, drop, edgeCases, guildMember, raid, raider, season } from "./generator.ts";
import { policyBatchOrder, type Raid, type Scenario } from "./oracle.ts";

const one = guildMember("Alex");

const two = guildMember("Blair");

const dropOne = drop("one", "prized", [click("Alex"), click("Blair")]);

const base = { members: [one, two], seasons: [season("old")] };

const roster = [raider("Alex"), raider("Blair"), raider("stand-in")];

const plain = batch("First boss", [dropOne]);

const later = batch("Second boss", [drop("two", "ordinary", [click("Blair", "main", 210)])], 200);

const both = { ...later, drops: [drop("two", "prized", [click("Alex", "main", 210), click("Blair", "main", 210)])] };

const copy = (slotKey: string) => ({ ...dropOne, slotKey, multiSlot: true });

const extra: readonly Scenario[] = [
  { ...base, id: "optional free roll", steps: [{ ...raid("raid", roster, [plain]), scheduled: null }] },
  { ...base, id: "correction after delivery", steps: [raid("raid", roster, [{ ...plain, actions: [
    ...plain.actions, { kind: "correction", by: "lead", at: 150, slotKey: "one", member: "Alex", revision: 1, reason: "already-owned" },
  ] }])] },
  { ...base, id: "correction refers to the first physical copy", steps: [raid("raid", roster, [{
    ...batch("First boss", [copy("one"), copy("two")]),
    drops: [copy("one"), copy("two")].map((item) => ({ ...item, claims: [click("Alex")] })),
    actions: [
      { kind: "give-selected", by: "lead", at: 140, slotKey: "one" },
      { kind: "give-selected", by: "lead", at: 141, slotKey: "two" },
      { kind: "correction", by: "lead", at: 150, slotKey: "one", member: "Alex", revision: 1, reason: "already-owned" },
    ],
  }])] },
  { ...base, id: "wrong delivery after confirmation", steps: [raid("raid", roster, [{ ...plain, actions: [
    ...plain.actions, { kind: "given", by: "lead", at: 150, slotKey: "one", to: "Blair" },
  ] }])] },
  { ...base, id: "contradictory delivery after D1 settlement", steps: [raid("raid", roster, [{ ...plain, actions: [
    ...plain.actions, { kind: "given", by: "lead", at: 150, slotKey: "one", to: "Blair" },
  ] }])] },
  { ...base, id: "wrong delivery and undelivered mark", steps: [raid("raid", roster, [{ ...plain, actions: [
    { kind: "given", by: "lead", at: 140, slotKey: "one", to: "Blair" },
    { kind: "undelivered", by: "lead", at: 145, slotKey: "one" },
  ] }])] },
  { ...base, id: "wrong first delivery", steps: [raid("raid", roster, [{ ...plain, actions: [
    { kind: "given", by: "lead", at: 140, slotKey: "one", to: "Blair" },
  ] }])] },
  { ...base, id: "delivery after the first hour past the scheduled end", steps: [{ ...raid("raid", [raider("Alex", [0, 14400]), raider("Blair", [0, 14400]), raider("stand-in", [0, 14400])], [{
    ...plain, actions: [{ kind: "given", by: "lead", at: 11000, slotKey: "one", to: "Alex" }],
  }], [0, 14400]), scheduled: [0, 7200] }] },
  { ...base, id: "late delivery with a corrected award for a later item", members: [one, two, guildMember("Cara"), guildMember("Dana")],
    steps: [{ ...raid("raid", [raider("Alex", [0, 14400]), raider("Blair", [0, 14400]), raider("stand-in", [0, 14400]), raider("Cara", [0, 14400]), raider("Dana", [0, 14400])], [
      { ...batch("First boss", [drop("held", "ordinary", [click("Alex"), click("Blair")])]),
        actions: [{ kind: "given", by: "lead", at: 11400, slotKey: "held", to: "Alex" }] },
      batch("Second boss", [drop("disjoint", "ordinary", [click("Cara", "main", 210), click("Dana", "main", 210)])], 200),
    ], [0, 14400]), scheduled: [0, 7200] }] },
  { ...base, id: "third multi-slot copy", steps: [raid("raid", roster, [batch("First boss", [dropOne, copy("two"), copy("three")])])] },
  { ...base, id: "held item delivered after a disjoint item", members: [one, two, guildMember("Cara"), guildMember("Dana")],
    steps: [raid("raid", [...roster, raider("Cara"), raider("Dana")], [
      { ...batch("First boss", [drop("held", "ordinary", [click("Alex"), click("Blair")])]),
        actions: [{ kind: "given", by: "lead", at: 1240, slotKey: "held", to: "Alex" }] },
      batch("Second boss", [drop("disjoint", "ordinary", [click("Cara", "main", 210), click("Dana", "main", 210)])], 200),
    ])] },
  { ...base, id: "held item delivered after a disjoint item of the same boss", members: [one, two, guildMember("Cara"), guildMember("Dana")],
    steps: [raid("raid", [...roster, raider("Cara"), raider("Dana")], [{
      ...batch("First boss", [drop("held", "ordinary", [click("Alex"), click("Blair")]), drop("disjoint", "ordinary", [click("Cara"), click("Dana")])]),
      actions: [
        { kind: "given", by: "lead", at: 140, slotKey: "disjoint", to: "Cara" },
        { kind: "given", by: "lead", at: 1240, slotKey: "held", to: "Alex" },
      ] }])] },
  { ...base, id: "pending and later independent boss", steps: [raid("raid", roster, [{ ...plain, actions: [] }, later])] },
  { ...base, id: "factual pass for a different item", steps: [raid("raid", roster, [plain, { ...both, actions: [
    { kind: "correction", by: "lead", at: 235, slotKey: "two", member: "Blair", revision: 1, reason: "breaks-set-bonus" }, ...both.actions,
  ] }])] },
  { ...base, id: "officer is offline at handoff", steps: [raid("raid", [
    ...roster.slice(0, 2), { ...raider("stand-in"), online: [[0, 120]] },
  ], [{ ...plain, actions: [{ kind: "handoff", from: "lead", to: "stand-in", at: 135, method: "officer" }, ...plain.actions] }])] },
  { ...base, id: "late member changes the turns", members: [one, two, guildMember("Late", 0, 200)],
    steps: [raid("raid", roster, [both])] },
  { ...base, id: "late member claims", members: [one, two, guildMember("Late", 0, 50)],
    steps: [raid("raid", [...roster, raider("Late")], [
      { ...plain, drops: [drop("one", "prized", [click("Alex"), click("Blair"), click("Late")])] }, later,
    ])] },
  { ...base, id: "winner leaves before delivery", steps: [raid("raid", [{ ...raider("Alex"), group: [[0, 135], [160, 7200]] },
    raider("Blair"), raider("stand-in")], [plain])] },
  { ...base, id: "unavailable at raid end", steps: [raid("raid", [{ ...raider("Alex"), online: [[0, 120]] },
    raider("Blair"), raider("stand-in")], [{ ...plain, actions: [] }])] },
  { ...base, id: "one second below attendance minimum", steps: [raid("raid", [
    { ...raider("Alex"), online: [[0, 3599]] }, raider("Blair"), raider("stand-in"),
  ], [plain])] },
  { ...base, id: "missing variant season", steps: [raid("raid", roster, [{ ...plain,
    drops: [{ ...dropOne, season: "unmapped" }], actions: [],
  }])] },
  { ...base, id: "closed-season item delivered", steps: [raid("raid", roster, [{ ...plain,
    drops: [{ ...dropOne, season: "old" }], actions: [{ kind: "given", by: "lead", at: 140, slotKey: "one", to: "Alex" }],
  }])] },
  { ...base, id: "turn mismatch", steps: [raid("raid", roster, [{ ...plain, actions: [
    { kind: "given", by: "lead", at: 140, slotKey: "one", to: "Alex", checkpointTurn: 30 },
  ] }])] },
];

function handPack(session: Raid, raidId: number): Raid {
  let ledgerRevision = 1;

  while (session.batches.some((boss) => policyBatchOrder(boss, raidId, ledgerRevision).join("|") !== boss.savedOrder?.join("|"))) {
    if (ledgerRevision >= 1_000_000) throw new Error(`No order for ${session.id}.`);
    ledgerRevision += 1;
  }

  return { ...session, package: { raidId, ledgerRevision } };
}

export const handCases: readonly Scenario[] = [...edgeCases, ...extra].map((scenario) => ({
  ...scenario, steps: scenario.steps.map((step, index) => step.kind === "raid" ? handPack(step, index + 1) : step),
}));

export function withOfficers(scenario: Scenario): Scenario {
  const ids = new Set(scenario.members.map(({ id }) => id));

  const added = [...new Set(scenario.steps.flatMap((step) => step.kind === "raid" ? step.officers : []))]
    .filter((id) => !ids.has(id));

  return {
    ...scenario,
    members: [...scenario.members, ...added.map((id, index) => guildMember(id, 6, -200 + index))],
    steps: scenario.steps.map((step) => step.kind !== "raid" || step.raiders.some(({ member }) => member === step.writer) ? step
      : { ...step, raiders: [...step.raiders, raider(step.writer, step.actual)] }),
  };
}
