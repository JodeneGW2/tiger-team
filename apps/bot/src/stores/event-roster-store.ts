import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ASSIGNED_RAID_ROLE_SQL, latestConfirmedProposalIdSql } from "./raid-store.ts";
import { tryD1, type D1Failed } from "./d1.ts";

const baseCharacterFields = {
  id: Schema.Finite,
  member_id: Schema.String,
  class: Schema.String,
  role: Schema.String,
  is_main: Schema.Finite,
  first_name: Schema.String,
  last_name: Schema.String,
};

const rosterCharacterRowSchema = Schema.Struct(baseCharacterFields);

const cardCharacterRowSchema = Schema.Struct({
  ...baseCharacterFields,
  saved_id: Schema.NullOr(Schema.Finite),
});

const rosterSavedSignupRowSchema = Schema.Struct({
  assigned_role: Schema.NullOr(Schema.String),
  event_id: Schema.String,
  member_id: Schema.String,
  character_id: Schema.NullOr(Schema.Finite),
  raid_group: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))),
});

const decodeCardCharacterRows = Schema.decodeUnknownSync(Schema.Array(cardCharacterRowSchema));

const decodeRosterCharacterRows = Schema.decodeUnknownSync(Schema.Array(rosterCharacterRowSchema));

const decodeRosterSavedSignupRows = Schema.decodeUnknownSync(Schema.Array(rosterSavedSignupRowSchema));

export type RosterCharacterRow = typeof rosterCharacterRowSchema.Type;

export type CardCharacterRow = typeof cardCharacterRowSchema.Type;

export type RosterSavedSignupRow = typeof rosterSavedSignupRowSchema.Type;

export interface ConfirmedSeatRow {
  member_id: string;
  display_name: string;
  role: string;
}

export interface ReserveSeatRow {
  member_id: string;
  role: string;
}

export interface AwayNameRow {
  name: string | null;
}

export interface OmittedMemberRow {
  member_id: string;
  omitted_at: string;
}

export interface RosterScheduleRow {
  id: number;
  eventId: string | null;
  title: string;
  startsAt: string;
  size: number;
  is_optional: number;
  signupCrews: string | null;
  draft: number;
  confirmed: number;
}

export interface RosterLineupRow {
  id: number;
  name: string;
  class: string;
  spec: string | null;
  role: string;
  crew: string | null;
  rank: string;
  state: string | null;
  away: number;
  character_id: number | null;
  raid_group: number | null;
  updated_at: string | null;
  roster_omitted_at: string | null;
}

const READ_CONFIRMED_PROPOSAL_ID_SQL = `
    SELECT p.id FROM raids AS r JOIN raid_roster_proposals AS p ON p.id = (${latestConfirmedProposalIdSql("r.id")})
    WHERE r.event_id = ? ORDER BY p.confirmed_at DESC, p.id DESC LIMIT 1
  `;

const LIST_CONFIRMED_MAIN_SEATS_SQL = `
    SELECT s.member_id, m.display_name, p.role
    FROM raids r
    JOIN raid_roster_proposal_members p ON p.proposal_id = ? AND p.seat_kind = 'main'
    JOIN signups s ON s.raid_id = r.id AND s.member_id = p.member_id
    JOIN members m ON m.id = s.member_id AND m.left_at IS NULL
    JOIN characters c ON c.id = s.character_id AND c.member_id = s.member_id AND c.archived_at IS NULL
    LEFT JOIN json_each(?) AS answer ON answer.key = s.member_id
    WHERE r.event_id = ? AND r.status = 'planned' AND (s.event_place IS NULL OR answer.key IS NOT NULL)
      AND (
        s.state IN ('in', 'late')
        OR s.state = 'reserve' AND s.event_place LIKE '%:waiting'
        OR s.state = 'out'
          AND json_extract(answer.value, '$.explicit') = 1
          AND (
            julianday(json_extract(answer.value, '$.joinedAt')) > julianday(s.updated_at)
            OR (
              json_extract(answer.value, '$.memberSeq') IS NOT NULL
              AND s.event_decision_seq IS NOT NULL
              AND json_extract(answer.value, '$.memberSeq') > s.event_decision_seq
              AND julianday(json_extract(answer.value, '$.joinedAt')) >= julianday(s.updated_at)
            )
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM absences a
        WHERE a.member_id = s.member_id AND a.from_date <= ? AND a.to_date >= ?
          AND (
            answer.value IS NULL
            OR COALESCE(json_extract(answer.value, '$.explicit'), 0) <> 1
            OR julianday(json_extract(answer.value, '$.joinedAt')) <= julianday(a.created_at)
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM raid_away_decisions d
        WHERE d.raid_id = r.id AND d.member_id = s.member_id
          AND (
            answer.value IS NULL
            OR COALESCE(json_extract(answer.value, '$.explicit'), 0) <> 1
            OR julianday(json_extract(answer.value, '$.joinedAt')) <= julianday(d.decided_at)
          )
      )
    ORDER BY p.seat_order
  `;

