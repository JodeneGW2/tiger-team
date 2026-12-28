import type { BotOperation } from "../src/operation-layer.ts";
import type { D1Failed } from "../src/stores/d1.ts";
import { signCommandId } from "../src/command-context.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import type { RaidCommandRecord, RaidRosterProposal, SetSignupGroupsOutcome } from "../src/stores/raid-store.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { prepTools } from "../src/agent-parity-prep.ts";
import { raidOfficerTools } from "../src/agent-parity-raids.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import type { RequestEnv } from "../src/bot-requests.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { chatTool } from "../src/capabilities/chat-tool.ts";
import { InvalidInput, RequestTime, strictFields } from "../src/capabilities/contract.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { cancelRunAction } from "../src/capabilities/event-actions.ts";
import { CANCEL_RUN_INVALID_MESSAGE, RunCaller, RunChanges, RunRules } from "../src/capabilities/events.ts";
import { RaidCancel, type RaidCancelNotice } from "../src/capabilities/raid-cancel.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import {
  assignBossDutyAction, draftRaidAction, raidAttendanceAction, raidCheckAction, RaidOfficerCall, RaidOfficerDrafts,
  RaidOfficerReads, RaidOfficerWrites, recordAttendanceAction, setClassSeatsAction, setRaidGroupsAction,
  type OfficerRaidDraftJobs, type OfficerRaidReadJobs, type OfficerRaidWriteJobs,
} from "../src/capabilities/raid-officer.ts";
import {
  MARK_BOSS_READY_INVALID_MESSAGE, markBossReadyAction, markBossReadyContract,
  POST_RAID_ROSTER_INVALID_MESSAGE, postRaidRosterAction, postRaidRosterContract,
  RAID_PLAN_INVALID_MESSAGE, raidPlanAction, raidPlanContract,
  RaidPrep,
  type BossRef, type PrepJobs,
} from "../src/capabilities/raid-prep.ts";
import { NO_RAID, OFFICERS_ONLY } from "../src/capabilities/raid-common.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { type WithDb, runCapability as run, runPure, runFake } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";
import { unreadDiscord } from "./unread-discord.ts";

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

const officerWritesWithCall = (parts: Partial<OfficerRaidWriteJobs> = {}, callKey: () => Effect.Effect<string> = unexpected("callKey")) => Context.add(officerWrites(parts), RaidOfficerCall, { callKey });

const officerDrafts = (parts: Partial<OfficerRaidDraftJobs> = {}, callKey: () => Effect.Effect<string> = unexpected("callKey")) => Context.make(RaidOfficerDrafts, { ...BLOCKED_DRAFTS, ...parts }).pipe(
  Context.add(RequestTime, { now: NOW }),
  Context.add(RaidOfficerCall, { callKey }),
);

const yes = () => Effect.succeed(true);

const no = () => Effect.succeed(false);

const CALL = { id: "call-1" };

const nextRaid = () => Effect.succeed<RaidCommandRecord | null>(RAID);

const protoWithOwnKey: Record<string, Record<string, number>> = Object.defineProperty({}, "__proto__", { value: { a: 1 }, enumerable: true });

const checkInvalid = async (
  name: string,
  invalidMessage: string,
  inputs: readonly Schema.Json[],
  tool: Tool | ReadOnlyTextTool<Error | D1Failed, BotOperation>,
  runDirect: (value: Schema.Json) => Promise<Result.Result<unknown, unknown>>,
) => {
  for (const value of inputs) {
    const direct = await runDirect(value);

    assert.ok(Result.isFailure(direct) && direct.failure instanceof InvalidInput && direct.failure.capability === name, `${name} run ${JSON.stringify(value)}`);

    if (value !== protoWithOwnKey) {
      assert.equal(await call(tool, value), JSON.stringify({ error: invalidMessage }), `${name} chat ${JSON.stringify(value)}`);
    }
  }

  for (const raw of ["", "{", "null"]) {
    assert.equal(await callRaw(tool, raw), JSON.stringify({ error: invalidMessage }), `${name} raw ${raw}`);
  }
};

function requiredTool(tools: readonly ReadOnlyTextTool[], name: string) {
  const found = tools.find(item => item.definition.function.name === name);
  assert.ok(found, name);

  return found;
}

const blockedChanges: RunChanges["Service"] = {
  reschedule: unexpected("reschedule"), edit: unexpected("edit"), cancel: unexpected("cancel"), cancelSeries: unexpected("cancelSeries"),
  publish: unexpected("publish"), remove: unexpected("remove"), join: unexpected("join"), create: unexpected("create"),
};

interface Tool {
  readonly run: (raw: string, call?: { readonly id: string }) => Promise<string>;
}

const callRaw = (tool: Tool | ReadOnlyTextTool<Error | D1Failed, BotOperation>, raw: string): Promise<string> => {
  const text = tool.run(raw, CALL);

  return Effect.isEffect(text) ? runFake(text) : text;
};

const call = (tool: Tool | ReadOnlyTextTool<Error | D1Failed, BotOperation>, args: Schema.Json): Promise<string> => callRaw(tool, JSON.stringify(args));

test("every officer tool refuses a caller who is not a serving officer before it reads anything else", async () => {
  const deniedWrites = officerWrites({ isOfficer: no });
  const deniedDrafts = officerDrafts({ isOfficer: no });
  const draft = chatTool(draftRaidAction, deniedDrafts);

  assert.equal(await runFake(draft.run('{"action":"roster","__proto__":{"a":1}}')), JSON.stringify(OFFICERS_ONLY));
  const refusal = JSON.stringify(OFFICERS_ONLY);

  const calls: readonly (readonly [Tool | ReadOnlyTextTool<Error | D1Failed, BotOperation>, Schema.Json])[] = [
    [chatTool(recordAttendanceAction, deniedWrites), { raid: 7, memberId: "70000000000000001", status: "present" }],
    [chatTool(raidCheckAction, officerReads({ isOfficer: no })), {}],
    [chatTool(assignBossDutyAction, officerWritesWithCall({ isOfficer: no })), { boss: "Moroes", memberId: "70000000000000001", duty: "x" }],
    [chatTool(setRaidGroupsAction, deniedWrites), { assignments: [{ memberId: "70000000000000001", group: 1 }] }],
    [chatTool(draftRaidAction, deniedDrafts), { action: "roster" }],
    [chatTool(draftRaidAction, deniedDrafts), { action: "plan" }],
  ];

  for (const [tool, args] of calls) assert.equal(await call(tool, args), refusal);
  assert.equal(await call(chatTool(raidAttendanceAction, officerReads({ isOfficer: no, isRaidLead: no })), { raid: 7 }), refusal);
  assert.equal(await call(chatTool(setClassSeatsAction, deniedWrites), { role: "tank", classes: ["Warrior"] }), '{"error":"Only officers and the GM can change the classes we take. Nothing was changed."}');
});

test("cancel_run raid branch posts one notice for a visible raid, none for a held raid, and refuses non-officers before reading", async () => {
  const posts: RaidCancelNotice[] = [];

  const cancelTool = (parts: Partial<RaidCancel["Service"]>) => chatTool(
    cancelRunAction,
    Context.make(RequestTime, { now: NOW }).pipe(
      Context.add(RunCaller, { actor: Effect.die(new Error("raid branch must not read RunCaller")) }),
      Context.add(RunChanges, blockedChanges),
      Context.add(RunRules, { discordTime: unexpected("discordTime"), zoneTime: unexpected("zoneTime"), memberRun: unexpected("memberRun") }),
      Context.add(RaidCancel, {
        authorizeOfficer: () => Effect.succeed(null),
        isServingOfficer: unexpected("isServingOfficer"),
        raid: unexpected("raid"),
        isHeld: unexpected("isHeld"),
        cancel: unexpected("cancel"),
        inspectEvent: unexpected("inspectEvent"),
        recordEventCancel: unexpected("recordEventCancel"),
        postNotice: unexpected("postNotice"),
        ...parts,
      }),
    ),
  );

  assert.equal(await call(cancelTool({ authorizeOfficer: () => Effect.succeed(OFFICERS_ONLY.error) }), { raid: 7, reason: "x" }), JSON.stringify(OFFICERS_ONLY));

  const tool = (held: boolean, outcome: "cancelled" | "already_cancelled" | "past" | "not_authorized" | "not_cancellable", queued = true) => cancelTool({
    raid: () => Effect.succeed({ id: 7, label: "R7" }),
    isHeld: () => Effect.succeed(held),
    cancel: () => Effect.succeed({ outcome }),
    postNotice: notice => Effect.sync(() => {
      posts.push(notice);

      return queued;
    }),
  });

  assert.equal(await call(tool(false, "cancelled"), { raid: 7, reason: "tank out" }), '{"outcome":"cancelled","raid":{"id":7,"label":"R7"},"noticeQueued":true,"message":"The raid is cancelled and the notice is queued for #raid."}');
  assert.deepEqual(posts, [{ jobId: "raid-command:raid-cancel:7", title: "Raid cancelled · R7", description: "Reason: tank out" }]);
  assert.equal(await call(tool(false, "cancelled", false), { raid: 7, reason: "x" }), '{"outcome":"cancelled","raid":{"id":7,"label":"R7"},"noticeQueued":false,"message":"The raid is cancelled, but the #raid notice is not configured."}');
  posts.length = 0;
  assert.equal(await call(tool(true, "cancelled"), { raid: 7, reason: "x" }), '{"outcome":"cancelled","raid":{"id":7,"label":"R7"},"noticeQueued":false,"message":"Cancelled held raid R7. Nothing was posted in #raid."}');
  assert.deepEqual(posts, [], "nobody saw a held raid");
  assert.equal(await call(tool(false, "already_cancelled"), { raid: 7, reason: "x" }), '{"outcome":"unchanged","message":"That raid is cancelled already. Nothing was changed."}');
  assert.equal(await call(tool(false, "past"), { raid: 7, reason: "x" }), '{"error":"That raid already started, so it cannot be cancelled. Nothing was changed."}');
  assert.equal(await call(tool(false, "not_authorized"), { raid: 7, reason: "x" }), '{"error":"Only an Officer or the GM can cancel a raid. Nothing was changed."}');
  assert.equal(await call(tool(false, "not_cancellable"), { raid: 7, reason: "x" }), '{"error":"That raid cannot be cancelled. Nothing was changed."}');
  assert.equal(await call(cancelTool({ raid: () => Effect.succeed(null) }), { raid: 7, reason: "x" }), JSON.stringify({ error: NO_RAID }));
  assert.equal(await call(cancelTool({ raid: () => Effect.succeed({ id: 7, label: "R7" }), isHeld: no, cancel: () => Effect.succeed({ error: "No event." }) }), { raid: 7, reason: "x" }), '{"error":"No event. Nothing was changed."}');
  assert.equal(await call(cancelTool({}), { raid: 7 }), JSON.stringify({ error: CANCEL_RUN_INVALID_MESSAGE }));
  assert.equal(await call(cancelTool({}), { raid: 7, reason: "   " }), JSON.stringify({ error: CANCEL_RUN_INVALID_MESSAGE }));
  assert.equal(await call(cancelTool({}), { raid: 7, eventId: "abcdef0123456789", version: 1, reason: "x" }), JSON.stringify({ error: CANCEL_RUN_INVALID_MESSAGE }));
});

