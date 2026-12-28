import * as Match from "effect/Match";
import { AWAY_REMOVE_INVALID_MESSAGE } from "./away.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";
import type { AwayRemoveClaimedOutcome, AwayRemoveOutcome } from "../stores/member-command-store.ts";
import { isRaidRank } from "../stores/member-policy.ts";
import { AGENT_TOOLS } from "../agent-tool-registry.ts";
import { wireTool } from "./projection.ts";
import { Refusal, defineContract, implement, lazyValue, strictFields } from "./contract.ts";
import { jsonInputWithMessage, strictParameters } from "./effect-parameters.ts";
import { parseArguments } from "./tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

const AWAY_REMOVE_DESCRIPTION = "Remove one of the caller's own open /away notices, after my_time_off. Give its noticeId from that read. Only removed means it is gone. It does not put the caller back on signups that the notice withdrew: tell the member to sign up again for those raids.";

const AWAY_REMOVE_FIELDS = {
  noticeId: "The noticeId of one notice from my_time_off.",
} as const;

const REMOVE_MY_TIME_OFF_MESSAGES: Readonly<Record<AwayRemoveOutcome, string>> = {
  removed: "Saved. The notice is removed.",
  already_removed: "That notice was removed already.",
  not_member: "Only active members can manage away notices. Nothing was changed.",
  forbidden: "Only raid ranks can manage away notices. Nothing was changed.",
  not_found: "That is not one of the caller's open notices, or it is gone already. Read my_time_off again. Nothing was changed.",
};

const REMOVE_MY_TIME_OFF_OUTCOMES = [
  "removed",
  "already_removed",
  "not_member",
  "forbidden",
  "not_found",
] as const satisfies readonly AwayRemoveOutcome[];

export const AWAY_REMOVE_NOT_MEMBER_MESSAGE = "Only active members can manage away notices.";

export const AWAY_REMOVE_FORBIDDEN_MESSAGE = "Only raid ranks can manage away notices.";

export const AWAY_REMOVE_NOT_FOUND_MESSAGE = "That away notice was not found.";

export const AWAY_REMOVE_ACCESS_UNAVAILABLE_MESSAGE = "Away notice access could not be checked. Nothing was changed. Try again.";

export const AWAY_REMOVE_UNKNOWN_COMMIT_MESSAGE = "The away notice removal could not be confirmed. Check your notices before trying again.";

export const AWAY_REMOVE_SOURCES = ["chat", "addon", "discord"] as const;

export const AwayRemoveSource = Schema.Literals(AWAY_REMOVE_SOURCES);

export type AwayRemoveSource = typeof AwayRemoveSource.Type;

const NoticeId = Schema.String.check(Schema.isMinCodePoints(1), Schema.isMaxCodePoints(40));

export const AwayRemoveInput = Schema.Struct({
  noticeId: NoticeId.annotate({ description: AWAY_REMOVE_FIELDS.noticeId }),
});

export type AwayRemoveInput = typeof AwayRemoveInput.Type;

export const AwayRemoveRefusalStatus = Schema.Literals([403, 404]);

export type AwayRemoveRefusalStatus = typeof AwayRemoveRefusalStatus.Type;

export const AwayRemoveRefusalReason = Schema.Literals([
  "not_member",
  "forbidden",
  "not_found",
]);

export type AwayRemoveRefusalReason = typeof AwayRemoveRefusalReason.Type;

export const AwayRemoveUnavailableReason = Schema.Literals(["access", "binding", "prepare"]);

export type AwayRemoveUnavailableReason = typeof AwayRemoveUnavailableReason.Type;

export const RemovedAwayNotice = Schema.Struct({
  outcome: Schema.Literal("removed"),
  noticeId: NoticeId,
  source: AwayRemoveSource,
});

export const AlreadyRemovedAwayNotice = Schema.Struct({
  outcome: Schema.Literal("already_removed"),
  noticeId: NoticeId,
  source: AwayRemoveSource,
});