const LIST_CONFIRMED_RESERVE_SEATS_SQL = "SELECT member_id, role FROM raid_roster_proposal_members WHERE proposal_id = ? AND seat_kind = 'reserve'";

const LIST_AWAY_NAMES_SQL = `
      SELECT (SELECT c.first_name || ' ' || c.last_name FROM characters c WHERE c.member_id = s.member_id AND c.archived_at IS NULL
          ORDER BY COALESCE(c.id = s.character_id, 0) DESC, c.is_main DESC, c.id LIMIT 1) AS name
      FROM raids r
      JOIN signups s ON s.raid_id = r.id AND s.state = 'out' AND s.roster_omitted_at IS NOT s.updated_at
      JOIN members m ON m.id = s.member_id AND m.left_at IS NULL
      WHERE r.event_id = ? AND r.status <> 'cancelled' AND s.member_id NOT IN (SELECT value FROM json_each(?))
    `;

const LIST_OMITTED_MEMBERS_SQL = `
    SELECT s.member_id, s.roster_omitted_at AS omitted_at FROM raids r JOIN signups s ON s.raid_id = r.id
    WHERE r.event_id = ? AND s.state = 'out' AND s.roster_omitted_at = s.updated_at
  `;

const LIST_SCHEDULE_SQL = `SELECT id, event_id AS eventId, COALESCE(NULLIF(title,''),instance) AS title, starts_at AS startsAt, size, is_optional,
    (SELECT GROUP_CONCAT(DISTINCT m.crew) FROM signups s JOIN members m ON m.id = s.member_id
      WHERE s.raid_id = r.id AND s.state IN ('in', 'late', 'reserve')) AS signupCrews,
    EXISTS (SELECT 1 FROM raid_roster_proposals WHERE raid_id = r.id AND status = 'draft' AND expires_at > ?) AS draft,
    EXISTS (SELECT 1 FROM raid_roster_proposals WHERE raid_id = r.id AND status = 'confirmed') AS confirmed
    FROM raids r WHERE status = 'planned' AND starts_at > ? ORDER BY starts_at, id`;

const LIST_LINEUP_SQL = `SELECT c.id, c.first_name || ' ' || c.last_name AS name, c.class, c.spec,
    COALESCE(${ASSIGNED_RAID_ROLE_SQL}, c.role) AS role, m.crew, m.rank, s.state, s.raid_group, s.updated_at,
    s.roster_omitted_at, s.character_id, EXISTS(SELECT 1 FROM absences a WHERE a.member_id = m.id AND a.from_date <= ? AND a.to_date >= ?) AS away
    FROM members m LEFT JOIN signups s ON s.member_id = m.id AND s.raid_id = ?
    LEFT JOIN raid_roster_proposal_members pm ON pm.member_id = m.id AND pm.proposal_id = ?
    JOIN characters c ON c.member_id = m.id AND c.id = COALESCE(s.character_id, pm.character_id, (SELECT id FROM characters
      WHERE member_id = m.id AND archived_at IS NULL ORDER BY is_main DESC, id LIMIT 1))
    WHERE m.left_at IS NULL AND c.archived_at IS NULL ORDER BY name, c.id`;

const UPSERT_ROSTER_LAUNCH_SQL = "INSERT OR REPLACE INTO event_roster_launches (member_id, expires_at) VALUES (?, ?)";

const LIST_CARD_CHARACTERS_SQL = `
      SELECT c.id, c.member_id, c.class, c.is_main, c.first_name, c.last_name, s.character_id AS saved_id,
        CASE WHEN s.character_id = c.id THEN COALESCE(${ASSIGNED_RAID_ROLE_SQL}, c.role) ELSE c.role END AS role
      FROM characters AS c
      LEFT JOIN raids r ON r.event_id = ?
      LEFT JOIN signups s ON s.raid_id = r.id AND s.member_id = c.member_id
      WHERE c.archived_at IS NULL AND c.member_id IN (SELECT value FROM json_each(?)) ORDER BY c.id
    `;

const LIST_ROSTER_CHARACTERS_SQL = `
      SELECT c.id, c.member_id, c.class, c.role, c.is_main, c.first_name, c.last_name FROM characters AS c
      WHERE c.archived_at IS NULL AND c.member_id IN (SELECT value FROM json_each(?)) ORDER BY c.id
    `;

const LIST_ROSTER_SAVED_SIGNUPS_SQL = `
      SELECT r.event_id, s.member_id, s.character_id, s.raid_group, ${ASSIGNED_RAID_ROLE_SQL} AS assigned_role FROM signups AS s JOIN raids AS r ON r.id = s.raid_id
      WHERE r.event_id IN (SELECT value FROM json_each(?)) AND s.member_id IN (SELECT value FROM json_each(?))
    `;

