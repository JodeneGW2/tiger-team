export const KNOWN_DUTIES = ["raid_lead", "tank_lead", "healing_lead", "recruitment", "loot", "logistics"] as const;

export type KnownDuty = typeof KNOWN_DUTIES[number];
