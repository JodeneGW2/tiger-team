import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  canGiveLegendary, copyKey, legendaryCorrectionRecipient, legendaryExclusion, matchLootCopies,
  nextLegendaryCandidate, replayLegendaryWalk, unusedOfferCode,
} from "../src/legendary-walk.ts";
import type { ChainCandidate, CopyKey, LootOpen, WalkEvent, WalkFact } from "../src/legendary-walk.ts";
import { foldLegendaryDelivery, isFinalLegendaryReceipt, unsupportedLegendaryReceipt } from "../src/legendary-delivery.ts";
import { duplicateLegendaryHolders, legendaryPassCode } from "./legendary-test-helpers.ts";
import type { ChainAward, ChainTransfer, DeliveryFact } from "../src/legendary-delivery.ts";
import { canWriteChainRaid, foldLegendaryReport } from "../src/legendary-report.ts";
import type { ReportEvent } from "../src/legendary-report.ts";
import { legendaryStatusAtFreeze, legendaryVersionAtFreeze } from "../src/legendary-snapshot.ts";
import type { LegendaryMembershipFact } from "../src/legendary-snapshot.ts";

const item = 266151;

const first = copyKey(1, "Corpse-A", item, 1);

const second = copyKey(1, "Corpse-A", item, 2);

const a = { memberId: "m1", main: "main-1", position: 1, interested: true, tier: "qualified", eligible: true, holder: false, unresolved: false } satisfies ChainCandidate;

const b = { ...a, memberId: "m2", main: "main-2", position: 2 };

const c = { ...a, memberId: "m3", main: "main-3", position: 3 };

const people = [a, b, c];

const loot: LootOpen = { roster: new Map(people.map(member => [member.main, "online"])), lootable: new Set(), possession: new Set() };

const clear = { holders: new Set<string>(), otherWinners: new Set<string>(), passes: new Set<string>(), failures: new Set<string>(), possession: new Set<string>() };

function event(seq: number, at: number, fact: WalkFact, term = 1): WalkEvent {
  return { seq, at, term, fact, contentKey: `${term}:${seq}` };
}

function start(copy: CopyKey, attempt = 1): WalkFact {
  return { kind: "start", copy, itemId: item, attempt, loot };
}

function offer(copy: CopyKey, member: ChainCandidate, code: string, deadline: number, number = 1, kind: "offer" | "renew" = "offer"): WalkFact {
  return { kind, copy, offer: { number, code, deadline, memberId: member.memberId, main: member.main } };
}

function reply(copy: CopyKey, member: ChainCandidate, code: string, receivedAt: number, answer: "keep" | "pass" = "pass", number = 1): WalkFact {
  return { kind: "reply", copy, number, code, receivedAt, answer, sender: member.main, memberId: member.memberId };
}

const head = [
  event(1, 10, { kind: "loot", copies: [first, second] }),
  event(2, 11, start(first)),
  event(3, 12, offer(first, a, "K7QM", 72)),
];

const keep = [
  ...head,
  event(4, 72, { kind: "timeout", copy: first, number: 1, memberId: a.memberId }),
  event(5, 72, { kind: "award", copy: first, memberId: a.memberId }),
];

test("Only the member changes interest before freeze", () => {
  const invite = { kind: "invite", by: "officer", at: 10, id: 1 } satisfies LegendaryMembershipFact;
  const confirm = { kind: "opt_in", by: a.memberId, at: 20, id: 2 } satisfies LegendaryMembershipFact;
  const leave = { kind: "leave", by: a.memberId, at: 25, id: 3 } satisfies LegendaryMembershipFact;
  assert.equal(legendaryStatusAtFreeze(a.memberId, 21, [invite]), null);
  assert.equal(legendaryStatusAtFreeze(a.memberId, 20, [invite, confirm]), null);
  assert.equal(legendaryStatusAtFreeze(a.memberId, 21, [confirm, invite]), "interested");
  assert.equal(legendaryStatusAtFreeze(a.memberId, 26, [{ ...leave, by: "officer" }, confirm, invite]), "interested");
  assert.equal(legendaryStatusAtFreeze(a.memberId, 26, [leave, confirm, invite]), null);
});

test("Holder void needs the member and an officer", () => {
  const received = { kind: "holder", by: "delivery", at: 10, id: 1 } satisfies LegendaryMembershipFact;
  const confirm = { kind: "confirm_void", voidsId: 1, by: a.memberId, at: 15, id: 2 } satisfies LegendaryMembershipFact;
  const voided = { kind: "holder_void", voidsId: 1, by: "officer", role: "loot_officer", reason: "Corrected record", at: 20, id: 3 } satisfies LegendaryMembershipFact;
  assert.equal(legendaryStatusAtFreeze(a.memberId, 25, [received, confirm]), "holder");
  assert.equal(legendaryStatusAtFreeze(a.memberId, 25, [received, voided]), "holder");
  assert.equal(legendaryStatusAtFreeze(a.memberId, 25, [voided, confirm, received]), null);
  assert.equal(legendaryStatusAtFreeze(a.memberId, 25, [received, { ...received, id: 4 }, voided, confirm]), "holder");
});

test("A version takes effect at the next eligible freeze", () => {
  const retirement = 20 + 72 * 60 * 60;
  const versions = [{ version: 1, active: true, effectiveAt: 1 }, { version: 2, active: false, effectiveAt: retirement }];
  assert.equal(legendaryVersionAtFreeze(versions, 0), undefined);
  assert.equal(legendaryVersionAtFreeze(versions, 1)?.version, 1);
  assert.equal(legendaryVersionAtFreeze(versions, retirement - 1)?.version, 1);
  assert.equal(legendaryVersionAtFreeze(versions, retirement), undefined);
});

