-- Founding Member is a mark that can be held with any rank.
ALTER TABLE members ADD COLUMN founding INTEGER NOT NULL DEFAULT 0 CHECK (founding IN (0, 1));
ALTER TABLE applications ADD COLUMN acceptance_founding INTEGER CHECK (acceptance_founding IS NULL OR acceptance_founding IN (0, 1));
