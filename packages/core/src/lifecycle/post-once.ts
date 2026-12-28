import { createFSM } from "xstate/fsm";
import * as Schema from "effect/Schema";
import { next, type StateTable } from "./table.ts";

export const POST_ONCE_RECOVERY_LIMIT = 25;

export const POST_ONCE_PAGE_SIZE = 100;

export const POST_ONCE_MAX_RECOVERY_PAGES = 10;

export const POST_ONCE_STATES = [
  "readingRef",
  "readingAttempt",
  "recovering",
  "verifying",
  "scanningRecent",
  "beginning",
  "rechecking",
  "creating",
  "saving",
  "savingProgress",
  "clearingPosted",
  "clearingFailed",
  "posted",
  "notPosted",
  "failed",
] as const;

export const PostOnceState = Schema.Literals(POST_ONCE_STATES);

export type PostOnceState = typeof PostOnceState.Type;

export type PostOnceMode = "post" | "recover";

export type PostOnceAttemptOrigin = "attempt" | "legacy";

export type PostOnceFailureReason =
  | "duplicate"
  | "incomplete"
  | "legacy_unconfirmed"
  | "stalled"
  | "unconfirmed"
  | "unreadable";

export interface PostOnceAttempt {
  readonly headBeforePost: string | null;
  readonly scanAfter: string | null;
  readonly scanMatchId: string | null;
  readonly origin?: PostOnceAttemptOrigin | undefined;
}

export interface PostOnceContext {
  readonly mode: PostOnceMode;
  readonly cursor: string | null;
  readonly page: number;
  readonly matchedId: string | null;
  readonly savedScanAfter: string | null;
  readonly initialScanAfter: string | null;
  readonly initialScanMatchId: string | null;
  readonly attemptOrigin: PostOnceAttemptOrigin | null;
  readonly headBeforePost: string | null;
  readonly resultRef: string | null;
  readonly hasAttempt: boolean;
  readonly progressRequired: boolean;
  readonly reason: PostOnceFailureReason | null;
}

export interface PostOnceSnapshot {
  readonly value: PostOnceState;
  readonly context: PostOnceContext;
}

export const postOnceStates = {
  readingRef: {
    on: {
      refFound: { target: "posted" },
      refAbsent: { target: "readingAttempt" },
      callFailed: { target: "failed" },
    },
  },
  readingAttempt: {
    on: {
      attemptFound: { target: "recovering" },
      attemptInvalid: { target: "failed" },
      attemptAbsentPost: { target: "scanningRecent" },
      attemptAbsentRecover: { target: "notPosted" },
      callFailed: { target: "failed" },
    },
  },
  recovering: {
    on: {
      pageAdvanced: { target: "recovering" },
      pageMatched: { target: "saving" },
      pageNeedsVerify: { target: "verifying" },
      pageLimitReached: { target: "savingProgress" },
      pageMissing: { target: "failed" },
      pageMissingWithProgress: { target: "savingProgress" },
      pageStalled: { target: "failed" },
      pageStalledWithProgress: { target: "savingProgress" },
      duplicateFound: { target: "failed" },
      scanFailed: { target: "failed" },
      callFailed: { target: "failed" },
      callFailedWithProgress: { target: "savingProgress" },
    },
  },
  verifying: {
    on: {
      readable: { target: "saving" },
      unreadable: { target: "failed" },
      unreadableWithProgress: { target: "savingProgress" },
      callFailed: { target: "failed" },
      callFailedWithProgress: { target: "savingProgress" },
    },
  },
  scanningRecent: {
    on: {
      recentMatched: { target: "saving" },
      recentUnmatched: { target: "beginning" },
      duplicateFound: { target: "failed" },
      callFailed: { target: "failed" },
    },
  },
  beginning: {
    on: {
      begun: { target: "rechecking" },
      callFailed: { target: "failed" },
    },
  },
  rechecking: {
    on: {
      refFound: { target: "clearingPosted" },
      refAbsent: { target: "creating" },
      callFailed: { target: "clearingFailed" },
    },
  },
  creating: {
    on: {
      created: { target: "saving" },
      refused: { target: "clearingFailed" },
      callFailed: { target: "failed" },
    },
  },
  saving: {
    on: {
      savedDirect: { target: "posted" },
      savedWithAttempt: { target: "clearingPosted" },
      callFailed: { target: "failed" },
    },
  },
  savingProgress: {
    on: {
      progressSaved: { target: "failed" },
      callFailed: { target: "failed" },
    },
  },
  clearingPosted: {
    on: {
      cleared: { target: "posted" },
    },
  },
  clearingFailed: {
    on: {
      cleared: { target: "failed" },
    },
  },
  posted: {},
  notPosted: {},
  failed: {},
} as const satisfies StateTable<PostOnceState>;

