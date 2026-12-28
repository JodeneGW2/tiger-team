import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { addReaction, discordFetchWithRetry, type DiscordFetch, DISCORD_API } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import { D1Failed } from "./stores/d1.ts";
import { EffectStore } from "./stores/effect-store.ts";
import { recoverEffectWith } from "./background-failures.ts";
import type { GifPost } from "./gif.ts";
import { nonceFor } from "./nonce.ts";

export const GIF_CHANNEL_INTERVAL_MS = 2 * 60_000;

export const GIF_MEMBER_DAILY_LIMIT = 10;

export interface EffectTarget {
  readonly requestId: string;
  readonly callId: string;
  readonly channelId: string;
  readonly memberId: string;
  readonly messageId: string;
}

const effectKey = (target: Pick<EffectTarget, "requestId" | "callId">) => `${target.requestId}:${target.callId}`;

export const queueReaction = (
  target: EffectTarget,
  emoji: string,
  now: string,
): Effect.Effect<"queued" | "cooldown", D1Failed, EffectStore> =>
  Effect.gen(function* () {
    const key = effectKey(target);
    const store = yield* EffectStore;

    const inserted = yield* store.insertReaction({
      key,
      requestId: target.requestId,
      callId: target.callId,
      channelId: target.channelId,
      memberId: target.memberId,
      targetMessageId: target.messageId,
      payloadJson: JSON.stringify({ emoji }),
      now,
    });

    if (inserted) return "queued";

    return (yield* store.hasLiveEffectKey(key)) ? "queued" : "cooldown";
  });

export const reserveGif = (
  target: EffectTarget,
  payload: { readonly phrase: string; readonly wow: boolean },
  now: string,
): Effect.Effect<"reserved" | "cooldown" | "replay" | "searching", D1Failed, EffectStore> =>
  Effect.gen(function* () {
    const key = effectKey(target);
    const since = new Date(Date.parse(now) - GIF_CHANNEL_INTERVAL_MS).toISOString();
    const store = yield* EffectStore;

    const inserted = yield* store.insertGifReservation({
      key,
      requestId: target.requestId,
      callId: target.callId,
      channelId: target.channelId,
      memberId: target.memberId,
      targetMessageId: target.messageId,
      payloadJson: JSON.stringify(payload),
      quotaDay: now.slice(0, 10),
      now,
      since,
      dailyLimit: GIF_MEMBER_DAILY_LIMIT,
    });

    if (inserted) return "reserved";
    const existing = yield* liveGif(target.requestId);

    return existing === null ? "cooldown" : existing.link !== null ? "replay" : "searching";
  });

const decodeLiveGif = Schema.decodeUnknownSync(Schema.NullOr(Schema.Struct({ key: Schema.String, link: Schema.NullOr(Schema.String) })));

export const liveGif = (requestId: string): Effect.Effect<ReturnType<typeof decodeLiveGif>, D1Failed, EffectStore> =>
  Effect.flatMap(EffectStore, store => store.readLiveGif(requestId)).pipe(Effect.map(decodeLiveGif));

export const claimGif = (key: string, gif: GifPost, since: string): Effect.Effect<boolean, D1Failed, EffectStore> =>
  Effect.flatMap(EffectStore, store => store.claimGif({
    key,
    provider: gif.provider,
    link: gif.link,
    content: gif.content,
    since,
  }));

export const cancelEffect = (key: string): Effect.Effect<void, D1Failed, EffectStore> =>
  Effect.flatMap(EffectStore, store => store.cancel(key));

export const cancelGifSearch = (key: string): Effect.Effect<void, D1Failed, EffectStore> =>
  Effect.flatMap(EffectStore, store => store.cancelGifSearch(key));

export const startGifSend = (key: string, now: string): Effect.Effect<boolean, D1Failed, EffectStore> => {
  const since = new Date(Date.parse(now) - GIF_CHANNEL_INTERVAL_MS).toISOString();

  return Effect.flatMap(EffectStore, store => store.startGifSend(key, now, since));
};

interface GifMessage {
  readonly channelId: string;
  readonly content: string;
  readonly nonceKey: string;
  readonly replyTo: string | null;
  readonly deadline?: number | undefined;
}

type GifSent = { readonly ok: true; readonly id: ReturnType<typeof decodeMessageId> } | { readonly ok: false; readonly status: number };

