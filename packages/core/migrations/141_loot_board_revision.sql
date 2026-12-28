-- The board uses this revision for changes that need a scan to find.
-- The open season and its ledger revision are available on qm_seasons.
CREATE TABLE loot_board_revision (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 0
);
INSERT INTO loot_board_revision (id) VALUES (1);

CREATE TRIGGER loot_board_qm_drops_insert AFTER INSERT ON qm_drops
WHEN (NEW.state = 'delivered')
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_qm_drops_update AFTER UPDATE OF id, season_id, raid_id, state, boss, item_id, item_name, opened_at, result, winner_id ON qm_drops
WHEN (OLD.state = 'delivered') OR (NEW.state = 'delivered')
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_qm_drops_delete AFTER DELETE ON qm_drops
WHEN (OLD.state = 'delivered')
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_addon_awards_insert AFTER INSERT ON addon_awards
WHEN (NEW.kind = 'assigned' AND NEW.drop_id IS NOT NULL)
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_addon_awards_update AFTER UPDATE OF drop_id, kind ON addon_awards
WHEN (OLD.kind = 'assigned' AND OLD.drop_id IS NOT NULL) OR (NEW.kind = 'assigned' AND NEW.drop_id IS NOT NULL)
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_addon_awards_delete AFTER DELETE ON addon_awards
WHEN (OLD.kind = 'assigned' AND OLD.drop_id IS NOT NULL)
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_qm_items_insert AFTER INSERT ON qm_items
WHEN (NEW.item_id IS NOT NULL OR NEW.status = 'prized')
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_qm_items_update AFTER UPDATE OF item_id, quality, status ON qm_items
WHEN (OLD.item_id IS NOT NULL OR OLD.status = 'prized') OR (NEW.item_id IS NOT NULL OR NEW.status = 'prized')
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_qm_items_delete AFTER DELETE ON qm_items
WHEN (OLD.item_id IS NOT NULL OR OLD.status = 'prized')
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_attendance_insert AFTER INSERT ON attendance
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_attendance_update AFTER UPDATE OF raid_id, member_id, status, minutes, spans ON attendance
WHEN OLD.raid_id IS NOT NEW.raid_id
  OR OLD.member_id IS NOT NEW.member_id
  OR OLD.status IS NOT NEW.status
  OR OLD.minutes IS NOT NEW.minutes
  OR OLD.spans IS NOT NEW.spans
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_attendance_delete AFTER DELETE ON attendance
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_raid_bench_marks_insert AFTER INSERT ON raid_bench_marks
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_raid_bench_marks_update AFTER UPDATE OF raid_id, member_id, from_minute, to_minute ON raid_bench_marks
WHEN OLD.raid_id IS NOT NEW.raid_id
  OR OLD.member_id IS NOT NEW.member_id
  OR OLD.from_minute IS NOT NEW.from_minute
  OR OLD.to_minute IS NOT NEW.to_minute
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_raid_bench_marks_delete AFTER DELETE ON raid_bench_marks
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;
