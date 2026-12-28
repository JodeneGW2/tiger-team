import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import {
  JOB_STATES,
  MAX_JOB_ATTEMPTS,
  attemptLimitReached,
  canFailJob,
  canRecoverJob,
  isOpenJobState,
  jobStates,
  leaseFence,
  step,
  type JobEvent,
  type JobState,
} from "@tiger/core/lifecycle/job";
import { targetOf } from "@tiger/core/lifecycle/table";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { AddonSettlementStore } from "../src/stores/addon-settlement-store.ts";
import { ApplicationStore } from "../src/stores/application-store.ts";
import { BotLogStore } from "../src/stores/bot-log-store.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { FunnelStore } from "../src/stores/funnel-store.ts";
import { lootRecordStatements } from "../src/stores/gear-store.ts";
import { DEFAULT_JOB_STALE_AFTER_MS, JobsStore, type Actor } from "../src/stores/jobs-store.ts";
import { PREPARATION_POST_JOB_KIND, PreparationStore } from "../src/stores/preparation-store.ts";
import { RoleStore } from "../src/stores/role-store.ts";
import { RUN_JOB_KIND, RunStore, runJobId } from "../src/stores/run-store.ts";
import { runExitWithStores, runWithStores, withTestStores } from "./run-effect.ts";

const ACTOR: Actor = { member_id: "100000000000000001" };

const NOW = "2026-12-19T18:00:00.000Z";

const FRESH_AT = "2026-12-19T17:59:00.000Z";

const STALE_AT = "2026-12-19T17:00:00.000Z";

const FUTURE_AT = "2026-12-19T18:30:00.000Z";

const LEASE_MS = 600_000;

const JOB_COLUMNS_SQL = "id, job_key, kind, payload, state, attempts, attempt_base + attempts AS lease, result_ref, error, created_at, updated_at, finished_at";

const RECOVERABLE_BASE_SQL = "( state = 'created' OR ( state IN ('enqueued', 'running', 'posting') AND julianday(updated_at) <= julianday(?) - ? / 86400000.0 ) )";

const CLAIMABLE_BASE_SQL = "( state IN ('created', 'enqueued') OR ( state IN ('running', 'posting') AND julianday(updated_at) <= julianday(?) - ? / 86400000.0 ) )";

function normalizeSql(sql: string): string {
  return sql.trim().replace(/\s+/gu, " ");
}

function captureSqlD1(inner: D1Database) {
  const prepared: string[] = [];
  const runBatch = inner.batch;

  const prepare = (query: string): D1PreparedStatement => {
    prepared.push(normalizeSql(query));

    return inner.prepare(query);
  };

  const db: D1Database = runBatch === undefined
    ? { prepare }
    : {
      prepare,
      batch(statements: readonly D1PreparedStatement[]): Promise<readonly D1Result[]> {
        return runBatch.call(inner, statements);
      },
    };

  return {
    db,
    drain: (): readonly string[] => prepared.splice(0, prepared.length),
  };
}

function findJobWriteSql(queries: readonly string[], pattern: RegExp): string {
  const found = queries.find(query => pattern.test(query));

  assert.notEqual(found, undefined, `Expected SQL matching ${String(pattern)} in:\n${queries.join("\n")}`);

  return found ?? "";
}

const decodeJob = Schema.decodeUnknownSync(Schema.Struct({
  state: Schema.String,
  attempts: Schema.Int,
  attempt_base: Schema.Int,
  result_ref: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
  finished_at: Schema.NullOr(Schema.String),
}));

type StoredJobRow = ReturnType<typeof decodeJob>;

function checkTransition(label: string, state: JobState, attempts: number, base: number, expected: ReturnType<typeof step>, row: StoredJobRow, changed: boolean) {
  assert.equal(changed, expected !== null, `${label} changed`);
  assert.equal(row.state, expected?.value ?? state, `${label} state`);
  assert.equal(row.attempts, expected?.context.attempts ?? attempts, `${label} attempts`);
  assert.equal(row.attempt_base, expected?.context.attemptBase ?? base, `${label} attempt_base`);
}

function readRawJob(
  database: ReturnType<typeof openMigratedDatabase>["database"],
  id: string,
): StoredJobRow {
  const row = database
    .prepare("SELECT state, attempts, attempt_base, result_ref, error, updated_at, finished_at FROM jobs WHERE id = ?")
    .get(id);

  assert.notEqual(row, undefined, `Missing seeded job ${id}`);

  return decodeJob(row);
}

function seedJob(
  database: ReturnType<typeof openMigratedDatabase>["database"],
  input: {
    readonly id: string;
    readonly state: JobState;
    readonly attempts: number;
    readonly attemptBase?: number;
    readonly updatedAt: string;
    readonly kind?: string;
    readonly payload?: string;
    readonly finishedAt?: string | null;
    readonly resultRef?: string | null;
    readonly error?: string | null;
  },
): void {
  database.prepare("DELETE FROM jobs WHERE id = ? OR job_key = ?").run(input.id, input.id);
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, attempt_base, result_ref, error, created_at, updated_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.id,
    input.id,
    input.kind ?? "raid_reminder",
    input.payload ?? "{}",
    input.state,
    input.attempts,
    input.attemptBase ?? 0,
    input.resultRef ?? null,
    input.error ?? null,
    STALE_AT,
    input.updatedAt,
    input.finishedAt ?? null,
  );
}

