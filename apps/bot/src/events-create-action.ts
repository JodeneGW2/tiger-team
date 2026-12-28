import type { EventRefusalStatus } from "./capabilities/event-refusal.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { D1Failed } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { EventRepeatStore } from "./stores/event-repeat-store.ts";
import { EventSeriesStore } from "./stores/event-series-store.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import { checkInput, InvalidInput, RequestTime, runEffect } from "./capabilities/contract.ts";
import {
  EventCreateAccess,
  EventCreateCommitUnknown,
  EventCreateDenied,
  EventCreateEvidenceUnavailable,
  EventCreatePartialCommit,
  EventCreateReplyLost,
  EventCreateRequest,
  eventCreate,
  type AuthorizedEventCreate,
  type EventCreateChannelPurpose,
  type EventCreateFailure,
  type EventCreateOutput,
  type EventCreateOwnerResult,
  type EventCreatePeekResult,
  type EventCreatePreparedOccurrence,
  type EventCreateRefusalReason,
  type EventCreateSeriesPeekResult,
  type EventCreateSeriesRequest,
  type EventCreateSource,
  type EventCreateUnavailableReason,
  type EventCreateWeekly,
  type EventCreateWriter,
} from "./capabilities/event-create.ts";
import {
  eventChannels,
  eventSettingsAllowed,
  handleEventStoreCause,
  loadEventActor,
  readEventError,
  type EventActionCause,
  type EventActor,
  type EventChannel,
  type EventMemberEnv,
  type EventOwnerFailure,
  type EventStoreFailure,
} from "./events-access.ts";
import { decodeEventInput, eventOccurrences, weeklyOccurrence, type EventChange, type EventInput, type GuildEvent } from "./events-domain.ts";
import type { EventNamespace, EventObjectStub } from "./events-object.ts";
import {
  beginEventRepeatCreate,
  confirmEventRepeatCreate,
  finishEventRepeatCreate,
  getEventRepeatCreate,
  loadRepeatRetryInput,
  summarizeEventRepeatCreate,
  type EventRepeatClaim,
  type EventRepeatResume,
  type EventRepeatSummary,
  type EventRepeatWriter,
  KEY_CONFLICT_MESSAGE,
  REPEAT_EXPIRED_MESSAGE,
  REPEAT_DELETED_MESSAGE,
  REPEAT_IN_PROGRESS_MESSAGE,
} from "./events-repeat.ts";
import { startEventSeries } from "./events-series.ts";

const MISSING_SECRET_MESSAGE = "Events are not available here.";

const MISSING_OBJECTS_MESSAGE = "Events are not available yet.";

const CHANNELS_UNAVAILABLE_MESSAGE = "Event channels could not be loaded. Try again.";

const SETTINGS_UNAVAILABLE_MESSAGE = "Event settings could not be checked. Try again.";

const OWNER_LOOKUP_MESSAGE = "The event owner could not be reached. Try again.";

const CREATE_UNCONFIRMED_MESSAGE = "The event creation could not be confirmed.";

const WEEKLY_UNCONFIRMED_MESSAGE = "The weekly raid creation could not be confirmed.";

const WEEKLY_PARTIAL_MESSAGE = "The weekly raid started before every due week was confirmed. Retry with the same request key.";

const WEEKLY_REPLY_LOST_MESSAGE = "The weekly raid was saved, but its confirmation reply was lost. Retry with the same request key.";

const WEEKLY_PENDING_MESSAGE = "The weekly raid started before its first event was confirmed. Retry with the same request key.";

const INVALID_REPEAT_MESSAGE = "A repeat date has an invalid or repeated local time. Check the dates and time zone.";

const REPEAT_NOT_FOUND_MESSAGE = "Incomplete repeating event not found.";

const REPEAT_CREATOR_ONLY_MESSAGE = "Only the officer who started this repeating event can resume it.";

const REPEAT_DISMISSED_MESSAGE = "This incomplete repeating event was dismissed.";

const OFFICER_ONLY_MESSAGE = "Only a current officer can manage events.";

const CHANNEL_FORBIDDEN_MESSAGE = "You cannot use this event channel.";

const HEX_ID_PATTERN = /^[a-f0-9]{16}$/u;

export type EventCreateStores = EventAccessStore | EventRepeatStore | EventSeriesStore;

export type EventCreateEnv = Omit<EventMemberEnv, "FORM_SECRET">
  & { readonly FORM_SECRET?: string | undefined; readonly EVENT_OBJECT?: EventNamespace | undefined };

export interface EventCreateActionRequest {
  readonly memberId: string;
  readonly verifiedMember?: EventActor | undefined;
  readonly channels?: readonly EventChannel[] | undefined;
  readonly input: EventInput;
  readonly key: string;
  readonly source: EventCreateSource;
  readonly now: string;
  readonly requireOfficer: boolean;
  readonly weekly?: EventCreateWeekly | undefined;
  readonly resumeRepeat?: EventRepeatResume | undefined;
}

export type EventCreateCause = EventActionCause;

