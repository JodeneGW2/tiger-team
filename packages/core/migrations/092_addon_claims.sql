-- In-raid claims (addon/SYNC.md, "Claims"). The settlement saves the claim log
-- of each award: every entry of the locked claims event with its source
-- (addon, lm_self, lm_proxy, timeout) and the reason when the replay did not
-- count it. Officers check this log after the raid. The old gear plans stay in
-- wishlists, unread.
ALTER TABLE addon_awards ADD COLUMN claims TEXT;
