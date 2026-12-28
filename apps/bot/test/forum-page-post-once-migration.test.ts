import { migrate, migrateBefore } from "./core/migrations.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const PROFESSION_THREAD = "800000000000000002";

test("migration 192 seeds a profession attempt for a started page with no message and drops both page flags", t => {
  const database = new DatabaseSync(":memory:");

  t.after(() => { database.close(); });
  database.exec("PRAGMA foreign_keys = ON");

  const remaining = migrateBefore(database, "192_forum_page_post_once.sql");

  database.exec(`
    UPDATE profession_forum SET thread_id = '${PROFESSION_THREAD}' WHERE id = 1;
    INSERT INTO profession_forum_pages (page, message_id, create_started) VALUES (0, '${PROFESSION_THREAD}', 1);
    INSERT INTO profession_forum_pages (page, message_id, create_started) VALUES (3, NULL, 1);
    INSERT INTO profession_forum_pages (page, message_id, create_started) VALUES (4, NULL, 0);
  `);

  migrate(database, remaining);

  const attempts = database.prepare("SELECT job_key, channel_id, head_before_post, scan_after, scan_match_id, origin FROM post_once_attempts ORDER BY job_key").all();

  assert.deepEqual(attempts.map(row => ({ ...row })), [
    { job_key: "profession-forum:3", channel_id: PROFESSION_THREAD, head_before_post: null, scan_after: null, scan_match_id: null, origin: "attempt" },
  ]);

  const columns = (table: string): string[] => database.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(row => String(row["name"]));

  assert.deepEqual(columns("survey_forum_pages"), ["key", "page", "message_id", "content_hash"]);
  assert.deepEqual(columns("profession_forum_pages"), ["page", "message_id"]);
});
