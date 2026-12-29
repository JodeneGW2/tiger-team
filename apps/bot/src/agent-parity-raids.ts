import type { BotOperation } from "./operation-layer.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isServingOfficer } from "./domain/members.ts";
import {
  buildRosterProposal,
  readAttendance,
  recordAttendance,
  resolveCommandRaids,
  setSignupGroups,
} from "./domain/raid-commands.ts";
import type { RaidCommandRecord } from "./stores/raid-store.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { levelNumber, levelsObservedAt, readAttendanceHistory } from "./agent-attendance-history.ts";
import { callKeyOf, heldViewer, pickRaid, type ParityBindings } from "./agent-parity-shared.ts";
import { recoverEffectVoid } from "./background-failures.ts";
import type { ChannelAudience } from "./agent-tool-registry.ts";
import type { RequestEnv } from "./bot-requests.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import { RequestTime, strictFields } from "./capabilities/contract.ts";
import {
  assignBossDutyAction, draftRaidAction, raidAttendanceAction, raidCheckAction, RaidOfficerCall, RaidOfficerDrafts,
  RaidOfficerReads, RaidOfficerWrites, recordAttendanceAction, setClassSeatsAction, setRaidGroupsAction,
  type AttendanceHistoryReport,
} from "./capabilities/raid-officer.ts";
import type { Call } from "./capabilities/tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { gameNames } from "@tiger/core/game-name";
import { raidCheckReport } from "./raid-check.ts";
import { rosterProposalCard } from "./raid-commands.ts";
import { raidLabel } from "./raid-label.ts";
import { queueChannelMessage } from "./raid-post-queue.ts";
import { editedSeats, pendingProposal } from "./raid-proposal-edit.ts";
import { guardProposalReply } from "./raid-proposal-reply.ts";
import { rosterChannel } from "./roster-reminders.ts";
import { CLASS_NAMES, ROW_NAMES } from "./seat-board-message.ts";
import { startPrepDraft } from "./preparation-commands.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { MemberKeyStore } from "./stores/member-key-store.ts";
import { withPrep } from "./stores/preparation-store.ts";
import { PrepDraftStore } from "./stores/prep-draft-store.ts";
import { RaidViewStore } from "./stores/raid-view-store.ts";
import { SeatsStore } from "./stores/seats-store.ts";

const decodeRefusal = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }), strictFields);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type HistoryScope = Mutable<AttendanceHistoryReport["scope"]>;

type HistoryMember = Mutable<AttendanceHistoryReport["members"][number]>;

type RaidOfficerEnv = RequestEnv & ParityBindings;

interface RaidOfficerContext {
  readonly requester: string;
  readonly requestId: string;
  readonly channelId?: string | undefined;
  readonly audience?: ChannelAudience | undefined;
  readonly now: string;
}

function normalizeHistory(report: Effect.Success<ReturnType<typeof readAttendanceHistory>>): AttendanceHistoryReport {
  const scope: HistoryScope = { raids: report.scope.raids };

  if (report.scope.from !== undefined) scope.from = report.scope.from;

  if (report.scope.to !== undefined) scope.to = report.scope.to;

  if (report.scope.role !== undefined) scope.role = report.scope.role;

  if (report.scope.minAttended !== undefined) scope.minAttended = report.scope.minAttended;

  if (report.scope.maxAttended !== undefined) scope.maxAttended = report.scope.maxAttended;

  if (report.scope.signupRaid !== undefined) scope.signupRaid = report.scope.signupRaid;

  if (report.scope.signupFilter !== undefined) scope.signupFilter = report.scope.signupFilter;

  const members = report.members.map(member => {
    const row: HistoryMember = member.discord === undefined
      ? {
        name: member.name, character: member.character, class: member.class, spec: member.spec, role: member.role, level: member.level,
        attended: member.attended, recordedAbsences: member.recordedAbsences, missingMarks: member.missingMarks, reserveFillIns: member.reserveFillIns,
      }
      : {
        name: member.name, character: member.character, discord: member.discord, class: member.class, spec: member.spec, role: member.role, level: member.level,
        attended: member.attended, recordedAbsences: member.recordedAbsences, missingMarks: member.missingMarks, reserveFillIns: member.reserveFillIns,
      };

    if (member.unreadableRows !== undefined) row.unreadableRows = member.unreadableRows;

    if (member.signup !== undefined) row.signup = member.signup;

    return row;
  });

  return { ...report, scope, members };
}