export type EventCreateActionOutcome =
  | {
    readonly kind: "applied";
    readonly decision: EventCreateOutput;
    readonly actor: EventActor;
    readonly event: GuildEvent;
  }
  | {
    readonly kind: "refused";
    readonly decision: Extract<EventCreateFailure, { readonly outcome: "refused" }>;
  }
  | {
    readonly kind: "unavailable_evidence";
    readonly decision: Extract<EventCreateFailure, { readonly outcome: "unavailable_evidence" }>;
    readonly cause?: EventCreateCause;
  }
  | {
    readonly kind: "partial_commit";
    readonly decision: Extract<EventCreateFailure, { readonly outcome: "partial_commit" }>;
    readonly cause?: EventCreateCause;
  }
  | {
    readonly kind: "unknown_commit";
    readonly decision: Extract<EventCreateFailure, { readonly outcome: "unknown_commit" }>;
    readonly cause?: EventCreateCause;
  }
  | {
    readonly kind: "lost_reply";
    readonly decision: Extract<EventCreateFailure, { readonly outcome: "lost_reply" }>;
    readonly cause?: EventCreateCause;
  }
  | {
    readonly kind: "invalid";
    readonly error: InvalidInput;
  };

export type EventCreateChannelsLoad =
  | { readonly kind: "ok"; readonly channels: readonly EventChannel[] }
  | { readonly kind: "failed"; readonly outcome: Extract<EventCreateActionOutcome, { readonly kind: "unavailable_evidence" }> };

type ChannelsStep =
  | { readonly kind: "ok"; readonly channels: readonly EventChannel[] }
  | { readonly kind: "failed"; readonly cause: Error };

type SettingsStep =
  | { readonly kind: "ok" }
  | { readonly kind: "denied"; readonly status: 400 | 403; readonly message: string }
  | { readonly kind: "unavailable"; readonly message: string; readonly cause?: Error };

type CommitStep =
  | { readonly kind: "ok"; readonly value: EventChange }
  | { readonly kind: "unavailable"; readonly cause: EventOwnerFailure }
  | { readonly kind: "unknown"; readonly cause: EventOwnerFailure };

type PeekStep =
  | { readonly kind: "ok"; readonly value: EventChange }
  | { readonly kind: "missing" }
  | { readonly kind: "unavailable"; readonly cause: EventOwnerFailure | Error | EventStoreFailure };

type PeekSeriesStep =
  | PeekStep
  | { readonly kind: "pending" };

type SeriesStep =
  | { readonly kind: "ok"; readonly value: EventChange }
  | { readonly kind: "lost_reply"; readonly cause: EventStoreFailure }
  | { readonly kind: "partial"; readonly committedEventIds: readonly string[]; readonly failedEventId: string | undefined; readonly cause: EventStoreFailure }
  | { readonly kind: "unknown"; readonly cause: EventStoreFailure };

interface CreateCallCapture {
  actor?: EventActor | undefined;
  firstEvent?: GuildEvent | undefined;
  repeatClaim?: EventRepeatClaim | undefined;
  cause?: EventCreateCause | undefined;
}

function bindingUnavailable(source: EventCreateSource, message: string): Extract<EventCreateActionOutcome, { readonly kind: "unavailable_evidence" }> {
  return { kind: "unavailable_evidence", decision: { outcome: "unavailable_evidence", source, reason: "binding", message } };
}

const settle = <C, B>(cause: C, failed: (cause: C) => B): Effect.Effect<B> =>
  cause instanceof LeaseLost ? Effect.die(cause) : Effect.succeed(failed(cause));

const attemptStep = <A, B>(work: () => Promise<A>, done: (value: A) => B, failed: (cause: EventOwnerFailure) => B): Effect.Effect<B> =>
  Effect.tryPromise({ try: work, catch: cause => cause }).pipe(
    Effect.map(done),
    Effect.catch(cause => cause instanceof LeaseLost ? Effect.die(cause) : Effect.succeed(failed({ kind: "owner", cause }))),
  );

const fetchChannels = <R>(
  access: EventMemberEnv,
  transport: DiscordFetch<R>,
  actor: EventActor,
  purpose: EventCreateChannelPurpose,
): Effect.Effect<ChannelsStep, D1Failed, R> =>
  eventChannels(access, transport, actor, purpose).pipe(
    Effect.map((channels): ChannelsStep => ({ kind: "ok", channels })),
    Effect.catch(cause => cause instanceof LeaseLost
      ? Effect.fail(new D1Failed({ operation: "events-create-action.loadChannels", cause }))
      : Effect.succeed<ChannelsStep>({ kind: "failed", cause })),
  );

export const loadEventCreateChannels = <R>(
  env: EventCreateEnv,
  transport: DiscordFetch<R>,
  actor: EventActor,
  purpose: EventCreateChannelPurpose,
  source: EventCreateSource,
): Effect.Effect<EventCreateChannelsLoad, D1Failed, R> => {
  const secret = env.FORM_SECRET;

  if (secret === undefined || secret === "") return Effect.succeed({ kind: "failed", outcome: bindingUnavailable(source, MISSING_SECRET_MESSAGE) });

  if (env.EVENT_OBJECT === undefined) return Effect.succeed({ kind: "failed", outcome: bindingUnavailable(source, MISSING_OBJECTS_MESSAGE) });

  return Effect.map(fetchChannels({ ...env, FORM_SECRET: secret }, transport, actor, purpose), (loaded): EventCreateChannelsLoad => loaded.kind === "ok"
    ? { kind: "ok", channels: loaded.channels }
    : {
      kind: "failed",
      outcome: {
        kind: "unavailable_evidence",
        decision: { outcome: "unavailable_evidence", source, reason: "channels", message: CHANNELS_UNAVAILABLE_MESSAGE },
        cause: loaded.cause,
      },
    });
};

