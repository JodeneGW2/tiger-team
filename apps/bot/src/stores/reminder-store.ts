import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";
import type { PostOnceFence } from "./post-once-store.ts";

const activeMemberExistsSql = (memberIdExpr: string): string =>
  `EXISTS (SELECT 1 FROM members AS m WHERE m.id = ${memberIdExpr} AND m.left_at IS NULL)`;

const ACTIVE_REMINDER_MEMBER_SQL = activeMemberExistsSql("member_reminders.member_id");

export const reminderPostOnceFence = (id: string, claimedAt: string): PostOnceFence => ({
  existsSql: `SELECT 1 FROM member_reminders WHERE id = ? AND status = 'open' AND claimed_at = ? AND channel_ref IS NULL AND dm_ref IS NULL AND ${ACTIVE_REMINDER_MEMBER_SQL}`,
  bindings: [id, claimedAt],
  errorMessage: "Reminder delivery state changed",
});

export type ZoneSource = "given" | "saved" | "default";

export interface Reminder {
  readonly id: string;
  readonly body: string;
  readonly dueAt: string;
  readonly timeZone: string;
}

export interface ReminderInsertInput {
  readonly id: string;
  readonly memberId: string;
  readonly requestId: string;
  readonly callId: string;
  readonly channelId: string;
  readonly body: string;
  readonly dueAt: string;
  readonly zone: string;
  readonly now: string;
  readonly zoneSource: ZoneSource;
  readonly openLimit: number;
}

export interface StoredReminderCall extends Reminder {
  readonly channelId: string;
  readonly zoneSource: ZoneSource | null;
  readonly status: string;
}

export interface CancelReminderInput {
  readonly id: string;
  readonly memberId: string;
  readonly now: string;
  readonly requestId: string | null;
  readonly callId: string | null;
  readonly channelJobKey: string;
  readonly dmJobKey: string;
}

export interface ReminderStatusRecord {
  readonly status: string;
  readonly channel_ref: string | null;
  readonly dm_ref: string | null;
  readonly claimed_at: string | null;
  readonly member_active: number;
}

export const dueRow = Schema.Struct({
  id: Schema.String,
  member_id: Schema.String,
  channel_id: Schema.String,
  message_id: Schema.String,
  body: Schema.String,
  attempts: Schema.Finite,
  channel_ref: Schema.NullOr(Schema.String),
  dm_ref: Schema.NullOr(Schema.String),
});

export type DueReminderRecord = typeof dueRow.Type;

export interface ReminderTimingRecord {
  readonly memberZone: string | null;
  readonly timeZone: string | null;
  readonly zoneSource: ZoneSource | null;
  readonly createdAt: string | null;
  readonly dueAt: string | null;
}

const SELECT_COLUMNS = "id, body, due_at AS dueAt, time_zone AS timeZone";

const INSERT_SQL = `INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, created_at, zone_source)
    SELECT ?1, ?2, ?3, ?4, ?5, ?3, ?6, ?7, ?8, ?9, ?10
    WHERE ${activeMemberExistsSql("?2")}
      AND (SELECT COUNT(*) FROM member_reminders WHERE member_id = ?2 AND status = 'open') < ?11
    ON CONFLICT (request_id, call_id) DO NOTHING`;

const READ_BY_CALL_SQL = `SELECT ${SELECT_COLUMNS}, channel_id AS channelId, zone_source AS zoneSource, status
    FROM member_reminders WHERE request_id = ? AND call_id = ? AND member_id = ?`;

const LIST_OPEN_SQL = `SELECT ${SELECT_COLUMNS} FROM member_reminders WHERE member_id = ?1 AND status = 'open'
    AND (channel_id = ?3 OR EXISTS (SELECT 1 FROM dm_channels WHERE channel_id = ?3 AND user_id = ?1)) ORDER BY due_at, id LIMIT ?2`;

const CANCEL_SQL = `UPDATE member_reminders SET status = 'cancelled', finished_at = ?1, cancel_request_id = ?2, cancel_call_id = ?3
    WHERE id = ?4 AND member_id = ?5 AND status = 'open'
      AND channel_ref IS NULL AND dm_ref IS NULL
      AND NOT EXISTS (SELECT 1 FROM post_once_attempts WHERE job_key IN (?6, ?7))
      AND NOT EXISTS (SELECT 1 FROM member_reminders WHERE cancel_request_id = ?2 AND cancel_call_id = ?3)`;

const CONFIRM_CANCELLED_BY_CALL_SQL = `SELECT 1 FROM member_reminders
    WHERE id = ? AND member_id = ? AND status = 'cancelled' AND cancel_request_id = ? AND cancel_call_id = ?`;

const READ_CHANNEL_REF_SQL = "SELECT channel_ref AS ref FROM member_reminders WHERE id = ?";

const READ_DM_REF_SQL = "SELECT dm_ref AS ref FROM member_reminders WHERE id = ?";

