import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  DischargedWithdrawalOutcomeSchema,
  SIGNUP_OBLIGATION_PENDING,
  SignupObligationState,
  dischargeDecision,
  withdrawalOutcomeOf,
  type DischargedWithdrawalOutcome,
  type WithdrawalOutcome,
} from "@tiger/core/lifecycle/signup-obligation";
import { sqlStateList } from "@tiger/core/lifecycle/table";
import { positiveInt, strictFields } from "@tiger/core/schema";
import { changeEventSignup, type EventAttendee, type GuildEvent, type SignupRemovalReason } from "./events-domain.ts";
import { receiptSource, type WithdrawSource } from "./raid-signup-evidence.ts";

export interface SignupOwnerSql {
  exec<Row extends { readonly [column: string]: string | number | null }>(query: string, ...bindings: (string | number | null)[]): { toArray(): Row[] };
  transactionSync?<Result>(closure: () => Result): Result;
}

export interface SignupOperation {
  readonly id: string;
  readonly digest: string;
}

export interface SignupCharacterSelection {
  readonly raidId: number;
  readonly characterId: number;
  readonly seenConfirmedProposals: readonly string[];
}

export interface SignupCallOptions {
  readonly operation?: SignupOperation | undefined;
  readonly source?: WithdrawSource | undefined;
  readonly replayOnly?: boolean | undefined;
  readonly character?: SignupCharacterSelection | undefined;
}

export interface PendingSignupWithdrawal {
  readonly decisionSeq: number;
  readonly eventId: string;
  readonly eventVersion: number;
  readonly memberId: string;
  readonly decidedAt: string;
  readonly hadPlace: boolean;
  readonly joinedAt: string | null;
  readonly eventOptional: boolean | null;
  readonly source: WithdrawSource | null;
}

export interface PendingSignupCharacter {
  readonly decisionSeq: number;
  readonly eventId: string;
  readonly eventVersion: number;
  readonly raidId: number;
  readonly memberId: string;
  readonly characterId: number;
  readonly optionId: string;
  readonly status: "confirmed" | "waiting";
  readonly decidedAt: string;
  readonly seenConfirmedProposals: readonly string[];
}

export interface SignupReceiptSeat {
  readonly optionId: string;
  readonly status: "confirmed" | "waiting";
  readonly joinedAt: string;
  readonly sequence: number;
}

export type SignupReceipt =
  | {
    readonly outcome: "applied";
    readonly decisionSeq: number;
    readonly eventVersion: number;
    readonly changed: boolean;
    readonly optionLabel: string | null;
    readonly unofficial: boolean;
    readonly previous: SignupReceiptSeat | null;
    readonly after: SignupReceiptSeat | null;
    readonly withdrawalOutcome?: WithdrawalOutcome | undefined;
  }
  | {
    readonly outcome: "refused";
    readonly decisionSeq: number;
    readonly eventVersion: number;
    readonly changed: false;
    readonly error: string;
    readonly status: 400 | 403 | 404 | 409 | 410;
  };

export type SignupOperationConflict = "key_conflict";

export type EventSignupChange =
  | {
    readonly event: GuildEvent;
    readonly receipt?: SignupReceipt | undefined;
    readonly replayed?: boolean | undefined;
    readonly decisionSeq?: number | undefined;
    readonly withdrawalOutcome?: WithdrawalOutcome | undefined;
  }
  | {
    readonly error: string;
    readonly status: 400 | 403 | 404 | 409 | 410;
    readonly conflict?: SignupOperationConflict | undefined;
    readonly receipt?: SignupReceipt | undefined;
    readonly replayed?: boolean | undefined;
  };

