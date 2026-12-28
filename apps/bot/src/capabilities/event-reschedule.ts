import { EventRefusalStatus, EventEditRefusalReason, assertEventSnapshot, eventFailure, ownerRefusalReason, refuse } from "./event-refusal.ts";
import { Temporal } from "@js-temporal/polyfill";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RequestTime, defineContract, implement, strictFields } from "./contract.ts";
import { PlainJsonInput } from "./effect-parameters.ts";
import { EditOperation, editReceiptError, validEditOperation, type EditResult } from "./event-edit-receipt.ts";
import { EventId, EventStatus, EventVersion, RescheduleInput } from "./events-inputs.ts";
import type { RunMember } from "./events.ts";

const INVALID_CLOCK_MESSAGE = "Give a real date (YYYY-MM-DD), a 24-hour time (HH:MM) and a time zone such as America/Chicago. On a clock-change day, one hour is missing or happens twice: choose another time.";

export const EVENT_RESCHEDULE_SOURCES = ["chat", "addon"] as const;

export const EventRescheduleSource = Schema.Literals(EVENT_RESCHEDULE_SOURCES);

export type EventRescheduleSource = typeof EventRescheduleSource.Type;

const EventRescheduleDescription = "Move one event to a new local start through its synchronous durable owner.";

export const EventRescheduleInput = PlainJsonInput.pipe(Schema.decodeTo(RescheduleInput));

export type EventRescheduleInput = RescheduleInput;

const decisionFields = {
  eventId: EventId,
  source: EventRescheduleSource,
  version: EventVersion,
  startsAt: Schema.String,
  endsAt: Schema.String,
  timeZone: Schema.String,
};

export const RescheduledEvent = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("rescheduled"),
});

export const UnchangedEventReschedule = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("unchanged"),
});

export const EventRescheduleOutput = Schema.Union([
  RescheduledEvent,
  UnchangedEventReschedule,
]);

export type EventRescheduleOutput = typeof EventRescheduleOutput.Type;

export const EventRescheduleFailure = eventFailure(EventRescheduleSource, EventEditRefusalReason);

export type EventRescheduleFailure = typeof EventRescheduleFailure.Type;

export interface EventRescheduleSnapshot {
  readonly id: string;
  readonly version: number;
  readonly status: typeof EventStatus.Type;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly timeZone: string;
  readonly cardPosted?: boolean | undefined;
}

export interface EventRescheduleAccessRequest {
  readonly eventId: string;
  readonly source: EventRescheduleSource;
  readonly now: string;
}

export interface AuthorizedEventReschedule {
  readonly actor: RunMember;
  readonly event: EventRescheduleSnapshot;
}

export interface EventReschedulePrepareRequest {
  readonly eventId: string;
  readonly startsAt: string;
  readonly endsAt: string;
}

export interface PreparedEventReschedule {
  readonly publishAt: string | null;
  readonly valid: boolean;
}

export interface EventRescheduleSettingsRequest {
  readonly eventId: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly publishAt: string | null;
}

export interface EventReschedulePeekRequest {
  readonly eventId: string;
  readonly memberId: string;
  readonly operation: EditOperation;
}

export interface EventRescheduleEditRequest {
  readonly eventId: string;
  readonly expectedVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly publishAt: string | null;
  readonly now: string;
  readonly memberId?: string | undefined;
  readonly operation?: EditOperation | undefined;
}

export type EventRescheduleOwnerResult = EditResult<EventRescheduleSnapshot>;

export class EventRescheduleDenied extends Schema.TaggedError<EventRescheduleDenied>()("EventRescheduleDenied", {
  status: EventRefusalStatus,
  reason: EventEditRefusalReason,
  message: Schema.String,
}) {}

export const EventRescheduleUnavailableReason = Schema.Literals(["binding", "membership", "read", "access", "settings", "replay"]);

export class EventRescheduleEvidenceUnavailable extends Schema.TaggedError<EventRescheduleEvidenceUnavailable>()("EventRescheduleEvidenceUnavailable", {
  reason: EventRescheduleUnavailableReason,
  message: Schema.String,
}) {}

