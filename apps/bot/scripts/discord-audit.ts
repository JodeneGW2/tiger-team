import * as Schema from "effect/Schema";
import { bitset, connectAsBot, decodeMember, overwriteSchema, snowflake, table } from "./discord-script.ts";
import { channelPermissions } from "../src/discord-permissions.ts";

import { PROD_VARS } from "../prod-vars.ts";

const roleSchema = Schema.Struct({ id: snowflake, name: Schema.String, position: Schema.Finite, permissions: bitset, hoist: Schema.Boolean, mentionable: Schema.Boolean, color: Schema.Finite, icon: Schema.optional(Schema.NullOr(Schema.String)), unicode_emoji: Schema.optional(Schema.NullOr(Schema.String)), tags: Schema.optional(Schema.Struct({ bot_id: Schema.optional(snowflake) })) });

const channelSchema = Schema.Struct({ id: snowflake, name: Schema.String, type: Schema.Finite, position: Schema.Finite, parent_id: Schema.NullOr(snowflake), topic: Schema.optional(Schema.NullOr(Schema.String)), permission_overwrites: Schema.Array(overwriteSchema) });

const decodeRoles = Schema.decodeUnknownSync(Schema.Array(roleSchema));

const decodeChannels = Schema.decodeUnknownSync(Schema.Array(channelSchema));

type Role = typeof roleSchema.Type;

type Channel = typeof channelSchema.Type;

const bits = { view: 1n << 10n, send: 1n << 11n, history: 1n << 16n, reactions: 1n << 6n, embeds: 1n << 14n, attachments: 1n << 15n } as const;

const administrator = 1n << 3n;

const sendThreads = 1n << 38n;

const privateThreads = 1n << 36n;

function cell(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("|", "&#124;").replace(/\r?\n/gu, "<br>");
}

function decision(permissions: bigint, bit: bigint): string {
  return (permissions & bit) !== 0n ? "allow" : "deny";
}

function overwriteKey(channel: Channel): string {
  return channel.permission_overwrites.map(entry => `${entry.type}:${entry.id}:${entry.allow}:${entry.deny}`).sort().join(";");
}

function typeName(type: number): string {
  const names = new Map([[0, "text"], [2, "voice"], [4, "category"], [5, "announcement"], [13, "stage"], [14, "directory"], [15, "forum"], [16, "media"]]);

  return `${names.get(type) ?? "other"} (${type})`;
}

