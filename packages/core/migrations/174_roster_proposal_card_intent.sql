-- Durable scoped card-delivery intent for website and Activity officer roster saves.
-- Store no signing secret or token here; scheduled recovery signs with FORM_SECRET at build time.
ALTER TABLE raid_roster_proposals ADD COLUMN card_channel_id TEXT
  CHECK (card_channel_id IS NULL OR length(trim(card_channel_id)) > 0);

ALTER TABLE raid_roster_proposals ADD COLUMN card_actor_id TEXT
  REFERENCES members(id);

ALTER TABLE raid_roster_proposals ADD COLUMN card_intent_state TEXT
  CHECK (card_intent_state IS NULL OR card_intent_state IN ('pending', 'queued', 'skipped', 'failed'));

ALTER TABLE raid_roster_proposals ADD COLUMN card_intent_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(card_intent_attempts) = 'integer' AND card_intent_attempts >= 0);

ALTER TABLE raid_roster_proposals ADD COLUMN card_intent_updated_at TEXT
  CHECK (card_intent_updated_at IS NULL OR length(card_intent_updated_at) > 0);

CREATE INDEX idx_raid_roster_proposals_card_intent
  ON raid_roster_proposals(card_intent_updated_at, created_at, id)
  WHERE card_intent_state = 'pending';
