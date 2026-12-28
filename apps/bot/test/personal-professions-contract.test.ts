import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import { unconfirmedWrite } from "@tiger/core/pi-bot";
import { type PlanCharacter, type PlanView, ProfessionStore } from "../src/stores/profession-store.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID as STACK_GUILD_ID, fixtureId } from "../corpus/world.ts";
import {
  professionTools,
  runMyProfessions,
  runUpdateMyProfessions,
} from "../src/agent-professions.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import {
  MY_PROFESSIONS_CHOOSE_MESSAGE,
  MY_PROFESSIONS_INVALID_MESSAGE,
  MY_PROFESSIONS_UNAVAILABLE_MESSAGE,
  MyProfessionsAccess,
  MyProfessionsRequest,
  PROFESSIONS_NOT_CONFIGURED_MESSAGE,
  UPDATE_MY_PROFESSIONS_INVALID_MESSAGE,
  UPDATE_MY_PROFESSIONS_NO_CHANGES_MESSAGE,
  UPDATE_MY_PROFESSIONS_READ_TOKEN_MESSAGE,
  UPDATE_MY_PROFESSIONS_REPLAY_CONFLICT_MESSAGE,
  UPDATE_MY_PROFESSIONS_STALE_MESSAGE,
  UpdateMyProfessionsAccess,
  UpdateMyProfessionsEvidenceUnavailable,
  UpdateMyProfessionsRequest,
  type MyProfessionsLoadedReply,
  type SavedProfessionPlanPayload,
  myProfessions,
  myProfessionsContract,
  projectMyProfessionsTool,
  projectUpdateMyProfessionsTool,
  updateMyProfessions,
  updateMyProfessionsContract,
} from "../src/capabilities/professions.ts";
import { signCommandId, type CommandComponentInput, type CommandInput } from "../src/command-context.ts";
import { handleProfessionsCommand, prepareProfessionsComponent, type ProfessionsEnv } from "../src/professions.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runExit, type WithDb, runPrepared, invokeCapability as invoke, runCapability as run, runPure } from "./run-effect.ts";
import { boundRun, boundTools } from "./bound-tools.ts";

const NOW = "2026-12-16T18:00:00.000Z";

const FORM_SECRET = "test-form-secret-at-least-32-chars!";

const OWNER = "410000000000000001";

const OTHER = "410000000000000002";

const OFFICER = "410000000000000003";

const EMPTY_MEMBER = "410000000000000004";

const RETRY_REPLY = "The bot didn't get an answer. Try again in a minute.";

const BOT_ID = "100000000000000001";


const readSource = (relativePath: string): string => readFileSync(new URL(relativePath, import.meta.url), "utf8");

const makeProfessionTools = async (
  env: Parameters<typeof runTestEffect>[0] & Parameters<typeof professionTools>[0],
  input: Parameters<typeof professionTools>[1],
) => {
  const built = await boundTools(env, professionTools(env, input));

  return built.map((item, index) => ({
    definition: item.definition,
    run: boundRun(env, () => professionTools(env, input), index),
  }));
};

const replySchema = Schema.Struct({
  type: Schema.Finite,
  data: Schema.optional(Schema.Struct({
    content: Schema.optional(Schema.String),
    flags: Schema.optional(Schema.Finite),
    custom_id: Schema.optional(Schema.String),
    components: Schema.optional(Schema.Array(Schema.Unknown)),
  })),
});

const toolApiSchema = Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
});

const wireCharacter = Schema.Struct({
  id: Schema.Finite,
  name: Schema.String,
  className: Schema.String,
  spec: Schema.String,
  isMain: Schema.Boolean,
  hasPlan: Schema.Boolean,
});

const wirePlan = Schema.Struct({
  primary: Schema.Array(Schema.String),
  secondary: Schema.Array(Schema.String),
  status: Schema.Literals(["tentative", "confirmed"]),
  flexible: Schema.Boolean,
  revision: Schema.Finite,
  updatedAt: Schema.String,
});

const readWireSchema = Schema.Struct({
  character: wireCharacter,
  plan: Schema.NullOr(wirePlan),
  characters: Schema.Array(wireCharacter),
  revision: Schema.Finite,
  readToken: Schema.String,
});

const savedWireSchema = Schema.Struct({
  outcome: Schema.Literals(["created", "updated"]),
  character: wireCharacter,
  plan: wirePlan,
});

interface DbHooks {
  readonly onPrepare?: (query: string) => void;
  readonly onFirst?: (query: string) => void;
  readonly onAll?: (query: string) => void;
  readonly onBatch?: (
    statements: readonly D1PreparedStatement[],
    execute: () => Promise<readonly D1Result[]>,
  ) => Promise<readonly D1Result[]>;
}

function wrapDb(base: D1Database, hooks: DbHooks = {}): D1Database {
  const rawStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const batch = base.batch?.bind(base);

  const wrap = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind: (...values) => wrap(query, stmt.bind(...values)),
      first: <T extends object>() => {
        hooks.onFirst?.(query);

        return stmt.first<T>();
      },
      all: <T extends object>() => {
        hooks.onAll?.(query);

        return stmt.all<T>();
      },
      run: () => stmt.run(),
    };

    rawStatements.set(wrapped, stmt);

    return wrapped;
  };

  assert.ok(batch);

  return {
    prepare: query => {
      hooks.onPrepare?.(query);

      return wrap(query, base.prepare(query));
    },
    batch: statements => {
      const unwrapped = statements.map(stmt => rawStatements.get(stmt) ?? stmt);
      const execute = () => batch(unwrapped);

      return hooks.onBatch === undefined ? execute() : hooks.onBatch(unwrapped, execute);
    },
  };
}

function makeFixture(options: { readonly enableForum?: boolean } = {}) {
  const { database, d1 } = openMigratedDatabase();
  const sent: string[] = [];

  database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Owner', 'raider', '[]', ?), (?, 'Other', 'raider', '[]', ?), (?, 'Officer', 'officer', '[]', ?), (?, 'Empty', 'trial', '[]', ?)",
  ).run(OWNER, NOW, OTHER, NOW, OFFICER, NOW, EMPTY_MEMBER, NOW);

  database.prepare(
    "INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alder', 'Stone', 'warrior', 'protection', 'tank', 1), (2, ?, 'Birch', 'Vale', 'mage', 'frost', 'ranged', 1)",
  ).run(OWNER, OTHER);

  if (options.enableForum === true) {
    database.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('profession_forum', ?, ?)",
    ).run(JSON.stringify({
      enabled: true,
      forum_id: "300000000000000003",
      category_id: "300000000000000002",
      allowed_role_ids: ["200000000000000002"],
      bot_user_id: BOT_ID,
    }), NOW);
  }

  const env: WithDb<ProfessionsEnv & { readonly DISCORD_GUILD_ID: string }> = {
    DB: d1,
    JOBS: { async send(input) { sent.push(input.id); } },
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: "200000000000000001",
    FORM_SECRET,
  };

  return { database, d1, env, sent };
}

