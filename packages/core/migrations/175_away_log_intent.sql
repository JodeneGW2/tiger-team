-- Durable minimal #bot-log intents for newly confirmed member away notices.
-- No backfill: existing active or removed absences are left untouched.
-- No foreign keys to absences or member_command_actions, so removing a newly saved
-- absence or pruning an old draft keeps the pending intent until it is logged.
-- Do not add an INSERT trigger on absences. D1 counts trigger writes in meta.changes,
-- and older Workers require meta.changes to equal 1.
CREATE TABLE away_log_intents (
  action_id    TEXT PRIMARY KEY CHECK (length(trim(action_id)) > 0),
  member_id    TEXT NOT NULL CHECK (length(trim(member_id)) > 0),
  from_date    TEXT NOT NULL CHECK (length(trim(from_date)) > 0),
  to_date      TEXT NOT NULL CHECK (length(trim(to_date)) > 0),
  reason_class TEXT NOT NULL CHECK (reason_class IN ('work', 'family', 'travel', 'other')),
  created_at   TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
);

CREATE INDEX idx_away_log_intents_created
  ON away_log_intents(created_at, action_id);

CREATE TRIGGER away_log_intent_clear
AFTER INSERT ON bot_log_events
WHEN substr(NEW.key, 1, 5) = 'away:'
BEGIN
  DELETE FROM away_log_intents
  WHERE action_id = substr(NEW.key, 6);
END;