const SET_CHANNEL_REF_SQL = "UPDATE member_reminders SET channel_ref = ? WHERE id = ? AND status = 'open' AND claimed_at = ? AND channel_ref IS NULL";

const SET_DM_REF_SQL = "UPDATE member_reminders SET dm_ref = ? WHERE id = ? AND status = 'open' AND claimed_at = ? AND dm_ref IS NULL";

const FINISH_SQL = "UPDATE member_reminders SET status = ?, delivered_via = ?, finished_at = ?, claimed_at = NULL WHERE id = ? AND status = 'open' AND claimed_at = ?";

const FAIL_WITH_ATTEMPTS_SQL = `UPDATE member_reminders SET status = 'failed', delivered_via = NULL, attempts = ?, finished_at = ?, claimed_at = NULL WHERE id = ? AND status = 'open' AND claimed_at = ? AND ${ACTIVE_REMINDER_MEMBER_SQL}`;

const RETRY_LATER_SQL = `UPDATE member_reminders SET attempts = attempts + 1, claimed_at = NULL WHERE id = ? AND status = 'open' AND claimed_at = ? AND ${ACTIVE_REMINDER_MEMBER_SQL}`;

const READ_STATUS_SQL = `SELECT status, channel_ref, dm_ref, claimed_at, CASE WHEN ${ACTIVE_REMINDER_MEMBER_SQL} THEN 1 ELSE 0 END AS member_active FROM member_reminders WHERE id = ?`;

const SET_ATTEMPTS_SQL = `UPDATE member_reminders SET attempts = ? WHERE id = ? AND status = 'open' AND claimed_at = ? AND ${ACTIVE_REMINDER_MEMBER_SQL}`;

const LIST_DUE_IDS_SQL = `SELECT id FROM member_reminders WHERE status = 'open' AND julianday(due_at) <= julianday(?) AND (claimed_at IS NULL OR claimed_at < ?) AND ${ACTIVE_REMINDER_MEMBER_SQL} ORDER BY due_at, id LIMIT ?`;

const CLAIM_SQL = `UPDATE member_reminders SET claimed_at = ? WHERE id = ? AND status = 'open' AND (claimed_at IS NULL OR claimed_at < ?) AND ${ACTIVE_REMINDER_MEMBER_SQL}`;

const READ_DUE_SQL = `SELECT id, member_id, channel_id, message_id, body, attempts, channel_ref, dm_ref FROM member_reminders WHERE id = ? AND status = 'open' AND claimed_at = ? AND ${ACTIVE_REMINDER_MEMBER_SQL}`;

const READ_TIMING_SQL = `SELECT m.timezone AS memberZone, r.time_zone AS timeZone, r.zone_source AS zoneSource, r.created_at AS createdAt, r.due_at AS dueAt
            FROM members m LEFT JOIN member_reminders r
              ON r.member_id = m.id AND r.request_id = ?2 AND r.call_id = ?3 AND r.channel_id = ?4 AND r.body = ?5
            WHERE m.id = ?1`;

