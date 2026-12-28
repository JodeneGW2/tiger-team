ALTER TABLE bot_requests ADD COLUMN approved_by TEXT;
ALTER TABLE bot_requests ADD COLUMN approval_required INTEGER NOT NULL DEFAULT 0 CHECK (approval_required IN (0, 1));
ALTER TABLE bot_requests ADD COLUMN revision_of TEXT REFERENCES bot_requests(message_id);
ALTER TABLE bot_requests ADD COLUMN result_outcome TEXT CHECK (result_outcome IN ('queued', 'shipped', 'already_done', 'not_completed', 'failed'));
ALTER TABLE bot_requests ADD COLUMN result_reason TEXT;
ALTER TABLE bot_requests ADD COLUMN last_run_id TEXT;
ALTER TABLE bot_requests ADD COLUMN last_run_attempt INTEGER;
ALTER TABLE bot_requests ADD COLUMN retry_id TEXT;
CREATE TABLE bot_request_attempts (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES bot_requests(message_id),
  requester_id TEXT NOT NULL,
  request_day TEXT NOT NULL,
  created_at TEXT NOT NULL,
  base_run_id TEXT,
  label_removed INTEGER NOT NULL DEFAULT 0 CHECK (label_removed IN (0, 1))
);
CREATE INDEX bot_request_attempts_day ON bot_request_attempts(request_day);
