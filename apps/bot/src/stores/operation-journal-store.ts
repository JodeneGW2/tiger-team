import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import {
  AdminEffectState,
  adminEffectStates,
  adminSourcesSql,
  adminTargetSql,
} from "@tiger/core/lifecycle/admin-operation";
import { D1Failed, tryD1 } from "./d1.ts";

export type JournalState = AdminEffectState;

export interface JournalKey {
  readonly message: string;
  readonly step: number;
  readonly action: number;
}

export interface JournalWriter {
  readonly token: string;
}

export interface JournalEntry {
  readonly snapshot: string;
  readonly state: JournalState;
  readonly fence: string | null;
}

interface StoredEntry {
  readonly snapshot: string;
  readonly state: string;
  readonly fence: string | null;
}

export class JournalFenced extends Data.TaggedError("JournalFenced")<{
  readonly operation: string;
  readonly key: JournalKey;
}> {}

class JournalBatchRequired extends Data.TaggedError("JournalBatchRequired")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export interface PrepareEntryInput {
  readonly snapshot: string;
  readonly writer: JournalWriter;
  readonly now: string;
}

export interface TakeEntryInput {
  readonly from: { readonly state: JournalState; readonly fence: string | null };
  readonly to: "prepared" | "sending";
  readonly snapshot?: string | undefined;
  readonly writer: JournalWriter;
  readonly now: string;
}

export interface BeginSendingInput {
  readonly writer: JournalWriter;
  readonly now: string;
}

export interface CompleteEntryInput {
  readonly snapshot: string;
  readonly fence: string;
  readonly now: string;
  readonly with?: readonly D1PreparedStatement[] | undefined;
}

export interface ReopenEntryInput {
  readonly fence: string;
  readonly now: string;
}

export interface CloseEntryInput {
  readonly state: "failed" | "uncertain";
  readonly fence: string;
  readonly now: string;
}

export interface AuditGuard {
  readonly sql: string;
  readonly binds: readonly (string | number | null)[];
}

export interface UpsertPreparedOwnerEffectInput {
  readonly message: string;
  readonly step: number;
  readonly snapshot: string;
  readonly writer: JournalWriter;
  readonly now: string;
}

interface PrepareCommitOwnerEffectInput {
  readonly message: string;
  readonly step: number;
  readonly updatedAt: string;
  readonly writer: JournalWriter;
}

interface PrepareStepFailureEffectsInput {
  readonly messageId: string;
  readonly step: number;
  readonly now: string;
  readonly writer: JournalWriter;
}

const decodeEffectState = Schema.decodeUnknownSync(AdminEffectState);

const HELD = "EXISTS (SELECT 1 FROM discord_admin_lock WHERE id = 1 AND token = ?)";

const KEY = "message_id = ? AND step = ? AND action = ?";

const EFFECT_PREPARE_TARGET = adminTargetSql(adminEffectStates, "prepare");

const EFFECT_BEGIN_TARGET = adminTargetSql(adminEffectStates, "beginSending");

const EFFECT_BEGIN_SOURCE = adminSourcesSql(adminEffectStates, "beginSending");

const EFFECT_COMPLETE_TARGET = adminTargetSql(adminEffectStates, "complete");

const EFFECT_COMPLETE_SOURCES = adminSourcesSql(adminEffectStates, "complete");

const EFFECT_REOPEN_TARGET = adminTargetSql(adminEffectStates, "reopen");

const EFFECT_REOPEN_SOURCE = adminSourcesSql(adminEffectStates, "reopen");

const EFFECT_CLOSE_SOURCE = adminSourcesSql(adminEffectStates, "closeFailed");

const EFFECT_SETTLE_UNCERTAIN_TARGET = adminTargetSql(adminEffectStates, "settleFailureUncertain");

const EFFECT_SETTLE_UNCERTAIN_SOURCES = adminSourcesSql(adminEffectStates, "settleFailureUncertain");

const EFFECT_SETTLE_FAILED_TARGET = adminTargetSql(adminEffectStates, "settleFailureFailed");

const EFFECT_SETTLE_FAILED_SOURCE = adminSourcesSql(adminEffectStates, "settleFailureFailed");

const EFFECT_OWNER_PREPARE_TARGET = adminTargetSql(adminEffectStates, "ownerPrepare");

const EFFECT_OWNER_COMMIT_TARGET = adminTargetSql(adminEffectStates, "ownerCommit");

export function operationId(key: JournalKey): string {
  return `${key.message}.${key.step}.${key.action}`;
}

export function heldWhere(writer: JournalWriter) {
  return { sql: HELD, binds: [writer.token] };
}

