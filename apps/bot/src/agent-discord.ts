import type { DiscordFetch } from "@tiger/core/discord";
import type { BotOperation } from "./operation-layer.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { audienceCovers, privacyForAudience, type ChannelAudience, type PrivacyClass } from "./agent-tool-registry.ts";
import { resolveChannelAudience, type ChannelAudienceEnv } from "./channel-posts.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { Snowflake } from "./capabilities/discord-id.ts";
import { guildMembersPagePath } from "./capabilities/discord-member-pagination.ts";
import {
  channelMessages, channelPermissionsAction, DiscordReadRefusal, DiscordReads, findDiscordMemberAction,
  guildMembersPage, listChannelsAction, listRolesAction, readChannelMessagesAction, recentAdminChangesAction, type DiscordReadRefusalReason,
} from "./capabilities/discord-reads.ts";
import { isLeaseStop, LeaseLost } from "./capabilities/lease.ts";
import type { Operation } from "./capabilities/contract.ts";
import { discordAdminPlanSchema, discordCaller, liveServer, readCallerServer, requireDiscordOfficer, type LiveServer } from "./discord-admin-plan.ts";
import { AdminHttpError, AdminPlanError } from "./discord-admin-http.ts";
import type { DiscordAdminEnv } from "./discord-admin.ts";
import { permissionFlags } from "./discord-admin-operations.ts";
import { channelPermissions } from "./discord-permissions.ts";
import { rankRoleMap } from "./rank-role-sync.ts";
import { AdminHistoryStore } from "./stores/admin-history-store.ts";
import { AdminPlanStore } from "./stores/admin-plan-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { toolFailure } from "./store-effects.ts";
import { MemberKeyStore } from "./stores/member-key-store.ts";
import { levelNumber, levelsObservedAt } from "./agent-attendance-history.ts";
import { adminRead, discordFailed } from "./discord-calls.ts";

const decodePlanOption = Schema.decodeUnknownOption(discordAdminPlanSchema, strictFields);

const decodeMemberRoles = Schema.decodeUnknownSync(Schema.Struct({ roles: Schema.Array(Snowflake) }));

const decodeGuildMembersPage = Schema.decodeUnknownSync(guildMembersPage);

const decodeChannelMessages = Schema.decodeUnknownSync(channelMessages);

export function permissionNames(bits: string): string[] {
  const names = new Map<number, string>();

  for (const [name, bit] of Object.entries(permissionFlags)) if (!["view", "send", "history", "reactions", "embeds", "attachments"].includes(name)) names.set(bit, name);

  return [...names].flatMap(([bit, name]) => (BigInt(bits) & (1n << BigInt(bit))) !== 0n ? [name] : []);
}

const refusing = <A, R>(reason: DiscordReadRefusalReason, program: Effect.Effect<A, unknown, R>): Operation<A, DiscordReadRefusal, R> => program.pipe(
  Effect.catchCause(cause => {
    const error = Cause.squash(cause);
    const failure = toolFailure(error);

    if (failure instanceof AdminPlanError) return Effect.fail(new DiscordReadRefusal({ reason, message: failure.message }));

    if (failure instanceof LeaseLost) return Effect.fail(failure);

    return error instanceof D1Failed ? Effect.fail(error) : Effect.die(error);
  }),
);

function requireOfficerRank(requester: string): Effect.Effect<void, D1Failed, AdminPlanStore> {
  return Effect.flatMap(Effect.flatMap(AdminPlanStore, store => store.readActiveMemberRank(requester)), rank =>
    rank === null || !["gm", "officer"].includes(rank)
      ? Effect.fail(new D1Failed({ operation: "agent-discord.requireOfficerRank", cause: new AdminPlanError("Only a current officer or the GM can use this Discord tool.") }))
      : Effect.void);
}

export function requireOfficer<R>(env: DiscordAdminEnv, transport: DiscordFetch<R>, requester: string): Effect.Effect<LiveServer, D1Failed, AdminPlanStore | R> {
  return Effect.gen(function* () {
    yield* requireOfficerRank(requester);

    return yield* Effect.gen(function* () {
      const server = yield* liveServer(env, transport);
      const caller = yield* discordCaller(env, transport, requester, server.roles);
      yield* Effect.try({ try: () => { requireDiscordOfficer(env, caller); }, catch: cause => cause });

      return server;
    }).pipe(Effect.mapError(cause => new D1Failed({ operation: "agent-discord.requireOfficer", cause })));
  });
}

const READ_MESSAGES = 1024n | 65536n;

export type DiscordReadEnv = DiscordAdminEnv & Partial<Pick<ChannelAudienceEnv, "DISCORD_GM_ROLE_ID" | "DISCORD_SURVEY_BOT_ROLE_ID" | "DISCORD_CHIEF_OF_STAFF_CHANNEL_ID">>;

export interface DiscordReadContext {
  readonly dm?: boolean | undefined;
  readonly audience?: ChannelAudience | undefined;
  readonly channelId?: string | undefined;
  readonly onPrivacy?: ((privacy: PrivacyClass | "channel") => void) | undefined;
}

