import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { chainSnapshotSchema } from "../../src/domain/legendary-snapshot.ts";
import { indexCharacters } from "../../src/domain/addon-events.ts";
import { raidSnapshot, takeRaidSnapshots } from "../../src/domain/raid-snapshot.ts";
import { run } from "../run-effect.ts";
import { setPrized, startSeason } from "../../src/domain/quartermaster.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { interceptDatabase, award, claims, given, INSTALL_ONE, lootSeen, NAMES, openFixture, roster, UPLOAD, type Raider } from "./addon-fixture.ts";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

const decodeProposalInputs = Schema.decodeUnknownSync(looseStruct({ prized_version: Schema.String }));

const decodeString = Schema.decodeUnknownSync(Schema.String);

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const STARTED = "2026-09-18T17:05:00.000Z";

const need = (...members: readonly Raider[]) => members.map(member => ({ name: NAMES[member], claim: "main" as const }));

type Fixture = Awaited<ReturnType<typeof openFixture>>;

async function night(f: Fixture, item: { readonly slot: string; readonly item: string; readonly itemId: number; readonly quality?: number }, ledger: "ordinary" | "prized", group: string) {
  const officer = await f.device("officer");
  const decision = (await f.night()).decide(ledger, group, ["m1", "m2"]);

  await f.data.storeEvents(officer, INSTALL_ONE, [
    roster(1, 600, EVERYONE), lootSeen(2, 2340, "One", [item]), claims(3, 2390, { ...item, entries: need("m1", "m2") }),
    award(4, 2400, { ...item, order: 1, revision: f.revision(), ...decision.fields }), given(5, 2410, NAMES[decision.winner], item),
  ], UPLOAD);
  await f.settle();

  return f.awardStates();
}

test("must fail: an item put on the prized list after the raid start keeps the list of the start, in Data.lua and in the replay", async () => {
  const f = await openFixture();

  try {
    assert.equal(await run(f.d1, takeRaidSnapshots(STARTED)), 1, "the maintenance run saves the snapshot of the started raid");
    assert.equal(await run(f.d1, takeRaidSnapshots(STARTED)), 0, "once");
    await run(f.d1, setPrized({ member_id: "gm" }, { itemName: "Shield", prized: true, now: "2026-09-18T17:30:00.000Z" }));

    assert.deepEqual((await f.data.state(null, UPLOAD)).prized, ["Crown"], "Data.lua of the started raid keeps the prized list of its start");
    assert.deepEqual(await night(f, { slot: "S:1", item: "Shield", itemId: 5001 }, "ordinary", "main"), ["S:1 delivered"]);
    const inputs = decodeProposalInputs(JSON.parse(String(f.rows("SELECT proposal_inputs FROM qm_drops")[0]?.["proposal_inputs"])));

    assert.match(inputs.prized_version, /^[a-f0-9]{16}$/u, "the drop records the version of the prized list it used");
  } finally {
    f.database.close();
  }
});

test("must fail: a main character changed after the raid start keeps the main of the start", async () => {
  const f = await openFixture();

  try {
    await run(f.d1, takeRaidSnapshots(STARTED));
    f.database.prepare("UPDATE characters SET is_main = CASE id WHEN 9 THEN 1 ELSE 0 END WHERE member_id = 'm1'").run();

    assert.deepEqual(await night(f, { slot: "S:1", item: "Shield", itemId: 5001 }, "ordinary", "main"), ["S:1 delivered"], "the claim and the delivery of the main of the start count");
  } finally {
    f.database.close();
  }
});

test("must fail: qualification stays as it was at the raid start, also when attendance of older raids is added later", async () => {
  const f = await openFixture();

  try {
    await run(f.d1, takeRaidSnapshots(STARTED));

    for (let day = 1; day <= 6; day += 1) {
      f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, 'Old', 10, 'done')").run(100 + day, `2026-09-0${day}T17:00:00Z`, `2026-09-0${day}T19:00:00Z`);
      f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'm2', 2, 'present', 120, 'officer', ?)").run(100 + day, "2026-09-18T18:00:00.000Z");
    }

    assert.equal((await f.data.state(null, UPLOAD)).characters.find(row => row.name === NAMES.m2)?.qualified, false);
    assert.deepEqual(await night(f, { slot: "S:1", item: "Crown", itemId: 7001 }, "prized", "recruit main"), ["S:1 delivered"], "both claimants are recruits, as at the start");
  } finally {
    f.database.close();
  }
});

test("must fail: a Legendary drop that is not on the prized list is prized, and an award of the ordinary ledger for it is refused (rule 32)", async () => {
  const legendary = await openFixture();

  try {
    assert.deepEqual(await night(legendary, { slot: "L:1", item: "Unlisted Blade", itemId: 8001, quality: 5 }, "prized", "recruit main"), ["L:1 delivered"], "the replay uses the prized ledger for the quality in loot_seen");
    assert.equal(legendary.rows("SELECT prized FROM qm_drops")[0]?.["prized"], 1);
  } finally {
    legendary.database.close();
  }

  const epic = await openFixture();

  try {
    assert.deepEqual(await night(epic, { slot: "E:1", item: "Unlisted Blade", itemId: 8001, quality: 5 }, "ordinary", "main"), ["E:1 conflict"], "the addon used another ledger than the replay, so the bot refuses to book");
  } finally {
    epic.database.close();
  }
});

test("a prized item on the list by item_id matches in the replay even when its name differs", async () => {
  const f = await openFixture();

  try {
    f.database.exec("UPDATE qm_items SET item_id = 7001, quality = 4 WHERE name = 'Crown'");
    assert.deepEqual((await f.data.state(null, UPLOAD)).prized, [7001], "Data.lua lists the item_id of a seen item, not its name");
    assert.deepEqual(await night(f, { slot: "C:1", item: "Crown of Another Name", itemId: 7001 }, "prized", "recruit main"), ["C:1 delivered"]);
  } finally {
    f.database.close();
  }
});

