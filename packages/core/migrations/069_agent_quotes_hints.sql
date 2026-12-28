-- The quote book and the run log of the hints and checks (docs/bot-agent-loop.md, "Quote book" and "Hints and output checks").

-- A line of a guild member that another member asked the bot to keep ("can you remember this for me", said as a reply to the line).
-- The line is credited to its author. It is a public line of a channel, not a private fact: the bot shows it again only to a member who
-- can read the channel where it was said. `message_id` is unique, so a repeated call saves nothing twice.
CREATE TABLE guild_quotes (
  id          INTEGER PRIMARY KEY,
  message_id  TEXT NOT NULL UNIQUE,
  channel_id  TEXT NOT NULL,
  author_id   TEXT NOT NULL,
  author_name TEXT NOT NULL,
  text        TEXT NOT NULL,
  said_at     TEXT NOT NULL,
  saved_by    TEXT NOT NULL,
  saved_at    TEXT NOT NULL
);
CREATE INDEX guild_quotes_author ON guild_quotes(author_id, saved_at);

-- One row for each hint or check of a run: what the classifier said and what the bot did with it. No message text.
-- `kind` is `ack` (the classifier for a plain ack), `dedupe` (a paragraph said twice) or `promise` (an action that the bot announced and did not take).
-- `action` is what followed: none, note (text removed) or react (the bot reacted and ran no Sonnet loop).
CREATE TABLE agent_hints (
  request_id TEXT NOT NULL,
  kind       TEXT NOT NULL,
  model      TEXT NOT NULL,
  verdict    TEXT NOT NULL,
  score      REAL,
  action     TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL,
  PRIMARY KEY (request_id, kind)
);
