import { addMinutes } from "./iso-millis.ts";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";
import { prepareSelectJobInsertStatement, prepareSupersedePendingJobsStatement, type Actor } from "./jobs-store.ts";
import type { PostOnceFence } from "./post-once-store.ts";
import { creditedAttendanceSql } from "./raid-store.ts";

export const TRIAL_SCORE_POST_JOB_KIND = "trial_score_post";

export function trialScorePostJobId(reviewId: number, officerId: string, reference: string): string {
  return `trial-score-post:${reviewId}:${officerId}:${reference}`;
}

export const trialDecisionNoticeFence = (reviewId: number): PostOnceFence => ({
  existsSql: "SELECT 1 FROM trial_reviews WHERE id = ? AND status = 'decided' AND decision_notice_state = 'pending'",
  bindings: [reviewId],
  errorMessage: "Trial decision notice state changed",
});

export class TrialStoreError extends Data.TaggedError("TrialStoreError")<{
  readonly message: string;
}> {}

export class TrialStoreRangeError extends Data.TaggedError("TrialStoreRangeError")<{
  readonly message: string;
}> {}

export function assertTrialActor(actor: Actor): void {
  if (actor.member_id.length === 0) throw new TrialStoreError({ message: "actor.member_id must not be empty" });
}

function statement(db: D1Database, query: string, values: readonly D1Value[] = []): D1PreparedStatement {
  return db.prepare(query).bind(...values);
}

export type ReviewDecision = "raider" | "extend" | "decline";

export interface OpenTrialReviewInput {
  readonly targetId: string;
  readonly now: string;
}

export interface TrialEvidence {
  readonly attendance: Readonly<Record<string, number>>;
  readonly raids: number;
}

interface TrialScoreRow {
  readonly officer_id: string;
  readonly preparation: number;
  readonly execution: number;
  readonly communication: number;
  readonly reliability: number;
  readonly rationale: string;
  readonly reviewed_at: string;
}

export interface TrialScoreRecord {
  readonly officerId: string;
  readonly preparation: number;
  readonly execution: number;
  readonly communication: number;
  readonly reliability: number;
  readonly rationale: string;
  readonly reviewedAt: string;
}

export interface TrialReviewRecord {
  readonly id: number;
  readonly targetId: string;
  readonly targetName: string;
  readonly status: "open" | "decided";
  readonly decision: ReviewDecision | null;
  readonly extensionNights: number;
  readonly threadId: string | null;
  readonly evidence: TrialEvidence;
  readonly scores: readonly TrialScoreRecord[];
}

export type TrialReviewAccess =
  | { readonly outcome: "not_authorized" | "self" | "not_trial" }
  | { readonly outcome: "opened" | "already_open"; readonly review: TrialReviewRecord; readonly staff: readonly TrialStaff[] };

export interface CreateTrialScoreActionInput {
  readonly reviewId: number;
  readonly reference: string;
  readonly now: string;
}

export interface CreateTrialDecisionActionInput extends CreateTrialScoreActionInput {
  readonly decision: ReviewDecision;
}

export type TrialScoreAction =
  | { readonly outcome: "not_authorized" | "not_found" | "expired" | "replay" }
  | { readonly outcome: "created"; readonly reviewId: number; readonly targetId: string };

export interface ReviewActionRecord {
  readonly reviewId: number;
  readonly targetId: string;
}

export interface ReviewDecisionActionRecord extends ReviewActionRecord {
  readonly decision: ReviewDecision;
}

export interface TrialScoreInput {
  readonly reviewId: number;
  readonly reference: string;
  readonly preparation: number;
  readonly execution: number;
  readonly communication: number;
  readonly reliability: number;
  readonly rationale: string;
  readonly now: string;
}

export type SaveTrialScoreOutcome =
  | "saved"
  | "not_authorized"
  | "not_found"
  | "expired"
  | "replay"
  | "not_trial";

export interface SetTrialThreadInput {
  readonly reviewId: number;
  readonly threadId: string;
  readonly now: string;
}

export interface DecideTrialInput {
  readonly reviewId: number;
  readonly reference: string;
  readonly decision: ReviewDecision;
  readonly now: string;
}

export type DecideTrialOutcome =
  | "decided"
  | "not_authorized"
  | "not_found"
  | "not_trial"
  | "needs_review"
  | "already_decided";

export interface RoleDeliveryRecord {
  readonly trial_review_id: number;
  readonly member_id: string;
  readonly decision: "raider" | "decline";
  readonly attempts: number;
}

export interface RoleDeliveryTarget {
  readonly reviewId: number;
  readonly memberId: string;
  readonly now: string;
}

export interface RoleDeliveryFailureResult {
  readonly state: "pending" | "failed";
  readonly attempts: number;
  readonly next_attempt_at: string | null;
  readonly alerted_at: string | null;
}

export type RoleDeliveryCheck = "current" | "inactive" | "rank_changed" | "member_left" | "decision_changed";

export interface DecisionDeliveryRecord {
  readonly id: number;
  readonly targetId: string;
  readonly targetName: string;
  readonly decision: ReviewDecision;
  readonly extensionNights: number;
  readonly threadId: string | null;
  readonly noticeState: "pending" | "done" | "failed" | null;
  readonly noticeRef: string | null;
  readonly noticeAttempts: number;
  readonly noticeNextAttemptAt: string | null;
  readonly outcomeState: "pending" | "done";
}

export interface DecisionDeliveryFailureResult {
  readonly state: "pending" | "failed";
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
  readonly alertedAt: string | null;
}

interface TrialRow {
  readonly id: number;
  readonly member_id: string;
  readonly display_name: string;
  readonly status: string;
  readonly decision: string | null;
  readonly extension_nights: number;
  readonly thread_id: string | null;
}

interface DecisionDeliveryRow {
  readonly id: number;
  readonly member_id: string;
  readonly display_name: string;
  readonly decision: string | null;
  readonly extension_nights: number;
  readonly thread_id: string | null;
  readonly decision_notice_state: string | null;
  readonly decision_notice_ref: string | null;
  readonly decision_notice_attempts: number;
  readonly decision_notice_next_attempt_at: string | null;
  readonly decision_outcome_state: string | null;
}

