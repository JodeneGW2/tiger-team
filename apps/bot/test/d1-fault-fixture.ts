import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";

export function failingD1(fault: () => Error): D1Database {
  const fail = async (): Promise<never> => { throw fault(); };

  const statement: D1PreparedStatement = { bind: () => statement, run: fail, first: fail, all: fail };

  return { prepare: () => statement, batch: fail };
}

export function rejectingDb(d1: D1Database, cause: Error): D1Database {
  return {
    prepare(query) {
      let inner = d1.prepare(query);

      return {
        bind(...values) {
          inner = inner.bind(...values);

          return this;
        },
        run: () => Promise.reject(cause),
        first: () => Promise.reject(cause),
        all: () => Promise.reject(cause),
      };
    },
  };
}
