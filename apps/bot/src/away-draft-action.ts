import { awayWrite } from "./away-write.ts";
import { failureOutcome } from "./store-effects.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { findLeaseLost } from "./capabilities/lease.ts";
import {
  AWAY_DRAFT_ACCESS_UNAVAILABLE_MESSAGE,
  AWAY_DRAFT_FORBIDDEN_MESSAGE,
  AWAY_DRAFT_NOT_MEMBER_MESSAGE,
  AWAY_DRAFT_UNAVAILABLE_MESSAGE,
  AWAY_DRAFT_UNKNOWN_COMMIT_MESSAGE,
  AwayDraftAccess,
  AwayDraftCommitUnknown,
  AwayDraftDenied,
  AwayDraftEvidenceUnavailable,
  AwayDraftRequest,
  awayDraftCreate,
  awayDraftEdit,
  awayDraftGet,
  type AuthorizedAwayDraft,
  type AwayDraftCreatedOutput,
  type AwayDraftLoadedOutput,
  type AwayDraftReadFailure,
  type AwayDraftSource,
  type AwayDraftUpdatedOutput,
  type AwayDraftWriteFailure,
  type RefusedAwayDraft,
  type UnavailableEvidenceAwayDraft,
  type UnknownCommitAwayDraft,
} from "./capabilities/away-draft.ts";
import { checkInput, InvalidInput, RequestTime, runEffect } from "./capabilities/contract.ts";
import { mapMemberCommandError } from "./domain/member-commands.ts";
import type { D1Failed } from "./stores/d1.ts";
import { MemberCommandStore, type WriteObserver, type AwayDraftResult } from "./stores/member-command-store.ts";
import { isRaidRank } from "./stores/member-policy.ts";

export interface AwayDraftProblem {
  readonly decision: AwayDraftWriteFailure;
  readonly cause?: D1Failed;
}

export interface AwayDraftCreateActionRequest {
  readonly memberId: string;
  readonly source: AwayDraftSource;
  readonly fromDate: string | null;
  readonly toDate: string | null;
  readonly reasonClass: string | null;
  readonly now: string;
}

export interface AwayDraftGetActionRequest {
  readonly memberId: string;
  readonly source: AwayDraftSource;
  readonly draftId: string;
  readonly now: string;
}

export interface AwayDraftEditActionRequest {
  readonly memberId: string;
  readonly source: AwayDraftSource;
  readonly draftId: string;
  readonly fromDate: string | null;
  readonly toDate: string | null;
  readonly reasonClass: string | null;
  readonly now: string;
}

export type AwayDraftReadActionOutcome =
  | { readonly kind: "applied"; readonly decision: AwayDraftLoadedOutput }
  | { readonly kind: "refused"; readonly decision: typeof RefusedAwayDraft.Type }
  | { readonly kind: "unavailable_evidence"; readonly decision: typeof UnavailableEvidenceAwayDraft.Type; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

export type AwayDraftWriteActionOutcome<T> =
  | { readonly kind: "applied"; readonly decision: T }
  | { readonly kind: "refused"; readonly decision: typeof RefusedAwayDraft.Type }
  | { readonly kind: "unavailable_evidence"; readonly decision: typeof UnavailableEvidenceAwayDraft.Type; readonly cause?: D1Failed }
  | { readonly kind: "unknown_commit"; readonly decision: typeof UnknownCommitAwayDraft.Type; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

function createDraftExecution(
  memberId: string,
  source: AwayDraftSource,
  now: string,
  store: MemberCommandStore["Service"],
) {
  let cause: D1Failed | undefined;

  function runReadStep<T>(
    reason: "access" | "read",
    work: (current: MemberCommandStore["Service"]) => Effect.Effect<T, D1Failed>,
  ): Effect.Effect<T, AwayDraftEvidenceUnavailable> {
    return work(store).pipe(
      Effect.mapError(mapMemberCommandError),
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        if (lease !== null) return Effect.die(lease);

        cause = error;

        return Effect.fail(new AwayDraftEvidenceUnavailable({
          reason,
          message: reason === "access" ? AWAY_DRAFT_ACCESS_UNAVAILABLE_MESSAGE : AWAY_DRAFT_UNAVAILABLE_MESSAGE,
        }));
      }),
    );
  }

  function runWriteStep(
    work: (current: MemberCommandStore["Service"], observer: WriteObserver) => Effect.Effect<AwayDraftResult, D1Failed>,
  ): Effect.Effect<AwayDraftResult, AwayDraftEvidenceUnavailable | AwayDraftCommitUnknown> {
    return awayWrite(observer => work(store, observer), (error, dispatched) => {
      cause = error;

      return dispatched
        ? new AwayDraftCommitUnknown({ message: AWAY_DRAFT_UNKNOWN_COMMIT_MESSAGE })
        : new AwayDraftEvidenceUnavailable({ reason: "read", message: AWAY_DRAFT_UNAVAILABLE_MESSAGE });
    });
  }

  const authorize = (): Effect.Effect<AuthorizedAwayDraft, AwayDraftDenied | AwayDraftEvidenceUnavailable> => {
    if (memberId.trim() === "") {
      return Effect.die(new Error("Away draft actor memberId must not be empty."));
    }

    const actor = { member_id: memberId };

    return runReadStep("access", current => current.profile(actor)).pipe(
      Effect.flatMap((profile): Effect.Effect<AuthorizedAwayDraft, AwayDraftDenied> => {
        if (profile === null) {
          return Effect.fail(new AwayDraftDenied({
            status: 403,
            reason: "not_member",
            message: AWAY_DRAFT_NOT_MEMBER_MESSAGE,
          }));
        }

        if (!isRaidRank(profile.rank)) {
          return Effect.fail(new AwayDraftDenied({
            status: 403,
            reason: "forbidden",
            message: AWAY_DRAFT_FORBIDDEN_MESSAGE,
          }));
        }

        return Effect.succeed({
          memberId: actor.member_id,
          rank: profile.rank,
          create: request => runWriteStep((current, observer) => current.awayCreate(actor, {
            fromDate: request.fromDate,
            toDate: request.toDate,
            reasonClass: request.reasonClass,
            now: request.now,
          }, observer)),
          get: request => runReadStep("read", current => current.awayGet(actor, {
            id: request.draftId,
            now: request.now,
          })),
          edit: request => runWriteStep((current, observer) => current.awayEdit(actor, {
            id: request.draftId,
            renewId: source === "discord",
            fromDate: request.fromDate,
            toDate: request.toDate,
            reasonClass: request.reasonClass,
            now: request.now,
          }, observer)),
        });
      }),
    );
  };

  const services = Context.make(AwayDraftRequest, { source }).pipe(
    Context.add(AwayDraftAccess, { authorize }),
    Context.add(RequestTime, { now }),
  );

  function toWriteProblem(failure: AwayDraftWriteFailure | InvalidInput): AwayDraftProblem | InvalidInput {
    if (failure instanceof InvalidInput) return failure;

    if (failure.outcome === "refused") return { decision: failure };

    return cause === undefined ? { decision: failure } : { decision: failure, cause };
  }

  function toReadFailureOutcome(failure: AwayDraftReadFailure | InvalidInput): Exclude<AwayDraftReadActionOutcome, { readonly kind: "applied" }> {
    if (failure instanceof InvalidInput) return { kind: "invalid", error: failure };

    if (failure.outcome === "refused") return { kind: "refused", decision: failure };

    return failureOutcome("unavailable_evidence", failure, cause);
  }

  return { services, toWriteProblem, toReadFailureOutcome };
}

