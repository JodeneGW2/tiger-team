-- The Discord reads that one agent run shares between its tool calls (docs/bot-agent-loop.md, "Discord reads of a run"). Each tool call is a
-- separate HTTP request, so the guild's channels, roles, the bot's identity and the members that a check read are kept here, for this run only.
-- `key` is channels, roles, guild, me or member:<id>. `body` is the Discord answer. `read_at` is epoch milliseconds. A Discord write of the run
-- deletes the rows that it can change and marks their keys in `agent_run_marks` (key `*` marks all of them), so a read that started before the
-- write does not keep an answer that can be older than the write. `marked_seq` counts the marks of a run; `marked_at` is epoch milliseconds. A row
-- older than an hour is deleted when a new row is saved.
CREATE TABLE agent_run_reads (
  request_id TEXT NOT NULL,
  key        TEXT NOT NULL,
  body       TEXT NOT NULL,
  read_at    INTEGER NOT NULL,
  PRIMARY KEY (request_id, key)
);
CREATE INDEX agent_run_reads_age ON agent_run_reads(read_at);
CREATE TABLE agent_run_marks (
  request_id TEXT NOT NULL,
  key        TEXT NOT NULL,
  marked_seq INTEGER NOT NULL,
  marked_at  INTEGER NOT NULL,
  PRIMARY KEY (request_id, key)
);
CREATE INDEX agent_run_marks_age ON agent_run_marks(marked_at);
