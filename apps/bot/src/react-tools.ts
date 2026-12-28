import type { BotOperation } from "./operation-layer.ts";
import type { D1Failed } from "./stores/d1.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { toError } from "@tiger/core/error";
import type { DiscordFetch } from "@tiger/core/discord";
import { adminDiscord } from "./discord-admin-http.ts";
import { recoverEffectWith } from "./background-failures.ts";
import { dieOnLeaseStop } from "./lease-stop.ts";
import { cancelGifSearch, claimGif, liveGif, queueReaction, recentEffectGifs, recentReactionEmojis, reserveGif, type EffectTarget } from "./bot-effects.ts";
import { plannerTool } from "./capabilities/chat-tool.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { GifQueue, postGifAction, reactAction, Reacting, serverEmojiLabels, type ServerEmoji } from "./capabilities/reactions.ts";
import { aboutWarcraft, chooseProvider, cleanQuery, lookupGif, memeTheme, titleMatches, type GifEnv } from "./gif.ts";
import { GIF_STEP_MS } from "./loop-limits.ts";
import type { PrivacyLedger } from "./privacy-ledger.ts";
import { EffectStore } from "./stores/effect-store.ts";

const decodeServerEmojis = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.NullOr(Schema.String), name: Schema.NullOr(Schema.String), available: Schema.optional(Schema.Boolean) })));

const DAY_MS = 86_400_000;

const REPEAT_DAYS = 60;

const RECENT_REACTIONS = 4;

const REPEAT_WINDOW_MS = 7 * DAY_MS;

const before = (now: string, ms: number) => new Date(Date.parse(now) - ms).toISOString();

interface ReactEnv extends GifEnv {
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
}

interface ReactContext {
  readonly requestId: string;
  readonly channelId: string;
  readonly memberId: string;
  readonly messageId: string;
  readonly now: string;
  readonly transport: DiscordFetch<BotOperation>;
  readonly ledger: PrivacyLedger;
}

function readServerEmojis<R>(env: Omit<ReactEnv, "DB">, transport: DiscordFetch<R>): Effect.Effect<ServerEmoji[] | null, never, R> {
  return adminDiscord(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/emojis`).pipe(
    Effect.flatMap(response => Effect.tryPromise({
      try: async () => decodeServerEmojis(await response.json()).flatMap(item => item.id !== null && item.name !== null && item.available !== false ? [{ id: item.id, name: item.name }] : []),
      catch: toError,
    })),
    dieOnLeaseStop,
    program => recoverEffectWith("react_tools_recovery", "read_server_emojis", () => null, program),
  );
}

export function serverEmojiNames<R>(env: Omit<ReactEnv, "DB">, transport: DiscordFetch<R>): Effect.Effect<string[], never, R> {
  return Effect.map(readServerEmojis(env, transport), emojis => serverEmojiLabels(emojis ?? []));
}

const recentGifs = (since: string) => Effect.gen(function* () {
  const rows = yield* Effect.flatMap(EffectStore, store => store.listRecentMemeGifs(since.slice(0, 10)));

  return new Set([...rows.map(row => `${row.provider} ${row.link}`), ...yield* recentEffectGifs(since)]);
});

const makeTarget = (context: ReactContext, callId: string): EffectTarget => ({
  requestId: context.requestId,
  callId,
  channelId: context.channelId,
  memberId: context.memberId,
  messageId: context.messageId,
});

const reactServices = (
  env: Omit<ReactEnv, "DB">,
  context: ReactContext,
  callId: string | undefined,
) => Context.make(Reacting, {
  callId,
  serverEmojis: () => readServerEmojis(env, context.transport),
  recent: () => recentReactionEmojis(context.requestId, RECENT_REACTIONS, before(context.now, REPEAT_WINDOW_MS)),
  queue: (emoji, id) => queueReaction(makeTarget(context, id), emoji, context.now),
});

const gifServices = (
  env: Omit<ReactEnv, "DB">,
  context: ReactContext,
  callId: string | undefined,
) => {
  const gifSince = () => before(context.now, REPEAT_DAYS * DAY_MS);

  return Context.make(GifQueue, {
    callId,
    query: (phrase, wow) => wow && !phrase ? memeTheme(context.now.slice(0, 10), 1) : cleanQuery(phrase),
    keyFor: id => `${context.requestId}:${id}`,
    live: () => liveGif(context.requestId),
    available: () => Effect.promise(async () => {
      const provider = await chooseProvider(context.messageId);

      return Boolean(provider === "giphy" ? env.GIPHY_API_KEY : env.KLIPY_API_KEY);
    }),
    leaks: query => context.ledger.outsideLeaks(query),
    reserve: (id, query, wow) => reserveGif(makeTarget(context, id), { phrase: query, wow }, context.now),
    recent: () => recentGifs(gifSince()),
    pick: ({ key, callKey, query, wow, recent }) => Effect.gen(function* () {
      const chosen = yield* lookupGif(env, context.transport, {
        providerSeed: context.messageId, callKey, query, now: context.now, limitMs: GIF_STEP_MS,
        skip: (found, link, text) => recent.has(`${found} ${link}`) || !(wow ? aboutWarcraft(text) : titleMatches(text, query)),
      });

      return chosen === null ? null : { provider: chosen.provider, link: chosen.link, claimed: yield* claimGif(key, chosen, gifSince()) };
    }),
    cancel: key => cancelGifSearch(key),
    reportFailure: error => console.warn(JSON.stringify({ event: "bot_gif_search_failed", error })),
  });
};

export const reactTools = (
  env: Omit<ReactEnv, "DB">,
  context: ReactContext,
): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] => [
  plannerTool(reactAction, call => reactServices(env, context, call?.id)),
  plannerTool(postGifAction, call => gifServices(env, context, call?.id)),
];
