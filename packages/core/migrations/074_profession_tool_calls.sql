-- A committed tool result must survive a lost reply and later plan revisions.
-- Save this receipt and its audit trace in the plan transaction.
CREATE TABLE profession_tool_calls (
  request_id TEXT NOT NULL REFERENCES bot_requests(message_id),
  call_id TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  arguments TEXT NOT NULL,
  result TEXT NOT NULL CHECK(json_valid(result)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (request_id, call_id)
);
CREATE INDEX profession_tool_calls_age ON profession_tool_calls(created_at);