test("cancel_run recovers a missing notice job with the original stored reason on already_cancelled unless held", async () => {
  const posts: RaidCancelNotice[] = [];

  const runCancel = (parts: Partial<RaidCancel["Service"]>) => chatTool(
    cancelRunAction,
    Context.make(RequestTime, { now: NOW }).pipe(
      Context.add(RunCaller, {
        actor: Effect.succeed({
          memberId: "400000000000000002",
          displayName: "Officer",
          roles: ["600000000000000001"],
          canManage: true,
          isOwner: false,
        }),
      }),
      Context.add(RunChanges, {
        ...blockedChanges,
        cancel: () => Effect.succeed({
          event: {
            id: "abcdef0123456789",
            version: 2,
            kind: "raid",
            title: "R7",
            status: "cancelled",
            startsAt: LATER,
            endsAt: "2026-12-20T22:00:00.000Z",
            timeZone: "America/Chicago",
            channelId: "300000000000000002",
            creatorId: "400000000000000002",
            unofficial: false,
            optional: true,
            publishAt: null,
            cardPosted: true,
            capacity: 10,
            description: "",
            options: [{ id: "tank", label: "Tank", capacity: 2 }, { id: "healer", label: "Healer", capacity: 3 }, { id: "dps", label: "DPS", capacity: 5 }],
            attendees: [],
          },
          held: false,
          signupOpen: false,
        }),
      }),
      Context.add(RunRules, { discordTime: value => value, zoneTime: value => value, memberRun: () => false }),
      Context.add(RaidCancel, {
        authorizeOfficer: () => Effect.succeed(null),
        isServingOfficer: () => Effect.succeed(true),
        raid: () => Effect.succeed({ id: 7, label: "R7" }),
        isHeld: no,
        cancel: unexpected("cancel"),
        inspectEvent: unexpected("inspectEvent"),
        recordEventCancel: unexpected("recordEventCancel"),
        postNotice: notice => Effect.sync(() => {
          posts.push(notice);

          return true;
        }),
        ...parts,
      }),
    ),
  );

  const unchanged = '{"outcome":"unchanged","message":"That raid is cancelled already. Nothing was changed."}';
  const expectedNotice: RaidCancelNotice = { jobId: "raid-command:raid-cancel:7", title: "Raid cancelled · R7", description: "Reason: original tank out" };

  assert.equal(await call(runCancel({ cancel: () => Effect.succeed({ outcome: "already_cancelled", missingNoticeReason: "  original tank out  " }) }), { raid: 7, reason: "changed retry" }), unchanged);
  assert.deepEqual(posts, [expectedNotice]);
  posts.length = 0;

  assert.equal(await call(runCancel({ isHeld: yes, cancel: () => Effect.succeed({ outcome: "already_cancelled", missingNoticeReason: "original tank out" }) }), { raid: 7, reason: "changed retry" }), unchanged);
  assert.deepEqual(posts, [], "held raid retries must never queue a notice");

  assert.equal(await call(runCancel({ cancel: () => Effect.succeed({ outcome: "already_cancelled", missingNoticeReason: "   " }) }), { raid: 7, reason: "changed retry" }), unchanged);
  assert.deepEqual(posts, [], "blank stored reason must not queue a notice");

  const eventVisible = JSON.parse(await call(runCancel({
    inspectEvent: () => Effect.succeed({ kind: "official_raid", version: 2, status: "cancelled", startsAt: LATER, held: false }),
    recordEventCancel: () => Effect.succeed({ kind: "recorded", raid: { id: 7, label: "R7" }, outcome: "already_cancelled", missingNoticeReason: "original tank out" }),
  }), { eventId: "abcdef0123456789", version: 1, reason: "changed retry" }));

  assert.equal(eventVisible.outcome, "unchanged");
  assert.equal(eventVisible.message, "That raid is cancelled already. Nothing was changed.");
  assert.deepEqual(posts, [expectedNotice]);
  posts.length = 0;

  const eventHeldReply = JSON.parse(await call(runCancel({
    inspectEvent: () => Effect.succeed({ kind: "official_raid", version: 2, status: "cancelled", startsAt: LATER, held: true }),
    recordEventCancel: () => Effect.succeed({ kind: "recorded", raid: { id: 7, label: "R7" }, outcome: "already_cancelled", missingNoticeReason: "original tank out" }),
  }), { eventId: "abcdef0123456789", version: 1, reason: "changed retry" }));

  assert.equal(eventHeldReply.outcome, "unchanged");
  assert.deepEqual(posts, [], "held event retry must never queue a notice");
});

test("record_attendance maps each refusal and lists the recorded rows with game names", async () => {
  const recorded: Parameters<OfficerRaidWriteJobs["recordAttendance"]>[0][] = [];

  const services = (outcome: "recorded" | "future") => officerWrites({
    isOfficer: yes, raid: nextRaid,
    recordAttendance: entry => Effect.sync(() => {
      recorded.push(entry);

      return outcome;
    }),
    attendanceRows: () => Effect.succeed([{ source: "officer", signup: "in", displayName: "Sam", characterId: 1, characterName: "Aria Moon", status: "late", minutes: 20 }]),
  });

  const member = "70000000000000001";

  assert.equal(await call(chatTool(recordAttendanceAction, services("recorded")), { raid: 7, memberId: member, status: "late", minutes: 20 }), '{"outcome":"recorded","raid":{"id":7,"label":"R7"},"attendance":[{"name":"Aria Moon","character":"Aria Moon","discord":"Sam","status":"late","minutes":20}]}');
  assert.deepEqual(recorded, [{ raid: 7, member, status: "late", minutes: 20 }]);
  assert.equal(await call(chatTool(recordAttendanceAction, services("future")), { raid: 7, memberId: member, status: "present" }), '{"error":"The raid has not started. Attendance can be recorded once it starts. Nothing was changed."}');
  assert.deepEqual(recorded[1], { raid: 7, member, status: "present", minutes: null });
  assert.equal(await call(chatTool(recordAttendanceAction, officerWrites({ isOfficer: yes, raid: nextRaid, recordAttendance: () => Effect.succeed("recorded"), attendanceRows: () => Effect.succeed(null) })), { raid: 7, memberId: member, status: "present" }), '{"outcome":"recorded","raid":{"id":7,"label":"R7"},"attendance":[]}');
});

test("raid_attendance checks the duty, the channel and the raid in order, and keeps extra fields of a refusal", async () => {
  const lead = { isRaidLead: yes, viewer: () => Effect.succeed("o1") };
  const raids = (found: readonly RaidCommandRecord[]) => ({ raids: () => Effect.succeed(found) });
  const started = { ...RAID, starts_at: "2026-12-10T19:00:00.000Z", ends_at: "2026-12-10T22:00:00.000Z" };

  assert.equal(await call(chatTool(raidAttendanceAction, officerReads({ isRaidLead: no, isOfficer: yes })), { raid: 7 }), '{"error":"Only the Raid Lead or the GM can read recorded attendance. Nothing was shown."}');
  assert.equal(await call(chatTool(raidAttendanceAction, officerReads({ isRaidLead: yes, viewer: () => Effect.succeed("") })), { raid: 7 }), '{"error":"Recorded attendance names are for the officers channel or a direct message with an officer. Ask there. Nothing was shown."}');
  assert.equal(await call(chatTool(raidAttendanceAction, officerReads({ ...lead, ...raids([]) })), { raid: 7 }), '{"error":"No raid matches that. Read guild_facts topic raids for the raid id or date. Nothing was shown."}');
  assert.equal(await call(chatTool(raidAttendanceAction, officerReads({ ...lead, ...raids([started, { ...started, id: 8, title: "R8" }]) })), { date: "2026-12-10" }), '{"error":"More than one raid fits that date. Ask which one, then call again with its raid id.","raids":[{"id":7,"label":"R7","optional":false},{"id":8,"label":"R8","optional":false}]}');
  assert.equal(await call(chatTool(raidAttendanceAction, officerReads({ ...lead, ...raids([{ ...RAID, status: "cancelled" }]) })), { raid: 7 }), '{"error":"That raid is cancelled or has not started, so it has no attendance. Nothing was shown."}');
  assert.equal(await call(chatTool(raidAttendanceAction, officerReads({ ...lead, ...raids([{ ...RAID, status: "cancelled" }]) })), { scope: "history", forRaid: 7 }), '{"error":"forRaid must be a raid that is not cancelled and not over. Read raid_schedule for its id. Nothing was shown."}');
  assert.equal(await call(chatTool(raidAttendanceAction, officerReads({ ...lead, ...raids([started]), attendanceRows: () => Effect.succeed(null) })), { raid: 7 }), '{"error":"Only the Raid Lead or the GM can read recorded attendance. Nothing was shown."}');
});

test("raid_attendance gives one raid with its gaps, and the history through the job", async () => {
  const started = { ...RAID, starts_at: "2026-12-10T19:00:00.000Z", ends_at: "2026-12-10T22:00:00.000Z" };

  const services = officerReads({
    isRaidLead: yes, viewer: () => Effect.succeed("o1"), raids: () => Effect.succeed([started]),
    attendanceRows: () => Effect.succeed([
      { source: "officer", signup: null, displayName: "Sam", characterId: 1, characterName: "Aria Moon", status: "present", minutes: 120 },
      { source: "addon", signup: "in", displayName: "Kit", characterId: null, characterName: null, status: "no_show", minutes: null },
    ]),
    attendanceDetail: () => Effect.succeed({
      counts: { recorded: 3, confirmed: 2, logged: 1 },
      unrecorded: [{ displayName: "Lee", signup: "in", characterId: 3, characterName: "Bo Lee", class: "Mage", spec: null, role: "ranged" }],
      level: id => id === 1 ? 70 : null, levelsObservedAt: "2026-12-09T00:00:00.000Z",
    }),
  });

  const reply = JSON.parse(await call(chatTool(raidAttendanceAction, services), { raid: 7 }));

  assert.deepEqual(Object.keys(reply), ["raid", "attendedCount", "attended", "notAttended", "confirmedNoRecord", "attendedWithoutConfirmedSignup", "confirmedSignups", "otherRaidsThatDay", "levelsObservedAt", "complete", "gaps", "linkedLog", "basis"]);
  assert.deepEqual(reply.attended, [{ name: "Aria Moon", character: "Aria Moon", discord: "Sam", level: 70, status: "present", minutes: 120, signup: "none", source: "officer" }]);
  assert.deepEqual(reply.confirmedNoRecord, [{ name: "Bo Lee", character: "Bo Lee", discord: "Lee", class: "Mage", spec: null, role: "ranged", level: null, signup: "in" }]);
  assert.equal(reply.attendedWithoutConfirmedSignup, 1);
  assert.deepEqual(reply.gaps, ["1 recorded row has a status this tool cannot read, so the list is short.", "1 confirmed signup has no attendance row."]);
  assert.equal(reply.complete, false);
  assert.equal(reply.linkedLog, true);

  const queries: Parameters<OfficerRaidReadJobs["attendanceHistory"]>[0][] = [];

  const history = {
    basis: "b", scope: { raids: "all started raids, official and optional" }, coverage: { raids: 0, withRecord: 0, withoutRecord: 0, withoutRecordRaids: [] }, levelsObservedAt: null,
    matches: 0, page: { offset: 0, returned: 0, nextOffset: null }, members: [], complete: false, gaps: [],
  };

  const viaHistory = officerReads({
    isRaidLead: yes,
    viewer: () => Effect.succeed("o1"),
    attendanceHistory: query => Effect.sync(() => {
      queries.push(query);

      return history;
    }),
  });

  assert.equal(await call(chatTool(raidAttendanceAction, viaHistory), { scope: "history", role: "dps" }), JSON.stringify(history));
  assert.deepEqual(queries, [{ from: undefined, to: undefined, role: "dps", minAttended: undefined, maxAttended: undefined, forRaid: undefined, signup: undefined, offset: 0 }]);
});

test("officer raid text limits count Unicode code points after trimming", () => {
  const duty = Schema.decodeUnknownSync(assignBossDutyAction.contract.input);
  const seats = Schema.decodeUnknownSync(setClassSeatsAction.contract.input);
  const args = { boss: "Moroes", memberId: "70000000000000001" };

  assert.equal(duty({ ...args, duty: ` ${"🌙".repeat(500)} ` }).duty, "🌙".repeat(500));
  assert.throws(() => duty({ ...args, duty: "🌙".repeat(501) }), { name: "SchemaError" });
  assert.throws(() => seats({ role: "tank", classes: [" A🌙 "] }), { name: "SchemaError" });
});

