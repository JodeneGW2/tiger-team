import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { toError } from "@tiger/core/error";
import { isTerminalDiscordStatus } from "@tiger/core/lifecycle/job";
import { Snowflake } from "./capabilities/discord-id.ts";
import { findLeaseLost, type LeaseLost } from "./capabilities/lease.ts";
import { JobsStore, jobPostOnceFence, type Actor } from "./stores/jobs-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { PostOnceStore, type PostOnceFence } from "./stores/post-once-store.ts";
import {
  discordFetchWithRetry,
  DiscordHttpError,
  discordHttpError,
  discordMessagesPath,
  PostOnceError,
  type DiscordFetch,
  type DiscordMessage,
  type DiscordMessagePageOptions,
  type DiscordMessagePayload,
  type DiscordMessageTransport,
  type PostOnceLedger,
  DISCORD_API,
} from "@tiger/core/discord";
import type { PostOnceAttempt, PostOnceAttemptOrigin } from "@tiger/core/lifecycle/post-once";
import { channelPermissions } from "./discord-permissions.ts";

interface BotToken {
  readonly DISCORD_BOT_TOKEN: string;
}

export interface DiscordMessagesEnv extends BotToken {
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
}

type Method = "GET" | "POST" | "PUT" | "PATCH";

type DiscordBody =
  | DiscordMessagePayload
  | { readonly name: string; readonly type?: number; readonly auto_archive_duration?: number; readonly invitable?: boolean }
  | { readonly archived: boolean }
  | { readonly recipient_id: string };

