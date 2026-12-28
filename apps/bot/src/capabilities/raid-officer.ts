import type { PersonNames } from "./planner-contracts.ts";
import * as Match from "effect/Match";
import { Temporal } from "@js-temporal/polyfill";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DiscordMessagePayload } from "@tiger/core/discord";
import type { PreparationOutcome } from "../stores/preparation-store.ts";
import type {
  AttendanceOutcome,
  AttendanceStatus,
  BuildRosterInput,
  BuildRosterOutcome,
  NamedSeatInput,
  RaidCommandRecord,
  RaidRosterProposal,
  SetSignupGroupsOutcome,
  SignupGroup,
} from "../stores/raid-store.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { SEAT_ROLES, type ClassSlug, type SeatRole } from "@tiger/core/seat-board";
import type { AttendanceCounts, UnrecordedSignup } from "../stores/raid-view-store.ts";
import { parseClassOption } from "../stores/seat-class-text.ts";
import { AGENT_TOOLS, type AgentToolName } from "../agent-tool-registry.ts";
import { defineAgentContract } from "./agent.ts";
import type { Chat } from "./chat-tool.ts";
import { implement, RequestTime, strictFields, type Contract, type Operation } from "./contract.ts";
import { Snowflake } from "./discord-id.ts";
import { CalendarDate, effectParameters, orderParameters, ownAction, strictParameters, trimmedCodePoints } from "./effect-parameters.ts";
import {
  HISTORY_ROLES,
  NO_RAID,
  OFFICERS_ONLY,
  RaidId,
  RaidRef,
  SIGNUP_STATES,
  ROSTER_PROPOSAL_MINUTES,
} from "./raid-common.ts";
import { ABSENT_STATUSES, ATTENDED_STATUSES } from "../stores/attendance-spans.ts";

const STATUSES = [...ATTENDED_STATUSES, ...ABSENT_STATUSES] as const;

const ATTENDED: ReadonlySet<string> = new Set(ATTENDED_STATUSES);

const DRAFT_ACTIONS = ["roster", "plan"] as const;

const INVALID_RECORD_ATTENDANCE = "Give the raid id, the member's Discord id and a status. Nothing was changed.";

const INVALID_RAID_ATTENDANCE = "Give a raid id or a date (YYYY-MM-DD), or scope history. Nothing was read.";

const INVALID_RAID_ONLY = "Give an optional raid id.";

const INVALID_ASSIGN_BOSS_DUTY = "Give the boss, the member's Discord id and the duty. Nothing was changed.";

const INVALID_SET_CLASS_SEATS = "Give role (tank, healer, melee or ranged) and one or more of the nine class names. Nothing was changed.";

const INVALID_SET_RAID_GROUPS = "Give assignments: a list of memberId and group (1 to 8, or null to clear). Nothing was changed.";

const INVALID_DRAFT_ACTION = "Give action roster or plan. Nothing was changed.";

const INVALID_DRAFT_ROSTER = "For a named roster give the raid ID and a nonempty seats list with full character names. To change one seat of the saved proposal give the raid ID and edit, not seats. Nothing was changed.";

const READ_ATTENDANCE_DENIED = "Only the Raid Lead or the GM can read recorded attendance. Nothing was shown.";

const ASSIGN_DUTY_DENIED = "Only the Raid Lead or the GM can assign a boss duty. Nothing was changed.";

const ATTENDANCE_REFUSALS: Readonly<Record<Exclude<AttendanceOutcome, "recorded">, string>> = {
  not_authorized: "Only the Raid Lead or GM can record attendance. Nothing was changed.",
  missing_raid: "That raid is not found. Nothing was changed.",
  cancelled: "That raid is cancelled. Nothing was changed.",
  future: "The raid has not started. Attendance can be recorded once it starts. Nothing was changed.",
  invalid_minutes: "For late or left_early give 1 to 119 minutes. Present is 120. Nothing was changed.",
  invalid_target: "That member is not active and signed up for this raid. Nothing was changed.",
  not_eligible: "That member is not eligible for attendance. Nothing was changed.",
};

const ROSTER_REFUSALS: Readonly<Record<Exclude<BuildRosterOutcome["kind"], "created" | "existing" | "invalid">, string>> = {
  not_authorized: "Only current officers and the GM can build a roster. Nothing was changed.",
  missing: NO_RAID,
  cancelled: "That raid is cancelled. Nothing was changed.",
  past: "That raid already started or ended. Nothing was changed.",
};

const omitFromJsonSchema = () => [{}, true] as const;

const SmallCount = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 }));

const RoleChoice = Schema.Literals(SEAT_ROLES);

const ProposalEdit = Schema.Struct({
  proposal: trimmedCodePoints(1, 100),
  change: Schema.Literals(["role", "add_reserve"]),
  character: trimmedCodePoints(1, 100),
  role: Schema.optionalKey(RoleChoice),
});

export type ProposalEdit = typeof ProposalEdit.Type;

const RecordAttendanceInput = Schema.Struct({
  raid: RaidId,
  memberId: Snowflake,
  status: Schema.Literals(STATUSES),
  minutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 119 }))),
});

const RaidOnlyInput = Schema.Struct({ raid: Schema.optionalKey(RaidId) });