test("assign_boss_duty checks the set-up, the duty and the plan before it assigns, and queues only a new assignment", async () => {
  const member = "70000000000000001";
  const args = { boss: "Moroes", memberId: member, duty: "interrupt" };
  const assigned: Parameters<OfficerRaidWriteJobs["assign"]>[0][] = [];
  const queued: Parameters<OfficerRaidWriteJobs["queueAssignment"]>[0][] = [];

  const services = (outcome: "ok" | "duplicate" | "not_rostered") => officerWritesWithCall({
    isOfficer: yes, raid: nextRaid, assignmentsReady: () => true, isRaidLead: yes, bossPlan: () => Effect.succeed({ boss: "Moroes", threadId: "t1" }),
    assign: duty => Effect.sync(() => {
      assigned.push(duty);

      return outcome;
    }),
    queueAssignment: job => Effect.sync(() => {
      queued.push(job);
    }),
  }, () => Effect.succeed("abc"));

  assert.equal(await call(chatTool(assignBossDutyAction, officerWritesWithCall({ isOfficer: yes, raid: nextRaid, assignmentsReady: () => false })), args), '{"error":"Assignments are not set up. Nothing was changed."}');
  assert.equal(await call(chatTool(assignBossDutyAction, officerWritesWithCall({ isOfficer: yes, raid: nextRaid, assignmentsReady: () => true, isRaidLead: no })), args), '{"error":"Only the Raid Lead or the GM can assign a boss duty. Nothing was changed."}');
  assert.equal(await call(chatTool(assignBossDutyAction, officerWritesWithCall({ isOfficer: yes, raid: nextRaid, assignmentsReady: () => true, isRaidLead: yes, bossPlan: () => Effect.succeed({ boss: "Moroes", threadId: null }) })), args), '{"error":"No plan is posted yet for that boss. Nothing was changed."}');
  assert.equal(await call(chatTool(assignBossDutyAction, services("ok")), args), '{"outcome":"saved","raid":{"id":7,"label":"R7"},"boss":"Moroes","message":"Saved. The boss thread and the member\'s notice update soon."}');
  assert.deepEqual(assigned, [{ raid: 7, boss: "Moroes", member, duty: "interrupt", threadId: "t1", interactionId: "agent-abc", jobId: "preparation-assignment-abc" }]);
  assert.deepEqual(queued, [{ jobId: "preparation-assignment-abc", raid: 7, boss: "Moroes", member }]);
  assert.equal(await call(chatTool(assignBossDutyAction, services("duplicate")), args), '{"outcome":"unchanged","message":"This assignment was saved already. Nothing new was changed."}');
  assert.equal(await call(chatTool(assignBossDutyAction, services("not_rostered")), args), '{"error":"That member is not signed up for this raid. Nothing was changed."}');
  assert.equal(queued.length, 1, "only the new assignment queues a job");
});

