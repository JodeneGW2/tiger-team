-- Keep the old checked column for old Worker versions. New decisions use this column.
ALTER TABLE applications ADD COLUMN accepted_rank TEXT
  CHECK (accepted_rank IS NULL OR accepted_rank IN ('trial', 'member', 'founding', 'officer'));
