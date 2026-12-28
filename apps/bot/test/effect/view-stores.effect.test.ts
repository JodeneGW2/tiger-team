import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { rejectingDb } from "../d1-fault-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { D1Database } from "@tiger/core/d1-types";
import { countD1, openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { AutocompleteStore } from "../../src/stores/autocomplete-store.ts";
import { GuildFactsStore } from "../../src/stores/guild-facts-store.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { LootViewStore } from "../../src/stores/loot-view-store.ts";
import { PrepDraftStore } from "../../src/stores/prep-draft-store.ts";
import { RaidViewStore } from "../../src/stores/raid-view-store.ts";

const NOW = "2026-10-10T18:00:00.000Z";

const WINDOW = "2026-09-10T18:00:00.000Z";

const OFFICER_ID = "800000000000000001";

const RAIDER_ID = "800000000000000002";

const TRIAL_ID = "800000000000000003";

const FORMER_ID = "800000000000000004";

const DM_CHANNEL_ID = "810000000000000001";

function throwingDb(cause: SyntheticFault): D1Database {
  return {
    prepare() {
      throw cause;
    },
  };
}

function seedCoreWorld(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare(`INSERT INTO members (id, display_name, rank, duties, joined_at, left_at, founding, crew) VALUES
    (?, 'Officer One', 'officer', '["raid_lead"]', '2026-01-01T00:00:00.000Z', NULL, 1, 'onyx'),
    (?, 'Raider Two', 'raider', '[]', '2026-10-01T00:00:00.000Z', NULL, 0, 'amber'),
    (?, 'Trial Three', 'trial', '[]', '2026-10-05T00:00:00.000Z', NULL, 0, NULL),
    (?, 'Former Four', 'raider', '[]', '2026-02-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z', 0, NULL)`).run(
    OFFICER_ID,
    RAIDER_ID,
    TRIAL_ID,
    FORMER_ID,
  );

  database.prepare(`INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES
    (1, ?, 'Alden', 'Shield', 'warrior', 'protection', 'tank', 1, NULL),
    (2, ?, 'Bram', 'Spark', 'mage', 'frost', 'ranged', 1, NULL),
    (3, ?, 'Bram', 'Alt', 'rogue', 'combat', 'melee', 0, '2026-09-01T00:00:00.000Z'),
    (4, ?, 'Cora', 'Leaf', 'druid', 'restoration', 'healer', 1, NULL)`).run(
    OFFICER_ID,
    RAIDER_ID,
    RAIDER_ID,
    TRIAL_ID,
  );

  database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(
    DM_CHANNEL_ID,
    OFFICER_ID,
    NOW,
  );

  database.prepare(`INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, event_id, held_until) VALUES
    (10, '2026-10-08T01:00:00.000Z', '2026-10-08T04:00:00.000Z', 'Vault', 'Vault Clear', 40, 0, 'done', 'evt-10', NULL),
    (11, '2026-10-12T01:00:00.000Z', '2026-10-12T04:00:00.000Z', 'Vault', 'Vault Next', 40, 0, 'planned', 'evt-11', NULL),
    (12, '2026-10-12T01:00:00.000Z', '2026-10-12T04:00:00.000Z', 'Spire', 'Spire Overlap', 20, 1, 'planned', NULL, NULL),
    (13, '2026-10-15T01:00:00.000Z', '2026-10-15T04:00:00.000Z', 'Citadel', '', 40, 0, 'planned', NULL, '2026-10-14T00:00:00.000Z')`).run();

  database.prepare(`INSERT INTO raid_bosses (raid_id, boss, position, status, pulls, killed_at) VALUES
    (10, 'Iron Warden', 1, 'killed', 2, '2026-10-08T02:00:00.000Z'),
    (11, 'Iron Warden', 1, 'progress', 0, NULL)`).run();

  database.prepare(`INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES
    (10, ?, 1, 'in', ?, 'roster'),
    (10, ?, 2, 'late', ?, 'roster'),
    (11, ?, 1, 'in', ?, 'roster')`).run(OFFICER_ID, NOW, RAIDER_ID, NOW, OFFICER_ID, NOW);

  database.prepare(`INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES
    (10, ?, 1, 'present', 180, ?, ?, 'officer')`).run(OFFICER_ID, OFFICER_ID, NOW);
}

layer(TestStoresLayer, { buildPerTest: true })("GuildFactsStore", suite => {
  suite.effect("reads raid overview, roster, members, applications, and viewer lookups", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* GuildFactsStore;
      seedCoreWorld(database);
      database.prepare(`INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at)
        VALUES (1, '820000000000000001', 'applicant_one', '{}', '{}', 'fallback', 'v1', 'open', ?)`).run(NOW);
      database.prepare(`INSERT INTO trial_reviews (id, member_id, status, created_at, updated_at)
        VALUES (1, ?, 'open', ?, ?)`).run(TRIAL_ID, NOW, NOW);

      const overview = yield* store.readRaidOverview({ now: NOW, window: WINDOW, filter: null, limit: 15 });

      assert.strictEqual(overview.totals?.held, 1);
      assert.strictEqual(overview.totals?.upcoming, 2);
      assert.strictEqual(overview.past.length, 1);
      assert.strictEqual(overview.past[0]?.attended, 1);
      assert.strictEqual(overview.upcoming.length, 2);
      assert.strictEqual(overview.bosses.length, 2);

      const roster = yield* store.readRosterCounts();

      assert.deepStrictEqual(roster.map(row => row.rank).sort(), ["officer", "raider", "trial"]);

      const named = yield* store.readNamedMemberSource();

      assert.strictEqual(named.members.length, 3);
      assert.strictEqual(named.characters.length, 4);

      const activeChars = yield* store.readActiveCharactersForMembers([RAIDER_ID]);

      assert.deepStrictEqual(activeChars.map(row => row.id), [2]);

      const appCounts = yield* store.readOfficerApplicationCounts();

      assert.deepStrictEqual(appCounts.applications, [{ status: "open", applications: 1 }]);
      assert.strictEqual(appCounts.openTrialReviews, 1);

      const memberWindow = yield* store.readMemberWindow(WINDOW, 15);

      assert.strictEqual(memberWindow.joined.length, 2);
      assert.strictEqual(memberWindow.trials.length, 1);
      assert.strictEqual(memberWindow.leftInWindow, 1);
      assert.strictEqual(memberWindow.crews.length, 2);

      const page = yield* store.readRosterPage(0, 1);

      assert.strictEqual(page.length, 2);

      assert.deepStrictEqual(yield* store.readCaller(OFFICER_ID), { rank: "officer", lead: 1 });
      assert.strictEqual(yield* store.readCaller(FORMER_ID), null);
      assert.strictEqual(yield* store.isDmChannel(DM_CHANNEL_ID, OFFICER_ID), true);
      assert.strictEqual(yield* store.isDmChannel(DM_CHANNEL_ID, RAIDER_ID), false);
      assert.strictEqual(yield* store.readCallerRank(RAIDER_ID), "raider");
      assert.deepStrictEqual(yield* store.readMainCharacter(OFFICER_ID), { name: "Alden Shield", className: "warrior", role: "tank" });
      assert.strictEqual(yield* store.isFoundingMember(OFFICER_ID), true);
      assert.strictEqual(yield* store.isFoundingMember(RAIDER_ID), false);
    }));

  suite.effect("maps sync and async failures to D1Failed", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const syncCause = new SyntheticFault({ stage: "guild-facts-sync" });
      const asyncCause = new SyntheticFault({ stage: "guild-facts-async" });

      const syncExit = yield* Effect.exit(
        Effect.flatMap(GuildFactsStore, store => store.readRosterCounts()).pipe(Effect.provide(GuildFactsStore.layer(throwingDb(syncCause)))),
      );

      assert.strictEqual(expectD1Failure(syncExit, "guild-facts.readRosterCounts").cause, syncCause);

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(GuildFactsStore, store => store.isDmChannel(DM_CHANNEL_ID, OFFICER_ID)).pipe(Effect.provide(GuildFactsStore.layer(rejectingDb(d1, asyncCause)))),
      );

      assert.strictEqual(expectD1Failure(asyncExit, "guild-facts.isDmChannel").cause, asyncCause);
    }));
});

