CREATE TABLE qm_assignment_cutover_guard (
  ready INTEGER NOT NULL CONSTRAINT finish_legacy_assignments_before_cutover CHECK (ready = 1)
);

INSERT INTO qm_assignment_cutover_guard (ready)
SELECT CASE WHEN EXISTS (SELECT 1 FROM qm_assignments WHERE revoked_at IS NULL)
  OR EXISTS (
    SELECT 1 FROM raid_loot_snapshots s
    JOIN raids r ON r.id = s.raid_id
    LEFT JOIN addon_raid_settlements a ON a.raid_id = r.id
    WHERE r.status <> 'cancelled' AND json_array_length(s.payload, '$.assignments') > 0
      AND (a.state = 'collecting' OR julianday(r.ends_at, '+6 hours') > julianday('now'))
  ) THEN 0 ELSE 1 END;

DROP TABLE qm_assignment_cutover_guard;

CREATE TRIGGER qm_assignment_insert BEFORE INSERT ON qm_assignments
BEGIN SELECT RAISE(ABORT, 'Legendary assignments are read-only'); END;
CREATE TRIGGER qm_assignment_update BEFORE UPDATE ON qm_assignments
BEGIN SELECT RAISE(ABORT, 'Legendary assignments are read-only'); END;
CREATE TRIGGER qm_assignment_delete BEFORE DELETE ON qm_assignments
BEGIN SELECT RAISE(ABORT, 'Legendary assignments are read-only'); END;
