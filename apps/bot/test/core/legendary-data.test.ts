import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buffer } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import { prepareAddonRequest, runAddonSettlementMaintenance } from "../../src/addon-api.ts";
import * as Effect from "effect/Effect";
import { mapItemSeason, pendingSeasonAwards, startSeason } from "../../src/domain/quartermaster.ts";
import { awards, settle } from "../../src/domain/addon-settlement.ts";
import { authenticateAddonDevice, issueLinkCode, readAddonState, redeemLinkCode, storeAddonEvents } from "../../src/domain/addon-sync.ts";
import { readLegendaryState, runLegendaryMemberAction, runLegendaryOfficerAction } from "../../src/domain/legendary-actions.ts";
import { PublicStore } from "../../src/stores/public-store.ts";
import { RAID_BEFORE_SECONDS } from "../../src/stores/addon-wire.ts";
import { assignLegendaryPositions, readLegendaryPositions } from "../../src/domain/legendary-positions.ts";
import { characterAdd, characterMain, characterRemove } from "../../src/domain/member-commands.ts";
import { copyKeySchema } from "../../src/domain/legendary-wire.ts";
import { legendaryCopyDecisions, legendaryRaidSnapshot, replayLegendaryRaid } from "../../src/domain/legendary-reconciliation.ts";
import { raidSnapshot } from "../../src/domain/raid-snapshot.ts";
import { readLegendaryEvidence } from "../../src/domain/legendary-evidence.ts";
import { type AddonState, type RawEvent } from "../../src/domain/addon-sync.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { nextLegendaryCandidate } from "@tiger/core/legendary-walk";
import { readLegendaryUpload, award, claims, given, lootSeen, ALT_OF_M1, DEADLINE, INSTALL_ONE, INSTALL_TWO, NAMES, OFFICER_NAMES, OFFICERS, RAID_CHANNEL, interceptDatabase, openFixture, RAID_END, RAID_START, roster, UPLOAD, type AddonNight, type Raider } from "./addon-fixture.ts";
import { openMigratedDatabase, SqliteD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { legendaryDataSeeds } from "../../../../packages/core/test/legendary-data-seeds.ts";
import { expectedFormerWriterReceipt, expectedMissingHandoff, expectedPassAndReopen, expectedSeededCopies, expectedStoredRaid, expectedTwoBoughHandoff } from "../../../../packages/core/test/legendary-oracle.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runPreparedAddon } from "../run-effect.ts";

const decodeCopyKey = Schema.decodeUnknownSync(copyKeySchema);

const decodeOpening = Schema.decodeUnknownSync(Schema.Struct({ prized: Schema.Array(Schema.String) }));

const decodeReceipts = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ to: Schema.String })));

const decodeStrings = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const decodePort = Schema.decodeUnknownSync(Schema.Struct({ port: positiveInt }));

const decodePositiveInt = Schema.decodeUnknownSync(positiveInt);

const decodeInt = Schema.decodeUnknownSync(Schema.Int);

const decodeNumber = Schema.decodeUnknownSync(Schema.Finite);

const decodeSingleRecord = Schema.decodeUnknownSync(Schema.Tuple([Schema.Record(Schema.String, Schema.Json)]));

const decodeRawEventPair = Schema.decodeUnknownSync(Schema.Tuple([Schema.Array(Schema.Record(Schema.String, Schema.Json)), Schema.Array(Schema.Record(Schema.String, Schema.Json))]));

const decodeReportGaps = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ installId: Schema.String, lost: Schema.Boolean })));

const BEFORE = "2026-09-12T00:00:00.000Z";

const FROZEN = "2026-09-18T16:30:00.000Z";

const NEXT = "2026-09-19T16:30:00.000Z";

const RELEASE = "0.14.16";

const Bough = 266151;

const AFTER_DEADLINE = "2026-09-19T01:01:00.000Z";

const execFileAsync = promisify(execFile);

const marks = ["m1", "m2", "m3", "m4"] as const;

async function guild(t?: TestContext) {
  const f = await openFixture();
  t?.after(() => f.database.close());
  f.database.exec(`UPDATE qm_chain_member_history SET at = '2026-09-01T00:00:00.000Z';
    UPDATE qm_chain_character_history SET at = '2026-09-01T00:00:00.000Z';
    UPDATE raids SET title = 'Onyx' WHERE id = 1;
    INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id)
      VALUES (2, 'Amber', '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic', 40, 'done', 1),
        (3, 'Amber', '2026-09-19T17:00:00Z', '2026-09-19T19:00:00Z', 'Synthetic', 40, 'done', 1);
    INSERT INTO qm_accounts (season_id, ledger, member_id, turn)
      SELECT season_id, ledger, 'm5', MAX(turn) + 1 FROM qm_accounts GROUP BY season_id, ledger;`);
  f.database.prepare(`INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
    VALUES (1, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'gm', 'Test only', ?, '2026-09-15T00:00:00.000Z')`).run(BEFORE);
  f.database.prepare("INSERT INTO qm_chain_activation VALUES (1, 'gm', ?, 'Synthetic check records')").run(BEFORE);

  for (const member of marks) {
    f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'opt_in', 'member', ?, ?)")
      .run(member, member, BEFORE);
  }

  const [onyx, amber] = await Promise.all([f.device("officer"), f.device("standin")]);
  const opening = decodeOpening(JSON.parse(String(f.rows("SELECT opening_order FROM qm_seasons")[0]?.["opening_order"]))).prized;
  const positions = [...opening, "m5"];

  return { f, onyx, amber, positions };
}

function random(seed: number) {
  let state = seed >>> 0;

  return (limit: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;

    return (state >>> 16) % limit;
  };
}

function raidEvents(input: { raidId: number; installId: string; expected: readonly Raider[]; pass: boolean; delivered: boolean; start?: number; roster?: readonly string[]; source?: string }) {
  const { raidId, installId, expected, pass, delivered } = input;
  const start = input.start ?? RAID_START;
  const source = input.source ?? `Creature-test-${raidId}`;
  const slot = `${source}:1`;
  const key = `${raidId}:${source}:${Bough}:1` as const;
  const identity = { chain_id: 1, attempt: 1, slot_key: slot, copy_key: key };
  const item = { name: "Twisted Bough of the World Tree", item_id: Bough, boss: "Nythus" };
  const rows: RawEvent[] = [];

  const add = (kind: string, offset: number, fields: RawEvent) => {
    const seq = rows.length + 1;
    rows.push({ seq, rseq: seq, at: start + offset, kind, ...fields, raid_id: raidId, snapshot_id: `snapshot-${raidId}`, package_id: `p${raidId}-1` });
  };

  const roster = input.roster ?? expected.map(member => NAMES[member]);
  add("roster", 100, { members: roster.map(name => ({ name, online: true })) });
  add("loot_seen", 150, { boss: item.boss, items: [{ ...item, quality: 4, slot_key: slot, source_guid: source, copy_key: key, candidates: [...roster] }] });
  add("chain_start", 181, { ...identity, roster_ref: `${installId}:1`, loot_seen_ref: `${installId}:2`, possession: [] });

  let offered = expected[0];
  let offset = 182;
  let number = 1;
  let code = "AB23";

  assert.ok(offered);
  add("chain_offer", offset, { ...identity, member_id: offered, main: NAMES[offered], code, offer_no: number, window_sec: 60, deadline: start + offset + 60 });

  if (pass) {
    add("chain_reply", offset + 1, { ...identity, member_id: offered, sender: NAMES[offered], code, offer_no: number, source: "whisper", answer: "pass", received_at: start + offset + 1 });
    offered = expected[1];
    assert.ok(offered);
    offset += 2;
    number += 1;
    code = "CD45";
    add("chain_offer", offset, { ...identity, member_id: offered, main: NAMES[offered], code, offer_no: number, window_sec: 60, deadline: start + offset + 60 });
  }

  if (raidId % 2 === 0) add("chain_reply", offset + 2, { ...identity, member_id: offered, sender: NAMES[offered], code, offer_no: number, source: "addon", answer: "keep", received_at: start + offset + 2 });
  else add("chain_timeout", offset + 60, { ...identity, member_id: offered, offer_no: number });
  add("award", offset + 61, { ...item, ...identity, chain: true, winner_member_id: offered, winner: NAMES[offered], walk: [] });
  const given: RawEvent = { ...item, ...identity, how: "master_loot", to: NAMES[offered] };

  if (delivered) add("given", offset + 62, given);
  add("raid_end", RAID_END - RAID_START, { final_rseq: rows.length + 1, handoffs: [], copies: [key] });

  return { rows, key, winner: offered, given };
}

async function simulation(firstPass: boolean, secondPass: boolean, reverse: boolean) {
  const { f, onyx, amber, positions } = await guild();

  try {
    const frozen = await Promise.all([
      f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE }),
      f.data.state(amber.id, FROZEN, { raidId: 2, installId: INSTALL_TWO, addonVersion: RELEASE }),
    ]);

    assert.ok(frozen.every(state => state.schema === 3 && state.chains?.length === 1));
    const before = f.accounts();
    const savedOrder = (await runTestEffect(f.d1, readLegendaryPositions(1))).map(row => ({ member_id: row.member_id, position: row.position, basis: row.basis }));
    assert.deepEqual(savedOrder.map(row => row.member_id), positions);
    const sorted = marks.slice().sort((left, right) => positions.indexOf(left) - positions.indexOf(right));
    const other = sorted.filter((_member, index) => index !== 1);
    const first = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: sorted, pass: firstPass, delivered: true });
    const second = raidEvents({ raidId: 2, installId: INSTALL_TWO, expected: other, pass: secondPass, delivered: true });

    const uploads = [
      { raid: 1, install: INSTALL_ONE, device: onyx, ...first,
        model: expectedStoredRaid(sorted.map(memberId => ({ memberId, main: NAMES[memberId] })), firstPass, first.rows.length) },
      { raid: 2, install: INSTALL_TWO, device: amber, ...second,
        model: expectedStoredRaid(other.map(memberId => ({ memberId, main: NAMES[memberId] })), secondPass, second.rows.length) },
    ];

    for (const raid of reverse ? uploads.toReversed() : uploads) {
      const check = () => {
        assert.equal(f.rows("SELECT state FROM qm_chain_reports WHERE raid_id = ?", raid.raid)[0]?.["state"], raid.model.report());

        const copies = f.rows(`SELECT c.decision ->> '$.state' AS state, c.decision ->> '$.winner' AS winner,
          c.decision ->> '$.main' AS main, c.decision ->> '$.route' AS route, c.decision -> '$.record.receipts' AS receipts
          FROM qm_chain_copies c WHERE c.raid_id = ?`, raid.raid);

        const actual = copies.map(row => ({
          ...row,
          receipts: decodeReceipts(JSON.parse(String(row["receipts"]))).map(receipt => receipt.to),
          holders: f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder' AND copy_key = ?", raid.key).map(holder => holder["member_id"]),
        }));

        assert.deepEqual(actual, raid.model.copies());
      };

      const final = raid.rows.at(-1);
      assert.ok(final);
      await f.data.storeEvents(raid.device, raid.install, [final], UPLOAD);
      raid.model.upload([raid.rows.length]);
      check();

      const beforeDelivery = raid.rows.slice(0, -2);
      await f.data.storeEvents(raid.device, raid.install, beforeDelivery, UPLOAD);
      raid.model.upload(beforeDelivery.map((_row, index) => index + 1));
      check();

      const stored = await f.data.storeEvents(raid.device, raid.install, raid.rows, UPLOAD);
      assert.equal(stored.stored, 1);
      raid.model.upload([raid.rows.length - 1]);
      check();

      const numbers = f.count("SELECT COUNT(*) AS n FROM addon_events");
      const importResult = await f.data.importLegendaryRaid({ actorId: "gm", raidId: raid.raid, installId: raid.install, events: raid.rows, now: UPLOAD });
      assert.equal(importResult.outcome, "imported");
      assert.equal(importResult.outcome === "imported" && importResult.stored, 0);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), numbers);
      assert.ok(await runTestEffect(f.d1, legendaryRaidSnapshot(raid.raid)));
      await runTestEffect(f.d1, replayLegendaryRaid(raid.raid, AFTER_DEADLINE));
      check();
      await f.settlement.settle(raid.raid, AFTER_DEADLINE, { officers: OFFICERS, raid: null });
    }

    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_copies"), 2);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
    assert.deepEqual(f.accounts(), before);
    assert.deepEqual((await runTestEffect(f.d1, readLegendaryPositions(1))).map(row => ({ member_id: row.member_id, position: row.position, basis: row.basis })), savedOrder);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'duplicate_holder'"), first.winner === second.winner ? 1 : 0);

    return f.rows("SELECT copy_key, decision FROM qm_chain_copies ORDER BY copy_key");
  } finally {
    f.database.close();
  }
}

test("D1 raids give one physical copy each and preserve the draw and ledgers in both upload orders", async () => {
  for (const first of [false, true]) {
    for (const second of [false, true]) {
      assert.deepEqual(await simulation(first, second, false), await simulation(first, second, true), `Passes ${first}, ${second}`);
    }
  }
});

function seededPlan(seed: number) {
  const rng = random(seed);
  const copyCount = 1 + rng(3);
  const writerCount = 1 + rng(copyCount);
  const failedFirst = rng(3) === 0;
  const hasFallback = rng(2) === 1;
  const corrected = hasFallback && rng(2) === 1;
  const allocation = failedFirst ? ["m5", "m1", "m4"] as const : ["m1", "m4", "m5"] as const;

  const copies = allocation.slice(0, copyCount).map((chainWinner, index) => {
    const route = hasFallback && index === copyCount - 1 ? "fallback" as const : "chain" as const;
    const slotOffset = rng(3);

    return { chainWinner, route, slotOffset, custody: route === "chain" && rng(2) === 1,
      failed: route === "chain" && index === 0 && failedFirst, corrected: route === "fallback" && corrected };
  });

  return { copies, writerCount };
}

async function replaySeededRaid(seed: number, newestFirst: boolean) {
  const { f, onyx, amber } = await guild();
  const plan = seededPlan(seed);

  try {
    f.database.exec(`INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at)
      SELECT 1, id, 'leave', 'member', id, '2026-09-13T00:00:00Z' FROM members WHERE id IN ('m2','m3');
      INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at)
        VALUES (1, 'm5', 'opt_in', 'member', 'm5', '2026-09-13T00:00:00Z');
      INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, qm_changed_at)
        VALUES ('gm', 'Pine', 'Ridge', 'mage', 'frost', 'ranged', 1, '2026-09-01T00:00:00Z');`);

    const available: { install: string; device: typeof onyx; name: string; rows: RawEvent[] }[] = [
      { install: INSTALL_ONE, device: onyx, name: OFFICER_NAMES.officer, rows: [] },
      { install: INSTALL_TWO, device: amber, name: OFFICER_NAMES.standin, rows: [] },
      { install: "install-three-0123456789", device: await f.device("gm"), name: "Pine Ridge", rows: [] },
    ];

    const writers = available.slice(0, plan.writerCount);

    for (const writer of writers) await f.data.state(writer.device.id, FROZEN, { raidId: 1, installId: writer.install, addonVersion: RELEASE });

    const accounts = f.accounts();
    const nextTurn = f.maxTurn("prized") + 1;
    const expected = expectedSeededCopies(accounts, nextTurn, plan.copies);
    const prized = expectedTwoBoughHandoff(accounts, nextTurn);
    const source = "Creature-seeded";
    const item = { item_id: Bough, name: "Twisted Bough of the World Tree", boss: "Nythus" };
    const copies = plan.copies.map((_copy, index) => `1:${source}:${Bough}:${index + 1}` as const);
    const slots: string[] = [];
    const carry: RawEvent[] = [];
    const lootOpen: RawEvent[] = [];
    const offers: RawEvent[] = [];
    const failures: RawEvent[] = [];
    const holders: RawEvent[] = [];
    const codes: string[] = [];
    const handoffs: RawEvent[] = [];
    let clock = RAID_START + 100;
    let previous: (typeof writers)[number] | undefined;

    for (const [index, copy] of plan.copies.entries()) {
      const writer = writers[Math.min(index, writers.length - 1)];
      const key = copies[index];
      assert.ok(writer && key);

      const record = (body: RawEvent, at = clock++) => {
        const seq = writer.rows.length + 1;
        writer.rows.push({ ...body, raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1", seq, rseq: seq, at });

        return { ref: `${writer.install}:${seq}`, at };
      };

      if (previous !== undefined && previous !== writer) {
        const edge = { from_install_id: previous.install, to_install_id: writer.install, last_rseq: previous.rows.length };
        handoffs.push(edge);
        record({ kind: "roster", members: [{ name: writer.name, online: true }] });
        record({ kind: "handoff", ...edge, from: previous.name, to: writer.name,
          chain_status: { copies: copies.map((copy_key, position) => carry[position] ??
            { copy_key, slot_key: slots[position] ?? "", chain_id: 1, attempt: 1, state: "seen" }),
          loot_open: [...lootOpen], offers: [...offers], passes: [], failures: [...failures], holders: [...holders], codes: [...codes] } });
      }

      previous = writer;
      const wanted = copy.route === "fallback" ? ["m2", "m3"] as const : copy.failed ? ["m4", "m5"] as const : [copy.chainWinner];
      const online = (member: string) => !copy.custody || (member !== copy.chainWinner && !(copy.failed && member === "m4"));
      const roster = record({ kind: "roster", members: wanted.map(member => ({ name: NAMES[member], online: online(member) })) });

      const items = copies.slice(index).map((copy_key, offset) => {
        const slot_key = `${source}:${1 + index * 10 + offset + copy.slotOffset}`;
        slots[index + offset] = slot_key;

        return { ...item, slot_key, source_guid: source, copy_key, quality: 4 };
      });

      const seen = record({ kind: "loot_seen", boss: item.boss, items });
      const slot = slots[index];
      assert.ok(slot);
      const identity = { copy_key: key, chain_id: 1, slot_key: slot, attempt: 1 };

      lootOpen.push(...wanted.map(member_id => ({ copy_key: key, member_id, main: NAMES[member_id],
        group_state: online(member_id) ? "online" : "offline", possession: false })));
      record({ ...identity, kind: "chain_start", roster_ref: roster.ref, loot_seen_ref: seen.ref, possession: [] });

      const keep = (member: Raider, attempt: number) => {
        const code = `Q${codes.length + 2}QM`;
        const offer_no = offers.filter(row => row["copy_key"] === key).length + 1;
        codes.push(code);
        const offer = { ...identity, attempt, member_id: member, main: NAMES[member], code, offer_no, deadline: clock + 60 };
        offers.push(offer);
        record({ ...offer, kind: "chain_offer", window_sec: 60 });
        record({ ...offer, kind: "chain_reply", sender: NAMES[member], answer: "keep", source: "addon", received_at: clock });

        return record({ ...identity, ...item, attempt, kind: "award", chain: true, winner_member_id: member, winner: NAMES[member], walk: [] });
      };

      const receipt = { ...identity, ...item, kind: "given", how: "master_loot" };

      if (copy.route === "fallback") {
        record({ ...identity, kind: "chain_exhausted" });
        const fields = { slot, item: item.name, itemId: Bough };
        const { winner, loser } = prized;
        const group = "recruit main";
        record({ ...claims(1, 0, { ...fields, entries: [winner, loser].map(member => ({ name: NAMES[member], claim: "main" })) }), ...identity });

        const numbers = (next: number) => [winner, loser].map(member => {
          const turn = Number(accounts.find(row => row.startsWith(`prized ${member} `))?.split(" ")[3]);

          return { name: NAMES[member], claim: "main" as const, group, included: true, credit_before: "0/1", turn_before: turn,
            credit_after: member === winner ? "-1/2" : "1/2", turn_after: member === winner ? next : turn };
        });

        const fieldsWithWinner = { ...fields, order: 1, boss: item.boss, winner: NAMES[winner], revision: f.revision(),
          ledger: "prized" as const, contested: true, selectedGroup: group };

        record({ ...award(1, 0, { ...fieldsWithWinner, claimants: numbers(copy.corrected ? nextTurn + 1 : nextTurn) }), ...identity });
        record({ ...receipt, to: NAMES[winner] });

        if (copy.corrected) record({ ...award(1, 0, { ...fieldsWithWinner, claimants: numbers(nextTurn), corrected: 2 }), ...identity });
        continue;
      }

      if (copy.failed) {
        keep("m4", 1);

        if (copy.custody) record({ ...receipt, to: writer.name });
        const gone = record({ kind: "roster", members: [{ name: NAMES[copy.chainWinner], online: true }] });
        record({ ...identity, kind: "chain_fail", member_id: "m4",
          evidence: { kind: "left_group", roster_ref: gone.ref, at: gone.at } });
        failures.push({ copy_key: key, member_id: "m4", evidence_kind: "left_group", roster_ref: gone.ref, at: gone.at });
        record({ ...identity, attempt: 2, kind: "chain_start", roster_ref: roster.ref, loot_seen_ref: seen.ref, possession: [] });
      }

      const attempt = copy.failed ? 2 : 1;
      const awarded = keep(copy.chainWinner, attempt);

      if (copy.custody && !copy.failed) record({ ...receipt, attempt, to: writer.name });
      record({ ...receipt, attempt, how: copy.custody ? "trade" : "master_loot", to: NAMES[copy.chainWinner] });
      carry.push({ ...identity, attempt, state: "delivered", winner_member_id: copy.chainWinner, awarded_at: awarded.at, route: "chain" });
      holders.push({ chain_id: 1, member_id: copy.chainWinner });
    }

    for (const writer of writers) {
      const seq = writer.rows.length + 1;
      writer.rows.push({ kind: "raid_end", seq, rseq: seq, at: RAID_END, final_rseq: seq,
        raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1", handoffs, copies });
    }

    for (const [index, writer] of (newestFirst ? writers.toReversed() : writers).entries()) {
      if (newestFirst) {
        const last = writer.rows.at(-1);
        assert.ok(last);
        await f.data.storeEvents(writer.device, writer.install, [last], UPLOAD);

        if (index === 0) assert.deepEqual(f.rows("SELECT state FROM qm_chain_reports"), [{ state: "incomplete" }]);
      } else {
        for (const [step, event] of writer.rows.entries()) {
          if (event["kind"] === "raid_end") break;

          if (["chain_start", "award", "given", "chain_fail"].includes(String(event["kind"]))) {
            await f.data.storeEvents(writer.device, writer.install, writer.rows.slice(0, step + 1), UPLOAD);
          }
        }
      }

      await f.data.storeEvents(writer.device, writer.install, writer.rows, UPLOAD);
      assert.equal((await f.data.storeEvents(writer.device, writer.install, writer.rows, UPLOAD)).stored, 0);
    }

    const decisions = await runTestEffect(f.d1, legendaryCopyDecisions(1));
    assert.deepEqual([...decisions.keys()], copies);
    assert.deepEqual([...decisions.values()].map(row => ({ state: row.state, winner: row.winner, route: row.route })), expected.copies);
    const fallback = [...decisions.values()].find(row => row.route === "fallback");

    if (fallback !== undefined) {
      assert.ok(fallback.allowed.includes("m2") && fallback.allowed.includes("m3"));

      for (const earlier of expected.copies.filter(row => row.route === "chain")) {
        assert.ok(earlier.winner !== undefined && !fallback.allowed.includes(earlier.winner));
      }
    }

    assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder' ORDER BY copy_key").map(row => row["member_id"]), expected.holders);
    assert.deepEqual(f.rows("SELECT state, history FROM qm_chain_reports"), [{ state: "reconciled", history: JSON.stringify(writers.map(row => row.install)) }]);
    assert.deepEqual(f.rows("SELECT kind FROM qm_chain_incidents"), []);
    await f.settleAll(AFTER_DEADLINE);
    assert.deepEqual(f.rows("SELECT winner_id, prized FROM qm_drops"), expected.drops);
    assert.deepEqual(f.accounts(), expected.accounts);

    const transitions = f.rows(`WITH steps AS (
      SELECT copy_key, id, CASE WHEN state ->> '$.state' = 'unresolved'
        AND json_array_length(state, '$.record.custody') > 0 THEN 'custody' ELSE state ->> '$.state' END AS state
      FROM qm_chain_copy_states
    ), transitions AS (
      SELECT COALESCE(LAG(state) OVER (PARTITION BY copy_key ORDER BY id), 'missing') AS before, state AS after FROM steps
    ) SELECT DISTINCT before, after FROM transitions WHERE before <> after`).map(row => `${String(row["before"])}:${String(row["after"])}`);

    return { transitions, decisions: [...decisions.values()] };
  } finally {
    f.database.close();
  }
}

test("Seeded SQLite replays recover varied raid and copy states", async t => {
  const transitions = new Set<string>();

  for (const seed of legendaryDataSeeds) {
    try {
      const ordered = await replaySeededRaid(seed, false);
      const reversed = await replaySeededRaid(seed, true);
      assert.deepEqual(reversed.decisions, ordered.decisions);

      for (const transition of [...ordered.transitions, ...reversed.transitions]) transitions.add(transition);
    } catch (error) {
      throw new Error(`Legendary SQLite seed ${seed}`, { cause: error });
    }
  }

  t.diagnostic(`${legendaryDataSeeds.length} seeds, ${transitions.size} distinct state transitions`);
  assert.ok(transitions.size >= 8);
  assert.ok(transitions.has("unresolved:custody"));
  assert.ok(transitions.has("custody:delivered"));
  assert.ok(transitions.has("unresolved:failed"));
});

test("A missing upload stays in the next frozen record when the earlier winner raids on an alt", async t => {
  const { f, onyx, amber, positions } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  f.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (3, 'm1', 9, 'in', ?)").run(FROZEN);
  const later = await f.data.state(amber.id, NEXT, { raidId: 3, installId: INSTALL_TWO, addonVersion: RELEASE });
  assert.deepEqual(later.unreported_raids, [1]);
  const ordered = marks.filter(member => member !== "m1").sort((left, right) => positions.indexOf(left) - positions.indexOf(right));

  const planned = raidEvents({ raidId: 3, installId: INSTALL_TWO, expected: ordered, pass: false, delivered: true,
    start: RAID_START + 86_400, roster: [ALT_OF_M1, ...ordered.map(member => NAMES[member])] });

  await f.data.storeEvents(amber, INSTALL_TWO, planned.rows, "2026-09-19T19:10:00.000Z");
  const prior = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  await f.data.importLegendaryRaid({ actorId: "gm", raidId: 1, installId: INSTALL_ONE, events: prior.rows, now: "2026-09-19T20:00:00.000Z" });
  const record = (await runTestEffect(f.d1, legendaryCopyDecisions(3))).get(planned.key);

  assert.equal(record?.winner, ordered[0]);
  assert.deepEqual(record?.unreported, [1]);
  assert.equal(f.rows("SELECT state FROM qm_chain_reports WHERE raid_id = 1")[0]?.["state"], "reconciled");
});

test("The member and an officer close a lost delivery and a late receipt opens its own incident", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
  await f.data.storeEvents(onyx, INSTALL_ONE, run.rows.slice(0, -1), UPLOAD);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_member_notices WHERE kind = 'unresolved' AND member_id = 'm1'"), 1);
  const member = { memberId: "m1", now: AFTER_DEADLINE, key: "member-nonreceipt" };
  const officer = { memberId: "officer", now: AFTER_DEADLINE, key: "officer-nonreceipt" };
  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, officer, "taldramir", { action: "non_receipt", copy: run.key, reason: "Synthetic lost copy" }));
  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.state, "unresolved");
  await runTestEffect(f.d1, runLegendaryMemberAction(member, "taldramir", { action: "non_receipt", copy: run.key }));
  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, officer, "taldramir", { action: "non_receipt", copy: run.key, reason: "Synthetic lost copy" }));
  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.state, "non_receipt");
  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { ...officer, key: "writer-lost" }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" }));
  assert.equal(f.rows("SELECT state FROM qm_chain_reports WHERE raid_id = 1")[0]?.["state"], "reported_with_gap");

  const next = await f.data.state(onyx.id, NEXT, { raidId: 3, installId: INSTALL_ONE, addonVersion: RELEASE });

  assert.deepEqual(next.raid_reports?.find(report => report.raid_id === 1), {
    raid_id: 1, state: "reported_with_gap",
    writers: [{ install_id: INSTALL_ONE, through_rseq: run.rows.length - 1, unknown_tail: true, lost: true, missing: [] }],
  });

  const [end] = run.rows.slice(-1);
  assert.ok(end);
  const seq = run.rows.length + 1;
  const receipt = { ...end, ...run.given, seq, rseq: seq, kind: "given", at: RAID_END + 15, how: "trade" };

  await f.data.importLegendaryRaid({ actorId: "gm", raidId: 1, installId: INSTALL_ONE, events: [end, receipt], now: "2026-09-19T18:00:00.000Z" });
  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.state, "delivered");
  assert.equal(f.rows("SELECT state FROM qm_chain_reports WHERE raid_id = 1")[0]?.["state"], "reconciled");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'receipt_after_non_receipt'"), 1);
});

test("A custody receipt removes one physical slot when the corpse opens again", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  const source = "Creature-test-1";
  const second = `1:${source}:${Bough}:2` as const;
  const secondSlot = { item_id: Bough, name: "Twisted Bough of the World Tree", quality: 4, slot_key: `${source}:2`, source_guid: source, copy_key: second };

  const rows = run.rows.flatMap(row => {
    switch (row["kind"]) {
      case "loot_seen":
        return [{ ...row, items: [{ ...secondSlot, slot_key: `${source}:1`, copy_key: run.key }, secondSlot] }];
      case "given":
        return [{ ...row, to: OFFICER_NAMES.officer }];
      case "raid_end":
        return [];
      default:
        return [row];
    }
  });

  const seq = rows.length + 1;
  const envelope = { raid_id: 1, snapshot_id: "snapshot-1", package_id: "p1-1" };

  rows.push({ ...envelope, seq, rseq: seq, at: RAID_START + 260, kind: "loot_seen", boss: "Nythus",
    items: [{ ...secondSlot, slot_key: `${source}:3` }] });
  rows.push({ ...envelope, seq: seq + 1, rseq: seq + 1, at: RAID_END, kind: "raid_end",
    final_rseq: seq + 1, handoffs: [], copies: [run.key, second] });

  await f.data.storeEvents(onyx, INSTALL_ONE, rows, UPLOAD);
  const decisions = await runTestEffect(f.d1, legendaryCopyDecisions(1));

  assert.equal(decisions.get(run.key)?.state, "unresolved");
  assert.equal(decisions.get(second)?.state, "seen");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'invalid_copy'"), 0);
  assert.equal(f.rows("SELECT state FROM qm_chain_reports WHERE raid_id = 1")[0]?.["state"], "reconciled");
});

test("Physical receipts before an award and after a proven failure make holders", async t => {
  for (const atPhase of ["seen", "open", "failed"]) {
    await t.test(atPhase, async subtest => {
      const { f, onyx } = await guild(subtest);

      await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
      const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
      const envelope = { raid_id: 1, snapshot_id: "snapshot-1", package_id: "p1-1" };

      const rows = run.rows.slice(0, Match.value(atPhase).pipe(
        Match.when("seen", () => 2),
        Match.when("open", () => 4),
        Match.orElse(() => -1),
      ));

      const add = (event: RawEvent) => rows.push({ ...envelope, ...event, seq: rows.length + 1, rseq: rows.length + 1 });

      if (atPhase === "failed") {
        add({ kind: "roster", at: RAID_START + 250, members: [{ name: NAMES.m2, online: true }] });
        add({ ...run.given, kind: "chain_fail", at: RAID_START + 251, member_id: "m1",
          evidence: { kind: "left_group", at: RAID_START + 250, roster_ref: `${INSTALL_ONE}:${rows.length}` } });
      }

      const member = atPhase === "failed" ? "m1" : "m2";
      add({ ...run.given, to: NAMES[member], kind: "given", at: RAID_START + 252 });
      add({ kind: "raid_end", at: RAID_END, final_rseq: rows.length + 1, handoffs: [], copies: [run.key] });
      await f.data.storeEvents(onyx, INSTALL_ONE, rows, UPLOAD);

      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder'"), [{ member_id: member }]);
      assert.deepEqual(f.rows("SELECT kind FROM qm_chain_incidents ORDER BY kind"), atPhase === "failed"
        ? [{ kind: "receipt_after_failure" }] : [{ kind: "wrong_receipt" }]);
      assert.equal(f.rows("SELECT state FROM qm_chain_reports")[0]?.["state"], "reconciled");
    });
  }
});

test("A held copy keeps physical master loot from a writer or a backup", async t => {
  for (const takeover of [true, false]) {
    await t.test(takeover ? "writer after a handoff without status" : "backup without a handoff", async subtest => {
      const { f, onyx, amber } = await guild(subtest);

      await bindBothWriters({ f, onyx, amber });
      const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
      await f.data.storeEvents(onyx, INSTALL_ONE, run.rows.slice(0, 4), UPLOAD);
      const envelope = { raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1" };
      const rows: RawEvent[] = [];

      if (takeover) {
        rows.push({ ...envelope, seq: 1, rseq: 1, kind: "roster", at: RAID_START + 299, members: [{ name: OFFICER_NAMES.standin, online: true }] });
        rows.push({ ...envelope, seq: 2, rseq: 2, kind: "handoff", at: RAID_START + 300, from_install_id: INSTALL_ONE,
          last_rseq: 4, from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin, held_copy: run.key });
      }

      const seq = rows.length + 1;
      rows.push({ ...envelope, ...run.given, seq, rseq: seq, kind: "given", how: "manual_unclaimed", at: RAID_START + 301, to: NAMES.m3 });
      await f.data.storeEvents(amber, INSTALL_TWO, rows, UPLOAD);
      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [], "a manual note does not establish possession");
      rows.push({ ...envelope, ...run.given, seq: seq + 1, rseq: seq + 1, kind: "given", at: RAID_START + 302, to: NAMES.m2 });
      await f.data.storeEvents(amber, INSTALL_TWO, rows, UPLOAD);
      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: "m2" }]);
      assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.winner, null);
      const incident = takeover ? "wrong_receipt" : "non_writer_given";
      assert.equal(f.rows("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = ?", incident)[0]?.["n"], 1);
    });
  }
});

test("Backup receipts in the same second keep install sequence order", async t => {
  const { f, onyx, amber } = await guild(t);

  await bindBothWriters({ f, onyx, amber });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
  await f.data.storeEvents(onyx, INSTALL_ONE, run.rows, UPLOAD);

  const events = [2, 1].map(seq => ({ ...run.given, raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1",
    seq, rseq: seq, kind: "given", at: RAID_START + 300, to: NAMES.m2 }));

  await f.data.storeEvents(amber, INSTALL_TWO, events, UPLOAD);
  const result = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key);
  assert.deepEqual(result?.record.receipts.map(row => row.id), [`${INSTALL_TWO}:1`, `${INSTALL_TWO}:2`]);
  assert.deepEqual(f.rows("SELECT member_id, evidence FROM qm_chain_active_holders ORDER BY evidence"),
    [{ member_id: "m2", evidence: `${INSTALL_TWO}:1` }, { member_id: "m2", evidence: `${INSTALL_TWO}:2` }]);
});

