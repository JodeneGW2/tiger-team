ALTER TABLE applications ADD COLUMN review_thread_id TEXT;
ALTER TABLE applications ADD COLUMN applicant_mention_status TEXT
  CHECK (applicant_mention_status IS NULL OR applicant_mention_status IN ('sent', 'failed'));
ALTER TABLE applications ADD COLUMN applicant_dm_status TEXT
  CHECK (applicant_dm_status IS NULL OR applicant_dm_status IN ('sent', 'refused', 'failed'));
