import { dieOnLeaseStop } from "./lease-stop.ts";
import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { KnownDuty } from "@tiger/core/duties";
import { toError } from "@tiger/core/error";
import { nonNegativeInt } from "@tiger/core/schema";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { AgentRunQuotaStore } from "./stores/agent-run-quota-store.ts";
import { BotLogStore, botEventText } from "./stores/bot-log-store.ts";
import { ChannelPostStore, channelPostFence } from "./stores/channel-post-store.ts";
import { logEffectRecovery, recoverEffectWith } from "./background-failures.ts";
import { D1Failed, tryD1Sync as tryPostSync, tryD1 as tryPost, d1Failure as failPost } from "./stores/d1.ts";
import type { BotOperation } from "./operation-layer.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { RequestStore } from "./stores/request-store.ts";
import {
  DISCORD_POST_MARKER_PREFIX,
  DiscordHttpError,
  discordMessagesPath,
  isDefiniteRefusalStatus,
  postOnce,
  PostOnceError,
  recoverPostOnce,
  type DiscordFetch,
  type DiscordMessagePayload,
  type DiscordMessageTransport,
} from "@tiger/core/discord";
import type { PostOnceFailureReason } from "@tiger/core/lifecycle/post-once";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { audienceCovers, type ChannelAudience } from "./agent-tool-registry.ts";
import { isDmChannel } from "./bot-dm.ts";
import { ChannelPostDrafts, MAX_TEXT, postToChannelAction, type DraftPreview, type TargetCheck } from "./capabilities/channel-posts.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { findLeaseLost, LeaseLost } from "./capabilities/lease.ts";
import { PrivacyLedger } from "./privacy-ledger.ts";
import { logBotEvent, memberLabel } from "./bot-log.ts";
import { commandReply, signCommandId, verifyCommandId, type CommandComponentInput } from "./command-context.ts";
import { AdminHttpError, adminDiscord } from "./discord-admin-http.ts";
import { channelPermissions } from "./discord-permissions.ts";
import {
  clearPostOnceAttempts,
  createHistoryReadabilityVerifier,
  isHistoryAccessStatus,
  postOnceLedger,
  recoveryMessageSchema,
} from "./discord-rest.ts";
import { decodeRoleMap } from "./member-roles.ts";
import { nonceFor } from "./nonce.ts";
import { sha256Hex } from "@tiger/core/crypto";
import { adminRead } from "./discord-calls.ts";

const SCOPE = "cpost";

export const CHANNEL_POST_LEASE_MS = 2 * 60_000;

const RECOVERY_BATCH_LIMIT = 50;

const ADMINISTRATOR = 1n << 3n;

const VIEW = 1n << 10n;

const SEND = 1n << 11n;

const MAX_MEMBER_OVERWRITE_LOOKUPS = 100;

const POSTABLE_TYPES = new Set([0, 5]);

const THREAD_TYPES = new Set([10, 11, 12]);

const OFFICER_DUTIES: readonly KnownDuty[] = ["raid_lead", "recruitment", "loot", "logistics"];

export interface ChannelAudienceEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_RANK_ROLE_IDS?: string | undefined;
  readonly DISCORD_DUTY_ROLE_IDS?: string | undefined;
  readonly DISCORD_GM_ROLE_ID?: string | undefined;
  readonly DISCORD_SURVEY_BOT_ROLE_ID?: string | undefined;
  readonly DISCORD_OFFICERS_CHANNEL_ID?: string | undefined;
  readonly DISCORD_CHIEF_OF_STAFF_CHANNEL_ID?: string | undefined;
  readonly DISCORD_CLASS_ROLE_IDS?: string | undefined;
  readonly DISCORD_RAID_ROLE_IDS?: string | undefined;
  readonly DISCORD_CREW_ROLE_IDS?: string | undefined;
  readonly DISCORD_TRIAL_ROLE_ID?: string | undefined;
  readonly DISCORD_RAIDER_ROLE_ID?: string | undefined;
}

export interface ChannelPostEnv extends ChannelAudienceEnv {
  readonly FORM_SECRET?: string | undefined;
}

export interface ChannelPostRecoverySummary {
  readonly scanned: number;
  readonly posted: number;
  readonly unknown: number;
  readonly deferred: number;
  readonly skipped: number;
}

const bits = Schema.String.check(Schema.isPattern(/^\d+$/u));

const overwriteSchema = Schema.Struct({ id: Snowflake, type: Schema.Literals([0, 1]), allow: bits, deny: bits });

const channelSchema = Schema.Struct({
  id: Snowflake,
  type: Schema.Finite,
  name: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  parent_id: Schema.optional(Schema.NullOr(Snowflake)),
  permission_overwrites: Schema.Array(overwriteSchema).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
});

type Channel = typeof channelSchema.Type;

const decodeChannels = Schema.decodeUnknownSync(Schema.Array(channelSchema));

const roleTagsSchema = Schema.Struct({
  bot_id: Schema.optional(Snowflake),
  integration_id: Schema.optional(Snowflake),
  premium_subscriber: Schema.optional(Schema.Null),
  subscription_listing_id: Schema.optional(Snowflake),
  guild_connections: Schema.optional(Schema.Null),
});

const roleSchema = Schema.Struct({
  id: Snowflake,
  permissions: bits,
  managed: Schema.optional(Schema.Boolean),
  tags: Schema.optional(roleTagsSchema),
});

export type AudienceRole = typeof roleSchema.Type;

const decodeRoles = Schema.decodeUnknownSync(Schema.Array(roleSchema));

const decodeMemberRoles = Schema.decodeUnknownSync(Schema.Struct({ roles: Schema.Array(Snowflake) }));

const decodeGuildOwner = Schema.decodeUnknownSync(Schema.Struct({ owner_id: Snowflake }));

const decodeSourceChannel = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.Finite,
  guild_id: Schema.optional(Schema.NullOr(Snowflake)),
  parent_id: Schema.optional(Schema.NullOr(Snowflake)),
}));

const decodeMessageId = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

const decodeRankRoles = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

const plain = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/gu, "");

function rankRoles(env: Pick<ChannelAudienceEnv, "DISCORD_RANK_ROLE_IDS">): Readonly<Record<string, string>> {
  try {
    return decodeRankRoles(JSON.parse(env.DISCORD_RANK_ROLE_IDS ?? "{}"));
  } catch {
    return {};
  }
}

function roleMap(value: string | undefined): Readonly<Record<string, string>> {
  try {
    return decodeRoleMap(JSON.parse(value || "{}"));
  } catch {
    return {};
  }
}

function addNonEmpty(target: Set<string>, value: string | undefined): void {
  const trimmed = value?.trim();

  if (trimmed !== undefined && trimmed !== "") target.add(trimmed);
}

function isOwnBotRole(role: AudienceRole, botId: string | undefined, botRoleIds: ReadonlySet<string>): boolean {
  if (botRoleIds.has(role.id)) return true;

  if (role.managed !== true) return false;

  return botId !== undefined
    && role.tags?.bot_id === botId
    && role.tags.integration_id === undefined
    && role.tags.premium_subscriber === undefined
    && role.tags.subscription_listing_id === undefined
    && role.tags.guild_connections === undefined;
}

