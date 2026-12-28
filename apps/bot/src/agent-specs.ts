import { toError } from "@tiger/core/error";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { findLeaseLost, LeaseLost } from "./capabilities/lease.ts";
import { decodeInput, RequestTime, runDecoded, type InvalidInput } from "./capabilities/contract.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import {
  SET_MY_CHARACTER_SPEC_ACCESS_UNAVAILABLE_MESSAGE,
  SET_MY_CHARACTER_SPEC_INVALID_MESSAGE,
  SET_MY_CHARACTER_SPEC_NOT_CONFIGURED_MESSAGE,
  SET_MY_CHARACTER_SPEC_READ_TOKEN_MESSAGE,
  SET_MY_CHARACTER_SPEC_UNAVAILABLE_MESSAGE,
  SET_MY_CHARACTER_SPEC_UNKNOWN_COMMIT_MESSAGE,
  SetMyCharacterSpecAccess,
  SetMyCharacterSpecCommitUnknown,
  SetMyCharacterSpecDenied,
  SetMyCharacterSpecEvidenceUnavailable,
  projectSetMyCharacterSpecRefusal,
  projectSetMyCharacterSpecTool,
  setMyCharacterSpec,
  setMyCharacterSpecContract,
  type RefusedSetMyCharacterSpec,
  type SetMyCharacterSpecOutput,
  type UnavailableEvidenceSetMyCharacterSpec,
  type UnknownCommitSetMyCharacterSpec,
} from "./capabilities/specs.ts";
import { verifyCharacterReadToken } from "./character-read-token.ts";
import { mapMemberCommandError } from "./domain/member-commands.ts";
import type { CharacterSpecInput, CharacterSpecRunLease } from "./stores/member-command-store.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { MemberCommandStore, type WriteObserver } from "./stores/member-command-store.ts";

export interface SetMyCharacterSpecEnv {
  readonly FORM_SECRET?: string | undefined;
}

export interface SetMyCharacterSpecCall {
  readonly id: string;
  readonly rawArguments: string;
}

export interface SetMyCharacterSpecActionRequest {
  readonly memberId: string;
  readonly requestId: string;
  readonly now: string;
  readonly call?: SetMyCharacterSpecCall | undefined;
  readonly runLease?: CharacterSpecRunLease | undefined;
}

