-- A raid event is the source of each raid. Its raids row and signups rows are a copy that the event keeps current.
ALTER TABLE raids ADD COLUMN event_id TEXT;
ALTER TABLE raids ADD COLUMN event_version INTEGER;
ALTER TABLE raids ADD COLUMN event_moved_at TEXT;
CREATE UNIQUE INDEX idx_raids_event ON raids (event_id) WHERE event_id IS NOT NULL;
-- Two raid events can have the same start, so the old one-raid-per-start rule goes away.
DROP INDEX idx_raids_regular_start;
-- The place that the event last gave this member, as "role:status". NULL means that the member is not signed up in the event.
ALTER TABLE signups ADD COLUMN event_place TEXT;
