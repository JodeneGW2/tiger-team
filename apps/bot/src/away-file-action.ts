import { projectAbsenceNotice } from "./away-notice.ts";
import { awayWrite } from "./away-write.ts";
import { failureOutcome } from "./store-effects.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import type { EventNamespace } from "./events-object.ts";
import { createAwayDraft, editAwayDraft, type AwayDraftProblem } from "./away-draft-action.ts";
import { dateRange, plainName } from "./bot-log.ts";
import { findLeaseLost, isLeaseStop } from "./capabilities/lease.ts";
import {
  AWAY_FILE_ACCESS_UNAVAILABLE_MESSAGE,
  AWAY_FILE_DRAFT_EXPIRED_MESSAGE,
  AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE,
  AWAY_FILE_FORBIDDEN_MESSAGE,
  AWAY_FILE_INVALID_DATES_MESSAGE,
  AWAY_FILE_INVALID_REASON_MESSAGE,
  AWAY_FILE_NOT_MEMBER_MESSAGE,
  AWAY_FILE_UNKNOWN_COMMIT_MESSAGE,
  AwayConfirmAccess,
  AwayFileAccess,
  AwayFileCommitUnknown,
  AwayFileDenied,
  AwayFileEvidenceUnavailable,
  AwayFileLogFailed,
  AwayFileRequest,
  awayConfirm,
  awayConfirmContract,
  awayFile,
  fileMyTimeOffContract,
  type AwayConfirmCommitResult,
  type AwayConfirmOutput,
  type AwayFileFailure,
  type AwayFileOutput,
  type AwayFileSource,
  type AwayLogEntry,
  type AwayReason,
  type ConfirmAwayDraft,
  type ExistingAwayNotice,
} from "./capabilities/away-file.ts";
import { checkInput, InvalidInput, RequestTime, runEffect as run } from "./capabilities/contract.ts";
import { mapMemberCommandError } from "./domain/member-commands.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import type { D1Failed } from "./stores/d1.ts";
import { MemberCommandStore, type AwayCalendarClaim } from "./stores/member-command-store.ts";
import { isRaidRank } from "./stores/member-policy.ts";

const WAKE_CONCURRENCY = 4;

export type WakeAwayEvents = (eventIds: readonly string[]) => Effect.Effect<void>;

export function wakeEventObjects(objects: EventNamespace | undefined): WakeAwayEvents | undefined {
  if (objects === undefined) return undefined;

  return eventIds => {
    const distinct = [...new Set(eventIds)];

    if (distinct.length === 0) return Effect.void;

    return Effect.forEach(
      distinct,
      id => Effect.tryPromise({
        try: () => Promise.resolve(objects.getByName(id).wake()),
        catch: cause => cause,
      }).pipe(
        Effect.catch(() => Effect.sync(() => {
          console.warn(JSON.stringify({ event: "away_event_wake_failed", eventId: id }));
        })),
      ),
      { concurrency: WAKE_CONCURRENCY, discard: true },
    );
  };
}

export interface AwayFileActionContext {
  readonly memberId: string;
  readonly source: AwayFileSource;
  readonly calendarClaim?: AwayCalendarClaim;
  readonly wakeAwayEvents?: WakeAwayEvents | undefined;
  readonly now: string;
}

export interface AwayFileActionRequest extends AwayFileActionContext {
  readonly from: string;
  readonly to: string;
  readonly reason: AwayReason;
}

export interface AwayConfirmActionRequest {
  readonly memberId: string;
  readonly draftId: string;
  readonly wakeAwayEvents?: WakeAwayEvents | undefined;
  readonly now: string;
}

