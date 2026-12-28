import { given } from "./capabilities/given.ts";
import { failedAction, type EventActionOutcome } from "./events-action-outcome.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { checkInput, RequestTime, runEffect } from "./capabilities/contract.ts";
import {
  EventRescheduleAccess,
  EventRescheduleCommitUnknown,
  EventRescheduleDenied,
  EventRescheduleEvidenceUnavailable,
  EventRescheduleOwner,
  EventRescheduleRequest,
  eventReschedule,
  type EventRescheduleFailure,
  type EventRescheduleOutput,
  type EventRescheduleSource,
} from "./capabilities/event-reschedule.ts";
import type {
  EditOperation as EventRescheduleOperation,
} from "./capabilities/event-edit-receipt.ts";
import { authorizeManagedEvent, eventSettingsAllowed, externalRunner, readEventError, type EventActionEnv, type EventActionFailure, type EventActor } from "./events-access.ts";
import { decodeEventInputStrippedOption, editedPostTime, type EventInput, type GuildEvent } from "./events-domain.ts";
import type { EventNamespace } from "./events-object.ts";
import { checkEditReplay, managedRun, peekRunEdit, type AuthorizedEditTarget } from "./events-runs.ts";
import type { EventEditChange, EventEditOperation } from "./events-store.ts";
import type { EventAccessStore } from "./stores/event-access-store.ts";

export type EventRescheduleEnv = EventActionEnv<EventNamespace>;

export interface EventRescheduleActionRequest {
  readonly memberId: string;
  readonly verifiedMember?: EventActor | undefined;
  readonly eventId: string;
  readonly version: number;
  readonly date: string;
  readonly time: string;
  readonly timeZone?: string | undefined;
  readonly durationMinutes?: number | undefined;
  readonly operation?: EventRescheduleOperation | undefined;
  readonly requireReceiptLookup?: boolean;
  readonly source: EventRescheduleSource;
  readonly now: string;
}

export type EventRescheduleActionOutcome = EventActionOutcome<EventRescheduleOutput, EventRescheduleFailure>;

function reschedulePayload(request: EventRescheduleActionRequest) {
  return {
    eventId: request.eventId,
    version: request.version,
    date: request.date,
    time: request.time,
    ...given({ timeZone: request.timeZone, durationMinutes: request.durationMinutes }),
  };
}

function matchesCandidate(
  prepared: EventInput | undefined,
  target: { readonly startsAt: string; readonly endsAt: string; readonly publishAt: string | null },
): prepared is EventInput {
  return prepared !== undefined
    && prepared.startsAt === target.startsAt
    && prepared.endsAt === target.endsAt
    && prepared.publishAt === target.publishAt;
}

function toEditOperation(memberId: string, operation: EventRescheduleOperation): EventEditOperation {
  return { memberId, id: operation.id, digest: operation.digest };
}

