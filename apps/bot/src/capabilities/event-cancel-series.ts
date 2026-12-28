import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RequestTime, defineContract, implement, strictFields } from "./contract.ts";
import { PlainJsonInput } from "./effect-parameters.ts";
import { assertEventSnapshot } from "./event-refusal.ts";
import { EventId, EventStatus, EventVersion, SeriesInput } from "./events-inputs.ts";
import type { RunMember } from "./events.ts";

const isSeriesId = Schema.is(EventId);

const OFFICER_ONLY_MESSAGE = "Only a current officer can manage raid events.";

const NOT_REPEATING_MESSAGE = "This event does not repeat. Cancel it as one event.";

const EVENT_CANCEL_SERIES_DESCRIPTION = "Stop a weekly raid series through its durable series owner.";

export const EVENT_CANCEL_SERIES_SOURCES = ["chat", "website", "activity"] as const;

export const EventCancelSeriesSource = Schema.Literals(EVENT_CANCEL_SERIES_SOURCES);

export type EventCancelSeriesSource = typeof EventCancelSeriesSource.Type;

export const EventCancelSeriesInput = PlainJsonInput.pipe(Schema.decodeTo(SeriesInput));

export type EventCancelSeriesInput = SeriesInput;

export const EventCancelSeriesRefusalStatus = Schema.Literals([400, 401, 403, 404]);

export type EventCancelSeriesRefusalStatus = typeof EventCancelSeriesRefusalStatus.Type;

export const EventCancelSeriesRefusalReason = Schema.Literals([
  "invalid",
  "unauthorized",
  "not_allowed",
  "not_found",
]);

export type EventCancelSeriesRefusalReason = typeof EventCancelSeriesRefusalReason.Type;

export const EventCancelSeriesUnavailableReason = Schema.Literals([
  "binding",
  "membership",
  "read",
  "access",
]);

export type EventCancelSeriesUnavailableReason = typeof EventCancelSeriesUnavailableReason.Type;

export const EventCancelSeriesOutput = Schema.Struct({
  outcome: Schema.Literal("series_cancelled"),
  eventId: EventId,
  seriesId: EventId,
  source: EventCancelSeriesSource,
  version: EventVersion,
  status: EventStatus,
});

export type EventCancelSeriesOutput = typeof EventCancelSeriesOutput.Type;

export const RefusedEventCancelSeries = Schema.Struct({
  outcome: Schema.Literal("refused"),
  eventId: EventId,
  source: EventCancelSeriesSource,
  reason: EventCancelSeriesRefusalReason,
  status: EventCancelSeriesRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceEventCancelSeries = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  eventId: EventId,
  source: EventCancelSeriesSource,
  reason: EventCancelSeriesUnavailableReason,
  message: Schema.String,
});

export const UnknownCommitEventCancelSeries = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  eventId: EventId,
  source: EventCancelSeriesSource,
  message: Schema.String,
});

export const EventCancelSeriesFailure = Schema.Union([
  RefusedEventCancelSeries,
  UnavailableEvidenceEventCancelSeries,
  UnknownCommitEventCancelSeries,
]);

export type EventCancelSeriesFailure = typeof EventCancelSeriesFailure.Type;

export interface EventCancelSeriesSnapshot {
  readonly id: string;
  readonly version: number;
  readonly status: typeof EventStatus.Type;
  readonly channelId: string;
  readonly seriesId?: string | undefined;
}

export interface EventCancelSeriesChannel {
  readonly id: string;
}

export interface EventCancelSeriesAccessRequest {
  readonly eventId: string;
  readonly source: EventCancelSeriesSource;
  readonly now: string;
}

export interface EventCancelSeriesApplyRequest {
  readonly eventId: string;
  readonly seriesId: string;
  readonly now: string;
}

export interface AuthorizedEventCancelSeries {
  readonly actor: RunMember;
  readonly channel: EventCancelSeriesChannel;
  readonly event: EventCancelSeriesSnapshot;
  readonly cancel: (
    request: EventCancelSeriesApplyRequest,
  ) => Effect.Effect<EventCancelSeriesSnapshot | null, EventCancelSeriesCommitUnknown>;
}

export class EventCancelSeriesDenied extends Schema.TaggedError<EventCancelSeriesDenied>()("EventCancelSeriesDenied", {
  status: EventCancelSeriesRefusalStatus,
  reason: EventCancelSeriesRefusalReason,
  message: Schema.String,
}) {}

