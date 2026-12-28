import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { tryD1, type D1Failed } from "./d1.ts";

const SNOWFLAKE_PATTERN = /^\d{17,20}$/u;

const snowflake = Schema.String.check(Schema.isPattern(SNOWFLAKE_PATTERN));

const savedFailureRowSchema = Schema.Struct({
  requestId: snowflake,
  changeId: snowflake,
  firstStep: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 })),
  steps: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  applied: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 })),
  failedStep: Schema.String.check(Schema.isMaxLength(300)),
  error: Schema.String.check(Schema.isMaxLength(1000)),
  uncertain: Schema.NullOr(Schema.Literals([0, 1])),
}).check(Schema.makeFilter(row => row.requestId === row.changeId && row.firstStep + row.steps <= 10 && row.applied < row.steps));

const decodeSavedFailureRowOption = Schema.decodeUnknownOption(savedFailureRowSchema);

export type SavedFailureRow = typeof savedFailureRowSchema.Type;

export interface RosterRankRow {
  readonly id: string;
  readonly rank: string;
}

export interface RosterMainRow extends RosterRankRow {
  readonly characterId: number | null;
  readonly character: string | null;
}

export interface SavedAdminChangeRow {
  readonly changeId: string;
  readonly requester: string;
  readonly channelId: string;
  readonly state: string;
  readonly result: string | null;
  readonly completedAt: string;
  readonly undoOf: string | null;
  readonly operation: string | null;
}

export interface AdminHistoryLineRow {
  readonly requestId: string;
  readonly line: string;
}

export interface AdminHistoryRecords {
  readonly ownDmChannels: readonly string[];
  readonly changes: readonly SavedAdminChangeRow[];
  readonly steps: readonly AdminHistoryLineRow[];
}

export class AdminHistoryStore extends Context.Service<AdminHistoryStore, {
  readonly readRosterRanks: (memberIds: readonly string[]) => Effect.Effect<readonly RosterRankRow[], D1Failed>;
  readonly readRosterMains: (memberIds: readonly string[]) => Effect.Effect<readonly RosterMainRow[], D1Failed>;
  readonly readHistory: (requester: string, limit: number) => Effect.Effect<AdminHistoryRecords, D1Failed>;
  readonly readFailureReceipts: (changeIds: readonly string[]) => Effect.Effect<readonly SavedFailureRow[], D1Failed>;
}>()("tiger/bot/AdminHistoryStore") {
  static layer(db: D1Database): Layer.Layer<AdminHistoryStore> {
    return Layer.succeed(AdminHistoryStore, AdminHistoryStore.of({
      readRosterRanks: memberIds => tryD1("admin-history.readRosterRanks", async () =>
        (await db.prepare("SELECT id, rank FROM members WHERE left_at IS NULL AND id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(memberIds)).all<RosterRankRow>()).results),
      readRosterMains: memberIds => tryD1("admin-history.readRosterMains", async () =>
        (await db.prepare(`SELECT m.id, m.rank, c.id AS characterId, TRIM(c.first_name || ' ' || c.last_name) AS character
          FROM members m LEFT JOIN characters c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
          WHERE m.left_at IS NULL AND m.id IN (SELECT value FROM json_each(?)) ORDER BY m.id`).bind(JSON.stringify(memberIds)).all<RosterMainRow>()).results),
      readHistory: (requester, limit) => Effect.gen(function* () {
        const [direct, rows] = yield* Effect.all([
          tryD1("admin-history.readHistory", async () =>
            (await db.prepare("SELECT channel_id FROM dm_channels WHERE user_id = ?").bind(requester).all<{ readonly channel_id: string }>()).results),
          tryD1("admin-history.readHistory", async () =>
            (await db.prepare(`SELECT message_id AS changeId, requester_id AS requester, channel_id AS channelId, state, result, completed_at AS completedAt, undo_of AS undoOf, operation FROM discord_admin_requests
            WHERE completed_at IS NOT NULL ORDER BY completed_at DESC, message_id DESC LIMIT ?`).bind(limit).all<SavedAdminChangeRow>()).results),
        ], { concurrency: "unbounded" });

        const lines = yield* tryD1("admin-history.readHistory", async () =>
          (await db.prepare("SELECT request_id AS requestId, line FROM audit_outbox WHERE request_id IN (SELECT value FROM json_each(?)) ORDER BY step")
            .bind(JSON.stringify(rows.map(row => row.changeId))).all<AdminHistoryLineRow>()).results);

        return {
          ownDmChannels: direct.map(row => row.channel_id),
          changes: rows,
          steps: lines,
        };
      }),
      readFailureReceipts: changeIds => Effect.map(
        tryD1("admin-history.readFailureReceipts", async () =>
          (await db.prepare(`WITH receipts AS (
      SELECT request_id, first_step, steps, CASE WHEN json_valid(result) THEN result ELSE NULL END AS receipt
      FROM agent_admin_calls WHERE request_id IN (SELECT value FROM json_each(?))
    ) SELECT request_id AS requestId, first_step AS firstStep, steps, json_extract(receipt, '$.changeId') AS changeId,
      CASE WHEN json_type(receipt, '$.applied') = 'array' THEN json_array_length(receipt, '$.applied') ELSE NULL END AS applied,
      CASE WHEN json_type(receipt, '$.failedStep') = 'text' THEN substr(json_extract(receipt, '$.failedStep'), 1, 301) END AS failedStep,
      CASE WHEN json_type(receipt, '$.error') = 'text' THEN substr(json_extract(receipt, '$.error'), 1, 1001) END AS error, json_extract(receipt, '$.uncertain') AS uncertain
      FROM receipts WHERE json_type(receipt, '$.ok') = 'false' ORDER BY request_id, first_step LIMIT 200`)
            .bind(JSON.stringify(changeIds)).all()).results),
        rows => rows.flatMap(row => {
          const parsed = decodeSavedFailureRowOption(row);

          return Option.isSome(parsed) ? [parsed.value] : [];
        }),
      ),
    }));
  }
}
