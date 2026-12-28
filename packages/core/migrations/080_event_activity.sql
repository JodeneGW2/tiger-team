CREATE TABLE event_activity_attempts (
  token_hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
CREATE INDEX event_activity_attempts_expiry ON event_activity_attempts(expires_at);

CREATE TABLE event_activity_sessions (
  token_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX event_activity_sessions_expiry ON event_activity_sessions(expires_at);

CREATE TABLE event_activity_rates (
  bucket_hash TEXT PRIMARY KEY,
  requests INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX event_activity_rates_expiry ON event_activity_rates(expires_at);