export interface SignupDecisionInput {
  readonly memberId: string;
  readonly displayName: string;
  readonly optionId: string | null;
  readonly now: string;
  readonly roles: readonly string[];
  readonly reason: SignupRemovalReason | undefined;
  readonly replaceReply: string | undefined;
  readonly operation: SignupOperation | undefined;
  readonly source?: WithdrawSource | undefined;
  readonly character?: SignupCharacterSelection | undefined;
  readonly replayOnly?: boolean | undefined;
  readonly recordWithdrawalObligation?: boolean | undefined;
}

export interface SignupOwnerAdapter {
  readonly sql: SignupOwnerSql;
  readonly isDeleting: () => boolean;
  readonly readEvent: () => GuildEvent | null;
  readonly withEffectiveOptional: (event: GuildEvent) => GuildEvent;
  readonly saveEvent: (original: GuildEvent, effective: GuildEvent, updated: GuildEvent) => void;
  readonly updateRaidMarkers?: ((memberId: string, optionId: string | null, now: string, reason: SignupRemovalReason | undefined, hadAttendeeBefore: boolean) => void) | undefined;
}

export const SIGNUP_OPERATION_CONFLICT_ERROR = "This command id was used for another command.";

export const INVALID_SIGNUP_OPERATION_ERROR = "Invalid signup operation identity.";

export const SIGNUP_OPERATION_NOT_FOUND_ERROR = "Signup operation not found.";

export const INVALID_SIGNUP_CHARACTER_ERROR = "Invalid signup character selection.";

const INVALID_WITHDRAW_SOURCE_ERROR = "Invalid withdrawal source.";

const DELETING_ERROR = "This run was deleted or is being deleted.";

const NOT_FOUND_ERROR = "Event not found.";

const DEFAULT_OBLIGATION_LIMIT = 100;

const PENDING_OBLIGATION_STATUS_SQL = sqlStateList([SIGNUP_OBLIGATION_PENDING]);

const bit = Schema.Literals([0, 1]);

export const trimmedId = (max: number) => Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(max),
  Schema.makeFilter(value => value.trim() === value),
);

const seenConfirmedProposalsSchema = Schema.Array(Schema.String.check(Schema.isMinLength(1)));

const receiptSeatSchema = Schema.Struct({
  optionId: Schema.String,
  status: Schema.Literals(["confirmed", "waiting"]),
  joinedAt: Schema.String,
  sequence: Schema.Int,
});

const decodeSignupOperationOption = Schema.decodeUnknownOption(Schema.Struct({
  id: trimmedId(160),
  digest: trimmedId(128),
}), strictFields);

const decodeReceiptSourceOption = Schema.decodeUnknownOption(receiptSource);

const decodeSeenConfirmedProposals = Schema.decodeUnknownSync(seenConfirmedProposalsSchema);

const decodeSignupCharacterOption = Schema.decodeUnknownOption(Schema.Struct({
  raidId: positiveInt,
  characterId: positiveInt,
  seenConfirmedProposals: seenConfirmedProposalsSchema,
}), strictFields);

const decodeAppliedPayload = Schema.decodeUnknownSync(Schema.Struct({
  optionLabel: Schema.NullOr(Schema.String),
  unofficial: Schema.Boolean,
  previous: Schema.NullOr(receiptSeatSchema),
  after: Schema.NullOr(receiptSeatSchema),
}), strictFields);

const decodeRefusedPayload = Schema.decodeUnknownSync(Schema.Struct({
  error: Schema.String,
  status: Schema.Literals([400, 403, 404, 409, 410]),
}), strictFields);

const decodeReceiptRow = Schema.decodeUnknownSync(Schema.Struct({
  digest: Schema.String,
  decision_seq: positiveInt,
  event_version: positiveInt,
  outcome: Schema.Literals(["applied", "refused"]),
  changed: bit,
  payload: Schema.String,
  obligation_status: Schema.NullOr(SignupObligationState),
  obligation_outcome: Schema.NullOr(DischargedWithdrawalOutcomeSchema),
  obligation_had_place: Schema.NullOr(bit),
}), strictFields);

