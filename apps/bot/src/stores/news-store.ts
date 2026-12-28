import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface NewsDayRow {
  readonly day: string;
  readonly thread_id: string | null;
  readonly summary_parts: string | null;
  readonly summary_done_at: string | null;
}

export interface PostedNewsItemRow {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly url: string;
  readonly published_at: string;
  readonly created_at: string;
}

export interface SearchNewsArchiveInput {
  readonly excerptLength: number;
  readonly start: string;
  readonly end: string;
  readonly patterns: readonly string[];
  readonly limit: number;
}

export interface SavedNewsArchiveRow {
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly url: string;
  readonly publishedAt: string;
}

const READ_DAY_SQL = "SELECT day, thread_id, summary_parts, summary_done_at FROM forever_news_days WHERE day = ?";

const ENSURE_DAY_ROW_SQL = "INSERT OR IGNORE INTO forever_news_days (day, created_at) VALUES (?, ?)";

const UPSERT_DAY_THREAD_SQL = `
    INSERT INTO forever_news_days (day, thread_id, thread_name, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(day) DO UPDATE SET thread_id = COALESCE(forever_news_days.thread_id, excluded.thread_id), thread_name = COALESCE(forever_news_days.thread_name, excluded.thread_name)
  `;

const CLEAR_DAY_THREAD_SQL = "UPDATE forever_news_days SET thread_id = NULL WHERE day = ? AND thread_id = ?";

const LIST_POSTED_ITEMS_FOR_DAY_SQL = `
    SELECT id, title, summary, content, url, published_at, created_at FROM patchbot_items
    WHERE state = 'posted' AND ((published_at >= ? AND published_at < ?) OR (published_at < ? AND created_at >= ? AND created_at < ?))
    ORDER BY published_at, id
  `;

const HAS_PENDING_ITEMS_FOR_DAY_SQL = `
      SELECT 1 FROM patchbot_items
      WHERE state = 'pending' AND ((published_at >= ? AND published_at < ?) OR (published_at < ? AND created_at >= ? AND created_at < ?))
      LIMIT 1
    `;

const MARK_SUMMARY_DONE_SQL = "UPDATE forever_news_days SET summary_done_at = ? WHERE day = ? AND summary_done_at IS NULL";

const SAVE_SUMMARY_PARTS_SQL = `
      INSERT INTO forever_news_days (day, created_at, summary_parts, summary_saved_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET summary_parts = COALESCE(forever_news_days.summary_parts, excluded.summary_parts),
        summary_saved_at = COALESCE(forever_news_days.summary_saved_at, excluded.summary_saved_at)
    `;

const READ_POST_RESULT_REF_SQL = "SELECT result_ref FROM forever_news_posts WHERE job_id = ?";

const SAVE_POST_RESULT_REF_SQL = "INSERT OR IGNORE INTO forever_news_posts (job_id, result_ref, created_at) VALUES (?, ?, ?)";

export class NewsStore extends Context.Service<NewsStore, {
  readonly readDay: (day: string) => Effect.Effect<NewsDayRow | null, D1Failed>;
  readonly ensureDayRow: (day: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly upsertDayThread: (day: string, threadId: string, threadName: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly clearDayThread: (day: string, threadId: string) => Effect.Effect<void, D1Failed>;
  readonly listPostedItemsForDay: (start: string, end: string) => Effect.Effect<readonly PostedNewsItemRow[], D1Failed>;
  readonly hasPendingItemsForDay: (start: string, end: string) => Effect.Effect<boolean, D1Failed>;
  readonly markSummaryDone: (now: string, day: string) => Effect.Effect<void, D1Failed>;
  readonly saveSummaryParts: (day: string, now: string, partsJson: string) => Effect.Effect<void, D1Failed>;
  readonly readPostResultRef: (jobId: string) => Effect.Effect<string | null, D1Failed>;
  readonly savePostResultRef: (jobId: string, resultRef: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly searchArchive: (input: SearchNewsArchiveInput) => Effect.Effect<readonly SavedNewsArchiveRow[], D1Failed>;
}>()("tiger/bot/NewsStore") {
  static layer(db: D1Database): Layer.Layer<NewsStore> {
    return Layer.succeed(NewsStore, NewsStore.of({
      readDay: day => tryD1("news.readDay", () =>
        db.prepare(READ_DAY_SQL).bind(day).first<NewsDayRow>()),

      ensureDayRow: (day, now) => Effect.asVoid(tryD1("news.ensureDayRow", () =>
        db.prepare(ENSURE_DAY_ROW_SQL).bind(day, now).run())),

      upsertDayThread: (day, threadId, threadName, now) => Effect.asVoid(tryD1("news.upsertDayThread", () =>
        db.prepare(UPSERT_DAY_THREAD_SQL).bind(day, threadId, threadName, now).run())),

      clearDayThread: (day, threadId) => Effect.asVoid(tryD1("news.clearDayThread", () =>
        db.prepare(CLEAR_DAY_THREAD_SQL).bind(day, threadId).run())),

      listPostedItemsForDay: (start, end) => tryD1("news.listPostedItemsForDay", async () => {
        const rows = await db.prepare(LIST_POSTED_ITEMS_FOR_DAY_SQL)
          .bind(start, end, start, start, end).all<PostedNewsItemRow>();

        return rows.results;
      }),

      hasPendingItemsForDay: (start, end) => tryD1("news.hasPendingItemsForDay", async () =>
        await db.prepare(HAS_PENDING_ITEMS_FOR_DAY_SQL).bind(start, end, start, start, end).first() !== null),

      markSummaryDone: (now, day) => Effect.asVoid(tryD1("news.markSummaryDone", () =>
        db.prepare(MARK_SUMMARY_DONE_SQL).bind(now, day).run())),

      saveSummaryParts: (day, now, partsJson) => Effect.asVoid(tryD1("news.saveSummaryParts", () =>
        db.prepare(SAVE_SUMMARY_PARTS_SQL).bind(day, now, partsJson, now).run())),

      readPostResultRef: jobId => tryD1("news.readPostResultRef", async () => {
        const row = await db.prepare(READ_POST_RESULT_REF_SQL).bind(jobId).first<{ readonly result_ref: string }>();

        return row?.result_ref ?? null;
      }),

      savePostResultRef: (jobId, resultRef, now) => Effect.asVoid(tryD1("news.savePostResultRef", () =>
        db.prepare(SAVE_POST_RESULT_REF_SQL).bind(jobId, resultRef, now).run())),

      searchArchive: input => tryD1("news.searchArchive", async () => {
        const sql = `
        SELECT id, title, substr(CASE WHEN content = '' THEN summary ELSE content END, 1, ${Math.trunc(input.excerptLength)}) AS excerpt, url, published_at AS publishedAt FROM patchbot_items
        WHERE published_at >= ? AND published_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM json_each(?) AS word
            WHERE title NOT LIKE word.value ESCAPE '\\'
              AND summary NOT LIKE word.value ESCAPE '\\'
              AND content NOT LIKE word.value ESCAPE '\\'
          )
        ORDER BY published_at DESC, id DESC LIMIT ?
      `;

        const rows = await db.prepare(sql)
          .bind(input.start, input.end, JSON.stringify(input.patterns), input.limit)
          .all<SavedNewsArchiveRow>();

        return rows.results;
      }),
    }));
  }
}
