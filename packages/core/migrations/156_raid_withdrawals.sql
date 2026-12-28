-- Evidence of how a member left one raid. The latest withdrawal of a member is the only row.
-- A reader trusts the row only while the signup is still out and has the same updated_at. Any later answer changes that time.
-- The source is the surface that saved the answer: the card, command, reminder, chat, Events website, Activity or addon.
CREATE TABLE raid_withdrawals (
  raid_id    INTEGER NOT NULL REFERENCES raids(id) ON DELETE CASCADE,
  member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  updated_at TEXT NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('raid_card', 'command', 'reminder', 'chat', 'website', 'activity', 'addon')),
  PRIMARY KEY (raid_id, member_id)
) WITHOUT ROWID;
