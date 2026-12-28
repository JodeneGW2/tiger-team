import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import * as Schema from "effect/Schema";
import { fileURLToPath, URL } from "node:url";
import { agentBundle } from "../scripts/agent-config.ts";
import { workerModules } from "./modules.ts";

const decodeStatus = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.String }));

const SECRETS = [
  "SECRET-PROMPT",
  "123456789012345678",
  "private.example",
  "SECRET-REPLY",
  "Ragnaros",
  "SECRET-REQUEST",
  "@cf/thinkingmachines/inkling-2-small",
  "SECRET-GATEWAY-NAME",
];

test("the agent sends only allowlisted telemetry for a failed RPC, a fallback decision, and a finished run", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-pi-sentry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sent: string[] = [];
  let gatewayCalls = 0;

  const runtime = new Miniflare(convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      name: "agent",
      modules: workerModules().map(module => ({ ...module, path: fileURLToPath(new URL(module.path.slice(5), agentBundle)) })),
      compatibilityDate: "2026-10-16",
      compatibilityFlags: ["nodejs_compat", "nodejs_compat_do_not_populate_process_env", "enable_abortsignal_rpc"],
      bindings: {
        MODEL_ID: "claude-sonnet-5-6",
        MODEL_FALLBACK_ID: "@cf/thinkingmachines/inkling-2-small",
        MODEL_FALLBACK_GATEWAY: "SECRET-GATEWAY-NAME",
        MODEL_FALLBACK_TIMEOUT_MS: "5000",
        SENTRY_DSN: "https://0123456789abcdef0123456789abcdef@sentry.test/1",
        SENTRY_ENVIRONMENT: "local",
        SENTRY_RELEASE: "20261213T120000Z-0123456789ab",
      },
      durableObjects: { BOT_RUNS: { className: "BotRun", useSQLite: true } },
      serviceBindings: {
        MODEL_GATEWAY: async () => {
          gatewayCalls += 1;

          return new Response("down", { status: 503 });
        },
        AI: { name: "fake-ai", entrypoint: "FakeAi" },
      },
      outboundService: async (request: Request) => {
        if (new URL(request.url).hostname !== "sentry.test") throw new Error("Public access is closed.");
        sent.push(await request.text());

        return new Response("{}");
      },
    }, {
      name: "fake-ai",
      modules: true,
      compatibilityDate: "2026-10-16",
      compatibilityFlags: ["enable_abortsignal_rpc"],
      script: `import { WorkerEntrypoint } from "cloudflare:workers";
      export class FakeAi extends WorkerEntrypoint {
        async run() {
          const chunk = { id: "one", object: "chat.completion.chunk", created: 0, model: "@cf/thinkingmachines/inkling-2-small" };
          const body = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "SECRET-REPLY about Ragnaros." }, finish_reason: "stop" }] };
          return new Response("data: " + JSON.stringify(body) + "\\n\\ndata: [DONE]\\n\\n", { headers: { "Content-Type": "text/event-stream" } });
        }
      }
      export default { fetch() { return new Response("ok"); } };`,
    }, {
      name: "caller",
      modules: true,
      compatibilityDate: "2026-10-16",
      serviceBindings: { AGENT: "agent" },
      script: `export default { async fetch(request, env) {
        const path = new URL(request.url).pathname;
        try {
          if (path === "/test") return Response.json(await env.AGENT.result({ conversation: "SECRET-REQUEST", operationId: "one" }));
          const input = await request.json();
          return Response.json(path === "/start" ? await env.AGENT.startBot(input) : await env.AGENT.pollBot(input));
        } catch {
          return Response.json({ failed: true });
        }
      } };`,
    }],
  }));

  try {
    const caller = await runtime.getWorker("caller");
    const call = async (path: string, value: Schema.Json) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();
    const requestId = "req-SECRET-REQUEST";

    assert.deepEqual(await call("test", {}), { failed: true });
    await call("start", { requestId, actorId: "member", mode: "agent", codemode: false, system: "Answer.", prompt: "SECRET-PROMPT ping <@123456789012345678> at https://private.example/x?token=abc", tools: [] });

    for (let attempt = 0; attempt < 150; attempt++) {
      if (decodeStatus(await call("poll", { requestId })).status !== "running") break;
      await delay(50);
    }

    const sentAll = () => sent.join("\n");

    for (let attempt = 0; attempt < 50 && !(sentAll().includes('"type":"event"') && sentAll().includes("agent_run_finished") && sentAll().includes("model_fallback_selected")); attempt++) await delay(100);
    const all = sentAll();

    assert.ok(gatewayCalls >= 1, "the primary gateway was attempted");
    assert.ok(all.includes('"type":"event"'), "the failed RPC reaches the transport");
    assert.ok(all.includes("model_fallback_selected"), "the fallback selection reaches the transport as a log");
    assert.ok(all.includes("http_503"), "the fallback selection carries the fixed outage code");
    assert.ok(all.includes("agent_run_finished"), "the run summary reaches the transport as a log");
    assert.ok(all.includes('"environment":"local"') && all.includes('"release":"20261213T120000Z-0123456789ab"'), "the release and the environment are set");
    assert.match(all, /"code_file":"worker\.js","debug_id":"[a-f0-9-]{36}"/u);
    assert.equal(all.includes('"transaction"'), false, "the trace header names no transaction");

    for (const secret of SECRETS) assert.equal(all.includes(secret), false, `${secret} never leaves the Worker`);
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
