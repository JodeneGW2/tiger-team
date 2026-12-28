import assert from "node:assert/strict";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { BOT_RUN_BACKSTOP, type PiBotService } from "@tiger/core/pi-bot";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { AGENT_DOWN, runAgent } from "../src/agent-request.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { CHANNEL, fakePi, loopFixture, MEMBER, NOW, REQUEST } from "./bot-loop-fixture.ts";
import { run as runEffect, runExit } from "./run-effect.ts";

const MARKER = "SECRET_AGENT_FAILURE_MARKER_882";

const SNOWFLAKE = "987654321098765433";

const TOKEN = "tok_live_secret_agent_551";

function rejectingPi(error: Error): PiBotService {
  return {
    async startBot() {
      throw error;
    },
    async pollBot() {
      return { status: "done", text: "unused" };
    },
    async completeBotTool() {
      return { status: "accepted" };
    },
    async abortBot() {
      return true;
    },
  };
}

function captureWarnings() {
  const warnings: string[] = [];
  const original = console.warn;

  console.warn = (...args: readonly unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };

  return {
    warnings,
    restore: () => {
      console.warn = original;
    },
  };
}

test("runAgent falls back to AGENT_DOWN and logs only safe structured fields when startBot rejects", async t => {
  const f = loopFixture({
    pi: rejectingPi(new Error(`pi failure ${MARKER} id=${SNOWFLAKE} token=${TOKEN}`)),
  });

  t.after(() => f.close());
  f.startRequest();
  const captured = captureWarnings();
  t.after(captured.restore);

  const answer = await runEffect(
    f.env,
    runAgent(
      f.env,
      withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()),
      { message_id: REQUEST, requester_id: MEMBER, channel_id: CHANNEL, created_at: NOW, request_text: "What changed?", reference_id: null },
      { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } },
    ),
  );

  assert.equal(answer.text, AGENT_DOWN);
  assert.equal(answer.capped, false);
  assert.deepEqual(captured.warnings, [
    JSON.stringify({
      event: "bot_agent_failed",
      operation: "agent-request.runTrackedAgent",
      failure: "unknown",
    }),
  ]);

  const joined = captured.warnings.join("\n");

  for (const secret of [MARKER, SNOWFLAKE, TOKEN, REQUEST]) {
    assert.ok(!joined.includes(secret), `warning leaked ${secret}`);
  }
});

test("runAgent logs bot_agent_tool_api_unconfigured without message_id when secret is absent", async t => {
  const f = loopFixture({ pi: fakePi([]).service });
  t.after(() => f.close());
  f.startRequest();
  const captured = captureWarnings();
  t.after(captured.restore);

  const env = { ...f.env, AGENT_RUN_TOKEN_SECRET: undefined };

  const answer = await runEffect(
    env,
    runAgent(
      env,
      withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()),
      { message_id: REQUEST, requester_id: MEMBER, channel_id: CHANNEL, created_at: NOW, request_text: "What changed?", reference_id: null },
      { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } },
    ),
  );

  assert.equal(answer.text, AGENT_DOWN);
  assert.deepEqual(captured.warnings, [
    JSON.stringify({
      event: "bot_agent_tool_api_unconfigured",
    }),
  ]);
  assert.ok(!captured.warnings.join("\n").includes(REQUEST));
});

test("runAgent lets LeaseLost escape without emitting bot_agent_failed", async t => {
  const lost = new LeaseLost(`lease lost ${MARKER}`);
  const f = loopFixture({ pi: rejectingPi(lost) });
  t.after(() => f.close());
  f.startRequest();
  const captured = captureWarnings();
  t.after(captured.restore);

  const exit = await runExit(
    f.env,
    runAgent(
      f.env,
      withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()),
      { message_id: REQUEST, requester_id: MEMBER, channel_id: CHANNEL, created_at: NOW, request_text: "What changed?", reference_id: null },
      { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } },
    ),
  );

  assert.ok(Exit.isFailure(exit));
  const squashed = Cause.squash(exit.cause);
  assert.ok(squashed === lost || (squashed instanceof Error && squashed.cause === lost));
  assert.ok(!captured.warnings.some(line => line.includes("bot_agent_failed")));
});

test("runAgent logs classified failure codes, reports defects, and does not mask crashes behind earlier reactions", async t => {
  const f = loopFixture({
    pi: rejectingPi(new Error(`network connection lost ${MARKER}`)),
  });

  t.after(() => f.close());
  f.startRequest();
  f.database.prepare(
    "INSERT INTO bot_effects (effect_key, request_id, call_id, kind, channel_id, member_id, target_message_id, status, payload, reserved_at) VALUES ('react-key-1', ?, 'react-before-crash', 'react', ?, ?, ?, 'pending', '{\"emoji\":\"👍\"}', ?)",
  ).run(REQUEST, CHANNEL, MEMBER, REQUEST, NOW);

  const captured = captureWarnings();
  t.after(captured.restore);

  const answer = await runEffect(
    f.env,
    runAgent(
      f.env,
      withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()),
      { message_id: REQUEST, requester_id: MEMBER, channel_id: CHANNEL, created_at: NOW, request_text: "What changed?", reference_id: null },
      { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } },
    ),
  );

  assert.equal(answer.text, AGENT_DOWN);
  assert.equal(answer.reaction, undefined);
  assert.deepEqual(captured.warnings, [
    JSON.stringify({
      event: "bot_agent_failed",
      operation: "agent-request.runTrackedAgent",
      failure: "network",
    }),
  ]);
  assert.ok(!captured.warnings.join("\n").includes(MARKER));
});

test("runAgent reports defects through DefectTelemetry when the agent pipeline dies", async t => {
  const defect = new Error(`network connection lost ${MARKER}`);

  const dyingPi: PiBotService = {
    startBot() {
      throw defect;
    },
    async pollBot() {
      return { status: "done", text: "unused" };
    },
    async completeBotTool() {
      return { status: "accepted" };
    },
    async abortBot() {
      return true;
    },
  };

  const f = loopFixture({ pi: dyingPi });
  t.after(() => f.close());
  f.startRequest();

  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: readonly unknown[]) => {
    errors.push(args.map(String).join(" "));
  };

  t.after(() => { console.error = originalError; });

  const captured = captureWarnings();
  t.after(captured.restore);

  const answer = await runEffect(
    f.env,
    runAgent(
      f.env,
      withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()),
      { message_id: REQUEST, requester_id: MEMBER, channel_id: CHANNEL, created_at: NOW, request_text: "What changed?", reference_id: null },
      { start: Date.now(), budget: { ...BOT_RUN_BACKSTOP, elapsedMs: 120_000 } },
    ),
  );

  assert.equal(answer.text, AGENT_DOWN);
  assert.ok(errors.some(line => line.includes('"outcome":"defect"') && line.includes('"failure":"network"')));
  assert.ok(!errors.join("\n").includes(MARKER));
});
