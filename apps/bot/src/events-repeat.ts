import { DISCORD_SNOWFLAKE_PATTERN } from "@tiger/core/discord-id";
import type { EventRefusalStatus, OwnerRefusalStatus } from "./capabilities/event-refusal.ts";
import { EventId, isEventId } from "./capabilities/events-inputs.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { EventRepeatStore, type RepeatRow } from "./stores/event-repeat-store.ts";
import { applicationDigest } from "./application-security.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import type { EventActionCause, EventOwnerFailure } from "./events-access.ts";
import type {
  EventCreateRepeatFinishRequest,
  EventCreateRefusalReason,
} from "./capabilities/event-create.ts";
import { eventRepeatRule, decodeEventInput, decodeEventInputOption, eventOccurrences, type EventInput } from "./events-domain.ts";
import type { EventNamespace } from "./events-object.ts";

export const EVENT_REPEAT_BATCH_LIMIT = 4;

export const EVENT_REPEAT_OCCURRENCE_LIMIT = 8;

export const EVENT_REPEAT_RECONCILE_INTERVAL_MS = 5 * 60_000;

export const EVENT_REPEAT_ERROR_BACKOFF_MS = 60_000;

export const EVENT_REPEAT_RETENTION_MS = 30 * 86_400_000;

export const EVENT_REPEAT_WRITE_LEASE_MS = 45_000;

export const EVENT_REPEAT_LEASE_RENEW_STEP_MS = 15_000;

const LIST_LIMIT = 50;

const PRUNE_LIMIT = 100;

export const KEY_CONFLICT_MESSAGE = "This request key was already used for another event.";

const DISMISSED_KEY_MESSAGE = "This incomplete repeating event was dismissed. Reload the form.";

export const REPEAT_EXPIRED_MESSAGE = "Only part of the repeating event was saved before its start time passed. The remaining occurrences were not created.";

export const REPEAT_DELETED_MESSAGE = "This run was deleted or is being deleted. Use a new request key.";

export const REPEAT_IN_PROGRESS_MESSAGE = "Another request is currently saving this repeating event. Wait a moment and try again.";

const LEASE_EXPIRED_MESSAGE = "This repeating event save timed out before it finished. Retry to complete any remaining occurrences.";

const LEASE_LOST_MESSAGE = "This repeating event changed before it finished saving. Reload and try again.";

const NOT_FOUND_MESSAGE = "The incomplete repeating event could not be found.";

const INVALID_WRITER_MESSAGE = "The repeating event writer identity is invalid.";

type OccurrenceState = "u" | "s" | "m" | "d" | "c";

export type EventRepeatStatus =
  | "pending"
  | "retry_required"
  | "completed"
  | "expired"
  | "deleted"
  | "conflict"
  | "dismissed";

export type EventRepeatListScope = "open" | "all";

export interface EventRepeatSummary {
  readonly id: string;
  readonly firstEventId: string;
  readonly creatorId: string;
  readonly channelId: string;
  readonly title: string | null;
  readonly firstStartsAt: string;
  readonly repeat: NonNullable<EventInput["repeat"]> | null;
  readonly status: EventRepeatStatus;
  readonly totalCount: number;
  readonly savedCount: number;
  readonly missingCount: number;
  readonly unknownCount: number;
  readonly deletedCount: number;
  readonly conflictCount: number;
  readonly occurrenceIds: readonly string[];
  readonly canRetry: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EventRepeatResume {
  readonly id: string;
  readonly keyDigest: string;
  readonly inputDigest: string;
  readonly occurrenceIds: readonly string[];
}

export interface EventRepeatClaim {
  readonly id: string;
  readonly totalCount: number;
  readonly keyDigest: string;
  readonly inputDigest: string;
  readonly inserted: boolean;
  readonly resumed: boolean;
  readonly firstStartsAt: string;
  readonly leaseOwner: string | null;
}

export interface EventRepeatRecord {
  readonly id: string;
  readonly creatorId: string;
  readonly channelId: string;
  readonly keyDigest: string;
  readonly inputDigest: string;
  readonly inputJson: string | null;
  readonly occurrenceIds: readonly string[];
  readonly states: readonly OccurrenceState[];
  readonly totalCount: number;
  readonly savedCount: number;
  readonly missingCount: number;
  readonly scanIndex: number;
  readonly firstStartsAt: string;
  readonly status: EventRepeatStatus;
  readonly reconcileDueAt: number | null;
  readonly leaseOwner: string | null;
  readonly leaseUntil: number | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BeginEventRepeatRequest {
  readonly actorId: string;
  readonly key: string;
  readonly input: EventInput;
  readonly occurrenceIds: readonly string[];
  readonly now: string;
  readonly resume?: EventRepeatResume | undefined;
}

export type EventRepeatCause = EventActionCause;

export type BeginEventRepeatResult =
  | { readonly kind: "ok"; readonly claim: EventRepeatClaim }
  | { readonly kind: "denied"; readonly status: EventRefusalStatus; readonly reason: EventCreateRefusalReason; readonly message: string }
  | { readonly kind: "unavailable"; readonly cause: EventRepeatCause };

export interface EventRepeatWriter {
  readonly batchId: string;
  readonly leaseOwner: string;
  readonly resumed: boolean;
}

export interface ConfirmEventRepeatOccurrenceRequest {
  readonly writer: EventRepeatWriter;
  readonly eventId: string;
  readonly creatorId: string;
  readonly channelId: string;
  readonly nowMs: number;
  readonly readNowMs?: (() => number) | undefined;
}

export type ConfirmEventRepeatResult =
  | { readonly kind: "ok" }
  | { readonly kind: "denied"; readonly status: OwnerRefusalStatus; readonly reason: EventCreateRefusalReason; readonly message: string }
  | { readonly kind: "unavailable"; readonly cause: EventRepeatCause };

export type LoadedRepeatRetryInput =
  | { readonly kind: "ok"; readonly input: EventInput; readonly resume: EventRepeatResume }
  | { readonly kind: "corrupt"; readonly message: string };

export type DismissEventRepeatResult =
  | { readonly kind: "dismissed" }
  | { readonly kind: "not_found" }
  | { readonly kind: "completed" }
  | { readonly kind: "in_progress" };

export interface EventRepeatMaintenanceResult {
  readonly scannedBatches: number;
  readonly peekedOccurrences: number;
  readonly prunedRows: number;
}

const decodeOccurrenceIds = Schema.decodeUnknownSync(
  Schema.Array(EventId).check(Schema.isMinLength(2), Schema.isMaxLength(52)),
);

const decodeInputSummaryOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  title: Schema.String,
  repeat: eventRepeatRule,
})));

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

