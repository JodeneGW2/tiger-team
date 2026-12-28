import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Schema from "effect/Schema";
import { EXEMPT_STATEFUL_TABLES, SINGLE_WRITER_TABLES } from "../../../tools/oxlint/tiger/lifecycle-state.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../../packages/core/migrations", import.meta.url));

const STATE_COLUMNS: ReadonlySet<string> = new Set(["status", "state"]);

const tableNameRowSchema = Schema.Struct({ name: Schema.String });

const tableInfoRowSchema = Schema.Struct({ name: Schema.String });

const decodeTableNames = Schema.decodeUnknownSync(Schema.Array(tableNameRowSchema));

const decodeTableInfo = Schema.decodeUnknownSync(Schema.Array(tableInfoRowSchema));

type StateColumnName = "status" | "state";

type CoverageViolationKind =
  | "unregistered"
  | "stale-exempt"
  | "redundant-exempt"
  | "empty-rationale";

interface CoverageViolation {
  readonly kind: CoverageViolationKind;
  readonly table: string;
  readonly detail: string;
}

function findStatefulD1Tables(
  sqlStatements: readonly string[],
): ReadonlyMap<string, readonly StateColumnName[]> {
  const database = new DatabaseSync(":memory:");

  try {
    for (const sql of sqlStatements) {
      database.exec(sql);
    }

    const tables = decodeTableNames(
      database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
        .all(),
    );

    const stateful = new Map<string, readonly StateColumnName[]>();

    for (const { name } of tables) {
      const escaped = name.replaceAll('"', '""');
      const columns = decodeTableInfo(database.prepare(`PRAGMA table_xinfo("${escaped}")`).all());
      const stateColumns: StateColumnName[] = [];

      for (const column of columns) {
        const normalized = column.name.toLowerCase();

        if (STATE_COLUMNS.has(normalized)) {
          stateColumns.push(normalized === "status" ? "status" : "state");
        }
      }

      if (stateColumns.length > 0) {
        stateful.set(name, stateColumns);
      }
    }

    return stateful;
  } finally {
    database.close();
  }
}

function checkStatefulTableCoverage(
  liveStateful: ReadonlyMap<string, readonly StateColumnName[]>,
  registeredSingleWriter: ReadonlySet<string>,
  exempt: ReadonlyMap<string, string>,
): readonly CoverageViolation[] {
  const violations: CoverageViolation[] = [];

  for (const [table, columns] of liveStateful) {
    if (registeredSingleWriter.has(table)) {
      continue;
    }

    const rationale = exempt.get(table);

    if (rationale === undefined) {
      violations.push({
        kind: "unregistered",
        table,
        detail: `Stateful D1 table ${table} (${columns.join(", ")}) is neither in SINGLE_WRITER_TABLES nor in EXEMPT_STATEFUL_TABLES.`,
      });
    } else if (rationale.trim().length === 0) {
      violations.push({
        kind: "empty-rationale",
        table,
        detail: `Exempt stateful D1 table ${table} has an empty rationale.`,
      });
    }
  }

  for (const [table, rationale] of exempt) {
    if (registeredSingleWriter.has(table)) {
      violations.push({
        kind: "redundant-exempt",
        table,
        detail: `Table ${table} is already registered in SINGLE_WRITER_TABLES and must be removed from EXEMPT_STATEFUL_TABLES.`,
      });

      continue;
    }

    if (!liveStateful.has(table)) {
      violations.push({
        kind: "stale-exempt",
        table,
        detail: `Exempt entry ${table} does not match a live stateful D1 table.`,
      });

      continue;
    }

    if (rationale.trim().length === 0) {
      const alreadyReported = violations.some(
        violation => violation.kind === "empty-rationale" && violation.table === table,
      );

      if (!alreadyReported) {
        violations.push({
          kind: "empty-rationale",
          table,
          detail: `Exempt stateful D1 table ${table} has an empty rationale.`,
        });
      }
    }
  }

  return violations;
}

function readRepoMigrationSql(): readonly string[] {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter(name => name.endsWith(".sql"))
    .sort((left, right) => left.localeCompare(right));

  return files.map(name => readFileSync(path.join(MIGRATIONS_DIR, name), "utf8"));
}

const REGISTERED_SINGLE_WRITER_SET: ReadonlySet<string> = new Set(
  SINGLE_WRITER_TABLES.map(entry => entry.table),
);

