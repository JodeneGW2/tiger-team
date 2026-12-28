import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { NAMES, openFixture, UPLOAD } from "./core/addon-fixture.ts";
import { legendaryMemberInput, legendaryOfficerInput } from "@tiger/core/legendary-input";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { lootGearOfficerTools, lootGearTools } from "../src/cartridges/loot-gear/runtime.ts";
import { type WithDb, runCapability as run, runPure, runFake } from "./run-effect.ts";

import type { RequestEnv } from "../src/bot-requests.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { chatTool } from "../src/capabilities/chat-tool.ts";
import { InvalidInput, strictFields } from "../src/capabilities/contract.ts";
import {
  LegendaryMember, LegendaryOfficer, LegendaryReads,
  legendaryChainsAction, manageLegendaryChainAction, myLegendaryAction,
  type LegendaryMemberInput, type LegendaryMemberJobs, type LegendaryMemberResult,
  type LegendaryOfficerInput, type LegendaryOfficerJobs, type LegendaryOfficerResult,
  type LegendaryReadJobs, type LegendaryReadQuery, type LegendaryReadResult,
} from "../src/capabilities/legendary.ts";
import type { Call } from "../src/capabilities/tool-call.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-12-15T12:00:00.000Z";

const MEMBER = "300000000000000002";

const COPY = "1:Synthetic-slot:266151:1";

const INSTALL = "install-1234567890abcdef";

const DENIED = JSON.stringify({ error: "Only current officers and the GM can do this. Nothing was changed." });

const UNAVAILABLE = JSON.stringify({ error: "The Legendary command is unavailable here." });

const READ_MISSING = JSON.stringify({ error: "I couldn't find that Legendary list." });

const READ_INVALID = JSON.stringify({ error: "Give a raid number or page number." });

const MEMBER_CHOICE = JSON.stringify({ error: "Give action status, join, leave, confirm_invite, confirm_void, declare, non_receipt or confirm_transfer. Nothing was changed." });

const MEMBER_INVALID = JSON.stringify({ error: "Give the action and, when it needs one, the copy key or record number." });

const OFFICER_CHOICE = JSON.stringify({ error: "Give action publish, change, retire, invite, holder_void, non_receipt, writer_lost, transfer, transfer_impossible, check, import or activate. Nothing was changed." });

const OFFICER_INVALID = JSON.stringify({ error: "Give the Legendary action and its required details." });

const unexpected = (): never => assert.fail("unexpected job");


const readServices = (read: LegendaryReadJobs["read"]) => Context.make(LegendaryReads, { read });

const memberServices = (
  member: LegendaryMemberJobs["member"],
  keyFor: (call: Call) => Effect.Effect<string> = call => Effect.succeed(`member-${call?.id ?? "none"}`),
) => (call: Call) => Context.make(LegendaryMember, { callKey: () => keyFor(call), member });

const blockedMember = Context.make(LegendaryMember, { callKey: unexpected, member: unexpected });

const officerServices = (
  overrides: Partial<Omit<LegendaryOfficerJobs, "callKey">> = {},
  keyFor: (call: Call) => Effect.Effect<string> = call => Effect.succeed(`key-${call?.id ?? "none"}`),
) => (call: Call) => Context.make(LegendaryOfficer, {
  officer: () => Effect.succeed(true),
  callKey: () => keyFor(call),
  legendary: { officer: unexpected, notify: unexpected },
  ...overrides,
});

const blockedOfficer = Context.make(LegendaryOfficer, {
  officer: unexpected,
  callKey: unexpected,
  legendary: { officer: unexpected, notify: unexpected },
});

const SAMPLE_READ: LegendaryReadResult = {
  chain: { id: 1, name: "Taldramir, the Whispering Wood", precursor_id: 266151 },
  versions: [{ version: 1, active: 1, classes: '["DRUID"]', roles: '["healer"]', components: "[]", effective_at: NOW }],
  list: [{ position: 1, basis: "founding", recorded_at: NOW, display_name: "Ana", id: MEMBER, main: "Ana Vale", tier: "qualified" }],
  copies: [{ copy_key: COPY, raid_id: 1, title: "Karazhan", decision: '{"state":"delivered","main":"Ana Vale"}' }],
  reports: [{ raid_id: 1, state: "reconciled", gaps: "[]" }],
  incidents: [{ kind: "gap", superseded_at: null, resolved_at: null, pending: 0 }],
};

