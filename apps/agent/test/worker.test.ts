import assert from "node:assert/strict";
import { OUTPUT_TOKENS } from "@tiger/core/text-model";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { BOT_RUN_MODEL } from "@tiger/core/pi-bot";
import { forcesTools, goModels } from "../src/models.ts";
import { operation, submission } from "../src/requests.ts";
import { workerModules } from "./modules.ts";

const decodeSubmissionSync = Schema.decodeUnknownSync(submission, strictFields);

const decodeSubmissionOption = Schema.decodeUnknownOption(submission, strictFields);

const decodeOperationOption = Schema.decodeUnknownOption(operation, strictFields);

const decodeReceipt = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("accepted"), accepted: Schema.Boolean }));

const decodeDone = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("done"), text: Schema.Literal("READY") }));

const decodeSent = Schema.decodeUnknownSync(Schema.Struct({ model: Schema.Literal("opencode-go/glm-5.3-flash"), max_tokens: Schema.Literal(OUTPUT_TOKENS) }));

const decodeHistory = Schema.decodeUnknownSync(Schema.Struct({ messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })) }));

test("request boundaries reject invalid keys, empty prompts and added fields", () => {
  const valid = { conversation: "guild-user", operationId: "event-1", prompt: " Help " };
  assert.equal(decodeSubmissionSync(valid).prompt, "Help");
  assert.equal(Option.isSome(decodeSubmissionOption({ ...valid, conversation: "../other" })), false);
  assert.equal(Option.isSome(decodeSubmissionOption({ ...valid, prompt: " " })), false);
  assert.equal(Option.isSome(decodeSubmissionOption({ ...valid, prompt: "x".repeat(16001) })), false);
  assert.equal(Option.isSome(decodeSubmissionOption({ ...valid, admin: true })), false);
  assert.equal(Option.isSome(decodeOperationOption({ conversation: "ok", operationId: "" })), false);
});

test("the private proxy model preserves GLM limits and image support", () => {
  const config = { gateway: { fetch: async () => new Response("unused") }, modelId: "opencode-go/glm-5.3-flash" };
  const model = goModels(config).getModel("cliproxyapi", "opencode-go/glm-5.3-flash");
  assert.ok(model);
  assert.equal(model.contextWindow, 1000000);
  assert.equal(model.maxTokens, 131072);
  assert.deepEqual(model.input, ["text", "image"]);
});

test("Opus on the proxy reads images and takes each level by its name, and GLM keeps its own map", () => {
  const config = { gateway: { fetch: async () => new Response("unused") }, modelId: "opencode-go/glm-5.3-flash", extraModelIds: [BOT_RUN_MODEL] };
  const models = goModels(config);

  const opus = models.getModel("cliproxyapi", BOT_RUN_MODEL);
  assert.ok(opus);
  assert.deepEqual(opus.input, ["text", "image"]);
  assert.deepEqual(opus.thinkingLevelMap, { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null });

  const glm = models.getModel("cliproxyapi", "opencode-go/glm-5.3-flash");
  assert.ok(glm);
  assert.notEqual(glm.thinkingLevelMap?.medium, "medium", "the default model keeps the GLM level map");
});

test("Claude models on the proxy get no forced tool choice", () => {
  assert.equal(forcesTools("opencode-go/glm-5.3-flash"), true);
  assert.equal(forcesTools("claude-sonnet-5-6"), false);
  assert.equal(forcesTools("opencode-go/claude-haiku-5-5"), false);
});

test("private RPC stores a submission once and keeps it after restart", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls: string[] = [];

  const options = convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      name: "agent",
      modules: workerModules(),
      compatibilityDate: "2026-10-16",
      compatibilityFlags: ["nodejs_compat", "nodejs_compat_do_not_populate_process_env"],
      bindings: {
        MODEL_ID: "opencode-go/glm-5.3-flash",
      },
      durableObjects: { CONVERSATIONS: { className: "TigerConversation", useSQLite: true } },
      serviceBindings: { MODEL_GATEWAY: async (request: Request) => {
        assert.equal(request.url, "http://model-gateway.internal/v1/chat/completions");
        assert.equal(request.headers.has("Authorization"), false);
        const body = await request.text();
        calls.push(body);
        const chunk = { id: "test", object: "chat.completion.chunk", created: 0, model: "glm-5.3-flash" };
        const first = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "READY" }, finish_reason: null }] };
        const last = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };

        return new Response(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      } },
      outboundService: async () => { throw new Error("Public model access is closed."); },
    }, {
      name: "caller",
      modules: true,
      compatibilityDate: "2026-10-16",
      serviceBindings: { AGENT: "agent" },
      script: `export default {
        async fetch(request, env) {
          const input = await request.json();
          const method = new URL(request.url).pathname;
          if (method === "/submit") return Response.json(await env.AGENT.submit(input));
          if (method === "/result") return Response.json(await env.AGENT.result(input));
          return Response.json(await env.AGENT.ready());
        }
      };`,
    }],
  });

  let runtime = new Miniflare(options);

  try {
    const agent = await runtime.getWorker("agent");
    assert.equal((await agent.fetch("https://private.test/")).status, 404);
    let caller = await runtime.getWorker("caller");
    const input = { conversation: "guild-user", operationId: "event-1", prompt: "Reply READY." };
    const request = () => ({ method: "POST", body: JSON.stringify(input) });
    const resultRequest = () => ({ method: "POST", body: JSON.stringify({ conversation: input.conversation, operationId: input.operationId }) });
    const first = decodeReceipt(await (await caller.fetch("https://test/submit", request())).json());
    assert.equal(first.accepted, true);
    decodeDone(await (await caller.fetch("https://test/result", resultRequest())).json());
    const duplicate = decodeReceipt(await (await caller.fetch("https://test/submit", request())).json());
    assert.equal(duplicate.accepted, false);
    assert.equal(calls.length, 1);
    decodeSent(JSON.parse(calls[0] ?? "null"));
    await runtime.dispose();
    runtime = new Miniflare(options);
    caller = await runtime.getWorker("caller");
    decodeDone(await (await caller.fetch("https://test/result", resultRequest())).json());
    const recovered = decodeReceipt(await (await caller.fetch("https://test/submit", request())).json());
    assert.equal(recovered.accepted, false);
    assert.equal(calls.length, 1);

    const followUp = { ...input, operationId: "event-2", prompt: "What did you say?" };
    const next = decodeReceipt(await (await caller.fetch("https://test/submit", { method: "POST", body: JSON.stringify(followUp) })).json());
    assert.equal(next.accepted, true);
    decodeDone(await (await caller.fetch("https://test/result", { method: "POST", body: JSON.stringify({ conversation: followUp.conversation, operationId: followUp.operationId }) })).json());
    const history = decodeHistory(JSON.parse(calls[1] ?? "null"));
    assert.deepEqual(history.messages.filter(message => message.role !== "system"), [
      { role: "user", content: "Reply READY." },
      { role: "assistant", content: "READY" },
      { role: "user", content: "What did you say?" },
    ]);
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
