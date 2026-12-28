import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { tryD1, type D1Failed } from "./d1.ts";

const connectionRowSchema = Schema.Struct({
  member_id: Schema.String,
  connection_id: Schema.String,
  credentials: Schema.String,
  expires_at: Schema.String,
  auto_calendar_id: Schema.NullOr(Schema.String),
  state: Schema.Literals(["active", "revoking"]),
  connected_at: Schema.String,
});

const mappingRowSchema = Schema.Struct({
  member_id: Schema.String,
  calendar_id: Schema.String,
  event_id: Schema.String,
  google_event_id: Schema.String,
  event_version: Schema.Finite,
  url: Schema.String,
});

const verifierRowSchema = Schema.Struct({
  verifier: Schema.String,
});

const decodeConnectionRow = Schema.decodeUnknownSync(connectionRowSchema);

const decodeMappingRow = Schema.decodeUnknownSync(mappingRowSchema);

const decodeVerifierRow = Schema.decodeUnknownSync(verifierRowSchema);

export type EventCalendarConnectionRow = typeof connectionRowSchema.Type;

export type EventCalendarMappingRow = typeof mappingRowSchema.Type;

export interface PersonalCalendarRaidRow {
  readonly id: number;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly title: string;
  readonly instance: string;
  readonly discord_msg: string | null;
  readonly discord_thread: string | null;
  readonly state: string | null;
}

export interface PersonalCalendarAwayRow {
  readonly id: number;
  readonly from_date: string;
  readonly to_date: string;
  readonly reason_class: string | null;
}

export interface PersonalCalendarFeed {
  readonly raids: readonly PersonalCalendarRaidRow[];
  readonly away: readonly PersonalCalendarAwayRow[];
}

const READ_CONNECTION_SQL = "SELECT * FROM event_calendar_connections WHERE member_id = ?";

const LIST_CONNECTIONS_SQL = "SELECT * FROM event_calendar_connections LIMIT 500";

const MARK_CONNECTION_REVOKING_SQL = "UPDATE event_calendar_connections SET state = 'revoking', auto_calendar_id = NULL WHERE member_id = ? AND connection_id = ?";

const UPDATE_CONNECTION_TOKENS_SQL = "UPDATE event_calendar_connections SET credentials = ?, expires_at = ? WHERE member_id = ? AND connection_id = ? AND state = 'active'";

const DELETE_REVOKING_CONNECTION_SQL = "DELETE FROM event_calendar_connections WHERE member_id = ? AND connection_id = ? AND state = 'revoking'";

const UPSERT_CONNECTION_FROM_STATE_SQL = "INSERT INTO event_calendar_connections (member_id, connection_id, credentials, expires_at, connected_at) SELECT ?, ?, ?, ?, ? FROM event_calendar_states WHERE state_hash = ? AND member_id = ? AND consumed = 1 ON CONFLICT(member_id) DO UPDATE SET connection_id = excluded.connection_id, credentials = excluded.credentials, expires_at = excluded.expires_at, connected_at = excluded.connected_at, auto_calendar_id = NULL, state = 'active'";

const UPDATE_AUTO_CALENDAR_SQL = "UPDATE event_calendar_connections SET auto_calendar_id = ? WHERE member_id = ? AND connection_id = ? AND state = 'active'";

const CLEAR_AUTO_CALENDAR_SQL = "UPDATE event_calendar_connections SET auto_calendar_id = NULL WHERE member_id = ? AND connection_id = ?";

const CREATE_STATE_SQL = "INSERT INTO event_calendar_states (state_hash, member_id, browser_hash, session_hash, verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?)";

const CONSUME_STATE_SQL = "UPDATE event_calendar_states SET consumed = 1 WHERE state_hash = ? AND member_id = ? AND browser_hash = ? AND session_hash = ? AND expires_at > ? AND consumed = 0 RETURNING verifier";

const DELETE_STATE_SQL = "DELETE FROM event_calendar_states WHERE state_hash = ?";

const DELETE_MEMBER_STATES_SQL = "DELETE FROM event_calendar_states WHERE member_id = ?";

const PRUNE_EXPIRED_STATES_SQL = "DELETE FROM event_calendar_states WHERE expires_at <= ?";

