import { given } from "./given.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { foldName } from "@tiger/core/name-fold";
import {
  channelAccessContract, channelCreateContract, channelDeleteContract, channelUpdateContract, channelPermissionsSetContract,
  guildSettingsContract, memberBanContract, memberKickContract, memberNicknameContract, memberRolesContract, memberTimeoutContract, pinMessageContract, roleCreateContract,
  roleDeleteContract, roleUpdateContract, undoContract,
  type AdminChangeDone, type AdminChangeRefusal, type AdminPermission, type AdminUndoDone, type AdminUndoRefusal, type CHANNEL_KINDS,
} from "./admin-contracts.ts";
import { implement, type Operation, type Operations, type Stop } from "./contract.ts";

export const AdminRefusalReason = Schema.Literals([
  "missing_channel",
  "missing_category",
  "missing_role",
  "gm_role",
  "category_has_no_messages",
  "pin_state_unchanged",
  "channel_renamed",
  "role_renamed",
  "roster_role",
  "member",
  "pin_channel",
  "message",
]);

export type AdminRefusalReason = typeof AdminRefusalReason.Type;

export class AdminRefusal extends Schema.TaggedError<AdminRefusal>()("AdminRefusal", {
  reason: AdminRefusalReason,
  message: Schema.String,
}) {}

export interface AdminChannel {
  readonly id: string;
  readonly name: string;
  readonly type: number;
}

export interface AdminRole {
  readonly id: string;
  readonly name: string;
}

export interface AdminServer {
  readonly channels: readonly AdminChannel[];
  readonly roles: readonly AdminRole[];
}

export interface AdminTarget {
  readonly id: string;
  readonly name: string;
}

type Mode = "allow" | "deny" | "reset";

type ChannelKind = (typeof CHANNEL_KINDS)[number];

export type AdminOp =
  | { readonly kind: "channel_create"; readonly name: string; readonly type: ChannelKind; readonly parent?: string | null }
  | { readonly kind: "channel_permissions"; readonly channels: string[]; readonly roles: string[]; readonly members: string[]; readonly permissions: AdminPermission[]; readonly mode: Mode }
  | { readonly kind: "channel_access"; readonly channels: string[]; readonly roles: string[]; readonly level: "see" | "hide" | "reset" }
  | { readonly kind: "channel_rename"; readonly channel: string; readonly name: string }
  | { readonly kind: "channel_move"; readonly channel: string; readonly parent?: string | null; readonly position?: number }
  | { readonly kind: "channel_topic"; readonly channel: string; readonly topic: string }
  | { readonly kind: "channel_delete"; readonly channel: string }
  | { readonly kind: "message_pin"; readonly channel: string; readonly message: string; readonly mode: "pin" | "unpin" }
  | { readonly kind: "role_create"; readonly name: string; readonly color?: number; readonly hoist?: boolean; readonly mentionable?: boolean; readonly add_permissions?: AdminPermission[] }
  | { readonly kind: "role_update"; readonly role: string; readonly name?: string; readonly color?: number; readonly hoist?: boolean; readonly mentionable?: boolean; readonly add_permissions?: AdminPermission[]; readonly remove_permissions?: AdminPermission[] }
  | { readonly kind: "role_delete"; readonly role: string }
  | { readonly kind: "member_roles"; readonly member: string; readonly role: string; readonly mode: "give" | "remove" }
  | { readonly kind: "member_nickname"; readonly member: string; readonly nickname: string | null }
  | { readonly kind: "member_timeout"; readonly member: string; readonly minutes: number }
  | { readonly kind: "member_kick"; readonly member: string }
  | { readonly kind: "member_ban"; readonly member: string; readonly delete_message_seconds: number }
  | { readonly kind: "guild_settings"; readonly name?: string; readonly description?: string | null; readonly system_channel?: string | null; readonly afk_channel?: string | null; readonly verification_level?: number; readonly default_notifications?: number };

