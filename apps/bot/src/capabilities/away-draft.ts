import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AwayDraft as CoreAwayDraft, AwayDraftResult } from "../stores/member-command-store.ts";
import { isRaidRank } from "../stores/member-policy.ts";
import { AWAY_REASONS } from "./away-data.ts";
import { RequestTime, defineContract, implement, strictFields } from "./contract.ts";
import { PlainJsonInput } from "./effect-parameters.ts";

const DRAFT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/u;

const AWAY_DRAFT_CREATE_DESCRIPTION = "Create one caller-owned away notice draft through its durable owner.";

const AWAY_DRAFT_GET_DESCRIPTION = "Read one caller-owned open away notice draft through its durable owner.";

const AWAY_DRAFT_EDIT_DESCRIPTION = "Update one caller-owned open away notice draft through its durable owner.";

export const AWAY_DRAFT_NOT_MEMBER_MESSAGE = "Only active members can post away notices.";

export const AWAY_DRAFT_FORBIDDEN_MESSAGE = "Only raid ranks can post away notices.";

export const AWAY_DRAFT_INVALID_DATES_MESSAGE = "Enter real dates as YYYY-MM-DD, start date first.";

export const AWAY_DRAFT_INVALID_REASON_MESSAGE = "The reason must be work, family, travel, or other.";

export const AWAY_DRAFT_NOT_FOUND_MESSAGE = "Can't find that away notice.";

export const AWAY_DRAFT_EXPIRED_MESSAGE = "That away notice expired.";

export const AWAY_DRAFT_ACCESS_UNAVAILABLE_MESSAGE = "Away notice access could not be checked. Try again.";

export const AWAY_DRAFT_UNAVAILABLE_MESSAGE = "The away draft is unavailable. Try again.";

export const AWAY_DRAFT_UNKNOWN_COMMIT_MESSAGE = "The away draft update could not be confirmed. Try again.";

export const AWAY_DRAFT_SOURCES = ["chat", "addon", "discord"] as const;

export const AwayDraftSource = Schema.Literals(AWAY_DRAFT_SOURCES);

export type AwayDraftSource = typeof AwayDraftSource.Type;

export const AWAY_DRAFT_OPERATIONS = ["create", "get", "edit"] as const;

export type AwayDraftOperation = typeof AWAY_DRAFT_OPERATIONS[number];

export const AwayDraftId = Schema.String.check(Schema.isPattern(DRAFT_ID_PATTERN));

const AwayReason = Schema.Literals(AWAY_REASONS);

const awayDraftFields = {
  fromDate: Schema.NullOr(Schema.String),
  toDate: Schema.NullOr(Schema.String),
  reasonClass: Schema.NullOr(Schema.String),
};

export const AwayDraft = Schema.Struct({
  id: AwayDraftId,
  fromDate: awayDraftFields.fromDate,
  toDate: awayDraftFields.toDate,
  reasonClass: Schema.NullOr(AwayReason),
  expiresAt: Schema.String,
});

export const AwayDraftCreateInput = Schema.Struct(awayDraftFields);

export const AwayDraftGetInput = Schema.Struct({
  draftId: AwayDraftId,
});

export const AwayDraftEditInput = Schema.Struct({
  draftId: AwayDraftId,
  ...awayDraftFields,
});

export type AwayDraftCreateInput = typeof AwayDraftCreateInput.Type;

export type AwayDraftGetInput = typeof AwayDraftGetInput.Type;

export type AwayDraftEditInput = typeof AwayDraftEditInput.Type;

export const CreatedAwayDraft = Schema.Struct({
  outcome: Schema.Literal("created"),
  source: AwayDraftSource,
  draft: AwayDraft,
});

export const LoadedAwayDraft = Schema.Struct({
  outcome: Schema.Literal("found"),
  source: AwayDraftSource,
  draft: AwayDraft,
});

export const UpdatedAwayDraft = Schema.Struct({
  outcome: Schema.Literal("updated"),
  source: AwayDraftSource,
  draft: AwayDraft,
});

export type AwayDraftCreatedOutput = typeof CreatedAwayDraft.Type;

export type AwayDraftLoadedOutput = typeof LoadedAwayDraft.Type;

export type AwayDraftUpdatedOutput = typeof UpdatedAwayDraft.Type;

export const AwayDraftRefusalStatus = Schema.Literals([400, 403, 404, 410]);

export type AwayDraftRefusalStatus = typeof AwayDraftRefusalStatus.Type;

export const AwayDraftRefusalReason = Schema.Literals([
  "not_member",
  "forbidden",
  "invalid_dates",
  "invalid_reason",
  "not_found",
  "expired",
]);

export type AwayDraftRefusalReason = typeof AwayDraftRefusalReason.Type;

export const AwayDraftUnavailableReason = Schema.Literals([
  "access",
  "read",
  "draft",
]);

export type AwayDraftUnavailableReason = typeof AwayDraftUnavailableReason.Type;