test("Frozen order and eligibility survive roster changes", () => {
  const frozen = [{ ...b, tier: "recruit" as const, position: 0 }, { ...a, eligible: false }, c];
  const bound: LootOpen = { ...loot, roster: new Map([[b.main, "online"], [c.main, "offline"], ["alt-1", "online"]]), lootable: new Set([b.main]) };
  assert.equal(nextLegendaryCandidate(frozen, bound, clear)?.memberId, c.memberId);
  assert.equal(nextLegendaryCandidate(people, bound, clear)?.memberId, b.memberId);
  assert.deepEqual(people.map(person => person.position), [1, 2, 3]);
});

test("Empty loot list and possession affect only the intended member", () => {
  const possession = new Set([a.memberId]);
  assert.equal(nextLegendaryCandidate(people, loot, clear)?.memberId, a.memberId);
  assert.equal(nextLegendaryCandidate(people, { ...loot, possession }, clear)?.memberId, b.memberId);
  assert.equal(nextLegendaryCandidate(people, { ...loot, lootable: new Set([c.main]) }, clear)?.memberId, c.memberId);
});

test("Owners have one exclusion rule for award, fallback and Give", () => {
  const exhausted = event(7, 75, { kind: "exhausted", copy: second });
  const fallback = event(8, 76, { kind: "fallback", copy: second, memberId: a.memberId });
  const members = [a, { ...b, interested: false }, { ...c, interested: false }];
  const events = [...keep, event(6, 74, start(second)), exhausted, fallback];
  const result = replayLegendaryWalk(members, events);
  assert.equal(result.incidents.length, 1);
  assert.equal(result.status.copies.get(second)?.phase.kind, "exhausted");
  assert.equal(canGiveLegendary(result.status, second, members), false);
  assert.equal(canGiveLegendary(result.status, first, members), true);
  assert.equal(legendaryExclusion(a, { ...clear, otherWinners: new Set([a.memberId]) }), "other_winner");

  for (const key of ["holders", "passes", "failures", "possession"] as const) {
    assert.ok(legendaryExclusion(a, { ...clear, [key]: new Set([a.memberId]) }));
  }

  assert.equal(legendaryExclusion({ ...a, unresolved: true }, clear), "unresolved");
});

test("A pending walk blocks another chain offer", () => {
  const early = event(2, 11, start(second));
  assert.equal(replayLegendaryWalk(people, [head[0] ?? early, early]).incidents.length, 1);
  const result = replayLegendaryWalk(people, [...head, event(4, 13, start(second))]);
  assert.equal(result.status.active, first);
  assert.equal(result.status.copies.size, 1);
  assert.equal(result.incidents.length, 1);
});

test("Pass requires code, main and time", () => {
  const fact = { kind: "reply", copy: first, number: 1, code: "K7QM", memberId: a.memberId, sender: a.main, answer: "pass", receivedAt: 20 } satisfies WalkFact;
  const variants = [{ ...fact, code: "" }, { ...fact, code: "ABCD" }, { ...fact, sender: b.main }, { ...fact, receivedAt: 72 }];

  for (const variant of variants) {
    const state = replayLegendaryWalk(people, [...head, event(4, variant.receivedAt, variant)]);
    assert.equal(state.status.copies.get(first)?.phase.kind, "open");
    assert.equal(state.incidents[0]?.kind, "invalid_transition");
  }

  assert.equal(legendaryPassCode("  pass   k7qm "), "K7QM");
  assert.equal(legendaryPassCode("PASS"), null);
  assert.equal(legendaryPassCode("PASS 0I1L"), null);
  const used = new Set(["K7QM"]);
  assert.equal(unusedOfferCode("0I1L", used), false);
  assert.equal(unusedOfferCode("K7QM", used), false);
  assert.equal(unusedOfferCode("Q7VX", used), true);
  assert.equal(replayLegendaryWalk(people, [...head, event(4, 20, fact)]).status.copies.get(first)?.passes.has(a.memberId), true);
});

test("Two identical Boughs survive reload, handoff and a reordered corpse", () => {
  const initial = matchLootCopies(1, "Corpse-A", item, [4, 8], []);
  assert.equal(initial.kind, "matched");
  const record = initial.matches.map(row => row.copy);
  assert.deepEqual(record.map(row => row.key), [first, second]);

  const saved = [
    ...head, event(4, 14, reply(first, a, "K7QM", 14)),
    event(5, 15, offer(first, b, "D7QM", 75, 2)),
    event(6, 16, reply(first, b, "D7QM", 16, "keep", 2)),
    event(7, 16, { kind: "award", copy: first, memberId: b.memberId }),
    event(8, 18, { kind: "holder", itemId: item, memberId: b.memberId }),
  ];

  const receipt = { ...given, to: b.main, recipient: b.memberId };
  assert.deepEqual(delivery([receipt], [], { ...award, winner: b.memberId, main: b.main }).holders, [b.memberId]);
  const reloaded = replayLegendaryWalk(people, saved.toReversed()).status;
  const reopened = matchLootCopies(1, "Corpse-A", item, [2], record.map(copy => copy.key === first ? { ...copy, state: "removed" } : copy));
  assert.equal(reopened.kind, "matched");
  assert.deepEqual(reopened.matches.map(row => [row.slot, row.copy.key]), [[2, second]]);

  const result = replayLegendaryWalk(people, [
    ...saved, event(1, 21, { kind: "handoff", status: reloaded, heldCopy: null }, 2),
    event(2, 22, start(second), 2), event(3, 23, offer(second, a, "ACM7", 83), 2),
    event(4, 30, reply(second, a, "K7QM", 30), 2),
  ]);

  assert.equal(result.status.copies.size, 2);
  assert.equal(result.status.copies.get(first)?.passes.has(a.memberId), true);
  assert.equal(result.status.copies.get(second)?.passes.has(a.memberId), false);
  assert.deepEqual(result.status.copies.get(second)?.phase, { kind: "open", offer: { number: 1, code: "ACM7", memberId: a.memberId, main: a.main, deadline: 83 } });
  assert.deepEqual([...reloaded.holders.get(item) ?? []], [b.memberId]);
});

