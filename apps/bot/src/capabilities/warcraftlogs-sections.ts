export const SECTIONS = ["deaths", "damage_done", "healing", "damage_taken", "buffs", "consumables", "interrupts", "dispels", "parses"] as const;

export type Section = typeof SECTIONS[number];
