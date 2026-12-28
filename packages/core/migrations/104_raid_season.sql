-- A raid keeps the loot season that was open when it was planned (loot rule 19).
-- A season change moves only the raids that have not started yet. A season does
-- not close while a started raid of it can still upload awards.
ALTER TABLE raids ADD COLUMN season_id INTEGER REFERENCES qm_seasons(id);

-- Old raids: the latest season that had started at the raid start, or the first season.
UPDATE raids SET season_id = COALESCE(
  (SELECT id FROM qm_seasons s WHERE s.started_at <= raids.starts_at ORDER BY s.started_at DESC, s.id DESC LIMIT 1),
  (SELECT MIN(id) FROM qm_seasons));
