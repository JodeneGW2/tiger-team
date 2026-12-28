-- A Legendary assignment can be for one crew (onyx or amber). NULL means guild-wide,
-- as every older assignment was. The season opening order is kept as the draw
-- made it, so the GM can print it again after later wins move the turns.
ALTER TABLE qm_assignments ADD COLUMN crew TEXT CHECK (crew IN ('onyx', 'amber'));
ALTER TABLE qm_seasons ADD COLUMN opening_order TEXT;
