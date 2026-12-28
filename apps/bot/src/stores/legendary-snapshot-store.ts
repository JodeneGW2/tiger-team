import { RAID_RANK_SQL } from "./raid-ranks.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { LegendaryMembershipFact } from "@tiger/core/legendary-snapshot";
import type { D1Database } from "@tiger/core/d1-types";
import { tryD1, type D1Failed } from "./d1.ts";

export interface ChainVersionRow {
  readonly chain_id: number;
  readonly version: number;
  readonly active: number;
  readonly precursor_id: number;
  readonly slug: string;
  readonly name: string;
  readonly classes: string;
  readonly roles: string;
  readonly components: string;
  readonly effective_at: string;
}

export interface FrozenCandidateRow {
  readonly member_id: string;
  readonly main: string;
  readonly class: string;
  readonly role: string;
  readonly position: number;
  readonly kind: "main" | "role" | null;
  readonly by: string | null;
  readonly at: string | null;
}

export interface FrozenFactRow {
  readonly id: number;
  readonly chain_id: number;
  readonly member_id: string;
  readonly kind: LegendaryMembershipFact["kind"];
  readonly by: string;
  readonly at: string;
  readonly voids_id: number | null;
  readonly reason: string | null;
  readonly fact_key: string | null;
}

export interface FrozenUnresolvedRow {
  readonly chain_id: number;
  readonly member_id: string;
}

export type FrozenPrecursorById =
  | { readonly item_id: number; readonly name: string; readonly season_id: number; readonly status: "open" | "closed" }
  | { readonly item_id: number; readonly name: string; readonly season_id: null };

export interface FrozenPrecursorByName {
  readonly name: string;
  readonly season_id: number;
  readonly status: "open" | "closed";
}

export interface PrecursorSeasonsData {
  readonly raid_season_id: number | null;
  readonly by_id: readonly FrozenPrecursorById[];
  readonly by_name: readonly FrozenPrecursorByName[];
}

export interface FreezeChainInputs {
  readonly members: readonly FrozenCandidateRow[];
  readonly facts: readonly FrozenFactRow[];
  readonly unresolved: readonly FrozenUnresolvedRow[];
  readonly missing: readonly { readonly id: number }[];
  readonly precursorSeasons: PrecursorSeasonsData;
}

