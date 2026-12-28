import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { tryD1, type D1Failed } from "./d1.ts";

const SNOWFLAKE_PATTERN = /^\d{17,20}$/u;

const snowflake = Schema.String.check(Schema.isPattern(SNOWFLAKE_PATTERN));

const dmOwnerRowSchema = Schema.Struct({
  user_id: snowflake,
});

const decodeDmOwnerRow = Schema.decodeUnknownSync(dmOwnerRowSchema);

export type DmOwnerRow = typeof dmOwnerRowSchema.Type;

const channelAnchorRowSchema = Schema.Struct({
  channel_id: snowflake,
  reference_id: Schema.NullOr(snowflake),
});

const decodeChannelAnchorRowOption = Schema.decodeUnknownOption(channelAnchorRowSchema);

export type ChannelAnchorRow = typeof channelAnchorRowSchema.Type;

export interface MemberDisplayNameRow {
  readonly id: string;
  readonly display_name: string;
}

export interface ChannelTraceRow {
  readonly call_id: string;
  readonly result: string;
}

export interface ChannelReadRow {
  readonly call_id: string;
  readonly request_key: string;
  readonly owner: string;
  readonly lease_until: number;
  readonly used_bytes: number;
  readonly seen_ids: string;
  readonly result: string | null;
}

export interface ReserveChannelReadInput {
  readonly requestId: string;
  readonly callId: string;
  readonly requestKey: string;
  readonly owner: string;
  readonly leaseUntil: number;
  readonly createdAt: string;
  readonly slotsJson: string;
}

export interface TakeOverChannelReadInput {
  readonly owner: string;
  readonly leaseUntil: number;
  readonly requestId: string;
  readonly callId: string;
  readonly previousOwner: string;
  readonly nowMs: number;
}

export interface CommitChannelReadInput {
  readonly usedBytes: number;
  readonly seenIdsJson: string;
  readonly resultJson: string;
  readonly requestId: string;
  readonly callId: string;
  readonly owner: string;
  readonly committed: number;
  readonly byteBudget: number;
}

