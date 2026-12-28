import * as Schema from "effect/Schema";
import { createFSM, type FSM } from "xstate/fsm";
import { next, sqlStateList, targetOf, type StateTable } from "./table.ts";

export const EventSnapshotStatus = Schema.Literals(["draft", "published", "cancelled"]);

export type EventSnapshotStatus = typeof EventSnapshotStatus.Type;

export const EventDeletionState = Schema.Literals(["pending", "complete"]);

export type EventDeletionState = typeof EventDeletionState.Type;

export const EventStatusState = Schema.Literals(["draft", "published", "cancelled", "removing", "removed"]);

export type EventStatusState = typeof EventStatusState.Type;

export type EventStatusEvent =
  | { readonly type: "publish" }
  | { readonly type: "cancel" }
  | { readonly type: "beginRemoval" }
  | { readonly type: "finishRemoval" };

export const eventStatusStates = {
  draft: {
    on: {
      publish: { target: "published" },
      cancel: { target: "cancelled" },
    },
  },
  published: {
    on: {
      cancel: { target: "cancelled" },
    },
  },
  cancelled: {
    on: {
      beginRemoval: { target: "removing" },
    },
  },
  removing: {
    on: {
      beginRemoval: { target: "removing" },
      finishRemoval: { target: "removed" },
    },
  },
  removed: {},
} as const satisfies StateTable<EventStatusState>;

export const eventStatusMachine: FSM<Record<string, never>, EventStatusEvent, EventStatusState> = createFSM<
  Record<string, never>,
  EventStatusEvent,
  typeof eventStatusStates
>({
  initial: "draft",
  states: eventStatusStates,
});

export function stepEventStatus(value: EventStatusState, event: EventStatusEvent): EventStatusState | null {
  if (next(eventStatusStates, value, event.type) === null) return null;
  const [after] = eventStatusMachine.transition({ ...eventStatusMachine.initialState, value }, event);

  return after.value;
}

export function eventStatusOf(
  snapshotStatus: EventSnapshotStatus | null,
  deletion: EventDeletionState | null,
): EventStatusState | null {
  if (deletion === "complete") return "removed";

  if (deletion === "pending") return "removing";

  return snapshotStatus;
}

export function deletionStateOf(status: EventStatusState): EventDeletionState | null {
  if (status === "removing") return "pending";

  if (status === "removed") return "complete";

  return null;
}

export function deletionSqlValue(eventType: "beginRemoval" | "finishRemoval"): string {
  const target = targetOf(eventStatusStates, eventType);
  const deletion = target === null ? null : deletionStateOf(target);

  if (deletion === null) {
    throw new RangeError(`Event status transition "${eventType}" has no deletion column state.`);
  }

  return sqlStateList([deletion]);
}

export function canTransitionEventStatus(
  currentStatus: EventStatusState,
  targetStatus: "published" | "cancelled",
  endsAtMs: number,
  nowMs: number,
): boolean {
  const eventType = targetStatus === "published" ? "publish" : "cancel";

  return stepEventStatus(currentStatus, { type: eventType }) !== null && !(endsAtMs <= nowMs);
}

export function canExpireUnconfirmedEvent(
  currentStatus: EventStatusState,
  startsAtMs: number,
  nowMs: number,
): boolean {
  return currentStatus === "published"
    && stepEventStatus(currentStatus, { type: "cancel" }) !== null
    && Number.isFinite(startsAtMs)
    && Number.isFinite(nowMs)
    && nowMs >= startsAtMs;
}

export function canBeginEventRemoval(
  currentStatus: EventStatusState,
  kind: string,
  snapshotStatus: EventSnapshotStatus,
): boolean {
  return kind !== "general" && snapshotStatus === "cancelled" && stepEventStatus(currentStatus, { type: "beginRemoval" }) !== null;
}

export const CardState = Schema.Literals(["none", "attempting", "posted", "unconfirmed", "lost"]);

export type CardState = typeof CardState.Type;