export class LegendarySnapshotStore extends Context.Service<LegendarySnapshotStore, {
  readonly readActiveVersions: (cutoff: string) => Effect.Effect<readonly ChainVersionRow[], D1Failed>;
  readonly readFreezeInputs: (input: {
    readonly raidId: number;
    readonly cutoff: string;
    readonly positions: readonly { readonly member_id: string; readonly position: number }[];
    readonly precursorIds: readonly number[];
    readonly raidSeasonId: number | null;
  }) => Effect.Effect<FreezeChainInputs, D1Failed>;
}>()("tiger/bot/LegendarySnapshotStore") {
  static layer(db: D1Database): Layer.Layer<LegendarySnapshotStore> {
    const freezePrecursorSeasons = (precursorIds: readonly number[], raidSeasonId: number | null): Effect.Effect<PrecursorSeasonsData, D1Failed> => {
      const ids = [...new Set(precursorIds)].toSorted((left, right) => left - right);

      if (ids.length === 0) return Effect.succeed({ raid_season_id: raidSeasonId, by_id: [], by_name: [] });

      return tryD1("legendary-snapshot.freezePrecursorSeasons", async () => {
        const byIdRows = await db.prepare(`SELECT i.item_id, i.name, i.season_id, s.status FROM qm_items i
    LEFT JOIN qm_seasons s ON s.id = i.season_id
    WHERE i.item_id IN (SELECT value FROM json_each(?)) ORDER BY i.item_id`)
          .bind(JSON.stringify(ids))
          .all<{ readonly item_id: number; readonly name: string; readonly season_id: number | null; readonly status: string | null }>();

        const byId = byIdRows.results.map((row): FrozenPrecursorById => (
          row.season_id !== null && (row.status === "open" || row.status === "closed")
            ? { item_id: row.item_id, name: row.name, season_id: row.season_id, status: row.status }
            : { item_id: row.item_id, name: row.name, season_id: null }
        ));

        const seenIds = new Set(byId.map(row => row.item_id));

        if (ids.every(id => seenIds.has(id))) return { raid_season_id: raidSeasonId, by_id: byId, by_name: [] };

        const byNameRows = await db.prepare(`SELECT i.name, i.season_id, s.status FROM qm_items i
    JOIN qm_seasons s ON s.id = i.season_id WHERE i.item_id IS NULL ORDER BY i.name`)
          .all<{ readonly name: string; readonly season_id: number; readonly status: string }>();

        const byName = byNameRows.results.flatMap((row): readonly FrozenPrecursorByName[] => (
          row.status === "open" || row.status === "closed"
            ? [{ name: row.name, season_id: row.season_id, status: row.status }]
            : []
        ));

        return { raid_season_id: raidSeasonId, by_id: byId, by_name: byName };
      });
    };

    return Layer.succeed(LegendarySnapshotStore, LegendarySnapshotStore.of({
      readActiveVersions: cutoff => tryD1("legendary-snapshot.readActiveVersions", async () => (await db.prepare(`SELECT v.*, c.precursor_id, c.slug, c.name FROM qm_chain_versions v
      JOIN qm_chains c ON c.id = v.chain_id JOIN qm_chain_activation a ON a.chain_id = v.chain_id
      WHERE julianday(a.at) < julianday(?) AND julianday(v.effective_at) <= julianday(?)`)
        .bind(cutoff, cutoff).all<ChainVersionRow>()).results),
      readFreezeInputs: ({ raidId, cutoff, positions, precursorIds, raidSeasonId }) =>
        Effect.all({
          members: tryD1("legendary-snapshot.readFreezeInputs.members", async () => (await db.prepare(`WITH history AS (
        SELECT h.*, ROW_NUMBER() OVER (PARTITION BY member_id ORDER BY julianday(at) DESC, id DESC) AS latest
        FROM qm_chain_member_history h WHERE julianday(at) < julianday(?)
      ), chars AS (
        SELECT h.*, ROW_NUMBER() OVER (PARTITION BY character_id ORDER BY julianday(at) DESC, id DESC) AS latest
        FROM qm_chain_character_history h WHERE julianday(at) < julianday(?)
      ), positions AS (
        SELECT j.value ->> '$.member_id' AS member_id, CAST(j.value ->> '$.position' AS INTEGER) AS position
        FROM json_each(?) j
      )
      SELECT m.member_id, c.main, c.class, c.role, p.position, h.kind, h.by, h.at
      FROM history m JOIN chars c ON c.member_id = m.member_id
      JOIN positions p ON p.member_id = m.member_id
      LEFT JOIN qm_chain_character_history h ON h.id = (SELECT id FROM chars WHERE character_id = c.character_id AND kind IS NOT NULL ORDER BY latest LIMIT 1)
      WHERE m.latest = 1 AND m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL})
        AND c.latest = 1 AND c.is_main = 1 AND c.archived_at IS NULL ORDER BY p.position`)
            .bind(cutoff, cutoff, JSON.stringify(positions)).all<FrozenCandidateRow>()).results),
          facts: tryD1("legendary-snapshot.readFreezeInputs.facts", async () => (await db.prepare(`SELECT id, chain_id, member_id, kind, by, at, voids_id, reason, fact_key FROM qm_chain_events e
      WHERE kind IN ('invite', 'opt_in', 'leave', 'holder', 'holder_void', 'confirm_void') AND julianday(at) < julianday(?1)
        AND COALESCE((SELECT active FROM qm_chain_fact_states s WHERE s.fact_id = e.id AND julianday(s.at) < julianday(?1)
          ORDER BY julianday(s.at) DESC, s.id DESC LIMIT 1), 1) = 1`)
            .bind(cutoff).all<FrozenFactRow>()).results),
          unresolved: tryD1("legendary-snapshot.readFreezeInputs.unresolved", async () => (await db.prepare(`SELECT c.chain_id, json_extract(h.state, '$.winner') AS member_id FROM qm_chain_copies c
      JOIN qm_chain_copy_states h ON h.id = (
        SELECT id FROM qm_chain_copy_states s WHERE s.copy_key = c.copy_key AND julianday(s.at) < julianday(?)
        ORDER BY julianday(s.at) DESC, s.id DESC LIMIT 1
      ) WHERE json_extract(h.state, '$.unresolved') = 1`)
            .bind(cutoff).all<FrozenUnresolvedRow>()).results),
          missing: tryD1("legendary-snapshot.readFreezeInputs.missing", async () => (await db.prepare(`SELECT r.id FROM raids r JOIN raid_loot_snapshots s ON s.raid_id = r.id
      LEFT JOIN qm_chain_report_states q ON q.id = (
        SELECT id FROM qm_chain_report_states h WHERE h.raid_id = r.id AND julianday(h.at) < julianday(?)
        ORDER BY julianday(h.at) DESC, h.id DESC LIMIT 1
      )
      WHERE r.id <> ? AND r.status <> 'cancelled' AND julianday(r.ends_at, '+6 hours') < julianday(?)
        AND json_type(s.payload, '$.legendary') = 'object' AND (q.state IS NULL OR q.state = 'incomplete') ORDER BY r.id`)
            .bind(cutoff, raidId, cutoff).all<{ readonly id: number }>()).results),
          precursorSeasons: freezePrecursorSeasons(precursorIds, raidSeasonId),
        }, { concurrency: "unbounded" }),
    }));
  }
}
