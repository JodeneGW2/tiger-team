import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { FALLBACK_TEXT_MODEL, PRIMARY_TEXT_CALLS_PER_MINUTE, PRIMARY_TEXT_MODEL } from "@tiger/core/text-model";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { runTextModelWithUsage } from "../../src/domain/ai-budget.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { run } from "../run-effect.ts";

const options = { gateway: { id: "default", skipCache: true, collectLog: false, metadata: { feature: "test" } } };

test("the shared primary model budget counts concurrent model rounds in D1 and falls back after fifty calls", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const models: string[] = [];

  const ai = {
    async run(model: string) {
      models.push(model);

      return { response: "ready" };
    },
  };

  await Promise.all(Array.from(
    { length: PRIMARY_TEXT_CALLS_PER_MINUTE + 5 },
    () => run(d1, runTextModelWithUsage(ai, PRIMARY_TEXT_MODEL, { messages: [] }, options).pipe(Effect.mapError(cause => new D1Failed({ operation: "test", cause })))),
  ));
  assert.equal(models.filter(model => model === PRIMARY_TEXT_MODEL).length, PRIMARY_TEXT_CALLS_PER_MINUTE);
  assert.equal(models.filter(model => model === FALLBACK_TEXT_MODEL).length, 5);
});

test("a failed primary call keeps its gateway reservation in D1", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  await run(d1, runTextModelWithUsage({
    async run(model) {
      if (model === PRIMARY_TEXT_MODEL) throw new Error("HTTP 500");

      return { response: "ready" };
    },
  }, PRIMARY_TEXT_MODEL, { messages: [] }, options).pipe(Effect.mapError(cause => new D1Failed({ operation: "test", cause }))));

  assert.equal((await d1.prepare("SELECT id FROM ai_glm_calls").all()).results.length, 1);
});
