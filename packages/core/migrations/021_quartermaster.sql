-- Quartermaster loot policy v0.4: seasons, the three ledgers, the prized
-- list, and each drop with its claims. Credit is an exact fraction stored as
-- decimal integer text, so no balance is ever rounded.

CREATE TABLE qm_seasons (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  status      TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  -- The published value the first turn order was drawn from.
  seed        TEXT NOT NULL,
  started_by  TEXT NOT NULL REFERENCES members(id),
  started_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_qm_seasons_open ON qm_seasons(status) WHERE status = 'open';

CREATE TABLE qm_accounts (
  season_id   INTEGER NOT NULL REFERENCES qm_seasons(id),
  ledger      TEXT NOT NULL CHECK (ledger IN ('ordinary', 'prized', 'offspec')),
  member_id   TEXT NOT NULL REFERENCES members(id),
  credit_num  TEXT NOT NULL DEFAULT '0',
  credit_den  TEXT NOT NULL DEFAULT '1',
  turn        INTEGER NOT NULL,
  PRIMARY KEY (season_id, ledger, member_id),
  UNIQUE (season_id, ledger, turn)
);

CREATE TABLE qm_prized_items (
  item_name   TEXT PRIMARY KEY COLLATE NOCASE,
  added_by    TEXT NOT NULL REFERENCES members(id),
  added_at    TEXT NOT NULL
);

CREATE TABLE qm_drops (
  id              INTEGER PRIMARY KEY,
  season_id       INTEGER NOT NULL REFERENCES qm_seasons(id),
  raid_id         INTEGER NOT NULL REFERENCES raids(id),
  boss            TEXT NOT NULL,
  item_name       TEXT NOT NULL,
  prized          INTEGER NOT NULL CHECK (prized IN (0, 1)),
  state           TEXT NOT NULL CHECK (state IN ('open', 'closed', 'delivered', 'unallocated', 'cancelled')),
  -- "channel_id:message_id" of the claim card.
  card_ref        TEXT,
  opened_by       TEXT NOT NULL REFERENCES members(id),
  opened_at       TEXT NOT NULL,
  closed_at       TEXT,
  -- The proposed result, with every claim, reason, and before/after record.
  result          TEXT,
  winner_id       TEXT REFERENCES members(id),
  delivered_by    TEXT REFERENCES members(id),
  delivered_at    TEXT
);
CREATE INDEX idx_qm_drops_raid ON qm_drops(raid_id, boss, state);
CREATE INDEX idx_qm_drops_item ON qm_drops(item_name COLLATE NOCASE, state);

CREATE TABLE qm_claims (
  drop_id     INTEGER NOT NULL REFERENCES qm_drops(id),
  member_id   TEXT NOT NULL REFERENCES members(id),
  claim       TEXT NOT NULL CHECK (claim IN ('main', 'offspec', 'pass')),
  claimed_at  TEXT NOT NULL,
  PRIMARY KEY (drop_id, member_id)
);