const SAMPLE_STATUS: LegendaryMemberResult = {
  text: "Season position #1\nYour main is eligible. You're on the list.",
  status: {
    position: { position: 1 },
    qualified: true,
    eligible: true,
    retired: false,
    interested: true,
    holders: [{ id: 9, kind: "holder", voids_id: null, by: MEMBER, at: NOW, evidence: "declared", raid_id: null, copy_key: null }],
    unresolved: [COPY],
  },
};

test("Legendary contracts take their access from the registry, preserve wire definitions, and cover every core action", () => {
  for (const action of [legendaryChainsAction, myLegendaryAction, manageLegendaryChainAction]) {
    assert.deepEqual(action.contract.access, AGENT_TOOLS[action.contract.name], action.contract.name);
    Schema.decodeUnknownSync(looseStruct({ type: Schema.Literal("object"), properties: Schema.Record(Schema.String, Schema.Unknown), additionalProperties: Schema.Literal(false) }))(action.contract.parameters);
  }

  assert.equal(legendaryChainsAction.contract.annotations.readOnly, true);
  assert.equal(myLegendaryAction.contract.annotations.readOnly, false);
  assert.equal(manageLegendaryChainAction.contract.annotations.readOnly, false);

  const memberSchema = Schema.decodeUnknownSync(looseStruct({ properties: looseStruct({ action: looseStruct({ enum: Schema.Array(Schema.String) }) }) }))(myLegendaryAction.contract.parameters);
  const officerSchema = Schema.decodeUnknownSync(looseStruct({ properties: looseStruct({ action: looseStruct({ enum: Schema.Array(Schema.String) }), installId: looseStruct({ minLength: Schema.Finite }) }) }))(manageLegendaryChainAction.contract.parameters);

  const coreMemberActions = legendaryMemberInput.members.map(option => option.fields.action.literal);
  const coreOfficerActions = legendaryOfficerInput.members.flatMap(option => "literals" in option.fields.action ? [...option.fields.action.literals] : [option.fields.action.literal]);

  assert.deepEqual(memberSchema.properties.action.enum, coreMemberActions);
  assert.deepEqual(officerSchema.properties.action.enum, coreOfficerActions);
  assert.equal(officerSchema.properties.installId.minLength, 16);
});

test("legendary_chains converts 1-based page to 0-based query, refuses null reads, rejects bad inputs, and propagates faults", async () => {
  const queries: LegendaryReadQuery[] = [];

  const services = readServices(query => Effect.sync(() => {
    queries.push(query);

    return SAMPLE_READ;
  }));

  const tool = chatTool(legendaryChainsAction, services);

  assert.equal(await runFake(tool.run("{}")), JSON.stringify(SAMPLE_READ));
  assert.equal(await runFake(tool.run(JSON.stringify({ raid: 4, page: 3, copy: COPY }))), JSON.stringify(SAMPLE_READ));
  assert.deepEqual(queries, [
    { raid: undefined, page: 0, copy: undefined },
    { raid: 4, page: 2, copy: COPY },
  ]);

  const missingServices = readServices(() => Effect.succeed(null));
  const missing = await run(legendaryChainsAction, {}, missingServices);

  assert.ok(Result.isFailure(missing) && !(missing.failure instanceof InvalidInput));
  assert.deepEqual(missing.failure, { error: "I couldn't find that Legendary list." });
  assert.equal(await runFake(chatTool(legendaryChainsAction, missingServices).run("{}")), READ_MISSING);

  const blocked = readServices(unexpected);
  const blockedTool = chatTool(legendaryChainsAction, blocked);

  for (const raw of ["", "not json", "null", "[]", '{"page":0}', '{"page":10001}', '{"page":1e400}', '{"raid":0}', '{"raid":1.5}', JSON.stringify({ copy: "x".repeat(141) }), '{"extra":1}']) {
    assert.equal(await runFake(blockedTool.run(raw)), READ_INVALID, raw);
  }

  const directInvalid = await run(legendaryChainsAction, { page: 0 }, blocked);

  assert.ok(Result.isFailure(directInvalid) && directInvalid.failure instanceof InvalidInput);

  const fault = new Error("synthetic read fault");
  const leaseLost = new LeaseLost("The run is closed.");

  for (const defect of [fault, leaseLost]) {
    const failing = readServices(() => Effect.promise(() => Promise.reject(defect)));

    await assert.rejects(runFake(chatTool(legendaryChainsAction, failing).run("{}")), error => error === defect);
  }

  const decodeRead = Schema.decodeUnknownSync(legendaryChainsAction.contract.output, strictFields);

  assert.deepEqual(decodeRead(SAMPLE_READ), SAMPLE_READ);
  assert.throws(() => decodeRead({ ...SAMPLE_READ, list: [{ ...SAMPLE_READ.list[0], extra: true }] }), { name: "SchemaError" });
});