const NamedSeats = Schema.Array(Schema.Struct({
  character: trimmedCodePoints(1, 100),
  seat: Schema.optionalKey(Schema.Literals(["main", "reserve"])),
  role: Schema.optionalKey(RoleChoice),
})).check(Schema.isMinLength(1), Schema.isMaxLength(100));

const RosterDraftInput = Schema.Struct({
  action: Schema.Literal("roster"),
  raid: Schema.optionalKey(RaidId),
  seats: Schema.optionalKey(NamedSeats),
  edit: Schema.optionalKey(ProposalEdit),
}).check(Schema.makeFilter(
  input => (input.seats === undefined || input.raid !== undefined)
    && (input.edit === undefined || (input.raid !== undefined && input.seats === undefined)),
  { message: INVALID_DRAFT_ROSTER, toJsonSchema: omitFromJsonSchema },
));

const PlanDraftInput = Schema.Struct({
  action: Schema.Literal("plan"),
  raid: Schema.optionalKey(RaidId),
});

const DraftRaidInput = Schema.Union([RosterDraftInput, PlanDraftInput]);

const DraftRaidParameters = Schema.Struct({
  raid: Schema.optionalKey(RaidId),
  seats: Schema.optionalKey(NamedSeats),
  edit: Schema.optionalKey(ProposalEdit),
  action: Schema.Literals(DRAFT_ACTIONS),
});

const AttendanceReadInput = Schema.Struct({
  raid: Schema.optionalKey(RaidId),
  date: Schema.optionalKey(CalendarDate),
  scope: Schema.optionalKey(Schema.Literal("history")),
  from: Schema.optionalKey(CalendarDate),
  to: Schema.optionalKey(CalendarDate),
  role: Schema.optionalKey(Schema.Literals(HISTORY_ROLES)),
  minAttended: Schema.optionalKey(SmallCount),
  maxAttended: Schema.optionalKey(SmallCount),
  forRaid: Schema.optionalKey(RaidId),
  signup: Schema.optionalKey(Schema.Array(Schema.Literals(SIGNUP_STATES)).check(Schema.isMinLength(1), Schema.isMaxLength(SIGNUP_STATES.length))),
  offset: Schema.optionalKey(SmallCount),
}).check(
  Schema.makeFilter(
    ({ raid, date, scope, ...filters }) => (
      scope === "history"
        ? raid === undefined && date === undefined
        : (raid === undefined) !== (date === undefined) && Object.values(filters).every(filter => filter === undefined)
    ),
    { message: "Give a raid id or a date, not both, or scope history with its filters.", toJsonSchema: omitFromJsonSchema },
  ),
  Schema.makeFilter(args => args.signup === undefined || args.forRaid !== undefined, { message: "signup needs forRaid.", toJsonSchema: omitFromJsonSchema }),
  Schema.makeFilter(args => args.minAttended === undefined || args.maxAttended === undefined || args.minAttended <= args.maxAttended, { message: "minAttended is above maxAttended.", toJsonSchema: omitFromJsonSchema }),
  Schema.makeFilter(args => args.from === undefined || args.to === undefined || args.from <= args.to, { message: "from is after to.", toJsonSchema: omitFromJsonSchema }),
);

const AssignBossDutyInput = Schema.Struct({
  raid: Schema.optionalKey(RaidId),
  boss: trimmedCodePoints(1, 100),
  memberId: Snowflake,
  duty: trimmedCodePoints(1, 500),
});

const SetClassSeatsInput = Schema.Struct({
  role: RoleChoice,
  classes: Schema.Array(trimmedCodePoints(3, 12)).check(Schema.isMinLength(1), Schema.isMaxLength(9)),
});

const SetRaidGroupsInput = Schema.Struct({
  raid: Schema.optionalKey(RaidId),
  assignments: Schema.Array(Schema.Struct({
    memberId: Snowflake,
    group: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))),
  })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(40),
    Schema.makeFilter(entries => new Set(entries.map(entry => entry.memberId)).size === entries.length, { message: "Name each member once.", toJsonSchema: omitFromJsonSchema }),
  ),
});

function draftRaidInvalidMessage(value: Schema.Json): string {
  return Match.value(ownAction(value)).pipe(
    Match.when("roster", () => INVALID_DRAFT_ROSTER),
    Match.when("plan", () => INVALID_RAID_ONLY),
    Match.orElse(() => INVALID_DRAFT_ACTION),
  );
}

const Refusal = Schema.Struct({ error: Schema.String });

type Refusal = typeof Refusal.Type;

const Names = Schema.Struct({
  name: Schema.String,
  character: Schema.NullOr(Schema.String),
  discord: Schema.optionalKey(Schema.String),
});

const Status = Schema.Literals(STATUSES);

const Level = Schema.NullOr(Schema.Finite);

const HistoryMember = Schema.Struct({
  ...Names.fields,
  class: Schema.NullOr(Schema.String),
  spec: Schema.NullOr(Schema.String),
  role: Schema.NullOr(Schema.String),
  level: Level,
  attended: Schema.Finite,
  recordedAbsences: Schema.Finite,
  missingMarks: Schema.Finite,
  reserveFillIns: Schema.Finite,
  unreadableRows: Schema.optionalKey(Schema.Finite),
  signup: Schema.optionalKey(Schema.String),
});

