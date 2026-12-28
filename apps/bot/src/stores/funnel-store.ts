import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { D1Failed, tryD1 } from "./d1.ts";
import { prepareScheduledReportJobStatement } from "./jobs-store.ts";

export class FunnelStoreError extends Data.TaggedError("FunnelStoreError")<{
  readonly message: string;
}> {}

export type FunnelOutcome = "open" | "accepted" | "declined" | "withdrawn";

export interface FunnelDraftRow {
  readonly answers: string;
  readonly followup: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly expires_at: string;
}

export interface FunnelApplicationRow {
  readonly id: number;
  readonly status: string;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly decided_at: string | null;
  readonly unclaimed_at: string | null;
  readonly archived_at: string | null;
}

export interface FunnelRecordRow {
  readonly application_id: number;
  readonly started_at: string | null;
  readonly submitted_at: string;
  readonly outcome: FunnelOutcome;
  readonly decided_at: string | null;
}

export interface StoredApplicationStatsRow {
  readonly answers: string;
  readonly status: string;
  readonly archived_at: string | null;
}

export interface FunnelTotalsRow {
  readonly drafts: number;
  readonly submitted: number;
}

export interface CommitScheduledReportInput {
  readonly key: string;
  readonly stored: string;
  readonly following: string;
  readonly jobId: string;
  readonly payload: string;
  readonly now: string;
}

interface FunnelDecision {
  readonly outcome: FunnelOutcome;
  readonly decidedAt: string | null;
}

function outcomeOf(row: FunnelApplicationRow): FunnelDecision {
  if (row.status === "accepted") return { outcome: "accepted", decidedAt: row.decided_at };

  if (row.archived_at !== null || row.status === "unclaimed") {
    return { outcome: "withdrawn", decidedAt: row.archived_at ?? row.unclaimed_at ?? row.decided_at };
  }

  if (row.status === "declined") return { outcome: "declined", decidedAt: row.decided_at };

  return { outcome: "open", decidedAt: null };
}

export interface FunnelService {
  readonly readState: (key: string) => Effect.Effect<string | null, D1Failed>;
  readonly seedState: (key: string, value: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly readDrafts: () => Effect.Effect<readonly FunnelDraftRow[], D1Failed>;
  readonly recordApplications: (now: string) => Effect.Effect<readonly FunnelRecordRow[], D1Failed>;
  readonly assertBatch: () => Effect.Effect<void, D1Failed>;
  readonly commitScheduledReport: (input: CommitScheduledReportInput) => Effect.Effect<boolean, D1Failed>;
  readonly readApplicationsForStats: (from: string) => Effect.Effect<readonly StoredApplicationStatsRow[], D1Failed>;
  readonly readFunnelTotals: (from: string) => Effect.Effect<FunnelTotalsRow, D1Failed>;
}

export class FunnelStore extends Context.Service<FunnelStore, FunnelService>()("tiger/bot/FunnelStore") {
  static layer(db: D1Database): Layer.Layer<FunnelStore> {
    return Layer.succeed(FunnelStore, FunnelStore.of({
      readState: key => tryD1("funnel.readState", async () =>
        (await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ readonly value: string }>())?.value ?? null),

      seedState: (key, value, now) => tryD1("funnel.seedState", async () => {
        await db.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance') ON CONFLICT(key) DO NOTHING")
          .bind(key, value, now).run();
      }),

      readDrafts: () => tryD1("funnel.readDrafts", async () =>
        (await db.prepare("SELECT answers, followup, created_at, updated_at, expires_at FROM application_drafts").all<FunnelDraftRow>()).results),

      recordApplications: now => tryD1("funnel.recordApplications", async () => {
        const live = await db.prepare("SELECT id, status, created_at, started_at, decided_at, unclaimed_at, archived_at FROM applications").all<FunnelApplicationRow>();

        for (const row of live.results) {
          const { outcome, decidedAt } = outcomeOf(row);

          await db.prepare(`
      INSERT INTO funnel_records (application_id, started_at, submitted_at, outcome, decided_at, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(application_id) DO UPDATE SET
        started_at = COALESCE(excluded.started_at, funnel_records.started_at),
        outcome = excluded.outcome, decided_at = excluded.decided_at, recorded_at = excluded.recorded_at
    `).bind(row.id, row.started_at, row.created_at, outcome, decidedAt, now).run();
        }

        return (await db.prepare("SELECT application_id, started_at, submitted_at, outcome, decided_at FROM funnel_records").all<FunnelRecordRow>()).results;
      }),

      assertBatch: () => db.batch === undefined
        ? Effect.fail(new D1Failed({ operation: "funnel.assertBatch", cause: new FunnelStoreError({ message: "D1 batch is required for the funnel report" }) }))
        : Effect.void,

      commitScheduledReport: input => {
        const runBatch = db.batch?.bind(db);

        if (runBatch === undefined) {
          return Effect.fail(new D1Failed({ operation: "funnel.commitScheduledReport", cause: new FunnelStoreError({ message: "D1 batch is required for the funnel report" }) }));
        }

        return tryD1("funnel.commitScheduledReport", async () => {
          const due = "key = ? AND json_extract(value, '$.next_at') = ?";

          const [inserted] = await runBatch([
            prepareScheduledReportJobStatement(db, {
              jobId: input.jobId,
              payload: input.payload,
              now: input.now,
              dueSql: due,
              key: input.key,
              stored: input.stored,
            }),
            db.prepare(`UPDATE settings SET value = ?, updated_at = ? WHERE ${due}`)
              .bind(JSON.stringify({ next_at: input.following }), input.now, input.key, input.stored),
          ]);

          return inserted?.meta.changes === 1;
        });
      },

      readApplicationsForStats: from => tryD1("funnel.readApplicationsForStats", async () =>
        (await db.prepare("SELECT answers, status, archived_at FROM applications WHERE created_at >= ?").bind(from).all<StoredApplicationStatsRow>()).results),

      readFunnelTotals: from => tryD1("funnel.readFunnelTotals", async () => {
        const [drafts, submitted] = await Promise.all([
          db.prepare("SELECT COUNT(*) AS n FROM application_drafts WHERE created_at >= ?").bind(from).first<{ readonly n: number }>(),

          db.prepare(`
    SELECT COUNT(*) AS n FROM (
      SELECT id AS application_id, COALESCE(started_at, created_at) AS opened_at FROM applications
      UNION ALL
      SELECT application_id, COALESCE(started_at, submitted_at) FROM funnel_records WHERE application_id NOT IN (SELECT id FROM applications)
    ) WHERE opened_at >= ?
  `).bind(from).first<{ readonly n: number }>(),
        ]);

        return { drafts: drafts?.n ?? 0, submitted: submitted?.n ?? 0 };
      }),
    }));
  }
}