export function sendDiscordRequest<R = never>(env: BotToken, transport: DiscordFetch<R>, method: Method | "DELETE", path: string, body?: DiscordBody): Effect.Effect<Response, Error, R> {
  const headers = new Headers({ Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` });
  const init: RequestInit = { method, headers };

  if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = JSON.stringify(body);
  }

  return discordFetchWithRetry(transport, `${DISCORD_API}${path}`, init);
}

const decodeChannelId = Schema.decodeUnknownOption(Schema.Struct({ id: Snowflake }));

type DirectBody = { readonly recipient_id: string } | { readonly content: string; readonly allowed_mentions: { readonly parse: readonly string[] } };

export function sendDirectMessage<R>(botToken: string, transport: DiscordFetch<R>, userId: string, content: string): Effect.Effect<boolean | null, LeaseLost, R> {
  const send = (path: string, body: DirectBody) => sendDiscordRequest({ DISCORD_BOT_TOKEN: botToken }, transport, "POST", path, body);

  const refused = (response: Response): boolean | null => isTerminalDiscordStatus(response.status, null) ? false : null;

  return Effect.gen(function* () {
    const opened = yield* send("/users/@me/channels", { recipient_id: userId });

    if (!opened.ok) return refused(opened);
    const channel = decodeChannelId(yield* Effect.tryPromise({ try: () => opened.json(), catch: toError }));

    if (Option.isNone(channel)) return null;
    const response = yield* send(`/channels/${channel.value.id}/messages`, { content, allowed_mentions: { parse: [] } });

    return response.ok ? true : refused(response);
  }).pipe(Effect.catch(error => {
    const lease = findLeaseLost(error);

    return lease !== null ? Effect.fail(lease) : Effect.succeed(null);
  }));
}

export function discordResponse<R = never>(env: BotToken, path: string, method: Method, body: DiscordBody | undefined, transport: DiscordFetch<R>): Effect.Effect<Response, Error, R> {
  return Effect.flatMap(sendDiscordRequest(env, transport, method, path, body), response =>
    !response.ok || response.redirected
      ? Effect.flatMap(Effect.promise(() => discordHttpError(response)), Effect.fail)
      : Effect.succeed(response));
}

type ResponseDecoder<Result> = Schema.Decoder<Result, never>;

export function discordRequest<Result, R = never>(
  env: BotToken,
  path: string,
  method: Method,
  schema: ResponseDecoder<Result>,
  body: DiscordBody | undefined,
  transport: DiscordFetch<R>,
): Effect.Effect<Result, Error, R> {
  return Effect.flatMap(discordResponse(env, path, method, body, transport), response =>
    (response.status === 204 ? Effect.succeed(null) : Effect.tryPromise({ try: () => response.json(), catch: toError })).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(schema))));
}

export const recoveryMessageSchema = Schema.Struct({
  id: Snowflake,
  channel_id: Schema.optional(Schema.String),
  author: Schema.optional(Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)) })),
  content: Schema.optional(Schema.String),
  embeds: Schema.optional(Schema.Array(Schema.Struct({ footer: Schema.optional(Schema.Struct({ text: Schema.String })) }))),
});

export const discordMessageSchema = Schema.Struct({
  ...recoveryMessageSchema.fields,
  id: Schema.String.check(Schema.isMinLength(1)),
});

const SNOWFLAKE_PATTERN = /^\d+$/u;

const snowflakeSchema = Schema.String.check(Schema.isPattern(SNOWFLAKE_PATTERN));

const VIEW_CHANNEL_PERMISSION = 1n << 10n;

const READ_MESSAGE_HISTORY_PERMISSION = 1n << 16n;

const HISTORY_READ_PERMISSIONS = VIEW_CHANNEL_PERMISSION | READ_MESSAGE_HISTORY_PERMISSION;

const MANAGE_THREADS_PERMISSION = 1n << 34n;

const DM_CHANNEL_TYPE = 1;

const DIRECT_CHANNEL_TYPES = new Set([0, 5]);

const THREAD_CHANNEL_TYPES = new Set([10, 11, 12]);

const PRIVATE_THREAD_TYPE = 12;

const permissionOverwriteSchema = Schema.Struct({
  id: snowflakeSchema,
  type: Schema.Literals([0, 1]),
  allow: snowflakeSchema,
  deny: snowflakeSchema,
});

const channelPermissionSchema = Schema.Struct({
  id: snowflakeSchema,
  guild_id: Schema.optional(Schema.NullOr(snowflakeSchema)),
  type: Schema.Int,
  parent_id: Schema.optional(Schema.NullOr(snowflakeSchema)),
  permission_overwrites: Schema.optional(Schema.Array(permissionOverwriteSchema)),
});

const rolePermissionListSchema = Schema.Array(Schema.Struct({
  id: snowflakeSchema,
  permissions: snowflakeSchema,
}));

const guildMemberRolesSchema = Schema.Struct({
  user: Schema.optional(Schema.Struct({ id: snowflakeSchema })),
  roles: Schema.Array(snowflakeSchema),
});

const decodeChannelPermission = Schema.decodeUnknownSync(channelPermissionSchema);

const decodeRolePermissionList = Schema.decodeUnknownSync(rolePermissionListSchema);

const decodeGuildMemberRoles = Schema.decodeUnknownSync(guildMemberRolesSchema);

export function isHistoryAccessStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

export type HistoryReadabilityOptions<R = never> = {
  readonly guildId: string;
  readonly getResponse: (path: string) => Effect.Effect<Response, Error, R>;
  readonly isAccessError?: ((error: Error) => boolean) | undefined;
} & (
  | { readonly botUserId: string }
  | { readonly readBotUserId: Effect.Effect<string, Error, R> }
);

export function createHistoryReadabilityVerifier<R = never>(options: HistoryReadabilityOptions<R>): (channelId: string) => Effect.Effect<boolean, Error, R> {
  const isAccess = options.isAccessError ?? (error => error instanceof DiscordHttpError && isHistoryAccessStatus(error.status));

  const readParsed = <Result>(path: string, decode: (value: Schema.Json) => Result): Effect.Effect<Result | null, Error, R> =>
    options.getResponse(path).pipe(
      Effect.flatMap(response => Effect.tryPromise({ try: () => response.json(), catch: toError })),
      Effect.flatMap(body => Effect.try({ try: () => decode(body), catch: toError })),
      Effect.catch((error): Effect.Effect<null, Error> => isAccess(error) ? Effect.succeed(null) : Effect.fail(error)),
    );

  return channelId => Effect.gen(function* () {
    const channel = yield* readParsed(`/channels/${encodeURIComponent(channelId)}`, decodeChannelPermission);

    if (channel === null || channel.id !== channelId) return false;

    if (channel.type === DM_CHANNEL_TYPE && (channel.guild_id === undefined || channel.guild_id === null)) {
      return true;
    }

    const { guildId } = options;

    if (guildId.length === 0 || channel.guild_id !== guildId) return false;

    const isDirect = DIRECT_CHANNEL_TYPES.has(channel.type);
    const isThread = THREAD_CHANNEL_TYPES.has(channel.type);

    if (!isDirect && (!isThread || channel.parent_id === null || channel.parent_id === undefined)) return false;

    const botId = "botUserId" in options ? options.botUserId : yield* options.readBotUserId;

    if (botId.length === 0) return false;

    const encodedGuild = encodeURIComponent(guildId);
    const parentId = isThread ? channel.parent_id : null;

    const [roles, member, parent] = yield* Effect.all([
      readParsed(`/guilds/${encodedGuild}/roles`, decodeRolePermissionList),
      readParsed(`/guilds/${encodedGuild}/members/${encodeURIComponent(botId)}`, decodeGuildMemberRoles),
      parentId === null || parentId === undefined ? Effect.succeed(undefined) : readParsed(`/channels/${encodeURIComponent(parentId)}`, decodeChannelPermission),
    ], { concurrency: "unbounded" });

    if (
      roles === null
      || member === null
      || (member.user !== undefined && member.user.id !== botId)
      || !roles.some(role => role.id === guildId)
      || member.roles.some(roleId => !roles.some(role => role.id === roleId))
    ) {
      return false;
    }

    let overwrites: readonly (typeof permissionOverwriteSchema.Type)[] | undefined;

    if (isDirect) {
      overwrites = channel.permission_overwrites;
    } else if (parent !== null && parent !== undefined && parent.id === parentId && parent.guild_id === guildId) {
      overwrites = parent.permission_overwrites;
    }

    if (overwrites === undefined) return false;

    const permissions = channelPermissions(guildId, roles, { permission_overwrites: overwrites }, member.roles, botId);

    if ((permissions & HISTORY_READ_PERMISSIONS) !== HISTORY_READ_PERMISSIONS) return false;

    if (channel.type === PRIVATE_THREAD_TYPE && (permissions & MANAGE_THREADS_PERMISSION) === 0n) return false;

    return true;
  });
}

export function discordHistoryReadable<R>(env: DiscordMessagesEnv, transport: DiscordFetch<R>): (channelId: string) => Effect.Effect<boolean, Error, R> {
  return createHistoryReadabilityVerifier({
    guildId: env.DISCORD_GUILD_ID,
    botUserId: env.DISCORD_APPLICATION_ID,
    getResponse: path => discordResponse(env, path, "GET", undefined, transport),
  });
}

export function discordMessages<R>(env: DiscordMessagesEnv, transport: DiscordFetch<R>, schema: Schema.Top & ResponseDecoder<DiscordMessage> = discordMessageSchema): DiscordMessageTransport<R> {
  const listSchema = Schema.Array(schema);

  return {
    listMessages: (channelId, limit, options?: DiscordMessagePageOptions) => discordRequest(env, discordMessagesPath(channelId, limit, options), "GET", listSchema, undefined, transport),
    createMessage: (channelId, payload) => discordRequest(env, `/channels/${encodeURIComponent(channelId)}/messages`, "POST", schema, payload, transport),
    verifyHistoryReadable: discordHistoryReadable(env, transport),
  };
}

export interface PostOnceLedgerOptions<RRead = never, RWrite = never, RBefore = never> {
  readonly now: () => string;
  readonly readResultRef: (jobId: string) => Effect.Effect<string | null, D1Failed, RRead>;
  readonly setResultRef: (jobId: string, resultRef: string) => Effect.Effect<void, D1Failed, RWrite>;
  readonly fence?: PostOnceFence | undefined;
  readonly beforeWrite?: (() => Effect.Effect<void, D1Failed, RBefore>) | undefined;
  readonly legacy?: boolean | undefined;
}

export const hasPostOnceAttempt = (jobKey: string, channelId?: string): Effect.Effect<boolean, D1Failed, PostOnceStore> =>
  Effect.flatMap(PostOnceStore, store => store.hasAttempt(jobKey, channelId));

export const postOnceAttemptOrigin = (jobKey: string): Effect.Effect<PostOnceAttemptOrigin | null, D1Failed, PostOnceStore> =>
  Effect.flatMap(PostOnceStore, store => store.attemptOrigin(jobKey));

export const clearPostOnceAttempts = (jobKey: string, fence?: PostOnceFence): Effect.Effect<void, D1Failed, PostOnceStore> =>
  Effect.flatMap(PostOnceStore, store => store.clearAttempts(jobKey, fence));

const failure = <A, R>(effect: Effect.Effect<A, D1Failed, R>): Effect.Effect<A, Error, R> =>
  Effect.mapError(effect, error => toError(error.cause));

export const postOnceLedger = <RRead = never, RWrite = never, RBefore = never>(
  options: PostOnceLedgerOptions<RRead, RWrite, RBefore>,
): PostOnceLedger<Error, PostOnceStore | RRead | RWrite | RBefore> => {
  const { now, readResultRef, setResultRef, fence, beforeWrite } = options;
  const isLegacy = options.legacy === true;

  return {
    readResultRef: jobId => failure(readResultRef(jobId)),
    setResultRef: (jobId, resultRef) => failure(setResultRef(jobId, resultRef)),
    readAttempt: (jobKey, channelId) => failure(Effect.flatMap(PostOnceStore, store => store.readAttempt(jobKey, channelId))).pipe(
      Effect.map((attempt): PostOnceAttempt | null => attempt === null && isLegacy ? { headBeforePost: null, scanAfter: null, scanMatchId: null, origin: "legacy" } : attempt),
    ),
    beginAttempt: (jobKey, channelId, headBeforePost) => Effect.gen(function* () {
      if (beforeWrite !== undefined) yield* failure(beforeWrite());
      const recorded = yield* failure(Effect.flatMap(PostOnceStore, store => store.beginAttempt(jobKey, channelId, headBeforePost, now(), fence)));

      if (!recorded) return yield* Effect.fail(fence === undefined ? new PostOnceError("unconfirmed", "A post-once attempt is already recorded") : new Error(fence.errorMessage));
    }),
    updateAttempt: (jobKey, channelId, progress) => Effect.gen(function* () {
      if (beforeWrite !== undefined) yield* failure(beforeWrite());
      const updated = yield* failure(Effect.flatMap(PostOnceStore, store => store.updateAttempt(jobKey, channelId, progress, now(), isLegacy, fence)));

      if (!updated) return yield* Effect.fail(fence === undefined ? new PostOnceError("unconfirmed", "Post-once attempt record is missing") : new Error(fence.errorMessage));
    }),
    clearAttempt: (jobKey, channelId) => Effect.gen(function* () {
      if (beforeWrite !== undefined) yield* failure(beforeWrite());
      yield* failure(Effect.flatMap(PostOnceStore, store => store.clearAttempt(jobKey, channelId, fence)));
    }),
  };
};

export const standalonePostOnceLedger = (now: () => string): PostOnceLedger<Error, PostOnceStore> =>
  postOnceLedger({
    now,
    readResultRef: jobKey => Effect.flatMap(PostOnceStore, store => store.readReceipt(jobKey)),
    setResultRef: (jobKey, resultRef) => Effect.flatMap(PostOnceStore, store => store.recordReceipt(jobKey, resultRef, now())),
  });

export const jobLedger = (
  actor: Actor,
  jobId: string,
  attempt: number,
  now: () => string,
  errorMessage = "Raid post result was not stored",
): PostOnceLedger<Error, JobsStore | PostOnceStore> =>
  postOnceLedger({
    now,
    readResultRef: id => Effect.map(Effect.flatMap(JobsStore, store => store.get(actor, { id })), row => row?.result_ref ?? null),
    setResultRef: (id, result_ref) =>
      Effect.flatMap(
        Effect.flatMap(JobsStore, store => store.setPostingResult(actor, { id, attempt, result_ref, now: now() })),
        saved => saved === null
          ? Effect.fail(new D1Failed({ operation: "discord-rest.setResultRef", cause: new Error(errorMessage) }))
          : Effect.void,
      ),
    fence: jobPostOnceFence(jobId, attempt, errorMessage),
  });
