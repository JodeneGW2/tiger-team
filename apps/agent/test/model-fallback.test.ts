import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { OUTPUT_TOKENS } from "@tiger/core/text-model";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { BotRunLimitReached } from "../src/bot-run-limit.ts";
import { modelFallback, routeChat } from "../src/model-fallback.ts";
import type { FallbackAi, FallbackInput, FallbackTelemetryEvent, ModelFallback } from "../src/model-fallback.ts";
import { goModels } from "../src/models.ts";

const URL = "http://model-gateway.internal/v1/chat/completions";

const INKLING = "@cf/thinkingmachines/inkling-2-small";

const payload = {
  model: "claude-sonnet-5-6",
  messages: [
    { role: "system", content: "SECRET-SYSTEM" },
    { role: "user", content: [{ type: "text", text: "SECRET-PROMPT" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "raid_schedule", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call-1", content: "SECRET-TOOL-RESULT" },
  ],
  stream: true,
  stream_options: { include_usage: true },
  max_completion_tokens: 200_000,
  reasoning_effort: "xhigh",
  thinking: { type: "enabled", clear_thinking: false },
  prompt_cache_key: "private",
  tools: [{ type: "function", function: { name: "raid_schedule", description: "Read raids.", parameters: { type: "object", properties: {} } } }],
  tool_choice: "auto",
  response_format: { type: "json_object" },
};

const decodeModelField = Schema.decodeUnknownSync(Schema.Struct({ model: Schema.String }));

type Json = Schema.Json;

function post(body: Json = payload, signal: AbortSignal = new AbortController().signal): Request {
  return new Request(URL, { method: "POST", headers: { "Content-Type": "application/json", "X-Private": "yes" }, body: JSON.stringify(body), signal });
}

interface FakeCall { readonly model: string; readonly input: FallbackInput; readonly options: Parameters<FallbackAi["run"]>[2] }

function fakeAi(answer: () => Promise<object> = async () => new Response("data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } })) {
  const calls: FakeCall[] = [];

  const ai: FallbackAi = {
    run: async (model, input, options) => {
      calls.push({ model, input, options });

      return answer();
    },
  };

  return { ai, calls };
}

const fallbackOf = (ai: FallbackAi, initialTimeoutMs = 5_000): ModelFallback => ({ ai, modelId: INKLING, gatewayId: "default", initialTimeoutMs });

function trackedResponse(status: number) {
  const state = { cancelled: false };

  const body = new ReadableStream<Uint8Array>({
    pull() {},
    cancel() { state.cancelled = true; },
  });

  return { response: new Response(body, { status }), state };
}

const quiet = () => mock.method(console, "warn", () => undefined);

test("the fallback is off without a model ID and rejects settings that it cannot honor", () => {
  const ai = fakeAi().ai;
  const env = { AI: ai, MODEL_FALLBACK_ID: "", MODEL_FALLBACK_GATEWAY: "default", MODEL_FALLBACK_TIMEOUT_MS: "5000" };
  assert.equal(modelFallback(env), undefined);
  assert.deepEqual(modelFallback({ ...env, MODEL_FALLBACK_ID: INKLING }), { ai, modelId: INKLING, gatewayId: "default", initialTimeoutMs: 5_000 });
  assert.throws(() => modelFallback({ ...env, MODEL_FALLBACK_ID: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }), /not valid/u, "a model without a known output limit and image support");
  assert.throws(() => modelFallback({ ...env, MODEL_FALLBACK_ID: INKLING, MODEL_FALLBACK_GATEWAY: "" }), /not valid/u);
  assert.throws(() => modelFallback({ ...env, MODEL_FALLBACK_ID: INKLING, MODEL_FALLBACK_TIMEOUT_MS: "100" }));
  assert.throws(() => modelFallback({ ...env, MODEL_FALLBACK_ID: INKLING, MODEL_FALLBACK_TIMEOUT_MS: "60000" }));
});

test("a healthy private route answers and the fallback is never called", async () => {
  const { ai, calls } = fakeAi();
  let seen = "";
  let header: string | null = null;


  const gateway = {
    fetch: async (request: Request) => {
      seen = await request.text();
      header = request.headers.get("X-Private");

      return new Response("primary", { status: 200 });
    },
  };


  const response = await routeChat({ gateway, fallback: fallbackOf(ai) }, post());
  assert.equal(await response.text(), "primary");
  assert.equal(calls.length, 0);
  assert.deepEqual(JSON.parse(seen), payload, "the private route gets the request unchanged");
  assert.equal(header, "yes");
});

test("without a fallback the private route is used as before and its failure is not hidden", async () => {
  const gateway = { fetch: async () => new Response("down", { status: 503 }) };
  const response = await routeChat({ gateway }, post());
  assert.equal(response.status, 503);
});

for (const status of [408, 429, 500, 502, 503, 504, 530]) {
  test(`HTTP ${status} before a stream starts goes to the fallback once and preserves text and tools`, async () => {
    const warn = quiet();

    try {
      const { response: failed, state } = trackedResponse(status);
      const { ai, calls } = fakeAi();
      let primary = 0;

      const gateway = {
        fetch: async () => {
          primary++;

          return failed;
        },
      };

      const answer = await routeChat({ gateway, fallback: fallbackOf(ai) }, post());
      assert.equal(answer.status, 200);
      assert.equal(primary, 1);
      assert.equal(state.cancelled, true, "the failed body is released");
      assert.equal(calls.length, 1);
      const call = calls[0];
      assert.ok(call);
      assert.equal(call.model, INKLING);
      assert.deepEqual(call.input, {
        messages: [
          payload.messages[0],
          { role: "user", content: [{ type: "text", text: "SECRET-PROMPT" }, { type: "text", text: "(image not shown)" }] },
          ...payload.messages.slice(2),
        ],
        stream: true,
        stream_options: { include_usage: true },
        tools: payload.tools,
        tool_choice: "auto",
        response_format: { type: "json_object" },
        max_tokens: 131_072,
        reasoning_effort: "low",
      });
      assert.deepEqual(Object.keys(call.options).sort(), ["gateway", "returnRawResponse", "signal"], "no header or other option leaves the Worker");
      assert.deepEqual(call.options.gateway, { id: "default", skipCache: true, collectLog: false, retries: { maxAttempts: 1 }, requestTimeoutMs: 120_000, metadata: { feature: "model-fallback" } });
      assert.equal(call.options.returnRawResponse, true);
      const logged = JSON.stringify(warn.mock.calls.map(item => item.arguments));
      assert.match(logged, /model_fallback/u);
      assert.doesNotMatch(logged, /SECRET|data:image/u, "no prompt, tool result or image reaches a log");
    } finally {
      warn.mock.restore();
    }
  });
}

for (const status of [400, 401, 403, 404, 422]) {
  test(`HTTP ${status} is the caller's error: the fallback is not asked`, async () => {
    const { ai, calls } = fakeAi();
    const gateway = { fetch: async () => new Response("refused", { status }) };
    const answer = await routeChat({ gateway, fallback: fallbackOf(ai) }, post());
    assert.equal(answer.status, status);
    assert.equal(await answer.text(), "refused");
    assert.equal(calls.length, 0);
  });
}

test("a network error goes to the fallback", async () => {
  const warn = quiet();

  try {
    const { ai, calls } = fakeAi();
    const gateway = { fetch: async (): Promise<Response> => { throw new TypeError("Network connection lost. SECRET-PROMPT"); } };
    assert.equal((await routeChat({ gateway, fallback: fallbackOf(ai) }, post())).status, 200);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(item => item.arguments)), /SECRET/u, "the error text is not logged");
  } finally {
    warn.mock.restore();
  }
});

test("a private route that never answers and ignores its abort signal still times out, and its late response is cancelled", async () => {
  const warn = quiet();

  try {
    const { ai, calls } = fakeAi();
    const late = trackedResponse(200);
    let release: () => void = () => {};

    const gateway = { fetch: () => new Promise<Response>(resolve => { release = () => resolve(late.response); }) };
    const started = Date.now();
    const answer = await routeChat({ gateway, fallback: fallbackOf(ai, 30) }, post());
    assert.ok(Date.now() - started < 1_000);
    assert.equal(answer.status, 200);
    assert.equal(calls.length, 1);
    release();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(late.state.cancelled, true, "the late private response is released");
    assert.match(JSON.stringify(warn.mock.calls.map(item => item.arguments)), /timeout/u);
  } finally {
    warn.mock.restore();
  }
});

test("a caller abort never starts the fallback, also when the transport ignores the signal", async () => {
  const { ai, calls } = fakeAi();
  const caller = new AbortController();
  const gateway = { fetch: () => new Promise<Response>(() => undefined) };
  const pending = routeChat({ gateway, fallback: fallbackOf(ai) }, post(payload, caller.signal));
  setTimeout(() => caller.abort(new Error("caller stopped")), 10);
  await assert.rejects(pending, /caller stopped/u);
  assert.equal(calls.length, 0);

  const during = new AbortController();

  const outage = {
    fetch: async () => {
      during.abort(new Error("stopped at 503"));

      return new Response("down", { status: 503 });
    },
  };

  await assert.rejects(routeChat({ gateway: outage, fallback: fallbackOf(ai) }, post(payload, during.signal)), /stopped at 503/u);
  assert.equal(calls.length, 0);
});

test("a stream that fails after it started is not replayed", async () => {
  const { ai, calls } = fakeAi();

  let sent = false;

  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        controller.error(new Error("connection reset"));

        return;
      }

      sent = true;
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"par"}}]}\n\n'));
    },
  });

  const gateway = { fetch: async () => new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }) };
  const answer = await routeChat({ gateway, fallback: fallbackOf(ai) }, post());
  const reader = answer.body?.getReader();
  assert.ok(reader);
  await reader.read();
  await assert.rejects(reader.read(), /connection reset/u);
  assert.equal(calls.length, 0);
});

