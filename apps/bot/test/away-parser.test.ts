import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { FALLBACK_TEXT_MODEL, messageText, PRIMARY_TEXT_MODEL } from "@tiger/core/text-model";
import { keywordReason, parseAwayText, type AwayParserEnv } from "../src/away-parser.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { run, type WithDb } from "./run-effect.ts";

const fixtures = [
  { words: "this Sunday for work", now: "2026-09-22T18:00:00Z", from: "2026-09-27", to: "2026-09-27", reason: "work" },
  { words: "next week with family", now: "2026-09-22T18:00:00Z", from: "2026-09-28", to: "2026-10-04", reason: "family" },
  { words: "away until the 20th for travel", now: "2026-09-12T18:00:00Z", from: "2026-09-12", to: "2026-09-20", reason: "travel" },
  { words: "Dec 27-29 for work", now: "2026-09-22T18:00:00Z", from: "2026-12-27", to: "2026-12-29", reason: "work" },
  { words: "March 8-9 for family", now: "2026-03-08T07:30:00Z", from: "2026-03-08", to: "2026-03-09", reason: "family" },
] as const;

test("away parser sends only command text and dates through AI Gateway", async () => {
  const { database, d1 } = openMigratedDatabase();
  let index = 0;

  const env: WithDb<AwayParserEnv> = {
    DB: d1, AI_GATEWAY_NAME: "test-gateway", AI_REVIEW_MODEL: "test-model",
    AI: { async run(model, input, options) {
      const item = fixtures[index++];

      assert.ok(item);
      assert.equal(model, "test-model");
      assert.equal(options.gateway.metadata.feature, "away-parse");
      assert.equal(options.gateway.collectLog, false);
      const user = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, guildToday: Schema.String, memberToday: Schema.String, memberTimeZone: Schema.String }))(JSON.parse(messageText(input.messages[1]?.content ?? "{}")));

      const guildToday = item.now.slice(0, 10);
      assert.deepEqual(user, { text: item.words, guildToday, memberTimeZone: "America/Los_Angeles", memberToday: item.words.startsWith("March") ? "2026-03-07" : guildToday });
      assert.equal(input.response_format?.type, "json_schema");

      return { response: { from: item.from, to: item.to, reason_class: "other", ambiguous: false } };
    } },
  };

  for (const [position, item] of fixtures.entries()) {
    assert.deepEqual(await run(env, parseAwayText(env, { text: item.words, actorId: "member", requestId: `fixture-${position}`, memberTimeZone: "America/Los_Angeles", now: item.now })), {
      ok: true, from: item.from, to: item.to, reasonClass: item.reason,
    });
  }

  assert.equal(index, fixtures.length);
  database.close();
});

test("away parser rejects bad dates and stops at the member limit", async () => {
  const { database, d1 } = openMigratedDatabase();
  let calls = 0;

  const env: WithDb<AwayParserEnv> = {
    DB: d1, AI_GATEWAY_NAME: "test-gateway", AI_REVIEW_MODEL: "test-model",
    AI: { async run() { calls += 1;

      return { response: { from: "2026-02-30", to: "2026-03-01", reason_class: "other", ambiguous: false } }; } },
  };

  for (let index = 0; index < 5; index += 1) {
    const result = await run(env, parseAwayText(env, { text: "some date", actorId: "member", requestId: `bad-${index}`, memberTimeZone: "America/Chicago", now: "2026-09-22T18:00:00Z" }));

    assert.equal(result.ok, false);
  }

  const overLimit = await run(env, parseAwayText(env, { text: "some date", actorId: "member", requestId: "bad-6", memberTimeZone: "America/Chicago", now: "2026-09-22T18:00:00Z" }));

  assert.deepEqual(overLimit, { ok: false, note: "The assistant is out of calls for today. Enter the dates yourself." });
  assert.equal(calls, 5);
  database.close();
});

test("reason words decide the away class in code; no word or mixed words leave it to the model", () => {
  assert.equal(keywordReason("this Sunday for work"), "work");
  assert.equal(keywordReason("next week with family"), "family");
  assert.equal(keywordReason("away until the 20th for travel"), "travel");
  assert.equal(keywordReason("on a road trip Friday"), "travel");
  assert.equal(keywordReason("kid's birthday Saturday"), "family");
  assert.equal(keywordReason("out Friday"), null);
  assert.equal(keywordReason("work trip Monday"), null);
});

test("primary model throw falls back with max_tokens 8000", async () => {
  const { database, d1 } = openMigratedDatabase();
  const requests: { readonly model: string; readonly maxTokens: number | undefined }[] = [];

  const env: WithDb<AwayParserEnv> = {
    DB: d1, AI_GATEWAY_NAME: "test-gateway", AI_REVIEW_MODEL: PRIMARY_TEXT_MODEL,
    AI: {
      async run(model, input) {
        requests.push({ model, maxTokens: input.max_tokens });

        if (model === PRIMARY_TEXT_MODEL) throw new Error("upstream 500");

        return { response: { from: "2026-09-27", to: "2026-09-27", reason_class: "work", ambiguous: false } };
      },
    },
  };

  try {
    const result = await run(env, parseAwayText(env, { text: "out Sunday for work", actorId: "member", requestId: "fb-1", memberTimeZone: "America/Chicago", now: "2026-09-22T18:00:00Z" }));

    assert.deepEqual(result, { ok: true, from: "2026-09-27", to: "2026-09-27", reasonClass: "work" });
    assert.deepEqual(requests, [
      { model: PRIMARY_TEXT_MODEL, maxTokens: 128_000 },
      { model: FALLBACK_TEXT_MODEL, maxTokens: 8_000 },
    ]);
  } finally {
    database.close();
  }
});

test("bad-shape primary reply stops after one AI call without fallback", async () => {
  const { database, d1 } = openMigratedDatabase();
  const models: string[] = [];

  const env: WithDb<AwayParserEnv> = {
    DB: d1, AI_GATEWAY_NAME: "test-gateway", AI_REVIEW_MODEL: PRIMARY_TEXT_MODEL,
    AI: {
      async run(model) {
        models.push(model);

        return { choices: "not-an-array" };
      },
    },
  };

  try {
    const result = await run(env, parseAwayText(env, { text: "out Sunday", actorId: "member", requestId: "bad-shape-1", memberTimeZone: "America/Chicago", now: "2026-09-22T18:00:00Z" }));

    assert.deepEqual(models, [PRIMARY_TEXT_MODEL]);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM ai_fallback_hours").get()?.["count"], 0);
    assert.equal(result.ok, false);
  } finally {
    database.close();
  }
});