export interface TrialStaff {
  readonly display_name: string;
  readonly can_decide: number;
  readonly id: string;
}

interface CountRow {
  readonly status: string;
  readonly count: number;
}

interface NumberRow {
  readonly count: number;
}

interface ActionRow {
  readonly kind: string;
  readonly actor_id: string;
  readonly target_id: string;
  readonly review_id: number | null;
  readonly decision: string | null;
  readonly expires_at: string;
  readonly consumed_at: string | null;
}

interface ActiveTrialAction {
  readonly reviewId: number;
  readonly targetId: string;
  readonly decision: ReviewDecision | null;
}

export interface TrialService {
  readonly listPendingRoleDeliveries: (actor: Actor, input: { readonly limit: number; readonly now: string; readonly includeRaider?: boolean | undefined }) => Effect.Effect<readonly RoleDeliveryRecord[], D1Failed>;
  readonly checkRoleDelivery: (actor: Actor, input: { readonly reviewId: number; readonly memberId: string; readonly decision: "raider" | "decline" }) => Effect.Effect<RoleDeliveryCheck, D1Failed>;
  readonly stopRoleDelivery: (actor: Actor, input: RoleDeliveryTarget & { readonly reason: string }) => Effect.Effect<boolean, D1Failed>;
  readonly markRoleDelivered: (actor: Actor, input: RoleDeliveryTarget) => Effect.Effect<boolean, D1Failed>;
  readonly recordRoleDeliveryFailure: (actor: Actor, input: RoleDeliveryTarget & { readonly reason: string }) => Effect.Effect<RoleDeliveryFailureResult | null, D1Failed>;
  readonly recordRoleDeliveryAlert: (actor: Actor, input: RoleDeliveryTarget & { readonly key: string; readonly line: string }) => Effect.Effect<boolean, D1Failed>;
  readonly listPendingDecisionDeliveries: (actor: Actor, input: { readonly limit: number; readonly now: string }) => Effect.Effect<readonly DecisionDeliveryRecord[], D1Failed>;
  readonly getPendingDecisionDelivery: (actor: Actor, input: { readonly reviewId: number }) => Effect.Effect<DecisionDeliveryRecord | null, D1Failed>;
  readonly readDecisionNoticeRef: (actor: Actor, reviewId: number) => Effect.Effect<string | null, D1Failed>;
  readonly saveDecisionNoticeRef: (actor: Actor, input: { readonly reviewId: number; readonly receiptRef: string; readonly now: string }) => Effect.Effect<boolean, D1Failed>;
  readonly markDecisionNoticeDelivered: (actor: Actor, input: { readonly reviewId: number; readonly receiptRef?: string | undefined; readonly now: string }) => Effect.Effect<boolean, D1Failed>;
  readonly recordDecisionNoticeFailure: (actor: Actor, input: { readonly reviewId: number; readonly now: string; readonly terminal?: boolean | undefined }) => Effect.Effect<DecisionDeliveryFailureResult | null, D1Failed>;
  readonly recordDecisionNoticeAlert: (actor: Actor, input: { readonly reviewId: number; readonly key: string; readonly line: string; readonly now: string }) => Effect.Effect<boolean, D1Failed>;
  readonly markDecisionOutcomeQueued: (actor: Actor, input: { readonly reviewId: number; readonly now: string }) => Effect.Effect<boolean, D1Failed>;
  readonly openTrialReview: (actor: Actor, input: OpenTrialReviewInput) => Effect.Effect<TrialReviewAccess, D1Failed>;
  readonly createTrialScoreAction: (actor: Actor, input: CreateTrialScoreActionInput) => Effect.Effect<TrialScoreAction, D1Failed>;
  readonly createTrialDecisionAction: (actor: Actor, input: CreateTrialDecisionActionInput) => Effect.Effect<TrialScoreAction, D1Failed>;
  readonly getTrialScoreAction: (actor: Actor, input: { readonly reference: string; readonly now: string }) => Effect.Effect<ReviewActionRecord | null, D1Failed>;
  readonly getTrialDecisionAction: (actor: Actor, input: { readonly reference: string; readonly now: string }) => Effect.Effect<ReviewDecisionActionRecord | null, D1Failed>;
  readonly saveTrialScore: (actor: Actor, input: TrialScoreInput) => Effect.Effect<SaveTrialScoreOutcome, D1Failed>;
  readonly setTrialThread: (actor: Actor, input: SetTrialThreadInput) => Effect.Effect<boolean, D1Failed>;
  readonly getTrialReview: (actor: Actor, reviewId: number) => Effect.Effect<TrialReviewRecord | null, D1Failed>;
  readonly decideTrial: (actor: Actor, input: DecideTrialInput) => Effect.Effect<DecideTrialOutcome, D1Failed>;
}

async function batch(db: D1Database, statements: D1PreparedStatement[]): Promise<readonly D1Result[]> {
  if (db.batch === undefined) throw new TrialStoreError({ message: "D1 batch support is required for review writes" });

  return db.batch(statements);
}

export function normalizeTrialTime(value: string): string {
  const timestamp = Date.parse(value);

  if (!Number.isFinite(timestamp)) throw new TrialStoreRangeError({ message: "time must be ISO 8601" });

  return new Date(timestamp).toISOString();
}

export const ROLE_DELIVERY_ATTEMPT_LIMIT = 5;

export const ROLE_DELIVERY_BACKOFF_MINUTES = 60;

function positiveTrialInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new TrialStoreRangeError({ message: `${name} must be a positive integer` });
}

export function reviewDecision(value: string | null): ReviewDecision | null {
  return value === "raider" || value === "extend" || value === "decline" ? value : null;
}

const TRIAL_ACTION_REFERENCE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function assertTrialReference(reference: string): void {
  if (!TRIAL_ACTION_REFERENCE_PATTERN.test(reference)) throw new TrialStoreRangeError({ message: "action reference is invalid" });
}

export function assertTrialReview(actor: Actor, reviewId: number): void {
  assertTrialActor(actor);
  positiveTrialInteger(reviewId, "reviewId");
}