describe("job lifecycle SQL differential tests", () => {
  it("matches step across all six states, attempt guards, and lease expiry for every JobsStore transition", async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });

    await withTestStores(d1, async stores => {
      const checkExpected = (
        label: string,
        initialState: JobState,
        initialAttempts: number,
        initialAttemptBase: number,
        event: JobEvent,
        actual: StoredJobRow,
        changed: boolean,
      ) => {
        const expected = step(initialState, { attempts: initialAttempts, attemptBase: initialAttemptBase }, event);

        checkTransition(label, initialState, initialAttempts, initialAttemptBase, expected, actual, changed);
      };

      for (const state of JOB_STATES) {
        const initialBase = 3;

        seedJob(database, { id: "j-enq", state, attempts: 2, attemptBase: initialBase, updatedAt: FRESH_AT });
        const enq = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.markEnqueued(ACTOR, { id: "j-enq", now: NOW })));
        checkExpected(`markEnqueued(${state})`, state, 2, initialBase, { type: "enqueue" }, readRawJob(database, "j-enq"), enq !== null);

        seedJob(database, { id: "j-mce", state, attempts: 2, attemptBase: initialBase, updatedAt: FRESH_AT });
        await runWithStores(stores, Effect.flatMap(JobsStore, store => store.markCreatedEnqueued("j-mce", NOW)));
        const mceRow = readRawJob(database, "j-mce");
        checkExpected(`markCreatedEnqueued(${state})`, state, 2, initialBase, { type: "enqueue" }, mceRow, mceRow.updated_at === NOW);

        for (const stale of [false, true] as const) {
          const updatedAt = stale ? STALE_AT : FRESH_AT;

          seedJob(database, { id: "j-res", state, attempts: 2, attemptBase: initialBase, updatedAt });
          const res = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.reserveDispatch(ACTOR, { id: "j-res", now: NOW, stale_after_ms: LEASE_MS })));
          checkExpected(`reserveDispatch(${state},stale=${String(stale)})`, state, 2, initialBase, { type: "recover", stale }, readRawJob(database, "j-res"), res !== null);

          seedJob(database, { id: "j-claim", state, attempts: 2, attemptBase: initialBase, updatedAt });
          const claimed = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.claim(ACTOR, { id: "j-claim", now: NOW, stale_after_ms: LEASE_MS })));
          const claimExpected = step(state, { attempts: 2, attemptBase: initialBase }, { type: "claim" }) ?? step(state, { attempts: 2, attemptBase: initialBase }, { type: "claimStale", stale });
          const claimRow = readRawJob(database, "j-claim");
          checkTransition(`claim(${state},stale=${String(stale)})`, state, 2, initialBase, claimExpected, claimRow, claimed !== null);

          seedJob(database, { id: "j-list-rec", state, attempts: 2, attemptBase: initialBase, updatedAt, kind: "diff_rec_kind" });
          const listedRec = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.listRecoverable(ACTOR, { now: NOW, kinds: ["diff_rec_kind"], stale_after_ms: LEASE_MS })));
          assert.equal(listedRec.some(row => row.id === "j-list-rec"), canRecoverJob(state, stale), `listRecoverable(${state},stale=${String(stale)})`);

          for (const atLimit of [false, true] as const) {
            const attempts = atLimit ? MAX_JOB_ATTEMPTS : MAX_JOB_ATTEMPTS - 1;
            seedJob(database, { id: "j-list-exp", state, attempts, attemptBase: initialBase, updatedAt, kind: "diff_exp_kind" });
            const listedExp = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.listExpiredAtLimit(ACTOR, { now: NOW, minAttempts: MAX_JOB_ATTEMPTS, defaultStaleAfterMs: LEASE_MS })));
            const shouldAppear = isOpenJobState(state) && stale && attemptLimitReached({ attempts });
            assert.equal(listedExp.some(row => row.id === "j-list-exp"), shouldAppear, `listExpiredAtLimit(${state},stale=${String(stale)},atLimit=${String(atLimit)})`);
          }
        }

        for (const attemptMatch of [false, true] as const) {
          const initialAttempts = 2;
          const fence = leaseFence(initialAttempts, initialBase);
          const attempt = attemptMatch ? fence : initialAttempts;

          for (const reservedAtMatches of [false, true] as const) {
            seedJob(database, { id: "j-reld", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: FRESH_AT });

            const reld = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.releaseDispatch(ACTOR, {
              id: "j-reld",
              attempt,
              reserved_at: reservedAtMatches ? FRESH_AT : STALE_AT,
              updated_at: NOW,
            })));

            checkExpected(`releaseDispatch(${state},a=${String(attemptMatch)},r=${String(reservedAtMatches)})`, state, initialAttempts, initialBase, { type: "releaseDispatch", attempt, reservedAtMatches }, readRawJob(database, "j-reld"), reld !== null);
          }

          seedJob(database, { id: "j-renew", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: FRESH_AT });
          const renewed = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.renewRunning("j-renew", attempt, NOW)));
          checkExpected(`renewRunning(${state},a=${String(attemptMatch)})`, state, initialAttempts, initialBase, { type: "renew", attempt }, readRawJob(database, "j-renew"), renewed);

          seedJob(database, { id: "j-sp", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: FRESH_AT });
          const sp = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.startPosting(ACTOR, { id: "j-sp", attempt, now: NOW })));
          checkExpected(`startPosting(${state},a=${String(attemptMatch)})`, state, initialAttempts, initialBase, { type: "startPosting", attempt }, readRawJob(database, "j-sp"), sp !== null);

          seedJob(database, { id: "j-spr", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: FRESH_AT });
          const spr = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.setPostingResult(ACTOR, { id: "j-spr", attempt, result_ref: "ref:1", now: NOW })));
          checkExpected(`setPostingResult(${state},a=${String(attemptMatch)})`, state, initialAttempts, initialBase, { type: "setPostingResult", attempt }, readRawJob(database, "j-spr"), spr !== null);

          for (const withRef of [false, true] as const) {
            seedJob(database, { id: "j-comp", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: FRESH_AT });

            const comp = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.complete(ACTOR, withRef
              ? { id: "j-comp", attempt, now: NOW, result_ref: "ref:2" }
              : { id: "j-comp", attempt, now: NOW })));

            checkExpected(`complete(${state},a=${String(attemptMatch)},ref=${String(withRef)})`, state, initialAttempts, initialBase, { type: "complete", attempt }, readRawJob(database, "j-comp"), comp !== null);
          }

          seedJob(database, { id: "j-ret", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: FRESH_AT });
          const ret = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.retry(ACTOR, { id: "j-ret", attempt, now: NOW })));
          checkExpected(`retry(${state},a=${String(attemptMatch)})`, state, initialAttempts, initialBase, { type: "retry", attempt }, readRawJob(database, "j-ret"), ret !== null);

          seedJob(database, { id: "j-req", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: FRESH_AT });
          await runWithStores(stores, Effect.flatMap(JobsStore, store => store.requeue({ id: "j-req", attempt, now: NOW })));
          const reqRow = readRawJob(database, "j-req");
          checkExpected(`requeue(${state},a=${String(attemptMatch)})`, state, initialAttempts, initialBase, { type: "retry", attempt }, reqRow, reqRow.updated_at === NOW);

          seedJob(database, { id: "j-relr", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: FRESH_AT });
          await runWithStores(stores, Effect.flatMap(JobsStore, store => store.releaseRunningToCreated({ id: "j-relr", attempt, now: NOW })));
          const relrRow = readRawJob(database, "j-relr");
          checkExpected(`releaseRunningToCreated(${state},a=${String(attemptMatch)})`, state, initialAttempts, initialBase, { type: "releaseRunning", attempt }, relrRow, relrRow.updated_at === NOW);

          seedJob(database, { id: "j-def", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: FRESH_AT });
          await runWithStores(stores, Effect.flatMap(JobsStore, store => store.deferRunningWithWakeAt({ id: "j-def", attempt, now: NOW, wakeAt: FUTURE_AT })));
          const defRow = readRawJob(database, "j-def");
          checkExpected(`deferRunningWithWakeAt(${state},a=${String(attemptMatch)})`, state, initialAttempts, initialBase, { type: "defer", attempt }, defRow, defRow.updated_at === NOW);

          seedJob(database, { id: "j-defc", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: FRESH_AT });
          await runWithStores(stores, Effect.flatMap(JobsStore, store => store.deferToCreated({ id: "j-defc", attempt, now: NOW })));
          const defcRow = readRawJob(database, "j-defc");
          checkExpected(`deferToCreated(${state},a=${String(attemptMatch)})`, state, initialAttempts, initialBase, { type: "deferCreated", attempt }, defcRow, defcRow.updated_at === NOW);

          for (const countUnclaimedDelivery of [false, true] as const) {
            seedJob(database, { id: "j-fail-u", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: FRESH_AT });

            const failU = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.fail(ACTOR, {
              id: "j-fail-u",
              attempt,
              now: NOW,
              error: "boom",
              countUnclaimedDelivery,
            })));

            checkExpected(`fail(${state},a=${String(attemptMatch)},c=${String(countUnclaimedDelivery)})`, state, initialAttempts, initialBase, { type: "fail", attempt, owned: true, countUnclaimedDelivery }, readRawJob(database, "j-fail-u"), failU !== null);

            for (const stale of [false, true] as const) {
              seedJob(database, { id: "j-fail-s", state, attempts: initialAttempts, attemptBase: initialBase, updatedAt: stale ? STALE_AT : FRESH_AT });

              const failS = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.fail(ACTOR, {
                id: "j-fail-s",
                attempt,
                now: NOW,
                error: "boom",
                countUnclaimedDelivery,
                stale_after_ms: LEASE_MS,
              })));

              checkExpected(`failStale(${state},a=${String(attemptMatch)},s=${String(stale)},c=${String(countUnclaimedDelivery)})`, state, initialAttempts, initialBase, { type: "fail", attempt, stale, countUnclaimedDelivery }, readRawJob(database, "j-fail-s"), failS !== null);
            }
          }
        }

        for (const eligible of [false, true] as const) {
          for (const keepAttempts of [false, true] as const) {
            seedJob(database, {
              id: "j-reopen",
              state,
              attempts: 3,
              attemptBase: initialBase,
              updatedAt: FRESH_AT,
              finishedAt: eligible ? STALE_AT : FUTURE_AT,
            });

            const reopened = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.reopen(ACTOR, {
              id: "j-reopen",
              now: NOW,
              notBefore: NOW,
              keepAttempts,
            })));

            checkExpected(`reopen(${state},e=${String(eligible)},k=${String(keepAttempts)})`, state, 3, initialBase, { type: "reopen", eligible, keepAttempts }, readRawJob(database, "j-reopen"), reopened !== null);
          }
        }

        seedJob(database, { id: "j-reset", state, attempts: 3, attemptBase: initialBase, updatedAt: FRESH_AT, finishedAt: STALE_AT });
        await runWithStores(stores, Effect.flatMap(JobsStore, store => store.resetDone("j-reset", NOW)));
        const resetRow = readRawJob(database, "j-reset");
        checkExpected(`resetDone(${state})`, state, 3, initialBase, { type: "reopenDone", keepAttempts: false }, resetRow, resetRow.updated_at === NOW);

        seedJob(database, { id: "j-rdone", state, attempts: 3, attemptBase: initialBase, updatedAt: FRESH_AT, finishedAt: STALE_AT });
        await runWithStores(stores, Effect.flatMap(JobsStore, store => store.reopenDone("j-rdone", NOW)));
        const rdoneRow = readRawJob(database, "j-rdone");
        checkExpected(`reopenDone(${state})`, state, 3, initialBase, { type: "reopenDone", keepAttempts: true }, rdoneRow, rdoneRow.updated_at === NOW);

        seedJob(database, { id: "j-settle", state, attempts: 0, attemptBase: 0, updatedAt: FRESH_AT, kind: "addon_settlement" });

        const settleClaim = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.claimSettlement({
          id: "j-settle",
          kind: "addon_settlement",
          payload: "{}",
          now: NOW,
        })));

        checkExpected(`claimSettlement(${state})`, state, 0, 0, { type: "enqueue" }, readRawJob(database, "j-settle"), settleClaim !== null);

        seedJob(database, {
          id: "j-dm",
          state,
          attempts: 2,
          attemptBase: initialBase,
          updatedAt: FRESH_AT,
          kind: "raid_command_post",
          payload: JSON.stringify({ recipient_id: "9001" }),
        });

        const dmQueued = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.upsertRetryDirectMessage({
          id: "j-dm",
          payload: JSON.stringify({ recipient_id: "9001", retry: true }),
          now: NOW,
          recipientId: "9001",
        })));

        checkExpected(`upsertRetryDirectMessage(${state})`, state, 2, initialBase, { type: "reopenDone", keepAttempts: false }, readRawJob(database, "j-dm"), dmQueued);
      }
    });
  });

  it("matches step for PreparationStore.claimPost and RunStore job transitions across all states", async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });

    await withTestStores(d1, async stores => {
      for (const state of JOB_STATES) {
        for (const stale of [false, true] as const) {
          for (const allowFailed of [false, true] as const) {
            const id = "prep-diff-1";
            seedJob(database, {
              id,
              state,
              attempts: 2,
              attemptBase: 4,
              updatedAt: stale ? STALE_AT : FRESH_AT,
              kind: PREPARATION_POST_JOB_KIND,
              payload: JSON.stringify({ attempt_started: false }),
            });

            const claimed = await runWithStores(stores, Effect.flatMap(PreparationStore, store => store.claimPost(ACTOR, {
              key: id,
              payload: JSON.stringify({ attempt_started: false }),
              now: NOW,
              leaseMs: LEASE_MS,
              allowFailed,
            })));

            const expected = step(state, { attempts: 2, attemptBase: 4 }, { type: "claim" })
              ?? step(state, { attempts: 2, attemptBase: 4 }, { type: "claimStale", stale })
              ?? (allowFailed ? step(state, { attempts: 2, attemptBase: 4 }, { type: "claimFailed" }) : null);

            const row = readRawJob(database, id);
            checkTransition(`claimPost(${state},s=${String(stale)},f=${String(allowFailed)})`, state, 2, 4, expected, row, claimed.claimed);
          }
        }

        const runId = "900000000000000101";
        const rJobId = runJobId(runId);

        seedJob(database, { id: rJobId, state, attempts: 3, attemptBase: 2, updatedAt: FRESH_AT, kind: RUN_JOB_KIND, finishedAt: STALE_AT });
        await runWithStores(stores, Effect.flatMap(RunStore, store => store.reopenDoneJob(runId, NOW)));
        const reopenedRow = readRawJob(database, rJobId);
        const expectedReopen = step(state, { attempts: 3, attemptBase: 2 }, { type: "reopenDone", keepAttempts: false });
        checkTransition(`run.reopenDoneJob(${state})`, state, 3, 2, expectedReopen, reopenedRow, reopenedRow.updated_at === NOW);

        for (const attemptMatch of [false, true] as const) {
          for (const runMode of ["done", "queued", "running_live", "running_expired"] as const) {
            database.prepare("DELETE FROM bot_runs WHERE run_id = ?").run(runId);

            const runState = Match.value(runMode).pipe(
              Match.when("done", () => "done"),
              Match.when("queued", () => "queued"),
              Match.orElse(() => "running"),
            );

            const leaseUntil = Match.value(runMode).pipe(
              Match.when("running_live", () => FUTURE_AT),
              Match.when("running_expired", () => STALE_AT),
              Match.orElse(() => null),
            );

            database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_until, created_at) VALUES (?, 'runner', 'c:u', ?, ?, ?)")
              .run(runId, runState, leaseUntil, STALE_AT);

            seedJob(database, { id: rJobId, state, attempts: 2, attemptBase: 3, updatedAt: FRESH_AT, kind: RUN_JOB_KIND });
            const attempt = attemptMatch ? 5 : 2;

            const settled = await runWithStores(stores, Effect.flatMap(RunStore, store => store.settleUndeliveredRunJob(
              { id: rJobId, lease: attempt },
              NOW,
              "limit",
            )));

            const liveLease = runMode === "running_live";
            const canSettle = !liveLease && canFailJob(state, leaseFence(2, 3), attempt);
            const expectedState = runMode === "done" ? targetOf(jobStates, "complete") : targetOf(jobStates, "fail");
            const row = readRawJob(database, rJobId);

            if (canSettle) {
              assert.equal(settled.state, expectedState, `settle(${state},a=${String(attemptMatch)},r=${runMode})`);
              assert.equal(row.state, expectedState);
            } else {
              assert.equal(settled.state, liveLease ? "busy" : "unchanged", `settle(${state},a=${String(attemptMatch)},r=${runMode})`);
              assert.equal(row.state, state);
            }
          }
        }
      }
    });
  });

  it("keeps every derived and moved jobs SQL statement equal to the base SQL text after whitespace normalization", async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });

    const capture = captureSqlD1(d1);

    await withTestStores(capture.db, async stores => {
      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.create(ACTOR, { id: "sql-1", job_key: "sql-1", kind: "raid_reminder", payload: "{}", now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT OR IGNORE INTO jobs\b/u),
        normalizeSql("INSERT OR IGNORE INTO jobs ( id, job_key, kind, payload, state, attempts, created_at, updated_at ) VALUES (?, ?, ?, ?, 'created', 0, ?, ?)"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.listRecoverable(ACTOR, { now: NOW, kinds: ["raid_reminder"] })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^SELECT .* FROM jobs WHERE kind IN/u),
        normalizeSql(`SELECT ${JOB_COLUMNS_SQL} FROM jobs WHERE kind IN (?) AND ${RECOVERABLE_BASE_SQL} ORDER BY updated_at ASC, created_at ASC, id ASC LIMIT 100`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.listExpiredAtLimit(ACTOR, { now: NOW, minAttempts: MAX_JOB_ATTEMPTS, defaultStaleAfterMs: DEFAULT_JOB_STALE_AFTER_MS })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^SELECT .* FROM jobs WHERE state IN/u),
        normalizeSql(`SELECT ${JOB_COLUMNS_SQL} FROM jobs WHERE state IN ('created', 'enqueued', 'running', 'posting') AND attempts >= ? AND (julianday(updated_at) <= julianday(?) - ? / 86400000.0) ORDER BY updated_at ASC, created_at ASC, id ASC LIMIT 100`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.reserveDailyAiCall(ACTOR, { kind: "sum", now: NOW, limit: 2 })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT INTO jobs\b/u),
        normalizeSql("INSERT INTO jobs ( id, job_key, kind, payload, state, attempts, created_at, updated_at, finished_at ) VALUES (?, ?, 'ai_budget', ?, 'done', 1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state = 'done', attempts = attempts + 1, updated_at = excluded.updated_at, finished_at = excluded.finished_at, result_ref = NULL, error = NULL WHERE kind = 'ai_budget' AND job_key = excluded.job_key AND attempts < ?"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.markEnqueued(ACTOR, { id: "sql-1", now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'enqueued', updated_at = ? WHERE id = ? AND state = 'created' RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.reserveDispatch(ACTOR, { id: "sql-1", now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'enqueued', updated_at = ? WHERE id = ? AND ${RECOVERABLE_BASE_SQL} RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.releaseDispatch(ACTOR, { id: "sql-1", attempt: 0, reserved_at: NOW, updated_at: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'created', updated_at = ? WHERE id = ? AND state = 'enqueued' AND updated_at = ? AND attempt_base + attempts = ? RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.claim(ACTOR, { id: "sql-1", now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ? AND ${CLAIMABLE_BASE_SQL} RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.startPosting(ACTOR, { id: "sql-1", attempt: 1, now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'posting', updated_at = ? WHERE id = ? AND state = 'running' AND attempt_base + attempts = ? RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.setPostingResult(ACTOR, { id: "sql-1", attempt: 1, result_ref: "r1", now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET result_ref = ?, updated_at = ? WHERE id = ? AND state = 'posting' AND attempt_base + attempts = ? RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.complete(ACTOR, { id: "sql-1", attempt: 1, now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'done', finished_at = ?, updated_at = ? WHERE id = ? AND state IN ('running', 'posting') AND attempt_base + attempts = ? RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.complete(ACTOR, { id: "sql-1", attempt: 1, result_ref: "r2", now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'done', result_ref = ?, finished_at = ?, updated_at = ? WHERE id = ? AND state IN ('running', 'posting') AND attempt_base + attempts = ? RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.retry(ACTOR, { id: "sql-1", attempt: 1, now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'created', error = NULL, finished_at = NULL, updated_at = ? WHERE id = ? AND state IN ('running', 'posting') AND attempt_base + attempts = ? RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.requeue({ id: "sql-1", attempt: 1, now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql("UPDATE jobs SET state = 'created', error = NULL, updated_at = ? WHERE id = ? AND state IN ('running', 'posting') AND attempt_base + attempts = ?"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.reopen(ACTOR, { id: "sql-1", now: NOW, notBefore: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'created', error = NULL, finished_at = NULL, attempt_base = attempt_base + 1 + CASE WHEN ? THEN 0 ELSE attempts END, attempts = CASE WHEN ? THEN attempts ELSE 0 END, updated_at = ? WHERE id = ? AND state = 'failed' AND (finished_at IS NULL OR julianday(finished_at) <= julianday(?)) RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.resetDone("sql-1", NOW)));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql("UPDATE jobs SET state = 'created', attempt_base = attempt_base + attempts + 1, attempts = 0, finished_at = NULL, updated_at = ? WHERE id = ? AND state = 'done'"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.reopenDone("sql-1", NOW)));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql("UPDATE jobs SET state = 'created', attempt_base = attempt_base + 1, finished_at = NULL, updated_at = ? WHERE id = ? AND state = 'done'"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.markCreatedEnqueued("sql-1", NOW)));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql("UPDATE jobs SET state = 'enqueued', updated_at = ? WHERE id = ? AND state = 'created'"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.renewRunning("sql-1", 1, NOW)));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql("UPDATE jobs SET updated_at = ? WHERE id = ? AND attempt_base + attempts = ? AND state = 'running'"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.upsertRetryDirectMessage({ id: "sql-dm", payload: "{}", now: NOW, recipientId: "u1" })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT INTO jobs\b/u),
        normalizeSql("INSERT INTO jobs ( id, job_key, kind, payload, state, attempts, created_at, updated_at ) VALUES (?, ?, 'raid_command_post', ?, 'created', 0, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, state = 'created', attempt_base = jobs.attempt_base + jobs.attempts + 1, attempts = 0, error = NULL, finished_at = NULL, updated_at = excluded.updated_at WHERE jobs.kind = 'raid_command_post' AND jobs.job_key = excluded.job_key AND jobs.state = 'done' AND jobs.result_ref IS NULL AND jobs.error IS NULL AND json_valid(jobs.payload) = 1 AND json_extract(jobs.payload, '$.recipient_id') = ? AND json_extract(jobs.payload, '$.channel_id') IS NULL AND json_extract(jobs.payload, '$.fallback_channel_id') IS NULL"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.claimSettlement({ id: "sql-st", kind: "addon_settlement", payload: "{}", now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT INTO jobs\b/u),
        normalizeSql("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'enqueued', 0, ?, ?) ON CONFLICT(id) DO UPDATE SET state = 'enqueued', updated_at = excluded.updated_at WHERE jobs.job_key = excluded.job_key AND jobs.kind = excluded.kind AND jobs.state = 'created' AND jobs.attempt_base + jobs.attempts = 0 RETURNING id"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.deferRunningWithWakeAt({ id: "sql-1", attempt: 1, now: NOW, wakeAt: FUTURE_AT })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql("UPDATE jobs SET state = 'enqueued', attempt_base = attempt_base + 1, attempts = attempts - 1, updated_at = ?, payload = json_set(payload, '$.wake_at', ?) WHERE id = ? AND state = 'running' AND attempt_base + attempts = ?"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.deferToCreated({ id: "sql-1", attempt: 1, now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql("UPDATE jobs SET state = 'created', attempt_base = attempt_base + 1, attempts = attempts - 1, error = NULL, finished_at = NULL, updated_at = ? WHERE id = ? AND state IN ('running', 'posting') AND attempt_base + attempts = ? AND attempts > 0"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.releaseRunningToCreated({ id: "sql-1", attempt: 1, now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql("UPDATE jobs SET state = 'created', updated_at = ? WHERE id = ? AND state = 'running' AND attempt_base + attempts = ?"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.fail(ACTOR, { id: "sql-1", attempt: 1, now: NOW, error: "e" })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'failed', error = ?, finished_at = ?, updated_at = ?, attempts = attempts + CASE WHEN ? AND state IN ('created', 'enqueued') THEN 1 ELSE 0 END WHERE id = ? AND state IN ('created', 'running', 'posting') AND attempt_base + attempts = ? RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(JobsStore, store => store.fail(ACTOR, { id: "sql-1", attempt: 1, now: NOW, error: "e", stale_after_ms: LEASE_MS })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'failed', error = ?, finished_at = ?, updated_at = ?, attempts = attempts + CASE WHEN ? AND state IN ('created', 'enqueued') THEN 1 ELSE 0 END WHERE id = ? AND attempt_base + attempts = ? AND ${CLAIMABLE_BASE_SQL} RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(AddonSettlementStore, store => store.commitRefuseAll({
        gate: { raidId: 1, lease: "l1", commit: "c1", now: NOW, base: null, ledger: null },
        awards: [],
        incidents: [],
        alert: { id: "as-1", payload: "{}" },
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT OR IGNORE INTO jobs\b/u),
        normalizeSql("INSERT OR IGNORE INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) SELECT ?, ?, 'raid_command_post', ?, 'created', 0, ?, ? WHERE EXISTS (SELECT 1 FROM addon_raid_settlements WHERE raid_id = ? AND commit_token = ?)"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(AddonSettlementStore, store => store.commitLateIncident({
        raidId: 1,
        now: NOW,
        incident: { kind: "conflict", itemName: "Item", slotKey: "s1", fromMemberId: null, toMemberId: null, summary: "note" },
        alert: { id: "as-2", payload: "{}" },
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT OR IGNORE INTO jobs\b/u),
        normalizeSql("INSERT OR IGNORE INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) SELECT ?, ?, 'raid_command_post', ?, 'created', 0, ?, ? WHERE EXISTS (SELECT 1 FROM addon_raid_settlements WHERE raid_id = ? AND state = 'settled')"),
      );

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'GM', 'gm', '[\"recruitment\",\"raid_lead\"]', ?)").run(ACTOR.member_id, STALE_AT);
      database.prepare("INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at) VALUES (1, '200000000000000002', 'App', '{}', 'Q', 'fallback', 'v1', 'open', ?)").run(STALE_AT);

      capture.drain();
      await runWithStores(stores, Effect.flatMap(ApplicationStore, store => store.submitApplication(ACTOR, {
        token: "tok-1",
        revision: 1,
        discordUserId: "200000000000000003",
        discordUsername: "App2",
        receiptToken: "rcpt-1",
        now: NOW,
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT OR IGNORE INTO jobs\b/u),
        normalizeSql("INSERT OR IGNORE INTO jobs ( id, job_key, kind, payload, state, attempts, created_at, updated_at ) SELECT 'apply-created:' || CAST(last_insert_rowid() AS TEXT) || ':' || ?, 'apply_created:' || CAST(last_insert_rowid() AS TEXT) || ':' || ?, 'apply_created', '{\"application_id\":' || CAST(last_insert_rowid() AS TEXT) || '}', 'created', 0, ?, ? WHERE changes() = 1"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(ApplicationStore, store => store.saveApplicantAnswer(ACTOR, {
        id: 1,
        questionIds: [1],
        answer: "yes",
        now: NOW,
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT OR IGNORE INTO jobs\b/u),
        normalizeSql("INSERT OR IGNORE INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) SELECT ?, ?, 'application_answer_notify', json_object('application_id', id, 'questions', json(?)), 'created', 0, ?, ? FROM applications WHERE id = ? AND changes() > 0"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(ApplicationStore, store => store.saveHumanReview(ACTOR, {
        id: 1,
        scores: { role: 2, judgment: 2, reliability: 2, conduct: 2, fit: 2 },
        reason: "ok",
        now: NOW,
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT OR IGNORE INTO jobs\b/u),
        normalizeSql("INSERT OR IGNORE INTO jobs ( id, job_key, kind, payload, state, attempts, created_at, updated_at ) SELECT ?, 'application:' || applications.id || ':card-refresh:' || (SELECT COUNT(*) FROM application_human_reviews WHERE application_id = applications.id), 'application_refresh_card', json_object('application_id', applications.id), 'created', 0, ?, ? FROM applications WHERE applications.id = ? AND changes() = 1"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(ApplicationStore, store => store.decideApplication(ACTOR, {
        id: 1,
        decision: "declined",
        reason: "r",
        message: "m",
        now: NOW,
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT OR IGNORE INTO jobs\b/u),
        normalizeSql("INSERT OR IGNORE INTO jobs ( id, job_key, kind, payload, state, attempts, created_at, updated_at ) SELECT ?, ?, 'apply_decided', ?, 'created', 0, ?, ? WHERE changes() = 1"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(ApplicationStore, store => store.markUnclaimed(ACTOR, { id: 1, now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT OR IGNORE INTO jobs\b/u),
        normalizeSql("INSERT OR IGNORE INTO jobs ( id, job_key, kind, payload, state, attempts, created_at, updated_at ) SELECT ?, ?, 'application_unclaimed', ?, 'created', 0, ?, ? WHERE changes() = 1"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(ApplicationStore, store => store.purgeApplication(ACTOR, { id: 1, now: NOW })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^DELETE FROM jobs\b/u),
        normalizeSql("DELETE FROM jobs WHERE changes() = 1 AND json_extract(CASE WHEN json_valid(payload) THEN payload END, '$.application_id') = ?"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(BotLogStore, store => store.enqueueBatchJobs([{ id: "bl-1", payload: "{}" }], NOW)));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT OR IGNORE INTO jobs\b/u),
        normalizeSql("INSERT OR IGNORE INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_command_post', ?, 'created', 0, ?, ?)"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(FunnelStore, store => store.commitScheduledReport({
        key: "funnel_next",
        stored: NOW,
        following: FUTURE_AT,
        jobId: "fn-1",
        payload: "{}",
        now: NOW,
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT INTO jobs\b/u),
        normalizeSql("INSERT INTO jobs (id, job_key, kind, payload, created_at, updated_at) SELECT ?, ?, 'raid_command_post', ?, ?, ? FROM settings WHERE key = ? AND json_extract(value, '$.next_at') = ?"),
      );

      capture.drain();
      lootRecordStatements(capture.db, ACTOR, {
        raidId: 1,
        memberId: "m1",
        characterId: 1,
        itemName: "Sword",
        boss: "Boss",
        reason: "ms",
        interactionId: "int-1",
        now: NOW,
        commitToken: null,
      });
      const gearJobQueries = capture.drain().filter(query => query.startsWith("INSERT OR IGNORE INTO jobs"));
      assert.equal(gearJobQueries.length, 1);
      assert.equal(
        gearJobQueries[0],
        normalizeSql("INSERT OR IGNORE INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) SELECT ?, ?, 'gear_review_delivery', ?, 'created', 0, ?, ? WHERE EXISTS (SELECT 1 FROM loot WHERE interaction_id = ?) AND (? IS NULL OR EXISTS (SELECT 1 FROM qm_drops WHERE delivery_token = ? AND state = 'delivered'))"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(PreparationStore, store => store.assign(ACTOR, {
        raidId: 1,
        boss: "Boss",
        memberId: ACTOR.member_id,
        roleText: "Tank",
        threadId: null,
        interactionId: "pa-1",
        jobId: "pj-1",
        now: NOW,
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT INTO jobs\b/u),
        normalizeSql("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) SELECT ?, ?, 'preparation_assignment', ?, 'created', 0, ?, ? WHERE EXISTS (SELECT 1 FROM preparation_assignment_actions WHERE interaction_id = ? AND actor_id = ? AND job_id = ?)"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(PreparationStore, store => store.claimPost(ACTOR, {
        key: "prep-sql-1",
        payload: JSON.stringify({ attempt_started: false }),
        now: NOW,
        leaseMs: LEASE_MS,
        allowFailed: true,
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^INSERT INTO jobs\b/u),
        normalizeSql(`INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (lower(hex(randomblob(16))), ?, '${PREPARATION_POST_JOB_KIND}', ?, 'running', 1, ?, ?) ON CONFLICT(job_key) DO UPDATE SET state = 'running', attempts = attempts + 1, error = NULL, finished_at = NULL, updated_at = excluded.updated_at WHERE kind = '${PREPARATION_POST_JOB_KIND}' AND ( state IN ('created', 'enqueued') OR (state IN ('running', 'posting') AND julianday(updated_at) <= julianday(?) - ? / 86400000.0) OR (? = 1 AND state = 'failed') ) RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(PreparationStore, store => store.updatePostState(ACTOR, {
        id: "prep-sql-1",
        attempt: 1,
        fromState: "running",
        toState: "posting",
        payload: JSON.stringify({ attempt_started: true }),
        now: NOW,
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = ?, payload = ?, updated_at = ? WHERE id = ? AND kind = '${PREPARATION_POST_JOB_KIND}' AND state = ? AND attempt_base + attempts = ? RETURNING ${JOB_COLUMNS_SQL}`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(PreparationStore, store => store.commitBriefPost(ACTOR, {
        jobId: "prep-sql-1",
        attempt: 1,
        raidId: 1,
        channelId: "ch1",
        messageId: "m1",
        briefUrl: "https://example.test",
        docLinksJson: "[]",
        now: NOW,
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql(`UPDATE jobs SET state = 'done', result_ref = ?, error = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND kind = '${PREPARATION_POST_JOB_KIND}' AND state IN ('running', 'posting') AND attempt_base + attempts = ?`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(PreparationStore, store => store.discardPost(ACTOR, {
        id: "prep-sql-1",
        attempt: 1,
      })));
      assert.equal(
        findJobWriteSql(capture.drain(), /^DELETE FROM jobs\b/u),
        normalizeSql(`DELETE FROM jobs WHERE id = ? AND kind = '${PREPARATION_POST_JOB_KIND}' AND state IN ('running', 'posting') AND attempt_base + attempts = ? AND result_ref IS NULL AND NOT EXISTS (SELECT 1 FROM post_once_attempts WHERE job_key = jobs.job_key AND origin = 'attempt')`),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(RoleStore, store => store.runFoundingRanksPass("300000000000000001", NOW, "tok-role")));
      const roleQueries = capture.drain();
      assert.equal(
        findJobWriteSql(roleQueries, /^INSERT OR IGNORE INTO jobs\b/u),
        normalizeSql("INSERT OR IGNORE INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) VALUES (?, ?, 'founding_ranks', ?, 'running', ?, ?)"),
      );
      assert.equal(
        findJobWriteSql(roleQueries, /^INSERT INTO jobs\b/u),
        normalizeSql("INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) SELECT ? || ':' || m.id, ? || ':' || m.id, 'raid_command_post', json_object('channel_id', ?, 'message', json_object( 'content', (SELECT c.first_name || ' ' || c.last_name FROM characters c WHERE c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL ORDER BY c.id LIMIT 1) || ' (' || m.rank || ' -> Raider; Founding Member kept).', 'allowed_mentions', json_object('parse', json('[]')))), 'created', ?, ? FROM members m WHERE m.founding = 1 AND m.rank IN ('trial', 'member', 'founding') AND m.left_at IS NULL AND EXISTS (SELECT 1 FROM characters c WHERE c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL) AND EXISTS (SELECT 1 FROM jobs WHERE job_key = ? AND payload = ? AND state = 'running')"),
      );
      assert.equal(
        findJobWriteSql(roleQueries, /^UPDATE jobs\b/u),
        normalizeSql("UPDATE jobs SET state = 'done', updated_at = ?, finished_at = ? WHERE job_key = ? AND payload = ? AND state = 'running'"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(RunStore, store => store.settleUndeliveredRunJob({ id: runJobId("900000000000000201"), lease: 1 }, NOW, "limit")));
      assert.equal(
        findJobWriteSql(capture.drain(), /^WITH run AS\b/u),
        normalizeSql("WITH run AS (SELECT state, lease_until FROM bot_runs WHERE run_id = ?) UPDATE jobs SET state = CASE WHEN (SELECT state FROM run) = 'done' THEN 'done' ELSE 'failed' END, error = CASE WHEN (SELECT state FROM run) = 'done' THEN NULL ELSE ? END, finished_at = ?, updated_at = ? WHERE id = ? AND attempt_base + attempts = ? AND state IN ('created', 'enqueued', 'running', 'posting') AND NOT EXISTS (SELECT 1 FROM run WHERE state = 'running' AND lease_until > ?) RETURNING state"),
      );

      capture.drain();
      await runWithStores(stores, Effect.flatMap(RunStore, store => store.reopenDoneJob("900000000000000201", NOW)));
      assert.equal(
        findJobWriteSql(capture.drain(), /^UPDATE jobs\b/u),
        normalizeSql("UPDATE jobs SET state = 'created', finished_at = NULL, attempt_base = attempt_base + attempts + 1, attempts = 0, updated_at = ? WHERE id = ? AND kind = ? AND state = 'done'"),
      );
    });
  });

  it("rejects an unknown stored job state through JobState decoding as D1Failed", async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });

    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES ('bad-state', 'bad-state', 'raid_reminder', '{}', 'corrupt', 0, ?, ?)
    `).run(NOW, NOW);

    await withTestStores(d1, async stores => {
      const exit = await runExitWithStores(stores, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id: "bad-state" })));

      assert.equal(Exit.isFailure(exit), true);

      if (Exit.isSuccess(exit)) assert.fail("Expected decoding failure for unknown job state");

      const found = Cause.findErrorOption(exit.cause);

      assert.equal(Option.isSome(found), true);

      if (Option.isNone(found)) assert.fail("Expected D1Failed error");

      assert.ok(found.value instanceof D1Failed);
      assert.equal(found.value.operation, "jobs.get");
    });
  });

  it("refuses claimSettlement when attempt_base is positive even with attempts at zero", async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });

    seedJob(database, {
      id: "j-settle-base",
      state: "created",
      attempts: 0,
      attemptBase: 2,
      updatedAt: FRESH_AT,
      kind: "addon_settlement",
    });

    await withTestStores(d1, async stores => {
      const claimed = await runWithStores(stores, Effect.flatMap(JobsStore, store => store.claimSettlement({
        id: "j-settle-base",
        kind: "addon_settlement",
        payload: "{}",
        now: NOW,
      })));

      assert.equal(claimed, null);
      assert.equal(readRawJob(database, "j-settle-base").state, "created");
    });
  });
});