export interface ChannelContextService {
  readonly readServerNames: (ids: readonly string[]) => Effect.Effect<readonly MemberDisplayNameRow[], D1Failed>;
  readonly readDmOwner: (channelId: string) => Effect.Effect<DmOwnerRow | null, D1Failed>;
  readonly readAnchor: (requestId: string, requester: string) => Effect.Effect<ChannelAnchorRow | null, D1Failed>;
  readonly hasBotMessage: (messageId: string) => Effect.Effect<boolean, D1Failed>;
  readonly recordPreloadTrace: (requestId: string, callId: string, resultJson: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly readSavedPreloadTraces: (requestId: string, preloadCall: string, replyCall: string) => Effect.Effect<readonly ChannelTraceRow[], D1Failed>;
  readonly listChannelContextTraces: (requestId: string) => Effect.Effect<readonly ChannelTraceRow[], D1Failed>;
  readonly readChannelRead: (requestId: string, callId: string) => Effect.Effect<ChannelReadRow | null, D1Failed>;
  readonly listChannelReads: (requestId: string) => Effect.Effect<readonly ChannelReadRow[], D1Failed>;
  readonly reserveChannelRead: (input: ReserveChannelReadInput) => Effect.Effect<{ readonly slot: number } | null, D1Failed>;
  readonly takeOverChannelRead: (input: TakeOverChannelReadInput) => Effect.Effect<boolean, D1Failed>;
  readonly releaseChannelRead: (requestId: string, callId: string, owner: string) => Effect.Effect<void, D1Failed>;
  readonly saveChannelReadReply: (requestId: string, callId: string, owner: string, resultJson: string) => Effect.Effect<boolean, D1Failed>;
  readonly commitChannelRead: (input: CommitChannelReadInput) => Effect.Effect<boolean, D1Failed>;
}

export class ChannelContextStore extends Context.Service<ChannelContextStore, ChannelContextService>()("tiger/bot/ChannelContextStore") {
  static layer(db: D1Database): Layer.Layer<ChannelContextStore> {
    return Layer.succeed(ChannelContextStore, ChannelContextStore.of({
      readServerNames: ids => tryD1("channel-context.readServerNames", async () =>
        (await db.prepare(`SELECT id, display_name FROM members WHERE left_at IS NULL AND id IN (${ids.map(() => "?").join(", ")})`).bind(...ids).all<MemberDisplayNameRow>()).results),

      readDmOwner: channelId => Effect.flatMap(
        tryD1("channel-context.readDmOwner", () =>
          db.prepare("SELECT user_id FROM dm_channels WHERE channel_id = ?").bind(channelId).first()),
        row => row === null ? Effect.succeed(null) : tryD1("channel-context.decodeDmOwner", async () => decodeDmOwnerRow(row)),
      ),

      readAnchor: (requestId, requester) => tryD1("channel-context.readAnchor", async () => {
        const row = await db.prepare("SELECT channel_id, reference_id FROM bot_requests WHERE message_id = ? AND requester_id = ?").bind(requestId, requester).first();

        return row === null ? null : Option.getOrNull(decodeChannelAnchorRowOption(row));
      }),

      hasBotMessage: messageId => tryD1("channel-context.hasBotMessage", async () =>
        await db.prepare("SELECT 1 FROM bot_messages WHERE message_id = ?").bind(messageId).first() !== null),

      recordPreloadTrace: (requestId, callId, resultJson, now) => Effect.asVoid(tryD1("channel-context.recordPreloadTrace", () =>
        db.prepare(`INSERT OR IGNORE INTO planner_tool_traces (request_id, round, call_id, tool, arguments, result, created_at)
    VALUES (?, 0, ?, 'read_channel_context', '{}', ?, ?)`).bind(requestId, callId, resultJson, now).run())),

      readSavedPreloadTraces: (requestId, preloadCall, replyCall) => tryD1("channel-context.readSavedPreloadTraces", async () =>
        (await db.prepare("SELECT call_id, result FROM planner_tool_traces WHERE request_id = ? AND call_id IN (?, ?)").bind(requestId, preloadCall, replyCall).all<ChannelTraceRow>()).results),

      listChannelContextTraces: requestId => tryD1("channel-context.listChannelContextTraces", async () =>
        (await db.prepare("SELECT call_id, result FROM planner_tool_traces WHERE request_id = ? AND tool IN ('read_channel_context', 'search_channel_messages') AND result NOT LIKE '{\"refused\"%' ORDER BY round, call_id").bind(requestId).all<ChannelTraceRow>()).results),

      readChannelRead: (requestId, callId) => tryD1("channel-context.readChannelRead", () =>
        db.prepare("SELECT call_id, request_key, owner, lease_until, used_bytes, seen_ids, result FROM agent_channel_reads WHERE request_id = ? AND call_id = ?").bind(requestId, callId).first<ChannelReadRow>()),

      listChannelReads: requestId => tryD1("channel-context.listChannelReads", async () =>
        (await db.prepare("SELECT call_id, request_key, owner, lease_until, used_bytes, seen_ids, result FROM agent_channel_reads WHERE request_id = ?").bind(requestId).all<ChannelReadRow>()).results),

      reserveChannelRead: input => tryD1("channel-context.reserveChannelRead", () =>
        db.prepare(`INSERT INTO agent_channel_reads (request_id, call_id, request_key, slot, owner, lease_until, used_bytes, seen_ids, created_at)
      SELECT ?1, ?2, ?3, value, ?4, ?5, 0, '[]', ?6 FROM json_each(?7)
      WHERE value NOT IN (SELECT slot FROM agent_channel_reads WHERE request_id = ?1)
      ORDER BY value LIMIT 1
      ON CONFLICT (request_id, call_id) DO NOTHING
      RETURNING slot`).bind(input.requestId, input.callId, input.requestKey, input.owner, input.leaseUntil, input.createdAt, input.slotsJson).first<{ readonly slot: number }>()),

      takeOverChannelRead: input => tryD1("channel-context.takeOverChannelRead", async () =>
        (await db.prepare("UPDATE agent_channel_reads SET owner = ?, lease_until = ? WHERE request_id = ? AND call_id = ? AND owner = ? AND result IS NULL AND lease_until <= ?")
          .bind(input.owner, input.leaseUntil, input.requestId, input.callId, input.previousOwner, input.nowMs).run()).meta.changes === 1),

      releaseChannelRead: (requestId, callId, owner) => Effect.asVoid(tryD1("channel-context.releaseChannelRead", () =>
        db.prepare("DELETE FROM agent_channel_reads WHERE request_id = ? AND call_id = ? AND owner = ? AND result IS NULL")
          .bind(requestId, callId, owner).run())),

      saveChannelReadReply: (requestId, callId, owner, resultJson) => tryD1("channel-context.saveChannelReadReply", async () =>
        (await db.prepare("UPDATE agent_channel_reads SET used_bytes = 0, seen_ids = '[]', result = ? WHERE request_id = ? AND call_id = ? AND owner = ? AND result IS NULL")
          .bind(resultJson, requestId, callId, owner).run()).meta.changes === 1),

      commitChannelRead: input => tryD1("channel-context.commitChannelRead", async () =>
        (await db.prepare(`UPDATE agent_channel_reads
          SET used_bytes = ?1, seen_ids = ?2, result = ?3
          WHERE request_id = ?4 AND call_id = ?5 AND owner = ?6 AND result IS NULL
            AND (SELECT COUNT(*) FROM agent_channel_reads WHERE request_id = ?4 AND result IS NOT NULL) = ?7
            AND (SELECT COALESCE(SUM(used_bytes), 0) FROM agent_channel_reads WHERE request_id = ?4 AND result IS NOT NULL) + ?1 <= ?8`)
          .bind(input.usedBytes, input.seenIdsJson, input.resultJson, input.requestId, input.callId, input.owner, input.committed, input.byteBudget).run()).meta.changes === 1),
    }));
  }
}