export interface AudienceChannel {
  readonly id?: string | undefined;
  readonly permission_overwrites: readonly (typeof overwriteSchema.Type)[];
  readonly officersPeer?: AudienceChannel | undefined;
}

function audienceChannel(env: Pick<ChannelAudienceEnv, "DISCORD_OFFICERS_CHANNEL_ID">, channels: readonly Channel[], target: Channel): AudienceChannel {
  const officers = channels.find(item => item.id === env.DISCORD_OFFICERS_CHANNEL_ID?.trim());

  return officers?.parent_id != null && target.parent_id === officers.parent_id ? { ...target, officersPeer: officers } : target;
}

function isKnownOfficersChannel(env: Pick<ChannelAudienceEnv, "DISCORD_OFFICERS_CHANNEL_ID" | "DISCORD_CHIEF_OF_STAFF_CHANNEL_ID">, channelId: string | undefined): boolean {
  return channelId !== undefined && [env.DISCORD_OFFICERS_CHANNEL_ID, env.DISCORD_CHIEF_OF_STAFF_CHANNEL_ID].some(id => id?.trim() === channelId);
}

export function classifyChannelAudience(
  env: Omit<ChannelAudienceEnv, "DISCORD_BOT_TOKEN">,
  roles: readonly AudienceRole[],
  channel: AudienceChannel,
  ownerId: string,
  memberRanks: ReadonlyMap<string, string>,
  unknown: ChannelAudience = "public",
): ChannelAudience {
  const guildId = env.DISCORD_GUILD_ID;

  if (!roles.some(role => role.id === guildId)) return "public";

  if ((channelPermissions(guildId, roles, channel, []) & VIEW) !== 0n) return "public";

  const ranks = rankRoles(env);
  const knowsMemberRanks = Object.keys(ranks).some(rank => rank !== "officer" && rank !== "gm");
  const known = knowsMemberRanks && isKnownOfficersChannel(env, channel.id);
  const peer = knowsMemberRanks ? channel.officersPeer : undefined;
  const duties = roleMap(env.DISCORD_DUTY_ROLE_IDS);
  const officerRoles = new Set<string>();
  addNonEmpty(officerRoles, ranks["officer"]);
  addNonEmpty(officerRoles, ranks["gm"]);
  addNonEmpty(officerRoles, env.DISCORD_GM_ROLE_ID);

  for (const duty of OFFICER_DUTIES) addNonEmpty(officerRoles, duties[duty]);

  for (const [rank, id] of Object.entries(ranks)) {
    if (rank !== "officer" && rank !== "gm" && officerRoles.has(id.trim())) return unknown;
  }

  const memberRoles = new Set<string>();

  for (const value of Object.values(ranks)) addNonEmpty(memberRoles, value);
  addNonEmpty(memberRoles, env.DISCORD_GM_ROLE_ID);

  if (known || peer !== undefined) {
    const held = [env.DISCORD_CREW_ROLE_IDS, env.DISCORD_CLASS_ROLE_IDS, env.DISCORD_RAID_ROLE_IDS].flatMap(value => Object.values(roleMap(value)));

    for (const value of [...held, env.DISCORD_TRIAL_ROLE_ID, env.DISCORD_RAIDER_ROLE_ID]) addNonEmpty(memberRoles, value);
  }

  const botRoleIds = new Set<string>();
  addNonEmpty(botRoleIds, env.DISCORD_SURVEY_BOT_ROLE_ID);
  const botId = env.DISCORD_APPLICATION_ID.trim() === "" ? undefined : env.DISCORD_APPLICATION_ID;

  const trusted = (role: AudienceRole) => known || (peer !== undefined && (
    (BigInt(role.permissions) & ADMINISTRATOR) !== 0n
    || (role.managed === true && role.tags?.bot_id !== undefined)
    || ((channelPermissions(guildId, roles, peer, []) & VIEW) === 0n && (channelPermissions(guildId, roles, peer, [role.id]) & VIEW) !== 0n)
  ));

  const knownRoleIds = new Set<string>();
  let audience: ChannelAudience = "officers";

  for (const role of roles) {
    knownRoleIds.add(role.id);

    if (role.id === guildId || isOwnBotRole(role, botId, botRoleIds)) continue;

    if ((BigInt(role.permissions) & ADMINISTRATOR) !== 0n && !officerRoles.has(role.id) && !known && peer === undefined) return "public";

    if ((channelPermissions(guildId, roles, channel, [role.id]) & VIEW) === 0n) continue;

    if (officerRoles.has(role.id)) continue;

    if (memberRoles.has(role.id)) {
      audience = "members";
      continue;
    }

    if (!trusted(role)) return "public";
  }

  for (const entry of channel.permission_overwrites) {
    if ((BigInt(entry.allow) & VIEW) === 0n) continue;

    if (entry.type === 1) {
      if (entry.id === ownerId || (botId !== undefined && entry.id === botId)) continue;
      const rank = memberRanks.get(entry.id);

      if (rank === undefined) return unknown;

      if (rank !== "gm" && rank !== "officer") audience = "members";
      continue;
    }

    if (entry.id === guildId || knownRoleIds.has(entry.id)) continue;

    if (botRoleIds.has(entry.id) || officerRoles.has(entry.id)) continue;

    if (memberRoles.has(entry.id)) {
      audience = "members";
      continue;
    }

    if (!known) return "public";
  }

  return audience;
}

export type ChannelPostStores = AgentRunQuotaStore | BotLogStore | ChannelPostStore | PostOnceStore | RequestStore;

export type ChannelAudienceInspection =
  | { readonly kind: "resolved"; readonly audience: ChannelAudience }
  | { readonly kind: "needs_ranks"; readonly roles: readonly AudienceRole[]; readonly channel: AudienceChannel; readonly ownerId: string; readonly memberIds: readonly string[] };

function inspectTargetAudience(
  env: ChannelAudienceEnv,
  roles: readonly AudienceRole[],
  channel: AudienceChannel,
  ownerId: string,
  unknown: ChannelAudience,
): ChannelAudienceInspection {
  const memberIds = new Set<string>();

  for (const entry of channel.permission_overwrites) {
    if (entry.type === 1 && entry.id !== ownerId && entry.id !== env.DISCORD_APPLICATION_ID && (BigInt(entry.allow) & VIEW) !== 0n) {
      memberIds.add(entry.id);
    }
  }

  if (memberIds.size > MAX_MEMBER_OVERWRITE_LOOKUPS) return { kind: "resolved", audience: unknown };

  if (memberIds.size === 0) return { kind: "resolved", audience: classifyChannelAudience(env, roles, channel, ownerId, new Map(), unknown) };

  return { kind: "needs_ranks", roles, channel, ownerId, memberIds: [...memberIds] };
}

