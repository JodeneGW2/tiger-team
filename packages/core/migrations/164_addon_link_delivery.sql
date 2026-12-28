-- A chat retry must not replace the code from the first direct message.
-- Slash commands have no chat call key. The existing expiry cleanup covers both.
ALTER TABLE addon_link_codes ADD COLUMN call_key TEXT;
ALTER TABLE addon_link_codes ADD COLUMN dm_sent INTEGER CHECK (dm_sent IN (0, 1));
CREATE UNIQUE INDEX idx_addon_link_call ON addon_link_codes(member_id, call_key);
