import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { heldRaidVisible } from "./raid-store.ts";
import { tryD1, type D1Failed } from "./d1.ts";

export interface ReportLinkRecord {
  readonly raidId: number;
  readonly code: string;
  readonly method: "manual" | "discovered";
  readonly linkedBy: string;
  readonly linkedAt: string;
}

export interface LiveReportRecord {
  readonly code: string;
  readonly fights: ReadonlySet<number>;
}

export interface SaveReportLinkInput {
  readonly raidId: number;
  readonly code: string;
  readonly method: "manual" | "discovered";
  readonly actor: string;
  readonly now: string;
  readonly replace: boolean;
  readonly expected?: string | undefined;
  readonly expectedRaid?: { readonly starts_at: string; readonly ends_at: string } | undefined;
}

export type SaveReportLinkOutcome =
  | { readonly outcome: "linked" | "replaced" | "unchanged" }
  | { readonly outcome: "exists"; readonly code: string }
  | { readonly outcome: "code_in_use"; readonly raidId: number | null }
  | { readonly outcome: "changed_meanwhile" };

export interface OverlappingRaidRow {
  readonly id: number;
  readonly starts_at: string;
  readonly ends_at: string;
}

export interface CachedReportRow {
  readonly body: string;
  readonly fetched_at: string;
}

export interface PutReportCacheInput {
  readonly reportCode: string;
  readonly scope: string;
  readonly body: string;
  readonly now: string;
  readonly expiresAt: string;
  readonly maxRows: number;
}

export interface LinkedRaidRow {
  readonly raid_id: number;
  readonly report_code: string;
  readonly starts_at: string;
  readonly instance: string;
}

export interface ReadLinkedRaidsInput {
  readonly raidId: number;
  readonly from: string;
  readonly to: string;
  readonly viewer: string;
  readonly limit: number;
  readonly excludeReportCode?: string | undefined;
}

export interface ReadLinkedRequestsInput {
  readonly channelId: string;
  readonly since: string;
  readonly now: string;
  readonly codePattern: string;
}

interface LinkRow {
  readonly raid_id: number;
  readonly report_code: string;
  readonly link_method: "manual" | "discovered";
  readonly linked_by: string;
  readonly linked_at: string;
}

function toLink(row: LinkRow): ReportLinkRecord {
  return { raidId: row.raid_id, code: row.report_code, method: row.link_method, linkedBy: row.linked_by, linkedAt: row.linked_at };
}

function liveReportsSql(scope: "all" | "one"): string {
  return `SELECT candidate.raid_id, candidate.code FROM (
    SELECT raid_id, MIN(report_code) AS code FROM live_pulls
    ${scope === "one" ? "WHERE raid_id = ?" : ""}
    GROUP BY raid_id
    HAVING MIN(report_code) = MAX(report_code)
      AND COUNT(*) FILTER (WHERE state = 'posted' AND reason IS NOT 'before_start') > 0
  ) AS candidate
  WHERE NOT EXISTS (SELECT 1 FROM raid_wcl_reports WHERE report_code = candidate.code)
    AND NOT EXISTS (SELECT 1 FROM live_pulls WHERE report_code = candidate.code AND raid_id <> candidate.raid_id)
    AND NOT EXISTS (SELECT 1 FROM member_live_pulls WHERE report_code = candidate.code)
    AND NOT EXISTS (SELECT 1 FROM live_watch WHERE report_code = candidate.code AND NOT (scope = 'raid' AND group_id = CAST(candidate.raid_id AS TEXT)))
    AND NOT EXISTS (SELECT 1 FROM live_watch WHERE scope = 'raid' AND group_id = CAST(candidate.raid_id AS TEXT) AND report_code <> candidate.code)`;
}

const READ_LINK_SQL = "SELECT raid_id, report_code, link_method, linked_by, linked_at FROM raid_wcl_reports WHERE raid_id = ?";

const READ_LINK_BY_CODE_SQL = "SELECT raid_id, report_code, link_method, linked_by, linked_at FROM raid_wcl_reports WHERE report_code = ?";

const READ_LIVE_REPORT_SQL = `SELECT report.code, p.fight FROM (${liveReportsSql("one")}) AS report
    JOIN raids AS r ON r.id = report.raid_id
    JOIN live_pulls AS p ON p.report_code = report.code AND p.raid_id = report.raid_id
    WHERE r.status <> 'cancelled' AND r.held_until IS NULL AND p.reason IS NOT 'before_start'`;

const INSERT_LINK_SQL = "INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(raid_id) DO NOTHING";

const INSERT_DISCOVERED_LINK_SQL = `INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at)
    SELECT r.id, ?, ?, ?, ?
    FROM raids AS r
    WHERE r.id = ? AND r.status <> 'cancelled' AND r.held_until IS NULL
      AND (? IS NULL OR (julianday(r.starts_at) = julianday(?) AND julianday(r.ends_at) = julianday(?)))
    ON CONFLICT(raid_id) DO NOTHING`;

