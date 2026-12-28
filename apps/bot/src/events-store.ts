import type { EditOperation, EditReceipt, EditResult } from "./capabilities/event-edit-receipt.ts";
import type { PostOnceScanProgress } from "@tiger/core/discord";
import type { PostOnceAttempt } from "@tiger/core/lifecycle/post-once";
import {
  canBeginEventRemoval,
  canExpireUnconfirmedEvent,
  canTransitionEventStatus,
  cardAttemptStartedAt,
  cardKeyNames,
  cardStateOf,
  cardUnconfirmedVersion,
  cardWrites,
  deletionSqlValue,
  EventDeletionState,
  eventStatusOf,
  isCardPosted,
  parsePositiveCardNumber,
  stepCard,
  stepEventStatus,
  type CardKeySlot,
  type CardState,
  type StoredCardKeys,
} from "@tiger/core/lifecycle/event-delivery";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { positiveInt, strictFields } from "@tiger/core/schema";
import { decodeEventInput, decodeEventInputOption, decodeEventInputStrippedOption, decodeEventSnapshot, editGuildEvent, eventInputFields, seatRoster, type RosterSeat, type EventInput, type GuildEvent, type EventChange, type EventRemoval, type SignupRemovalReason } from "./events-domain.ts";
import {
  applySignupDecision,
  clearSignupCharacter,
  dischargeSignupObligation,
  ensureSignupOwnerSchema,
  hasPendingSignupCharacters,
  hasPendingSignupObligations,
  listPendingSignupCharacters,
  listPendingSignupObligations,
  memberDecisionSeq,
  peekSignupReplay,
  purgeSignupOwnerData,
  type EventSignupChange,
  type PendingSignupCharacter,
  type PendingSignupWithdrawal,
  type SignupCharacterSelection,
  type SignupOperation,
  type SignupOwnerSql,
  trimmedId,
} from "./events-signup-owner.ts";
import type { DischargedWithdrawalOutcome } from "@tiger/core/lifecycle/signup-obligation";
import type { WithdrawSource } from "./raid-signup-evidence.ts";

export type EventSql = SignupOwnerSql;

export interface EventEditOperation extends EditOperation {
  readonly memberId: string;
}

export interface EventEditCallOptions {
  readonly operation?: EventEditOperation | undefined;
}

export type EventEditReceipt = EditReceipt;

export type EventEditChange = EditResult<GuildEvent>;

export const EDIT_OPERATION_CONFLICT_ERROR = "This command id was used for another command.";

export const INVALID_EDIT_OPERATION_ERROR = "Invalid edit operation identity.";

export interface SeededEventContext {
  readonly optional?: boolean | undefined;
  readonly replaceReply?: string | undefined;
  readonly operation?: SignupOperation | undefined;
  readonly editOperation?: EventEditOperation | undefined;
  readonly source?: WithdrawSource | undefined;
  readonly character?: SignupCharacterSelection | undefined;
  readonly replayOnly?: boolean | undefined;
  readonly updateRaidMarkers?: boolean | undefined;
  readonly clearedPublishAt?: boolean | undefined;
}

function withSeededOptional(event: GuildEvent, seeded: SeededEventContext | undefined): GuildEvent {
  return event.kind === "raid" && !event.unofficial && event.optional === undefined && seeded?.optional !== undefined
    ? { ...event, optional: seeded.optional }
    : event;
}

const DELETING_CREATE_ERROR = "This run was deleted or is being deleted. Use a new request key.";

const DELETING_EDIT_ERROR = "This run was deleted or is being deleted.";

const KEY_CONFLICT_ERROR = "This request key was already used for another event.";

const CLEARED_PUBLISH_EDIT_KEY = "cleared-publish-edit";

const PEEK_TABLE_QUERY = "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('event_deletion', 'event_state', 'event_posts', 'event_edit_receipts')";

const decodeClearedPublishEditOption = Schema.decodeUnknownOption(Schema.Struct({
  eventId: Schema.String,
  expectedVersion: positiveInt,
  savedVersion: positiveInt,
  savedPublishAt: Schema.String,
  input: Schema.String,
}), strictFields);

const decodeEditOperationOption = Schema.decodeUnknownOption(Schema.Struct({
  memberId: trimmedId(128),
  id: trimmedId(160),
  digest: trimmedId(128),
}), strictFields);

const decodeEditReceiptPayload = Schema.decodeUnknownSync(Schema.Struct({
  eventId: Schema.String.check(Schema.isMinLength(1)),
  startsAt: Schema.String.check(Schema.isMinLength(1)),
  endsAt: Schema.String.check(Schema.isMinLength(1)),
  timeZone: Schema.String.check(Schema.isMinLength(1)),
}), strictFields);

