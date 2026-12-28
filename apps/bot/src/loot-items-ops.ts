import { LEDGER_NAMES } from "./loot-standings-text.ts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { QUALITY_NAMES } from "./domain/qm-items.ts";
import { canRunLoot, findAmbiguousItem, lootItems, readReviewReceipt, reviewLootItems, type QuartermasterOpening, type QuartermasterStores } from "./domain/quartermaster.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { Actor } from "./stores/jobs-store.ts";
import type { AmbiguousItem, ItemRef, LootItem } from "./stores/qm-items-store.ts";
import type { StartSeasonOutcome } from "./stores/quartermaster-store.ts";
import { LEDGERS, type Ledger } from "@tiger/core/quartermaster";
import { fitRows } from "./discord-format.ts";

export function prizedSaved(revision: number): string {
  return `Saved (prized list v${revision}). It applies from the next raid.`;
}

export function itemLine(item: LootItem, seasons?: ReadonlyMap<number, string>): string {
  const quality = item.quality === null ? "" : `, ${QUALITY_NAMES.get(item.quality) ?? `quality ${item.quality}`}`;
  const seen = item.first_boss === null || item.first_boss === "" ? "" : ` · first seen at ${item.first_boss}`;
  const season = seasons === undefined ? "" : ` · ${item.season_id === null ? "needs a season" : seasons.get(item.season_id) ?? `season ${item.season_id}`}`;

  return `${item.name} (id ${item.item_id ?? "not seen yet"}${quality}) · ${item.status}${season}${seen}`;
}

export function labelsOf(seasons: readonly { readonly id: number; readonly name: string }[]): ReadonlyMap<number, string> | undefined {
  return seasons.length > 1 ? new Map(seasons.map(season => [season.id, season.name])) : undefined;
}

export interface OpeningEmbed {
  readonly title: string;
  readonly description: string;
  readonly fields: readonly { readonly name: string; readonly value: string; readonly inline: false }[];
}

interface SeasonReply {
  readonly ok: boolean;
  readonly text: string;
  readonly embed?: OpeningEmbed;
}

const FIELD_LIMIT = 1_024;

const REPLY_LIMIT = 1_950;

export const MEMBER_EXPLAINER = [
  "**How loot works for Onyx and Amber**",
  "• Both crews share the same three loot lists: prized, ordinary and offspec.",
  "• Late joiners start at the back with zero credit.",
  "• Only eligible claimants who are there compete for an item.",
  "• Higher credit wins. Turn breaks a tie.",
  "• A contested win sends the winner to the back.",
  "• Nobody contests an item? Credit and turn stay as they are.",
  "• Legendary lists use each season's opening prized main-spec order, fixed for the season. Existing ownership and chain progress stay intact.",
  "• Change crews and your record comes with you.",
].join("\n");

function numberedLines(names: readonly string[], room: number): string {
  return fitRows(names.map((name, index) => `${index + 1}. ${name.normalize("NFKC")}`), room);
}

function openingEmbed(opening: QuartermasterOpening): OpeningEmbed {
  return {
    title: `${opening.season} · opening order`,
    description: "First turn first. The opening Prized order also sets Legendary priority for this season. The live lists are in #loot-standings.",
    fields: LEDGERS.map(ledger => ({ name: LEDGER_NAMES[ledger], value: numberedLines(opening.ledgers[ledger], FIELD_LIMIT), inline: false })),
  };
}

export function seasonReply(started: StartSeasonOutcome, name: string, seed: string, opening: QuartermasterOpening | null): SeasonReply {
  return Match.value(started).pipe(
    Match.withReturnType<SeasonReply>(),
    Match.discriminatorsExhaustive("outcome")({
      not_gm: () => ({ ok: false, text: "Only the Guild Master (GM) starts the first loot season. Nothing was started." }),
      not_authorized: () => ({ ok: false, text: "Only the Loot & Gear Officer or the Guild Master opens the next loot season. Nothing was started." }),
      already_open: () => ({ ok: false, text: "A loot season with that name is open already. To open the next season, give it a new name. Nothing was changed." }),
      name_taken: () => ({ ok: false, text: "A loot season with that name exists already. Pick a new name. Nothing was changed." }),
      waiting: () => ({ ok: false, text: "Not yet. An award of the open season is still pending: a drop that waits for its delivery, a raid that is not settled, or a raid whose loot master can still upload (up to 6 hours after the raid). The new season starts when it is done. Run this again then. Nothing was changed." }),
      ok: current => {
        const members = [...current.value.orders.values()][0]?.length ?? 0;

        const previous = current.value.from;

        const order = previous === null
          ? [`${members} members in each ledger. Anyone can repeat the draw with seed \`${seed}\`.`]
          : [
            `No new draw. Each ledger starts in the closing order of ${previous}.`,
            "Higher credit first, then the old turn. Everyone starts at zero credit.",
            "Legendary lists follow this season's opening prized main-spec order (fixed for the season). Existing ownership and chain progress stay intact.",
            `${previous} is closed and never changes.`,
            "For new items, use `/officer loot prized` and choose Set season.",
          ];

        const head = [`${name} is open.`, ...order, "`/loot me` shows each member's place."].join("\n");

        if (opening === null) return { ok: true, text: `${head}\n\n${MEMBER_EXPLAINER}` };

        return { ok: true, text: `${head}\n\n${MEMBER_EXPLAINER}`, embed: openingEmbed(opening) };
      },
    }),
  );
}

