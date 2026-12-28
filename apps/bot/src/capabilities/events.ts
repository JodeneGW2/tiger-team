import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { RequestTime, whenApproved, type Operation, type Operations } from "./contract.ts";
import { type Cancelled, type Refusal, type JoinRefusal, type Changed, type Created, type EventJoined, type Joined, type Listing, type RunView } from "./events-contracts.ts";
import type { CancelInput, CancelRunInput, CreateInput, DeleteInput, EditInput, JoinInput, ListInput, RescheduleInput, SeriesInput } from "./events-inputs.ts";
import { cancelRaidById, finishEventRaidCancel, isOfficialRaid, OFFICIAL_RAID_PAST, OFFICIAL_RAID_REASON_REQUIRED, RaidCancel } from "./raid-cancel.ts";
import { OFFICERS_ONLY } from "./raid-common.ts";
import { joinRaid, type RaidSignup, type ValidRaidJoin } from "./signups.ts";

export interface RunMember {
  readonly memberId: string;
  readonly displayName: string;
  readonly roles: readonly string[];
  readonly canManage: boolean;
  readonly canManageRosters?: boolean;
  readonly isOwner: boolean;
}

export interface RunSnapshot {
  readonly id: string;
  readonly version: number;
  readonly kind: RunView["kind"];
  readonly title: string;
  readonly status: RunView["status"];
  readonly startsAt: string;
  readonly endsAt: string;
  readonly timeZone: string;
  readonly channelId: string;
  readonly creatorId: string;
  readonly organizerName?: string | null;
  readonly unofficial?: boolean;
  readonly optional?: boolean;
  readonly publishAt: string | null;
  readonly cardPosted?: boolean;
  readonly seriesId?: string;
  readonly capacity: number | null;
  readonly description: string;
  readonly options: readonly { readonly id: string; readonly label: string; readonly capacity: number | null }[];
  readonly attendees: readonly { readonly memberId: string; readonly optionId: string; readonly status: "confirmed" | "waiting"; readonly joinedAt: string }[];
}

export interface Run {
  readonly event: RunSnapshot;
  readonly held: boolean;
  readonly signupOpen: boolean;
}

export const CallerRefusalReason = Schema.Literals(["unavailable", "membership"]);

export class CallerRefused extends Schema.TaggedError<CallerRefused>()("CallerRefused", {
  reason: CallerRefusalReason,
  message: Schema.NullOr(Schema.String),
}) {}

export class ChangeRefused extends Schema.TaggedError<ChangeRefused>()("ChangeRefused", { message: Schema.String, status: Schema.Finite }) {}

export class RunCaller extends Context.Service<RunCaller, { readonly actor: Operation<RunMember, CallerRefused> }>()("tiger/events/RunCaller") {}

export type RunPeriod = NonNullable<ListInput["period"]>;

export class RunBoard extends Context.Service<RunBoard, {
  readonly page: (request: { readonly actor: RunMember; readonly period: RunPeriod; readonly at: string }) => Operation<{ readonly runs: readonly Run[]; readonly more: boolean }>;
  readonly memberChannel: Operation<boolean>;
}>()("tiger/events/RunBoard") {}

export interface Rules {
  readonly discordTime: (instant: string, style: "F" | "t") => string;
  readonly zoneTime: (instant: string, timeZone: string) => string;
  readonly memberRun: (event: { readonly kind: RunSnapshot["kind"]; readonly unofficial?: boolean }) => boolean;
}

export class RunRules extends Context.Service<RunRules, Rules>()("tiger/events/RunRules") {}

export interface RunTarget {
  readonly actor: RunMember;
  readonly eventId: string;
  readonly version: number;
  readonly now: string;
}

export interface RunMove {
  readonly date: string;
  readonly time: string;
  readonly timeZone?: string | undefined;
  readonly durationMinutes?: number | undefined;
}

export interface RunDetails {
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly capacity?: number | null | undefined;
  readonly roles?: readonly { readonly label: string; readonly capacity: number | null }[] | undefined;
  readonly raid?: { readonly size?: number | undefined; readonly roles?: RolePlaces | undefined } | undefined;
  readonly postAt?: { readonly date?: string | undefined; readonly time?: string | undefined } | null | undefined;
  readonly kind?: "dungeon" | "battleground" | "raid" | "event" | undefined;
  readonly official?: boolean | undefined;
  readonly optional?: boolean | undefined;
}

