import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { eligibleAssignmentSql } from "./assignment-eligibility.ts";
import { tryD1, type D1Failed } from "./d1.ts";
import type { PostOnceFence } from "./post-once-store.ts";
import { latestConfirmedProposalIdSql, signupRankSql } from "./raid-store.ts";

const RAID_IS_OPTIONAL_SQL = "EXISTS (SELECT 1 FROM raids WHERE id = ? AND is_optional = 1)";

const ACTIVE_MAIN_CHARACTER_NAME_SQL = `(
  SELECT c.first_name || ' ' || c.last_name
  FROM characters AS c
  WHERE c.member_id = m.id AND c.archived_at IS NULL AND c.is_main = 1
  ORDER BY c.id ASC
  LIMIT 1
)`;

export interface SignupReminderCandidate {
  readonly id: string;
  readonly attempts: number | null;
}

export interface StaleSendingReminderRow {
  readonly raid_id: number;
  readonly member_id: string;
  readonly attempts: number;
  readonly dm_channel_id: string | null;
  readonly result_ref: string | null;
  readonly claim_generation: number;
  readonly claimed_at: string | null;
}

export interface NudgeDeliveryRow {
  readonly member_id: string;
  readonly state: string;
  readonly dm_channel_id: string | null;
  readonly result_ref: string | null;
}

export interface NudgeDeliveryLookup {
  readonly byRef: NudgeDeliveryRow | null;
  readonly byMember: NudgeDeliveryRow | null;
}

export interface SignupReminderRaid {
  readonly id: number;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly title: string;
  readonly is_optional: number;
  readonly signup_closes_at?: string | null | undefined;
}

export function signupNudgePostOnceFence(raidId: number, memberId: string, claimGeneration: number): PostOnceFence {
  return {
    existsSql: "SELECT 1 FROM signup_nudges WHERE raid_id = ? AND member_id = ? AND state = 'sending' AND claim_generation = ?",
    bindings: [raidId, memberId, claimGeneration],
    errorMessage: "Signup reminder claim was lost before saving post-once state",
  };
}

export interface RaidCheckMemberRow {
  readonly id: string;
  readonly display_name: string;
  readonly character_name: string | null;
  readonly rank: string;
}

export interface RaidCheckAssignmentRow {
  readonly boss: string;
  readonly display_name: string;
  readonly character_name: string | null;
  readonly read_at: string | null;
}

export interface RaidCheckDetails {
  readonly missing: readonly (RaidCheckMemberRow & { readonly mains: number })[];
  readonly away: readonly RaidCheckMemberRow[];
  readonly noSpec: readonly RaidCheckMemberRow[];
  readonly plans: readonly { readonly boss: string }[];
  readonly assignments: readonly RaidCheckAssignmentRow[];
}

