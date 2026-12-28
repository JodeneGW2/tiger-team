import { failureOutcome } from "./store-effects.ts";
import * as Context from "effect/Context";
import { toError } from "@tiger/core/error";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { findLeaseLost } from "./capabilities/lease.ts";
import { decodeInput, RequestTime, runDecoded, type InvalidInput } from "./capabilities/contract.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import {
  GUILD_PROFESSIONS_INVALID_MESSAGE,
  GUILD_PROFESSIONS_UNAVAILABLE_MESSAGE,
  GuildProfessionsAccess,
  GuildProfessionsEvidenceUnavailable,
  MY_PROFESSIONS_INVALID_MESSAGE,
  MY_PROFESSIONS_UNAVAILABLE_MESSAGE,
  MyProfessionsAccess,
  MyProfessionsDenied,
  MyProfessionsEvidenceUnavailable,
  MyProfessionsRequest,
  PROFESSIONS_NOT_CONFIGURED_MESSAGE,
  UPDATE_MY_PROFESSIONS_ACCESS_UNAVAILABLE_MESSAGE,
  UPDATE_MY_PROFESSIONS_INVALID_MESSAGE,
  UPDATE_MY_PROFESSIONS_READ_TOKEN_MESSAGE,
  UPDATE_MY_PROFESSIONS_UNAVAILABLE_MESSAGE,
  UPDATE_MY_PROFESSIONS_UNKNOWN_COMMIT_MESSAGE,
  UpdateMyProfessionsAccess,
  UpdateMyProfessionsCommitUnknown,
  UpdateMyProfessionsDenied,
  UpdateMyProfessionsEvidenceUnavailable,
  UpdateMyProfessionsRequest,
  decodeSavedProfessionPlan,
  guildProfessions,
  guildProfessionsContract,
  myProfessions,
  myProfessionsContract,
  projectGuildProfessionsOutput,
  projectGuildProfessionsTool,
  projectMyProfessionsChoose,
  projectMyProfessionsOutput,
  projectMyProfessionsTool,
  projectUpdateMyProfessionsOutput,
  projectUpdateMyProfessionsRefusal,
  projectUpdateMyProfessionsTool,
  updateMyProfessions,
  updateMyProfessionsContract,
  type ChooseCharacterMyProfessions,
  type EmptyGuildProfessions,
  type LoadedGuildProfessions,
  type LoadedMyProfessions,
  type MyProfessionsWireReply,
  type MyProfessionsSource,
  type ProfessionPlanReplay,
  type RefusedGuildProfessions,
  type RefusedMyProfessions,
  type RefusedUpdateMyProfessions,
  type UnavailableEvidenceGuildProfessions,
  type UnavailableEvidenceMyProfessions,
  type UnavailableEvidenceUpdateMyProfessions,
  type UnknownCommitUpdateMyProfessions,
  type UpdateMyProfessionsOutput,
  type UpdateMyProfessionsUnavailableReason,
} from "./capabilities/professions.ts";
import { signCommandId, verifyCommandId } from "./command-context.ts";
import { queueProfessionForum, type ProfessionForumStores } from "./profession-forum.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { ProfessionStore, ProfessionStoreError, type PlanSaveInput } from "./stores/profession-store.ts";

export type ProfessionActionStores = ProfessionStore | ProfessionForumStores;

export interface GuildProfessionsActionRequest {
  readonly memberId: string;
}

