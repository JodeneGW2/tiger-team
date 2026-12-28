-- A Discord Activity opens the same URL for every button. Remember the selected view until sign-in.
CREATE TABLE event_roster_launches (
  member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