function inspectChannelAudienceStrict<R = never>(env: ChannelAudienceEnv, transport: DiscordFetch<R>, channelId: string, unknown: ChannelAudience) {
  const guild = env.DISCORD_GUILD_ID;

  return Effect.gen(function* () {
    const [channels, roles, ownerGuild] = yield* Effect.all([
      adminRead(env, transport, `/guilds/${guild}/channels`, decodeChannels),
      adminRead(env, transport, `/guilds/${guild}/roles`, decodeRoles),
      adminRead(env, transport, `/guilds/${guild}`, decodeGuildOwner),
    ], { concurrency: "unbounded" });

    let target = channels.find(item => item.id === channelId);

    if (target === undefined) {
      const fetched = yield* adminRead(env, transport, `/channels/${channelId}`, decodeSourceChannel);

      if (fetched.guild_id !== guild || !THREAD_TYPES.has(fetched.type) || fetched.parent_id == null) return { kind: "resolved" as const, audience: unknown };
      target = channels.find(item => item.id === fetched.parent_id);

      if (target === undefined) return { kind: "resolved" as const, audience: unknown };
    }

    return inspectTargetAudience(env, roles, audienceChannel(env, channels, target), ownerGuild.owner_id, unknown);
  });
}

export function readChannelAudience<R = never>(env: ChannelAudienceEnv, transport: DiscordFetch<R>, channelId: string, unknown: ChannelAudience = "public"): Effect.Effect<ChannelAudienceInspection, LeaseLost, R> {
  return inspectChannelAudienceStrict(env, transport, channelId, unknown).pipe(Effect.catch((failure): Effect.Effect<ChannelAudienceInspection, LeaseLost> => {
    const lease = findLeaseLost(failure);

    if (lease !== null) return Effect.fail(lease);

    logEffectRecovery("channel_posts_recovery", "read_channel_audience", failure);

    return Effect.succeed({ kind: "resolved", audience: unknown });
  }));
}

function resolveTargetAudience(
  env: ChannelAudienceEnv,
  roles: readonly AudienceRole[],
  channel: AudienceChannel,
  ownerId: string,
): Effect.Effect<ChannelAudience, D1Failed, ChannelPostStore> {
  const inspected = inspectTargetAudience(env, roles, channel, ownerId, "public");

  if (inspected.kind === "resolved") return Effect.succeed(inspected.audience);

  return finishChannelAudience(env, inspected);
}

function finishChannelAudience(
  env: ChannelAudienceEnv,
  inspected: Extract<ChannelAudienceInspection, { readonly kind: "needs_ranks" }>,
  unknown: ChannelAudience = "public",
): Effect.Effect<ChannelAudience, D1Failed, ChannelPostStore> {
  return Effect.flatMap(ChannelPostStore, store => store.readActiveMemberRanks(inspected.memberIds)).pipe(
    Effect.map(rows => classifyChannelAudience(env, inspected.roles, inspected.channel, inspected.ownerId, new Map(rows.map(row => [row.id, row.rank])), unknown)),
  );
}

export function resolveChannelAudience<R>(env: ChannelAudienceEnv, transport: DiscordFetch<R>, channelId: string, unknown: ChannelAudience = "public"): Effect.Effect<ChannelAudience, LeaseLost, ChannelPostStore | R> {
  return Effect.gen(function* () {
    const inspected = yield* readChannelAudience(env, transport, channelId, unknown);

    if (inspected.kind === "resolved") return inspected.audience;

    return yield* finishChannelAudience(env, inspected, unknown).pipe(
      Effect.catch(failure => {
        const lease = findLeaseLost(failure);

        if (lease !== null) return Effect.fail(lease);

        logEffectRecovery("channel_posts_recovery", "finish_channel_audience", failure);

        return Effect.succeed(unknown);
      }),
    );
  });
}

export function replyAudience<R>(env: Partial<ChannelAudienceEnv>, transport: DiscordFetch<R>, channelId: string): Effect.Effect<ChannelAudience, LeaseLost, ChannelPostStore | R> {
  const { DISCORD_BOT_TOKEN, DISCORD_GUILD_ID } = env;

  const unknown = isKnownOfficersChannel(env, channelId) ? "officers" : "public";

  if (DISCORD_BOT_TOKEN === undefined || DISCORD_GUILD_ID === undefined) return Effect.succeed(unknown);

  return resolveChannelAudience({ ...env, DISCORD_BOT_TOKEN, DISCORD_GUILD_ID, DISCORD_APPLICATION_ID: env.DISCORD_APPLICATION_ID ?? "" }, transport, channelId, unknown);
}

export function resolveChannelAudienceStrict<R>(
  env: ChannelAudienceEnv,
  transport: DiscordFetch<R>,
  channelId: string,
  unknown: ChannelAudience = "public",
) {
  return Effect.gen(function* () {
    const inspected = yield* inspectChannelAudienceStrict(env, transport, channelId, unknown);

    if (inspected.kind === "resolved") return inspected.audience;

    return yield* finishChannelAudience(env, inspected, unknown);
  });
}

function findChannel(channels: readonly Channel[], wanted: string): Channel | undefined {
  const id = /^<?#?(\d{17,20})>?$/u.exec(wanted.trim())?.[1];

  if (id !== undefined) return channels.find(channel => channel.id === id);
  const name = plain(wanted);

  if (name === "") return undefined;
  const postable = channels.filter(channel => POSTABLE_TYPES.has(channel.type));
  const exact = postable.filter(channel => plain(channel.name) === name);

  if (exact.length === 1) return exact[0];
  const partial = postable.filter(channel => plain(channel.name).includes(name));

  return partial.length === 1 ? partial[0] : undefined;
}

function resolveTarget<R>(env: ChannelPostEnv, transport: DiscordFetch<R>, requester: string, wanted: string): Effect.Effect<TargetCheck, D1Failed, ChannelPostStore | R> {
  return Effect.gen(function* () {
    const guild = env.DISCORD_GUILD_ID;

    const [channels, roles, member, ownerGuild] = yield* Effect.all([
      adminRead(env, transport, `/guilds/${guild}/channels`, decodeChannels).pipe(Effect.mapError(cause => failPost("channel-posts.channels", cause))),
      adminRead(env, transport, `/guilds/${guild}/roles`, decodeRoles).pipe(Effect.mapError(cause => failPost("channel-posts.roles", cause))),
      adminRead(env, transport, `/guilds/${guild}/members/${requester}`, decodeMemberRoles).pipe(Effect.mapError(cause => failPost("channel-posts.member", cause))),
      adminRead(env, transport, `/guilds/${guild}`, decodeGuildOwner).pipe(Effect.mapError(cause => failPost("channel-posts.guild", cause))),
    ], { concurrency: "unbounded" });

    const held = member.roles;
    const owner = ownerGuild.owner_id === requester;
    const channel = findChannel(channels, wanted);

    if (channel === undefined) return { ok: false, reason: `I can't find a text channel called "${wanted.slice(0, 80)}" in this server.` };
    const name = `#${channel.name}`;

    if (!POSTABLE_TYPES.has(channel.type)) return { ok: false, reason: `I only post in normal text channels, and ${name} is not one.` };

    const own = owner ? ~0n : channelPermissions(guild, roles, channel, held, requester);

    if ((own & VIEW) === 0n || (own & SEND) === 0n) return { ok: false, reason: `You can't send messages in ${name}, so I can't post there for you.` };

    const audience = yield* resolveTargetAudience(env, roles, audienceChannel(env, channels, channel), ownerGuild.owner_id);

    return { ok: true, channel: { id: channel.id, name: channel.name }, audience };
  });
}

