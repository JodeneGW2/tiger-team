import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";
import { preparePruneBotEffectsStatement } from "./effect-store.ts";

export interface SaveBotMessageInput {
  readonly id: string;
  readonly channel: string;
  readonly author: string;
  readonly direction: "received" | "posted";
  readonly content: string;
  readonly reference: string | null;
  readonly now: string;
}

export interface SavePlannerTraceInput {
  readonly requestId: string;
  readonly round: number;
  readonly callId: string;
  readonly tool: string;
  readonly arguments: string;
  readonly result: string;
  readonly now: string;
}

export interface KnowledgeSectionRow {
  readonly title: string;
  readonly url: string;
  readonly text: string;
}

export interface PruneHistoryCutoffs {
  readonly memberMemory: string;
  readonly botMessages: string;
  readonly professionToolCalls: string;
  readonly characterSpecCalls: string;
  readonly wclQueryCalls: string;
  readonly agentChannelReads: string;
  readonly plannerToolTraces: string;
  readonly plannerRounds: string;
  readonly serverSnapshots: string;
  readonly webSearchRequests: string;
  readonly botEffects: string;
  readonly botLoopRequests: string;
  readonly addonDiagnostics: string;
  readonly addonDiagnosticSamples: string;
  readonly addonReports: string;
  readonly now: string;
}

export interface SkillTraceRow {
  readonly callId: string;
  readonly tool: string;
  readonly result: string;
}

const REQUEST_OUTCOME_SQL = "coalesce(a.state, r.result_outcome, r.state) || ' ' || coalesce(a.result, r.result_reason, r.reason, '')";

export interface BotHistoryService {
  readonly saveMessage: (input: SaveBotMessageInput) => Effect.Effect<void, D1Failed>;
  readonly savePlannerTrace: (input: SavePlannerTraceInput) => Effect.Effect<void, D1Failed>;
  readonly syncKnowledgeSections: (sections: readonly KnowledgeSectionRow[]) => Effect.Effect<void, D1Failed>;
  readonly syncRequestSearch: (since: string) => Effect.Effect<void, D1Failed>;
  readonly pruneHistory: (cutoffs: PruneHistoryCutoffs) => Effect.Effect<void, D1Failed>;
  readonly listSkillTrace: (requestId: string) => Effect.Effect<readonly SkillTraceRow[], D1Failed>;
}

