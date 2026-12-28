import type { D1Database } from "@tiger/core/d1-types";
import {
  adminEffectStates,
  adminRequestStates,
  adminSourcesSql,
  adminTargetSql,
} from "@tiger/core/lifecycle/admin-operation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  prepareAppendRequestOperationStatement,
  prepareInsertApplyingRequestStatement,
  prepareInsertApplyingUndoRequestStatement,
  prepareSettleCallRequestStatement,
  type InsertApplyingRequestInput,
  type InsertApplyingUndoRequestInput,
  type SettleCallRequestInput,
} from "./admin-store.ts";
import { prepareAuditEntryStatement, type AuditEntry } from "./audit-outbox-store.ts";
import { tryD1, type D1Failed } from "./d1.ts";
import { heldWhere, prepareStepFailureEffectStatements, type JournalWriter } from "./operation-journal-store.ts";

const REQUEST_APPLYING_SQL = adminTargetSql(adminRequestStates, "insertApplying");

const EFFECT_OPEN_SQL = adminSourcesSql(adminEffectStates, "settleFailureUncertain");

export interface AdminCallRecord {
  readonly first_step: number;
  readonly steps: number;
  readonly result: string | null;
}

export interface AdminCallSettleFacts {
  readonly doneSteps: readonly number[];
  readonly effectKinds: readonly (string | null)[];
}

export interface InsertCallInput {
  readonly requestId: string;
  readonly callId: string;
  readonly firstStep: number;
  readonly steps: number;
  readonly now: string;
}

export interface FinishCallInput {
  readonly requestId: string;
  readonly callId: string;
  readonly result: string;
  readonly writer: JournalWriter;
}

export interface CloseFailedStepInput {
  readonly messageId: string;
  readonly step: number;
  readonly entry: AuditEntry;
  readonly now: string;
  readonly writer: JournalWriter;
}

