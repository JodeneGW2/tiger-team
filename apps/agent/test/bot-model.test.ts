import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { botRunState } from "@tiger/core/pi-bot";
import { looseStruct } from "@tiger/core/schema";
import { agentWorker, botCaller } from "./modules.ts";

const decodeBotRunState = Schema.decodeUnknownSync(botRunState, { onExcessProperty: "error" });

const INKLING = "@cf/thinkingmachines/inkling-2-small";

const decodeReceipt = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literals(["accepted", "conflict", "invalid-request"]) }));

const gatewayBody = Schema.Struct({
  model: Schema.String,
  reasoning_effort: Schema.optional(Schema.Unknown),
  tools: Schema.optional(Schema.Array(looseStruct({ function: looseStruct({ name: Schema.String }) }))),
});

const decodeGatewayBody = Schema.decodeUnknownSync(gatewayBody);

const decodeCalls = Schema.decodeUnknownSync(Schema.Struct({ calls: Schema.Finite }));

const FAKE_AI = `import { WorkerEntrypoint } from "cloudflare:workers";
let calls = 0;
export class FakeAi extends WorkerEntrypoint {
  async run() { calls += 1; return new Response("no", { status: 500 }); }
}
export default { fetch: () => Response.json({ calls }) };`;

function answer(text: string): Response {
  const chunk = { id: "t", object: "chat.completion.chunk", created: 0, model: "m" };
  const first = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] };
  const last = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };

  return new Response(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
}

test("a run that names claude-opus-5-6 uses it with its level, offers only its tools, and falls back to the default model when the route does not serve it", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-model-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const seen: (typeof gatewayBody.Type)[] = [];
  let down = false;
  let opusRefused = false;

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      ...agentWorker(),
      compatibilityFlags: ["nodejs_compat", "nodejs_compat_do_not_populate_process_env", "enable_abortsignal_rpc"],
      bindings: { MODEL_ID: "claude-sonnet-5-6", MODEL_FALLBACK_ID: INKLING, MODEL_FALLBACK_GATEWAY: "default", MODEL_FALLBACK_TIMEOUT_MS: "1000" },
      serviceBindings: {
        AI: { name: "fake-ai", entrypoint: "FakeAi" },
        MODEL_GATEWAY: async (request: Request) => {
          const body = decodeGatewayBody(await request.json());
          seen.push(body);

          if (down) return new Response("tunnel down", { status: 502 });

          const refused = opusRefused && body.model === "claude-opus-5-6";

          return refused ? new Response("unknown model", { status: 404 }) : answer("Pull looks fine.");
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
    const tool = { name: "pull_card", description: "Read the pull.", parameters: { type: "object", properties: {}, additionalProperties: false } };
    const base = { actorId: "live-pulls", system: "Analyze the pull.", prompt: "Pull 1.", model: "claude-opus-5-6", thinking: "high", budget: { modelRounds: 4, toolCalls: 4, elapsedMs: 30_000 }, tools: [tool] };

    const finish = async (requestId: string) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const state = decodeBotRunState(await call("poll", { requestId }));

        if (state.status !== "running") return state;
        await new Promise(resolve => setTimeout(resolve, 25));
      }

      throw new Error("The run did not end.");
    };

    assert.equal(decodeReceipt(await call("start", { ...base, requestId: "system-opus-1" })).status, "accepted");
    assert.deepEqual(await finish("system-opus-1"), { status: "done", text: "Pull looks fine." });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.model, "claude-opus-5-6", "the run names its model");
    assert.equal(seen[0]?.reasoning_effort, "high", "the run names its level");
    assert.deepEqual(seen[0]?.tools?.map(item => item.function.name), ["pull_card"], "the model sees only the tools of the request");

    const { model: _model, thinking: _thinking, ...plain } = base;
    assert.equal(decodeReceipt(await call("start", { ...plain, requestId: "system-default-1" })).status, "accepted");
    await finish("system-default-1");
    assert.equal(seen[1]?.model, "claude-sonnet-5-6");

    opusRefused = true;
    assert.equal(decodeReceipt(await call("start", { ...base, requestId: "system-opus-refused" })).status, "accepted");
    assert.deepEqual(await finish("system-opus-refused"), { status: "done", text: "Pull looks fine." });
    assert.deepEqual(seen.slice(2).map(item => item.model), ["claude-opus-5-6", "claude-sonnet-5-6"]);
    assert.deepEqual(await (await fakeAi.fetch("https://fake-ai/")).json(), { calls: 0 }, "the private route answered: no outage fallback");

    down = true;
    assert.equal(decodeReceipt(await call("start", { ...base, requestId: "system-opus-2" })).status, "accepted");
    assert.equal((await finish("system-opus-2")).status, "unanswered");
    assert.deepEqual(seen.slice(4, 6).map(item => item.model), ["claude-opus-5-6", "claude-sonnet-5-6"]);
    assert.ok(decodeCalls(await (await fakeAi.fetch("https://fake-ai/")).json()).calls >= 1, "the outage fallback was asked");

    down = false;
    opusRefused = false;
    const before = seen.length;
    assert.equal(decodeReceipt(await call("start", { ...base, thinking: "medium", requestId: "system-opus-medium" })).status, "accepted");
    await finish("system-opus-medium");
    assert.deepEqual([seen[before]?.model, seen[before]?.reasoning_effort], ["claude-opus-5-6", "medium"]);

    assert.equal(decodeReceipt(await call("start", { ...base, requestId: "system-other-1", model: "gpt-9" })).status, "invalid-request");
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