const decodeSequenceRow = Schema.decodeUnknownSync(Schema.Struct({
  last_seq: positiveInt,
}), strictFields);

const decodePendingObligationRow = Schema.decodeUnknownSync(Schema.Struct({
  decision_seq: positiveInt,
  event_id: Schema.String,
  event_version: positiveInt,
  member_id: Schema.String,
  decided_at: Schema.String,
  had_place: bit,
  joined_at: Schema.NullOr(Schema.String),
  event_optional: Schema.NullOr(bit),
  source: Schema.NullOr(receiptSource),
}), strictFields);

const decodeObligationStatusRow = Schema.decodeUnknownSync(Schema.Struct({
  had_place: bit,
  status: SignupObligationState,
  keep_outcome: bit,
}), strictFields);

const decodePendingCharacterRow = Schema.decodeUnknownSync(Schema.Struct({
  decision_seq: positiveInt,
  event_id: Schema.String,
  event_version: positiveInt,
  raid_id: positiveInt,
  member_id: Schema.String,
  character_id: positiveInt,
  option_id: Schema.String,
  status: Schema.Literals(["confirmed", "waiting"]),
  decided_at: Schema.String,
  seen_confirmed_proposals: Schema.String,
}), strictFields);

type ReceiptLookup =
  | { readonly kind: "missing" }
  | { readonly kind: "conflict" }
  | { readonly kind: "found"; readonly receipt: SignupReceipt };

export function ensureSignupOwnerSchema(sql: SignupOwnerSql): void {
  sql.exec("CREATE TABLE IF NOT EXISTS event_signup_sequence (id INTEGER PRIMARY KEY CHECK (id = 1), last_seq INTEGER NOT NULL CHECK (last_seq >= 0))");
  sql.exec("CREATE TABLE IF NOT EXISTS event_signup_receipts (member_id TEXT NOT NULL, operation_id TEXT NOT NULL, digest TEXT NOT NULL, decision_seq INTEGER NOT NULL UNIQUE CHECK (decision_seq > 0), event_version INTEGER NOT NULL CHECK (event_version > 0), outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'refused')), changed INTEGER NOT NULL CHECK (changed IN (0, 1)), payload TEXT NOT NULL, PRIMARY KEY (member_id, operation_id))");
  sql.exec("CREATE INDEX IF NOT EXISTS event_signup_changed_receipts ON event_signup_receipts (member_id, decision_seq DESC) WHERE outcome = 'applied' AND changed = 1");
  sql.exec("CREATE TABLE IF NOT EXISTS event_signup_obligations (decision_seq INTEGER PRIMARY KEY CHECK (decision_seq > 0), kind TEXT NOT NULL CHECK (kind IN ('raid_withdrawal')), event_id TEXT NOT NULL, event_version INTEGER NOT NULL CHECK (event_version > 0), member_id TEXT NOT NULL, decided_at TEXT NOT NULL, had_place INTEGER NOT NULL CHECK (had_place IN (0, 1)), joined_at TEXT, event_optional INTEGER CHECK (event_optional IS NULL OR event_optional IN (0, 1)), source TEXT CHECK (source IS NULL OR source IN ('raid_card', 'command', 'reminder', 'chat', 'website', 'activity', 'addon')), status TEXT NOT NULL CHECK (status IN ('pending', 'discharged')), outcome TEXT CHECK (outcome IS NULL OR outcome IN ('released', 'unchanged')), keep_outcome INTEGER NOT NULL CHECK (keep_outcome IN (0, 1)))");
  sql.exec("CREATE INDEX IF NOT EXISTS event_signup_obligations_pending ON event_signup_obligations (status, decision_seq) WHERE status = 'pending'");
  sql.exec("CREATE TABLE IF NOT EXISTS event_signup_character_work (decision_seq INTEGER PRIMARY KEY CHECK (decision_seq > 0), event_id TEXT NOT NULL, event_version INTEGER NOT NULL CHECK (event_version > 0), raid_id INTEGER NOT NULL CHECK (raid_id > 0), member_id TEXT NOT NULL, character_id INTEGER NOT NULL CHECK (character_id > 0), option_id TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('confirmed', 'waiting')), decided_at TEXT NOT NULL, seen_confirmed_proposals TEXT NOT NULL)");
  sql.exec("CREATE INDEX IF NOT EXISTS event_signup_character_work_member ON event_signup_character_work (member_id, decision_seq)");
  sql.exec("CREATE TABLE IF NOT EXISTS event_signup_member_seq (member_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL CHECK (last_seq > 0))");
}

