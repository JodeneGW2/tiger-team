import * as Effect from "effect/Effect";
import {
  ApplicationStore,
  ApplicationStoreError,
  assertApplicationActor,
  assertText,
  decodeAcceptance,
  normalizeApplicationTime,
  validateHumanScores,
  validateBeginOAuth,
  validateSubmitApplication,
  isApplicantMentionStatus,
  isApplicantDmStatus,
  type ApplicantDmStatusInput,
  type ApplicantMentionStatusInput,
  type ApplicationDraft,
  type ApplicationService,
  type ApplicationIdInput,
  type ApplicationRecord,
  type ArchiveInput,
  type AssistantSummaryInput,
  type AtTimeInput,
  type BeginOAuthInput,
  type CardInput,
  type ConsumeOAuthInput,
  type ConsumeReceiptInput,
  type CreateDraftInput,
  type DiscordPostRef,
  type DecisionInput,
  type DraftTokenInput,
  type HumanReviewInput,
  type JoinStateInput,
  type OAuthRevision,
  type ReviewThreadInput,
  type SaveApplicantAnswerInput,
  type SaveDraftInput,
  type SubmitApplicationInput,
  type SubmitApplicationResult,
  type ThreadInput,
} from "../stores/application-store.ts";
import { D1Failed } from "../stores/d1.ts";
import type { Actor, OwnApplicationStatus } from "../stores/jobs-store.ts";

const mapApplicationError = (error: D1Failed): D1Failed =>
  error.cause instanceof ApplicationStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

const guarded = <A>(
  operation: string,
  check: () => void,
  run: (store: typeof ApplicationStore.Service) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, ApplicationStore> => {
  try {
    check();
  } catch (error) {
    const cause = error instanceof ApplicationStoreError ? new Error(error.message) : error;

    return Effect.fail(new D1Failed({ operation, cause }));
  }

  return Effect.flatMap(ApplicationStore, run).pipe(Effect.mapError(mapApplicationError));
};

export const getOwnApplicationStatus = (actor: Actor): Effect.Effect<OwnApplicationStatus | null, D1Failed, ApplicationStore> =>
  guarded("application.getOwnApplicationStatus", () => { assertApplicationActor(actor); }, store => store.getOwnApplicationStatus(actor));

export const createDraft = (actor: Actor, input: CreateDraftInput): Effect.Effect<ApplicationDraft, D1Failed, ApplicationStore> =>
  guarded("application.createDraft", () => {
    assertApplicationActor(actor);
    assertText(input.token, "token");
    assertText(input.postingVersion, "postingVersion");
    normalizeApplicationTime(input.now);
  }, store => store.createDraft(actor, input));

export const getDraft = (actor: Actor, input: DraftTokenInput & AtTimeInput): Effect.Effect<ApplicationDraft | null, D1Failed, ApplicationStore> =>
  guarded("application.getDraft", () => {
    assertApplicationActor(actor);
    assertText(input.token, "token");
    normalizeApplicationTime(input.now);
  }, store => store.getDraft(actor, input));

export const saveDraft = (actor: Actor, input: SaveDraftInput): Effect.Effect<ApplicationDraft | null, D1Failed, ApplicationStore> => {
  try {
    assertApplicationActor(actor);
    assertText(input.draft.token, "token");
    normalizeApplicationTime(input.now);

    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
      throw new Error("expectedRevision must be a non-negative integer");
    }
  } catch (error) {
    const cause = error instanceof ApplicationStoreError ? new Error(error.message) : error;

    return Effect.fail(new D1Failed({ operation: "application.saveDraft", cause }));
  }

  if (input.draft.revision !== input.expectedRevision) return Effect.succeed(null);

  if ((input.draft.followup === null) !== (input.draft.followup_source === null)) return Effect.succeed(null);

  return Effect.flatMap(ApplicationStore, store => store.saveDraft(actor, input)).pipe(Effect.mapError(mapApplicationError));
};