test("set_class_seats refuses an unknown class before the officer check, and set_raid_groups skips members who are not confirmed", async () => {
  assert.equal(await call(chatTool(setClassSeatsAction, officerWrites()), { role: "tank", classes: ["Wizard"] }), '{"error":"Give one or more of: Warrior, Paladin, Hunter, Rogue, Priest, Shaman, Mage, Warlock, Druid. Nothing was changed."}');
  const saved: Parameters<OfficerRaidWriteJobs["saveSeatClasses"]>[] = [];

  const seats = officerWrites({
    isOfficer: yes,
    saveSeatClasses: (role, classes) => Effect.sync(() => {
      saved.push([role, classes]);

      return { row: "Tanks", takes: ["Warrior", "Paladin"] };
    }),
  });

  assert.equal(await call(chatTool(setClassSeatsAction, seats), { role: "tank", classes: ["Warrior", "Paladin"] }), '{"outcome":"saved","row":"Tanks","takes":["Warrior","Paladin"]}');
  assert.deepEqual(saved, [["tank", ["warrior", "paladin"]]]);

  const written: Parameters<OfficerRaidWriteJobs["saveGroups"]>[] = [];

  const groups = (result: SetSignupGroupsOutcome) => officerWrites({
    isOfficer: yes,
    raid: nextRaid,
    isRaidLead: yes,
    confirmedMembers: () => Effect.succeed(new Set(["70000000000000001"])),
    saveGroups: (raid, valid) => Effect.sync(() => {
      written.push([raid, valid]);

      return result;
    }),
  });

  const assignments = [{ memberId: "70000000000000001", group: 2 }, { memberId: "70000000000000002", group: null }];

  assert.equal(await call(chatTool(setRaidGroupsAction, groups({ outcome: "saved", updated: 1 })), { assignments }), '{"outcome":"saved","raid":{"id":7,"label":"R7"},"updated":1,"skipped":["70000000000000002"],"message":"Updated 1 sign-up; 1 not confirmed for this raid, so skipped. The layout reaches the addon (Groups, Planned) on its next sync."}');
  assert.deepEqual(written, [[7, [{ memberId: "70000000000000001", group: 2 }]]]);
  assert.match(await call(chatTool(setRaidGroupsAction, groups({ outcome: "unchanged", updated: 0 })), { assignments }), /^\{"outcome":"unchanged"/u);
  assert.equal(await call(chatTool(setRaidGroupsAction, groups({ outcome: "overflow", group: 2, count: 6, limit: 5 })), { assignments }), '{"error":"Group 2 would have 6 players. A group holds 5. Nothing changed."}');
  assert.equal(await call(chatTool(setRaidGroupsAction, groups({ outcome: "stale" })), { assignments }), '{"error":"A selected player\'s sign-up or the raid changed before saving. Read the latest roster and try again. Nothing changed."}');
  assert.equal(await call(chatTool(setRaidGroupsAction, officerWrites({ isOfficer: yes, raid: () => Effect.succeed({ ...RAID, status: "cancelled" }) })), { assignments }), JSON.stringify({ error: NO_RAID }));
});

test("draft_raid names its actions, and the roster action stops at the first refusal", async () => {
  const base = { isOfficer: yes, rosterReady: () => true, raid: nextRaid };

  assert.equal(await call(chatTool(draftRaidAction, officerDrafts({ isOfficer: yes, rosterReady: () => false })), { action: "roster" }), '{"error":"The officers channel is not set up. Nothing was posted."}');
  assert.equal(await call(chatTool(draftRaidAction, officerDrafts({ ...base, wrongProposalRaid: () => Effect.succeed({ error: "Use raid 3." }) })), { action: "roster" }), '{"error":"Use raid 3."}');
  assert.equal(await call(chatTool(draftRaidAction, officerDrafts({ ...base, wrongProposalRaid: () => Effect.succeed(null), startsTogether: yes })), { action: "roster" }), '{"error":"Several raids start then. Match the raid name and size in raid_schedule or ask which raid. Give its ID. Nothing changed."}');
  assert.equal(await call(chatTool(draftRaidAction, officerDrafts({ ...base, wrongProposalRaid: () => Effect.succeed(null), viewer: () => Effect.succeed("") }, () => Effect.succeed("k"))), { action: "roster", raid: 7, edit: { proposal: "p", change: "add_reserve", character: "Aria Moon" } }), '{"error":"Edit proposals in an officer channel or a private message. Nothing changed."}');
});

test("the roster draft builds one proposal with a key from the call, and posts its card once", async () => {
  const built: Parameters<OfficerRaidDraftJobs["buildRoster"]>[0][] = [];
  const posted: Parameters<OfficerRaidDraftJobs["post"]>[0][] = [];
  const proposal: RaidRosterProposal = { named: true, id: "p1", raid_id: 7, created_by: "o", status: "draft", expires_at: LATER, created_at: NOW, confirmed_by: null, confirmed_at: null, discord_message: null, members: [] };

  const services = (kind: "created" | "past") => officerDrafts({
    isOfficer: yes, rosterReady: () => true, raid: nextRaid, wrongProposalRaid: () => Effect.succeed(null),
    buildRoster: input => Effect.sync(() => {
      built.push(input);

      return kind === "created" ? { kind, proposal } : { kind };
    }),
    proposalCard: () => Effect.succeed({ key: "roster-proposal:p1", lines: "Tanks\n- Aria", payload: { content: "card" } }),
    post: item => Effect.sync(() => {
      posted.push(item);

      return true;
    }),
  }, () => Effect.succeed("0123456789abcdef"));

  assert.equal(await call(chatTool(draftRaidAction, services("created")), { action: "roster", raid: 7, seats: [{ character: "Aria Moon" }, { character: "Bo Lee", seat: "reserve", role: "healer" }] }),
    '{"outcome":"drafted","raid":{"id":7,"label":"R7"},"proposal":"Tanks\\n- Aria","message":"The proposal is queued for #chief-of-staff. Review the list there. Only an officer or the GM can press Confirm. The proposed changes take effect only after confirmation."}');
  assert.deepEqual(built, [{
    proposalId: "rp70123456789ab", raidId: 7, localDate: "2026-12-20", now: NOW, expiresAt: "2026-12-15T12:30:00.000Z",
    seats: [{ character: "Aria Moon", seat: "main" }, { character: "Bo Lee", seat: "reserve", role: "healer" }],
  }]);
  assert.deepEqual(posted, [{ jobId: "raid-command:roster-proposal:p1", channel: "roster", payload: { content: "card" } }]);
  assert.equal(await call(chatTool(draftRaidAction, services("past")), { action: "roster", raid: 7 }), '{"error":"That raid already started or ended. Nothing was changed."}');
  assert.equal(posted.length, 1);
});

test("the plan draft checks the set-up and starts one draft per call", async () => {
  const plan = (parts: Partial<OfficerRaidDraftJobs>, callKey?: () => Effect.Effect<string>) => chatTool(draftRaidAction, officerDrafts({ isOfficer: yes, raid: nextRaid, ...parts }, callKey));

  assert.equal(await call(plan({ planDraftReady: () => false }), { action: "plan" }), '{"error":"Plan drafts are not set up. Nothing was changed."}');
  assert.equal(await call(plan({ planDraftReady: () => true, planDraftState: () => Effect.succeed("pending") }, () => Effect.succeed("k")), { action: "plan" }), '{"outcome":"unchanged","state":"pending","message":"This draft was started already. Nothing new was queued."}');
  const started: (readonly [string, number])[] = [];

  const fresh = (queued: boolean) => plan({
    planDraftReady: () => true,
    planDraftState: () => Effect.succeed(null),
    startPlanDraft: (id, raid) => Effect.sync(() => {
      started.push([id, raid]);

      return queued;
    }),
  }, () => Effect.succeed("k"));

  assert.equal(await call(fresh(true), { action: "plan" }), '{"outcome":"started","raid":{"id":7,"label":"R7"},"message":"The assistant is drafting the plan. Check it in #raid-leadership before it goes out."}');
  assert.equal(await call(fresh(false), { action: "plan" }), '{"outcome":"started","raid":{"id":7,"label":"R7"},"message":"The plan draft is saved and the bot will pick it up soon. Check #raid-leadership."}');
  assert.deepEqual(started, [["a-k", 7], ["a-k", 7]]);
});

test("raid_check wraps the report of the raid", async () => {
  assert.equal(await call(chatTool(raidCheckAction, officerReads({ isOfficer: yes, raid: nextRaid, checkReport: raid => Effect.succeed(`report ${raid}`) })), {}), '{"raid":7,"report":"report 7"}');
});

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

const expectDefect = async <A>(action: Promise<A>, fault: Error) => {
  await assert.rejects(action, error => error === fault);
};

test("raid-prep contracts preserve exact tool names, descriptions, schemas, digests, access, annotations, and catalog parity", async () => {
  const expected = [
    {
      action: raidPlanAction,
      contract: raidPlanContract,
      name: "raid_plan",
      access: AGENT_TOOLS.raid_plan,
      annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
    },
    {
      action: markBossReadyAction,
      contract: markBossReadyContract,
      name: "mark_boss_ready",
      access: AGENT_TOOLS.mark_boss_ready,
      annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
    },
    {
      action: postRaidRosterAction,
      contract: postRaidRosterContract,
      name: "post_raid_roster",
      access: AGENT_TOOLS.post_raid_roster,
      annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
    },
  ] as const;

  const runtimeTools = effectTools({ prepare: unexpected("DB.prepare") }, prepTools(
    { DISCORD_GUILD_ID: "1", DISCORD_BOT_TOKEN: "fixture" },
    { transport: unreadDiscord, requester: "400000000000000001", channelId: "ch-1", now: NOW },
  ));

  assert.deepEqual(runtimeTools.map(tool => tool.definition.function.name), expected.map(item => item.name));

  for (const [index, item] of expected.entries()) {
    assert.equal(item.action.contract, item.contract, item.name);
    assert.equal(item.contract.name, item.name);
    assert.deepEqual(item.contract.access, item.access, item.name);
    assert.deepEqual(item.contract.annotations, item.annotations, item.name);

    const definition = toolDefinition(item.contract);
    assert.equal(JSON.stringify(runtimeTools[index]?.definition), JSON.stringify(definition), `${item.name} runtime`);
  }

  assert.throws(() => Schema.encodeUnknownSync(raidPlanContract.output, strictFields)({ plan: null, message: "x", extra: 1 }), Schema.isSchemaError);
  assert.throws(() => Schema.encodeUnknownSync(markBossReadyContract.output, strictFields)({ outcome: "ready", boss: "Moroes", message: "x", extra: 1 }), Schema.isSchemaError);
  assert.throws(() => Schema.encodeUnknownSync(postRaidRosterContract.output, strictFields)({ outcome: "none", raid: 7, label: "R7", message: "x", extra: 1 }), Schema.isSchemaError);
});

test("raid-prep rejects invalid input before any service runs across run, runEffect, and chatTool", async () => {
  const services = prepServices({ canPrepare: unexpected("canPrepare"), findBoss: unexpected("findBoss"), raid: unexpected("raid") });

  const planInvalid: readonly Schema.Json[] = [null, [], "x", { raid: 0 }, { raid: 1_000_000_000 }, { raid: 1.5 }, { boss: "   " }, { boss: "a".repeat(101) }, { extra: 1 }, protoWithOwnKey];
  const readyInvalid: readonly Schema.Json[] = [null, {}, { boss: "   " }, { boss: "a".repeat(101) }, { boss: "Moroes", raid: 0 }, { boss: "Moroes", extra: 1 }, protoWithOwnKey];
  const rosterInvalid: readonly Schema.Json[] = [null, [], "x", { raid: 0 }, { raid: 1_000_000_000 }, { raid: 2.5 }, { extra: 1 }, protoWithOwnKey];

  await checkInvalid("raid_plan", RAID_PLAN_INVALID_MESSAGE, planInvalid, chatTool(raidPlanAction, services), value => run(raidPlanAction, value, services));
  await checkInvalid("mark_boss_ready", MARK_BOSS_READY_INVALID_MESSAGE, readyInvalid, chatTool(markBossReadyAction, services), value => run(markBossReadyAction, value, services));
  await checkInvalid("post_raid_roster", POST_RAID_ROSTER_INVALID_MESSAGE, rosterInvalid, chatTool(postRaidRosterAction, services), value => run(postRaidRosterAction, value, services));
});

test("the member prep tools refuse a caller who cannot prepare before they read a boss", async () => {
  const services = prepServices({ canPrepare: no, findBoss: unexpected("findBoss"), raid: unexpected("raid") });

  assert.equal(await call(chatTool(raidPlanAction, services), {}), '{"error":"Raid prep is only for active raid members."}');
  assert.deepEqual(await run(raidPlanAction, {}, services), Result.fail({ error: "Raid prep is only for active raid members." }));

  assert.equal(await call(chatTool(markBossReadyAction, services), { boss: "Moroes" }), '{"error":"Raid prep is only for active raid members. Nothing was changed."}');
  assert.deepEqual(await run(markBossReadyAction, { boss: "Moroes" }, services), Result.fail({ error: "Raid prep is only for active raid members. Nothing was changed." }));
});

test("raid_plan reads one boss or the whole raid, in the order of the old reply, with lazy runEffect", async () => {
  const seen: (readonly [string, BossRef])[] = [];

  const boss = prepServices({
    bossPlan: found => Effect.sync(() => {
      seen.push(["bossPlan", found]);

      return { boss: "Moroes", thread: "https://discord.com/channels/1/2" };
    }),
    assignment: found => Effect.sync(() => {
      seen.push(["assignment", found]);

      return { assignment: "interrupt", markedReady: true };
    }),
  });

  assert.equal(await call(chatTool(raidPlanAction, boss), { boss: "moroes" }), '{"raid":7,"boss":"Moroes","thread":"https://discord.com/channels/1/2","yourAssignment":"interrupt","markedReady":true}');
  assert.deepEqual(seen, [
    ["bossPlan", { raid: 7, boss: "Moroes" }],
    ["assignment", { raid: 7, boss: "Moroes" }],
  ]);

  assert.equal(await call(chatTool(raidPlanAction, prepServices({ bossPlan: () => Effect.succeed({ boss: "Moroes", thread: "https://discord.com/channels/1/2" }), assignment: () => Effect.succeed(null) })), { boss: "moroes" }), '{"raid":7,"boss":"Moroes","thread":"https://discord.com/channels/1/2","yourAssignment":null,"markedReady":false}');
  assert.equal(await call(chatTool(raidPlanAction, prepServices({ bossPlan: () => Effect.succeed({ boss: "Moroes", thread: "https://discord.com/channels/1/2" }), assignment: () => Effect.succeed({ assignment: null, markedReady: true }) })), { boss: "moroes" }), '{"raid":7,"boss":"Moroes","thread":"https://discord.com/channels/1/2","yourAssignment":null,"markedReady":true}');
  assert.equal(await call(chatTool(raidPlanAction, prepServices({ bossPlan: () => Effect.succeed({ boss: "Moroes", thread: null }) })), { boss: "moroes" }), '{"plan":null,"message":"No plan is posted yet for this boss."}');
  assert.equal(await call(chatTool(raidPlanAction, prepServices({ bossPlan: () => Effect.succeed(null) })), { boss: "moroes" }), '{"plan":null,"message":"No plan is posted yet for this boss."}');
  assert.equal(await call(chatTool(raidPlanAction, prepServices({ findBoss: () => Effect.succeed(null) })), { boss: "x" }), '{"plan":null,"message":"No plan is posted yet for this boss."}');

  const whole = (brief: { readonly url: string; readonly sources: readonly string[] } | null) => prepServices({
    overview: () => Effect.succeed({ brief, assignments: [{ boss: "Moroes", assignment: "interrupt", markedReady: false }], bosses: ["Moroes"] }),
  });

  const withBrief = { raid: 7, label: "R7", starts_at: LATER, brief: { url: "https://brief", sources: ["https://doc"] }, bossesWithPlans: ["Moroes"], yourAssignments: [{ boss: "Moroes", assignment: "interrupt", markedReady: false }] };
  const withoutBrief = { raid: 7, label: "R7", starts_at: LATER, brief: null, bossesWithPlans: ["Moroes"], yourAssignments: [{ boss: "Moroes", assignment: "interrupt", markedReady: false }], message: "No plan is posted yet for this raid." };

  assert.equal(await call(chatTool(raidPlanAction, whole({ url: "https://brief", sources: ["https://doc"] })), {}), JSON.stringify(withBrief));
  assert.deepEqual(await run(raidPlanAction, {}, whole({ url: "https://brief", sources: ["https://doc"] })), Result.succeed(withBrief));
  assert.equal(await call(chatTool(raidPlanAction, whole(null)), {}), JSON.stringify(withoutBrief));
  assert.deepEqual(await run(raidPlanAction, {}, whole(null)), Result.succeed(withoutBrief));
  assert.equal(await call(chatTool(raidPlanAction, prepServices({ raid: () => Effect.succeed(null) })), {}), JSON.stringify({ error: NO_RAID }));
  assert.deepEqual(await run(raidPlanAction, {}, prepServices({ raid: () => Effect.succeed(null) })), Result.fail({ error: NO_RAID }));
});

test("mark_boss_ready keeps its outcomes, and a repeat saves nothing", async () => {
  const readyCalls: BossRef[] = [];

  const ready = (outcome: "ok" | "duplicate" | "no_plan" | "not_member" | "not_found" | "no_raid") => prepServices({
    findBoss: (_boss, raid) => Effect.succeed({ raid: raid ?? 7, boss: "Moroes" }),
    markReady: found => Effect.sync(() => {
      readyCalls.push(found);

      return outcome;
    }),
  });

  assert.equal(await call(chatTool(markBossReadyAction, ready("ok")), { boss: "Moroes" }), '{"outcome":"ready","boss":"Moroes","message":"Marked Moroes ready."}');
  assert.deepEqual(readyCalls, [{ raid: 7, boss: "Moroes" }]);
  assert.equal(await call(chatTool(markBossReadyAction, ready("duplicate")), { boss: "Moroes" }), '{"outcome":"unchanged","boss":"Moroes","message":"That plan was marked read already. Nothing was changed."}');
  assert.equal(await call(chatTool(markBossReadyAction, ready("no_plan")), { boss: "Moroes" }), '{"error":"No plan is posted yet for this boss. Nothing was changed."}');
  assert.equal(await call(chatTool(markBossReadyAction, ready("not_member")), { boss: "Moroes" }), '{"error":"Raid prep is only for active raid members. Nothing was changed."}');
  assert.equal(await call(chatTool(markBossReadyAction, ready("not_found")), { boss: "Moroes" }), '{"error":"I cannot find that boss. Nothing was changed."}');
  assert.equal(await call(chatTool(markBossReadyAction, ready("no_raid")), { boss: "Moroes" }), '{"error":"I cannot find that boss. Nothing was changed."}');
  assert.equal(await call(chatTool(markBossReadyAction, prepServices({ findBoss: () => Effect.succeed(null) })), { boss: "Moroes" }), '{"error":"I cannot find that boss on a raid. Read raid_plan and check the name. Nothing was changed."}');
});

test("post_raid_roster keeps a held raid private and refreshes the card only for an officer", async () => {
  const published: string[] = [];

  const roster = (parts: Partial<PrepJobs>) => prepServices({
    isHeld: no,
    canReadRoster: yes,
    confirmedRoster: () => Effect.succeed({
      lines: "Tanks\n- Aria",
      publishCard: () => Effect.sync(() => {
        published.push("card");

        return "It is posting in #official-raids.";
      }),
    }),
    ...parts,
  });

  assert.equal(await call(chatTool(postRaidRosterAction, prepServices({ raid: () => Effect.succeed(null) })), {}), JSON.stringify({ error: NO_RAID }));
  assert.equal(await call(chatTool(postRaidRosterAction, prepServices({ isHeld: yes })), {}), '{"error":"That raid is still held. Its roster stays private until its card posts. Nothing was posted."}');
  assert.equal(await call(chatTool(postRaidRosterAction, prepServices({ isHeld: no, canReadRoster: no })), {}), '{"error":"Only Raiders, Trials, Reserves, Officers and the GM can see the roster. Nothing was posted."}');
  assert.match(await call(chatTool(postRaidRosterAction, prepServices({ isHeld: no, canReadRoster: yes, confirmedRoster: () => Effect.succeed(null) })), {}), /^\{"outcome":"none","raid":7,"label":"R7","message":"No roster is confirmed yet\./u);

  const memberReply = { outcome: "confirmed", raid: 7, label: "R7", roster: "Tanks\n- Aria" } as const;

  assert.equal(await call(chatTool(postRaidRosterAction, roster({ isOfficer: no })), {}), JSON.stringify(memberReply));
  assert.deepEqual(await run(postRaidRosterAction, {}, roster({ isOfficer: no })), Result.succeed(memberReply));
  assert.deepEqual(published, [], "a member refreshes no card");
  assert.equal(await call(chatTool(postRaidRosterAction, roster({ isOfficer: yes })), {}), '{"outcome":"confirmed","raid":7,"label":"R7","roster":"Tanks\\n- Aria","card":"It is posting in #official-raids."}');
  assert.deepEqual(published, ["card"]);
});

test("raid-prep propagates service faults and LeaseLost as defects without running later jobs", async () => {
  for (const fault of [new Error("storage fault"), new LeaseLost("lease lost")]) {
    const fail = () => Effect.promise<never>(() => Promise.reject(fault));

    const planGuard = prepServices({ canPrepare: fail, findBoss: unexpected("findBoss"), raid: unexpected("raid") });
    await expectDefect(run(raidPlanAction, { boss: "Moroes" }, planGuard), fault);
    await assert.rejects(runFake(chatTool(raidPlanAction, planGuard).run(JSON.stringify({}), CALL)), error => error === fault);

    const planBoss = prepServices({ bossPlan: fail, assignment: unexpected("assignment") });
    await expectDefect(run(raidPlanAction, { boss: "Moroes" }, planBoss), fault);

    const planOverview = prepServices({ overview: fail });
    await expectDefect(run(raidPlanAction, {}, planOverview), fault);

    const readyGuard = prepServices({ canPrepare: fail, findBoss: unexpected("findBoss") });
    await expectDefect(run(markBossReadyAction, { boss: "Moroes" }, readyGuard), fault);

    const readyWrite = prepServices({ markReady: fail });
    await expectDefect(run(markBossReadyAction, { boss: "Moroes" }, readyWrite), fault);

    const rosterHeldFault = prepServices({ isHeld: fail, canReadRoster: unexpected("canReadRoster") });
    await expectDefect(run(postRaidRosterAction, {}, rosterHeldFault), fault);

    const rosterOfficerFault = prepServices({
      isHeld: no,
      canReadRoster: yes,
      confirmedRoster: () => Effect.succeed({ lines: "Tanks", publishCard: unexpected("publishCard") }),
      isOfficer: fail,
    });

    await expectDefect(run(postRaidRosterAction, {}, rosterOfficerFault), fault);

    const rosterPublishFault = prepServices({
      isHeld: no,
      canReadRoster: yes,
      confirmedRoster: () => Effect.succeed({ lines: "Tanks", publishCard: fail }),
      isOfficer: yes,
    });

    await expectDefect(run(postRaidRosterAction, {}, rosterPublishFault), fault);
    await assert.rejects(runFake(chatTool(postRaidRosterAction, rosterPublishFault).run(JSON.stringify({}), CALL)), error => error === fault);
  }
});

test("prepTools projects raid bosses and assignments from D1 across boss details, overview, and ready", async t => {
  const RAIDER = "400000000000000001";
  const PEER = "400000000000000002";
  const SOCIAL = "400000000000000003";
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, ?, ?, '[]', ?, 0, null)");

  insertMember.run(RAIDER, "Raider", "raider", NOW);
  insertMember.run(PEER, "Peer", "raider", NOW);
  insertMember.run(SOCIAL, "Social", "member", NOW);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_msg) VALUES (7, ?, ?, 'Karazhan', 'R7', 10, 0, 'planned', '1')").run(LATER, "2026-12-20T22:00:00.000Z");

  const insertBoss = database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (7, ?, ?, 'progress')");
  const insertThread = database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (7, ?, ?, '10', ?, ?)");
  const insertAssignment = database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, read_at) VALUES (7, ?, ?, ?, ?)");

  insertBoss.run("Attumen", 1);
  insertBoss.run("Moroes", 2);
  insertBoss.run("Opera", 3);
  insertBoss.run("Shade", 4);
  insertThread.run("Attumen", "1", NOW, NOW);
  insertThread.run("Moroes", "2", NOW, NOW);
  insertThread.run("Opera", "3", NOW, NOW);
  insertThread.run("Shade", "4", NOW, NOW);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (7, ?, NULL, 'in', ?), (7, ?, NULL, 'in', ?)").run(RAIDER, NOW, PEER, NOW);
  insertAssignment.run("Attumen", RAIDER, null, null);
  insertAssignment.run("Moroes", RAIDER, "interrupt", NOW);
  insertAssignment.run("Opera", RAIDER, "soak", null);
  insertAssignment.run("Attumen", PEER, "tank", NOW);

  const env = { DB: d1, DISCORD_GUILD_ID: "1", DISCORD_BOT_TOKEN: "fixture" };

  const toolFor = (requester: string, name: "raid_plan" | "mark_boss_ready", now = NOW): Tool => ({
    run: async (raw, meta) => {
      const tools = effectTools(env, prepTools(env, { transport: unreadDiscord, requester, channelId: "ch-1", now }));

      return runPure(requiredTool(tools, name).run(raw, meta));
    },
  });

  const readAt = (boss: string) => database.prepare("SELECT read_at FROM assignments WHERE raid_id = 7 AND boss = ? AND member_id = ?").get(boss, RAIDER)?.["read_at"];

  assert.equal(await call(toolFor(SOCIAL, "raid_plan"), { raid: 7, boss: "moroes" }), '{"error":"Raid prep is only for active raid members."}');
  assert.equal(await call(toolFor(SOCIAL, "mark_boss_ready"), { raid: 7, boss: "moroes" }), '{"error":"Raid prep is only for active raid members. Nothing was changed."}');

  assert.equal(await call(toolFor(RAIDER, "raid_plan"), { raid: 7, boss: "moroes" }), '{"raid":7,"boss":"Moroes","thread":"https://discord.com/channels/1/2","yourAssignment":"interrupt","markedReady":true}');
  assert.equal(await call(toolFor(RAIDER, "raid_plan"), { raid: 7, boss: "attumen" }), '{"raid":7,"boss":"Attumen","thread":"https://discord.com/channels/1/1","yourAssignment":null,"markedReady":false}');
  assert.equal(await call(toolFor(RAIDER, "raid_plan"), { raid: 7, boss: "shade" }), '{"raid":7,"boss":"Shade","thread":"https://discord.com/channels/1/4","yourAssignment":null,"markedReady":false}');
  assert.equal(await call(toolFor(RAIDER, "raid_plan"), { raid: 7, boss: "missing" }), '{"plan":null,"message":"No plan is posted yet for this boss."}');
  assert.equal(await call(toolFor(RAIDER, "raid_plan"), { boss: "Opera" }), '{"raid":7,"boss":"Opera","thread":"https://discord.com/channels/1/3","yourAssignment":"soak","markedReady":false}');

  assert.equal(await call(toolFor(RAIDER, "raid_plan"), { raid: 7 }), `{"raid":7,"label":"R7 · Sunday, December 20","starts_at":"${LATER}","brief":null,"bossesWithPlans":["Attumen","Moroes","Opera","Shade"],"yourAssignments":[{"boss":"Moroes","assignment":"interrupt","markedReady":true},{"boss":"Opera","assignment":"soak","markedReady":false}],"message":"No plan is posted yet for this raid."}`);

  assert.equal(await call(toolFor(RAIDER, "mark_boss_ready"), { raid: 7, boss: "shade" }), '{"error":"No plan is posted yet for this boss. Nothing was changed."}');
  assert.equal(await call(toolFor(RAIDER, "mark_boss_ready", NOW), { raid: 7, boss: "attumen" }), '{"outcome":"ready","boss":"Attumen","message":"Marked Attumen ready."}');
  assert.equal(readAt("Attumen"), NOW);
  assert.equal(await call(toolFor(RAIDER, "raid_plan"), { raid: 7, boss: "attumen" }), '{"raid":7,"boss":"Attumen","thread":"https://discord.com/channels/1/1","yourAssignment":null,"markedReady":true}');
  assert.equal(await call(toolFor(RAIDER, "mark_boss_ready", LATER), { raid: 7, boss: "attumen" }), '{"outcome":"unchanged","boss":"Attumen","message":"That plan was marked read already. Nothing was changed."}');
  assert.equal(readAt("Attumen"), NOW);
  assert.equal(await call(toolFor(RAIDER, "mark_boss_ready", LATER), { boss: "Opera" }), '{"outcome":"ready","boss":"Opera","message":"Marked Opera ready."}');
  assert.equal(readAt("Opera"), LATER);

  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (7, 'Terestian', 5, 'progress')").run();
  database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (7, 'Terestian', '5', '10', ?, ?)").run(NOW, NOW);
  insertAssignment.run("Terestian", RAIDER, "chains", null);

  let releaseFirst: () => void = unexpected("releaseFirst");
  const firstEntered = new Promise<void>(resolve => { releaseFirst = resolve; });
  let allowFirstWrite: () => void = unexpected("allowFirstWrite");
  const gateFirstWrite = new Promise<void>(resolve => { allowFirstWrite = resolve; });
  let delayed = false;

  const racingDb = {
    prepare: (query: string) => {
      const stmt = d1.prepare(query);

      if (!delayed && query.includes("UPDATE assignments")) {
        delayed = true;

        return {
          bind: (...values: Parameters<typeof stmt.bind>) => {
            const bound = stmt.bind(...values);

            return {
              ...bound,
              run: async () => {
                releaseFirst();
                await gateFirstWrite;

                return bound.run();
              },
            };
          },
          run: () => stmt.run(),
          first: <T extends object>() => stmt.first<T>(),
          all: <T extends object>() => stmt.all<T>(),
        };
      }

      return stmt;
    },
    batch: d1.batch?.bind(d1),
  };

  const racingTool = async (now: string, db: D1Database = env.DB) => {
    return requiredTool(effectTools(db, prepTools({ ...env }, { transport: unreadDiscord, requester: RAIDER, channelId: "ch-1", now })), "mark_boss_ready");
  };

  const lateReplyPromise = runPure((await racingTool(LATER, racingDb)).run(JSON.stringify({ raid: 7, boss: "terestian" }), { id: "race-1" }));
  await firstEntered;
  const earlyReply = await runPure((await racingTool(NOW)).run(JSON.stringify({ raid: 7, boss: "terestian" }), { id: "race-2" }));
  allowFirstWrite();
  const lateReply = await lateReplyPromise;

  assert.equal(earlyReply, '{"outcome":"ready","boss":"Terestian","message":"Marked Terestian ready."}');
  assert.equal(lateReply, '{"outcome":"unchanged","boss":"Terestian","message":"That plan was marked read already. Nothing was changed."}');
  assert.equal(readAt("Terestian"), NOW);

  database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 7").run();
  assert.equal(await call(toolFor(RAIDER, "mark_boss_ready", LATER), { raid: 7, boss: "terestian" }), '{"error":"I cannot find that boss. Nothing was changed."}');
});