test("my_legendary handles all eight actions with derived call keys, refuses bad inputs, and propagates faults", async () => {
  const calls: (readonly [LegendaryMemberInput, string])[] = [];

  const tool = chatTool(myLegendaryAction, memberServices((input, key) => Effect.sync(() => {
    calls.push([input, key]);

    return input.action === "status" ? SAMPLE_STATUS : { text: `Done ${input.action}.` };
  })));

  const cases: readonly LegendaryMemberInput[] = [
    { action: "status" },
    { action: "join" },
    { action: "leave" },
    { action: "confirm_invite", record: 3 },
    { action: "confirm_void", record: 4 },
    { action: "declare" },
    { action: "declare", copy: COPY },
    { action: "non_receipt", copy: COPY },
    { action: "confirm_transfer", record: 5 },
  ];

  for (const [index, input] of cases.entries()) {
    const raw = await runFake(tool.run(JSON.stringify({ ...input, ["__proto__"]: {} }), { id: `call-${index}` }));

    assert.equal(raw, JSON.stringify(input.action === "status" ? SAMPLE_STATUS : { text: `Done ${input.action}.` }));
  }

  assert.deepEqual(calls, cases.map((input, index) => [input, `member-call-${index}`]));

  const blockedTool = chatTool(myLegendaryAction, blockedMember);

  for (const raw of ["not json", "null", "[]", "{}", '{"action":1}', '{"action":"toString"}', '{"action":"__proto__"}', '{"action":"unknown"}', '{"action":"publish"}', '{"action":"join","n":1e400}', '{"action":"confirm_invite","record":1e400}']) {
    assert.equal(await runFake(blockedTool.run(raw)), MEMBER_CHOICE, raw);
  }

  for (const raw of [
    '{"action":"status","record":1}',
    '{"action":"join","extra":true}',
    '{"action":"confirm_invite"}',
    '{"action":"confirm_void","record":0}',
    '{"action":"non_receipt"}',
    '{"action":"non_receipt","copy":"bad-copy"}',
    '{"action":"declare","copy":"bad-copy"}',
    '{"action":"confirm_transfer","record":"5"}',
  ]) {
    assert.equal(await runFake(blockedTool.run(raw)), MEMBER_INVALID, raw);
  }

  const memberChat = myLegendaryAction.contract.chat;

  assert.ok("invalid" in memberChat && Predicate.isFunction(memberChat.invalid));
  assert.equal(JSON.stringify({ error: memberChat.invalid(Object.create({ action: "join" })) }), MEMBER_CHOICE);
  assert.equal(JSON.stringify({ error: memberChat.invalid(Object.assign(Object.create(null), { action: "join" })) }), MEMBER_INVALID);

  const directInvalid = await run(myLegendaryAction, { action: "confirm_invite" }, blockedMember);

  assert.ok(Result.isFailure(directInvalid) && directInvalid.failure instanceof InvalidInput);

  const keyFault = new Error("synthetic key fault");
  const failingKey = memberServices(unexpected, () => Effect.promise(() => Promise.reject(keyFault)));

  await assert.rejects(runFake(chatTool(myLegendaryAction, failingKey).run('{"action":"join"}')), error => error === keyFault);

  const memberFault = new LeaseLost("The run is closed.");
  const failingMember = memberServices(() => Effect.promise(() => Promise.reject(memberFault)));

  await assert.rejects(runFake(chatTool(myLegendaryAction, failingMember).run('{"action":"join"}')), error => error === memberFault);

  const decodeMember = Schema.decodeUnknownSync(myLegendaryAction.contract.output, strictFields);

  assert.deepEqual(decodeMember(SAMPLE_STATUS), SAMPLE_STATUS);
  assert.throws(() => decodeMember({ text: "ok", status: { ...SAMPLE_STATUS.status, holders: [{ ...SAMPLE_STATUS.status.holders[0], fact_key: "secret" }] } }), { name: "SchemaError" });
});

