import { ROSTER_PROPOSAL_MINUTES } from "./raid-common.ts";
import { Hex } from "effect/encoding";
import * as Match from "effect/Match";
import { Temporal } from "@js-temporal/polyfill";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  ROSTER_CHANGED_REASON,
  type BuildRosterOutcome,
  type ExpectedDraftSnapshot,
  type NamedSeatInput,
  type RaidCommandRecord,
  type RaidRosterProposal,
} from "../stores/raid-store.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { RosterRevision, RosterSeats, type Seat } from "./roster-seat.ts";
import { RequestTime, defineContract, implement, strictFields } from "./contract.ts";
import { PlainJsonInput } from "./effect-parameters.ts";
import type { RunMember } from "./events.ts";

const ROSTER_SAVE_DESCRIPTION = "Save one officer raid roster proposal through its durable owner and queue its card.";

const GROUP_REQUIRED_MESSAGE = "Place at least one player in a group.";

const STALE_ROSTER_MESSAGE = "The roster changed. Reload it before saving.";

const UNAVAILABLE_PLAYER_MESSAGE = "A selected player is unavailable. Check the lineup.";

const digestEncoder = new TextEncoder();

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9-]{16,80}$/u;

export const OFFICER_ONLY_MESSAGE = "Only current officers can manage raid rosters.";

export const UPCOMING_RAID_MESSAGE = "Choose an upcoming raid.";

export const INVALID_SEATS_MESSAGE = "Check your seats and try again.";

export const CHANNEL_UNAVAILABLE_MESSAGE = "The officer channel is unavailable.";

export const PROPOSAL_CHANGED_MESSAGE = "The proposal changed. Reload the roster.";

export const ROSTER_SAVE_SOURCES = ["website", "activity"] as const;

export const RosterSaveSource = Schema.Literals(ROSTER_SAVE_SOURCES);

export type RosterSaveSource = typeof RosterSaveSource.Type;

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const IdempotencyKey = Schema.String.check(Schema.isPattern(IDEMPOTENCY_KEY_PATTERN));

export const RosterSavePayload = Schema.Struct({
  revision: RosterRevision,
  seats: RosterSeats.check(Schema.isMinLength(1)),
});

const RosterSaveFields = Schema.Struct({
  raidId: PositiveInt,
  idempotencyKey: IdempotencyKey,
  ...RosterSavePayload.fields,
});

export const RosterSaveInput = PlainJsonInput.pipe(
  Schema.decodeTo(RosterSaveFields),
);

export type RosterSaveInput = typeof RosterSaveInput.Type;

const ProposalId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100));

const NonEmptyIdentifier = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

export const RosterSaveNotificationState = Schema.Literals(["queued", "already_queued"]);

export type RosterSaveNotificationState = typeof RosterSaveNotificationState.Type;

export const RosterSaveProposalStatus = Schema.Literals(["created", "existing"]);

export type RosterSaveProposalStatus = typeof RosterSaveProposalStatus.Type;

export const RosterSaveRefusalStatus = Schema.Literals([400, 403, 404, 409]);

export type RosterSaveRefusalStatus = typeof RosterSaveRefusalStatus.Type;

export const RosterSaveRefusalReason = Schema.Literals([
  "invalid",
  "not_allowed",
  "not_found",
  "stale",
  "conflict",
]);

export type RosterSaveRefusalReason = typeof RosterSaveRefusalReason.Type;

export const RosterSaveUnavailableReason = Schema.Literals([
  "access",
  "read",
  "channel",
  "binding",
]);

export type RosterSaveUnavailableReason = typeof RosterSaveUnavailableReason.Type;

export const RosterSaveIncompleteReason = Schema.Literals([
  "proposal_changed",
  "card_unavailable",
  "queue_unavailable",
  "notification_failed",
]);

export type RosterSaveIncompleteReason = typeof RosterSaveIncompleteReason.Type;

export const RosterSaveIncompleteStatus = Schema.Literals([409, 503]);

export type RosterSaveIncompleteStatus = typeof RosterSaveIncompleteStatus.Type;

const appliedFields = {
  raidId: PositiveInt,
  proposalId: ProposalId,
  jobId: NonEmptyIdentifier,
  channelId: NonEmptyIdentifier,
  notification: RosterSaveNotificationState,
  source: RosterSaveSource,
};

export const SavedRoster = Schema.Struct({
  ...appliedFields,
  outcome: Schema.Literal("saved"),
});

export const AlreadySavedRoster = Schema.Struct({
  ...appliedFields,
  outcome: Schema.Literal("already_saved"),
});

