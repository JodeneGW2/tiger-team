export type CooldownKind = "bres" | "def" | "heal" | "util" | "cd";

export const RAID_COOLDOWNS = {
  "Rebirth": "bres",
  "Innervate": "util",
  "Mana Tide Totem": "util",
  "Bloodlust": "cd",
  "Heroism": "cd",
  "Power Infusion": "util",
  "Pain Suppression": "heal",
  "Guardian Spirit": "heal",
  "Divine Intervention": "util",
  "Lay on Hands": "heal",
  "Divine Hymn": "heal",
  "Hymn of Hope": "util",
  "Tranquility": "heal",
  "Shield Wall": "def",
  "Last Stand": "def",
  "Challenging Shout": "def",
  "Challenging Roar": "def",
} as const satisfies Readonly<Record<string, CooldownKind>>;

const BY_LOWER = new Map<string, { readonly name: string; readonly kind: CooldownKind }>(Object.entries(RAID_COOLDOWNS).map(([name, kind]) => [name.toLowerCase(), { name, kind }]));

export function cooldownOf(name: string): { readonly name: string; readonly kind: CooldownKind } | null {
  const trimmed = name.trim();

  return BY_LOWER.get(trimmed.toLowerCase()) ?? (trimmed.startsWith("Soulstone") ? { name: trimmed, kind: "bres" } : null);
}