layer(TestStoresLayer, { buildPerTest: true })("RaidViewStore", suite => {
  suite.effect("reads raid, signup, attendance, prep, review, and cancel-notice views", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* RaidViewStore;
      seedCoreWorld(database);
      database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (11, 'Iron Warden', 't1', 'm1', ?, ?)").run(NOW, NOW);
      database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, read_at) VALUES (11, 'Iron Warden', ?, 'Main tank', ?)").run(OFFICER_ID, NOW);
      database.prepare("INSERT INTO reviews (id, kind, subject_id, status, created_at) VALUES (1, 'raid', '10', 'published', ?)").run(NOW);
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, created_at, updated_at) VALUES ('cancel-job-10', 'cancel-key-10', 'channel_message', '{}', ?, ?)").run(NOW, NOW);

      assert.strictEqual(yield* store.readLatestStartedRaidId(NOW), 10);
      assert.deepStrictEqual(yield* store.readPreviousSignup(10, OFFICER_ID), { characterId: 1, state: "in", eventPlace: "roster" });
      assert.strictEqual(yield* store.readPreviousSignup(11, RAIDER_ID), null);
      assert.strictEqual(yield* store.isRaidLead(OFFICER_ID), true);
      assert.strictEqual(yield* store.isRaidLead(RAIDER_ID), false);

      const history = yield* store.readAttendanceHistory({
        now: NOW,
        from: null,
        to: null,
        rolesJson: null,
        forRaidId: 11,
        signupJson: null,
        minAttended: null,
        maxAttended: null,
        raidingRanksJson: JSON.stringify(["officer", "raider"]),
        offset: 0,
        limit: 40,
      });

      assert.strictEqual(history.length, 2);
      assert.ok(history[0]?.s !== null);

      const detail = yield* store.readAttendanceDetail(10);

      assert.deepStrictEqual(detail.counts, { recorded: 1, confirmed: 2, logged: 0 });
      assert.strictEqual(detail.unrecorded.length, 1);

      assert.strictEqual(yield* store.readBossName(10, "iron warden"), "Iron Warden");
      assert.strictEqual(yield* store.readBossName(10, "missing"), null);
      assert.deepStrictEqual([...yield* store.readConfirmedMembers(10, [OFFICER_ID, RAIDER_ID, TRIAL_ID])].sort(), [OFFICER_ID, RAIDER_ID]);
      assert.strictEqual(yield* store.hasOverlappingPlannedRaid("2026-10-12T01:00:00.000Z", 11, ""), true);
      assert.strictEqual(yield* store.hasOverlappingPlannedRaid("2026-10-15T01:00:00.000Z", 11, ""), false);
      assert.strictEqual(yield* store.hasOverlappingPlannedRaid("2026-10-15T01:00:00.000Z", 11, OFFICER_ID), true);
      assert.deepStrictEqual(yield* store.readAssignment(11, "Iron Warden", OFFICER_ID), { role_text: "Main tank", read_at: NOW });

      const overview = yield* store.readPrepOverview(11, OFFICER_ID);

      assert.deepStrictEqual(overview.bosses, ["Iron Warden"]);
      assert.strictEqual(overview.assignments.length, 1);

      assert.strictEqual(yield* store.readRaidIdByEventId("evt-10"), 10);
      assert.strictEqual(yield* store.readRaidIdByEventId("evt-missing"), null);
      assert.strictEqual(yield* store.hasCancelNoticeJob("cancel-job-10"), true);
      assert.strictEqual(yield* store.hasCancelNoticeJob("cancel-key-10"), true);
      assert.strictEqual(yield* store.hasCancelNoticeJob("cancel-missing"), false);
    }));

  suite.effect("maps sync and async failures to D1Failed", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const syncCause = new SyntheticFault({ stage: "raid-view-sync" });
      const asyncCause = new SyntheticFault({ stage: "raid-view-async" });

      const syncExit = yield* Effect.exit(
        Effect.flatMap(RaidViewStore, store => store.readLatestStartedRaidId(NOW)).pipe(Effect.provide(RaidViewStore.layer(throwingDb(syncCause)))),
      );

      assert.strictEqual(expectD1Failure(syncExit, "raid-view.readLatestStartedRaidId").cause, syncCause);

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(RaidViewStore, store => store.readBossName(10, "Iron Warden")).pipe(Effect.provide(RaidViewStore.layer(rejectingDb(d1, asyncCause)))),
      );

      assert.strictEqual(expectD1Failure(asyncExit, "raid-view.readBossName").cause, asyncCause);
    }));
});