test("Two Boughs keep their custody trade and corrected prized booking across a handoff", async t => {
  for (const order of ["B then A", "A then B", "interrupted and repeated", "after writer end"]) {
    await t.test(order, async subtest => {
      const { f, onyx, amber } = await guild(subtest);

      f.database.exec(`INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at)
          SELECT 1, id, 'leave', 'member', id, '2026-09-13T00:00:00Z' FROM members WHERE id IN ('m2','m3','m4')`);
      await bindBothWriters({ f, onyx, amber });
      const before = f.accounts();
      const expected = expectedTwoBoughHandoff(before, f.maxTurn("prized") + 1);
      const { winner, loser } = expected;
      const turn = (member: string) => Number(before.find(row => row.startsWith(`prized ${member} `))?.split(" ")[3]);
      const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
      const source = "Creature-test-1";
      const second = `1:${source}:${Bough}:2` as const;
      const firstSlot = `${source}:1`;
      const slot = `${source}:3`;
      const laterSlot = `${source}:4`;
      const name = "Twisted Bough of the World Tree";
      const item = { item_id: Bough, name, boss: "Nythus" };
      const loot = { ...item, source_guid: source, quality: 4, copy_key: second };
      const first = { chain_id: 1, attempt: 1, slot_key: firstSlot, copy_key: run.key };
      const fallback = { chain_id: 1, attempt: 1, slot_key: slot, copy_key: second };

      const writerA = run.rows.slice(0, -1).map(row => {
        if (row["kind"] === "roster") return { ...row, members: [{ name: NAMES.m1, online: false }] };

        if (row["kind"] === "loot_seen") return { ...row, items: [
          { ...loot, copy_key: run.key, slot_key: firstSlot },
          { ...loot, slot_key: `${source}:2` },
        ] };

        if (row["kind"] === "given") return { ...row, to: OFFICER_NAMES.officer };

        return row;
      });

      const custodyEnd = writerA.length;
      const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: custodyEnd };

      const afterEnd = order === "after writer end";

      if (!afterEnd) appendRaidEvent(writerA, 400, { ...run.given, kind: "given", how: "trade" });
      appendRaidEvent(writerA, RAID_END - RAID_START, { kind: "raid_end", final_rseq: writerA.length + 1, copies: [run.key, second], handoffs: [edge] });

      if (afterEnd) appendRaidEvent(writerA, RAID_END - RAID_START + 5, { ...run.given, kind: "given", how: "trade" });
      const writerB: RawEvent[] = [];
      appendRaidEvent(writerB, 300, { kind: "roster", members: [OFFICER_NAMES.standin, NAMES.m2, NAMES.m3].map(main => ({ name: main, online: true })) });
      appendRaidEvent(writerB, 300, { kind: "handoff", ...edge, from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin,
        chain_status: {
          copies: [
            { ...first, state: "awarded", custody: true, winner_member_id: "m1", awarded_at: RAID_START + 243, route: "chain" },
            { ...fallback, slot_key: `${source}:2`, state: "seen" },
          ],
          loot_open: [{ copy_key: run.key, member_id: "m1", main: NAMES.m1, group_state: "offline", possession: false }],
          offers: [{ ...first, offer_no: 1, code: "AB23", member_id: "m1", main: NAMES.m1, deadline: RAID_START + 242 }],
          passes: [], failures: [], holders: [], codes: ["AB23"],
        } });
      appendRaidEvent(writerB, 301, { kind: "loot_seen", boss: item.boss, items: [{ ...loot, slot_key: slot }] });
      appendRaidEvent(writerB, 302, { ...fallback, kind: "chain_start", roster_ref: `${INSTALL_TWO}:1`, loot_seen_ref: `${INSTALL_TWO}:3`, possession: [] });
      appendRaidEvent(writerB, 303, { ...fallback, kind: "chain_exhausted" });
      const fields = { slot, item: name, itemId: Bough };
      const group = "recruit main";

      const claimantRows = [winner, loser].map(member => ({
        name: NAMES[member], claim: "main" as const, group, included: true, credit_before: "0/1", turn_before: turn(member),
        credit_after: member === winner ? "-1/2" : "1/2", turn_after: member === winner ? expected.nextTurn : turn(member),
      }));

      appendRaidEvent(writerB, 305, { ...claims(1, 0, { ...fields, entries: [NAMES.m1, NAMES.m2, NAMES.m3].map(main => ({ name: main, claim: "main" })) }), ...fallback });

      const awardFields = { ...fields, boss: item.boss, order: 1, winner: NAMES[winner], revision: f.revision(),
        ledger: "prized" as const, contested: true, selectedGroup: group };

      const firstNumbers = claimantRows.map(row => row.name === NAMES[winner] ? { ...row, turn_after: expected.nextTurn + 1 } : row);

      appendRaidEvent(writerB, 306, { ...award(1, 0, { ...awardFields, claimants: firstNumbers }), ...fallback });

      appendRaidEvent(writerB, 320, { kind: "loot_seen", boss: item.boss, items: [{ ...loot, slot_key: laterSlot }] });
      appendRaidEvent(writerB, 321, { ...fallback, ...item, slot_key: laterSlot, kind: "given", how: "master_loot", to: NAMES[winner] });
      appendRaidEvent(writerB, 322, { ...award(1, 0, { ...awardFields, claimants: claimantRows, corrected: 2 }), ...fallback });
      appendRaidEvent(writerB, RAID_END - RAID_START, { kind: "raid_end", final_rseq: writerB.length + 1, copies: [run.key, second], handoffs: [edge] });

      if (order === "B then A" || afterEnd) await f.data.storeEvents(amber, INSTALL_TWO, writerB, UPLOAD);

      if (order !== "B then A") await f.data.storeEvents(onyx, INSTALL_ONE, writerA.slice(0, custodyEnd), UPLOAD);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder' AND copy_key = '1:Creature-test-1:266151:1'"), 0);

      if (order === "interrupted and repeated") {
        await f.data.storeEvents(amber, INSTALL_TWO, writerB.slice(0, 4), UPLOAD);
        assert.equal(f.rows("SELECT state FROM qm_chain_reports")[0]?.["state"], "incomplete");
      }

      if (order === "interrupted and repeated") await f.data.storeEvents(amber, INSTALL_TWO, writerB, UPLOAD);

      await f.data.storeEvents(onyx, INSTALL_ONE, writerA, UPLOAD);

      if (order === "A then B") await f.data.storeEvents(amber, INSTALL_TWO, writerB, UPLOAD);

      if (order === "interrupted and repeated") {
        assert.equal((await f.data.storeEvents(amber, INSTALL_TWO, writerB, UPLOAD)).stored, 0);
        assert.equal((await f.data.storeEvents(onyx, INSTALL_ONE, writerA, UPLOAD)).stored, 0);
      }

      const decisions = await runTestEffect(f.d1, legendaryCopyDecisions(1));
      assert.deepEqual([...decisions.values()].map(decision => ({ state: decision.state, winner: decision.winner, route: decision.route })), expected.copies);
      assert.ok(!decisions.get(second)?.allowed.includes("m1"));
      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder' ORDER BY copy_key").map(row => row["member_id"]), expected.holders);
      assert.deepEqual(f.rows("SELECT state, history FROM qm_chain_reports"), [{ state: "reconciled", history: JSON.stringify([INSTALL_ONE, INSTALL_TWO]) }]);
      assert.deepEqual(f.rows("SELECT kind FROM qm_chain_incidents"), []);
      await f.settleAll(AFTER_DEADLINE);
      assert.deepEqual(f.rows("SELECT winner_id, prized FROM qm_drops"), expected.drops);
      assert.deepEqual(f.accounts(), expected.accounts);
    });
  }
});

function renderLegendaryPackage(directory: string, writer: "a" | "b", state: AddonState) {
  const source = join(directory, `state-${writer}.json`);
  const data = join(directory, `data-${writer}.lua`);
  writeFileSync(source, JSON.stringify(state));
  execFileSync("go", ["-C", "tools/qm-uploader", "test", "./internal/syncer", "-count=1", "-run", "^TestLegendaryRenderRaidPackage$"],
    { env: { ...process.env, QM_LEGENDARY_STATE: source, QM_LEGENDARY_DATA: data }, stdio: "inherit" });

  return data;
}

function installedAddonVersion(): string {
  const toc = readFileSync(new URL("../../../../addon/TigerQuartermaster/TigerQuartermaster.toc", import.meta.url), "utf8");
  const version = /^## Version:\s*(\d+\.\d+\.\d+)\s*$/mu.exec(toc)?.[1];
  assert.ok(version, "The addon manifest must specify a release version");

  return version;
}

function exportLegendarySave(directory: string, file: string, installId: string, version: string | null = installedAddonVersion()) {
  const payload = join(directory, `${file}.body`);
  execFileSync("go", ["-C", "tools/qm-uploader", "test", "./internal/syncer", "-count=1", "-run", "^TestLegendaryExportSavedRaidPayload$"],
    { env: { ...process.env, QM_LEGENDARY_SAVED: join(directory, file), QM_LEGENDARY_PAYLOAD: payload }, stdio: "inherit" });

  return readLegendaryUpload(payload, installId, version);
}

function setSerializationInterest(f: Awaited<ReturnType<typeof openFixture>>, interested: readonly Raider[]) {
  f.database.prepare(`INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at)
    SELECT 1, value, 'leave', 'member', value, '2026-09-13T00:00:00Z' FROM json_each(?)`)
    .run(JSON.stringify(marks.filter(member => !interested.includes(member))));
}

type SaveWriter = "a" | "b";

const assignedBough = { state: "delivered", winner: "m1", main: "alder stone", route: "chain", passes: [] } as const;

const fallbackBough = { state: "delivered", winner: "m3", main: "cedar moss", route: "fallback", passes: [] } as const;

const birchBough = { state: "delivered", winner: "m2", main: "birch vale", route: "chain", passes: [] } as const;

const boughDrop = { item_id: Bough, prized: 1 };

const cedarDrop = { ...boughDrop, winner_id: "m3", state: "delivered", ledger: "prized", contested: 1 } as const;

type SerializationScenario = {
  readonly name: string;
  readonly writers: readonly SaveWriter[];
  readonly interested: readonly Raider[];
  readonly history: readonly string[];
  readonly copies: readonly {
    readonly state: string;
    readonly winner: Raider | null;
    readonly main: string | null;
    readonly route: string;
    readonly passes: readonly Raider[];
  }[];
  readonly holders: readonly Raider[];
  readonly custody: readonly number[];
  readonly notices: readonly { readonly member_id: Raider; readonly kind: "pass" }[];
  readonly drops: readonly {
    readonly slot_key: string;
    readonly item_id: number;
    readonly prized: number;
    readonly winner_id: Raider | null;
    readonly state: string;
    readonly ledger: string | null;
    readonly contested: number;
  }[];
  readonly renewal?: readonly Raider[];
  readonly lostThrough?: number;
};

const handoffSave = {
  name: "handoff", writers: ["a", "b"], interested: ["m1"], history: [INSTALL_ONE, INSTALL_TWO],
  copies: [assignedBough, fallbackBough], holders: ["m1", "m3"], custody: [1, 0], notices: [],
  drops: [{ ...cedarDrop, slot_key: "1:Creature-save-handoff:266151:2" }],
} as const satisfies SerializationScenario;

const heldKnownSave = {
  name: "held-known", writers: ["a", "b"], interested: ["m1", "m2"], history: [INSTALL_ONE, INSTALL_TWO],
  copies: [birchBough, assignedBough], holders: ["m2", "m1"], custody: [0, 0], notices: [], drops: [], renewal: ["m2", "m1"],
} as const satisfies SerializationScenario;

const serializationScenarios: readonly SerializationScenario[] = [
  { name: "single writer", writers: ["a"], interested: ["m1"], history: [INSTALL_ONE],
    copies: [{ ...fallbackBough, passes: ["m1"] }, assignedBough], holders: ["m3", "m1"], custody: [0, 1],
    notices: [{ member_id: "m1", kind: "pass" }], drops: [{ ...cedarDrop, slot_key: "1:Creature-save:266151:1" }] },
  handoffSave,
  { ...heldKnownSave, name: "no-status" },
  heldKnownSave,
  { name: "held-unknown", writers: ["a", "b"], interested: ["m1", "m2"], history: [INSTALL_ONE, INSTALL_TWO],
    copies: [assignedBough, birchBough], holders: ["m1", "m2"], custody: [0, 0], notices: [], drops: [], renewal: ["m1", "m2"] },
  { name: "returning", writers: ["a", "b"], interested: ["m1", "m2", "m3"], history: [INSTALL_ONE, INSTALL_TWO, INSTALL_ONE],
    copies: [assignedBough, birchBough, { ...assignedBough, winner: "m3", main: "cedar moss" }],
    holders: ["m1", "m2", "m3"], custody: [0, 0, 0], notices: [], drops: [] },
  { name: "initial", writers: ["b"], interested: ["m1"], history: [INSTALL_TWO],
    copies: [assignedBough], holders: ["m1"], custody: [0], notices: [], drops: [] },
  { name: "planned-end", writers: ["a"], interested: ["m1"], history: [INSTALL_ONE],
    copies: [assignedBough], holders: ["m1"], custody: [0], notices: [],
    drops: [{ slot_key: "Creature-save-handoff:2", item_id: 1234, prized: 0, winner_id: "m2",
      state: "delivered", ledger: "ordinary", contested: 0 }] },
  { name: "roster-leave", writers: ["a", "b"], interested: ["m1", "m2"], history: [INSTALL_ONE, INSTALL_TWO],
    copies: [assignedBough, birchBough], holders: ["m1", "m2"], custody: [0, 0], notices: [], drops: [] },
  { name: "zero-candidates", writers: ["a", "b"], interested: ["m1"], history: [INSTALL_ONE, INSTALL_TWO],
    copies: [assignedBough, { state: "unclaimed", winner: null, main: null, route: "fallback", passes: [] }],
    holders: ["m1"], custody: [0, 0], notices: [],
    drops: [{ ...boughDrop, slot_key: "1:Creature-save-handoff:266151:2", winner_id: null, state: "unallocated", ledger: null, contested: 0 }] },
  { name: "exhausted-reopen", writers: ["b"], interested: ["m1"], history: [INSTALL_ONE, INSTALL_TWO], lostThrough: 7,
    copies: [{ ...fallbackBough, passes: ["m1"] }], holders: ["m3"], custody: [0], notices: [],
    drops: [{ ...cedarDrop, slot_key: "1:Creature-save-handoff:266151:1" }] },
  { name: "pre-loot", writers: ["a", "b"], interested: ["m1", "m2"], history: [INSTALL_ONE, INSTALL_TWO],
    copies: [assignedBough, birchBough], holders: ["m1", "m2"], custody: [0, 0], notices: [], drops: [] },
  { name: "pass", writers: ["a", "b"], interested: ["m1", "m2"], history: [INSTALL_ONE, INSTALL_TWO],
    copies: [{ ...birchBough, passes: ["m1"] }, assignedBough], holders: ["m2", "m1"], custody: [0, 0],
    notices: [{ member_id: "m1", kind: "pass" }], drops: [] },
];

function serializeWriters(directory: string, scenario: SerializationScenario, stateA: AddonState, stateB: AddonState) {
  const packageA = renderLegendaryPackage(directory, "a", stateA);

  if (scenario.name === "single writer") {
    execFileSync("lua", ["addon/test/legendary-save.lua", join(directory, "single.lua"), packageA, "Cedar Moss"], { stdio: "inherit" });

    return [exportLegendarySave(directory, "single.lua", INSTALL_ONE, RELEASE)];
  }

  const packageB = renderLegendaryPackage(directory, "b", stateB);

  execFileSync("lua", ["addon/test/legendary-save.lua", `--${scenario.name}`,
    directory, packageA, packageB, "Cedar Moss"], { stdio: "inherit" });

  return scenario.writers.map(writer => exportLegendarySave(directory, `${scenario.name}-${writer}.lua`,
    writer === "a" ? INSTALL_ONE : INSTALL_TWO));
}

function serializationRows(database: DatabaseSync, sql: string) {
  return database.prepare(sql).all().map(row => ({ ...row }));
}

function serializationEffects(database: DatabaseSync) {
  const rows = (sql: string) => serializationRows(database, sql);

  return {
    notices: rows("SELECT notice_key, superseded_at, notified_at FROM qm_chain_member_notices ORDER BY notice_key"),
    jobs: rows("SELECT id, kind, payload FROM jobs WHERE kind <> 'addon_settlement' ORDER BY id"),
    drops: rows("SELECT * FROM qm_drops ORDER BY id"),
    receipts: rows("SELECT * FROM qm_delivery_receipts ORDER BY drop_id"),
    loot: rows("SELECT * FROM loot ORDER BY id"),
    accounts: rows("SELECT * FROM qm_accounts ORDER BY season_id, ledger, member_id"),
  };
}

function otherSerializationLedgers(database: DatabaseSync) {
  return serializationRows(database, "SELECT * FROM qm_accounts WHERE ledger <> 'prized' ORDER BY season_id, ledger, member_id");
}

async function queueSerializationNotices(db: D1Database, now = AFTER_DEADLINE) {
  await runTestEffect(db, runAddonSettlementMaintenance({
    JOBS: { async send() {} }, DISCORD_BOT_TOKEN: "synthetic", DISCORD_OFFICERS_CHANNEL_ID: OFFICERS,
  }, now));
}

async function checkSerializedRaid(f: SqliteD1, scenario: SerializationScenario) {
  const rows = (sql: string) => serializationRows(f.database, sql);
  const decisions = await runTestEffect(f, legendaryCopyDecisions(1));
  const source = scenario.name === "single writer" ? "Creature-save" : "Creature-save-handoff";
  const keys = scenario.copies.map((_copy, index) => `1:${source}:266151:${index + 1}`);
  assert.deepEqual([...decisions.keys()], keys);
  assert.deepEqual([...decisions.values()].map(row => ({
    state: row.state, winner: row.winner, main: row.main, route: row.route, passes: row.record["passes"],
  })), scenario.copies);
  assert.deepEqual([...decisions.values()].map(row => decodeStrings(row.record["custody"]).length), scenario.custody);
  assert.ok([...decisions.values()].every(row => !row.unresolved));
  assert.deepEqual(rows("SELECT copy_key, member_id FROM qm_chain_active_holders ORDER BY copy_key"),
    scenario.holders.map((member_id, index) => ({ copy_key: keys[index], member_id })));
  assert.deepEqual(rows("SELECT kind FROM qm_chain_incidents WHERE raid_id = 1 AND superseded_at IS NULL AND resolved_at IS NULL"), []);

  const gaps = scenario.lostThrough === undefined ? [] : [
    { installId: INSTALL_ONE, through: scenario.lostThrough, unknownTail: true, missing: [[1, scenario.lostThrough]], lost: true },
  ];

  assert.deepEqual(rows("SELECT state, gaps, history FROM qm_chain_reports WHERE raid_id = 1"), [{
    state: scenario.lostThrough === undefined ? "reconciled" : "reported_with_gap",
    gaps: JSON.stringify(gaps), history: JSON.stringify(scenario.history),
  }]);
  assert.deepEqual(rows("SELECT member_id, kind FROM qm_chain_member_notices WHERE superseded_at IS NULL ORDER BY notice_key"), scenario.notices);
  assert.deepEqual(rows(`SELECT slot_key, item_id, prized, winner_id, state, result ->> '$.ledger' AS ledger,
    result ->> '$.contested' AS contested FROM qm_drops ORDER BY slot_key`), scenario.drops);
  assert.deepEqual(rows(`SELECT d.slot_key FROM qm_delivery_receipts r JOIN qm_drops d ON d.id = r.drop_id
    ORDER BY d.slot_key`), scenario.drops.flatMap(drop => drop.state === "delivered" ? [{ slot_key: drop.slot_key }] : []));
  assert.deepEqual(rows("SELECT id FROM jobs WHERE id LIKE 'addon-loot-summary:%'"),
    scenario.drops.length === 0 ? [] : [{ id: "addon-loot-summary:1" }]);

  if (scenario.renewal !== undefined) {
    const offers = rows(`SELECT install_id, payload ->> '$.member_id' AS member_id, payload ->> '$.code' AS code,
      payload ->> '$.window_sec' AS window_sec, payload ->> '$.deadline' - at AS seconds FROM addon_events
      WHERE kind = 'chain_offer' ORDER BY at, install_id, seq`);

    const [prior, renewal] = offers;
    assert.deepEqual(offers.map(({ install_id, member_id, window_sec, seconds }) => ({ install_id, member_id, window_sec, seconds })), [
      { install_id: INSTALL_ONE, member_id: scenario.renewal[0], window_sec: 60, seconds: 60 },
      ...scenario.renewal.map(member_id => ({ install_id: INSTALL_TWO, member_id, window_sec: 60, seconds: 60 })),
    ]);
    assert.notEqual(prior?.["code"], renewal?.["code"]);
  }

  if (scenario.name === "handoff") {
    assert.deepEqual(rows(`SELECT payload ->> '$.revision' AS revision FROM addon_events
      WHERE kind = 'award' AND payload ->> '$.copy_key' = '1:Creature-save-handoff:266151:2' ORDER BY rseq`),
      [{ revision: null }, { revision: 2 }]);
    assert.deepEqual(rows(`SELECT trade.rseq - json_extract(handoff.payload, '$.last_rseq') AS after_term FROM addon_events trade
      JOIN addon_events handoff ON handoff.kind = 'handoff' AND handoff.payload ->> '$.from_install_id' = trade.install_id
      WHERE trade.kind = 'given' AND trade.payload ->> '$.how' = 'trade'`), [{ after_term: 1 }]);
    assert.deepEqual(rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder' AND member_id = 'officer'"), []);
  }

  if (scenario.name === "handoff" || scenario.name === "roster-leave" || scenario.name === "zero-candidates") {
    assert.deepEqual(rows(`SELECT roster.install_id AS roster_writer, seen.install_id AS loot_writer FROM addon_events started
      JOIN addon_events roster ON roster.kind = 'roster' AND roster.event_id = started.payload ->> '$.roster_ref'
      JOIN addon_events seen ON seen.kind = 'loot_seen' AND seen.event_id = started.payload ->> '$.loot_seen_ref',
        json_each(seen.payload, '$.items') item
      WHERE started.kind = 'chain_start' AND started.install_id = '${INSTALL_TWO}'
        AND started.payload ->> '$.copy_key' = '1:Creature-save-handoff:266151:2'
        AND item.value ->> '$.copy_key' = started.payload ->> '$.copy_key'`), [{ roster_writer: INSTALL_ONE, loot_writer: INSTALL_TWO }]);
  }

  if (scenario.name === "initial") {
    assert.deepEqual(rows(`SELECT install_id, rseq, payload ->> '$.from' AS prior_master,
      payload ->> '$.from_install_id' AS prior_writer, payload ->> '$.last_rseq' AS last_rseq,
      payload ->> '$.chain_status' AS chain_status, payload ->> '$.held_copy' AS held_copy
      FROM addon_events WHERE kind = 'handoff'`), [{
      install_id: INSTALL_TWO, rseq: 1, prior_master: "Synthetic Leader", prior_writer: null,
      last_rseq: null, chain_status: null, held_copy: null,
    }]);
  }

  if (scenario.name === "returning") {
    assert.deepEqual(rows(`SELECT install_id, rseq FROM addon_events WHERE kind = 'handoff'
      AND payload ->> '$.from_install_id' = '${INSTALL_TWO}'`), [{ install_id: INSTALL_ONE, rseq: 9 }]);
    assert.deepEqual(rows(`SELECT install_id, rseq, payload ->> '$.final_rseq' AS final_rseq FROM addon_events WHERE kind = 'raid_end'`),
      [{ install_id: INSTALL_ONE, rseq: 18, final_rseq: 18 }]);
  }

  if (scenario.name === "planned-end") {
    assert.deepEqual(rows(`SELECT at, payload ->> '$.contested' AS contested FROM addon_events
      WHERE kind = 'award' AND payload ->> '$.item_id' = 1234`), [{ at: RAID_END + 302, contested: 0 }]);
  }

  if (scenario.name === "zero-candidates" || scenario.name === "exhausted-reopen") {
    const key = scenario.name === "zero-candidates" ? keys[1] : keys[0];
    assert.deepEqual(rows(`SELECT install_id FROM addon_events, json_each(payload, '$.items') item
      WHERE kind = 'loot_seen' AND install_id = '${INSTALL_TWO}' AND item.value ->> '$.copy_key' = '${key}'
        AND json_array_length(item.value, '$.candidates') > 0`), [{ install_id: INSTALL_TWO }]);
  }

  if (scenario.name === "zero-candidates") {
    assert.deepEqual(rows(`SELECT install_id FROM addon_events WHERE kind = 'chain_exhausted'
      AND payload ->> '$.copy_key' = '1:Creature-save-handoff:266151:2'`), [{ install_id: INSTALL_TWO }]);
  }

  if (scenario.lostThrough !== undefined) {
    assert.deepEqual(rows(`SELECT evidence FROM qm_chain_events WHERE kind = 'writer_lost'`), [{ evidence: INSTALL_ONE }]);
    assert.deepEqual(rows(`SELECT install_id FROM addon_events WHERE install_id = '${INSTALL_ONE}'`), []);
  }

  const contestedPrized = scenario.drops.some(drop => drop.prized === 1 && drop.contested === 1);
  assert.deepEqual(rows(`SELECT member_id, credit_num || '/' || credit_den AS credit, turn FROM qm_accounts
    WHERE ledger = 'prized' ORDER BY member_id`), [
    { member_id: "gm", credit: "0/1", turn: 4 },
    { member_id: "m1", credit: "0/1", turn: 3 },
    { member_id: "m2", credit: contestedPrized ? "1/2" : "0/1", turn: 7 },
    { member_id: "m3", credit: contestedPrized ? "-1/2" : "0/1", turn: contestedPrized ? 9 : 6 },
    { member_id: "m4", credit: "0/1", turn: 1 },
    { member_id: "m5", credit: "0/1", turn: 8 },
    { member_id: "officer", credit: "0/1", turn: 2 },
    { member_id: "standin", credit: "0/1", turn: 5 },
  ]);
}

test("Lua saves reach the prized ledger and holder records through the Go uploader", {
  skip: process.env["QM_LEGENDARY_SERIALIZATION"] !== "1",
}, async t => {
  const directory = mkdtempSync(join(tmpdir(), "legendary-save-"));

  try {
    for (const scenario of serializationScenarios) {
      await t.test(scenario.name, async scenarioTest => {
        const orders = scenario.writers.length === 1 ? [scenario.writers] : [scenario.writers, scenario.writers.toReversed()];
        let uploads: ReturnType<typeof exportLegendarySave>[] | undefined;

        for (const order of orders) {
          await scenarioTest.test(order.map(writer => writer.toUpperCase()).join(" then "), async () => {
            const { f, onyx, amber } = await guild();

            try {
              setSerializationInterest(f, scenario.interested);
              const stateA = await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
              const stateB = await f.data.state(amber.id, FROZEN, { raidId: 1, installId: INSTALL_TWO, addonVersion: RELEASE });

              const writerSaves = uploads ??= serializeWriters(directory, scenario, stateA, stateB);
              const devices = { [INSTALL_ONE]: onyx, [INSTALL_TWO]: amber };
              const initialLedgers = otherSerializationLedgers(f.database);
              const uploadedAt = scenario.name === "planned-end" ? "2026-09-18T19:20:00.000Z" : UPLOAD;

              for (const writer of order) {
                const install = writer === "a" ? INSTALL_ONE : INSTALL_TWO;
                const upload = writerSaves.find(save => save.installId === install);
                const device = devices[install];
                assert.ok(upload);

                if (writer !== order[0] && scenario.name !== "pre-loot") {
                  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_reports WHERE raid_id = 1 AND state = 'reconciled'"), 0);
                }

                const beforeInterrupt = serializationEffects(f.database);
                f.database.exec(`CREATE TEMP TRIGGER interrupt_serialization BEFORE INSERT ON qm_chain_raid_revision
                  BEGIN SELECT RAISE(ABORT, 'Interrupt Legendary ingestion'); END`);

                try {
                  await assert.rejects(f.data.storeEvents(device, upload.installId, upload.events, uploadedAt), /Interrupt Legendary ingestion/);
                } finally {
                  f.database.exec("DROP TRIGGER interrupt_serialization");
                }

                assert.deepEqual(f.rows("SELECT seq FROM addon_events WHERE install_id = ?", upload.installId), []);
                assert.deepEqual(serializationEffects(f.database), beforeInterrupt);

                if (scenario.name === "handoff" && writer === "a") {
                  const custody = upload.events.findIndex(event => event["kind"] === "given");
                  assert.ok(custody >= 0);
                  await f.data.storeEvents(device, upload.installId, upload.events.slice(0, custody + 1), uploadedAt);
                  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders WHERE copy_key = '1:Creature-save-handoff:266151:1'"), []);
                }

                const stored = await f.data.storeEvents(device, upload.installId, upload.events, uploadedAt);
                assert.equal(stored.rejected, 0);
                assert.equal(stored.refused, undefined);
                assert.ok(stored.stored > 0);
                const before = serializationEffects(f.database);
                assert.equal((await f.data.storeEvents(device, upload.installId, upload.events, uploadedAt)).stored, 0);
                assert.deepEqual(serializationEffects(f.database), before);

                if (scenario.renewal !== undefined && order[0] === "b") {
                  const incidents = f.rows(`SELECT pending, superseded_at IS NOT NULL AS superseded
                    FROM qm_chain_incidents WHERE raid_id = 1 AND kind = 'missing_status'`);

                  if (writer === "b") {
                    assert.deepEqual(incidents, [{ pending: 1, superseded: 0 }]);
                    await queueSerializationNotices(f.d1, uploadedAt);
                    assert.deepEqual(f.rows("SELECT id FROM jobs WHERE id LIKE 'legendary:incident:%'"), []);
                  } else {
                    assert.deepEqual(incidents.map(row => row["superseded"]), [1]);
                  }
                }
              }

              if (scenario.lostThrough !== undefined) {
                assert.equal(f.rows("SELECT state FROM qm_chain_reports WHERE raid_id = 1")[0]?.["state"], "incomplete");
                await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "lost-save-writer", now: AFTER_DEADLINE }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost writer" }));
              }

              await f.settleAll(AFTER_DEADLINE);
              const d1 = new SqliteD1(f.database);
              await queueSerializationNotices(d1);
              assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'legendary:member:%'"), scenario.notices.length);
              assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'legendary:incident:%'"), 0);
              await checkSerializedRaid(d1, scenario);
              assert.deepEqual(otherSerializationLedgers(f.database), initialLedgers);

              const restartFile = join(directory, `${scenario.name}-${order.join("")}.sqlite`);
              writeFileSync(restartFile, f.database.serialize());
              const restarted = new DatabaseSync(restartFile);

              try {
                const db = new SqliteD1(restarted);
                const before = serializationEffects(restarted);
                await runTestEffect(db, replayLegendaryRaid(1, AFTER_DEADLINE));

                for (const upload of writerSaves) {
                  const device = upload.installId === INSTALL_ONE ? onyx : amber;
                  assert.equal((await runTestEffect(db, storeAddonEvents(device, upload.installId, upload.events, AFTER_DEADLINE))).stored, 0);
                }

                const result = await runTestEffect(db, settle(1, AFTER_DEADLINE, { officers: OFFICERS, raid: RAID_CHANNEL }));
                assert.notEqual(result.outcome, "more");
                await queueSerializationNotices(db);
                assert.deepEqual(serializationEffects(restarted), before);
                await checkSerializedRaid(db, scenario);
                assert.deepEqual(otherSerializationLedgers(restarted), initialLedgers);
              } finally {
                restarted.close();
              }
            } finally {
              f.database.close();
            }
          });
        }
      });
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Lua saves reach the bot from a cached schema 2 package through the Go uploader", {
  skip: process.env["QM_LEGENDARY_SERIALIZATION"] !== "1",
}, async () => {
  const { f, onyx, amber } = await guild();
  const directory = mkdtempSync(join(tmpdir(), "legendary-cached-save-"));
  const version = "0.14.14";

  try {
    const state = await f.data.state(amber.id, FROZEN, { raidId: 1, installId: INSTALL_TWO, addonVersion: RELEASE });
    const cached = renderLegendaryPackage(directory, "b", state);
    const old = await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: version });
    assert.equal(old.raid, null);
    execFileSync("lua", ["addon/test/legendary-save.lua", "--cached", join(directory, "cached.lua"), cached], { stdio: "inherit" });
    const upload = exportLegendarySave(directory, "cached.lua", INSTALL_ONE, null);
    assert.ok(upload.events.some(event => event["kind"] === "claims"));
    assert.ok(upload.events.some(event => event["kind"] === "award"));
    const stored = await f.data.storeEvents(onyx, upload.installId, upload.events, UPLOAD);
    assert.equal(stored.rejected, 0);
    await f.settleAll(AFTER_DEADLINE);
    assert.deepEqual(f.rows("SELECT state, history FROM qm_chain_reports"), [{ state: "incomplete", history: "[]" }]);
    assert.deepEqual(f.rows("SELECT kind FROM qm_chain_incidents ORDER BY kind"), Array.from({ length: 3 }, () => ({ kind: "unsupported_given" })));
    assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: "m3" }]);
    assert.deepEqual(f.rows("SELECT winner_id FROM qm_drops"), []);
  } finally {
    f.database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function importLegendarySave(f: Awaited<ReturnType<typeof openFixture>>, directory: string) {
  const issued = await f.data.issueLinkCode("standin", UPLOAD);
  assert.equal(issued.outcome, "ok");
  const linked = await f.data.redeemLinkCode(issued.code, "Stand-in test", UPLOAD);
  assert.equal(linked.outcome, "ok");
  let failed: unknown;

  const server = createServer(async (incoming, outgoing) => {
    try {
      assert.equal(incoming.method, "POST");
      assert.equal(incoming.url, "/api/addon/legendary/import");

      const request = new Request(`http://127.0.0.1${incoming.url}`, {
        method: "POST",
        headers: { Authorization: incoming.headers.authorization ?? "", "Content-Encoding": incoming.headers["content-encoding"] ?? "" },
        body: Uint8Array.from(await buffer(incoming)),
      });

      const response = await runPreparedAddon(f.d1, prepareAddonRequest(request, { JOBS: { async send() {} } }, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
      assert.ok(response);
      outgoing.writeHead(response.status).end(await response.text());
    } catch (error) {
      failed = error;
      outgoing.writeHead(500).end();
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const { port } = decodePort(server.address());
    const config = join(directory, "TigerQuartermaster");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "config.json"), JSON.stringify({ token: linked.token, api_base: `http://127.0.0.1:${port}` }), { mode: 0o600 });

    const result = await execFileAsync(join(directory, "qm-uploader"), ["legendary-import", "--raid", "1", "--saved-file", join(directory, "handoff-a.lua")],
      { env: { ...process.env, XDG_CONFIG_HOME: directory } }).catch((error: Error) => { throw failed ?? error; });

    return result.stdout;
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => { if (error) reject(error); else resolve(); }));
  }
}

test("Lua saves reach the bot through the Go stand-in import command", {
  skip: process.env["QM_LEGENDARY_SERIALIZATION"] !== "1",
}, async t => {
  const directory = mkdtempSync(join(tmpdir(), "legendary-import-"));

  try {
    execFileSync("go", ["-C", "tools/qm-uploader", "build", "-buildvcs=false", "-o", join(directory, "qm-uploader"), "."], { stdio: "inherit" });
    let uploads: ReturnType<typeof serializeWriters> | undefined;

    for (const importFirst of [true, false]) {
      await t.test(importFirst ? "Stand-in import then A" : "A then stand-in import", async subtest => {
        const { f, onyx, amber } = await guild(subtest);

        f.database.exec(`UPDATE members SET duties = '["loot"]' WHERE id = 'standin'`);
        setSerializationInterest(f, handoffSave.interested);
        const stateA = await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
        const stateB = await f.data.state(amber.id, FROZEN, { raidId: 1, installId: INSTALL_TWO, addonVersion: RELEASE });
        const [first, second] = uploads ??= serializeWriters(directory, handoffSave, stateA, stateB);
        assert.ok(first && second);
        const sendOriginal = () => f.data.storeEvents(onyx, first.installId, first.events, UPLOAD);
        await f.data.storeEvents(amber, second.installId, second.events, UPLOAD);
        const d1 = new SqliteD1(f.database);

        if (importFirst) {
          assert.equal(await importLegendarySave(f, directory), `Raid 1. Stored ${first.events.length}. Refused 0.\n`);
        } else {
          assert.equal((await sendOriginal()).stored, first.events.length);
        }

        await f.settleAll(AFTER_DEADLINE);
        await queueSerializationNotices(d1);
        await checkSerializedRaid(d1, handoffSave);

        const records = () => ({
          effects: serializationEffects(f.database),
          events: f.rows("SELECT * FROM addon_events ORDER BY event_id"),
          awards: f.rows("SELECT * FROM addon_awards ORDER BY slot_key"),
          incidents: f.rows("SELECT * FROM qm_chain_incidents ORDER BY incident_key"),
          holders: f.rows("SELECT * FROM qm_chain_events WHERE kind = 'holder' ORDER BY id"),
        });

        const before = records();

        assert.deepEqual(f.rows(`SELECT install_id, seq, rseq, device_id, imported_by FROM addon_events
            WHERE install_id = ? ORDER BY seq`, INSTALL_ONE), first.events.map(event => ({
          install_id: INSTALL_ONE, seq: event["seq"], rseq: event["rseq"], device_id: onyx.id,
          imported_by: importFirst ? "standin" : null,
        })));

        if (importFirst) {
          assert.equal((await sendOriginal()).stored, 0);
        } else {
          assert.equal(await importLegendarySave(f, directory), "Raid 1. Stored 0. Refused 0.\n");
        }

        await f.settleAll(AFTER_DEADLINE);
        await queueSerializationNotices(d1);
        assert.deepEqual(records(), before);
        await checkSerializedRaid(d1, handoffSave);
      });
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("A repeated declare request without a copy keeps its first target", async t => {
  const declare = { action: "declare" } as const;
  const records = "SELECT kind, copy_key FROM qm_chain_events WHERE member_id = 'm1' AND kind IN ('holder', 'member_receipt') AND source = 'member' ORDER BY id";

  await t.test("after the receipt closes the only open award", async subtest => {
    const { f, onyx } = await guild(subtest);

    await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
    const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
    await f.data.storeEvents(onyx, INSTALL_ONE, run.rows, UPLOAD);
    assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.unresolved, true);
    const member = { memberId: "m1", now: AFTER_DEADLINE, key: "declare-once" };
    const first = await runTestEffect(f.d1, runLegendaryMemberAction(member, "taldramir", declare));
    assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.unresolved, false);
    assert.deepEqual(await runTestEffect(f.d1, runLegendaryMemberAction(member, "taldramir", declare)), first);
    assert.deepEqual(f.rows(records).map(row => ({ ...row })), [{ kind: "member_receipt", copy_key: run.key }]);
  });

  await t.test("after a new award opens", async subtest => {
    const { f, onyx } = await guild(subtest);

    await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
    const member = { memberId: "m1", now: AFTER_DEADLINE, key: "declare-before-award" };
    const first = await runTestEffect(f.d1, runLegendaryMemberAction(member, "taldramir", declare));
    const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
    await f.data.storeEvents(onyx, INSTALL_ONE, run.rows, UPLOAD);
    assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.winner, "m1");
    assert.deepEqual(await runTestEffect(f.d1, runLegendaryMemberAction(member, "taldramir", declare)), first);
    assert.deepEqual(f.rows(records).map(row => ({ ...row })), [{ kind: "holder", copy_key: null }]);
  });
});

test("A confirmed non-receipt frees the winner and preserves the wrong recipient's receipt", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  const rows = run.rows.map(row => row["kind"] === "given" ? { ...row, to: NAMES.m2 } : row);

  await f.data.storeEvents(onyx, INSTALL_ONE, rows, UPLOAD);

  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.unresolved, true);
  await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", now: AFTER_DEADLINE, key: "member-wrong-copy" }, "taldramir", { action: "non_receipt", copy: run.key }));
  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", now: AFTER_DEADLINE, key: "officer-wrong-copy" }, "taldramir", { action: "non_receipt", copy: run.key, reason: "Synthetic wrong delivery" }));
  const decision = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key);

  assert.equal(decision?.state, "wrong_receipt");
  assert.equal(decision.unresolved, false);
  const next = await f.data.state(onyx.id, NEXT, { raidId: 3, installId: INSTALL_ONE, addonVersion: RELEASE });

  assert.equal(next.chains?.[0]?.candidates.find(member => member.member_id === "m1")?.unresolved, false);
  assert.equal(next.chains?.[0]?.candidates.find(member => member.member_id === "m2")?.holder, true);
});