export type AwayActionOutcome<T> =
  | { readonly kind: "applied"; readonly decision: T; readonly logCause?: D1Failed }
  | { readonly kind: "refused"; readonly decision: Extract<AwayFileFailure, { readonly outcome: "refused" }> }
  | { readonly kind: "unavailable_evidence"; readonly decision: Extract<AwayFileFailure, { readonly outcome: "unavailable_evidence" }>; readonly cause?: D1Failed | InvalidInput }
  | { readonly kind: "unknown_commit"; readonly decision: Extract<AwayFileFailure, { readonly outcome: "unknown_commit" }>; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

export type AwayFileActionOutcome = AwayActionOutcome<AwayFileOutput>;

export type AwayConfirmActionOutcome = AwayActionOutcome<AwayConfirmOutput>;

type AwayFileService = MemberCommandStore | BotLogStore;

type AwayFileQueryRunner = <A>(program: Effect.Effect<A, D1Failed, AwayFileService>) => Effect.Effect<A, D1Failed>;

type AwayDraftRunner = <A>(program: Effect.Effect<A, AwayDraftProblem | InvalidInput, MemberCommandStore>) => Effect.Effect<A, AwayDraftProblem | InvalidInput>;

interface Actor {
  readonly member_id: string;
}

function resolveFilePayload(
  request: AwayFileActionRequest | AwayFileActionContext,
  input: Schema.Json | undefined,
): Schema.Json {
  if (input !== undefined) return input;

  if ("from" in request) return { from: request.from, to: request.to, reason: request.reason };

  return null;
}

function createAwayExecution(memberId: string, runQuery: AwayFileQueryRunner) {
  let cause: D1Failed | InvalidInput | undefined;
  let logCause: D1Failed | undefined;
  let affectedEventIds: readonly string[] = [];

  function runReadStep<T>(
    reason: "access" | "read",
    work: (store: MemberCommandStore["Service"]) => Effect.Effect<T, D1Failed>,
  ): Effect.Effect<T, AwayFileEvidenceUnavailable> {
    return runQuery(Effect.flatMap(MemberCommandStore, work)).pipe(
      Effect.mapError(mapMemberCommandError),
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        if (lease !== null) return Effect.die(lease);

        cause = error;

        return Effect.fail(new AwayFileEvidenceUnavailable({
          reason,
          message: reason === "access" ? AWAY_FILE_ACCESS_UNAVAILABLE_MESSAGE : AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE,
        }));
      }),
    );
  }

  function mapDraftProblem(problem: AwayDraftProblem | InvalidInput): AwayFileDenied | AwayFileEvidenceUnavailable {
    if (problem instanceof InvalidInput) {
      cause = problem;

      return new AwayFileEvidenceUnavailable({ reason: "draft", message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE });
    }

    const { decision } = problem;

    if (decision.outcome === "refused") {
      return Match.value(decision.reason).pipe(
        Match.literalsExhaustive({
          not_member: () => new AwayFileDenied({ status: 403, reason: "not_member", message: AWAY_FILE_NOT_MEMBER_MESSAGE }),
          forbidden: () => new AwayFileDenied({ status: 403, reason: "forbidden", message: AWAY_FILE_FORBIDDEN_MESSAGE }),
          invalid_dates: () => new AwayFileDenied({ status: 400, reason: "invalid_dates", message: AWAY_FILE_INVALID_DATES_MESSAGE }),
          invalid_reason: () => new AwayFileDenied({ status: 400, reason: "invalid_reason", message: AWAY_FILE_INVALID_REASON_MESSAGE }),
          expired: () => new AwayFileEvidenceUnavailable({ reason: "draft_expired", message: AWAY_FILE_DRAFT_EXPIRED_MESSAGE }),
          not_found: () => new AwayFileEvidenceUnavailable({ reason: "draft", message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE }),
        }),
      );
    }

    cause = problem.cause;

    return new AwayFileEvidenceUnavailable({ reason: "draft", message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE });
  }

  function authorizeMember(): Effect.Effect<{ readonly actor: Actor; readonly rank: string }, AwayFileDenied | AwayFileEvidenceUnavailable> {
    if (memberId.trim() === "") {
      return Effect.die(new Error("Away file actor memberId must not be empty."));
    }

    const actor: Actor = { member_id: memberId };

    return runReadStep("access", store => store.profile(actor)).pipe(
      Effect.flatMap((profile): Effect.Effect<{ readonly actor: Actor; readonly rank: string }, AwayFileDenied> => {
        if (profile === null) {
          return Effect.fail(new AwayFileDenied({
            status: 403,
            reason: "not_member",
            message: AWAY_FILE_NOT_MEMBER_MESSAGE,
          }));
        }

        if (!isRaidRank(profile.rank)) {
          return Effect.fail(new AwayFileDenied({
            status: 403,
            reason: "forbidden",
            message: AWAY_FILE_FORBIDDEN_MESSAGE,
          }));
        }

        return Effect.succeed({ actor, rank: profile.rank });
      }),
    );
  }

  function recordAwayLog(actorId: string, logNow: string): (entry: AwayLogEntry) => Effect.Effect<void, AwayFileLogFailed> {
    return entry => {
      const key = `away:${entry.draftId}`;

      return runQuery(Effect.gen(function* () {
        const store = yield* BotLogStore;
        const displayName = yield* store.readMemberDisplayName(actorId);
        const label = plainName(displayName ?? "") || actorId;
        const line = `${label} away ${dateRange(entry.from, entry.to)} (${entry.reason})`;

        yield* store.insertEvent(key, line, logNow);
      })).pipe(
        Effect.catch(error => {
          const lease = findLeaseLost(error);

          if (lease !== null) return Effect.die(lease);

          logCause = error;
          console.warn(JSON.stringify({ event: "bot_log_event_failed", key }));

          return Effect.fail(new AwayFileLogFailed());
        }),
      );
    };
  }

  function bindConfirm(actor: Actor, calendarClaim?: AwayCalendarClaim): ConfirmAwayDraft {
    return request => awayWrite(observer => runQuery(Effect.gen(function* () {
      const store = yield* MemberCommandStore;

      if (!store.supportsBatch) return { kind: "no_batch" as const };

      const result = yield* store.awayConfirm(actor, { id: request.draftId, now: request.now, calendarClaim }, observer);

      return { kind: "ok" as const, result };
    })), (error, dispatched) => {
      cause = error;

      return dispatched
        ? new AwayFileCommitUnknown({ message: AWAY_FILE_UNKNOWN_COMMIT_MESSAGE })
        : new AwayFileEvidenceUnavailable({ reason: "read", message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE });
    }).pipe(
      Effect.flatMap((outcome): Effect.Effect<AwayConfirmCommitResult, AwayFileEvidenceUnavailable> => {
        if (outcome.kind === "no_batch") {
          return Effect.fail(new AwayFileEvidenceUnavailable({
            reason: "binding",
            message: AWAY_FILE_DRAFT_UNAVAILABLE_MESSAGE,
          }));
        }

        const result = outcome.result;

        if (result.outcome !== "confirmed") {
          return Effect.succeed({ outcome: result.outcome });
        }

        affectedEventIds = result.affectedEventIds ?? [];
        const recordLog = recordAwayLog(actor.member_id, request.now);

        if (result.absence === undefined) {
          return Effect.succeed({ outcome: "confirmed" as const, withdrawnSignups: result.withdrawnSignups, recordLog });
        }

        return Effect.succeed({
          outcome: "confirmed" as const,
          notice: projectAbsenceNotice(result.absence),
          withdrawnSignups: result.withdrawnSignups,
          recordLog,
        });
      }),
    );
  }

  function toActionOutcome<T>(result: Result.Result<T, AwayFileFailure | InvalidInput>): AwayActionOutcome<T> {
    if (Result.isFailure(result)) {
      const failure = result.failure;

      if (failure instanceof InvalidInput) {
        return { kind: "invalid", error: failure };
      }

      if (failure.outcome === "refused") {
        return { kind: "refused", decision: failure };
      }

      if (failure.outcome === "unavailable_evidence") {
        return failureOutcome("unavailable_evidence", failure, cause);
      }

      return failureOutcome("unknown_commit", failure, cause instanceof InvalidInput ? undefined : cause);
    }

    return logCause === undefined
      ? { kind: "applied", decision: result.success }
      : { kind: "applied", decision: result.success, logCause };
  }

  function runWake(wakeAwayEvents: WakeAwayEvents | undefined): Effect.Effect<void> {
    if (wakeAwayEvents === undefined || affectedEventIds.length === 0) return Effect.void;
    const distinct = [...new Set(affectedEventIds)];

    return Effect.suspend(() => wakeAwayEvents(distinct)).pipe(
      Effect.catchCause(wakeCause => {
        if (Cause.hasInterruptsOnly(wakeCause) || isLeaseStop(wakeCause)) {
          return Effect.failCause(wakeCause);
        }

        console.warn(JSON.stringify({ event: "away_event_wake_failed", count: distinct.length }));

        return Effect.void;
      }),
    );
  }

  return { runReadStep, mapDraftProblem, authorizeMember, bindConfirm, toActionOutcome, runWake };
}

