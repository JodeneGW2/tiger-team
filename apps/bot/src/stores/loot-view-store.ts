import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { tryD1, type D1Failed } from "./d1.ts";

export interface GuildLootDrop {
  readonly id: number;
  readonly boss: string;
  readonly item: string;
  readonly state: string;
  readonly opened_at: string;
  readonly winner: string | null;
  readonly claims: number;
}

export interface GuildLootAwardRow {
  readonly name: string;
  readonly character: string;
  readonly item: string;
  readonly awarded_at: string;
  readonly raid: string;
}

export interface GuildLootRows {
  readonly awards: readonly GuildLootAwardRow[];
  readonly drops: readonly GuildLootDrop[];
}

const GUILD_LOOT_AWARDS_SQL = `SELECT l.item_name AS item, c.first_name || ' ' || c.last_name AS character, m.display_name AS name, l.awarded_at, r.title AS raid
    FROM loot l JOIN characters c ON c.id = l.character_id JOIN members m ON m.id = c.member_id JOIN raids r ON r.id = l.raid_id
    WHERE l.awarded_at >= ?1 AND (?2 IS NULL OR lower(l.item_name || ' ' || c.first_name || ' ' || c.last_name || ' ' || m.display_name) LIKE ?2 ESCAPE '\\') ORDER BY l.awarded_at DESC LIMIT ?3`;

const GUILD_LOOT_DROPS_SQL = `SELECT d.id, d.boss, d.item_name AS item, d.state, d.opened_at, trim(w.first_name || ' ' || w.last_name) AS winner,
      COALESCE((SELECT json_array_length(a.claims) FROM addon_awards a WHERE a.drop_id = d.id AND json_valid(a.claims)), (SELECT COUNT(*) FROM qm_claims q WHERE q.drop_id = d.id)) AS claims
    FROM qm_drops d LEFT JOIN characters w ON w.member_id = d.winner_id
      AND (w.id = d.winner_character_id OR (d.winner_character_id IS NULL AND w.is_main = 1 AND w.archived_at IS NULL))
    WHERE d.opened_at >= ?1 AND (?2 IS NULL OR lower(d.item_name || ' ' || d.boss) LIKE ?2 ESCAPE '\\') ORDER BY d.opened_at DESC LIMIT ?3`;

export class LootViewStore extends Context.Service<LootViewStore, {
  readonly readGuildLoot: (window: string, filter: string | null, limit: number) => Effect.Effect<GuildLootRows, D1Failed>;
}>()("tiger/bot/LootViewStore") {
  static layer(db: D1Database): Layer.Layer<LootViewStore> {
    return Layer.succeed(LootViewStore, LootViewStore.of({
      readGuildLoot: (window, filter, limit) => tryD1("loot-view.readGuildLoot", async () => {
        const [awards, drops] = await Promise.all([
          db.prepare(GUILD_LOOT_AWARDS_SQL).bind(window, filter, limit).all<GuildLootAwardRow>(),
          db.prepare(GUILD_LOOT_DROPS_SQL).bind(window, filter, limit).all<GuildLootDrop>(),
        ]);

        return { awards: awards.results, drops: drops.results };
      }),
    }));
  }
}
