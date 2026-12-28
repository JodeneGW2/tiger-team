import assert from "node:assert/strict";
import { test } from "node:test";
import type { RawEvent } from "../../src/domain/addon-sync.ts";
import type { AddonJson } from "../../src/stores/addon-wire.ts";
import { legendaryCopyDecisions, legendaryRaidSnapshot } from "../../src/domain/legendary-reconciliation.ts";
import { readLegendaryEvidence } from "../../src/domain/legendary-evidence.ts";
import { run } from "../run-effect.ts";
import { foldLegendaryReport, type ReportEvent } from "@tiger/core/legendary-report";
import { copyKey } from "@tiger/core/legendary-walk";
import { award, claims, DEADLINE, given, INSTALL_ONE, INSTALL_TWO, lootSeen, NAMES, OFFICER_NAMES, openFixture, RAID_END, RAID_START, UPLOAD } from "./addon-fixture.ts";
import * as Match from "effect/Match";

const BOUGH = 266151;

const BEFORE = "2026-09-12T00:00:00.000Z";

const FROZEN = "2026-09-18T16:30:00.000Z";

const AFTER_DEADLINE = "2026-09-19T01:01:00.000Z";

const RELEASE = "0.14.16";

const INSTALL_THREE = "install-three-0123456789";

const STANDIN_ALT = "Stand Alt";

const ENVELOPE = { raid_id: 1, snapshot_id: "snapshot-1", package_id: "p1-1" } as const;

const SHIELD = { slot: "Creature-h-a:1", item: "Shield", itemId: 5001 } as const;

const HELM = { slot: "Creature-h-b:1", item: "Helm", itemId: 8001 } as const;

const RAIDERS = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4] as const;

const GROUP = [...RAIDERS, OFFICER_NAMES.officer, OFFICER_NAMES.standin] as const;

async function openChainGuild() {
  const f = await openFixture();

  f.database.exec(`UPDATE qm_chain_member_history SET at = '2026-09-01T00:00:00.000Z';
    UPDATE qm_chain_character_history SET at = '2026-09-01T00:00:00.000Z';
    UPDATE raids SET title = 'Onyx' WHERE id = 1;`);
  f.database.prepare(`INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
    VALUES (1, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'gm', 'Synthetic test', ?, '2026-09-15T00:00:00.000Z')`).run(BEFORE);
  f.database.prepare("INSERT INTO qm_chain_activation VALUES (1, 'gm', ?, 'Synthetic check records')").run(BEFORE);

  for (const member of ["m1", "m2"] as const) {
    f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'opt_in', 'member', ?, ?)").run(member, member, BEFORE);
  }

  const [officer, standin] = await Promise.all([f.device("officer"), f.device("standin")]);

  await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  await f.data.state(standin.id, FROZEN, { raidId: 1, installId: INSTALL_TWO, addonVersion: RELEASE });

  return { f, officer, standin };
}

function append(rows: RawEvent[], at: number, fields: RawEvent): number {
  const seq = rows.length + 1;

  rows.push({ ...fields, ...ENVELOPE, seq, rseq: seq, at });

  return seq;
}

