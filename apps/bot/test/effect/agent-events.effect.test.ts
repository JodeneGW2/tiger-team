import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { RequestTime, type Operations, type Stop } from "../../src/capabilities/contract.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { withFakeOperation } from "../run-effect.ts";
import {
  CallerRefused,
  ChangeRefused,
  RunBoard,
  RunCaller,
  RunChanges,
  RunRequest,
  RunRules,
  cancelRaidSeries,
  cancelRun,
  createRun,
  deleteRun,
  editRun,
  guildRuns,
  joinRun,
  publishRun,
  rescheduleRun,
  runView,
  type Rules,
  type Run,
  type RunDetails,
  type RunDraft,
  type RunJoin,
  type RunMember,
  type RunMove,
  type RunPeriod,
  type RunTarget,
} from "../../src/capabilities/events.ts";
import { Cancelled, Changed, Created, Joined, JoinRefusal, Listing, Refusal } from "../../src/capabilities/events-contracts.ts";
import { RaidCancel, type EventCancelInspection, type EventRaidCancelRecord, type RaidCancelNotice } from "../../src/capabilities/raid-cancel.ts";
import { RaidSignup } from "../../src/capabilities/signups.ts";
import type { EventActor } from "../../src/events-access.ts";
import { discordTime, eventZoneTime } from "../../src/events-card.ts";
import { dungeonOptions, eventHeld, decodeEventInput, eventSignupOpen, type GuildEvent } from "../../src/events-domain.ts";
import { isMemberRun } from "../../src/capabilities/event-management.ts";

function serve<A, E extends object, F, FE extends object, R>(program: Effect.Effect<A, F | Stop, R>, answer: Schema.Codec<A, E>, services: Context.Context<Exclude<R, Operations>>, refusal: Schema.Codec<F, FE>): Effect.Effect<E | FE>;
function serve<A, E extends object, R>(program: Effect.Effect<A, Refusal | Stop, R>, answer: Schema.Codec<A, E>, services: Context.Context<Exclude<R, Operations>>): Effect.Effect<E | Refusal>;
function serve<A, E extends object, R>(program: Effect.Effect<A, JoinRefusal | Stop, R>, answer: Schema.Codec<A, E>, services: Context.Context<Exclude<R, Operations>>, refusal: Schema.Codec<JoinRefusal, JoinRefusal> = Refusal): Effect.Effect<E | JoinRefusal> {
  return withFakeOperation(program).pipe(
    Effect.result,
    Effect.provideContext(services),
    Effect.map(outcome => {
      if (Result.isSuccess(outcome)) return Schema.encodeSync(answer)(outcome.success);

      if (outcome.failure instanceof D1Failed || outcome.failure instanceof LeaseLost) throw outcome.failure;

      return Schema.encodeSync(refusal)(outcome.failure);
    }),
  );
}

const channel = "300000000000000001";

const organizer = "400000000000000001";

const other = "400000000000000002";

const officerId = "400000000000000009";

const now = "2026-11-08T18:00:00.000Z";

function run(): GuildEvent {
  return { ...decodeEventInput({ kind: "dungeon", title: "Deadmines", startsAt: "2026-11-09T01:00:00.000Z", endsAt: "2026-11-09T02:00:00.000Z",
    timeZone: "America/Chicago", channelId: channel, status: "published", capacity: 5, options: dungeonOptions, reminderMinutes: [30] }),
  id: "abcdef0123456789", status: "published", creatorId: organizer, createdAt: now, updatedAt: now, version: 3, attendees: [] };
}

const actorOf = (memberId: string, canManage = false): EventActor => ({ memberId, displayName: "Member", roles: [], canManage, isOwner: false });

const rules: Rules = { discordTime, zoneTime: eventZoneTime, memberRun: isMemberRun };

const known = (event: GuildEvent): Run => ({ event, held: eventHeld(event), signupOpen: eventSignupOpen(event, now) });

const json = Schema.Json;

