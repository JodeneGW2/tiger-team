import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import type { RawEvent } from "../../src/domain/addon-sync.ts";
import { copyKeySchema } from "../../src/domain/legendary-wire.ts";
import { legendaryCopyDecisions, replayLegendaryRaid } from "../../src/domain/legendary-reconciliation.ts";
import { mapItemSeason, startSeason } from "../../src/domain/quartermaster.ts";
import { run } from "../run-effect.ts";
import { award, claims, given, handoff, INSTALL_ONE, lootSeen, NAMES, OFFICER_NAMES, OFFICERS, openFixture, activateTestChain, pickChainWinner, RAID_END, RAID_START, roster, SETTLE, UPLOAD } from "./addon-fixture.ts";

const decodeOpening = Schema.decodeUnknownSync(Schema.Struct({ prized: Schema.Array(Schema.String) }));

const decodeCopyKey = Schema.decodeUnknownSync(copyKeySchema);

const BEFORE = "2026-09-12T00:00:00.000Z";

const FROZEN = "2026-09-18T16:30:00.000Z";

const AFTER_DEADLINE = "2026-09-19T01:01:00.000Z";

const OCTOBER = "2026-10-02T00:00:00.000Z";

const RELEASE = "0.14.16";

const BOUGH_ID = 266_151;

const BOUGH_NAME = "Twisted Bough of the World Tree";

const RING_ID = 5001;

const RING_NAME = "Synthetic Ring";

const SECOND_CHAIN_PRECURSOR_ID = 266_999;

async function setupRolloverGuild() {
  const f = await openFixture();
  f.database.exec(`UPDATE qm_chain_member_history SET at = '2026-09-01T00:00:00.000Z';
    UPDATE qm_chain_character_history SET at = '2026-09-01T00:00:00.000Z';
    INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, ledger_revision)
      VALUES (2, 'Closed Old', 'closed', 'old-seed', 'gm', '2026-06-01T00:00:00Z', 4);
    INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn)
      VALUES (2, 'prized', 'm1', '1', '1', 1), (2, 'prized', 'm2', '0', '1', 2);`);
  activateTestChain(f, BEFORE);

  const officer = await f.device("officer");

  const opening = decodeOpening(
    JSON.parse(String(f.rows("SELECT opening_order FROM qm_seasons WHERE id = 1")[0]?.["opening_order"])),
  ).prized;

  return { f, officer, opening };
}

function seasonSnapshot(f: Awaited<ReturnType<typeof openFixture>>) {
  return f.rows("SELECT season_id, ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE member_id != 'm5' ORDER BY season_id, ledger, member_id");
}

function assertNoNewMemberCredit(f: Awaited<ReturnType<typeof openFixture>>, closedRevision: number, label: string) {
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE member_id = 'm5' AND season_id = 2"), 0, `${label}: enrolled m5 into closed season`);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE member_id = 'm5' AND credit_num != '0'"), 0, `${label}: changed m5 credit`);
  assert.equal(f.count("SELECT ledger_revision AS n FROM qm_seasons WHERE id = 2"), closedRevision, `${label}: closed season revision changed`);
}

function activeHolders(f: Awaited<ReturnType<typeof openFixture>>) {
  return f.rows("SELECT chain_id, member_id, source, evidence, reason FROM qm_chain_active_holders ORDER BY id");
}