export const RosterSaveOutput = Schema.Union([SavedRoster, AlreadySavedRoster]);

export type RosterSaveOutput = typeof RosterSaveOutput.Type;

export const RefusedRosterSave = Schema.Struct({
  outcome: Schema.Literal("refused"),
  raidId: PositiveInt,
  source: RosterSaveSource,
  reason: RosterSaveRefusalReason,
  status: RosterSaveRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceRosterSave = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  raidId: PositiveInt,
  source: RosterSaveSource,
  reason: RosterSaveUnavailableReason,
  message: Schema.String,
});

export const UnknownCommitRosterSave = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  raidId: PositiveInt,
  proposalId: ProposalId,
  source: RosterSaveSource,
  message: Schema.String,
});

export const SavedIncompleteNotificationRosterSave = Schema.Struct({
  outcome: Schema.Literal("saved_incomplete_notification"),
  raidId: PositiveInt,
  proposalId: ProposalId,
  proposalStatus: RosterSaveProposalStatus,
  source: RosterSaveSource,
  reason: RosterSaveIncompleteReason,
  status: RosterSaveIncompleteStatus,
  message: Schema.String,
  jobId: Schema.optionalKey(NonEmptyIdentifier),
});

export const RosterSaveFailure = Schema.Union([
  RefusedRosterSave,
  UnavailableEvidenceRosterSave,
  UnknownCommitRosterSave,
  SavedIncompleteNotificationRosterSave,
]);

export type RosterSaveFailure = typeof RosterSaveFailure.Type;

export type RosterSaveActor = Pick<RunMember, "memberId" | "canManageRosters">;

export type RosterSaveRaid = Pick<RaidCommandRecord, "id" | "status" | "starts_at">;

export interface RosterSavePlayer {
  readonly id: number;
  readonly name: string;
  readonly blocked: string | null;
}

export interface RosterSaveLineup {
  readonly revision: string;
  readonly expectedDraft: ExpectedDraftSnapshot | null;
  readonly players: readonly RosterSavePlayer[];
}

export interface RosterSaveBuildRequest {
  readonly proposalId: string;
  readonly seats: readonly NamedSeatInput[];
  readonly expectedDraft: ExpectedDraftSnapshot | null;
  readonly localDate: string;
  readonly now: string;
  readonly expiresAt: string;
}

export interface RosterSaveNotification {
  readonly jobId: string;
  readonly notification: RosterSaveNotificationState;
}

export type RosterSaveBuildResult =
  | {
    readonly kind: RosterSaveProposalStatus;
    readonly proposal: Pick<RaidRosterProposal, "id" | "raid_id">;
    readonly notify: () => Effect.Effect<RosterSaveNotification, RosterSaveNotificationIncomplete>;
  }
  | Exclude<BuildRosterOutcome, { readonly kind: "created" | "existing" }>;

export interface PreparedRosterSave extends RosterSaveLineup {
  readonly channelId: string;
  readonly save: (
    request: RosterSaveBuildRequest,
  ) => Effect.Effect<RosterSaveBuildResult, RosterSaveCommitUnknown>;
}

export interface RosterSaveAccessRequest {
  readonly raidId: number;
  readonly source: RosterSaveSource;
  readonly now: string;
}

export interface RosterSavePrepareRequest {
  readonly raidId: number;
  readonly localDate: string;
  readonly now: string;
}

export interface AuthorizedRosterSave {
  readonly actor: RosterSaveActor;
  readonly raid: RosterSaveRaid;
  readonly prepare: (
    request: RosterSavePrepareRequest,
  ) => Effect.Effect<PreparedRosterSave, RosterSaveEvidenceUnavailable>;
}

export class RosterSaveDenied extends Schema.TaggedError<RosterSaveDenied>()("RosterSaveDenied", {
  status: RosterSaveRefusalStatus,
  reason: RosterSaveRefusalReason,
  message: Schema.String,
}) {}

export class RosterSaveEvidenceUnavailable extends Schema.TaggedError<RosterSaveEvidenceUnavailable>()("RosterSaveEvidenceUnavailable", {
  reason: RosterSaveUnavailableReason,
  message: Schema.String,
}) {}

export class RosterSaveCommitUnknown extends Schema.TaggedError<RosterSaveCommitUnknown>()("RosterSaveCommitUnknown", {
  message: Schema.Literal("The roster save could not be confirmed. Try again."),
}) {}