export class ReminderStore extends Context.Service<ReminderStore, {
  readonly insert: (input: ReminderInsertInput, onDispatch?: () => void) => Effect.Effect<void, D1Failed>;
  readonly readByCall: (requestId: string, callId: string, memberId: string, onDispatch?: () => void) => Effect.Effect<StoredReminderCall | null, D1Failed>;
  readonly listOpen: (memberId: string, limit: number, channelId: string) => Effect.Effect<Reminder[], D1Failed>;
  readonly cancel: (input: CancelReminderInput, onDispatch?: () => void) => Effect.Effect<boolean, D1Failed>;
  readonly confirmCancelledByCall: (id: string, memberId: string, requestId: string, callId: string, onDispatch?: () => void) => Effect.Effect<boolean, D1Failed>;
  readonly readDeliveryRef: (id: string, viaDm: boolean) => Effect.Effect<string | null, D1Failed>;
  readonly setDeliveryRef: (id: string, viaDm: boolean, ref: string, claimedAt: string) => Effect.Effect<boolean, D1Failed>;
  readonly finish: (id: string, status: "sent" | "failed", via: "channel" | "dm" | null, now: string, claimedAt: string) => Effect.Effect<boolean, D1Failed>;
  readonly failWithAttempts: (id: string, attempts: number, now: string, claimedAt: string) => Effect.Effect<boolean, D1Failed>;
  readonly retryLater: (id: string, claimedAt: string) => Effect.Effect<boolean, D1Failed>;
  readonly readStatus: (id: string) => Effect.Effect<ReminderStatusRecord | null, D1Failed>;
  readonly setAttempts: (id: string, attempts: number, claimedAt: string) => Effect.Effect<boolean, D1Failed>;
  readonly listDueIds: (now: string, stale: string, limit: number) => Effect.Effect<readonly string[], D1Failed>;
  readonly claim: (id: string, now: string, stale: string) => Effect.Effect<boolean, D1Failed>;
  readonly readDue: (id: string, claimedAt: string) => Effect.Effect<DueReminderRecord | null, D1Failed>;
  readonly readTiming: (memberId: string, requestId: string, callId: string | null, channelId: string, body: string) => Effect.Effect<ReminderTimingRecord | null, D1Failed>;
}>()("tiger/bot/ReminderStore") {
  static layer(db: D1Database): Layer.Layer<ReminderStore> {
    return Layer.succeed(ReminderStore, ReminderStore.of({
      insert: (input, onDispatch) => Effect.asVoid(tryD1("reminder.insert", () => {
        const statement = db.prepare(INSERT_SQL).bind(
          input.id,
          input.memberId,
          input.requestId,
          input.callId,
          input.channelId,
          input.body,
          input.dueAt,
          input.zone,
          input.now,
          input.zoneSource,
          input.openLimit,
        );

        onDispatch?.();

        return statement.run();
      })),

      readByCall: (requestId, callId, memberId, onDispatch) => tryD1("reminder.readByCall", () => {
        const statement = db.prepare(READ_BY_CALL_SQL).bind(requestId, callId, memberId);

        onDispatch?.();

        return statement.first<StoredReminderCall>();
      }),

      listOpen: (memberId, limit, channelId) => tryD1("reminder.listOpen", async () =>
        (await db.prepare(LIST_OPEN_SQL).bind(memberId, limit, channelId).all<Reminder>()).results),

      cancel: (input, onDispatch) => tryD1("reminder.cancel", async () => {
        const statement = db.prepare(CANCEL_SQL).bind(
          input.now,
          input.requestId,
          input.callId,
          input.id,
          input.memberId,
          input.channelJobKey,
          input.dmJobKey,
        );

        onDispatch?.();

        return (await statement.run()).meta.changes === 1;
      }),

      confirmCancelledByCall: (id, memberId, requestId, callId, onDispatch) => tryD1("reminder.confirmCancelledByCall", async () => {
        const statement = db.prepare(CONFIRM_CANCELLED_BY_CALL_SQL).bind(id, memberId, requestId, callId);

        onDispatch?.();

        return await statement.first() !== null;
      }),

      readDeliveryRef: (id, viaDm) => tryD1("reminder.readDeliveryRef", async () =>
        (await db.prepare(viaDm ? READ_DM_REF_SQL : READ_CHANNEL_REF_SQL).bind(id).first<{ readonly ref: string | null }>())?.ref ?? null),

      setDeliveryRef: (id, viaDm, ref, claimedAt) => tryD1("reminder.setDeliveryRef", async () =>
        (await db.prepare(viaDm ? SET_DM_REF_SQL : SET_CHANNEL_REF_SQL).bind(ref, id, claimedAt).run()).meta.changes === 1),

      finish: (id, status, via, now, claimedAt) => tryD1("reminder.finish", async () =>
        (await db.prepare(FINISH_SQL).bind(status, via, now, id, claimedAt).run()).meta.changes === 1),

      failWithAttempts: (id, attempts, now, claimedAt) => tryD1("reminder.failWithAttempts", async () =>
        (await db.prepare(FAIL_WITH_ATTEMPTS_SQL).bind(attempts, now, id, claimedAt).run()).meta.changes === 1),

      retryLater: (id, claimedAt) => tryD1("reminder.retryLater", async () =>
        (await db.prepare(RETRY_LATER_SQL).bind(id, claimedAt).run()).meta.changes === 1),

      readStatus: id => tryD1("reminder.readStatus", () =>
        db.prepare(READ_STATUS_SQL).bind(id).first<ReminderStatusRecord>()),

      setAttempts: (id, attempts, claimedAt) => tryD1("reminder.setAttempts", async () =>
        (await db.prepare(SET_ATTEMPTS_SQL).bind(attempts, id, claimedAt).run()).meta.changes === 1),

      listDueIds: (now, stale, limit) => tryD1("reminder.listDueIds", async () =>
        (await db.prepare(LIST_DUE_IDS_SQL).bind(now, stale, limit).all<{ readonly id: string }>()).results.map(row => row.id)),

      claim: (id, now, stale) => tryD1("reminder.claim", async () =>
        (await db.prepare(CLAIM_SQL).bind(now, id, stale).run()).meta.changes === 1),

      readDue: (id, claimedAt) => tryD1("reminder.readDue", () =>
        db.prepare(READ_DUE_SQL).bind(id, claimedAt).first<DueReminderRecord>()),

      readTiming: (memberId, requestId, callId, channelId, body) => tryD1("reminder.readTiming", () =>
        db.prepare(READ_TIMING_SQL).bind(memberId, requestId, callId, channelId, body).first<ReminderTimingRecord>()),
    }));
  }
}