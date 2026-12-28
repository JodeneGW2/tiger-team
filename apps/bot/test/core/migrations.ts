import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

const directory = new URL("../../../../packages/core/migrations/", import.meta.url);

const files = readdirSync(directory).filter(file => file.endsWith(".sql")).sort();

export function migrate(database: DatabaseSync, names: readonly string[]) {
  for (const name of names) database.exec(readFileSync(new URL(name, directory), "utf8"));
}

export function migrateBefore(database: DatabaseSync, target: string) {
  const split = files.indexOf(target);
  assert.ok(split > 0, `expected ${target} in packages/core/migrations`);
  migrate(database, files.slice(0, split));

  return files.slice(split);
}
