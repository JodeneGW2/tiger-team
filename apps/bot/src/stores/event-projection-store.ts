import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";
import { signupRankSql } from "./raid-store.ts";

export interface ProjectionRaidRow {
  readonly id: number;
  readonly is_optional: number;
  readonly starts_at: string;
}

export interface ProjectionSignupRow {
  readonly state: string;
  readonly event_decision_seq: number | null;
}

export interface ProjectionEvidenceRow {
  readonly event_decision_seq: number | null;
}

export interface ProjectionCharacterRaidRow {
  readonly status: string;
  readonly event_version: number | null;
}

const READ_EVIDENCE_SEQ_SQL = "SELECT event_decision_seq FROM raid_withdrawals WHERE raid_id = ? AND member_id = ?";

const UPSERT_WITHDRAWAL_EVIDENCE_SQL = `INSERT INTO raid_withdrawals (raid_id, member_id, updated_at, source, event_decision_seq)
      SELECT raid_id, member_id, updated_at, ?, ?
      FROM signups
      WHERE raid_id = ? AND member_id = ? AND state = 'out' AND updated_at = ?
        AND (event_decision_seq IS NULL OR event_decision_seq <= ?)
      ON CONFLICT (raid_id, member_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        source = excluded.source,
        event_decision_seq = excluded.event_decision_seq
      WHERE (raid_withdrawals.event_decision_seq IS NULL OR raid_withdrawals.event_decision_seq < excluded.event_decision_seq)
        AND julianday(raid_withdrawals.updated_at) <= julianday(excluded.updated_at)`;

const READ_PLANNED_RAID_SQL = "SELECT id, is_optional, starts_at FROM raids WHERE event_id = ? AND status = 'planned'";

const READ_SIGNUP_SQL = "SELECT state, event_decision_seq FROM signups WHERE raid_id = ? AND member_id = ?";

const WITHDRAW_EXISTING_SIGNUP_SQL = `UPDATE signups
      SET state = 'out', event_place = NULL, raid_group = NULL, updated_at = ?, roster_omitted_at = NULL, event_decision_seq = ?
      WHERE raid_id = ? AND member_id = ?
        AND (event_place IS NULL OR ? = 1)
        AND (event_decision_seq IS NULL OR event_decision_seq < ?)
        AND (state <> 'out' OR roster_omitted_at = updated_at OR julianday(updated_at) < julianday(?))
        AND julianday(updated_at) <= julianday(?)`;

const INSERT_WITHDRAWAL_WITH_PLACE_SQL = `INSERT OR IGNORE INTO signups (raid_id, member_id, state, updated_at, event_decision_seq)
      SELECT r.id, m.id, 'out', ?, ?
      FROM raids AS r
      JOIN members AS m ON m.id = ? AND m.left_at IS NULL
      WHERE r.id = ? AND r.status = 'planned'`;

const INSERT_OPTIONAL_WITHDRAWAL_SQL = `INSERT OR IGNORE INTO signups (raid_id, member_id, character_id, state, updated_at, event_decision_seq)
      SELECT r.id, m.id, NULL, 'out', ?, ?
      FROM raids AS r
      JOIN members AS m ON m.id = ? AND m.left_at IS NULL
        AND ${signupRankSql("m.rank", "r.is_optional = 1")}
      WHERE r.id = ? AND r.status = 'planned' AND julianday(r.starts_at) > julianday(?)`;

const UPDATE_CHARACTER_UNSEQUENCED_SQL = `UPDATE signups SET character_id = ?
      WHERE raid_id = ? AND member_id = ? AND state <> 'out' AND event_place = ?
        AND EXISTS (
          SELECT 1 FROM raids
          WHERE id = ? AND event_id = ? AND status = 'planned' AND event_version = ?
        )
        AND EXISTS (
          SELECT 1 FROM characters
          WHERE id = ? AND member_id = ? AND archived_at IS NULL
        )`;

const UPDATE_CHARACTER_SEQUENCED_SQL = `UPDATE signups SET character_id = ?, character_decision_seq = ?
    WHERE raid_id = ? AND member_id = ? AND state <> 'out'
      AND event_place IN (?, ?)
      AND (character_decision_seq IS NULL OR character_decision_seq < ?)
      AND (event_decision_seq IS NULL OR event_decision_seq <= ?)
      AND EXISTS (
        SELECT 1 FROM raids
        WHERE id = ? AND event_id = ? AND status = 'planned' AND event_version >= ?
      )
      AND EXISTS (
        SELECT 1 FROM characters
        WHERE id = ? AND member_id = ? AND archived_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM raid_roster_proposals rp
        JOIN raid_roster_proposal_members pm ON pm.proposal_id = rp.id
        WHERE rp.raid_id = signups.raid_id AND rp.status = 'confirmed'
          AND pm.member_id = signups.member_id
          AND (
            julianday(rp.confirmed_at) > julianday(?)
            OR NOT EXISTS (
              SELECT 1 FROM json_each(?) seen
              WHERE seen.value = rp.id
            )
          )
      )`;

const READ_CHARACTER_RAID_SQL = "SELECT status, event_version FROM raids WHERE id = ? AND event_id = ?";

const UPSERT_AWAY_RESPONSE_SQL = `INSERT INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at)
      SELECT r.id, m.id, 'away', ?, ?, ?
      FROM raids AS r
      JOIN members AS m ON m.id = ?
      WHERE r.id = ?
      ON CONFLICT(raid_id, member_id) DO UPDATE SET
        state = 'away',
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
        )`;

