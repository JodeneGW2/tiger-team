import { createHash } from "node:crypto";
import * as Schema from "effect/Schema";
import { bitset, connectAsBot, decodeMember, overwriteSchema, snowflake, table } from "./discord-script.ts";
import { PROD_VARS } from "../prod-vars.ts";

const roleSchema = Schema.Struct({ id: snowflake, name: Schema.String, permissions: bitset, tags: Schema.optional(Schema.Struct({ bot_id: Schema.optional(snowflake) })) });

const channelSchema = Schema.Struct({ id: snowflake, name: Schema.String, type: Schema.Finite, parent_id: Schema.NullOr(snowflake), guild_id: Schema.optional(snowflake), permission_overwrites: Schema.Array(overwriteSchema) });

const decodeRoles = Schema.decodeUnknownSync(Schema.Array(roleSchema));

const decodeChannels = Schema.decodeUnknownSync(Schema.Array(channelSchema));

const decodeChannel = Schema.decodeUnknownSync(channelSchema);

const decodeRankRoleIds = Schema.decodeUnknownSync(Schema.Record(Schema.String, snowflake));

const bits = {
  view: 1n << 10n, send: 1n << 11n, history: 1n << 16n,
  reactions: 1n << 6n, embeds: 1n << 14n, attachments: 1n << 15n,
  connect: 1n << 20n, speak: 1n << 21n, privateThreads: 1n << 36n,
  manageRoles: 1n << 28n, manageChannels: 1n << 4n, administrator: 1n << 3n,
} as const;

const managed = bits.view | bits.send | bits.history | bits.reactions | bits.embeds | bits.attachments;

const guildId = PROD_VARS.DISCORD_GUILD_ID;

type Channel = typeof channelSchema.Type;

type Role = typeof roleSchema.Type;

interface OverwriteBits {
  readonly allow: string;
  readonly deny: string;
}

export interface OverwritePlanRow {
  readonly channel: { readonly id: string; readonly name: string };
  readonly role: { readonly id: string; readonly name: string };
  readonly before: OverwriteBits;
  readonly after: OverwriteBits;
  readonly manageRoles: boolean;
  readonly manageChannels: boolean;
  readonly explicitManagePermissions: boolean;
  readonly action: "apply" | "unchanged" | "by hand";
  readonly reason: string;
}

interface Snapshot {
  readonly roles: readonly Role[];
  readonly channels: readonly Channel[];
  readonly bot: { readonly id: string; readonly roles: readonly string[] };
}

