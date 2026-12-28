-- Boss strategy edits from the addon. A raid lead or assistant edits a strategy in the game. The
-- addon writes one `strategy_edit` event (addon/SYNC.md). The bot stores it as evidence in
-- addon_events like every event, and makes a new draft of the strategy. A raid lead confirms the
-- draft in #raid-strategies. Nothing is live until then.
--
-- This table holds what the bot did with each event. A row is written once and never changed.
-- An event without a row is pending: the next sync of the same device tries it again, for 48
-- hours. outcome is 'drafted' (strategy_id is the new draft) or 'refused' (reason says why:
-- not_allowed, not_set_up, bad_night, base_missing, base_mismatch, newer_exists, bad_text or
-- cannot_post). strategy_id is set for 'drafted', and for 'cannot_post' when the draft was saved.
CREATE TABLE addon_strategy_edits (
  event_id     TEXT PRIMARY KEY REFERENCES addon_events(event_id),
  outcome      TEXT NOT NULL CHECK (outcome IN ('drafted', 'refused')),
  reason       TEXT NOT NULL DEFAULT '',
  detail       TEXT NOT NULL DEFAULT '',
  strategy_id  INTEGER REFERENCES boss_strategies(id),
  decided_at   TEXT NOT NULL
);

-- A claim stops two syncs at the same time from posting one draft twice. A sync claims an event
-- before work. A claim older than two minutes is free again, so a stopped sync blocks nothing.
CREATE TABLE addon_strategy_edit_claims (
  event_id    TEXT PRIMARY KEY REFERENCES addon_events(event_id),
  claimed_at  TEXT NOT NULL
);