test("a slow private route does not time out after its headers arrive", async () => {
  const { ai, calls } = fakeAi();

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      await new Promise(resolve => setTimeout(resolve, 80));
      controller.enqueue(new TextEncoder().encode("late chunk"));
      controller.close();
    },
  });

  const answer = await routeChat({ gateway: { fetch: async () => new Response(body) }, fallback: fallbackOf(ai, 30) }, post());
  assert.equal(await answer.text(), "late chunk");
  assert.equal(calls.length, 0);
});

test("a failed fallback fails the request with a fixed message and no provider text", async () => {
  const warn = quiet();

  try {
    const down = { fetch: async () => new Response("down", { status: 503 }) };
    await assert.rejects(routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => { throw new Error("quota for SECRET-PROMPT"); }).ai) }, post()), error => error instanceof Error && error.message === "The fallback model route failed.");
    await assert.rejects(routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => ({ response: "not a Response" })).ai) }, post()), /fallback model route failed/u);

    for (const status of [400, 429, 500]) {
      const echo = trackedResponse(status);
      const refused = fakeAi(async () => echo.response);

      await assert.rejects(routeChat({ gateway: down, fallback: fallbackOf(refused.ai) }, post()), error => error instanceof Error && error.message === "The fallback model route failed.");
      assert.equal(refused.calls.length, 1);
      assert.equal(echo.state.cancelled, true, `the HTTP ${status} body is released`);
    }
  } finally {
    warn.mock.restore();
  }
});