function seedRequest(database: DatabaseSync, messageId: string, requesterId: string): void {
  database.prepare(
    "INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state) VALUES (?, ?, 'Owner#0', '300000000000000001', 'prof', ?, '2026-12-16', 'received')",
  ).run(messageId, requesterId, NOW);
}

function command(path: readonly [string, ...string[]], actorId: string): CommandInput {
  return { id: "700000000000000001", actorId, token: "t", channelId: null, name: path[0], path, values: new Map(), users: {} };
}

function component(
  type: 3 | 5,
  actorId: string,
  customId: string,
  extra: Partial<Pick<CommandComponentInput, "selected" | "selectedValues">> = {},
): CommandComponentInput {
  return {
    id: "700000000000000002",
    type,
    actorId,
    token: "t",
    channelId: null,
    customId,
    values: new Map(),
    selectedValues: extra.selectedValues ?? [],
    selected: extra.selected ?? new Map(),
    messageId: null,
  };
}

const modalAnswers = (primary: readonly string[], secondary: readonly string[], status = "tentative", flexible = "yes"): ReadonlyMap<string, readonly string[]> =>
  new Map([["primary", primary], ["secondary", secondary], ["status", [status]], ["flexible", [flexible]]]);

async function parseResponse(response: Response | null) {
  assert.ok(response !== null);

  return Schema.decodeUnknownSync(replySchema)(await response.json());
}

test("personal profession contracts preserve exact tool definitions, digests, and strict wire decoders", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  assert.equal(myProfessions.contract, myProfessionsContract);
  assert.equal(updateMyProfessions.contract, updateMyProfessionsContract);

  for (const contract of [myProfessionsContract, updateMyProfessionsContract]) {
    assert.equal(contract.parameters["$schema"], "https://json-schema.org/draft/2020-12/schema");
  }

  const [readTool, updateTool] = await makeProfessionTools(f.env, { requester: OWNER, requestId: "req-1", now: NOW });

  assert.ok(readTool !== undefined && updateTool !== undefined);
  assert.deepEqual(readTool.definition, toolDefinition(myProfessionsContract));
  assert.deepEqual(updateTool.definition, toolDefinition(updateMyProfessionsContract));

  const sampleCharacter: PlanCharacter = { id: 1, name: "Alder Stone", className: "warrior", spec: "protection", isMain: true, hasPlan: true };

  const leakedRead: MyProfessionsLoadedReply & { readonly member_id: string } = {
    character: sampleCharacter,
    plan: null,
    characters: [sampleCharacter],
    revision: 0,
    readToken: "tok",
    member_id: OWNER,
  };

  await assert.rejects(runPure(projectMyProfessionsTool(() => Effect.promise(async () => leakedRead)).run("{}")));

  const leakedWrite: SavedProfessionPlanPayload & { readonly member_id: string } = {
    outcome: "created",
    character: sampleCharacter,
    plan: { primary: ["alchemy"], secondary: [], status: "confirmed", flexible: false, revision: 1, updatedAt: NOW },
    member_id: OWNER,
  };

  await assert.rejects(runPure(projectUpdateMyProfessionsTool(() => Effect.promise(async () => leakedWrite)).run(JSON.stringify({ characterId: 1, revision: 0, readToken: "tok" }))));
});

async function professionRun(t: { after(run: () => void): void }, prompt: string) {
  const stack = quietStack(31);
  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const dm = stack.sim.openDm(member);
  const runId = stack.sim.say(dm, member, prompt);
  await stack.hook(runId, dm, member, prompt, null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test', lease_until = ? WHERE run_id = ?")
    .run(new Date(Date.parse(NOW) + 120_000).toISOString(), runId);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1, requester: member, guild: STACK_GUILD_ID, channel: dm, dm: true, run: runId, exp: Math.floor(Date.parse(NOW) / 1_000) + RUN_TOKEN_SECONDS,
  });

  return { stack, token };
}