export function purgeSignupOwnerData(sql: SignupOwnerSql): void {
  sql.exec("DELETE FROM event_signup_character_work");
  sql.exec("DELETE FROM event_signup_obligations");
  sql.exec("DELETE FROM event_signup_member_seq");
  sql.exec("DELETE FROM event_signup_receipts");
  sql.exec("DELETE FROM event_signup_sequence");
}

function runAtomic<Result>(sql: SignupOwnerSql, closure: () => Result): Result {
  return sql.transactionSync === undefined ? closure() : sql.transactionSync(closure);
}

function parseOperation(operation: SignupOperation): SignupOperation | null {
  return Option.getOrNull(decodeSignupOperationOption(operation));
}

function parseSource(source: WithdrawSource): WithdrawSource | null {
  return Option.getOrNull(decodeReceiptSourceOption(source));
}

function parseCharacter(character: SignupCharacterSelection): SignupCharacterSelection | null {
  const parsed = decodeSignupCharacterOption(character);

  if (Option.isNone(parsed)) return null;

  return {
    raidId: parsed.value.raidId,
    characterId: parsed.value.characterId,
    seenConfirmedProposals: [...new Set(parsed.value.seenConfirmedProposals)],
  };
}

export function isValidSignupCharacter(character: SignupCharacterSelection): boolean {
  return Option.isSome(decodeSignupCharacterOption(character));
}

function seatOf(attendee: EventAttendee | undefined): SignupReceiptSeat | null {
  if (attendee === undefined) return null;

  return {
    optionId: attendee.optionId,
    status: attendee.status,
    joinedAt: attendee.joinedAt,
    sequence: attendee.sequence,
  };
}

function lookupReceipt(sql: SignupOwnerSql, memberId: string, operation: SignupOperation): ReceiptLookup {
  const raw = sql.exec<{
    digest: string;
    decision_seq: number;
    event_version: number;
    outcome: string;
    changed: number;
    payload: string;
    obligation_status: string | null;
    obligation_outcome: string | null;
    obligation_had_place: number | null;
  }>(
    "SELECT r.digest, r.decision_seq, r.event_version, r.outcome, r.changed, r.payload, o.status AS obligation_status, o.outcome AS obligation_outcome, o.had_place AS obligation_had_place FROM event_signup_receipts AS r LEFT JOIN event_signup_obligations AS o ON o.decision_seq = r.decision_seq WHERE r.member_id = ? AND r.operation_id = ?",
    memberId,
    operation.id,
  ).toArray()[0];

  if (raw === undefined) return { kind: "missing" };
  const row = decodeReceiptRow(raw);

  if (row.digest !== operation.digest) return { kind: "conflict" };

  if (row.outcome === "refused") {
    const body = decodeRefusedPayload(JSON.parse(row.payload));

    return {
      kind: "found",
      receipt: {
        outcome: "refused",
        decisionSeq: row.decision_seq,
        eventVersion: row.event_version,
        changed: false,
        error: body.error,
        status: body.status,
      },
    };
  }

  const body = decodeAppliedPayload(JSON.parse(row.payload));
  const hadPlace = row.obligation_had_place === null ? null : row.obligation_had_place === 1;
  const withdrawalOutcome = withdrawalOutcomeOf(row.obligation_status, row.obligation_outcome, hadPlace);

  const baseReceipt: SignupReceipt = {
    outcome: "applied",
    decisionSeq: row.decision_seq,
    eventVersion: row.event_version,
    changed: row.changed === 1,
    optionLabel: body.optionLabel,
    unofficial: body.unofficial,
    previous: body.previous,
    after: body.after,
  };

  return {
    kind: "found",
    receipt: withdrawalOutcome === undefined ? baseReceipt : { ...baseReceipt, withdrawalOutcome },
  };
}