test("must fail: an optional run gets no loot snapshot", async () => {
  const f = await openFixture();

  try {
    f.database.prepare("UPDATE raids SET is_optional = 1 WHERE id = 1").run();
    assert.equal(await run(f.d1, takeRaidSnapshots(STARTED)), 0, "an optional run is outside the loot system");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots"), 0);
  } finally {
    f.database.close();
  }
});

test("awards gives the same views with the roster of the state as with the roster that it reads, before and after the freeze, and reads no snapshot for it", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const item = { slot: "S:1", item: "Shield", itemId: 5001 };

    await f.data.storeEvents(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE), lootSeen(2, 2340, "One", [item]), claims(3, 2390, { ...item, entries: need("m1", "m2") }),
      award(4, 2400, { ...item, order: 1, revision: f.revision(), winner: NAMES.m1, ledger: "ordinary" }), given(5, 2410, NAMES.m1, item),
    ], UPLOAD);

    const live = (await f.d1.prepare("SELECT c.id, c.member_id, c.first_name, c.last_name, c.is_main FROM characters c JOIN members m ON m.id = c.member_id WHERE c.archived_at IS NULL AND m.left_at IS NULL AND m.rank IN ('gm','officer','raider','founding','trial','reserve')")
      .all<{ readonly id: number; readonly member_id: string; readonly first_name: string; readonly last_name: string; readonly is_main: number }>()).results;

    const known = indexCharacters(live);

    for (const at of ["2026-09-18T16:00:00.000Z", UPLOAD]) {
      const own = await f.settlement.awards(1, at);

      const passed = await f.settlement.awards(1, at, known, null);

      assert.deepEqual(passed, own, at);

      if (at === UPLOAD) assert.equal(own[0]?.given_to, NAMES.m1, "the delivery is matched through the roster");
    }

    assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots"), 1, "the read after the freeze saved the snapshot, and the live roster of the caller matched it");
  } finally {
    f.database.close();
  }
});

const PRE_START = "2026-09-18T16:40:00.000Z";

const PRE_START_LATER = "2026-09-18T16:45:00.000Z";

const RAID_START_ISO = "2026-09-18T17:00:00Z";

const RELEASE = "0.14.16";

const BOUGH_ID = 266_151;

const BOUGH_NAME = "Twisted Bough of the World Tree";

const FIXTURE_RAIDERS = ["m1", "m2", "m3", "m4"] as const;

const CHARACTER_OWNERS = new Set(["officer", "standin", "m1", "m2", "m3", "m4", "m5"]);

const openingSchema = Schema.Struct({ prized: Schema.Array(Schema.String) });

const storedSnapshotSchema = Schema.Struct({ legendary: Schema.optional(chainSnapshotSchema) });

const decodeOpening = Schema.decodeUnknownSync(openingSchema);

const decodeStoredSnapshot = Schema.decodeUnknownSync(storedSnapshotSchema);

interface QueryHooks {
  readonly beforeInsert?: (attempt: number, raw: D1Database) => Promise<void>;
  readonly beforeOpeningRead?: (attempt: number, raw: D1Database) => Promise<void>;
  readonly beforeLedgerValidation?: (attempt: number, raw: D1Database) => Promise<void>;
  readonly beforePositionBatch?: (attempt: number, raw: D1Database) => Promise<void>;
}

function wrapSnapshotDb(raw: D1Database, hooks: QueryHooks) {
  let inserts = 0;
  let openingReads = 0;
  let ledgerValidations = 0;
  let positionBatches = 0;

  const db = interceptDatabase(raw, {
    async beforeBatch(queries) {
      if (!queries.some(query => query.includes("INTO qm_legendary_positions"))) return;
      positionBatches += 1;
      await hooks.beforePositionBatch?.(positionBatches, raw);
    },
    async beforeRun(query) {
      if (!query.includes("INTO raid_loot_snapshots")) return;
      inserts += 1;
      await hooks.beforeInsert?.(inserts, raw);
    },
    async beforeFirst(query) {
      if (!query.includes("SELECT season_id FROM raids WHERE id = ?")) return;
      openingReads += 1;
      await hooks.beforeOpeningRead?.(openingReads, raw);
    },
    async beforeAll(query) {
      if (!query.includes("FROM qm_accounts WHERE season_id = ? AND ledger = 'prized' ORDER BY turn")) return;
      ledgerValidations += 1;
      await hooks.beforeLedgerValidation?.(ledgerValidations, raw);
    },
  });

  return { db, insertAttempts: () => inserts, ledgerValidations: () => ledgerValidations, positionBatches: () => positionBatches };
}

function openingPrized(f: Fixture, seasonId: number): readonly string[] {
  const value = f.rows("SELECT opening_order FROM qm_seasons WHERE id = ?", seasonId)[0]?.["opening_order"];

  return decodeOpening(JSON.parse(decodeString(value))).prized;
}

function position(candidate: { readonly member_id: string; readonly position: number }) {
  return [candidate.member_id, candidate.position];
}

function expectedPositions(
  opening: readonly string[],
  late: readonly string[] = [],
  owners: ReadonlySet<string> = CHARACTER_OWNERS,
): readonly (readonly [string, number])[] {
  return [...opening, ...late].flatMap((memberId, index) => (
    owners.has(memberId) ? [[memberId, index + 1] as const] : []
  ));
}