export type AuditTransport = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export async function auditDiscord(transport: AuditTransport): Promise<string> {
  const guildId = PROD_VARS.DISCORD_GUILD_ID;

  const applicationId = PROD_VARS.DISCORD_APPLICATION_ID;
  const request = await connectAsBot({ guildId, applicationId }, transport);
  const get = async (path: string) => (await request(path)).json();
  const roles = decodeRoles(await get(`/guilds/${guildId}/roles`)).toSorted((a, b) => b.position - a.position || a.id.localeCompare(b.id));
  const channels = decodeChannels(await get(`/guilds/${guildId}/channels`));
  const botMember = decodeMember(await get(`/guilds/${guildId}/members/${applicationId}`));
  const botRole = roles.find(role => role.tags?.bot_id === applicationId);
  const jockieRole = roles.find(role => role.name === "Jockie Music" && role.tags?.bot_id !== undefined);

  if (botRole === undefined || jockieRole?.tags?.bot_id === undefined) throw new Error("A required bot role is missing.");
  const jockieId = jockieRole.tags.bot_id;
  const jockieMember = decodeMember(await get(`/guilds/${guildId}/members/${jockieId}`));

  const profiles = ["@everyone", "Trial", "Member", "Raider", "Officer", botRole.name, "Server Booster"].map(name => {
    const matches = roles.filter(role => role.name === name);

    if (matches.length !== 1 || matches[0] === undefined) throw new Error(`Role ${name} is missing or is not unique.`);

    return matches[0];
  });

  const byId = new Map(channels.map(channel => [channel.id, channel]));
  const categories = channels.filter(channel => channel.type === 4).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const sorted: Channel[] = [];
  const children = (parentId: string | null) => channels.filter(channel => channel.type !== 4 && channel.parent_id === parentId).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

  sorted.push(...children(null));

  for (const category of categories) sorted.push(category, ...children(category.id));

  if (sorted.length !== channels.length) throw new Error("A channel has an unknown parent category.");
  const rolePermissions = (channel: Channel, role: Role) => channelPermissions(guildId, roles, channel, [role.id]);
  const botPermissions = (channel: Channel) => channelPermissions(guildId, roles, channel, botMember.roles, applicationId);
  const jockiePermissions = (channel: Channel) => channelPermissions(guildId, roles, channel, jockieMember.roles, jockieId);
  const triple = (permissions: bigint) => [bits.view, bits.send, bits.history].map(bit => decision(permissions, bit)).join(" / ");

  const sections = ["# Discord permission audit", "", `Guild: ${guildId}. Read at ${new Date().toISOString()}. Check only; all Discord requests use GET.`, "",
    "## Method", "",
    "Each role column means @everyone plus that role only. The bot role column uses that role only; the bot checks also use all roles on its actual member and its member overwrite. Human member combinations, timeouts, and private thread membership are not inspected. The server owner bypasses these checks.", "",
    "Channel overwrites are authoritative. A synced channel has the same overwrites as its category; an unsynced channel uses its own list. Category and child overwrites are not stacked. Administrator bypasses overwrites. Role allows win over role denies; member overwrites apply last. Hidden channels show deny for all three actions. Categories show permission bits, not sidebar visibility; a category can appear when a child is visible. Voice rows describe text chat permissions, not Connect or Speak. See [Discord permissions](https://docs.discord.com/developers/topics/permissions).", "",
    "## Roles", "",
    "These are the six guild permission bits managed by the admin flow, before @everyone and channel overwrites. Administrator grants all six even when the stored bits are off.", "",
    table(cell, ["Role", "ID", "Position", "Hoist", "Mentionable", "Color", "Icon", "View", "Send", "History", "Reactions", "Embeds", "Attachments", "Administrator"], roles.map(role => [role.name, role.id, String(role.position), role.hoist ? "yes" : "no", role.mentionable ? "yes" : "no", `#${role.color.toString(16).padStart(6, "0")}`, role.icon || role.unicode_emoji ? "yes" : "no", ...Object.values(bits).map(bit => decision(BigInt(role.permissions), bit)), decision(BigInt(role.permissions), administrator)])), "",
    "## Categories and channels", "", "Permission cells use View Channel / Send Messages / Read Message History, in that order. Positions are the values returned by Discord.", "",
    table(cell, ["Channel", "ID", "Category", "Type", "Position", "Topic", "Category sync", ...profiles.map(role => role.name)], sorted.map(channel => {
      const parent = channel.parent_id === null ? undefined : byId.get(channel.parent_id);

      return [channel.name, channel.id, parent?.name ?? "none", typeName(channel.type), String(channel.position), channel.topic || "none", parent === undefined ? "none" : overwriteKey(channel) === overwriteKey(parent) ? "yes" : "no", ...profiles.map(role => triple(rolePermissions(channel, role)))];
    })), "",
    "## Bot member checks", "", `Tiger Team roles: ${botMember.roles.map(id => roles.find(role => role.id === id)?.name ?? id).join(", ")}. Jockie Music roles: ${jockieMember.roles.map(id => roles.find(role => role.id === id)?.name ?? id).join(", ")}.`, "",
    table(cell, ["Channel", "Tiger Team: View / Send / History", "Jockie Music: View / Send / History"], sorted.map(channel => [channel.name, triple(botPermissions(channel)), triple(jockiePermissions(channel))])), "",
    "## Welcome thread permissions", "", "Send Messages in Threads is separate from Send Messages. A private thread also needs membership or Manage Threads. No applicant thread or message content was read.", ""];

  const welcome = channels.find(channel => channel.id === PROD_VARS.DISCORD_APPLY_CHANNEL_ID);

  if (welcome !== undefined) sections.push(table(cell, ["Profile", "View", "Send in channel", "Send in threads", "Create private threads"], [...profiles.map(role => [role.name, rolePermissions(welcome, role)] as const), ["Tiger Team member", botPermissions(welcome)] as const].map(([name, permissions]) => [name, decision(permissions, bits.view), decision(permissions, bits.send), decision(permissions, sendThreads), decision(permissions, privateThreads)])), "");
  sections.push("## Overwrites", "", "Stored decimal bitsets. Role overwrites and member overwrites are listed separately. These include permissions outside the six admin bits.", "",
    table(cell, ["Channel", "Target", "Type", "Allow", "Deny"], sorted.flatMap(channel => channel.permission_overwrites.map(entry => [channel.name, roles.find(role => role.id === entry.id)?.name ?? entry.id, entry.type === 0 ? "role" : "member", entry.allow, entry.deny]))), "", "## Drift", "");
  const drift: string[] = [];
  const humanRanks = roles.filter(role => ["Trial", "Member", "Raider", "Officer", "Reserve", "Founding Member", "GM", "Server Booster", "@everyone"].includes(role.name));
  const raidRanks = new Set(["GM", "Officer", "Raider", "Trial", "Reserve", "Founding Member"]);
  const raidChannelIds = new Set<string>([PROD_VARS.DISCORD_RAID_SIGNUPS_CHANNEL_ID, PROD_VARS.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID]);

  for (const channel of channels) {
    const viewers = humanRanks.filter(role => (rolePermissions(channel, role) & bits.view) !== 0n);

    if (channel.name === "questions" && viewers.length > 0) drift.push(`#questions is meant to be hidden, but these role profiles can view it: ${viewers.map(role => role.name).join(", ")}.`);

    if (channel.name === "welcome") {
      const writers = humanRanks.filter(role => !["GM", "Officer"].includes(role.name) && (rolePermissions(channel, role) & bits.send) !== 0n);

      if (writers.length > 0) drift.push(`#welcome is meant to be read-only outside applicant threads, but these role profiles can send in the channel: ${writers.map(role => role.name).join(", ")}.`);
    }

    if (["raid", "prep", "review"].includes(channel.name) || raidChannelIds.has(channel.id)) {
      const allowed = channel.id === PROD_VARS.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID ? new Set([...raidRanks, "Member"]) : raidRanks;
      const outsiders = viewers.filter(role => !allowed.has(role.name));
      const missing = humanRanks.filter(role => raidRanks.has(role.name) && (rolePermissions(channel, role) & bits.view) === 0n);

      if (outsiders.length > 0) drift.push(`#${channel.name} is meant for raid ranks, but these other role profiles can view it: ${outsiders.map(role => role.name).join(", ")}.`);

      if (missing.length > 0) drift.push(`#${channel.name} is hidden from these raid role profiles: ${missing.map(role => role.name).join(", ")}.`);
    }

    const parent = channel.parent_id === null ? undefined : byId.get(channel.parent_id);

    if (channel.name === "OFFICERS" || parent?.name === "OFFICERS") {
      const outsiders = roles.filter(role => !["GM", "Officer", botRole.name, "@everyone"].includes(role.name) && (rolePermissions(channel, role) & bits.view) !== 0n);

      if (outsiders.length > 0 || viewers.some(role => role.name === "@everyone")) drift.push(`${channel.name} is meant for officers and the GM, with Tiger Team bot access, but other role profiles can view it: ${[...new Set([...outsiders.map(role => role.name), ...viewers.filter(role => role.name === "@everyone").map(role => role.name)])].join(", ")}.`);
    }

    if (channel.type !== 4 && !["music", "Hangout Voice"].includes(channel.name) && (jockiePermissions(channel) & bits.view) !== 0n) drift.push(`Jockie Music can view ${channel.name}; it should see only #music and Hangout Voice.`);
  }

  const maintained = [["welcome", PROD_VARS.DISCORD_APPLY_CHANNEL_ID], ["raid", PROD_VARS.DISCORD_RAID_CHANNEL_ID], ["review", PROD_VARS.DISCORD_REVIEW_CHANNEL_ID], ["applications", PROD_VARS.DISCORD_APPLICATIONS_CHANNEL_ID], ["bot-log", PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID], ["patchbot", PROD_VARS.DISCORD_PATCHBOT_CHANNEL_ID], ["officers", PROD_VARS.DISCORD_OFFICERS_CHANNEL_ID]] as const;

  for (const [name, id] of maintained) {
    const channel = byId.get(id);

    if (channel === undefined) drift.push(`The configured #${name} channel (${id}) was not returned by Discord.`);
    else if ((botPermissions(channel) & (bits.view | bits.send)) !== (bits.view | bits.send)) drift.push(`Tiger Team cannot post in #${name}: View / Send / History = ${triple(botPermissions(channel))}.`);
  }

  for (const name of ["music", "Hangout Voice"]) {
    const channel = channels.find(entry => entry.name === name);

    if (channel === undefined || (jockiePermissions(channel) & bits.view) === 0n) drift.push(`Jockie Music cannot view ${name}.`);
  }

  const announcements = channels.find(channel => channel.name === "announcements");

  if (announcements !== undefined && (botPermissions(announcements) & bits.send) === 0n) drift.push("The bot cannot send in #announcements. The Discord experience guide lists the bot as a publisher there; confirm whether that plan still applies.");

  if (welcome !== undefined && (channelPermissions(guildId, roles, welcome, []) & privateThreads) !== 0n) drift.push("@everyone can create private threads in #welcome. The guide says the bot opens applicant threads; confirm whether members should also create them.");

  sections.push(...(drift.length === 0 ? ["No drift was found against the checked intents."] : drift.map(item => `- ${item}`)), "",
    "These are role rules, not proof of access by a specific person. Duty-role findings matter if a person holds that duty without Officer or GM. Human role combinations and member overwrites were not checked.", "",
    "The channel layout also needs a decision: this audit treats #welcome as read-only, while the live welcome topic invites questions too. Production settings still refer to #applications and #raid-leadership, and current feature rules live in docs/. Confirm the current layout before any channel removal.", "");
  const questions = channels.find(channel => channel.name === "questions");

  if (questions !== undefined && roles.every(role => (rolePermissions(questions, role) & bits.view) === 0n) && (botPermissions(questions) & bits.view) === 0n && (jockiePermissions(questions) & bits.view) === 0n) sections.push("Checks that match the intent: #questions is hidden from every role profile and both bot members. The server owner still has access.", "");

  if (maintained.every(([, id]) => {
    const channel = byId.get(id);

    return channel !== undefined && (botPermissions(channel) & (bits.view | bits.send | bits.history)) === (bits.view | bits.send | bits.history);
  })) sections.push(`Tiger Team can view, send, and read history in these channels. ${maintained.map(([name]) => "#" + name).join(", ")}.`, "");

  return sections.join("\n");
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 2) throw new Error("This script has no apply mode or command options.");
    console.log(await auditDiscord(fetch));
  } catch {
    console.error("The Discord audit failed. Check Agent Vault access and the required bot roles.");
    process.exitCode = 1;
  }
}