layer(TestStoresLayer, { buildPerTest: true })("LootViewStore", suite => {
  suite.effect("reads guild loot awards and drops", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* LootViewStore;
      seedCoreWorld(database);
      database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (1, 'Season 1', 'open', 'seed-1', ?, ?)").run(OFFICER_ID, NOW);
      database.prepare("INSERT INTO loot (id, raid_id, character_id, item_name, boss, awarded_by, awarded_at, interaction_id) VALUES (1, 10, 1, 'Sunfire Blade', 'Iron Warden', ?, ?, 'int-1')").run(OFFICER_ID, NOW);
      database.prepare("INSERT INTO qm_drops (id, season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, winner_id, winner_character_id) VALUES (1, 1, 10, 'Iron Warden', 'Sunfire Blade', 1, 'delivered', ?, ?, ?, 1)").run(OFFICER_ID, NOW, OFFICER_ID);

      const guildLoot = yield* store.readGuildLoot(WINDOW, "%sunfire%", 10);

      assert.strictEqual(guildLoot.awards.length, 1);
      assert.strictEqual(guildLoot.drops.length, 1);
      assert.strictEqual(guildLoot.drops[0]?.winner, "Alden Shield");
    }));

  suite.effect("maps sync and async failures to D1Failed", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const syncCause = new SyntheticFault({ stage: "loot-view-sync" });
      const asyncCause = new SyntheticFault({ stage: "loot-view-async" });

      const syncExit = yield* Effect.exit(
        Effect.flatMap(LootViewStore, store => store.readGuildLoot(WINDOW, null, 10)).pipe(Effect.provide(LootViewStore.layer(throwingDb(syncCause)))),
      );

      assert.strictEqual(expectD1Failure(syncExit, "loot-view.readGuildLoot").cause, syncCause);

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(LootViewStore, store => store.readGuildLoot(WINDOW, null, 10)).pipe(Effect.provide(LootViewStore.layer(rejectingDb(d1, asyncCause)))),
      );

      assert.strictEqual(expectD1Failure(asyncExit, "loot-view.readGuildLoot").cause, asyncCause);
    }));
});

