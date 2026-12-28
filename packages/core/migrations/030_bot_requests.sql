CREATE TABLE bot_requests (
  message_id TEXT PRIMARY KEY,
  requester_id TEXT NOT NULL,
  requester_tag TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  request_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  request_day TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'received'
    CHECK (state IN ('received', 'gated', 'refused', 'capped', 'issue_pending', 'filed', 'failed')),
  reason TEXT,
  daily_reserved INTEGER NOT NULL DEFAULT 0 CHECK (daily_reserved IN (0, 1)),
  lease_until TEXT,
  issue_number INTEGER UNIQUE,
  issue_url TEXT,
  reply_id TEXT
);
CREATE INDEX bot_requests_day ON bot_requests(request_day, daily_reserved);
CREATE TABLE bot_request_results (
  delivery_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES bot_requests(message_id),
  lease_until TEXT,
  reply_id TEXT,
  created_at TEXT NOT NULL
);
