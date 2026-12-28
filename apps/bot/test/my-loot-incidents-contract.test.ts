import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { D1Database } from "@tiger/core/d1-types";
import { fakeDbReturning, observeMemberReads, type MemberReadHooks } from "./member-read-fixture.ts";
import { LootRecordsStore, MAX_MEMBER_LOOT_INCIDENTS_LIMIT } from "../src/stores/loot-records-store.ts";
import type { IncidentKind } from "../src/stores/incident-kinds.ts";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { withSkillPointer } from "../src/agent-catalog.ts";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { lootGearTools } from "../src/cartridges/loot-gear/runtime.ts";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import type { RequestEnv } from "../src/bot-requests.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { InvalidInput, runEffect } from "../src/capabilities/contract.ts";
import { LootCaller, LootIncidents, myLootIncidents } from "../src/capabilities/loot.ts";
import { NOT_ACTIVE, myLootIncidentsContract, type MyLootIncidents } from "../src/capabilities/loot-contracts.ts";
import type { CommandContext, CommandInput } from "../src/command-context.ts";
import { routeCommand } from "../src/command-routes.ts";
import { handleLootRecordsCommand } from "../src/loot-records-commands.ts";
import { RECORD_REFUSALS, listText, myLootIncidentsServices } from "../src/loot-records-ops.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { deferred } from "./away-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, type WithDb, runPrepared, runCapability as run, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";

const NOW = "2026-12-17T03:00:00.000Z";

const JOINED = "2026-01-01T00:00:00.000Z";

const RAIDER = "530000000000000001";

const OTHER = "530000000000000002";

const OFFICER = "530000000000000003";

const SOCIAL = "530000000000000004";

const DEPARTED = "530000000000000005";

const UNKNOWN = "530000000000000099";

const BASIS = "The loot incident ledger. An incident is a visible note; it does not change the books.";

const DISCORD_NOT_ACTIVE = "This command is for active members.";

const DISCORD_FAILED = "The bot didn't get an answer. Try again in a minute.";

const DISCORD_EMPTY = "No loot incidents are about you.";

const DISCORD_TITLE = "**Loot incidents about you**";

const incidentItemSchema = Schema.Struct({
  id: Schema.Int,
  kind: Schema.Literals(["wrong_delivery", "correction", "undelivered", "conflict", "other"]),
  item: Schema.String,
  from: Schema.NullOr(Schema.String),
  to: Schema.NullOr(Schema.String),
  summary: Schema.String,
  recordedAt: Schema.String,
  resolution: Schema.NullOr(Schema.String),
  resolvedAt: Schema.NullOr(Schema.String),
  line: Schema.String,
});

const incidentsReplySchema = Schema.Struct({
  incidents: Schema.Array(incidentItemSchema),
  basis: Schema.String,
});

const toolApiSchema = Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
});

const discordReplySchema = Schema.Struct({
  type: Schema.Literal(4),
  data: Schema.Struct({
    content: Schema.String,
    flags: Schema.Literal(64),
    allowed_mentions: Schema.Struct({
      parse: Schema.Tuple([]),
    }),
  }),
});

const isIncidentQuery = (query: string) => /\bFROM\s+loot_incidents\b/iu.test(query);

const wrapDb = (base: D1Database, hooks?: MemberReadHooks) => observeMemberReads(base, isIncidentQuery, hooks);

interface SeedIncident {
  readonly kind: IncidentKind;
  readonly item: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly summary: string;
  readonly source?: "officer" | "settlement";
  readonly recordedAt?: string;
  readonly resolution?: string | null;
  readonly resolvedAt?: string | null;
}

