import type { D1Database, D1Value } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface RawPrepDraftRow {
  readonly id: string;
  readonly raid_id: number;
  readonly actor_id: string;
  readonly status: "pending" | "ready" | "publishing" | "approved" | "discarded" | "failed";
  readonly body: string | null;
  readonly boss_plans: string;
  readonly assigned_member_ids: string;
  readonly message_id: string | null;
  readonly revision: number;
  readonly approved_by: string | null;
  readonly approval_revision: number | null;
  readonly approval_attempt: number;
  readonly approval_retries: number;
  readonly approval_claimed_at: string | null;
  readonly updated_at: string;
}

export interface ApprovedPrepRaidRow {
  readonly id: number;
  readonly instance: string;
  readonly title: string;
  readonly starts_at: string;
}

export interface PrepRaidHeaderRow {
  readonly title: string;
  readonly starts_at: string;
}

export interface PrepRaidWindowRow {
  readonly starts_at: string;
  readonly ends_at: string;
}

export interface PrepClaimIdentity {
  readonly id: string;
  readonly raidId: number;
  readonly revision: number;
  readonly approvedBy: string;
  readonly attempt: number;
}

export interface ActivePrepClaimRow {
  readonly assigned_member_ids: string;
  readonly boss_plans: string;
  readonly actor_ok: number;
  readonly raid_ok: number;
}

const DRAFT_COLUMNS = `
  id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids,
  message_id, revision, approved_by, approval_revision, approval_attempt,
  approval_retries, approval_claimed_at, updated_at
`;

const deciderSql = (memberIdExpr: string): string => `
    EXISTS (
      SELECT 1 FROM members
      WHERE id = ${memberIdExpr}
        AND left_at IS NULL
        AND (
          rank = 'gm'
          OR (
            rank = 'officer'
            AND json_valid(duties) = 1
            AND json_type(duties) = 'array'
            AND EXISTS (SELECT 1 FROM json_each(duties) WHERE type = 'text' AND value = 'raid_lead')
            AND NOT EXISTS (SELECT 1 FROM json_each(duties) WHERE type <> 'text')
          )
        )
    )
  `;

const DECIDER_SQL = deciderSql("?");

const STALE_CLAIM_SQL = "julianday(COALESCE(approval_claimed_at, updated_at)) <= julianday(?)";

