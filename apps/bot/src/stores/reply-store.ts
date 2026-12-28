import type { D1Database } from "@tiger/core/d1-types";
import { reportSource, type ReportSource } from "@tiger/ui/data-report";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { tryD1, type D1Failed } from "./d1.ts";

const toolReportTraceSchema = Schema.Struct({
  tool: reportSource,
  result: Schema.String,
});

const decodeToolReportTraces = Schema.decodeUnknownSync(Schema.Array(toolReportTraceSchema));

export type ToolReportTrace = typeof toolReportTraceSchema.Type;

export interface ChannelAnswerCard {
  readonly reply_id: string | null;
  readonly answer_card: string | null;
}

export interface ReportTraceResult {
  readonly result: string;
}

const READ_BY_REPLY_SQL = "SELECT answer_card FROM bot_requests WHERE reply_id = ? AND channel_id = ? AND reason = 'answer' AND state NOT IN ('cancelled', 'failed', 'capped')";

const READ_MEMBER_CARD_SQL = `SELECT answer_card FROM bot_requests
    WHERE message_id = ? AND requester_id = ? AND reply_id IS NOT NULL AND reason = 'answer' AND state NOT IN ('cancelled', 'failed', 'capped')`;

const READ_CHANNEL_CARD_SQL = `SELECT reply_id, answer_card FROM bot_requests
    WHERE message_id = ? AND channel_id = ? AND reason = 'answer' AND state NOT IN ('cancelled', 'failed', 'capped')`;

const LIST_REPORT_TRACES_SQL = "SELECT result FROM planner_tool_traces WHERE request_id = ? AND tool = ? ORDER BY created_at DESC, round DESC, call_id DESC LIMIT ?";

export class ReplyStore extends Context.Service<ReplyStore, {
  readonly readAnswerCardByReply: (replyId: string, channelId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readMemberAnswerCard: (messageId: string, requesterId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readChannelAnswerCard: (messageId: string, channelId: string) => Effect.Effect<ChannelAnswerCard | null, D1Failed>;
  readonly listReportTraces: (requestId: string, source: ReportSource, limit: number) => Effect.Effect<readonly ReportTraceResult[], D1Failed>;
  readonly listRequestReportTraces: (requestId: string, sources: readonly string[], limit: number) => Effect.Effect<readonly ToolReportTrace[], D1Failed>;
}>()("tiger/bot/ReplyStore") {
  static layer(db: D1Database): Layer.Layer<ReplyStore> {
    return Layer.succeed(ReplyStore, ReplyStore.of({
      readAnswerCardByReply: (replyId, channelId) => tryD1("reply.readAnswerCardByReply", async () =>
        (await db.prepare(READ_BY_REPLY_SQL).bind(replyId, channelId).first<{ readonly answer_card: string | null }>())?.answer_card ?? null),

      readMemberAnswerCard: (messageId, requesterId) => tryD1("reply.readMemberAnswerCard", async () =>
        (await db.prepare(READ_MEMBER_CARD_SQL).bind(messageId, requesterId).first<{ readonly answer_card: string | null }>())?.answer_card ?? null),

      readChannelAnswerCard: (messageId, channelId) => tryD1("reply.readChannelAnswerCard", () =>
        db.prepare(READ_CHANNEL_CARD_SQL).bind(messageId, channelId).first<ChannelAnswerCard>()),

      listReportTraces: (requestId, source, limit) => tryD1("reply.listReportTraces", async () =>
        (await db.prepare(LIST_REPORT_TRACES_SQL).bind(requestId, source, limit).all<ReportTraceResult>()).results),

      listRequestReportTraces: (requestId, sources, limit) => tryD1("reply.listRequestReportTraces", async () =>
        decodeToolReportTraces((await db.prepare(`SELECT tool, result FROM planner_tool_traces
    WHERE request_id = ? AND tool IN (${sources.map(() => "?").join(",")})
    ORDER BY created_at DESC, round DESC, call_id DESC LIMIT ?`)
          .bind(requestId, ...sources, limit).all()).results)),
    }));
  }
}
