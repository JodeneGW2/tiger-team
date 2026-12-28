import * as Schema from "effect/Schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { CHARACTER_CLASSES } from "@tiger/core/character-classes";

export const RAID_ROLES = ["tank", "healer", "melee", "ranged"] as const;

export const MEMBER_ROLE_NAMES = new Map<string, string>([
  ...CHARACTER_CLASSES.map(code => [code, code.charAt(0).toUpperCase() + code.slice(1)] as const),
  ["tank", "Tank"], ["healer", "Healer"], ["melee", "Melee DPS"], ["ranged", "Ranged DPS"],
]);

export const decodeRoleMap = Schema.decodeUnknownSync(Schema.Record(Schema.String, Snowflake));

export interface MemberRoleConfig {
  readonly classes: Readonly<Record<string, string>>;
  readonly raids: Readonly<Record<string, string>>;
  readonly ids: readonly string[];
  readonly key: string;
}

export interface MemberRoleSettings {
  readonly DISCORD_CLASS_ROLE_IDS?: string;
  readonly DISCORD_RAID_ROLE_IDS?: string;
  readonly DISCORD_RANK_ROLE_IDS?: string;
  readonly DISCORD_DUTY_ROLE_IDS?: string;
  readonly DISCORD_CREW_ROLE_IDS?: string | undefined;
  readonly DISCORD_TRIAL_ROLE_ID?: string;
  readonly DISCORD_RAIDER_ROLE_ID?: string;
  readonly DISCORD_GUILD_ID: string;
}

function crewRoleIds(value: string | undefined): string[] {
  try {
    return Object.values(decodeRoleMap(JSON.parse(value || "{}")));
  } catch {
    return [];
  }
}

export function memberRoleConfig(settings: MemberRoleSettings): MemberRoleConfig | null {
  try {
    const classes = decodeRoleMap(JSON.parse(settings.DISCORD_CLASS_ROLE_IDS ?? "null"));
    const raids = decodeRoleMap(JSON.parse(settings.DISCORD_RAID_ROLE_IDS ?? "null"));
    const ids = [...Object.values(classes), ...Object.values(raids)];

    const protectedIds = new Set([
      settings.DISCORD_GUILD_ID, settings.DISCORD_TRIAL_ROLE_ID, settings.DISCORD_RAIDER_ROLE_ID,
      ...Object.values(decodeRoleMap(JSON.parse(settings.DISCORD_RANK_ROLE_IDS ?? "{}"))),
      ...Object.values(decodeRoleMap(JSON.parse(settings.DISCORD_DUTY_ROLE_IDS ?? "{}"))),
      ...crewRoleIds(settings.DISCORD_CREW_ROLE_IDS),
    ]);

    if (Object.keys(classes).length !== CHARACTER_CLASSES.length || Object.keys(raids).length !== RAID_ROLES.length) return null;

    if (CHARACTER_CLASSES.some(code => classes[code] === undefined) || RAID_ROLES.some(code => raids[code] === undefined)) return null;

    if (new Set(ids).size !== ids.length || ids.some(value => protectedIds.has(value))) return null;

    return { classes, raids, ids, key: JSON.stringify([classes, raids]) };
  } catch {
    return null;
  }
}
