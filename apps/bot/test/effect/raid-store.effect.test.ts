import { TestDatabase, TestStoresLayer, expectD1Failure, measureEffect } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { buildRosterProposal, readMemberAttendance, setSignupGroups, swapRosterProposal } from "../../src/domain/raid-commands.ts";
import { run } from "../run-effect.ts";
import { EventProjectionStore } from "../../src/stores/event-projection-store.ts";
import { EventRaidStore } from "../../src/stores/event-raid-store.ts";
import { RaidStore, RaidStoreError, RaidStoreRangeError } from "../../src/stores/raid-store.ts";

const NOW = "2026-12-10T12:00:00.000Z";

const PAST_NOW = "2026-12-20T12:00:00.000Z";

const START = "2026-12-16T19:00:00.000Z";

const END = "2026-12-16T21:00:00.000Z";

const CUTOFF = "2026-12-16T18:00:00.000Z";

const EXPIRES = "2026-12-15T12:00:00.000Z";

const LOCAL_DATE = "2026-12-16";

function seedRaidFixture(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead', 'Lead', 'officer', '[\"raid_lead\"]', ?)").run(NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('off', 'Officer', 'officer', ?)").run(NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m1', 'One', 'raider', ?)").run(NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m2', 'Two', 'reserve', ?)").run(NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, 'lead', 'Lead', 'Tank', 'Warrior', 'Protection', 'tank', 1)").run();
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, 'm1', 'Alpha', 'One', 'Warrior', 'Protection', 'tank', 1)").run();
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (3, 'm2', 'Beta', 'Two', 'Warrior', 'Protection', 'tank', 1)").run();
  database.prepare("INSERT OR REPLACE INTO seat_targets (role, raid_seats, reserve_seats) VALUES ('tank', 2, 2)").run();
  database.prepare("INSERT OR REPLACE INTO seat_targets (role, raid_seats, reserve_seats) VALUES ('healer', 2, 2)").run();
  database.prepare("INSERT OR REPLACE INTO seat_targets (role, raid_seats, reserve_seats) VALUES ('melee', 3, 2)").run();
  database.prepare("INSERT OR REPLACE INTO seat_targets (role, raid_seats, reserve_seats) VALUES ('ranged', 3, 2)").run();
}

const lead = { member_id: "lead" };

const off = { member_id: "off" };

const m1 = { member_id: "m1" };

const m2 = { member_id: "m2" };

const guest = { member_id: "guest" };

