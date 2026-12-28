import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";
import { latestConfirmedProposalIdSql, signupRankSql } from "./raid-store.ts";

const PENDING_REMINDER_SQL = `r.status = 'planned' AND r.is_optional = 0
  AND NOT EXISTS (SELECT 1 FROM raid_roster_proposals p WHERE p.raid_id = r.id AND p.status = 'confirmed')`;

export interface ProposalMemberStatusRow {
  readonly id: number;
  readonly class: string;
  readonly spec: string | null;
  readonly name: string;
  readonly seat_kind: string;
  readonly signup_state: string | null;
  readonly signup_character_id: number | null;
  readonly blocked: string | null;
}

export interface RosterPlayerRow {
  readonly id: number;
  readonly class: string;
  readonly spec: string | null;
  readonly name: string;
  readonly blocked: string | null;
}

export interface ReportBoardData {
  readonly proposalMembers: readonly ProposalMemberStatusRow[];
  readonly externalAbsences: readonly RosterPlayerRow[];
  readonly driftChanged: boolean;
}

export interface SyncCardStateRow {
  readonly event_id: string | null;
  readonly received_at: string | null;
  readonly changed: number;
}

export interface PendingRosterReminderRaid {
  readonly id: number;
  readonly starts_at: string;
}

function makeRosterCardService(db: D1Database) {
  return {
    readReportBoard: (
      proposalId: string,
      raidId: number,
      day: string,
      optional: boolean,
      confirmed: boolean,
      grouped: boolean,
    ): Effect.Effect<ReportBoardData, D1Failed> =>
      tryD1("roster-card.readReportBoard", async () => {
        const [proposalMembers, externalAbsences, drift] = await Promise.all([
          db.prepare(`SELECT c.id, c.class, c.spec, c.first_name || ' ' || c.last_name AS name,
            p.seat_kind, s.state AS signup_state, s.character_id AS signup_character_id,
            CASE WHEN m.left_at IS NOT NULL OR c.archived_at IS NOT NULL THEN 'Unavailable'
              WHEN NOT ${signupRankSql("m.rank", "? = 1")} THEN 'Social member'
              WHEN EXISTS (SELECT 1 FROM absences a WHERE a.member_id = m.id AND ? BETWEEN a.from_date AND a.to_date) THEN 'Away'
              WHEN s.state = 'out' AND (s.roster_omitted_at IS NULL OR s.roster_omitted_at <> s.updated_at) THEN 'Signed out'
              WHEN s.character_id IS NOT NULL AND s.character_id <> p.character_id THEN 'Unavailable'
              WHEN ? = 1 AND s.member_id IS NULL THEN 'Signup required'
              ELSE NULL END AS blocked
            FROM raid_roster_proposal_members p JOIN characters c ON c.id = p.character_id
            JOIN members m ON m.id = p.member_id LEFT JOIN signups s ON s.raid_id = p.raid_id AND s.member_id = m.id
            WHERE p.proposal_id = ? ORDER BY name, c.id`).bind(optional ? 1 : 0, day, optional ? 1 : 0, proposalId)
            .all<ProposalMemberStatusRow>(),
          db.prepare(`SELECT c.id, c.class, c.spec, c.first_name || ' ' || c.last_name AS name,
            CASE WHEN EXISTS (SELECT 1 FROM absences a WHERE a.member_id = m.id AND ? BETWEEN a.from_date AND a.to_date) THEN 'Away'
              ELSE 'Signed out' END AS blocked
            FROM members m LEFT JOIN signups s ON s.member_id = m.id AND s.raid_id = ?
            JOIN characters c ON c.member_id = m.id AND c.id = COALESCE(s.character_id, (SELECT id FROM characters
              WHERE member_id = m.id AND archived_at IS NULL ORDER BY is_main DESC, id LIMIT 1))
            WHERE m.left_at IS NULL AND c.archived_at IS NULL AND ${signupRankSql("m.rank", "? = 1")}
              AND NOT EXISTS (SELECT 1 FROM raid_roster_proposal_members p WHERE p.proposal_id = ? AND p.member_id = m.id)
              AND (EXISTS (SELECT 1 FROM absences a WHERE a.member_id = m.id AND ? BETWEEN a.from_date AND a.to_date)
                OR (s.state = 'out' AND (s.roster_omitted_at IS NULL OR s.roster_omitted_at <> s.updated_at)))
            ORDER BY name, c.id`).bind(day, raidId, optional ? 1 : 0, proposalId, day)
            .all<RosterPlayerRow>(),
          confirmed
            ? db.prepare(`SELECT
                EXISTS (SELECT 1 FROM raid_roster_proposal_members m
                  LEFT JOIN signups s ON s.raid_id = m.raid_id AND s.member_id = m.member_id
                  WHERE m.proposal_id = ? AND (
                    s.member_id IS NULL OR s.character_id IS NOT m.character_id
                    OR (m.seat_kind = 'main' AND (s.state NOT IN ('in', 'late') OR (? = 1 AND s.raid_group IS NOT m.raid_group)))
                    OR (m.seat_kind = 'reserve' AND (s.state <> 'reserve' OR (? = 1 AND s.raid_group IS NOT NULL)))
                  ))
                OR EXISTS (SELECT 1 FROM signups s JOIN members u ON u.id = s.member_id AND u.left_at IS NULL
                  WHERE s.raid_id = ? AND s.state IN ('in', 'late', 'reserve', 'tentative')
                    AND NOT EXISTS (SELECT 1 FROM raid_roster_proposal_members m WHERE m.proposal_id = ? AND m.member_id = s.member_id)) AS changed`)
              .bind(proposalId, grouped ? 1 : 0, grouped ? 1 : 0, raidId, proposalId)
              .first<{ readonly changed: number }>()
            : Promise.resolve(null),
        ]);

        return {
          proposalMembers: proposalMembers.results,
          externalAbsences: externalAbsences.results,
          driftChanged: Boolean(drift?.changed),
        };
      }),

    recordCalendarReceipt: (member: string, now: string, layoutsJson: string): Effect.Effect<void, D1Failed> =>
      Effect.asVoid(tryD1("roster-card.recordCalendarReceipt", () =>
        db.prepare(`INSERT OR IGNORE INTO roster_calendar_receipts (proposal_id, member_id, received_at)
          SELECT p.id, ?, ? FROM json_each(?) layout
          JOIN raids r ON r.event_id = json_extract(layout.value, '$.id')
          JOIN raid_roster_proposals p ON p.id = (${latestConfirmedProposalIdSql("r.id")})
          WHERE r.status = 'planned' AND p.confirmed_at IS NOT NULL
            AND json_array_length(layout.value, '$.seats') = (
              SELECT count(*) FROM raid_roster_proposal_members WHERE proposal_id = p.id AND seat_kind = 'main'
            )
            AND NOT EXISTS (
              SELECT 1 FROM raid_roster_proposal_members m JOIN characters c ON c.id = m.character_id
              WHERE m.proposal_id = p.id AND m.seat_kind = 'main' AND NOT EXISTS (
                SELECT 1 FROM json_each(layout.value, '$.seats') seat
                WHERE json_extract(seat.value, '$[0]') = c.first_name || ' ' || c.last_name
                  AND json_extract(seat.value, '$[1]') = m.raid_group
              )
            )`).bind(member, now, layoutsJson).run(),
      )),

    readSyncCardState: (proposalId: string, member: string): Effect.Effect<SyncCardStateRow | null, D1Failed> =>
      tryD1("roster-card.readSyncCardState", () =>
        db.prepare(`SELECT r.event_id, receipt.received_at,
          EXISTS (SELECT 1 FROM raid_roster_proposal_members m
            LEFT JOIN signups s ON s.raid_id = m.raid_id AND s.member_id = m.member_id
            WHERE m.proposal_id = p.id AND m.seat_kind = 'main' AND (
              s.raid_group IS NOT m.raid_group OR s.character_id IS NOT m.character_id OR s.state NOT IN ('in','late')
            )) OR EXISTS (SELECT 1 FROM signups s WHERE s.raid_id = p.raid_id AND s.state IN ('in','late')
              AND NOT EXISTS (SELECT 1 FROM raid_roster_proposal_members m
                WHERE m.proposal_id = p.id AND m.seat_kind = 'main' AND m.member_id = s.member_id)) AS changed
          FROM raid_roster_proposals p JOIN raids r ON r.id = p.raid_id
          LEFT JOIN roster_calendar_receipts receipt ON receipt.proposal_id = p.id AND receipt.member_id = ?
          WHERE p.id = ? AND p.status = 'confirmed'`).bind(member, proposalId).first<SyncCardStateRow>(),
      ),

    isRosterReminderCurrent: (raid: string, startIso: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("roster-card.isRosterReminderCurrent", async () =>
        await db.prepare(`SELECT 1 FROM raids r WHERE r.id = ? AND julianday(r.starts_at) = julianday(?) AND ${PENDING_REMINDER_SQL}`)
          .bind(raid, startIso).first() !== null,
      ),

    listPendingRosterReminderRaids: (now: string): Effect.Effect<readonly PendingRosterReminderRaid[], D1Failed> =>
      tryD1("roster-card.listPendingRosterReminderRaids", async () => {
        const raids = await db.prepare(`SELECT r.id, r.starts_at FROM raids r
          WHERE ${PENDING_REMINDER_SQL} AND julianday(r.starts_at) BETWEEN julianday(?) AND julianday(?, '+3 days')`)
          .bind(now, now).all<PendingRosterReminderRaid>();

        return raids.results;
      }),
  };
}

export type RosterCardService = ReturnType<typeof makeRosterCardService>;

export class RosterCardStore extends Context.Service<RosterCardStore, RosterCardService>()("tiger/bot/RosterCardStore") {
  static layer(db: D1Database): Layer.Layer<RosterCardStore> {
    return Layer.succeed(RosterCardStore, RosterCardStore.of(makeRosterCardService(db)));
  }
}
