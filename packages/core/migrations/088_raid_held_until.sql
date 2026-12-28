-- A raid that waits for its post time has its raids row from the start. `held_until` is its post time while the first card is not posted,
-- and NULL once the event object holds the receipt of that card. Members read only the rows where it is NULL. Officers read every row.
ALTER TABLE raids ADD COLUMN held_until TEXT;
