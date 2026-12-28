-- Durable attempt records and standalone receipts for shared postOnce delivery.
-- Separating attempts from receipts lets retries distinguish a new intent from
-- an uncertain send, resume bounded forward pagination, and refuse a second
-- send when history is incomplete, ambiguous, or unreadable.
-- `origin = 'legacy'` marks pre-169 rows that could have posted without a saved
-- receipt; `channel_id = '*'` is reserved for legacy rows whose target channel
-- is not stored on the source table.
CREATE TABLE post_once_attempts (
  job_key          TEXT NOT NULL,
  channel_id       TEXT NOT NULL,
  head_before_post TEXT,
  scan_after       TEXT,
  scan_match_id    TEXT,
  origin           TEXT NOT NULL DEFAULT 'attempt' CHECK (origin IN ('attempt', 'legacy')),
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (job_key, channel_id),
  CHECK (length(job_key) > 0 AND length(channel_id) > 0),
  CHECK (origin = 'legacy' OR channel_id <> '*'),
  CHECK (head_before_post IS NULL OR length(head_before_post) > 0),
  CHECK (scan_after IS NULL OR length(scan_after) > 0),
  CHECK (scan_match_id IS NULL OR length(scan_match_id) > 0)
);

-- Durable receipts for callers without a dedicated receipt column (for example
-- raid review publish reminders, keyed by raid ID).
CREATE TABLE post_once_receipts (
  job_key    TEXT PRIMARY KEY,
  result_ref TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (length(job_key) > 0 AND length(result_ref) > 0)
);

-- Pre-169 jobs that already ran or entered posting without saving a receipt.
-- Fresh never-claimed jobs (attempts = 0, state created/enqueued) stay unseeded.
-- Gear, live-pull, and raid-review-start jobs track receipts on their own tables below.
INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT job_key, '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM jobs
WHERE result_ref IS NULL
  AND length(job_key) > 0
  AND state IN ('created', 'enqueued', 'running', 'posting', 'failed')
  AND (state = 'posting' OR attempts > 0)
  AND kind NOT IN ('gear_review_delivery', 'gear_deploy_delivery', 'live_pull', 'raid_review_start');

INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT job_key || ':fallback', '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM jobs
WHERE kind = 'raid_command_post'
  AND result_ref IS NULL
  AND length(job_key) > 0
  AND state IN ('created', 'enqueued', 'running', 'posting', 'failed')
  AND (state = 'posting' OR attempts > 0)
  AND json_valid(payload) = 1
  AND json_type(payload, '$.fallback_channel_id') = 'text'
  AND length(json_extract(payload, '$.fallback_channel_id')) > 0;

-- Pre-169 open reminders that were already claimed or attempted without a receipt.
INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'reminder:' || id, channel_id, 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM member_reminders
WHERE status = 'open'
  AND channel_ref IS NULL
  AND dm_ref IS NULL
  AND length(id) > 0
  AND length(channel_id) > 0
  AND (attempts > 0 OR claimed_at IS NOT NULL);

INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'reminder-dm:' || id, '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM member_reminders
WHERE status = 'open'
  AND channel_ref IS NULL
  AND dm_ref IS NULL
  AND length(id) > 0
  AND (attempts >= 3 OR claimed_at IS NOT NULL);

-- Pre-169 gear loot-review deliveries that already resolved a thread without a receipt.
INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT key, '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM gear_deliveries
WHERE kind = 'loot-review'
  AND result_ref IS NULL
  AND thread_ref IS NOT NULL
  AND length(key) > 0
  AND length(thread_ref) > 0
  AND state IN ('pending', 'waiting');

-- Pre-169 patchbot items lack a per-row attempt counter, so unposted rows without a receipt
-- recover rather than guessing from absence.
INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'patchbot:' || id, '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM patchbot_items
WHERE state IN ('pending', 'posted')
  AND result_ref IS NULL
  AND length(id) > 0;

-- Pre-169 forever-news summary parts saved without summary completion or a post receipt.
INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'news-summary:' || d.day || ':' || (CAST(p.key AS INTEGER) + 1), '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM forever_news_days AS d,
     json_each(
       CASE
         WHEN json_valid(d.summary_parts) = 1 AND json_type(d.summary_parts) = 'array'
           THEN d.summary_parts
         ELSE '[]'
       END
     ) AS p
WHERE d.summary_parts IS NOT NULL
  AND d.summary_done_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM forever_news_posts AS fp
    WHERE fp.job_id = 'news-summary:' || d.day || ':' || (CAST(p.key AS INTEGER) + 1)
  );

-- Pre-169 live pull and night summary posts that already rendered text and started sending.
-- The `#*` suffix guards every split part until all parts finish and the caller clears it.
INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'live-pull:' || report_code || ':' || fight || '#*', '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM live_pulls
WHERE state IN ('queued', 'running')
  AND analysis IS NOT NULL
  AND (state = 'running' OR attempts > 0);

INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'live-pull:' || report_code || ':' || fight || '#*', '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM member_live_pulls
WHERE state IN ('queued', 'running')
  AND analysis IS NOT NULL
  AND (state = 'running' OR attempts > 0);

INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'live-night:' || raid_id || '#*', '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM live_pull_nights
WHERE summary_state = 'running'
  AND summary IS NOT NULL;

INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'live-night:member:' || event_id || '#*', '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM member_live_nights
WHERE summary_state = 'running'
  AND summary IS NOT NULL;

-- Pre-169 raid reviews: drafts without discord_message, draft publish reminders (which had
-- no durable receipt prior to 169), and publishes that entered publishing or set final text.
INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'raid-review-draft:' || id, '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM reviews
WHERE kind = 'raid'
  AND status IN ('draft', 'publishing')
  AND draft IS NOT NULL
  AND discord_message IS NULL;

INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'raid-review-reminder:' || subject_id, '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM reviews
WHERE kind = 'raid'
  AND status IN ('draft', 'publishing')
  AND subject_id IS NOT NULL
  AND length(subject_id) > 0;

INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'raid-review:' || id, '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM reviews
WHERE kind = 'raid'
  AND status <> 'published'
  AND publication_message IS NULL
  AND (status = 'publishing' OR final IS NOT NULL);

-- Pre-169 maintenance channel guides that already ran without saving a receipt.
INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'raid-tools-guide', '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM settings WHERE key = 'raid_tools_guide_run')
  AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'raid_tools_guide');

INSERT OR IGNORE INTO post_once_attempts (job_key, channel_id, origin, updated_at)
SELECT 'professions-guide', '*', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM settings WHERE key = 'professions_guide_run')
  AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'professions_guide');

-- Pre-169 changelog cutoff: release IDs live in code rather than D1, so changelog.ts treats
-- releases dated on or before this last pre-169 run as legacy when their receipt is absent.
INSERT OR IGNORE INTO settings (key, value, updated_at, updated_by)
SELECT 'post_once_legacy_cutoff:changelog',
       COALESCE(
         CASE
           WHEN json_valid(value) = 1 AND json_type(value, '$.run') = 'text' AND length(json_extract(value, '$.run')) > 0
             THEN json_extract(value, '$.run')
         END,
         updated_at
       ),
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       'migration-169'
FROM settings
WHERE key = 'bot_changelog_run';
