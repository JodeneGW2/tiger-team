import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export type LogSearchSource = "guild" | "public";

export interface RecordLogQuotaInput {
  readonly limitPerHour: number;
  readonly spent: number;
  readonly resetsAt: string;
  readonly now: string;
}

export interface ReserveLogQueryInput {
  readonly requestId: string;
  readonly queryKey: string;
  readonly callId: string | null;
  readonly now: string;
  readonly maxQueries: number;
}

export interface ReserveLogSearchPageInput {
  readonly requestId: string;
  readonly source: LogSearchSource;
  readonly expiresAtMs: number;
  readonly limit: number;
}

const READ_BLOCK_UNTIL_SQL = `SELECT resets_at AS until_at FROM wcl_budget WHERE id = 1 AND spent >= limit_per_hour * ?
        UNION ALL SELECT value FROM settings WHERE key = 'wcl_retry_at'
        ORDER BY until_at DESC LIMIT 1`;

const RECORD_QUOTA_SQL = `INSERT INTO wcl_budget (id, limit_per_hour, spent, resets_at) VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET limit_per_hour = excluded.limit_per_hour, spent = excluded.spent, resets_at = excluded.resets_at
        WHERE wcl_budget.resets_at <= ? OR excluded.spent > wcl_budget.spent`;

const DEFER_UNTIL_SQL = `INSERT INTO settings (key, value, updated_at) VALUES ('wcl_retry_at', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        WHERE excluded.value > settings.value`;

const RESERVE_QUERY_CALL_SQL = `INSERT INTO wcl_query_calls (request_id, query_key, call_id, created_at)
    SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COUNT(*) FROM wcl_query_calls WHERE request_id = ?1) < ?5
    ON CONFLICT (request_id, query_key) DO NOTHING RETURNING 1`;

const READ_QUERY_CALL_SQL = "SELECT call_id, result FROM wcl_query_calls WHERE request_id = ? AND query_key = ?";

const SAVE_QUERY_CALL_RESULT_SQL = "UPDATE wcl_query_calls SET result = ? WHERE request_id = ? AND query_key = ?";

const RELEASE_QUERY_CALL_SQL = "DELETE FROM wcl_query_calls WHERE request_id = ? AND query_key = ?";

const READ_DISCOVERED_SOURCE_SQL = `SELECT source FROM wcl_search_pages, json_each(codes)
    WHERE request_id = ? AND expires_at > ? AND json_each.value = ? ORDER BY source LIMIT 1`;

const PRUNE_SEARCH_PAGES_SQL = "DELETE FROM wcl_search_pages WHERE expires_at <= ?";

const RESERVE_SEARCH_PAGE_SQL = `INSERT INTO wcl_search_pages (request_id, source, expires_at)
    SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM wcl_search_pages WHERE request_id = ?) < ? RETURNING id`;

const SAVE_SEARCH_PAGE_CODES_SQL = "UPDATE wcl_search_pages SET codes = ? WHERE id = ? AND request_id = ?";

export class LogBudgetStore extends Context.Service<LogBudgetStore, {
  readonly readBlockUntil: (stop: number) => Effect.Effect<string | null, D1Failed>;
  readonly recordQuota: (input: RecordLogQuotaInput) => Effect.Effect<void, D1Failed>;
  readonly deferUntil: (retryAt: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly reserveQueryCall: (input: ReserveLogQueryInput) => Effect.Effect<boolean, D1Failed>;
  readonly readQueryCall: (requestId: string, queryKey: string) => Effect.Effect<unknown, D1Failed>;
  readonly saveQueryCallResult: (requestId: string, queryKey: string, result: string) => Effect.Effect<void, D1Failed>;
  readonly releaseQueryCall: (requestId: string, queryKey: string) => Effect.Effect<void, D1Failed>;
  readonly readDiscoveredSource: (requestId: string, nowMs: number, reportCode: string) => Effect.Effect<LogSearchSource | null, D1Failed>;
  readonly pruneSearchPages: (nowMs: number) => Effect.Effect<void, D1Failed>;
  readonly reserveSearchPage: (input: ReserveLogSearchPageInput) => Effect.Effect<number | null, D1Failed>;
  readonly saveSearchPageCodes: (id: number, requestId: string, codesJson: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/LogBudgetStore") {
  static layer(db: D1Database): Layer.Layer<LogBudgetStore> {
    return Layer.succeed(LogBudgetStore, LogBudgetStore.of({
      readBlockUntil: stop => tryD1("log-budget.readBlockUntil", async () => {
        const row = await db.prepare(READ_BLOCK_UNTIL_SQL).bind(stop).first<{ readonly until_at: string }>();

        return row?.until_at ?? null;
      }),

      recordQuota: input => Effect.asVoid(tryD1("log-budget.recordQuota", () =>
        db.prepare(RECORD_QUOTA_SQL).bind(input.limitPerHour, input.spent, input.resetsAt, input.now).run())),

      deferUntil: (retryAt, now) => Effect.asVoid(tryD1("log-budget.deferUntil", () =>
        db.prepare(DEFER_UNTIL_SQL).bind(retryAt, now).run())),

      reserveQueryCall: input => tryD1("log-budget.reserveQueryCall", async () => {
        const slot = await db.prepare(RESERVE_QUERY_CALL_SQL)
          .bind(input.requestId, input.queryKey, input.callId, input.now, input.maxQueries).first();

        return slot !== null;
      }),

      readQueryCall: (requestId, queryKey) => tryD1("log-budget.readQueryCall", () =>
        db.prepare(READ_QUERY_CALL_SQL).bind(requestId, queryKey).first()),

      saveQueryCallResult: (requestId, queryKey, result) => Effect.asVoid(tryD1("log-budget.saveQueryCallResult", () =>
        db.prepare(SAVE_QUERY_CALL_RESULT_SQL).bind(result, requestId, queryKey).run())),

      releaseQueryCall: (requestId, queryKey) => Effect.asVoid(tryD1("log-budget.releaseQueryCall", () =>
        db.prepare(RELEASE_QUERY_CALL_SQL).bind(requestId, queryKey).run())),

      readDiscoveredSource: (requestId, nowMs, reportCode) => tryD1("log-budget.readDiscoveredSource", async () => {
        const row = await db.prepare(READ_DISCOVERED_SOURCE_SQL)
          .bind(requestId, nowMs, reportCode).first<{ readonly source: LogSearchSource }>();

        return row?.source ?? null;
      }),

      pruneSearchPages: nowMs => Effect.asVoid(tryD1("log-budget.pruneSearchPages", () =>
        db.prepare(PRUNE_SEARCH_PAGES_SQL).bind(nowMs).run())),

      reserveSearchPage: input => tryD1("log-budget.reserveSearchPage", async () => {
        const slot = await db.prepare(RESERVE_SEARCH_PAGE_SQL)
          .bind(input.requestId, input.source, input.expiresAtMs, input.requestId, input.limit).first<{ readonly id: number }>();

        return slot?.id ?? null;
      }),

      saveSearchPageCodes: (id, requestId, codesJson) => Effect.asVoid(tryD1("log-budget.saveSearchPageCodes", () =>
        db.prepare(SAVE_SEARCH_PAGE_CODES_SQL).bind(codesJson, id, requestId).run())),
    }));
  }
}