test("manage_legendary_chain checks serving officer first, handles unavailable bindings, keeps notice order, and propagates faults", async () => {
  const denied = officerServices({ officer: () => Effect.succeed(false), legendary: null }, unexpected);

  assert.equal(await runFake(chatTool(manageLegendaryChainAction, denied).run('{"action":"check"}')), DENIED);
  const deniedDirect = await run(manageLegendaryChainAction, { action: "check" }, denied({ id: "c1" }));

  assert.ok(Result.isFailure(deniedDirect) && !(deniedDirect.failure instanceof InvalidInput));
  assert.deepEqual(deniedDirect.failure, { error: "Only current officers and the GM can do this. Nothing was changed." });

  const unavailable = officerServices({ legendary: null }, unexpected);

  assert.equal(await runFake(chatTool(manageLegendaryChainAction, unavailable).run('{"action":"check"}')), UNAVAILABLE);
  const unavailableDirect = await run(manageLegendaryChainAction, { action: "check" }, unavailable({ id: "c1" }));

  assert.ok(Result.isFailure(unavailableDirect) && !(unavailableDirect.failure instanceof InvalidInput));
  assert.deepEqual(unavailableDirect.failure, { error: "The Legendary command is unavailable here." });

  const seen: (readonly [LegendaryOfficerInput, string])[] = [];
  const notified: (readonly [LegendaryOfficerResult, string])[] = [];
  const order: string[] = [];

  const replies: Readonly<Record<LegendaryOfficerInput["action"], LegendaryOfficerResult>> = {
    publish: { text: "Published.", post: "Published." },
    change: { text: "Changed.", post: "Changed." },
    retire: { text: "Retired.", post: "Retired." },
    invite: { text: "Invited.", dm: { memberId: MEMBER, text: "Confirm.", button: "invite", id: 1 } },
    holder_void: { text: "Confirm first.", dm: { memberId: MEMBER, text: "Void?", button: "void", id: 2 } },
    non_receipt: { text: "Recorded non-receipt." },
    writer_lost: { text: "Recorded writer lost." },
    transfer: { text: "Transfer recorded." },
    transfer_impossible: { text: "Transfer impossible." },
    check: { text: "Checked.", notice: { text: "Declare if you have it.", users: [MEMBER], id: 1 } },
    import: { text: "Use uploader." },
    activate: { text: "Activated." },
  };

  const services = officerServices({
    legendary: {
      officer: (input, key) => Effect.sync(() => {
        order.push(`officer:${input.action}`);
        seen.push([input, key]);

        return replies[input.action];
      }),
      notify: (result, key) => Effect.sync(() => {
        order.push(`notify:${result.text}`);
        notified.push([result, key]);
      }),
    },
  });

  const versionFields = { reason: "Synthetic reason", classes: ["DRUID"], roles: ["healer" as const], components: [{ item_id: 266151, quantity: 1 }] };

  const cases: readonly LegendaryOfficerInput[] = [
    { action: "publish", ...versionFields },
    { action: "change", ...versionFields },
    { action: "retire", reason: "Retiring chain" },
    { action: "invite", memberId: MEMBER, reason: "Synthetic invite" },
    { action: "holder_void", record: 2, reason: "Wrong holder" },
    { action: "non_receipt", copy: COPY, reason: "Did not receive" },
    { action: "writer_lost", raidId: 1, installId: INSTALL, reason: "Lost PC" },
    { action: "transfer", copy: COPY, reason: "Wrong trade" },
    { action: "transfer_impossible", record: 3, reason: "Timer expired" },
    { action: "check", page: 2 },
    { action: "import", raidId: 1, installId: INSTALL },
    { action: "activate", checks: { F1: "ok", F2: "ok", F3: "ok", F4: "ok" } },
  ];

  const tool = chatTool(manageLegendaryChainAction, services);

  for (const [index, input] of cases.entries()) {
    const raw = await runFake(tool.run(JSON.stringify({ ...input, ["__proto__"]: {} }), { id: `off-${index}` }));

    assert.equal(raw, JSON.stringify(replies[input.action]), input.action);
  }

  assert.deepEqual(seen, cases.map((input, index) => [input, `key-off-${index}`]));
  assert.deepEqual(notified, cases.map((input, index) => [replies[input.action], `key-off-${index}`]));
  assert.deepEqual(order, cases.flatMap(input => [`officer:${input.action}`, `notify:${replies[input.action].text}`]));

  const exactReason = "r".repeat(500);

  await runFake(tool.run(JSON.stringify({ action: "retire", reason: `  ${exactReason}  ` }), { id: "trimmed" }));
  assert.deepEqual(seen.at(-1), [{ action: "retire", reason: exactReason }, "key-trimmed"]);

  const blockedTool = chatTool(manageLegendaryChainAction, blockedOfficer);

  for (const raw of ["not json", "null", "[]", "{}", '{"action":"toString"}', '{"action":"__proto__"}', '{"action":"join"}', '{"action":"check","page":1e400}']) {
    assert.equal(await runFake(blockedTool.run(raw)), OFFICER_CHOICE, raw);
  }

  for (const raw of [
    '{"action":"invite"}',
    '{"action":"retire","reason":"   "}',
    '{"action":"publish","reason":"x","classes":["druid"],"roles":["healer"],"components":[]}',
    '{"action":"publish","reason":"x","classes":["DRUID"],"roles":["healer"],"components":[{"item_id":1,"quantity":1,"extra":2}]}',
    '{"action":"activate","checks":{"F1":"a","F2":"b","F3":"c","F4":"d","F5":"e"}}',
    '{"action":"check","extra":1}',
    JSON.stringify({ action: "import", raidId: 1, installId: "x".repeat(15) }),
    JSON.stringify({ action: "import", raidId: 1, installId: "x".repeat(65) }),
  ]) {
    assert.equal(await runFake(blockedTool.run(raw)), OFFICER_INVALID, raw);
  }

  const officerChat = manageLegendaryChainAction.contract.chat;

  assert.ok("invalid" in officerChat && Predicate.isFunction(officerChat.invalid));
  assert.equal(JSON.stringify({ error: officerChat.invalid(Object.create({ action: "check" })) }), OFFICER_CHOICE);
  assert.equal(JSON.stringify({ error: officerChat.invalid(Object.assign(Object.create(null), { action: "check" })) }), OFFICER_INVALID);

  const directInvalid = await run(manageLegendaryChainAction, { action: "invite" }, blockedOfficer);

  assert.ok(Result.isFailure(directInvalid) && directInvalid.failure instanceof InvalidInput);

  const checkFault = new Error("officer check fault");

  await assert.rejects(runFake(chatTool(manageLegendaryChainAction, officerServices({ officer: () => Effect.promise(() => Promise.reject(checkFault)), legendary: { officer: unexpected, notify: unexpected } }, unexpected)).run('{"action":"check"}')), error => error === checkFault);

  const keyFault = new Error("officer key fault");

  await assert.rejects(runFake(chatTool(manageLegendaryChainAction, officerServices({ legendary: { officer: unexpected, notify: unexpected } }, () => Effect.promise(() => Promise.reject(keyFault)))).run('{"action":"check"}')), error => error === keyFault);

  const writeFault = new Error("officer write fault");

  await assert.rejects(runFake(chatTool(manageLegendaryChainAction, officerServices({ legendary: { officer: () => Effect.promise(() => Promise.reject(writeFault)), notify: unexpected } })).run('{"action":"check"}')), error => error === writeFault);

  const notifyFault = new LeaseLost("The run is closed.");
  const failingNotify = officerServices({ legendary: { officer: () => Effect.succeed({ text: "Checked." }), notify: () => Effect.promise(() => Promise.reject(notifyFault)) } });

  await assert.rejects(runFake(chatTool(manageLegendaryChainAction, failingNotify).run('{"action":"check"}')), error => error === notifyFault);

  const decodeOfficer = Schema.decodeUnknownSync(manageLegendaryChainAction.contract.output, strictFields);

  assert.deepEqual(decodeOfficer(replies.check), replies.check);
  assert.throws(() => decodeOfficer({ text: "ok", extra: true }), { name: "SchemaError" });
});