test("closed-season precursor uploaded on the normal path settles as an officer conflict and keeps physical holder evidence", async () => {
  for (const mode of ["by_id", "by_name"] as const) {
    for (const delivery of ["master_loot", "trade", "self_master_loot"] as const) {
      const { f, officer } = await setupRolloverGuild();

      try {
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'ordinary', 1)").run(RING_ID, RING_NAME);

        if (mode === "by_id") {
          f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 2)").run(BOUGH_ID, BOUGH_NAME);
        } else {
          f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, ?, NULL, 'prized', 2)").run(BOUGH_NAME);
        }

        await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
        const closedBefore = f.rows("SELECT season_id, ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 2 ORDER BY ledger, member_id");
        const closedRevisionBefore = f.count("SELECT ledger_revision AS n FROM qm_seasons WHERE id = 2");
        const prizedBefore = f.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'prized' AND member_id != 'm5' ORDER BY member_id");
        const rev = f.revision();
        const env = { raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1" };
        const bough = { slot: "Creature-cs:1", item: BOUGH_NAME, itemId: BOUGH_ID };
        const ring = { slot: "Creature-cs:2", item: RING_NAME, itemId: RING_ID };
        const recipientName = delivery === "self_master_loot" ? OFFICER_NAMES.officer : NAMES.m2;
        const recipientMember = delivery === "self_master_loot" ? "officer" : "m2";
        const how = delivery === "trade" ? "trade" : "master_loot";
        const night = await f.night(FROZEN);
        const ringDecision = night.decide("ordinary", "main", ["m3"]);

        const events: RawEvent[] = [
          { ...roster(1, 100, [NAMES.m1, NAMES.m2, NAMES.m3, OFFICER_NAMES.officer]), ...env, rseq: 1 },
          { ...lootSeen(2, 150, "Nythus", [bough, ring]), ...env, rseq: 2 },
          { ...claims(3, 180, { ...bough, batch: "Creature-cs", entries: [{ name: NAMES.m1, claim: "main", source: "addon" }] }), ...env, rseq: 3 },
          { ...claims(4, 180, { ...ring, batch: "Creature-cs", entries: [{ name: NAMES.m3, claim: "main", source: "addon" }] }), ...env, rseq: 4 },
          { ...award(5, 181, { ...bough, boss: "Nythus", order: 1, winner: null, ledger: null, revision: rev, season: 1 }), ...env, rseq: 5 },
          { ...award(6, 181, { ...ring, boss: "Nythus", order: 2, revision: rev, season: 1, ...ringDecision.fields }), ...env, rseq: 6 },
          { ...given(7, 190, recipientName, bough), ...env, rseq: 7, how },
          { ...given(8, 195, NAMES.m3, ring), ...env, rseq: 8, how: "master_loot" },
          { ...handoff(9, 7198, OFFICER_NAMES.officer, null), ...env, rseq: 9 },
          { ...roster(10, 7199, [NAMES.m1, NAMES.m2, NAMES.m3, OFFICER_NAMES.officer]), ...env, rseq: 10 },
          { ...env, seq: 11, rseq: 11, at: RAID_END, kind: "raid_end", final_rseq: 11, handoffs: [], copies: [] },
        ];

        await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);
        await f.settleAll(SETTLE);

        assert.deepEqual(f.rows("SELECT state FROM qm_chain_reports WHERE raid_id = 1"), [{ state: "reconciled" }], `${mode}/${delivery}: report not reconciled`);
        assert.deepEqual(f.rows("SELECT kind, evidence FROM qm_chain_incidents WHERE superseded_at IS NULL"), [], `${mode}/${delivery}: unexpected chain incidents`);
        assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_copies"), 0, `${mode}/${delivery}: unexpected chain copy row`);
        assert.deepEqual(activeHolders(f).map(row => row["member_id"]), [recipientMember], `${mode}/${delivery}: missing holder receipt`);
        assert.deepEqual(f.awardStates(), ["Creature-cs:1 conflict", "Creature-cs:2 delivered"], `${mode}/${delivery}: unexpected settlement states`);
        assert.deepEqual(f.rows("SELECT slot_key FROM qm_drops ORDER BY id"), [{ slot_key: "Creature-cs:2" }], `${mode}/${delivery}: bough booked a drop`);
        assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents WHERE kind = 'conflict' AND slot_key = 'Creature-cs:1'"), 1, `${mode}/${delivery}: missing conflict incident`);
        assert.deepEqual(f.rows("SELECT season_id, ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 2 ORDER BY ledger, member_id"), closedBefore, `${mode}/${delivery}: closed season changed`);
        assert.deepEqual(f.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'prized' AND member_id != 'm5' ORDER BY member_id"), prizedBefore, `${mode}/${delivery}: open prized ledger changed`);
        assertNoNewMemberCredit(f, closedRevisionBefore, `${mode}/${delivery}`);

        const view = (await f.settlement.awards(1, AFTER_DEADLINE)).find(row => row.slot_key === bough.slot);
        assert.equal(view?.state, "conflict");
        assert.equal(view?.winner, null);
        assert.equal(view?.given_to, recipientName);

        await run(f.d1, replayLegendaryRaid(1, AFTER_DEADLINE));
        assert.deepEqual(activeHolders(f).map(row => row["member_id"]), [recipientMember], `${mode}/${delivery}: replay changed holders`);
      } finally {
        f.database.close();
      }
    }
  }
});