function isOfficer(memberId: string): Effect.Effect<boolean, D1Failed, ChannelPostStore> {
  return Effect.flatMap(ChannelPostStore, store => store.readActiveMemberRank(memberId)).pipe(
    Effect.map(rank => rank === "gm" || rank === "officer"),
  );
}

const postRowSchema = Schema.Struct({
  id: Schema.Int,
  request_id: Schema.String,
  requester_id: Schema.String,
  target_channel_id: Schema.String,
  target_audience: Schema.NullOr(Schema.Literals(["public", "members", "officers"])),
  content: Schema.String,
  ping_everyone: Schema.Literals([0, 1]),
  status: Schema.Literals(["draft", "pending", "posted", "discarded", "unknown"]),
  preview_channel_id: Schema.String,
  preview_message_id: Schema.NullOr(Schema.String),
  posted_message_id: Schema.NullOr(Schema.String),
  decided_by: Schema.NullOr(Schema.String),
  attempt: nonNegativeInt,
  claimed_at: Schema.NullOr(Schema.String),
  recovery_attempts: nonNegativeInt,
  recovery_reason: Schema.NullOr(Schema.String),
});

type PostRow = typeof postRowSchema.Type;

const decodePostRow = Schema.decodeUnknownSync(postRowSchema);

const decodePostRows = Schema.decodeUnknownSync(Schema.Array(postRowSchema));

type RecoveryReason =
  | "ambiguous_send"
  | "malformed_ack"
  | "rate_limited"
  | "receipt_unpersisted"
  | "reopen_failed"
  | "scanning"
  | "scan_transient"
  | "scan_failed"
  | "scan_limit"
  | "duplicate"
  | "pagination_stalled"
  | "history_unreadable"
  | "unconfirmed"
  | "missing_receipt";

function readPost(id: number): Effect.Effect<PostRow | null, D1Failed, ChannelPostStore> {
  return Effect.flatMap(ChannelPostStore, store => store.readById(id)).pipe(
    Effect.flatMap(row => row === null ? Effect.succeed(null) : tryPostSync("channel-posts.decodePost", () => decodePostRow(row))),
  );
}

function readPostByCall(requestId: string, callId: string): Effect.Effect<PostRow | null, D1Failed, ChannelPostStore> {
  return Effect.flatMap(ChannelPostStore, store => store.readByCall(requestId, callId)).pipe(
    Effect.flatMap(row => row === null ? Effect.succeed(null) : tryPostSync("channel-posts.decodePost", () => decodePostRow(row))),
  );
}

type Json = Schema.Json;

async function contentRevision(content: string): Promise<string> {
  return (await sha256Hex(content)).slice(0, 12);
}

async function contentReference(post: Pick<PostRow, "id" | "content">): Promise<string> {
  return `${post.id}_${await contentRevision(post.content)}`;
}

async function buttons(post: Pick<PostRow, "id" | "content">, secret: string): Promise<Json[]> {
  const shown = await contentReference(post);

  const row = await Promise.all(([[3, "Post", "post", shown], [2, "Edit", "edit", String(post.id)], [4, "Discard", "discard", String(post.id)]] as const)
    .map(async ([style, label, action, reference]) => ({ type: 2, style, label, custom_id: await signCommandId(SCOPE, action, reference, secret) })));

  return [{ type: 1, components: row }];
}

type PreviewPayload = {
  readonly content: string;
  readonly embeds: { readonly description: string }[];
  readonly components: Json[];
  readonly allowed_mentions: { readonly parse: string[] };
};

function previewMessage(post: Pick<PostRow, "content">, line: string, components: Json[]): PreviewPayload {
  return { content: line, embeds: [{ description: post.content }], components, allowed_mentions: { parse: [] } };
}

export function draftLine(post: Pick<PostRow, "requester_id" | "target_channel_id" | "ping_everyone">): string {
  return `Draft for <#${post.target_channel_id}>. Only an officer can post it. Nothing is posted yet.${post.ping_everyone === 1 ? "\nIt pings @everyone when posted." : ""}`;
}

export function channelPostMarker(id: number): string {
  return `${DISCORD_POST_MARKER_PREFIX}channel-post:${id}`;
}

function channelPostJobKey(id: number): string {
  return `channel-post:${id}`;
}

interface DraftContext {
  readonly requester: string;
  readonly requestId: string;
  readonly channelId: string;
  readonly now: string;
  readonly ledger: Pick<PrivacyLedger, "privacyClass">;
  readonly dm?: boolean | undefined;
  readonly audience?: ChannelAudience | undefined;
}

function saveAndPreviewDraft<R>(
  env: ChannelPostEnv,
  transport: DiscordFetch<R>,
  context: DraftContext,
  secret: string,
  callId: string,
  channel: string,
  text: string,
  pingEveryone: boolean,
  targetAudience: ChannelAudience,
): Effect.Effect<DraftPreview, D1Failed, ChannelPostStore | R> {
  return Effect.gen(function* () {
    const store = yield* ChannelPostStore;

    yield* store.insertDraft({
      requestId: context.requestId,
      callId,
      requesterId: context.requester,
      targetChannelId: channel,
      targetAudience,
      content: text,
      pingEveryone: pingEveryone ? 1 : 0,
      previewChannelId: context.channelId,
      createdAt: context.now,
    });

    const post = yield* readPostByCall(context.requestId, callId);

    if (post === null) return { outcome: "save_failed" };

    if (post.preview_message_id !== null) return { outcome: "shown", id: post.id };

    return yield* Effect.gen(function* () {
      const messageId = yield* Effect.gen(function* () {
        const components = yield* Effect.promise(() => buttons(post, secret));
        const nonce = yield* Effect.promise(() => nonceFor(`channel-post-preview:${post.id}`));

        const reply = yield* adminDiscord(env, transport, `/channels/${context.channelId}/messages`, "POST", {
          ...previewMessage(post, draftLine(post), components),
          nonce,
          enforce_nonce: true,
        });

        return (yield* Effect.tryPromise({ try: async () => decodeMessageId(await reply.json()).id, catch: toError }));
      }).pipe(Effect.mapError(cause => failPost("channel-posts.preview", cause)));

      yield* store.savePreviewMessageId(post.id, messageId);

      return { outcome: "shown" as const, id: post.id };
    }).pipe(
      Effect.catch(failure => failure.cause instanceof AdminHttpError && (failure.cause.status === 403 || failure.cause.status === 404)
        ? Effect.succeed({ outcome: "preview_refused" as const })
        : Effect.fail(failure)),
    );
  });
}