export const AwayRemoveOutput = Schema.Union([
  RemovedAwayNotice,
  AlreadyRemovedAwayNotice,
]);

export type AwayRemoveOutput = typeof AwayRemoveOutput.Type;

export const RefusedAwayRemove = Schema.Struct({
  outcome: Schema.Literal("refused"),
  noticeId: NoticeId,
  source: AwayRemoveSource,
  reason: AwayRemoveRefusalReason,
  status: AwayRemoveRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceAwayRemove = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  noticeId: NoticeId,
  source: AwayRemoveSource,
  reason: AwayRemoveUnavailableReason,
  message: Schema.String,
});

export const UnknownCommitAwayRemove = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  noticeId: NoticeId,
  source: AwayRemoveSource,
  message: Schema.String,
});

export const AwayRemoveFailure = Schema.Union([
  RefusedAwayRemove,
  UnavailableEvidenceAwayRemove,
  UnknownCommitAwayRemove,
  Schema.Struct({
    outcome: Schema.Literal("claim_lost"),
    noticeId: NoticeId,
    source: Schema.Literal("addon"),
  }),
]);

export type AwayRemoveFailure = typeof AwayRemoveFailure.Type;

export interface AwayRemoveAccessRequest {
  readonly noticeId: string;
  readonly source: AwayRemoveSource;
}

export interface AwayRemoveApplyRequest {
  readonly noticeId: string;
}

export interface AuthorizedAwayRemove {
  readonly memberId: string;
  readonly rank: string;
  readonly remove: (
    request: AwayRemoveApplyRequest,
  ) => Effect.Effect<AwayRemoveClaimedOutcome, AwayRemoveCommitUnknown | AwayRemoveEvidenceUnavailable>;
}

export class AwayRemoveDenied extends Schema.TaggedError<AwayRemoveDenied>()("AwayRemoveDenied", {
  status: AwayRemoveRefusalStatus,
  reason: AwayRemoveRefusalReason,
  message: Schema.String,
}) {}

export class AwayRemoveEvidenceUnavailable extends Schema.TaggedError<AwayRemoveEvidenceUnavailable>()("AwayRemoveEvidenceUnavailable", {
  reason: AwayRemoveUnavailableReason,
  message: Schema.String,
}) {}

export class AwayRemoveCommitUnknown extends Schema.TaggedError<AwayRemoveCommitUnknown>()("AwayRemoveCommitUnknown", {
  message: Schema.Literal(AWAY_REMOVE_UNKNOWN_COMMIT_MESSAGE),
}) {}

export class AwayRemoveRequest extends Context.Service<AwayRemoveRequest, {
  readonly source: AwayRemoveSource;
}>()("tiger/capabilities/AwayRemoveRequest") {}

export class AwayRemoveAccess extends Context.Service<AwayRemoveAccess, {
  readonly authorize: (
    request: AwayRemoveAccessRequest,
  ) => Effect.Effect<AuthorizedAwayRemove, AwayRemoveDenied | AwayRemoveEvidenceUnavailable>;
}>()("tiger/capabilities/AwayRemoveAccess") {}

const awayRemoveParameters = lazyValue((): JsonSchema.JsonSchema => strictParameters(AwayRemoveInput));

export const removeMyTimeOffContract = defineContract({
  name: "remove_my_time_off",
  description: AWAY_REMOVE_DESCRIPTION,
  access: AGENT_TOOLS.remove_my_time_off,
  get parameters(): JsonSchema.JsonSchema {
    return awayRemoveParameters();
  },
  input: jsonInputWithMessage(AwayRemoveInput, AWAY_REMOVE_INVALID_MESSAGE),
  decodeOptions: strictFields,
  output: AwayRemoveOutput,
  failure: AwayRemoveFailure,
  annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
});

function refuse(
  noticeId: string,
  source: AwayRemoveSource,
  status: AwayRemoveRefusalStatus,
  reason: AwayRemoveRefusalReason,
  message: string,
): Effect.Effect<never, AwayRemoveFailure> {
  return Effect.fail<AwayRemoveFailure>({ outcome: "refused", noticeId, source, reason, status, message });
}