export function discordReadServices(env: DiscordReadEnv, transport: DiscordFetch<BotOperation>, requester: string, context?: DiscordReadContext): Context.Context<DiscordReads> {
  const discord = <A>(operation: string, path: string, decode: (body: Schema.Json) => A) => adminRead(env, transport, path, decode).pipe(discordFailed(operation));

  return Context.make(DiscordReads, {
    guildId: env.DISCORD_GUILD_ID,
    requester,
    rankKeys: () => new Map([...rankRoleMap(env) ?? []].map(([key, id]) => [id, key])),
    officerServer: () => refusing("officer_server", requireOfficer(env, transport, requester)),
    readableServer: () => refusing("readable_server", readCallerServer(env, transport, requester, READ_MESSAGES)),
    permissionNames,
    channelBits: (server, channel, held, memberId) => channelPermissions(env.DISCORD_GUILD_ID, server.roles, channel, held, memberId),
    planOperations: operation => {
      const plan = decodePlanOption((() => { try { return JSON.parse(operation ?? "null"); } catch { return null; } })());

      return Option.isSome(plan) ? plan.value.steps.map(step => step.operation) : [];
    },
    memberRoles: memberId => Effect.map(discord("agent-discord.memberRoles", `/guilds/${env.DISCORD_GUILD_ID}/members/${memberId}`, decodeMemberRoles), member => member.roles),
    memberPage: after => discord("agent-discord.memberPage", guildMembersPagePath(env.DISCORD_GUILD_ID, after), decodeGuildMembersPage),
    rosterRanks: memberIds => Effect.flatMap(AdminHistoryStore, store => store.readRosterRanks(memberIds)),
    rosterMains: memberIds => Effect.gen(function* () {
      const [rows, levels] = yield* Effect.all([
        Effect.flatMap(AdminHistoryStore, store => store.readRosterMains(memberIds)),
        Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()),
      ], { concurrency: "unbounded" });

      return {
        levelsObservedAt: levelsObservedAt(levels),
        members: rows.map(({ id, rank, character, characterId }) => ({ id, rank, character, level: levelNumber(levels, characterId) })),
      };
    }),
    canReplyWithChannel: channelId => Effect.gen(function* () {
      if (context?.dm === true && context.onPrivacy === undefined) return true;

      const binding: ChannelAudienceEnv = { ...env, DISCORD_APPLICATION_ID: env.DISCORD_APPLICATION_ID ?? "" };

      const source = yield* resolveChannelAudience(binding, transport, channelId, "officers");
      context?.onPrivacy?.(privacyForAudience(source));

      if (context?.dm === true) return true;

      const reply = context?.audience ?? (context?.channelId === undefined ? "public" : yield* resolveChannelAudience(binding, transport, context.channelId, "public"));

      return audienceCovers(source, reply);
    }),
    messages: (channelId, limit, { before, after }) => {
      const range = before !== undefined ? `&before=${before}` : after !== undefined ? `&after=${after}` : "";

      return adminRead(env, transport, `/channels/${channelId}/messages?limit=${limit}${range}`, decodeChannelMessages).pipe(
        Effect.catch((error): Effect.Effect<"denied", Error> => error instanceof AdminHttpError && (error.status === 403 || error.status === 404) ? Effect.succeed("denied") : Effect.fail(error)),
        discordFailed("agent-discord.messages"),
      );
    },
    history: limit => Effect.gen(function*() {
      const server = refusing("history", Effect.flatMap(requireOfficerRank(requester), () => readCallerServer(env, transport, requester, READ_MESSAGES)));
      const saved = Effect.flatMap(AdminHistoryStore, store => store.readHistory(requester, limit));

      const [live, records] = yield* Effect.all([Effect.exit(server), Effect.exit(saved)], { concurrency: "unbounded" });

      if (Exit.isFailure(live) && isLeaseStop(live.cause)) return yield* Effect.failCause(live.cause);

      if (Exit.isFailure(records) && isLeaseStop(records.cause)) return yield* Effect.failCause(records.cause);

      if (Exit.isFailure(live)) return yield* Effect.failCause(live.cause);

      if (Exit.isFailure(records)) return yield* Effect.failCause(records.cause);

      return {
        readableChannels: live.value.channels.map(channel => channel.id),
        ownDmChannels: records.value.ownDmChannels,
        changes: records.value.changes,
        steps: records.value.steps,
      };
    }),
    failureReceipts: changeIds => Effect.flatMap(AdminHistoryStore, store => store.readFailureReceipts(changeIds)),
  });
}

export function discordReadTools(env: DiscordReadEnv, transport: DiscordFetch<BotOperation>, requester: string, context?: DiscordReadContext): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const services = discordReadServices(env, transport, requester, context);
  const provide = () => services;

  return [
    chatTool(listChannelsAction, provide),
    chatTool(listRolesAction, provide),
    chatTool(channelPermissionsAction, provide),
    chatTool(findDiscordMemberAction, provide),
    chatTool(readChannelMessagesAction, provide),
    chatTool(recentAdminChangesAction, provide),
  ];
}
