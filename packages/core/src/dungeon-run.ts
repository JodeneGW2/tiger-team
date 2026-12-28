export const DUNGEON_TIME_ZONE = "America/Chicago";

export const DUNGEON_DURATIONS = [
  { minutes: 60, label: "1 hour" },
  { minutes: 90, label: "1½ hours" },
  { minutes: 120, label: "2 hours" },
  { minutes: 180, label: "3 hours" },
  { minutes: 240, label: "4 hours" },
] as const;

export const DUNGEON_DURATION_MINUTES = 120;

export const DUNGEON_REMINDER_MINUTES = 30;

export const RAID_ROLE_DEFAULTS = {
  10: { tank: 2, healer: 3, dps: 5 },
  20: { tank: 2, healer: 5, dps: 13 },
  40: { tank: 5, healer: 10, dps: 25 },
} as const;

export const RAID_DURATION_MINUTES = 120;
