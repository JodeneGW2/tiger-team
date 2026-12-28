import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { type D1Failed } from "./stores/d1.ts";
import { RequestStore } from "./stores/request-store.ts";
import { AdminHttpError } from "./discord-admin-http.ts";
import type { PreloadMessage } from "./channel-context.ts";
import { adminRead } from "./discord-calls.ts";

const decodeGuildMember = Schema.decodeUnknownSync(Schema.Struct({ user: Schema.Struct({ id: Snowflake }) }));

const decodeDirectChannel = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake, type: Schema.Finite, recipients: Schema.optional(Schema.Array(Schema.Struct({ id: Snowflake }))) }));

export const NOT_A_MEMBER = "Hey, I only chat in DMs with members of the Tiger Team server. If you want to join us, you can apply at https://tigerteam.gg/apply.";

export function isDmChannel(channelId: string): Effect.Effect<boolean, D1Failed, RequestStore> {
  return Effect.flatMap(RequestStore, store => store.isDmChannel(channelId));
}

export function markDmChannel(channelId: string, userId: string, now: string): Effect.Effect<void, D1Failed, RequestStore> {
  return Effect.flatMap(RequestStore, store => store.markDmChannel(channelId, userId, now));
}

export function guildMembership(env: { readonly DISCORD_BOT_TOKEN: string; readonly DISCORD_GUILD_ID: string }, transport: DiscordFetch, userId: string): Effect.Effect<"member" | "other" | "unknown"> {
  return adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/members/${userId}`, decodeGuildMember).pipe(
    Effect.map(member => member.user.id === userId ? "member" as const : "unknown" as const),
    Effect.catch(error => Effect.succeed(error instanceof AdminHttpError && error.status === 404 ? "other" as const : "unknown" as const)),
  );
}

export function isDirectChannel(env: { readonly DISCORD_BOT_TOKEN: string }, transport: DiscordFetch, channelId: string, userId: string): Effect.Effect<"direct" | "other" | "unknown"> {
  return adminRead(env, transport, `/channels/${channelId}`, decodeDirectChannel).pipe(
    Effect.map(channel => channel.id === channelId && channel.type === 1 && channel.recipients?.length === 1 && channel.recipients[0]?.id === userId ? "direct" as const : "other" as const),
    Effect.catch(error => Effect.succeed(error instanceof AdminHttpError && (error.status === 403 || error.status === 404) ? "other" as const : "unknown" as const)),
  );
}

const controls = Schema.Array(Schema.Struct({ components: Schema.optional(Schema.Array(Schema.Struct({ custom_id: Schema.optional(Schema.String) }))) }));

const message = Schema.Struct({ components: Schema.optional(controls), id: Snowflake, channel_id: Snowflake, content: Schema.String, timestamp: Schema.String, edited_timestamp: Schema.optional(Schema.NullOr(Schema.String)), author: Schema.Struct({ id: Snowflake, bot: Schema.optional(Schema.Boolean) }) });

const decodeMessage = Schema.decodeUnknownSync(message);

const decodeMessagePage = Schema.decodeUnknownSync(Schema.Array(message).check(Schema.isMaxLength(50)));

type DirectPreload = { readonly messages: readonly PreloadMessage[]; readonly replyTarget: PreloadMessage | null; readonly replyTo: string | null } | { readonly error: string };

export function readDirectPreload<R>(env: { readonly DISCORD_BOT_TOKEN: string }, transport: DiscordFetch<R>, channelId: string, requestId: string, requester: string, referenceId: string | null, nameOf: string): Effect.Effect<DirectPreload, never, R> {
  return Effect.gen(function* () {
    const page = yield* adminRead(env, transport, `/channels/${channelId}/messages?before=${requestId}&limit=30`, decodeMessagePage);
    const source = (item: typeof message.Type): PreloadMessage => ({ id: item.id, channel_id: item.channel_id, author: item.author.id === requester ? nameOf : "you (the bot)", timestamp: item.timestamp, edited_timestamp: item.edited_timestamp ?? null, content: item.content.slice(0, 800), url: `https://discord.com/channels/@me/${channelId}/${item.id}` });
    const own = page.filter(item => item.author.id === requester && item.content.trim() !== "").toSorted((a, b) => Number(BigInt(a.id) - BigInt(b.id)));
    let target: PreloadMessage | null = null;

    if (referenceId !== null) {
      const item = yield* adminRead(env, transport, `/channels/${channelId}/messages/${referenceId}`, decodeMessage).pipe(
        Effect.catch(error => error instanceof AdminHttpError && error.status === 404 ? Effect.succeed(null) : Effect.fail(error)),
      );

      if (item !== null) {
        const survey = item.components?.some(group => group.components?.some(button => button.custom_id?.startsWith("tiger-team:command:survey:")));

        target = source(survey ? { ...item, content: "Private survey controls. Check the current survey before editing." } : item);
      }
    }

    return { messages: own.map(source), replyTarget: target, replyTo: target?.url ?? null };
  }).pipe(Effect.catch(() => Effect.succeed({ error: "I could not read this DM's history. Try again later." })));
}
