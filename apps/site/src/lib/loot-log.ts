import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import type { PublicLoot } from "@tiger/core/public-feeds";

export type PublicLootEntry = PublicLoot["loot"][number];

export interface LootNightGroup {
  readonly key: string;
  readonly dateIso: string;
  readonly label: string;
  readonly entries: readonly PublicLootEntry[];
}

export interface LootLogView {
  readonly nights: readonly LootNightGroup[];
  readonly showBoss: boolean;
}

const guildKeyFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: GUILD_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const guildNightFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: GUILD_TIME_ZONE,
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
});

export function lootNightKey(raidDateIso: string): string {
  const date = new Date(raidDateIso);
  const parts = guildKeyFormat.formatToParts(date);
  const part = (type: "year" | "month" | "day"): string => parts.find(entry => entry.type === type)?.value ?? "";

  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function lootNightLabel(raidDateIso: string): string {
  return guildNightFormat.format(new Date(raidDateIso));
}

export function formatLootReason(reason: string | null): string {
  if (reason === null) return "—";
  const trimmed = reason.trim();

  if (trimmed === "") return "—";

  if (/^Quartermaster:\s*Wins:\s*the only claim in its group/iu.test(trimmed)) {
    return "Only claim, so it was free";
  }

  const highestCredit = /^Quartermaster:\s*Wins:\s*highest credit\.\s*(?:(?:(?:qualified|recruit)\s+)?(?:main|offspec)\s+group,\s*)?(\d+)\s+claimants?\./iu.exec(trimmed);

  if (highestCredit !== null) {
    const count = Number(highestCredit[1]);

    return count > 1 ? `Highest credit of ${count} claims` : "Highest credit";
  }

  const earlierTurn = /^Quartermaster:\s*Wins:\s*equal credit,\s*earlier turn\.\s*(?:(?:(?:qualified|recruit)\s+)?(?:main|offspec)\s+group,\s*)?(\d+)\s+claimants?\./iu.exec(trimmed);

  if (earlierTurn !== null) {
    const count = Number(earlierTurn[1]);

    return count > 1 ? `Earlier turn, ${count} claims` : "Earlier turn";
  }

  if (/^Quartermaster:\s*published Legendary assignment\b/iu.test(trimmed)) {
    return /absent when the loot opened/iu.test(trimmed)
      ? "Published Legendary assignment, delivered after joining"
      : "Published Legendary assignment";
  }

  const cleaned = trimmed
    .replace(/^Quartermaster:\s*/iu, "")
    .replace(/\s*The addon saw the delivery\.$/iu, "")
    .trim();

  return cleaned === "" ? "—" : cleaned;
}

export function groupLootByNight(entries: readonly PublicLootEntry[]): LootLogView {
  const showBoss = entries.some(entry => entry.boss !== null && entry.boss.trim() !== "");
  const nights: { key: string; dateIso: string; label: string; entries: PublicLootEntry[] }[] = [];
  const byKey = new Map<string, { key: string; dateIso: string; label: string; entries: PublicLootEntry[] }>();

  for (const entry of entries) {
    const key = lootNightKey(entry.raid_date);
    let group = byKey.get(key);

    if (group === undefined) {
      group = { key, dateIso: entry.raid_date, label: lootNightLabel(entry.raid_date), entries: [] };
      byKey.set(key, group);
      nights.push(group);
    }

    group.entries.push(entry);
  }

  return { nights, showBoss };
}

export function lootItemCountLabel(count: number): string {
  return count === 1 ? "1 item" : `${count} items`;
}