export class EventRescheduleCommitUnknown extends Schema.TaggedError<EventRescheduleCommitUnknown>()("EventRescheduleCommitUnknown", {
  message: Schema.Literal("The reschedule could not be confirmed."),
}) {}

export class EventRescheduleRequest extends Context.Service<EventRescheduleRequest, {
  readonly source: EventRescheduleSource;
  readonly operation?: EditOperation | undefined;
}>()("tiger/capabilities/EventRescheduleRequest") {}

export class EventRescheduleAccess extends Context.Service<EventRescheduleAccess, {
  readonly authorize: (
    request: EventRescheduleAccessRequest,
  ) => Effect.Effect<AuthorizedEventReschedule, EventRescheduleDenied | EventRescheduleEvidenceUnavailable>;
  readonly checkSettings: (
    request: EventRescheduleSettingsRequest,
  ) => Effect.Effect<void, EventRescheduleDenied | EventRescheduleEvidenceUnavailable>;
}>()("tiger/capabilities/EventRescheduleAccess") {}

export class EventRescheduleOwner extends Context.Service<EventRescheduleOwner, {
  readonly peekOperation?: ((
    request: EventReschedulePeekRequest,
  ) => Effect.Effect<EventRescheduleOwnerResult | null, EventRescheduleEvidenceUnavailable>) | undefined;
  readonly prepare: (
    request: EventReschedulePrepareRequest,
  ) => Effect.Effect<PreparedEventReschedule>;
  readonly edit: (
    request: EventRescheduleEditRequest,
  ) => Effect.Effect<EventRescheduleOwnerResult, EventRescheduleCommitUnknown>;
}>()("tiger/capabilities/EventRescheduleOwner") {}

