import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { D1Failed, tryD1 } from "./d1.ts";
import { consumedSwapCountSql, latestConfirmedProposalIdSql } from "./raid-store.ts";

export interface RaidCharacterRow {
  readonly id: number;
  readonly first_name: string;
  readonly last_name: string;
  readonly role: string;
}

export class RaidCommandStoreError extends Data.TaggedError("RaidCommandStoreError")<{
  readonly reason: string;
}> {}

function makeRaidCommandService(db: D1Database) {
  return {
    ownCharacter: (actorId: string, reference: string): Effect.Effect<RaidCharacterRow | null, D1Failed> =>
      tryD1("raid-command.ownCharacter", async () => {
        const normalized = reference.trim().toLowerCase();

        const rows = /^\d+$/u.test(normalized)
          ? await db.prepare(`
            SELECT id, first_name, last_name, role FROM characters
            WHERE id = ? AND member_id = ? AND archived_at IS NULL
          `).bind(Number(normalized), actorId).all<RaidCharacterRow>()
          : await db.prepare(`
            SELECT id, first_name, last_name, role FROM characters
            WHERE member_id = ? AND archived_at IS NULL
              AND lower(first_name || ' ' || last_name) = ?
            ORDER BY id
          `).bind(actorId, normalized).all<RaidCharacterRow>();

        return rows.results.length === 1 ? rows.results[0] ?? null : null;
      }),

    mainCharacter: (actorId: string): Effect.Effect<RaidCharacterRow | null, D1Failed> =>
      tryD1("raid-command.mainCharacter", () =>
        db.prepare(`
          SELECT id, first_name, last_name, role FROM characters
          WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL
        `).bind(actorId).first<RaidCharacterRow>(),
      ),

    assignedCharacter: (raidId: number, actorId: string): Effect.Effect<RaidCharacterRow | null, D1Failed> =>
      tryD1("raid-command.assignedCharacter", () =>
        db.prepare(`
          SELECT c.id, c.first_name, c.last_name, c.role
          FROM raid_roster_proposal_members AS pm
          JOIN characters AS c ON c.id = pm.character_id AND c.member_id = pm.member_id AND c.archived_at IS NULL
          WHERE pm.proposal_id = (${latestConfirmedProposalIdSql("?")})
            AND pm.member_id = ? AND pm.seat_kind = 'main'
            AND c.role IN ('tank', 'healer', 'melee', 'ranged')
          LIMIT 1
        `).bind(raidId, actorId).first<RaidCharacterRow>(),
      ),

    isSurveyDeliveryAllowed: (campaign: string, recipient: string, now: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("raid-command.isSurveyDeliveryAllowed", async () =>
        await db.prepare(`SELECT 1 FROM survey_recipients r JOIN members m ON m.id = r.member_id JOIN survey_campaigns c ON c.id = r.campaign_id
          WHERE c.id = ? AND m.id = ? AND m.left_at IS NULL AND m.survey_optout = 0 AND c.state = 'open' AND c.expires_at > ?`)
          .bind(campaign, recipient, now).first() !== null,
      ),

    isMemberArchived: (memberId: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("raid-command.isMemberArchived", async () =>
        await db.prepare("SELECT 1 AS found FROM members WHERE id = ? AND left_at IS NOT NULL")
          .bind(memberId).first() !== null,
      ),

    listDueLegacyRosterIds: (now: string): Effect.Effect<readonly number[], D1Failed> =>
      tryD1("raid-command.listDueLegacyRosterIds", async () => {
        const due = await db.prepare(`
          SELECT r.id FROM raids r WHERE r.event_id IS NULL AND r.held_until IS NULL AND r.status = 'planned' AND r.is_optional = 0
            AND julianday(r.starts_at) > julianday(?) AND julianday(r.starts_at) <= julianday(?, '+48 hours')
            AND EXISTS (SELECT 1 FROM raid_roster_proposals p WHERE p.raid_id = r.id AND p.status = 'confirmed')
            AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = 'raid-command:roster-confirmed:' || r.id)
        `).bind(now, now).all<{ readonly id: number }>();

        return due.results.map(row => row.id);
      }),

    readLatestConfirmedActionId: (proposalId: string): Effect.Effect<string | null, D1Failed> =>
      tryD1("raid-command.readLatestConfirmedActionId", async () => {
        const confirm = await db.prepare("SELECT id FROM raid_command_actions WHERE proposal_id = ? AND action = 'confirm' AND consumed_at IS NOT NULL ORDER BY consumed_at DESC LIMIT 1")
          .bind(proposalId).first<{ readonly id: string }>();

        return confirm?.id ?? null;
      }),

    readRosterRevision: (proposalId: string): Effect.Effect<number, D1Failed> =>
      Effect.flatMap(
        tryD1("raid-command.readRosterRevision", () =>
          db.prepare(consumedSwapCountSql("?"))
            .bind(proposalId).first<{ readonly n: number }>(),
        ),
        swaps => swaps === null
          ? Effect.fail(new D1Failed({ operation: "raid-command.readRosterRevision", cause: new RaidCommandStoreError({ reason: "Could not read the roster revision." }) }))
          : Effect.succeed(swaps.n),
      ),

    recordEventCancelReason: (raidId: number, reason: string, memberId: string, eventCancelReason: string, now: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("raid-command.recordEventCancelReason", async () => {
        const kept = await db.prepare("UPDATE raids SET cancel_reason = ?, cancelled_by = ? WHERE id = ? AND status = 'cancelled' AND cancelled_by IS NULL AND cancel_reason = ? AND julianday(starts_at) > julianday(?)")
          .bind(reason, memberId, raidId, eventCancelReason, now).run();

        return kept.meta.changes === 1;
      }),

    readProposalRaidId: (proposalId: string): Effect.Effect<number | null, D1Failed> =>
      tryD1("raid-command.readProposalRaidId", async () => {
        const row = await db.prepare("SELECT raid_id FROM raid_roster_proposals WHERE id = ?")
          .bind(proposalId).first<{ readonly raid_id: number }>();

        return row?.raid_id ?? null;
      }),
  };
}

export type RaidCommandService = ReturnType<typeof makeRaidCommandService>;

export class RaidCommandStore extends Context.Service<RaidCommandStore, RaidCommandService>()("tiger/bot/RaidCommandStore") {
  static layer(db: D1Database): Layer.Layer<RaidCommandStore> {
    return Layer.succeed(RaidCommandStore, RaidCommandStore.of(makeRaidCommandService(db)));
  }
}