const HistoryReport = Schema.Struct({
  basis: Schema.String,
  scope: Schema.Struct({
    raids: Schema.String,
    from: Schema.optionalKey(Schema.String),
    to: Schema.optionalKey(Schema.String),
    role: Schema.optionalKey(Schema.Literals(HISTORY_ROLES)),
    minAttended: Schema.optionalKey(Schema.Finite),
    maxAttended: Schema.optionalKey(Schema.Finite),
    signupRaid: Schema.optionalKey(Schema.String),
    signupFilter: Schema.optionalKey(Schema.Array(Schema.Literals(SIGNUP_STATES))),
  }),
  coverage: Schema.Struct({
    raids: Schema.Finite,
    withRecord: Schema.Finite,
    withoutRecord: Schema.Finite,
    withoutRecordRaids: Schema.Array(Schema.String),
  }),
  levelsObservedAt: Schema.NullOr(Schema.String),
  matches: Schema.Finite,
  page: Schema.Struct({
    offset: Schema.Finite,
    returned: Schema.Finite,
    nextOffset: Schema.NullOr(Schema.Finite),
  }),
  members: Schema.Array(HistoryMember),
  complete: Schema.Boolean,
  gaps: Schema.Array(Schema.String),
});

export type AttendanceHistoryReport = typeof HistoryReport.Type;

const AttendanceEntry = Schema.Struct({
  ...Names.fields,
  level: Level,
  status: Status,
  minutes: Schema.NullOr(Schema.Finite),
  signup: Schema.String,
  source: Schema.Literals(["officer", "addon"]),
});

const OtherRaid = Schema.Struct({ ...RaidRef.fields, optional: Schema.Boolean });

const RaidAttendanceRefusal = Schema.Struct({
  error: Schema.String,
  raids: Schema.optionalKey(Schema.Array(OtherRaid)),
});

const RaidAttendance = Schema.Struct({
  raid: Schema.Struct({ id: Schema.Finite, label: Schema.String, startsAt: Schema.String, optional: Schema.Boolean }),
  attendedCount: Schema.Finite,
  attended: Schema.Array(AttendanceEntry),
  notAttended: Schema.Array(AttendanceEntry),
  confirmedNoRecord: Schema.Array(Schema.Struct({
    ...Names.fields,
    class: Schema.NullOr(Schema.String),
    spec: Schema.NullOr(Schema.String),
    role: Schema.NullOr(Schema.String),
    level: Level,
    signup: Schema.String,
  })),
  attendedWithoutConfirmedSignup: Schema.Finite,
  confirmedSignups: Schema.Finite,
  otherRaidsThatDay: Schema.Array(OtherRaid),
  levelsObservedAt: Schema.NullOr(Schema.String),
  complete: Schema.Boolean,
  gaps: Schema.Array(Schema.String),
  linkedLog: Schema.Boolean,
  basis: Schema.String,
});

const RecordAttendanceOutput = Schema.Struct({
  outcome: Schema.Literal("recorded"),
  raid: RaidRef,
  attendance: Schema.Array(Schema.Struct({ ...Names.fields, status: Status, minutes: Schema.NullOr(Schema.Finite) })),
});

const RaidCheckOutput = Schema.Struct({ raid: Schema.Finite, report: Schema.String });

const AssignBossDutyOutput = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("unchanged"), message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("saved"), raid: RaidRef, boss: Schema.String, message: Schema.String }),
]);

const SetClassSeatsOutput = Schema.Struct({
  outcome: Schema.Literal("saved"),
  row: Schema.String,
  takes: Schema.Array(Schema.String),
});

const SetRaidGroupsOutput = Schema.Struct({
  outcome: Schema.Literals(["unchanged", "saved"]),
  raid: RaidRef,
  updated: Schema.Finite,
  skipped: Schema.Array(Schema.String),
  message: Schema.String,
});

const DraftRaidOutput = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("drafted"), raid: RaidRef, proposal: Schema.String, message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("unchanged"), state: Schema.String, message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literals(["started", "unchanged"]), raid: RaidRef, message: Schema.String }),
]);

export interface RecordedAttendance {
  readonly displayName: string;
  readonly characterId: number | null;
  readonly characterName: string | null;
  readonly status: AttendanceStatus;
  readonly minutes: number | null;
  readonly signup: string | null;
  readonly source: "officer" | "addon";
}

export interface HistoryQuery {
  readonly from: string | undefined;
  readonly to: string | undefined;
  readonly role: (typeof HISTORY_ROLES)[number] | undefined;
  readonly minAttended: number | undefined;
  readonly maxAttended: number | undefined;
  readonly forRaid: { readonly id: number; readonly starts_at: string; readonly title: string; readonly instance: string } | undefined;
  readonly signup: readonly (typeof SIGNUP_STATES)[number][] | undefined;
  readonly offset: number;
}

export interface Post {
  readonly jobId: string;
  readonly channel: "roster";
  readonly payload: DiscordMessagePayload;
}

interface OfficerRaidBase {
  readonly isOfficer: () => Operation<boolean>;
  readonly isRaidLead: () => Operation<boolean>;
  readonly raid: (id: number | undefined, which: "next" | "last") => Operation<RaidCommandRecord | null>;
  readonly label: (raid: Pick<RaidCommandRecord, "starts_at" | "title" | "instance">) => string;
}

