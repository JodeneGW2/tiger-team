import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

const TALDRAMIR_SLUG = "taldramir";

const LEGENDARY_GATE_SQL = `
  taldramir_chain AS (SELECT id, name FROM qm_chains WHERE slug = '${TALDRAMIR_SLUG}'),
  taldramir_version AS (
    SELECT v.version, v.active, v.classes, v.roles, v.effective_at
    FROM qm_chain_versions v
    JOIN taldramir_chain c ON c.id = v.chain_id
    WHERE julianday(v.effective_at) <= julianday(?1)
    ORDER BY v.version DESC LIMIT 1
  ),
  taldramir_gate AS (
    SELECT CASE
      WHEN NOT EXISTS (SELECT 1 FROM qm_seasons WHERE status = 'open') THEN NULL
      WHEN (SELECT active FROM taldramir_version) = 1 THEN json_array(
        (SELECT version FROM taldramir_version),
        (SELECT opening_order FROM qm_seasons WHERE status = 'open'),
        1,
        (SELECT a.at FROM qm_chain_activation a JOIN taldramir_chain c ON c.id = a.chain_id
           WHERE julianday(a.at) <= julianday(?1)),
        (SELECT COALESCE(MAX(e.id), 0) || ':' || COUNT(*) FROM qm_chain_events e
           JOIN taldramir_chain c ON c.id = e.chain_id
           WHERE e.kind IN ('opt_in', 'leave', 'holder', 'holder_void', 'confirm_void')
             AND (e.raid_id IS NULL OR EXISTS (SELECT 1 FROM raids er WHERE er.id = e.raid_id AND er.held_until IS NULL))),
        (SELECT json_group_array(json_array(id, fact_id, active))
           FROM (SELECT fs.id, fs.fact_id, fs.active FROM qm_chain_fact_states fs
                   JOIN qm_chain_events e ON e.id = fs.fact_id
                   JOIN taldramir_chain c ON c.id = e.chain_id
                   ORDER BY fs.id)),
        (SELECT json_group_array(json_array(copy_key, winner))
           FROM (SELECT cp.copy_key, json_extract(cp.decision, '$.winner') AS winner
                   FROM qm_chain_copies cp
                   JOIN taldramir_chain c ON c.id = cp.chain_id
                   JOIN raids cr ON cr.id = cp.raid_id
                   WHERE cr.held_until IS NULL AND cp.decision IS NOT NULL
                     AND json_extract(cp.decision, '$.unresolved') = 1
                   ORDER BY cp.copy_key)),
        (SELECT COALESCE(MAX(p.seq), 0) || ':' || COUNT(*) FROM qm_legendary_positions p
           JOIN qm_seasons os ON os.id = p.season_id WHERE os.status = 'open')
      )
      WHEN (SELECT version FROM taldramir_version) IS NOT NULL THEN json_array(
        (SELECT version FROM taldramir_version), 0
      )
      ELSE NULL
    END AS value
  )
`;

const READ_SIGNATURE_SQL = `
      WITH ${LEGENDARY_GATE_SQL}
      SELECT CASE WHEN s.id IS NOT NULL THEN json_array(
        s.id, s.name, s.ledger_revision, s.opening_order, r.revision,
        (SELECT json_group_array(json_array(id, display_name, joined_at, rank, left_at, julianday(joined_at) <= julianday(?1)))
           FROM (SELECT id, display_name, joined_at, rank, left_at FROM members ORDER BY id)),
        (SELECT json_group_array(json_array(member_id, first_name, last_name, class, role))
           FROM (SELECT member_id, first_name, last_name, class, role FROM characters WHERE is_main = 1 AND archived_at IS NULL ORDER BY id)),
        (SELECT json_group_array(json_array(id, starts_at, ends_at, status, held_until, title, instance, julianday(ends_at) <= julianday(?1)))
           FROM (SELECT id, starts_at, ends_at, status, held_until, title, instance FROM raids WHERE is_optional = 0 ORDER BY id)),
        (SELECT name FROM taldramir_chain),
        (SELECT json_array(classes, roles, effective_at) FROM taldramir_version),
        (SELECT value FROM taldramir_gate)
      ) END AS signature,
      (SELECT value FROM taldramir_gate) AS legendary_gate
      FROM loot_board_revision AS r
      LEFT JOIN qm_seasons AS s ON s.status = 'open'
      WHERE r.id = 1
    `;

const WRITE_STATE_SQL = `
    INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'maintenance')
    ON CONFLICT(key) DO UPDATE SET value = CASE
      WHEN NOT json_valid(settings.value) THEN excluded.value
      WHEN json_extract(settings.value, '$.write_token') IS NOT json_extract(excluded.value, '$.write_token')
      THEN json_set(excluded.value, '$.signature', NULL, '$.write_token', json_extract(settings.value, '$.write_token'))
      ELSE excluded.value END,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by
  `;