export function trialDeliveryTime(actor: Actor, input: { readonly reviewId: number; readonly now: string }): string {
  assertTrialReview(actor, input.reviewId);

  return normalizeTrialTime(input.now);
}

export function trialPageTime(actor: Actor, input: { readonly limit: number; readonly now: string }): string {
  assertTrialActor(actor);
  positiveTrialInteger(input.limit, "limit");

  return normalizeTrialTime(input.now);
}

export function trialAlertTime(actor: Actor, input: { readonly reviewId: number; readonly key: string; readonly line: string; readonly now: string }): string {
  assertTrialReview(actor, input.reviewId);

  if (input.key.trim().length === 0 || input.line.trim().length === 0) {
    throw new TrialStoreRangeError({ message: "alert key and line must not be empty" });
  }

  return normalizeTrialTime(input.now);
}

export function assertTrialScores(input: TrialScoreInput): void {
  if (![input.preparation, input.execution, input.communication, input.reliability].every(score => Number.isInteger(score) && score >= 1 && score <= 4)) {
    throw new TrialStoreRangeError({ message: "trial scores must be integers from 1 to 4" });
  }

  if (input.rationale.trim().length === 0 || input.rationale.length > 2_000) {
    throw new TrialStoreRangeError({ message: "rationale is outside the allowed length" });
  }
}

function noticeDeliveryState(value: string | null): "pending" | "done" | "failed" | null {
  return value === "pending" || value === "done" || value === "failed" ? value : null;
}

function outcomeDeliveryState(value: string | null): "pending" | "done" | null {
  return value === "pending" || value === "done" ? value : null;
}

function toDecisionDelivery(row: DecisionDeliveryRow): DecisionDeliveryRecord {
  const decision = reviewDecision(row.decision);

  if (decision === null) throw new TrialStoreError({ message: "stored trial decision is invalid" });

  const noticeState = noticeDeliveryState(row.decision_notice_state);

  if (row.decision_notice_state !== null && noticeState === null) throw new TrialStoreError({ message: "stored decision notice state is invalid" });

  const outcomeState = outcomeDeliveryState(row.decision_outcome_state);

  if (outcomeState === null) throw new TrialStoreError({ message: "stored decision outcome state is invalid" });

  return {
    id: row.id,
    targetId: row.member_id,
    targetName: row.display_name,
    decision,
    extensionNights: row.extension_nights,
    threadId: row.thread_id,
    noticeState,
    noticeRef: row.decision_notice_ref,
    noticeAttempts: row.decision_notice_attempts,
    noticeNextAttemptAt: row.decision_notice_next_attempt_at,
    outcomeState,
  };
}

const DECISION_DELIVERY_COLUMNS = `
  trial_reviews.id, trial_reviews.member_id, members.display_name,
  trial_reviews.decision, trial_reviews.extension_nights, trial_reviews.thread_id,
  trial_reviews.decision_notice_state, trial_reviews.decision_notice_ref,
  trial_reviews.decision_notice_attempts, trial_reviews.decision_notice_next_attempt_at,
  trial_reviews.decision_outcome_state
`;

async function actorCanReview(db: D1Database, actorId: string, targetId?: string): Promise<boolean> {
  const row = await statement(db, `
    SELECT EXISTS (
      SELECT 1 FROM members
      WHERE id = ? AND left_at IS NULL
        AND (rank = 'gm' OR rank = 'officer')
        ${targetId === undefined ? "" : "AND id <> ?"}
    ) AS allowed
  `, targetId === undefined ? [actorId] : [actorId, targetId]).first<{ readonly allowed: number }>();

  return row?.allowed === 1;
}

async function loadTrialReview(db: D1Database, reviewId: number): Promise<TrialReviewRecord | null> {
  const row = await statement(db, `
    SELECT trial_reviews.id, trial_reviews.member_id, members.display_name,
           trial_reviews.status, trial_reviews.decision,
           trial_reviews.extension_nights, trial_reviews.thread_id
    FROM trial_reviews
    JOIN members ON members.id = trial_reviews.member_id
    WHERE trial_reviews.id = ?
  `, [reviewId]).first<TrialRow>();

  if (row === null) return null;

  const [attendance, raids, scoreRows] = await Promise.all([
    statement(db, `
      SELECT attendance.status, COUNT(*) AS count
      FROM attendance
      WHERE attendance.member_id = ? AND ${creditedAttendanceSql("attendance")}
      GROUP BY attendance.status
      ORDER BY attendance.status
    `, [row.member_id]).all<CountRow>(),
    statement(db, `
      SELECT COUNT(DISTINCT attendance.raid_id) AS count
      FROM attendance
      WHERE attendance.member_id = ? AND ${creditedAttendanceSql("attendance")}
    `, [row.member_id]).first<NumberRow>(),
    statement(db, `
      SELECT officer_id, preparation, execution, communication,
             reliability, rationale, reviewed_at
      FROM trial_review_scores
      WHERE trial_review_id = ?
      ORDER BY officer_id
    `, [reviewId]).all<TrialScoreRow>(),
  ]);

  const scores = scoreRows.results.map(score => ({
    officerId: score.officer_id,
    preparation: score.preparation,
    execution: score.execution,
    communication: score.communication,
    reliability: score.reliability,
    rationale: score.rationale,
    reviewedAt: score.reviewed_at,
  }));

  const attendanceCounts: Record<string, number> = {};

  for (const item of attendance.results) attendanceCounts[item.status] = item.count;

  const decision = reviewDecision(row.decision);

  if (row.decision !== null && decision === null) throw new TrialStoreError({ message: "stored trial decision is invalid" });

  return {
    id: row.id,
    targetId: row.member_id,
    targetName: row.display_name,
    status: row.status === "open" ? "open" : "decided",
    decision,
    extensionNights: row.extension_nights,
    threadId: row.thread_id,
    evidence: {
      attendance: attendanceCounts,
      raids: raids?.count ?? 0,
    },
    scores,
  };
}

type TrialAction = { readonly kind: "trial-score" } | { readonly kind: "trial-decision"; readonly decision: ReviewDecision };