const decodeEditReceipt = Schema.decodeUnknownSync(Schema.Struct({
  digest: Schema.String,
  event_version: positiveInt,
  outcome: Schema.Literal("applied"),
  payload: Schema.String,
}), strictFields);

const decodeDeliveredVersion = Schema.decodeUnknownSync(Schema.Struct({
  delivered_version: Schema.Finite,
}));

type EditReplayHit = { readonly event: GuildEvent; readonly receipt: EventEditReceipt; readonly replayed: true };

type EditReplayLookup = EditReplayHit | { readonly error: string; readonly status: 409; readonly conflict: "key_conflict" };

export type EventEditPeek =
  | (EditReplayHit & { readonly quiet: boolean })
  | Extract<EventEditChange, { readonly error: string }>;

type DeletionState = EventDeletionState | null;

export type CardApplyEvent =
  | { readonly type: "attemptStarted"; readonly now: number }
  | { readonly type: "answered" }
  | { readonly type: "refused" }
  | { readonly type: "noAnswer"; readonly version: number }
  | { readonly type: "recovered" }
  | { readonly type: "officerConfirmed" }
  | { readonly type: "officerReposts" }
  | { readonly type: "gone" };

export interface CardApplyResult {
  readonly state: CardState;
  readonly nonce: string | null;
}

const CARD_KEY_SLOTS: readonly CardKeySlot[] = ["card", "posted", "attempt", "nonce", "unconfirmed"];

const BEGIN_REMOVAL_SQL = `INSERT OR IGNORE INTO event_deletion (id, state) VALUES (1, ${deletionSqlValue("beginRemoval")})`;

const FINISH_REMOVAL_SQL = `UPDATE event_deletion SET state = ${deletionSqlValue("finishRemoval")} WHERE id = 1`;

const decodeDeletionStateOption = Schema.decodeUnknownOption(EventDeletionState);

type PostRefReader = (key: string) => string | null;

export type EventCreatePeek =
  | { readonly event: GuildEvent; readonly quiet: boolean }
  | Extract<EventChange, { readonly error: string }>;

const decodePublishAt = Schema.decodeUnknownSync(Schema.Struct({ publishAt: eventInputFields.publishAt }));

function canonicalEventInput(input: EventInput) {
  const parsed = decodeEventInput(input);

  return { parsed, json: JSON.stringify(parsed) };
}

function readPostRef(sql: EventSql, key: string): string | null {
  return sql.exec<{ result_ref: string }>("SELECT result_ref FROM event_posts WHERE job_key = ?", key).toArray()[0]?.result_ref ?? null;
}

function readDeletion(sql: EventSql): DeletionState {
  const row = sql.exec<{ state: string }>("SELECT state FROM event_deletion WHERE id = 1").toArray()[0];

  return row === undefined ? null : Option.getOrNull(decodeDeletionStateOption(row.state));
}

function readCardPosted(postRef: PostRefReader, id: string): boolean {
  const keys = cardKeyNames(id);

  return postRef(keys.posted) !== null || postRef(keys.card) !== null;
}

function readCardUnconfirmed(postRef: PostRefReader, id: string): number | null {
  return parsePositiveCardNumber(postRef(cardKeyNames(id).unconfirmed));
}

function readEventSnapshot(sql: EventSql, postRef: PostRefReader): GuildEvent | null {
  const row = sql.exec<{ snapshot: string; delivered_version: number }>("SELECT snapshot, delivered_version FROM event_state WHERE id = 1").toArray()[0];

  if (row === undefined) return null;
  const { seriesId, ...saved } = decodeEventSnapshot(JSON.parse(row.snapshot));
  const event: GuildEvent = { ...saved, deliveryStatus: saved.status === "draft" ? "draft" : row.delivered_version >= saved.version ? "posted" : "pending", cardPosted: readCardPosted(postRef, saved.id) };
  const unconfirmed = readCardUnconfirmed(postRef, saved.id) !== null;
  const withMark: GuildEvent = unconfirmed ? { ...event, cardUnconfirmed: true } : event;

  return seriesId === undefined ? withMark : { ...withMark, seriesId };
}

function peekTables(sql: EventSql): Set<string> {
  return new Set(sql.exec<{ name: string }>(PEEK_TABLE_QUERY).toArray().map(row => row.name));
}

function parseEditOperation(operation: EventEditOperation): EventEditOperation | null {
  return Option.getOrNull(decodeEditOperationOption(operation));
}