function nextDecisionSeq(sql: SignupOwnerSql): number {
  sql.exec("INSERT INTO event_signup_sequence (id, last_seq) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET last_seq = last_seq + 1");
  const row = sql.exec<{ last_seq: number }>("SELECT last_seq FROM event_signup_sequence WHERE id = 1").toArray()[0];

  return decodeSequenceRow(row).last_seq;
}

function recordMemberDecisionSeq(sql: SignupOwnerSql, memberId: string, decisionSeq: number): void {
  sql.exec(
    "INSERT INTO event_signup_member_seq (member_id, last_seq) VALUES (?, ?) ON CONFLICT(member_id) DO UPDATE SET last_seq = MAX(event_signup_member_seq.last_seq, excluded.last_seq)",
    memberId,
    decisionSeq,
  );
}

function storeReceipt(sql: SignupOwnerSql, memberId: string, operation: SignupOperation, receipt: SignupReceipt): void {
  const payload = receipt.outcome === "applied"
    ? JSON.stringify({
      optionLabel: receipt.optionLabel,
      unofficial: receipt.unofficial,
      previous: receipt.previous,
      after: receipt.after,
    })
    : JSON.stringify({ error: receipt.error, status: receipt.status });

  sql.exec(
    "INSERT INTO event_signup_receipts (member_id, operation_id, digest, decision_seq, event_version, outcome, changed, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    memberId,
    operation.id,
    operation.digest,
    receipt.decisionSeq,
    receipt.eventVersion,
    receipt.outcome,
    receipt.changed ? 1 : 0,
    payload,
  );
}

function replayResult(event: GuildEvent, receipt: SignupReceipt): EventSignupChange {
  if (receipt.outcome === "refused") {
    return { error: receipt.error, status: receipt.status, receipt, replayed: true };
  }

  return receipt.withdrawalOutcome === undefined
    ? { event, receipt, replayed: true }
    : { event, receipt, replayed: true, withdrawalOutcome: receipt.withdrawalOutcome };
}

function conflictResult(): EventSignupChange {
  return { error: SIGNUP_OPERATION_CONFLICT_ERROR, status: 409, conflict: "key_conflict" };
}

export function memberDecisionSeq(sql: SignupOwnerSql, memberId: string): number | null {
  const row = sql.exec<{ last_seq: number }>(
    `SELECT last_seq FROM event_signup_member_seq WHERE member_id = ?
     UNION ALL
     SELECT decision_seq AS last_seq FROM event_signup_receipts
     WHERE member_id = ? AND outcome = 'applied' AND changed = 1
     ORDER BY last_seq DESC LIMIT 1`,
    memberId,
    memberId,
  ).toArray()[0];

  return row === undefined ? null : decodeSequenceRow(row).last_seq;
}

export function hasPendingSignupObligations(sql: SignupOwnerSql): boolean {
  return sql.exec<{ pending: number }>(
    `SELECT 1 AS pending FROM event_signup_obligations WHERE status = ${PENDING_OBLIGATION_STATUS_SQL} LIMIT 1`,
  ).toArray().length > 0;
}