interface AttendanceReadSupport {
  readonly names: (discord: string, character: string | null | undefined) => PersonNames;
  readonly attendanceRows: (raid: number) => Operation<readonly RecordedAttendance[] | null>;
}

export interface OfficerRaidReadJobs extends OfficerRaidBase, AttendanceReadSupport {
  readonly raids: (selector: string, audience: string) => Operation<readonly RaidCommandRecord[]>;
  readonly viewer: () => Operation<string>;
  readonly attendanceDetail: (raid: number) => Operation<{
    readonly counts: AttendanceCounts | null;
    readonly unrecorded: readonly UnrecordedSignup[];
    readonly level: (characterId: number | null) => number | null;
    readonly levelsObservedAt: string | null;
  }>;
  readonly attendanceHistory: (query: HistoryQuery) => Operation<AttendanceHistoryReport>;
  readonly checkReport: (raid: number) => Operation<string>;
}

export interface OfficerRaidWriteJobs extends OfficerRaidBase, AttendanceReadSupport {
  readonly recordAttendance: (entry: { readonly raid: number; readonly member: string; readonly status: AttendanceStatus; readonly minutes: number | null }) => Operation<AttendanceOutcome>;
  readonly assignmentsReady: () => boolean;
  readonly bossPlan: (raid: number, boss: string) => Operation<{ readonly boss: string; readonly threadId: string | null } | null>;
  readonly assign: (duty: { readonly raid: number; readonly boss: string; readonly member: string; readonly duty: string; readonly threadId: string; readonly interactionId: string; readonly jobId: string }) => Operation<PreparationOutcome>;
  readonly queueAssignment: (job: { readonly jobId: string; readonly raid: number; readonly boss: string; readonly member: string }) => Operation<void>;
  readonly saveSeatClasses: (role: SeatRole, classes: readonly ClassSlug[]) => Operation<{ readonly row: string; readonly takes: readonly string[] }>;
  readonly confirmedMembers: (raid: number, members: readonly string[]) => Operation<ReadonlySet<string>>;
  readonly saveGroups: (raid: number, groups: readonly SignupGroup[]) => Operation<SetSignupGroupsOutcome>;
}

export interface OfficerRaidDraftJobs extends OfficerRaidBase {
  readonly viewer: () => Operation<string>;
  readonly post: (post: Post) => Operation<boolean>;
  readonly rosterReady: () => boolean;
  readonly wrongProposalRaid: (raid: number) => Operation<Refusal | null>;
  readonly startsTogether: (raid: RaidCommandRecord) => Operation<boolean>;
  readonly pendingProposal: (raid: RaidCommandRecord) => Operation<RaidRosterProposal | null>;
  readonly editedSeats: (pending: RaidRosterProposal, edit: ProposalEdit, retry: boolean) => { readonly seats: readonly NamedSeatInput[] } | { readonly error: string };
  readonly buildRoster: (input: BuildRosterInput) => Operation<BuildRosterOutcome>;
  readonly proposalCard: (proposal: RaidRosterProposal, raid: RaidCommandRecord) => Operation<{ readonly key: string; readonly lines: string; readonly payload: DiscordMessagePayload } | null>;
  readonly planDraftReady: () => boolean;
  readonly planDraftState: (id: string) => Operation<string | null>;
  readonly startPlanDraft: (id: string, raid: number) => Operation<boolean>;
}

export class RaidOfficerReads extends Context.Service<RaidOfficerReads, OfficerRaidReadJobs>()("tiger/capabilities/RaidOfficerReads") {}

export class RaidOfficerWrites extends Context.Service<RaidOfficerWrites, OfficerRaidWriteJobs>()("tiger/capabilities/RaidOfficerWrites") {}

export class RaidOfficerDrafts extends Context.Service<RaidOfficerDrafts, OfficerRaidDraftJobs>()("tiger/capabilities/RaidOfficerDrafts") {}

export class RaidOfficerCall extends Context.Service<RaidOfficerCall, {
  readonly callKey: () => Operation<string>;
}>()("tiger/capabilities/RaidOfficerCall") {}

const fail = (error: string) => Effect.fail({ error });

function requireOfficer(jobs: Pick<OfficerRaidBase, "isOfficer">, message: string = OFFICERS_ONLY.error): Operation<void, Refusal> {
  return jobs.isOfficer().pipe(Effect.flatMap(allowed => (allowed ? Effect.void : fail(message))));
}

function requireRaidLead(jobs: Pick<OfficerRaidBase, "isRaidLead">, message: string): Operation<void, Refusal> {
  return jobs.isRaidLead().pipe(Effect.flatMap(allowed => (allowed ? Effect.void : fail(message))));
}

function requireRaid(
  jobs: Pick<OfficerRaidBase, "raid">,
  id: number | undefined,
  which: "next" | "last",
  options?: { readonly activeOnly?: true },
): Operation<RaidCommandRecord, Refusal> {
  return jobs.raid(id, which).pipe(Effect.flatMap(raid => (
    raid === null || (options?.activeOnly === true && raid.status === "cancelled")
      ? fail(NO_RAID)
      : Effect.succeed(raid)
  )));
}

