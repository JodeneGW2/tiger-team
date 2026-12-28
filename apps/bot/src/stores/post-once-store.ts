import type { D1Database, D1Value } from "@tiger/core/d1-types";
import type { PostOnceScanProgress } from "@tiger/core/discord";
import type { PostOnceAttempt, PostOnceAttemptOrigin } from "@tiger/core/lifecycle/post-once";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface PostOnceFence {
  readonly existsSql: string;
  readonly bindings: readonly D1Value[];
  readonly errorMessage: string;
}

type WriteFence = Pick<PostOnceFence, "existsSql" | "bindings">;

const UNFENCED = { existsSql: "SELECT 1", bindings: [] };

interface AttemptRecord {
  readonly head_before_post: string | null;
  readonly scan_after: string | null;
  readonly scan_match_id: string | null;
  readonly origin: "attempt" | "legacy";
}

function attemptFromRecord(row: AttemptRecord): PostOnceAttempt {
  return row.origin === "legacy"
    ? { headBeforePost: row.head_before_post, scanAfter: row.scan_after, scanMatchId: row.scan_match_id, origin: "legacy" }
    : { headBeforePost: row.head_before_post, scanAfter: row.scan_after, scanMatchId: row.scan_match_id };
}

const HAS_ATTEMPT_ANY_SQL = "SELECT 1 FROM post_once_attempts WHERE job_key = ? LIMIT 1";

const HAS_ATTEMPT_CHANNEL_SQL = "SELECT 1 FROM post_once_attempts WHERE job_key = ? AND channel_id IN (?, '*') LIMIT 1";

const ATTEMPT_ORIGIN_SQL = "SELECT origin FROM post_once_attempts WHERE job_key = ? ORDER BY CASE WHEN origin = 'legacy' THEN 0 ELSE 1 END LIMIT 1";

const CLEAR_WILDCARD_ATTEMPT_SQL = "DELETE FROM post_once_attempts WHERE job_key = ? AND channel_id = '*'";

const READ_ATTEMPT_SQL = `SELECT head_before_post, scan_after, scan_match_id, origin
         FROM post_once_attempts
         WHERE job_key = ? AND channel_id IN (?, '*')
         ORDER BY CASE WHEN channel_id = ? THEN 0 ELSE 1 END
         LIMIT 1`;

const LEGACY_GUARD_SQL = " AND EXISTS (SELECT 1 FROM post_once_attempts WHERE job_key = ? AND channel_id = '*' AND origin = 'legacy')";

const READ_RECEIPT_SQL = "SELECT result_ref FROM post_once_receipts WHERE job_key = ?";

const RECORD_RECEIPT_SQL = "INSERT OR IGNORE INTO post_once_receipts (job_key, result_ref, updated_at) VALUES (?, ?, ?)";