type StateEvents<T> = T extends { readonly on: infer TOn } ? keyof TOn & string : never;

export type PostOnceTableEvent = StateEvents<(typeof postOnceStates)[PostOnceState]>;

export interface PostOnceTableEventObject {
  readonly type: PostOnceTableEvent;
}

export type PostOnceEvent =
  | { readonly type: "refFound"; readonly resultRef: string }
  | { readonly type: "refAbsent" }
  | { readonly type: "attemptFound"; readonly attempt: PostOnceAttempt }
  | { readonly type: "attemptAbsent" }
  | {
      readonly type: "pageRead";
      readonly pageLength: number;
      readonly matchedId: string | null;
      readonly nextCursor: string | null;
      readonly advanced: boolean;
    }
  | { readonly type: "readable"; readonly readable: boolean }
  | {
      readonly type: "recentScanned";
      readonly matchedId: string | null;
      readonly headBeforePost: string | null;
    }
  | { readonly type: "begun" }
  | { readonly type: "created"; readonly messageId: string }
  | { readonly type: "refused" }
  | { readonly type: "duplicateFound" }
  | { readonly type: "scanFailed" }
  | { readonly type: "callFailed" }
  | { readonly type: "saved"; readonly resultRef: string }
  | { readonly type: "progressSaved" }
  | { readonly type: "cleared" };

export interface PostOnceTransitionDecision {
  readonly tableEvent: PostOnceTableEvent;
  readonly context: PostOnceContext;
}

export type PostOnceCommand =
  | { readonly kind: "readResultRef" }
  | { readonly kind: "readAttempt" }
  | { readonly kind: "listRecoveryPage"; readonly cursor: string; readonly limit: number }
  | { readonly kind: "verifyHistoryReadable" }
  | { readonly kind: "listRecentMessages"; readonly limit: number }
  | { readonly kind: "beginAttempt"; readonly headBeforePost: string | null }
  | { readonly kind: "createMessage" }
  | { readonly kind: "setResultRef"; readonly matchedId: string }
  | {
      readonly kind: "updateAttempt";
      readonly scanAfter: string | null;
      readonly scanMatchId: string | null;
      readonly ignoreFailure: boolean;
    }
  | { readonly kind: "clearAttempt"; readonly ignoreFailure: true };

export interface PostOnceProgressComparison {
  readonly initialScanAfter: string | null;
  readonly initialScanMatchId: string | null;
  readonly savedScanAfter: string | null;
  readonly matchedId: string | null;
}

export function initialPostOnceContext(mode: PostOnceMode): PostOnceContext {
  return {
    mode,
    cursor: null,
    page: 0,
    matchedId: null,
    savedScanAfter: null,
    initialScanAfter: null,
    initialScanMatchId: null,
    attemptOrigin: null,
    headBeforePost: null,
    resultRef: null,
    hasAttempt: false,
    progressRequired: false,
    reason: null,
  };
}

export const postOnceMachine = createFSM<
  PostOnceContext,
  PostOnceTableEventObject,
  typeof postOnceStates
>({
  initial: "readingRef",
  context: initialPostOnceContext("post"),
  states: postOnceStates,
});

export function initialPostOnceSnapshot(mode: PostOnceMode): PostOnceSnapshot {
  return {
    value: postOnceMachine.initialState.value,
    context: initialPostOnceContext(mode),
  };
}

export function initialRecoveryCursor(attempt: PostOnceAttempt): string {
  return attempt.scanAfter ?? attempt.headBeforePost ?? "0";
}

export function isValidSnowflake(value: string): boolean {
  return /^[0-9]+$/u.test(value);
}

export function nextRecoveryPage(page: number): number {
  return page + 1;
}