export const eventRescheduleContract = defineContract({
  name: "event_reschedule",
  description: EventRescheduleDescription,
  input: EventRescheduleInput,
  decodeOptions: strictFields,
  output: EventRescheduleOutput,
  failure: EventRescheduleFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

function resolveStartInstant(date: string, time: string, timeZone: string): Temporal.Instant | null {
  try {
    return Temporal.PlainDateTime.from(`${date}T${time}`, { overflow: "reject" })
      .toZonedDateTime(timeZone, { disambiguation: "reject" })
      .toInstant();
  } catch {
    return null;
  }
}

function canonicalIso(instant: Temporal.Instant): string {
  return new Date(instant.epochMilliseconds).toISOString();
}

function settleOwnerResult(
  eventId: string,
  source: EventRescheduleSource,
  applied: EventRescheduleOwnerResult,
  requireReplay = false,
): Effect.Effect<EventRescheduleOutput, EventRescheduleFailure> {
  if ("error" in applied) {
    if (applied.conflict === "key_conflict") {
      return refuse(eventId, source, 409, "key_conflict", applied.error);
    }

    return refuse(eventId, source, applied.status, ownerRefusalReason(applied.status, applied.error), applied.error);
  }

  const error = editReceiptError("Reschedule", eventId, applied, requireReplay);

  if (error !== null) return Effect.die(error);
  const { receipt } = applied;
  const schedule = receipt ?? applied.event;

  return Effect.succeed({
    outcome: "rescheduled" as const,
    eventId,
    source,
    version: receipt === undefined ? applied.event.version : receipt.eventVersion,
    startsAt: schedule.startsAt,
    endsAt: schedule.endsAt,
    timeZone: schedule.timeZone,
  });
}

export const eventReschedule = implement(eventRescheduleContract, input => Effect.gen(function*() {
  const { source, operation } = yield* EventRescheduleRequest;
  const { now } = yield* RequestTime;
  const access = yield* EventRescheduleAccess;
  const owner = yield* EventRescheduleOwner;

  const nowMs = Date.parse(now);

  if (!Number.isFinite(nowMs)) {
    return yield* Effect.die(new Error("Request time must be a valid ISO instant."));
  }

  if (operation !== undefined && !validEditOperation(source, operation)) {
    return yield* Effect.die(new Error("Reschedule operation identity is invalid."));
  }

  const mapUnavailable = (unavailable: EventRescheduleEvidenceUnavailable) => Effect.fail<EventRescheduleFailure>({
    outcome: "unavailable_evidence",
    eventId: input.eventId,
    source,
    message: unavailable.message,
  });

  const accessErrors = {
    EventRescheduleDenied: (denied: EventRescheduleDenied) => refuse(input.eventId, source, denied.status, denied.reason, denied.message),
    EventRescheduleEvidenceUnavailable: mapUnavailable,
  };

  const authorized = yield* access.authorize({
    eventId: input.eventId,
    source,
    now,
  }).pipe(Effect.catchTags(accessErrors));

  yield* assertEventSnapshot(input.eventId, authorized);
  const { event } = authorized;

  if (operation !== undefined && owner.peekOperation !== undefined) {
    const existing = yield* owner.peekOperation({
      eventId: input.eventId,
      memberId: authorized.actor.memberId,
      operation,
    }).pipe(Effect.catchTag("EventRescheduleEvidenceUnavailable", mapUnavailable));

    if (existing !== null) {
      return yield* settleOwnerResult(input.eventId, source, existing, true);
    }
  }

  if (event.status === "cancelled") {
    return yield* refuse(input.eventId, source, 409, "conflict", "This run is cancelled. Post a new one instead.");
  }

  const currentStartMs = Date.parse(event.startsAt);
  const currentEndMs = Date.parse(event.endsAt);

  if (!Number.isFinite(currentStartMs) || !Number.isFinite(currentEndMs)) {
    return yield* Effect.die(new Error("Authorization returned an event with invalid start or end times."));
  }

  if (currentStartMs <= nowMs) {
    return yield* refuse(input.eventId, source, 409, "conflict", "This run has already started, so its time cannot change.");
  }

  const startsAtInstant = resolveStartInstant(input.date, input.time, input.timeZone ?? event.timeZone);

  if (startsAtInstant === null) {
    return yield* refuse(input.eventId, source, 400, "invalid", INVALID_CLOCK_MESSAGE);
  }

  if (startsAtInstant.epochMilliseconds <= nowMs) {
    return yield* refuse(input.eventId, source, 400, "invalid", "Choose a future start time.");
  }

  const minutes = input.durationMinutes ?? Math.round((currentEndMs - currentStartMs) / 60_000);
  const startsAt = canonicalIso(startsAtInstant);
  const endsAt = canonicalIso(startsAtInstant.add({ minutes }));

  const prepared = yield* owner.prepare({ eventId: input.eventId, startsAt, endsAt });

  if (prepared.valid && startsAt === event.startsAt && endsAt === event.endsAt) {
    return {
      outcome: "unchanged" as const,
      eventId: input.eventId,
      source,
      version: event.version,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      timeZone: event.timeZone,
    };
  }

  if (event.cardPosted !== true && prepared.publishAt !== null && Date.parse(startsAt) <= Date.parse(prepared.publishAt)) {
    return yield* refuse(input.eventId, source, 400, "invalid", "The new start must be after the post time. Change the post time first or post the card now.");
  }

  if (!prepared.valid) {
    return yield* refuse(input.eventId, source, 400, "invalid", "These dates do not fit the event's other settings (post time or signup deadline). Change it on the events page.");
  }

  yield* access.checkSettings({
    eventId: input.eventId,
    startsAt,
    endsAt,
    publishAt: prepared.publishAt,
  }).pipe(Effect.catchTags(accessErrors));

  const editRequest = {
    eventId: input.eventId,
    expectedVersion: input.version,
    startsAt,
    endsAt,
    publishAt: prepared.publishAt,
    now,
  };

  const applied = yield* owner.edit(
    operation === undefined ? editRequest : { ...editRequest, memberId: authorized.actor.memberId, operation },
  ).pipe(Effect.catchTag("EventRescheduleCommitUnknown", unknown => Effect.fail<EventRescheduleFailure>({
    outcome: "unknown_commit",
    eventId: input.eventId,
    source,
    message: unknown.message,
  })));

  return yield* settleOwnerResult(input.eventId, source, applied);
}));
