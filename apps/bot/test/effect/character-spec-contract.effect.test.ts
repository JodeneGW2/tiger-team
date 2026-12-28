import assert from "node:assert/strict";
import { it, vi } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { InvalidInput, RequestTime, runEffect } from "../../src/capabilities/contract.ts";
import {
  SET_MY_CHARACTER_SPEC_INVALID_MESSAGE,
  SetMyCharacterSpecAccess,
  setMyCharacterSpec,
} from "../../src/capabilities/specs.ts";

const NOW = "2026-12-16T18:00:00.000Z";

const OWNER = "410000000000000001";

const OTHER = "410000000000000002";

it.effect("setMyCharacterSpec runEffect rejects invalid input, calls handler once on valid input, and preserves LeaseLost", () =>
  Effect.gen(function* () {
    const unusedServices = Context.make(RequestTime, { now: NOW }).pipe(
      Context.add(SetMyCharacterSpecAccess, { authorize: () => assert.fail("authorize must not run on invalid input") }),
    );

    for (const bad of [
      null,
      "text",
      {},
      { characterId: 0, spec: "arms", readToken: "tok" },
      { characterId: 1_000_000_000_000, spec: "arms", readToken: "tok" },
      { characterId: 1.5, spec: "arms", readToken: "tok" },
      { characterId: 1, spec: "", readToken: "tok" },
      { characterId: 1, spec: "x".repeat(41), readToken: "tok" },
      { characterId: 1, spec: "arms", readToken: "x".repeat(101) },
      { characterId: 1, spec: "arms", role: "caster", readToken: "tok" },
      { characterId: 1, spec: "arms" },
      { characterId: 1, spec: "arms", readToken: "tok", memberId: OTHER },
      { characterId: 1, spec: "arms", readToken: "tok", expectedVersion: "0123456789" },
    ] as const) {
      const fromEffect = yield* Effect.result(runEffect(setMyCharacterSpec, bad, unusedServices));
      assert.ok(Result.isFailure(fromEffect) && fromEffect.failure instanceof InvalidInput);
      assert.equal(fromEffect.failure.message, SET_MY_CHARACTER_SPEC_INVALID_MESSAGE);
      assert.equal(fromEffect.failure.cause, undefined);
    }

    const spy = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(setMyCharacterSpec, "handler")),
      handle => Effect.sync(() => handle.mockRestore()),
    );

    const stubServices = Context.make(RequestTime, { now: NOW }).pipe(
      Context.add(SetMyCharacterSpecAccess, {
        authorize: req => {
          assert.deepEqual(req, { characterId: 1, readToken: "tok" });

          return Effect.succeed({
            memberId: OWNER,
            save: input => {
              assert.deepEqual(input, { characterId: 1, spec: "arms", role: undefined, now: NOW });

              return Effect.succeed({ outcome: "unchanged" as const });
            },
          });
        },
      }),
    );

    const directEffect = yield* runEffect(setMyCharacterSpec, { characterId: 1, spec: "arms", readToken: "tok" }, stubServices);
    assert.equal(directEffect.outcome, "unchanged");
    assert.equal(spy.mock.calls.length, 1, "direct runEffect");

    const leaseErr = new LeaseLost("run closed");

    const exit = yield* Effect.exit(runEffect(setMyCharacterSpec, { characterId: 1, spec: "arms", readToken: "tok" }, Context.make(RequestTime, { now: NOW }).pipe(
      Context.add(SetMyCharacterSpecAccess, { authorize: () => Effect.die(leaseErr) }),
    )));

    assert.equal(Exit.isFailure(exit) && Cause.squash(exit.cause) === leaseErr, true);
  }));
