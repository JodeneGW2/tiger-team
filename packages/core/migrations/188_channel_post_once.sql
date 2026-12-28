INSERT OR IGNORE INTO post_once_attempts (
  job_key,
  channel_id,
  head_before_post,
  scan_after,
  scan_match_id,
  origin,
  updated_at
)
SELECT
  'channel-post:' || id,
  target_channel_id,
  NULLIF(head_before_post, ''),
  NULLIF(scan_after, ''),
  NULLIF(scan_match_id, ''),
  'attempt',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM channel_posts
WHERE status = 'pending'
  AND posted_message_id IS NULL;

ALTER TABLE channel_posts DROP COLUMN head_before_post;
ALTER TABLE channel_posts DROP COLUMN scan_after;
ALTER TABLE channel_posts DROP COLUMN scan_match_id;