export class EventRosterStore extends Context.Service<EventRosterStore, {
  readonly readConfirmedProposalId: (eventId: string) => Effect.Effect<string | null, D1Failed>;
  readonly listConfirmedMainSeats: (proposalId: string, answersJson: string, eventId: string, localDate: string) => Effect.Effect<readonly ConfirmedSeatRow[], D1Failed>;
  readonly listConfirmedReserveSeats: (proposalId: string) => Effect.Effect<readonly ReserveSeatRow[], D1Failed>;
  readonly listAwayNames: (eventId: string, shownJson: string) => Effect.Effect<readonly AwayNameRow[], D1Failed>;
  readonly listOmittedMembers: (eventId: string) => Effect.Effect<readonly OmittedMemberRow[], D1Failed>;
  readonly listSchedule: (now: string) => Effect.Effect<readonly RosterScheduleRow[], D1Failed>;
  readonly listLineup: (day: string, raidId: number, draftId: string | null) => Effect.Effect<readonly RosterLineupRow[], D1Failed>;
  readonly upsertRosterLaunch: (memberId: string, expiresAt: string) => Effect.Effect<void, D1Failed>;
  readonly listCardCharacters: (eventId: string, memberIdsJson: string) => Effect.Effect<readonly CardCharacterRow[], D1Failed>;
  readonly listRosterCharacters: (memberIdsJson: string) => Effect.Effect<readonly RosterCharacterRow[], D1Failed>;
  readonly listRosterSavedSignups: (eventIdsJson: string, memberIdsJson: string) => Effect.Effect<readonly RosterSavedSignupRow[], D1Failed>;
}>()("tiger/bot/EventRosterStore") {
  static layer(db: D1Database): Layer.Layer<EventRosterStore> {
    return Layer.succeed(EventRosterStore, EventRosterStore.of({
      readConfirmedProposalId: eventId => tryD1("event-roster.readConfirmedProposalId", async () =>
        (await db.prepare(READ_CONFIRMED_PROPOSAL_ID_SQL).bind(eventId).first<{ readonly id: string }>())?.id ?? null),

      listConfirmedMainSeats: (proposalId, answersJson, eventId, localDate) => tryD1("event-roster.listConfirmedMainSeats", async () =>
        (await db.prepare(LIST_CONFIRMED_MAIN_SEATS_SQL).bind(proposalId, answersJson, eventId, localDate, localDate).all<ConfirmedSeatRow>()).results),

      listConfirmedReserveSeats: proposalId => tryD1("event-roster.listConfirmedReserveSeats", async () =>
        (await db.prepare(LIST_CONFIRMED_RESERVE_SEATS_SQL).bind(proposalId).all<ReserveSeatRow>()).results),

      listAwayNames: (eventId, shownJson) => tryD1("event-roster.listAwayNames", async () =>
        (await db.prepare(LIST_AWAY_NAMES_SQL).bind(eventId, shownJson).all<AwayNameRow>()).results),

      listOmittedMembers: eventId => tryD1("event-roster.listOmittedMembers", async () =>
        (await db.prepare(LIST_OMITTED_MEMBERS_SQL).bind(eventId).all<OmittedMemberRow>()).results),

      listSchedule: now => tryD1("event-roster.listSchedule", async () =>
        (await db.prepare(LIST_SCHEDULE_SQL).bind(now, now).all<RosterScheduleRow>()).results),

      listLineup: (day, raidId, draftId) => tryD1("event-roster.listLineup", async () =>
        (await db.prepare(LIST_LINEUP_SQL).bind(day, day, raidId, draftId).all<RosterLineupRow>()).results),

      upsertRosterLaunch: (memberId, expiresAt) => Effect.asVoid(tryD1("event-roster.upsertRosterLaunch", () =>
        db.prepare(UPSERT_ROSTER_LAUNCH_SQL).bind(memberId, expiresAt).run())),

      listCardCharacters: (eventId, memberIdsJson) => tryD1("event-roster.listCardCharacters", async () =>
        decodeCardCharacterRows((await db.prepare(LIST_CARD_CHARACTERS_SQL).bind(eventId, memberIdsJson).all()).results)),

      listRosterCharacters: memberIdsJson => tryD1("event-roster.listRosterCharacters", async () =>
        decodeRosterCharacterRows((await db.prepare(LIST_ROSTER_CHARACTERS_SQL).bind(memberIdsJson).all()).results)),

      listRosterSavedSignups: (eventIdsJson, memberIdsJson) => tryD1("event-roster.listRosterSavedSignups", async () =>
        decodeRosterSavedSignupRows((await db.prepare(LIST_ROSTER_SAVED_SIGNUPS_SQL).bind(eventIdsJson, memberIdsJson).all()).results)),
    }));
  }
}