function isActiveStatus(status: EventRepeatStatus): boolean {
  return status === "pending" || status === "retry_required";
}

function parseStates(raw: string, totalCount: number): readonly OccurrenceState[] {
  if (raw.length !== totalCount) throw new Error("Occurrence state length mismatch.");
  const states: OccurrenceState[] = [];

  for (const char of raw) {
    if (char === "u" || char === "s" || char === "m" || char === "d" || char === "c") {
      states.push(char);
    } else {
      throw new Error("Invalid occurrence state marker.");
    }
  }

  return states;
}

function countStates(states: readonly OccurrenceState[]) {
  const counts = { saved: 0, missing: 0, unknown: 0, deleted: 0, conflict: 0 };

  const increment = {
    s: () => { counts.saved += 1; },
    m: () => { counts.missing += 1; },
    u: () => { counts.unknown += 1; },
    d: () => { counts.deleted += 1; },
    c: () => { counts.conflict += 1; },
  } as const satisfies Record<OccurrenceState, () => void>;

  for (const state of states) {
    increment[state]();
  }

  return counts;
}

function parseRecord(raw: RepeatRow): EventRepeatRecord {
  const occurrenceIds = decodeOccurrenceIds(JSON.parse(raw.occurrence_ids_json));

  if (occurrenceIds.length !== raw.total_count || occurrenceIds[0] !== raw.id || new Set(occurrenceIds).size !== occurrenceIds.length) {
    throw new Error("Occurrence ID list does not match the repeat batch record.");
  }

  if ((raw.lease_owner === null) !== (raw.lease_until === null)) {
    throw new Error("Repeat batch lease columns are inconsistent.");
  }

  const states = parseStates(raw.occurrence_states, raw.total_count);

  return {
    id: raw.id,
    creatorId: raw.creator_id,
    channelId: raw.channel_id,
    keyDigest: raw.key_digest,
    inputDigest: raw.input_digest,
    inputJson: raw.input_json,
    occurrenceIds,
    states,
    totalCount: raw.total_count,
    savedCount: raw.saved_count,
    missingCount: raw.missing_count,
    scanIndex: raw.scan_index,
    firstStartsAt: raw.first_starts_at,
    status: raw.status,
    reconcileDueAt: raw.reconcile_due_at,
    leaseOwner: raw.lease_owner,
    leaseUntil: raw.lease_until,
    revision: raw.revision,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function canonicalizeInput(input: EventInput) {
  const parsed = decodeEventInput(input);

  return { parsed, json: JSON.stringify(parsed) };
}

function canonicalIso(now: string) {
  const ms = Date.parse(now);

  if (!Number.isFinite(ms)) throw new RangeError("Timestamp is invalid.");

  return { iso: new Date(ms).toISOString(), ms };
}

function repeatTime(now: string, operation: string) {
  try {
    return canonicalIso(now);
  } catch (cause) {
    return new D1Failed({ operation, cause });
  }
}

function repeatKeyDigest(actorId: string, key: string): Promise<string> {
  return applicationDigest(`event-repeat-key:${actorId}:${key}`);
}

function repeatInputDigest(canonicalJson: string): Promise<string> {
  return applicationDigest(`event-repeat-input:${canonicalJson}`);
}

export async function loadRepeatRetryInput(record: EventRepeatRecord): Promise<LoadedRepeatRetryInput> {
  if (record.inputJson === null) {
    return { kind: "corrupt", message: "The saved repeat event settings are no longer available." };
  }

  if (await repeatInputDigest(record.inputJson) !== record.inputDigest) {
    return { kind: "corrupt", message: "The saved repeat event settings failed an integrity check." };
  }

  let parsedJson: Schema.Json;

  try {
    parsedJson = decodeJson(JSON.parse(record.inputJson, (key, value) => key === "__proto__" ? undefined : value));
  } catch {
    return { kind: "corrupt", message: "The saved repeat event settings could not be parsed." };
  }

  const parsed = decodeEventInputOption(parsedJson);

  if (Option.isNone(parsed) || parsed.value.repeat === null || parsed.value.repeat.count !== record.totalCount) {
    return { kind: "corrupt", message: "The saved repeat event settings are incomplete." };
  }

  return {
    kind: "ok",
    input: parsed.value,
    resume: {
      id: record.id,
      keyDigest: record.keyDigest,
      inputDigest: record.inputDigest,
      occurrenceIds: record.occurrenceIds,
    },
  };
}

export function summarizeEventRepeatCreate(record: EventRepeatRecord, actorId: string, now: string): EventRepeatSummary {
  const { ms: nowMs } = canonicalIso(now);
  const firstStartsMs = Date.parse(record.firstStartsAt);
  const pastStart = Number.isFinite(firstStartsMs) && firstStartsMs <= nowMs;
  const effectiveStatus: EventRepeatStatus = isActiveStatus(record.status) && pastStart ? "expired" : record.status;
  const counts = countStates(record.states);

  const summary = record.inputJson === null ? undefined : Option.getOrUndefined(decodeInputSummaryOption(record.inputJson));

  return {
    id: record.id,
    firstEventId: record.id,
    creatorId: record.creatorId,
    channelId: record.channelId,
    title: summary?.title ?? null,
    firstStartsAt: record.firstStartsAt,
    repeat: summary?.repeat ?? null,
    status: effectiveStatus,
    totalCount: record.totalCount,
    savedCount: counts.saved,
    missingCount: counts.missing,
    unknownCount: counts.unknown,
    deletedCount: counts.deleted,
    conflictCount: counts.conflict,
    occurrenceIds: record.occurrenceIds,
    canRetry: isActiveStatus(effectiveStatus)
      && record.creatorId === actorId
      && (record.leaseUntil === null || record.leaseUntil <= nowMs),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function selectRawRow(id: string): Effect.Effect<EventRepeatRecord | null, D1Failed, EventRepeatStore> {
  return Effect.gen(function* () {
    const raw = yield* Effect.flatMap(EventRepeatStore, store => store.readRawRow(id));

    if (raw === null) return null;

    return yield* Effect.try({
      try: () => parseRecord(raw),
      catch: cause => new D1Failed({ operation: "event-repeat.parseRecord", cause }),
    });
  });
}

const decodeRepeatWriterOption = Schema.decodeUnknownOption(Schema.Struct({
  batchId: EventId,
  leaseOwner: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(64),
    Schema.makeFilter(value => value.trim() === value),
  ),
  resumed: Schema.Boolean,
}), strictFields);

interface RepeatOccurrenceScope {
  readonly eventId: string;
  readonly creatorId: string;
  readonly channelId: string;
}

type DeniedRepeatResult = {
  readonly kind: "denied";
  readonly status: OwnerRefusalStatus;
  readonly reason: EventCreateRefusalReason;
  readonly message: string;
};

function hasLiveLease(record: EventRepeatRecord, nowMs: number): boolean {
  return record.leaseUntil !== null && record.leaseUntil > nowMs;
}

function matchesIdentity(
  record: EventRepeatRecord,
  actorId: string,
  keyDigest: string,
  inputDigest: string,
  channelId: string,
  occurrenceIds: readonly string[],
): boolean {
  return record.creatorId === actorId
    && record.keyDigest === keyDigest
    && record.inputDigest === inputDigest
    && record.channelId === channelId
    && sameIds(record.occurrenceIds, occurrenceIds);
}

function classifyBlockedStatus(status: EventRepeatStatus, resumed: boolean): DeniedRepeatResult | null {
  if (status === "dismissed") return { kind: "denied", status: 409, reason: "conflict", message: DISMISSED_KEY_MESSAGE };

  if (!resumed) return null;

  if (status === "expired") return { kind: "denied", status: 400, reason: "invalid", message: REPEAT_EXPIRED_MESSAGE };

  if (status === "deleted") return { kind: "denied", status: 410, reason: "gone", message: REPEAT_DELETED_MESSAGE };

  if (status === "conflict") return { kind: "denied", status: 409, reason: "key_conflict", message: KEY_CONFLICT_MESSAGE };

  return null;
}

function releaseLease(id: string, leaseOwner: string, nowIso: string, dueNowMs?: number): Effect.Effect<void, D1Failed, EventRepeatStore> {
  return Effect.flatMap(EventRepeatStore, store => store.releaseLease(id, leaseOwner, nowIso, dueNowMs ?? null));
}

type AuthoritativeCheck = "matches" | "no" | { readonly unavailable: EventOwnerFailure };

async function firstOccurrenceMatches(
  objects: EventNamespace,
  firstEventId: string,
  firstOccurrence: EventInput,
  actorId: string,
): Promise<AuthoritativeCheck> {
  try {
    const stub = objects.getByName(firstEventId);

    if (stub.peekCreate === undefined) return "no";
    const peeked = await stub.peekCreate(firstEventId, firstOccurrence, actorId);

    if (peeked === null || "error" in peeked) return "no";
    const { event } = peeked;

    return event.id === firstEventId && event.creatorId === actorId && event.channelId === firstOccurrence.channelId && event.seriesId === undefined
      ? "matches"
      : "no";
  } catch (cause) {
    if (cause instanceof LeaseLost) throw cause;

    return { unavailable: { kind: "owner", cause } };
  }
}

interface ValidatedBeginRequest {
  readonly firstEventId: string;
  readonly canonical: { readonly parsed: EventInput; readonly json: string };
  readonly firstOccurrence: EventInput;
  readonly now: { readonly iso: string; readonly ms: number };
}

interface PreparedBeginRequest extends ValidatedBeginRequest {
  readonly keyDigest: string;
  readonly inputDigest: string;
}

function validateBeginSync(
  request: BeginEventRepeatRequest,
): { readonly kind: "ok"; readonly value: ValidatedBeginRequest } | Extract<BeginEventRepeatResult, { readonly kind: "denied" }> {
  const firstEventId = request.occurrenceIds[0];

  if (firstEventId === undefined || request.occurrenceIds.length < 2 || request.occurrenceIds.length > 52) {
    return { kind: "denied", status: 400, reason: "invalid", message: "The repeating event requires 2 to 52 occurrences." };
  }

  const uniqueIds = new Set(request.occurrenceIds);

  if (uniqueIds.size !== request.occurrenceIds.length || request.occurrenceIds.some(id => !isEventId(id))) {
    return { kind: "denied", status: 400, reason: "invalid", message: "The repeating event identifiers are invalid." };
  }

  try {
    const canonical = canonicalizeInput(request.input);
    const expanded = eventOccurrences(canonical.parsed);
    const firstOccurrence = expanded[0];

    if (firstOccurrence === undefined || expanded.length !== request.occurrenceIds.length) {
      return { kind: "denied", status: 400, reason: "invalid", message: "The repeating event count does not match its schedule." };
    }

    const now = canonicalIso(request.now);

    return { kind: "ok", value: { firstEventId, canonical, firstOccurrence, now } };
  } catch {
    return { kind: "denied", status: 400, reason: "invalid", message: "A repeat date has an invalid or repeated local time. Check the dates and time zone." };
  }
}

async function prepareBeginDigests(
  request: BeginEventRepeatRequest,
  validated: ValidatedBeginRequest,
): Promise<{ readonly kind: "ok"; readonly value: PreparedBeginRequest } | Extract<BeginEventRepeatResult, { readonly kind: "denied" }>> {
  const keyDigest = request.resume === undefined
    ? await repeatKeyDigest(request.actorId, request.key)
    : request.resume.keyDigest;

  const inputDigest = await repeatInputDigest(validated.canonical.json);

  if (request.resume !== undefined) {
    if (request.resume.id !== validated.firstEventId || request.resume.inputDigest !== inputDigest || !sameIds(request.resume.occurrenceIds, request.occurrenceIds)) {
      return { kind: "denied", status: 409, reason: "key_conflict", message: KEY_CONFLICT_MESSAGE };
    }
  }

  return { kind: "ok", value: { ...validated, keyDigest, inputDigest } };
}

function executeBeginEventRepeatCreate(
  objects: EventNamespace,
  request: BeginEventRepeatRequest,
  prepared: PreparedBeginRequest,
): Effect.Effect<BeginEventRepeatResult, D1Failed, EventRepeatStore> {
  const { firstEventId, canonical, firstOccurrence, now, keyDigest, inputDigest } = prepared;
  const totalCount = request.occurrenceIds.length;
  const batch = { id: firstEventId, totalCount, keyDigest, inputDigest };
  const initialStates = "u".repeat(totalCount);
  const idsJson = JSON.stringify(request.occurrenceIds);
  const resumed = request.resume !== undefined;
  const leaseOwner = crypto.randomUUID();
  const leaseUntil = now.ms + EVENT_REPEAT_WRITE_LEASE_MS;

  return Effect.gen(function* () {
    const store = yield* EventRepeatStore;

    if (!resumed) {
      const inserted = yield* store.insertIgnore({
        id: firstEventId,
        creatorId: request.actorId,
        channelId: canonical.parsed.channelId,
        keyDigest,
        inputDigest,
        inputJson: canonical.json,
        occurrenceIdsJson: idsJson,
        occurrenceStates: initialStates,
        totalCount,
        firstStartsAt: canonical.parsed.startsAt,
        leaseOwner,
        leaseUntil,
        nowIso: now.iso,
      });

      if (inserted) {
        return { kind: "ok" as const, claim: { ...batch, inserted: true, resumed: false, firstStartsAt: canonical.parsed.startsAt, leaseOwner } };
      }
    }

    const existing = yield* selectRawRow(firstEventId);

    if (existing === null) {
      return resumed
        ? { kind: "denied" as const, status: 404 as const, reason: "not_found" as const, message: NOT_FOUND_MESSAGE }
        : { kind: "unavailable" as const, cause: new Error("Repeat creation record disappeared after insert.") };
    }

    if (!matchesIdentity(existing, request.actorId, keyDigest, inputDigest, canonical.parsed.channelId, request.occurrenceIds)) {
      const canVerifyPreMigration = !resumed
        && existing.creatorId === request.actorId
        && existing.keyDigest === keyDigest
        && existing.savedCount === 0
        && (isActiveStatus(existing.status) || existing.status === "conflict");

      if (canVerifyPreMigration) {
        const verified = yield* tryD1("event-repeat.firstOccurrenceMatches", () => firstOccurrenceMatches(objects, firstEventId, firstOccurrence, request.actorId));

        if (verified !== "no" && verified !== "matches") {
          return { kind: "unavailable" as const, cause: verified.unavailable };
        }

        if (verified === "matches") {
          const states = `s${"u".repeat(totalCount - 1)}`;

          const replaced = yield* store.replacePreMigration({
            id: firstEventId,
            revision: existing.revision,
            channelId: canonical.parsed.channelId,
            inputDigest,
            inputJson: canonical.json,
            occurrenceIdsJson: idsJson,
            occurrenceStates: states,
            totalCount,
            firstStartsAt: canonical.parsed.startsAt,
            leaseOwner,
            leaseUntil,
            nowIso: now.iso,
            nowMs: now.ms,
          });

          if (replaced) {
            return { kind: "ok" as const, claim: { ...batch, inserted: false, resumed: false, firstStartsAt: canonical.parsed.startsAt, leaseOwner } };
          }

          const latest = yield* selectRawRow(firstEventId);

          if (latest?.status === "dismissed") return { kind: "denied" as const, status: 409 as const, reason: "conflict" as const, message: DISMISSED_KEY_MESSAGE };

          if (latest !== null && hasLiveLease(latest, now.ms)) return { kind: "denied" as const, status: 409 as const, reason: "conflict" as const, message: REPEAT_IN_PROGRESS_MESSAGE };

          return { kind: "unavailable" as const, cause: new Error("Repeat creation record changed during pre-migration recovery.") };
        }
      }

      return { kind: "denied" as const, status: 409 as const, reason: "key_conflict" as const, message: KEY_CONFLICT_MESSAGE };
    }

    if (existing.status === "completed") {
      return { kind: "ok" as const, claim: { ...batch, inserted: false, resumed, firstStartsAt: existing.firstStartsAt, leaseOwner: null } };
    }

    const blocked = classifyBlockedStatus(existing.status, resumed);

    if (blocked !== null) return blocked;

    if (hasLiveLease(existing, now.ms)) {
      return { kind: "denied" as const, status: 409 as const, reason: "conflict" as const, message: REPEAT_IN_PROGRESS_MESSAGE };
    }

    const acquired = yield* store.acquireLease({
      id: firstEventId,
      creatorId: request.actorId,
      keyDigest,
      inputDigest,
      channelId: canonical.parsed.channelId,
      resumed,
      leaseOwner,
      leaseUntil,
      nowIso: now.iso,
      nowMs: now.ms,
    });

    if (acquired) {
      return { kind: "ok" as const, claim: { ...batch, inserted: false, resumed, firstStartsAt: existing.firstStartsAt, leaseOwner } };
    }

    const latest = yield* selectRawRow(firstEventId);

    if (latest === null) {
      return resumed
        ? { kind: "denied" as const, status: 404 as const, reason: "not_found" as const, message: NOT_FOUND_MESSAGE }
        : { kind: "unavailable" as const, cause: new Error("Repeat creation record disappeared while acquiring lease.") };
    }

    if (!matchesIdentity(latest, request.actorId, keyDigest, inputDigest, canonical.parsed.channelId, request.occurrenceIds)) {
      return { kind: "denied" as const, status: 409 as const, reason: "key_conflict" as const, message: KEY_CONFLICT_MESSAGE };
    }

    if (latest.status === "completed") {
      return { kind: "ok" as const, claim: { ...batch, inserted: false, resumed, firstStartsAt: latest.firstStartsAt, leaseOwner: null } };
    }

    const latestBlocked = classifyBlockedStatus(latest.status, resumed);

    if (latestBlocked !== null) return latestBlocked;

    return { kind: "denied" as const, status: 409 as const, reason: "conflict" as const, message: REPEAT_IN_PROGRESS_MESSAGE };
  }).pipe(
    Effect.catch(error => error.cause instanceof LeaseLost
      ? Effect.fail(error)
      : Effect.succeed<BeginEventRepeatResult>({ kind: "unavailable", cause: { kind: "store", error } })),
  );
}

export function beginEventRepeatCreate(
  objects: EventNamespace,
  request: BeginEventRepeatRequest,
): Effect.Effect<BeginEventRepeatResult, D1Failed, EventRepeatStore> {
  const validated = validateBeginSync(request);

  if (validated.kind === "denied") return Effect.succeed(validated);

  return Effect.gen(function* () {
    const prepared = yield* tryD1("event-repeat.prepareBegin", () => prepareBeginDigests(request, validated.value));

    if (prepared.kind === "denied") return prepared;

    return yield* executeBeginEventRepeatCreate(objects, request, prepared.value);
  });
}

function classifyDeniedConfirm(
  current: EventRepeatRecord | null,
  leaseOwner: string,
  resumed: boolean,
  nowMs: number,
  scope?: RepeatOccurrenceScope | undefined,
): DeniedRepeatResult {
  if (current === null || current.status === "completed") {
    return { kind: "denied", status: 409, reason: "conflict", message: LEASE_LOST_MESSAGE };
  }

  if (
    scope !== undefined
    && (current.creatorId !== scope.creatorId || current.channelId !== scope.channelId || !current.occurrenceIds.includes(scope.eventId))
  ) {
    return { kind: "denied", status: 409, reason: "conflict", message: LEASE_LOST_MESSAGE };
  }

  const blocked = classifyBlockedStatus(current.status, resumed);

  if (blocked !== null) return blocked;

  const firstStartsMs = Date.parse(current.firstStartsAt);

  if (!Number.isFinite(firstStartsMs) || firstStartsMs <= nowMs) {
    return { kind: "denied", status: 400, reason: "invalid", message: REPEAT_EXPIRED_MESSAGE };
  }

  if (current.leaseOwner === leaseOwner && !hasLiveLease(current, nowMs)) {
    return { kind: "denied", status: 409, reason: "conflict", message: LEASE_EXPIRED_MESSAGE };
  }

  if (current.leaseOwner !== leaseOwner && hasLiveLease(current, nowMs)) {
    return { kind: "denied", status: 409, reason: "conflict", message: REPEAT_IN_PROGRESS_MESSAGE };
  }

  return { kind: "denied", status: 409, reason: "conflict", message: LEASE_LOST_MESSAGE };
}

function runLeaseConfirmUpdate(
  batchId: string,
  leaseOwner: string,
  resumed: boolean,
  nowMs: number,
  nowIso: string,
  scope?: RepeatOccurrenceScope | undefined,
) {
  const nextLeaseUntil = nowMs + EVENT_REPEAT_WRITE_LEASE_MS;
  const renewBefore = nowMs + EVENT_REPEAT_WRITE_LEASE_MS - EVENT_REPEAT_LEASE_RENEW_STEP_MS;

  return Effect.flatMap(EventRepeatStore, store => store.confirmLease({
    batchId,
    leaseOwner,
    resumed,
    nowMs,
    nowIso,
    renewBefore,
    nextLeaseUntil,
    scope,
  }));
}

export function confirmEventRepeatCreate(
  claim: EventRepeatClaim,
  now: string,
): Effect.Effect<ConfirmEventRepeatResult, D1Failed, EventRepeatStore> {
  if (claim.leaseOwner === null) return Effect.succeed({ kind: "ok" });
  const leaseOwner = claim.leaseOwner;

  const currentNow = repeatTime(now, "event-repeat.confirm");

  if (currentNow instanceof D1Failed) {
    return Effect.succeed({ kind: "unavailable", cause: { kind: "store", error: currentNow } });
  }

  const firstStartsMs = Date.parse(claim.firstStartsAt);

  if (!Number.isFinite(firstStartsMs) || firstStartsMs <= currentNow.ms) {
    return Effect.succeed({ kind: "denied", status: 400, reason: "invalid", message: REPEAT_EXPIRED_MESSAGE });
  }

  return Effect.gen(function* () {
    const updated = yield* runLeaseConfirmUpdate(claim.id, leaseOwner, claim.resumed, currentNow.ms, currentNow.iso);

    if (updated.changes === 1) return { kind: "ok" as const };
    const current = yield* selectRawRow(claim.id);

    return classifyDeniedConfirm(current, leaseOwner, claim.resumed, currentNow.ms);
  }).pipe(
    Effect.catch(error => error.cause instanceof LeaseLost
      ? Effect.fail(error)
      : Effect.succeed<ConfirmEventRepeatResult>({ kind: "unavailable", cause: { kind: "store", error } })),
  );
}

export function confirmEventRepeatOccurrence(
  request: ConfirmEventRepeatOccurrenceRequest,
): Effect.Effect<ConfirmEventRepeatResult, D1Failed, EventRepeatStore> {
  if (!Number.isFinite(request.nowMs)) {
    return Effect.succeed({ kind: "unavailable", cause: new RangeError("Timestamp is invalid.") });
  }

  const parsedWriter = decodeRepeatWriterOption(request.writer);

  if (
    Option.isNone(parsedWriter)
    || !isEventId(request.eventId)
    || request.creatorId.trim().length === 0
    || !DISCORD_SNOWFLAKE_PATTERN.test(request.channelId)
  ) {
    return Effect.succeed({ kind: "denied", status: 400, reason: "invalid", message: INVALID_WRITER_MESSAGE });
  }

  const writer = parsedWriter.value;
  const scope: RepeatOccurrenceScope = { eventId: request.eventId, creatorId: request.creatorId, channelId: request.channelId };
  const nowIso = new Date(request.nowMs).toISOString();

  return Effect.gen(function* () {
    const updated = yield* runLeaseConfirmUpdate(writer.batchId, writer.leaseOwner, writer.resumed, request.nowMs, nowIso, scope);
    const readNowMs = request.readNowMs;

    const rawAfterMs = readNowMs === undefined
      ? request.nowMs
      : yield* Effect.try({
          try: () => readNowMs(),
          catch: cause => new D1Failed({ operation: "event-repeat.readNowMs", cause }),
        });

    if (!Number.isFinite(rawAfterMs)) {
      return { kind: "unavailable" as const, cause: new RangeError("Timestamp is invalid.") };
    }

    const afterMs = Math.max(request.nowMs, rawAfterMs);

    if (updated.changes === 1) {
      if (Option.isNone(updated.row)) {
        return { kind: "unavailable" as const, cause: new Error("Repeat lease confirmation returned no lease row.") };
      }

      const firstStartsMs = Date.parse(updated.row.value.first_starts_at);

      if (!Number.isFinite(firstStartsMs) || firstStartsMs <= afterMs) {
        return { kind: "denied" as const, status: 400 as const, reason: "invalid" as const, message: REPEAT_EXPIRED_MESSAGE };
      }

      if (updated.row.value.lease_until <= afterMs) {
        return { kind: "denied" as const, status: 409 as const, reason: "conflict" as const, message: LEASE_EXPIRED_MESSAGE };
      }

      return { kind: "ok" as const };
    }

    const current = yield* selectRawRow(writer.batchId);

    return classifyDeniedConfirm(current, writer.leaseOwner, writer.resumed, afterMs, scope);
  }).pipe(
    Effect.catch(error => error.cause instanceof LeaseLost
      ? Effect.fail(error)
      : Effect.succeed<ConfirmEventRepeatResult>({ kind: "unavailable", cause: { kind: "store", error } })),
  );
}

export function finishEventRepeatCreate(
  claim: EventRepeatClaim,
  request: EventCreateRepeatFinishRequest,
): Effect.Effect<void, D1Failed, EventRepeatStore> {
  if (claim.leaseOwner === null) return Effect.void;
  const parsedNow = repeatTime(request.now, "event-repeat.finish");

  if (parsedNow instanceof D1Failed) return Effect.fail(parsedNow);

  const { iso: nowIso, ms: nowMs } = parsedNow;
  const { leaseOwner } = claim;

  return Effect.gen(function* () {
    const store = yield* EventRepeatStore;

    if (request.kind === "completed") {
      const updated = yield* store.markCompleted("s".repeat(claim.totalCount), claim.totalCount, nowIso, claim.id, leaseOwner);

      if (!updated) yield* releaseLease(claim.id, leaseOwner, nowIso);

      return;
    }

    const isTerminalRefusal = request.failureKind === "refused"
      && (request.refusalStatus === 410 || (request.refusalStatus === 409 && request.refusalReason === "key_conflict"));

    if (request.committedCount === 0 && claim.inserted && (isTerminalRefusal || request.failureKind === "unavailable_evidence")) {
      const deleted = yield* store.deleteUnsaved(claim.id, claim.keyDigest, claim.inputDigest, leaseOwner);

      if (!deleted) yield* releaseLease(claim.id, leaseOwner, nowIso, nowMs);

      return;
    }

    if (isTerminalRefusal) {
      const terminalStatus = request.refusalStatus === 410 ? "deleted" : "conflict";
      const marker = request.refusalStatus === 410 ? "d" : "c";
      const trailing = Math.max(0, claim.totalCount - request.committedCount - 1);
      const states = `${"s".repeat(request.committedCount)}${marker}${"u".repeat(trailing)}`.slice(0, claim.totalCount);

      const updated = yield* store.markTerminal(terminalStatus, states, request.committedCount, nowIso, claim.id, leaseOwner);

      if (!updated) yield* releaseLease(claim.id, leaseOwner, nowIso, nowMs);

      return;
    }

    const uncertain = request.failureKind === "unknown_commit" || request.failureKind === "lost_reply";

    const clampedSaved = Math.max(0, Math.min(request.committedCount, claim.totalCount));
    const states = `${"s".repeat(clampedSaved)}${"u".repeat(claim.totalCount - clampedSaved)}`;

    const updated = yield* store.markRetry(states, clampedSaved, nowMs, nowIso, claim.id, leaseOwner, uncertain);

    if (!uncertain && !updated) yield* releaseLease(claim.id, leaseOwner, nowIso, nowMs);
  }).pipe(
    Effect.catch(error => error.cause instanceof LeaseLost
      ? Effect.fail(error)
      : Effect.sync(() => {
          console.warn(JSON.stringify({ event: "event_repeat", outcome: "finish_update_failed", batchId: claim.id }));
        })),
  );
}

export function getEventRepeatCreate(batchId: string): Effect.Effect<EventRepeatRecord | null, D1Failed, EventRepeatStore> {
  if (!isEventId(batchId)) return Effect.succeed(null);

  return selectRawRow(batchId);
}

export function listEventRepeatCreates(
  actorId: string,
  channelIds: readonly string[],
  scope: EventRepeatListScope,
  now: string,
): Effect.Effect<readonly EventRepeatSummary[], D1Failed, EventRepeatStore> {
  if (channelIds.length === 0) return Effect.succeed([]);
  const parsedNow = repeatTime(now, "event-repeat.list");

  if (parsedNow instanceof D1Failed) return Effect.fail(parsedNow);

  const { iso: nowIso, ms: nowMs } = parsedNow;
  const channelsJson = JSON.stringify(channelIds);

  return Effect.gen(function* () {
    const store = yield* EventRepeatStore;
    const results = yield* scope === "open" ? store.listOpen(channelsJson, nowIso, LIST_LIMIT) : store.listAll(channelsJson, LIST_LIMIT);

    return yield* Effect.try({
      try: () => {
        const summaries: EventRepeatSummary[] = [];

        for (const raw of results) {
          const record = parseRecord(raw);

          if (scope === "open") {
            const firstStartsMs = Date.parse(record.firstStartsAt);

            if (!Number.isFinite(firstStartsMs) || firstStartsMs <= nowMs) continue;
          }

          summaries.push(summarizeEventRepeatCreate(record, actorId, nowIso));
        }

        return summaries;
      },
      catch: cause => new D1Failed({ operation: "event-repeat.listParse", cause }),
    });
  });
}

export function dismissEventRepeatCreate(
  batchId: string,
  now: string,
): Effect.Effect<DismissEventRepeatResult, D1Failed, EventRepeatStore> {
  if (!isEventId(batchId)) return Effect.succeed({ kind: "not_found" });
  const parsedNow = repeatTime(now, "event-repeat.dismiss");

  if (parsedNow instanceof D1Failed) return Effect.fail(parsedNow);

  const { iso: nowIso, ms: nowMs } = parsedNow;

  return Effect.gen(function* () {
    const updated = yield* Effect.flatMap(EventRepeatStore, store => store.dismiss(nowIso, batchId, nowMs));

    if (updated) return { kind: "dismissed" as const };
    const current = yield* selectRawRow(batchId);

    if (current === null) return { kind: "not_found" as const };

    if (current.status === "completed") return { kind: "completed" as const };

    if (current.status === "dismissed") return { kind: "dismissed" as const };

    return { kind: "in_progress" as const };
  });
}

async function peekOneOccurrence(
  objects: EventNamespace,
  record: EventRepeatRecord,
  eventId: string,
  occurrence: EventInput,
): Promise<{ readonly state: OccurrenceState; readonly error: boolean }> {
  try {
    const stub = objects.getByName(eventId);

    if (stub.peekCreate === undefined) return { state: "u", error: true };
    const result = await stub.peekCreate(eventId, occurrence, record.creatorId);

    if (result === null) return { state: "m", error: false };

    if ("error" in result) {
      if (result.status === 410) return { state: "d", error: false };

      if (result.status === 409) return { state: "c", error: false };

      return { state: "u", error: true };
    }

    const { event } = result;

    if (event.id !== eventId || event.creatorId !== record.creatorId || event.channelId !== record.channelId || event.seriesId !== undefined) {
      return { state: "c", error: false };
    }

    return { state: "s", error: false };
  } catch (error) {
    if (error instanceof LeaseLost) throw error;

    return { state: "u", error: true };
  }
}

function deferBatch(id: string, revision: number, dueAt: number, nowIso: string, nowMs: number): Effect.Effect<void, D1Failed, EventRepeatStore> {
  return Effect.flatMap(EventRepeatStore, store => store.deferBatch(dueAt, nowIso, id, revision, nowMs));
}

function reconcileBatch(
  objects: EventNamespace,
  record: EventRepeatRecord,
  nowIso: string,
  nowMs: number,
): Effect.Effect<number, D1Failed, EventRepeatStore> {
  return Effect.gen(function* () {
    const store = yield* EventRepeatStore;
    const loaded = yield* tryD1("event-repeat.loadRetryInput", () => loadRepeatRetryInput(record));

    if (loaded.kind === "corrupt") {
      yield* deferBatch(record.id, record.revision, nowMs + EVENT_REPEAT_ERROR_BACKOFF_MS, nowIso, nowMs);
      console.warn(JSON.stringify({ event: "event_repeat", outcome: "invalid_record", batchId: record.id }));

      return 0;
    }

    const parsed = yield* Effect.result(Effect.try({
      try: () => eventOccurrences(loaded.input),
      catch: () => "invalid" as const,
    }));

    const occurrences = Result.isSuccess(parsed) ? parsed.success : null;

    if (occurrences === null || occurrences.length !== record.totalCount) {
      yield* deferBatch(record.id, record.revision, nowMs + EVENT_REPEAT_ERROR_BACKOFF_MS, nowIso, nowMs);
      console.warn(JSON.stringify({ event: "event_repeat", outcome: "invalid_record", batchId: record.id }));

      return 0;
    }

    const startIndex = record.scanIndex >= record.totalCount ? 0 : record.scanIndex;
    const endIndex = Math.min(startIndex + EVENT_REPEAT_OCCURRENCE_LIMIT, record.totalCount);
    const nextStates: OccurrenceState[] = [...record.states];
    let hadError = false;
    let terminal: "deleted" | "conflict" | null = null;
    let peeked = 0;

    for (let index = startIndex; index < endIndex; index += 1) {
      const eventId = record.occurrenceIds[index];
      const occurrence = occurrences[index];

      if (eventId === undefined || occurrence === undefined) break;
      const checked = yield* tryD1("event-repeat.peekOccurrence", () => peekOneOccurrence(objects, record, eventId, occurrence));

      peeked += 1;
      nextStates[index] = checked.state;

      if (checked.error) hadError = true;

      if (checked.state === "d") {
        terminal = "deleted";
        break;
      }

      if (checked.state === "c") {
        terminal = "conflict";
        break;
      }
    }

    const counts = countStates(nextStates);
    const statesText = nextStates.join("");
    const sweepFinished = terminal === null && endIndex >= record.totalCount;

    if (terminal === null && counts.deleted > 0) terminal = "deleted";
    else if (terminal === null && counts.conflict > 0) terminal = "conflict";

    if (terminal !== null) {
      yield* store.reconcileTerminal(terminal, statesText, counts.saved, counts.missing, nowIso, record.id, record.revision, nowMs);

      return peeked;
    }

    if (sweepFinished && counts.saved === record.totalCount) {
      yield* store.reconcileCompleted(statesText, counts.saved, nowIso, record.id, record.revision, nowMs);

      return peeked;
    }

    if (sweepFinished && counts.unknown === 0 && !hadError) {
      const firstStartsMs = Date.parse(record.firstStartsAt);

      if (Number.isFinite(firstStartsMs) && firstStartsMs <= nowMs) {
        yield* store.reconcileExpired(statesText, counts.saved, counts.missing, nowIso, record.id, record.revision, nowMs);

        return peeked;
      }

      const nextDue = Number.isFinite(firstStartsMs)
        ? Math.min(firstStartsMs, nowMs + EVENT_REPEAT_RECONCILE_INTERVAL_MS)
        : nowMs + EVENT_REPEAT_RECONCILE_INTERVAL_MS;

      yield* store.reconcileRetry(statesText, counts.saved, counts.missing, nextDue, nowIso, record.id, record.revision, nowMs);

      return peeked;
    }

    const nextStatus: EventRepeatStatus = counts.missing > 0 ? "retry_required" : record.status;
    const nextScanIndex = sweepFinished ? 0 : endIndex;
    const nextDue = hadError || sweepFinished ? nowMs + EVENT_REPEAT_ERROR_BACKOFF_MS : nowMs;

    yield* store.reconcileProgress(nextStatus, statesText, counts.saved, counts.missing, nextScanIndex, nextDue, nowIso, record.id, record.revision, nowMs);

    return peeked;
  });
}

export function runEventRepeatMaintenance(
  objects: EventNamespace,
  now: string,
): Effect.Effect<EventRepeatMaintenanceResult, D1Failed, EventRepeatStore> {
  const parsedNow = repeatTime(now, "event-repeat.maintenance");

  if (parsedNow instanceof D1Failed) return Effect.fail(parsedNow);

  const { iso: nowIso, ms: nowMs } = parsedNow;
  const cutoffIso = new Date(nowMs - EVENT_REPEAT_RETENTION_MS).toISOString();

  return Effect.gen(function* () {
    const store = yield* EventRepeatStore;

    const prunedRows = yield* store.prune(nowMs, cutoffIso, PRUNE_LIMIT).pipe(
      Effect.catch(error => error.cause instanceof LeaseLost
        ? Effect.fail(error)
        : Effect.sync(() => {
            console.warn(JSON.stringify({ event: "event_repeat", outcome: "prune_failed" }));

            return 0;
          })),
    );

    const due = yield* store.listDue(nowMs, EVENT_REPEAT_BATCH_LIMIT).pipe(
      Effect.map(rows => ({ ok: true as const, rows })),
      Effect.catch(error => error.cause instanceof LeaseLost
        ? Effect.fail(error)
        : Effect.sync(() => {
            console.warn(JSON.stringify({ event: "event_repeat", outcome: "due_query_failed" }));

            return { ok: false as const };
          })),
    );

    if (!due.ok) return { scannedBatches: 0, peekedOccurrences: 0, prunedRows };

    let scannedBatches = 0;
    let peekedOccurrences = 0;

    for (const parsedRaw of due.rows) {
      scannedBatches += 1;

      if (Option.isNone(parsedRaw)) {
        console.warn(JSON.stringify({ event: "event_repeat", outcome: "invalid_record" }));
        continue;
      }

      const raw = parsedRaw.value;

      peekedOccurrences += yield* Effect.try({
        try: () => parseRecord(raw),
        catch: cause => new D1Failed({ operation: "event-repeat.parseRecord", cause }),
      }).pipe(
        Effect.flatMap(record => reconcileBatch(objects, record, nowIso, nowMs)),
        Effect.catch(error => {
          if (error.cause instanceof LeaseLost) return Effect.fail(error);

          return deferBatch(raw.id, raw.revision, nowMs + EVENT_REPEAT_ERROR_BACKOFF_MS, nowIso, nowMs).pipe(
            Effect.catch(deferError => deferError.cause instanceof LeaseLost ? Effect.fail(deferError) : Effect.void),
            Effect.andThen(Effect.sync(() => {
              console.warn(JSON.stringify({ event: "event_repeat", outcome: "retry_pending", batchId: raw.id }));

              return 0;
            })),
          );
        }),
      );
    }

    return { scannedBatches, peekedOccurrences, prunedRows };
  });
}
