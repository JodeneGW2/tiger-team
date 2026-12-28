CREATE TABLE event_calendar_connections (
  member_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  credentials TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  auto_calendar_id TEXT,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoking')),
  connected_at TEXT NOT NULL
);
CREATE TABLE event_calendar_states (
  state_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  browser_hash TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  verifier TEXT NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1)),
  expires_at TEXT NOT NULL
);
CREATE INDEX event_calendar_states_expiry ON event_calendar_states (expires_at);
CREATE TABLE event_calendar_sync (
  member_id TEXT NOT NULL REFERENCES event_calendar_connections(member_id) ON DELETE CASCADE,
  calendar_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  google_event_id TEXT NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 0,
  url TEXT NOT NULL DEFAULT '',
  lease_id TEXT,
  lease_until TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (member_id, calendar_id, event_id)
);