function flipPrizedOrder(f: Fixture, seasonId: number) {
  const opening = openingPrized(f, seasonId);
  const demoted = opening.find((id): id is Raider => FIXTURE_RAIDERS.some(member => member === id));
  const promoted = opening.toReversed().find((id): id is Raider => FIXTURE_RAIDERS.some(member => member === id));

  assert.ok(promoted !== undefined && demoted !== undefined && promoted !== demoted, "season opening must contain distinct fixture raiders");
  f.database.prepare("UPDATE qm_accounts SET credit_num = '3', credit_den = '1', turn = 901 WHERE season_id = ? AND ledger = 'prized' AND member_id = ?")
    .run(seasonId, promoted);
  f.database.prepare("UPDATE qm_accounts SET credit_num = '-3', credit_den = '1', turn = 999 WHERE season_id = ? AND ledger = 'prized' AND member_id = ?")
    .run(seasonId, demoted);

  return { promoted, demoted };
}

function applyCorrectedOpening(f: Fixture, seasonId: number, corrected: readonly string[]): void {
  f.database.prepare("UPDATE qm_seasons SET opening_order = json_set(opening_order, '$.prized', json(?)) WHERE id = ?")
    .run(JSON.stringify(corrected), seasonId);
  f.database.prepare("UPDATE qm_accounts SET turn = turn + ? WHERE season_id = ? AND ledger = 'prized'")
    .run(corrected.length, seasonId);

  for (const [index, memberId] of corrected.entries()) {
    f.database.prepare("UPDATE qm_accounts SET turn = ? WHERE season_id = ? AND ledger = 'prized' AND member_id = ?")
      .run(index + 1, seasonId, memberId);
  }
}

async function applyCorrectedOpeningAtomic(raw: D1Database, seasonId: number, corrected: readonly string[]): Promise<void> {
  assert.ok(raw.batch !== undefined, "test database adapter supports atomic batches");
  await raw.batch([
    raw.prepare("UPDATE qm_seasons SET opening_order = json_set(opening_order, '$.prized', json(?)) WHERE id = ?")
      .bind(JSON.stringify(corrected), seasonId),
    raw.prepare("UPDATE qm_accounts SET turn = -turn WHERE season_id = ? AND ledger = 'prized'")
      .bind(seasonId),
    ...corrected.map((memberId, index) => raw.prepare(`INSERT INTO qm_accounts (season_id, ledger, member_id, turn)
      VALUES (?, 'prized', ?, ?)
      ON CONFLICT(season_id, ledger, member_id) DO UPDATE SET turn = excluded.turn`)
      .bind(seasonId, memberId, index + 1)),
    raw.prepare("UPDATE qm_accounts SET turn = -turn + ? WHERE season_id = ? AND ledger = 'prized' AND turn < 0")
      .bind(corrected.length, seasonId),
  ]);
}

function activateLegendaryChain(f: Fixture): void {
  f.database.exec(`UPDATE raids SET status = 'planned' WHERE id = 1;
    UPDATE qm_chain_member_history SET at = '2026-09-01T00:00:00.000Z';
    UPDATE qm_chain_character_history SET at = '2026-09-01T00:00:00.000Z';`);
  f.database.prepare(`INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
    VALUES (1, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'gm', 'Synthetic test', '2026-09-12T00:00:00.000Z', '2026-09-15T00:00:00.000Z')`).run();
  f.database.prepare("INSERT INTO qm_chain_activation VALUES (1, 'gm', '2026-09-12T00:00:00.000Z', 'Synthetic check records')").run();
  f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, 4, 'prized', 1)").run(BOUGH_ID, BOUGH_NAME);

  for (const member of FIXTURE_RAIDERS) {
    f.database.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'opt_in', 'member', ?, '2026-09-12T00:00:00.000Z')")
      .run(member, member);
  }
}

function storedLegendary(f: Fixture, raidId = 1) {
  const payload = f.rows("SELECT payload FROM raid_loot_snapshots WHERE raid_id = ?", raidId)[0]?.["payload"];

  return decodeStoredSnapshot(JSON.parse(decodeString(payload))).legendary;
}

async function openInterceptedFixture(hooks: QueryHooks = {}) {
  let wrapper: ReturnType<typeof wrapSnapshotDb> | undefined;
  let active = false;

  const f = await openFixture({
    db(raw) {
      wrapper = wrapSnapshotDb(raw, {
        beforeInsert: async (attempt, base) => {
          if (active && hooks.beforeInsert !== undefined) await hooks.beforeInsert(attempt, base);
        },
        beforeOpeningRead: async (attempt, base) => {
          if (active && hooks.beforeOpeningRead !== undefined) await hooks.beforeOpeningRead(attempt, base);
        },
        beforeLedgerValidation: async (attempt, base) => {
          if (active && hooks.beforeLedgerValidation !== undefined) await hooks.beforeLedgerValidation(attempt, base);
        },
        beforePositionBatch: async (attempt, base) => {
          if (active && hooks.beforePositionBatch !== undefined) await hooks.beforePositionBatch(attempt, base);
        },
      });

      return wrapper.db;
    },
  });

  const officer = await f.device("officer", "2026-09-01T00:00:00.000Z");

  return {
    f,
    officer,
    arm: () => {
      active = true;
    },
    insertAttempts: () => wrapper?.insertAttempts() ?? 0,
    ledgerValidations: () => wrapper?.ledgerValidations() ?? 0,
    positionBatches: () => wrapper?.positionBatches() ?? 0,
  };
}

async function startSecondSeason(raw: D1Database) {
  const started = await run(raw, startSeason({ member_id: "officer" }, { name: "Season 2", seed: "unused", now: PRE_START }));

  assert.equal(started.outcome, "ok");
  assert.equal(started.value.season.id, 2);

  return started.value.orders.get("prized");
}

