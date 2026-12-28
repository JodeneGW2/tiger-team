import type { D1Database } from "@tiger/core/d1-types";
import { positiveInt } from "@tiger/core/schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ASSIGNED_RAID_ROLE_SQL, latestConfirmedProposalIdSql } from "./raid-store.ts";
import { tryD1, type D1Failed } from "./d1.ts";

const READ_RAID_VERSION_SQL = "SELECT event_version FROM raids WHERE id = ?";

const CANCEL_UNOFFICIAL_RAID_SQL = "UPDATE raids SET status = 'cancelled', cancelled_at = ?, cancel_reason = ?, event_version = ? WHERE event_id = ? AND status = 'planned' AND (event_version IS NULL OR event_version <= ?)";

const READ_RAID_VERSION_BY_EVENT_SQL = "SELECT event_version FROM raids WHERE event_id = ?";

const INSERT_RAID_IGNORE_SQL = `
    INSERT OR IGNORE INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, event_id, event_version, event_moved_at, cancelled_at, cancel_reason, held_until, signup_closes_at, season_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, (SELECT id FROM qm_seasons WHERE status = 'open'))
  `;

const RESTORE_UNOFFICIAL_RAID_SQL = "UPDATE raids SET status = 'planned', cancelled_at = NULL, cancel_reason = NULL WHERE event_id = ? AND cancel_reason = ? AND (event_version IS NULL OR event_version <= ?)";

const EXPIRE_UNCONFIRMED_RAID_SQL = `
    UPDATE raids
    SET status = 'cancelled', cancelled_at = ?, cancel_reason = ?, held_until = COALESCE(held_until, ?)
    WHERE event_id = ? AND status = 'planned' AND is_optional = 0 AND held_until IS NOT NULL
      AND julianday(starts_at) <= julianday(?)
      AND (event_version IS NULL OR event_version <= ?)
      AND NOT EXISTS (
        SELECT 1 FROM raid_roster_proposals
        WHERE raid_id = raids.id AND status = 'confirmed'
      )
  `;

const READ_EXPIRY_RAID_STATE_SQL = `
    SELECT r.status, r.cancel_reason,
      EXISTS (
        SELECT 1 FROM raid_roster_proposals
        WHERE raid_id = r.id AND status = 'confirmed'
      ) AS has_confirmed
    FROM raids AS r
    WHERE r.event_id = ?
  `;

const RESTORE_EXPIRED_RAID_SQL = "UPDATE raids SET status = 'planned', cancelled_at = NULL, cancel_reason = NULL WHERE event_id = ? AND status = 'cancelled' AND cancel_reason = ? AND event_version < ?";

const UPDATE_RAID_FROM_EVENT_SQL = `
    UPDATE raids SET starts_at = ?, ends_at = ?, instance = ?, title = ?, size = ?, event_version = ?, held_until = ?, signup_closes_at = ?,
      is_optional = CASE WHEN ? IS NOT NULL AND status = 'planned' AND julianday(starts_at) > julianday(?) THEN ? ELSE is_optional END,
      cancelled_at = CASE WHEN ? = 1 AND status IN ('planned', 'live') THEN ? ELSE cancelled_at END,
      cancel_reason = CASE WHEN ? = 1 AND status IN ('planned', 'live') THEN ? ELSE cancel_reason END,
      status = CASE WHEN ? = 1 AND status IN ('planned', 'live') THEN 'cancelled' ELSE status END
    WHERE event_id = ? AND (event_version IS NULL OR event_version <= ?)
  `;

const READ_RAID_ID_BY_EVENT_SQL = "SELECT id FROM raids WHERE event_id = ?";

const READ_RAID_OPTIONAL_BY_EVENT_SQL = "SELECT is_optional FROM raids WHERE event_id = ?";

const LIST_RAID_SIGNUPS_SQL = `SELECT member_id, state, event_place, character_id, updated_at, roster_omitted_at, event_decision_seq, ${ASSIGNED_RAID_ROLE_SQL} AS assigned_role FROM signups s WHERE raid_id = ?`;

const LIST_ACTIVE_MEMBERS_SQL = "SELECT id FROM members WHERE left_at IS NULL AND id IN (SELECT value FROM json_each(?))";

const LIST_ACTIVE_CHARACTERS_SQL = "SELECT id, member_id, role, is_main FROM characters WHERE archived_at IS NULL AND member_id IN (SELECT value FROM json_each(?)) ORDER BY id";

