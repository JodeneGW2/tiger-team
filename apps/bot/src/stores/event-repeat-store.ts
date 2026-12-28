import type { D1Database } from "@tiger/core/d1-types";
import { positiveInt } from "@tiger/core/schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { tryD1, tryD1Sync, type D1Failed } from "./d1.ts";

const EVENT_ID_PATTERN = /^[a-f0-9]{16}$/u;

const CHANNEL_ID_PATTERN = /^\d{17,20}$/u;

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;

const STATES_PATTERN = /^[usmdc]{2,52}$/u;

const repeatRowSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(EVENT_ID_PATTERN)),
  creator_id: Schema.String.check(Schema.isMinLength(1)),
  channel_id: Schema.String.check(Schema.isPattern(CHANNEL_ID_PATTERN)),
  key_digest: Schema.String.check(Schema.isPattern(DIGEST_PATTERN)),
  input_digest: Schema.String.check(Schema.isPattern(DIGEST_PATTERN)),
  input_json: Schema.NullOr(Schema.String),
  occurrence_ids_json: Schema.String,
  occurrence_states: Schema.String.check(Schema.isPattern(STATES_PATTERN)),
  total_count: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 52 })),
  saved_count: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 52 })),
  missing_count: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 52 })),
  scan_index: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 52 })),
  first_starts_at: Schema.String.check(Schema.isMinLength(1)),
  status: Schema.Literals(["pending", "retry_required", "completed", "expired", "deleted", "conflict", "dismissed"]),
  reconcile_due_at: Schema.NullOr(Schema.Int),
  lease_owner: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  lease_until: Schema.NullOr(Schema.Int),
  revision: positiveInt,
  created_at: Schema.String.check(Schema.isMinLength(1)),
  updated_at: Schema.String.check(Schema.isMinLength(1)),
});

const decodeRepeatRow = Schema.decodeUnknownSync(repeatRowSchema);

const decodeRepeatRowOption = Schema.decodeUnknownOption(repeatRowSchema);

const decodeRepeatRows = Schema.decodeUnknownSync(Schema.Array(repeatRowSchema));

export type RepeatRow = typeof repeatRowSchema.Type;

const confirmedLeaseRowSchema = Schema.Struct({
  lease_until: Schema.Int,
  first_starts_at: Schema.String.check(Schema.isMinLength(1)),
});

const decodeConfirmedLeaseRowOption = Schema.decodeUnknownOption(confirmedLeaseRowSchema);

export type ConfirmedRepeatLeaseRow = typeof confirmedLeaseRowSchema.Type;

const REPEAT_COLUMNS = `id, creator_id, channel_id, key_digest, input_digest, input_json,
  occurrence_ids_json, occurrence_states, total_count, saved_count, missing_count,
  scan_index, first_starts_at, status, reconcile_due_at, lease_owner, lease_until,
  revision, created_at, updated_at`;

const READ_ROW_SQL = `SELECT ${REPEAT_COLUMNS} FROM event_repeat_creates WHERE id = ?`;

const RELEASE_LEASE_SQL = `UPDATE event_repeat_creates
    SET lease_owner = NULL,
        lease_until = NULL,
        reconcile_due_at = CASE
          WHEN reconcile_due_at IS NULL OR ? IS NULL THEN reconcile_due_at
          WHEN reconcile_due_at > ? THEN ?
          ELSE reconcile_due_at
        END,
        revision = revision + 1,
        updated_at = ?
    WHERE id = ? AND lease_owner = ?`;

const INSERT_REPEAT_SQL = `INSERT OR IGNORE INTO event_repeat_creates (
        id, creator_id, channel_id, key_digest, input_digest, input_json,
        occurrence_ids_json, occurrence_states, total_count, saved_count, missing_count,
        scan_index, first_starts_at, status, reconcile_due_at, lease_owner, lease_until,
        revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, 'pending', ?, ?, ?, 1, ?, ?)`;

