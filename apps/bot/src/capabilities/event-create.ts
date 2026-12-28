import { EventRefusalStatus, OwnerRefusalStatus, ownerReasons } from "./event-refusal.ts";
import { positiveInt } from "@tiger/core/schema";
import { Snowflake } from "./discord-id.ts";
import { EventId, EventKind, EventStatus, isEventId } from "./events-inputs.ts";
import { Hex } from "effect/encoding";
import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RequestTime, defineContract, implement, strictFields } from "./contract.ts";
import { isMemberRun } from "./event-management.ts";
import type { RunMember } from "./events.ts";

const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const LOCAL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

const NON_BLANK_PATTERN = /\S/u;

const OFFICER_ONLY_MESSAGE = "Only a current officer can manage events.";

const RAID_OFFICER_ONLY_MESSAGE = "Only a current officer can manage raid events.";

const FUTURE_START_MESSAGE = "Choose a future start time.";

const CHANNEL_FORBIDDEN_MESSAGE = "You cannot use this event channel.";

const KEY_REUSED_MESSAGE = "This request key was already used. Reload the form.";

const EMPTY_OCCURRENCES_MESSAGE = "The event could not be created.";

const OWNER_LOOKUP_MESSAGE = "The event owner could not be reached. Try again.";

const PARTIAL_UNCONFIRMED_MESSAGE = "Only part of the repeating event was confirmed. Retry with the same request key.";

const PARTIAL_PAST_START_MESSAGE = "Only part of the repeating event was saved before its start time passed. The remaining occurrences were not created.";

const EVENT_CREATE_DESCRIPTION = "Create one event, repeating event set, or weekly raid series through its durable owner.";

const encoder = new TextEncoder();

export const EVENT_CREATE_SOURCES = ["website", "activity", "command", "addon", "chat"] as const;

export const EventCreateSource = Schema.Literals(EVENT_CREATE_SOURCES);

export type EventCreateSource = typeof EventCreateSource.Type;

export type EventCreateKind = typeof EventKind.Type;

export type EventCreateStatus = typeof EventStatus.Type;

export type EventCreateRunChannel = "official-raids" | "optional-raids" | "lfg";

export type EventCreateChannelPurpose = "organize" | "manage";

export interface EventCreateChannelConfig {
  readonly officialRaidsChannelId?: string | undefined;
  readonly optionalRaidsChannelId?: string | undefined;
}

export const EventCreateWeekly = Schema.Struct({
  until: Schema.NullOr(Schema.String.check(Schema.isPattern(LOCAL_DATE_PATTERN))),
});

export type EventCreateWeekly = typeof EventCreateWeekly.Type;

export const EventCreateInput = Schema.Struct({
  key: Schema.String.check(Schema.isMinLength(1), Schema.isPattern(NON_BLANK_PATTERN)),
  kind: EventKind,
  unofficial: Schema.Boolean,
  optional: Schema.Boolean,
  startsAt: Schema.String.check(Schema.isPattern(ISO_INSTANT_PATTERN)),
  channelId: Snowflake,
  weekly: Schema.NullOr(EventCreateWeekly),
});

export type EventCreateInput = typeof EventCreateInput.Type;

export const EventCreateRefusalReason = Schema.Literals([
  "invalid",
  "unauthorized",
  "not_allowed",
  "not_found",
  "conflict",
  "key_conflict",
  "gone",
]);

export type EventCreateRefusalReason = typeof EventCreateRefusalReason.Type;

export const EventCreateUnavailableReason = Schema.Literals([
  "binding",
  "membership",
  "channels",
  "settings",
  "owner_lookup",
]);

export type EventCreateUnavailableReason = typeof EventCreateUnavailableReason.Type;

export const EventCreateMode = Schema.Literals(["single", "repeat", "weekly"]);

export type EventCreateMode = typeof EventCreateMode.Type;

export const EventCreatePartialFailureKind = Schema.Literals([
  "refused",
  "unavailable_evidence",
  "unknown_commit",
  "lost_reply",
]);

export type EventCreatePartialFailureKind = typeof EventCreatePartialFailureKind.Type;

export const EventCreateOutput = Schema.Struct({
  outcome: Schema.Literal("created"),
  eventId: EventId,
  eventIds: Schema.Array(EventId).check(Schema.isMinLength(1)),
  seriesId: Schema.optionalKey(EventId),
  source: EventCreateSource,
  kind: EventKind,
  version: positiveInt,
  status: EventStatus,
});

