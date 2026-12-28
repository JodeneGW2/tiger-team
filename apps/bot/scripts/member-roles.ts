import { fileURLToPath } from "node:url";
import * as Schema from "effect/Schema";
import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { MEMBER_ROLE_NAMES, RAID_ROLES } from "../src/member-roles.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { connectAsBot, iconImage, snowflake } from "./discord-script.ts";

const roleSchema = Schema.Struct({ id: snowflake, name: Schema.String, position: Schema.Finite, permissions: Schema.String.check(Schema.isPattern(/^\d+$/u)), managed: Schema.Boolean, icon: Schema.optional(Schema.NullOr(Schema.String)) });

const emojiSchema = Schema.Struct({ id: snowflake, name: Schema.NullOr(Schema.String), animated: Schema.optional(Schema.Boolean), available: Schema.optional(Schema.Boolean) });

const decodeRole = Schema.decodeUnknownSync(roleSchema);

const decodeRoles = Schema.decodeUnknownSync(Schema.Array(roleSchema));

const decodeEmoji = Schema.decodeUnknownSync(emojiSchema);

const decodeEmojiList = Schema.decodeUnknownSync(Schema.Array(emojiSchema));

const decodeMember = Schema.decodeUnknownSync(Schema.Struct({ roles: Schema.Array(snowflake) }));

const decodeGuildInfo = Schema.decodeUnknownSync(Schema.Struct({ premium_tier: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(3)), features: Schema.Array(Schema.String) }));

const MANAGE_ROLES = 1n << 28n;

const CREATE_EXPRESSIONS = 1n << 43n;

const MANAGE_EXPRESSIONS = 1n << 30n;

const ADMINISTRATOR = 1n << 3n;

export interface SetupOptions {
  readonly guildId: string;
  readonly applicationId: string;
  readonly mode: "check" | "apply";
  readonly iconDirectory: string;
  readonly iconsForce?: boolean;
}

export interface SetupReport {
  readonly changes: readonly string[];
  readonly missingIcons: readonly string[];
  readonly classes: Readonly<Record<string, string>>;
  readonly raids: Readonly<Record<string, string>>;
  readonly emoji: Readonly<Record<string, string>>;
  readonly roleIcons: readonly string[];
  readonly canUseRoleIcons: boolean;
  readonly canManageRoles: boolean;
  readonly canCreateExpressions: boolean;
}