export function peekEventCreate(sql: EventSql, id: string, input: EventInput, creatorId: string, seriesId?: string): EventCreatePeek | null {
  const tables = peekTables(sql);

  if (tables.has("event_deletion") && readDeletion(sql) !== null) return { error: DELETING_CREATE_ERROR, status: 410 };
  const { parsed, json } = canonicalEventInput(input);

  if (!tables.has("event_state")) return null;
  const initial = sql.exec<{ initial_input: string }>("SELECT initial_input FROM event_state WHERE id = 1").toArray()[0];

  if (initial === undefined) return null;

  if (JSON.stringify(decodeEventInput(JSON.parse(initial.initial_input))) !== json) {
    return { error: KEY_CONFLICT_ERROR, status: 409 };
  }

  const postRef: PostRefReader = tables.has("event_posts") ? key => readPostRef(sql, key) : () => null;
  const saved = readEventSnapshot(sql, postRef);

  if (saved === null) return null;

  if (saved.id !== id || saved.creatorId !== creatorId || saved.channelId !== parsed.channelId || saved.seriesId !== seriesId) {
    return { error: KEY_CONFLICT_ERROR, status: 409 };
  }

  return { event: saved, quiet: postRef("quiet-first-post") !== null };
}

function omitOptional(event: GuildEvent): GuildEvent {
  if (event.optional === undefined) return event;
  const { optional: _optional, ...rest } = event;

  return rest;
}

function normalizeOptional(input: EventInput): EventInput {
  return input.kind === "raid" && !input.unofficial ? input : { ...input, optional: false };
}

function matchesClearedPublishEdit(
  postRef: PostRefReader,
  event: GuildEvent,
  input: EventInput,
  expectedVersion: number,
): boolean {
  if (input.publishAt !== null || event.publishAt === null || event.version !== expectedVersion + 1) return false;
  const raw = postRef(CLEARED_PUBLISH_EDIT_KEY);

  if (raw === null) return false;
  let parsedReceipt: ReturnType<typeof decodeClearedPublishEditOption>;

  try { parsedReceipt = decodeClearedPublishEditOption(JSON.parse(raw)); }
  catch { return false; }

  if (Option.isNone(parsedReceipt)) return false;
  const receipt = parsedReceipt.value;
  const canonical = decodeEventInputOption(input);

  if (Option.isNone(canonical)) return false;

  if (
    receipt.eventId !== event.id
    || receipt.expectedVersion !== expectedVersion
    || receipt.savedVersion !== event.version
    || receipt.savedPublishAt !== event.publishAt
    || receipt.input !== JSON.stringify(canonical.value)
  ) {
    return false;
  }

  const currentSource = canonical.value.optional === undefined && canonical.value.kind === "raid" && !canonical.value.unofficial
    ? omitOptional(event)
    : event;

  const current = decodeEventInputStrippedOption({ ...currentSource, publishAt: null });

  return Option.isSome(current)
    && JSON.stringify(normalizeOptional(current.value)) === JSON.stringify(normalizeOptional(canonical.value));
}

export function peekClearedPublishEdit(
  sql: EventSql,
  eventId: string,
  input: EventInput,
  expectedVersion: number,
): boolean {
  if (input.publishAt !== null || !Number.isInteger(expectedVersion) || expectedVersion < 1) return false;
  const tables = peekTables(sql);

  if (tables.has("event_deletion") && readDeletion(sql) !== null) return false;

  if (!tables.has("event_state") || !tables.has("event_posts")) return false;
  const postRef: PostRefReader = key => readPostRef(sql, key);
  const event = readEventSnapshot(sql, postRef);

  if (event === null || event.id !== eventId) return false;

  return matchesClearedPublishEdit(postRef, event, input, expectedVersion);
}

function lookupEditReplay(sql: EventSql, event: GuildEvent, operation: EventEditOperation): EditReplayLookup | null {
  const raw = sql.exec<{ digest: string; event_version: number; outcome: string; payload: string }>(
    "SELECT digest, event_version, outcome, payload FROM event_edit_receipts WHERE member_id = ? AND operation_id = ?",
    operation.memberId,
    operation.id,
  ).toArray()[0];

  if (raw === undefined) return null;
  const saved = decodeEditReceipt(raw);
  const body = saved.digest === operation.digest ? decodeEditReceiptPayload(JSON.parse(saved.payload)) : null;

  if (body === null || body.eventId !== event.id) {
    return { error: EDIT_OPERATION_CONFLICT_ERROR, status: 409, conflict: "key_conflict" };
  }

  return {
    event,
    receipt: { outcome: "applied", eventVersion: saved.event_version, ...body },
    replayed: true,
  };
}

export function peekEventEdit(sql: EventSql, eventId: string, operation: EventEditOperation): EventEditPeek | null {
  const parsed = parseEditOperation(operation);

  if (parsed === null) return { error: INVALID_EDIT_OPERATION_ERROR, status: 400 };
  const tables = peekTables(sql);

  if (tables.has("event_deletion") && readDeletion(sql) !== null) return { error: DELETING_EDIT_ERROR, status: 410 };

  if (!tables.has("event_state") || !tables.has("event_edit_receipts")) return null;
  const postRef: PostRefReader = tables.has("event_posts") ? key => readPostRef(sql, key) : () => null;
  const event = readEventSnapshot(sql, postRef);

  if (event === null || event.id !== eventId) return null;
  const found = lookupEditReplay(sql, event, parsed);

  return found === null || "error" in found ? found : { ...found, quiet: postRef("quiet-first-post") !== null };
}