const raidRef = (jobs: Pick<OfficerRaidBase, "label">, raid: RaidCommandRecord) => ({ id: raid.id, label: jobs.label(raid) });

const otherRaid = (jobs: Pick<OfficerRaidBase, "label">, raid: RaidCommandRecord) => ({
  ...raidRef(jobs, raid),
  optional: raid.is_optional === 1,
});

function formatNames(person: PersonNames): typeof Names.Type {
  return person.discord === undefined
    ? { name: person.name, character: person.character }
    : { name: person.name, character: person.character, discord: person.discord };
}

function assignRefusal(outcome: Exclude<PreparationOutcome, "ok" | "duplicate">): string {
  return Match.value(outcome).pipe(
    Match.when("not_allowed", () => ASSIGN_DUTY_DENIED),
    Match.when("not_member", () => "That member is not active in the guild. Nothing was changed."),
    Match.when("not_rostered", () => "That member is not signed up for this raid. Nothing was changed."),
    Match.orElse(() => "The assignment could not be saved. Nothing was changed."),
  );
}

function officerContract<
  const Name extends AgentToolName,
  Input extends Contract["input"],
  Output extends Schema.Codec<unknown, Schema.JsonObject>,
>(spec: {
  readonly name: Name;
  readonly description: string;
  readonly input: Input;
  readonly output: Output;
  readonly invalid: string;
}) {
  const { name, description, input, output, invalid } = spec;

  return defineAgentContract({
    name,
    description,
    input,
    output,
    parameters: orderParameters(strictParameters(input)),
    chat: { arguments: "required", invalid } as const satisfies Chat,
    decodeOptions: strictFields,
    failure: Refusal,
    annotations: { readOnly: AGENT_TOOLS[name].access === "read" },
  });
}

const recordAttendanceContract = officerContract({
  name: "record_attendance",
  description: "Record one member's attendance, like /officer raid attendance. Give the member's Discord id, status (present, late, left_early, no_show, reserve_unused, excused) and minutes for late or left_early. Give the raid id too (read guild_facts topic raids for a past raid, raid_schedule for a coming one; ask when unclear). Raid Lead or GM only.",
  input: RecordAttendanceInput,
  output: RecordAttendanceOutput,
  invalid: INVALID_RECORD_ATTENDANCE,
});

export const recordAttendanceAction = implement(recordAttendanceContract, args => Effect.gen(function*() {
  const jobs = yield* RaidOfficerWrites;

  yield* requireOfficer(jobs);
  const raid = yield* requireRaid(jobs, args.raid, "last");
  const outcome = yield* jobs.recordAttendance({ raid: raid.id, member: args.memberId, status: args.status, minutes: args.minutes ?? null });

  if (outcome !== "recorded") return yield* fail(ATTENDANCE_REFUSALS[outcome]);
  const rows = yield* jobs.attendanceRows(raid.id);

  return {
    outcome: "recorded" as const,
    raid: raidRef(jobs, raid),
    attendance: (rows ?? []).map(row => ({ ...formatNames(jobs.names(row.displayName, row.characterName)), status: row.status, minutes: row.minutes })),
  };
}));

const raidAttendanceContract = defineAgentContract({
  name: "raid_attendance",
  description: "Read official attendance by raid ID or guild date. Use scope history for counts by member across dates, roles and signups. Set maxAttended to 0 for no recorded raids. Check gaps and page.nextOffset. Raid Lead or GM in officers chat or DM.",
  input: AttendanceReadInput,
  output: Schema.Union([HistoryReport, RaidAttendance]),
  parameters: orderParameters(strictParameters(AttendanceReadInput)),
  chat: { arguments: "required", invalid: INVALID_RAID_ATTENDANCE } as const satisfies Chat,
  decodeOptions: strictFields,
  failure: RaidAttendanceRefusal,
  annotations: { readOnly: true },
});