type JobInput =
  | (RunTarget & { readonly move?: RunMove; readonly details?: RunDetails })
  | Omit<RunTarget, "version">
  | { readonly eventId: string; readonly choice: string | null | undefined; readonly now: string; readonly callId: string | undefined }
  | { readonly actor: RunMember; readonly draft: RunDraft; readonly key: string; readonly now: string }
  | { readonly actor: RunMember; readonly period: RunPeriod; readonly at: string }
  | { readonly actor: RunMember; readonly eventId: string }
  | { readonly eventId: string; readonly reason: string; readonly now: string }
  | { readonly notice: RaidCancelNotice; readonly now: string }
  | Readonly<Record<string, never>>;

const plain = (value: JobInput): typeof json.Type => Schema.decodeUnknownSync(json)(JSON.parse(JSON.stringify(value)));

type Job = readonly [string, JobInput];

interface Fixed {
  readonly actor?: Effect.Effect<EventActor, CallerRefused>;
  readonly events?: readonly GuildEvent[];
  readonly memberChannel?: boolean;
  readonly saved?: Effect.Effect<Run, ChangeRefused>;
  readonly join?: Effect.Effect<RunJoin, ChangeRefused>;
  readonly inspectCancel?: EventCancelInspection;
  readonly servingOfficer?: boolean;
  readonly recordCancel?: EventRaidCancelRecord;
  readonly noticeQueued?: boolean;
  readonly optionalRaids?: string | undefined;
  readonly callId?: string | undefined;
}

function fixed(options: Fixed = {}) {
  const jobs: Job[] = [];
  const saved = options.saved ?? Effect.succeed(known(run()));

  const did = (name: string) => (job: JobInput) => {
    jobs.push([name, job]);

    return saved;
  };

  const services = Context.make(RunCaller, { actor: options.actor ?? Effect.succeed(actorOf(organizer)) }).pipe(
    Context.add(RunBoard, {
      page: request => Effect.sync(() => {
        jobs.push(["page", request]);

        return { runs: (options.events ?? [run()]).map(known), more: true };
      }),
      memberChannel: Effect.sync(() => {
        jobs.push(["memberChannel", {}]);

        return options.memberChannel ?? false;
      }),
    }),
    Context.add(RunChanges, {
      reschedule: did("reschedule"), edit: did("edit"), cancel: did("cancel"), cancelSeries: did("cancelSeries"), publish: did("publish"), remove: did("remove"), create: did("create"),
      join: job => {
        jobs.push(["join", job]);

        return options.join ?? Effect.succeed({ actor: actorOf(organizer), run: known(run()), outcome: "unchanged", signup: null });
      },
    }),
    Context.add(RunRules, rules),
    Context.add(RaidCancel, {
      authorizeOfficer: () => Effect.die(new Error("event branch must not call RaidCancel.authorizeOfficer")),
      isServingOfficer: () => Effect.succeed(options.servingOfficer ?? true),
      raid: () => Effect.die(new Error("event branch must not call RaidCancel.raid")),
      isHeld: () => Effect.die(new Error("event branch must not call RaidCancel.isHeld")),
      cancel: () => Effect.die(new Error("event branch must not call RaidCancel.cancel")),
      inspectEvent: job => Effect.sync(() => {
        jobs.push(["inspectCancel", job]);

        return options.inspectCancel ?? { kind: "non_official" };
      }),
      recordEventCancel: job => Effect.sync(() => {
        jobs.push(["recordCancel", job]);

        return options.recordCancel ?? { kind: "recorded", raid: { id: 7, label: "R7" }, outcome: "cancelled" };
      }),
      postNotice: (notice, at) => Effect.sync(() => {
        jobs.push(["postNotice", { notice, now: at }]);

        return options.noticeQueued ?? true;
      }),
    }),
    Context.add(RaidSignup, {
      raid: () => Effect.die(new Error("event branch must not call RaidSignup.raid")),
      label: () => { throw new Error("event branch must not call RaidSignup.label"); },
      previous: () => Effect.die(new Error("event branch must not call RaidSignup.previous")),
      hasEvent: () => Effect.die(new Error("event branch must not call RaidSignup.hasEvent")),
      withdraw: () => Effect.die(new Error("event branch must not call RaidSignup.withdraw")),
      character: () => Effect.die(new Error("event branch must not call RaidSignup.character")),
      signup: () => Effect.die(new Error("event branch must not call RaidSignup.signup")),
    }),
    Context.add(RunRequest, { requestId: "request-1", callId: options.callId, optionalRaidsChannelId: options.optionalRaids }),
    Context.add(RequestTime, { now }),
  );

  return { services, jobs };
}

