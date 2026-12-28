-- Operation journal and audit outbox for Discord admin writes. Additive only.
--
-- discord_admin_effects is the journal. One row is one Discord write, with the key
-- (message_id, step, action) = (request, step or tool call, substep). The new columns
-- hold the state machine. A row from before this migration has state NULL: read it
-- as applied when done = 1, and as sending when done = 0.
ALTER TABLE discord_admin_effects ADD COLUMN state TEXT CHECK (state IS NULL OR state IN ('prepared', 'sending', 'applied', 'failed', 'uncertain'));
-- The lock token of the worker that owns the write. A worker with another token cannot complete the row.
ALTER TABLE discord_admin_effects ADD COLUMN fence TEXT;
-- The ID that the write sends in its audit log reason. Create recovery reads it back from Discord.
ALTER TABLE discord_admin_effects ADD COLUMN operation_id TEXT;
ALTER TABLE discord_admin_effects ADD COLUMN updated_at TEXT;

-- One row is one #bot-log line. The row is saved in the same batch that settles the change.
-- A line stays here, not delivered, until its post job is done. Maintenance retries it.
CREATE TABLE audit_outbox (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES discord_admin_requests(message_id),
  step INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('change', 'undo')),
  result TEXT NOT NULL CHECK (result IN ('applied', 'failed', 'uncertain', 'skipped')),
  operation_id TEXT NOT NULL,
  line TEXT NOT NULL,
  created_at TEXT NOT NULL,
  job_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  delivered_at TEXT
);
CREATE INDEX audit_outbox_pending ON audit_outbox(delivered_at, created_at);
CREATE INDEX audit_outbox_request ON audit_outbox(request_id, step);
