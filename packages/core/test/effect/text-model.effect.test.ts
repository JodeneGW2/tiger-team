import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import { rejects } from "./rejects.ts";
import * as Effect from "effect/Effect";
import type { TextRequest } from "../../src/application.ts";
import { FALLBACK_TEXT_MODEL, PRIMARY_TEXT_MODEL, PRIMARY_TEXT_CALLS_PER_MINUTE, OUTPUT_TOKENS, runTextModel, type ModelUsagePort } from "../../src/text-model.ts";

function memoryUsage(): ModelUsagePort & { readonly calls: string[] } {
  const calls: string[] = [];

  return {
    calls,
    reservePrimaryCall: (limit, id) => Effect.sync(() => {
      if (calls.length >= Math.min(limit, PRIMARY_TEXT_CALLS_PER_MINUTE)) return false;
      calls.push(id);

      return true;
    }),
    recordUsage: () => Effect.void,
    countFallback: () => Effect.void,
  };
}

const options = { gateway: { id: "default", skipCache: true, collectLog: false, metadata: { feature: "test" } } };

it.live("primary model calls have low reasoning and the full output limit; text and JSON use both response formats", () => Effect.gen(function* () {
  for (const json of [false, true]) {
    const content = json ? '{"answer":"ready"}' : "ready";
    const input = { messages: [{ role: "user", content: "Test" } as const], response_format: json ? { type: "json_schema" as const, json_schema: { type: "object" } } : undefined };

    const ai = { async run(model: string, sent: TextRequest) {
      assert.equal(model, PRIMARY_TEXT_MODEL);
      assert.equal(sent.reasoning_effort, "low");
      assert.equal(sent.max_tokens, OUTPUT_TOKENS, "no caller sets a smaller cap");

      return { choices: [{ message: { content } }] };
    } };

    const result = yield* runTextModel(ai, PRIMARY_TEXT_MODEL, json ? { ...input, response_format: { type: "json_schema", json_schema: { type: "object" } } } : { messages: input.messages}, options);
    assert.deepEqual(result.response, json ? { answer: "ready" } : "ready");
  }
}));

it.live("an invalid JSON response has no executable content", () => Effect.gen(function* () {
  const input = { messages: [{ role: "user", content: "Test" } as const], response_format: { type: "json_schema" as const, json_schema: { type: "object" } } };

  assert.deepEqual(yield* runTextModel({ async run() { return { choices: [{ message: { content: "invalid JSON" } }] }; } }, PRIMARY_TEXT_MODEL, input, options), { response: null, model: PRIMARY_TEXT_MODEL });
  assert.deepEqual(yield* runTextModel({ async run() { return { response: { answer: "ready" } }; } }, "old-model", input, options), { response: { answer: "ready" }, model: "old-model" });
}));

it.live("a refused primary call runs once on the fallback model without reasoning; other models do not fall back", () => Effect.gen(function* () {
  const calls: { model: string; effort: TextRequest["reasoning_effort"] }[] = [];
  const input = { messages: [{ role: "user", content: "Test" } as const]};

  const ai = { async run(model: string, sent: TextRequest) {
    calls.push({ model, effort: "reasoning_effort" in sent ? sent.reasoning_effort : undefined });

    if (model === PRIMARY_TEXT_MODEL) throw new Error("AI inference HTTP 429");

    return { response: "from fallback" };
  } };

  assert.deepEqual(yield* runTextModel(ai, PRIMARY_TEXT_MODEL, input, options), { response: "from fallback", model: FALLBACK_TEXT_MODEL });
  assert.deepEqual(calls, [{ model: PRIMARY_TEXT_MODEL, effort: "low" }, { model: FALLBACK_TEXT_MODEL, effort: undefined }]);
  const failing = { async run() { throw new Error("AI inference HTTP 500"); } };
  yield* rejects(runTextModel(failing, "@cf/other/model", input, options), /HTTP 500/u);
}));

it.live("the fallback log holds a fixed word, never the provider message", () => Effect.gen(function* () {
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };

  const ai = { async run(model: string) {
    if (model === PRIMARY_TEXT_MODEL) throw new Error("Bad image data:image/png;base64,AAAA at https://secret.example.org/x?sig=1 rate limit");

    return { response: "from fallback" };
  } };

  yield* runTextModel(ai, PRIMARY_TEXT_MODEL, { messages: [{ role: "user", content: "Test" }]}, options).pipe(Effect.ensuring(Effect.sync(() => { console.warn = warn; })));

  assert.match(lines.join("\n"), /"event":"ai_fallback".*"error":"rate limit"/u);
  assert.doesNotMatch(lines.join("\n"), /data:image|base64|https?:|secret\.example|sig=1/u);
}));

