import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { defineContract, implement, strictFields } from "./contract.ts";
import { canManageRun } from "./event-management.ts";
import { assertEventSnapshot } from "./event-refusal.ts";
import { PlainJsonInput } from "./effect-parameters.ts";
import { EventId, EventKind, EventStatus, EventVersion, CancelInput } from "./events-inputs.ts";
import type { RunMember } from "./events.ts";

const RAID_OFFICER_ONLY_MESSAGE = "Only a current officer can manage raid events.";

const GENERAL_OFFICER_ONLY_MESSAGE = "Only a current officer can change this event.";

const ORGANIZER_OR_OFFICER_MESSAGE = "Only the run organizer or a current officer can change this run.";

const NOT_DELETABLE_MESSAGE = "Only a cancelled dungeon or battleground run can be deleted.";

const STALE_RUN_MESSAGE = "The run changed. Reload it before deletion.";

const CALENDAR_COPY_MESSAGE = "Remove this run from linked calendars before deletion.";

const EVENT_DELETE_DESCRIPTION = "Delete one cancelled run through its durable event owner.";

export const EVENT_DELETE_SOURCES = ["chat", "website", "activity"] as const;

export const EventDeleteSource = Schema.Literals(EVENT_DELETE_SOURCES);

export type EventDeleteSource = typeof EventDeleteSource.Type;

export const EventDeleteInput = PlainJsonInput.pipe(Schema.decodeTo(CancelInput));

export type EventDeleteInput = CancelInput;

const OwnerRefusalStatus = Schema.Literals([404, 409]);

export type EventDeleteOwnerRefusalStatus = typeof OwnerRefusalStatus.Type;

export const EventDeleteRefusalStatus = Schema.Literals([401, 403, 404, 409]);

export type EventDeleteRefusalStatus = typeof EventDeleteRefusalStatus.Type;

export const EventDeleteRefusalReason = Schema.Literals([
  "unauthorized",
  "not_allowed",
  "not_found",
  "conflict",
  "stale",
]);

export type EventDeleteRefusalReason = typeof EventDeleteRefusalReason.Type;

export const EventDeleteUnavailableReason = Schema.Literals([
  "binding",
  "membership",
  "read",
  "access",
  "calendar",
  "remove_unavailable",
]);

export type EventDeleteUnavailableReason = typeof EventDeleteUnavailableReason.Type;

export const EventDeleteOutput = Schema.Struct({
  outcome: Schema.Literal("deleted"),
  eventId: EventId,
  source: EventDeleteSource,
  version: EventVersion,
  removed: Schema.Literal(true),
});

export type EventDeleteOutput = typeof EventDeleteOutput.Type;

export const RefusedEventDelete = Schema.Struct({
  outcome: Schema.Literal("refused"),
  eventId: EventId,
  source: EventDeleteSource,
  reason: EventDeleteRefusalReason,
  status: EventDeleteRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceEventDelete = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  eventId: EventId,
  source: EventDeleteSource,
  reason: EventDeleteUnavailableReason,
  message: Schema.String,
});

export const UnknownCommitEventDelete = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  eventId: EventId,
  source: EventDeleteSource,
  message: Schema.String,
});

export const EventDeleteFailure = Schema.Union([
  RefusedEventDelete,
  UnavailableEvidenceEventDelete,
  UnknownCommitEventDelete,
]);

export type EventDeleteFailure = typeof EventDeleteFailure.Type;

export interface EventDeleteSnapshot {
  readonly id: string;
  readonly version: number;
  readonly kind: typeof EventKind.Type;
  readonly status: typeof EventStatus.Type;
  readonly channelId: string;
  readonly creatorId: string;
  readonly unofficial: boolean;
}

export interface EventDeleteChannel {
  readonly id: string;
}

export interface EventDeleteAccessRequest {
  readonly eventId: string;
  readonly source: EventDeleteSource;
}

export interface EventDeleteCalendarRequest {
  readonly eventId: string;
}

export interface AuthorizedEventDelete {
  readonly actor: RunMember;
  readonly channel: EventDeleteChannel;
  readonly event: EventDeleteSnapshot;
}

export interface EventDeleteApplyRequest {
  readonly eventId: string;
  readonly expectedVersion: number;
}

export type EventDeleteOwnerResult =
  | { readonly removed: true }
  | { readonly error: string; readonly status: EventDeleteOwnerRefusalStatus };

export class EventDeleteDenied extends Schema.TaggedError<EventDeleteDenied>()("EventDeleteDenied", {
  status: EventDeleteRefusalStatus,
  reason: EventDeleteRefusalReason,
  message: Schema.String,
}) {}

export class EventDeleteEvidenceUnavailable extends Schema.TaggedError<EventDeleteEvidenceUnavailable>()("EventDeleteEvidenceUnavailable", {
  reason: EventDeleteUnavailableReason,
  message: Schema.String,
}) {}

export class EventDeleteCommitUnknown extends Schema.TaggedError<EventDeleteCommitUnknown>()("EventDeleteCommitUnknown", {
  message: Schema.Literal("The deletion could not be confirmed."),
}) {}

