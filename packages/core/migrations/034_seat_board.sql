-- The GM's seat board: 20 raid seats (2 tanks, 6 healers, 6 melee, 6 ranged)
-- plus 6 reserves. Reserve quotas stay as they were.
UPDATE seat_targets SET raid_seats = 6 WHERE role IN ('healer', 'ranged');

-- Officer-set values that survive a deploy: the classes each role takes
-- (`seat_classes`) and the #welcome seat board's message state
-- (`welcome_seat_board`, `welcome_seat_board_run`).
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