it.live("the shared primary model budget counts concurrent model rounds and falls back after fifty calls", () => Effect.gen(function* () {
  const usage = memoryUsage();
  const models: string[] = [];

  const ai = { async run(model: string) { models.push(model);

 return { response: "ready" }; } };

  yield* Effect.all(Array.from({ length: PRIMARY_TEXT_CALLS_PER_MINUTE + 5 }, () => runTextModel(ai, PRIMARY_TEXT_MODEL, { messages: []}, options, usage)), { concurrency: "unbounded" });
  assert.equal(models.filter(model => model === PRIMARY_TEXT_MODEL).length, PRIMARY_TEXT_CALLS_PER_MINUTE);
  assert.equal(models.filter(model => model === FALLBACK_TEXT_MODEL).length, 5);
}));

it.live("JSON mode keeps native tool calls, and the fallback uses its flat tool schema", () => Effect.gen(function* () {
  const input = { messages: [], response_format: { type: "json_schema" as const, json_schema: { type: "object" } }, tools: [{ type: "function" as const, function: { name: "read", description: "read", parameters: {} } }] };

  const result = yield* runTextModel({ async run(model, sent) {
    if (model === PRIMARY_TEXT_MODEL) throw new Error("429");
    assert.deepEqual(sent.tools, [{ name: "read", description: "read", parameters: {} }]);

    return { response: "", tool_calls: [{ name: "read", arguments: {} }] };
  } }, PRIMARY_TEXT_MODEL, input, options);

  assert.equal(result.tool_calls?.[0]?.function.name, "read");
  assert.equal(result.tool_calls?.[0]?.function.arguments, "{}");
}));

it.live("null tool calls mean no calls in both response formats", () => Effect.gen(function* () {
  for (const raw of [{ response: "ready", tool_calls: null }, { choices: [{ message: { content: "ready", tool_calls: null } }] }]) {
    assert.deepEqual(yield* runTextModel({ async run() { return raw; } }, PRIMARY_TEXT_MODEL, { messages: [] }, options), { response: "ready", model: PRIMARY_TEXT_MODEL });
  }
}));

it.live("the fallback removes tool choice and keeps tool history as text", () => Effect.gen(function* () {
  const call = { id: "read-1", type: "function" as const, function: { name: "read", arguments: '{"query":"events"}' } };

  const input = {
    messages: [
      { role: "user" as const, content: "Find the events channel" },
      { role: "assistant" as const, content: "Read the channels", tool_calls: [call] },
      { role: "tool" as const, content: '{"channel":"events"}', name: "read", tool_call_id: call.id },
    ],
    tool_choice: { type: "function" as const, function: { name: "read" } },
    tools: [{ type: "function" as const, function: { name: "read", description: "Read", parameters: {} } }],
  };

  const result = yield* runTextModel({ async run(model, sent) {
    if (model === PRIMARY_TEXT_MODEL) {
      assert.deepEqual(sent.messages, input.messages);
      assert.deepEqual(sent.tool_choice, input.tool_choice);
      throw new Error("429");
    }

    assert.equal(model, FALLBACK_TEXT_MODEL);
    assert.equal("tool_choice" in sent, false);
    assert.deepEqual(sent.tools, [input.tools[0]?.function]);
    assert.deepEqual(sent.messages, [
      input.messages[0],
      { role: "assistant", content: `Read the channels\n${JSON.stringify([{ name: "read", arguments: call.function.arguments }])}` },
      { role: "user", content: JSON.stringify({ tool_result: { name: "read", call_id: call.id, content: '{"channel":"events"}' } }) },
    ]);

    return { response: "The channel is events" };
  } }, PRIMARY_TEXT_MODEL, input, options);

  assert.equal(result.response, "The channel is events");
}));

it.live("a failed primary call keeps its gateway reservation", () => Effect.gen(function* () {
  const usage = memoryUsage();

  yield* runTextModel({ async run(model) {
    if (model === PRIMARY_TEXT_MODEL) throw new Error("HTTP 500");

    return { response: "ready" };
  } }, PRIMARY_TEXT_MODEL, { messages: []}, options, usage);

  assert.equal(usage.calls.length, 1);
}));