export interface RunDraft {
  readonly kind: "dungeon" | "battleground" | "raid" | "event";
  readonly title: string;
  readonly description?: string | undefined;
  readonly date: string;
  readonly time: string;
  readonly timeZone?: string | undefined;
  readonly durationMinutes?: number | undefined;
  readonly capacity?: number | null | undefined;
  readonly reminder?: boolean | undefined;
  readonly postAt?: { readonly date: string; readonly time: string } | undefined;
  readonly raid?: { readonly size: number; readonly roles?: RolePlaces | undefined; readonly repeat?: { readonly until: string | null } | null | undefined; readonly official?: boolean | undefined; readonly optional?: boolean | undefined } | undefined;
  readonly general?: { readonly channel?: string | undefined; readonly options?: readonly { readonly label: string; readonly capacity?: number | null | undefined }[] | undefined; readonly thread?: boolean | undefined } | undefined;
}

export interface RolePlaces {
  readonly tank: number;
  readonly healer: number;
  readonly dps: number;
}

export interface RunJoin {
  readonly actor: RunMember;
  readonly run: Run;
  readonly outcome: EventJoined["outcome"];
  readonly signup: EventJoined["signup"];
}

export class RunChanges extends Context.Service<RunChanges, {
  readonly reschedule: (job: RunTarget & { readonly move: RunMove }) => Operation<Run, ChangeRefused>;
  readonly edit: (job: RunTarget & { readonly details: RunDetails }) => Operation<Run, ChangeRefused>;
  readonly cancel: (job: RunTarget) => Operation<Run, ChangeRefused>;
  readonly cancelSeries: (job: Omit<RunTarget, "version">) => Operation<Run, ChangeRefused>;
  readonly publish: (job: RunTarget) => Operation<Run, ChangeRefused>;
  readonly remove: (job: RunTarget) => Operation<Run, ChangeRefused>;
  readonly join: (job: { readonly eventId: string; readonly choice: string | null | undefined; readonly now: string; readonly callId: string | undefined }) => Operation<RunJoin, ChangeRefused>;
  readonly create: (job: { readonly actor: RunMember; readonly draft: RunDraft; readonly key: string; readonly now: string }) => Operation<Run, ChangeRefused>;
}>()("tiger/events/RunChanges") {}

export class RunRequest extends Context.Service<RunRequest, {
  readonly requestId: string;
  readonly callId?: string | undefined;
  readonly optionalRaidsChannelId: string | undefined;
}>()("tiger/events/RunRequest") {}

export type RunServices = RunCaller | RunBoard | RunRules | RunChanges | RaidCancel | RaidSignup | RunRequest | RequestTime;

const UNAVAILABLE = "Events are not available here.";

const UNCHANGED = " Nothing was changed.";

const UNCREATED = " Nothing was created.";

const STALE_READ = `The run changed after your read. Read guild_runs again and check before one more try.${UNCHANGED}`;

export const JOIN_RUN_INVALID = "Give the eventId from guild_runs with either option (the role to join) or withdraw true, not both, or give the raid id from raid_schedule with state in or out (and optional characterId for in), without mixing the two forms.";

export const JOIN_RUN_INVALID_MESSAGE = `${JOIN_RUN_INVALID}${UNCHANGED}`;

export const CANCEL_RUN_INVALID_MESSAGE = `Give eventId and version from guild_runs (plus reason for an official raid), or raid from raid_schedule and reason, without mixing the two forms.${UNCHANGED}`;

const refuse = (error: string) => Effect.fail<Refusal>({ error });

const refuseChange = (message: string, status: number) => Effect.fail(new ChangeRefused({ message, status }));

const member = (suffix: string) => Effect.gen(function*() {
  const caller = yield* RunCaller;

  return yield* caller.actor.pipe(Effect.catchTag("CallerRefused", refused => refuse(`${refused.message ?? UNAVAILABLE}${suffix}`)));
});

function rolePlaces(roles: EditInput["raidRoles"]): RolePlaces | undefined {
  return roles === undefined ? undefined : { tank: roles.tanks, healer: roles.healers, dps: roles.dps };
}

function postTime(date: string | undefined, time: string | undefined): { readonly postAt: { readonly date: string; readonly time: string } | undefined } | { readonly error: string } {
  if (date === undefined && time === undefined) return { postAt: undefined };

  if (date === undefined || time === undefined) return { error: "Give postDate and postTime together: a local date (YYYY-MM-DD) and a 24-hour time (HH:MM)." };

  return { postAt: { date, time } };
}

