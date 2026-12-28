ALTER TABLE discord_admin_requests ADD COLUMN undo_of TEXT REFERENCES discord_admin_requests(message_id);
ALTER TABLE discord_admin_requests ADD COLUMN completed_at TEXT;
ALTER TABLE discord_admin_requests ADD COLUMN log_job_id TEXT;
ALTER TABLE bot_requests ADD COLUMN undo_reply_id TEXT;
CREATE INDEX discord_admin_recent ON discord_admin_requests(requester_id, completed_at);
CREATE UNIQUE INDEX discord_admin_one_undo ON discord_admin_requests(undo_of) WHERE undo_of IS NOT NULL AND state IN ('applying', 'applied');

CREATE TABLE discord_admin_effects (
  message_id TEXT NOT NULL REFERENCES discord_admin_requests(message_id),
  step INTEGER NOT NULL,
  action INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  PRIMARY KEY (message_id, step, action)
);
CREATE TABLE discord_admin_undo_effects (
  message_id TEXT NOT NULL REFERENCES discord_admin_requests(message_id),
  step INTEGER NOT NULL,
  action INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'done', 'skipped')),
  result TEXT,
  PRIMARY KEY (message_id, step, action)
);

ALTER TABLE discord_admin_steps ADD COLUMN result TEXT;