export interface Prepared {
  readonly ops: readonly AdminOp[];
  readonly expectedName?: string;
  readonly members?: ReadonlyMap<string, AdminTarget>;
  readonly created?: readonly string[];
  readonly lost?: string;
}

export class AdminReads extends Context.Service<AdminReads, {
  readonly member: (id: string) => Operation<AdminTarget, AdminRefusal>;
  readonly requirePinChannel: (channelId: string) => Operation<void, AdminRefusal>;
  readonly message: (channelId: string, messageId: string) => Operation<{ readonly pinned: boolean }, AdminRefusal>;
  readonly roleHolders: (roleId: string) => Operation<number | null>;
  readonly isGmRole: (role: AdminRole) => boolean;
  readonly isRosterRole: (roleId: string) => boolean;
}>()("tiger/admin/AdminReads") {}

export type AdminPrepare = (server: AdminServer) => Operation<Prepared, AdminRefusal, AdminReads | Operations>;

export class AdminChanges extends Context.Service<AdminChanges, {
  readonly change: (prepare: AdminPrepare) => Operation<AdminChangeDone, AdminChangeRefusal>;
  readonly undo: (changeId: string) => Operation<AdminUndoDone, AdminUndoRefusal>;
}>()("tiger/admin/AdminChanges") {}

const refuse = (reason: AdminRefusalReason, message: string) => Effect.fail(new AdminRefusal({ reason, message }));

