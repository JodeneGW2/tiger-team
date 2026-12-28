import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { tryD1, type D1Failed } from "./d1.ts";

const PREFIX = "tick:";

const READ_LAST_RUNS_SQL = "SELECT key, value FROM settings WHERE key >= ? AND key < ?";

const RECORD_RUN_SQL = `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    WHERE julianday(settings.value) IS NULL OR julianday(excluded.value) > julianday(settings.value)`;

export type LastRuns = ReadonlyMap<string, number>;

export class TickScheduleStore extends Context.Service<TickScheduleStore, {
  readonly readLastRuns: () => Effect.Effect<LastRuns, D1Failed>;
  readonly recordRuns: (names: readonly string[], now: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/TickScheduleStore") {
  static layer(db: D1Database): Layer.Layer<TickScheduleStore> {
    return Layer.succeed(TickScheduleStore, TickScheduleStore.of({
      readLastRuns: () => tryD1("tick-schedule.readLastRuns", async () => {
        const rows = await db.prepare(READ_LAST_RUNS_SQL).bind(PREFIX, "tick;").all<{ readonly key: string; readonly value: string }>();
        const runs = new Map<string, number>();

        for (const row of rows.results) {
          const at = Date.parse(row.value);

          if (Number.isFinite(at)) runs.set(row.key.slice(PREFIX.length), at);
        }

        return runs;
      }),
      recordRuns: (names, now) => {
        if (names.length === 0 || db.batch === undefined) return Effect.void;

        return tryD1("tick-schedule.recordRuns", async () => {
          await db.batch?.(names.map(name => db.prepare(RECORD_RUN_SQL).bind(`${PREFIX}${name}`, now, now)));
        });
      },
    }));
  }
}
