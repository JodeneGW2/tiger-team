-- The class and the talent points that the addon read for a character (addon/SYNC.md, "Character talents").
-- This is evidence for the officers and the roster. It never changes characters.spec, characters.role or a loot spec lock.
-- One row for each character. groups is JSON: [{"group":1,"trees":[{"name":"Holy","points":31}, ...]}, ...] with one or two groups.
CREATE TABLE character_talents (
  character_id INTEGER PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
  class TEXT NOT NULL,
  scanned_at INTEGER NOT NULL CHECK (scanned_at >= 1000000000),
  active_group INTEGER NOT NULL CHECK (active_group IN (1, 2)),
  groups TEXT NOT NULL CHECK (json_valid(groups) AND json_type(groups) = 'array'),
  received_at TEXT NOT NULL
);
