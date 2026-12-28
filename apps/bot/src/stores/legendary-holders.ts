import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";

export function duplicateHolderStatements(db: D1Database, now: string): [D1PreparedStatement, D1PreparedStatement] {
  const copies = `SELECT DISTINCT older.chain_id, older.member_id, older.copy_key AS first_copy, newer.copy_key AS second_copy,
      COALESCE(min(older.raid_id, newer.raid_id), older.raid_id, newer.raid_id) AS raid_id
    FROM qm_chain_active_holders older JOIN qm_chain_active_holders newer
      ON older.chain_id = newer.chain_id AND older.member_id = newer.member_id AND older.copy_key < newer.copy_key`;

  const duplicates = `SELECT json_array('duplicate_holder', chain_id, member_id, first_copy, second_copy) AS incident_key,
      raid_id, second_copy, member_id FROM (${copies})`;

  return [
    db.prepare(`INSERT INTO qm_chain_incidents (incident_key, raid_id, copy_key, kind, evidence, projected)
      SELECT incident_key, min(raid_id), second_copy, 'duplicate_holder', member_id, 1 FROM (${duplicates})
      GROUP BY incident_key ON CONFLICT (incident_key) DO UPDATE SET superseded_at = NULL WHERE superseded_at IS NOT NULL`),
    db.prepare(`UPDATE qm_chain_incidents SET superseded_at = ? WHERE kind = 'duplicate_holder' AND superseded_at IS NULL
      AND incident_key NOT IN (SELECT incident_key FROM (${duplicates}))`).bind(now),
  ];
}
