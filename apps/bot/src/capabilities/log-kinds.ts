export const TABLE_KINDS = ["DamageDone", "Healing", "DamageTaken", "Deaths", "Buffs", "Debuffs", "Interrupts", "Dispels", "Casts", "Summons"] as const;

export const EVENT_KINDS = ["DamageTaken", "DamageDone", "Healing", "Casts", "Buffs", "Debuffs", "Deaths", "Interrupts", "Dispels", "Summons"] as const;

export const MAX_TABLE_ROWS = 30;

export const FIGHT_NUMBER_RANGE = { minimum: 1, maximum: 9_999 } as const;
