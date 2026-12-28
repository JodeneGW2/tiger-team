import assert from "node:assert/strict";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";

interface BatchDbHooks {
  readonly onOfficerCheck?: () => void;
  readonly onBenchWrite?: () => void;
  readonly onRecountRead?: () => void;
  readonly onBatch?: (queries: readonly string[]) => void;
}

export function wrapBenchDb(base: D1Database, hooks: BatchDbHooks = {}) {
  const baseBatch = base.batch;

  assert.ok(baseBatch !== undefined, "expected batch-capable D1 base");

  const unwrapped = new WeakMap<D1PreparedStatement, { readonly raw: D1PreparedStatement; readonly query: string }>();
  let recountReads = 0;
  let writeStatements = 0;
  let batchCalls = 0;

  const isOfficerQuery = (query: string) => !query.includes("FROM raids") && query.includes("FROM members WHERE id = ?") && query.includes("rank IN ('gm', 'officer')");
  const isBenchWrite = (query: string) => /\b(INSERT INTO|DELETE FROM)\s+raid_bench_marks\b/iu.test(query);
  const isWriteQuery = (query: string) => /^\s*(INSERT|UPDATE|DELETE)\b/iu.test(query);
  const isRecountQuery = (query: string) => query.includes("JOIN addon_raid_settlements s");

  function observeWrite(query: string) {
    if (isWriteQuery(query)) writeStatements += 1;

    if (isBenchWrite(query)) hooks.onBenchWrite?.();
  }

  const wrap = (query: string, raw: D1PreparedStatement): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind: (...values: D1Value[]) => wrap(query, raw.bind(...values)),
      run: async (): Promise<D1Result> => {
        observeWrite(query);

        return raw.run();
      },
      first: async <T extends object>(): Promise<T | null> => {
        if (isOfficerQuery(query)) hooks.onOfficerCheck?.();

        if (isRecountQuery(query)) {
          recountReads += 1;
          hooks.onRecountRead?.();
        }

        return raw.first<T>();
      },
      all: async <T extends object>(): Promise<{ readonly results: T[] }> => raw.all<T>(),
    };

    unwrapped.set(wrapped, { raw, query });

    return wrapped;
  };

  const db: D1Database = {
    prepare: query => wrap(query, base.prepare(query)),
    batch: async (statements: readonly D1PreparedStatement[]): Promise<readonly D1Result[]> => {
      batchCalls += 1;
      const resolved = statements.map(statement => unwrapped.get(statement) ?? { raw: statement, query: "" });
      const queries = resolved.map(entry => entry.query);

      for (const query of queries) observeWrite(query);

      hooks.onBatch?.(queries);

      return baseBatch.call(base, resolved.map(entry => entry.raw));
    },
  };

  return {
    db,
    recountReads: () => recountReads,
    writeStatements: () => writeStatements,
    batchCalls: () => batchCalls,
  };
}
