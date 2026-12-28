import { ISO_DATETIME_OFFSET_PATTERN } from "@tiger/core/schema";
import type { AdminStore } from "./stores/admin-store.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { guildMembersPagePath, nextMemberAfter } from "./capabilities/discord-member-pagination.ts";
import { foldName } from "@tiger/core/name-fold";
import { recordedAdminDiscord, recordAdminOwner } from "./discord-admin-snapshots.ts";
import { FencedWrite, writerHolds } from "./operation-journal.ts";
import { classSpecs, specRole } from "@tiger/core/character-classes";
import { memberRoleConfig } from "./member-roles.ts";
import { KNOWN_DUTIES } from "@tiger/core/duties";
import { SETTABLE_RANKS } from "./stores/rank-policy.ts";
import { freshDiscordReads, AdminHttpError, AdminPlanError, holdsAdministrator } from "./discord-admin-http.ts";
import { rankRoleMap } from "./rank-role-sync.ts";
import { rankLabel } from "./labels.ts";
import { crewRoles } from "./crew.ts";
import type { DiscordAdminEnv } from "./discord-admin.ts";
import { discordAdminOperationSchema, permissionMask, permissionOverwrite, type AccessOperation, type DiscordAdminOperation } from "./discord-admin-operations.ts";
import { channelPermissions } from "./discord-permissions.ts";
import { editDistance } from "./edit-distance.ts";
import { levelFlags } from "./access-levels.ts";
import {
  AdminPlanStore,
  activeMemberRosterRowSchema,
  mainCharacterRowSchema,
  rosterFlagBitSchema,
  rosterRankSchema,
  type ActiveMemberRosterRow,
  type RosterOwnerChange,
  type RosterRank,
} from "./stores/admin-plan-store.ts";
import { D1Failed, d1Failure as failPlan, tryD1Sync as tryPlanSync } from "./stores/d1.ts";
import type { DiscordAdminSnapshotStore } from "./stores/discord-admin-snapshot-store.ts";
import type { OperationJournalStore, JournalWriter } from "./stores/operation-journal-store.ts";
import { adminRead, decoded } from "./discord-calls.ts";
import { toError } from "@tiger/core/error";

export type AdminPlanApplyStores = AdminPlanStore | AdminStore | DiscordAdminSnapshotStore | OperationJournalStore;

const planFailed = (operation: string) => <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, D1Failed, R> =>
  Effect.mapError(effect, cause => failPlan(operation, cause));

const guarded = <A>(run: () => A): Effect.Effect<A, Error> => Effect.try({ try: run, catch: toError });

const bits = Schema.String.check(Schema.isPattern(/^\d+$/u));

const isoDateTimeOffset = Schema.String.check(Schema.isPattern(ISO_DATETIME_OFFSET_PATTERN));

const target = Schema.Struct({ id: Schema.Union([Snowflake, Schema.String.check(Schema.isPattern(/^new:\d+$/u))]), name: Schema.String });

type Target = typeof target.Type;

type Rank = RosterRank;

type Roster = ActiveMemberRosterRow;

const owner = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("member_create"), before: Schema.Null, member: target }),
  Schema.Struct({ kind: Schema.Literal("rank"), before: activeMemberRosterRowSchema, rank: rosterRankSchema, founding: rosterFlagBitSchema }),
  Schema.Struct({ kind: Schema.Literal("duty"), before: activeMemberRosterRowSchema, duties: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("character"), before: activeMemberRosterRowSchema, characterBefore: Schema.optional(mainCharacterRowSchema), characterAfter: Schema.optional(mainCharacterRowSchema) }),
]);

const step = Schema.Struct({
  operation: discordAdminOperationSchema,
  channels: Schema.Array(target),
  roles: Schema.Array(target),
  members: Schema.Array(target),
  owner: Schema.optional(owner),
  expectedName: Schema.optional(Schema.String),
});

export const discordAdminPlanSchema = Schema.Struct({ kind: Schema.Literal("operations"), steps: Schema.Array(step).check(Schema.isMinLength(1), Schema.isMaxLength(10)) });

export type DiscordAdminPlan = typeof discordAdminPlanSchema.Type;

type Step = typeof step.Type;

type MutableStep = Omit<Step, "channels" | "roles" | "members" | "owner"> & {
  channels: Target[];
  roles: Target[];
  members: Target[];
  owner?: Step["owner"];
};

const channelSchema = Schema.Struct({
  id: Snowflake,
  name: Schema.String,
  type: Schema.Finite,
  guild_id: Schema.optional(Snowflake),
  parent_id: Schema.optional(Schema.NullOr(Snowflake)),
  permission_overwrites: Schema.Array(Schema.Struct({ id: Snowflake, type: Schema.Literals([0, 1]), allow: bits, deny: bits })).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
});

type DiscordChannel = typeof channelSchema.Type;

const roleSchema = Schema.Struct({ id: Snowflake, name: Schema.String, managed: Schema.Boolean, position: Schema.Int, permissions: bits });

type DiscordRole = typeof roleSchema.Type;

const guildMemberSchema = Schema.Struct({
  user: Schema.Struct({ id: Snowflake, username: Schema.optional(Schema.String), global_name: Schema.optional(Schema.NullOr(Schema.String)) }),
  nick: Schema.optional(Schema.NullOr(Schema.String)),
  roles: Schema.Array(Snowflake),
});

const roleRanks = new Map(([...SETTABLE_RANKS, "founding"] as const).map((rank): readonly [string, Rank] => [rankLabel(rank), rank]));

const roleMapSchema = Schema.Record(Schema.String, Snowflake);

const knownDutySchema = Schema.Literals(KNOWN_DUTIES);

const decodeSnowflake = Schema.decodeUnknownSync(Snowflake);

const decodeIdObject = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

const decodeGuildOwner = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake, owner_id: Snowflake }));

const decodeChannel = Schema.decodeUnknownSync(channelSchema);

const decodeChannels = Schema.decodeUnknownSync(Schema.Array(channelSchema));

const decodeRoles = Schema.decodeUnknownSync(Schema.Array(roleSchema));

const decodeGuildMember = Schema.decodeUnknownSync(guildMemberSchema);

const decodeGuildMembers = Schema.decodeUnknownSync(Schema.Array(guildMemberSchema));

const decodeRoleMap = Schema.decodeUnknownSync(roleMapSchema);

const decodeRoster = Schema.decodeUnknownSync(activeMemberRosterRowSchema);

const decodeMainCharacter = Schema.decodeUnknownSync(mainCharacterRowSchema);

const decodeKnownDuty = Schema.decodeUnknownSync(knownDutySchema);

const decodeKnownDuties = Schema.decodeUnknownSync(Schema.Array(knownDutySchema));

