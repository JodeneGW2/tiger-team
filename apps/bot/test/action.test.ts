import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { RecordReply } from "../src/capabilities/action.ts";
import { defineAgentContract, toolDefinition } from "../src/capabilities/agent.ts";
import { chatTool } from "../src/capabilities/chat-tool.ts";
import { InvalidInput, defineContract, implement, strictFields } from "../src/capabilities/contract.ts";
import { IgnoredArguments, emptyParameters, jsonInputWithMessage, strictParameters, trimmedCodePoints } from "../src/capabilities/effect-parameters.ts";
import { recordedGuideSearch } from "../src/capabilities/public-search.ts";

import { projectCapability as projection, runCapability as run, runPure } from "./run-effect.ts";

test("reads with no parameters discard all arguments", async () => {
  assert.deepEqual(emptyParameters(), { type: "object", properties: {}, additionalProperties: false });

  const mySignupsContract = defineContract({
    name: "my_signups",
    description: "Ignored input.",
    input: IgnoredArguments,
    output: Schema.Null,
    failure: Schema.Never,
    annotations: { readOnly: true },
  });

  const received: unknown[] = [];

  const ignored = implement(mySignupsContract, input => Effect.sync(() => {
    received.push(input);

    return null;
  }));

  for (const raw of [null, { extra: 1 }, "{"]) {
    const result = await run(ignored, raw, Context.empty());

    assert.ok(Result.isSuccess(result));
  }

  assert.deepEqual(received, [undefined, undefined, undefined]);
});

test("input decoding preserves custom refusals and thrown faults", async () => {
  const webSearchContract = defineContract({
    name: "web_search",
    description: "Custom refusal.",
    input: jsonInputWithMessage(Schema.Struct({ query: Schema.NonEmptyString }), "Missing query."),
    output: Schema.Never,
    failure: Schema.Never,
    annotations: { readOnly: true },
  });

  const customResult = await run(implement(webSearchContract, () => Effect.sync(() => assert.fail("invalid input reached handler"))), {}, Context.empty());

  assert.ok(Result.isFailure(customResult) && customResult.failure instanceof InvalidInput);
  assert.equal(customResult.failure.message, "Missing query.");
  assert.equal(customResult.failure.cause, undefined);

  const fault = new Error("schema refine failed");

  const webSearch = defineContract({
    name: "web_search",
    description: "Throwing refine.",
    input: jsonInputWithMessage(Schema.Struct({
      n: Schema.Number.check(Schema.makeFilter(() => { throw fault; })),
    }), "Bad number."),
    output: Schema.Never,
    failure: Schema.Never,
    annotations: { readOnly: true },
  });

  await assert.rejects(
    run(implement(webSearch, () => Effect.sync(() => assert.fail("faulty input reached handler"))), { n: 1 }, Context.empty()),
    error => error === fault,
  );
});

test("the offline strategy tool always leaves search to the recorded guide", async () => {
  for (const raw of ["{", "null", "{}"]) await assert.rejects(runPure(recordedGuideSearch.run(raw)), /Only the recorded guide/u);
});

