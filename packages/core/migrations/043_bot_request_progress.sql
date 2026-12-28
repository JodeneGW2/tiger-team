ALTER TABLE bot_requests ADD COLUMN progress_stage INTEGER NOT NULL DEFAULT 0 CHECK (progress_stage BETWEEN 0 AND 4);
ALTER TABLE bot_requests ADD COLUMN progress_delivered INTEGER NOT NULL DEFAULT 0 CHECK (progress_delivered BETWEEN 0 AND 4);
UPDATE bot_requests SET progress_stage = 4, progress_delivered = 4
WHERE result_outcome IN ('shipped', 'already_done', 'not_completed', 'failed');
