import { awayWrite } from "./away-write.ts";
import { failureOutcome } from "./store-effects.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { findLeaseLost } from "./capabilities/lease.ts";
import {
  AWAY_REMOVE_ACCESS_UNAVAILABLE_MESSAGE,
  AWAY_REMOVE_FORBIDDEN_MESSAGE,
  AWAY_REMOVE_NOT_MEMBER_MESSAGE,
  AWAY_REMOVE_UNKNOWN_COMMIT_MESSAGE,
  AwayRemoveAccess,
  AwayRemoveCommitUnknown,
  AwayRemoveDenied,
  AwayRemoveEvidenceUnavailable,
  AwayRemoveRequest,
  awayRemove,
  removeMyTimeOffContract,
  type AuthorizedAwayRemove,
  type AwayRemoveFailure,
  type AwayRemoveOutput,
  type AwayRemoveSource,
} from "./capabilities/away-remove.ts";
import { checkInput, InvalidInput, runEffect as run } from "./capabilities/contract.ts";
import { mapMemberCommandError } from "./domain/member-commands.ts";
import type { D1Failed } from "./stores/d1.ts";
import { MemberCommandStore, type AwayCalendarClaim } from "./stores/member-command-store.ts";
import { isRaidRank } from "./stores/member-policy.ts";

export interface AwayRemoveActionContext {
  readonly memberId: string;
  readonly source: AwayRemoveSource;
}

export interface AwayRemoveActionRequest extends AwayRemoveActionContext {
  readonly noticeId: string;
}

export interface ClaimedAwayRemoveActionRequest extends AwayRemoveActionRequest {
  readonly source: "addon";
  readonly calendarClaim: AwayCalendarClaim;
}

export type AwayRemoveActionOutcome =
  | { readonly kind: "applied"; readonly decision: AwayRemoveOutput }
  | { readonly kind: "refused"; readonly decision: Extract<AwayRemoveFailure, { readonly outcome: "refused" }> }
  | { readonly kind: "unavailable_evidence"; readonly decision: Extract<AwayRemoveFailure, { readonly outcome: "unavailable_evidence" }>; readonly cause?: D1Failed }
  | { readonly kind: "unknown_commit"; readonly decision: Extract<AwayRemoveFailure, { readonly outcome: "unknown_commit" }>; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

export type AwayRemoveClaimedActionOutcome =
  | AwayRemoveActionOutcome
  | { readonly kind: "claim_lost" };

type AwayRemoveQueryRunner = <A>(program: Effect.Effect<A, D1Failed, MemberCommandStore>) => Effect.Effect<A, D1Failed>;

const AWAY_REMOVE_UNAVAILABLE_MESSAGE = "Away notice removal is unavailable. Nothing was changed. Try again.";

function resolvePayload(
  request: AwayRemoveActionRequest | ClaimedAwayRemoveActionRequest | AwayRemoveActionContext,
  input: Schema.Json | undefined,
): Schema.Json {
  if (input !== undefined) return input;

  if ("noticeId" in request) return { noticeId: request.noticeId };

  return null;
}

function makeServices(
  request: AwayRemoveActionRequest | ClaimedAwayRemoveActionRequest | AwayRemoveActionContext,
  runQuery: AwayRemoveQueryRunner,
  onCause: (error: D1Failed) => void,
) {
  const calendarClaim = "calendarClaim" in request ? request.calendarClaim : undefined;

  const authorize = (): Effect.Effect<AuthorizedAwayRemove, AwayRemoveDenied | AwayRemoveEvidenceUnavailable> => {
    if (request.memberId.trim() === "") {
      return Effect.die(new Error("Away remove actor memberId must not be empty."));
    }

    const actor = { member_id: request.memberId };

    return runQuery(Effect.flatMap(MemberCommandStore, store =>
      store.profile(actor).pipe(Effect.map(profile => ({ profile, supportsBatch: store.supportsBatch }))))).pipe(
      Effect.mapError(mapMemberCommandError),
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        if (lease !== null) return Effect.die(lease);

        onCause(error);

        return Effect.fail(new AwayRemoveEvidenceUnavailable({
          reason: "access",
          message: AWAY_REMOVE_ACCESS_UNAVAILABLE_MESSAGE,
        }));
      }),
      Effect.flatMap(({ profile, supportsBatch }): Effect.Effect<AuthorizedAwayRemove, AwayRemoveDenied | AwayRemoveEvidenceUnavailable> => {
        if (profile === null) {
          return Effect.fail(new AwayRemoveDenied({
            status: 403,
            reason: "not_member",
            message: AWAY_REMOVE_NOT_MEMBER_MESSAGE,
          }));
        }

        if (!isRaidRank(profile.rank)) {
          return Effect.fail(new AwayRemoveDenied({
            status: 403,
            reason: "forbidden",
            message: AWAY_REMOVE_FORBIDDEN_MESSAGE,
          }));
        }

        if (!supportsBatch) {
          return Effect.fail(new AwayRemoveEvidenceUnavailable({
            reason: "binding",
            message: AWAY_REMOVE_UNAVAILABLE_MESSAGE,
          }));
        }

        return Effect.succeed({
          memberId: actor.member_id,
          rank: profile.rank,
          remove: removeRequest => awayWrite(observer => runQuery(Effect.flatMap(MemberCommandStore, store => (
            calendarClaim === undefined
              ? store.awayRemove(actor, { removalToken: removeRequest.noticeId }, observer)
              : store.awayRemove(actor, { removalToken: removeRequest.noticeId, calendarClaim }, observer)
          ))), (error, dispatched) => {
            onCause(error);

            return dispatched
              ? new AwayRemoveCommitUnknown({ message: AWAY_REMOVE_UNKNOWN_COMMIT_MESSAGE })
              : new AwayRemoveEvidenceUnavailable({ reason: "prepare", message: AWAY_REMOVE_UNAVAILABLE_MESSAGE });
          }),
        });
      }),
    );
  };

  return Context.make(AwayRemoveRequest, { source: request.source }).pipe(
    Context.add(AwayRemoveAccess, { authorize }),
  );
}

