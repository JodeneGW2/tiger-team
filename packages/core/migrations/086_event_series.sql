CREATE TABLE event_series (
  id TEXT PRIMARY KEY,
  creator_id TEXT NOT NULL,
  input_json TEXT NOT NULL,
  until_date TEXT,
  next_index INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('active', 'cancelled', 'ended')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX event_series_active ON event_series (status, id);
