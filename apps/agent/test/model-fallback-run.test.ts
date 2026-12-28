import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { botRunState } from "@tiger/core/pi-bot";
import { agentWorker, botCaller } from "./modules.ts";

const decodeBotRunState = Schema.decodeUnknownSync(botRunState, { onExcessProperty: "error" });

const INKLING = "@cf/thinkingmachines/inkling-2-small";

const decodeReceipt = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literals(["accepted", "conflict", "invalid-request"]) }));

const decodeAiCalls = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  model: Schema.String,
  input: Schema.Struct({
    messages: Schema.Array(Schema.Unknown),
    stream: Schema.optional(Schema.Boolean),
    tools: Schema.optional(Schema.Array(Schema.Unknown)),
    max_tokens: Schema.Finite,
    reasoning_effort: Schema.String,
  }),
  gateway: Schema.Struct({
    id: Schema.String,
    skipCache: Schema.Literal(true),
    collectLog: Schema.Literal(false),
    retries: Schema.Struct({ maxAttempts: Schema.Literal(1) }),
    requestTimeoutMs: Schema.Finite,
    metadata: Schema.Struct({ feature: Schema.Literal("model-fallback") }),
  }),
  returnRawResponse: Schema.Literal(true),
})));

const decodeGatewayMessages = Schema.decodeUnknownSync(Schema.Struct({ messages: Schema.Array(Schema.Struct({ role: Schema.String })) }));

function toolCallStream(): Response {
  const chunk = { id: "test", object: "chat.completion.chunk", created: 0, model: "model" };
  const delta = { role: "assistant", tool_calls: [{ index: 0, id: "model-read-1", type: "function", function: { name: "raid_schedule", arguments: "{}" } }] };
  const events = [{ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] }, { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }];

  return new Response(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
}

const FAKE_AI = `import { WorkerEntrypoint } from "cloudflare:workers";
const calls = [];
export class FakeAi extends WorkerEntrypoint {
  async run(model, input, options) {
    calls.push({ model, input, gateway: options.gateway, returnRawResponse: options.returnRawResponse });
    const chunk = { id: "t", object: "chat.completion.chunk", created: 0, model: "glm" };
    const first = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "Next raid is at 8 (fallback)." }, finish_reason: null }] };
    const last = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
    return new Response("data: " + JSON.stringify(first) + "\\n\\ndata: " + JSON.stringify(last) + "\\n\\ndata: [DONE]\\n\\n", { headers: { "Content-Type": "text/event-stream" } });
  }
}
export default { fetch: () => Response.json(calls) };`;

test("a private route outage after a tool result finishes on the fallback with the tool run once", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-fallback-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let primaryCalls = 0;
  let down = false;

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      compatibilityFlags: ["nodejs_compat", "nodejs_compat_do_not_populate_process_env", "enable_abortsignal_rpc"],
      bindings: { MODEL_ID: "claude-sonnet-5-6", MODEL_FALLBACK_ID: INKLING, MODEL_FALLBACK_GATEWAY: "default", MODEL_FALLBACK_TIMEOUT_MS: "1000" },
      serviceBindings: {
        AI: { name: "fake-ai", entrypoint: "FakeAi" },
        MODEL_GATEWAY: async (request: Request) => {
          assert.equal(request.headers.has("Authorization"), false);
          const body = decodeGatewayMessages(await request.json());
          primaryCalls++;

          if (down) return new Response("tunnel down", { status: 502 });

          return body.messages.some(message => message.role === "tool") ? new Response("tunnel down", { status: 503 }) : toolCallStream();
        },
      },
      outboundService: async () => { throw new Error("Public model access is closed."); },
    }, {
      name: "fake-ai", modules: true, compatibilityDate: "2026-10-16", compatibilityFlags: ["enable_abortsignal_rpc"], script: FAKE_AI,
    }, botCaller],
  });

  const runtime = new Miniflare(options);

  try {
    const caller = await runtime.getWorker("caller");
    const fakeAi = await runtime.getWorker("fake-ai");
    const call = async (path: string, value: Schema.Json) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();
    const recorded = async () => decodeAiCalls(await (await fakeAi.fetch("https://fake-ai/")).json());

    assert.deepEqual(await call("ready", {}), { model: "claude-sonnet-5-6", gatewayBound: true, fallbackModel: INKLING, tools: "bot-scoped-reads" });

    const input = { requestId: "answer-fallback-1", actorId: "member-1", system: "Use the raid tool.", prompt: "When is the raid?", mode: "agent", codemode: false, budget: { modelRounds: 2, toolCalls: 4, elapsedMs: 30_000 }, tools: [{ name: "raid_schedule", description: "Read raids.", parameters: { type: "object", properties: {}, additionalProperties: false } }] };
    assert.equal(decodeReceipt(await call("start", input)).status, "accepted");
    const requested = new Set<string>();
    let finished: typeof botRunState.Type | undefined;

    for (let attempt = 0; attempt < 200 && !finished; attempt++) {
      const state = decodeBotRunState(await call("poll", { requestId: input.requestId }));

      if (state.status === "running") {
        for (const pending of state.calls) {
          requested.add(pending.callId);
          await call("complete", { requestId: input.requestId, callId: pending.callId, text: '[{"title":"Next raid at 8"}]', isError: false });
        }
      } else {
        finished = state;
      }

      await new Promise(resolve => setTimeout(resolve, 25));
    }

    assert.deepEqual(finished, { status: "done", text: "Next raid is at 8 (fallback).", limit: "rounds" });
    assert.equal(requested.size, 1, "the bot read ran once: the model retry did not ask for it again");
    assert.equal(primaryCalls, 2);
    const seen = await recorded();
    assert.equal(seen.length, 1, "one fallback call for the second round");
    assert.equal(seen[0]?.model, INKLING);
    assert.equal(seen[0]?.gateway.id, "default");
    assert.ok((seen[0]?.gateway.requestTimeoutMs ?? 0) > 0 && (seen[0]?.gateway.requestTimeoutMs ?? 0) <= 120_000, "the first-data limit follows the run budget");
    assert.match(JSON.stringify(seen[0]?.input.messages), /Next raid at 8/u, "the fallback got the stored tool result");
    assert.match(JSON.stringify(seen[0]?.input.messages), /model-read-1/u);
    assert.match(JSON.stringify(seen[0]?.input.messages), /Use the raid tool/u);
    assert.doesNotMatch(JSON.stringify(seen[0]?.input.messages), /cache_control/u);
    assert.equal(seen[0]?.input.stream, true);
    assert.equal(seen[0]?.input.tools, undefined, "the backup receives no tools on the last round");

    down = true;

    for (const selection of [{}, { model: "claude-opus-5-6" }]) {
      const requestId = `private-only-${selection.model ?? "default"}`;
      const priorCalls: number = primaryCalls;
      assert.equal(decodeReceipt(await call("start", { ...input, ...selection, requestId, privateModelOnly: true })).status, "accepted");
      let state = decodeBotRunState(await call("poll", { requestId }));

      for (let attempt = 0; attempt < 200 && state.status === "running"; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 25));
        state = decodeBotRunState(await call("poll", { requestId }));
      }

      assert.deepEqual(state, { status: "unanswered" });
      assert.equal(primaryCalls - priorCalls, 1);
      assert.equal((await recorded()).length, 1);
    }

    const image = { requestId: "image-1", actorId: "member-1", system: "Describe images.", question: "What is this?", image: "data:image/png;base64,AAAA" };
    assert.deepEqual(await call("image", image), { status: "failed" });
    assert.equal((await recorded()).length, 1, "a text model cannot describe an image");
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
