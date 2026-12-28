INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id, origin, updated_at)
SELECT 'profession-forum:' || p.page, f.thread_id, NULL, NULL, NULL, 'attempt', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM profession_forum_pages p
JOIN profession_forum f ON f.id = 1
WHERE p.create_started = 1 AND p.message_id IS NULL AND f.thread_id IS NOT NULL;

ALTER TABLE survey_forum_pages DROP COLUMN create_started;
ALTER TABLE profession_forum_pages DROP COLUMN create_started;