function seedWorld() {
  const { database, d1 } = openMigratedDatabase();
  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)");
  insertMember.run(RAIDER, "Raider Display", "raider", JOINED, null);
  insertMember.run(OTHER, "Garrick", "raider", JOINED, null);
  insertMember.run(OFFICER, "Bram", "officer", JOINED, null);
  insertMember.run(SOCIAL, "Lark", "member", JOINED, null);
  insertMember.run(DEPARTED, "Vesper", "raider", JOINED, "2026-12-01T00:00:00.000Z");

  const insertChar = database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, ?, 'warrior', 'arms', 'melee', ?, ?)");
  insertChar.run(1, RAIDER, "Archived", "Main", 1, "2026-06-01T00:00:00.000Z");
  insertChar.run(2, RAIDER, "Rowan", "Thorn", 1, null);
  insertChar.run(3, RAIDER, "Alt", "Name", 0, null);

  let nextKey = 0;

  const insertIncident = database.prepare(`INSERT INTO loot_incidents (kind, raid_id, item_name, slot_key, drop_id, from_member_id, to_member_id, summary, source, source_key, recorded_by, recorded_at, resolution, resolved_by, resolved_at)
    VALUES (?, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  return {
    database,
    d1,
    close: () => database.close(),
    addIncident: (entry: SeedIncident): number => {
      nextKey += 1;
      const source = entry.source ?? "officer";
      const recordedBy = source === "officer" ? OFFICER : null;
      const resolution = entry.resolution ?? null;
      const resolvedAt = resolution === null ? null : entry.resolvedAt ?? NOW;
      const resolvedBy = resolution === null ? null : OFFICER;

      const info = insertIncident.run(
        entry.kind,
        entry.item,
        entry.from,
        entry.to,
        entry.summary,
        source,
        `seed:${nextKey}`,
        recordedBy,
        entry.recordedAt ?? NOW,
        resolution,
        resolvedBy,
        resolvedAt,
      );

      return Number(info.lastInsertRowid);
    },
  };
}

function incidentsTool(db: D1Database, requester: string) {
  // SAFETY: synthetic RequestEnv supplies only the D1 binding read by my_loot_incidents.
  const env = { DB: db } as WithDb<RequestEnv>;

  return {
    run: async (args: string) => {
      const tool = (effectTools(db, lootGearTools(env, { requester, requestId: "synthetic-incidents", now: NOW }))).find(entry => entry.definition.function.name === "my_loot_incidents");

      assert.ok(tool, "my_loot_incidents tool must exist");

      return runPure(tool.run(args));
    },
  };
}

function commandContext(db: D1Database): CommandContext {
  // SAFETY: synthetic CommandEnv supplies only the D1 binding read by handleLootRecordsCommand.
  const env = { DB: db } as WithDb<CommandContext["env"]>;

  return {
    env,
    context: { waitUntil: () => {} },
    transport: withDiscordGlobalLimit(() => Promise.reject(new Error("unexpected transport call")), createDiscordGlobalLimit()),
    now: NOW,
  };
}

async function runDiscordCommand(db: D1Database, actorId: string, name: string, path: readonly string[], values: ReadonlyMap<string, string | number | boolean> = new Map()) {
  const menu: CommandInput = {
    id: "800000000000000001",
    actorId,
    token: "synthetic-token",
    channelId: "800000000000000002",
    guildId: GUILD_ID,
    name,
    path,
    values,
    users: {},
  };

  const routed = await runTestEffect(db, routeCommand(menu, NOW));
  const response = await runTestEffect(db, handleLootRecordsCommand(routed, commandContext(db)));

  assert.ok(response !== null, `handleLootRecordsCommand must handle ${path.join(" ")}`);

  return { routed, reply: Schema.decodeUnknownSync(discordReplySchema, strictFields)(await response.json()) };
}

async function runDiscordMyIncidents(db: D1Database, actorId: string) {
  const { routed, reply } = await runDiscordCommand(db, actorId, "loot", ["loot", "incidents"]);

  assert.equal(routed.name, "records");
  assert.deepEqual(routed.path, ["records", "mine"]);

  return reply;
}

const SENTINEL_INCIDENT = {
  authorized: 1,
  id: null,
  kind: null,
  raid_id: null,
  item_name: null,
  slot_key: null,
  drop_id: null,
  from_member_id: null,
  from_name: null,
  to_member_id: null,
  to_name: null,
  summary: null,
  source: null,
  recorded_by: null,
  recorded_at: null,
  resolution: null,
  resolved_by: null,
  resolved_at: null,
} as const;

const VALID_INCIDENT = {
  authorized: 1,
  id: 7,
  kind: "other",
  raid_id: null,
  item_name: "Fixture Blade",
  slot_key: null,
  drop_id: null,
  from_member_id: RAIDER,
  from_name: "Rowan Thorn",
  to_member_id: null,
  to_name: null,
  summary: "Checked.",
  source: "officer",
  recorded_by: OFFICER,
  recorded_at: NOW,
  resolution: null,
  resolved_by: null,
  resolved_at: null,
} as const;

test("baseline: my_loot_incidents and /loot incidents match on wire, formatting, ordering, names, self-incidents, privacy, and bounds", async t => {
  const world = seedWorld();
  t.after(world.close);

  const first = world.addIncident({ kind: "wrong_delivery", item: "Fixture Blade", from: OTHER, to: RAIDER, summary: "Given to wrong raider." });
  const second = world.addIncident({ kind: "correction", item: "Iron Shield", from: RAIDER, to: null, summary: "Corrected after trade.", resolution: "Returned.", resolvedAt: "2026-12-17T04:00:00.000Z" });
  const third = world.addIncident({ kind: "undelivered", item: "Dawn Ring", from: null, to: RAIDER, summary: "Trade window closed.", source: "settlement" });
  const fourth = world.addIncident({ kind: "conflict", item: "Dusk Cloak", from: RAIDER, to: RAIDER, summary: "Self-recorded copy note.", source: "settlement" });
  const fifth = world.addIncident({ kind: "other", item: "Plain Belt", from: RAIDER, to: OTHER, summary: "Manual follow-up." });

  world.addIncident({ kind: "other", item: "Secret Other Item", from: OTHER, to: OFFICER, summary: "Private to others." });
  world.addIncident({ kind: "conflict", item: "Secret Unassigned Item", from: null, to: null, summary: "No member named." });
  world.addIncident({ kind: "other", item: "Secret Departed Item", from: DEPARTED, to: null, summary: "Departed incident." });

  const rawChat = await incidentsTool(world.d1, RAIDER).run("{}");
  const parsed = Schema.decodeUnknownSync(incidentsReplySchema, strictFields)(JSON.parse(rawChat));

  assert.deepEqual(Object.keys(parsed), ["incidents", "basis"]);
  assert.equal(parsed.basis, BASIS);
  assert.deepEqual(parsed.incidents.map(entry => entry.id), [fifth, fourth, third, second, first]);
  assert.deepEqual(parsed.incidents.map(entry => [entry.from, entry.to]), [
    ["Rowan Thorn", "Garrick"],
    ["Rowan Thorn", "Rowan Thorn"],
    [null, "Rowan Thorn"],
    ["Rowan Thorn", null],
    ["Garrick", "Rowan Thorn"],
  ]);

  for (const entry of parsed.incidents) {
    assert.deepEqual(Object.keys(entry), ["id", "kind", "item", "from", "to", "summary", "recordedAt", "resolution", "resolvedAt", "line"]);
  }

  for (const hidden of [RAIDER, OTHER, OFFICER, DEPARTED, "Raider Display", "Archived Main", "Alt Name", "Secret Other Item", "Secret Unassigned Item", "Secret Departed Item", "Private to others"]) {
    assert.equal(rawChat.includes(hidden), false, `chat output must hide ${hidden}`);
  }

  assert.equal(parsed.incidents[4]?.line, `#${first} Wrong delivery · Fixture Blade (Garrick to Rowan Thorn) · Given to wrong raider. · open`);
  assert.equal(parsed.incidents[3]?.line, `#${second} Correction · Iron Shield (Rowan Thorn) · Corrected after trade. · resolved: Returned.`);
  assert.equal(parsed.incidents[2]?.line, `#${third} Not delivered · Dawn Ring (to Rowan Thorn) · Trade window closed. · open`);
  assert.equal(parsed.incidents[1]?.line, `#${fourth} Not booked · Dusk Cloak (Rowan Thorn to Rowan Thorn) · Self-recorded copy note. · open`);
  assert.equal(parsed.incidents[0]?.line, `#${fifth} Other · Plain Belt (Rowan Thorn to Garrick) · Manual follow-up. · open`);

  const discord = await runDiscordMyIncidents(world.d1, RAIDER);

  assert.equal(discord.data.content, listText(DISCORD_TITLE, parsed.incidents.map(entry => entry.line), DISCORD_EMPTY));

  for (const hidden of [RAIDER, OTHER, OFFICER, DEPARTED, "Secret Other Item", "Secret Unassigned Item", "Secret Departed Item"]) {
    assert.equal(discord.data.content.includes(hidden), false, `Discord output must hide ${hidden}`);
  }

  for (const args of ["not json", "[]", `{"member":"${OTHER}"}`, '{"limit":1}', ""]) {
    assert.equal(await incidentsTool(world.d1, RAIDER).run(args), rawChat, `chat ignores ${args}`);
  }

  const emptyChat = Schema.decodeUnknownSync(incidentsReplySchema, strictFields)(JSON.parse(await incidentsTool(world.d1, SOCIAL).run("{}")));

  assert.deepEqual(emptyChat, { incidents: [], basis: BASIS });
  assert.equal((await runDiscordMyIncidents(world.d1, SOCIAL)).data.content, DISCORD_EMPTY);

  const ids: number[] = [];

  for (let i = 0; i < 27; i += 1) {
    ids.push(world.addIncident({ kind: "other", item: `Cap Item ${i}`, from: RAIDER, to: null, summary: "Detailed summary text that pushes the combined Discord reply past 1900 characters easily." }));
  }

  const capped = Schema.decodeUnknownSync(incidentsReplySchema, strictFields)(JSON.parse(await incidentsTool(world.d1, RAIDER).run("{}")));

  assert.equal(capped.incidents.length, MAX_MEMBER_LOOT_INCIDENTS_LIMIT);
  assert.deepEqual(capped.incidents.map(entry => entry.id), [...ids].reverse().slice(0, MAX_MEMBER_LOOT_INCIDENTS_LIMIT));

  const cappedDiscord = await runDiscordMyIncidents(world.d1, RAIDER);

  assert.ok(cappedDiscord.data.content.length <= 1_900);
  assert.match(cappedDiscord.data.content, /\+\d+ more$/u);
  assert.equal(cappedDiscord.data.content, listText(DISCORD_TITLE, capped.incidents.map(entry => entry.line), DISCORD_EMPTY));
});

