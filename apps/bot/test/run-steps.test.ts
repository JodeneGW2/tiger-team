import assert from "node:assert/strict";
import { test } from "node:test";
import { runStep, timeLeft } from "./run-steps.ts";

test("an expired budget starts no step body and marks nothing passed", async () => {
  const passed = new Set<string>();
  let bodyCalls = 0;

  await assert.rejects(runStep(passed, Date.now() - 1, "late", [], async () => {
    bodyCalls += 1;
  }), /used its time budget before "late"/u);
  assert.equal(bodyCalls, 0);
  assert.equal(passed.has("late"), false);
  assert.throws(() => timeLeft(Date.now(), "ready"), /before "ready"/u);
});

test("a body that runs past a short budget times out and cannot mark passed", async () => {
  const passed = new Set<string>();
  let finished = false;

  await assert.rejects(runStep(passed, Date.now() + 20, "slow", [], async () => {
    await new Promise((done) => setTimeout(done, 80));
    finished = true;
  }), /during "slow"/u);
  await new Promise((done) => setTimeout(done, 120));
  assert.equal(finished, true, "the late body ended after the deadline");
  assert.equal(passed.has("slow"), false);
});

test("a body that ends past the deadline before the timer can run is not marked passed", async () => {
  const passed = new Set<string>();
  const deadline = Date.now() + 20;

  await assert.rejects(runStep(passed, deadline, "blocking", [], async () => {
    const until = Date.now() + 50;

    while (Date.now() < until) {
    }
  }), /during "blocking"/u);
  assert.ok(Date.now() > deadline);
  assert.equal(passed.has("blocking"), false);
});

test("a step whose need did not pass fails without starting its body", async () => {
  const passed = new Set<string>();
  let bodyCalls = 0;

  await assert.rejects(runStep(passed, Date.now() + 60_000, "commands", ["seed"], async () => {
    bodyCalls += 1;
  }), /the step "seed" did not pass/u);
  assert.equal(bodyCalls, 0);
});

test("a step in time with its needs passed is marked passed", async () => {
  const passed = new Set(["seed"]);

  await runStep(passed, Date.now() + 60_000, "commands", ["seed"], async () => {});
  assert.equal(passed.has("commands"), true);
});