test("The activation check lists historical evidence and records only a final receipt", async t => {
  const { f, onyx } = await guild(t);

  f.database.exec("DELETE FROM qm_chain_activation");
  const state = await f.data.state(onyx.id, FROZEN, { raidId: 1 });
  const item = "Twisted Bough of the World Tree";
  const drop = { slot: "activation:1", item, itemId: Bough };

  const rows = [
    lootSeen(1, 120, "Synthetic boss", [drop]),
    award(2, 180, { ...drop, order: 1, winner: NAMES.m1, revision: 0 }),
    given(3, 183, NAMES.m1, drop),
    given(4, 185, NAMES.m2, drop),
  ].map(row => ({ ...row, raid_id: 1, package_id: state.package_id }));

  await f.data.storeEvents(onyx, INSTALL_ONE, rows, UPLOAD);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(AFTER_DEADLINE);
  const result = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: "2026-09-19T10:00:00.000Z", key: "activation-check" }, "taldramir", { action: "check" }));

  assert.match(result.text, /Saw Twisted Bough of the World Tree/u);
  assert.match(result.text, new RegExp(`${NAMES.m1} · Verified receipt`, "u"));
  assert.match(result.text, new RegExp(`${NAMES.m2} · Check this receipt`, "u"));
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder' AND source = 'check'"), [{ member_id: "m1" }]);
  f.database.exec("UPDATE members SET left_at = NULL WHERE id = 'm1'");
  f.database.prepare("UPDATE qm_chain_member_history SET at = ? WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = 'm1')")
    .run("2026-09-19T12:00:00.000Z");
  f.database.prepare("INSERT INTO qm_chain_activation VALUES (1, 'gm', ?, 'Synthetic check records')").run("2026-09-19T15:00:00.000Z");
  const next = await f.data.state(onyx.id, NEXT, { raidId: 3, installId: INSTALL_ONE, addonVersion: RELEASE });
  assert.equal(next.chains?.[0]?.candidates.find(member => member.member_id === "m1")?.holder, true);
});

test("A main switch before freeze records the new and old main at the same time", async t => {
  const { f, onyx } = await guild(t);

  const now = "2026-09-18T16:29:59.000Z";
  const result = await runTestEffect(f.d1, characterMain({ member_id: "m1" }, { firstName: "Ash", lastName: "Grove", now }));
  assert.equal(result.outcome, "main_set");
  const state = await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  assert.deepEqual(state.chains?.[0]?.candidates.filter(member => member.member_id === "m1").map(member => member.main), [ALT_OF_M1]);
  assert.deepEqual(state.characters.filter(character => character.member_id === "m1" && character.main).map(character => character.name), [ALT_OF_M1]);
});

test("Assigning held chain evidence rebuilds the copy, holder and report", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  const held = run.rows.map(({ raid_id: _raidId, ...event }) => event);
  assert.equal((await f.data.storeEvents(onyx, INSTALL_ONE, held, UPLOAD)).ambiguous, held.length);
  assert.equal((await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "officer", now: UPLOAD })).outcome, "ok");
  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.state, "delivered");
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: "m1" }]);
  assert.deepEqual(f.rows("SELECT state FROM qm_chain_reports"), [{ state: "reconciled" }]);
});

test("A conflicting duplicate without a raid sequence keeps the raid incomplete", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  const first = run.rows[0];
  assert.ok(first);
  const { rseq: _rseq, ...duplicate } = first;

  await f.data.storeEvents(onyx, INSTALL_ONE, run.rows, UPLOAD);
  await f.data.importLegendaryRaid({ actorId: "gm", raidId: 1, installId: INSTALL_ONE,
    events: [{ ...duplicate, members: [{ name: NAMES.m2, online: true }] }], now: UPLOAD });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'conflicting_rseq'"), 1);
  assert.deepEqual(f.rows("SELECT state FROM qm_chain_reports"), [{ state: "incomplete" }]);
});

test("A receipt after an inherited award counts when it predates the handoff", async t => {
  const { f, onyx, amber } = await guild(t);

  await bindBothWriters({ f, onyx, amber });
  const key = "1:Creature-lost:266151:1";
  const envelope = { raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1" };
  const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: 6 };
  await f.data.storeEvents(amber, INSTALL_TWO, [
    { ...envelope, seq: 1, rseq: 1, kind: "roster", at: RAID_START + 600, members: [{ name: OFFICER_NAMES.standin, online: true }] },
    { ...envelope, seq: 2, rseq: 2, kind: "handoff", at: RAID_START + 600, ...edge, from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin,
      chain_status: {
        copies: [{ chain_id: 1, attempt: 1, copy_key: key, slot_key: "Creature-lost:1", state: "awarded", winner_member_id: "m1",
          awarded_at: RAID_START + 200, route: "chain" }],
        loot_open: [], offers: [], holders: [], failures: [], passes: [], codes: [],
      } },
    { ...envelope, seq: 3, rseq: 3, kind: "raid_end", at: RAID_END, final_rseq: 3, copies: [key], handoffs: [edge] },
  ], UPLOAD);
  await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "lost-writer-declare", now: new Date((RAID_START + 300) * 1000).toISOString() }, "taldramir", { action: "declare", copy: key }));
  const decision = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(key));
  assert.equal(decision?.state, "delivered");
  assert.equal(decision.unresolved, false);
});

test("Backup officer rosters count for attendance without becoming a writer report", async t => {
  for (const rseq of [undefined, 1]) {
    await t.test(rseq === undefined ? "without a sequence" : "with an unused sequence", async subtest => {
      const { f, onyx, amber } = await guild(subtest);

      await bindBothWriters({ f, onyx, amber });
      const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
      await f.data.storeEvents(onyx, INSTALL_ONE, run.rows, UPLOAD);

      const row = { kind: "roster", raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1",
        seq: 1, at: RAID_START + 120, members: [{ name: NAMES.m2, online: true }] };

      await f.data.storeEvents(amber, INSTALL_TWO, [rseq === undefined ? row : { ...row, rseq }], UPLOAD);
      assert.deepEqual(f.rows("SELECT state FROM qm_chain_reports"), [{ state: "reconciled" }]);
      await f.settleAll(AFTER_DEADLINE);
      assert.ok(f.count("SELECT COUNT(*) AS n FROM attendance WHERE raid_id = 1 AND member_id = 'm2' AND minutes > 0") > 0);
    });
  }
});

test("An invalid addon version does not change the stored install version", async t => {
  const { f, onyx } = await guild(t);

  f.database.exec("DELETE FROM qm_chain_activation");
  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: "wrong version" });
  assert.deepEqual(f.rows("SELECT addon_version FROM qm_chain_installs"), [{ addon_version: RELEASE }]);
});

test("Member status applies retirement after the notice period", async t => {
  const { f } = await guild(t);

  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: FROZEN, key: "retire-chain" }, "taldramir", { action: "retire", reason: "Synthetic retirement" }));
  const before = await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", now: NEXT, key: "before-retirement" }, "taldramir", { action: "status" }));
  assert.match(before.text, /Your main is eligible/u);
  const retired = await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", now: "2026-09-22T16:30:00.000Z", key: "after-retirement" }, "taldramir", { action: "status" }));
  assert.match(retired.text, /This Legendary list is retired/u);
});

test("A held unsupported master receipt resolves the recipient with a realm suffix", async t => {
  const { f, onyx, amber } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const receipt = given(1, 120, `${NAMES.m2}-SyntheticRealm`, { slot: "Synthetic-realm:1", item: "Twisted Bough of the World Tree", itemId: Bough });
  const result = await f.data.storeEvents(amber, INSTALL_TWO, [{ ...receipt, how: "master_loot" }], UPLOAD);
  assert.equal(result.ambiguous, 1);
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder'"), [{ member_id: "m2" }]);
  assert.deepEqual(f.rows("SELECT raid_id, kind FROM qm_chain_incidents"), [{ raid_id: null, kind: "unsupported_given_raid_unknown" }]);
});

test("The member policy keeps the approved Legendary wording", () => {
  const design = readFileSync(new URL("../../../../docs/legendary-chains-design.md", import.meta.url), "utf8");
  const approved = design.split("## 13. Policy text")[1]?.split("Policy page:")[0]?.replaceAll('"', "").trim();

  const policy = readFileSync(new URL("../../../site/src/content/quartermaster-policy.md", import.meta.url), "utf8");
  const published = policy.split("## 17. Legendary chains")[1]?.split("## 18. Administration")[0]?.trim();
  assert.ok(approved);
  assert.equal(published, approved);
  assert.doesNotMatch(policy, /exceptions except/u);
});

test("The writer gate refuses 0.14.15 and admits 0.14.16", async t => {
  const { f, onyx } = await guild(t);

  const old = await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: "0.14.15" });
  assert.equal(old.schema, 2);
  assert.equal(old.raid, null);
  assert.equal(old.chains, undefined);
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
  await f.data.storeEvents(onyx, INSTALL_ONE, run.rows, UPLOAD);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_packages"), 0);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_copies"), 0);
  assert.equal(f.rows("SELECT state FROM qm_chain_reports WHERE raid_id = 1")[0]?.["state"], "incomplete");
  await f.settlement.settle(1, DEADLINE, { officers: OFFICERS, raid: null });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
  const snapshot = await runTestEffect(f.d1, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, AFTER_DEADLINE));
  assert.equal(snapshot?.legendary?.chains[0]?.candidates.find(row => row.member_id === "m5")?.interested, false);
  const upgraded = await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: "0.14.16" });
  assert.equal(upgraded.schema, 3);
  assert.equal(upgraded.min_writer_version, "0.14.16");
  assert.equal(upgraded.raid?.id, 1);
  assert.ok(upgraded.chains?.length);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_packages"), 1);
});

async function settleExhaustedFallback(lostWriter: boolean) {
  const setup = await guild();
  const { f, onyx, amber } = setup;

  try {
    for (const who of ["m2", "m3", "m4"]) {
      f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'leave', 'member', ?, '2026-09-13T00:00:00Z')").run(who, who);
    }

    await bindBothWriters(setup);
    const planned = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false, roster: [NAMES.m1, NAMES.m2, NAMES.m3] });
    const start = planned.rows[2];
    assert.ok(start);
    const base = { raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1" };
    const item = { slot: String(start["slot_key"]), item: "Twisted Bough of the World Tree", itemId: Bough };
    const identity = { chain_id: 1, copy_key: planned.key, slot_key: item.slot, attempt: 1 };
    const contest = f.rows("SELECT member_id, turn FROM qm_accounts WHERE ledger = 'prized' AND member_id IN ('m2','m3') ORDER BY turn");
    const winner = contest[0]?.["member_id"] === "m2" ? "m2" : "m3";
    const loser = winner === "m2" ? "m3" : "m2";
    const next = Number(f.rows("SELECT MAX(turn) + 1 AS next FROM qm_accounts WHERE ledger = 'prized'")[0]?.["next"]);
    const turn = (member: string) => Number(contest.find(row => row["member_id"] === member)?.["turn"]);
    const group = "recruit main";

    const decide = award(8, 235, { ...item, boss: "Nythus", order: 1, winner: NAMES[winner], revision: f.revision(), ledger: "prized", contested: true,
      selectedGroup: group, claimants: ([winner, loser] as const).map(member => ({
        name: NAMES[member], claim: "main", group, included: true, credit_before: "0/1", turn_before: turn(member),
        credit_after: member === winner ? "-1/2" : "1/2", turn_after: member === winner ? next : turn(member),
      })) });

    const claimsEvent = claims(7, 234, { ...item, entries: [NAMES.m1, NAMES.m2, NAMES.m3].map(name => ({ name, claim: "main" })) });

    const rows: RawEvent[] = [...planned.rows.slice(0, 4),
      { ...base, ...identity, seq: 5, rseq: 5, kind: "chain_reply", at: RAID_START + 183, member_id: "m1", sender: NAMES.m1, code: "AB23", offer_no: 1,
        answer: "pass", source: "whisper", received_at: RAID_START + 183 },
      { ...base, ...identity, seq: 6, rseq: 6, kind: "chain_exhausted", at: RAID_START + 184 },
      { ...base, ...identity, ...claimsEvent, rseq: 7 },
      { ...base, ...identity, ...decide, rseq: 8 },
      { ...base, ...identity, ...planned.given, seq: 9, rseq: 9, at: RAID_START + 236, kind: "given", to: NAMES[winner] },
      { ...base, seq: 10, rseq: 10, at: RAID_END, kind: "raid_end", final_rseq: 10, handoffs: [], copies: [planned.key] },
    ];

    const stable = f.rows("SELECT * FROM qm_accounts WHERE ledger <> 'prized' ORDER BY ledger, member_id");
    const position = await runTestEffect(f.d1, readLegendaryPositions(1));

    if (lostWriter) {
      const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: 6 };
      const carried: RawEvent[] = [];
      appendRaidEvent(carried, 209, { kind: "roster", members: [NAMES.m1, NAMES.m2, NAMES.m3, OFFICER_NAMES.standin].map(name => ({ name, online: true })) });
      appendRaidEvent(carried, 210, { ...edge, kind: "handoff", from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin,
        chain_status: {
          copies: [{ ...identity, state: "exhausted" }], active_copy: planned.key,
          loot_open: (["m1", "m2", "m3"] as const).map(member => ({
            copy_key: planned.key, member_id: member, main: NAMES[member],
            group_state: "online", lootable: true, possession: false,
          })),
          offers: [{ ...identity, offer_no: 1, member_id: "m1", main: NAMES.m1, deadline: RAID_START + 242, code: "AB23" }],
          passes: [{ copy_key: planned.key, member_id: "m1" }], failures: [], holders: [], codes: ["AB23"],
        } });

      for (const row of rows.slice(6, -1)) {
        const seq = carried.length + 1;
        carried.push({ ...row, seq, rseq: seq });
      }

      appendRaidEvent(carried, 7200, { kind: "raid_end", final_rseq: 6, handoffs: [edge], copies: [planned.key] });
      await f.data.storeEvents(amber, INSTALL_TWO, carried, UPLOAD);
      await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "fallback-writer-lost", now: AFTER_DEADLINE }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost writer" }));
      assert.equal(f.rows("SELECT state FROM qm_chain_reports")[0]?.["state"], "reported_with_gap");
    } else await f.data.storeEvents(onyx, INSTALL_ONE, rows, UPLOAD);
    const outcome = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(planned.key);
    assert.equal(outcome?.route, "fallback");
    assert.ok(!outcome.allowed.includes("m1"));
    await f.settleAll(AFTER_DEADLINE);
    assert.deepEqual(f.rows("SELECT winner_id, prized FROM qm_drops WHERE state = 'delivered'"), [{ winner_id: winner, prized: 1 }],
      JSON.stringify(f.rows("SELECT state, note FROM addon_awards")));
    assert.deepEqual((await runTestEffect(f.d1, Effect.flatMap(PublicStore, store => store.publicLoot({ member_id: "public" })))).loot, []);
    assert.deepEqual(f.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE ledger = 'prized' AND member_id IN (?, ?) ORDER BY credit_num", winner, loser),
      [{ member_id: winner, credit_num: "-1", credit_den: "2", turn: next }, { member_id: loser, credit_num: "1", credit_den: "2", turn: turn(loser) }]);
    assert.deepEqual(f.rows("SELECT * FROM qm_accounts WHERE ledger <> 'prized' ORDER BY ledger, member_id"), stable);
    assert.deepEqual(await runTestEffect(f.d1, readLegendaryPositions(1)), position);
  } finally {
    f.database.close();
  }
}

test("Exhausted fallback charges the normal exact prized credit and excludes the member who passed", async () => {
  await settleExhaustedFallback(false);
});

test("C4 lost first loot window still books the inherited contested fallback once", async () => {
  await settleExhaustedFallback(true);
});

test("A trade note after raid end stays with the unclaimed fallback", async t => {
  const setup = await guild(t);
  const { f, onyx } = setup;

  await bindBothWriters(setup);
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
  const first = run.rows[2];

  assert.ok(first);
  const raid = { raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1" };
  const item = { slot: String(first["slot_key"]), item: "Twisted Bough of the World Tree", itemId: Bough };
  const copy = { ...raid, chain_id: 1, copy_key: run.key, slot_key: item.slot, attempt: 1 };

  await f.data.storeEvents(onyx, INSTALL_ONE, [
    ...run.rows.slice(0, 4),
    { ...copy, seq: 5, rseq: 5, kind: "chain_reply", at: RAID_START + 183, member_id: "m1", sender: NAMES.m1, code: "AB23", offer_no: 1,
      answer: "pass", source: "whisper", received_at: RAID_START + 183 },
    { ...copy, seq: 6, rseq: 6, kind: "chain_exhausted", at: RAID_START + 184 },
    { ...copy, ...claims(7, 234, { ...item, entries: [] }), rseq: 7 },
    { ...copy, ...award(8, 235, { ...item, boss: "Nythus", order: 1, winner: null, revision: f.revision() }), rseq: 8 },
    { ...raid, seq: 9, rseq: 9, at: RAID_END, kind: "raid_end", final_rseq: 9, handoffs: [], copies: [run.key] },
    { ...copy, ...given(10, RAID_END - RAID_START + 1, NAMES.m2, item), how: "manual_unclaimed" },
  ], UPLOAD);

  const view = (await f.settlement.awards(1, AFTER_DEADLINE)).find(row => row.slot_key === run.key);
  assert.equal(view?.reported_to, NAMES.m2);
  assert.equal(view.given_to, null);
  assert.equal(view.winner, null);
  assert.deepEqual(f.rows("SELECT state FROM qm_chain_reports"), [{ state: "reconciled" }]);
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), []);
  await queueSerializationNotices(f.d1);
  assert.deepEqual({ incidents: activeIncidentKinds(f), jobs: f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'legendary:incident:%'") },
    { incidents: [], jobs: 0 });
});

async function openRepeatedFallback(source: string) {
  const { f, onyx } = await guild();

  for (const who of ["m3", "m4"] as const) {
    f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'leave', 'member', ?, '2026-09-13T00:00:00Z')").run(who, who);
  }

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const key = `1:${source}:${Bough}:1` as const;
  const item = { item_id: Bough, name: "Twisted Bough of the World Tree", boss: "Nythus" };
  const fields = { slot: key, item: item.name, itemId: Bough, batch: key, revision: 1 };
  const all = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];
  const rows: RawEvent[] = [];

  const add = (at: number, payload: RawEvent) => {
    const seq = rows.length + 1;
    rows.push({ ...payload, raid_id: 1, snapshot_id: "snapshot-1", package_id: "p1-1", seq, rseq: seq, at });

    return { seq, ref: `${INSTALL_ONE}:${seq}`, at };
  };

  const identity = (attempt: number) => ({ chain_id: 1, attempt, slot_key: key, copy_key: key });
  const rosterRef = add(RAID_START, { kind: "roster", members: all.map(name => ({ name, online: true })) });
  const seenRef = add(RAID_START, { kind: "loot_seen", boss: item.boss, items: [{ ...item, quality: 4, slot_key: key, source_guid: source, copy_key: key, candidates: all }] });
  const chainFirst = f.firstInLine("prized", "m1", "m2");
  const chainSecond: Raider = chainFirst === "m1" ? "m2" : "m1";

  add(RAID_START, { ...identity(1), kind: "chain_start", roster_ref: rosterRef.ref, loot_seen_ref: seenRef.ref, possession: [] });
  add(RAID_START, { ...identity(1), kind: "chain_offer", member_id: chainFirst, main: NAMES[chainFirst], code: "E923", offer_no: 1, window_sec: 60, deadline: RAID_START + 60 });
  add(RAID_START + 1, { ...identity(1), kind: "chain_reply", member_id: chainFirst, sender: NAMES[chainFirst], code: "E923", offer_no: 1, answer: "keep", source: "addon", received_at: RAID_START + 1 });
  add(RAID_START + 1, { ...identity(1), ...item, kind: "award", chain: true, winner_member_id: chainFirst, winner: NAMES[chainFirst], walk: [] });
  add(RAID_START + 2, { ...identity(1), ...item, kind: "given", how: "master_loot", to: OFFICER_NAMES.officer });

  const offFirst = add(RAID_END, { kind: "roster", members: all.map(name => ({ name, online: name !== NAMES[chainFirst] })) });
  add(RAID_END, { ...identity(1), kind: "chain_fail", member_id: chainFirst, evidence: { kind: "offline_at_end", at: RAID_END, roster_ref: offFirst.ref } });
  add(RAID_END, { ...identity(2), kind: "chain_start", roster_ref: rosterRef.ref, loot_seen_ref: seenRef.ref, possession: [] });
  add(RAID_END, { ...identity(2), kind: "chain_offer", member_id: chainSecond, main: NAMES[chainSecond], code: "TAKB", offer_no: 2, window_sec: 60, deadline: RAID_END + 60 });
  add(RAID_END + 1, { ...identity(2), kind: "chain_reply", member_id: chainSecond, sender: NAMES[chainSecond], code: "TAKB", offer_no: 2, answer: "pass", source: "addon", received_at: RAID_END + 1 });
  add(RAID_END + 1, { ...identity(2), kind: "chain_exhausted" });

  const endOffset = RAID_END - RAID_START;

  const claimsAt = (at: number, attempt: number, openedAt: number, entries: readonly { readonly name: string; readonly claim: "main" | "offspec" | "pass"; readonly source?: "addon" | "lm_self" | "lm_proxy" | "timeout"; readonly reason?: string }[], revision = 1) =>
    add(at, { ...identity(attempt), ...claims(1, endOffset + (at - RAID_END), { ...fields, revision, entries: entries.map(entry => ({ source: "lm_proxy", reason: "", ...entry, at: endOffset + (at - RAID_END) })) }), opened_at: openedAt, closed_at: at, closed_by: "manual" });

  const awardAt = (at: number, attempt: number, decisionFields: ReturnType<AddonNight["decide"]>["fields"]) =>
    add(at, { ...identity(attempt), ...award(1, endOffset + (at - RAID_END), { slot: key, item: item.name, itemId: Bough, boss: item.boss, order: 1, ...decisionFields, revision: f.revision() }) });

  const failAttemptTwo = (failedWinner: Raider) => {
    const offSecond = add(RAID_END + 4, { kind: "roster", members: all.map(name => ({ name, online: name !== NAMES[chainFirst] && name !== NAMES[failedWinner] })) });
    add(RAID_END + 4, { ...identity(2), kind: "chain_fail", member_id: failedWinner, evidence: { kind: "offline_at_end", at: RAID_END + 4, roster_ref: offSecond.ref } });
    add(RAID_END + 4, { ...identity(3), kind: "chain_start", roster_ref: rosterRef.ref, loot_seen_ref: seenRef.ref, possession: [] });
    add(RAID_END + 4, { ...identity(3), kind: "chain_exhausted" });
  };

  const finish = async (delivered: { readonly attempt: number; readonly to: string } | null) => {
    if (delivered !== null) add(RAID_END + 8, { ...identity(delivered.attempt), ...item, kind: "given", how: "master_loot", to: delivered.to });
    const finalSeq = rows.length + 1;
    rows.push({ kind: "raid_end", raid_id: 1, snapshot_id: "snapshot-1", package_id: "p1-1", seq: finalSeq, rseq: finalSeq, at: RAID_END + 8, final_rseq: finalSeq, handoffs: [], copies: [key] });
    const stored = await f.data.storeEvents(onyx, INSTALL_ONE, rows, UPLOAD);
    assert.equal(stored.rejected, 0);

    return f.settleAll(AFTER_DEADLINE);
  };

  return { f, key, item, identity, add, claimsAt, awardAt, failAttemptTwo, finish };
}

test("Repeated fallback claims on one Bough copy settle only the final round and keep post-close restrictions", async t => {
  await t.test("uncontested second fallback delivers once with no credit charge", async () => {
    const run = await openRepeatedFallback("Creature-fb-uncontested");
    const { f, key } = run;

    try {
      const before = f.accounts();
      const night = await f.night();
      const firstWinner = f.firstInLine("prized", "m3", "m4");
      const other: Raider = firstWinner === "m3" ? "m4" : "m3";

      run.claimsAt(RAID_END + 3, 2, RAID_END + 1, [
        { name: NAMES[firstWinner], claim: "main" },
        { name: NAMES[other], claim: "main" },
        { name: NAMES.m5, claim: "pass", source: "timeout" },
      ]);
      run.awardAt(RAID_END + 3, 2, night.decide("prized", "recruit main", [firstWinner, other], { deliver: false }).fields);
      run.failAttemptTwo(firstWinner);

      run.claimsAt(RAID_END + 7, 3, RAID_END + 4, [
        { name: NAMES.m5, claim: "main" },
        { name: NAMES[other], claim: "pass", source: "timeout" },
      ]);
      run.awardAt(RAID_END + 7, 3, night.decide("prized", "recruit main", ["m5"]).fields);

      const settled = await run.finish({ attempt: 3, to: NAMES.m5 });
      assert.equal(settled.outcome, "settled");
      const decision = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(key);
      assert.equal(decision?.route, "fallback");
      assert.equal(decision.state, "delivered");
      assert.equal(decision.winner, "m5");
      assert.deepEqual(f.rows("SELECT slot_key, state, winner_name, ledger, note FROM addon_awards"), [
        { slot_key: key, state: "delivered", winner_name: NAMES.m5, ledger: "prized", note: null },
      ]);
      assert.deepEqual(f.rows("SELECT slot_key, state, winner_id, prized FROM qm_drops"), [
        { slot_key: key, state: "delivered", winner_id: "m5", prized: 1 },
      ]);
      assert.deepEqual(f.accounts(), before);
      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: "m5" }]);
      assert.deepEqual(activeIncidentKinds(f), []);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0);
    } finally {
      f.database.close();
    }
  });

  await t.test("contested second fallback delivers once and charges only the final contest", async () => {
    const run = await openRepeatedFallback("Creature-fb-contested");
    const { f, key } = run;

    try {
      const before = f.accounts();
      const nextTurn = f.maxTurn("prized") + 1;
      const loserTurn = Number(f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'prized' AND member_id = 'm5'")[0]?.["turn"]);
      const night = await f.night();

      run.claimsAt(RAID_END + 3, 2, RAID_END + 1, [
        { name: NAMES.m3, claim: "main" },
        { name: NAMES.m4, claim: "pass", source: "timeout" },
        { name: NAMES.m5, claim: "main" },
      ]);
      run.awardAt(RAID_END + 3, 2, night.decide("prized", "recruit main", ["m3", "m5"], { deliver: false }).fields);
      run.failAttemptTwo("m3");

      run.claimsAt(RAID_END + 7, 3, RAID_END + 4, [
        { name: NAMES.m5, claim: "main" },
        { name: NAMES.m4, claim: "main" },
      ]);
      run.awardAt(RAID_END + 7, 3, night.decide("prized", "recruit main", ["m4", "m5"]).fields);

      const settled = await run.finish({ attempt: 3, to: NAMES.m4 });
      assert.equal(settled.outcome, "settled");
      assert.deepEqual(f.rows("SELECT slot_key, state, winner_name, ledger, note FROM addon_awards"), [
        { slot_key: key, state: "delivered", winner_name: NAMES.m4, ledger: "prized", note: null },
      ]);
      assert.deepEqual(f.rows("SELECT slot_key, state, winner_id, prized FROM qm_drops"), [
        { slot_key: key, state: "delivered", winner_id: "m4", prized: 1 },
      ]);
      const expected = before.map(row => (row.startsWith("prized m4 ") ? `prized m4 -1/2 ${nextTurn}` : row.startsWith("prized m5 ") ? `prized m5 1/2 ${loserTurn}` : row));
      assert.deepEqual(f.accounts(), expected);
      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: "m4" }]);
      assert.deepEqual(activeIncidentKinds(f), []);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0);
    } finally {
      f.database.close();
    }
  });

  await t.test("unclaimed second fallback ignores main claims from the failed round", async () => {
    const run = await openRepeatedFallback("Creature-fb-unclaimed");
    const { f, key } = run;

    try {
      const before = f.accounts();
      const night = await f.night();

      run.claimsAt(RAID_END + 3, 2, RAID_END + 1, [
        { name: NAMES.m3, claim: "main" },
        { name: NAMES.m4, claim: "pass", source: "timeout" },
        { name: NAMES.m5, claim: "main" },
      ]);
      run.awardAt(RAID_END + 3, 2, night.decide("prized", "recruit main", ["m3", "m5"], { deliver: false }).fields);
      run.failAttemptTwo("m3");

      run.claimsAt(RAID_END + 7, 3, RAID_END + 4, [
        { name: NAMES.m4, claim: "pass", source: "timeout" },
        { name: NAMES.m5, claim: "pass", source: "timeout" },
      ]);
      run.awardAt(RAID_END + 7, 3, { winner: null, ledger: null, selectedGroup: null, contested: false, claimants: [] });

      const settled = await run.finish(null);
      assert.equal(settled.outcome, "settled");
      assert.deepEqual(f.rows("SELECT slot_key, state, winner_name, ledger, note FROM addon_awards"), [
        { slot_key: key, state: "unclaimed", winner_name: null, ledger: null, note: null },
      ]);
      assert.deepEqual(f.rows("SELECT slot_key, state, winner_id FROM qm_drops"), [
        { slot_key: key, state: "unallocated", winner_id: null },
      ]);
      assert.deepEqual(f.accounts(), before);
      assert.deepEqual(activeIncidentKinds(f), []);
    } finally {
      f.database.close();
    }
  });

  await t.test("same-attempt repeated revision 1 still blocks pass-to-need edits and allows factual passes", async () => {
    for (const mode of ["blocked-pass-to-need", "allowed-factual-pass"] as const) {
      const run = await openRepeatedFallback(`Creature-fb-${mode}`);
      const { f, key } = run;

      try {
        const before = f.accounts();
        const night = await f.night();

        run.claimsAt(RAID_END + 3, 2, RAID_END + 1, [
          { name: NAMES.m3, claim: "main" },
          { name: NAMES.m4, claim: "pass", source: "timeout" },
          { name: NAMES.m5, claim: "pass", source: "timeout" },
        ]);
        run.awardAt(RAID_END + 3, 2, night.decide("prized", "recruit main", ["m3"], { deliver: false }).fields);
        run.failAttemptTwo("m3");

        if (mode === "blocked-pass-to-need") {
          run.claimsAt(RAID_END + 6, 3, RAID_END + 4, [
            { name: NAMES.m4, claim: "main" },
            { name: NAMES.m5, claim: "pass", source: "timeout" },
          ], 1);
          run.claimsAt(RAID_END + 7, 3, RAID_END + 4, [
            { name: NAMES.m4, claim: "main" },
            { name: NAMES.m5, claim: "main" },
          ], 1);
          run.awardAt(RAID_END + 7, 3, night.decide("prized", "recruit main", ["m4", "m5"]).fields);
          await run.finish({ attempt: 3, to: NAMES.m4 });
          assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards"), [{ slot_key: key, state: "conflict" }]);
          assert.deepEqual(f.rows("SELECT slot_key FROM qm_drops"), []);
          assert.deepEqual(f.accounts(), before);
        } else {
          run.claimsAt(RAID_END + 6, 3, RAID_END + 4, [
            { name: NAMES.m4, claim: "main" },
            { name: NAMES.m5, claim: "main" },
          ], 1);
          run.claimsAt(RAID_END + 7, 3, RAID_END + 4, [
            { name: NAMES.m4, claim: "pass", source: "lm_self", reason: "already-owned" },
            { name: NAMES.m5, claim: "main" },
          ], 2);
          run.awardAt(RAID_END + 7, 3, night.decide("prized", "recruit main", ["m5"]).fields);
          await run.finish({ attempt: 3, to: NAMES.m5 });
          assert.deepEqual(f.rows("SELECT slot_key, state, winner_name, note FROM addon_awards"), [
            { slot_key: key, state: "delivered", winner_name: NAMES.m5, note: null },
          ]);
          assert.deepEqual(f.rows("SELECT slot_key, state, winner_id FROM qm_drops"), [
            { slot_key: key, state: "delivered", winner_id: "m5" },
          ]);
          assert.deepEqual(f.accounts(), before);
          assert.deepEqual(activeIncidentKinds(f), []);
        }
      } finally {
        f.database.close();
      }
    }
  });

  await t.test("forged next-attempt claims without chain_fail cannot override the locked fallback round", async () => {
    const run = await openRepeatedFallback("Creature-fb-forged");
    const { f, key } = run;

    try {
      const before = f.accounts();
      const night = await f.night();

      run.claimsAt(RAID_END + 3, 2, RAID_END + 1, [
        { name: NAMES.m4, claim: "main" },
        { name: NAMES.m5, claim: "pass", source: "timeout" },
      ], 1);
      run.awardAt(RAID_END + 3, 2, night.decide("prized", "recruit main", ["m4"], { deliver: false }).fields);
      run.claimsAt(RAID_END + 5, 3, RAID_END + 4, [
        { name: NAMES.m4, claim: "main" },
        { name: NAMES.m5, claim: "main" },
      ], 1);
      run.awardAt(RAID_END + 5, 3, night.decide("prized", "recruit main", ["m4", "m5"]).fields);

      await run.finish({ attempt: 2, to: NAMES.m4 });
      assert.deepEqual(f.rows("SELECT slot_key, state, winner_name, note FROM addon_awards"), [
        { slot_key: key, state: "delivered", winner_name: NAMES.m4, note: null },
      ]);
      assert.deepEqual(f.rows("SELECT slot_key, state, winner_id FROM qm_drops"), [
        { slot_key: key, state: "delivered", winner_id: "m4" },
      ]);
      assert.deepEqual(f.accounts(), before);
      assert.ok(activeIncidentKinds(f).includes("invalid_chain_event"));
    } finally {
      f.database.close();
    }
  });

  await t.test("missing-status handoff recovery reset to attempt 1 ignores earlier-term claims and charges only the final contest", async () => {
    for (const recovery of ["standin", "returning-writer"] as const) {
      const setup = await guild();
      const { f, onyx, amber } = setup;

      try {
        setSerializationInterest(f, []);
        await bindBothWriters(setup);
        const before = f.accounts();
        const nextTurn = f.maxTurn("prized") + 1;
        const loserTurn = Number(f.rows("SELECT turn FROM qm_accounts WHERE ledger = 'prized' AND member_id = 'm5'")[0]?.["turn"]);
        const night = await f.night();
        const source = `Creature-fb-recovery-${recovery}`;
        const key = `1:${source}:${Bough}:1` as const;
        const item = { item_id: Bough, name: "Twisted Bough of the World Tree", boss: "Nythus" };
        const attemptOne = { chain_id: 1, attempt: 1, slot_key: key, copy_key: key };
        const raiders = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

        const group = [
          ["m1", NAMES.m1], ["m2", NAMES.m2], ["m3", NAMES.m3], ["m4", NAMES.m4], ["m5", NAMES.m5],
          ["officer", OFFICER_NAMES.officer], ["standin", OFFICER_NAMES.standin],
        ] as const;

        const endOffset = RAID_END - RAID_START;

        const push = (rows: RawEvent[], installId: string, at: number, payload: RawEvent) => {
          const seq = rows.length + 1;
          rows.push({ ...payload, ...chainEnvelope, seq, rseq: seq, at });

          return `${installId}:${seq}`;
        };

        const rosterMembers = (offline: string | null) => group.map(([, name]) => ({ name, online: name !== offline }));

        const lootPayload = () => ({ kind: "loot_seen", boss: item.boss, items: [{ ...item, quality: 4, slot_key: key, source_guid: source, copy_key: key, candidates: raiders }] });

        const claimsPayload = (
          at: number,
          openedAt: number,
          entries: readonly { readonly name: string; readonly claim: "main" | "pass"; readonly source?: "lm_proxy" | "timeout" }[],
        ): RawEvent => ({
          ...attemptOne,
          ...claims(1, endOffset + (at - RAID_END), {
            slot: key, item: item.name, itemId: Bough, batch: key, revision: 1,
            entries: entries.map(entry => ({ source: "lm_proxy", reason: "", ...entry, at: endOffset + (at - RAID_END) })),
          }),
          opened_at: openedAt, closed_at: at, closed_by: "manual",
        });

        const awardPayload = (at: number, decisionFields: ReturnType<AddonNight["decide"]>["fields"]): RawEvent => ({
          ...attemptOne,
          ...award(1, endOffset + (at - RAID_END), { slot: key, item: item.name, itemId: Bough, boss: item.boss, order: 1, ...decisionFields, revision: f.revision() }),
        });

        const writerA: RawEvent[] = [];
        const writerB: RawEvent[] = [];
        const initialRoster = push(writerA, INSTALL_ONE, RAID_START, { kind: "roster", members: rosterMembers(null) });
        const initialSeen = push(writerA, INSTALL_ONE, RAID_START, lootPayload());
        push(writerA, INSTALL_ONE, RAID_START, { ...attemptOne, kind: "chain_start", roster_ref: initialRoster, loot_seen_ref: initialSeen, possession: [] });
        push(writerA, INSTALL_ONE, RAID_START + 1, { ...attemptOne, kind: "chain_exhausted" });
        push(writerA, INSTALL_ONE, RAID_END, claimsPayload(RAID_END, RAID_START + 2, [
          { name: NAMES.m3, claim: "main" },
          { name: NAMES.m4, claim: "pass", source: "timeout" },
          { name: NAMES.m5, claim: "main" },
        ]));
        push(writerA, INSTALL_ONE, RAID_END, awardPayload(RAID_END, night.decide("prized", "recruit main", ["m3", "m5"], { deliver: false }).fields));
        const offlineRoster = push(writerA, INSTALL_ONE, RAID_END + 1, { kind: "roster", members: rosterMembers(NAMES.m3) });
        push(writerA, INSTALL_ONE, RAID_END + 1, { ...attemptOne, kind: "chain_fail", member_id: "m3", evidence: { kind: "offline_at_end", at: RAID_END + 1, roster_ref: offlineRoster } });

        const edgeAB = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: writerA.length };

        if (recovery === "returning-writer") {
          const lootOpen = group.map(([memberId, main]) => ({
            copy_key: key, member_id: memberId, main, group_state: "online", lootable: memberId.startsWith("m"), possession: false,
          }));

          push(writerB, INSTALL_TWO, RAID_END + 2, {
            kind: "handoff", ...edgeAB, from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin,
            chain_status: {
              copies: [{ ...attemptOne, state: "failed" }], loot_open: lootOpen, offers: [], passes: [],
              failures: [{ copy_key: key, member_id: "m3", evidence_kind: "offline_at_end", roster_ref: offlineRoster, at: RAID_END + 1 }],
              holders: [], codes: [],
            },
          });
          push(writerB, INSTALL_TWO, RAID_END + 2, { kind: "roster", members: rosterMembers(NAMES.m3) });
        }

        const edgeBA = { from_install_id: INSTALL_TWO, to_install_id: INSTALL_ONE, last_rseq: writerB.length };
        const returning = recovery === "returning-writer";

        const handoffTarget = returning
          ? { edge: edgeBA, handoffs: [edgeAB, edgeBA], from: OFFICER_NAMES.standin, to: OFFICER_NAMES.officer, rows: writerA, installId: INSTALL_ONE,
            history: [INSTALL_ONE, INSTALL_TWO, INSTALL_ONE], uploads: [[onyx, INSTALL_ONE, writerA], [amber, INSTALL_TWO, writerB]] as const }
          : { edge: edgeAB, handoffs: [edgeAB], from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin, rows: writerB, installId: INSTALL_TWO,
            history: [INSTALL_ONE, INSTALL_TWO], uploads: [[amber, INSTALL_TWO, writerB], [onyx, INSTALL_ONE, writerA]] as const };

        push(handoffTarget.rows, handoffTarget.installId, RAID_END + 3, { kind: "handoff", ...handoffTarget.edge, from: handoffTarget.from, to: handoffTarget.to, held_copy: key });
        const recoveryRoster = push(handoffTarget.rows, handoffTarget.installId, RAID_END + 3, { kind: "roster", members: rosterMembers(NAMES.m3) });
        const recoverySeen = push(handoffTarget.rows, handoffTarget.installId, RAID_END + 4, lootPayload());
        push(handoffTarget.rows, handoffTarget.installId, RAID_END + 4, { ...attemptOne, kind: "chain_start", roster_ref: recoveryRoster, loot_seen_ref: recoverySeen, possession: [] });
        push(handoffTarget.rows, handoffTarget.installId, RAID_END + 5, { ...attemptOne, kind: "chain_exhausted" });
        push(handoffTarget.rows, handoffTarget.installId, RAID_END + 6, claimsPayload(RAID_END + 6, RAID_END + 5, [
          { name: NAMES.m4, claim: "main" },
          { name: NAMES.m5, claim: "main" },
        ]));
        push(handoffTarget.rows, handoffTarget.installId, RAID_END + 6, awardPayload(RAID_END + 6, night.decide("prized", "recruit main", ["m4", "m5"]).fields));
        push(handoffTarget.rows, handoffTarget.installId, RAID_END + 7, { ...attemptOne, ...item, kind: "given", how: "master_loot", to: NAMES.m4 });
        push(handoffTarget.rows, handoffTarget.installId, RAID_END + 7, { kind: "raid_end", final_rseq: handoffTarget.rows.length + 1, handoffs: handoffTarget.handoffs, copies: [key] });

        const [firstUpload, secondUpload] = handoffTarget.uploads;
        assert.equal((await f.data.storeEvents(firstUpload[0], firstUpload[1], firstUpload[2], UPLOAD)).rejected, 0, `${recovery} first upload rejected`);
        assert.deepEqual(f.rows("SELECT kind, pending FROM qm_chain_incidents WHERE superseded_at IS NULL"), [{ kind: "missing_status", pending: 1 }], `${recovery} missing status before prior upload`);
        assert.equal((await f.data.storeEvents(secondUpload[0], secondUpload[1], secondUpload[2], UPLOAD)).rejected, 0, `${recovery} second upload rejected`);

        const settled = await f.settleAll(AFTER_DEADLINE);
        assert.equal(settled.outcome, "settled", `${recovery} settlement outcome`);
        const decision = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(key);
        assert.deepEqual([decision?.route, decision?.state, decision?.winner], ["fallback", "delivered", "m4"], `${recovery} copy decision`);
        assert.deepEqual(f.rows("SELECT state, history FROM qm_chain_reports"), [{ state: "reconciled", history: JSON.stringify(handoffTarget.history) }], `${recovery} report`);
        assert.deepEqual(f.rows("SELECT slot_key, state, winner_name, ledger, note FROM addon_awards"), [
          { slot_key: key, state: "delivered", winner_name: NAMES.m4, ledger: "prized", note: null },
        ], `${recovery} addon award`);
        assert.deepEqual(f.rows("SELECT slot_key, state, winner_id, prized FROM qm_drops"), [
          { slot_key: key, state: "delivered", winner_id: "m4", prized: 1 },
        ], `${recovery} drop`);

        const expected = before.map(row => (row.startsWith("prized m4 ") ? `prized m4 -1/2 ${nextTurn}` : row.startsWith("prized m5 ") ? `prized m5 1/2 ${loserTurn}` : row));
        assert.deepEqual(f.accounts(), expected, `${recovery} accounts`);
        assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: "m4" }], `${recovery} holder`);
        assert.deepEqual(f.rows("SELECT kind FROM qm_chain_incidents WHERE superseded_at IS NULL"), [], `${recovery} chain incidents`);
        assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, `${recovery} loot incidents`);
      } finally {
        f.database.close();
      }
    }
  });
});

