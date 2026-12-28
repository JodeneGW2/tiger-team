import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { D1Failed, tryD1 } from "./d1.ts";
import { duplicateHolderStatements } from "./legendary-holders.ts";

export class LegendaryReconciliationStoreError extends Data.TaggedError("LegendaryReconciliationStoreError")<{
  readonly code: "batch_required";
  readonly reason: string;
}> {}

export interface PrecursorItemSeasonRow {
  readonly item_id: number;
  readonly season_id: number | null;
  readonly status: string | null;
}

export interface NamedPrecursorSeasonRow {
  readonly name: string;
  readonly season_id: number;
  readonly status: string;
}

export interface CopyDecisionRow {
  readonly copy_key: string;
  readonly decision: string;
}

export interface DisputedConflictWrite {
  readonly installId: string;
  readonly seq: number;
  readonly rseq?: number | null | undefined;
  readonly at: number;
  readonly kind: string;
  readonly payload: string;
  readonly imported_by?: string | null | undefined;
}

export interface MemberNoticeWrite {
  readonly key: string;
  readonly memberId: string;
  readonly kind: string;
  readonly at: number;
}

export interface UnboundReceiptWrite {
  readonly chainId: number;
  readonly memberId: string;
  readonly id: string;
  readonly by: string;
  readonly key: string;
  readonly reason: string;
}

export interface CopyHolderWrite {
  readonly member: string;
  readonly id: string;
  readonly by: string;
  readonly key: string;
}

export interface CopyTransferWrite {
  readonly id: string;
  readonly recipient: string;
  readonly authorizationId: number;
  readonly authorizationBy: string;
  readonly originalReceiptId: string;
  readonly giver: string;
  readonly firstDeclaration: string;
}

export interface CopyWritePlan {
  readonly copy: string;
  readonly chainId: number;
  readonly slot: string;
  readonly json: string;
  readonly holders: readonly CopyHolderWrite[];
  readonly transfers: readonly CopyTransferWrite[];
}

export interface ChainWritePlan {
  readonly notices: readonly MemberNoticeWrite[];
  readonly unboundReceipts: readonly UnboundReceiptWrite[];
  readonly copies: readonly CopyWritePlan[];
}

export interface IncidentWritePlan {
  readonly key: string;
  readonly copy: string | null;
  readonly kind: string;
  readonly fact: string;
  readonly pending: boolean;
}

export interface LegendaryIngestPlan {
  readonly raidId: number;
  readonly revision: number;
  readonly now: string;
  readonly disputed: readonly DisputedConflictWrite[];
  readonly chains: readonly ChainWritePlan[];
  readonly incidents: readonly IncidentWritePlan[];
  readonly copyKeys: readonly string[];
  readonly holderKeys: readonly string[];
  readonly transferIds: readonly string[];
  readonly incidentKeys: readonly string[];
  readonly noticeKeys: readonly string[];
  readonly report: {
    readonly kind: string;
    readonly historyJson: string;
    readonly gapsJson: string;
  };
}

export interface LegendaryIngestStatements {
  guards: D1PreparedStatement[];
  writes: D1PreparedStatement[];
}

