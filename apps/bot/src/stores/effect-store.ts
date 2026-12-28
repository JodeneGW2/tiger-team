import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

const HOLDING = "('pending', 'sending', 'sent', 'uncertain')";

export interface ReactionInsertInput {
  readonly key: string;
  readonly requestId: string;
  readonly callId: string;
  readonly channelId: string;
  readonly memberId: string;
  readonly targetMessageId: string;
  readonly payloadJson: string;
  readonly now: string;
}

export interface GifReservationInput extends ReactionInsertInput {
  readonly quotaDay: string;
  readonly since: string;
  readonly dailyLimit: number;
}

export interface ClaimGifInput {
  readonly key: string;
  readonly provider: string;
  readonly link: string;
  readonly content: string;
  readonly since: string;
}

export interface LiveGifRecord {
  readonly key: string;
  readonly link: string | null;
}

export interface RecentGifRecord {
  readonly provider: string;
  readonly link: string;
}

export interface PendingEffectRecord {
  readonly effect_key: string;
  readonly kind: string;
  readonly channel_id: string;
  readonly target_message_id: string | null;
  readonly payload: string;
  readonly link: string | null;
}

const INSERT_REACTION_SQL = `INSERT OR IGNORE INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, payload, reserved_at)
    VALUES (?, ?, ?, 'react', ?, ?, ?, ?, ?)`;

const HAS_LIVE_EFFECT_KEY_SQL = "SELECT 1 FROM bot_effects WHERE effect_key = ? AND status NOT IN ('cancelled', 'failed')";

const INSERT_GIF_RESERVATION_SQL = `INSERT OR IGNORE INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, payload, quota_day, reserved_at)
    SELECT ?1, ?2, ?3, 'gif', ?4, ?5, ?6, ?7, ?8, ?9
    WHERE NOT EXISTS (SELECT 1 FROM bot_effects WHERE channel_id = ?4 AND kind = 'gif' AND status IN ${HOLDING} AND reserved_at > ?10)
    AND (SELECT COUNT(*) FROM bot_effects WHERE member_id = ?5 AND kind = 'gif' AND quota_day = ?8 AND status NOT IN ('cancelled', 'failed')) < ?11`;

const READ_LIVE_GIF_SQL = "SELECT effect_key AS key, link FROM bot_effects WHERE request_id = ? AND kind = 'gif' AND status NOT IN ('cancelled', 'failed')";

const CLAIM_GIF_SQL = `UPDATE bot_effects SET provider = ?1, link = ?2, payload = json_set(payload, '$.content', ?3) WHERE effect_key = ?4 AND status = 'pending'
    AND NOT EXISTS (SELECT 1 FROM bot_effects o WHERE o.kind = 'gif' AND o.provider = ?1 AND o.link = ?2 AND o.effect_key != ?4 AND o.status IN ${HOLDING} AND o.reserved_at >= ?5)`;

const CANCEL_SQL = "UPDATE bot_effects SET status = 'cancelled' WHERE effect_key = ? AND status IN ('pending', 'sending')";

const CANCEL_GIF_SEARCH_SQL = "UPDATE bot_effects SET status = 'cancelled' WHERE effect_key = ? AND kind = 'gif' AND status = 'pending' AND link IS NULL";

const START_GIF_SEND_SQL = `UPDATE bot_effects SET status = 'sending', send_started_at = ?1 WHERE effect_key = ?2 AND status = 'pending'
    AND NOT EXISTS (SELECT 1 FROM bot_effects o WHERE o.channel_id = bot_effects.channel_id AND o.kind = 'gif' AND o.effect_key != bot_effects.effect_key
      AND o.status IN ('sending', 'sent', 'uncertain') AND o.send_started_at > ?3)`;

const FINISH_GIF_SEND_SQL = "UPDATE bot_effects SET status = ?, sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END, discord_message_id = ? WHERE effect_key = ? AND status = 'sending'";

const LIST_RECENT_GIFS_SQL = "SELECT provider, link FROM bot_effects WHERE kind = 'gif' AND link IS NOT NULL AND status IN ('pending', 'sending', 'sent', 'uncertain') AND reserved_at >= ?";