test("an empty stored timestamp preserves the full incident list in chat and Discord", async t => {
  const world = seedWorld();
  t.after(world.close);
  world.addIncident({ kind: "other", item: "Earlier Blade", from: RAIDER, to: null, summary: "Original.", recordedAt: "" });
  world.addIncident({ kind: "other", item: "Later Shield", from: null, to: RAIDER, summary: "Later." });

  const parsed = Schema.decodeUnknownSync(incidentsReplySchema, strictFields)(JSON.parse(await incidentsTool(world.d1, RAIDER).run("{}")));

  assert.deepEqual(parsed.incidents.map(entry => entry.recordedAt), [NOW, ""]);

  const discord = await runDiscordMyIncidents(world.d1, RAIDER);

  assert.equal(discord.data.content, listText(DISCORD_TITLE, parsed.incidents.map(entry => entry.line), DISCORD_EMPTY));
});

test("control: departure between active check and incident read discloses nothing on chat and Discord", async t => {
  for (const surface of ["chat", "discord"] as const) {
    const world = seedWorld();
    t.after(world.close);
    world.addIncident({ kind: "wrong_delivery", item: "Secret Blade", from: RAIDER, to: null, summary: "Must not leak after departure." });

    const memberChecked = deferred();

    const wrapped = wrapDb(world.d1, {
      onMemberCheckAfter: () => {
        world.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, RAIDER);
        memberChecked.resolve();
      },
      onRecordBefore: async () => {
        await memberChecked.promise;
      },
    });

    if (surface === "chat") {
      const raw = await incidentsTool(wrapped.db, RAIDER).run("{}");

      assert.equal(raw, JSON.stringify({ error: NOT_ACTIVE }), surface);
    } else {
      const reply = await runDiscordMyIncidents(wrapped.db, RAIDER);

      assert.equal(reply.data.content, DISCORD_NOT_ACTIVE, surface);
    }

    assert.equal(wrapped.memberChecks(), 1, surface);
    assert.equal(wrapped.recordReads(), 1, surface);
  }
});