function permissions(snapshot: Snapshot, channel?: Channel): bigint {
  const held = new Set([guildId, ...snapshot.bot.roles]);
  let value = snapshot.roles.reduce((sum, role) => held.has(role.id) ? sum | BigInt(role.permissions) : sum, 0n);

  if ((value & bits.administrator) !== 0n) return ~0n;

  if (channel === undefined) return value;
  const everyone = channel.permission_overwrites.find(item => item.type === 0 && item.id === guildId);

  if (everyone !== undefined) value = (value & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let allow = 0n;
  let deny = 0n;

  for (const item of channel.permission_overwrites) {
    if (item.type === 0 && item.id !== guildId && held.has(item.id)) {
      allow |= BigInt(item.allow);
      deny |= BigInt(item.deny);
    }
  }

  value = (value & ~deny) | allow;
  const member = channel.permission_overwrites.find(item => item.type === 1 && item.id === snapshot.bot.id);

  if (member !== undefined) value = (value & ~BigInt(member.deny)) | BigInt(member.allow);

  return (value & bits.view) === 0n ? 0n : value;
}

function hasExplicitManagement(snapshot: Snapshot, channel: Channel): boolean {
  return channel.permission_overwrites.some(item =>
    ((item.type === 0 && [guildId, ...snapshot.bot.roles].includes(item.id)) || (item.type === 1 && item.id === snapshot.bot.id))
    && (BigInt(item.allow) & bits.manageRoles) !== 0n);
}

async function readSnapshot(transport: typeof fetch) {
  const applicationId = PROD_VARS.DISCORD_APPLICATION_ID;

  const api = await connectAsBot<OverwriteBits & { readonly type: 0 }, "PUT">(
    { guildId, applicationId }, transport, "Use the Tiger Team bot service.",
  );

  const roles = decodeRoles(await (await api(`/guilds/${guildId}/roles`)).json());
  const channels = decodeChannels(await (await api(`/guilds/${guildId}/channels`)).json());
  const member = decodeMember(await (await api(`/guilds/${guildId}/members/${applicationId}`)).json());

  return { api, roles, channels, bot: { id: applicationId, roles: member.roles } };
}

export async function checkDiscordOverwrites(transport: typeof fetch): Promise<readonly OverwritePlanRow[]> {
  const snapshot = await readSnapshot(transport);
  const memberId = decodeRankRoleIds(JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS))["member"];
  const member = snapshot.roles.find(role => role.id === memberId && role.name === "Member");
  const botRole = snapshot.roles.find(role => role.tags?.bot_id === snapshot.bot.id && snapshot.bot.roles.includes(role.id));
  const jockie = snapshot.roles.filter(role => role.name === "Jockie Music" && role.tags?.bot_id !== undefined);
  const everyone = snapshot.roles.find(role => role.id === guildId);

  if (member === undefined || botRole === undefined || everyone === undefined || jockie.length !== 1 || jockie[0] === undefined) throw new Error("A required role is missing or ambiguous");

  const targets = [
    { id: PROD_VARS.DISCORD_RAID_CHANNEL_ID, name: "raid", type: 0, role: member, remove: managed, allow: 0n, deny: 0n },
    { id: PROD_VARS.DISCORD_PREP_CHANNEL_ID, name: "prep", type: 0, role: member, remove: managed, allow: 0n, deny: 0n },
    { id: "1549179524544077964", name: "Raid Voice", type: 2, role: member, remove: managed, allow: 0n, deny: 0n },
    { id: PROD_VARS.DISCORD_PATCHBOT_CHANNEL_ID, name: "patchbot", type: 0, role: jockie[0], remove: bits.view, allow: 0n, deny: bits.view },
    { id: "1549180102372237342", name: "Officer Voice", type: 2, role: jockie[0], remove: bits.view | bits.connect | bits.speak, allow: bits.view | bits.connect | bits.speak, deny: 0n },
    { id: PROD_VARS.DISCORD_APPLY_CHANNEL_ID, name: "welcome", type: 0, role: everyone, remove: bits.privateThreads, allow: 0n, deny: bits.privateThreads },
    { id: PROD_VARS.DISCORD_APPLY_CHANNEL_ID, name: "welcome", type: 0, role: botRole, remove: bits.privateThreads, allow: bits.privateThreads, deny: 0n },
  ];

  return targets.map((target): OverwritePlanRow => {
    const channel = snapshot.channels.find(item => item.id === target.id);

    if (channel === undefined) return {
      channel: { id: target.id, name: target.name }, role: { id: target.role.id, name: target.role.name },
      before: { allow: "unavailable", deny: "unavailable" }, after: { allow: "unavailable", deny: "unavailable" },
      manageRoles: false, manageChannels: false, explicitManagePermissions: false,
      action: "by hand", reason: "channel is unavailable to the bot",
    };

    if (channel.name !== target.name || channel.type !== target.type) throw new Error("A required channel changed");
    const held = channel.permission_overwrites.find(item => item.type === 0 && item.id === target.role.id);
    const before = { allow: held?.allow ?? "0", deny: held?.deny ?? "0" };
    const after = { allow: String((BigInt(before.allow) & ~target.remove) | target.allow), deny: String((BigInt(before.deny) & ~target.remove) | target.deny) };
    const effective = permissions(snapshot, channel);
    const manageRoles = (effective & bits.manageRoles) !== 0n;
    const manageChannels = (effective & bits.manageChannels) !== 0n;
    const explicitManagePermissions = hasExplicitManagement(snapshot, channel);
    const parent = snapshot.channels.find(item => item.id === channel.parent_id);
    const available = permissions(snapshot) | (parent === undefined ? 0n : permissions(snapshot, parent));
    const changed = (BigInt(before.allow) ^ BigInt(after.allow)) | (BigInt(before.deny) ^ BigInt(after.deny));
    const canManage = manageRoles && (manageChannels || explicitManagePermissions);
    const canChangeBits = explicitManagePermissions || (changed & ~available) === 0n;
    const unchanged = before.allow === after.allow && before.deny === after.deny;
    const action = !canManage || !canChangeBits ? "by hand" : unchanged ? "unchanged" : "apply";

    return { channel: { id: channel.id, name: channel.name }, role: { id: target.role.id, name: target.role.name },
      before, after, manageRoles, manageChannels, explicitManagePermissions, action,
      reason: !canManage ? "missing channel management" : !canChangeBits ? "bot lacks changed permission bits" : "" };
  });
}

export function overwritePlanHash(plan: readonly OverwritePlanRow[]): string {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}

const cell = (value: string) => value.replaceAll("|", "&#124;").replace(/[\r\n]/gu, " ");

function bitText(value: OverwriteBits): string {
  return `allow ${value.allow}; deny ${value.deny}`;
}

