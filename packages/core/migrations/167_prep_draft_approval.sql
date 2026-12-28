-- Persist draft revision and approval ownership on prep_ai_drafts so
-- interrupted approvals recover without the original caller, stale edits fail,
-- and at most one draft publishes per raid at a time.
ALTER TABLE prep_ai_drafts ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE prep_ai_drafts ADD COLUMN approved_by TEXT REFERENCES members(id);
ALTER TABLE prep_ai_drafts ADD COLUMN approval_revision INTEGER;
ALTER TABLE prep_ai_drafts ADD COLUMN approval_attempt INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prep_ai_drafts ADD COLUMN approval_retries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE prep_ai_drafts ADD COLUMN approval_claimed_at TEXT;

-- Rows stuck in publishing before this migration have no recorded approver.
-- Reset them before adding the partial unique index.
UPDATE prep_ai_drafts
SET status = CASE WHEN body IS NULL THEN 'failed' ELSE 'ready' END
WHERE status = 'publishing';

CREATE UNIQUE INDEX idx_prep_ai_drafts_raid_publishing
  ON prep_ai_drafts(raid_id)
  WHERE status = 'publishing';

CREATE INDEX idx_prep_ai_drafts_publishing_claim
  ON prep_ai_drafts(status, approval_claimed_at)
  WHERE status = 'publishing';
