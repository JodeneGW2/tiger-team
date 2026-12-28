import { plainName } from "@tiger/core/name-fold";
import { Hex } from "effect/encoding";

export interface CharacterVersionInput {
  readonly id: number;
  readonly firstName: string;
  readonly lastName: string;
  readonly className: string;
  readonly spec: string;
  readonly role: string;
  readonly isMain: boolean;
}

export const RAIDER_RANKS = ["raider", "founding", "trial", "reserve"] as const;

export const MAX_AWAY_LIST = 8;

export function isRaidRank(rank: string): boolean {
  return RAIDER_RANKS.some(value => value === rank) || rank === "officer" || rank === "gm";
}

export async function characterVersion(character: CharacterVersionInput): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${character.id}|${character.firstName}|${character.lastName}|${character.className}|${character.spec}|${character.role}|${character.isMain ? 1 : 0}`)));

  return Hex.encode(bytes.subarray(0, 5));
}

export function parseCharacterName(value: string): { readonly firstName: string; readonly lastName: string } | null {
  const match = /^(\S+)\s+(\S+)$/u.exec(value.trim());

  return match?.[1] === undefined || match[2] === undefined ? null : { firstName: plainName(match[1]), lastName: plainName(match[2]) };
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();

    return true;
  } catch {
    return false;
  }
}
