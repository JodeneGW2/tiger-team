import { failedAction, type EventActionOutcome } from "./events-action-outcome.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { checkInput, RequestTime, runEffect } from "./capabilities/contract.ts";
import {
  EventPublishAccess,
  EventPublishCommitUnknown,
  EventPublishDenied,
  EventPublishEvidenceUnavailable,
  EventPublishOwner,
  EventPublishRequest,
  eventPublish,
  type EventPublishFailure,
  type EventPublishOutput,
  type EventPublishSource,
} from "./capabilities/event-publish.ts";
import { authorizeManagedEvent, externalRunner, type EventActionEnv, type EventActionFailure, type EventActor } from "./events-access.ts";
import type { GuildEvent } from "./events-domain.ts";
import type { EventNamespace } from "./events-object.ts";
import { managedRun, type VerifiedEvent } from "./events-runs.ts";
import type { EventAccessStore } from "./stores/event-access-store.ts";

export type EventPublishEnv = EventActionEnv<EventNamespace>;

export interface EventPublishActionRequest {
  readonly memberId: string;
  readonly verifiedMember?: EventActor | undefined;
  readonly verified?: VerifiedEvent | undefined;
  readonly eventId: string;
  readonly version: number;
  readonly source: EventPublishSource;
  readonly now: string;
}

export type EventPublishActionOutcome = EventActionOutcome<EventPublishOutput, EventPublishFailure>;

function executeEventPublish<R>(
  env: EventPublishEnv,
  transport: DiscordFetch<R>,
  request: EventPublishActionRequest,
): Effect.Effect<EventPublishActionOutcome, never, EventAccessStore | R> {
  return Effect.gen(function*() {
    const storeContext = yield* Effect.context<EventAccessStore | R>();
    let authorized: VerifiedEvent | undefined;
    let saved: GuildEvent | undefined;
    let failure: EventActionFailure | undefined;

    const tryExternal = externalRunner(recorded => { failure = recorded; }, storeContext);

    const services = Context.make(EventPublishRequest, { source: request.source }).pipe(
      Context.add(RequestTime, { now: request.now }),
      Context.add(EventPublishAccess, {
        authorize: authRequest => Effect.gen(function*() {
          const target = yield* authorizeManagedEvent(env, transport, request, storeContext, tryExternal, {
            lookup: (access, objects, actor, onRead) => managedRun(access, objects, transport, actor, authRequest.eventId, { postsNow: true, onRead }),
            build: (managed, actor) => ({ actor, channel: managed.channel, event: managed.event, stub: managed.stub }),
            denied: input => new EventPublishDenied(input),
            unavailable: input => new EventPublishEvidenceUnavailable(input),
          });

          authorized = target;

          return { actor: target.actor, channel: target.channel, event: target.event };
        }),
      }),
      Context.add(EventPublishOwner, {
        publish: publishRequest => Effect.suspend(() => {
          const current = authorized;

          if (current === undefined) {
            return Effect.die(new Error("Publish owner ran before authorization succeeded."));
          }

          return tryExternal(
            () => current.stub.transition("published", publishRequest.now, publishRequest.expectedVersion),
            () => new EventPublishCommitUnknown({ message: "The publication could not be confirmed." }),
          ).pipe(Effect.tap(applied => Effect.sync(() => {
            if ("event" in applied) saved = applied.event;
          })));
        }),
      }),
    );

    const result = yield* Effect.result(runEffect(eventPublish, {
      eventId: request.eventId,
      version: request.version,
    }, services));

    if (Result.isFailure(result)) return failedAction(result.failure, failure);

    if (authorized === undefined) {
      return yield* Effect.die(new Error("Publish capability succeeded without an authorized event snapshot."));
    }

    const event = saved ?? (result.success.outcome === "unchanged" ? authorized.event : undefined);

    if (event === undefined) {
      return yield* Effect.die(new Error("Publish capability succeeded without a saved owner snapshot."));
    }

    return {
      kind: "applied",
      decision: result.success,
      actor: authorized.actor,
      event,
    };
  });
}

export function runEventPublish<R>(
  env: EventPublishEnv,
  transport: DiscordFetch<R>,
  request: EventPublishActionRequest,
): Effect.Effect<EventPublishActionOutcome, never, EventAccessStore | R> {
  const invalid = checkInput(eventPublish.contract, { eventId: request.eventId, version: request.version });

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return executeEventPublish(env, transport, request);
}
