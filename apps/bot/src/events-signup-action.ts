import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { applicationDigest } from "./application-security.ts";
import { InvalidInput, RequestTime, runEffect } from "./capabilities/contract.ts";
import {
  EventSignupAuthorization,
  EventSignupCommitUnknown,
  EventSignupDenied,
  EventSignupEvidenceUnavailable,
  EventSignupOwner,
  EventSignupRequest,
  MAX_EVENT_SIGNUP_OPERATION_ID,
  eventSignup,
  eventSignupContract,
  eventSignupOperation,
  SignupChoice,
  type EventSignupChoice,
  type EventSignupFailure,
  type EventSignupOutput,
  type EventSignupOperation,
  type EventSignupSource,
} from "./capabilities/event-signup.ts";
import { findLeaseLost } from "./capabilities/lease.ts";
import { externalRunner, loadEventActor, membershipFailure, type EventActionCause, type EventActionFailure, type EventActor, type EventMemberEnv } from "./events-access.ts";
import type { SignupCharacterSelection } from "./events-signup-owner.ts";
import type { GuildEvent } from "./events-domain.ts";
import type { EventNamespace, EventObjectStub } from "./events-object.ts";
import { accessible, applyEventSignup, raidSignupRefusal, signupOption } from "./events-runs.ts";
import type { EventAccessStore } from "./stores/event-access-store.ts";

export type EventSignupServicesEnv = Omit<EventMemberEnv, "FORM_SECRET">
  & Partial<Pick<EventMemberEnv, "FORM_SECRET">>
  & { readonly EVENT_OBJECT?: EventNamespace };

export interface VerifiedEventSignup {
  readonly actor: EventActor;
  readonly stub: EventObjectStub;
  readonly event: GuildEvent;
}

export interface EventSignupActionRequest {
  readonly memberId: string;
  readonly eventId: string;
  readonly choice: EventSignupChoice;
  readonly operationId: string;
  readonly legacyOperation?: EventSignupOperation | undefined;
  readonly character?: SignupCharacterSelection | undefined;
  readonly verifiedMember?: EventActor | undefined;
  readonly source: EventSignupSource;
  readonly now: string;
  readonly verified?: VerifiedEventSignup | undefined;
  readonly optionMode?: "match" | "exact" | undefined;
}

export interface SavedEventSignupSeat {
  readonly role: string;
  readonly status: "confirmed" | "waiting";
}

export interface SavedEventSignup {
  readonly outcome: EventSignupOutput["outcome"];
  readonly signup: SavedEventSignupSeat | null;
}

export type EventSignupActionOutcome =
  | {
    readonly kind: "applied";
    readonly decision: EventSignupOutput;
    readonly actor: EventActor;
    readonly event: GuildEvent;
    readonly released: boolean;
    readonly outcome: EventSignupOutput["outcome"];
    readonly signup: SavedEventSignupSeat | null;
  }
  | {
    readonly kind: "refused";
    readonly decision: Extract<EventSignupFailure, { readonly outcome: "refused" }>;
  }
  | {
    readonly kind: "unavailable_evidence";
    readonly decision: Extract<EventSignupFailure, { readonly outcome: "unavailable_evidence" }>;
    readonly cause?: EventActionCause;
  }
  | {
    readonly kind: "unknown_commit";
    readonly decision: Extract<EventSignupFailure, { readonly outcome: "unknown_commit" }>;
    readonly cause?: EventActionCause;
  }
  | {
    readonly kind: "invalid";
    readonly error: InvalidInput;
  };

const decodeChoice = Schema.decodeOption(SignupChoice);

const SAFE_KEY_PART = /^[A-Za-z0-9._-]+$/u;

export async function eventSignupOperationId(scope: string, requestId: string, callId: string): Promise<string> {
  const direct = `r:${scope}:${requestId}:${callId}`;

  if (SAFE_KEY_PART.test(scope) && SAFE_KEY_PART.test(requestId) && SAFE_KEY_PART.test(callId) && direct.length <= MAX_EVENT_SIGNUP_OPERATION_ID) {
    return direct;
  }

  return `h:${await applicationDigest(JSON.stringify(["event-signup-operation:v1", scope, requestId, callId]))}`;
}

export function savedEventSignup(
  decision: EventSignupOutput,
  event: GuildEvent,
  released: boolean,
): SavedEventSignup {
  const { receipt } = decision;
  const { after } = receipt;

  if (decision.outcome === "withdrawn" || (decision.outcome === "unchanged" && after === null && released)) {
    return { outcome: "withdrawn", signup: null };
  }

  if (after === null) {
    return { outcome: "unchanged", signup: null };
  }

  const role = receipt.optionLabel ?? event.options.find(option => option.id === after.optionId)?.label ?? after.optionId;

  return { outcome: decision.outcome, signup: { role, status: after.status } };
}