export class EventCancelSeriesEvidenceUnavailable extends Schema.TaggedError<EventCancelSeriesEvidenceUnavailable>()("EventCancelSeriesEvidenceUnavailable", {
  reason: EventCancelSeriesUnavailableReason,
  message: Schema.String,
}) {}

export const EventCancelSeriesCommitUnknownReason = Schema.Literals(["cancel", "pending", "reload"]);

export class EventCancelSeriesCommitUnknown extends Schema.TaggedError<EventCancelSeriesCommitUnknown>()("EventCancelSeriesCommitUnknown", {
  reason: EventCancelSeriesCommitUnknownReason,
  message: Schema.String,
}) {}

export class EventCancelSeriesRequest extends Context.Service<EventCancelSeriesRequest, {
  readonly source: EventCancelSeriesSource;
}>()("tiger/capabilities/EventCancelSeriesRequest") {}

export class EventCancelSeriesAccess extends Context.Service<EventCancelSeriesAccess, {
  readonly authorize: (
    request: EventCancelSeriesAccessRequest,
  ) => Effect.Effect<AuthorizedEventCancelSeries, EventCancelSeriesDenied | EventCancelSeriesEvidenceUnavailable>;
}>()("tiger/capabilities/EventCancelSeriesAccess") {}

export const eventCancelSeriesContract = defineContract({
  name: "event_cancel_series",
  description: EVENT_CANCEL_SERIES_DESCRIPTION,
  input: EventCancelSeriesInput,
  decodeOptions: strictFields,
  output: EventCancelSeriesOutput,
  failure: EventCancelSeriesFailure,
  annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
});

function refuse(
  eventId: string,
  source: EventCancelSeriesSource,
  status: EventCancelSeriesRefusalStatus,
  reason: EventCancelSeriesRefusalReason,
  message: string,
): Effect.Effect<never, EventCancelSeriesFailure> {
  return Effect.fail<EventCancelSeriesFailure>({
    outcome: "refused",
    eventId,
    source,
    reason,
    status,
    message,
  });
}

export const eventCancelSeries = implement(eventCancelSeriesContract, input => Effect.gen(function*() {
  const { source } = yield* EventCancelSeriesRequest;
  const { now } = yield* RequestTime;
  const { authorize } = yield* EventCancelSeriesAccess;

  const authorized = yield* authorize({
    eventId: input.eventId,
    source,
    now,
  }).pipe(Effect.catchTags({
    EventCancelSeriesDenied: denied => refuse(input.eventId, source, denied.status, denied.reason, denied.message),
    EventCancelSeriesEvidenceUnavailable: missing => Effect.fail<EventCancelSeriesFailure>({
      outcome: "unavailable_evidence",
      eventId: input.eventId,
      source,
      reason: missing.reason,
      message: missing.message,
    }),
  }));

  yield* assertEventSnapshot(input.eventId, authorized, true);
  const { actor, channel, event, cancel } = authorized;

  if (!actor.canManage) {
    return yield* refuse(input.eventId, source, 403, "not_allowed", OFFICER_ONLY_MESSAGE);
  }

  const { seriesId } = event;

  if (seriesId === undefined) {
    return yield* refuse(input.eventId, source, 400, "invalid", NOT_REPEATING_MESSAGE);
  }

  if (!isSeriesId(seriesId)) {
    return yield* Effect.die(new Error("Authorization returned an invalid seriesId."));
  }

  const latest = yield* cancel({
    eventId: input.eventId,
    seriesId,
    now,
  }).pipe(Effect.catchTag("EventCancelSeriesCommitUnknown", unknown => Effect.fail<EventCancelSeriesFailure>({
    outcome: "unknown_commit",
    eventId: input.eventId,
    source,
    message: unknown.message,
  })));

  if (latest === null || latest.channelId !== channel.id) {
    return yield* Effect.fail<EventCancelSeriesFailure>({
      outcome: "unknown_commit",
      eventId: input.eventId,
      source,
      message: "The weekly raid could not be reloaded after cancellation. Try again.",
    });
  }

  if (latest.id !== input.eventId) {
    return yield* Effect.die(new Error("Series cancel owner returned a snapshot for a different event."));
  }

  if (latest.seriesId !== undefined && latest.seriesId !== seriesId) {
    return yield* Effect.die(new Error("Series cancel owner returned a snapshot for a different series."));
  }

  return {
    outcome: "series_cancelled" as const,
    eventId: input.eventId,
    seriesId,
    source,
    version: latest.version,
    status: latest.status,
  };
}));