export function isPageLimitReached(page: number): boolean {
  return page >= POST_ONCE_MAX_RECOVERY_PAGES;
}

export function missingAttemptReason(
  origin: PostOnceAttemptOrigin | null,
): "legacy_unconfirmed" | "unconfirmed" {
  return origin === "legacy" ? "legacy_unconfirmed" : "unconfirmed";
}

export function hasUnsavedProgress(progress: PostOnceProgressComparison): boolean {
  return (
    progress.savedScanAfter !== progress.initialScanAfter ||
    progress.matchedId !== progress.initialScanMatchId
  );
}

export function isPostMode(mode: PostOnceMode): boolean {
  return mode === "post";
}

export function postOnceFailureMessage(
  reason: PostOnceFailureReason,
  invalidCursor = false,
): string {
  if (reason === "duplicate") {
    return "Multiple matching bot-authored messages were found for this post";
  }

  if (reason === "incomplete") {
    return "Post-once recovery reached the page limit before confirming the message";
  }

  if (reason === "legacy_unconfirmed") {
    return "No matching bot-authored message was found for this pre-upgrade post";
  }

  if (reason === "unconfirmed") {
    return "No matching bot-authored message was found after the send attempt";
  }

  if (reason === "unreadable") {
    return "Channel history readability could not be verified";
  }

  return invalidCursor
    ? "Post-once recovery cursor is invalid"
    : "Post-once recovery pagination did not advance";
}

export function decidePostOnceTransition(
  value: PostOnceState,
  context: PostOnceContext,
  event: PostOnceEvent,
): PostOnceTransitionDecision | null {
  if (event.type === "refFound") {
    return {
      tableEvent: "refFound",
      context: { ...context, resultRef: event.resultRef },
    };
  }

  if (event.type === "refAbsent") {
    return { tableEvent: "refAbsent", context };
  }

  if (event.type === "attemptFound") {
    const startCursor = initialRecoveryCursor(event.attempt);
    const valid = isValidSnowflake(startCursor);

    return {
      tableEvent: valid ? "attemptFound" : "attemptInvalid",
      context: {
        ...context,
        cursor: valid ? startCursor : null,
        page: 0,
        matchedId: event.attempt.scanMatchId,
        savedScanAfter: event.attempt.scanAfter,
        initialScanAfter: event.attempt.scanAfter,
        initialScanMatchId: event.attempt.scanMatchId,
        attemptOrigin: event.attempt.origin === "legacy" ? "legacy" : "attempt",
        hasAttempt: true,
        progressRequired: false,
        reason: valid ? null : "stalled",
      },
    };
  }

  if (event.type === "attemptAbsent") {
    return {
      tableEvent: isPostMode(context.mode) ? "attemptAbsentPost" : "attemptAbsentRecover",
      context,
    };
  }

  if (event.type === "pageRead") {
    if (context.cursor === null || event.pageLength < 0) return null;

    if (event.pageLength < POST_ONCE_PAGE_SIZE) {
      if (event.pageLength === 0 && context.matchedId !== null) {
        return { tableEvent: "pageNeedsVerify", context };
      }

      if (event.pageLength > 0 && event.matchedId !== null) {
        return {
          tableEvent: "pageMatched",
          context: { ...context, matchedId: event.matchedId },
        };
      }

      const updated: PostOnceContext = {
        ...context,
        matchedId: null,
        progressRequired: false,
        reason: missingAttemptReason(context.attemptOrigin),
      };

      return {
        tableEvent: hasUnsavedProgress(updated) ? "pageMissingWithProgress" : "pageMissing",
        context: updated,
      };
    }

    if (event.nextCursor === null || !event.advanced) {
      const updated: PostOnceContext = {
        ...context,
        matchedId: event.matchedId,
        progressRequired: false,
        reason: "stalled",
      };

      return {
        tableEvent: hasUnsavedProgress(updated) ? "pageStalledWithProgress" : "pageStalled",
        context: updated,
      };
    }

    const nextPage = nextRecoveryPage(context.page);
    const limitReached = isPageLimitReached(nextPage);

    return {
      tableEvent: limitReached ? "pageLimitReached" : "pageAdvanced",
      context: {
        ...context,
        cursor: event.nextCursor,
        page: nextPage,
        matchedId: event.matchedId,
        savedScanAfter: event.nextCursor,
        progressRequired: limitReached,
        reason: limitReached ? "incomplete" : null,
      },
    };
  }

  if (event.type === "readable") {
    if (event.readable) {
      return { tableEvent: "readable", context };
    }

    const updated: PostOnceContext = {
      ...context,
      progressRequired: false,
      reason: "unreadable",
    };

    return {
      tableEvent: hasUnsavedProgress(updated) ? "unreadableWithProgress" : "unreadable",
      context: updated,
    };
  }

  if (event.type === "recentScanned") {
    return {
      tableEvent: event.matchedId !== null ? "recentMatched" : "recentUnmatched",
      context: {
        ...context,
        matchedId: event.matchedId,
        headBeforePost: event.headBeforePost,
        hasAttempt: false,
      },
    };
  }

  if (event.type === "begun") {
    return {
      tableEvent: "begun",
      context: { ...context, hasAttempt: true },
    };
  }

  if (event.type === "created") {
    return {
      tableEvent: "created",
      context: { ...context, matchedId: event.messageId, hasAttempt: true },
    };
  }

  if (event.type === "refused") {
    return {
      tableEvent: "refused",
      context: { ...context, reason: null },
    };
  }

  if (event.type === "duplicateFound") {
    return {
      tableEvent: "duplicateFound",
      context: { ...context, progressRequired: false, reason: "duplicate" },
    };
  }

  if (event.type === "scanFailed") {
    return {
      tableEvent: "scanFailed",
      context: { ...context, progressRequired: false, reason: null },
    };
  }

  if (event.type === "callFailed") {
    if (value === "savingProgress" && !context.progressRequired) {
      return null;
    }

    const saveProgress =
      (value === "recovering" || value === "verifying") && hasUnsavedProgress(context);

    return {
      tableEvent: saveProgress ? "callFailedWithProgress" : "callFailed",
      context: { ...context, progressRequired: false, reason: null },
    };
  }

  if (event.type === "saved") {
    return {
      tableEvent: context.hasAttempt ? "savedWithAttempt" : "savedDirect",
      context: { ...context, resultRef: event.resultRef },
    };
  }

  if (event.type === "progressSaved") {
    return { tableEvent: "progressSaved", context };
  }

  return { tableEvent: "cleared", context };
}