const verifySettings = <R>(
  access: EventMemberEnv,
  transport: DiscordFetch<R>,
  actor: EventActor,
  input: EventInput,
  channel: EventChannel | undefined,
): Effect.Effect<SettingsStep, never, R> =>
  Effect.gen(function* () {
    const refusal = yield* eventSettingsAllowed(access, transport, actor, input, channel);

    if (refusal === null) return { kind: "ok" } satisfies SettingsStep;
    const message = yield* Effect.promise(() => readEventError(refusal, "The event settings were refused."));

    if (refusal.status === 400 || refusal.status === 403) {
      return { kind: "denied", status: refusal.status, message } satisfies SettingsStep;
    }

    return { kind: "unavailable", message } satisfies SettingsStep;
  }).pipe(Effect.catch(cause => settle(cause, (error): SettingsStep => ({ kind: "unavailable", message: SETTINGS_UNAVAILABLE_MESSAGE, cause: error }))));

const stubOf = (objects: EventNamespace, eventId: string): Effect.Effect<EventObjectStub, EventOwnerFailure> =>
  Effect.try({ try: () => objects.getByName(eventId), catch: cause => cause }).pipe(
    Effect.catch(cause => cause instanceof LeaseLost ? Effect.die(cause) : Effect.fail({ kind: "owner" as const, cause })),
  );

const commitOccurrence = (
  objects: EventNamespace,
  eventId: string,
  occurrence: EventInput,
  actorId: string,
  now: string,
  repeat?: EventRepeatWriter | undefined,
): Effect.Effect<CommitStep> =>
  stubOf(objects, eventId).pipe(
    Effect.flatMap(stub => attemptStep(
      () => repeat === undefined ? stub.create(eventId, occurrence, actorId, now) : stub.create(eventId, occurrence, actorId, now, undefined, undefined, repeat),
      (value): CommitStep => ({ kind: "ok", value }),
      (cause): CommitStep => ({ kind: "unknown", cause }),
    )),
    Effect.catch(cause => settle(cause, (error): CommitStep => ({ kind: "unavailable", cause: error }))),
  );

function startSeriesTracked(
  objects: EventNamespace,
  input: EventInput,
  series: EventCreateSeriesRequest,
): Effect.Effect<SeriesStep, never, EventSeriesStore> {
  const committedEventIds: string[] = [];
  let readingFirst = false;
  let failedEventId: string | undefined;

  return startEventSeries(objects, series.actorId, input, series.until, series.key, series.now, (step, id) => {
    if (step === "saved") committedEventIds.push(id);
    failedEventId = step === "creating" ? id : undefined;
    readingFirst = step === "reading" && committedEventIds.includes(id);
  }).pipe(
    Effect.map((value): SeriesStep => ({ kind: "ok", value })),
    Effect.catchCause((cause): Effect.Effect<SeriesStep> => handleEventStoreCause(cause, (failure): Effect.Effect<SeriesStep> => {
      if (readingFirst) return Effect.succeed({ kind: "lost_reply", cause: failure });

      if (committedEventIds.length > 0) return Effect.succeed({ kind: "partial", committedEventIds, failedEventId, cause: failure });

      return Effect.succeed({ kind: "unknown", cause: failure });
    })),
  );
}

const peekOccurrence = (
  objects: EventNamespace,
  eventId: string,
  occurrence: EventInput,
  actorId: string,
  seriesId?: string,
): Effect.Effect<PeekStep> =>
  stubOf(objects, eventId).pipe(
    Effect.flatMap(stub => stub.peekCreate === undefined
      ? Effect.succeed<PeekStep>({ kind: "unavailable", cause: new Error("The event owner cannot verify the original creation input.") })
      : attemptStep(
        () => stub.peekCreate?.(eventId, occurrence, actorId, seriesId) ?? Promise.resolve(null),
        (existing): PeekStep => existing === null ? { kind: "missing" } : { kind: "ok", value: existing },
        (cause): PeekStep => ({ kind: "unavailable", cause }),
      )),
    Effect.catch(cause => settle(cause, (error): PeekStep => ({ kind: "unavailable", cause: error }))),
  );

function peekSeriesTracked(
  objects: EventNamespace,
  input: EventInput,
  series: EventCreateSeriesRequest,
): Effect.Effect<PeekSeriesStep, never, EventSeriesStore> {
  return Effect.gen(function*() {
    const row = yield* Effect.flatMap(EventSeriesStore, store => store.readSeries(series.seriesId));

    if (row === null) return { kind: "missing" } as const;
    const canonical = JSON.stringify(decodeEventInput(input));
    const stored = JSON.stringify(decodeEventInput(JSON.parse(row.input_json)));

    if (row.id !== series.seriesId || row.creator_id !== series.actorId || stored !== canonical || row.until_date !== series.until) {
      return { kind: "ok", value: { error: KEY_CONFLICT_MESSAGE, status: 409 } } as const;
    }

    const first = yield* peekOccurrence(objects, series.firstEventId, weeklyOccurrence(input, 0), series.actorId, series.seriesId);

    if (first.kind !== "missing") return first;

    if (row.status === "active" && row.next_index === 0) return { kind: "pending" } as const;

    return { kind: "ok", value: { error: "Event not found.", status: 404 } } as const;
  }).pipe(Effect.catchCause((cause): Effect.Effect<PeekSeriesStep> => handleEventStoreCause(cause, failure => Effect.succeed({ kind: "unavailable", cause: failure }))));
}