test("real D1 adapters preserve caller access, exclude internal columns from status, respect requestId receipts, and queue notices", async () => {
  const fixture = await openFixture();

  try {
    const queued: string[] = [];

    // SAFETY: synthetic RequestEnv supplies the D1, queue, and secret bindings that the Legendary adapters read.
    const env = {
      DB: fixture.d1,
      DISCORD_BOT_TOKEN: "synthetic-token",
      FORM_SECRET: "synthetic-secret",
      JOBS: { send: async ({ id }: { readonly id: string }) => { queued.push(id); } },
    } as WithDb<RequestEnv>;

    const memberTool = (requester: string, name: "legendary_chains" | "my_legendary", requestId = "synthetic-read") => ({
      run: async (args: string, call?: { readonly id: string }) => {
        const found = (effectTools(env, lootGearTools(env, { requester, requestId, now: UPLOAD }))).find(tool => tool.definition.function.name === name);

        assert.ok(found, name);

        return runPure(found.run(args, call));
      },
    });

    const officerTool = (requester: string, requestId = "req-off-1", overrideEnv: WithDb<RequestEnv> = env) => ({
      run: async (args: string, call?: { readonly id: string }) => {
        const found = (effectTools(overrideEnv, lootGearOfficerTools(overrideEnv, withDiscordGlobalLimit(async () => new Response(null, { status: 200 }), createDiscordGlobalLimit()), { requester, requestId, now: UPLOAD }))).find(tool => tool.definition.function.name === "manage_legendary_chain");

        assert.ok(found, "manage_legendary_chain");

        return runPure(found.run(args, call));
      },
    });

    assert.equal(await memberTool("ghost", "legendary_chains").run("{}"), READ_MISSING);

    const read = Schema.decodeUnknownSync(looseStruct({ chain: looseStruct({ name: Schema.String }), list: Schema.Array(looseStruct({ main: Schema.String })) }))(JSON.parse(await memberTool("m1", "legendary_chains").run("{}")));

    assert.equal(read.list[0]?.main, NAMES.m4);
    assert.equal(read.list[2]?.main, NAMES.m1);

    assert.equal(await officerTool("m1").run(JSON.stringify({ action: "invite", memberId: "m2", reason: "Synthetic" }), { id: "c1" }), DENIED);

    const standin = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }), strictFields)(JSON.parse(await officerTool("standin").run(JSON.stringify({ action: "invite", memberId: "m2", reason: "Synthetic" }), { id: "c1" })));

    assert.match(standin.text, /Guild Master or Loot & Gear Officer/u);
    assert.equal(queued.length, 0);

    // SAFETY: synthetic RequestEnv intentionally omits JOBS to verify unavailable refusal without touching D1.
    const noQueueEnv = { DB: fixture.d1 } as WithDb<RequestEnv>;

    assert.equal(await officerTool("officer", "req-no-jobs", noQueueEnv).run(JSON.stringify({ action: "invite", memberId: "m2", reason: "Synthetic" }), { id: "c1" }), UNAVAILABLE);
    // SAFETY: synthetic RequestEnv omits FORM_SECRET to verify all three bindings stay required.
    const noSecretEnv = { DB: fixture.d1, DISCORD_BOT_TOKEN: "synthetic-token", JOBS: env.JOBS } as WithDb<RequestEnv>;

    assert.equal(await officerTool("officer", "req-no-secret", noSecretEnv).run(JSON.stringify({ action: "invite", memberId: "m2", reason: "Synthetic" }), { id: "c1" }), UNAVAILABLE);
    // SAFETY: synthetic RequestEnv omits DISCORD_BOT_TOKEN to verify all three bindings stay required.
    const noTokenEnv = { DB: fixture.d1, FORM_SECRET: "synthetic-secret", JOBS: env.JOBS } as WithDb<RequestEnv>;

    assert.equal(await officerTool("officer", "req-no-token", noTokenEnv).run(JSON.stringify({ action: "invite", memberId: "m2", reason: "Synthetic" }), { id: "c1" }), UNAVAILABLE);
    assert.equal(fixture.rows("SELECT id FROM qm_chain_events WHERE kind = 'invite'").length, 0);

    const invited = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, dm: Schema.Struct({ memberId: Schema.String, text: Schema.String, button: Schema.Literal("invite"), id: Schema.Finite }) }), strictFields)(JSON.parse(await officerTool("officer", "req-invite").run(JSON.stringify({ action: "invite", memberId: "m2", reason: "Synthetic" }), { id: "call-1" })));

    assert.equal(invited.dm.memberId, "m2");
    assert.equal(queued.length, 1);
    assert.equal(JSON.stringify(invited).includes("synthetic-secret"), false);

    const publish = JSON.stringify({ action: "publish", reason: "Synthetic", classes: ["PRIEST", "DRUID", "SHAMAN"], roles: ["healer"], components: [] });
    const call = { id: "publish-1" };

    assert.match(await officerTool("gm", "req-publish", { ...env, DISCORD_RAID_CHANNEL_ID: "123456789012345678" }).run(publish, call), /announcement channel/u);
    assert.equal(fixture.count("SELECT COUNT(*) AS n FROM qm_chain_versions"), 0);
    const ready = officerTool("gm", "req-publish", { ...env, DISCORD_RAID_CHANNEL_ID: "123456789012345678", DISCORD_LOOT_STANDINGS_CHANNEL_ID: "123456789012345679" });
    const wrongRules = JSON.stringify({ action: "publish", reason: "Synthetic", classes: ["WARRIOR"], roles: ["dps"], components: [] });

    assert.match(await ready.run(wrongRules, { id: "invalid" }), /healer mains/u);
    assert.equal(fixture.count("SELECT COUNT(*) AS n FROM qm_chain_versions"), 0);
    fixture.database.exec(`CREATE TRIGGER interrupt_post BEFORE INSERT ON jobs WHEN NEW.id LIKE 'legendary:post:%'
      BEGIN SELECT RAISE(ABORT, 'Synthetic queue interruption'); END`);
    await assert.rejects(ready.run(publish, call), /Synthetic queue interruption/u);
    assert.equal(fixture.count("SELECT COUNT(*) AS n FROM qm_chain_versions WHERE version = 1 AND effective_at = at"), 1);
    assert.equal(fixture.count("SELECT COUNT(*) AS n FROM qm_chain_activation"), 0);
    assert.equal(fixture.count("SELECT COUNT(*) AS n FROM qm_chain_versions"), 1);
    assert.equal(fixture.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'legendary:post:%'"), 0);
    fixture.database.exec("DROP TRIGGER interrupt_post");
    await ready.run(publish, call);
    await ready.run(publish, call);
    assert.equal(fixture.count(`SELECT COUNT(*) AS n FROM jobs j JOIN qm_chain_versions v ON j.id = 'legendary:post:' || v.request_key
      WHERE json_extract(j.payload, '$.channel_id') = '123456789012345679' AND json_extract(j.payload, '$.message.content') = v.announcement`), 1);
    assert.equal(fixture.count("SELECT COUNT(*) AS n FROM qm_chain_versions"), 1);
    assert.equal(queued.filter(id => id.startsWith("legendary:post:")).length, 1);

    const declareA = await memberTool("m1", "my_legendary", "req-member-1").run(JSON.stringify({ action: "declare" }), { id: "same-call" });
    const declareB = await memberTool("m1", "my_legendary", "req-member-1").run(JSON.stringify({ action: "declare" }), { id: "same-call" });

    assert.equal(declareA, JSON.stringify({ text: "I recorded that you have the Bough." }));
    assert.equal(declareB, declareA);
    assert.equal(fixture.rows("SELECT id FROM qm_chain_events WHERE member_id = 'm1' AND kind = 'holder'").length, 1);

    await memberTool("m1", "my_legendary", "req-member-2").run(JSON.stringify({ action: "join" }), { id: "same-call" });
    assert.equal(fixture.rows("SELECT id FROM qm_chain_events WHERE member_id = 'm1' AND kind = 'opt_in'").length, 1);

    const status = Schema.decodeUnknownSync(Schema.Struct({
  text: Schema.String,
  status: Schema.Struct({
    position: Schema.Struct({ position: Schema.Finite }),
    qualified: Schema.Boolean,
    eligible: Schema.Boolean,
    retired: Schema.Boolean,
    interested: Schema.Boolean,
    holders: Schema.Array(Schema.Struct({
      id: Schema.Finite,
      kind: Schema.String,
      voids_id: Schema.NullOr(Schema.Finite),
      by: Schema.String,
      at: Schema.String,
      evidence: Schema.NullOr(Schema.String),
      raid_id: Schema.NullOr(Schema.Finite),
      copy_key: Schema.NullOr(Schema.String),
    })),
    unresolved: Schema.Array(Schema.String),
  }),
}), strictFields)(JSON.parse(await memberTool("m1", "my_legendary", "req-member-3").run(JSON.stringify({ action: "status" }), { id: "status-1" })));

    assert.equal(status.status.position.position, 3);
    assert.equal(status.status.interested, true);
    assert.equal(status.status.holders.length, 1);
    assert.equal("fact_key" in (status.status.holders[0] ?? {}), false);
  } finally {
    fixture.database.close();
  }
});