function precursorEvents(source: string, winner: ReturnType<typeof pickChainWinner>, code: string) {
  const winnerName = NAMES[winner];
  const env = { raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1" };
  const copy = `1:${source}:${BOUGH_ID}:1` as const;
  const identity = { chain_id: 1, attempt: 1, slot_key: copy, copy_key: copy };
  const item = { item_id: BOUGH_ID, name: BOUGH_NAME, boss: "Nythus" };
  const people = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4];

  const events: RawEvent[] = [
    { ...roster(1, 100, people), ...env, rseq: 1 },
    { ...env, seq: 2, rseq: 2, at: RAID_START + 150, kind: "loot_seen", boss: "Nythus",
      items: [{ ...item, quality: 4, slot_key: copy, source_guid: source, copy_key: copy, candidates: people }] },
    { ...env, seq: 3, rseq: 3, at: RAID_START + 181, kind: "chain_start", ...identity,
      roster_ref: `${INSTALL_ONE}:1`, loot_seen_ref: `${INSTALL_ONE}:2`, possession: [] },
  ];

  const delivery: RawEvent[] = [
    { ...env, seq: 4, rseq: 4, at: RAID_START + 182, kind: "chain_offer", ...identity,
      member_id: winner, main: winnerName, code, offer_no: 1, window_sec: 60, deadline: RAID_START + 242 },
    { ...env, seq: 5, rseq: 5, at: RAID_START + 183, kind: "chain_reply", ...identity,
      member_id: winner, sender: winnerName, code, offer_no: 1, source: "addon", answer: "keep", received_at: RAID_START + 183 },
    { ...env, seq: 6, rseq: 6, at: RAID_START + 184, kind: "award", ...item, ...identity,
      chain: true, winner_member_id: winner, winner: winnerName, walk: [] },
    { ...env, seq: 7, rseq: 7, at: RAID_START + 185, kind: "given", ...item, ...identity,
      to: winnerName, how: "master_loot" },
    { ...env, seq: 8, rseq: 8, at: RAID_END, kind: "raid_end", final_rseq: 8, handoffs: [], copies: [copy] },
  ];

  return { copy, env, identity, item, events, delivery };
}

test("stale addon chain award and fallback award for a closed-season precursor are rejected without booking while preserving holders", async () => {
  for (const kind of ["chain_award", "fallback_award"] as const) {
    const { f, officer, opening } = await setupRolloverGuild();

    try {
      const winner = pickChainWinner(opening);
      const winnerName = NAMES[winner];
      f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 2)").run(BOUGH_ID, BOUGH_NAME);

      await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
      const before = seasonSnapshot(f);
      const closedRevisionBefore = f.count("SELECT ledger_revision AS n FROM qm_seasons WHERE id = 2");
      const rev = f.revision();
      const { copy, env, identity, item, events, delivery } = precursorEvents("Creature-stale", winner, "AB23");

      if (kind === "chain_award") {
        events.push(...delivery);
      } else {
        const night = await f.night(FROZEN);
        const fb = night.decide("prized", "main", [winner]);
        events.push(
          { ...env, seq: 4, rseq: 4, at: RAID_START + 182, kind: "chain_exhausted", ...identity },
          { ...claims(5, 190, { slot: copy, item: BOUGH_NAME, itemId: BOUGH_ID, batch: copy, entries: [{ name: winnerName, claim: "main", source: "addon" }] }), ...env, ...identity, rseq: 5 },
          { ...award(6, 191, { slot: copy, item: BOUGH_NAME, itemId: BOUGH_ID, boss: "Nythus", order: 1, revision: rev, season: 1, ...fb.fields }), ...env, ...identity, rseq: 6 },
          { ...env, seq: 7, rseq: 7, at: RAID_START + 195, kind: "given", ...item, ...identity, to: winnerName, how: "master_loot" },
          { ...env, seq: 8, rseq: 8, at: RAID_END, kind: "raid_end", final_rseq: 8, handoffs: [], copies: [copy] },
        );
      }

      await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);

      await f.settleAll(SETTLE);

      const decision = (await run(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(copy));
      assert.equal(decision?.state, "closed_season", `${kind}: copy state not closed_season`);
      assert.equal(decision?.winner, null, `${kind}: copy still has a winner`);
      assert.equal(decision?.route, null, `${kind}: copy still has a route`);
      assert.equal(decision?.unresolved, false, `${kind}: copy marked unresolved`);
      assert.ok(f.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'closed_season_precursor' AND pending = 0 AND superseded_at IS NULL") > 0,
        `${kind}: missing closed_season_precursor incident`);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_member_notices WHERE superseded_at IS NULL"), 0, `${kind}: unexpected member notices`);
      assert.deepEqual(activeHolders(f).map(row => row["member_id"]), [winner], `${kind}: physical holder not preserved`);
      assert.deepEqual(f.awardStates(), [`${copy} conflict`], `${kind}: settlement did not mark conflict`);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents WHERE kind = 'conflict'"), 1, `${kind}: missing loot incident`);
      const incident = f.rows("SELECT summary FROM loot_incidents WHERE kind = 'conflict'")[0];
      assert.equal(incident?.["summary"], kind === "chain_award"
        ? `${BOUGH_NAME} was decided for another loot season, and only the open season is live in a raid, so nothing was booked.`
        : `${BOUGH_NAME} belongs to loot season 2, and the addon decided it for season 1. Only the open season is live in a raid, so nothing was booked.`, kind);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0, `${kind}: booked a drop`);
      assert.deepEqual(seasonSnapshot(f), before, `${kind}: ledgers changed`);
      assertNoNewMemberCredit(f, closedRevisionBefore, kind);
    } finally {
      f.database.close();
    }
  }
});