export class AdminCallStore extends Context.Service<AdminCallStore, {
  readonly readCall: (requestId: string, callId: string) => Effect.Effect<AdminCallRecord | null, D1Failed>;
  readonly hasCall: (requestId: string, callId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readCallResult: (requestId: string, callId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readRequestOperation: (messageId: string) => Effect.Effect<string | null, D1Failed>;
  readonly insertApplyingRequest: (input: InsertApplyingRequestInput) => Effect.Effect<void, D1Failed>;
  readonly appendRequestOperation: (messageId: string, operation: string) => Effect.Effect<void, D1Failed>;
  readonly readApplyingOperation: (messageId: string) => Effect.Effect<string | null, D1Failed>;
  readonly insertCall: (input: InsertCallInput) => Effect.Effect<void, D1Failed>;
  readonly readSettleFacts: (messageId: string) => Effect.Effect<AdminCallSettleFacts, D1Failed>;
  readonly settleRequest: (input: SettleCallRequestInput) => Effect.Effect<boolean, D1Failed>;
  readonly finishCall: (input: FinishCallInput) => Effect.Effect<boolean, D1Failed>;
  readonly hasOpenStepEffect: (messageId: string, step: number) => Effect.Effect<boolean, D1Failed>;
  readonly closeFailedStep: (input: CloseFailedStepInput) => Effect.Effect<void, D1Failed>;
  readonly readRequestUndoOf: (messageId: string) => Effect.Effect<{ readonly undo_of: string | null } | null, D1Failed>;
  readonly hasOtherUndo: (changeId: string, requestId: string) => Effect.Effect<boolean, D1Failed>;
  readonly insertApplyingUndoRequest: (input: InsertApplyingUndoRequestInput) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/AdminCallStore") {
  static layer(db: D1Database): Layer.Layer<AdminCallStore> {
    return Layer.succeed(AdminCallStore, AdminCallStore.of({
      readCall: (requestId, callId) => tryD1("admin-call.readCall", () =>
        db.prepare("SELECT first_step, steps, result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").bind(requestId, callId).first<AdminCallRecord>()),
      hasCall: (requestId, callId) => tryD1("admin-call.hasCall", async () =>
        await db.prepare("SELECT 1 FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").bind(requestId, callId).first() !== null),
      readCallResult: (requestId, callId) => tryD1("admin-call.readCallResult", async () =>
        (await db.prepare("SELECT result FROM agent_admin_calls WHERE request_id = ? AND call_id = ?").bind(requestId, callId).first<{ readonly result: string | null }>())?.result ?? null),
      readRequestOperation: messageId => tryD1("admin-call.readRequestOperation", async () =>
        (await db.prepare("SELECT operation FROM discord_admin_requests WHERE message_id = ?").bind(messageId).first<{ readonly operation: string }>())?.operation ?? null),
      insertApplyingRequest: input => Effect.asVoid(tryD1("admin-call.insertApplyingRequest", () =>
        prepareInsertApplyingRequestStatement(db, input).run())),
      appendRequestOperation: (messageId, operation) => Effect.asVoid(tryD1("admin-call.appendRequestOperation", () =>
        prepareAppendRequestOperationStatement(db, messageId, operation).run())),
      readApplyingOperation: messageId => tryD1("admin-call.readApplyingOperation", async () =>
        (await db.prepare(`SELECT operation FROM discord_admin_requests WHERE message_id = ? AND state = ${REQUEST_APPLYING_SQL}`).bind(messageId).first<{ readonly operation: string }>())?.operation ?? null),
      insertCall: input => Effect.asVoid(tryD1("admin-call.insertCall", () =>
        db.prepare("INSERT OR IGNORE INTO agent_admin_calls (request_id, call_id, first_step, steps, created_at) VALUES (?, ?, ?, ?, ?)")
          .bind(input.requestId, input.callId, input.firstStep, input.steps, input.now).run())),
      readSettleFacts: messageId => Effect.all([
        tryD1("admin-call.readSettleFacts", async () =>
          (await db.prepare("SELECT step FROM discord_admin_steps WHERE message_id = ? AND state = 'done'").bind(messageId).all<{ readonly step: number }>()).results.map(item => item.step)),
        tryD1("admin-call.readSettleFacts", async () =>
          (await db.prepare("SELECT json_extract(snapshot, '$.kind') AS kind FROM discord_admin_effects WHERE message_id = ? AND done = 1").bind(messageId).all<{ readonly kind: string | null }>()).results.map(item => item.kind)),
      ], { concurrency: "unbounded" }).pipe(Effect.map(([doneSteps, effectKinds]) => ({ doneSteps, effectKinds }))),
      settleRequest: input => tryD1("admin-call.settleRequest", async () =>
        (await prepareSettleCallRequestStatement(db, input).run()).meta.changes === 1),
      finishCall: input => tryD1("admin-call.finishCall", async () => {
        const held = heldWhere(input.writer);

        return (await db.prepare(`UPDATE agent_admin_calls SET result = ? WHERE request_id = ? AND call_id = ? AND ${held.sql}`)
          .bind(input.result, input.requestId, input.callId, ...held.binds).run()).meta.changes === 1;
      }),
      hasOpenStepEffect: (messageId, step) => tryD1("admin-call.hasOpenStepEffect", async () =>
        await db.prepare(`SELECT 1 FROM discord_admin_effects WHERE message_id = ? AND step = ? AND done = 0 AND state IN (${EFFECT_OPEN_SQL}) LIMIT 1`).bind(messageId, step).first() !== null),
      closeFailedStep: input => {
        if (db.batch === undefined) return Effect.void;
        const batch = db.batch.bind(db);

        return Effect.asVoid(tryD1("admin-call.closeFailedStep", () => {
          const held = heldWhere(input.writer);

          return batch([
            ...prepareStepFailureEffectStatements(db, {
              messageId: input.messageId,
              step: input.step,
              now: input.now,
              writer: input.writer,
            }),
            prepareAuditEntryStatement(db, input.entry, input.now, held),
          ]);
        }));
      },
      readRequestUndoOf: messageId => tryD1("admin-call.readRequestUndoOf", () =>
        db.prepare("SELECT undo_of FROM discord_admin_requests WHERE message_id = ?").bind(messageId).first<{ readonly undo_of: string | null }>()),
      hasOtherUndo: (changeId, requestId) => tryD1("admin-call.hasOtherUndo", async () =>
        await db.prepare("SELECT 1 FROM discord_admin_requests WHERE undo_of = ? AND message_id != ?").bind(changeId, requestId).first() !== null),
      insertApplyingUndoRequest: input => Effect.asVoid(tryD1("admin-call.insertApplyingUndoRequest", () =>
        prepareInsertApplyingUndoRequestStatement(db, input).run())),
    }));
  }
}
