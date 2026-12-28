import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { heldRaidVisible } from "./raid-store.ts";
import { tryD1, type D1Failed } from "./d1.ts";

export interface PastRaidChoiceRow {
  readonly id: number;
  readonly starts_at: string;
  readonly title: string;
}

export interface UpcomingRaidChoiceRow extends PastRaidChoiceRow {
  readonly held: number;
}

export interface CharacterChoiceRow {
  readonly name: string;
  readonly class: string;
  readonly spec: string;
  readonly is_main: number;
}

export interface BisSpecChoiceRow {
  readonly class: string;
  readonly spec: string;
}

const BOSS_NAMES_SQL = `
    SELECT boss FROM raid_bosses UNION SELECT boss FROM prep_boss_threads ORDER BY boss LIMIT 200
  `;

const MEMBER_CHARACTERS_SQL = `
    SELECT first_name || ' ' || last_name AS name, class, spec, is_main FROM characters
    WHERE member_id = ? AND archived_at IS NULL
    ORDER BY is_main DESC, first_name, last_name LIMIT 25
  `;

const APPROVED_BIS_SPECS_SQL = "SELECT DISTINCT class, spec FROM bis_lists WHERE status = 'approved' ORDER BY class, spec";

const BIS_ITEMS_SQL = "SELECT DISTINCT item_name FROM bis_items WHERE lower(item_name) LIKE ? ESCAPE '\\' ORDER BY item_name LIMIT 25";

const AUCTION_ITEMS_SQL = `
    SELECT name FROM (
      SELECT item_name AS name FROM addon_recipe_reagents WHERE item_name IS NOT NULL
      UNION SELECT recipe_name FROM addon_recipe_reagents
      UNION SELECT json_extract(reagent.value, '$.name') FROM addon_recipe_reagents, json_each(addon_recipe_reagents.reagents) AS reagent
    ) WHERE name IS NOT NULL AND lower(name) LIKE ? ESCAPE '\\' ORDER BY name LIMIT 25
  `;

export class AutocompleteStore extends Context.Service<AutocompleteStore, {
  readonly readPastRaids: (now: string, viewer: string) => Effect.Effect<readonly PastRaidChoiceRow[], D1Failed>;
  readonly readUpcomingRaids: (from: string, viewer: string) => Effect.Effect<readonly UpcomingRaidChoiceRow[], D1Failed>;
  readonly readBossNames: () => Effect.Effect<readonly { readonly boss: string }[], D1Failed>;
  readonly readMemberCharacters: (memberId: string) => Effect.Effect<readonly CharacterChoiceRow[], D1Failed>;
  readonly readApprovedBisSpecs: () => Effect.Effect<readonly BisSpecChoiceRow[], D1Failed>;
  readonly readBisItems: (pattern: string) => Effect.Effect<readonly { readonly item_name: string }[], D1Failed>;
  readonly readAuctionItems: (pattern: string) => Effect.Effect<readonly { readonly name: string }[], D1Failed>;
}>()("tiger/bot/AutocompleteStore") {
  static layer(db: D1Database): Layer.Layer<AutocompleteStore> {
    return Layer.succeed(AutocompleteStore, AutocompleteStore.of({
      readPastRaids: (now, viewer) => tryD1("autocomplete.readPastRaids", async () => (
        await db.prepare(`
      SELECT id, starts_at, CASE WHEN title <> '' THEN title ELSE instance END AS title FROM raids
      WHERE status <> 'cancelled' AND starts_at <= ? AND ${heldRaidVisible()}
      ORDER BY starts_at DESC, id DESC LIMIT 50
    `).bind(now, viewer).all<PastRaidChoiceRow>()
      ).results),
      readUpcomingRaids: (from, viewer) => tryD1("autocomplete.readUpcomingRaids", async () => (
        await db.prepare(`
    SELECT id, starts_at, CASE WHEN title <> '' THEN title ELSE instance END AS title, held_until IS NOT NULL AS held FROM raids
    WHERE status <> 'cancelled' AND starts_at >= ? AND ${heldRaidVisible()}
    ORDER BY starts_at, id LIMIT 50
  `).bind(from, viewer).all<UpcomingRaidChoiceRow>()
      ).results),
      readBossNames: () => tryD1("autocomplete.readBossNames", async () => (
        await db.prepare(BOSS_NAMES_SQL).all<{ readonly boss: string }>()
      ).results),
      readMemberCharacters: memberId => tryD1("autocomplete.readMemberCharacters", async () => (
        await db.prepare(MEMBER_CHARACTERS_SQL).bind(memberId).all<CharacterChoiceRow>()
      ).results),
      readApprovedBisSpecs: () => tryD1("autocomplete.readApprovedBisSpecs", async () => (
        await db.prepare(APPROVED_BIS_SPECS_SQL).all<BisSpecChoiceRow>()
      ).results),
      readBisItems: pattern => tryD1("autocomplete.readBisItems", async () => (
        await db.prepare(BIS_ITEMS_SQL).bind(pattern).all<{ readonly item_name: string }>()
      ).results),
      readAuctionItems: pattern => tryD1("autocomplete.readAuctionItems", async () => (
        await db.prepare(AUCTION_ITEMS_SQL).bind(pattern).all<{ readonly name: string }>()
      ).results),
    }));
  }
}
