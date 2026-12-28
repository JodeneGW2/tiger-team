CREATE TABLE seat_targets (
  role          TEXT PRIMARY KEY,
  raid_seats    INTEGER NOT NULL,
  reserve_seats INTEGER NOT NULL
);

INSERT INTO seat_targets (role, raid_seats, reserve_seats) VALUES
  ('tank', 2, 1),
  ('healer', 4, 2),
  ('melee', 6, 2),
  ('ranged', 8, 1);

CREATE TABLE raid_bosses (
  raid_id  INTEGER NOT NULL REFERENCES raids(id),
  boss     TEXT NOT NULL,
  position INTEGER NOT NULL,
  status   TEXT NOT NULL CHECK (status IN ('progress', 'killed')),
  pulls    INTEGER NOT NULL DEFAULT 0,
  killed_at TEXT,
  PRIMARY KEY (raid_id, boss)
);