test("historical replay preserves a chain award from the season the precursor belonged to after rollover", async () => {
  const { f, officer, opening } = await setupRolloverGuild();

  try {
    const winner = pickChainWinner(opening);
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 1)").run(BOUGH_ID, BOUGH_NAME);

    await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
    const { copy, events, delivery } = precursorEvents("Creature-hist", winner, "CD45");

    await f.data.storeEvents(officer, INSTALL_ONE, [...events, ...delivery], UPLOAD);

    f.database.exec(`UPDATE qm_seasons SET status = 'closed' WHERE id = 1;
      INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, ledger_revision)
        VALUES (3, 'New Open', 'open', 'new-seed', 'gm', '2026-10-01T00:00:00Z', 0);`);

    await run(f.d1, replayLegendaryRaid(1, "2026-10-02T00:00:00.000Z"));

    const decision = (await run(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(copy));
    assert.equal(decision?.state, "delivered");
    assert.equal(decision?.winner, winner);
    assert.equal(decision?.route, "chain");
    assert.deepEqual(f.rows("SELECT kind FROM qm_chain_incidents WHERE superseded_at IS NULL"), []);
    assert.deepEqual(activeHolders(f).map(row => row["member_id"]), [winner]);
  } finally {
    f.database.close();
  }
});