test("first Legendary snapshot retries when rollover moves the raid before insert and binds the new season package", async () => {
  let season2Opening: readonly string[] | undefined;

  const { f, officer, arm, insertAttempts } = await openInterceptedFixture({
    async beforeInsert(attempt, raw) {
      if (attempt !== 1) return;
      assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots"), 0, "no snapshot is stored when rollover runs");
      season2Opening = await startSecondSeason(raw);
    },
  });

  try {
    activateLegendaryChain(f);
    const season1Opening = openingPrized(f, 1);
    const { promoted } = flipPrizedOrder(f, 1);

    arm();
    const state = await f.data.state(officer.id, PRE_START, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

    assert.ok(season2Opening !== undefined);
    const season2Expected = expectedPositions(season2Opening);

    assert.notDeepEqual(season2Expected, expectedPositions(season1Opening, ["m5"]), "season 2 order differs from season 1");
    assert.equal(f.rows("SELECT season_id FROM raids WHERE id = 1")[0]?.["season_id"], 2, "raid moved to season 2");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 1);

    const saved = storedLegendary(f, 1);

    assert.ok(saved !== undefined);
    assert.equal(saved.precursor_seasons?.raid_season_id, 2, "stored snapshot records season 2");
    assert.deepEqual(saved.precursor_seasons?.by_id, [
      { item_id: BOUGH_ID, name: BOUGH_NAME, season_id: 1, status: "closed" },
    ], "stored precursor mapping reflects closed season 1");
    assert.deepEqual(saved.chains[0]?.candidates.map(position), season2Expected);

    assert.equal("precursor_seasons" in state, false, "frozen mapping does not leak to the addon wire");
    assert.equal(state.season?.id, 2, "returned package uses season 2");
    assert.equal(state.package_id, "p1-2", "returned package id binds to season 2");
    assert.deepEqual(state.snapshot, { id: "snapshot-1", version: 3 });
    assert.deepEqual(state.chains?.[0]?.candidates.map(position), season2Expected);
    assert.equal(state.ledgers.prized.every(entry => entry.credit === "0/1"), true, "returned package uses reset season 2 credits");
    assert.equal(state.ledgers.prized.find(entry => entry.turn === 1)?.name, NAMES[promoted], "promoted raider leads season 2 prized ledger");
    assert.deepEqual(state.item_seasons, [{ item_id: BOUGH_ID, season_id: 1 }]);
    assert.deepEqual(
      f.rows("SELECT raid_id, install_id, package_id, snapshot_id FROM qm_chain_packages WHERE raid_id = 1"),
      [{ raid_id: 1, install_id: INSTALL_ONE, package_id: "p1-2", snapshot_id: "snapshot-1" }],
      "stored package binding uses season 2",
    );
    assert.equal(insertAttempts(), 2, "stale season 1 insert is skipped and season 2 insert succeeds");

    const repeated = await f.data.state(officer.id, PRE_START_LATER, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

    assert.equal(insertAttempts(), 2, "repeat package read reuses the stored snapshot");
    assert.equal(repeated.package_id, "p1-2");
    assert.deepEqual(repeated.season, state.season);
    assert.deepEqual(repeated.chains, state.chains);
    assert.deepEqual(repeated.ledgers, state.ledgers);
    assert.deepEqual(repeated.item_seasons, state.item_seasons);
  } finally {
    f.database.close();
  }
});

test("first Legendary snapshot retries across NULL raid season fallback transitions", async () => {
  let season2Opening: readonly string[] | undefined;

  const rolloverCase = await openInterceptedFixture({
    async beforeInsert(attempt, raw) {
      if (attempt !== 1) return;
      season2Opening = await startSecondSeason(raw);
    },
  });

  try {
    activateLegendaryChain(rolloverCase.f);
    flipPrizedOrder(rolloverCase.f, 1);
    rolloverCase.f.database.exec("UPDATE raids SET season_id = NULL WHERE id = 1");

    rolloverCase.arm();
    const state = await rolloverCase.f.data.state(rolloverCase.officer.id, PRE_START, { raidId: 1, installId: INSTALL_ONE, addonVersion: RELEASE });

    assert.ok(season2Opening !== undefined);
    assert.equal(rolloverCase.insertAttempts(), 2);
    assert.equal(rolloverCase.f.rows("SELECT season_id FROM raids WHERE id = 1")[0]?.["season_id"], null, "unassigned raid stays NULL while open season moves");
    assert.equal(storedLegendary(rolloverCase.f, 1)?.precursor_seasons?.raid_season_id, 2);
    assert.equal(state.package_id, "p1-2");
    assert.equal(state.season?.id, 2);
    assert.deepEqual(state.chains?.[0]?.candidates.map(position), expectedPositions(season2Opening));
  } finally {
    rolloverCase.f.database.close();
  }

  const closeCase = await openInterceptedFixture({
    async beforeInsert(attempt, raw) {
      if (attempt === 1) await raw.prepare("UPDATE qm_seasons SET status = 'closed' WHERE id = 1").run();
    },
  });

  try {
    activateLegendaryChain(closeCase.f);
    closeCase.f.database.exec("UPDATE raids SET season_id = NULL WHERE id = 1");

    closeCase.arm();
    const snapshot = await run(closeCase.f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START));

    assert.equal(closeCase.insertAttempts(), 2);
    assert.equal(snapshot?.legendary?.precursor_seasons?.raid_season_id, null);
    assert.equal(storedLegendary(closeCase.f, 1)?.precursor_seasons?.raid_season_id, null);
  } finally {
    closeCase.f.database.close();
  }

  const { database, d1: raw } = openMigratedDatabase();
  let firstSeasonOpening: readonly string[] | undefined;

  try {
    database.exec(`INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
        ('gm', 'gm', 'gm', '[]', '2026-01-01T00:00:00Z'),
        ('m1', 'm1', 'raider', '[]', '2026-01-01T00:00:00Z'),
        ('m2', 'm2', 'raider', '[]', '2026-01-01T00:00:00Z');
      INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
        (1, 'm1', 'Alder', 'Stone', 'warrior', 'arms', 'melee', 1),
        (2, 'm2', 'Birch', 'Vale', 'warrior', 'arms', 'melee', 1);
      INSERT INTO raids (id, starts_at, ends_at, instance, size, status, season_id)
        VALUES (1, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'planned', NULL);
      UPDATE qm_chain_member_history SET at = '2026-09-01T00:00:00.000Z';
      UPDATE qm_chain_character_history SET at = '2026-09-01T00:00:00.000Z';
      INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
        VALUES (1, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'gm', 'Synthetic test', '2026-09-12T00:00:00.000Z', '2026-09-15T00:00:00.000Z');
      INSERT INTO qm_chain_activation VALUES (1, 'gm', '2026-09-12T00:00:00.000Z', 'Synthetic check records');`);

    const wrapped = wrapSnapshotDb(raw, {
      async beforeInsert(attempt, base) {
        if (attempt !== 1) return;
        const started = await run(base, startSeason({ member_id: "gm" }, { name: "Season 1", seed: "fixed", now: PRE_START }));

        assert.equal(started.outcome, "ok");
        firstSeasonOpening = started.value.orders.get("prized");
      },
    });

    const snapshot = await run(wrapped.db, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START));

    assert.ok(firstSeasonOpening !== undefined);
    assert.equal(wrapped.insertAttempts(), 2, "unassigned NULL snapshot retries after first season opens");
    assert.equal(snapshot?.legendary?.precursor_seasons?.raid_season_id, 1);
    assert.deepEqual(snapshot?.legendary?.chains[0]?.candidates.map(position), firstSeasonOpening.flatMap((memberId, index) => (memberId === "gm" ? [] : [[memberId, index + 1] as const])));
  } finally {
    database.close();
  }
});