function eligibility(raid: Pick<SignupReminderRaid, "id" | "is_optional">, localDate: string) {
  if (raid.is_optional) {
    return {
      sql: `m.left_at IS NULL AND ${signupRankSql("m.rank", "1")} AND m.signup_reminders = 1
        AND EXISTS (SELECT 1 FROM signups AS s WHERE s.raid_id = ? AND s.member_id = m.id AND s.state IN ('in', 'late'))
        AND NOT EXISTS (SELECT 1 FROM raid_member_responses AS r WHERE r.raid_id = ? AND r.member_id = m.id AND r.state IN ('confirmed', 'away'))
        AND NOT EXISTS (SELECT 1 FROM raid_away_decisions AS d WHERE d.raid_id = ? AND d.member_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM absences AS a WHERE a.member_id = m.id AND a.from_date <= ? AND a.to_date >= ?)`,
      values: [raid.id, raid.id, raid.id, localDate, localDate] as const,
    };
  }

  const latestProposal = latestConfirmedProposalIdSql("?");

  return {
    sql: `m.left_at IS NULL AND ${signupRankSql("m.rank", "0")} AND m.signup_reminders = 1
      AND EXISTS (SELECT 1 FROM signups AS s WHERE s.raid_id = ? AND s.member_id = m.id AND s.state IN ('in', 'late'))
      AND NOT EXISTS (SELECT 1 FROM raid_member_responses AS r WHERE r.raid_id = ? AND r.member_id = m.id AND r.state IN ('confirmed', 'away'))
      AND NOT EXISTS (SELECT 1 FROM raid_away_decisions AS d WHERE d.raid_id = ? AND d.member_id = m.id)
      AND NOT EXISTS (
        SELECT 1 FROM raid_roster_proposal_members AS seat
        WHERE seat.member_id = m.id AND seat.seat_kind = 'reserve' AND seat.proposal_id = (${latestProposal})
      )
      AND (
        EXISTS (
          SELECT 1 FROM raid_roster_proposal_members AS seat
          JOIN characters AS c ON c.id = seat.character_id AND c.member_id = m.id AND c.archived_at IS NULL
          WHERE seat.member_id = m.id AND seat.seat_kind = 'main' AND seat.proposal_id = (${latestProposal})
            AND c.role IN ('tank', 'healer', 'melee', 'ranged')
        )
        OR EXISTS (
          SELECT 1 FROM signups AS s
          JOIN characters AS c ON c.id = s.character_id AND c.member_id = m.id AND c.archived_at IS NULL
          WHERE s.raid_id = ? AND s.member_id = m.id AND s.state IN ('in', 'late')
            AND c.role IN ('tank', 'healer', 'melee', 'ranged')
        )
        OR EXISTS (
          SELECT 1 FROM characters AS c
          WHERE c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
            AND c.role IN ('tank', 'healer', 'melee', 'ranged')
        )
      )
      AND NOT EXISTS (SELECT 1 FROM absences AS a WHERE a.member_id = m.id AND a.from_date <= ? AND a.to_date >= ?)`,
    values: [raid.id, raid.id, raid.id, raid.id, raid.id, raid.id, localDate, localDate] as const,
  };
}

function activeRaidGuardSql(): string {
  return `EXISTS (SELECT 1 FROM raids WHERE id = ? AND held_until IS NULL AND status NOT IN ('cancelled', 'done')
    AND starts_at = ? AND ends_at = ? AND signup_closes_at IS ? AND title = ? AND is_optional = ?)`;
}

function activeRaidGuardValues(raid: SignupReminderRaid) {
  return [raid.id, raid.starts_at, raid.ends_at, raid.signup_closes_at ?? null, raid.title, raid.is_optional] as const;
}