async function runTakeover(options: {
  readonly oldRoster?: "online" | "offline" | "absent" | "wrong-alt" | "alt-online-main-offline";
  readonly oldLoot?: boolean;
  readonly oldRaidEnd?: boolean;
  readonly handoffAt: number;
  readonly newRosterAt?: number;
  readonly newRosterReceivedAt?: string;
  readonly newRosterOffline?: boolean;
  readonly newRosterWrongAlt?: boolean;
  readonly includeEdge: boolean;
  readonly fromName?: string;
  readonly toName?: string;
  readonly unboundRoster?: {
    readonly at: number;
    readonly online: boolean;
    readonly mode: "unbound-install" | "legacy-envelope" | "bound-missing-rseq";
  };
  readonly extraOfficerInstall?: "bound-only" | "bound-with-loot";
  readonly reverseUpload?: boolean;
  readonly extraCarry?: "last_rseq" | "held_copy";
  readonly withBough?: boolean;
}) {
  const { f, officer, standin } = await openChainGuild();

  try {
    if (options.oldRoster === "wrong-alt" || options.oldRoster === "alt-online-main-offline" || options.newRosterWrongAlt === true) {
      f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (22, 'standin', 'Stand', 'Alt', 'priest', 'holy', 'healer', 0)").run();
    }

    if (options.extraOfficerInstall !== undefined) {
      const laptop = await f.device("officer");

      await f.data.state(laptop.id, FROZEN, { raidId: 1, installId: INSTALL_THREE, addonVersion: RELEASE });

      if (options.extraOfficerInstall === "bound-with-loot") {
        const rowsC: RawEvent[] = [];

        append(rowsC, RAID_START - 1550, { kind: "loot_seen", boss: "Trash", items: [{ slot_key: "Creature-h-c:1", name: "Belt", item_id: 5002, quality: 4 }] });
        await f.data.storeEvents(laptop, INSTALL_THREE, rowsC, UPLOAD);
      }
    }

    const rowsA: RawEvent[] = [];

    if (options.oldRoster !== undefined) {
      const members = Match.value(options.oldRoster).pipe(
        Match.when("absent", () => [...RAIDERS, OFFICER_NAMES.officer].map(name => ({ name, online: true }))),
        Match.when("wrong-alt", () => [...RAIDERS, OFFICER_NAMES.officer, STANDIN_ALT].map(name => ({ name, online: true }))),
        Match.when("alt-online-main-offline", () => [...GROUP.map(name => ({ name, online: name !== OFFICER_NAMES.standin })), { name: STANDIN_ALT, online: true }]),
        Match.orElse(() => GROUP.map(name => ({ name, online: name !== OFFICER_NAMES.standin || options.oldRoster === "online" }))),
      );

      append(rowsA, options.handoffAt >= RAID_START ? RAID_START + 50 : RAID_START - 1700, { kind: "roster", members });
    }

    if (options.oldLoot !== false) {
      append(rowsA, RAID_START - 1600, { kind: "loot_seen", boss: "Trash", items: [{ slot_key: SHIELD.slot, name: SHIELD.item, item_id: SHIELD.itemId, quality: 4 }] });
    }

    const oldRseq = rowsA.length;

    if (options.oldRaidEnd === true) {
      append(rowsA, RAID_START - 1500, { kind: "raid_end", final_rseq: oldRseq + 1, handoffs: [], copies: [] });
    }

    const rowsB: RawEvent[] = [];
    const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: oldRseq };
    const fromName = options.fromName ?? OFFICER_NAMES.officer;

    const toName = options.toName ?? OFFICER_NAMES.standin;

    const handoffFields: Record<string, AddonJson> = options.includeEdge
      ? { kind: "handoff", ...edge, from: fromName, to: toName }
      : { kind: "handoff", from: fromName, to: toName };

    if (options.extraCarry === "last_rseq") handoffFields["last_rseq"] = 1;

    if (options.extraCarry === "held_copy") handoffFields["held_copy"] = `1:Creature-h-d:${BOUGH}:1`;
    append(rowsB, options.handoffAt, handoffFields);

    const rosterAt = options.newRosterAt ?? RAID_START + 100;

    const newRosterMembers = options.newRosterWrongAlt === true
      ? [...RAIDERS, OFFICER_NAMES.officer, STANDIN_ALT].map(name => ({ name, online: true }))
      : GROUP.map(name => ({ name, online: !(options.newRosterOffline === true && name === OFFICER_NAMES.standin) }));

    const rosterSeq = append(rowsB, rosterAt, { kind: "roster", members: newRosterMembers });

    if (options.newRosterReceivedAt !== undefined) {
      append(rowsB, rosterAt + 1, { kind: "roster", members: GROUP.map(name => ({ name, online: true })) });
    }

    const boughKey = `1:Creature-h-d:${BOUGH}:1` as const;

    if (options.withBough === true) {
      const chainFields = { chain_id: 1, attempt: 1, slot_key: "Creature-h-d:1", copy_key: boughKey };

      const seenSeq = append(rowsB, RAID_START + 101, {
        kind: "loot_seen",
        boss: "Boss",
        items: [{ item_id: BOUGH, name: "Twisted Bough of the World Tree", quality: 4, slot_key: "Creature-h-d:1", source_guid: "Creature-h-d", copy_key: boughKey, candidates: [...RAIDERS] }],
      });

      append(rowsB, RAID_START + 101, { ...chainFields, kind: "chain_start", roster_ref: `${INSTALL_TWO}:${rosterSeq}`, loot_seen_ref: `${INSTALL_TWO}:${seenSeq}`, possession: [] });
      append(rowsB, RAID_START + 101, { ...chainFields, kind: "chain_offer", member_id: "m1", main: NAMES.m1, code: "AB23", offer_no: 1, window_sec: 60, deadline: RAID_START + 161 });
      append(rowsB, RAID_START + 102, { ...chainFields, kind: "chain_reply", member_id: "m1", sender: NAMES.m1, code: "AB23", offer_no: 1, answer: "keep", source: "addon", received_at: RAID_START + 102 });
      append(rowsB, RAID_START + 102, { ...chainFields, item_id: BOUGH, name: "Twisted Bough of the World Tree", boss: "Boss", kind: "award", chain: true, winner_member_id: "m1", winner: NAMES.m1, walk: [] });
      append(rowsB, RAID_START + 103, { ...chainFields, item_id: BOUGH, name: "Twisted Bough of the World Tree", kind: "given", how: "master_loot", to: NAMES.m1 });
    }

    const helmBase = { slot_key: HELM.slot, item_id: HELM.itemId, name: HELM.item };
    const decision = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
    const helmAt = Math.max(RAID_START + 110, options.handoffAt + 10);

    append(rowsB, helmAt, { kind: "loot_seen", boss: "Boss", items: [{ ...helmBase, quality: 4 }] });
    append(rowsB, helmAt + 11, {
      kind: "claims",
      ...helmBase,
      batch_id: "batch-1",
      opened_at: helmAt,
      closed_at: helmAt + 11,
      closed_by: "manual",
      multi_slot: false,
      entries: (["m1", "m2"] as const).map(member => ({ name: NAMES[member], claim: "main", source: "lm_proxy", at: helmAt + 10, reason: "" })),
    });
    append(rowsB, helmAt + 12, award(1, 0, { ...HELM, boss: "Boss", order: 1, revision: f.revision(), ...decision.fields }));
    append(rowsB, helmAt + 13, { kind: "given", ...helmBase, to: decision.fields.winner, how: "master_loot" });
    append(rowsB, RAID_END, { kind: "raid_end", final_rseq: rowsB.length + 1, handoffs: options.includeEdge ? [edge] : [], copies: options.withBough === true ? [boughKey] : [] });

    if (options.unboundRoster !== undefined) {
      const unboundOnline = options.unboundRoster.online;
      const members = GROUP.map(name => ({ name, online: name !== OFFICER_NAMES.standin || unboundOnline }));

      if (options.unboundRoster.mode === "bound-missing-rseq") {
        rowsA.push({ kind: "roster", ...ENVELOPE, seq: 99, at: options.unboundRoster.at, members });
      } else {
        const gm = await f.device("gm");

        const row: RawEvent = options.unboundRoster.mode === "unbound-install"
          ? { kind: "roster", ...ENVELOPE, seq: 1, rseq: 1, at: options.unboundRoster.at, members }
          : { kind: "roster", seq: 1, at: options.unboundRoster.at, members };

        await f.data.storeEvents(gm, INSTALL_THREE, [row], UPLOAD);
        assert.equal(f.count(`SELECT COUNT(*) AS n FROM addon_events WHERE raid_id = 1 AND install_id = '${INSTALL_THREE}' AND kind = 'roster'`), 1);
      }
    }

    const uploads = [
      ...(rowsA.length > 0 ? [{ device: officer, installId: INSTALL_ONE, rows: rowsA }] : []),
      { device: standin, installId: INSTALL_TWO, rows: rowsB },
    ];

    for (const upload of options.reverseUpload === true ? uploads.toReversed() : uploads) {
      if (upload.installId === INSTALL_TWO && options.newRosterReceivedAt !== undefined) {
        const roster = upload.rows.filter(row => row["seq"] === rosterSeq);
        const rest = upload.rows.filter(row => row["seq"] !== rosterSeq);
        await f.data.storeEvents(standin, INSTALL_TWO, rest, UPLOAD);
        await f.data.storeEvents(standin, INSTALL_TWO, roster, options.newRosterReceivedAt);
      } else {
        await f.data.storeEvents(upload.device, upload.installId, upload.rows, UPLOAD);
      }
    }

    const snapshot = await run(f.d1, legendaryRaidSnapshot(1));

    assert.ok(snapshot);
    const evidence = await run(f.d1, readLegendaryEvidence(1, snapshot));
    const handoffEvent = evidence.events.find(row => row.installId === INSTALL_TWO && row.kind === "handoff");

    assert.ok(handoffEvent);
    const oldLootEvent = evidence.events.find(row => row.installId === INSTALL_ONE && row.kind === "loot_seen");
    const chainDecision = options.withBough === true ? (await run(f.d1, legendaryCopyDecisions(1))).get(copyKey(1, "Creature-h-d", BOUGH, 1)) : undefined;

    await f.settleAll(AFTER_DEADLINE);
    const helmRow = f.rows("SELECT state, note FROM addon_awards WHERE slot_key = ?", HELM.slot)[0];
    const helmState = helmRow?.["state"] == null ? null : String(helmRow["state"]);
    const helmRefusal = helmRow?.["note"] == null ? null : String(helmRow["note"]);

    return {
      accepted: evidence.accepted(handoffEvent),
      writers: evidence.report.writerStarts.map(start => start.installId),
      reportKind: evidence.report.kind,
      gaps: evidence.report.gaps,
      oldLootTerm: oldLootEvent === undefined ? 0 : evidence.writerTerm(oldLootEvent),
      helmWriter: helmState === "delivered",
      helmRefusal,
      awardStates: f.awardStates().toSorted(),
      attendanceMembers: f.rows("SELECT member_id FROM attendance WHERE raid_id = 1 ORDER BY member_id").map(row => String(row["member_id"])),
      chainState: chainDecision?.state,
      chainWinner: chainDecision?.winner,
    };
  } finally {
    f.database.close();
  }
}