function makeFileServices(
  request: AwayFileActionRequest | AwayFileActionContext,
  runQuery: AwayFileQueryRunner,
  runDraft: AwayDraftRunner,
) {
  const { runReadStep, mapDraftProblem, authorizeMember, bindConfirm, toActionOutcome, runWake } = createAwayExecution(request.memberId, runQuery);

  const authorize = () => authorizeMember().pipe(
    Effect.map(({ actor, rank }) => ({
      memberId: actor.member_id,
      rank,
      findDuplicate: (lookup: { readonly from: string; readonly to: string; readonly now: string }) =>
        runReadStep("read", store => store.awayList(actor, { now: lookup.now, dates: lookup })).pipe(
          Effect.flatMap((page): Effect.Effect<ExistingAwayNotice | undefined, AwayFileDenied> => {
            if (page === null) {
              return Effect.fail(new AwayFileDenied({
                status: 403,
                reason: "not_member",
                message: AWAY_FILE_NOT_MEMBER_MESSAGE,
              }));
            }

            const same = page.absences[0];

            return Effect.succeed(same === undefined ? undefined : projectAbsenceNotice(same));
          }),
        ),
      prepareDraft: (draftRequest: { readonly from: string; readonly to: string; readonly reason: AwayReason; readonly now: string }) =>
        Effect.gen(function* () {
          const created = yield* runDraft(createAwayDraft({
            memberId: actor.member_id,
            source: request.source,
            fromDate: draftRequest.from,
            toDate: draftRequest.to,
            reasonClass: draftRequest.reason,
            now: draftRequest.now,
          })).pipe(Effect.mapError(mapDraftProblem));

          const draftId = created.draft.id;

          yield* runDraft(editAwayDraft({
            memberId: actor.member_id,
            source: request.source,
            draftId,
            fromDate: draftRequest.from,
            toDate: draftRequest.to,
            reasonClass: draftRequest.reason,
            now: draftRequest.now,
          })).pipe(Effect.mapError(mapDraftProblem));

          return { draftId, confirm: bindConfirm(actor, request.source === "addon" ? request.calendarClaim : undefined) };
        }),
    })),
  );

  const services = Context.make(AwayFileRequest, { source: request.source }).pipe(
    Context.add(AwayFileAccess, { authorize }),
    Context.add(RequestTime, { now: request.now }),
  );

  return { services, toActionOutcome, runWake };
}

