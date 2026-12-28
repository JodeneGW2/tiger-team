import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";
import { signRunToken } from "@tiger/core/run-token";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runPrepared } from "./run-effect.ts";

const OFFICER = fixtureId("member.m02");

const SECRET = "Zorvane Quill";

const failureLine = Schema.Struct({ event: Schema.Literal("agent_tool_failed"), run: Schema.String, tool: Schema.String, failure: Schema.String, retry_after_ms: Schema.optional(Schema.Finite) });

async function failedCall(stack: Stack, transport: typeof fetch): Promise<string[]> {
  const channel = stack.sim.openDm(OFFICER);
  const id = stack.sim.say(channel, OFFICER, "hello");
  await stack.hook(id, channel, OFFICER, "hello", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), id);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: OFFICER, guild: GUILD_ID, channel, dm: true, run: id, exp: Math.floor(Date.now() / 1_000) + 600 });
  const request = new Request("https://tools.test/agent-tools/read/list_channels", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: crypto.randomUUID(), arguments: "{}" }) });
  const logged: string[] = [];
  const warn = console.warn;
  console.warn = (line: string) => { logged.push(line); };

  try {
    const response = await runPrepared(stack.env, prepareAgentTool(request, stack.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), new Date().toISOString()));
    assert.equal(Schema.decodeUnknownSync(looseStruct({ isError: Schema.Boolean }))(await response.json()).isError, true, "the call failed");
  } finally {
    console.warn = warn;
  }

  return logged.filter(line => line.includes("agent_tool_failed"));
}

test("a failed tool call logs a fixed failure code, never the error text", async t => {
  const stack = quietStack();
  t.after(() => stack.close());

  const cases = [
    { failure: "network", error: new Error(`fetch failed while reading the messages of ${SECRET}`) },
    { failure: "database:constraint", error: new Error(`D1_ERROR: SQLITE_CONSTRAINT: UNIQUE constraint failed: members.display_name = ${SECRET}`) },
    { failure: "unknown", error: new Error(`${SECRET} said something the bot could not read`) },
  ];

  for (const item of cases) {
    const lines = await failedCall(stack, async () => { throw item.error; });

    assert.equal(lines.length, 1, item.failure);
    assert.equal(lines.some(line => line.includes("Zorvane")), false, `${item.failure}: no error text in the log`);
    assert.deepEqual(Schema.decodeUnknownSync(failureLine, strictFields)(JSON.parse(lines[0] ?? "")).failure, item.failure);
  }
});

test("a long Discord rate limit logs its status code and the wait, and no error text", async t => {
  const stack = quietStack();
  t.after(() => stack.close());

  const limited: typeof fetch = async () => new Response(JSON.stringify({ message: `You are being rate limited, ${SECRET}.`, retry_after: 45, global: false }), { status: 429, headers: { "content-type": "application/json", "retry-after": "45" } });
  const lines = await failedCall(stack, limited);

  assert.equal(lines.length, 1);
  assert.deepEqual(Schema.decodeUnknownSync(failureLine, strictFields)(JSON.parse(lines[0] ?? "")), { ...Schema.decodeUnknownSync(failureLine, strictFields)(JSON.parse(lines[0] ?? "")), failure: "discord_http_429", retry_after_ms: 45_000 });
  assert.equal(lines[0]?.includes("Zorvane"), false);
});
