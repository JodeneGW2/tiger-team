import { compareText } from "@tiger/core/name-fold";
import { RAID_RANK_SQL } from "./raid-ranks.ts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import { D1Failed, tryD1, tryD1Sync } from "./d1.ts";

const orderSchema = Schema.Struct({
  ordinary: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  prized: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  offspec: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
});

const decodeOrder = Schema.decodeUnknownResult(orderSchema, { errors: "all" });

const POSITION_CONFLICT = "UNIQUE constraint failed: qm_legendary_positions.season_id, qm_legendary_positions.seq";

const SEASON_HAS_AWARDS_SQL = `SELECT (
  EXISTS (SELECT 1 FROM qm_drops WHERE season_id = ?1 AND state IN ('closed', 'delivered'))
  OR EXISTS (SELECT 1 FROM addon_awards a JOIN raids r ON r.id = a.raid_id WHERE r.season_id = ?1 AND a.state IN ('delivered', 'undelivered'))
  OR EXISTS (SELECT 1 FROM qm_chain_copies c JOIN raids r ON r.id = c.raid_id WHERE r.season_id = ?1 AND c.decision IS NOT NULL AND json_extract(c.decision, '$.winner') IS NOT NULL)
  OR EXISTS (SELECT 1 FROM qm_accounts WHERE season_id = ?1 AND credit_num <> '0')
) AS has_awards`;

const BOUNDARY_HISTORY_SQL = `boundary AS (
  SELECT h.member_id, h.id,
    ROW_NUMBER() OVER (PARTITION BY h.member_id ORDER BY julianday(h.at) DESC, h.id DESC) AS latest
  FROM qm_chain_member_history h
  WHERE julianday(h.at) <= julianday(?3)
)`;

export class InvalidLegendaryOrder extends Data.TaggedError("InvalidLegendaryOrder")<{
  readonly kind: "invalid" | "mismatch";
  readonly operation: string;
  readonly reason: string;
  readonly cause?: unknown;
}> {
  override get message(): string {
    return this.reason;
  }
}