const CAN_DECIDE = `(rank = 'gm' OR (rank = 'officer' AND json_valid(duties) = 1
  AND EXISTS (SELECT 1 FROM json_each(duties) WHERE value = 'recruitment')))`;

function createTrialService(db: D1Database): TrialService {
  async function canDecide(actor: Actor, targetId: string): Promise<boolean> {
    const row = await statement(db, `
      SELECT EXISTS (
        SELECT 1 FROM members
        WHERE id = ? AND left_at IS NULL
          AND ${CAN_DECIDE}
          AND id <> ?
      ) AS allowed
    `, [actor.member_id, targetId]).first<{ readonly allowed: number }>();

    return row?.allowed === 1;
  }

  async function readAction(reference: string, reviewId?: number): Promise<ActionRow | null> {
    const row = await db.prepare(`
      SELECT kind, actor_id, target_id, review_id, decision, expires_at, consumed_at
      FROM review_command_actions WHERE reference = ?
    `).bind(reference).first<ActionRow>();

    return reviewId === undefined || row?.review_id === reviewId ? row : null;
  }

  async function activeAction(actor: Actor, input: { readonly reference: string; readonly now: string }, kind: TrialAction["kind"]): Promise<ActiveTrialAction | null> {
    assertTrialActor(actor);
    const now = normalizeTrialTime(input.now);
    const action = await readAction(input.reference);

    if (action === null || action.actor_id !== actor.member_id || action.kind !== kind
      || action.review_id === null || action.consumed_at !== null || Date.parse(action.expires_at) <= Date.parse(now)) return null;

    return { reviewId: action.review_id, targetId: action.target_id, decision: reviewDecision(action.decision) };
  }

  async function createTrialAction(actor: Actor, input: CreateTrialScoreActionInput, action: TrialAction): Promise<TrialScoreAction> {
    assertTrialReview(actor, input.reviewId);

    if (action.kind === "trial-decision" && reviewDecision(action.decision) === null) throw new TrialStoreRangeError({ message: "invalid trial decision" });

    assertTrialReference(input.reference);
    const now = normalizeTrialTime(input.now);

    const review = await db.prepare(`
      SELECT trial_reviews.member_id
      FROM trial_reviews
      JOIN members ON members.id = trial_reviews.member_id
      WHERE trial_reviews.id = ? AND trial_reviews.status = 'open' AND members.rank = 'trial' AND members.left_at IS NULL
    `).bind(input.reviewId).first<{ readonly member_id: string }>();

    if (review === null) return { outcome: "not_found" };

    const authorized = action.kind === "trial-score"
      ? await actorCanReview(db, actor.member_id, review.member_id)
      : await canDecide(actor, review.member_id);

    if (!authorized) return { outcome: "not_authorized" };

    const decision = action.kind === "trial-decision" ? action.decision : null;

    const inserted = await statement(db, `
      INSERT INTO review_command_actions (
        reference, actor_id, kind, target_id, review_id, decision, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(reference) DO NOTHING
    `, [input.reference, actor.member_id, action.kind, review.member_id, input.reviewId, decision, addMinutes(now, 30), now]).run();

    if (inserted.meta.changes === 1) return { outcome: "created", reviewId: input.reviewId, targetId: review.member_id };
    const existing = await readAction(input.reference);

    if (existing?.actor_id !== actor.member_id || existing.kind !== action.kind || existing.consumed_at !== null) return { outcome: "replay" };

    if (action.kind === "trial-decision" && existing.decision !== action.decision) return { outcome: "replay" };

    if (Date.parse(existing.expires_at) <= Date.parse(now)) return { outcome: "expired" };

    return { outcome: "created", reviewId: existing.review_id ?? input.reviewId, targetId: existing.target_id };
  }

  return {
    openTrialReview: (actor, input) => tryD1("trial.openTrialReview", async () => {
      assertTrialActor(actor);

      if (input.targetId.length === 0) return { outcome: "not_trial" };
      const now = normalizeTrialTime(input.now);

      const target = await db.prepare(`
        SELECT id, display_name, rank, left_at FROM members WHERE id = ?
      `).bind(input.targetId).first<{ readonly id: string; readonly display_name: string; readonly rank: string; readonly left_at: string | null }>();

      if (target === null || target.left_at !== null || target.rank !== "trial") return { outcome: "not_trial" };

      if (target.id === actor.member_id) return { outcome: "self" };

      if (!await actorCanReview(db, actor.member_id, target.id)) return { outcome: "not_authorized" };

      const existing = await db.prepare("SELECT id FROM trial_reviews WHERE member_id = ? AND status = 'open'").bind(target.id).first<{ readonly id: number }>();
      let reviewId = existing?.id ?? null;

      if (reviewId === null) {
        await statement(db, `
          INSERT INTO trial_reviews (member_id, status, extension_nights, created_at, updated_at)
          SELECT ?, 'open', 0, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM members
            WHERE id = ? AND rank = 'trial' AND left_at IS NULL
          )
          ON CONFLICT(member_id) WHERE status = 'open' DO NOTHING
        `, [target.id, now, now, target.id]).run();

        const created = await db.prepare("SELECT id FROM trial_reviews WHERE member_id = ? AND status = 'open'").bind(target.id).first<{ readonly id: number }>();

        reviewId = created?.id ?? null;
      }

      if (reviewId === null) throw new TrialStoreError({ message: "trial review was not stored" });
      const review = await loadTrialReview(db, reviewId);

      if (review === null) throw new TrialStoreError({ message: "trial review was not readable" });

      const staff = await db.prepare(`
        SELECT id, display_name, ${CAN_DECIDE} AS can_decide FROM members
        WHERE left_at IS NULL AND (rank = 'gm' OR rank = 'officer')
        ORDER BY id
      `).all<TrialStaff>();

      return {
        outcome: existing === null ? "opened" : "already_open",
        review,
        staff: staff.results,
      };
    }),

    createTrialScoreAction: (actor, input) => tryD1("trial.createTrialScoreAction", async () => {
      return createTrialAction(actor, input, { kind: "trial-score" });
    }),

    createTrialDecisionAction: (actor, input) => tryD1("trial.createTrialDecisionAction", async () => {
      return createTrialAction(actor, input, { kind: "trial-decision", decision: input.decision });
    }),

    getTrialScoreAction: (actor, input) => tryD1("trial.getTrialScoreAction", async () => {
      const action = await activeAction(actor, input, "trial-score");

      return action === null ? null : { reviewId: action.reviewId, targetId: action.targetId };
    }),

    getTrialDecisionAction: (actor, input) => tryD1("trial.getTrialDecisionAction", async () => {
      const action = await activeAction(actor, input, "trial-decision");

      if (action === null || action.decision === null) return null;

      return { reviewId: action.reviewId, targetId: action.targetId, decision: action.decision };
    }),

    saveTrialScore: (actor, input) => tryD1("trial.saveTrialScore", async () => {
      const now = trialDeliveryTime(actor, input);

      assertTrialScores(input);

      const action = await readAction(input.reference, input.reviewId);

      if (action === null || action.kind !== "trial-score" || action.actor_id !== actor.member_id) return "not_authorized";

      if (action.consumed_at !== null) return "replay";

      if (Date.parse(action.expires_at) <= Date.parse(now)) return "expired";

      if (!await actorCanReview(db, actor.member_id, action.target_id)) return "not_authorized";

      const results = await batch(db, [
        statement(db, `
          INSERT INTO trial_review_scores (
            trial_review_id, officer_id, preparation, execution,
            communication, reliability, rationale, reviewed_at
          )
          SELECT id, ?, ?, ?, ?, ?, ?, ?
          FROM trial_reviews
          WHERE id = ? AND status = 'open'
            AND member_id = ?
            AND EXISTS (
              SELECT 1 FROM members AS target
              WHERE target.id = trial_reviews.member_id AND target.rank = 'trial' AND target.left_at IS NULL
            )
            AND EXISTS (
              SELECT 1 FROM members AS reviewer
              WHERE reviewer.id = ? AND reviewer.left_at IS NULL AND (reviewer.rank = 'gm' OR reviewer.rank = 'officer')
            )
            AND member_id <> ?
            AND EXISTS (
              SELECT 1 FROM review_command_actions
              WHERE reference = ? AND actor_id = ? AND kind = 'trial-score'
                AND consumed_at IS NULL AND julianday(expires_at) > julianday(?)
            )
          ON CONFLICT(trial_review_id, officer_id) DO UPDATE SET
            preparation = excluded.preparation,
            execution = excluded.execution,
            communication = excluded.communication,
            reliability = excluded.reliability,
            rationale = excluded.rationale,
            reviewed_at = excluded.reviewed_at
        `, [actor.member_id, input.preparation, input.execution, input.communication, input.reliability, input.rationale, now, input.reviewId, action.target_id, actor.member_id, actor.member_id, input.reference, actor.member_id, now]),
        statement(db, `
          UPDATE review_command_actions
          SET consumed_at = ?
          WHERE reference = ? AND actor_id = ? AND kind = 'trial-score'
            AND consumed_at IS NULL AND julianday(expires_at) > julianday(?)
            AND changes() = 1
        `, [now, input.reference, actor.member_id, now]),
        prepareSelectJobInsertStatement(db, {
          id: trialScorePostJobId(input.reviewId, actor.member_id, input.reference),
          jobKey: trialScorePostJobId(input.reviewId, actor.member_id, input.reference),
          kind: TRIAL_SCORE_POST_JOB_KIND,
          payload: JSON.stringify({
            review_id: input.reviewId,
            officer_id: actor.member_id,
            target_id: action.target_id,
          }),
          now,
          whereSql: "changes() = 1",
        }),
        prepareSupersedePendingJobsStatement(db, {
          kind: TRIAL_SCORE_POST_JOB_KIND,
          keyPrefix: `trial-score-post:${input.reviewId}:${actor.member_id}:`,
          keepId: trialScorePostJobId(input.reviewId, actor.member_id, input.reference),
          now,
        }),
      ]);

      if ((results[0]?.meta.changes ?? 0) !== 1) {
        return (await readAction(input.reference, input.reviewId))?.consumed_at == null ? "not_trial" : "replay";
      }

      if ((results[1]?.meta.changes ?? 0) !== 1) throw new TrialStoreError({ message: "trial score action was not consumed" });

      return "saved";
    }),

    setTrialThread: (actor, input) => tryD1("trial.setTrialThread", async () => {
      assertTrialReview(actor, input.reviewId);

      if (input.threadId.length === 0) throw new TrialStoreError({ message: "threadId must not be empty" });
      const now = normalizeTrialTime(input.now);

      const result = await statement(db, `
        UPDATE trial_reviews
        SET thread_id = ?, updated_at = ?
        WHERE id = ? AND status = 'open' AND thread_id IS NULL
          AND EXISTS (
            SELECT 1 FROM members AS actor
            WHERE actor.id = ? AND actor.left_at IS NULL
              AND (actor.rank = 'gm' OR actor.rank = 'officer')
          )
      `, [input.threadId, now, input.reviewId, actor.member_id]).run();

      return result.meta.changes === 1;
    }),

    getTrialReview: (actor, reviewId) => tryD1("trial.getTrialReview", async () => {
      assertTrialReview(actor, reviewId);
      const review = await loadTrialReview(db, reviewId);

      if (review === null || !await actorCanReview(db, actor.member_id, review.targetId)) return null;

      return review;
    }),

    listPendingRoleDeliveries: (actor, input) => tryD1("trial.listPendingRoleDeliveries", async () => {
      const now = trialPageTime(actor, input);
      const decisionFilter = input.includeRaider === false ? "AND decision <> 'raider'" : "";

      const rows = await statement(db, `
        SELECT trial_review_id, member_id, decision, attempts
        FROM review_role_deliveries
        WHERE (
          state = 'pending'
          OR (state = 'failed' AND (next_attempt_at IS NULL OR julianday(next_attempt_at) <= julianday(?)))
        )
        ${decisionFilter}
        ORDER BY CASE WHEN state = 'pending' THEN 0 ELSE 1 END,
                 COALESCE(next_attempt_at, updated_at) ASC,
                 updated_at ASC,
                 trial_review_id ASC
        LIMIT ?
      `, [now, input.limit]).all<RoleDeliveryRecord>();

      return rows.results;
    }),

    checkRoleDelivery: (actor, input) => tryD1("trial.checkRoleDelivery", async () => {
      assertTrialReview(actor, input.reviewId);

      const row = await statement(db, `
        SELECT d.state AS delivery_state,
               d.decision AS delivery_decision,
               r.status AS review_status,
               r.decision AS review_decision,
               m.rank AS member_rank,
               m.left_at AS member_left_at,
               EXISTS (
                 SELECT 1
                 FROM trial_reviews AS newer
                 WHERE newer.member_id = d.member_id
                   AND newer.id <> d.trial_review_id
                   AND newer.status = 'decided'
                   AND newer.decision IN ('raider', 'decline')
                   AND (
                     julianday(newer.decided_at) > julianday(r.decided_at)
                     OR (julianday(newer.decided_at) = julianday(r.decided_at) AND newer.id > d.trial_review_id)
                   )
               ) AS has_newer_decision
        FROM review_role_deliveries AS d
        LEFT JOIN trial_reviews AS r ON r.id = d.trial_review_id
        LEFT JOIN members AS m ON m.id = d.member_id
        WHERE d.trial_review_id = ? AND d.member_id = ?
      `, [input.reviewId, input.memberId]).first<{
        readonly delivery_state: string;
        readonly delivery_decision: string;
        readonly review_status: string | null;
        readonly review_decision: string | null;
        readonly member_rank: string | null;
        readonly member_left_at: string | null;
        readonly has_newer_decision: number;
      }>();

      if (row === null || (row.delivery_state !== "pending" && row.delivery_state !== "failed")) return "inactive";

      if (row.delivery_decision !== input.decision || row.review_status !== "decided" || row.review_decision !== input.decision || row.has_newer_decision !== 0) {
        return "decision_changed";
      }

      if (row.member_rank === null || row.member_left_at !== null) return "member_left";

      const expectedRank = input.decision === "raider" ? "raider" : "member";

      return row.member_rank === expectedRank ? "current" : "rank_changed";
    }),

    stopRoleDelivery: (actor, input) => tryD1("trial.stopRoleDelivery", async () => {
      assertTrialReview(actor, input.reviewId);

      const reason = input.reason.trim().slice(0, 200);

      if (reason.length === 0) throw new TrialStoreRangeError({ message: "reason must not be empty" });
      const now = normalizeTrialTime(input.now);

      const result = await statement(db, `
        UPDATE review_role_deliveries
        SET state = 'stopped',
            stopped_at = ?,
            stop_reason = ?,
            next_attempt_at = NULL,
            updated_at = ?
        WHERE trial_review_id = ? AND member_id = ? AND state IN ('pending', 'failed')
      `, [now, reason, now, input.reviewId, input.memberId]).run();

      return result.meta.changes === 1;
    }),

    markRoleDelivered: (actor, input) => tryD1("trial.markRoleDelivered", async () => {
      const now = trialDeliveryTime(actor, input);

      const result = await statement(db, `
        UPDATE review_role_deliveries
        SET state = 'done', last_error = NULL, next_attempt_at = NULL, updated_at = ?
        WHERE trial_review_id = ? AND member_id = ? AND state IN ('pending', 'failed')
      `, [now, input.reviewId, input.memberId]).run();

      return result.meta.changes === 1;
    }),

    recordRoleDeliveryFailure: (actor, input) => tryD1("trial.recordRoleDeliveryFailure", async () => {
      const now = trialDeliveryTime(actor, input);
      const retryAt = addMinutes(now, ROLE_DELIVERY_BACKOFF_MINUTES);

      const row = await statement(db, `
        UPDATE review_role_deliveries
        SET attempts = attempts + 1,
            last_error = ?,
            state = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END,
            next_attempt_at = CASE WHEN attempts + 1 >= ? THEN ? ELSE NULL END,
            updated_at = ?
        WHERE trial_review_id = ? AND member_id = ? AND state IN ('pending', 'failed')
        RETURNING state, attempts, next_attempt_at, alerted_at
      `, [
        input.reason.slice(0, 200),
        ROLE_DELIVERY_ATTEMPT_LIMIT,
        ROLE_DELIVERY_ATTEMPT_LIMIT,
        retryAt,
        now,
        input.reviewId,
        input.memberId,
      ]).first<RoleDeliveryFailureResult>();

      return row;
    }),

    recordRoleDeliveryAlert: (actor, input) => tryD1("trial.recordRoleDeliveryAlert", async () => {
      const now = trialAlertTime(actor, input);

      const results = await batch(db, [
        statement(db, `
          INSERT OR IGNORE INTO bot_log_events (key, line, created_at)
          SELECT ?, ?, ?
          FROM review_role_deliveries
          WHERE trial_review_id = ? AND member_id = ? AND state = 'failed' AND alerted_at IS NULL
        `, [input.key, input.line, now, input.reviewId, input.memberId]),
        statement(db, `
          UPDATE review_role_deliveries
          SET alerted_at = ?
          WHERE trial_review_id = ? AND member_id = ? AND state = 'failed' AND alerted_at IS NULL
        `, [now, input.reviewId, input.memberId]),
      ]);

      return (results[1]?.meta.changes ?? 0) === 1;
    }),

    listPendingDecisionDeliveries: (actor, input) => tryD1("trial.listPendingDecisionDeliveries", async () => {
      const now = trialPageTime(actor, input);

      const rows = await statement(db, `
        SELECT ${DECISION_DELIVERY_COLUMNS}
        FROM trial_reviews
        JOIN members ON members.id = trial_reviews.member_id
        WHERE trial_reviews.status = 'decided'
          AND trial_reviews.decision IS NOT NULL
          AND (
            trial_reviews.decision_outcome_state = 'pending'
            OR (
              trial_reviews.decision_notice_state = 'pending'
              AND (
                trial_reviews.decision_notice_next_attempt_at IS NULL
                OR julianday(trial_reviews.decision_notice_next_attempt_at) <= julianday(?)
              )
            )
          )
        ORDER BY CASE
                   WHEN trial_reviews.decision_outcome_state = 'pending'
                     OR trial_reviews.decision_notice_next_attempt_at IS NULL
                   THEN 0
                   ELSE 1
                 END,
                 COALESCE(trial_reviews.decision_notice_next_attempt_at, trial_reviews.updated_at) ASC,
                 trial_reviews.updated_at ASC,
                 trial_reviews.id ASC
        LIMIT ?
      `, [now, input.limit]).all<DecisionDeliveryRow>();

      return rows.results.map(toDecisionDelivery);
    }),

    getPendingDecisionDelivery: (actor, input) => tryD1("trial.getPendingDecisionDelivery", async () => {
      assertTrialReview(actor, input.reviewId);

      const row = await statement(db, `
        SELECT ${DECISION_DELIVERY_COLUMNS}
        FROM trial_reviews
        JOIN members ON members.id = trial_reviews.member_id
        WHERE trial_reviews.id = ?
          AND trial_reviews.status = 'decided'
          AND trial_reviews.decision IS NOT NULL
          AND (trial_reviews.decision_notice_state = 'pending' OR trial_reviews.decision_outcome_state = 'pending')
      `, [input.reviewId]).first<DecisionDeliveryRow>();

      return row === null ? null : toDecisionDelivery(row);
    }),

    readDecisionNoticeRef: (actor, reviewId) => tryD1("trial.readDecisionNoticeRef", async () => {
      assertTrialReview(actor, reviewId);

      const row = await statement(db, `
        SELECT decision_notice_ref FROM trial_reviews WHERE id = ?
      `, [reviewId]).first<{ readonly decision_notice_ref: string | null }>();

      return row?.decision_notice_ref ?? null;
    }),

    saveDecisionNoticeRef: (actor, input) => tryD1("trial.saveDecisionNoticeRef", async () => {
      assertTrialReview(actor, input.reviewId);

      if (input.receiptRef.trim().length === 0) throw new TrialStoreRangeError({ message: "receiptRef must not be empty" });
      const now = normalizeTrialTime(input.now);

      const result = await statement(db, `
        UPDATE trial_reviews
        SET decision_notice_ref = ?,
            decision_notice_next_attempt_at = NULL,
            updated_at = ?
        WHERE id = ? AND status = 'decided' AND decision_notice_state = 'pending'
          AND decision_notice_ref IS NULL
      `, [input.receiptRef, now, input.reviewId]).run();

      if (result.meta.changes === 1) return true;

      const existing = await statement(db, `
        SELECT decision_notice_ref FROM trial_reviews WHERE id = ?
      `, [input.reviewId]).first<{ readonly decision_notice_ref: string | null }>();

      return existing?.decision_notice_ref === input.receiptRef;
    }),

    markDecisionNoticeDelivered: (actor, input) => tryD1("trial.markDecisionNoticeDelivered", async () => {
      assertTrialReview(actor, input.reviewId);
      const receiptRef = input.receiptRef ?? null;

      if (receiptRef !== null && receiptRef.trim().length === 0) throw new TrialStoreRangeError({ message: "receiptRef must not be empty" });
      const now = normalizeTrialTime(input.now);

      const result = await statement(db, `
        UPDATE trial_reviews
        SET decision_notice_state = 'done',
            decision_notice_ref = COALESCE(decision_notice_ref, ?),
            decision_notice_next_attempt_at = NULL,
            updated_at = ?
        WHERE id = ? AND status = 'decided' AND decision_notice_state = 'pending'
      `, [receiptRef, now, input.reviewId]).run();

      return result.meta.changes === 1;
    }),

    recordDecisionNoticeFailure: (actor, input) => tryD1("trial.recordDecisionNoticeFailure", async () => {
      const now = trialDeliveryTime(actor, input);
      const retryAt = addMinutes(now, ROLE_DELIVERY_BACKOFF_MINUTES);
      const terminal = input.terminal === true ? 1 : 0;

      const row = await statement(db, `
        UPDATE trial_reviews
        SET decision_notice_attempts = decision_notice_attempts + 1,
            decision_notice_state = CASE
              WHEN ? = 1 AND decision_notice_attempts + 1 >= ? THEN 'failed'
              ELSE decision_notice_state
            END,
            decision_notice_next_attempt_at = CASE
              WHEN ? = 1 AND decision_notice_attempts + 1 >= ? THEN NULL
              WHEN decision_notice_attempts + 1 >= ? THEN ?
              ELSE NULL
            END,
            updated_at = ?
        WHERE id = ? AND status = 'decided' AND decision_notice_state = 'pending'
          AND decision_notice_ref IS NULL
        RETURNING decision_notice_state AS state,
                  decision_notice_attempts AS attempts,
                  decision_notice_next_attempt_at AS next_attempt_at,
                  decision_notice_alerted_at AS alerted_at
      `, [
        terminal,
        ROLE_DELIVERY_ATTEMPT_LIMIT,
        terminal,
        ROLE_DELIVERY_ATTEMPT_LIMIT,
        ROLE_DELIVERY_ATTEMPT_LIMIT,
        retryAt,
        now,
        input.reviewId,
      ]).first<{
        readonly state: "pending" | "failed";
        readonly attempts: number;
        readonly next_attempt_at: string | null;
        readonly alerted_at: string | null;
      }>();

      return row === null
        ? null
        : { state: row.state, attempts: row.attempts, nextAttemptAt: row.next_attempt_at, alertedAt: row.alerted_at };
    }),

    recordDecisionNoticeAlert: (actor, input) => tryD1("trial.recordDecisionNoticeAlert", async () => {
      const now = trialAlertTime(actor, input);

      const results = await batch(db, [
        statement(db, `
          INSERT OR IGNORE INTO bot_log_events (key, line, created_at)
          SELECT ?, ?, ?
          FROM trial_reviews
          WHERE id = ? AND status = 'decided' AND decision_notice_state IN ('pending', 'failed')
            AND decision_notice_alerted_at IS NULL
        `, [input.key, input.line, now, input.reviewId]),
        statement(db, `
          UPDATE trial_reviews
          SET decision_notice_alerted_at = ?
          WHERE id = ? AND status = 'decided' AND decision_notice_state IN ('pending', 'failed')
            AND decision_notice_alerted_at IS NULL
        `, [now, input.reviewId]),
      ]);

      return (results[1]?.meta.changes ?? 0) === 1;
    }),

    markDecisionOutcomeQueued: (actor, input) => tryD1("trial.markDecisionOutcomeQueued", async () => {
      const now = trialDeliveryTime(actor, input);

      const result = await statement(db, `
        UPDATE trial_reviews
        SET decision_outcome_state = 'done',
            updated_at = ?
        WHERE id = ? AND status = 'decided' AND decision_outcome_state = 'pending'
      `, [now, input.reviewId]).run();

      return result.meta.changes === 1;
    }),

    decideTrial: (actor, input) => tryD1("trial.decideTrial", async () => {
      assertTrialReview(actor, input.reviewId);

      if (reviewDecision(input.decision) === null) throw new TrialStoreRangeError({ message: "invalid trial decision" });

      const now = normalizeTrialTime(input.now);

      const action = await readAction(input.reference, input.reviewId);

      if (action === null || action.kind !== "trial-decision" || action.actor_id !== actor.member_id) return "not_authorized";

      if (action.decision !== input.decision) return "not_authorized";

      if (action.consumed_at !== null) return "already_decided";

      if (Date.parse(action.expires_at) <= Date.parse(now)) return "not_found";

      if (!await actorCanReview(db, actor.member_id, action.target_id)) return "not_authorized";

      const review = await statement(db, `
        SELECT member_id, status FROM trial_reviews WHERE id = ?
      `, [input.reviewId]).first<{ readonly member_id: string; readonly status: string }>();

      if (review === null) return "not_found";

      if (review.status !== "open") return "already_decided";

      const ownScore = await statement(db, `
        SELECT 1 AS present FROM trial_review_scores
        WHERE trial_review_id = ? AND officer_id = ?
      `, [input.reviewId, actor.member_id]).first<{ readonly present: number }>();

      if (ownScore === null) return "needs_review";

      if (!await canDecide(actor, review.member_id)) return "not_authorized";

      const results = await batch(db, [
        statement(db, `
          UPDATE trial_reviews
          SET status = 'decided', decision = ?, decided_by = ?, decided_at = ?,
              decision_action_reference = ?,
              extension_nights = CASE WHEN ? = 'extend' THEN 2 ELSE 0 END,
              decision_notice_state = CASE
                WHEN thread_id IS NOT NULL AND length(trim(thread_id)) > 0 THEN 'pending'
                ELSE NULL
              END,
              decision_notice_ref = NULL,
              decision_notice_attempts = 0,
              decision_notice_next_attempt_at = NULL,
              decision_notice_alerted_at = NULL,
              decision_outcome_state = 'pending',
              updated_at = ?
          WHERE id = ? AND status = 'open' AND member_id = ?
            AND EXISTS (
              SELECT 1 FROM members
              WHERE id = trial_reviews.member_id AND rank = 'trial' AND left_at IS NULL
            )
            AND EXISTS (
              SELECT 1 FROM review_command_actions
              WHERE reference = ? AND actor_id = ? AND kind = 'trial-decision'
                AND consumed_at IS NULL AND julianday(expires_at) > julianday(?)
            )
            AND EXISTS (
              SELECT 1 FROM members
              WHERE id = ? AND left_at IS NULL AND id <> trial_reviews.member_id
                AND (rank = 'gm' OR (rank = 'officer' AND json_valid(duties) = 1
                  AND EXISTS (SELECT 1 FROM json_each(duties) WHERE value = 'recruitment')))
            )
        `, [
          input.decision, actor.member_id, now, input.reference, input.decision, now,
          input.reviewId, review.member_id, input.reference, actor.member_id, now, actor.member_id,
        ]),
        statement(db, `
          INSERT INTO review_role_deliveries (trial_review_id, member_id, decision, state, next_attempt_at, stopped_at, stop_reason, alerted_at, updated_at)
          SELECT id, member_id, decision, 'pending', NULL, NULL, NULL, NULL, ?
          FROM trial_reviews
          WHERE id = ? AND decided_at = ? AND decided_by = ? AND decision IN ('raider', 'decline')
          ON CONFLICT(trial_review_id, member_id) DO UPDATE SET
            decision = excluded.decision, state = 'pending', attempts = 0,
            last_error = NULL, next_attempt_at = NULL, stopped_at = NULL, stop_reason = NULL,
            alerted_at = NULL, updated_at = excluded.updated_at
        `, [now, input.reviewId, now, actor.member_id]),
        statement(db, `
          UPDATE members
          SET rank = CASE WHEN ? = 'raider' THEN 'raider' ELSE 'member' END,
              rank_set_by = ?, rank_set_at = ?
          WHERE id = ? AND rank = 'trial' AND left_at IS NULL
            AND ? IN ('raider', 'decline')
            AND EXISTS (
              SELECT 1 FROM trial_reviews
              WHERE id = ? AND decided_at = ? AND decided_by = ?
            )
        `, [
          input.decision, actor.member_id, now, review.member_id, input.decision,
          input.reviewId, now, actor.member_id,
        ]),
        statement(db, `
          UPDATE review_command_actions
          SET consumed_at = ?
          WHERE reference = ? AND actor_id = ? AND kind = 'trial-decision' AND consumed_at IS NULL
            AND EXISTS (
              SELECT 1 FROM trial_reviews
              WHERE id = ? AND decided_at = ? AND decided_by = ?
            )
        `, [now, input.reference, actor.member_id, input.reviewId, now, actor.member_id]),
      ]);

      return (results[0]?.meta.changes ?? 0) === 1 ? "decided" : "not_trial";
    }),
  };
}

export class TrialStore extends Context.Service<TrialStore, TrialService>()("tiger/bot/TrialStore") {
  static layer(db: D1Database): Layer.Layer<TrialStore> {
    return Layer.succeed(TrialStore, TrialStore.of(createTrialService(db)));
  }
}
