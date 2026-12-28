import {
  cardStateOf,
  cardWrites,
  deletionStateOf,
  eventStatusOf,
  hasStaleCardAttempt,
  isCardConfirmedPosted,
  stepCard,
  stepDeliveryRun,
  stepEventStatus,
  type CardEvent,
  type CardState,
  type DeliveryRunState,
  type EventDeletionState,
  type EventSnapshotStatus,
  type EventStatusState,
  type StoredCardKeys,
} from "../../packages/core/src/lifecycle/event-delivery.ts";
import * as Match from "effect/Match";

type PassStage = "idle" | "staleSettled" | "posting" | "flushed";

let snapshotStatus: EventSnapshotStatus = "draft";

let deletion: EventDeletionState | null = null;

let keyCard = false;

let keyPosted = false;

let keyAttempt = false;

let keyNonce = false;

let keyUnconfirmed = false;

let hasPostAttempt = false;

let runState: DeliveryRunState = "idle";

let passStage: PassStage = "idle";

let alarmSet = false;

let alarmActive = false;

let pendingSignup = false;

let discordCards: 0 | 1 | 2 = 0;

let wasRemoved = false;

let wakePending = false;

function currentStatus(): EventStatusState {
  return eventStatusOf(snapshotStatus, deletion) ?? "removed";
}

function currentKeys(): StoredCardKeys {
  return {
    card: keyCard ? "c:1" : null,
    posted: keyPosted ? "1" : null,
    attempt: keyAttempt ? "1" : null,
    nonce: keyNonce ? "n" : null,
    unconfirmed: keyUnconfirmed ? "1" : null,
  };
}

function applyCardEvent(eventType: CardEvent["type"], fromState?: CardState): CardState | null {
  const keys = currentKeys();
  const from = fromState ?? cardStateOf(keys);
  const to = stepCard(from, { type: eventType });

  if (to === null) return null;

  const plan = cardWrites(
    from,
    to,
    Match.value(eventType).pipe(
      Match.when("attemptStarted", () => ({
        now: 1,
        nonce: "n",
        existingAttempt: keyAttempt ? 1 : null,
        existingNonce: keyNonce ? "n" : null,
      })),
      Match.when("noAnswer", () => ({ version: 1 })),
      Match.orElse(() => undefined),
    ),
  );

  if (plan === null) return null;

  if (plan.set.card !== undefined) keyCard = true;

  if (plan.set.posted !== undefined) keyPosted = true;

  if (plan.set.attempt !== undefined) keyAttempt = true;

  if (plan.set.nonce !== undefined) keyNonce = true;

  if (plan.set.unconfirmed !== undefined) keyUnconfirmed = true;

  for (const slot of plan.forget) {
    if (slot === "card") keyCard = false;

    if (slot === "posted") keyPosted = false;

    if (slot === "attempt") keyAttempt = false;

    if (slot === "nonce") keyNonce = false;

    if (slot === "unconfirmed") keyUnconfirmed = false;
  }

  if (plan.clearPostAttempts) hasPostAttempt = false;

  return to;
}

export const publishEvent = (): void => {
  const nextStatus = stepEventStatus(currentStatus(), { type: "publish" });

  if (nextStatus !== "published") return;

  snapshotStatus = "published";
  alarmSet = true;
};

export const cancelEvent = (): void => {
  const nextStatus = stepEventStatus(currentStatus(), { type: "cancel" });

  if (nextStatus !== "cancelled") return;

  snapshotStatus = "cancelled";
  alarmSet = true;
};

export const beginRemoval = (): void => {
  const nextStatus = stepEventStatus(currentStatus(), { type: "beginRemoval" });

  if (nextStatus === null) return;

  deletion = deletionStateOf(nextStatus);
  alarmSet = true;
};

export const addSignupWork = (): void => {
  if (deletion !== null || snapshotStatus === "draft") return;

  if (pendingSignup && alarmSet) return;

  pendingSignup = true;
  alarmSet = true;
};

export const wake = (): void => {
  const nextRun = stepDeliveryRun(runState, { type: "wake" });

  if (runState === "idle") {
    runState = nextRun ?? "running";
    passStage = "idle";

    return;
  }

  if (nextRun !== null) {
    runState = nextRun;
  }

  wakePending = true;
};

export const fireAlarm = (): void => {
  if (!alarmSet || runState !== "idle") return;

  alarmSet = false;
  alarmActive = true;
  runState = stepDeliveryRun(runState, { type: "wake" }) ?? "running";
  passStage = "idle";
};

export const settleStale = (recoveryFound: boolean): void => {
  if (runState === "idle" || passStage !== "idle") return;

  const keys = currentKeys();

  if (hasStaleCardAttempt(keys, hasPostAttempt)) {
    const staleState = stepCard(cardStateOf(keys), { type: "staleFound" });

    if (staleState !== null) {
      if (keyCard) {
        applyCardEvent("recovered", staleState);
      } else if (recoveryFound && discordCards > 0) {
        keyCard = true;
        applyCardEvent("recovered", staleState);
      } else {
        applyCardEvent("noAnswer", staleState);
      }
    }
  }

  passStage = "staleSettled";
};

