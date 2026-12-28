import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { nonNegativeInt } from "@tiger/core/schema";
import type { AdminPermission } from "./capabilities/admin-contracts.ts";
import { Snowflake } from "./capabilities/discord-id.ts";

export const permissionFlags = {
  create_instant_invite: 0, kick_members: 1, ban_members: 2, administrator: 3, manage_channels: 4,
  manage_guild: 5, add_reactions: 6, view_audit_log: 7, priority_speaker: 8, stream: 9,
  view_channel: 10, send_messages: 11, send_tts_messages: 12, manage_messages: 13, embed_links: 14,
  attach_files: 15, read_message_history: 16, mention_everyone: 17, use_external_emojis: 18,
  view_guild_insights: 19, connect: 20, speak: 21, mute_members: 22, deafen_members: 23,
  move_members: 24, use_vad: 25, change_nickname: 26, manage_nicknames: 27, manage_roles: 28,
  manage_webhooks: 29, manage_guild_expressions: 30, use_application_commands: 31,
  request_to_speak: 32, manage_events: 33, manage_threads: 34, create_public_threads: 35,
  create_private_threads: 36, use_external_stickers: 37, send_messages_in_threads: 38,
  use_embedded_activities: 39, moderate_members: 40, view_creator_monetization_analytics: 41,
  use_soundboard: 42, create_guild_expressions: 43, create_events: 44, use_external_sounds: 45,
  send_voice_messages: 46, set_voice_channel_status: 48, send_polls: 49, use_external_apps: 50,
  pin_messages: 51, bypass_slowmode: 52,
  view: 10, send: 11, history: 16, reactions: 6, embeds: 14, attachments: 15,
} as const satisfies Record<AdminPermission | "administrator", number>;

type PermissionFlag = keyof typeof permissionFlags;

const isPermissionFlag = (value: string): value is PermissionFlag => Object.hasOwn(permissionFlags, value);

const permission = Schema.String.pipe(Schema.refine(isPermissionFlag));

const unique = <T>(values: readonly T[]) => new Set(values).size === values.length;

const flags = Schema.Array(permission).check(Schema.isMaxLength(60), Schema.makeFilter(unique));

const nonEmptyFlags = Schema.Array(permission).check(Schema.isMinLength(1), Schema.isMaxLength(60), Schema.makeFilter(unique));

const name = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(100),
      Schema.makeFilter(value => !/^\d{17,20}$/u.test(value) && !/<[@#]|[\p{Cc}\p{Cf}]/u.test(value), { message: "Use a name, not an ID or mention." }),
    ),
    SchemaTransformation.trim(),
  ),
);

const names = Schema.Array(name).check(Schema.isMaxLength(20), Schema.makeFilter(unique));

const nonEmptyNames = Schema.Array(name).check(Schema.isMinLength(1), Schema.isMaxLength(20), Schema.makeFilter(unique));

const topic = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(Schema.isMaxLength(4096)),
    SchemaTransformation.transform({
      decode: text => text.replace(/[\p{Cc}\p{Cf}`]/gu, " ").replace(/<[@#][!&]?\d+>/gu, "").replace(/@(?:everyone|here)/giu, "").trim(),
      encode: text => text,
    }),
  ),
);

const roleFields = {
  name: Schema.optional(name),
  color: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffff }))),
  hoist: Schema.optional(Schema.Boolean),
  mentionable: Schema.optional(Schema.Boolean),
  add_permissions: Schema.optional(flags),
  remove_permissions: Schema.optional(flags),
};

export const discordAdminOperationSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("channel_permissions"),
    channels: nonEmptyNames,
    roles: names.pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
    members: names.pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
    permissions: nonEmptyFlags,
    mode: Schema.Literals(["allow", "deny", "reset"]),
  }).check(Schema.makeFilter(op => op.roles.length + op.members.length > 0)),
  Schema.Struct({ kind: Schema.Literal("channel_topic"), channel: name, topic }),
  Schema.Struct({ kind: Schema.Literal("channel_rename"), channel: name, name }),
  Schema.Struct({
    kind: Schema.Literal("channel_create"),
    name,
    type: Schema.Literals(["text", "announcement", "voice", "stage", "forum", "category"]),
    parent: Schema.optional(Schema.NullOr(name)),
    private_to_roles: Schema.optional(nonEmptyNames),
  }),
  Schema.Struct({
    kind: Schema.Literal("channel_move"),
    channel: name,
    parent: Schema.optional(Schema.NullOr(name)),
    position: Schema.optional(nonNegativeInt),
  }).check(Schema.makeFilter(op => op.parent !== undefined || op.position !== undefined)),
  Schema.Struct({ kind: Schema.Literal("channel_delete"), channel: name }),
  Schema.Struct({ kind: Schema.Literal("message_pin"), channel: name, message: Snowflake, mode: Schema.Literals(["pin", "unpin"]) }),
  Schema.Struct({ kind: Schema.Literal("role_create"), ...roleFields, name }),
  Schema.Struct({ kind: Schema.Literal("role_update"), role: name, ...roleFields }).check(Schema.makeFilter(op => Object.keys(op).length > 2)),
  Schema.Struct({ kind: Schema.Literal("role_delete"), role: name }),
  Schema.Struct({ kind: Schema.Literal("member_roles"), member: name, role: name, mode: Schema.Literals(["give", "remove"]) }),
  Schema.Struct({ kind: Schema.Literal("member_nickname"), member: name, nickname: Schema.NullOr(Schema.String.check(Schema.isMaxLength(32))) }),
  Schema.Struct({ kind: Schema.Literal("member_timeout"), member: name, minutes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 40320 })) }),
  Schema.Struct({ kind: Schema.Literal("member_kick"), member: name }),
  Schema.Struct({ kind: Schema.Literal("member_ban"), member: name, delete_message_seconds: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 604800 })).pipe(Schema.withDecodingDefault(Effect.succeed(0))) }),
  Schema.Struct({
    kind: Schema.Literal("guild_settings"),
    name: Schema.optional(name),
    description: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(120)))),
    system_channel: Schema.optional(Schema.NullOr(name)),
    afk_channel: Schema.optional(Schema.NullOr(name)),
    verification_level: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
    default_notifications: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  }).check(Schema.makeFilter(op => Object.keys(op).length > 1)),
]);

export type DiscordAdminOperation = typeof discordAdminOperationSchema.Type;

export const accessOperationSchema = Schema.Struct({
  kind: Schema.Literal("channel_access"),
  channels: nonEmptyNames,
  roles: nonEmptyNames,
  level: Schema.Literals(["see", "access", "hide", "reset"]),
});

export type AccessOperation = typeof accessOperationSchema.Type;

export function permissionMask(permissions: readonly PermissionFlag[]): bigint {
  return permissions.reduce((bits, flag) => bits | (1n << BigInt(permissionFlags[flag])), 0n);
}

export function permissionOverwrite(current: { readonly allow: string; readonly deny: string }, op: Pick<Extract<DiscordAdminOperation, { kind: "channel_permissions" }>, "permissions" | "mode">) {
  const bits = permissionMask(op.permissions);
  const allow = BigInt(current.allow);
  const deny = BigInt(current.deny);

  return { type: 0, allow: String(op.mode === "allow" ? allow | bits : allow & ~bits), deny: String(op.mode === "deny" ? deny | bits : deny & ~bits) };
}