const UPDATE_LINK_SQL = "UPDATE raid_wcl_reports SET report_code = ?, link_method = ?, linked_by = ?, linked_at = ? WHERE raid_id = ? AND report_code = ?";

const LIST_OVERLAPPING_RAIDS_SQL = `
    SELECT raids.id, raids.starts_at, raids.ends_at FROM raids
    LEFT JOIN raid_wcl_reports ON raid_wcl_reports.raid_id = raids.id
    WHERE raids.id <> ? AND raids.status <> 'cancelled' AND raids.held_until IS NULL AND raid_wcl_reports.raid_id IS NULL
      AND julianday(raids.starts_at) <= julianday(?) AND julianday(raids.ends_at) >= julianday(?)
  `;

const READ_CACHE_SQL = "SELECT body, fetched_at FROM wcl_report_cache WHERE report_code = ? AND scope = ? AND expires_at > ?";

const PRUNE_EXPIRED_CACHE_SQL = "DELETE FROM wcl_report_cache WHERE expires_at <= ?";

const UPSERT_CACHE_SQL = `INSERT INTO wcl_report_cache (report_code, scope, body, fetched_at, expires_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(report_code, scope) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at
        WHERE excluded.fetched_at >= wcl_report_cache.fetched_at`;

const TRIM_CACHE_SQL = "DELETE FROM wcl_report_cache WHERE rowid IN (SELECT rowid FROM wcl_report_cache ORDER BY fetched_at DESC, rowid DESC LIMIT -1 OFFSET ?)";

const READ_RAID_STARTS_AT_SQL = "SELECT starts_at FROM raids WHERE id = ?";

const READ_LINKED_REQUESTS_SQL = `SELECT r.request_text FROM bot_requests r JOIN members m ON m.id = r.requester_id
    WHERE r.channel_id = ? AND r.created_at >= ? AND r.created_at <= ? AND r.request_text LIKE ?
      AND r.state NOT IN ('cancelled', 'refused') AND NOT (r.state = 'gated' AND COALESCE(r.reason, '') <> 'answer')
      AND m.left_at IS NULL
    ORDER BY r.created_at DESC`;

async function readLinkRow(db: D1Database, raidId: number): Promise<ReportLinkRecord | null> {
  const row = await db.prepare(READ_LINK_SQL).bind(raidId).first<LinkRow>();

  return row === null ? null : toLink(row);
}

async function readLinkRowByCode(db: D1Database, code: string): Promise<ReportLinkRecord | null> {
  const row = await db.prepare(READ_LINK_BY_CODE_SQL).bind(code).first<LinkRow>();

  return row === null ? null : toLink(row);
}