test("prepTools projects post_raid_roster from D1 with held privacy and officer refresh", async t => {
  const RAIDER = "400000000000000011";
  const OFFICER = "400000000000000012";
  const SOCIAL = "400000000000000013";
  const OFFICERS_CHANNEL = "910000000000000011";
  const PUBLIC_CHANNEL = "910000000000000012";
  const SIGNUPS_CHANNEL = "910000000000000013";
  const DUE_NOW = "2026-12-19T12:00:00.000Z";
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, ?, ?, '[]', ?, 0, null)");

  insertMember.run(RAIDER, "Raider", "raider", NOW);
  insertMember.run(OFFICER, "Officer", "officer", NOW);
  insertMember.run(SOCIAL, "Social", "member", NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (1, ?, 'Aria', 'Moon', 'warrior', 'protection', 'tank', 1, null)").run(RAIDER);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_msg) VALUES (7, ?, ?, 'Karazhan', 'R7', 10, 0, 'planned', '1')").run(LATER, "2026-12-20T22:00:00.000Z");
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_msg, held_until) VALUES (9, ?, ?, 'Karazhan', 'R9', 10, 0, 'planned', null, ?)").run(LATER, "2026-12-20T22:00:00.000Z", LATER);
  const queuedJobs: string[] = [];

  const env = {
    DB: d1,
    DISCORD_GUILD_ID: "1",
    DISCORD_BOT_TOKEN: "fixture",
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL,
    DISCORD_RAID_SIGNUPS_CHANNEL_ID: SIGNUPS_CHANNEL,
    FORM_SECRET: "synthetic-prep-test-secret",
    JOBS: {
      send: async (input: { readonly id: string }) => {
        queuedJobs.push(input.id);
      },
    },
  };

  const toolFor = (requester: string, name: "post_raid_roster", channelId = PUBLIC_CHANNEL, now = NOW): Tool => ({
    run: async (raw, meta) => {
      const tools = effectTools(env, prepTools(env, { transport: unreadDiscord, requester, channelId, now }));

      return runPure(requiredTool(tools, name).run(raw, meta));
    },
  });

  assert.equal(await call(toolFor(SOCIAL, "post_raid_roster"), { raid: 7 }), '{"error":"Only Raiders, Trials, Reserves, Officers and the GM can see the roster. Nothing was posted."}');
  assert.match(await call(toolFor(RAIDER, "post_raid_roster"), { raid: 7 }), /^\{"outcome":"none","raid":7,/u);
  assert.equal(await call(toolFor(RAIDER, "post_raid_roster", PUBLIC_CHANNEL), { raid: 9 }), JSON.stringify({ error: NO_RAID }));
  assert.equal(await call(toolFor(OFFICER, "post_raid_roster", PUBLIC_CHANNEL), { raid: 9 }), JSON.stringify({ error: NO_RAID }));
  assert.equal(await call(toolFor(OFFICER, "post_raid_roster", OFFICERS_CHANNEL), { raid: 9 }), '{"error":"That raid is still held. Its roster stays private until its card posts. Nothing was posted."}');

  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES ('p-7', 7, ?, 'confirmed', ?, ?, ?, ?)").run(OFFICER, LATER, NOW, OFFICER, NOW);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('p-7', 7, ?, 1, 'tank', 'main', 1, 'in', ?)").run(RAIDER, NOW);

  const memberRoster = JSON.parse(await call(toolFor(RAIDER, "post_raid_roster", PUBLIC_CHANNEL, DUE_NOW), { raid: 7 }));

  assert.equal(memberRoster.outcome, "confirmed");
  assert.equal(Object.hasOwn(memberRoster, "card"), false, "a non-officer gets no card field");
  assert.deepEqual(queuedJobs, [], "a non-officer queues no roster card refresh");

  const officerRoster = JSON.parse(await call(toolFor(OFFICER, "post_raid_roster", PUBLIC_CHANNEL, DUE_NOW), { raid: 7 }));

  assert.equal(officerRoster.outcome, "confirmed");
  assert.equal(officerRoster.card, "It is posting in #official-raids.");
  assert.equal(queuedJobs.length, 1);

  database.prepare("UPDATE raids SET event_id = 'evt-7' WHERE id = 7").run();
  const missingEventObject = JSON.parse(await call(toolFor(OFFICER, "post_raid_roster", PUBLIC_CHANNEL, DUE_NOW), { raid: 7 }));

  assert.equal(missingEventObject.card, "The card didn't update. The roster is saved. Check the card again in a few minutes.");
});