export class EventProjectionStore extends Context.Service<EventProjectionStore, {
  readonly readEvidenceRow: (raidId: number, memberId: string) => Effect.Effect<ProjectionEvidenceRow | null, D1Failed>;
  readonly upsertWithdrawalEvidence: (source: string, decisionSeq: number, raidId: number, memberId: string, decidedAt: string) => Effect.Effect<void, D1Failed>;
  readonly readPlannedRaid: (eventId: string) => Effect.Effect<ProjectionRaidRow | null, D1Failed>;
  readonly readSignup: (raidId: number, memberId: string) => Effect.Effect<ProjectionSignupRow | null, D1Failed>;
  readonly withdrawExistingSignup: (decidedAt: string, decisionSeq: number, raidId: number, memberId: string, hadPlace: boolean, joinedAt: string | null) => Effect.Effect<boolean, D1Failed>;
  readonly insertWithdrawalWithPlace: (decidedAt: string, decisionSeq: number, memberId: string, raidId: number) => Effect.Effect<boolean, D1Failed>;
  readonly insertOptionalWithdrawal: (decidedAt: string, decisionSeq: number, memberId: string, raidId: number) => Effect.Effect<boolean, D1Failed>;
  readonly updateCharacterUnsequenced: (characterId: number, raidId: number, memberId: string, place: string, eventId: string, version: number) => Effect.Effect<boolean, D1Failed>;
  readonly updateCharacterSequenced: (characterId: number, decisionSeq: number, raidId: number, memberId: string, confirmedPlace: string, waitingPlace: string, eventId: string, version: number, now: string, seenJson: string) => Effect.Effect<boolean, D1Failed>;
  readonly readCharacterRaid: (raidId: number, eventId: string) => Effect.Effect<ProjectionCharacterRaidRow | null, D1Failed>;
  readonly upsertAwayResponse: (raidId: number, memberId: string, decisionSeq: number, source: string, decidedAt: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/EventProjectionStore") {
  static layer(db: D1Database): Layer.Layer<EventProjectionStore> {
    return Layer.succeed(EventProjectionStore, EventProjectionStore.of({
      readEvidenceRow: (raidId, memberId) => tryD1("event-projection.readEvidenceRow", () =>
        db.prepare(READ_EVIDENCE_SEQ_SQL).bind(raidId, memberId).first<ProjectionEvidenceRow>()),

      upsertWithdrawalEvidence: (source, decisionSeq, raidId, memberId, decidedAt) => Effect.asVoid(tryD1("event-projection.upsertWithdrawalEvidence", () =>
        db.prepare(UPSERT_WITHDRAWAL_EVIDENCE_SQL).bind(source, decisionSeq, raidId, memberId, decidedAt, decisionSeq).run())),

      readPlannedRaid: eventId => tryD1("event-projection.readPlannedRaid", () =>
        db.prepare(READ_PLANNED_RAID_SQL).bind(eventId).first<ProjectionRaidRow>()),

      readSignup: (raidId, memberId) => tryD1("event-projection.readSignup", () =>
        db.prepare(READ_SIGNUP_SQL).bind(raidId, memberId).first<ProjectionSignupRow>()),

      withdrawExistingSignup: (decidedAt, decisionSeq, raidId, memberId, hadPlace, joinedAt) => tryD1("event-projection.withdrawExistingSignup", async () =>
        (await db.prepare(WITHDRAW_EXISTING_SIGNUP_SQL).bind(decidedAt, decisionSeq, raidId, memberId, hadPlace ? 1 : 0, decisionSeq, joinedAt, decidedAt).run()).meta.changes > 0),

      insertWithdrawalWithPlace: (decidedAt, decisionSeq, memberId, raidId) => tryD1("event-projection.insertWithdrawalWithPlace", async () =>
        (await db.prepare(INSERT_WITHDRAWAL_WITH_PLACE_SQL).bind(decidedAt, decisionSeq, memberId, raidId).run()).meta.changes > 0),

      insertOptionalWithdrawal: (decidedAt, decisionSeq, memberId, raidId) => tryD1("event-projection.insertOptionalWithdrawal", async () =>
        (await db.prepare(INSERT_OPTIONAL_WITHDRAWAL_SQL).bind(decidedAt, decisionSeq, memberId, raidId, decidedAt).run()).meta.changes > 0),

      updateCharacterUnsequenced: (characterId, raidId, memberId, place, eventId, version) => tryD1("event-projection.updateCharacterUnsequenced", async () =>
        (await db.prepare(UPDATE_CHARACTER_UNSEQUENCED_SQL).bind(characterId, raidId, memberId, place, raidId, eventId, version, characterId, memberId).run()).meta.changes > 0),

      updateCharacterSequenced: (characterId, decisionSeq, raidId, memberId, confirmedPlace, waitingPlace, eventId, version, now, seenJson) => tryD1("event-projection.updateCharacterSequenced", async () =>
        (await db.prepare(UPDATE_CHARACTER_SEQUENCED_SQL).bind(characterId, decisionSeq, raidId, memberId, confirmedPlace, waitingPlace, decisionSeq, decisionSeq, raidId, eventId, version, characterId, memberId, now, seenJson).run()).meta.changes > 0),

      readCharacterRaid: (raidId, eventId) => tryD1("event-projection.readCharacterRaid", () =>
        db.prepare(READ_CHARACTER_RAID_SQL).bind(raidId, eventId).first<ProjectionCharacterRaidRow>()),

      upsertAwayResponse: (raidId, memberId, decisionSeq, source, decidedAt) => Effect.asVoid(tryD1("event-projection.upsertAwayResponse", () =>
        db.prepare(UPSERT_AWAY_RESPONSE_SQL).bind(decisionSeq, source, decidedAt, memberId, raidId).run())),
    }));
  }
}
