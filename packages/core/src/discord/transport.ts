import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

const REQUEST_TIMEOUT_MS = 10_000;

const RETRY_BUDGET_MS = 15_000;

const MAX_RATE_LIMIT_RETRIES = 2;

const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, nanos => Number(nanos / 1_000_000n));

const rateLimitSchema = Schema.Struct({ retry_after: Schema.optional(Schema.Finite), global: Schema.optional(Schema.Boolean) });

const decodeRateLimit = Schema.decodeUnknownOption(rateLimitSchema);

export interface DiscordFetchOptions {
  readonly retryRateLimits?: boolean;
  readonly deadline?: number | undefined;
}

export class DiscordGlobalLimit extends Context.Service<DiscordGlobalLimit, Ref.Ref<number>>()(
  "@tiger/core/discord/DiscordGlobalLimit",
) {
  static readonly layer: Layer.Layer<DiscordGlobalLimit> = Layer.effect(DiscordGlobalLimit, Ref.make(0));
}

export class DiscordGlobalRateLimitError extends Data.TaggedError("DiscordGlobalRateLimitError")<{
  readonly retryAfterMs: number;
}> {}

export class DiscordRetryBudgetError extends Data.TaggedError("DiscordRetryBudgetError")<{
  readonly deadline: number;
  readonly now: number;
}> {}

export class DiscordRequestTimeoutError extends Data.TaggedError("DiscordRequestTimeoutError")<{
  readonly timeoutMs: number;
  readonly cause: DOMException;
}> {}

export class DiscordRequestAbortedError extends Data.TaggedError("DiscordRequestAbortedError")<{
  readonly cause: unknown;
}> {}

export class DiscordTransportError extends Data.TaggedError("DiscordTransportError")<{
  readonly cause: unknown;
}> {}

export type DiscordTransportFailure =
  | DiscordGlobalRateLimitError
  | DiscordRetryBudgetError
  | DiscordRequestTimeoutError
  | DiscordRequestAbortedError
  | DiscordTransportError;

export interface DiscordCall {
  readonly method: string;
  readonly url: string;
  readonly cache: RequestInit["cache"];
}

export type DiscordAround<R = never, S = never> = (
  call: DiscordCall,
  send: (call: DiscordCall) => Effect.Effect<Response, unknown, S>,
) => Effect.Effect<Response, unknown, R | S>;

export interface DiscordTransportService<R = never> {
  readonly fetch: (
    url: string,
    init: RequestInit,
    options?: DiscordFetchOptions,
  ) => Effect.Effect<Response, DiscordTransportFailure, R>;
}

export class DiscordTransport extends Context.Service<DiscordTransport, DiscordTransportService>()(
  "@tiger/core/discord/DiscordTransport",
) {
  static readonly make = <R = never>(
    transport: typeof fetch,
    globalLimitUntil: Ref.Ref<number>,
    around?: DiscordAround<R>,
  ): DiscordTransportService<R> => makeDiscordTransport(transport, globalLimitUntil, around);

  static readonly layer = (
    transport: typeof fetch,
    around?: DiscordAround,
  ): Layer.Layer<DiscordTransport, never, DiscordGlobalLimit> =>
    Layer.effect(
      DiscordTransport,
      Effect.map(DiscordGlobalLimit, globalLimitUntil => DiscordTransport.make(transport, globalLimitUntil, around)),
    );
}

function abortedError(signal: AbortSignal): DiscordRequestAbortedError {
  const cause: unknown = signal.reason ?? new DOMException("The operation was aborted.", "AbortError");

  return new DiscordRequestAbortedError({ cause });
}