export function signupChoice(choice: string | null | undefined): EventSignupChoice {
  if (choice === null) return { kind: "withdraw" };

  return choice === undefined ? { kind: "signup" } : { kind: "signup", option: choice };
}

interface AuthorizedTarget {
  readonly access: EventMemberEnv;
  readonly stub: EventObjectStub;
  readonly event: GuildEvent;
  readonly actor: EventActor;
}

interface AppliedSnapshot {
  readonly event: GuildEvent;
  readonly released: boolean;
}

function signupMode(request: EventSignupActionRequest) {
  const optionMode = request.optionMode ?? "match";
  const web = request.source === "website" || request.source === "activity";

  const invalidExact = optionMode === "exact" && request.choice.kind === "signup"
    && (request.choice.option === undefined || request.choice.option.trim() !== request.choice.option);

  const lookupOnly = request.choice.kind === "signup"
    && (web && optionMode === "exact" || request.source === "addon" && request.legacyOperation !== undefined)
    && (invalidExact || Option.isNone(decodeChoice(request.choice)));

  return { optionMode, web, invalidExact, lookupOnly };
}

function executeEventSignup<R>(
  env: EventSignupServicesEnv,
  transport: DiscordFetch<R>,
  request: EventSignupActionRequest,
  mode: ReturnType<typeof signupMode>,
): Effect.Effect<EventSignupActionOutcome, never, EventAccessStore | R> {
  return Effect.gen(function*() {
    const storeContext = yield* Effect.context<EventAccessStore | R>();
    const { optionMode, web, lookupOnly } = mode;

    const legacyOperation = lookupOnly && web
      ? yield* Effect.promise(() => eventSignupOperation(request.memberId, request.source, request))
      : request.legacyOperation;

    let authorized: AuthorizedTarget | undefined;
    let saved: AppliedSnapshot | undefined;
    let failure: EventActionFailure | undefined;

    const tryExternal = externalRunner(recorded => {
      failure = recorded;
    }, storeContext);

    const services = Context.make(EventSignupRequest, { source: request.source, legacyOperation }).pipe(
      Context.add(RequestTime, { now: request.now }),
      Context.add(EventSignupAuthorization, {
        authorize: authRequest => Effect.gen(function*() {
          const secret = env.FORM_SECRET;

          if (secret === undefined || secret === "") {
            return yield* Effect.fail(new EventSignupEvidenceUnavailable({ reason: "binding", message: "Events are not available here." }));
          }

          const access: EventMemberEnv = { ...env, FORM_SECRET: secret };
          let actor: EventActor;
          let stub: EventObjectStub;
          let event: GuildEvent;

          if (request.verified !== undefined) {
            if (request.verified.actor.memberId !== request.memberId) {
              return yield* Effect.die(new Error("Verified actor does not match memberId."));
            }

            if (request.verified.event.id !== authRequest.eventId) {
              return yield* Effect.die(new Error("Verified event does not match eventId."));
            }

            ({ actor, stub, event } = request.verified);
          } else {
            const objects = env.EVENT_OBJECT;

            if (objects === undefined) {
              return yield* Effect.fail(new EventSignupEvidenceUnavailable({ reason: "binding", message: "Events are not available here." }));
            }

            const loadedActor = request.verifiedMember ?? (yield* Effect.provideContext(loadEventActor(access, transport, request.memberId), storeContext));

            if (!(loadedActor instanceof Response) && loadedActor.memberId !== request.memberId) {
              return yield* Effect.die(new Error("Verified actor does not match memberId."));
            }

            if (loadedActor instanceof Response) {
              const failure = yield* Effect.promise(() => membershipFailure(loadedActor));

              return yield* Effect.fail(failure.reason === "membership"
                ? new EventSignupEvidenceUnavailable(failure)
                : new EventSignupDenied(failure));
            }

            const loaded = yield* tryExternal(
              async () => {
                const targetStub = objects.getByName(authRequest.eventId);

                return { stub: targetStub, event: await targetStub.read() };
              },
              () => new EventSignupEvidenceUnavailable({ reason: "read", message: "The event could not be read. Try again." }),
            );

            if (loaded.event === null) {
              return yield* Effect.fail(new EventSignupDenied({ status: 404, reason: "not_found", message: "Event not found." }));
            }

            const loadedEvent = loaded.event;

            const allowed = yield* tryExternal(
              accessible(loadedEvent, access, transport, loadedActor),
              () => new EventSignupEvidenceUnavailable({ reason: "access", message: "Event access could not be checked. Try again." }),
            );

            if (!allowed) {
              return yield* Effect.fail(new EventSignupDenied({ status: 404, reason: "not_found", message: "Event not found." }));
            }

            actor = loadedActor;
            stub = loaded.stub;
            event = loaded.event;
          }

          authorized = { access, stub, event, actor };

          if (lookupOnly) return { actor, optionId: null, unresolvedOption: "Choose an event option." };

          if (authRequest.choice.kind === "withdraw") {
            return { actor, optionId: null };
          }

          const refusal = yield* Effect.provideContext(raidSignupRefusal(event, actor.memberId), storeContext).pipe(
            Effect.catch(failed => {
              const lease = findLeaseLost(failed);

              return lease !== null
                ? Effect.die(lease)
                : Effect.logError("event_signup_rank_read_failed", failed.operation).pipe(
                  Effect.andThen(Effect.fail(new EventSignupEvidenceUnavailable({ reason: "membership", message: "Guild membership could not be checked. Try again." }))),
                );
            }),
          );

          if (refusal !== null) return yield* Effect.fail(new EventSignupDenied({ status: 403, reason: "not_allowed", message: refusal.error }));

          if (request.character !== undefined && request.character.characterId !== authRequest.choice.characterId) {
            return yield* Effect.die(new Error("Selected character does not match the signup choice."));
          }

          if (optionMode === "exact") {
            const { option } = authRequest.choice;

            if (option === undefined) {
              return yield* Effect.die(new Error("Exact option mode requires an explicit option id."));
            }

            return { actor, optionId: option };
          }

          const option = signupOption(event, authRequest.choice.option);

          if ("error" in option) {
            return { actor, optionId: null, unresolvedOption: option.error };
          }

          return { actor, optionId: option.optionId };
        }),
      }),
      Context.add(EventSignupOwner, {
        apply: applyRequest => Effect.suspend(() => {
          const current = authorized;

          if (current === undefined) {
            return Effect.die(new Error("Signup owner ran before authorization succeeded."));
          }

          return tryExternal(
            async () => {
              const applied = applyRequest.replayOnly === true
                ? await current.stub.signup(
                  current.actor.memberId,
                  current.actor.displayName,
                  "",
                  applyRequest.now,
                  current.actor.roles,
                  undefined,
                  { operation: applyRequest.operation, replayOnly: true },
                )
                : await applyEventSignup(
                  current.access,
                  current.stub,
                  current.actor,
                  current.event,
                  applyRequest.optionId,
                  applyRequest.now,
                  request.source,
                  applyRequest.operation,
                  request.character,
                );

              if ("event" in applied) {
                saved = { event: applied.event, released: "released" in applied ? applied.released : false };
              }

              return applied;
            },
            (): EventSignupEvidenceUnavailable | EventSignupCommitUnknown => (applyRequest.replayOnly === true
              ? new EventSignupEvidenceUnavailable({ reason: "read", message: "The event could not be read. Try again." })
              : new EventSignupCommitUnknown({ message: "The signup change could not be confirmed." })),
          );
        }),
      }),
    );

    const result = yield* Effect.result(runEffect(eventSignup, {
      operationId: request.operationId,
      eventId: request.eventId,
      choice: lookupOnly ? { kind: "signup" } : request.choice,
    }, services));

    if (Result.isFailure(result)) {
      const decision = result.failure;

      if (decision instanceof InvalidInput) {
        return { kind: "invalid", error: decision };
      }

      if (decision.outcome === "refused") {
        if (lookupOnly && !decision.replayed && decision.reason !== "key_conflict") {
          return { kind: "invalid", error: new InvalidInput({ capability: eventSignupContract.name, message: decision.message }) };
        }

        return { kind: "refused", decision };
      }

      if (decision.outcome === "unavailable_evidence") {
        return { kind: "unavailable_evidence", decision, ...failure };
      }

      return { kind: "unknown_commit", decision, ...failure };
    }

    if (authorized === undefined || saved === undefined) {
      return yield* Effect.die(new Error("Signup capability succeeded without an applied owner snapshot."));
    }

    const { outcome, signup } = savedEventSignup(result.success, saved.event, saved.released);

    return {
      kind: "applied",
      decision: result.success,
      actor: authorized.actor,
      event: saved.event,
      released: saved.released,
      outcome,
      signup,
    };
  });
}

export function runEventSignup<R>(
  env: EventSignupServicesEnv,
  transport: DiscordFetch<R>,
  request: EventSignupActionRequest,
): Effect.Effect<EventSignupActionOutcome, never, EventAccessStore | R> {
  const mode = signupMode(request);

  if (!mode.lookupOnly && mode.invalidExact) {
    return Effect.succeed({ kind: "invalid", error: new InvalidInput({ capability: eventSignupContract.name, message: "Choose an event option." }) });
  }

  return executeEventSignup(env, transport, request, mode);
}
