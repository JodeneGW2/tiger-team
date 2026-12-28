import { RAID_RANK_SQL } from "./raid-ranks.ts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Layer from "effect/Layer";
import type { AttendanceDraft } from "./addon-wire.ts";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { buildAndRunD1Batch, D1Failed, runD1Batch, tryD1 } from "./d1.ts";
import { lootRecordStatements, MANUAL_COPY_SQL, MANUAL_COPY_WHERE } from "./gear-store.ts";
import { prepareSelectJobInsertStatement } from "./jobs-store.ts";
import {
  ACTIVE_RAID_SQL,
  attendanceWriteStatement,
  buildBenchRecountParts,
  RECOUNTABLE_ATTENDANCE_SQL,
  SETTLED_RAID_FROM_SQL,
  settlementSourceKey,
  type BenchRecountFacts,
  type SettlementIncidentKind,
  type SqlGuard,
} from "./loot-records-store.ts";

export class AddonSettlementStoreError extends Data.TaggedError("AddonSettlementStoreError")<{
  readonly code: "batch_required" | "missing_bench_snapshot";
  readonly reason: string;
}> {}

const DROP_ID_TRIES = 8;

const COMMIT_SQL = "EXISTS (SELECT 1 FROM addon_raid_settlements WHERE raid_id = ? AND commit_token = ?)";

const BENCH_SNAPSHOT_SQL = "SELECT json_group_array(json_array(member_id, from_minute, to_minute) ORDER BY member_id) FROM raid_bench_marks WHERE raid_id = ?";

const NO_NEW_ON_TIME_EVENT_SQL = "NOT EXISTS (SELECT 1 FROM addon_events WHERE raid_id = ? AND rowid > ? AND CAST(strftime('%s', received_at) AS INTEGER) <= ?)";

const UNSETTLED_LEDGER_AWARD_SQL = `EXISTS (SELECT 1 FROM addon_events e
  WHERE e.raid_id = r.id AND e.kind = 'award' AND e.valid = 1 AND json_extract(e.payload, '$.ledger') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM addon_awards a WHERE a.slot_key = json_extract(e.payload, '$.slot_key')))`;

const EARLIER_AWARD_WAITS_SQL = `EXISTS (SELECT 1 FROM raids r
  JOIN addon_raid_settlements s ON s.raid_id = r.id AND s.state = 'collecting'
  WHERE r.id <> ? AND r.is_optional = 0 AND r.status <> 'cancelled' AND r.season_id = ?
    AND julianday(r.starts_at) < julianday((SELECT starts_at FROM raids WHERE id = ?))
    AND ${UNSETTLED_LEDGER_AWARD_SQL})`;

export interface SettlementRaidRow {
  readonly id: number;
  readonly title: string;
  readonly discord_thread: string | null;
  readonly status: string;
  readonly is_optional: number;
  readonly starts_at: string;
  readonly start: number;
  readonly end: number;
}

export interface SettlementStateRow {
  readonly base_revision: number | null;
  readonly expected_revision: number | null;
  readonly ledgers_moved: number;
  readonly last_upload: number;
  readonly upload_generation: number;
}

export interface RawSettledAwardRow {
  readonly delivery_due_at: number | null;
  readonly slot_key: string;
  readonly state: string;
  readonly ord: number;
  readonly item_id: number;
  readonly item_name: string;
  readonly boss: string;
  readonly ledger: string | null;
  readonly winner_name: string | null;
  readonly winner_member_id: string | null;
  readonly note: string | null;
  readonly kind: "claim" | "assigned";
}

export interface RawBookedAwardRow {
  readonly slot_key: string;
  readonly ord: number;
  readonly season_id: number;
  readonly result: string;
}

export interface OrdinaryEventRow {
  readonly raid_start: number;
  readonly event_id: string;
  readonly install_id: string;
  readonly seq: number;
  readonly at: number;
  readonly payload: string;
  readonly raid_id: number;
  readonly member_id: string;
}

export interface SettlementCharacterRow {
  readonly id: number;
  readonly member_id: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly is_main: number;
  readonly archived_at: string | null;
}

export interface RosterCharacterRow {
  readonly id: number;
  readonly member_id: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly is_main: number;
}

export interface DueRaidsInput {
  readonly deadlineSeconds: number;
  readonly settleAfterEndSeconds: number;
  readonly settleQuietSeconds: number;
  readonly now: string;
  readonly nowSeconds: number;
  readonly limit: number;
}

export interface SettlementGateInput {
  readonly raidId: number;
  readonly lease: string;
  readonly commit: string;
  readonly now: string;
  readonly base: number | null;
  readonly ledger: { readonly seasonId: number; readonly expected: number } | null;
  readonly generation?: number | null;
}

export interface SettlementAwardRowInput {
  readonly slotKey: string;
  readonly order: number;
  readonly itemId: number;
  readonly itemName: string;
  readonly boss: string;
  readonly state: "delivered" | "unclaimed" | "conflict" | "undelivered" | "held";
  readonly winner: string | null;
  readonly winnerMember: string | null;
  readonly ledger: "ordinary" | "prized" | "offspec" | null;
  readonly note: string | null;
  readonly revisionBefore: number | null;
  readonly seasonId: number | null;
  readonly claimsJson: string | null;
  readonly kind?: "claim" | "assigned";
  readonly deliveryDueAt: number | null;
}

export interface SettlementIncidentInput {
  readonly kind: SettlementIncidentKind;
  readonly itemName: string;
  readonly slotKey: string;
  readonly fromMemberId: string | null;
  readonly toMemberId: string | null;
  readonly summary: string;
  readonly cause?: "manual_record";
}

export interface SettlementJobInput {
  readonly id: string;
  readonly payload: string;
}

export interface SettlementContradictionInput {
  readonly itemName: string;
  readonly slotKey: string;
  readonly fromMemberId: string;
  readonly toMemberId: string | null;
  readonly note: string;
  readonly alert: SettlementJobInput | null;
}

export interface CommitLateIncidentInput {
  readonly raidId: number;
  readonly now: string;
  readonly incident: SettlementIncidentInput;
  readonly alert: SettlementJobInput | null;
}

export interface SettlementRows {
  readonly gate: SettlementGateInput;
  readonly awards: readonly SettlementAwardRowInput[];
  readonly incidents: readonly SettlementIncidentInput[];
  readonly alert: SettlementJobInput | null;
}

export interface CommitLateWrongDeliveryInput {
  readonly gate: SettlementGateInput;
  readonly incident: SettlementIncidentInput;
  readonly alert: SettlementJobInput | null;
}

export interface CommitRefuseAwardInput {
  readonly gate: SettlementGateInput;
  readonly deleteHeldSlotKey: string | null;
  readonly award: SettlementAwardRowInput;
  readonly incident: SettlementIncidentInput;
  readonly alert: SettlementJobInput | null;
}

export interface CommitHoldAwardInput {
  readonly gate: SettlementGateInput;
  readonly boss: string;
  readonly killedAt: string;
  readonly award: SettlementAwardRowInput;
}

