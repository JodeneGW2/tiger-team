import { READ_ACTIVE_MEMBER_RANK_SQL } from "./raid-ranks.ts";
import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { D1Failed, tryD1 } from "./d1.ts";
import type { PostOnceFence } from "./post-once-store.ts";

export const channelPostFence = (id: number, attempt: number): PostOnceFence => ({
  existsSql: "SELECT 1 FROM channel_posts WHERE id = ? AND (status = 'posted' OR (status = 'pending' AND attempt = ?))",
  bindings: [id, attempt],
  errorMessage: "Channel post claim changed",
});

export class ChannelPostBatchRequired extends Data.TaggedError("ChannelPostBatchRequired")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export interface ActiveMemberRank {
  readonly id: string;
  readonly rank: string;
}

export interface StoredChannelPost {
  readonly id: number;
  readonly request_id: string;
  readonly requester_id: string;
  readonly target_channel_id: string;
  readonly target_audience: string | null;
  readonly content: string;
  readonly ping_everyone: number;
  readonly status: string;
  readonly preview_channel_id: string;
  readonly preview_message_id: string | null;
  readonly posted_message_id: string | null;
  readonly decided_by: string | null;
  readonly attempt: number;
  readonly claimed_at: string | null;
  readonly recovery_attempts: number;
  readonly recovery_reason: string | null;
}

export interface InsertChannelPostDraftInput {
  readonly requestId: string;
  readonly callId: string;
  readonly requesterId: string;
  readonly targetChannelId: string;
  readonly targetAudience: string;
  readonly content: string;
  readonly pingEveryone: 0 | 1;
  readonly previewChannelId: string;
  readonly createdAt: string;
}

export interface MarkUnknownWithAlertInput {
  readonly id: number;
  readonly attempt: number;
  readonly reason: string;
  readonly alertKey: string;
  readonly alertLine: string;
  readonly now: string;
}

export interface ClaimDraftForPostInput {
  readonly id: number;
  readonly actorId: string;
  readonly now: string;
  readonly attempt: number;
  readonly content: string;
}

const POST_COLUMNS = [
  "id",
  "request_id",
  "requester_id",
  "target_channel_id",
  "target_audience",
  "content",
  "ping_everyone",
  "status",
  "preview_channel_id",
  "preview_message_id",
  "posted_message_id",
  "decided_by",
  "attempt",
  "claimed_at",
  "recovery_attempts",
  "recovery_reason",
].join(", ");

const STALE_CLAIM_SQL = "julianday(COALESCE(claimed_at, decided_at)) <= julianday(?)";

const READ_BY_ID_SQL = `SELECT ${POST_COLUMNS} FROM channel_posts WHERE id = ?`;

const READ_BY_CALL_SQL = `SELECT ${POST_COLUMNS} FROM channel_posts WHERE request_id = ? AND call_id = ?`;

