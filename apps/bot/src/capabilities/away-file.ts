import { guildLocalDate } from "../stores/guild-date.ts";
import * as Match from "effect/Match";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";
import type { AwayConfirmOutcome } from "../stores/member-command-store.ts";
import { isRaidRank } from "../stores/member-policy.ts";
import { AGENT_TOOLS } from "../agent-tool-registry.ts";
import { wireTool } from "./projection.ts";
import { AWAY_REASONS, type AwayFiled, type AwayFiling } from "./away-data.ts";
import { AwayDraftId } from "./away-draft.ts";
import { Refusal, RequestTime, defineContract, implement, lazyValue, strictFields } from "./contract.ts";
import { PlainJsonInput, CalendarDate, jsonInputWithMessage, strictParameters } from "./effect-parameters.ts";
import { parseArguments } from "./tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

const AWAY_FILE_DESCRIPTION = "File an /away notice for the caller: from and to dates (YYYY-MM-DD, both days included) and a reason kind (work, family, travel or other). It saves the notice and takes the caller off the signups for raids inside the dates, like /away. Only the caller's own notice. Only saved means it was filed; unchanged means a notice with these dates was filed already. If a date or the reason is unclear, ask the member first.";

const AWAY_FILE_FIELDS = {
  from: "First day away, YYYY-MM-DD.",
  to: "Last day away, YYYY-MM-DD. The same as from for one day.",
  reason: "The kind of reason the member gave.",
} as const;

const AWAY_CONFIRM_DESCRIPTION = "Confirm one signed, caller-owned away notice draft through its durable owner.";

export const AWAY_FILE_INVALID_MESSAGE = "Give from and to as YYYY-MM-DD and a reason of work, family, travel or other. Nothing was changed.";

export const AWAY_FILE_REVERSED_DATES_MESSAGE = "The to date is before the from date. Nothing was changed.";

export const AWAY_FILE_PAST_DATES_MESSAGE = "That time off is in the past already. Nothing was changed.";

export const AWAY_FILE_NOT_MEMBER_MESSAGE = "Only active members can post away notices. Nothing was changed.";

export const AWAY_FILE_FORBIDDEN_MESSAGE = "Only raid ranks can post away notices. Nothing was changed.";

export const AWAY_FILE_INVALID_DATES_MESSAGE = "Those dates do not work. Nothing was changed.";

export const AWAY_FILE_INVALID_REASON_MESSAGE = "The reason must be work, family, travel or other. Nothing was changed.";

export const AWAY_FILE_ALREADY_CONFIRMED_MESSAGE = "That notice is saved already.";

export const AWAY_FILE_DRAFT_EXPIRED_MESSAGE = "The notice draft ran out. Nothing was changed. Try once more.";

export const AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE = "The notice could not be saved. Nothing was changed. Try once more.";

export const AWAY_FILE_ACCESS_UNAVAILABLE_MESSAGE = "Away notice access could not be checked. Nothing was changed. Try again.";

export const AWAY_FILE_UNKNOWN_COMMIT_MESSAGE = "The away notice could not be confirmed. Check your notices before trying again.";

export const AWAY_FILE_NOT_FOUND_MESSAGE = "Can't find that away notice.";

export const AWAY_FILE_SAVED_MESSAGE = "Saved. The signups inside these dates were withdrawn.";

export const AWAY_FILE_UNCHANGED_MESSAGE = "A notice with these dates is filed already. Nothing was changed.";

export const AWAY_FILE_SOURCES = ["chat", "addon"] as const;

export const AwayFileSource = Schema.Literals(AWAY_FILE_SOURCES);

export type AwayFileSource = typeof AwayFileSource.Type;

export const AWAY_CONFIRM_SOURCES = ["chat", "addon", "discord"] as const;

export const AwayConfirmSource = Schema.Literals(AWAY_CONFIRM_SOURCES);

export type AwayConfirmSource = typeof AwayConfirmSource.Type;

export const AwayReason = Schema.Literals(AWAY_REASONS);

export type AwayReason = typeof AwayReason.Type;

export const AwayFileInput = Schema.Struct({
  from: CalendarDate.annotate({ description: AWAY_FILE_FIELDS.from }),
  to: CalendarDate.annotate({ description: AWAY_FILE_FIELDS.to }),
  reason: AwayReason.annotate({ description: AWAY_FILE_FIELDS.reason }),
});

export type AwayFileInput = AwayFiling;

