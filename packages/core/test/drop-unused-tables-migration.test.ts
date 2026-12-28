import assert from "node:assert/strict";
import { test } from "node:test";
import { openBefore } from "./migration.ts";

test("migration 197 drops only the unused tables and their indexes with foreign keys on", t => {
  const { database, sql } = openBefore("197_drop_unused_tables.sql");

  t.after(() => database.close());
  database.exec(`
    INSERT INTO clarifications (id, request_id, actor_id, guild_id, channel_id, kind, question, original_text, state, created_at, expires_at)
    VALUES ('c', 'r', 'actor', 'guild', 'channel', 'intent', 'Which?', 'test', 'open', '2026-12-01', '2026-12-02');
    INSERT INTO clarification_choices (id, clarification_id, position, label, meaning)
    VALUES ('choice', 'c', 1, 'One', 'first');
    INSERT INTO clarification_bindings (clarification_id, request_id, field, tool, filled_options, work_key, state, created_at)
    VALUES ('c', 'r', 'name', 'tool', '{}', 'work', 'open', '2026-12-01');
    INSERT INTO proposals (id, request_id, actor_id, guild_id, channel_id, original_text, state, created_at, expires_at)
    VALUES ('p', 'r', 'actor', 'guild', 'channel', 'test', 'shown', '2026-12-01', '2026-12-02');
    INSERT INTO proposal_alternatives (id, proposal_id, position, label, detail, action, target, before_state, after_state, limits)
    VALUES ('alt', 'p', 1, 'One', 'first', 'edit', 'target', '{}', '{}', '{}');
    INSERT INTO members (id, display_name, joined_at) VALUES ('member', 'Test', '2026-12-01');
    INSERT INTO member_nickname_checks (member_id, nickname, character) VALUES ('member', 'Test', 'Test');
  `);

  const removed = new Set([
    "bot_request_attempts", "bot_request_results", "chat_presence",
    "clarification_bindings", "clarification_choices", "clarifications",
    "flair_ledger", "member_nickname_checks", "pilot_deliveries", "pilot_edit_attempts",
    "proposal_alternatives", "proposals", "shadow_reviews", "shadow_runs",
  ]);

  const schema = database.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name");
  const before = schema.all();
  const retained = before.filter(row => !removed.has(String(row["tbl_name"])));
  const tables = retained.filter(row => row["type"] === "table" && !String(row["name"]).startsWith("sqlite_"));
  const readRows = () => tables.map(row => database.prepare(`SELECT * FROM "${String(row["name"])}"`).all());
  const savedRows = readRows();

  assert.equal(database.prepare("PRAGMA foreign_keys").get()?.["foreign_keys"], 1);
  assert.equal(before.filter(row => row["type"] === "table" && removed.has(String(row["name"]))).length, removed.size);

  database.exec(sql);

  assert.deepEqual(schema.all(), retained);
  assert.deepEqual(readRows(), savedRows);
  assert.equal(database.prepare("PRAGMA foreign_keys").get()?.["foreign_keys"], 1);
  assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
});
