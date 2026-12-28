import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { InvalidInput, RequestTime, runEffect } from "../../src/capabilities/contract.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import {
  assignBossDutyAction,
  draftRaidAction,
  raidAttendanceAction,
  raidCheckAction,
  RaidOfficerCall,
  RaidOfficerDrafts,
  RaidOfficerReads,
  RaidOfficerWrites,
  recordAttendanceAction,
  setClassSeatsAction,
  setRaidGroupsAction,
  type OfficerRaidDraftJobs,
  type OfficerRaidReadJobs,
  type OfficerRaidWriteJobs,
} from "../../src/capabilities/raid-officer.ts";
import {
  markBossReadyAction,
  postRaidRosterAction,
  raidPlanAction,
  RaidPrep,
  type BossRef,
  type PrepJobs,
} from "../../src/capabilities/raid-prep.ts";
import type { RaidCommandRecord } from "../../src/stores/raid-store.ts";
import { withFakeOperation } from "../run-effect.ts";

const NOW = "2026-12-15T12:00:00.000Z";

const LATER = "2026-12-20T19:00:00.000Z";

const RAID: RaidCommandRecord = {
  id: 7, starts_at: LATER, ends_at: "2026-12-20T22:00:00.000Z", instance: "Karazhan", title: "R7", size: 10, is_optional: 0, status: "planned",
  discord_msg: null, discord_thread: null, roster_discord_message: null, cancel_reason: null, cancelled_by: null, cancelled_at: null,
};

const label = (raid: Pick<RaidCommandRecord, "title">) => raid.title;

const unexpected = (name: string) => (): never => {
  throw new Error(`unexpected job: ${name}`);
};

const testNames = (discord: string, character: string | null | undefined) => ({
  name: character ?? "no character linked",
  character: character ?? null,
  discord: discord === character ? undefined : discord,
});

const OFFICER_BASE = {
  isOfficer: unexpected("isOfficer"),
  isRaidLead: unexpected("isRaidLead"),
  raid: unexpected("raid"),
  label,
};

const BLOCKED_READS: OfficerRaidReadJobs = {
  ...OFFICER_BASE,
  raids: unexpected("raids"),
  viewer: unexpected("viewer"),
  names: testNames,
  attendanceRows: unexpected("attendanceRows"),
  attendanceDetail: unexpected("attendanceDetail"),
  attendanceHistory: unexpected("attendanceHistory"),
  checkReport: unexpected("checkReport"),
};

const BLOCKED_WRITES: OfficerRaidWriteJobs = {
  ...OFFICER_BASE,
  names: testNames,
  recordAttendance: unexpected("recordAttendance"),
  attendanceRows: unexpected("attendanceRows"),
  assignmentsReady: unexpected("assignmentsReady"),
  bossPlan: unexpected("bossPlan"),
  assign: unexpected("assign"),
  queueAssignment: unexpected("queueAssignment"),
  saveSeatClasses: unexpected("saveSeatClasses"),
  confirmedMembers: unexpected("confirmedMembers"),
  saveGroups: unexpected("saveGroups"),
};

const BLOCKED_DRAFTS: OfficerRaidDraftJobs = {
  ...OFFICER_BASE,
  viewer: unexpected("viewer"),
  post: unexpected("post"),
  rosterReady: unexpected("rosterReady"),
  wrongProposalRaid: unexpected("wrongProposalRaid"),
  startsTogether: unexpected("startsTogether"),
  pendingProposal: unexpected("pendingProposal"),
  editedSeats: unexpected("editedSeats"),
  buildRoster: unexpected("buildRoster"),
  proposalCard: unexpected("proposalCard"),
  planDraftReady: unexpected("planDraftReady"),
  planDraftState: unexpected("planDraftState"),
  startPlanDraft: unexpected("startPlanDraft"),
};

const officerReads = (parts: Partial<OfficerRaidReadJobs> = {}) => Context.make(RaidOfficerReads, { ...BLOCKED_READS, ...parts }).pipe(
  Context.add(RequestTime, { now: NOW }),
);

const officerWrites = (parts: Partial<OfficerRaidWriteJobs> = {}) => Context.make(RaidOfficerWrites, { ...BLOCKED_WRITES, ...parts });

const officerWritesWithCall = (parts: Partial<OfficerRaidWriteJobs> = {}, callKey: () => Effect.Effect<string> = unexpected("callKey")) =>
  Context.add(officerWrites(parts), RaidOfficerCall, { callKey });