const ref = { eventId: "abcdef0123456789", version: 3 };

const refuse = (message: string, status = 400) => Effect.fail(new ChangeRefused({ message, status }));

const STALE = "The run changed after your read. Read guild_runs again and check before one more try. Nothing was changed.";

it.effect("guild_runs refuses a stage with no events, and gives the refusal of the membership check as it is", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* serve(guildRuns({}), Listing, fixed({ actor: Effect.fail(new CallerRefused({ reason: "unavailable", message: null })) }).services), { error: "Events are not available here." });
    assert.deepEqual(yield* serve(guildRuns({}), Listing, fixed({ actor: Effect.fail(new CallerRefused({ reason: "membership", message: "You are not in the guild." })) }).services), { error: "You are not in the guild." });
  }));

it.effect("guild_runs reads the period that the caller names, and asks for the reply channel only when the caller is an officer", () =>
  Effect.gen(function* () {
    const member = fixed({ actor: Effect.succeed(actorOf(other)), memberChannel: true });
    const answer = yield* serve(guildRuns({}), Listing, member.services);

    assert.ok("runs" in answer);
    assert.equal(answer.more, true);
    assert.deepEqual(member.jobs[0], ["page", { actor: actorOf(other), period: "upcoming", at: now }]);

    const past = fixed({ actor: Effect.succeed(actorOf(officerId, true)) });

    yield* serve(guildRuns({ period: "past" }), Listing, past.services);
    assert.deepEqual(past.jobs[1], ["page", { actor: actorOf(officerId, true), period: "past", at: now }]);
  }));

it.effect("an officer in a member channel reads no draft and no held event", () =>
  Effect.gen(function* () {
    const draft: GuildEvent = { ...run(), id: "0123456789abcdef", status: "draft" };
    const held: GuildEvent = { ...run(), id: "1123456789abcdef", publishAt: "2026-11-10T01:00:00.000Z" };
    const officer = { actor: Effect.succeed(actorOf(officerId, true)), events: [run(), draft, held] };

    for (const period of ["drafts", "scheduled"] as const) {
      const inMemberChannel = fixed({ ...officer, memberChannel: true });

      assert.deepEqual(yield* serve(guildRuns({ period }), Listing, inMemberChannel.services), { error: "Drafts and held events show only in the officers channel or in a DM with me." });
      assert.deepEqual(inMemberChannel.jobs.map(([name]) => name), ["memberChannel"], "the page is not read");
    }

    const inMember = yield* serve(guildRuns({}), Listing, fixed({ ...officer, memberChannel: true }).services);
    const inOfficers = yield* serve(guildRuns({}), Listing, fixed({ ...officer, memberChannel: false }).services);

    assert.deepEqual("runs" in inMember && inMember.runs.map(item => item.eventId), ["abcdef0123456789"]);
    assert.deepEqual("runs" in inOfficers && inOfficers.runs.map(item => [item.eventId, item.held]), [["abcdef0123456789", false], ["0123456789abcdef", false], ["1123456789abcdef", true]]);
  }));

it.effect("each change asks its job once with the caller, the version and the time of the request, and answers with its outcome", () =>
  Effect.gen(function* () {
    const target = { actor: actorOf(organizer), ...ref, now };

    const cases = [
      ["rescheduled", "reschedule", rescheduleRun({ ...ref, date: "2026-11-12", time: "19:00", durationMinutes: 90 }), { ...target, move: { date: "2026-11-12", time: "19:00", durationMinutes: 90 } }],
      ["edited", "edit", editRun({ ...ref, title: "New" }), { ...target, details: { title: "New" } }],
      ["published", "publish", publishRun(ref), target],
      ["deleted", "remove", deleteRun({ ...ref, confirm: true }), target],
      ["series_cancelled", "cancelSeries", cancelRaidSeries({ eventId: ref.eventId }), { actor: actorOf(organizer), eventId: ref.eventId, now }],
    ] as const;

    for (const [outcome, job, program, expected] of cases) {
      const { services, jobs } = fixed();
      const answer = yield* serve(program, Changed, services);

      assert.ok("outcome" in answer);
      assert.equal(answer.outcome, outcome);
      assert.equal(answer.run.eventId, ref.eventId);
      assert.deepEqual(jobs.map(([name]) => name), [job]);
      assert.deepEqual(jobs.map(([, entry]) => plain(entry)), [expected]);
    }
  }));

