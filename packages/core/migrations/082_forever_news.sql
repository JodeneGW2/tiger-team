-- Forever news with a thread for each news day and a summary at 6 pm Central.
-- The full article text lets the summary use the news itself and never fetch a page.
ALTER TABLE patchbot_items ADD COLUMN content TEXT NOT NULL DEFAULT '';

-- One row for each news day. The day is the date on which the news day closes (YYYY-MM-DD, Central).
-- thread_id is the day's public thread. summary_parts holds the finished summary messages as JSON,
-- so a retry posts the same messages and never writes the summary again.
CREATE TABLE forever_news_days (
  day              TEXT PRIMARY KEY,
  thread_id        TEXT,
  thread_name      TEXT,
  created_at       TEXT NOT NULL,
  summary_parts    TEXT,
  summary_saved_at TEXT,
  summary_done_at  TEXT
);

-- The receipt of each summary message, by job id (news-summary:<day>:<part>).
CREATE TABLE forever_news_posts (
  job_id     TEXT PRIMARY KEY,
  result_ref TEXT NOT NULL,
  created_at TEXT NOT NULL
);
