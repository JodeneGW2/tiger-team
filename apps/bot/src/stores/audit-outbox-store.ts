import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { AdminEffectState } from "@tiger/core/lifecycle/admin-operation";
import { D1Failed, tryD1 } from "./d1.ts";
import { JobsStore, type CreateJobInput, type CreatedJob, type JobRecord } from "./jobs-store.ts";
import type { AuditGuard } from "./operation-journal-store.ts";

const decodeEffectState = Schema.decodeUnknownSync(AdminEffectState);

const withOperation = (operation: string) => (error: D1Failed): D1Failed =>
  new D1Failed({ operation, cause: error.cause });

export type AuditResult = "applied" | "failed" | "uncertain" | "skipped";

export type AuditKind = "change" | "undo";

export interface AuditEntry {
  readonly requestId: string;
  readonly step: number;
  readonly kind: AuditKind;
  readonly result: AuditResult;
  readonly line: string;
}

export interface OutboxRow {
  readonly id: string;
  readonly request_id: string;
  readonly line: string;
  readonly created_at: string;
  readonly job_id: string | null;
  readonly attempts: number;
}

export interface StepEffectRow {
  readonly state: string;
  readonly kind: string | null;
}

export interface RequestStepRow {
  readonly step: number;
  readonly state: string;
  readonly resource_id: string | null;
  readonly result: string | null;
}

export interface ReplyTargetRow {
  readonly reply_id: string | null;
  readonly channel_id: string;
  readonly reply_job_id: string | null;
}

const AUDIT_ACTOR = { member_id: "discord-admin" } as const;

export function prepareAuditEntryStatement(
  db: D1Database,
  entry: AuditEntry,
  now: string,
  guard?: AuditGuard | undefined,
): D1PreparedStatement {
  return db.prepare(`INSERT OR IGNORE INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard?.sql ?? "1"}`)
    .bind(`${entry.requestId}:${entry.step}:${entry.kind}`, entry.requestId, entry.step, entry.kind, entry.result, `${entry.requestId}.${entry.step}`, entry.line.slice(0, 1_900), now, ...guard?.binds ?? []);
}

export class AuditOutboxStore extends Context.Service<AuditOutboxStore, {
  readonly readStepEffects: (message: string, step: number) => Effect.Effect<readonly StepEffectRow[], D1Failed>;
  readonly readRequestSteps: (message: string) => Effect.Effect<readonly RequestStepRow[], D1Failed>;
  readonly readUndoneSteps: (message: string) => Effect.Effect<readonly number[], D1Failed>;
  readonly hasUndoneStep: (message: string, step: number) => Effect.Effect<boolean, D1Failed>;
  readonly isFromDm: (requestId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readReplyTarget: (requestId: string) => Effect.Effect<ReplyTargetRow | null, D1Failed>;
  readonly getJob: (id: string) => Effect.Effect<JobRecord | null, D1Failed>;
  readonly createJob: (input: CreateJobInput) => Effect.Effect<CreatedJob, D1Failed>;
  readonly markDelivered: (id: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly recordJob: (id: string, jobId: string, attempts: number) => Effect.Effect<void, D1Failed>;
  readonly pendingFor: (requestId: string) => Effect.Effect<OutboxRow[], D1Failed>;
  readonly pendingBatch: () => Effect.Effect<OutboxRow[], D1Failed>;
}>()("tiger/bot/AuditOutboxStore") {
  static layer(db: D1Database): Layer.Layer<AuditOutboxStore, never, JobsStore> {
    return Layer.effect(AuditOutboxStore, Effect.map(JobsStore, jobs => AuditOutboxStore.of({
      readStepEffects: (message, step) => tryD1("audit-outbox.readStepEffects", async () =>
        (await db.prepare("SELECT state, json_extract(snapshot, '$.kind') AS kind FROM discord_admin_effects WHERE message_id = ? AND step = ?")
          .bind(message, step).all<StepEffectRow>()).results.map(row => ({ state: decodeEffectState(row.state), kind: row.kind }))),
      readRequestSteps: message => tryD1("audit-outbox.readRequestSteps", async () =>
        (await db.prepare("SELECT step, state, resource_id, result FROM discord_admin_steps WHERE message_id = ?")
          .bind(message).all<RequestStepRow>()).results),
      readUndoneSteps: message => tryD1("audit-outbox.readUndoneSteps", async () =>
        (await db.prepare("SELECT DISTINCT step FROM discord_admin_undo_effects WHERE message_id = ? AND state = 'done'")
          .bind(message).all<{ readonly step: number }>()).results.map(item => item.step)),
      hasUndoneStep: (message, step) => tryD1("audit-outbox.hasUndoneStep", async () =>
        await db.prepare("SELECT 1 AS done FROM discord_admin_undo_effects WHERE message_id = ? AND step = ? AND state = 'done' LIMIT 1")
          .bind(message, step).first() !== null),
      isFromDm: requestId => tryD1("audit-outbox.isFromDm", async () =>
        await db.prepare("SELECT 1 FROM bot_requests r JOIN dm_channels d ON d.channel_id = r.channel_id WHERE r.message_id = ?")
          .bind(requestId).first() !== null),
      readReplyTarget: requestId => tryD1("audit-outbox.readReplyTarget", () =>
        db.prepare("SELECT b.reply_id, b.channel_id, a.reply_job_id FROM bot_requests b JOIN discord_admin_requests a ON a.message_id = b.message_id WHERE b.message_id = ?")
          .bind(requestId).first<ReplyTargetRow>()),
      getJob: id => jobs.get(AUDIT_ACTOR, { id }).pipe(Effect.mapError(withOperation("audit-outbox.getJob"))),
      createJob: input => jobs.create(AUDIT_ACTOR, input).pipe(Effect.mapError(withOperation("audit-outbox.createJob"))),
      markDelivered: (id, now) => Effect.asVoid(tryD1("audit-outbox.markDelivered", () =>
        db.prepare("UPDATE audit_outbox SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL").bind(now, id).run())),
      recordJob: (id, jobId, attempts) => Effect.asVoid(tryD1("audit-outbox.recordJob", () =>
        db.prepare("UPDATE audit_outbox SET job_id = ?, attempts = ? WHERE id = ? AND delivered_at IS NULL").bind(jobId, attempts, id).run())),
      pendingFor: requestId => tryD1("audit-outbox.pendingFor", async () =>
        (await db.prepare("SELECT id, request_id, line, created_at, job_id, attempts FROM audit_outbox WHERE request_id = ? AND delivered_at IS NULL ORDER BY step, kind")
          .bind(requestId).all<OutboxRow>()).results),
      pendingBatch: () => tryD1("audit-outbox.pendingBatch", async () =>
        (await db.prepare("SELECT id, request_id, line, created_at, job_id, attempts FROM audit_outbox WHERE delivered_at IS NULL ORDER BY created_at, request_id, step, kind LIMIT 100")
          .all<OutboxRow>()).results),
    })));
  }
}