class LegendaryPositionsStoreError extends Data.TaggedError("LegendaryPositionsStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export type LegendaryPositionBasis = "founding" | "opening" | "enrolled" | "raid_rank";

export interface LegendaryPositionRow {
  readonly season_id: number;
  readonly member_id: string;
  readonly position: number;
  readonly basis: LegendaryPositionBasis;
  readonly recorded_at: string;
}

interface LatePositionRow {
  readonly season_id: number;
  readonly member_id: string;
  readonly seq: number;
  readonly basis: "enrolled" | "raid_rank";
  readonly recorded_at: string;
}

interface SeasonRecord {
  readonly id: number;
  readonly status: "open" | "closed";
  readonly opening_order: string | null;
  readonly started_at: string;
}

interface PrizedAccountRow {
  readonly member_id: string;
  readonly credit_num: string;
  readonly turn: number;
}

interface LateEnrollee {
  readonly memberId: string;
  readonly joinedAtMs: number;
  readonly basis: "enrolled" | "raid_rank";
}

function compareLateEnrollee(left: LateEnrollee, right: LateEnrollee): number {
  return left.joinedAtMs - right.joinedAtMs || compareText(left.memberId, right.memberId);
}

interface LateCandidate {
  readonly id: string;
  readonly joined_at: string;
}

function selectLateEnrollees(
  seen: ReadonlySet<string>,
  cutoffMs: number,
  enrolled: readonly LateCandidate[],
  raidRank: readonly LateCandidate[],
): readonly LateEnrollee[] {
  const late = new Map<string, LateEnrollee>();

  const recordLate = (row: LateCandidate, basis: LateEnrollee["basis"]) => {
    if (seen.has(row.id) || late.has(row.id)) return;
    const joinedAtMs = Date.parse(row.joined_at);

    if (!Number.isFinite(joinedAtMs) || joinedAtMs > cutoffMs) return;
    late.set(row.id, { memberId: row.id, joinedAtMs, basis });
  };

  for (const row of enrolled) recordLate(row, "enrolled");

  for (const row of raidRank) recordLate(row, "raid_rank");

  return [...late.values()].toSorted(compareLateEnrollee);
}

function failStore(operation: string, reason: string): Effect.Effect<never, D1Failed> {
  return Effect.fail(new D1Failed({ operation, cause: new LegendaryPositionsStoreError({ operation, reason }) }));
}

function failInvalid(operation: string, reason: string): Effect.Effect<never, InvalidLegendaryOrder> {
  return Effect.fail(new InvalidLegendaryOrder({ kind: "invalid", operation, reason }));
}

function failMismatch(operation: string, reason: string): Effect.Effect<never, InvalidLegendaryOrder> {
  return Effect.fail(new InvalidLegendaryOrder({ kind: "mismatch", operation, reason }));
}

function openingBasis(db: D1Database, operation: string, seasonId: number): Effect.Effect<"founding" | "opening", D1Failed> {
  return tryD1(operation, async () => {
    const first = await db.prepare("SELECT id FROM qm_seasons ORDER BY id LIMIT 1").first<{ readonly id: number }>();

    return first?.id === seasonId ? "founding" : "opening";
  });
}

function loadLatePositions(db: D1Database, operation: string, seasonId: number): Effect.Effect<readonly LatePositionRow[], D1Failed> {
  return tryD1(operation, async () => {
    const saved = await db.prepare(`SELECT season_id, member_id, seq, basis, recorded_at
    FROM qm_legendary_positions WHERE season_id = ? ORDER BY seq`)
      .bind(seasonId).all<LatePositionRow>();

    return saved.results;
  });
}

function checkLatePositionsValid(operation: string, seasonId: number, late: readonly LatePositionRow[]): Effect.Effect<void, InvalidLegendaryOrder> {
  for (const [index, row] of late.entries()) {
    if (row.seq !== index + 1 || (row.basis !== "enrolled" && row.basis !== "raid_rank")) {
      return failInvalid(operation, `Saved late Legendary positions for season ${seasonId} are invalid.`);
    }
  }

  return Effect.void;
}

function parseOpeningPrized(operation: string, openingOrder: string | null): Effect.Effect<readonly string[], InvalidLegendaryOrder> {
  if (openingOrder === null) return failInvalid(operation, "The loot season has no saved opening order.");
  let parsed: unknown;

  try {
    parsed = JSON.parse(openingOrder);
  } catch (error) {
    return Effect.fail(new InvalidLegendaryOrder({ kind: "invalid", operation, reason: "The saved opening order is not valid JSON.", cause: error }));
  }

  const result = decodeOrder(parsed);

  if (Result.isFailure(result)) {
    return Effect.fail(new InvalidLegendaryOrder({ kind: "invalid", operation, reason: result.failure.message, cause: result.failure }));
  }

  const opening = result.success;

  if (new Set(opening.prized).size !== opening.prized.length) {
    return failInvalid(operation, "The saved prized opening order contains duplicate members.");
  }

  return Effect.succeed(opening.prized);
}

function checkOpeningMatchesSeason(
  db: D1Database,
  operation: string,
  season: SeasonRecord,
  opening: readonly string[],
): Effect.Effect<void, D1Failed | InvalidLegendaryOrder> {
  return Effect.gen(function* () {
    const [accounts, awards] = yield* Effect.all([
      tryD1(operation, () =>
        db.prepare(`SELECT member_id, credit_num, turn
      FROM qm_accounts WHERE season_id = ? AND ledger = 'prized' ORDER BY turn`)
          .bind(season.id).all<PrizedAccountRow>()),
      tryD1(operation, () =>
        db.prepare(SEASON_HAS_AWARDS_SQL).bind(season.id).first<{ readonly has_awards: number }>()),
    ], { concurrency: "unbounded" });

    if (accounts.results.length === 0 && season.status === "closed") return;

    const accountByMember = new Map(accounts.results.map(row => [row.member_id, row]));
    const openingSet = new Set(opening);
    const hasAwards = (awards?.has_awards ?? 0) === 1;

    for (const [index, memberId] of opening.entries()) {
      const account = accountByMember.get(memberId);

      if (account === undefined) {
        return yield* failMismatch(operation, `Saved opening order for season ${season.id} contains a member without a prized ledger account.`);
      }

      if (!hasAwards && (account.turn !== index + 1 || account.credit_num !== "0")) {
        return yield* failMismatch(operation, `Saved opening order for season ${season.id} does not match its starting prized ledger turns.`);
      }
    }

    const missingPrevious = yield* tryD1(operation, () =>
      db.prepare(`SELECT prev.member_id FROM qm_accounts prev
    WHERE prev.season_id = (SELECT p.id FROM qm_seasons p WHERE p.id < ?1 ORDER BY p.id DESC LIMIT 1)
      AND prev.ledger = 'prized'
      AND prev.member_id NOT IN (SELECT value FROM json_each(?2))
    LIMIT 1`)
        .bind(season.id, JSON.stringify(opening)).first<{ readonly member_id: string }>());

    if (missingPrevious !== null) {
      return yield* failMismatch(operation, `Saved opening order for season ${season.id} is missing an inherited prized member.`);
    }

    const extra = accounts.results.flatMap(row => openingSet.has(row.member_id) ? [] : [row.member_id]);

    if (extra.length === 0) return;

    const omittedOpening = yield* tryD1(operation, () =>
      db.prepare(`WITH ${BOUNDARY_HISTORY_SQL}
    SELECT m.id FROM members m
    LEFT JOIN boundary b ON b.member_id = m.id AND b.latest = 1
    LEFT JOIN qm_chain_member_history h ON h.id = b.id
    WHERE m.id IN (SELECT value FROM json_each(?1))
      AND (
        (h.id IS NOT NULL AND h.left_at IS NULL AND h.rank IN (${RAID_RANK_SQL}) AND julianday(h.joined_at) <= julianday(?3))
        OR (h.id IS NULL AND m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL}) AND julianday(m.joined_at) <= julianday(?3))
      )
    LIMIT 1`)
        .bind(JSON.stringify(extra), season.id, season.started_at).first<{ readonly id: string }>());

    if (omittedOpening !== null) {
      return yield* failMismatch(operation, `Saved opening order for season ${season.id} is missing an opening prized member.`);
    }
  });
}

function loadVerifiedPositions(
  db: D1Database,
  operation: string,
  season: SeasonRecord,
  late: readonly LatePositionRow[],
): Effect.Effect<{ readonly opening: readonly string[]; readonly rows: readonly LegendaryPositionRow[] }, D1Failed | InvalidLegendaryOrder> {
  return Effect.gen(function* () {
    const opening = yield* parseOpeningPrized(operation, season.opening_order);

    yield* checkLatePositionsValid(operation, season.id, late);

    const [basis] = yield* Effect.all([
      openingBasis(db, operation, season.id),
      checkOpeningMatchesSeason(db, operation, season, opening),
    ], { concurrency: "unbounded" });

    const openingSet = new Set(opening);

    const rows: LegendaryPositionRow[] = opening.map((memberId, index) => ({
      season_id: season.id,
      member_id: memberId,
      position: index + 1,
      basis,
      recorded_at: season.started_at,
    }));

    for (const row of late) {
      if (openingSet.has(row.member_id)) continue;
      rows.push({
        season_id: row.season_id,
        member_id: row.member_id,
        position: rows.length + 1,
        basis: row.basis,
        recorded_at: row.recorded_at,
      });
    }

    return { opening, rows };
  });
}

export class LegendaryPositionsStore extends Context.Service<LegendaryPositionsStore, {
  readonly resolveLegendarySeasonId: (raidId?: number | undefined) => Effect.Effect<number | null, D1Failed>;
  readonly readLegendaryPositions: (seasonId: number) => Effect.Effect<readonly LegendaryPositionRow[], D1Failed | InvalidLegendaryOrder>;
  readonly assignLegendaryPositions: (cutoff: string, now: string, seasonId?: number | undefined) => Effect.Effect<void, D1Failed | InvalidLegendaryOrder>;
}>()("tiger/bot/LegendaryPositionsStore") {
  static layer(db: D1Database): Layer.Layer<LegendaryPositionsStore> {
    return Layer.succeed(LegendaryPositionsStore, LegendaryPositionsStore.of({
      resolveLegendarySeasonId: raidId => Effect.gen(function* () {
        const operation = "legendary-positions.resolveLegendarySeasonId";

        if (raidId !== undefined) {
          const raid = yield* tryD1(operation, () =>
            db.prepare("SELECT season_id FROM raids WHERE id = ?").bind(raidId).first<{ readonly season_id: number | null }>());

          if (raid?.season_id != null) return raid.season_id;
        }

        const open = yield* tryD1(operation, () =>
          db.prepare("SELECT id FROM qm_seasons WHERE status = 'open'").first<{ readonly id: number }>());

        return open?.id ?? null;
      }),
      readLegendaryPositions: seasonId => Effect.gen(function* () {
        const operation = "legendary-positions.readLegendaryPositions";

        const [late, season] = yield* Effect.all([
          loadLatePositions(db, operation, seasonId),
          tryD1(operation, () =>
            db.prepare("SELECT id, status, opening_order, started_at FROM qm_seasons WHERE id = ?")
              .bind(seasonId).first<SeasonRecord>()),
        ], { concurrency: "unbounded" });

        if (season === null) {
          if (late.length === 0) return [];

          return yield* failStore(operation, `Loot season ${seasonId} was not found.`);
        }

        return (yield* loadVerifiedPositions(db, operation, season, late)).rows;
      }),
      assignLegendaryPositions: (cutoff, now, seasonId) => Effect.gen(function* () {
        const operation = "legendary-positions.assignLegendaryPositions";
        const cutoffMs = Date.parse(cutoff);

        if (!Number.isFinite(cutoffMs)) return yield* failStore(operation, "The Legendary position cutoff time is invalid.");

        const season = yield* tryD1(operation, () => {
          const query = db.prepare(`SELECT id, status, opening_order, started_at,
            (SELECT s.started_at FROM qm_seasons s
              WHERE julianday(s.started_at) > julianday(qm_seasons.started_at)
              ORDER BY julianday(s.started_at) ASC, s.id ASC LIMIT 1) AS next_started_at
            FROM qm_seasons WHERE ${seasonId === undefined ? "status = 'open'" : "id = ?"}`);

          return (seasonId === undefined ? query : query.bind(seasonId)).first<SeasonRecord & { readonly next_started_at: string | null }>();
        });

        if (season === null) {
          if (seasonId !== undefined) return yield* failStore(operation, `Loot season ${seasonId} was not found.`);

          return;
        }

        const lateSaved = yield* loadLatePositions(db, operation, season.id);
        const { opening } = yield* loadVerifiedPositions(db, operation, season, lateSaved);
        const nextStartMs = season.next_started_at === null ? Number.POSITIVE_INFINITY : Date.parse(season.next_started_at);
        const effectiveCutoff = season.next_started_at !== null && Number.isFinite(nextStartMs) && nextStartMs < cutoffMs ? season.next_started_at : cutoff;
        const effectiveCutoffMs = Date.parse(effectiveCutoff);
        const seen = new Set([...opening, ...lateSaved.map(row => row.member_id)]);

        const [accounts, raidRank] = yield* Effect.all([
          tryD1(operation, () =>
            db.prepare(`WITH ${BOUNDARY_HISTORY_SQL}
      SELECT a.member_id AS id,
        COALESCE(
          (SELECT h.joined_at FROM qm_chain_member_history h
            LEFT JOIN boundary b ON b.member_id = h.member_id AND b.latest = 1
            WHERE h.member_id = a.member_id
            ORDER BY (
              julianday(h.at) < julianday(?1) AND h.left_at IS NULL AND h.rank IN (${RAID_RANK_SQL})
                AND (julianday(h.at) > julianday(?3) OR h.id = b.id)
            ) DESC,
            (julianday(h.at) < julianday(?1)) DESC,
            (h.left_at IS NULL AND h.rank IN (${RAID_RANK_SQL})) DESC,
            (h.rank IN (${RAID_RANK_SQL})) DESC,
            julianday(h.at) ASC,
            h.id ASC
            LIMIT 1),
          m.joined_at
        ) AS joined_at
      FROM qm_accounts a
      JOIN members m ON m.id = a.member_id
      WHERE a.season_id = ?2 AND a.ledger = 'prized'
        AND NOT EXISTS (SELECT 1 FROM qm_legendary_positions p WHERE p.season_id = a.season_id AND p.member_id = a.member_id)`)
              .bind(effectiveCutoff, season.id, season.started_at).all<{ readonly id: string; readonly joined_at: string }>()),
          tryD1(operation, () =>
            db.prepare(`WITH ${BOUNDARY_HISTORY_SQL}, in_season AS (
        SELECT h.member_id, h.joined_at,
          ROW_NUMBER() OVER (PARTITION BY h.member_id ORDER BY julianday(h.at) ASC, h.id ASC) AS first_rank
        FROM qm_chain_member_history h
        LEFT JOIN boundary b ON b.member_id = h.member_id AND b.latest = 1
        WHERE julianday(h.at) < julianday(?1)
          AND h.left_at IS NULL
          AND h.rank IN (${RAID_RANK_SQL})
          AND (julianday(h.at) > julianday(?3) OR h.id = b.id)
      )
      SELECT member_id AS id, joined_at
      FROM in_season
      WHERE first_rank = 1
        AND NOT EXISTS (SELECT 1 FROM qm_legendary_positions p WHERE p.season_id = ?2 AND p.member_id = in_season.member_id)`)
              .bind(effectiveCutoff, season.id, season.started_at).all<{ readonly id: string; readonly joined_at: string }>()),
        ], { concurrency: "unbounded" });

        const pending = selectLateEnrollees(seen, effectiveCutoffMs, accounts.results, raidRank.results);

        if (pending.length === 0) return;

        if (db.batch === undefined) return yield* failStore(operation, "D1 batch is required to assign Legendary positions.");
        const batch = db.batch.bind(db);

        const statements = yield* tryD1Sync(operation, () => [
          db.prepare("SELECT 1 AS matched FROM qm_seasons WHERE id = ? AND opening_order IS ?")
            .bind(season.id, season.opening_order),
          ...pending.map(row => db.prepare(`INSERT INTO qm_legendary_positions (season_id, member_id, seq, basis, recorded_at)
      SELECT ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM qm_legendary_positions WHERE season_id = ?), ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM qm_legendary_positions WHERE season_id = ? AND member_id = ?)
        AND EXISTS (SELECT 1 FROM qm_seasons WHERE id = ? AND opening_order IS ?)`)
            .bind(season.id, row.memberId, season.id, row.basis, now, season.id, row.memberId, season.id, season.opening_order)),
        ]);

        const results = yield* Effect.catch(
          tryD1(operation, () => batch(statements)),
          error => (
            error.cause instanceof Error && error.cause.message.includes(POSITION_CONFLICT)
              ? tryD1(operation, () => batch(statements))
              : Effect.fail(error)
          ),
        );

        if (results[0]?.results?.length !== 1) {
          return yield* failMismatch(operation, `Saved opening order for season ${season.id} changed before late Legendary positions were saved.`);
        }
      }),
    }));
  }
}
