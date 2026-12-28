import { withFakeOperation } from "../run-effect.ts";
import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { runEffect } from "../../src/capabilities/contract.ts";
import { WclQuery, chatQuery, type QueryJobs, type Redaction } from "../../src/capabilities/warcraftlogs-query.ts";

const READ_QUERY = "query { reportData { report(code: \"AbCdEfGh12345678\") { title } } }";

const identity: Redaction = { hide: value => value, hasUnknown: () => false };

const unexpectedEffect = <A = never>(): Effect.Effect<A> => Effect.sync(() => assert.fail("The action called a job that its rules had to skip."));

function queryJobs(over: Partial<QueryJobs> = {}): QueryJobs {
  return {
    configured: true,
    reports: () => Effect.succeed({ ok: true, access: null }),
    tokens: text => text,
    reserve: () => Effect.succeed({ kind: "free", save: () => Effect.void, release: () => Effect.void }),
    ask: () => Effect.succeed({ ok: true, data: { reportData: { report: { title: "Night" } }, rateLimitData: { limitPerHour: 1 } }, errors: [] }),
    redaction: identity,
    callId: "call-1",
    ...over,
  };
}

it.effect("interrupting a chatQuery runEffect fiber releases its reserved slot", () =>
  withFakeOperation(Effect.gen(function* () {
    let released = 0;
    let started: () => void = () => undefined;
    const ready = new Promise<void>(resolve => { started = resolve; });

    const interruptJobs = queryJobs({
      reserve: () => Effect.succeed({ kind: "free", save: unexpectedEffect, release: () => Effect.sync(() => { released += 1; }) }),
      ask: () => Effect.sync(() => { started(); }).pipe(Effect.andThen(Effect.never)),
    });

    const fiber = yield* Effect.forkChild(runEffect(chatQuery, { query: READ_QUERY }, Context.make(WclQuery, interruptJobs)));

    yield* Effect.promise(() => ready);
    yield* Fiber.interrupt(fiber);
    assert.equal(released, 1);
  })));
