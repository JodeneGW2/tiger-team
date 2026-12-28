import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { createDiscordGlobalLimit, discordFetchWithRetry, discordHttpError, withDiscordGlobalLimit } from "../../src/discord/client.ts";
import {
  DiscordGlobalLimit,
  DiscordGlobalRateLimitError,
  DiscordRequestAbortedError,
  DiscordRequestTimeoutError,
  DiscordRetryBudgetError,
  DiscordTransport,
  DiscordTransportError,
} from "../../src/discord/transport.ts";

function waitForSleep(targetMs: number): Effect.Effect<void> {
  return TestClock.testClockWith(clock =>
    Effect.gen(function* () {
      while (!clock.stateUnsafe().sleeps.some(([at]) => at === targetMs)) {
        yield* Effect.promise(() => new Promise<void>(resolve => setImmediate(resolve)));
      }
    }),
  );
}

it.effect("DiscordTransport retries bounded 429 responses on TestClock and preserves the final 429 body", () =>
  Effect.gen(function* () {
    let calls = 0;

    const transport: typeof fetch = async () => {
      calls += 1;

      if (calls === 1) {
        return new Response(null, { status: 429, headers: { "retry-after": "2" } });
      }

      if (calls === 2) {
        return new Response("not-json", { status: 429, headers: { "x-ratelimit-reset-after": "3" } });
      }

      return Response.json({ retry_after: 1, code: 42900 }, { status: 429 });
    };

    const response = yield* Effect.gen(function* () {
      const discord = yield* DiscordTransport;
      const fiber = yield* discord.fetch("https://discord.test/bounded", { method: "GET" }).pipe(Effect.forkChild);

      yield* waitForSleep(2_000);
      yield* TestClock.adjust("2 seconds");
      yield* waitForSleep(5_000);
      yield* TestClock.adjust("3 seconds");

      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(DiscordTransport.layer(transport)), Effect.provide(DiscordGlobalLimit.layer));

    assert.equal(response.status, 429);
    assert.equal(calls, 3);
    const error = yield* Effect.promise(() => discordHttpError(response));
    assert.equal(error.status, 429);
    assert.equal(error.code, 42900);
  }));

it.effect("DiscordTransport tracks global limits from headers and fails with typed DiscordGlobalRateLimitError", () =>
  Effect.gen(function* () {
    let calls = 0;

    const transport: typeof fetch = async () => {
      calls += 1;

      if (calls === 1) {
        return new Response("limited", {
          status: 429,
          headers: { "retry-after": "60", "x-ratelimit-global": "true" },
        });
      }

      return Response.json({ ok: true });
    };

    yield* Effect.gen(function* () {
      const discord = yield* DiscordTransport;
      const first = yield* discord.fetch("https://discord.test/global-1", { method: "GET" });
      assert.equal(first.status, 429);
      assert.equal(yield* Effect.promise(() => first.text()), "limited");

      yield* TestClock.adjust("20 seconds");
      const blocked = yield* Effect.exit(discord.fetch("https://discord.test/global-2", { method: "GET" }));
      assert.ok(Exit.isFailure(blocked));
      const failure = Cause.findErrorOption(blocked.cause);
      assert.ok(Option.isSome(failure));
      assert.ok(failure.value instanceof DiscordGlobalRateLimitError);
      assert.ok(Predicate.isTagged(failure.value, "DiscordGlobalRateLimitError"));
      assert.equal(failure.value.retryAfterMs, 40_000);
      assert.equal(calls, 1);

      yield* TestClock.adjust("40 seconds");
      const recovered = yield* discord.fetch("https://discord.test/global-3", { method: "GET" });
      assert.equal(recovered.status, 200);
      assert.equal(calls, 2);
    }).pipe(Effect.provide(DiscordTransport.layer(transport)), Effect.provide(DiscordGlobalLimit.layer));
  }));

it.effect("DiscordTransport fails with typed DiscordRequestTimeoutError and caps timeouts to the deadline", () =>
  Effect.gen(function* () {
    const seenSignals: Array<AbortSignal | null | undefined> = [];

    const hanging: typeof fetch = async (_url, init) => {
      seenSignals.push(init?.signal);

      return await new Promise<Response>(() => {});
    };

    yield* Effect.gen(function* () {
      const discord = yield* DiscordTransport;

      const defaultFiber = yield* discord.fetch("https://discord.test/default-timeout", { method: "GET" }).pipe(Effect.forkChild);
      yield* waitForSleep(10_000);
      yield* TestClock.adjust("10 seconds");
      const defaultExit = yield* Fiber.await(defaultFiber);

      assert.ok(Exit.isFailure(defaultExit));
      const defaultError = Cause.findErrorOption(defaultExit.cause);
      assert.ok(Option.isSome(defaultError));
      assert.ok(defaultError.value instanceof DiscordRequestTimeoutError);
      assert.equal(defaultError.value.timeoutMs, 10_000);
      assert.equal(defaultError.value.cause.name, "TimeoutError");
      assert.equal(seenSignals[0]?.aborted, true);
      assert.equal(seenSignals[0]?.reason?.name, "TimeoutError");

      const deadlineFiber = yield* discord.fetch("https://discord.test/deadline-timeout", { method: "GET" }, { deadline: 12_500 }).pipe(Effect.forkChild);
      yield* waitForSleep(12_500);
      yield* TestClock.adjust("2500 millis");
      const deadlineExit = yield* Fiber.await(deadlineFiber);

      assert.ok(Exit.isFailure(deadlineExit));
      const deadlineError = Cause.findErrorOption(deadlineExit.cause);
      assert.ok(Option.isSome(deadlineError));
      assert.ok(deadlineError.value instanceof DiscordRequestTimeoutError);
      assert.equal(deadlineError.value.timeoutMs, 2_500);
      assert.equal(seenSignals[1]?.aborted, true);
      assert.equal(seenSignals[1]?.reason?.name, "TimeoutError");
    }).pipe(Effect.provide(DiscordTransport.layer(hanging)), Effect.provide(DiscordGlobalLimit.layer));
  }));

it.effect("DiscordTransport fails with typed DiscordRetryBudgetError when the deadline has passed", () =>
  Effect.gen(function* () {
    let calls = 0;

    const transport: typeof fetch = async () => {
      calls += 1;

      return Response.json({ ok: true });
    };

    const exit = yield* Effect.gen(function* () {
      const discord = yield* DiscordTransport;
      yield* TestClock.setTime(5_000);

      return yield* Effect.exit(discord.fetch("https://discord.test/expired", { method: "GET" }, { deadline: 5_000 }));
    }).pipe(Effect.provide(DiscordTransport.layer(transport)), Effect.provide(DiscordGlobalLimit.layer));

    assert.ok(Exit.isFailure(exit));
    const error = Cause.findErrorOption(exit.cause);
    assert.ok(Option.isSome(error));
    assert.ok(error.value instanceof DiscordRetryBudgetError);
    assert.equal(error.value.deadline, 5_000);
    assert.equal(error.value.now, 5_000);
    assert.equal(calls, 0);
  }));

it.live("DiscordTransport wraps fetch rejections in DiscordTransportError and discordFetchWithRetry preserves error identity", () =>
  Effect.gen(function* () {
    const networkFailure = new TypeError("socket hang up");

    const transport: typeof fetch = async () => {
      throw networkFailure;
    };

    const exit = yield* Effect.gen(function* () {
      const discord = yield* DiscordTransport;

      return yield* Effect.exit(discord.fetch("https://discord.test/fail", { method: "GET" }));
    }).pipe(Effect.provide(DiscordTransport.layer(transport)), Effect.provide(DiscordGlobalLimit.layer));

    assert.ok(Exit.isFailure(exit));
    const error = Cause.findErrorOption(exit.cause);
    assert.ok(Option.isSome(error));
    assert.ok(error.value instanceof DiscordTransportError);
    assert.equal(error.value.cause, networkFailure);

    const failed = yield* Effect.flip(discordFetchWithRetry(withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "https://discord.test/fail-promise", { method: "GET" }));

    assert.equal(failed, networkFailure);
  }));

it.effect("DiscordTransport fiber interruption aborts in-flight requests and cancels retry waits without later sends", () =>
  Effect.gen(function* () {
    let inFlightSignal: AbortSignal | null | undefined;
    let retryCalls = 0;

    const hanging: typeof fetch = async (_url, init) => {
      inFlightSignal = init?.signal;

      return await new Promise<Response>(() => {});
    };

    const retryTransport: typeof fetch = async () => {
      retryCalls += 1;

      return Response.json({ retry_after: 5 }, { status: 429 });
    };

    yield* Effect.gen(function* () {
      const discord = yield* DiscordTransport;
      const fiber = yield* discord.fetch("https://discord.test/interrupt-flight", { method: "GET" }).pipe(Effect.forkChild);

      yield* waitForSleep(10_000);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      assert.ok(Exit.isFailure(exit));
      assert.equal(Cause.hasInterrupts(exit.cause), true);
      assert.equal(inFlightSignal?.aborted, true);
    }).pipe(Effect.provide(DiscordTransport.layer(hanging)), Effect.provide(DiscordGlobalLimit.layer));

    yield* Effect.gen(function* () {
      const discord = yield* DiscordTransport;
      const fiber = yield* discord.fetch("https://discord.test/interrupt-wait", { method: "GET" }).pipe(Effect.forkChild);

      yield* waitForSleep(5_000);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      assert.ok(Exit.isFailure(exit));
      assert.equal(Cause.hasInterrupts(exit.cause), true);

      yield* TestClock.adjust("10 seconds");
      assert.equal(retryCalls, 1);
    }).pipe(Effect.provide(DiscordTransport.layer(retryTransport)), Effect.provide(DiscordGlobalLimit.layer), Effect.provide(TestClock.layer()));
  }));

it.effect("DiscordTransport fails with typed DiscordRequestAbortedError on abort during retry wait and never sends again", () =>
  Effect.gen(function* () {
    let calls = 0;
    const controller = new AbortController();
    const reason = new DOMException("Stop retry", "AbortError");

    const transport: typeof fetch = async () => {
      calls += 1;

      return Response.json({ retry_after: 5 }, { status: 429 });
    };

    yield* Effect.gen(function* () {
      const discord = yield* DiscordTransport;
      const fiber = yield* discord.fetch("https://discord.test/abort-retry-effect", { method: "GET", signal: controller.signal }).pipe(Effect.forkChild);

      yield* waitForSleep(5_000);
      controller.abort(reason);
      const exit = yield* Fiber.await(fiber);

      assert.ok(Exit.isFailure(exit));
      const error = Cause.findErrorOption(exit.cause);
      assert.ok(Option.isSome(error));
      assert.ok(error.value instanceof DiscordRequestAbortedError);
      assert.equal(error.value.cause, reason);

      yield* TestClock.adjust("10 seconds");
      assert.equal(calls, 1);
    }).pipe(Effect.provide(DiscordTransport.layer(transport)), Effect.provide(DiscordGlobalLimit.layer));
  }));

it.live("a 429 body that times out while a retry is possible fails with DiscordRequestTimeoutError and sends nothing more", () =>
  Effect.gen(function* () {
    let calls = 0;

    const transport: typeof fetch = async () => {
      calls += 1;

      if (calls > 1) return Response.json({ ok: true });

      return new Response(new ReadableStream({
        start(controller) {
          setTimeout(() => controller.error(new DOMException("The operation was aborted due to timeout", "TimeoutError")), 5);
        },
      }), { status: 429, headers: { "retry-after": "0" } });
    };

    const exit = yield* Effect.exit(Effect.gen(function* () {
      const discord = yield* DiscordTransport;

      return yield* discord.fetch("https://discord.test/stalled-limit", { method: "GET" });
    }).pipe(Effect.provide(DiscordTransport.layer(transport)), Effect.provide(DiscordGlobalLimit.layer)));

    assert.ok(Exit.isFailure(exit));
    const error = Cause.findErrorOption(exit.cause);
    assert.ok(Option.isSome(error));
    assert.ok(error.value instanceof DiscordRequestTimeoutError, `got ${error.value._tag}`);
    assert.equal(error.value.timeoutMs, 10_000);
    assert.equal(error.value.cause.name, "TimeoutError");
    assert.equal(calls, 1, "a stalled body is not retried");
  }));

it.effect("a waiting request honors an extension of the global limit beyond its deadline", () =>
  Effect.gen(function* () {
    const globalLimitUntil = Ref.makeUnsafe(1_000);
    let sends = 0;

    const transport: typeof fetch = async () => {
      sends++;

      return new Response(null);
    };

    yield* Effect.gen(function* () {
      const discord = yield* DiscordTransport;
      const pending = yield* Effect.forkChild(discord.fetch("waiting", {}, { deadline: 2_000 }));
      yield* waitForSleep(1_000);
      yield* Ref.set(globalLimitUntil, 3_000);
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.await(pending);
      assert.equal(sends, 0);
      assert.ok(Exit.isFailure(result));
      const failure = Cause.findErrorOption(result.cause);
      assert.ok(Option.isSome(failure));
      assert.ok(failure.value instanceof DiscordGlobalRateLimitError);
      assert.equal(failure.value.retryAfterMs, 2_000);
    }).pipe(Effect.provide(DiscordTransport.layer(transport)), Effect.provide(Layer.succeed(DiscordGlobalLimit, globalLimitUntil)));
  }));

it.effect("DiscordGlobalLimit.layer shares global waits across concurrent fibers in exact order", () =>
  Effect.gen(function* () {
    const order: string[] = [];
    let sends = 0;

    const transport: typeof fetch = async url => {
      sends += 1;
      order.push(String(url));

      return sends === 1 ? Response.json({ retry_after: 2, global: true }, { status: 429 }) : Response.json({ ok: true });
    };

    const result = yield* Effect.gen(function* () {
      const discord = yield* DiscordTransport;
      const first = yield* Effect.forkChild(discord.fetch("https://discord.test/1", {}));
      yield* waitForSleep(2_000);
      const second = yield* Effect.forkChild(discord.fetch("https://discord.test/2", {}));
      yield* TestClock.testClockWith(clock => Effect.gen(function* () {
        while (clock.stateUnsafe().sleeps.filter(([at]) => at === 2_000).length < 2) {
          yield* Effect.promise(() => new Promise<void>(resolve => setImmediate(resolve)));
        }
      }));
      yield* TestClock.adjust("2 seconds");

      return yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
    }).pipe(Effect.provide(DiscordTransport.layer(transport)));

    assert.deepEqual(result.map(response => response.status), [200, 200]);
    assert.equal(sends, 3);
    assert.deepEqual(order, ["https://discord.test/1", "https://discord.test/1", "https://discord.test/2"]);
  }).pipe(Effect.provide(DiscordGlobalLimit.layer)));

it.live("discordFetchWithRetry fails with the timeout cause when the caller deadline is short", () =>
  Effect.gen(function* () {
    const hanging: typeof fetch = async () => await new Promise<Response>(() => {});

    const timedOut = yield* Effect.flip(discordFetchWithRetry(withDiscordGlobalLimit(hanging, createDiscordGlobalLimit()), "https://discord.test/short-deadline", { method: "GET" }, { deadline: Date.now() + 25 }));

    assert.ok(timedOut instanceof DOMException && timedOut.name === "TimeoutError");
  }));

it.live("discordFetchWithRetry fails with the retry budget error when the deadline has passed", () =>
  Effect.gen(function* () {
    let calls = 0;

    const transport: typeof fetch = async () => {
      calls += 1;

      return new Response("ok");
    };

    const expired = yield* Effect.flip(discordFetchWithRetry(withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "https://discord.test/expired-promise", { method: "GET" }, { deadline: Date.now() - 1 }));

    assert.ok(expired instanceof Error);
    assert.match(expired.message, /Discord request exceeded the retry budget/u);
    assert.equal(calls, 0);
  }));

it.effect("DiscordTransport tracks global limits and retry budgets on monotonic time independent of wall clock jumps", () =>
  Effect.gen(function* () {
    const baseClock = yield* Clock.Clock;
    let wallOffsetMs = 1_700_000_000_000;

    const splitClock: Clock.Clock = {
      ...baseClock,
      currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + wallOffsetMs,
      currentTimeMillis: Effect.map(baseClock.currentTimeMillis, ms => ms + wallOffsetMs),
    };

    let calls = 0;

    const transport: typeof fetch = async () => {
      calls += 1;

      if (calls === 1) {
        return new Response("limited", {
          status: 429,
          headers: { "retry-after": "60", "x-ratelimit-global": "true" },
        });
      }

      return Response.json({ ok: true });
    };

    yield* Effect.gen(function* () {
      const discord = yield* DiscordTransport;
      const first = yield* discord.fetch("https://discord.test/wall-jump-1", { method: "GET" });
      assert.equal(first.status, 429);

      wallOffsetMs += 120_000;
      yield* TestClock.adjust("10 seconds");

      const blocked = yield* Effect.exit(discord.fetch("https://discord.test/wall-jump-2", { method: "GET" }));
      assert.ok(Exit.isFailure(blocked));
      const limitError = Cause.findErrorOption(blocked.cause);
      assert.ok(Option.isSome(limitError));
      assert.ok(limitError.value instanceof DiscordGlobalRateLimitError);
      assert.equal(limitError.value.retryAfterMs, 50_000);
      assert.equal(calls, 1);

      wallOffsetMs -= 240_000;
      yield* TestClock.adjust("50 seconds");

      const recovered = yield* discord.fetch("https://discord.test/wall-jump-3", { method: "GET" });
      assert.equal(recovered.status, 200);
      assert.equal(calls, 2);

      const originalWall = yield* Clock.currentTimeMillis;

      const expired = yield* Effect.exit(
        discord.fetch("https://discord.test/wall-jump-budget", { method: "GET" }, { deadline: originalWall - 500 }),
      );

      assert.ok(Exit.isFailure(expired));
      const budgetError = Cause.findErrorOption(expired.cause);
      assert.ok(Option.isSome(budgetError));
      assert.ok(budgetError.value instanceof DiscordRetryBudgetError);
      assert.equal(budgetError.value.deadline, originalWall - 500);
      assert.equal(budgetError.value.now, originalWall);
    }).pipe(
      Effect.provide(DiscordTransport.layer(transport)),
      Effect.provide(DiscordGlobalLimit.layer),
      Effect.provideService(Clock.Clock, splitClock),
    );
  }));