test("first Legendary snapshot honors a snapshot stored concurrently before insert", async () => {
  const concurrentAt = "2026-09-18T16:40:01.000Z";
  let season2Opening: readonly string[] | undefined;

  const { f, arm, insertAttempts } = await openInterceptedFixture({
    async beforeInsert(attempt, raw) {
      if (attempt !== 1) return;
      season2Opening = await startSecondSeason(raw);
      await run(raw, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, concurrentAt));
    },
  });

  try {
    activateLegendaryChain(f);
    flipPrizedOrder(f, 1);
    arm();

    const snapshot = await run(f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START));

    assert.ok(season2Opening !== undefined);
    assert.equal(insertAttempts(), 1, "caller stops without retrying once the concurrent snapshot exists");
    assert.equal(f.rows("SELECT taken_at FROM raid_loot_snapshots WHERE raid_id = 1")[0]?.["taken_at"], concurrentAt);
    assert.equal(snapshot?.legendary?.precursor_seasons?.raid_season_id, 2);
    assert.deepEqual(snapshot?.legendary?.chains[0]?.candidates.map(position), expectedPositions(season2Opening));
  } finally {
    f.database.close();
  }
});

test("first Legendary snapshot stops retrying and rejects when the raid season changes on every insert", async () => {
  const { f, arm, insertAttempts } = await openInterceptedFixture({
    async beforeInsert(attempt, raw) {
      const nextSeason = attempt + 1;
      const opening = openingPrized(f, 1);

      await raw.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (?, ?, 'closed', 'seed', 'gm', ?, ?)")
        .bind(nextSeason, `Season ${nextSeason}`, PRE_START, JSON.stringify({ ordinary: opening, prized: opening, offspec: opening })).run();
      await raw.prepare("UPDATE raids SET season_id = ? WHERE id = 1").bind(nextSeason).run();
    },
  });

  try {
    activateLegendaryChain(f);
    arm();

    await assert.rejects(
      run(f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START)),
      /changed during every freeze of raid 1/u,
    );
    assert.equal(insertAttempts(), 3, "retry loop stops after the bounded attempt limit");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 0);
  } finally {
    f.database.close();
  }
});

function addLateRecruit(f: Fixture, memberId: string, characterId: number, joinedAt: string, accountTurn?: number): void {
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'trial', '[]', ?)")
    .run(memberId, memberId, joinedAt);
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'Late', 'warrior', 'arms', 'melee', 1)")
    .run(characterId, memberId, memberId.toUpperCase());
  f.database.prepare("UPDATE qm_chain_member_history SET at = ? WHERE member_id = ?").run(joinedAt, memberId);
  f.database.prepare("UPDATE qm_chain_character_history SET at = ? WHERE member_id = ?").run(joinedAt, memberId);

  if (accountTurn !== undefined) {
    f.database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, turn) VALUES (2, 'prized', ?, ?)")
      .run(memberId, accountTurn);
  }
}

test("first Legendary snapshot cannot save a stale order when a checked corrected opening arrives during the freeze", async () => {
  for (const phase of ["beforeOpeningRead", "beforeInsert"] as const) {
    let corrected: readonly string[] = [];

    const fixture = await openSeason2FreezeFixture({
      async [phase](attempt: number) {
        if (attempt === 1) applyCorrectedOpening(fixture.f, 2, corrected);
      },
    });

    const { f } = fixture;

    try {
      corrected = fixture.initial.toReversed();
      assert.notDeepEqual(corrected, fixture.initial);
      fixture.arm();

      const snapshot = await run(f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START));
      assert.equal(fixture.insertAttempts(), 2, phase);
      assert.deepEqual(snapshot?.legendary?.chains[0]?.candidates.map(position), expectedPositions(corrected), phase);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 1);
    } finally {
      f.database.close();
    }
  }
});

