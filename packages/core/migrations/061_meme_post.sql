-- One row for each local day in which the bot tries the daily WoW meme post. The bot claims the row
-- before it searches or posts, so overlapping or retried cron runs never post twice. 'retry' is a day
-- whose search found no acceptable GIF; 'missed' is a day whose window passed with no try.
-- provider and link are the GIF that the bot posted that day; they feed the 60-day repeat filter.
CREATE TABLE meme_post_ledger (
  day        TEXT PRIMARY KEY,
  outcome    TEXT NOT NULL DEFAULT 'claimed' CHECK (outcome IN ('claimed', 'retry', 'posted', 'skipped', 'missed')),
  attempts   INTEGER NOT NULL DEFAULT 1,
  provider   TEXT CHECK (provider IN ('giphy', 'klipy')),
  link       TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX meme_post_ledger_link ON meme_post_ledger(provider, link, day);