function waitForAbort(signal: AbortSignal): Effect.Effect<never, DiscordRequestAbortedError> {
  return Effect.callback<never, DiscordRequestAbortedError>(resume => {
    if (signal.aborted) {
      resume(Effect.fail(abortedError(signal)));

      return;
    }

    const onAbort = (): void => {
      resume(Effect.fail(abortedError(signal)));
    };

    signal.addEventListener("abort", onAbort, { once: true });

    return Effect.sync(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

function retryDelay(response: Response, body: typeof rateLimitSchema.Type | null): number {
  const seconds = Number(body?.retry_after ?? response.headers.get("retry-after") ?? response.headers.get("x-ratelimit-reset-after") ?? 1);

  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1_000) : 1_000;
}

function parseRateLimitBody(response: Response, timeoutMs: number): Effect.Effect<typeof rateLimitSchema.Type | null, DiscordRequestTimeoutError> {
  return Effect.tryPromise({ try: () => response.clone().json(), catch: cause => cause }).pipe(
    Effect.map(raw => {
      const parsed = decodeRateLimit(raw);

      return Option.isSome(parsed) ? parsed.value : null;
    }),
    Effect.catch(cause =>
      cause instanceof DOMException && cause.name === "TimeoutError"
        ? Effect.fail(new DiscordRequestTimeoutError({ timeoutMs, cause }))
        : Effect.succeed(null),
    ),
  );
}

function cancelResponseBody(response: Response): Effect.Effect<void, DiscordTransportError> {
  const body = response.body;

  if (body === null) return Effect.void;

  return Effect.tryPromise({
    try: () => body.cancel(),
    catch: cause => new DiscordTransportError({ cause }),
  });
}

function sendAttempt(
  send: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Effect.Effect<Response, DiscordRequestAbortedError | DiscordRequestTimeoutError | DiscordTransportError> {
  return Effect.suspend(() => {
    const callerSignal = init.signal ?? undefined;

    if (callerSignal?.aborted) return Effect.fail(abortedError(callerSignal));

    const attemptTimeout = new AbortController();
    const timeoutCause = new DOMException("The operation was aborted due to timeout", "TimeoutError");

    const request = Effect.tryPromise({
      try: fiberSignal => {
        const signals = [AbortSignal.timeout(timeoutMs), attemptTimeout.signal, fiberSignal];

        if (callerSignal) signals.push(callerSignal);
        const signal = AbortSignal.any(signals);

        return send(url, {
          ...init,
          redirect: "manual",
          signal,
        });
      },
      catch: cause => {
        if (callerSignal?.aborted) return abortedError(callerSignal);

        if (cause instanceof DOMException && cause.name === "TimeoutError") return new DiscordRequestTimeoutError({ timeoutMs, cause });

        if (attemptTimeout.signal.aborted) return new DiscordRequestTimeoutError({ timeoutMs, cause: timeoutCause });

        return new DiscordTransportError({ cause });
      },
    });

    const timeout = Effect.sleep(Duration.millis(timeoutMs)).pipe(
      Effect.andThen(Effect.sync(() => {
        attemptTimeout.abort(timeoutCause);
      })),
      Effect.andThen(Effect.fail(new DiscordRequestTimeoutError({ timeoutMs, cause: timeoutCause }))),
    );

    return Effect.raceFirst(request, timeout);
  });
}

const dynamicDelaySchedule = Schedule.forever.pipe(
  Schedule.setInputType<number>(),
  Schedule.modifyDelay(({ input }) => Effect.succeed(Duration.millis(input))),
);

type AttemptOutcome =
  | { readonly done: true; readonly response: Response }
  | { readonly done: false; readonly delayMs: number };

const retryOutcomeSchedule = Schedule.forever.pipe(
  Schedule.setInputType<AttemptOutcome>(),
  Schedule.modifyDelay(({ input }) => Effect.succeed(Duration.millis(input.done ? 0 : input.delayMs))),
);

const isTransportFailure = (error: unknown): error is DiscordTransportFailure =>
  error instanceof DiscordGlobalRateLimitError
  || error instanceof DiscordRetryBudgetError
  || error instanceof DiscordRequestTimeoutError
  || error instanceof DiscordRequestAbortedError
  || error instanceof DiscordTransportError;

export function sendAround<R, E>(
  around: DiscordAround<R> | undefined,
  call: DiscordCall,
  send: (call: DiscordCall) => Effect.Effect<Response, E>,
): Effect.Effect<Response, E | DiscordTransportFailure, R> {
  if (around === undefined) return send(call);

  return around(call, send).pipe(
    Effect.mapError((error): DiscordTransportFailure => isTransportFailure(error) ? error : new DiscordTransportError({ cause: error })),
  );
}

function makeDiscordTransport<R = never>(
  transport: typeof fetch,
  globalLimitUntil: Ref.Ref<number>,
  around?: DiscordAround<R>,
): DiscordTransportService<R> {
  const runAttempts = Effect.fnUntraced(function* (
    url: string,
    init: RequestInit,
    options: DiscordFetchOptions,
  ): Effect.fn.Return<Response, DiscordTransportFailure, R> {
    const callerSignal = init.signal ?? undefined;

    if (callerSignal?.aborted) return yield* abortedError(callerSignal);

    const startedWall = yield* Clock.currentTimeMillis;
    const startedMonotonic = yield* monotonicMillis;

    const budgetMs = options.deadline === undefined
      ? RETRY_BUDGET_MS
      : Math.min(RETRY_BUDGET_MS, options.deadline - startedWall);

    const deadlineMonotonic = startedMonotonic + budgetMs;
    const deadlineWall = startedWall + budgetMs;
    const attemptRef = yield* Ref.make(0);

    const checkGlobalLimit: Effect.Effect<number, DiscordGlobalRateLimitError> = Effect.gen(function* () {
      const beforeWait = yield* monotonicMillis;
      const until = yield* Ref.updateAndGet(globalLimitUntil, current => current > beforeWait ? current : 0);
      const globalWait = until - beforeWait;

      if (globalWait <= 0) return 0;

      if (options.retryRateLimits === false || until >= deadlineMonotonic) {
        return yield* new DiscordGlobalRateLimitError({ retryAfterMs: globalWait });
      }

      return globalWait;
    });

    const runSingleAttempt: Effect.Effect<AttemptOutcome, DiscordTransportFailure, R> = Effect.gen(function* () {
      const attempt = yield* Ref.getAndUpdate(attemptRef, current => current + 1);

      if (callerSignal?.aborted) return yield* abortedError(callerSignal);

      yield* Effect.repeat(checkGlobalLimit, {
        schedule: dynamicDelaySchedule,
        until: waitMs => waitMs <= 0,
      });

      if (callerSignal?.aborted) return yield* abortedError(callerSignal);

      const nowMonotonic = yield* monotonicMillis;
      const remaining = deadlineMonotonic - nowMonotonic;

      if (remaining <= 0) {
        const elapsed = Math.max(0, nowMonotonic - startedMonotonic);

        return yield* new DiscordRetryBudgetError({ deadline: deadlineWall, now: startedWall + elapsed });
      }

      const timeoutMs = Math.min(REQUEST_TIMEOUT_MS, remaining);
      const sending = (current: DiscordCall) => sendAttempt(transport, current.url, current.cache === undefined ? { ...init, method: current.method } : { ...init, method: current.method, cache: current.cache }, timeoutMs);
      const call: DiscordCall = { method: (init.method ?? "GET").toUpperCase(), url, cache: init.cache };

      const response = yield* sendAround(around, call, sending);

      if (response.status !== 429) return { done: true, response };

      const read = yield* Effect.result(parseRateLimitBody(response, timeoutMs));
      const body = Result.isSuccess(read) ? read.success : null;
      const delay = retryDelay(response, body);
      const limitedAt = yield* monotonicMillis;

      if (body?.global === true || response.headers.get("x-ratelimit-global") === "true") {
        yield* Ref.update(globalLimitUntil, current => Math.max(current, limitedAt + delay));
      }

      if (options.retryRateLimits === false || attempt >= MAX_RATE_LIMIT_RETRIES || limitedAt + delay >= deadlineMonotonic) {
        return { done: true, response };
      }

      if (Result.isFailure(read)) return yield* read.failure;

      yield* cancelResponseBody(response);

      if (callerSignal?.aborted) return yield* abortedError(callerSignal);

      return { done: false, delayMs: Math.max(0, delay) };
    });

    const outcome = yield* Effect.repeat(runSingleAttempt, {
      schedule: retryOutcomeSchedule,
      until: result => result.done,
    });

    if (outcome.done) return outcome.response;

    return yield* Effect.die(new Error("Discord retry schedule stopped before completion."));
  });

  const fetchWithRetry = Effect.fnUntraced(function* (
    url: string,
    init: RequestInit,
    options: DiscordFetchOptions = {},
  ): Effect.fn.Return<Response, DiscordTransportFailure, R> {
    const callerSignal = init.signal ?? undefined;

    if (callerSignal === undefined) return yield* runAttempts(url, init, options);

    if (callerSignal.aborted) return yield* abortedError(callerSignal);

    return yield* Effect.raceFirst(waitForAbort(callerSignal), runAttempts(url, init, options));
  });

  return { fetch: fetchWithRetry };
}
