-- Confirm of an officer roster moves a signup that the roster left out to "out", and writes the same time in this column.
-- An out row whose column equals its updated_at is an omission, and a later roster may seat the member again.
-- Every other write to the row sets a new updated_at, so a member who opts out or signs up again, and an event copy, end the omission.
-- An out row with no mark is a real opt-out. An old Worker never writes the column, so its out rows stay opt-outs.
ALTER TABLE signups ADD COLUMN roster_omitted_at TEXT;