export function listPendingSignupObligations(
  sql: SignupOwnerSql,
  limit = DEFAULT_OBLIGATION_LIMIT,
): readonly PendingSignupWithdrawal[] {
  const rows = sql.exec<{
    decision_seq: number;
    event_id: string;
    event_version: number;
    member_id: string;
    decided_at: string;
    had_place: number;
    joined_at: string | null;
    event_optional: number | null;
    source: string | null;
  }>(
    `SELECT decision_seq, event_id, event_version, member_id, decided_at, had_place, joined_at, event_optional, source FROM event_signup_obligations WHERE status = ${PENDING_OBLIGATION_STATUS_SQL} ORDER BY decision_seq ASC LIMIT ?`,
    limit,
  ).toArray();

  return rows.map(raw => {
    const row = decodePendingObligationRow(raw);

    return {
      decisionSeq: row.decision_seq,
      eventId: row.event_id,
      eventVersion: row.event_version,
      memberId: row.member_id,
      decidedAt: row.decided_at,
      hadPlace: row.had_place === 1,
      joinedAt: row.joined_at,
      eventOptional: row.event_optional === null ? null : row.event_optional === 1,
      source: row.source,
    };
  });
}

export function dischargeSignupObligation(
  sql: SignupOwnerSql,
  decisionSeq: number,
  released: boolean,
): DischargedWithdrawalOutcome | null {
  return runAtomic(sql, () => {
    const raw = sql.exec<{ had_place: number; status: string; keep_outcome: number }>(
      "SELECT had_place, status, keep_outcome FROM event_signup_obligations WHERE decision_seq = ?",
      decisionSeq,
    ).toArray()[0];

    const row = raw === undefined ? null : decodeObligationStatusRow(raw);

    const decision = dischargeDecision(
      row === null
        ? null
        : {
          status: row.status,
          hadPlace: row.had_place === 1,
          keepOutcome: row.keep_outcome === 1,
        },
      released,
    );

    if (decision.action === "noop") return null;

    if (decision.action === "keep") {
      sql.exec(
        `UPDATE event_signup_obligations SET status = ${sqlStateList([decision.nextStatus])}, outcome = ? WHERE decision_seq = ? AND status = ${PENDING_OBLIGATION_STATUS_SQL}`,
        decision.outcome,
        decisionSeq,
      );
    } else {
      sql.exec(
        `DELETE FROM event_signup_obligations WHERE decision_seq = ? AND status = ${PENDING_OBLIGATION_STATUS_SQL}`,
        decisionSeq,
      );
    }

    return decision.outcome;
  });
}

export function hasPendingSignupCharacters(sql: SignupOwnerSql): boolean {
  return sql.exec<{ pending: number }>(
    "SELECT 1 AS pending FROM event_signup_character_work LIMIT 1",
  ).toArray().length > 0;
}

export function listPendingSignupCharacters(
  sql: SignupOwnerSql,
  limit = DEFAULT_OBLIGATION_LIMIT,
  afterSeq = 0,
): readonly PendingSignupCharacter[] {
  const rows = sql.exec<{
    decision_seq: number;
    event_id: string;
    event_version: number;
    raid_id: number;
    member_id: string;
    character_id: number;
    option_id: string;
    status: string;
    decided_at: string;
    seen_confirmed_proposals: string;
  }>(
    "SELECT decision_seq, event_id, event_version, raid_id, member_id, character_id, option_id, status, decided_at, seen_confirmed_proposals FROM event_signup_character_work WHERE decision_seq > ? ORDER BY decision_seq ASC LIMIT ?",
    afterSeq,
    limit,
  ).toArray();

  return rows.map(raw => {
    const row = decodePendingCharacterRow(raw);

    return {
      decisionSeq: row.decision_seq,
      eventId: row.event_id,
      eventVersion: row.event_version,
      raidId: row.raid_id,
      memberId: row.member_id,
      characterId: row.character_id,
      optionId: row.option_id,
      status: row.status,
      decidedAt: row.decided_at,
      seenConfirmedProposals: decodeSeenConfirmedProposals(JSON.parse(row.seen_confirmed_proposals)),
    };
  });
}