export const AwayConfirmInput = Schema.Struct({
  draftId: AwayDraftId,
});

export type AwayConfirmInput = typeof AwayConfirmInput.Type;

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const AwayFileBotLogStatus = Schema.Literals(["recorded", "skipped", "failed"]);

export type AwayFileBotLogStatus = typeof AwayFileBotLogStatus.Type;

export const AwayFileSavedBotLogStatus = Schema.Literals(["recorded", "failed"]);

export const AwayFileNotice = Schema.Struct({
  noticeId: Schema.optionalKey(Schema.String),
  from: Schema.String,
  to: Schema.String,
  reason: AwayReason,
});

export type ExistingAwayNotice = typeof AwayFileNotice.Type;

export const SavedAwayFileNotice = Schema.Struct({
  outcome: Schema.Literal("saved"),
  source: AwayFileSource,
  draftId: AwayDraftId,
  notice: AwayFileNotice,
  withdrawnSignups: NonNegativeInt,
  botLog: AwayFileSavedBotLogStatus,
});

export const UnchangedAwayFileNotice = Schema.Struct({
  outcome: Schema.Literal("unchanged"),
  source: AwayFileSource,
  notice: AwayFileNotice,
  botLog: Schema.Literal("skipped"),
});

export const SavedAwayConfirmNotice = Schema.Struct({
  outcome: Schema.Literal("saved"),
  source: Schema.Literal("discord"),
  draftId: AwayDraftId,
  notice: Schema.optionalKey(AwayFileNotice),
  withdrawnSignups: NonNegativeInt,
  botLog: AwayFileBotLogStatus,
});

export const AwayFileOutput = Schema.Union([
  SavedAwayFileNotice,
  UnchangedAwayFileNotice,
]);

export type AwayFileOutput = typeof AwayFileOutput.Type;

export type AwayConfirmOutput = typeof SavedAwayConfirmNotice.Type;

export const AwayFileRefusalStatus = Schema.Literals([400, 403, 404, 409, 410]);

export type AwayFileRefusalStatus = typeof AwayFileRefusalStatus.Type;

export const AwayFileRefusalReason = Schema.Literals([
  "invalid_dates",
  "past_dates",
  "invalid_reason",
  "not_member",
  "forbidden",
  "not_found",
  "already_confirmed",
  "expired",
]);

export type AwayFileRefusalReason = typeof AwayFileRefusalReason.Type;

export const AwayFileUnavailableReason = Schema.Literals([
  "access",
  "read",
  "draft",
  "draft_expired",
  "binding",
]);

export type AwayFileUnavailableReason = typeof AwayFileUnavailableReason.Type;

export const RefusedAwayFile = Schema.Struct({
  outcome: Schema.Literal("refused"),
  source: AwayConfirmSource,
  reason: AwayFileRefusalReason,
  status: AwayFileRefusalStatus,
  message: Schema.String,
});

export const UnavailableEvidenceAwayFile = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  source: AwayConfirmSource,
  reason: AwayFileUnavailableReason,
  message: Schema.String,
});

export const UnknownCommitAwayFile = Schema.Struct({
  outcome: Schema.Literal("unknown_commit"),
  source: AwayConfirmSource,
  draftId: AwayDraftId,
  message: Schema.String,
});

export const AwayFileFailure = Schema.Union([
  RefusedAwayFile,
  UnavailableEvidenceAwayFile,
  UnknownCommitAwayFile,
]);

export type AwayFileFailure = typeof AwayFileFailure.Type;

export class AwayFileDenied extends Schema.TaggedError<AwayFileDenied>()("AwayFileDenied", {
  status: AwayFileRefusalStatus,
  reason: AwayFileRefusalReason,
  message: Schema.String,
}) {}

export class AwayFileEvidenceUnavailable extends Schema.TaggedError<AwayFileEvidenceUnavailable>()("AwayFileEvidenceUnavailable", {
  reason: AwayFileUnavailableReason,
  message: Schema.String,
}) {}

export class AwayFileCommitUnknown extends Schema.TaggedError<AwayFileCommitUnknown>()("AwayFileCommitUnknown", {
  message: Schema.Literal(AWAY_FILE_UNKNOWN_COMMIT_MESSAGE),
}) {}

export class AwayFileLogFailed extends Schema.TaggedError<AwayFileLogFailed>()("AwayFileLogFailed", {}) {}