function makeWriter(
  objects: EventNamespace,
  actorId: string,
  input: EventInput,
  requestNow: string,
  startedWallMs: number,
  capture: CreateCallCapture,
  storeContext: Context.Context<EventCreateStores>,
  resumeRepeat?: EventRepeatResume | undefined,
): EventCreateWriter {
  const store = <A>(program: Effect.Effect<A, D1Failed, EventCreateStores>): Effect.Effect<A> =>
    Effect.provideContext(program, storeContext).pipe(Effect.catch(error => Effect.die(error.cause)));

  const runRepeatStep = <A extends { readonly kind: string }>(
    program: Effect.Effect<A, D1Failed, EventCreateStores>,
  ): Effect.Effect<A | { readonly kind: "unavailable"; readonly cause: EventStoreFailure }> =>
    Effect.provideContext(program, storeContext).pipe(
      Effect.catch(error => error.cause instanceof LeaseLost
        ? Effect.die(error.cause)
        : Effect.succeed({ kind: "unavailable" as const, cause: { kind: "store" as const, error } })),
    );

  const startedAtMs = Date.parse(requestNow);

  const leaseNow = (fallback: string): string => {
    if (!Number.isFinite(startedAtMs)) return fallback;
    const elapsed = Math.max(0, Date.now() - startedWallMs);

    return elapsed > 0 ? new Date(startedAtMs + elapsed).toISOString() : fallback;
  };

  return {
    prepareOccurrences: () => Effect.suspend(() => {
      let expanded: readonly EventInput[];

      try {
        expanded = eventOccurrences(input);
      } catch {
        return Effect.fail(new EventCreateDenied({ status: 400, reason: "invalid", message: INVALID_REPEAT_MESSAGE }));
      }

      if (resumeRepeat !== undefined && expanded.length !== resumeRepeat.occurrenceIds.length) {
        return Effect.fail(new EventCreateDenied({ status: 409, reason: "key_conflict", message: KEY_CONFLICT_MESSAGE }));
      }

      const isFiniteRepeat = expanded.length > 1;

      const prepared: readonly EventCreatePreparedOccurrence[] = expanded.map((occurrence, index) => {
        const resumedId = resumeRepeat?.occurrenceIds[index];

        const base: EventCreatePreparedOccurrence = {
          commit: (eventId, now) => Effect.suspend(() => {
            let repeatWriter: EventRepeatWriter | undefined;

            if (isFiniteRepeat) {
              const claim = capture.repeatClaim;

              if (claim === undefined) {
                return Effect.fail(new EventCreateEvidenceUnavailable({ reason: "owner_lookup", message: OWNER_LOOKUP_MESSAGE }));
              }

              if (claim.leaseOwner !== null) {
                repeatWriter = { batchId: claim.id, leaseOwner: claim.leaseOwner, resumed: claim.resumed };
              }
            }

            return commitOccurrence(objects, eventId, occurrence, actorId, now, repeatWriter).pipe(
              Effect.flatMap((step): Effect.Effect<EventCreateOwnerResult, EventCreateEvidenceUnavailable | EventCreateCommitUnknown> => {
                if (step.kind === "ok") {
                  if (index === 0 && "event" in step.value) capture.firstEvent = step.value.event;

                  return Effect.succeed(step.value);
                }

                capture.cause = step.cause;

                if (step.kind === "unavailable") {
                  return Effect.fail(new EventCreateEvidenceUnavailable({ reason: "owner_lookup", message: OWNER_LOOKUP_MESSAGE }));
                }

                return Effect.fail(new EventCreateCommitUnknown({ scope: "occurrence", message: CREATE_UNCONFIRMED_MESSAGE }));
              }),
            );
          }),
          peek: eventId => peekOccurrence(objects, eventId, occurrence, actorId).pipe(
            Effect.flatMap((step): Effect.Effect<EventCreatePeekResult, EventCreateEvidenceUnavailable> => {
              if (step.kind === "missing") return Effect.succeed(null);

              if (step.kind === "ok") {
                if (index === 0 && "event" in step.value) capture.firstEvent = step.value.event;

                return Effect.succeed(step.value);
              }

              capture.cause = step.cause;

              return Effect.fail(new EventCreateEvidenceUnavailable({ reason: "owner_lookup", message: OWNER_LOOKUP_MESSAGE }));
            }),
          ),
        };

        return resumedId === undefined ? base : { ...base, eventId: resumedId };
      });

      return Effect.succeed(prepared);
    }),
    startRepeat: repeat => runRepeatStep(beginEventRepeatCreate(objects, {
      actorId: repeat.actorId,
      key: repeat.key,
      input,
      occurrenceIds: repeat.eventIds,
      now: repeat.now,
      resume: resumeRepeat,
    })).pipe(Effect.flatMap((step): Effect.Effect<void, EventCreateDenied | EventCreateEvidenceUnavailable> => {
      if (step.kind === "ok") {
        capture.repeatClaim = step.claim;

        return Effect.void;
      }

      if (step.kind === "denied") {
        return Effect.fail(new EventCreateDenied({ status: step.status, reason: step.reason, message: step.message }));
      }

      capture.cause = step.cause;

      return Effect.fail(new EventCreateEvidenceUnavailable({ reason: "owner_lookup", message: OWNER_LOOKUP_MESSAGE }));
    })),
    confirmRepeat: repeat => Effect.suspend(() => {
      const claim = capture.repeatClaim;

      if (claim === undefined) {
        return Effect.fail(new EventCreateEvidenceUnavailable({ reason: "owner_lookup", message: OWNER_LOOKUP_MESSAGE }));
      }

      return runRepeatStep(confirmEventRepeatCreate(claim, leaseNow(repeat.now))).pipe(
        Effect.flatMap((step): Effect.Effect<void, EventCreateDenied | EventCreateEvidenceUnavailable> => {
          if (step.kind === "ok") return Effect.void;

          if (step.kind === "denied") {
            return Effect.fail(new EventCreateDenied({ status: step.status, reason: step.reason, message: step.message }));
          }

          capture.cause = step.cause;

          return Effect.fail(new EventCreateEvidenceUnavailable({ reason: "owner_lookup", message: OWNER_LOOKUP_MESSAGE }));
        }),
      );
    }),
    finishRepeat: repeat => Effect.suspend(() => {
      const claim = capture.repeatClaim;

      if (claim === undefined) return Effect.void;

      return store(finishEventRepeatCreate(claim, { ...repeat, now: leaseNow(repeat.now) }));
    }),
    startSeries: series => Effect.provideContext(startSeriesTracked(objects, input, series), storeContext).pipe(
      Effect.flatMap((step): Effect.Effect<EventCreateOwnerResult, EventCreateCommitUnknown | EventCreateReplyLost | EventCreatePartialCommit> => {
        if (step.kind === "ok") {
          if ("event" in step.value) capture.firstEvent = step.value.event;

          return Effect.succeed(step.value);
        }

        capture.cause = step.cause;

        if (step.kind === "lost_reply") {
          return Effect.fail(new EventCreateReplyLost({ scope: "series", message: WEEKLY_REPLY_LOST_MESSAGE }));
        }

        if (step.kind === "partial") {
          const base = {
            committedEventIds: [...step.committedEventIds],
            failedIndex: step.committedEventIds.length,
            failureKind: "unknown_commit" as const,
            message: WEEKLY_PARTIAL_MESSAGE,
          };

          return Effect.fail(new EventCreatePartialCommit(
            step.failedEventId === undefined ? base : { ...base, failedEventId: step.failedEventId },
          ));
        }

        return Effect.fail(new EventCreateCommitUnknown({ scope: "series", message: WEEKLY_UNCONFIRMED_MESSAGE }));
      }),
    ),
    peekSeries: series => Effect.provideContext(peekSeriesTracked(objects, input, series), storeContext).pipe(
      Effect.flatMap((step): Effect.Effect<EventCreateSeriesPeekResult, EventCreateEvidenceUnavailable> => {
        if (step.kind === "missing") return Effect.succeed(null);

        if (step.kind === "pending") return Effect.succeed({ pending: true, message: WEEKLY_PENDING_MESSAGE });

        if (step.kind === "ok") {
          if ("event" in step.value) capture.firstEvent = step.value.event;

          return Effect.succeed(step.value);
        }

        capture.cause = step.cause;

        return Effect.fail(new EventCreateEvidenceUnavailable({ reason: "owner_lookup", message: OWNER_LOOKUP_MESSAGE }));
      }),
    ),
  };
}

