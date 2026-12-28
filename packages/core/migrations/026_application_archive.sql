-- An officer can archive an application that stalled, usually because the
-- applicant stopped answering. It closes like a decline (status 'declined',
-- no further actions, the applicant may apply again, purged on the same
-- schedule) but the applicant gets no decision message, and the card says
-- "Archived". A new column, not a new status: the status CHECK cannot change
-- without rebuilding a table that other tables reference.
ALTER TABLE applications ADD COLUMN archived_at TEXT;
