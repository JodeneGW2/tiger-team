import assert from "node:assert/strict";
import { effectTransport, type FakeMessageTransport } from "../fake-message-transport.ts";
import { describe, it } from "node:test";
import {
  commandOf,
  hasUnsavedProgress,
  initialPostOnceContext,
  initialPostOnceSnapshot,
  initialRecoveryCursor,
  isPageLimitReached,
  isPostMode,
  isValidSnowflake,
  missingAttemptReason,
  nextRecoveryPage,
  POST_ONCE_MAX_RECOVERY_PAGES,
  POST_ONCE_PAGE_SIZE,
  POST_ONCE_RECOVERY_LIMIT,
  POST_ONCE_STATES,
  postOnceFailureMessage,
  postOnceMachine,
  postOnceStates,
  step,
  type PostOnceAttempt,
  type PostOnceCommand,
  type PostOnceEvent,
  type PostOnceSnapshot,
  type PostOnceState,
  type PostOnceTableEvent,
} from "@tiger/core/lifecycle/post-once";
import { next, sourcesOf, targetOf } from "@tiger/core/lifecycle/table";
import {
  DISCORD_POST_MARKER_PREFIX,
  postOnce,
  PostOnceError,
  recoverPostOnce,
  withHiddenMarker,
  type PostOnceLedger,
  type PostOnceScanProgress,
} from "../../../../packages/core/src/discord/post-once.ts";
import { DiscordHttpError } from "../../../../packages/core/src/discord/client.ts";
import type { DiscordMessage } from "@tiger/core/discord-message";
import * as Effect from "effect/Effect";
import { runPure } from "../run-effect.ts";

const ALL_TABLE_EVENTS: readonly PostOnceTableEvent[] = [
  ...new Set(
    POST_ONCE_STATES.flatMap((state) => {
      const node = postOnceStates[state];

      return "on" in node ? Object.keys(node.on) : [];
    }),
  ),
].filter((event): event is PostOnceTableEvent =>
  POST_ONCE_STATES.some((state) => {
    const node = postOnceStates[state];

    return "on" in node && Object.hasOwn(node.on, event);
  }),
);

function commandLabel(command: PostOnceCommand): string {
  if (command.kind === "readResultRef") return "ledger.readResultRef";

  if (command.kind === "readAttempt") return "ledger.readAttempt";

  if (command.kind === "listRecoveryPage") return `transport.listMessages(${command.limit},after=${command.cursor})`;

  if (command.kind === "verifyHistoryReadable") return "transport.verifyHistoryReadable";

  if (command.kind === "listRecentMessages") return `transport.listMessages(${command.limit})`;

  if (command.kind === "beginAttempt") return `ledger.beginAttempt(${String(command.headBeforePost)})`;

  if (command.kind === "createMessage") return "transport.createMessage";

  if (command.kind === "setResultRef") return `ledger.setResultRef(${command.matchedId})`;

  if (command.kind === "updateAttempt") {
    return `ledger.updateAttempt(${String(command.scanAfter)},${String(command.scanMatchId)})`;
  }

  return "ledger.clearAttempt";
}

interface MachineScriptResult {
  readonly calls: readonly string[];
  readonly snapshot: PostOnceSnapshot;
}

function runMachineScript(
  mode: "post" | "recover",
  events: readonly PostOnceEvent[],
): MachineScriptResult {
  const calls: string[] = [];
  let snapshot = initialPostOnceSnapshot(mode);

  for (const event of events) {
    const command = commandOf(snapshot);
    assert.ok(command !== null, `expected command in ${snapshot.value} before ${event.type}`);
    calls.push(commandLabel(command));
    const after = step(snapshot.value, snapshot.context, event);
    assert.ok(after !== null, `expected transition from ${snapshot.value} on ${event.type}`);
    snapshot = after;
  }

  assert.equal(commandOf(snapshot), null, `expected end state after script, got ${snapshot.value}`);

  return { calls, snapshot };
}

