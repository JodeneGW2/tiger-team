-- A member's own goals for one boss, checked after a later raid. Each value comes from a Warcraft Logs report, never from chat text.
-- The bot sends one private note for each raid and member (member_goal_checks). member_goal_mutes turns those notes off.
CREATE TABLE member_goals (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  encounter_id INTEGER NOT NULL,
  boss TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('damage', 'healer', 'tank')),
  metric TEXT NOT NULL CHECK (metric IN ('cooldown_uses', 'casts_per_minute', 'uptime', 'active_percent', 'combat_potions', 'overheal_percent', 'seconds_low_mana', 'parse')),
  metric_name TEXT,
  target REAL NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('at_least', 'at_most')),
  value_then REAL NOT NULL,
  source_raid_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'met', 'missed', 'not_measured', 'dropped')),
  checked_raid_id INTEGER,
  checked_value REAL,
  told_at TEXT
);

CREATE INDEX idx_member_goals_member ON member_goals(member_id, state);

CREATE UNIQUE INDEX idx_member_goals_open ON member_goals(member_id, character_id, encounter_id, metric, ifnull(metric_name, '')) WHERE state = 'open';

CREATE TABLE member_goal_checks (
  raid_id INTEGER NOT NULL,
  member_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('retry', 'pending', 'sent', 'none', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  body TEXT,
  message_ref TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (raid_id, member_id),
  CHECK (state <> 'pending' OR body IS NOT NULL)
);

CREATE TABLE member_goal_mutes (
  member_id TEXT PRIMARY KEY,
  muted_at TEXT NOT NULL
);
