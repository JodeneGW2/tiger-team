import { failedAction, type EventActionOutcome } from "./events-action-outcome.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { EventAccessStore } from "./stores/event-access-store.ts";
import type { EventSeriesStore } from "./stores/event-series-store.ts";
import { findLeaseLost } from "./capabilities/lease.ts";
import { checkInput, RequestTime, runEffect } from "./capabilities/contract.ts";
import {
  EventCancelSeriesAccess,
  EventCancelSeriesCommitUnknown,
  EventCancelSeriesDenied,
  EventCancelSeriesEvidenceUnavailable,
  EventCancelSeriesRequest,
  eventCancelSeries,
  type AuthorizedEventCancelSeries,
  type EventCancelSeriesFailure,
  type EventCancelSeriesOutput,
  type EventCancelSeriesSource,
} from "./capabilities/event-cancel-series.ts";
import {
  externalRunner,
  handleEventStoreCause,
  loadEventActor,
  membershipFailure,
  type EventActionCause,
  type EventActionFailure,
  type EventActor,
  type EventMemberEnv,
} from "./events-access.ts";
import type { GuildEvent } from "./events-domain.ts";
import type { EventNamespace, EventObjectStub } from "./events-object.ts";
import { managedRun, type VerifiedEvent } from "./events-runs.ts";
import { cancelEventSeries, SeriesCancellationPending } from "./events-series.ts";

export type EventCancelSeriesEnv = Omit<EventMemberEnv, "FORM_SECRET">
  & { readonly FORM_SECRET?: string | undefined; readonly EVENT_OBJECT?: EventNamespace | undefined };

export interface EventCancelSeriesActionRequest {
  readonly memberId: string;
  readonly verifiedMember?: EventActor | undefined;
  readonly verified?: VerifiedEvent | undefined;
  readonly eventId: string;
  readonly source: EventCancelSeriesSource;
  readonly now: string;
}

export type EventCancelSeriesActionOutcome = EventActionOutcome<EventCancelSeriesOutput, EventCancelSeriesFailure>;

interface ResolvedTarget extends VerifiedEvent {
  readonly objects: EventNamespace;
}

interface AppliedSnapshots {
  readonly actor: EventActor;
  readonly event: GuildEvent;
}

type TargetFailure =
  | { readonly kind: "denied"; readonly error: EventCancelSeriesDenied }
  | { readonly kind: "unavailable"; readonly error: EventCancelSeriesEvidenceUnavailable; readonly cause?: EventActionCause };

function cancelAndReread(
  objects: EventNamespace,
  stub: EventObjectStub,
  seriesId: string,
  now: string,
  recordCause: (failure: EventActionFailure) => void,
): Effect.Effect<GuildEvent | null, EventCancelSeriesCommitUnknown, EventSeriesStore> {
  return cancelEventSeries(objects, seriesId, now).pipe(
    Effect.catchCause(cause => handleEventStoreCause(cause, failure => {
      recordCause({ cause: failure });
      const underlying = failure.kind === "store" ? failure.error.cause : failure.cause;
      const pending = underlying instanceof SeriesCancellationPending;

      return Effect.fail(new EventCancelSeriesCommitUnknown({
        reason: pending ? "pending" : "cancel",
        message: pending ? underlying.message : "The weekly raid cancellation could not be confirmed.",
      }));
    })),
    Effect.flatMap(() => externalRunner(recordCause, Context.empty())(
      () => stub.read(),
      () => new EventCancelSeriesCommitUnknown({
        reason: "reload",
        message: "The weekly raid could not be reloaded after cancellation. Try again.",
      }),
    )),
  );
}