export function runAwayFile(
  request: AwayFileActionRequest,
): Effect.Effect<AwayFileActionOutcome, never, AwayFileService>;
export function runAwayFile(
  request: AwayFileActionContext,
  input: Schema.Json,
): Effect.Effect<AwayFileActionOutcome, never, AwayFileService>;
export function runAwayFile(
  request: AwayFileActionRequest | AwayFileActionContext,
  input?: Schema.Json,
): Effect.Effect<AwayFileActionOutcome, never, AwayFileService> {
  const payload = resolveFilePayload(request, input);
  const invalid = checkInput(fileMyTimeOffContract, payload);

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return Effect.gen(function* () {
    const memberStore = yield* MemberCommandStore;
    const botLogStore = yield* BotLogStore;

    const { services, toActionOutcome, runWake } = makeFileServices(
      request,
      program => program.pipe(
        Effect.provideService(MemberCommandStore, memberStore),
        Effect.provideService(BotLogStore, botLogStore),
      ),
      program => program.pipe(Effect.provideService(MemberCommandStore, memberStore)),
    );

    const result = yield* Effect.result(run(awayFile, payload, services));
    const outcome = toActionOutcome(result);

    if (outcome.kind === "applied" && outcome.decision.outcome === "saved") {
      yield* runWake(request.wakeAwayEvents);
    }

    return outcome;
  });
}

export function runAwayConfirm(
  request: AwayConfirmActionRequest,
): Effect.Effect<AwayConfirmActionOutcome, never, AwayFileService> {
  const payload = { draftId: request.draftId };
  const invalid = checkInput(awayConfirmContract, payload);

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return Effect.gen(function* () {
    const memberStore = yield* MemberCommandStore;
    const botLogStore = yield* BotLogStore;

    const { authorizeMember, bindConfirm, toActionOutcome, runWake } = createAwayExecution(
      request.memberId,
      program => program.pipe(
        Effect.provideService(MemberCommandStore, memberStore),
        Effect.provideService(BotLogStore, botLogStore),
      ),
    );

    const authorize = () => authorizeMember().pipe(
      Effect.map(({ actor, rank }) => ({
        memberId: actor.member_id,
        rank,
        confirm: bindConfirm(actor),
      })),
    );

    const services = Context.make(AwayConfirmAccess, { authorize }).pipe(
      Context.add(RequestTime, { now: request.now }),
    );

    const result = yield* Effect.result(run(awayConfirm, payload, services));
    const outcome = toActionOutcome(result);

    if (outcome.kind === "applied" && outcome.decision.outcome === "saved") {
      yield* runWake(request.wakeAwayEvents);
    }

    return outcome;
  });
}