function buildDraftServices(
  env: ChannelPostEnv,
  transport: DiscordFetch<BotOperation>,
  context: DraftContext,
  callId: string | undefined,
): Context.Context<ChannelPostDrafts> {
  const secret = env.FORM_SECRET;

  if (!secret) return Context.make(ChannelPostDrafts, { configured: false });

  return Context.make(ChannelPostDrafts, {
    configured: true,
    callId,
    officer: () => isOfficer(context.requester),
    target: wanted => resolveTarget(env, transport, context.requester, wanted),
    privacyClass: () => context.ledger.privacyClass(),
    previewAudience: () => Effect.gen(function* () {
      if (context.dm === true || (yield* isDmChannel(context.channelId))) return "dm" as const;

      return context.audience ?? (yield* resolveChannelAudience(env, transport, context.channelId));
    }),
    saveAndPreview: (id, channel, text, pingEveryone, targetAudience) => saveAndPreviewDraft(env, transport, context, secret, id, channel, text, pingEveryone, targetAudience),
  });
}

export function channelPostTools(env: ChannelPostEnv, transport: DiscordFetch<BotOperation>, context: DraftContext): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  return [chatTool(postToChannelAction, call => buildDraftServices(env, transport, context, call?.id))];
}

export interface ChannelPostServicesContext {
  readonly env: ChannelPostEnv;
  readonly transport: DiscordFetch;
  readonly now: string;
}

const CLOSED = "This post is closed already. Ask me again if you need a new one.";

const CHANGED = "The draft changed. Check the new text before you press Post again.";

const EDIT_CHANGED = "The draft changed while you were editing. Open Edit again to work from the latest text.";

const PENDING = "This post is still being checked with Discord. Don't post it again yet.";

const UNKNOWN = "I couldn't confirm whether this posted. An officer needs to check before posting again.";

const createdMessageSchema = Schema.Struct({
  id: Snowflake,
  channel_id: Schema.optional(Snowflake),
  author: Schema.optional(Schema.Struct({ id: Snowflake })),
  nonce: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
});

const decodeCreatedMessage = Schema.decodeUnknownSync(createdMessageSchema);

const decodeRecoveryMessages = Schema.decodeUnknownSync(Schema.Array(recoveryMessageSchema));

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const POST_ONCE_REASONS: Readonly<Record<PostOnceFailureReason, RecoveryReason>> = {
  duplicate: "duplicate",
  incomplete: "scanning",
  legacy_unconfirmed: "unconfirmed",
  stalled: "pagination_stalled",
  unconfirmed: "unconfirmed",
  unreadable: "history_unreadable",
};

type Receipt =
  | { readonly kind: "none" }
  | { readonly kind: "saved" | "unsaved"; readonly messageId: string };

function unknownLine(post: Pick<PostRow, "target_channel_id">): string {
  return `Draft for <#${post.target_channel_id}>. Couldn't confirm whether it posted; an officer needs to check.`;
}

function statusReply(status: PostRow["status"]): Response {
  if (status === "pending") return commandReply(PENDING);

  if (status === "unknown") return commandReply(UNKNOWN);

  return commandReply(CLOSED);
}

const httpStatusOf = (error: Error | null): number | null =>
  error instanceof AdminHttpError || error instanceof DiscordHttpError ? error.status : null;

function isPermanentHistoryRefusal(error: Error | null): boolean {
  const status = httpStatusOf(error);

  return status !== null && isHistoryAccessStatus(status);
}

function isTransientScanError(error: Error | null): boolean {
  const status = httpStatusOf(error);

  if (status !== null) return status === 408 || status === 429 || status >= 500;

  return error instanceof TypeError || error?.name === "TimeoutError" || error?.name === "AbortError";
}

function sendFailureReason(error: Error | null): RecoveryReason {
  if (error instanceof AdminHttpError) return error.status === 429 ? "rate_limited" : "ambiguous_send";

  if (Schema.isSchemaError(error) || error instanceof SyntaxError) return "malformed_ack";

  return "ambiguous_send";
}

function channelPostTransport(ctx: ChannelPostServicesContext, nonce?: string): DiscordMessageTransport {
  return {
    listMessages: (id, limit, options) => adminRead(ctx.env, ctx.transport, discordMessagesPath(id, limit, options), decodeRecoveryMessages),
    createMessage: (id, payload) => Effect.gen(function* () {
      if (nonce === undefined) return yield* Effect.fail(new Error("Channel post nonce is required"));

      const reply = yield* adminDiscord(ctx.env, ctx.transport, `/channels/${id}/messages`, "POST", decodeJson({ ...payload, nonce, enforce_nonce: true }));
      const parsed = decodeCreatedMessage(yield* Effect.tryPromise({ try: () => reply.json(), catch: toError }));

      if (
        (parsed.channel_id !== undefined && parsed.channel_id !== id)
        || (parsed.author !== undefined && parsed.author.id !== ctx.env.DISCORD_APPLICATION_ID)
        || (parsed.nonce != null && String(parsed.nonce) !== nonce)
      ) {
        return yield* Effect.fail(new SyntaxError("Discord returned a mismatched message acknowledgement."));
      }

      return parsed;
    }),
    isRefusal: error => error instanceof AdminHttpError && isDefiniteRefusalStatus(error.status),
    verifyHistoryReadable: createHistoryReadabilityVerifier({
      guildId: ctx.env.DISCORD_GUILD_ID,
      botUserId: ctx.env.DISCORD_APPLICATION_ID,
      getResponse: path => adminDiscord(ctx.env, ctx.transport, path),
      isAccessError: error => error instanceof AdminHttpError && isHistoryAccessStatus(error.status),
    }),
  };
}

function channelPostLedger(post: Pick<PostRow, "id" | "target_channel_id">, claimAttempt: number, now: string) {
  let receipt: Receipt = { kind: "none" };

  const ledger = postOnceLedger({
    now: () => now,
    readResultRef: () => Effect.map(readPost(post.id), current =>
      current?.status === "posted" && current.posted_message_id !== null
        ? `${current.target_channel_id}:${current.posted_message_id}`
        : null),
    setResultRef: (_id, ref) => Effect.gen(function* () {
      const messageId = ref.slice(post.target_channel_id.length + 1);
      receipt = { kind: "unsaved", messageId };

      const saved = yield* Effect.flatMap(ChannelPostStore, store => store.finalizePosted(post.id, messageId)).pipe(
        Effect.tapError(() => Effect.sync(() => {
          console.error(JSON.stringify({ event: "channel_post_receipt", outcome: "failure", id: post.id }));
        })),
      );

      if (!saved) return yield* Effect.fail(new D1Failed({ operation: "channel-posts.finalizePosted", cause: new Error("Channel post receipt was not saved") }));
      receipt = { kind: "saved", messageId };
    }),
    fence: channelPostFence(post.id, claimAttempt),
  });

  return { ledger, readReceipt: () => receipt };
}

