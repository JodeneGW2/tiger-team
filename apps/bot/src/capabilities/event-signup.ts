import { EventRefusalStatus, OwnerRefusalStatus, ownerReasons } from "./event-refusal.ts";
import { positiveInt } from "@tiger/core/schema";
import { EventId } from "./events-inputs.ts";
import { Hex } from "effect/encoding";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { RequestTime, defineContract, implement, strictFields } from "./contract.ts";
import { trimmedResult } from "./effect-parameters.ts";
import type { RunMember } from "./events.ts";

const DIGEST_VERSION = "event-signup:v1";

export const MAX_EVENT_SIGNUP_OPERATION_ID = 140;

export const EVENT_SIGNUP_OPERATION_NOT_FOUND = "Signup operation not found.";

export const EVENT_SIGNUP_SOURCES = ["raid_card", "command", "reminder", "chat", "website", "activity", "addon"] as const;

export const EventSignupSource = Schema.Literals(EVENT_SIGNUP_SOURCES);

export type EventSignupSource = typeof EventSignupSource.Type;

const OperationId = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_EVENT_SIGNUP_OPERATION_ID),
  Schema.isPattern(/^[^\s\p{Cc}]+$/u),
);

const OptionText = Schema.String.check(Schema.isPattern(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u)).pipe(Schema.decodeTo(
  Schema.String.check(trimmedResult, Schema.isMinLength(1), Schema.isMaxLength(60)),
  SchemaTransformation.trim(),
));

const CharacterId = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999_999_999_999 }));

const ScopedOperationId = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(160));

const OperationDigest = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(128));

export const SignupChoice = Schema.Struct({
  kind: Schema.Literal("signup"),
  option: Schema.optionalKey(OptionText),
  characterId: Schema.optionalKey(CharacterId),
});

export const WithdrawChoice = Schema.Struct({
  kind: Schema.Literal("withdraw"),
});

export const EventSignupChoice = Schema.Union([SignupChoice, WithdrawChoice]);

export type EventSignupChoice = typeof EventSignupChoice.Type;

export const EventSignupInput = Schema.Struct({
  operationId: OperationId,
  eventId: EventId,
  choice: EventSignupChoice,
});

export type EventSignupInput = typeof EventSignupInput.Type;

export const EventSignupOperation = Schema.Struct({
  id: ScopedOperationId,
  digest: OperationDigest,
});

export type EventSignupOperation = typeof EventSignupOperation.Type;

export function legacySignupRequestId(source: EventSignupSource, operation: EventSignupOperation): string | null {
  if (!Schema.is(EventSignupOperation)(operation)) return null;

  if (source !== "addon" && source !== "website" && source !== "activity") return operation.id;
  const prefix = `${source}:`;

  return operation.id.startsWith(prefix) ? operation.id.slice(prefix.length) : null;
}

const seatFields = {
  optionId: Schema.String,
  joinedAt: Schema.String,
  sequence: Schema.Int,
};

export const EventSignupReceiptSeat = Schema.Struct({
  ...seatFields,
  status: Schema.Literals(["confirmed", "waiting"]),
});

export type EventSignupReceiptSeat = typeof EventSignupReceiptSeat.Type;

const ConfirmedSeat = Schema.Struct({ ...seatFields, status: Schema.Literal("confirmed") });

const WaitingSeat = Schema.Struct({ ...seatFields, status: Schema.Literal("waiting") });

const appliedReceiptFields = {
  outcome: Schema.Literal("applied"),
  decisionSeq: positiveInt,
  eventVersion: positiveInt,
  optionLabel: Schema.NullOr(Schema.String),
  unofficial: Schema.Boolean,
  previous: Schema.NullOr(EventSignupReceiptSeat),
};

const ConfirmedReceipt = Schema.Struct({ ...appliedReceiptFields, changed: Schema.Literal(true), after: ConfirmedSeat });

const WaitingReceipt = Schema.Struct({ ...appliedReceiptFields, changed: Schema.Literal(true), after: WaitingSeat });

const WithdrawnReceipt = Schema.Struct({ ...appliedReceiptFields, changed: Schema.Literal(true), optionLabel: Schema.Null, after: Schema.Null });

const UnchangedReceipt = Schema.Struct({ ...appliedReceiptFields, changed: Schema.Literal(false), after: Schema.NullOr(EventSignupReceiptSeat) });

export const EventSignupRefusalReason = Schema.Literals([
  "invalid",
  "unauthorized",
  "not_allowed",
  "not_found",
  "conflict",
  "key_conflict",
  "gone",
]);

export type EventSignupRefusalReason = typeof EventSignupRefusalReason.Type;

export const EventSignupRefusedReceipt = Schema.Struct({
  outcome: Schema.Literal("refused"),
  decisionSeq: positiveInt,
  eventVersion: positiveInt,
  changed: Schema.Literal(false),
  error: Schema.String,
  status: OwnerRefusalStatus,
});