function resolveActor<R>(
  access: EventMemberEnv,
  transport: DiscordFetch<R>,
  request: EventCreateActionRequest,
): Effect.Effect<EventActor, EventCreateDenied | EventCreateEvidenceUnavailable, EventAccessStore | R> {
  if (request.verifiedMember !== undefined) {
    if (request.verifiedMember.memberId !== request.memberId) {
      return Effect.die(new Error("Verified actor does not match memberId."));
    }

    return Effect.succeed(request.verifiedMember);
  }

  return Effect.gen(function*() {
    const loaded = yield* loadEventActor(access, transport, request.memberId);

    if (loaded instanceof Response) {
      const message = yield* Effect.promise(() => readEventError(loaded));

      if (loaded.status === 401) return yield* Effect.fail(new EventCreateDenied({ status: 401, reason: "unauthorized", message }));

      if (loaded.status === 403) return yield* Effect.fail(new EventCreateDenied({ status: 403, reason: "not_allowed", message }));

      return yield* Effect.fail(new EventCreateEvidenceUnavailable({ reason: "membership", message }));
    }

    if (loaded.memberId !== request.memberId) {
      return yield* Effect.die(new Error("Verified actor does not match memberId."));
    }

    return loaded;
  });
}

function authorizeCreate<R>(
  env: EventCreateEnv,
  transport: DiscordFetch<R>,
  request: EventCreateActionRequest,
  startedWallMs: number,
  capture: CreateCallCapture,
  storeContext: Context.Context<EventCreateStores | R>,
): Effect.Effect<AuthorizedEventCreate, EventCreateDenied | EventCreateEvidenceUnavailable> {
  const secret = env.FORM_SECRET;

  if (secret === undefined || secret === "") {
    return Effect.fail(new EventCreateEvidenceUnavailable({ reason: "binding", message: MISSING_SECRET_MESSAGE }));
  }

  const access: EventMemberEnv = { ...env, FORM_SECRET: secret };

  return Effect.provideContext(resolveActor(access, transport, request), storeContext).pipe(
    Effect.map((actor): AuthorizedEventCreate => {
      capture.actor = actor;
      let loadedChannels: readonly EventChannel[] | undefined = request.channels;

      return {
        actor,
        requireOwner: () => env.EVENT_OBJECT === undefined
          ? Effect.fail(new EventCreateEvidenceUnavailable({ reason: "binding", message: MISSING_OBJECTS_MESSAGE }))
          : Effect.succeed(makeWriter(env.EVENT_OBJECT, actor.memberId, request.input, request.now, startedWallMs, capture, storeContext, request.resumeRepeat)),
        loadChannels: channelsRequest => loadedChannels !== undefined
          ? Effect.succeed(loadedChannels)
          : fetchChannels(access, transport, actor, channelsRequest.purpose).pipe(
            Effect.provideContext(storeContext),
            Effect.catch(failed => Effect.die(failed.cause)),
            Effect.flatMap(step => {
              if (step.kind === "failed") {
                capture.cause = step.cause;

                return Effect.fail(new EventCreateEvidenceUnavailable({ reason: "channels", message: CHANNELS_UNAVAILABLE_MESSAGE }));
              }

              loadedChannels = step.channels;

              return Effect.succeed(step.channels);
            }),
          ),
        checkSettings: settingsRequest => verifySettings(
          access,
          transport,
          actor,
          request.input,
          loadedChannels?.find(channel => channel.id === settingsRequest.channel.id),
        ).pipe(Effect.provideContext(storeContext), Effect.flatMap((step): Effect.Effect<void, EventCreateDenied | EventCreateEvidenceUnavailable> => {
          if (step.kind === "ok") return Effect.void;

          if (step.kind === "denied") {
            return Effect.fail(new EventCreateDenied({
              status: step.status,
              reason: step.status === 400 ? "invalid" : "not_allowed",
              message: step.message,
            }));
          }

          capture.cause = step.cause;

          return Effect.fail(new EventCreateEvidenceUnavailable({ reason: "settings", message: step.message }));
        })),
      };
    }),
  );
}

