-- The bot as a guild member in normal chat (docs/chat-presence.md). One row for each message that the bot
-- looked at without a mention. `acted` is 1 when it added a reaction or a GIF. The rows hold no message text.
CREATE TABLE chat_presence (
  message_id  TEXT PRIMARY KEY,
  channel_id  TEXT NOT NULL,
  looked_at   TEXT NOT NULL,
  acted       INTEGER NOT NULL DEFAULT 0 CHECK (acted IN (0, 1))
);

CREATE INDEX chat_presence_channel ON chat_presence (channel_id, looked_at);

CREATE INDEX chat_presence_looked ON chat_presence (looked_at);