export const raidAttendanceAction = implement(raidAttendanceContract, args => Effect.gen(function*() {
  const jobs = yield* RaidOfficerReads;
  const { now } = yield* RequestTime;

  if (!(yield* jobs.isRaidLead())) {
    return yield* (yield* jobs.isOfficer()) ? fail(READ_ATTENDANCE_DENIED) : Effect.fail(OFFICERS_ONLY);
  }

  const audience = yield* jobs.viewer();

  if (audience === "") return yield* fail("Recorded attendance names are for the officers channel or a direct message with an officer. Ask there. Nothing was shown.");

  if (args.scope === "history") {
    const [upcoming] = args.forRaid === undefined ? [] : yield* jobs.raids(String(args.forRaid), audience);

    if (args.forRaid !== undefined && (upcoming === undefined || upcoming.status === "cancelled" || Date.parse(upcoming.ends_at) <= Date.parse(now))) {
      return yield* fail("forRaid must be a raid that is not cancelled and not over. Read raid_schedule for its id. Nothing was shown.");
    }

    return yield* jobs.attendanceHistory({
      from: args.from,
      to: args.to,
      role: args.role,
      minAttended: args.minAttended,
      maxAttended: args.maxAttended,
      forRaid: upcoming,
      signup: args.signup,
      offset: args.offset ?? 0,
    });
  }

  const selector = args.raid !== undefined ? String(args.raid) : args.date;
  const found = selector === undefined ? [] : yield* jobs.raids(selector, audience);

  if (found.length === 0) return yield* fail("No raid matches that. Read guild_facts topic raids for the raid id or date. Nothing was shown.");
  const started = found.filter(item => item.status !== "cancelled" && Date.parse(item.starts_at) <= Date.parse(now));
  const pool = args.raid !== undefined ? started : started.filter(item => item.is_optional === 0);
  const [raid] = pool;

  if (raid === undefined && started.length > 0) {
    return yield* Effect.fail({
      error: "Only optional raids started that day, no official raid. Ask which one, then call again with its raid id.",
      raids: started.map(item => ({ ...raidRef(jobs, item), optional: true })),
    });
  }

  if (raid === undefined) return yield* fail("That raid is cancelled or has not started, so it has no attendance. Nothing was shown.");

  if (pool.length > 1) {
    return yield* Effect.fail({
      error: "More than one raid fits that date. Ask which one, then call again with its raid id.",
      raids: pool.map(item => otherRaid(jobs, item)),
    });
  }

  const rows = yield* jobs.attendanceRows(raid.id);

  if (rows === null) return yield* fail(READ_ATTENDANCE_DENIED);
  const { counts, unrecorded, level, levelsObservedAt } = yield* jobs.attendanceDetail(raid.id);
  const attended: (typeof AttendanceEntry.Type)[] = [];
  const notAttended: (typeof AttendanceEntry.Type)[] = [];
  let attendedWithoutConfirmedSignup = 0;

  for (const row of rows) {
    const entry = {
      ...formatNames(jobs.names(row.displayName, row.characterName)),
      level: level(row.characterId),
      status: row.status,
      minutes: row.minutes,
      signup: row.signup ?? "none",
      source: row.source,
    };

    if (ATTENDED.has(row.status)) {
      attended.push(entry);

      if (row.signup !== "in" && row.signup !== "late") attendedWithoutConfirmedSignup += 1;
    } else {
      notAttended.push(entry);
    }
  }

  const unreadable = (counts?.recorded ?? rows.length) - rows.length;
  const over = Date.parse(raid.ends_at) <= Date.parse(now);

  const gaps = [
    ...rows.length === 0 ? ["No attendance is recorded for this raid. That does not show that nobody came."] : [],
    ...over ? [] : ["The raid is not over yet, so the record can still change."],
    ...unreadable > 0 ? [`${unreadable} recorded row${unreadable === 1 ? " has" : "s have"} a status this tool cannot read, so the list is short.`] : [],
    ...unrecorded.length > 0 ? [`${unrecorded.length} confirmed signup${unrecorded.length === 1 ? " has" : "s have"} no attendance row.`] : [],
  ];

  const otherRaidsThatDay: (typeof OtherRaid.Type)[] = [];

  if (args.date !== undefined) {
    for (const item of started) {
      if (item.id !== raid.id) otherRaidsThatDay.push(otherRaid(jobs, item));
    }
  }

  return {
    raid: { id: raid.id, label: jobs.label(raid), startsAt: raid.starts_at, optional: raid.is_optional === 1 },
    attendedCount: attended.length,
    attended,
    notAttended,
    confirmedNoRecord: unrecorded.map(row => ({
      ...formatNames(jobs.names(row.displayName, row.characterName)),
      class: row.class,
      spec: row.spec,
      role: row.role,
      level: level(row.characterId),
      signup: row.signup,
    })),
    attendedWithoutConfirmedSignup,
    confirmedSignups: counts?.confirmed ?? 0,
    otherRaidsThatDay,
    levelsObservedAt,
    complete: gaps.length === 0,
    gaps,
    linkedLog: (counts?.logged ?? 0) > 0,
    basis: "Official attendance only. Missing marks are unknown.",
  };
}));

const raidCheckContract = officerContract({
  name: "raid_check",
  description: "Read the raid check for officers, like /officer raid check. It lists seats, available raiders, standby and away members, mains without a spec and unread assignments. raid defaults to the next raid. Read only. Officers and the GM only.",
  input: RaidOnlyInput,
  output: RaidCheckOutput,
  invalid: INVALID_RAID_ONLY,
});

export const raidCheckAction = implement(raidCheckContract, args => Effect.gen(function*() {
  const jobs = yield* RaidOfficerReads;

  yield* requireOfficer(jobs);
  const raid = yield* requireRaid(jobs, args.raid, "next");

  return { raid: raid.id, report: yield* jobs.checkReport(raid.id) };
}));

const assignBossDutyContract = officerContract({
  name: "assign_boss_duty",
  description: "Give a member a duty for a boss, like /officer raid assign. Give boss, the member's Discord id and the duty text. The member must be signed up and the boss plan posted. Raid Lead or GM only.",
  input: AssignBossDutyInput,
  output: AssignBossDutyOutput,
  invalid: INVALID_ASSIGN_BOSS_DUTY,
});