layer(TestStoresLayer, { buildPerTest: true })("RaidStore", suite => {
  suite.effect("runs lookup, signup, roster, and proposal build paths", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const store = yield* RaidStore;

      seedRaidFixture(database);

      const created = yield* store.createRaid(off, { title: "Wednesday Karazhan", startsAt: START, endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW });
      assert.strictEqual(created.kind, "created");

      if (created.kind !== "created") assert.fail("Expected created raid.");
      const raidId = created.raid.id;

      const invalid = yield* measureEffect(counted, store.createRaid(off, { title: "", startsAt: START, endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW }));
      assert.deepStrictEqual(invalid.counts, { statements: 0, batches: 0 });
      assert.strictEqual(invalid.value.kind, "invalid");

      const denied = yield* store.createRaid(m1, { title: "x", startsAt: START, endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW });
      assert.strictEqual(denied.kind, "not_authorized");

      const held = yield* store.raidIsHeld(raidId);
      assert.strictEqual(held, false);

      const found = yield* store.readRaid(raidId);
      assert.strictEqual(found?.status, "planned");

      const missed = yield* store.readRaid(99999);
      assert.strictEqual(missed, null);

      const byId = yield* store.resolveCommandRaids(String(raidId), NOW);
      assert.strictEqual(byId.length, 1);

      const byDate = yield* store.resolveCommandRaids(LOCAL_DATE, NOW);
      assert.strictEqual(byDate.length, 1);

      const both = yield* store.resolveCommandRaids("both", NOW);
      assert.strictEqual(both.length, 1);

      const next = yield* store.resolveCommandRaids(undefined, NOW);
      assert.strictEqual(next.length, 1);

      const badTz = yield* measureEffect(counted, store.resolveCommandRaids("next", NOW, "Bad/Zone"));
      assert.deepStrictEqual(badTz.counts, { statements: 0, batches: 0 });
      assert.strictEqual(badTz.value.length, 0);

      const s1 = yield* store.signup(m1, { raidId, characterId: 2, role: "tank", state: "in", now: NOW, cutoffAt: CUTOFF });
      assert.strictEqual(s1, "signed");

      const s2 = yield* store.signup(m2, { raidId, characterId: 3, role: "tank", state: "reserve", now: NOW, cutoffAt: CUTOFF });
      assert.strictEqual(s2, "signed");

      const mismatch = yield* store.signup(m1, { raidId, characterId: 2, role: "healer", state: "in", now: NOW, cutoffAt: CUTOFF });
      assert.strictEqual(mismatch, "role_mismatch");

      const noChar = yield* store.signup(m1, { raidId, characterId: 999, role: "tank", state: "in", now: NOW, cutoffAt: CUTOFF });
      assert.strictEqual(noChar, "no_character");

      const withdrew = yield* store.withdrawSignup(m1, raidId, NOW, CUTOFF);
      assert.strictEqual(withdrew, "withdrawn");

      yield* store.signup(m1, { raidId, characterId: 2, role: "tank", state: "in", now: NOW, cutoffAt: CUTOFF });

      const declined = yield* store.declineRaid(lead, raidId, NOW, CUTOFF);
      assert.strictEqual(declined, "withdrawn");

      yield* store.signup(lead, { raidId, characterId: 1, role: "tank", state: "in", now: NOW, cutoffAt: CUTOFF });

      const roster = yield* store.readRoster(m1, raidId, LOCAL_DATE);
      assert.strictEqual(roster?.members.length, 3);

      const deniedRoster = yield* store.readRoster(guest, raidId, LOCAL_DATE);
      assert.strictEqual(deniedRoster, null);

      const defaults = yield* store.readDefaultCandidates(created.raid, LOCAL_DATE);
      assert.strictEqual(defaults.length, 0);

      const defaultRoster = yield* store.readDefaultRosterCandidates(off, raidId, LOCAL_DATE);
      assert.strictEqual(defaultRoster?.length, 0);

      const prop1 = yield* store.buildRosterProposal(off, { proposalId: "p1", raidId, localDate: LOCAL_DATE, now: NOW, expiresAt: EXPIRES, cardChannelId: "c1" });
      assert.strictEqual(prop1.kind, "created");

      const prop2 = yield* store.buildRosterProposal(off, { proposalId: "p2", raidId, localDate: LOCAL_DATE, now: NOW, expiresAt: EXPIRES });
      assert.strictEqual(prop2.kind, "existing");

      const readProp = yield* store.readRosterProposal("p1");
      assert.strictEqual(readProp?.status, "draft");

      const cardCurrent = yield* store.isRosterProposalCardCurrent("p1", 0, NOW);
      assert.strictEqual(cardCurrent, true);

      const pendingIntents = yield* store.listPendingRosterProposalCardIntents(NOW, 10, 60_000);
      assert.strictEqual(pendingIntents.length, 1);

      const claimed = yield* store.claimRosterProposalCardIntent("p1", 0, 3, NOW, 60_000, 0);
      assert.strictEqual(claimed, true);

      const queued = yield* store.setRosterProposalCardIntentState("p1", "queued", NOW, 1, 0);
      assert.strictEqual(queued, true);

      const swapAct = yield* store.createProposalAction(off, { id: "a-swap", proposalId: "p1", actorId: "off", action: "swap", payload: "{}", now: NOW, expiresAt: EXPIRES });
      assert.strictEqual(swapAct, "created");

      const readAct = yield* store.proposalAction("a-swap");
      assert.strictEqual(readAct?.action, "swap");

      const swapped = yield* store.swapRosterProposal(off, { proposalId: "p1", actionId: "a-swap", mainMember: "m1", reserveMember: "m2", now: NOW, cardChannelId: "c1" });
      assert.strictEqual(swapped, "updated");

      const confAct = yield* store.createProposalAction(off, { id: "a-conf", proposalId: "p1", actorId: "off", action: "confirm", payload: "{}", now: NOW, expiresAt: EXPIRES });
      assert.strictEqual(confAct, "created");

      const confirmed = yield* store.confirmRosterProposal(off, { proposalId: "p1", actionId: "a-conf", now: "2026-12-10T12:05:00.000Z" });
      assert.strictEqual(confirmed, "updated");

      const grouped = yield* store.setSignupGroups(raidId, [{ memberId: "m2", group: 1 }, { memberId: "lead", group: 2 }]);
      assert.deepStrictEqual(grouped, { outcome: "saved", updated: 2 });

      const rec = yield* store.recordAttendance(lead, { raidId, memberId: "m1", status: "present", minutes: null, now: PAST_NOW });
      assert.strictEqual(rec, "recorded");

      const att = yield* store.readAttendance(lead, raidId);
      assert.strictEqual(att?.length, 1);

      const memAtt = yield* store.readMemberAttendance(m1, 10);
      assert.strictEqual(memAtt.status, "ok");

      const deniedAtt = yield* store.readMemberAttendance(guest, 10);
      assert.strictEqual(deniedAtt.status, "denied");

      const ctx = yield* store.resolveCommandRaidContext("c-none", "2026-12-16T19:30:00.000Z");
      assert.strictEqual(ctx?.id, raidId);

      const cancelled = yield* store.cancelRaid(off, { raidId, reason: "Holiday", now: NOW });
      assert.strictEqual(cancelled, "cancelled");
    }));

  suite.effect("rolls back buildRosterProposal batch on last-statement trigger abort and preserves plain Error on missing batch", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;
      const store = yield* RaidStore;

      seedRaidFixture(database);

      const created = yield* store.createRaid(off, { title: "Wednesday Karazhan", startsAt: START, endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW });

      if (created.kind !== "created") assert.fail("Expected created raid.");
      const raidId = created.raid.id;

      database.exec("CREATE TRIGGER abort_proposal_member AFTER INSERT ON raid_roster_proposal_members WHEN (SELECT COUNT(*) FROM raid_roster_proposal_members WHERE proposal_id = NEW.proposal_id) = 3 BEGIN SELECT RAISE(ABORT, 'abort last member'); END");

      const before = counted.counts();
      const exit = yield* Effect.exit(store.buildRosterProposal(off, { proposalId: "p-abort", raidId, localDate: LOCAL_DATE, now: NOW, expiresAt: EXPIRES }));
      const after = counted.counts();

      expectD1Failure(exit, "raid.buildRosterProposal.batch");
      assert.strictEqual(after.batches - before.batches, 1);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposal_members").get()?.["n"], 0);

      database.exec("DROP TRIGGER abort_proposal_member");

      const withoutBatch: D1Database = { prepare: sql => d1.prepare(sql) };

      const noBatchExit = yield* Effect.exit(
        Effect.flatMap(RaidStore, s => s.buildRosterProposal(off, { proposalId: "p-nobatch", raidId, localDate: LOCAL_DATE, now: NOW, expiresAt: EXPIRES })).pipe(
          Effect.provide(RaidStore.layer(withoutBatch)),
        ),
      );

      const failure = expectD1Failure(noBatchExit, "raid.buildRosterProposal");

      assert.ok(failure.cause instanceof RaidStoreError);
      assert.strictEqual(failure.cause.reason, "D1 batch support is required for roster proposal writes.");

      const facadeError = yield* Effect.tryPromise({
        try: () => run(withoutBatch, buildRosterProposal(off, { proposalId: "p-nobatch", raidId, localDate: LOCAL_DATE, now: NOW, expiresAt: EXPIRES })),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.ok(facadeError instanceof Error);
      assert.strictEqual(Object.getPrototypeOf(facadeError), Error.prototype);
      assert.strictEqual(facadeError.message, "D1 batch support is required for roster proposal writes.");

      yield* store.buildRosterProposal(off, { proposalId: "p-ok", raidId, localDate: LOCAL_DATE, now: NOW, expiresAt: EXPIRES, cardChannelId: "c1" });
      yield* store.createProposalAction(off, { id: "a-sw", proposalId: "p-ok", actorId: "off", action: "swap", payload: "{}", now: NOW, expiresAt: EXPIRES });

      const swapNoBatch = yield* Effect.tryPromise({
        try: () => run(withoutBatch, swapRosterProposal(off, { proposalId: "p-ok", actionId: "a-sw", mainMember: "m1", reserveMember: "m2", now: NOW, cardChannelId: "c1" })),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.ok(swapNoBatch instanceof Error);
      assert.strictEqual(Object.getPrototypeOf(swapNoBatch), Error.prototype);
      assert.strictEqual(swapNoBatch.message, "D1 batch support is required for roster proposal writes.");

      const rangeExit = yield* Effect.exit(store.setSignupGroups(raidId, [{ memberId: "m1", group: 9 }]));
      const rangeFailure = expectD1Failure(rangeExit, "raid.setSignupGroups");
      assert.ok(rangeFailure.cause instanceof RaidStoreRangeError);

      const facadeRange = yield* Effect.tryPromise({
        try: () => run(d1, setSignupGroups(raidId, [{ memberId: "m1", group: 9 }])),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.ok(facadeRange instanceof RangeError);
      assert.strictEqual(Object.getPrototypeOf(facadeRange), RangeError.prototype);

      const badActor = yield* Effect.tryPromise({
        try: () => run(d1, readMemberAttendance({ member_id: " " }, 5)),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.ok(badActor instanceof Error);
      assert.strictEqual(Object.getPrototypeOf(badActor), Error.prototype);
      assert.strictEqual(badActor.message, "actor must be identified");

      database.exec("CREATE TRIGGER abort_swap_intent BEFORE UPDATE ON raid_roster_proposals WHEN NEW.card_intent_state = 'pending' AND NEW.card_actor_id = 'off' BEGIN SELECT RAISE(ABORT, 'abort swap last'); END");

      const swapBefore = counted.counts();
      const swapAbort = yield* Effect.exit(store.swapRosterProposal(off, { proposalId: "p-ok", actionId: "a-sw", mainMember: "m1", reserveMember: "m2", now: NOW, cardChannelId: "c1" }));
      const swapAfter = counted.counts();

      expectD1Failure(swapAbort, "raid.swapRosterProposal.batch");
      assert.strictEqual(swapAfter.batches - swapBefore.batches, 1);
      assert.strictEqual(database.prepare("SELECT seat_kind FROM raid_roster_proposal_members WHERE proposal_id = 'p-ok' AND member_id = 'm1'").get()?.["seat_kind"], "main");
      assert.strictEqual(database.prepare("SELECT consumed_at FROM raid_command_actions WHERE id = 'a-sw'").get()?.["consumed_at"], null);

      database.exec("DROP TRIGGER abort_swap_intent");

      yield* store.createProposalAction(off, { id: "a-cf", proposalId: "p-ok", actorId: "off", action: "confirm", payload: "{}", now: NOW, expiresAt: EXPIRES });
      database.exec("CREATE TRIGGER abort_confirm_action BEFORE UPDATE ON raid_command_actions WHEN NEW.id = 'a-cf' AND NEW.consumed_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'abort confirm last'); END");

      const confirmBefore = counted.counts();
      const confirmAbort = yield* Effect.exit(store.confirmRosterProposal(off, { proposalId: "p-ok", actionId: "a-cf", now: "2026-12-10T12:05:00.000Z" }));
      const confirmAfter = counted.counts();

      expectD1Failure(confirmAbort, "raid.confirmRosterProposal.batch");
      assert.strictEqual(confirmAfter.batches - confirmBefore.batches, 1);
      assert.strictEqual(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = 'p-ok'").get()?.["status"], "draft");

      database.exec("DROP TRIGGER abort_confirm_action");

      yield* store.buildRosterProposal(off, {
        proposalId: "p-grp-abort",
        raidId,
        localDate: LOCAL_DATE,
        now: NOW,
        expiresAt: EXPIRES,
        cardChannelId: "c1",
        seats: [
          { character: "Lead Tank", role: "tank", seat: "main", group: 1 },
          { character: "Alpha One", role: "tank", seat: "main", group: 1 },
        ],
      });

      const groupNoBatch = yield* Effect.tryPromise({
        try: () => run(withoutBatch, setSignupGroups(raidId, [{ memberId: "m1", group: 1 }], NOW)),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.ok(groupNoBatch instanceof Error);
      assert.strictEqual(Object.getPrototypeOf(groupNoBatch), Error.prototype);
      assert.strictEqual(groupNoBatch.message, "D1 batch support is required for signup group writes.");
      assert.strictEqual(database.prepare("SELECT raid_group FROM signups WHERE raid_id = ? AND member_id = 'm1'").get(raidId)?.["raid_group"], null);
      assert.strictEqual(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = 'p-grp-abort'").get()?.["status"], "draft");
      assert.strictEqual(database.prepare("SELECT card_intent_state FROM raid_roster_proposals WHERE id = 'p-grp-abort'").get()?.["card_intent_state"], "pending");

      database.exec("CREATE TRIGGER abort_group_second BEFORE UPDATE ON signups WHEN NEW.member_id = 'lead' AND NEW.raid_group = 2 BEGIN SELECT RAISE(ABORT, 'abort group second'); END");

      const groupBefore = counted.counts();
      const groupAbort = yield* Effect.exit(store.setSignupGroups(raidId, [{ memberId: "m1", group: 1 }, { memberId: "lead", group: 2 }], NOW));
      const groupAfter = counted.counts();

      expectD1Failure(groupAbort, "raid.setSignupGroups.batch");
      assert.strictEqual(groupAfter.batches - groupBefore.batches, 1);
      assert.strictEqual(database.prepare("SELECT raid_group FROM signups WHERE raid_id = ? AND member_id = 'm1'").get(raidId)?.["raid_group"], null);
      assert.strictEqual(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = 'p-grp-abort'").get()?.["status"], "draft");
      assert.strictEqual(database.prepare("SELECT card_intent_state FROM raid_roster_proposals WHERE id = 'p-grp-abort'").get()?.["card_intent_state"], "pending");
    }));

  suite.effect("enforces atomic 5-player group limit, rejects stale target changes with zero partial updates, and permits overflow repair", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* RaidStore;

      seedRaidFixture(database);
      const created = yield* store.createRaid(off, { title: "Wednesday Karazhan", startsAt: START, endsAt: END, instance: "Karazhan", size: 20, isOptional: false, now: NOW });

      if (created.kind !== "created") assert.fail("Expected created raid.");
      const raidId = created.raid.id;
      const ids = ["g1", "g2", "g3", "g4", "g5", "g6", "g7"];

      for (const id of ids) {
        database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', '2026-09-01T00:00:00Z')").run(id, id);
        database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, NULL, 'in', ?)").run(raidId, id, NOW);
      }

      const duplicateExit = yield* Effect.exit(store.setSignupGroups(raidId, [{ memberId: "g1", group: 1 }, { memberId: "g1", group: 2 }]));
      const duplicateFailure = expectD1Failure(duplicateExit, "raid.setSignupGroups");
      assert.ok(duplicateFailure.cause instanceof RaidStoreRangeError);

      assert.deepStrictEqual(
        yield* store.setSignupGroups(raidId, ["g1", "g2", "g3", "g4", "g5"].map(memberId => ({ memberId, group: 1 }))),
        { outcome: "saved", updated: 5 },
      );

      assert.deepStrictEqual(
        yield* store.setSignupGroups(raidId, [{ memberId: "g6", group: 1 }, { memberId: "g7", group: 2 }]),
        { outcome: "overflow", group: 1, count: 6, limit: 5 },
      );
      assert.strictEqual(database.prepare("SELECT raid_group FROM signups WHERE raid_id = ? AND member_id = 'g7'").get(raidId)?.["raid_group"], null);

      const groupOf = (id: string) => database.prepare("SELECT raid_group FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, id)?.["raid_group"];

      for (const mutate of [
        () => database.prepare("UPDATE signups SET state = 'out' WHERE raid_id = ? AND member_id = 'g7'").run(raidId),
        () => database.prepare("UPDATE signups SET state = 'reserve' WHERE raid_id = ? AND member_id = 'g7'").run(raidId),
        () => {
          database.prepare("UPDATE signups SET state = 'in' WHERE raid_id = ? AND member_id = 'g7'").run(raidId);
          database.prepare("UPDATE members SET left_at = ? WHERE id = 'g7'").run(NOW);
        },
        () => {
          database.prepare("UPDATE members SET left_at = NULL WHERE id = 'g7'").run();
          database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = ?").run(raidId);
        },
      ]) {
        mutate();
        assert.deepStrictEqual(
          yield* store.setSignupGroups(raidId, [{ memberId: "g6", group: 3 }, { memberId: "g7", group: 3 }]),
          { outcome: "stale" },
        );
        assert.strictEqual(groupOf("g6"), null);
        assert.strictEqual(groupOf("g7"), null);
      }

      database.prepare("UPDATE raids SET status = 'planned' WHERE id = ?").run(raidId);
      database.prepare("UPDATE signups SET raid_group = 1 WHERE raid_id = ? AND member_id = 'g6'").run(raidId);

      assert.deepStrictEqual(
        yield* store.setSignupGroups(raidId, [{ memberId: "g7", group: 2 }]),
        { outcome: "overflow", group: 1, count: 6, limit: 5 },
      );
      assert.strictEqual(groupOf("g7"), null);

      assert.deepStrictEqual(
        yield* store.setSignupGroups(raidId, [{ memberId: "g6", group: 2 }, { memberId: "g7", group: 2 }]),
        { outcome: "saved", updated: 2 },
      );
      assert.strictEqual(groupOf("g6"), 2);
      assert.strictEqual(groupOf("g7"), 2);
    }));

  suite.effect("clears raid_group when a player leaves confirmed state so returning after replacement never exceeds 5 players", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* RaidStore;

      seedRaidFixture(database);
      const created = yield* store.createRaid(off, { title: "Wednesday Karazhan", startsAt: START, endsAt: END, instance: "Karazhan", size: 20, isOptional: false, now: NOW });

      if (created.kind !== "created") assert.fail("Expected created raid.");
      const raidId = created.raid.id;
      const ids = ["g1", "g2", "g3", "g4", "g5", "g6"];

      for (const [index, id] of ids.entries()) {
        const charId = 100 + index;

        database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', '2026-09-01T00:00:00Z')").run(id, id);
        database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'Hero', 'warrior', 'arms', 'melee', 1)").run(charId, id, `Hero${index}`);
        database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, ?, 'in', ?)").run(raidId, id, charId, NOW);
      }

      assert.deepStrictEqual(
        yield* store.setSignupGroups(raidId, ["g1", "g2", "g3", "g4", "g5"].map(memberId => ({ memberId, group: 1 }))),
        { outcome: "saved", updated: 5 },
      );

      assert.strictEqual(yield* store.withdrawSignup({ member_id: "g1" }, raidId, NOW, CUTOFF), "withdrawn");
      assert.strictEqual(database.prepare("SELECT raid_group FROM signups WHERE raid_id = ? AND member_id = 'g1'").get(raidId)?.["raid_group"], null);

      assert.deepStrictEqual(
        yield* store.setSignupGroups(raidId, [{ memberId: "g6", group: 1 }]),
        { outcome: "saved", updated: 1 },
      );

      assert.strictEqual(yield* store.signup({ member_id: "g1" }, { raidId, characterId: 100, role: "melee", state: "in", now: NOW, cutoffAt: CUTOFF }), "signed");

      const group1Count = database.prepare("SELECT COUNT(*) AS n FROM signups WHERE raid_id = ? AND state IN ('in', 'late') AND raid_group = 1").get(raidId)?.["n"];
      assert.strictEqual(group1Count, 5);
      assert.strictEqual(database.prepare("SELECT raid_group FROM signups WHERE raid_id = ? AND member_id = 'g1'").get(raidId)?.["raid_group"], null);

      const projection = yield* EventProjectionStore;
      const eventRaid = yield* EventRaidStore;

      database.prepare("UPDATE raids SET event_version = 1 WHERE id = ?").run(raidId);
      assert.strictEqual(yield* projection.withdrawExistingSignup(NOW, 1, raidId, "g2", true, NOW), true);
      assert.strictEqual(database.prepare("SELECT raid_group FROM signups WHERE raid_id = ? AND member_id = 'g2'").get(raidId)?.["raid_group"], null);
      assert.deepStrictEqual(yield* store.setSignupGroups(raidId, [{ memberId: "g1", group: 1 }]), { outcome: "saved", updated: 1 });
      assert.strictEqual(yield* eventRaid.upsertAttendeeSignup({
        memberId: "g2",
        characterId: 101,
        state: "in",
        now: NOW,
        place: "roster",
        joinedAt: NOW,
        explicit: true,
        memberSeq: 2,
        fenceSeq: 2,
        raidId,
        eventVersion: 1,
        localDate: "2026-12-10",
      }), true);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM signups WHERE raid_id = ? AND state IN ('in', 'late') AND raid_group = 1").get(raidId)?.["n"], 5);
      assert.strictEqual(database.prepare("SELECT raid_group FROM signups WHERE raid_id = ? AND member_id = 'g2'").get(raidId)?.["raid_group"], null);
    }));
});
