import { checkSkillRouting, skillCases } from "../corpus/skill-routing.ts";
import { sweepRoutes, calibrateRoutes, heldOutCases } from "../corpus/route-calibration.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { routingCases } from "../corpus/routing.ts";
import { ROUTE_MIN_CHARS } from "../src/agent-route.ts";

test("the routing benchmark covers historical questions and matched raid requests without sending any text", () => {
  const cases = routingCases();
  const ids = new Set(cases.map(item => item.id));

  assert.equal(ids.size, cases.length);
  assert.ok(cases.filter(item => /^h\d+$/u.test(item.id)).length >= 130);

  for (const topic of ["participation", "history", "availability"]) {
    assert.equal(cases.find(item => item.id === topic + "-lookup")?.expect, "default");
    assert.equal(cases.find(item => item.id === topic + "-reasoning")?.expect, "opus");
  }

  for (const item of cases) {
    if (item.expect === "opus") assert.ok(item.text.length >= ROUTE_MIN_CHARS, item.id);

    if (item.id.endsWith("-lookup")) assert.ok(ids.has(item.id.replace("-lookup", "-reasoning")));
  }
});

test("the synthetic Jev comparison changes only the guide options and keeps failures separate from abstentions", async () => {
  const runs: string[][][] = [];

  for (const mode of ["baseline", "normal", "reverse", "without-context"] as const) {
    const options = new Map<string, string[]>();
    const seen: string[] = [];

    const rows = await checkSkillRouting({ async run(_model, input) {
      const skill = "questions" in input ? input.questions["skill"] : undefined;

      if ("questions" in input) seen.push(input.state);

      if ("questions" in input) options.set(input.state, skill?.type === "choice" ? Object.keys(skill.criteria) : []);
      throw new Error("offline");
    } }, "offline", mode);

    assert.equal(rows.length, skillCases.length);
    assert.ok(rows.every(row => row.reason === "judge_failed" || row.reason === "too_short"));
    assert.ok(seen.every(state => !state.includes('"expected":')));
    assert.equal(seen.some(state => state.includes('"previous":')), mode === "normal" || mode === "reverse");
    runs.push(skillCases.map(item => options.get(seen.find(state => state.includes(JSON.stringify(item.text))) ?? "") ?? []));
  }

  for (const [index, item] of skillCases.entries()) {
    const names = runs[1]?.[index] ?? [];

    assert.deepEqual(runs[0]?.[index], []);
    assert.deepEqual(runs[2]?.[index], [...names].reverse());

    if (item.text.trim().length >= ROUTE_MIN_CHARS) assert.deepEqual(runs[3]?.[index], names);

    if (item.expected) assert.ok(names.includes(item.expected));

    if (!item.officer) assert.ok(names.every(name => !name.startsWith("officer-")));
  }
});

test("a threshold sweep separates missed hard requests, extra upgrades, failures and short messages", () => {

  const scores = sweepRoutes([
    { id: "h001", expect: "opus", decision: { reason: "not_sure", complex: 0.69 } },
    { id: "h002", expect: "default", decision: { reason: "analysis", complex: 0.70 } },
    { id: "h003", expect: "default", decision: { reason: "judge_failed", complex: null } },
    { id: "h004", expect: "default", decision: { reason: "too_short", complex: null } },
    { id: "hold-01", expect: "opus", decision: { reason: "planning", complex: 0.1, reasoning: { source: "plan", reason: "planning", probability: 0.85 } } },
    { id: "roster-lookup", expect: "default", decision: { reason: "simple", complex: 0.01 } },
  ]);

  assert.deepEqual(scores.find(row => row.sample === "historical" && row.threshold === 0.7), {
    sample: "historical", threshold: 0.7, skipped: 1, failed: 1, simple: 1, complex: 1, unnecessary: 1, missed: 1,
  });
  assert.equal(scores.find(row => row.threshold === 0.65)?.missed, 0);
  assert.equal(scores.find(row => row.threshold === 0.75)?.unnecessary, 0);
  assert.equal(scores.find(row => row.sample === "pairs")?.simple, 1);
  assert.equal(scores.find(row => row.sample === "holdout" && row.threshold === 0.8)?.missed, 0);
});

test("the calibration uses the role of each fixture and never sends the expected route", async () => {
  const roles = new Set<boolean>();
  const states: string[] = [];
  const pairs = routingCases().filter(item => item.officer !== undefined);
  let checked = 0;

  const summary = await calibrateRoutes({ async run(_model, input) {
    if ("questions" in input) {
      const skills = input.questions["skill"];
      roles.add(skills?.type === "choice" && Object.hasOwn(skills.criteria, "officer-raid-nights"));
      states.push(input.state);
      const pair = pairs.find(item => input.state.includes(JSON.stringify(item.text)));

      if (pair && skills?.type === "choice") {
        assert.equal(Object.hasOwn(skills.criteria, "officer-raid-nights"), pair.officer);
        checked++;
      }
    }

    throw new Error("offline");
  } }, "offline", true);

  assert.equal(roles.size, 2);
  assert.equal(checked, 26);
  assert.ok(states.every(state => !state.includes('"expect":')));
  assert.equal(summary.filter(row => row.threshold === 0.7).reduce((sum, row) => sum + row.failed, 0), states.length);
});

test("the independent questions are unique and balanced and do not repeat development requests", () => {
  const cases = heldOutCases();
  const development = new Set(routingCases().map(item => item.text));

  assert.equal(cases.length, 40);
  assert.equal(new Set(cases.map(item => item.id)).size, 40);
  assert.equal(new Set(cases.map(item => item.text)).size, 40);
  assert.equal(cases.filter(item => item.expect === "opus").length, 20);
  assert.ok(cases.every(item => !development.has(item.text)));
});
