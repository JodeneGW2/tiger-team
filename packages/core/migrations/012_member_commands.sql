ALTER TABLE members ADD COLUMN timezone TEXT;
ALTER TABLE characters ADD COLUMN archived_at TEXT;

-- Repair any legacy duplicate mains before enforcing the invariant. The lowest
-- character id remains the main, which is deterministic and preserves history.
UPDATE characters
SET is_main = 0
WHERE is_main = 1
  AND archived_at IS NULL
  AND id NOT IN (
    SELECT MIN(id)
    FROM characters
    WHERE is_main = 1 AND archived_at IS NULL
    GROUP BY member_id
  );

CREATE UNIQUE INDEX idx_characters_one_main
  ON characters(member_id)
  WHERE is_main = 1 AND archived_at IS NULL;

-- Short-lived, actor-bound records for away previews and modal edits. Payloads
-- contain only parsed dates and a coarse reason class; raw Discord text never
-- enters this table.
CREATE TABLE member_command_actions (
  id          TEXT PRIMARY KEY,
  actor_id    TEXT NOT NULL REFERENCES members(id),
  action      TEXT NOT NULL CHECK (action IN ('away')),
  payload     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  consumed_at TEXT
);
ALTER TABLE member_command_actions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_member_command_actions_actor
  ON member_command_actions(actor_id, action, expires_at);
ALTER TABLE absences ADD COLUMN action_id TEXT REFERENCES member_command_actions(id);
ALTER TABLE absences ADD COLUMN removal_token TEXT;
UPDATE absences
SET removal_token = 'legacy-' || id || '-' || lower(hex(randomblob(8)))
WHERE removal_token IS NULL;
UPDATE absences
SET reason_class = 'other'
WHERE reason_class IS NULL OR reason_class NOT IN ('work', 'family', 'travel', 'other');
CREATE UNIQUE INDEX idx_absences_removal_token ON absences(removal_token);
CREATE UNIQUE INDEX idx_absences_action ON absences(action_id) WHERE action_id IS NOT NULL;
CREATE TRIGGER prevent_archived_character_signup_insert
BEFORE INSERT ON signups
WHEN NEW.character_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM characters WHERE id = NEW.character_id AND archived_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'archived character cannot sign up');
END;
CREATE TRIGGER prevent_archived_character_signup_update
BEFORE UPDATE OF character_id ON signups
WHEN NEW.character_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM characters WHERE id = NEW.character_id AND archived_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'archived character cannot sign up');
END;