layer(TestStoresLayer, { buildPerTest: true })("AutocompleteStore", suite => {
  suite.effect("reads raid, boss, character, BiS, and auction choices", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* AutocompleteStore;
      seedCoreWorld(database);
      database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (11, 'Storm Giant', 't2', 'm2', ?, ?)").run(NOW, NOW);
      database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key, version) VALUES ('doc-1', 'Guide', 'kb', 'members', 'kb/doc-1', 1)").run();
      database.prepare("INSERT INTO bis_lists (id, class, spec, phase, version, status, kb_doc_id, created_at) VALUES (1, 'warrior', 'protection', 'p1', 1, 'approved', 'doc-1', ?)").run(NOW);
      database.prepare("INSERT INTO bis_items (list_id, slot, rank, item_name, source) VALUES (1, 'mainhand', 1, 'Sunfire Blade', 'Vault')").run();
      database.prepare("INSERT INTO addon_recipe_reagents (recipe_id, profession, recipe_name, item_name, reagents, observed_at, member_id) VALUES (101, 'alchemy', 'Elixir of Frost', 'Elixir of Frost', ?, 1700000000, ?)").run(
        JSON.stringify([{ name: "Khadgar Whisker" }]),
        OFFICER_ID,
      );

      const past = yield* store.readPastRaids(NOW, "");

      assert.deepStrictEqual(past.map(row => row.id), [10]);

      const memberUpcoming = yield* store.readUpcomingRaids(NOW, "");
      const officerUpcoming = yield* store.readUpcomingRaids(NOW, OFFICER_ID);

      assert.deepStrictEqual(memberUpcoming.map(row => row.id), [11, 12]);
      assert.deepStrictEqual(officerUpcoming.map(row => ({ id: row.id, title: row.title, held: row.held })), [
        { id: 11, title: "Vault Next", held: 0 },
        { id: 12, title: "Spire Overlap", held: 0 },
        { id: 13, title: "Citadel", held: 1 },
      ]);

      assert.deepStrictEqual((yield* store.readBossNames()).map(row => row.boss), ["Iron Warden", "Storm Giant"]);
      assert.deepStrictEqual((yield* store.readMemberCharacters(RAIDER_ID)).map(row => row.name), ["Bram Spark"]);
      assert.deepStrictEqual(yield* store.readApprovedBisSpecs(), [{ class: "warrior", spec: "protection" }]);
      assert.deepStrictEqual(yield* store.readBisItems("%sunfire%"), [{ item_name: "Sunfire Blade" }]);
      assert.deepStrictEqual(yield* store.readAuctionItems("%whisker%"), [{ name: "Khadgar Whisker" }]);
    }));

  suite.effect("maps sync and async failures to D1Failed", () =>
    Effect.gen(function* () {
      const { d1 } = yield* TestDatabase;
      const syncCause = new SyntheticFault({ stage: "autocomplete-sync" });
      const asyncCause = new SyntheticFault({ stage: "autocomplete-async" });

      const syncExit = yield* Effect.exit(
        Effect.flatMap(AutocompleteStore, store => store.readBossNames()).pipe(Effect.provide(AutocompleteStore.layer(throwingDb(syncCause)))),
      );

      assert.strictEqual(expectD1Failure(syncExit, "autocomplete.readBossNames").cause, syncCause);

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(AutocompleteStore, store => store.readBisItems("%x%")).pipe(Effect.provide(AutocompleteStore.layer(rejectingDb(d1, asyncCause)))),
      );

      assert.strictEqual(expectD1Failure(asyncExit, "autocomplete.readBisItems").cause, asyncCause);
    }));
});

