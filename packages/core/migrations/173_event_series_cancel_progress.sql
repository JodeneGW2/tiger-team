-- A null value starts a pending cancellation at the newest week.
ALTER TABLE event_series ADD COLUMN cancel_progress TEXT
  CHECK (cancel_progress IS NULL OR json_valid(cancel_progress));