const REPLACE_PRE_MIGRATION_SQL = `UPDATE event_repeat_creates
            SET channel_id = ?, input_digest = ?, input_json = ?, occurrence_ids_json = ?,
                occurrence_states = ?, total_count = ?, saved_count = 1, missing_count = 0,
                scan_index = 1, first_starts_at = ?, status = 'pending', reconcile_due_at = ?,
                lease_owner = ?, lease_until = ?, revision = revision + 1, updated_at = ?
            WHERE id = ? AND revision = ? AND saved_count = 0
              AND status IN ('pending', 'retry_required', 'conflict')
              AND (lease_until IS NULL OR lease_until <= ?)`;

const writableStatusClause = (resumed: boolean): string =>
  resumed ? "status IN ('pending', 'retry_required')" : "status NOT IN ('completed', 'dismissed')";

const DELETE_UNSAVED_SQL = `DELETE FROM event_repeat_creates
        WHERE id = ? AND status = 'pending' AND saved_count = 0 AND key_digest = ? AND input_digest = ? AND lease_owner = ?`;

const MARK_TERMINAL_SQL = `UPDATE event_repeat_creates
        SET status = ?, occurrence_states = ?, saved_count = ?, missing_count = 0,
            scan_index = 0, input_json = NULL, reconcile_due_at = NULL,
            lease_owner = NULL, lease_until = NULL,
            revision = revision + 1, updated_at = ?
        WHERE id = ? AND lease_owner = ? AND status IN ('pending', 'retry_required')`;

const MARK_RETRY_SQL = `UPDATE event_repeat_creates
      SET status = 'retry_required', occurrence_states = ?, saved_count = ?, missing_count = 0,
          scan_index = 0, reconcile_due_at = ?, lease_owner = NULL, lease_until = NULL,
          revision = revision + 1, updated_at = ?
      WHERE id = ? AND lease_owner = ? AND status IN ('pending', 'retry_required') AND saved_count <= ?
        AND (? = 0 OR owner_confirmed = 0)`;

const LIST_OPEN_SQL = `SELECT ${REPEAT_COLUMNS} FROM event_repeat_creates
        WHERE status IN ('pending', 'retry_required')
          AND channel_id IN (SELECT value FROM json_each(?1))
          AND julianday(first_starts_at) >= julianday(?2) - 0.00002
        ORDER BY first_starts_at ASC, id ASC
        LIMIT ?3`;

const LIST_ALL_SQL = `SELECT ${REPEAT_COLUMNS} FROM event_repeat_creates
        WHERE channel_id IN (SELECT value FROM json_each(?1))
        ORDER BY updated_at DESC, id ASC
        LIMIT ?2`;

const DISMISS_SQL = `UPDATE event_repeat_creates
    SET status = 'dismissed', input_json = NULL, reconcile_due_at = NULL,
        lease_owner = NULL, lease_until = NULL,
        revision = revision + 1, updated_at = ?
    WHERE id = ?
      AND status NOT IN ('completed', 'dismissed')
      AND (lease_until IS NULL OR lease_until <= ?)`;

const DEFER_BATCH_SQL = `UPDATE event_repeat_creates
    SET reconcile_due_at = ?, lease_owner = NULL, lease_until = NULL,
        revision = revision + 1, updated_at = ?
    WHERE id = ? AND revision = ? AND status IN ('pending', 'retry_required')
      AND (lease_until IS NULL OR lease_until <= ?)`;

const RECONCILE_TERMINAL_SQL = `UPDATE event_repeat_creates
      SET status = ?, occurrence_states = ?, saved_count = ?, missing_count = ?,
          scan_index = 0, input_json = NULL, reconcile_due_at = NULL,
          lease_owner = NULL, lease_until = NULL,
          revision = revision + 1, updated_at = ?
      WHERE id = ? AND revision = ? AND status IN ('pending', 'retry_required')
        AND (lease_until IS NULL OR lease_until <= ?)`;