test("every live stateful D1 table is registered in SINGLE_WRITER_TABLES or explicitly exempted with rationale", () => {
  const liveStateful = findStatefulD1Tables(readRepoMigrationSql());
  const violations = checkStatefulTableCoverage(liveStateful, REGISTERED_SINGLE_WRITER_SET, EXEMPT_STATEFUL_TABLES);

  assert.deepEqual(
    violations,
    [],
    violations.map(violation => `[${violation.kind}] ${violation.detail}`).join("\n"),
  );

  for (const registered of ["applications", "bot_effects", "bot_requests", "discord_admin_effects", "discord_admin_requests", "guild_work_orders", "jobs"]) {
    assert.ok(liveStateful.has(registered), `expected live stateful D1 table ${registered}`);
    assert.ok(REGISTERED_SINGLE_WRITER_SET.has(registered), `expected ${registered} in SINGLE_WRITER_TABLES`);
  }
});

test("synthetic unregistered stateful tables, altered columns, renames, drops, and stale exemptions are enforced", () => {
  const unregisteredCreate = findStatefulD1Tables([
    "CREATE TABLE foo (id TEXT PRIMARY KEY, status TEXT NOT NULL);",
  ]);

  const createViolations = checkStatefulTableCoverage(
    unregisteredCreate,
    REGISTERED_SINGLE_WRITER_SET,
    new Map(),
  );

  assert.equal(createViolations.length, 1);
  assert.equal(createViolations[0]?.kind, "unregistered");
  assert.equal(createViolations[0]?.table, "foo");

  const alteredTable = findStatefulD1Tables([
    "CREATE TABLE bar (id TEXT PRIMARY KEY);",
    "ALTER TABLE bar ADD COLUMN state TEXT NOT NULL DEFAULT 'open';",
  ]);

  const alterViolations = checkStatefulTableCoverage(
    alteredTable,
    REGISTERED_SINGLE_WRITER_SET,
    new Map(),
  );

  assert.equal(alterViolations.length, 1);
  assert.equal(alterViolations[0]?.kind, "unregistered");
  assert.equal(alterViolations[0]?.table, "bar");

  const droppedTable = findStatefulD1Tables([
    "CREATE TABLE temp_state (id TEXT PRIMARY KEY, status TEXT NOT NULL);",
    "DROP TABLE temp_state;",
  ]);

  assert.equal(droppedTable.size, 0);
  assert.deepEqual(checkStatefulTableCoverage(droppedTable, REGISTERED_SINGLE_WRITER_SET, new Map()), []);

  const renamedTable = findStatefulD1Tables([
    "CREATE TABLE old_state (id TEXT PRIMARY KEY, status TEXT NOT NULL);",
    "ALTER TABLE old_state RENAME TO new_state;",
  ]);

  assert.equal(renamedTable.has("old_state"), false);
  assert.equal(renamedTable.has("new_state"), true);

  const renameViolations = checkStatefulTableCoverage(
    renamedTable,
    REGISTERED_SINGLE_WRITER_SET,
    new Map([["old_state", "Stale name after rename."]]),
  );

  assert.ok(renameViolations.some(violation => violation.kind === "unregistered" && violation.table === "new_state"));
  assert.ok(renameViolations.some(violation => violation.kind === "stale-exempt" && violation.table === "old_state"));

  const staleAndRedundantViolations = checkStatefulTableCoverage(
    new Map([
      ["jobs", ["state"]],
      ["blank_reason", ["status"]],
    ]),
    REGISTERED_SINGLE_WRITER_SET,
    new Map([
      ["jobs", "Already registered."],
      ["dropped_table", "No longer exists."],
      ["blank_reason", "   "],
    ]),
  );

  assert.ok(staleAndRedundantViolations.some(violation => violation.kind === "redundant-exempt" && violation.table === "jobs"));
  assert.ok(staleAndRedundantViolations.some(violation => violation.kind === "stale-exempt" && violation.table === "dropped_table"));
  assert.ok(staleAndRedundantViolations.some(violation => violation.kind === "empty-rationale" && violation.table === "blank_reason"));
});

test("mixed-case quoted columns, sqlite-prefixed user tables, and generated columns are detected", () => {
  const edgeTables = findStatefulD1Tables([
    'CREATE TABLE mixed_case (id TEXT PRIMARY KEY, "Status" TEXT NOT NULL);',
    "CREATE TABLE sqlitejobs (id TEXT PRIMARY KEY, state TEXT NOT NULL);",
    "CREATE TABLE generated_state (s TEXT NOT NULL, status TEXT GENERATED ALWAYS AS (s) STORED);",
  ]);

  assert.deepEqual(edgeTables.get("mixed_case"), ["status"]);
  assert.deepEqual(edgeTables.get("sqlitejobs"), ["state"]);
  assert.deepEqual(edgeTables.get("generated_state"), ["status"]);

  const violations = checkStatefulTableCoverage(edgeTables, REGISTERED_SINGLE_WRITER_SET, new Map());

  assert.deepEqual(
    violations.map(violation => `${violation.kind}:${violation.table}`),
    ["unregistered:generated_state", "unregistered:mixed_case", "unregistered:sqlitejobs"],
  );
});
