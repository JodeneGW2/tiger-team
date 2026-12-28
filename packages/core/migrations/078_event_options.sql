CREATE TABLE event_signup_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  options_json TEXT NOT NULL,
  creator_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
