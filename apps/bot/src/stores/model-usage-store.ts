import type { D1Database } from "@tiger/core/d1-types";
import { PRIMARY_TEXT_CALLS_PER_MINUTE } from "@tiger/core/text-model";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface AiReservation {
  readonly kind: string;
  readonly requestId: string;
  readonly memberId: string;
  readonly now: string;
  readonly guildLimit: number;
  readonly memberLimit: number;
}

export interface ModelUsageService {
  readonly reserveAiRequest: (input: AiReservation) => Effect.Effect<boolean, D1Failed>;
  readonly reservePrimaryCall: (limit: number, id: string, nowMs: number) => Effect.Effect<boolean, D1Failed>;
  readonly recordUsage: (day: string, feature: string, inputTokens: number, outputTokens: number) => Effect.Effect<void, D1Failed>;
  readonly countFallback: (hour: string, reason: string) => Effect.Effect<void, D1Failed>;
}

export class ModelUsageStore extends Context.Service<ModelUsageStore, ModelUsageService>()("tiger/bot/ModelUsageStore") {
  static layer(db: D1Database): Layer.Layer<ModelUsageStore> {
    return Layer.succeed(ModelUsageStore, ModelUsageStore.of({
      reserveAiRequest: input => tryD1("model-usage.reserveAiRequest", async () => {
        const day = input.now.slice(0, 10);

        const existing = await db.prepare("SELECT 1 AS present FROM ai_reservations WHERE kind = ? AND request_id = ?")
          .bind(input.kind, input.requestId).first<{ readonly present: number }>();

        if (existing !== null) return true;

        const inserted = await db.prepare(`
    INSERT OR IGNORE INTO ai_reservations (kind, request_id, member_id, day, created_at)
    SELECT ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM ai_reservations WHERE kind = ? AND day = ?) < ?
      AND (SELECT COUNT(*) FROM ai_reservations WHERE kind = ? AND day = ? AND member_id = ?) < ?
  `).bind(input.kind, input.requestId, input.memberId, day, input.now,
          input.kind, day, input.guildLimit, input.kind, day, input.memberId, input.memberLimit).run();

        return inserted.meta.changes === 1;
      }),

      reservePrimaryCall: (limit, id, nowMs) => tryD1("model-usage.reservePrimaryCall", async () => {
        await db.prepare("DELETE FROM ai_glm_calls WHERE called_at <= ?").bind(nowMs - 60_000).run();

        const result = await db.prepare(`INSERT INTO ai_glm_calls (id, called_at)
    SELECT ?, ? WHERE (SELECT COUNT(*) FROM ai_glm_calls WHERE called_at > ?) < ?`)
          .bind(id, nowMs, nowMs - 60_000, Math.min(limit, PRIMARY_TEXT_CALLS_PER_MINUTE)).run();

        return result.meta.changes === 1;
      }),

      recordUsage: (day, feature, inputTokens, outputTokens) => tryD1("model-usage.recordUsage", async () => {
        await db.prepare(`INSERT INTO ai_daily_usage (day, feature, input_tokens, output_tokens) VALUES (?, ?, ?, ?)
      ON CONFLICT(day, feature) DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens,
        output_tokens = output_tokens + excluded.output_tokens`)
          .bind(day, feature, inputTokens, outputTokens).run();
      }),

      countFallback: (hour, reason) => tryD1("model-usage.countFallback", async () => {
        await db.prepare(`INSERT INTO ai_fallback_hours (hour, reason, calls) VALUES (?, ?, 1)
      ON CONFLICT(hour, reason) DO UPDATE SET calls = calls + 1`)
          .bind(hour, reason).run();
      }),
    }));
  }
}