test("Unknown source or unexplained counts hold the copy", () => {
  assert.deepEqual(matchLootCopies(1, null, item, [1], []), { kind: "held", reason: "missing_source" });
  assert.deepEqual(matchLootCopies(1, "Corpse-A", item, [1, 3], [{ key: first, number: 1, state: "decided" }]), { kind: "held", reason: "copy_count" });
  assert.notEqual(copyKey(1, "Corpse-B", item, 1), first);
});

test("Handoff requires a renewed offer on the new writer", () => {
  const status = replayLegendaryWalk(people, head).status;
  const takeover = event(1, 30, { kind: "handoff", status, heldCopy: null }, 2);
  const timeout = event(2, 72, { kind: "timeout", copy: first, number: 1, memberId: a.memberId }, 2);
  const missingHandoff = replayLegendaryWalk(people, [...head, timeout]);
  assert.equal(missingHandoff.status.copies.get(first)?.phase.kind, "open");
  assert.equal(missingHandoff.incidents[0]?.kind, "missing_status");
  const inherited = replayLegendaryWalk(people, [...head, takeover, timeout]);
  assert.equal(inherited.status.copies.get(first)?.phase.kind, "inherited");

  const renewed = event(3, 73, offer(first, a, "K7QM", 133, 1, "renew"), 2);
  const resent = event(4, 74, reply(first, a, "K7QM", 74), 2);
  const result = replayLegendaryWalk(people, [...head, takeover, timeout, renewed, resent]);
  assert.equal(result.status.codes.size, 1);
  assert.equal(result.status.copies.get(first)?.offers.length, 2);
  assert.equal(result.status.copies.get(first)?.passes.has(a.memberId), true);
});

test("Handoff without state holds the copy", () => {
  const takeover = event(1, 30, { kind: "handoff", status: null, heldCopy: first }, 2);
  const result = replayLegendaryWalk(people, [...head, takeover, event(2, 31, start(first), 2)]);
  assert.equal(result.status.copies.get(first)?.phase.kind, "held");
  assert.equal(result.incidents[0]?.kind, "missing_status");
  assert.equal(result.status.active, null);
});

test("Stale status preserves the original award and flags a missed pass", () => {
  const status = replayLegendaryWalk(people, head).status;

  const events = [
    ...head, event(4, 14, reply(first, a, "K7QM", 14)),
    event(1, 30, { kind: "handoff", status, heldCopy: null }, 2),
    event(2, 31, offer(first, a, "K7QM", 91, 1, "renew"), 2),
    event(3, 91, { kind: "timeout", copy: first, number: 1, memberId: a.memberId }, 2),
    event(4, 91, { kind: "award", copy: first, memberId: a.memberId }, 2),
  ];

  const result = replayLegendaryWalk(people, events.toReversed());
  assert.equal(result.incidents[0]?.kind, "missed_pass");
  assert.equal(result.status.copies.get(first)?.phase.kind, "awarded");
  assert.equal(legendaryCorrectionRecipient(people, events, { term: 2, seq: 4 }, new Set([a.memberId]))?.memberId, b.memberId);
});

test("Only a bound roster proves failure", () => {
  const offline = event(6, 100, { kind: "fail", copy: first, memberId: a.memberId, proof: { kind: "offline_at_end", at: 95, plannedEnd: 100, membership: "offline" } });
  const gone = event(7, 101, { kind: "fail", copy: first, memberId: a.memberId, proof: { kind: "left_group", at: 101, membership: "absent" } });
  assert.equal(replayLegendaryWalk(people, [...keep, offline]).status.copies.get(first)?.phase.kind, "awarded");
  const result = replayLegendaryWalk(people, [...keep, offline, gone, event(8, 102, start(first, 2)), event(9, 103, offer(first, b, "ABCD", 163, 2))]);
  assert.equal(result.status.copies.get(first)?.phase.kind, "open");
  assert.equal(result.status.copies.get(first)?.failures.has(a.memberId), true);
});

const award: ChainAward = { copy: first, itemId: item, slots: new Set(["slot-1"]), winner: a.memberId, main: a.main, at: 72, seq: 10, installId: "writer-a" };

const given = { kind: "given", id: "given-1", copy: first, itemId: item, slot: "slot-1", to: a.main, recipient: a.memberId, writerMain: c.main, at: 80, seq: 11, installId: "writer-a", authority: "writer" } satisfies DeliveryFact;

function delivery(facts: readonly DeliveryFact[], transfers: readonly ChainTransfer[] = [], decided = award) {
  return foldLegendaryDelivery({ award: decided, facts, transfers, evidenceDeadline: 200 });
}

test("The same final receipt predicate serves activation and live delivery", () => {
  assert.equal(isFinalLegendaryReceipt(given, award), true);

  for (const event of [{ ...given, slot: "wrong" }, { ...given, itemId: 42 }, { ...given, to: "alt-1" }, { ...given, seq: 9 }, { ...given, at: 70 }]) {
    assert.equal(isFinalLegendaryReceipt(event, award), false);
  }
});

test("Writer as winner receives the item and custody waits for trade", () => {
  assert.equal(delivery([{ ...given, writerMain: a.main }]).state.kind, "delivered");
  const custody = { ...given, id: "custody", to: c.main, recipient: c.memberId, at: 75 };
  assert.deepEqual(delivery([custody]).holders, []);
  assert.deepEqual(delivery([custody]).custody, ["custody"]);
  assert.deepEqual(delivery([custody, given]).holders, [a.memberId]);
  assert.deepEqual(delivery([given, { ...custody, at: given.at, seq: given.seq - 1 }], [], { ...award, seq: 9 }).custody, ["custody"]);
  const afterFailure = delivery([custody, { kind: "failure", id: "failure", at: 73, proof: "left_group" }]);
  assert.deepEqual(afterFailure.custody, []);
  assert.deepEqual(afterFailure.holders, [c.memberId]);
});

