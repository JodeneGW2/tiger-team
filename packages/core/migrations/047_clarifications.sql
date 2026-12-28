-- The bounded clarification flow of the Unsure route (design brief
-- 2026-10-09-clef-routes-clarification). A clarification asks one question
-- about one request. Its choices are server-issued: the meaning of a button is
-- fixed here when the question is posted, and a click can only answer it.
CREATE TABLE clarifications (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('family', 'value', 'prohibition', 'mixed', 'intent', 'confirm')),
  question TEXT NOT NULL,
  original_text TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'awaiting_value', 'complete', 'expired')),
  chosen_id TEXT,
  value TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  answered_at TEXT
);
-- One clarification per request, over every state. A retry is a new request.
CREATE UNIQUE INDEX clarification_request ON clarifications(request_id);

CREATE TABLE clarification_choices (
  id TEXT PRIMARY KEY,
  clarification_id TEXT NOT NULL REFERENCES clarifications(id),
  position INTEGER NOT NULL,
  label TEXT NOT NULL,
  meaning TEXT NOT NULL
);
