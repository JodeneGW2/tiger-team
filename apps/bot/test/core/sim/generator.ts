import { categoryOf, isAssigned, policyBatchOrder } from "./oracle.ts";
import type { Action, Batch, Claim, Drop, Interval, LedgerRow, Member, Need, Raid, Raider, Role, Scenario, Season } from "./oracle.ts";
import { epoch } from "./replay.ts";
import * as Match from "effect/Match";

export function randomUint32(seed: number): () => number {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let bits = Math.imul(state ^ (state >>> 15), state | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);

    return (bits ^ (bits >>> 14)) >>> 0;
  };
}

export type SeasonNight = {
  readonly id: number;
  readonly crew: "onyx" | "amber";
  readonly kind: "regular" | "optional" | "cancelled";
  readonly window: Interval;
};

export function seasonCalendar(): SeasonNight[] {
  const wednesday = Date.parse("2026-12-10T02:00:00Z") / 1000 - epoch;

  return Array.from({ length: 17 }, (_, index) => {
    const start = wednesday + (Math.floor(index / 2) * 7 + index % 2 * 4) * 86_400;

    return {
      id: index + 1, crew: index % 2 === 0 ? "onyx" : "amber",
      kind: index === 2 || index === 10 ? "optional" : index === 4 ? "cancelled" : "regular",
      window: [start, start + 7200],
    };
  });
}

export function seasonRoster(calendar: readonly SeasonNight[]): Member[] {
  const late = calendar[3];
  const newMember = calendar[5];

  if (!late || !newMember) throw new Error("The calendar needs six raids.");

  return Array.from({ length: 36 }, (_, index) => {
    const id = `Guild${String(index + 1).padStart(2, "0")}`;

    const joined = Match.value(index).pipe(
      Match.when(35, () => late.window[0] + 1800),
      Match.when(34, () => newMember.window[1] + 86_400),
      Match.orElse(() => -1000 + index),
    );

    return guildMember(id, 0, joined);
  });
}

export function seasonClaimants(next: () => number, members: readonly string[], count: number): string[] {
  return members.map((member) => ({ member, key: next() })).sort((left, right) => left.key - right.key)
    .slice(0, count).map(({ member }) => member);
}

export const approvedRole: Role = { spec: "frost", role: "dps" };

export function guildMember(id: string, credited = 6, joinedAt = -1000): Member {
  return { id, joinedAt, creditedRaids: Array.from({ length: credited }, (_, index) => `prior-${index}`) };
}

export function raider(member: string, interval: Interval = [0, 7200]): Raider {
  return { member, character: member, approved: approvedRole, hasAddon: true, group: [interval], online: [interval], bench: [] };
}

export function season(id: string, rows: readonly LedgerRow[] = []): Season {
  return { id, ledgers: { ordinary: rows, prized: rows, offspec: rows } };
}

export function click(member: string, choice: Claim["choice"] = "main", at = 110): Claim {
  return { member, character: member, choice, at };
}

export function drop(slotKey: string, category: Drop["category"], claims: readonly Claim[]): Drop {
  const needs = [...new Set(claims.map(({ member }) => member))].map((member) => ({
    member, entitled: true, mainUpgradeFor: approvedRole, offspecUpgrade: true,
  }));

  let itemId = 0;

  for (const character of slotKey) itemId = Math.imul(itemId, 31) + character.charCodeAt(0);

  return { slotKey, itemId: itemId >>> 0, category, season: "old", multiSlot: false, claims, needs };
}

export function give(slotKey: string, at = 140, by = "lead"): Action {
  return { kind: "give-selected", slotKey, at, by };
}

export function assignedGives(drops: readonly Drop[], at: number, by = "lead"): readonly Action[] {
  return Array.from(drops.filter(isAssigned), (drop, index) => ({ kind: "given" as const, by, slotKey: drop.slotKey, to: drop.assigned ?? "", at: at + index }));
}

