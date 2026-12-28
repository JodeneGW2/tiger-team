-- A saved spec change must survive a lost reply and later changes of the same character.
-- Each row is the receipt of one tool call. It is saved in the same transaction as the change and its #bot-log line.
CREATE TABLE character_spec_calls (
  request_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  arguments TEXT NOT NULL,
  result TEXT NOT NULL CHECK(json_valid(result)),
  write_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (request_id, call_id)
);
CREATE INDEX character_spec_calls_age ON character_spec_calls(created_at);
