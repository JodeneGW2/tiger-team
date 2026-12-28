import type { LeaseLost } from "./capabilities/lease.ts";
import * as Effect from "effect/Effect";
import { type D1Failed } from "./stores/d1.ts";
import { LogReportStore, type LiveReportRecord, type ReportLinkRecord, type SaveReportLinkInput, type SaveReportLinkOutcome } from "./stores/log-report-store.ts";
import { WCL_REPORT_CODE, parseWarcraftLogsReportUrl } from "./capabilities/warcraftlogs-policy.ts";
import { type GuildReport, type ReportMeta, type WclClient, type WclFailure, type WclResult } from "./warcraftlogs-client.ts";

export const WINDOW_BEFORE_MS = 30 * 60_000;

export const WINDOW_AFTER_MS = 90 * 60_000;

export const MAX_PAGES = 3;

export function parseReportCode(text: string): string | null {
  const value = text.trim();

  if (WCL_REPORT_CODE.test(value)) return value;

  return parseWarcraftLogsReportUrl(value);
}

export interface RaidWindow {
  readonly starts_at: string;
  readonly ends_at: string;
}

export function raidWindow(raid: RaidWindow): { readonly from: number; readonly to: number } | null {
  const start = Date.parse(raid.starts_at);
  const end = Date.parse(raid.ends_at);

  return Number.isFinite(start) && Number.isFinite(end) ? { from: start - WINDOW_BEFORE_MS, to: end + WINDOW_AFTER_MS } : null;
}

export function overlaps(report: { readonly startTime: number; readonly endTime: number }, window: { readonly from: number; readonly to: number }): boolean {
  return report.startTime <= window.to && report.endTime >= window.from;
}

export function readLink(raidId: number): Effect.Effect<ReportLinkRecord | null, D1Failed, LogReportStore> {
  return Effect.flatMap(LogReportStore, store => store.readLink(raidId));
}

export function readLinkByCode(code: string): Effect.Effect<ReportLinkRecord | null, D1Failed, LogReportStore> {
  return Effect.flatMap(LogReportStore, store => store.readLinkByCode(code));
}

export function readLiveReport(raidId: number): Effect.Effect<LiveReportRecord | null, D1Failed, LogReportStore> {
  return Effect.flatMap(LogReportStore, store => store.readLiveReport(raidId));
}

export function saveLink(input: SaveReportLinkInput): Effect.Effect<SaveReportLinkOutcome, D1Failed, LogReportStore> {
  return Effect.flatMap(LogReportStore, store => store.saveLink(input));
}

export type ReportCheck =
  | { readonly ok: true; readonly meta: ReportMeta }
  | { readonly ok: false; readonly reason: "wrong_guild" | "no_overlap" | WclFailure; readonly retryAfterSeconds: number | null };

function checkReportMeta(read: WclResult<ReportMeta>, guildId: number, raid: RaidWindow): ReportCheck {
  if (!read.ok) return { ok: false, reason: read.reason, retryAfterSeconds: read.retryAfterSeconds };

  if (read.value.guild?.id !== guildId) return { ok: false, reason: "wrong_guild", retryAfterSeconds: null };
  const window = raidWindow(raid);

  if (window === null || !overlaps(read.value, window)) return { ok: false, reason: "no_overlap", retryAfterSeconds: null };

  return { ok: true, meta: read.value };
}

export function checkReportForRaid<R>(client: WclClient<R>, guildId: number, raid: RaidWindow, code: string): Effect.Effect<ReportCheck, LeaseLost, R> {
  return Effect.map(client.reportFights(code, "essential"), read => checkReportMeta(read, guildId, raid));
}

export type Discovery =
  | { readonly status: "disabled" | "already_linked" | "none" | "bad_raid" }
  | { readonly status: "linked"; readonly code: string }
  | { readonly status: "ambiguous"; readonly codes: readonly string[] }
  | { readonly status: "unfinished"; readonly reason: WclFailure; readonly retryAfterSeconds: number | null };

interface RaidRowForSearch extends RaidWindow {
  readonly id: number;
}

function otherRaidsFor(raidId: number, report: GuildReport, tracked: boolean): Effect.Effect<readonly number[], D1Failed, LogReportStore> {
  return Effect.map(
    Effect.flatMap(LogReportStore, store => store.listOverlappingUnlinkedRaids(
      raidId,
      new Date(report.endTime + WINDOW_BEFORE_MS).toISOString(),
      new Date(report.startTime - WINDOW_AFTER_MS).toISOString(),
    )),
    rows => rows.flatMap(row => {
      const window = tracked ? { from: Date.parse(row.starts_at), to: Date.parse(row.ends_at) } : raidWindow(row);

      return window !== null && overlaps(report, window) ? [row.id] : [];
    }),
  );
}

export function discoverReport<R = never>(client: WclClient<R> | null, guildId: number, raid: RaidRowForSearch, now: string): Effect.Effect<Discovery, D1Failed | LeaseLost, LogReportStore | R> {
  if (client === null) return Effect.succeed({ status: "disabled" });

  return Effect.gen(function*() {
    if ((yield* readLink(raid.id)) !== null) return { status: "already_linked" };
    const window = raidWindow(raid);

    if (window === null) return { status: "bad_raid" };
    const found = new Map<string, GuildReport>();

    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const read = yield* client.guildReports(window.from, window.to, page, "optional");

      if (!read.ok) return { status: "unfinished", reason: read.reason, retryAfterSeconds: read.retryAfterSeconds };

      if (read.partial) return { status: "unfinished", reason: "temporary_failure", retryAfterSeconds: null };

      for (const report of read.value.reports) {
        if (report.guild?.id === guildId && overlaps(report, window)) found.set(report.code, report);
      }

      if (!read.value.hasMore) break;

      if (page === MAX_PAGES) return { status: "ambiguous", codes: [...found.keys()] };
    }

    const live = yield* readLiveReport(raid.id);
    const tracked = live === null ? undefined : found.get(live.code);
    const reports = tracked === undefined ? [...found.values()] : [tracked];

    if (reports.length > 1) return { status: "ambiguous", codes: reports.map(report => report.code) };
    const [report] = reports;

    if (report === undefined) return { status: "none" };

    const owner = yield* readLinkByCode(report.code);

    if (owner !== null) return owner.raidId === raid.id ? { status: "already_linked" } : { status: "none" };

    if ((yield* otherRaidsFor(raid.id, report, tracked !== undefined)).length > 0) return { status: "ambiguous", codes: [report.code] };

    const saved = yield* saveLink({
      raidId: raid.id,
      code: report.code,
      method: "discovered",
      actor: "raid-automation",
      now,
      replace: false,
      expectedRaid: { starts_at: raid.starts_at, ends_at: raid.ends_at },
    });

    if (saved.outcome === "linked" || saved.outcome === "unchanged") return { status: "linked", code: report.code };

    if (saved.outcome === "code_in_use") return { status: "none" };

    if (saved.outcome === "exists") return { status: "already_linked" };

    return (yield* readLink(raid.id)) !== null ? { status: "already_linked" } : { status: "none" };
  });
}