export type GuildProfessionsActionOutcome =
  | { readonly kind: "loaded"; readonly decision: typeof LoadedGuildProfessions.Type }
  | { readonly kind: "empty"; readonly decision: typeof EmptyGuildProfessions.Type }
  | { readonly kind: "refused"; readonly decision: typeof RefusedGuildProfessions.Type }
  | { readonly kind: "unavailable_evidence"; readonly decision: typeof UnavailableEvidenceGuildProfessions.Type; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

export interface MyProfessionsEnv {
  readonly FORM_SECRET?: string | undefined;
}

export interface MyProfessionsActionRequest {
  readonly memberId: string;
  readonly source: MyProfessionsSource;
}

export type MyProfessionsActionOutcome =
  | { readonly kind: "loaded"; readonly decision: typeof LoadedMyProfessions.Type }
  | { readonly kind: "choose_character"; readonly decision: typeof ChooseCharacterMyProfessions.Type }
  | { readonly kind: "refused"; readonly decision: typeof RefusedMyProfessions.Type }
  | { readonly kind: "unavailable_evidence"; readonly decision: typeof UnavailableEvidenceMyProfessions.Type; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

export interface UpdateMyProfessionsEnv {
  readonly JOBS?: { send(input: { readonly id: string }): Promise<void> } | undefined;
  readonly FORM_SECRET?: string | undefined;
}

export interface UpdateMyProfessionsCall {
  readonly id: string;
  readonly rawArguments: string;
}

export type UpdateMyProfessionsActionRequest =
  | {
      readonly memberId: string;
      readonly source: "chat";
      readonly now: string;
      readonly requestId: string;
      readonly readToken: string;
      readonly call?: UpdateMyProfessionsCall | undefined;
    }
  | {
      readonly memberId: string;
      readonly source: "discord";
      readonly now: string;
    };

export type UpdateMyProfessionsActionOutcome =
  | { readonly kind: "applied"; readonly decision: UpdateMyProfessionsOutput }
  | { readonly kind: "refused"; readonly decision: typeof RefusedUpdateMyProfessions.Type }
  | { readonly kind: "unavailable_evidence"; readonly decision: typeof UnavailableEvidenceUpdateMyProfessions.Type; readonly cause?: D1Failed }
  | { readonly kind: "unknown_commit"; readonly decision: typeof UnknownCommitUpdateMyProfessions.Type; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

function mapProfessionError(error: D1Failed): D1Failed {
  return error.cause instanceof ProfessionStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;
}

function professionToolError(
  failure: D1Failed | undefined,
  message: string,
): Error {
  const cause = failure === undefined
    ? undefined
    : mapProfessionError(failure).cause;

  return toError(cause ?? new Error(message));
}

function makeGuildServices(
  memberId: string,
  store: ProfessionStore["Service"],
  onCause: (error: D1Failed) => void,
) {
  return Context.make(GuildProfessionsAccess, {
    read: () => store.report({ member_id: memberId }).pipe(
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        if (lease !== null) return Effect.die(lease);

        onCause(error);

        return Effect.fail(new GuildProfessionsEvidenceUnavailable({ message: GUILD_PROFESSIONS_UNAVAILABLE_MESSAGE }));
      }),
    ),
  });
}

function toGuildOutcome(
  result: Result.Result<typeof LoadedGuildProfessions.Type | typeof EmptyGuildProfessions.Type, typeof RefusedGuildProfessions.Type | typeof UnavailableEvidenceGuildProfessions.Type>,
  cause: D1Failed | undefined,
): GuildProfessionsActionOutcome {
  const decision = Result.isSuccess(result) ? result.success : result.failure;

  return Match.value(decision).pipe(
    Match.discriminatorsExhaustive("outcome")({
      loaded: current => ({ kind: "loaded" as const, decision: current }),
      empty: current => ({ kind: "empty" as const, decision: current }),
      refused: current => ({ kind: "refused" as const, decision: current }),
      unavailable_evidence: current => failureOutcome("unavailable_evidence", current, cause),
    }),
  );
}

function projectGuildReply(result: GuildProfessionsActionOutcome) {
  return Match.value(result).pipe(
    Match.discriminator("kind")("loaded", "empty", current => Effect.succeed(projectGuildProfessionsOutput(current.decision))),
    Match.discriminatorsExhaustive("kind")({
      refused: current => Effect.succeed({ error: current.decision.message }),
      unavailable_evidence: current => Effect.fail(professionToolError(current.cause, current.decision.message)),
      invalid: () => Effect.succeed({ error: GUILD_PROFESSIONS_INVALID_MESSAGE }),
    }),
  );
}

export function runGuildProfessions(
  { memberId }: GuildProfessionsActionRequest,
  input: Schema.Json = {},
): Effect.Effect<GuildProfessionsActionOutcome, never, ProfessionStore> {
  if (memberId.trim() === "") return Exit.die(new Error("Guild professions actor memberId must not be empty."));

  const decoded = decodeInput(guildProfessionsContract, input);

  if (Result.isFailure(decoded)) return Effect.succeed({ kind: "invalid", error: decoded.failure });

  return Effect.gen(function* () {
    const store = yield* ProfessionStore;
    let cause: D1Failed | undefined;

    const services = makeGuildServices(
      memberId,
      store,
      error => { cause = error; },
    );

    return toGuildOutcome(yield* Effect.result(runDecoded(guildProfessions, decoded.success, services)), cause);
  });
}

export function guildProfessionTool(
  requester: string,
): ReadOnlyTextTool<Error, ProfessionStore> {
  return projectGuildProfessionsTool(input => Effect.flatMap(runGuildProfessions({ memberId: requester }, input), projectGuildReply));
}

function signingKey(secret: string, memberId: string, requestId: string): string {
  return `${secret}:${memberId}:${requestId}`;
}

function readToolCallReceipt(
  store: ProfessionStore["Service"],
  requestId: string,
  call: UpdateMyProfessionsCall,
  memberId: string,
): Effect.Effect<ProfessionPlanReplay, D1Failed> {
  return Effect.gen(function* () {
    const row = yield* store.readToolCallReceipt(requestId, call.id);

    if (row === null) return { status: "none" };

    if (row.requester_id !== memberId || row.arguments !== call.rawArguments) return { status: "conflict" };

    const saved = yield* Effect.try({
      try: () => decodeSavedProfessionPlan(row.result),
      catch: cause => new D1Failed({ operation: "profession.decodeReceipt", cause }),
    });

    return { status: "replayed", saved };
  });
}

function makeMyServices(
  env: Omit<MyProfessionsEnv, "DB">,
  { memberId, source }: MyProfessionsActionRequest,
  store: ProfessionStore["Service"],
  onCause: (error: D1Failed) => void,
) {
  const actor = { member_id: memberId };

  const read = <T>(work: (store: ProfessionStore["Service"]) => Effect.Effect<T, D1Failed>) =>
    work(store).pipe(
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        if (lease !== null) return Effect.die(lease);

        onCause(error);

        return Effect.fail(new MyProfessionsEvidenceUnavailable({ reason: "read", message: MY_PROFESSIONS_UNAVAILABLE_MESSAGE }));
      }),
    );

  return Context.make(MyProfessionsRequest, { source }).pipe(
    Context.add(MyProfessionsAccess, {
      authorize: () => {
        if (source === "chat" && (env.FORM_SECRET === undefined || env.FORM_SECRET === "")) {
          return Effect.fail(new MyProfessionsDenied({
            status: 503,
            reason: "not_configured",
            message: PROFESSIONS_NOT_CONFIGURED_MESSAGE,
          }));
        }

        return Effect.succeed({
          memberId,
          characters: () => read(store => store.characters(actor)),
          view: id => read(store => store.view(actor, id)),
        });
      },
    }),
  );
}

