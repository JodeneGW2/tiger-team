import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type D1Failed, tryD1 } from "./d1.ts";

export interface InsertAddonReportInput {
  readonly messageId: string;
  readonly authorId: string;
  readonly now: string;
  readonly since: string;
  readonly authorLimit: number;
  readonly totalLimit: number;
}

export interface AddonReportStateRow {
  readonly state: string;
  readonly retry_until: string | null;
}

export interface ClaimAddonReportInput {
  readonly owner: string;
  readonly leaseUntil: string;
  readonly deadline: string;
  readonly messageId: string;
  readonly expectedRetryUntil: string | null;
  readonly now: string;
}

export interface FinishAddonReportInput {
  readonly state: "sent" | "failed" | "pending";
  readonly retryUntil: string | null;
  readonly messageId: string;
  readonly owner: string;
}

export interface AddonReportService {
  readonly isActiveMember: (authorId: string) => Effect.Effect<boolean, D1Failed>;
  readonly insertReport: (input: InsertAddonReportInput) => Effect.Effect<number, D1Failed>;
  readonly readReport: (messageId: string) => Effect.Effect<AddonReportStateRow | null, D1Failed>;
  readonly failExpiredReport: (messageId: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly claimReport: (input: ClaimAddonReportInput) => Effect.Effect<boolean, D1Failed>;
  readonly finishReport: (input: FinishAddonReportInput) => Effect.Effect<void, D1Failed>;
}

const INSERT_REPORT_SQL = `INSERT INTO addon_reports (message_id, author_id, created_at, state)
    VALUES (?, ?, ?, CASE WHEN (SELECT COUNT(*) FROM addon_reports WHERE author_id = ? AND created_at >= ? AND state <> 'limited') < ?
      AND (SELECT COUNT(*) FROM addon_reports WHERE created_at >= ? AND state <> 'limited') < ? THEN 'pending' ELSE 'limited' END)
    ON CONFLICT(message_id) DO NOTHING`;

export class AddonReportStore extends Context.Service<AddonReportStore, AddonReportService>()("tiger/bot/AddonReportStore") {
  static layer(db: D1Database): Layer.Layer<AddonReportStore> {
    return Layer.succeed(AddonReportStore, AddonReportStore.of({
      isActiveMember: authorId => tryD1("addon-report.isActiveMember", async () =>
        await db.prepare("SELECT 1 FROM members WHERE id = ? AND left_at IS NULL").bind(authorId).first() !== null),

      insertReport: input => tryD1("addon-report.insertReport", async () =>
        (await db.prepare(INSERT_REPORT_SQL)
          .bind(input.messageId, input.authorId, input.now, input.authorId, input.since, input.authorLimit, input.since, input.totalLimit)
          .run()).meta.changes),

      readReport: messageId => tryD1("addon-report.readReport", () =>
        db.prepare("SELECT state, retry_until FROM addon_reports WHERE message_id = ?").bind(messageId).first<AddonReportStateRow>()),

      failExpiredReport: (messageId, now) => Effect.asVoid(tryD1("addon-report.failExpiredReport", () =>
        db.prepare("UPDATE addon_reports SET state = 'failed', owner = NULL, lease_until = NULL WHERE message_id = ? AND state = 'pending' AND retry_until <= ? AND (lease_until IS NULL OR lease_until <= ?)").bind(messageId, now, now).run())),

      claimReport: input => tryD1("addon-report.claimReport", async () =>
        (await db.prepare("UPDATE addon_reports SET owner = ?, lease_until = ?, retry_until = COALESCE(retry_until, ?) WHERE message_id = ? AND retry_until IS ? AND state = 'pending' AND (lease_until IS NULL OR lease_until <= ?)")
          .bind(input.owner, input.leaseUntil, input.deadline, input.messageId, input.expectedRetryUntil, input.now)
          .run()).meta.changes === 1),

      finishReport: input => Effect.asVoid(tryD1("addon-report.finishReport", () =>
        db.prepare("UPDATE addon_reports SET state = ?, owner = NULL, lease_until = NULL, retry_until = ? WHERE message_id = ? AND owner = ? AND state = 'pending'")
          .bind(input.state, input.retryUntil, input.messageId, input.owner)
          .run())),
    }));
  }
}