export function runView(rules: Rules, { event, held, signupOpen }: Run, actor: RunMember, now: string): RunView {
  const confirmed = event.attendees.filter(attendee => attendee.status === "confirmed").length;
  const yours = event.attendees.find(attendee => attendee.memberId === actor.memberId);
  const own = actor.canManage || rules.memberRun(event) && event.creatorId === actor.memberId;

  return {
    eventId: event.id, version: event.version, kind: event.kind, title: event.title, status: event.status,
    startsAt: event.startsAt, endsAt: event.endsAt, timeZone: event.timeZone,
    organizerTime: rules.zoneTime(event.startsAt, event.timeZone), discordStart: rules.discordTime(event.startsAt, "F"), discordEnd: rules.discordTime(event.endsAt, "t"),
    organizer: event.organizerName === null ? "unknown" : event.creatorId === actor.memberId ? "you" : `<@${event.creatorId}>`,
    canReschedule: event.status !== "cancelled" && Date.parse(event.startsAt) > Date.parse(now) && own,
    canCancel: event.status !== "cancelled" && Date.parse(event.endsAt) > Date.parse(now) && own,
    canDelete: event.status === "cancelled" && event.kind !== "general" && own,
    canPublish: event.status === "draft" && actor.canManage,
    signupsOpen: signupOpen,
    held,
    postsAt: event.publishAt === null ? null : { discordTime: rules.discordTime(event.publishAt, "F"), organizerTime: rules.zoneTime(event.publishAt, event.timeZone), posted: event.cardPosted === true },
    yourSignup: yours === undefined ? null : { role: event.options.find(option => option.id === yours.optionId)?.label ?? yours.optionId, status: yours.status },
    repeatsWeekly: event.seriesId !== undefined,
    official: event.kind === "raid" ? !event.unofficial : null,
    optional: event.kind === "raid" ? event.optional === true : null,
    groupLimit: event.capacity, roles: event.options.map(option => ({ label: option.label, capacity: event.unofficial ? null : option.capacity })), notes: event.description,
    confirmed, waiting: event.attendees.length - confirmed,
  };
}

export const guildRuns = (query: ListInput): Operation<Listing, Refusal, Operations | RunCaller | RunBoard | RunRules | RequestTime> => Effect.gen(function*() {
  const actor = yield* member("");
  const { now } = yield* RequestTime;
  const board = yield* RunBoard;
  const rules = yield* RunRules;
  const period = query.period ?? "upcoming";
  const memberChannel = actor.canManage && (yield* board.memberChannel);

  if (memberChannel && (period === "drafts" || period === "scheduled")) return yield* refuse("Drafts and held events show only in the officers channel or in a DM with me.");
  const page = yield* board.page({ actor, period, at: now });
  const shown = memberChannel ? page.runs.filter(run => !run.held && run.event.status !== "draft") : page.runs;

  return { runs: shown.map(run => runView(rules, run, actor, now)), more: page.more };
});

function stale({ message, status }: { readonly message: string; readonly status: number }) {
  return status === 409 && /^(?:This event|The run) changed/u.test(message);
}

function mapChangeRefusal(refused: { readonly message: string; readonly status: number }) {
  return refuse(stale(refused) ? STALE_READ : `${refused.message}${UNCHANGED}`);
}

function changed(outcome: Changed["outcome"], act: (actor: RunMember, now: string) => Operation<Run, ChangeRefused, Operations | RunChanges>): Operation<Changed, Refusal, Operations | RunCaller | RunChanges | RunRules | RequestTime> {
  return Effect.gen(function*() {
    const actor = yield* member(UNCHANGED);
    const { now } = yield* RequestTime;
    const rules = yield* RunRules;
    const run = yield* act(actor, now).pipe(Effect.catchTag("ChangeRefused", mapChangeRefusal));

    return { outcome, run: runView(rules, run, actor, now) };
  });
}

export const rescheduleRun = ({ eventId, version, ...move }: RescheduleInput) => changed("rescheduled", (actor, now) => RunChanges.pipe(Effect.flatMap(jobs => jobs.reschedule({ actor, eventId, version, move, now }))));

