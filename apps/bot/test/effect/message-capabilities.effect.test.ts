import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { runEffect } from "../../src/capabilities/contract.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { Polls, createPollAction } from "../../src/capabilities/poll.ts";
import { GifQueue, postGifAction } from "../../src/capabilities/reactions.ts";
import { withFakeOperation } from "../run-effect.ts";

function unexpected(): never {
  return assert.fail("The action called a job before the required check.");
}

const poll = { question: "Which night?", answers: ["Wednesday", "Thursday"] };

function pollContext(over: Partial<Polls["Service"]> = {}): Context.Context<Polls> {
  return Context.make(Polls, {
    canSend: () => Effect.succeed(true),
    leaks: () => [],
    post: unexpected,
    ...over,
  });
}

function gifContext(over: Partial<GifQueue["Service"]> = {}, log: string[] = []): Context.Context<GifQueue> {
  return Context.make(GifQueue, {
    leaks: () => [],
    query: (phrase, wow) => wow && !phrase ? "theme" : phrase ?? null,
    keyFor: callId => `request:${callId}`,
    live: () => Effect.succeed(null),
    available: () => Effect.succeed(true),
    reserve: () => Effect.succeed("reserved"),
    recent: () => Effect.succeed(new Set()),
    pick: () => Effect.succeed(null),
    reportFailure: unexpected,
    cancel: key => Effect.sync(() => {
      log.push(`cancel ${key}`);
    }),
    ...over,
  });
}

it.effect("createPollAction runEffect propagates defects untouched", () =>
  withFakeOperation(Effect.gen(function* () {
    const lease = new LeaseLost("run closed");
    const down = new TypeError("down");

    for (const fault of [down, lease]) {
      const exit = yield* Effect.exit(runEffect(createPollAction, poll, pollContext({ post: () => Effect.die(fault) })));

      assert.ok(Exit.isFailure(exit) && Cause.squash(exit.cause) === fault);
    }
  })));

it.effect("postGifAction runEffect preserves interruption without calling cancel or reportFailure", () =>
  withFakeOperation(Effect.gen(function* () {
    const interrupted = yield* Effect.exit(runEffect(postGifAction, { phrase: "slow clap" }, gifContext({
      pick: () => Effect.interrupt,
      cancel: unexpected,
      reportFailure: unexpected,
    })));

    assert.ok(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause));
  })));

it.effect("postGifAction runEffect propagates direct and wrapped LeaseLost from recent and pick without cancelling or reporting", () =>
  withFakeOperation(Effect.gen(function* () {
    for (const fault of [new LeaseLost("run closed"), new Error("wrapped", { cause: new LeaseLost("wrapped") })]) {
      const recentExit = yield* Effect.exit(runEffect(postGifAction, { phrase: "slow clap" }, gifContext({
        recent: () => Effect.die(fault),
        cancel: unexpected,
        reportFailure: unexpected,
      })));

      assert.ok(Exit.isFailure(recentExit) && Cause.squash(recentExit.cause) === fault);

      const pickExit = yield* Effect.exit(runEffect(postGifAction, { phrase: "slow clap" }, gifContext({
        pick: () => Effect.die(fault),
        cancel: unexpected,
        reportFailure: unexpected,
      })));

      assert.ok(Exit.isFailure(pickExit) && Cause.squash(pickExit.cause) === fault);
    }
  })));

it.effect("postGifAction runEffect keeps an overlapping live search intact while the second call returns no_match", () =>
  withFakeOperation(Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let liveRow: { readonly key: string; readonly link: string | null } | null = null;
    let pickCalls = 0;

    const services = gifContext({
      callId: "c1",
      live: () => Effect.sync(() => liveRow),
      reserve: callId => Effect.sync(() => {
        if (liveRow !== null) return liveRow.link !== null ? "replay" : "searching";
        liveRow = { key: `request:${callId}`, link: null };

        return "reserved";
      }),
      pick: ({ key }) => Effect.gen(function* () {
        pickCalls += 1;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        liveRow = { key, link: "https://example.test/gif" };

        return { provider: "klipy", link: "https://example.test/gif", claimed: true };
      }),
      cancel: unexpected,
      reportFailure: unexpected,
    });

    const first = yield* Effect.forkChild(runEffect(postGifAction, { phrase: "slow clap" }, services));
    yield* Deferred.await(started);

    const second = yield* runEffect(postGifAction, { phrase: "mind blown" }, services);
    assert.deepEqual(second, { status: "no_match" });
    assert.equal(pickCalls, 1);

    yield* Deferred.succeed(release, undefined);
    const firstResult = yield* Fiber.join(first);
    assert.deepEqual(firstResult, { status: "queued" });
    assert.equal(pickCalls, 1);
  })));
