import { addMinutes } from "./stores/iso-millis.ts";
import { Hex } from "effect/encoding";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { failureCode, isTransientFailure } from "./background-failures.ts";
import { logBotEvent } from "./bot-log.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { type D1Failed } from "./stores/d1.ts";
import { HealthStore, type HealthCheckRow } from "./stores/health-store.ts";

export type HealthCheckStores = HealthStore | BotLogStore;

const CARD_MINUTES = 10;

const DRAFT_MINUTES = 15;

const STUCK_MINUTES = 30;

const CRON_MINUTES = 5;

export const HEALTH_MESSAGES = {
  noCard: "Health check: an application has no officer card",
  noDraft: "Health check: an application has no assistant draft",
  failedJob: "Health check: a job failed",
  stuckJob: "Health check: a job is stuck",
} as const;

const ApplicationProblemSchema = Schema.Struct({
  application_id: Schema.Int.check(Schema.isGreaterThan(0)),
});

const JobProblemSchema = Schema.Struct({
  kind: Schema.String,
  job_key: Schema.String,
  attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

const ProblemSchema = Schema.Union([ApplicationProblemSchema, JobProblemSchema]);

type HealthProblem = Schema.Schema.Type<typeof ProblemSchema>;

const decodeProblem = Schema.decodeUnknownOption(ProblemSchema);

const recordProblem = (
  message: string,
  problem: HealthProblem,
  now: string,
): Effect.Effect<void, never, BotLogStore> => {
  if ("job_key" in problem && problem.job_key.startsWith("bot-log:")) return Effect.void;

  return Effect.gen(function* () {
    const digest = yield* Effect.promise(() =>
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(problem))));

    const reference = Hex.encode(new Uint8Array(digest).subarray(0, 6));

    const line = "application_id" in problem
      ? `Application #${problem.application_id}: ${message === HEALTH_MESSAGES.noCard ? "officer card missing" : "assistant draft missing"}.`
      : `Background job ${reference}: ${message === HEALTH_MESSAGES.failedJob ? "failed" : "stopped moving"} after ${problem.attempts} ${problem.attempts === 1 ? "attempt" : "attempts"}.`;

    yield* logBotEvent(`health:${message}:${reference}`, line, now);
  });
};

interface HealthCheckQuery {
  readonly message: string;
  readonly read: Effect.Effect<readonly HealthCheckRow[], D1Failed, HealthStore>;
}

const reportCheckRows = (
  message: string,
  rows: readonly HealthCheckRow[],
  now: string,
): Effect.Effect<void, never, BotLogStore> =>
  Effect.forEach(rows, row => {
    console.error(message, JSON.stringify(row));
    const problem = decodeProblem(row);

    return Option.isSome(problem) ? recordProblem(message, problem.value, now) : Effect.void;
  }, { discard: true });

export const runHealthCheck = (now: string): Effect.Effect<void, never, HealthCheckStores> =>
  Effect.gen(function* () {
    const cardBefore = addMinutes(now, -CARD_MINUTES);
    const draftBefore = addMinutes(now, -DRAFT_MINUTES);
    const draftSince = addMinutes(now, -24 * 60);
    const failedSince = addMinutes(now, -CRON_MINUTES);
    const stuckBefore = addMinutes(now, -STUCK_MINUTES);
    const missedSince = addMinutes(now, -7 * 24 * 60);

    const batched = yield* Effect.flatMap(HealthStore, store =>
      store.readHealthCheckSnapshot({
        cardBefore,
        draftBefore,
        draftSince,
        failedSince,
        stuckBefore,
        missedSince,
      }),
    ).pipe(Effect.option);

    if (Option.isSome(batched)) {
      const snapshot = batched.value;

      yield* reportCheckRows(HEALTH_MESSAGES.noCard, snapshot.missingCards, now);
      yield* reportCheckRows(HEALTH_MESSAGES.noDraft, snapshot.missingDrafts, now);
      yield* reportCheckRows(HEALTH_MESSAGES.failedJob, snapshot.failedJobs, now);
      yield* reportCheckRows(HEALTH_MESSAGES.stuckJob, snapshot.stuckJobs, now);

      for (const row of snapshot.missedFailedJobs) {
        const problem = decodeProblem(row);

        if (Option.isSome(problem)) yield* recordProblem(HEALTH_MESSAGES.failedJob, problem.value, now);
      }

      return;
    }

    const checks: readonly HealthCheckQuery[] = [
      {
        message: HEALTH_MESSAGES.noCard,
        read: Effect.flatMap(HealthStore, store => store.readMissingCards(cardBefore)),
      },
      {
        message: HEALTH_MESSAGES.noDraft,
        read: Effect.flatMap(HealthStore, store => store.readMissingDrafts(draftBefore, draftSince)),
      },
      {
        message: HEALTH_MESSAGES.failedJob,
        read: Effect.flatMap(HealthStore, store => store.readFailedJobs(failedSince)),
      },
      {
        message: HEALTH_MESSAGES.stuckJob,
        read: Effect.flatMap(HealthStore, store => store.readStuckJobs(stuckBefore)),
      },
    ];

    for (const check of checks) {
      const rows = yield* check.read.pipe(
        Effect.catch(error => Effect.sync((): readonly HealthCheckRow[] => {
          const code = failureCode(error.cause);

          console[isTransientFailure(code) ? "warn" : "error"]("Health check: the check could not read D1", JSON.stringify({ check: check.message, error: code }));

          return [];
        })),
      );

      yield* reportCheckRows(check.message, rows, now);
    }

    const missed = yield* Effect.flatMap(HealthStore, store =>
      store.readMissedFailedJobs(missedSince, failedSince),
    ).pipe(
      Effect.catch(() => Effect.sync((): readonly HealthCheckRow[] => {
        console.warn(JSON.stringify({ event: "bot_log_health_recovery", outcome: "failed" }));

        return [];
      })),
    );

    for (const row of missed) {
      const problem = decodeProblem(row);

      if (Option.isSome(problem)) yield* recordProblem(HEALTH_MESSAGES.failedJob, problem.value, now);
    }
  });