const normalize = (value: string) => foldName(value.replace(/^#/u, ""));

export function labelled<S extends AdminServer>(server: S, created: readonly string[]) {
  const counts = new Map<string, number>();
  const channelKey = (channel: AdminChannel) => `${channel.type === 4 ? "c" : "h"}:${normalize(channel.name)}`;

  for (const channel of server.channels) counts.set(channelKey(channel), (counts.get(channelKey(channel)) ?? 0) + 1);

  for (const item of created) counts.set(`h:${normalize(item)}`, (counts.get(`h:${normalize(item)}`) ?? 0) + 1);
  const roleCounts = new Map<string, number>();

  for (const role of server.roles) roleCounts.set(normalize(role.name), (roleCounts.get(normalize(role.name)) ?? 0) + 1);
  const label = (text: string, id: string) => `${text.slice(0, 70)} (${id})`;
  const channels = server.channels.map(channel => (counts.get(channelKey(channel)) ?? 0) > 1 ? { ...channel, name: label(channel.name, channel.id) } : channel);
  const roles = server.roles.map(role => role.name !== "@everyone" && (roleCounts.get(normalize(role.name)) ?? 0) > 1 ? { ...role, name: label(role.name, role.id) } : role);

  return {
    server: { ...server, channels, roles },
    channel: (id: string) => {
      const found = channels.find(channel => channel.id === id);

      return found === undefined ? refuse("missing_channel", `There is no channel with ID ${id}. Read list_channels again.`) : Effect.succeed(found.name);
    },
    category: (id: string) => {
      const found = channels.find(channel => channel.id === id && channel.type === 4);

      return found === undefined ? refuse("missing_category", `There is no category with ID ${id}. Read list_channels again.`) : Effect.succeed(found.name);
    },
    role: (id: string) => {
      const found = roles.find(role => role.id === id);

      return found === undefined ? refuse("missing_role", `There is no role with ID ${id}. Read list_roles again.`) : Effect.succeed(found.name);
    },
    plain: (id: string) => ({ channel: server.channels.find(channel => channel.id === id)?.name, role: server.roles.find(role => role.id === id)?.name }),
  };
}

const INTERACT_TEXT: readonly AdminPermission[] = ["view_channel", "send_messages", "read_message_history", "add_reactions", "attach_files", "embed_links", "use_external_emojis", "send_messages_in_threads", "create_public_threads"];

const INTERACT_VOICE: readonly AdminPermission[] = ["view_channel", "connect", "speak", "stream", "use_vad", "send_messages", "read_message_history"];

function interactPermissions(type: number): AdminPermission[] {
  if (type === 4) return [...new Set([...INTERACT_TEXT, ...INTERACT_VOICE])];

  return type === 2 || type === 13 ? [...INTERACT_VOICE] : [...INTERACT_TEXT];
}

const CREATE_TYPES = { text: 0, announcement: 5, voice: 2, stage: 13, forum: 15, category: 4 } as const;

const refuseGm = Effect.fnUntraced(function* (role: AdminRole): Effect.fn.Return<void, AdminRefusal | Stop, AdminReads | Operations> {
  if ((yield* AdminReads).isGmRole(role)) return yield* refuse("gm_role", "I cannot change the GM role.");
});

type Result = Effect.fn.Return<Prepared, AdminRefusal | Stop, AdminReads | Operations>;

const changing = <I>(prepare: (input: I) => AdminPrepare) => (input: I) => AdminChanges.pipe(Effect.flatMap(job => job.change(prepare(input))));

const prepareChannelCreate = (input: typeof channelCreateContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (server): Result {
  const view = labelled(server, [input.name]);
  const parent = input.parentId === undefined || input.parentId === null ? input.parentId : yield* view.category(input.parentId);
  const access = input.access ?? [];
  const groups: { readonly level: "see" | "interact" | "hide"; readonly roles: string[] }[] = [];

  for (const level of ["see", "interact", "hide"] as const) {
    const entries = access.filter(entry => entry.level === level);

    if (entries.length > 0) groups.push({ level, roles: yield* Effect.forEach(entries, entry => view.role(entry.roleId)) });
  }

  return {
    created: [input.name],
    ops: [
      { kind: "channel_create", name: input.name, type: input.type, ...given({ parent }) },
      ...groups.map((group): AdminOp => group.level === "interact"
        ? { kind: "channel_permissions", channels: [input.name], roles: group.roles, members: [], permissions: interactPermissions(CREATE_TYPES[input.type]), mode: "allow" }
        : { kind: "channel_access", channels: [input.name], roles: group.roles, level: group.level }),
    ],
  };
});

const prepareChannelUpdate = (input: typeof channelUpdateContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (server): Result {
  const view = labelled(server, input.name === undefined ? [] : [input.name]);
  const channel = yield* view.channel(input.channelId);
  const ops: AdminOp[] = [];

  if (input.parentId !== undefined || input.position !== undefined) {
    const parent = input.parentId === undefined || input.parentId === null ? input.parentId : yield* view.category(input.parentId);
    ops.push({ kind: "channel_move", channel, ...given({ parent, position: input.position }) });
  }

  if (input.topic !== undefined) ops.push({ kind: "channel_topic", channel, topic: input.topic });

  if (input.name !== undefined) ops.push({ kind: "channel_rename", channel, name: input.name });

  return { ops };
});

const preparePin = (input: typeof pinMessageContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (server): Result {
  const reads = yield* AdminReads;
  const mode = input.action ?? "pin";
  yield* reads.requirePinChannel(input.channelId);
  const channel = yield* labelled(server, []).channel(input.channelId);

  if (server.channels.find(item => item.id === input.channelId)?.type === 4) return yield* refuse("category_has_no_messages", "A category has no messages to pin. Use the ID of a text channel.");
  const message = yield* reads.message(input.channelId, input.messageId);

  if (message.pinned === (mode === "pin")) return yield* refuse("pin_state_unchanged", mode === "pin" ? "That message is pinned already. Nothing was changed." : "That message is not pinned. Nothing was changed.");

  return { ops: [{ kind: "message_pin", channel, message: input.messageId, mode }] };
});

const prepareChannelAccess = (input: typeof channelAccessContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (server): Result {
  const view = labelled(server, []);
  const roles = yield* Effect.forEach(input.roleIds, id => view.role(id));

  if (input.level !== "interact") return { ops: [{ kind: "channel_access", channels: yield* Effect.forEach(input.channelIds, id => view.channel(id)), roles, level: input.level }] };

  const byType = new Map<number, string[]>();

  for (const id of input.channelIds) {
    const type = server.channels.find(channel => channel.id === id)?.type ?? 0;
    byType.set(type, [...byType.get(type) ?? [], yield* view.channel(id)]);
  }

  return { ops: [...byType].map(([type, channels]): AdminOp => ({ kind: "channel_permissions", channels, roles, members: [], permissions: interactPermissions(type), mode: "allow" })) };
});

const prepareChannelPermissionsSet = (input: typeof channelPermissionsSetContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (server): Result {
  const reads = yield* AdminReads;
  const view = labelled(server, []);
  const members = new Map<string, AdminTarget>();
  const roles: string[] = [];

  for (const item of input.targets) {
    if (item.type === "role") roles.push(yield* view.role(item.id));
    else {
      const target = yield* reads.member(item.id);
      members.set(target.name, target);
    }
  }

  const channels = yield* Effect.forEach(input.channelIds, id => view.channel(id));

  const op = (flags: readonly AdminPermission[] | undefined, mode: Mode): AdminOp[] => flags === undefined || flags.length === 0 ? [] : [{ kind: "channel_permissions", channels, roles, members: [...members.keys()], permissions: [...new Set(flags)], mode }];

  return { members, ops: [...op(input.allow, "allow"), ...op(input.deny, "deny"), ...op(input.reset, "reset")] };
});

const prepareRoleCreate = (input: typeof roleCreateContract.input.Type): AdminPrepare => () => {
  const { name, color, hoist, mentionable, permissions } = input;

  return Effect.succeed({ ops: [{
    kind: "role_create", name,
    ...given({ color, hoist, mentionable, add_permissions: permissions === undefined ? undefined : [...new Set(permissions)] }),
  }] });
};

const prepareRoleUpdate = (input: typeof roleUpdateContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (server): Result {
  const view = labelled(server, []);
  yield* refuseGm({ id: input.roleId, name: view.plain(input.roleId).role ?? "" });

  const { name, color, hoist, mentionable, add, remove } = input;

  return { ops: [{
    kind: "role_update", role: yield* view.role(input.roleId),
    ...given({
      name, color, hoist, mentionable,
      add_permissions: add === undefined ? undefined : [...new Set(add)],
      remove_permissions: remove === undefined ? undefined : [...new Set(remove)],
    }),
  }] };
});

const prepareMemberRoles = (input: typeof memberRolesContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (server): Result {
  const view = labelled(server, []);
  yield* refuseGm({ id: input.roleId, name: view.plain(input.roleId).role ?? "" });
  const target = yield* (yield* AdminReads).member(input.memberId);

  return { members: new Map([[target.name, target]]), ops: [{ kind: "member_roles", member: target.name, role: yield* view.role(input.roleId), mode: input.mode }] };
});

const prepareMemberNickname = (input: typeof memberNicknameContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (): Result {
  const target = yield* (yield* AdminReads).member(input.memberId);

  return { members: new Map([[target.name, target]]), ops: [{ kind: "member_nickname", member: target.name, nickname: input.nickname }] };
});

const prepareMemberTimeout = (input: typeof memberTimeoutContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (): Result {
  const target = yield* (yield* AdminReads).member(input.memberId);

  return { members: new Map([[target.name, target]]), ops: [{ kind: "member_timeout", member: target.name, minutes: input.minutes }] };
});

const prepareGuildSettings = (input: typeof guildSettingsContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (server): Result {
  const view = labelled(server, []);
  const system = input.systemChannelId === undefined || input.systemChannelId === null ? input.systemChannelId : yield* view.channel(input.systemChannelId);
  const afk = input.afkChannelId === undefined || input.afkChannelId === null ? input.afkChannelId : yield* view.channel(input.afkChannelId);

  return { ops: [{ kind: "guild_settings", ...given({
    name: input.name, description: input.description, system_channel: system, afk_channel: afk,
    verification_level: input.verificationLevel, default_notifications: input.defaultNotifications,
  }) }] };
});

const prepareChannelDelete = (input: typeof channelDeleteContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (server): Result {
  const view = labelled(server, []);
  const live = view.plain(input.channelId).channel;

  if (live !== undefined && normalize(live) !== normalize(input.expectedName)) return yield* refuse("channel_renamed", `The channel is now named ${live}, not ${input.expectedName}. It changed after you read it. I did not delete anything. Tell the officer and ask again.`);

  return { expectedName: input.expectedName, ops: [{ kind: "channel_delete", channel: yield* view.channel(input.channelId) }], lost: `The channel ${live ?? ""} and all of its messages are gone for good. Undo cannot restore them.` };
});

const prepareRoleDelete = (input: typeof roleDeleteContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (server): Result {
  const reads = yield* AdminReads;
  const view = labelled(server, []);
  const live = view.plain(input.roleId).role;

  if (live !== undefined && normalize(live) !== normalize(input.expectedName)) return yield* refuse("role_renamed", `The role is now named ${live}, not ${input.expectedName}. It changed after you read it. I did not delete anything. Tell the officer and ask again.`);
  yield* refuseGm({ id: input.roleId, name: live ?? "" });

  if (reads.isRosterRole(input.roleId)) return yield* refuse("roster_role", "That role belongs to the roster (rank, duty, crew, class or raid). Change a member with member roles (crew: set_member_crew), or ask the GM.");

  const holders = yield* reads.roleHolders(input.roleId);

  return { expectedName: input.expectedName, ops: [{ kind: "role_delete", role: yield* view.role(input.roleId) }], lost: `The role ${live ?? ""} is deleted and ${holders === null ? "every member who had it" : `${holders} ${holders === 1 ? "member" : "members"}`} lost it. Undo cannot give it back with the same members.` };
});

const prepareMemberKick = (input: typeof memberKickContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (): Result {
  const target = yield* (yield* AdminReads).member(input.memberId);

  return { members: new Map([[target.name, target]]), ops: [{ kind: "member_kick", member: target.name }], lost: `${target.name} is removed from the server. Undo cannot bring them back; they can join again with an invite.` };
});

const prepareMemberBan = (input: typeof memberBanContract.input.Type): AdminPrepare => Effect.fnUntraced(function* (): Result {
  const target = yield* (yield* AdminReads).member(input.memberId);

  return { members: new Map([[target.name, target]]), ops: [{ kind: "member_ban", member: target.name, delete_message_seconds: input.deleteMessageSeconds }], lost: `${target.name} is banned and cannot join again until the ban is lifted. Undo cannot lift it.${input.deleteMessageSeconds > 0 ? " The messages that were deleted cannot be restored." : ""}` };
});

export const channelCreate = implement(channelCreateContract, changing(prepareChannelCreate));

export const channelUpdate = implement(channelUpdateContract, changing(prepareChannelUpdate));

export const pinMessage = implement(pinMessageContract, changing(preparePin));

export const channelAccess = implement(channelAccessContract, changing(prepareChannelAccess));

export const channelPermissionsSet = implement(channelPermissionsSetContract, changing(prepareChannelPermissionsSet));

export const roleCreate = implement(roleCreateContract, changing(prepareRoleCreate));

export const roleUpdate = implement(roleUpdateContract, changing(prepareRoleUpdate));

export const memberRoles = implement(memberRolesContract, changing(prepareMemberRoles));

export const memberNickname = implement(memberNicknameContract, changing(prepareMemberNickname));

export const memberTimeout = implement(memberTimeoutContract, changing(prepareMemberTimeout));

export const guildSettings = implement(guildSettingsContract, changing(prepareGuildSettings));

export const channelDelete = implement(channelDeleteContract, changing(prepareChannelDelete));

export const roleDelete = implement(roleDeleteContract, changing(prepareRoleDelete));

export const memberKick = implement(memberKickContract, changing(prepareMemberKick));

export const memberBan = implement(memberBanContract, changing(prepareMemberBan));

export const undo = implement(undoContract, ({ changeId }) => AdminChanges.pipe(Effect.flatMap(job => job.undo(changeId))));
