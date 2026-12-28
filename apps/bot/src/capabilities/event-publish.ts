import { EventRefusalStatus, OwnerRefusalStatus, EventRefusalReason, assertEventSnapshot, eventFailure, ownerRefusalReason, refuse } from "./event-refusal.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RequestTime, defineContract, implement, strictFields } from "./contract.ts";
import { PlainJsonInput } from "./effect-parameters.ts";
import { EventId, EventStatus, EventVersion, CancelInput } from "./events-inputs.ts";
import type { RunMember } from "./events.ts";

const OFFICER_ONLY_MESSAGE = "Only a current officer can publish an event.";

const STALE_EVENT_MESSAGE = "This event changed. Reload it before saving.";

const EVENT_PUBLISH_DESCRIPTION = "Publish one event for an officer through its synchronous durable owner.";

export const EVENT_PUBLISH_SOURCES = ["chat", "website", "activity"] as const;

export const EventPublishSource = Schema.Literals(EVENT_PUBLISH_SOURCES);

export type EventPublishSource = typeof EventPublishSource.Type;

export const EventPublishInput = PlainJsonInput.pipe(Schema.decodeTo(CancelInput));

export type EventPublishInput = CancelInput;

const decisionFields = {
  eventId: EventId,
  source: EventPublishSource,
  version: EventVersion,
  status: Schema.Literal("published"),
};

export const PublishedEvent = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("published"),
});

export const UnchangedEventPublish = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("unchanged"),
});

export const EventPublishOutput = Schema.Union([
  PublishedEvent,
  UnchangedEventPublish,
]);

export type EventPublishOutput = typeof EventPublishOutput.Type;

export const EventPublishFailure = eventFailure(EventPublishSource, EventRefusalReason);

export type EventPublishFailure = typeof EventPublishFailure.Type;

export interface EventPublishSnapshot {
  readonly id: string;
  readonly version: number;
  readonly status: typeof EventStatus.Type;
  readonly channelId: string;
}

export interface EventPublishChannel {
  readonly id: string;
}

export interface EventPublishAccessRequest {
  readonly eventId: string;
  readonly source: EventPublishSource;
  readonly now: string;
}

export interface AuthorizedEventPublish {
  readonly actor: RunMember;
  readonly channel: EventPublishChannel;
  readonly event: EventPublishSnapshot;
}

export interface EventPublishApplyRequest {
  readonly eventId: string;
  readonly expectedVersion: number;
  readonly now: string;
}

export type EventPublishOwnerResult =
  | { readonly event: EventPublishSnapshot }
  | { readonly error: string; readonly status: OwnerRefusalStatus };

export class EventPublishDenied extends Schema.TaggedError<EventPublishDenied>()("EventPublishDenied", {
  status: EventRefusalStatus,
  reason: EventRefusalReason,
  message: Schema.String,
}) {}

export const EventPublishUnavailableReason = Schema.Literals(["binding", "membership", "read", "access"]);

export class EventPublishEvidenceUnavailable extends Schema.TaggedError<EventPublishEvidenceUnavailable>()("EventPublishEvidenceUnavailable", {
  reason: EventPublishUnavailableReason,
  message: Schema.String,
}) {}

export class EventPublishCommitUnknown extends Schema.TaggedError<EventPublishCommitUnknown>()("EventPublishCommitUnknown", {
  message: Schema.Literal("The publication could not be confirmed."),
}) {}

export class EventPublishRequest extends Context.Service<EventPublishRequest, {
  readonly source: EventPublishSource;
}>()("tiger/capabilities/EventPublishRequest") {}

export class EventPublishAccess extends Context.Service<EventPublishAccess, {
  readonly authorize: (
    request: EventPublishAccessRequest,
  ) => Effect.Effect<AuthorizedEventPublish, EventPublishDenied | EventPublishEvidenceUnavailable>;
}>()("tiger/capabilities/EventPublishAccess") {}

export class EventPublishOwner extends Context.Service<EventPublishOwner, {
  readonly publish: (
    request: EventPublishApplyRequest,
  ) => Effect.Effect<EventPublishOwnerResult, EventPublishCommitUnknown>;
}>()("tiger/capabilities/EventPublishOwner") {}

export const eventPublishContract = defineContract({
  name: "event_publish",
  description: EVENT_PUBLISH_DESCRIPTION,
  input: EventPublishInput,
  decodeOptions: strictFields,
  output: EventPublishOutput,
  failure: EventPublishFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

export const eventPublish = implement(eventPublishContract, input => Effect.gen(function*() {
  const { source } = yield* EventPublishRequest;
  const { now } = yield* RequestTime;
  const access = yield* EventPublishAccess;
  const owner = yield* EventPublishOwner;

  const authorized = yield* access.authorize({
    eventId: input.eventId,
    source,
    now,
  }).pipe(Effect.catchTags({
    EventPublishDenied: denied => refuse(input.eventId, source, denied.status, denied.reason, denied.message),
    EventPublishEvidenceUnavailable: unavailable => Effect.fail<EventPublishFailure>({
      outcome: "unavailable_evidence",
      eventId: input.eventId,
      source,
      message: unavailable.message,
    }),
  }));

  yield* assertEventSnapshot(input.eventId, authorized, true);
  const { channel, event } = authorized;

  if (!authorized.actor.canManage) {
    return yield* refuse(input.eventId, source, 403, "not_allowed", OFFICER_ONLY_MESSAGE);
  }

  const published = event.status === "published";

  if (published && source === "chat") {
    return {
      outcome: "unchanged" as const,
      eventId: input.eventId,
      source,
      version: event.version,
      status: "published" as const,
    };
  }

  if (!published && event.version !== input.version) {
    return yield* refuse(input.eventId, source, 409, "stale", STALE_EVENT_MESSAGE);
  }

  const applied = yield* owner.publish({
    eventId: input.eventId,
    expectedVersion: input.version,
    now,
  }).pipe(Effect.catchTag("EventPublishCommitUnknown", unknown => Effect.fail<EventPublishFailure>({
    outcome: "unknown_commit",
    eventId: input.eventId,
    source,
    message: unknown.message,
  })));

  if ("error" in applied) {
    return yield* refuse(input.eventId, source, applied.status, ownerRefusalReason(applied.status, applied.error), applied.error);
  }

  if (applied.event.id !== input.eventId) {
    return yield* Effect.die(new Error("Publish owner returned a decision for a different event."));
  }

  if (applied.event.channelId !== channel.id) {
    return yield* refuse(input.eventId, source, 404, "not_found", "Event not found.");
  }

  if (applied.event.status !== "published") {
    return yield* Effect.die(new Error("Publish owner returned a non-published event."));
  }

  return {
    outcome: published ? "unchanged" as const : "published" as const,
    eventId: input.eventId,
    source,
    version: applied.event.version,
    status: "published" as const,
  };
}));