const RECONCILE_PROGRESS_SQL = `UPDATE event_repeat_creates
    SET status = ?, occurrence_states = ?, saved_count = ?, missing_count = ?,
        scan_index = ?, reconcile_due_at = ?, lease_owner = NULL, lease_until = NULL,
        revision = revision + 1, updated_at = ?
    WHERE id = ? AND revision = ? AND status IN ('pending', 'retry_required')
      AND (lease_until IS NULL OR lease_until <= ?)`;

const PRUNE_SQL = `DELETE FROM event_repeat_creates
      WHERE id IN (
        SELECT id FROM event_repeat_creates
        WHERE reconcile_due_at IS NULL
          AND (lease_until IS NULL OR lease_until <= ?)
          AND updated_at <= ?
        ORDER BY updated_at, id
        LIMIT ?
      )`;

const LIST_DUE_SQL = `SELECT ${REPEAT_COLUMNS} FROM event_repeat_creates
      WHERE reconcile_due_at <= ?
        AND (lease_until IS NULL OR lease_until <= ?)
      ORDER BY reconcile_due_at, id
      LIMIT ?`;

interface RepeatCreateFields {
  readonly id: string;
  readonly channelId: string;
  readonly inputDigest: string;
  readonly inputJson: string;
  readonly occurrenceIdsJson: string;
  readonly occurrenceStates: string;
  readonly totalCount: number;
  readonly firstStartsAt: string;
  readonly leaseOwner: string;
  readonly leaseUntil: number;
  readonly nowIso: string;
}

export interface InsertRepeatInput extends RepeatCreateFields {
  readonly creatorId: string;
  readonly keyDigest: string;
}

export interface ReplacePreMigrationInput extends RepeatCreateFields {
  readonly revision: number;
  readonly nowMs: number;
}

export interface AcquireRepeatLeaseInput {
  readonly id: string;
  readonly creatorId: string;
  readonly keyDigest: string;
  readonly inputDigest: string;
  readonly channelId: string;
  readonly resumed: boolean;
  readonly leaseOwner: string;
  readonly leaseUntil: number;
  readonly nowIso: string;
  readonly nowMs: number;
}

export interface ConfirmRepeatLeaseInput {
  readonly batchId: string;
  readonly leaseOwner: string;
  readonly resumed: boolean;
  readonly nowMs: number;
  readonly nowIso: string;
  readonly renewBefore: number;
  readonly nextLeaseUntil: number;
  readonly scope?: { readonly eventId: string; readonly creatorId: string; readonly channelId: string } | undefined;
}

export interface ConfirmRepeatLeaseOutput {
  readonly changes: number;
  readonly row: Option.Option<ConfirmedRepeatLeaseRow>;
}