it.effect("cancel_run preserves non-official outcomes and enforces official-raid reason, version, start time, officer rank, held notice, and partial-failure honesty", () =>
  Effect.gen(function* () {
    const target = { actor: actorOf(organizer), ...ref, now };
    const nonOfficial = fixed();
    const nonOfficialAnswer = yield* serve(cancelRun(ref), Cancelled, nonOfficial.services);

    assert.ok("run" in nonOfficialAnswer);
    assert.deepEqual(Object.keys(nonOfficialAnswer), ["outcome", "run"]);
    assert.equal(nonOfficialAnswer.outcome, "cancelled");
    assert.deepEqual(nonOfficial.jobs.map(([name, job]) => [name, plain(job)]), [
      ["inspectCancel", { actor: actorOf(organizer), eventId: ref.eventId }],
      ["cancel", target],
    ]);

    const officialEvent: GuildEvent = { ...run(), kind: "raid", unofficial: false, status: "cancelled", version: 4 };
    const officialLive: EventCancelInspection = { kind: "official_raid", version: 3, status: "published", startsAt: "2026-11-09T01:00:00.000Z", held: false };

    for (const [input, opts, expected] of [
      [ref, { inspectCancel: officialLive }, "Give a reason to cancel an official raid. Nothing was changed."],
      [{ ...ref, version: 2, reason: "x" }, { inspectCancel: officialLive }, STALE],
      [{ ...ref, reason: "x" }, { inspectCancel: { ...officialLive, startsAt: now } }, "That raid already started, so it cannot be cancelled. Nothing was changed."],
      [{ ...ref, reason: "x" }, { inspectCancel: officialLive, servingOfficer: false }, "Only current officers and the GM can do this. Nothing was changed."],
      [ref, { inspectCancel: { kind: "refused", message: "Only a current officer can manage raid events.", status: 403 } }, "Only a current officer can manage raid events. Nothing was changed."],
    ] as const) {
      const runState = fixed(opts);

      assert.deepEqual(yield* serve(cancelRun(input), Cancelled, runState.services), { error: expected }, JSON.stringify(input));
      assert.equal(runState.jobs.some(([name]) => name === "cancel"), false);
    }

    const raced = fixed({ inspectCancel: { kind: "non_official" }, saved: Effect.succeed(known(officialEvent)) });

    assert.deepEqual(yield* serve(cancelRun(ref), Cancelled, raced.services), { error: STALE });

    const visible = fixed({ inspectCancel: officialLive, saved: Effect.succeed(known(officialEvent)) });
    const visibleReply = yield* serve(cancelRun({ ...ref, reason: "tank out" }), Cancelled, visible.services);

    assert.ok("run" in visibleReply && visibleReply.outcome === "cancelled");
    assert.deepEqual([visibleReply.raid, visibleReply.noticeQueued, visibleReply.message], [
      { id: 7, label: "R7" }, true, "The raid is cancelled and the notice is queued for #raid.",
    ]);
    assert.deepEqual(visible.jobs.map(([name]) => name), ["inspectCancel", "cancel", "recordCancel", "postNotice"]);

    const held = fixed({ inspectCancel: { ...officialLive, held: true }, saved: Effect.succeed(known(officialEvent)) });
    const heldReply = yield* serve(cancelRun({ ...ref, reason: "tank out" }), Cancelled, held.services);

    assert.ok("run" in heldReply && heldReply.outcome === "cancelled");
    assert.equal(heldReply.noticeQueued, false);
    assert.equal(heldReply.message, "Cancelled held raid R7. Nothing was posted in #raid.");
    assert.equal(held.jobs.some(([name]) => name === "postNotice"), false);

    const unconfigured = fixed({ inspectCancel: officialLive, saved: Effect.succeed(known(officialEvent)), noticeQueued: false });
    const unconfiguredReply = yield* serve(cancelRun({ ...ref, reason: "tank out" }), Cancelled, unconfigured.services);

    assert.ok("run" in unconfiguredReply && unconfiguredReply.outcome === "cancelled");
    assert.equal(unconfiguredReply.noticeQueued, false);
    assert.equal(unconfiguredReply.message, "The raid is cancelled, but the #raid notice is not configured.");

    const repeat = fixed({
      inspectCancel: { ...officialLive, version: 4, status: "cancelled" },
      saved: Effect.succeed(known(officialEvent)),
      recordCancel: { kind: "recorded", raid: { id: 7, label: "R7" }, outcome: "already_cancelled" },
    });

    const repeatReply = yield* serve(cancelRun({ ...ref, reason: "second" }), Cancelled, repeat.services);

    assert.ok("run" in repeatReply && repeatReply.outcome === "unchanged");
    assert.equal(repeatReply.message, "That raid is cancelled already. Nothing was changed.");
    assert.equal(repeat.jobs.some(([name]) => name === "postNotice"), false);

    for (const [recordCancel, match] of [
      [{ kind: "missing" }, /raid event is cancelled.*not found/u],
      [{ kind: "error", message: "boom" }, /raid event is cancelled.*boom/u],
      [{ kind: "recorded", raid: { id: 7, label: "R7" }, outcome: "not_authorized" }, /raid event is cancelled.*Officer/u],
      [{ kind: "recorded", raid: { id: 7, label: "R7" }, outcome: "past" }, /raid event is cancelled.*could not be updated/u],
    ] as const) {
      const partial = yield* serve(cancelRun({ ...ref, reason: "tank out" }), Cancelled, fixed({ inspectCancel: officialLive, saved: Effect.succeed(known(officialEvent)), recordCancel }).services);

      if (!("error" in partial)) assert.fail("expected error reply");
      assert.match(partial.error, match);
      assert.doesNotMatch(partial.error, /Nothing was changed/u);
    }
  }));