test("non-closed and unmapped precursors are unaffected by closed-season filtering when a closed season exists", async () => {
  for (const mapped of [null, 1] as const) {
    const { f, officer, opening } = await setupRolloverGuild();

    try {
      if (mapped !== null) {
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', ?)").run(BOUGH_ID, BOUGH_NAME, mapped);
      }

      const winner = pickChainWinner(opening);
      await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
      const { copy, events, delivery } = precursorEvents("Creature-live", winner, "EF67");

      await f.data.storeEvents(officer, INSTALL_ONE, [...events, ...delivery], UPLOAD);
      await f.settlement.settle(1, AFTER_DEADLINE, { officers: OFFICERS, raid: null });

      const decision = (await run(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(copy));
      assert.equal(decision?.state, "delivered");
      assert.equal(decision?.winner, winner);
      assert.deepEqual(f.awardStates(), []);
    } finally {
      f.database.close();
    }
  }
});

async function setupSeasonTwoGuild(options: { readonly secondChain?: boolean } = {}) {
  const f = await openFixture();

  const opened = await run(f.d1, startSeason({ member_id: "officer" }, { name: "Season 2", seed: "unused", now: BEFORE }));

  assert.equal(opened.outcome, "ok", "failed to open Season 2");
  f.database.exec(`UPDATE raids SET season_id = 2 WHERE id = 1;
    UPDATE qm_chain_member_history SET at = '2026-09-01T00:00:00.000Z';
    UPDATE qm_chain_character_history SET at = '2026-09-01T00:00:00.000Z';`);
  f.database.prepare(`INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
    VALUES (1, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'gm', 'Test only', ?, '2026-09-15T00:00:00.000Z')`).run(BEFORE);
  f.database.prepare("INSERT INTO qm_chain_activation VALUES (1, 'gm', ?, 'Synthetic check records')").run(BEFORE);
  f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm1', 'opt_in', 'member', 'm1', ?)").run(BEFORE);

  if (options.secondChain === true) {
    f.database.prepare("INSERT INTO qm_chains (id, slug, name, precursor_id) VALUES (2, 'second-chain', 'Synthetic Second Chain', ?)").run(SECOND_CHAIN_PRECURSOR_ID);
    f.database.prepare(`INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
      VALUES (2, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'gm', 'Test only', ?, '2026-09-15T00:00:00.000Z')`).run(BEFORE);
    f.database.prepare("INSERT INTO qm_chain_activation VALUES (2, 'gm', ?, 'Synthetic check records')").run(BEFORE);
  }

  const officer = await f.device("officer");

  return { f, officer };
}

async function contestedFallbackEvents(
  f: Awaited<ReturnType<typeof openFixture>>,
  source: string,
  packageId: string,
  options: { readonly includeRing?: boolean } = {},
) {
  const rev = f.revision();
  const env = { raid_id: 1, package_id: packageId, snapshot_id: "snapshot-1" };
  const slot = `${source}:1`;
  const copy = `1:${source}:${BOUGH_ID}:1` as const;
  const identity = { chain_id: 1, attempt: 1, slot_key: slot, copy_key: copy };
  const item = { item_id: BOUGH_ID, name: BOUGH_NAME, boss: "Nythus" };
  const present = [NAMES.m1, NAMES.m2, NAMES.m3, OFFICER_NAMES.officer];
  const night = await f.night(FROZEN);
  const fb = night.decide("prized", "recruit main", ["m2", "m3"]);
  const winner = fb.winner;
  const loser = winner === "m2" ? "m3" : "m2";
  const ring = { slot: `${source}:2`, item: RING_NAME, itemId: RING_ID };

  const events: RawEvent[] = [
    { ...roster(1, 100, present), ...env, rseq: 1 },
    { ...env, seq: 2, rseq: 2, at: RAID_START + 120, kind: "loot_seen", boss: "Nythus",
      items: [{ ...item, quality: 4, slot_key: slot, source_guid: source, copy_key: copy, candidates: present }] },
    { ...env, seq: 3, rseq: 3, at: RAID_START + 150, kind: "chain_start", ...identity,
      roster_ref: `${INSTALL_ONE}:1`, loot_seen_ref: `${INSTALL_ONE}:2`, possession: [] },
    { ...env, seq: 4, rseq: 4, at: RAID_START + 151, kind: "chain_offer", ...identity,
      member_id: "m1", main: NAMES.m1, code: "JK23", offer_no: 1, window_sec: 60, deadline: RAID_START + 211 },
    { ...env, seq: 5, rseq: 5, at: RAID_START + 152, kind: "chain_reply", ...identity,
      member_id: "m1", sender: NAMES.m1, code: "JK23", offer_no: 1, source: "addon", answer: "pass", received_at: RAID_START + 152 },
    { ...env, seq: 6, rseq: 6, at: RAID_START + 153, kind: "chain_exhausted", ...identity },
    { ...claims(7, 180, { slot, item: BOUGH_NAME, itemId: BOUGH_ID, entries: [{ name: NAMES.m2, claim: "main" }, { name: NAMES.m3, claim: "main" }] }),
      ...env, ...identity, rseq: 7, opened_at: RAID_START + 150, closed_at: RAID_START + 180 },
    { ...award(8, 181, { slot, item: BOUGH_NAME, itemId: BOUGH_ID, boss: "Nythus", order: 1, revision: rev, season: 2, ...fb.fields }),
      ...env, ...identity, rseq: 8 },
    { ...env, seq: 9, rseq: 9, at: RAID_START + 185, kind: "given", ...item, ...identity, to: NAMES[winner], how: "master_loot" },
  ];

  let nextSeq = 10;

  if (options.includeRing === true) {
    const ringDecision = night.decide("ordinary", "recruit main", ["m1"]);

    events.push(
      { ...lootSeen(nextSeq, 200, "Two", [ring]), ...env, rseq: nextSeq },
      { ...claims(nextSeq + 1, 210, { ...ring, entries: [{ name: NAMES.m1, claim: "main" }] }), ...env, rseq: nextSeq + 1 },
      { ...award(nextSeq + 2, 211, { ...ring, boss: "Two", order: 2, revision: rev, season: 2, ...ringDecision.fields }), ...env, rseq: nextSeq + 2 },
      { ...given(nextSeq + 3, 215, NAMES.m1, ring), ...env, rseq: nextSeq + 3, how: "master_loot" },
    );
    nextSeq += 4;
  }

  events.push({ ...env, seq: nextSeq, rseq: nextSeq, at: RAID_END, kind: "raid_end", final_rseq: nextSeq, handoffs: [], copies: [copy] });

  return { copy, winner, loser, ringSlot: ring.slot, events };
}

test("frozen open-season contested precursor fallback books once after remapping to closed season and stays settled on replay", async () => {
  for (const mode of ["by_id_to_closed", "by_name_to_closed", "id_over_name_to_null"] as const) {
    const { f, officer } = await setupSeasonTwoGuild({ secondChain: mode === "id_over_name_to_null" });

    try {
      if (mode === "by_id_to_closed") {
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 2)").run(BOUGH_ID, BOUGH_NAME);
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'ordinary', 2)").run(RING_ID, RING_NAME);
      } else if (mode === "by_name_to_closed") {
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, ?, NULL, 'prized', 2)").run(BOUGH_NAME);
      } else {
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 2)").run(BOUGH_ID, BOUGH_NAME);
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, ?, NULL, 'prized', 1)").run(BOUGH_NAME);
      }

      const frozenState = await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
      assert.equal("precursor_seasons" in frozenState, false, `${mode}: frozen mapping leaked to wire state`);
      assert.ok(frozenState.package_id !== null, `${mode}: missing bound package_id`);

      const closedBefore = f.rows("SELECT ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 1 ORDER BY ledger, member_id");
      const closedRevisionBefore = f.count("SELECT ledger_revision AS n FROM qm_seasons WHERE id = 1");
      const maxPrizedTurnBefore = Number(f.rows("SELECT MAX(turn) AS turn FROM qm_accounts WHERE season_id = 2 AND ledger = 'prized'")[0]?.["turn"]);
      const { copy, winner, loser, ringSlot, events } = await contestedFallbackEvents(f, `Creature-fb-${mode}`, frozenState.package_id, { includeRing: mode === "by_id_to_closed" });
      const loserTurnBefore = Number(f.rows("SELECT turn FROM qm_accounts WHERE season_id = 2 AND ledger = 'prized' AND member_id = ?", loser)[0]?.["turn"]);

      const stored = await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);
      assert.equal(stored.rejected, 0, `${mode}: fallback upload rejected events`);

      if (mode === "by_id_to_closed") {
        f.database.prepare("UPDATE qm_items SET season_id = 1 WHERE item_id IN (?, ?)").run(BOUGH_ID, RING_ID);
      } else if (mode === "by_name_to_closed") {
        f.database.prepare("UPDATE qm_items SET item_id = ?, season_id = 1 WHERE item_id IS NULL AND name = ?").run(BOUGH_ID, BOUGH_NAME);
      } else {
        f.database.prepare("UPDATE qm_items SET season_id = NULL WHERE item_id = ?").run(BOUGH_ID);
      }

      const settled = await f.settleAll(AFTER_DEADLINE);
      assert.equal(settled.outcome, "settled", `${mode}: settlement did not finish`);
      assert.deepEqual(
        f.awardStates(),
        mode === "by_id_to_closed" ? [`${copy} delivered`, `${ringSlot} conflict`] : [`${copy} delivered`],
        `${mode}: unexpected award states`,
      );
      assert.deepEqual(
        f.rows("SELECT slot_key, season_id, prized, state, winner_id FROM qm_drops WHERE slot_key = ?", copy),
        [{ slot_key: copy, season_id: 2, prized: 1, state: "delivered", winner_id: winner }],
        `${mode}: fallback drop did not book once in Season 2`,
      );
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 1, `${mode}: unexpected total drop count`);
      assert.deepEqual(
        f.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 2 AND ledger = 'prized' AND member_id IN ('m1', ?, ?) ORDER BY member_id", winner, loser),
        [
          { member_id: "m1", credit_num: "0", credit_den: "1", turn: Number(f.rows("SELECT turn FROM qm_accounts WHERE season_id = 2 AND ledger = 'prized' AND member_id = 'm1'")[0]?.["turn"]) },
          { member_id: winner, credit_num: "-1", credit_den: "2", turn: maxPrizedTurnBefore + 1 },
          { member_id: loser, credit_num: "1", credit_den: "2", turn: loserTurnBefore },
        ].toSorted((left, right) => (left.member_id < right.member_id ? -1 : 1)),
        `${mode}: Season 2 prized ledger mismatch`,
      );
      assert.deepEqual(f.rows("SELECT ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 1 ORDER BY ledger, member_id"), closedBefore, `${mode}: closed Season 1 ledger changed`);
      assert.equal(f.count("SELECT ledger_revision AS n FROM qm_seasons WHERE id = 1"), closedRevisionBefore, `${mode}: closed Season 1 revision changed`);
      assert.equal(f.rows("SELECT id FROM loot_incidents WHERE slot_key = ?", copy).length, 0, `${mode}: unexpected incident for booked fallback`);

      const prizedAfter = f.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 2 AND ledger = 'prized' ORDER BY member_id");
      const decisionBefore = (await run(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(copy));
      assert.equal(decisionBefore?.state, "delivered", `${mode}: chain copy not delivered`);
      assert.equal(decisionBefore?.route, "fallback", `${mode}: chain copy route not fallback`);
      assert.equal(decisionBefore?.winner, winner, `${mode}: chain copy winner mismatch`);
      assert.deepEqual(activeHolders(f).map(row => row["member_id"]), [winner], `${mode}: holder mismatch`);

      await run(f.d1, replayLegendaryRaid(1, OCTOBER));
      assert.equal((await f.settlement.settle(1, OCTOBER, { officers: OFFICERS, raid: null })).outcome, "busy", `${mode}: repeat settle did not stay settled`);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 1, `${mode}: replay duplicated drop`);
      assert.deepEqual(f.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 2 AND ledger = 'prized' ORDER BY member_id"), prizedAfter, `${mode}: replay changed Season 2 ledger`);
      assert.deepEqual(activeHolders(f).map(row => row["member_id"]), [winner], `${mode}: replay changed holders`);
      const decisionAfter = (await run(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(copy));
      assert.equal(decisionAfter?.state, "delivered", `${mode}: replay changed chain copy state`);
      assert.equal(decisionAfter?.route, "fallback", `${mode}: replay changed chain copy route`);
      assert.equal(decisionAfter?.winner, winner, `${mode}: replay changed chain copy winner`);
    } finally {
      f.database.close();
    }
  }
});