const createPayload = (request: EventCreateActionRequest) => ({
  key: request.key,
  kind: request.input.kind,
  unofficial: request.input.unofficial,
  optional: request.input.optional === true,
  startsAt: request.input.startsAt,
  channelId: request.input.channelId,
  weekly: request.weekly ?? null,
});

function executeEventCreate<R>(
  env: EventCreateEnv,
  transport: DiscordFetch<R>,
  request: EventCreateActionRequest,
): Effect.Effect<EventCreateActionOutcome, never, EventCreateStores | R> {
  return Effect.gen(function*() {
    const storeContext = yield* Effect.context<EventCreateStores | R>();
    const capture: CreateCallCapture = {};
    const startedWallMs = Date.now();

    const services = Context.make(EventCreateRequest, {
      source: request.source,
      requireOfficer: request.requireOfficer,
      channelConfig: {
        officialRaidsChannelId: env.DISCORD_RAID_SIGNUPS_CHANNEL_ID,
        optionalRaidsChannelId: env.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID,
      },
    }).pipe(
      Context.add(RequestTime, { now: request.now }),
      Context.add(EventCreateAccess, {
        authorize: () => authorizeCreate(env, transport, request, startedWallMs, capture, storeContext),
      }),
    );

    const result = yield* Effect.result(runEffect(eventCreate, createPayload(request), services));

    if (Result.isFailure(result)) {
      const decision = result.failure;

      if (decision instanceof InvalidInput) return { kind: "invalid", error: decision };

      if (decision.outcome === "refused") return { kind: "refused", decision };

      if (decision.outcome === "unavailable_evidence") {
        return capture.cause !== undefined
          ? { kind: "unavailable_evidence", decision, cause: capture.cause }
          : { kind: "unavailable_evidence", decision };
      }

      if (decision.outcome === "partial_commit") {
        return capture.cause !== undefined
          ? { kind: "partial_commit", decision, cause: capture.cause }
          : { kind: "partial_commit", decision };
      }

      if (decision.outcome === "unknown_commit") {
        return capture.cause !== undefined
          ? { kind: "unknown_commit", decision, cause: capture.cause }
          : { kind: "unknown_commit", decision };
      }

      return capture.cause !== undefined
        ? { kind: "lost_reply", decision, cause: capture.cause }
        : { kind: "lost_reply", decision };
    }

    if (capture.actor === undefined) {
      return yield* Effect.die(new Error("Create capability succeeded without an authorized actor snapshot."));
    }

    if (capture.firstEvent === undefined) {
      return yield* Effect.die(new Error("Create capability succeeded without a saved owner snapshot."));
    }

    if (capture.firstEvent.id !== result.success.eventId || capture.firstEvent.seriesId !== result.success.seriesId) {
      return yield* Effect.die(new Error("Create capability succeeded with a mismatched owner snapshot."));
    }

    return {
      kind: "applied",
      decision: result.success,
      actor: capture.actor,
      event: capture.firstEvent,
    };
  });
}