async function openSeason2FreezeFixture(hooks: QueryHooks = {}) {
  const fixture = await openInterceptedFixture(hooks);
  const { f } = fixture;

  activateLegendaryChain(f);
  const started = await run(f.d1, startSeason({ member_id: "officer" }, { name: "Season 2", seed: "unused", now: "2026-09-18T16:00:00.000Z" }));

  assert.equal(started.outcome, "ok");
  const initial = openingPrized(f, 2);

  return { ...fixture, initial };
}

test("first Legendary snapshot retries when a checked opening correction commits atomically before ledger validation", async () => {
  for (const target of [
    { label: "assign", trigger: 1 },
    { label: "read", trigger: 2 },
  ] as const) {
    let corrected: readonly string[] = [];

    const fixture = await openSeason2FreezeFixture({
      async beforeLedgerValidation(attempt, base) {
        if (attempt === target.trigger) await applyCorrectedOpeningAtomic(base, 2, corrected);
      },
    });

    try {
      corrected = fixture.initial.toReversed();
      assert.notDeepEqual(corrected, fixture.initial, target.label);
      fixture.arm();

      const snapshot = await run(fixture.f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START));
      const expected = expectedPositions(corrected);

      assert.equal(fixture.f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 1, target.label);
      assert.equal(fixture.insertAttempts(), 1, target.label);
      assert.equal(snapshot?.legendary?.precursor_seasons?.raid_season_id, 2, target.label);
      assert.deepEqual(snapshot?.legendary?.chains[0]?.candidates.map(position), expected, target.label);
      assert.deepEqual(storedLegendary(fixture.f, 1)?.chains[0]?.candidates.map(position), expected, target.label);
    } finally {
      fixture.f.database.close();
    }
  }
});

test("first Legendary snapshot rejects unchanged invalid opening, hides no unrelated error, honors concurrent snapshot, and bounds retries before ledger validation", async () => {
  const invalid = await openSeason2FreezeFixture();

  try {
    const mismatched = invalid.initial.toReversed();

    assert.notDeepEqual(mismatched, invalid.initial);
    invalid.f.database.prepare("UPDATE qm_seasons SET opening_order = json_set(opening_order, '$.prized', json(?)) WHERE id = 2")
      .run(JSON.stringify(mismatched));
    invalid.arm();

    await assert.rejects(
      run(invalid.f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START)),
      /Saved opening order for season 2 does not match its starting prized ledger turns/u,
    );
    assert.equal(invalid.ledgerValidations(), 1, "unchanged invalid opening rejects without retrying");
    assert.equal(invalid.insertAttempts(), 0);
    assert.equal(invalid.f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 0);
  } finally {
    invalid.f.database.close();
  }

  let unrelatedCorrected: readonly string[] = [];

  const unrelated = await openSeason2FreezeFixture({
    async beforeLedgerValidation(attempt, base) {
      if (attempt !== 1) return;
      await applyCorrectedOpeningAtomic(base, 2, unrelatedCorrected);
      throw new Error("synthetic ledger read failure");
    },
  });

  try {
    unrelatedCorrected = unrelated.initial.toReversed();
    unrelated.arm();

    await assert.rejects(
      run(unrelated.f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START)),
      /synthetic ledger read failure/u,
    );
    assert.equal(unrelated.ledgerValidations(), 1, "unrelated error rethrows even after a concurrent opening change");
    assert.equal(unrelated.insertAttempts(), 0);
    assert.equal(unrelated.f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 0);
  } finally {
    unrelated.f.database.close();
  }

  const concurrentAt = "2026-09-18T16:40:01.000Z";
  let concurrentCorrected: readonly string[] = [];

  const concurrent = await openSeason2FreezeFixture({
    async beforeLedgerValidation(attempt, base) {
      if (attempt !== 1) return;
      await applyCorrectedOpeningAtomic(base, 2, concurrentCorrected);
      await run(base, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, concurrentAt));
    },
  });

  try {
    concurrentCorrected = concurrent.initial.toReversed();
    concurrent.arm();

    const snapshot = await run(concurrent.f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START));

    assert.equal(concurrent.ledgerValidations(), 1, "caller stops without retrying when a concurrent snapshot is already saved");
    assert.equal(concurrent.insertAttempts(), 0);
    assert.equal(concurrent.f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 1);
    assert.equal(concurrent.f.rows("SELECT taken_at FROM raid_loot_snapshots WHERE raid_id = 1")[0]?.["taken_at"], concurrentAt);
    assert.deepEqual(snapshot?.legendary?.chains[0]?.candidates.map(position), expectedPositions(concurrentCorrected));
  } finally {
    concurrent.f.database.close();
  }

  let rotating: readonly string[] = [];

  const exhausted = await openSeason2FreezeFixture({
    async beforeLedgerValidation(_attempt, base) {
      const [first, ...rest] = rotating;

      assert.ok(first !== undefined && rest.length > 0);
      rotating = [...rest, first];
      await applyCorrectedOpeningAtomic(base, 2, rotating);
    },
  });

  try {
    rotating = exhausted.initial;
    assert.ok(rotating.length >= 4, "fixture has enough members for distinct rotations across all attempts");
    exhausted.arm();

    await assert.rejects(
      run(exhausted.f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START)),
      /changed during every freeze of raid 1/u,
    );
    assert.equal(exhausted.ledgerValidations(), 3, "retry loop stops after the bounded attempt limit");
    assert.equal(exhausted.insertAttempts(), 0);
    assert.equal(exhausted.f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 0);
  } finally {
    exhausted.f.database.close();
  }
});