test("An ordinary unclaimed trade note after a chain raid creates no incident", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const raid = { raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1" };
  const item = { slot: "Creature-ordinary:1", item: "Synthetic ring", itemId: 1234 };
  await f.data.storeEvents(onyx, INSTALL_ONE, [
    { ...roster(1, 100, [NAMES.m2]), ...raid, rseq: 1 },
    { ...lootSeen(2, 150, "Nythus", [item]), ...raid, rseq: 2 },
    { ...claims(3, 234, { ...item, entries: [] }), ...raid, rseq: 3 },
    { ...award(4, 235, { ...item, boss: "Nythus", order: 1, winner: null, revision: f.revision() }), ...raid, rseq: 4 },
    { ...raid, seq: 5, rseq: 5, at: RAID_END, kind: "raid_end", final_rseq: 5, handoffs: [], copies: [] },
    { ...given(6, RAID_END - RAID_START + 1, NAMES.m2, item), ...raid, how: "manual_unclaimed" },
  ], UPLOAD);

  const view = (await f.settlement.awards(1, AFTER_DEADLINE)).find(row => row.slot_key === item.slot);
  assert.equal(view?.reported_to, NAMES.m2);
  assert.equal(view.given_to, null);
  assert.equal(view.winner, null);
  assert.deepEqual(f.rows("SELECT state FROM qm_chain_reports"), [{ state: "reconciled" }]);
  await queueSerializationNotices(f.d1);
  assert.deepEqual({ incidents: activeIncidentKinds(f), jobs: f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'legendary:incident:%'") },
    { incidents: [], jobs: 0 });
});

test("Backfill takes the official before turn and freezes permanent positions", async t => {
  const { f, positions } = await guild(t);

  f.database.exec(`INSERT INTO members (id, display_name, rank, joined_at) VALUES ('new-2', 'Synthetic', 'raider', '2026-09-10T00:00:00Z');
      INSERT INTO qm_accounts (season_id, ledger, member_id, turn) VALUES (1, 'prized', 'new-2', 9);
      UPDATE qm_accounts SET turn = 10 WHERE member_id = 'm5' AND ledger = 'prized';`);
  f.database.prepare(`INSERT INTO qm_drops (season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, winner_id, result)
      VALUES (1, 1, 'Synthetic', 'Synthetic Prize', 1, 'delivered', 'gm', ?, 'm5', ?)`).run(BEFORE, JSON.stringify({
    ledger: "prized", contested: true, winnerId: "m5", entries: [{ memberId: "m5", before: { turn: 8 }, after: { turn: 10 } }],
  }));

  await runTestEffect(f.d1, assignLegendaryPositions(FROZEN, FROZEN));
  const expected = [...positions, "new-2"];
  assert.deepEqual((await runTestEffect(f.d1, readLegendaryPositions(1))).map(row => row.member_id), expected);
  assert.deepEqual(f.rows("SELECT member_id, seq FROM qm_legendary_positions WHERE season_id = 1 ORDER BY seq"), [
    { member_id: "m5", seq: 1 },
    { member_id: "new-2", seq: 2 },
  ]);
  assert.throws(() => f.database.exec("UPDATE qm_legendary_positions SET seq = 123 WHERE member_id = 'm5'"), /Legendary positions are permanent/u);
  assert.throws(() => f.database.exec("DELETE FROM qm_legendary_positions WHERE member_id = 'm5'"), /Legendary positions are permanent/u);
});

test("The assignment cutover refuses active rows and makes historical rows read-only", async t => {
  const { f } = await guild(t);

  const migration = readFileSync(new URL("../../../../packages/core/migrations/162_legendary_assignment_cutover.sql", import.meta.url), "utf8");
  f.database.exec("DROP TRIGGER qm_assignment_insert; DROP TRIGGER qm_assignment_update; DROP TRIGGER qm_assignment_delete");
  const insert = "INSERT INTO qm_assignments (item_id, item_name, member_id, published_by, published_at) VALUES (7, 'Synthetic', 'm1', 'gm', '2026-09-10T00:00:00Z')";
  f.database.exec(insert);
  assert.throws(() => {
    f.database.exec("BEGIN");

    try { f.database.exec(migration); } finally { f.database.exec("ROLLBACK"); }
  }, /finish_legacy_assignments_before_cutover/u);
  f.database.exec("UPDATE qm_assignments SET revoked_at = '2026-09-11T00:00:00Z', revoked_by = 'gm'");
  f.database.exec(migration);
  assert.throws(() => f.database.exec(insert), /Legendary assignments are read-only/u);
  assert.throws(() => f.database.exec("UPDATE qm_assignments SET item_name = 'Other'"), /Legendary assignments are read-only/u);
  assert.throws(() => f.database.exec("DELETE FROM qm_assignments"), /Legendary assignments are read-only/u);
});

test("The cutover waits for the assignment snapshot window and for pending uploads", async () => {
  const { f } = await guild();
  const db = f.database;

  try {
    const migration = readFileSync(new URL("../../../../packages/core/migrations/162_legendary_assignment_cutover.sql", import.meta.url), "utf8");

    function expectBlocked() {
      db.exec("BEGIN");

      try {
        assert.throws(() => db.exec(migration), /finish_legacy_assignments_before_cutover/u);
      } finally {
        db.exec("ROLLBACK");
      }
    }

    db.exec(`DROP TRIGGER qm_assignment_insert;
      DROP TRIGGER qm_assignment_update;
      DROP TRIGGER qm_assignment_delete;
      UPDATE raids SET starts_at = datetime('now', '-7 hours'), ends_at = datetime('now', '-5 hours') WHERE id = 2;
      INSERT INTO raid_loot_snapshots VALUES (2, datetime('now', '-7 hours'), '{"assignments":[{"item_id":7}]}');`);
    expectBlocked();

    db.exec(`UPDATE raids SET starts_at = datetime('now', '-9 hours'), ends_at = datetime('now', '-7 hours') WHERE id = 2;
      INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at)
        VALUES (2, 'collecting', datetime('now'), datetime('now'));`);
    expectBlocked();

    db.exec("UPDATE addon_raid_settlements SET state = 'settled' WHERE raid_id = 2");
    db.exec(migration);
  } finally {
    db.close();
  }
});

test("A linked older master looter records possession without selecting the writer", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: "0.14.15" });
  const data = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });

  const given = { seq: 2, at: RAID_START + 400, kind: "given", how: "master_loot", item_id: Bough,
    name: "Twisted Bough of the World Tree", slot_key: data.given["slot_key"] ?? null, to: ALT_OF_M1 };

  await f.data.storeEvents(onyx, INSTALL_ONE, [{ ...given, seq: 1, how: "manual_unclaimed" }], UPLOAD);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder'"), 0);
  await f.data.storeEvents(onyx, INSTALL_ONE, [given], UPLOAD);

  assert.deepEqual(f.rows("SELECT member_id, reason FROM qm_chain_events WHERE kind = 'holder'"), [
    { member_id: "m1", reason: "given by an unsupported addon" },
  ]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_reports WHERE json_array_length(history) > 0"), 0);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'unsupported_given_raid_unknown'"), 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
});

test("A delayed freeze reads the earlier main and approved role", async t => {
  const { f, onyx } = await guild(t);

  f.database.prepare("UPDATE characters SET is_main = 0, role = 'tank', qm_changed_by = 'm1', qm_changed_at = ? WHERE id = 1")
    .run("2026-09-18T16:31:00.000Z");
  f.database.prepare("UPDATE characters SET is_main = 1, qm_changed_by = 'm1', qm_changed_at = ? WHERE id = 9")
    .run("2026-09-18T16:31:00.000Z");
  const reply = await f.data.state(onyx.id, "2026-09-18T16:32:00.000Z", { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const candidate = reply.chains?.[0]?.candidates.find(row => row.member_id === "m1");

  assert.equal(candidate?.main, NAMES.m1);
  assert.equal(candidate.eligible, true);
  assert.equal(reply.characters.find(row => row.member_id === "m1" && row.main)?.role, "dps");
});

test("A corrective trade needs the giver even when the writer saw the trade", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const copy = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  const rows = copy.rows.map(row => row["kind"] === "given" ? { ...row, to: NAMES.m2 } : row);
  await f.data.storeEvents(onyx, INSTALL_ONE, rows, UPLOAD);
  const officer = { memberId: "officer", key: "start-transfer", now: "2026-09-18T19:11:00.000Z" };
  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, officer, "taldramir", { action: "transfer", copy: copy.key, reason: "Synthetic wrong receipt" }));
  const transfer = f.rows("SELECT id FROM qm_chain_events WHERE kind = 'corrective_transfer'")[0]?.["id"];
  const transferId = decodePositiveInt(transfer);
  const last = copy.rows.at(-1);
  assert.ok(last);
  const seq = copy.rows.length + 1;
  await f.data.storeEvents(onyx, INSTALL_ONE, [{ ...last, ...copy.given, kind: "given", how: "trade", at: RAID_END + 700, seq, rseq: seq }],
    "2026-09-18T19:15:00.000Z");

  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(copy.key)?.state, "wrong_receipt");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE member_id = 'm1' AND kind = 'holder'"), 0);

  await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m2", key: "giver-transfer", now: "2026-09-18T19:16:00.000Z" }, "taldramir", { action: "confirm_transfer", record: transferId }));
  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(copy.key)?.state, "transferred");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE member_id = 'm1' AND kind = 'holder'"), 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE member_id = 'm2' AND kind = 'holder_void'"), 1);
});

test("A corrective transfer clears a declaration from the original possession", async t => {
  for (const { name, skew, lootDelay } of [
    { name: "10 seconds of writer clock skew", skew: 10, lootDelay: 0 },
    { name: "300 seconds of writer clock skew", skew: 300, lootDelay: 0 },
    { name: "-300 seconds of writer clock skew", skew: -300, lootDelay: 600 },
    { name: "receipt 20 minutes before the raid start", skew: 0, lootDelay: -1_444 },
  ]) {
    await t.test(name, async subtest => {
      const { f, onyx } = await guild(subtest);

      await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
      const copy = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true, start: RAID_START + lootDelay + skew });

      const rows = copy.rows.map(row => Match.value(row["kind"]).pipe(
        Match.when("given", () => ({ ...row, to: NAMES.m2 })),
        Match.when("raid_end", () => ({ ...row, at: RAID_END + skew })),
        Match.orElse(() => row),
      ));

      await f.data.storeEvents(onyx, INSTALL_ONE, rows, UPLOAD);
      const actor = { memberId: "m2", key: "declare-after-receipt", now: new Date((RAID_START + lootDelay + 245) * 1_000).toISOString() };
      await runTestEffect(f.d1, runLegendaryMemberAction(actor, "taldramir", { action: "declare" }));
      const declaration = decodeInt(f.rows("SELECT id FROM qm_chain_events WHERE evidence = 'declared'")[0]?.["id"]);

      const prior = f.database.prepare(`INSERT INTO qm_chain_events (chain_id, member_id, kind, source, evidence, by, at)
          VALUES (1, 'm2', 'holder', 'member', 'declared', 'm2', ?) RETURNING id`);

      const beforeRaid = decodeInt(prior.get(new Date((RAID_START - RAID_BEFORE_SECONDS - 1) * 1_000).toISOString())?.["id"]);
      const previousWeek = decodeInt(prior.get("2026-09-11T17:00:00.000Z")?.["id"]);

      await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "skewed-transfer", now: UPLOAD }, "taldramir", { action: "transfer", copy: copy.key, reason: "Synthetic wrong receipt" }));
      const record = decodeInt(f.rows("SELECT id FROM qm_chain_events WHERE kind = 'corrective_transfer'")[0]?.["id"]);
      await runTestEffect(f.d1, runLegendaryMemberAction({ ...actor, key: "skewed-giver", now: UPLOAD }, "taldramir", { action: "confirm_transfer", record }));
      await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "skewed-recipient", now: UPLOAD }, "taldramir", { action: "confirm_transfer", record }));

      assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(copy.key)?.state, "transferred");
      assert.deepEqual(f.rows("SELECT id FROM qm_chain_active_holders WHERE member_id = 'm2' ORDER BY id"), [{ id: beforeRaid }, { id: previousWeek }]);
      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders WHERE copy_key = ?", copy.key), [{ member_id: "m1" }]);
      assert.deepEqual(f.rows("SELECT voids_id FROM qm_chain_events WHERE kind = 'holder_void' AND voids_id = ?", declaration), [{ voids_id: declaration }]);
    });
  }
});

test("An impossible transfer keeps the wrong recipient as holder and frees the winner at freeze", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const copy = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  await f.data.storeEvents(onyx, INSTALL_ONE, copy.rows.map(row => row["kind"] === "given" ? { ...row, to: NAMES.m2 } : row), UPLOAD);
  const officer = { memberId: "officer", now: AFTER_DEADLINE, key: "start-impossible" };
  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, officer, "taldramir", { action: "transfer", copy: copy.key, reason: "Synthetic wrong receipt" }));
  const transfer = decodePositiveInt(f.rows("SELECT id FROM qm_chain_events WHERE kind = 'corrective_transfer'")[0]?.["id"]);
  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { ...officer, key: "trade-expired" }, "taldramir", { action: "transfer_impossible", record: transfer, reason: "Trade expired" }));
  const decision = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(copy.key);
  assert.equal(decision?.state, "wrong_receipt");
  assert.equal(decision.unresolved, false);
  const next = await f.data.state(onyx.id, NEXT, { raidId: 3, installId: INSTALL_ONE, addonVersion: RELEASE });
  const winner = next.chains?.[0]?.candidates.find(member => member.member_id === "m1");
  assert.ok(winner?.eligible && !winner.unresolved && !winner.holder);
  assert.equal(next.chains?.[0]?.candidates.find(member => member.member_id === "m2")?.holder, true);
});

test("Duplicate holder incidents count distinct copies and skip a voided holder", async t => {
  for (const existing of ["unknown copy", "voided copy", "another copy"]) {
    await t.test(existing, async subtest => {
      const { f, onyx } = await guild(subtest);

      await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
      const carried = existing === "unknown copy" ? null : "2:Synthetic:266151:1";

      const original = f.database.prepare(`INSERT INTO qm_chain_events
          (chain_id, member_id, kind, source, by, at, copy_key, raid_id)
          VALUES (1, 'm1', 'holder', 'member', 'm1', ?, ?, ?) RETURNING id`).get(FROZEN, carried, carried === null ? null : 2);

      if (existing === "voided copy") {
        const id = decodeInt(original?.["id"]);
        await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "confirm-old", now: UPLOAD }, "taldramir", { action: "confirm_void", record: id }));
        await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "void-old", now: UPLOAD }, "taldramir", { action: "holder_void", record: id, reason: "Synthetic correction" }));
        assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'"), 1);
      }

      const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
      await f.data.storeEvents(onyx, INSTALL_ONE, run.rows, UPLOAD);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'duplicate_holder'"), existing === "another copy" ? 1 : 0);
    });
  }
});

test("A confirmed officer transfer voids every holder fact for the giver and copy", async t => {
  const { f, onyx, amber } = await guild(t);

  await f.data.state(amber.id, FROZEN, { raidId: 1, installId: INSTALL_TWO, addonVersion: RELEASE });
  const copy = raidEvents({ raidId: 1, installId: INSTALL_TWO, expected: ["m1"], pass: false, delivered: true });
  const events = copy.rows.map(row => row["kind"] === "given" ? { ...row, to: OFFICER_NAMES.officer } : row);
  await f.data.storeEvents(amber, INSTALL_TWO, events, UPLOAD);
  const officer = { memberId: "officer", key: "officer-transfer", now: "2026-09-18T19:11:00.000Z" };
  f.database.prepare(`INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at, raid_id, copy_key)
      VALUES (1, 'officer', 'holder', 'member', 'officer', ?, 1, ?)`).run(UPLOAD, copy.key);
  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, officer, "taldramir", { action: "transfer", copy: copy.key, reason: "Synthetic officer receipt" }));
  const id = decodePositiveInt(f.rows("SELECT id FROM qm_chain_events WHERE kind = 'corrective_transfer'")[0]?.["id"]);
  await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "officer", key: "officer-giver", now: officer.now }, "taldramir", { action: "confirm_transfer", record: id }));
  await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "officer-recipient", now: officer.now }, "taldramir", { action: "confirm_transfer", record: id }));
  const original = events.filter(row => row["kind"] === "given");
  assert.equal(original.length, 1);
  const imported = await f.data.importLegendaryRaid({ actorId: "gm", raidId: 1, installId: INSTALL_TWO, events: original, now: AFTER_DEADLINE });
  assert.equal(imported.outcome === "imported" && imported.stored, 0);
  assert.equal((await f.data.storeEvents(amber, INSTALL_TWO, original, AFTER_DEADLINE)).stored, 0);
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders WHERE copy_key = ?", copy.key), [{ member_id: "m1" }]);
  const state = await f.data.state(onyx.id, NEXT, { raidId: 3, installId: INSTALL_ONE, addonVersion: RELEASE });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE member_id = 'officer' AND kind = 'holder_void'"), 2);
  assert.equal(state.chains?.[0]?.candidates.find(member => member.member_id === "officer")?.holder, false);
  assert.equal(state.chains?.[0]?.candidates.find(member => member.member_id === "m1")?.holder, true);
});

test("One install cannot reuse its event sequence to create facts in a second raid", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  await f.data.state(onyx.id, FROZEN, { raidId: 2, installId: INSTALL_ONE, addonVersion: RELEASE });
  const first = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  const second = raidEvents({ raidId: 2, installId: INSTALL_ONE, expected: ["m2"], pass: false, delivered: true });
  await Promise.all([f.data.storeEvents(onyx, INSTALL_ONE, first.rows, UPLOAD), f.data.storeEvents(onyx, INSTALL_ONE, second.rows, UPLOAD)]);

  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder'"), 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_copies"), 1);
  assert.ok(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'install_sequence_reused'") > 0);
});

test("A stand-in import with a mismatched snapshot records one incident and no award", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  const events = run.rows.map(row => ({ ...row, snapshot_id: "snapshot-2" }));
  const request = { actorId: "gm", raidId: 1, installId: INSTALL_ONE, now: UPLOAD, events };

  assert.equal((await f.data.importLegendaryRaid({ ...request, actorId: "m1" })).outcome, "not_authorized");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents"), 0);
  assert.equal((await f.data.importLegendaryRaid(request)).outcome, "invalid_import");
  assert.equal((await f.data.importLegendaryRaid(request)).outcome, "invalid_import");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'unverified_stand_in'"), 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder'"), 0);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0);
});

const chainEnvelope = { raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1" };

function appendRaidEvent(rows: RawEvent[], offset: number, fields: RawEvent) {
  const seq = rows.length + 1;
  rows.push({ ...fields, ...chainEnvelope, seq, rseq: seq, at: RAID_START + offset });
}

async function bindBothWriters({ f, onyx, amber }: Pick<Awaited<ReturnType<typeof guild>>, "f" | "onyx" | "amber">) {
  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  await f.data.state(amber.id, FROZEN, { raidId: 1, installId: INSTALL_TWO, addonVersion: RELEASE });
}

function activeIncidentKinds(f: Awaited<ReturnType<typeof openFixture>>) {
  return f.rows("SELECT * FROM qm_chain_incidents ORDER BY kind")
    .filter(row => row["superseded_at"] == null && row["pending"] !== 1 && row["resolved_at"] == null).map(row => row["kind"]);
}

test("Two Boughs keep passes on their own copies when a new writer reopens the corpse", async t => {
  for (const order of ["A first", "B first", "interrupted", "B reopens before A uploads"]) {
    await t.test(order, async subtest => {
      const setup = await guild(subtest);
      const { f, onyx, amber, positions } = setup;

      await bindBothWriters(setup);
      const [first, second] = (["m1", "m2"] as const).toSorted((a, b) => positions.indexOf(a) - positions.indexOf(b));
      assert.ok(first && second);
      const expected = expectedPassAndReopen(first, second);
      const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: [first, second], pass: true, delivered: true });
      const source = "Creature-test-1";
      const slot = `${source}:2`;
      const key = `1:${source}:${Bough}:2`;
      const item = { item_id: Bough, name: "Twisted Bough of the World Tree", boss: "Nythus" };
      const identity = { chain_id: 1, attempt: 1, copy_key: key, slot_key: slot };

      const writerA = run.rows.slice(0, -1).map(row => row["kind"] === "loot_seen" ? { ...row, items: [
        { ...item, source_guid: source, copy_key: run.key, slot_key: `${source}:1` },
        { ...item, source_guid: source, copy_key: key, slot_key: slot },
      ] } : row);

      const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: writerA.length };
      appendRaidEvent(writerA, 290, { kind: "raid_end", final_rseq: writerA.length + 1, handoffs: [edge], copies: [run.key, key] });

      const writerB: RawEvent[] = [];
      appendRaidEvent(writerB, 299, { kind: "roster", members: [{ name: OFFICER_NAMES.standin, online: true }] });
      appendRaidEvent(writerB, 300, { kind: "handoff", ...edge, from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin,
        chain_status: {
          copies: [{ ...run.given, state: "delivered", winner_member_id: second, awarded_at: RAID_START + 245, route: "chain" },
            { ...identity, state: "seen", roster_ref: `${INSTALL_ONE}:1`, loot_seen_ref: `${INSTALL_ONE}:2` }],
          loot_open: [run.key, key].flatMap(copy_key => [first, second].map(member_id => ({
            copy_key, member_id, main: NAMES[member_id], group_state: "online", possession: false,
          }))),
          offers: [{ copy_key: run.key, attempt: 1, offer_no: 1, member_id: first, main: NAMES[first], code: "AB23", deadline: RAID_START + 242 },
            { copy_key: run.key, attempt: 1, offer_no: 2, member_id: second, main: NAMES[second], code: "CD45", deadline: RAID_START + 244 }],
          passes: [{ copy_key: run.key, member_id: first }], failures: [], holders: [{ chain_id: 1, member_id: second }], codes: ["AB23", "CD45"],
        } });
      const reopened = order === "B reopens before A uploads";

      if (reopened) appendRaidEvent(writerB, 301, { kind: "loot_seen", boss: item.boss,
        items: [{ ...item, ...identity, source_guid: source, candidates: [NAMES[first], NAMES[second]] }] });

      appendRaidEvent(writerB, 301, { ...identity, kind: "chain_start", roster_ref: `${INSTALL_ONE}:1`,
        loot_seen_ref: reopened ? `${INSTALL_TWO}:3` : `${INSTALL_ONE}:2`, possession: [] });
      const offer = { member_id: first, main: NAMES[first], offer_no: 1, code: "EF67", deadline: RAID_START + 362, window_sec: 60 };
      appendRaidEvent(writerB, 302, { ...identity, ...offer, kind: "chain_offer" });
      appendRaidEvent(writerB, 304, { ...identity, ...offer, kind: "chain_reply", sender: NAMES[first], source: "addon",
        answer: "keep", received_at: RAID_START + 304 });
      appendRaidEvent(writerB, 305, { ...identity, ...item, kind: "award", chain: true, winner_member_id: first, winner: NAMES[first], walk: [] });
      appendRaidEvent(writerB, 306, { ...identity, ...item, kind: "given", how: "master_loot", to: NAMES[first] });
      appendRaidEvent(writerB, RAID_END - RAID_START, { kind: "raid_end", final_rseq: writerB.length + 1, handoffs: [edge], copies: [run.key, key] });

      if (order === "A first") {
        await f.data.storeEvents(onyx, INSTALL_ONE, writerA, UPLOAD);
        assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_copies"), 2);
      }

      if (order === "interrupted") {
        await f.data.storeEvents(amber, INSTALL_TWO, writerB.slice(0, 4), UPLOAD);
        assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_copies"), 2);
      }

      await f.data.storeEvents(amber, INSTALL_TWO, writerB, UPLOAD);
      const secondBeforeResend = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(key));
      assert.equal(secondBeforeResend?.winner, first);
      assert.equal(secondBeforeResend?.state, "delivered");
      await f.data.storeEvents(onyx, INSTALL_ONE, writerA, UPLOAD);
      assert.equal((await f.data.storeEvents(amber, INSTALL_TWO, writerB, UPLOAD)).stored, 0);
      const decisions = await runTestEffect(f.d1, legendaryCopyDecisions(1));
      assert.deepEqual([...decisions.values()].map(row => ({ state: row.state, winner: row.winner, passes: row.record["passes"] })), expected.copies);
      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder' ORDER BY copy_key").map(row => row["member_id"]), expected.holders);
      assert.deepEqual(activeIncidentKinds(f), expected.incidents);
      assert.equal(f.rows("SELECT state FROM qm_chain_reports")[0]?.["state"], expected.report);
    });
  }
});

test("A completed prior writer blocks forged handoff state at any claimed last sequence", async t => {
  for (const last_rseq of [0, undefined, 20]) {
    await t.test(String(last_rseq), async subtest => {
      const setup = await guild(subtest);
      const { f, onyx, amber } = setup;

      await bindBothWriters(setup);
      const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
      const prior = run.rows.slice(0, 4);
      appendRaidEvent(prior, 290, { kind: "raid_end", final_rseq: 5, copies: [run.key], handoffs: [] });
      await f.data.storeEvents(onyx, INSTALL_ONE, prior, UPLOAD);
      const writerB: RawEvent[] = [];
      appendRaidEvent(writerB, 299, { kind: "roster", members: [{ name: OFFICER_NAMES.standin, online: true }] });
      const fakeKey = "1:Creature-fake:266151:1";
      const fake = { ...run.given, copy_key: fakeKey, slot_key: fakeKey };

      const baseHandoff = { kind: "handoff", from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO,
        from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin, chain_status: {
          copies: [
            { ...run.given, state: "awarded", winner_member_id: "m3", awarded_at: RAID_START + 285 },
            { ...fake, state: "awarded", winner_member_id: "m4", awarded_at: RAID_START + 286 },
          ],
          loot_open: [{ copy_key: run.key, member_id: "m1", main: NAMES.m1, group_state: "online", lootable: true, possession: false }],
          offers: [], passes: [{ copy_key: run.key, member_id: "m1" }], failures: [],
          holders: [{ chain_id: 1, member_id: "m2" }], codes: [],
        },
      };

      const handoff: RawEvent = last_rseq === undefined ? baseHandoff : { ...baseHandoff, last_rseq };

      appendRaidEvent(writerB, 300, handoff);
      await f.data.storeEvents(amber, INSTALL_TWO, writerB, UPLOAD);
      const copies = await runTestEffect(f.d1, legendaryCopyDecisions(1));
      assert.deepEqual([...copies.keys()], [run.key]);
      assert.equal(copies.get(run.key)?.state, "held");
      assert.equal(copies.get(run.key)?.winner, null);
      assert.ok(activeIncidentKinds(f).includes("handoff_conflict"));
      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder'"), []);
    });
  }
});

test("A former writer receipt keeps the physical holder and reports its lack of authority", async t => {
  for (const order of ["A first", "B first", "interrupted", "late", "late chat echo"]) {
    await t.test(order, async subtest => {
      const setup = await guild(subtest);
      const { f, onyx, amber } = setup;

      await bindBothWriters(setup);
      const run = raidEvents({ raidId: 1, installId: INSTALL_TWO, expected: ["m2"], pass: false, delivered: false });
      const a: RawEvent[] = [];
      appendRaidEvent(a, 10, { kind: "roster", members: [{ name: OFFICER_NAMES.officer, online: true }] });
      const receiptAt = RAID_START + 260;

      const late = order === "late" || order === "late chat echo";

      if (late) {
        appendRaidEvent(a, 50, { kind: "raid_end", final_rseq: 2, copies: [], handoffs: [] });
      } else {
        const seen = run.rows.find(row => row["kind"] === "loot_seen");
        assert.ok(seen);
        appendRaidEvent(a, 70, seen);
      }

      appendRaidEvent(a, receiptAt - RAID_START, { ...run.given, kind: "given", to: NAMES.m1, how: order === "late chat echo" ? "loot_message" : "master_loot" });
      const b: RawEvent[] = [];
      appendRaidEvent(b, 90, { kind: "roster", members: [{ name: OFFICER_NAMES.standin, online: true }] });
      appendRaidEvent(b, 91, { kind: "handoff", from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO,
        from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin, last_rseq: late ? 1 : 2 });

      for (const row of run.rows.slice(0, -1)) {
        const seq = b.length + 1;
        const shifted = { ...row, seq, rseq: seq };

        b.push(row["kind"] === "chain_start" ? { ...shifted, roster_ref: `${INSTALL_TWO}:3`, loot_seen_ref: `${INSTALL_TWO}:4` } : shifted);
      }

      if (order === "A first") {
        await f.data.storeEvents(onyx, INSTALL_ONE, a, UPLOAD);
        assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: "m1" }]);
      }

      if (order === "interrupted") await f.data.storeEvents(amber, INSTALL_TWO, b.slice(0, 4), UPLOAD);
      await f.data.storeEvents(amber, INSTALL_TWO, b, UPLOAD);
      await f.data.storeEvents(onyx, INSTALL_ONE, a, UPLOAD);
      assert.equal((await f.data.storeEvents(amber, INSTALL_TWO, b, UPLOAD)).stored, 0);
      assert.equal((await f.data.storeEvents(onyx, INSTALL_ONE, a, UPLOAD)).stored, 0);
      const delivery = expectedFormerWriterReceipt("m1", "m2");
      const expected = order === "late chat echo" ? { ...delivery, holders: [], copy: { ...delivery.copy, state: "unresolved" } } : delivery;
      const copy = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key);
      assert.deepEqual({ winner: copy?.winner, state: copy?.state, authority: copy?.record.receipts[0]?.authority }, expected.copy);
      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder'").map(row => row["member_id"]), expected.holders);
      assert.deepEqual(activeIncidentKinds(f), expected.incidents);
    });
  }
});

test("A declaration with a copy records only a claim when physical evidence disagrees", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  await f.data.storeEvents(onyx, INSTALL_ONE, run.rows.map(row => row["kind"] === "given" ? { ...row, to: NAMES.m2 } : row), UPLOAD);
  const result = await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "declare-copy", now: UPLOAD }, "taldramir", { action: "declare", copy: run.key }));
  assert.match(result.text, /recorded/i);
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder'"), [{ member_id: "m2" }]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'member_receipt' AND member_id = 'm1'"), 1);
  assert.ok(activeIncidentKinds(f).includes("contradicting_receipt"));
});

test("A copy key used as a slot key supports a 100-character source GUID", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  const source = "a".repeat(100);
  const key = decodeCopyKey(`1:${source}:${Bough}:1`);

  const rows = run.rows.map(row => {
    if (row["kind"] === "loot_seen") return { ...row, items: [{ item_id: Bough, name: "Bough", source_guid: source, slot_key: key, copy_key: key }] };

    if (row["kind"] === "raid_end") return { ...row, copies: [key] };

    return row["copy_key"] === undefined ? row : { ...row, copy_key: key, slot_key: key };
  });

  await f.data.storeEvents(onyx, INSTALL_ONE, rows, UPLOAD);
  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(key)?.state, "delivered");
});

test("Character add and archive keep the time and author used at freeze", async t => {
  const { f, onyx } = await guild(t);

  const actor = { member_id: "m5" };
  const old = NAMES.m5.split(" ");
  assert.ok(old[0] && old[1]);
  const removed = await runTestEffect(f.d1, characterRemove(actor, { firstName: old[0], lastName: old[1], now: "2026-09-18T16:28:00.000Z" }));
  assert.equal(removed.outcome, "removed");
  const input = { firstName: "New", lastName: "Reed", className: "WARRIOR", spec: "arms", role: "melee", now: "2026-09-18T16:29:00.000Z" };
  const result = await runTestEffect(f.d1, characterAdd(actor, input));
  assert.equal(result.outcome, "added");
  const state = await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  assert.deepEqual(state.chains?.[0]?.candidates.filter(member => member.member_id === actor.member_id).map(member => member.main), ["New Reed"]);
  assert.deepEqual(f.rows("SELECT first_name, qm_changed_at, qm_changed_by FROM characters WHERE member_id = 'm5' ORDER BY id"), [
    { first_name: old[0], qm_changed_at: "2026-09-18T16:28:00.000Z", qm_changed_by: "m5" },
    { first_name: "New", qm_changed_at: input.now, qm_changed_by: "m5" },
  ]);
});