export const assignBossDutyAction = implement(assignBossDutyContract, args => Effect.gen(function*() {
  const jobs = yield* RaidOfficerWrites;

  yield* requireOfficer(jobs);
  const raid = yield* requireRaid(jobs, args.raid, "next");

  if (!jobs.assignmentsReady()) return yield* fail("Assignments are not set up. Nothing was changed.");

  yield* requireRaidLead(jobs, ASSIGN_DUTY_DENIED);
  const plan = yield* jobs.bossPlan(raid.id, args.boss);

  if (plan === null || plan.threadId === null) return yield* fail("No plan is posted yet for that boss. Nothing was changed.");
  const { callKey } = yield* RaidOfficerCall;
  const key = yield* callKey();
  const jobId = `preparation-assignment-${key}`;

  const outcome = yield* jobs.assign({
    raid: raid.id,
    boss: plan.boss,
    member: args.memberId,
    duty: args.duty,
    threadId: plan.threadId,
    interactionId: `agent-${key}`,
    jobId,
  });

  if (outcome === "duplicate") return { outcome: "unchanged" as const, message: "This assignment was saved already. Nothing new was changed." };

  if (outcome !== "ok") return yield* fail(assignRefusal(outcome));
  yield* jobs.queueAssignment({ jobId, raid: raid.id, boss: plan.boss, member: args.memberId });

  return {
    outcome: "saved" as const,
    raid: raidRef(jobs, raid),
    boss: plan.boss,
    message: "Saved. The boss thread and the member's notice update soon.",
  };
}));

const setClassSeatsContract = officerContract({
  name: "set_class_seats",
  description: "Set the classes the guild takes for a raid role, like /officer raid seats. Give role (tank, healer, melee, ranged) and the class names. It replaces that role's list. Officers and the GM only.",
  input: SetClassSeatsInput,
  output: SetClassSeatsOutput,
  invalid: INVALID_SET_CLASS_SEATS,
});

export const setClassSeatsAction = implement(setClassSeatsContract, args => Effect.gen(function*() {
  const classes = parseClassOption(args.classes.join(","));

  if (classes === null) return yield* fail("Give one or more of: Warrior, Paladin, Hunter, Rogue, Priest, Shaman, Mage, Warlock, Druid. Nothing was changed.");
  const jobs = yield* RaidOfficerWrites;

  yield* requireOfficer(jobs, "Only officers and the GM can change the classes we take. Nothing was changed.");
  const { row, takes } = yield* jobs.saveSeatClasses(args.role, classes);

  return { outcome: "saved" as const, row, takes };
}));

const setRaidGroupsContract = officerContract({
  name: "set_raid_groups",
  description: "Save or clear the planned raid group (1 to 8, or null to clear) of confirmed sign-ups, like the planning in the addon's Groups, Planned tab. Give assignments of memberId and group, and an optional raid id (default the next raid). Members must be confirmed (in or late) for that raid; others are listed as skipped. The layout reaches the addon on its next sync; this moves nobody in the game. Raid Lead or GM only.",
  input: SetRaidGroupsInput,
  output: SetRaidGroupsOutput,
  invalid: INVALID_SET_RAID_GROUPS,
});

export const setRaidGroupsAction = implement(setRaidGroupsContract, args => Effect.gen(function*() {
  const jobs = yield* RaidOfficerWrites;

  yield* requireOfficer(jobs);
  const raid = yield* requireRaid(jobs, args.raid, "next", { activeOnly: true });

  yield* requireRaidLead(jobs, "Only the Raid Lead or the GM can plan raid groups. Nothing was changed.");
  const ids = yield* jobs.confirmedMembers(raid.id, args.assignments.map(entry => entry.memberId));
  const valid: SignupGroup[] = [];
  const skipped: string[] = [];

  for (const entry of args.assignments) {
    if (ids.has(entry.memberId)) valid.push(entry);
    else skipped.push(entry.memberId);
  }

  const saved = yield* jobs.saveGroups(raid.id, valid);

  if (saved.outcome === "overflow") {
    return yield* fail(`Group ${saved.group} would have ${saved.count} players. A group holds ${saved.limit}. Nothing changed.`);
  }

  if (saved.outcome === "stale") {
    return yield* fail("A selected player's sign-up or the raid changed before saving. Read the latest roster and try again. Nothing changed.");
  }

  const updated = saved.updated;
  const outcome = saved.outcome;

  return {
    outcome,
    raid: raidRef(jobs, raid),
    updated,
    skipped,
    message: `Updated ${updated} sign-up${updated === 1 ? "" : "s"}${skipped.length === 0 ? "" : `; ${skipped.length} not confirmed for this raid, so skipped`}. The layout reaches the addon (Groups, Planned) on its next sync.`,
  };
}));