const READ_RUN_OWNER_SQL = "SELECT json_extract(value, '$.run') AS run FROM settings WHERE key = ?";

const READ_CRON_GATE_SQL = `
    WITH ${LEGENDARY_GATE_SQL}
    SELECT
      (SELECT julianday(starts_at)
         FROM raids
         WHERE is_optional = 0 AND status <> 'cancelled'
           AND starts_at <= strftime('%Y-%m-%dT%H:%M:%SZ', ?1)
           AND julianday(starts_at) <= julianday(?1)
           AND julianday(ends_at, '+12 hours') >= julianday(?1)
         ORDER BY starts_at DESC LIMIT 1) AS raid_start,
      (SELECT value FROM taldramir_gate) AS legendary_gate
  `;

const MARK_PENDING_SQL = `UPDATE settings SET value = json_set(value, '$.pending', 1)
      WHERE key = ? AND json_extract(value, '$.until') > ?`;

const RELEASE_REFRESH_SQL = `DELETE FROM settings WHERE key = ? AND json_extract(value, '$.run') = ?
    AND json_extract(value, '$.pending') IS NULL`;

const INVALIDATE_SIGNATURE_SQL = `UPDATE settings SET value = json_set(value, '$.signature', NULL, '$.write_token', ?1)
      WHERE key = ?2 AND json_valid(value)
        AND (?3 IS NULL OR json_extract(value, '$.signature') IS NOT ?3 OR json_extract(value, '$.channel_id') IS NOT ?4)`;

const CLEAR_PENDING_SQL = `UPDATE settings SET value = json_remove(value, '$.pending')
        WHERE key = ? AND json_extract(value, '$.run') = ?`;

export interface RawBoardSignature {
  readonly signature: string | null;
  readonly legendary_gate: string | null;
}

export interface RawCronGate {
  readonly raid_start: number | null;
  readonly legendary_gate: string | null;
}

export interface InvalidateBoardSignatureInput {
  readonly key: string;
  readonly writeToken: string;
  readonly signature: string | null;
  readonly channel: string;
}

export interface LootBoardService {
  readonly readSignature: (now: string) => Effect.Effect<RawBoardSignature | null, D1Failed>;
  readonly writeState: (key: string, valueJson: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly readRunOwner: (key: string) => Effect.Effect<string | null, D1Failed>;
  readonly readCronGate: (now: string) => Effect.Effect<RawCronGate | null, D1Failed>;
  readonly markRefreshPending: (key: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly releaseRefresh: (key: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly invalidateSignature: (input: InvalidateBoardSignatureInput) => Effect.Effect<void, D1Failed>;
  readonly clearRefreshPending: (key: string, now: string) => Effect.Effect<boolean, D1Failed>;
}

export class LootBoardStore extends Context.Service<LootBoardStore, LootBoardService>()("tiger/bot/LootBoardStore") {
  static layer(db: D1Database): Layer.Layer<LootBoardStore> {
    return Layer.succeed(LootBoardStore, LootBoardStore.of({
      readSignature: now => tryD1("loot-board.readSignature", () =>
        db.prepare(READ_SIGNATURE_SQL).bind(now).first<RawBoardSignature>()),

      writeState: (key, valueJson, now) => Effect.asVoid(tryD1("loot-board.writeState", () =>
        db.prepare(WRITE_STATE_SQL).bind(key, valueJson, now).run())),

      readRunOwner: key => tryD1("loot-board.readRunOwner", async () =>
        (await db.prepare(READ_RUN_OWNER_SQL).bind(key).first<{ readonly run: string | null }>())?.run ?? null),

      readCronGate: now => tryD1("loot-board.readCronGate", () =>
        db.prepare(READ_CRON_GATE_SQL).bind(now).first<RawCronGate>()),

      markRefreshPending: (key, now) => tryD1("loot-board.markRefreshPending", async () =>
        (await db.prepare(MARK_PENDING_SQL).bind(key, now).run()).meta.changes > 0),

      releaseRefresh: (key, now) => tryD1("loot-board.releaseRefresh", async () =>
        (await db.prepare(RELEASE_REFRESH_SQL).bind(key, now).run()).meta.changes > 0),

      invalidateSignature: input => Effect.asVoid(tryD1("loot-board.invalidateSignature", () =>
        db.prepare(INVALIDATE_SIGNATURE_SQL).bind(input.writeToken, input.key, input.signature, input.channel).run())),

      clearRefreshPending: (key, now) => tryD1("loot-board.clearRefreshPending", async () =>
        (await db.prepare(CLEAR_PENDING_SQL).bind(key, now).run()).meta.changes > 0),
    }));
  }
}
