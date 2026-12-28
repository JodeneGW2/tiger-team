import type { KnownDuty } from "@tiger/core/duties";

export const SETTABLE_RANKS = ["officer", "raider", "trial", "reserve", "member"] as const;

export type SettableRank = typeof SETTABLE_RANKS[number];

export const OFFICER_SETTABLE_RANKS: readonly SettableRank[] = ["raider", "trial", "reserve", "member"];

export const DUTY_TITLES: Readonly<Record<KnownDuty, string>> = {
  raid_lead: "Raid Lead",
  tank_lead: "Tank Lead",
  healing_lead: "Healing Lead",
  recruitment: "Recruitment Officer",
  loot: "Loot & Gear Officer",
  logistics: "Logistics Officer",
};