export const flushRemoval = (): void => {
  if (runState === "idle" || passStage !== "staleSettled" || deletion !== "pending") return;

  const nextStatus = stepEventStatus(currentStatus(), { type: "finishRemoval" });

  if (nextStatus === null) return;

  pendingSignup = false;
  discordCards = 0;
  keyCard = false;
  keyPosted = false;
  keyAttempt = false;
  keyNonce = false;
  keyUnconfirmed = false;
  hasPostAttempt = false;
  deletion = deletionStateOf(nextStatus);

  if (nextStatus === "removed") {
    wasRemoved = true;
  }

  alarmSet = false;
  alarmActive = false;
  passStage = "flushed";
};

export const startCardPost = (): void => {
  if (runState === "idle" || passStage !== "staleSettled" || deletion !== null) return;

  if (snapshotStatus !== "published" || keyCard) return;

  const started = applyCardEvent("attemptStarted");

  if (started === null) return;

  hasPostAttempt = true;
  passStage = "posting";
};

export const finishCardPost = (outcome: "answered" | "refused" | "lostConfirmed" | "lostUnconfirmedPosted" | "lostUnconfirmedAbsent"): void => {
  if (runState === "idle" || passStage !== "posting") return;

  if (outcome === "answered" || outcome === "lostConfirmed") {
    discordCards = discordCards === 0 ? 1 : 2;
    keyCard = true;
    applyCardEvent("answered");
    passStage = "flushed";

    return;
  }

  if (outcome === "refused") {
    applyCardEvent("refused");
    hasPostAttempt = false;
    alarmSet = true;
    alarmActive = false;
    wakePending = false;
    runState = stepDeliveryRun(runState, { type: "passFailed" }) ?? "idle";
    passStage = "idle";

    return;
  }

  if (outcome === "lostUnconfirmedPosted") {
    discordCards = discordCards === 0 ? 1 : 2;
  }

  applyCardEvent("noAnswer");
  passStage = "flushed";
};

export const flushNoPost = (cardDeleted404: boolean, drainSignup: boolean): void => {
  if (runState === "idle" || passStage !== "staleSettled" || deletion !== null) return;

  if (cardDeleted404) {
    if (!keyCard) return;
    discordCards = 0;
    applyCardEvent("gone");
  }

  if (drainSignup) {
    pendingSignup = false;
  }

  passStage = "flushed";
};

export const finishPass = (): void => {
  if (runState === "idle" || passStage !== "flushed") return;

  if (pendingSignup && deletion === null) {
    alarmSet = true;
  }

  const nextRun = stepDeliveryRun(runState, { type: "passDone" }) ?? "idle";
  runState = nextRun;
  passStage = "idle";

  if (nextRun === "running") {
    wakePending = false;
  } else {
    alarmActive = false;
  }
};

export const failPass = (): void => {
  if (runState === "idle") return;

  alarmSet = true;
  alarmActive = false;
  wakePending = false;
  runState = stepDeliveryRun(runState, { type: "passFailed" }) ?? "idle";
  passStage = "idle";
};

export const crash = (postCreatedBeforeCrash: boolean): void => {
  if (runState === "idle") return;

  if (postCreatedBeforeCrash && passStage === "posting") {
    discordCards = discordCards === 0 ? 1 : 2;
  }

  if (alarmActive) {
    alarmSet = true;
    alarmActive = false;
  }

  runState = "idle";
  passStage = "idle";
  wakePending = false;
};

export const officerConfirmCard = (): void => {
  if (deletion !== null || isCardConfirmedPosted(currentKeys()) || discordCards === 0) return;

  if (applyCardEvent("officerConfirmed") === null) return;

  keyCard = true;
  alarmSet = true;
};

export const officerRepostCard = (): void => {
  if (deletion !== null || isCardConfirmedPosted(currentKeys()) || snapshotStatus !== "published" || discordCards > 0) {
    return;
  }

  if (applyCardEvent("officerReposts") === null) return;

  alarmSet = true;
};

export const officerMoveCard = (): void => {
  if (deletion !== null || runState !== "idle" || snapshotStatus !== "published" || keyUnconfirmed || !keyCard) return;

  if (applyCardEvent("gone") === null) return;

  discordCards = 0;
  alarmSet = true;
};

export const noSecondCard = (): boolean => discordCards <= 1;

export const removedIsFinal = (): boolean =>
  !wasRemoved || (deletion === "complete" && currentStatus() === "removed");

export const wakeNotLost = (): boolean =>
  !(runState === "idle" && wakePending && !alarmSet);

export const pendingWorkHasAlarm = (): boolean =>
  !(pendingSignup && deletion === null && runState === "idle" && !alarmSet);
