-- Keep old checked columns for old decisions. New decisions use this column.
ALTER TABLE applications ADD COLUMN accepted_rank_v2 TEXT
  CHECK (accepted_rank_v2 IS NULL OR accepted_rank_v2 IN ('trial', 'raider', 'reserve', 'member', 'officer'));