test("raidOfficerTools projects official attendance and unrecorded signups from D1", async t => {
  const OFFICERS_CHANNEL = "910000000000000001";
  const DM_CHANNEL = "910000000000000002";
  const GENERAL_CHANNEL = "910000000000000003";
  const STARTED = "2026-12-10T19:00:00.000Z";
  const ENDED = "2026-12-10T22:00:00.000Z";
  const SCAN_AT = Math.floor(Date.parse(NOW) / 1_000) - 600;
  const OBSERVED_AT = new Date(SCAN_AT * 1_000).toISOString();

  const LEAD = "500000000000000001";
  const OFFICER = "500000000000000002";
  const MEMBER = "500000000000000003";
  const ATT_A = "500000000000000011";
  const ATT_B = "500000000000000012";
  const ATT_SUB = "500000000000000013";
  const ATT_RES = "500000000000000014";
  const ABS_A = "500000000000000015";
  const UNREADABLE = "500000000000000016";
  const UNREC_A = "500000000000000021";
  const UNREC_B = "500000000000000022";
  const UNREC_SAME = "500000000000000023";
  const UNREC_NO_CHAR = "500000000000000024";
  const UNREC_RES = "500000000000000025";
  const UNREC_OUT = "500000000000000026";
  const UNREC_LEFT = "500000000000000027";

  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, ?, ?, ?, ?, 0, ?)");
  const insertCharacter = database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL)");
  const insertSignup = database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (7, ?, ?, ?, ?)");
  const insertAttendance = database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (7, ?, ?, ?, ?, ?, ?, ?)");

  insertMember.run(LEAD, "Lead", "officer", '["raid_lead"]', NOW, null);
  insertMember.run(OFFICER, "Officer", "officer", "[]", NOW, null);
  insertMember.run(MEMBER, "Member", "raider", "[]", NOW, null);
  insertMember.run(ATT_B, "Alex", "raider", "[]", NOW, null);
  insertMember.run(ATT_A, "Alex", "raider", "[]", NOW, null);
  insertMember.run(ATT_SUB, "Cora Fenn", "raider", "[]", NOW, null);
  insertMember.run(ATT_RES, "Drew", "raider", "[]", NOW, null);
  insertMember.run(ABS_A, "Erin", "raider", "[]", NOW, null);
  insertMember.run(UNREADABLE, "Finn", "raider", "[]", NOW, null);
  insertMember.run(UNREC_B, "Sam", "raider", "[]", NOW, null);
  insertMember.run(UNREC_A, "Sam", "raider", "[]", NOW, null);
  insertMember.run(UNREC_SAME, "Tessa Quill", "raider", "[]", NOW, null);
  insertMember.run(UNREC_NO_CHAR, "Una", "raider", "[]", NOW, null);
  insertMember.run(UNREC_RES, "Vic", "raider", "[]", NOW, null);
  insertMember.run(UNREC_OUT, "Wren", "raider", "[]", NOW, null);
  insertMember.run(UNREC_LEFT, "Zed", "raider", "[]", NOW, NOW);

  insertCharacter.run(11, ATT_A, "Aria", "Moon", "mage", "frost", "ranged");
  insertCharacter.run(12, ATT_B, "Bram", "Vale", "warrior", "protection", "tank");
  insertCharacter.run(13, ATT_SUB, "Cora", "Fenn", "priest", "holy", "healer");
  insertCharacter.run(21, UNREC_A, "Kira", "Pike", "druid", "restoration", "healer");
  insertCharacter.run(22, UNREC_B, "Nova", "Reed", "hunter", "beast_mastery", "ranged");
  insertCharacter.run(23, UNREC_SAME, "Tessa", "Quill", "rogue", "combat", "melee");

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_msg) VALUES (7, ?, ?, 'Karazhan', 'R7', 10, 0, 'planned', '1')").run(STARTED, ENDED);
  database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (7, 'AbCdEfGh12', 'manual', ?, ?)").run(LEAD, NOW);
  database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(DM_CHANNEL, LEAD, NOW);

  insertSignup.run(ATT_B, 12, "late", STARTED);
  insertSignup.run(ATT_A, 11, "in", STARTED);
  insertSignup.run(ATT_RES, null, "reserve", STARTED);
  insertSignup.run(ABS_A, null, "in", STARTED);
  insertSignup.run(UNREADABLE, null, "in", STARTED);
  insertSignup.run(UNREC_B, 22, "late", STARTED);
  insertSignup.run(UNREC_A, 21, "in", STARTED);
  insertSignup.run(UNREC_SAME, 23, "in", STARTED);
  insertSignup.run(UNREC_NO_CHAR, null, "in", STARTED);
  insertSignup.run(UNREC_RES, null, "reserve", STARTED);
  insertSignup.run(UNREC_OUT, null, "out", STARTED);
  insertSignup.run(UNREC_LEFT, null, "in", STARTED);

  insertAttendance.run(ATT_B, 12, "late", 15, LEAD, NOW, "addon");
  insertAttendance.run(ATT_A, 11, "present", 120, LEAD, NOW, "officer");
  insertAttendance.run(ATT_SUB, 13, "left_early", 90, LEAD, NOW, "officer");
  insertAttendance.run(ATT_RES, null, "present", 120, LEAD, NOW, "officer");
  insertAttendance.run(ABS_A, null, "no_show", null, LEAD, NOW, "addon");
  insertAttendance.run(UNREADABLE, null, "ghost", null, LEAD, NOW, "officer");

  database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-1', ?, 'hash-1', 'test', ?)").run(LEAD, NOW);
  database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('scan-1', 'dev-1', 'install-1', 1, 'guild_roster', ?, ?, 1, ?)").run(
    SCAN_AT, JSON.stringify({ kind: "guild_roster", guild: "Tiger Team", count: 4, names: ["Aria", "Cora", "Nova", "Tessa"], levels: [60, 58, 55, 59] }), NOW,
  );
  database.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES ('scan-1', 'applied', ?)").run(NOW);
  database.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'scan-1')").run(SCAN_AT);

  const env: WithDb<RequestEnv> = {
    DB: d1,
    AI: { run: () => Promise.reject(new Error("offline test must not call AI")) },
    AI_GATEWAY_NAME: "fixture",
    DISCORD_APPLICATION_ID: "920000000000000001",
    DISCORD_GUILD_ID: "920000000000000002",
    DISCORD_BOT_TOKEN: "fixture",
    FORM_SECRET: "fixture",
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL,
    AH_FILES: new MemoryAuctionBucket(),
  };

  const offlineFetch: typeof fetch = () => Promise.reject(new Error("offline test must not call fetch"));

  const toolFor = (requester: string, name: "raid_attendance" | "record_attendance", channelId?: string): Tool => ({
    run: async (raw, meta) => {
      const tools = effectTools(env, raidOfficerTools(env, withDiscordGlobalLimit(offlineFetch, createDiscordGlobalLimit()), { requester, requestId: "req-1", channelId, audience: channelId === OFFICERS_CHANNEL ? "officers" : "public", now: NOW }));

      return runPure(requiredTool(tools, name).run(raw, meta));
    },
  });

  const snapshot = () => JSON.stringify(database.prepare("SELECT * FROM attendance ORDER BY raid_id, member_id").all());
  const before = snapshot();

  assert.equal(await call(toolFor(MEMBER, "raid_attendance", OFFICERS_CHANNEL), { raid: 7 }), JSON.stringify(OFFICERS_ONLY));
  assert.equal(await call(toolFor(OFFICER, "raid_attendance", OFFICERS_CHANNEL), { raid: 7 }), '{"error":"Only the Raid Lead or the GM can read recorded attendance. Nothing was shown."}');
  assert.equal(await call(toolFor(LEAD, "raid_attendance", GENERAL_CHANNEL), { raid: 7 }), '{"error":"Recorded attendance names are for the officers channel or a direct message with an officer. Ask there. Nothing was shown."}');
  assert.equal(await call(toolFor(LEAD, "raid_attendance"), { raid: 7 }), '{"error":"Recorded attendance names are for the officers channel or a direct message with an officer. Ask there. Nothing was shown."}');

  const expectedRead = JSON.stringify({
    raid: { id: 7, label: "R7 · Thursday, December 10", startsAt: STARTED, optional: false },
    attendedCount: 4,
    attended: [
      { name: "Aria Moon", character: "Aria Moon", discord: "Alex", level: 60, status: "present", minutes: 120, signup: "in", source: "officer" },
      { name: "Bram Vale", character: "Bram Vale", discord: "Alex", level: null, status: "late", minutes: 15, signup: "late", source: "addon" },
      { name: "Cora Fenn", character: "Cora Fenn", level: 58, status: "left_early", minutes: 90, signup: "none", source: "officer" },
      { name: "no character linked", character: null, discord: "Drew", level: null, status: "present", minutes: 120, signup: "reserve", source: "officer" },
    ],
    notAttended: [
      { name: "no character linked", character: null, discord: "Erin", level: null, status: "no_show", minutes: null, signup: "in", source: "addon" },
    ],
    confirmedNoRecord: [
      { name: "Kira Pike", character: "Kira Pike", discord: "Sam", class: "druid", spec: "restoration", role: "healer", level: null, signup: "in" },
      { name: "Nova Reed", character: "Nova Reed", discord: "Sam", class: "hunter", spec: "beast_mastery", role: "ranged", level: 55, signup: "late" },
      { name: "Tessa Quill", character: "Tessa Quill", class: "rogue", spec: "combat", role: "melee", level: 59, signup: "in" },
      { name: "no character linked", character: null, discord: "Una", class: null, spec: null, role: null, level: null, signup: "in" },
    ],
    attendedWithoutConfirmedSignup: 2,
    confirmedSignups: 8,
    otherRaidsThatDay: [],
    levelsObservedAt: OBSERVED_AT,
    complete: false,
    gaps: [
      "1 recorded row has a status this tool cannot read, so the list is short.",
      "4 confirmed signups have no attendance row.",
    ],
    linkedLog: true,
    basis: "Official attendance only. Missing marks are unknown.",
  });

  assert.equal(await call(toolFor(LEAD, "raid_attendance", OFFICERS_CHANNEL), { raid: 7 }), expectedRead);
  assert.equal(await call(toolFor(LEAD, "raid_attendance", DM_CHANNEL), { raid: 7 }), expectedRead);
  assert.equal(snapshot(), before, "raid_attendance does not modify attendance rows");

  assert.equal(await call(toolFor(OFFICER, "record_attendance", OFFICERS_CHANNEL), { raid: 7, memberId: UNREC_A, status: "excused" }), '{"error":"Only the Raid Lead or GM can record attendance. Nothing was changed."}');
  assert.equal(await call(toolFor(LEAD, "record_attendance", OFFICERS_CHANNEL), { raid: 7, memberId: UNREC_A, status: "excused" }), JSON.stringify({
    outcome: "recorded",
    raid: { id: 7, label: "R7 · Thursday, December 10" },
    attendance: [
      { name: "Aria Moon", character: "Aria Moon", discord: "Alex", status: "present", minutes: 120 },
      { name: "Bram Vale", character: "Bram Vale", discord: "Alex", status: "late", minutes: 15 },
      { name: "Cora Fenn", character: "Cora Fenn", status: "left_early", minutes: 90 },
      { name: "no character linked", character: null, discord: "Drew", status: "present", minutes: 120 },
      { name: "no character linked", character: null, discord: "Erin", status: "no_show", minutes: null },
      { name: "Kira Pike", character: "Kira Pike", discord: "Sam", status: "excused", minutes: null },
    ],
  }));
});