const BUMP_SIGNUP_SEQ_SQL = `UPDATE signups SET event_decision_seq = ?
          WHERE raid_id = ? AND member_id = ? AND state <> 'out'
            AND (event_decision_seq IS NULL OR event_decision_seq < ?)
            AND EXISTS (SELECT 1 FROM raids WHERE id = ? AND event_version = ?)
            AND NOT EXISTS (
              SELECT 1 FROM absences AS a
              WHERE a.member_id = signups.member_id AND a.from_date <= ? AND a.to_date >= ?
                AND (? = 0 OR julianday(a.created_at) >= julianday(?))
            )
            AND NOT EXISTS (
              SELECT 1 FROM raid_away_decisions AS d
              WHERE d.raid_id = signups.raid_id AND d.member_id = signups.member_id
                AND julianday(d.decided_at) >= julianday(?)
            )`;

const UPSERT_DEPARTED_SIGNUP_SQL = `
        INSERT INTO signups (raid_id, member_id, state, updated_at, event_place)
        SELECT r.id, m.id, 'out', ?, ? FROM raids r JOIN members m ON m.id = ?
        WHERE r.id = ? AND r.event_version = ? AND r.status = 'planned' AND julianday(r.ends_at) > julianday(?) AND m.left_at IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM absences AS a
            WHERE a.member_id = m.id AND a.from_date <= ? AND a.to_date >= ?
              AND (? = 0 OR julianday(a.created_at) >= julianday(?))
          )
          AND NOT EXISTS (
            SELECT 1 FROM raid_away_decisions AS d
            WHERE d.raid_id = r.id AND d.member_id = m.id
              AND julianday(d.decided_at) >= julianday(?)
          )
        ON CONFLICT(raid_id, member_id) DO UPDATE SET event_place = excluded.event_place, raid_group = NULL
        WHERE signups.state <> 'out'
      `;

const PLACE_EXISTING_SIGNUP_SQL = `UPDATE signups SET event_place = ?,
          event_decision_seq = CASE WHEN ? IS NOT NULL AND (event_decision_seq IS NULL OR event_decision_seq < ?) THEN ? ELSE event_decision_seq END
        WHERE raid_id = ? AND member_id = ? AND state <> 'out'
          AND (event_decision_seq IS NULL OR (? IS NOT NULL AND event_decision_seq <= ?))
          AND EXISTS (SELECT 1 FROM raids WHERE id = ? AND event_version = ?)
          AND NOT EXISTS (
            SELECT 1 FROM absences AS a
            WHERE a.member_id = signups.member_id AND a.from_date <= ? AND a.to_date >= ?
              AND (? = 0 OR julianday(a.created_at) >= julianday(?))
          )
          AND NOT EXISTS (
            SELECT 1 FROM raid_away_decisions AS d
            WHERE d.raid_id = signups.raid_id AND d.member_id = signups.member_id
              AND julianday(d.decided_at) >= julianday(?)
          )`;

const UPSERT_ATTENDEE_SIGNUP_SQL = `
      INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place, event_decision_seq)
      SELECT r.id, ?, ?, ?, ?, ?, ?
      FROM raids AS r
      WHERE r.id = ? AND r.event_version = ?
        AND NOT EXISTS (
          SELECT 1 FROM absences AS a
          WHERE a.member_id = ? AND a.from_date <= ? AND a.to_date >= ?
            AND (? = 0 OR julianday(a.created_at) >= julianday(?))
        )
        AND NOT EXISTS (
          SELECT 1 FROM raid_away_decisions AS d
          WHERE d.raid_id = r.id AND d.member_id = ?
            AND julianday(d.decided_at) >= julianday(?)
        )
      ON CONFLICT(raid_id, member_id) DO UPDATE SET
        character_id = excluded.character_id,
        state = excluded.state,
        updated_at = excluded.updated_at,
        event_place = excluded.event_place,
        roster_omitted_at = NULL,
        raid_group = CASE WHEN excluded.state IN ('in', 'late') AND signups.state IN ('in', 'late') THEN signups.raid_group ELSE NULL END,
        event_decision_seq = CASE WHEN excluded.event_decision_seq IS NOT NULL AND (signups.event_decision_seq IS NULL OR signups.event_decision_seq < excluded.event_decision_seq) THEN excluded.event_decision_seq ELSE signups.event_decision_seq END
      WHERE (signups.event_decision_seq IS NULL OR (? IS NOT NULL AND signups.event_decision_seq <= ?))
        AND (
          signups.state <> 'out'
          OR (
            ? = 1
            AND (
              julianday(?) > julianday(signups.updated_at)
              OR (
                ? IS NOT NULL
                AND signups.event_decision_seq IS NOT NULL
                AND ? > signups.event_decision_seq
                AND julianday(?) >= julianday(signups.updated_at)
              )
            )
          )
        )
    `;

const RELEASE_SIGNUP_PLACE_SQL = `UPDATE signups SET event_place = NULL WHERE raid_id = ? AND member_id = ? AND event_place = ?
            AND EXISTS (SELECT 1 FROM raids WHERE id = ? AND event_version = ?)`;