export function batch(id: string, drops: readonly Drop[], openedAt = 100): Batch {
  const claimed = drops.filter((drop) => !isAssigned(drop));
  const order = [...claimed.filter((drop) => categoryOf(drop) === "prized"), ...claimed.filter((drop) => categoryOf(drop) === "ordinary")];
  const closedAt = openedAt + 30;

  return { id, drops, openedAt, closedAt, savedOrder: order.map(({ slotKey }) => slotKey),
    actions: [...order.map(({ slotKey }, index) => give(slotKey, closedAt + 10 + index)), ...assignedGives(drops, closedAt + 10 + order.length)],
  };
}

export function raid(id: string, raiders: readonly Raider[], batches: readonly Batch[], actual: Interval = [0, 7200]): Raid {
  return { kind: "raid", id, sessionSeed: 0, checkpoint: `${id}-start`, scheduled: actual, actual,
    completed: true, writer: "lead", officers: ["lead", "stand-in"], raiders, batches,
  };
}

function need(member: string, roster: readonly Raider[]): Need {
  return { member, entitled: member !== "Barred", mainUpgradeFor: roster.find((player) => player.member === member)?.approved ?? null,
    offspecUpgrade: true,
  };
}

function atBoss(slot: string, category: Drop["category"], openedAt: number, roster: readonly Raider[],
  main: readonly string[], offspec: readonly string[] = []): Drop {
  const claims = [...main.map((member) => click(member, "main", openedAt + 10)),
    ...offspec.map((member) => click(member, "offspec", openedAt + 12)),
  ].map((claim) => ({ ...claim, character: roster.find(({ member }) => member === claim.member)?.character ?? claim.character }));

  return { ...drop(slot, category, claims), needs: claims.map(({ member }) => need(member, roster)) };
}

function startingRows(members: readonly Member[], seed: number): LedgerRow[] {
  if (seed % 2 !== 0) return [];

  const turns = ["Blair", "Alex", ...members.flatMap(({ id, joinedAt }) =>
    joinedAt < 0 && id !== "Alex" && id !== "Blair" ? [id] : [],
  )];

  return turns.map((member, index) => ({ member, turn: index + 1,
    credit: Match.value(member).pipe(
      Match.withReturnType<LedgerRow["credit"]>(),
      Match.when("Alex", () => [1n, 3n]),
      Match.when("Blair", () => [23n, 70n]),
      Match.orElse(() => [0n, 1n]),
    ),
  }));
}

function deliveryCase(seed: number, roster: readonly Raider[], extra: readonly string[], ledgerRevision: number): Batch {
  const item = atBoss("held", "prized", 900, roster, ["HoldA", "HoldB"]);
  let number = 0;

  const items = () => [item, atBoss(`later-${number}`, "prized", 900, roster, extra.slice(0, 2))];

  while (policyBatchOrder(batch("delivery", items(), 900), 1, ledgerRevision)[0] !== "held") number += 1;
  const boss = batch("delivery", items(), 900);
  const later = give(`later-${number}`, 932);
  const order = policyBatchOrder(boss, 1, ledgerRevision);

  switch (seed % 6) {
    case 0:
      return { ...boss, savedOrder: order, actions: [later,
        { kind: "given", by: "lead", slotKey: "held", to: "HoldB", at: 940 }, give("held", 945),
        { kind: "undelivered", by: "lead", slotKey: "held", at: 1250 },
      ] };
    case 1:
      return { ...boss, savedOrder: order, actions: [later, give("held", 940)] };
    case 2:
      return { ...boss, savedOrder: order, actions: [later, give("held", 940), give("held", 1240)] };
    case 3:
      return { ...boss, savedOrder: order, actions: [later, { kind: "failed-delivery", by: "lead", slotKey: "held", at: 940 }, give("held", 1240)] };
    case 4:
      return { ...boss, savedOrder: order, actions: [later] };
    default:
      return { ...boss, savedOrder: order, actions: [later,
        { kind: "handoff", from: "lead", to: "stand-in", method: "master-looter-change", at: 935 },
        give("held", 940), give("held", 945, "stand-in"),
      ] };
  }
}