test("raid-officer contracts preserve exact names, schemas, digests, access, annotations, service isolation, and catalog parity", async () => {
  const expected = [
    {
      action: recordAttendanceAction,
      name: "record_attendance",
      access: AGENT_TOOLS.record_attendance,
      annotations: { readOnly: false },
    },
    {
      action: raidAttendanceAction,
      name: "raid_attendance",
      access: AGENT_TOOLS.raid_attendance,
      annotations: { readOnly: true },
    },
    {
      action: raidCheckAction,
      name: "raid_check",
      access: AGENT_TOOLS.raid_check,
      annotations: { readOnly: true },
    },
    {
      action: draftRaidAction,
      name: "draft_raid",
      access: AGENT_TOOLS.draft_raid,
      annotations: { readOnly: false },
    },
    {
      action: assignBossDutyAction,
      name: "assign_boss_duty",
      access: AGENT_TOOLS.assign_boss_duty,
      annotations: { readOnly: false },
    },
    {
      action: setClassSeatsAction,
      name: "set_class_seats",
      access: AGENT_TOOLS.set_class_seats,
      annotations: { readOnly: false },
    },
    {
      action: setRaidGroupsAction,
      name: "set_raid_groups",
      access: AGENT_TOOLS.set_raid_groups,
      annotations: { readOnly: false },
    },
  ] as const;

  const stubEnv: WithDb<RequestEnv> = {
    DB: { prepare: unexpected("DB.prepare"), batch: unexpected("DB.batch") },
    AI: { run: unexpected("AI.run") },
    AI_GATEWAY_NAME: "fixture",
    DISCORD_APPLICATION_ID: "920000000000000001",
    DISCORD_GUILD_ID: "920000000000000002",
    DISCORD_BOT_TOKEN: "fixture",
    FORM_SECRET: "fixture",
    AH_FILES: new MemoryAuctionBucket(),
  };

  const runtimeTools = effectTools(stubEnv, raidOfficerTools(stubEnv, withDiscordGlobalLimit(unexpected("fetch"), createDiscordGlobalLimit()), { requester: "400000000000000001", requestId: "req-1", now: NOW }));

  assert.equal(new Set([RaidOfficerReads, RaidOfficerWrites, RaidOfficerDrafts, RaidOfficerCall]).size, 4);
  assert.deepEqual(runtimeTools.map(tool => tool.definition.function.name), expected.map(item => item.name));

  for (const [index, item] of expected.entries()) {
    const { contract } = item.action;

    assert.equal(contract.name, item.name);
    assert.deepEqual(contract.access, item.access, item.name);
    assert.deepEqual(contract.annotations, item.annotations, item.name);

    const definition = toolDefinition(contract);

    assert.equal(JSON.stringify(runtimeTools[index]?.definition), JSON.stringify(definition), `${item.name} runtime`);
  }

  assert.throws(() => Schema.encodeUnknownSync(raidCheckAction.contract.output, strictFields)({ raid: 7, report: "ok", extra: 1 }), Schema.isSchemaError);
  assert.throws(() => Schema.encodeUnknownSync(setClassSeatsAction.contract.output, strictFields)({ outcome: "saved", row: "Tanks", takes: [], extra: 1 }), Schema.isSchemaError);
  assert.throws(() => Schema.encodeUnknownSync(draftRaidAction.contract.output, strictFields)({ outcome: "unchanged", state: "pending", message: "x", extra: 1 }), Schema.isSchemaError);
});

test("raid-officer rejects invalid inputs before any service runs across run, runEffect, and chatTool", async () => {
  const reads = officerReads();
  const writes = officerWrites();
  const writesCall = officerWritesWithCall();
  const drafts = officerDrafts();

  await checkInvalid(
    "record_attendance",
    "Give the raid id, the member's Discord id and a status. Nothing was changed.",
    [null, {}, { raid: 0, memberId: "70000000000000001", status: "present" }, { raid: 7, memberId: "123", status: "present" }, { raid: 7, memberId: "70000000000000001", status: "present", minutes: 120 }, { raid: 7, memberId: "70000000000000001", status: "present", extra: 1 }, protoWithOwnKey],
    chatTool(recordAttendanceAction, writes),
    value => run(recordAttendanceAction, value, writes),
  );

  await checkInvalid(
    "raid_attendance",
    "Give a raid id or a date (YYYY-MM-DD), or scope history. Nothing was read.",
    [null, {}, { raid: 7, date: "2026-12-10" }, { raid: 7, role: "dps" }, { scope: "history", raid: 7 }, { scope: "history", date: "2026-12-10" }, { scope: "history", signup: ["in"] }, { scope: "history", minAttended: 5, maxAttended: 3 }, { scope: "history", from: "2026-12-10", to: "2026-12-01" }, { date: "2025-02-29" }, { date: "2026-04-31" }, { scope: "history", extra: 1 }, protoWithOwnKey],
    chatTool(raidAttendanceAction, reads),
    value => run(raidAttendanceAction, value, reads),
  );

  await checkInvalid(
    "raid_check",
    "Give an optional raid id.",
    [null, [], { raid: 0 }, { raid: 1.5 }, { extra: 1 }, protoWithOwnKey],
    chatTool(raidCheckAction, reads),
    value => run(raidCheckAction, value, reads),
  );

  await checkInvalid(
    "assign_boss_duty",
    "Give the boss, the member's Discord id and the duty. Nothing was changed.",
    [null, {}, { boss: "   ", memberId: "70000000000000001", duty: "x" }, { boss: "M", memberId: "bad", duty: "x" }, { boss: "M", memberId: "70000000000000001", duty: "" }, { boss: "M", memberId: "70000000000000001", duty: "x", extra: 1 }, protoWithOwnKey],
    chatTool(assignBossDutyAction, writesCall),
    value => run(assignBossDutyAction, value, writesCall),
  );

  await checkInvalid(
    "set_class_seats",
    "Give role (tank, healer, melee or ranged) and one or more of the nine class names. Nothing was changed.",
    [null, {}, { role: "dps", classes: ["Mage"] }, { role: "tank", classes: [] }, { role: "tank", classes: ["ab"] }, { role: "tank", classes: ["Mage"], extra: 1 }, protoWithOwnKey],
    chatTool(setClassSeatsAction, writes),
    value => run(setClassSeatsAction, value, writes),
  );

  await checkInvalid(
    "set_raid_groups",
    "Give assignments: a list of memberId and group (1 to 8, or null to clear). Nothing was changed.",
    [null, {}, { assignments: [] }, { assignments: [{ memberId: "70000000000000001", group: 0 }] }, { assignments: [{ memberId: "70000000000000001", group: 9 }] }, { assignments: [{ memberId: "70000000000000001", group: 1 }, { memberId: "70000000000000001", group: 2 }] }, { assignments: [{ memberId: "70000000000000001", group: 1 }], extra: 1 }, protoWithOwnKey],
    chatTool(setRaidGroupsAction, writes),
    value => run(setRaidGroupsAction, value, writes),
  );

  const draftTool = chatTool(draftRaidAction, drafts);

  for (const raw of ["", "{", "null", "[]", "\"x\"", "{}", "{\"action\":1}", "{\"action\":\"toString\"}", "{\"action\":\"__proto__\"}", "{\"action\":\"build\"}"]) {
    assert.equal(await runFake(draftTool.run(raw, CALL)), '{"error":"Give action roster or plan. Nothing was changed."}', `draft action ${raw}`);
  }

  for (const raw of [
    "{\"action\":\"roster\",\"extra\":1}",
    "{\"action\":\"roster\",\"raid\":0}",
    "{\"action\":\"roster\",\"seats\":[{\"character\":\"A\"}]}",
    "{\"action\":\"roster\",\"edit\":{\"proposal\":\"p\",\"change\":\"add_reserve\",\"character\":\"B\"}}",
    "{\"action\":\"roster\",\"raid\":7,\"seats\":[{\"character\":\"A\"}],\"edit\":{\"proposal\":\"p\",\"change\":\"add_reserve\",\"character\":\"B\"}}",
  ]) {
    assert.equal(await runFake(draftTool.run(raw, CALL)), '{"error":"For a named roster give the raid ID and a nonempty seats list with full character names. To change one seat of the saved proposal give the raid ID and edit, not seats. Nothing was changed."}', `draft roster ${raw}`);
  }

  for (const raw of ["{\"action\":\"plan\",\"raid\":0}", "{\"action\":\"plan\",\"seats\":[]}", "{\"action\":\"plan\",\"edit\":{}}"]) {
    assert.equal(await runFake(draftTool.run(raw, CALL)), '{"error":"Give an optional raid id."}', `draft ${raw}`);
  }

  const protoPlan: Record<string, string | Record<string, number>> = Object.defineProperty({ action: "plan" }, "__proto__", { value: { a: 1 }, enumerable: true });
  const protoResult = await run(draftRaidAction, protoPlan, drafts);

  assert.ok(Result.isFailure(protoResult) && protoResult.failure instanceof InvalidInput && protoResult.failure.capability === "draft_raid");
});