function toMyOutcome(
  result: Result.Result<typeof LoadedMyProfessions.Type | typeof ChooseCharacterMyProfessions.Type, typeof RefusedMyProfessions.Type | typeof UnavailableEvidenceMyProfessions.Type>,
  cause: D1Failed | undefined,
): MyProfessionsActionOutcome {
  if (Result.isSuccess(result)) {
    return result.success.outcome === "loaded"
      ? { kind: "loaded", decision: result.success }
      : { kind: "choose_character", decision: result.success };
  }

  const decision = result.failure;

  if (decision.outcome === "refused") return { kind: "refused", decision };

  return failureOutcome("unavailable_evidence", decision, cause);
}

export function runMyProfessions(
  env: Omit<MyProfessionsEnv, "DB">,
  request: MyProfessionsActionRequest,
  input: Schema.Json = {},
): Effect.Effect<MyProfessionsActionOutcome, never, ProfessionStore> {
  if (request.memberId.trim() === "") return Exit.die(new Error("My professions actor memberId must not be empty."));

  const decoded = decodeInput(myProfessionsContract, input);

  if (Result.isFailure(decoded)) return Effect.succeed({ kind: "invalid", error: decoded.failure });

  return Effect.gen(function* () {
    const store = yield* ProfessionStore;
    let cause: D1Failed | undefined;

    const services = makeMyServices(
      env,
      request,
      store,
      error => { cause = error; },
    );

    return toMyOutcome(yield* Effect.result(runDecoded(myProfessions, decoded.success, services)), cause);
  });
}