it.effect("a change names a stale read, says what the domain refused and adds that nothing changed", () =>
  Effect.gen(function* () {
    const program = cancelRun(ref);

    assert.deepEqual(yield* serve(program, Cancelled, fixed({ saved: refuse("This event changed after you read it.", 409) }).services), { error: STALE });
    assert.deepEqual(yield* serve(program, Cancelled, fixed({ saved: refuse("The run changed. Read it again.", 409) }).services), { error: STALE });
    assert.deepEqual(yield* serve(program, Cancelled, fixed({ saved: refuse("The run is full.", 409) }).services), { error: "The run is full. Nothing was changed." }, "a 409 is stale only when the domain says the run changed");
    assert.deepEqual(yield* serve(program, Cancelled, fixed({ saved: refuse("This event changed after you read it.", 400) }).services), { error: "This event changed after you read it. Nothing was changed." });
    assert.deepEqual(yield* serve(program, Cancelled, fixed({ actor: Effect.fail(new CallerRefused({ reason: "membership", message: "You are not in the guild." })) }).services), { error: "You are not in the guild. Nothing was changed." });
  }));

it.effect("edit_run refuses an empty change and a post time with postNow before it asks a job", () =>
  Effect.gen(function* () {
    const empty = fixed();
    const both = fixed();

    assert.deepEqual(yield* serve(editRun(ref), Changed, empty.services), { error: "Say what to change: the title, notes, group limit, roles, kind, raid size, raid role places or post time. Nothing was changed." });
    assert.deepEqual(yield* serve(editRun({ ...ref, postNow: true, postTime: "10:00" }), Changed, both.services), { error: "Give postNow, or a post date and time, not both. Nothing was changed." });
    assert.deepEqual([...empty.jobs, ...both.jobs], []);
  }));

it.effect("edit_run gives the job the details that the caller named and nothing else", () =>
  Effect.gen(function* () {
    const cases: readonly (readonly [Parameters<typeof editRun>[0], unknown])[] = [
      [{ ...ref, groupLimit: null }, { capacity: null }],
      [{ ...ref, notes: "" }, { description: "" }],
      [{ ...ref, raidSize: 20, raidRoles: { tanks: 2, healers: 5, dps: 13 } }, { raid: { size: 20, roles: { tank: 2, healer: 5, dps: 13 } } }],
      [{ ...ref, raidRoles: { tanks: 1, healers: 1, dps: 8 } }, { raid: { roles: { tank: 1, healer: 1, dps: 8 } } }],
      [{ ...ref, postNow: true }, { postAt: null }],
      [{ ...ref, postDate: "2026-11-09" }, { postAt: { date: "2026-11-09" } }],
      [{ ...ref, kind: "raid", official: false, optional: true }, { kind: "raid", official: false, optional: true }],
    ];

    for (const [input, details] of cases) {
      const { services, jobs } = fixed();

      yield* serve(editRun(input), Changed, services);
      assert.deepEqual(jobs.map(([name, job]) => [name, plain(job)]), [["edit", { actor: actorOf(organizer), ...ref, details, now }]]);
    }
  }));

