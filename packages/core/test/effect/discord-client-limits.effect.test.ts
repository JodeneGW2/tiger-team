import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { rejects } from "./rejects.ts";
import { createDiscordGlobalLimit, DiscordRateLimitError, discordFetchWithRetry, discordHttpError, withDiscordGlobalLimit, type DiscordFetch } from "../../src/discord/client.ts";

const scoped = (transport: typeof fetch): DiscordFetch => withDiscordGlobalLimit(transport, createDiscordGlobalLimit());

it("Discord errors include the numeric code and omit the response body", async () => {
  const error = await discordHttpError(Response.json({ code: 40003, message: "private response text", errors: { detail: "private" } }, { status: 400 }));

  assert.equal(error.code, 40003);
  assert.equal(error.message, "Discord request failed with status 400 (code 40003)");
  assert.equal((await discordHttpError(new Response("private", { status: 502 }))).message, "Discord request failed with status 502");
});

it.live("Discord client calls a plain transport and retries a short rate limit", () => Effect.gen(function* () {
  let calls = 0;

  const transport = async function (this: void): Promise<Response> {
    assert.equal(this, undefined);
    calls += 1;

    return calls === 1
      ? Response.json({ retry_after: 0.001, global: true }, { status: 429 })
      : Response.json({ id: "ok" });
  };

  const result = yield* discordFetchWithRetry(scoped(transport), "https://discord.com/api/v10/test", { method: "GET" });

  assert.equal(result.status, 200);
  assert.equal(calls, 2);
}));

it.live("Discord client uses a timeout, blocks redirects, and bounds long rate limits", () => Effect.gen(function* () {
  const transport: typeof fetch = async (_url, init) => {
    assert.equal(init?.redirect, "manual");
    assert.ok(init?.signal);

    return Response.json({ retry_after: 60 }, { status: 429 });
  };

  const result = yield* discordFetchWithRetry(scoped(transport), "https://discord.com/api/v10/test", { method: "GET" });
  assert.equal(result.status, 429);
}));

it.live("the step owner can receive a short limit without a hidden retry", () => Effect.gen(function* () {
  let calls = 0;

  const response = yield* discordFetchWithRetry(scoped(async () => {
    calls += 1;

    return Response.json({ retry_after: 0.001 }, { status: 429 });
  }), "https://discord.test/write", { method: "PUT" }, { retryRateLimits: false });

  assert.equal(response.status, 429);
  assert.equal(calls, 1);
}));

it.effect("an active global limit keeps its type and remaining wait without sending", () => Effect.gen(function* () {
  let calls = 0;

  const transport: typeof fetch = async () => {
    calls += 1;

    return calls === 1 ? Response.json({ retry_after: 90, global: true }, { status: 429 }) : Response.json({ ok: true });
  };

  const client = scoped(transport);

  assert.equal((yield* discordFetchWithRetry(client, "https://discord.test/first", {})).status, 429);
  yield* TestClock.adjust("30 seconds");
  yield* rejects(discordFetchWithRetry(client, "https://discord.test/second", {}), error => {
    assert.ok(error instanceof DiscordRateLimitError);
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterMs, 60_000);

    return true;
  });
  yield* TestClock.adjust("59500 millis");
  yield* rejects(discordFetchWithRetry(client, "https://discord.test/third", {}, { retryRateLimits: false }), error => {
    assert.ok(error instanceof DiscordRateLimitError);
    assert.equal(error.retryAfterMs, 500);

    return true;
  });
  assert.equal(calls, 1);
  yield* TestClock.adjust("500 millis");
  assert.equal((yield* discordFetchWithRetry(client, "https://discord.test/recover", {})).status, 200);
  assert.equal(calls, 2);
}));

it.live("separate Discord clients do not share a global limit", () => Effect.gen(function* () {
  const first = scoped(async () => Response.json({ retry_after: 90, global: true }, { status: 429 }));
  let calls = 0;

  const second = scoped(async () => {
    calls += 1;

    return Response.json({ ok: true });
  });

  assert.equal((yield* discordFetchWithRetry(first, "https://discord.test/first", {})).status, 429);
  assert.equal((yield* discordFetchWithRetry(second, "https://discord.test/second", {})).status, 200);
  assert.equal(calls, 1);
}));

it.live("an already-aborted caller signal never sends a request", () => Effect.gen(function* () {
  let calls = 0;
  const controller = new AbortController();
  const reason = new DOMException("Caller cancelled before send", "AbortError");
  controller.abort(reason);

  const transport: typeof fetch = async () => {
    calls += 1;

    return Response.json({ ok: true });
  };

  yield* rejects(
    discordFetchWithRetry(scoped(transport), "https://discord.test/aborted", { method: "GET", signal: controller.signal }),
    error => error === reason,
  );
  assert.equal(calls, 0);
}));

it.live("aborting caller signal during an in-flight request propagates to the transport", () => Effect.gen(function* () {
  let calls = 0;
  let seenSignal: AbortSignal | null | undefined;
  const controller = new AbortController();
  const reason = new DOMException("Caller cancelled in flight", "AbortError");

  const transport: typeof fetch = async (_url, init) => {
    calls += 1;
    seenSignal = init?.signal;

    return await new Promise<Response>((resolve, reject) => {
      const safety = setTimeout(() => resolve(Response.json({ ok: true })), 150);

      init?.signal?.addEventListener("abort", () => {
        clearTimeout(safety);
        reject(init.signal?.reason);
      }, { once: true });

      queueMicrotask(() => controller.abort(reason));
    });
  };

  yield* rejects(
    discordFetchWithRetry(scoped(transport), "https://discord.test/in-flight", { method: "GET", signal: controller.signal }),
    error => error === reason,
  );
  assert.equal(calls, 1);
  assert.equal(seenSignal?.aborted, true);
  assert.equal(seenSignal?.reason, reason);
}));