export function raidOfficerTools(
  env: RaidOfficerEnv,
  transport: DiscordFetch<BotOperation>,
  context: RaidOfficerContext,
): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const { requester, requestId, now } = context;
  const actor = { member_id: requester };

  const withCall = <R>(services: Context.Context<R>, invocation: Call) => Context.add(services, RaidOfficerCall, {
    callKey: callKeyOf(requestId, invocation),
  });

  const viewerEffect = heldViewer(env, requester, context.channelId, transport, context.audience);
  const readViewer = () => viewerEffect;

  const attendanceRows = (raid: number) => Effect.map(
    readAttendance(actor, raid),
    rows => rows?.map(row => ({
      displayName: row.display_name, characterId: row.character_id, characterName: row.character_name,
      status: row.status, minutes: row.minutes, signup: row.signup, source: row.source,
    })) ?? null,
  );

  const base = {
    isOfficer: () => isServingOfficer(requester),
    isRaidLead: () => Effect.flatMap(RaidViewStore, store => store.isRaidLead(requester)),
    raid: (id: number | undefined, which: "next" | "last") => Effect.flatMap(viewerEffect, viewer => pickRaid(now, id, which, viewer)),
    label: raidLabel,
  };

  const reads = Context.make(RaidOfficerReads, {
    ...base,
    names: gameNames,
    attendanceRows,
    viewer: readViewer,
    raids: (selector, audience) => resolveCommandRaids(selector, now, GUILD_TIME_ZONE, audience),
    attendanceDetail: raid => Effect.map(
      Effect.all([
        Effect.flatMap(RaidViewStore, store => store.readAttendanceDetail(raid)),
        Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()),
      ], { concurrency: "unbounded" }),
      ([detail, levels]) => ({
        counts: detail.counts, unrecorded: detail.unrecorded, level: (characterId: number | null) => levelNumber(levels, characterId), levelsObservedAt: levelsObservedAt(levels),
      }),
    ),
    attendanceHistory: query => Effect.map(readAttendanceHistory(query, now), normalizeHistory),
    checkReport: raid => raidCheckReport(requester, String(raid), now),
  });

  const writes = Context.make(RaidOfficerWrites, {
    ...base,
    names: gameNames,
    attendanceRows,
    recordAttendance: ({ raid, member, status, minutes }) => recordAttendance(actor, { raidId: raid, memberId: member, status, minutes, now }),
    assignmentsReady: () => env.JOBS !== undefined,
    bossPlan: (raid, boss) => Effect.gen(function* () {
      const viewer = yield* viewerEffect;
      const named = yield* Effect.flatMap(RaidViewStore, store => store.readBossName(raid, boss));
      const plan = named === null ? null : yield* withPrep(store => store.getBoss(actor, raid, named, viewer));

      return named === null || plan === null ? null : { boss: named, threadId: plan.thread_id };
    }),
    assign: ({ raid, boss, member, duty, threadId, interactionId, jobId }) =>
      withPrep(store => store.assign(actor, { raidId: raid, boss, memberId: member, roleText: duty, threadId, interactionId, jobId, now })),
    queueAssignment: ({ jobId, raid, boss, member }) => Effect.gen(function* () {
      const queue = env.JOBS;
      const jobs = yield* JobsStore;
      const system = { member_id: "preparation-automation" };
      const created = yield* jobs.create(system, { id: jobId, job_key: `preparation:assignment:${jobId}`, kind: "preparation_assignment", payload: JSON.stringify({ raid_id: raid, boss, member_id: member }), now });

      if (queue === undefined) return;

      yield* recoverEffectVoid(
        "agent_parity_raids_recovery",
        "queue_assignment",
        tryD1("agent-parity-raids.queueAssignment", () => queue.send({ id: created.job.id })).pipe(
          Effect.andThen(jobs.markEnqueued(system, { id: created.job.id, now })),
        ),
      );
    }),
    saveSeatClasses: (role, classes) => Effect.gen(function* () {
      const seats = yield* SeatsStore;

      yield* seats.saveSeatClasses({ role, classes, actorId: requester, now });
      const effective = yield* seats.readSeatClasses(env.SEAT_CLASSES_JSON);

      return { row: ROW_NAMES[role], takes: effective.classes[role].map(slug => CLASS_NAMES[slug]) };
    }),
    confirmedMembers: (raid, members) =>
      Effect.flatMap(RaidViewStore, store => store.readConfirmedMembers(raid, members)),
    saveGroups: (raid, groups) => setSignupGroups(raid, groups, now),
  });

  const drafts = Context.make(RaidOfficerDrafts, {
    ...base,
    viewer: readViewer,
    post: ({ jobId, payload }) => {
      const channelId = rosterChannel(env);
      const queue = env.JOBS;

      if (channelId === null || channelId === "" || queue === undefined) return Effect.succeed(false);

      return Effect.as(queueChannelMessage({ JOBS: queue, DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN }, { jobId, channelId }, payload, now), true);
    },
    rosterReady: () => rosterChannel(env) !== null && env.FORM_SECRET !== "" && env.JOBS !== undefined,
    wrongProposalRaid: raid => Effect.flatMap(
      guardProposalReply(context, raid),
      reply => reply === null
        ? Effect.succeed(null)
        : Effect.try({ try: () => decodeRefusal(JSON.parse(reply)), catch: cause => new D1Failed({ operation: "agent-parity-raids.decodeRefusal", cause }) }),
    ),
    startsTogether: (raid: RaidCommandRecord) => Effect.flatMap(
      viewerEffect,
      currentViewer => Effect.flatMap(RaidViewStore, store => store.hasOverlappingPlannedRaid(raid.starts_at, raid.id, currentViewer)),
    ),
    pendingProposal: raid => pendingProposal(raid, now),
    editedSeats,
    buildRoster: input => buildRosterProposal(actor, input),
    proposalCard: (proposal, raid) => rosterProposalCard(proposal, raid, requester, now, env.FORM_SECRET, 0),
    planDraftReady: () => env.PREP_DRAFT !== undefined && env.DISCORD_RAID_LEADERSHIP_CHANNEL_ID !== undefined && env.JOBS !== undefined,
    planDraftState: id => Effect.flatMap(PrepDraftStore, store => store.readStatus(id)),
    startPlanDraft: (id, raid) => startPrepDraft(env.JOBS, { id, raidId: raid, actorId: requester, now }),
  }).pipe(Context.add(RequestTime, { now }));

  const readsWithTime = Context.add(reads, RequestTime, { now });

  return [
    chatTool(recordAttendanceAction, writes),
    chatTool(raidAttendanceAction, readsWithTime),
    chatTool(raidCheckAction, reads),
    chatTool(draftRaidAction, call => withCall(drafts, call)),
    chatTool(assignBossDutyAction, call => withCall(writes, call)),
    chatTool(setClassSeatsAction, writes),
    chatTool(setRaidGroupsAction, writes),
  ];
}