export class EventDeleteRequest extends Context.Service<EventDeleteRequest, {
  readonly source: EventDeleteSource;
}>()("tiger/capabilities/EventDeleteRequest") {}

export class EventDeleteAccess extends Context.Service<EventDeleteAccess, {
  readonly authorize: (
    request: EventDeleteAccessRequest,
  ) => Effect.Effect<AuthorizedEventDelete, EventDeleteDenied | EventDeleteEvidenceUnavailable>;
  readonly hasCalendarCopies: (
    request: EventDeleteCalendarRequest,
  ) => Effect.Effect<boolean, EventDeleteEvidenceUnavailable>;
}>()("tiger/capabilities/EventDeleteAccess") {}

export class EventDeleteOwner extends Context.Service<EventDeleteOwner, {
  readonly remove: (
    request: EventDeleteApplyRequest,
  ) => Effect.Effect<EventDeleteOwnerResult, EventDeleteEvidenceUnavailable | EventDeleteCommitUnknown>;
}>()("tiger/capabilities/EventDeleteOwner") {}

export const eventDeleteContract = defineContract({
  name: "event_delete",
  description: EVENT_DELETE_DESCRIPTION,
  input: EventDeleteInput,
  decodeOptions: strictFields,
  output: EventDeleteOutput,
  failure: EventDeleteFailure,
  annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
});

function organizerRefusalMessage(event: EventDeleteSnapshot): string {
  if (event.kind === "raid" && !event.unofficial) return RAID_OFFICER_ONLY_MESSAGE;

  if (event.kind === "general") return GENERAL_OFFICER_ONLY_MESSAGE;

  return ORGANIZER_OR_OFFICER_MESSAGE;
}

function ownerRefusalReason(status: EventDeleteOwnerRefusalStatus, message: string): EventDeleteRefusalReason {
  if (status === 404) return "not_found";

  return /^(?:This event|The run) changed/u.test(message) ? "stale" : "conflict";
}

function refuse(
  eventId: string,
  source: EventDeleteSource,
  status: EventDeleteRefusalStatus,
  reason: EventDeleteRefusalReason,
  message: string,
): Effect.Effect<never, EventDeleteFailure> {
  return Effect.fail<EventDeleteFailure>({ outcome: "refused", eventId, source, reason, status, message });
}

function unavailable(
  eventId: string,
  source: EventDeleteSource,
  reason: EventDeleteUnavailableReason,
  message: string,
): Effect.Effect<never, EventDeleteFailure> {
  return Effect.fail<EventDeleteFailure>({ outcome: "unavailable_evidence", eventId, source, reason, message });
}

export const eventDelete = implement(eventDeleteContract, input => Effect.gen(function*() {
  const { source } = yield* EventDeleteRequest;
  const access = yield* EventDeleteAccess;
  const owner = yield* EventDeleteOwner;

  const authorized = yield* access.authorize({
    eventId: input.eventId,
    source,
  }).pipe(Effect.catchTags({
    EventDeleteDenied: denied => refuse(input.eventId, source, denied.status, denied.reason, denied.message),
    EventDeleteEvidenceUnavailable: missing => unavailable(input.eventId, source, missing.reason, missing.message),
  }));

  yield* assertEventSnapshot(input.eventId, authorized, true);
  const { actor, event } = authorized;

  if (!canManageRun(actor, event)) {
    return yield* refuse(input.eventId, source, 403, "not_allowed", organizerRefusalMessage(event));
  }

  if (event.kind === "general" || event.status !== "cancelled") {
    return yield* refuse(input.eventId, source, 409, "conflict", event.kind === "raid" ? "Cancel the raid before you delete it." : NOT_DELETABLE_MESSAGE);
  }

  if (event.version !== input.version) {
    return yield* refuse(input.eventId, source, 409, "stale", STALE_RUN_MESSAGE);
  }

  const hasCopies = yield* access.hasCalendarCopies({ eventId: input.eventId }).pipe(
    Effect.catchTag("EventDeleteEvidenceUnavailable", missing => unavailable(input.eventId, source, missing.reason, missing.message)),
  );

  if (hasCopies) {
    return yield* refuse(input.eventId, source, 409, "conflict", CALENDAR_COPY_MESSAGE);
  }

  const applied = yield* owner.remove({
    eventId: input.eventId,
    expectedVersion: input.version,
  }).pipe(Effect.catchTags({
    EventDeleteEvidenceUnavailable: missing => unavailable(input.eventId, source, missing.reason, missing.message),
    EventDeleteCommitUnknown: unknown => Effect.fail<EventDeleteFailure>({
      outcome: "unknown_commit",
      eventId: input.eventId,
      source,
      message: unknown.message,
    }),
  }));

  if ("error" in applied) {
    return yield* refuse(input.eventId, source, applied.status, ownerRefusalReason(applied.status, applied.error), applied.error);
  }

  return {
    outcome: "deleted" as const,
    eventId: input.eventId,
    source,
    version: input.version,
    removed: applied.removed,
  };
}));
