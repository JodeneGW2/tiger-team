import {
  POST_ONCE_MAX_RECOVERY_PAGES,
  POST_ONCE_PAGE_SIZE,
  commandOf,
  initialPostOnceContext,
  step,
  type PostOnceAttempt,
  type PostOnceContext,
  type PostOnceEvent,
  type PostOnceState,
} from "../../packages/core/src/lifecycle/post-once.ts";
import * as Match from "effect/Match";

type RunnerId = 1 | 2;

type RunnerPhase = "idle" | PostOnceState;

type CursorSlot = "0" | "1" | "2";

type MessageSlot = "1" | "2";

type CreateOutcome = "ok" | "lostReply" | "refused";

type PageOutcome = "short" | "full" | "stalled" | "error" | "scanError";

interface RunnerSlot {
  phase: RunnerPhase;
  ctx: PostOnceContext;
  refusedPending: boolean;
}

interface AttemptSlot {
  present: boolean;
  scanAfter: CursorSlot | null;
  scanMatch: MessageSlot | null;
}

const PAGE_OFFSET = POST_ONCE_MAX_RECOVERY_PAGES - 2;

let markedCount: 0 | 1 | 2 = 0;

let resultRef: "none" | "c:1" | "c:2" = "none";

let attempt: AttemptSlot = { present: false, scanAfter: null, scanMatch: null };

let runners: Record<RunnerId, RunnerSlot> = {
  1: { phase: "idle", ctx: initialPostOnceContext("post"), refusedPending: false },
  2: { phase: "idle", ctx: initialPostOnceContext("post"), refusedPending: false },
};

function nextCursorOf(cursor: string): CursorSlot | null {
  return Match.value(cursor).pipe(
    Match.withReturnType<CursorSlot | null>(),
    Match.when("0", () => "1"),
    Match.when("1", () => "2"),
    Match.orElse(() => null),
  );
}

function toCursorSlot(value: string | null): CursorSlot | null {
  return value === "0" || value === "1" || value === "2" ? value : null;
}

function normalizeContext(value: PostOnceState, ctx: PostOnceContext): PostOnceContext {
  const base = initialPostOnceContext("post");

  if (value === "readingRef" || value === "readingAttempt") return { ...base, mode: ctx.mode };

  if (value === "beginning") return { ...base, headBeforePost: ctx.headBeforePost };

  if (value === "rechecking" || value === "creating") return { ...base, hasAttempt: ctx.hasAttempt };

  if (value === "saving") return { ...base, matchedId: ctx.matchedId, hasAttempt: ctx.hasAttempt };

  if (value === "savingProgress") {
    return { ...base, savedScanAfter: ctx.savedScanAfter, matchedId: ctx.matchedId, progressRequired: ctx.progressRequired };
  }

  if (value === "recovering" || value === "verifying") {
    return {
      ...base,
      cursor: ctx.cursor,
      page: ctx.page,
      matchedId: ctx.matchedId,
      savedScanAfter: ctx.savedScanAfter,
      initialScanAfter: ctx.initialScanAfter,
      initialScanMatchId: ctx.initialScanMatchId,
      attemptOrigin: ctx.attemptOrigin,
      hasAttempt: ctx.hasAttempt,
    };
  }

  return base;
}

function setRunner(runner: RunnerId, phase: RunnerPhase, ctx: PostOnceContext, refusedPending: boolean): void {
  runners = { ...runners, [runner]: { phase, ctx, refusedPending } };
}

function advanceRunner(runner: RunnerId, event: PostOnceEvent, refusedPending: boolean): void {
  const slot = runners[runner];

  if (slot.phase === "idle") return;

  const after = step(slot.phase, slot.ctx, event);

  if (after === null) return;

  const adjusted: PostOnceContext = event.type === "attemptFound" && after.value === "recovering"
    ? { ...after.context, page: PAGE_OFFSET }
    : after.context;

  setRunner(runner, after.value, normalizeContext(after.value, adjusted), refusedPending);
}

export const startRunner = (runner: RunnerId, mode: "post" | "recover"): void => {
  if (runners[runner].phase !== "idle") return;

  if (runner === 2 && runners[1].phase === "idle") return;

  if (runner === 2 && mode === "recover" && !attempt.present && resultRef === "none") return;

  setRunner(runner, "readingRef", initialPostOnceContext(mode), false);
};

export const resetRunner = (runner: RunnerId): void => {
  const phase = runners[runner].phase;

  if (phase === "posted" || phase === "notPosted" || phase === "failed") {
    setRunner(runner, "idle", initialPostOnceContext("post"), false);
  }
};

export const crashRunner = (runner: RunnerId): void => {
  const phase = runners[runner].phase;

  if (phase !== "idle" && phase !== "posted" && phase !== "notPosted" && phase !== "failed") {
    setRunner(runner, "idle", initialPostOnceContext("post"), false);
  }
};