export type EventSignupRefusedReceipt = typeof EventSignupRefusedReceipt.Type;

export interface EventSignupAppliedReceipt {
  readonly outcome: "applied";
  readonly decisionSeq: number;
  readonly eventVersion: number;
  readonly changed: boolean;
  readonly optionLabel: string | null;
  readonly unofficial: boolean;
  readonly previous: EventSignupReceiptSeat | null;
  readonly after: EventSignupReceiptSeat | null;
}

export type EventSignupReceipt = EventSignupAppliedReceipt | EventSignupRefusedReceipt;

const decisionFields = {
  eventId: EventId,
  source: EventSignupSource,
  operation: EventSignupOperation,
  replayed: Schema.Boolean,
};

export const ConfirmedEventSignup = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("confirmed"),
  receipt: ConfirmedReceipt,
  characterId: Schema.optionalKey(CharacterId),
});

export const WaitingEventSignup = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("waiting"),
  receipt: WaitingReceipt,
  characterId: Schema.optionalKey(CharacterId),
});

export const WithdrawnEventSignup = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("withdrawn"),
  receipt: WithdrawnReceipt,
});

export const UnchangedEventSignup = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("unchanged"),
  receipt: UnchangedReceipt,
  characterId: Schema.optionalKey(CharacterId),
});

export const EventSignupOutput = Schema.Union([
  ConfirmedEventSignup,
  WaitingEventSignup,
  WithdrawnEventSignup,
  UnchangedEventSignup,
]);

export type EventSignupOutput = typeof EventSignupOutput.Type;

export const RefusedEventSignup = Schema.Struct({
  outcome: Schema.Literal("refused"),
  eventId: EventId,
  source: EventSignupSource,
  reason: EventSignupRefusalReason,
  status: EventRefusalStatus,
  message: Schema.String,
  replayed: Schema.Boolean,
  operation: Schema.optionalKey(EventSignupOperation),
  receipt: Schema.optionalKey(EventSignupRefusedReceipt),
});

export const UnavailableEvidenceEventSignup = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  eventId: EventId,
  source: EventSignupSource,
  message: Schema.String,
  operation: Schema.optionalKey(EventSignupOperation),
});

export const UnknownCommitEventSignup = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  eventId: EventId,
  source: EventSignupSource,
  message: Schema.String,
  operation: EventSignupOperation,
});

export const EventSignupFailure = Schema.Union([
  RefusedEventSignup,
  UnavailableEvidenceEventSignup,
  UnknownCommitEventSignup,
]);

export type EventSignupFailure = typeof EventSignupFailure.Type;

export interface EventSignupAuthorizationRequest {
  readonly eventId: string;
  readonly choice: EventSignupChoice;
  readonly source: EventSignupSource;
  readonly now: string;
}

export type AuthorizedEventSignup =
  | {
    readonly actor: RunMember;
    readonly optionId: string | null;
    readonly unresolvedOption?: undefined;
  }
  | {
    readonly actor: RunMember;
    readonly optionId: null;
    readonly unresolvedOption: string;
  };

export interface EventSignupApplyRequest {
  readonly eventId: string;
  readonly memberId: string;
  readonly displayName: string;
  readonly optionId: string | null;
  readonly now: string;
  readonly roles: readonly string[];
  readonly operation: EventSignupOperation;
  readonly replayOnly?: boolean | undefined;
}

export interface EventSignupOwnerSnapshot {
  readonly id: string;
  readonly version: number;
}

export type EventSignupOwnerResult =
  | {
    readonly event: EventSignupOwnerSnapshot;
    readonly receipt?: EventSignupReceipt | undefined;
    readonly replayed?: boolean | undefined;
  }
  | {
    readonly error: string;
    readonly status: OwnerRefusalStatus;
    readonly conflict?: "key_conflict" | undefined;
    readonly receipt?: EventSignupReceipt | undefined;
    readonly replayed?: boolean | undefined;
  };

export class EventSignupDenied extends Schema.TaggedError<EventSignupDenied>()("EventSignupDenied", {
  status: EventRefusalStatus,
  reason: EventSignupRefusalReason,
  message: Schema.String,
}) {}

export const EventSignupUnavailableReason = Schema.Literals(["binding", "membership", "read", "access"]);

export class EventSignupEvidenceUnavailable extends Schema.TaggedError<EventSignupEvidenceUnavailable>()("EventSignupEvidenceUnavailable", {
  reason: EventSignupUnavailableReason,
  message: Schema.String,
}) {}

export class EventSignupCommitUnknown extends Schema.TaggedError<EventSignupCommitUnknown>()("EventSignupCommitUnknown", {
  message: Schema.Literal("The signup change could not be confirmed."),
}) {}