export class EventStore {
  private readonly sql: EventSql;

  constructor(sql: EventSql) {
    this.sql = sql;
    const hadAttemptsTable = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_post_attempts'").toArray().length > 0;
    sql.exec("CREATE TABLE IF NOT EXISTS event_state (id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT NOT NULL, delivered_version INTEGER NOT NULL DEFAULT 0, initial_input TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS event_deletion (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL CHECK (state IN ('pending', 'complete')))");
    sql.exec("CREATE TABLE IF NOT EXISTS event_posts (job_key TEXT PRIMARY KEY, result_ref TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS event_post_attempts (job_key TEXT NOT NULL, channel_id TEXT NOT NULL, head_before_post TEXT, scan_after TEXT, scan_match_id TEXT, origin TEXT NOT NULL DEFAULT 'attempt' CHECK (origin IN ('attempt', 'legacy')), PRIMARY KEY (job_key, channel_id), CHECK (origin = 'legacy' OR channel_id <> '*'))");
    sql.exec("CREATE TABLE IF NOT EXISTS event_edit_receipts (member_id TEXT NOT NULL, operation_id TEXT NOT NULL, digest TEXT NOT NULL, event_version INTEGER NOT NULL CHECK (event_version > 0), outcome TEXT NOT NULL CHECK (outcome IN ('applied')), payload TEXT NOT NULL, PRIMARY KEY (member_id, operation_id))");
    ensureSignupOwnerSchema(sql);

    if (this.deletion() === "complete") {
      purgeSignupOwnerData(sql);
      sql.exec("DELETE FROM event_edit_receipts");
    }

    if (hadAttemptsTable) {
      const hasOrigin = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('event_post_attempts') WHERE name = 'origin'").toArray().length > 0;

      if (!hasOrigin) {
        sql.exec("ALTER TABLE event_post_attempts ADD COLUMN origin TEXT NOT NULL DEFAULT 'attempt' CHECK (origin IN ('attempt', 'legacy'))");
      }
    } else {
      this.seedLegacyAttempts();
    }
  }

  private seedLegacyAttempts(): void {
    if (this.deletion() === "complete") return;
    const event = this.read();

    if (event === null || event.status === "draft") return;

    const seed = (jobKey: string): void => {
      this.sql.exec(
        "INSERT OR IGNORE INTO event_post_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id, origin) VALUES (?, '*', NULL, NULL, NULL, 'legacy')",
        jobKey,
      );
    };

    const noteKey = `event:${event.id}:unconfirmed-note:${event.version}`;

    if (this.cardUnconfirmed(event.id) !== null && this.postRef(noteKey) === null) seed(noteKey);

    const seen = this.postRef("start-seen");
    const moveKey = seen === null ? null : `event:${event.id}:moved:${seen}>${event.startsAt}`;

    if (moveKey !== null && seen !== event.startsAt && this.postRef("event-thread") !== null && this.postRef(moveKey) === null) {
      seed(moveKey);
    }

    if (event.status === "published") {
      const now = Date.now();

      for (const minutes of event.reminderMinutes) {
        const reminderKey = `event:${event.id}:reminder:${event.startsAt}:${minutes}`;

        if (Date.parse(event.startsAt) - minutes * 60_000 <= now && this.postRef(reminderKey) === null) {
          seed(`${reminderKey}:*`);
        }
      }
    }
  }

  read(): GuildEvent | null {
    return readEventSnapshot(this.sql, key => readPostRef(this.sql, key));
  }

  cardKeys(id: string): StoredCardKeys {
    const names = cardKeyNames(id);

    return {
      card: this.postRef(names.card),
      posted: this.postRef(names.posted),
      attempt: this.postRef(names.attempt),
      nonce: this.postRef(names.nonce),
      unconfirmed: this.postRef(names.unconfirmed),
    };
  }

  cardPosted(id: string): boolean {
    return readCardPosted(key => readPostRef(this.sql, key), id);
  }

  cardAttempt(id: string): number | null {
    return parsePositiveCardNumber(this.postRef(cardKeyNames(id).attempt));
  }

  cardUnconfirmed(id: string): number | null {
    return readCardUnconfirmed(key => readPostRef(this.sql, key), id);
  }

