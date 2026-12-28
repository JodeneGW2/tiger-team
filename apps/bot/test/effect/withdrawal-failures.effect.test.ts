import assert from "node:assert/strict";
import { it, vi } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { recordWithdrawal } from "../../src/raid-signup-evidence.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { RosterStore } from "../../src/stores/roster-store.ts";

const MARKER = "SECRET_WITHDRAWAL_MARKER_664";

const MEMBER = "400000000000000011";

const NOW = "2026-10-09T18:30:00.000Z";

function withWithdrawalStore(effect: Effect.Effect<void, D1Failed>) {
  return Effect.acquireRelease(
    Effect.sync(() => openMigratedDatabase()),
    ({ database }) => Effect.sync(() => database.close()),
  ).pipe(
    Effect.flatMap(({ d1 }) => Effect.flatMap(RosterStore, store =>
      Effect.exit(Effect.provideService(recordWithdrawal(1, MEMBER, NOW, "raid_card"), RosterStore, {
        ...store,
        recordWithdrawal: () => effect,
      })),
    ).pipe(Effect.provide(RosterStore.layer(d1)))),
  );
}

it.effect("recordWithdrawal handles typed D1Failed with a safe warning and zero leaked markers", () =>
  Effect.scoped(Effect.gen(function* () {
    const warnings: string[] = [];

    yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(console, "warn").mockImplementation((...args: readonly unknown[]) => {
        warnings.push(args.map(String).join(" "));
      })),
      spy => Effect.sync(() => spy.mockRestore()),
    );

    const exit = yield* withWithdrawalStore(
      Effect.fail(new D1Failed({ operation: "roster.recordWithdrawal", cause: new Error(`d1 down ${MARKER} ${MEMBER}`) })),
    );

    assert.ok(Exit.isSuccess(exit));
    assert.deepEqual(warnings, [
      JSON.stringify({
        event: "raid_signup_withdrawal_failed",
        operation: "roster.recordWithdrawal",
        failure: "storage",
      }),
    ]);
    assert.ok(!warnings.join("\n").includes(MARKER));
    assert.ok(!warnings.join("\n").includes(MEMBER));
  })));

it.effect("recordWithdrawal lets an unexpected defect escape", () =>
  Effect.scoped(Effect.gen(function* () {
    const warnings: string[] = [];

    yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(console, "warn").mockImplementation((...args: readonly unknown[]) => {
        warnings.push(args.map(String).join(" "));
      })),
      spy => Effect.sync(() => spy.mockRestore()),
    );

    const defect = new Error("unexpected withdrawal bug");
    const exit = yield* withWithdrawalStore(Effect.die(defect));

    assert.ok(Exit.isFailure(exit));
    assert.deepEqual(Cause.findDefect(exit.cause), Result.succeed(defect));
    assert.deepEqual(warnings, []);
  })));

it.effect("recordWithdrawal lets a LeaseLost defect escape", () =>
  Effect.scoped(Effect.gen(function* () {
    const warnings: string[] = [];

    yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(console, "warn").mockImplementation((...args: readonly unknown[]) => {
        warnings.push(args.map(String).join(" "));
      })),
      spy => Effect.sync(() => spy.mockRestore()),
    );

    const lost = new LeaseLost("lease lost during withdrawal");
    const exit = yield* withWithdrawalStore(Effect.die(lost));

    assert.ok(Exit.isFailure(exit));
    assert.deepEqual(Cause.findDefect(exit.cause), Result.succeed(lost));
    assert.deepEqual(warnings, []);
  })));

it.effect("recordWithdrawal lets interruption escape", () =>
  Effect.scoped(Effect.gen(function* () {
    const warnings: string[] = [];

    yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(console, "warn").mockImplementation((...args: readonly unknown[]) => {
        warnings.push(args.map(String).join(" "));
      })),
      spy => Effect.sync(() => spy.mockRestore()),
    );

    const exit = yield* withWithdrawalStore(Effect.interrupt);

    assert.ok(Exit.isFailure(exit));
    assert.ok(Cause.hasInterruptsOnly(exit.cause));
    assert.deepEqual(warnings, []);
  })));
