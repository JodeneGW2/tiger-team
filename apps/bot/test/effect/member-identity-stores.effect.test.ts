import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { CharacterStore } from "../../src/stores/character-store.ts";
import { CraftStore, CraftStoreError } from "../../src/stores/craft-store.ts";
import { craftHash } from "../../src/stores/craft-format.ts";
import { GuildSyncStore, GuildSyncStoreError } from "../../src/stores/guild-sync-store.ts";
import { MemberCommandStore, MemberCommandStoreError } from "../../src/stores/member-command-store.ts";
import { characterVersion } from "../../src/stores/member-policy.ts";
import { MemberKeyStore, MemberKeyStoreError } from "../../src/stores/member-key-store.ts";
import { MembershipStore, MembershipStoreError } from "../../src/stores/membership-store.ts";
import { PublicStore, PublicStoreError } from "../../src/stores/public-store.ts";
import { ReconciliationStore, ReconciliationStoreError } from "../../src/stores/reconciliation-store.ts";
import { RoleStore, RoleStoreError } from "../../src/stores/role-store.ts";
import { RosterNameStore, RosterNameStoreError } from "../../src/stores/roster-name-store.ts";
import { SeatsStore } from "../../src/stores/seats-store.ts";
import { TalentStore } from "../../src/stores/talent-store.ts";

const NOW = "2026-12-13T15:30:00.000Z";

const NOW_SEC = Math.floor(Date.parse(NOW) / 1000);

function seedBase(database: ReturnType<typeof openMigratedDatabase>["database"]) {
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m1', 'Alpha', 'officer', ?)").run(NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m2', 'Beta', 'raider', ?)").run(NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, 'm1', 'Alden', 'Stone', 'warrior', 'arms', 'melee', 1)").run();
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, 'm2', 'Bryn', 'Ash', 'mage', 'frost', 'ranged', 1)").run();
  database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', 'm1', 'tok1', 'pc', ?)").run(NOW);
  database.prepare("INSERT INTO addon_update_keys (member_id, key_hash, install_name, created_at) VALUES ('m1', 'kh1', 'pc', ?)").run(NOW);
}

function withoutBatch(d1: D1Database): D1Database {
  return {
    prepare: query => d1.prepare(query),
  };
}

function failOnBatch(d1: D1Database, failAt: number): D1Database {
  let seen = 0;

  return {
    prepare: query => d1.prepare(query),
    batch: async statements => {
      seen += 1;

      if (seen === failAt) throw new SyntheticFault({ stage: `batch-${seen}` });

      if (d1.batch === undefined) throw new SyntheticFault({ stage: "no-batch" });

      return d1.batch(statements);
    },
  };
}