export class LogReportStore extends Context.Service<LogReportStore, {
  readonly readLink: (raidId: number) => Effect.Effect<ReportLinkRecord | null, D1Failed>;
  readonly readLinkByCode: (code: string) => Effect.Effect<ReportLinkRecord | null, D1Failed>;
  readonly readLiveReport: (raidId: number) => Effect.Effect<LiveReportRecord | null, D1Failed>;
  readonly saveLink: (input: SaveReportLinkInput) => Effect.Effect<SaveReportLinkOutcome, D1Failed>;
  readonly listOverlappingUnlinkedRaids: (raidId: number, maxStartIso: string, minEndIso: string) => Effect.Effect<readonly OverlappingRaidRow[], D1Failed>;
  readonly readCache: (reportCode: string, scope: string, now: string) => Effect.Effect<CachedReportRow | null, D1Failed>;
  readonly putCache: (input: PutReportCacheInput) => Effect.Effect<void, D1Failed>;
  readonly readLinkedRaids: (input: ReadLinkedRaidsInput) => Effect.Effect<readonly LinkedRaidRow[], D1Failed>;
  readonly readRaidStartsAt: (raidId: number) => Effect.Effect<string | null, D1Failed>;
  readonly readLinkedRequestTexts: (input: ReadLinkedRequestsInput) => Effect.Effect<readonly string[], D1Failed>;
  readonly readLatestLoggedRaidId: (now: string, viewer: string) => Effect.Effect<number | null, D1Failed>;
}>()("tiger/bot/LogReportStore") {
  static layer(db: D1Database): Layer.Layer<LogReportStore> {
    return Layer.succeed(LogReportStore, LogReportStore.of({
      readLink: raidId => tryD1("log-report.readLink", () => readLinkRow(db, raidId)),

      readLinkByCode: code => tryD1("log-report.readLinkByCode", () => readLinkRowByCode(db, code)),

      readLiveReport: raidId => tryD1("log-report.readLiveReport", async () => {
        const rows = await db.prepare(READ_LIVE_REPORT_SQL).bind(raidId).all<{ readonly code: string; readonly fight: number }>();
        const first = rows.results[0];

        return first === undefined ? null : { code: first.code, fights: new Set(rows.results.map(row => row.fight)) };
      }),

      saveLink: input => tryD1("log-report.saveLink", async (): Promise<SaveReportLinkOutcome> => {
        const current = await readLinkRow(db, input.raidId);

        if (input.expected !== undefined && current?.code !== input.expected) return { outcome: "changed_meanwhile" };

        if (current?.code === input.code) return { outcome: "unchanged" };

        if (current !== null && !input.replace) return { outcome: "exists", code: current.code };

        try {
          if (current === null) {
            const inserted = input.method === "discovered"
              ? await db.prepare(INSERT_DISCOVERED_LINK_SQL).bind(
                input.code,
                input.method,
                input.actor,
                input.now,
                input.raidId,
                input.expectedRaid === undefined ? null : 1,
                input.expectedRaid?.starts_at ?? null,
                input.expectedRaid?.ends_at ?? null,
              ).run()
              : await db.prepare(INSERT_LINK_SQL)
                .bind(input.raidId, input.code, input.method, input.actor, input.now).run();

            if (inserted.meta.changes === 0) return { outcome: "changed_meanwhile" };

            return { outcome: "linked" };
          }

          const updated = await db.prepare(UPDATE_LINK_SQL)
            .bind(input.code, input.method, input.actor, input.now, input.raidId, current.code).run();

          return updated.meta.changes === 0 ? { outcome: "changed_meanwhile" } : { outcome: "replaced" };
        } catch (error) {
          if (!(error instanceof Error && /UNIQUE constraint failed/iu.test(error.message))) throw error;

          return { outcome: "code_in_use", raidId: (await readLinkRowByCode(db, input.code))?.raidId ?? null };
        }
      }),

      listOverlappingUnlinkedRaids: (raidId, maxStartIso, minEndIso) => tryD1("log-report.listOverlappingUnlinkedRaids", async () =>
        (await db.prepare(LIST_OVERLAPPING_RAIDS_SQL).bind(raidId, maxStartIso, minEndIso).all<OverlappingRaidRow>()).results),

      readCache: (reportCode, scope, now) => tryD1("log-report.readCache", () =>
        db.prepare(READ_CACHE_SQL).bind(reportCode, scope, now).first<CachedReportRow>()),

      putCache: input => tryD1("log-report.putCache", async () => {
        const statements = [
          db.prepare(PRUNE_EXPIRED_CACHE_SQL).bind(input.now),
          db.prepare(UPSERT_CACHE_SQL).bind(input.reportCode, input.scope, input.body, input.now, input.expiresAt),
          db.prepare(TRIM_CACHE_SQL).bind(input.maxRows),
        ];

        if (db.batch) await db.batch(statements);
        else for (const statement of statements) await statement.run();
      }),

      readLinkedRaids: input => tryD1("log-report.readLinkedRaids", async () => {
        const excludeCode = input.excludeReportCode ?? null;

        const rows = await db.prepare(`
    SELECT raid_wcl_reports.raid_id, raid_wcl_reports.report_code, raids.starts_at, raids.instance FROM raid_wcl_reports
    JOIN raids ON raids.id = raid_wcl_reports.raid_id
    WHERE raids.id <> ? AND raids.status <> 'cancelled' AND julianday(raids.starts_at) >= julianday(?) AND julianday(raids.starts_at) < julianday(?)
      AND raids.instance = (SELECT instance FROM raids WHERE id = ?) AND ${heldRaidVisible("raids.held_until")}
      AND (? IS NULL OR raid_wcl_reports.report_code <> ?)
    ORDER BY julianday(raids.starts_at) DESC, raids.id DESC LIMIT ?
  `).bind(input.raidId, input.from, input.to, input.raidId, input.viewer, excludeCode, excludeCode, input.limit).all<LinkedRaidRow>();

        return rows.results;
      }),

      readRaidStartsAt: raidId => tryD1("log-report.readRaidStartsAt", async () => {
        const row = await db.prepare(READ_RAID_STARTS_AT_SQL).bind(raidId).first<{ readonly starts_at: string }>();

        return row?.starts_at ?? null;
      }),

      readLinkedRequestTexts: input => tryD1("log-report.readLinkedRequestTexts", async () => {
        const rows = await db.prepare(READ_LINKED_REQUESTS_SQL)
          .bind(input.channelId, input.since, input.now, input.codePattern).all<{ readonly request_text: string }>();

        return rows.results.map(row => row.request_text);
      }),

      readLatestLoggedRaidId: (now, viewer) => tryD1("log-report.readLatestLoggedRaidId", async () => {
        const latest = await db.prepare(`SELECT raids.id FROM raids
    WHERE raids.status <> 'cancelled' AND raids.starts_at <= ? AND ${heldRaidVisible("raids.held_until")}
      AND (EXISTS (SELECT 1 FROM raid_wcl_reports WHERE raid_id = raids.id)
        OR raids.id IN (SELECT raid_id FROM (${liveReportsSql("all")})))
    ORDER BY raids.starts_at DESC, raids.id DESC LIMIT 1`).bind(now, viewer).first<{ readonly id: number }>();

        return latest?.id ?? null;
      }),
    }));
  }
}