export type CardEvent =
  | { readonly type: "attemptStarted" }
  | { readonly type: "answered" }
  | { readonly type: "refused" }
  | { readonly type: "noAnswer" }
  | { readonly type: "recovered" }
  | { readonly type: "staleFound" }
  | { readonly type: "officerConfirmed" }
  | { readonly type: "officerReposts" }
  | { readonly type: "gone" };

export const cardStates = {
  none: {
    on: {
      attemptStarted: { target: "attempting" },
      answered: { target: "posted" },
      staleFound: { target: "attempting" },
      officerConfirmed: { target: "posted" },
      officerReposts: { target: "none" },
    },
  },
  attempting: {
    on: {
      attemptStarted: { target: "attempting" },
      answered: { target: "posted" },
      refused: { target: "none" },
      noAnswer: { target: "unconfirmed" },
      recovered: { target: "posted" },
      staleFound: { target: "attempting" },
      officerConfirmed: { target: "posted" },
    },
  },
  posted: {
    on: {
      answered: { target: "posted" },
      staleFound: { target: "attempting" },
      officerConfirmed: { target: "posted" },
      gone: { target: "lost" },
    },
  },
  unconfirmed: {
    on: {
      answered: { target: "posted" },
      officerConfirmed: { target: "posted" },
      officerReposts: { target: "none" },
    },
  },
  lost: {
    on: {
      attemptStarted: { target: "attempting" },
      answered: { target: "posted" },
      staleFound: { target: "attempting" },
      officerConfirmed: { target: "posted" },
      gone: { target: "lost" },
    },
  },
} as const satisfies StateTable<CardState>;

export const cardMachine: FSM<Record<string, never>, CardEvent, CardState> = createFSM<
  Record<string, never>,
  CardEvent,
  typeof cardStates
>({
  initial: "none",
  states: cardStates,
});

export function stepCard(value: CardState, event: CardEvent): CardState | null {
  if (next(cardStates, value, event.type) === null) return null;
  const [after] = cardMachine.transition({ ...cardMachine.initialState, value }, event);

  return after.value;
}

export const StoredCardKeys = Schema.Struct({
  card: Schema.NullOr(Schema.String),
  posted: Schema.NullOr(Schema.String),
  attempt: Schema.NullOr(Schema.String),
  nonce: Schema.NullOr(Schema.String),
  unconfirmed: Schema.NullOr(Schema.String),
});

export type StoredCardKeys = typeof StoredCardKeys.Type;

export type CardKeySlot = keyof StoredCardKeys;

export interface CardKeyNames {
  readonly card: string;
  readonly posted: string;
  readonly attempt: string;
  readonly nonce: string;
  readonly unconfirmed: string;
}

export function cardKeyNames(eventId: string): CardKeyNames {
  return {
    card: `event:${eventId}:card`,
    posted: `event:${eventId}:card-posted`,
    attempt: `event:${eventId}:card-attempt`,
    nonce: `event:${eventId}:card-nonce`,
    unconfirmed: `event:${eventId}:card-unconfirmed`,
  };
}