test("Wrong alt receipt makes a holder and opens an incident", () => {
  const result = delivery([{ ...given, to: "alt-2", recipient: b.memberId }]);
  assert.equal(result.state.kind, "wrong_receipt");
  assert.deepEqual(result.holders, [b.memberId]);
  assert.equal(result.incidents[0]?.kind, "wrong_receipt");
});

test("Ordinary non-writer evidence creates only an incident", () => {
  const result = delivery([{ ...given, authority: "non_writer" }]);
  assert.equal(result.state.kind, "unresolved");
  assert.deepEqual(result.holders, []);
  assert.equal(result.incidents[0]?.kind, "non_writer_given");
});

test("A verified unsupported game master looter records wrong receipt", () => {
  const unsupported = { ...given, authority: "unsupported_master" as const };
  assert.deepEqual(unsupportedLegendaryReceipt(unsupported), { kind: "unsupported_given", holder: a.memberId });
  assert.equal(isFinalLegendaryReceipt(unsupported, award), false);
  assert.deepEqual(delivery([unsupported]).holders, [a.memberId]);
  assert.equal(delivery([unsupported]).state.kind, "wrong_receipt");
  assert.deepEqual(delivery([{ ...given, authority: "unsupported" }]).holders, []);
});

test("Late receipt makes a holder without waiting on booking", () => {
  assert.equal(delivery([]).state.kind, "unresolved");
  const late = { ...given, at: 300 };
  assert.deepEqual(delivery([late]).holders, [a.memberId]);
  assert.deepEqual(delivery([late]).incidents, []);
  assert.equal(delivery([late]).state.kind, "delivered");
});

test("Non-receipt needs both parties after the deadline", () => {
  const declaration = { id: "member-record", kind: "member_non_receipt", memberId: a.memberId, at: 190 } satisfies DeliveryFact;
  const officer = { id: "officer-record", kind: "non_receipt", memberId: a.memberId, at: 201, reason: "Synthetic confirmation" } satisfies DeliveryFact;
  assert.equal(delivery([declaration]).state.kind, "unresolved");
  assert.equal(delivery([officer]).state.kind, "unresolved");
  assert.equal(delivery([declaration, { ...officer, at: 200 }]).state.kind, "unresolved");
  assert.equal(delivery([declaration, officer]).state.kind, "non_receipt");
  const late = delivery([officer, { ...given, at: 210 }, declaration]);
  assert.equal(late.state.kind, "delivered");
  assert.equal(late.incidents[0]?.kind, "receipt_after_non_receipt");
});

const wrongGiven = { ...given, to: b.main, recipient: b.memberId };

const transfer: ChainTransfer = { id: "transfer-1", originalReceiptId: given.id, giver: b.memberId, recipient: a.memberId, recipientMain: a.main, at: 90 };

const giver = { id: "giver", kind: "transfer_giver", transferId: transfer.id, memberId: b.memberId, at: 94 } satisfies DeliveryFact;

const recipient = { id: "recipient", kind: "transfer_recipient", transferId: transfer.id, memberId: a.memberId, at: 93 } satisfies DeliveryFact;

test("Confirmed transfer survives re-import of the original given", () => {
  assert.deepEqual(delivery([wrongGiven, giver], [transfer]).holders, [b.memberId]);
  assert.deepEqual(delivery([wrongGiven, recipient], [transfer]).holders, [b.memberId]);
  const transferred = delivery([wrongGiven, giver, recipient], [transfer]);
  assert.equal(transferred.state.kind, "transferred");
  assert.deepEqual(transferred.holders, [a.memberId]);
  assert.deepEqual(delivery([recipient, wrongGiven, giver, wrongGiven], [transfer]), transferred);
});

test("An impossible transfer keeps the recipient who has the item", () => {
  const result = delivery([wrongGiven, { id: "game-refused", kind: "transfer_impossible", transferId: transfer.id, at: 101, reason: "Trade expired" }], [transfer]);
  assert.deepEqual(result.holders, [b.memberId]);
  assert.equal(result.state.kind, "wrong_receipt");
  assert.equal(result.unresolved, false);
});

test("Late contradictions have distinct incident keys", () => {
  const another = { ...given, id: "given-2", at: 250, to: c.main, recipient: c.memberId, writerMain: b.main };
  const result = delivery([another, wrongGiven, given].map(event => event === given ? { ...event, id: "correct" } : event));
  assert.deepEqual(result.holders, [a.memberId, b.memberId, c.memberId]);
  assert.ok(result.incidents.some(incident => incident.kind === "contradicting_receipt" && incident.fact === "given-2"));
});

test("Two copies to one holder are flagged in both upload orders", () => {
  const records = [first, second].map(copy => ({ copy, chainId: 1, holders: [a.memberId] }));
  assert.deepEqual(duplicateLegendaryHolders(records), [{ memberId: a.memberId, chainId: 1, copies: [first, second] }]);
  assert.deepEqual(duplicateLegendaryHolders(records.toReversed()), duplicateLegendaryHolders(records));
});

