import type { DatabaseSync } from "node:sqlite";
import type { CorpusCase } from "../../corpus/schema.ts";

type JournalCheck = Extract<CorpusCase["expect"]["state"][number], { kind: "journal" }>;

export function hasJournalEntry(database: DatabaseSync, state: JournalCheck): boolean {
  return database.prepare(`
    SELECT 1 FROM discord_admin_effects e JOIN discord_admin_requests r USING (message_id)
    WHERE e.state = ? AND json_extract(r.operation, '$.steps[' || e.step || '].operation.kind') = ?
  `).get(state.state, state.operation) !== undefined;
}