export function toRunDetails(input: EditInput): RunDetails {
  const { title, roles, notes, groupLimit, raidSize, raidRoles, postDate, postTime, postNow, kind, official, optional } = input;
  const postAt = postNow === true ? null : postDate === undefined && postTime === undefined ? undefined : { date: postDate, time: postTime };
  const raid = raidSize === undefined && raidRoles === undefined ? undefined : { size: raidSize, roles: rolePlaces(raidRoles) };

  return { title, description: notes, capacity: groupLimit, roles, raid, postAt, kind, official, optional };
}

export const editRun = (input: EditInput) => changed("edited", (actor, now) => {
  const { eventId, version, postNow, postDate, postTime } = input;

  if (postNow === true && (postDate !== undefined || postTime !== undefined)) return refuseChange("Give postNow, or a post date and time, not both.", 400);
  const details = toRunDetails(input);

  if (Object.values(details).every(value => value === undefined)) return refuseChange("Say what to change: the title, notes, group limit, roles, kind, raid size, raid role places or post time.", 400);

  return RunChanges.pipe(Effect.flatMap(jobs => jobs.edit({ actor, eventId, version, details, now })));
});

export const cancelRun = (input: CancelRunInput): Operation<Cancelled, Refusal, Operations | RunCaller | RunChanges | RaidCancel | RunRules | RequestTime> => {
  if (!("eventId" in input)) {
    return Effect.gen(function*() {
      const { now } = yield* RequestTime;

      return yield* cancelRaidById(input, now);
    });
  }

  return Effect.gen(function*() {
    const actor = yield* member(UNCHANGED);
    const { now } = yield* RequestTime;
    const rules = yield* RunRules;
    const changes = yield* RunChanges;
    const raidCancel = yield* RaidCancel;
    const inspected = yield* raidCancel.inspectEvent({ actor, eventId: input.eventId });

    if (inspected.kind === "refused") return yield* mapChangeRefusal(inspected);

    if (inspected.kind === "non_official") {
      const run = yield* changes.cancel({ actor, eventId: input.eventId, version: input.version, now }).pipe(Effect.catchTag("ChangeRefused", mapChangeRefusal));

      if (isOfficialRaid(run.event)) return yield* refuse(STALE_READ);

      return { outcome: "cancelled", run: runView(rules, run, actor, now) };
    }

    if (inspected.status !== "cancelled" && inspected.version !== input.version) return yield* refuse(STALE_READ);

    if (input.reason === undefined) return yield* refuse(OFFICIAL_RAID_REASON_REQUIRED);

    if (inspected.status !== "cancelled" && Date.parse(inspected.startsAt) <= Date.parse(now)) return yield* refuse(OFFICIAL_RAID_PAST);

    if (!(yield* raidCancel.isServingOfficer())) return yield* refuse(OFFICERS_ONLY.error);
    const run = yield* changes.cancel({ actor, eventId: input.eventId, version: input.version, now }).pipe(Effect.catchTag("ChangeRefused", mapChangeRefusal));
    const view = runView(rules, run, actor, now);

    if (!isOfficialRaid(run.event)) return { outcome: "cancelled", run: view };
    const record = yield* raidCancel.recordEventCancel({ eventId: input.eventId, reason: input.reason, now });
    const finished = yield* finishEventRaidCancel(record, inspected.held, input.reason, now);

    return finished.outcome === "unchanged"
      ? { outcome: "unchanged", run: view, message: finished.message }
      : { outcome: "cancelled", run: view, raid: finished.raid, noticeQueued: finished.noticeQueued, message: finished.message };
  });
};

export const cancelRaidSeries = ({ eventId }: SeriesInput) => changed("series_cancelled", (actor, now) => RunChanges.pipe(Effect.flatMap(jobs => jobs.cancelSeries({ actor, eventId, now }))));

export const publishRun = ({ eventId, version }: CancelInput) => changed("published", (actor, now) => RunChanges.pipe(Effect.flatMap(jobs => jobs.publish({ actor, eventId, version, now }))));

export const deleteRun = ({ eventId, version, confirm }: DeleteInput) => changed("deleted", (actor, now) => whenApproved(confirm, { actor, eventId, version, now }, {
  proposed: () => refuseChange("Ask the member to confirm the deletion first: it cannot be undone. Then call again with confirm true.", 400),
  approved: deletion => RunChanges.pipe(Effect.flatMap(jobs => jobs.remove(deletion))),
}));

