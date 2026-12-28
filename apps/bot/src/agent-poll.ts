import { type DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { BotOperation } from "./operation-layer.ts";
import { D1Failed } from "./stores/d1.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { Snowflake } from "./capabilities/discord-id.ts";
import { createPollAction, Polls, type PollOutage } from "./capabilities/poll.ts";
import { findLeaseLost, type LeaseLost } from "./capabilities/lease.ts";
import { isRateLimit } from "./agent-rate-limit.ts";
import { AdminHttpError, adminDiscord } from "./discord-admin-http.ts";
import { channelPermissions } from "./discord-permissions.ts";
import { nonceFor } from "./nonce.ts";
import { adminRead } from "./discord-calls.ts";
import type { ChannelAudience } from "./agent-tool-registry.ts";
import type { PrivacyLedger } from "./privacy-ledger.ts";

interface PollEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID: string;
}

const bits = Schema.String.check(Schema.isPattern(/^\d+$/u));

const rolesSchema = Schema.Array(Schema.Struct({ id: Snowflake, permissions: bits }));

const channelSchema = Schema.Struct({
  id: Snowflake,
  type: Schema.Finite,
  parent_id: Schema.optional(Schema.NullOr(Snowflake)),
  permission_overwrites: Schema.Array(Schema.Struct({ id: Snowflake, type: Schema.Literals([0, 1]), allow: bits, deny: bits })).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
});

const memberSchema = Schema.Struct({ roles: Schema.Array(Snowflake) });

const guildSchema = Schema.Struct({ owner_id: Snowflake });

const postedSchema = Schema.Struct({ id: Schema.String });

const decodeRoles = Schema.decodeUnknownSync(rolesSchema);

const decodeChannel = Schema.decodeUnknownSync(channelSchema);

const decodeMember = Schema.decodeUnknownSync(memberSchema);

const decodeGuild = Schema.decodeUnknownSync(guildSchema);

const decodePosted = Schema.decodeUnknownSync(postedSchema);

const SEND_MESSAGES = 1n << 11n;

const SEND_IN_THREADS = 1n << 38n;

const THREAD_TYPES = new Set([10, 11, 12]);

function memberCanSend<R>(env: PollEnv, transport: DiscordFetch<R>, memberId: string, channelId: string): Effect.Effect<boolean, Error, R> {
  const read = <T>(path: string, decode: ReturnType<typeof Schema.decodeUnknownSync<Schema.Decoder<T, never>>>) => adminRead(env, transport, path, decode);

  return Effect.gen(function* () {
    const [roles, channel, member, guild] = yield* Effect.all([
      read(`/guilds/${env.DISCORD_GUILD_ID}/roles`, decodeRoles),
      read(`/channels/${channelId}`, decodeChannel),
      read(`/guilds/${env.DISCORD_GUILD_ID}/members/${memberId}`, decodeMember),
      read(`/guilds/${env.DISCORD_GUILD_ID}`, decodeGuild),
    ], { concurrency: "unbounded" });

    if (guild.owner_id === memberId) return true;
    const thread = THREAD_TYPES.has(channel.type) && channel.parent_id !== null && channel.parent_id !== undefined;
    const source = thread ? yield* read(`/channels/${channel.parent_id}`, decodeChannel) : channel;

    return (channelPermissions(env.DISCORD_GUILD_ID, roles, source, member.roles, memberId) & (thread ? SEND_IN_THREADS : SEND_MESSAGES)) !== 0n;
  });
}

const outage = (message: string) => (error: Error): Effect.Effect<never, PollOutage | LeaseLost | D1Failed> => {
  if (isRateLimit(error)) return Effect.die(error);
  const lease = findLeaseLost(error);

  if (lease !== null) return Effect.fail(error instanceof D1Failed ? error : lease);

  return Effect.fail({ error: message });
};

export function pollTools(env: PollEnv, transport: DiscordFetch<BotOperation>, context: { readonly requestId: string; readonly requester: string; readonly channelId: string; readonly dm: boolean; readonly audience: ChannelAudience | undefined; readonly ledger: PrivacyLedger }): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const polls = {
    canSend: () => Effect.catch(memberCanSend(env, transport, context.requester, context.channelId), outage("I could not check the permissions of this channel just now, so no poll was posted. Try again in a moment.")),
    leaks: text => context.dm || context.audience === "officers" ? [] : context.ledger.officerLeaks(text),
    post: (poll, callId) => Effect.gen(function* () {
      const nonce = yield* Effect.promise(() => nonceFor(`poll:${context.requestId}:${callId}`));

      const reply = yield* adminDiscord(env, transport, `/channels/${context.channelId}/messages`, "POST", {
        poll: { question: { text: poll.question }, answers: poll.answers.map(text => ({ poll_media: { text } })), duration: poll.durationHours, allow_multiselect: poll.multiselect, layout_type: 1 },
        allowed_mentions: { parse: [] },
        nonce, enforce_nonce: true,
      });

      return { messageId: (yield* Effect.tryPromise({ try: async () => decodePosted(await reply.json()), catch: toError })).id };
    }).pipe(
      Effect.catch((error): Effect.Effect<"refused", Error> => error instanceof AdminHttpError && (error.status === 403 || error.status === 404) ? Effect.succeed("refused" as const) : Effect.fail(error)),
      Effect.catch(outage("Discord did not confirm the poll, so it may or may not be posted. Look in the channel before you try again.")),
    ),
  } satisfies Omit<Polls["Service"], "callId">;

  return [chatTool(createPollAction, call => Context.make(Polls, { ...polls, callId: call?.id }))];
}