function unknownReasonSummary(reason: RecoveryReason): string {
  return Match.value(reason).pipe(
    Match.when("duplicate", () => "more than one matching bot message was found or another post already owns that receipt"),
    Match.when("pagination_stalled", () => "channel history pagination did not advance"),
    Match.when("history_unreadable", () => "channel history could not be read or verified"),
    Match.when("scan_limit", () => "channel history scan reached the attempt limit before confirming it"),
    Match.when("scan_failed", () => "channel history checks kept failing"),
    Match.when("missing_receipt", () => "no message receipt was recorded before recovery tracking started"),
    Match.orElse(() => "no matching bot message was found in channel history after waiting"),
  );
}

function editPreview(ctx: ChannelPostServicesContext, post: PostRow, line: string, components: Json[]): Effect.Effect<void> {
  if (post.preview_message_id === null) return Effect.void;

  return adminDiscord(ctx.env, ctx.transport, `/channels/${post.preview_channel_id}/messages/${post.preview_message_id}`, "PATCH", previewMessage(post, line, components)).pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.sync(() => {
      console.error(JSON.stringify({ event: "channel_post_preview_edit", outcome: "failure", id: post.id }));
    })),
  );
}

function safeMemberLabel(memberId: string): Effect.Effect<string, never, BotLogStore> {
  return memberLabel(memberId).pipe(Effect.catch(() => Effect.succeed(memberId)));
}

function setRecoveryReasonSafe(id: number, attempt: number, reason: RecoveryReason): Effect.Effect<boolean, never, ChannelPostStore> {
  return Effect.flatMap(ChannelPostStore, store => store.setRecoveryReason(id, attempt, reason)).pipe(
    Effect.catch(() => {
      console.warn(JSON.stringify({ event: "channel_post_recovery_reason", outcome: "failure", id, reason }));

      return Effect.succeed(false);
    }),
  );
}

function pendingReply(post: PostRow, attempt: number, reason: RecoveryReason): Effect.Effect<Response, never, ChannelPostStore> {
  return Effect.gen(function* () {
    if (yield* setRecoveryReasonSafe(post.id, attempt, reason)) return commandReply(PENDING);
    const current = yield* recoverEffectWith("channel_posts_recovery", "read_post", () => null, readPost(post.id));

    if (current?.status === "posted") return commandReply(`Posted in <#${current.target_channel_id}>.`);

    return current === null ? commandReply(PENDING) : statusReply(current.status);
  });
}

function completePostedEffects(ctx: ChannelPostServicesContext, post: PostRow, actorId: string, messageId: string, pinged: boolean): Effect.Effect<void, never, BotLogStore> {
  return Effect.gen(function* () {
    const by = actorId === post.requester_id ? "" : ` (Post pressed by ${yield* safeMemberLabel(actorId)})`;
    yield* logBotEvent(`channel-post:${post.id}`, `${yield* safeMemberLabel(post.requester_id)} had the bot post in <#${post.target_channel_id}>${by}${pinged ? " with an @everyone ping" : ""}. Post ${post.id}.`, ctx.now);
    const link = `https://discord.com/channels/${ctx.env.DISCORD_GUILD_ID}/${post.target_channel_id}/${messageId}`;
    yield* editPreview(ctx, post, `Posted in <#${post.target_channel_id}> by <@${actorId}>: ${link}`, []);
  });
}

function markUnknownSafe(ctx: ChannelPostServicesContext, post: PostRow, attempt: number, reason: RecoveryReason): Effect.Effect<"unknown" | "deferred", never, ChannelPostStores> {
  return Effect.gen(function* () {
    const requester = yield* safeMemberLabel(post.requester_id);
    const line = botEventText(`Channel post ${post.id} for <#${post.target_channel_id}> (requested by ${requester}) needs review: ${unknownReasonSummary(reason)}.`);

    const updated = yield* Effect.flatMap(ChannelPostStore, store => store.markUnknownWithAlert({
      id: post.id,
      attempt,
      reason,
      alertKey: `channel-post-unknown:${post.id}`,
      alertLine: line,
      now: ctx.now,
    })).pipe(
      Effect.catch(() => {
        console.error(JSON.stringify({ event: "channel_post_unknown", outcome: "failure", id: post.id, reason }));

        return Effect.succeed(false);
      }),
    );

    if (!updated) return "deferred";

    yield* clearPostOnceAttempts(channelPostJobKey(post.id)).pipe(
      Effect.catch(() => Effect.sync(() => {
        console.warn(JSON.stringify({ event: "channel_post_attempt_clear", outcome: "failure", id: post.id }));
      })),
    );
    console.warn(JSON.stringify({ event: "channel_post_recovery", outcome: "unknown", id: post.id, reason }));
    yield* editPreview(ctx, post, unknownLine(post), []);

    return "unknown";
  });
}

function notifyReceiptConflict(ctx: ChannelPostServicesContext, post: PostRow): Effect.Effect<void, never, BotLogStore> {
  return Effect.gen(function* () {
    const requester = yield* safeMemberLabel(post.requester_id);
    yield* logBotEvent(`channel-post-conflict:${post.id}`, `Channel post ${post.id} for <#${post.target_channel_id}> (requested by ${requester}) needs review: a different message receipt was already saved.`, ctx.now);
    console.error(JSON.stringify({ event: "channel_post_recovery", outcome: "conflict", id: post.id }));
  });
}

function settleUnfinalizedReceipt(
  ctx: ChannelPostServicesContext,
  post: PostRow,
  claimAttempt: number,
  messageId: string,
): Effect.Effect<"posted" | "unknown" | "deferred" | "skipped", never, ChannelPostStores> {
  return Effect.gen(function* () {
    const store = yield* ChannelPostStore;
    const current = yield* readPost(post.id);

    if (current?.status === "posted" && current.posted_message_id === messageId) return "posted" as const;

    if (current?.status === "posted" && current.posted_message_id !== null) {
      yield* notifyReceiptConflict(ctx, post);

      return "skipped" as const;
    }

    if (yield* store.hasOtherReceiptOwner(messageId, post.id)) {
      return yield* markUnknownSafe(ctx, post, claimAttempt, "duplicate");
    }

    return "deferred" as const;
  }).pipe(
    Effect.catch(() => {
      console.error(JSON.stringify({ event: "channel_post_receipt", outcome: "read_failure", id: post.id }));

      return Effect.succeed("deferred" as const);
    }),
  );
}

function definiteRejectionReply(channelId: string, status: number): Response {
  return commandReply(status === 403
    ? `I don't have permission to post in <#${channelId}>. Nothing was posted.`
    : "Discord refused the post. Nothing was posted. Edit it or press Post again.");
}

function handleDefiniteRejection(post: PostRow, claimAttempt: number, status: number): Effect.Effect<Response, never, ChannelPostStore> {
  return Effect.gen(function* () {
    if (yield* Effect.flatMap(ChannelPostStore, store => store.reopenDraft(post.id, claimAttempt))) return definiteRejectionReply(post.target_channel_id, status);
    const current = yield* readPost(post.id);

    if (current === null) return commandReply(CLOSED);

    if (current.status === "draft") return definiteRejectionReply(post.target_channel_id, status);

    return statusReply(current.status);
  }).pipe(
    Effect.catch(() => Effect.gen(function* () {
      console.error(JSON.stringify({ event: "channel_post_reopen", outcome: "failure", id: post.id, status }));
      yield* setRecoveryReasonSafe(post.id, claimAttempt, "reopen_failed");

      return commandReply(PENDING);
    })),
  );
}