test("A later upload supersedes false incidents and keeps the notification audit", async t => {
  for (const order of ["A first", "B first", "interrupted"]) {
    await t.test(order, async subtest => {
      const setup = await guild(subtest);
      const { f, onyx, amber } = setup;

      await bindBothWriters(setup);
      const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
      const a = run.rows.slice(0, 4);
      const b: RawEvent[] = [];
      appendRaidEvent(b, 299, { kind: "roster", members: [{ name: OFFICER_NAMES.standin, online: true }] });
      appendRaidEvent(b, 300, { kind: "handoff", from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO,
        from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin, last_rseq: a.length, held_copy: run.key });
      appendRaidEvent(b, 301, { ...run.given, kind: "given", to: NAMES.m2 });

      if (order === "A first") await f.data.storeEvents(onyx, INSTALL_ONE, a, UPLOAD);

      if (order === "interrupted") await f.data.storeEvents(amber, INSTALL_TWO, b.slice(0, 2), UPLOAD);
      await f.data.storeEvents(amber, INSTALL_TWO, b, UPLOAD);

      if (order !== "A first") {
        assert.deepEqual(f.rows("SELECT * FROM qm_chain_incidents WHERE kind = 'unbound_receipt'").map(row => row["pending"]), [1]);
        f.database.prepare("UPDATE qm_chain_incidents SET notified_at = ? WHERE kind = 'unbound_receipt'").run(UPLOAD);
      }

      await f.data.storeEvents(onyx, INSTALL_ONE, a, AFTER_DEADLINE);
      assert.equal((await f.data.storeEvents(amber, INSTALL_TWO, b, AFTER_DEADLINE)).stored, 0);
      const expected = expectedMissingHandoff("m2");
      const decision = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key);
      assert.equal(decision?.state, expected.state);
      assert.deepEqual(activeIncidentKinds(f), expected.incidents);
      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders WHERE raid_id = 1").map(row => row["member_id"]), expected.holders);
      assert.equal(f.rows("SELECT state FROM qm_chain_reports")[0]?.["state"], expected.report);

      if (order !== "A first") {
        assert.deepEqual(f.rows("SELECT notified_at, superseded_at FROM qm_chain_incidents WHERE kind = 'unbound_receipt'"),
          [{ notified_at: UPLOAD, superseded_at: AFTER_DEADLINE }]);
        const audit = await runTestEffect(f.d1, readLegendaryState("gm", "taldramir", 1, 0, AFTER_DEADLINE, run.key));
        assert.ok(audit?.incidents.some(row => row.kind === "unbound_receipt" && row.superseded_at === AFTER_DEADLINE));
      }
    });
  }
});

test("A rebuilt raid supersedes a provisional copy and keeps the physical holder without a copy", async t => {
  const setup = await guild(t);
  const { f, onyx, amber } = setup;

  await bindBothWriters(setup);
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
  const a = run.rows.slice(0, 4);
  appendRaidEvent(a, 290, { kind: "raid_end", final_rseq: 5, copies: [run.key], handoffs: [] });
  const b: RawEvent[] = [];
  appendRaidEvent(b, 299, { kind: "roster", members: [{ name: OFFICER_NAMES.standin, online: true }] });
  const copy_key = "1:Creature-provisional:266151:1";
  const receipt = { ...run.given, copy_key, slot_key: copy_key, to: NAMES.m4 };
  appendRaidEvent(b, 300, { kind: "handoff", from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO,
    from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin, last_rseq: 4,
    chain_status: {
      copies: [{ ...receipt, state: "awarded", winner_member_id: "m4", awarded_at: RAID_START + 260 }],
      loot_open: [], offers: [], passes: [], failures: [], holders: [], codes: [],
    },
  });
  appendRaidEvent(b, 301, { ...receipt, kind: "given" });
  await f.data.storeEvents(amber, INSTALL_TWO, b, UPLOAD);
  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(copy_key))?.state, "delivered");
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: "m4" }]);

  await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m5", key: "copy-less-declare", now: UPLOAD }, "taldramir", { action: "declare" }));
  const later = await f.data.state(onyx.id, NEXT, { raidId: 3, installId: INSTALL_ONE, addonVersion: RELEASE });
  const supersededAt = "2026-09-20T00:00:00.000Z";
  assert.equal(later.chains?.[0]?.candidates.find(row => row.member_id === "m4")?.holder, true);
  await f.data.storeEvents(onyx, INSTALL_ONE, a, supersededAt);
  assert.deepEqual([...await runTestEffect(f.d1, legendaryCopyDecisions(1))].map(([key]) => key), [run.key]);
  assert.deepEqual(f.rows("SELECT member_id, copy_key, evidence FROM qm_chain_active_holders WHERE member_id = 'm4'"),
    [{ member_id: "m4", copy_key: null, evidence: `${INSTALL_TWO}:3` }]);
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders ORDER BY member_id"), [{ member_id: "m4" }, { member_id: "m5" }]);
  const saved = await f.data.state(onyx.id, supersededAt, { raidId: 3, installId: INSTALL_ONE, addonVersion: RELEASE });
  assert.deepEqual(saved.chains, later.chains);
});

test("A week-two delivery can start with a prior holder carrying the Bough", async t => {
  for (const possession of [["m1"], ["m1", "m3"]] as const) {
    await t.test(possession.join(", "), async subtest => {
      const { f, onyx } = await guild(subtest);

      const weekTwoStart = RAID_START + 7 * 86_400;
      f.database.exec(`UPDATE raids SET starts_at = '2026-09-25T17:00:00Z', ends_at = '2026-09-25T19:00:00Z' WHERE id = 2`);
      await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
      const first = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
      await f.data.storeEvents(onyx, INSTALL_ONE, first.rows, UPLOAD);

      const roster: readonly Raider[] = ["m2", ...possession];

      const second = raidEvents({ raidId: 2, installId: INSTALL_ONE, expected: ["m2"], pass: false, delivered: true,
        start: weekTwoStart, roster: roster.map(member => NAMES[member]) });

      const pkg = await f.data.state(onyx.id, "2026-09-25T16:30:00.000Z", { raidId: 2, installId: INSTALL_ONE, addonVersion: RELEASE });
      assert.equal(pkg.chains?.[0]?.candidates.find(row => row.member_id === "m1")?.holder, true);

      const rows = second.rows.map((row, index) => {
        const event = { ...row, seq: first.rows.length + index + 1 };

        if (row["kind"] !== "chain_start") return event;

        return { ...event, possession: [...possession],
          roster_ref: `${INSTALL_ONE}:${first.rows.length + 1}`, loot_seen_ref: `${INSTALL_ONE}:${first.rows.length + 2}` };
      });

      await f.data.storeEvents(onyx, INSTALL_ONE, rows, "2026-09-25T19:10:00.000Z");

      assert.deepEqual(activeIncidentKinds(f).filter(kind => kind === "possession_without_receipt"),
        possession.length === 1 ? [] : ["possession_without_receipt"]);
      const decision = (await runTestEffect(f.d1, legendaryCopyDecisions(2))).get(second.key);
      assert.equal(decision?.state, "delivered");
      assert.equal(decision.winner, "m2");
      assert.deepEqual(f.rows("SELECT state FROM qm_chain_reports WHERE raid_id = 2"), [{ state: "reconciled" }]);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind IN ('wrong_receipt','invalid_chain_event')"), 0);
    });
  }
});

test("Copy 2 can start while the Copy 1 recipient carries the Bough", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const first = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true, roster: [NAMES.m1, NAMES.m2] });
  const second = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m2"], pass: false, delivered: true, start: RAID_START + 200 });
  const secondKey = decodeCopyKey(first.key.replace(/:1$/u, ":2"));
  const secondSlot = "Creature-test-1:2";

  const firstRows = first.rows.slice(0, -1).map(row => {
    if (row["kind"] !== "loot_seen") return row;
    const [item] = decodeSingleRecord(row["items"]);

    return { ...row, items: [
      { ...item, candidates: [NAMES.m1] },
      { ...item, slot_key: secondSlot, copy_key: secondKey },
    ] };
  });

  const secondRows = second.rows.slice(2, -1).map((row, index) => {
    const seq = firstRows.length + index + 1;
    const baseEvent = { ...row, seq, rseq: seq, copy_key: secondKey, slot_key: secondSlot };
    const withPossession = row["kind"] === "chain_start" ? { ...baseEvent, possession: ["m1"] } : baseEvent;
    const event: RawEvent = row["code"] === undefined ? withPossession : { ...withPossession, code: "CD45" };

    return event;
  });

  const rows = [...firstRows, ...secondRows];
  const end = first.rows.at(-1);
  assert.ok(end);
  const final = rows.length + 1;
  await f.data.storeEvents(onyx, INSTALL_ONE, [...rows, { ...end, seq: final, rseq: final, final_rseq: final, copies: [first.key, secondKey] }], UPLOAD);

  const decisions = await runTestEffect(f.d1, legendaryCopyDecisions(1));
  assert.equal(decisions.get(first.key)?.winner, "m1");
  assert.equal(decisions.get(secondKey)?.state, "delivered");
  assert.equal(decisions.get(secondKey)?.winner, "m2");
  assert.deepEqual(f.rows("SELECT state FROM qm_chain_reports"), [{ state: "reconciled" }]);
  assert.deepEqual(f.rows("SELECT kind FROM qm_chain_incidents"), []);
});

test("A week-two transfer survives new and repeated evidence from week one", async t => {
  const { f, onyx } = await guild(t);

  const weekTwo = "2026-09-25T15:00:00.000Z";
  const secondFreeze = "2026-09-25T16:30:00.000Z";
  const weekThree = "2026-10-02T15:00:00.000Z";
  const thirdFreeze = "2026-10-02T16:30:00.000Z";
  f.database.exec(`UPDATE raids SET starts_at = '2026-09-25T17:00:00Z', ends_at = '2026-09-25T19:00:00Z' WHERE id = 2;
      UPDATE raids SET starts_at = '2026-10-02T17:00:00Z', ends_at = '2026-10-02T19:00:00Z' WHERE id = 3`);
  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  const events = run.rows.map(row => row["kind"] === "given" ? { ...row, to: NAMES.m2 } : row);
  await f.data.storeEvents(onyx, INSTALL_ONE, events, UPLOAD);
  const original = events.find(row => row["kind"] === "given");
  assert.ok(original);
  const storedWeekOne = f.rows("SELECT payload FROM addon_events WHERE kind = 'given'");
  const ledger = f.accounts();

  await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m2", key: "week-one-declaration", now: UPLOAD }, "taldramir", { action: "declare" }));
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_active_holders WHERE member_id = 'm2'"), 2);
  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "week-two-transfer", now: weekTwo }, "taldramir", {
    action: "transfer", copy: run.key, reason: "Confirmed wrong recipient",
  }));
  const record = decodeNumber(f.rows("SELECT id FROM qm_chain_events WHERE kind = 'corrective_transfer'")[0]?.["id"]);
  await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m2", key: "week-two-giver", now: weekTwo }, "taldramir", { action: "confirm_transfer", record }));
  await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "week-two-recipient", now: weekTwo }, "taldramir", { action: "confirm_transfer", record }));

  const selected = (state: Awaited<ReturnType<typeof f.data.state>>) => state.chains?.[0]?.candidates
    .filter(row => row.member_id === "m1" || row.member_id === "m2")
    .map(row => ({ member: row.member_id, holder: row.holder, eligible: row.eligible && !row.holder && !row.unresolved }))
    .sort((left, right) => left.member.localeCompare(right.member));

  const expected = [{ member: "m1", holder: true, eligible: false }, { member: "m2", holder: false, eligible: true }];
  const second = await f.data.state(onyx.id, secondFreeze, { raidId: 2, installId: INSTALL_ONE, addonVersion: RELEASE });
  assert.deepEqual(selected(second), expected);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_active_holders WHERE member_id = 'm2'"), 0);
  const frozenWeekTwo = f.rows("SELECT payload FROM raid_loot_snapshots WHERE raid_id = 2");
  assert.deepEqual(f.rows("SELECT * FROM qm_chain_incidents WHERE kind = 'wrong_receipt'").map(row => row["resolved_at"]), [weekTwo]);

  const conflicting = { ...original, to: NAMES.m3 };
  await f.data.storeEvents(onyx, INSTALL_ONE, [conflicting], weekThree);
  const imported = await f.data.importLegendaryRaid({ actorId: "gm", raidId: 1, installId: INSTALL_ONE, events: [original], now: weekThree });
  assert.equal(imported.outcome === "imported" && imported.stored, 0);
  assert.equal((await f.data.storeEvents(onyx, INSTALL_ONE, [original], weekThree)).stored, 0);
  assert.deepEqual(f.rows("SELECT payload FROM addon_events WHERE kind = 'given'"), storedWeekOne);
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders WHERE copy_key = ?", run.key), [{ member_id: "m1" }]);
  assert.deepEqual(f.rows("SELECT * FROM qm_chain_incidents WHERE kind = 'wrong_receipt'").map(row => row["resolved_at"]), [weekTwo]);
  assert.deepEqual(activeIncidentKinds(f), ["conflicting_rseq"]);
  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.state, "transferred");
  assert.deepEqual(f.rows("SELECT payload FROM raid_loot_snapshots WHERE raid_id = 2"), frozenWeekTwo);
  const third = await f.data.state(onyx.id, thirdFreeze, { raidId: 3, installId: INSTALL_ONE, addonVersion: RELEASE });
  assert.deepEqual(selected(third), expected);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
  assert.deepEqual(f.accounts(), ledger);
});

test("R2 replay keeps the award and holder after a main rename", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  await f.data.storeEvents(onyx, INSTALL_ONE, run.rows, UPLOAD);
  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.state, "delivered");
  f.database.exec("UPDATE characters SET first_name = 'New', last_name = 'Reed' WHERE member_id = 'm1' AND is_main = 1");
  await runTestEffect(f.d1, replayLegendaryRaid(1, AFTER_DEADLINE));
  const decision = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key);
  assert.deepEqual([decision?.state, decision?.winner], ["delivered", "m1"]);
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: "m1" }]);
  assert.equal(f.rows("SELECT state FROM qm_chain_reports")[0]?.["state"], "reconciled");
});

for (const change of ["rank", "device"] as const) {
  test(`R2 replay keeps an older master loot receipt after a change to ${change}`, async t => {
    const { f, onyx } = await guild(t);

    await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: "0.14.14" });
    const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
    await f.data.storeEvents(onyx, INSTALL_ONE, [{ ...chainEnvelope, ...run.given, kind: "given", seq: 1, at: RAID_START + 400 }], UPLOAD);
    await f.data.assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "gm", now: UPLOAD });
    assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders WHERE raid_id = 1"), [{ member_id: "m1" }]);

    if (change === "rank") f.database.exec("UPDATE members SET rank = 'raider' WHERE id = 'officer'");
    else f.database.prepare("UPDATE addon_devices SET revoked_at = ? WHERE id = ?").run(AFTER_DEADLINE, onyx.id);

    await runTestEffect(f.d1, replayLegendaryRaid(1, AFTER_DEADLINE));
    assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders WHERE raid_id = 1"), [{ member_id: "m1" }]);
  });
}

test("C2 an initial handoff can name a prior loot master with no addon", async t => {
  const setup = await guild(t);
  const { f, amber } = setup;

  await bindBothWriters(setup);
  const rows: RawEvent[] = [];
  appendRaidEvent(rows, 80, { kind: "roster", members: [{ name: OFFICER_NAMES.standin, online: true }] });
  appendRaidEvent(rows, 80, { kind: "handoff", to_install_id: INSTALL_TWO, to: OFFICER_NAMES.standin, from: "No Addon", last_rseq: 0 });
  appendRaidEvent(rows, 7200, { kind: "raid_end", final_rseq: 3, handoffs: [], copies: [] });
  await f.data.storeEvents(amber, INSTALL_TWO, rows, UPLOAD);
  assert.deepEqual(f.rows("SELECT state, history FROM qm_chain_reports"), [{ state: "reconciled", history: JSON.stringify([INSTALL_TWO]) }]);
});

test("a handoff uses the roster the new writer sends in the same second", async t => {
  for (const online of [true, false]) {
    await t.test(online ? "joined" : "offline", async subtest => {
      const setup = await guild(subtest);
      const { f, amber } = setup;

      await bindBothWriters(setup);
      const rows: RawEvent[] = [];
      appendRaidEvent(rows, 50, { kind: "roster", members: [{ name: OFFICER_NAMES.standin, online: !online }] });
      appendRaidEvent(rows, 80, { kind: "handoff", from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO,
        from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin, last_rseq: 1 });
      appendRaidEvent(rows, 80, { kind: "roster", members: [{ name: OFFICER_NAMES.standin, online }] });
      appendRaidEvent(rows, 81, { kind: "roster", members: [{ name: OFFICER_NAMES.standin, online: !online }] });
      await f.data.storeEvents(amber, INSTALL_TWO, rows, UPLOAD);
      const snapshot = await runTestEffect(f.d1, legendaryRaidSnapshot(1));
      assert.ok(snapshot);
      const evidence = await runTestEffect(f.d1, readLegendaryEvidence(1, snapshot));
      const handoff = evidence.events.find(row => row.kind === "handoff");
      assert.ok(handoff);
      assert.equal(evidence.accepted(handoff), online);
    });
  }
});

test("C3 a handoff uses the old writer sequence when the new writer clock is behind", async t => {
  const setup = await guild(t);
  const { f, onyx, amber } = setup;

  await bindBothWriters(setup);
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, roster: [NAMES.m1, OFFICER_NAMES.standin], expected: ["m1"], pass: false, delivered: true });
  const a = run.rows.slice(0, -1);
  const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: a.length };
  const b: RawEvent[] = [];
  appendRaidEvent(b, 160, { ...edge, kind: "handoff", from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin });
  appendRaidEvent(b, 7200, { kind: "raid_end", final_rseq: 2, handoffs: [edge], copies: [run.key] });
  await f.data.storeEvents(amber, INSTALL_TWO, b, UPLOAD);
  await f.data.storeEvents(onyx, INSTALL_ONE, a, UPLOAD);
  const copy = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key);
  assert.deepEqual([copy?.state, copy?.winner], ["delivered", "m1"]);
  assert.equal(f.rows("SELECT state FROM qm_chain_reports")[0]?.["state"], "reconciled");
  assert.deepEqual(activeIncidentKinds(f), []);
});

test("C1 settlement books ordinary loot with or without a writer sequence", async t => {
  for (const backup of [false, true]) {
    await t.test(backup ? "backup officer" : "writer after planned end", async subtest => {
      const setup = await guild(subtest);
      const { f, onyx, amber } = setup;

      await bindBothWriters(setup);
      const ordinary = { slot: "Creature-ordinary:1", item: "Ordinary Sword", itemId: 321, boss: "Synthetic" };
      const install = backup ? INSTALL_TWO : INSTALL_ONE;
      const device = backup ? amber : onyx;
      const a: RawEvent[] = [];
      appendRaidEvent(a, 90, { kind: "handoff", to: OFFICER_NAMES.officer, to_install_id: INSTALL_ONE });
      appendRaidEvent(a, 7200, { kind: "raid_end", final_rseq: 2, handoffs: [], copies: [] });
      const decision = (await f.night()).decide("ordinary", "main", ["m1"]);

      const extra = [
        roster(10, 300, [NAMES.m1, OFFICER_NAMES.officer, OFFICER_NAMES.standin]),
        ...(backup ? [{ ...chainEnvelope, seq: 11, at: RAID_START + 7300, kind: "handoff", from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin }] : []),
        lootSeen(12, 7310, ordinary.boss, [ordinary]),
        claims(13, 7340, { ...ordinary, entries: [{ name: NAMES.m1, claim: "main" }] }),
        award(14, 7341, { ...ordinary, order: 1, revision: f.revision(), ...decision.fields }),
        given(15, 7342, NAMES.m1, ordinary),
      ].map(row => ({ ...row, ...chainEnvelope }));

      await f.data.storeEvents(onyx, INSTALL_ONE, a, UPLOAD);
      await f.data.storeEvents(device, install, extra, UPLOAD);
      await f.settleAll(AFTER_DEADLINE);
      assert.deepEqual(f.awardStates(), ["Creature-ordinary:1 delivered"]);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'missing_rseq'"), backup ? 1 : 5);
    });
  }
});

test("C5 a former writer master loot receipt makes a holder before the new loot record", async t => {
  const setup = await guild(t);
  const { f, onyx, amber } = setup;

  await bindBothWriters(setup);
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
  const a: RawEvent[] = [];
  appendRaidEvent(a, 90, { kind: "handoff", to_install_id: INSTALL_ONE, to: OFFICER_NAMES.officer });
  appendRaidEvent(a, 189, { ...run.given, kind: "given" });
  const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: 1 };
  const b: RawEvent[] = [];
  appendRaidEvent(b, 188, { ...edge, kind: "handoff", from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin });
  const seen = run.rows[1];
  assert.ok(seen);
  appendRaidEvent(b, 191, seen);
  appendRaidEvent(b, 7200, { kind: "raid_end", final_rseq: 3, handoffs: [edge], copies: [run.key] });
  await f.data.storeEvents(amber, INSTALL_TWO, b, UPLOAD);
  await f.data.storeEvents(onyx, INSTALL_ONE, a, UPLOAD);
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: "m1" }]);
  assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.winner, null);
});

test("R5 missing writer evidence waits before sending an officer notice", async t => {
  const setup = await guild(t);
  const { f, amber } = setup;

  await bindBothWriters(setup);
  const run = raidEvents({ raidId: 1, installId: INSTALL_TWO, expected: ["m1"], pass: false, delivered: true });
  const row = run.rows.find(event => event["kind"] === "given");
  assert.ok(row);
  await f.data.storeEvents(amber, INSTALL_TWO, [row], UPLOAD);
  await queueSerializationNotices(f.d1, UPLOAD);
  assert.deepEqual(f.rows("SELECT kind, pending FROM qm_chain_incidents"), [{ kind: "non_writer_given", pending: 1 }]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'legendary:incident:%'"), 0);
  await queueSerializationNotices(f.d1, AFTER_DEADLINE);
  assert.deepEqual(f.rows("SELECT kind, pending FROM qm_chain_incidents"), [{ kind: "non_writer_given", pending: 0 }]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'legendary:incident:%'"), 1);
});

test("R7 a bare declaration and a copy receipt count as one possession", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "declare-before-upload", now: UPLOAD }, "taldramir", { action: "declare" }));
  await f.data.storeEvents(onyx, INSTALL_ONE, run.rows, UPLOAD);
  assert.deepEqual(activeIncidentKinds(f), []);
});

test("R5 voiding a raidless declaration clears its duplicate incident", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const actor = { memberId: "m1", key: "raidless-holder", now: UPLOAD };
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  await f.data.storeEvents(onyx, INSTALL_ONE, run.rows, UPLOAD);

  const raidless = f.database.prepare(`INSERT INTO qm_chain_events
      (chain_id, member_id, kind, source, evidence, copy_key, by, at)
      VALUES (1, 'm1', 'holder', 'member', 'declared', '2:Synthetic:266151:1', 'm1', ?) RETURNING id`).get(actor.now);

  const id = decodeInt(raidless?.["id"]);
  await runTestEffect(f.d1, replayLegendaryRaid(1, UPLOAD));
  assert.deepEqual(activeIncidentKinds(f), ["duplicate_holder"]);
  await runTestEffect(f.d1, runLegendaryMemberAction({ ...actor, key: "confirm-void" }, "taldramir", { action: "confirm_void", record: id }));
  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { ...actor, memberId: "gm", key: "officer-void" }, "taldramir", { action: "holder_void", record: id, reason: "Synthetic correction" }));
  assert.deepEqual(f.rows("SELECT raid_id, voids_id FROM qm_chain_events WHERE kind = 'holder_void'"), [{ raid_id: null, voids_id: id }]);
  assert.deepEqual(activeIncidentKinds(f), []);
});

test("R8 two character changes at the same time keep their author and time", async t => {
  const { f } = await guild(t);

  const actor = { member_id: "m5" };
  const input = { firstName: "New", lastName: "Reed", className: "WARRIOR", spec: "arms", role: "melee", now: FROZEN };
  assert.equal((await runTestEffect(f.d1, characterAdd(actor, input))).outcome, "added");
  assert.equal((await runTestEffect(f.d1, characterRemove(actor, input))).outcome, "removed");
  assert.deepEqual(f.rows("SELECT by, at FROM qm_chain_character_history WHERE first_name = 'New' ORDER BY id"),
    [{ by: "m5", at: FROZEN }, { by: "m5", at: FROZEN }]);
});

test("C3 partial handoff status advances through an uploaded prefix", async t => {
  const setup = await guild(t);
  const { f, onyx, amber, positions } = setup;

  await bindBothWriters(setup);
  const [first, second] = (["m1", "m2"] as const).toSorted((a, b) => positions.indexOf(a) - positions.indexOf(b));
  assert.ok(first && second);
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: [first, second], pass: true, delivered: true });
  const prefix = run.rows.slice(0, 4);
  const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: 6 };
  const b: RawEvent[] = [];
  const identity = { chain_id: 1, attempt: 1, copy_key: run.key, slot_key: "Creature-test-1:1" };

  const offer = (member_id: Raider, offer_no: number, code: string, deadline: number) => ({
    ...identity, member_id, main: NAMES[member_id], offer_no, code, deadline: RAID_START + deadline,
  });

  appendRaidEvent(b, 300, { kind: "roster", members: [{ name: OFFICER_NAMES.standin, online: true }] });
  appendRaidEvent(b, 300, { ...edge, kind: "handoff", from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin,
    chain_status: {
      copies: [{ ...identity, state: "open" }], active_copy: run.key,
      loot_open: [first, second].map(member_id => ({
        copy_key: run.key, member_id, main: NAMES[member_id], group_state: "online", lootable: true, possession: false,
      })),
      offers: [offer(first, 1, "AB23", 242), offer(second, 2, "CD45", 244)],
      passes: [{ copy_key: run.key, member_id: first }], failures: [], codes: ["AB23", "CD45"], holders: [],
    } });
  appendRaidEvent(b, 301, { ...offer(second, 2, "CD45", 361), kind: "chain_offer", window_sec: 60, renewed: true });
  appendRaidEvent(b, 302, { ...offer(second, 2, "CD45", 361), kind: "chain_reply", sender: NAMES[second], source: "addon",
    answer: "keep", received_at: RAID_START + 302 });
  appendRaidEvent(b, 303, { ...run.given, kind: "award", chain: true, winner_member_id: second, winner: NAMES[second], walk: [] });
  appendRaidEvent(b, 304, { ...run.given, kind: "given" });
  appendRaidEvent(b, 7200, { kind: "raid_end", final_rseq: 7, handoffs: [edge], copies: [run.key] });
  await f.data.storeEvents(onyx, INSTALL_ONE, prefix, UPLOAD);
  await f.data.storeEvents(amber, INSTALL_TWO, b, UPLOAD);
  await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "partial-writer-lost", now: AFTER_DEADLINE }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost writer" }));
  const copy = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key);
  assert.deepEqual([copy?.state, copy?.winner, copy?.record["passes"]], ["delivered", second, [first]]);
  assert.equal(f.rows("SELECT state FROM qm_chain_reports")[0]?.["state"], "reported_with_gap");
});

for (const missing of ["a known copy", "an unknown copy"] as const) {
  test(`D1 a handoff with ${missing} renews loot and records missing status`, async t => {
    const setup = await guild(t);
    const { f, amber } = setup;

    await bindBothWriters(setup);
    const run = raidEvents({ raidId: 1, installId: INSTALL_TWO, expected: ["m1"], pass: false, delivered: true, roster: [NAMES.m1, OFFICER_NAMES.standin] });
    const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: 5 };
    const b: RawEvent[] = [];
    appendRaidEvent(b, 100, { ...edge, kind: "handoff", from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin,
      held_copy: missing === "a known copy" ? run.key : null });

    for (const row of run.rows.slice(0, -1)) {
      const n = b.length + 1;
      const saved = { ...row, seq: n, rseq: n };

      b.push(row["kind"] === "chain_start" ? { ...saved, roster_ref: `${INSTALL_TWO}:2`, loot_seen_ref: `${INSTALL_TWO}:3` } : saved);
    }

    appendRaidEvent(b, 7200, { kind: "raid_end", final_rseq: b.length + 1, handoffs: [edge], copies: [run.key] });
    await f.data.storeEvents(amber, INSTALL_TWO, b, UPLOAD);
    assert.deepEqual(f.rows("SELECT kind, pending FROM qm_chain_incidents WHERE kind = 'missing_status' AND superseded_at IS NULL"),
      [{ kind: "missing_status", pending: 1 }]);
    const copy = (await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key);
    assert.deepEqual([copy?.state, copy?.winner], ["delivered", "m1"]);
  });
}

for (const rosterLeaves of [true, false]) {
  test(`C4 reopens use original ${rosterLeaves ? "presence" : "lootability"}`, async t => {
    const setup = await guild(t);
    const { f, onyx, amber } = setup;

    await bindBothWriters(setup);
    const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
    const seen = run.rows[1];
    assert.ok(seen);
    const item = { ...run.given, source_guid: "Creature-test-1", quality: 4 };
    const identity = { chain_id: 1, copy_key: run.key, slot_key: "Creature-test-1:1", attempt: 1 };
    const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: 2 };

    const a = run.rows.slice(0, 2).map(row => row["kind"] === "loot_seen" ? { ...seen, items: [
      { ...item, candidates: rosterLeaves ? [NAMES.m1] : ["Other Tank"] },
    ] } : row);

    const b: RawEvent[] = [];
    appendRaidEvent(b, 280, { kind: "roster", members: [{ name: OFFICER_NAMES.standin, online: true }] });
    appendRaidEvent(b, 290, { ...edge, kind: "handoff", from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin,
      chain_status: {
        copies: [{ ...identity, state: "seen", roster_ref: `${INSTALL_ONE}:1`, loot_seen_ref: `${INSTALL_ONE}:2` }],
        loot_open: [{ copy_key: run.key, member_id: "m1", main: NAMES.m1, group_state: "online", lootable: rosterLeaves, possession: false }],
        offers: [], passes: [], failures: [], codes: [], holders: [],
      } });
    appendRaidEvent(b, 291, { ...seen, items: [{ ...item, candidates: [] }] });
    appendRaidEvent(b, 292, { ...identity, kind: "chain_start", roster_ref: `${rosterLeaves ? INSTALL_TWO : INSTALL_ONE}:1`,
      loot_seen_ref: `${INSTALL_TWO}:3`, possession: [] });

    if (rosterLeaves) appendRaidEvent(b, 293, { ...identity, kind: "chain_offer", member_id: "m1", main: NAMES.m1,
      offer_no: 1, code: "EF67", deadline: RAID_START + 353, window_sec: 60 });
    else appendRaidEvent(b, 293, { ...identity, kind: "chain_exhausted" });
    appendRaidEvent(b, 7200, { kind: "raid_end", final_rseq: 6, handoffs: [edge], copies: [run.key] });
    await f.data.storeEvents(amber, INSTALL_TWO, b, UPLOAD);
    await f.data.storeEvents(onyx, INSTALL_ONE, a, UPLOAD);
    assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.state, rosterLeaves ? "open" : "exhausted");
    assert.equal(f.rows("SELECT state FROM qm_chain_reports")[0]?.["state"], "reconciled");
  });
}

for (const originalWinner of ["m1", "m2"] as const) {
  test(`D1 late prior receipt for ${originalWinner} keeps the renewed allocation`, async t => {
    const setup = await guild(t);
    const { f, onyx, amber } = setup;

    await bindBothWriters(setup);
    const original = raidEvents({ raidId: 1, installId: INSTALL_ONE, roster: [NAMES[originalWinner], OFFICER_NAMES.standin], expected: [originalWinner], pass: false, delivered: true });
    const renewed = raidEvents({ raidId: 1, installId: INSTALL_TWO, expected: ["m1"], pass: false, delivered: false, roster: [NAMES.m1, OFFICER_NAMES.standin], start: RAID_START + 300 });
    const p = original.rows.slice(0, -1);
    const b: RawEvent[] = [];
    const edge = { from_install_id: INSTALL_ONE, to_install_id: INSTALL_TWO, last_rseq: p.length };
    appendRaidEvent(b, 400, { ...edge, kind: "handoff", from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin, held_copy: original.key });

    for (const row of renewed.rows.slice(0, -1)) {
      const seq = b.length + 1;
      const baseSaved = { ...row, seq, rseq: seq };
      const withRefs = row["kind"] === "chain_start" ? { ...baseSaved, roster_ref: `${INSTALL_TWO}:2`, loot_seen_ref: `${INSTALL_TWO}:3` } : baseSaved;
      const saved: RawEvent = row["kind"] === "chain_offer" || row["kind"] === "chain_reply" ? { ...withRefs, code: "EF67" } : withRefs;
      b.push(saved);
    }

    appendRaidEvent(b, 7200, { kind: "raid_end", final_rseq: b.length + 1, handoffs: [edge], copies: [original.key] });
    await f.data.storeEvents(amber, INSTALL_TWO, b, UPLOAD);
    assert.deepEqual(f.rows("SELECT kind, pending FROM qm_chain_incidents WHERE kind = 'missing_status'"), [{ kind: "missing_status", pending: 1 }]);

    await f.data.storeEvents(onyx, INSTALL_ONE, p, UPLOAD);
    assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(original.key)?.winner, "m1");
    assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: originalWinner }]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'missing_status' AND superseded_at IS NULL"), 0);

    if (originalWinner === "m2") {
      assert.ok(activeIncidentKinds(f).includes("handoff_conflict"));
      await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "recover-disagreement", now: UPLOAD }, "taldramir", { action: "transfer", copy: original.key, reason: "Synthetic disagreeing receipt" }));
      const record = decodeInt(f.rows("SELECT id FROM qm_chain_events WHERE kind = 'corrective_transfer'")[0]?.["id"]);
      await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m2", key: "old-giver", now: UPLOAD }, "taldramir", { action: "confirm_transfer", record }));
      await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "new-recipient", now: UPLOAD }, "taldramir", { action: "confirm_transfer", record }));
      assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(original.key)?.state, "transferred");
      assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_active_holders"), [{ member_id: "m1" }]);
    } else assert.deepEqual(activeIncidentKinds(f), []);
  });
}

test("Split writers keep both physical receipts in either upload order", async t => {
  for (const reverse of [false, true]) {
    await t.test(reverse ? "B then A" : "A then B", async subtest => {
      const setup = await guild(subtest);
      const { f, onyx, amber } = setup;

      await bindBothWriters(setup);
      const a = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true, source: "Creature-split-a" });
      const b = raidEvents({ raidId: 1, installId: INSTALL_TWO, expected: ["m3"], pass: false, delivered: true, source: "Creature-split-b" });

      const rows = b.rows.map(row => {
        if (row["kind"] !== "given") return row;
        const receipt = { ...row };
        delete receipt["copy_key"];

        return receipt;
      });

      const unverified = { ...chainEnvelope, item_id: Bough, name: "Twisted Bough of the World Tree", kind: "given" };
      appendRaidEvent(rows, 245, { ...unverified, slot_key: "Creature-split-b:2", how: "loot_message", to: NAMES.m4 });
      appendRaidEvent(rows, 246, { ...unverified, slot_key: "Creature-split-b:3", how: "trade", to: NAMES.m2 });
      const uploads = [{ device: onyx, install: INSTALL_ONE, rows: a.rows }, { device: amber, install: INSTALL_TWO, rows }];

      for (const upload of reverse ? uploads.toReversed() : uploads) await f.data.storeEvents(upload.device, upload.install, upload.rows, UPLOAD);
      await runTestEffect(f.d1, replayLegendaryRaid(1, AFTER_DEADLINE));
      assert.deepEqual(f.rows("SELECT member_id, copy_key FROM qm_chain_active_holders ORDER BY member_id"), [
        { member_id: "m1", copy_key: a.key }, { member_id: "m3", copy_key: null },
      ]);
      assert.deepEqual([...await runTestEffect(f.d1, legendaryCopyDecisions(1))].map(([key, copy]) => [key, copy.winner]), [[a.key, "m1"]]);
      assert.deepEqual(f.rows("SELECT kind, evidence FROM qm_chain_incidents WHERE superseded_at IS NULL AND pending = 0 ORDER BY evidence"), [
        { kind: "non_writer_given", evidence: `${INSTALL_TWO}:10` },
        { kind: "non_writer_given", evidence: `${INSTALL_TWO}:7` },
        { kind: "non_writer_given", evidence: `${INSTALL_TWO}:9` },
      ]);
      await f.settleAll(AFTER_DEADLINE);
      assert.deepEqual(f.rows("SELECT winner_id FROM qm_drops"), []);
    });
  }
});