export const deleteDraft = (actor: Actor, input: Parameters<ApplicationService["deleteDraft"]>[1]): Effect.Effect<void, D1Failed, ApplicationStore> =>
  guarded("application.deleteDraft", () => {
    assertApplicationActor(actor);
    assertText(input.token, "token");
  }, store => store.deleteDraft(actor, input));

export const beginOAuth = (actor: Actor, input: BeginOAuthInput): Effect.Effect<boolean, D1Failed, ApplicationStore> =>
  guarded("application.beginOAuth", () => validateBeginOAuth(actor, input), store => store.beginOAuth(actor, input));

export const consumeOAuth = (actor: Actor, input: ConsumeOAuthInput): Effect.Effect<OAuthRevision | null, D1Failed, ApplicationStore> =>
  guarded("application.consumeOAuth", () => {
    assertApplicationActor(actor);
    assertText(input.stateHash, "stateHash");
    assertText(input.token, "token");
    normalizeApplicationTime(input.now);
  }, store => store.consumeOAuth(actor, input));

export const submitApplication = (actor: Actor, input: SubmitApplicationInput): Effect.Effect<SubmitApplicationResult | null, D1Failed, ApplicationStore> =>
  guarded("application.submitApplication", () => validateSubmitApplication(actor, input), store => store.submitApplication(actor, input));

export const consumeReceipt = (actor: Actor, input: ConsumeReceiptInput): Effect.Effect<ApplicationRecord | null, D1Failed, ApplicationStore> =>
  guarded("application.consumeReceipt", () => {
    assertApplicationActor(actor);
    assertText(input.token, "token");
    normalizeApplicationTime(input.now);
  }, store => store.consumeReceipt(actor, input));

export const saveApplicantAnswer = (actor: Actor, input: SaveApplicantAnswerInput): Effect.Effect<boolean, D1Failed, ApplicationStore> => {
  try {
    assertApplicationActor(actor);
  } catch (error) {
    const cause = error instanceof ApplicationStoreError ? new Error(error.message) : error;

    return Effect.fail(new D1Failed({ operation: "application.saveApplicantAnswer", cause }));
  }

  if (input.questionIds[0] === undefined) return Effect.succeed(false);

  return guarded("application.saveApplicantAnswer", () => { normalizeApplicationTime(input.now); }, store => store.saveApplicantAnswer(actor, input));
};

export const getApplication = (actor: Actor, input: ApplicationIdInput): Effect.Effect<ApplicationRecord | null, D1Failed, ApplicationStore> =>
  guarded("application.getApplication", () => {
    assertApplicationActor(actor);

    if (!Number.isInteger(input.id) || input.id < 1) throw new Error("id must be a positive integer");
  }, store => store.getApplication(actor, input));

export const setJoinState = (actor: Actor, input: JoinStateInput): Effect.Effect<void, D1Failed, ApplicationStore> =>
  guarded("application.setJoinState", () => {
    assertApplicationActor(actor);
    normalizeApplicationTime(input.now);

    if (!Number.isInteger(input.id) || input.id < 1) throw new Error("id must be a positive integer");
  }, store => store.setJoinState(actor, input));

export const setThread = (actor: Actor, input: ThreadInput): Effect.Effect<void, D1Failed, ApplicationStore> =>
  guarded("application.setThread", () => {
    assertApplicationActor(actor);
    assertText(input.threadId, "threadId");
    normalizeApplicationTime(input.now);
  }, store => store.setThread(actor, input));

export const setReviewThread = (actor: Actor, input: ReviewThreadInput): Effect.Effect<void, D1Failed, ApplicationStore> =>
  guarded("application.setReviewThread", () => {
    assertApplicationActor(actor);
    assertText(input.reviewThreadId, "reviewThreadId");
  }, store => store.setReviewThread(actor, input));

export const setCard = (actor: Actor, input: CardInput): Effect.Effect<void, D1Failed, ApplicationStore> =>
  guarded("application.setCard", () => {
    assertApplicationActor(actor);
    assertText(input.cardId, "cardId");
  }, store => store.setCard(actor, input));