export type EventCreateOutput = typeof EventCreateOutput.Type;

export const RefusedEventCreate = Schema.Struct({
  outcome: Schema.Literal("refused"),
  source: EventCreateSource,
  eventId: Schema.optionalKey(EventId),
  reason: EventCreateRefusalReason,
  status: EventRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceEventCreate = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  source: EventCreateSource,
  reason: EventCreateUnavailableReason,
  message: Schema.String,
});

export const PartialCommitEventCreate = Schema.Struct({
  outcome: Schema.Literal("partial_commit"),
  source: EventCreateSource,
  firstEventId: EventId,
  committedEventIds: Schema.Array(EventId).check(Schema.isMinLength(1)),
  totalCount: Schema.optionalKey(positiveInt),
  failedIndex: positiveInt,
  failedEventId: Schema.optionalKey(EventId),
  failureKind: EventCreatePartialFailureKind,
  refusalStatus: Schema.optionalKey(OwnerRefusalStatus),
  refusalReason: Schema.optionalKey(EventCreateRefusalReason),
  message: Schema.String,
});

export const UnknownCommitEventCreate = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  source: EventCreateSource,
  mode: EventCreateMode,
  eventId: Schema.optionalKey(EventId),
  seriesId: Schema.optionalKey(EventId),
  message: Schema.String,
});

export const LostReplyEventCreate = Schema.Struct({
  outcome: Schema.Literal("lost_reply"),
  source: EventCreateSource,
  mode: EventCreateMode,
  eventId: Schema.optionalKey(EventId),
  seriesId: Schema.optionalKey(EventId),
  message: Schema.String,
});

export const EventCreateFailure = Schema.Union([
  RefusedEventCreate,
  UnavailableEvidenceEventCreate,
  PartialCommitEventCreate,
  UnknownCommitEventCreate,
  LostReplyEventCreate,
]);

export type EventCreateFailure = typeof EventCreateFailure.Type;

export interface EventCreateSnapshot {
  readonly channelId: string;
  readonly id: string;
  readonly kind: EventCreateKind;
  readonly version: number;
  readonly status: EventCreateStatus;
  readonly creatorId: string;
  readonly seriesId?: string | undefined;
}

export interface EventCreateChannel {
  readonly id: string;
  readonly name: string;
}

export interface EventCreateAccessRequest {
  readonly source: EventCreateSource;
  readonly now: string;
}

export interface EventCreateChannelsRequest {
  readonly purpose: EventCreateChannelPurpose;
  readonly source: EventCreateSource;
  readonly now: string;
}

export interface EventCreateSettingsRequest {
  readonly channel: EventCreateChannel;
  readonly source: EventCreateSource;
  readonly now: string;
}

export interface EventCreateSeriesRequest {
  readonly actorId: string;
  readonly key: string;
  readonly seriesId: string;
  readonly firstEventId: string;
  readonly until: string | null;
  readonly now: string;
}

export type EventCreateOwnerResult =
  | { readonly event: EventCreateSnapshot }
  | { readonly error: string; readonly status: OwnerRefusalStatus };

export type EventCreatePeekResult =
  | EventCreateOwnerResult
  | null;

export type EventCreateSeriesPeekResult =
  | EventCreatePeekResult
  | { readonly pending: true; readonly message: string };

export class EventCreateDenied extends Schema.TaggedError<EventCreateDenied>()("EventCreateDenied", {
  status: EventRefusalStatus,
  reason: EventCreateRefusalReason,
  message: Schema.String,
}) {}

export class EventCreateEvidenceUnavailable extends Schema.TaggedError<EventCreateEvidenceUnavailable>()("EventCreateEvidenceUnavailable", {
  reason: EventCreateUnavailableReason,
  message: Schema.String,
}) {}

export const EventCreateCommitScope = Schema.Literals(["occurrence", "series"]);

export class EventCreateCommitUnknown extends Schema.TaggedError<EventCreateCommitUnknown>()("EventCreateCommitUnknown", {
  scope: EventCreateCommitScope,
  message: Schema.String,
}) {}

export class EventCreateReplyLost extends Schema.TaggedError<EventCreateReplyLost>()("EventCreateReplyLost", {
  scope: EventCreateCommitScope,
  message: Schema.String,
}) {}

