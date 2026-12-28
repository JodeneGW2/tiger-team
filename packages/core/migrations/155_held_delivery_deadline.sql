-- A later award in the same slot cannot extend the delivery window of a held Legendary.
-- The deadline is in Unix seconds. Older holds use their matching award when available.
ALTER TABLE addon_awards ADD COLUMN delivery_due_at INTEGER;