const INSERT_DRAFT_SQL = `INSERT OR IGNORE INTO channel_posts (request_id, call_id, requester_id, target_channel_id, target_audience, content, ping_everyone, preview_channel_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const SAVE_PREVIEW_MESSAGE_ID_SQL = "UPDATE channel_posts SET preview_message_id = ? WHERE id = ?";

const SET_RECOVERY_REASON_SQL = "UPDATE channel_posts SET recovery_reason = ? WHERE id = ? AND status = 'pending' AND attempt = ?";

const FINALIZE_POSTED_SQL = `
      UPDATE channel_posts
      SET status = 'posted',
          posted_message_id = ?,
          claimed_at = NULL,
          recovery_reason = NULL
      WHERE id = ?
        AND status IN ('pending', 'unknown')
        AND posted_message_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM channel_posts AS other
          WHERE other.posted_message_id = ? AND other.id <> ?
        )
    `;

const HAS_OTHER_RECEIPT_OWNER_SQL = "SELECT id FROM channel_posts WHERE posted_message_id = ? AND id <> ?";

const MARK_UNKNOWN_SQL = `
      UPDATE channel_posts
      SET status = 'unknown',
          claimed_at = NULL,
          recovery_reason = ?
      WHERE id = ? AND status = 'pending' AND attempt = ? AND posted_message_id IS NULL
    `;

const INSERT_UNKNOWN_ALERT_SQL = `
      INSERT INTO bot_log_events (key, line, created_at)
      SELECT ?, ?, ? FROM channel_posts WHERE id = ? AND status = 'unknown' AND attempt = ?
      ON CONFLICT(key) DO NOTHING
    `;

const REOPEN_DRAFT_SQL = `
      UPDATE channel_posts
      SET status = 'draft',
          decided_by = NULL,
          decided_at = NULL,
          claimed_at = NULL,
          recovery_attempts = 0,
          recovery_reason = NULL
      WHERE id = ? AND status = 'pending' AND attempt = ? AND posted_message_id IS NULL
    `;

const LIST_STALE_PENDING_SQL = `
    SELECT ${POST_COLUMNS}
    FROM channel_posts
    WHERE status = 'pending' AND ${STALE_CLAIM_SQL}
    ORDER BY id ASC
    LIMIT ?
  `;

const CLAIM_PENDING_RECOVERY_SQL = `
      UPDATE channel_posts
      SET attempt = attempt + 1,
          claimed_at = ?,
          recovery_attempts = recovery_attempts + 1
      WHERE id = ?
        AND status = 'pending'
        AND attempt = ?
        AND ${STALE_CLAIM_SQL}
    `;

const UPDATE_DRAFT_CONTENT_SQL = "UPDATE channel_posts SET content = ? WHERE id = ? AND status = 'draft' AND content = ?";

const DISCARD_DRAFT_SQL = "UPDATE channel_posts SET status = 'discarded', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'draft'";

const CLAIM_DRAFT_FOR_POST_SQL = `
      UPDATE channel_posts
      SET status = 'pending',
          decided_by = ?,
          decided_at = ?,
          claimed_at = ?,
          attempt = attempt + 1,
          recovery_attempts = 0,
          recovery_reason = NULL
      WHERE id = ? AND status = 'draft' AND attempt = ? AND content = ?
    `;

export class ChannelPostStore extends Context.Service<ChannelPostStore, {
  readonly readActiveMemberRanks: (ids: readonly string[]) => Effect.Effect<readonly ActiveMemberRank[], D1Failed>;
  readonly readActiveMemberRank: (memberId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readById: (id: number) => Effect.Effect<StoredChannelPost | null, D1Failed>;
  readonly readByCall: (requestId: string, callId: string) => Effect.Effect<StoredChannelPost | null, D1Failed>;
  readonly insertDraft: (input: InsertChannelPostDraftInput) => Effect.Effect<void, D1Failed>;
  readonly savePreviewMessageId: (id: number, messageId: string) => Effect.Effect<void, D1Failed>;
  readonly setRecoveryReason: (id: number, attempt: number, reason: string) => Effect.Effect<boolean, D1Failed>;
  readonly finalizePosted: (id: number, messageId: string) => Effect.Effect<boolean, D1Failed>;
  readonly hasOtherReceiptOwner: (messageId: string, id: number) => Effect.Effect<boolean, D1Failed>;
  readonly markUnknownWithAlert: (input: MarkUnknownWithAlertInput) => Effect.Effect<boolean, D1Failed>;
  readonly reopenDraft: (id: number, attempt: number) => Effect.Effect<boolean, D1Failed>;
  readonly listStalePending: (cutoff: string, limit: number) => Effect.Effect<readonly StoredChannelPost[], D1Failed>;
  readonly claimPendingRecovery: (id: number, attempt: number, now: string, cutoff: string) => Effect.Effect<boolean, D1Failed>;
  readonly updateDraftContent: (id: number, originalContent: string, replacement: string) => Effect.Effect<boolean, D1Failed>;
  readonly discardDraft: (id: number, actorId: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly claimDraftForPost: (input: ClaimDraftForPostInput) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/ChannelPostStore") {
  static layer(db: D1Database): Layer.Layer<ChannelPostStore> {
    return Layer.succeed(ChannelPostStore, ChannelPostStore.of({
      readActiveMemberRanks: ids => tryD1("channel-post.readActiveMemberRanks", async () => {
        const placeholders = ids.map(() => "?").join(", ");

        return (await db.prepare(`SELECT id, rank FROM members WHERE left_at IS NULL AND id IN (${placeholders})`).bind(...ids).all<ActiveMemberRank>()).results;
      }),

      readActiveMemberRank: memberId => tryD1("channel-post.readActiveMemberRank", async () =>
        (await db.prepare(READ_ACTIVE_MEMBER_RANK_SQL).bind(memberId).first<{ readonly rank: string }>())?.rank ?? null),

      readById: id => tryD1("channel-post.readById", () =>
        db.prepare(READ_BY_ID_SQL).bind(id).first<StoredChannelPost>()),

      readByCall: (requestId, callId) => tryD1("channel-post.readByCall", () =>
        db.prepare(READ_BY_CALL_SQL).bind(requestId, callId).first<StoredChannelPost>()),

      insertDraft: input => Effect.asVoid(tryD1("channel-post.insertDraft", () =>
        db.prepare(INSERT_DRAFT_SQL)
          .bind(input.requestId, input.callId, input.requesterId, input.targetChannelId, input.targetAudience, input.content, input.pingEveryone, input.previewChannelId, input.createdAt)
          .run())),

      savePreviewMessageId: (id, messageId) => Effect.asVoid(tryD1("channel-post.savePreviewMessageId", () =>
        db.prepare(SAVE_PREVIEW_MESSAGE_ID_SQL).bind(messageId, id).run())),

      setRecoveryReason: (id, attempt, reason) => tryD1("channel-post.setRecoveryReason", async () =>
        (await db.prepare(SET_RECOVERY_REASON_SQL).bind(reason, id, attempt).run()).meta.changes === 1),

      finalizePosted: (id, messageId) => tryD1("channel-post.finalizePosted", async () =>
        (await db.prepare(FINALIZE_POSTED_SQL).bind(messageId, id, messageId, id).run()).meta.changes === 1),

      hasOtherReceiptOwner: (messageId, id) => tryD1("channel-post.hasOtherReceiptOwner", async () =>
        await db.prepare(HAS_OTHER_RECEIPT_OWNER_SQL).bind(messageId, id).first() !== null),

      markUnknownWithAlert: input => {
        if (!db.batch) {
          return Effect.fail(new D1Failed({
            operation: "channel-post.markUnknownWithAlert",
            cause: new ChannelPostBatchRequired({
              operation: "channel-post.markUnknownWithAlert",
              reason: "Channel post recovery requires D1 batch",
            }),
          }));
        }

        const runBatch = db.batch.bind(db);

        return tryD1("channel-post.markUnknownWithAlert", async () => {
          const update = db.prepare(MARK_UNKNOWN_SQL).bind(input.reason, input.id, input.attempt);
          const alert = db.prepare(INSERT_UNKNOWN_ALERT_SQL).bind(input.alertKey, input.alertLine, input.now, input.id, input.attempt);
          const [updated] = await runBatch([update, alert]);

          return updated?.meta.changes === 1;
        });
      },

      reopenDraft: (id, attempt) => tryD1("channel-post.reopenDraft", async () =>
        (await db.prepare(REOPEN_DRAFT_SQL).bind(id, attempt).run()).meta.changes === 1),

      listStalePending: (cutoff, limit) => tryD1("channel-post.listStalePending", async () =>
        (await db.prepare(LIST_STALE_PENDING_SQL).bind(cutoff, limit).all<StoredChannelPost>()).results),

      claimPendingRecovery: (id, attempt, now, cutoff) => tryD1("channel-post.claimPendingRecovery", async () =>
        (await db.prepare(CLAIM_PENDING_RECOVERY_SQL).bind(now, id, attempt, cutoff).run()).meta.changes === 1),

      updateDraftContent: (id, originalContent, replacement) => tryD1("channel-post.updateDraftContent", async () =>
        (await db.prepare(UPDATE_DRAFT_CONTENT_SQL).bind(replacement, id, originalContent).run()).meta.changes === 1),

      discardDraft: (id, actorId, now) => tryD1("channel-post.discardDraft", async () =>
        (await db.prepare(DISCARD_DRAFT_SQL).bind(actorId, now, id).run()).meta.changes === 1),

      claimDraftForPost: input => tryD1("channel-post.claimDraftForPost", async () =>
        (await db.prepare(CLAIM_DRAFT_FOR_POST_SQL)
          .bind(input.actorId, input.now, input.now, input.id, input.attempt, input.content)
          .run()).meta.changes === 1),
    }));
  }
}