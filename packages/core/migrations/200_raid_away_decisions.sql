CREATE TABLE raid_away_decisions (
  raid_id INTEGER NOT NULL REFERENCES raids(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  decided_at TEXT NOT NULL,
  PRIMARY KEY (raid_id, member_id)
);