const officerDrafts = (parts: Partial<OfficerRaidDraftJobs> = {}, callKey: () => Effect.Effect<string> = unexpected("callKey")) =>
  Context.make(RaidOfficerDrafts, { ...BLOCKED_DRAFTS, ...parts }).pipe(
    Context.add(RequestTime, { now: NOW }),
    Context.add(RaidOfficerCall, { callKey }),
  );

const yes = () => Effect.succeed(true);

const no = () => Effect.succeed(false);

const nextRaid = () => Effect.succeed<RaidCommandRecord | null>(RAID);

const prepJobs = (parts: Partial<PrepJobs> = {}): PrepJobs => ({
  canPrepare: yes,
  findBoss: () => Effect.succeed<BossRef | null>({ raid: 7, boss: "Moroes" }),
  label,
  raid: nextRaid,
  isHeld: unexpected("isHeld"),
  canReadRoster: unexpected("canReadRoster"),
  confirmedRoster: unexpected("confirmedRoster"),
  isOfficer: unexpected("isOfficer"),
  bossPlan: unexpected("bossPlan"),
  assignment: unexpected("assignment"),
  overview: unexpected("overview"),
  markReady: unexpected("markReady"),
  ...parts,
});

const prepServices = (parts: Partial<PrepJobs> = {}) => Context.make(RaidPrep, prepJobs(parts));

const expectDefect = <A, E, R>(effect: Effect.Effect<A, E, R>, fault: Error) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.ok(Exit.isFailure(exit) && Cause.squash(exit.cause) === fault);
  });

const checkInvalid = <A, E, R>(name: string, inputs: readonly Schema.Json[], runEff: (value: Schema.Json) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    for (const value of inputs) {
      const viaEffect = yield* Effect.result(runEff(value));
      assert.ok(Result.isFailure(viaEffect) && viaEffect.failure instanceof InvalidInput && viaEffect.failure.capability === name, `${name} runEffect ${JSON.stringify(value)}`);
    }
  });

