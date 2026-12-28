-- One row for each mention request (docs/bot-runner.md). The row pins the owner of the request once:
-- 'hook' is the old path (the mention hook holds the relay request open and does the whole answer),
-- 'runner' is the persistent path (the hook saves the request and this row, then returns).
-- A later change of the flag does not move a request that has a row.
--
-- A 'runner' row is the recoverable start record. The queue message carries the run ID only.
-- `state`: queued (saved, not started), running (a worker holds the lease), done (the final reply is delivered,
-- or the run ended with a fixed reply). A 'hook' row is 'done' from the start; it does not wait for another run.
-- `conversation_key` is the channel and the requester. Runs with the same key run one at a time, oldest message first.
-- `lease_owner` and `lease_until` are the lease of the worker that runs the request. The worker renews the lease while it works.
-- A worker whose lease ended, or was taken, cannot renew it. Another delivery takes a lease only after `lease_until`.
-- `mentioned` is 1 when the message mentions the bot. A reply to an answer without a mention gets no flair.
-- `budget` is the JSON of the model-round, tool-call and elapsed-time budget, pinned at intake.
-- `started_ms` is the first start of the run in epoch milliseconds. The elapsed-time budget counts from it, also after a restart.
-- `progress_id` is the one Discord message of the run. The progress line is posted into it. The final reply replaces its text.
CREATE TABLE bot_runs (
  run_id           TEXT PRIMARY KEY,
  owner            TEXT NOT NULL CHECK (owner IN ('hook', 'runner')),
  conversation_key TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done')),
  mentioned        INTEGER NOT NULL DEFAULT 1 CHECK (mentioned IN (0, 1)),
  budget           TEXT CHECK (budget IS NULL OR json_valid(budget)),
  lease_owner      TEXT,
  lease_until      TEXT,
  started_ms       INTEGER,
  progress_id      TEXT,
  progress_text    TEXT,
  created_at       TEXT NOT NULL,
  finished_at      TEXT
);

CREATE INDEX bot_runs_conversation ON bot_runs(conversation_key, state);