it.effect("delete_run asks for the removal only after a confirmation", () =>
  Effect.gen(function* () {
    const ask = "Ask the member to confirm the deletion first: it cannot be undone. Then call again with confirm true. Nothing was changed.";

    for (const input of [ref, { ...ref, confirm: false }]) {
      const { services, jobs } = fixed();

      assert.deepEqual(yield* serve(deleteRun(input), Changed, services), { error: ask });
      assert.deepEqual(jobs, []);
    }

    const { services, jobs } = fixed();
    const answer = yield* serve(deleteRun({ ...ref, confirm: true }), Changed, services);

    assert.ok("outcome" in answer);
    assert.equal(answer.outcome, "deleted");
    assert.deepEqual(jobs, [["remove", { actor: actorOf(organizer), ...ref, now }]]);
  }));

it.effect("join_run reads a withdrawal as no choice, forwards callId, and preserves receipt outcome over a newer run", () =>
  Effect.gen(function* () {
    const actor = actorOf(organizer);
    const withRole = (status: "confirmed" | "waiting", joinedAt = now): GuildEvent => ({ ...run(), attendees: [{ memberId: organizer, displayName: "Member", optionId: "healer", status, joinedAt, sequence: 1 }] });

    const cases: readonly (readonly [RunJoin, string, string, { readonly role: string; readonly status: string } | null])[] = [
      [{ actor, run: known(withRole("confirmed")), outcome: "confirmed", signup: { role: "Healer", status: "confirmed" } }, "confirmed", "Saved. The caller is in the group as Healer.", { role: "Healer", status: "confirmed" }],
      [{ actor, run: known(withRole("waiting")), outcome: "waiting", signup: { role: "Healer", status: "waiting" } }, "waiting", "Saved. The caller is on the waiting list as Healer.", { role: "Healer", status: "waiting" }],
      [{ actor, run: known(withRole("confirmed")), outcome: "unchanged", signup: { role: "Healer", status: "confirmed" } }, "unchanged", "Nothing was changed. The caller was signed up already as Healer.", { role: "Healer", status: "confirmed" }],
      [{ actor, run: known(run()), outcome: "withdrawn", signup: null }, "withdrawn", "Saved. The caller is off this run.", null],
      [{ actor, run: known(run()), outcome: "unchanged", signup: null }, "unchanged", "The caller had no signup. Nothing was changed.", null],
    ];

    for (const [done, outcome, message, signup] of cases) {
      const answer = yield* serve(joinRun({ eventId: ref.eventId, option: "healer" }), Joined, fixed({ join: Effect.succeed(done) }).services, JoinRefusal);

      assert.ok("signup" in answer);
      assert.deepEqual([answer.outcome, answer.message, answer.signup], [outcome, message, signup]);
    }

    const replayed = yield* serve(
      joinRun({ eventId: ref.eventId, option: "healer" }),
      Joined,
      fixed({ join: Effect.succeed({ actor, run: known({ ...run(), version: 5 }), outcome: "confirmed", signup: { role: "Healer", status: "confirmed" } }) }).services,
      JoinRefusal,
    );

    assert.ok("run" in replayed);
    assert.equal(replayed.outcome, "confirmed");
    assert.deepEqual(replayed.signup, { role: "Healer", status: "confirmed" });
    assert.equal(replayed.run.version, 5);
    assert.equal(replayed.run.yourSignup, null);

    const withdraw = fixed({ callId: "call-w" });

    yield* serve(joinRun({ eventId: ref.eventId, withdraw: true }), Joined, withdraw.services, JoinRefusal);
    assert.deepEqual(withdraw.jobs, [["join", { eventId: ref.eventId, choice: null, now, callId: "call-w" }]]);

    const choose = fixed({ callId: "call-c" });

    yield* serve(joinRun({ eventId: ref.eventId, option: "Tank" }), Joined, choose.services, JoinRefusal);
    yield* serve(joinRun({ eventId: ref.eventId }), Joined, choose.services, JoinRefusal);
    assert.deepEqual(choose.jobs.map(([, job]) => plain(job)), [
      { eventId: ref.eventId, choice: "Tank", now, callId: "call-c" },
      { eventId: ref.eventId, now, callId: "call-c" },
    ]);
    assert.deepEqual(yield* serve(joinRun({ eventId: ref.eventId }), Joined, fixed({ join: refuse("Event not found.", 404) }).services, JoinRefusal), { error: "Event not found. Nothing was changed." });
  }));

