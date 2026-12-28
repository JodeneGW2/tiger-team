-- One row for each mention that can get flair (a reaction, a GIF, or both). The bot claims the row
-- before it posts, so a retried delivery never posts twice. 'acted' rows set the channel cooldown.
CREATE TABLE flair_ledger (
  message_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  outcome    TEXT NOT NULL DEFAULT 'claimed' CHECK (outcome IN ('claimed', 'skipped', 'acted')),
  created_at TEXT NOT NULL
);

CREATE INDEX flair_ledger_channel ON flair_ledger(channel_id, outcome, created_at);

-- One row for each GIF provider search. The count of the last hour for a provider is capped below the
-- provider's beta limit. The row is written before the search, so a retry cannot search twice.
CREATE TABLE gif_provider_calls (
  message_id TEXT PRIMARY KEY,
  provider   TEXT NOT NULL CHECK (provider IN ('giphy', 'klipy')),
  called_at  TEXT NOT NULL
);

CREATE INDEX gif_provider_calls_window ON gif_provider_calls(provider, called_at);