  applyCard(id: string, event: CardApplyEvent, fromState?: CardState): CardApplyResult | null {
    const names = cardKeyNames(id);
    const keys = this.cardKeys(id);
    const from = fromState ?? cardStateOf(keys);
    const to = stepCard(from, { type: event.type });

    if (to === null) return null;

    const nonce = event.type === "attemptStarted"
      ? keys.nonce ?? crypto.randomUUID().replaceAll("-", "").slice(0, 25)
      : keys.nonce;

    const plan = cardWrites(
      from,
      to,
      Match.value(event).pipe(
        Match.discriminator("type")("attemptStarted", started => ({ now: started.now, nonce: nonce ?? undefined, existingAttempt: cardAttemptStartedAt(keys), existingNonce: keys.nonce })),
        Match.discriminator("type")("noAnswer", unanswered => ({ version: unanswered.version })),
        Match.orElse(() => undefined),
      ),
    );

    if (plan === null) return null;

    for (const slot of CARD_KEY_SLOTS) {
      const value = plan.set[slot];

      if (value !== undefined) this.setPostRef(names[slot], value);
    }

    for (const slot of plan.forget) {
      this.forgetPostRef(names[slot]);
    }

    if (plan.clearPostAttempts) {
      this.sql.exec("DELETE FROM event_post_attempts WHERE job_key = ?", names.card);
    }

    return { state: to, nonce };
  }

  deletion(): DeletionState {
    return readDeletion(this.sql);
  }

  beginRemoval(expectedVersion: number): EventRemoval | { readonly pending: true } {
    const deletion = this.deletion();

    if (eventStatusOf(null, deletion) === "removed") return { removed: true };
    const event = this.read();

    if (event === null) return { error: "Event not found.", status: 404 };
    const status = eventStatusOf(event.status, deletion);

    if (status === null || !canBeginEventRemoval(status, event.kind, event.status)) {
      return { error: "Only a cancelled dungeon or battleground run can be deleted.", status: 409 };
    }

    if (event.version !== expectedVersion) return { error: "The run changed. Reload it before deletion.", status: 409 };

    this.sql.exec(BEGIN_REMOVAL_SQL);

    return { pending: true };
  }

  finishRemoval(): void {
    const deletion = this.deletion();
    const status = eventStatusOf(null, deletion);

    if (status !== null && stepEventStatus(status, { type: "finishRemoval" }) === null) return;
    this.sql.exec("DELETE FROM event_state");
    this.sql.exec("DELETE FROM event_posts");
    this.sql.exec("DELETE FROM event_post_attempts");
    this.sql.exec("DELETE FROM event_edit_receipts");
    purgeSignupOwnerData(this.sql);
    this.sql.exec(FINISH_REMOVAL_SQL);
  }

  peekCreate(id: string, input: EventInput, creatorId: string, seriesId?: string): EventChange | null {
    const existing = peekEventCreate(this.sql, id, input, creatorId, seriesId);

    if (existing === null || "error" in existing) return existing;

    return { event: existing.event };
  }

  create(id: string, input: EventInput, creatorId: string, now: string, seriesId?: string): EventChange {
    if (this.deletion() !== null) return { error: DELETING_CREATE_ERROR, status: 410 };
    const { parsed: canonical, json: canonicalJson } = canonicalEventInput(input);
    const single: GuildEvent = { ...canonical, id, creatorId, createdAt: now, updatedAt: now, version: 1, attendees: [] };
    const event = seriesId === undefined ? single : { ...single, seriesId };
    const initial = this.sql.exec<{ initial_input: string }>("SELECT initial_input FROM event_state WHERE id = 1").toArray()[0];

    if (initial !== undefined && JSON.stringify(decodeEventInput(JSON.parse(initial.initial_input))) !== canonicalJson) return { error: KEY_CONFLICT_ERROR, status: 409 };

    this.sql.exec("INSERT OR IGNORE INTO event_state (id, snapshot, initial_input) VALUES (1, ?, ?)", JSON.stringify(event), canonicalJson);
    const saved = this.read();

    if (saved === null) throw new Error("Event initialization failed.");

    return { event: saved };
  }

  private runAtomic<Result>(closure: () => Result): Result {
    return this.sql.transactionSync === undefined ? closure() : this.sql.transactionSync(closure);
  }

  private writeEventSnapshot(event: GuildEvent, clearedPublishReceipt: string | null): void {
    this.sql.exec("UPDATE event_state SET snapshot = ? WHERE id = 1", JSON.stringify(event));

    if (clearedPublishReceipt === null) {
      this.sql.exec("DELETE FROM event_posts WHERE job_key = ?", CLEARED_PUBLISH_EDIT_KEY);
    } else {
      this.setPostRef(CLEARED_PUBLISH_EDIT_KEY, clearedPublishReceipt);
    }
  }

  private save(change: EventChange, clearedPublishReceipt: string | null = null): EventChange {
    if ("event" in change) {
      this.runAtomic(() => {
        this.writeEventSnapshot(change.event, clearedPublishReceipt);
      });
    }

    return change;
  }