export class RosterSaveNotificationIncomplete extends Schema.TaggedError<RosterSaveNotificationIncomplete>()("RosterSaveNotificationIncomplete", {
  reason: RosterSaveIncompleteReason,
  status: RosterSaveIncompleteStatus,
  message: Schema.String,
  jobId: Schema.optional(NonEmptyIdentifier),
}) {}

export class RosterSaveRequest extends Context.Service<RosterSaveRequest, {
  readonly source: RosterSaveSource;
}>()("tiger/capabilities/RosterSaveRequest") {}

export class RosterSaveAccess extends Context.Service<RosterSaveAccess, {
  readonly authorize: (
    request: RosterSaveAccessRequest,
  ) => Effect.Effect<AuthorizedRosterSave, RosterSaveDenied | RosterSaveEvidenceUnavailable>;
}>()("tiger/capabilities/RosterSaveAccess") {}

export const rosterSaveContract = defineContract({
  name: "roster_save",
  description: ROSTER_SAVE_DESCRIPTION,
  input: RosterSaveInput,
  decodeOptions: strictFields,
  output: RosterSaveOutput,
  failure: RosterSaveFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

export async function rosterSaveProposalId(
  memberId: string,
  raidId: number,
  idempotencyKey: string,
  revision: string,
  seats: readonly Seat[],
): Promise<string> {
  const normalizedSeats = seats.map(({ id, group, role }) => ({ id, group, role }));
  const payload = JSON.stringify([memberId, raidId, idempotencyKey, { revision, seats: normalizedSeats }]);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", digestEncoder.encode(payload)));
  const hex = Hex.encode(bytes);

  return `rp${hex.slice(0, 24)}`;
}

function refuse(
  raidId: number,
  source: RosterSaveSource,
  status: RosterSaveRefusalStatus,
  reason: RosterSaveRefusalReason,
  message: string,
): Effect.Effect<never, RosterSaveFailure> {
  return Effect.fail<RosterSaveFailure>({
    outcome: "refused",
    raidId,
    source,
    reason,
    status,
    message,
  });
}

function failUnavailable(
  raidId: number,
  source: RosterSaveSource,
  reason: RosterSaveUnavailableReason,
  message: string,
): Effect.Effect<never, RosterSaveFailure> {
  return Effect.fail<RosterSaveFailure>({
    outcome: "unavailable_evidence",
    raidId,
    source,
    reason,
    message,
  });
}

function mapRosterSeats(
  requested: readonly Seat[],
  players: readonly RosterSavePlayer[],
): readonly NamedSeatInput[] | null {
  const byId = new Map<number, RosterSavePlayer>();

  for (const player of players) {
    if (!byId.has(player.id)) byId.set(player.id, player);
  }

  const mapped: NamedSeatInput[] = [];

  for (const item of requested) {
    const player = byId.get(item.id);

    if (player === undefined || player.blocked !== null) return null;
    mapped.push({
      character: player.name,
      role: item.role,
      group: item.group,
      seat: item.group === null ? "reserve" : "main",
    });
  }

  return mapped;
}

interface OwnerRefusal {
  readonly reason: RosterSaveRefusalReason;
  readonly message: string;
}

function ownerRefusal(
  outcome: Exclude<BuildRosterOutcome, { readonly kind: "created" | "existing" }>,
): OwnerRefusal {
  return Match.value(outcome).pipe(
    Match.withReturnType<OwnerRefusal>(),
    Match.discriminator("kind")("cancelled", "past", () => ({ reason: "conflict", message: STALE_ROSTER_MESSAGE })),
    Match.discriminatorsExhaustive("kind")({
      not_authorized: () => ({ reason: "not_allowed", message: STALE_ROSTER_MESSAGE }),
      missing: () => ({ reason: "not_found", message: STALE_ROSTER_MESSAGE }),
      invalid: current => current.reason === ROSTER_CHANGED_REASON
        ? { reason: "stale", message: STALE_ROSTER_MESSAGE }
        : { reason: "invalid", message: current.reason ? current.reason : STALE_ROSTER_MESSAGE },
    }),
  );
}

export const rosterSave = implement(rosterSaveContract, input => Effect.gen(function*() {
  const { source } = yield* RosterSaveRequest;
  const { now } = yield* RequestTime;
  const { authorize } = yield* RosterSaveAccess;
  const nowMs = Date.parse(now);

  if (!Number.isFinite(nowMs)) {
    return yield* Effect.die(new Error("RequestTime.now is not a valid timestamp."));
  }

  const authorized = yield* authorize({
    raidId: input.raidId,
    source,
    now,
  }).pipe(Effect.catchTags({
    RosterSaveDenied: denied => refuse(input.raidId, source, denied.status, denied.reason, denied.message),
    RosterSaveEvidenceUnavailable: missing => failUnavailable(input.raidId, source, missing.reason, missing.message),
  }));

  const { actor, raid, prepare } = authorized;

  if (actor.memberId.trim() === "") {
    return yield* Effect.die(new Error("Authorization returned an empty memberId."));
  }

  if (raid.id !== input.raidId) {
    return yield* Effect.die(new Error("Authorization returned a snapshot for a different raid."));
  }

  if (actor.canManageRosters !== true) {
    return yield* refuse(input.raidId, source, 403, "not_allowed", OFFICER_ONLY_MESSAGE);
  }

  const startsAtMs = Date.parse(raid.starts_at);

  if (raid.status !== "planned" || !Number.isFinite(startsAtMs) || startsAtMs <= nowMs) {
    return yield* refuse(input.raidId, source, 404, "not_found", UPCOMING_RAID_MESSAGE);
  }

  if (!input.seats.some(item => item.group !== null)) {
    return yield* refuse(input.raidId, source, 400, "invalid", GROUP_REQUIRED_MESSAGE);
  }

  const localDate = yield* Effect.try({
    try: () => Temporal.Instant.from(raid.starts_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString(),
    catch: () => new Error("Raid starts_at is not an ISO instant."),
  }).pipe(Effect.orDie);

  const prepared = yield* prepare({
    raidId: input.raidId,
    localDate,
    now,
  }).pipe(Effect.catchTag("RosterSaveEvidenceUnavailable", missing => failUnavailable(input.raidId, source, missing.reason, missing.message)));

  if (prepared.channelId.trim() === "") {
    return yield* Effect.die(new Error("Prepare returned an empty officer channelId."));
  }

  const requestedProposalId = yield* Effect.promise(() =>
    rosterSaveProposalId(actor.memberId, input.raidId, input.idempotencyKey, input.revision, input.seats),
  );

  if (prepared.revision !== input.revision && prepared.expectedDraft?.id !== requestedProposalId) {
    return yield* refuse(input.raidId, source, 409, "stale", STALE_ROSTER_MESSAGE);
  }

  const seats = mapRosterSeats(input.seats, prepared.players);

  if (seats === null) {
    return yield* refuse(input.raidId, source, 409, "conflict", UNAVAILABLE_PLAYER_MESSAGE);
  }

  const built = yield* prepared.save({
    proposalId: requestedProposalId,
    seats,
    expectedDraft: prepared.expectedDraft,
    localDate,
    now,
    expiresAt: new Date(nowMs + ROSTER_PROPOSAL_MINUTES * 60_000).toISOString(),
  }).pipe(Effect.catchTag("RosterSaveCommitUnknown", unknown => Effect.fail<RosterSaveFailure>({
    outcome: "unknown_commit",
    raidId: input.raidId,
    proposalId: requestedProposalId,
    source,
    message: unknown.message,
  })));

  if (!("proposal" in built)) {
    const denied = ownerRefusal(built);

    return yield* refuse(input.raidId, source, 409, denied.reason, denied.message);
  }

  if (built.proposal.id.trim() === "" || built.proposal.id.length > 100) {
    return yield* Effect.die(new Error("Roster owner returned an invalid proposal id."));
  }

  if (built.proposal.raid_id !== input.raidId) {
    return yield* Effect.die(new Error("Roster owner returned a proposal for a different raid."));
  }

  const proposalId = built.proposal.id;
  const proposalStatus = built.kind;

  const notified = yield* built.notify().pipe(Effect.catchTag("RosterSaveNotificationIncomplete", incomplete => {
    const base = {
      outcome: "saved_incomplete_notification" as const,
      raidId: input.raidId,
      proposalId,
      proposalStatus,
      source,
      reason: incomplete.reason,
      status: incomplete.status,
      message: incomplete.message,
    };

    const decision: typeof SavedIncompleteNotificationRosterSave.Type = incomplete.jobId === undefined
      ? base
      : { ...base, jobId: incomplete.jobId };

    return Effect.fail<RosterSaveFailure>(decision);
  }));

  if (notified.jobId.trim() === "") {
    return yield* Effect.die(new Error("Roster notification returned an empty jobId."));
  }

  return {
    outcome: proposalStatus === "created" ? "saved" as const : "already_saved" as const,
    raidId: input.raidId,
    proposalId,
    jobId: notified.jobId,
    channelId: prepared.channelId,
    notification: notified.notification,
    source,
  };
}));