describe("post-once lifecycle module", () => {
  it("keeps static postOnceStates identical to postOnceMachine.transition across every state and table event", () => {
    let checked = 0;

    for (const state of POST_ONCE_STATES) {
      const snapshot = { ...postOnceMachine.initialState, value: state };

      for (const tableEvent of ALL_TABLE_EVENTS) {
        const [after, effects] = postOnceMachine.transition(snapshot, { type: tableEvent });
        const computed = next(postOnceStates, state, tableEvent);

        assert.deepEqual(effects, []);
        assert.equal(computed ?? state, after.value, `${state} + ${tableEvent}`);
        assert.equal(computed !== null, sourcesOf<PostOnceState>(postOnceStates, tableEvent).includes(state), `${state} + ${tableEvent} source membership`);
        checked += 1;
      }

      assert.equal(next(postOnceStates, state, "unknownEvent"), null);
      assert.equal(next(postOnceStates, state, "toString"), null);
      assert.equal(next(postOnceStates, state, "constructor"), null);
    }

    assert.equal(checked, POST_ONCE_STATES.length * ALL_TABLE_EVENTS.length);
    assert.equal(targetOf(postOnceStates, "begun"), "rechecking");
    assert.equal(targetOf(postOnceStates, "created"), "saving");
    assert.equal(targetOf(postOnceStates, "refused"), "clearingFailed");
    assert.equal(targetOf(postOnceStates, "savedDirect"), "posted");
    assert.equal(targetOf(postOnceStates, "savedWithAttempt"), "clearingPosted");
    assert.equal(targetOf(postOnceStates, "pageNeedsVerify"), "verifying");
    assert.deepEqual(sourcesOf(postOnceStates, "refFound"), ["readingRef", "rechecking"]);
    assert.equal(targetOf(postOnceStates, "refFound"), null);
  });

  it("evaluates every pure guard and helper function accurately", () => {
    assert.equal(POST_ONCE_RECOVERY_LIMIT, 25);
    assert.equal(POST_ONCE_PAGE_SIZE, 100);
    assert.equal(POST_ONCE_MAX_RECOVERY_PAGES, 10);

    assert.equal(initialRecoveryCursor({ headBeforePost: null, scanAfter: null, scanMatchId: null }), "0");
    assert.equal(initialRecoveryCursor({ headBeforePost: "50", scanAfter: null, scanMatchId: null }), "50");
    assert.equal(initialRecoveryCursor({ headBeforePost: "50", scanAfter: "75", scanMatchId: null }), "75");

    assert.equal(isValidSnowflake(""), false);
    assert.equal(isValidSnowflake("abc"), false);
    assert.equal(isValidSnowflake("-1"), false);
    assert.equal(isValidSnowflake("12a"), false);
    assert.equal(isValidSnowflake(" 1"), false);
    assert.equal(isValidSnowflake("0"), true);
    assert.equal(isValidSnowflake("007"), true);
    assert.equal(isValidSnowflake("700000000000000100"), true);

    assert.equal(nextRecoveryPage(0), 1);
    assert.equal(nextRecoveryPage(9), 10);
    assert.equal(isPageLimitReached(0), false);
    assert.equal(isPageLimitReached(9), false);
    assert.equal(isPageLimitReached(10), true);
    assert.equal(isPageLimitReached(11), true);

    assert.equal(missingAttemptReason("legacy"), "legacy_unconfirmed");
    assert.equal(missingAttemptReason("attempt"), "unconfirmed");
    assert.equal(missingAttemptReason(null), "unconfirmed");

    assert.equal(
      hasUnsavedProgress({ initialScanAfter: null, initialScanMatchId: null, savedScanAfter: null, matchedId: null }),
      false,
    );
    assert.equal(
      hasUnsavedProgress({ initialScanAfter: "10", initialScanMatchId: "20", savedScanAfter: "10", matchedId: "20" }),
      false,
    );
    assert.equal(
      hasUnsavedProgress({ initialScanAfter: null, initialScanMatchId: null, savedScanAfter: "10", matchedId: null }),
      true,
    );
    assert.equal(
      hasUnsavedProgress({ initialScanAfter: null, initialScanMatchId: null, savedScanAfter: null, matchedId: "20" }),
      true,
    );

    assert.equal(isPostMode("post"), true);
    assert.equal(isPostMode("recover"), false);

    assert.equal(postOnceFailureMessage("duplicate"), "Multiple matching bot-authored messages were found for this post");
    assert.equal(postOnceFailureMessage("incomplete"), "Post-once recovery reached the page limit before confirming the message");
    assert.equal(postOnceFailureMessage("legacy_unconfirmed"), "No matching bot-authored message was found for this pre-upgrade post");
    assert.equal(postOnceFailureMessage("unconfirmed"), "No matching bot-authored message was found after the send attempt");
    assert.equal(postOnceFailureMessage("unreadable"), "Channel history readability could not be verified");
    assert.equal(postOnceFailureMessage("stalled", true), "Post-once recovery cursor is invalid");
    assert.equal(postOnceFailureMessage("stalled", false), "Post-once recovery pagination did not advance");
  });

  it("refuses illegal events in every end state and guards invalid inputs", () => {
    const baseCtx = initialPostOnceContext("post");

    const sampleEvents: readonly PostOnceEvent[] = [
      { type: "refFound", resultRef: "c:1" },
      { type: "refAbsent" },
      { type: "attemptFound", attempt: { headBeforePost: null, scanAfter: null, scanMatchId: null } },
      { type: "attemptAbsent" },
      { type: "pageRead", pageLength: 0, matchedId: null, nextCursor: null, advanced: false },
      { type: "readable", readable: true },
      { type: "recentScanned", matchedId: null, headBeforePost: null },
      { type: "begun" },
      { type: "created", messageId: "1" },
      { type: "refused" },
      { type: "duplicateFound" },
      { type: "scanFailed" },
      { type: "callFailed" },
      { type: "saved", resultRef: "c:1" },
      { type: "progressSaved" },
      { type: "cleared" },
    ];

    for (const endState of ["posted", "notPosted", "failed"] as const) {
      assert.equal(commandOf({ value: endState, context: baseCtx }), null);

      for (const event of sampleEvents) {
        assert.equal(step(endState, baseCtx, event), null, `${endState} must refuse ${event.type}`);
      }
    }

    assert.equal(
      step("recovering", baseCtx, { type: "pageRead", pageLength: 0, matchedId: null, nextCursor: null, advanced: false }),
      null,
      "recovering with null cursor refuses pageRead",
    );
    assert.equal(
      step("recovering", { ...baseCtx, cursor: "0" }, { type: "pageRead", pageLength: -1, matchedId: null, nextCursor: null, advanced: false }),
      null,
      "negative pageLength is refused",
    );
    assert.equal(
      step("savingProgress", { ...baseCtx, progressRequired: false }, { type: "callFailed" }),
      null,
      "best-effort savingProgress refuses callFailed",
    );
    assert.equal(
      step("savingProgress", { ...baseCtx, progressRequired: true, reason: "incomplete" }, { type: "callFailed" })?.value,
      "failed",
      "required savingProgress allows callFailed",
    );
    assert.equal(
      step("savingProgress", { ...baseCtx, progressRequired: true, reason: "incomplete" }, { type: "callFailed" })?.context.reason,
      null,
    );
    assert.equal(commandOf({ value: "recovering", context: baseCtx }), null);
    assert.equal(commandOf({ value: "saving", context: baseCtx }), null);
  });

  it("drives every core protocol path through step and commandOf", () => {
    const firstPost = runMachineScript("post", [
      { type: "refAbsent" },
      { type: "attemptAbsent" },
      { type: "recentScanned", matchedId: null, headBeforePost: "700000000000000005" },
      { type: "begun" },
      { type: "refAbsent" },
      { type: "created", messageId: "700000000000000006" },
      { type: "saved", resultRef: "channel-1:700000000000000006" },
      { type: "cleared" },
    ]);

    assert.equal(firstPost.snapshot.value, "posted");
    assert.equal(firstPost.snapshot.context.resultRef, "channel-1:700000000000000006");
    assert.deepEqual(firstPost.calls, [
      "ledger.readResultRef",
      "ledger.readAttempt",
      "transport.listMessages(25)",
      "ledger.beginAttempt(700000000000000005)",
      "ledger.readResultRef",
      "transport.createMessage",
      "ledger.setResultRef(700000000000000006)",
      "ledger.clearAttempt",
    ]);

    const recentMatch = runMachineScript("post", [
      { type: "refAbsent" },
      { type: "attemptAbsent" },
      { type: "recentScanned", matchedId: "700000000000000009", headBeforePost: "700000000000000009" },
      { type: "saved", resultRef: "channel-1:700000000000000009" },
    ]);

    assert.equal(recentMatch.snapshot.value, "posted");
    assert.deepEqual(recentMatch.calls, [
      "ledger.readResultRef",
      "ledger.readAttempt",
      "transport.listMessages(25)",
      "ledger.setResultRef(700000000000000009)",
    ]);

    const recoverEmpty = runMachineScript("recover", [
      { type: "refAbsent" },
      { type: "attemptAbsent" },
    ]);

    assert.equal(recoverEmpty.snapshot.value, "notPosted");
    assert.deepEqual(recoverEmpty.calls, [
      "ledger.readResultRef",
      "ledger.readAttempt",
    ]);

    const refusedCreate = runMachineScript("post", [
      { type: "refAbsent" },
      { type: "attemptAbsent" },
      { type: "recentScanned", matchedId: null, headBeforePost: null },
      { type: "begun" },
      { type: "refAbsent" },
      { type: "refused" },
      { type: "cleared" },
    ]);

    assert.equal(refusedCreate.snapshot.value, "failed");
    assert.equal(refusedCreate.snapshot.context.reason, null);
    assert.equal(refusedCreate.calls.at(-1), "ledger.clearAttempt");

    const ambiguousCreate = runMachineScript("post", [
      { type: "refAbsent" },
      { type: "attemptAbsent" },
      { type: "recentScanned", matchedId: null, headBeforePost: null },
      { type: "begun" },
      { type: "refAbsent" },
      { type: "callFailed" },
    ]);

    assert.equal(ambiguousCreate.snapshot.value, "failed");
    assert.equal(ambiguousCreate.calls.at(-1), "transport.createMessage");

    const pageLimitEvents: PostOnceEvent[] = [
      { type: "refAbsent" },
      { type: "attemptFound", attempt: { headBeforePost: "0", scanAfter: null, scanMatchId: null } },
      ...Array.from({ length: POST_ONCE_MAX_RECOVERY_PAGES }, (_, index): PostOnceEvent => ({
        type: "pageRead",
        pageLength: POST_ONCE_PAGE_SIZE,
        matchedId: "50",
        nextCursor: String((index + 1) * 100),
        advanced: true,
      })),
      { type: "progressSaved" },
    ];

    const pageLimit = runMachineScript("post", pageLimitEvents);
    assert.equal(pageLimit.snapshot.value, "failed");
    assert.equal(pageLimit.snapshot.context.reason, "incomplete");
    assert.equal(pageLimit.calls.at(-1), "ledger.updateAttempt(1000,50)");
  });

  it("enforces exact failure and progress-saving transitions for every error step", () => {
    const postStart = initialPostOnceSnapshot("post");

    assert.equal(step("readingRef", postStart.context, { type: "callFailed" })?.value, "failed");
    assert.equal(step("readingAttempt", postStart.context, { type: "callFailed" })?.value, "failed");

    const invalidAttempt = step("readingAttempt", postStart.context, {
      type: "attemptFound",
      attempt: { headBeforePost: "bad-cursor", scanAfter: null, scanMatchId: null },
    });

    assert.equal(invalidAttempt?.value, "failed");
    assert.equal(invalidAttempt?.context.reason, "stalled");
    assert.equal(invalidAttempt?.context.cursor, null);

    const recNoProgress = step("readingAttempt", postStart.context, {
      type: "attemptFound",
      attempt: { headBeforePost: "100", scanAfter: null, scanMatchId: null },
    });

    assert.ok(recNoProgress);
    assert.equal(recNoProgress.value, "recovering");
    assert.equal(step("recovering", recNoProgress.context, { type: "callFailed" })?.value, "failed");

    const stalledNotAdvanced = step("recovering", recNoProgress.context, {
      type: "pageRead",
      pageLength: POST_ONCE_PAGE_SIZE,
      matchedId: null,
      nextCursor: "100",
      advanced: false,
    });

    assert.equal(stalledNotAdvanced?.value, "failed");
    assert.equal(stalledNotAdvanced?.context.reason, "stalled");

    const stalledNullCursor = step("recovering", recNoProgress.context, {
      type: "pageRead",
      pageLength: POST_ONCE_PAGE_SIZE,
      matchedId: null,
      nextCursor: null,
      advanced: true,
    });

    assert.equal(stalledNullCursor?.value, "failed");
    assert.equal(stalledNullCursor?.context.reason, "stalled");

    const recWithProgress = step("recovering", recNoProgress.context, {
      type: "pageRead",
      pageLength: POST_ONCE_PAGE_SIZE,
      matchedId: null,
      nextCursor: "200",
      advanced: true,
    });

    assert.ok(recWithProgress);
    assert.equal(recWithProgress.value, "recovering");

    const missingAfterProgress = step("recovering", recWithProgress.context, {
      type: "pageRead",
      pageLength: 0,
      matchedId: null,
      nextCursor: null,
      advanced: false,
    });

    assert.equal(missingAfterProgress?.value, "savingProgress");
    assert.equal(missingAfterProgress?.context.reason, "unconfirmed");
    assert.equal(missingAfterProgress?.context.progressRequired, false);

    assert.equal(step("recovering", recWithProgress.context, { type: "scanFailed" })?.value, "failed");

    const recSavedMatch = step("readingAttempt", postStart.context, {
      type: "attemptFound",
      attempt: { headBeforePost: "100", scanAfter: "200", scanMatchId: "150" },
    });

    assert.ok(recSavedMatch);

    const verifyNoProgress = step("recovering", recSavedMatch.context, {
      type: "pageRead",
      pageLength: 0,
      matchedId: "150",
      nextCursor: null,
      advanced: false,
    });

    assert.ok(verifyNoProgress);
    assert.equal(verifyNoProgress.value, "verifying");
    assert.equal(step("verifying", verifyNoProgress.context, { type: "readable", readable: false })?.value, "failed");
    assert.equal(step("verifying", verifyNoProgress.context, { type: "callFailed" })?.value, "failed");

    const recMatchWithProgress = step("recovering", recNoProgress.context, {
      type: "pageRead",
      pageLength: POST_ONCE_PAGE_SIZE,
      matchedId: "150",
      nextCursor: "200",
      advanced: true,
    });

    assert.ok(recMatchWithProgress);

    const verifyWithProgress = step("recovering", recMatchWithProgress.context, {
      type: "pageRead",
      pageLength: 0,
      matchedId: "150",
      nextCursor: null,
      advanced: false,
    });

    assert.ok(verifyWithProgress);
    assert.equal(verifyWithProgress.value, "verifying");
    assert.equal(step("verifying", verifyWithProgress.context, { type: "callFailed" })?.value, "savingProgress");

    assert.equal(step("scanningRecent", postStart.context, { type: "duplicateFound" })?.value, "failed");
    assert.equal(step("scanningRecent", postStart.context, { type: "callFailed" })?.value, "failed");
  });

  it("matches the exact call sequence of base postOnce and recoverPostOnce across scripted runs", async () => {
    const BOT_ID = "100000000000000001";

    const input = {
      jobId: "job-diff",
      jobKey: "diff-key",
      channelId: "channel-1",
      message: { content: "hello" },
    } as const;

    const marked = withHiddenMarker(input.message, `${DISCORD_POST_MARKER_PREFIX}${input.jobKey}`);

    const recordRun = async (
      action: (ledger: PostOnceLedger, transport: FakeMessageTransport) => Effect.Effect<string | null, Error>,
      setup: {
        readonly initialResult?: string | null;
        readonly initialAttempt?: PostOnceAttempt | null;
        readonly pages?: readonly (readonly DiscordMessage[] | "throw-503")[];
        readonly createBehavior?: "ok" | "refuse-403" | "fail-500";
        readonly readable?: boolean;
      },
    ): Promise<{ readonly calls: readonly string[]; readonly outcome: string }> => {
      const calls: string[] = [];
      let result: string | null = setup.initialResult ?? null;
      let attempt: PostOnceAttempt | null = setup.initialAttempt ?? null;
      const pages = [...(setup.pages ?? [[]])];

      const ledger: PostOnceLedger = {
        readResultRef: () => Effect.sync(() => {
          calls.push("ledger.readResultRef");

          return result;
        }),
        setResultRef: (_jobId, ref) => Effect.sync(() => {
          const messageId = ref.slice(input.channelId.length + 1);
          calls.push(`ledger.setResultRef(${messageId})`);
          result = ref;
        }),
        readAttempt: () => Effect.sync(() => {
          calls.push("ledger.readAttempt");

          return attempt;
        }),
        beginAttempt: (_jobKey, _channelId, headBeforePost) => Effect.sync(() => {
          calls.push(`ledger.beginAttempt(${String(headBeforePost)})`);
          attempt = { headBeforePost, scanAfter: null, scanMatchId: null };
        }),
        updateAttempt: (_jobKey, _channelId, progress: PostOnceScanProgress) => Effect.sync(() => {
          calls.push(`ledger.updateAttempt(${String(progress.scanAfter)},${String(progress.scanMatchId)})`);
          attempt = {
            headBeforePost: attempt?.headBeforePost ?? null,
            scanAfter: progress.scanAfter,
            scanMatchId: progress.scanMatchId,
          };
        }),
        clearAttempt: () => Effect.sync(() => {
          calls.push("ledger.clearAttempt");
          attempt = null;
        }),
      };

      const transport: FakeMessageTransport = {
        async listMessages(_channelId, limit, options) {
          calls.push(
            options?.after === undefined
              ? `transport.listMessages(${limit})`
              : `transport.listMessages(${limit},after=${options.after})`,
          );
          const nextPage = pages.shift() ?? [];

          if (nextPage === "throw-503") {
            throw new DiscordHttpError(503, null);
          }

          return nextPage;
        },
        async createMessage() {
          calls.push("transport.createMessage");

          if (setup.createBehavior === "refuse-403") {
            throw new DiscordHttpError(403, 50013);
          }

          if (setup.createBehavior === "fail-500") {
            throw new DiscordHttpError(500, null);
          }

          return { id: "700000000000000010", channel_id: input.channelId, author: { id: BOT_ID }, content: marked.content };
        },
        async verifyHistoryReadable() {
          calls.push("transport.verifyHistoryReadable");

          return setup.readable ?? true;
        },
      };

      try {
        const value = await runPure(action(ledger, transport));

        return { calls, outcome: value === null ? "notPosted" : `posted:${value}` };
      } catch (error) {
        if (error instanceof PostOnceError) {
          return { calls, outcome: `error:${error.reason}` };
        }

        if (error instanceof DiscordHttpError) {
          return { calls, outcome: `http:${error.status}` };
        }

        throw error;
      }
    };

    const fullPageOne: DiscordMessage[] = [
      { id: "700000000000000001", channel_id: input.channelId, author: { id: BOT_ID }, content: marked.content },
      ...Array.from({ length: POST_ONCE_PAGE_SIZE - 1 }, (_, index) => ({
        id: String(700_000_000_000_000_002n + BigInt(index)),
        channel_id: input.channelId,
        author: { id: "200000000000000002" },
        content: "noise",
      })),
    ];

    const actualFirst = await recordRun((ledger, transport) => postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID }), {
      pages: [[]],
      createBehavior: "ok",
    });

    const modelFirst = runMachineScript("post", [
      { type: "refAbsent" },
      { type: "attemptAbsent" },
      { type: "recentScanned", matchedId: null, headBeforePost: null },
      { type: "begun" },
      { type: "refAbsent" },
      { type: "created", messageId: "700000000000000010" },
      { type: "saved", resultRef: "channel-1:700000000000000010" },
      { type: "cleared" },
    ]);

    assert.deepEqual(actualFirst.calls, modelFirst.calls);
    assert.equal(actualFirst.outcome, `posted:${String(modelFirst.snapshot.context.resultRef)}`);

    const actualRefused = await recordRun((ledger, transport) => postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID }), {
      pages: [[]],
      createBehavior: "refuse-403",
    });

    const modelRefused = runMachineScript("post", [
      { type: "refAbsent" },
      { type: "attemptAbsent" },
      { type: "recentScanned", matchedId: null, headBeforePost: null },
      { type: "begun" },
      { type: "refAbsent" },
      { type: "refused" },
      { type: "cleared" },
    ]);

    assert.deepEqual(actualRefused.calls, modelRefused.calls);
    assert.equal(actualRefused.outcome, "http:403");
    assert.equal(modelRefused.snapshot.value, "failed");

    const actualUnreadable = await recordRun(
      (ledger, transport) => recoverPostOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID }),
      {
        initialAttempt: { headBeforePost: "700000000000000000", scanAfter: null, scanMatchId: null },
        pages: [fullPageOne, []],
        readable: false,
      },
    );

    const modelUnreadable = runMachineScript("recover", [
      { type: "refAbsent" },
      { type: "attemptFound", attempt: { headBeforePost: "700000000000000000", scanAfter: null, scanMatchId: null } },
      { type: "pageRead", pageLength: POST_ONCE_PAGE_SIZE, matchedId: "700000000000000001", nextCursor: "700000000000000100", advanced: true },
      { type: "pageRead", pageLength: 0, matchedId: "700000000000000001", nextCursor: null, advanced: false },
      { type: "readable", readable: false },
      { type: "progressSaved" },
    ]);

    assert.deepEqual(actualUnreadable.calls, modelUnreadable.calls);
    assert.equal(actualUnreadable.outcome, `error:${String(modelUnreadable.snapshot.context.reason)}`);

    const actualMidError = await recordRun(
      (ledger, transport) => recoverPostOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID }),
      {
        initialAttempt: { headBeforePost: "700000000000000000", scanAfter: null, scanMatchId: null },
        pages: [fullPageOne, "throw-503"],
      },
    );

    const modelMidError = runMachineScript("recover", [
      { type: "refAbsent" },
      { type: "attemptFound", attempt: { headBeforePost: "700000000000000000", scanAfter: null, scanMatchId: null } },
      { type: "pageRead", pageLength: POST_ONCE_PAGE_SIZE, matchedId: "700000000000000001", nextCursor: "700000000000000100", advanced: true },
      { type: "callFailed" },
      { type: "progressSaved" },
    ]);

    assert.deepEqual(actualMidError.calls, modelMidError.calls);
    assert.equal(actualMidError.outcome, "http:503");
    assert.equal(modelMidError.snapshot.value, "failed");
  });
});
