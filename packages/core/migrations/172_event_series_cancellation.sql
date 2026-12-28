-- Save the retry time with the decision to stop a weekly series.
ALTER TABLE event_series ADD COLUMN cancel_due_at INTEGER;
CREATE INDEX event_series_cancel_due ON event_series (cancel_due_at, id)
  WHERE cancel_due_at IS NOT NULL;