export function step(
  value: PostOnceState,
  context: PostOnceContext,
  event: PostOnceEvent,
): PostOnceSnapshot | null {
  const decision = decidePostOnceTransition(value, context, event);

  if (decision === null) return null;

  if (next(postOnceStates, value, decision.tableEvent) === null) return null;

  const [transitioned] = postOnceMachine.transition(
    { ...postOnceMachine.initialState, value, context: decision.context },
    { type: decision.tableEvent },
  );

  return { value: transitioned.value, context: transitioned.context };
}

export function commandOf(snapshot: PostOnceSnapshot): PostOnceCommand | null {
  const { value, context } = snapshot;

  if (value === "readingRef" || value === "rechecking") {
    return { kind: "readResultRef" };
  }

  if (value === "readingAttempt") {
    return { kind: "readAttempt" };
  }

  if (value === "recovering") {
    return context.cursor === null
      ? null
      : { kind: "listRecoveryPage", cursor: context.cursor, limit: POST_ONCE_PAGE_SIZE };
  }

  if (value === "verifying") {
    return { kind: "verifyHistoryReadable" };
  }

  if (value === "scanningRecent") {
    return { kind: "listRecentMessages", limit: POST_ONCE_RECOVERY_LIMIT };
  }

  if (value === "beginning") {
    return { kind: "beginAttempt", headBeforePost: context.headBeforePost };
  }

  if (value === "creating") {
    return { kind: "createMessage" };
  }

  if (value === "saving") {
    return context.matchedId === null
      ? null
      : { kind: "setResultRef", matchedId: context.matchedId };
  }

  if (value === "savingProgress") {
    return {
      kind: "updateAttempt",
      scanAfter: context.savedScanAfter,
      scanMatchId: context.matchedId,
      ignoreFailure: !context.progressRequired,
    };
  }

  if (value === "clearingPosted" || value === "clearingFailed") {
    return { kind: "clearAttempt", ignoreFailure: true };
  }

  return null;
}
