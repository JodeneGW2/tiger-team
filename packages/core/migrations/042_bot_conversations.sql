-- Save generated replies before delivery, and keep each follow-up round.
ALTER TABLE bot_requests ADD COLUMN conversation_text TEXT;
ALTER TABLE bot_requests ADD COLUMN followup_round INTEGER NOT NULL DEFAULT 0 CHECK (followup_round BETWEEN 0 AND 2);
CREATE INDEX bot_request_reply ON bot_requests(reply_id);

-- Count reported AI tokens by feature and UTC day. No prompt data is stored here.
CREATE TABLE ai_daily_usage (
  day TEXT NOT NULL,
  feature TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, feature)
);
