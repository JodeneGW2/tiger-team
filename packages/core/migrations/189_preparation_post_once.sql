DELETE FROM post_once_attempts
WHERE origin = 'legacy'
  AND job_key IN (SELECT job_key FROM jobs WHERE kind = 'preparation_post');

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
  job_key,
  json_extract(payload, '$.channel_id'),
  CASE
    WHEN json_type(payload, '$.head_before_post') = 'text'
      AND length(json_extract(payload, '$.head_before_post')) > 0
      THEN json_extract(payload, '$.head_before_post')
    ELSE NULL
  END,
  CASE
    WHEN json_type(payload, '$.scan_after') = 'text'
      AND length(json_extract(payload, '$.scan_after')) > 0
      THEN json_extract(payload, '$.scan_after')
    ELSE NULL
  END,
  CASE
    WHEN json_type(payload, '$.scan_match') = 'text'
      AND length(json_extract(payload, '$.scan_match')) > 0
      THEN json_extract(payload, '$.scan_match')
    ELSE NULL
  END,
  'attempt',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM jobs
WHERE kind = 'preparation_post'
  AND state <> 'done'
  AND result_ref IS NULL
  AND length(job_key) > 0
  AND json_valid(payload) = 1
  AND json_extract(payload, '$.attempt_started') = 1
  AND json_type(payload, '$.channel_id') = 'text'
  AND length(json_extract(payload, '$.channel_id')) > 0
  AND json_extract(payload, '$.channel_id') <> '*';

UPDATE jobs
SET payload = json_remove(
  payload,
  '$.marker',
  '$.attempt_started',
  '$.head_before_post',
  '$.scan_after',
  '$.scan_before',
  '$.scan_match',
  '$.pending_message'
)
WHERE kind = 'preparation_post'
  AND json_valid(payload) = 1;