export type SetMyCharacterSpecActionOutcome =
  | { readonly kind: "applied"; readonly decision: SetMyCharacterSpecOutput }
  | { readonly kind: "refused"; readonly decision: typeof RefusedSetMyCharacterSpec.Type }
  | { readonly kind: "unavailable_evidence"; readonly decision: typeof UnavailableEvidenceSetMyCharacterSpec.Type; readonly cause?: D1Failed }
  | { readonly kind: "unknown_commit"; readonly decision: typeof UnknownCommitSetMyCharacterSpec.Type; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

function specToolError(
  failure: D1Failed | undefined,
  message: string,
): Error {
  const cause = failure === undefined
    ? undefined
    : mapMemberCommandError(failure).cause;

  return toError(cause ?? new Error(message));
}

type SpecService = MemberCommandStore;

type SpecQueryRunner = <A>(program: Effect.Effect<A, D1Failed, SpecService>) => Effect.Effect<A, D1Failed>;

function makeServices(
  env: SetMyCharacterSpecEnv,
  request: SetMyCharacterSpecActionRequest,
  runQuery: SpecQueryRunner,
  onCause: (error: D1Failed) => void,
) {
  return Context.make(RequestTime, { now: request.now }).pipe(
    Context.add(SetMyCharacterSpecAccess, {
      authorize: ({ characterId, readToken }) => {
        const secret = env.FORM_SECRET;
        const call = request.call;

        if (secret === undefined || secret === "" || call === undefined) {
          return Effect.fail(new SetMyCharacterSpecDenied({
            status: 503,
            reason: "not_configured",
            message: SET_MY_CHARACTER_SPEC_NOT_CONFIGURED_MESSAGE,
          }));
        }

        return tryD1("set-my-character-spec.access", () => verifyCharacterReadToken(secret, request.memberId, request.requestId, readToken)).pipe(
          Effect.catch(error => {
            const lease = findLeaseLost(error);

            if (lease !== null) return Effect.die(lease);

            onCause(error);

            return Effect.fail(new SetMyCharacterSpecEvidenceUnavailable({
              reason: "access",
              message: SET_MY_CHARACTER_SPEC_ACCESS_UNAVAILABLE_MESSAGE,
            }));
          }),
          Effect.flatMap(receipt => {
            if (receipt?.characterId !== characterId) {
              return Effect.fail(new SetMyCharacterSpecDenied({
                status: 403,
                reason: "read_token_required",
                message: SET_MY_CHARACTER_SPEC_READ_TOKEN_MESSAGE,
              }));
            }

            return Effect.succeed({
              memberId: request.memberId,
              save: ({ spec, role, now }) => Effect.suspend(() => {
                let dispatched = false;
                let lost: LeaseLost | undefined;

                const observer: WriteObserver = {
                  onDispatch: () => { dispatched = true; },
                  onBatchError: error => {
                    const lease = findLeaseLost(error);

                    if (lease !== null) lost = lease;
                  },
                };

                return runQuery(Effect.gen(function* () {
                  const actor = { member_id: request.memberId };

                  const saveInput: CharacterSpecInput = {
                    characterId,
                    spec,
                    role,
                    expectedVersion: receipt.version,
                    now,
                    call: { requestId: request.requestId, callId: call.id, arguments: call.rawArguments },
                  };

                  const payload = request.runLease === undefined
                    ? saveInput
                    : { ...saveInput, runLease: request.runLease };

                  const store = yield* MemberCommandStore;

                  return yield* store.characterSpecSet(actor, payload, observer);
                })).pipe(
                  Effect.catch((error): Effect.Effect<never, SetMyCharacterSpecEvidenceUnavailable | SetMyCharacterSpecCommitUnknown> => {
                    const failure = findLeaseLost(error) ?? lost;

                    if (failure !== undefined) return Effect.die(failure);

                    onCause(error);

                    if (!dispatched) {
                      return Effect.fail(new SetMyCharacterSpecEvidenceUnavailable({
                        reason: "prepare",
                        message: SET_MY_CHARACTER_SPEC_UNAVAILABLE_MESSAGE,
                      }));
                    }

                    return Effect.fail(new SetMyCharacterSpecCommitUnknown({ message: SET_MY_CHARACTER_SPEC_UNKNOWN_COMMIT_MESSAGE }));
                  }),
                  Effect.flatMap(result => {
                    if (lost !== undefined) return Effect.die(lost);

                    if (result.outcome === "lease_lost") return Effect.die(new LeaseLost("The run is closed."));

                    return Effect.succeed(result);
                  }),
                );
              }),
            });
          }),
        );
      },
    }),
  );
}

function toOutcome(
  result: Result.Result<SetMyCharacterSpecOutput, typeof RefusedSetMyCharacterSpec.Type | typeof UnavailableEvidenceSetMyCharacterSpec.Type | typeof UnknownCommitSetMyCharacterSpec.Type>,
  cause: D1Failed | undefined,
): SetMyCharacterSpecActionOutcome {
  if (Result.isSuccess(result)) return { kind: "applied", decision: result.success };

  const decision = result.failure;

  if (decision.outcome === "refused") return { kind: "refused", decision };

  if (decision.outcome === "unavailable_evidence") {
    return cause !== undefined
      ? { kind: "unavailable_evidence", decision, cause }
      : { kind: "unavailable_evidence", decision };
  }

  return cause !== undefined
    ? { kind: "unknown_commit", decision, cause }
    : { kind: "unknown_commit", decision };
}

function projectSpecReply(result: SetMyCharacterSpecActionOutcome) {
  return Match.value(result).pipe(
    Match.discriminatorsExhaustive("kind")({
      applied: current => Effect.succeed(current.decision),
      refused: current => Effect.succeed(projectSetMyCharacterSpecRefusal(current.decision)),
      invalid: () => Effect.succeed({ error: SET_MY_CHARACTER_SPEC_INVALID_MESSAGE }),
      unavailable_evidence: current => Effect.fail(new SetMyCharacterSpecEvidenceUnavailable({ reason: current.decision.reason, message: current.decision.message })),
      unknown_commit: current => Effect.fail(specToolError(current.cause, current.decision.message)),
    }),
  );
}

export function runSetMyCharacterSpec(
  env: SetMyCharacterSpecEnv,
  request: SetMyCharacterSpecActionRequest,
  input: Schema.Json,
): Effect.Effect<SetMyCharacterSpecActionOutcome, never, SpecService> {
  if (request.memberId.trim() === "") return Exit.die(new Error("Character spec update actor memberId must not be empty."));

  const decoded = decodeInput(setMyCharacterSpecContract, input);

  if (Result.isFailure(decoded)) return Effect.succeed({ kind: "invalid", error: decoded.failure });

  return Effect.gen(function* () {
    const memberStore = yield* MemberCommandStore;
    let cause: D1Failed | undefined;

    const services = makeServices(
      env,
      request,
      program => program.pipe(Effect.provideService(MemberCommandStore, memberStore)),
      error => { cause = error; },
    );

    return toOutcome(yield* Effect.result(runDecoded(setMyCharacterSpec, decoded.success, services)), cause);
  });
}

export function specTools(
  env: SetMyCharacterSpecEnv,
  context: {
    readonly requester: string;
    readonly requestId: string;
    readonly now: string;
    readonly runLease?: CharacterSpecRunLease | undefined;
  },
): ReadOnlyTextTool<Error, SpecService>[] {
  return [projectSetMyCharacterSpecTool((input, raw, call) => Effect.flatMap(runSetMyCharacterSpec(env, {
    memberId: context.requester,
    requestId: context.requestId,
    now: context.now,
    call: call === undefined ? undefined : { id: call.id, rawArguments: raw },
    runLease: context.runLease,
  }, input), projectSpecReply))];
}