export const setApplicantMentionStatus = (actor: Actor, input: ApplicantMentionStatusInput): Effect.Effect<void, D1Failed, ApplicationStore> =>
  guarded("application.setApplicantMentionStatus", () => {
    assertApplicationActor(actor);

    if (!isApplicantMentionStatus(input.status)) throw new Error("invalid applicant mention status");
  }, store => store.setApplicantMentionStatus(actor, input));

export const setApplicantDmStatus = (actor: Actor, input: ApplicantDmStatusInput): Effect.Effect<void, D1Failed, ApplicationStore> =>
  guarded("application.setApplicantDmStatus", () => {
    assertApplicationActor(actor);

    if (!isApplicantDmStatus(input.status)) {
      throw new Error("invalid applicant DM status");
    }
  }, store => store.setApplicantDmStatus(actor, input));

export const saveAssistantSummary = (actor: Actor, input: AssistantSummaryInput): Effect.Effect<void, D1Failed, ApplicationStore> =>
  guarded("application.saveAssistantSummary", () => { assertApplicationActor(actor); }, store => store.saveAssistantSummary(actor, input));

export const archiveApplication = (actor: Actor, input: ArchiveInput): Effect.Effect<boolean, D1Failed, ApplicationStore> =>
  guarded("application.archiveApplication", () => {
    assertApplicationActor(actor);

    if (input.reason !== null) assertText(input.reason, "reason");
    normalizeApplicationTime(input.now);
  }, store => store.archiveApplication(actor, input));

export const clearCard = (actor: Actor, input: ApplicationIdInput): Effect.Effect<void, D1Failed, ApplicationStore> =>
  guarded("application.clearCard", () => { assertApplicationActor(actor); }, store => store.clearCard(actor, input));

export const saveHumanReview = (actor: Actor, input: HumanReviewInput): Effect.Effect<void, D1Failed, ApplicationStore> =>
  guarded("application.saveHumanReview", () => {
    assertApplicationActor(actor);
    validateHumanScores(input.scores);
    assertText(input.reason, "reason");
    normalizeApplicationTime(input.now);
  }, store => store.saveHumanReview(actor, input));

export const hasHumanReview = (actor: Actor, input: ApplicationIdInput): Effect.Effect<boolean, D1Failed, ApplicationStore> =>
  guarded("application.hasHumanReview", () => { assertApplicationActor(actor); }, store => store.hasHumanReview(actor, input));

export const canReviewApplication = (actor: Actor, input?: ApplicationIdInput): Effect.Effect<boolean, D1Failed, ApplicationStore> =>
  guarded("application.canReviewApplication", () => {
    assertApplicationActor(actor);
    const applicationId = input === undefined ? null : input.id;

    if (applicationId !== null && (!Number.isInteger(applicationId) || applicationId < 1)) {
      throw new Error("id must be a positive integer");
    }
  }, store => store.canReviewApplication(actor, input));

export const setAcceptanceSpec = (actor: Actor, input: Parameters<ApplicationService["setAcceptanceSpec"]>[1]): Effect.Effect<boolean, D1Failed, ApplicationStore> =>
  guarded("application.setAcceptanceSpec", () => { assertApplicationActor(actor); }, store => store.setAcceptanceSpec(actor, input));

export const decideApplication = (actor: Actor, input: DecisionInput): Effect.Effect<boolean, D1Failed, ApplicationStore> =>
  guarded("application.decideApplication", () => {
    assertApplicationActor(actor);
    assertText(input.reason, "reason");
    assertText(input.message, "message");
    normalizeApplicationTime(input.now);

    if (input.decision === "accepted") {
      decodeAcceptance(input.acceptance ?? { rank: input.founding === true ? "raider" : "trial", duty: null });
    }
  }, store => store.decideApplication(actor, input));