export class EventSignupRequest extends Context.Service<EventSignupRequest, {
  readonly source: EventSignupSource;
  readonly legacyOperation?: EventSignupOperation | undefined;
}>()("tiger/capabilities/EventSignupRequest") {}

export class EventSignupAuthorization extends Context.Service<EventSignupAuthorization, {
  readonly authorize: (
    request: EventSignupAuthorizationRequest,
  ) => Effect.Effect<AuthorizedEventSignup, EventSignupDenied | EventSignupEvidenceUnavailable>;
}>()("tiger/capabilities/EventSignupAuthorization") {}

export class EventSignupOwner extends Context.Service<EventSignupOwner, {
  readonly apply: (
    request: EventSignupApplyRequest,
  ) => Effect.Effect<EventSignupOwnerResult, EventSignupEvidenceUnavailable | EventSignupCommitUnknown>;
}>()("tiger/capabilities/EventSignupOwner") {}

export const eventSignupContract = defineContract({
  name: "event_signup",
  description: "Record or withdraw the authenticated caller's signup for one event through its synchronous durable owner.",
  input: EventSignupInput,
  decodeOptions: strictFields,
  output: EventSignupOutput,
  failure: EventSignupFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

export async function eventSignupOperation(memberId: string, source: EventSignupSource, input: EventSignupInput): Promise<EventSignupOperation> {
  const option = input.choice.kind === "signup" ? input.choice.option ?? null : null;
  const characterId = input.choice.kind === "signup" ? input.choice.characterId ?? null : null;
  const payload = JSON.stringify([DIGEST_VERSION, memberId, source, input.eventId, input.choice.kind, option, characterId]);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload)));

  const digest = Hex.encode(bytes);

  return { id: `${source}:${input.operationId}`, digest };
}

type ResolvedSignupTarget =
  | { readonly replayOnly: false; readonly optionId: string | null }
  | { readonly replayOnly: true; readonly message: string };

function resolveAuthorizedOptionId(choice: EventSignupChoice, authorized: AuthorizedEventSignup): Effect.Effect<ResolvedSignupTarget> {
  if (choice.kind === "withdraw") {
    return authorized.optionId === null && authorized.unresolvedOption === undefined
      ? Effect.succeed({ replayOnly: false, optionId: null })
      : Effect.die(new Error("Authorization must return null optionId for withdraw."));
  }

  if (authorized.unresolvedOption !== undefined) {
    return authorized.unresolvedOption.trim() !== ""
      ? Effect.succeed({ replayOnly: true, message: authorized.unresolvedOption })
      : Effect.die(new Error("Authorization must return a non-empty unresolvedOption message."));
  }

  return authorized.optionId !== null && authorized.optionId.trim() !== ""
    ? Effect.succeed({ replayOnly: false, optionId: authorized.optionId })
    : Effect.die(new Error("Authorization must return a non-empty optionId for signup."));
}

function attachCharacter<Entry extends { readonly outcome: "confirmed" | "waiting" | "unchanged" }>(
  entry: Entry,
  choice: EventSignupChoice,
): Entry | (Entry & { readonly characterId: number }) {
  if (choice.kind !== "signup" || choice.characterId === undefined) return entry;

  return { ...entry, characterId: choice.characterId };
}

function buildOwnerRefusal(
  eventId: string,
  source: EventSignupSource,
  operation: EventSignupOperation,
  applied: Extract<EventSignupOwnerResult, { readonly error: string }>,
): Effect.Effect<never, EventSignupFailure> {
  const { receipt } = applied;

  if (receipt !== undefined && receipt.outcome !== "refused") {
    return Effect.die(new Error("Signup owner returned a refusal with an applied receipt."));
  }

  const keyConflict = applied.conflict === "key_conflict";

  const base = {
    outcome: "refused" as const,
    eventId,
    source,
    reason: keyConflict ? "key_conflict" as const : ownerReasons[applied.status],
    status: keyConflict ? 409 as const : applied.status,
    message: applied.error,
    replayed: applied.replayed === true,
    operation,
  };

  return Effect.fail(receipt === undefined ? base : { ...base, receipt });
}