export function runEventCreate<R>(
  env: EventCreateEnv,
  transport: DiscordFetch<R>,
  request: EventCreateActionRequest,
): Effect.Effect<EventCreateActionOutcome, never, EventCreateStores | R> {
  const invalid = checkInput(eventCreate.contract, createPayload(request));

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return executeEventCreate(env, transport, request);
}

export interface EventRepeatRetryRequest {
  readonly memberId: string;
  readonly verifiedMember?: EventActor | undefined;
  readonly batchId: string;
  readonly source: EventCreateSource;
  readonly now: string;
}

export type EventRepeatRetryOutcome =
  | { readonly kind: "applied"; readonly event: GuildEvent; readonly eventIds: readonly string[]; readonly repeat: EventRepeatSummary }
  | { readonly kind: "already_completed"; readonly repeat: EventRepeatSummary }
  | { readonly kind: "refused"; readonly status: EventRefusalStatus; readonly reason: EventCreateRefusalReason; readonly message: string }
  | { readonly kind: "partial_commit"; readonly decision: Extract<EventCreateFailure, { readonly outcome: "partial_commit" }>; readonly repeat?: EventRepeatSummary | undefined; readonly cause?: EventCreateCause }
  | { readonly kind: "unavailable_evidence"; readonly reason: EventCreateUnavailableReason; readonly message: string; readonly cause?: EventCreateCause }
  | { readonly kind: "unknown_commit"; readonly message: string; readonly cause?: EventCreateCause }
  | { readonly kind: "lost_reply"; readonly message: string; readonly cause?: EventCreateCause };

function readRepeatSummaryBestEffort(
  batchId: string,
  actorId: string,
  now: string,
): Effect.Effect<EventRepeatSummary | undefined, never, EventRepeatStore> {
  return getEventRepeatCreate(batchId).pipe(
    Effect.map(refreshed => refreshed === null ? undefined : summarizeEventRepeatCreate(refreshed, actorId, now)),
    Effect.catch(error => error.cause instanceof LeaseLost ? Effect.die(error.cause) : Effect.succeed(undefined)),
  );
}