it.effect("create_run refuses arguments that do not belong together before it asks for a run", () =>
  Effect.gen(function* () {
    const dungeon = { kind: "dungeon", title: "Deadmines", date: "2026-11-10", time: "19:00" } as const;
    const raid = { kind: "raid", title: "Karazhan", date: "2026-11-10", time: "19:00", raidSize: 10 } as const;
    const together = "Give postDate and postTime together: a local date (YYYY-MM-DD) and a 24-hour time (HH:MM).";
    const limit = "Only a battleground run or a guild event takes groupLimit. A dungeon run has five places, and a raid takes raidSize.";
    const guildOnly = "Only a guild event (kind event) takes channel, signupOptions and thread.";
    const raidOnly = "A raid needs raidSize (10 to 40). Only a raid takes raidSize, raidRoles, official, optional, repeatWeekly and repeatUntil.";

    const cases: readonly (readonly [Parameters<typeof createRun>[0], string])[] = [
      [{ ...dungeon, postDate: "2026-11-09" }, together],
      [{ ...dungeon, postTime: "10:00" }, together],
      [{ ...dungeon, groupLimit: 4 }, limit],
      [{ ...raid, groupLimit: 4 }, limit],
      [{ ...dungeon, channel: "events" }, guildOnly],
      [{ ...dungeon, thread: false }, guildOnly],
      [{ ...dungeon, raidSize: 10 }, raidOnly],
      [{ ...dungeon, official: true }, raidOnly],
      [{ ...dungeon, repeatWeekly: false }, raidOnly],
      [{ kind: "raid", title: "Karazhan", date: "2026-11-10", time: "19:00" }, raidOnly],
      [{ ...raid, repeatUntil: "2026-12-10" }, "repeatUntil needs repeatWeekly true."],
      [{ ...raid, repeatUntil: "2026-12-10", repeatWeekly: false }, "repeatUntil needs repeatWeekly true."],
    ];

    for (const [input, error] of cases) {
      const { services, jobs } = fixed();

      assert.deepEqual(yield* serve(createRun(input), Created, services), { error: `${error} Nothing was created.` }, JSON.stringify(input));
      assert.deepEqual(jobs, []);
    }

    assert.deepEqual(yield* serve(createRun(dungeon), Created, fixed({ actor: Effect.fail(new CallerRefused({ reason: "unavailable", message: null })) }).services), { error: "Events are not available here. Nothing was created." });
    assert.deepEqual(yield* serve(createRun(dungeon), Created, fixed({ saved: refuse("Choose a future start time.") }).services), { error: "Choose a future start time. Nothing was created." });
  }));

it.effect("create_run keys the run by the request and the exact draft, so a retry finds the run and another draft makes another", () =>
  Effect.gen(function* () {
    const input = { kind: "dungeon", title: "Stockades", date: "2026-11-10", time: "19:00", notes: "Need a tank" } as const;
    const { services, jobs } = fixed();

    yield* serve(createRun(input), Created, services);
    yield* serve(createRun(input), Created, services);
    yield* serve(createRun({ ...input, time: "20:00" }), Created, services);

    const draft = { kind: "dungeon", title: "Stockades", date: "2026-11-10", time: "19:00", description: "Need a tank" };
    const key = `chat:request-1:${JSON.stringify(draft)}`;
    const sent = jobs.map(([, job]) => plain(job));

    assert.deepEqual(sent[0], { actor: actorOf(organizer), draft, key, now });
    assert.deepEqual(sent[1], sent[0]);

    const later = { ...draft, time: "20:00" };

    assert.deepEqual(sent[2], { actor: actorOf(organizer), draft: later, key: `chat:request-1:${JSON.stringify(later)}`, now });
  }));

