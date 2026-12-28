import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { tryD1, type D1Failed } from "./d1.ts";
import { RAID_RANK_SQL } from "./raid-ranks.ts";
import { latestConfirmedProposalIdSql } from "./raid-store.ts";

export const SIGNUP_CHARACTER_JOIN = "LEFT JOIN characters AS c ON c.member_id = s.member_id AND (c.id = s.character_id OR (s.character_id IS NULL AND c.is_main = 1 AND c.archived_at IS NULL))";

export const CHARACTER_NAME = "c.first_name || ' ' || c.last_name";

export interface CreatePendingPlanDraft {
  readonly id: string;
  readonly raidId: number;
  readonly actorId: string;
  readonly now: string;
}

export interface PrepRosterMember {
  readonly member_id: string;
  readonly display_name: string;
  readonly character_name: string | null;
  readonly class: string | null;
  readonly spec: string | null;
  readonly role: string | null;
}

export interface PrepDraftRaidRow {
  readonly id: number;
  readonly instance: string;
  readonly title: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly status: string;
}

export interface PrepDraftAbsenceRow {
  readonly member_id: string;
  readonly from_date: string;
  readonly to_date: string;
}

export interface PrepDraftKnowledgeDocRow {
  readonly title: string;
  readonly source: string;
  readonly body_r2_key: string;
}

export interface MarkPrepDraftReadyInput {
  readonly id: string;
  readonly body: string;
  readonly bossPlansJson: string;
  readonly assignedMemberIdsJson: string;
  readonly removedJson: string;
  readonly messageId: string;
  readonly now: string;
  readonly workflowId: string;
}

export interface PrepDraftStartRow {
  readonly id: string;
  readonly raid_id: number;
  readonly actor_id: string;
  readonly status: string;
  readonly created_at: string;
}

export interface StalledPrepDraftRow {
  readonly id: string;
  readonly raid_id: number;
  readonly actor_id: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly workflow_id: string | null;
  readonly restarts: number;
}

export interface ClaimStalledPrepDraftInput {
  readonly id: string;
  readonly workflowId: string;
  readonly expectedUpdatedAt: string;
  readonly now: string;
}

const READ_STATUS_SQL = "SELECT status FROM prep_ai_drafts WHERE id = ?";

const INSERT_PENDING_SQL = "INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)";

const READ_ACTIVE_RAID_ID_SQL = "SELECT id FROM raids WHERE id = ? AND status <> 'cancelled'";

const READ_CONFIRMED_PROPOSAL_SQL = latestConfirmedProposalIdSql("?");

const READ_SIGNUP_ROSTER_SQL = `SELECT m.id AS member_id, m.display_name, ${CHARACTER_NAME} AS character_name, c.class, c.spec, c.role
      FROM signups AS s JOIN members AS m ON m.id = s.member_id AND m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL})
      ${SIGNUP_CHARACTER_JOIN}
      WHERE s.raid_id = ? AND s.state IN ('in', 'late') ORDER BY m.display_name`;

const READ_PROPOSAL_ROSTER_SQL = `SELECT m.id AS member_id, m.display_name, ${CHARACTER_NAME} AS character_name, c.class, c.spec, p.role
      FROM raid_roster_proposal_members AS p JOIN members AS m ON m.id = p.member_id AND m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL})
      LEFT JOIN characters AS c ON c.id = p.character_id AND c.member_id = p.member_id
      WHERE p.proposal_id = ? AND p.seat_kind = 'main' ORDER BY p.seat_order`;

const READ_ACTIVE_RAID_SQL = "SELECT id, instance, title, starts_at, ends_at, status FROM raids WHERE id = ? AND status <> 'cancelled'";

const LIST_RAID_BOSSES_SQL = "SELECT boss FROM raid_bosses WHERE raid_id = ? ORDER BY position, boss";

const LIST_ABSENCES_SQL = "SELECT member_id, from_date, to_date FROM absences WHERE from_date <= ? AND to_date >= ?";

const LIST_KNOWLEDGE_DOCS_SQL = "SELECT title, source, body_r2_key FROM kb_docs ORDER BY title LIMIT 12";

