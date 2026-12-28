import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Schema from "effect/Schema";
import {
  JOB_STATES,
  JobContext,
  JobState,
  MAX_JOB_ATTEMPTS,
  afterFailure,
  afterMissedClaim,
  attemptLimitReached,
  canClaimJob,
  canClaimStaleJob,
  canFailJob,
  canFailOwnedJob,
  canRecoverJob,
  canReleaseDispatch,
  canReopenJob,
  canStepJob,
  isOpenJobState,
  isTerminalDiscordStatus,
  isTerminalJobState,
  isUnclaimedJobState,
  jobMachine,
  jobSql,
  jobStates,
  leaseFence,
  matchesAttempt,
  nextAttemptsOnClaim,
  nextAttemptsOnDefer,
  nextAttemptsOnFail,
  nextAttemptsOnReopen,
  nextJobAttemptBase,
  step,
  type JobEvent,
  type JobEventType,
} from "@tiger/core/lifecycle/job";
import { next, sourcesOf, targetOf } from "@tiger/core/lifecycle/table";

const EXPECTED_TABLE: Readonly<Record<JobEventType, { readonly sources: readonly JobState[]; readonly target: JobState }>> = {
  enqueue: { sources: ["created"], target: "enqueued" },
  recover: { sources: ["created", "enqueued", "running", "posting"], target: "enqueued" },
  releaseDispatch: { sources: ["enqueued"], target: "created" },
  claim: { sources: ["created", "enqueued"], target: "running" },
  claimStale: { sources: ["running", "posting"], target: "running" },
  claimFailed: { sources: ["failed"], target: "running" },
  renew: { sources: ["running"], target: "running" },
  startPosting: { sources: ["running"], target: "posting" },
  setPostingResult: { sources: ["posting"], target: "posting" },
  complete: { sources: ["running", "posting"], target: "done" },
  retry: { sources: ["running", "posting"], target: "created" },
  releaseRunning: { sources: ["running"], target: "created" },
  defer: { sources: ["running"], target: "enqueued" },
  deferCreated: { sources: ["running", "posting"], target: "created" },
  fail: { sources: ["created", "enqueued", "running", "posting"], target: "failed" },
  reopen: { sources: ["failed"], target: "created" },
  reopenDone: { sources: ["done"], target: "created" },
};

const SAMPLE_EVENTS = {
  enqueue: { type: "enqueue" },
  recover: { type: "recover", stale: true },
  releaseDispatch: { type: "releaseDispatch", attempt: 0, reservedAtMatches: true },
  claim: { type: "claim" },
  claimStale: { type: "claimStale", stale: true },
  claimFailed: { type: "claimFailed" },
  renew: { type: "renew", attempt: 0 },
  startPosting: { type: "startPosting", attempt: 0 },
  setPostingResult: { type: "setPostingResult", attempt: 0 },
  complete: { type: "complete", attempt: 0 },
  retry: { type: "retry", attempt: 0 },
  releaseRunning: { type: "releaseRunning", attempt: 0 },
  defer: { type: "defer", attempt: 0 },
  deferCreated: { type: "deferCreated", attempt: 0 },
  fail: { type: "fail", attempt: 0 },
  reopen: { type: "reopen", eligible: true, keepAttempts: false },
  reopenDone: { type: "reopenDone", keepAttempts: false },
} satisfies { readonly [K in JobEventType]: JobEvent & { readonly type: K } };