it.effect("create_run gives the repeat, the raid places and the guild event details to the job, and names the channel of the card", () =>
  Effect.gen(function* () {
    const optionalRaids = "300000000000000007";
    const raid: Parameters<typeof createRun>[0] = { kind: "raid", title: "Karazhan", date: "2026-11-10", time: "19:00", raidSize: 20, raidRoles: { tanks: 2, healers: 5, dps: 13 }, repeatWeekly: true, repeatUntil: "2026-12-10", postDate: "2026-11-09", postTime: "12:00", official: true, optional: false };
    const single: Parameters<typeof createRun>[0] = { kind: "raid", title: "Karazhan", date: "2026-11-10", time: "19:00", raidSize: 20, official: true };
    const asked = fixed();

    yield* serve(createRun(raid), Created, asked.services);

    const draft = { kind: "raid", title: "Karazhan", date: "2026-11-10", time: "19:00", postAt: { date: "2026-11-09", time: "12:00" }, raid: { size: 20, roles: { tank: 2, healer: 5, dps: 13 }, repeat: { until: "2026-12-10" }, official: true, optional: false } };

    assert.deepEqual(asked.jobs.map(([, job]) => plain(job)), [{ actor: actorOf(organizer), draft, key: `chat:request-1:${JSON.stringify(draft)}`, now }]);

    const event: Parameters<typeof createRun>[0] = { kind: "event", title: "Guild meeting", date: "2026-11-10", time: "19:00", channel: "events", thread: true, signupOptions: [{ label: "Attend" }] };
    const posted = fixed();
    const general = { kind: "event", title: "Guild meeting", date: "2026-11-10", time: "19:00", general: { channel: "events", options: [{ label: "Attend" }], thread: true } };

    yield* serve(createRun(event), Created, posted.services);
    assert.deepEqual(posted.jobs.map(([, job]) => plain(job)), [{ actor: actorOf(organizer), draft: general, key: `chat:request-1:${JSON.stringify(general)}`, now }]);

    const where = (input: Parameters<typeof createRun>[0], saved: GuildEvent, optional?: string) =>
      serve(createRun(input), Created, fixed({ saved: Effect.succeed(known(saved)), optionalRaids: optional }).services).pipe(
        Effect.map(answer => "where" in answer ? answer.where : answer.error),
      );

    assert.equal(yield* where(single, { ...run(), kind: "raid", channelId: optionalRaids }, optionalRaids), "#optional-raids");
    assert.equal(yield* where(single, { ...run(), kind: "raid", unofficial: true }), "#lfg");
    assert.equal(yield* where(single, { ...run(), kind: "raid", unofficial: false }), "#official-raids");
    assert.equal(yield* where(event, { ...run(), kind: "general", channelId: "300000000000000004" }), "<#300000000000000004>");
    assert.equal(yield* where({ kind: "battleground", title: "Warsong Gulch", date: "2026-11-10", time: "19:00" }, run()), "#lfg");
  }));

it.effect("serve encodes each answer in the key order of its schema, and a fault is no refusal", () =>
  Effect.gen(function* () {
    const { eventId, version, ...rest } = runView(rules, known(run()), actorOf(organizer), now);
    const shuffled = { ...rest, version, eventId };
    const answer = yield* serve(Effect.succeed({ run: shuffled, outcome: "cancelled" as const }), Changed, Context.empty());

    assert.deepEqual(Object.keys(answer), ["outcome", "run"]);
    assert.ok("run" in answer);
    assert.deepEqual(Object.keys(answer.run).slice(0, 2), ["eventId", "version"]);
    assert.equal(JSON.stringify(yield* serve(Effect.fail({ error: "No." }), Changed, Context.empty())), '{"error":"No."}');

    const exit = yield* Effect.exit(serve(Effect.promise(() => Promise.reject(new TypeError("D1 is down"))), Changed, Context.empty()));
    assert.ok(Exit.isFailure(exit));
    const fault = Cause.squash(exit.cause);
    assert.ok(fault instanceof TypeError);
    assert.match(fault.message, /D1 is down/u);
  }));
