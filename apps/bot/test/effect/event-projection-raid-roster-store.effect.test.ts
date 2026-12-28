import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import type { GuildEvent } from "../../src/events-domain.ts";
import { readCardCharacters, rosterDetails } from "../../src/events-card-icons.ts";
import type { D1Failed } from "../../src/stores/d1.ts";
import { EventProjectionStore } from "../../src/stores/event-projection-store.ts";
import { EventRaidStore } from "../../src/stores/event-raid-store.ts";
import { EventRosterStore } from "../../src/stores/event-roster-store.ts";

const NOW = "2026-11-02T18:00:00.000Z";

const FUTURE = "2026-11-10T02:00:00.000Z";

const FUTURE_END = "2026-11-10T05:00:00.000Z";

const MEMBER = "400000000000000001";

const MEMBER_TWO = "400000000000000002";

const CHANNEL = "300000000000000001";

const EVENT_ID = "abcdef0123456789";

function stubAllDb(results: readonly object[]): D1Database {
  const statement: D1PreparedStatement = {
    bind: () => statement,
    first: async () => null,
    all: async () => {
      const copied = JSON.parse("[]");

      copied.push(...results);

      return { results: copied };
    },
    run: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }),
  };

  return { prepare: () => statement };
}

function expectDefect<A, E>(exit: Exit.Exit<A, E>): void {
  assert.strictEqual(Exit.isFailure(exit), true);

  if (Exit.isSuccess(exit)) assert.fail("Expected a defecting Exit.");
  assert.strictEqual(Option.isNone(Cause.findErrorOption(exit.cause)), true);
  assert.strictEqual(Cause.hasDies(exit.cause), true);
}

const SAMPLE_EVENT: GuildEvent = {
  id: EVENT_ID,
  kind: "raid",
  status: "published",
  version: 1,
  title: "Molten Core",
  description: "",
  channelId: CHANNEL,
  creatorId: MEMBER,
  startsAt: FUTURE,
  endsAt: FUTURE_END,
  createdAt: NOW,
  updatedAt: NOW,
  timeZone: "UTC",
  capacity: 40,
  reminderMinutes: [15],
  publishAt: null,
  signupClosesAt: null,
  requiredRoleIds: [],
  attendeeRole: { mode: "none" },
  createThread: true,
  autoDelete: false,
  reminderMessage: "",
  repeat: null,
  unofficial: false,
  options: [{ id: "tank", label: "Tank", capacity: 2, emoji: null, requiredRoleIds: [], reminders: false }],
  attendees: [{
    memberId: MEMBER,
    displayName: "Member",
    optionId: "tank",
    seat: "main",
    status: "confirmed",
    joinedAt: NOW,
    sequence: 1,
  }],
};