it.effect("raid-prep runEffect rejects invalid input, refuses non-prep callers, stays lazy, and propagates defects", () =>
  withFakeOperation(Effect.gen(function* () {
    const blocked = prepServices({ canPrepare: unexpected("canPrepare"), findBoss: unexpected("findBoss"), raid: unexpected("raid") });
    const protoWithOwnKey: Record<string, Record<string, number>> = Object.defineProperty({}, "__proto__", { value: { a: 1 }, enumerable: true });

    const planInvalid: readonly Schema.Json[] = [null, [], "x", { raid: 0 }, { raid: 1_000_000_000 }, { raid: 1.5 }, { boss: "   " }, { boss: "a".repeat(101) }, { extra: 1 }, protoWithOwnKey];
    const readyInvalid: readonly Schema.Json[] = [null, {}, { boss: "   " }, { boss: "a".repeat(101) }, { boss: "Moroes", raid: 0 }, { boss: "Moroes", extra: 1 }, protoWithOwnKey];
    const rosterInvalid: readonly Schema.Json[] = [null, [], "x", { raid: 0 }, { raid: 1_000_000_000 }, { raid: 2.5 }, { extra: 1 }, protoWithOwnKey];

    yield* checkInvalid("raid_plan", planInvalid, value => runEffect(raidPlanAction, value, blocked));
    yield* checkInvalid("mark_boss_ready", readyInvalid, value => runEffect(markBossReadyAction, value, blocked));
    yield* checkInvalid("post_raid_roster", rosterInvalid, value => runEffect(postRaidRosterAction, value, blocked));

    const denied = prepServices({ canPrepare: no, findBoss: unexpected("findBoss"), raid: unexpected("raid") });
    assert.deepEqual(yield* Effect.result(runEffect(raidPlanAction, {}, denied)), Result.fail({ error: "Raid prep is only for active raid members." }));

    const seen: (readonly [string, BossRef])[] = [];
    let prepareCalls = 0;

    const boss = prepServices({
      canPrepare: () => Effect.sync(() => {
        prepareCalls += 1;

        return true;
      }),
      bossPlan: found => Effect.sync(() => {
        seen.push(["bossPlan", found]);

        return { boss: "Moroes", thread: "https://discord.com/channels/1/2" };
      }),
      assignment: found => Effect.sync(() => {
        seen.push(["assignment", found]);

        return { assignment: "interrupt", markedReady: true };
      }),
    });

    const lazy = runEffect(raidPlanAction, { boss: "  moroes  " }, boss);
    assert.equal(prepareCalls, 0, "runEffect stays lazy until executed");
    assert.deepEqual(yield* lazy, { raid: 7, boss: "Moroes", thread: "https://discord.com/channels/1/2", yourAssignment: "interrupt", markedReady: true });
    assert.equal(prepareCalls, 1);
    assert.deepEqual(seen, [["bossPlan", { raid: 7, boss: "Moroes" }], ["assignment", { raid: 7, boss: "Moroes" }]]);

    const readyCalls: BossRef[] = [];
    const lookedUp: (readonly [string, number | undefined])[] = [];

    const ready = prepServices({
      findBoss: (name, raid) => Effect.sync(() => {
        lookedUp.push([name, raid]);

        return { raid: raid ?? 7, boss: "Moroes" };
      }),
      markReady: found => Effect.sync(() => {
        readyCalls.push(found);

        return "ok";
      }),
    });

    const lazyReady = runEffect(markBossReadyAction, { boss: "  Moroes  ", raid: 7 }, ready);
    assert.equal(readyCalls.length, 0, "mark_boss_ready runEffect stays lazy");
    assert.deepEqual(yield* lazyReady, { outcome: "ready", boss: "Moroes", message: "Marked Moroes ready." });
    assert.deepEqual(lookedUp, [["Moroes", 7]]);
    assert.deepEqual(readyCalls, [{ raid: 7, boss: "Moroes" }]);

    const published: string[] = [];

    const roster = prepServices({
      isHeld: no,
      canReadRoster: yes,
      confirmedRoster: () => Effect.succeed({
        lines: "Tanks\n- Aria",
        publishCard: () => Effect.sync(() => {
          published.push("card");

          return "It is posting in #official-raids.";
        }),
      }),
      isOfficer: yes,
    });

    const lazyRoster = runEffect(postRaidRosterAction, {}, roster);
    assert.deepEqual(published, [], "post_raid_roster runEffect stays lazy");
    assert.deepEqual(yield* lazyRoster, { outcome: "confirmed", raid: 7, label: "R7", roster: "Tanks\n- Aria", card: "It is posting in #official-raids." });
    assert.deepEqual(published, ["card"]);

    for (const fault of [new Error("storage fault"), new LeaseLost("lease lost")]) {
      const fail = () => Effect.promise<never>(() => Promise.reject(fault));

      yield* expectDefect(runEffect(raidPlanAction, { boss: "Moroes" }, prepServices({ canPrepare: fail, findBoss: unexpected("findBoss"), raid: unexpected("raid") })), fault);
      yield* expectDefect(runEffect(raidPlanAction, { boss: "Moroes" }, prepServices({ bossPlan: fail, assignment: unexpected("assignment") })), fault);
      yield* expectDefect(runEffect(raidPlanAction, {}, prepServices({ overview: fail })), fault);
      yield* expectDefect(runEffect(markBossReadyAction, { boss: "Moroes" }, prepServices({ canPrepare: fail, findBoss: unexpected("findBoss") })), fault);
      yield* expectDefect(runEffect(markBossReadyAction, { boss: "Moroes" }, prepServices({ markReady: fail })), fault);
      yield* expectDefect(runEffect(postRaidRosterAction, {}, prepServices({ isHeld: fail, canReadRoster: unexpected("canReadRoster") })), fault);
      yield* expectDefect(runEffect(postRaidRosterAction, {}, prepServices({ isHeld: no, canReadRoster: yes, confirmedRoster: () => Effect.succeed({ lines: "Tanks", publishCard: unexpected("publishCard") }), isOfficer: fail })), fault);
      yield* expectDefect(runEffect(postRaidRosterAction, {}, prepServices({ isHeld: no, canReadRoster: yes, confirmedRoster: () => Effect.succeed({ lines: "Tanks", publishCard: fail }), isOfficer: yes })), fault);
    }
  })));

