CREATE TABLE prep_ai_drafts (
  id          TEXT PRIMARY KEY,
  raid_id     INTEGER NOT NULL REFERENCES raids(id),
  actor_id    TEXT NOT NULL REFERENCES members(id),
  status      TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'publishing', 'approved', 'discarded', 'failed')),
  body        TEXT,
  boss_plans  TEXT NOT NULL DEFAULT '{}',
  assigned_member_ids TEXT NOT NULL DEFAULT '[]',
  removed     TEXT NOT NULL DEFAULT '[]',
  message_id  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX idx_prep_ai_drafts_raid ON prep_ai_drafts(raid_id, status, created_at);
