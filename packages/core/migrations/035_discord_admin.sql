CREATE TABLE discord_admin_requests (
  message_id TEXT PRIMARY KEY REFERENCES bot_requests(message_id),
  requester_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'applying', 'applied', 'rejected', 'expired', 'failed')),
  confirmed_by TEXT,
  decided_at TEXT,
  result TEXT,
  reply_job_id TEXT
);
CREATE INDEX discord_admin_pending ON discord_admin_requests(state, expires_at);
CREATE TABLE discord_admin_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);
INSERT INTO discord_admin_lock (id) VALUES (1);
