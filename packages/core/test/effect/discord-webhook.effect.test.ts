import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "../../src/discord/client.ts";
import { originalResponseUrl, patchOriginalResponse } from "../../src/discord/webhook.ts";

const patchWith = (transport: ReturnType<typeof withDiscordGlobalLimit>) => patchOriginalResponse({ applicationId: "1234567890", token: "token-for-test", payload: { content: "Working on it" }, transport, deadline: 25_000 });

const patchAfterRetries = (transport: ReturnType<typeof withDiscordGlobalLimit>) => Effect.gen(function* () {
  const fiber = yield* patchWith(transport).pipe(Effect.forkChild);

  yield* TestClock.adjust("2 seconds");

  return yield* Fiber.join(fiber);
});

it.effect("patches the original response through the shared transport", () => Effect.gen(function* () {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const response = new Response(null, { status: 204 });

  const transport = withDiscordGlobalLimit(async (url, init) => {
    seen.push({ url: String(url), init });

    return response;
  }, createDiscordGlobalLimit());

  const returned = yield* patchOriginalResponse({ applicationId: "1234567890", token: "token-for-test", payload: { content: "Working on it" }, transport });

  assert.equal(returned, response);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.url, originalResponseUrl("1234567890", "token-for-test"));
  assert.equal(seen[0]?.init?.method, "PATCH");
  assert.deepEqual(seen[0]?.init?.headers, { "content-type": "application/json" });
  assert.equal(seen[0]?.init?.body, JSON.stringify({ content: "Working on it" }));
}));

it.effect("fails without the token-bearing URL when the transport fails", () => Effect.gen(function* () {
  const failures: Error[] = [];

  const transport = withDiscordGlobalLimit(async url => {
    const failure = new Error(`request failed: ${String(url)}`);
    failures.push(failure);
    throw failure;
  }, createDiscordGlobalLimit());

  const exit = yield* Effect.exit(patchAfterRetries(transport));

  assert.ok(Exit.isFailure(exit));

  if (Exit.isFailure(exit)) {
    const error = Cause.findErrorOption(exit.cause);
    assert.equal(Option.isSome(error), true);

    if (Option.isSome(error)) {
      assert.ok(error.value instanceof Error);
      assert.equal(error.value, failures.at(-1));
    }
  }

  assert.doesNotMatch(JSON.stringify(exit), /token-for-test/u);
}));

it.effect("retries the deferred reply PATCH after a 503 and returns the later success", () => Effect.gen(function* () {
  let calls = 0;

  const transport = withDiscordGlobalLimit(async () => {
    calls += 1;

    return new Response(null, { status: calls === 1 ? 503 : 204 });
  }, createDiscordGlobalLimit());

  const returned = yield* patchAfterRetries(transport);

  assert.equal(returned.status, 204);
  assert.equal(calls, 2);
}));

it.effect("retries the deferred reply PATCH after a network error and returns the later success", () => Effect.gen(function* () {
  let calls = 0;

  const transport = withDiscordGlobalLimit(async () => {
    calls += 1;

    if (calls === 1) throw new Error("network down");

    return new Response(null, { status: 204 });
  }, createDiscordGlobalLimit());

  const returned = yield* patchAfterRetries(transport);

  assert.equal(returned.status, 204);
  assert.equal(calls, 2);
}));

it.effect("stops the deferred reply PATCH after three attempts and returns the last 503", () => Effect.gen(function* () {
  let calls = 0;

  const transport = withDiscordGlobalLimit(async () => {
    calls += 1;

    return new Response(null, { status: 503 });
  }, createDiscordGlobalLimit());

  const returned = yield* patchAfterRetries(transport);

  assert.equal(returned.status, 503);
  assert.equal(calls, 3);
}));