export function prepareUpsertPreparedOwnerEffectStatement(
  db: D1Database,
  input: UpsertPreparedOwnerEffectInput,
): D1PreparedStatement {
  const key: JournalKey = { message: input.message, step: input.step, action: 0 };
  const held = heldWhere(input.writer);

  return db.prepare(`INSERT INTO discord_admin_effects (message_id, step, action, snapshot, state, fence, operation_id, updated_at)
    SELECT ?, ?, 0, ?, ${EFFECT_OWNER_PREPARE_TARGET}, ?, ?, ? WHERE ${held.sql}
    ON CONFLICT(message_id, step, action) DO UPDATE SET snapshot = excluded.snapshot, state = ${EFFECT_OWNER_PREPARE_TARGET}, fence = excluded.fence, updated_at = excluded.updated_at WHERE done = 0`)
    .bind(input.message, input.step, input.snapshot, input.writer.token, operationId(key), input.now, ...held.binds);
}

export function prepareCommitOwnerEffectStatement(
  db: D1Database,
  input: PrepareCommitOwnerEffectInput,
): D1PreparedStatement {
  return db.prepare(`UPDATE discord_admin_effects SET state = ${EFFECT_OWNER_COMMIT_TARGET}, done = 1, updated_at = ? WHERE message_id = ? AND step = ? AND action = 0 AND fence = ? AND changes() = 1`)
    .bind(input.updatedAt, input.message, input.step, input.writer.token);
}

export function prepareRequestFailureEffectStatements(
  db: D1Database,
  message: string,
  now: string,
  guard?: AuditGuard | undefined,
): readonly [D1PreparedStatement, D1PreparedStatement] {
  const where = `message_id = ? AND ${guard?.sql ?? "1"}`;
  const binds = [message, ...guard?.binds ?? []];

  return [
    db.prepare(`UPDATE discord_admin_effects SET state = ${EFFECT_SETTLE_UNCERTAIN_TARGET}, updated_at = ? WHERE done = 0 AND state IN (${EFFECT_SETTLE_UNCERTAIN_SOURCES}) AND ${where}`).bind(now, ...binds),
    db.prepare(`UPDATE discord_admin_effects SET state = ${EFFECT_SETTLE_FAILED_TARGET}, updated_at = ? WHERE state = ${EFFECT_SETTLE_FAILED_SOURCE} AND ${where}`).bind(now, ...binds),
  ] as const;
}

export function prepareStepFailureEffectStatements(
  db: D1Database,
  input: PrepareStepFailureEffectsInput,
): readonly [D1PreparedStatement, D1PreparedStatement] {
  const held = heldWhere(input.writer);

  return [
    db.prepare(`UPDATE discord_admin_effects SET state = ${EFFECT_SETTLE_UNCERTAIN_TARGET}, updated_at = ? WHERE message_id = ? AND step = ? AND done = 0 AND state IN (${EFFECT_SETTLE_UNCERTAIN_SOURCES}) AND ${held.sql}`)
      .bind(input.now, input.messageId, input.step, ...held.binds),
    db.prepare(`UPDATE discord_admin_effects SET state = ${EFFECT_SETTLE_FAILED_TARGET}, updated_at = ? WHERE message_id = ? AND step = ? AND state = ${EFFECT_SETTLE_FAILED_SOURCE} AND ${held.sql}`)
      .bind(input.now, input.messageId, input.step, ...held.binds),
  ] as const;
}

const requireChange = (
  operation: string,
  key: JournalKey,
  changes: number | undefined,
): Effect.Effect<void, JournalFenced> =>
  changes === 1 ? Effect.void : Effect.fail(new JournalFenced({ operation, key }));

