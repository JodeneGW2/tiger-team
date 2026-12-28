import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { D1Result } from "../src/data/d1-types.ts";
import { SqliteD1 } from "./data-test-adapter.ts";

test("D1 run and batch preserve strings, numbers, nulls, binary values, empty results, and absent results", async t => {
  const database = new DatabaseSync(":memory:");
  t.after(() => { database.close(); });
  database.exec("CREATE TABLE sample_rows (id INTEGER PRIMARY KEY, label TEXT, score REAL, note TEXT, payload BLOB)");

  const d1 = new SqliteD1(database);
  const bytes = new Uint8Array([0, 1, 127, 255]);

  const inserted: D1Result = await d1
    .prepare("INSERT INTO sample_rows (id, label, score, note, payload) VALUES (?, ?, ?, ?, ?)")
    .bind(1, "alpha", 42.5, null, bytes)
    .run();

  assert.equal(inserted.success, true);
  assert.equal(inserted.results, undefined);
  assert.equal(inserted.meta.changes, 1);
  assert.equal(inserted.meta.last_row_id, 1);

  const selected: D1Result = await d1
    .prepare("SELECT id, label, score, note, payload FROM sample_rows WHERE id = ?")
    .bind(1)
    .run();

  assert.equal(selected.success, true);
  assert.ok(selected.results !== undefined);
  assert.equal(selected.results.length, 1);
  assert.equal(selected.results[0]?.["id"], 1);
  assert.equal(selected.results[0]?.["label"], "alpha");
  assert.equal(selected.results[0]?.["score"], 42.5);
  assert.equal(selected.results[0]?.["note"], null);
  assert.deepEqual(selected.results[0]?.["payload"], bytes);

  const empty: D1Result = await d1
    .prepare("SELECT id FROM sample_rows WHERE id = ?")
    .bind(999)
    .run();

  assert.equal(empty.success, true);
  assert.deepEqual(empty.results, []);

  const batchResults: readonly D1Result[] = await d1.batch([
    d1.prepare("INSERT INTO sample_rows (id, label, score, note, payload) VALUES (?, ?, ?, ?, ?)").bind(2, "beta", 0, "ok", new Uint8Array([9, 8])),
    d1.prepare("SELECT id, label, score, note, payload FROM sample_rows ORDER BY id"),
    d1.prepare("SELECT id FROM sample_rows WHERE label = ?").bind("missing"),
  ]);

  assert.equal(batchResults.length, 3);
  assert.equal(batchResults[0]?.results, undefined);
  assert.equal(batchResults[0]?.meta.changes, 1);
  assert.equal(batchResults[1]?.results?.length, 2);
  assert.equal(batchResults[1]?.results?.[0]?.["label"], "alpha");
  assert.equal(batchResults[1]?.results?.[1]?.["label"], "beta");
  assert.deepEqual(batchResults[1]?.results?.[1]?.["payload"], new Uint8Array([9, 8]));
  assert.deepEqual(batchResults[2]?.results, []);
});
