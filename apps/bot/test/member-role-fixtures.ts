import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { RAID_ROLES } from "../src/member-roles.ts";

export const CLASS_IDS = Object.fromEntries(CHARACTER_CLASSES.map((code, index) => [code, `81000000000000000${index}`]));

export const RAID_IDS = Object.fromEntries(RAID_ROLES.map((code, index) => [code, `82000000000000000${index}`]));

export const MEMBER_ROLE_SETTINGS = { DISCORD_CLASS_ROLE_IDS: JSON.stringify(CLASS_IDS), DISCORD_RAID_ROLE_IDS: JSON.stringify(RAID_IDS), DISCORD_GUILD_ID: "1549162082384224337" };