export function clearSignupCharacter(sql: SignupOwnerSql, decisionSeq: number): boolean {
  return runAtomic(sql, () => {
    const exists = sql.exec<{ found: number }>(
      "SELECT 1 AS found FROM event_signup_character_work WHERE decision_seq = ?",
      decisionSeq,
    ).toArray().length > 0;

    if (!exists) return false;
    sql.exec("DELETE FROM event_signup_character_work WHERE decision_seq = ?", decisionSeq);

    return true;
  });
}

export function peekSignupReplay(adapter: Pick<SignupOwnerAdapter, "sql" | "isDeleting" | "readEvent">, memberId: string, operation: SignupOperation): EventSignupChange | null {
  const parsed = parseOperation(operation);

  if (parsed === null) return { error: INVALID_SIGNUP_OPERATION_ERROR, status: 400 };

  if (adapter.isDeleting()) return { error: DELETING_ERROR, status: 410 };
  const event = adapter.readEvent();

  if (event === null) return null;
  const found = lookupReceipt(adapter.sql, memberId, parsed);

  if (found.kind === "missing") return null;

  return found.kind === "conflict" ? conflictResult() : replayResult(event, found.receipt);
}

export function applySignupDecision(adapter: SignupOwnerAdapter, input: SignupDecisionInput): EventSignupChange {
  const parsed = input.operation === undefined ? undefined : parseOperation(input.operation);

  if (parsed === null) return { error: INVALID_SIGNUP_OPERATION_ERROR, status: 400 };

  if (input.replayOnly === true) {
    if (parsed === undefined) return { error: INVALID_SIGNUP_OPERATION_ERROR, status: 400 };
    const existing = peekSignupReplay(adapter, input.memberId, parsed);

    return existing ?? { error: SIGNUP_OPERATION_NOT_FOUND_ERROR, status: 404, replayed: false };
  }

  const parsedSource = input.source === undefined ? undefined : parseSource(input.source);

  if (parsedSource === null) return { error: INVALID_WITHDRAW_SOURCE_ERROR, status: 400 };

  const parsedCharacter = input.character === undefined ? undefined : parseCharacter(input.character);

  if (parsedCharacter === null) return { error: INVALID_SIGNUP_CHARACTER_ERROR, status: 400 };

  return runAtomic(adapter.sql, () => {
    if (adapter.isDeleting()) return { error: DELETING_ERROR, status: 410 };
    const event = adapter.readEvent();

    if (event === null) return { error: NOT_FOUND_ERROR, status: 404 };

    if (parsed !== undefined) {
      const found = lookupReceipt(adapter.sql, input.memberId, parsed);

      if (found.kind === "conflict") return conflictResult();

      if (found.kind === "found") return replayResult(event, found.receipt);
    }

    const effective = adapter.withEffectiveOptional(event);
    const prior = event.attendees.find(attendee => attendee.memberId === input.memberId);
    const changed = changeEventSignup(effective, input.memberId, input.displayName, input.optionId, input.now, input.roles, input.reason, input.replaceReply);

    if (!("event" in changed)) {
      if (parsed === undefined) return changed;

      const receipt: SignupReceipt = {
        outcome: "refused",
        decisionSeq: nextDecisionSeq(adapter.sql),
        eventVersion: event.version,
        changed: false,
        error: changed.error,
        status: changed.status,
      };

      storeReceipt(adapter.sql, input.memberId, parsed, receipt);

      return { ...changed, receipt, replayed: false };
    }

    const mutated = changed.event !== effective;
    const isOfficialRaid = changed.event.kind === "raid" && !changed.event.unofficial;
    const after = changed.event.attendees.find(attendee => attendee.memberId === input.memberId);

    const needsWithdrawalObligation = input.optionId === null
      && input.reason === undefined
      && input.recordWithdrawalObligation === true
      && isOfficialRaid;

    const needsCharacterWork = parsed !== undefined
      && parsedCharacter !== undefined
      && input.optionId !== null
      && input.reason === undefined
      && isOfficialRaid
      && after !== undefined;

    if (mutated) adapter.saveEvent(event, effective, changed.event);

    const decisionSeq = parsed !== undefined || mutated || needsWithdrawalObligation
      ? nextDecisionSeq(adapter.sql)
      : undefined;

    if (decisionSeq !== undefined && (mutated || needsWithdrawalObligation || needsCharacterWork)) {
      recordMemberDecisionSeq(adapter.sql, input.memberId, decisionSeq);
      adapter.sql.exec(
        "DELETE FROM event_signup_character_work WHERE member_id = ? AND decision_seq < ?",
        input.memberId,
        decisionSeq,
      );
    }

    let withdrawalOutcome: WithdrawalOutcome | undefined;

    if (needsWithdrawalObligation && decisionSeq !== undefined) {
      const hadPlace = prior !== undefined;
      const eventOptional = effective.optional === undefined ? null : effective.optional ? 1 : 0;

      adapter.sql.exec(
        `INSERT INTO event_signup_obligations (decision_seq, kind, event_id, event_version, member_id, decided_at, had_place, joined_at, event_optional, source, status, outcome, keep_outcome) VALUES (?, 'raid_withdrawal', ?, ?, ?, ?, ?, ?, ?, ?, ${PENDING_OBLIGATION_STATUS_SQL}, NULL, ?)`,
        decisionSeq,
        changed.event.id,
        changed.event.version,
        input.memberId,
        input.now,
        hadPlace ? 1 : 0,
        prior?.joinedAt ?? null,
        eventOptional,
        parsedSource ?? null,
        parsed === undefined ? 0 : 1,
      );
      withdrawalOutcome = withdrawalOutcomeOf(SIGNUP_OBLIGATION_PENDING, null, hadPlace);
    }

    if (needsCharacterWork && parsedCharacter !== undefined && decisionSeq !== undefined && after !== undefined) {
      adapter.sql.exec(
        "INSERT INTO event_signup_character_work (decision_seq, event_id, event_version, raid_id, member_id, character_id, option_id, status, decided_at, seen_confirmed_proposals) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        decisionSeq,
        changed.event.id,
        changed.event.version,
        parsedCharacter.raidId,
        input.memberId,
        parsedCharacter.characterId,
        after.optionId,
        after.status,
        input.now,
        JSON.stringify(parsedCharacter.seenConfirmedProposals),
      );
    }

    if (adapter.updateRaidMarkers !== undefined && changed.event.kind === "raid") {
      adapter.updateRaidMarkers(input.memberId, input.optionId, input.now, input.reason, prior !== undefined);
    }

    if (parsed === undefined || decisionSeq === undefined) {
      if (input.recordWithdrawalObligation === true && isOfficialRaid && decisionSeq !== undefined) {
        return withdrawalOutcome === undefined
          ? { event: changed.event, decisionSeq }
          : { event: changed.event, decisionSeq, withdrawalOutcome };
      }

      return changed;
    }

    const optionLabel = after === undefined
      ? null
      : changed.event.options.find(option => option.id === after.optionId)?.label ?? after.optionId;

    const baseReceipt: SignupReceipt = {
      outcome: "applied",
      decisionSeq,
      eventVersion: changed.event.version,
      changed: mutated,
      optionLabel,
      unofficial: changed.event.unofficial,
      previous: seatOf(prior),
      after: seatOf(after),
    };

    const receipt: SignupReceipt = withdrawalOutcome === undefined ? baseReceipt : { ...baseReceipt, withdrawalOutcome };

    storeReceipt(adapter.sql, input.memberId, parsed, receipt);

    return withdrawalOutcome === undefined
      ? { event: changed.event, receipt, replayed: false }
      : { event: changed.event, receipt, replayed: false, withdrawalOutcome };
  });
}