test("Lua saves reach the bot when a bound writer still has the schema 2 cache open", {
  skip: process.env["QM_LEGENDARY_SERIALIZATION"] !== "1",
}, async t => {
  for (const alt of [false, true]) {
    await t.test(alt ? "linked alt" : "main", async () => {
      const { f, onyx } = await guild();
      const directory = mkdtempSync(join(tmpdir(), "legendary-bound-cache-"));

      try {
        const state = await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
        assert.equal(state.schema, 3);
        assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_packages WHERE raid_id = 1 AND data_schema = 3"), 1);
        const cache = renderLegendaryPackage(directory, "a", state);
        execFileSync("lua", ["addon/test/legendary-save.lua", "--cached", join(directory, "cached.lua"), cache], { stdio: "inherit" });
        const upload = exportLegendarySave(directory, "cached.lua", INSTALL_ONE, null);
        const masterLoot = upload.events.find(row => row["kind"] === "given" && row["how"] === "master_loot" && row["to"] === NAMES.m3);
        assert.ok(masterLoot);
        assert.equal(masterLoot["rseq"], undefined);
        assert.equal(masterLoot["package_id"], state.package_id);
        const events = upload.events.map(row => alt && row === masterLoot ? { ...row, to: ALT_OF_M1 } : row);
        const before = f.accounts();
        const stored = await f.data.storeEvents(onyx, INSTALL_ONE, events, UPLOAD);
        assert.equal(stored.rejected, 0);
        await f.settleAll(AFTER_DEADLINE);
        const holder = alt ? "m1" : "m3";
        assert.deepEqual(f.rows("SELECT member_id, copy_key FROM qm_chain_active_holders"), [{ member_id: holder, copy_key: null }]);
        assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'non_writer_given'"), 3);
        assert.deepEqual(f.rows("SELECT winner_id FROM qm_drops"), []);
        assert.deepEqual(f.accounts(), before);
        const next = await f.data.state(onyx.id, NEXT, { raidId: 3, installId: INSTALL_ONE, addonVersion: RELEASE });
        assert.equal(next.chains?.[0]?.candidates.find(candidate => candidate.member_id === holder)?.holder, true);
      } finally {
        f.database.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});

test("A valid handoff waits for A5 through A12 before an officer notice", async t => {
  const setup = await guild(t);
  const { f, onyx, amber } = setup;

  setSerializationInterest(f, ["m1", "m2"]);
  await bindBothWriters(setup);
  const save = readFileSync(new URL("./legendary-astra-prefix.json", import.meta.url), "utf8");
  const [a, b] = decodeRawEventPair(JSON.parse(save));
  assert.equal(a.length, 13);
  assert.equal(b.length, 10);
  await f.data.storeEvents(onyx, INSTALL_ONE, a.slice(0, 4), UPLOAD);
  await f.data.storeEvents(amber, INSTALL_TWO, b, UPLOAD);
  const directory = mkdtempSync(join(tmpdir(), "legendary-prefix-"));

  try {
    const file = join(directory, "raid.sqlite");
    writeFileSync(file, f.database.serialize());
    const db = new SqliteD1(new DatabaseSync(file));

    try {
      await runTestEffect(db, replayLegendaryRaid(1, UPLOAD));
      assert.equal(db.database.prepare("SELECT state FROM qm_chain_reports WHERE raid_id = 1").get()?.["state"], "incomplete");
      await queueSerializationNotices(db, UPLOAD);
      const incidentJobs = () => db.database.prepare("SELECT id FROM jobs WHERE id LIKE 'legendary:incident:%'").all();
      assert.deepEqual(incidentJobs(), []);

      await runTestEffect(db, storeAddonEvents(onyx, INSTALL_ONE, a.slice(4, 12), UPLOAD));
      assert.equal(db.database.prepare("SELECT state FROM qm_chain_reports WHERE raid_id = 1").get()?.["state"], "reconciled");
      await runTestEffect(db, storeAddonEvents(onyx, INSTALL_ONE, a.slice(12), UPLOAD));
      await queueSerializationNotices(db);
      assert.deepEqual(incidentJobs(), []);
      assert.deepEqual(serializationRows(db.database, "SELECT member_id FROM qm_chain_active_holders ORDER BY member_id"), [
        { member_id: "m1" }, { member_id: "m2" },
      ]);
      assert.deepEqual(serializationRows(db.database, "SELECT winner_id FROM qm_drops"), []);
    } finally {
      db.database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("A malformed stored Legendary version cannot leave a new version after a failed change", async t => {
  const { f } = await guild(t);

  f.database.exec(`INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
      SELECT chain_id, 2, active, classes, '{}', components, by, reason, at, effective_at FROM qm_chain_versions WHERE chain_id = 1`);

  await assert.rejects(runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: FROZEN, key: "bad-previous" }, "taldramir", {
    action: "change", reason: "Synthetic update", classes: ["WARRIOR"], roles: ["dps"], components: [],
  })), Schema.isSchemaError);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_versions WHERE chain_id = 1"), 2);
});

test("A repeated activation keeps the first game evidence and reports that the checks were already saved", async t => {
  const { f } = await guild(t);

  f.database.exec("DELETE FROM qm_chain_activation");
  const officer = { memberId: "gm", now: FROZEN, key: "activate" };
  const checks = { F1: "Trade", F2: "Group", F3: "Lockout", F4: "Candidates" };

  const start = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", officer, "taldramir", { action: "activate", checks }));

  assert.match(start.text, /wait for the notice/u);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_activation"), 0);

  const done = f.database.prepare(`INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at)
      VALUES (?, ?, 'notice', '{}', 'done', ?, ?)`);

  for (const id of ["legendary:activation-notice:1:standings", ...marks.map(member => `legendary:activation-dm:1:${member}`)]) {
    done.run(id, id, BEFORE, BEFORE);
  }

  f.database.exec("UPDATE jobs SET result_ref = 'channel-post' WHERE id = 'legendary:activation-notice:1:standings'");
  const refused = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", officer, "taldramir", { action: "activate", checks }));

  assert.match(refused.text, /wait for the notice/u);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_activation"), 0);
  f.database.exec("UPDATE jobs SET result_ref = 'sent' WHERE id LIKE 'legendary:activation-dm:%'");
  const first = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", officer, "taldramir", { action: "activate", checks }));

  assert.match(first.text, /I recorded the start checks/u);

  const again = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { ...officer, key: "repeat" }, "taldramir", {
    action: "activate", checks: { ...checks, F1: "New observation" },
  }));

  assert.match(again.text, /already saved/u);
  assert.deepEqual(f.rows("SELECT game_evidence FROM qm_chain_activation"), [{ game_evidence: JSON.stringify(checks) }]);
});

test("Activation succeeds with outdated and unreported non-writer installs after notices finish", async t => {
  const { f, amber } = await guild(t);

  f.database.exec("DELETE FROM qm_chain_activation");
  const gmDevice = await f.device("gm", BEFORE);
  const insertInstall = f.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES (?, ?, ?)");
  insertInstall.run(INSTALL_ONE, gmDevice.id, BEFORE);
  insertInstall.run(INSTALL_TWO, amber.id, BEFORE);
  f.database.prepare("INSERT INTO qm_chain_installs (install_id, addon_version) VALUES (?, '0.14.15')").run(INSTALL_ONE);
  const checks = { F1: "Trade", F2: "Group", F3: "Lockout", F4: "Candidates" };

  const denied = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "standin", now: FROZEN, key: "act-denied" }, "taldramir", { action: "activate", checks }));
  assert.match(denied.text, /Guild Master or Loot & Gear Officer/u);

  const noNotice = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: FROZEN, key: "act-no-notice" }, "taldramir", { action: "activate", checks }));
  assert.match(noNotice.text, /wait for the notice/u);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_activation"), 0);

  const insertDoneJob = f.database.prepare(`INSERT INTO jobs (id, job_key, kind, payload, state, result_ref, created_at, updated_at)
      VALUES (?, ?, 'notice', '{}', 'done', 'ok', ?, ?)`);

  for (const id of ["legendary:activation-notice:1:standings", ...marks.map(member => `legendary:activation-dm:1:${member}`)]) {
    insertDoneJob.run(id, id, BEFORE, BEFORE);
  }

  const activated = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: FROZEN, key: "act-ok" }, "taldramir", { action: "activate", checks }));
  assert.match(activated.text, /I recorded the start checks/u);
  assert.deepEqual(f.rows("SELECT game_evidence FROM qm_chain_activation"), [{ game_evidence: JSON.stringify(checks) }]);
  assert.deepEqual(f.rows("SELECT install_id, addon_version FROM qm_chain_installs ORDER BY install_id"), [{ install_id: INSTALL_ONE, addon_version: "0.14.15" }]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_packages"), 0);
});

test("A historical handoff cannot confirm another install's award at activation", async t => {
  const { f, onyx, amber } = await guild(t);

  f.database.exec("DELETE FROM qm_chain_activation");
  const state = await f.data.state(onyx.id, FROZEN, { raidId: 1 });
  const drop = { slot: "activation:1", item: "Twisted Bough of the World Tree", itemId: Bough };
  const raid = { raid_id: 1, package_id: state.package_id };

  await f.data.storeEvents(onyx, INSTALL_ONE, [
    { ...raid, ...lootSeen(1, 120, "Synthetic boss", [drop]) },
    { ...raid, ...award(2, 180, { ...drop, order: 1, winner: NAMES.m1, revision: 0 }) },
  ], UPLOAD);
  await f.data.storeEvents(amber, INSTALL_TWO, [
    { ...raid, ...roster(1, 181, [OFFICER_NAMES.standin]) },
    { ...raid, seq: 2, at: RAID_START + 182, kind: "handoff", from: OFFICER_NAMES.officer, to: OFFICER_NAMES.standin },
    { ...raid, ...given(3, 183, NAMES.m1, drop) },
  ], UPLOAD);
  const result = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: AFTER_DEADLINE, key: "handoff" }, "taldramir", { action: "check" }));

  assert.match(result.text, /Check this receipt/u);
  assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'holder'"), []);
});

test("Version retries preserve the original announcement after a queue failure", async t => {
  const { f } = await guild(t);

  const actor = { memberId: "gm", now: FROZEN, key: "retry-version" };
  const input = { action: "retire", reason: "Synthetic retirement" } as const;
  const first = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, actor, "taldramir", input));

  assert.ok("post" in first && first.post);
  f.database.exec("UPDATE members SET left_at = '2026-09-19' WHERE id = 'm1'");
  const retry = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { ...actor, now: AFTER_DEADLINE }, "taldramir", input));

  assert.equal("post" in retry && retry.post, first.post);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_versions WHERE request_key = 'retry-version'"), 1);
});

test("Members cannot read held Legendary copies, reports or incidents by raid or copy key", async t => {
  const { f, onyx } = await guild(t);

  await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
  const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
  await f.data.storeEvents(onyx, INSTALL_ONE, run.rows, UPLOAD);
  f.database.prepare("UPDATE raids SET held_until = ? WHERE id = 1").run(AFTER_DEADLINE);
  f.database.prepare("INSERT INTO qm_chain_incidents (incident_key, raid_id, copy_key, kind, evidence) VALUES ('held', 1, ?, 'test', '{}')").run(run.key);
  const officer = await runTestEffect(f.d1, readLegendaryState("gm", "taldramir", 1, 0, UPLOAD, run.key));

  assert.ok(officer?.copies.length && officer.reports.length && officer.incidents.length);
  const gm = { memberId: "gm", now: AFTER_DEADLINE, key: "held-copy" };
  const lookup = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, gm, "taldramir", { action: "non_receipt", copy: run.key, reason: "Synthetic check" }));

  assert.match(lookup.text, /no pending award/u);
  const memberStatus = await runTestEffect(f.d1, runLegendaryMemberAction({ ...gm, memberId: "m1" }, "taldramir", { action: "status" }));

  assert.ok("status" in memberStatus);
  assert.deepEqual(memberStatus.status.holders, []);
  assert.deepEqual(memberStatus.status.unresolved, []);

  for (const [raid, key] of [[1, undefined], [undefined, run.key], [undefined, undefined], [1, run.key]] as const) {
    const member = await runTestEffect(f.d1, readLegendaryState("m1", "taldramir", raid, 0, UPLOAD, key));

    assert.deepEqual(member?.copies, []);
    assert.deepEqual(member?.reports, []);
    assert.deepEqual(member?.incidents, []);
  }
});

test("A held sixth raid changes Legendary qualification only for officers until publication", async t => {
  const { f } = await guild(t);

  await runTestEffect(f.d1, assignLegendaryPositions(FROZEN, FROZEN));

  const raid = f.database.prepare(`INSERT INTO raids (id, starts_at, ends_at, instance, size, status)
      VALUES (?, ?, ?, 'Synthetic', 40, 'done')`);

  const attendance = f.database.prepare(`INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at)
      VALUES (?, ?, 'present', 60, 'officer', ?)`);

  for (let day = 1; day <= 6; day++) {
    const date = `2026-09-0${day}`;
    raid.run(10 + day, `${date}T17:00:00Z`, `${date}T19:00:00Z`);
    attendance.run(10 + day, "m1", UPLOAD);

    if (day < 6) attendance.run(10 + day, "m2", UPLOAD);
  }

  f.database.prepare("INSERT INTO raid_bench_marks (raid_id, member_id, from_minute, to_minute, recorded_by, recorded_at) VALUES (16, 'm2', 0, 60, 'officer', ?)").run(UPLOAD);
  f.database.prepare("UPDATE raids SET held_until = ? WHERE id = 16").run(AFTER_DEADLINE);

  async function checkQualification(visible: boolean) {
    const publicList = await runTestEffect(f.d1, readLegendaryState("m3", "taldramir", undefined, 0, UPLOAD));
    const officerList = await runTestEffect(f.d1, readLegendaryState("gm", "taldramir", undefined, 0, UPLOAD));

    for (const memberId of ["m1", "m2"]) {
      const status = await runTestEffect(f.d1, runLegendaryMemberAction({ memberId, now: UPLOAD, key: "status" }, "taldramir", { action: "status" }));

      assert.ok("status" in status);
      assert.equal(status.status.qualified, visible, memberId);
      assert.equal(status.text, `Season position #${status.status.position?.position}\nYour main is eligible. You're on the list.`);
      assert.equal(publicList?.list.find(row => row.id === memberId)?.tier, visible ? "qualified" : "recruit");
      assert.equal(officerList?.list.find(row => row.id === memberId)?.tier, "qualified");
    }
  }

  await checkQualification(false);
  f.database.exec("UPDATE raids SET held_until = NULL WHERE id = 16");
  await checkQualification(true);
});

async function openSeasonalGuild() {
  const { database, d1 } = openMigratedDatabase();

  const qm = {
    startSeason: (...args: Parameters<typeof startSeason>) => runTestEffect(d1, startSeason(...args)),
    mapItemSeason: (...args: Parameters<typeof mapItemSeason>) => runTestEffect(d1, mapItemSeason(...args)),
    pendingSeasonAwards: (...args: Parameters<typeof pendingSeasonAwards>) => runTestEffect(d1, pendingSeasonAwards(...args)),
  };

  const sync = {
    authenticate: (...args: Parameters<typeof authenticateAddonDevice>) => runTestEffect(d1, authenticateAddonDevice(...args)),
    issueLinkCode: (...args: Parameters<typeof issueLinkCode>) => runTestEffect(d1, issueLinkCode(...args)),
    redeemLinkCode: (...args: Parameters<typeof redeemLinkCode>) => runTestEffect(d1, redeemLinkCode(...args)),
    state: (...args: Parameters<typeof readAddonState>) => runTestEffect(d1, readAddonState(...args)),
    storeEvents: (...args: Parameters<typeof storeAddonEvents>) => runTestEffect(d1, storeAddonEvents(...args)),
  };

  const settlement = {
    awards: (...args: Parameters<typeof awards>) => runTestEffect(d1, awards(...args)),
    settle: (...args: Parameters<typeof settle>) => runTestEffect(d1, settle(...args)),
  };

  const actions = {
    read: (...args: Parameters<typeof readLegendaryState>) => runTestEffect(d1, readLegendaryState(...args)),
    member: (...args: Parameters<typeof runLegendaryMemberAction>) => runTestEffect(d1, runLegendaryMemberAction(...args)),
    officer: (...args: [Parameters<typeof runLegendaryOfficerAction>[1], Parameters<typeof runLegendaryOfficerAction>[2], Parameters<typeof runLegendaryOfficerAction>[3]]) => runTestEffect(d1, runLegendaryOfficerAction(undefined, ...args)),
  };

  const names = { a: "Alpha One", b: "Beta Two", c: "Gamma Three", d: "Delta Four" } as const;

  const addMember = (id: string, fullName: string, rank: string, joinedAt: string, historyAt: string) => {
    const [first = "", last = ""] = fullName.split(" ");
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(id, id, rank, joinedAt);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'warrior', 'arms', 'melee', 1)").run(id, first, last);
    database.prepare("UPDATE qm_chain_member_history SET at = ? WHERE member_id = ?").run(historyAt, id);
    database.prepare("UPDATE qm_chain_character_history SET at = ? WHERE member_id = ?").run(historyAt, id);
  };

  addMember("a", names.a, "gm", "2026-01-01T00:00:00Z", "2026-09-01T00:00:00.000Z");
  addMember("b", names.b, "raider", "2026-01-01T00:00:00Z", "2026-09-01T00:00:00.000Z");
  addMember("c", names.c, "raider", "2026-01-01T00:00:00Z", "2026-09-01T00:00:00.000Z");

  for (let day = 1; day <= 6; day++) {
    database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, 'Qualifying', 20, 'done')")
      .run(day, `2026-08-0${day}T17:00:00Z`, `2026-08-0${day}T19:00:00Z`);

    for (const memberId of ["a", "b", "c"]) {
      database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, ?, 'present', 60, 'a', '2026-08-10T00:00:00Z')")
        .run(day, memberId);
    }
  }

  database.prepare("INSERT INTO qm_chains (id, slug, name, precursor_id) VALUES (2, 'emberfang', 'Emberfang', 266200)").run();

  for (const chainId of [1, 2]) {
    database.prepare(`INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
      VALUES (?, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'a', 'Synthetic seasonal test', '2026-09-10T00:00:00.000Z', '2026-09-13T00:00:00.000Z')`).run(chainId);
    database.prepare("INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (?, 'a', '2026-09-13T00:00:00.000Z', 'Synthetic checks')").run(chainId);

    for (const memberId of ["a", "b", "c"]) {
      database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (?, ?, 'opt_in', 'member', ?, '2026-09-13T00:00:00.000Z')")
        .run(chainId, memberId, memberId);
    }
  }

  database.prepare("INSERT INTO qm_items (item_id, name, status, first_seen_at, reviewed_by, reviewed_at) VALUES (9001, 'Crown', 'prized', '2026-09-01T00:00:00Z', 'a', '2026-09-01T00:00:00Z')").run();
  database.prepare("INSERT INTO qm_items (item_id, name, status, first_seen_at, reviewed_by, reviewed_at) VALUES (9002, 'Scepter', 'prized', '2026-09-01T00:00:00Z', 'a', '2026-09-01T00:00:00Z')").run();

  const linkWriter = async (now: string) => {
    const code = await sync.issueLinkCode("a", now);
    assert.equal(code.outcome, "ok");
    const redeemed = await sync.redeemLinkCode(code.code, "Seasonal PC", now);
    assert.equal(redeemed.outcome, "ok");
    const auth = await sync.authenticate(redeemed.token);
    assert.equal(auth.outcome, "ok");

    return auth.device;
  };

  const rows = (sql: string, ...values: readonly (string | number)[]) => database.prepare(sql).all(...values).map(row => ({ ...row }));

  const settleAll = async (raidId: number, now: string) => {
    for (;;) {
      const result = await settlement.settle(raidId, now, { officers: OFFICERS, raid: RAID_CHANNEL });

      if (result.outcome !== "more") return result;
    }
  };

  return { database, d1, qm, sync, settlement, actions, names, addMember, linkWriter, rows, settleAll };
}

test("Seasonal Legendary order keeps opening order within each season, rolls over to closing prized order, appends late recruits, and excludes prior holders per chain", async () => {
  const g = await openSeasonalGuild();

  try {
    const s1 = await g.qm.startSeason({ member_id: "a" }, { name: "Season 1", seed: "seasonal-legendary-7", now: "2026-09-14T00:00:00.000Z" });
    assert.equal(s1.outcome, "ok");
    assert.deepEqual(s1.value.orders.get("prized"), ["a", "b", "c"]);
    assert.deepEqual(
      g.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'prized' ORDER BY turn"),
      [
        { member_id: "a", credit_num: "0", credit_den: "1", turn: 1 },
        { member_id: "b", credit_num: "0", credit_den: "1", turn: 2 },
        { member_id: "c", credit_num: "0", credit_den: "1", turn: 3 },
      ],
    );

    const writer = await g.linkWriter("2026-09-14T00:00:00.000Z");
    const install = "install-season-00001";
    let seq = 0;

    g.database.prepare("INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id) VALUES (101, 'Onyx', '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Tier 1', 20, 'done', 1)").run();
    const s1State = await g.sync.state(writer.id, "2026-09-18T16:30:00.000Z", { raidId: 101, installId: install, addonVersion: RELEASE });
    assert.equal(s1State.schema, 3);
    assert.deepEqual(s1State.chains?.[0]?.candidates.map(row => [row.member_id, row.position]), [["a", 1], ["b", 2], ["c", 3]]);
    assert.deepEqual(s1State.chains?.[1]?.candidates.map(row => [row.member_id, row.position]), [["a", 1], ["b", 2], ["c", 3]]);
    const s1Frozen = JSON.stringify(s1State.chains);

    const s1Start = Date.parse("2026-09-18T17:00:00Z") / 1000;
    const s1Base = { raid_id: 101, package_id: s1State.package_id, snapshot_id: "snapshot-101" };
    const s1Source = "Creature-s1-101";
    const s1Copy = `101:${s1Source}:${Bough}:1` as const;
    const s1Id = { chain_id: 1, attempt: 1, slot_key: `${s1Source}:1`, copy_key: s1Copy };
    const s1Shift = s1Start - RAID_START;
    const pushS1 = (rseq: number, event: RawEvent): RawEvent => ({ ...event, ...s1Base, seq: ++seq, rseq });

    await g.sync.storeEvents(writer, install, [
      pushS1(1, { kind: "roster", at: s1Start + 100, members: [g.names.a, g.names.b, g.names.c].map(name => ({ name, online: true })) }),
      pushS1(2, { kind: "loot_seen", at: s1Start + 150, boss: "Nythus", items: [
        { item_id: Bough, name: "Twisted Bough of the World Tree", quality: 4, slot_key: `${s1Source}:1`, source_guid: s1Source, copy_key: s1Copy, candidates: [g.names.a, g.names.b, g.names.c] },
        { item_id: 9001, name: "Crown", quality: 4, slot_key: `${s1Source}:2` },
      ] }),
      pushS1(3, claims(0, s1Shift + 180, { slot: `${s1Source}:2`, item: "Crown", itemId: 9001, entries: [
        { name: g.names.a, claim: "main" }, { name: g.names.c, claim: "main" },
      ] })),
      pushS1(4, award(0, s1Shift + 181, { slot: `${s1Source}:2`, item: "Crown", itemId: 9001, boss: "Nythus", order: 1, winner: g.names.a, revision: 0, season: 1,
        ledger: "prized", contested: true, selectedGroup: "qualified main", claimants: [
          { name: g.names.a, claim: "main", group: "qualified main", included: true, credit_before: "0/1", turn_before: 1, credit_after: "-1/2", turn_after: 4 },
          { name: g.names.c, claim: "main", group: "qualified main", included: true, credit_before: "0/1", turn_before: 3, credit_after: "1/2", turn_after: 3 },
        ] })),
      pushS1(5, given(0, s1Shift + 182, g.names.a, { slot: `${s1Source}:2`, item: "Crown", itemId: 9001 })),
      pushS1(6, { kind: "chain_start", at: s1Start + 190, ...s1Id, roster_ref: `${install}:1`, loot_seen_ref: `${install}:2`, possession: [] }),
      pushS1(7, { kind: "chain_offer", at: s1Start + 191, ...s1Id, member_id: "a", main: g.names.a, code: "AB23", offer_no: 1, window_sec: 60, deadline: s1Start + 251 }),
      pushS1(8, { kind: "chain_reply", at: s1Start + 192, ...s1Id, member_id: "a", sender: g.names.a, code: "AB23", offer_no: 1, source: "addon", answer: "pass", received_at: s1Start + 192 }),
      pushS1(9, { kind: "chain_offer", at: s1Start + 193, ...s1Id, member_id: "b", main: g.names.b, code: "CD45", offer_no: 2, window_sec: 60, deadline: s1Start + 253 }),
      pushS1(10, { kind: "chain_reply", at: s1Start + 194, ...s1Id, member_id: "b", sender: g.names.b, code: "CD45", offer_no: 2, source: "addon", answer: "keep", received_at: s1Start + 194 }),
      pushS1(11, { kind: "award", at: s1Start + 195, ...s1Id, item_id: Bough, name: "Twisted Bough of the World Tree", boss: "Nythus", chain: true, winner_member_id: "b", winner: g.names.b, walk: [] }),
      pushS1(12, { kind: "given", at: s1Start + 196, ...s1Id, item_id: Bough, name: "Twisted Bough of the World Tree", boss: "Nythus", how: "master_loot", to: g.names.b }),
      pushS1(13, { kind: "raid_end", at: s1Start + 7200, final_rseq: 13, handoffs: [], copies: [s1Copy] }),
    ], "2026-09-18T19:10:00.000Z");

    await g.settleAll(101, "2026-09-19T02:00:00.000Z");
    assert.deepEqual(
      g.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'prized' ORDER BY turn"),
      [
        { member_id: "b", credit_num: "0", credit_den: "1", turn: 2 },
        { member_id: "c", credit_num: "1", credit_den: "2", turn: 3 },
        { member_id: "a", credit_num: "-1", credit_den: "2", turn: 4 },
      ],
    );
    const s1Decision = g.rows("SELECT decision FROM qm_chain_copies WHERE copy_key = ?", s1Copy)[0]?.["decision"];
    assert.equal((await g.actions.read("a", "taldramir", undefined, 0, "2026-09-19T03:00:00.000Z"))?.list.map(row => row.id).join(","), "a,b,c");

    g.database.prepare("INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id) VALUES (102, 'Amber', '2026-09-19T17:00:00Z', '2026-09-19T19:00:00Z', 'Tier 1', 20, 'done', 1)").run();
    const s1Amber = await runTestEffect(g.d1, raidSnapshot({ id: 102, startsAt: "2026-09-19T17:00:00Z" }, "2026-09-19T16:30:00.000Z"));
    assert.deepEqual(s1Amber?.legendary?.chains[0]?.candidates.map(row => [row.member_id, row.position]), [["a", 1], ["b", 2], ["c", 3]]);
    await g.settleAll(102, "2026-09-20T02:00:00.000Z");

    const s2 = await g.qm.startSeason({ member_id: "a" }, { name: "Season 2", seed: "unused-next-seed", now: "2026-09-20T03:00:00.000Z" });
    assert.equal(s2.outcome, "ok");
    assert.deepEqual(s2.value.orders.get("prized"), ["c", "b", "a"]);
    assert.deepEqual(
      g.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 2 AND ledger = 'prized' ORDER BY turn"),
      [
        { member_id: "c", credit_num: "0", credit_den: "1", turn: 1 },
        { member_id: "b", credit_num: "0", credit_den: "1", turn: 2 },
        { member_id: "a", credit_num: "0", credit_den: "1", turn: 3 },
      ],
    );
    assert.equal((await g.qm.mapItemSeason({ member_id: "a" }, { refs: [{ itemId: 9001 }], season: "Season 1", now: "2026-09-20T03:00:00.000Z" })).outcome, "ok");
    assert.equal((await g.qm.mapItemSeason({ member_id: "a" }, { refs: [{ itemId: 9002 }], season: "Season 2", now: "2026-09-20T03:00:00.000Z" })).outcome, "ok");

    assert.deepEqual(
      (await g.actions.read("a", "taldramir", undefined, 0, "2026-09-20T04:00:00.000Z"))?.list.map(row => [row.id, row.position]),
      [["c", 1], ["b", 2], ["a", 3]],
    );
    const cStatus = await g.actions.member({ memberId: "c", now: "2026-09-20T04:00:00.000Z", key: "c-s2" }, "taldramir", { action: "status" });
    assert.ok("status" in cStatus);
    assert.equal(cStatus.status.position?.position, 1);

    g.database.prepare("INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id) VALUES (103, 'Onyx', '2026-09-25T17:00:00Z', '2026-09-25T19:00:00Z', 'Tier 2', 20, 'done', 2)").run();
    const s2State = await g.sync.state(writer.id, "2026-09-25T16:30:00.000Z", { raidId: 103, installId: install, addonVersion: RELEASE });
    assert.deepEqual(s2State.chains?.[0]?.candidates.map(row => [row.member_id, row.position]), [["c", 1], ["b", 2], ["a", 3]]);
    const s2Start = Date.parse("2026-09-25T17:00:00Z") / 1000;
    const s2Base = { raid_id: 103, package_id: s2State.package_id, snapshot_id: "snapshot-103" };
    const s2Shift = s2Start - RAID_START;
    const pushS2 = (rseq: number, event: RawEvent): RawEvent => ({ ...event, ...s2Base, seq: ++seq, rseq });

    await g.sync.storeEvents(writer, install, [
      pushS2(1, { kind: "roster", at: s2Start + 100, members: [g.names.a, g.names.b, g.names.c].map(name => ({ name, online: true })) }),
      pushS2(2, { kind: "loot_seen", at: s2Start + 150, boss: "Solis", items: [{ item_id: 9002, name: "Scepter", quality: 4, slot_key: "Creature-s2-103:1" }] }),
      pushS2(3, claims(0, s2Shift + 180, { slot: "Creature-s2-103:1", item: "Scepter", itemId: 9002, entries: [
        { name: g.names.c, claim: "main" }, { name: g.names.a, claim: "main" },
      ] })),
      pushS2(4, award(0, s2Shift + 181, { slot: "Creature-s2-103:1", item: "Scepter", itemId: 9002, boss: "Solis", order: 1, winner: g.names.c, revision: 0, season: 2,
        ledger: "prized", contested: true, selectedGroup: "qualified main", claimants: [
          { name: g.names.c, claim: "main", group: "qualified main", included: true, credit_before: "0/1", turn_before: 1, credit_after: "-1/2", turn_after: 4 },
          { name: g.names.a, claim: "main", group: "qualified main", included: true, credit_before: "0/1", turn_before: 3, credit_after: "1/2", turn_after: 3 },
        ] })),
      pushS2(5, given(0, s2Shift + 182, g.names.c, { slot: "Creature-s2-103:1", item: "Scepter", itemId: 9002 })),
      pushS2(6, { kind: "raid_end", at: s2Start + 7200, final_rseq: 6, handoffs: [], copies: [] }),
    ], "2026-09-25T19:10:00.000Z");

    await g.settleAll(103, "2026-09-26T02:00:00.000Z");
    assert.deepEqual(
      g.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 2 AND ledger = 'prized' ORDER BY turn"),
      [
        { member_id: "b", credit_num: "0", credit_den: "1", turn: 2 },
        { member_id: "a", credit_num: "1", credit_den: "2", turn: 3 },
        { member_id: "c", credit_num: "-1", credit_den: "2", turn: 4 },
      ],
    );

    g.addMember("d", g.names.d, "trial", "2026-09-27T00:00:00Z", "2026-09-27T00:00:00.000Z");

    for (const chainId of [1, 2]) {
      g.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (?, 'd', 'opt_in', 'member', 'd', '2026-09-27T01:00:00.000Z')").run(chainId);
    }

    g.database.prepare("INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id) VALUES (104, 'Amber', '2026-10-02T17:00:00Z', '2026-10-02T19:00:00Z', 'Tier 2', 20, 'done', 2)").run();
    const s2Amber = await runTestEffect(g.d1, raidSnapshot({ id: 104, startsAt: "2026-10-02T17:00:00Z" }, "2026-10-02T16:30:00.000Z"));
    const chainOne = s2Amber?.legendary?.chains.find(chain => chain.id === 1);
    const chainTwo = s2Amber?.legendary?.chains.find(chain => chain.id === 2);
    assert.deepEqual(chainOne?.candidates.map(row => [row.member_id, row.position, row.tier, row.holder]), [
      ["c", 1, "qualified", false],
      ["b", 2, "qualified", true],
      ["a", 3, "qualified", false],
      ["d", 4, "recruit", false],
    ]);
    assert.deepEqual(chainTwo?.candidates.map(row => [row.member_id, row.position, row.tier, row.holder]), [
      ["c", 1, "qualified", false],
      ["b", 2, "qualified", false],
      ["a", 3, "qualified", false],
      ["d", 4, "recruit", false],
    ]);
    assert.deepEqual(g.rows("SELECT season_id FROM qm_accounts WHERE member_id = 'd'"), []);

    const lootOpen = {
      roster: new Map([g.names.a, g.names.b, g.names.c, g.names.d].map(name => [name, "online" as const])),
      lootable: new Set([g.names.a, g.names.b, g.names.c, g.names.d]),
      possession: new Set<string>(),
    };

    const afterCPass = { holders: new Set<string>(), otherWinners: new Set<string>(), passes: new Set(["c"]), failures: new Set<string>() };

    const toWalk = (rows: NonNullable<typeof chainOne>["candidates"]) => rows.map(row => ({
      memberId: row.member_id, main: row.main, position: row.position, tier: row.tier,
      interested: row.interested, eligible: row.eligible, holder: row.holder, unresolved: row.unresolved,
    }));

    assert.equal(nextLegendaryCandidate(toWalk(chainOne?.candidates ?? []), lootOpen, afterCPass)?.memberId, "a");
    assert.equal(nextLegendaryCandidate(toWalk(chainTwo?.candidates ?? []), lootOpen, afterCPass)?.memberId, "b");

    assert.deepEqual(
      (await g.actions.read("a", "taldramir", undefined, 0, "2026-10-03T00:00:00.000Z"))?.list.map(row => [row.id, row.position]),
      [["c", 1], ["b", 2], ["a", 3], ["d", 4]],
    );
    assert.deepEqual(
      (await runTestEffect(g.d1, readLegendaryPositions(1))).map(row => ({ member_id: row.member_id, position: row.position })),
      [{ member_id: "a", position: 1 }, { member_id: "b", position: 2 }, { member_id: "c", position: 3 }],
    );
    assert.equal(JSON.stringify((await runTestEffect(g.d1, legendaryRaidSnapshot(101)))?.chains), s1Frozen);
    await runTestEffect(g.d1, replayLegendaryRaid(101, "2026-10-03T00:00:00.000Z"));
    assert.equal(g.rows("SELECT decision FROM qm_chain_copies WHERE copy_key = ?", s1Copy)[0]?.["decision"], s1Decision);

    for (let day = 1; day <= 6; day++) {
      g.database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'd', 'present', 60, 'a', '2026-10-04T00:00:00Z')").run(day);
    }

    const dQualified = await g.actions.member({ memberId: "d", now: "2026-10-05T00:00:00.000Z", key: "d-qual" }, "taldramir", { action: "status" });
    assert.ok("status" in dQualified);
    assert.equal(dQualified.status.position?.position, 4);
    assert.equal(dQualified.status.qualified, true);

    g.database.prepare("UPDATE members SET left_at = '2026-10-06T00:00:00Z' WHERE id = 'c'").run();
    g.database.prepare("UPDATE qm_chain_member_history SET at = '2026-10-06T00:00:00Z' WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = 'c')").run();
    assert.deepEqual(
      (await runTestEffect(g.d1, readLegendaryPositions(2))).map(row => [row.member_id, row.position]),
      [["c", 1], ["b", 2], ["a", 3], ["d", 4]],
    );
    assert.deepEqual(
      (await g.actions.read("a", "taldramir", undefined, 0, "2026-10-07T00:00:00.000Z"))?.list.map(row => [row.id, row.position]),
      [["b", 1], ["a", 2], ["d", 3]],
    );
    g.database.prepare("UPDATE members SET left_at = NULL, joined_at = '2026-10-08T00:00:00Z' WHERE id = 'c'").run();
    g.database.prepare("UPDATE qm_chain_member_history SET at = '2026-10-08T00:00:00Z' WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = 'c')").run();
    await runTestEffect(g.d1, assignLegendaryPositions("2026-10-09T00:00:00Z", "2026-10-09T00:00:00Z"));
    assert.deepEqual(
      (await g.actions.read("a", "taldramir", undefined, 0, "2026-10-09T00:00:00.000Z"))?.list.map(row => [row.id, row.position]),
      [["c", 1], ["b", 2], ["a", 3], ["d", 4]],
    );
  } finally {
    g.database.close();
  }
});