function withPolicyOrder(boss: Batch, raidId: number, revision: number): Batch {
  const order = policyBatchOrder(boss, raidId, revision);

  return { ...boss, savedOrder: order, actions: [...order.map((slot, index) => give(slot, boss.closedAt + 10 + index)), ...assignedGives(boss.drops, boss.closedAt + 10 + order.length)] };
}

export function generateScenario(seed: number): Scenario {
  const next = randomUint32(seed);
  const sessionSeed = next() % 1_999_000_000;
  const extra = Array.from({ length: 2 + next() % 5 }, (_, index) => `Extra-${index}`);
  const names = ["Alex", "Blair", "Jules", "Cato", "Dana", "Standby", "Swap", "Proxy", "Barred", "HoldA", "HoldB", ...extra];

  const levelOf = (name: string) => {
    if (name === "Cato") return 2;

    if (name === "Dana") return 5;

    return name.startsWith("Extra-") ? next() % 9 : 6;
  };

  const members = names.map((name, index) => guildMember(name,
    levelOf(name), -1000 + index));

  members.push(guildMember("Late", 0, 550), guildMember("Newbie", 0, 7700));
  const actual: Interval = [seed % 7 === 0 ? 50 : 0, 7400];
  const roles = [approvedRole, { spec: "holy", role: "healer" }, { spec: "protection", role: "tank" }];
  const mode = seed % 6;

  const roster = [...names, "Late", "Guest", "stand-in"].map((name, index): Raider => {
    const base = { ...raider(name, actual), approved: roles[index % roles.length] ?? approvedRole };

    if (name === "Proxy") return { ...base, hasAddon: false };

    if (name === "HoldA" && mode === 1) return { ...base, online: [[actual[0], 920]] };

    if (name === "HoldA" && mode === 2) return { ...base, group: [[actual[0], 935], [1200, 7400]] };

    if (name === "Dana") return { ...base, online: [[actual[0], 2600]], bench: [[1800, 3700]] };

    if (name === "Standby") return { ...base, group: [], bench: [[0, 3600]] };

    if (name === "Swap") return { ...base, character: "Approved-A", group: [[actual[0], 2100]], bench: [] };

    return base;
  });

  roster.push(raider("Swap", [1600, 4200]));
  const opener = atBoss("near", "prized", 200, roster, ["Alex", "Blair"]);
  const contestants = ["Alex", "Blair", "Jules"];

  const chainDrops = [
    atBoss("chain-1", "prized", 200, roster, [...contestants, ...extra.filter(() => next() % 3 === 0)], ["Dana"]),
    atBoss("chain-2", "prized", 200, roster, ["Alex", "Jules"], ["Blair"]),
    atBoss("chain-3", "prized", 200, roster, ["Blair", "Jules"], ["Alex"]),
  ];

  const chainBatch = batch("chain", [opener, ...chainDrops], 200);
  let ledgerRevision = sessionSeed;

  while (policyBatchOrder(chainBatch, 1, ledgerRevision)[0] !== "near") ledgerRevision += 1;
  const order = policyBatchOrder(chainBatch, 1, ledgerRevision);
  const last = order.at(-1);

  const chain = { ...chainBatch, savedOrder: order,
    actions: [...(last ? [give(last, 235)] : []), ...order.map((slot, index) => give(slot, 240 + index))],
  };

  const groups = batch("groups", [
    atBoss("recruit-main", "prized", 300, roster, ["Cato", "Dana"], ["Jules"]),
    atBoss("recruit-offspec", "prized", 300, roster, [], ["Cato", "Dana"]),
    atBoss("ordinary-offspec", "ordinary", 300, roster, [], ["Alex", "Blair", "Dana"]),
  ], 300);

  const choices = atBoss("edits", "ordinary", 500, roster, ["Alex", "Swap", "Guest", "Barred"], ["Blair"]);

  const edits = { ...choices, claims: [
    ...choices.claims, click("Alex", "offspec", 515), click("Alex", "main", 530), click("Swap", "offspec", 519),
    { ...click("Jules", "pass", 518), reason: "unusable" },
  ] satisfies Claim[], needs: [...choices.needs, need("Proxy", roster)] };

  const proxy = { kind: "proxy", by: "lead", slotKey: "edits", member: "Proxy", at: 514, choice: "main" } as const;

  const edited = { ...batch("edits", [edits], 500), actions: [
    proxy, { ...proxy, at: 529, choice: seed % 2 === 0 ? "pass" : "main" },
    { ...proxy, at: 531 },
    { kind: "override", by: "lead", slotKey: "edits", to: "Guest", at: 535 },
    give("edits", 540),
  ] } satisfies Batch;

  const correctionItem = atBoss("factual", "prized", 650, roster, ["Blair", "Jules"]);

  const factual = { ...batch("factual", [correctionItem], 650), actions: [
    { kind: "correction", by: "lead", at: 685, slotKey: "factual", member: "Blair", reason: "already-owned", revision: 1 },
    give("factual", 690),
  ] } satisfies Batch;

  const passes = drop("passes", "ordinary", [click("Alex", "pass", 760), click("Blair", "pass", 761)]);
  const unclaimed = batch("unclaimed", [passes, drop("no-answer", "ordinary", [])], 750);

  const writer = mode === 5 ? "stand-in" : "lead";
  const dependent = batch("dependent", [atBoss("overlap", "prized", 1000, roster, ["HoldB"])], 1000);
  const independent = batch("independent", [atBoss("disjoint", "prized", 1100, roster, contestants)], 1100);
  const otherLedger = batch("other-ledger", [atBoss("other-ledger", "ordinary", 1150, roster, ["HoldB", "Jules"])], 1150);

  const legends = batch("legends", [
    { ...atBoss("legend", "ordinary", 1300, roster, ["Alex", "Blair", "Cato"]), quality: 5 },
  ], 1300);

  const legendary = { ...legends, actions: legends.savedOrder?.map((slot, index) => give(slot, legends.closedAt + 10 + index, writer)) ?? [] };
  const overtime = batch("overtime", [atBoss("overtime", "ordinary", 7300, roster, contestants)], 7300);
  const duplicates = { ...chain, id: "upload", actions: [], closedAt: 233 };

  const first = { ...raid("first", roster, [
    chain, duplicates, withPolicyOrder(groups, 1, ledgerRevision), edited, factual, withPolicyOrder(unclaimed, 1, ledgerRevision), deliveryCase(seed, roster, extra, ledgerRevision),
    { ...dependent, actions: [give("overlap", 1040, writer), give("overlap", 1260, writer)] },
    { ...independent, actions: [give("disjoint", 1140, writer)] },
    { ...otherLedger, actions: [give("other-ledger", 1190, writer)] },
    legendary,
    { ...overtime, actions: [give("overtime", 7340, writer)] },
  ], actual), scheduled: [0, 7200], sessionSeed, package: { raidId: 1, ledgerRevision } } satisfies Raid;

  const firstRaid = { ...first, batches: first.batches.map((boss) => boss.id === "upload"
    ? { ...boss, savedOrder: policyBatchOrder(boss, 1, ledgerRevision) } : boss) };

  const starts = startingRows(members, seed);
  const transition = { kind: "transition", at: 7600, from: "old", to: "new", version: 1 } as const;
  const carried = mode === 1 || mode === 4;

  const nextRoster = [...names, "Late", "Newbie"].map((name) => name === "Swap"
    ? { ...raider(name, [8000, 15200]), character: "Approved-B", approved: { spec: "holy", role: "healer" } }
    : raider(name, [8000, 15200]));

  const later = batch("later", [
    { ...atBoss("qualification", "prized", 8100, nextRoster, ["Dana", "Blair"]), season: carried ? "old" : "new" },
    atBoss("old-item", "ordinary", 8100, nextRoster, ["Alex", "Swap", "Late", "Newbie"]),
  ], 8100);

  const second = {
    ...raid("second", nextRoster, [later], [8000, 15200]), package: { raidId: 2, ledgerRevision: sessionSeed },
    actions: carried ? [
      { kind: "undelivered", by: "lead", slotKey: "held", at: 8010 },
      { kind: "undelivered", by: "lead", slotKey: "overlap", at: 8020 },
    ] : [],
  } satisfies Raid;

  const correctedClosing = season("old", members.toReversed().map(({ id: member }, index) => ({
    member, credit: [0n, 1n], turn: index + 1,
  })));

  const corrected = { ...transition, at: 7800, version: 2, correctedClosing };

  const steps: Scenario["steps"] = !carried && seed % 2 === 0
    ? [firstRaid, transition, corrected, second]
    : [firstRaid, transition, second, { ...corrected, at: 16000 }];

  return { id: `seed-${seed}`, members, seasons: [season("old", starts)], steps };
}