function executeEventReschedule<R>(
  env: EventRescheduleEnv,
  transport: DiscordFetch<R>,
  request: EventRescheduleActionRequest,
): Effect.Effect<EventRescheduleActionOutcome, never, EventAccessStore | R> {
  return Effect.gen(function*() {
    const storeContext = yield* Effect.context<EventAccessStore | R>();
    let authorized: AuthorizedEditTarget | undefined;
    let prepared: EventInput | undefined;
    let saved: GuildEvent | undefined;
    let failure: EventActionFailure | undefined;

    const tryExternal = externalRunner(recorded => { failure = recorded; }, storeContext);

    const rememberEvent = <Value extends EventEditChange | null>(result: Value): Value => {
      if (result !== null && "event" in result) saved = result.event;

      return result;
    };

    const services = Context.make(EventRescheduleRequest, { source: request.source, operation: request.operation }).pipe(
      Context.add(RequestTime, { now: request.now }),
      Context.add(EventRescheduleAccess, {
        authorize: authRequest => Effect.gen(function*() {
          const target = yield* authorizeManagedEvent(env, transport, { memberId: request.memberId, verifiedMember: request.verifiedMember }, storeContext, tryExternal, {
            lookup: (access, objects, actor, onRead) => managedRun(access, objects, transport, actor, authRequest.eventId, { onRead }),
            build: (managed, actor, access) => ({ access, stub: managed.stub, event: managed.event, channel: managed.channel, actor }),
            denied: input => new EventRescheduleDenied(input),
            unavailable: input => new EventRescheduleEvidenceUnavailable(input),
          });

          authorized = target;

          return { actor: target.actor, event: target.event };
        }),
        checkSettings: settingsRequest => Effect.suspend(() => {
          const current = authorized;
          const candidate = prepared;

          if (current === undefined || !matchesCandidate(candidate, settingsRequest)) {
            return Effect.die(new Error("Settings check ran without a matching prepared reschedule."));
          }

          return tryExternal(Effect.gen(function* () {
            const refusal = yield* eventSettingsAllowed(current.access, transport, current.actor, candidate, current.channel);

            return refusal === null ? null : { status: refusal.status, message: yield* Effect.tryPromise({ try: () => readEventError(refusal, "The event settings were refused."), catch: toError }) };
          }), () => new EventRescheduleEvidenceUnavailable({ reason: "settings", message: "Event settings could not be checked. Try again." })).pipe(
            Effect.flatMap((refusal): Effect.Effect<void, EventRescheduleDenied | EventRescheduleEvidenceUnavailable> => {
              if (refusal === null) return Effect.void;

              if (refusal.status === 400) {
                return Effect.fail(new EventRescheduleDenied({ status: 400, reason: "invalid", message: refusal.message }));
              }

              if (refusal.status === 403) {
                return Effect.fail(new EventRescheduleDenied({ status: 403, reason: "not_allowed", message: refusal.message }));
              }

              return Effect.fail(new EventRescheduleEvidenceUnavailable({ reason: "settings", message: refusal.message }));
            }),
          );
        }),
      }),
      Context.add(EventRescheduleOwner, {
        peekOperation: peekRequest => Effect.suspend(() => {
          const current = authorized;

          if (current === undefined || current.event.id !== peekRequest.eventId || current.actor.memberId !== peekRequest.memberId) {
            return Effect.die(new Error("Reschedule replay check ran without a matching authorized target."));
          }

          return tryExternal(
            Effect.map(peekRunEdit(current, transport, peekRequest.operation, request.requireReceiptLookup), rememberEvent),
            () => new EventRescheduleEvidenceUnavailable({ reason: "replay", message: "The reschedule could not be checked. Try again." }),
          );
        }),
        prepare: prepareRequest => Effect.suspend(() => {
          const current = authorized;

          if (current === undefined) {
            return Effect.die(new Error("Reschedule preparation ran before authorization succeeded."));
          }

          const publishAt = editedPostTime(current.event, { ...current.event, startsAt: prepareRequest.startsAt });

          const parsed = decodeEventInputStrippedOption({
            ...current.event,
            publishAt,
            startsAt: prepareRequest.startsAt,
            endsAt: prepareRequest.endsAt,
          });

          prepared = Option.getOrUndefined(parsed);

          return Effect.succeed({ publishAt, valid: Option.isSome(parsed) });
        }),
        edit: editRequest => Effect.suspend(() => {
          const current = authorized;
          const candidate = prepared;

          if (current === undefined || !matchesCandidate(candidate, editRequest)) {
            return Effect.die(new Error("Reschedule owner edit ran without a matching prepared reschedule."));
          }

          if (editRequest.memberId !== undefined && editRequest.memberId !== current.actor.memberId) {
            return Effect.die(new Error("Reschedule owner edit memberId does not match the authorized actor."));
          }

          const operation = editRequest.operation === undefined
            ? undefined
            : toEditOperation(current.actor.memberId, editRequest.operation);

          const commitUnknown = () => new EventRescheduleCommitUnknown({ message: "The reschedule could not be confirmed." });

          return tryExternal(
            () => operation === undefined
              ? current.stub.edit(candidate, editRequest.expectedVersion, editRequest.now)
              : current.stub.edit(candidate, editRequest.expectedVersion, editRequest.now, { operation }),
            commitUnknown,
          ).pipe(
            Effect.flatMap(applied => tryExternal(
              Effect.map(checkEditReplay(current, transport, applied), rememberEvent),
              commitUnknown,
            )),
          );
        }),
      }),
    );

    const result = yield* Effect.result(runEffect(eventReschedule, reschedulePayload(request), services));

    if (Result.isFailure(result)) return failedAction(result.failure, failure);

    if (authorized === undefined) {
      return yield* Effect.die(new Error("Reschedule capability succeeded without an authorized event snapshot."));
    }

    const event = result.success.outcome === "unchanged" ? authorized.event : saved;

    if (event === undefined) {
      return yield* Effect.die(new Error("Reschedule capability succeeded without a saved owner snapshot."));
    }

    return {
      kind: "applied",
      decision: result.success,
      actor: authorized.actor,
      event,
    };
  });
}

export function runEventReschedule<R>(
  env: EventRescheduleEnv,
  transport: DiscordFetch<R>,
  request: EventRescheduleActionRequest,
): Effect.Effect<EventRescheduleActionOutcome, never, EventAccessStore | R> {
  const invalid = checkInput(eventReschedule.contract, reschedulePayload(request));

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return executeEventReschedule(env, transport, request);
}