function buildAppliedOutcome(
  eventId: string,
  source: EventSignupSource,
  operation: EventSignupOperation,
  choice: EventSignupChoice,
  applied: Extract<EventSignupOwnerResult, { readonly event: EventSignupOwnerSnapshot }>,
): Effect.Effect<EventSignupOutput> {
  if (applied.event.id !== eventId) {
    return Effect.die(new Error("Signup owner returned a decision for a different event."));
  }

  const { receipt } = applied;

  if (receipt === undefined || receipt.outcome !== "applied") {
    return Effect.die(new Error("Signup owner returned a saved event without an applied receipt."));
  }

  const replayed = applied.replayed === true;

  if (!receipt.changed) {
    return Effect.succeed(attachCharacter({
      outcome: "unchanged" as const,
      eventId,
      source,
      operation,
      replayed,
      receipt: { ...receipt, changed: false as const },
    }, choice));
  }

  if (choice.kind === "withdraw") {
    if (receipt.after !== null || receipt.optionLabel !== null) {
      return Effect.die(new Error("Signup owner returned a seat after a withdrawal."));
    }

    return Effect.succeed({
      outcome: "withdrawn" as const,
      eventId,
      source,
      operation,
      replayed,
      receipt: { ...receipt, changed: true as const, optionLabel: null, after: null },
    });
  }

  const { after } = receipt;

  if (after === null) {
    return Effect.die(new Error("Signup owner returned no seat after a changed signup."));
  }

  if (after.status === "confirmed") {
    return Effect.succeed(attachCharacter({
      outcome: "confirmed" as const,
      eventId,
      source,
      operation,
      replayed,
      receipt: { ...receipt, changed: true as const, after: { ...after, status: "confirmed" as const } },
    }, choice));
  }

  return Effect.succeed(attachCharacter({
    outcome: "waiting" as const,
    eventId,
    source,
    operation,
    replayed,
    receipt: { ...receipt, changed: true as const, after: { ...after, status: "waiting" as const } },
  }, choice));
}

export const eventSignup = implement(eventSignupContract, input => Effect.gen(function*() {
  const { source, legacyOperation } = yield* EventSignupRequest;
  const { now } = yield* RequestTime;
  const authorization = yield* EventSignupAuthorization;
  const owner = yield* EventSignupOwner;

  const authorized = yield* authorization.authorize({
    eventId: input.eventId,
    choice: input.choice,
    source,
    now,
  }).pipe(Effect.catchTags({
    EventSignupDenied: denied => Effect.fail<EventSignupFailure>({
      outcome: "refused",
      eventId: input.eventId,
      source,
      reason: denied.reason,
      status: denied.status,
      message: denied.message,
      replayed: false,
    }),
    EventSignupEvidenceUnavailable: unavailable => Effect.fail<EventSignupFailure>({
      outcome: "unavailable_evidence",
      eventId: input.eventId,
      source,
      message: unavailable.message,
    }),
  }));

  if (authorized.actor.memberId.trim() === "") {
    return yield* Effect.die(new Error("Authorization returned an empty memberId."));
  }

  const resolved = yield* resolveAuthorizedOptionId(input.choice, authorized);

  if (legacyOperation !== undefined && legacySignupRequestId(source, legacyOperation) !== input.operationId) {
    return yield* Effect.die(new Error("Invalid legacy signup operation."));
  }

  const operation = legacyOperation ?? (yield* Effect.promise(() => eventSignupOperation(authorized.actor.memberId, source, input)));

  const applyBase = {
    eventId: input.eventId,
    memberId: authorized.actor.memberId,
    displayName: authorized.actor.displayName,
    optionId: resolved.replayOnly ? "" : resolved.optionId,
    now,
    roles: authorized.actor.roles,
    operation,
  };

  const applyRequest: EventSignupApplyRequest = resolved.replayOnly ? { ...applyBase, replayOnly: true } : applyBase;

  const applied = yield* owner.apply(applyRequest).pipe(Effect.catchTags({
    EventSignupEvidenceUnavailable: unavailable => Effect.fail<EventSignupFailure>({
      outcome: "unavailable_evidence",
      eventId: input.eventId,
      source,
      message: unavailable.message,
      operation,
    }),
    EventSignupCommitUnknown: unknown => Effect.fail<EventSignupFailure>({
      outcome: "unknown_commit",
      eventId: input.eventId,
      source,
      message: unknown.message,
      operation,
    }),
  }));

  if ("error" in applied) {
    if (
      resolved.replayOnly
      && applied.status === 404
      && applied.error === EVENT_SIGNUP_OPERATION_NOT_FOUND
      && applied.replayed !== true
      && applied.receipt === undefined
    ) {
      return yield* Effect.fail<EventSignupFailure>({
        outcome: "refused",
        eventId: input.eventId,
        source,
        reason: "invalid",
        status: 400,
        message: resolved.message,
        replayed: false,
        operation,
      });
    }

    if (resolved.replayOnly && applied.replayed !== true && applied.conflict !== "key_conflict" && applied.receipt !== undefined) {
      return yield* Effect.die(new Error("Signup owner returned a non-replayed refusal receipt for replayOnly."));
    }

    return yield* buildOwnerRefusal(input.eventId, source, operation, applied);
  }

  if (resolved.replayOnly && applied.replayed !== true) {
    return yield* Effect.die(new Error("Signup owner returned a non-replayed decision for replayOnly."));
  }

  return yield* buildAppliedOutcome(input.eventId, source, operation, input.choice, applied);
}));