export class EventRepeatStore extends Context.Service<EventRepeatStore, {
  readonly readRawRow: (id: string) => Effect.Effect<RepeatRow | null, D1Failed>;
  readonly releaseLease: (id: string, leaseOwner: string, nowIso: string, due: number | null) => Effect.Effect<void, D1Failed>;
  readonly insertIgnore: (input: InsertRepeatInput) => Effect.Effect<boolean, D1Failed>;
  readonly replacePreMigration: (input: ReplacePreMigrationInput) => Effect.Effect<boolean, D1Failed>;
  readonly acquireLease: (input: AcquireRepeatLeaseInput) => Effect.Effect<boolean, D1Failed>;
  readonly confirmLease: (input: ConfirmRepeatLeaseInput) => Effect.Effect<ConfirmRepeatLeaseOutput, D1Failed>;
  readonly markCompleted: (states: string, totalCount: number, nowIso: string, id: string, leaseOwner: string) => Effect.Effect<boolean, D1Failed>;
  readonly deleteUnsaved: (id: string, keyDigest: string, inputDigest: string, leaseOwner: string) => Effect.Effect<boolean, D1Failed>;
  readonly markTerminal: (status: "deleted" | "conflict", states: string, savedCount: number, nowIso: string, id: string, leaseOwner: string) => Effect.Effect<boolean, D1Failed>;
  readonly markRetry: (states: string, savedCount: number, nowMs: number, nowIso: string, id: string, leaseOwner: string, uncertain: boolean) => Effect.Effect<boolean, D1Failed>;
  readonly listOpen: (channelsJson: string, nowIso: string, limit: number) => Effect.Effect<readonly RepeatRow[], D1Failed>;
  readonly listAll: (channelsJson: string, limit: number) => Effect.Effect<readonly RepeatRow[], D1Failed>;
  readonly dismiss: (nowIso: string, id: string, nowMs: number) => Effect.Effect<boolean, D1Failed>;
  readonly deferBatch: (dueAt: number, nowIso: string, id: string, revision: number, nowMs: number) => Effect.Effect<void, D1Failed>;
  readonly reconcileTerminal: (status: "deleted" | "conflict", states: string, savedCount: number, missingCount: number, nowIso: string, id: string, revision: number, nowMs: number) => Effect.Effect<void, D1Failed>;
  readonly reconcileCompleted: (states: string, savedCount: number, nowIso: string, id: string, revision: number, nowMs: number) => Effect.Effect<void, D1Failed>;
  readonly reconcileExpired: (states: string, savedCount: number, missingCount: number, nowIso: string, id: string, revision: number, nowMs: number) => Effect.Effect<void, D1Failed>;
  readonly reconcileRetry: (states: string, savedCount: number, missingCount: number, nextDue: number, nowIso: string, id: string, revision: number, nowMs: number) => Effect.Effect<void, D1Failed>;
  readonly reconcileProgress: (status: string, states: string, savedCount: number, missingCount: number, scanIndex: number, nextDue: number, nowIso: string, id: string, revision: number, nowMs: number) => Effect.Effect<void, D1Failed>;
  readonly prune: (nowMs: number, cutoffIso: string, limit: number) => Effect.Effect<number, D1Failed>;
  readonly listDue: (nowMs: number, limit: number) => Effect.Effect<readonly Option.Option<RepeatRow>[], D1Failed>;
}>()("tiger/bot/EventRepeatStore") {
  static layer(db: D1Database): Layer.Layer<EventRepeatStore> {
    return Layer.succeed(EventRepeatStore, EventRepeatStore.of({
      readRawRow: id => Effect.flatMap(
        tryD1("event-repeat.readRawRow", () => db.prepare(READ_ROW_SQL).bind(id).first()),
        raw => raw === null
          ? Effect.succeed(null)
          : tryD1Sync("event-repeat.parseRecord", () => decodeRepeatRow(raw)),
      ),

      releaseLease: (id, leaseOwner, nowIso, due) => Effect.asVoid(tryD1("event-repeat.releaseLease", () =>
        db.prepare(RELEASE_LEASE_SQL).bind(due, due, due, nowIso, id, leaseOwner).run())),

      insertIgnore: input => tryD1("event-repeat.insertIgnore", async () =>
        (await db.prepare(INSERT_REPEAT_SQL).bind(
          input.id, input.creatorId, input.channelId, input.keyDigest, input.inputDigest, input.inputJson,
          input.occurrenceIdsJson, input.occurrenceStates, input.totalCount, input.firstStartsAt,
          input.leaseUntil, input.leaseOwner, input.leaseUntil, input.nowIso, input.nowIso,
        ).run()).meta.changes === 1),

      replacePreMigration: input => tryD1("event-repeat.replacePreMigration", async () =>
        (await db.prepare(REPLACE_PRE_MIGRATION_SQL).bind(
          input.channelId, input.inputDigest, input.inputJson, input.occurrenceIdsJson,
          input.occurrenceStates, input.totalCount, input.firstStartsAt, input.leaseUntil,
          input.leaseOwner, input.leaseUntil, input.nowIso, input.id, input.revision, input.nowMs,
        ).run()).meta.changes === 1),

      acquireLease: input => tryD1("event-repeat.acquireLease", async () =>
        (await db.prepare(`UPDATE event_repeat_creates
      SET lease_owner = ?,
          lease_until = ?,
          reconcile_due_at = CASE
            WHEN reconcile_due_at IS NULL THEN NULL
            WHEN reconcile_due_at < ? THEN ?
            ELSE reconcile_due_at
          END,
          revision = revision + 1,
          updated_at = ?
      WHERE id = ?
        AND creator_id = ?
        AND key_digest = ?
        AND input_digest = ?
        AND channel_id = ?
        AND ${writableStatusClause(input.resumed)}
        AND (lease_until IS NULL OR lease_until <= ?)`).bind(
          input.leaseOwner, input.leaseUntil, input.leaseUntil, input.leaseUntil, input.nowIso,
          input.id, input.creatorId, input.keyDigest, input.inputDigest, input.channelId, input.nowMs,
        ).run()).meta.changes === 1),

      confirmLease: input => tryD1("event-repeat.confirmLease", async () => {
        if (input.scope === undefined) {
          const updated = await db.prepare(`UPDATE event_repeat_creates
      SET lease_until = CASE WHEN lease_until <= ? THEN ? ELSE lease_until END,
          owner_confirmed = 0,
          reconcile_due_at = CASE
            WHEN reconcile_due_at IS NULL THEN NULL
            WHEN lease_until <= ? AND reconcile_due_at < ? THEN ?
            WHEN reconcile_due_at < lease_until THEN lease_until
            ELSE reconcile_due_at
          END,
          revision = revision + 1,
          updated_at = ?
      WHERE id = ?
        AND ${writableStatusClause(input.resumed)}
        AND lease_owner = ?
        AND lease_until > max(?, round(unixepoch('now', 'subsec') * 1000))`).bind(
            input.renewBefore, input.nextLeaseUntil,
            input.renewBefore, input.nextLeaseUntil, input.nextLeaseUntil,
            input.nowIso,
            input.batchId, input.leaseOwner, input.nowMs,
          ).run();

          return { changes: updated.meta.changes, row: Option.none() };
        }

        const updated = await db.prepare(`UPDATE event_repeat_creates
    SET lease_until = CASE WHEN julianday(first_starts_at) > julianday(?) AND lease_until <= ? THEN ? ELSE lease_until END,
        owner_confirmed = 1,
        reconcile_due_at = CASE
          WHEN reconcile_due_at IS NULL THEN NULL
          WHEN julianday(first_starts_at) > julianday(?) AND lease_until <= ? AND reconcile_due_at < ? THEN ?
          WHEN reconcile_due_at < lease_until THEN lease_until
          ELSE reconcile_due_at
        END,
        revision = revision + 1,
        updated_at = ?
    WHERE id = ?
      AND creator_id = ?
      AND channel_id = ?
      AND EXISTS (SELECT 1 FROM json_each(occurrence_ids_json) WHERE value = ?)
      AND ${writableStatusClause(input.resumed)}
      AND lease_owner = ?
      AND lease_until > max(?, round(unixepoch('now', 'subsec') * 1000))
      AND julianday(first_starts_at) >= julianday(?) - 0.00002
    RETURNING lease_until, first_starts_at`).bind(
          input.nowIso, input.renewBefore, input.nextLeaseUntil,
          input.nowIso, input.renewBefore, input.nextLeaseUntil, input.nextLeaseUntil,
          input.nowIso,
          input.batchId, input.scope.creatorId, input.scope.channelId, input.scope.eventId,
          input.leaseOwner, input.nowMs, input.nowIso,
        ).run();

        return { changes: updated.meta.changes, row: decodeConfirmedLeaseRowOption(updated.results?.[0]) };
      }),

      markCompleted: (states, totalCount, nowIso, id, leaseOwner) => tryD1("event-repeat.markCompleted", async () =>
        (await db.prepare(MARK_TERMINAL_SQL).bind("completed", states, totalCount, nowIso, id, leaseOwner).run()).meta.changes !== 0),

      deleteUnsaved: (id, keyDigest, inputDigest, leaseOwner) => tryD1("event-repeat.deleteUnsaved", async () =>
        (await db.prepare(DELETE_UNSAVED_SQL).bind(id, keyDigest, inputDigest, leaseOwner).run()).meta.changes !== 0),

      markTerminal: (status, states, savedCount, nowIso, id, leaseOwner) => tryD1("event-repeat.markTerminal", async () =>
        (await db.prepare(MARK_TERMINAL_SQL).bind(status, states, savedCount, nowIso, id, leaseOwner).run()).meta.changes !== 0),

      markRetry: (states, savedCount, nowMs, nowIso, id, leaseOwner, uncertain) => tryD1("event-repeat.markRetry", async () =>
        (await db.prepare(MARK_RETRY_SQL).bind(states, savedCount, nowMs, nowIso, id, leaseOwner, savedCount, uncertain ? 1 : 0).run()).meta.changes !== 0),

      listOpen: (channelsJson, nowIso, limit) => Effect.flatMap(
        tryD1("event-repeat.listOpen", async () =>
          (await db.prepare(LIST_OPEN_SQL).bind(channelsJson, nowIso, limit).all()).results),
        rows => tryD1Sync("event-repeat.listParse", () => decodeRepeatRows(rows)),
      ),

      listAll: (channelsJson, limit) => Effect.flatMap(
        tryD1("event-repeat.listAll", async () =>
          (await db.prepare(LIST_ALL_SQL).bind(channelsJson, limit).all()).results),
        rows => tryD1Sync("event-repeat.listParse", () => decodeRepeatRows(rows)),
      ),

      dismiss: (nowIso, id, nowMs) => tryD1("event-repeat.dismiss", async () =>
        (await db.prepare(DISMISS_SQL).bind(nowIso, id, nowMs).run()).meta.changes === 1),

      deferBatch: (dueAt, nowIso, id, revision, nowMs) => Effect.asVoid(tryD1("event-repeat.deferBatch", () =>
        db.prepare(DEFER_BATCH_SQL).bind(dueAt, nowIso, id, revision, nowMs).run())),

      reconcileTerminal: (status, states, savedCount, missingCount, nowIso, id, revision, nowMs) => Effect.asVoid(tryD1("event-repeat.reconcileTerminal", () =>
        db.prepare(RECONCILE_TERMINAL_SQL).bind(status, states, savedCount, missingCount, nowIso, id, revision, nowMs).run())),

      reconcileCompleted: (states, savedCount, nowIso, id, revision, nowMs) => Effect.asVoid(tryD1("event-repeat.reconcileCompleted", () =>
        db.prepare(RECONCILE_TERMINAL_SQL).bind("completed", states, savedCount, 0, nowIso, id, revision, nowMs).run())),

      reconcileExpired: (states, savedCount, missingCount, nowIso, id, revision, nowMs) => Effect.asVoid(tryD1("event-repeat.reconcileExpired", () =>
        db.prepare(RECONCILE_TERMINAL_SQL).bind("expired", states, savedCount, missingCount, nowIso, id, revision, nowMs).run())),

      reconcileRetry: (states, savedCount, missingCount, nextDue, nowIso, id, revision, nowMs) => Effect.asVoid(tryD1("event-repeat.reconcileRetry", () =>
        db.prepare(RECONCILE_PROGRESS_SQL).bind("retry_required", states, savedCount, missingCount, 0, nextDue, nowIso, id, revision, nowMs).run())),

      reconcileProgress: (status, states, savedCount, missingCount, scanIndex, nextDue, nowIso, id, revision, nowMs) => Effect.asVoid(tryD1("event-repeat.reconcileProgress", () =>
        db.prepare(RECONCILE_PROGRESS_SQL).bind(status, states, savedCount, missingCount, scanIndex, nextDue, nowIso, id, revision, nowMs).run())),

      prune: (nowMs, cutoffIso, limit) => tryD1("event-repeat.prune", async () =>
        (await db.prepare(PRUNE_SQL).bind(nowMs, cutoffIso, limit).run()).meta.changes),

      listDue: (nowMs, limit) => tryD1("event-repeat.listDue", async () =>
        (await db.prepare(LIST_DUE_SQL).bind(nowMs, nowMs, limit).all()).results).pipe(
          Effect.map(rows => rows.map(row => decodeRepeatRowOption(row))),
        ),
    }));
  }
}