layer(TestStoresLayer, { buildPerTest: true })("EventRaidStore, EventProjectionStore, and EventRosterStore", suite => {
  suite.effect("inserts, updates, and preserves attendance fence on raid sync", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const raidStore = yield* EventRaidStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'raider', ?)").run(MEMBER, NOW);
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alden', 'Vane', 'warrior', 'Protection', 'tank', 1)").run(MEMBER);
      database.prepare("INSERT INTO event_index (id, channel_id, starts_at, ends_at, status, created_at) VALUES (?, ?, ?, ?, 'published', ?)").run(EVENT_ID, CHANNEL, FUTURE, FUTURE_END, NOW);

      yield* raidStore.insertRaidIgnore({
        startsAt: FUTURE,
        endsAt: FUTURE_END,
        title: "Molten Core",
        capacity: 40,
        optional: 1,
        status: "planned",
        eventId: EVENT_ID,
        now: NOW,
        cancelledAt: null,
        cancelReason: null,
        heldUntil: null,
      });

      const updated = yield* raidStore.updateRaidFromEvent({
        startsAt: FUTURE,
        endsAt: FUTURE_END,
        title: "Molten Core",
        capacity: 40,
        version: 1,
        heldUntil: null,
        optionalFlag: 1,
        now: NOW,
        optionalValue: 1,
        cancelled: 0,
        eventId: EVENT_ID,
      });

      assert.strictEqual(updated, true);
      const raidId = yield* raidStore.readRaidIdByEvent(EVENT_ID);
      assert.ok(raidId !== null);
      assert.strictEqual(yield* raidStore.readRaidEventId(raidId), EVENT_ID);
      assert.strictEqual((yield* raidStore.readRaidVersion(raidId))?.event_version, 1);

      const saved = yield* raidStore.upsertAttendeeSignup({
        memberId: MEMBER,
        characterId: 1,
        state: "in",
        now: NOW,
        place: "tank:confirmed",
        joinedAt: NOW,
        explicit: true,
        memberSeq: 1,
        fenceSeq: 1,
        raidId,
        eventVersion: 1,
        localDate: "2026-11-09",
      });

      assert.strictEqual(saved, true);
      assert.strictEqual((yield* raidStore.listRaidSignups(raidId)).length, 1);
      assert.strictEqual((yield* raidStore.listActiveMembers(JSON.stringify([MEMBER]))).length, 1);
      assert.strictEqual((yield* raidStore.listActiveCharacters(JSON.stringify([MEMBER]))).length, 1);

      database.prepare("INSERT INTO attendance (raid_id, member_id, status, recorded_by, recorded_at) VALUES (?, ?, 'present', ?, ?)").run(raidId, MEMBER, MEMBER, NOW);
      assert.strictEqual(yield* raidStore.deleteAutomaticSignup(raidId, MEMBER, NOW, NOW, 1, NOW), false);

      database.prepare("DELETE FROM attendance WHERE raid_id = ? AND member_id = ?").run(raidId, MEMBER);
      assert.strictEqual(yield* raidStore.deleteAutomaticSignup(raidId, MEMBER, NOW, NOW, 1, NOW), true);

      assert.strictEqual((yield* raidStore.listMovableRaidEvents(CHANNEL, NOW, true)).length, 1);
      assert.strictEqual((yield* raidStore.listMovableRaidEvents(CHANNEL, NOW, false)).length, 0);
      assert.strictEqual(yield* raidStore.cancelUnofficialRaid(NOW, "Made an unofficial group.", 2, EVENT_ID), true);
    }));

  suite.effect("projects sequenced withdrawals, evidence, and character updates", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const projection = yield* EventProjectionStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'raider', ?)").run(MEMBER, NOW);
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alden', 'Vane', 'warrior', 'Protection', 'tank', 1)").run(MEMBER);
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, ?, 'Bram', 'Vane', 'paladin', 'Protection', 'tank', 0)").run(MEMBER);
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, event_id, event_version) VALUES (10, ?, ?, 'MC', 'MC', 40, 0, 'planned', ?, 2)").run(FUTURE, FUTURE_END, EVENT_ID);
      database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place, event_decision_seq) VALUES (10, ?, 1, 'in', ?, 'tank:confirmed', 1)").run(MEMBER, NOW);

      const raid = yield* projection.readPlannedRaid(EVENT_ID);
      assert.strictEqual(raid?.id, 10);
      assert.strictEqual((yield* projection.readCharacterRaid(10, EVENT_ID))?.event_version, 2);

      assert.strictEqual(yield* projection.updateCharacterUnsequenced(2, 10, MEMBER, "tank:confirmed", EVENT_ID, 2), true);
      assert.strictEqual(yield* projection.updateCharacterSequenced(1, 3, 10, MEMBER, "tank:confirmed", "tank:waiting", EVENT_ID, 2, NOW, "[]"), true);
      assert.strictEqual(yield* projection.updateCharacterSequenced(2, 2, 10, MEMBER, "tank:confirmed", "tank:waiting", EVENT_ID, 2, NOW, "[]"), false);

      const withdrew = yield* projection.withdrawExistingSignup("2026-11-02T19:00:00.000Z", 4, 10, MEMBER, true, NOW);
      assert.strictEqual(withdrew, true);
      yield* projection.upsertWithdrawalEvidence("website", 4, 10, MEMBER, "2026-11-02T19:00:00.000Z");
      assert.strictEqual((yield* projection.readEvidenceRow(10, MEMBER))?.event_decision_seq, 4);
      assert.strictEqual((yield* projection.readSignup(10, MEMBER))?.state, "out");
    }));

  suite.effect("reads confirmed roster proposals, schedule, lineup, card characters, and roster launches", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const roster = yield* EventRosterStore;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'raider', ?)").run(MEMBER, NOW);
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alden', 'Vane', 'warrior', 'Protection', 'tank', 1)").run(MEMBER);
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, event_id, event_version) VALUES (20, ?, ?, 'MC', 'MC', 40, 0, 'planned', ?, 1)").run(FUTURE, FUTURE_END, EVENT_ID);
      database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (20, ?, 1, 'in', ?, 'tank:confirmed')").run(MEMBER, NOW);
      database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, status, created_by, created_at, expires_at, confirmed_at) VALUES ('prop-1', 20, 'confirmed', ?, ?, ?, ?)").run(MEMBER, NOW, FUTURE, NOW);
      database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, seat_kind, role, seat_order, expected_state, expected_updated_at) VALUES ('prop-1', 20, ?, 1, 'main', 'tank', 1, 'in', ?)").run(MEMBER, NOW);

      assert.strictEqual(yield* roster.readConfirmedProposalId(EVENT_ID), "prop-1");
      assert.strictEqual((yield* roster.listConfirmedMainSeats("prop-1", JSON.stringify({ [MEMBER]: { joinedAt: NOW, explicit: 1, memberSeq: null } }), EVENT_ID, "2026-11-09")).length, 1);
      assert.strictEqual((yield* roster.listConfirmedReserveSeats("prop-1")).length, 0);
      assert.strictEqual((yield* roster.listAwayNames(EVENT_ID, "[]")).length, 0);
      assert.strictEqual((yield* roster.listOmittedMembers(EVENT_ID)).length, 0);
      assert.strictEqual((yield* roster.listSchedule(NOW)).length, 1);
      assert.strictEqual((yield* roster.listLineup("2026-11-09", 20, null)).length, 1);
      assert.strictEqual((yield* roster.listCardCharacters(EVENT_ID, JSON.stringify([MEMBER]))).length, 1);
      assert.strictEqual((yield* roster.listRosterCharacters(JSON.stringify([MEMBER]))).length, 1);
      assert.strictEqual((yield* roster.listRosterSavedSignups(JSON.stringify([EVENT_ID]), JSON.stringify([MEMBER]))).length, 1);

      yield* roster.upsertRosterLaunch(MEMBER, FUTURE);
      const launch = database.prepare("SELECT member_id FROM event_roster_launches WHERE member_id = ?").get(MEMBER);
      assert.ok(launch !== undefined);
    }));

  suite.effect("maps query errors to D1Failed across projection, raid, and roster stores", () =>
    Effect.gen(function* () {
      const cause = new SyntheticFault({ stage: "prepare" });
      const broken: D1Database = { prepare() { throw cause; } };

      const projectionExit = yield* Effect.exit(
        Effect.flatMap(EventProjectionStore, store => store.readPlannedRaid(EVENT_ID)).pipe(Effect.provide(EventProjectionStore.layer(broken))),
      );

      assert.strictEqual(expectD1Failure(projectionExit, "event-projection.readPlannedRaid").cause, cause);

      const raidExit = yield* Effect.exit(
        Effect.flatMap(EventRaidStore, store => store.readRaidIdByEvent(EVENT_ID)).pipe(Effect.provide(EventRaidStore.layer(broken))),
      );

      assert.strictEqual(expectD1Failure(raidExit, "event-raid.readRaidIdByEvent").cause, cause);

      const rosterExit = yield* Effect.exit(
        Effect.flatMap(EventRosterStore, store => store.readConfirmedProposalId(EVENT_ID)).pipe(Effect.provide(EventRosterStore.layer(broken))),
      );

      assert.strictEqual(expectD1Failure(rosterExit, "event-roster.readConfirmedProposalId").cause, cause);

      const raidQueryChecks: readonly [string, Effect.Effect<unknown, D1Failed, EventRaidStore>][] = [
        ["event-raid.listRaidSignups", Effect.flatMap(EventRaidStore, store => store.listRaidSignups(1))],
        ["event-raid.listActiveMembers", Effect.flatMap(EventRaidStore, store => store.listActiveMembers("[]"))],
        ["event-raid.listActiveCharacters", Effect.flatMap(EventRaidStore, store => store.listActiveCharacters("[]"))],
        ["event-raid.listRaidOutSignups", Effect.flatMap(EventRaidStore, store => store.listRaidOutSignups(EVENT_ID, NOW, "[]"))],
        ["event-raid.listActiveAbsences", Effect.flatMap(EventRaidStore, store => store.listActiveAbsences("2026-11-09", "[]"))],
        ["event-raid.listRaidAwayDecisions", Effect.flatMap(EventRaidStore, store => store.listRaidAwayDecisions(EVENT_ID, NOW, "[]"))],
        ["event-raid.listConvertedSeats", Effect.flatMap(EventRaidStore, store => store.listConvertedSeats(EVENT_ID, "Made an unofficial group.", FUTURE, NOW, "[]", "2026-11-09"))],
        ["event-raid.listMovableRaidEvents", Effect.flatMap(EventRaidStore, store => store.listMovableRaidEvents(CHANNEL, NOW, true))],
      ];

      for (const [operation, program] of raidQueryChecks) {
        const exit = yield* Effect.exit(program.pipe(Effect.provide(EventRaidStore.layer(broken))));
        assert.strictEqual(expectD1Failure(exit, operation).cause, cause);
      }

      const rosterQueryChecks: readonly [string, Effect.Effect<unknown, D1Failed, EventRosterStore>][] = [
        ["event-roster.listCardCharacters", Effect.flatMap(EventRosterStore, store => store.listCardCharacters(EVENT_ID, "[]"))],
        ["event-roster.listRosterCharacters", Effect.flatMap(EventRosterStore, store => store.listRosterCharacters("[]"))],
        ["event-roster.listRosterSavedSignups", Effect.flatMap(EventRosterStore, store => store.listRosterSavedSignups("[]", "[]"))],
      ];

      for (const [operation, program] of rosterQueryChecks) {
        const exit = yield* Effect.exit(program.pipe(Effect.provide(EventRosterStore.layer(broken))));
        assert.strictEqual(expectD1Failure(exit, operation).cause, cause);
      }
    }));

  suite.effect("decodes all seven EventRaidStore projections, empty arrays, and defects on malformed rows", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const raidStore = yield* EventRaidStore;

      assert.deepStrictEqual(yield* raidStore.listRaidSignups(999), []);
      assert.deepStrictEqual(yield* raidStore.listActiveMembers("[]"), []);
      assert.deepStrictEqual(yield* raidStore.listActiveCharacters("[]"), []);
      assert.deepStrictEqual(yield* raidStore.listRaidOutSignups(EVENT_ID, NOW, "[]"), []);
      assert.deepStrictEqual(yield* raidStore.listActiveAbsences("2026-11-09", "[]"), []);
      assert.deepStrictEqual(yield* raidStore.listRaidAwayDecisions(EVENT_ID, NOW, "[]"), []);
      assert.deepStrictEqual(yield* raidStore.listConvertedSeats(EVENT_ID, "Made an unofficial group.", FUTURE, NOW, "[]", "2026-11-09"), []);
      assert.deepStrictEqual(yield* raidStore.listMovableRaidEvents(CHANNEL, NOW, true), []);
      assert.deepStrictEqual(yield* raidStore.listMovableRaidEvents(CHANNEL, NOW, false), []);

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member One', 'raider', ?)").run(MEMBER, NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member Two', 'raider', ?)").run(MEMBER_TWO, NOW);
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alden', 'Vane', 'warrior', 'Protection', 'tank', 1)").run(MEMBER);
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, event_id, event_version) VALUES (30, ?, ?, 'MC', 'MC', 40, 1, 'planned', ?, 1)").run(FUTURE, FUTURE_END, EVENT_ID);
      database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place, roster_omitted_at, event_decision_seq) VALUES (30, ?, NULL, 'out', ?, NULL, NULL, NULL)").run(MEMBER, NOW);
      database.prepare("INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES (?, '2026-11-01', '2026-11-20', ?)").run(MEMBER, NOW);
      database.prepare("INSERT INTO raid_away_decisions (raid_id, member_id, decided_at) VALUES (30, ?, ?)").run(MEMBER, NOW);
      database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, event_id, event_version, cancel_reason) VALUES (31, ?, ?, 'MC', 'MC', 40, 0, 'cancelled', '1111111111111111', 1, 'Made an unofficial group.')").run(FUTURE, FUTURE_END);
      database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (31, ?, NULL, 'in', ?, 'tank:confirmed')").run(MEMBER_TWO, NOW);

      const signups = yield* raidStore.listRaidSignups(30);
      assert.strictEqual(signups.length, 1);
      assert.strictEqual(signups[0]?.character_id, null);
      assert.strictEqual(signups[0]?.event_place, null);
      assert.strictEqual(signups[0]?.roster_omitted_at, null);
      assert.strictEqual(signups[0]?.event_decision_seq, null);
      assert.strictEqual(signups[0]?.assigned_role, null);

      const outRows = yield* raidStore.listRaidOutSignups(EVENT_ID, NOW, JSON.stringify([MEMBER]));
      assert.deepStrictEqual(outRows, [{ member_id: MEMBER, out_at: NOW, event_place: null, roster_omitted_at: null, event_decision_seq: null }]);

      const absences = yield* raidStore.listActiveAbsences("2026-11-09", JSON.stringify([MEMBER]));
      assert.deepStrictEqual(absences, [{ member_id: MEMBER, away_at: NOW }]);

      const awayDecisions = yield* raidStore.listRaidAwayDecisions(EVENT_ID, NOW, JSON.stringify([MEMBER]));
      assert.deepStrictEqual(awayDecisions, [{ member_id: MEMBER, decided_at: NOW }]);

      const converted = yield* raidStore.listConvertedSeats("1111111111111111", "Made an unofficial group.", FUTURE, NOW, JSON.stringify([MEMBER_TWO]), "2026-11-09");
      assert.deepStrictEqual(converted, [{ member_id: MEMBER_TWO, display_name: "Member Two", role: "tank" }]);

      const badZeroSeq = stubAllDb([{
        assigned_role: null,
        member_id: MEMBER,
        state: "in",
        event_place: null,
        character_id: 1,
        updated_at: NOW,
        roster_omitted_at: null,
        event_decision_seq: 0,
      }]);

      expectDefect(yield* Effect.exit(
        Effect.flatMap(EventRaidStore, store => store.listRaidSignups(1)).pipe(Effect.provide(EventRaidStore.layer(badZeroSeq))),
      ));

      const badNegativeSeq = stubAllDb([{
        member_id: MEMBER,
        out_at: NOW,
        event_place: null,
        roster_omitted_at: null,
        event_decision_seq: -1,
      }]);

      expectDefect(yield* Effect.exit(
        Effect.flatMap(EventRaidStore, store => store.listRaidOutSignups(EVENT_ID, NOW, "[]")).pipe(Effect.provide(EventRaidStore.layer(badNegativeSeq))),
      ));

      const nonFiniteChar = stubAllDb([{
        id: Number.NaN,
        member_id: MEMBER,
        role: "tank",
        is_main: 1,
      }]);

      expectDefect(yield* Effect.exit(
        Effect.flatMap(EventRaidStore, store => store.listActiveCharacters("[]")).pipe(Effect.provide(EventRaidStore.layer(nonFiniteChar))),
      ));

      const nonFiniteSignupChar = stubAllDb([{
        assigned_role: null,
        member_id: MEMBER,
        state: "in",
        event_place: null,
        character_id: Number.POSITIVE_INFINITY,
        updated_at: NOW,
        roster_omitted_at: null,
        event_decision_seq: 1,
      }]);

      expectDefect(yield* Effect.exit(
        Effect.flatMap(EventRaidStore, store => store.listRaidSignups(1)).pipe(Effect.provide(EventRaidStore.layer(nonFiniteSignupChar))),
      ));

      const mixedIds = stubAllDb([{ id: MEMBER }, { id: 123 }]);

      expectDefect(yield* Effect.exit(
        Effect.flatMap(EventRaidStore, store => store.listActiveMembers("[]")).pipe(Effect.provide(EventRaidStore.layer(mixedIds))),
      ));

      expectDefect(yield* Effect.exit(
        Effect.flatMap(EventRaidStore, store => store.listMovableRaidEvents(CHANNEL, NOW, false)).pipe(Effect.provide(EventRaidStore.layer(mixedIds))),
      ));

      const mixedAbsences = stubAllDb([{ member_id: MEMBER, away_at: NOW }, { member_id: MEMBER_TWO, away_at: null }]);

      expectDefect(yield* Effect.exit(
        Effect.flatMap(EventRaidStore, store => store.listActiveAbsences("2026-11-09", "[]")).pipe(Effect.provide(EventRaidStore.layer(mixedAbsences))),
      ));

      const mixedConverted = stubAllDb([
        { member_id: MEMBER, display_name: "Member", role: "tank" },
        { member_id: MEMBER_TWO, display_name: "Member Two", role: 42 },
      ]);

      expectDefect(yield* Effect.exit(
        Effect.flatMap(EventRaidStore, store => store.listConvertedSeats(EVENT_ID, "Made an unofficial group.", FUTURE, NOW, "[]", "2026-11-09")).pipe(Effect.provide(EventRaidStore.layer(mixedConverted))),
      ));
    }));

  suite.effect("decodes EventRosterStore card and roster projections, group bounds, and caller fallbacks", () =>
    Effect.gen(function* () {
      const roster = yield* EventRosterStore;

      assert.deepStrictEqual(yield* roster.listCardCharacters(EVENT_ID, "[]"), []);
      assert.deepStrictEqual(yield* roster.listRosterCharacters("[]"), []);
      assert.deepStrictEqual(yield* roster.listRosterSavedSignups("[]", "[]"), []);

      const validCardsDb = stubAllDb([{
        id: 1,
        member_id: MEMBER,
        class: "warrior",
        role: "tank",
        is_main: 1,
        first_name: "Alden",
        last_name: "Vane",
        saved_id: null,
      }]);

      const cards = yield* Effect.flatMap(EventRosterStore, store => store.listCardCharacters(EVENT_ID, JSON.stringify([MEMBER]))).pipe(
        Effect.provide(EventRosterStore.layer(validCardsDb)),
      );

      assert.strictEqual(cards[0]?.saved_id, null);

      const validGroupsDb = stubAllDb([
        { event_id: EVENT_ID, member_id: MEMBER, character_id: null, raid_group: 1, assigned_role: null },
        { event_id: EVENT_ID, member_id: MEMBER_TWO, character_id: 2, raid_group: 8, assigned_role: "melee" },
      ]);

      const savedGroups = yield* Effect.flatMap(EventRosterStore, store => store.listRosterSavedSignups(JSON.stringify([EVENT_ID]), JSON.stringify([MEMBER, MEMBER_TWO]))).pipe(
        Effect.provide(EventRosterStore.layer(validGroupsDb)),
      );

      assert.strictEqual(savedGroups[0]?.raid_group, 1);
      assert.strictEqual(savedGroups[0]?.character_id, null);
      assert.strictEqual(savedGroups[0]?.assigned_role, null);
      assert.strictEqual(savedGroups[1]?.raid_group, 8);

      for (const badGroup of [0, 9]) {
        const badGroupExit = yield* Effect.exit(
          Effect.flatMap(EventRosterStore, store => store.listRosterSavedSignups(JSON.stringify([EVENT_ID]), JSON.stringify([MEMBER]))).pipe(
            Effect.provide(EventRosterStore.layer(stubAllDb([
              { event_id: EVENT_ID, member_id: MEMBER, character_id: 1, raid_group: badGroup, assigned_role: null },
            ]))),
          ),
        );

        expectD1Failure(badGroupExit, "event-roster.listRosterSavedSignups");
      }

      const badCardExit = yield* Effect.exit(
        Effect.flatMap(EventRosterStore, store => store.listCardCharacters(EVENT_ID, JSON.stringify([MEMBER]))).pipe(
          Effect.provide(EventRosterStore.layer(stubAllDb([
            { id: Number.NaN, member_id: MEMBER, class: "warrior", role: "tank", is_main: 1, first_name: "Alden", last_name: "Vane", saved_id: null },
          ]))),
        ),
      );

      expectD1Failure(badCardExit, "event-roster.listCardCharacters");

      const badRosterCharExit = yield* Effect.exit(
        Effect.flatMap(EventRosterStore, store => store.listRosterCharacters(JSON.stringify([MEMBER]))).pipe(
          Effect.provide(EventRosterStore.layer(stubAllDb([
            { id: 1, member_id: MEMBER, class: "warrior", role: "tank", is_main: Number.POSITIVE_INFINITY, first_name: "Alden", last_name: "Vane" },
          ]))),
        ),
      );

      expectD1Failure(badRosterCharExit, "event-roster.listRosterCharacters");

      const cardFallback = yield* readCardCharacters(SAMPLE_EVENT).pipe(
        Effect.provide(EventRosterStore.layer(stubAllDb([{ id: "bad" }]))),
      );

      assert.strictEqual(cardFallback, null);

      const rosterFallback = yield* rosterDetails([{ eventId: EVENT_ID, memberId: MEMBER, optionId: "tank" }]).pipe(
        Effect.provide(EventRosterStore.layer(stubAllDb([{ id: "bad" }]))),
      );

      assert.strictEqual(rosterFallback.size, 0);
    }));
});