export function prepareLegendaryIngestStatements(
  db: D1Database,
  plan: LegendaryIngestPlan,
): LegendaryIngestStatements {
  const { raidId, now } = plan;

  const guards = [
    db.prepare(`INSERT INTO qm_chain_write_guard (ready)
      SELECT COALESCE((SELECT revision FROM qm_chain_raid_revision WHERE raid_id = ?), 0) = ?`).bind(raidId, plan.revision),
    db.prepare("DELETE FROM qm_chain_write_guard"),
  ];

  const writes: D1PreparedStatement[] = [
    db.prepare(`INSERT INTO qm_chain_raid_revision (raid_id, revision) VALUES (?, 1)
      ON CONFLICT (raid_id) DO UPDATE SET revision = revision + 1`).bind(raidId),
  ];

  for (const dispute of plan.disputed) {
    writes.push(db.prepare(`INSERT OR IGNORE INTO qm_chain_event_conflicts (raid_id, install_id, seq, rseq, at, kind, payload, imported_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(
      raidId,
      dispute.installId,
      dispute.seq,
      dispute.rseq ?? null,
      dispute.at,
      dispute.kind,
      dispute.payload,
      dispute.imported_by ?? null,
    ));
  }

  for (const chain of plan.chains) {
    for (const notice of chain.notices) {
      writes.push(db.prepare(`INSERT INTO qm_chain_member_notices (notice_key, member_id, kind, at)
        VALUES (?, ?, ?, ?) ON CONFLICT (notice_key) DO UPDATE SET at = excluded.at, superseded_at = NULL`)
        .bind(notice.key, notice.memberId, notice.kind, notice.at));
    }

    for (const holder of chain.unboundReceipts) {
      writes.push(db.prepare(`INSERT OR IGNORE INTO qm_chain_events
        (chain_id, member_id, kind, source, evidence, raid_id, by, at, fact_key, reason)
        VALUES (?, ?, 'holder', 'delivery', ?, ?, ?, ?, ?, ?)`)
        .bind(holder.chainId, holder.memberId, holder.id, raidId, holder.by, now, holder.key, holder.reason));
    }

    for (const record of chain.copies) {
      const { copy, chainId, slot, json } = record;
      writes.push(db.prepare("INSERT OR IGNORE INTO qm_chain_copies (copy_key, raid_id, chain_id, first_slot_key, recorded_at) VALUES (?, ?, ?, ?, ?)")
        .bind(copy, raidId, chainId, slot, now));
      writes.push(db.prepare("INSERT INTO qm_chain_copy_states (copy_key, state, at) SELECT copy_key, ?, ? FROM qm_chain_copies WHERE copy_key = ? AND decision IS NOT ?")
        .bind(json, now, copy, json));
      writes.push(db.prepare("UPDATE qm_chain_copies SET decision = ?, first_slot_key = ? WHERE copy_key = ? AND (decision IS NOT ? OR first_slot_key <> ?)")
        .bind(json, slot, copy, json, slot));

      for (const holder of record.holders) {
        writes.push(db.prepare(`INSERT OR IGNORE INTO qm_chain_events (chain_id, member_id, kind, source, evidence, raid_id, copy_key, by, at, fact_key)
          VALUES (?, ?, 'holder', 'delivery', ?, ?, ?, ?, ?, ?)`)
          .bind(chainId, holder.member, holder.id, raidId, copy, holder.by, now, holder.key));
      }

      for (const transfer of record.transfers) {
        writes.push(db.prepare(`INSERT OR IGNORE INTO qm_chain_events
          (chain_id, member_id, kind, source, voids_id, raid_id, copy_key, by, at, fact_key)
          VALUES (?, ?, 'transfer_applied', 'officer', ?, ?, ?, ?, ?, ?)`)
          .bind(chainId, transfer.recipient, transfer.authorizationId, raidId, copy, transfer.authorizationBy, now, `applied-transfer:${transfer.id}`));
        writes.push(db.prepare(`UPDATE qm_chain_incidents SET resolved_at = ? WHERE raid_id = ? AND copy_key = ?
          AND evidence = ? AND kind IN ('wrong_receipt', 'contradicting_receipt', 'non_writer_given', 'handoff_conflict')
          AND resolved_at IS NULL`).bind(now, raidId, copy, transfer.originalReceiptId));

        writes.push(db.prepare(`INSERT OR IGNORE INTO qm_chain_events (chain_id, member_id, kind, source, evidence, raid_id, copy_key, by, at, fact_key)
          VALUES (?, ?, 'holder', 'delivery', ?, ?, ?, ?, ?, ?)`)
          .bind(chainId, transfer.recipient, transfer.id, raidId, copy, transfer.authorizationBy, now, `transfer-holder:${transfer.id}`));

        for (const fact of [
          { kind: "confirm_void", source: "member", by: transfer.giver, prefix: "transfer-confirm:", reason: null },
          { kind: "holder_void", source: "officer", by: transfer.authorizationBy, prefix: "transfer-void:", reason: "Confirmed corrective transfer" },
        ]) {
          writes.push(db.prepare(`INSERT OR IGNORE INTO qm_chain_events (chain_id, member_id, kind, source, voids_id, raid_id, by, at, fact_key, reason)
            SELECT chain_id, member_id, ?, ?, id, ?, ?, ?, ? || ? || ':' || id, ? FROM qm_chain_events
            WHERE chain_id = ? AND member_id = ? AND kind = 'holder' AND (
              copy_key = ? OR (copy_key IS NULL AND source = 'member' AND evidence = 'declared'
                AND julianday(at) >= julianday(?)
                AND julianday(at) <= julianday(COALESCE((
                  SELECT min(f.at) FROM qm_chain_events f WHERE f.voids_id = ? AND f.kind = 'transfer_giver'
                ), ?)))
            )`).bind(
            fact.kind,
            fact.source,
            raidId,
            fact.by,
            now,
            fact.prefix,
            transfer.id,
            fact.reason,
            chainId,
            transfer.giver,
            copy,
            transfer.firstDeclaration,
            transfer.authorizationId,
            now,
          ));
        }
      }
    }
  }

  for (const incident of plan.incidents) {
    writes.push(db.prepare(`INSERT INTO qm_chain_incidents (incident_key, raid_id, copy_key, kind, evidence, projected, pending)
      VALUES (?, ?, ?, ?, ?, 1, ?) ON CONFLICT (incident_key) DO UPDATE SET pending = excluded.pending, superseded_at = NULL`)
      .bind(incident.key, raidId, incident.copy, incident.kind, incident.fact, Number(incident.pending)));
  }

  const desiredCopies = JSON.stringify(plan.copyKeys);
  writes.push(
    db.prepare(`INSERT INTO qm_chain_copy_states (copy_key, state, at)
      SELECT copy_key, 'null', ? FROM qm_chain_copies WHERE raid_id = ? AND decision IS NOT NULL
        AND copy_key NOT IN (SELECT value FROM json_each(?))`).bind(now, raidId, desiredCopies),
    db.prepare(`UPDATE qm_chain_copies SET decision = NULL WHERE raid_id = ? AND decision IS NOT NULL
        AND copy_key NOT IN (SELECT value FROM json_each(?))`).bind(raidId, desiredCopies),
    db.prepare(`WITH desired AS (
      SELECT e.id AS fact_id,
        CASE WHEN e.kind = 'holder' THEN e.fact_key IN (SELECT value FROM json_each(?1))
          ELSE EXISTS (SELECT 1 FROM json_each(?2) t WHERE e.fact_key =
            (CASE e.kind WHEN 'confirm_void' THEN 'transfer-confirm:' ELSE 'transfer-void:' END) || t.value || ':' || e.voids_id) END AS active
      FROM qm_chain_events e WHERE (e.raid_id = ?3 OR (e.raid_id IS NULL AND EXISTS (
        SELECT 1 FROM addon_events a WHERE a.event_id = e.evidence AND a.raid_id = ?3
      ))) AND (e.source = 'delivery' OR e.fact_key GLOB 'transfer-confirm:*' OR e.fact_key GLOB 'transfer-void:*')
    )
    INSERT INTO qm_chain_fact_states (fact_id, active, at)
    SELECT d.fact_id, d.active, ? FROM desired d
    WHERE d.active <> COALESCE((SELECT active FROM qm_chain_fact_states s WHERE s.fact_id = d.fact_id ORDER BY s.id DESC LIMIT 1), 1)`)
      .bind(JSON.stringify(plan.holderKeys), JSON.stringify(plan.transferIds), raidId, now),
    db.prepare(`UPDATE qm_chain_incidents SET resolved_at = (
      SELECT min(v.at) FROM qm_chain_events v JOIN qm_chain_events h ON h.id = v.voids_id
      WHERE v.kind = 'holder_void' AND v.source = 'officer' AND v.fact_key GLOB 'command:*'
        AND h.evidence = qm_chain_incidents.evidence AND h.raid_id = ?1
    ) WHERE raid_id = ?1 AND resolved_at IS NULL AND kind IN ('wrong_receipt', 'contradicting_receipt', 'non_writer_given')`).bind(raidId),
    db.prepare(`UPDATE qm_chain_incidents SET superseded_at = ?1 WHERE superseded_at IS NULL AND resolved_at IS NULL AND (
      (raid_id = ?2 AND projected = 1 AND kind <> 'duplicate_holder' AND incident_key NOT IN (SELECT value FROM json_each(?3))) OR
      (kind = 'unsupported_given_raid_unknown' AND EXISTS (
        SELECT 1 FROM addon_events a WHERE a.event_id = qm_chain_incidents.evidence AND a.raid_id = ?2
      )))`).bind(now, raidId, JSON.stringify(plan.incidentKeys)),
    db.prepare(`UPDATE qm_chain_member_notices SET superseded_at = ? WHERE superseded_at IS NULL
      AND json_extract(notice_key, '$[0]') IN (SELECT copy_key FROM qm_chain_copies WHERE raid_id = ?)
      AND notice_key NOT IN (SELECT value FROM json_each(?))`).bind(now, raidId, JSON.stringify(plan.noticeKeys)),
    ...duplicateHolderStatements(db, now),
  );

  writes.push(db.prepare(`INSERT INTO qm_chain_reports (raid_id, state, history, gaps, updated_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (raid_id) DO NOTHING`)
    .bind(raidId, plan.report.kind, plan.report.historyJson, plan.report.gapsJson, now));
  writes.push(db.prepare(`INSERT INTO qm_chain_report_states (raid_id, state, at) SELECT raid_id, ?, ? FROM qm_chain_reports
    WHERE raid_id = ? AND (state <> ? OR NOT EXISTS (SELECT 1 FROM qm_chain_report_states WHERE raid_id = ?))`)
    .bind(plan.report.kind, now, raidId, plan.report.kind, raidId));
  writes.push(db.prepare("UPDATE qm_chain_reports SET state = ?, history = ?, gaps = ?, updated_at = ? WHERE raid_id = ? AND (state <> ? OR history <> ? OR gaps <> ?)")
    .bind(plan.report.kind, plan.report.historyJson, plan.report.gapsJson, now, raidId, plan.report.kind, plan.report.historyJson, plan.report.gapsJson));

  return { guards, writes };
}

export class LegendaryReconciliationStore extends Context.Service<LegendaryReconciliationStore, {
  readonly readRaidSnapshot: (raidId: number) => Effect.Effect<string | null, D1Failed>;
  readonly readClosedSeasonPrecursors: (raidId: number, ids: readonly number[]) => Effect.Effect<{
    readonly activeSeason: number | null;
    readonly byId: readonly PrecursorItemSeasonRow[];
  }, D1Failed>;
  readonly readNamedPrecursorSeasons: () => Effect.Effect<readonly NamedPrecursorSeasonRow[], D1Failed>;
  readonly readCopyDecisions: (raidId: number) => Effect.Effect<readonly CopyDecisionRow[], D1Failed>;
  readonly hasBatch: () => Effect.Effect<boolean>;
  readonly commitIngest: (plan: LegendaryIngestPlan) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/LegendaryReconciliationStore") {
  static layer(db: D1Database): Layer.Layer<LegendaryReconciliationStore> {
    return Layer.succeed(LegendaryReconciliationStore, LegendaryReconciliationStore.of({
      readRaidSnapshot: raidId => tryD1("legendary-reconciliation.readRaidSnapshot", async () => {
        const row = await db.prepare("SELECT json_extract(payload, '$.legendary') AS legendary FROM raid_loot_snapshots WHERE raid_id = ?")
          .bind(raidId).first<{ readonly legendary: string | null }>();

        return row?.legendary ?? null;
      }),
      readClosedSeasonPrecursors: (raidId, ids) => Effect.gen(function* () {
        const fetched = yield* Effect.all({
          raidSeason: tryD1("legendary-reconciliation.readRaidSeason", () => db.prepare(`SELECT COALESCE(r.season_id, (SELECT id FROM qm_seasons WHERE status = 'open')) AS season_id
      FROM raids r WHERE r.id = ?`).bind(raidId).first<{ readonly season_id: number | null }>()),
          byId: tryD1("legendary-reconciliation.readPrecursorItems", async () => (await db.prepare(`SELECT i.item_id, i.season_id, s.status FROM qm_items i
      LEFT JOIN qm_seasons s ON s.id = i.season_id
      WHERE i.item_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids))
            .all<PrecursorItemSeasonRow>()).results),
        }, { concurrency: "unbounded" });

        return {
          activeSeason: fetched.raidSeason?.season_id ?? null,
          byId: fetched.byId,
        };
      }),
      readNamedPrecursorSeasons: () => tryD1("legendary-reconciliation.readNamedPrecursorSeasons", async () => (await db.prepare(`SELECT i.name, i.season_id, s.status FROM qm_items i
    JOIN qm_seasons s ON s.id = i.season_id WHERE i.item_id IS NULL`)
        .all<NamedPrecursorSeasonRow>()).results),
      readCopyDecisions: raidId => tryD1("legendary-reconciliation.readCopyDecisions", async () => (await db.prepare("SELECT copy_key, decision FROM qm_chain_copies WHERE raid_id = ? AND decision IS NOT NULL").bind(raidId)
        .all<CopyDecisionRow>()).results),
      hasBatch: () => Effect.sync(() => db.batch !== undefined),
      commitIngest: plan => {
        const batch = db.batch?.bind(db);

        if (batch === undefined) {
          return Effect.fail(new D1Failed({
            operation: "legendary-reconciliation.commitIngest",
            cause: new LegendaryReconciliationStoreError({ code: "batch_required", reason: "D1 batch is required for Legendary replay." }),
          }));
        }

        return tryD1("legendary-reconciliation.commitIngest", async () => {
          const { guards, writes } = prepareLegendaryIngestStatements(db, plan);

          await batch([...guards, ...writes]);
        });
      },
    }));
  }
}
