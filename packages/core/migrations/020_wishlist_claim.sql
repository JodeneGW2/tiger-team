-- A wishlist no longer ranks items. Quartermaster decides loot by claim
-- group, prized status, credit, and turns, so a self-ranked priority could
-- not change who wins. Each item now records the group it will be claimed
-- in: main spec or offspec.
DROP INDEX idx_wishlists_member;
ALTER TABLE wishlists DROP COLUMN priority;
ALTER TABLE wishlists ADD COLUMN claim TEXT NOT NULL DEFAULT 'main' CHECK (claim IN ('main', 'offspec'));
CREATE INDEX idx_wishlists_member ON wishlists(member_id, claim, item_name);
