import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import type { RawEvent } from "../../src/domain/addon-sync.ts";
import { copyKeySchema } from "../../src/domain/legendary-wire.ts";
import { legendaryCopyDecisions, replayLegendaryRaid } from "../../src/domain/legendary-reconciliation.ts";
import { run } from "../run-effect.ts";
import { INSTALL_ONE, NAMES, openFixture, activateTestChain, pickChainWinner, RAID_END, RAID_START, roster, UPLOAD } from "./addon-fixture.ts";

const decodeOpening = Schema.decodeUnknownSync(Schema.Struct({ prized: Schema.Array(Schema.String) }));

const decodeCopyKey = Schema.decodeUnknownSync(copyKeySchema);

const BEFORE = "2026-09-12T00:00:00.000Z";

const FROZEN = "2026-09-18T16:30:00.000Z";

const DURING_WINDOW = "2026-09-18T16:40:00.000Z";

const OCTOBER = "2026-10-02T00:00:00.000Z";

const RELEASE = "0.14.16";

const BOUGH_ID = 266_151;

const BOUGH_NAME = "Twisted Bough of the World Tree";

const RING_ID = 7101;

const RING_NAME = "Synthetic Ring";

const CAPE_NAME = "Old Cape";

async function setupGuild(options: { readonly activateChain?: boolean } = {}) {
  const f = await openFixture();

  f.database.exec(`UPDATE qm_chain_member_history SET at = '2026-09-01T00:00:00.000Z';
    UPDATE qm_chain_character_history SET at = '2026-09-01T00:00:00.000Z';
    INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, ledger_revision)
      VALUES (2, 'Closed Old', 'closed', 'old-seed', 'gm', '2026-06-01T00:00:00Z', 4);`);

  if (options.activateChain !== false) activateTestChain(f, BEFORE);

  const officer = await f.device("officer");

  const opening = decodeOpening(
    JSON.parse(String(f.rows("SELECT opening_order FROM qm_seasons WHERE id = 1")[0]?.["opening_order"])),
  ).prized;

  return { f, officer, opening };
}

function chainDeliveryEvents(winner: ReturnType<typeof pickChainWinner>, source: string) {
  const winnerName = NAMES[winner];
  const env = { raid_id: 1, package_id: "p1-1", snapshot_id: "snapshot-1" };
  const copy = `1:${source}:${BOUGH_ID}:1`;
  const identity = { chain_id: 1, attempt: 1, slot_key: copy, copy_key: copy };
  const item = { item_id: BOUGH_ID, name: BOUGH_NAME, boss: "Nythus" };
  const people = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4];

  const events: RawEvent[] = [
    { ...roster(1, 100, people), ...env, rseq: 1 },
    { ...env, seq: 2, rseq: 2, at: RAID_START + 150, kind: "loot_seen", boss: "Nythus",
      items: [{ ...item, quality: 4, slot_key: copy, source_guid: source, copy_key: copy, candidates: people }] },
    { ...env, seq: 3, rseq: 3, at: RAID_START + 181, kind: "chain_start", ...identity,
      roster_ref: `${INSTALL_ONE}:1`, loot_seen_ref: `${INSTALL_ONE}:2`, possession: [] },
    { ...env, seq: 4, rseq: 4, at: RAID_START + 182, kind: "chain_offer", ...identity,
      member_id: winner, main: winnerName, code: "CD45", offer_no: 1, window_sec: 60, deadline: RAID_START + 242 },
    { ...env, seq: 5, rseq: 5, at: RAID_START + 183, kind: "chain_reply", ...identity,
      member_id: winner, sender: winnerName, code: "CD45", offer_no: 1, source: "addon", answer: "keep", received_at: RAID_START + 183 },
    { ...env, seq: 6, rseq: 6, at: RAID_START + 184, kind: "award", ...item, ...identity,
      chain: true, winner_member_id: winner, winner: winnerName, walk: [] },
    { ...env, seq: 7, rseq: 7, at: RAID_START + 185, kind: "given", ...item, ...identity,
      to: winnerName, how: "master_loot" },
    { ...env, seq: 8, rseq: 8, at: RAID_END, kind: "raid_end", final_rseq: 8, handoffs: [], copies: [copy] },
  ];

  return { copy, events };
}

function activeHolders(f: Awaited<ReturnType<typeof openFixture>>) {
  return f.rows("SELECT member_id FROM qm_chain_active_holders ORDER BY id").map(row => row["member_id"]);
}