const DELETE_AUTOMATIC_SIGNUP_SQL = `
        DELETE FROM signups
        WHERE raid_id = ? AND member_id = ? AND state <> 'out'
          AND updated_at = ? AND julianday(updated_at) <= julianday(?)
          AND EXISTS (
            SELECT 1 FROM raids
            WHERE id = ? AND event_version = ? AND status = 'planned' AND is_optional = 1
              AND julianday(starts_at) > julianday(?)
          )
          AND NOT EXISTS (
            SELECT 1 FROM attendance
            WHERE raid_id = ? AND member_id = ?
          )
      `;

const WITHDRAW_SIGNUP_SQL = `UPDATE signups SET state = 'out', event_place = NULL, raid_group = NULL, updated_at = ?, roster_omitted_at = NULL,
        event_decision_seq = CASE WHEN ? IS NOT NULL AND (event_decision_seq IS NULL OR event_decision_seq < ?) THEN ? ELSE event_decision_seq END
      WHERE raid_id = ? AND member_id = ? AND updated_at = ? AND event_place = ?
        AND (event_decision_seq IS NULL OR (? IS NOT NULL AND event_decision_seq <= ?))
        AND EXISTS (SELECT 1 FROM raids WHERE id = ? AND event_version = ?)`;

const LIST_RAID_OUT_SIGNUPS_SQL = `
    SELECT s.member_id, s.updated_at AS out_at, s.event_place, s.roster_omitted_at, s.event_decision_seq
    FROM raids r
    JOIN signups s ON s.raid_id = r.id
    WHERE r.event_id = ? AND r.status IN ('planned', 'live') AND julianday(r.ends_at) > julianday(?)
      AND s.state = 'out' AND s.member_id IN (SELECT value FROM json_each(?))
  `;

const LIST_ACTIVE_ABSENCES_SQL = `
    SELECT a.member_id, a.created_at AS away_at
    FROM absences a
    WHERE a.from_date <= ? AND a.to_date >= ? AND a.member_id IN (SELECT value FROM json_each(?))
      AND a.id = (
        SELECT a2.id FROM absences a2
        WHERE a2.member_id = a.member_id AND a2.from_date <= ? AND a2.to_date >= ?
        ORDER BY julianday(a2.created_at) DESC, a2.id DESC
        LIMIT 1
      )
  `;

const LIST_RAID_AWAY_DECISIONS_SQL = `
    SELECT d.member_id, d.decided_at
    FROM raids r
    JOIN raid_away_decisions d ON d.raid_id = r.id
    WHERE r.event_id = ? AND r.status IN ('planned', 'live') AND julianday(r.ends_at) > julianday(?)
      AND d.member_id IN (SELECT value FROM json_each(?))
  `;

const RESTORE_AUTOMATIC_SEAT_SQL = `
      INSERT OR IGNORE INTO signups (raid_id, member_id, character_id, state, updated_at)
      SELECT r.id, p.member_id, p.character_id, ?, ?
      FROM raids r
      JOIN raid_roster_proposal_members p ON p.raid_id = r.id AND p.seat_kind = 'main' AND p.member_id = ?
      WHERE r.event_id = ? AND r.status = 'planned' AND r.is_optional = 0 AND julianday(r.starts_at) > julianday(?)
        AND p.proposal_id = (${latestConfirmedProposalIdSql("r.id")})
        AND NOT EXISTS (
          SELECT 1 FROM absences a WHERE a.member_id = p.member_id AND a.from_date <= ? AND a.to_date >= ?
        )
        AND NOT EXISTS (
          SELECT 1 FROM raid_away_decisions d WHERE d.raid_id = r.id AND d.member_id = p.member_id
        )
    `;

const LIST_CONVERTED_SEATS_SQL = `
    SELECT s.member_id, m.display_name, substr(s.event_place, 1, instr(s.event_place, ':') - 1) AS role
    FROM raids r
    JOIN signups s ON s.raid_id = r.id
    JOIN members m ON m.id = s.member_id AND m.left_at IS NULL
    WHERE r.event_id = ? AND r.status = 'cancelled' AND r.cancel_reason = ? AND r.is_optional = 0
      AND julianday(r.starts_at) = julianday(?) AND julianday(r.starts_at) > julianday(?)
      AND s.state IN ('in', 'late') AND s.event_place LIKE '%:confirmed' AND s.member_id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM absences a WHERE a.member_id = s.member_id AND a.from_date <= ? AND a.to_date >= ?)
    ORDER BY s.updated_at, s.member_id
  `;

const UPSERT_PENDING_MEMBER_RESPONSE_SQL = `
    INSERT OR IGNORE INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at)
    SELECT r.id, m.id, 'pending', NULL, ?, ?
    FROM raids AS r
    JOIN members AS m ON m.id = ?
    WHERE r.id = ? AND r.event_version = ?
  `;

