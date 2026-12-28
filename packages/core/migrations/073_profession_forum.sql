-- One current profession survey. Plan saves invalidate it in the write transaction.
-- Maintenance compares the live roster and choices with published_hash.
CREATE TABLE profession_forum (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 1,
  published_revision INTEGER NOT NULL DEFAULT 0,
  forum_id TEXT,
  thread_id TEXT,
  create_started INTEGER NOT NULL DEFAULT 0 CHECK (create_started IN (0, 1)),
  published_hash TEXT,
  retry_after TEXT,
  refreshed_at TEXT
);
INSERT INTO profession_forum (id) VALUES (1);
CREATE TABLE profession_forum_pages (
  page INTEGER PRIMARY KEY,
  message_id TEXT,
  create_started INTEGER NOT NULL DEFAULT 0 CHECK (create_started IN (0, 1))
);