function toWriteOutcome<T>(
  result: Result.Result<T, AwayDraftProblem | InvalidInput>,
): AwayDraftWriteActionOutcome<T> {
  if (Result.isSuccess(result)) return { kind: "applied", decision: result.success };
  const problem = result.failure;

  if (problem instanceof InvalidInput) return { kind: "invalid", error: problem };

  if (problem.decision.outcome === "refused") return { kind: "refused", decision: problem.decision };

  if (problem.decision.outcome === "unavailable_evidence") {
    return failureOutcome("unavailable_evidence", problem.decision, problem.cause);
  }

  return failureOutcome("unknown_commit", problem.decision, problem.cause);
}

export function createAwayDraft(
  request: AwayDraftCreateActionRequest,
): Effect.Effect<AwayDraftCreatedOutput, AwayDraftProblem | InvalidInput, MemberCommandStore> {
  return Effect.gen(function* () {
    const store = yield* MemberCommandStore;
    const { services, toWriteProblem } = createDraftExecution(request.memberId, request.source, request.now, store);

    return yield* runEffect(
      awayDraftCreate,
      { fromDate: request.fromDate, toDate: request.toDate, reasonClass: request.reasonClass },
      services,
    ).pipe(Effect.mapError(toWriteProblem));
  });
}

export function editAwayDraft(
  request: AwayDraftEditActionRequest,
): Effect.Effect<AwayDraftUpdatedOutput, AwayDraftProblem | InvalidInput, MemberCommandStore> {
  return Effect.gen(function* () {
    const store = yield* MemberCommandStore;
    const { services, toWriteProblem } = createDraftExecution(request.memberId, request.source, request.now, store);

    return yield* runEffect(
      awayDraftEdit,
      { draftId: request.draftId, fromDate: request.fromDate, toDate: request.toDate, reasonClass: request.reasonClass },
      services,
    ).pipe(Effect.mapError(toWriteProblem));
  });
}

export function runAwayDraftCreate(
  request: AwayDraftCreateActionRequest,
): Effect.Effect<AwayDraftWriteActionOutcome<AwayDraftCreatedOutput>, never, MemberCommandStore> {
  const invalid = checkInput(awayDraftCreate.contract, { fromDate: request.fromDate, toDate: request.toDate, reasonClass: request.reasonClass });

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return createAwayDraft(request).pipe(Effect.result, Effect.map(toWriteOutcome));
}

export function runAwayDraftGet(
  request: AwayDraftGetActionRequest,
): Effect.Effect<AwayDraftReadActionOutcome, never, MemberCommandStore> {
  const invalid = checkInput(awayDraftGet.contract, { draftId: request.draftId });

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return Effect.gen(function* () {
    const store = yield* MemberCommandStore;
    const { services, toReadFailureOutcome } = createDraftExecution(request.memberId, request.source, request.now, store);
    const result = yield* Effect.result(runEffect(awayDraftGet, { draftId: request.draftId }, services));

    return Result.isSuccess(result) ? { kind: "applied", decision: result.success } : toReadFailureOutcome(result.failure);
  });
}

export function runAwayDraftEdit(
  request: AwayDraftEditActionRequest,
): Effect.Effect<AwayDraftWriteActionOutcome<AwayDraftUpdatedOutput>, never, MemberCommandStore> {
  const invalid = checkInput(awayDraftEdit.contract, { draftId: request.draftId, fromDate: request.fromDate, toDate: request.toDate, reasonClass: request.reasonClass });

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return editAwayDraft(request).pipe(Effect.result, Effect.map(toWriteOutcome));
}