function makeUpdateServices(
  env: Omit<UpdateMyProfessionsEnv, "DB">,
  request: UpdateMyProfessionsActionRequest,
  store: ProfessionStore["Service"],
  onCause: (error: D1Failed) => void,
) {
  const actor = { member_id: request.memberId };

  const mapStepError = (reason: UpdateMyProfessionsUnavailableReason, message: string) => (error: D1Failed) => {
    const lease = findLeaseLost(error);

    if (lease !== null) return Effect.die(lease);

    onCause(error);

    return Effect.fail(new UpdateMyProfessionsEvidenceUnavailable({ reason, message }));
  };

  const makeHandle = (characterId: number) => {
    const chatCall = request.source === "chat" ? request.call : undefined;
    const chatRequestId = request.source === "chat" ? request.requestId : undefined;

    return {
      memberId: request.memberId,
      view: () => store.view(actor, characterId).pipe(
        Effect.catch(mapStepError("read", UPDATE_MY_PROFESSIONS_UNAVAILABLE_MESSAGE)),
      ),
      replay: (): Effect.Effect<ProfessionPlanReplay, UpdateMyProfessionsEvidenceUnavailable> =>
        chatCall === undefined || chatRequestId === undefined
          ? Effect.succeed({ status: "none" })
          : readToolCallReceipt(store, chatRequestId, chatCall, request.memberId).pipe(
            Effect.catch(mapStepError("replay", UPDATE_MY_PROFESSIONS_UNAVAILABLE_MESSAGE)),
          ),
      save: (update: PlanSaveInput, receiptResult: string) => Effect.suspend(() => {
        let dispatched = false;

        const toolCall = chatCall === undefined || chatRequestId === undefined
          ? undefined
          : { requestId: chatRequestId, callId: chatCall.id, arguments: chatCall.rawArguments, result: receiptResult };

        return store.save(actor, { ...update, toolCall }, { onBatchDispatch: () => { dispatched = true; } }).pipe(
          Effect.catch((error): Effect.Effect<never, UpdateMyProfessionsEvidenceUnavailable | UpdateMyProfessionsCommitUnknown> => {
            const lease = findLeaseLost(error);

            if (lease !== null) return Effect.die(lease);

            onCause(error);

            if (!dispatched) {
              return Effect.fail(new UpdateMyProfessionsEvidenceUnavailable({
                reason: "prepare",
                message: UPDATE_MY_PROFESSIONS_UNAVAILABLE_MESSAGE,
              }));
            }

            return Effect.fail(new UpdateMyProfessionsCommitUnknown({ message: UPDATE_MY_PROFESSIONS_UNKNOWN_COMMIT_MESSAGE }));
          }),
        );
      }),
    };
  };

  return Context.make(UpdateMyProfessionsRequest, { source: request.source }).pipe(
    Context.add(RequestTime, { now: request.now }),
    Context.add(UpdateMyProfessionsAccess, {
      authorize: ({ characterId, revision }) => {
        if (request.source !== "chat") return Effect.succeed(makeHandle(characterId));
        const secret = env.FORM_SECRET;

        if (secret === undefined || secret === "") {
          return Effect.fail(new UpdateMyProfessionsDenied({
            status: 503,
            reason: "not_configured",
            message: PROFESSIONS_NOT_CONFIGURED_MESSAGE,
          }));
        }

        const key = signingKey(secret, request.memberId, request.requestId);

        return tryD1("update-my-professions.access", () => verifyCommandId(request.readToken, key)).pipe(
          Effect.catch(mapStepError("access", UPDATE_MY_PROFESSIONS_ACCESS_UNAVAILABLE_MESSAGE)),
          Effect.flatMap(receipt => {
            if (receipt?.scope !== "prof" || receipt.action !== "read" || receipt.reference !== `${characterId}_${revision}`) {
              return Effect.fail(new UpdateMyProfessionsDenied({
                status: 403,
                reason: "read_token_required",
                message: UPDATE_MY_PROFESSIONS_READ_TOKEN_MESSAGE,
              }));
            }

            return Effect.succeed(makeHandle(characterId));
          }),
        );
      },
    }),
  );
}

