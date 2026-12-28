import { CHARACTER_CLASSES } from "./character-classes.ts";

export const SEAT_ROLES = ["tank", "healer", "melee", "ranged"] as const;

export type SeatRole = (typeof SEAT_ROLES)[number];

export type ClassSlug = (typeof CHARACTER_CLASSES)[number];

export type SeatClasses = Readonly<Record<SeatRole, ClassSlug[]>>;

export const DEFAULT_SEAT_CLASSES: SeatClasses = {
  tank: ["warrior", "paladin", "druid"],
  healer: ["priest", "paladin", "shaman", "druid"],
  melee: ["warrior", "rogue", "paladin", "shaman", "druid"],
  ranged: ["hunter", "mage", "warlock", "priest", "shaman", "druid"],
};

export type SeatPreferences = Readonly<Partial<Record<SeatRole, string | undefined>>>;

export function isClassSlug(value: string): value is ClassSlug {
  return CHARACTER_CLASSES.some(slug => slug === value);
}

export function isSeatRole(value: string | null | undefined): value is SeatRole {
  return SEAT_ROLES.some(role => role === value);
}