function makeSignupService(db: D1Database) {
  return {
    listUpcomingReminderRaidIds: (now: string, until: string): Effect.Effect<readonly number[], D1Failed> =>
      tryD1("signup.listUpcomingReminderRaidIds", async () => {
        const ids = await db.prepare("SELECT id FROM raids WHERE status NOT IN ('cancelled', 'done') AND held_until IS NULL AND starts_at > ? AND starts_at < ? ORDER BY starts_at, id")
          .bind(now, until).all<{ readonly id: number }>();

        return ids.results.map(row => row.id);
      }),

    listReminderCandidates: (raid: Pick<SignupReminderRaid, "id" | "is_optional" | "title">, localDate: string, maxAttempts: number, now?: string): Effect.Effect<readonly SignupReminderCandidate[], D1Failed> =>
      tryD1("signup.listReminderCandidates", async () => {
        const eligible = eligibility(raid, localDate);

        const rows = await db.prepare(`
          SELECT m.id, n.attempts FROM members AS m
          LEFT JOIN signup_nudges AS n ON n.raid_id = ? AND n.member_id = m.id
          WHERE ${eligible.sql}
            AND (
              n.raid_id IS NULL
              OR (n.state = 'retry' AND n.attempts < ? AND (n.next_attempt_at IS NULL OR ? IS NULL OR julianday(n.next_attempt_at) <= julianday(?)))
            )
          ORDER BY m.id
        `).bind(raid.id, ...eligible.values, maxAttempts, now ?? null, now ?? null).all<SignupReminderCandidate>();

        return rows.results;
      }),

    claimReminder: (raid: SignupReminderRaid, member: SignupReminderCandidate, now: string, localDate: string): Effect.Effect<number | null, D1Failed> =>
      tryD1("signup.claimReminder", async () => {
        const eligible = eligibility(raid, localDate);
        const current = `${activeRaidGuardSql()} AND EXISTS (SELECT 1 FROM members AS m WHERE m.id = ? AND ${eligible.sql})`;
        const values = [...activeRaidGuardValues(raid), member.id, ...eligible.values];

        if (member.attempts === null) {
          const inserted = await db.prepare(`
            INSERT OR IGNORE INTO signup_nudges (raid_id, member_id, state, attempts, claim_generation, claimed_at, next_attempt_at, created_at, updated_at)
            SELECT ?, ?, 'sending', 1, 1, ?, NULL, ?, ? WHERE ${current}
          `).bind(raid.id, member.id, now, now, now, ...values).run();

          return inserted.meta.changes === 1 ? 1 : null;
        }

        const updated = await db.prepare(`
          UPDATE signup_nudges
          SET state = 'sending', attempts = attempts + 1, claim_generation = claim_generation + 1, claimed_at = ?, next_attempt_at = NULL, updated_at = ?
          WHERE raid_id = ? AND member_id = ? AND state = 'retry' AND attempts = ?
            AND (next_attempt_at IS NULL OR julianday(next_attempt_at) <= julianday(?))
            AND ${current}
          RETURNING claim_generation
        `).bind(now, now, raid.id, member.id, member.attempts, now, ...values).first<{ readonly claim_generation: number }>();

        return updated?.claim_generation ?? null;
      }),

    isReminderEligible: (raid: SignupReminderRaid, memberId: string, localDate: string, claimGeneration: number): Effect.Effect<boolean, D1Failed> =>
      tryD1("signup.isReminderEligible", async () => {
        const eligible = eligibility(raid, localDate);

        const row = await db.prepare(`
          SELECT 1 AS ok
          FROM signup_nudges AS n
          JOIN members AS m ON m.id = n.member_id
          WHERE n.raid_id = ? AND n.member_id = ? AND n.state = 'sending' AND n.claim_generation = ? AND n.result_ref IS NULL
            AND ${activeRaidGuardSql()}
            AND ${eligible.sql}
          LIMIT 1
        `).bind(
          raid.id, memberId, claimGeneration,
          ...activeRaidGuardValues(raid),
          ...eligible.values,
        ).first();

        return row !== null;
      }),

    saveDmChannel: (raidId: number, memberId: string, dmChannelId: string, claimGeneration: number, now: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("signup.saveDmChannel", async () =>
        (await db.prepare(`
          UPDATE signup_nudges
          SET dm_channel_id = ?, updated_at = ?
          WHERE raid_id = ? AND member_id = ? AND state = 'sending' AND claim_generation = ?
        `).bind(dmChannelId, now, raidId, memberId, claimGeneration).run()).meta.changes === 1),

    readResultRef: (raidId: number, memberId: string): Effect.Effect<string | null, D1Failed> =>
      tryD1("signup.readResultRef", async () =>
        (await db.prepare("SELECT result_ref FROM signup_nudges WHERE raid_id = ? AND member_id = ?")
          .bind(raidId, memberId).first<{ readonly result_ref: string | null }>())?.result_ref ?? null),

    setResultRef: (raidId: number, memberId: string, resultRef: string, claimGeneration: number, now: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("signup.setResultRef", async () =>
        (await db.prepare(`
          UPDATE signup_nudges
          SET result_ref = COALESCE(result_ref, ?), updated_at = ?
          WHERE raid_id = ? AND member_id = ? AND state = 'sending' AND claim_generation = ?
        `).bind(resultRef, now, raidId, memberId, claimGeneration).run()).meta.changes === 1),

    markReminderFailed: (raidId: number, memberId: string, state: "failed" | "retry", detail: string, claimGeneration: number, now: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("signup.markReminderFailed", async () =>
        (await db.prepare(`
          UPDATE signup_nudges
          SET state = ?, detail = ?, updated_at = ?
          WHERE raid_id = ? AND member_id = ? AND state = 'sending' AND claim_generation = ? AND result_ref IS NULL
        `).bind(state, detail, now, raidId, memberId, claimGeneration).run()).meta.changes === 1),

    markReminderSent: (raidId: number, memberId: string, claimGeneration: number, now: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("signup.markReminderSent", async () =>
        (await db.prepare(`
          UPDATE signup_nudges
          SET state = 'sent', detail = NULL, updated_at = ?
          WHERE raid_id = ? AND member_id = ? AND state = 'sending' AND claim_generation = ? AND result_ref IS NOT NULL
        `).bind(now, raidId, memberId, claimGeneration).run()).meta.changes === 1),

    listStaleSendingReminders: (staleBefore: string, limit: number): Effect.Effect<readonly StaleSendingReminderRow[], D1Failed> =>
      tryD1("signup.listStaleSendingReminders", async () =>
        (await db.prepare(`
          SELECT raid_id, member_id, attempts, dm_channel_id, result_ref, claim_generation, claimed_at
          FROM signup_nudges
          WHERE state = 'sending'
            AND (
              result_ref IS NOT NULL
              OR (claimed_at IS NOT NULL AND julianday(claimed_at) <= julianday(?))
            )
          ORDER BY claimed_at ASC, raid_id ASC, member_id ASC
          LIMIT ?
        `).bind(staleBefore, limit).all<StaleSendingReminderRow>()).results),

    claimStaleReminder: (raidId: number, memberId: string, expectedGeneration: number, now: string): Effect.Effect<number | null, D1Failed> =>
      tryD1("signup.claimStaleReminder", async () => {
        const row = await db.prepare(`
          UPDATE signup_nudges
          SET claim_generation = claim_generation + 1, claimed_at = ?, updated_at = ?
          WHERE raid_id = ? AND member_id = ? AND state = 'sending' AND claim_generation = ?
          RETURNING claim_generation
        `).bind(now, now, raidId, memberId, expectedGeneration).first<{ readonly claim_generation: number }>();

        return row?.claim_generation ?? null;
      }),

    finalizeReceiptedReminder: (raidId: number, memberId: string, resultRef: string, claimGeneration: number, now: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("signup.finalizeReceiptedReminder", async () =>
        (await db.prepare(`
          UPDATE signup_nudges
          SET result_ref = COALESCE(result_ref, ?), state = 'sent', detail = NULL, updated_at = ?
          WHERE raid_id = ? AND member_id = ? AND state = 'sending' AND claim_generation = ?
        `).bind(resultRef, now, raidId, memberId, claimGeneration).run()).meta.changes === 1),

    readNudgeDelivery: (raidId: number, memberId: string, channelId: string | null, messageId: string | null): Effect.Effect<NudgeDeliveryLookup, D1Failed> =>
      tryD1("signup.readNudgeDelivery", async () => {
        const ref = channelId !== null && messageId !== null ? `${channelId}:${messageId}` : null;

        const byRef = channelId === null
          ? null
          : await db.prepare(`
            SELECT member_id, state, dm_channel_id, result_ref
            FROM signup_nudges
            WHERE raid_id = ? AND ((? IS NOT NULL AND result_ref = ?) OR dm_channel_id = ?)
            LIMIT 1
          `).bind(raidId, ref, ref, channelId).first<NudgeDeliveryRow>();

        const byMember = await db.prepare(`
          SELECT member_id, state, dm_channel_id, result_ref
          FROM signup_nudges
          WHERE raid_id = ? AND member_id = ?
          LIMIT 1
        `).bind(raidId, memberId).first<NudgeDeliveryRow>();

        return { byRef, byMember };
      }),

    readRaidCheckDetails: (raidId: number, localDate: string, crew: string | null): Effect.Effect<RaidCheckDetails, D1Failed> =>
      tryD1("signup.readRaidCheckDetails", async () => {
        const missing = await db.prepare(`
          SELECT m.id, m.display_name, ${ACTIVE_MAIN_CHARACTER_NAME_SQL} AS character_name, m.rank,
            (SELECT COUNT(*) FROM characters c WHERE c.member_id = m.id AND c.archived_at IS NULL AND c.is_main = 1) AS mains
          FROM members AS m
          WHERE m.left_at IS NULL AND ${signupRankSql("m.rank", RAID_IS_OPTIONAL_SQL)}
            AND (? IS NULL OR m.crew = ?)
            AND NOT EXISTS (SELECT 1 FROM signups AS s WHERE s.raid_id = ? AND s.member_id = m.id)
            AND NOT EXISTS (SELECT 1 FROM absences AS a WHERE a.member_id = m.id AND a.from_date <= ? AND a.to_date >= ?)
          ORDER BY COALESCE(character_name, m.display_name), m.id
        `).bind(raidId, crew, crew, raidId, localDate, localDate).all<RaidCheckMemberRow & { readonly mains: number }>();

        const away = await db.prepare(`
          SELECT DISTINCT m.id, m.display_name, ${ACTIVE_MAIN_CHARACTER_NAME_SQL} AS character_name, m.rank FROM members AS m
          JOIN absences AS a ON a.member_id = m.id AND a.from_date <= ? AND a.to_date >= ?
          WHERE m.left_at IS NULL AND ${signupRankSql("m.rank", RAID_IS_OPTIONAL_SQL)}
          AND (? IS NULL OR m.crew = ?)
          ORDER BY COALESCE(character_name, m.display_name), m.id
        `).bind(localDate, localDate, raidId, crew, crew).all<RaidCheckMemberRow>();

        const noSpec = await db.prepare(`
          SELECT m.id, m.display_name,
            (
              SELECT c.first_name || ' ' || c.last_name
              FROM characters AS c
              WHERE c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL AND TRIM(c.spec) = ''
              ORDER BY c.id ASC
              LIMIT 1
            ) AS character_name,
            m.rank
          FROM members AS m
          WHERE m.left_at IS NULL
            AND ${signupRankSql("m.rank", RAID_IS_OPTIONAL_SQL)}
            AND (? IS NULL OR m.crew = ?)
            AND EXISTS (
              SELECT 1 FROM characters AS c
              WHERE c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL AND TRIM(c.spec) = ''
            )
          ORDER BY COALESCE(character_name, m.display_name), m.id
        `).bind(raidId, crew, crew).all<RaidCheckMemberRow>();

        const plans = await db.prepare("SELECT boss FROM prep_boss_threads WHERE raid_id = ? ORDER BY boss")
          .bind(raidId).all<{ readonly boss: string }>();

        const assignments = await db.prepare(`
          SELECT a.boss, m.display_name,
            COALESCE(
              (
                SELECT c.first_name || ' ' || c.last_name
                FROM characters AS c
                WHERE c.id = s.character_id AND c.member_id = m.id AND c.archived_at IS NULL
                LIMIT 1
              ),
              ${ACTIVE_MAIN_CHARACTER_NAME_SQL}
            ) AS character_name,
            a.read_at
          FROM assignments AS a
          JOIN members AS m ON m.id = a.member_id
          JOIN signups AS s ON s.raid_id = a.raid_id AND s.member_id = a.member_id
          WHERE a.raid_id = ?
            AND ${eligibleAssignmentSql("a", { requireDutyText: true })}
          ORDER BY a.boss, COALESCE(character_name, m.display_name), m.id
        `).bind(raidId).all<RaidCheckAssignmentRow>();

        return {
          missing: missing.results,
          away: away.results,
          noSpec: noSpec.results,
          plans: plans.results,
          assignments: assignments.results,
        };
      }),
  };
}

export type SignupService = ReturnType<typeof makeSignupService>;

export class SignupStore extends Context.Service<SignupStore, SignupService>()("tiger/bot/SignupStore") {
  static layer(db: D1Database): Layer.Layer<SignupStore> {
    return Layer.succeed(SignupStore, SignupStore.of(makeSignupService(db)));
  }
}