test("Seasonal Legendary activation, missing opening orders, closed-season freezes, and post-opening enrollment use the target season", async () => {
  const g = await openSeasonalGuild();

  try {
    g.database.exec("DELETE FROM qm_chain_activation WHERE chain_id = 2");
    assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 1", seed: "seasonal-legendary-7", now: "2026-09-14T00:00:00.000Z" })).outcome, "ok");

    await runTestEffect(g.d1, assignLegendaryPositions("2026-09-15T00:00:00.000Z", "2026-09-15T00:00:00.000Z"));
    g.database.exec(`UPDATE qm_accounts SET credit_num = '-1', credit_den = '2', turn = 4 WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'a';
      UPDATE qm_accounts SET credit_num = '1', credit_den = '2', turn = 3 WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'c';
      UPDATE members SET left_at = '2026-09-16T00:00:00Z' WHERE id = 'a';`);
    g.database.prepare("UPDATE qm_chain_member_history SET at = '2026-09-16T00:00:00.000Z' WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = 'a')").run();

    const s2 = await g.qm.startSeason({ member_id: "a" }, { name: "Season 2", seed: "unused", now: "2026-09-20T00:00:00.000Z" });
    assert.equal(s2.outcome, "not_authorized");

    g.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead', 'lead', 'officer', '[\"loot\"]', '2026-09-17T00:00:00Z')").run();
    g.database.prepare("UPDATE qm_chain_member_history SET at = '2026-09-17T00:00:00.000Z' WHERE member_id = 'lead'").run();
    const rolled = await g.qm.startSeason({ member_id: "lead" }, { name: "Season 2", seed: "unused", now: "2026-09-20T00:00:00.000Z" });
    assert.equal(rolled.outcome, "ok");
    assert.deepEqual(rolled.value.orders.get("prized"), ["c", "b", "a", "lead"]);

    const savedS2Opening = String(g.rows("SELECT opening_order FROM qm_seasons WHERE id = 2")[0]?.["opening_order"]);
    g.database.exec("UPDATE qm_seasons SET opening_order = NULL WHERE id = 2");

    const activateMissing = await g.actions.officer({ memberId: "lead", now: "2026-09-21T00:00:00.000Z", key: "act-missing" }, "emberfang", {
      action: "activate", checks: { F1: "ok", F2: "ok", F3: "ok", F4: "ok" },
    });

    assert.match(activateMissing.text, /opening order/u);
    assert.equal(g.rows("SELECT chain_id FROM qm_chain_activation WHERE chain_id = 2").length, 0);
    await assert.rejects(() => runTestEffect(g.d1, assignLegendaryPositions("2026-09-21T00:00:00.000Z", "2026-09-21T00:00:00.000Z")), /opening order/u);
    await assert.rejects(() => g.actions.read("b", "taldramir", undefined, 0, "2026-09-21T00:00:00.000Z"), /opening order/u);

    g.database.prepare("UPDATE qm_seasons SET opening_order = ? WHERE id = 2").run(savedS2Opening);

    g.database.prepare("INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id) VALUES (105, 'Onyx', '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Tier 1', 20, 'done', 1)").run();
    const lateS1 = await runTestEffect(g.d1, raidSnapshot({ id: 105, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-21T00:00:00.000Z"));
    assert.deepEqual(lateS1?.legendary?.chains.find(chain => chain.id === 1)?.candidates.map(row => [row.member_id, row.position]), [["b", 2], ["c", 3]]);

    g.addMember("e1", "Echo One", "raider", "2026-09-22T00:00:00Z", "2026-09-22T00:00:00.000Z");
    g.addMember("e2", "Echo Two", "raider", "2026-09-23T00:00:00Z", "2026-09-23T00:00:00.000Z");
    g.database.exec(`INSERT INTO qm_accounts (season_id, ledger, member_id, turn) VALUES (2, 'prized', 'e2', 5), (2, 'prized', 'e1', 9);
      INSERT INTO qm_drops (season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, winner_id, result)
        VALUES (2, 105, 'Synthetic', 'Crown', 1, 'delivered', 'lead', '2026-09-24T00:00:00Z', 'e1', '{"ledger":"prized","contested":true,"winnerId":"e1","entries":[]}');`);

    await g.actions.officer({ memberId: "lead", now: "2026-09-25T00:00:00.000Z", key: "check-s2" }, "emberfang", { action: "check" });
    assert.deepEqual(
      (await runTestEffect(g.d1, readLegendaryPositions(2))).map(row => ({ member_id: row.member_id, position: row.position })),
      [
        { member_id: "c", position: 1 },
        { member_id: "b", position: 2 },
        { member_id: "a", position: 3 },
        { member_id: "lead", position: 4 },
        { member_id: "e1", position: 5 },
        { member_id: "e2", position: 6 },
      ],
    );
    assert.deepEqual(
      g.rows("SELECT member_id, seq FROM qm_legendary_positions WHERE season_id = 2 ORDER BY seq"),
      [{ member_id: "e1", seq: 1 }, { member_id: "e2", seq: 2 }],
    );

    g.database.prepare("UPDATE members SET left_at = NULL, joined_at = '2026-09-26T00:00:00Z' WHERE id = 'a'").run();
    g.database.prepare("UPDATE qm_chain_member_history SET at = '2026-09-26T00:00:00.000Z' WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = 'a')").run();
    await runTestEffect(g.d1, assignLegendaryPositions("2026-09-27T00:00:00.000Z", "2026-09-27T00:00:00.000Z"));
    const aReturned = await g.actions.member({ memberId: "a", now: "2026-09-27T00:00:00.000Z", key: "a-ret" }, "taldramir", { action: "status" });
    assert.ok("status" in aReturned);
    assert.equal(aReturned.status.position?.position, 3);
    assert.throws(() => g.database.exec("UPDATE qm_legendary_positions SET seq = 99 WHERE season_id = 2 AND member_id = 'e1'"), /Legendary positions are permanent/u);
    assert.throws(() => g.database.exec("DELETE FROM qm_legendary_positions WHERE season_id = 2 AND member_id = 'e1'"), /Legendary positions are permanent/u);
    assert.throws(() => g.database.exec("UPDATE qm_seasons SET opening_order = '{\"ordinary\":[\"a\"],\"prized\":[\"a\"],\"offspec\":[\"a\"]}' WHERE id = 2"), /Opening order cannot change after season awards/u);
    assert.throws(() => g.database.exec("UPDATE qm_seasons SET opening_order = NULL WHERE id = 1"), /Opening order cannot change after season awards/u);
  } finally {
    g.database.close();
  }
});

test("Late Legendary enrollees join in one chronological order across accounts and recruits using earliest raid-rank history", async () => {
  const g = await openSeasonalGuild();

  try {
    g.addMember("pre_gone", "Before Season", "trial", "2026-09-01T00:00:00Z", "2026-09-01T00:00:00.000Z");
    g.database.prepare("UPDATE members SET left_at = '2026-09-10T00:00:00Z' WHERE id = 'pre_gone'").run();
    g.database.prepare("UPDATE qm_chain_member_history SET at = '2026-09-10T00:00:00.000Z' WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = 'pre_gone')").run();
    assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 1", seed: "seasonal-legendary-7", now: "2026-09-14T00:00:00.000Z" })).outcome, "ok");
    const cutoff = "2026-09-25T16:30:00.000Z";

    const setLatestHistoryAt = (memberId: string, at: string) => {
      g.database.prepare("UPDATE qm_chain_member_history SET at = ? WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = ?)").run(at, memberId);
    };

    g.addMember("r1", "Recruit One", "trial", "2026-09-21T00:00:00Z", "2026-09-21T00:00:00.000Z");
    g.addMember("e1", "Enrolled One", "raider", "2026-09-22T00:00:00Z", "2026-09-22T00:00:00.000Z");
    g.addMember("a_rec", "Alpha Recruit", "trial", "2026-09-23T00:00:00Z", "2026-09-23T00:00:00.000Z");
    g.addMember("b_acct", "Beta Account", "raider", "2026-09-23T00:00:00.000Z", "2026-09-23T00:00:00.000Z");
    g.addMember("social", "Social Member", "member", "2026-09-20T00:00:00Z", "2026-09-20T00:00:00.000Z");
    g.addMember("r_gone", "Gone Recruit", "trial", "2026-09-20T06:00:00Z", "2026-09-20T06:00:00.000Z");
    g.addMember("r_after", "After Cutoff", "trial", "2026-09-26T00:00:00Z", "2026-09-26T00:00:00.000Z");
    g.addMember("e_legacy", "Legacy Account", "raider", "2026-09-21T12:00:00Z", "2026-09-26T00:00:00.000Z");

    g.database.exec(`INSERT INTO qm_accounts (season_id, ledger, member_id, turn)
      VALUES (1, 'prized', 'e1', 4), (1, 'prized', 'b_acct', 5), (1, 'prized', 'e_legacy', 6);`);

    g.database.prepare("UPDATE members SET left_at = '2026-09-23T00:00:00Z' WHERE id = 'r1'").run();
    setLatestHistoryAt("r1", "2026-09-23T00:00:00.000Z");
    g.database.prepare("UPDATE members SET left_at = NULL, joined_at = '2026-09-24T12:00:00Z' WHERE id = 'r1'").run();
    setLatestHistoryAt("r1", "2026-09-24T12:00:00.000Z");

    g.database.prepare("UPDATE members SET left_at = '2026-09-23T12:00:00Z' WHERE id = 'e1'").run();
    setLatestHistoryAt("e1", "2026-09-23T12:00:00.000Z");
    g.database.prepare("UPDATE members SET left_at = NULL, joined_at = '2026-09-24T18:00:00Z' WHERE id = 'e1'").run();
    setLatestHistoryAt("e1", "2026-09-24T18:00:00.000Z");

    g.database.prepare("UPDATE members SET left_at = '2026-09-20T12:00:00Z' WHERE id = 'social'").run();
    setLatestHistoryAt("social", "2026-09-20T12:00:00.000Z");
    g.database.prepare("UPDATE members SET left_at = NULL, rank = 'trial', joined_at = '2026-09-24T00:00:00Z' WHERE id = 'social'").run();
    setLatestHistoryAt("social", "2026-09-24T00:00:00.000Z");

    g.database.prepare("UPDATE members SET left_at = '2026-09-21T06:00:00Z' WHERE id = 'r_gone'").run();
    setLatestHistoryAt("r_gone", "2026-09-21T06:00:00.000Z");

    g.database.prepare("UPDATE members SET left_at = '2026-09-26T12:00:00Z' WHERE id = 'e_legacy'").run();
    setLatestHistoryAt("e_legacy", "2026-09-26T12:00:00.000Z");
    g.database.prepare("UPDATE members SET left_at = NULL, joined_at = '2026-09-27T00:00:00Z' WHERE id = 'e_legacy'").run();
    setLatestHistoryAt("e_legacy", "2026-09-27T00:00:00.000Z");

    await runTestEffect(g.d1, assignLegendaryPositions(cutoff, cutoff, 1));

    assert.deepEqual(
      (await runTestEffect(g.d1, readLegendaryPositions(1))).map(row => ({ member_id: row.member_id, position: row.position, basis: row.basis })),
      [
        { member_id: "a", position: 1, basis: "founding" },
        { member_id: "b", position: 2, basis: "founding" },
        { member_id: "c", position: 3, basis: "founding" },
        { member_id: "r_gone", position: 4, basis: "raid_rank" },
        { member_id: "r1", position: 5, basis: "raid_rank" },
        { member_id: "e_legacy", position: 6, basis: "enrolled" },
        { member_id: "e1", position: 7, basis: "enrolled" },
        { member_id: "a_rec", position: 8, basis: "raid_rank" },
        { member_id: "b_acct", position: 9, basis: "enrolled" },
        { member_id: "social", position: 10, basis: "raid_rank" },
      ],
    );
    assert.deepEqual(
      (await g.actions.read("a", "taldramir", undefined, 0, cutoff))?.list.some(row => row.id === "r_gone"),
      false,
    );

    await runTestEffect(g.d1, assignLegendaryPositions("2026-09-28T00:00:00.000Z", "2026-09-28T00:00:00.000Z", 1));
    assert.deepEqual(
      (await runTestEffect(g.d1, readLegendaryPositions(1))).flatMap(row => row.position > 10 ? [{ member_id: row.member_id, position: row.position }] : []),
      [{ member_id: "r_after", position: 11 }],
    );
  } finally {
    g.database.close();
  }
});

test("Seasonal Legendary positions reject unilateral, malformed, duplicate, null, and partial opening orders while preserving valid Season 1 and accepting checked corrections", async () => {
  const g = await openSeasonalGuild();

  try {
    assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 1", seed: "seasonal-legendary-7", now: "2026-09-14T00:00:00.000Z" })).outcome, "ok");
    await runTestEffect(g.d1, assignLegendaryPositions("2026-09-15T00:00:00.000Z", "2026-09-15T00:00:00.000Z", 1));
    g.database.exec(`UPDATE qm_accounts SET credit_num = '-1', credit_den = '2', turn = 4 WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'a';
      UPDATE qm_accounts SET credit_num = '1', credit_den = '2', turn = 3 WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'c';`);
    assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 2", seed: "unused", now: "2026-09-20T00:00:00.000Z" })).outcome, "ok");
    await runTestEffect(g.d1, assignLegendaryPositions("2026-09-21T00:00:00.000Z", "2026-09-21T00:00:00.000Z", 2));

    const savedS2Opening = String(g.rows("SELECT opening_order FROM qm_seasons WHERE id = 2")[0]?.["opening_order"]);
    g.addMember("late", "Late Member", "trial", "2026-09-22T00:00:00Z", "2026-09-22T00:00:00.000Z");

    g.database.exec("DELETE FROM qm_chain_activation WHERE chain_id = 2");

    const expectDiverged = async (opening: string | null, pattern: RegExp) => {
      g.database.prepare("UPDATE qm_seasons SET opening_order = ? WHERE id = 2").run(opening);

      const activation = await g.actions.officer({ memberId: "a", now: "2026-09-23T00:00:00.000Z", key: "changed-opening" }, "emberfang", {
        action: "activate", checks: { F1: "ok", F2: "ok", F3: "ok", F4: "ok" },
      });

      assert.match(activation.text, /opening order/u);
      await assert.rejects(() => runTestEffect(g.d1, readLegendaryPositions(2)), pattern);
      await assert.rejects(() => g.actions.read("a", "taldramir", undefined, 0, "2026-09-23T00:00:00.000Z"), pattern);
      await assert.rejects(() => runTestEffect(g.d1, assignLegendaryPositions("2026-09-23T00:00:00.000Z", "2026-09-23T00:00:00.000Z", 2)), pattern);
      assert.equal(g.rows("SELECT member_id FROM qm_legendary_positions WHERE season_id = 2").length, 0);
      assert.deepEqual((await runTestEffect(g.d1, readLegendaryPositions(1))).map(row => row.member_id), ["a", "b", "c"]);
    };

    await expectDiverged('{"ordinary":["c","b","a"],"prized":["b","c","a"],"offspec":["c","b","a"]}', /starting prized ledger turns/u);
    await expectDiverged('{"ordinary":["c","b"],"prized":["c","b"],"offspec":["c","b"]}', /missing an inherited prized member/u);
    await expectDiverged('{"ordinary":["c","b","a"],"prized":["c","b","ghost"],"offspec":["c","b","a"]}', /without a prized ledger account/u);
    await expectDiverged('{"ordinary":["c","b","a"],"prized":["c","c","a"],"offspec":["c","b","a"]}', /duplicate members/u);
    await expectDiverged(null, /opening order/u);
    await expectDiverged("{bad-json", /valid JSON/u);
    await expectDiverged("{}", /prized/u);

    g.database.prepare("UPDATE qm_seasons SET opening_order = ? WHERE id = 2").run(savedS2Opening);
    await runTestEffect(g.d1, assignLegendaryPositions("2026-09-23T00:00:00.000Z", "2026-09-23T00:00:00.000Z", 2));
    assert.deepEqual((await runTestEffect(g.d1, readLegendaryPositions(2))).map(row => [row.member_id, row.position]), [["c", 1], ["b", 2], ["a", 3], ["late", 4]]);
    assert.deepEqual(g.rows("SELECT member_id, seq, basis FROM qm_legendary_positions WHERE season_id = 2 ORDER BY seq"), [
      { member_id: "late", seq: 1, basis: "raid_rank" },
    ]);

    g.database.prepare("UPDATE qm_seasons SET opening_order = ? WHERE id = 2").run('{"ordinary":["c","b","a"],"prized":["b","c","a"],"offspec":["c","b","a"]}');
    g.database.exec(`UPDATE qm_accounts SET turn = turn + 3 WHERE season_id = 2 AND ledger = 'prized';
      UPDATE qm_accounts SET turn = 1 WHERE season_id = 2 AND ledger = 'prized' AND member_id = 'b';
      UPDATE qm_accounts SET turn = 2 WHERE season_id = 2 AND ledger = 'prized' AND member_id = 'c';
      UPDATE qm_accounts SET turn = 3 WHERE season_id = 2 AND ledger = 'prized' AND member_id = 'a';`);
    assert.deepEqual((await runTestEffect(g.d1, readLegendaryPositions(2))).map(row => [row.member_id, row.position]), [["b", 1], ["c", 2], ["a", 3], ["late", 4]]);

    const invalidLate = await openSeasonalGuild();

    try {
      assert.equal((await invalidLate.qm.startSeason({ member_id: "a" }, { name: "Season 1", seed: "seasonal-legendary-7", now: "2026-09-14T00:00:00.000Z" })).outcome, "ok");
      invalidLate.addMember("late", "Late Member", "trial", "2026-09-15T00:00:00Z", "2026-09-15T00:00:00.000Z");
      assert.throws(() => invalidLate.database.exec("INSERT INTO qm_legendary_positions (season_id, member_id, seq, basis, recorded_at) VALUES (1, 'late', 1, 'founding', '2026-09-15T00:00:00Z')"), /CHECK constraint failed/u);
      assert.throws(() => invalidLate.database.exec("INSERT INTO qm_legendary_positions (season_id, member_id, seq, basis, recorded_at) VALUES (1, 'a', 1, 'enrolled', '2026-09-15T00:00:00Z')"), /Opening order members cannot be inserted/u);
      invalidLate.database.exec("INSERT INTO qm_legendary_positions (season_id, member_id, seq, basis, recorded_at) VALUES (1, 'late', 2, 'raid_rank', '2026-09-15T00:00:00Z')");
      await assert.rejects(() => runTestEffect(invalidLate.d1, readLegendaryPositions(1)), /invalid/u);
      await assert.rejects(() => runTestEffect(invalidLate.d1, assignLegendaryPositions("2026-09-16T00:00:00.000Z", "2026-09-16T00:00:00.000Z", 1)), /invalid/u);

      invalidLate.database.prepare("INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id) VALUES (99, 'Onyx', '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Tier 1', 20, 'done', 1)").run();
      invalidLate.database.prepare("INSERT INTO qm_chain_copies (copy_key, raid_id, chain_id, first_slot_key, decision, recorded_at) VALUES ('99:s:266151:1', 99, 1, 's:1', '{\"winner\":\"a\"}', '2026-09-18T18:00:00Z')").run();
      assert.throws(() => invalidLate.database.exec("UPDATE qm_seasons SET opening_order = '{\"ordinary\":[\"b\",\"a\",\"c\"],\"prized\":[\"b\",\"a\",\"c\"],\"offspec\":[\"b\",\"a\",\"c\"]}' WHERE id = 1"), /Opening order cannot change after season awards/u);
    } finally {
      invalidLate.database.close();
    }
  } finally {
    g.database.close();
  }
});

test("startSeason waits for an already-frozen future active Legendary raid in the 30-minute pre-start window in both initial and guarded close while moving ordinary future raids", async t => {
  await t.test("initial guard blocks rollover and package re-read stays on the old season", async () => {
    const g = await openSeasonalGuild();

    try {
      assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 1", seed: "seasonal-legendary-7", now: "2026-09-14T00:00:00.000Z" })).outcome, "ok");
      const writer = await g.linkWriter("2026-09-14T00:00:00.000Z");
      const install = "install-guard-00001";
      g.database.exec(`INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id)
        VALUES (201, 'Onyx', '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Tier 1', 20, 'planned', 1),
          (202, 'Amber', '2026-09-20T17:00:00Z', '2026-09-20T19:00:00Z', 'Tier 1', 20, 'planned', 1);`);

      const initial = await g.sync.state(writer.id, "2026-09-18T16:30:00.000Z", { raidId: 201, installId: install, addonVersion: RELEASE });
      assert.equal(initial.package_id, "p201-1");
      assert.equal(initial.season?.id, 1);
      assert.equal(initial.chains?.length, 2);

      assert.equal(await g.qm.pendingSeasonAwards("2026-09-18T16:29:59.000Z"), 0);
      assert.equal(await g.qm.pendingSeasonAwards("2026-09-18T16:30:00.000Z"), 1);
      assert.equal(await g.qm.pendingSeasonAwards("2026-09-18T16:40:00.000Z"), 1);
      assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 2", seed: "unused", now: "2026-09-18T16:40:00.000Z" })).outcome, "waiting");
      assert.deepEqual(g.rows("SELECT id, status FROM qm_seasons ORDER BY id"), [{ id: 1, status: "open" }]);
      assert.deepEqual(g.rows("SELECT id, season_id FROM raids WHERE id IN (201, 202) ORDER BY id"), [{ id: 201, season_id: 1 }, { id: 202, season_id: 1 }]);

      const reread = await g.sync.state(writer.id, "2026-09-18T16:45:00.000Z", { raidId: 201, installId: install, addonVersion: RELEASE });
      assert.equal(reread.package_id, "p201-1");
      assert.equal(reread.season?.id, 1);
      assert.deepEqual(reread.ledgers, initial.ledgers);
      assert.deepEqual(reread.chains, initial.chains);
      assert.deepEqual(g.rows("SELECT package_id FROM qm_chain_packages WHERE raid_id = 201"), [{ package_id: "p201-1" }]);

      assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 2", seed: "unused", now: "2026-09-19T02:00:00.000Z" })).outcome, "ok");
      assert.deepEqual(g.rows("SELECT id, season_id FROM raids WHERE id IN (201, 202) ORDER BY id"), [{ id: 201, season_id: 1 }, { id: 202, season_id: 2 }]);
    } finally {
      g.database.close();
    }
  });

  await t.test("guarded close blocks rollover when the active Legendary raid freezes mid-call", async () => {
    const g = await openSeasonalGuild();

    try {
      assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 1", seed: "seasonal-legendary-7", now: "2026-09-14T00:00:00.000Z" })).outcome, "ok");
      const writer = await g.linkWriter("2026-09-14T00:00:00.000Z");
      const install = "install-guard-00002";
      g.database.exec(`INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id)
        VALUES (201, 'Onyx', '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Tier 1', 20, 'planned', 1),
          (202, 'Amber', '2026-09-20T17:00:00Z', '2026-09-20T19:00:00Z', 'Tier 1', 20, 'planned', 1);`);

      assert.equal(await g.qm.pendingSeasonAwards("2026-09-18T16:40:00.000Z"), 0);
      let froze = false;
      let frozenState: AddonState | undefined;

      const racing: D1Database = {
        prepare: query => g.d1.prepare(query),
        async batch(statements) {
          if (!froze) {
            froze = true;
            frozenState = await g.sync.state(writer.id, "2026-09-18T16:40:00.000Z", { raidId: 201, installId: install, addonVersion: RELEASE });
          }

          if (g.d1.batch === undefined) throw new Error("The test database has no batch");

          return await g.d1.batch(statements);
        },
      };

      const attempt = await runTestEffect(racing, startSeason({ member_id: "a" }, { name: "Season 2", seed: "unused", now: "2026-09-18T16:40:00.000Z" }));
      assert.equal(attempt.outcome, "waiting");
      assert.equal(froze, true);
      assert.deepEqual(g.rows("SELECT id, status FROM qm_seasons ORDER BY id"), [{ id: 1, status: "open" }]);
      assert.equal(g.rows("SELECT member_id FROM qm_accounts WHERE season_id <> 1").length, 0);
      assert.deepEqual(g.rows("SELECT id, season_id FROM raids WHERE id IN (201, 202) ORDER BY id"), [{ id: 201, season_id: 1 }, { id: 202, season_id: 1 }]);

      const reread = await g.sync.state(writer.id, "2026-09-18T16:45:00.000Z", { raidId: 201, installId: install, addonVersion: RELEASE });
      assert.equal(reread.package_id, "p201-1");
      assert.equal(reread.season?.id, 1);
      assert.deepEqual(reread.ledgers, frozenState?.ledgers);
      assert.deepEqual(reread.chains, frozenState?.chains);
    } finally {
      g.database.close();
    }
  });

  await t.test("ordinary future raids including frozen non-Legendary raids do not block and move to the new season", async () => {
    const g = await openSeasonalGuild();

    try {
      g.database.exec("DELETE FROM qm_chain_activation");
      assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 1", seed: "seasonal-legendary-7", now: "2026-09-14T00:00:00.000Z" })).outcome, "ok");
      g.database.exec(`INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id)
        VALUES (203, 'Onyx', '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Tier 1', 20, 'planned', 1),
          (204, 'Amber', '2026-09-20T17:00:00Z', '2026-09-20T19:00:00Z', 'Tier 1', 20, 'planned', 1),
          (205, 'Empty', '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Tier 1', 20, 'planned', 1);`);

      const ordinarySnap = await runTestEffect(g.d1, raidSnapshot({ id: 203, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:30:00.000Z"));
      assert.equal(ordinarySnap?.legendary, undefined);
      g.database.prepare("INSERT INTO raid_loot_snapshots (raid_id, taken_at, payload) VALUES (205, '2026-09-18T16:30:00.000Z', ?)").run(JSON.stringify({ legendary: { chains: [] } }));

      assert.equal(await g.qm.pendingSeasonAwards("2026-09-18T16:40:00.000Z"), 0);
      assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 2", seed: "unused", now: "2026-09-18T16:40:00.000Z" })).outcome, "ok");
      assert.deepEqual(
        g.rows("SELECT id, season_id FROM raids WHERE id IN (203, 204, 205) ORDER BY id"),
        [{ id: 203, season_id: 2 }, { id: 204, season_id: 2 }, { id: 205, season_id: 2 }],
      );
    } finally {
      g.database.close();
    }
  });

  await t.test("unfrozen, optional, and cancelled future active Legendary raids do not block rollover", async () => {
    const g = await openSeasonalGuild();

    try {
      assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 1", seed: "seasonal-legendary-7", now: "2026-09-14T00:00:00.000Z" })).outcome, "ok");
      g.database.exec(`INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, is_optional, season_id)
        VALUES (206, 'Unfrozen', '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Tier 1', 20, 'planned', 0, 1),
          (207, 'Optional', '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Tier 1', 20, 'planned', 1, 1),
          (208, 'Cancelled', '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Tier 1', 20, 'cancelled', 0, 1);`);

      assert.ok((await runTestEffect(g.d1, raidSnapshot({ id: 207, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:30:00.000Z")))?.legendary?.chains.length);
      assert.ok((await runTestEffect(g.d1, raidSnapshot({ id: 208, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:30:00.000Z")))?.legendary?.chains.length);

      assert.equal(await g.qm.pendingSeasonAwards("2026-09-18T16:40:00.000Z"), 0);
      assert.equal((await g.qm.startSeason({ member_id: "a" }, { name: "Season 2", seed: "unused", now: "2026-09-18T16:40:00.000Z" })).outcome, "ok");
      assert.deepEqual(
        g.rows("SELECT id, season_id FROM raids WHERE id IN (206, 207, 208) ORDER BY id"),
        [{ id: 206, season_id: 2 }, { id: 207, season_id: 2 }, { id: 208, season_id: 2 }],
      );
    } finally {
      g.database.close();
    }
  });
});

test("Migration 166 preserves stored versions, keys, constraints, and triggers while limiting immediate effect to Taldramir v1", async () => {
  const migrationsDirectory = fileURLToPath(new URL("../../../../packages/core/migrations/", import.meta.url));
  const files = readdirSync(migrationsDirectory).filter(file => file.endsWith(".sql")).sort();
  const target = "166_taldramir_immediate_first_publish.sql";
  const split = files.indexOf(target);
  assert.ok(split > 0, `expected ${target} in packages/core/migrations`);

  const beforeFiles = files.slice(0, split);
  const migration166 = readFileSync(join(migrationsDirectory, target), "utf8");

  const versionInsert = `INSERT INTO qm_chain_versions
    (chain_id, version, active, classes, roles, components, by, reason, at, effective_at, request_key, announcement)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

  const seedParents = (db: DatabaseSync) => {
    db.exec(`PRAGMA foreign_keys = ON;
      INSERT INTO members (id, display_name, rank, duties, joined_at)
        VALUES ('gm', 'gm', 'gm', '[]', '2026-01-01T00:00:00Z'),
               ('officer', 'officer', 'officer', '["loot"]', '2026-01-01T00:00:00Z');
      INSERT INTO qm_chains (id, slug, name, precursor_id)
        VALUES (2, 'emberfang', 'Emberfang', 266200);`);
  };

  const upgraded = new DatabaseSync(":memory:");

  try {
    upgraded.exec("PRAGMA foreign_keys = ON");

    for (const file of beforeFiles) upgraded.exec(readFileSync(join(migrationsDirectory, file), "utf8"));
    seedParents(upgraded);

    assert.throws(
      () => upgraded.prepare(versionInsert).run(1, 1, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Too early", "2026-09-10T00:00:00.000Z", "2026-09-10T00:00:00.000Z", null, null),
      /CHECK constraint failed/u,
      "schema before migration 166 rejects immediate Taldramir v1",
    );

    const existing = [
      {
        chain_id: 1, version: 1, active: 1, classes: '["WARRIOR"]', roles: '["dps"]',
        components: '[{"item_id":266152,"quantity":1}]', by: "gm", reason: "Legacy v1",
        at: "2026-09-10T00:00:00.000Z", effective_at: "2026-09-13T00:00:00.000Z",
        request_key: "pre-tald-1", announcement: "Saved v1 notice",
      },
      {
        chain_id: 1, version: 2, active: 0, classes: '["WARRIOR"]', roles: '["dps"]',
        components: "[]", by: "officer", reason: "Legacy retire",
        at: "2026-09-14T00:00:00.000Z", effective_at: "2026-09-17T00:00:00.000Z",
        request_key: null, announcement: null,
      },
      {
        chain_id: 2, version: 1, active: 1, classes: '["MAGE"]', roles: '["dps"]',
        components: "[]", by: "gm", reason: "Legacy emberfang",
        at: "2026-09-11T12:30:00.000Z", effective_at: "2026-09-14T12:30:00.000Z",
        request_key: "pre-ember-1", announcement: "Saved ember notice",
      },
      {
        chain_id: 2, version: 2, active: 0, classes: '["MAGE"]', roles: '["dps"]',
        components: "[]", by: "gm", reason: "Legacy timestamp",
        at: "unparseable", effective_at: "unparseable",
        request_key: null, announcement: null,
      },
    ] as const;

    const put = upgraded.prepare(versionInsert);

    for (const row of existing) {
      put.run(row.chain_id, row.version, row.active, row.classes, row.roles, row.components, row.by, row.reason, row.at, row.effective_at, row.request_key, row.announcement);
    }

    upgraded.exec(migration166);
    assert.deepEqual(upgraded.prepare("PRAGMA foreign_key_check").all(), [], "foreign keys stay valid after rebuild");

    const stored = upgraded.prepare("SELECT * FROM qm_chain_versions ORDER BY chain_id, version").all().map(row => ({ ...row }));
    assert.deepEqual(stored, existing, "migration 166 preserves every stored row and original timestamp");

    const triggers = upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'qm_chain_versions' ORDER BY name")
      .all().map(row => String(row["name"]));

    assert.deepEqual(triggers, ["chain_version_delete", "chain_version_insert_effective", "chain_version_update"]);
    assert.equal(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE name = 'qm_chain_versions_new'").get(), undefined);

    assert.throws(() => upgraded.exec("UPDATE qm_chain_versions SET reason = 'Edited' WHERE chain_id = 1 AND version = 1"), /Legendary versions are append-only/u);
    assert.throws(() => upgraded.exec("DELETE FROM qm_chain_versions WHERE chain_id = 1 AND version = 1"), /Legendary versions are append-only/u);

    assert.throws(() => put.run(1, 1, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Dup PK", "2026-09-10T00:00:00.000Z", "2026-09-13T00:00:00.000Z", "k-dup-pk", "msg"), /UNIQUE constraint failed/u);
    assert.throws(() => put.run(1, 3, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Dup key", "2026-09-10T00:00:00.000Z", "2026-09-13T00:00:00.000Z", "pre-tald-1", "msg"), /UNIQUE constraint failed/u);
    assert.throws(() => put.run(1, 3, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "No msg", "2026-09-10T00:00:00.000Z", "2026-09-13T00:00:00.000Z", "k-no-msg", null), /CHECK constraint failed/u);
    assert.throws(() => put.run(1, 3, 1, "not-json", '["dps"]', "[]", "gm", "Bad json", "2026-09-10T00:00:00.000Z", "2026-09-13T00:00:00.000Z", null, null), /CHECK constraint failed/u);
    assert.throws(() => put.run(1, 3, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "   ", "2026-09-10T00:00:00.000Z", "2026-09-13T00:00:00.000Z", null, null), /CHECK constraint failed/u);
    assert.throws(() => put.run(1, 0, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Zero ver", "2026-09-10T00:00:00.000Z", "2026-09-13T00:00:00.000Z", null, null), /CHECK constraint failed/u);
    assert.throws(() => put.run(1, 3, 2, '["WARRIOR"]', '["dps"]', "[]", "gm", "Bad active", "2026-09-10T00:00:00.000Z", "2026-09-13T00:00:00.000Z", null, null), /CHECK constraint failed/u);
    assert.throws(() => put.run(99, 1, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Bad chain", "2026-09-10T00:00:00.000Z", "2026-09-13T00:00:00.000Z", null, null), /FOREIGN KEY constraint failed/u);
    assert.throws(() => put.run(1, 3, 1, '["WARRIOR"]', '["dps"]', "[]", "nobody", "Bad actor", "2026-09-10T00:00:00.000Z", "2026-09-13T00:00:00.000Z", null, null), /FOREIGN KEY constraint failed/u);

    const legacyRetry = upgraded.prepare(`INSERT INTO qm_chain_versions
      (chain_id, version, active, classes, roles, components, by, reason, at, effective_at, request_key, announcement)
      VALUES (1, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'gm', 'Race', '2026-09-10T00:00:00.000Z', '2026-09-10T00:00:00.000Z', 'race-key', 'msg')
      ON CONFLICT DO NOTHING`).run();

    assert.equal(legacyRetry.changes, 0, "ON CONFLICT DO NOTHING ignores a duplicate v1 insert even when later versions exist");

    const legacyReceipt = await runTestEffect(new SqliteD1(upgraded), runLegendaryOfficerAction(undefined, { memberId: "gm", now: "2026-09-18T00:00:00.000Z", key: "pre-tald-1" }, "taldramir", { action: "publish", reason: "Retry", classes: ["WARRIOR"], roles: ["dps"], components: [] }));

    assert.equal("post" in legacyReceipt && legacyReceipt.post, "Saved v1 notice");
    assert.match(legacyReceipt.text, new RegExp(`Its notice period ends at <t:${Math.floor(Date.parse("2026-09-13T00:00:00.000Z") / 1000)}:F>\\.$`, "u"));
  } finally {
    upgraded.close();
  }

  const fresh = openMigratedDatabase().database;

  try {
    seedParents(fresh);
    const put = fresh.prepare(versionInsert);
    const at = "2026-09-18T16:00:00.000Z";
    const notice = "2026-09-21T16:00:00.000Z";

    assert.throws(() => put.run(1, 1, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Backdated 1s", at, "2026-09-18T15:59:59.000Z", null, null), /CHECK constraint failed/u);
    assert.throws(() => put.run(1, 1, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Backdated subsec", "2026-09-18T16:00:00.900Z", "2026-09-18T16:00:00.100Z", null, null), /CHECK constraint failed/u);
    assert.throws(() => put.run(1, 1, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Partial notice", at, "2026-09-18T17:00:00.000Z", null, null), /CHECK constraint failed/u);
    assert.throws(() => put.run(1, 1, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Invalid time", "not-a-date", "not-a-date", null, null), /Only the first active Taldramir/u);
    assert.throws(() => put.run(1, 1, 0, '["WARRIOR"]', '["dps"]', "[]", "gm", "Inactive v1", at, at, null, null), /CHECK constraint failed/u);
    assert.throws(() => put.run(2, 1, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Other chain immediate", at, at, null, null), /Only the first active Taldramir version/u);
    assert.equal(Number(fresh.prepare("SELECT COUNT(*) AS n FROM qm_chain_versions").get()?.["n"]), 0);

    fresh.exec("BEGIN");

    try {
      put.run(1, 2, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Out of order v2", at, notice, null, null);
      assert.throws(() => put.run(1, 1, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Late v1 immediate", at, at, null, null), /Only the first active Taldramir version/u);
    } finally {
      fresh.exec("ROLLBACK");
    }

    fresh.exec("BEGIN");
    put.run(1, 1, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Legacy 72h v1", at, notice, null, null);
    assert.equal(Number(fresh.prepare("SELECT COUNT(*) AS n FROM qm_chain_versions").get()?.["n"]), 1);
    fresh.exec("ROLLBACK");

    put.run(1, 1, 1, '["WARRIOR"]', '["dps"]', "[]", "gm", "Immediate v1", at, at, "pub-1", "Immediate post");
    assert.throws(() => put.run(1, 2, 1, '["DRUID"]', '["healer"]', "[]", "gm", "Immediate change", at, at, null, null), /CHECK constraint failed/u);
    assert.throws(() => put.run(1, 2, 0, '["WARRIOR"]', '["dps"]', "[]", "gm", "Immediate retire", at, at, null, null), /CHECK constraint failed/u);
    put.run(1, 2, 1, '["DRUID"]', '["healer"]', "[]", "gm", "Change after 72h", at, notice, null, null);
    put.run(1, 3, 0, '["DRUID"]', '["healer"]', "[]", "gm", "Retire after 72h", at, notice, null, null);
    put.run(2, 1, 1, '["MAGE"]', '["dps"]', "[]", "gm", "Emberfang after 72h", at, notice, null, null);
  } finally {
    fresh.close();
  }
});

test("Only the first active Taldramir publication takes effect immediately while activation, cutoffs, retries, frozen snapshots, and 72h notice stay enforced", async () => {
  const f = await openFixture();

  try {
    const publishAt = "2026-09-18T16:00:00.000Z";
    const publishNoMs = "2026-09-18T16:00:00Z";
    const publishEpoch = Math.floor(Date.parse(publishAt) / 1000);
    const activateAt = "2026-09-18T17:00:00.000Z";
    const changeAt = "2026-09-18T17:01:00.000Z";
    const changeEffective = "2026-09-21T17:01:00.000Z";
    const retireAt = "2026-09-18T17:02:00.000Z";
    const retireEffective = "2026-09-21T17:02:00.000Z";
    const emberEffective = "2026-09-21T16:00:00.000Z";
    const checks = { F1: "Trade", F2: "Group", F3: "Lockout", F4: "Candidates" };

    f.database.exec(`UPDATE qm_chain_member_history SET at = '2026-09-01T00:00:00.000Z';
      UPDATE qm_chain_character_history SET at = '2026-09-01T00:00:00.000Z';
      INSERT INTO qm_chains (id, slug, name, precursor_id) VALUES (2, 'emberfang', 'Emberfang', 266200);
      INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at)
        VALUES (1, 'm1', 'opt_in', 'member', 'm1', '2026-09-18T15:00:00.000Z'),
               (2, 'm1', 'opt_in', 'member', 'm1', '2026-09-18T15:00:00.000Z');
      INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id) VALUES
        (10, 'PrePublish', '2026-09-18T16:00:00.000Z', '2026-09-18T18:00:00.000Z', 'Synthetic', 40, 'planned', 1),
        (11, 'PreActivate', '2026-09-18T17:00:00.000Z', '2026-09-18T19:00:00.000Z', 'Synthetic', 40, 'planned', 1),
        (12, 'AtActivate', '2026-09-18T17:30:00.000Z', '2026-09-18T19:30:00.000Z', 'Synthetic', 40, 'planned', 1),
        (13, 'SameNight', '2026-09-18T18:00:00.000Z', '2026-09-18T20:00:00.000Z', 'Synthetic', 40, 'planned', 1),
        (14, 'BeforeEmber', '2026-09-21T16:29:59.000Z', '2026-09-21T18:30:00.000Z', 'Synthetic', 40, 'planned', 1),
        (15, 'AtEmber', '2026-09-21T16:30:00.000Z', '2026-09-21T18:30:00.000Z', 'Synthetic', 40, 'planned', 1),
        (16, 'BeforeChange', '2026-09-21T17:30:59.000Z', '2026-09-21T19:30:00.000Z', 'Synthetic', 40, 'planned', 1),
        (17, 'AtChange', '2026-09-21T17:31:00.000Z', '2026-09-21T19:30:00.000Z', 'Synthetic', 40, 'planned', 1),
        (18, 'BeforeRetire', '2026-09-21T17:31:59.000Z', '2026-09-21T19:30:00.000Z', 'Synthetic', 40, 'planned', 1),
        (19, 'AtRetire', '2026-09-21T17:32:00.000Z', '2026-09-21T19:30:00.000Z', 'Synthetic', 40, 'planned', 1);`);

    assert.equal((await runTestEffect(f.d1, raidSnapshot({ id: 10, startsAt: "2026-09-18T16:00:00.000Z" }, "2026-09-18T15:30:00.000Z")))?.legendary, undefined);

    const published = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: publishAt, key: "pub-tald-1" }, "taldramir", {
      action: "publish", reason: "Tonight launch", classes: ["WARRIOR"], roles: ["dps"], components: [],
    }));

    assert.ok("post" in published && published.post.includes(`<t:${publishEpoch}:F>`));
    assert.deepEqual(
      f.rows("SELECT version, active, at, effective_at FROM qm_chain_versions WHERE chain_id = 1"),
      [{ version: 1, active: 1, at: publishAt, effective_at: publishAt }],
    );
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_activation"), 0, "publish does not activate the chain");

    f.database.exec("UPDATE members SET left_at = '2026-09-18T16:01:00.000Z' WHERE id = 'm2'");

    const retryPublish = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: "2026-09-18T16:05:00.000Z", key: "pub-tald-1" }, "taldramir", {
      action: "publish", reason: "Different reason", classes: ["MAGE"], roles: ["dps"], components: [],
    }));

    assert.equal("post" in retryPublish && retryPublish.post, "post" in published ? published.post : undefined);
    assert.match(retryPublish.text, new RegExp(`It takes effect at <t:${publishEpoch}:F>\\.$`, "u"));
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_versions WHERE chain_id = 1"), 1);

    const secondPublish = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: "2026-09-18T16:06:00.000Z", key: "pub-tald-dup" }, "taldramir", {
      action: "publish", reason: "Second publish", classes: ["MAGE"], roles: ["dps"], components: [],
    }));

    assert.match(secondPublish.text, /already has a version/u);

    const beforeStatus = await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", now: "2026-09-18T15:59:59.999Z", key: "st-before" }, "taldramir", { action: "status" }));
    const atStatus = await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", now: publishAt, key: "st-at" }, "taldramir", { action: "status" }));
    assert.equal("status" in beforeStatus && beforeStatus.status.eligible, false);
    assert.equal("status" in atStatus && atStatus.status.eligible, true);

    const [officerDevice, standinDevice] = await Promise.all([
      f.device("officer", "2026-09-18T16:07:00.000Z"),
      f.device("standin", "2026-09-18T16:07:30.000Z"),
    ]);

    const insertInstall = f.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES (?, ?, ?)");
    insertInstall.run(INSTALL_ONE, officerDevice.id, publishAt);
    insertInstall.run(INSTALL_TWO, standinDevice.id, publishAt);
    f.database.prepare("INSERT INTO qm_chain_installs (install_id, addon_version) VALUES (?, '0.14.15')").run(INSTALL_ONE);
    assert.match((await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: "2026-09-18T16:09:00.000Z", key: "act-no-notice" }, "taldramir", { action: "activate", checks }))).text, /wait for the notice/u);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_activation"), 0);

    assert.equal((await runTestEffect(f.d1, raidSnapshot({ id: 11, startsAt: "2026-09-18T17:00:00.000Z" }, "2026-09-18T16:30:00.000Z")))?.legendary, undefined);

    const insertDoneJob = f.database.prepare(`INSERT INTO jobs (id, job_key, kind, payload, state, result_ref, created_at, updated_at)
      VALUES (?, ?, 'notice', '{}', 'done', 'ok', ?, ?)`);

    for (const id of ["legendary:activation-notice:1:standings", "legendary:activation-dm:1:m1", "legendary:activation-notice:2:standings", "legendary:activation-dm:2:m1"]) {
      insertDoneJob.run(id, id, publishAt, publishAt);
    }

    assert.match((await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: activateAt, key: "act-tald" }, "taldramir", { action: "activate", checks }))).text, /recorded the start checks/u);
    assert.deepEqual(f.rows("SELECT install_id, addon_version FROM qm_chain_installs ORDER BY install_id"), [{ install_id: INSTALL_ONE, addon_version: "0.14.15" }]);

    const emberPublished = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: publishAt, key: "pub-ember-1" }, "emberfang", {
      action: "publish", reason: "Other chain launch", classes: ["WARRIOR"], roles: ["dps"], components: [],
    }));

    assert.ok("post" in emberPublished && emberPublished.post);
    assert.deepEqual(
      f.rows("SELECT version, active, at, effective_at FROM qm_chain_versions WHERE chain_id = 2"),
      [{ version: 1, active: 1, at: publishAt, effective_at: emberEffective }],
    );
    assert.match((await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: activateAt, key: "act-ember" }, "emberfang", { action: "activate", checks }))).text, /recorded the start checks/u);

    const changed = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: changeAt, key: "chg-tald-2" }, "taldramir", {
      action: "change", reason: "Switch to mage", classes: ["MAGE"], roles: ["dps"], components: [],
    }));

    assert.ok("post" in changed && changed.post);

    const retryChange = await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: retireAt, key: "chg-tald-2" }, "taldramir", {
      action: "change", reason: "Switch to mage", classes: ["MAGE"], roles: ["dps"], components: [],
    }));

    assert.equal("post" in retryChange && retryChange.post, "post" in changed ? changed.post : undefined);
    assert.match(retryChange.text, new RegExp(`Its notice period ends at <t:${Math.floor(Date.parse(changeEffective) / 1000)}:F>\\.$`, "u"));

    await runTestEffect(f.d1, runLegendaryOfficerAction("standings", { memberId: "gm", now: retireAt, key: "ret-tald-3" }, "taldramir", {
      action: "retire", reason: "End chain",
    }));
    assert.deepEqual(
      f.rows("SELECT version, active, effective_at FROM qm_chain_versions WHERE chain_id = 1 ORDER BY version"),
      [
        { version: 1, active: 1, effective_at: publishAt },
        { version: 2, active: 1, effective_at: changeEffective },
        { version: 3, active: 0, effective_at: retireEffective },
      ],
    );

    const chainsAt = async (id: number, startsAt: string, now: string) =>
      (await runTestEffect(f.d1, raidSnapshot({ id, startsAt }, now)))?.legendary?.chains.map(chain => ({ id: chain.id, version: chain.version, classes: chain.classes })) ?? [];

    assert.deepEqual(await chainsAt(10, "2026-09-18T16:00:00.000Z", "2026-09-18T18:00:00.000Z"), [], "pre-publish frozen raid stays empty");
    assert.deepEqual(await chainsAt(11, "2026-09-18T17:00:00.000Z", "2026-09-18T18:00:00.000Z"), [], "pre-activation frozen raid stays empty");
    assert.deepEqual(await chainsAt(12, "2026-09-18T17:30:00.000Z", "2026-09-18T17:00:00.000Z"), [], "activation at exact cutoff does not include chain");
    assert.deepEqual(await chainsAt(13, "2026-09-18T18:00:00.000Z", "2026-09-18T17:30:00.000Z"), [{ id: 1, version: 1, classes: ["WARRIOR"] }], "same-night raid gets Taldramir v1 only");

    const beforeEmber = await chainsAt(14, "2026-09-21T16:29:59.000Z", "2026-09-21T16:00:00.000Z");
    assert.deepEqual(beforeEmber, [{ id: 1, version: 1, classes: ["WARRIOR"] }], "other chain waits full 72h");
    const atEmber = await chainsAt(15, "2026-09-21T16:30:00.000Z", "2026-09-21T16:00:00.000Z");
    assert.deepEqual(atEmber, [{ id: 1, version: 1, classes: ["WARRIOR"] }, { id: 2, version: 1, classes: ["WARRIOR"] }], "other chain starts at 72h");

    assert.deepEqual(await chainsAt(16, "2026-09-21T17:30:59.000Z", "2026-09-21T17:01:00.000Z"), [{ id: 1, version: 1, classes: ["WARRIOR"] }, { id: 2, version: 1, classes: ["WARRIOR"] }]);
    assert.deepEqual(await chainsAt(17, "2026-09-21T17:31:00.000Z", "2026-09-21T17:01:00.000Z"), [{ id: 1, version: 2, classes: ["MAGE"] }, { id: 2, version: 1, classes: ["WARRIOR"] }]);
    assert.deepEqual(await chainsAt(18, "2026-09-21T17:31:59.000Z", "2026-09-21T17:02:00.000Z"), [{ id: 1, version: 2, classes: ["MAGE"] }, { id: 2, version: 1, classes: ["WARRIOR"] }]);
    assert.deepEqual(await chainsAt(19, "2026-09-21T17:32:00.000Z", "2026-09-21T17:02:00.000Z"), [{ id: 2, version: 1, classes: ["WARRIOR"] }]);
    assert.deepEqual(await chainsAt(13, "2026-09-18T18:00:00.000Z", "2026-09-21T18:00:00.000Z"), [{ id: 1, version: 1, classes: ["WARRIOR"] }], "frozen same-night raid retains v1");

    const noMsFixture = await openFixture();

    try {
      await runTestEffect(noMsFixture.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", now: publishNoMs, key: "pub-no-ms" }, "taldramir", {
        action: "publish", reason: "Second-precision timestamp", classes: ["WARRIOR"], roles: ["dps"], components: [],
      }));
      assert.deepEqual(
        noMsFixture.rows("SELECT at, effective_at FROM qm_chain_versions WHERE chain_id = 1"),
        [{ at: publishNoMs, effective_at: publishNoMs }],
      );
    } finally {
      noMsFixture.database.close();
    }
  } finally {
    f.database.close();
  }
});

function beforeEventInsert(base: D1Database, mutate: () => void): D1Database {
  let fired = false;

  return interceptDatabase(base, {
    onPrepare(query) {
      if (!fired && query.includes("INSERT INTO qm_chain_events")) {
        fired = true;
        mutate();
      }
    },
  });
}

async function expectDeniedInsert(
  f: Awaited<ReturnType<typeof openFixture>>,
  mutate: () => void,
  action: ReturnType<typeof runLegendaryMemberAction> | ReturnType<typeof runLegendaryOfficerAction>,
  kind: string,
) {
  try {
    const denied = await runTestEffect(beforeEventInsert(f.d1, mutate), action);

    assert.equal(denied.text, "I couldn't save that.");
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = ?").get(kind)?.["n"], 0);
  } finally {
    f.database.close();
  }
}

function withoutBatch(base: D1Database): D1Database {
  return { prepare: query => base.prepare(query) };
}

test("Guarded Legendary actions reject denied writes, state changes, and key collisions without false success", async t => {
  const unresolvedFixture = async () => {
    const state = await guild();
    await state.f.data.state(state.onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
    const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
    await state.f.data.storeEvents(state.onyx, INSTALL_ONE, run.rows.slice(0, -1), UPLOAD);

    return { ...state, run };
  };

  const wrongReceiptFixture = async () => {
    const state = await guild();
    await state.f.data.state(state.onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
    const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
    const rows = run.rows.map(row => row["kind"] === "given" ? { ...row, to: NAMES.m2 } : row);
    await state.f.data.storeEvents(state.onyx, INSTALL_ONE, rows, UPLOAD);

    return { ...state, run };
  };

  const transferFixture = async () => {
    const state = await wrongReceiptFixture();
    await runTestEffect(state.f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "seed-transfer", now: UPLOAD }, "taldramir", { action: "transfer", copy: state.run.key, reason: "Synthetic wrong receipt" }));
    const transferId = decodePositiveInt(state.f.rows("SELECT id FROM qm_chain_events WHERE kind = 'corrective_transfer'")[0]?.["id"]);

    return { ...state, transferId };
  };

  await t.test("confirm_transfer denies departed member and held raid, succeeds for active giver", async () => {
    for (const mutate of [
      (db: DatabaseSync) => { db.prepare("UPDATE members SET left_at = ? WHERE id = 'm2'").run(AFTER_DEADLINE); },
      (db: DatabaseSync) => { db.prepare("UPDATE raids SET held_until = ? WHERE id = 1").run("2026-09-20T00:00:00.000Z"); },
    ]) {
      const { f, transferId } = await transferFixture();

      await expectDeniedInsert(f, () => mutate(f.database),
        runLegendaryMemberAction({ memberId: "m2", key: "ct-denied", now: AFTER_DEADLINE }, "taldramir", { action: "confirm_transfer", record: transferId }), "transfer_giver");
    }

    const { f, transferId } = await transferFixture();

    try {

      const ok = await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m2", key: "ct-ok", now: AFTER_DEADLINE }, "taldramir", { action: "confirm_transfer", record: transferId }));

      const replay = await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m2", key: "ct-ok", now: NEXT }, "taldramir", { action: "confirm_transfer", record: transferId }));

      assert.equal(ok.text, "I saved your confirmation.");
      assert.equal(replay.text, "I saved your confirmation.");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'transfer_giver'"), 1);
    } finally {
      f.database.close();
    }
  });

  await t.test("member non_receipt denies departed member and changed winner, succeeds for active winner", async () => {
    for (const mutate of [
      (db: DatabaseSync) => { db.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(AFTER_DEADLINE); },
      (db: DatabaseSync, key: string) => { db.prepare("UPDATE qm_chain_copies SET decision = json_set(decision, '$.winner', 'm2') WHERE copy_key = ?").run(key); },
    ]) {
      const { f, run } = await unresolvedFixture();

      await expectDeniedInsert(f, () => mutate(f.database, run.key),
        runLegendaryMemberAction({ memberId: "m1", key: "mnr-denied", now: AFTER_DEADLINE }, "taldramir", { action: "non_receipt", copy: run.key }), "member_non_receipt");
    }

    const { f, run } = await unresolvedFixture();

    try {

      const ok = await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "mnr-ok", now: AFTER_DEADLINE }, "taldramir", { action: "non_receipt", copy: run.key }));

      assert.equal(ok.text, "I saved your report. An officer needs to confirm it after the evidence deadline.");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'member_non_receipt'"), 1);
    } finally {
      f.database.close();
    }
  });

  await t.test("member bare declare and copy declare deny departed member and changed winner without mutating incidents", async () => {
    const { f } = await guild();

    try {
      f.database.prepare(`INSERT INTO qm_chain_incidents (incident_key, raid_id, copy_key, kind, evidence, projected)
        VALUES ('synthetic-dup', NULL, '2:Synthetic:266151:1', 'duplicate_holder', 'm1', 1)`).run();

      const actionsDb: D1Database = beforeEventInsert(f.d1, () => {
        f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(AFTER_DEADLINE);
      });

      const denied = await runTestEffect(actionsDb, runLegendaryMemberAction({ memberId: "m1", key: "decl-bare-denied", now: AFTER_DEADLINE }, "taldramir", { action: "declare" }));

      assert.equal(denied.text, "I couldn't save that.");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder'"), 0);
      assert.deepEqual(f.rows("SELECT superseded_at FROM qm_chain_incidents WHERE incident_key = 'synthetic-dup'"), [{ superseded_at: null }]);
    } finally {
      f.database.close();
    }

    for (const mutate of [
      (db: DatabaseSync) => { db.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(AFTER_DEADLINE); },
      (db: DatabaseSync, key: string) => { db.prepare("UPDATE qm_chain_copies SET decision = json_set(decision, '$.winner', 'm2') WHERE copy_key = ?").run(key); },
    ]) {
      const { f: copyDb, run } = await unresolvedFixture();

      await expectDeniedInsert(copyDb, () => mutate(copyDb.database, run.key),
        runLegendaryMemberAction({ memberId: "m1", key: "decl-copy-denied", now: AFTER_DEADLINE }, "taldramir", { action: "declare", copy: run.key }), "member_receipt");
    }

    const { f: okDb, run: okRun } = await unresolvedFixture();

    try {

      const okCopy = await runTestEffect(okDb.d1, runLegendaryMemberAction({ memberId: "m1", key: "decl-copy-ok", now: AFTER_DEADLINE }, "taldramir", { action: "declare", copy: okRun.key }));

      const replayCopy = await runTestEffect(okDb.d1, runLegendaryMemberAction({ memberId: "m1", key: "decl-copy-ok", now: NEXT }, "taldramir", { action: "declare", copy: okRun.key }));

      const okBare = await runTestEffect(okDb.d1, runLegendaryMemberAction({ memberId: "m2", key: "decl-bare-ok", now: AFTER_DEADLINE }, "taldramir", { action: "declare" }));

      const replayBare = await runTestEffect(okDb.d1, runLegendaryMemberAction({ memberId: "m2", key: "decl-bare-ok", now: NEXT }, "taldramir", { action: "declare" }));

      assert.equal(okCopy.text, "I recorded that you have the Bough.");
      assert.equal(replayCopy.text, "I recorded that you have the Bough.");
      assert.equal(okBare.text, "I recorded that you have the Bough.");
      assert.equal(replayBare.text, "I recorded that you have the Bough.");
      assert.equal(okDb.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'member_receipt'"), 1);
      assert.equal(okDb.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE member_id = 'm2' AND kind = 'holder'"), 1);
    } finally {
      okDb.database.close();
    }
  });

  await t.test("officer non_receipt denies revoked officer, departed winner, and resolved copy, succeeds when valid", async () => {
    for (const mutate of [
      (db: DatabaseSync) => { db.prepare("UPDATE members SET duties = '[]' WHERE id = 'officer'").run(); },
      (db: DatabaseSync) => { db.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(AFTER_DEADLINE); },
      (db: DatabaseSync, key: string) => { db.prepare("UPDATE qm_chain_copies SET decision = json_set(decision, '$.unresolved', json('false')) WHERE copy_key = ?").run(key); },
    ]) {
      const { f, run } = await unresolvedFixture();

      try {
        await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "m-nr", now: AFTER_DEADLINE }, "taldramir", { action: "non_receipt", copy: run.key }));
        const actionsDb: D1Database = beforeEventInsert(f.d1, () => mutate(f.database, run.key));

        const denied = await runTestEffect(actionsDb, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "onr-denied", now: AFTER_DEADLINE }, "taldramir", { action: "non_receipt", copy: run.key, reason: "Synthetic lost copy" }));

        assert.equal(denied.text, "I couldn't save that.");
        assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'non_receipt'"), 0);
      } finally {
        f.database.close();
      }
    }

    const { f, run } = await unresolvedFixture();

    try {
      await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "m-nr-ok", now: AFTER_DEADLINE }, "taldramir", { action: "non_receipt", copy: run.key }));

      const ok = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "onr-ok", now: AFTER_DEADLINE }, "taldramir", { action: "non_receipt", copy: run.key, reason: "Synthetic lost copy" }));

      assert.equal(ok.text, "I recorded that the member didn't receive the Bough.");
      assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.state, "non_receipt");
    } finally {
      f.database.close();
    }
  });

  await t.test("a lost writer retry completes an interrupted report with one saved fact", async t => {
    const { f } = await unresolvedFixture();

    t.after(() => f.database.close());

    const report = (now: string) => runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-replay", now }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" }));

    const count = () => f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'writer_lost'");

    f.database.exec(`CREATE TRIGGER abort_report_update BEFORE UPDATE ON qm_chain_reports
      BEGIN SELECT RAISE(ABORT, 'Synthetic replay failure'); END`);
    await assert.rejects(() => report(AFTER_DEADLINE), /Synthetic replay failure/u);
    assert.equal(count(), 1);
    f.database.exec("DROP TRIGGER abort_report_update");

    assert.equal((await report(NEXT)).text, "I recorded the lost writer. The raid report still shows the gap.");
    assert.equal(count(), 1);
    const row = f.rows("SELECT state, gaps FROM qm_chain_reports WHERE raid_id = 1")[0];

    assert.equal(row?.["state"], "reported_with_gap");
    assert.deepEqual(decodeReportGaps(JSON.parse(String(row?.["gaps"]))),
      [{ installId: INSTALL_ONE, lost: true }]);
  });

  await t.test("officer writer_lost denies revoked officer and closed gap, succeeds when open", async () => {
    for (const mutate of [
      (db: DatabaseSync) => { db.prepare("UPDATE members SET duties = '[]' WHERE id = 'officer'").run(); },
      (db: DatabaseSync) => { db.prepare("UPDATE qm_chain_reports SET gaps = '[]' WHERE raid_id = 1").run(); },
    ]) {
      const { f } = await unresolvedFixture();

      await expectDeniedInsert(f, () => mutate(f.database),
        runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-denied", now: AFTER_DEADLINE }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" }), "writer_lost");
    }

    const { f } = await unresolvedFixture();

    try {

      const ok = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-ok", now: AFTER_DEADLINE }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" }));

      assert.equal(ok.text, "I recorded the lost writer. The raid report still shows the gap.");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'writer_lost'"), 1);

      const reportRow = f.rows("SELECT state, gaps FROM qm_chain_reports WHERE raid_id = 1")[0];
      assert.equal(reportRow?.["state"], "reported_with_gap");
      const gaps = decodeReportGaps(JSON.parse(String(reportRow?.["gaps"])));
      assert.deepEqual(gaps, [{ installId: INSTALL_ONE, lost: true }]);

      const retry = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-ok", now: NEXT }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" }));

      assert.equal(retry.text, "I recorded the lost writer. The raid report still shows the gap.");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'writer_lost'"), 1);

      const otherKey = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-other", now: NEXT }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" }));

      const otherReason = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-ok", now: NEXT }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Different reason" }));

      const otherInstall = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-ok", now: NEXT }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_TWO, reason: "Synthetic lost PC" }));

      const otherRaid = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-ok", now: NEXT }, "taldramir", { action: "writer_lost", raidId: 2, installId: INSTALL_ONE, reason: "Synthetic lost PC" }));

      const otherActor = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "wl-ok", now: NEXT }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" }));

      const beforeDeadline = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-ok", now: UPLOAD }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" }));

      for (const refused of [otherKey, otherReason, otherInstall, otherRaid, otherActor, beforeDeadline]) {
        assert.equal(refused.text, "That writer has no open gap after the evidence deadline.");
      }

      const noBatchDb: D1Database = withoutBatch(f.d1);

      assert.equal((await runTestEffect(noBatchDb, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-no-batch", now: NEXT }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" }))).text,
      "That writer has no open gap after the evidence deadline.");
      await assert.rejects(() => runTestEffect(noBatchDb, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-ok", now: NEXT }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" })), /batch/iu);

      const revokedDuringRetryDb: D1Database = beforeEventInsert(f.d1, () => {
        f.database.prepare("UPDATE members SET duties = '[]' WHERE id = 'officer'").run();
      });

      assert.equal((await runTestEffect(revokedDuringRetryDb, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-ok", now: NEXT }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" }))).text, "I couldn't save that.");
      assert.equal((await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "wl-ok", now: NEXT }, "taldramir", { action: "writer_lost", raidId: 1, installId: INSTALL_ONE, reason: "Synthetic lost PC" }))).text,
      "The Guild Master or Loot & Gear Officer can do this.");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'writer_lost'"), 1);
    } finally {
      f.database.close();
    }
  });

  await t.test("officer transfer and transfer_impossible deny revoked officer, departed holder, and voided holder", async () => {
    for (const mutate of [
      (db: DatabaseSync) => { db.prepare("UPDATE members SET duties = '[]' WHERE id = 'officer'").run(); },
      (db: DatabaseSync) => { db.prepare("UPDATE members SET left_at = ? WHERE id = 'm2'").run(AFTER_DEADLINE); },
      (db: DatabaseSync, key: string) => {
        db.prepare(`INSERT INTO qm_chain_events (chain_id, member_id, kind, source, voids_id, by, at)
          SELECT 1, member_id, 'holder_void', 'officer', id, 'gm', ? FROM qm_chain_active_holders WHERE copy_key = ?`).run(AFTER_DEADLINE, key);
      },
    ]) {
      const { f, run } = await wrongReceiptFixture();

      await expectDeniedInsert(f, () => mutate(f.database, run.key),
        runLegendaryOfficerAction(undefined, { memberId: "officer", key: "tr-denied", now: AFTER_DEADLINE }, "taldramir", { action: "transfer", copy: run.key, reason: "Synthetic wrong receipt" }), "corrective_transfer");
    }

    for (const mutate of [
      (db: DatabaseSync) => { db.prepare("UPDATE members SET duties = '[]' WHERE id = 'officer'").run(); },
      (db: DatabaseSync) => { db.prepare("UPDATE members SET left_at = ? WHERE id = 'm2'").run(AFTER_DEADLINE); },
    ]) {
      const { f, transferId } = await transferFixture();

      await expectDeniedInsert(f, () => mutate(f.database),
        runLegendaryOfficerAction(undefined, { memberId: "officer", key: "ti-denied", now: AFTER_DEADLINE }, "taldramir", { action: "transfer_impossible", record: transferId, reason: "Trade expired" }), "transfer_impossible");
    }

    const { f, run } = await wrongReceiptFixture();

    try {

      const started = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "tr-ok", now: AFTER_DEADLINE }, "taldramir", { action: "transfer", copy: run.key, reason: "Synthetic wrong receipt" }));

      assert.match(started.text, /confirm transfer #\d+\./u);
      const transferId = decodePositiveInt(f.rows("SELECT id FROM qm_chain_events WHERE kind = 'corrective_transfer'")[0]?.["id"]);

      const impossible = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "ti-ok", now: AFTER_DEADLINE }, "taldramir", { action: "transfer_impossible", record: transferId, reason: "Trade expired" }));

      assert.equal(impossible.text, "I recorded that the transfer was not possible.");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'transfer_impossible'"), 1);
    } finally {
      f.database.close();
    }
  });

  await t.test("save rejects key reuse across actions, reasons, or actors, and rejects replays after eligibility loss", async () => {
    const { f, transferId } = await transferFixture();

    try {
      assert.match((await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m2", key: "shared-key", now: AFTER_DEADLINE }, "taldramir", { action: "join" }))).text, /You're in/u);

      const differentAction = await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m2", key: "shared-key", now: AFTER_DEADLINE }, "taldramir", { action: "confirm_transfer", record: transferId }));

      assert.equal(differentAction.text, "I couldn't save that.");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'transfer_giver'"), 0);

      const differentActorDeclare = await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m3", key: "shared-key", now: AFTER_DEADLINE }, "taldramir", { action: "declare" }));

      assert.equal(differentActorDeclare.text, "I couldn't save that.");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE member_id = 'm3' AND kind = 'holder'"), 0);

      assert.equal((await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "shared-key", now: AFTER_DEADLINE }, "taldramir", { action: "join" }))).text, "I couldn't save that.");

      assert.equal((await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m3", key: "decl-key", now: AFTER_DEADLINE }, "taldramir", { action: "declare" }))).text, "I recorded that you have the Bough.");

      const revokedDeclareReplayDb: D1Database = beforeEventInsert(f.d1, () => {
        f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm3'").run(NEXT);
      });

      assert.equal((await runTestEffect(revokedDeclareReplayDb, runLegendaryMemberAction({ memberId: "m3", key: "decl-key", now: NEXT }, "taldramir", { action: "declare" }))).text, "I couldn't save that.");

      const revokedReplayDb: D1Database = beforeEventInsert(f.d1, () => {
        f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm2'").run(NEXT);
      });

      assert.equal((await runTestEffect(revokedReplayDb, runLegendaryMemberAction({ memberId: "m2", key: "shared-key", now: NEXT }, "taldramir", { action: "join" }))).text, "I couldn't save that.");

      f.database.exec("UPDATE members SET left_at = NULL WHERE id = 'm2'");
      assert.equal((await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "off-key", now: AFTER_DEADLINE }, "taldramir", { action: "transfer_impossible", record: transferId, reason: "First reason" }))).text, "I recorded that the transfer was not possible.");
      assert.equal((await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "off-key", now: AFTER_DEADLINE }, "taldramir", { action: "transfer_impossible", record: transferId, reason: "Second reason" }))).text, "I couldn't save that.");

      f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm2'").run(NEXT);
      assert.equal((await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "off-key", now: NEXT }, "taldramir", { action: "transfer_impossible", record: transferId, reason: "First reason" }))).text, "I recorded that the transfer was not possible.");

      const revokedOfficerReplayDb: D1Database = beforeEventInsert(f.d1, () => {
        f.database.prepare("UPDATE members SET duties = '[]' WHERE id = 'officer'").run();
      });

      assert.equal((await runTestEffect(revokedOfficerReplayDb, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "off-key", now: NEXT }, "taldramir", { action: "transfer_impossible", record: transferId, reason: "First reason" }))).text, "I couldn't save that.");
    } finally {
      f.database.close();
    }
  });

  await t.test("save requires batch for multi-write paths and keeps raidless duplicate-holder updates atomic", async () => {
    const { f, onyx } = await guild();

    try {
      await f.data.state(onyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
      const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: false });
      await f.data.storeEvents(onyx, INSTALL_ONE, run.rows.slice(0, -1), UPLOAD);

      const noBatchDb2: D1Database = withoutBatch(f.d1);
      await assert.rejects(() => runTestEffect(noBatchDb2, runLegendaryMemberAction({ memberId: "m2", key: "nb-declare", now: AFTER_DEADLINE }, "taldramir", { action: "declare" })), /batch/iu);
      await assert.rejects(() => runTestEffect(noBatchDb2, runLegendaryMemberAction({ memberId: "m1", key: "nb-nr", now: AFTER_DEADLINE }, "taldramir", { action: "non_receipt", copy: run.key })), /batch/iu);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE fact_key IN ('command:nb-declare', 'command:nb-nr')"), 0);

      await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m1", key: "m-nr-replay", now: AFTER_DEADLINE }, "taldramir", { action: "non_receipt", copy: run.key }));
      f.database.exec(`CREATE TRIGGER abort_copy_update BEFORE UPDATE ON qm_chain_copies
        BEGIN SELECT RAISE(ABORT, 'Synthetic replay failure'); END`);
      await assert.rejects(() => runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "onr-replay", now: AFTER_DEADLINE }, "taldramir", { action: "non_receipt", copy: run.key, reason: "Synthetic lost copy" })), /Synthetic replay failure/u);
      assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.state, "unresolved");
      f.database.exec("DROP TRIGGER abort_copy_update");
      assert.equal((await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "onr-replay", now: NEXT }, "taldramir", { action: "non_receipt", copy: run.key, reason: "Synthetic lost copy" }))).text, "I recorded that the member didn't receive the Bough.");
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'non_receipt'"), 1);
      assert.equal((await runTestEffect(f.d1, legendaryCopyDecisions(1))).get(run.key)?.state, "non_receipt");
    } finally {
      f.database.close();
    }

    const { f: dupDb, onyx: dupOnyx } = await guild();

    try {
      await dupDb.data.state(dupOnyx.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
      const run = raidEvents({ raidId: 1, installId: INSTALL_ONE, expected: ["m1"], pass: false, delivered: true });
      await dupDb.data.storeEvents(dupOnyx, INSTALL_ONE, run.rows, UPLOAD);

      const raidless = dupDb.database.prepare(`INSERT INTO qm_chain_events
        (chain_id, member_id, kind, source, evidence, copy_key, by, at)
        VALUES (1, 'm1', 'holder', 'member', 'declared', '2:Synthetic:266151:1', 'm1', ?) RETURNING id`).get(UPLOAD);

      const holderId = decodeInt(raidless?.["id"]);
      await runTestEffect(dupDb.d1, replayLegendaryRaid(1, UPLOAD));
      assert.deepEqual(activeIncidentKinds(dupDb), ["duplicate_holder"]);

      await runTestEffect(dupDb.d1, runLegendaryMemberAction({ memberId: "m1", key: "cv-atomic", now: UPLOAD }, "taldramir", { action: "confirm_void", record: holderId }));
      dupDb.database.exec(`CREATE TRIGGER abort_incident_update BEFORE UPDATE ON qm_chain_incidents
        BEGIN SELECT RAISE(ABORT, 'Synthetic incident failure'); END`);
      await assert.rejects(() => runTestEffect(dupDb.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "hv-atomic", now: UPLOAD }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" })), /Synthetic incident failure/u);
      assert.equal(dupDb.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'"), 0);
      assert.deepEqual(activeIncidentKinds(dupDb), ["duplicate_holder"]);

      dupDb.database.exec("DROP TRIGGER abort_incident_update");

      const ok = await runTestEffect(dupDb.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "hv-atomic", now: UPLOAD }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" }));

      assert.match(ok.text, /I corrected holder record/u);
      assert.equal(dupDb.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'"), 1);
      assert.deepEqual(activeIncidentKinds(dupDb), []);

      const okAgain = await runTestEffect(dupDb.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "hv-atomic", now: NEXT }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" }));

      assert.equal(okAgain.text, ok.text);
      assert.equal("post" in okAgain && okAgain.post, ok.text);
      assert.equal(dupDb.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'"), 1);

      const runBatch = dupDb.d1.batch?.bind(dupDb.d1);
      assert.ok(runBatch);

      const badBatchDb: D1Database = {
        prepare: query => dupDb.d1.prepare(query),
        async batch(statements) {
          const results = await runBatch(statements);

          return results.map((result, index) => index === results.length - 1 ? { ...result, success: false } : result);
        },
      };

      await assert.rejects(() => runTestEffect(badBatchDb, runLegendaryMemberAction({ memberId: "m2", key: "bad-batch", now: UPLOAD }, "taldramir", { action: "declare" })), /batch failed/iu);
    } finally {
      dupDb.database.close();
    }
  });

  await t.test("raid-scoped holder_void retries same key to converge replay after failure", async () => {
    const { f } = await wrongReceiptFixture();

    try {
      const holderId = decodePositiveInt(f.rows("SELECT id FROM qm_chain_active_holders WHERE member_id = 'm2' AND raid_id = 1")[0]?.["id"]);
      assert.deepEqual(activeIncidentKinds(f), ["wrong_receipt"]);

      await runTestEffect(f.d1, runLegendaryMemberAction({ memberId: "m2", key: "cv-raid", now: AFTER_DEADLINE }, "taldramir", { action: "confirm_void", record: holderId }));

      f.database.exec(`CREATE TRIGGER abort_incident_update BEFORE UPDATE ON qm_chain_incidents
        BEGIN SELECT RAISE(ABORT, 'Synthetic replay failure'); END`);

      await assert.rejects(() => runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "hv-raid-replay", now: AFTER_DEADLINE }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" })), /Synthetic replay failure/u);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'"), 1);
      assert.deepEqual(f.rows("SELECT id FROM qm_chain_active_holders WHERE id = ?", holderId), []);
      assert.deepEqual(activeIncidentKinds(f), ["wrong_receipt"]);

      await assert.rejects(() => runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "hv-raid-replay", now: NEXT }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" })), /Synthetic replay failure/u);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'"), 1);

      f.database.exec("DROP TRIGGER abort_incident_update");

      const otherKey = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "hv-raid-other", now: NEXT }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" }));

      const otherReason = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "hv-raid-replay", now: NEXT }, "taldramir", { action: "holder_void", record: holderId, reason: "Different reason" }));

      const otherActor = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "gm", key: "hv-raid-replay", now: NEXT }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" }));

      for (const refused of [otherKey, otherReason, otherActor]) {
        assert.equal(refused.text, "I couldn't find that active holder record.");
        assert.equal("post" in refused, false);
      }

      const noBatchDb3: D1Database = withoutBatch(f.d1);

      assert.equal((await runTestEffect(noBatchDb3, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "hv-no-batch", now: NEXT }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" }))).text, "I couldn't find that active holder record.");
      await assert.rejects(() => runTestEffect(noBatchDb3, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "hv-raid-replay", now: NEXT }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" })), /batch/iu);

      const revokedDuringRetryDb2: D1Database = beforeEventInsert(f.d1, () => {
        f.database.prepare("UPDATE members SET duties = '[]' WHERE id = 'officer'").run();
      });

      const revokedMid = await runTestEffect(revokedDuringRetryDb2, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "hv-raid-replay", now: NEXT }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" }));

      assert.equal(revokedMid.text, "I couldn't save the correction.");
      assert.equal("post" in revokedMid, false);

      const revokedBefore = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "hv-raid-replay", now: NEXT }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" }));

      assert.equal(revokedBefore.text, "The Guild Master or Loot & Gear Officer can do this.");
      assert.equal("post" in revokedBefore, false);
      assert.deepEqual(activeIncidentKinds(f), ["wrong_receipt"]);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'"), 1);

      f.database.exec(`UPDATE members SET duties = '["loot"]' WHERE id = 'officer'`);
      const expected = `I corrected holder record #${holderId} with the member's confirmation.`;

      const retried = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "hv-raid-replay", now: NEXT }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" }));

      assert.equal(retried.text, expected);
      assert.equal("post" in retried && retried.post, expected);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'"), 1);
      assert.deepEqual(activeIncidentKinds(f), []);
      assert.deepEqual(f.rows("SELECT resolved_at FROM qm_chain_incidents WHERE kind = 'wrong_receipt'"), [{ resolved_at: AFTER_DEADLINE }]);

      f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm2'").run(NEXT);

      const retriedAgain = await runTestEffect(f.d1, runLegendaryOfficerAction(undefined, { memberId: "officer", key: "hv-raid-replay", now: NEXT }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic correction" }));

      assert.equal(retriedAgain.text, expected);
      assert.equal("post" in retriedAgain && retriedAgain.post, expected);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_events WHERE kind = 'holder_void'"), 1);
    } finally {
      f.database.close();
    }
  });
});