export class OperationJournalStore extends Context.Service<OperationJournalStore, {
  readonly writerHolds: (writer: JournalWriter) => Effect.Effect<boolean, D1Failed>;
  readonly readEntry: (key: JournalKey) => Effect.Effect<JournalEntry | null, D1Failed>;
  readonly prepareEntry: (key: JournalKey, input: PrepareEntryInput) => Effect.Effect<void, D1Failed | JournalFenced>;
  readonly takeEntry: (key: JournalKey, input: TakeEntryInput) => Effect.Effect<void, D1Failed | JournalFenced>;
  readonly beginSending: (key: JournalKey, input: BeginSendingInput) => Effect.Effect<void, D1Failed | JournalFenced>;
  readonly completeEntry: (key: JournalKey, input: CompleteEntryInput) => Effect.Effect<void, D1Failed | JournalFenced>;
  readonly reopenEntry: (key: JournalKey, input: ReopenEntryInput) => Effect.Effect<void, D1Failed>;
  readonly closeEntry: (key: JournalKey, input: CloseEntryInput) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/OperationJournalStore") {
  static layer(db: D1Database): Layer.Layer<OperationJournalStore> {
    return Layer.succeed(OperationJournalStore, OperationJournalStore.of({
      writerHolds: writer => tryD1("operation-journal.writerHolds", async () =>
        await db.prepare("SELECT 1 AS held FROM discord_admin_lock WHERE id = 1 AND token = ?").bind(writer.token).first() !== null),
      readEntry: key => tryD1("operation-journal.readEntry", async () => {
        const row = await db.prepare(`SELECT snapshot, state, fence FROM discord_admin_effects WHERE ${KEY}`)
          .bind(key.message, key.step, key.action).first<StoredEntry>();

        return row === null ? null : { snapshot: row.snapshot, state: decodeEffectState(row.state), fence: row.fence };
      }),
      prepareEntry: (key, input) => {
        const held = heldWhere(input.writer);

        return tryD1("operation-journal.prepareEntry", () =>
          db.prepare(`INSERT INTO discord_admin_effects (message_id, step, action, snapshot, state, fence, operation_id, updated_at)
    SELECT ?, ?, ?, ?, ${EFFECT_PREPARE_TARGET}, ?, ?, ? WHERE ${held.sql}`)
            .bind(key.message, key.step, key.action, input.snapshot, input.writer.token, operationId(key), input.now, ...held.binds).run()).pipe(
          Effect.flatMap(saved => requireChange("operation-journal.prepareEntry", key, saved.meta.changes)),
        );
      },
      takeEntry: (key, input) => {
        const held = heldWhere(input.writer);

        return tryD1("operation-journal.takeEntry", () =>
          db.prepare(`UPDATE discord_admin_effects SET state = ?, fence = ?, operation_id = ?, updated_at = ?, snapshot = COALESCE(?, snapshot)
    WHERE ${KEY} AND done = 0 AND state = ? AND fence IS ? AND ${held.sql}`)
            .bind(input.to, input.writer.token, operationId(key), input.now, input.snapshot ?? null, key.message, key.step, key.action, input.from.state, input.from.fence, ...held.binds).run()).pipe(
          Effect.flatMap(taken => requireChange("operation-journal.takeEntry", key, taken.meta.changes)),
        );
      },
      beginSending: (key, input) => {
        const held = heldWhere(input.writer);

        return tryD1("operation-journal.beginSending", () =>
          db.prepare(`UPDATE discord_admin_effects SET state = ${EFFECT_BEGIN_TARGET}, updated_at = ? WHERE ${KEY} AND state = ${EFFECT_BEGIN_SOURCE} AND fence = ? AND ${held.sql}`)
            .bind(input.now, key.message, key.step, key.action, input.writer.token, ...held.binds).run()).pipe(
          Effect.flatMap(begun => requireChange("operation-journal.beginSending", key, begun.meta.changes)),
        );
      },
      completeEntry: (key, input) => {
        if (db.batch === undefined) {
          return Effect.fail(new D1Failed({
            operation: "operation-journal.completeEntry",
            cause: new JournalBatchRequired({
              operation: "operation-journal.completeEntry",
              reason: "D1 batch is required for the operation journal",
            }),
          }));
        }

        const batch = db.batch.bind(db);

        return tryD1("operation-journal.completeEntry", () => batch([
          db.prepare(`UPDATE discord_admin_effects SET state = ${EFFECT_COMPLETE_TARGET}, done = 1, snapshot = ?, updated_at = ? WHERE ${KEY} AND state IN (${EFFECT_COMPLETE_SOURCES}) AND fence = ?`)
            .bind(input.snapshot, input.now, key.message, key.step, key.action, input.fence),
          ...input.with ?? [],
        ])).pipe(
          Effect.flatMap(results => requireChange("operation-journal.completeEntry", key, results[0]?.meta.changes)),
        );
      },
      reopenEntry: (key, input) => Effect.asVoid(tryD1("operation-journal.reopenEntry", () =>
        db.prepare(`UPDATE discord_admin_effects SET state = ${EFFECT_REOPEN_TARGET}, updated_at = ? WHERE ${KEY} AND state = ${EFFECT_REOPEN_SOURCE} AND fence = ?`)
          .bind(input.now, key.message, key.step, key.action, input.fence).run())),
      closeEntry: (key, input) => Effect.asVoid(tryD1("operation-journal.closeEntry", () =>
        db.prepare(`UPDATE discord_admin_effects SET state = ?, updated_at = ? WHERE ${KEY} AND state = ${EFFECT_CLOSE_SOURCE} AND fence = ?`)
          .bind(input.state, input.now, key.message, key.step, key.action, input.fence).run())),
    }));
  }
}