export const stepRunner = (runner: RunnerId): void => {
  const slot = runners[runner];

  if (slot.phase === "idle") return;

  const command = commandOf({ value: slot.phase, context: slot.ctx });

  if (command === null) return;

  if (command.kind === "readResultRef") {
    advanceRunner(runner, resultRef === "none" ? { type: "refAbsent" } : { type: "refFound", resultRef }, slot.refusedPending);

    return;
  }

  if (command.kind === "readAttempt") {
    if (!attempt.present) {
      advanceRunner(runner, { type: "attemptAbsent" }, slot.refusedPending);

      return;
    }

    const other = runners[runner === 1 ? 2 : 1].phase;

    if (other === "recovering" || other === "verifying" || other === "savingProgress") return;

    const saved: PostOnceAttempt = {
      headBeforePost: "0",
      scanAfter: attempt.scanAfter,
      scanMatchId: attempt.scanMatch,
      origin: "attempt",
    };

    advanceRunner(runner, { type: "attemptFound", attempt: saved }, slot.refusedPending);

    return;
  }

  if (command.kind === "listRecentMessages") {
    const event: PostOnceEvent = markedCount >= 2
      ? { type: "duplicateFound" }
      : { type: "recentScanned", matchedId: markedCount === 1 ? "1" : null, headBeforePost: "0" };

    advanceRunner(runner, event, slot.refusedPending);

    return;
  }

  if (command.kind === "beginAttempt") {
    if (attempt.present) {
      advanceRunner(runner, { type: "callFailed" }, slot.refusedPending);

      return;
    }

    attempt = { present: true, scanAfter: null, scanMatch: null };
    advanceRunner(runner, { type: "begun" }, slot.refusedPending);

    return;
  }

  if (command.kind === "setResultRef") {
    const committed: "c:1" | "c:2" = command.matchedId === "2" ? "c:2" : "c:1";
    resultRef = committed;
    advanceRunner(runner, { type: "saved", resultRef: committed }, slot.refusedPending);

    return;
  }

  if (command.kind === "updateAttempt") {
    if (attempt.present) {
      attempt = {
        present: true,
        scanAfter: toCursorSlot(command.scanAfter),
        scanMatch: Match.value(command.scanMatchId).pipe(
          Match.withReturnType<MessageSlot | null>(),
          Match.when("2", () => "2"),
          Match.when("1", () => "1"),
          Match.orElse(() => null),
        ),
      };
    }

    advanceRunner(runner, { type: "progressSaved" }, slot.refusedPending);

    return;
  }

  if (command.kind === "clearAttempt") {
    attempt = { present: false, scanAfter: null, scanMatch: null };
    advanceRunner(runner, { type: "cleared" }, false);
  }
};

export const createMessage = (runner: RunnerId, outcome: CreateOutcome): void => {
  const slot = runners[runner];

  if (slot.phase === "idle") return;

  const command = commandOf({ value: slot.phase, context: slot.ctx });

  if (command === null || command.kind !== "createMessage") return;

  if (outcome === "refused") {
    advanceRunner(runner, { type: "refused" }, true);

    return;
  }

  const assignedId: MessageSlot = markedCount === 0 ? "1" : "2";
  markedCount = markedCount === 0 ? 1 : 2;
  advanceRunner(runner, outcome === "lostReply" ? { type: "callFailed" } : { type: "created", messageId: assignedId }, slot.refusedPending);
};

export const scanRecoveryPage = (runner: RunnerId, pageOutcome: PageOutcome): void => {
  const slot = runners[runner];

  if (slot.phase === "idle") return;

  const command = commandOf({ value: slot.phase, context: slot.ctx });

  if (command === null || command.kind !== "listRecoveryPage") return;

  if (pageOutcome === "error" || pageOutcome === "scanError") {
    advanceRunner(runner, { type: pageOutcome === "error" ? "callFailed" : "scanFailed" }, slot.refusedPending);

    return;
  }

  if (markedCount >= 2) {
    advanceRunner(runner, { type: "duplicateFound" }, slot.refusedPending);

    return;
  }

  const nextCursor = nextCursorOf(command.cursor);
  const pageMatchesMsg = command.cursor === "1" && markedCount === 1;
  const isFull = pageOutcome === "full" && nextCursor !== null;
  const isStalled = pageOutcome === "stalled";

  advanceRunner(
    runner,
    {
      type: "pageRead",
      pageLength: isStalled || isFull ? POST_ONCE_PAGE_SIZE : pageMatchesMsg ? 1 : 0,
      matchedId: pageMatchesMsg ? "1" : slot.ctx.matchedId,
      nextCursor: isStalled ? command.cursor : isFull ? nextCursor : null,
      advanced: isFull,
    },
    slot.refusedPending,
  );
};

export const verifyHistory = (runner: RunnerId, readable: boolean): void => {
  const slot = runners[runner];

  if (slot.phase === "idle") return;

  const command = commandOf({ value: slot.phase, context: slot.ctx });

  if (command === null || command.kind !== "verifyHistoryReadable") return;

  advanceRunner(runner, { type: "readable", readable }, slot.refusedPending);
};

export const noDoublePost = (): boolean => markedCount <= 1;

export const refMeansPosted = (): boolean => resultRef === "none" || markedCount >= 1;

export const refusalLeavesNoAttempt = (): boolean =>
  !(runners[1].phase === "failed" && runners[1].refusedPending) &&
  !(runners[2].phase === "failed" && runners[2].refusedPending);