export class EventCreatePartialCommit extends Schema.TaggedError<EventCreatePartialCommit>()("EventCreatePartialCommit", {
  committedEventIds: Schema.Array(EventId).check(Schema.isMinLength(1)),
  failedIndex: positiveInt,
  failedEventId: Schema.optionalKey(EventId),
  failureKind: EventCreatePartialFailureKind,
  message: Schema.String,
}) {}

export interface EventCreateRepeatRequest {
  readonly actorId: string;
  readonly key: string;
  readonly eventIds: readonly string[];
  readonly now: string;
}

export interface EventCreateRepeatConfirmRequest {
  readonly index: number;
  readonly eventId: string;
  readonly now: string;
}

export type EventCreateRepeatFinishRequest =
  | { readonly kind: "completed"; readonly now: string }
  | {
    readonly kind: "stopped";
    readonly committedCount: number;
    readonly failedIndex: number;
    readonly failureKind: EventCreatePartialFailureKind;
    readonly refusalStatus?: EventRefusalStatus | undefined;
    readonly refusalReason?: EventCreateRefusalReason | undefined;
    readonly now: string;
  };

export interface EventCreatePreparedOccurrence {
  readonly eventId?: string | undefined;
  readonly commit: (
    eventId: string,
    now: string,
  ) => Effect.Effect<
    EventCreateOwnerResult,
    EventCreateEvidenceUnavailable | EventCreateCommitUnknown | EventCreateReplyLost
  >;
  readonly peek?: ((
    eventId: string,
  ) => Effect.Effect<
    EventCreatePeekResult,
    EventCreateEvidenceUnavailable
  >) | undefined;
}

export interface EventCreateWriter {
  readonly prepareOccurrences: () => Effect.Effect<
    readonly EventCreatePreparedOccurrence[],
    EventCreateDenied | EventCreateEvidenceUnavailable
  >;
  readonly startRepeat?: ((
    request: EventCreateRepeatRequest,
  ) => Effect.Effect<
    void,
    EventCreateDenied | EventCreateEvidenceUnavailable
  >) | undefined;
  readonly confirmRepeat?: ((
    request: EventCreateRepeatConfirmRequest,
  ) => Effect.Effect<
    void,
    EventCreateDenied | EventCreateEvidenceUnavailable
  >) | undefined;
  readonly finishRepeat?: ((
    request: EventCreateRepeatFinishRequest,
  ) => Effect.Effect<void>) | undefined;
  readonly startSeries: (
    request: EventCreateSeriesRequest,
  ) => Effect.Effect<
    EventCreateOwnerResult,
    EventCreateEvidenceUnavailable | EventCreateCommitUnknown | EventCreateReplyLost | EventCreatePartialCommit
  >;
  readonly peekSeries?: ((
    request: EventCreateSeriesRequest,
  ) => Effect.Effect<
    EventCreateSeriesPeekResult,
    EventCreateEvidenceUnavailable
  >) | undefined;
}

export interface AuthorizedEventCreate {
  readonly actor: RunMember;
  readonly requireOwner: () => Effect.Effect<EventCreateWriter, EventCreateEvidenceUnavailable>;
  readonly loadChannels: (
    request: EventCreateChannelsRequest,
  ) => Effect.Effect<readonly EventCreateChannel[], EventCreateEvidenceUnavailable>;
  readonly checkSettings: (
    request: EventCreateSettingsRequest,
  ) => Effect.Effect<void, EventCreateDenied | EventCreateEvidenceUnavailable>;
}

export class EventCreateRequest extends Context.Service<EventCreateRequest, {
  readonly source: EventCreateSource;
  readonly requireOfficer: boolean;
  readonly channelConfig: EventCreateChannelConfig;
}>()("tiger/capabilities/EventCreateRequest") {}

export class EventCreateAccess extends Context.Service<EventCreateAccess, {
  readonly authorize: (
    request: EventCreateAccessRequest,
  ) => Effect.Effect<AuthorizedEventCreate, EventCreateDenied | EventCreateEvidenceUnavailable>;
}>()("tiger/capabilities/EventCreateAccess") {}

export const eventCreateContract = defineContract({
  name: "event_create",
  description: EVENT_CREATE_DESCRIPTION,
  input: EventCreateInput,
  decodeOptions: strictFields,
  output: EventCreateOutput,
  failure: EventCreateFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

async function shortSha256(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));

  return Hex.encode(bytes.subarray(0, 8));
}