test("frozen closed-season precursor still conflicts after remapping to open season or clearing its mapping before settlement", async () => {
  for (const mode of ["by_id_to_open", "by_id_to_null", "by_id_normal_to_null", "by_name_to_open", "by_name_to_null"] as const) {
    const { f, officer } = await setupSeasonTwoGuild();

    try {
      if (mode.startsWith("by_name_")) {
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, ?, NULL, 'prized', 1)").run(BOUGH_NAME);
      } else {
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 1)").run(BOUGH_ID, BOUGH_NAME);
      }

      const frozenState = await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
      assert.ok(frozenState.package_id !== null, `${mode}: missing bound package_id`);
      const closedBefore = f.rows("SELECT ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 1 ORDER BY ledger, member_id");
      const openBefore = f.rows("SELECT ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 2 ORDER BY ledger, member_id");

      let expectedSlot: string;
      let expectedHolder: string;
      let copyKey: typeof copyKeySchema.Type | null = null;

      if (mode === "by_id_normal_to_null") {
        const rev = f.revision();
        const env = { raid_id: 1, package_id: frozenState.package_id, snapshot_id: "snapshot-1" };
        const bough = { slot: "Creature-cs-null:1", item: BOUGH_NAME, itemId: BOUGH_ID };
        expectedSlot = bough.slot;
        expectedHolder = "m2";

        const stored = await f.data.storeEvents(officer, INSTALL_ONE, [
          { ...roster(1, 100, [NAMES.m1, NAMES.m2, NAMES.m3, OFFICER_NAMES.officer]), ...env, rseq: 1 },
          { ...lootSeen(2, 150, "Nythus", [bough]), ...env, rseq: 2 },
          { ...claims(3, 180, { ...bough, batch: "Creature-cs-null", entries: [{ name: NAMES.m1, claim: "main", source: "addon" }] }), ...env, rseq: 3 },
          { ...award(4, 181, { ...bough, boss: "Nythus", order: 1, winner: null, ledger: null, revision: rev, season: 2 }), ...env, rseq: 4 },
          { ...given(5, 190, NAMES.m2, bough), ...env, rseq: 5, how: "master_loot" },
          { ...handoff(6, 7198, OFFICER_NAMES.officer, null), ...env, rseq: 6 },
          { ...env, seq: 7, rseq: 7, at: RAID_END, kind: "raid_end", final_rseq: 7, handoffs: [], copies: [] },
        ], UPLOAD);

        assert.equal(stored.rejected, 0, `${mode}: upload rejected events`);
      } else {
        const source = `Creature-rev-${mode}`;
        const { copy, winner, events } = await contestedFallbackEvents(f, source, frozenState.package_id);
        expectedSlot = `${source}:1`;
        expectedHolder = winner;
        copyKey = decodeCopyKey(copy);
        const stored = await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);
        assert.equal(stored.rejected, 0, `${mode}: upload rejected events`);
      }

      if (mode === "by_id_to_open") {
        f.database.prepare("UPDATE qm_items SET season_id = 2 WHERE item_id = ?").run(BOUGH_ID);
      } else if (mode === "by_id_to_null" || mode === "by_id_normal_to_null") {
        f.database.prepare("UPDATE qm_items SET season_id = NULL WHERE item_id = ?").run(BOUGH_ID);
      } else if (mode === "by_name_to_open") {
        f.database.prepare("UPDATE qm_items SET item_id = ?, season_id = 2 WHERE item_id IS NULL AND name = ?").run(BOUGH_ID, BOUGH_NAME);
      } else {
        f.database.prepare("UPDATE qm_items SET season_id = NULL WHERE item_id IS NULL AND name = ?").run(BOUGH_NAME);
      }

      const settled = await f.settleAll(AFTER_DEADLINE);
      assert.equal(settled.outcome, "settled", `${mode}: settlement must conflict instead of waiting`);
      assert.deepEqual(f.awardStates(), [`${expectedSlot} conflict`], `${mode}: expected conflict state`);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0, `${mode}: closed precursor booked a drop`);
      const incidents = f.rows("SELECT summary FROM loot_incidents WHERE kind = 'conflict' AND slot_key = ?", expectedSlot);
      assert.equal(incidents.length, 1, `${mode}: missing conflict incident`);
      assert.match(String(incidents[0]?.["summary"]), /belongs to loot season 1/u, `${mode}: unexpected conflict reason`);
      assert.deepEqual(f.rows("SELECT ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 1 ORDER BY ledger, member_id"), closedBefore, `${mode}: Season 1 ledger changed`);
      assert.deepEqual(f.rows("SELECT ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 2 ORDER BY ledger, member_id"), openBefore, `${mode}: Season 2 ledger changed`);
      assert.deepEqual(activeHolders(f).map(row => row["member_id"]), [expectedHolder], `${mode}: physical holder lost`);

      await run(f.d1, replayLegendaryRaid(1, OCTOBER));
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0, `${mode}: replay booked a drop`);
      assert.deepEqual(activeHolders(f).map(row => row["member_id"]), [expectedHolder], `${mode}: replay changed holders`);

      if (copyKey !== null) {
        const decision = (await run(f.d1, legendaryCopyDecisions(1))).get(copyKey);
        assert.equal(decision?.state, "closed_season", `${mode}: replay changed closed_season state`);
        assert.equal(decision?.route, null, `${mode}: replay assigned a route`);
      }
    } finally {
      f.database.close();
    }
  }
});