test("the run deadline limits the private wait, blocks a late fallback and ends the fallback stream", async t => {
  const warn = quiet();
  let monotonicMs = 1_000;
  const perf = mock.method(performance, "now", () => monotonicMs);

  try {
    const { ai, calls } = fakeAi();
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });

    let markPrivateStarted: () => void = () => undefined;
    const privateStarted = new Promise<void>(resolve => { markPrivateStarted = resolve; });

    const hang = {
      fetch: () => {
        markPrivateStarted();

        return new Promise<Response>(() => undefined);
      },
    };

    let settled = false;
    const pending = routeChat({ gateway: hang, fallback: fallbackOf(ai, 20_000), deadline: Date.now() + 30 }, post());

    const rejected = assert.rejects(
      pending,
      error => error instanceof BotRunLimitReached
        && Predicate.isTagged(error, "BotRunLimitReached")
        && error.reason === "time"
        && error.message === "The bot request limit was reached.",
      "the deadline passes while the private route waits",
    );

    void pending.then(() => { settled = true; }, () => { settled = true; });
    await privateStarted;
    monotonicMs += 29;
    t.mock.timers.tick(29);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false, "the private call still waits before the deadline");
    assert.equal(calls.length, 0);
    monotonicMs += 1;
    t.mock.timers.tick(1);
    await rejected;
    assert.equal(calls.length, 0);
    t.mock.timers.reset();
    perf.mock.restore();

    let expiredGatewayCalls = 0;

    await assert.rejects(
      routeChat({
        gateway: {
          fetch: async () => {
            expiredGatewayCalls += 1;

            return new Response("ok", { status: 200 });
          },
        },
        fallback: fallbackOf(ai),
        deadline: Date.now() - 1,
      }, post()),
      error => error instanceof BotRunLimitReached
        && Predicate.isTagged(error, "BotRunLimitReached")
        && error.reason === "time"
        && error.message === "The bot request limit was reached.",
    );
    assert.equal(expiredGatewayCalls, 0);
    assert.equal(calls.length, 0);

    const namedCalls: string[] = [];
    let namedMonotonic = 10_000;
    let namedWall = 1_700_000_000_000;
    const namedPerf = mock.method(performance, "now", () => namedMonotonic);
    const namedDate = mock.method(Date, "now", () => namedWall);

    try {
      const models = goModels({
        gateway: {
          fetch: async (request: Request) => {
            const model = decodeModelField(await request.json()).model;
            namedCalls.push(model);

            if (model === "claude-opus-5-6") {
              namedWall += 600_000;
              namedMonotonic += 50;

              return new Response("unknown", { status: 404 });
            }

            return new Response("ok", { status: 200 });
          },
        },
        fallback: fallbackOf(ai),
        modelId: "claude-sonnet-5-6",
        extraModelIds: ["claude-opus-5-6"],
        deadlineMonotonic: async () => namedMonotonic + 200,
      });

      const opus = models.getModel("cliproxyapi", "claude-opus-5-6");
      assert.ok(opus);

      await models.complete(opus, { systemPrompt: "s", messages: [{ role: "user", content: "hi", timestamp: 1 }] }, { maxTokens: OUTPUT_TOKENS });
      assert.deepEqual(namedCalls, ["claude-opus-5-6", "claude-sonnet-5-6"]);

      namedCalls.length = 0;

      const expiredModels = goModels({
        gateway: {
          fetch: async (request: Request) => {
            const model = decodeModelField(await request.json()).model;
            namedCalls.push(model);
            namedMonotonic += 250;

            return new Response("unknown", { status: 404 });
          },
        },
        fallback: fallbackOf(ai),
        modelId: "claude-sonnet-5-6",
        extraModelIds: ["claude-opus-5-6"],
        deadlineMonotonic: async () => namedMonotonic + 200,
      });

      const expiredOpus = expiredModels.getModel("cliproxyapi", "claude-opus-5-6");
      assert.ok(expiredOpus);

      const expiredResult = await expiredModels.complete(expiredOpus, { systemPrompt: "s", messages: [{ role: "user", content: "hi", timestamp: 1 }] }, { maxTokens: OUTPUT_TOKENS });
      assert.equal(expiredResult.stopReason, "error");
      assert.equal(expiredResult.errorMessage, "Connection error.: The bot request limit was reached.");
      assert.deepEqual(namedCalls, ["claude-opus-5-6"]);
    } finally {
      namedDate.mock.restore();
      namedPerf.mock.restore();
    }

    const slow = fakeAi();
    await routeChat({ gateway: { fetch: async () => new Response("down", { status: 503 }) }, fallback: fallbackOf(slow.ai), deadline: Date.now() + 8_000 }, post());
    const options = slow.calls[0]?.options;
    assert.ok(options);
    assert.ok(options.gateway.requestTimeoutMs <= 8_000 && options.gateway.requestTimeoutMs > 7_000, "the gateway first-data limit follows the deadline");
    assert.equal(options.signal.aborted, false);

    const stuck = fakeAi(() => new Promise<object>(() => undefined));
    const started = Date.now();
    await assert.rejects(routeChat({ gateway: { fetch: async () => new Response("down", { status: 503 }) }, fallback: fallbackOf(stuck.ai), deadline: Date.now() + 1_200 }, post()), /fallback model route failed/u);
    assert.ok(Date.now() - started < 3_000);
  } finally {
    perf.mock.restore();
    t.mock.timers.reset();
    warn.mock.restore();
  }
});

