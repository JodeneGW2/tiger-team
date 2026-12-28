-- Officer-only forum posts in #survey-results (apps/bot/src/survey-forum.ts): one thread for each approved survey, and one Bounty Board thread.
--
-- key is "bounty" or "survey:<survey id>". The row exists to make a post safe to repeat: it holds the thread, a lease so two ticks never
-- write the same thread, and the first step of a create so a lost reply is found again instead of posted twice.
-- The tables hold no survey answers, no voter and no member id. Only post ids and a hash of each page.
CREATE TABLE survey_forum_threads (
  key            TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 60),
  forum_id       TEXT,
  thread_id      TEXT,
  create_started INTEGER NOT NULL DEFAULT 0 CHECK (create_started IN (0, 1)),
  claim_token    TEXT,
  claim_until    TEXT
);

-- One row for each result page (up to 200 pages of 1850 characters). Page 0 is the first post of the thread, so its message id is the thread id.
CREATE TABLE survey_forum_pages (
  key            TEXT NOT NULL REFERENCES survey_forum_threads(key),
  page           INTEGER NOT NULL CHECK (page BETWEEN 0 AND 199),
  message_id     TEXT,
  create_started INTEGER NOT NULL DEFAULT 0 CHECK (create_started IN (0, 1)),
  content_hash   TEXT,
  PRIMARY KEY (key, page)
);