test("first Legendary snapshot saves one corrected order when a checked correction promotes a pending late recruit", async () => {
  const savedAt = "2026-09-18T16:03:00.000Z";
  const owners = new Set([...CHARACTER_OWNERS, "l0", "l1", "l2", "l3"]);

  for (const scenario of [
    { label: "beforeOpeningRead", hook: "beforeOpeningRead", append: false, expectedInserts: 2, expectedBatches: 1 },
    { label: "beforePositionBatch", hook: "beforePositionBatch", append: false, expectedInserts: 1, expectedBatches: 2 },
    { label: "beforeLedgerValidationAppend", hook: "beforeLedgerValidation", append: true, expectedInserts: 1, expectedBatches: 2 },
  ] as const) {
    let corrected: readonly string[] = [];

    const fixture = await openSeason2FreezeFixture({
      async [scenario.hook](attempt: number, base: D1Database) {
        if (attempt === 1) await applyCorrectedOpeningAtomic(base, 2, corrected);
      },
    });

    const { f, initial } = fixture;

    try {
      const [first, ...rest] = initial;

      assert.ok(first !== undefined);
      corrected = scenario.append ? [...initial, "l2"] : [first, "l2", ...rest];
      addLateRecruit(f, "l0", 30, "2026-09-18T16:02:00.000Z");
      f.database.prepare("INSERT INTO qm_legendary_positions (season_id, member_id, seq, basis, recorded_at) VALUES (2, 'l0', 1, 'raid_rank', ?)")
        .run(savedAt);
      addLateRecruit(f, "l1", 31, "2026-09-18T16:05:00.000Z");
      addLateRecruit(f, "l2", 32, "2026-09-18T16:10:00.000Z");
      addLateRecruit(f, "l3", 33, "2026-09-18T16:15:00.000Z", initial.length + 1);
      fixture.arm();

      const snapshot = await run(f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START));
      const expected = expectedPositions(corrected, ["l0", "l1", "l3"], owners);

      assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 1, scenario.label);
      assert.equal(fixture.insertAttempts(), scenario.expectedInserts, scenario.label);
      assert.equal(fixture.positionBatches(), scenario.expectedBatches, scenario.label);
      assert.equal(snapshot?.legendary?.precursor_seasons?.raid_season_id, 2, scenario.label);
      assert.deepEqual(
        snapshot?.legendary?.chains[0]?.candidates.map(position),
        expected,
        scenario.label,
      );
      assert.deepEqual(storedLegendary(f, 1), snapshot?.legendary, scenario.label);
      assert.deepEqual(
        f.rows("SELECT member_id, seq, basis, recorded_at FROM qm_legendary_positions WHERE season_id = 2 ORDER BY seq"),
        [
          { member_id: "l0", seq: 1, basis: "raid_rank", recorded_at: savedAt },
          { member_id: "l1", seq: 2, basis: "raid_rank", recorded_at: PRE_START },
          { member_id: "l3", seq: 3, basis: "enrolled", recorded_at: PRE_START },
        ],
        scenario.label,
      );
      assert.throws(
        () => f.database.prepare("INSERT INTO qm_legendary_positions (season_id, member_id, seq, basis, recorded_at) VALUES (2, 'l2', 4, 'raid_rank', ?)").run(PRE_START),
        /Opening order members cannot be inserted as late Legendary positions/u,
        scenario.label,
      );

      const repeated = await run(f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START_LATER));

      assert.deepEqual(repeated, snapshot, scenario.label);
      assert.equal(fixture.insertAttempts(), scenario.expectedInserts, scenario.label);
      assert.equal(fixture.positionBatches(), scenario.expectedBatches, scenario.label);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 1, scenario.label);
    } finally {
      f.database.close();
    }
  }
});