test("the fallback replaces images and preserves the non-streaming request", async () => {
  const warn = quiet();

  try {
    const { ai, calls } = fakeAi(async () => Response.json({ choices: [{ message: { content: "seen" } }] }));
    const down = { fetch: async () => new Response("down", { status: 502 }) };
    const image = { model: "claude-sonnet-5-6", max_tokens: 128_000, messages: [{ role: "user", content: [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] };
    const answer = await routeChat({ gateway: down, fallback: fallbackOf(ai) }, post(image));
    assert.deepEqual(await answer.json(), { choices: [{ message: { content: "seen" } }] });
    assert.deepEqual(calls[0]?.input, {
      messages: [{ role: "user", content: [{ type: "text", text: "What is this?" }, { type: "text", text: "(image not shown)" }] }],
      max_tokens: 128_000, reasoning_effort: "low",
    });
  } finally {
    warn.mock.restore();
  }
});

test("a refused fallback answer never reaches the stored Pi result", async () => {
  const warn = quiet();

  try {
    for (const status of [429, 500]) {
      const { ai } = fakeAi(async () => new Response(`{"error":"echo: SECRET-PROMPT SECRET-TOOL-RESULT"}`, { status, headers: { "Content-Type": "application/json" } }));
      const models = goModels({ gateway: { fetch: async () => new Response("down", { status: 503 }) }, fallback: fallbackOf(ai), modelId: "claude-sonnet-5-6" });
      const model = models.getModel("cliproxyapi", "claude-sonnet-5-6");
      assert.ok(model);

      const result = await models.complete(model, { systemPrompt: "SECRET-SYSTEM", messages: [{ role: "user", content: "SECRET-PROMPT", timestamp: 1 }] }, { maxTokens: OUTPUT_TOKENS });
      assert.equal(result.stopReason, "error");
      assert.doesNotMatch(JSON.stringify(result), /SECRET/u, `HTTP ${status}: the stored result holds no request or provider text`);
      assert.ok(result.errorMessage, "Pi keeps a short error: the SDK reports a fetch failure as a connection error");
    }
  } finally {
    warn.mock.restore();
  }
});

test("an already aborted request starts no call at all", async () => {
  const { ai, calls } = fakeAi();
  let primary = 0;

  const gateway = {
    fetch: async () => {
      primary++;

      return new Response("unused");
    },
  };

  const caller = new AbortController();
  caller.abort(new Error("stopped first"));
  await assert.rejects(routeChat({ gateway, fallback: fallbackOf(ai) }, post(payload, caller.signal)), /stopped first/u);
  assert.equal(primary, 0);
  assert.equal(calls.length, 0);
});

test("an abort in the same step as a call cancels its late response and leaves no unhandled rejection", async () => {
  let unhandled = 0;

  const watch = () => { unhandled++; };

  process.on("unhandledRejection", watch);

  const warn = quiet();

  try {
    const late = trackedResponse(200);
    const primaryCaller = new AbortController();
    let arrive: () => void = () => {};

    const gateway = {
      fetch: () => {
        primaryCaller.abort(new Error("stopped at the call"));

        return new Promise<Response>(resolve => { arrive = () => resolve(late.response); });
      },
    };

    const { ai, calls } = fakeAi();
    await assert.rejects(routeChat({ gateway, fallback: fallbackOf(ai) }, post(payload, primaryCaller.signal)), /stopped at the call/u);
    arrive();

    const failing = new AbortController();

    const rejects = {
      fetch: (): Promise<Response> => {
        failing.abort(new Error("stopped again"));

        return Promise.reject(new Error("SECRET-PROMPT late failure"));
      },
    };


    await assert.rejects(routeChat({ gateway: rejects, fallback: fallbackOf(ai) }, post(payload, failing.signal)), /stopped again/u);

    const lateFallback = trackedResponse(200);
    const fallbackCaller = new AbortController();
    let arriveFallback: () => void = () => {};

    const abortingAi = fakeAi(() => {
      fallbackCaller.abort(new Error("stopped in the fallback"));

      return new Promise<object>(resolve => { arriveFallback = () => resolve(lateFallback.response); });
    });

    const down = { fetch: async () => new Response("down", { status: 503 }) };
    await assert.rejects(routeChat({ gateway: down, fallback: fallbackOf(abortingAi.ai) }, post(payload, fallbackCaller.signal)), /stopped in the fallback/u);
    arriveFallback();

    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(late.state.cancelled, true, "the late private response is released");
    assert.equal(lateFallback.state.cancelled, true, "the late fallback response is released");
    assert.equal(calls.length, 0);
    assert.equal(unhandled, 0);
  } finally {
    process.off("unhandledRejection", watch);
    warn.mock.restore();
  }
});

function liveStream() {
  const state = { cancelled: false };
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const encoder = new TextEncoder();

  const body = new ReadableStream<Uint8Array>({
    start(started) { controller = started; },
    cancel() { state.cancelled = true; },
  });

  return {
    response: new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    state,
    push: (text: string) => controller?.enqueue(encoder.encode(text)),
    pushBytes: (bytes: Uint8Array) => controller?.enqueue(bytes),
    fail: (error: Error) => controller?.error(error),
    close: () => controller?.close(),
  };
}

const chunkEvent = (delta: Json, finish: string | null = null) => `data: ${JSON.stringify({ id: "t", object: "chat.completion.chunk", created: 0, model: "glm", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

const ECHO_ERROR = 'data: {"error":{"message":"echo: SECRET-PROMPT SECRET-TOOL-RESULT"}}\n\n';

const FIXED_EVENT = 'data: {"error":{"message":"The fallback model route failed."}}\n\n';

async function completeOnFallback(stream: Response) {
  const models = goModels({ gateway: { fetch: async () => new Response("down", { status: 503 }) }, fallback: fallbackOf(fakeAi(async () => stream).ai), modelId: "claude-sonnet-5-6" });
  const model = models.getModel("cliproxyapi", "claude-sonnet-5-6");
  assert.ok(model);

  return models.complete(model, { systemPrompt: "SECRET-SYSTEM", messages: [{ role: "user", content: "SECRET-PROMPT", timestamp: 1 }] }, { maxTokens: OUTPUT_TOKENS });
}

test("a 200 fallback stream cannot carry an error event or read error into the stored Pi result", async () => {
  const warn = quiet();

  try {
    const cases: { readonly name: string; readonly open: boolean; readonly feed: (stream: ReturnType<typeof liveStream>) => void }[] = [
      { name: "error event at the start", open: true, feed: stream => { stream.push(ECHO_ERROR); } },
      { name: "partial text, then an error event", open: true, feed: stream => { stream.push(chunkEvent({ role: "assistant", content: "par" })); stream.push(ECHO_ERROR); } },
      { name: "an error event cut across network chunks", open: true, feed: stream => { stream.push(chunkEvent({ role: "assistant", content: "par" })); stream.push(ECHO_ERROR.slice(0, 20)); stream.push(ECHO_ERROR.slice(20, 45)); stream.push(ECHO_ERROR.slice(45)); } },
      { name: "an SSE error event type", open: true, feed: stream => { stream.push('event: error\ndata: {"message":"SECRET-PROMPT"}\n\n'); } },
      { name: "partial text, then a read error", open: false, feed: stream => { stream.push(chunkEvent({ role: "assistant", content: "par" })); stream.fail(new Error("socket reset: SECRET-PROMPT")); } },
      { name: "an unfinished event at the end of the stream", open: false, feed: stream => { stream.push(ECHO_ERROR.trimEnd()); stream.close(); } },
    ];

    for (const item of cases) {
      const stream = liveStream();
      const pending = completeOnFallback(stream.response);
      item.feed(stream);
      const result = await pending;
      assert.equal(result.stopReason, "error", item.name);
      assert.doesNotMatch(JSON.stringify(result), /SECRET/u, `${item.name}: the stored result holds no request, tool or provider text`);
      assert.equal(result.errorMessage, "The fallback model route failed.", item.name);
      assert.equal(stream.state.cancelled, item.open, `${item.name}: a source that is still open is released`);
    }
  } finally {
    warn.mock.restore();
  }
});

async function readAll(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  assert.ok(reader);
  const decoder = new TextDecoder();
  let text = "";

  for (let next = await reader.read(); !next.done; next = await reader.read()) text += decoder.decode(next.value, { stream: true });

  return text + decoder.decode();
}

test("normal text and tool call events pass through unchanged and as they arrive, also when a letter is split between chunks", async () => {
  const down = { fetch: async () => new Response("down", { status: 503 }) };
  const call = { role: "assistant", tool_calls: [{ index: 0, id: "model-read-1", type: "function", function: { name: "raid_schedule", arguments: '{"day":"é"}' } }] };
  const text = `${chunkEvent({ role: "assistant", content: "Raids are at 8." })}${chunkEvent(call)}${chunkEvent({}, "tool_calls")}data: [DONE]\n\n`;
  const stream = liveStream();
  const answer = await routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => stream.response).ai) }, post());
  const reader = answer.body?.getReader();
  assert.ok(reader);
  const bytes = new TextEncoder().encode(text);
  const firstEnd = text.indexOf("\n\n") + 2;
  stream.pushBytes(bytes.slice(0, firstEnd - 3));
  stream.pushBytes(bytes.slice(firstEnd - 3, firstEnd));

  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), text.slice(0, firstEnd));

  const split = bytes.indexOf(0xc3) + 1;
  stream.pushBytes(bytes.slice(firstEnd, split));
  stream.pushBytes(bytes.slice(split));
  stream.close();
  const decoder = new TextDecoder();
  let seen = text.slice(0, firstEnd);

  for (let next = await reader.read(); !next.done; next = await reader.read()) seen += decoder.decode(next.value, { stream: true });

  assert.equal(seen + decoder.decode(), text);
});

test("an event over the size limit, or the end of the run, ends the stream with the fixed error and releases the source", async () => {
  const warn = quiet();

  try {
    const down = { fetch: async () => new Response("down", { status: 503 }) };
    const big = liveStream();
    const oversize = await routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => big.response).ai) }, post());
    big.push(chunkEvent({ role: "assistant", content: "ok" }));
    big.push(`data: ${"x".repeat(1_100_000)}`);
    assert.equal(await readAll(oversize), chunkEvent({ role: "assistant", content: "ok" }) + FIXED_EVENT);
    assert.equal(big.state.cancelled, true);

    const whole = liveStream();
    const complete = await routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => whole.response).ai) }, post());
    whole.push(chunkEvent({ role: "assistant", content: "ok" }));
    whole.push(`data: {"choices":[{"delta":{"content":"${"x".repeat(1_100_000)}"}}]}\n\n`);
    assert.equal(await readAll(complete), chunkEvent({ role: "assistant", content: "ok" }) + FIXED_EVENT);
    assert.equal(whole.state.cancelled, true);

    const last = liveStream();
    const ending = await routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => last.response).ai) }, post());
    last.push(`data: ${"y".repeat(1_100_000)}`);
    last.close();
    assert.equal(await readAll(ending), FIXED_EVENT);

    const open = liveStream();
    const timed = await routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => open.response).ai), deadline: Date.now() + 1_100 }, post());
    open.push(chunkEvent({ role: "assistant", content: "ok" }));
    assert.equal(await readAll(timed), chunkEvent({ role: "assistant", content: "ok" }) + FIXED_EVENT, "the run deadline ends an open stream with the fixed error");
    assert.equal(open.state.cancelled, true);
  } finally {
    warn.mock.restore();
  }
});

test("a caller abort errors the stream with the caller's reason, not the fixed error, and releases the source", async () => {
  const warn = quiet();

  try {
    const stream = liveStream();
    const caller = new AbortController();
    const answer = await routeChat({ gateway: { fetch: async () => new Response("down", { status: 503 }) }, fallback: fallbackOf(fakeAi(async () => stream.response).ai) }, post(payload, caller.signal));
    const reader = answer.body?.getReader();
    assert.ok(reader);
    stream.push(chunkEvent({ role: "assistant", content: "ok" }));
    assert.equal((await reader.read()).done, false);
    const next = reader.read();
    caller.abort(new Error("caller left"));
    await assert.rejects(next, /caller left/u);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(stream.state.cancelled, true);

    const other = liveStream();
    const second = await routeChat({ gateway: { fetch: async () => new Response("down", { status: 503 }) }, fallback: fallbackOf(fakeAi(async () => other.response).ai) }, post());
    await second.body?.cancel();
    assert.equal(other.state.cancelled, true);
  } finally {
    warn.mock.restore();
  }
});

test("Pi reads the fallback stream: one logical model round, tools and results kept, no Authorization header", async () => {
  const warn = quiet();

  try {
    const chunk = { id: "t", object: "chat.completion.chunk", created: 0, model: INKLING };
    const first = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "Raids are at 8." }, finish_reason: null }] };
    const last = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
    const { ai, calls } = fakeAi(async () => new Response(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } }));
    const sent: Request[] = [];
    let rounds = 0;

    const gateway = {
      fetch: async (request: Request) => {
        sent.push(request);

        return new Response("down", { status: 503 });
      },
    };

    const models = goModels({ gateway, fallback: fallbackOf(ai), modelId: "claude-sonnet-5-6", beforeRequest: async value => {
      rounds++;

      return value;
    } });

    const model = models.getModel("cliproxyapi", "claude-sonnet-5-6");
    assert.ok(model);

    const result = await models.complete(model, {
      systemPrompt: "SECRET-SYSTEM",
      messages: [
        { role: "user", content: "When is the raid?", timestamp: 1 },
        { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "raid_schedule", arguments: {} }], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: 2 },
        { role: "toolResult", toolCallId: "call-1", toolName: "raid_schedule", content: [{ type: "text", text: "Next raid at 8." }], isError: false, timestamp: 3 },
      ],
      tools: [{ name: "raid_schedule", description: "Read raids.", parameters: { type: "object", properties: {} } }],
    }, { reasoningEffort: "medium", maxTokens: OUTPUT_TOKENS });

    assert.equal(result.stopReason, "stop");
    assert.deepEqual(result.content, [{ type: "text", text: "Raids are at 8." }]);
    assert.equal(rounds, 1, "the retry on the fallback is not a second model round");
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.headers.has("Authorization"), false);
    assert.equal(calls.length, 1);
    const input = calls[0]?.input;
    assert.ok(input);
    assert.equal(input.max_tokens, OUTPUT_TOKENS);
    assert.equal(input.reasoning_effort, "low", "a higher level would pass the deadline");
    assert.match(JSON.stringify(input.messages), /call-1/u);
    assert.match(JSON.stringify(input.messages), /Next raid at 8/u);
    assert.match(JSON.stringify(input.tools), /raid_schedule/u);
    assert.equal(Object.hasOwn(input, "model"), false);
    assert.equal(Object.hasOwn(input, "thinking"), false);
  } finally {
    warn.mock.restore();
  }
});

test("a named model that the private route does not serve falls back to the default model", async () => {
  const warn = mock.method(console, "warn", () => undefined);

  try {
    for (const status of [404, 502, "network"] as const) {
      const asked: string[] = [];

      const gateway = {
        fetch: async (request: Request) => {
          const model = decodeModelField(await request.json()).model;
          asked.push(model);

          if (model !== "claude-opus-5-6") return new Response("sonnet answer");

          if (status === "network") throw new Error("network unavailable");

          return new Response("no", { status });
        },
      };

      const models = goModels({ gateway, modelId: "claude-sonnet-5-6", extraModelIds: ["claude-opus-5-6"] });
      const model = models.getModel("cliproxyapi", "claude-opus-5-6");
      assert.ok(model);

      await models.complete(model, { systemPrompt: "s", messages: [{ role: "user", content: "who died first?", timestamp: 1 }] }, { maxTokens: OUTPUT_TOKENS });
      assert.deepEqual(asked, ["claude-opus-5-6", "claude-sonnet-5-6"], `HTTP ${status}`);
    }
  } finally {
    warn.mock.restore();
  }
});

test("a named model network failure cannot change a private-only run or retry after the deadline", async () => {
  for (const privateOnly of [true, false]) {
    const asked: string[] = [];

    const models = goModels({
      modelId: "claude-sonnet-5-6",
      extraModelIds: ["claude-opus-5-6"],
      privateOnly: () => privateOnly,
      deadline: async () => privateOnly ? undefined : 0,
      gateway: {
        fetch: async (request: Request) => {
          asked.push(decodeModelField(await request.json()).model);
          throw new Error("network unavailable");
        },
      },
    });

    const model = models.getModel("cliproxyapi", "claude-opus-5-6");
    assert.ok(model);

    await models.complete(model, { messages: [{ role: "user", content: "test", timestamp: 1 }] }, { maxTokens: OUTPUT_TOKENS });
    assert.deepEqual(asked, ["claude-opus-5-6"]);
  }
});

test("the private roster observer receives text before the final gateway event", { timeout: 5000 }, async () => {
  const stream = liveStream();
  const deltas: string[] = [];
  let received: () => void = () => {};

  const first = new Promise<void>(resolve => { received = resolve; });

  const models = goModels({
    gateway: { fetch: async () => stream.response },
    privateOnly: () => true,
    modelId: "claude-sonnet-5-6",
    replyObserver: () => delta => {
      deltas.push(delta);
      received();
    },
  });

  const model = models.getModel("cliproxyapi", "claude-sonnet-5-6");
  assert.ok(model);
  const pending = models.complete(model, { messages: [{ role: "user", content: "Check the raid", timestamp: 1 }] });

  stream.push(chunkEvent({ role: "assistant", reasoning_content: "Thinking" }));
  stream.push(chunkEvent({ content: '{"reply":"Ready' }));
  await first;
  assert.deepEqual(deltas, ['{"reply":"Ready']);
  stream.push(chunkEvent({ content: '"}' }) + chunkEvent({}, "stop") + "data: [DONE]\n\n");
  stream.close();
  assert.equal((await pending).stopReason, "stop");
  assert.equal(deltas.join(""), '{"reply":"Ready"}');
});

test("fallback telemetry reports selection, refusal, and stream failure with fixed codes and bounded ms, without model or gateway names, and ignores throwing callbacks", async () => {
  const warn = quiet();

  try {
    const events: FallbackTelemetryEvent[] = [];
    const onTelemetry = (entry: FallbackTelemetryEvent) => { events.push(entry); };

    const throwing = () => { throw new Error("telemetry callback failed"); };

    const down = { fetch: async () => new Response("down", { status: 503 }) };
    const okAi = fakeAi();
    const okResponse = await routeChat({ gateway: down, fallback: fallbackOf(okAi.ai), onTelemetry }, post());

    assert.equal(okResponse.status, 200);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event, "model_fallback_selected");
    assert.equal(events[0]?.code, "http_503");
    assert.ok(Number.isInteger(events[0]?.duration_ms) && events[0].duration_ms >= 0 && events[0].duration_ms <= 86_400_000);
    assert.doesNotMatch(JSON.stringify(events), /inkling|default|SECRET/u);

    events.length = 0;
    const refusedAi = fakeAi(async () => new Response("nope", { status: 429 }));
    await assert.rejects(routeChat({ gateway: down, fallback: fallbackOf(refusedAi.ai), onTelemetry }, post()), /fallback model route failed/u);
    assert.deepEqual(events.map(entry => ({ event: entry.event, code: entry.code })), [
      { event: "model_fallback_selected", code: "http_503" },
      { event: "model_fallback_refused", code: "http_429" },
    ]);

    events.length = 0;
    const stream = liveStream();
    const models = goModels({ gateway: down, fallback: fallbackOf(fakeAi(async () => stream.response).ai), modelId: "claude-sonnet-5-6", onFallbackEvent: onTelemetry });
    const model = models.getModel("cliproxyapi", "claude-sonnet-5-6");
    assert.ok(model);
    const pending = models.complete(model, { systemPrompt: "SECRET-SYSTEM", messages: [{ role: "user", content: "SECRET-PROMPT", timestamp: 1 }] }, { maxTokens: OUTPUT_TOKENS });
    stream.push(ECHO_ERROR);
    const result = await pending;
    assert.equal(result.stopReason, "error");
    assert.deepEqual(events.map(entry => ({ event: entry.event, code: entry.code })), [
      { event: "model_fallback_selected", code: "http_503" },
      { event: "model_fallback_stream_failed", code: "stream_error" },
    ]);
    assert.doesNotMatch(JSON.stringify(events), /inkling|default|claude|SECRET/u);

    const throwingOk = await routeChat({ gateway: down, fallback: fallbackOf(fakeAi().ai), onTelemetry: throwing }, post());
    assert.equal(throwingOk.status, 200);
  } finally {
    warn.mock.restore();
  }
});

test("routeChat uses monotonic performance.now for duration telemetry and deadline checks when wall clock jumps", async () => {
  const warn = quiet();
  let wallMs = 1_700_000_000_000;
  let monotonicMs = 5_000;
  const dateNow = mock.method(Date, "now", () => wallMs);
  const perfNow = mock.method(performance, "now", () => monotonicMs);

  try {
    const events: FallbackTelemetryEvent[] = [];
    const { ai, calls } = fakeAi();

    const gateway = {
      fetch: async () => {
        wallMs += 600_000;
        monotonicMs += 45;

        return new Response("down", { status: 503 });
      },
    };

    const response = await routeChat(
      {
        gateway,
        fallback: fallbackOf(ai, 5_000),
        deadline: wallMs + 2_000,
        onTelemetry: entry => { events.push(entry); },
      },
      post(),
    );

    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.options.gateway.requestTimeoutMs, 1_955);
    assert.deepEqual(events, [{ event: "model_fallback_selected", code: "http_503", duration_ms: 45 }]);
  } finally {
    perfNow.mock.restore();
    dateNow.mock.restore();
    warn.mock.restore();
  }
});

test("a stalled named model times out into the default route while preserving caller cancellation and private-only routing", { timeout: 5_000 }, async () => {
  const warn = quiet();

  try {
    const asked: string[] = [];
    const { ai, calls } = fakeAi();
    const late = trackedResponse(200);
    let releaseLate: () => void = () => {};

    const sseAnswer = (text: string) => new Response(
      chunkEvent({ role: "assistant", content: text }) + chunkEvent({}, "stop") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } },
    );

    const models = goModels({
      modelId: "claude-sonnet-5-6",
      extraModelIds: ["claude-opus-5-6"],
      fallback: fallbackOf(ai, 30),
      gateway: {
        fetch: async (request: Request) => {
          const model = decodeModelField(await request.json()).model;
          asked.push(model);

          if (model === "claude-opus-5-6") {
            return new Promise<Response>(resolve => { releaseLate = () => resolve(late.response); });
          }

          return sseAnswer("Default model answered.");
        },
      },
    });

    const opus = models.getModel("cliproxyapi", "claude-opus-5-6");
    assert.ok(opus);

    const started = Date.now();
    const result = await models.complete(opus, { messages: [{ role: "user", content: "Check logs.", timestamp: 1 }] }, { maxTokens: OUTPUT_TOKENS });
    assert.ok(Date.now() - started < 1_000);
    assert.equal(result.stopReason, "stop");
    assert.deepEqual(result.content, [{ type: "text", text: "Default model answered." }]);
    assert.deepEqual(asked, ["claude-opus-5-6", "claude-sonnet-5-6"]);
    assert.equal(calls.length, 0);
    releaseLate();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(late.state.cancelled, true);

    const cancelledAsked: string[] = [];
    const caller = new AbortController();

    const cancelModels = goModels({
      modelId: "claude-sonnet-5-6",
      extraModelIds: ["claude-opus-5-6"],
      fallback: fallbackOf(ai, 5_000),
      gateway: {
        fetch: async (request: Request) => {
          cancelledAsked.push(decodeModelField(await request.json()).model);

          return new Promise<Response>(() => undefined);
        },
      },
    });

    const cancelOpus = cancelModels.getModel("cliproxyapi", "claude-opus-5-6");
    assert.ok(cancelOpus);
    setTimeout(() => caller.abort(new Error("caller stopped")), 15);
    const cancelledResult = await cancelModels.complete(cancelOpus, { messages: [{ role: "user", content: "Check logs.", timestamp: 1 }] }, { maxTokens: OUTPUT_TOKENS, signal: caller.signal });
    assert.equal(cancelledResult.stopReason, "aborted");
    assert.deepEqual(cancelledAsked, ["claude-opus-5-6"]);
    assert.equal(calls.length, 0);

    const privateAsked: string[] = [];

    const privateModels = goModels({
      modelId: "claude-sonnet-5-6",
      extraModelIds: ["claude-opus-5-6"],
      privateOnly: () => true,
      fallback: fallbackOf(ai, 20),
      gateway: {
        fetch: async (request: Request) => {
          privateAsked.push(decodeModelField(await request.json()).model);
          await new Promise(resolve => setTimeout(resolve, 50));

          return sseAnswer("Private opus answered.");
        },
      },
    });

    const privateOpus = privateModels.getModel("cliproxyapi", "claude-opus-5-6");
    assert.ok(privateOpus);
    const privateResult = await privateModels.complete(privateOpus, { messages: [{ role: "user", content: "Check logs.", timestamp: 1 }] }, { maxTokens: OUTPUT_TOKENS });
    assert.equal(privateResult.stopReason, "stop");
    assert.deepEqual(privateResult.content, [{ type: "text", text: "Private opus answered." }]);
    assert.deepEqual(privateAsked, ["claude-opus-5-6"]);
    assert.equal(calls.length, 0);
  } finally {
    warn.mock.restore();
  }
});

test("fallback SSE parser handles CRLF frames, split boundaries, multi-line data, empty named error events, and chunk-split oversize events", async () => {
  const warn = quiet();

  try {
    const down = { fetch: async () => new Response("down", { status: 503 }) };

    const crlfStream = liveStream();
    const crlfAnswer = await routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => crlfStream.response).ai) }, post());
    const crlfPayload = '{"choices":[{"delta":{"content":"crlf"}}]}';
    crlfStream.push(`data: ${crlfPayload}\r`);
    crlfStream.push("\n\r");
    crlfStream.push("\ndata: [DONE]\r\n\r\n");
    crlfStream.close();
    assert.equal(await readAll(crlfAnswer), `data: ${crlfPayload}\n\ndata: [DONE]\n\n`);

    const multiLineStream = liveStream();
    const multiLineAnswer = await routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => multiLineStream.response).ai) }, post());
    multiLineStream.push('data: {"choices":[{"delta":\ndata: {"content":"multi"}}]}\n\n');
    multiLineStream.push('data: {"error":\ndata: {"message":"SECRET-MULTILINE"}}\n\n');
    const multiLineOut = await readAll(multiLineAnswer);
    assert.equal(multiLineOut, 'data: {"choices":[{"delta":\ndata: {"content":"multi"}}]}\n\n' + FIXED_EVENT);
    assert.equal(multiLineStream.state.cancelled, true);

    const emptyErrorStream = liveStream();
    const emptyErrorAnswer = await routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => emptyErrorStream.response).ai) }, post());
    emptyErrorStream.push("event: error\n\n");
    assert.equal(await readAll(emptyErrorAnswer), FIXED_EVENT);
    assert.equal(emptyErrorStream.state.cancelled, true);

    const splitOversizeStream = liveStream();
    const splitOversizeAnswer = await routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => splitOversizeStream.response).ai) }, post());
    splitOversizeStream.push(chunkEvent({ role: "assistant", content: "before" }));
    splitOversizeStream.push(`data: ${"a".repeat(600_000)}`);
    splitOversizeStream.push("b".repeat(600_000));
    assert.equal(await readAll(splitOversizeAnswer), chunkEvent({ role: "assistant", content: "before" }) + FIXED_EVENT);
    assert.equal(splitOversizeStream.state.cancelled, true);

    const maxEventChars = 1_048_576;
    const exactEvent = `data: ${"x".repeat(maxEventChars - 6)}`;
    assert.equal(exactEvent.length, maxEventChars);
    const overEvent = `data: ${"x".repeat(maxEventChars - 5)}`;
    assert.equal(overEvent.length, maxEventChars + 1);

    const runChunked = async (chunks: readonly string[]) => {
      const events: FallbackTelemetryEvent[] = [];
      const stream = liveStream();
      const response = await routeChat({ gateway: down, fallback: fallbackOf(fakeAi(async () => stream.response).ai), onTelemetry: entry => { events.push(entry); } }, post());

      for (const chunk of chunks) stream.push(chunk);
      stream.close();
      const output = await readAll(response);

      return { output, events, cancelled: stream.state.cancelled };
    };

    const exactSingle = await runChunked([`${exactEvent}\n\n`]);
    assert.equal(exactSingle.output, `${exactEvent}\n\n`);
    assert.equal(exactSingle.events.some(entry => entry.event === "model_fallback_stream_failed"), false);

    const exactSplitMid = await runChunked([exactEvent.slice(0, 600_000), `${exactEvent.slice(600_000)}\n\n`]);
    assert.equal(exactSplitMid.output, `${exactEvent}\n\n`);

    const exactSplitBeforeNewline = await runChunked([exactEvent, "\n\n"]);
    assert.equal(exactSplitBeforeNewline.output, `${exactEvent}\n\n`);

    const exactSplitBetweenNewlines = await runChunked([`${exactEvent}\n`, "\n"]);
    assert.equal(exactSplitBetweenNewlines.output, `${exactEvent}\n\n`);

    const exactSplitCrlf = await runChunked([`${exactEvent}\r`, "\n\r", "\n"]);
    assert.equal(exactSplitCrlf.output, `${exactEvent}\n\n`);

    const overSingle = await runChunked([`${overEvent}\n\n`]);
    assert.equal(overSingle.output, FIXED_EVENT);
    assert.ok(overSingle.events.some(entry => entry.event === "model_fallback_stream_failed" && entry.code === "stream_oversize"));

    const overSplit = await runChunked([overEvent.slice(0, 600_000), `${overEvent.slice(600_000)}\n\n`]);
    assert.equal(overSplit.output, FIXED_EVENT);
    assert.ok(overSplit.events.some(entry => entry.event === "model_fallback_stream_failed" && entry.code === "stream_oversize"));

    const hugeComment = `:${"c".repeat(maxEventChars)}`;
    const hugeCommentSingle = await runChunked([`${hugeComment}\ndata: ok\n\n`]);
    const hugeCommentSplit = await runChunked([hugeComment, "\ndata: ok\n\n"]);
    assert.equal(hugeCommentSingle.output, FIXED_EVENT);
    assert.equal(hugeCommentSplit.output, FIXED_EVENT);
    assert.ok(hugeCommentSingle.events.some(entry => entry.event === "model_fallback_stream_failed" && entry.code === "stream_oversize"));
    assert.ok(hugeCommentSplit.events.some(entry => entry.event === "model_fallback_stream_failed" && entry.code === "stream_oversize"));

    const maxComment = `:${"c".repeat(maxEventChars - 1)}`;
    assert.equal(maxComment.length, maxEventChars);
    const maxCommentSingle = await runChunked([`${maxComment}\n\ndata: ok\n\n`]);
    const maxCommentSplit = await runChunked([maxComment, "\n\ndata: ok\n\n"]);
    assert.equal(maxCommentSingle.output, "data: ok\n\n");
    assert.equal(maxCommentSplit.output, "data: ok\n\n");

    const inheritedIdSingle = await runChunked([`id: 1234567\ndata: first\n\n${exactEvent}\n\n`]);
    assert.equal(inheritedIdSingle.output, `id: 1234567\ndata: first\n\nid: 1234567\n${exactEvent}\n\n`);
    assert.equal(inheritedIdSingle.events.some(entry => entry.event === "model_fallback_stream_failed"), false);

    const retryOverSingle = await runChunked([`retry: 123\n${overEvent}\n\n`]);
    const retryOverSplit = await runChunked(["retry: 123\n", `${overEvent}\n\n`]);
    assert.equal(retryOverSingle.output, FIXED_EVENT);
    assert.equal(retryOverSplit.output, FIXED_EVENT);
    assert.ok(retryOverSplit.events.some(entry => entry.event === "model_fallback_stream_failed" && entry.code === "stream_oversize"));
  } finally {
    warn.mock.restore();
  }
});
