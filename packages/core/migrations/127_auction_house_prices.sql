-- WoW Forever Auction House prices (US Horde, Normal), read from the Blizzard Community API once an hour.
-- ah_sync_state is one row: the hour already synced, the lease of the running sync, and the last Last-Modified header of each feed.
CREATE TABLE ah_sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_slot INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  ruleset_id INTEGER,
  auction_house_id INTEGER,
  auctions_last_modified TEXT,
  commodities_last_modified TEXT,
  last_synced_at TEXT
);

INSERT OR IGNORE INTO ah_sync_state (id) VALUES (1);

-- The prices now. Copper per unit.
CREATE TABLE ah_item_current (
  item_id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('commodity', 'item')),
  min_price INTEGER NOT NULL,
  median_price INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  listings INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

-- Price history: hourly rows for 14 days, daily rows for 90 days. A row is written when the price changed.
CREATE TABLE ah_item_history (
  item_id INTEGER NOT NULL,
  bucket_at TEXT NOT NULL,
  granularity TEXT NOT NULL CHECK (granularity IN ('hourly', 'daily')),
  min_price INTEGER NOT NULL,
  median_price INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  PRIMARY KEY (item_id, granularity, bucket_at)
);

CREATE INDEX ah_item_history_prune ON ah_item_history (granularity, bucket_at);