export function formatOverwritePlan(plan: readonly OverwritePlanRow[]): string {
  const yes = (value: boolean) => value ? "yes" : "no";

  return table(cell, ["Channel", "Role", "Bits before", "Bits after", "Bot channel permissions", "Action"], plan.map(row => [
    row.channel.name, row.role.name, bitText(row.before), bitText(row.after),
    `Manage Roles: ${yes(row.manageRoles)}; Manage Channels: ${yes(row.manageChannels)}; explicit Manage Permissions: ${yes(row.explicitManagePermissions)}`,
    row.reason === "" ? row.action : `${row.action}: ${row.reason}`,
  ]));
}

export async function runDiscordOverwrites(mode: "check" | "apply", transport: typeof fetch, report: (text: string) => void, expectedPlan?: string): Promise<void> {
  const plan = await checkDiscordOverwrites(transport);
  const hash = overwritePlanHash(plan);
  report(formatOverwritePlan(plan));
  report(`Plan hash: ${hash}`);

  if (mode === "check") return;

  if (expectedPlan !== hash) throw new Error("The reviewed plan is missing or changed. Run check again.");
  const refreshed = await checkDiscordOverwrites(transport);

  if (overwritePlanHash(refreshed) !== hash) throw new Error("The plan changed before apply. Run check again.");

  for (const row of plan) {
    if (row.action !== "apply") continue;
    const snapshot = await readSnapshot(transport);
    const current = decodeChannel(await (await snapshot.api(`/channels/${row.channel.id}`)).json());
    const held = current.permission_overwrites.find(item => item.type === 0 && item.id === row.role.id);
    const before = { allow: held?.allow ?? "0", deny: held?.deny ?? "0" };

    if (current.id !== row.channel.id || current.name !== row.channel.name || current.guild_id !== guildId || before.allow !== row.before.allow || before.deny !== row.before.deny) throw new Error("An overwrite changed before its PUT. Run check again.");
    const effective = permissions(snapshot, current);
    const explicit = hasExplicitManagement(snapshot, current);

    if ((effective & bits.manageRoles) === 0n || ((effective & bits.manageChannels) === 0n && !explicit)) {
      report(`${row.channel.name} / ${row.role.name}: by hand. Channel management changed; no PUT attempted.`);
      throw new Error("Channel management changed. Run check again.");
    }

    const parent = snapshot.channels.find(item => item.id === current.parent_id);
    const available = permissions(snapshot) | (parent === undefined ? 0n : permissions(snapshot, parent));
    const changed = (BigInt(before.allow) ^ BigInt(row.after.allow)) | (BigInt(before.deny) ^ BigInt(row.after.deny));

    if (!explicit && (changed & ~available) !== 0n) {
      report(`${row.channel.name} / ${row.role.name}: by hand. Held permission bits changed; no PUT attempted.`);
      throw new Error("Held permission bits changed. Run check again.");
    }

    report(`PUT /channels/${row.channel.id}/permissions/${row.role.id}: ${JSON.stringify({ type: 0, ...row.after })}`);
    await snapshot.api(`/channels/${row.channel.id}/permissions/${row.role.id}`, "PUT", { type: 0, ...row.after });
  }

  const readBack = await checkDiscordOverwrites(transport);
  report(table(cell, ["Channel", "Role", "Bits read back", "Result"], readBack.map((row, index) => {
    const planned = plan[index];

    if (planned === undefined || planned.channel.id !== row.channel.id || planned.role.id !== row.role.id) throw new Error("Read-back targets changed");
    const matches = row.before.allow === planned.after.allow && row.before.deny === planned.after.deny;

    return [row.channel.name, row.role.name, bitText(row.before), planned.action === "by hand" ? "by hand" : matches ? "verified" : "mismatch"];
  })));

  if (readBack.some((row, index) => plan[index]?.action !== "by hand" && (row.before.allow !== plan[index]?.after.allow || row.before.deny !== plan[index]?.after.deny))) throw new Error("An applied overwrite did not match the plan");
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const check = args.length === 0 || (args.length === 1 && args[0] === "--check");
    const apply = args.length === 3 && args[0] === "--apply" && args[1] === "--expect-plan" && /^[a-f0-9]{64}$/u.test(args[2] ?? "");

    if (!check && !apply) throw new Error("Use --check or --apply --expect-plan HASH");
    await runDiscordOverwrites(apply ? "apply" : "check", fetch, console.log, args[2]);
  } catch {
    console.error("The overwrite check or apply failed. Check Agent Vault access and run check again.");
    process.exitCode = 1;
  }
}
