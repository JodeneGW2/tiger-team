-- Boss strategies. Raid leads talk about a boss in the #raid-strategies forum.
-- The bot writes one strategy for one raid night and one boss, posts it in that
-- forum post as a draft, and a raid lead decides with Confirm, Edit or Discard.
-- A strategy is live only after Confirm.
--
-- night is the key of a raid night (wednesday or sunday) from the boss_strategy
-- setting. boss is the name as written; boss_key is the same name in lower case
-- with single spaces, so "Kael'thas" and "kael'thas" are one boss.
-- content is the JSON of one strategy (packages/core/src/boss-strategy.ts).
--
-- Only one row can be live for each night and boss. Confirm moves the old live
-- row to replaced and the draft to live in one batch, with a guard on each
-- status, so a second click changes nothing.
CREATE TABLE boss_strategies (
  id          INTEGER PRIMARY KEY,
  night       TEXT NOT NULL,
  boss        TEXT NOT NULL,
  boss_key    TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('draft', 'live', 'replaced', 'discarded')),
  content     TEXT NOT NULL,
  thread_id   TEXT NOT NULL,
  message_id  TEXT,
  drafted_by  TEXT NOT NULL,
  decided_by  TEXT,
  created_at  TEXT NOT NULL,
  decided_at  TEXT
);

CREATE UNIQUE INDEX idx_boss_strategies_live ON boss_strategies(night, boss_key) WHERE status = 'live';

CREATE INDEX idx_boss_strategies_thread ON boss_strategies(thread_id, status);