layer(TestStoresLayer, { buildPerTest: true })("Member identity stores (U11)", suite => {
  suite.effect("runs MemberKeyStore, RosterNameStore, CraftStore, and TalentStore", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const memberKey = yield* MemberKeyStore;
      const rosterNames = yield* RosterNameStore;
      const crafts = yield* CraftStore;
      const talents = yield* TalentStore;

      seedBase(database);
      const roster = { kind: "guild_roster" as const, guild: "Tiger Team", count: 1, names: ["Alden Stone"], levels: [60] };
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('ev1', 'dev1', 'inst1', 1, 'guild_roster', ?, ?, 1, ?)").run(NOW_SEC, JSON.stringify(roster), NOW);
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('ev-x', 'dev1', 'inst1', 2, 'guild_roster', ?, ?, 1, ?)").run(NOW_SEC - 10, JSON.stringify(roster), NOW);

      const key = { memberId: "m1", keyHash: "kh1" };

      assert.strictEqual(yield* memberKey.isLive(key), true);
      assert.deepStrictEqual((yield* memberKey.listPendingGuildRosters(NOW, 5)).map(row => row.eventId), ["ev1", "ev-x"]);
      const applied = yield* memberKey.applyGuildRoster({ eventId: "ev1", memberId: "m1", at: NOW_SEC, roster, now: NOW });
      assert.strictEqual(applied.outcome, "applied");
      assert.strictEqual((yield* memberKey.readGuildRosterLevels()).get(1)?.level, 60);
      assert.deepStrictEqual(yield* memberKey.listFlagsToAnnounce(), []);
      assert.deepStrictEqual(yield* memberKey.listFlagsToClear(), []);
      yield* memberKey.markFlagsAnnounced("open", [1], NOW);
      yield* memberKey.recordGuildRosterOutcome("ev-x", "older", NOW);

      assert.strictEqual((yield* rosterNames.readGameNames(NOW))?.eventId, "ev1");
      assert.strictEqual(yield* rosterNames.observeMemberRosterNames(key, [{ name: "Alden Stone", className: "warrior" }], NOW), true);
      assert.strictEqual(yield* rosterNames.reconcileRosterNames(NOW), "ev1");
      assert.deepStrictEqual((yield* rosterNames.loadNicknameEvidence(NOW)).seen.map(row => row.name), ["Alden Stone"]);
      assert.strictEqual((yield* rosterNames.readNicknameCheck("m1", "alden", NOW)).scanEventId, "ev1");

      const recipes = [{ recipe_name: "Greater Healing Potion", recipe_id: 1001, reagents: [{ name: "Briarthorn", count: 1 }] }];
      const bookOp = { op: "book" as const, character: "Alden Stone", profession: "alchemy", scanned_at: NOW_SEC, recipes, hash: craftHash({ op: "book", profession: "alchemy", recipes }) };
      assert.deepStrictEqual(yield* crafts.applyMemberCrafts(key, [bookOp], NOW, NOW_SEC), [{ index: 0, status: "applied" }]);
      assert.strictEqual((yield* crafts.state(NOW_SEC, 1_000_000))?.complete, true);
      assert.strictEqual((yield* crafts.searchGuildCrafts({ requester: "m1", query: "Healing", limit: 10, now: NOW_SEC })).status, "ok");
      assert.deepStrictEqual((yield* crafts.readRecipeReagents("Greater Healing Potion"))?.reagents, [{ name: "Briarthorn", count: 1 }]);

      const talentObs = [{ character: "Alden Stone", class: "warrior", scanned_at: NOW_SEC, active_group: 1, groups: [{ group: 1, trees: [{ name: "Arms", points: 31 }] }] }];
      assert.deepStrictEqual(yield* talents.applyMember(key, talentObs, NOW_SEC, NOW), [{ index: 0, status: "applied" }]);
      assert.strictEqual((yield* talents.forCharacters([1])).get(1)?.activeGroup, 1);
    }),
  );

  suite.effect("rolls back applyGuildRoster batch failure and reports typed D1Failed", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      seedBase(database);
      const roster = { kind: "guild_roster" as const, guild: "Tiger Team", count: 1, names: ["Alden Stone"] };
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('ev1', 'dev1', 'inst1', 1, 'guild_roster', ?, ?, 1, ?)").run(NOW_SEC, JSON.stringify(roster), NOW);

      const exit = yield* Effect.flatMap(MemberKeyStore, store =>
        store.applyGuildRoster({ eventId: "ev1", memberId: "m1", at: NOW_SEC, roster, now: NOW }),
      ).pipe(
        Effect.provide(MemberKeyStore.layer(failOnBatch(d1, 1))),
        Effect.exit,
      );

      const failure = expectD1Failure(exit, "member-key.applyGuildRoster");
      assert.ok(failure.cause instanceof SyntheticFault);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM guild_roster_scan").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM guild_roster_flags").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM guild_roster_events").get()?.["n"], 0);
    }),
  );

  suite.effect("fails with MemberKeyStoreError, RosterNameStoreError, and CraftStoreError when batch is absent or search is invalid", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      seedBase(database);
      const noBatch = withoutBatch(d1);
      const roster = { kind: "guild_roster" as const, guild: "Tiger Team", count: 1, names: ["Alden Stone"] };

      const guildExit = yield* Effect.flatMap(MemberKeyStore, store =>
        store.applyGuildRoster({ eventId: "ev1", memberId: "m1", at: NOW_SEC, roster, now: NOW }),
      ).pipe(Effect.provide(MemberKeyStore.layer(noBatch)), Effect.exit);

      const guildErr = expectD1Failure(guildExit, "member-key.applyGuildRoster");
      assert.ok(guildErr.cause instanceof MemberKeyStoreError);
      assert.strictEqual(guildErr.cause.message, "D1 batch is required for the guild roster review");

      const reconcileExit = yield* Effect.flatMap(RosterNameStore, store =>
        store.reconcileRosterNames(NOW),
      ).pipe(Effect.provide(RosterNameStore.layer(noBatch).pipe(Layer.provide(MemberKeyStore.layer(noBatch)))), Effect.exit);

      const reconcileErr = expectD1Failure(reconcileExit, "roster-name.reconcileRosterNames");
      assert.ok(reconcileErr.cause instanceof RosterNameStoreError);
      assert.strictEqual(reconcileErr.cause.message, "D1 batch is required for reported characters");

      const searchExit = yield* Effect.flatMap(CraftStore, store =>
        store.searchGuildCrafts({ requester: "", query: "Potion", limit: 5, now: NOW_SEC }),
      ).pipe(Effect.exit);

      const searchErr = expectD1Failure(searchExit, "craft.searchGuildCrafts");
      assert.ok(searchErr.cause instanceof CraftStoreError);
      assert.strictEqual(searchErr.cause.message, "requester must be identified");
    }),
  );

  suite.effect("rolls back reconcileRosterNames and applyMemberCrafts batch failures", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      seedBase(database);
      database.prepare("UPDATE characters SET first_name = 'alden', last_name = 'stone' WHERE id = 1").run();
      const roster = { kind: "guild_roster" as const, guild: "Tiger Team", count: 2, names: ["Alden Stone", "Bryn Ash"] };
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('ev1', 'dev1', 'inst1', 1, 'guild_roster', ?, ?, 1, ?)").run(NOW_SEC, JSON.stringify(roster), NOW);
      database.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'ev1')").run(NOW_SEC);
      database.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES ('ev1', 'applied', ?)").run(NOW);

      const failing = failOnBatch(d1, 1);

      const reconcileExit = yield* Effect.flatMap(RosterNameStore, store =>
        store.reconcileRosterNames(NOW),
      ).pipe(Effect.provide(RosterNameStore.layer(failing).pipe(Layer.provide(MemberKeyStore.layer(failing)))), Effect.exit);

      expectD1Failure(reconcileExit, "roster-name.reconcileRosterNames");
      assert.strictEqual(database.prepare("SELECT first_name FROM characters WHERE id = 1").get()?.["first_name"], "alden");

      const craftFail = failOnBatch(d1, 1);
      const rankOp = { op: "rank" as const, character: "Alden Stone", profession: "alchemy", skill: 200, max_skill: 300, scanned_at: NOW_SEC, hash: craftHash({ op: "rank", profession: "alchemy", skill: 200, max_skill: 300 }) };

      const craftExit = yield* Effect.flatMap(CraftStore, store =>
        store.applyMemberCrafts({ memberId: "m1", keyHash: "kh1" }, [rankOp], NOW, NOW_SEC),
      ).pipe(
        Effect.provide(
          CraftStore.layer(craftFail).pipe(
            Layer.provide(RosterNameStore.layer(craftFail).pipe(Layer.provide(MemberKeyStore.layer(craftFail)))),
          ),
        ),
        Effect.exit,
      );

      expectD1Failure(craftExit, "craft.applyMemberCrafts");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM addon_character_crafts").get()?.["n"], 0);
    }),
  );
});

