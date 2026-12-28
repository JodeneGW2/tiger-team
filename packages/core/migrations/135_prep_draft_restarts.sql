-- A prep draft restart knows the instance it would replace and counts its own
-- restarts. workflow_id is the id of the Workflow instance that owns the
-- pending draft, so the next restart reads the instance status before it
-- replaces it. restarts caps the restarts of one draft at two.
ALTER TABLE prep_ai_drafts ADD COLUMN workflow_id TEXT;
ALTER TABLE prep_ai_drafts ADD COLUMN restarts INTEGER NOT NULL DEFAULT 0;
