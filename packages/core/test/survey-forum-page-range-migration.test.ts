import assert from "node:assert/strict";
import { test } from "node:test";
import { openBefore } from "./migration.ts";

test("migration 201 widens survey_forum_pages beyond page 199 while preserving receipts and constraints", t => {
  const { database, sql } = openBefore("201_survey_forum_page_range.sql", "192_forum_page_post_once.sql");

  t.after(() => database.close());

  database.exec(`
    INSERT INTO survey_forum_threads (key, forum_id, thread_id, create_started)
    VALUES ('survey:2026-12', '100000000000000001', '200000000000000001', 0);
    INSERT INTO survey_forum_pages (key, page, message_id, content_hash)
    VALUES
      ('survey:2026-12', 0, '200000000000000001', 'hash-0'),
      ('survey:2026-12', 198, '200000000000000198', NULL),
      ('survey:2026-12', 199, NULL, NULL);
    INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id, origin, updated_at)
    VALUES ('survey-forum:survey:2026-12:199', '200000000000000001', '200000000000000198', NULL, NULL, 'attempt', '2026-12-20T00:00:00.000Z');
  `);

  assert.throws(() => {
    database.prepare("INSERT INTO survey_forum_pages (key, page, message_id, content_hash) VALUES ('survey:2026-12', 200, '200000000000000200', 'hash-200')").run();
  }, /CHECK constraint failed/u);

  const beforeThreads = database.prepare("SELECT * FROM survey_forum_threads ORDER BY key").all();
  const beforeAttempts = database.prepare("SELECT * FROM post_once_attempts ORDER BY job_key").all();
  const beforePages = database.prepare("SELECT key, page, message_id, content_hash FROM survey_forum_pages ORDER BY key, page").all();

  database.exec(sql);

  assert.deepEqual(database.prepare("SELECT * FROM survey_forum_threads ORDER BY key").all(), beforeThreads);
  assert.deepEqual(database.prepare("SELECT * FROM post_once_attempts ORDER BY job_key").all(), beforeAttempts);
  assert.deepEqual(database.prepare("SELECT key, page, message_id, content_hash FROM survey_forum_pages ORDER BY key, page").all(), beforePages);

  database.prepare("INSERT INTO survey_forum_pages (key, page, message_id, content_hash) VALUES ('survey:2026-12', 200, '200000000000000200', 'hash-200')").run();
  assert.equal(database.prepare("SELECT message_id FROM survey_forum_pages WHERE key = 'survey:2026-12' AND page = 200").get()?.["message_id"], "200000000000000200");

  assert.throws(() => {
    database.prepare("INSERT INTO survey_forum_pages (key, page, message_id, content_hash) VALUES ('survey:2026-12', -1, '200000000000000201', 'hash-neg')").run();
  }, /CHECK constraint failed/u);

  assert.throws(() => {
    database.prepare("INSERT INTO survey_forum_pages (key, page, message_id, content_hash) VALUES ('survey:missing', 0, '200000000000000202', 'hash-fk')").run();
  }, /FOREIGN KEY constraint failed/u);

  assert.equal(database.prepare("PRAGMA foreign_keys").get()?.["foreign_keys"], 1);
  assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
});