describe("job lifecycle table and machine", () => {
  it("decodes valid JobState and JobContext values and rejects invalid ones", () => {
    const decodeState = Schema.decodeUnknownSync(JobState);
    const decodeContext = Schema.decodeUnknownSync(JobContext);

    for (const state of JOB_STATES) {
      assert.equal(decodeState(state), state);
    }

    assert.throws(() => decodeState("unknown"));
    assert.throws(() => decodeState(""));
    assert.throws(() => decodeState(null));

    assert.deepEqual(decodeContext({ attempts: 0, attemptBase: 0 }), { attempts: 0, attemptBase: 0 });
    assert.deepEqual(decodeContext({ attempts: MAX_JOB_ATTEMPTS, attemptBase: 3 }), { attempts: 6, attemptBase: 3 });
    assert.throws(() => decodeContext({ attempts: -1, attemptBase: 0 }));
    assert.throws(() => decodeContext({ attempts: 1.5, attemptBase: 0 }));
    assert.throws(() => decodeContext({ attempts: 0, attemptBase: -1 }));
    assert.throws(() => decodeContext({ attempts: 0, attemptBase: 1.5 }));
  });

  it("matches the static state table, xstate/fsm transitions, and jobSql derivations", () => {
    assert.equal(jobMachine.initialState.value, "created");
    assert.deepEqual(jobMachine.initialState.context, { attempts: 0, attemptBase: 0 });
    assert.equal(jobSql.initial(), "'created'");
    assert.equal(jobSql.freshRecoverSources(), "'created'");
    assert.equal(jobSql.staleRecoverSources(), "'enqueued', 'running', 'posting'");

    for (const event of Object.values(SAMPLE_EVENTS)) {
      const eventType = event.type;
      const expected = EXPECTED_TABLE[eventType];
      assert.deepEqual(sourcesOf(jobStates, eventType), expected.sources, `${eventType} sources`);
      assert.equal(targetOf(jobStates, eventType), expected.target, `${eventType} target`);
      assert.equal(jobSql.from(eventType), expected.sources.map(state => `'${state}'`).join(", "), `${eventType} sql from`);
      assert.equal(jobSql.to(eventType), `'${expected.target}'`, `${eventType} sql to`);

      for (const state of JOB_STATES) {
        const computed = next(jobStates, state, eventType);
        const expectedNext = expected.sources.includes(state) ? expected.target : null;
        assert.equal(computed, expectedNext, `${state} + ${eventType}`);

        const snapshot = { ...jobMachine.initialState, value: state };
        const [after, effects] = jobMachine.transition(snapshot, event);
        assert.deepEqual(effects, []);
        assert.equal(after.value, expectedNext ?? state, `fsm ${state} + ${eventType}`);
      }
    }
  });

  it("enforces pure guard functions and counter updates", () => {
    for (const state of JOB_STATES) {
      const open = state !== "done" && state !== "failed";
      assert.equal(isOpenJobState(state), open, `open ${state}`);
      assert.equal(isTerminalJobState(state), !open, `terminal ${state}`);
      assert.equal(isUnclaimedJobState(state), state === "created" || state === "enqueued", `unclaimed ${state}`);

      assert.equal(canRecoverJob(state, false), state === "created", `recover fresh ${state}`);
      assert.equal(canRecoverJob(state, true), open, `recover stale ${state}`);

      assert.equal(canClaimJob(state, false), state === "created" || state === "enqueued", `claim fresh ${state}`);
      assert.equal(canClaimJob(state, true), open, `claim stale ${state}`);

      assert.equal(canClaimStaleJob(state, false), false, `claimStale fresh ${state}`);
      assert.equal(canClaimStaleJob(state, true), state === "running" || state === "posting", `claimStale stale ${state}`);

      assert.equal(canReleaseDispatch(state, 2, 2, true), state === "enqueued", `releaseDispatch ok ${state}`);
      assert.equal(canReleaseDispatch(state, 2, 1, true), false, `releaseDispatch attempt ${state}`);
      assert.equal(canReleaseDispatch(state, 2, 2, false), false, `releaseDispatch timestamp ${state}`);

      assert.equal(canFailJob(state, 2, 2), open, `fail unleased ${state}`);
      assert.equal(canFailJob(state, 2, 1), false, `fail wrong attempt ${state}`);
      assert.equal(canFailOwnedJob(state, 2, 2), state === "running" || state === "posting" || state === "created", `fail owned ${state}`);
      assert.equal(canFailOwnedJob(state, 2, 1), false, `fail owned wrong attempt ${state}`);
      assert.equal(canFailJob(state, 2, 2, false), state === "created" || state === "enqueued", `fail fresh lease ${state}`);
      assert.equal(canFailJob(state, 2, 2, true), open, `fail stale lease ${state}`);

      assert.equal(canReopenJob(state, true), state === "failed", `reopen eligible ${state}`);
      assert.equal(canReopenJob(state, false), false, `reopen ineligible ${state}`);

      assert.equal(
        nextAttemptsOnFail(state, 2, true),
        state === "created" || state === "enqueued" ? 3 : 2,
        `nextAttemptsOnFail count ${state}`,
      );
      assert.equal(nextAttemptsOnFail(state, 2, false), 2, `nextAttemptsOnFail keep ${state}`);
    }

    assert.equal(leaseFence(2, 5), 7);
    assert.equal(matchesAttempt(3, 3), true);
    assert.equal(matchesAttempt(3, 2), false);
    assert.equal(nextAttemptsOnClaim(0), 1);
    assert.equal(nextAttemptsOnClaim(5), 6);
    assert.equal(nextAttemptsOnDefer(2), 1);
    assert.equal(nextAttemptsOnReopen(4, true), 4);
    assert.equal(nextAttemptsOnReopen(4, false), 0);
    assert.equal(nextJobAttemptBase({ attempts: 2, attemptBase: 3 }, { type: "defer", attempt: 5 }), 4);
    assert.equal(nextJobAttemptBase({ attempts: 2, attemptBase: 3 }, { type: "deferCreated", attempt: 5 }), 4);
    assert.equal(nextJobAttemptBase({ attempts: 2, attemptBase: 3 }, { type: "reopen", eligible: true, keepAttempts: false }), 6);
    assert.equal(nextJobAttemptBase({ attempts: 2, attemptBase: 3 }, { type: "reopenDone", keepAttempts: true }), 4);
    assert.equal(nextJobAttemptBase({ attempts: 2, attemptBase: 3 }, { type: "claim" }), 3);
  });

  it("evaluates step across guarded transitions and rejects mismatched fences or fresh leases", () => {
    assert.deepEqual(step("created", { attempts: 0, attemptBase: 0 }, { type: "enqueue" }), { value: "enqueued", context: { attempts: 0, attemptBase: 0 } });
    assert.equal(step("enqueued", { attempts: 0, attemptBase: 0 }, { type: "enqueue" }), null);

    assert.deepEqual(step("created", { attempts: 0, attemptBase: 0 }, { type: "recover", stale: false }), { value: "enqueued", context: { attempts: 0, attemptBase: 0 } });
    assert.equal(step("enqueued", { attempts: 0, attemptBase: 0 }, { type: "recover", stale: false }), null);
    assert.deepEqual(step("enqueued", { attempts: 0, attemptBase: 0 }, { type: "recover", stale: true }), { value: "enqueued", context: { attempts: 0, attemptBase: 0 } });
    assert.deepEqual(step("running", { attempts: 1, attemptBase: 2 }, { type: "recover", stale: true }), { value: "enqueued", context: { attempts: 1, attemptBase: 2 } });
    assert.deepEqual(step("posting", { attempts: 1, attemptBase: 2 }, { type: "recover", stale: true }), { value: "enqueued", context: { attempts: 1, attemptBase: 2 } });
    assert.equal(step("done", { attempts: 1, attemptBase: 0 }, { type: "recover", stale: true }), null);

    assert.deepEqual(step("enqueued", { attempts: 0, attemptBase: 3 }, { type: "releaseDispatch", attempt: 3, reservedAtMatches: true }), { value: "created", context: { attempts: 0, attemptBase: 3 } });
    assert.equal(step("enqueued", { attempts: 0, attemptBase: 3 }, { type: "releaseDispatch", attempt: 0, reservedAtMatches: true }), null);
    assert.equal(step("enqueued", { attempts: 0, attemptBase: 3 }, { type: "releaseDispatch", attempt: 3, reservedAtMatches: false }), null);

    assert.deepEqual(step("created", { attempts: 0, attemptBase: 0 }, { type: "claim" }), { value: "running", context: { attempts: 1, attemptBase: 0 } });
    assert.deepEqual(step("enqueued", { attempts: 1, attemptBase: 2 }, { type: "claim" }), { value: "running", context: { attempts: 2, attemptBase: 2 } });
    assert.equal(step("running", { attempts: 1, attemptBase: 0 }, { type: "claim" }), null);

    assert.equal(step("running", { attempts: 1, attemptBase: 0 }, { type: "claimStale", stale: false }), null);
    assert.deepEqual(step("running", { attempts: 1, attemptBase: 2 }, { type: "claimStale", stale: true }), { value: "running", context: { attempts: 2, attemptBase: 2 } });
    assert.deepEqual(step("posting", { attempts: 2, attemptBase: 1 }, { type: "claimStale", stale: true }), { value: "running", context: { attempts: 3, attemptBase: 1 } });

    assert.deepEqual(step("failed", { attempts: 2, attemptBase: 4 }, { type: "claimFailed" }), { value: "running", context: { attempts: 3, attemptBase: 4 } });
    assert.equal(step("done", { attempts: 2, attemptBase: 4 }, { type: "claimFailed" }), null);

    assert.deepEqual(step("running", { attempts: 1, attemptBase: 3 }, { type: "renew", attempt: 4 }), { value: "running", context: { attempts: 1, attemptBase: 3 } });
    assert.equal(step("running", { attempts: 1, attemptBase: 3 }, { type: "renew", attempt: 1 }), null);
    assert.equal(step("posting", { attempts: 1, attemptBase: 3 }, { type: "renew", attempt: 4 }), null);

    assert.deepEqual(step("running", { attempts: 1, attemptBase: 3 }, { type: "startPosting", attempt: 4 }), { value: "posting", context: { attempts: 1, attemptBase: 3 } });
    assert.equal(step("running", { attempts: 1, attemptBase: 3 }, { type: "startPosting", attempt: 1 }), null);

    assert.deepEqual(step("posting", { attempts: 1, attemptBase: 3 }, { type: "setPostingResult", attempt: 4 }), { value: "posting", context: { attempts: 1, attemptBase: 3 } });
    assert.equal(step("posting", { attempts: 1, attemptBase: 3 }, { type: "setPostingResult", attempt: 1 }), null);
    assert.equal(step("running", { attempts: 1, attemptBase: 3 }, { type: "setPostingResult", attempt: 4 }), null);

    assert.deepEqual(step("running", { attempts: 1, attemptBase: 3 }, { type: "complete", attempt: 4 }), { value: "done", context: { attempts: 1, attemptBase: 3 } });
    assert.deepEqual(step("posting", { attempts: 1, attemptBase: 3 }, { type: "complete", attempt: 4 }), { value: "done", context: { attempts: 1, attemptBase: 3 } });
    assert.equal(step("created", { attempts: 0, attemptBase: 0 }, { type: "complete", attempt: 0 }), null);
    assert.equal(step("running", { attempts: 1, attemptBase: 3 }, { type: "complete", attempt: 1 }), null);

    assert.deepEqual(step("running", { attempts: 1, attemptBase: 3 }, { type: "retry", attempt: 4 }), { value: "created", context: { attempts: 1, attemptBase: 3 } });
    assert.deepEqual(step("posting", { attempts: 1, attemptBase: 3 }, { type: "retry", attempt: 4 }), { value: "created", context: { attempts: 1, attemptBase: 3 } });
    assert.equal(step("running", { attempts: 1, attemptBase: 3 }, { type: "retry", attempt: 1 }), null);

    assert.deepEqual(step("running", { attempts: 2, attemptBase: 3 }, { type: "releaseRunning", attempt: 5 }), { value: "created", context: { attempts: 2, attemptBase: 3 } });
    assert.equal(step("posting", { attempts: 2, attemptBase: 3 }, { type: "releaseRunning", attempt: 5 }), null);

    assert.deepEqual(step("running", { attempts: 2, attemptBase: 0 }, { type: "defer", attempt: 2 }), { value: "enqueued", context: { attempts: 1, attemptBase: 1 } });
    assert.equal(step("running", { attempts: 2, attemptBase: 1 }, { type: "defer", attempt: 2 }), null);
    assert.equal(step("posting", { attempts: 2, attemptBase: 0 }, { type: "defer", attempt: 2 }), null);

    assert.deepEqual(step("running", { attempts: 2, attemptBase: 0 }, { type: "deferCreated", attempt: 2 }), { value: "created", context: { attempts: 1, attemptBase: 1 } });
    assert.deepEqual(step("posting", { attempts: 2, attemptBase: 0 }, { type: "deferCreated", attempt: 2 }), { value: "created", context: { attempts: 1, attemptBase: 1 } });
    assert.equal(step("running", { attempts: 0, attemptBase: 2 }, { type: "deferCreated", attempt: 2 }), null);
    assert.equal(step("running", { attempts: 2, attemptBase: 1 }, { type: "deferCreated", attempt: 2 }), null);

    assert.deepEqual(step("created", { attempts: 0, attemptBase: 2 }, { type: "fail", attempt: 2, countUnclaimedDelivery: true }), { value: "failed", context: { attempts: 1, attemptBase: 2 } });
    assert.deepEqual(step("running", { attempts: 2, attemptBase: 1 }, { type: "fail", attempt: 3, countUnclaimedDelivery: true }), { value: "failed", context: { attempts: 2, attemptBase: 1 } });
    assert.equal(step("running", { attempts: 2, attemptBase: 1 }, { type: "fail", attempt: 3, stale: false }), null);
    assert.deepEqual(step("running", { attempts: 2, attemptBase: 1 }, { type: "fail", attempt: 3, stale: true }), { value: "failed", context: { attempts: 2, attemptBase: 1 } });
    assert.equal(step("enqueued", { attempts: 1, attemptBase: 1 }, { type: "fail", attempt: 1 }), null);
    assert.equal(step("done", { attempts: 1, attemptBase: 0 }, { type: "fail", attempt: 1 }), null);

    assert.deepEqual(step("failed", { attempts: 3, attemptBase: 2 }, { type: "reopen", eligible: true, keepAttempts: false }), { value: "created", context: { attempts: 0, attemptBase: 6 } });
    assert.deepEqual(step("failed", { attempts: 3, attemptBase: 2 }, { type: "reopen", eligible: true, keepAttempts: true }), { value: "created", context: { attempts: 3, attemptBase: 3 } });
    assert.equal(step("failed", { attempts: 3, attemptBase: 2 }, { type: "reopen", eligible: false, keepAttempts: false }), null);

    assert.deepEqual(step("done", { attempts: 3, attemptBase: 2 }, { type: "reopenDone", keepAttempts: false }), { value: "created", context: { attempts: 0, attemptBase: 6 } });
    assert.deepEqual(step("done", { attempts: 3, attemptBase: 2 }, { type: "reopenDone", keepAttempts: true }), { value: "created", context: { attempts: 3, attemptBase: 3 } });
    assert.equal(step("failed", { attempts: 3, attemptBase: 2 }, { type: "reopenDone", keepAttempts: true }), null);

    assert.equal(canStepJob("done", { attempts: 1, attemptBase: 0 }, { type: "fail", attempt: 1 }), false);
  });

  it("matches consumer limit, missed-claim, Discord terminal status, and failure decisions", () => {
    assert.equal(attemptLimitReached({ attempts: MAX_JOB_ATTEMPTS - 1 }), false);
    assert.equal(attemptLimitReached({ attempts: MAX_JOB_ATTEMPTS }), true);
    assert.equal(attemptLimitReached({ attempts: 0, deadLetter: true }), true);
    assert.equal(attemptLimitReached({ attempts: MAX_JOB_ATTEMPTS, deadLetter: true, preparationPost: true }), false);

    assert.deepEqual(afterMissedClaim(null, 120_000), { action: "ack" });
    assert.deepEqual(afterMissedClaim({ state: "done" }, 120_000), { action: "ack" });
    assert.deepEqual(afterMissedClaim({ state: "failed" }, 120_000), { action: "ack" });
    assert.deepEqual(afterMissedClaim({ state: "running" }, 120_000), {
      action: "retry",
      delaySeconds: 120,
      message: "Job running by another attempt",
    });
    assert.deepEqual(afterMissedClaim({ state: "posting" }, 1_500), {
      action: "retry",
      delaySeconds: 2,
      message: "Job posting by another attempt",
    });

    assert.equal(isTerminalDiscordStatus(403, 50013), true);
    assert.equal(isTerminalDiscordStatus(404, null), true);
    assert.equal(isTerminalDiscordStatus(408, 0), false);
    assert.equal(isTerminalDiscordStatus(429, null), false);
    assert.equal(isTerminalDiscordStatus(500, 50007), true);
    assert.equal(isTerminalDiscordStatus(503, null), false);
    assert.equal(isTerminalDiscordStatus(null, null), false);

    const failure = {
      retryDelaySeconds: null,
      status: null,
      code: null,
      claimedAttempt: null,
      preparationPost: false,
      defaultRetryDelaySeconds: 900,
    };

    const forbidden = { ...failure, status: 403, code: 50013 };

    assert.deepEqual(
      afterFailure({ state: "running", attempts: 1, lease: 1 }, { ...failure, retryDelaySeconds: 120 }),
      { action: "retry", delaySeconds: 120, logRetry: true, reportError: false },
    );

    assert.deepEqual(
      afterFailure({ state: "done", attempts: 1, lease: 1 }, { ...failure, retryDelaySeconds: 120, claimedAttempt: 1 }),
      { action: "ack", logRetryDelaySeconds: 120, reportError: false, reportFinal: false },
    );

    assert.deepEqual(
      afterFailure({ state: "failed", attempts: 1, lease: 1 }, { ...forbidden, claimedAttempt: 1 }),
      { action: "ack", logRetryDelaySeconds: null, reportError: true, reportFinal: true },
    );

    assert.deepEqual(
      afterFailure({ state: "done", attempts: 6, lease: 6 }, { ...failure, status: 500, claimedAttempt: 6 }),
      { action: "ack", logRetryDelaySeconds: null, reportError: true, reportFinal: false },
    );

    assert.deepEqual(
      afterFailure({ state: "failed", attempts: 2, lease: 2 }, { ...forbidden, claimedAttempt: 1 }),
      { action: "ack", logRetryDelaySeconds: null, reportError: false, reportFinal: false },
    );

    assert.deepEqual(
      afterFailure({ state: "running", attempts: 1, lease: 4 }, { ...forbidden, claimedAttempt: 4 }),
      { action: "fail", ownsAttempt: true },
    );

    assert.deepEqual(
      afterFailure({ state: "running", attempts: 1, lease: 4 }, { ...forbidden, claimedAttempt: 1 }),
      { action: "retry", delaySeconds: 900, logRetry: false, reportError: true },
    );

    assert.deepEqual(
      afterFailure({ state: "enqueued", attempts: 1, lease: 2 }, { ...forbidden, claimedAttempt: 1 }),
      { action: "retry", delaySeconds: 900, logRetry: false, reportError: true },
    );

    assert.deepEqual(
      afterFailure({ state: "running", attempts: 1, lease: 1 }, forbidden),
      { action: "retry", delaySeconds: 900, logRetry: false, reportError: true },
    );

    assert.deepEqual(
      afterFailure({ state: "enqueued", attempts: 6, lease: 6 }, { ...failure, status: 503 }),
      { action: "fail", ownsAttempt: false },
    );

    assert.deepEqual(
      afterFailure({ state: "running", attempts: 6, lease: 6 }, { ...forbidden, claimedAttempt: 6, preparationPost: true }),
      { action: "retry", delaySeconds: 900, logRetry: false, reportError: true },
    );

    assert.deepEqual(
      afterFailure(null, { ...failure, status: 500, defaultRetryDelaySeconds: 30 }),
      { action: "retry", delaySeconds: 30, logRetry: false, reportError: true },
    );
  });
});