test("precursor unmapped at freeze stays held under rule 18 and books once an officer maps it", async () => {
  for (const mode of ["unseen", "unmapped_id_over_closed_name"] as const) {
    const { f, officer } = await setupSeasonTwoGuild({ secondChain: mode === "unmapped_id_over_closed_name" });

    try {
      if (mode === "unmapped_id_over_closed_name") {
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', NULL)").run(BOUGH_ID, BOUGH_NAME);
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, ?, NULL, 'prized', 1)").run(BOUGH_NAME);
      }

      const frozenState = await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
      assert.ok(frozenState.package_id !== null, `${mode}: missing bound package_id`);
      const { copy, winner, events } = await contestedFallbackEvents(f, `Creature-hold-${mode}`, frozenState.package_id);
      const stored = await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);
      assert.equal(stored.rejected, 0, `${mode}: upload rejected events`);

      const held = await f.settleAll(AFTER_DEADLINE);
      assert.equal(held.outcome, "waiting", `${mode}: unmapped precursor did not wait`);
      assert.deepEqual(f.awardStates(), [], `${mode}: unmapped precursor settled early`);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0, `${mode}: unmapped precursor booked early`);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, `${mode}: unmapped precursor created an incident`);

      const mapped = await run(f.d1, mapItemSeason({ member_id: "officer" }, { refs: [{ itemId: BOUGH_ID }], season: "Season 2", now: AFTER_DEADLINE }));
      assert.equal(mapped.outcome, "ok", `${mode}: officer mapping failed`);

      const settled = await f.settleAll(AFTER_DEADLINE);
      assert.equal(settled.outcome, "settled", `${mode}: held precursor did not settle after mapping`);
      assert.deepEqual(f.awardStates(), [`${copy} delivered`], `${mode}: held precursor did not book`);
      assert.deepEqual(
        f.rows("SELECT slot_key, season_id, winner_id FROM qm_drops"),
        [{ slot_key: copy, season_id: 2, winner_id: winner }],
        `${mode}: held precursor drop mismatch`,
      );
    } finally {
      f.database.close();
    }
  }
});
