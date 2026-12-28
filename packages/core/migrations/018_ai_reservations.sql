CREATE TABLE ai_reservations (
  kind TEXT NOT NULL,
  request_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  day TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, request_id)
);
CREATE INDEX idx_ai_reservations_day ON ai_reservations(kind, day, member_id);