function postGifMessage<R>(env: { readonly DISCORD_BOT_TOKEN: string }, transport: DiscordFetch<R>, message: GifMessage): Effect.Effect<Response, Error, R> {
  return Effect.flatMap(Effect.promise(() => nonceFor(message.nonceKey)), nonce => discordFetchWithRetry(transport, `${DISCORD_API}/channels/${message.channelId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      content: message.content,
      allowed_mentions: { parse: [] },
      message_reference: message.replyTo === null ? undefined : { message_id: message.replyTo, fail_if_not_exists: false },
      nonce, enforce_nonce: true,
    }),
  }, { deadline: message.deadline }));
}

export const recentEffectGifs = (since: string): Effect.Effect<ReadonlySet<string>, D1Failed, EffectStore> =>
  Effect.flatMap(EffectStore, store => store.listRecentGifs(since)).pipe(
    Effect.map(rows => new Set(rows.map(row => `${row.provider} ${row.link}`))),
  );

export const recentReactionEmojis = (
  requestId: string,
  limit: number,
  since: string,
): Effect.Effect<readonly string[], never, EffectStore> =>
  recoverEffectWith(
    "bot_effects_recovery",
    "list_recent_reaction_emojis",
    () => [],
    Effect.flatMap(EffectStore, store => store.listRecentReactionEmojis(requestId, limit, since)).pipe(
      Effect.map(emojis => emojis.flatMap(emoji => emoji === null ? [] : [emoji])),
    ),
  );

function warn(event: string, errorName: string): void {
  console.warn(JSON.stringify({ event, error: errorName }));
}

const effectRow = Schema.Struct({ effect_key: Schema.String, kind: Schema.Literals(["react", "gif"]), channel_id: Schema.String, target_message_id: Schema.NullOr(Schema.String), payload: Schema.String, link: Schema.NullOr(Schema.String) });

const decodeEffectRows = Schema.decodeUnknownSync(Schema.Array(effectRow));

const decodeReactionPayload = Schema.decodeUnknownSync(Schema.Struct({ emoji: Schema.String }));

const decodeGifPayload = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String) }));

const decodeMessageId = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));

export interface EffectEnv {
  readonly DISCORD_BOT_TOKEN: string;
}

export interface DeliveryOptions<G = never> {
  readonly gate?: () => Effect.Effect<boolean, never, G>;
  readonly clock?: () => string;
  readonly deadline?: number;
}

const errorNameOf = (error: D1Failed): string =>
  error.cause instanceof Error ? error.cause.constructor.name : "unknown";

const toEffectError = (operation: string) => (cause: unknown): D1Failed =>
  new D1Failed({ operation, cause });

const sendReaction = <R>(
  env: EffectEnv,
  transport: DiscordFetch<R>,
  row: typeof effectRow.Type,
  deadline?: number,
): Effect.Effect<void, D1Failed, EffectStore | R> =>
  Effect.gen(function* () {
    const payload = yield* Effect.try({
      try: () => decodeReactionPayload(JSON.parse(row.payload)),
      catch: toEffectError("bot-effects.decodeReaction"),
    });

    if (row.target_message_id === null) return;
    const targetMessageId = row.target_message_id;
    const store = yield* EffectStore;

    if (!(yield* store.startReactionSend(row.effect_key))) return;

    yield* addReaction(transport, env.DISCORD_BOT_TOKEN, row.channel_id, targetMessageId, payload.emoji, deadline).pipe(
      Effect.mapError(failed => toEffectError("bot-effects.addReaction")(failed)),
      Effect.flatMap(() => store.markReactionSent(row.effect_key)),
      Effect.catch(error => Effect.gen(function* () {
        yield* store.markReactionFailed(row.effect_key);
        warn("bot_reaction_failed", errorNameOf(error));
      })),
    );
  });

const sendGif = <R>(
  env: EffectEnv,
  transport: DiscordFetch<R>,
  row: typeof effectRow.Type,
  clock: () => string,
  deadline?: number,
): Effect.Effect<void, D1Failed, EffectStore | R> =>
  Effect.gen(function* () {
    const content = yield* Effect.try({
      try: () => decodeGifPayload(JSON.parse(row.payload)).content,
      catch: toEffectError("bot-effects.decodeGif"),
    });

    if (row.link === null || content === undefined || !(yield* startGifSend(row.effect_key, clock()))) {
      yield* cancelEffect(row.effect_key);

      return;
    }

    const store = yield* EffectStore;
    yield* postGifMessage(env, transport, { channelId: row.channel_id, content, nonceKey: `gif:${row.effect_key}`, replyTo: row.target_message_id, deadline }).pipe(
      Effect.flatMap((response): Effect.Effect<GifSent, Error> => response.ok
        ? Effect.tryPromise({ try: async () => ({ ok: true as const, id: decodeMessageId(await response.json().catch(() => null)) }), catch: toError })
        : Effect.succeed({ ok: false as const, status: response.status })),
      Effect.mapError(toEffectError("bot-effects.postGif")),
      Effect.flatMap(result =>
        result.ok
          ? store.finishGifSend(row.effect_key, "sent", clock(), Option.isSome(result.id) ? result.id.value.id : undefined)
          : store.finishGifSend(row.effect_key, result.status >= 500 ? "uncertain" : "failed", clock(), undefined),
      ),
      Effect.catch(error => Effect.gen(function* () {
        yield* store.finishGifSend(row.effect_key, "uncertain", clock(), undefined);
        warn("bot_gif_failed", errorNameOf(error));
      })),
    );
  });

export const deliverEffects = <R, G = never>(
  env: EffectEnv,
  transport: DiscordFetch<R>,
  requestId: string,
  options: DeliveryOptions<G> = {},
): Effect.Effect<void, D1Failed, EffectStore | R | G> =>
  Effect.gen(function* () {
    const clock = options.clock ?? (() => new Date().toISOString());
    const store = yield* EffectStore;

    yield* store.markSendingGifsUncertain(requestId);
    const rows = decodeEffectRows(yield* store.listPendingForDelivery(requestId));

    for (const [index, row] of rows.entries()) {
      const stop = yield* Effect.gen(function* () {
        const gate = options.gate;

        const allowed = (options.deadline !== undefined && options.deadline - Date.now() < 1_500)
          ? false
          : gate === undefined
            ? true
            : yield* gate();

        if (!allowed) {
          for (const rest of rows.slice(index)) yield* cancelEffect(rest.effect_key);

          return true;
        }

        if (row.kind === "react") yield* sendReaction(env, transport, row, options.deadline);
        else yield* sendGif(env, transport, row, clock, options.deadline);

        return false;
      }).pipe(
        Effect.catch(error => Effect.sync(() => {
          warn("bot_effect_failed", errorNameOf(error));

          return false;
        })),
      );

      if (stop) return;
    }
  });

export const hasUnsentEffects = (requestId: string): Effect.Effect<boolean, D1Failed, EffectStore> =>
  Effect.flatMap(EffectStore, store => store.hasUnsent(requestId));