export const RefusedAwayDraft = Schema.Struct({
  outcome: Schema.Literal("refused"),
  source: AwayDraftSource,
  reason: AwayDraftRefusalReason,
  status: AwayDraftRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceAwayDraft = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  source: AwayDraftSource,
  reason: AwayDraftUnavailableReason,
  message: Schema.String,
});

export const UnknownCommitAwayDraft = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  source: AwayDraftSource,
  operation: Schema.Literals(["create", "edit"]),
  draftId: Schema.optionalKey(AwayDraftId),
  message: Schema.String,
});

export const AwayDraftReadFailure = Schema.Union([
  RefusedAwayDraft,
  UnavailableEvidenceAwayDraft,
]);

export const AwayDraftWriteFailure = Schema.Union([
  RefusedAwayDraft,
  UnavailableEvidenceAwayDraft,
  UnknownCommitAwayDraft,
]);

export type AwayDraftReadFailure = typeof AwayDraftReadFailure.Type;

export type AwayDraftWriteFailure = typeof AwayDraftWriteFailure.Type;

export class AwayDraftDenied extends Schema.TaggedError<AwayDraftDenied>()("AwayDraftDenied", {
  status: AwayDraftRefusalStatus,
  reason: AwayDraftRefusalReason,
  message: Schema.String,
}) {}

export class AwayDraftEvidenceUnavailable extends Schema.TaggedError<AwayDraftEvidenceUnavailable>()("AwayDraftEvidenceUnavailable", {
  reason: AwayDraftUnavailableReason,
  message: Schema.String,
}) {}

export class AwayDraftCommitUnknown extends Schema.TaggedError<AwayDraftCommitUnknown>()("AwayDraftCommitUnknown", {
  message: Schema.Literal(AWAY_DRAFT_UNKNOWN_COMMIT_MESSAGE),
}) {}

export interface AwayDraftAccessRequest {
  readonly source: AwayDraftSource;
  readonly operation: AwayDraftOperation;
  readonly draftId?: string;
}

export interface AuthorizedAwayDraft {
  readonly memberId: string;
  readonly rank: string;
  readonly create: (
    request: AwayDraftCreateInput & { readonly now: string },
  ) => Effect.Effect<AwayDraftResult, AwayDraftEvidenceUnavailable | AwayDraftCommitUnknown>;
  readonly get: (
    request: AwayDraftGetInput & { readonly now: string },
  ) => Effect.Effect<AwayDraftResult, AwayDraftEvidenceUnavailable>;
  readonly edit: (
    request: AwayDraftEditInput & { readonly now: string },
  ) => Effect.Effect<AwayDraftResult, AwayDraftEvidenceUnavailable | AwayDraftCommitUnknown>;
}

export class AwayDraftRequest extends Context.Service<AwayDraftRequest, {
  readonly source: AwayDraftSource;
}>()("tiger/capabilities/AwayDraftRequest") {}

export class AwayDraftAccess extends Context.Service<AwayDraftAccess, {
  readonly authorize: (
    request: AwayDraftAccessRequest,
  ) => Effect.Effect<AuthorizedAwayDraft, AwayDraftDenied | AwayDraftEvidenceUnavailable>;
}>()("tiger/capabilities/AwayDraftAccess") {}

export type AwayDraftServices = AwayDraftRequest | AwayDraftAccess | RequestTime;

export const awayDraftCreateContract = defineContract({
  name: "away_draft_create",
  description: AWAY_DRAFT_CREATE_DESCRIPTION,
  input: PlainJsonInput.pipe(Schema.decodeTo(AwayDraftCreateInput)),
  decodeOptions: strictFields,
  output: CreatedAwayDraft,
  failure: AwayDraftWriteFailure,
  annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
});

export const awayDraftGetContract = defineContract({
  name: "away_draft_get",
  description: AWAY_DRAFT_GET_DESCRIPTION,
  input: PlainJsonInput.pipe(Schema.decodeTo(AwayDraftGetInput)),
  decodeOptions: strictFields,
  output: LoadedAwayDraft,
  failure: AwayDraftReadFailure,
  annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
});

