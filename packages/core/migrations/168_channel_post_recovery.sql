-- SQLite cannot widen a CHECK constraint in place.
-- Rebuild channel_posts to add durable pending and unknown delivery states
-- and bounded forward-scan recovery fields for interrupted or ambiguous posts.
CREATE TABLE channel_posts_new (
  id                 INTEGER PRIMARY KEY,
  request_id         TEXT NOT NULL,
  call_id            TEXT NOT NULL,
  requester_id       TEXT NOT NULL,
  target_channel_id  TEXT NOT NULL,
  content            TEXT NOT NULL,
  ping_everyone      INTEGER NOT NULL DEFAULT 0 CHECK (ping_everyone IN (0, 1)),
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending', 'posted', 'discarded', 'unknown')),
  preview_channel_id TEXT NOT NULL,
  preview_message_id TEXT,
  posted_message_id  TEXT,
  decided_by         TEXT,
  created_at         TEXT NOT NULL,
  decided_at         TEXT,
  attempt            INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  claimed_at         TEXT,
  head_before_post   TEXT,
  scan_after         TEXT,
  scan_match_id      TEXT,
  recovery_attempts  INTEGER NOT NULL DEFAULT 0 CHECK (recovery_attempts >= 0),
  recovery_reason    TEXT,
  UNIQUE (request_id, call_id)
);

INSERT INTO channel_posts_new (
  id, request_id, call_id, requester_id, target_channel_id, content, ping_everyone,
  status, preview_channel_id, preview_message_id, posted_message_id, decided_by,
  created_at, decided_at, recovery_reason
)
SELECT
  id, request_id, call_id, requester_id, target_channel_id, content, ping_everyone,
  CASE WHEN status = 'posted' AND posted_message_id IS NULL THEN 'unknown' ELSE status END,
  preview_channel_id, preview_message_id, posted_message_id, decided_by,
  created_at, decided_at,
  CASE WHEN status = 'posted' AND posted_message_id IS NULL THEN 'missing_receipt' ELSE NULL END
FROM channel_posts;

DROP TABLE channel_posts;

ALTER TABLE channel_posts_new RENAME TO channel_posts;

CREATE INDEX idx_channel_posts_requester ON channel_posts(requester_id, status, decided_at);

CREATE INDEX idx_channel_posts_pending
  ON channel_posts(status, claimed_at)
  WHERE status = 'pending';

CREATE INDEX idx_channel_posts_posted_message
  ON channel_posts(posted_message_id)
  WHERE posted_message_id IS NOT NULL;

INSERT OR IGNORE INTO bot_log_events (key, line, created_at)
SELECT 'channel-post-unknown:' || id,
       '• Channel post ' || id || ' for <#' || target_channel_id || '> needs review. No message receipt was saved.',
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM channel_posts
WHERE status = 'unknown' AND recovery_reason = 'missing_receipt';