test("control: already departed and unknown callers execute zero incident reads on chat and Discord", async t => {
  const world = seedWorld();
  t.after(world.close);
  world.addIncident({ kind: "other", item: "Departed Shield", from: DEPARTED, to: null, summary: "Never read." });

  for (const caller of [DEPARTED, UNKNOWN]) {
    const chatWrapped = wrapDb(world.d1);

    assert.equal(await incidentsTool(chatWrapped.db, caller).run("{}"), JSON.stringify({ error: NOT_ACTIVE }), `chat ${caller}`);
    assert.equal(chatWrapped.memberChecks(), 1, `chat ${caller}`);
    assert.equal(chatWrapped.recordReads(), 0, `chat ${caller}`);

    const discordWrapped = wrapDb(world.d1);

    assert.equal((await runDiscordMyIncidents(discordWrapped.db, caller)).data.content, DISCORD_NOT_ACTIVE, `discord ${caller}`);
    assert.equal(discordWrapped.memberChecks(), 1, `discord ${caller}`);
    assert.equal(discordWrapped.recordReads(), 0, `discord ${caller}`);
  }
});

test("control: failures stay distinct from empty and denial, and LeaseLost propagates across surfaces", async t => {
  const world = seedWorld();
  t.after(world.close);

  const memberFault = new Error("D1_ERROR: secret_member_detail");
  const readFault = new Error("D1_ERROR: secret_incident_detail");

  const chatMemberFail = wrapDb(world.d1, { onMemberCheckBefore: () => { throw memberFault; } });

  await assert.rejects(incidentsTool(chatMemberFail.db, RAIDER).run("{}"), error => error === memberFault);
  assert.equal(chatMemberFail.recordReads(), 0);

  const chatReadFail = wrapDb(world.d1, { onRecordBefore: () => { throw readFault; } });

  await assert.rejects(incidentsTool(chatReadFail.db, RAIDER).run("{}"), error => error === readFault);
  assert.equal(chatReadFail.recordReads(), 1);

  const discordMemberFail = wrapDb(world.d1, { onMemberCheckBefore: () => { throw memberFault; } });
  const discordMemberReply = await runDiscordMyIncidents(discordMemberFail.db, RAIDER);

  assert.equal(discordMemberReply.data.content, DISCORD_FAILED);
  assert.equal(discordMemberFail.recordReads(), 0);

  const discordReadFail = wrapDb(world.d1, { onRecordBefore: () => { throw readFault; } });
  const discordReadReply = await runDiscordMyIncidents(discordReadFail.db, RAIDER);

  assert.equal(discordReadReply.data.content, DISCORD_FAILED);
  assert.equal(discordReadFail.recordReads(), 1);

  const leaseCheck = new LeaseLost("closed on check");
  const leaseRead = new LeaseLost("closed on read");

  await assert.rejects(incidentsTool(wrapDb(world.d1, { onMemberCheckBefore: () => { throw leaseCheck; } }).db, RAIDER).run("{}"), error => error === leaseCheck);
  await assert.rejects(incidentsTool(wrapDb(world.d1, { onRecordBefore: () => { throw leaseRead; } }).db, RAIDER).run("{}"), error => error === leaseRead);
  await assert.rejects(runDiscordMyIncidents(wrapDb(world.d1, { onMemberCheckBefore: () => { throw leaseCheck; } }).db, RAIDER), error => error === leaseCheck);
  await assert.rejects(runDiscordMyIncidents(wrapDb(world.d1, { onRecordBefore: () => { throw leaseRead; } }).db, RAIDER), error => error === leaseRead);

  const stack = quietStack(11);
  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const officer = fixtureId("member.m02");
  const channel = stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, "incidents");
  await stack.hook(runId, channel, member, "incidents", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test', lease_until = ? WHERE run_id = ?").run("2099-01-01T00:00:00.000Z", runId);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: member, guild: GUILD_ID, channel, dm: true, run: runId, exp: Math.floor(Date.parse(NOW) / 1000) + RUN_TOKEN_SECONDS });

  const callApi = async (callId: string, db: D1Database = stack.env.DB, family: "read" | "write" = "read") => {
    const response = await runPrepared(db, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/my_loot_incidents`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: "{}" }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
  };

  assert.equal((await callApi("write-1", stack.env.DB, "write")).status, 403);

  const failedCheck = await callApi("fail-check", wrapDb(stack.env.DB, { onMemberCheckBefore: () => { throw memberFault; } }).db);

  assert.equal(failedCheck.status, 200);
  assert.equal(failedCheck.body.isError, true);
  assert.equal(failedCheck.body.text.includes("secret_member_detail"), false);

  const failedRead = await callApi("fail-read", wrapDb(stack.env.DB, { onRecordBefore: () => { throw readFault; } }).db);

  assert.equal(failedRead.status, 200);
  assert.equal(failedRead.body.isError, true);
  assert.equal(failedRead.body.text.includes("secret_incident_detail"), false);

  const leaseCheckApi = await callApi("lease-check", wrapDb(stack.env.DB, { onMemberCheckBefore: () => { throw leaseCheck; } }).db);
  const leaseReadApi = await callApi("lease-read", wrapDb(stack.env.DB, { onRecordBefore: () => { throw leaseRead; } }).db);

  assert.equal(leaseCheckApi.status, 409);
  assert.equal(leaseCheckApi.body.isError, true);
  assert.equal(leaseReadApi.status, 409);
  assert.equal(leaseReadApi.body.isError, true);

  const checkParity = async (label: string, expectedDiscord: (chat: MyLootIncidents | null) => string) => {
    const directOutcome = await runTestEffect(stack.env.DB, Effect.result(runEffect(myLootIncidents, {}, myLootIncidentsServices(member))));
    const directValue = Result.isSuccess(directOutcome) ? directOutcome.success : directOutcome.failure;
    const chat = await incidentsTool(stack.env.DB, member).run("{}");
    const api = await callApi(`parity-${label}`);
    const discord = await runDiscordMyIncidents(stack.env.DB, member);

    assert.equal(api.status, 200, label);
    assert.equal(api.body.isError, false, label);
    assert.equal(chat, JSON.stringify(directValue), `${label} chat`);
    assert.equal(api.body.text, JSON.stringify(directValue), `${label} api`);
    assert.equal(discord.data.content, expectedDiscord(Result.isSuccess(directOutcome) ? directOutcome.success : null), `${label} discord`);
  };

  await checkParity("empty", () => DISCORD_EMPTY);

  stack.database.prepare("INSERT INTO loot_incidents (kind, item_name, from_member_id, to_member_id, summary, source, source_key, recorded_by, recorded_at) VALUES ('other', 'API Blade', ?, NULL, 'Loaded once.', 'officer', 'api:1', ?, ?)").run(member, officer, NOW);

  await checkParity("loaded", chat => listText(DISCORD_TITLE, chat?.incidents.map(entry => entry.line) ?? [], DISCORD_EMPTY));

  const invalidWrapped = wrapDb(stack.env.DB);

  for (const input of [{ extra: 1 }, { member }, []]) {
    const invalid = await runTestEffect(invalidWrapped.db, Effect.result(runEffect(myLootIncidents, input, myLootIncidentsServices(member))));

    assert.ok(Result.isFailure(invalid) && invalid.failure instanceof InvalidInput);
  }

  assert.equal(invalidWrapped.totalReads(), 0);

  const deniedAtRead = await run(myLootIncidents, {}, Context.make(LootCaller, {
    memberId: member,
    isActiveMember: Effect.succeed(true),
  }).pipe(Context.add(LootIncidents, {
    read: () => Effect.succeed({ status: "denied" }),
  })));

  assert.ok(Result.isFailure(deniedAtRead));
  assert.deepEqual(deniedAtRead.failure, { error: NOT_ACTIVE });

  stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, member);
  await checkParity("denied", () => DISCORD_NOT_ACTIVE);
});

test("readMemberLootIncidents enforces active membership, bounds, ownership, and row validation in one query", async t => {
  const world = seedWorld();
  t.after(world.close);

  assert.equal(await runTestEffect(world.d1, Effect.flatMap(LootRecordsStore, store => Effect.succeed("aboutMember" in store))), false, "old unguarded aboutMember route is removed");

  for (let i = 1; i <= 26; i += 1) {
    world.addIncident({ kind: "other", item: `Item ${i}`, from: i % 2 === 0 ? RAIDER : null, to: i % 2 === 0 ? null : RAIDER, summary: `Summary ${i}.` });
  }

  world.addIncident({ kind: "other", item: "Departed Item", from: DEPARTED, to: null, summary: "Hidden." });
  const beforeSnapshot = JSON.stringify(world.database.prepare("SELECT * FROM loot_incidents ORDER BY id").all());

  const activeWrapped = wrapDb(world.d1);
  const capped = await runTestEffect(activeWrapped.db, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: RAIDER }, MAX_MEMBER_LOOT_INCIDENTS_LIMIT)));

  assert.equal(activeWrapped.totalReads(), 1);
  assert.equal(capped.status, "ok");
  assert.equal(capped.incidents.length, 25);
  assert.equal(capped.incidents[0]?.id, 26);
  assert.equal(capped.incidents.at(-1)?.id, 2);

  const emptyWrapped = wrapDb(world.d1);

  assert.deepEqual(await runTestEffect(emptyWrapped.db, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: SOCIAL }, 10))), { status: "ok", incidents: [] });
  assert.equal(emptyWrapped.totalReads(), 1);

  for (const caller of [DEPARTED, UNKNOWN]) {
    const wrapped = wrapDb(world.d1);

    assert.deepEqual(await runTestEffect(wrapped.db, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: caller }, 10))), { status: "denied" }, caller);
    assert.equal(wrapped.totalReads(), 1, caller);
  }

  assert.equal(JSON.stringify(world.database.prepare("SELECT * FROM loot_incidents ORDER BY id").all()), beforeSnapshot);

  for (const memberId of ["", "   "]) {
    const wrapped = wrapDb(world.d1);

    await assert.rejects(runTestEffect(wrapped.db, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: memberId }, 10))), /actor must be identified/u);
    assert.equal(wrapped.totalReads(), 0);
  }

  for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_MEMBER_LOOT_INCIDENTS_LIMIT + 1]) {
    const wrapped = wrapDb(world.d1);

    await assert.rejects(runTestEffect(wrapped.db, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: RAIDER }, limit))), /limit/u);
    assert.equal(wrapped.totalReads(), 0);
  }

  const malformedCases: readonly (readonly object[])[] = [
    [{ ...SENTINEL_INCIDENT, authorized: 0 }],
    [{ ...SENTINEL_INCIDENT, extra: true }],
    [SENTINEL_INCIDENT, VALID_INCIDENT],
    [VALID_INCIDENT, SENTINEL_INCIDENT],
    [{ ...SENTINEL_INCIDENT, item_name: "Unexpected" }],
    [{ ...SENTINEL_INCIDENT, raid_id: 1 }],
    [{ ...VALID_INCIDENT, kind: null }],
    [{ ...VALID_INCIDENT, item_name: null }],
    [{ ...VALID_INCIDENT, summary: null }],
    [{ ...VALID_INCIDENT, source: null }],
    [{ ...VALID_INCIDENT, recorded_at: null }],
    [{ ...VALID_INCIDENT, kind: "unknown" }],
    [{ ...VALID_INCIDENT, source: "unknown" }],
    [{ ...VALID_INCIDENT, from_member_id: OTHER, to_member_id: OFFICER }],
    [{ ...VALID_INCIDENT, from_member_id: null, to_member_id: null }],
    [VALID_INCIDENT, VALID_INCIDENT],
    [VALID_INCIDENT, { ...VALID_INCIDENT, id: 8 }, { ...VALID_INCIDENT, id: 9 }],
  ];

  for (const rows of malformedCases) {
    await assert.rejects(runTestEffect(fakeDbReturning(rows), Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: RAIDER }, 2))), /unverified|incomplete|unrelated|duplicate|more rows/u);
  }
});

test("guarded incident read uses member indexes as unrelated rows grow", async t => {
  const world = seedWorld();
  t.after(world.close);
  const ownId = world.addIncident({ kind: "other", item: "Own Item", from: null, to: RAIDER, summary: "Mine." });

  for (let i = 0; i < 1_000; i += 1) {
    world.addIncident({ kind: "other", item: `Other ${i}`, from: OTHER, to: OFFICER, summary: "Unrelated." });
  }

  const wrapped = wrapDb(world.d1, {
    onRecordBefore: (_count, query) => {
      const plan = world.database.prepare(`EXPLAIN QUERY PLAN ${query}`).all(RAIDER, RAIDER, RAIDER, 25);
      const text = plan.map(row => String(row["detail"])).join("\n");

      assert.doesNotMatch(text, /SCAN i\b/u);
      assert.match(text, /idx_loot_incidents_from/u);
      assert.match(text, /idx_loot_incidents_to/u);
    },
  });

  const result = await runTestEffect(wrapped.db, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: RAIDER }, 25)));

  assert.equal(wrapped.recordReads(), 1);
  assert.equal(result.status, "ok");
  assert.deepEqual(result.incidents.map(entry => entry.id), [ownId]);
});

test("officer /officer loot incidents and catalog definitions stay unchanged", async t => {
  const world = seedWorld();
  t.after(world.close);
  world.addIncident({ kind: "other", item: "Officer Item", from: OTHER, to: null, summary: "Visible to officers." });

  const denied = await runDiscordCommand(world.d1, RAIDER, "officer", ["officer", "loot", "incidents"]);
  const allowed = await runDiscordCommand(world.d1, OFFICER, "officer", ["officer", "loot", "incidents"]);

  assert.equal(denied.reply.data.content, RECORD_REFUSALS.not_authorized);
  assert.match(allowed.reply.data.content, /Officer Item/u);

  const stack = quietStack(11);
  t.after(() => stack.close());
  const row = { message_id: "700000000000000210", channel_id: "700000000000000211", requester_id: fixtureId("member.m02"), request_text: "x", created_at: stack.now, reference_id: null };
  const parts = (officer: boolean) => ({ holds: rolesOf(officer ? "officer" : "member"), dm: false, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" });
  const expected = withSkillPointer(toolDefinition(myLootIncidentsContract));

  for (const [audience, officer] of [["member", false], ["officer", true]] as const) {
    const offline = agentToolDefinitions(audience).find(entry => entry.function.name === "my_loot_incidents");
    const runtime = (await runTestEffect(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, parts(officer)))).find(entry => entry.definition.function.name === "my_loot_incidents")?.definition;

    assert.equal(JSON.stringify(offline), JSON.stringify(expected), `${audience} offline`);
    assert.equal(JSON.stringify(runtime), JSON.stringify(expected), `${audience} runtime`);
  }
});
