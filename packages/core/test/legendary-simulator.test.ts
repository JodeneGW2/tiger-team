import assert from "node:assert/strict";
import { test } from "node:test";
import { canGiveLegendary, legendaryCorrectionRecipient, matchLootCopies, replayLegendaryWalk } from "../src/legendary-walk.ts";
import type { ChainCandidate, CopyKey, LootCopy, LootOpen, WalkEvent, WalkFact } from "../src/legendary-walk.ts";
import { foldLegendaryDelivery } from "../src/legendary-delivery.ts";
import { duplicateLegendaryHolders } from "./legendary-test-helpers.ts";
import type { ChainAward, ChainTransfer, DeliveryFact } from "../src/legendary-delivery.ts";
import { foldLegendaryReport } from "../src/legendary-report.ts";
import type { ReportEvent } from "../src/legendary-report.ts";
import { expectedFallback, expectedOffer, expectedReport } from "./legendary-oracle.ts";
import { legendarySeeds } from "./legendary-seeds.ts";

const item = 266151;

const alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

function simulate(seed: number) {
  let random = seed >>> 0;

  const pick = (limit: number) => {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;

    return Math.floor(random / 0x100000000 * limit);
  };

  const shuffle = <T>(rows: readonly T[]) => {
    const remaining = [...rows];
    const result: T[] = [];

    while (remaining.length > 0) {
      result.push(...remaining.splice(pick(remaining.length), 1));
    }

    return result;
  };

  const candidates = shuffle(Array.from({ length: 9 }, (_, n): ChainCandidate => ({
    memberId: `member-${n}`, main: `main-${n}`, position: n + 1, tier: n < 5 ? "qualified" : "recruit",
    interested: pick(7) !== 0, eligible: pick(7) !== 0, holder: pick(16) === 0, unresolved: pick(15) === 0,
  })));

  const frozen = structuredClone(candidates);
  const copies = new Map<CopyKey, LootCopy["state"]>();
  const physicalBySource = new Map<string, readonly CopyKey[]>();
  const choices = new Map<CopyKey, string>();
  const taken = new Set<string>();
  const passed = new Map<CopyKey, Set<string>>();
  const failed = new Map<CopyKey, Set<string>>();
  const routes = new Map<CopyKey, "chain" | "fallback">();
  const attempts = new Map<CopyKey, number>();
  const missed = new Map<CopyKey, Set<string>>();
  const receipts: { copy: CopyKey; chainId: number; holders: readonly string[] }[] = [];
  const actualHolders = new Map<CopyKey, string>();
  const events: WalkEvent[] = [];
  let step = 0;
  let at = 100;
  let term = 1;
  let seq = 0;
  let codeNumber = 0;
  let state = replayLegendaryWalk(candidates, events);

  const code = () => {
    codeNumber += 1;

    return `K7${alphabet.at(Math.floor(codeNumber / alphabet.length))}${alphabet.at(codeNumber % alphabet.length)}`;
  };

  const check = () => {
    const reordered = shuffle(events);
    assert.deepEqual(replayLegendaryWalk(candidates, reordered), state, "Determinism");
    assert.deepEqual(replayLegendaryWalk(frozen, [...events].reverse()), state, "Replay order");
    assert.deepEqual(replayLegendaryWalk(candidates, [...reordered, ...events]), state, "Idempotency");

    assert.deepEqual(state.status.order, [...physicalBySource.values()].flat(), "Conservation per source");
    const awarded = new Set<string>();

    for (const [key, row] of state.status.copies) {
      assert.ok(copies.has(key), "Conservation");
      assert.deepEqual(row.passes, passed.get(key) ?? new Set(), "Pass belongs to one copy");
      assert.deepEqual(row.failures, failed.get(key) ?? new Set(), "Failure belongs to one copy");
      assert.equal(row.attempt, attempts.get(key), "Attempt count");

      if (row.phase.kind === "awarded") {
        assert.equal(row.phase.winner, choices.get(key), "Oracle recipient");
        assert.ok(!awarded.has(row.phase.winner), "Uniqueness");
        awarded.add(row.phase.winner);
        assert.equal(row.phase.route, routes.get(key), "Allocation route");

      }
    }

    assert.equal(awarded.size, choices.size, "No unexplained or missing award");
    assert.ok(state.status.active === null || state.status.copies.has(state.status.active), "One open walk");
    const missedPasses = state.incidents.flatMap(incident => incident.kind === "missed_pass" ? [`${incident.copy}/${incident.memberId}`] : []);
    const missedInAwards = new Set<string>();

    for (const [key, members] of missed) {
      if (!choices.has(key)) continue;

      for (const member of members) {
        if (!passed.get(key)?.has(member)) missedInAwards.add(`${key}/${member}`);
      }
    }

    assert.deepEqual(new Set(missedPasses), missedInAwards, "Stale status detection");
    assert.ok(state.incidents.every(incident => incident.kind === "missed_pass" || incident.kind === "missing_status"), "Invalid transition");
    const holders = [...actualHolders.values()];
    assert.equal(duplicateLegendaryHolders(receipts).length > 0, new Set(holders).size < holders.length, "Wrong duplicate always opens an incident");
  };

  const push = (fact: WalkFact) => {
    step += 1;
    seq += 1;
    events.push({ at, term, seq, fact, contentKey: `${term}:${seq}` });
    state = replayLegendaryWalk(candidates, events);
    check();
  };

  try {
    for (const source of ["Corpse-1", "Corpse-2"]) {
      const count = 1 + pick(3);
      const keys: CopyKey[] = Array.from({ length: count }, (_, n): CopyKey => `${seed}:${source}:${item}:${n + 1}`);
      const slots = Array.from({ length: count }, (_, n) => n * 2 + 1);
      const opened = matchLootCopies(seed, source, item, slots, []);
      assert.equal(opened.kind, "matched");
      assert.deepEqual(opened.matches.map(match => match.copy.key), keys, "Conservation");

      physicalBySource.set(source, keys);

      for (const key of keys) copies.set(key, "open");
      push({ kind: "loot", copies: keys });

      for (const key of keys) {
        step += 1;
        const known = keys.map((copy, n) => ({ key: copy, number: n + 1, state: copies.get(copy) ?? "open" }));
        const expected = keys.filter(copy => copies.get(copy) !== "removed");
        const reopened = matchLootCopies(seed, source, item, shuffle(expected.map((_, n) => n * 4 + 12)), known);
        assert.equal(reopened.kind, "matched");
        assert.deepEqual(reopened.matches.map(row => row.copy.key), expected, "Conservation after slot changes");

        const roster: LootOpen["roster"] = new Map(candidates.flatMap(member => {
          const condition = pick(8);

          if (condition === 0) return [];

          return [[condition === 1 ? `alt-${member.main}` : member.main, condition === 2 ? "offline" : "online"] as const];
        }));

        const lootable = new Set(pick(5) === 0 ? [] : candidates.flatMap(member => pick(6) > 0 ? [member.main] : []));
        const possession = new Set(candidates.flatMap(member => pick(12) === 0 ? [member.memberId] : []));
        const loot = { roster, lootable, possession };
        let attempt = 1;
        attempts.set(key, attempt);
        push({ kind: "start", copy: key, itemId: item, attempt, loot });
        const passes = new Set<string>();
        passed.set(key, passes);
        const failures = new Set<string>();
        failed.set(key, failures);
        let offerNo = 0;

        while (true) {
          const exclusions = new Set([...passes, ...failures]);
          const member = expectedOffer(frozen, { ...loot, passes: exclusions, taken });

          if (!member) {
            push({ kind: "exhausted", copy: key });
            const selected = pick(3) === 0 ? expectedFallback(frozen, { ...loot, passes: exclusions, taken }) : undefined;

            if (selected) {
              choices.set(key, selected.memberId);
              routes.set(key, "fallback");
              taken.add(selected.memberId);
              copies.set(key, "decided");
            }

            push({ kind: "fallback", copy: key, memberId: selected?.memberId ?? null });
            break;
          }

          offerNo += 1;
          const memberId = member.memberId;
          const main = member.main;
          const open = { number: offerNo, code: code(), memberId, main, deadline: at + 60 };
          push({ kind: "offer", copy: key, offer: open });
          at += 5;

          if (pick(3) === 0) {
            step += 1;
            const keptOutbox = structuredClone(events);
            const rebuilt = replayLegendaryWalk(frozen, keptOutbox);
            assert.deepEqual(rebuilt, state, "Reload replays the kept outbox");
            state = rebuilt;
            check();
          }

          const handoff = pick(7);
          let deadline = open.deadline;
          let truePass = pick(3) === 0;

          if (handoff <= 2) {
            const stale = state.status;

            if (handoff === 2 && truePass) {
              passes.add(memberId);
              push({ kind: "reply", copy: key, code: open.code, number: offerNo, sender: main, memberId, answer: "pass", receivedAt: at });
              passes.delete(memberId);
              const unseen = missed.get(key) ?? new Set();
              unseen.add(memberId);
              missed.set(key, unseen);
              truePass = pick(3) !== 0;
            }

            term += 1;
            seq = 0;
            at += 1;
            push({ kind: "handoff", status: handoff === 0 ? null : stale, heldCopy: key });

            if (handoff === 0) break;

            deadline = at + 60;
            push({ kind: "renew", copy: key, offer: { ...open, deadline } });
          }

          if (truePass) {
            passes.add(memberId);
            push({ kind: "reply", copy: key, code: open.code, number: offerNo, sender: main, memberId, answer: "pass", receivedAt: at });
            at += 1;
            continue;
          }

          if (pick(4) === 0) {
            push({ kind: "reply", copy: key, code: open.code, number: offerNo, sender: main, memberId, answer: "keep", receivedAt: at });
          } else {
            at = deadline;
            push({ kind: "timeout", copy: key, number: offerNo, memberId });
          }

          const earlier = new Set(taken);
          choices.set(key, memberId);
          routes.set(key, "chain");
          taken.add(memberId);
          copies.set(key, "decided");
          push({ kind: "award", copy: key, memberId });
          const latePass = missed.get(key);

          if (latePass?.has(memberId) && pick(3) === 0) {
            const expected = expectedOffer(frozen, { ...loot, passes: new Set([...exclusions, ...latePass]), taken: earlier });
            const actual = legendaryCorrectionRecipient(candidates, events, { term, seq }, latePass);
            assert.equal(actual?.memberId, expected?.memberId, "Corrective recipient");
          }

          assert.ok(canGiveLegendary(state.status, key, candidates));

          if (attempt === 1 && !missed.has(key) && pick(12) === 0) {
            at += 1;
            failures.add(memberId);
            choices.delete(key);
            taken.delete(memberId);
            push({ kind: "fail", copy: key, memberId, proof: { kind: "left_group", at, membership: "absent" } });
            at += 1;
            attempt += 1;
            attempts.set(key, attempt);
            copies.set(key, "open");
            push({ kind: "start", copy: key, itemId: item, attempt, loot });
            continue;
          }

          const award = { copy: key, itemId: item, slots: new Set(["slot"]), winner: memberId, main, installId: `writer-${term}`, at, seq } satisfies ChainAward;
          at += 1;
          const wrong = pick(6) === 0;
          const actual = wrong ? candidates.find(other => other.memberId !== memberId) ?? member : member;
          const given = { kind: "given", id: "original", copy: key, itemId: item, slot: "slot", to: actual.main, recipient: actual.memberId, writerMain: "master", authority: "writer", installId: award.installId, at, seq: seq + 1 } satisfies DeliveryFact;
          const facts: DeliveryFact[] = [given];
          const transfers: ChainTransfer[] = [];
          const evidenceDeadline = at + 1;
          const recovery = !wrong ? pick(5) : 0;
          let holder = actual.memberId;

          if (recovery === 1) {
            const custodian = candidates.find(other => other.memberId !== memberId);
            assert.ok(custodian);
            facts.unshift({ ...given, id: "custody", to: custodian.main, writerMain: custodian.main, recipient: custodian.memberId,
              at: given.at, seq: given.seq });
            facts[1] = { ...given, seq: given.seq + 1 };
          }

          if (recovery === 2) {
            facts[0] = { ...given, at: evidenceDeadline + 4 };
            facts.push({ kind: "member_non_receipt", id: "member", memberId, at: evidenceDeadline + 1 },
              { kind: "non_receipt", id: "officer", memberId, at: evidenceDeadline + 2, reason: "Synthetic lost award" });
          }

          if (wrong && pick(2) === 0) {
            const transfer = { id: "correction", originalReceiptId: given.id, at: at + 1, giver: actual.memberId, recipient: memberId, recipientMain: main };
            transfers.push(transfer);
            const corrected = pick(3);

            if (corrected === 0) facts.push({ id: "impossible", kind: "transfer_impossible", transferId: transfer.id, at: at + 3, reason: "Synthetic trade expired" });
            else {
              facts.push({ id: "giver", kind: "transfer_giver", transferId: transfer.id, memberId: actual.memberId, at: at + 2 });

              if (corrected === 1) facts.push({ id: "recipient", kind: "transfer_recipient", transferId: transfer.id, memberId, at: at + 3 });
              else facts.push({ id: "traded", kind: "transfer_given", at: at + 2, transferId: transfer.id,
                given: { ...given, to: main, recipient: memberId, seq: given.seq + 1, at: at + 2 } });
              holder = memberId;
            }
          }

          actualHolders.set(key, holder);
          const delivery = foldLegendaryDelivery({ award, facts, transfers, evidenceDeadline });
          assert.deepEqual(delivery.holders, [holder], "Physical holder");
          assert.deepEqual(delivery.custody, recovery === 1 ? ["custody"] : []);
          assert.equal(delivery.incidents.some(row => row.kind === "receipt_after_non_receipt"), recovery === 2);
          assert.deepEqual(foldLegendaryDelivery({ award, facts: shuffle([...facts, ...facts]), transfers, evidenceDeadline }), delivery, "Delivery replay and idempotency");
          assert.equal(delivery.incidents.some(incident => incident.kind === "wrong_receipt"), wrong);
          receipts.push({ copy: key, chainId: 1, holders: delivery.holders });
          taken.add(holder);
          copies.set(key, "removed");
          push({ kind: "holder", itemId: item, memberId: holder });
          break;
        }
      }

      assert.equal(keys.filter(key => copies.has(key)).length, count, "Conservation per source");
    }

    const chain = { raidId: seed, snapshotId: `snapshot-${seed}`, minWriterVersion: "1.2.0" };
    const binding = { ...chain, dataSchema: 3, addonVersion: "1.2.0" };
    const bindings = new Map([["one", binding], ["two", binding], ["old", { ...binding, addonVersion: "1.1.0" }]]);

    const record = (installId: string, rseq: number, time: number, content: ReportEvent["content"]): ReportEvent =>
      ({ installId, raidId: seed, rseq, seq: rseq * 2, at: time, validation: "accepted", contentKey: JSON.stringify(content), content });

    const handoff = { from: "one", to: "two", lastSeen: 2 };
    const physicalCopies = [...copies.keys()];

    const upload = [
      record("old", 1, 0, { kind: "loot_seen", copies: physicalCopies }),
      record("one", 1, 1, { kind: "loot_seen", copies: physicalCopies }),
      record("one", 2, 2, { kind: "raid_event" }),
      record("one", 3, 3, { kind: "raid_event" }),
      record("one", 4, 4, { kind: "raid_end", final: 4, handoffs: [], copies: physicalCopies }),
      record("two", 1, 4, { kind: "handoff", handoff }),
      record("two", 2, 5, { kind: "raid_end", final: 2, handoffs: [handoff], copies: physicalCopies }),
    ];

    const rows = shuffle(upload);
    const arrived: ReportEvent[] = [];
    const drop = pick(2) === 0;
    const lost = drop ? [{ installId: "one", at: 101, reason: "Synthetic writer lost" }] : [];

    for (const row of rows) {
      step += 1;

      if (drop && row.installId === "one") continue;

      arrived.push(row, { ...row });
      const input = { chain, bindings, lost, evidenceDeadline: 100, events: arrived };
      const result = foldLegendaryReport(input);

      const oldCutoff = arrived.some(event => event.installId === "two" && event.content.kind === "handoff") &&
        !arrived.some(event => event.installId === "one" && event.rseq > 2) ? 2 : 4;

      const oracle = expectedReport(arrived.flatMap(event => event.installId === "old" ? [] : [{
        writer: event.installId, number: event.rseq, accepted: event.validation === "accepted", contents: event.contentKey,
      }]), [
        { writer: "one", final: oldCutoff, lost: drop, witnessed: arrived.some(event => event.installId === "two") },
        { writer: "two", final: 2, lost: false, witnessed: false },
      ]);

      assert.equal(result.kind, oracle);
      assert.ok(!result.history.includes("old"));
      assert.deepEqual(foldLegendaryReport({ ...input, events: shuffle(arrived) }), result, "Report determinism");
      check();
    }

    step += 1;
    const recovered = foldLegendaryReport({ chain, bindings, lost, evidenceDeadline: 100, events: shuffle([...arrived, ...upload]) });
    assert.equal(recovered.kind, "reconciled", "Late stand-in recovery");
    const missing = upload.find(row => row.installId === "two" && row.rseq === 1);
    assert.ok(missing);

    const changed = pick(2) === 0 ? upload.map(row => row === missing ? { ...row, validation: "refused" as const } : row) :
      [...upload, { ...missing, contentKey: "conflicting handoff" }];

    assert.equal(foldLegendaryReport({ chain, bindings, lost, evidenceDeadline: 100, events: shuffle(changed) }).kind, "incomplete");
    check();
  } catch (error) {
    throw new Error(`Legendary simulator failed at seed ${seed}, step ${step}`, { cause: error });
  }
}

test("Seeded Legendary raids preserve the allocation and report guarantees", () => {
  const runCount = process.env.LEGENDARY_SIM_LONG === "1" ? 8192 : 2048;
  const seeds = new Set([...legendarySeeds, ...Array.from({ length: runCount }, (_, n) => n + 1)]);

  for (const seed of seeds) simulate(seed);
});
