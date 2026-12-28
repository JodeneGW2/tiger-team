import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import * as Schema from "effect/Schema";
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
  D1Row,
  D1Value,
} from "../src/data/d1-types.ts";

type SqliteStatement = StatementSync;

const decodeRow = Schema.decodeUnknownSync(Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.BigInt, Schema.Null, Schema.Uint8Array]),
));

const decodeD1Row = Schema.decodeUnknownSync(Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Null, Schema.Uint8Array]),
));

class SqliteD1Statement implements D1PreparedStatement {
  private readonly values: D1Value[];

  private readonly statement: SqliteStatement;
  private readonly totalChanges: SqliteStatement;
  private readonly lastRowId: SqliteStatement;

  public constructor(statement: SqliteStatement, totalChanges: SqliteStatement, lastRowId: SqliteStatement, values: D1Value[] = []) {
    this.values = values;
    this.statement = statement;
    this.totalChanges = totalChanges;
    this.lastRowId = lastRowId;
  }

  public bind(...values: D1Value[]): D1PreparedStatement {
    return new SqliteD1Statement(this.statement, this.totalChanges, this.lastRowId, values);
  }

  private runSync(): D1Result {
    const before = Number(this.totalChanges.get()?.["value"]);

    if (this.statement.columns().length > 0) {
      const results: readonly D1Row[] = this.statement.all(...this.values).map(row => decodeD1Row({ ...row }));
      const after = Number(this.totalChanges.get()?.["value"]);

      return { success: true, results, meta: { changes: after - before, last_row_id: Number(this.lastRowId.get()?.["value"]) } };
    }

    const result = this.statement.run(...this.values);
    const after = Number(this.totalChanges.get()?.["value"]);

    return {
      success: true,
      meta: {
        changes: after - before,
        last_row_id: Number(result.lastInsertRowid),
      },
    };
  }

  public static runInBatch(statement: D1PreparedStatement): D1Result {
    if (!(statement instanceof SqliteD1Statement)) {
      throw new Error("SQLite D1 batch received a foreign statement");
    }

    return statement.runSync();
  }

  public async run(): Promise<D1Result> {
    return this.runSync();
  }

  public first<T extends object>(): Promise<T | null>;
  public async first(): Promise<object | null> {
    const row = this.statement.get(...this.values);

    return row === undefined ? null : decodeRow({ ...row });
  }

  public all<T extends object>(): Promise<{ readonly results: T[] }>;
  public async all(): Promise<{ readonly results: object[] }> {
    return { results: this.statement.all(...this.values).map(row => decodeRow({ ...row })) };
  }
}

export class SqliteD1 implements D1Database {
  public readonly database: DatabaseSync;
  private readonly totalChanges: SqliteStatement;
  private readonly lastRowId: SqliteStatement;

  private batchTail: Promise<void> = Promise.resolve();
  public constructor(database: DatabaseSync) {
    this.database = database;
    this.totalChanges = database.prepare("SELECT total_changes() AS value");
    this.lastRowId = database.prepare("SELECT last_insert_rowid() AS value");
  }

  public prepare(query: string): D1PreparedStatement {
    return new SqliteD1Statement(this.database.prepare(query), this.totalChanges, this.lastRowId);
  }

  public batch(
    statements: readonly D1PreparedStatement[],
  ): Promise<readonly D1Result[]> {
    const execute = this.batchTail.then(() => {
      this.database.exec("BEGIN");

      try {
        const results: D1Result[] = [];

        for (const statement of statements) {
          results.push(SqliteD1Statement.runInBatch(statement));
        }

        this.database.exec("COMMIT");

        return results;
      } catch (error) {
        this.database.exec("ROLLBACK");
        throw error;
      }
    });

    this.batchTail = execute.then(
      () => undefined,
      () => undefined,
    );

    return execute;
  }
}

export interface D1Counts {
  readonly statements: number;
  readonly batches: number;
}

