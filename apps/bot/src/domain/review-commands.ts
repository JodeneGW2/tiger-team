import * as Effect from "effect/Effect";
import { D1Failed } from "../stores/d1.ts";
import type { Actor } from "../stores/jobs-store.ts";
import {
  assertTrialActor,
  assertTrialScores,
  normalizeTrialTime,
  assertTrialReview,
  assertTrialReference,
  trialAlertTime,
  trialDeliveryTime,
  trialPageTime,
  reviewDecision,
  TrialStore,
  TrialStoreError,
  TrialStoreRangeError,
  type CreateTrialDecisionActionInput,
  type CreateTrialScoreActionInput,
  type DecideTrialInput,
  type DecideTrialOutcome,
  type DecisionDeliveryFailureResult,
  type DecisionDeliveryRecord,
  type OpenTrialReviewInput,
  type ReviewActionRecord,
  type ReviewDecisionActionRecord,
  type RoleDeliveryCheck,
  type RoleDeliveryFailureResult,
  type RoleDeliveryRecord,
  type RoleDeliveryTarget,
  type SaveTrialScoreOutcome,
  type SetTrialThreadInput,
  type TrialReviewAccess,
  type TrialReviewRecord,
  type TrialScoreAction,
  type TrialScoreInput,
} from "../stores/trial-store.ts";

type TrialValidationError =
  | TrialStoreError
  | TrialStoreRangeError;

function toTrialFailure(
  operation: string,
  cause: TrialValidationError,
): D1Failed {
  return new D1Failed({
    operation,
    cause: cause instanceof TrialStoreRangeError
      ? new RangeError(cause.message)
      : new Error(cause.message),
  });
}

function validateTrial(
  operation: string,
  check: () => void,
): D1Failed | undefined {
  try {
    check();

    return undefined;
  } catch (cause) {
    if (
      cause instanceof TrialStoreRangeError
      || cause instanceof TrialStoreError
    ) {
      return toTrialFailure(operation, cause);
    }

    return new D1Failed({ operation, cause });
  }
}

const mapTrialFailure = (error: D1Failed): D1Failed =>
  error.cause instanceof TrialStoreRangeError || error.cause instanceof TrialStoreError
    ? toTrialFailure(error.operation, error.cause)
    : error;