function failUnavailable(
  noticeId: string,
  source: AwayRemoveSource,
  reason: AwayRemoveUnavailableReason,
  message: string,
): Effect.Effect<never, AwayRemoveFailure> {
  return Effect.fail<AwayRemoveFailure>({ outcome: "unavailable_evidence", noticeId, source, reason, message });
}

function failUnknownCommit(
  noticeId: string,
  source: AwayRemoveSource,
  message: string,
): Effect.Effect<never, AwayRemoveFailure> {
  return Effect.fail<AwayRemoveFailure>({ outcome: "unknown_commit", noticeId, source, message });
}

export const awayRemove = implement(removeMyTimeOffContract, input => Effect.gen(function*() {
  const { source } = yield* AwayRemoveRequest;
  const { authorize } = yield* AwayRemoveAccess;

  const authorized = yield* authorize({
    noticeId: input.noticeId,
    source,
  }).pipe(Effect.catchTags({
    AwayRemoveDenied: denied => refuse(input.noticeId, source, denied.status, denied.reason, denied.message),
    AwayRemoveEvidenceUnavailable: missing => failUnavailable(input.noticeId, source, missing.reason, missing.message),
  }));

  if (authorized.memberId.trim() === "") {
    return yield* Effect.die(new Error("Authorization returned an empty memberId."));
  }

  if (!isRaidRank(authorized.rank)) {
    return yield* refuse(input.noticeId, source, 403, "forbidden", AWAY_REMOVE_FORBIDDEN_MESSAGE);
  }

  const outcome = yield* authorized.remove({ noticeId: input.noticeId }).pipe(Effect.catchTags({
    AwayRemoveCommitUnknown: unknown => failUnknownCommit(input.noticeId, source, unknown.message),
    AwayRemoveEvidenceUnavailable: missing => failUnavailable(input.noticeId, source, missing.reason, missing.message),
  }));

  return yield* Match.value(outcome).pipe(
    Match.when("claim_lost", current => source !== "addon"
      ? Effect.die(new Error("Only the installer can lose a calendar claim."))
      : Effect.fail<AwayRemoveFailure>({ outcome: current, noticeId: input.noticeId, source })),
    Match.whenOr("removed", "already_removed", current => Effect.succeed({ outcome: current, noticeId: input.noticeId, source })),
    Match.when("not_member", () => refuse(input.noticeId, source, 403, "not_member", AWAY_REMOVE_NOT_MEMBER_MESSAGE)),
    Match.when("forbidden", () => refuse(input.noticeId, source, 403, "forbidden", AWAY_REMOVE_FORBIDDEN_MESSAGE)),
    Match.when("not_found", () => refuse(input.noticeId, source, 404, "not_found", AWAY_REMOVE_NOT_FOUND_MESSAGE)),
    Match.exhaustive,
  );
}));

const RemoveMyTimeOffWireOutput = Schema.Struct({
  outcome: Schema.Literals(REMOVE_MY_TIME_OFF_OUTCOMES),
  message: Schema.String,
});

export type RemoveMyTimeOffReply = typeof RemoveMyTimeOffWireOutput.Type;

export type RemoveMyTimeOffWireReply = RemoveMyTimeOffReply | { readonly error: string };

export function projectAwayRemoveOutcome(outcome: AwayRemoveOutcome): RemoveMyTimeOffReply {
  return { outcome, message: REMOVE_MY_TIME_OFF_MESSAGES[outcome] };
}

export function projectAwayRemoveTool<R>(
  remove: (input: Schema.Json) => Effect.Effect<RemoveMyTimeOffWireReply, Error, R>,
): ReadOnlyTextTool<Error, R> {
  return wireTool(
    removeMyTimeOffContract,
    { output: RemoveMyTimeOffWireOutput, failure: Refusal },
    raw => remove(parseArguments(raw)),
  );
}