const ENSURE_SYNC_ROW_SQL = "INSERT OR IGNORE INTO event_calendar_sync (member_id, calendar_id, event_id, google_event_id) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM event_index WHERE id = ?)";

const CLAIM_SYNC_LEASE_SQL = "UPDATE event_calendar_sync SET lease_id = ?, lease_until = ? WHERE member_id = ? AND calendar_id = ? AND event_id = ? AND lease_until <= ?";

const READ_SYNC_ROW_SQL = "SELECT * FROM event_calendar_sync WHERE member_id = ? AND calendar_id = ? AND event_id = ?";

const UPDATE_SYNC_VERSION_SQL = "UPDATE event_calendar_sync SET event_version = ?, url = ? WHERE member_id = ? AND calendar_id = ? AND event_id = ? AND lease_id = ?";

const RELEASE_SYNC_LEASE_SQL = "UPDATE event_calendar_sync SET lease_id = NULL, lease_until = '' WHERE member_id = ? AND calendar_id = ? AND event_id = ? AND lease_id = ?";

const RESET_MEMBER_SYNC_VERSIONS_SQL = "UPDATE event_calendar_sync SET event_version = 0 WHERE member_id = ?";

const LIST_MEMBER_SYNC_ROWS_SQL = "SELECT * FROM event_calendar_sync WHERE member_id = ? LIMIT 500";

const HAS_CALENDAR_COPIES_SQL = "SELECT 1 AS found FROM event_calendar_sync WHERE event_id = ? LIMIT 1";

const LIST_AUTO_SYNC_CANDIDATES_SQL = "SELECT id FROM event_index WHERE status = 'published' AND starts_at >= ? ORDER BY starts_at LIMIT 500";

const READ_FEED_MEMBER_SQL = `
    SELECT 1 AS active FROM members
    WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer', 'raider', 'founding', 'trial', 'reserve', 'member')
  `;

const READ_FEED_RAIDS_SQL = `
    SELECT r.id, r.starts_at, r.ends_at, r.title, r.instance, r.discord_msg, r.discord_thread, s.state
    FROM raids AS r LEFT JOIN signups AS s ON s.raid_id = r.id AND s.member_id = ?
    WHERE r.starts_at > ? AND r.status <> 'cancelled' AND r.held_until IS NULL
    ORDER BY r.starts_at, r.id
  `;

const READ_FEED_AWAY_SQL = `
    SELECT id, from_date, to_date, reason_class FROM absences
    WHERE member_id = ? ORDER BY from_date, id
  `;

