-- Live pull analysis, part 2 (docs/bot-agent-loop.md). The night summary and the feedback of the officers.
--
-- A raid night gets one summary in its thread after the last boss pull. summary_state is NULL until the watcher queues it, then queued, running,
-- posted, failed (one short line was posted) or skipped (the setting was off). The text is saved before the post, and summary_ref holds the
-- "<channel>:<message>" of each part, so a retry posts the saved text and never asks the model a second time. A summary is made once for each night.
ALTER TABLE live_pull_nights ADD COLUMN summary TEXT;
ALTER TABLE live_pull_nights ADD COLUMN summary_ref TEXT;
ALTER TABLE live_pull_nights ADD COLUMN summary_state TEXT CHECK (summary_state IN ('queued', 'running', 'posted', 'failed', 'skipped'));
ALTER TABLE live_pull_nights ADD COLUMN summary_at TEXT;
-- What the watcher saw in the report at its last tick: when the last fight of any kind (trash too) ended, and if a fight is still going. A summary
-- waits for 30 quiet minutes after the last fight, because a boss pull is only a row after it has settled.
ALTER TABLE live_pull_nights ADD COLUMN fights_end_at TEXT;
ALTER TABLE live_pull_nights ADD COLUMN fight_live INTEGER NOT NULL DEFAULT 0;

-- The thumbs of the officers on a pull post, read once when the summary is made. NULL means that the count was not read.
ALTER TABLE live_pulls ADD COLUMN up INTEGER;
ALTER TABLE live_pulls ADD COLUMN down INTEGER;