it.effect("raid-officer runEffect rejects invalid input, stays lazy, and propagates defects", () =>
  withFakeOperation(Effect.gen(function* () {
    const reads = officerReads();
    const writes = officerWrites();
    const writesCall = officerWritesWithCall();
    const protoWithOwnKey: Record<string, Record<string, number>> = Object.defineProperty({}, "__proto__", { value: { a: 1 }, enumerable: true });

    yield* checkInvalid(
      "record_attendance",
      [null, {}, { raid: 0, memberId: "70000000000000001", status: "present" }, { raid: 7, memberId: "123", status: "present" }, { raid: 7, memberId: "70000000000000001", status: "present", minutes: 120 }, { raid: 7, memberId: "70000000000000001", status: "present", extra: 1 }, protoWithOwnKey],
      value => runEffect(recordAttendanceAction, value, writes),
    );
    yield* checkInvalid(
      "raid_attendance",
      [null, {}, { raid: 7, date: "2026-12-10" }, { raid: 7, role: "dps" }, { scope: "history", raid: 7 }, { scope: "history", date: "2026-12-10" }, { scope: "history", signup: ["in"] }, { scope: "history", minAttended: 5, maxAttended: 3 }, { scope: "history", from: "2026-12-10", to: "2026-12-01" }, { date: "2025-02-29" }, { date: "2026-04-31" }, { scope: "history", extra: 1 }, protoWithOwnKey],
      value => runEffect(raidAttendanceAction, value, reads),
    );
    yield* checkInvalid(
      "raid_check",
      [null, [], { raid: 0 }, { raid: 1.5 }, { extra: 1 }, protoWithOwnKey],
      value => runEffect(raidCheckAction, value, reads),
    );
    yield* checkInvalid(
      "assign_boss_duty",
      [null, {}, { boss: "   ", memberId: "70000000000000001", duty: "x" }, { boss: "M", memberId: "bad", duty: "x" }, { boss: "M", memberId: "70000000000000001", duty: "" }, { boss: "M", memberId: "70000000000000001", duty: "x", extra: 1 }, protoWithOwnKey],
      value => runEffect(assignBossDutyAction, value, writesCall),
    );
    yield* checkInvalid(
      "set_class_seats",
      [null, {}, { role: "dps", classes: ["Mage"] }, { role: "tank", classes: [] }, { role: "tank", classes: ["ab"] }, { role: "tank", classes: ["Mage"], extra: 1 }, protoWithOwnKey],
      value => runEffect(setClassSeatsAction, value, writes),
    );
    yield* checkInvalid(
      "set_raid_groups",
      [null, {}, { assignments: [] }, { assignments: [{ memberId: "70000000000000001", group: 0 }] }, { assignments: [{ memberId: "70000000000000001", group: 9 }] }, { assignments: [{ memberId: "70000000000000001", group: 1 }, { memberId: "70000000000000001", group: 2 }] }, { assignments: [{ memberId: "70000000000000001", group: 1 }], extra: 1 }, protoWithOwnKey],
      value => runEffect(setRaidGroupsAction, value, writes),
    );

    let officerChecks = 0;

    const countOfficer = () => Effect.sync(() => {
      officerChecks += 1;

      return true;
    });

    const lazyCheck = runEffect(raidCheckAction, {}, officerReads({ isOfficer: countOfficer, raid: nextRaid, checkReport: () => Effect.succeed("ok") }));
    assert.equal(officerChecks, 0, "runEffect stays lazy until executed");
    assert.deepEqual(yield* lazyCheck, { raid: 7, report: "ok" });
    assert.equal(officerChecks, 1);

    const member = "70000000000000001";

    for (const fault of [new Error("storage fault"), new LeaseLost("lease lost")]) {
      const failEffect = () => Effect.promise<never>(() => Promise.reject(fault));

      yield* expectDefect(runEffect(raidCheckAction, {}, officerReads({ isOfficer: failEffect })), fault);
      yield* expectDefect(runEffect(raidAttendanceAction, { raid: 7 }, officerReads({ isRaidLead: failEffect })), fault);
      yield* expectDefect(runEffect(recordAttendanceAction, { raid: 7, memberId: member, status: "present" }, officerWrites({ isOfficer: yes, raid: nextRaid, recordAttendance: failEffect })), fault);
      yield* expectDefect(runEffect(assignBossDutyAction, { boss: "Moroes", memberId: member, duty: "x" }, officerWritesWithCall({ isOfficer: yes, raid: nextRaid, assignmentsReady: () => true, isRaidLead: yes, bossPlan: () => Effect.succeed({ boss: "Moroes", threadId: "t1" }), assign: failEffect }, () => Effect.succeed("k"))), fault);
      yield* expectDefect(runEffect(setClassSeatsAction, { role: "tank", classes: ["Warrior"] }, officerWrites({ isOfficer: yes, saveSeatClasses: failEffect })), fault);
      yield* expectDefect(runEffect(setRaidGroupsAction, { assignments: [{ memberId: member, group: 1 }] }, officerWrites({ isOfficer: yes, raid: nextRaid, isRaidLead: yes, confirmedMembers: failEffect })), fault);
      yield* expectDefect(runEffect(draftRaidAction, { action: "plan" }, officerDrafts({ isOfficer: yes, raid: nextRaid, planDraftReady: () => true, planDraftState: failEffect }, () => Effect.succeed("k"))), fault);
    }
  })));
