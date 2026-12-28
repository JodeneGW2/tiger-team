import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface OutSignupRow {
  readonly display_name: string;
  readonly departed: number;
  readonly character_name: string | null;
  readonly member_id: string;
  readonly updated_at: string;
  readonly omitted: number;
  readonly away: number;
  readonly receipt: string | null;
}

export interface LatestConfirmedSeatRow {
  readonly member_id: string;
  readonly character_name: string;
  readonly role: string;
  readonly seat_kind: string;
  readonly confirmed_at: string;
}

export interface ProposalCardRow {
  readonly id: string;
  readonly status: "draft" | "confirmed" | "superseded";
  readonly expires_at: string;
  readonly raid_id: number;
  readonly size: number;
  readonly starts_at: string;
  readonly title: string;
  readonly instance: string;
}

export interface RepliedProposalJobRow {
  readonly id: string;
  readonly channel_id: string;
}

export interface LegacySignupReceiptRow {
  readonly digest: string;
  readonly outcome: string;
  readonly placement: string | null;
}

function makeRosterService(db: D1Database) {
  return {
    confirmedProposalsForMember: (raidId: number, memberId: string): Effect.Effect<readonly string[], D1Failed> =>
      tryD1("roster.confirmedProposalsForMember", async () => {
        const rows = await db.prepare(`SELECT rp.id
          FROM raid_roster_proposals rp
          JOIN raid_roster_proposal_members pm ON pm.proposal_id = rp.id
          WHERE rp.raid_id = ? AND rp.status = 'confirmed' AND pm.member_id = ?`)
          .bind(raidId, memberId).all<{ readonly id: string }>();

        return rows.results.map(row => row.id);
      }),

    ownsActiveCharacterWithRole: (characterId: number, memberId: string, role: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("roster.ownsActiveCharacterWithRole", async () =>
        await db.prepare("SELECT 1 AS ok FROM characters WHERE id = ? AND member_id = ? AND archived_at IS NULL AND role = ?")
          .bind(characterId, memberId, role).first() !== null,
      ),

    hasSignup: (raidId: number, memberId: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("roster.hasSignup", async () =>
        await db.prepare("SELECT 1 AS found FROM signups WHERE raid_id = ? AND member_id = ?")
          .bind(raidId, memberId).first() !== null,
      ),

    readSignupState: (raidId: number, memberId: string): Effect.Effect<string | null, D1Failed> =>
      tryD1("roster.readSignupState", async () => {
        const row = await db.prepare("SELECT state FROM signups WHERE raid_id = ? AND member_id = ?")
          .bind(raidId, memberId).first<{ readonly state: string }>();

        return row?.state ?? null;
      }),

    readLegacySignupReceipt: (raidId: number, memberId: string, operationId: string): Effect.Effect<LegacySignupReceiptRow | null, D1Failed> =>
      tryD1("roster.readLegacySignupReceipt", () =>
        db.prepare("SELECT digest, outcome, placement FROM legacy_raid_signup_receipts WHERE raid_id = ? AND member_id = ? AND operation_id = ?")
          .bind(raidId, memberId, operationId).first<LegacySignupReceiptRow>(),
      ),

    saveLegacySignupReceipt: (raidId: number, memberId: string, operationId: string, digest: string, outcome: string, placement: "confirmed" | "waiting" | null, now: string): Effect.Effect<void, D1Failed> =>
      Effect.asVoid(tryD1("roster.saveLegacySignupReceipt", () =>
        db.prepare(`
          INSERT OR IGNORE INTO legacy_raid_signup_receipts (raid_id, member_id, operation_id, digest, outcome, placement, created_at)
          SELECT r.id, m.id, ?, ?, ?, ?, ?
          FROM raids AS r
          JOIN members AS m ON m.id = ?
          WHERE r.id = ?
            AND NOT EXISTS (
              SELECT 1 FROM raid_member_responses
              WHERE raid_id = r.id AND member_id = m.id AND state <> 'pending' AND julianday(updated_at) > julianday(?)
            )
        `).bind(operationId, digest, outcome, placement, now, memberId, raidId, now).run(),
      )),

    recordWithdrawal: (raidId: number, memberId: string, now: string, source: string): Effect.Effect<void, D1Failed> =>
      Effect.asVoid(tryD1("roster.recordWithdrawal", () =>
        db.prepare(`INSERT INTO raid_withdrawals (raid_id, member_id, updated_at, source)
          SELECT raid_id, member_id, updated_at, ? FROM signups WHERE raid_id = ? AND member_id = ? AND state = 'out' AND updated_at = ?
          ON CONFLICT (raid_id, member_id) DO UPDATE SET updated_at = excluded.updated_at, source = excluded.source`)
          .bind(source, raidId, memberId, now).run(),
      )),

    listOutSignups: (raidId: number, localDate: string, limit: number): Effect.Effect<readonly OutSignupRow[], D1Failed> =>
      tryD1("roster.listOutSignups", async () => {
        const outs = await db.prepare(`
          SELECT s.member_id, m.display_name, m.left_at IS NOT NULL AS departed, s.updated_at,
                 COALESCE(sc.first_name || ' ' || sc.last_name, mc.first_name || ' ' || mc.last_name) AS character_name,
                 CASE WHEN s.roster_omitted_at = s.updated_at THEN 1 ELSE 0 END AS omitted,
                 EXISTS (SELECT 1 FROM absences AS a WHERE a.member_id = s.member_id AND a.created_at = s.updated_at AND a.from_date <= ? AND a.to_date >= ?) AS away,
                 (SELECT w.source FROM raid_withdrawals AS w WHERE w.raid_id = s.raid_id AND w.member_id = s.member_id AND w.updated_at = s.updated_at) AS receipt
          FROM signups AS s
          JOIN members AS m ON m.id = s.member_id
          LEFT JOIN characters AS sc ON sc.id = s.character_id AND sc.member_id = s.member_id AND sc.archived_at IS NULL
          LEFT JOIN characters AS mc ON mc.member_id = s.member_id AND mc.is_main = 1 AND mc.archived_at IS NULL
          WHERE s.raid_id = ? AND s.state = 'out'
          ORDER BY s.updated_at DESC, m.display_name, s.member_id
          LIMIT ?
        `).bind(localDate, localDate, raidId, limit).all<OutSignupRow>();

        return outs.results;
      }),

    listLatestConfirmedSeatsForOuts: (raidId: number): Effect.Effect<readonly LatestConfirmedSeatRow[], D1Failed> =>
      tryD1("roster.listLatestConfirmedSeatsForOuts", async () => {
        const seats = await db.prepare(`
          SELECT member_id, character_name, role, seat_kind, confirmed_at FROM (
            SELECT pm.member_id, c.first_name || ' ' || c.last_name AS character_name, pm.role, pm.seat_kind, rp.confirmed_at,
                   ROW_NUMBER() OVER (PARTITION BY pm.member_id ORDER BY rp.confirmed_at DESC, rp.id DESC) AS latest
            FROM raid_roster_proposals AS rp
            JOIN raid_roster_proposal_members AS pm ON pm.proposal_id = rp.id
            JOIN characters AS c ON c.id = pm.character_id AND c.member_id = pm.member_id
            WHERE rp.raid_id = ? AND rp.status = 'confirmed' AND rp.confirmed_at IS NOT NULL
              AND pm.member_id IN (SELECT member_id FROM signups WHERE raid_id = ? AND state = 'out')
          ) WHERE latest = 1
        `).bind(raidId, raidId).all<LatestConfirmedSeatRow>();

        return seats.results;
      }),

    readActiveDraftProposalId: (raidId: number, now: string): Effect.Effect<string | null, D1Failed> =>
      tryD1("roster.readActiveDraftProposalId", async () => {
        const row = await db.prepare("SELECT id FROM raid_roster_proposals WHERE raid_id = ? AND status = 'draft' AND expires_at > ? ORDER BY created_at DESC LIMIT 1")
          .bind(raidId, now).first<{ readonly id: string }>();

        return row?.id ?? null;
      }),

    readRepliedProposalJob: (requestId: string, requesterId: string, prefix: string, prefixEnd: string): Effect.Effect<RepliedProposalJobRow | null, D1Failed> =>
      tryD1("roster.readRepliedProposalJob", () =>
        db.prepare(`SELECT j.id, q.channel_id FROM bot_requests q JOIN jobs j ON j.result_ref = q.channel_id || ':' || q.reference_id
          WHERE q.message_id = ? AND q.requester_id = ? AND q.reference_id IS NOT NULL AND j.id >= ? AND j.id < ?`)
          .bind(requestId, requesterId, prefix, prefixEnd).first<RepliedProposalJobRow>(),
      ),

    readProposalCardSummary: (proposalId: string): Effect.Effect<ProposalCardRow | null, D1Failed> =>
      tryD1("roster.readProposalCardSummary", () =>
        db.prepare(`SELECT p.id, p.status, p.expires_at, r.id AS raid_id, r.size, r.starts_at, r.title, r.instance
          FROM raid_roster_proposals p JOIN raids r ON r.id = p.raid_id WHERE p.id = ?`)
          .bind(proposalId).first<ProposalCardRow>(),
      ),
  };
}

export type RosterService = ReturnType<typeof makeRosterService>;

export class RosterStore extends Context.Service<RosterStore, RosterService>()("tiger/bot/RosterStore") {
  static layer(db: D1Database): Layer.Layer<RosterStore> {
    return Layer.succeed(RosterStore, RosterStore.of(makeRosterService(db)));
  }
}