test("Two raids at the same time replay the same in both upload orders", () => {
  const other = copyKey(2, "Corpse-A", item, 1);
  const alternateMain = { ...a, main: "alt-1" };
  const otherLoot = { ...loot, roster: new Map([["alt-1", "online"]] as const) };

  const otherWalk = [
    event(1, 10, { kind: "loot", copies: [other] }),
    event(2, 11, { kind: "start", copy: other, itemId: item, attempt: 1, loot: otherLoot }),
    event(3, 12, offer(other, alternateMain, "K7QM", 72)),
    event(4, 72, { kind: "timeout", copy: other, number: 1, memberId: a.memberId }),
    event(5, 72, { kind: "award", copy: other, memberId: a.memberId }),
  ];

  const firstRaid = { people, events: keep, copy: first, main: a.main };
  const otherRaid = { people: [alternateMain, b, c], events: otherWalk, copy: other, main: alternateMain.main };

  const replay = (raids: readonly (typeof firstRaid)[]) => {
    const results = raids.map(raid => {
      const result = replayLegendaryWalk(raid.people, raid.events);
      assert.equal(result.status.copies.get(raid.copy)?.phase.kind, "awarded");
      assert.deepEqual(result.incidents, []);
      const receipt = delivery([{ ...given, copy: raid.copy, to: raid.main }], [], { ...award, copy: raid.copy, main: raid.main });

      return { copy: raid.copy, chainId: 1, holders: receipt.holders };
    });

    return duplicateLegendaryHolders(results);
  };

  assert.deepEqual(replay([firstRaid, otherRaid]), replay([otherRaid, firstRaid]));
  assert.equal(replay([firstRaid, otherRaid])[0]?.memberId, a.memberId);
});

const chain = { raidId: 1, snapshotId: "snapshot-1", minWriterVersion: "1.10.0" };

const binding = { ...chain, dataSchema: 3, addonVersion: "1.10.0" };

const bindings = new Map([["writer-a", binding], ["writer-b", binding], ["old", { ...binding, dataSchema: 2 }]]);

function reportEvent(installId: string, rseq: number, content: ReportEvent["content"], at = rseq): ReportEvent {
  return { installId, raidId: 1, seq: 30 + 2 * rseq, rseq, at, content, validation: "accepted", contentKey: JSON.stringify(content) };
}

const seen = reportEvent("writer-a", 1, { kind: "loot_seen", copies: [first] });

const observed = reportEvent("writer-a", 2, { kind: "raid_event" });

const end = reportEvent("writer-a", 3, { kind: "raid_end", final: 3, handoffs: [], copies: [first] });

test("delivery after the final raid sequence folds without changing completeness", () => {
  const delivery = reportEvent("writer-a", 5, { kind: "delivery" });
  const roster = reportEvent("writer-a", 6, { kind: "raid_event" });
  const result = report([delivery, roster, end, seen, observed]);

  assert.equal(result.kind, "reconciled");
  assert.deepEqual(result.lateDeliveries, [delivery]);
  assert.deepEqual(result.afterEnd, [roster]);
  assert.equal(report([delivery, end, seen]).kind, "incomplete");
});

const handoff = { from: "writer-a", to: "writer-b", lastSeen: 2 };

const taken = reportEvent("writer-b", 1, { kind: "handoff", handoff }, 5);

const bEnd = reportEvent("writer-b", 2, { kind: "raid_end", final: 2, handoffs: [handoff], copies: [first] }, 6);

function report(events: readonly ReportEvent[], lost: readonly { installId: string; at: number; reason: string }[] = []) {
  return foldLegendaryReport({ chain, bindings, events, lost, evidenceDeadline: 100 });
}

test("A missing report does not block a later walk", () => {
  assert.equal(report([seen]).kind, "incomplete");
  assert.equal(replayLegendaryWalk(people, keep).status.copies.get(first)?.phase.kind, "awarded");
});

test("A stored package binding gates the first writer and handoff", () => {
  assert.equal(canWriteChainRaid(chain, binding), true);
  assert.equal(canWriteChainRaid(chain, { ...binding, addonVersion: "1.9.9" }), false);
  assert.equal(canWriteChainRaid(chain, { ...binding, snapshotId: "other" }), false);
  assert.equal(canWriteChainRaid(chain, { ...binding, dataSchema: 2 }), false);
  assert.equal(canWriteChainRaid(chain, undefined), false);
  assert.deepEqual(report([{ ...seen, installId: "old" }, seen, { ...taken, installId: "old" }]).history, ["writer-a"]);
  assert.deepEqual(report([seen, { ...taken, installId: "unbound" }]).history, ["writer-a"]);
});

test("End before first or middle event leaves a report incomplete", () => {
  assert.equal(report([end]).kind, "incomplete");
  assert.deepEqual(report([end]).gaps[0]?.missing, [[1, 2]]);
  assert.equal(report([end, observed]).kind, "incomplete");
  assert.deepEqual(report([end, seen]).gaps[0]?.missing, [[2, 2]]);
  assert.equal(report([end, seen, observed]).kind, "reconciled");
});

test("Refused events and unrelated raids cannot fill a gap", () => {
  assert.equal(report([end, { ...observed, validation: "refused" }, seen]).kind, "incomplete");
  assert.equal(report([end, { ...observed, raidId: 2 }, seen]).kind, "incomplete");
  assert.equal(report([end, observed, seen]).kind, "reconciled");
});

test("Identical stand-in imports count once and conflicts open an incident", () => {
  assert.equal(report([seen, end, observed, { ...observed }]).kind, "reconciled");
  const conflict = report([seen, end, observed, { ...observed, contentKey: "different content" }]);
  assert.equal(conflict.kind, "incomplete");
  assert.deepEqual(conflict.conflicts, [{ installId: observed.installId, rseq: observed.rseq }]);
});

test("Writer lost records a minimum and allows a later reconciliation", () => {
  const lost = { installId: "writer-a", at: 101, reason: "File is gone" };
  assert.deepEqual(report([bEnd, taken]).gaps[0], { installId: "writer-a", through: 2, missing: [[1, 2]], unknownTail: true, lost: false });
  assert.equal(report([bEnd, taken], [{ ...lost, at: 100 }]).kind, "incomplete");
  assert.equal(report([bEnd, taken], [lost]).kind, "reported_with_gap");
  assert.equal(report([bEnd, taken, end, observed, seen], [lost]).kind, "reconciled");
});

