import { EventRefusalStatus, EventEditRefusalReason, assertEventSnapshot, eventFailure, ownerRefusalReason, refuse } from "./event-refusal.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RequestTime, defineContract, implement, strictFields } from "./contract.ts";
import { canManageRun, isMemberRun } from "./event-management.ts";
import { PlainJsonInput } from "./effect-parameters.ts";
import { EditOperation, editReceiptError, validEditOperation, type EditResult } from "./event-edit-receipt.ts";
import { EventId, EventKind, EventStatus, EventVersion, EditInput } from "./events-inputs.ts";
import { toRunDetails, type RunDetails, type RunMember } from "./events.ts";

const EVENT_EDIT_DESCRIPTION = "Edit one event through its synchronous durable owner.";

const RAID_OFFICER_ONLY_MESSAGE = "Only a current officer can manage raid events.";

const ORGANIZER_OR_OFFICER_MESSAGE = "Only the run organizer or a current officer can change this run.";

const SETTINGS_OFFICER_ONLY_MESSAGE = "Only a current officer can manage event settings.";

const RUN_OFFICER_ONLY_MESSAGE = "Only a current officer can change this event.";

const KIND_OR_CHANNEL_LOCKED_MESSAGE = "The event kind and channel cannot change.";

export const EVENT_EDIT_SOURCES = ["guild_run", "website", "activity"] as const;

export const EventEditSource = Schema.Literals(EVENT_EDIT_SOURCES);

export type EventEditSource = typeof EventEditSource.Type;

export const EVENT_EDIT_MODES = ["run", "details", "settings"] as const;

export const EventEditMode = Schema.Literals(EVENT_EDIT_MODES);

export type EventEditMode = typeof EventEditMode.Type;

export type EventEditKind = typeof EventKind.Type;

export const EventEditInput = PlainJsonInput.pipe(Schema.decodeTo(EditInput));

export type EventEditInput = EditInput;

const decisionFields = {
  eventId: EventId,
  source: EventEditSource,
  version: EventVersion,
  kind: EventKind,
  title: Schema.String,
  unofficial: Schema.Boolean,
  optional: Schema.Boolean,
  publishAt: Schema.NullOr(Schema.String),
};

export const EditedEvent = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("edited"),
});

export const UnchangedEventEdit = Schema.Struct({
  ...decisionFields,
  outcome: Schema.Literal("unchanged"),
});

export const EventEditOutput = Schema.Union([
  EditedEvent,
  UnchangedEventEdit,
]);

export type EventEditOutput = typeof EventEditOutput.Type;

export const EventEditFailure = eventFailure(EventEditSource, EventEditRefusalReason);

export type EventEditFailure = typeof EventEditFailure.Type;

export interface EventEditSnapshot {
  readonly id: string;
  readonly version: number;
  readonly kind: EventEditKind;
  readonly status: typeof EventStatus.Type;
  readonly creatorId: string;
  readonly channelId: string;
  readonly title: string;
  readonly startsAt: string;
  readonly unofficial: boolean;
  readonly optional?: boolean | undefined;
  readonly publishAt: string | null;
  readonly cardPosted?: boolean | undefined;
  readonly seriesId?: string | undefined;
}

export interface EventEditChannel {
  readonly id: string;
}

export interface EventEditAccessRequest {
  readonly eventId: string;
  readonly source: EventEditSource;
  readonly now: string;
}

export interface AuthorizedEventEdit {
  readonly actor: RunMember;
  readonly channel: EventEditChannel;
  readonly event: EventEditSnapshot;
}

export interface EventEditChannelRequest {
  readonly eventId: string;
  readonly optional: boolean;
}

export type EventEditPrepareRequest =
  | {
    readonly mode: "run";
    readonly eventId: string;
    readonly expectedVersion: number;
    readonly wanted: EventEditKind;
    readonly unofficial: boolean;
    readonly optional: boolean;
    readonly change: RunDetails;
    readonly now: string;
  }
  | {
    readonly mode: "details" | "settings";
    readonly eventId: string;
    readonly expectedVersion: number;
    readonly now: string;
  };

export type PreparedEventEdit =
  | {
    readonly kind: "ready";
    readonly wanted: EventEditKind;
    readonly unofficial: boolean;
    readonly optional: boolean;
    readonly channelId: string;
    readonly publishAt: string | null;
  }
  | { readonly kind: "unchanged" }
  | { readonly kind: "invalid"; readonly message: string };

