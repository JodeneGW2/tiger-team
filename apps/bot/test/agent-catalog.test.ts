import { quietStack } from "./quiet-stack.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { signRunToken } from "@tiger/core/run-token";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { AGENT_TOOLS, rolesOf, toolAccess } from "../src/agent-tool-registry.ts";
import { projectCatalog, withSkillPointer, type ToolGroup } from "../src/agent-catalog.ts";
import { defineContract } from "../src/capabilities/contract.ts";
import { createCartridgeRegistry, defineCartridgeDefinition, type BotCartridgeDefinition } from "../src/cartridges/types.ts";
import { agentToolDefinitions, projectOfflineDefinitions } from "../src/agent-definitions.ts";
import { AGENT_TOOL_GROUPS, toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import type { BotOperation } from "../src/operation-layer.ts";
import { run, runPrepared, runSyncPure, type TestStoreSource } from "./run-effect.ts";
import { boundTools } from "./bound-tools.ts";

const MEMBER = fixtureId("member.m07");

const OFFICER = fixtureId("member.m02");

const named = (name: string): ReadOnlyTextTool => ({
  definition: { type: "function", function: { name, description: `The ${name} test tool.`, parameters: { type: "object", properties: {} } } },
  run: () => Effect.succeed(name),
});

const names = (tools: readonly Pick<ReadOnlyTextTool<Error, unknown>, "definition">[]) => tools.map(tool => tool.definition.function.name);

const discoveryResult = looseStruct({ tools: Schema.Array(looseStruct({ name: Schema.String })) });

async function discovered(env: TestStoreSource, tools: readonly ReadOnlyTextTool<Error, BotOperation>[]): Promise<string[] | undefined> {
  const discovery = boundTools(env, tools).find(tool => tool.definition.function.name === "discover_capabilities");

  return discovery === undefined ? undefined : Schema.decodeUnknownSync(discoveryResult)(JSON.parse(await discovery.run("{}"))).tools.map(tool => tool.name);
}

test("a member gets the member groups in group order, an officer also gets the officer groups, and the registry sets each family", () => {
  const groups: ToolGroup<null>[] = [
    { name: "schedule", audience: "member", tools: () => [named("raid_schedule")] },
    { name: "server", audience: "officer", tools: () => [named("channel_create"), named("list_channels")] },
    { name: "reactions", audience: "member", tools: () => [named("react")] },
  ];

  const member = runSyncPure(projectCatalog(groups, null, { holds: rolesOf("member"), dm: false }));
  const officer = runSyncPure(projectCatalog(groups, null, { holds: rolesOf("officer"), dm: false, audience: "officers" }));

  assert.deepEqual(names(member), ["raid_schedule", "react"]);
  assert.deepEqual(names(officer), ["raid_schedule", "channel_create", "list_channels", "react"]);
  assert.deepEqual(officer.map(tool => tool.access), ["read", "write", "read", "write"]);
  assert.deepEqual(names(runSyncPure(projectCatalog(groups, null, { holds: rolesOf("officer"), dm: false }))), ["raid_schedule", "channel_create", "react"]);
});

test("two groups that give one tool name make the catalog throw, also when only the officer gets the second group", () => {
  const members: ToolGroup<null>[] = [
    { name: "schedule", audience: "member", tools: () => [named("raid_schedule")] },
    { name: "planner", audience: "member", tools: () => [named("raid_schedule")] },
  ];

  const officers: ToolGroup<null>[] = [
    { name: "schedule", audience: "member", tools: () => [named("raid_schedule")] },
    { name: "officer-schedule", audience: "officer", tools: () => [named("raid_schedule")] },
  ];

  assert.throws(() => runSyncPure(projectCatalog(members, null, { holds: rolesOf("member"), dm: false })), /raid_schedule.*schedule and planner/u);
  assert.throws(() => runSyncPure(projectCatalog(officers, null, { holds: rolesOf("officer"), dm: false })), /raid_schedule.*schedule and officer-schedule/u);
  assert.deepEqual(names(runSyncPure(projectCatalog(officers, null, { holds: rolesOf("member"), dm: false }))), ["raid_schedule"], "a member does not get the officer group");
});

test("a tool that the registry lacks makes the catalog throw", () => {
  assert.throws(() => runSyncPure(projectCatalog([{ name: "unknown", audience: "member", tools: () => [named("drop_database")] }], null, { holds: rolesOf("member"), dm: false })), /drop_database.*registry/u);
});

test("officer private reads require a DM or officers-only channel, guild_professions stays open, and no tool is dmOnly", async t => {
  assert.equal(Object.values(AGENT_TOOLS).some(access => "dmOnly" in access), false);

  const groups: ToolGroup<null>[] = [
    { name: "schedule", audience: "member", tools: () => [named("raid_schedule")] },
    { name: "guild-professions", audience: "member", tools: () => [named("guild_professions")] },
    { name: "officer-reads", audience: "officer", tools: () => [named("guild_time_off")] },
  ];

  assert.deepEqual(names(runSyncPure(projectCatalog(groups, null, { holds: rolesOf("officer"), dm: false }))), ["raid_schedule", "guild_professions"]);
  assert.deepEqual(names(runSyncPure(projectCatalog(groups, null, { holds: rolesOf("officer"), dm: false, audience: "public" }))), ["raid_schedule", "guild_professions"]);
  assert.deepEqual(names(runSyncPure(projectCatalog(groups, null, { holds: rolesOf("officer"), dm: false, audience: "members" }))), ["raid_schedule", "guild_professions"]);
  assert.deepEqual(names(runSyncPure(projectCatalog(groups, null, { holds: rolesOf("officer"), dm: false, audience: "officers" }))), ["raid_schedule", "guild_professions", "guild_time_off"]);
  assert.deepEqual(names(runSyncPure(projectCatalog(groups, null, { holds: rolesOf("officer"), dm: true }))), ["raid_schedule", "guild_professions", "guild_time_off"]);
  assert.deepEqual(names(runSyncPure(projectCatalog(groups, null, { holds: rolesOf("member"), dm: true }))), ["raid_schedule", "guild_professions"]);

  const stack = quietStack();
  t.after(() => stack.close());
  const row = { message_id: "700000000000000102", channel_id: "700000000000000103", requester_id: OFFICER, request_text: "x", created_at: stack.now, reference_id: null };
  const publicTools = (await run(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, { holds: rolesOf("officer"), dm: false, audience: "public", intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" })));
  const officerChannelTools = (await run(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, { holds: rolesOf("officer"), dm: false, audience: "officers", intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" })));
  const dmTools = (await run(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, { holds: rolesOf("officer"), dm: true, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" })));

  assert.equal(names(publicTools).includes("guild_time_off"), false);
  assert.equal((await discovered(stack.env, publicTools))?.includes("guild_time_off"), false);
  assert.equal(names(publicTools).includes("read_strategy_post"), true);
  assert.equal(names(publicTools).includes("read_channel_messages"), true);
  assert.equal(names(publicTools).includes("guild_professions"), true);
  assert.equal(names(officerChannelTools).includes("guild_time_off"), true);
  assert.equal((await discovered(stack.env, officerChannelTools))?.includes("guild_time_off"), true);
  assert.equal(names(dmTools).includes("guild_time_off"), true);
  assert.equal((await discovered(stack.env, dmTools))?.includes("guild_time_off"), true);
});

test("each group of the real catalog has its own name", () => {
  const groupNames = AGENT_TOOL_GROUPS.map(group => group.name);

  assert.equal(new Set(groupNames).size, groupNames.length);
});

test("both catalogs offer one source reader with a required handle", () => {
  for (const audience of ["member", "officer"] as const) {
    const readers = agentToolDefinitions(audience).filter(tool => tool.function.name === "read_source");

    assert.equal(readers.length, 1);

    const schema = Schema.decodeUnknownSync(looseStruct({
      type: Schema.Literal("object"),
      additionalProperties: Schema.Literal(false),
      required: Schema.Tuple([Schema.Literal("handle")]),
      properties: Schema.Record(Schema.String, Schema.Unknown),
      anyOf: Schema.optional(Schema.Never),
      oneOf: Schema.optional(Schema.Never),
    }))(readers[0]?.function.parameters);

    assert.deepEqual(Object.keys(schema.properties).sort(), ["handle", "offset", "sheet", "tab"]);
  }
});

test("retired tools stay out of both catalogs", () => {
  assert.equal(AGENT_TOOL_GROUPS.some(group => group.name === "quotes" || group.name === "memory" || group.name === "signups"), false);

  for (const name of ["open_link", "read_file", "guild_rank_policy", "effective_access", "set_prized_item", "cancel_raid_night", "channel_rename", "channel_topic", "channel_move", "unpin_message", "save_quote", "forget_quote", "find_my_macros", "set_my_signup", "set_my_signup_reminders", "search_past_requests", "search_channel_messages", "my_memory", "remember_about_me", "forget_memory"]) {
    assert.equal(Object.hasOwn(AGENT_TOOLS, name), false, name);
    assert.equal(toolAccess(name), undefined, name);
    assert.equal(agentToolDefinitions("member").some(tool => tool.function.name === name), false, name);
    assert.equal(agentToolDefinitions("officer").some(tool => tool.function.name === name), false, name);
  }
});

test("removing any group of the real catalog removes exactly its tools from the list and from discovery, and keeps the order of the rest", async t => {
  const stack = quietStack();
  t.after(() => stack.close());
  const env = { ...stack.env, WEB_SEARCH_ENABLED: "1" };
  const row = { message_id: "700000000000000100", channel_id: "700000000000000101", requester_id: OFFICER, request_text: "x", created_at: stack.now, reference_id: null };
  const parts = (officer: boolean) => ({ holds: rolesOf(officer ? "gm" : "member"), dm: true, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" });

  const full = names((await run(env, toolbox(env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, parts(true)))));
  const member = (await run(env, toolbox(env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), { ...row, requester_id: MEMBER }, parts(false))));

  assert.ok(full.includes("publish_run"));
  assert.deepEqual(names(member), full.filter(name => toolAccess(name)?.who === "member"));
  assert.deepEqual(await discovered(env, member), names(member));

  for (const group of AGENT_TOOL_GROUPS) {
    const alone = names((await run(env, toolbox(env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, parts(true), [group]))));
    const rest = (await run(env, toolbox(env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, parts(true), AGENT_TOOL_GROUPS.filter(other => other !== group))));

    assert.ok(alone.length > 0, `${group.name} gives tools`);
    assert.deepEqual(names(rest), full.filter(name => !alone.includes(name)), group.name);

    if (group.name !== "discovery") assert.deepEqual(await discovered(env, rest), names(rest), `discovery without ${group.name} lists the rest only`);
  }
});

test("the tool API refuses a registered tool that the caller's catalog lacks, and discovery does not list it", async t => {
  const stack = quietStack();
  t.after(() => stack.close());
  const channel = stack.sim.openDm(MEMBER);
  const id = stack.sim.say(channel, MEMBER, "hello");
  await stack.hook(id, channel, MEMBER, "hello", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), id);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: MEMBER, guild: GUILD_ID, channel, dm: true, run: id, exp: Math.floor(Date.now() / 1_000) + 600 });

  const call = async (search: "0" | "1", tool: string) => {
    const request = new Request(`https://tools.test/agent-tools/read/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: crypto.randomUUID(), arguments: JSON.stringify({ query: "molten core attunement" }) }) });
    const response = await runPrepared(stack.env, prepareAgentTool(request, { ...stack.env, WEB_SEARCH_ENABLED: search }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), new Date().toISOString()));
    const body = Schema.decodeUnknownSync(looseStruct({ text: Schema.String, isError: Schema.Boolean }))(await response.json());

    return { status: response.status, body };
  };

  const refused = await call("0", "web_search");

  assert.equal(refused.status, 404);
  assert.equal(refused.body.isError, true);
  assert.equal(stack.toolCalls(id).some(item => item.tool === "web_search"), false, "a refused call leaves no trace");

  const listed = async (search: "0" | "1") => Schema.decodeUnknownSync(discoveryResult)(JSON.parse((await call(search, "discover_capabilities")).body.text)).tools.map(tool => tool.name);

  assert.equal((await listed("0")).includes("web_search"), false);
  assert.equal((await listed("1")).includes("web_search"), true, "discovery lists the tool when the catalog has it");
});

test("the offline contract catalog matches the runtime member and officer catalogs with web search enabled", async t => {
  const stack = quietStack();
  t.after(() => stack.close());
  const env = { ...stack.env, WEB_SEARCH_ENABLED: "1" };
  const row = { message_id: "700000000000000100", channel_id: "700000000000000101", requester_id: OFFICER, request_text: "x", created_at: stack.now, reference_id: null };
  const parts = (officer: boolean) => ({ holds: rolesOf(officer ? "gm" : "member"), dm: true, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" });

  const runtimeMember = (await run(env, toolbox(env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), { ...row, requester_id: MEMBER }, parts(false)))).map(tool => tool.definition);
  const runtimeOfficer = (await run(env, toolbox(env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, parts(true)))).map(tool => tool.definition);
  const offlineMember = agentToolDefinitions("member");
  const offlineOfficer = agentToolDefinitions("officer");
  const registryNames = Object.keys(AGENT_TOOLS).sort((left, right) => left.localeCompare(right));
  const memberRegistryNames = registryNames.filter(name => toolAccess(name)?.who === "member");

  assert.equal(new Set(offlineOfficer.map(tool => tool.function.name)).size, offlineOfficer.length);
  assert.equal(new Set(offlineMember.map(tool => tool.function.name)).size, offlineMember.length);
  assert.deepEqual(offlineOfficer.map(tool => tool.function.name).sort((left, right) => left.localeCompare(right)), registryNames);
  assert.deepEqual(offlineMember.map(tool => tool.function.name).sort((left, right) => left.localeCompare(right)), memberRegistryNames);
  assert.deepEqual(offlineMember, runtimeMember);
  assert.deepEqual(offlineOfficer, runtimeOfficer);
  assert.equal(JSON.stringify(offlineMember), JSON.stringify(runtimeMember));
  assert.equal(JSON.stringify(offlineOfficer), JSON.stringify(runtimeOfficer));
});

test("offline contract projection rejects duplicates, unregistered names and missing registry entries, and reuses the catalog skill suffix", () => {
  const all = Object.keys(AGENT_TOOLS).map(name => named(name).definition);
  const first = all[0];
  assert.ok(first !== undefined);

  assert.throws(() => projectOfflineDefinitions([...all, named("member_ban").definition]), /Duplicate.*member_ban/u);
  assert.throws(() => projectOfflineDefinitions([...all, named("drop_database").definition]), /drop_database.*registry/u);
  assert.throws(() => projectOfflineDefinitions(all.slice(1)), new RegExp(`Missing.*${first.function.name}`, "u"));

  const projected = projectOfflineDefinitions(all).member;
  const memberFromCatalog = runSyncPure(projectCatalog([{ name: "all", audience: "member", tools: () => Object.keys(AGENT_TOOLS).map(named) }], null, { holds: rolesOf("member"), dm: true }));
  assert.deepEqual(projected, memberFromCatalog.map(tool => tool.definition));
  assert.deepEqual(withSkillPointer(named("find_member").definition), memberFromCatalog.find(tool => tool.definition.function.name === "find_member")?.definition);
});

test("the model sees the same input bounds as event, news, reminder, application and history tools", () => {
  const tools = agentToolDefinitions("officer");
  const parameters = (name: string) => tools.find(tool => tool.function.name === name)?.function.parameters;

  for (const [name, field, max] of [
    ["guild_crafts", "query", 120], ["create_work_order", "recipe", 200],
    ["create_run", "title", 120], ["forever_news", "query", 100], ["remind_me", "when", 60],
    ["remind_me", "text", 2000], ["remind_me", "timeZone", 64],
    ["conversation", "query", 200], ["read_channel_context", "query", 200],
  ] as const) {
    const advertised = Schema.Struct({ properties: Schema.Struct({ [field]: Schema.Struct({ maxLength: Schema.Literal(max) }) }) });
    assert.ok(Option.isSome(Schema.decodeUnknownOption(advertised)(parameters(name))), name);
  }

  for (const [name, required, maximum] of [
    ["recipe_materials", ["recipe"], 1000], ["create_work_order", ["recipe", "materials"], 20],
  ] as const) {
    const schema = Schema.Struct({ required: Schema.Array(Schema.String), properties: Schema.Struct({
      quantity: Schema.Struct({ type: Schema.Literal("integer"), minimum: Schema.Literal(1), maximum: Schema.Literal(maximum) }),
    }) });

    assert.deepEqual(Schema.decodeUnknownSync(schema)(parameters(name)).required, required);
  }

  for (const name of ["conversation", "earlier_answers"]) {
    const schema = Schema.Struct({ default: Schema.optional(Schema.Never), additionalProperties: Schema.optional(Schema.Literal(false)) });
    assert.ok(Option.isSome(Schema.decodeUnknownOption(schema)(parameters(name))), name);
  }

  Schema.decodeUnknownSync(Schema.Struct({ properties: Schema.Struct({ question: Schema.Struct({ anyOf: Schema.Tuple([Schema.Struct({ maxLength: Schema.Literal(40) }), Schema.Struct({ type: Schema.Literal("integer"), maximum: Schema.Literal(40) })]) }) }) }))(parameters("application_stats"));

  for (const [name, maximum] of [["conversation", 30], ["earlier_answers", 40]] as const) {
    Schema.decodeUnknownSync(Schema.Struct({ properties: Schema.Struct({
      before: Schema.Struct({ pattern: Schema.Literal("^\\d{17,20}$") }),
      limit: Schema.Struct({ type: Schema.Literal("integer"), maximum: Schema.Literal(maximum) }),
    }) }))(parameters(name));
  }
});

test("read_skill advertises bounded names and references and requires a selection", () => {
  const tool = agentToolDefinitions("member").find(entry => entry.function.name === "read_skill");

  const ids = (limit: number) => {
    const id = Schema.Struct({ type: Schema.Literal("string"), maxLength: Schema.Literal(limit) });

    return Schema.Struct({ anyOf: Schema.Tuple([id, Schema.Struct({ type: Schema.Literal("array"), items: id, minItems: Schema.optional(Schema.Literal(0)), maxItems: Schema.Literal(8) })]) });
  };

  Schema.decodeUnknownSync(Schema.Struct({
    minProperties: Schema.Literal(1), additionalProperties: Schema.Literal(false),
    properties: Schema.Struct({ names: ids(41), references: ids(83) }),
  }))(tool?.function.parameters);
});

test("defineCartridgeDefinition and createCartridgeRegistry().with enforce member and officer access audiences", () => {
  const memberAccess = { access: "read", who: "member", where: "anywhere", private: true } as const;
  const officerAccess = { access: "read", who: "officer", where: "officers", private: true } as const;
  const raidLeadAccess = { access: "read", who: "raid_lead", where: "officers", private: true } as const;

  const makeContract = (name: string, access: typeof memberAccess | typeof officerAccess | typeof raidLeadAccess) => defineContract({
    name,
    description: `Synthetic contract for ${name}.`,
    access,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    input: Schema.Struct({}),
    output: Schema.Struct({ ok: Schema.Boolean }),
    failure: Schema.Struct({ error: Schema.String }),
    annotations: { readOnly: true },
  });

  const officerTool = makeContract("synthetic_officer_tool", officerAccess);
  const memberTool = makeContract("synthetic_member_tool", memberAccess);
  const raidLeadTool = makeContract("synthetic_raid_lead_tool", raidLeadAccess);

  assert.throws(() => defineCartridgeDefinition({
    id: "bad-member-cartridge",
    audience: "member",
    contracts: [officerTool] as const,
    access: { synthetic_officer_tool: officerAccess } as const,
    progress: { synthetic_officer_tool: "Checking." } as const,
  }), /audience member.*non-member tool synthetic_officer_tool/u);

  assert.throws(() => defineCartridgeDefinition({
    id: "bad-officer-cartridge",
    audience: "officer",
    contracts: [memberTool] as const,
    access: { synthetic_member_tool: memberAccess } as const,
    progress: { synthetic_member_tool: "Checking." } as const,
  }), /audience officer.*member tool synthetic_member_tool/u);

  const rawBadMember: BotCartridgeDefinition = {
    id: "raw-bad-member",
    audience: "member",
    contracts: [officerTool],
    access: { synthetic_officer_tool: officerAccess },
    progress: { synthetic_officer_tool: "Checking." },
  };

  const rawBadOfficer: BotCartridgeDefinition = {
    id: "raw-bad-officer",
    audience: "officer",
    contracts: [memberTool],
    access: { synthetic_member_tool: memberAccess },
    progress: { synthetic_member_tool: "Checking." },
  };

  assert.throws(() => createCartridgeRegistry().with(rawBadMember), /audience member.*non-member tool synthetic_officer_tool/u);
  assert.throws(() => createCartridgeRegistry().with(rawBadOfficer), /audience officer.*member tool synthetic_member_tool/u);

  const validMember = defineCartridgeDefinition({
    id: "valid-member-cartridge",
    audience: "member",
    contracts: [memberTool] as const,
    access: { synthetic_member_tool: memberAccess } as const,
    progress: { synthetic_member_tool: "Checking." } as const,
  });

  const validOfficer = defineCartridgeDefinition({
    id: "valid-officer-cartridge",
    audience: "officer",
    contracts: [raidLeadTool] as const,
    access: { synthetic_raid_lead_tool: raidLeadAccess } as const,
    progress: { synthetic_raid_lead_tool: "Checking." } as const,
  });

  const registry = createCartridgeRegistry().with(validMember).with(validOfficer);
  assert.deepEqual(registry.definitions.map(item => item.id), ["valid-member-cartridge", "valid-officer-cartridge"]);
});

test("withSkillPointer filters officer skills out of member tool descriptions", () => {
  const officerSkillCatalog = [
    { name: "secret-officer-playbook", description: "Officer guidance.", tools: ["find_member"], uses: [], body: "Officer body", audience: "officer" as const },
  ];

  const memberDef = withSkillPointer(named("find_member").definition, "member", officerSkillCatalog);
  const officerDef = withSkillPointer(named("find_member").definition, "officer", officerSkillCatalog);

  assert.doesNotMatch(memberDef.function.description ?? "", /secret-officer-playbook/u);
  assert.match(officerDef.function.description ?? "", /Skill: secret-officer-playbook \(read_skill\)\.$/u);

  assert.doesNotMatch(withSkillPointer(named("guild_time_off").definition, "member").function.description ?? "", /Skill:/u);
  assert.match(withSkillPointer(named("guild_time_off").definition, "officer").function.description ?? "", /Skill: .* \(read_skill\)\.$/u);
});