const UPSERT_MEMBER_RESPONSE_SQL = `
    INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at)
    SELECT r.id, m.id, ?, ?, ?, ?
    FROM raids AS r
    JOIN members AS m ON m.id = ?
    WHERE r.id = ? AND r.event_version = ?
    ON CONFLICT(raid_id, member_id) DO UPDATE SET
      state = excluded.state,
      decision_seq = CASE
        WHEN excluded.decision_seq IS NOT NULL AND (raid_member_responses.decision_seq IS NULL OR raid_member_responses.decision_seq < excluded.decision_seq)
        THEN excluded.decision_seq
        ELSE raid_member_responses.decision_seq
      END,
      source = excluded.source,
      updated_at = excluded.updated_at
    WHERE raid_member_responses.state = 'pending'
      OR (
        (raid_member_responses.decision_seq IS NULL OR (excluded.decision_seq IS NOT NULL AND raid_member_responses.decision_seq < excluded.decision_seq))
        AND (
          julianday(excluded.updated_at) > julianday(raid_member_responses.updated_at)
          OR (
            excluded.decision_seq IS NOT NULL
            AND (raid_member_responses.decision_seq IS NULL OR excluded.decision_seq > raid_member_responses.decision_seq)
            AND julianday(excluded.updated_at) >= julianday(raid_member_responses.updated_at)
          )
        )
      )
  `;

const READ_RAID_EVENT_ID_SQL = "SELECT event_id FROM raids WHERE id = ?";

const MOVE_OPTIONAL_SERIES_CHANNEL_SQL = `UPDATE event_series SET input_json = json_set(input_json, '$.channelId', ?), updated_at = ?
    WHERE status = 'active' AND json_extract(input_json, '$.kind') = 'raid' AND coalesce(json_extract(input_json, '$.unofficial'), 0) = 0
    AND json_extract(input_json, '$.channelId') = ? AND json_extract(input_json, '$.optional') = 1`;

const raidSignupRowSchema = Schema.Struct({
  assigned_role: Schema.NullOr(Schema.String),
  member_id: Schema.String,
  state: Schema.String,
  event_place: Schema.NullOr(Schema.String),
  character_id: Schema.NullOr(Schema.Finite),
  updated_at: Schema.String,
  roster_omitted_at: Schema.NullOr(Schema.String),
  event_decision_seq: Schema.NullOr(positiveInt),
});

const idRowSchema = Schema.Struct({
  id: Schema.String,
});

const activeCharacterRowSchema = Schema.Struct({
  id: Schema.Finite,
  member_id: Schema.String,
  role: Schema.String,
  is_main: Schema.Finite,
});

const raidOutSignupRowSchema = Schema.Struct({
  member_id: Schema.String,
  out_at: Schema.String,
  event_place: Schema.NullOr(Schema.String),
  roster_omitted_at: Schema.NullOr(Schema.String),
  event_decision_seq: Schema.NullOr(positiveInt),
});

const activeAbsenceRowSchema = Schema.Struct({
  member_id: Schema.String,
  away_at: Schema.String,
});

const raidAwayDecisionRowSchema = Schema.Struct({
  member_id: Schema.String,
  decided_at: Schema.String,
});

const convertedSeatRowSchema = Schema.Struct({
  member_id: Schema.String,
  display_name: Schema.String,
  role: Schema.String,
});

const decodeRaidSignupRows = Schema.decodeUnknownSync(Schema.Array(raidSignupRowSchema));

const decodeIdRows = Schema.decodeUnknownSync(Schema.Array(idRowSchema));

const decodeActiveCharacterRows = Schema.decodeUnknownSync(Schema.Array(activeCharacterRowSchema));

const decodeRaidOutSignupRows = Schema.decodeUnknownSync(Schema.Array(raidOutSignupRowSchema));

const decodeActiveAbsenceRows = Schema.decodeUnknownSync(Schema.Array(activeAbsenceRowSchema));

const decodeRaidAwayDecisionRows = Schema.decodeUnknownSync(Schema.Array(raidAwayDecisionRowSchema));

const decodeConvertedSeatRows = Schema.decodeUnknownSync(Schema.Array(convertedSeatRowSchema));

export type RaidSignupRow = typeof raidSignupRowSchema.Type;

export type RaidIdRow = typeof idRowSchema.Type;

export type RaidActiveCharacterRow = typeof activeCharacterRowSchema.Type;

export type RaidOutSignupRow = typeof raidOutSignupRowSchema.Type;

export type ActiveAbsenceRow = typeof activeAbsenceRowSchema.Type;

export type RaidAwayDecisionRow = typeof raidAwayDecisionRowSchema.Type;