test("chat, HTTP, Discord, adapter, run, and runEffect execute the real Effect handlers once", async t => {
  const f = makeFixture({ enableForum: true });
  t.after(() => f.database.close());

  const readSpy = mock.method(myProfessions, "handler");
  const writeSpy = mock.method(updateMyProfessions, "handler");
  t.after(() => {
    readSpy.mock.restore();
    writeSpy.mock.restore();
  });

  let expectedReads = 0;
  let expectedWrites = 0;

  const expectDelta = (reads: number, writes: number, label: string) => {
    expectedReads += reads;
    expectedWrites += writes;
    assert.equal(readSpy.mock.callCount(), expectedReads, `read count: ${label}`);
    assert.equal(writeSpy.mock.callCount(), expectedWrites, `write count: ${label}`);
  };

  assert.equal((await runTestEffect(f.d1, Effect.flatMap(ProfessionStore, store => store.characters({ member_id: OWNER })))).length, 1);
  expectDelta(0, 0, "direct core call control");

  const ctx = { env: f.env, now: NOW };
  const [readTool, updateTool] = await makeProfessionTools(f.env, { requester: OWNER, requestId: "req-count", now: NOW });
  assert.ok(readTool !== undefined && updateTool !== undefined);

  assert.deepEqual(JSON.parse(await readTool.run("{")), { error: MY_PROFESSIONS_INVALID_MESSAGE });
  assert.deepEqual(JSON.parse(await readTool.run('{"characterId":0}')), { error: MY_PROFESSIONS_INVALID_MESSAGE });
  assert.deepEqual(JSON.parse(await updateTool.run("{")), { error: UPDATE_MY_PROFESSIONS_INVALID_MESSAGE });
  assert.deepEqual(JSON.parse(await updateTool.run('{"characterId":1,"revision":0}')), { error: UPDATE_MY_PROFESSIONS_INVALID_MESSAGE });
  assert.deepEqual(JSON.parse(await updateTool.run('{"characterId":1,"revision":0,"readToken":"t","memberId":"other"}')), { error: UPDATE_MY_PROFESSIONS_INVALID_MESSAGE });
  assert.equal((await runTestEffect(f.env, runMyProfessions(f.env, { memberId: OWNER, source: "chat" }, { extra: 1 }))).kind, "invalid");
  assert.equal((await runTestEffect(f.env, runUpdateMyProfessions(f.env, { memberId: OWNER, source: "discord", now: NOW }, { characterId: 0, revision: 0 }))).kind, "invalid");

  const openId = await signCommandId("professions", "open", "plans", FORM_SECRET);
  const pickId = await signCommandId("professions", "pick", "plans", FORM_SECRET);
  const save0Id = await signCommandId("professions", "save", "1_0", FORM_SECRET);
  const save0ZeroId = await signCommandId("professions", "save", "0_0", FORM_SECRET);
  const tampered = `${save0Id.slice(0, -1)}${save0Id.endsWith("A") ? "B" : "A"}`;
  const wrongScope = await signCommandId("survey", "open", "2026_12", FORM_SECRET);

  assert.equal(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, OWNER, tampered), ctx)), null);
  assert.equal(await runPrepared(ctx.env, prepareProfessionsComponent(component(3, OWNER, wrongScope), ctx)), null);
  assert.match((await parseResponse(await runPrepared(ctx.env, prepareProfessionsComponent(component(3, OWNER, pickId, { selectedValues: ["0"] }), ctx)))).data?.content ?? "", /isn't on your list/u);
  assert.match((await parseResponse(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, OWNER, await signCommandId("professions", "save", "abc", FORM_SECRET), { selected: modalAnswers(["alchemy"], []) }), ctx)))).data?.content ?? "", /doesn't match a plan/u);
  assert.match((await parseResponse(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, OWNER, save0ZeroId, { selected: modalAnswers(["alchemy"], []) }), ctx)))).data?.content ?? "", /Can't find that character/u);
  assert.match((await parseResponse(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, OWNER, save0Id, { selected: modalAnswers(["alchemy", "mining", "skinning"], []) }), ctx)))).data?.content ?? "", /one or two primary/u);
  expectDelta(0, 0, "invalid inputs and bad Discord signatures skip handlers");

  assert.equal((await parseResponse(await runTestEffect(ctx.env, handleProfessionsCommand(command(["professions"], OWNER), ctx)))).type, 9);
  expectDelta(1, 0, "Discord /me professions");
  assert.equal((await parseResponse(await runPrepared(ctx.env, prepareProfessionsComponent(component(3, OWNER, openId), ctx)))).type, 9);
  expectDelta(1, 0, "Discord open button");
  assert.equal((await parseResponse(await runPrepared(ctx.env, prepareProfessionsComponent(component(3, OWNER, pickId, { selectedValues: ["1"] }), ctx)))).type, 9);
  expectDelta(1, 0, "Discord pick select");

  seedRequest(f.database, "req-count", OWNER);
  const chatRead = Schema.decodeUnknownSync(readWireSchema, strictFields)(JSON.parse(await readTool.run("{}")));
  expectDelta(1, 0, "chat my_professions");

  const createdRaw = await updateTool.run(JSON.stringify({
    characterId: 1,
    revision: chatRead.revision,
    readToken: chatRead.readToken,
    primary: [" Alchemy ", "UNDECIDED"],
    secondary: [" FISHING "],
    status: "tentative",
    flexible: true,
  }), { id: "call-create" });

  const created = Schema.decodeUnknownSync(savedWireSchema, strictFields)(JSON.parse(createdRaw));
  assert.equal(created.outcome, "created");
  assert.deepEqual(created.plan.primary, ["alchemy", "undecided"]);
  assert.deepEqual(created.plan.secondary, ["fishing"]);
  expectDelta(0, 1, "chat update_my_professions create");
  assert.equal(f.sent.filter(id => id === "profession_forum").length, 1);

  const save1Id = await signCommandId("professions", "save", "1_1", FORM_SECRET);

  const discordSaved = await parseResponse(await runPrepared(ctx.env, prepareProfessionsComponent(
    component(5, OWNER, save1Id, { selected: modalAnswers(["enchanting"], ["cooking"], "confirmed", "no") }),
    ctx,
  )));

  assert.match(discordSaved.data?.content ?? "", /^Updated\. \*\*Alder Stone:\*\* Enchanting \(confirmed\)\. Secondary: Cooking\. Keeping this plan\./u);
  expectDelta(0, 1, "Discord save modal");
  assert.equal(requireRow(f.database, "SELECT revision FROM profession_plans WHERE character_id = 1", [], Schema.Struct({ revision: Schema.Finite })).revision, 2);

  const adapterRead = await runTestEffect(f.env, runMyProfessions(f.env, { memberId: OWNER, source: "discord" }, { characterId: 1 }));
  assert.equal(adapterRead.kind, "loaded");
  expectDelta(1, 0, "runMyProfessions");

  const runRead = await run(myProfessions, {}, Context.make(MyProfessionsRequest, { source: "chat" }).pipe(
    Context.add(MyProfessionsAccess, {
      authorize: () => Effect.succeed({
        memberId: OWNER,
        characters: () => Effect.succeed([]),
        view: () => Effect.succeed(null),
      }),
    }),
  ));

  assert.ok(Result.isSuccess(runRead) && runRead.success.outcome === "choose_character");
  expectDelta(1, 0, "direct run(myProfessions)");

  const { stack, token } = await professionRun(t, "professions");

  const post = async (family: "read" | "write", name: string, callId: string, args: string, auth = token) => {
    const response = await runPrepared(stack.env, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/${name}`, {
      method: "POST",
      headers: { authorization: `Bearer ${auth}` },
      body: JSON.stringify({ callId, arguments: args }),
    }), stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
  };

  assert.equal((await post("read", "my_professions", "c-unauth", "{}", "")).status, 401);
  assert.equal((await post("write", "my_professions", "c-fam", "{}")).status, 403);
  assert.deepEqual(JSON.parse((await post("read", "my_professions", "c-bad", '{"characterId":0}')).body.text), { error: MY_PROFESSIONS_INVALID_MESSAGE });
  assert.deepEqual(JSON.parse((await post("write", "update_my_professions", "c-badw", '{"extra":1}')).body.text), { error: UPDATE_MY_PROFESSIONS_INVALID_MESSAGE });
  expectDelta(0, 0, "HTTP unauthorized and invalid calls skip handlers");

  const httpReadRes = await post("read", "my_professions", "c-read", "{}");
  assert.equal(httpReadRes.status, 200);
  const httpRead = Schema.decodeUnknownSync(readWireSchema, strictFields)(JSON.parse(httpReadRes.body.text));
  expectDelta(1, 0, "HTTP POST /agent-tools/read/my_professions");

  const httpWriteRes = await post("write", "update_my_professions", "c-write", JSON.stringify({
    characterId: httpRead.character.id,
    revision: httpRead.revision,
    readToken: httpRead.readToken,
    primary: ["mining"],
    secondary: [],
    status: "confirmed",
    flexible: false,
  }));

  assert.equal(httpWriteRes.status, 200);
  assert.equal(Schema.decodeUnknownSync(savedWireSchema, strictFields)(JSON.parse(httpWriteRes.body.text)).outcome, "created");
  expectDelta(0, 1, "HTTP POST /agent-tools/write/update_my_professions");

  await assert.rejects(invoke(myProfessions, { characterId: -1 }, Context.make(MyProfessionsRequest, { source: "chat" }).pipe(
    Context.add(MyProfessionsAccess, { authorize: () => Effect.die(new Error("must not run")) }),
  )), error => error instanceof InvalidInput);
  expectDelta(0, 0, "invoke InvalidInput skips handler");
});

test("selection, ownership, unconfigured signing, partial updates, and legacy receipt replay preserve exact behavior", async t => {
  const f = makeFixture({ enableForum: true });
  t.after(() => f.database.close());
  const ctx = { env: f.env, now: NOW };

  const noSecretEnv = { ...f.env, FORM_SECRET: "" };
  let prepares = 0;
  const countedNoSecret = { ...noSecretEnv, DB: wrapDb(f.d1, { onPrepare: () => { prepares += 1; } }) };
  const [unconfRead, unconfWrite] = await makeProfessionTools(countedNoSecret, { requester: OWNER, requestId: "req-unconf", now: NOW });
  assert.ok(unconfRead !== undefined && unconfWrite !== undefined);
  assert.deepEqual(JSON.parse(await unconfRead.run('{"extra":1}')), { error: MY_PROFESSIONS_INVALID_MESSAGE });
  assert.deepEqual(JSON.parse(await unconfRead.run("{}")), { error: PROFESSIONS_NOT_CONFIGURED_MESSAGE });
  assert.deepEqual(JSON.parse(await unconfWrite.run('{"extra":1}')), { error: UPDATE_MY_PROFESSIONS_INVALID_MESSAGE });
  assert.deepEqual(JSON.parse(await unconfWrite.run(JSON.stringify({ characterId: 1, revision: 0, readToken: "bad" }))), { error: PROFESSIONS_NOT_CONFIGURED_MESSAGE });
  assert.equal(prepares, 0, "unconfigured tools must not touch DB");

  f.database.prepare("UPDATE characters SET is_main = 0 WHERE id = 1").run();
  assert.equal((await parseResponse(await runTestEffect(ctx.env, handleProfessionsCommand(command(["professions"], OWNER), ctx)))).type, 9);
  const [ownerRead, ownerWrite] = await makeProfessionTools(f.env, { requester: OWNER, requestId: "req-owner", now: NOW });
  assert.ok(ownerRead !== undefined && ownerWrite !== undefined);
  assert.deepEqual(JSON.parse(await ownerRead.run("{}")).outcome, "choose_character");
  assert.equal(JSON.parse(await ownerRead.run("{}")).error, MY_PROFESSIONS_CHOOSE_MESSAGE);

  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (3, ?, 'Alder', 'Two', 'mage', 'fire', 'ranged', 0)").run(OWNER);
  f.database.prepare("UPDATE characters SET is_main = 1 WHERE id = 1").run();
  assert.equal((await parseResponse(await runTestEffect(ctx.env, handleProfessionsCommand(command(["professions"], OWNER), ctx)))).type, 4);
  const mainRead = Schema.decodeUnknownSync(readWireSchema, strictFields)(JSON.parse(await ownerRead.run("{}")));
  assert.equal(mainRead.character.id, 1);

  const twoMains: readonly PlanCharacter[] = [
    { id: 10, name: "One Main", className: "warrior", spec: "arms", isMain: true, hasPlan: false },
    { id: 11, name: "Two Main", className: "mage", spec: "frost", isMain: true, hasPlan: false },
  ];

  for (const source of ["chat", "discord"] as const) {
    const ambiguous = await run(myProfessions, {}, Context.make(MyProfessionsRequest, { source }).pipe(
      Context.add(MyProfessionsAccess, {
        authorize: () => Effect.succeed({ memberId: OWNER, characters: () => Effect.succeed(twoMains), view: () => Effect.succeed(null) }),
      }),
    ));

    assert.ok(Result.isSuccess(ambiguous) && ambiguous.success.outcome === "choose_character", `two mains on ${source}`);
  }

  assert.match((await parseResponse(await runTestEffect(ctx.env, handleProfessionsCommand(command(["professions"], EMPTY_MEMBER), ctx)))).data?.content ?? "", /No characters yet/u);
  const [emptyRead] = await makeProfessionTools(f.env, { requester: EMPTY_MEMBER, requestId: "req-empty", now: NOW });
  assert.ok(emptyRead !== undefined);
  assert.deepEqual(JSON.parse(await emptyRead.run("{}")), { outcome: "choose_character", characters: [], error: MY_PROFESSIONS_CHOOSE_MESSAGE });

  const [officerRead] = await makeProfessionTools(f.env, { requester: OFFICER, requestId: "req-officer", now: NOW });
  assert.ok(officerRead !== undefined);
  assert.match(JSON.parse(await officerRead.run('{"characterId":1}')).error, /not on your active/u);
  const foreignSave = await signCommandId("professions", "save", "1_0", FORM_SECRET);
  assert.match((await parseResponse(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, OFFICER, foreignSave, { selected: modalAnswers(["alchemy"], []) }), ctx)))).data?.content ?? "", /Can't find that character/u);

  seedRequest(f.database, "req-owner", OWNER);

  const createArgs = JSON.stringify({
    characterId: 1,
    revision: 0,
    readToken: mainRead.readToken,
    primary: ["alchemy", "herbalism"],
    secondary: ["cooking", "first_aid"],
    status: "confirmed",
    flexible: true,
  });

  assert.equal(Schema.decodeUnknownSync(savedWireSchema, strictFields)(JSON.parse(await ownerWrite.run(createArgs, { id: "c-init" }))).outcome, "created");

  const rev1Read = Schema.decodeUnknownSync(readWireSchema, strictFields)(JSON.parse(await ownerRead.run('{"characterId":1}')));
  assert.deepEqual(JSON.parse(await ownerWrite.run(JSON.stringify({ characterId: 1, revision: 1, readToken: rev1Read.readToken }))), { error: UPDATE_MY_PROFESSIONS_NO_CHANGES_MESSAGE });

  const clearSecondary = Schema.decodeUnknownSync(savedWireSchema, strictFields)(JSON.parse(await ownerWrite.run(JSON.stringify({ characterId: 1, revision: 1, readToken: rev1Read.readToken, secondary: [] }))));
  assert.deepEqual(clearSecondary.plan, { primary: ["alchemy", "herbalism"], secondary: [], status: "confirmed", flexible: true, revision: 2, updatedAt: NOW });
  assert.deepEqual(JSON.parse(await ownerWrite.run(JSON.stringify({ characterId: 1, revision: 1, readToken: rev1Read.readToken, primary: ["mining"] }))), { outcome: "stale", error: UPDATE_MY_PROFESSIONS_STALE_MESSAGE });

  const legacyReq = "req-legacy";
  const legacyCall = "call-legacy";
  seedRequest(f.database, legacyReq, OWNER);
  const legacyToken = await signCommandId("prof", "read", "1_2", `${FORM_SECRET}:${OWNER}:${legacyReq}`);
  const legacyRaw = JSON.stringify({ characterId: 1, revision: 2, readToken: legacyToken, primary: ["tailoring"] });

  const legacySaved = JSON.stringify({
    outcome: "updated",
    character: { id: 1, name: "Alder Stone", className: "warrior", spec: "protection", isMain: true, hasPlan: true },
    plan: { primary: ["tailoring"], secondary: [], status: "confirmed", flexible: true, revision: 3, updatedAt: NOW },
  });

  f.database.prepare(
    "INSERT INTO profession_tool_calls (request_id, call_id, requester_id, arguments, result, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(legacyReq, legacyCall, OWNER, legacyRaw, legacySaved, NOW);

  let queueCalls = 0;
  const legacyEnv = { ...f.env, JOBS: { async send() { queueCalls += 1; } } };
  const [, legacyWrite] = await makeProfessionTools(legacyEnv, { requester: OWNER, requestId: legacyReq, now: NOW });
  assert.ok(legacyWrite !== undefined);
  assert.equal(await legacyWrite.run(legacyRaw, { id: legacyCall }), legacySaved);
  assert.equal(queueCalls, 0, "replay must not re-queue forum refresh");

  const reordered = JSON.stringify({ primary: ["tailoring"], characterId: 1, revision: 2, readToken: legacyToken });
  assert.deepEqual(JSON.parse(await legacyWrite.run(reordered, { id: legacyCall })), { error: UPDATE_MY_PROFESSIONS_REPLAY_CONFLICT_MESSAGE });

  const [, otherRunWrite] = await makeProfessionTools(legacyEnv, { requester: OWNER, requestId: "req-other", now: NOW });
  assert.ok(otherRunWrite !== undefined);
  assert.deepEqual(JSON.parse(await otherRunWrite.run(legacyRaw)), { error: UPDATE_MY_PROFESSIONS_READ_TOKEN_MESSAGE });

  f.database.prepare("UPDATE profession_tool_calls SET result = ? WHERE request_id = ? AND call_id = ?")
    .run(JSON.stringify({ secret: "SecretCorruptValue" }), legacyReq, legacyCall);

  const corrupt = await runTestEffect(f.env, runUpdateMyProfessions(f.env, {
    memberId: OWNER,
    source: "chat",
    now: NOW,
    requestId: legacyReq,
    readToken: legacyToken,
    call: { id: legacyCall, rawArguments: legacyRaw },
  }, { characterId: 1, revision: 2, primary: ["tailoring"] }));

  assert.equal(corrupt.kind, "unavailable_evidence");
  assert.equal(corrupt.decision.reason, "replay");
  assert.equal(corrupt.decision.message.includes("SecretCorruptValue"), false);
  assert.ok(corrupt.cause instanceof D1Failed);
  assert.equal(corrupt.cause.operation, "profession.decodeReceipt");

  const raceReadDb = wrapDb(f.d1, {
    onFirst: query => {
      if (query.includes("FROM characters AS c") && query.includes("AND c.id = ?")) {
        f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 1").run(NOW);
      }
    },
  });

  f.database.prepare("DELETE FROM characters WHERE id = 3").run();
  assert.match((await parseResponse(await runTestEffect(raceReadDb, handleProfessionsCommand(command(["professions"], OWNER), { env: { ...f.env }, now: NOW })))).data?.content ?? "", /No characters yet/u);

  const fChat = makeFixture({ enableForum: true });
  const fDiscord = makeFixture({ enableForum: true });
  t.after(() => {
    fChat.database.close();
    fDiscord.database.close();
  });

  seedRequest(fChat.database, "req-eq", OWNER);
  const [eqRead, eqWrite] = await makeProfessionTools(fChat.env, { requester: OWNER, requestId: "req-eq", now: NOW });
  assert.ok(eqRead !== undefined && eqWrite !== undefined);
  const eqTok = Schema.decodeUnknownSync(readWireSchema, strictFields)(JSON.parse(await eqRead.run("{}"))).readToken;
  await eqWrite.run(JSON.stringify({ characterId: 1, revision: 0, readToken: eqTok, primary: ["blacksmithing", "mining"], secondary: ["cooking"], status: "confirmed", flexible: false }));
  const eqSaveId = await signCommandId("professions", "save", "1_0", FORM_SECRET);
  await runPrepared(fDiscord.env, prepareProfessionsComponent(component(5, OWNER, eqSaveId, { selected: modalAnswers(["blacksmithing", "mining"], ["cooking"], "confirmed", "no") }), { env: fDiscord.env, now: NOW }));

  const planState = (db: DatabaseSync) => ({
    plan: db.prepare("SELECT character_id, member_id, status, flexible, revision, updated_at FROM profession_plans ORDER BY character_id").all(),
    entries: db.prepare("SELECT character_id, slot, profession FROM profession_plan_entries ORDER BY slot, profession").all(),
    forumRevision: db.prepare("SELECT revision FROM profession_forum WHERE id = 1").get()?.["revision"],
  });

  assert.deepEqual(planState(fChat.database), planState(fDiscord.database));
  assert.deepEqual(fChat.sent, fDiscord.sent);
});

test("Discord asks the member to check the plan only when a save may have committed", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());
  const id = await signCommandId("professions", "save", "1_0", FORM_SECRET);

  const submit = async (db: D1Database) => parseResponse(await runPrepared(db, prepareProfessionsComponent(
    component(5, OWNER, id, { selected: modalAnswers(["alchemy"], []) }),
    { env: { ...f.env }, now: NOW },
  )));

  const before = await submit({ prepare: query => f.d1.prepare(query) });

  assert.equal(before.data?.content, RETRY_REPLY);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 0);

  const after = await submit(wrapDb(f.d1, {
    onBatch: async (_statements, execute) => {
      await execute();
      throw new Error("private database failure");
    },
  }));

  assert.equal(f.database.prepare("SELECT revision FROM profession_plans WHERE character_id = 1").get()?.["revision"], 1);
  assert.equal(after.data?.flags, 64);
  assert.equal(after.data?.content, "Your profession plan update could not be confirmed. Check your plan before trying again.");
});

test("faults separate unavailable_evidence from unknown_commit, hide private causes, preserve queue tolerance, and propagate LeaseLost", async t => {
  const f = makeFixture({ enableForum: true });
  t.after(() => f.database.close());

  const secretError = new Error("D1_INTERNAL_SECRET_TOKEN_999");

  const readFailDb = wrapDb(f.d1, { onPrepare: () => { throw secretError; } });
  const readFail = await runTestEffect(readFailDb, runMyProfessions({ FORM_SECRET }, { memberId: OWNER, source: "chat" }, {}));
  assert.equal(readFail.kind, "unavailable_evidence");
  assert.equal(readFail.decision.message, MY_PROFESSIONS_UNAVAILABLE_MESSAGE);
  assert.equal(readFail.decision.message.includes("SECRET_TOKEN"), false);
  assert.ok(readFail.cause instanceof D1Failed);
  assert.equal(readFail.cause.operation, "profession.characters");
  assert.equal(readFail.cause.cause, secretError);

  const typedReadEnv = { ...f.env, DB: readFailDb };
  const [typedReadTool] = professionTools(typedReadEnv, { requester: OWNER, requestId: "req-typed", now: NOW });
  assert.ok(typedReadTool !== undefined);
  const typed = await runExit(typedReadEnv, typedReadTool.run("{}", { id: "typed-read" }));
  assert.ok(Exit.isFailure(typed));
  assert.equal(Cause.hasDies(typed.cause), false, "a typed failure, not a defect");
  assert.equal(Cause.squash(typed.cause), secretError);

  const discordReadFail = await parseResponse(await runTestEffect(readFailDb, handleProfessionsCommand(command(["professions"], OWNER), { env: { ...f.env }, now: NOW })));
  assert.equal(discordReadFail.data?.content, RETRY_REPLY);

  const noBatchDb: D1Database = { prepare: query => f.d1.prepare(query) };

  const noBatch = await runTestEffect(noBatchDb, runUpdateMyProfessions({ FORM_SECRET }, { memberId: OWNER, source: "discord", now: NOW }, {
    characterId: 1, revision: 0, primary: ["alchemy"], secondary: [], status: "confirmed", flexible: false,
  }));

  assert.equal(noBatch.kind, "unavailable_evidence");
  assert.equal(noBatch.decision.reason, "prepare");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 0);

  let selectCount = 0;

  const preSaveFailDb = wrapDb(f.d1, {
    onFirst: query => {
      if (query.includes("FROM characters AS c")) {
        selectCount += 1;

        if (selectCount === 2) throw secretError;
      }
    },
  });

  const preSaveFail = await runTestEffect(preSaveFailDb, runUpdateMyProfessions({ FORM_SECRET }, { memberId: OWNER, source: "discord", now: NOW }, {
    characterId: 1, revision: 0, primary: ["alchemy"], secondary: [], status: "confirmed", flexible: false,
  }));

  assert.equal(preSaveFail.kind, "unavailable_evidence");
  assert.equal(preSaveFail.decision.reason, "prepare");
  assert.ok(preSaveFail.cause instanceof D1Failed);
  assert.equal(preSaveFail.cause.operation, "profession.save");
  assert.equal(preSaveFail.cause.cause, secretError);
  assert.equal(preSaveFail.decision.message.includes("SECRET_TOKEN"), false);

  const lostReplyDb = wrapDb(f.d1, {
    onBatch: async (_statements, execute) => {
      await execute();
      throw secretError;
    },
  });

  const lostReply = await runTestEffect(lostReplyDb, runUpdateMyProfessions({ FORM_SECRET }, { memberId: OWNER, source: "discord", now: NOW }, {
    characterId: 1, revision: 0, primary: ["alchemy"], secondary: [], status: "confirmed", flexible: false,
  }));

  assert.equal(lostReply.kind, "unknown_commit");
  assert.ok(lostReply.cause instanceof D1Failed);
  assert.equal(lostReply.cause.operation, "profession.save");
  assert.equal(lostReply.cause.cause, secretError);
  assert.equal(lostReply.decision.message.includes("SECRET_TOKEN"), false);
  assert.equal(f.database.prepare("SELECT revision FROM profession_plans WHERE character_id = 1").get()?.["revision"], 1);

  const failingQueue = {
    async send() { throw new Error("queue unavailable"); },
  };

  const queueTolerated = await runTestEffect(f.d1, runUpdateMyProfessions({ JOBS: failingQueue, FORM_SECRET }, { memberId: OWNER, source: "discord", now: NOW }, {
    characterId: 1, revision: 1, primary: ["mining"], secondary: [], status: "confirmed", flexible: false,
  }));

  assert.equal(queueTolerated.kind, "applied");
  assert.equal(queueTolerated.decision.outcome, "updated");

  const sampleView: PlanView = {
    character: { id: 1, name: "Alder Stone", className: "warrior", spec: "protection", isMain: true, hasPlan: true },
    plan: { primary: ["mining"], secondary: [], status: "confirmed", flexible: false, revision: 2, updatedAt: NOW },
  };

  let replayCalls = 0;

  const postRaceFail = await run(updateMyProfessions, { characterId: 1, revision: 2, primary: ["tailoring"] }, Context.make(UpdateMyProfessionsRequest, { source: "chat" }).pipe(
    Context.add(RequestTime, { now: NOW }),
    Context.add(UpdateMyProfessionsAccess, {
      authorize: () => Effect.succeed({
        memberId: OWNER,
        view: () => Effect.succeed(sampleView),
        replay: () => {
          replayCalls += 1;

          return replayCalls === 1
            ? Effect.succeed({ status: "none" as const })
            : Effect.fail(new UpdateMyProfessionsEvidenceUnavailable({ reason: "replay", message: "boom" }));
        },
        save: () => Effect.succeed("stale" as const),
      }),
    }),
  ));

  assert.ok(Result.isFailure(postRaceFail) && !(postRaceFail.failure instanceof InvalidInput));
  assert.equal(postRaceFail.failure.outcome, "unknown_commit");

  await assert.rejects(runTestEffect(f.env, runMyProfessions(f.env, { memberId: " ", source: "chat" })), /empty/u);
  await assert.rejects(runTestEffect(f.env, runUpdateMyProfessions(f.env, { memberId: " ", source: "discord", now: NOW }, { characterId: 1, revision: 0 })), /empty/u);

  const leaseErr = new LeaseLost("run closed");
  const openId = await signCommandId("professions", "open", "plans", FORM_SECRET);
  const pickId = await signCommandId("professions", "pick", "plans", FORM_SECRET);
  const saveId = await signCommandId("professions", "save", "1_2", FORM_SECRET);

  const leaseReadDb = wrapDb(f.d1, { onPrepare: () => { throw leaseErr; } });
  await assert.rejects(runTestEffect(leaseReadDb, runMyProfessions({ FORM_SECRET }, { memberId: OWNER, source: "chat" })), err => err === leaseErr);
  await assert.rejects(runTestEffect(leaseReadDb, handleProfessionsCommand(command(["professions"], OWNER), { env: { ...f.env }, now: NOW })), err => err === leaseErr);
  await assert.rejects(runPrepared(leaseReadDb, prepareProfessionsComponent(component(3, OWNER, openId), { env: { ...f.env }, now: NOW })), err => err === leaseErr);
  await assert.rejects(runPrepared(leaseReadDb, prepareProfessionsComponent(component(3, OWNER, pickId, { selectedValues: ["1"] }), { env: { ...f.env }, now: NOW })), err => err === leaseErr);
  await assert.rejects(runPrepared(leaseReadDb, prepareProfessionsComponent(component(5, OWNER, saveId, { selected: modalAnswers(["alchemy"], []) }), { env: { ...f.env }, now: NOW })), err => err === leaseErr);

  const leaseBatchDb = wrapDb(f.d1, { onBatch: async () => { throw leaseErr; } });
  await assert.rejects(runTestEffect(leaseBatchDb, runUpdateMyProfessions({ FORM_SECRET }, { memberId: OWNER, source: "discord", now: NOW }, {
    characterId: 1, revision: 2, primary: ["alchemy"], secondary: [], status: "confirmed", flexible: false,
  })), err => err === leaseErr);
  await assert.rejects(runPrepared(leaseBatchDb, prepareProfessionsComponent(component(5, OWNER, saveId, { selected: modalAnswers(["alchemy"], []) }), { env: { ...f.env }, now: NOW })), err => err === leaseErr);

  const leaseQueue = {
    async send() { throw leaseErr; },
  };

  await assert.rejects(runTestEffect(f.d1, runUpdateMyProfessions({ JOBS: leaseQueue, FORM_SECRET }, { memberId: OWNER, source: "discord", now: NOW }, {
    characterId: 1, revision: 2, primary: ["herbalism"], secondary: [], status: "confirmed", flexible: false,
  })), err => err === leaseErr);

  const { stack, token } = await professionRun(t, "professions lease");

  const callApi = async (db: D1Database, family: "read" | "write", name: string, callId: string, args: string) => {
    const response = await runPrepared(db, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/${name}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: args }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
  };

  const apiRead = Schema.decodeUnknownSync(readWireSchema, strictFields)(JSON.parse((await callApi(stack.env.DB, "read", "my_professions", "l-read", "{}")).body.text));

  const apiArgs = JSON.stringify({
    characterId: apiRead.character.id, revision: apiRead.revision, readToken: apiRead.readToken,
    primary: ["alchemy"], secondary: [], status: "confirmed", flexible: false,
  });

  const apiLeaseReadDb = wrapDb(stack.env.DB, {
    onAll: query => { if (query.includes("FROM characters AS c")) throw leaseErr; },
  });

  assert.equal((await callApi(apiLeaseReadDb, "read", "my_professions", "l-r", "{}")).status, 409);

  const apiLeaseWriteDb = wrapDb(stack.env.DB, { onBatch: async () => { throw leaseErr; } });
  assert.equal((await callApi(apiLeaseWriteDb, "write", "update_my_professions", "l-w", apiArgs)).status, 409);

  const apiFaultWriteDb = wrapDb(stack.env.DB, { onBatch: async () => { throw secretError; } });
  const apiFault = await callApi(apiFaultWriteDb, "write", "update_my_professions", "l-f", apiArgs);
  assert.equal(apiFault.status, 200);
  assert.equal(apiFault.body.isError, true);
  assert.equal(apiFault.body.text, unconfirmedWrite.text);
  assert.equal(apiFault.body.text.includes("SECRET_TOKEN"), false);
});

test("personal profession contracts preserve direct InvalidInput messages, bounds, code points, and receipt order", async () => {
  let readAuthorizeCalls = 0;
  let updateAuthorizeCalls = 0;

  const readServices = Context.make(MyProfessionsRequest, { source: "chat" }).pipe(
    Context.add(MyProfessionsAccess, {
      authorize: () => {
        readAuthorizeCalls += 1;

        return Effect.succeed({
          memberId: OWNER,
          characters: () => Effect.succeed([]),
          view: () => Effect.succeed(null),
        });
      },
    }),
  );

  const updateServices = Context.make(UpdateMyProfessionsRequest, { source: "discord" }).pipe(
    Context.add(RequestTime, { now: NOW }),
    Context.add(UpdateMyProfessionsAccess, {
      authorize: () => {
        updateAuthorizeCalls += 1;

        return Effect.succeed({
          memberId: OWNER,
          view: () => Effect.succeed(null),
          replay: () => Effect.succeed({ status: "none" as const }),
          save: () => Effect.die(new Error("save must not run without a character view")),
        });
      },
    }),
  );

  let prepares = 0;

  const unusedDb: D1Database = {
    prepare: () => {
      prepares += 1;

      return assert.fail("DB must not run on invalid input");
    },
  };

  const invalidReadInputs: readonly Schema.Json[] = [
    { characterId: 0 },
    { characterId: 1_000_000_000_000 },
    { characterId: 1.5 },
    { characterId: "1" },
    { extra: 1 },
    null,
    [],
    JSON.parse('{"__proto__":{"admin":true}}'),
    JSON.parse('{"constructor":{}}'),
    JSON.parse('{"prototype":{}}'),
    Object.assign(Object.create({ extra: 1 }), {}),
    Object.assign(Object.create({ characterId: 1 }), {}),
  ];

  for (const bad of invalidReadInputs) {
    const fromRun = await run(myProfessions, bad, readServices);

    assert.ok(Result.isFailure(fromRun) && fromRun.failure instanceof InvalidInput);
    assert.equal(fromRun.failure.message, MY_PROFESSIONS_INVALID_MESSAGE);
    assert.equal(fromRun.failure.cause, undefined);

    const fromAdapter = await runTestEffect(unusedDb, runMyProfessions({ FORM_SECRET }, { memberId: OWNER, source: "chat" }, bad));

    assert.equal(fromAdapter.kind, "invalid");
    assert.equal(fromAdapter.error.message, MY_PROFESSIONS_INVALID_MESSAGE);
    assert.equal(fromAdapter.error.cause, undefined);
  }

  const invalidUpdateInputs: readonly Schema.Json[] = [
    { characterId: 0, revision: 0 },
    { characterId: 1_000_000_000_000, revision: 0 },
    { characterId: 1, revision: -1 },
    { characterId: 1, revision: 1_000_000_000 },
    { characterId: 1, revision: 0.5 },
    { characterId: 1, revision: 0, primary: [] },
    { characterId: 1, revision: 0, primary: ["alchemy", "mining", "skinning"] },
    { characterId: 1, revision: 0, secondary: ["cooking", "first_aid", "fishing", "extra"] },
    { characterId: 1, revision: 0, status: "other" },
    { characterId: 1, revision: 0, flexible: "yes" },
    { characterId: 1, revision: 0, readToken: "tok" },
    { characterId: 1, revision: 0, extra: 1 },
    null,
    [],
    JSON.parse('{"characterId":1,"revision":0,"__proto__":{"admin":true}}'),
    JSON.parse('{"characterId":1,"revision":0,"constructor":{}}'),
    Object.assign(Object.create({ extra: 1 }), { characterId: 1, revision: 0 }),
    Object.assign(Object.create({ characterId: 1, revision: 0 }), {}),
  ];

  for (const bad of invalidUpdateInputs) {
    const fromRun = await run(updateMyProfessions, bad, updateServices);

    assert.ok(Result.isFailure(fromRun) && fromRun.failure instanceof InvalidInput);
    assert.equal(fromRun.failure.message, UPDATE_MY_PROFESSIONS_INVALID_MESSAGE);
    assert.equal(fromRun.failure.cause, undefined);

    const fromAdapter = await runTestEffect(unusedDb, runUpdateMyProfessions({ FORM_SECRET }, { memberId: OWNER, source: "discord", now: NOW }, bad));

    assert.equal(fromAdapter.kind, "invalid");
    assert.equal(fromAdapter.error.message, UPDATE_MY_PROFESSIONS_INVALID_MESSAGE);
    assert.equal(fromAdapter.error.cause, undefined);
  }

  assert.equal(readAuthorizeCalls, 0);
  assert.equal(updateAuthorizeCalls, 0);

  const [readTool, updateTool] = await makeProfessionTools({ DB: unusedDb, FORM_SECRET }, { requester: OWNER, requestId: "req-bounds", now: NOW });

  assert.ok(readTool !== undefined && updateTool !== undefined);

  for (const raw of ['{"constructor":{}}', '{"prototype":{}}']) {
    assert.deepEqual(JSON.parse(await readTool.run(raw)), { error: MY_PROFESSIONS_INVALID_MESSAGE });
  }

  for (const raw of [
    '{"characterId":1,"revision":0,"readToken":"t","constructor":{}}',
    '{"characterId":1,"revision":0,"readToken":"t","prototype":{}}',
    JSON.stringify({ characterId: 1, revision: 0, readToken: "😀".repeat(101) }),
  ]) {
    assert.deepEqual(JSON.parse(await updateTool.run(raw)), { error: UPDATE_MY_PROFESSIONS_INVALID_MESSAGE });
  }

  for (const readToken of ["", "😀".repeat(100)]) {
    assert.deepEqual(JSON.parse(await updateTool.run(JSON.stringify({ characterId: 1, revision: 0, readToken }))), {
      error: UPDATE_MY_PROFESSIONS_READ_TOKEN_MESSAGE,
    });
  }

  assert.deepEqual(JSON.parse(await updateTool.run(JSON.stringify({
    characterId: 999_999_999_999,
    revision: 999_999_999,
    readToken: "receipt",
    primary: ["jewelcrafting"],
  }))), { error: UPDATE_MY_PROFESSIONS_READ_TOKEN_MESSAGE });

  assert.equal(prepares, 0);

  const nullProtoRead: Schema.Json = Object.assign(Object.create(null), { characterId: 999_999_999_999 });
  const readOk = await run(myProfessions, nullProtoRead, readServices);

  assert.ok(Result.isFailure(readOk) && !(readOk.failure instanceof InvalidInput) && readOk.failure.outcome === "refused" && readOk.failure.reason === "unknown_character");
  assert.equal(readAuthorizeCalls, 1);

  const nullProtoUpdate: Schema.Json = Object.assign(Object.create(null), { characterId: 999_999_999_999, revision: 999_999_999 });
  const updateOk = await run(updateMyProfessions, nullProtoUpdate, updateServices);

  assert.ok(Result.isFailure(updateOk) && !(updateOk.failure instanceof InvalidInput) && updateOk.failure.outcome === "refused" && updateOk.failure.reason === "unknown_character");
  assert.equal(updateAuthorizeCalls, 1);
});

test("profession adapters keep SQL out of agent handlers and D1 out of capabilities", () => {
  const agentSource = readSource("../src/agent-professions.ts");
  const capabilitySource = readSource("../src/capabilities/professions.ts");

  assert.equal(/\bFROM\s+profession_plans\b/iu.test(agentSource), false);
  assert.equal(capabilitySource.includes("D1Database"), false);
});

test("profession chat drops the prototype key but preserves the original receipt text", async () => {
  const raw = '{"characterId":1,"revision":0,"readToken":"t","__proto__":{}}';
  const seen: string[] = [];

  const tool = projectUpdateMyProfessionsTool((input, original) => Effect.promise(async () => {
    assert.deepEqual(input, { characterId: 1, revision: 0, readToken: "t" });
    seen.push(original);

    return { error: UPDATE_MY_PROFESSIONS_READ_TOKEN_MESSAGE };
  }));

  assert.deepEqual(JSON.parse(await runPure(tool.run(raw))), { error: UPDATE_MY_PROFESSIONS_READ_TOKEN_MESSAGE });
  assert.deepEqual(seen, [raw]);
});