const PENDING_RUN_SQL = "id = ? AND status = 'pending' AND COALESCE(workflow_id, 'prep-' || id) = ?";

const MARK_FAILED_SQL = `UPDATE prep_ai_drafts SET status = 'failed', message_id = ?, updated_at = ? WHERE ${PENDING_RUN_SQL}`;

const MARK_READY_SQL = `UPDATE prep_ai_drafts SET status = 'ready', body = ?, boss_plans = ?, assigned_member_ids = ?, removed = ?, message_id = ?, updated_at = ? WHERE ${PENDING_RUN_SQL}`;

const OWNS_PENDING_RUN_SQL = `SELECT 1 AS ok FROM prep_ai_drafts WHERE ${PENDING_RUN_SQL}`;

const READ_FOR_START_SQL = "SELECT id, raid_id, actor_id, status, created_at FROM prep_ai_drafts WHERE id = ?";

const RECORD_WORKFLOW_ID_SQL = "UPDATE prep_ai_drafts SET workflow_id = ? WHERE id = ? AND workflow_id IS NULL";

const FAIL_STALE_PENDING_SQL = "UPDATE prep_ai_drafts SET status = 'failed', updated_at = ? WHERE status = 'pending' AND created_at < ?";

const LIST_STALLED_PENDING_SQL = `
    SELECT id, raid_id, actor_id, created_at, updated_at, workflow_id, restarts
    FROM prep_ai_drafts
    WHERE status = 'pending'
      AND updated_at < ?
      AND created_at > ?
      AND restarts < ?
    ORDER BY created_at
  `;

const CLAIM_STALLED_RESTART_SQL = `
      UPDATE prep_ai_drafts SET updated_at = ?, workflow_id = ?, restarts = restarts + 1
      WHERE id = ? AND status = 'pending' AND updated_at = ?
    `;

