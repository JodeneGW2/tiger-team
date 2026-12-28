-- Keep the officer's choices with the decision. Old decisions keep their prior rules.
ALTER TABLE applications ADD COLUMN acceptance_rank TEXT
  CHECK (acceptance_rank IS NULL OR acceptance_rank IN ('trial', 'member', 'officer'));
ALTER TABLE applications ADD COLUMN acceptance_duty TEXT
  CHECK (acceptance_duty IS NULL OR acceptance_duty IN
    ('raid_lead', 'tank_lead', 'healing_lead', 'recruitment', 'loot', 'logistics', 'builder'));
