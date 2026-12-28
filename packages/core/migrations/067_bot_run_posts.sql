-- The delivery journal of a persistent bot run (docs/bot-runner.md). One row is one Discord message that the run creates:
-- slot 0 is the one message of the run (the progress line, then the final answer), slot 1 and up are the later parts of a long answer.
-- The row is saved before the post is sent. A row without a `message_id` is an uncertain post: the response can be lost after Discord
-- took the write. The next try reads the recent channel messages and adopts the message it finds. It creates a new one only when
-- there is none. It never relies on Discord keeping the nonce.
CREATE TABLE bot_run_posts (
  run_id     TEXT NOT NULL,
  slot       INTEGER NOT NULL CHECK (slot >= 0),
  message_id TEXT,
  started_at TEXT NOT NULL,
  PRIMARY KEY (run_id, slot)
);
