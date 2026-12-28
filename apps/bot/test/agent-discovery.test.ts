import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { test } from "node:test";
import { looseStruct } from "@tiger/core/schema";
import { signRunToken } from "@tiger/core/run-token";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { capabilityDiscoveryTool } from "../src/agent-discovery.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { AGENT_TOOLS, rolesOf, toolAccess } from "../src/agent-tool-registry.ts";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, strictFields } from "../src/capabilities/contract.ts";
import {
  CapabilityCatalog,
  discoverCapabilities,
  discoverCapabilitiesContract,
  toolSummary,
} from "../src/capabilities/discovery.ts";
import { COMMAND_DEFINITIONS, OFFICER_PERMISSION } from "../src/commands.ts";
import { DISCORD_STRING_OPTION_TYPE } from "../src/capabilities/command-types.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { boundTools } from "./bound-tools.ts";
import { run as runTestEffect, runPrepared, runCapability as run, runPure } from "./run-effect.ts";


const toolEntry = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  access: Schema.Literals(["read", "write"]),
  resultPrivacy: Schema.Literals(["private_to_the_caller", "no_private_result_data"]),
});

const MEMBER_CALLER = { holds: rolesOf("member"), dm: false } as const;

const catalogResult = looseStruct({
  note: Schema.String,
  commandFieldGuide: looseStruct({
    defaults: looseStruct({ required: Schema.Boolean, autocomplete: Schema.Boolean }),
    permissions: Schema.Record(Schema.String, Schema.String),
  }),
  commands: Schema.Array(looseStruct({
    name: Schema.String,
    description: Schema.String,
    contexts: Schema.Array(Schema.Finite),
    default_member_permissions: Schema.optional(Schema.String),
    options: Schema.optional(Schema.Array(looseStruct({ name: Schema.String, type: Schema.Finite, description: Schema.String, required: Schema.optional(Schema.Boolean), max_length: Schema.optional(Schema.Finite) }))),
  })),
  tools: Schema.Array(toolEntry),
});