export function runChannelPostMaintenance(env: ChannelPostEnv, now: string, transport: DiscordFetch): Effect.Effect<ChannelPostRecoverySummary, D1Failed, ChannelPostStores> {
  const cutoff = new Date(Date.parse(now) - CHANNEL_POST_LEASE_MS).toISOString();

  return Effect.gen(function* () {
    const store = yield* ChannelPostStore;
    const rawCandidates = yield* store.listStalePending(cutoff, RECOVERY_BATCH_LIMIT);
    const candidates = yield* tryPostSync("channel-posts.decodeCandidates", () => decodePostRows(rawCandidates));
    const counts = { scanned: 0, posted: 0, unknown: 0, deferred: 0, skipped: 0 };

    for (const candidate of candidates) {
      counts.scanned += 1;

      if (!(yield* store.claimPendingRecovery(candidate.id, candidate.attempt, now, cutoff))) {
        counts.skipped += 1;
        continue;
      }

      const claimAttempt = candidate.attempt + 1;
      const recoveryAttempts = candidate.recovery_attempts + 1;
      const ctx: ChannelPostServicesContext = { env, transport, now };
      const { ledger, readReceipt } = channelPostLedger(candidate, claimAttempt, now);
      const jobKey = channelPostJobKey(candidate.id);

      const recovery = yield* Effect.mapError(recoverPostOnce(
        { jobId: jobKey, jobKey, channelId: candidate.target_channel_id },
        { ledger, transport: channelPostTransport(ctx), botUserId: env.DISCORD_APPLICATION_ID },
      ), cause => failPost("channel-posts.recover", cause)).pipe(
        Effect.match({
          onSuccess: ref => ({ ok: true as const, ref }),
          onFailure: failure => ({ ok: false as const, error: failure.cause instanceof Error ? failure.cause : null }),
        }),
      );

      const receipt = readReceipt();

      if (recovery.ok) {
        if (recovery.ref === null) {
          const reopened = yield* recoverEffectWith("channel_posts_recovery", "reopen_draft", () => null, store.reopenDraft(candidate.id, claimAttempt));

          if (reopened === null) {
            console.error(JSON.stringify({ event: "channel_post_reopen", outcome: "failure", id: candidate.id }));
            yield* setRecoveryReasonSafe(candidate.id, claimAttempt, "reopen_failed");
            counts.deferred += 1;
          } else if (reopened) {
            console.info(JSON.stringify({ event: "channel_post_recovery", outcome: "reopened", id: candidate.id }));
          } else {
            counts.skipped += 1;
          }

          continue;
        }

        if (receipt.kind === "saved") {
          const pinged = candidate.ping_everyone === 1 && (yield* isOfficer(candidate.requester_id));
          yield* completePostedEffects(ctx, candidate, candidate.decided_by ?? candidate.requester_id, receipt.messageId, pinged);
        }

        counts.posted += 1;
        continue;
      }

      if (receipt.kind === "unsaved") {
        counts[yield* settleUnfinalizedReceipt(ctx, candidate, claimAttempt, receipt.messageId)] += 1;
        continue;
      }

      const { error } = recovery;

      if (error instanceof PostOnceError) {
        if (error.reason === "incomplete") {
          if (recoveryAttempts >= MAX_JOB_ATTEMPTS) {
            counts[yield* markUnknownSafe(ctx, candidate, claimAttempt, "scan_limit")] += 1;
            continue;
          }

          yield* setRecoveryReasonSafe(candidate.id, claimAttempt, "scanning");
          counts.deferred += 1;
          continue;
        }

        counts[yield* markUnknownSafe(ctx, candidate, claimAttempt, POST_ONCE_REASONS[error.reason])] += 1;
        continue;
      }

      if (isPermanentHistoryRefusal(error)) {
        counts[yield* markUnknownSafe(ctx, candidate, claimAttempt, "history_unreadable")] += 1;
        continue;
      }

      if (recoveryAttempts >= MAX_JOB_ATTEMPTS) {
        const reason: RecoveryReason = isTransientScanError(error) ? "history_unreadable" : "scan_failed";
        counts[yield* markUnknownSafe(ctx, candidate, claimAttempt, reason)] += 1;
        continue;
      }

      const reason: RecoveryReason = isTransientScanError(error) ? "scan_transient" : "scan_failed";
      yield* setRecoveryReasonSafe(candidate.id, claimAttempt, reason);
      console.warn(JSON.stringify({ event: "channel_post_recovery", outcome: "deferred", id: candidate.id, reason, attempt: recoveryAttempts }));
      counts.deferred += 1;
    }

    return counts;
  });
}

function readsOfficerRecords(requestId: string): Effect.Effect<boolean, D1Failed, AgentRunQuotaStore> {
  const ledger = new PrivacyLedger();

  return Effect.map(ledger.load(requestId), () => ledger.privacyClass() === "officer");
}

function checkDraftAudience(
  ctx: ChannelPostServicesContext,
  post: PostRow,
  verb: "saved" | "posted",
  checkPreview: boolean,
): Effect.Effect<
  | { readonly ok: true }
  | { readonly ok: false; readonly reply: Response },
  D1Failed,
  ChannelPostStores
> {
  return Effect.gen(function* () {
    const target = yield* resolveTarget(ctx.env, ctx.transport, post.requester_id, post.target_channel_id);

    if (!target.ok) return { ok: false, reply: commandReply(`${target.reason} Nothing was ${verb}.`) };
    const required: ChannelAudience = post.target_audience ?? "officers";

    if (!audienceCovers(required, target.audience)) {
      return { ok: false, reply: commandReply(`<#${post.target_channel_id}> is visible to a wider group now than when this draft was made. Nothing was ${verb}.`) };
    }

    if (checkPreview && !(yield* isDmChannel(post.preview_channel_id))) {
      const preview = yield* dieOnLeaseStop(resolveChannelAudience(ctx.env, ctx.transport, post.preview_channel_id));

      if (!audienceCovers(target.audience, preview) || (preview !== "officers" && (yield* readsOfficerRecords(post.request_id)))) {
        return { ok: false, reply: commandReply(`Not everyone in this chat can see the edited preview. Nothing was ${verb}.`) };
      }
    }

    return { ok: true };
  });
}

function stalePreviewReply(
  ctx: ChannelPostServicesContext,
  post: PostRow,
  secret: string,
  verb: "posted" | "saved",
  message: string,
): Effect.Effect<Response, D1Failed, ChannelPostStores> {
  return Effect.gen(function* () {
    const checked = yield* checkDraftAudience(ctx, post, verb, true);

    if (!checked.ok) return checked.reply;
    const currentButtons = yield* tryPost("channel-posts.buttons", () => buttons(post, secret));
    yield* editPreview(ctx, post, draftLine(post), currentButtons);

    return commandReply(message);
  });
}