const normalize = (value: string) => foldName(value.replace(/^#/u, ""));

export function memberRoleState(current: Roster, op: Pick<Extract<DiscordAdminOperation, { kind: "member_roles" }>, "role" | "mode">): { readonly rank: Rank; readonly founding: number } | null {
  if (op.role === "Founding Member") return { rank: current.rank, founding: op.mode === "give" ? 1 : 0 };

  if (current.rank === "gm") return null;
  const requested = roleRanks.get(op.role);

  if (requested === undefined) return null;
  const fallback = requested === "member" ? "reserve" : "member";
  const next = op.mode === "give" ? requested : current.rank === requested ? fallback : current.rank;

  return { rank: next, founding: current.founding };
}

const fetchLive = <R>(env: Pick<DiscordAdminEnv, "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID">, transport: DiscordFetch<R>): Effect.Effect<{ readonly roles: readonly DiscordRole[]; readonly highest: number }, Error, R> =>
  Effect.gen(function* () {
    const [roles, bot] = yield* Effect.all([
      adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/roles`, decodeRoles),
      adminRead(env, transport, "/users/@me", decodeIdObject),
    ], { concurrency: "unbounded" });

    const member = yield* adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/members/${bot.id}`, decodeGuildMember);
    const highest = Math.max(0, ...roles.flatMap(role => member.roles.includes(role.id) ? [role.position] : []));

    return { roles, highest };
  });

function safeRole(env: DiscordAdminEnv, role: DiscordRole, highest: number): void {
  if (role.id === env.DISCORD_GM_ROLE_ID || /^(?:gm|guild master)$/iu.test(role.name)) throw new AdminPlanError("I cannot change the GM role.");

  if (role.managed) throw new AdminPlanError(`I cannot change the managed role ${role.name}.`);

  if (role.id !== env.DISCORD_GUILD_ID && role.position >= highest) throw new AdminPlanError(`The role ${role.name} is at or above the bot's highest role.`);
}

function findNamed<T extends { name: string }>(values: readonly T[], name: string, kind: string, prefer: (value: T) => boolean = () => true): T {
  const wanted = normalize(name);
  const label = `${kind === "channel" ? "#" : ""}${name.replace(/^#/u, "")}`;

  for (const candidates of [
    values.filter(value => value.name === name.replace(/^#/u, "")),
    values.filter(value => normalize(value.name) === wanted),
    values.filter(value => wanted.endsWith("s") && normalize(value.name) === wanted.slice(0, -1)),
  ]) {
    if (candidates.length === 0) continue;

    if (candidates.length === 1 && candidates[0]) return candidates[0];
    const preferred = candidates.filter(prefer);

    if (preferred.length === 1 && preferred[0]) return preferred[0];
    throw new AdminPlanError(`More than one ${kind} is named ${label}. Which one do you mean?`);
  }

  const close = values.filter(value => editDistance(normalize(value.name), wanted) <= Math.min(2, Math.floor(wanted.length / 4)));

  if (close.length === 1 && close[0]) throw new AdminPlanError(`I cannot find a ${kind} named ${label}. Did you mean ${kind === "channel" ? "#" : ""}${close[0].name}?`);

  throw new AdminPlanError(`I cannot find a ${kind} named ${label}. Which ${kind} do you mean?`);
}

function findMember<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, name: string): Effect.Effect<Target, D1Failed, AdminPlanStore | R> {
  return Effect.gen(function* () {
    const aliases = yield* Effect.flatMap(AdminPlanStore, store => store.listMemberAliases());

    const wanted = normalize(name);
    const aliasIds = new Set(aliases.filter(row => normalize(row.name) === wanted).map(row => row.id));

    return yield* Effect.gen(function* () {
      const matches = new Map<string, string>();
      let after = "0";

      for (;;) {
        const page = yield* adminRead(env, transport, guildMembersPagePath(env.DISCORD_GUILD_ID, after), decodeGuildMembers);

        for (const member of page) {
          if (aliasIds.has(member.user.id) || [member.nick, member.user.global_name, member.user.username].some(value => value !== null && value !== undefined && normalize(value) === wanted)) matches.set(member.user.id, member.nick ?? member.user.global_name ?? member.user.username ?? name);
        }

        const next = nextMemberAfter(page, after);

        if ("stalled" in next) return yield* Effect.fail(new AdminPlanError("Discord did not return the full member list. Try again."));

        if (next.done) break;
        after = next.nextAfter;
      }

      if (matches.size > 1) return yield* Effect.fail(new AdminPlanError(`More than one member matches ${name}. Use a unique name.`));
      const first = matches.entries().next().value;

      if (!first) return yield* Effect.fail(new AdminPlanError(`I cannot find a member named ${name}.`));

      return { id: first[0], name };
    }).pipe(planFailed("discord-admin-plan.findMember"));
  });
}

export interface LiveServer {
  readonly channels: readonly DiscordChannel[];
  readonly roles: readonly DiscordRole[];
  readonly highest: number;
}

export const liveServer = <R>(env: Pick<DiscordAdminEnv, "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID">, transport: DiscordFetch<R>): Effect.Effect<LiveServer, Error, R> =>
  Effect.map(
    Effect.all([adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/channels`, decodeChannels), fetchLive(env, transport)], { concurrency: "unbounded" }),
    ([channels, live]) => ({ channels, ...live }),
  );

const callerMemberSchema = Schema.Struct({ ...guildMemberSchema.fields, communication_disabled_until: Schema.optional(Schema.NullOr(isoDateTimeOffset)) });

const decodeCallerMember = Schema.decodeUnknownSync(callerMemberSchema);

export interface DiscordCaller {
  readonly id: string;
  readonly roles: readonly string[];
  readonly permissions: bigint;
  readonly owner: boolean;
  readonly timedOut: boolean;
  readonly highest: number;
}

export const discordCaller = <R>(env: Pick<DiscordAdminEnv, "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID">, transport: DiscordFetch<R>, id: string, roles: LiveServer["roles"]): Effect.Effect<DiscordCaller, Error, R> =>
  Effect.gen(function* () {
    yield* guarded(() => decodeSnowflake(id));

    const [member, guild] = yield* Effect.all([
      adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/members/${id}`, decodeCallerMember),
      adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}`, decodeGuildOwner),
    ], { concurrency: "unbounded" });

    if (member.user.id !== id || guild.id !== env.DISCORD_GUILD_ID || !roles.some(role => role.id === env.DISCORD_GUILD_ID)
      || member.roles.some(held => !roles.some(role => role.id === held))) return yield* Effect.fail(new AdminPlanError("I could not check your current Discord permissions."));
    const owner = guild.owner_id === id;
    const held = roles.filter(role => role.id === env.DISCORD_GUILD_ID || member.roles.includes(role.id));
    const base = held.reduce((value, role) => value | BigInt(role.permissions), 0n);

    return { id, roles: member.roles, owner, timedOut: member.communication_disabled_until != null && Date.parse(member.communication_disabled_until) > Date.now(), permissions: owner || (base & 8n) !== 0n ? ~0n : base, highest: Math.max(0, ...held.map(role => role.position)) };
  });

export function requireDiscordOfficer(env: DiscordAdminEnv, caller: DiscordCaller): void {
  const officer = env.DISCORD_RANK_ROLE_IDS ? decodeRoleMap(JSON.parse(env.DISCORD_RANK_ROLE_IDS)).officer : undefined;

  if (!caller.owner && !caller.roles.some(id => id === env.DISCORD_GM_ROLE_ID || id === officer)) throw new AdminPlanError("Only a current officer or the GM can use this Discord tool.");
}

function callerChannelPermissions(env: DiscordAdminEnv, server: LiveServer, caller: DiscordCaller, channel: LiveServer["channels"][number]): bigint {
  if (caller.owner) return ~0n;

  return channelPermissions(env.DISCORD_GUILD_ID, server.roles, channel, caller.roles, caller.id);
}

export const readCallerServer = <R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, id: string, requiredPermissions = 1024n): Effect.Effect<LiveServer, Error, R> =>
  Effect.gen(function* () {
    const server = yield* liveServer(env, transport);
    const caller = yield* discordCaller(env, transport, id, server.roles);

    yield* guarded(() => { requireDiscordOfficer(env, caller); });

    return { ...server, channels: server.channels.filter(channel => (callerChannelPermissions(env, server, caller, channel) & requiredPermissions) === requiredPermissions) };
  });

export type AdminAuthority = "caller" | "officer";

function checkOfficerTargets<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, step: Step, caller: DiscordCaller, server: LiveServer): Effect.Effect<void, D1Failed, AdminPlanStore | R> {
  return Effect.gen(function* () {
    const store = yield* AdminPlanStore;
    const op = step.operation;
    const callerRank = yield* store.readActiveMemberRank(caller.id);
    const gm = caller.owner || callerRank === "gm" || caller.roles.includes(env.DISCORD_GM_ROLE_ID ?? "");
    const bot = yield* adminRead(env, transport, "/users/@me", decodeIdObject).pipe(planFailed("discord-admin-plan.botUser"));

    for (const target of step.members) {
      if (target.id === bot.id) return yield* Effect.fail(failPlan("discord-admin-plan.checkOfficerTargets", new AdminPlanError("I cannot change myself.")));
      const member = yield* discordCaller(env, transport, target.id, server.roles).pipe(planFailed("discord-admin-plan.readTarget"));
      const targetRank = yield* store.readActiveMemberRank(target.id);

      if (member.owner) return yield* Effect.fail(failPlan("discord-admin-plan.checkOfficerTargets", new AdminPlanError("I cannot change the server owner.")));

      if (member.highest >= server.highest) return yield* Effect.fail(failPlan("discord-admin-plan.checkOfficerTargets", new AdminPlanError("That member has a role at or above mine, so I cannot change them.")));

      if (targetRank === "gm" || (targetRank === "officer" && !gm && ["member_kick", "member_ban", "member_timeout"].includes(op.kind))) {
        return yield* Effect.fail(failPlan("discord-admin-plan.checkOfficerTargets", new AdminPlanError(targetRank === "gm" ? "I cannot moderate the GM." : "Only the GM can moderate an officer.")));
      }
    }

    if (op.kind === "member_roles" && step.owner?.kind === "rank" && !gm && (step.owner.rank === "officer" || step.owner.before.rank === "officer")) {
      return yield* Effect.fail(failPlan("discord-admin-plan.checkOfficerTargets", new AdminPlanError("Ranks come from the guild roster, and only the GM can give or take the Officer rank.")));
    }
  });
}

const PIN_PERMISSIONS = (1n << 13n) | (1n << 51n);

const READ_PERMISSIONS = 1024n | 65536n;

function requirePinAccess(env: DiscordAdminEnv, server: LiveServer, caller: DiscordCaller, channelId: string): void {
  const channel = server.channels.find(item => item.id === channelId);
  const permissions = channel === undefined ? 0n : callerChannelPermissions(env, server, caller, channel);

  if ((permissions & READ_PERMISSIONS) !== READ_PERMISSIONS) throw new AdminPlanError("There is no channel with that ID that you can read. Read list_channels again.");

  if ((permissions & PIN_PERMISSIONS) === 0n) throw new AdminPlanError("You do not have the Discord permission to pin messages in that channel.");
}

export const requirePinChannel = <R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, callerId: string, channelId: string): Effect.Effect<void, Error, R> =>
  Effect.gen(function* () {
    const fresh = freshDiscordReads(transport);
    const server = yield* liveServer(env, fresh);
    const caller = yield* discordCaller(env, fresh, callerId, server.roles);
    yield* guarded(() => { requireDiscordOfficer(env, caller); requirePinAccess(env, server, caller, channelId); });
  });

export function validateCallerAdminStep<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, step: Step, callerId: string, authority: AdminAuthority = "caller"): Effect.Effect<void, D1Failed, AdminPlanStore | R> {
  return Effect.gen(function* () {
    const fresh = freshDiscordReads(transport);

    const { server, caller } = yield* Effect.gen(function* () {
      const server = yield* liveServer(env, fresh);
      const caller = yield* discordCaller(env, fresh, callerId, server.roles);
      yield* guarded(() => { requireDiscordOfficer(env, caller); });

      if (step.owner?.kind === "member_create") yield* checkNewRosterMember(env, fresh, step.owner.member.id, server);

      yield* guarded(() => {
        if (caller.timedOut) throw new AdminPlanError("You cannot change Discord while you are timed out.");

        if (step.operation.kind === "message_pin") for (const target of step.channels) requirePinAccess(env, server, caller, target.id);
      });

      return { server, caller };
    }).pipe(planFailed("discord-admin-plan.validateCaller"));

    if (authority === "officer") return yield* checkOfficerTargets(env, fresh, step, caller, server);

    const requirePermission = (permissions: bigint, mask: bigint) => {
      if ((permissions & mask) !== mask) throw new AdminPlanError("You do not have the Discord permissions for this change.");
    };

    const op = step.operation;

    yield* guarded(() => {
      const channelMask = op.kind === "channel_permissions" ? 1n << 28n : 1n << 4n;

      for (const target of step.channels) {
        const channel = server.channels.find(channel => channel.id === target.id);

        if (!channel && op.kind === "channel_delete") continue;

        if (!channel) throw new AdminPlanError("The channel is missing or you cannot change it.");
        const permissions = callerChannelPermissions(env, server, caller, channel);
        requirePermission(permissions, 1024n | (op.kind.startsWith("channel_") ? channelMask : 0n));

        if ((channel.type === 2 || channel.type === 13) && op.kind.startsWith("channel_")) requirePermission(permissions, 1n << 20n);

        if (op.kind === "channel_permissions") requirePermission(permissions, permissionMask(op.permissions));
      }

      Match.value(op).pipe(
        Match.discriminator("kind")("channel_create", current => {
          requirePermission(caller.permissions, (1n << 4n) | (current.private_to_roles ? (1n << 28n) | 1024n : 0n));
        }),
        Match.discriminator("kind")("role_create", "role_update", "role_delete", "member_roles", current => {
          requirePermission(caller.permissions, 1n << 28n);

          if (current.kind === "role_create" || current.kind === "role_update") requirePermission(caller.permissions, permissionMask([...(current.add_permissions ?? []), ...(current.remove_permissions ?? [])]));
        }),
        Match.discriminators("kind")({
          member_nickname: () => { requirePermission(caller.permissions, 1n << 27n); },
          member_timeout: () => { requirePermission(caller.permissions, 1n << 40n); },
          member_kick: () => { requirePermission(caller.permissions, 1n << 1n); },
          member_ban: () => { requirePermission(caller.permissions, 1n << 2n); },
          guild_settings: () => { requirePermission(caller.permissions, 1n << 5n); },
        }),
        Match.orElse(() => undefined),
      );

      for (const target of step.roles) {
        const role = server.roles.find(role => role.id === target.id);

        if (!role && op.kind === "role_delete") continue;

        if (!role || !caller.owner && ["role_update", "role_delete", "member_roles"].includes(op.kind) && role.position >= caller.highest) throw new AdminPlanError("That role is at or above your highest Discord role.");
      }
    }).pipe(planFailed("discord-admin-plan.validateCallerPermissions"));

    for (const target of step.members) {
      const member = yield* discordCaller(env, fresh, target.id, server.roles).pipe(planFailed("discord-admin-plan.validateCallerPermissions"));

      yield* guarded(() => {
        if (member.owner || !caller.owner && member.highest >= caller.highest || op.kind === "member_timeout" && member.permissions === ~0n) throw new AdminPlanError("You cannot change that member with your Discord permissions.");
      }).pipe(planFailed("discord-admin-plan.validateCallerPermissions"));
    }
  });
}

const checkNewRosterMember = <R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, memberId: string, server: LiveServer): Effect.Effect<void, Error, R> =>
  Effect.gen(function* () {
    const member = yield* discordCaller(env, freshDiscordReads(transport), memberId, server.roles);

    yield* guarded(() => {
      const owned = [env.DISCORD_GM_ROLE_ID, ...[env.DISCORD_RANK_ROLE_IDS, env.DISCORD_DUTY_ROLE_IDS, env.DISCORD_CREW_ROLE_IDS, env.DISCORD_CLASS_ROLE_IDS, env.DISCORD_RAID_ROLE_IDS]
        .flatMap(value => Object.values(decodeRoleMap(JSON.parse(value || "{}"))))];

      if (member.owner || member.roles.some(id => owned.includes(id))) throw new AdminPlanError("This member already has a role owned by the roster, but has no roster record. Ask the GM to repair the roster first.");
    });
  });

export function roleBlock(env: DiscordAdminEnv, role: DiscordRole, highest: number): string | null {
  try {
    safeRole(env, role, highest);

    return null;
  } catch (error) {
    if (!(error instanceof AdminPlanError)) throw error;

    return role.managed ? "managed" : role.id === env.DISCORD_GM_ROLE_ID || /^(?:gm|guild master)$/iu.test(role.name) ? "GM" : "above the bot";
  }
}

function accessSteps(op: AccessOperation, channels: readonly { readonly id: string; readonly type: number }[], roles: readonly { readonly id: string }[]): MutableStep[] {
  type ChannelPermissionsOperation = Extract<DiscordAdminOperation, { kind: "channel_permissions" }>;

  type MutableAccessGroup = Omit<MutableStep, "operation"> & {
    operation: Omit<ChannelPermissionsOperation, "channels"> & { channels: string[] };
  };

  const groups = new Map<string, MutableAccessGroup>();

  op.channels.forEach((name, index) => {
    const channel = channels[index];

    if (channel === undefined) return;
    const change = levelFlags(op.level, channel.type);
    const key = `${change.mode}:${change.permissions.join(",")}`;
    const group = groups.get(key) ?? { operation: { kind: "channel_permissions", channels: [], roles: [...op.roles], members: [], permissions: [...change.permissions], mode: change.mode }, channels: [], roles: op.roles.map((role, at) => ({ id: roles[at]?.id ?? "", name: role })), members: [] };
    group.operation.channels.push(name);
    group.channels.push({ id: channel.id, name });
    groups.set(key, group);
  });

  return [...groups.values()];
}

function accessDescription(op: Extract<DiscordAdminOperation, { kind: "channel_permissions" }>): string {
  const channels = op.channels.map(name => `#${name}`).join(", ");
  const targets = [...op.roles, ...op.members.map(name => `member ${name}`)].join(", ");
  const mask = permissionMask(op.permissions);

  const matches = (level: "see" | "access" | "hide" | "reset", type: number) => {
    const change = levelFlags(level, type);

    return op.mode === change.mode && mask === permissionMask(change.permissions);
  };

  if (matches("hide", 0)) return `Hide ${channels} from ${targets}. Other settings are kept.`;

  if (matches("reset", 0)) return `Reset ${targets}'s settings in ${channels}. Other settings are kept.`;

  if (matches("see", 0)) return `See for ${targets} in ${channels}: view and read history. Other settings are kept.`;

  if (matches("see", 2)) return `See for ${targets} in ${channels}: view and join voice. Other settings are kept.`;

  if (matches("see", 4)) return `See for ${targets} in ${channels}: view, read history, and join voice. Other settings are kept.`;

  if (matches("access", 0)) return `Access for ${targets} in ${channels}: see, post, react, attach. Other settings are kept.`;

  if (matches("access", 2)) return `Access for ${targets} in ${channels}: see, join voice, and speak. Other settings are kept.`;

  if (matches("access", 4)) return `Access for ${targets} in ${channels}: see, post, react, attach, join voice, and speak. Other settings are kept.`;

  return `${op.mode} ${op.permissions.join(", ")} in ${channels} for ${targets}. Keep other permissions.`;
}

export function resolveDiscordAdmin<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, operations: readonly (DiscordAdminOperation | AccessOperation)[], server?: LiveServer, members: ReadonlyMap<string, Target> = new Map(), relaxed = false): Effect.Effect<DiscordAdminPlan, D1Failed, AdminPlanStore | R> {
  return Effect.gen(function* () {
    const store = yield* AdminPlanStore;
    const read = server ?? (yield* liveServer(env, transport).pipe(planFailed("discord-admin-plan.readLiveServer")));
    const channels = read.channels.map(channel => ({ ...channel }));
    const live = { roles: read.roles.map(role => ({ ...role })), highest: read.highest };
    const renamed = new Map<string, string>();
    const steps: MutableStep[] = [];
    const rosterStates = new Map<string, Roster>();

    const findChannel = (name: string, category = false) => {
      const current = channels.find(value => value.id === renamed.get(normalize(name)))?.name ?? name;
      const channel = category ? findNamed(channels.filter(value => value.type === 4), current, "category") : findNamed(channels, current, "channel", value => value.type !== 4);

      if ((channel.guild_id !== undefined && channel.guild_id !== env.DISCORD_GUILD_ID) || (category && channel.type !== 4)) throw new AdminPlanError(`${name} is not a category in this server.`);

      return channel;
    };

    const memberTarget = (name: string): Effect.Effect<Target, D1Failed, AdminPlanStore | R> => {
      const known = members.get(name);

      return known !== undefined ? Effect.succeed(known) : findMember(env, transport, name);
    };

    const roleTarget = (name: string, overwrite = false) => {
      const role = /^(?:@everyone|everyone)$/iu.test(name) ? live.roles.find(role => role.id === env.DISCORD_GUILD_ID) : findNamed(live.roles, name, "role");

      if (!role) throw new AdminPlanError("I cannot find the @everyone role.");

      if (!(relaxed && overwrite)) safeRole(env, role, live.highest);

      return role;
    };

    for (const operation of operations) {
      if (operation.kind === "channel_access") {
        const expanded = yield* tryPlanSync("discord-admin-plan.accessSteps", () =>
          accessSteps(operation, operation.channels.map(name => findChannel(name)), operation.roles.map(name => roleTarget(name, true))));

        steps.push(...expanded);
        continue;
      }

      const resolved: MutableStep = { operation, channels: [], roles: [], members: [] };

      const addChannel = (name: string, category = false) => { resolved.channels.push({ id: findChannel(name, category).id, name }); };

      const addRole = (name: string, overwrite = false) => {
        const role = roleTarget(name, overwrite);
        resolved.roles.push({ id: role.id, name });

        return role;
      };

      yield* tryPlanSync("discord-admin-plan.resolveTargets", () => {
        if ("channel" in operation) addChannel(operation.channel);

        if ("parent" in operation && operation.parent !== null && operation.parent !== undefined) addChannel(operation.parent, true);

        if ("role" in operation && addRole(operation.role).id === env.DISCORD_GUILD_ID) throw new AdminPlanError("I can change @everyone only in channel permissions.");
      });

      if ("member" in operation) resolved.members.push(yield* memberTarget(operation.member));

      if (operation.kind === "channel_permissions") {
        yield* tryPlanSync("discord-admin-plan.resolvePermissionTargets", () => {
          for (const name of operation.channels) addChannel(name);

          for (const name of operation.roles) addRole(name, true);
        });

        for (const name of operation.members) resolved.members.push(yield* memberTarget(name));
      }

      yield* tryPlanSync("discord-admin-plan.resolveOperation", () => {
        if (operation.kind === "channel_create" && operation.private_to_roles) {
          for (const name of operation.private_to_roles) {
            const role = addRole(name, true);

            if (role.id === env.DISCORD_GUILD_ID) throw new AdminPlanError("A private channel cannot include @everyone.");
          }
        }

        if (operation.kind === "role_create" && /^(?:gm|guild master)$/iu.test(operation.name)) throw new AdminPlanError("I cannot create a GM role.");

        if (operation.kind === "role_create" && live.roles.some(role => role.name.toLowerCase() === operation.name.toLowerCase())) throw new AdminPlanError(`A role named ${operation.name} already exists. I did not create another one.`);

        if (operation.kind === "role_update" && operation.name && /^(?:gm|guild master)$/iu.test(operation.name)) throw new AdminPlanError("I cannot change a role to GM.");

        if (operation.kind === "guild_settings") {
          if (operation.system_channel) addChannel(operation.system_channel);

          if (operation.afk_channel) addChannel(operation.afk_channel);
        }
      });

      if (operation.kind === "member_roles") {
        const meta = yield* tryPlanSync("discord-admin-plan.memberRoleMeta", () => {
          const member = resolved.members[0];
          const role = resolved.roles[0];

          if (!member || !role) throw new AdminPlanError("The member or role is missing.");
          const crews = crewRoles(env);

          if (crews.kind === "on" && Object.values(crews.roles).includes(role.id)) throw new AdminPlanError("The Onyx and Amber crew roles follow the crew in the guild record. Use set_member_crew (or /officer members crew) to change a member's crew. I did not change the role.");
          const ranks = rankRoleMap(env);
          const configuredRankIds = Object.values(decodeRoleMap(JSON.parse(env.DISCORD_RANK_ROLE_IDS ?? "{}")));
          const duties = decodeRoleMap(JSON.parse(env.DISCORD_DUTY_ROLE_IDS ?? "{}"));
          const characters = { ...decodeRoleMap(JSON.parse(env.DISCORD_CLASS_ROLE_IDS ?? "{}")), ...decodeRoleMap(JSON.parse(env.DISCORD_RAID_ROLE_IDS ?? "{}")) };
          const rankCode = [...(ranks ?? [])].find(([, id]) => id === role.id)?.[0];
          const duty = Object.entries(duties).find(([, id]) => id === role.id)?.[0];
          const character = Object.values(characters).includes(role.id);

          return { member, role, configuredRankIds, rankCode, duty, character };
        });

        const { member, role, configuredRankIds, rankCode, duty, character } = meta;

        if (rankCode !== undefined || duty !== undefined || character) {
          const cached = rosterStates.get(member.id);
          let current: Roster;

          if (cached !== undefined) {
            current = cached;
          } else {
            const lookup = yield* store.readMemberRoster(member.id);

            if (lookup === null) {
              if (rankCode !== "member" || operation.mode !== "give") return yield* Effect.fail(failPlan("discord-admin-plan.memberRole", new AdminPlanError("This member has no roster record. Give the Member rank first, or ask the GM to set up the roster.")));
              yield* checkNewRosterMember(env, transport, member.id, read).pipe(planFailed("discord-admin-plan.checkNewRosterMember"));
              resolved.owner = { kind: "member_create", before: null, member };
              rosterStates.set(member.id, { id: member.id, display_name: member.name, rank: "member", founding: 0, duties: "[]" });
              steps.push(resolved);
              continue;
            }

            if (lookup.status === "departed") return yield* Effect.fail(failPlan("discord-admin-plan.memberRole", new AdminPlanError("This member has a departed roster record. Ask the GM to restore it before changing roster roles.")));
            current = {
              id: lookup.row.id,
              display_name: lookup.row.display_name,
              rank: lookup.row.rank,
              founding: lookup.row.founding,
              duties: lookup.row.duties,
            };
          }

          if (rankCode !== undefined) {
            const next = yield* tryPlanSync("discord-admin-plan.memberRank", () => {
              const canonical = [...roleRanks].find(([, code]) => code === rankCode)?.[0];
              const computed = memberRoleState(current, { role: canonical ?? operation.role, mode: operation.mode });

              if (computed === null) throw new AdminPlanError("I cannot change the GM rank.");

              if (operation.mode === "remove" && computed.rank === current.rank && computed.founding === current.founding) throw new AdminPlanError(`${member.name} already does not have the ${role.name} role.`);

              return computed;
            });

            resolved.owner = { kind: "rank", before: current, ...next };
            rosterStates.set(member.id, { ...current, ...next });
          } else if (duty !== undefined) {
            const next = yield* tryPlanSync("discord-admin-plan.memberDuty", () => {
              const code = decodeKnownDuty(duty);
              const held = new Set(decodeKnownDuties(JSON.parse(current.duties)));

              if (operation.mode === "give") held.add(code);
              else held.delete(code);

              return JSON.stringify([...held]);
            });

            resolved.owner = { kind: "duty", before: current, duties: next };
            rosterStates.set(member.id, { ...current, duties: next });
          } else {
            if (memberRoleConfig(env) === null) return yield* Effect.fail(failPlan("discord-admin-plan.memberRole", new AdminPlanError("The class and combat role maps need repair before this change.")));
            const mains = yield* store.listActiveMainCharacters(member.id);
            const [onlyMain] = mains;

            if (mains.length !== 1 || onlyMain === undefined) return yield* Effect.fail(failPlan("discord-admin-plan.memberRole", new AdminPlanError("The member needs exactly one active main character before this change.")));

            if (yield* store.hasRoleOverride(member.id)) {
              return yield* Effect.fail(failPlan("discord-admin-plan.memberRole", new AdminPlanError("Saved roles need a main character choice first. Set the main character class and combat role, then ask again.")));
            }

            const main = yield* onlyMain;
            resolved.owner = { kind: "character", before: current, characterBefore: main, characterAfter: main };
          }
        } else if (configuredRankIds.includes(role.id) || [...roleRanks.keys()].some(name => normalize(name) === normalize(operation.role))) {
          return yield* Effect.fail(failPlan("discord-admin-plan.memberRole", new AdminPlanError("The rank role map needs repair before this change.")));
        }
      }

      const futureId = `new:${steps.length}`;

      if (operation.kind === "channel_create") channels.push({ id: futureId, name: operation.name, type: { text: 0, voice: 2, category: 4, announcement: 5, stage: 13, forum: 15 }[operation.type], permission_overwrites: [] });

      if (operation.kind === "role_create") live.roles.push({ id: futureId, name: operation.name, managed: false, position: 1, permissions: "0" });

      if (operation.kind === "channel_rename") {
        const changed = channels.find(channel => channel.id === resolved.channels[0]?.id);

        if (changed) {
          renamed.set(normalize(changed.name), changed.id);
          changed.name = operation.name;
        }
      }

      if (operation.kind === "role_update" && operation.name) {
        const changed = live.roles.find(role => role.id === resolved.roles[0]?.id);

        if (changed) changed.name = operation.name;
      }

      steps.push(resolved);
    }

    yield* tryPlanSync("discord-admin-plan.planCharacterRoles", () => planCharacterRoles(env, steps));

    return { kind: "operations", steps };
  });
}

function planCharacterRoles(env: DiscordAdminEnv, steps: MutableStep[]): void {
  const config = memberRoleConfig(env);

  if (config === null) return;
  const members = new Set(steps.flatMap(step => step.owner?.kind === "character" ? [step.owner.before.id] : []));

  for (const member of members) {
    const choices = steps.filter(step => step.owner?.kind === "character" && step.owner.before.id === member);
    const first = choices[0]?.owner;

    if (first?.kind !== "character" || first.characterBefore === undefined) continue;
    const before = first.characterBefore;

    const gives = (map: Readonly<Record<string, string>>) => new Set(choices.flatMap(step => {
      if (step.operation.kind !== "member_roles" || step.operation.mode !== "give") return [];

      return Object.entries(map).flatMap(([code, id]) => id === step.roles[0]?.id ? [code] : []);
    }));

    const classes = gives(config.classes);
    const roles = gives(config.raids);

    if (classes.size > 1 || roles.size > 1) throw new AdminPlanError("Choose one class and one combat role for the main character.");
    const className = [...classes][0] ?? before.class.trim().toLowerCase();

    const supported = new Set(classSpecs(className).flatMap(spec => {
      const role = specRole(className, spec);

      return role === undefined && className === "druid" && spec === "feral" ? ["tank", "melee"] : role === undefined ? [] : [role];
    }));

    const role = [...roles][0] ?? (supported.has(before.role) ? before.role : supported.size === 1 ? [...supported][0] : undefined);

    if (role === undefined || !supported.has(role)) throw new AdminPlanError("Choose a combat role that this class can play. Give that role with the class change.");

    const retainedSpec = before.class.trim().toLowerCase() === className && classSpecs(className).includes(before.spec.toLowerCase())
      && (specRole(className, before.spec.toLowerCase()) === role || className === "druid" && before.spec.toLowerCase() === "feral" && ["tank", "melee"].includes(role));

    const after = { id: before.id, class: className, spec: retainedSpec ? before.spec : "", role };

    for (const step of choices) {
      if (step.operation.kind === "member_roles" && step.operation.mode === "remove"
        && [config.classes[className], config.raids[role]].includes(step.roles[0]?.id)) {
        throw new AdminPlanError("The main character needs a class and a combat role. Give a replacement before removing the current role.");
      }
    }

    for (const [index, step] of choices.entries()) {
      if (step.owner?.kind !== "character") continue;
      step.owner = { ...step.owner, characterBefore: index === 0 ? before : after, characterAfter: after };
    }
  }
}

const named = (targets: readonly Target[], name: string) => {
  const target = targets.find(target => target.name === name);

  if (!target) throw new AdminPlanError(`The approved target ${name} is missing.`);

  return target.id;
};

export function describeDiscordAdmin(plan: DiscordAdminPlan): string {
  return plan.steps.map((step, index) => {
    const op = step.operation;

    const text = Match.value(op).pipe(
      Match.discriminator("kind")("role_create", "role_update", current => {
        const fields: string[] = [];

        if (current.name !== undefined) fields.push(`name ${current.name}`);

        if (current.color !== undefined) fields.push(`color #${current.color.toString(16).padStart(6, "0")}`);

        if (current.hoist !== undefined) fields.push(`show separately ${current.hoist ? "yes" : "no"}`);

        if (current.mentionable !== undefined) fields.push(`allow mentions ${current.mentionable ? "yes" : "no"}`);

        if (current.add_permissions !== undefined) fields.push(`add permissions ${current.add_permissions.join(", ") || "none"}`);

        if (current.remove_permissions !== undefined) fields.push(`remove permissions ${current.remove_permissions.join(", ") || "none"}`);

        return `${current.kind === "role_create" ? "Create role" : `Update role ${current.role}`}: ${fields.join("; ")}.`;
      }),
      Match.discriminatorsExhaustive("kind")({
        channel_permissions: current => accessDescription(current),
        channel_topic: current => `Set #${current.channel} topic to: ${current.topic}`,
        channel_rename: current => `Rename #${current.channel} to ${current.name}.`,
        channel_create: current => `Create ${current.type} channel ${current.name}${current.parent ? ` in ${current.parent}` : ""}.${current.private_to_roles ? ` Private to ${current.private_to_roles.join(", ")}; server administrators can still view it.` : ""}`,
        channel_move: current => `Move #${current.channel}${current.parent !== undefined ? ` to ${current.parent ?? "no category"}` : ""}${current.position !== undefined ? ` at position ${current.position}` : ""}.`,
        channel_delete: current => `Permanently delete #${current.channel}. This cannot be undone.`,
        message_pin: current => `${current.mode === "pin" ? "Pin" : "Unpin"} message ${current.message} in #${current.channel}.`,
        role_delete: current => `Permanently delete role ${current.role}.`,
        member_roles: current => {
          if (step.owner?.kind === "member_create") return `Create a roster record for ${current.member} with the Member rank. Discord will match the roster. Creating this record cannot be undone.`;

          if (step.owner?.kind === "rank") return `Set ${current.member} to rank ${step.owner.rank}, founding mark ${step.owner.founding === 1 ? "on" : "off"}. Keep duties. Discord will match the roster.`;

          if (step.owner?.kind === "character" && step.owner.characterAfter !== undefined) return `Set ${current.member} main character to ${step.owner.characterAfter.class}, ${step.owner.characterAfter.role}, spec ${step.owner.characterAfter.spec || "unknown"}. Discord will match on the next role check.`;

          return `${current.mode} role ${current.role} ${current.mode === "give" ? "to" : "from"} ${current.member}.${step.owner ? " Save the role choice; Discord will match on the next role check." : ""}`;
        },
        member_nickname: current => `Set ${current.member}'s nickname to ${current.nickname ?? "their username"}.`,
        member_timeout: current => `Moderation: ${current.minutes === 0 ? "remove timeout for" : `time out for ${current.minutes} minutes:`} ${current.member}.`,
        member_kick: current => `Moderation: kick ${current.member} from the server.`,
        member_ban: current => `Moderation: ban ${current.member}. Delete their messages from the last ${current.delete_message_seconds} seconds.`,
        guild_settings: current => {
          const fields: string[] = [];

          if (current.name !== undefined) fields.push(`name ${current.name}`);

          if (current.description !== undefined) fields.push(`description ${current.description ?? "none"}`);

          if (current.system_channel !== undefined) fields.push(`system channel ${current.system_channel ?? "none"}`);

          if (current.afk_channel !== undefined) fields.push(`AFK channel ${current.afk_channel ?? "none"}`);

          if (current.verification_level !== undefined) fields.push(`verification level ${current.verification_level}`);

          if (current.default_notifications !== undefined) fields.push(`default notifications ${current.default_notifications === 0 ? "all messages" : "mentions only"}`);

          return `Change server settings: ${fields.join("; ")}.`;
        },
      }),
    );

    return `${index + 1}. ${text}`;
  }).join("\n");
}

export const validateAdminStep = <R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, step: Step, relaxed = false): Effect.Effect<void, Error, R> =>
  Effect.gen(function* () {
    const fresh = freshDiscordReads(transport);

    for (const target of step.channels) {
      const read = yield* adminRead(env, fresh, `/channels/${target.id}`, decodeChannel).pipe(
        Effect.map(Option.some),
        Effect.catch(error => error instanceof AdminHttpError && error.status === 404 && step.operation.kind === "channel_delete" ? Effect.succeed(Option.none()) : Effect.fail(error)),
      );

      if (Option.isNone(read)) continue;
      const channel = read.value;

      if (step.operation.kind === "channel_delete" && step.expectedName !== undefined && normalize(channel.name) !== normalize(step.expectedName)) return yield* Effect.fail(new AdminPlanError(`The channel is now named ${channel.name}. It changed after you read it. I did not delete it.`));

      if (channel.id !== target.id || channel.guild_id !== env.DISCORD_GUILD_ID) return yield* Effect.fail(new AdminPlanError("The channel is no longer in this server."));
    }

    if (step.roles.length > 0) {
      const live = yield* fetchLive(env, fresh);

      yield* guarded(() => {
        for (const target of step.roles) {
          const role = live.roles.find(role => role.id === target.id);

          if (!role && step.operation.kind === "role_delete") continue;

          if (!role) throw new AdminPlanError(`Role ${target.name} no longer exists.`);

          if (step.operation.kind === "role_delete" && step.expectedName !== undefined && normalize(role.name) !== normalize(step.expectedName)) throw new AdminPlanError(`The role is now named ${role.name}. It changed after you read it. I did not delete it.`);

          if (!(relaxed && ["channel_permissions", "channel_create"].includes(step.operation.kind))) safeRole(env, role, live.highest);

          if (step.operation.kind === "member_roles" && step.operation.mode === "give" && holdsAdministrator(role.permissions)) throw new AdminPlanError(`The role ${role.name} has the Administrator permission. I never give it.`);
        }
      });
    }
  });

export function validateCharacterRoles<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, step: Step, character: { readonly class: string; readonly role: string }, officer: string, authority?: AdminAuthority): Effect.Effect<void, D1Failed, AdminPlanStore | R> {
  const config = memberRoleConfig(env);

  if (config === null || step.operation.kind !== "member_roles") return Effect.fail(failPlan("discord-admin-plan.validateCharacterRoles", new AdminPlanError("The class and combat role maps need repair before this change.")));
  const roles = [[character.class.trim().toLowerCase(), config.classes], [character.role, config.raids]] as const;
  const targets: { readonly id: string; readonly name: string }[] = [];

  for (const [name, map] of roles) {
    const id = Object.hasOwn(map, name) ? map[name] : undefined;

    if (id === undefined) return Effect.fail(failPlan("discord-admin-plan.validateCharacterRoles", new AdminPlanError("The main character has an unknown class or combat role.")));
    targets.push({ id, name });
  }

  const grant: Step = { ...step, operation: { ...step.operation, mode: "give" }, roles: targets };

  return Effect.gen(function* () {
    yield* validateAdminStep(env, transport, grant, authority === "officer").pipe(planFailed("discord-admin-plan.validateAdminStep"));
    yield* validateCallerAdminStep(env, transport, grant, officer, authority);
  });
}

type ChannelMoveBody = { id: string; parent_id?: string | null; position?: number }

type ChannelCreateBody = { name: string; type: number; parent_id?: string | null; permission_overwrites?: { id: string; type: number; allow: string; deny: string }[] }

type RoleUpdateBody = { name?: string; color?: number; hoist?: boolean; mentionable?: boolean; permissions?: string }

type GuildUpdateBody = { name?: string; description?: string | null; system_channel_id?: string | null; afk_channel_id?: string | null; verification_level?: number; default_message_notifications?: number }

export function applyAdminStep<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, step: Step, input: { message: string; index: number; officer: string; now: string; guard: Effect.Effect<void, D1Failed, AdminStore>; writer: JournalWriter; authority?: AdminAuthority }): Effect.Effect<string | null, D1Failed, AdminPlanApplyStores | R> {
  return Effect.gen(function* () {
    const store = yield* AdminPlanStore;
    const fresh = freshDiscordReads(transport);
    const op = step.operation;
    const guild = `/guilds/${env.DISCORD_GUILD_ID}`;
    const channelId = (name: string) => named(step.channels, name);
    const roleId = (name: string) => named(step.roles, name);
    const memberId = (name: string) => named(step.members, name);

    let action = 0;

    const request = (path: string, method: string, body?: Schema.Json): Effect.Effect<Response, D1Failed, AdminPlanApplyStores | R> =>
      Effect.gen(function* () {
        yield* input.guard;
        yield* validateAdminStep(env, fresh, step, input.authority === "officer").pipe(planFailed("discord-admin-plan.validateAdminStep"));
        yield* validateCallerAdminStep(env, fresh, step, input.officer, input.authority);

        return yield* recordedAdminDiscord(env, fresh, { message: input.message, index: input.index, action: action++, writer: input.writer }, path, method, body);
      });

    return yield* Match.value(op).pipe(
      Match.withReturnType<Effect.Effect<string | null, D1Failed, AdminPlanApplyStores | R>>(),
      Match.discriminator("kind")("role_create", "role_update", currentOp => Effect.gen(function* () {
        const body: RoleUpdateBody = {};

        if (currentOp.name !== undefined) body.name = currentOp.name;

        if (currentOp.color !== undefined) body.color = currentOp.color;

        if (currentOp.hoist !== undefined) body.hoist = currentOp.hoist;

        if (currentOp.mentionable !== undefined) body.mentionable = currentOp.mentionable;

        const targetRoleId = currentOp.kind === "role_update" ? yield* tryPlanSync("discord-admin-plan.roleId", () => roleId(currentOp.role)) : null;

        if (currentOp.add_permissions !== undefined || currentOp.remove_permissions !== undefined) {
          const current = currentOp.kind === "role_create"
            ? 0n
            : BigInt((yield* fetchLive(env, freshDiscordReads(fresh)).pipe(planFailed("discord-admin-plan.liveRoles"))).roles.find(role => role.id === targetRoleId)?.permissions ?? "0");

          body.permissions = String((current | permissionMask(currentOp.add_permissions ?? [])) & ~permissionMask(currentOp.remove_permissions ?? []));
        }

        const response = yield* request(`${guild}/roles${targetRoleId !== null ? `/${targetRoleId}` : ""}`, currentOp.kind === "role_create" ? "POST" : "PATCH", body);

        if (currentOp.kind === "role_create") return (yield* decoded(decodeIdObject)(response).pipe(planFailed("discord-admin-plan.decodeId"))).id;

        return null;
      })),
      Match.discriminatorsExhaustive("kind")({
        channel_permissions: currentOp => Effect.gen(function* () {
          for (const name of currentOp.channels) {
            const id = yield* tryPlanSync("discord-admin-plan.channelId", () => channelId(name));

            for (const target of [...step.roles.map(role => ({ ...role, type: 0 })), ...step.members.map(member => ({ ...member, type: 1 }))]) {
              const channel = yield* adminRead(env, fresh, `/channels/${id}`, decodeChannel).pipe(planFailed("discord-admin-plan.readChannel"));
              const held = channel.permission_overwrites.find(item => item.id === target.id && item.type === target.type) ?? { allow: "0", deny: "0" };
              yield* request(`/channels/${id}/permissions/${target.id}`, "PUT", { ...permissionOverwrite(held, currentOp), type: target.type });
            }
          }

          return null;
        }),
        channel_topic: currentOp => Effect.flatMap(tryPlanSync("discord-admin-plan.channelId", () => channelId(currentOp.channel)), id => request(`/channels/${id}`, "PATCH", { topic: currentOp.topic }).pipe(Effect.as(null))),
        channel_rename: currentOp => Effect.flatMap(tryPlanSync("discord-admin-plan.channelId", () => channelId(currentOp.channel)), id => request(`/channels/${id}`, "PATCH", { name: currentOp.name }).pipe(Effect.as(null))),
        channel_delete: currentOp => Effect.flatMap(tryPlanSync("discord-admin-plan.channelId", () => channelId(currentOp.channel)), id => request(`/channels/${id}`, "DELETE").pipe(Effect.as(null))),
        message_pin: currentOp => Effect.flatMap(tryPlanSync("discord-admin-plan.channelId", () => channelId(currentOp.channel)), id => request(`/channels/${id}/messages/pins/${currentOp.message}`, currentOp.mode === "pin" ? "PUT" : "DELETE").pipe(Effect.as(null))),
        channel_move: currentOp => Effect.gen(function* () {
          const body = yield* tryPlanSync("discord-admin-plan.channelMove", (): ChannelMoveBody => {
            const next: ChannelMoveBody = { id: channelId(currentOp.channel) };

            if (currentOp.parent !== undefined) next.parent_id = currentOp.parent === null ? null : channelId(currentOp.parent);

            if (currentOp.position !== undefined) next.position = currentOp.position;

            return next;
          });

          yield* request(`${guild}/channels`, "PATCH", [body]);

          return null;
        }),
        channel_create: currentOp => Effect.gen(function* () {
          const body = yield* tryPlanSync("discord-admin-plan.channelCreate", (): ChannelCreateBody => {
            const types = { text: 0, voice: 2, category: 4, announcement: 5, stage: 13, forum: 15 };
            const next: ChannelCreateBody = { name: currentOp.name, type: types[currentOp.type] };

            if (currentOp.parent !== undefined) next.parent_id = currentOp.parent === null ? null : channelId(currentOp.parent);

            if (currentOp.private_to_roles) next.permission_overwrites = [{ id: env.DISCORD_GUILD_ID, type: 0, allow: "0", deny: "1024" }, ...step.roles.map(role => ({ id: role.id, type: 0, allow: "1024", deny: "0" }))];

            return next;
          });

          const response = yield* request(`${guild}/channels`, "POST", body);

          return (yield* decoded(decodeIdObject)(response).pipe(planFailed("discord-admin-plan.decodeId"))).id;
        }),
        role_delete: currentOp => Effect.flatMap(tryPlanSync("discord-admin-plan.roleId", () => roleId(currentOp.role)), id => request(`${guild}/roles/${id}`, "DELETE").pipe(Effect.as(null))),
        member_roles: currentOp => Effect.gen(function* () {
          const owner = step.owner;

          if (!owner) {
            const path = yield* tryPlanSync("discord-admin-plan.memberRolePath", () => `${guild}/members/${memberId(currentOp.member)}/roles/${roleId(currentOp.role)}`);
            yield* request(path, currentOp.mode === "give" ? "PUT" : "DELETE");

            return null;
          }

          if (owner.kind === "character" && (owner.characterBefore === undefined || owner.characterAfter === undefined)) {
            return yield* Effect.fail(failPlan("discord-admin-plan.applyMemberRoles", new AdminPlanError("This old role plan needs a new request before it can change the main character.")));
          }

          yield* input.guard;
          yield* validateCallerAdminStep(env, fresh, step, input.officer, input.authority);

          if (!store.supportsBatch) return yield* Effect.fail(failPlan("discord-admin-plan.applyMemberRoles", new AdminPlanError("D1 batch support is required.")));

          const commitRosterChange = (change: RosterOwnerChange, updatedAt: string): Effect.Effect<void, D1Failed, AdminPlanStore | OperationJournalStore> =>
            Effect.gen(function* () {
              const outcome = yield* store.commitRosterChange({ message: input.message, step: input.index, writer: input.writer, updatedAt, change });

              if (outcome === "batch_required") return yield* Effect.fail(failPlan("discord-admin-plan.commitRosterChange", new AdminPlanError("D1 batch support is required.")));

              if (outcome !== "committed") {
                if (!(yield* writerHolds(input.writer))) return yield* Effect.fail(failPlan("discord-admin-plan.commitRosterChange", new FencedWrite()));

                return yield* Effect.fail(failPlan("discord-admin-plan.commitRosterChange", new AdminPlanError("The member changed after approval. Ask again.")));
              }
            });

          if (owner.kind === "member_create") {
            if (yield* store.memberExists(owner.member.id)) return yield* Effect.fail(failPlan("discord-admin-plan.applyMemberRoles", new AdminPlanError("The member changed after approval. Ask again.")));
            yield* recordAdminOwner(input, owner);

            yield* commitRosterChange({ kind: "member_create", id: owner.member.id, displayName: owner.member.name, officer: input.officer, now: input.now }, input.now);

            return null;
          }

          const before = owner.before;
          const activeCurrent = yield* store.readActiveMemberRoster(before.id);

          const current = activeCurrent === null
            ? yield* tryPlanSync("discord-admin-plan.decodeRoster", () => decodeRoster(null))
            : activeCurrent;

          if (current.rank !== before.rank || current.founding !== before.founding || current.duties !== before.duties) {
            return yield* Effect.fail(failPlan("discord-admin-plan.applyMemberRoles", new AdminPlanError("The member changed after approval. Ask again.")));
          }

          if (owner.kind === "character") {
            const afterChar = yield* tryPlanSync("discord-admin-plan.decodeMainCharacter", () => decodeMainCharacter(owner.characterAfter));
            yield* validateCharacterRoles(env, fresh, step, afterChar, input.officer, input.authority);
          }

          yield* recordAdminOwner(input, owner);

          let change: RosterOwnerChange;

          if (owner.kind === "rank") {
            change = { kind: "rank", before, rank: owner.rank, founding: owner.founding, officer: input.officer, now: input.now };
          } else if (owner.kind === "duty") {
            change = { kind: "duty", before, duties: owner.duties };
          } else {
            const prior = yield* tryPlanSync("discord-admin-plan.decodeMainCharacter", () => decodeMainCharacter(owner.characterBefore));
            const next = yield* tryPlanSync("discord-admin-plan.decodeMainCharacter", () => decodeMainCharacter(owner.characterAfter));
            change = { kind: "character", before, prior, next };
          }

          yield* commitRosterChange(change, new Date().toISOString());

          return null;
        }),
        member_nickname: currentOp => Effect.flatMap(tryPlanSync("discord-admin-plan.memberId", () => memberId(currentOp.member)), id => request(`${guild}/members/${id}`, "PATCH", { nick: currentOp.nickname }).pipe(Effect.as(null))),
        member_timeout: currentOp => Effect.flatMap(tryPlanSync("discord-admin-plan.memberId", () => memberId(currentOp.member)), id => request(`${guild}/members/${id}`, "PATCH", { communication_disabled_until: currentOp.minutes === 0 ? null : new Date(Date.parse(input.now) + currentOp.minutes * 60000).toISOString() }).pipe(Effect.as(null))),
        member_kick: currentOp => Effect.flatMap(tryPlanSync("discord-admin-plan.memberId", () => memberId(currentOp.member)), id => request(`${guild}/members/${id}`, "DELETE").pipe(Effect.as(null))),
        member_ban: currentOp => Effect.flatMap(tryPlanSync("discord-admin-plan.memberId", () => memberId(currentOp.member)), id => request(`${guild}/bans/${id}`, "PUT", { delete_message_seconds: currentOp.delete_message_seconds }).pipe(Effect.as(null))),
        guild_settings: currentOp => Effect.gen(function* () {
          const body = yield* tryPlanSync("discord-admin-plan.guildSettings", (): GuildUpdateBody => {
            const next: GuildUpdateBody = {};

            if (currentOp.name !== undefined) next.name = currentOp.name;

            if (currentOp.description !== undefined) next.description = currentOp.description;

            if (currentOp.system_channel !== undefined) next.system_channel_id = currentOp.system_channel === null ? null : channelId(currentOp.system_channel);

            if (currentOp.afk_channel !== undefined) next.afk_channel_id = currentOp.afk_channel === null ? null : channelId(currentOp.afk_channel);

            if (currentOp.verification_level !== undefined) next.verification_level = currentOp.verification_level;

            if (currentOp.default_notifications !== undefined) next.default_message_notifications = currentOp.default_notifications;

            return next;
          });

          yield* request(guild, "PATCH", body);

          return null;
        }),
      }),
    );
  });
}