async function callerTools(officer: boolean, audience?: "public" | "members" | "officers") {
  const stack = quietStack();
  const row = { message_id: "700000000000000100", channel_id: "700000000000000101", requester_id: fixtureId(officer ? "member.m02" : "member.m07"), request_text: "x", created_at: stack.now, reference_id: null };
  const tools = (await runTestEffect(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, { holds: rolesOf(officer ? "officer" : "member"), dm: false, audience: audience ?? (officer ? "officers" : undefined), intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" })));
  stack.close();

  return boundTools(stack.env, tools);
}

async function readCatalog(officer: boolean) {
  const tools = await callerTools(officer);
  const discovery = tools.find(tool => tool.definition.function.name === "discover_capabilities");
  assert.ok(discovery, "the caller has discover_capabilities");

  return { tools, discovery, catalog: Schema.decodeUnknownSync(catalogResult, strictFields)(JSON.parse(await discovery.run("{}"))) };
}

test("/away discovery returns its exact contexts and when option from command registration", async () => {
  const { catalog } = await readCatalog(false);
  const away = catalog.commands.find(command => command.name === "away");
  assert.ok(away);
  assert.deepEqual(away.contexts, [0, 1]);
  assert.deepEqual(away.options, [{
    type: DISCORD_STRING_OPTION_TYPE,
    name: "when",
    description: "In your own words, for example \"out next Tuesday\". Leave empty to type dates.",
    max_length: 500,
  }]);
  assert.equal(away.options?.[0] && "required" in away.options[0], false, "an omitted required flag has Discord's default false");
  assert.equal(catalog.commandFieldGuide.defaults.required, false);
});

test("/raid ready discovery requires a boss and works in any channel and in a DM", async () => {
  const { catalog } = await readCatalog(false);
  const raid = catalog.commands.find(command => command.name === "raid");
  assert.ok(raid);
  assert.deepEqual(raid.contexts, [0, 1]);
  const ready = raid.options?.find(option => option.name === "ready");
  assert.deepEqual(ready?.options, [{
    type: DISCORD_STRING_OPTION_TYPE,
    name: "boss",
    description: "Boss plan you read.",
    required: true,
    autocomplete: true,
  }]);
});

test("discovery lists seven member commands and adds only the officer command for officers", async () => {
  const { catalog } = await readCatalog(false);

  assert.deepEqual(catalog.commands.map(command => command.name), ["raid", "away", "me", "loot", "craft", "ah", "events"]);
  assert.equal(catalog.commands.some(command => ["ask", "schedule", "profile", "battleground"].includes(command.name)), false);
  assert.deepEqual((await readCatalog(true)).catalog.commands.map(command => command.name), ["raid", "away", "me", "loot", "craft", "ah", "events", "officer"]);
});

test("the command catalog is exactly the caller-accessible registration definitions", async () => {
  for (const officer of [false, true]) {
    const { catalog } = await readCatalog(officer);
    const expected = COMMAND_DEFINITIONS.filter(command => officer || !("default_member_permissions" in command));
    assert.deepEqual(catalog.commands, expected);
    assert.equal(new Set(catalog.commands.map(command => command.description)).size, expected.length, "command descriptions are distinct");
    assert.ok(catalog.commands.every(command => command.description.trim() !== ""));
  }

  const officer = await readCatalog(true);
  const command = officer.catalog.commands.find(item => item.name === "officer");
  assert.equal(command?.default_member_permissions, OFFICER_PERMISSION);
  assert.match(officer.catalog.commandFieldGuide.permissions[OFFICER_PERMISSION] ?? "", /Manage Events.*current officer or the GM/u);
});

test("the tool catalog represents every actual caller tool, including discovery, without input schemas", async () => {
  for (const officer of [false, true]) {
    const { tools, catalog } = await readCatalog(officer);

    const expected = tools.map(tool => {
      const { name, description } = tool.definition.function;
      const access = toolAccess(name);
      assert.ok(access);

      return { name, description: toolSummary(description ?? ""), access: access.access, resultPrivacy: access.private ? "private_to_the_caller" : "no_private_result_data" };
    });

    assert.deepEqual(catalog.tools, expected);
    assert.ok(catalog.tools.some(tool => tool.name === "discover_capabilities"));
    assert.equal(new Set(catalog.tools.map(tool => tool.name)).size, tools.length);
    assert.ok(catalog.tools.every(tool => tool.description.trim() !== ""));
    assert.doesNotMatch(JSON.stringify(catalog.tools), /"parameters"|"properties"|"additionalProperties"/u);
  }
});

test("list_channels discovery does not promise positions that its result omits", async () => {
  const { catalog } = await readCatalog(true);
  const listed = catalog.tools.find(tool => tool.name === "list_channels");
  assert.ok(listed);
  assert.match(listed.description, /IDs, types and parent category IDs/u);
  assert.doesNotMatch(listed.description, /positions/u);
});

test("members get no officer command or officer tools; officers get their complete catalog", async () => {
  const member = await readCatalog(false);
  const officer = await readCatalog(true);

  assert.equal(member.catalog.commands.some(command => command.name === "officer"), false);
  assert.equal(member.catalog.tools.some(tool => ["channel_create", "list_channels", "member_ban"].includes(tool.name)), false);
  assert.equal(officer.catalog.commands.some(command => command.name === "officer"), true);
  assert.ok(officer.catalog.tools.some(tool => tool.name === "channel_create" && tool.access === "write"));
  assert.ok(officer.catalog.tools.some(tool => tool.name === "list_channels" && tool.access === "read"));
  const publicOfficerDiscovery = (await callerTools(true, "public")).find(tool => tool.definition.function.name === "discover_capabilities");
  assert.ok(publicOfficerDiscovery !== undefined);
  const publicOfficerCatalog = Schema.decodeUnknownSync(catalogResult, strictFields)(JSON.parse(await publicOfficerDiscovery.run("{}")));
  assert.equal(publicOfficerCatalog.tools.some(tool => tool.name === "list_channels"), false);
  assert.equal(toolAccess("discover_capabilities")?.access, "read");
  assert.equal(toolAccess("discover_capabilities")?.who, "member");
});

test("catalog construction runs no other tool", async () => {
  const tools = await callerTools(false);
  let calls = 0;

  const probes = tools.map(tool => ({ ...tool, run: () => Effect.sync(() => {
    calls += 1;

    return "unexpected";
  }) }));

  const result = Schema.decodeUnknownSync(catalogResult, strictFields)(JSON.parse(await runPure(capabilityDiscoveryTool(MEMBER_CALLER, () => probes).run("{}"))));

  assert.equal(calls, 0);
  assert.equal(result.tools.length, tools.length);
  assert.equal(result.commands.length, COMMAND_DEFINITIONS.length - 1);
});

test("the officer catalog stays under the tool result size limit, with short tool summaries", async () => {
  const { catalog } = await readCatalog(true);

  const size = new TextEncoder().encode(JSON.stringify(catalog)).length;

  assert.ok(size < 50_000, `Officer catalog uses ${size} bytes. Limit is 50,000 bytes.`);
  assert.ok(catalog.tools.every(tool => tool.description.length <= 80));
  assert.equal(toolSummary("Read the raid plan. Then mark it."), "Read the raid plan.");
  assert.equal(toolSummary("x".repeat(300)).length, 80);
});

test("discovery preserves command bytes and rejects unregistered fields on nested options", async () => {
  const { discovery } = await readCatalog(true);
  const reply = JSON.parse(await discovery.run("{}"));
  const decode = Schema.decodeUnknownSync(discoverCapabilitiesContract.output);

  assert.equal(JSON.stringify(decode(reply).commands), JSON.stringify(COMMAND_DEFINITIONS));

  const loot = decode(reply).commands.find(command => command.name === "loot");
  assert.ok(loot && "options" in loot && loot.options);
  const legendary = loot.options.find(option => option.name === "legendary");
  assert.ok(legendary && "options" in legendary && legendary.options);
  const raid = legendary.options.find(option => option.name === "raid");
  assert.ok(raid && "autocomplete" in raid);
  assert.equal(raid.autocomplete, true);

  reply.commands[0].options[0].internal = "not part of command registration";
  assert.throws(() => decode(reply), { name: "SchemaError" });
});

test("discover_capabilities pins definition bytes, ignores raw chat arguments, stays lazy, and preserves faults and routing", async t => {
  const registered: ReadOnlyTextTool[] = [{
    definition: { type: "function", function: { name: "forever_news", description: "Read news. Extra sentence.", parameters: { type: "object", properties: {} } } },
    run: () => Effect.succeed("unexpected"),
  }];

  const tool = capabilityDiscoveryTool(MEMBER_CALLER, () => registered);

  registered.push(
    { definition: { type: "function", function: { name: "my_loot", description: "", parameters: { type: "object", properties: {} } } }, run: () => Effect.succeed("unexpected") },
    tool,
  );

  const baseline = await runPure(tool.run("{}"));

  for (const raw of ["", "not json", "null", "[]", JSON.stringify({ extra: 1, officer: true })]) {
    assert.equal(await runPure(tool.run(raw)), baseline, raw);
  }

  const parsed = JSON.parse(baseline);
  assert.deepEqual(Object.keys(parsed), ["note", "commandFieldGuide", "commands", "tools", "blocked"]);
  assert.deepEqual(Schema.decodeUnknownSync(catalogResult, strictFields)(parsed).tools, [
    { name: "forever_news", description: "Read news.", access: "read", resultPrivacy: "no_private_result_data" },
    { name: "my_loot", description: "", access: "read", resultPrivacy: "private_to_the_caller" },
    { name: "discover_capabilities", description: toolSummary(tool.definition.function.description ?? ""), access: "read", resultPrivacy: "no_private_result_data" },
  ]);

  const unknownTool = capabilityDiscoveryTool(MEMBER_CALLER, () => [{
    definition: { type: "function", function: { name: "missing_tool", description: "Nope.", parameters: { type: "object", properties: {} } } },
    run: () => Effect.succeed("unexpected"),
  }]);

  await assert.rejects(runPure(unknownTool.run("{}")), { name: "Error", message: "The tool missing_tool is not in the registry of the agent tools." });

  for (const fault of [new Error("synthetic catalog fault"), new LeaseLost("lease lost")]) {
    const broken = capabilityDiscoveryTool(MEMBER_CALLER, () => {
      throw fault;
    });

    await assert.rejects(runPure(broken.run("{}")), error => error === fault);
  }

  const stack = quietStack();

  t.after(() => stack.close());

  const member = fixtureId("member.m07");
  const channel = stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, "what can you do");
  await stack.hook(runId, channel, member, "what can you do", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), runId);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: member, guild: GUILD_ID, channel, dm: true, run: runId, exp: Math.floor(Date.now() / 1_000) + 600 });

  const post = (family: "read" | "write", callId: string, args: string) => new Request(`https://tools.test/agent-tools/${family}/discover_capabilities`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ callId, arguments: args }),
  });

  const apiRead = await runPrepared(stack.env, prepareAgentTool(post("read", "call-read", JSON.stringify({ officer: true })), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  const apiBody = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }))(await apiRead.json());
  assert.equal(apiRead.status, 200);
  assert.equal(apiBody.isError, false);
  const apiCatalog = Schema.decodeUnknownSync(catalogResult, strictFields)(JSON.parse(apiBody.text));
  assert.equal(apiCatalog.commands.some(command => command.name === "officer"), false);
  assert.equal(apiCatalog.tools.some(entry => entry.name === "channel_create"), false);

  const apiWrite = await runPrepared(stack.env, prepareAgentTool(post("write", "call-write", "{}"), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  assert.equal(apiWrite.status, 403);

  const emptyRead = await runPrepared(stack.env, prepareAgentTool(post("read", "call-r", "{}"), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  assert.equal(emptyRead.status, 200);
});

test("discovery reads the catalog once and preserves direct validation and service faults", async () => {
  assert.equal(discoverCapabilities.contract, discoverCapabilitiesContract);
  assert.deepEqual(discoverCapabilitiesContract.access, AGENT_TOOLS.discover_capabilities);
  assert.deepEqual(discoverCapabilitiesContract.annotations, { readOnly: true, destructive: false, idempotent: true, openWorld: false });

  let listedReads = 0;

  const tool = capabilityDiscoveryTool(MEMBER_CALLER, () => {
    listedReads += 1;

    return [{
      definition: { type: "function", function: { name: "forever_news", description: "Read news.", parameters: { type: "object", properties: {} } } },
      run: () => Effect.succeed("unexpected"),
    }];
  });

  assert.equal(listedReads, 0);

  await runPure(tool.run("not json"));
  assert.equal(listedReads, 1);

  const guide = {
    commandTypes: { "1": "slash_command" },
    optionTypes: { "3": "string" },
    integrationTypes: { "0": "server_installation" },
    contexts: { "0": "server_channel" },
    defaults: { required: false, autocomplete: false, default_member_permissions: "no extra Discord permission" },
    permissions: {},
    limits: "limits",
  };

  let serviceReads = 0;

  const services = Context.make(CapabilityCatalog, {
    blocked: [],
    commands: COMMAND_DEFINITIONS,
    commandFieldGuide: guide,
    tools: () => Effect.sync(() => {
      serviceReads += 1;

      return [
        { name: "forever_news", description: "First. Second." },
        { name: "my_loot" },
      ];
    }),
  });

  const viaRun = await run(discoverCapabilities, {}, services);
  assert.ok(Result.isSuccess(viaRun));
  assert.equal(JSON.stringify(viaRun.success.commands), JSON.stringify(COMMAND_DEFINITIONS));
  assert.deepEqual(viaRun.success.tools, [
    { name: "forever_news", description: "First.", access: "read", resultPrivacy: "no_private_result_data" },
    { name: "my_loot", description: "", access: "read", resultPrivacy: "private_to_the_caller" },
  ]);
  assert.equal(serviceReads, 1);

  for (const invalid of [{ extra: 1 }, null]) {
    const badRun = await run(discoverCapabilities, invalid, services);
    assert.ok(Result.isFailure(badRun) && badRun.failure instanceof InvalidInput && badRun.failure.capability === "discover_capabilities");
  }

  assert.equal(serviceReads, 1, "invalid direct input must not read the catalog");

  const unregistered = Context.make(CapabilityCatalog, {
    blocked: [],
    commands: [],
    commandFieldGuide: guide,
    tools: () => Effect.succeed([{ name: "unregistered_tool" }]),
  });

  await assert.rejects(run(discoverCapabilities, {}, unregistered), { message: "The tool unregistered_tool is not in the registry of the agent tools." });

  for (const fault of [new Error("catalog fault"), new LeaseLost("catalog lease lost")]) {
    const broken = Context.make(CapabilityCatalog, {
      blocked: [],
      commands: [],
      commandFieldGuide: guide,
      tools: () => Effect.promise(() => Promise.reject(fault)),
    });

    await assert.rejects(run(discoverCapabilities, {}, broken), error => error === fault);
  }

  const encodeOutput = Schema.encodeUnknownSync(discoverCapabilitiesContract.output, strictFields);
  assert.throws(() => encodeOutput({ ...viaRun.success, extra: true }), Schema.isSchemaError);
});