export type SeasonShow = Ledger | "explainer";

export function isSeasonShow(value: string | undefined): value is SeasonShow {
  return value === "explainer" || LEDGERS.some(ledger => ledger === value);
}

export function seasonShowReply(show: SeasonShow, opening: QuartermasterOpening | null): string {
  if (show === "explainer") return MEMBER_EXPLAINER;

  if (opening === null) return "No opening order is saved for the open season. Nothing to show.";
  const names = opening.ledgers[show];
  const head = `**${opening.season} · ${LEDGER_NAMES[show]} opening order**\nFirst turn first · ${names.length} members\n\n`;

  return `${head}${numberedLines(names, REPLY_LIMIT - head.length)}`;
}

export function mapReply(season: string, result: { readonly changed: number; readonly missing: number; readonly raidIds: readonly number[] }, closed = false): string {
  const lines = [`Saved. ${result.changed} item${result.changed === 1 ? " is" : "s are"} in ${season} now.`];

  if (result.missing > 0) lines.push(`${result.missing} item${result.missing === 1 ? " was" : "s were"} not found. Use the item id, or the exact name of an item that dropped.`);

  if (result.raidIds.length > 0) {
    lines.push(`${result.raidIds.length === 1 ? "A raid held" : `${result.raidIds.length} raids held`} awards for ${result.changed === 1 ? "it" : "them"}. ${closed ? `${season} is closed, so they go to the officers as a conflict.` : "They book now, in the saved order."}`);
  }

  return lines.join("\n");
}

export const MAP_REFUSALS = {
  not_authorized: "Only the Loot & Gear Officer or the Guild Master sets the season of an item. Nothing was changed.",
  no_season: "No loot season has that name. Nothing was changed.",
} as const;

export function itemRef(text: string): ItemRef {
  const value = text.trim();

  return /^\d{1,9}$/u.test(value) ? { itemId: Number(value) } : { name: value };
}

export function notFoundText(text: string, prized: boolean): string {
  return !prized || itemRef(text).itemId === undefined ? `${text} was not on the prized list. Nothing was changed.` : `No item with id ${text} is known yet. Use the item name, or wait for the item to drop. Nothing was changed.`;
}

export function ambiguousItemText(ambiguous: AmbiguousItem): string {
  const ids = ambiguous.itemIds.length === 0 ? "" : ` (item IDs: ${ambiguous.itemIds.join(", ")})`;

  return `More than one item is named ${ambiguous.name}${ids}. Use the item ID instead. Nothing was changed.`;
}

export type PrizedRefResult =
  | { readonly outcome: "not_authorized" }
  | { readonly outcome: "not_found" }
  | { readonly outcome: "ambiguous"; readonly ambiguous: AmbiguousItem }
  | { readonly outcome: "ok"; readonly revision: number };

export function setPrizedByRef(
  actor: Actor,
  text: string,
  prized: boolean,
  now: string,
  callKey?: string,
): Effect.Effect<PrizedRefResult, D1Failed, QuartermasterStores> {
  const ref = itemRef(text);

  return Effect.gen(function* () {
    if (callKey !== undefined) {
      const prior = yield* readReviewReceipt(actor, callKey);

      if (prior.outcome === "not_authorized") return { outcome: "not_authorized" };

      if (prior.receipt !== null) return prior.receipt.changed === 0 ? { outcome: "not_found" } : { outcome: "ok", revision: prior.receipt.revision };
    } else if (!(yield* canRunLoot(actor))) {
      return { outcome: "not_authorized" };
    }

    if (!prized) {
      const ambiguous = yield* findAmbiguousItem([ref]);

      if (ambiguous !== null) return { outcome: "ambiguous", ambiguous };

      if (!(yield* lootItems("prized")).items.some(item => (ref.itemId === undefined ? item.name.toLowerCase() === (ref.name ?? text).trim().toLowerCase() : item.item_id === ref.itemId))) {
        return { outcome: "not_found" };
      }
    }

    const result = yield* reviewLootItems(actor, [{ ref, status: prized ? "prized" : "ordinary" }], now, callKey);

    if (result.outcome === "not_authorized") return { outcome: "not_authorized" };

    if (result.outcome === "ambiguous") return result;

    return result.value.changed === 0 ? { outcome: "not_found" } : { outcome: "ok", revision: result.value.revision };
  });
}