  peekEditOperation(operation: EventEditOperation, eventId?: string): EventEditChange | null {
    const parsed = parseEditOperation(operation);

    if (parsed === null) return { error: INVALID_EDIT_OPERATION_ERROR, status: 400 };

    if (this.deletion() !== null) return { error: DELETING_EDIT_ERROR, status: 410 };
    const event = this.read();

    if (event === null || eventId !== undefined && event.id !== eventId) return null;

    return lookupEditReplay(this.sql, event, parsed);
  }

  matchesClearedPublishEdit(event: GuildEvent, input: EventInput, expectedVersion: number): boolean {
    return matchesClearedPublishEdit(key => readPostRef(this.sql, key), event, input, expectedVersion);
  }

  peekSignupReplay(memberId: string, operation: SignupOperation): EventSignupChange | null {
    return peekSignupReplay({
      sql: this.sql,
      isDeleting: () => this.deletion() !== null,
      readEvent: () => this.read(),
    }, memberId, operation);
  }

  memberDecisionSeq(memberId: string): number | null {
    return memberDecisionSeq(this.sql, memberId);
  }

  hasPendingSignupObligations(): boolean {
    return hasPendingSignupObligations(this.sql);
  }

  listPendingSignupObligations(limit?: number): readonly PendingSignupWithdrawal[] {
    return listPendingSignupObligations(this.sql, limit);
  }

  dischargeSignupObligation(decisionSeq: number, released: boolean): DischargedWithdrawalOutcome | null {
    return dischargeSignupObligation(this.sql, decisionSeq, released);
  }

  hasPendingSignupCharacters(): boolean {
    return hasPendingSignupCharacters(this.sql);
  }

  listPendingSignupCharacters(limit?: number, afterSeq?: number): readonly PendingSignupCharacter[] {
    return listPendingSignupCharacters(this.sql, limit, afterSeq);
  }

  clearSignupCharacter(decisionSeq: number): boolean {
    return clearSignupCharacter(this.sql, decisionSeq);
  }

  signup(memberId: string, displayName: string, optionId: string | null, now: string, roles: readonly string[] = [], reason?: SignupRemovalReason, seeded?: SeededEventContext): EventSignupChange {
    return applySignupDecision({
      sql: this.sql,
      isDeleting: () => this.deletion() !== null,
      readEvent: () => this.read(),
      withEffectiveOptional: event => withSeededOptional(event, seeded),
      saveEvent: (original, effective, updated) => {
        const stored = original.optional === undefined && effective.optional !== undefined ? omitOptional(updated) : updated;

        this.save({ event: stored });
      },
      updateRaidMarkers: seeded?.updateRaidMarkers === true
        ? (id, choice, at, why, hadAttendeeBefore) => {
          if (why === undefined && choice === null && !hadAttendeeBefore && seeded.source === "command") return;
          this.forgetPostRef(`auto:${id}`);
          this.forgetPostRef(`auto-restore:${id}`);

          if (why === undefined && (choice !== null || hadAttendeeBefore)) {
            this.setPostRef(`chose:${id}`, choice === null ? `out:${at}` : "1");
          } else if (why === undefined) this.savePostRef(`chose:${id}`, "1");
        }
        : undefined,
    }, {
      memberId,
      displayName,
      optionId,
      now,
      roles,
      reason,
      replaceReply: seeded?.replaceReply,
      operation: seeded?.operation,
      source: seeded?.source,
      character: seeded?.character,
      replayOnly: seeded?.replayOnly,
      recordWithdrawalObligation: seeded?.updateRaidMarkers === true && reason === undefined,
    });
  }

  seat(seats: ReadonlyMap<string, RosterSeat>, now: string, seeded?: SeededEventContext): EventChange {
    if (this.deletion() !== null) return { error: "This run was deleted or is being deleted.", status: 410 };
    const event = this.read();

    if (event === null) return { error: "Event not found.", status: 404 };
    const effective = withSeededOptional(event, seeded);
    const next = seatRoster(effective, seats, now);

    if (next === effective) return { event: next };
    const stored = event.optional === undefined && effective.optional !== undefined ? omitOptional(next) : next;

    this.save({ event: stored });

    return { event: next };
  }

