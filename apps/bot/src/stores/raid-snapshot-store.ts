import { RAID_RANK_SQL } from "./raid-ranks.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { crewOfRaidTitle, isCrewSlug, raidCrew, type CrewSlug } from "@tiger/core/crews";
import type { D1Database } from "@tiger/core/d1-types";
import { tryD1, type D1Failed } from "./d1.ts";
import { RAID_BEFORE_SECONDS } from "./addon-wire.ts";

const SNAPSHOT_AFTER_END_SECONDS = 6 * 3_600;

const RESOLVED_SEASON_SQL = `COALESCE(
  (SELECT r.season_id FROM raids r WHERE r.id = ?1),
  (SELECT s.id FROM qm_seasons s WHERE s.status = 'open')
)`;

export interface SnapshotCharacterRow {
  readonly id: number;
  readonly member_id: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly is_main: number;
  readonly class: string;
  readonly spec: string;
  readonly role: string;
  readonly display_name: string;
}

export interface SnapshotMemberRow {
  readonly id: string;
  readonly display_name: string;
}

export interface SeasonOpening {
  readonly seasonId: number | null;
  readonly openingOrder: string | null;
}

export interface DueSnapshotRaid {
  readonly id: number;
  readonly starts_at: string;
}

export class RaidSnapshotStore extends Context.Service<RaidSnapshotStore, {
  readonly raidCrewOf: (raidId: number, title: string) => Effect.Effect<CrewSlug | null, D1Failed>;
  readonly crewAtRaid: (raidId: number) => Effect.Effect<CrewSlug | null, D1Failed>;
  readonly readLiveCharacters: () => Effect.Effect<readonly SnapshotCharacterRow[], D1Failed>;
  readonly readLiveMembers: () => Effect.Effect<readonly SnapshotMemberRow[], D1Failed>;
  readonly readFrozenCharacters: (cutoff: string) => Effect.Effect<readonly SnapshotCharacterRow[], D1Failed>;
  readonly readStoredPayload: (raidId: number) => Effect.Effect<string | null, D1Failed>;
  readonly currentSeasonOpening: (raidId: number) => Effect.Effect<SeasonOpening, D1Failed>;
  readonly raidExists: (raidId: number) => Effect.Effect<boolean, D1Failed>;
  readonly insertSnapshot: (raidId: number, now: string, payload: string) => Effect.Effect<void, D1Failed>;
  readonly insertGuardedSnapshot: (raidId: number, now: string, payload: string, seasonId: number | null, openingOrder: string | null) => Effect.Effect<void, D1Failed>;
  readonly listDueRaids: (now: string) => Effect.Effect<readonly DueSnapshotRaid[], D1Failed>;
}>()("tiger/bot/RaidSnapshotStore") {
  static layer(db: D1Database): Layer.Layer<RaidSnapshotStore> {
    const raidCrewOf = (raidId: number, title: string): Effect.Effect<CrewSlug | null, D1Failed> => {
      if (crewOfRaidTitle(title) !== null) return Effect.succeed(raidCrew(title, []));

      return tryD1("raid-snapshot.raidCrewOf", async () => {
        const rows = await db.prepare("SELECT DISTINCT m.crew FROM signups s JOIN members m ON m.id = s.member_id WHERE s.raid_id = ? AND s.state IN ('in', 'late', 'reserve') AND m.crew IS NOT NULL").bind(raidId).all<{ readonly crew: string }>();

        return raidCrew(title, rows.results.map(row => (isCrewSlug(row.crew) ? row.crew : null)));
      });
    };

    return Layer.succeed(RaidSnapshotStore, RaidSnapshotStore.of({
      raidCrewOf,
      crewAtRaid: raidId => Effect.gen(function* () {
        const row = yield* tryD1("raid-snapshot.crewAtRaid", () =>
          db.prepare("SELECT CASE WHEN title <> '' THEN title ELSE instance END AS title FROM raids WHERE id = ?").bind(raidId).first<{ readonly title: string }>());

        return yield* raidCrewOf(raidId, row?.title ?? "");
      }),
      readLiveCharacters: () => tryD1("raid-snapshot.readLiveCharacters", async () => (await db.prepare(`SELECT c.id, c.member_id, c.first_name, c.last_name, c.is_main, c.class, c.spec, c.role, m.display_name FROM characters c JOIN members m ON m.id = c.member_id
    WHERE c.archived_at IS NULL AND m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL}) ORDER BY m.display_name, c.is_main DESC, c.first_name, c.last_name`).all<SnapshotCharacterRow>()).results),
      readLiveMembers: () => tryD1("raid-snapshot.readLiveMembers", async () => (await db.prepare(`SELECT id, display_name FROM members WHERE left_at IS NULL AND rank IN (${RAID_RANK_SQL}) ORDER BY id`).all<SnapshotMemberRow>()).results),
      readFrozenCharacters: cutoff => tryD1("raid-snapshot.readFrozenCharacters", async () => (await db.prepare(`WITH versions AS (
        SELECT h.*, ROW_NUMBER() OVER (PARTITION BY h.character_id ORDER BY julianday(h.at) DESC, h.id DESC) AS latest
        FROM qm_chain_character_history h WHERE julianday(h.at) < julianday(?)
      ), membership AS (
        SELECT h.*, ROW_NUMBER() OVER (PARTITION BY h.member_id ORDER BY julianday(h.at) DESC, h.id DESC) AS latest
        FROM qm_chain_member_history h WHERE julianday(h.at) < julianday(?)
      )
      SELECT c.character_id AS id, c.member_id, c.first_name, c.last_name, c.is_main, c.class, c.role, c.spec, m.display_name
      FROM versions c JOIN membership h ON c.member_id = h.member_id AND h.latest = 1
      JOIN members m ON m.id = h.member_id WHERE h.rank IN (${RAID_RANK_SQL}) AND h.left_at IS NULL
        AND c.archived_at IS NULL AND c.latest = 1 ORDER BY m.display_name, c.is_main DESC, c.first_name, c.last_name`)
        .bind(cutoff, cutoff).all<SnapshotCharacterRow>()).results),
      readStoredPayload: raidId => tryD1("raid-snapshot.readStoredPayload", async () =>
        (await db.prepare("SELECT payload FROM raid_loot_snapshots WHERE raid_id = ?").bind(raidId).first<{ readonly payload: string }>())?.payload ?? null),
      currentSeasonOpening: raidId => tryD1("raid-snapshot.currentSeasonOpening", async () => {
        const row = await db.prepare(`WITH resolved AS (SELECT ${RESOLVED_SEASON_SQL} AS season_id)
    SELECT resolved.season_id, s.opening_order FROM resolved LEFT JOIN qm_seasons s ON s.id = resolved.season_id`)
          .bind(raidId).first<{ readonly season_id: number | null; readonly opening_order: string | null }>();

        return { seasonId: row?.season_id ?? null, openingOrder: row?.opening_order ?? null };
      }),
      raidExists: raidId => tryD1("raid-snapshot.raidExists", async () =>
        await db.prepare("SELECT 1 AS ok FROM raids WHERE id = ?").bind(raidId).first() !== null),
      insertSnapshot: (raidId, now, payload) => Effect.asVoid(tryD1("raid-snapshot.insertSnapshot", () =>
        db.prepare("INSERT OR IGNORE INTO raid_loot_snapshots (raid_id, taken_at, payload) VALUES (?, ?, ?)").bind(raidId, now, payload).run())),
      insertGuardedSnapshot: (raidId, now, payload, seasonId, openingOrder) => Effect.asVoid(tryD1("raid-snapshot.insertGuardedSnapshot", () =>
        db.prepare(`INSERT OR IGNORE INTO raid_loot_snapshots (raid_id, taken_at, payload)
        SELECT ?1, ?2, ?3
        WHERE ${RESOLVED_SEASON_SQL} IS ?4
          AND (?4 IS NULL OR (SELECT s.opening_order FROM qm_seasons s WHERE s.id = ?4) IS ?5)`)
          .bind(raidId, now, payload, seasonId, openingOrder).run())),
      listDueRaids: now => tryD1("raid-snapshot.listDueRaids", async () => (await db.prepare(`SELECT r.id, r.starts_at FROM raids r WHERE r.status <> 'cancelled' AND r.is_optional = 0 AND julianday(r.starts_at) - ? <= julianday(?)
      AND julianday(r.ends_at) + ? > julianday(?) AND NOT EXISTS (SELECT 1 FROM raid_loot_snapshots s WHERE s.raid_id = r.id)
    ORDER BY r.starts_at LIMIT 20`).bind(RAID_BEFORE_SECONDS / 86_400, now, SNAPSHOT_AFTER_END_SECONDS / 86_400, now).all<DueSnapshotRaid>()).results),
    }));
  }
}
