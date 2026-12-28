import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { InvalidInput, RequestTime, runEffect } from "../../src/capabilities/contract.ts";
import {
  MY_PROFESSIONS_INVALID_MESSAGE,
  MyProfessionsAccess,
  MyProfessionsRequest,
  UPDATE_MY_PROFESSIONS_INVALID_MESSAGE,
  UpdateMyProfessionsAccess,
  UpdateMyProfessionsRequest,
  myProfessions,
  updateMyProfessions,
} from "../../src/capabilities/professions.ts";
import type { PlanView } from "../../src/stores/profession-store.ts";

const NOW = "2026-12-16T18:00:00.000Z";

const OWNER = "410000000000000001";

const sampleView: PlanView = {
  character: {
    id: 1,
    name: "Alder Stone",
    className: "warrior",
    spec: "protection",
    isMain: true,
    hasPlan: true,
  },
  plan: {
    primary: ["blacksmithing"],
    secondary: ["cooking"],
    status: "confirmed",
    flexible: false,
    revision: 2,
    updatedAt: NOW,
  },
};

it.effect("personal profession runEffect calls updateMyProfessions, rejects invalid input, and preserves LeaseLost", () =>
  Effect.gen(function* () {
    const effectWrite = yield* Effect.result(runEffect(
      updateMyProfessions,
      { characterId: 1, revision: 2, secondary: [] },
      Context.make(UpdateMyProfessionsRequest, { source: "discord" }).pipe(
        Context.add(RequestTime, { now: NOW }),
        Context.add(UpdateMyProfessionsAccess, {
          authorize: () => Effect.succeed({
            memberId: OWNER,
            view: () => Effect.succeed(sampleView),
            replay: () => Effect.succeed({ status: "none" as const }),
            save: () => Effect.succeed("updated" as const),
          }),
        }),
      ),
    ));

    assert.ok(Result.isSuccess(effectWrite) && effectWrite.success.outcome === "updated" && effectWrite.success.replayed === false);

    const leaseErr = new LeaseLost("run closed");

    const exit = yield* Effect.exit(runEffect(myProfessions, {}, Context.make(MyProfessionsRequest, { source: "chat" }).pipe(
      Context.add(MyProfessionsAccess, { authorize: () => Effect.die(leaseErr) }),
    )));

    assert.equal(Exit.isFailure(exit) && Cause.squash(exit.cause) === leaseErr, true);

    let readAuthorizeCalls = 0;
    let updateAuthorizeCalls = 0;

    const readServices = Context.make(MyProfessionsRequest, { source: "chat" }).pipe(
      Context.add(MyProfessionsAccess, {
        authorize: () => {
          readAuthorizeCalls += 1;

          return Effect.succeed({
            memberId: OWNER,
            characters: () => Effect.succeed([]),
            view: () => Effect.succeed(null),
          });
        },
      }),
    );

    const updateServices = Context.make(UpdateMyProfessionsRequest, { source: "discord" }).pipe(
      Context.add(RequestTime, { now: NOW }),
      Context.add(UpdateMyProfessionsAccess, {
        authorize: () => {
          updateAuthorizeCalls += 1;

          return Effect.succeed({
            memberId: OWNER,
            view: () => Effect.succeed(null),
            replay: () => Effect.succeed({ status: "none" as const }),
            save: () => Effect.die(new Error("save must not run without a character view")),
          });
        },
      }),
    );

    const invalidReadInputs: readonly Schema.Json[] = [
      { characterId: 0 },
      { characterId: 1_000_000_000_000 },
      { characterId: 1.5 },
      { characterId: "1" },
      { extra: 1 },
      null,
      [],
      JSON.parse('{"__proto__":{"admin":true}}'),
      JSON.parse('{"constructor":{}}'),
      JSON.parse('{"prototype":{}}'),
      Object.assign(Object.create({ extra: 1 }), {}),
      Object.assign(Object.create({ characterId: 1 }), {}),
    ];

    for (const bad of invalidReadInputs) {
      const fromEffect = yield* Effect.result(runEffect(myProfessions, bad, readServices));

      assert.ok(Result.isFailure(fromEffect) && fromEffect.failure instanceof InvalidInput);
      assert.equal(fromEffect.failure.message, MY_PROFESSIONS_INVALID_MESSAGE);
      assert.equal(fromEffect.failure.cause, undefined);
    }

    const invalidUpdateInputs: readonly Schema.Json[] = [
      { characterId: 0, revision: 0 },
      { characterId: 1_000_000_000_000, revision: 0 },
      { characterId: 1, revision: -1 },
      { characterId: 1, revision: 1_000_000_000 },
      { characterId: 1, revision: 0.5 },
      { characterId: 1, revision: 0, primary: [] },
      { characterId: 1, revision: 0, primary: ["alchemy", "mining", "skinning"] },
      { characterId: 1, revision: 0, secondary: ["cooking", "first_aid", "fishing", "extra"] },
      { characterId: 1, revision: 0, status: "other" },
      { characterId: 1, revision: 0, flexible: "yes" },
      { characterId: 1, revision: 0, readToken: "tok" },
      { characterId: 1, revision: 0, extra: 1 },
      null,
      [],
      JSON.parse('{"characterId":1,"revision":0,"__proto__":{"admin":true}}'),
      JSON.parse('{"characterId":1,"revision":0,"constructor":{}}'),
      Object.assign(Object.create({ extra: 1 }), { characterId: 1, revision: 0 }),
      Object.assign(Object.create({ characterId: 1, revision: 0 }), {}),
    ];

    for (const bad of invalidUpdateInputs) {
      const fromEffect = yield* Effect.result(runEffect(updateMyProfessions, bad, updateServices));

      assert.ok(Result.isFailure(fromEffect) && fromEffect.failure instanceof InvalidInput);
      assert.equal(fromEffect.failure.message, UPDATE_MY_PROFESSIONS_INVALID_MESSAGE);
      assert.equal(fromEffect.failure.cause, undefined);
    }

    assert.equal(readAuthorizeCalls, 0);
    assert.equal(updateAuthorizeCalls, 0);
  }));