export class EventCalendarStore extends Context.Service<EventCalendarStore, {
  readonly readConnection: (memberId: string) => Effect.Effect<EventCalendarConnectionRow | null, D1Failed>;
  readonly listConnections: () => Effect.Effect<readonly EventCalendarConnectionRow[], D1Failed>;
  readonly markConnectionRevoking: (memberId: string, connectionId: string) => Effect.Effect<void, D1Failed>;
  readonly updateConnectionTokens: (credentials: string, expiresAt: string, memberId: string, connectionId: string) => Effect.Effect<boolean, D1Failed>;
  readonly deleteRevokingConnection: (memberId: string, connectionId: string) => Effect.Effect<void, D1Failed>;
  readonly upsertConnectionFromState: (memberId: string, connectionId: string, credentials: string, expiresAt: string, now: string, stateHash: string) => Effect.Effect<boolean, D1Failed>;
  readonly updateAutoCalendar: (calendarId: string | null, memberId: string, connectionId: string) => Effect.Effect<void, D1Failed>;
  readonly clearAutoCalendar: (memberId: string, connectionId: string) => Effect.Effect<void, D1Failed>;
  readonly createState: (stateHash: string, memberId: string, browserHash: string, sessionHash: string, verifier: string, expiresAt: string) => Effect.Effect<void, D1Failed>;
  readonly consumeState: (stateHash: string, memberId: string, browserHash: string, sessionHash: string, now: string) => Effect.Effect<string | null, D1Failed>;
  readonly deleteState: (stateHash: string) => Effect.Effect<void, D1Failed>;
  readonly deleteMemberStates: (memberId: string) => Effect.Effect<void, D1Failed>;
  readonly pruneExpiredStates: (now: string) => Effect.Effect<void, D1Failed>;
  readonly ensureSyncRow: (memberId: string, calendarId: string, eventId: string, googleId: string) => Effect.Effect<void, D1Failed>;
  readonly claimSyncLease: (leaseId: string, leaseUntil: string, memberId: string, calendarId: string, eventId: string, leaseNow: string) => Effect.Effect<boolean, D1Failed>;
  readonly readSyncRow: (memberId: string, calendarId: string, eventId: string) => Effect.Effect<EventCalendarMappingRow, D1Failed>;
  readonly updateSyncVersion: (version: number, url: string, memberId: string, calendarId: string, eventId: string, leaseId: string) => Effect.Effect<void, D1Failed>;
  readonly releaseSyncLease: (memberId: string, calendarId: string, eventId: string, leaseId: string) => Effect.Effect<void, D1Failed>;
  readonly resetMemberSyncVersions: (memberId: string) => Effect.Effect<void, D1Failed>;
  readonly listMemberSyncRows: (memberId: string) => Effect.Effect<readonly EventCalendarMappingRow[], D1Failed>;
  readonly listAutoSyncCandidates: (connectedAt: string) => Effect.Effect<readonly { readonly id: string }[], D1Failed>;
  readonly hasCalendarCopies: (eventId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readPersonalFeed: (memberId: string, now: string) => Effect.Effect<PersonalCalendarFeed | null, D1Failed>;
}>()("tiger/bot/EventCalendarStore") {
  static layer(db: D1Database): Layer.Layer<EventCalendarStore> {
    return Layer.succeed(EventCalendarStore, EventCalendarStore.of({
      readConnection: memberId => tryD1("event-calendar.readConnection", async () => {
        const row = await db.prepare(READ_CONNECTION_SQL).bind(memberId).first();

        return row === null ? null : decodeConnectionRow(row);
      }),

      listConnections: () => tryD1("event-calendar.listConnections", async () => {
        const rows = await db.prepare(LIST_CONNECTIONS_SQL).all();

        return rows.results.map(item => decodeConnectionRow(item));
      }),

      markConnectionRevoking: (memberId, connectionId) => Effect.asVoid(tryD1("event-calendar.markConnectionRevoking", () =>
        db.prepare(MARK_CONNECTION_REVOKING_SQL).bind(memberId, connectionId).run())),

      updateConnectionTokens: (credentials, expiresAt, memberId, connectionId) => tryD1("event-calendar.updateConnectionTokens", async () =>
        (await db.prepare(UPDATE_CONNECTION_TOKENS_SQL).bind(credentials, expiresAt, memberId, connectionId).run()).meta.changes !== 0),

      deleteRevokingConnection: (memberId, connectionId) => Effect.asVoid(tryD1("event-calendar.deleteRevokingConnection", () =>
        db.prepare(DELETE_REVOKING_CONNECTION_SQL).bind(memberId, connectionId).run())),

      upsertConnectionFromState: (memberId, connectionId, credentials, expiresAt, now, stateHash) => tryD1("event-calendar.upsertConnectionFromState", async () =>
        (await db.prepare(UPSERT_CONNECTION_FROM_STATE_SQL).bind(memberId, connectionId, credentials, expiresAt, now, stateHash, memberId).run()).meta.changes !== 0),

      updateAutoCalendar: (calendarId, memberId, connectionId) => Effect.asVoid(tryD1("event-calendar.updateAutoCalendar", () =>
        db.prepare(UPDATE_AUTO_CALENDAR_SQL).bind(calendarId, memberId, connectionId).run())),

      clearAutoCalendar: (memberId, connectionId) => Effect.asVoid(tryD1("event-calendar.clearAutoCalendar", () =>
        db.prepare(CLEAR_AUTO_CALENDAR_SQL).bind(memberId, connectionId).run())),

      createState: (stateHash, memberId, browserHash, sessionHash, verifier, expiresAt) => Effect.asVoid(tryD1("event-calendar.createState", () =>
        db.prepare(CREATE_STATE_SQL).bind(stateHash, memberId, browserHash, sessionHash, verifier, expiresAt).run())),

      consumeState: (stateHash, memberId, browserHash, sessionHash, now) => tryD1("event-calendar.consumeState", async () => {
        const deleted = await db.prepare(CONSUME_STATE_SQL).bind(stateHash, memberId, browserHash, sessionHash, now).first();

        return deleted === null ? null : decodeVerifierRow(deleted).verifier;
      }),

      deleteState: stateHash => Effect.asVoid(tryD1("event-calendar.deleteState", () =>
        db.prepare(DELETE_STATE_SQL).bind(stateHash).run())),

      deleteMemberStates: memberId => Effect.asVoid(tryD1("event-calendar.deleteMemberStates", () =>
        db.prepare(DELETE_MEMBER_STATES_SQL).bind(memberId).run())),

      pruneExpiredStates: now => Effect.asVoid(tryD1("event-calendar.pruneExpiredStates", () =>
        db.prepare(PRUNE_EXPIRED_STATES_SQL).bind(now).run())),

      ensureSyncRow: (memberId, calendarId, eventId, googleId) => Effect.asVoid(tryD1("event-calendar.ensureSyncRow", () =>
        db.prepare(ENSURE_SYNC_ROW_SQL).bind(memberId, calendarId, eventId, googleId, eventId).run())),

      claimSyncLease: (leaseId, leaseUntil, memberId, calendarId, eventId, leaseNow) => tryD1("event-calendar.claimSyncLease", async () =>
        (await db.prepare(CLAIM_SYNC_LEASE_SQL).bind(leaseId, leaseUntil, memberId, calendarId, eventId, leaseNow).run()).meta.changes !== 0),

      readSyncRow: (memberId, calendarId, eventId) => tryD1("event-calendar.readSyncRow", async () => {
        const selected = await db.prepare(READ_SYNC_ROW_SQL).bind(memberId, calendarId, eventId).first();

        return decodeMappingRow(selected);
      }),

      updateSyncVersion: (version, url, memberId, calendarId, eventId, leaseId) => Effect.asVoid(tryD1("event-calendar.updateSyncVersion", () =>
        db.prepare(UPDATE_SYNC_VERSION_SQL).bind(version, url, memberId, calendarId, eventId, leaseId).run())),

      releaseSyncLease: (memberId, calendarId, eventId, leaseId) => Effect.asVoid(tryD1("event-calendar.releaseSyncLease", () =>
        db.prepare(RELEASE_SYNC_LEASE_SQL).bind(memberId, calendarId, eventId, leaseId).run())),

      resetMemberSyncVersions: memberId => Effect.asVoid(tryD1("event-calendar.resetMemberSyncVersions", () =>
        db.prepare(RESET_MEMBER_SYNC_VERSIONS_SQL).bind(memberId).run())),

      listMemberSyncRows: memberId => tryD1("event-calendar.listMemberSyncRows", async () => {
        const saved = await db.prepare(LIST_MEMBER_SYNC_ROWS_SQL).bind(memberId).all();

        return saved.results.map(item => decodeMappingRow(item));
      }),

      listAutoSyncCandidates: connectedAt => tryD1("event-calendar.listAutoSyncCandidates", async () =>
        (await db.prepare(LIST_AUTO_SYNC_CANDIDATES_SQL).bind(connectedAt).all<{ readonly id: string }>()).results),

      hasCalendarCopies: eventId => tryD1("event-calendar.hasCalendarCopies", async () =>
        await db.prepare(HAS_CALENDAR_COPIES_SQL).bind(eventId).first() !== null),

      readPersonalFeed: (memberId, now) => tryD1("event-calendar.readPersonalFeed", async () => {
        const member = await db.prepare(READ_FEED_MEMBER_SQL).bind(memberId).first<{ readonly active: number }>();

        if (member === null) return null;

        const raids = await db.prepare(READ_FEED_RAIDS_SQL).bind(memberId, now).all<PersonalCalendarRaidRow>();
        const away = await db.prepare(READ_FEED_AWAY_SQL).bind(memberId).all<PersonalCalendarAwayRow>();

        return { raids: raids.results, away: away.results };
      }),
    }));
  }
}
