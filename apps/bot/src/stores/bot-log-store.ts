import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { D1Failed, tryD1 } from "./d1.ts";
import { prepareValuesJobInsertStatement } from "./jobs-store.ts";

export interface FallbackHourRow {
  readonly hour: string;
  readonly reason: string;
  readonly calls: number;
}

export interface PendingAwayLogRow {
  readonly action_id: string;
  readonly member_id: string;
  readonly from_date: string;
  readonly to_date: string;
  readonly reason_class: string;
  readonly display_name: string | null;
}

export interface OpenBotLogRow {
  readonly batch: string;
  readonly line: string;
}

export interface BotLogPostJob {
  readonly id: string;
  readonly payload: string;
}

class BotLogBatchRequired extends Data.TaggedError("BotLogBatchRequired")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export function botEventText(line: string): string {
  return `• ${line}`.slice(0, 300);
}

export function prepareBotEventStatement(
  db: D1Database,
  key: string,
  line: string,
  now: string,
): D1PreparedStatement {
  return db.prepare("INSERT OR IGNORE INTO bot_log_events (key, line, created_at) VALUES (?, ?, ?)").bind(key, botEventText(line), now);
}

function batchRequired(operation: string, reason: string): D1Failed {
  return new D1Failed({
    operation,
    cause: new BotLogBatchRequired({ operation, reason }),
  });
}

export class BotLogStore extends Context.Service<BotLogStore, {
  readonly insertEvent: (key: string, line: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly readMemberDisplayName: (id: string) => Effect.Effect<string | null, D1Failed>;
  readonly listFallbackHours: (beforeHour: string) => Effect.Effect<readonly FallbackHourRow[], D1Failed>;
  readonly commitFallbackHour: (hour: string, key: string, line: string | null, now: string) => Effect.Effect<void, D1Failed>;
  readonly listPendingAwayLogs: (limit: number) => Effect.Effect<readonly PendingAwayLogRow[], D1Failed>;
  readonly commitAwayLog: (actionId: string, key: string, line: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly pruneDelivered: (cutoff: string) => Effect.Effect<void, D1Failed>;
  readonly assignBatch: (batch: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly listOpenBatchedEvents: () => Effect.Effect<readonly OpenBotLogRow[], D1Failed>;
  readonly enqueueBatchJobs: (jobs: readonly BotLogPostJob[], now: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/BotLogStore") {
  static layer(db: D1Database): Layer.Layer<BotLogStore> {
    return Layer.succeed(BotLogStore, BotLogStore.of({
      insertEvent: (key, line, now) => Effect.asVoid(tryD1("bot-log.insertEvent", () =>
        prepareBotEventStatement(db, key, line, now).run())),

      readMemberDisplayName: id => tryD1("bot-log.readMemberDisplayName", async () =>
        (await db.prepare("SELECT display_name FROM members WHERE id = ?").bind(id).first<{ readonly display_name: string }>())?.display_name ?? null),

      listFallbackHours: beforeHour => tryD1("bot-log.listFallbackHours", async () =>
        (await db.prepare("SELECT hour, reason, calls FROM ai_fallback_hours WHERE hour < ? ORDER BY hour, calls DESC, reason")
          .bind(beforeHour).all<FallbackHourRow>()).results),

      commitFallbackHour: (hour, key, line, now) => {
        if (db.batch === undefined) {
          return Effect.fail(batchRequired("bot-log.commitFallbackHour", "D1 batch is required for fallback logs"));
        }

        const batch = db.batch.bind(db);

        return Effect.asVoid(tryD1("bot-log.commitFallbackHour", () => batch([
          ...line === null ? [] : [prepareBotEventStatement(db, key, line, now)],
          db.prepare("DELETE FROM ai_fallback_hours WHERE hour = ?").bind(hour),
        ])));
      },

      listPendingAwayLogs: limit => tryD1("bot-log.listPendingAwayLogs", async () =>
        (await db.prepare(`SELECT i.action_id, i.member_id, i.from_date, i.to_date, i.reason_class, m.display_name
    FROM away_log_intents AS i
    LEFT JOIN members AS m ON m.id = i.member_id
    ORDER BY i.created_at, i.action_id
    LIMIT ?`).bind(limit).all<PendingAwayLogRow>()).results),

      commitAwayLog: (actionId, key, line, now) => {
        if (db.batch === undefined) {
          return Effect.fail(batchRequired("bot-log.commitAwayLog", "D1 batch is required for away log recovery"));
        }

        const batch = db.batch.bind(db);

        return Effect.asVoid(tryD1("bot-log.commitAwayLog", () => batch([
          prepareBotEventStatement(db, key, line, now),
          db.prepare("DELETE FROM away_log_intents WHERE action_id = ?").bind(actionId),
        ])));
      },

      pruneDelivered: cutoff => Effect.asVoid(tryD1("bot-log.pruneDelivered", () =>
        db.prepare(`DELETE FROM bot_log_events WHERE created_at < ? AND batch IS NOT NULL
    AND EXISTS (SELECT 1 FROM jobs j WHERE j.job_key = bot_log_events.batch AND j.state = 'done')
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE (j.job_key = bot_log_events.batch OR substr(j.job_key, 1, length(bot_log_events.batch) + 1) = bot_log_events.batch || ':') AND j.state <> 'done')`)
          .bind(cutoff).run())),

      assignBatch: (batch, now) => Effect.asVoid(tryD1("bot-log.assignBatch", () =>
        db.prepare(`UPDATE bot_log_events SET batch = ?
    WHERE batch IS NULL AND created_at <= ?
      AND NOT EXISTS (SELECT 1 FROM bot_log_events WHERE batch = ?)`).bind(batch, now, batch).run())),

      listOpenBatchedEvents: () => tryD1("bot-log.listOpenBatchedEvents", async () =>
        (await db.prepare(`SELECT batch, line FROM bot_log_events AS e WHERE batch IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM jobs WHERE job_key = e.batch) ORDER BY batch, created_at, rowid`).all<OpenBotLogRow>()).results),

      enqueueBatchJobs: (jobs, now) => {
        if (db.batch === undefined) {
          return Effect.fail(batchRequired("bot-log.enqueueBatchJobs", "D1 batch is required for the bot log"));
        }

        const batch = db.batch.bind(db);

        return Effect.asVoid(tryD1("bot-log.enqueueBatchJobs", () => batch(
          jobs.map(({ id, payload }) => prepareValuesJobInsertStatement(db, {
            id,
            jobKey: id,
            kind: "raid_command_post",
            payload,
            now,
          })),
        )));
      },
    }));
  }
}
