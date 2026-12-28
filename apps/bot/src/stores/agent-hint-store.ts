import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { D1Failed, tryD1 } from "./d1.ts";

export class AgentHintBatchRequired extends Data.TaggedError("AgentHintBatchRequired")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export interface AgentHintWriteInput {
  readonly requestId: string;
  readonly kind: string;
  readonly model: string;
  readonly verdict: string;
  readonly score: number | null;
  readonly action: string;
  readonly now: string;
}

export interface RouteHintEntry {
  readonly kind: "skill" | "card";
  readonly verdict: string;
  readonly score: number | null;
}

export interface SaveRouteDecisionInput {
  readonly requestId: string;
  readonly model: string;
  readonly verdict: string;
  readonly score: number | null;
  readonly action: "opus" | "none";
  readonly now: string;
  readonly hints: readonly RouteHintEntry[];
}

export interface AgentHintRow {
  readonly kind: string;
  readonly verdict: string;
  readonly score: number | null;
  readonly action: string;
}

export interface PreviousRequestLookupInput {
  readonly channel: string;
  readonly requester: string;
  readonly since: string;
  readonly now: string;
  readonly id: string;
  readonly reference: string;
}

const INSERT_IGNORE_HINT_SQL = "INSERT OR IGNORE INTO agent_hints (request_id, kind, model, verdict, score, action, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)";

const INSERT_ROUTE_SIDE_HINT_SQL = `INSERT OR IGNORE INTO agent_hints (request_id, kind, model, verdict, score, action, created_at)
    SELECT ?, ?, ?, ?, ?, 'hint', ?
    WHERE NOT EXISTS (SELECT 1 FROM agent_hints WHERE request_id = ? AND kind = 'route')`;

export interface AgentHintService {
  readonly recordHint: (input: AgentHintWriteInput) => Effect.Effect<void, D1Failed>;
  readonly saveRouteDecision: (input: SaveRouteDecisionInput) => Effect.Effect<boolean, D1Failed>;
  readonly readRouteHints: (requestId: string) => Effect.Effect<readonly AgentHintRow[], D1Failed>;
  readonly findPreviousRequestIds: (input: PreviousRequestLookupInput) => Effect.Effect<readonly { readonly id: string }[], D1Failed>;
  readonly readRouteVerdict: (requestId: string) => Effect.Effect<string | null, D1Failed>;
}

export class AgentHintStore extends Context.Service<AgentHintStore, AgentHintService>()("tiger/bot/AgentHintStore") {
  static layer(db: D1Database): Layer.Layer<AgentHintStore> {
    return Layer.succeed(AgentHintStore, AgentHintStore.of({
      recordHint: input => Effect.asVoid(tryD1("agent-hint.recordHint", () =>
        db.prepare("INSERT OR REPLACE INTO agent_hints (request_id, kind, model, verdict, score, action, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(input.requestId, input.kind, input.model, input.verdict, input.score, input.action, input.now).run())),

      saveRouteDecision: input => {
        if (input.hints.length > 0 && db.batch === undefined) {
          return Effect.fail(new D1Failed({
            operation: "agent-hint.saveRouteDecision",
            cause: new AgentHintBatchRequired({
              operation: "agent-hint.saveRouteDecision",
              reason: "D1 batch is required for route hints",
            }),
          }));
        }

        return tryD1("agent-hint.saveRouteDecision", async () => {
          const route = db.prepare(INSERT_IGNORE_HINT_SQL).bind(input.requestId, "route", input.model, input.verdict, input.score, input.action, input.now);

          if (input.hints.length === 0) return (await route.run()).meta.changes === 1;

          if (db.batch === undefined) return false;

          const hints = input.hints.map(hint =>
            db.prepare(INSERT_ROUTE_SIDE_HINT_SQL).bind(input.requestId, hint.kind, input.model, hint.verdict, hint.score, input.now, input.requestId));

          const saved = await db.batch([...hints, route]);

          return saved.at(-1)?.meta.changes === 1;
        });
      },

      readRouteHints: requestId => tryD1("agent-hint.readRouteHints", async () =>
        (await db.prepare("SELECT kind, verdict, score, action FROM agent_hints WHERE request_id = ? AND kind IN ('route', 'skill', 'card')").bind(requestId).all<AgentHintRow>()).results),

      findPreviousRequestIds: input => tryD1("agent-hint.findPreviousRequestIds", async () =>
        (await db.prepare(`SELECT r.message_id AS id FROM bot_requests r
    WHERE r.channel_id = ? AND r.requester_id = ? AND r.state = 'gated' AND r.reason = 'answer' AND r.reply_id IS NOT NULL
      AND r.created_at >= ? AND r.created_at < ? AND r.message_id != ? AND CAST(r.message_id AS INTEGER) < CAST(? AS INTEGER)
      AND (r.reply_id = ? OR EXISTS (SELECT 1 FROM bot_messages m WHERE m.message_id = ? AND m.channel_id = r.channel_id AND m.direction = 'posted' AND m.reference_id = r.reply_id))
    LIMIT 2`).bind(input.channel, input.requester, input.since, input.now, input.id, input.id, input.reference, input.reference).all<{ readonly id: string }>()).results),

      readRouteVerdict: requestId => tryD1("agent-hint.readRouteVerdict", async () =>
        (await db.prepare("SELECT verdict FROM agent_hints WHERE request_id = ? AND kind = 'route'").bind(requestId).first<{ readonly verdict: string }>())?.verdict ?? null),
    }));
  }
}