export interface EventEditTarget {
  readonly eventId: string;
  readonly wanted: EventEditKind;
  readonly unofficial: boolean;
  readonly optional: boolean;
  readonly channelId: string;
  readonly publishAt: string | null;
}

export interface EventEditPeekRequest {
  readonly eventId: string;
  readonly memberId: string;
  readonly operation: EditOperation;
}

export interface EventEditApplyRequest extends EventEditTarget {
  readonly expectedVersion: number;
  readonly followRaidChannel: boolean;
  readonly now: string;
  readonly memberId?: string | undefined;
  readonly operation?: EditOperation | undefined;
}

export type EventEditOwnerResult = EditResult<EventEditSnapshot>;

export class EventEditDenied extends Schema.TaggedError<EventEditDenied>()("EventEditDenied", {
  status: EventRefusalStatus,
  reason: EventEditRefusalReason,
  message: Schema.String,
}) {}

export const EventEditUnavailableReason = Schema.Literals(["binding", "membership", "read", "access", "channels", "settings", "replay"]);

export class EventEditEvidenceUnavailable extends Schema.TaggedError<EventEditEvidenceUnavailable>()("EventEditEvidenceUnavailable", {
  reason: EventEditUnavailableReason,
  message: Schema.String,
}) {}

export class EventEditCommitUnknown extends Schema.TaggedError<EventEditCommitUnknown>()("EventEditCommitUnknown", {
  message: Schema.Literal("The edit could not be confirmed."),
}) {}

export type EventEditRequestContext =
  | { readonly source: "guild_run"; readonly mode: "run"; readonly operation?: EditOperation | undefined }
  | { readonly source: "website" | "activity"; readonly mode: "details" | "settings" };

export class EventEditRequest extends Context.Service<EventEditRequest, EventEditRequestContext>()("tiger/capabilities/EventEditRequest") {}

export interface EventEditAccessPort {
  readonly authorize: (
    request: EventEditAccessRequest,
  ) => Effect.Effect<AuthorizedEventEdit, EventEditDenied | EventEditEvidenceUnavailable>;
  readonly checkOfficialChannel: (
    request: EventEditChannelRequest,
  ) => Effect.Effect<void, EventEditDenied | EventEditEvidenceUnavailable>;
  readonly checkSettings: (
    request: EventEditTarget,
  ) => Effect.Effect<void, EventEditDenied | EventEditEvidenceUnavailable>;
}

export class EventEditAccess extends Context.Service<EventEditAccess, EventEditAccessPort>()("tiger/capabilities/EventEditAccess") {}

export interface EventEditOwnerPort {
  readonly peekOperation?: ((
    request: EventEditPeekRequest,
  ) => Effect.Effect<EventEditOwnerResult | null, EventEditEvidenceUnavailable>) | undefined;
  readonly prepare: (
    request: EventEditPrepareRequest,
  ) => Effect.Effect<PreparedEventEdit, EventEditEvidenceUnavailable>;
  readonly edit: (
    request: EventEditApplyRequest,
  ) => Effect.Effect<EventEditOwnerResult, EventEditCommitUnknown>;
}

export class EventEditOwner extends Context.Service<EventEditOwner, EventEditOwnerPort>()("tiger/capabilities/EventEditOwner") {}

