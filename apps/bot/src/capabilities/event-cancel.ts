import { EventRefusalStatus, OwnerRefusalStatus, EventRefusalReason, assertEventSnapshot, eventFailure, ownerRefusalReason, refuse } from "./event-refusal.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RequestTime, defineContract, implement, strictFields } from "./contract.ts";
import { PlainJsonInput } from "./effect-parameters.ts";
import { EventId, EventStatus, EventVersion, CancelInput } from "./events-inputs.ts";
import type { RunMember } from "./events.ts";

const STALE_EVENT_MESSAGE = "This event changed. Reload it before saving.";

const EVENT_CANCEL_DESCRIPTION = "Cancel one event through its synchronous durable owner.";

export const EVENT_CANCEL_SOURCES = ["chat", "addon", "raid_event", "website", "activity"] as const;

export const EventCancelSource = Schema.Literals(EVENT_CANCEL_SOURCES);

export type EventCancelSource = typeof EventCancelSource.Type;

export const EventCancelInput = PlainJsonInput.pipe(Schema.decodeTo(CancelInput));

export type EventCancelInput = CancelInput;

const decisionFields = {
  eventId: EventId,
  source: EventCancelSource,
  version: EventVersion,
  status: Schema.Literal("cancelled"),
};

export const CancelledEvent = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("cancelled"),
});

export const UnchangedEventCancel = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("unchanged"),
});

export const EventCancelOutput = Schema.Union([
  CancelledEvent,
  UnchangedEventCancel,
]);

export type EventCancelOutput = typeof EventCancelOutput.Type;

export const EventCancelFailure = eventFailure(EventCancelSource, EventRefusalReason);

export type EventCancelFailure = typeof EventCancelFailure.Type;

export interface EventCancelSnapshot {
  readonly id: string;
  readonly version: number;
  readonly status: typeof EventStatus.Type;
}

export interface EventCancelAccessRequest {
  readonly eventId: string;
  readonly source: EventCancelSource;
  readonly now: string;
}

export interface AuthorizedEventCancel {
  readonly actor: RunMember;
  readonly event: EventCancelSnapshot;
}

export interface EventCancelApplyRequest {
  readonly eventId: string;
  readonly expectedVersion: number;
  readonly now: string;
}

export type EventCancelOwnerResult =
  | { readonly event: EventCancelSnapshot }
  | { readonly error: string; readonly status: OwnerRefusalStatus };

export class EventCancelDenied extends Schema.TaggedError<EventCancelDenied>()("EventCancelDenied", {
  status: EventRefusalStatus,
  reason: EventRefusalReason,
  message: Schema.String,
}) {}

export const EventCancelUnavailableReason = Schema.Literals(["binding", "membership", "read", "access"]);

export class EventCancelEvidenceUnavailable extends Schema.TaggedError<EventCancelEvidenceUnavailable>()("EventCancelEvidenceUnavailable", {
  reason: EventCancelUnavailableReason,
  message: Schema.String,
}) {}

export class EventCancelCommitUnknown extends Schema.TaggedError<EventCancelCommitUnknown>()("EventCancelCommitUnknown", {
  message: Schema.Literal("The cancellation could not be confirmed."),
}) {}

export class EventCancelRequest extends Context.Service<EventCancelRequest, {
  readonly source: EventCancelSource;
}>()("tiger/capabilities/EventCancelRequest") {}

export class EventCancelAccess extends Context.Service<EventCancelAccess, {
  readonly authorize: (
    request: EventCancelAccessRequest,
  ) => Effect.Effect<AuthorizedEventCancel, EventCancelDenied | EventCancelEvidenceUnavailable>;
}>()("tiger/capabilities/EventCancelAccess") {}

export class EventCancelOwner extends Context.Service<EventCancelOwner, {
  readonly cancel: (
    request: EventCancelApplyRequest,
  ) => Effect.Effect<EventCancelOwnerResult, EventCancelCommitUnknown>;
}>()("tiger/capabilities/EventCancelOwner") {}

export const eventCancelContract = defineContract({
  name: "event_cancel",
  description: EVENT_CANCEL_DESCRIPTION,
  input: EventCancelInput,
  decodeOptions: strictFields,
  output: EventCancelOutput,
  failure: EventCancelFailure,
  annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
});

export const eventCancel = implement(eventCancelContract, input => Effect.gen(function*() {
  const { source } = yield* EventCancelRequest;
  const { now } = yield* RequestTime;
  const access = yield* EventCancelAccess;
  const owner = yield* EventCancelOwner;

  const authorized = yield* access.authorize({
    eventId: input.eventId,
    source,
    now,
  }).pipe(Effect.catchTags({
    EventCancelDenied: denied => refuse(input.eventId, source, denied.status, denied.reason, denied.message),
    EventCancelEvidenceUnavailable: unavailable => Effect.fail<EventCancelFailure>({
      outcome: "unavailable_evidence",
      eventId: input.eventId,
      source,
      message: unavailable.message,
    }),
  }));

  yield* assertEventSnapshot(input.eventId, authorized);
  const { event } = authorized;

  const cancelled = event.status === "cancelled";

  if (cancelled && source !== "website" && source !== "activity") {
    return {
      outcome: "unchanged" as const,
      eventId: input.eventId,
      source,
      version: event.version,
      status: "cancelled" as const,
    };
  }

  if (!cancelled && event.version !== input.version) {
    return yield* refuse(input.eventId, source, 409, "stale", STALE_EVENT_MESSAGE);
  }

  const applied = yield* owner.cancel({
    eventId: input.eventId,
    expectedVersion: input.version,
    now,
  }).pipe(Effect.catchTag("EventCancelCommitUnknown", unknown => Effect.fail<EventCancelFailure>({
    outcome: "unknown_commit",
    eventId: input.eventId,
    source,
    message: unknown.message,
  })));

  if ("error" in applied) {
    return yield* refuse(input.eventId, source, applied.status, ownerRefusalReason(applied.status, applied.error), applied.error);
  }

  if (applied.event.id !== input.eventId) {
    return yield* Effect.die(new Error("Cancel owner returned a decision for a different event."));
  }

  if (applied.event.status !== "cancelled") {
    return yield* Effect.die(new Error("Cancel owner returned a non-cancelled event."));
  }

  return {
    outcome: cancelled ? "unchanged" as const : "cancelled" as const,
    eventId: input.eventId,
    source,
    version: applied.event.version,
    status: "cancelled" as const,
  };
}));
