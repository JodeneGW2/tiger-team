-- Unix milliseconds from which the 5-minute cron wakes this event's object. NULL: the object had nothing to do on its last pass.
-- Only the event object writes it. Rows that exist, and rows that the previous Worker adds during a deploy, are due at once (DEFAULT 0).
ALTER TABLE event_index ADD COLUMN work_due_at INTEGER DEFAULT 0;
CREATE INDEX event_index_work ON event_index (work_due_at, id) WHERE work_due_at IS NOT NULL;