export class PrepDraftStore extends Context.Service<PrepDraftStore, {
  readonly readStatus: (id: string) => Effect.Effect<string | null, D1Failed>;
  readonly createPending: (input: CreatePendingPlanDraft) => Effect.Effect<void, D1Failed>;
  readonly readActiveRaidId: (raidId: number) => Effect.Effect<number | null, D1Failed>;
  readonly readPrepRoster: (raidId: number) => Effect.Effect<readonly PrepRosterMember[], D1Failed>;
  readonly readActiveRaid: (raidId: number) => Effect.Effect<PrepDraftRaidRow | null, D1Failed>;
  readonly listRaidBosses: (raidId: number) => Effect.Effect<readonly string[], D1Failed>;
  readonly listAbsences: (to: string, from: string) => Effect.Effect<readonly PrepDraftAbsenceRow[], D1Failed>;
  readonly listKnowledgeDocSources: () => Effect.Effect<readonly PrepDraftKnowledgeDocRow[], D1Failed>;
  readonly ownsPendingRun: (id: string, workflowId: string) => Effect.Effect<boolean, D1Failed>;
  readonly markFailed: (id: string, messageId: string, now: string, workflowId: string) => Effect.Effect<boolean, D1Failed>;
  readonly markReady: (input: MarkPrepDraftReadyInput) => Effect.Effect<boolean, D1Failed>;
  readonly readForStart: (id: string) => Effect.Effect<PrepDraftStartRow | null, D1Failed>;
  readonly recordWorkflowId: (id: string, workflowId: string) => Effect.Effect<void, D1Failed>;
  readonly failStalePending: (now: string, staleBefore: string) => Effect.Effect<void, D1Failed>;
  readonly listStalledPending: (stalledBefore: string, closeCutoff: string, restartLimit: number) => Effect.Effect<readonly StalledPrepDraftRow[], D1Failed>;
  readonly claimStalledRestart: (input: ClaimStalledPrepDraftInput) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/PrepDraftStore") {
  static layer(db: D1Database): Layer.Layer<PrepDraftStore> {
    return Layer.succeed(PrepDraftStore, PrepDraftStore.of({
      readStatus: id => tryD1("prep-draft.readStatus", async () => (
        (await db.prepare(READ_STATUS_SQL).bind(id).first<{ readonly status: string }>())?.status ?? null
      )),
      createPending: input => Effect.asVoid(tryD1("prep-draft.createPending", () => (
        db.prepare(INSERT_PENDING_SQL).bind(input.id, input.raidId, input.actorId, input.now, input.now).run()
      ))),
      readActiveRaidId: raidId => tryD1("prep-draft.readActiveRaidId", async () => (
        (await db.prepare(READ_ACTIVE_RAID_ID_SQL).bind(raidId).first<{ readonly id: number }>())?.id ?? null
      )),
      readPrepRoster: raidId => tryD1("prep-draft.readPrepRoster", async () => {
        const confirmed = await db.prepare(READ_CONFIRMED_PROPOSAL_SQL).bind(raidId).first<{ readonly id: string }>();

        const rows = confirmed === null
          ? await db.prepare(READ_SIGNUP_ROSTER_SQL).bind(raidId).all<PrepRosterMember>()
          : await db.prepare(READ_PROPOSAL_ROSTER_SQL).bind(confirmed.id).all<PrepRosterMember>();

        return rows.results;
      }),
      readActiveRaid: raidId => tryD1("prep-draft.readActiveRaid", () => (
        db.prepare(READ_ACTIVE_RAID_SQL).bind(raidId).first<PrepDraftRaidRow>()
      )),
      listRaidBosses: raidId => tryD1("prep-draft.listRaidBosses", async () => (
        (await db.prepare(LIST_RAID_BOSSES_SQL).bind(raidId).all<{ readonly boss: string }>()).results.map(row => row.boss)
      )),
      listAbsences: (to, from) => tryD1("prep-draft.listAbsences", async () => (
        (await db.prepare(LIST_ABSENCES_SQL).bind(to, from).all<PrepDraftAbsenceRow>()).results
      )),
      listKnowledgeDocSources: () => tryD1("prep-draft.listKnowledgeDocSources", async () => (
        (await db.prepare(LIST_KNOWLEDGE_DOCS_SQL).all<PrepDraftKnowledgeDocRow>()).results
      )),
      ownsPendingRun: (id, workflowId) => tryD1("prep-draft.ownsPendingRun", async () => (
        await db.prepare(OWNS_PENDING_RUN_SQL).bind(id, workflowId).first() !== null
      )),
      markFailed: (id, messageId, now, workflowId) => tryD1("prep-draft.markFailed", async () => (
        (await db.prepare(MARK_FAILED_SQL).bind(messageId, now, id, workflowId).run()).meta.changes === 1
      )),
      markReady: input => tryD1("prep-draft.markReady", async () => (
        (await db.prepare(MARK_READY_SQL).bind(
          input.body,
          input.bossPlansJson,
          input.assignedMemberIdsJson,
          input.removedJson,
          input.messageId,
          input.now,
          input.id,
          input.workflowId,
        ).run()).meta.changes === 1
      )),
      readForStart: id => tryD1("prep-draft.readForStart", () => (
        db.prepare(READ_FOR_START_SQL).bind(id).first<PrepDraftStartRow>()
      )),
      recordWorkflowId: (id, workflowId) => Effect.asVoid(tryD1("prep-draft.recordWorkflowId", () => (
        db.prepare(RECORD_WORKFLOW_ID_SQL).bind(workflowId, id).run()
      ))),
      failStalePending: (now, staleBefore) => Effect.asVoid(tryD1("prep-draft.failStalePending", () => (
        db.prepare(FAIL_STALE_PENDING_SQL).bind(now, staleBefore).run()
      ))),
      listStalledPending: (stalledBefore, closeCutoff, restartLimit) => tryD1("prep-draft.listStalledPending", async () => (
        (await db.prepare(LIST_STALLED_PENDING_SQL).bind(stalledBefore, closeCutoff, restartLimit).all<StalledPrepDraftRow>()).results
      )),
      claimStalledRestart: input => tryD1("prep-draft.claimStalledRestart", async () => (
        (await db.prepare(CLAIM_STALLED_RESTART_SQL).bind(input.now, input.workflowId, input.id, input.expectedUpdatedAt).run()).meta.changes === 1
      )),
    }));
  }
}