export const joinRun = (input: JoinInput): Operation<Joined, JoinRefusal, Operations | RunChanges | RaidSignup | RunRequest | RunRules | RequestTime> => {
  if (!("eventId" in input)) {
    if (input.state === "out" && input.characterId !== undefined) return refuse("A withdrawal needs no character. Nothing was changed.");
    const choice: ValidRaidJoin = input.state === "out" ? { raid: input.raid, state: "out" } : input;

    return Effect.gen(function*() {
      const { now } = yield* RequestTime;
      const { callId } = yield* RunRequest;

      return yield* joinRaid(choice, now, callId);
    });
  }

  return Effect.gen(function*() {
    const { now } = yield* RequestTime;
    const { callId } = yield* RunRequest;
    const jobs = yield* RunChanges;
    const rules = yield* RunRules;
    const { actor, run, outcome, signup } = yield* jobs.join({ eventId: input.eventId, choice: input.withdraw === true ? null : input.option, now, callId }).pipe(Effect.catchTag("ChangeRefused", refused => refuse(`${refused.message}${UNCHANGED}`)));

    const message = outcome === "withdrawn" ? "Saved. The caller is off this run."
      : signup === null ? "The caller had no signup. Nothing was changed."
        : `${Match.value(outcome).pipe(
          Match.when("unchanged", () => "Nothing was changed. The caller was signed up already"),
          Match.when("waiting", () => "Saved. The caller is on the waiting list"),
          Match.orElse(() => "Saved. The caller is in the group"),
        )} as ${signup.role}.`;

    return { outcome, signup, message, run: runView(rules, run, actor, now) };
  });
};

export const createRun = (parsed: CreateInput): Operation<Created, Refusal, Operations | RunCaller | RunChanges | RunRequest | RunRules | RequestTime> => Effect.gen(function*() {
  const actor = yield* member(UNCREATED);
  const { now } = yield* RequestTime;
  const { notes, groupLimit, raidSize: size, raidRoles: places, official, optional, repeatWeekly, repeatUntil, channel, signupOptions: options, thread, postDate, postTime: postClock, ...rest } = parsed;
  const post = postTime(postDate, postClock);

  if ("error" in post) return yield* refuse(`${post.error}${UNCREATED}`);

  if (rest.kind !== "battleground" && rest.kind !== "event" && groupLimit !== undefined) return yield* refuse(`Only a battleground run or a guild event takes groupLimit. A dungeon run has five places, and a raid takes raidSize.${UNCREATED}`);

  if (rest.kind !== "event" && (channel !== undefined || options !== undefined || thread !== undefined)) return yield* refuse(`Only a guild event (kind event) takes channel, signupOptions and thread.${UNCREATED}`);

  if (rest.kind === "raid" ? size === undefined : size !== undefined || places !== undefined || official !== undefined || optional !== undefined || repeatWeekly !== undefined || repeatUntil !== undefined) return yield* refuse(`A raid needs raidSize (10 to 40). Only a raid takes raidSize, raidRoles, official, optional, repeatWeekly and repeatUntil.${UNCREATED}`);

  if (repeatUntil !== undefined && repeatWeekly !== true) return yield* refuse(`repeatUntil needs repeatWeekly true.${UNCREATED}`);
  const raid = size === undefined ? undefined : { size, roles: rolePlaces(places), repeat: repeatWeekly === true ? { until: repeatUntil ?? null } : null, official, optional };
  const draft: RunDraft = { ...rest, description: notes, capacity: groupLimit, postAt: post.postAt ?? undefined, raid, general: rest.kind === "event" ? { channel, options, thread } : undefined };
  const { requestId, optionalRaidsChannelId } = yield* RunRequest;
  const jobs = yield* RunChanges;
  const rules = yield* RunRules;
  const run = yield* jobs.create({ actor, draft, key: `chat:${requestId}:${JSON.stringify(draft)}`, now }).pipe(Effect.catchTag("ChangeRefused", refused => refuse(`${refused.message}${UNCREATED}`)));

  const { event } = run;

  return { outcome: "created", where: Match.value(draft.kind).pipe(
    Match.when("raid", () => event.channelId === optionalRaidsChannelId ? "#optional-raids" : event.unofficial === true ? "#lfg" : "#official-raids"),
    Match.when("event", () => `<#${event.channelId}>`),
    Match.orElse(() => "#lfg"),
  ), run: runView(rules, run, actor, now) };
});
