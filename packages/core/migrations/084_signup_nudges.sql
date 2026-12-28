-- Signup reminders: the bot sends each active raider one DM before the signup cutoff of a raid.
-- One row for each raid and member is the receipt. The row is written before the DM is sent, so a retry never sends a second DM.
-- state: sending (the DM is on its way), sent, retry (a short outage; the next tick tries again), or failed (not tried again).
-- attempts counts the tries, so a DM is never tried forever.
CREATE TABLE signup_nudges (
  raid_id    INTEGER NOT NULL REFERENCES raids(id),
  member_id  TEXT NOT NULL REFERENCES members(id),
  state      TEXT NOT NULL CHECK (state IN ('sending', 'sent', 'retry', 'failed')),
  attempts   INTEGER NOT NULL DEFAULT 1,
  detail     TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (raid_id, member_id)
);

-- A member can turn the reminders off. 1 is on, which is the default.
ALTER TABLE members ADD COLUMN signup_reminders INTEGER NOT NULL DEFAULT 1;
