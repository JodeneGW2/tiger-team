PRAGMA defer_foreign_keys = ON;
CREATE TABLE bot_requests_new (
  message_id TEXT PRIMARY KEY,
  requester_id TEXT NOT NULL,
  requester_tag TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  request_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  request_day TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'received'
    CHECK (state IN ('received', 'gated', 'refused', 'capped', 'issue_pending', 'filed', 'failed', 'cancelled')),
  reason TEXT,
  daily_reserved INTEGER NOT NULL DEFAULT 0 CHECK (daily_reserved IN (0, 1)),
  lease_until TEXT,
  issue_number INTEGER UNIQUE,
  issue_url TEXT,
  reply_id TEXT,
  approved_by TEXT,
  approval_required INTEGER NOT NULL DEFAULT 0 CHECK (approval_required IN (0, 1)),
  revision_of TEXT REFERENCES bot_requests(message_id),
  result_outcome TEXT CHECK (result_outcome IN ('queued', 'shipped', 'already_done', 'not_completed', 'failed')),
  result_reason TEXT,
  last_run_id TEXT,
  last_run_attempt INTEGER,
  retry_id TEXT,
  cancelled_by TEXT,
  cancelled_at TEXT,
  cancel_edit_done INTEGER NOT NULL DEFAULT 0 CHECK (cancel_edit_done IN (0, 1))
);
INSERT INTO bot_requests_new (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, daily_reserved, lease_until, issue_number, issue_url, reply_id, approved_by, approval_required, revision_of, result_outcome, result_reason, last_run_id, last_run_attempt, retry_id) SELECT message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, daily_reserved, lease_until, issue_number, issue_url, reply_id, approved_by, approval_required, revision_of, result_outcome, result_reason, last_run_id, last_run_attempt, retry_id FROM bot_requests;
DROP TABLE bot_requests;
ALTER TABLE bot_requests_new RENAME TO bot_requests;
CREATE INDEX bot_requests_day ON bot_requests(request_day, daily_reserved);
CREATE TABLE discord_admin_requests_new (
  message_id TEXT PRIMARY KEY REFERENCES bot_requests(message_id),
  requester_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'applying', 'applied', 'rejected', 'expired', 'failed', 'cancelled')),
  confirmed_by TEXT,
  decided_at TEXT,
  result TEXT,
  reply_job_id TEXT
);
INSERT INTO discord_admin_requests_new SELECT * FROM discord_admin_requests;
DROP TABLE discord_admin_requests;
ALTER TABLE discord_admin_requests_new RENAME TO discord_admin_requests;
CREATE INDEX discord_admin_pending ON discord_admin_requests(state, expires_at);
PRAGMA defer_foreign_keys = OFF;

-- One write closes both records, so cancellation and confirmation cannot both win.
CREATE TRIGGER cancel_discord_admin_request AFTER UPDATE OF state ON bot_requests
WHEN NEW.state = 'cancelled'
BEGIN
  UPDATE discord_admin_requests SET state = 'cancelled', decided_at = NEW.cancelled_at,
    result = 'Cancelled by ' || NEW.cancelled_by
  WHERE message_id = NEW.message_id AND state = 'pending';
END;