const alex = raider("Alex");

const blair = raider("Blair");

const duo = [guildMember("Alex"), guildMember("Blair")];

const initial = [season("old")];

const pearl = drop("pearl", "prized", [click("Alex"), click("Blair")]);

const crown = { ...pearl, itemId: 2, slotKey: "crown" };

export const edgeCases: readonly Scenario[] = [
  {
    id: "disconnect and reconnect", members: duo, seasons: initial,
    steps: [raid("raid", [{ ...alex, online: [[0, 120], [240, 7200]] }, blair, raider("stand-in")], [{
      ...batch("boss", [pearl]),
      actions: [
        { kind: "given", by: "lead", slotKey: "pearl", to: "Alex", at: 140 },
        { kind: "handoff", from: "lead", to: "stand-in", method: "officer", at: 150 },
        { kind: "given", by: "lead", slotKey: "pearl", to: "Alex", at: 250 },
        { kind: "given", by: "stand-in", slotKey: "pearl", to: "Alex", at: 260 },
      ],
    }])],
  },
  {
    id: "failed delivery blocks later copy", members: duo, seasons: initial,
    steps: [raid("raid", [alex, blair], [{ ...batch("boss", [pearl, crown]), actions: [
      { kind: "failed-delivery", by: "lead", slotKey: "pearl", at: 140 }, give("crown", 150),
    ] }])],
  },
  {
    id: "factual correction before delivery", members: duo, seasons: initial,
    steps: [raid("raid", [alex, blair], [{ ...batch("boss", [pearl, crown]), actions: [
      { kind: "correction", slotKey: "pearl", at: 135, by: "lead", revision: 1,
        member: "Alex", reason: "already-owned" },
      { kind: "given", by: "lead", slotKey: "pearl", to: "Blair", at: 140 },
      { kind: "given", by: "lead", slotKey: "crown", to: "Alex", at: 145 },
    ] }])],
  },
  {
    id: "proxy before delivery", members: duo, seasons: initial,
    steps: [raid("raid", [{ ...alex, hasAddon: false }, blair], [{ ...batch("boss", [pearl]), actions: [
      { kind: "proxy", by: "lead", slotKey: "pearl", member: "Blair", choice: "offspec", at: 115 },
      { kind: "proxy", by: "lead", slotKey: "pearl", member: "Alex", choice: "main", at: 116 },
      { kind: "given", by: "lead", slotKey: "pearl", to: "Alex", at: 140 },
    ] }])],
  },
  {
    id: "variant season mapped after the raid", members: duo, seasons: [season("old"), season("other")], openSeason: "old",
    steps: [raid("raid", [alex, blair, raider("stand-in")], [{ ...batch("boss", [{ ...pearl, season: "unmapped" }, { ...crown, season: "old" }]), actions: [
      { kind: "map-season", by: "lead", at: 145, slotKey: "pearl", season: "old" }, give("pearl", 150), give("crown", 151),
    ] }])],
  },
  ...[false, true].map((multiSlot): Scenario => ({
    id: multiSlot ? "two-slot copies" : "single-slot copies", members: duo, seasons: initial,
    steps: [raid("raid", [alex, blair], [batch("boss", [
      { ...pearl, multiSlot, claims: [click("Alex")] }, { ...pearl, multiSlot, slotKey: "pearl-2" },
    ])])],
  })),
];
