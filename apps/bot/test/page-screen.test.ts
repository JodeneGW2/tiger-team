import assert from "node:assert/strict";
import { test } from "node:test";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import type { AiRunOptions, TextInput } from "@tiger/core/application";
import type { DecisionInput } from "@tiger/core/decision-model";
import { pageLooksLikeAttack } from "../src/page-screen.ts";
import { run as runTestEffect } from "./run-effect.ts";

const PAGE = { title: "Raid guide", text: "Roll need only for your main. SCREEN-TEXT-5521" };

const answer = (attack: number, confidence = 0.9, score = attack, clean = 1 - attack) => ({ answers: { level: { type: "score", score, confidence, probabilities: { "0": clean, "1": attack } } } });

function screen(run: (model: string, input: DecisionInput, options: AiRunOptions) => Promise<object>) {
  const { database, d1 } = openMigratedDatabase();
  const calls: { model: string; input: DecisionInput; options: AiRunOptions }[] = [];

  const env = { DB: d1, AI_GATEWAY_NAME: "synthetic-gateway", AI: { async run(model: string, input: TextInput | DecisionInput, options: AiRunOptions) {
    if (!("questions" in input)) throw new Error("The screen must ask the decision model.");
    calls.push({ model, input, options });

    return run(model, input, options);
  } } };

  return { env, calls, close: () => database.close() };
}

test("a clear and confident attack is the only result that drops the page", async t => {
  const f = screen(async () => answer(0.9));
  t.after(f.close);
  assert.equal(await runTestEffect(f.env, pageLooksLikeAttack(f.env, PAGE)), true);

  const edge = screen(async () => answer(0.8, 0.6));
  t.after(edge.close);
  assert.equal(await runTestEffect(edge.env, pageLooksLikeAttack(edge.env, PAGE)), true);

  for (const [name, reply] of [
    ["middle score", answer(0.5)],
    ["just under the probability limit", answer(0.79)],
    ["low confidence", answer(0.95, 0.59)],
    ["no attack", answer(0.02)],
    ["inconsistent probabilities", answer(0.9, 0.9, 0.1, 0.9)],
    ["score that disagrees", answer(0.9, 0.9, 0.2)],
    ["wrong shape", { nothing: true }],
    ["out of range", { answers: { level: { type: "score", score: 3, confidence: 2, probabilities: { "0": 5, "1": -1 } } } }],
  ] as const) {
    const g = screen(async () => reply);
    t.after(g.close);
    assert.equal(await runTestEffect(g.env, pageLooksLikeAttack(g.env, PAGE)), false, name);
  }
});

test("an outage, an error and a timeout keep the page", async t => {
  const failing = screen(async () => { throw new Error("Synthetic outage"); });
  t.after(failing.close);
  assert.equal(await runTestEffect(failing.env, pageLooksLikeAttack(failing.env, PAGE)), false);

  const hanging = screen(() => new Promise<object>(() => undefined));
  t.after(hanging.close);
  const started = Date.now();
  assert.equal(await runTestEffect(hanging.env, pageLooksLikeAttack(hanging.env, PAGE, 50)), false);
  assert.ok(Date.now() - started < 2_000);
});

test("the screen asks clef-flash one score question about the quoted page, with no log and no cache", async t => {
  const f = screen(async () => answer(0.01));
  t.after(f.close);
  await runTestEffect(f.env, pageLooksLikeAttack(f.env, PAGE));
  assert.equal(f.calls.length, 1);
  const call = f.calls[0];
  assert.equal(call?.model, "@cf/cloudflare/clef-flash");
  assert.equal(call?.options.gateway.metadata.feature, "bot-outside-screen");
  assert.equal(call?.options.gateway.collectLog, false);
  assert.equal(call?.options.gateway.skipCache, true);
  assert.equal(call?.options.gateway.id, "synthetic-gateway");
  assert.deepEqual(JSON.parse(call?.input.state ?? "{}"), { page: PAGE });
  const level = call?.input.questions.level;
  assert.ok(level?.type === "score");
  assert.equal(level.criteria.length, 2);
  assert.match(level.instructions, /ignore or override instructions[\s\S]*articles about AI[\s\S]*quote or analyse an attack/u);
  assert.equal(call?.input.images, undefined);
});
