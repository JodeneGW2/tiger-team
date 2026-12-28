import { CHARACTER_CLASSES } from "@tiger/core/character-classes";

export function classIconPath(className: string): string | null {
  const code = className.trim().toLowerCase();

  return CHARACTER_CLASSES.some(value => value === code) ? `/images/classes/${code}.webp` : null;
}

export function armoryUrl(firstName: string, lastName: string): string {
  return `https://worldofwarcraft.blizzard.com/en-us/forever/us/armory/character/${encodeURIComponent(`${firstName}-${lastName}`.toLowerCase())}`;
}