export const eventEditContract = defineContract({
  name: "event_edit",
  description: EVENT_EDIT_DESCRIPTION,
  input: EventEditInput,
  decodeOptions: strictFields,
  output: EventEditOutput,
  failure: EventEditFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

function mapAccessFailure<A>(
  effect: Effect.Effect<A, EventEditDenied | EventEditEvidenceUnavailable>,
  eventId: string,
  source: EventEditSource,
): Effect.Effect<A, EventEditFailure> {
  return effect.pipe(Effect.catchTags({
    EventEditDenied: denied => refuse(eventId, source, denied.status, denied.reason, denied.message),
    EventEditEvidenceUnavailable: unavailable => Effect.fail<EventEditFailure>({
      outcome: "unavailable_evidence",
      eventId,
      source,
      message: unavailable.message,
    }),
  }));
}

function kindChangeRefusal(
  event: EventEditSnapshot,
  actor: RunMember,
  wanted: EventEditKind,
): { readonly status: 400 | 403; readonly reason: "invalid" | "not_allowed"; readonly message: string } | null {
  if (wanted === event.kind) return null;

  if (event.kind === "general") {
    return { status: 400, reason: "invalid", message: "A guild event cannot change to another kind. Post a new run instead." };
  }

  if (event.kind === "raid" && !event.unofficial) {
    return { status: 400, reason: "invalid", message: "An official raid keeps its roster, attendance and loot, so it cannot change to another kind. An officer can make it unofficial first, or post a new run." };
  }

  if (wanted === "general" && !actor.canManage) {
    return { status: 403, reason: "not_allowed", message: "Only a current officer can change a run to a guild event." };
  }

  return null;
}

function outcomeOf(
  outcome: "edited" | "unchanged",
  eventId: string,
  source: EventEditSource,
  event: EventEditSnapshot,
): EventEditOutput {
  return {
    outcome,
    eventId,
    source,
    version: event.version,
    kind: event.kind,
    title: event.title,
    unofficial: event.unofficial,
    optional: event.optional === true,
    publishAt: event.publishAt,
  };
}

function settleOwnerResult(
  eventId: string,
  source: EventEditSource,
  applied: EventEditOwnerResult,
  phase: "peek" | "edit",
): Effect.Effect<EventEditOutput, EventEditFailure> {
  if ("error" in applied) {
    if (applied.conflict === "key_conflict") {
      return refuse(eventId, source, 409, "key_conflict", applied.error);
    }

    return refuse(eventId, source, applied.status, ownerRefusalReason(applied.status, applied.error), applied.error);
  }

  const error = editReceiptError("Edit", eventId, applied, phase === "peek");

  if (error !== null) return Effect.die(error);

  return Effect.succeed(outcomeOf("edited", eventId, source, applied.event));
}

function hasRunEditFields(input: EditInput): boolean {
  return input.postDate !== undefined
    || input.postTime !== undefined
    || input.postNow !== undefined
    || input.title !== undefined
    || input.notes !== undefined
    || input.groupLimit !== undefined
    || input.roles !== undefined
    || input.raidSize !== undefined
    || input.raidRoles !== undefined
    || input.kind !== undefined
    || input.official !== undefined
    || input.optional !== undefined;
}

function accessEditRefusal(event: EventEditSnapshot, actor: RunMember, mode: EventEditMode): string | null {
  const allowed = mode === "settings" ? actor.canManage : canManageRun(actor, event);

  if (allowed) return null;

  if (event.kind === "raid" && !event.unofficial) return RAID_OFFICER_ONLY_MESSAGE;

  if (isMemberRun(event) && (mode !== "settings" || event.creatorId !== actor.memberId)) {
    return ORGANIZER_OR_OFFICER_MESSAGE;
  }

  return mode === "run" ? RUN_OFFICER_ONLY_MESSAGE : SETTINGS_OFFICER_ONLY_MESSAGE;
}

type EvaluatedEditTarget =
  | { readonly kind: "unchanged" }
  | { readonly kind: "ready"; readonly target: EventEditTarget };

function evaluateRunEdit(
  input: EditInput,
  source: EventEditSource,
  now: string,
  actor: RunMember,
  event: EventEditSnapshot,
  access: EventEditAccessPort,
  owner: EventEditOwnerPort,
): Effect.Effect<EvaluatedEditTarget, EventEditFailure> {
  return Effect.gen(function*() {
    const change = toRunDetails(input);
    const wanted: EventEditKind = change.kind === undefined ? event.kind : change.kind === "event" ? "general" : change.kind;
    const retyped = wanted !== event.kind;
    const unofficial = wanted === "raid" && (change.official === undefined ? event.kind === "raid" ? event.unofficial : true : !change.official);

    if (change.official !== undefined && wanted !== "raid") {
      return yield* refuse(input.eventId, source, 400, "invalid", "Only a raid can be official or a member raid group.");
    }

    if (change.official === true && !actor.canManage) {
      return yield* refuse(input.eventId, source, 403, "not_allowed", "Only a current officer can make a raid official.");
    }

    if (change.optional === true && (wanted !== "raid" || unofficial)) {
      return yield* refuse(input.eventId, source, 400, "invalid", "Only an official raid can be an optional run.");
    }

    const kindRefusal = kindChangeRefusal(event, actor, wanted);

    if (kindRefusal !== null) {
      return yield* refuse(input.eventId, source, kindRefusal.status, kindRefusal.reason, kindRefusal.message);
    }

    if (change.official === false && event.kind === "raid" && !event.unofficial) {
      if (event.seriesId !== undefined) {
        return yield* refuse(input.eventId, source, 409, "conflict", "This raid repeats every week. Stop the weekly repeat first, then make it a member raid group.");
      }

      if (event.publishAt !== null && event.cardPosted !== true) {
        return yield* refuse(input.eventId, source, 409, "conflict", "This raid still waits for its post time. Post it first or drop the post time, then make it a member raid group.");
      }
    }

    if (change.capacity !== undefined && (wanted === "dungeon" || wanted === "raid")) {
      return yield* refuse(
        input.eventId,
        source,
        400,
        "invalid",
        wanted === "dungeon"
          ? "Dungeon runs always have five places: one tank, one healer and three DPS."
          : "Change a raid with its size (10 to 40) and its tank, healer and DPS places.",
      );
    }

    if (change.roles !== undefined && wanted !== "general") {
      return yield* refuse(input.eventId, source, 400, "invalid", "Dungeon, battleground and raid runs have fixed roles. Only guild events have custom roles.");
    }

    if (change.raid !== undefined && wanted !== "raid") {
      return yield* refuse(input.eventId, source, 400, "invalid", "Only a raid has a raid size and raid role places.");
    }

    if (change.postAt !== undefined && wanted !== "raid" && wanted !== "general") {
      return yield* refuse(input.eventId, source, 400, "invalid", "Only a raid or a guild event can have a post time. A dungeon or battleground card is posted at once.");
    }

    if (change.postAt !== undefined && change.postAt !== null && unofficial) {
      return yield* refuse(input.eventId, source, 400, "invalid", "A member raid group posts at once, so it has no post time.");
    }

    const optional = wanted === "raid" && !unofficial && (change.optional ?? event.optional === true);

    if (wanted === "raid" && !unofficial && (retyped || event.unofficial)) {
      yield* mapAccessFailure(
        access.checkOfficialChannel({ eventId: input.eventId, optional }),
        input.eventId,
        source,
      );
    }

    if (change.postAt !== undefined && wanted === "raid" && !unofficial && !optional) {
      return yield* refuse(input.eventId, source, 400, "invalid", "An officer must confirm the roster. It posts 48 hours before the raid or immediately after a late confirmation.");
    }

    const prepared = yield* mapAccessFailure(
      owner.prepare({ mode: "run", eventId: input.eventId, expectedVersion: input.version, wanted, unofficial, optional, change, now }),
      input.eventId,
      source,
    );

    if (prepared.kind === "invalid") {
      return yield* refuse(input.eventId, source, 400, "invalid", prepared.message);
    }

    if (prepared.kind === "unchanged") {
      return { kind: "unchanged" as const };
    }

    if (prepared.wanted !== wanted || prepared.unofficial !== unofficial || prepared.optional !== optional || prepared.channelId !== event.channelId) {
      return yield* Effect.die(new Error("Run preparation returned a different edit target."));
    }

    return {
      kind: "ready" as const,
      target: { eventId: input.eventId, wanted, unofficial, optional, channelId: event.channelId, publishAt: prepared.publishAt },
    };
  });
}

function evaluatePatchEdit(
  eventId: string,
  expectedVersion: number,
  source: EventEditSource,
  mode: "details" | "settings",
  now: string,
  event: EventEditSnapshot,
  owner: EventEditOwnerPort,
): Effect.Effect<EvaluatedEditTarget, EventEditFailure> {
  return Effect.gen(function*() {
    const prepared = yield* mapAccessFailure(
      owner.prepare({ mode, eventId, expectedVersion, now }),
      eventId,
      source,
    );

    if (prepared.kind === "invalid") {
      return yield* refuse(eventId, source, 400, "invalid", prepared.message);
    }

    if (prepared.kind === "unchanged") {
      return { kind: "unchanged" as const };
    }

    if (prepared.wanted !== event.kind || prepared.unofficial !== event.unofficial || prepared.channelId !== event.channelId) {
      if (mode === "settings") {
        return yield* refuse(eventId, source, 400, "invalid", KIND_OR_CHANNEL_LOCKED_MESSAGE);
      }

      return yield* Effect.die(new Error("Details preparation changed event kind, official flag, or channel."));
    }

    if (prepared.optional && (prepared.wanted !== "raid" || prepared.unofficial)) {
      return yield* Effect.die(new Error("Edit preparation marked a non-official-raid event as optional."));
    }

    return {
      kind: "ready" as const,
      target: {
        eventId,
        wanted: prepared.wanted,
        unofficial: prepared.unofficial,
        optional: prepared.optional,
        channelId: prepared.channelId,
        publishAt: prepared.publishAt,
      },
    };
  });
}

export const eventEdit = implement(eventEditContract, input => Effect.gen(function*() {
  const requestContext = yield* EventEditRequest;
  const { source, mode } = requestContext;
  const operation = requestContext.mode === "run" ? requestContext.operation : undefined;
  const { now } = yield* RequestTime;
  const access = yield* EventEditAccess;
  const owner = yield* EventEditOwner;
  const nowMs = Date.parse(now);

  if (!Number.isFinite(nowMs)) {
    return yield* Effect.die(new Error("Request time must be a valid ISO instant."));
  }

  if (operation !== undefined && !validEditOperation("addon", operation)) {
    return yield* Effect.die(new Error("Edit operation identity is invalid."));
  }

  if (mode === "run" && input.postNow === true && (input.postDate !== undefined || input.postTime !== undefined)) {
    return yield* refuse(input.eventId, source, 400, "invalid", "Give postNow, or a post date and time, not both.");
  }

  if (mode !== "run" && hasRunEditFields(input)) {
    return yield* refuse(input.eventId, source, 400, "invalid", mode === "details" ? "Check the run details." : "Check the event settings.");
  }

  const authorized = yield* mapAccessFailure(
    access.authorize({ eventId: input.eventId, source, now }),
    input.eventId,
    source,
  );

  yield* assertEventSnapshot(input.eventId, authorized, true);
  const { actor, event } = authorized;

  const denied = accessEditRefusal(event, actor, mode);

  if (denied !== null) {
    return yield* refuse(input.eventId, source, 403, "not_allowed", denied);
  }

  if (operation !== undefined && owner.peekOperation !== undefined) {
    const existing = yield* mapAccessFailure(
      owner.peekOperation({ eventId: input.eventId, memberId: actor.memberId, operation }),
      input.eventId,
      source,
    );

    if (existing !== null) {
      return yield* settleOwnerResult(input.eventId, source, existing, "peek");
    }
  }

  if (event.status === "cancelled") {
    return yield* refuse(input.eventId, source, 409, "conflict", "This run is cancelled. Post a new one instead.");
  }

  const startsAtMs = Date.parse(event.startsAt);

  if (!Number.isFinite(startsAtMs)) {
    return yield* Effect.die(new Error("Authorization returned an event with an invalid start time."));
  }

  if (startsAtMs <= nowMs) {
    return yield* refuse(input.eventId, source, 409, "conflict", "This run has already started, so it cannot change.");
  }

  const evaluated = mode === "run"
    ? yield* evaluateRunEdit(input, source, now, actor, event, access, owner)
    : yield* evaluatePatchEdit(input.eventId, input.version, source, mode, now, event, owner);

  if (evaluated.kind === "unchanged") {
    return outcomeOf("unchanged", input.eventId, source, event);
  }

  const { target } = evaluated;

  yield* mapAccessFailure(access.checkSettings(target), input.eventId, source);

  const editRequest = { ...target, expectedVersion: input.version, followRaidChannel: mode !== "settings", now };
  const applyRequest = operation === undefined ? editRequest : { ...editRequest, memberId: actor.memberId, operation };

  const applied = yield* owner.edit(applyRequest).pipe(
    Effect.catchTag("EventEditCommitUnknown", unknown => Effect.fail<EventEditFailure>({
      outcome: "unknown_commit",
      eventId: input.eventId,
      source,
      message: unknown.message,
    })),
  );

  return yield* settleOwnerResult(input.eventId, source, applied, "edit");
}));