export function eventCreateOccurrenceId(actorId: string, key: string, index: number): Promise<string> {
  if (!Number.isInteger(index) || index < 0) {
    return Promise.reject(new RangeError("Occurrence index must be a non-negative integer."));
  }

  return shortSha256(`event:${actorId}:${key}:${index}`);
}

export function eventCreateSeriesId(actorId: string, key: string): Promise<string> {
  return shortSha256(`event-series:${actorId}:${key}`);
}

export function eventCreateSeriesOccurrenceId(seriesId: string, index: number): Promise<string> {
  if (!Number.isInteger(index) || index < 0) {
    return Promise.reject(new RangeError("Series occurrence index must be a non-negative integer."));
  }

  return shortSha256(`event-series:${seriesId}:${index}`);
}

export function channelRefusalMessage(name: EventCreateRunChannel): string {
  return `A single #${name} channel with posting access is required.`;
}

export function resolveRaidChannelName(
  optionalRaidsChannelId: string | undefined,
  run: { readonly unofficial?: boolean | undefined; readonly optional?: boolean | undefined },
): EventCreateRunChannel {
  if (optionalRaidsChannelId === undefined) return run.unofficial === true ? "lfg" : "official-raids";

  return run.unofficial === true || run.optional === true ? "optional-raids" : "official-raids";
}

export function selectRunChannel(
  config: EventCreateChannelConfig,
  permitted: readonly EventCreateChannel[],
  name: EventCreateRunChannel = "lfg",
): string | null {
  const configured = Match.value(name).pipe(
    Match.when("official-raids", () => config.officialRaidsChannelId),
    Match.when("optional-raids", () => config.optionalRaidsChannelId),
    Match.orElse(() => undefined),
  );

  if (configured !== undefined) return permitted.some(channel => channel.id === configured) ? configured : null;
  const matches = permitted.filter(channel => channel.name === name || (name === "official-raids" && channel.name === "raid-signups"));

  return matches.length === 1 ? matches[0]?.id ?? null : null;
}

function ownerRefusalReason(status: OwnerRefusalStatus, message: string): EventCreateRefusalReason {
  if (status === 409 && message.startsWith("This request key was already used")) return "key_conflict";

  return ownerReasons[status];
}

