-- Live pull analysis (docs/bot-agent-loop.md). One row for each boss pull of a live Warcraft Logs report, and one row for each
-- raid night that has a thread in the officers channel. A pull is analyzed once: the key is the report and the fight number.
-- state: queued (waits for its job), running (a job works on it), posted, failed (one short line was posted), skipped (the setting was off, or the pull was too old).
CREATE TABLE live_pulls (
  report_code TEXT NOT NULL CHECK (length(report_code) BETWEEN 8 AND 32 AND report_code NOT GLOB '*[^A-Za-z0-9]*'),
  fight       INTEGER NOT NULL CHECK (fight > 0),
  raid_id     INTEGER NOT NULL REFERENCES raids(id) ON DELETE CASCADE,
  boss        TEXT NOT NULL,
  pull_number INTEGER NOT NULL CHECK (pull_number > 0),
  state       TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'posted', 'failed', 'skipped')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  -- The text of the post. A job that starts again posts it and never asks the model a second time.
  analysis    TEXT,
  -- "<channel>:<message>" of the post.
  message_ref TEXT,
  reason      TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (report_code, fight)
);
CREATE INDEX idx_live_pulls_open ON live_pulls(report_code, state, fight);

CREATE TABLE live_pull_nights (
  raid_id     INTEGER PRIMARY KEY REFERENCES raids(id) ON DELETE CASCADE,
  thread_id   TEXT,
  thread_name TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