it.live("a shorter caller AbortSignal.timeout aborts the request instead of waiting for the default timeout", () => Effect.gen(function* () {
  let seenSignal: AbortSignal | null | undefined;

  const hanging: typeof fetch = async (_url, init) => {
    seenSignal = init?.signal;

    return await new Promise<Response>(() => {});
  };

  yield* rejects(
    discordFetchWithRetry(scoped(hanging), "https://discord.test/caller-timeout", { method: "GET", signal: AbortSignal.timeout(25) }),
    error => error instanceof DOMException && error.name === "TimeoutError",
  );
  assert.equal(seenSignal?.aborted, true);
  assert.equal(seenSignal?.reason?.name, "TimeoutError");
}));

it.live("aborting caller signal during a 429 retry wait cancels the wait and never retries", () => Effect.gen(function* () {
  let calls = 0;
  const controller = new AbortController();
  const reason = new DOMException("Caller cancelled retry wait", "AbortError");
  let abortTimer: ReturnType<typeof setTimeout> | undefined;

  const transport: typeof fetch = async () => {
    calls += 1;

    if (calls === 1) {
      abortTimer = setTimeout(() => controller.abort(reason), 20);

      return Response.json({ retry_after: 0.25 }, { status: 429 });
    }

    return Response.json({ ok: true });
  };

  yield* rejects(
    discordFetchWithRetry(scoped(transport), "https://discord.test/retry-wait", { method: "GET", signal: controller.signal }),
    error => error === reason,
  ).pipe(Effect.ensuring(Effect.sync(() => {
    if (abortTimer !== undefined) clearTimeout(abortTimer);
  })));

  assert.equal(calls, 1);
}));

it.live("aborting caller signal during a global rate limit wait never sends a request", () => Effect.gen(function* () {
  let calls = 0;
  const controller = new AbortController();
  const reason = new DOMException("Caller cancelled global wait", "AbortError");

  const limit = createDiscordGlobalLimit();

  const seedResponse = yield* discordFetchWithRetry(withDiscordGlobalLimit(async () => {
    calls += 1;

    return Response.json({ retry_after: 0.25, global: true }, { status: 429 });
  }, limit), "https://discord.test/seed-global", { method: "GET" }, { retryRateLimits: false });

  assert.equal(seedResponse.status, 429);
  assert.equal(calls, 1);

  const abortTimer = setTimeout(() => controller.abort(reason), 20);

  yield* rejects(
    discordFetchWithRetry(withDiscordGlobalLimit(async () => {
      calls += 1;

      return Response.json({ ok: true });
    }, limit), "https://discord.test/after-global", { method: "GET", signal: controller.signal }),
    error => error === reason,
  ).pipe(Effect.ensuring(Effect.sync(() => {
    clearTimeout(abortTimer);
  })));

  assert.equal(calls, 1);
}));

it.live("caller abort stops an uncooperative transport and preserves request fields with manual redirects", () => Effect.gen(function* () {
  let seenMethod: string | undefined;
  let seenBody: RequestInit["body"];
  let seenRedirect: RequestRedirect | undefined;
  let seenAuth: string | null = null;
  let seenSignal: AbortSignal | null | undefined;
  const controller = new AbortController();
  const reason = new DOMException("Uncooperative transport cancelled", "AbortError");

  const transport: typeof fetch = async (_url, init) => {
    seenMethod = init?.method;
    seenBody = init?.body;
    seenRedirect = init?.redirect;
    seenAuth = new Headers(init?.headers).get("authorization");
    seenSignal = init?.signal;
    queueMicrotask(() => controller.abort(reason));

    return await new Promise<Response>(() => {});
  };

  yield* rejects(
    discordFetchWithRetry(scoped(transport), "https://discord.test/hang", {
      method: "POST",
      headers: { Authorization: "Bot synthetic-token" },
      body: JSON.stringify({ content: "ping" }),
      redirect: "follow",
      signal: controller.signal,
    }),
    error => error === reason,
  );
  assert.equal(seenMethod, "POST");
  assert.equal(seenBody, JSON.stringify({ content: "ping" }));
  assert.equal(seenRedirect, "manual");
  assert.equal(seenAuth, "Bot synthetic-token");
  assert.equal(seenSignal?.aborted, true);
  assert.equal(seenSignal?.reason, reason);
}));

it.live("a timeout from the Discord fetch function keeps its original cause", () => Effect.gen(function* () {
  const cause = new DOMException("The operation timed out.", "TimeoutError");
  const transport: typeof fetch = async () => { throw cause; };

  yield* rejects(discordFetchWithRetry(scoped(transport), "https://discord.test/early", { method: "GET" }), error => error === cause);
}));

for (const status of [200, 429]) {
  it.live(`Discord keeps the deadline while reading a stalled ${status} body`, () => Effect.gen(function* () {
    const transport: typeof fetch = async (_, init) => {
      const signal = init?.signal;
      assert.ok(signal);

      return new Response(new ReadableStream({
        start(controller) {
          const guard = setTimeout(() => controller.close(), 500);
          signal.addEventListener("abort", () => {
            clearTimeout(guard);
            controller.error(signal.reason);
          }, { once: true });
        },
      }), { status });
    };

    const reply = discordFetchWithRetry(scoped(transport), "https://discord.test/stalled", {}, {
      deadline: Date.now() + 80, retryRateLimits: false,
    });

    yield* rejects(reply.pipe(Effect.flatMap(response => Effect.promise(() => response.text()))), { name: "TimeoutError" });
  }));
}