function handleVerifiedChannelPost(
  id: number,
  action: string,
  revision: string | undefined,
  secret: string,
  input: CommandComponentInput,
  ctx: ChannelPostServicesContext,
): Effect.Effect<Response | null, D1Failed, ChannelPostStores> {
  return Effect.gen(function* () {
    const store = yield* ChannelPostStore;
    const post = yield* readPost(id);

    if (post === null) return commandReply("I can't find that post.");

    if (!(yield* isOfficer(input.actorId))) return commandReply("Only an officer can decide on this post.");

    if (post.status !== "draft") return statusReply(post.status);

    if (action === "edit" && input.type === 3) {
      const customId = yield* tryPost("channel-posts.signEdit", async () => signCommandId(SCOPE, "edit", await contentReference(post), secret));

      return Response.json({ type: 9, data: {
        custom_id: customId, title: "Edit post",
        components: [{ type: 1, components: [{ type: 4, custom_id: "text", style: 2, label: "Message", value: post.content, required: true, max_length: MAX_TEXT }] }],
      } });
    }

    if (action === "edit" && input.type === 5) {
      const text = (input.values.get("text") ?? "").trim();

      if (text === "" || text.length > MAX_TEXT) return commandReply(`I didn't save it. The message must be 1 to ${MAX_TEXT} characters.`);
      const stale = revision !== (yield* tryPost("channel-posts.revision", () => contentRevision(post.content)));

      if (stale) return yield* stalePreviewReply(ctx, post, secret, "saved", EDIT_CHANGED);
      const checked = yield* checkDraftAudience(ctx, post, "saved", true);

      if (!checked.ok) return checked.reply;

      if (!(yield* store.updateDraftContent(post.id, post.content, text))) {
        const current = yield* readPost(post.id);

        if (current === null) return commandReply(CLOSED);

        if (current.status !== "draft") return statusReply(current.status);

        return yield* stalePreviewReply(ctx, current, secret, "saved", EDIT_CHANGED);
      }

      const edited = { ...post, content: text };
      const editedButtons = yield* tryPost("channel-posts.buttons", () => buttons(edited, secret));
      yield* editPreview(ctx, edited, draftLine(edited), editedButtons);

      return commandReply("Saved. Press Post when it looks right.");
    }

    if (action === "discard" && input.type === 3) {
      if (!(yield* store.discardDraft(post.id, input.actorId, ctx.now))) return commandReply(CLOSED);
      yield* editPreview(ctx, post, `Draft for <#${post.target_channel_id}>. Discarded by <@${input.actorId}>.`, []);

      return commandReply("Discarded.");
    }

    if (action === "post" && input.type === 3) {
      const stale = revision !== (yield* tryPost("channel-posts.revision", () => contentRevision(post.content)));

      if (stale) return yield* stalePreviewReply(ctx, post, secret, "posted", CHANGED);
      const checked = yield* checkDraftAudience(ctx, post, "posted", false);

      if (!checked.ok) return checked.reply;

      if (!(yield* isOfficer(post.requester_id))) return commandReply("Only an officer can ask me to post in a channel. Nothing was posted.");
      const pinged = post.ping_everyone === 1;
      const nonce = yield* tryPost("channel-posts.nonce", () => nonceFor(`channel-post:${post.id}`));

      const claimed = yield* store.claimDraftForPost({
        id: post.id,
        actorId: input.actorId,
        now: ctx.now,
        attempt: post.attempt,
        content: post.content,
      });

      if (!claimed) {
        const current = yield* readPost(post.id);

        if (current?.status === "draft") return commandReply(CHANGED);

        return current === null ? commandReply(CLOSED) : statusReply(current.status);
      }

      const claimAttempt = post.attempt + 1;
      const { ledger, readReceipt } = channelPostLedger(post, claimAttempt, ctx.now);
      const jobKey = channelPostJobKey(post.id);

      const message: DiscordMessagePayload = {
        content: post.content,
        allowed_mentions: { parse: pinged ? ["everyone"] : [] },
      };

      const sent = yield* Effect.mapError(postOnce(
        { jobId: jobKey, jobKey, channelId: post.target_channel_id, message },
        { ledger, transport: channelPostTransport(ctx, nonce), botUserId: ctx.env.DISCORD_APPLICATION_ID },
      ), cause => failPost("channel-posts.send", cause)).pipe(
        Effect.match({
          onSuccess: () => ({ ok: true as const }),
          onFailure: failure => ({ ok: false as const, error: failure.cause instanceof Error ? failure.cause : null }),
        }),
      );

      const receipt = readReceipt();

      if (sent.ok) {
        if (receipt.kind === "saved") {
          yield* completePostedEffects(ctx, post, input.actorId, receipt.messageId, pinged);
        }

        return commandReply(`Posted in <#${post.target_channel_id}>.`);
      }

      if (receipt.kind === "unsaved") {
        const settled = yield* settleUnfinalizedReceipt(ctx, post, claimAttempt, receipt.messageId);

        if (settled === "posted") return commandReply(`Posted in <#${post.target_channel_id}>.`);

        if (settled === "unknown" || settled === "skipped") return commandReply(UNKNOWN);

        return yield* pendingReply(post, claimAttempt, "receipt_unpersisted");
      }

      const { error } = sent;

      if (error instanceof PostOnceError) {
        if (error.reason === "incomplete") return yield* pendingReply(post, claimAttempt, "scanning");

        yield* markUnknownSafe(ctx, post, claimAttempt, POST_ONCE_REASONS[error.reason]);

        return commandReply(UNKNOWN);
      }

      if (error instanceof AdminHttpError && isDefiniteRefusalStatus(error.status)) {
        console.error(JSON.stringify({ event: "channel_post_send", outcome: "rejected", id: post.id, status: error.status }));

        return yield* handleDefiniteRejection(post, claimAttempt, error.status);
      }

      const reason = sendFailureReason(error);
      console.error(JSON.stringify({ event: "channel_post_send", outcome: "failure", id: post.id, status: error instanceof AdminHttpError ? error.status : null, reason }));

      return yield* pendingReply(post, claimAttempt, reason);
    }

    return null;
  });
}

export async function prepareChannelPostComponent(input: CommandComponentInput, ctx: ChannelPostServicesContext): Promise<Effect.Effect<Response | null, D1Failed, ChannelPostStores>> {
  const secret = ctx.env.FORM_SECRET ?? "";
  const verified = secret === "" ? null : await verifyCommandId(input.customId, secret);

  if (verified?.scope !== SCOPE) return Effect.succeed(null);
  const [reference, revision] = verified.reference.split("_");
  const id = Number(reference);

  if (!Number.isSafeInteger(id)) return Effect.succeed(commandReply("I can't find that post."));

  return handleVerifiedChannelPost(id, verified.action, revision, secret, input, ctx);
}