export function retryEventRepeatCreate(
  env: EventCreateEnv,
  transport: DiscordFetch,
  request: EventRepeatRetryRequest,
): Effect.Effect<EventRepeatRetryOutcome, never, EventCreateStores> {
  const nowMs = Date.parse(request.now);

  if (!Number.isFinite(nowMs)) return Effect.die(new RangeError("Request time is invalid."));

  if (!HEX_ID_PATTERN.test(request.batchId)) {
    return Effect.succeed({ kind: "refused", status: 404, reason: "not_found", message: REPEAT_NOT_FOUND_MESSAGE });
  }

  const secret = env.FORM_SECRET;

  if (secret === undefined || secret === "") {
    return Effect.succeed({ kind: "unavailable_evidence", reason: "binding", message: MISSING_SECRET_MESSAGE });
  }

  if (env.EVENT_OBJECT === undefined) {
    return Effect.succeed({ kind: "unavailable_evidence", reason: "binding", message: MISSING_OBJECTS_MESSAGE });
  }

  if (request.verifiedMember !== undefined && request.verifiedMember.memberId !== request.memberId) {
    return Effect.die(new Error("Verified actor does not match memberId."));
  }

  if (request.verifiedMember !== undefined && !request.verifiedMember.canManage) {
    return Effect.succeed({ kind: "refused", status: 403, reason: "not_allowed", message: OFFICER_ONLY_MESSAGE });
  }

  const access: EventMemberEnv = { ...env, FORM_SECRET: secret };

  return Effect.gen(function*() {
    let actor: EventActor;

    if (request.verifiedMember !== undefined) {
      actor = request.verifiedMember;
    } else {
      const loadedActor = yield* loadEventActor(access, transport, request.memberId);

      if (loadedActor instanceof Response) {
        const message = yield* Effect.promise(() => readEventError(loadedActor));

        if (loadedActor.status === 401) return { kind: "refused", status: 401, reason: "unauthorized", message };

        if (loadedActor.status === 403) return { kind: "refused", status: 403, reason: "not_allowed", message };

        return { kind: "unavailable_evidence", reason: "membership", message };
      }

      if (loadedActor.memberId !== request.memberId) {
        return yield* Effect.die(new Error("Verified actor does not match memberId."));
      }

      actor = loadedActor;
    }

    if (!actor.canManage) {
      return { kind: "refused", status: 403, reason: "not_allowed", message: OFFICER_ONLY_MESSAGE };
    }

    const recordStep = yield* getEventRepeatCreate(request.batchId).pipe(
      Effect.map(record => ({ ok: true as const, record })),
      Effect.catch(error => error.cause instanceof LeaseLost
        ? Effect.die(error.cause)
        : Effect.succeed({ ok: false as const, cause: { kind: "store" as const, error } })),
    );

    if (!recordStep.ok) {
      return { kind: "unavailable_evidence", reason: "owner_lookup", message: OWNER_LOOKUP_MESSAGE, cause: recordStep.cause };
    }

    const { record } = recordStep;

    if (record === null) {
      return { kind: "refused", status: 404, reason: "not_found", message: REPEAT_NOT_FOUND_MESSAGE };
    }

    const loadedChannels = yield* loadEventCreateChannels(env, transport, actor, "manage", request.source).pipe(Effect.catch(failed => Effect.die(failed.cause)));

    if (loadedChannels.kind === "failed") {
      return "cause" in loadedChannels.outcome && loadedChannels.outcome.cause !== undefined
        ? { kind: "unavailable_evidence", reason: loadedChannels.outcome.decision.reason, message: loadedChannels.outcome.decision.message, cause: loadedChannels.outcome.cause }
        : { kind: "unavailable_evidence", reason: loadedChannels.outcome.decision.reason, message: loadedChannels.outcome.decision.message };
    }

    if (!loadedChannels.channels.some(channel => channel.id === record.channelId)) {
      return record.creatorId === actor.memberId
        ? { kind: "refused", status: 403, reason: "not_allowed", message: CHANNEL_FORBIDDEN_MESSAGE }
        : { kind: "refused", status: 404, reason: "not_found", message: REPEAT_NOT_FOUND_MESSAGE };
    }

    if (record.creatorId !== actor.memberId) {
      return { kind: "refused", status: 403, reason: "not_allowed", message: REPEAT_CREATOR_ONLY_MESSAGE };
    }

    if (record.status === "completed") {
      return { kind: "already_completed", repeat: summarizeEventRepeatCreate(record, actor.memberId, request.now) };
    }

    if (record.status === "expired") {
      return { kind: "refused", status: 400, reason: "invalid", message: REPEAT_EXPIRED_MESSAGE };
    }

    if (record.status === "deleted") {
      return { kind: "refused", status: 410, reason: "gone", message: REPEAT_DELETED_MESSAGE };
    }

    if (record.status === "conflict") {
      return { kind: "refused", status: 409, reason: "key_conflict", message: KEY_CONFLICT_MESSAGE };
    }

    if (record.status === "dismissed") {
      return { kind: "refused", status: 409, reason: "conflict", message: REPEAT_DISMISSED_MESSAGE };
    }

    const firstStartsMs = Date.parse(record.firstStartsAt);

    if (!Number.isFinite(firstStartsMs) || firstStartsMs <= nowMs) {
      return { kind: "refused", status: 400, reason: "invalid", message: REPEAT_EXPIRED_MESSAGE };
    }

    if (record.leaseUntil !== null && record.leaseUntil > nowMs) {
      return { kind: "refused", status: 409, reason: "conflict", message: REPEAT_IN_PROGRESS_MESSAGE };
    }

    const loadedInput = yield* Effect.promise(() => loadRepeatRetryInput(record));

    if (loadedInput.kind === "corrupt") {
      return { kind: "unavailable_evidence", reason: "owner_lookup", message: loadedInput.message };
    }

    const outcome = yield* runEventCreate(env, transport, {
      memberId: actor.memberId,
      verifiedMember: actor,
      channels: loadedChannels.channels,
      input: loadedInput.input,
      key: record.id,
      source: request.source,
      now: request.now,
      requireOfficer: true,
      resumeRepeat: loadedInput.resume,
    });

    return yield* Match.value(outcome).pipe(
      Match.discriminatorsExhaustive("kind")({
        applied: (current): Effect.Effect<EventRepeatRetryOutcome, never, EventRepeatStore> => Effect.map(
          readRepeatSummaryBestEffort(record.id, actor.memberId, request.now),
          refreshed => ({ kind: "applied" as const, event: current.event, eventIds: current.decision.eventIds, repeat: refreshed ?? summarizeEventRepeatCreate(record, actor.memberId, request.now) }),
        ),
        partial_commit: (current): Effect.Effect<EventRepeatRetryOutcome, never, EventRepeatStore> => Effect.map(
          readRepeatSummaryBestEffort(record.id, actor.memberId, request.now),
          refreshed => {
            const base = { kind: "partial_commit" as const, decision: current.decision };
            const withRepeat = refreshed === undefined ? base : { ...base, repeat: refreshed };

            return "cause" in current && current.cause !== undefined ? { ...withRepeat, cause: current.cause } : withRepeat;
          },
        ),
        refused: (current): Effect.Effect<EventRepeatRetryOutcome> => Effect.succeed({ kind: "refused" as const, status: current.decision.status, reason: current.decision.reason, message: current.decision.message }),
        unavailable_evidence: (current): Effect.Effect<EventRepeatRetryOutcome> => Effect.succeed("cause" in current && current.cause !== undefined
          ? { kind: "unavailable_evidence" as const, reason: current.decision.reason, message: current.decision.message, cause: current.cause }
          : { kind: "unavailable_evidence" as const, reason: current.decision.reason, message: current.decision.message }),
        unknown_commit: (current): Effect.Effect<EventRepeatRetryOutcome> => Effect.succeed("cause" in current && current.cause !== undefined
          ? { kind: "unknown_commit" as const, message: current.decision.message, cause: current.cause }
          : { kind: "unknown_commit" as const, message: current.decision.message }),
        lost_reply: (current): Effect.Effect<EventRepeatRetryOutcome> => Effect.succeed("cause" in current && current.cause !== undefined
          ? { kind: "lost_reply" as const, message: current.decision.message, cause: current.cause }
          : { kind: "lost_reply" as const, message: current.decision.message }),
        invalid: (): Effect.Effect<EventRepeatRetryOutcome> => Effect.succeed({ kind: "unavailable_evidence" as const, reason: "owner_lookup" as const, message: "The saved repeat event settings are invalid." }),
      }),
    );
  });
}