function isCalendarDate(value: string): boolean {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const parsed = new Date(Date.UTC(year, month - 1, day));

  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function failRefused(
  source: EventCreateSource,
  status: EventRefusalStatus,
  reason: EventCreateRefusalReason,
  message: string,
  eventId?: string,
): Effect.Effect<never, EventCreateFailure> {
  return Effect.fail<EventCreateFailure>(eventId === undefined
    ? { outcome: "refused", source, reason, status, message }
    : { outcome: "refused", source, eventId, reason, status, message });
}

function failUnavailable(
  source: EventCreateSource,
  reason: EventCreateUnavailableReason,
  message: string,
): Effect.Effect<never, EventCreateFailure> {
  return Effect.fail<EventCreateFailure>({ outcome: "unavailable_evidence", source, reason, message });
}

function failPartial(
  source: EventCreateSource,
  firstEventId: string,
  committedEventIds: readonly string[],
  failedIndex: number,
  failureKind: EventCreatePartialFailureKind,
  message: string,
  options?: {
    readonly totalCount?: number | undefined;
    readonly failedEventId?: string | undefined;
    readonly refusalStatus?: OwnerRefusalStatus | undefined;
    readonly refusalReason?: EventCreateRefusalReason | undefined;
  },
): Effect.Effect<never, EventCreateFailure> {
  const base = { outcome: "partial_commit" as const, source, firstEventId, committedEventIds: [...committedEventIds], failedIndex, failureKind, message };
  const withTotal = options?.totalCount === undefined ? base : { ...base, totalCount: options.totalCount };
  const withFailedId = options?.failedEventId === undefined ? withTotal : { ...withTotal, failedEventId: options.failedEventId };

  return Effect.fail<EventCreateFailure>(options?.refusalStatus !== undefined && options.refusalReason !== undefined
    ? { ...withFailedId, refusalStatus: options.refusalStatus, refusalReason: options.refusalReason }
    : withFailedId);
}

function failAmbiguous(
  outcome: "unknown_commit" | "lost_reply",
  source: EventCreateSource,
  mode: EventCreateMode,
  message: string,
  ids: { readonly eventId?: string | undefined; readonly seriesId?: string | undefined },
): Effect.Effect<never, EventCreateFailure> {
  const withEvent = ids.eventId === undefined ? { source, mode, message } : { source, mode, eventId: ids.eventId, message };
  const fields = ids.seriesId === undefined ? withEvent : { ...withEvent, seriesId: ids.seriesId };

  return Effect.fail<EventCreateFailure>({ outcome, ...fields });
}

function resolveOccurrenceId(
  occurrence: EventCreatePreparedOccurrence,
  actorId: string,
  key: string,
  index: number,
): Effect.Effect<string> {
  if (occurrence.eventId !== undefined) {
    return isEventId(occurrence.eventId)
      ? Effect.succeed(occurrence.eventId)
      : Effect.die(new Error("Prepared occurrence supplied an invalid eventId."));
  }

  return Effect.promise(() => eventCreateOccurrenceId(actorId, key, index));
}

function toRepeatStopRequest(
  failure: EventCreateFailure,
  committedCount: number,
  failedIndex: number,
  now: string,
): EventCreateRepeatFinishRequest {
  return Match.value(failure).pipe(
    Match.withReturnType<EventCreateRepeatFinishRequest>(),
    Match.discriminatorsExhaustive("outcome")({
      refused: current => ({ kind: "stopped", committedCount, failedIndex, failureKind: "refused", refusalStatus: current.status, refusalReason: current.reason, now }),
      unavailable_evidence: () => ({ kind: "stopped", committedCount, failedIndex, failureKind: "unavailable_evidence", now }),
      unknown_commit: () => ({ kind: "stopped", committedCount, failedIndex, failureKind: "unknown_commit", now }),
      lost_reply: () => ({ kind: "stopped", committedCount, failedIndex, failureKind: "lost_reply", now }),
      partial_commit: current => {
        const base = { kind: "stopped" as const, committedCount, failedIndex, failureKind: current.failureKind, now };

        if (current.refusalStatus === undefined) return base;

        return current.refusalReason === undefined
          ? { ...base, refusalStatus: current.refusalStatus }
          : { ...base, refusalStatus: current.refusalStatus, refusalReason: current.refusalReason };
      },
    }),
  );
}

export const eventCreate = implement(eventCreateContract, input => Effect.gen(function*() {
  const { source, requireOfficer, channelConfig } = yield* EventCreateRequest;
  const { now } = yield* RequestTime;
  const { authorize } = yield* EventCreateAccess;
  const nowMs = Date.parse(now);

  if (!Number.isFinite(nowMs)) {
    return yield* Effect.die(new Error("Request time is invalid."));
  }

  const startsMs = Date.parse(input.startsAt);

  if (!Number.isFinite(startsMs)) {
    return yield* failRefused(source, 400, "invalid", FUTURE_START_MESSAGE);
  }

  if (input.unofficial && input.kind !== "raid") {
    return yield* failRefused(source, 400, "invalid", "Only a raid can be unofficial.");
  }

  if (input.optional && (input.kind !== "raid" || input.unofficial)) {
    return yield* failRefused(source, 400, "invalid", "Only an official raid can be optional.");
  }

  if (input.weekly !== null && (input.kind !== "raid" || input.unofficial)) {
    return yield* failRefused(source, 400, "invalid", "A member raid group posts at once and does not repeat. Only an official raid has a post time or a weekly repeat.");
  }

  if (input.weekly?.until !== null && input.weekly !== null && !isCalendarDate(input.weekly.until)) {
    return yield* failRefused(source, 400, "invalid", "Give a valid last repeat date (YYYY-MM-DD).");
  }

  const authorized = yield* authorize({ source, now }).pipe(Effect.catchTags({
    EventCreateDenied: denied => failRefused(source, denied.status, denied.reason, denied.message),
    EventCreateEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
  }));

  const { actor, requireOwner, loadChannels, checkSettings } = authorized;

  if (actor.memberId.trim() === "") {
    return yield* Effect.die(new Error("Authorization returned an empty memberId."));
  }

  if (requireOfficer && !actor.canManage) {
    return yield* failRefused(source, 403, "not_allowed", OFFICER_ONLY_MESSAGE);
  }

  if (!actor.canManage && !isMemberRun({ kind: input.kind, unofficial: input.unofficial })) {
    return yield* failRefused(source, 403, "not_allowed", input.kind === "raid" ? RAID_OFFICER_ONLY_MESSAGE : OFFICER_ONLY_MESSAGE);
  }

  const writer = yield* requireOwner().pipe(
    Effect.catchTag("EventCreateEvidenceUnavailable", missing => failUnavailable(source, missing.reason, missing.message)),
  );

  const verifyChannelAndSettings = (): Effect.Effect<void, EventCreateFailure> => Effect.gen(function*() {
    const purpose: EventCreateChannelPurpose = requireOfficer || input.kind === "general" || (input.kind === "raid" && actor.canManage) ? "manage" : "organize";

    const channels = yield* loadChannels({ purpose, source, now }).pipe(
      Effect.catchTag("EventCreateEvidenceUnavailable", missing => failUnavailable(source, missing.reason, missing.message)),
    );

    const channel = channels.find(item => item.id === input.channelId);

    if (channel === undefined) {
      return yield* failRefused(source, 403, "not_allowed", CHANNEL_FORBIDDEN_MESSAGE);
    }

    if (input.kind !== "general") {
      const channelName = input.kind === "raid" ? resolveRaidChannelName(channelConfig.optionalRaidsChannelId, input) : "lfg";

      if (selectRunChannel(channelConfig, channels, channelName) !== input.channelId) {
        return yield* failRefused(source, 409, "conflict", channelRefusalMessage(channelName));
      }
    }

    yield* checkSettings({ channel, source, now }).pipe(Effect.catchTags({
      EventCreateDenied: denied => failRefused(source, denied.status, denied.reason, denied.message),
      EventCreateEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
    }));
  });

  const verifySeriesSnapshot = (
    saved: EventCreateSnapshot,
    seriesId: string,
    firstEventId: string,
  ): Effect.Effect<EventCreateOutput, EventCreateFailure> => {
    if (!isEventId(saved.id)) {
      return Effect.die(new Error("Series owner returned an invalid eventId."));
    }

    if (saved.seriesId !== undefined && !isEventId(saved.seriesId)) {
      return Effect.die(new Error("Series owner returned an invalid seriesId."));
    }

    if (saved.creatorId !== actor.memberId || saved.channelId !== input.channelId || saved.id !== firstEventId || saved.seriesId !== seriesId) {
      return failRefused(source, 409, "key_conflict", KEY_REUSED_MESSAGE, firstEventId);
    }

    return Effect.succeed({
      outcome: "created",
      eventId: saved.id,
      eventIds: [saved.id],
      seriesId,
      source,
      kind: saved.kind,
      version: saved.version,
      status: saved.status,
    });
  };

  const failOccurrence = (
    committed: readonly string[], index: number, totalCount: number, failedEventId: string,
    alone: () => Effect.Effect<never, EventCreateFailure>,
    kind: EventCreatePartialFailureKind, message: string,
    refusal?: { readonly refusalStatus: OwnerRefusalStatus; readonly refusalReason: EventCreateRefusalReason },
  ) => {
    const first = committed[0];

    return first === undefined ? alone() : failPartial(source, first, committed, index, kind, message, { totalCount, failedEventId, ...refusal });
  };

  const verifyOccurrenceResult = (
    created: EventCreateOwnerResult,
    eventId: string,
    committedEventIds: readonly string[],
    index: number,
    totalCount: number,
  ): Effect.Effect<EventCreateSnapshot, EventCreateFailure> => {
    if ("error" in created) {
      const reason = ownerRefusalReason(created.status, created.error);

      return failOccurrence(committedEventIds, index, totalCount, eventId,
        () => failRefused(source, created.status, reason, created.error, eventId), "refused", created.error,
        { refusalStatus: created.status, refusalReason: reason },
      );
    }

    const saved = created.event;

    if (saved.id !== eventId) {
      return Effect.die(new Error("Create owner returned a snapshot for a different event."));
    }

    if (saved.creatorId !== actor.memberId || saved.channelId !== input.channelId || saved.seriesId !== undefined) {
      return failOccurrence(committedEventIds, index, totalCount, eventId,
        () => failRefused(source, 409, "key_conflict", KEY_REUSED_MESSAGE, eventId), "refused", KEY_REUSED_MESSAGE,
        { refusalStatus: 409, refusalReason: "key_conflict" },
      );
    }

    return Effect.succeed(saved);
  };

  if (startsMs <= nowMs) {
    if (input.weekly !== null) {
      const seriesId = yield* Effect.promise(() => eventCreateSeriesId(actor.memberId, input.key));
      const firstEventId = yield* Effect.promise(() => eventCreateSeriesOccurrenceId(seriesId, 0));

      if (writer.peekSeries === undefined) {
        return yield* failUnavailable(source, "owner_lookup", OWNER_LOOKUP_MESSAGE);
      }

      const peeked = yield* writer.peekSeries({
        actorId: actor.memberId,
        key: input.key,
        seriesId,
        firstEventId,
        until: input.weekly.until,
        now,
      }).pipe(
        Effect.catchTag("EventCreateEvidenceUnavailable", missing => failUnavailable(source, missing.reason, missing.message)),
      );

      if (peeked === null) {
        return yield* failRefused(source, 400, "invalid", FUTURE_START_MESSAGE);
      }

      yield* verifyChannelAndSettings();

      if ("pending" in peeked) {
        return yield* failAmbiguous("unknown_commit", source, "weekly", peeked.message, { seriesId });
      }

      if ("error" in peeked) {
        return yield* failRefused(source, peeked.status, ownerRefusalReason(peeked.status, peeked.error), peeked.error);
      }

      return yield* verifySeriesSnapshot(peeked.event, seriesId, firstEventId);
    }

    const occurrences = yield* writer.prepareOccurrences().pipe(Effect.catchTags({
      EventCreateDenied: denied => failRefused(source, denied.status, denied.reason, denied.message),
      EventCreateEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
    }));

    if (occurrences.length === 0) {
      return yield* failUnavailable(source, "owner_lookup", EMPTY_OCCURRENCES_MESSAGE);
    }

    const committedEventIds: string[] = [];
    let first: EventCreateSnapshot | undefined;
    let channelVerified = false;

    for (const [index, occurrence] of occurrences.entries()) {
      const eventId = yield* resolveOccurrenceId(occurrence, actor.memberId, input.key, index);

      if (occurrence.peek === undefined) {
        return yield* failOccurrence(committedEventIds, index, occurrences.length, eventId,
          () => failUnavailable(source, "owner_lookup", OWNER_LOOKUP_MESSAGE), "unavailable_evidence", PARTIAL_UNCONFIRMED_MESSAGE,
        );
      }

      const peeked = yield* occurrence.peek(eventId).pipe(Effect.catchTag("EventCreateEvidenceUnavailable", missing => {
        return failOccurrence(committedEventIds, index, occurrences.length, eventId,
          () => failUnavailable(source, missing.reason, missing.message), "unavailable_evidence", PARTIAL_UNCONFIRMED_MESSAGE,
        );
      }));

      if (peeked === null) {
        return yield* failOccurrence(committedEventIds, index, occurrences.length, eventId,
          () => failRefused(source, 400, "invalid", FUTURE_START_MESSAGE), "refused", PARTIAL_PAST_START_MESSAGE,
          { refusalStatus: 400, refusalReason: "invalid" },
        );
      }

      if (!channelVerified) {
        yield* verifyChannelAndSettings();
        channelVerified = true;
      }

      const saved = yield* verifyOccurrenceResult(peeked, eventId, committedEventIds, index, occurrences.length);

      committedEventIds.push(saved.id);
      first ??= saved;
    }

    if (first === undefined) {
      return yield* failUnavailable(source, "owner_lookup", EMPTY_OCCURRENCES_MESSAGE);
    }

    return {
      outcome: "created" as const,
      eventId: first.id,
      eventIds: committedEventIds,
      source,
      kind: first.kind,
      version: first.version,
      status: first.status,
    };
  }

  yield* verifyChannelAndSettings();

  if (input.weekly !== null) {
    const seriesId = yield* Effect.promise(() => eventCreateSeriesId(actor.memberId, input.key));
    const firstEventId = yield* Effect.promise(() => eventCreateSeriesOccurrenceId(seriesId, 0));

    const started = yield* writer.startSeries({
      actorId: actor.memberId,
      key: input.key,
      seriesId,
      firstEventId,
      until: input.weekly.until,
      now,
    }).pipe(Effect.catchTags({
      EventCreateEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
      EventCreateCommitUnknown: unknown => failAmbiguous("unknown_commit", source, "weekly", unknown.message, { seriesId }),
      EventCreateReplyLost: lost => failAmbiguous("lost_reply", source, "weekly", lost.message, { eventId: firstEventId, seriesId }),
      EventCreatePartialCommit: partial => {
        const firstCommitted = partial.committedEventIds[0];

        if (firstCommitted === undefined) {
          return Effect.die(new Error("Partial series commit reported zero committed occurrences."));
        }

        return failPartial(source, firstCommitted, partial.committedEventIds, partial.failedIndex, partial.failureKind, partial.message, {
          failedEventId: partial.failedEventId,
        });
      },
    }));

    if ("error" in started) {
      return yield* failRefused(source, started.status, ownerRefusalReason(started.status, started.error), started.error);
    }

    return yield* verifySeriesSnapshot(started.event, seriesId, firstEventId);
  }

  const occurrences = yield* writer.prepareOccurrences().pipe(Effect.catchTags({
    EventCreateDenied: denied => failRefused(source, denied.status, denied.reason, denied.message),
    EventCreateEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
  }));

  if (occurrences.length === 0) {
    return yield* failUnavailable(source, "owner_lookup", EMPTY_OCCURRENCES_MESSAGE);
  }

  const mode: EventCreateMode = occurrences.length === 1 ? "single" : "repeat";
  const occurrenceIds: string[] = [];

  for (const [index, occurrence] of occurrences.entries()) {
    occurrenceIds.push(yield* resolveOccurrenceId(occurrence, actor.memberId, input.key, index));
  }

  const trackRepeat = mode === "repeat" && writer.startRepeat !== undefined;

  if (trackRepeat && writer.startRepeat !== undefined) {
    yield* writer.startRepeat({
      actorId: actor.memberId,
      key: input.key,
      eventIds: occurrenceIds,
      now,
    }).pipe(Effect.catchTags({
      EventCreateDenied: denied => failRefused(source, denied.status, denied.reason, denied.message, occurrenceIds[0]),
      EventCreateEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
    }));
  }

  const confirmRepeat = trackRepeat ? writer.confirmRepeat : undefined;
  const finishRepeat = trackRepeat ? writer.finishRepeat : undefined;
  const committedEventIds: string[] = [];
  let first: EventCreateSnapshot | undefined;

  for (const [index, occurrence] of occurrences.entries()) {
    const eventId = occurrenceIds[index];

    if (eventId === undefined) {
      return yield* Effect.die(new Error("Missing precomputed occurrence ID."));
    }

    const commitStep = confirmRepeat === undefined
      ? occurrence.commit(eventId, now)
      : confirmRepeat({ index, eventId, now }).pipe(
        Effect.flatMap(() => occurrence.commit(eventId, now)),
      );

    const saved = yield* commitStep.pipe(
      Effect.catchTags({
        EventCreateDenied: denied => {
          return failOccurrence(committedEventIds, index, occurrences.length, eventId,
            () => failRefused(source, denied.status, denied.reason, denied.message, eventId), "refused", denied.message,
            { refusalStatus: denied.status === 401 ? 403 : denied.status, refusalReason: denied.reason },
          );
        },
        EventCreateEvidenceUnavailable: missing => {
          return failOccurrence(committedEventIds, index, occurrences.length, eventId,
            () => failUnavailable(source, missing.reason, missing.message), "unavailable_evidence", PARTIAL_UNCONFIRMED_MESSAGE,
          );
        },
        EventCreateCommitUnknown: unknown => {
          return failOccurrence(committedEventIds, index, occurrences.length, eventId,
            () => failAmbiguous("unknown_commit", source, mode, unknown.message, { eventId }), "unknown_commit", PARTIAL_UNCONFIRMED_MESSAGE,
          );
        },
        EventCreateReplyLost: lost => {
          return failOccurrence(committedEventIds, index, occurrences.length, eventId,
            () => failAmbiguous("lost_reply", source, mode, lost.message, { eventId }), "lost_reply", lost.message,
          );
        },
      }),
      Effect.flatMap(created => verifyOccurrenceResult(created, eventId, committedEventIds, index, occurrences.length)),
      Effect.tapError(failure => finishRepeat === undefined
        ? Effect.void
        : finishRepeat(toRepeatStopRequest(failure, committedEventIds.length, index, now))),
    );

    committedEventIds.push(saved.id);
    first ??= saved;
  }

  if (finishRepeat !== undefined) {
    yield* finishRepeat({ kind: "completed", now });
  }

  if (first === undefined) {
    return yield* failUnavailable(source, "owner_lookup", EMPTY_OCCURRENCES_MESSAGE);
  }

  return {
    outcome: "created" as const,
    eventId: first.id,
    eventIds: committedEventIds,
    source,
    kind: first.kind,
    version: first.version,
    status: first.status,
  };
}));