const draftRaidContract = defineAgentContract({
  name: "draft_raid",
  description: "Start a draft for a raid, for review. Nothing is published by it. Give action and an optional raid id. Action roster drafts the roster, like /officer raid roster: a proposal is posted in #chief-of-staff with Swap and Confirm buttons, and any serving officer or GM can swap seats and press Confirm. For a supplied roster, pass raid ID and seats [{character: full game name, seat?: main or reserve, role?: tank, healer, melee or ranged}]. Use role to assign a different role for this raid only. Omit it to use the character’s usual role. Draft exactly that list for each requested raid. To fix the saved proposal, read pendingProposal in raid_roster, then pass raid and edit {proposal: its id, change: role or add_reserve, character: full name, role}. role changes the role of one seated character for this raid. add_reserve seats one more character as a reserve, with the character's usual role unless role is given. Every other seat stays, and an officer must press Confirm on the new card. Never substitute crew or put names in notes. Resolve unclear names first. Without a list, official raids default to the active crew. Optional raids use signups. Confirm schedules one card in #official-raids 48 hours before the raid. Late confirmation posts it immediately. Use the raid id from raid_schedule for a held raid. With no id, the next visible raid is used. Only officers and the GM can do this. Action plan starts the assistant's raid plan draft for the Raid Lead to review, like /officer raid plan: it appears in #raid-leadership and nothing is published until it is approved; raid defaults to the next raid; officers and the GM only.",
  input: DraftRaidInput,
  output: DraftRaidOutput,
  parameters: orderParameters(effectParameters(DraftRaidParameters, strictFields)),
  chat: { arguments: "required", invalid: draftRaidInvalidMessage } as const satisfies Chat,
  decodeOptions: strictFields,
  failure: Refusal,
  annotations: { readOnly: false },
});

export const draftRaidAction = implement(draftRaidContract, args => Effect.gen(function*() {
  const jobs = yield* RaidOfficerDrafts;

  yield* requireOfficer(jobs);

  return yield* Match.value(args).pipe(
    Match.discriminatorsExhaustive("action")({
      roster: current => Effect.gen(function*() {
        if (!jobs.rosterReady()) return yield* fail("The officers channel is not set up. Nothing was posted.");
        const raid = yield* requireRaid(jobs, current.raid, "next");
        const wrongRaid = yield* jobs.wrongProposalRaid(raid.id);

        if (wrongRaid !== null) return yield* Effect.fail(wrongRaid);

        if (current.raid === undefined && (yield* jobs.startsTogether(raid))) {
          return yield* fail("Several raids start then. Match the raid name and size in raid_schedule or ask which raid. Give its ID. Nothing changed.");
        }

        const { now } = yield* RequestTime;
        const localDate = Temporal.Instant.from(raid.starts_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();
        const { callKey } = yield* RaidOfficerCall;
        const key = (yield* callKey()).slice(0, 12);

        const proposalInput = {
          proposalId: `rp${raid.id}${key}`,
          raidId: raid.id,
          localDate,
          now,
          expiresAt: new Date(Date.parse(now) + ROSTER_PROPOSAL_MINUTES * 60_000).toISOString(),
        };

        let editing: RaidRosterProposal | undefined;

        let seats: readonly NamedSeatInput[] | undefined = current.seats?.map(({ character, seat = "main", role }) => (
          role === undefined ? { character, seat } : { character, seat, role }
        ));

        if (current.edit !== undefined) {
          if ((yield* jobs.viewer()) === "") return yield* fail("Edit proposals in an officer channel or a private message. Nothing changed.");
          const pending = yield* jobs.pendingProposal(raid);
          const retry = pending?.id === proposalInput.proposalId;

          if (pending === null || (!retry && pending.id !== current.edit.proposal)) {
            return yield* fail("That is not the current proposal for this raid, or it ran out. Read raid_roster for the pending proposal, then edit it. Nothing was changed.");
          }

          const edited = jobs.editedSeats(pending, current.edit, retry);

          if ("error" in edited) return yield* fail(edited.error);
          editing = pending;
          seats = edited.seats;
        }

        const buildInput: BuildRosterInput = seats === undefined
          ? proposalInput
          : editing === undefined
            ? { ...proposalInput, seats }
            : { ...proposalInput, seats, editing };

        const built = yield* jobs.buildRoster(buildInput);

        if (built.kind === "invalid") return yield* fail(built.reason ?? "The roster proposal could not be saved. Nothing was posted.");

        if (built.kind !== "created" && built.kind !== "existing") return yield* fail(ROSTER_REFUSALS[built.kind]);
        const card = yield* jobs.proposalCard(built.proposal, raid);

        if (card === null) return yield* fail("The roster changed. Ask for the latest proposal.");
        yield* jobs.post({ jobId: `raid-command:${card.key}`, channel: "roster", payload: card.payload });

        return {
          outcome: "drafted" as const,
          raid: raidRef(jobs, raid),
          proposal: card.lines,
          message: "The proposal is queued for #chief-of-staff. Review the list there. Only an officer or the GM can press Confirm. The proposed changes take effect only after confirmation.",
        };
      }),
      plan: current => Effect.gen(function*() {
        const raid = yield* requireRaid(jobs, current.raid, "next", { activeOnly: true });

        if (!jobs.planDraftReady()) return yield* fail("Plan drafts are not set up. Nothing was changed.");
        const { callKey } = yield* RaidOfficerCall;
        const id = `a-${yield* callKey()}`;
        const existing = yield* jobs.planDraftState(id);

        if (existing !== null) {
          return { outcome: "unchanged" as const, state: existing, message: "This draft was started already. Nothing new was queued." };
        }

        const queued = yield* jobs.startPlanDraft(id, raid.id);

        return {
          outcome: "started" as const,
          raid: raidRef(jobs, raid),
          message: queued
            ? "The assistant is drafting the plan. Check it in #raid-leadership before it goes out."
            : "The plan draft is saved and the bot will pick it up soon. Check #raid-leadership.",
        };
      }),
    }),
  );
}));