export const listDueApplications = (actor: Actor, input: AtTimeInput): Effect.Effect<ApplicationRecord[], D1Failed, ApplicationStore> =>
  guarded("application.listDueApplications", () => {
    assertApplicationActor(actor);
    normalizeApplicationTime(input.now);
  }, store => store.listDueApplications(actor, input));

export const markUnclaimed = (actor: Actor, input: Parameters<ApplicationService["markUnclaimed"]>[1]): Effect.Effect<boolean, D1Failed, ApplicationStore> =>
  guarded("application.markUnclaimed", () => {
    assertApplicationActor(actor);
    normalizeApplicationTime(input.now);
  }, store => store.markUnclaimed(actor, input));

export const listPendingJoinGrants = (actor: Actor, input: AtTimeInput): Effect.Effect<ApplicationRecord[], D1Failed, ApplicationStore> =>
  guarded("application.listPendingJoinGrants", () => {
    assertApplicationActor(actor);
    normalizeApplicationTime(input.now);
  }, store => store.listPendingJoinGrants(actor, input));

export const scheduleJoinCheck = (actor: Actor, input: Parameters<ApplicationService["scheduleJoinCheck"]>[1]): Effect.Effect<void, D1Failed, ApplicationStore> =>
  guarded("application.scheduleJoinCheck", () => {
    assertApplicationActor(actor);
    normalizeApplicationTime(input.nextAt);

    if (!Number.isInteger(input.id) || input.id < 1) throw new Error("id must be a positive integer");
  }, store => store.scheduleJoinCheck(actor, input));

export const markAcceptedJoin = (actor: Actor, input: Parameters<ApplicationService["markAcceptedJoin"]>[1]): Effect.Effect<boolean, D1Failed, ApplicationStore> =>
  guarded("application.markAcceptedJoin", () => {
    assertApplicationActor(actor);
    normalizeApplicationTime(input.now);
  }, store => store.markAcceptedJoin(actor, input));

export const listDueForPurge = (actor: Actor, input: AtTimeInput): Effect.Effect<ApplicationRecord[], D1Failed, ApplicationStore> =>
  guarded("application.listDueForPurge", () => {
    assertApplicationActor(actor);
    normalizeApplicationTime(input.now);
  }, store => store.listDueForPurge(actor, input));

export const isDueForPurge = (actor: Actor, input: Parameters<ApplicationService["isDueForPurge"]>[1]): Effect.Effect<boolean, D1Failed, ApplicationStore> =>
  guarded("application.isDueForPurge", () => {
    assertApplicationActor(actor);
    normalizeApplicationTime(input.now);
  }, store => store.isDueForPurge(actor, input));

export const purgeApplication = (actor: Actor, input: Parameters<ApplicationService["purgeApplication"]>[1]): Effect.Effect<boolean, D1Failed, ApplicationStore> =>
  guarded("application.purgeApplication", () => {
    assertApplicationActor(actor);
    normalizeApplicationTime(input.now);
  }, store => store.purgeApplication(actor, input));

export const listDiscordPostRefs = (actor: Actor, input: ApplicationIdInput): Effect.Effect<readonly DiscordPostRef[], D1Failed, ApplicationStore> =>
  guarded("application.listDiscordPostRefs", () => {
    assertApplicationActor(actor);

    if (!Number.isInteger(input.id) || input.id < 1) throw new Error("id must be a positive integer");
  }, store => store.listDiscordPostRefs(actor, input));

export const listAssignedThreadIds = (actor: Actor, input: ApplicationIdInput): Effect.Effect<readonly string[], D1Failed, ApplicationStore> =>
  guarded("application.listAssignedThreadIds", () => {
    assertApplicationActor(actor);

    if (!Number.isInteger(input.id) || input.id < 1) throw new Error("id must be a positive integer");
  }, store => store.listAssignedThreadIds(actor, input));

export const listApplicationStaff = (actor: Actor): Effect.Effect<readonly string[], D1Failed, ApplicationStore> =>
  guarded("application.listApplicationStaff", () => { assertApplicationActor(actor); }, store => store.listApplicationStaff(actor));