function toUpdateFailureOutcome(
  decision: typeof RefusedUpdateMyProfessions.Type | typeof UnavailableEvidenceUpdateMyProfessions.Type | typeof UnknownCommitUpdateMyProfessions.Type,
  cause: D1Failed | undefined,
): Exclude<UpdateMyProfessionsActionOutcome, { readonly kind: "applied" }> {
  if (decision.outcome === "refused") return { kind: "refused", decision };

  if (decision.outcome === "unavailable_evidence") {
    return failureOutcome("unavailable_evidence", decision, cause);
  }

  return failureOutcome("unknown_commit", decision, cause);
}

export function runUpdateMyProfessions(
  env: Omit<UpdateMyProfessionsEnv, "DB">,
  request: UpdateMyProfessionsActionRequest,
  input: Schema.Json,
): Effect.Effect<UpdateMyProfessionsActionOutcome, never, ProfessionActionStores> {
  if (request.memberId.trim() === "") return Exit.die(new Error("Profession plan update actor memberId must not be empty."));

  const decoded = decodeInput(updateMyProfessionsContract, input);

  if (Result.isFailure(decoded)) return Effect.succeed({ kind: "invalid", error: decoded.failure });

  return Effect.gen(function* () {
    const store = yield* ProfessionStore;
    let cause: D1Failed | undefined;

    const services = makeUpdateServices(
      env,
      request,
      store,
      error => { cause = error; },
    );

    const result = yield* Effect.result(runDecoded(updateMyProfessions, decoded.success, services));

    if (Result.isSuccess(result)) {
      if (!result.success.replayed && env.JOBS !== undefined) {
        yield* queueProfessionForum({ JOBS: env.JOBS }, request.now).pipe(
          Effect.catch(error => {
            const lease = findLeaseLost(error);

            return lease !== null ? Effect.die(lease) : Effect.void;
          }),
        );
      }

      return { kind: "applied", decision: result.success };
    }

    return toUpdateFailureOutcome(result.failure, cause);
  });
}

export function professionTools(
  env: Omit<UpdateMyProfessionsEnv, "DB">,
  input: { readonly requester: string; readonly requestId: string; readonly now: string },
): ReadOnlyTextTool<Error, ProfessionActionStores>[] {
  return [
    projectMyProfessionsTool(args => Effect.flatMap(
      runMyProfessions(env, { memberId: input.requester, source: "chat" }, args),
      (result): Effect.Effect<MyProfessionsWireReply, Error> => Match.value(result).pipe(
        Match.discriminatorsExhaustive("kind")({
          loaded: current => {
            const secret = env.FORM_SECRET;

            if (secret === undefined || secret === "") return Effect.succeed({ error: PROFESSIONS_NOT_CONFIGURED_MESSAGE });
            const reference = `${current.decision.character.id}_${current.decision.revision}`;

            return Effect.map(
              Effect.promise(() => signCommandId("prof", "read", reference, signingKey(secret, input.requester, input.requestId))),
              readToken => projectMyProfessionsOutput(current.decision, readToken),
            );
          },
          choose_character: current => Effect.succeed(projectMyProfessionsChoose(current.decision)),
          refused: current => Effect.succeed({ error: current.decision.message }),
          invalid: () => Effect.succeed({ error: MY_PROFESSIONS_INVALID_MESSAGE }),
          unavailable_evidence: current => Effect.fail(professionToolError(current.cause, current.decision.message)),
        }),
      ),
    )),
    projectUpdateMyProfessionsTool((parsed, raw, call) => {
      const { readToken, ...update } = parsed;

      return Effect.flatMap(runUpdateMyProfessions(env, {
        memberId: input.requester,
        source: "chat",
        now: input.now,
        requestId: input.requestId,
        readToken,
        call: call === undefined ? undefined : { id: call.id, rawArguments: raw },
      }, update), result =>
        Match.value(result).pipe(
          Match.discriminator("kind")("unknown_commit", current => Effect.fail(professionToolError(current.cause, current.decision.message))),
          Match.discriminator("kind")("unavailable_evidence", current => Effect.fail(new UpdateMyProfessionsEvidenceUnavailable({ reason: current.decision.reason, message: current.decision.message }))),
          Match.discriminatorsExhaustive("kind")({
            applied: current => Effect.succeed(projectUpdateMyProfessionsOutput(current.decision)),
            refused: current => Effect.succeed(projectUpdateMyProfessionsRefusal(current.decision)),
            invalid: () => Effect.succeed({ error: UPDATE_MY_PROFESSIONS_INVALID_MESSAGE }),
          }),
        ));
    }),
  ];
}