function memberCommandLayer(d1: D1Database) {
  const memberKey = MemberKeyStore.layer(d1);
  const rosterName = RosterNameStore.layer(d1).pipe(Layer.provide(memberKey));
  const craft = CraftStore.layer(d1).pipe(Layer.provide(rosterName));
  const talent = TalentStore.layer(d1).pipe(Layer.provide(Layer.mergeAll(memberKey, rosterName, craft)));

  return MemberCommandStore.layer(d1).pipe(Layer.provide(talent));
}

layer(TestStoresLayer, { buildPerTest: true })("Member command and membership stores (U12)", suite => {
  suite.effect("runs MemberCommandStore and MembershipStore", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const commands = yield* MemberCommandStore;
      const members = yield* MembershipStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('gm1', 'Boss', 'gm', ?)").run(NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m1', 'Alpha', 'raider', ?)").run(NOW);
      const actor = { member_id: "m1" };
      const gm = { member_id: "gm1" };

      assert.strictEqual((yield* commands.profile(actor))?.rank, "raider");
      assert.strictEqual((yield* commands.setProfileSettings(actor, { timezone: "America/Chicago", surveyOptIn: false })).outcome, "saved");

      const first = yield* commands.characterAdd(actor, { firstName: "Alden", lastName: "Stone", className: "warrior", spec: "arms", role: "melee", now: NOW });

      assert.strictEqual((yield* commands.characterAdd(actor, { firstName: "Bryn", lastName: "Ash", className: "mage", spec: "frost", role: "ranged", now: NOW })).outcome, "added");
      assert.deepStrictEqual((yield* commands.characterList(actor))?.characters.map(row => row.firstName), ["Alden", "Bryn"]);
      assert.strictEqual((yield* commands.characterMain(actor, { firstName: "Bryn", lastName: "Ash", now: NOW })).outcome, "main_set");

      const saved = "character" in first ? first.character : undefined;
      assert.ok(saved !== undefined, "Expected first character.");
      const version = yield* Effect.promise(() => characterVersion({ ...saved, isMain: false }));
      assert.strictEqual((yield* commands.characterSpecSet(actor, { characterId: saved.id, spec: "fury", role: "melee", expectedVersion: version, call: { requestId: "r1", callId: "c1", arguments: "{}" }, now: NOW })).outcome, "updated");
      assert.strictEqual((yield* commands.whoami(actor, { now: NOW }))?.timezone, "America/Chicago");

      const draft = yield* commands.awayCreate(actor, { fromDate: "2026-12-20", toDate: "2026-12-22", reasonClass: "travel", now: NOW });
      const draftId = draft.draft?.id;
      assert.ok(draftId !== undefined, "Expected away draft.");
      assert.strictEqual((yield* commands.awayGet(actor, { id: draftId, now: NOW })).outcome, "created");
      assert.strictEqual((yield* commands.awayEdit(actor, { id: draftId, fromDate: "2026-12-21", toDate: "2026-12-23", reasonClass: "work", now: NOW })).outcome, "updated");

      const confirmed = yield* commands.awayConfirm(actor, { id: draftId, now: NOW });
      assert.strictEqual((yield* commands.awayList(actor, { now: NOW }))?.absences[0]?.fromDate, "2026-12-21");
      assert.strictEqual((yield* members.readGuildTimeOff(gm, { fromDate: "2026-12-01", toDate: "2026-12-31" })).status, "ok");

      const token = confirmed.absence?.removalToken;
      assert.ok(token !== undefined, "Expected removal token.");
      assert.strictEqual(yield* commands.awayRemove(actor, { removalToken: token }), "removed");
      assert.strictEqual((yield* commands.characterRemove(actor, { firstName: "Alden", lastName: "Stone", now: NOW })).outcome, "removed");

      assert.strictEqual((yield* members.readRankTarget("m1"))?.rank, "raider");
      assert.strictEqual(yield* members.isActiveMember("m1"), true);
      assert.strictEqual(yield* members.isServingOfficer("gm1"), true);
      assert.deepStrictEqual(yield* members.setRank(gm, { memberId: "m1", displayName: "Alpha", rank: "officer", duties: ["loot"], now: NOW }), { duties: ["loot"] });
      assert.strictEqual(yield* members.setCrew(gm, { memberId: "m1", crew: "onyx", now: NOW }), "set");
    }),
  );

  suite.effect("rolls back MemberCommandStore and MembershipStore batch failures and reports missing batch errors", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const commands = yield* MemberCommandStore;
      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('gm1', 'Boss', 'gm', ?)").run(NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m1', 'Alpha', 'raider', ?)").run(NOW);
      const actor = { member_id: "m1" };
      const gm = { member_id: "gm1" };

      const addExit = yield* Effect.flatMap(MemberCommandStore, store =>
        store.characterAdd(actor, { firstName: "Alden", lastName: "Stone", className: "warrior", spec: "arms", role: "melee", now: NOW }),
      ).pipe(Effect.provide(memberCommandLayer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(addExit, "member-command.characterAdd");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM characters").get()?.["n"], 0);

      const added = yield* commands.characterAdd(actor, { firstName: "Alden", lastName: "Stone", className: "warrior", spec: "arms", role: "melee", now: NOW });
      yield* commands.characterAdd(actor, { firstName: "Bryn", lastName: "Ash", className: "mage", spec: "frost", role: "ranged", now: NOW });
      const first = "character" in added ? added.character : undefined;

      if (first === undefined) assert.fail("Expected first character.");
      const version = yield* Effect.promise(() => characterVersion(first));

      const mainExit = yield* Effect.flatMap(MemberCommandStore, store =>
        store.characterMain(actor, { firstName: "Bryn", lastName: "Ash", now: NOW }),
      ).pipe(Effect.provide(memberCommandLayer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(mainExit, "member-command.characterMain");
      assert.strictEqual(database.prepare("SELECT is_main FROM characters WHERE id = ?").get(first.id)?.["is_main"], 1);

      const specExit = yield* Effect.flatMap(MemberCommandStore, store =>
        store.characterSpecSet(actor, { characterId: first.id, spec: "fury", role: "melee", expectedVersion: version, call: { requestId: "r1", callId: "c1", arguments: "{}" }, now: NOW }),
      ).pipe(Effect.provide(memberCommandLayer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(specExit, "member-command.characterSpecSet");
      assert.strictEqual(database.prepare("SELECT spec FROM characters WHERE id = ?").get(first.id)?.["spec"], "arms");

      const removeCharExit = yield* Effect.flatMap(MemberCommandStore, store =>
        store.characterRemove(actor, { firstName: "Alden", lastName: "Stone", now: NOW }),
      ).pipe(Effect.provide(memberCommandLayer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(removeCharExit, "member-command.characterRemove");
      assert.strictEqual(database.prepare("SELECT archived_at FROM characters WHERE id = ?").get(first.id)?.["archived_at"], null);

      const draft = yield* commands.awayCreate(actor, { fromDate: "2026-12-20", toDate: "2026-12-22", reasonClass: "travel", now: NOW });
      const draftId = draft.draft?.id;

      if (draftId === undefined) assert.fail("Expected away draft.");

      const confirmExit = yield* Effect.flatMap(MemberCommandStore, store =>
        store.awayConfirm(actor, { id: draftId, now: NOW }),
      ).pipe(Effect.provide(memberCommandLayer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(confirmExit, "member-command.awayConfirm");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM absences").get()?.["n"], 0);

      const confirmed = yield* commands.awayConfirm(actor, { id: draftId, now: NOW });
      const token = confirmed.absence?.removalToken;

      if (token === undefined) assert.fail("Expected removal token.");

      const removeAwayExit = yield* Effect.flatMap(MemberCommandStore, store =>
        store.awayRemove(actor, { removalToken: token }),
      ).pipe(Effect.provide(memberCommandLayer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(removeAwayExit, "member-command.awayRemove");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM absences").get()?.["n"], 1);

      const rankExit = yield* Effect.flatMap(MembershipStore, store =>
        store.setRank(gm, { memberId: "m1", displayName: "Alpha", rank: "officer", duties: ["loot"], now: NOW }),
      ).pipe(Effect.provide(MembershipStore.layer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(rankExit, "membership.setRank");
      assert.strictEqual(database.prepare("SELECT rank FROM members WHERE id = 'm1'").get()?.["rank"], "raider");

      const noBatch = withoutBatch(d1);

      const rankNoBatch = yield* Effect.flatMap(MembershipStore, store =>
        store.setRank(gm, { memberId: "m1", displayName: "Alpha", rank: "officer", duties: ["loot"], now: NOW }),
      ).pipe(Effect.provide(MembershipStore.layer(noBatch)), Effect.exit);

      assert.ok(expectD1Failure(rankNoBatch, "membership.setRank").cause instanceof MembershipStoreError);

      const cmdNoBatch = yield* Effect.flatMap(MemberCommandStore, store =>
        store.awayRemove(actor, { removalToken: token }),
      ).pipe(Effect.provide(memberCommandLayer(noBatch)), Effect.exit);

      assert.ok(expectD1Failure(cmdNoBatch, "member-command.awayRemove").cause instanceof MemberCommandStoreError);
    }),
  );
});

layer(TestStoresLayer, { buildPerTest: true })("Character, seats, and public stores (U13)", suite => {
  suite.effect("runs CharacterStore, SeatsStore, and PublicStore and rejects blank actor", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const characters = yield* CharacterStore;
      const seats = yield* SeatsStore;
      const pub = yield* PublicStore;

      seedBase(database);

      assert.deepStrictEqual(yield* characters.readOwnedCharacterNames("m1"), [{ firstName: "Alden", lastName: "Stone" }]);
      assert.deepStrictEqual(yield* characters.readActiveMain("m1"), { id: 1, name: "Alden Stone" });
      assert.strictEqual((yield* characters.readActiveCharacter("m1", 1))?.spec, "arms");
      assert.deepStrictEqual((yield* characters.listActiveCharacters("m1")).map(row => row.id), [1]);

      assert.deepStrictEqual((yield* seats.readSeatClasses(undefined)).classes.tank, ["warrior", "paladin", "druid"]);
      yield* seats.saveSeatClasses({ role: "tank", classes: ["warrior", "paladin"], actorId: "m1", now: NOW });

      const actor = { member_id: "public" };
      assert.deepStrictEqual((yield* pub.publicRoster(actor)).characters.map(row => row.display_name), ["Alpha", "Beta"]);
      assert.deepStrictEqual(yield* pub.publicProgress(actor), { raids: [] });
      assert.deepStrictEqual(yield* pub.publicLoot(actor), { loot: [] });
      assert.deepStrictEqual(yield* pub.publicPrized(actor), { revision: 0, prized: [] });

      const blankExit = yield* pub.publicRoster({ member_id: "   " }).pipe(Effect.exit);
      assert.ok(expectD1Failure(blankExit, "public.publicRoster").cause instanceof PublicStoreError);
    }),
  );
});

layer(TestStoresLayer, { buildPerTest: true })("Role, reconciliation, and guild sync stores (U14)", suite => {
  suite.effect("maps U14 batch failures and missing-batch errors, and tracks guild roster reconciliation", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const memberKey = yield* MemberKeyStore;

      database.prepare("INSERT INTO members (id, display_name, rank, founding, joined_at) VALUES ('gm1', 'Boss', 'gm', 0, ?)").run(NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, founding, joined_at) VALUES ('m1', 'Alpha', 'trial', 1, ?)").run(NOW);
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, 'm1', 'Alden', 'Stone', 'warrior', 'arms', 'melee', 1)").run();
      database.prepare("INSERT INTO member_discord_role_overrides (member_id, role_id, mode, set_by, set_at) VALUES ('m1', '100000000000000101', 'give', 'gm1', ?)").run(NOW);
      const overrides = JSON.stringify([{ role_id: "100000000000000101", mode: "give", set_by: "gm1", set_at: NOW }]);

      const pendingOverrides = yield* Effect.flatMap(RoleStore, store => store.listPendingRoleOverrides());
      assert.deepStrictEqual(pendingOverrides, [{
        member_id: "m1",
        id: 1,
        class: "warrior",
        spec: "arms",
        role: "melee",
        overrides,
      }]);

      database.prepare("UPDATE characters SET spec = X'01' WHERE id = 1").run();
      const malformedPending = yield* Effect.flatMap(RoleStore, store => store.listPendingRoleOverrides()).pipe(Effect.exit);
      assert.ok(expectD1Failure(malformedPending, "role.listPendingRoleOverrides").cause instanceof Schema.SchemaError);
      database.prepare("UPDATE characters SET spec = 'arms' WHERE id = 1").run();

      const overrideExit = yield* Effect.flatMap(RoleStore, store =>
        store.applyMigratedRoleOverride({
          memberId: "m1",
          characterId: 1,
          nextClass: "paladin",
          nextSpec: "",
          nextRole: "melee",
          prevClass: "warrior",
          prevSpec: "arms",
          prevRole: "melee",
          overrides,
        }),
      ).pipe(Effect.provide(RoleStore.layer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(overrideExit, "role.applyMigratedRoleOverride");
      assert.strictEqual(database.prepare("SELECT class FROM characters WHERE id = 1").get()?.["class"], "warrior");

      const foundingExit = yield* Effect.flatMap(RoleStore, store =>
        store.runFoundingRanksPass("ch1", NOW, "tok-f"),
      ).pipe(Effect.provide(RoleStore.layer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(foundingExit, "role.runFoundingRanksPass");
      assert.strictEqual(database.prepare("SELECT rank FROM members WHERE id = 'm1'").get()?.["rank"], "trial");

      const nickExit = yield* Effect.flatMap(ReconciliationStore, store =>
        store.commitVerifiedNickname({
          memberId: "m1",
          target: "Alden Stone",
          previousDisplayName: "Alpha",
          outcome: "set",
          now: NOW,
        }),
      ).pipe(Effect.provide(ReconciliationStore.layer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(nickExit, "reconciliation.commitVerifiedNickname");
      assert.strictEqual(database.prepare("SELECT display_name FROM members WHERE id = 'm1'").get()?.["display_name"], "Alpha");

      const syncExit = yield* Effect.flatMap(GuildSyncStore, store =>
        store.syncSeenMembers(JSON.stringify(["m1"]), NOW),
      ).pipe(Effect.provide(GuildSyncStore.layer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(syncExit, "guild-sync.syncSeenMembers");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM guild_members_seen").get()?.["n"], 0);

      const departExit = yield* Effect.flatMap(GuildSyncStore, store =>
        store.archiveDepartedMember("m1", NOW, "left:m1", "• left"),
      ).pipe(Effect.provide(GuildSyncStore.layer(failOnBatch(d1, 1))), Effect.exit);

      expectD1Failure(departExit, "guild-sync.archiveDepartedMember");
      assert.strictEqual(database.prepare("SELECT left_at FROM members WHERE id = 'm1'").get()?.["left_at"], null);

      const noBatch = withoutBatch(d1);

      const roleNoBatch = yield* Effect.flatMap(RoleStore, store => store.runFoundingRanksPass("ch1", NOW, "tok-f"))
        .pipe(Effect.provide(RoleStore.layer(noBatch)), Effect.exit);

      assert.ok(expectD1Failure(roleNoBatch, "role.runFoundingRanksPass").cause instanceof RoleStoreError);

      const nickNoBatch = yield* Effect.flatMap(ReconciliationStore, store =>
        store.commitVerifiedNickname({
          memberId: "m1",
          target: "Alden Stone",
          outcome: "refused",
          logKey: "nick-ref:1",
          line: "refused",
          now: NOW,
        }),
      ).pipe(Effect.provide(ReconciliationStore.layer(noBatch)), Effect.exit);

      assert.ok(expectD1Failure(nickNoBatch, "reconciliation.commitVerifiedNickname").cause instanceof ReconciliationStoreError);

      const syncNoBatch = yield* Effect.flatMap(GuildSyncStore, store => store.archiveDepartedMember("m1", NOW, "left:m1", "• left"))
        .pipe(Effect.provide(GuildSyncStore.layer(noBatch)), Effect.exit);

      assert.ok(expectD1Failure(syncNoBatch, "guild-sync.archiveDepartedMember").cause instanceof GuildSyncStoreError);

      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', 'gm1', 'tok1', 'pc', ?)").run(NOW);
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('ev-r', 'dev1', 'inst1', 1, 'guild_roster', ?, '{}', 1, ?)").run(NOW_SEC, NOW);
      database.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'ev-r')").run(NOW_SEC);

      const pending = yield* memberKey.readPendingReconciledEventId();
      assert.strictEqual(pending, "ev-r");
      yield* memberKey.markReconciledEventId("ev-r");
      assert.strictEqual(yield* memberKey.readPendingReconciledEventId(), null);
    }),
  );

  suite.effect("rolls back the first table on last-statement RAISE(ABORT) triggers and issues 1 batch for each atomic U14 write", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const guildSync = yield* GuildSyncStore;
      const reconciliation = yield* ReconciliationStore;

      const countRows = (table: string): number => Number(database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.["n"] ?? -1);

      database.prepare("INSERT INTO members (id, display_name, rank, founding, joined_at) VALUES ('m1', 'Alpha', 'trial', 1, ?)").run(NOW);

      database.prepare("DELETE FROM guild_members_seen").run();
      database.prepare("INSERT INTO guild_members_seen (id, seen_at) VALUES ('m-old', ?)").run(NOW);
      database.exec("CREATE TRIGGER abort_sync_delete BEFORE DELETE ON guild_members_seen BEGIN SELECT RAISE(ABORT, 'abort sync delete'); END;");
      const syncAbort = yield* guildSync.syncSeenMembers(JSON.stringify(["m3"]), NOW).pipe(Effect.exit);
      expectD1Failure(syncAbort, "guild-sync.syncSeenMembers");
      assert.deepStrictEqual(database.prepare("SELECT id FROM guild_members_seen ORDER BY id").all(), [{ id: "m-old" }]);
      database.exec("DROP TRIGGER abort_sync_delete;");
      yield* guildSync.syncSeenMembers(JSON.stringify(["m3"]), NOW);
      assert.deepStrictEqual(database.prepare("SELECT id FROM guild_members_seen ORDER BY id").all(), [{ id: "m3" }]);

      database.exec("CREATE TRIGGER abort_nick_name BEFORE UPDATE ON members BEGIN SELECT RAISE(ABORT, 'abort nick name'); END;");

      const nickInput = {
        memberId: "m1",
        target: "Alden Stone",
        previousDisplayName: "Alpha",
        outcome: "set" as const,
        now: NOW,
      };

      const nickAbort = yield* reconciliation.commitVerifiedNickname(nickInput).pipe(Effect.exit);
      expectD1Failure(nickAbort, "reconciliation.commitVerifiedNickname");
      assert.strictEqual(countRows("member_nickname_sets"), 0);
      assert.strictEqual(database.prepare("SELECT display_name FROM members WHERE id = 'm1'").get()?.["display_name"], "Alpha");
      database.exec("DROP TRIGGER abort_nick_name;");
      yield* reconciliation.commitVerifiedNickname(nickInput);
      assert.strictEqual(countRows("member_nickname_sets"), 1);
      assert.strictEqual(database.prepare("SELECT display_name FROM members WHERE id = 'm1'").get()?.["display_name"], "Alden Stone");
      assert.strictEqual(countRows("bot_log_events"), 0, "a nickname change writes no log line");

      database.prepare("DELETE FROM member_nickname_sets").run();
      database.exec("CREATE TRIGGER abort_nick_log BEFORE INSERT ON bot_log_events BEGIN SELECT RAISE(ABORT, 'abort nick log'); END;");
      const refused = { memberId: "m1", target: "Alden Stone", outcome: "refused" as const, logKey: "nick-ref:2", line: "refused", now: NOW };
      const refusedAbort = yield* reconciliation.commitVerifiedNickname(refused).pipe(Effect.exit);
      expectD1Failure(refusedAbort, "reconciliation.commitVerifiedNickname");
      assert.strictEqual(countRows("member_nickname_sets"), 0);
      database.exec("DROP TRIGGER abort_nick_log;");

      const logsBeforeDepart = countRows("bot_log_events");
      database.exec("CREATE TRIGGER abort_depart_log BEFORE INSERT ON bot_log_events BEGIN SELECT RAISE(ABORT, 'abort depart log'); END;");
      const departAbort = yield* guildSync.archiveDepartedMember("m1", NOW, "left:m1", "left").pipe(Effect.exit);
      expectD1Failure(departAbort, "guild-sync.archiveDepartedMember");
      assert.strictEqual(database.prepare("SELECT left_at FROM members WHERE id = 'm1'").get()?.["left_at"], null);
      assert.strictEqual(countRows("bot_log_events"), logsBeforeDepart);
      database.exec("DROP TRIGGER abort_depart_log;");
      const departed = yield* guildSync.archiveDepartedMember("m1", NOW, "left:m1", "left");
      assert.strictEqual(departed, true);
      assert.strictEqual(database.prepare("SELECT left_at FROM members WHERE id = 'm1'").get()?.["left_at"], NOW);
    }),
  );
});
