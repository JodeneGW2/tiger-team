import { readFileSync } from "node:fs";
import * as Schema from "effect/Schema";
import type { ModelSummary, NewsItem } from "../src/forever-news-summary.ts";

const decodeRawItems = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ published_at: Schema.String, title: Schema.String, summary: Schema.String, url: Schema.String, content: Schema.String })));

function idOf(url: string): string {
  const wowhead = /news=(\d+)/u.exec(url)?.[1];

  if (wowhead !== undefined) return wowhead;

  return url.startsWith("https://foreverchanges.pro/patch-notes#") ? `fc-${url.split("#")[1]}` : `icy-${url.split("/").filter(Boolean).at(-1)}`;
}

export function dayItems(): readonly NewsItem[] {
  const parsed = decodeRawItems(JSON.parse(readFileSync(new URL("./fixtures/forever-news-day.json", import.meta.url), "utf8")));

  return parsed.map(item => ({ ...item, id: idOf(item.url) }));
}

export function numberOf(items: readonly NewsItem[], words: string): number {
  const index = items.findIndex(item => item.title.includes(words));

  if (index < 0) throw new Error(`No fixture item with ${words}`);

  return index + 1;
}

export const NEWS_ROLE = "900000000000000001";

export const CLASS_ROLES = {
  warrior: "910000000000000001", paladin: "910000000000000002", hunter: "910000000000000003", rogue: "910000000000000004",
  priest: "910000000000000005", shaman: "910000000000000006", mage: "910000000000000007", warlock: "910000000000000008", druid: "910000000000000009",
} as const satisfies Readonly<Record<string, string>>;

export function cannedSummary(items: readonly NewsItem[]): ModelSummary {
  const n = (words: string) => numberOf(items, words);

  return {
    overview: "Class tuning has a date, the raids are Karazhan-level and the AH deposit is getting a fix.",
    also: "Discord Orbs quest, world first 60 race, hardware.",
    groups: [
      { group: "Game changes", entries: [
        { text: "First hotfixes (Nov 5): Plainsrunning no longer stacks in battleground prep. Erland spawns faster.", points: [], source: n("Various NPC Fixes") },
        { text: "Blizzard is fixing duplicate NPCs and mobs in the world.", points: [], source: n("Duplicates of NPCs") },
      ] },
      { group: "Classes", entries: [
        { text: "@Hunter @Warlock @Shaman Tuning hotfixes Tue Nov 10: pets and Voidwalkers tank like Classic Era.", points: [], source: n("Upcoming Pet Changes") },
        { text: "@Hunter pet changes land with the same pass.", points: [], source: n("First Class Tuning") },
      ] },
      { group: "Economy and professions", entries: [
        { text: "AH minimum deposit goes back to 1 copper.", points: [], source: n("Minimum Deposit") },
      ] },
      { group: "Raids and dungeons", entries: [
        { text: "Crix interview: raid rewards and the Tier 1 set split across all 3 raids.", points: [
          "The Tier 1 set is split across all 3 raids.",
          "Item level is equal at every raid size.",
          "No addons needed for the bosses.",
        ], source: n("Crix Interview") },
      ] },
      { group: "Community and other", entries: [
        { text: "Twitch drop Pouch of Violet Dust ends Nov 12.", points: [], source: n("All Forever: WoW Weekly") },
      ] },
    ],
  };
}
