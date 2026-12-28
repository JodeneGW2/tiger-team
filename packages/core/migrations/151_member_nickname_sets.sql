-- Keep the last nickname attempt for each member to limit repeated Discord requests.
CREATE TABLE member_nickname_sets (
  member_id    TEXT PRIMARY KEY REFERENCES members(id),
  nickname     TEXT NOT NULL,
  outcome      TEXT NOT NULL CHECK (outcome IN ('set', 'refused')),
  attempted_at TEXT NOT NULL
);