test("A handoff in a closed report exposes a missing writer", () => {
  const witness = reportEvent("writer-a", 3, { kind: "raid_end", final: 3, handoffs: [handoff], copies: [first] });
  const pending = report([seen, observed, witness]);
  assert.equal(pending.kind, "incomplete");
  assert.deepEqual(pending.gaps, [{ installId: "writer-b", through: 0, missing: [], unknownTail: true, lost: false }]);
  assert.equal(report([bEnd, seen, taken, observed, witness]).kind, "reconciled");
});

test("A zero-copy raid needs its events and rejects a false copy list", () => {
  const zero = reportEvent("writer-a", 1, { kind: "loot_seen", copies: [] });
  assert.equal(report([zero, reportEvent("writer-a", 2, { kind: "raid_end", final: 2, handoffs: [], copies: [] })]).kind, "reconciled");
  assert.equal(report([zero, reportEvent("writer-a", 2, { kind: "raid_end", final: 2, handoffs: [], copies: [first] })]).kind, "incomplete");
});

test("A roster and end report prove a zero-copy raid", () => {
  const roster = reportEvent("writer-a", 1, { kind: "raid_event" });
  const done = reportEvent("writer-a", 2, { kind: "raid_end", final: 2, copies: [], handoffs: [] });

  assert.equal(report([done]).kind, "incomplete");
  assert.equal(report([done, roster]).kind, "reconciled");
});

test("An unplaced writer and its conflicts prevent reconciliation", () => {
  assert.equal(report([seen, observed, end, bEnd]).kind, "incomplete");
  assert.equal(report([seen, observed, end, taken, { ...taken, contentKey: "other" }]).kind, "incomplete");
  const wrong = { ...taken, content: { kind: "handoff", handoff: { from: null, lastSeen: 0 } } } satisfies ReportEvent;
  assert.equal(report([seen, observed, end, wrong, bEnd]).kind, "incomplete");
  const late = reportEvent("writer-a", 4, { kind: "delivery" });

  assert.equal(report([seen, observed, end, late, { ...late, contentKey: "different" }]).kind, "incomplete");
});

test("Raid sequence breaks report ordering ties", () => {
  const handoff = reportEvent("writer-b", 1, { kind: "handoff", handoff: { from: "writer-a", lastSeen: 1 } });
  const window = { ...reportEvent("writer-b", 2, { kind: "loot_seen", copies: [first] }), at: handoff.at, seq: handoff.seq };

  assert.deepEqual(report([window, handoff]).history, ["writer-a", "writer-b"]);
  assert.deepEqual(report([window, handoff]), report([handoff, window]));
});

test("Report history spans a lost writer and a returning writer", () => {
  const next = { from: "writer-b", to: "writer-c", lastSeen: 4 };
  const cHandoff = reportEvent("writer-c", 1, { kind: "handoff", handoff: next }, 6);
  const cEnd = reportEvent("writer-c", 2, { kind: "raid_end", final: 2, handoffs: [handoff, next], copies: [first] }, 7);

  const result = foldLegendaryReport({ chain, bindings: new Map([...bindings, ["writer-c", binding]]),
    events: [seen, observed, end, cEnd, cHandoff], evidenceDeadline: 100,
    lost: [{ installId: "writer-b", at: 101, reason: "Saved file gone" }] });

  assert.equal(result.kind, "reported_with_gap");
  assert.deepEqual(result.history, ["writer-a", "writer-b", "writer-c"]);
  assert.equal(result.gaps[0]?.through, 4);
  const back = reportEvent("writer-a", 5, { kind: "handoff", handoff: { from: "writer-b", lastSeen: 4 } }, 6);
  const returned = report([seen, observed, taken, back]);
  assert.deepEqual(returned.history, ["writer-a", "writer-b", "writer-a"]);
  assert.equal(returned.gaps.find(row => row.installId === "writer-a")?.through, 5);
});

test("Reports recover a witnessed return and two lost leading writers", () => {
  const installIds = ["writer-a", "writer-b", "writer-c", "writer-d"];
  const bindings = new Map(installIds.map(installId => [installId, binding]));
  const lost = ["writer-a", "writer-b", "writer-c"].map(installId => ({ installId, at: 101, reason: "Saved file gone" }));

  const [ab, ba, ac, cd] = [
    { from: "writer-a", to: "writer-b", lastSeen: 2 },
    { from: "writer-b", to: "writer-a", lastSeen: 1 },
    { from: "writer-a", to: "writer-c", lastSeen: 3 },
    { from: "writer-c", to: "writer-d", lastSeen: 1 },
  ];

  assert.ok(ab && ba && ac && cd);

  const returned = foldLegendaryReport({ chain, bindings, lost, evidenceDeadline: 100, events: [
    seen, observed, reportEvent("writer-d", 1, { kind: "handoff", handoff: cd }, 8),
    reportEvent("writer-d", 2, { kind: "raid_end", final: 2, handoffs: [ab, ba, ac, cd], copies: [first] }, 9),
  ] });

  assert.equal(returned.kind, "reported_with_gap");
  assert.deepEqual(returned.history, ["writer-a", "writer-b", "writer-a", "writer-c", "writer-d"]);

  const bc = { from: "writer-b", to: "writer-c", lastSeen: 4 };

  const leading = foldLegendaryReport({ chain, bindings, lost, evidenceDeadline: 100, events: [
    reportEvent("writer-c", 1, { kind: "handoff", handoff: bc }, 8),
    reportEvent("writer-c", 2, { kind: "raid_end", final: 2, handoffs: [ab, bc], copies: [] }, 9),
  ] });

  assert.equal(leading.kind, "reported_with_gap");
  assert.deepEqual(leading.history, ["writer-a", "writer-b", "writer-c"]);
});

