ALTER TABLE application_drafts ADD COLUMN loot_policy_agreed_at TEXT;
ALTER TABLE application_drafts ADD COLUMN loot_policy_version TEXT;
ALTER TABLE applications ADD COLUMN loot_policy_agreed_at TEXT;
ALTER TABLE applications ADD COLUMN loot_policy_version TEXT;
