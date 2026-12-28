import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

export function openBefore(target: string, previous?: string) {
  const files = readdirSync(MIGRATIONS_DIR).filter(file => file.endsWith(".sql")).sort();
  const index = files.indexOf(target);

  assert.ok(index > 0, `expected ${target} in packages/core/migrations`);

  if (previous !== undefined) assert.ok(files.slice(0, index).includes(previous), `${previous} must precede ${target}`);

  const database = new DatabaseSync(":memory:");

  database.exec("PRAGMA foreign_keys = ON");

  for (const file of files.slice(0, index)) {
    database.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }

  return { database, sql: readFileSync(join(MIGRATIONS_DIR, target), "utf8") };
}