test("one contract separates concurrent services, data, and refusals before chat formats a reply", async () => {
  const querySchema = Schema.Struct({ query: trimmedCodePoints(1, 100) });
  const SearchOutput = Schema.Struct({ items: Schema.Array(Schema.String), call: Schema.NullOr(Schema.String) });

  const SearchFailure = Schema.Struct({
    outcome: Schema.optionalKey(Schema.String),
    error: Schema.String,
    revision: Schema.optionalKey(Schema.Number),
    items: Schema.optionalKey(Schema.Array(Schema.String)),
    call: Schema.optionalKey(Schema.NullOr(Schema.String)),
  });

  type SearchReply = typeof SearchOutput.Type | typeof SearchFailure.Type;

  class SearchProvider extends Context.Service<SearchProvider, {
    readonly callId: string | undefined;
    readonly find: (query: string, callId: string | undefined) => Promise<SearchReply>;
  }>()("test/action/SearchProvider") {}

  const contract = defineAgentContract({
    name: "web_search",
    description: "Search.",
    parameters: strictParameters(querySchema),
    chat: { arguments: "required", invalid: { items: [], error: "Missing query." } },
    input: jsonInputWithMessage(querySchema, "Missing query."),
    output: SearchOutput,
    failure: SearchFailure,
    annotations: { readOnly: true },
  });

  const search = implement(contract, ({ query }) => Effect.gen(function*() {
    const provider = yield* SearchProvider;
    const reply = yield* Effect.promise(() => provider.find(query, provider.callId));

    return "error" in reply ? yield* Effect.fail(reply) : reply;
  }));

  const data = { query: " ore " };

  const [found, denied, invalid] = await Promise.all([
    run(search, data, Context.make(SearchProvider, { callId: "a", find: async (query, callId) => ({ items: [query], call: callId ?? null }) })),
    run(search, data, Context.make(SearchProvider, { callId: "b", find: async (_, callId) => ({ items: [], error: "Unavailable.", call: callId ?? null }) })),
    run(search, {}, Context.make(SearchProvider, { callId: undefined, find: async () => assert.fail("invalid input reached a provider") })),
  ]);

  assert.equal(contract.annotations.readOnly, true);
  assert.ok(Result.isSuccess(found));
  assert.deepEqual(found.success, { items: ["ore"], call: "a" });
  assert.ok(Result.isFailure(denied) && !(denied.failure instanceof InvalidInput));
  assert.deepEqual(denied.failure, { items: [], error: "Unavailable.", call: "b" });
  assert.ok(Result.isFailure(invalid) && invalid.failure instanceof InvalidInput);
  assert.equal(invalid.failure.message, "Missing query.");

  const seenCalls: (string | undefined)[] = [];

  const tool = chatTool(search, call => Context.make(SearchProvider, {
    callId: call?.id,
    find: async (_, callId) => {
      seenCalls.push(callId);

      return { outcome: "refused", error: "No result.", revision: 3 };
    },
  }));

  assert.deepEqual(tool.definition, toolDefinition(contract));
  assert.equal(await runPure(tool.run(JSON.stringify(data), { id: "call-1" })), '{"outcome":"refused","error":"No result.","revision":3}');
  assert.equal(await runPure(tool.run(JSON.stringify(data))), '{"outcome":"refused","error":"No result.","revision":3}');
  assert.deepEqual(seenCalls, ["call-1", undefined]);
});

test("an action rejects values that would silently change during JSON encoding", () => {
  const decode = Schema.decodeUnknownSync(RecordReply);
  const valid = { count: 0, label: "ok", items: [1, null, true], empty: undefined };
  const nullPrototype = Object.assign(Object.create(null), { ok: true });

  assert.deepEqual(decode(valid), valid);
  assert.equal(decode(nullPrototype), nullPrototype);

  for (const output of [[undefined], { items: [undefined] }, new Date(0), { items: [new Map()] }, { total: Infinity }, { item: { price: NaN } }]) {
    assert.throws(() => decode(output), { name: "SchemaError" });
  }
});

test("a strict direct call returns InvalidInput without treating a provider fault as invalid input", async () => {
  class StrictSearch extends Context.Service<StrictSearch, () => Promise<never>>()("test/action/StrictSearch") {}

  const webSearchContract = defineContract({
    name: "web_search",
    description: "Search.",
    input: Schema.Struct({ query: Schema.String }),
    decodeOptions: strictFields,
    output: Schema.Never,
    failure: Schema.Never,
    annotations: { readOnly: true },
  });

  const strictSearch = implement(webSearchContract, () => Effect.gen(function*() {
    const find = yield* StrictSearch;

    return yield* Effect.promise(find);
  }));

  const faultResult = Schema.decodeUnknownResult(Schema.String)(1);

  assert.ok(Result.isFailure(faultResult));
  const fault = faultResult.failure;
  const result = await run(strictSearch, {}, Context.make(StrictSearch, async () => assert.fail("invalid request reached the provider")));

  assert.ok(Result.isFailure(result) && result.failure instanceof InvalidInput);
  assert.match(result.failure.message, /Missing key.*query/su);
  const extra = await run(strictSearch, { query: "ore", extra: true }, Context.make(StrictSearch, async () => assert.fail("extra field reached the provider")));

  assert.ok(Result.isFailure(extra) && extra.failure instanceof InvalidInput);

  await assert.rejects(
    run(strictSearch, { query: "ore" }, Context.make(StrictSearch, async () => { throw fault; })),
    error => error === fault,
  );
});

test("a service cannot silently discard a field from a nested result", async () => {
  const webSearchContract = defineContract({
    name: "web_search",
    description: "Search.",
    input: IgnoredArguments,
    output: Schema.Struct({ items: Schema.Array(Schema.Struct({ title: Schema.String })) }),
    failure: Schema.Never,
    annotations: { readOnly: true },
  });

  const item = { title: "Ore", extra: true };
  const reply = projection(implement(webSearchContract, () => Effect.succeed({ items: [item] })));

  await assert.rejects(reply({}, Context.empty()), Schema.isSchemaError);
});
