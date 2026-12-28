import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as Data from "effect/Data";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { loadLastRuns, saveRuns } from "../src/tick-schedule.ts";
import { run } from "./run-effect.ts";

class SyntheticFault extends Data.TaggedError("SyntheticFault")<{ readonly stage: string }> {}

const ALL_SLOW_TASKS = [
  "addon diagnostics",
  "planner checks",
  "knowledge index",
  "request index",
  "history cleanup",
  "daily digest",
  "agent usage report",
  "funnel report",
  "role reconciliation",
  "welcome board",
  "loot standings board",
] as const;

const NOW = "2026-10-03T22:00:00.000Z";

describe("tick-schedule Promise boundary", () => {
  test("saves only slow task times and leaves them unchanged without batch support", async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    const later = "2026-10-03T22:15:00.000Z";
    await run(d1, saveRuns(["welcome board", "reminders", "history cleanup"], NOW));
    await run(d1, saveRuns(ALL_SLOW_TASKS, later));
    const expected = new Map(ALL_SLOW_TASKS.map(name => [name, Date.parse(later)]));
    assert.deepEqual(await run(d1, loadLastRuns()), expected);
    await run({ prepare: query => d1.prepare(query) }, saveRuns(["welcome board"], NOW));
    assert.deepEqual(await run(d1, loadLastRuns()), expected);
  });

  test("rethrows the original D1 error cause from loadLastRuns", async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    const asyncCause = new SyntheticFault({ stage: "all" });

    const asyncDb: D1Database = {
      prepare(query) {
        let inner = d1.prepare(query);

        return {
          bind(...values) {
            inner = inner.bind(...values);

            return this;
          },
          run: () => inner.run(),
          first: <T extends object>() => inner.first<T>(),
          all: () => Promise.reject(asyncCause),
        };
      },
    };

    await assert.rejects(() => run(asyncDb, loadLastRuns()), cause => cause === asyncCause);
  });
});