test("the upload deadline applies to roster evidence in both the handoff report and settlement", async t => {
  for (const priorOnline of [false, true]) {
    for (const receivedAt of [DEADLINE, AFTER_DEADLINE]) {
      const expected = receivedAt === DEADLINE ? !priorOnline : priorOnline;

      await t.test(`prior online=${priorOnline}, replacement received ${receivedAt}`, async () => {
        const result = await runTakeover({
          handoffAt: RAID_START + 100, includeEdge: true, oldRoster: priorOnline ? "online" : "offline",
          newRosterOffline: priorOnline, newRosterReceivedAt: receivedAt,
        });

        assert.equal(result.accepted, expected);
        assert.equal(result.helmWriter, expected, result.helmRefusal ?? JSON.stringify(result.awardStates));
      });
    }
  }
});

test("pre-start takeover aligns legendary evidence and settlement across roster states", async t => {
  for (const offset of [-900, -1800, -1]) {
    await t.test(`accepts handoff at start${offset} with no pre-start roster`, async () => {
      const result = await runTakeover({ handoffAt: RAID_START + offset, includeEdge: true });

      assert.equal(result.accepted, true);
      assert.equal(result.helmWriter, true);
      assert.equal(result.helmRefusal, null);
      assert.equal(result.reportKind, "reconciled");
      assert.ok(result.awardStates.includes(`${HELM.slot} delivered`), JSON.stringify(result.awardStates));
    });
  }

  await t.test("a later roster cannot establish a takeover after the raid starts", async () => {
    const result = await runTakeover({ handoffAt: RAID_START + 100, newRosterAt: RAID_START + 105, includeEdge: true });

    assert.equal(result.accepted, false);
    assert.equal(result.helmWriter, false);
    assert.match(result.helmRefusal ?? "", /not the raid's loot writer/u);
  });

  for (const mode of ["offline", "absent"] as const) {
    await t.test(`refuses pre-start takeover when prior roster lists stand-in ${mode}`, async () => {
      const result = await runTakeover({ oldRoster: mode, handoffAt: RAID_START - 900, includeEdge: true });

      assert.equal(result.accepted, false);
      assert.equal(result.helmWriter, false);
      assert.deepEqual(result.writers, [INSTALL_ONE]);
      assert.equal(result.reportKind, "incomplete");
      assert.ok(result.awardStates.includes(`${HELM.slot} conflict`));
    });

    await t.test(`refuses post-start takeover when prior roster lists stand-in ${mode}`, async () => {
      const result = await runTakeover({ oldRoster: mode, handoffAt: RAID_START + 100, newRosterAt: RAID_START + 105, includeEdge: true });

      assert.equal(result.accepted, false);
      assert.equal(result.helmWriter, false);
      assert.deepEqual(result.writers, [INSTALL_ONE]);
    });
  }

  await t.test("uses same-second follow-up roster to override prior roster state", async () => {
    const online = await runTakeover({ oldRoster: "offline", handoffAt: RAID_START - 900, newRosterAt: RAID_START - 900, includeEdge: true });
    const offline = await runTakeover({ oldRoster: "online", handoffAt: RAID_START - 900, newRosterAt: RAID_START - 900, newRosterOffline: true, includeEdge: true });

    assert.equal(online.accepted, true);
    assert.equal(online.helmWriter, true);
    assert.equal(offline.accepted, false);
    assert.equal(offline.helmWriter, false);
  });
});

test("named prior writer without from_install_id preserves prior writer and rejects ambiguity", async t => {
  for (const reverseUpload of [false, true]) {
    await t.test(`preserves unique bound prior writer (${reverseUpload ? "B then A" : "A then B"})`, async () => {
      const result = await runTakeover({ handoffAt: RAID_START - 900, includeEdge: false, reverseUpload, withBough: true });

      assert.equal(result.accepted, true);
      assert.deepEqual(result.writers, [INSTALL_ONE, INSTALL_TWO]);
      assert.equal(result.oldLootTerm, 1);
      assert.equal(result.reportKind, "incomplete");
      assert.deepEqual(result.gaps, [{ installId: INSTALL_ONE, through: 1, unknownTail: true, missing: [], lost: false }]);
      assert.equal(result.helmWriter, true);
      assert.deepEqual([result.chainState, result.chainWinner], ["delivered", "m1"]);
      assert.deepEqual(result.awardStates, [`${SHIELD.slot} conflict`, `${HELM.slot} delivered`]);
    });
  }

  await t.test("reconciles named prior takeover when prior writer closed with raid_end", async () => {
    const result = await runTakeover({ handoffAt: RAID_START - 900, includeEdge: false, oldRaidEnd: true });

    assert.equal(result.accepted, true);
    assert.deepEqual(result.writers, [INSTALL_ONE, INSTALL_TWO]);
    assert.equal(result.oldLootTerm, 1);
    assert.equal(result.reportKind, "reconciled");
  });

  for (const extra of ["bound-only", "bound-with-loot"] as const) {
    await t.test(`refuses ambiguous attribution when prior officer has two bound installs (${extra})`, async () => {
      const result = await runTakeover({ handoffAt: RAID_START - 900, includeEdge: false, extraOfficerInstall: extra });

      assert.equal(result.accepted, false);
      assert.deepEqual(result.writers, [INSTALL_ONE]);
      assert.equal(result.reportKind, "incomplete");
    });
  }

  await t.test("keeps prior writer when an unknown named prior lacks from_install_id", async () => {
    const withPrior = await runTakeover({ handoffAt: RAID_START - 900, includeEdge: false, fromName: "No Addon" });
    const withEarlierClock = await runTakeover({ handoffAt: RAID_START - 1800, includeEdge: false, fromName: "No Addon" });
    const withoutPrior = await runTakeover({ handoffAt: RAID_START - 900, includeEdge: false, fromName: "No Addon", oldLoot: false });

    assert.deepEqual(withPrior.writers, [INSTALL_ONE]);
    assert.equal(withPrior.reportKind, "incomplete");
    assert.deepEqual(withEarlierClock.writers, [INSTALL_ONE]);
    assert.equal(withEarlierClock.reportKind, "incomplete");
    assert.deepEqual(withoutPrior.writers, [INSTALL_TWO]);
    assert.equal(withoutPrior.reportKind, "reconciled");
  });

  await t.test("refuses named prior takeover without from_install_id when prior roster lists stand-in offline", async () => {
    const result = await runTakeover({ oldRoster: "offline", handoffAt: RAID_START - 900, includeEdge: false });

    assert.equal(result.accepted, false);
    assert.equal(result.helmWriter, false);
    assert.match(result.helmRefusal ?? "", /not the raid's loot writer/u);
    assert.deepEqual(result.writers, [INSTALL_ONE]);
    assert.equal(result.reportKind, "incomplete");
  });

  for (const extraCarry of ["last_rseq", "held_copy"] as const) {
    await t.test(`refuses handoff without from_install_id carrying ${extraCarry}`, async () => {
      const result = await runTakeover({ handoffAt: RAID_START - 900, includeEdge: false, extraCarry });

      assert.equal(result.accepted, false);
      assert.deepEqual(result.writers, [INSTALL_ONE]);
    });
  }

  await t.test("foldLegendaryReport preserves earlier loot window against a later unlinked handoff", () => {
    const chain = { raidId: 1, snapshotId: "snapshot-1", minWriterVersion: RELEASE };
    const binding = { raidId: 1, snapshotId: "snapshot-1", dataSchema: 3, addonVersion: RELEASE };
    const bindings = new Map([[INSTALL_ONE, binding], [INSTALL_TWO, binding]]);

    const events: ReportEvent[] = [
      { raidId: 1, installId: INSTALL_ONE, seq: 1, rseq: 1, at: 100, contentKey: "a1", validation: "accepted", content: { kind: "loot_seen", copies: [] } },
      { raidId: 1, installId: INSTALL_TWO, seq: 1, rseq: 1, at: 200, contentKey: "b1", validation: "accepted", content: { kind: "handoff", handoff: { from: null, lastSeen: 0 } } },
    ];

    const result = foldLegendaryReport({ chain, bindings, events, lost: [], evidenceDeadline: 500 });

    assert.deepEqual(result.history, [INSTALL_ONE]);
    assert.equal(result.kind, "incomplete");
  });
});

test("inferred prior takeover closes former writer authority through the handoff second inclusive", async t => {
  for (const lastRseq of [undefined, 0] as const) {
    for (const reverseUpload of [false, true]) {
      await t.test(`closes before/at/after with last_rseq=${String(lastRseq)} (${reverseUpload ? "B then A" : "A then B"})`, async () => {
        const { f, officer, standin } = await openChainGuild();

        try {
          const night = await f.night();
          const beforeItem = { slot: "Creature-cut-1:1", item: "Before Boots", itemId: 6001 };
          const atItem = { slot: "Creature-cut-2:1", item: "At Belt", itemId: 6002 };
          const afterItem = { slot: "Creature-cut-3:1", item: "After Bracers", itemId: 6003 };
          const beforeDecision = night.decide("ordinary", "main", ["m1"]);
          const atDecision = night.decide("ordinary", "main", ["m2"]);
          const afterDecision = night.decide("ordinary", "main", ["m3"]);
          const rowsA: RawEvent[] = [];

          append(rowsA, RAID_START + 50, { kind: "roster", members: GROUP.map(name => ({ name, online: true })) });

          const recordOrdinary = (offset: number, order: number, winner: "m1" | "m2" | "m3", item: typeof beforeItem, fields: typeof beforeDecision.fields) => {
            const seenSeq = append(rowsA, RAID_START + offset - 2, lootSeen(1, offset - 2, "Boss", [item]));

            append(rowsA, RAID_START + offset - 1, claims(1, offset - 1, { ...item, entries: [{ name: NAMES[winner], claim: "main", source: "lm_proxy" }] }));
            const awardSeq = append(rowsA, RAID_START + offset, award(1, offset, { ...item, boss: "Boss", order, revision: f.revision(), ...fields }));
            const givenSeq = append(rowsA, RAID_START + offset, { ...given(1, offset, NAMES[winner], item), how: "master_loot" });

            return { seenId: `${INSTALL_ONE}:${seenSeq}`, awardId: `${INSTALL_ONE}:${awardSeq}`, givenId: `${INSTALL_ONE}:${givenSeq}` };
          };

          const before = recordOrdinary(100, 1, "m1", beforeItem, beforeDecision.fields);
          const at = recordOrdinary(200, 2, "m2", atItem, atDecision.fields);
          const after = recordOrdinary(300, 3, "m3", afterItem, afterDecision.fields);

          const rowsB: RawEvent[] = [];
          const baseTakeover = { kind: "handoff", from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin };
          const takeover: RawEvent = lastRseq === undefined ? baseTakeover : { ...baseTakeover, last_rseq: lastRseq };
          append(rowsB, RAID_START + 200, takeover);
          append(rowsB, RAID_END, { kind: "raid_end", final_rseq: 2, handoffs: [], copies: [] });

          const uploads = [
            { device: officer, installId: INSTALL_ONE, rows: rowsA },
            { device: standin, installId: INSTALL_TWO, rows: rowsB },
          ];

          for (const upload of reverseUpload ? uploads.toReversed() : uploads) {
            await f.data.storeEvents(upload.device, upload.installId, upload.rows, UPLOAD);
          }

          const snapshot = await run(f.d1, legendaryRaidSnapshot(1));

          assert.ok(snapshot);
          const evidence = await run(f.d1, readLegendaryEvidence(1, snapshot));
          const beforeAward = evidence.byID.get(before.awardId);
          const atAward = evidence.byID.get(at.awardId);
          const afterSeen = evidence.byID.get(after.seenId);
          const afterAward = evidence.byID.get(after.awardId);
          const afterGiven = evidence.byID.get(after.givenId);

          assert.ok(beforeAward && atAward && afterSeen && afterAward && afterGiven);
          assert.deepEqual(evidence.report.writerStarts.map(start => start.installId), [INSTALL_ONE, INSTALL_TWO]);
          assert.equal(evidence.report.kind, "incomplete");
          assert.deepEqual(evidence.report.gaps, [{ installId: INSTALL_ONE, through: rowsA.length, unknownTail: true, missing: [], lost: false }]);
          assert.equal(evidence.writerTerm(beforeAward), 1);
          assert.equal(evidence.writerTerm(atAward), 1);
          assert.equal(evidence.writerTerm(afterSeen), 0);
          assert.equal(evidence.writerTerm(afterAward), 0);
          assert.equal(evidence.formerTerm(afterAward), 1);
          assert.equal(evidence.activeTerm(afterGiven), 2);

          await f.settleAll(AFTER_DEADLINE);
          assert.deepEqual(f.awardStates(), [
            `${beforeItem.slot} delivered`,
            `${atItem.slot} delivered`,
            `${afterItem.slot} conflict`,
          ]);
          assert.match(String(f.rows("SELECT note FROM addon_awards WHERE slot_key = ?", afterItem.slot)[0]?.["note"] ?? ""), /not the raid's loot writer/u);
        } finally {
          f.database.close();
        }
      });
    }
  }

  await t.test("preserves explicit last_rseq sequence cutoff across clock skew", async () => {
    const { f, officer, standin } = await openChainGuild();

    try {
      const rowsA: RawEvent[] = [];

      append(rowsA, RAID_START + 50, { kind: "roster", members: GROUP.map(name => ({ name, online: true })) });
      append(rowsA, RAID_START + 100, { kind: "loot_seen", boss: "Boss", items: [{ slot_key: "Creature-skew:1", name: "Shield", item_id: 5001, quality: 4 }] });
      append(rowsA, RAID_START + 300, { kind: "loot_seen", boss: "Boss", items: [{ slot_key: "Creature-skew:2", name: "Belt", item_id: 5002, quality: 4 }] });
      append(rowsA, RAID_START + 150, { kind: "loot_seen", boss: "Boss", items: [{ slot_key: "Creature-skew:3", name: "Ring", item_id: 5003, quality: 4 }] });

      const rowsB: RawEvent[] = [];
      const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: 3 };

      append(rowsB, RAID_START + 200, { kind: "handoff", ...edge, from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin });
      append(rowsB, RAID_END, { kind: "raid_end", final_rseq: 2, handoffs: [edge], copies: [] });

      await f.data.storeEvents(officer, INSTALL_ONE, rowsA, UPLOAD);
      await f.data.storeEvents(standin, INSTALL_TWO, rowsB, UPLOAD);

      const snapshot = await run(f.d1, legendaryRaidSnapshot(1));

      assert.ok(snapshot);
      const evidence = await run(f.d1, readLegendaryEvidence(1, snapshot));
      const second = evidence.byID.get(`${INSTALL_ONE}:2`);
      const third = evidence.byID.get(`${INSTALL_ONE}:3`);
      const fourth = evidence.byID.get(`${INSTALL_ONE}:4`);

      assert.ok(second && third && fourth);
      assert.equal(evidence.writerTerm(second), 1);
      assert.equal(evidence.writerTerm(third), 1);
      assert.equal(evidence.writerTerm(fourth), 0);
      assert.equal(evidence.formerTerm(fourth), 1);
    } finally {
      f.database.close();
    }
  });
});

test("chain handoff requires exact target character online in package-eligible rosters on both report and settlement", async t => {
  for (const mode of ["wrong-alt", "alt-online-main-offline"] as const) {
    await t.test(`refuses post-start takeover when roster shows ${mode}`, async () => {
      const result = await runTakeover({ oldRoster: mode, handoffAt: RAID_START + 100, newRosterAt: RAID_START + 105, includeEdge: true });

      assert.equal(result.accepted, false);
      assert.equal(result.helmWriter, false);
      assert.match(result.helmRefusal ?? "", /not the raid's loot writer/u);
      assert.deepEqual(result.writers, [INSTALL_ONE]);
    });

    await t.test(`refuses pre-start takeover when roster shows ${mode}`, async () => {
      const result = await runTakeover({ oldRoster: mode, handoffAt: RAID_START - 900, includeEdge: true });

      assert.equal(result.accepted, false);
      assert.equal(result.helmWriter, false);
      assert.match(result.helmRefusal ?? "", /not the raid's loot writer/u);
      assert.deepEqual(result.writers, [INSTALL_ONE]);
    });
  }

  await t.test("refuses same-second follow-up roster that lists only the stand-in's alt", async () => {
    const result = await runTakeover({ oldRoster: "online", handoffAt: RAID_START - 900, newRosterAt: RAID_START - 900, newRosterWrongAlt: true, includeEdge: true });

    assert.equal(result.accepted, false);
    assert.equal(result.helmWriter, false);
  });

  await t.test("accepts takeover when handoff names the exact online alt of the officer", async () => {
    const result = await runTakeover({ oldRoster: "wrong-alt", handoffAt: RAID_START + 100, newRosterAt: RAID_START + 105, toName: STANDIN_ALT, includeEdge: true });

    assert.equal(result.accepted, true);
    assert.equal(result.helmWriter, true);
    assert.deepEqual(result.writers, [INSTALL_ONE, INSTALL_TWO]);
  });

  for (const mode of ["unbound-install", "legacy-envelope", "bound-missing-rseq"] as const) {
    await t.test(`ignores post-start online unbound roster (${mode}) on both paths while keeping attendance`, async () => {
      const result = await runTakeover({
        handoffAt: RAID_START + 400,
        newRosterAt: RAID_START + 405,
        includeEdge: true,
        unboundRoster: { at: RAID_START + 50, online: true, mode },
      });

      assert.equal(result.accepted, false);
      assert.equal(result.helmWriter, false);
      assert.match(result.helmRefusal ?? "", /not the raid's loot writer/u);
      assert.deepEqual(result.writers, [INSTALL_ONE]);
      assert.ok(result.attendanceMembers.includes("m1"));
    });
  }

  await t.test("ignores pre-start offline unbound roster on both paths", async () => {
    const result = await runTakeover({
      handoffAt: RAID_START - 900,
      includeEdge: true,
      unboundRoster: { at: RAID_START - 1700, online: false, mode: "unbound-install" },
    });

    assert.equal(result.accepted, true);
    assert.equal(result.helmWriter, true);
    assert.deepEqual(result.writers, [INSTALL_ONE, INSTALL_TWO]);
  });

  await t.test("ignores newer unbound roster when a bound roster already exists", async () => {
    const staysOnline = await runTakeover({
      oldRoster: "online",
      handoffAt: RAID_START + 100,
      newRosterAt: RAID_START + 105,
      includeEdge: true,
      unboundRoster: { at: RAID_START + 80, online: false, mode: "unbound-install" },
    });

    const staysOffline = await runTakeover({
      oldRoster: "offline",
      handoffAt: RAID_START + 100,
      newRosterAt: RAID_START + 105,
      includeEdge: true,
      unboundRoster: { at: RAID_START + 80, online: true, mode: "unbound-install" },
    });

    assert.equal(staysOnline.accepted, true);
    assert.equal(staysOnline.helmWriter, true);
    assert.equal(staysOffline.accepted, false);
    assert.equal(staysOffline.helmWriter, false);
  });

  await t.test("keeps ambiguous and carry-bearing unlinked chain handoffs refused in settlement too", async () => {
    const ambiguous = await runTakeover({ handoffAt: RAID_START - 900, includeEdge: false, extraOfficerInstall: "bound-only" });
    const withCarry = await runTakeover({ handoffAt: RAID_START - 900, includeEdge: false, extraCarry: "last_rseq" });

    assert.equal(ambiguous.accepted, false);
    assert.equal(ambiguous.helmWriter, false);
    assert.equal(withCarry.accepted, false);
    assert.equal(withCarry.helmWriter, false);
  });
});