  edit(input: EventInput, version: number, now: string, seeded?: SeededEventContext): EventEditChange {
    const operation = seeded?.editOperation === undefined ? undefined : parseEditOperation(seeded.editOperation);

    if (operation === null) return { error: INVALID_EDIT_OPERATION_ERROR, status: 400 };

    return this.runAtomic(() => {
      if (this.deletion() !== null) return { error: DELETING_EDIT_ERROR, status: 410 };
      const event = this.read();

      if (event === null) return { error: "Event not found.", status: 404 };

      if (operation !== undefined) {
        const existing = lookupEditReplay(this.sql, event, operation);

        if (existing !== null) return existing;
      }

      const effective = withSeededOptional(event, seeded);
      const changed = editGuildEvent(effective, input, version, now);

      if (!("event" in changed)) return changed;

      const stored = event.optional === undefined && input.optional === undefined && effective.optional !== undefined
        ? omitOptional(changed.event)
        : changed.event;

      const savedPublishAt = seeded?.clearedPublishAt === true && event.publishAt !== null && changed.event.publishAt !== null
        ? decodePublishAt({ publishAt: changed.event.publishAt }).publishAt
        : null;

      const clearedPublishReceipt = savedPublishAt === null
        ? null
        : JSON.stringify({
          eventId: event.id,
          expectedVersion: version,
          savedVersion: changed.event.version,
          savedPublishAt,
          input: canonicalEventInput({ ...input, publishAt: null }).json,
        });

      this.writeEventSnapshot(stored, clearedPublishReceipt);

      if (operation === undefined) return changed;

      const payload = {
        eventId: changed.event.id,
        startsAt: changed.event.startsAt,
        endsAt: changed.event.endsAt,
        timeZone: changed.event.timeZone,
      };

      this.sql.exec(
        "INSERT INTO event_edit_receipts (member_id, operation_id, digest, event_version, outcome, payload) VALUES (?, ?, ?, ?, 'applied', ?)",
        operation.memberId,
        operation.id,
        operation.digest,
        changed.event.version,
        JSON.stringify(payload),
      );

      return { event: changed.event, receipt: { outcome: "applied" as const, eventVersion: changed.event.version, ...payload }, replayed: false };
    });
  }

  transition(status: "published" | "cancelled", now: string, expectedVersion?: number): EventChange {
    const deletion = this.deletion();

    if (deletion !== null) return { error: "This run was deleted or is being deleted.", status: 410 };
    const event = this.read();

    if (event === null) return { error: "Event not found.", status: 404 };

    if (event.status === status) return { event };

    if (expectedVersion !== undefined && event.version !== expectedVersion) return { error: "This event changed. Reload it before saving.", status: 409 };
    const currentStatus = eventStatusOf(event.status, deletion);

    if (currentStatus === null || !canTransitionEventStatus(currentStatus, status, Date.parse(event.endsAt), Date.parse(now))) {
      return { error: "This event cannot be changed.", status: 409 };
    }

    return this.save({ event: { ...event, status, updatedAt: now, version: event.version + 1 } });
  }

  expireUnconfirmed(expectedVersion: number, now: string, reason: string): EventChange {
    return this.runAtomic(() => {
      const deletion = this.deletion();

      if (deletion !== null) return { error: "This run was deleted or is being deleted.", status: 410 };
      const event = this.read();

      if (event === null) return { error: "Event not found.", status: 404 };

      if (event.version !== expectedVersion) return { error: "This event changed. Reload it before saving.", status: 409 };
      const keys = this.cardKeys(event.id);
      const cardKey = cardKeyNames(event.id).card;

      if (
        isCardPosted(keys)
        || cardUnconfirmedVersion(keys) !== null
        || cardAttemptStartedAt(keys) !== null
        || this.postAttempt(cardKey, event.channelId) !== null
      ) {
        return { error: "This event already started card delivery.", status: 409 };
      }

      const currentStatus = eventStatusOf(event.status, deletion);

      if (currentStatus === null || !canExpireUnconfirmedEvent(currentStatus, Date.parse(event.startsAt), Date.parse(now))) {
        return { error: "This event cannot be changed.", status: 409 };
      }

      const cancelled: GuildEvent = { ...event, status: "cancelled", updatedAt: now, version: event.version + 1 };

      this.writeEventSnapshot(cancelled, null);
      this.setPostRef("cancel-reason", reason);

      return { event: cancelled };
    });
  }

  moveChannel(channelId: string, now: string): void {
    const event = this.read();

    if (event === null) return;
    const cardKey = cardKeyNames(event.id).card;
    const card = this.postRef(cardKey);
    const thread = this.postRef("event-thread");

    if (card !== null) {
      this.setPostRef("card-move:card", card);
      this.applyCard(event.id, { type: "gone" });
    }

    if (thread !== null) this.setPostRef("card-move:thread", thread);

    for (const key of [...(card === null ? [cardKey] : []), "event-thread", "thread-state", "thread-members-resume", ...this.postRefs("thread-member:").map(saved => saved.job_key)]) this.forgetPostRef(key);
    this.save({ event: { ...event, channelId, updatedAt: now, version: event.version + 1 } });
  }

  postRef(key: string): string | null {
    return readPostRef(this.sql, key);
  }