export interface MeasuredD1<A> {
  readonly value: A;
  readonly counts: D1Counts;
}

export interface CountingD1 extends D1Database {
  readonly counts: () => D1Counts;
  readonly reset: () => void;
  readonly measure: <A>(run: () => Promise<A>) => Promise<MeasuredD1<A>>;
}

export function failQuery(db: D1Database, match: (query: string) => boolean, fault: Error): D1Database {
  const fail = async (): Promise<never> => { throw fault; };

  const blocked: D1PreparedStatement = { bind: () => blocked, run: fail, first: fail, all: fail };
  const prepare = (query: string) => match(query) ? blocked : db.prepare(query);
  const batch = db.batch?.bind(db);

  return batch === undefined ? { prepare } : { prepare, batch: statements => statements.includes(blocked) ? fail() : batch(statements) };
}

export function countD1(database: D1Database): CountingD1 {
  let statements = 0;
  let batches = 0;
  const raw = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  const wrap = (inner: D1PreparedStatement): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind(...values) {
        return wrap(inner.bind(...values));
      },
      run() {
        statements += 1;

        return inner.run();
      },
      first<T extends object>() {
        statements += 1;

        return inner.first<T>();
      },
      all<T extends object>() {
        statements += 1;

        return inner.all<T>();
      },
    };

    raw.set(wrapped, inner);

    return wrapped;
  };

  const counts = (): D1Counts => ({ statements, batches });

  const reset = (): void => {
    statements = 0;
    batches = 0;
  };

  const measure = async <A>(run: () => Promise<A>): Promise<MeasuredD1<A>> => {
    const startStatements = statements;
    const startBatches = batches;
    const value = await run();

    return {
      value,
      counts: {
        statements: statements - startStatements,
        batches: batches - startBatches,
      },
    };
  };

  const base: CountingD1 = {
    prepare: query => wrap(database.prepare(query)),
    counts,
    reset,
    measure,
  };

  if (database.batch === undefined) return base;
  const runBatch = database.batch.bind(database);

  return {
    ...base,
    batch(items) {
      batches += 1;
      statements += items.length;

      return runBatch(items.map(item => raw.get(item) ?? item));
    },
  };
}

function readCoreMigrations(): readonly string[] {
  const directory = fileURLToPath(new URL("../migrations/", import.meta.url));

  return readdirSync(directory).filter(file => file.endsWith(".sql")).sort().map(file => readFileSync(join(directory, file), "utf8"));
}

export function applyCoreMigrations(database: DatabaseSync): void {
  for (const migration of readCoreMigrations()) database.exec(migration);
}

function readMigratedSchema(): Uint8Array {
  const key = createHash("sha256").update(JSON.stringify([process.versions.sqlite, readCoreMigrations()])).digest("hex");
  const cached = join(tmpdir(), `tiger-team-schema-${key}.sqlite`);

  if (existsSync(cached)) return readFileSync(cached);

  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  applyCoreMigrations(database);
  const schema = database.serialize();
  database.close();
  const partial = `${cached}.${randomUUID()}`;
  writeFileSync(partial, schema);
  renameSync(partial, cached);

  return schema;
}

let migrated: Uint8Array | undefined;

export function openMigratedDatabase() {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  database.deserialize(migrated ??= readMigratedSchema());

  return { database, d1: new SqliteD1(database) };
}

export function selectRow<Output>(
  database: DatabaseSync,
  sql: string,
  values: readonly (string | number)[],
  columns: Schema.Decoder<Output>,
): Output | undefined {
  const row = database.prepare(sql).get(...values);

  return row === undefined ? undefined : Schema.decodeUnknownSync(columns)(row);
}

export function requireRow<Output>(
  database: DatabaseSync,
  sql: string,
  values: readonly (string | number)[],
  columns: Schema.Decoder<Output>,
): Output {
  const row = selectRow(database, sql, values, columns);

  if (row === undefined) throw new Error(`The query selected no row: ${sql}`);

  return row;
}