test("first Legendary snapshot guards invalid openings, unrelated errors, concurrent snapshots, ABA reverts, and bounded retries before late position batch", async () => {
  const savedAt = "2026-09-18T16:03:00.000Z";
  const savedRow = [{ member_id: "l0", seq: 1, basis: "raid_rank", recorded_at: savedAt }];
  const owners = new Set([...CHARACTER_OWNERS, "l0", "l1", "l2"]);

  const seedLate = (f: Fixture) => {
    addLateRecruit(f, "l0", 30, "2026-09-18T16:02:00.000Z");
    f.database.prepare("INSERT INTO qm_legendary_positions (season_id, member_id, seq, basis, recorded_at) VALUES (2, 'l0', 1, 'raid_rank', ?)")
      .run(savedAt);
    addLateRecruit(f, "l1", 31, "2026-09-18T16:05:00.000Z");
    addLateRecruit(f, "l2", 32, "2026-09-18T16:10:00.000Z");
  };

  const invalid = await openSeason2FreezeFixture();

  try {
    seedLate(invalid.f);
    invalid.f.database.prepare("UPDATE qm_seasons SET opening_order = json_set(opening_order, '$.prized', json(?)) WHERE id = 2")
      .run(JSON.stringify([...invalid.initial, "l2"]));
    invalid.arm();

    await assert.rejects(
      run(invalid.f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START)),
      /Saved opening order for season 2 contains a member without a prized ledger account/u,
    );
    assert.equal(invalid.positionBatches(), 0, "unchanged invalid opening fails before late batch");
    assert.equal(invalid.f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 0);
    assert.deepEqual(invalid.f.rows("SELECT member_id, seq, basis, recorded_at FROM qm_legendary_positions WHERE season_id = 2 ORDER BY seq"), savedRow);
  } finally {
    invalid.f.database.close();
  }

  let unrelatedCorrected: readonly string[] = [];

  const unrelated = await openSeason2FreezeFixture({
    async beforePositionBatch(attempt, base) {
      if (attempt !== 1) return;
      await applyCorrectedOpeningAtomic(base, 2, unrelatedCorrected);
      throw new Error("synthetic position batch failure");
    },
  });

  try {
    seedLate(unrelated.f);
    unrelatedCorrected = [...unrelated.initial, "l2"];
    unrelated.arm();

    await assert.rejects(
      run(unrelated.f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START)),
      /synthetic position batch failure/u,
    );
    assert.equal(unrelated.positionBatches(), 1, "unrelated batch error rethrows without retrying");
    assert.equal(unrelated.insertAttempts(), 0);
    assert.equal(unrelated.f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 0);
    assert.deepEqual(unrelated.f.rows("SELECT member_id, seq, basis, recorded_at FROM qm_legendary_positions WHERE season_id = 2 ORDER BY seq"), savedRow);
  } finally {
    unrelated.f.database.close();
  }

  const concurrentAt = "2026-09-18T16:40:01.000Z";
  let concurrentCorrected: readonly string[] = [];

  const concurrent = await openSeason2FreezeFixture({
    async beforePositionBatch(attempt, base) {
      if (attempt !== 1) return;
      await applyCorrectedOpeningAtomic(base, 2, concurrentCorrected);
      await run(base, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, concurrentAt));
    },
  });

  try {
    seedLate(concurrent.f);
    const [first, ...rest] = concurrent.initial;

    assert.ok(first !== undefined);
    concurrentCorrected = [first, "l2", ...rest];
    concurrent.arm();

    const snapshot = await run(concurrent.f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START));

    assert.equal(concurrent.positionBatches(), 1, "caller stops without retrying when a concurrent snapshot exists");
    assert.equal(concurrent.insertAttempts(), 0);
    assert.equal(concurrent.f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 1);
    assert.equal(concurrent.f.rows("SELECT taken_at FROM raid_loot_snapshots WHERE raid_id = 1")[0]?.["taken_at"], concurrentAt);
    assert.deepEqual(snapshot?.legendary?.chains[0]?.candidates.map(position), expectedPositions(concurrentCorrected, ["l0", "l1"], owners));
    assert.deepEqual(
      concurrent.f.rows("SELECT member_id, seq, basis, recorded_at FROM qm_legendary_positions WHERE season_id = 2 ORDER BY seq"),
      [...savedRow, { member_id: "l1", seq: 2, basis: "raid_rank", recorded_at: concurrentAt }],
    );
  } finally {
    concurrent.f.database.close();
  }

  let abaInitial: readonly string[] = [];
  let abaPromoted: readonly string[] = [];

  const aba = await openSeason2FreezeFixture({
    async beforeOpeningRead(attempt, base) {
      if (attempt === 1) await applyCorrectedOpeningAtomic(base, 2, abaPromoted);
    },
    async beforePositionBatch(attempt, base) {
      if (attempt === 1) await applyCorrectedOpeningAtomic(base, 2, abaInitial);
    },
  });

  try {
    seedLate(aba.f);
    abaInitial = aba.initial;
    abaPromoted = [...aba.initial, "l2"];
    aba.arm();

    await assert.rejects(
      run(aba.f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START)),
      /Saved opening order for season 2 changed before late Legendary positions were saved/u,
    );
    assert.equal(aba.insertAttempts(), 0, "ABA revert does not save a snapshot missing pending late recruits");
    assert.equal(aba.f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 0);
    assert.deepEqual(aba.f.rows("SELECT member_id, seq, basis, recorded_at FROM qm_legendary_positions WHERE season_id = 2 ORDER BY seq"), savedRow);
  } finally {
    aba.f.database.close();
  }

  let rotating: readonly string[] = [];

  const exhausted = await openSeason2FreezeFixture({
    async beforePositionBatch(_attempt, base) {
      const [first, ...rest] = rotating;

      assert.ok(first !== undefined && rest.length > 0);
      rotating = [...rest, first];
      await applyCorrectedOpeningAtomic(base, 2, rotating);
    },
  });

  try {
    seedLate(exhausted.f);
    rotating = [...exhausted.initial, "l2"];
    exhausted.arm();

    await assert.rejects(
      run(exhausted.f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START)),
      /changed during every freeze of raid 1/u,
    );
    assert.equal(exhausted.positionBatches(), 3, "retry loop stops after the bounded attempt limit");
    assert.equal(exhausted.insertAttempts(), 0);
    assert.equal(exhausted.f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 0);
    assert.deepEqual(exhausted.f.rows("SELECT member_id, seq, basis, recorded_at FROM qm_legendary_positions WHERE season_id = 2 ORDER BY seq"), savedRow);
  } finally {
    exhausted.f.database.close();
  }
});

test("ordinary snapshot without active Legendary chains still inserts once when rollover runs before insert", async () => {
  const { f, arm, insertAttempts } = await openInterceptedFixture({
    async beforeInsert(attempt, raw) {
      if (attempt !== 1) return;
      await startSecondSeason(raw);
    },
  });

  try {
    f.database.exec("UPDATE raids SET status = 'planned' WHERE id = 1");
    arm();

    const snapshot = await run(f.d1, raidSnapshot({ id: 1, startsAt: RAID_START_ISO }, PRE_START));

    assert.equal(insertAttempts(), 1, "ordinary raid snapshot inserts once without Legendary retry");
    assert.equal(snapshot?.legendary, undefined);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 1"), 1);
  } finally {
    f.database.close();
  }
});
