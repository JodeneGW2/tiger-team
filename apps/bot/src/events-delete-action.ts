import { failedAction, type EventActionOutcome } from "./events-action-outcome.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { EventAccessStore } from "./stores/event-access-store.ts";
import { EventCalendarStore } from "./stores/event-calendar-store.ts";
import { checkInput, runEffect } from "./capabilities/contract.ts";
import {
  EventDeleteAccess,
  EventDeleteCommitUnknown,
  EventDeleteDenied,
  EventDeleteEvidenceUnavailable,
  EventDeleteOwner,
  EventDeleteRequest,
  eventDelete,
  type EventDeleteFailure,
  type EventDeleteOutput,
  type EventDeleteOwnerResult,
  type EventDeleteSource,
} from "./capabilities/event-delete.ts";
import { authorizeManagedEvent, externalRunner, handleEventStoreCause, type EventActionEnv, type EventActionFailure, type EventActor } from "./events-access.ts";
import type { EventNamespace } from "./events-object.ts";
import { managedRun, type VerifiedEvent } from "./events-runs.ts";

export type EventDeleteEnv = EventActionEnv<EventNamespace>;

export interface EventDeleteActionRequest {
  readonly memberId: string;
  readonly verifiedMember?: EventActor | undefined;
  readonly verified?: VerifiedEvent | undefined;
  readonly eventId: string;
  readonly version: number;
  readonly source: EventDeleteSource;
}

export type EventDeleteActionOutcome = EventActionOutcome<EventDeleteOutput, EventDeleteFailure>;

type DeleteEventStores = EventAccessStore | EventCalendarStore;

function executeEventDelete<R>(
  env: EventDeleteEnv,
  transport: DiscordFetch<R>,
  request: EventDeleteActionRequest,
): Effect.Effect<EventDeleteActionOutcome, never, DeleteEventStores | R> {
  return Effect.gen(function*() {
    const storeContext = yield* Effect.context<DeleteEventStores | R>();
    let authorized: VerifiedEvent | undefined;
    let failure: EventActionFailure | undefined;
    const tryExternal = externalRunner(recorded => { failure = recorded; }, storeContext);

    const services = Context.make(EventDeleteRequest, { source: request.source }).pipe(
      Context.add(EventDeleteAccess, {
        authorize: authRequest => Effect.gen(function*() {
          const target = yield* authorizeManagedEvent(env, transport, request, storeContext, tryExternal, {
            lookup: (access, objects, actor, onRead) => managedRun(access, objects, transport, actor, authRequest.eventId, { forRemoval: true, onRead }),
            build: (managed, actor) => ({ actor, channel: managed.channel, event: managed.event, stub: managed.stub }),
            denied: input => new EventDeleteDenied(input),
            unavailable: input => new EventDeleteEvidenceUnavailable(input),
          });

          authorized = target;

          return target;
        }),
        hasCalendarCopies: calendarRequest => Effect.provideContext(
          Effect.flatMap(EventCalendarStore, store => store.hasCalendarCopies(calendarRequest.eventId)),
          storeContext,
        ).pipe(
          Effect.catchCause(cause => handleEventStoreCause(cause, recorded => {
            failure = { cause: recorded };

            return Effect.fail(new EventDeleteEvidenceUnavailable({
              reason: "calendar",
              message: "Linked calendars could not be checked. Try again.",
            }));
          })),
        ),
      }),
      Context.add(EventDeleteOwner, {
        remove: removeRequest => Effect.suspend((): Effect.Effect<EventDeleteOwnerResult, EventDeleteEvidenceUnavailable | EventDeleteCommitUnknown> => {
          const current = authorized;

          if (current === undefined) {
            return Effect.die(new Error("Delete owner ran before authorization succeeded."));
          }

          const { stub } = current;

          if (stub.remove === undefined) {
            return Effect.fail(new EventDeleteEvidenceUnavailable({
              reason: "remove_unavailable",
              message: "Run deletion is not available yet.",
            }));
          }

          const removal = stub.remove(removeRequest.expectedVersion);

          return tryExternal(
            () => removal,
            () => new EventDeleteCommitUnknown({ message: "The deletion could not be confirmed." }),
          );
        }),
      }),
    );

    const result = yield* Effect.result(runEffect(eventDelete, {
      eventId: request.eventId,
      version: request.version,
    }, services));

    if (Result.isFailure(result)) return failedAction(result.failure, failure);

    if (authorized === undefined) {
      return yield* Effect.die(new Error("Delete capability succeeded without an authorized event snapshot."));
    }

    return {
      kind: "applied",
      decision: result.success,
      actor: authorized.actor,
      event: authorized.event,
    };
  });
}

export function runEventDelete<R>(
  env: EventDeleteEnv,
  transport: DiscordFetch<R>,
  request: EventDeleteActionRequest,
): Effect.Effect<EventDeleteActionOutcome, never, DeleteEventStores | R> {
  const invalid = checkInput(eventDelete.contract, { eventId: request.eventId, version: request.version });

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return executeEventDelete(env, transport, request);
}
