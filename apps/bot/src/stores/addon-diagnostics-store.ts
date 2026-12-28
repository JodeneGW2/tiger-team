import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { D1Failed, tryD1 } from "./d1.ts";

const MAX_ROWS = 5_000;

const MAX_SAMPLE_ROWS = 2_000;

const MAX_REPRODUCTION_SAMPLES = 6;

const INSERT_PLAIN = `INSERT INTO addon_diagnostics (version, code, context, first_seen, last_seen)
            SELECT ?1, ?2, ?3, ?4, ?4
            WHERE (SELECT COUNT(*) FROM addon_diagnostics) < ?5 OR EXISTS (SELECT 1 FROM addon_diagnostics WHERE version = ?1 AND code = ?2 AND context = ?3)
            ON CONFLICT (version, code, context) DO UPDATE SET last_seen = excluded.last_seen`;

const INSERT_SAMPLE = `INSERT OR IGNORE INTO addon_diagnostic_samples
  (version, category, operation, sample_key, reason, milestone, context, detail, uploader_kind, uploader_version, created_at)
  SELECT ?1, ?2, ?3, pick.sample_key, pick.reason, ?5, ?6, ?7, ?8, ?9, ?10
  FROM (
    SELECT CASE WHEN flags.shape_due THEN ?4 ELSE ?13 END AS sample_key, CASE WHEN flags.shape_due THEN 'shape' ELSE 'milestone' END AS reason
    FROM (SELECT
      (NOT EXISTS (SELECT 1 FROM addon_diagnostic_samples WHERE version = ?1 AND category = ?2 AND operation = ?3 AND sample_key = ?4)
        AND (SELECT COUNT(*) FROM addon_diagnostic_samples WHERE version = ?1 AND category = ?2 AND operation = ?3 AND reason = 'shape') < ?12) AS shape_due,
      NOT EXISTS (SELECT 1 FROM addon_diagnostic_samples WHERE version = ?1 AND category = ?2 AND operation = ?3 AND milestone >= ?5) AS milestone_due
    ) AS flags
    WHERE flags.shape_due OR flags.milestone_due
  ) AS pick
  WHERE (SELECT COUNT(*) FROM addon_diagnostic_samples) < ?11`;

const FINISH_REPORT = "UPDATE addon_diagnostics SET state = ? WHERE version = ? AND code = ? AND context = ? AND state = 'pending'";

export class AddonDiagnosticsBatchRequired extends Data.TaggedError("AddonDiagnosticsBatchRequired")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export type DiagnosticRecordEntry =
  | {
    readonly kind: "plain";
    readonly version: string;
    readonly code: string;
    readonly context: string;
  }
  | {
    readonly kind: "sample";
    readonly version: string;
    readonly category: string;
    readonly operation: string;
    readonly sampleKey: string;
    readonly milestone: number;
    readonly context: string;
    readonly detailJson: string;
    readonly uploaderKind: string | null;
    readonly uploaderVersion: string | null;
    readonly milestoneKey: string;
  };

export interface DiagnosticSampleRow {
  readonly id: number;
  readonly version: string;
  readonly category: string;
  readonly operation: string;
  readonly sample_key: string;
  readonly reason: "shape" | "milestone";
  readonly context: string;
  readonly detail: string;
  readonly uploader_kind: string | null;
  readonly uploader_version: string | null;
  readonly created_at: string;
}

export interface PendingDiagnosticReportRow {
  readonly version: string;
  readonly code: string;
  readonly context: string;
}