export interface CommitAssignAwardInput {
  readonly gate: SettlementGateInput;
  readonly deleteHeldSlotKey: string | null;
  readonly seasonId: number;
  readonly boss: string;
  readonly itemName: string;
  readonly itemId: number;
  readonly slotKey: string;
  readonly actorMemberId: string;
  readonly winnerMemberId: string;
  readonly winnerCharacterId: number;
  readonly openedAt: string;
  readonly resultJson: string;
  readonly revision: number;
  readonly provenanceJson: string;
  readonly reason: string;
  readonly contradiction: SettlementContradictionInput | null;
  readonly manualSummary: string;
  readonly award: SettlementAwardRowInput;
}

export interface MovedBookingWrite {
  readonly turn: number;
  readonly ledger: "ordinary" | "prized" | "offspec" | null;
  readonly memberId: string;
  readonly slotKey: string;
  readonly resultJson: string;
}

export interface AccountEnrollWrite {
  readonly ledger: "ordinary" | "prized" | "offspec";
  readonly memberId: string;
  readonly turn: number;
}

export interface AccountChangeWrite {
  readonly creditNum: string;
  readonly creditDen: string;
  readonly turn: number;
  readonly memberId: string;
}

export interface CommitBookOrUnclaimedAwardInput {
  readonly gate: SettlementGateInput;
  readonly seasonId: number;
  readonly boss: string;
  readonly itemName: string;
  readonly itemId: number;
  readonly slotKey: string;
  readonly prized: boolean;
  readonly actorMemberId: string;
  readonly openedAt: string;
  readonly resultJson: string;
  readonly revisionBooked: number;
  readonly provenanceJson: string;
  readonly moves: readonly MovedBookingWrite[];
  readonly booking: {
    readonly ledger: "ordinary" | "prized" | "offspec";
    readonly winnerId: string;
    readonly winnerCharacterId: number;
    readonly reason: string;
    readonly enroll: readonly AccountEnrollWrite[];
    readonly changed: readonly AccountChangeWrite[];
    readonly contradiction: SettlementContradictionInput | null;
    readonly manualSummary: string;
  } | null;
  readonly award: SettlementAwardRowInput;
}

export interface CommitReviewNoticeInput {
  readonly gate: SettlementGateInput;
  readonly notice: SettlementJobInput;
}

export interface CommitEnrollmentInput {
  readonly gate: SettlementGateInput;
  readonly seasonId: number;
  readonly evidenceRowid: number;
  readonly deadline: number;
  readonly generation: number;
  readonly joined: readonly AccountEnrollWrite[];
}

export interface SettledAttendanceRaidRow {
  readonly id: number;
  readonly start: number;
  readonly end: number;
  readonly upload_generation: number;
}

export type AttendanceStateGuard =
  | { readonly kind: "collecting"; readonly lease: string; readonly generation: number }
  | { readonly kind: "settled"; readonly generation: number };

export interface CommitAttendanceInput {
  readonly raidId: number;
  readonly commit: string;
  readonly now: string;
  readonly stateGuard: AttendanceStateGuard;
  readonly benchSnapshot: string;
  readonly onlineIds: string;
  readonly drafts: readonly AttendanceDraft[];
  readonly officer: string;
  readonly lateGeneration: number | null;
}

export interface CloseSettledRaidInput {
  readonly raidId: number;
  readonly lease: string;
  readonly commit: string;
  readonly now: string;
  readonly deadline: number;
  readonly generation: number;
  readonly outcomesCount: number;
  readonly evidenceRowid: number;
  readonly cancelled: boolean;
  readonly benchSnapshot: string | null;
  readonly summaryJob: SettlementJobInput | null;
  readonly noticeJob: SettlementJobInput | null;
}

function clearAddonAttendanceStatement(db: D1Database, raidId: number, commit: string): D1PreparedStatement {
  return db.prepare(`DELETE FROM attendance WHERE raid_id = ? AND source = 'addon' AND ${COMMIT_SQL}`)
    .bind(raidId, raidId, commit);
}

function batchRequired(operation: string): D1Failed {
  return new D1Failed({
    operation,
    cause: new AddonSettlementStoreError({ code: "batch_required", reason: "D1 batch is required for the addon settlement" }),
  });
}

function isDropIdCollision(cause: unknown): boolean {
  return /UNIQUE constraint failed: qm_drops\.id/u.test(String(cause instanceof Error ? `${cause.message} ${String(cause.cause)}` : cause));
}