export const awayDraftEditContract = defineContract({
  name: "away_draft_edit",
  description: AWAY_DRAFT_EDIT_DESCRIPTION,
  input: PlainJsonInput.pipe(Schema.decodeTo(AwayDraftEditInput)),
  decodeOptions: strictFields,
  output: UpdatedAwayDraft,
  failure: AwayDraftWriteFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

function refuse(
  source: AwayDraftSource,
  status: AwayDraftRefusalStatus,
  reason: AwayDraftRefusalReason,
  message: string,
): Effect.Effect<never, AwayDraftReadFailure> {
  return Effect.fail<AwayDraftReadFailure>({ outcome: "refused", source, reason, status, message });
}

function failUnavailable(
  source: AwayDraftSource,
  reason: AwayDraftUnavailableReason,
  message: string,
): Effect.Effect<never, AwayDraftReadFailure> {
  return Effect.fail<AwayDraftReadFailure>({ outcome: "unavailable_evidence", source, reason, message });
}

function failUnknownCommit(
  source: AwayDraftSource,
  operation: "create" | "edit",
  message: string,
  draftId?: string,
): Effect.Effect<never, AwayDraftWriteFailure> {
  return Effect.fail<AwayDraftWriteFailure>(draftId === undefined
    ? { outcome: "unknown_commit", source, operation, message }
    : { outcome: "unknown_commit", source, operation, draftId, message });
}

function authorizeCaller(
  operation: AwayDraftOperation,
  draftId?: string,
): Effect.Effect<{ readonly source: AwayDraftSource; readonly now: string; readonly authorized: AuthorizedAwayDraft }, AwayDraftReadFailure, AwayDraftServices> {
  return Effect.gen(function*() {
    const { source } = yield* AwayDraftRequest;
    const { authorize } = yield* AwayDraftAccess;
    const { now } = yield* RequestTime;
    const request: AwayDraftAccessRequest = draftId === undefined ? { source, operation } : { source, operation, draftId };

    const authorized = yield* authorize(request).pipe(Effect.catchTags({
      AwayDraftDenied: denied => refuse(source, denied.status, denied.reason, denied.message),
      AwayDraftEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
    }));

    if (authorized.memberId.trim() === "") {
      return yield* Effect.die(new Error("Authorization returned an empty memberId."));
    }

    if (!isRaidRank(authorized.rank)) {
      return yield* refuse(source, 403, "forbidden", AWAY_DRAFT_FORBIDDEN_MESSAGE);
    }

    return { source, now, authorized };
  });
}

function decodeDraftResult(
  source: AwayDraftSource,
  expected: "created" | "updated",
  result: AwayDraftResult,
): Effect.Effect<CoreAwayDraft, AwayDraftReadFailure> {
  if (result.outcome === expected && result.draft !== undefined) {
    return Effect.succeed(result.draft);
  }

  return Match.value(result.outcome).pipe(
    Match.when("not_member", () => refuse(source, 403, "not_member", AWAY_DRAFT_NOT_MEMBER_MESSAGE)),
    Match.when("forbidden", () => refuse(source, 403, "forbidden", AWAY_DRAFT_FORBIDDEN_MESSAGE)),
    Match.when("invalid_dates", () => refuse(source, 400, "invalid_dates", AWAY_DRAFT_INVALID_DATES_MESSAGE)),
    Match.when("invalid_reason", () => refuse(source, 400, "invalid_reason", AWAY_DRAFT_INVALID_REASON_MESSAGE)),
    Match.when("unknown", () => refuse(source, 404, "not_found", AWAY_DRAFT_NOT_FOUND_MESSAGE)),
    Match.when("expired", () => refuse(source, 410, "expired", AWAY_DRAFT_EXPIRED_MESSAGE)),
    Match.whenOr("created", "updated", () => failUnavailable(source, "draft", AWAY_DRAFT_UNAVAILABLE_MESSAGE)),
    Match.exhaustive,
  );
}

export const awayDraftCreate = implement(awayDraftCreateContract, input => Effect.gen(function*() {
  const { source, now, authorized } = yield* authorizeCaller("create");

  const result = yield* authorized.create({
    fromDate: input.fromDate,
    toDate: input.toDate,
    reasonClass: input.reasonClass,
    now,
  }).pipe(Effect.catchTags({
    AwayDraftEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
    AwayDraftCommitUnknown: unknown => failUnknownCommit(source, "create", unknown.message),
  }));

  const draft = yield* decodeDraftResult(source, "created", result);

  return { outcome: "created", source, draft };
}));

export const awayDraftGet = implement(awayDraftGetContract, input => Effect.gen(function*() {
  const { source, now, authorized } = yield* authorizeCaller("get", input.draftId);

  const result = yield* authorized.get({
    draftId: input.draftId,
    now,
  }).pipe(Effect.catchTag("AwayDraftEvidenceUnavailable", missing => failUnavailable(source, missing.reason, missing.message)));

  const draft = yield* decodeDraftResult(source, "created", result);

  return { outcome: "found", source, draft };
}));

export const awayDraftEdit = implement(awayDraftEditContract, input => Effect.gen(function*() {
  const { source, now, authorized } = yield* authorizeCaller("edit", input.draftId);

  const result = yield* authorized.edit({
    draftId: input.draftId,
    fromDate: input.fromDate,
    toDate: input.toDate,
    reasonClass: input.reasonClass,
    now,
  }).pipe(Effect.catchTags({
    AwayDraftEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
    AwayDraftCommitUnknown: unknown => failUnknownCommit(source, "edit", unknown.message, input.draftId),
  }));

  const draft = yield* decodeDraftResult(source, "updated", result);

  return { outcome: "updated", source, draft };
}));
