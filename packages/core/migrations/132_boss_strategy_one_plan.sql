-- One plan for each boss. A boss strategy used to belong to one raid night. The guild has one roster
-- that raids both nights, so a plan now holds for every raid. A boss has one live plan.
--
-- The night column stays. CI applies this migration before the new Worker runs, so the old Worker still reads
-- and writes the column for a while. The new Worker writes the fixed value wednesday and does not read it.
-- A later migration can drop the column, after no old Worker runs.
--
-- Where a boss still has two live rows (the other night), the newest stays live and the older one becomes
-- replaced. No row is deleted, and the content of a row is not changed. The old Worker keys its guards on
-- night and boss, and every plan is wednesday now, so those guards still work.
UPDATE boss_strategies SET status = 'replaced'
WHERE status = 'live' AND id < (SELECT MAX(newer.id) FROM boss_strategies AS newer WHERE newer.status = 'live' AND newer.boss_key = boss_strategies.boss_key);

DROP INDEX idx_boss_strategies_live;
CREATE UNIQUE INDEX idx_boss_strategies_live ON boss_strategies(boss_key) WHERE status = 'live';