function makeApprovalService(db: D1Database) {
  return {
    canDecide: (actorId: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("approval.canDecide", async () => {
        const row = await db.prepare(`SELECT ${DECIDER_SQL} AS allowed`).bind(actorId).first<{ readonly allowed: number }>();

        return row?.allowed === 1;
      }),

    readDraft: (id: string): Effect.Effect<RawPrepDraftRow | null, D1Failed> =>
      tryD1("approval.readDraft", () =>
        db.prepare(`SELECT ${DRAFT_COLUMNS} FROM prep_ai_drafts WHERE id = ?`).bind(id).first<RawPrepDraftRow>(),
      ),

    readActiveRaid: (raidId: number): Effect.Effect<ApprovedPrepRaidRow | null, D1Failed> =>
      tryD1("approval.readActiveRaid", () =>
        db.prepare("SELECT id, instance, title, starts_at FROM raids WHERE id = ? AND status <> 'cancelled'").bind(raidId).first<ApprovedPrepRaidRow>(),
      ),

    readRaidHeader: (raidId: number): Effect.Effect<PrepRaidHeaderRow | null, D1Failed> =>
      tryD1("approval.readRaidHeader", () =>
        db.prepare("SELECT title, starts_at FROM raids WHERE id = ?").bind(raidId).first<PrepRaidHeaderRow>(),
      ),

    readRaidWindow: (raidId: number): Effect.Effect<PrepRaidWindowRow | null, D1Failed> =>
      tryD1("approval.readRaidWindow", () =>
        db.prepare("SELECT starts_at, ends_at FROM raids WHERE id = ? AND status <> 'cancelled'").bind(raidId).first<PrepRaidWindowRow>(),
      ),

    hasOtherPublishingDraft: (raidId: number, excludeDraftId: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("approval.hasOtherPublishingDraft", async () => {
        const row = await db.prepare("SELECT 1 AS ok FROM prep_ai_drafts WHERE raid_id = ? AND id <> ? AND status = 'publishing' LIMIT 1")
          .bind(raidId, excludeDraftId).first<{ readonly ok: number }>();

        return row !== null;
      }),

    listActiveSignupMemberIds: (raidId: number): Effect.Effect<readonly string[], D1Failed> =>
      tryD1("approval.listActiveSignupMemberIds", async () => {
        const rows = await db.prepare("SELECT s.member_id FROM signups AS s JOIN members AS m ON m.id = s.member_id AND m.left_at IS NULL WHERE s.raid_id = ? AND s.state IN ('in', 'late')")
          .bind(raidId).all<{ readonly member_id: string }>();

        return rows.results.map(row => row.member_id);
      }),

    listConfirmedMainMemberIds: (proposalId: string): Effect.Effect<readonly string[], D1Failed> =>
      tryD1("approval.listConfirmedMainMemberIds", async () => {
        const rows = await db.prepare("SELECT p.member_id FROM raid_roster_proposal_members AS p JOIN members AS m ON m.id = p.member_id AND m.left_at IS NULL WHERE p.proposal_id = ? AND p.seat_kind = 'main'")
          .bind(proposalId).all<{ readonly member_id: string }>();

        return rows.results.map(row => row.member_id);
      }),

    listAbsentMemberIds: (fromDate: string, toDate: string): Effect.Effect<readonly string[], D1Failed> =>
      tryD1("approval.listAbsentMemberIds", async () => {
        const rows = await db.prepare("SELECT member_id FROM absences WHERE from_date <= ? AND to_date >= ?")
          .bind(toDate, fromDate).all<{ readonly member_id: string }>();

        return rows.results.map(row => row.member_id);
      }),

    readActiveClaim: (claim: PrepClaimIdentity, allowNewer: boolean): Effect.Effect<ActivePrepClaimRow | null, D1Failed> =>
      tryD1("approval.readActiveClaim", () => {
        const attemptSql = allowNewer
          ? "((approval_attempt = ? AND approved_by = ?) OR (approval_attempt > ? AND approved_by IS NOT NULL))"
          : "approval_attempt = ? AND approved_by = ?";

        const binds: D1Value[] = [
          claim.id,
          claim.raidId,
          claim.revision,
          claim.revision,
          claim.attempt,
          claim.approvedBy,
        ];

        if (allowNewer) binds.push(claim.attempt);

        return db.prepare(`
          SELECT assigned_member_ids,
                 boss_plans,
                 ${deciderSql("prep_ai_drafts.approved_by")} AS actor_ok,
                 EXISTS (SELECT 1 FROM raids WHERE id = prep_ai_drafts.raid_id AND status <> 'cancelled') AS raid_ok
          FROM prep_ai_drafts
          WHERE id = ?
            AND raid_id = ?
            AND status = 'publishing'
            AND body IS NOT NULL
            AND approval_revision = ?
            AND revision = ?
            AND ${attemptSql}
        `).bind(...binds).first<ActivePrepClaimRow>();
      }),

    finalizeApproved: (claim: PrepClaimIdentity, now: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("approval.finalizeApproved", async () => {
        const result = await db.prepare(`
          UPDATE prep_ai_drafts
          SET status = 'approved',
              approval_claimed_at = NULL,
              updated_at = ?
          WHERE id = ?
            AND raid_id = ?
            AND status = 'publishing'
            AND approved_by = ?
            AND approval_revision = ?
            AND revision = ?
            AND approval_attempt = ?
        `).bind(now, claim.id, claim.raidId, claim.approvedBy, claim.revision, claim.revision, claim.attempt).run();

        return result.meta.changes === 1;
      }),

    releaseClaimToReady: (claim: Pick<PrepClaimIdentity, "id" | "raidId" | "attempt">, now: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("approval.releaseClaimToReady", async () => {
        const result = await db.prepare(`
          UPDATE prep_ai_drafts
          SET status = 'ready',
              approved_by = NULL,
              approval_revision = NULL,
              approval_retries = 0,
              approval_claimed_at = NULL,
              updated_at = ?
          WHERE id = ?
            AND raid_id = ?
            AND status = 'publishing'
            AND approval_attempt = ?
        `).bind(now, claim.id, claim.raidId, claim.attempt).run();

        return result.meta.changes === 1;
      }),

    claimInteractiveApproval: (input: {
      readonly id: string;
      readonly raidId: number;
      readonly revision: number;
      readonly approvalAttempt: number;
      readonly actorId: string;
      readonly now: string;
      readonly cutoff: string;
    }): Effect.Effect<RawPrepDraftRow | null, D1Failed> =>
      tryD1("approval.claimInteractiveApproval", () =>
        db.prepare(`
          UPDATE prep_ai_drafts
          SET status = 'publishing',
              approved_by = ?,
              approval_revision = revision,
              approval_attempt = approval_attempt + 1,
              approval_retries = 0,
              approval_claimed_at = ?,
              updated_at = ?
          WHERE id = ?
            AND raid_id = ?
            AND revision = ?
            AND body IS NOT NULL
            AND (
              status = 'ready'
              OR (status = 'publishing' AND approval_attempt = ? AND ${STALE_CLAIM_SQL})
            )
            AND NOT EXISTS (
              SELECT 1 FROM prep_ai_drafts AS other
              WHERE other.raid_id = prep_ai_drafts.raid_id
                AND other.id <> prep_ai_drafts.id
                AND other.status = 'publishing'
            )
            AND ${DECIDER_SQL}
            AND EXISTS (SELECT 1 FROM raids WHERE id = prep_ai_drafts.raid_id AND status <> 'cancelled')
          RETURNING ${DRAFT_COLUMNS}
        `).bind(
          input.actorId,
          input.now,
          input.now,
          input.id,
          input.raidId,
          input.revision,
          input.approvalAttempt,
          input.cutoff,
          input.actorId,
        ).first<RawPrepDraftRow>(),
      ),

    reclaimStaleApproval: (input: {
      readonly id: string;
      readonly approvalAttempt: number;
      readonly approvedBy: string;
      readonly now: string;
      readonly cutoff: string;
    }): Effect.Effect<RawPrepDraftRow | null, D1Failed> =>
      tryD1("approval.reclaimStaleApproval", () =>
        db.prepare(`
          UPDATE prep_ai_drafts
          SET approval_attempt = approval_attempt + 1,
              approval_retries = approval_retries + 1,
              approval_claimed_at = ?,
              updated_at = ?
          WHERE id = ?
            AND status = 'publishing'
            AND approval_attempt = ?
            AND approved_by = ?
            AND approval_revision = revision
            AND body IS NOT NULL
            AND ${STALE_CLAIM_SQL}
          RETURNING ${DRAFT_COLUMNS}
        `).bind(
          input.now,
          input.now,
          input.id,
          input.approvalAttempt,
          input.approvedBy,
          input.cutoff,
        ).first<RawPrepDraftRow>(),
      ),

    settleMalformedPublishingDraft: (input: {
      readonly id: string;
      readonly approvalAttempt: number;
      readonly nextStatus: "failed" | "ready";
      readonly now: string;
      readonly cutoff: string;
    }): Effect.Effect<boolean, D1Failed> =>
      tryD1("approval.settleMalformedPublishingDraft", async () => {
        const result = await db.prepare(`
          UPDATE prep_ai_drafts
          SET status = ?,
              approved_by = NULL,
              approval_revision = NULL,
              approval_retries = 0,
              approval_claimed_at = NULL,
              approval_attempt = approval_attempt + 1,
              updated_at = ?
          WHERE id = ?
            AND status = 'publishing'
            AND approval_attempt = ?
            AND ${STALE_CLAIM_SQL}
        `).bind(input.nextStatus, input.now, input.id, input.approvalAttempt, input.cutoff).run();

        return result.meta.changes === 1;
      }),

    saveDraftEdit: (input: {
      readonly id: string;
      readonly revision: number;
      readonly actorId: string;
      readonly body: string;
      readonly bossPlans: string;
      readonly assignedMemberIds: string;
      readonly now: string;
    }): Effect.Effect<boolean, D1Failed> =>
      tryD1("approval.saveDraftEdit", async () => {
        const saved = await db.prepare(`
          UPDATE prep_ai_drafts
          SET body = ?, revision = revision + 1, updated_at = ?, boss_plans = ?, assigned_member_ids = ?
          WHERE id = ? AND status = 'ready' AND revision = ? AND ${DECIDER_SQL}
        `).bind(input.body, input.now, input.bossPlans, input.assignedMemberIds, input.id, input.revision, input.actorId).run();

        return saved.meta.changes === 1;
      }),

    isDraftReadyAtRevision: (id: string, revision: number): Effect.Effect<boolean, D1Failed> =>
      tryD1("approval.isDraftReadyAtRevision", async () => {
        const row = await db.prepare("SELECT 1 AS ok FROM prep_ai_drafts WHERE id = ? AND status = 'ready' AND revision = ?")
          .bind(id, revision).first<{ readonly ok: number }>();

        return row !== null;
      }),

    discardDraft: (input: {
      readonly id: string;
      readonly revision: number;
      readonly actorId: string;
      readonly now: string;
    }): Effect.Effect<boolean, D1Failed> =>
      tryD1("approval.discardDraft", async () => {
        const result = await db.prepare(`
          UPDATE prep_ai_drafts
          SET status = 'discarded', updated_at = ?
          WHERE id = ? AND status = 'ready' AND revision = ? AND ${DECIDER_SQL}
        `).bind(input.now, input.id, input.revision, input.actorId).run();

        return result.meta.changes === 1;
      }),

    listStalePublishingDrafts: (cutoff: string, limit: number): Effect.Effect<readonly RawPrepDraftRow[], D1Failed> =>
      tryD1("approval.listStalePublishingDrafts", async () => {
        const rows = await db.prepare(`
          SELECT ${DRAFT_COLUMNS}
          FROM prep_ai_drafts
          WHERE status = 'publishing' AND ${STALE_CLAIM_SQL}
          ORDER BY COALESCE(approval_claimed_at, updated_at) ASC, id ASC
          LIMIT ?
        `).bind(cutoff, limit).all<RawPrepDraftRow>();

        return rows.results;
      }),
  };
}

export class ApprovalStore extends Context.Service<ApprovalStore, ReturnType<typeof makeApprovalService>>()("tiger/bot/ApprovalStore") {
  static layer(db: D1Database): Layer.Layer<ApprovalStore> {
    return Layer.succeed(ApprovalStore, ApprovalStore.of(makeApprovalService(db)));
  }
}
