import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as Effect from "effect/Effect";
import { runPure } from "./run-effect.ts";
import { withinEffect } from "../src/loop-limits.ts";

test("withinEffect gives the work when it ends in time, the late value after the deadline, and a failure in time stays a failure", async () => {
  assert.equal(await runPure(withinEffect(Effect.succeed("done"), Date.now() + 1_000, () => "late")), "done");
  assert.equal(await runPure(withinEffect(Effect.promise(() => sleep(300).then(() => "done")), Date.now() + 20, () => "late")), "late");
  await assert.rejects(runPure(withinEffect(Effect.fail(new Error("broken")), Date.now() + 1_000, () => "late")), /broken/u);
});

test("a deadline that has passed gives the late value, and the unused work that fails later is not an error", async () => {
  const unused = Effect.promise(() => sleep(30)).pipe(Effect.andThen(Effect.fail(new Error("late failure"))));

  assert.equal(await runPure(withinEffect(unused, Date.now() - 1, () => "late")), "late");
  await sleep(60);
});

test("withinEffect stops the work at the deadline before it gives the late value", async () => {
  const state = { stopped: false };
  const work = Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { state.stopped = true; })));

  assert.equal(await runPure(withinEffect(work, Date.now() + 20, () => "late")), "late");
  assert.equal(state.stopped, true);
});