export function parsePositiveCardNumber(raw: string | null): number | null {
  const parsed = Number(raw);

  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function isCardPosted(keys: StoredCardKeys): boolean {
  return keys.posted !== null || keys.card !== null;
}

export function cardAttemptStartedAt(keys: StoredCardKeys): number | null {
  return parsePositiveCardNumber(keys.attempt);
}

export function cardUnconfirmedVersion(keys: StoredCardKeys): number | null {
  return parsePositiveCardNumber(keys.unconfirmed);
}

export function isCardConfirmedPosted(keys: StoredCardKeys): boolean {
  return isCardPosted(keys) && cardUnconfirmedVersion(keys) === null;
}

export function hasStaleCardAttempt(keys: StoredCardKeys, hasPostAttempt: boolean): boolean {
  return cardAttemptStartedAt(keys) !== null || (hasPostAttempt && cardUnconfirmedVersion(keys) === null);
}

export function canEditCardPublishAt(keys: StoredCardKeys): "allowed" | "posted" | "attempting" {
  if (isCardPosted(keys)) return "posted";

  if (cardAttemptStartedAt(keys) !== null) return "attempting";

  return "allowed";
}

export function cardStateOf(keys: StoredCardKeys): CardState {
  if (cardAttemptStartedAt(keys) !== null) return "attempting";

  if (cardUnconfirmedVersion(keys) !== null) return "unconfirmed";

  if (keys.card !== null) return "posted";

  if (keys.posted !== null) return "lost";

  return "none";
}

export interface CardWriteInput {
  readonly now?: number | undefined;
  readonly nonce?: string | undefined;
  readonly version?: number | undefined;
  readonly existingAttempt?: number | null | undefined;
  readonly existingNonce?: string | null | undefined;
}

export interface CardKeyWritePlan {
  readonly set: Readonly<Partial<Record<CardKeySlot, string>>>;
  readonly forget: readonly CardKeySlot[];
  readonly clearPostAttempts: boolean;
}

export function cardWrites(
  from: CardState,
  to: CardState,
  input: CardWriteInput = {},
): CardKeyWritePlan | null {
  if (to === "attempting" && (from === "none" || from === "lost" || from === "attempting")) {
    const hasAttempt = input.existingAttempt !== undefined ? input.existingAttempt !== null : from === "attempting";
    const hasNonce = input.existingNonce !== undefined && input.existingNonce !== null;
    const set: Partial<Record<CardKeySlot, string>> = {};

    if (!hasAttempt && input.now !== undefined) set.attempt = String(input.now);

    if (!hasNonce && input.nonce !== undefined) set.nonce = input.nonce;

    return { set, forget: [], clearPostAttempts: false };
  }

  if (from === "attempting" && to === "none") {
    return { set: {}, forget: ["attempt"], clearPostAttempts: false };
  }

  if ((from === "unconfirmed" || from === "none") && to === "none") {
    return { set: {}, forget: ["unconfirmed"], clearPostAttempts: true };
  }

  if (from === "attempting" && to === "unconfirmed") {
    if (input.version === undefined) {
      throw new RangeError("cardWrites to unconfirmed requires an event version.");
    }

    return { set: { unconfirmed: String(input.version) }, forget: ["attempt"], clearPostAttempts: false };
  }

  if (to === "posted") {
    return { set: { posted: "1" }, forget: ["attempt", "nonce", "unconfirmed"], clearPostAttempts: true };
  }

  if (to === "lost" && (from === "posted" || from === "lost")) {
    return { set: from === "posted" ? { posted: "1" } : {}, forget: ["card"], clearPostAttempts: false };
  }

  return null;
}

export const DeliveryRunState = Schema.Literals(["idle", "running", "rerunQueued"]);

export type DeliveryRunState = typeof DeliveryRunState.Type;

export type DeliveryRunEvent =
  | { readonly type: "wake" }
  | { readonly type: "passDone" }
  | { readonly type: "passFailed" };

export const deliveryRunStates = {
  idle: {
    on: {
      wake: { target: "running" },
    },
  },
  running: {
    on: {
      wake: { target: "rerunQueued" },
      passDone: { target: "idle" },
      passFailed: { target: "idle" },
    },
  },
  rerunQueued: {
    on: {
      wake: { target: "rerunQueued" },
      passDone: { target: "running" },
      passFailed: { target: "idle" },
    },
  },
} as const satisfies StateTable<DeliveryRunState>;

export const deliveryRunMachine: FSM<Record<string, never>, DeliveryRunEvent, DeliveryRunState> = createFSM<
  Record<string, never>,
  DeliveryRunEvent,
  typeof deliveryRunStates
>({
  initial: "idle",
  states: deliveryRunStates,
});

export function stepDeliveryRun(value: DeliveryRunState, event: DeliveryRunEvent): DeliveryRunState | null {
  if (next(deliveryRunStates, value, event.type) === null) return null;
  const [after] = deliveryRunMachine.transition({ ...deliveryRunMachine.initialState, value }, event);

  return after.value;
}
