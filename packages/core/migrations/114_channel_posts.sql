-- Channel posts. A member asks the bot to post a message in a guild channel.
-- The bot writes the text, saves it here as a draft, and shows the member a
-- preview with Post, Edit and Discard buttons. Nothing reaches the target
-- channel until the member (or an officer) presses Post.
--
-- request_id and call_id are the agent run and the tool call, so a repeated
-- call finds its own draft. ping_everyone is 1 only when an officer asked for
-- an @everyone ping. The row is also the audit record: who asked, who decided,
-- where it went and when. Status moves draft -> posted or draft -> discarded,
-- each with a guard on the old status, so a second press changes nothing.
CREATE TABLE channel_posts (
  id                 INTEGER PRIMARY KEY,
  request_id         TEXT NOT NULL,
  call_id            TEXT NOT NULL,
  requester_id       TEXT NOT NULL,
  target_channel_id  TEXT NOT NULL,
  content            TEXT NOT NULL,
  ping_everyone      INTEGER NOT NULL DEFAULT 0 CHECK (ping_everyone IN (0, 1)),
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'discarded')),
  preview_channel_id TEXT NOT NULL,
  preview_message_id TEXT,
  posted_message_id  TEXT,
  decided_by         TEXT,
  created_at         TEXT NOT NULL,
  decided_at         TEXT,
  UNIQUE (request_id, call_id)
);

CREATE INDEX idx_channel_posts_requester ON channel_posts(requester_id, status, decided_at);