function toOutcome(
  result: Result.Result<AwayRemoveOutput, AwayRemoveFailure | InvalidInput>,
  cause: D1Failed | undefined,
): AwayRemoveClaimedActionOutcome {
  if (Result.isSuccess(result)) {
    return { kind: "applied", decision: result.success };
  }

  const decision = result.failure;

  if (decision instanceof InvalidInput) {
    return { kind: "invalid", error: decision };
  }

  if (decision.outcome === "claim_lost") return { kind: "claim_lost" };

  if (decision.outcome === "refused") {
    return { kind: "refused", decision };
  }

  if (decision.outcome === "unavailable_evidence") {
    return failureOutcome("unavailable_evidence", decision, cause);
  }

  return failureOutcome("unknown_commit", decision, cause);
}

export function runAwayRemove(
  request: ClaimedAwayRemoveActionRequest,
): Effect.Effect<AwayRemoveClaimedActionOutcome, never, MemberCommandStore>;
export function runAwayRemove(
  request: AwayRemoveActionRequest,
): Effect.Effect<AwayRemoveActionOutcome, never, MemberCommandStore>;
export function runAwayRemove(
  request: AwayRemoveActionContext,
  input: Schema.Json,
): Effect.Effect<AwayRemoveActionOutcome, never, MemberCommandStore>;
export function runAwayRemove(
  request: AwayRemoveActionRequest | ClaimedAwayRemoveActionRequest | AwayRemoveActionContext,
  input?: Schema.Json,
): Effect.Effect<AwayRemoveClaimedActionOutcome, never, MemberCommandStore> {
  const payload = resolvePayload(request, input);
  const invalid = checkInput(removeMyTimeOffContract, payload);

  if (invalid !== null) return Effect.succeed({ kind: "invalid", error: invalid });

  return Effect.gen(function* () {
    const store = yield* MemberCommandStore;
    let cause: D1Failed | undefined;

    const services = makeServices(
      request,
      program => program.pipe(Effect.provideService(MemberCommandStore, store)),
      error => { cause = error; },
    );

    const result = yield* Effect.result(run(awayRemove, payload, services));

    return toOutcome(result, cause);
  });
}