test("delayed replay and repeat packages keep the frozen precursor mapping and raid season after later remapping", async () => {
  const { f, officer, opening } = await setupGuild();

  try {
    const winner = pickChainWinner(opening);

    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 1)").run(BOUGH_ID, BOUGH_NAME);
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'ordinary', 1)").run(RING_ID, RING_NAME);
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, ?, NULL, 'prized', 1)").run(CAPE_NAME);

    const state1 = await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

    assert.equal("precursor_seasons" in state1, false, "frozen mapping must not leak to the addon wire state");
    assert.deepEqual(state1.item_seasons, [
      { item_id: RING_ID, season_id: 1 },
      { item_id: BOUGH_ID, season_id: 1 },
      { name: CAPE_NAME, season_id: 1 },
    ]);

    const { copy, events } = chainDeliveryEvents(winner, "Creature-hist");

    await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);

    f.database.exec(`UPDATE qm_seasons SET status = 'closed' WHERE id = 1;
      INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, ledger_revision)
        VALUES (3, 'New Open', 'open', 'new-seed', 'gm', '2026-10-01T00:00:00Z', 0);
      UPDATE qm_items SET season_id = 2 WHERE item_id = ${BOUGH_ID};
      UPDATE qm_items SET season_id = 2 WHERE item_id = ${RING_ID};
      UPDATE qm_items SET season_id = 2 WHERE item_id IS NULL AND name = '${CAPE_NAME}';`);

    await run(f.d1, replayLegendaryRaid(1, OCTOBER));

    const decision = (await run(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(copy));

    assert.equal(decision?.state, "delivered");
    assert.equal(decision?.winner, winner);
    assert.equal(decision?.route, "chain");
    assert.deepEqual(f.rows("SELECT kind FROM qm_chain_incidents WHERE superseded_at IS NULL"), []);
    assert.deepEqual(activeHolders(f), [winner]);

    const state2 = await f.data.state(officer.id, DURING_WINDOW, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

    assert.equal("precursor_seasons" in state2, false, "repeat package must not leak frozen mapping to wire state");
    assert.equal(state2.season?.id, 1, "repeat package must keep the frozen raid season");
    assert.equal(state2.package_id, "p1-1", "repeat package must keep the frozen raid package id");
    assert.deepEqual(state2.item_seasons, [
      { item_id: RING_ID, season_id: 2 },
      { item_id: BOUGH_ID, season_id: 1 },
      { name: CAPE_NAME, season_id: 2 },
    ]);
  } finally {
    f.database.close();
  }
});

test("frozen precursor mapping preserves id precedence and explicitly unmapped precursors across repeat packages and replay", async () => {
  for (const mode of ["id_over_name", "unmapped_id", "unseen"] as const) {
    const { f, officer, opening } = await setupGuild();

    try {
      const winner = pickChainWinner(opening);

      if (mode === "id_over_name") {
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 1)").run(BOUGH_ID, BOUGH_NAME);
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, ?, NULL, 'prized', 2)").run(BOUGH_NAME);
      } else if (mode === "unmapped_id") {
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', NULL)").run(BOUGH_ID, BOUGH_NAME);
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, ?, NULL, 'prized', 2)").run(BOUGH_NAME);
      }

      const expected = mode === "id_over_name" ? [{ item_id: BOUGH_ID, season_id: 1 }] : [];
      const state1 = await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

      assert.deepEqual(state1.item_seasons, expected, `${mode}: initial package item_seasons`);

      const { copy, events } = chainDeliveryEvents(winner, `Creature-${mode}`);

      await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);

      if (mode === "unseen") {
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 2)").run(BOUGH_ID, BOUGH_NAME);
        f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, ?, NULL, 'prized', 2)").run(BOUGH_NAME);
      } else {
        f.database.prepare("UPDATE qm_items SET season_id = 2 WHERE item_id = ?").run(BOUGH_ID);
      }

      const state2 = await f.data.state(officer.id, DURING_WINDOW, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

      assert.deepEqual(state2.item_seasons, expected, `${mode}: repeat package item_seasons`);

      await run(f.d1, replayLegendaryRaid(1, OCTOBER));

      const decision = (await run(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(copy));

      assert.equal(decision?.state, "delivered", `${mode}: replay state`);
      assert.equal(decision?.winner, winner, `${mode}: replay winner`);
    } finally {
      f.database.close();
    }
  }
});

