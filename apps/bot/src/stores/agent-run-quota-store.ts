import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface PrivateWordsRow {
  readonly call_id: string;
  readonly words: string;
}

export interface CachedRunReadRow {
  readonly body: string | null;
  readonly read_at: number | null;
  readonly seq: number;
}

export interface SaveCachedRunReadInput {
  readonly run: string;
  readonly key: string;
  readonly body: string;
  readonly at: number;
  readonly expireBefore: number;
  readonly expectedSeq: number;
}

async function runBatch(db: D1Database, statements: readonly D1PreparedStatement[]): Promise<void> {
  if (db.batch) await db.batch(statements);
  else for (const statement of statements) await statement.run();
}

export interface AgentRunQuotaService {
  readonly searchSlot: (requestId: string, callId: string) => Effect.Effect<number, D1Failed>;
  readonly insertPrivateWords: (requestId: string, callId: string, words: string) => Effect.Effect<void, D1Failed>;
  readonly listPrivateWords: (requestId: string) => Effect.Effect<readonly PrivateWordsRow[], D1Failed>;
  readonly listPeopleNames: () => Effect.Effect<readonly string[], D1Failed>;
  readonly forgetRunReads: (run: string, markedJson: string, keysJson: string | null, nowMs: number) => Effect.Effect<void, D1Failed>;
  readonly readCachedRunRead: (run: string, key: string) => Effect.Effect<CachedRunReadRow | null, D1Failed>;
  readonly saveCachedRunRead: (input: SaveCachedRunReadInput) => Effect.Effect<void, D1Failed>;
}

export class AgentRunQuotaStore extends Context.Service<AgentRunQuotaStore, AgentRunQuotaService>()("tiger/bot/AgentRunQuotaStore") {
  static layer(db: D1Database): Layer.Layer<AgentRunQuotaStore> {
    return Layer.succeed(AgentRunQuotaStore, AgentRunQuotaStore.of({
      searchSlot: (requestId, callId) => tryD1("agent-run-quota.searchSlot", async () => {
        await db.prepare(`INSERT INTO agent_run_words (request_id, call_id, kind, words)
    SELECT ?1, ?2, 'search', ?3
    WHERE NOT EXISTS (SELECT 1 FROM agent_run_words WHERE request_id = ?1 AND kind = 'search'
        AND COALESCE(NULLIF(words, ''), call_id) = ?3)`)
          .bind(requestId, `search:${crypto.randomUUID()}`, callId).run();

        const rows = await db.prepare(`SELECT COALESCE(NULLIF(words, ''), call_id) AS id FROM agent_run_words
    WHERE request_id = ? AND kind = 'search' ORDER BY rowid`).bind(requestId).all<{ readonly id: string }>();

        return rows.results.findIndex(row => row.id === callId) + 1;
      }),

      insertPrivateWords: (requestId, callId, words) => Effect.asVoid(tryD1("agent-run-quota.insertPrivateWords", () =>
        db.prepare("INSERT OR IGNORE INTO agent_run_words (request_id, call_id, kind, words) VALUES (?, ?, 'private', ?)")
          .bind(requestId, callId, words).run())),

      listPrivateWords: requestId => tryD1("agent-run-quota.listPrivateWords", async () =>
        (await db.prepare("SELECT call_id, words FROM agent_run_words WHERE request_id = ? AND kind = 'private'")
          .bind(requestId).all<PrivateWordsRow>()).results),

      listPeopleNames: () => tryD1("agent-run-quota.listPeopleNames", async () =>
        (await db.prepare(`SELECT display_name AS name FROM members
          UNION SELECT first_name || ' ' || last_name FROM characters
          UNION SELECT name FROM addon_seen_characters
          UNION SELECT discord_username FROM applications
          UNION SELECT json_extract(answers, '$.character') FROM applications WHERE CASE WHEN json_valid(answers) THEN json_type(answers, '$.character') = 'text' ELSE 0 END`)
          .all<{ readonly name: string }>()).results.map(row => row.name)),

      forgetRunReads: (run, markedJson, keysJson, nowMs) => tryD1("agent-run-quota.forgetRunReads", async () => {
        const mark = db.prepare("INSERT OR REPLACE INTO agent_run_marks (request_id, key, marked_seq, marked_at) SELECT ?, value, (SELECT COALESCE(MAX(marked_seq), 0) + 1 FROM agent_run_marks WHERE request_id = ?), ? FROM json_each(?)")
          .bind(run, run, nowMs, markedJson);

        const drop = keysJson === null
          ? db.prepare("DELETE FROM agent_run_reads WHERE request_id = ? AND key != 'me'").bind(run)
          : db.prepare("DELETE FROM agent_run_reads WHERE request_id = ? AND key IN (SELECT value FROM json_each(?))").bind(run, keysJson);

        await runBatch(db, [mark, drop]);
      }),

      readCachedRunRead: (run, key) => tryD1("agent-run-quota.readCachedRunRead", () =>
        db.prepare(`SELECT r.body, r.read_at, marks.seq
      FROM (SELECT COALESCE(MAX(marked_seq), 0) AS seq FROM agent_run_marks WHERE request_id = ?) marks
      LEFT JOIN agent_run_reads r ON r.request_id = ? AND r.key = ?`).bind(run, run, key).first<CachedRunReadRow>()),

      saveCachedRunRead: input => tryD1("agent-run-quota.saveCachedRunRead", () =>
        runBatch(db, [
          db.prepare("DELETE FROM agent_run_reads WHERE read_at < ?").bind(input.expireBefore),
          db.prepare("DELETE FROM agent_run_marks WHERE marked_at < ?").bind(input.expireBefore),
          db.prepare("INSERT OR REPLACE INTO agent_run_reads (request_id, key, body, read_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM agent_run_marks WHERE request_id = ? AND key IN (?, '*') AND marked_seq > ?)")
            .bind(input.run, input.key, input.body, input.at, input.run, input.key, input.expectedSeq),
        ])),
    }));
  }
}