export type ConvertedSeatRow = typeof convertedSeatRowSchema.Type;

export interface BumpSignupSeqInput {
  readonly memberSeq: number;
  readonly raidId: number;
  readonly memberId: string;
  readonly eventVersion: number;
  readonly localDate: string;
  readonly joinedAt: string;
  readonly explicit: boolean;
}

export interface UpsertDepartedSignupInput {
  readonly now: string;
  readonly place: string;
  readonly memberId: string;
  readonly raidId: number;
  readonly eventVersion: number;
  readonly localDate: string;
  readonly joinedAt: string;
  readonly explicit: boolean;
}

export interface PlaceExistingSignupInput {
  readonly place: string;
  readonly memberSeq: number | null;
  readonly raidId: number;
  readonly memberId: string;
  readonly fenceSeq: number | null;
  readonly eventVersion: number;
  readonly localDate: string;
  readonly joinedAt: string;
  readonly explicit: boolean;
}

export interface UpsertAttendeeSignupInput {
  readonly memberId: string;
  readonly characterId: number | null;
  readonly state: "in" | "reserve";
  readonly now: string;
  readonly place: string;
  readonly joinedAt: string;
  readonly explicit: boolean;
  readonly memberSeq: number | null;
  readonly fenceSeq: number | null;
  readonly raidId: number;
  readonly eventVersion: number;
  readonly localDate: string;
}

export interface RaidVersionRow {
  readonly event_version: number | null;
}

export interface InsertRaidIgnoreInput {
  readonly startsAt: string;
  readonly endsAt: string;
  readonly title: string;
  readonly capacity: number;
  readonly optional: number;
  readonly status: "cancelled" | "planned";
  readonly eventId: string;
  readonly now: string;
  readonly cancelledAt: string | null;
  readonly cancelReason: string | null;
  readonly heldUntil: string | null;
  readonly signupClosesAt?: string | null | undefined;
}

export interface UpdateRaidFromEventInput {
  readonly startsAt: string;
  readonly endsAt: string;
  readonly title: string;
  readonly capacity: number;
  readonly version: number;
  readonly heldUntil: string | null;
  readonly signupClosesAt?: string | null | undefined;
  readonly optionalFlag: number | null;
  readonly now: string;
  readonly optionalValue: number;
  readonly cancelled: number;
  readonly cancelReason?: string | undefined;
  readonly eventId: string;
}

export interface UpsertMemberResponseInput {
  readonly raidId: number;
  readonly memberId: string;
  readonly state: "pending" | "confirmed" | "away";
  readonly decisionSeq: number | null;
  readonly source: string;
  readonly updatedAt: string;
  readonly eventVersion: number;
}

export interface ExpireUnconfirmedRaidInput {
  readonly eventId: string;
  readonly now: string;
  readonly reason: string;
  readonly heldUntil: string;
  readonly expectedVersion: number;
}

export type ExpireUnconfirmedRaidOutcome = "expired" | "confirmed" | "stale";