test("A second valid raid end opens an incident and keeps the report incomplete", () => {
  const repeated = reportEvent("writer-a", 4, { kind: "raid_end", final: 4, handoffs: [], copies: [first] });
  const result = report([seen, observed, end, repeated]);
  assert.equal(result.kind, "incomplete");
  assert.deepEqual(result.afterEnd, [repeated]);
});

test("Handoff cannot rewind failure or add walk facts", () => {
  const failed = event(6, 101, { kind: "fail", copy: first, memberId: a.memberId, proof: { kind: "left_group", at: 101, membership: "absent" } });
  const known = replayLegendaryWalk(people, head).status;
  const copy = known.copies.get(first);
  assert.ok(copy);

  const variants = [
    { ...copy, passes: new Set([a.memberId]) },
    { ...copy, loot: { ...copy.loot, possession: new Set([a.memberId]) } },
    { ...copy, phase: { kind: "awarded" as const, winner: a.memberId, at: 50, route: "chain" as const } },
  ];

  for (const forged of variants) {
    const state = { ...known, copies: new Map([[first, forged]]) };
    const result = replayLegendaryWalk(people, [...head, event(1, 102, { kind: "handoff", status: state, heldCopy: null }, 2)]);

    assert.ok(result.status.held.has(first));
    assert.equal(result.incidents[0]?.kind, "handoff_conflict");
  }

  const stale = replayLegendaryWalk(people, [...keep, failed, event(1, 102, { kind: "handoff", status: known, heldCopy: null }, 2)]);
  assert.equal(stale.status.copies.get(first)?.phase.kind, "failed");
  assert.ok(stale.status.copies.get(first)?.failures.has(a.memberId));
});

test("C3 a partial handoff can continue a failed attempt without dropping prior facts", () => {
  const failed = event(6, 101, { kind: "fail", copy: first, memberId: a.memberId, proof: { kind: "left_group", at: 101, membership: "absent" } });
  const prefix = [...keep, failed];
  const saved = replayLegendaryWalk(people, prefix).status;
  const copy = saved.copies.get(first);
  assert.ok(copy);

  const resumed = { ...copy, attempt: 2, phase: { kind: "walking" as const } };
  const carried = { ...saved, active: first, copies: new Map([[first, resumed]]) };
  const handoff = { kind: "handoff", status: carried, heldCopy: null, priorComplete: false } as const;
  const result = replayLegendaryWalk(people, [...prefix, event(1, 105, handoff, 2)]);
  assert.deepEqual(result.incidents, []);
  assert.deepEqual([...result.status.copies.get(first)?.failures ?? []], [a.memberId]);
  assert.equal(result.status.copies.get(first)?.attempt, 2);

  const reopened = { ...resumed, failures: new Set<string>() };

  const refused = replayLegendaryWalk(people, [...prefix, event(1, 105, {
    ...handoff, status: { ...carried, copies: new Map([[first, reopened]]) },
  }, 2)]);

  assert.deepEqual(refused.incidents.map(incident => incident.kind), ["handoff_conflict"]);
});

test("A verified handoff cannot forge an offer, holder or award or abandon an active copy", () => {
  const known = replayLegendaryWalk(people, head).status;
  const open = known.copies.get(first);
  assert.ok(open && open.phase.kind === "open");

  const variants = [
    { ...known, copies: new Map([[first, { ...open, offers: [],
      phase: { kind: "open" as const, offer: { ...open.phase.offer, memberId: c.memberId, main: c.main } } }]]) },
    { ...known, active: null },
    { ...known, holders: new Map([[item, new Set([a.memberId])]]) },
    { ...known, copies: new Map([...known.copies, [second, { ...open, key: second,
      phase: { kind: "awarded" as const, winner: c.memberId, route: "chain" as const, at: 12 } }]]) },
  ];

  for (const status of variants) {
    const result = replayLegendaryWalk(people, [...head, event(1, 102, { kind: "handoff", status, heldCopy: null }, 2)]);
    assert.ok(result.incidents.some(row => row.kind === "handoff_conflict"));
    assert.equal(result.status.holders.get(item)?.has(a.memberId) ?? false, false);
    assert.equal(result.status.copies.has(second), false);

    if (status.active === null || status.copies.get(first)?.offers.length === 0) {
      assert.equal(result.status.active, null);
      assert.ok(result.status.held.has(first));
    }
  }
});

test("A roster after the planned end can prove offline failure", () => {
  const result = replayLegendaryWalk(people, [...keep,
    event(6, 110, { kind: "fail", copy: first, memberId: a.memberId, proof: { kind: "offline_at_end", at: 109, plannedEnd: 100, membership: "offline" } }),
  ]);

  assert.equal(result.status.copies.get(first)?.phase.kind, "failed");
});

test("A missing handoff holds both open copies and preserves unclaimed", () => {
  const result = replayLegendaryWalk(people, [...head, event(1, 105, { kind: "handoff", status: null, heldCopy: second }, 2)]);
  assert.deepEqual([...result.status.held], [first, second]);
  assert.deepEqual(result.incidents.map(row => row.copy), [first, second]);

  const banked = replayLegendaryWalk([], [event(1, 10, { kind: "loot", copies: [first] }), event(2, 11, start(first)),
    event(3, 12, { kind: "exhausted", copy: first }), event(4, 13, { kind: "fallback", copy: first, memberId: null }),
    event(1, 15, { kind: "handoff", status: null, heldCopy: first }, 2)]);

  assert.equal(banked.status.copies.get(first)?.phase.kind, "unclaimed");
  assert.deepEqual([...banked.status.held], []);
});

