import { failedAction, type EventActionOutcome } from "./events-action-outcome.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { checkInput, RequestTime, runEffect } from "./capabilities/contract.ts";
import {
  EventCancelAccess,
  EventCancelCommitUnknown,
  EventCancelDenied,
  EventCancelEvidenceUnavailable,
  EventCancelOwner,
  EventCancelRequest,
  eventCancel,
  type EventCancelFailure,
  type EventCancelOutput,
  type EventCancelSource,
} from "./capabilities/event-cancel.ts";
import { authorizeManagedEvent, externalRunner, type EventActionEnv, type EventActionFailure, type EventActor, type EventMemberEnv } from "./events-access.ts";
import type { GuildEvent } from "./events-domain.ts";
import type { EventNamespace, EventObjectStub } from "./events-object.ts";
import type { EventAccessStore } from "./stores/event-access-store.ts";

export type EventCancelEnv = EventActionEnv<EventNamespace>;

export type ManagedRunLookup = <R>(
  env: EventMemberEnv,
  objects: EventNamespace,
  transport: DiscordFetch<R>,
  actor: EventActor,
  id: string,
  options: { readonly onRead: () => void },
) => Effect.Effect<
  | { readonly stub: EventObjectStub; readonly event: GuildEvent }
  | { readonly error: string; readonly status: 403 | 404 },
  Error,
  R
>;

export interface EventCancelActionRequest {
  readonly memberId: string;
  readonly verifiedMember?: EventActor | undefined;
  readonly eventId: string;
  readonly version: number;
  readonly source: EventCancelSource;
  readonly now: string;
}

export type EventCancelActionOutcome = EventActionOutcome<EventCancelOutput, EventCancelFailure>;

interface AuthorizedTarget {
  readonly stub: EventObjectStub;
  readonly event: GuildEvent;
  readonly actor: EventActor;
}

function executeEventCancelAction<R>(
  env: EventCancelEnv,
  transport: DiscordFetch<R>,
  request: EventCancelActionRequest,
  lookup: ManagedRunLookup,
): Effect.Effect<EventCancelActionOutcome, never, EventAccessStore | R> {
  return Effect.gen(function*() {
    const storeContext = yield* Effect.context<EventAccessStore | R>();
    let authorized: AuthorizedTarget | undefined;
    let saved: GuildEvent | undefined;
    let failure: EventActionFailure | undefined;

    const tryExternal = externalRunner(recorded => { failure = recorded; }, storeContext);

    const services = Context.make(EventCancelRequest, { source: request.source }).pipe(
      Context.add(RequestTime, { now: request.now }),
      Context.add(EventCancelAccess, {
        authorize: authRequest => Effect.gen(function*() {
          const target = yield* authorizeManagedEvent(env, transport, { memberId: request.memberId, verifiedMember: request.verifiedMember }, storeContext, tryExternal, {
            lookup: (access, objects, actor, onRead) => lookup(access, objects, transport, actor, authRequest.eventId, { onRead }),
            build: (managed, actor) => ({ stub: managed.stub, event: managed.event, actor }),
            denied: input => new EventCancelDenied(input),
            unavailable: input => new EventCancelEvidenceUnavailable(input),
          });

          authorized = target;

          return { actor: target.actor, event: target.event };
        }),
      }),
      Context.add(EventCancelOwner, {
        cancel: cancelRequest => Effect.suspend(() => {
          const current = authorized;

          if (current === undefined) {
            return Effect.die(new Error("Cancel owner ran before authorization succeeded."));
          }

          return tryExternal(
            () => current.stub.transition("cancelled", cancelRequest.now, cancelRequest.expectedVersion),
            () => new EventCancelCommitUnknown({ message: "The cancellation could not be confirmed." }),
          ).pipe(Effect.tap(applied => Effect.sync(() => {
            if ("event" in applied) saved = applied.event;
          })));
        }),
      }),
    );

    const result = yield* Effect.result(runEffect(eventCancel, {
      eventId: request.eventId,
      version: request.version,
    }, services));

    if (Result.isFailure(result)) return failedAction(result.failure, failure);

    if (authorized === undefined) {
      return yield* Effect.die(new Error("Cancel capability succeeded without an authorized event snapshot."));
    }

    const event = result.success.outcome === "unchanged" ? authorized.event : saved;

    if (event === undefined) {
      return yield* Effect.die(new Error("Cancel capability succeeded without a saved owner snapshot."));
    }

    return {
      kind: "applied",
      decision: result.success,
      actor: authorized.actor,
      event,
    };
  });
}

export function runEventCancel<R>(
  env: EventCancelEnv,
  transport: DiscordFetch<R>,
  request: EventCancelActionRequest,
  lookup: ManagedRunLookup,
): Effect.Effect<EventCancelActionOutcome, never, EventAccessStore | R> {
  const invalid = checkInput(eventCancel.contract, { eventId: request.eventId, version: request.version });

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return executeEventCancelAction(env, transport, request, lookup);
}