export interface AwayLogEntry {
  readonly draftId: string;
  readonly from: string;
  readonly to: string;
  readonly reason: AwayReason;
}

export type AwayConfirmCommitResult =
  | {
    readonly outcome: "confirmed";
    readonly notice?: ExistingAwayNotice;
    readonly withdrawnSignups: number;
    readonly recordLog: (entry: AwayLogEntry) => Effect.Effect<void, AwayFileLogFailed>;
  }
  | {
    readonly outcome: Exclude<AwayConfirmOutcome, "confirmed">;
  };

export type ConfirmAwayDraft = (request: {
  readonly draftId: string;
  readonly now: string;
}) => Effect.Effect<AwayConfirmCommitResult, AwayFileEvidenceUnavailable | AwayFileCommitUnknown>;

export interface AwayFileAccessRequest {
  readonly source: AwayFileSource;
}

export interface AwayConfirmAccessRequest {
  readonly draftId: string;
  readonly source: "discord";
}

export interface AwayDuplicateLookupRequest {
  readonly from: string;
  readonly to: string;
  readonly now: string;
}

export interface AwayPrepareDraftRequest {
  readonly from: string;
  readonly to: string;
  readonly reason: AwayReason;
  readonly now: string;
}

export interface AuthorizedAwayConfirm {
  readonly memberId: string;
  readonly rank: string;
  readonly confirm: ConfirmAwayDraft;
}

export interface AuthorizedAwayFile {
  readonly memberId: string;
  readonly rank: string;
  readonly findDuplicate: (
    request: AwayDuplicateLookupRequest,
  ) => Effect.Effect<ExistingAwayNotice | undefined, AwayFileDenied | AwayFileEvidenceUnavailable>;
  readonly prepareDraft: (
    request: AwayPrepareDraftRequest,
  ) => Effect.Effect<{ readonly draftId: string; readonly confirm: ConfirmAwayDraft }, AwayFileDenied | AwayFileEvidenceUnavailable>;
}

export class AwayFileRequest extends Context.Service<AwayFileRequest, {
  readonly source: AwayFileSource;
}>()("tiger/capabilities/AwayFileRequest") {}

export class AwayFileAccess extends Context.Service<AwayFileAccess, {
  readonly authorize: (
    request: AwayFileAccessRequest,
  ) => Effect.Effect<AuthorizedAwayFile, AwayFileDenied | AwayFileEvidenceUnavailable>;
}>()("tiger/capabilities/AwayFileAccess") {}

export class AwayConfirmAccess extends Context.Service<AwayConfirmAccess, {
  readonly authorize: (
    request: AwayConfirmAccessRequest,
  ) => Effect.Effect<AuthorizedAwayConfirm, AwayFileDenied | AwayFileEvidenceUnavailable>;
}>()("tiger/capabilities/AwayConfirmAccess") {}

const awayFileParameters = lazyValue((): JsonSchema.JsonSchema => strictParameters(AwayFileInput));