function withDropId(
  db: D1Database,
  operation: string,
  build: (dropId: number) => { readonly statements: readonly D1PreparedStatement[]; readonly interactionId: string },
): Effect.Effect<{ readonly interactionId: string; readonly statementCount: number }, D1Failed> {
  return Effect.gen(function* () {
    for (let attempt = 1; ; attempt++) {
      const nextRow = yield* tryD1(`${operation}.nextDropId`, () =>
        db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS next FROM qm_drops").first<{ readonly next: number }>());

      const dropId = nextRow?.next ?? 1;
      const built = build(dropId);
      const result = yield* Effect.result(runD1Batch(db, operation, batchRequired, built.statements));

      if (Result.isSuccess(result)) {
        return { interactionId: built.interactionId, statementCount: built.statements.length };
      }

      if (attempt >= DROP_ID_TRIES || !isDropIdCollision(result.failure.cause)) {
        return yield* Effect.fail(result.failure);
      }
    }
  });
}

function settlementIncidentStatement(
  db: D1Database,
  raidId: number,
  incident: SettlementIncidentInput,
  now: string,
  guard: { readonly sql: string; readonly values: readonly (string | number)[] },
): D1PreparedStatement {
  return db.prepare(`INSERT OR IGNORE INTO loot_incidents (kind, raid_id, item_name, slot_key, from_member_id, to_member_id, summary, source, source_key, recorded_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, 'settlement', ?, ? WHERE ${guard.sql}`)
    .bind(incident.kind, raidId, incident.itemName.slice(0, 100), incident.slotKey, incident.fromMemberId, incident.toMemberId, incident.summary.slice(0, 500), settlementSourceKey(incident.slotKey, incident.cause ?? incident.kind), now, ...guard.values);
}

function gateStatement(db: D1Database, input: SettlementGateInput): D1PreparedStatement {
  const fresh = "AND (? IS NULL OR upload_generation = ?)";
  const generation = input.generation ?? null;

  if (input.ledger === null) {
    return db.prepare(`UPDATE addon_raid_settlements SET commit_token = ?, base_revision = COALESCE(base_revision, ?), updated_at = ? WHERE raid_id = ? AND lease_token = ? AND state = 'collecting' ${fresh}`)
      .bind(input.commit, input.base, input.now, input.raidId, input.lease, generation, generation);
  }

  return db.prepare(`UPDATE addon_raid_settlements SET commit_token = ?, base_revision = COALESCE(base_revision, ?), updated_at = ?
      WHERE raid_id = ? AND lease_token = ? AND state = 'collecting' ${fresh}
        AND EXISTS (SELECT 1 FROM qm_seasons WHERE id = ? AND status = 'open' AND ledger_revision = ?)
        AND ((SELECT COUNT(*) FROM qm_seasons) < 2 OR NOT ${EARLIER_AWARD_WAITS_SQL})`)
    .bind(input.commit, input.base, input.now, input.raidId, input.lease, generation, generation, input.ledger.seasonId, input.ledger.expected, input.raidId, input.ledger.seasonId, input.raidId);
}

function closeCommitStatement(db: D1Database, raidId: number, commit: string, seasonId: number | null): D1PreparedStatement {
  return seasonId === null
    ? db.prepare("UPDATE addon_raid_settlements SET commit_token = NULL WHERE raid_id = ? AND commit_token = ?").bind(raidId, commit)
    : db.prepare("UPDATE addon_raid_settlements SET expected_revision = (SELECT ledger_revision FROM qm_seasons WHERE id = ?), commit_token = NULL WHERE raid_id = ? AND commit_token = ?").bind(seasonId, raidId, commit);
}

function awardRowStatement(db: D1Database, raidId: number, commit: string, award: SettlementAwardRowInput, now: string): D1PreparedStatement {
  return db.prepare(`INSERT INTO addon_awards (slot_key, raid_id, ord, item_id, item_name, boss, ledger, winner_name, winner_member_id, state, drop_id, revision_before, revision_after, note, claims, settled_at, kind, delivery_due_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT id FROM qm_drops WHERE slot_key = ?), ?, (SELECT ledger_revision FROM qm_seasons WHERE id = ?), ?, ?, ?, ?, ? WHERE ${COMMIT_SQL}`)
    .bind(award.slotKey, raidId, award.order, award.itemId, award.itemName, award.boss, award.ledger, award.winner, award.winnerMember, award.state,
      award.slotKey, award.revisionBefore, award.seasonId, award.note, award.claimsJson, now, award.kind ?? "claim", award.deliveryDueAt, raidId, commit);
}

function bossRowStatements(db: D1Database, raidId: number, commit: string, boss: string, killedAt: string): readonly D1PreparedStatement[] {
  if (boss === "") return [];

  return [db.prepare(`INSERT INTO raid_bosses (raid_id, boss, position, status, pulls, killed_at)
      SELECT ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM raid_bosses WHERE raid_id = ?), 'killed', 0, ?
      WHERE ${COMMIT_SQL} AND NOT EXISTS (SELECT 1 FROM raid_bosses WHERE raid_id = ? AND lower(boss) = lower(?))`).bind(raidId, boss, raidId, killedAt, raidId, commit, raidId, boss)];
}

function incidentRowStatement(db: D1Database, raidId: number, commit: string, incident: SettlementIncidentInput, now: string): D1PreparedStatement {
  return settlementIncidentStatement(db, raidId, incident, now, { sql: COMMIT_SQL, values: [raidId, commit] });
}

function manualCopyIncidentStatement(db: D1Database, raidId: number, commit: string, input: { readonly slotKey: string; readonly itemName: string; readonly boss: string }, summary: string, now: string): D1PreparedStatement {
  return settlementIncidentStatement(db, raidId, {
    kind: "conflict", itemName: input.itemName, slotKey: input.slotKey, fromMemberId: null, toMemberId: null, summary, cause: "manual_record",
  }, now, { sql: `${COMMIT_SQL} AND ${MANUAL_COPY_SQL} AND NOT EXISTS (SELECT 1 FROM loot_incidents WHERE source_key = ? AND summary = ?)`, values: [raidId, commit, raidId, input.boss, input.itemName, settlementSourceKey(input.slotKey), summary.slice(0, 500)] });
}

function receiptRowStatement(db: D1Database, dropId: number, seasonId: number, award: { readonly boss: string; readonly itemName: string; readonly actorMemberId: string }, interactionId: string, now: string, raidId: number, commit: string): D1PreparedStatement {
  return db.prepare(`INSERT INTO qm_delivery_receipts (drop_id, proposal_revision, ledger_revision, loot_id, recorded_by, recorded_at, evidence)
      SELECT ?, 0, (SELECT ledger_revision FROM qm_seasons WHERE id = ?),
        COALESCE((SELECT id FROM loot WHERE interaction_id = ?), (SELECT id FROM loot WHERE ${MANUAL_COPY_WHERE} ORDER BY id LIMIT 1)), ?, ?, 'addon_observed' WHERE ${COMMIT_SQL}`)
    .bind(dropId, seasonId, interactionId, raidId, award.boss, award.itemName, award.actorMemberId, now, raidId, commit);
}

function commitRows(
  db: D1Database,
  operation: string,
  input: SettlementRows,
  heldSlotKey: string | null = null,
  kill: CommitHoldAwardInput | null = null,
): Effect.Effect<number, D1Failed> {
  return Effect.gen(function* () {
    const { raidId, commit, now } = input.gate;

    const statements = yield* tryD1(`${operation}.build`, async () => [
      gateStatement(db, input.gate),
      ...(heldSlotKey === null ? [] : [db.prepare(`DELETE FROM addon_awards WHERE slot_key = ? AND state = 'held' AND ${COMMIT_SQL}`).bind(heldSlotKey, raidId, commit)]),
      ...(kill === null ? [] : bossRowStatements(db, raidId, commit, kill.boss, kill.killedAt)),
      ...input.awards.map(award => awardRowStatement(db, raidId, commit, award, now)),
      ...input.incidents.map(incident => incidentRowStatement(db, raidId, commit, incident, now)),
      ...(input.alert === null ? [] : [jobRowStatement(db, input.alert, now, { sql: COMMIT_SQL, values: [raidId, commit] })]),
      closeCommitStatement(db, raidId, commit, null),
    ]);

    yield* runD1Batch(db, operation, batchRequired, statements);

    return statements.length;
  });
}

function jobRowStatement(db: D1Database, job: SettlementJobInput, now: string, guard: SqlGuard): D1PreparedStatement {
  return prepareSelectJobInsertStatement(db, {
    id: job.id,
    jobKey: job.id,
    kind: "raid_command_post",
    payload: job.payload,
    now,
    whereSql: guard.sql,
    whereValues: guard.values,
  });
}

function contradictionStatements(db: D1Database, raidId: number, commit: string, contradiction: SettlementContradictionInput, now: string): readonly D1PreparedStatement[] {
  const incident = incidentRowStatement(db, raidId, commit, {
    kind: "wrong_delivery",
    itemName: contradiction.itemName,
    slotKey: contradiction.slotKey,
    fromMemberId: contradiction.fromMemberId,
    toMemberId: contradiction.toMemberId,
    summary: contradiction.note,
  }, now);

  return contradiction.alert === null ? [incident] : [incident, jobRowStatement(db, contradiction.alert, now, { sql: COMMIT_SQL, values: [raidId, commit] })];
}

export class AddonSettlementStore extends Context.Service<AddonSettlementStore, {
  readonly readFallbackEvidence: (raidId: number) => Effect.Effect<{
    readonly copyRows: readonly { readonly copy_key: string; readonly chain_id: number }[];
    readonly incidentRows: readonly { readonly evidence: string }[];
  }, D1Failed>;
  readonly readOrdinaryEvents: (raidId: number, receivedWithin: number) => Effect.Effect<readonly OrdinaryEventRow[], D1Failed>;
  readonly readSlotHolders: (slotsJson: string) => Effect.Effect<readonly { readonly slot_key: string; readonly raid_id: number }[], D1Failed>;
  readonly readSettledAwards: (raidId: number) => Effect.Effect<readonly RawSettledAwardRow[], D1Failed>;
  readonly readBookedAwards: (raidId: number) => Effect.Effect<readonly RawBookedAwardRow[], D1Failed>;
  readonly hasReportedIncident: (kind: "conflict" | "wrong_delivery", primaryKey: string, fallbackKey: string) => Effect.Effect<boolean, D1Failed>;
  readonly isOptionalRaid: (raidId: number) => Effect.Effect<boolean, D1Failed>;
  readonly hasJob: (id: string) => Effect.Effect<boolean, D1Failed>;
  readonly readCharacters: (start: number | null) => Effect.Effect<readonly SettlementCharacterRow[], D1Failed>;
  readonly readRaidStart: (raidId: number) => Effect.Effect<string | null, D1Failed>;
  readonly readRosterCharacters: () => Effect.Effect<readonly RosterCharacterRow[], D1Failed>;
  readonly readActiveRaidMembers: () => Effect.Effect<readonly { readonly id: string; readonly joined_at: string }[], D1Failed>;
  readonly readRaid: (raidId: number) => Effect.Effect<SettlementRaidRow | null, D1Failed>;
  readonly readSettlementRow: (raidId: number) => Effect.Effect<SettlementStateRow | null, D1Failed>;
  readonly readEvidenceMaxRowid: (raidId: number) => Effect.Effect<number, D1Failed>;
  readonly countSeasons: () => Effect.Effect<number, D1Failed>;
  readonly hasEarlierWaitingAward: (raidId: number, seasonId: number) => Effect.Effect<boolean, D1Failed>;
  readonly hasCommittedAward: (slotKey: string, state: string | null) => Effect.Effect<boolean, D1Failed>;
  readonly readItemSeasons: () => Effect.Effect<readonly { readonly item_id: number; readonly season_id: number | null }[], D1Failed>;
  readonly markLedgersMoved: (raidId: number, lease: string) => Effect.Effect<void, D1Failed>;
  readonly readAfterAward: (reviewJobId: string, raidId: number) => Effect.Effect<{ readonly expected_revision: number | null; readonly reviewed: number } | null, D1Failed>;
  readonly countEnteredAccounts: (pairsJson: string, seasonId: number) => Effect.Effect<number, D1Failed>;
  readonly readSettlementStateOnly: (raidId: number) => Effect.Effect<string | null, D1Failed>;
  readonly dueRaids: (input: DueRaidsInput) => Effect.Effect<readonly number[], D1Failed>;
  readonly claimLease: (raidId: number, lease: string, leaseUntil: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly readSettlementState: (raidId: number) => Effect.Effect<{ readonly state: string; readonly upload_generation: number } | null, D1Failed>;
  readonly releaseLease: (raidId: number, lease: string) => Effect.Effect<void, D1Failed>;
  readonly dueAt: (raidId: number) => Effect.Effect<{ readonly end: number; readonly last_upload: number } | null, D1Failed>;
  readonly readIsOptional: (raidId: number) => Effect.Effect<number | null, D1Failed>;
  readonly isSettled: (raidId: number) => Effect.Effect<boolean, D1Failed>;
  readonly readNotes: (raidId: number) => Effect.Effect<readonly string[], D1Failed>;
  readonly commitLateIncident: (input: CommitLateIncidentInput) => Effect.Effect<void, D1Failed>;
  readonly commitRefuseAll: (input: SettlementRows) => Effect.Effect<number, D1Failed>;
  readonly commitLateWrongDelivery: (input: CommitLateWrongDeliveryInput) => Effect.Effect<void, D1Failed>;
  readonly commitMissingPositions: (input: SettlementRows) => Effect.Effect<void, D1Failed>;
  readonly commitRefuseAward: (input: CommitRefuseAwardInput) => Effect.Effect<number, D1Failed>;
  readonly commitHoldAward: (input: CommitHoldAwardInput) => Effect.Effect<number, D1Failed>;
  readonly commitAssignAward: (input: CommitAssignAwardInput) => Effect.Effect<{ readonly interactionId: string; readonly statementCount: number }, D1Failed>;
  readonly commitBookOrUnclaimedAward: (input: CommitBookOrUnclaimedAwardInput) => Effect.Effect<{ readonly interactionId: string; readonly statementCount: number }, D1Failed>;
  readonly commitReviewNotice: (input: CommitReviewNoticeInput) => Effect.Effect<void, D1Failed>;
  readonly commitEnrollment: (input: CommitEnrollmentInput) => Effect.Effect<void, D1Failed>;
  readonly readSettledAttendanceRaid: (raidId: number) => Effect.Effect<SettledAttendanceRaidRow | null, D1Failed>;
  readonly readBenchSnapshot: (raidId: number) => Effect.Effect<string, D1Failed>;
  readonly commitAttendance: (input: CommitAttendanceInput) => Effect.Effect<{ readonly committed: boolean; readonly count: number }, D1Failed>;
  readonly advanceLateReadGeneration: (raidId: number, generation: number) => Effect.Effect<void, D1Failed>;
  readonly closeOptionalRaid: (raidId: number, lease: string, commit: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly closeSettledRaid: (input: CloseSettledRaidInput) => Effect.Effect<void, D1Failed>;
  readonly hasProtectedAttendance: (raidId: number, memberId: string, onlineIds: string) => Effect.Effect<boolean, D1Failed>;
  readonly commitBenchRecount: (raidId: number, memberId: string, facts: BenchRecountFacts) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/AddonSettlementStore") {
  static layer(db: D1Database): Layer.Layer<AddonSettlementStore> {
    return Layer.succeed(AddonSettlementStore, AddonSettlementStore.of({
      readFallbackEvidence: raidId => tryD1("addon-settlement.readFallbackEvidence", async () => {
        const [copyRows, incidentRows] = await Promise.all([
          db.prepare("SELECT copy_key, chain_id FROM qm_chain_copies WHERE raid_id = ? AND decision IS NOT NULL")
            .bind(raidId).all<{ readonly copy_key: string; readonly chain_id: number }>(),
          db.prepare(`SELECT evidence FROM qm_chain_incidents
          WHERE raid_id = ? AND projected = 1 AND superseded_at IS NULL
            AND kind IN ('invalid_chain_event', 'invalid_transition', 'handoff_conflict', 'conflicting_event', 'missing_status')`)
            .bind(raidId).all<{ readonly evidence: string }>(),
        ]);

        return { copyRows: copyRows.results, incidentRows: incidentRows.results };
      }),
      readOrdinaryEvents: (raidId, receivedWithin) => tryD1("addon-settlement.readOrdinaryEvents", async () =>
        (await db.prepare(`SELECT e.event_id, e.install_id, e.seq, e.at, e.payload, e.raid_id, d.member_id, unixepoch(r.starts_at) AS raid_start FROM addon_events e
      JOIN addon_devices d ON d.id = e.device_id AND d.revoked_at IS NULL
      JOIN addon_installs i ON i.install_id = e.install_id AND i.device_id = e.device_id
      JOIN members m ON m.id = d.member_id AND m.left_at IS NULL AND m.rank IN ('gm', 'officer')
      JOIN raids r ON r.id = ?
      WHERE e.valid = 1 AND CAST(strftime('%s', e.received_at) AS INTEGER) <= CAST(strftime('%s', r.ends_at) AS INTEGER) + ?
        AND (e.raid_id = ? OR (e.kind = 'loot_seen' AND e.raid_id IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(e.payload, '$.items') AS item
          WHERE EXISTS (SELECT 1 FROM addon_events own WHERE own.raid_id = ? AND own.valid = 1 AND own.kind IN ('award', 'claims', 'given') AND json_extract(own.payload, '$.slot_key') = json_extract(item.value, '$.slot_key')))))
      ORDER BY e.at, e.seq`).bind(raidId, receivedWithin, raidId, raidId).all<OrdinaryEventRow>()).results),
      readSlotHolders: slotsJson => tryD1("addon-settlement.readSlotHolders", async () =>
        (await db.prepare(`SELECT DISTINCT json_extract(payload, '$.slot_key') AS slot_key, raid_id FROM addon_events
        WHERE valid = 1 AND raid_id IS NOT NULL AND kind IN ('award', 'claims', 'given') AND json_extract(payload, '$.slot_key') IN (SELECT value FROM json_each(?))`)
          .bind(slotsJson).all<{ readonly slot_key: string; readonly raid_id: number }>()).results),
      readSettledAwards: raidId => tryD1("addon-settlement.readSettledAwards", async () =>
        (await db.prepare("SELECT slot_key, state, ord, item_id, item_name, boss, ledger, winner_name, winner_member_id, note, kind, delivery_due_at FROM addon_awards WHERE raid_id = ?")
          .bind(raidId).all<RawSettledAwardRow>()).results),
      readBookedAwards: raidId => tryD1("addon-settlement.readBookedAwards", async () =>
        (await db.prepare(`SELECT a.slot_key, a.ord, d.season_id, d.result FROM addon_awards a JOIN qm_drops d ON d.slot_key = a.slot_key
      WHERE a.raid_id = ? AND a.state = 'delivered' AND a.kind = 'claim' AND d.result IS NOT NULL`).bind(raidId).all<RawBookedAwardRow>()).results),
      hasReportedIncident: (kind, primaryKey, fallbackKey) => tryD1("addon-settlement.hasReportedIncident", async () =>
        await db.prepare("SELECT 1 FROM loot_incidents WHERE kind = ? AND source_key IN (?, ?)")
          .bind(kind, primaryKey, fallbackKey).first() !== null),
      isOptionalRaid: raidId => tryD1("addon-settlement.isOptionalRaid", async () =>
        await db.prepare("SELECT 1 AS ok FROM raids WHERE id = ? AND is_optional = 1").bind(raidId).first<{ readonly ok: number }>() !== null),
      hasJob: id => tryD1("addon-settlement.hasJob", async () =>
        await db.prepare("SELECT 1 AS ok FROM jobs WHERE id = ?").bind(id).first<{ readonly ok: number }>() !== null),
      readCharacters: start => tryD1("addon-settlement.readCharacters", async () =>
        (await db.prepare(`SELECT c.id, c.member_id, c.first_name, c.last_name, c.is_main, c.archived_at FROM characters c JOIN members m ON m.id = c.member_id
      WHERE m.left_at IS NULL AND (c.archived_at IS NULL OR unixepoch(c.archived_at) >= ?)`).bind(start).all<SettlementCharacterRow>()).results),
      readRaidStart: raidId => tryD1("addon-settlement.readRaidStart", async () =>
        (await db.prepare("SELECT starts_at FROM raids WHERE id = ?").bind(raidId).first<{ readonly starts_at: string }>())?.starts_at ?? null),
      readRosterCharacters: () => tryD1("addon-settlement.readRosterCharacters", async () =>
        (await db.prepare(`SELECT c.id, c.member_id, c.first_name, c.last_name, c.is_main FROM characters c JOIN members m ON m.id = c.member_id
      WHERE c.archived_at IS NULL AND m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL})`).all<RosterCharacterRow>()).results),
      readActiveRaidMembers: () => tryD1("addon-settlement.readActiveRaidMembers", async () =>
        (await db.prepare(`SELECT id, joined_at FROM members WHERE left_at IS NULL AND rank IN (${RAID_RANK_SQL})`).all<{ readonly id: string; readonly joined_at: string }>()).results),
      readRaid: raidId => tryD1("addon-settlement.readRaid", () =>
        db.prepare(`SELECT id, CASE WHEN title <> '' THEN title ELSE instance END AS title, discord_thread, status, is_optional, starts_at,
        CAST(strftime('%s', starts_at) AS INTEGER) AS start, CAST(strftime('%s', ends_at) AS INTEGER) AS "end" FROM raids WHERE id = ?`).bind(raidId).first<SettlementRaidRow>()),
      readSettlementRow: raidId => tryD1("addon-settlement.readSettlementRow", () =>
        db.prepare("SELECT base_revision, expected_revision, ledgers_moved, CAST(strftime('%s', last_upload_at) AS INTEGER) AS last_upload, upload_generation FROM addon_raid_settlements WHERE raid_id = ?").bind(raidId).first<SettlementStateRow>()),
      readEvidenceMaxRowid: raidId => tryD1("addon-settlement.readEvidenceMaxRowid", async () =>
        (await db.prepare("SELECT COALESCE(MAX(rowid), 0) AS n FROM addon_events WHERE raid_id = ?").bind(raidId).first<{ readonly n: number }>())?.n ?? 0),
      countSeasons: () => tryD1("addon-settlement.countSeasons", async () =>
        (await db.prepare("SELECT COUNT(*) AS n FROM qm_seasons").first<{ readonly n: number }>())?.n ?? 0),
      hasEarlierWaitingAward: (raidId, seasonId) => tryD1("addon-settlement.hasEarlierWaitingAward", async () =>
        await db.prepare(`SELECT 1 AS ok WHERE ${EARLIER_AWARD_WAITS_SQL}`).bind(raidId, seasonId, raidId).first<{ readonly ok: number }>() !== null),
      hasCommittedAward: (slotKey, state) => tryD1("addon-settlement.hasCommittedAward", async () =>
        await db.prepare("SELECT 1 AS ok FROM addon_awards WHERE slot_key = ? AND (? IS NULL OR state = ?)").bind(slotKey, state, state).first<{ readonly ok: number }>() !== null),
      readItemSeasons: () => tryD1("addon-settlement.readItemSeasons", async () =>
        (await db.prepare("SELECT item_id, season_id FROM qm_items WHERE item_id IS NOT NULL").all<{ readonly item_id: number; readonly season_id: number | null }>()).results),
      markLedgersMoved: (raidId, lease) => tryD1("addon-settlement.markLedgersMoved", async () => {
        await db.prepare("UPDATE addon_raid_settlements SET ledgers_moved = 1 WHERE raid_id = ? AND lease_token = ?").bind(raidId, lease).run();
      }),
      readAfterAward: (reviewJobId, raidId) => tryD1("addon-settlement.readAfterAward", () =>
        db.prepare("SELECT expected_revision, EXISTS (SELECT 1 FROM jobs WHERE id = ?) AS reviewed FROM addon_raid_settlements WHERE raid_id = ?").bind(reviewJobId, raidId).first<{ readonly expected_revision: number | null; readonly reviewed: number }>()),
      countEnteredAccounts: (pairsJson, seasonId) => tryD1("addon-settlement.countEnteredAccounts", async () =>
        (await db.prepare(`SELECT COUNT(*) AS n FROM json_each(?) AS pair
          CROSS JOIN qm_accounts AS account ON account.season_id = ? AND account.ledger = json_extract(pair.value, '$[0]') AND account.member_id = json_extract(pair.value, '$[1]')`)
          .bind(pairsJson, seasonId).first<{ readonly n: number }>())?.n ?? 0),
      readSettlementStateOnly: raidId => tryD1("addon-settlement.readSettlementStateOnly", async () =>
        (await db.prepare("SELECT state FROM addon_raid_settlements WHERE raid_id = ?").bind(raidId).first<{ readonly state: string }>())?.state ?? null),
      dueRaids: input => tryD1("addon-settlement.dueRaids", async () => {
        const rows = await db.prepare(`WITH open_season AS (
          SELECT id FROM qm_seasons WHERE status = 'open' LIMIT 1
        ),
        earliest_waiting AS (
          SELECT MIN(julianday(r.starts_at)) AS starts_at
          FROM addon_raid_settlements s
          JOIN raids r ON r.id = s.raid_id
          WHERE s.state = 'collecting' AND r.is_optional = 0 AND r.status <> 'cancelled'
            AND r.season_id = (SELECT id FROM open_season) AND ${UNSETTLED_LEDGER_AWARD_SQL}
        ),
        due_candidates AS (
          SELECT s.raid_id,
            CAST(strftime('%s', r.ends_at) AS INTEGER) AS end_sec,
            CAST(strftime('%s', s.last_upload_at) AS INTEGER) AS last_upload_sec,
            CAST(strftime('%s', s.updated_at) AS INTEGER) AS updated_sec,
            MIN(CAST(strftime('%s', r.ends_at) AS INTEGER) + ?1,
              MAX(CAST(strftime('%s', r.ends_at) AS INTEGER) + ?2, CAST(strftime('%s', s.last_upload_at) AS INTEGER) + ?3)) AS due_sec
          FROM addon_raid_settlements s
          JOIN raids r ON r.id = s.raid_id
          WHERE s.state = 'collecting' AND (s.lease_until IS NULL OR s.lease_until <= ?4)
            AND (r.is_optional = 1 OR (SELECT starts_at FROM earliest_waiting) IS NULL
              OR julianday(r.starts_at) <= (SELECT starts_at FROM earliest_waiting))
        ),
        ranked AS (
          SELECT raid_id, end_sec, updated_sec,
            CASE WHEN updated_sec <= last_upload_sec OR updated_sec < due_sec
              OR (end_sec + ?1 <= ?5 AND updated_sec < end_sec + ?1) THEN 0 ELSE 1 END AS attempted
          FROM due_candidates
          WHERE due_sec <= ?5
        )
        SELECT raid_id FROM ranked
        ORDER BY attempted, CASE WHEN attempted = 0 THEN end_sec ELSE updated_sec END, end_sec, raid_id
        LIMIT ?6`)
          .bind(input.deadlineSeconds, input.settleAfterEndSeconds, input.settleQuietSeconds, input.now, input.nowSeconds, input.limit)
          .all<{ readonly raid_id: number }>();

        const unread = await db.prepare(`SELECT s.raid_id FROM addon_raid_settlements s JOIN raids r ON r.id = s.raid_id
        WHERE s.state = 'settled' AND s.upload_generation > s.late_read_generation ORDER BY r.ends_at, s.raid_id LIMIT ?`)
          .bind(input.limit).all<{ readonly raid_id: number }>();

        return [...rows.results.map(row => row.raid_id), ...unread.results.map(row => row.raid_id)];
      }),
      claimLease: (raidId, lease, leaseUntil, now) => tryD1("addon-settlement.claimLease", async () => {
        const taken = await db.prepare("UPDATE addon_raid_settlements SET lease_token = ?, lease_until = ?, updated_at = ? WHERE raid_id = ? AND state = 'collecting' AND (lease_until IS NULL OR lease_until <= ?)")
          .bind(lease, leaseUntil, now, raidId, now).run();

        return taken.meta.changes === 1;
      }),
      readSettlementState: raidId => tryD1("addon-settlement.readSettlementState", () =>
        db.prepare("SELECT state, upload_generation FROM addon_raid_settlements WHERE raid_id = ?").bind(raidId).first<{ readonly state: string; readonly upload_generation: number }>()),
      releaseLease: (raidId, lease) => tryD1("addon-settlement.releaseLease", async () => {
        await db.prepare("UPDATE addon_raid_settlements SET lease_token = NULL, lease_until = NULL WHERE raid_id = ? AND lease_token = ?").bind(raidId, lease).run();
      }),
      dueAt: raidId => tryD1("addon-settlement.dueAt", () =>
        db.prepare(`SELECT CAST(strftime('%s', r.ends_at) AS INTEGER) AS "end", CAST(strftime('%s', s.last_upload_at) AS INTEGER) AS last_upload
        FROM addon_raid_settlements s JOIN raids r ON r.id = s.raid_id WHERE s.raid_id = ? AND s.state = 'collecting'`).bind(raidId).first<{ readonly end: number; readonly last_upload: number }>()),
      readIsOptional: raidId => tryD1("addon-settlement.readIsOptional", async () =>
        (await db.prepare("SELECT is_optional FROM raids WHERE id = ?").bind(raidId).first<{ readonly is_optional: number }>())?.is_optional ?? null),
      isSettled: raidId => tryD1("addon-settlement.isSettled", async () =>
        await db.prepare("SELECT 1 AS ok FROM addon_raid_settlements WHERE raid_id = ? AND state = 'settled'").bind(raidId).first<{ readonly ok: number }>() !== null),
      readNotes: raidId => tryD1("addon-settlement.readNotes", async () =>
        (await db.prepare("SELECT note FROM addon_awards WHERE raid_id = ? AND note IS NOT NULL ORDER BY settled_at DESC, ord DESC LIMIT 5").bind(raidId).all<{ readonly note: string }>()).results.map(row => row.note)),
      commitLateIncident: input => Effect.gen(function* () {
        const guard = { sql: "EXISTS (SELECT 1 FROM addon_raid_settlements WHERE raid_id = ? AND state = 'settled')", values: [input.raidId] };

        yield* buildAndRunD1Batch(db, "addon-settlement.commitLateIncident", batchRequired, () => [
          settlementIncidentStatement(db, input.raidId, input.incident, input.now, guard),
          ...(input.alert === null ? [] : [jobRowStatement(db, input.alert, input.now, guard)]),
        ]);
      }),
      commitRefuseAll: input => commitRows(db, "addon-settlement.commitRefuseAll", input),
      commitLateWrongDelivery: input => Effect.asVoid(commitRows(db, "addon-settlement.commitLateWrongDelivery", {
        gate: input.gate, awards: [], incidents: [input.incident], alert: input.alert,
      })),
      commitMissingPositions: input => Effect.asVoid(commitRows(db, "addon-settlement.commitMissingPositions", input)),
      commitRefuseAward: input => commitRows(db, "addon-settlement.commitRefuseAward", {
        gate: input.gate, awards: [input.award], incidents: [input.incident], alert: input.alert,
      }, input.deleteHeldSlotKey),
      commitHoldAward: input => commitRows(db, "addon-settlement.commitHoldAward", {
        gate: input.gate, awards: [input.award], incidents: [], alert: null,
      }, null, input),
      commitAssignAward: input => {
        const { raidId, commit, now } = input.gate;

        return withDropId(db, "addon-settlement.commitAssignAward", dropId => {
          const interactionId = `qm-drop-${dropId}`;

          const statements: D1PreparedStatement[] = [
            gateStatement(db, input.gate),
            ...(input.deleteHeldSlotKey === null ? [] : [db.prepare(`DELETE FROM addon_awards WHERE slot_key = ? AND state = 'held' AND ${COMMIT_SQL}`).bind(input.deleteHeldSlotKey, raidId, commit)]),
            db.prepare(`INSERT INTO qm_drops (id, season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, closed_at, result, winner_id, delivered_by, delivered_at,
                revision, proposal_ledger_revision, proposal_inputs, winner_character_id, delivery_token, slot_key, item_id)
              SELECT ?, ?, ?, ?, ?, 1, 'delivered', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ? WHERE ${COMMIT_SQL}`)
              .bind(dropId, input.seasonId, raidId, input.boss, input.itemName, input.actorMemberId, input.openedAt, now, input.resultJson, input.winnerMemberId, input.actorMemberId, now,
                input.revision, input.provenanceJson, input.winnerCharacterId, commit, input.slotKey, input.itemId, raidId, commit),
            ...lootRecordStatements(db, { member_id: input.actorMemberId }, {
              raidId, memberId: input.winnerMemberId, characterId: input.winnerCharacterId, itemName: input.itemName, boss: input.boss, reason: input.reason, interactionId, now,
              commitToken: commit, anyOfficer: true, mainAt: "start",
            }),
            receiptRowStatement(db, dropId, input.seasonId, { boss: input.boss, itemName: input.itemName, actorMemberId: input.actorMemberId }, interactionId, now, raidId, commit),
            ...(input.contradiction === null ? [] : contradictionStatements(db, raidId, commit, input.contradiction, now)),
            manualCopyIncidentStatement(db, raidId, commit, { slotKey: input.slotKey, itemName: input.itemName, boss: input.boss }, input.manualSummary, now),
            ...bossRowStatements(db, raidId, commit, input.boss, input.openedAt),
            awardRowStatement(db, raidId, commit, input.award, now),
            closeCommitStatement(db, raidId, commit, null),
          ];

          return { statements, interactionId };
        });
      },
      commitBookOrUnclaimedAward: input => {
        const { raidId, commit, now } = input.gate;

        return withDropId(db, "addon-settlement.commitBookOrUnclaimedAward", dropId => {
          const statements: D1PreparedStatement[] = [gateStatement(db, input.gate)];

          for (const move of input.moves.toReversed()) {
            statements.push(
              db.prepare(`UPDATE qm_accounts SET turn = ? WHERE season_id = ? AND ledger = ? AND member_id = ? AND ${COMMIT_SQL}`).bind(move.turn, input.seasonId, move.ledger, move.memberId, raidId, commit),
              db.prepare(`UPDATE qm_drops SET result = ? WHERE slot_key = ? AND ${COMMIT_SQL}`).bind(move.resultJson, move.slotKey, raidId, commit),
            );
          }

          const interactionId = `qm-drop-${dropId}`;

          if (input.booking !== null) {
            const { booking } = input;

            statements.push(
              ...booking.enroll.map(record => db.prepare(`INSERT INTO qm_accounts (season_id, ledger, member_id, turn) SELECT ?, ?, ?, ? WHERE ${COMMIT_SQL}`).bind(input.seasonId, record.ledger, record.memberId, record.turn, raidId, commit)),
              ...booking.changed.map(entry => db.prepare(`UPDATE qm_accounts SET credit_num = ?, credit_den = ?, turn = ? WHERE season_id = ? AND ledger = ? AND member_id = ? AND ${COMMIT_SQL}`)
                .bind(entry.creditNum, entry.creditDen, entry.turn, input.seasonId, booking.ledger, entry.memberId, raidId, commit)),
              db.prepare(`INSERT INTO qm_drops (id, season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, closed_at, result, winner_id, delivered_by, delivered_at,
                revision, proposal_ledger_revision, proposal_inputs, winner_character_id, delivery_token, slot_key, item_id)
              SELECT ?, ?, ?, ?, ?, ?, 'delivered', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ? WHERE ${COMMIT_SQL}`)
                .bind(dropId, input.seasonId, raidId, input.boss, input.itemName, input.prized ? 1 : 0, input.actorMemberId, input.openedAt, now, input.resultJson, booking.winnerId, input.actorMemberId, now,
                  input.revisionBooked, input.provenanceJson, booking.winnerCharacterId, commit, input.slotKey, input.itemId, raidId, commit),
              ...lootRecordStatements(db, { member_id: input.actorMemberId }, {
                raidId, memberId: booking.winnerId, characterId: booking.winnerCharacterId, itemName: input.itemName, boss: input.boss, reason: booking.reason, interactionId, now,
                commitToken: commit, anyOfficer: true, mainAt: "start",
              }),
              receiptRowStatement(db, dropId, input.seasonId, { boss: input.boss, itemName: input.itemName, actorMemberId: input.actorMemberId }, interactionId, now, raidId, commit),
            );

            if (booking.contradiction !== null) statements.push(...contradictionStatements(db, raidId, commit, booking.contradiction, now));

            statements.push(manualCopyIncidentStatement(db, raidId, commit, { slotKey: input.slotKey, itemName: input.itemName, boss: input.boss }, booking.manualSummary, now));
          } else {
            statements.push(db.prepare(`INSERT INTO qm_drops (id, season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, closed_at, result, revision, proposal_ledger_revision, proposal_inputs, slot_key, item_id)
            SELECT ?, ?, ?, ?, ?, ?, 'unallocated', ?, ?, ?, ?, 0, ?, ?, ?, ? WHERE ${COMMIT_SQL}`)
              .bind(dropId, input.seasonId, raidId, input.boss, input.itemName, input.prized ? 1 : 0, input.actorMemberId, input.openedAt, now, input.resultJson, input.revisionBooked, input.provenanceJson, input.slotKey, input.itemId, raidId, commit));
          }

          statements.push(
            ...bossRowStatements(db, raidId, commit, input.boss, input.openedAt),
            awardRowStatement(db, raidId, commit, input.award, now),
            closeCommitStatement(db, raidId, commit, input.seasonId),
          );

          return { statements, interactionId };
        });
      },
      commitReviewNotice: input => Effect.gen(function* () {
        const { raidId, commit, now } = input.gate;

        yield* buildAndRunD1Batch(db, "addon-settlement.commitReviewNotice", batchRequired, () => [
          gateStatement(db, input.gate),
          jobRowStatement(db, input.notice, now, { sql: COMMIT_SQL, values: [raidId, commit] }),
          closeCommitStatement(db, raidId, commit, null),
        ]);
      }),
      commitEnrollment: input => Effect.gen(function* () {
        const { raidId, commit } = input.gate;

        yield* buildAndRunD1Batch(db, "addon-settlement.commitEnrollment", batchRequired, () => [
          gateStatement(db, input.gate),
          ...input.joined.map(record => db.prepare(`INSERT OR IGNORE INTO qm_accounts (season_id, ledger, member_id, turn) SELECT ?, ?, ?, ? WHERE ${COMMIT_SQL}
              AND ${NO_NEW_ON_TIME_EVENT_SQL}
              AND (SELECT upload_generation FROM addon_raid_settlements WHERE raid_id = ?) = ?`)
            .bind(input.seasonId, record.ledger, record.memberId, record.turn, raidId, commit, raidId, input.evidenceRowid, input.deadline, raidId, input.generation)),
          closeCommitStatement(db, raidId, commit, input.seasonId),
        ]);
      }),
      readSettledAttendanceRaid: raidId => tryD1("addon-settlement.readSettledAttendanceRaid", () =>
        db.prepare(`SELECT r.id, CAST(strftime('%s', r.starts_at) AS INTEGER) AS start, CAST(strftime('%s', r.ends_at) AS INTEGER) AS "end", s.upload_generation ${SETTLED_RAID_FROM_SQL}`)
          .bind(raidId).first<SettledAttendanceRaidRow>()),
      readBenchSnapshot: raidId => Effect.gen(function* () {
        const rows = yield* tryD1("addon-settlement.readBenchSnapshot", () =>
          db.prepare(`SELECT (${BENCH_SNAPSHOT_SQL}) AS snapshot`).bind(raidId).all<{ readonly snapshot: string }>());

        const benchSnapshot = rows.results[0]?.snapshot;

        if (benchSnapshot === undefined) {
          return yield* Effect.fail(new D1Failed({
            operation: "addon-settlement.readBenchSnapshot",
            cause: new AddonSettlementStoreError({ code: "missing_bench_snapshot", reason: "Bench mark snapshot query returned no row" }),
          }));
        }

        return benchSnapshot;
      }),
      commitAttendance: input => Effect.gen(function* () {
        const stateGuard: SqlGuard = input.stateGuard.kind === "collecting"
          ? { sql: "lease_token = ? AND state = 'collecting' AND upload_generation = ?", values: [input.stateGuard.lease, input.stateGuard.generation] }
          : { sql: "state = 'settled' AND upload_generation = ?", values: [input.stateGuard.generation] };

        const commitGuard: SqlGuard = { sql: COMMIT_SQL, values: [input.raidId, input.commit] };

        const statements = yield* tryD1("addon-settlement.commitAttendance.build", async () => {
          const finish = input.lateGeneration === null
            ? closeCommitStatement(db, input.raidId, input.commit, null)
            : db.prepare("UPDATE addon_raid_settlements SET late_read_generation = MAX(late_read_generation, ?), commit_token = NULL WHERE raid_id = ? AND commit_token = ?")
              .bind(input.lateGeneration, input.raidId, input.commit);

          return [
            db.prepare(`UPDATE addon_raid_settlements SET commit_token = ?
        WHERE raid_id = ? AND ${stateGuard.sql} AND ${ACTIVE_RAID_SQL} AND (${BENCH_SNAPSHOT_SQL}) = ?`)
              .bind(input.commit, input.raidId, ...stateGuard.values, input.raidId, input.raidId, input.benchSnapshot),
            db.prepare(`DELETE FROM attendance WHERE raid_id = ? AND source = 'addon' AND ${RECOUNTABLE_ATTENDANCE_SQL} AND member_id NOT IN (SELECT value FROM json_each(?)) AND ${COMMIT_SQL}`)
              .bind(input.raidId, input.onlineIds, JSON.stringify(input.drafts.map(draft => draft.memberId)), input.raidId, input.commit),
            ...input.drafts.map(draft => attendanceWriteStatement(db, draft, input.raidId, input.officer, input.now, commitGuard, input.onlineIds)),
            finish,
          ];
        });

        const results = yield* runD1Batch(db, "addon-settlement.commitAttendance", batchRequired, statements);

        return { committed: results[0]?.success === true && results[0].meta.changes === 1, count: statements.length };
      }),
      advanceLateReadGeneration: (raidId, generation) => Effect.gen(function* () {
        yield* buildAndRunD1Batch(db, "addon-settlement.advanceLateReadGeneration", batchRequired, () => [
          db.prepare("UPDATE addon_raid_settlements SET late_read_generation = ? WHERE raid_id = ? AND state = 'settled' AND upload_generation = ? AND late_read_generation < ?")
            .bind(generation, raidId, generation, generation),
        ]);
      }),
      closeOptionalRaid: (raidId, lease, commit, now) => Effect.gen(function* () {
        const [closed] = yield* buildAndRunD1Batch(db, "addon-settlement.closeOptionalRaid", batchRequired, () => [
          db.prepare(`UPDATE addon_raid_settlements SET state = 'settled', settled_at = ?, updated_at = ?, late_read_generation = upload_generation, commit_token = ?
          WHERE raid_id = ? AND lease_token = ? AND state = 'collecting' AND EXISTS (SELECT 1 FROM raids WHERE id = ? AND is_optional = 1)`)
            .bind(now, now, commit, raidId, lease, raidId),
          clearAddonAttendanceStatement(db, raidId, commit),
          closeCommitStatement(db, raidId, commit, null),
        ]);

        return closed?.meta.changes === 1;
      }),
      closeSettledRaid: input => Effect.gen(function* () {
        yield* buildAndRunD1Batch(db, "addon-settlement.closeSettledRaid", batchRequired, () => [
          db.prepare(`UPDATE addon_raid_settlements SET state = 'settled', settled_at = ?, commit_token = ?, updated_at = ?,
          late_read_generation = CASE WHEN EXISTS (SELECT 1 FROM addon_events WHERE raid_id = ? AND CAST(strftime('%s', received_at) AS INTEGER) > ?) THEN late_read_generation ELSE ? END
        WHERE raid_id = ? AND lease_token = ? AND state = 'collecting' AND (SELECT COUNT(*) FROM addon_awards WHERE raid_id = ?) = ?
          AND ${NO_NEW_ON_TIME_EVENT_SQL}
          AND upload_generation = ?
          AND EXISTS (SELECT 1 FROM raids WHERE id = ? AND is_optional = 0 AND (status = 'cancelled') = ?)
          AND (? IS NULL OR (${BENCH_SNAPSHOT_SQL}) = ?)`)
            .bind(input.now, input.commit, input.now, input.raidId, input.deadline, input.generation, input.raidId, input.lease, input.raidId, input.outcomesCount, input.raidId, input.evidenceRowid, input.deadline, input.generation, input.raidId, input.cancelled ? 1 : 0, input.benchSnapshot, input.raidId, input.benchSnapshot),
          ...(input.cancelled ? [clearAddonAttendanceStatement(db, input.raidId, input.commit)] : []),
          ...(input.summaryJob === null ? [] : [jobRowStatement(db, input.summaryJob, input.now, { sql: COMMIT_SQL, values: [input.raidId, input.commit] })]),
          ...(input.noticeJob === null ? [] : [jobRowStatement(db, input.noticeJob, input.now, { sql: COMMIT_SQL, values: [input.raidId, input.commit] })]),
          closeCommitStatement(db, input.raidId, input.commit, null),
        ]);
      }),
      hasProtectedAttendance: (raidId, memberId, onlineIds) => tryD1("addon-settlement.hasProtectedAttendance", async () =>
        await db.prepare(`SELECT 1 AS ok WHERE EXISTS (SELECT 1 FROM attendance WHERE raid_id = ? AND member_id = ? AND source = 'addon' AND NOT ${RECOUNTABLE_ATTENDANCE_SQL})`)
          .bind(raidId, memberId, onlineIds).first() !== null),
      commitBenchRecount: (raidId, memberId, facts) => Effect.gen(function* () {
        const plan = buildBenchRecountParts(db, raidId, memberId, facts);

        if (!plan.recounted) return false;

        const guard = plan.settlementGuard;

        const [current] = yield* buildAndRunD1Batch(db, "addon-settlement.commitBenchRecount", batchRequired, () => [
          db.prepare(`SELECT 1 AS ok WHERE ${guard.sql}`).bind(...guard.values),
          ...plan.statements(),
        ]);

        return current?.results?.length === 1;
      }),
    }));
  }
}