layer(TestStoresLayer, { buildPerTest: true })("PrepDraftStore", suite => {
  suite.effect("creates a pending plan draft, reads its status, and maps duplicate or query failures to D1Failed", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* PrepDraftStore;
      seedCoreWorld(database);

      assert.strictEqual(yield* store.readStatus("draft-1"), null);

      yield* store.createPending({ id: "draft-1", raidId: 11, actorId: OFFICER_ID, now: NOW });

      assert.strictEqual(yield* store.readStatus("draft-1"), "pending");

      const duplicateExit = yield* Effect.exit(store.createPending({ id: "draft-1", raidId: 11, actorId: OFFICER_ID, now: NOW }));

      expectD1Failure(duplicateExit, "prep-draft.createPending");

      const syncCause = new SyntheticFault({ stage: "prep-draft-sync" });
      const asyncCause = new SyntheticFault({ stage: "prep-draft-async" });

      const syncExit = yield* Effect.exit(
        Effect.flatMap(PrepDraftStore, target => target.readStatus("draft-1")).pipe(Effect.provide(PrepDraftStore.layer(throwingDb(syncCause)))),
      );

      assert.strictEqual(expectD1Failure(syncExit, "prep-draft.readStatus").cause, syncCause);

      const asyncExit = yield* Effect.exit(
        Effect.flatMap(PrepDraftStore, target => target.readStatus("draft-1")).pipe(Effect.provide(PrepDraftStore.layer(rejectingDb(d1, asyncCause)))),
      );

      assert.strictEqual(expectD1Failure(asyncExit, "prep-draft.readStatus").cause, asyncCause);
    }));
});

it.effect("botStoresLayer stays lazy across all registered stores", () =>
  Effect.gen(function* () {
    const { d1 } = yield* Effect.acquireRelease(
      Effect.sync(() => openMigratedDatabase()),
      ({ database }) => Effect.sync(() => { database.close(); }),
    );

    const counted = countD1(d1);
    const stores = botStoresLayer({ DB: counted });

    assert.deepStrictEqual(counted.counts(), { statements: 0, batches: 0 });

    yield* Effect.gen(function* () {
      yield* GuildFactsStore;
      yield* RaidViewStore;
      yield* LootViewStore;
      yield* AutocompleteStore;
      yield* PrepDraftStore;
    }).pipe(Effect.provide(stores));

    assert.deepStrictEqual(counted.counts(), { statements: 0, batches: 0 });
  }));