test("frozen precursor mapping preserves a name-only closed-season mapping after later remapping or id attachment", async () => {
  const { f, officer, opening } = await setupGuild();

  try {
    const winner = pickChainWinner(opening);

    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, ?, NULL, 'prized', 2)").run(BOUGH_NAME);
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, ?, NULL, 'prized', 2)").run(CAPE_NAME);

    const state1 = await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

    assert.deepEqual(state1.item_seasons, [
      { name: CAPE_NAME, season_id: 2 },
      { name: BOUGH_NAME, season_id: 2 },
    ]);

    f.database.prepare("UPDATE qm_items SET season_id = 1 WHERE item_id IS NULL AND name IN (?, ?)").run(BOUGH_NAME, CAPE_NAME);

    const state2 = await f.data.state(officer.id, DURING_WINDOW, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

    assert.deepEqual(state2.item_seasons, [
      { name: CAPE_NAME, season_id: 1 },
      { name: BOUGH_NAME, season_id: 2 },
    ]);

    f.database.prepare("UPDATE qm_items SET item_id = ?, season_id = 1 WHERE item_id IS NULL AND name = ?").run(BOUGH_ID, BOUGH_NAME);

    const state3 = await f.data.state(officer.id, DURING_WINDOW, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

    assert.deepEqual(state3.item_seasons, [
      { name: CAPE_NAME, season_id: 1 },
      { name: BOUGH_NAME, season_id: 2 },
    ]);

    const { copy, events } = chainDeliveryEvents(winner, "Creature-name");

    await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);
    await run(f.d1, replayLegendaryRaid(1, OCTOBER));

    const decision = (await run(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(copy));

    assert.equal(decision?.state, "closed_season");
    assert.equal(decision?.winner, null);
    assert.deepEqual(activeHolders(f), [winner]);
  } finally {
    f.database.close();
  }
});

test("frozen raid season and frozen closed-season mapping survive rollover and non-chain raids stay live", async () => {
  const { f, officer, opening } = await setupGuild();

  try {
    const winner = pickChainWinner(opening);

    f.database.prepare("UPDATE raids SET season_id = NULL WHERE id = 1").run();
    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 1)").run(BOUGH_ID, BOUGH_NAME);

    await f.data.state(officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

    const { copy, events } = chainDeliveryEvents(winner, "Creature-null-season");

    await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);

    f.database.exec(`UPDATE qm_seasons SET status = 'closed' WHERE id = 1;
      INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, ledger_revision)
        VALUES (3, 'New Open', 'open', 'new-seed', 'gm', '2026-10-01T00:00:00Z', 0);`);

    await run(f.d1, replayLegendaryRaid(1, OCTOBER));

    const decision = (await run(f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(copy));

    assert.equal(decision?.state, "delivered");
    assert.equal(decision?.winner, winner);
  } finally {
    f.database.close();
  }

  const closedCase = await setupGuild();

  try {
    const winner = pickChainWinner(closedCase.opening);

    closedCase.f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 2)").run(BOUGH_ID, BOUGH_NAME);

    await closedCase.f.data.state(closedCase.officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
    closedCase.f.database.prepare("UPDATE qm_items SET season_id = 1 WHERE item_id = ?").run(BOUGH_ID);

    const repeat = await closedCase.f.data.state(closedCase.officer.id, DURING_WINDOW, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

    assert.deepEqual(repeat.item_seasons, [{ item_id: BOUGH_ID, season_id: 2 }]);

    const { copy, events } = chainDeliveryEvents(winner, "Creature-closed-id");

    await closedCase.f.data.storeEvents(closedCase.officer, INSTALL_ONE, events, UPLOAD);
    await run(closedCase.f.d1, replayLegendaryRaid(1, OCTOBER));

    const decision = (await run(closedCase.f.d1, legendaryCopyDecisions(1))).get(decodeCopyKey(copy));

    assert.equal(decision?.state, "closed_season");
    assert.equal(decision?.winner, null);
  } finally {
    closedCase.f.database.close();
  }

  const nonChain = await setupGuild({ activateChain: false });

  try {
    nonChain.f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 1)").run(BOUGH_ID, BOUGH_NAME);
    nonChain.f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'ordinary', 1)").run(RING_ID, RING_NAME);

    await nonChain.f.data.state(nonChain.officer.id, FROZEN, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });
    nonChain.f.database.prepare("UPDATE qm_items SET season_id = 2 WHERE item_id IN (?, ?)").run(BOUGH_ID, RING_ID);

    const repeat = await nonChain.f.data.state(nonChain.officer.id, DURING_WINDOW, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

    assert.deepEqual(repeat.item_seasons, [
      { item_id: RING_ID, season_id: 2 },
      { item_id: BOUGH_ID, season_id: 2 },
    ]);
  } finally {
    nonChain.f.database.close();
  }
});