test("A reopened source cannot invent an open copy or reuse a slot", () => {
  assert.equal(matchLootCopies(1, "Corpse-A", item, [1, 2], [{ key: first, number: 1, state: "open" }]).kind, "held");
  assert.equal(matchLootCopies(1, "Corpse-A", item, [2, 2], []).kind, "held");
});

test("Source GUID and pass parsing reject invalid characters", () => {
  assert.equal(matchLootCopies(1, " ", item, [1], []).kind, "held");
  assert.equal(matchLootCopies(1, "corpse:alternate", item, [1], []).kind, "held");
  assert.equal(legendaryPassCode("paſſ K7QM"), null);
  assert.equal(legendaryPassCode(" pass\tK7QM "), "K7QM");
});

test("The PASS parser matches the shared Lua cases", () => {
  const cases = readFileSync(new URL("../../../addon/test/legendary-pass-cases.txt", import.meta.url), "utf8");

  for (const row of cases.trimEnd().split("\n")) {
    const [expected, raw] = row.split("|");
    assert.ok(raw);
    const input = raw.replaceAll("\\t", "\t").replaceAll("\\n", "\n").replaceAll("\\s", " ");
    assert.equal(legendaryPassCode(input), expected === "-" ? null : expected, raw);
  }
});

test("A correction refuses conflicting original awards", () => {
  const duplicate = { ...event(5, 72, { kind: "award", copy: first, memberId: b.memberId }), contentKey: "conflict" };
  assert.equal(legendaryCorrectionRecipient(people, [...keep, duplicate], { term: 1, seq: 5 }, new Set([a.memberId])), undefined);
});

test("Physical receipts take precedence over failure and non-receipt", () => {
  const late = { ...given, to: "alt-1", at: 220 };
  const declaration = { kind: "member_non_receipt", memberId: a.memberId, id: "declaration", at: 190 } satisfies DeliveryFact;
  const confirmation = { kind: "non_receipt", memberId: a.memberId, id: "officer", at: 210, reason: "Checked the transfer" } satisfies DeliveryFact;
  const result = delivery([late, declaration, confirmation]);

  assert.equal(result.state.kind, "wrong_receipt");
  assert.equal(result.unresolved, false);
  assert.ok(result.incidents.some(incident => incident.kind === "receipt_after_non_receipt"));
  const failed = delivery([late, { kind: "failure", at: 100, id: "proof", proof: "left_group" }]);
  assert.equal(failed.state.kind, "wrong_receipt");
  assert.ok(failed.incidents.some(incident => incident.kind === "receipt_after_failure"));
});

test("A member declaration cannot hide a conflicting physical receipt", () => {
  const declared = delivery([wrongGiven, { kind: "member_receipt", memberId: a.memberId, id: "member", at: 190 }]);

  assert.equal(declared.state.kind, "wrong_receipt");
  assert.equal(declared.unresolved, false);
  assert.ok(declared.incidents.some(incident => incident.kind === "contradicting_receipt"));
});

test("A declaration before custody does not make the loot master a holder", () => {
  const result = delivery([{ ...given, id: "custody", to: c.main, recipient: c.memberId },
    { kind: "member_receipt", memberId: a.memberId, id: "member", at: 76 }]);

  assert.deepEqual(result.holders, [a.memberId]);
  assert.deepEqual(result.custody, ["custody"]);
});

test("A confirmed corrective trade uses game order, and a giver can declare the original receipt", () => {
  const trade = { kind: "transfer_given", id: "trade", at: 89, transferId: transfer.id,
    given: { ...given, at: 89, seq: 12 } } satisfies DeliveryFact;

  assert.equal(delivery([wrongGiven, giver, trade], [transfer]).state.kind, "transferred");
  const recorded = { kind: "member_receipt", memberId: a.memberId, id: "reported", at: 82 } satisfies DeliveryFact;
  const to = { ...transfer, originalReceiptId: recorded.id, giver: a.memberId, recipient: b.memberId, recipientMain: b.main };
  assert.equal(delivery([recorded, { ...giver, memberId: a.memberId }, { ...recipient, memberId: b.memberId }], [to]).state.kind, "transferred");
});

test("The sync contract freezes fallback eligibility for every linked raid main", () => {
  const contract = readFileSync(new URL("../../../addon/SYNC.md", import.meta.url), "utf8");

  assert.match(contract, /Include all active members of\s+raid rank who have a linked main/u);
  assert.match(contract, /The same candidate rows supply eligibility for fallback claims/u);
});

test("The sync contract names the chain wire fields and recovery paths", () => {
  const contract = readFileSync(new URL("../../../addon/SYNC.md", import.meta.url), "utf8");

  assert.match(contract, /awarded_at,route/u);
  assert.match(contract, /group_state,lootable,possession/u);
  assert.match(contract, /sends the version of the addon that wrote the saved file as\s+`addon_version`/u);

  for (const label of ["`from_install_id`", "`last_rseq`", "`chain_status`", "`held_copy`", "`candidates`",
    "`chain_exhausted`", 'name = "Taldramir, the Whispering Wood"', "raid_reports = {", "/api/addon/legendary/import",
    "Store the current walk in the saved file separately", "as a late delivery fact"]) {
    assert.ok(contract.includes(label), label);
  }
});

test("The sync contract limits chain messages and unsupported receipts", () => {
  const contract = readFileSync(new URL("../../../addon/SYNC.md", import.meta.url), "utf8");

  assert.match(contract, /accepts `O`, `C`, `CO` and `CS` only from the current\s+authorized writer/u);
  assert.match(contract, /with `how = "master_loot"` from an install of a linked officer that fails the\s+stored package gate has authority `unsupported_master`/u);
  assert.match(contract, /Replay assignment evidence only for closed raids by snapshot version/u);
});