const LIST_RECENT_REACTION_EMOJIS_SQL = "SELECT json_extract(payload, '$.emoji') AS emoji FROM bot_effects WHERE kind = 'react' AND request_id <> ? AND status NOT IN ('cancelled', 'failed') AND reserved_at >= ? ORDER BY reserved_at DESC LIMIT ?";

const MARK_SENDING_GIFS_UNCERTAIN_SQL = "UPDATE bot_effects SET status = 'uncertain' WHERE request_id = ? AND kind = 'gif' AND status = 'sending'";

const LIST_PENDING_FOR_DELIVERY_SQL = "SELECT effect_key, kind, channel_id, target_message_id, payload, link FROM bot_effects WHERE request_id = ? AND kind IN ('react', 'gif') AND status IN ('pending', 'sending') ORDER BY kind DESC, reserved_at";

const START_REACTION_SEND_SQL = "UPDATE bot_effects SET status = 'sending' WHERE effect_key = ? AND status IN ('pending', 'sending')";

const MARK_REACTION_SENT_SQL = "UPDATE bot_effects SET status = 'sent' WHERE effect_key = ? AND status = 'sending'";

const MARK_REACTION_FAILED_SQL = "UPDATE bot_effects SET status = 'failed' WHERE effect_key = ? AND status = 'sending'";

const HAS_UNSENT_SQL = "SELECT 1 FROM bot_effects WHERE request_id = ? AND kind IN ('react', 'gif') AND status IN ('pending', 'sending') LIMIT 1";

const LIST_RECENT_MEME_GIFS_SQL = "SELECT provider, link FROM meme_post_ledger WHERE link IS NOT NULL AND day >= ?";

const PRUNE_BOT_EFFECTS_SQL = "DELETE FROM bot_effects WHERE reserved_at < ?";

export function preparePruneBotEffectsStatement(
  db: D1Database,
  cutoff: string,
): D1PreparedStatement {
  return db.prepare(PRUNE_BOT_EFFECTS_SQL).bind(cutoff);
}