export const fileMyTimeOffContract = defineContract({
  name: "file_my_time_off",
  description: AWAY_FILE_DESCRIPTION,
  access: AGENT_TOOLS.file_my_time_off,
  get parameters(): JsonSchema.JsonSchema {
    return awayFileParameters();
  },
  input: jsonInputWithMessage(AwayFileInput, AWAY_FILE_INVALID_MESSAGE),
  decodeOptions: strictFields,
  output: AwayFileOutput,
  failure: AwayFileFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

export const awayConfirmContract = defineContract({
  name: "away_confirm",
  description: AWAY_CONFIRM_DESCRIPTION,
  input: PlainJsonInput.pipe(Schema.decodeTo(AwayConfirmInput)),
  decodeOptions: strictFields,
  output: SavedAwayConfirmNotice,
  failure: AwayFileFailure,
  annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
});

function refuse(
  source: AwayConfirmSource,
  status: AwayFileRefusalStatus,
  reason: AwayFileRefusalReason,
  message: string,
): Effect.Effect<never, AwayFileFailure> {
  return Effect.fail<AwayFileFailure>({ outcome: "refused", source, reason, status, message });
}

function failUnavailable(
  source: AwayConfirmSource,
  reason: AwayFileUnavailableReason,
  message: string,
): Effect.Effect<never, AwayFileFailure> {
  return Effect.fail<AwayFileFailure>({ outcome: "unavailable_evidence", source, reason, message });
}

function failUnknownCommit(
  source: AwayConfirmSource,
  draftId: string,
  message: string,
): Effect.Effect<never, AwayFileFailure> {
  return Effect.fail<AwayFileFailure>({ outcome: "unknown_commit", source, draftId, message });
}

function verifyAuthorizedCaller(
  source: AwayConfirmSource,
  caller: { readonly memberId: string; readonly rank: string },
): Effect.Effect<void, AwayFileFailure> {
  if (caller.memberId.trim() === "") {
    return Effect.die(new Error("Authorization returned an empty memberId."));
  }

  if (!isRaidRank(caller.rank)) {
    return refuse(source, 403, "forbidden", AWAY_FILE_FORBIDDEN_MESSAGE);
  }

  return Effect.void;
}

function mapDeniedOrUnavailable(source: AwayConfirmSource) {
  return {
    AwayFileDenied: (denied: AwayFileDenied) => refuse(source, denied.status, denied.reason, denied.message),
    AwayFileEvidenceUnavailable: (missing: AwayFileEvidenceUnavailable) => failUnavailable(source, missing.reason, missing.message),
  };
}

function recordPostSaveLog(
  recordLog: (entry: AwayLogEntry) => Effect.Effect<void, AwayFileLogFailed>,
  entry: AwayLogEntry,
): Effect.Effect<"recorded" | "failed"> {
  return recordLog(entry).pipe(
    Effect.as<"recorded" | "failed">("recorded"),
    Effect.catchTag("AwayFileLogFailed", () => Effect.succeed<"recorded" | "failed">("failed")),
  );
}

type ConfirmTarget =
  | {
    readonly kind: "file";
    readonly source: AwayFileSource;
    readonly fallbackNotice: ExistingAwayNotice;
    readonly findDuplicate: AuthorizedAwayFile["findDuplicate"];
  }
  | {
    readonly kind: "confirm";
    readonly source: "discord";
  };

type ConfirmedOutcome =
  | { readonly kind: "saved"; readonly notice?: ExistingAwayNotice; readonly withdrawnSignups: number; readonly botLog: AwayFileBotLogStatus }
  | { readonly kind: "unchanged"; readonly notice: ExistingAwayNotice };

function confirmAwayDraft(
  draftId: string,
  now: string,
  confirm: ConfirmAwayDraft,
  target: ConfirmTarget,
): Effect.Effect<ConfirmedOutcome, AwayFileFailure> {
  return Effect.gen(function*() {
    const { source } = target;

    const committed = yield* confirm({ draftId, now }).pipe(Effect.catchTags({
      AwayFileEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
      AwayFileCommitUnknown: unknown => failUnknownCommit(source, draftId, unknown.message),
    }));

    return yield* Match.value(committed).pipe(
      Match.discriminatorsExhaustive("outcome")({
        confirmed: current => Effect.gen(function*() {
          const notice = current.notice ?? (target.kind === "file" ? target.fallbackNotice : undefined);

          if (notice === undefined) {
            return { kind: "saved" as const, withdrawnSignups: current.withdrawnSignups, botLog: "skipped" as const };
          }

          const botLog = yield* recordPostSaveLog(current.recordLog, {
            draftId,
            from: notice.from,
            to: notice.to,
            reason: notice.reason,
          });

          return { kind: "saved" as const, notice, withdrawnSignups: current.withdrawnSignups, botLog };
        }),
        already_confirmed: () => Effect.gen(function*() {
          if (target.kind === "file") {
            const twin = yield* target.findDuplicate({
              from: target.fallbackNotice.from,
              to: target.fallbackNotice.to,
              now,
            }).pipe(Effect.catchTags({
              AwayFileDenied: () => Effect.succeed<ExistingAwayNotice | undefined>(undefined),
              AwayFileEvidenceUnavailable: missing => failUnavailable(source, missing.reason, missing.message),
            }));

            if (twin !== undefined) {
              return { kind: "unchanged" as const, notice: twin };
            }
          }

          return yield* refuse(source, 409, "already_confirmed", AWAY_FILE_ALREADY_CONFIRMED_MESSAGE);
        }),
        not_member: () => refuse(source, 403, "not_member", AWAY_FILE_NOT_MEMBER_MESSAGE),
        forbidden: () => refuse(source, 403, "forbidden", AWAY_FILE_FORBIDDEN_MESSAGE),
        invalid_dates: () => refuse(source, 400, "invalid_dates", AWAY_FILE_INVALID_DATES_MESSAGE),
        expired: () => target.kind === "file"
          ? failUnavailable(source, "draft_expired", AWAY_FILE_DRAFT_EXPIRED_MESSAGE)
          : refuse(source, 410, "expired", AWAY_FILE_DRAFT_EXPIRED_MESSAGE),
        unknown: () => target.kind === "file"
          ? failUnavailable(source, "draft", AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE)
          : refuse(source, 404, "not_found", AWAY_FILE_NOT_FOUND_MESSAGE),
      }),
    );
  });
}

export const awayFile = implement(fileMyTimeOffContract, input => Effect.gen(function*() {
  const { source } = yield* AwayFileRequest;
  const { authorize } = yield* AwayFileAccess;
  const { now } = yield* RequestTime;
  const { from, to, reason } = input;

  if (to < from) {
    return yield* refuse(source, 400, "invalid_dates", AWAY_FILE_REVERSED_DATES_MESSAGE);
  }

  if (to < guildLocalDate(now)) {
    return yield* refuse(source, 400, "past_dates", AWAY_FILE_PAST_DATES_MESSAGE);
  }

  const authorized = yield* authorize({ source }).pipe(Effect.catchTags(mapDeniedOrUnavailable(source)));

  yield* verifyAuthorizedCaller(source, authorized);

  const existing = yield* authorized.findDuplicate({ from, to, now }).pipe(
    Effect.catchTags(mapDeniedOrUnavailable(source)),
  );

  if (existing !== undefined) {
    return { outcome: "unchanged", source, notice: existing, botLog: "skipped" };
  }

  const prepared = yield* authorized.prepareDraft({ from, to, reason, now }).pipe(
    Effect.catchTags(mapDeniedOrUnavailable(source)),
  );

  const fallbackNotice: ExistingAwayNotice = { from, to, reason };

  const confirmed = yield* confirmAwayDraft(prepared.draftId, now, prepared.confirm, {
    kind: "file",
    source,
    fallbackNotice,
    findDuplicate: authorized.findDuplicate,
  });

  if (confirmed.kind === "unchanged") {
    return { outcome: "unchanged", source, notice: confirmed.notice, botLog: "skipped" };
  }

  return {
    outcome: "saved",
    source,
    draftId: prepared.draftId,
    notice: confirmed.notice ?? fallbackNotice,
    withdrawnSignups: confirmed.withdrawnSignups,
    botLog: confirmed.botLog === "recorded" ? "recorded" : "failed",
  };
}));

export const awayConfirm = implement(awayConfirmContract, input => Effect.gen(function*() {
  const { authorize } = yield* AwayConfirmAccess;
  const { now } = yield* RequestTime;
  const source = "discord" as const;

  const authorized = yield* authorize({ draftId: input.draftId, source }).pipe(
    Effect.catchTags(mapDeniedOrUnavailable(source)),
  );

  yield* verifyAuthorizedCaller(source, authorized);

  const confirmed = yield* confirmAwayDraft(input.draftId, now, authorized.confirm, {
    kind: "confirm",
    source,
  });

  if (confirmed.kind === "unchanged") {
    return yield* refuse(source, 409, "already_confirmed", AWAY_FILE_ALREADY_CONFIRMED_MESSAGE);
  }

  const { kind, ...saved } = confirmed;

  return { outcome: kind, source, draftId: input.draftId, ...saved };
}));

const FileMyTimeOffWireOutput = Schema.Struct({
  outcome: Schema.Literals(["saved", "unchanged"]),
  notice: AwayFileNotice,
  withdrawnSignups: Schema.optionalKey(Schema.Int),
  message: Schema.String,
});

const AwayFileErrorInput = Schema.Struct({
  error: Schema.String,
  retryable: Schema.optionalKey(Schema.Literal(true)),
});

const decodeAwayFileError = lazyValue(() => Schema.decodeUnknownSync(AwayFileErrorInput, strictFields));

export function projectAwayFileTool<R>(
  file: (input: Schema.Json) => Effect.Effect<AwayFiled, Error, R>,
): ReadOnlyTextTool<Error, R> {
  return wireTool(
    fileMyTimeOffContract,
    { output: FileMyTimeOffWireOutput, failure: Refusal },
    raw => Effect.map(file(parseArguments(raw)), reply => {
      if (!("error" in reply)) return reply;

      return { error: decodeAwayFileError()(reply).error };
    }),
  );
}
