CREATE TABLE bot_messages (
  message_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('received', 'posted')),
  content TEXT NOT NULL,
  reference_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX bot_messages_thread ON bot_messages(channel_id, created_at);
CREATE TABLE server_snapshots (
  slot TEXT NOT NULL,
  source TEXT NOT NULL,
  facts TEXT NOT NULL CHECK(json_valid(facts)),
  PRIMARY KEY(slot, source)
);
CREATE TABLE planner_rounds (
  request_id TEXT NOT NULL,
  round INTEGER NOT NULL CHECK(round BETWEEN 0 AND 4),
  result TEXT NOT NULL CHECK(json_valid(result)),
  created_at TEXT NOT NULL,
  PRIMARY KEY(request_id, round)
);
CREATE TABLE planner_tool_traces (
  request_id TEXT NOT NULL,
  round INTEGER NOT NULL,
  call_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  arguments TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(request_id, round, call_id)
);
CREATE TABLE ai_glm_calls (id TEXT PRIMARY KEY, called_at INTEGER NOT NULL);
CREATE INDEX ai_glm_calls_time ON ai_glm_calls(called_at);
ALTER TABLE bot_requests ADD COLUMN resolved_by TEXT REFERENCES bot_requests(message_id);
ALTER TABLE bot_requests ADD COLUMN reference_id TEXT;
CREATE TABLE knowledge_sections (id INTEGER PRIMARY KEY, title TEXT NOT NULL, url TEXT NOT NULL, text TEXT NOT NULL);
CREATE VIRTUAL TABLE knowledge_fts USING fts5(title, text, content='knowledge_sections', content_rowid='id');
CREATE TRIGGER knowledge_insert AFTER INSERT ON knowledge_sections BEGIN
  INSERT INTO knowledge_fts(rowid, title, text) VALUES(new.id, new.title, new.text);
END;
CREATE TRIGGER knowledge_delete AFTER DELETE ON knowledge_sections BEGIN
  INSERT INTO knowledge_fts(knowledge_fts, rowid, title, text) VALUES('delete', old.id, old.title, old.text);
END;
-- Each row shares its bot_requests rowid. No trigger: D1 counts trigger writes in meta.changes, and request claims check that count.
CREATE VIRTUAL TABLE past_requests_fts USING fts5(message_id UNINDEXED, request_text, outcome);
INSERT INTO past_requests_fts(rowid, message_id, request_text, outcome)
  SELECT rowid, message_id, request_text, coalesce(result_outcome, state) || ' ' || coalesce(result_reason, reason, '') FROM bot_requests;
CREATE TABLE regression_samples (
  request_id TEXT PRIMARY KEY REFERENCES bot_requests(message_id),
  sample TEXT NOT NULL CHECK(json_valid(sample)),
  added_by TEXT NOT NULL,
  added_at TEXT NOT NULL
);