function resolveTarget<R>(
  env: EventCancelSeriesEnv,
  transport: DiscordFetch<R>,
  request: EventCancelSeriesActionRequest,
  eventId: string,
): Effect.Effect<ResolvedTarget, TargetFailure, EventAccessStore | R> {
  const secret = env.FORM_SECRET;
  const objects = env.EVENT_OBJECT;

  if (secret === undefined || secret === "" || objects === undefined) {
    return Effect.fail({
      kind: "unavailable",
      error: new EventCancelSeriesEvidenceUnavailable({
        reason: "binding",
        message: "Events are not available here.",
      }),
    });
  }

  if (request.verified !== undefined) {
    if (request.verified.actor.memberId !== request.memberId) {
      return Effect.die(new Error("Verified actor does not match memberId."));
    }

    return Effect.succeed({ ...request.verified, objects });
  }

  const access: EventMemberEnv = { ...env, FORM_SECRET: secret };

  return Effect.gen(function*() {
    const loadedActor = request.verifiedMember ?? (yield* loadEventActor(access, transport, request.memberId));

    if (loadedActor instanceof Response) {
      const failure = yield* Effect.promise(() => membershipFailure(loadedActor));

      return yield* Effect.fail(failure.reason === "membership"
        ? { kind: "unavailable" as const, error: new EventCancelSeriesEvidenceUnavailable(failure) }
        : { kind: "denied" as const, error: new EventCancelSeriesDenied(failure) });
    }

    if (loadedActor.memberId !== request.memberId) {
      return yield* Effect.die(new Error("Verified actor does not match memberId."));
    }

    let readDone = false;

    const managed = yield* managedRun(access, objects, transport, loadedActor, eventId, { onRead: () => { readDone = true; } }).pipe(Effect.catch(error => {
      const lease = findLeaseLost(error);

      if (lease !== null) return Effect.die(lease);

      return Effect.fail({
        kind: "unavailable" as const,
        error: new EventCancelSeriesEvidenceUnavailable({
          reason: readDone ? "access" : "read",
          message: readDone ? "Event access could not be checked. Try again." : "The event could not be read. Try again.",
        }),
        cause: error,
      });
    }));

    if ("error" in managed) {
      return yield* Effect.fail({
        kind: "denied" as const,
        error: new EventCancelSeriesDenied({
          status: managed.status,
          reason: managed.status === 404 ? "not_found" : "not_allowed",
          message: managed.error,
        }),
      });
    }

    return {
      actor: loadedActor,
      channel: managed.channel,
      event: managed.event,
      stub: managed.stub,
      objects,
    };
  });
}

type CancelSeriesStores = EventAccessStore | EventSeriesStore;

function executeEventCancelSeries<R>(
  env: EventCancelSeriesEnv,
  transport: DiscordFetch<R>,
  request: EventCancelSeriesActionRequest,
): Effect.Effect<EventCancelSeriesActionOutcome, never, CancelSeriesStores | R> {
  return Effect.gen(function*() {
    const storeContext = yield* Effect.context<CancelSeriesStores | R>();
    let applied: AppliedSnapshots | undefined;
    let failure: EventActionFailure | undefined;

    function bindTarget(target: ResolvedTarget): AuthorizedEventCancelSeries {
      const { actor, channel, event, objects, stub } = target;

      return {
        actor,
        channel,
        event,
        cancel: ({ seriesId, now }) => Effect.provideContext(
          cancelAndReread(objects, stub, seriesId, now, recorded => { failure = recorded; }),
          storeContext,
        ).pipe(Effect.tap(reloaded => Effect.sync(() => {
          if (reloaded !== null) applied = { actor, event: reloaded };
        }))),
      };
    }

    const services = Context.make(EventCancelSeriesRequest, { source: request.source }).pipe(
      Context.add(RequestTime, { now: request.now }),
      Context.add(EventCancelSeriesAccess, {
        authorize: ({ eventId }) => Effect.provideContext(resolveTarget(env, transport, request, eventId), storeContext).pipe(
          Effect.mapError(targetFailure => {
            if (targetFailure.kind === "unavailable" && targetFailure.cause !== undefined) {
              failure = { cause: targetFailure.cause };
            }

            return targetFailure.error;
          }),
          Effect.map(bindTarget),
        ),
      }),
    );

    const result = yield* Effect.result(runEffect(eventCancelSeries, { eventId: request.eventId }, services));

    if (Result.isFailure(result)) return failedAction(result.failure, failure);

    if (applied === undefined) {
      return yield* Effect.die(new Error("Series cancel capability succeeded without actor and event snapshots."));
    }

    return {
      kind: "applied",
      decision: result.success,
      actor: applied.actor,
      event: applied.event,
    };
  });
}

export function runEventCancelSeries<R>(
  env: EventCancelSeriesEnv,
  transport: DiscordFetch<R>,
  request: EventCancelSeriesActionRequest,
): Effect.Effect<EventCancelSeriesActionOutcome, never, CancelSeriesStores | R> {
  const invalid = checkInput(eventCancelSeries.contract, { eventId: request.eventId });

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return executeEventCancelSeries(env, transport, request);
}