export class EffectStore extends Context.Service<EffectStore, {
  readonly insertReaction: (input: ReactionInsertInput) => Effect.Effect<boolean, D1Failed>;
  readonly hasLiveEffectKey: (key: string) => Effect.Effect<boolean, D1Failed>;
  readonly insertGifReservation: (input: GifReservationInput) => Effect.Effect<boolean, D1Failed>;
  readonly readLiveGif: (requestId: string) => Effect.Effect<LiveGifRecord | null, D1Failed>;
  readonly claimGif: (input: ClaimGifInput) => Effect.Effect<boolean, D1Failed>;
  readonly cancel: (key: string) => Effect.Effect<void, D1Failed>;
  readonly cancelGifSearch: (key: string) => Effect.Effect<void, D1Failed>;
  readonly startGifSend: (key: string, now: string, since: string) => Effect.Effect<boolean, D1Failed>;
  readonly finishGifSend: (key: string, outcome: "sent" | "failed" | "uncertain", now: string, discordMessageId?: string) => Effect.Effect<void, D1Failed>;
  readonly listRecentGifs: (since: string) => Effect.Effect<readonly RecentGifRecord[], D1Failed>;
  readonly listRecentReactionEmojis: (requestId: string, limit: number, since: string) => Effect.Effect<readonly (string | null)[], D1Failed>;
  readonly markSendingGifsUncertain: (requestId: string) => Effect.Effect<void, D1Failed>;
  readonly listPendingForDelivery: (requestId: string) => Effect.Effect<readonly PendingEffectRecord[], D1Failed>;
  readonly startReactionSend: (key: string) => Effect.Effect<boolean, D1Failed>;
  readonly markReactionSent: (key: string) => Effect.Effect<void, D1Failed>;
  readonly markReactionFailed: (key: string) => Effect.Effect<void, D1Failed>;
  readonly hasUnsent: (requestId: string) => Effect.Effect<boolean, D1Failed>;
  readonly listRecentMemeGifs: (day: string) => Effect.Effect<readonly RecentGifRecord[], D1Failed>;
}>()("tiger/bot/EffectStore") {
  static layer(db: D1Database): Layer.Layer<EffectStore> {
    return Layer.succeed(EffectStore, EffectStore.of({
      insertReaction: input => tryD1("effect.insertReaction", async () =>
        (await db.prepare(INSERT_REACTION_SQL)
          .bind(input.key, input.requestId, input.callId, input.channelId, input.memberId, input.targetMessageId, input.payloadJson, input.now)
          .run()).meta.changes === 1),

      hasLiveEffectKey: key => tryD1("effect.hasLiveEffectKey", async () =>
        await db.prepare(HAS_LIVE_EFFECT_KEY_SQL).bind(key).first() !== null),

      insertGifReservation: input => tryD1("effect.insertGifReservation", async () =>
        (await db.prepare(INSERT_GIF_RESERVATION_SQL)
          .bind(input.key, input.requestId, input.callId, input.channelId, input.memberId, input.targetMessageId, input.payloadJson, input.quotaDay, input.now, input.since, input.dailyLimit)
          .run()).meta.changes === 1),

      readLiveGif: requestId => tryD1("effect.readLiveGif", () =>
        db.prepare(READ_LIVE_GIF_SQL).bind(requestId).first<LiveGifRecord>()),

      claimGif: input => tryD1("effect.claimGif", async () =>
        (await db.prepare(CLAIM_GIF_SQL)
          .bind(input.provider, input.link, input.content, input.key, input.since)
          .run()).meta.changes === 1),

      cancel: key => Effect.asVoid(tryD1("effect.cancel", () =>
        db.prepare(CANCEL_SQL).bind(key).run())),

      cancelGifSearch: key => Effect.asVoid(tryD1("effect.cancelGifSearch", () =>
        db.prepare(CANCEL_GIF_SEARCH_SQL).bind(key).run())),

      startGifSend: (key, now, since) => tryD1("effect.startGifSend", async () =>
        (await db.prepare(START_GIF_SEND_SQL).bind(now, key, since).run()).meta.changes === 1),

      finishGifSend: (key, outcome, now, discordMessageId) => Effect.asVoid(tryD1("effect.finishGifSend", () =>
        db.prepare(FINISH_GIF_SEND_SQL).bind(outcome, outcome, now, discordMessageId ?? null, key).run())),

      listRecentGifs: since => tryD1("effect.listRecentGifs", async () =>
        (await db.prepare(LIST_RECENT_GIFS_SQL).bind(since).all<RecentGifRecord>()).results),

      listRecentReactionEmojis: (requestId, limit, since) => tryD1("effect.listRecentReactionEmojis", async () =>
        (await db.prepare(LIST_RECENT_REACTION_EMOJIS_SQL).bind(requestId, since, limit).all<{ readonly emoji: string | null }>()).results.map(row => row.emoji)),

      markSendingGifsUncertain: requestId => Effect.asVoid(tryD1("effect.markSendingGifsUncertain", () =>
        db.prepare(MARK_SENDING_GIFS_UNCERTAIN_SQL).bind(requestId).run())),

      listPendingForDelivery: requestId => tryD1("effect.listPendingForDelivery", async () =>
        (await db.prepare(LIST_PENDING_FOR_DELIVERY_SQL).bind(requestId).all<PendingEffectRecord>()).results),

      startReactionSend: key => tryD1("effect.startReactionSend", async () =>
        (await db.prepare(START_REACTION_SEND_SQL).bind(key).run()).meta.changes === 1),

      markReactionSent: key => Effect.asVoid(tryD1("effect.markReactionSent", () =>
        db.prepare(MARK_REACTION_SENT_SQL).bind(key).run())),

      markReactionFailed: key => Effect.asVoid(tryD1("effect.markReactionFailed", () =>
        db.prepare(MARK_REACTION_FAILED_SQL).bind(key).run())),

      hasUnsent: requestId => tryD1("effect.hasUnsent", async () =>
        await db.prepare(HAS_UNSENT_SQL).bind(requestId).first() !== null),

      listRecentMemeGifs: day => tryD1("effect.listRecentMemeGifs", async () =>
        (await db.prepare(LIST_RECENT_MEME_GIFS_SQL).bind(day).all<RecentGifRecord>()).results),
    }));
  }
}