export class PostOnceStore extends Context.Service<PostOnceStore, {
  readonly hasAttempt: (jobKey: string, channelId?: string) => Effect.Effect<boolean, D1Failed>;
  readonly attemptOrigin: (jobKey: string) => Effect.Effect<PostOnceAttemptOrigin | null, D1Failed>;
  readonly clearAttempts: (jobKey: string, fence?: WriteFence) => Effect.Effect<void, D1Failed>;
  readonly clearWildcardAttempt: (jobKey: string) => Effect.Effect<void, D1Failed>;
  readonly readAttempt: (jobKey: string, channelId: string) => Effect.Effect<PostOnceAttempt | null, D1Failed>;
  readonly beginAttempt: (jobKey: string, channelId: string, headBeforePost: string | null, now: string, fence?: WriteFence) => Effect.Effect<boolean, D1Failed>;
  readonly updateAttempt: (jobKey: string, channelId: string, progress: PostOnceScanProgress, now: string, isLegacy: boolean, fence?: WriteFence) => Effect.Effect<boolean, D1Failed>;
  readonly clearAttempt: (jobKey: string, channelId: string, fence?: WriteFence) => Effect.Effect<void, D1Failed>;
  readonly readReceipt: (jobKey: string) => Effect.Effect<string | null, D1Failed>;
  readonly recordReceipt: (jobKey: string, resultRef: string, now: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/PostOnceStore") {
  static layer(db: D1Database): Layer.Layer<PostOnceStore> {
    return Layer.succeed(PostOnceStore, PostOnceStore.of({
      hasAttempt: (jobKey, channelId) => tryD1("post-once.hasAttempt", async () => {
        if (channelId === undefined) {
          return await db.prepare(HAS_ATTEMPT_ANY_SQL).bind(jobKey).first() !== null;
        }

        return await db.prepare(HAS_ATTEMPT_CHANNEL_SQL).bind(jobKey, channelId).first() !== null;
      }),

      attemptOrigin: jobKey => tryD1("post-once.attemptOrigin", async () => {
        const row = await db.prepare(ATTEMPT_ORIGIN_SQL).bind(jobKey).first<{ readonly origin: PostOnceAttemptOrigin }>();

        return row?.origin ?? null;
      }),

      clearAttempts: (jobKey, fence = UNFENCED) => Effect.asVoid(tryD1("post-once.clearAttempts", () => {
        return db.prepare(
          `DELETE FROM post_once_attempts WHERE job_key = ? AND EXISTS (${fence.existsSql})`,
        ).bind(jobKey, ...fence.bindings).run();
      })),

      clearWildcardAttempt: jobKey => Effect.asVoid(tryD1("post-once.clearWildcardAttempt", () =>
        db.prepare(CLEAR_WILDCARD_ATTEMPT_SQL).bind(jobKey).run())),

      readAttempt: (jobKey, channelId) => tryD1("post-once.readAttempt", async () => {
        const row = await db.prepare(READ_ATTEMPT_SQL).bind(jobKey, channelId, channelId).first<AttemptRecord>();

        return row === null ? null : attemptFromRecord(row);
      }),

      beginAttempt: (jobKey, channelId, headBeforePost, now, fence = UNFENCED) => tryD1("post-once.beginAttempt", async () => {
        const result = await db.prepare(
          `INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id, updated_at) SELECT ?, ?, ?, NULL, NULL, ? WHERE EXISTS (${fence.existsSql})`,
        ).bind(jobKey, channelId, headBeforePost, now, ...fence.bindings).run();

        return result.meta.changes === 1;
      }),

      updateAttempt: (jobKey, channelId, progress, now, isLegacy, fence = UNFENCED) => tryD1("post-once.updateAttempt", async () => {
        const result = await db.prepare(
          `UPDATE post_once_attempts SET scan_after = ?, scan_match_id = ?, updated_at = ? WHERE job_key = ? AND channel_id = ? AND EXISTS (${fence.existsSql})`,
        ).bind(progress.scanAfter, progress.scanMatchId, now, jobKey, channelId, ...fence.bindings).run();

        if (result.meta.changes === 1) return true;

        const legacyGuard = isLegacy ? "" : LEGACY_GUARD_SQL;
        const jobKeyBindings: readonly D1Value[] = isLegacy ? [] : [jobKey];

        const inserted = await db.prepare(
          `INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id, origin, updated_at) SELECT ?, ?, NULL, ?, ?, 'legacy', ? WHERE EXISTS (${fence.existsSql})${legacyGuard}`,
        ).bind(jobKey, channelId, progress.scanAfter, progress.scanMatchId, now, ...fence.bindings, ...jobKeyBindings).run();

        return inserted.meta.changes === 1;
      }),

      clearAttempt: (jobKey, channelId, fence = UNFENCED) => Effect.asVoid(tryD1("post-once.clearAttempt", () => {
        return db.prepare(
          `DELETE FROM post_once_attempts WHERE job_key = ? AND channel_id IN (?, '*') AND EXISTS (${fence.existsSql})`,
        ).bind(jobKey, channelId, ...fence.bindings).run();
      })),

      readReceipt: jobKey => tryD1("post-once.readReceipt", async () =>
        (await db.prepare(READ_RECEIPT_SQL).bind(jobKey).first<{ readonly result_ref: string }>())?.result_ref ?? null),

      recordReceipt: (jobKey, resultRef, now) => Effect.asVoid(tryD1("post-once.recordReceipt", () =>
        db.prepare(RECORD_RECEIPT_SQL).bind(jobKey, resultRef, now).run())),
    }));
  }
}