export interface AddonDiagnosticsService {
  readonly record: (entries: readonly DiagnosticRecordEntry[], now: string) => Effect.Effect<void, D1Failed>;
  readonly listPendingSamples: (limit: number) => Effect.Effect<readonly DiagnosticSampleRow[], D1Failed>;
  readonly finishSample: (id: number, state: "sent" | "obsolete") => Effect.Effect<void, D1Failed>;
  readonly listPendingReportsForForward: (limit: number) => Effect.Effect<readonly PendingDiagnosticReportRow[], D1Failed>;
  readonly finishReport: (report: PendingDiagnosticReportRow, state: "sent" | "obsolete") => Effect.Effect<void, D1Failed>;
  readonly finishReportsBatch: (reports: readonly PendingDiagnosticReportRow[], state: "sent" | "obsolete") => Effect.Effect<void, D1Failed>;
}

function batchRequiredFailure(operation: string, reason: string): D1Failed {
  return new D1Failed({
    operation,
    cause: new AddonDiagnosticsBatchRequired({ operation, reason }),
  });
}

export class AddonDiagnosticsStore extends Context.Service<AddonDiagnosticsStore, AddonDiagnosticsService>()("tiger/bot/AddonDiagnosticsStore") {
  static layer(db: D1Database): Layer.Layer<AddonDiagnosticsStore> {
    return Layer.succeed(AddonDiagnosticsStore, AddonDiagnosticsStore.of({
      record: (entries, now) => {
        const batch = db.batch;

        if (batch === undefined) {
          return Effect.fail(batchRequiredFailure("addon-diagnostics.record", "D1 batch is required for the addon diagnostics"));
        }

        return Effect.asVoid(tryD1("addon-diagnostics.record", async () => {
          const statements = entries.map(entry => entry.kind === "plain"
            ? db.prepare(INSERT_PLAIN).bind(entry.version, entry.code, entry.context, now, MAX_ROWS)
            : db.prepare(INSERT_SAMPLE).bind(
              entry.version, entry.category, entry.operation, entry.sampleKey, entry.milestone, entry.context,
              entry.detailJson, entry.uploaderKind, entry.uploaderVersion, now, MAX_SAMPLE_ROWS, MAX_REPRODUCTION_SAMPLES, entry.milestoneKey,
            ));

          await batch.call(db, statements);
        }));
      },

      listPendingSamples: limit => tryD1("addon-diagnostics.listPendingSamples", async () =>
        (await db.prepare(`SELECT id, version, category, operation, sample_key, reason, context, detail, uploader_kind, uploader_version, created_at
        FROM addon_diagnostic_samples WHERE state = 'pending' ORDER BY id LIMIT ?`).bind(limit).all<DiagnosticSampleRow>()).results),

      finishSample: (id, state) => Effect.asVoid(tryD1("addon-diagnostics.finishSample", () =>
        db.prepare("UPDATE addon_diagnostic_samples SET state = ? WHERE id = ? AND state = 'pending'").bind(state, id).run())),

      listPendingReportsForForward: limit => tryD1("addon-diagnostics.listPendingReportsForForward", async () => {
        const { results } = await db.prepare(
          "SELECT version, code, context FROM addon_diagnostics WHERE state = 'pending' ORDER BY first_seen, rowid LIMIT ?",
        ).bind(limit).all<PendingDiagnosticReportRow>();

        if (results.length > 0 && db.batch === undefined) {
          throw new AddonDiagnosticsBatchRequired({
            operation: "addon-diagnostics.listPendingReportsForForward",
            reason: "D1 batch is required for addon diagnostics",
          });
        }

        return results;
      }),

      finishReport: (report, state) => Effect.asVoid(tryD1("addon-diagnostics.finishReport", () =>
        db.prepare(FINISH_REPORT).bind(state, report.version, report.code, report.context).run())),

      finishReportsBatch: (reports, state) => {
        const batch = db.batch;

        if (batch === undefined) {
          return Effect.fail(batchRequiredFailure("addon-diagnostics.finishReportsBatch", "D1 batch is required for addon diagnostics"));
        }

        return Effect.asVoid(tryD1("addon-diagnostics.finishReportsBatch", () =>
          batch.call(db, reports.map(report =>
            db.prepare(FINISH_REPORT).bind(state, report.version, report.code, report.context)))));
      },
    }));
  }
}
