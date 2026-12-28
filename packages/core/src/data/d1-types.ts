export type D1Value = string | number | null | Uint8Array;

export type D1Row = Readonly<Record<string, D1Value>>;

export interface D1Result<Row = D1Row> {
  readonly success: boolean;
  readonly results?: readonly Row[];
  readonly meta: {
    readonly changes: number;
    readonly last_row_id: number;
  };
}

export interface D1PreparedStatement {
  bind(...values: D1Value[]): D1PreparedStatement;
  run(): Promise<D1Result>;
  first<T extends object>(): Promise<T | null>;
  all<T extends object>(): Promise<{ readonly results: T[] }>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch?(statements: readonly D1PreparedStatement[]): Promise<readonly D1Result[]>;
}