function callTrial<A>(
  operation: string,
  check: () => void,
  run: (store: TrialStore["Service"]) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, TrialStore> {
  const failure = validateTrial(operation, check);

  if (failure !== undefined) return Effect.fail(failure);

  return Effect.flatMap(TrialStore, run).pipe(Effect.mapError(mapTrialFailure));
}

function assertActorTime(actor: Actor, now: string): void {
  assertTrialActor(actor);
  normalizeTrialTime(now);
}

function assertDecision(decision: string | null): void {
  if (reviewDecision(decision) === null) throw new TrialStoreRangeError({ message: "invalid trial decision" });
}

function assertNonEmptyText(value: string, message: string): void {
  if (value.trim().length === 0) throw new TrialStoreRangeError({ message });
}

function assertTrialAction(actor: Actor, input: CreateTrialScoreActionInput): void {
  assertTrialReview(actor, input.reviewId);
  assertTrialReference(input.reference);
  normalizeTrialTime(input.now);
}

function assertReceiptTime(
  actor: Actor,
  input: { readonly reviewId: number; readonly receiptRef?: string | undefined; readonly now: string },
  required: boolean,
): void {
  assertTrialReview(actor, input.reviewId);

  if (required || input.receiptRef !== undefined) assertNonEmptyText(input.receiptRef ?? "", "receiptRef must not be empty");
  normalizeTrialTime(input.now);
}

export function openTrialReview(actor: Actor, input: OpenTrialReviewInput): Effect.Effect<TrialReviewAccess, D1Failed, TrialStore> {
  const failure = validateTrial("trial.openTrialReview", () => assertTrialActor(actor));

  if (failure !== undefined) return Effect.fail(failure);

  if (input.targetId.length === 0) return Effect.succeed({ outcome: "not_trial" });

  return callTrial("trial.openTrialReview", () => { normalizeTrialTime(input.now); }, store => store.openTrialReview(actor, input));
}

export function createTrialScoreAction(actor: Actor, input: CreateTrialScoreActionInput): Effect.Effect<TrialScoreAction, D1Failed, TrialStore> {
  return callTrial("trial.createTrialScoreAction", () => assertTrialAction(actor, input), store => store.createTrialScoreAction(actor, input));
}

export function createTrialDecisionAction(actor: Actor, input: CreateTrialDecisionActionInput): Effect.Effect<TrialScoreAction, D1Failed, TrialStore> {
  return callTrial("trial.createTrialDecisionAction", () => {
    assertTrialAction(actor, input);
    assertDecision(input.decision);
  }, store => store.createTrialDecisionAction(actor, input));
}

export function getTrialScoreAction(actor: Actor, input: { readonly reference: string; readonly now: string }): Effect.Effect<ReviewActionRecord | null, D1Failed, TrialStore> {
  return callTrial("trial.getTrialScoreAction", () => assertActorTime(actor, input.now), store => store.getTrialScoreAction(actor, input));
}

export function getTrialDecisionAction(actor: Actor, input: { readonly reference: string; readonly now: string }): Effect.Effect<ReviewDecisionActionRecord | null, D1Failed, TrialStore> {
  return callTrial("trial.getTrialDecisionAction", () => assertActorTime(actor, input.now), store => store.getTrialDecisionAction(actor, input));
}

export function saveTrialScore(actor: Actor, input: TrialScoreInput): Effect.Effect<SaveTrialScoreOutcome, D1Failed, TrialStore> {
  return callTrial("trial.saveTrialScore", () => { trialDeliveryTime(actor, input); assertTrialScores(input); }, store => store.saveTrialScore(actor, input));
}

export function setTrialThread(actor: Actor, input: SetTrialThreadInput): Effect.Effect<boolean, D1Failed, TrialStore> {
  return callTrial("trial.setTrialThread", () => {
    assertTrialReview(actor, input.reviewId);

    if (input.threadId.length === 0) throw new TrialStoreError({ message: "threadId must not be empty" });
    normalizeTrialTime(input.now);
  }, store => store.setTrialThread(actor, input));
}

export function getTrialReview(actor: Actor, reviewId: number): Effect.Effect<TrialReviewRecord | null, D1Failed, TrialStore> {
  return callTrial("trial.getTrialReview", () => assertTrialReview(actor, reviewId), store => store.getTrialReview(actor, reviewId));
}

export function listPendingRoleDeliveries(
  actor: Actor,
  input: { readonly limit: number; readonly now: string; readonly includeRaider?: boolean | undefined },
): Effect.Effect<readonly RoleDeliveryRecord[], D1Failed, TrialStore> {
  return callTrial("trial.listPendingRoleDeliveries", () => trialPageTime(actor, input), store => store.listPendingRoleDeliveries(actor, input));
}

export function checkRoleDelivery(actor: Actor, input: { readonly reviewId: number; readonly memberId: string; readonly decision: "raider" | "decline" }): Effect.Effect<RoleDeliveryCheck, D1Failed, TrialStore> {
  return callTrial("trial.checkRoleDelivery", () => assertTrialReview(actor, input.reviewId), store => store.checkRoleDelivery(actor, input));
}

export function stopRoleDelivery(actor: Actor, input: RoleDeliveryTarget & { readonly reason: string }): Effect.Effect<boolean, D1Failed, TrialStore> {
  return callTrial("trial.stopRoleDelivery", () => {
    assertTrialReview(actor, input.reviewId);
    assertNonEmptyText(input.reason.trim().slice(0, 200), "reason must not be empty");
    normalizeTrialTime(input.now);
  }, store => store.stopRoleDelivery(actor, input));
}

export function markRoleDelivered(actor: Actor, input: RoleDeliveryTarget): Effect.Effect<boolean, D1Failed, TrialStore> {
  return callTrial("trial.markRoleDelivered", () => trialDeliveryTime(actor, input), store => store.markRoleDelivered(actor, input));
}

export function recordRoleDeliveryFailure(actor: Actor, input: RoleDeliveryTarget & { readonly reason: string }): Effect.Effect<RoleDeliveryFailureResult | null, D1Failed, TrialStore> {
  return callTrial("trial.recordRoleDeliveryFailure", () => trialDeliveryTime(actor, input), store => store.recordRoleDeliveryFailure(actor, input));
}

export function recordRoleDeliveryAlert(actor: Actor, input: RoleDeliveryTarget & { readonly key: string; readonly line: string }): Effect.Effect<boolean, D1Failed, TrialStore> {
  return callTrial("trial.recordRoleDeliveryAlert", () => trialAlertTime(actor, input), store => store.recordRoleDeliveryAlert(actor, input));
}

export function listPendingDecisionDeliveries(actor: Actor, input: { readonly limit: number; readonly now: string }): Effect.Effect<readonly DecisionDeliveryRecord[], D1Failed, TrialStore> {
  return callTrial("trial.listPendingDecisionDeliveries", () => trialPageTime(actor, input), store => store.listPendingDecisionDeliveries(actor, input));
}

export function getPendingDecisionDelivery(actor: Actor, input: { readonly reviewId: number }): Effect.Effect<DecisionDeliveryRecord | null, D1Failed, TrialStore> {
  return callTrial("trial.getPendingDecisionDelivery", () => assertTrialReview(actor, input.reviewId), store => store.getPendingDecisionDelivery(actor, input));
}

export function readDecisionNoticeRef(actor: Actor, reviewId: number): Effect.Effect<string | null, D1Failed, TrialStore> {
  return callTrial("trial.readDecisionNoticeRef", () => assertTrialReview(actor, reviewId), store => store.readDecisionNoticeRef(actor, reviewId));
}

export function saveDecisionNoticeRef(actor: Actor, input: { readonly reviewId: number; readonly receiptRef: string; readonly now: string }): Effect.Effect<boolean, D1Failed, TrialStore> {
  return callTrial("trial.saveDecisionNoticeRef", () => assertReceiptTime(actor, input, true), store => store.saveDecisionNoticeRef(actor, input));
}

export function markDecisionNoticeDelivered(actor: Actor, input: { readonly reviewId: number; readonly receiptRef?: string | undefined; readonly now: string }): Effect.Effect<boolean, D1Failed, TrialStore> {
  return callTrial("trial.markDecisionNoticeDelivered", () => assertReceiptTime(actor, input, false), store => store.markDecisionNoticeDelivered(actor, input));
}

export function recordDecisionNoticeFailure(actor: Actor, input: { readonly reviewId: number; readonly now: string; readonly terminal?: boolean | undefined }): Effect.Effect<DecisionDeliveryFailureResult | null, D1Failed, TrialStore> {
  return callTrial("trial.recordDecisionNoticeFailure", () => trialDeliveryTime(actor, input), store => store.recordDecisionNoticeFailure(actor, input));
}

export function recordDecisionNoticeAlert(actor: Actor, input: { readonly reviewId: number; readonly key: string; readonly line: string; readonly now: string }): Effect.Effect<boolean, D1Failed, TrialStore> {
  return callTrial("trial.recordDecisionNoticeAlert", () => trialAlertTime(actor, input), store => store.recordDecisionNoticeAlert(actor, input));
}

export function markDecisionOutcomeQueued(actor: Actor, input: { readonly reviewId: number; readonly now: string }): Effect.Effect<boolean, D1Failed, TrialStore> {
  return callTrial("trial.markDecisionOutcomeQueued", () => trialDeliveryTime(actor, input), store => store.markDecisionOutcomeQueued(actor, input));
}

export function decideTrial(actor: Actor, input: DecideTrialInput): Effect.Effect<DecideTrialOutcome, D1Failed, TrialStore> {
  return callTrial("trial.decideTrial", () => {
    assertTrialReview(actor, input.reviewId);
    assertDecision(input.decision);
    normalizeTrialTime(input.now);
  }, store => store.decideTrial(actor, input));
}
