import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import type { BotToolResult, PiBotService } from "@tiger/core/pi-bot";
import { runPiTools } from "@tiger/core/pi-tools-client";
import { D1Failed } from "../src/stores/d1.ts";
import { runPure } from "./run-effect.ts";

const tool = (name: string, run: () => Effect.Effect<string, D1Failed>) => ({
  definition: { type: "function" as const, function: { name, description: "Synthetic read tool.", parameters: { type: "object", properties: {} } } },
  access: "read" as const,
  run,
});

test("the core loop runs Effect tools and a D1Failed from one becomes the plain tool error text", async () => {
  const results: BotToolResult[] = [];

  const service: PiBotService = {
    async startBot() { return { status: "accepted" }; },
    async pollBot() {
      if (results.length === 2) return { status: "done", text: "done" };

      return { status: "running", calls: [
        { callId: "bad", name: "synthetic_failing_read", arguments: "{}", index: 0 },
        { callId: "good", name: "synthetic_ok_read", arguments: "{}", index: 1 },
      ].filter(call => !results.some(result => result.callId === call.callId)) };
    },
    async completeBotTool(input) { results.push(input);

      return { status: "accepted" };
    },
    async abortBot() { return true; },
  };

  const output = await runPure(runPiTools(service, "request-1", "caller-1", { messages: [] }, {
    tools: [
      tool("synthetic_failing_read", () => Effect.fail(new D1Failed({ operation: "synthetic.read", cause: new Error("D1_ERROR: database is locked") }))),
      tool("synthetic_ok_read", () => Effect.succeed(JSON.stringify({ ok: true }))),
    ],
  }));

  assert.equal(output.response, "done");
  assert.deepEqual(results.map(result => [result.callId, result.isError, result.text]), [
    ["bad", true, JSON.stringify({ error: "The read tool did not return data. Ask for the missing detail." })],
    ["good", false, JSON.stringify({ ok: true })],
  ]);
});