test("raid-officer preserves remaining refusal, retry, and trimming branches", async () => {
  const member = "70000000000000001";

  for (const [outcome, expected] of [
    ["not_authorized", "Only the Raid Lead or GM can record attendance. Nothing was changed."],
    ["missing_raid", "That raid is not found. Nothing was changed."],
    ["cancelled", "That raid is cancelled. Nothing was changed."],
    ["invalid_minutes", "For late or left_early give 1 to 119 minutes. Present is 120. Nothing was changed."],
    ["invalid_target", "That member is not active and signed up for this raid. Nothing was changed."],
    ["not_eligible", "That member is not eligible for attendance. Nothing was changed."],
  ] as const) {
    const reply = await run(recordAttendanceAction, { raid: 7, memberId: member, status: "present" }, officerWrites({ isOfficer: yes, raid: nextRaid, recordAttendance: () => Effect.succeed(outcome) }));

    assert.deepEqual(reply, Result.fail({ error: expected }), outcome);
  }

  assert.deepEqual(await run(recordAttendanceAction, { raid: 7, memberId: member, status: "present" }, officerWrites({ isOfficer: yes, raid: () => Effect.succeed(null) })), Result.fail({ error: NO_RAID }));

  const optionalStarted = { ...RAID, id: 8, title: "R8", is_optional: 1, starts_at: "2026-12-10T19:00:00.000Z", ends_at: "2026-12-10T22:00:00.000Z" };
  const ongoing = { ...RAID, id: 7, title: "R7", starts_at: "2026-12-15T11:00:00.000Z", ends_at: "2026-12-15T14:00:00.000Z" };
  const leadReads = (parts: Partial<OfficerRaidReadJobs>) => officerReads({ isRaidLead: yes, viewer: () => Effect.succeed("o1"), ...parts });

  assert.deepEqual(
    await run(raidAttendanceAction, { date: "2026-12-10" }, leadReads({ raids: () => Effect.succeed([optionalStarted]) })),
    Result.fail({ error: "Only optional raids started that day, no official raid. Ask which one, then call again with its raid id.", raids: [{ id: 8, label: "R8", optional: true }] }),
  );

  const ongoingReply = JSON.parse(await call(chatTool(raidAttendanceAction, leadReads({
    raids: () => Effect.succeed([ongoing, optionalStarted]),
    attendanceRows: () => Effect.succeed([]),
    attendanceDetail: () => Effect.succeed({ counts: null, unrecorded: [], level: () => null, levelsObservedAt: null }),
  })), { date: "2026-12-15" }));

  assert.deepEqual(ongoingReply.otherRaidsThatDay, [{ id: 8, label: "R8", optional: true }]);
  assert.deepEqual(ongoingReply.gaps, [
    "No attendance is recorded for this raid. That does not show that nobody came.",
    "The raid is not over yet, so the record can still change.",
  ]);
  assert.equal(ongoingReply.complete, false);
  assert.equal(ongoingReply.linkedLog, false);

  const endedForRaid = { ...RAID, starts_at: "2026-12-10T19:00:00.000Z", ends_at: "2026-12-10T22:00:00.000Z" };

  assert.deepEqual(
    await run(raidAttendanceAction, { scope: "history", forRaid: 7 }, leadReads({ raids: () => Effect.succeed([endedForRaid]) })),
    Result.fail({ error: "forRaid must be a raid that is not cancelled and not over. Read raid_schedule for its id. Nothing was shown." }),
  );

  const seenBosses: string[] = [];
  const seenKeys: string[] = [];

  const assignTool = chatTool(assignBossDutyAction, invocation => officerWritesWithCall({
    isOfficer: yes,
    raid: nextRaid,
    assignmentsReady: () => true,
    isRaidLead: yes,
    bossPlan: (_raid, boss) => Effect.sync(() => {
      seenBosses.push(boss);

      return { boss: "Moroes", threadId: "t1" };
    }),
    assign: duty => Effect.sync(() => {
      seenKeys.push(`${duty.interactionId}:${duty.jobId}:${duty.duty}`);

      return "ok";
    }),
    queueAssignment: () => Effect.void,
  }, () => Effect.succeed(invocation?.id ?? "none")));

  await runFake(assignTool.run(JSON.stringify({ boss: "  Moroes  ", memberId: member, duty: "  kick  " }), { id: "c1" }));
  await runFake(assignTool.run(JSON.stringify({ boss: "Moroes", memberId: member, duty: "soak" }), { id: "c2" }));
  assert.deepEqual(seenBosses, ["Moroes", "Moroes"]);
  assert.deepEqual(seenKeys, ["agent-c1:preparation-assignment-c1:kick", "agent-c2:preparation-assignment-c2:soak"]);

  for (const [outcome, expected] of [
    ["not_allowed", "Only the Raid Lead or the GM can assign a boss duty. Nothing was changed."],
    ["not_member", "That member is not active in the guild. Nothing was changed."],
    ["not_found", "The assignment could not be saved. Nothing was changed."],
  ] as const) {
    const reply = await run(assignBossDutyAction, { boss: "Moroes", memberId: member, duty: "x" }, officerWritesWithCall({
      isOfficer: yes,
      raid: nextRaid,
      assignmentsReady: () => true,
      isRaidLead: yes,
      bossPlan: () => Effect.succeed({ boss: "Moroes", threadId: "t1" }),
      assign: () => Effect.succeed(outcome),
    }, () => Effect.succeed("k")));

    assert.deepEqual(reply, Result.fail({ error: expected }), outcome);
  }

  assert.deepEqual(
    await run(assignBossDutyAction, { boss: "Moroes", memberId: member, duty: "x" }, officerWritesWithCall({ isOfficer: yes, raid: nextRaid, assignmentsReady: () => true, isRaidLead: yes, bossPlan: () => Effect.succeed(null) })),
    Result.fail({ error: "No plan is posted yet for that boss. Nothing was changed." }),
  );

  assert.deepEqual(
    await run(setRaidGroupsAction, { assignments: [{ memberId: member, group: 1 }] }, officerWrites({ isOfficer: yes, raid: nextRaid, isRaidLead: no })),
    Result.fail({ error: "Only the Raid Lead or the GM can plan raid groups. Nothing was changed." }),
  );

  const pending: RaidRosterProposal = { named: true, id: "rp70123456789ab", raid_id: 7, created_by: "o", status: "draft", expires_at: LATER, created_at: NOW, confirmed_by: null, confirmed_at: null, discord_message: null, members: [] };
  const retries: boolean[] = [];

  const rosterBase: Partial<OfficerRaidDraftJobs> = {
    isOfficer: yes,
    rosterReady: () => true,
    raid: nextRaid,
    wrongProposalRaid: () => Effect.succeed(null),
    viewer: () => Effect.succeed("o1"),
  };

  assert.deepEqual(
    await run(draftRaidAction, { action: "roster", raid: 7, edit: { proposal: "old", change: "add_reserve", character: "Aria" } }, officerDrafts({
      ...rosterBase,
      pendingProposal: () => Effect.succeed({ ...pending, id: "other" }),
    }, () => Effect.succeed("0123456789abcdef"))),
    Result.fail({ error: "That is not the current proposal for this raid, or it ran out. Read raid_roster for the pending proposal, then edit it. Nothing was changed." }),
  );

  assert.deepEqual(
    await run(draftRaidAction, { action: "roster", raid: 7, edit: { proposal: "old", change: "add_reserve", character: "Aria" } }, officerDrafts({
      ...rosterBase,
      pendingProposal: () => Effect.succeed(pending),
      editedSeats: (_item, _edit, retry) => {
        retries.push(retry);

        return { error: "Already seated." };
      },
    }, () => Effect.succeed("0123456789abcdef"))),
    Result.fail({ error: "Already seated." }),
  );
  assert.deepEqual(retries, [true]);

  assert.deepEqual(
    await run(draftRaidAction, { action: "roster", raid: 7 }, officerDrafts({
      ...rosterBase,
      buildRoster: () => Effect.succeed({ kind: "existing", proposal: pending }),
      proposalCard: () => Effect.succeed(null),
    }, () => Effect.succeed("0123456789abcdef"))),
    Result.fail({ error: "The roster changed. Ask for the latest proposal." }),
  );

  assert.deepEqual(
    await run(draftRaidAction, { action: "roster", raid: 7 }, officerDrafts({
      ...rosterBase,
      buildRoster: () => Effect.succeed({ kind: "invalid" }),
    }, () => Effect.succeed("0123456789abcdef"))),
    Result.fail({ error: "The roster proposal could not be saved. Nothing was posted." }),
  );
});

test("raid-officer propagates service faults and LeaseLost as defects without running later jobs", async () => {
  const member = "70000000000000001";

  for (const fault of [new Error("storage fault"), new LeaseLost("lease lost")]) {
    const failEffect = () => Effect.promise<never>(() => Promise.reject(fault));

    const checkFault = officerReads({ isOfficer: failEffect });
    await expectDefect(run(raidCheckAction, {}, checkFault), fault);
    await assert.rejects(runFake(chatTool(raidCheckAction, checkFault).run("{}", CALL)), error => error === fault);

    const attendanceFault = officerReads({ isRaidLead: failEffect });
    await expectDefect(run(raidAttendanceAction, { raid: 7 }, attendanceFault), fault);

    const recordFault = officerWrites({ isOfficer: yes, raid: nextRaid, recordAttendance: failEffect });
    await expectDefect(run(recordAttendanceAction, { raid: 7, memberId: member, status: "present" }, recordFault), fault);

    const assignFault = officerWritesWithCall({ isOfficer: yes, raid: nextRaid, assignmentsReady: () => true, isRaidLead: yes, bossPlan: () => Effect.succeed({ boss: "Moroes", threadId: "t1" }), assign: failEffect }, () => Effect.succeed("k"));
    await expectDefect(run(assignBossDutyAction, { boss: "Moroes", memberId: member, duty: "x" }, assignFault), fault);

    const seatsFault = officerWrites({ isOfficer: yes, saveSeatClasses: failEffect });
    await expectDefect(run(setClassSeatsAction, { role: "tank", classes: ["Warrior"] }, seatsFault), fault);

    const groupsFault = officerWrites({ isOfficer: yes, raid: nextRaid, isRaidLead: yes, confirmedMembers: failEffect });
    await expectDefect(run(setRaidGroupsAction, { assignments: [{ memberId: member, group: 1 }] }, groupsFault), fault);

    const planFault = officerDrafts({ isOfficer: yes, raid: nextRaid, planDraftReady: () => true, planDraftState: failEffect }, () => Effect.succeed("k"));
    await expectDefect(run(draftRaidAction, { action: "plan" }, planFault), fault);
    await assert.rejects(runFake(chatTool(draftRaidAction, planFault).run(JSON.stringify({ action: "plan" }), CALL)), error => error === fault);
  }
});

test("raidOfficerTools normalizes attendance history, keeps held raids private, and preserves plan draft queue fallback", async t => {
  const OFFICERS_CHANNEL = "910000000000000101";
  const GENERAL_CHANNEL = "910000000000000102";
  const LEADERSHIP_CHANNEL = "910000000000000103";
  const LEAD = "500000000000000101";
  const RAIDER = "500000000000000102";
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, 'Lead', 'officer', '[\"raid_lead\"]', ?, 0, NULL)").run(LEAD, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, 'Raider', 'raider', '[]', ?, 0, NULL)").run(RAIDER, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (1, ?, 'Aria', 'Moon', 'warrior', 'protection', 'tank', 1, NULL)").run(RAIDER);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_msg) VALUES (10, ?, ?, 'Karazhan', 'Visible', 10, 0, 'planned', '1')").run(LATER, "2026-12-20T22:00:00.000Z");
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_msg, held_until) VALUES (11, ?, ?, 'Karazhan', 'Held', 10, 0, 'planned', NULL, ?)").run(LATER, "2026-12-20T22:00:00.000Z", LATER);

  const env: WithDb<RequestEnv> = {
    DB: d1,
    AI: { run: () => Promise.reject(new Error("offline test must not call AI")) },
    AI_GATEWAY_NAME: "fixture",
    DISCORD_APPLICATION_ID: "920000000000000001",
    DISCORD_GUILD_ID: "920000000000000002",
    DISCORD_BOT_TOKEN: "fixture",
    FORM_SECRET: "fixture",
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL,
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: LEADERSHIP_CHANNEL,
    PREP_DRAFT: { createBatch: () => Promise.reject(new Error("unused")) },
    JOBS: { send: () => Promise.reject(new Error("queue down")) },
    AH_FILES: new MemoryAuctionBucket(),
  };

  const toolFor = (name: "raid_attendance" | "raid_check" | "draft_raid", channelId: string): Tool => ({
    run: async (raw, meta) => {
      const tools = effectTools(env, raidOfficerTools(env, withDiscordGlobalLimit(unexpected("fetch"), createDiscordGlobalLimit()), { requester: LEAD, requestId: "req-h", channelId, audience: channelId === OFFICERS_CHANNEL ? "officers" : "public", now: NOW }));

      return runPure(requiredTool(tools, name).run(raw, meta));
    },
  });

  assert.equal(await call(toolFor("raid_check", GENERAL_CHANNEL), { raid: 11 }), JSON.stringify({ error: NO_RAID }));
  assert.equal(JSON.parse(await call(toolFor("raid_check", OFFICERS_CHANNEL), { raid: 11 })).raid, 11);

  const history = JSON.parse(await call(toolFor("raid_attendance", OFFICERS_CHANNEL), { scope: "history", role: "tank" }));

  assert.deepEqual(Object.keys(history.scope), ["raids", "role"]);
  assert.equal(history.scope.role, "tank");
  assert.equal(history.members.length, 1);
  assert.equal(Object.hasOwn(history.members[0], "unreadableRows"), false);
  assert.equal(Object.hasOwn(history.members[0], "signup"), false);

  const firstPlan = await toolFor("draft_raid", OFFICERS_CHANNEL).run(JSON.stringify({ action: "plan", raid: 10 }), { id: "plan-1" });
  const repeatPlan = await toolFor("draft_raid", OFFICERS_CHANNEL).run(JSON.stringify({ action: "plan", raid: 10 }), { id: "plan-1" });

  const draftId = Schema.decodeUnknownSync(Schema.String)(database.prepare("SELECT id FROM prep_ai_drafts").get()?.["id"]);

  for (const action of ["approve", "discard", "edit"]) assert.ok((await signCommandId("prep", action, draftId, "fixture")).length <= 100);

  assert.equal(firstPlan, '{"outcome":"started","raid":{"id":10,"label":"Visible · Sunday, December 20"},"message":"The plan draft is saved and the bot will pick it up soon. Check #raid-leadership."}');
  assert.equal(repeatPlan, '{"outcome":"unchanged","state":"pending","message":"This draft was started already. Nothing new was queued."}');
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM prep_ai_drafts").get()?.["count"], 1);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE kind = 'preparation_draft_start'").get()?.["count"], 1);
});
