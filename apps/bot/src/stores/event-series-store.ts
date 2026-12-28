import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { tryD1, type D1Failed } from "./d1.ts";

const seriesRowSchema = Schema.Struct({
  id: Schema.String,
  creator_id: Schema.String,
  input_json: Schema.String,
  until_date: Schema.NullOr(Schema.String),
  next_index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  status: Schema.Literals(["active", "cancelled", "ended"]),
});

const decodeSeriesRow = Schema.decodeUnknownSync(seriesRowSchema);

export type EventSeriesRow = typeof seriesRowSchema.Type;

export interface StoppedEventSeriesRow {
  readonly id: string;
  readonly next_index: number;
  readonly updated_at: string;
  readonly cancel_due_at: number | null;
  readonly cancel_progress: string | null;
}

const SERIES_COLUMNS = "id, creator_id, input_json, until_date, next_index, status";

const MARK_ENDED_SQL = "UPDATE event_series SET status = 'ended', updated_at = ? WHERE id = ? AND status = 'active'";

const READ_STATUS_SQL = "SELECT status FROM event_series WHERE id = ?";

const ADVANCE_NEXT_INDEX_SQL = "UPDATE event_series SET next_index = ?, updated_at = ? WHERE id = ? AND status = 'active' AND next_index <= ?";

const INSERT_SERIES_SQL = "INSERT OR IGNORE INTO event_series (id, creator_id, input_json, until_date, next_index, status, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 'active', ?, ?)";

const READ_SERIES_SQL = `SELECT ${SERIES_COLUMNS} FROM event_series WHERE id = ?`;

const LIST_DUE_CANCELLATIONS_SQL = "SELECT id, next_index, updated_at, cancel_progress, cancel_due_at FROM event_series WHERE cancel_due_at <= ? ORDER BY cancel_due_at, id LIMIT 4";

const DEFER_CANCELLATION_SQL = "UPDATE event_series SET cancel_due_at = ? WHERE id = ? AND cancel_due_at = ?";

const LIST_ACTIVE_SQL = `SELECT ${SERIES_COLUMNS} FROM event_series WHERE status = 'active' ORDER BY id LIMIT 100`;

const MARK_CANCELLED_SQL = "UPDATE event_series SET status = 'cancelled', updated_at = ?, cancel_due_at = ? WHERE id = ? AND status != 'cancelled'";

const READ_CANCELLED_SQL = "SELECT id, next_index, updated_at, cancel_progress, cancel_due_at FROM event_series WHERE id = ? AND status = 'cancelled'";

const READ_CANCELLED_UPDATED_AT_SQL = "SELECT updated_at FROM event_series WHERE id = ? AND status = 'cancelled'";

const SAVE_CANCELLATION_PROGRESS_SQL = `UPDATE event_series SET cancel_progress = ?, cancel_due_at = ?
    WHERE id = ? AND cancel_progress IS ? AND cancel_due_at = ?`;

export class EventSeriesStore extends Context.Service<EventSeriesStore, {
  readonly markEnded: (id: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly readStatus: (id: string) => Effect.Effect<string | null, D1Failed>;
  readonly advanceNextIndex: (nextIndex: number, now: string, id: string, currentIndex: number) => Effect.Effect<void, D1Failed>;
  readonly insertIgnore: (id: string, creatorId: string, inputJson: string, untilDate: string | null, now: string) => Effect.Effect<void, D1Failed>;
  readonly readSeries: (id: string) => Effect.Effect<EventSeriesRow | null, D1Failed>;
  readonly listDueCancellations: (nowMs: number) => Effect.Effect<readonly StoppedEventSeriesRow[], D1Failed>;
  readonly deferCancellation: (nextDueAt: number, id: string, currentDueAt: number | null) => Effect.Effect<void, D1Failed>;
  readonly listActive: () => Effect.Effect<readonly EventSeriesRow[], D1Failed>;
  readonly markCancelled: (now: string, nowMs: number, id: string) => Effect.Effect<void, D1Failed>;
  readonly readCancelled: (id: string) => Effect.Effect<StoppedEventSeriesRow | null, D1Failed>;
  readonly readCancelledUpdatedAt: (id: string) => Effect.Effect<string | null, D1Failed>;
  readonly saveCancellationProgress: (progressJson: string | null, dueAt: number | null, id: string, previousProgress: string | null, previousDueAt: number | null) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/EventSeriesStore") {
  static layer(db: D1Database): Layer.Layer<EventSeriesStore> {
    return Layer.succeed(EventSeriesStore, EventSeriesStore.of({
      markEnded: (id, now) => Effect.asVoid(tryD1("event-series.markEnded", () =>
        db.prepare(MARK_ENDED_SQL).bind(now, id).run())),

      readStatus: id => tryD1("event-series.readStatus", async () =>
        (await db.prepare(READ_STATUS_SQL).bind(id).first<{ readonly status: string }>())?.status ?? null),

      advanceNextIndex: (nextIndex, now, id, currentIndex) => Effect.asVoid(tryD1("event-series.advanceNextIndex", () =>
        db.prepare(ADVANCE_NEXT_INDEX_SQL).bind(nextIndex, now, id, currentIndex).run())),

      insertIgnore: (id, creatorId, inputJson, untilDate, now) => Effect.asVoid(tryD1("event-series.insertIgnore", () =>
        db.prepare(INSERT_SERIES_SQL).bind(id, creatorId, inputJson, untilDate, now, now).run())),

      readSeries: id => tryD1("event-series.readSeries", async () => {
        const row = await db.prepare(READ_SERIES_SQL).bind(id).first();

        return row === null ? null : decodeSeriesRow(row);
      }),

      listDueCancellations: nowMs => tryD1("event-series.listDueCancellations", async () =>
        (await db.prepare(LIST_DUE_CANCELLATIONS_SQL).bind(nowMs).all<StoppedEventSeriesRow>()).results),

      deferCancellation: (nextDueAt, id, currentDueAt) => Effect.asVoid(tryD1("event-series.deferCancellation", () =>
        db.prepare(DEFER_CANCELLATION_SQL).bind(nextDueAt, id, currentDueAt).run())),

      listActive: () => tryD1("event-series.listActive", async () => {
        const rows = await db.prepare(LIST_ACTIVE_SQL).all();

        return rows.results.map(item => decodeSeriesRow(item));
      }),

      markCancelled: (now, nowMs, id) => Effect.asVoid(tryD1("event-series.markCancelled", () =>
        db.prepare(MARK_CANCELLED_SQL).bind(now, nowMs, id).run())),

      readCancelled: id => tryD1("event-series.readCancelled", () =>
        db.prepare(READ_CANCELLED_SQL).bind(id).first<StoppedEventSeriesRow>()),

      readCancelledUpdatedAt: id => tryD1("event-series.readCancelledUpdatedAt", async () =>
        (await db.prepare(READ_CANCELLED_UPDATED_AT_SQL).bind(id).first<{ readonly updated_at: string }>())?.updated_at ?? null),

      saveCancellationProgress: (progressJson, dueAt, id, previousProgress, previousDueAt) => tryD1("event-series.saveCancellationProgress", async () =>
        (await db.prepare(SAVE_CANCELLATION_PROGRESS_SQL).bind(progressJson, dueAt, id, previousProgress, previousDueAt).run()).meta.changes === 1),
    }));
  }
}