export async function setupMemberRoles(options: SetupOptions, transport: typeof fetch): Promise<SetupReport> {
  const request = await connectAsBot<{ readonly name?: string; readonly permissions?: string; readonly mentionable?: boolean; readonly hoist?: boolean; readonly image?: string; readonly icon?: string | null }, "PATCH" | "POST" | "DELETE">(options, transport);
  const guild = `/guilds/${options.guildId}`;
  const roles = decodeRoles(await (await request(`${guild}/roles`, "GET")).json());
  const member = decodeMember(await (await request(`${guild}/members/${options.applicationId}`, "GET")).json());
  const held = new Set([options.guildId, ...member.roles]);
  let permissions = 0n;
  let top = 0;

  for (const role of roles) {
    if (!held.has(role.id)) continue;
    permissions |= BigInt(role.permissions);
    top = Math.max(top, role.position);
  }

  const canManageRoles = (permissions & (MANAGE_ROLES | ADMINISTRATOR)) !== 0n;
  const canCreateExpressions = (permissions & (CREATE_EXPRESSIONS | ADMINISTRATOR)) !== 0n;
  const canManageExpressions = (permissions & (MANAGE_EXPRESSIONS | ADMINISTRATOR)) !== 0n;

  if (!canManageRoles) throw new Error("Give the bot Manage Roles in Discord.");

  if (top <= 1) throw new Error("Move the bot role above all class and raid-role roles in Discord.");
  const emoji = decodeEmojiList(await (await request(`${guild}/emojis`, "GET")).json());
  const images = new Map<string, string>();
  const missingIcons: string[] = [];
  const codes = [...CHARACTER_CLASSES, ...RAID_ROLES];

  for (const code of codes) {
    const image = await iconImage(options.iconDirectory, code);

    if (image === null) missingIcons.push(`${code}.png`);
    else images.set(code, image);
  }

  for (const code of codes) {
    const matches = roles.filter(role => role.name === MEMBER_ROLE_NAMES.get(code));

    if (matches.length > 1) throw new Error(`More than one role is named ${MEMBER_ROLE_NAMES.get(code)}. Keep one class or raid-role role.`);
    const role = matches[0];

    if (role !== undefined && (role.managed || role.permissions !== "0" || role.position >= top)) throw new Error(`Role ${role.name} must have no permissions and must be below the bot role.`);
    const name = `tt_${code}`;
    const matchingEmoji = emoji.filter(entry => entry.name === name);

    if (matchingEmoji.length > 1 || matchingEmoji.some(entry => entry.animated === true || entry.available === false)) throw new Error(`Check server emoji ${name} in Discord.`);
  }

  const staticEmoji = emoji.filter(entry => entry.animated !== true).length;
  const guildInfo = decodeGuildInfo(await (await request(guild, "GET")).json());
  const canUseRoleIcons = guildInfo.features.includes("ROLE_ICONS");
  const slots = [50, 100, 150, 250][guildInfo.premium_tier] ?? 50;
  const limit = guildInfo.features.includes("MORE_EMOJI") ? Math.max(200, slots) : slots;
  const hasEmoji = (code: string) => emoji.some(entry => entry.name === `tt_${code}`);
  const neededEmoji = codes.filter(code => images.has(code) && !hasEmoji(code)).length;
  const replacedEmoji = options.iconsForce === true ? CHARACTER_CLASSES.filter(code => images.has(code) && hasEmoji(code)).length : 0;

  if (options.mode === "apply" && neededEmoji + replacedEmoji > 0 && !canCreateExpressions) throw new Error("Give the bot Create Expressions in Discord before it uploads emoji.");

  if (options.mode === "apply" && replacedEmoji > 0 && !canManageExpressions) throw new Error("Give the bot Manage Expressions in Discord before it replaces emoji.");

  if (staticEmoji + neededEmoji > limit) throw new Error("There are not enough static server emoji slots.");
  const classes: Record<string, string> = {};
  const raids: Record<string, string> = {};
  const emojiIds: Record<string, string> = {};
  const changes: string[] = [];
  const roleIcons: string[] = [];

  for (const code of codes) {
    const name = MEMBER_ROLE_NAMES.get(code);

    if (name === undefined) throw new Error("A member role name is missing.");
    let role = roles.find(entry => entry.name === name);
    const image = images.get(code);
    const isClass = CHARACTER_CLASSES.some(value => value === code);

    if (role === undefined) {
      changes.push(`Create role: ${name}`);

      if (options.mode === "apply") {
        role = decodeRole(await (await request(`${guild}/roles`, "POST", { name, permissions: "0", mentionable: false, hoist: false })).json());

        if (role.position >= top) throw new Error(`Move the bot role above ${name}, then run this script again.`);
      }
    }

    if (role !== undefined) {
      if (isClass && canUseRoleIcons && image !== undefined && ((role.icon ?? null) === null || options.iconsForce === true)) {
        changes.push(`Upload role icon: ${name}`);

        if (options.mode === "apply") role = decodeRole(await (await request(`${guild}/roles/${role.id}`, "PATCH", { icon: image })).json());
      }

      if (isClass) {
        classes[code] = role.id;

        if ((role.icon ?? null) !== null) roleIcons.push(code);
      }
      else raids[code] = role.id;
    }

    const emojiName = `tt_${code}`;
    let icon = emoji.find(entry => entry.name === emojiName);

    if (icon !== undefined && image !== undefined && isClass && options.iconsForce === true) {
      changes.push(`Replace emoji: ${emojiName}`);

      if (options.mode === "apply") await request(`${guild}/emojis/${icon.id}`, "DELETE");
      icon = undefined;
    }

    if (icon === undefined && image !== undefined) {
      changes.push(`Upload emoji: ${emojiName}`);

      if (options.mode === "apply") icon = decodeEmoji(await (await request(`${guild}/emojis`, "POST", { name: emojiName, image })).json());
    }

    if (icon !== undefined) emojiIds[code] = icon.id;
  }

  return { changes, missingIcons, classes, raids, emoji: emojiIds, roleIcons, canUseRoleIcons, canManageRoles, canCreateExpressions };
}

if (import.meta.main) {
  try {
    const report = await setupMemberRoles({ guildId: PROD_VARS.DISCORD_GUILD_ID, applicationId: PROD_VARS.DISCORD_APPLICATION_ID,
      mode: process.argv.includes("--apply") ? "apply" : "check", iconsForce: process.argv.includes("--icons-force"), iconDirectory: fileURLToPath(new URL("../assets/member-icons/", import.meta.url)) }, fetch);

    console.log(JSON.stringify(report, null, 2));
    console.log(`DISCORD_CLASS_ROLE_IDS=${JSON.stringify(report.classes)}`);
    console.log(`DISCORD_RAID_ROLE_IDS=${JSON.stringify(report.raids)}`);
  } catch {
    console.error("The member role check failed.");
    process.exitCode = 1;
  }
}
