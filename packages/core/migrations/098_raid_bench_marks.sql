-- Bench marks (loot policy rules C and 16). An officer marks a member on the
-- bench of a raid in Discord. from_minute and to_minute count from the raid's
-- scheduled start, also when the raid starts late, and end at the attendance
-- window (120 minutes at most). Bench time counts toward the 60 minutes of a
-- credited raid. The addon settlement adds it to the online minutes, and a
-- minute that is both counts once. One mark per member and raid; a new mark
-- replaces the old one.
CREATE TABLE raid_bench_marks (
  raid_id      INTEGER NOT NULL REFERENCES raids(id),
  member_id    TEXT NOT NULL REFERENCES members(id),
  from_minute  INTEGER NOT NULL CHECK (from_minute >= 0),
  to_minute    INTEGER NOT NULL CHECK (to_minute > from_minute AND to_minute <= 120),
  recorded_by  TEXT NOT NULL REFERENCES members(id),
  recorded_at  TEXT NOT NULL,
  PRIMARY KEY (raid_id, member_id)
);
CREATE INDEX idx_raid_bench_marks_member ON raid_bench_marks(member_id, raid_id);