  forgetPostRef(key: string): void {
    this.sql.exec("DELETE FROM event_posts WHERE job_key = ?", key);
    this.sql.exec("DELETE FROM event_post_attempts WHERE job_key = ?", key);
  }

  private legacyWildcardKey(key: string): string | null {
    const reminderMatch = /^(event:[^:]+:reminder:.+):\d+$/u.exec(key);

    if (reminderMatch?.[1] === undefined) return null;
    const wildcard = `${reminderMatch[1]}:*`;

    return this.sql.exec<{ found: number }>(
      "SELECT 1 AS found FROM event_post_attempts WHERE job_key = ? AND channel_id = '*' AND origin = 'legacy' LIMIT 1",
      wildcard,
    ).toArray().length > 0 ? wildcard : null;
  }

  postAttempt(key: string, channelId: string): PostOnceAttempt | null {
    const row = this.sql.exec<{ head_before_post: string | null; scan_after: string | null; scan_match_id: string | null; origin: "attempt" | "legacy" }>(
      `SELECT head_before_post, scan_after, scan_match_id, origin
       FROM event_post_attempts
       WHERE job_key = ? AND channel_id IN (?, '*')
       ORDER BY CASE WHEN channel_id = ? THEN 0 ELSE 1 END
       LIMIT 1`,
      key,
      channelId,
      channelId,
    ).toArray()[0];

    if (row === undefined) {
      return this.legacyWildcardKey(key) === null ? null : { headBeforePost: null, scanAfter: null, scanMatchId: null, origin: "legacy" };
    }

    return row.origin === "legacy"
      ? { headBeforePost: row.head_before_post, scanAfter: row.scan_after, scanMatchId: row.scan_match_id, origin: "legacy" }
      : { headBeforePost: row.head_before_post, scanAfter: row.scan_after, scanMatchId: row.scan_match_id };
  }

  beginPostAttempt(key: string, channelId: string, headBeforePost: string | null): boolean {
    if (this.postAttempt(key, channelId) !== null) return false;

    this.sql.exec(
      "INSERT INTO event_post_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id, origin) VALUES (?, ?, ?, NULL, NULL, 'attempt')",
      key,
      channelId,
      headBeforePost,
    );

    return true;
  }

  updatePostAttempt(key: string, channelId: string, progress: PostOnceScanProgress): boolean {
    const exact = this.sql.exec<{ found: number }>(
      "SELECT 1 AS found FROM event_post_attempts WHERE job_key = ? AND channel_id = ? LIMIT 1",
      key,
      channelId,
    ).toArray().length > 0;

    if (exact) {
      this.sql.exec(
        "UPDATE event_post_attempts SET scan_after = ?, scan_match_id = ? WHERE job_key = ? AND channel_id = ?",
        progress.scanAfter,
        progress.scanMatchId,
        key,
        channelId,
      );

      return true;
    }

    const hasLegacy = this.sql.exec<{ found: number }>(
      "SELECT 1 AS found FROM event_post_attempts WHERE job_key = ? AND channel_id = '*' AND origin = 'legacy' LIMIT 1",
      key,
    ).toArray().length > 0 || this.legacyWildcardKey(key) !== null;

    if (!hasLegacy) return false;

    this.sql.exec(
      "INSERT INTO event_post_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id, origin) VALUES (?, ?, NULL, ?, ?, 'legacy')",
      key,
      channelId,
      progress.scanAfter,
      progress.scanMatchId,
    );

    return true;
  }

  clearPostAttempt(key: string, channelId: string): void {
    this.sql.exec("DELETE FROM event_post_attempts WHERE job_key = ? AND channel_id IN (?, '*')", key, channelId);
  }

  setPostRef(key: string, value: string): void {
    this.sql.exec("INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?) ON CONFLICT(job_key) DO UPDATE SET result_ref = excluded.result_ref", key, value);
  }

  postRefs(prefix: string): readonly { readonly job_key: string; readonly result_ref: string }[] {
    return this.sql.exec<{ job_key: string; result_ref: string }>("SELECT job_key, result_ref FROM event_posts WHERE job_key LIKE ?", `${prefix}%`).toArray();
  }

  savePostRef(key: string, value: string): void {
    this.sql.exec("INSERT OR IGNORE INTO event_posts (job_key, result_ref) VALUES (?, ?)", key, value);
  }

  delivered(version: number): void {
    if (this.deliveredVersion() < version) this.sql.exec("UPDATE event_state SET delivered_version = ? WHERE id = 1", version);
  }

  needsDelivery(event: GuildEvent): boolean {
    return this.deliveredVersion() < event.version;
  }

  private deliveredVersion(): number {
    return decodeDeliveredVersion(this.sql.exec("SELECT delivered_version FROM event_state WHERE id = 1").toArray()[0]).delivered_version;
  }
}
