import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { RUN_TOKEN_SECONDS, signRunToken, type RunClaims } from "@tiger/core/run-token";
import { looseStruct } from "@tiger/core/schema";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { botOperationLayer } from "../src/operation-layer.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { GuildFactsStore } from "../src/stores/guild-facts-store.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { run as runTestEffect, runLayer } from "./run-effect.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";

const MEMBER = fixtureId("member.m07");

const decodeToolResponse = Schema.decodeUnknownSync(looseStruct({ text: Schema.String, isError: Schema.Boolean }));

const READ_FAULT_TEXT = JSON.stringify({
  error: "The tool did not return data because of a fault in the bot. This says nothing about the server. Call it once more. If it fails again, say what you could not check and what you did check.",
});

const failing = (cause: unknown) => () => Effect.fail(new D1Failed({ operation: "synthetic.facts", cause }));

const failingFacts = (cause: unknown) => GuildFactsStore.of({
  readRaidOverview: failing(cause),
  readRosterCounts: failing(cause),
  readNamedMemberSource: failing(cause),
  readActiveCharactersForMembers: failing(cause),
  readOfficerApplicationCounts: failing(cause),
  readMemberWindow: failing(cause),
  readRosterPage: failing(cause),
  readCaller: failing(cause),
  isDmChannel: failing(cause),
  readCallerRank: failing(cause),
  readMainCharacter: failing(cause),
  isFoundingMember: failing(cause),
});

test("a D1Failed from a store gives the same tool error as before", async t => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});

  const stack = quietStack();

  t.after(() => stack.close());

  const channel = stack.sim.openDm(MEMBER);
  const id = stack.sim.say(channel, MEMBER, "synthetic question");
  await stack.hook(id, channel, MEMBER, "synthetic question", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), id);

  const row = { message_id: id, channel_id: channel, requester_id: MEMBER, request_text: "synthetic question", created_at: stack.now, reference_id: null };
  const transport = withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit());

  const tools = await runTestEffect(stack.env, toolbox(stack.env, transport, row, { holds: rolesOf("member"), dm: true, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: row.request_text }));
  const factsTool = tools.find(item => item.definition.function.name === "guild_facts");
  assert.ok(factsTool);

  const claims: RunClaims = { v: 1, requester: MEMBER, guild: GUILD_ID, channel, dm: true, run: id, exp: Math.floor(Date.now() / 1_000) + RUN_TOKEN_SECONDS };
  const token = await signRunToken(RUN_TOKEN_SECRET, claims);

  const callWith = async (cause: unknown) => {
    const request = new Request("https://tools.test/agent-tools/read/guild_facts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId: crypto.randomUUID(), arguments: JSON.stringify({ topic: "roster" }) }),
    });

    const program = await prepareAgentTool(request, stack.env, transport, new Date().toISOString());
    const response = await runLayer(Layer.merge(botOperationLayer(stack.env), Layer.succeed(GuildFactsStore, failingFacts(cause))), program);

    return { status: response.status, ...decodeToolResponse(await response.json()) };
  };

  const locked = await callWith(new Error("D1_ERROR: database is locked"));
  assert.equal(locked.status, 200);
  assert.equal(locked.isError, true);
  assert.equal(locked.text, READ_FAULT_TEXT);

  const lost = await callWith(new LeaseLost("The run is closed."));
  assert.equal(lost.status, 409);
  assert.equal(lost.isError, true);
  assert.equal(lost.text, JSON.stringify({ error: "The run is closed." }));
});