export class BotHistoryStore extends Context.Service<BotHistoryStore, BotHistoryService>()("tiger/bot/BotHistoryStore") {
  static layer(db: D1Database): Layer.Layer<BotHistoryStore> {
    return Layer.succeed(BotHistoryStore, BotHistoryStore.of({
      saveMessage: input => Effect.asVoid(tryD1("bot-history.saveMessage", () =>
        db.prepare(`INSERT INTO bot_messages (message_id, channel_id, author_id, direction, content, reference_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_id) DO UPDATE SET content = excluded.content`)
          .bind(input.id, input.channel, input.author, input.direction, input.content, input.reference, input.now).run())),

      savePlannerTrace: input => Effect.asVoid(tryD1("bot-history.savePlannerTrace", () =>
        db.prepare(`INSERT OR REPLACE INTO planner_tool_traces (request_id, round, call_id, tool, arguments, result, created_at)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE NOT EXISTS (
        SELECT 1 FROM profession_tool_calls WHERE request_id = ?1 AND call_id = ?3
      ) AND NOT EXISTS (
        SELECT 1 FROM planner_tool_traces
        WHERE request_id = ?1 AND round = ?2 AND call_id = ?3
          AND tool IN ('read_channel_context', 'search_channel_messages')
          AND CASE WHEN json_valid(result) THEN json_type(result, '$.messages') END = 'array'
      )`)
          .bind(input.requestId, input.round, input.callId, input.tool, input.arguments, input.result, input.now).run())),

      syncKnowledgeSections: sections => tryD1("bot-history.syncKnowledgeSections", async () => {
        if (!db.batch) return;
        const current = await db.prepare("SELECT title, url, text FROM knowledge_sections ORDER BY id").all<KnowledgeSectionRow>();

        if (JSON.stringify(current.results) === JSON.stringify(sections)) return;
        await db.batch([
          db.prepare("DELETE FROM knowledge_sections"),
          ...sections.map((section, id) => db.prepare("INSERT INTO knowledge_sections(id, title, url, text) VALUES (?, ?, ?, ?)").bind(id + 1, section.title, section.url, section.text)),
        ]);
      }),

      syncRequestSearch: since => tryD1("bot-history.syncRequestSearch", async () => {
        if (!db.batch) return;
        await db.batch([
          db.prepare(`DELETE FROM past_requests_fts WHERE rowid IN (
    SELECT r.rowid FROM bot_requests r LEFT JOIN discord_admin_requests a ON a.message_id = r.message_id
    WHERE r.created_at >= ? AND EXISTS (
      SELECT 1 FROM past_requests_fts f WHERE f.rowid = r.rowid
      AND (f.message_id IS NOT r.message_id OR f.request_text IS NOT r.request_text OR f.outcome IS NOT (${REQUEST_OUTCOME_SQL}))
    ))`).bind(since),
          db.prepare(`INSERT INTO past_requests_fts(rowid, message_id, request_text, outcome)
    SELECT r.rowid, r.message_id, r.request_text, ${REQUEST_OUTCOME_SQL}
    FROM bot_requests r LEFT JOIN discord_admin_requests a ON a.message_id = r.message_id
    WHERE r.created_at >= ? AND NOT EXISTS (SELECT 1 FROM past_requests_fts f WHERE f.rowid = r.rowid)`).bind(since),
        ]);
      }),

      pruneHistory: cutoffs => tryD1("bot-history.pruneHistory", async () => {
        await db.prepare("DELETE FROM member_memory WHERE last_used_at < ? OR member_id IN (SELECT id FROM members WHERE left_at IS NOT NULL)").bind(cutoffs.memberMemory).run();
        await db.prepare("DELETE FROM bot_messages WHERE created_at < ?").bind(cutoffs.botMessages).run();
        await db.prepare("DELETE FROM member_goals WHERE (state <> 'open' AND created_at < ?) OR member_id IN (SELECT id FROM members WHERE left_at IS NOT NULL)").bind(cutoffs.memberMemory).run();
        await db.prepare("DELETE FROM member_goal_checks WHERE updated_at < ? OR member_id IN (SELECT id FROM members WHERE left_at IS NOT NULL)").bind(cutoffs.memberMemory).run();
        await db.prepare("DELETE FROM member_goal_mutes WHERE member_id IN (SELECT id FROM members WHERE left_at IS NOT NULL)").run();
        await db.prepare("DELETE FROM profession_tool_calls WHERE created_at < ?").bind(cutoffs.professionToolCalls).run();
        await db.prepare("DELETE FROM character_spec_calls WHERE created_at < ?").bind(cutoffs.characterSpecCalls).run();
        await db.prepare("DELETE FROM wcl_query_calls WHERE created_at < ?").bind(cutoffs.wclQueryCalls).run();
        await db.prepare("DELETE FROM agent_channel_reads WHERE created_at < ?").bind(cutoffs.agentChannelReads).run();
        await db.prepare("DELETE FROM planner_tool_traces WHERE created_at < ?").bind(cutoffs.plannerToolTraces).run();
        await db.prepare("DELETE FROM planner_rounds WHERE created_at < ?").bind(cutoffs.plannerRounds).run();
        await db.prepare("DELETE FROM server_snapshots WHERE slot < ?").bind(cutoffs.serverSnapshots).run();
        await db.prepare("DELETE FROM web_search_requests WHERE created_at < ?").bind(cutoffs.webSearchRequests).run();
        await preparePruneBotEffectsStatement(db, cutoffs.botEffects).run();
        await db.prepare("DELETE FROM bot_loop_requests WHERE created_at < ?").bind(cutoffs.botLoopRequests).run();
        await db.prepare("DELETE FROM addon_diagnostics WHERE last_seen < ?").bind(cutoffs.addonDiagnostics).run();
        await db.prepare("DELETE FROM addon_diagnostic_samples WHERE created_at < ?").bind(cutoffs.addonDiagnosticSamples).run();
        await db.prepare("DELETE FROM addon_reports WHERE created_at < ?").bind(cutoffs.addonReports).run();
        await db.prepare("DELETE FROM addon_link_rates WHERE rowid IN (SELECT rowid FROM addon_link_rates WHERE expires_at <= ? LIMIT 3000)").bind(cutoffs.now).run();
      }),

      listSkillTrace: requestId => tryD1("bot-history.listSkillTrace", async () =>
        (await db.prepare(`SELECT call_id AS callId, tool,
    CASE WHEN tool = 'read_skill' THEN result ELSE '' END AS result
    FROM planner_tool_traces WHERE request_id = ? ORDER BY created_at, call_id`).bind(requestId).all<SkillTraceRow>()).results),
    }));
  }
}
