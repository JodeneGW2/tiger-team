ALTER TABLE raids ADD COLUMN review_workflow_id TEXT;
ALTER TABLE reviews ADD COLUMN discord_message TEXT;

CREATE UNIQUE INDEX idx_raids_regular_start
  ON raids(starts_at)
  WHERE is_optional = 0;