export class EventRaidStore extends Context.Service<EventRaidStore, {
  readonly readRaidVersion: (raidId: number) => Effect.Effect<RaidVersionRow | null, D1Failed>;
  readonly cancelUnofficialRaid: (now: string, reason: string, version: number, eventId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readRaidVersionByEvent: (eventId: string) => Effect.Effect<RaidVersionRow | null, D1Failed>;
  readonly insertRaidIgnore: (input: InsertRaidIgnoreInput) => Effect.Effect<void, D1Failed>;
  readonly restoreUnofficialRaid: (eventId: string, reason: string, version: number) => Effect.Effect<void, D1Failed>;
  readonly expireUnconfirmedRaid: (input: ExpireUnconfirmedRaidInput) => Effect.Effect<ExpireUnconfirmedRaidOutcome, D1Failed>;
  readonly restoreExpiredRaid: (eventId: string, reason: string, version: number) => Effect.Effect<void, D1Failed>;
  readonly updateRaidFromEvent: (input: UpdateRaidFromEventInput) => Effect.Effect<boolean, D1Failed>;
  readonly readRaidIdByEvent: (eventId: string) => Effect.Effect<number | null, D1Failed>;
  readonly readRaidOptionalByEvent: (eventId: string) => Effect.Effect<boolean, D1Failed>;
  readonly listRaidSignups: (raidId: number) => Effect.Effect<readonly RaidSignupRow[], D1Failed>;
  readonly listActiveMembers: (memberIdsJson: string) => Effect.Effect<readonly RaidIdRow[], D1Failed>;
  readonly listActiveCharacters: (memberIdsJson: string) => Effect.Effect<readonly RaidActiveCharacterRow[], D1Failed>;
  readonly bumpSignupDecisionSeq: (input: BumpSignupSeqInput) => Effect.Effect<boolean, D1Failed>;
  readonly upsertDepartedSignup: (input: UpsertDepartedSignupInput) => Effect.Effect<boolean, D1Failed>;
  readonly placeExistingSignup: (input: PlaceExistingSignupInput) => Effect.Effect<boolean, D1Failed>;
  readonly upsertAttendeeSignup: (input: UpsertAttendeeSignupInput) => Effect.Effect<boolean, D1Failed>;
  readonly releaseSignupPlace: (raidId: number, memberId: string, eventPlace: string, eventVersion: number) => Effect.Effect<boolean, D1Failed>;
  readonly deleteAutomaticSignup: (raidId: number, memberId: string, updatedAt: string, cutoff: string, eventVersion: number, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly withdrawSignup: (at: string, memberSeq: number | null, raidId: number, memberId: string, updatedAt: string, eventPlace: string, fenceSeq: number | null, eventVersion: number) => Effect.Effect<boolean, D1Failed>;
  readonly upsertMemberResponse: (input: UpsertMemberResponseInput) => Effect.Effect<void, D1Failed>;
  readonly listRaidOutSignups: (eventId: string, now: string, idsJson: string) => Effect.Effect<readonly RaidOutSignupRow[], D1Failed>;
  readonly listActiveAbsences: (localDate: string, idsJson: string) => Effect.Effect<readonly ActiveAbsenceRow[], D1Failed>;
  readonly listRaidAwayDecisions: (eventId: string, now: string, idsJson: string) => Effect.Effect<readonly RaidAwayDecisionRow[], D1Failed>;
  readonly restoreAutomaticSeat: (state: "in" | "late", now: string, memberId: string, eventId: string, localDate: string) => Effect.Effect<void, D1Failed>;
  readonly listConvertedSeats: (eventId: string, reason: string, startsAt: string, now: string, idsJson: string, localDate: string) => Effect.Effect<readonly ConvertedSeatRow[], D1Failed>;
  readonly readRaidEventId: (raidId: number) => Effect.Effect<string | null, D1Failed>;
  readonly moveOptionalSeriesChannel: (toChannelId: string, now: string, fromChannelId: string) => Effect.Effect<void, D1Failed>;
  readonly listMovableRaidEvents: (fromChannelId: string, now: string, optional: boolean) => Effect.Effect<readonly RaidIdRow[], D1Failed>;
}>()("tiger/bot/EventRaidStore") {
  static layer(db: D1Database): Layer.Layer<EventRaidStore> {
    return Layer.succeed(EventRaidStore, EventRaidStore.of({
      readRaidVersion: raidId => tryD1("event-raid.readRaidVersion", () =>
        db.prepare(READ_RAID_VERSION_SQL).bind(raidId).first<RaidVersionRow>()),

      cancelUnofficialRaid: (now, reason, version, eventId) => tryD1("event-raid.cancelUnofficialRaid", async () =>
        (await db.prepare(CANCEL_UNOFFICIAL_RAID_SQL).bind(now, reason, version, eventId, version).run()).meta.changes === 1),

      readRaidVersionByEvent: eventId => tryD1("event-raid.readRaidVersionByEvent", () =>
        db.prepare(READ_RAID_VERSION_BY_EVENT_SQL).bind(eventId).first<RaidVersionRow>()),

      insertRaidIgnore: input => Effect.asVoid(tryD1("event-raid.insertRaidIgnore", () =>
        db.prepare(INSERT_RAID_IGNORE_SQL).bind(
          input.startsAt, input.endsAt, input.title, input.title, input.capacity, input.optional,
          input.status, input.eventId, input.now, input.cancelledAt, input.cancelReason, input.heldUntil,
          input.signupClosesAt ?? null,
        ).run())),

      restoreUnofficialRaid: (eventId, reason, version) => Effect.asVoid(tryD1("event-raid.restoreUnofficialRaid", () =>
        db.prepare(RESTORE_UNOFFICIAL_RAID_SQL).bind(eventId, reason, version).run())),

      expireUnconfirmedRaid: input => tryD1("event-raid.expireUnconfirmedRaid", async (): Promise<ExpireUnconfirmedRaidOutcome> => {
        const result = await db.prepare(EXPIRE_UNCONFIRMED_RAID_SQL).bind(
          input.now,
          input.reason,
          input.heldUntil,
          input.eventId,
          input.now,
          input.expectedVersion,
        ).run();

        if (result.meta.changes === 1) return "expired";

        const state = await db.prepare(READ_EXPIRY_RAID_STATE_SQL).bind(input.eventId).first<{
          readonly status: string;
          readonly cancel_reason: string | null;
          readonly has_confirmed: number;
        }>();

        if (state === null) return "stale";

        if (state.has_confirmed === 1) return "confirmed";

        if (state.status === "cancelled" && state.cancel_reason === input.reason) return "expired";

        return "stale";
      }),

      restoreExpiredRaid: (eventId, reason, version) => Effect.asVoid(tryD1("event-raid.restoreExpiredRaid", () =>
        db.prepare(RESTORE_EXPIRED_RAID_SQL).bind(eventId, reason, version).run())),

      updateRaidFromEvent: input => tryD1("event-raid.updateRaidFromEvent", async () =>
        (await db.prepare(UPDATE_RAID_FROM_EVENT_SQL).bind(
          input.startsAt, input.endsAt, input.title, input.title, input.capacity, input.version,
          input.heldUntil, input.signupClosesAt ?? null, input.optionalFlag, input.now, input.optionalValue, input.cancelled,
          input.now, input.cancelled, input.cancelReason ?? "Cancelled in the events app.", input.cancelled, input.eventId, input.version,
        ).run()).meta.changes === 1),

      readRaidIdByEvent: eventId => tryD1("event-raid.readRaidIdByEvent", async () =>
        (await db.prepare(READ_RAID_ID_BY_EVENT_SQL).bind(eventId).first<{ readonly id: number }>())?.id ?? null),

      readRaidOptionalByEvent: eventId => tryD1("event-raid.readRaidOptionalByEvent", async () =>
        (await db.prepare(READ_RAID_OPTIONAL_BY_EVENT_SQL).bind(eventId).first<{ readonly is_optional: number }>())?.is_optional === 1),

      listRaidSignups: raidId => tryD1("event-raid.listRaidSignups", async () =>
        (await db.prepare(LIST_RAID_SIGNUPS_SQL).bind(raidId).all()).results).pipe(Effect.map(decodeRaidSignupRows)),

      listActiveMembers: memberIdsJson => tryD1("event-raid.listActiveMembers", async () =>
        (await db.prepare(LIST_ACTIVE_MEMBERS_SQL).bind(memberIdsJson).all()).results).pipe(Effect.map(decodeIdRows)),

      listActiveCharacters: memberIdsJson => tryD1("event-raid.listActiveCharacters", async () =>
        (await db.prepare(LIST_ACTIVE_CHARACTERS_SQL).bind(memberIdsJson).all()).results).pipe(Effect.map(decodeActiveCharacterRows)),

      bumpSignupDecisionSeq: input => tryD1("event-raid.bumpSignupDecisionSeq", async () => {
        const explicitFlag = input.explicit ? 1 : 0;

        return (await db.prepare(BUMP_SIGNUP_SEQ_SQL).bind(
          input.memberSeq,
          input.raidId,
          input.memberId,
          input.memberSeq,
          input.raidId,
          input.eventVersion,
          input.localDate,
          input.localDate,
          explicitFlag,
          input.joinedAt,
          input.joinedAt,
        ).run()).meta.changes !== 0;
      }),

      upsertDepartedSignup: input => tryD1("event-raid.upsertDepartedSignup", async () => {
        const explicitFlag = input.explicit ? 1 : 0;

        return (await db.prepare(UPSERT_DEPARTED_SIGNUP_SQL).bind(
          input.now,
          input.place,
          input.memberId,
          input.raidId,
          input.eventVersion,
          input.now,
          input.localDate,
          input.localDate,
          explicitFlag,
          input.joinedAt,
          input.joinedAt,
        ).run()).meta.changes !== 0;
      }),

      placeExistingSignup: input => tryD1("event-raid.placeExistingSignup", async () => {
        const explicitFlag = input.explicit ? 1 : 0;

        return (await db.prepare(PLACE_EXISTING_SIGNUP_SQL).bind(
          input.place,
          input.memberSeq,
          input.memberSeq,
          input.memberSeq,
          input.raidId,
          input.memberId,
          input.fenceSeq,
          input.fenceSeq,
          input.raidId,
          input.eventVersion,
          input.localDate,
          input.localDate,
          explicitFlag,
          input.joinedAt,
          input.joinedAt,
        ).run()).meta.changes !== 0;
      }),

      upsertAttendeeSignup: input => tryD1("event-raid.upsertAttendeeSignup", async () => {
        const explicitFlag = input.explicit ? 1 : 0;

        return (await db.prepare(UPSERT_ATTENDEE_SIGNUP_SQL).bind(
          input.memberId,
          input.characterId,
          input.state,
          input.now,
          input.place,
          input.memberSeq,
          input.raidId,
          input.eventVersion,
          input.memberId,
          input.localDate,
          input.localDate,
          explicitFlag,
          input.joinedAt,
          input.memberId,
          input.joinedAt,
          input.fenceSeq,
          input.fenceSeq,
          explicitFlag,
          input.joinedAt,
          input.memberSeq,
          input.memberSeq,
          input.joinedAt,
        ).run()).meta.changes !== 0;
      }),

      releaseSignupPlace: (raidId, memberId, eventPlace, eventVersion) => tryD1("event-raid.releaseSignupPlace", async () =>
        (await db.prepare(RELEASE_SIGNUP_PLACE_SQL).bind(raidId, memberId, eventPlace, raidId, eventVersion).run()).meta.changes !== 0),

      deleteAutomaticSignup: (raidId, memberId, updatedAt, cutoff, eventVersion, now) => tryD1("event-raid.deleteAutomaticSignup", async () =>
        (await db.prepare(DELETE_AUTOMATIC_SIGNUP_SQL).bind(raidId, memberId, updatedAt, cutoff, raidId, eventVersion, now, raidId, memberId).run()).meta.changes > 0),

      withdrawSignup: (at, memberSeq, raidId, memberId, updatedAt, eventPlace, fenceSeq, eventVersion) => tryD1("event-raid.withdrawSignup", async () =>
        (await db.prepare(WITHDRAW_SIGNUP_SQL).bind(at, memberSeq, memberSeq, memberSeq, raidId, memberId, updatedAt, eventPlace, fenceSeq, fenceSeq, raidId, eventVersion).run()).meta.changes !== 0),

      upsertMemberResponse: input => Effect.asVoid(tryD1("event-raid.upsertMemberResponse", () =>
        input.state === "pending"
          ? db.prepare(UPSERT_PENDING_MEMBER_RESPONSE_SQL).bind(
            input.source, input.updatedAt, input.memberId, input.raidId, input.eventVersion,
          ).run()
          : db.prepare(UPSERT_MEMBER_RESPONSE_SQL).bind(
            input.state, input.decisionSeq, input.source, input.updatedAt, input.memberId, input.raidId, input.eventVersion,
          ).run())),

      listRaidOutSignups: (eventId, now, idsJson) => tryD1("event-raid.listRaidOutSignups", async () =>
        (await db.prepare(LIST_RAID_OUT_SIGNUPS_SQL).bind(eventId, now, idsJson).all()).results).pipe(Effect.map(decodeRaidOutSignupRows)),

      listActiveAbsences: (localDate, idsJson) => tryD1("event-raid.listActiveAbsences", async () =>
        (await db.prepare(LIST_ACTIVE_ABSENCES_SQL).bind(localDate, localDate, idsJson, localDate, localDate).all()).results).pipe(Effect.map(decodeActiveAbsenceRows)),

      listRaidAwayDecisions: (eventId, now, idsJson) => tryD1("event-raid.listRaidAwayDecisions", async () =>
        (await db.prepare(LIST_RAID_AWAY_DECISIONS_SQL).bind(eventId, now, idsJson).all()).results).pipe(Effect.map(decodeRaidAwayDecisionRows)),

      restoreAutomaticSeat: (state, now, memberId, eventId, localDate) => Effect.asVoid(tryD1("event-raid.restoreAutomaticSeat", () =>
        db.prepare(RESTORE_AUTOMATIC_SEAT_SQL).bind(state, now, memberId, eventId, now, localDate, localDate).run())),

      listConvertedSeats: (eventId, reason, startsAt, now, idsJson, localDate) => tryD1("event-raid.listConvertedSeats", async () =>
        (await db.prepare(LIST_CONVERTED_SEATS_SQL).bind(eventId, reason, startsAt, now, idsJson, localDate, localDate).all()).results).pipe(Effect.map(decodeConvertedSeatRows)),

      readRaidEventId: raidId => tryD1("event-raid.readRaidEventId", async () =>
        (await db.prepare(READ_RAID_EVENT_ID_SQL).bind(raidId).first<{ readonly event_id: string | null }>())?.event_id ?? null),

      moveOptionalSeriesChannel: (toChannelId, now, fromChannelId) => Effect.asVoid(tryD1("event-raid.moveOptionalSeriesChannel", () =>
        db.prepare(MOVE_OPTIONAL_SERIES_CHANNEL_SQL).bind(toChannelId, now, fromChannelId).run())),

      listMovableRaidEvents: (fromChannelId, now, optional) => tryD1("event-raid.listMovableRaidEvents", async () => {
        const filter = optional ? "AND r.is_optional = 1" : "AND r.is_optional = 0";

        return (await db.prepare(`
    SELECT e.id FROM event_index AS e JOIN raids AS r ON r.event_id = e.id
    WHERE e.channel_id = ? AND e.status = 'published' AND r.status = 'planned' AND julianday(e.starts_at) > julianday(?) ${filter}
    ORDER BY e.starts_at, e.id LIMIT 20
  `).bind(fromChannelId, now).all()).results;
      }).pipe(Effect.map(decodeIdRows)),
    }));
  }
}
