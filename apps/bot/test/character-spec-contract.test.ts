import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import { characterAdd, characterSpecSet } from "../src/domain/member-commands.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { unconfirmedWrite } from "@tiger/core/pi-bot";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID as STACK_GUILD_ID, fixtureId } from "../corpus/world.ts";
import { runSetMyCharacterSpec, specTools, type SetMyCharacterSpecEnv } from "../src/agent-specs.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import {
  SET_MY_CHARACTER_SPEC_ACCESS_UNAVAILABLE_MESSAGE,
  SET_MY_CHARACTER_SPEC_INVALID_MESSAGE,
  SET_MY_CHARACTER_SPEC_MESSAGES,
  SET_MY_CHARACTER_SPEC_NOT_CONFIGURED_MESSAGE,
  SET_MY_CHARACTER_SPEC_READ_TOKEN_MESSAGE,
  SET_MY_CHARACTER_SPEC_UNAVAILABLE_MESSAGE,
  SET_MY_CHARACTER_SPEC_UNKNOWN_COMMIT_MESSAGE,
  SetMyCharacterSpecAccess,
  SetMyCharacterSpecEvidenceUnavailable,
  projectSetMyCharacterSpecTool,
  setMyCharacterSpec,
  setMyCharacterSpecContract,
  type SetMyCharacterSpecReply,
} from "../src/capabilities/specs.ts";
import { characterReadToken } from "../src/character-read-token.ts";
import type { CommandInput } from "../src/command-context.ts";
import { handleMemberCommand } from "../src/member-commands.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { setEventLeaseClock } from "./event-lease-clock.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runExit, type WithDb, runPrepared, runCapability as run, runPure } from "./run-effect.ts";
import { boundRun, boundTools } from "./bound-tools.ts";

const NOW = "2026-12-16T18:00:00.000Z";

const FORM_SECRET = "test-form-secret-at-least-32-chars!";

const OWNER = "410000000000000001";

const OTHER = "410000000000000002";

const OFFICER = "410000000000000003";

const decodeToolApi = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }), strictFields);

const decodeMyCharacters = Schema.decodeUnknownSync(Schema.Array(looseStruct({
  id: Schema.Finite,
  first_name: Schema.String,
  last_name: Schema.String,
  class: Schema.String,
  spec: Schema.String,
  role: Schema.String,
  readToken: Schema.String,
})));

const decodeReply = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Finite, data: Schema.optional(Schema.Struct({ content: Schema.optional(Schema.String) })) }));

const decodeManageReply = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.optional(Schema.String), error: Schema.optional(Schema.String) }));

interface DbHooks {
  readonly onPrepare?: (query: string) => void;
  readonly onFirst?: (query: string) => void;
  readonly onBatch?: (statements: readonly D1PreparedStatement[], execute: () => Promise<readonly D1Result[]>) => Promise<readonly D1Result[]>;
}

function wrapDb(db: D1Database, hooks: DbHooks): D1Database {
  const rawStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const batch = db.batch?.bind(db);

  const wrap = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind: (...values) => wrap(query, stmt.bind(...values)),
      first: async <T extends object>() => {
        hooks.onFirst?.(query);

        return stmt.first<T>();
      },
      all: <T extends object>() => stmt.all<T>(),
      run: () => stmt.run(),
    };

    rawStatements.set(wrapped, stmt);

    return wrapped;
  };

  return batch === undefined
    ? {
        prepare: query => {
          hooks.onPrepare?.(query);

          return wrap(query, db.prepare(query));
        },
      }
    : {
        prepare: query => {
          hooks.onPrepare?.(query);

          return wrap(query, db.prepare(query));
        },
        batch: statements => {
          const original = statements.map(stmt => rawStatements.get(stmt) ?? stmt);

          return hooks.onBatch === undefined ? batch(original) : hooks.onBatch(original, () => batch(original));
        },
      };
}

function makeFixture() {
  const { database, d1 } = openMigratedDatabase();
  const joined = "2026-09-01T00:00:00.000Z";

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Alder', 'raider', '[]', ?), (?, 'Bram', 'raider', '[]', ?), (?, 'Cora', 'officer', '[]', ?)")
    .run(OWNER, joined, OTHER, joined, OFFICER, joined);

  const insert = database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run(1, OWNER, "Alder", "Stone", "warrior", "fury", "melee", 1, null);
  insert.run(2, OWNER, "Alder", "Leaf", "druid", "restoration", "healer", 0, null);
  insert.run(3, OWNER, "Alder", "Blank", "", "", "melee", 0, null);
  insert.run(4, OWNER, "Alder", "Old", "mage", "frost", "ranged", 0, "2026-10-01T00:00:00.000Z");
  insert.run(5, OTHER, "Bram", "Oak", "priest", "holy", "healer", 1, null);

  const env: WithDb<SetMyCharacterSpecEnv> = { DB: d1, FORM_SECRET };

  const tokenFor = async (characterId: number, memberId = OWNER, requestId = "req-1") => {
    const row = database.prepare("SELECT id, first_name, last_name, class, spec, role, is_main FROM characters WHERE id = ?").get(characterId);
    assert.ok(row !== undefined);

    return characterReadToken(FORM_SECRET, memberId, requestId, {
      id: Number(row["id"]),
      firstName: String(row["first_name"]),
      lastName: String(row["last_name"]),
      className: String(row["class"]),
      spec: String(row["spec"]),
      role: String(row["role"]),
      isMain: row["is_main"] === 1,
    });
  };

  const stored = (id: number) => {
    const row = database.prepare("SELECT class, spec, role, is_main FROM characters WHERE id = ?").get(id);

    return row === undefined ? null : { ...row };
  };

  const receipts = () => database.prepare("SELECT request_id, call_id, requester_id, arguments FROM character_spec_calls ORDER BY request_id, call_id")
    .all().map(row => ({ requestId: String(row["request_id"]), callId: String(row["call_id"]), requesterId: String(row["requester_id"]), arguments: String(row["arguments"]) }));

  const logs = () => database.prepare("SELECT key, line FROM bot_log_events WHERE key LIKE 'character:%' ORDER BY key")
    .all().map(row => ({ key: String(row["key"]), line: String(row["line"]) }));

  return { database, d1, env, tokenFor, stored, receipts, logs };
}

function unexpectedDb(): D1Database {
  return {
    prepare: () => assert.fail("Unexpected database access before input or receipt check."),
  };
}

function requireTool(env: WithDb<SetMyCharacterSpecEnv>, requester = OWNER, requestId = "req-1", now = NOW) {
  return {
    run: boundRun(env, () => specTools(env, { requester, requestId, now }), 0),
  };
}

test("contract preserves exact schema, key order, digests, and strict wire decoder", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  assert.deepEqual(setMyCharacterSpecContract.access, AGENT_TOOLS.set_my_character_spec);
  assert.deepEqual(setMyCharacterSpecContract.access, { access: "write", who: "member", where: "anywhere", private: true });
  assert.deepEqual(setMyCharacterSpecContract.annotations, { readOnly: false, destructive: false, idempotent: true, openWorld: false });

  const def = toolDefinition(setMyCharacterSpecContract);
  const [runtimeTool] = await boundTools(f.env, specTools(f.env, { requester: OWNER, requestId: "req-1", now: NOW }));
  assert.ok(runtimeTool !== undefined);

  assert.deepEqual(runtimeTool.definition, def);

  const expectedParameters = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      characterId: {
        type: "integer",
        minimum: 1,
        maximum: 999_999_999_999,
        description: "The id of an owned active character from my_characters.",
      },
      spec: {
        type: "string",
        minLength: 1,
        maxLength: 40,
        description: "The new spec of the class of this character, for example fury or beast mastery.",
      },
      role: {
        type: "string",
        enum: ["tank", "healer", "melee", "ranged"],
        description: "Only for a feral druid: tank or melee. Leave out for every other spec.",
      },
      readToken: {
        type: "string",
        maxLength: 100,
        description: "The signed read receipt of this character from my_characters in this run.",
      },
    },
    required: ["characterId", "spec", "readToken"],
    additionalProperties: false,
  };

  const parameters = setMyCharacterSpecContract.parameters;
  assert.deepEqual(parameters, expectedParameters);
  assert.equal(JSON.stringify(parameters), JSON.stringify(expectedParameters));

  const leaked: SetMyCharacterSpecReply & { readonly member_id: string } = {
    outcome: "updated",
    character: { id: 1, name: "Alder Stone", class: "warrior", spec: "arms", role: "melee", isMain: true },
    previous: { spec: "fury", role: "melee" },
    message: SET_MY_CHARACTER_SPEC_MESSAGES.updated,
    member_id: OWNER,
  };

  await assert.rejects(runPure(projectSetMyCharacterSpecTool(() => Effect.promise(async () => leaked)).run("{}")));

  const leakedCharacter: NonNullable<SetMyCharacterSpecReply["character"]> & { readonly level: number } = {
    id: 1,
    name: "Alder Stone",
    class: "warrior",
    spec: "fury",
    role: "melee",
    isMain: true,
    level: 60,
  };

  const leakedNested: SetMyCharacterSpecReply = {
    outcome: "stale",
    character: leakedCharacter,
    message: SET_MY_CHARACTER_SPEC_MESSAGES.stale,
  };

  await assert.rejects(runPure(projectSetMyCharacterSpecTool(() => Effect.promise(async () => leakedNested)).run("{}")));
});

function specApi(stack: ReturnType<typeof quietStack>, runToken: string) {
  return async (db: D1Database, family: "read" | "write", name: string, callId: string, args: string) => {
    const response = await runPrepared(db, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/${name}`, {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}` },
      body: JSON.stringify({ callId, arguments: args }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: decodeToolApi(await response.json()) };
  };
}

async function specRun(t: TestContext, prompt: string) {
  const stack = quietStack(41);
  t.after(() => stack.close());
  setEventLeaseClock(stack.database, () => Date.parse(NOW));
  const member = fixtureId("member.m07");
  const dm = stack.sim.openDm(member);
  const runId = stack.sim.say(dm, member, prompt);
  await stack.hook(runId, dm, member, prompt, null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test', lease_until = ? WHERE run_id = ?")
    .run(new Date(Date.parse(NOW) + 120_000).toISOString(), runId);
  stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(NOW, runId);

  const runToken = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1, requester: member, guild: STACK_GUILD_ID, channel: dm, dm: true, run: runId, exp: Math.floor(Date.parse(NOW) / 1_000) + RUN_TOKEN_SECONDS,
  });

  return { stack, runId, callApi: specApi(stack, runToken) };
}

test("invalid input stops before the handler, while adapter, tool, run, runEffect, and HTTP invoke the real handler once", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  const spy = mock.method(setMyCharacterSpec, "handler");
  t.after(() => spy.mock.restore());

  let expectedCalls = 0;

  const expectDelta = (delta: number, label: string) => {
    expectedCalls += delta;
    assert.equal(spy.mock.callCount(), expectedCalls, label);
  };

  const readToken = await f.tokenFor(1);

  const direct = await runTestEffect(f.d1, characterSpecSet({ member_id: OWNER }, {
    characterId: 1, spec: "fury", expectedVersion: "0000000000", now: NOW,
    call: { requestId: "req-direct", callId: "c0", arguments: "{}" },
  }));

  assert.equal(direct.outcome, "unchanged");
  expectDelta(0, "direct core bypass control leaves handler count at zero");

  const tool = requireTool({ DB: unexpectedDb(), FORM_SECRET });

  const unusedServices = Context.make(RequestTime, { now: NOW }).pipe(
    Context.add(SetMyCharacterSpecAccess, { authorize: () => assert.fail("authorize must not run on invalid input") }),
  );

  for (const bad of [
    null,
    "text",
    {},
    { characterId: 0, spec: "arms", readToken: "tok" },
    { characterId: 1_000_000_000_000, spec: "arms", readToken: "tok" },
    { characterId: 1.5, spec: "arms", readToken: "tok" },
    { characterId: 1, spec: "", readToken: "tok" },
    { characterId: 1, spec: "x".repeat(41), readToken: "tok" },
    { characterId: 1, spec: "arms", readToken: "x".repeat(101) },
    { characterId: 1, spec: "arms", role: "caster", readToken: "tok" },
    { characterId: 1, spec: "arms" },
    { characterId: 1, spec: "arms", readToken: "tok", memberId: OTHER },
    { characterId: 1, spec: "arms", readToken: "tok", expectedVersion: "0123456789" },
  ] as const) {
    assert.equal(await tool.run(JSON.stringify(bad), { id: "bad" }), JSON.stringify({ error: SET_MY_CHARACTER_SPEC_INVALID_MESSAGE }));
    const fromAdapter = await runTestEffect(unexpectedDb(), runSetMyCharacterSpec({ FORM_SECRET }, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "bad", rawArguments: "{}" } }, bad));
    assert.equal(fromAdapter.kind, "invalid");
    assert.equal(fromAdapter.error.message, SET_MY_CHARACTER_SPEC_INVALID_MESSAGE);
    assert.equal(fromAdapter.error.cause, undefined);
    const fromRun = await run(setMyCharacterSpec, bad, unusedServices);
    assert.ok(Result.isFailure(fromRun) && fromRun.failure instanceof InvalidInput);
    assert.equal(fromRun.failure.message, SET_MY_CHARACTER_SPEC_INVALID_MESSAGE);
    assert.equal(fromRun.failure.cause, undefined);
  }

  for (const raw of [
    "{not-json",
    '{"characterId":1,"spec":"arms","readToken":"tok","constructor":{}}',
    '{"characterId":1,"spec":"arms","readToken":"tok","prototype":{}}',
  ]) {
    assert.equal(await tool.run(raw, { id: "bad-json" }), JSON.stringify({ error: SET_MY_CHARACTER_SPEC_INVALID_MESSAGE }));
  }

  const protoInput = await run(setMyCharacterSpec, JSON.parse('{"characterId":1,"spec":"arms","readToken":"tok","__proto__":{"admin":true}}'), unusedServices);
  assert.ok(Result.isFailure(protoInput) && protoInput.failure instanceof InvalidInput);
  assert.equal(protoInput.failure.message, SET_MY_CHARACTER_SPEC_INVALID_MESSAGE);

  expectDelta(0, "all invalid inputs stop before handler");

  for (const missingSecret of [undefined, ""]) {
    const unconfigured = requireTool({ DB: unexpectedDb(), FORM_SECRET: missingSecret });
    assert.equal(await unconfigured.run(JSON.stringify({ characterId: 1, spec: "arms", readToken }), { id: "c" }), JSON.stringify({ error: SET_MY_CHARACTER_SPEC_NOT_CONFIGURED_MESSAGE }));
    expectDelta(1, `missing secret ${JSON.stringify(missingSecret)}`);
  }

  assert.equal(await tool.run(JSON.stringify({ characterId: 1, spec: "arms", readToken })), JSON.stringify({ error: SET_MY_CHARACTER_SPEC_NOT_CONFIGURED_MESSAGE }));
  expectDelta(1, "missing call id");

  const adapterMissingCall = await runTestEffect(unexpectedDb(), runSetMyCharacterSpec({ FORM_SECRET }, { memberId: OWNER, requestId: "req-1", now: NOW }, { characterId: 1, spec: "arms", readToken }));
  assert.equal(adapterMissingCall.kind, "refused");
  assert.equal(adapterMissingCall.decision.reason, "not_configured");
  assert.equal(adapterMissingCall.decision.status, 503);
  expectDelta(1, "adapter missing call id");

  const liveTool = requireTool(f.env);
  const toolReply = await liveTool.run(JSON.stringify({ characterId: 1, spec: "arms", readToken }), { id: "c-tool" });
  assert.equal(JSON.parse(toolReply).outcome, "updated");
  expectDelta(1, "specTools valid call");

  const token2 = await f.tokenFor(1);
  const rawAdapter = JSON.stringify({ characterId: 1, spec: "fury", readToken: token2 });
  const adapterResult = await runTestEffect(f.env, runSetMyCharacterSpec(f.env, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "c-adapter", rawArguments: rawAdapter } }, { characterId: 1, spec: "fury", readToken: token2 }));
  assert.equal(adapterResult.kind, "applied");
  assert.equal(adapterResult.decision.outcome, "updated");
  expectDelta(1, "runSetMyCharacterSpec valid call");

  const stubServices = Context.make(RequestTime, { now: NOW }).pipe(
    Context.add(SetMyCharacterSpecAccess, {
      authorize: req => {
        assert.deepEqual(req, { characterId: 1, readToken: "tok" });

        return Effect.succeed({
          memberId: OWNER,
          save: input => {
            assert.deepEqual(input, { characterId: 1, spec: "arms", role: undefined, now: NOW });

            return Effect.succeed({ outcome: "unchanged" as const });
          },
        });
      },
    }),
  );

  const directRun = await run(setMyCharacterSpec, { characterId: 1, spec: "arms", readToken: "tok" }, stubServices);
  assert.ok(Result.isSuccess(directRun));
  assert.equal(directRun.success.outcome, "unchanged");
  expectDelta(1, "direct run");

  const { stack, callApi } = await specRun(t, "spec change");
  const readResp = await callApi(stack.env.DB, "read", "my_characters", "r1", "{}");
  const [firstChar] = decodeMyCharacters(JSON.parse(readResp.body.text));
  assert.ok(firstChar !== undefined);
  const { body: writeResp } = await callApi(stack.env.DB, "write", "set_my_character_spec", "w1", JSON.stringify({ characterId: firstChar.id, spec: "affliction", readToken: firstChar.readToken }));

  assert.equal(writeResp.isError, false);
  expectDelta(1, "handleAgentTool HTTP write");
});

test("receipt binding, all domain outcomes, exact wire replies, and atomic write transaction match contract", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  const tool = requireTool(f.env);
  const strictTool = requireTool({ DB: unexpectedDb(), FORM_SECRET });
  const mainToken = await f.tokenFor(1);
  const altToken = await f.tokenFor(2);
  const otherMemberToken = await f.tokenFor(1, OTHER, "req-1");
  const otherRunToken = await f.tokenFor(1, OWNER, "req-2");
  const otherCharToken = await f.tokenFor(5, OTHER, "req-1");

  const expectedReceiptError = JSON.stringify({ error: SET_MY_CHARACTER_SPEC_READ_TOKEN_MESSAGE });

  for (const [characterId, readToken] of [
    [1, "invented"],
    [1, `${mainToken}x`],
    [1, otherMemberToken],
    [1, otherRunToken],
    [2, mainToken],
    [5, mainToken],
    [5, otherCharToken],
  ] as const) {
    assert.equal(await strictTool.run(JSON.stringify({ characterId, spec: "arms", readToken }), { id: "bad-tok" }), expectedReceiptError);
  }

  const officerTool = requireTool({ DB: unexpectedDb(), FORM_SECRET }, OFFICER, "req-off");
  const officerOwnToken = await f.tokenFor(1, OFFICER, "req-off");
  assert.equal(await officerTool.run(JSON.stringify({ characterId: 5, spec: "shadow", readToken: officerOwnToken }), { id: "off-1" }), expectedReceiptError);

  const updatedWire = await tool.run(JSON.stringify({ characterId: 1, spec: "Protection", readToken: mainToken }), { id: "c-upd" });

  assert.equal(updatedWire, JSON.stringify({
    outcome: "updated",
    character: { id: 1, name: "Alder Stone", class: "warrior", spec: "protection", role: "tank", isMain: true },
    previous: { spec: "fury", role: "melee" },
    message: SET_MY_CHARACTER_SPEC_MESSAGES.updated,
  }));
  assert.deepEqual(f.stored(1), { class: "warrior", spec: "protection", role: "tank", is_main: 1 });
  assert.deepEqual(f.logs(), [], "a spec change writes no bot log line");

  const staleWire = await tool.run(JSON.stringify({ characterId: 1, spec: "arms", readToken: mainToken }), { id: "c-stale" });

  assert.equal(staleWire, JSON.stringify({
    outcome: "stale",
    character: { id: 1, name: "Alder Stone", class: "warrior", spec: "protection", role: "tank", isMain: true },
    message: SET_MY_CHARACTER_SPEC_MESSAGES.stale,
  }));

  const freshMainToken = await f.tokenFor(1);
  const unchangedWire = await tool.run(JSON.stringify({ characterId: 1, spec: "protection", readToken: freshMainToken }), { id: "c-same" });

  assert.equal(unchangedWire, JSON.stringify({
    outcome: "unchanged",
    character: { id: 1, name: "Alder Stone", class: "warrior", spec: "protection", role: "tank", isMain: true },
    message: SET_MY_CHARACTER_SPEC_MESSAGES.unchanged,
  }));

  const blankToken = await f.tokenFor(3);

  for (const [id, input, reason] of [
    ["c-ic", { characterId: 3, spec: "arms", readToken: blankToken }, "invalid_class"],
    ["c-is", { characterId: 2, spec: "fury", readToken: altToken }, "invalid_spec"],
    ["c-nr", { characterId: 2, spec: "feral", readToken: altToken }, "needs_role"],
    ["c-ir", { characterId: 2, spec: "feral", role: "healer", readToken: altToken }, "invalid_role"],
  ] as const) {
    const refused = await runTestEffect(f.env, runSetMyCharacterSpec(f.env, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id, rawArguments: "{}" } }, input));
    assert.equal(refused.kind, "refused", id);
    assert.equal(refused.decision.reason, reason);
    assert.equal(refused.decision.status, 400);
  }

  const feralTank = await runTestEffect(f.env, runSetMyCharacterSpec(f.env, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "c-ft", rawArguments: "{}" } }, { characterId: 2, spec: "feral", role: "tank", readToken: altToken }));
  assert.equal(feralTank.kind, "applied");
  assert.equal(feralTank.decision.outcome, "updated");

  const feralToken = await f.tokenFor(2);
  const feralMelee = await runTestEffect(f.env, runSetMyCharacterSpec(f.env, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "c-fm", rawArguments: "{}" } }, { characterId: 2, spec: "feral", role: "melee", readToken: feralToken }));
  assert.equal(feralMelee.kind, "applied");
  assert.equal(feralMelee.decision.outcome, "updated");
  assert.equal(f.stored(2)?.["role"], "melee");

  const archivedToken = await f.tokenFor(4);
  const archivedWire = await tool.run(JSON.stringify({ characterId: 4, spec: "fire", readToken: archivedToken }), { id: "c-arch" });
  assert.equal(archivedWire, JSON.stringify({ outcome: "unknown_character", message: SET_MY_CHARACTER_SPEC_MESSAGES.unknown_character }));

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (1, ?, ?, 'Karazhan', 'Karazhan', 10, 0, 'planned')")
    .run("2026-12-16T17:30:00.000Z", "2026-12-16T21:00:00.000Z");
  const locked = await runTestEffect(f.env, runSetMyCharacterSpec(f.env, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "c-lock", rawArguments: "{}" } }, { characterId: 1, spec: "arms", readToken: freshMainToken }));
  assert.equal(locked.kind, "refused");
  assert.equal(locked.decision.reason, "locked");
  assert.equal(locked.decision.status, 409);

  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run("2026-12-01T00:00:00.000Z", OWNER);
  const leftWire = await tool.run(JSON.stringify({ characterId: 1, spec: "arms", readToken: freshMainToken }), { id: "c-left" });
  assert.equal(leftWire, JSON.stringify({ outcome: "not_member", message: SET_MY_CHARACTER_SPEC_MESSAGES.not_member }));
});

test("raw argument identity and replay stay intact after spec changes back and across runs", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  const tool = requireTool(f.env);
  const tokenA = await f.tokenFor(1);
  const rawA = `{ "readToken":"${tokenA}", "spec":"arms", "characterId":1 }`;
  const first = await tool.run(rawA, { id: "call-a" });
  assert.equal(JSON.parse(first).outcome, "updated");
  assert.equal(f.receipts()[0]?.arguments, rawA);

  const tokenB = await f.tokenFor(1);
  assert.equal(JSON.parse(await tool.run(JSON.stringify({ characterId: 1, spec: "fury", readToken: tokenB }), { id: "call-b" })).outcome, "updated");
  const receiptsBefore = f.receipts();

  const expectedMismatch = JSON.stringify({ outcome: "call_mismatch", message: SET_MY_CHARACTER_SPEC_MESSAGES.call_mismatch });
  assert.equal(await tool.run(JSON.stringify({ characterId: 1, spec: "arms", readToken: tokenA }), { id: "call-a" }), expectedMismatch);
  assert.equal(await tool.run(`{ "readToken":"${tokenA}", "spec":"Arms", "characterId":1 }`, { id: "call-a" }), expectedMismatch);
  assert.equal(await tool.run(`{"readToken":"${tokenA}","spec":"arms","characterId":1}`, { id: "call-a" }), expectedMismatch);

  const replayed = await tool.run(rawA, { id: "call-a" });
  assert.equal(replayed, first);
  assert.deepEqual(f.stored(1), { class: "warrior", spec: "fury", role: "melee", is_main: 1 });
  assert.deepEqual(f.receipts(), receiptsBefore);

  const runTwoTool = requireTool(f.env, OWNER, "req-2");
  const runTwoToken = await f.tokenFor(1, OWNER, "req-2");
  assert.equal(JSON.parse(await runTwoTool.run(JSON.stringify({ characterId: 1, spec: "arms", readToken: runTwoToken }), { id: "call-a" })).outcome, "updated");
});

test("faults separate unavailable_evidence from unknown_commit, roll back a failed write, hide causes, and propagate LeaseLost", async t => {
  const f = makeFixture();
  t.after(() => f.database.close());

  const secretError = new Error("D1_INTERNAL_SECRET_999");
  const token = await f.tokenFor(1);
  const input = { characterId: 1, spec: "arms", readToken: token };
  const raw = JSON.stringify(input);

  const accessUnavailable = await run(setMyCharacterSpec, input, Context.make(RequestTime, { now: NOW }).pipe(
    Context.add(SetMyCharacterSpecAccess, {
      authorize: () => Effect.fail(new SetMyCharacterSpecEvidenceUnavailable({
        reason: "access",
        message: SET_MY_CHARACTER_SPEC_ACCESS_UNAVAILABLE_MESSAGE,
      })),
    }),
  ));

  assert.ok(Result.isFailure(accessUnavailable) && !(accessUnavailable.failure instanceof InvalidInput));
  assert.equal(accessUnavailable.failure.outcome, "unavailable_evidence");
  assert.equal(accessUnavailable.failure.reason, "access");
  assert.equal(accessUnavailable.failure.message, SET_MY_CHARACTER_SPEC_ACCESS_UNAVAILABLE_MESSAGE);

  const labelFailDb = wrapDb(f.d1, { onPrepare: () => { throw secretError; } });
  const labelFail = await runTestEffect(labelFailDb, runSetMyCharacterSpec({ FORM_SECRET }, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "f1", rawArguments: raw } }, input));
  assert.equal(labelFail.kind, "unavailable_evidence");
  assert.equal(labelFail.decision.reason, "prepare");
  assert.equal(labelFail.decision.message, SET_MY_CHARACTER_SPEC_UNAVAILABLE_MESSAGE);
  assert.equal(labelFail.decision.message.includes("SECRET_999"), false);
  assert.ok(labelFail.cause instanceof D1Failed);
  assert.equal(labelFail.cause.operation, "member-command.characterSpecSet");
  assert.equal(labelFail.cause.cause, secretError);

  const noBatchDb: D1Database = { prepare: query => f.d1.prepare(query) };
  const noBatch = await runTestEffect(noBatchDb, runSetMyCharacterSpec({ FORM_SECRET }, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "f2", rawArguments: raw } }, input));
  assert.equal(noBatch.kind, "unavailable_evidence");
  assert.equal(noBatch.decision.reason, "prepare");
  assert.equal(f.receipts().length, 0);

  f.database.exec("CREATE TRIGGER fail_write BEFORE UPDATE ON characters BEGIN SELECT RAISE(ABORT, 'SECRET_WRITE_BOOM'); END");
  const triggerFail = await runTestEffect(f.env, runSetMyCharacterSpec(f.env, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "f3", rawArguments: raw } }, input));
  assert.equal(triggerFail.kind, "unknown_commit");
  assert.equal(triggerFail.decision.message, SET_MY_CHARACTER_SPEC_UNKNOWN_COMMIT_MESSAGE);
  assert.equal(triggerFail.decision.message.includes("SECRET_WRITE_BOOM"), false);
  assert.deepEqual(f.stored(1), { class: "warrior", spec: "fury", role: "melee", is_main: 1 });
  assert.equal(f.receipts().length, 0);
  await assert.rejects(requireTool(f.env).run(raw, { id: "f3" }), { message: "SECRET_WRITE_BOOM" });
  const [typedSpecTool] = specTools(f.env, { requester: OWNER, requestId: "req-1", now: NOW });
  assert.ok(typedSpecTool !== undefined);
  const typed = await runExit(f.env, typedSpecTool.run(raw, { id: "f3" }));
  assert.ok(Exit.isFailure(typed));
  assert.equal(Cause.hasDies(typed.cause), false, "a typed failure, not a defect");
  const cause = Cause.squash(typed.cause);
  assert.ok(cause instanceof Error);
  assert.equal(cause.message, "SECRET_WRITE_BOOM");
  f.database.exec("DROP TRIGGER fail_write");

  const recoveredRetry = await runTestEffect(f.env, runSetMyCharacterSpec(f.env, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "f3", rawArguments: raw } }, input));
  assert.equal(recoveredRetry.kind, "applied");
  assert.equal(recoveredRetry.decision.outcome, "updated");

  const token2 = await f.tokenFor(1);
  const input2 = { characterId: 1, spec: "protection", readToken: token2 };
  const raw2 = JSON.stringify(input2);

  const lostReplyReadableDb = wrapDb(f.d1, {
    onBatch: async (_statements, execute) => {
      await execute();
      throw secretError;
    },
  });

  const lostReplyRecovered = await runTestEffect(lostReplyReadableDb, runSetMyCharacterSpec({ FORM_SECRET }, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "f4", rawArguments: raw2 } }, input2));
  assert.equal(lostReplyRecovered.kind, "applied");
  assert.equal(lostReplyRecovered.decision.outcome, "updated");

  const token3 = await f.tokenFor(1);
  const input3 = { characterId: 1, spec: "fury", readToken: token3 };
  const raw3 = JSON.stringify(input3);
  let receiptReads = 0;

  const lostReplyUnreadableDb = wrapDb(f.d1, {
    onFirst: query => {
      if (query.includes("FROM character_spec_calls")) {
        receiptReads += 1;

        if (receiptReads === 2) throw secretError;
      }
    },
    onBatch: async (_statements, execute) => {
      await execute();
      throw secretError;
    },
  });

  const unknownCommit = await runTestEffect(lostReplyUnreadableDb, runSetMyCharacterSpec({ FORM_SECRET }, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "f5", rawArguments: raw3 } }, input3));
  assert.equal(unknownCommit.kind, "unknown_commit");
  assert.ok(unknownCommit.cause instanceof D1Failed);
  assert.equal(unknownCommit.cause.operation, "member-command.characterSpecSet");
  assert.equal(unknownCommit.cause.cause, secretError);
  assert.equal(unknownCommit.decision.message.includes("SECRET_999"), false);
  assert.deepEqual(f.stored(1), { class: "warrior", spec: "fury", role: "melee", is_main: 1 });

  await assert.rejects(runTestEffect(f.env, runSetMyCharacterSpec(f.env, { memberId: " ", requestId: "req-1", now: NOW }, input3)), /empty/u);
  await assert.rejects(
    run(setMyCharacterSpec, input3, Context.make(RequestTime, { now: NOW }).pipe(
      Context.add(SetMyCharacterSpecAccess, {
        authorize: () => Effect.succeed({ memberId: " ", save: () => assert.fail("save must not run with blank memberId") }),
      }),
    )),
    /empty/u,
  );

  const leaseErr = new LeaseLost("run closed");
  const token4 = await f.tokenFor(1);
  const input4 = { characterId: 1, spec: "arms", readToken: token4 };
  const raw4 = JSON.stringify(input4);

  const leaseReadDb = wrapDb(f.d1, { onPrepare: () => { throw leaseErr; } });
  await assert.rejects(runTestEffect(leaseReadDb, runSetMyCharacterSpec({ FORM_SECRET }, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "l1", rawArguments: raw4 } }, input4)), err => err === leaseErr);
  await assert.rejects(requireTool({ DB: leaseReadDb, FORM_SECRET }).run(raw4, { id: "l1" }), err => err === leaseErr);

  const leaseBatchDb = wrapDb(f.d1, { onBatch: async () => { throw leaseErr; } });
  await assert.rejects(runTestEffect(leaseBatchDb, runSetMyCharacterSpec({ FORM_SECRET }, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "l2", rawArguments: raw4 } }, input4)), err => err === leaseErr);
  await assert.rejects(requireTool({ DB: leaseBatchDb, FORM_SECRET }).run(raw4, { id: "l2" }), err => err === leaseErr);

  const leaseAfterCommitDb = wrapDb(f.d1, {
    onBatch: async (_statements, execute) => {
      await execute();
      throw leaseErr;
    },
  });

  await assert.rejects(runTestEffect(leaseAfterCommitDb, runSetMyCharacterSpec({ FORM_SECRET }, { memberId: OWNER, requestId: "req-1", now: NOW, call: { id: "l3", rawArguments: raw4 } }, input4)), err => err === leaseErr);
  assert.deepEqual(f.stored(1), { class: "warrior", spec: "arms", role: "melee", is_main: 1 });

  const { stack, runId, callApi } = await specRun(t, "spec lease");

  const [firstChar] = decodeMyCharacters(JSON.parse((await callApi(stack.env.DB, "read", "my_characters", "ar", "{}")).body.text));
  assert.ok(firstChar !== undefined);
  const apiArgs = JSON.stringify({ characterId: firstChar.id, spec: "affliction", readToken: firstChar.readToken });

  const apiLeaseReadDb = wrapDb(stack.env.DB, {
    onFirst: query => { if (query.includes("FROM character_spec_calls")) throw leaseErr; },
  });

  assert.equal((await callApi(apiLeaseReadDb, "write", "set_my_character_spec", "alr", apiArgs)).status, 409);

  const apiLeaseBatchDb = wrapDb(stack.env.DB, { onBatch: async () => { throw leaseErr; } });
  assert.equal((await callApi(apiLeaseBatchDb, "write", "set_my_character_spec", "alb", apiArgs)).status, 409);

  const beforeDispatch = wrapDb(stack.env.DB, {
    onFirst: query => { if (query.includes("FROM character_spec_calls")) throw secretError; },
  });

  const notSent = await callApi(beforeDispatch, "write", "set_my_character_spec", "before", apiArgs);

  assert.equal(notSent.status, 200);
  assert.equal(notSent.body.isError, true);
  assert.equal(notSent.body.text, JSON.stringify({ error: SET_MY_CHARACTER_SPEC_UNAVAILABLE_MESSAGE }));
  assert.equal(stack.database.prepare("SELECT COUNT(*) AS n FROM character_spec_calls WHERE request_id = ?").get(runId)?.["n"], 0);

  const apiFaultDb = wrapDb(stack.env.DB, { onBatch: async () => { throw secretError; } });
  const apiFault = await callApi(apiFaultDb, "write", "set_my_character_spec", "af", apiArgs);
  assert.equal(apiFault.status, 200);
  assert.equal(apiFault.body.isError, true);
  assert.equal(apiFault.body.text, unconfirmedWrite.text);
  assert.equal(apiFault.body.text.includes("SECRET_999"), false);
});

test("separate Discord character set stays independent and specs files drop serviceAction and D1", async t => {
  const spy = mock.method(setMyCharacterSpec, "handler");
  t.after(() => spy.mock.restore());

  const stack = quietStack(41);
  t.after(() => stack.close());
  const member = fixtureId("member.m07");

  const command: CommandInput = {
    id: "cmd-1",
    actorId: member,
    token: "t",
    channelId: null,
    name: "character",
    path: ["character", "set"],
    values: new Map(Object.entries({ name: "Garrick Lowe", class: "warlock", spec: "affliction" })),
    users: {},
  };

  const response = await runTestEffect(stack.env, handleMemberCommand(command, {
    env: stack.env,
    context: { waitUntil() {} },
    now: NOW,
    transport: withDiscordGlobalLimit(() => Promise.reject(new Error("offline test must not call fetch")), createDiscordGlobalLimit()),
  }));

  assert.ok(response !== null);
  const parsed = decodeReply(await response.json());
  assert.match(parsed.data?.content ?? "", /Character updated/u);
  const row = stack.database.prepare("SELECT class, spec, role, is_main FROM characters WHERE member_id = ? AND first_name = 'Garrick'").get(member);
  assert.deepEqual(row === undefined ? null : { ...row }, { class: "warlock", spec: "affliction", role: "ranged", is_main: 1 });
  assert.equal(stack.database.prepare("SELECT COUNT(*) AS n FROM character_spec_calls").get()?.["n"], 0);
  assert.equal(spy.mock.callCount(), 0);
});

test("setMyCharacterSpec counts Unicode code points and preserves untrimmed spec and empty readToken", async () => {
  const unusedServices = Context.make(RequestTime, { now: NOW }).pipe(
    Context.add(SetMyCharacterSpecAccess, { authorize: () => assert.fail("authorize must not run on invalid input") }),
  );

  for (const bad of [
    { characterId: 1, spec: "😀".repeat(41), readToken: "tok" },
    { characterId: 1, spec: "arms", readToken: "😀".repeat(101) },
    Object.assign(Object.create({ extra: 1 }), { characterId: 1, spec: "arms", readToken: "tok" }),
  ] as const) {
    const failed = await run(setMyCharacterSpec, bad, unusedServices);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput);
    assert.equal(failed.failure.message, SET_MY_CHARACTER_SPEC_INVALID_MESSAGE);
    assert.equal(failed.failure.cause, undefined);
  }

  const maxSpec = "😀".repeat(40);
  const maxToken = "😀".repeat(100);

  for (const input of [
    { characterId: 1, spec: maxSpec, readToken: maxToken },
    { characterId: 1, spec: " arms ", readToken: "" },
  ] as const) {
    const seen: { readonly spec: string; readonly readToken: string }[] = [];

    const result = await run(setMyCharacterSpec, input, Context.make(RequestTime, { now: NOW }).pipe(
      Context.add(SetMyCharacterSpecAccess, {
        authorize: request => Effect.succeed({
          memberId: OWNER,
          save: saveInput => {
            seen.push({ spec: saveInput.spec, readToken: request.readToken });

            return Effect.succeed({ outcome: "unchanged" });
          },
        }),
      }),
    ));

    assert.ok(Result.isSuccess(result));
    assert.deepEqual(seen, [{ spec: input.spec, readToken: input.readToken }]);
  }
});

const DEFAULT_LEASE_UNTIL = new Date(Date.parse(NOW) + 120_000).toISOString();

async function openRun(initialLeaseUntil = DEFAULT_LEASE_UNTIL) {
  const stack = quietStack(41);
  let clockMs = Date.parse(NOW);
  setEventLeaseClock(stack.database, () => clockMs);
  const member = fixtureId("member.m07");
  const setter = fixtureId("member.m02");
  const dm = stack.sim.openDm(member);
  const runId = stack.sim.say(dm, member, "spec lease race");
  await stack.hook(runId, dm, member, "spec lease race", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'worker-a', lease_until = ? WHERE run_id = ?")
    .run(initialLeaseUntil, runId);
  stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(NOW, runId);
  stack.database.prepare("INSERT INTO member_discord_role_overrides (member_id, role_id, mode, set_by, set_at) VALUES (?, 'role-1', 'give', ?, ?)")
    .run(member, setter, NOW);

  const runToken = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1, requester: member, guild: STACK_GUILD_ID, channel: dm, dm: true, run: runId, exp: Math.floor(Date.parse(NOW) / 1_000) + RUN_TOKEN_SECONDS,
  });

  const callApi = specApi(stack, runToken);

  const [main] = decodeMyCharacters(JSON.parse((await callApi(stack.env.DB, "read", "my_characters", "read-main", "{}")).body.text));
  assert.ok(main !== undefined);
  const args = JSON.stringify({ characterId: main.id, spec: "affliction", readToken: main.readToken });

  const snapshot = () => ({
    character: { ...stack.database.prepare("SELECT class, spec, role, qm_change_seq FROM characters WHERE id = ?").get(main.id) },
    receipts: Number(stack.database.prepare("SELECT COUNT(*) AS n FROM character_spec_calls WHERE request_id = ?").get(runId)?.["n"]),
    overrides: Number(stack.database.prepare("SELECT COUNT(*) AS n FROM member_discord_role_overrides WHERE member_id = ?").get(member)?.["n"]),
    traces: stack.toolCalls(runId).length,
  });

  return {
    stack,
    member,
    runId,
    main,
    args,
    callApi,
    snapshot,
    setClock: (ms: number) => { clockMs = ms; },
  };
}

type OpenedRun = Awaited<ReturnType<typeof openRun>>;

const LEASE_LOSS_CASES: readonly {
  readonly name: string;
  readonly initialLeaseUntil?: string;
  readonly race: (ctx: OpenedRun) => void;
}[] = [
  {
    name: "expired lease_until row",
    race: ctx => {
      ctx.stack.database.prepare("UPDATE bot_runs SET lease_until = ? WHERE run_id = ?")
        .run(new Date(Date.parse(NOW) - 1).toISOString(), ctx.runId);
    },
  },
  {
    name: "closed run done",
    race: ctx => {
      ctx.stack.database.prepare("UPDATE bot_runs SET state = 'done', lease_owner = NULL, lease_until = NULL WHERE run_id = ?")
        .run(ctx.runId);
    },
  },
  {
    name: "done state with lingering lease fields",
    race: ctx => {
      ctx.stack.database.prepare("UPDATE bot_runs SET state = 'done' WHERE run_id = ?").run(ctx.runId);
    },
  },
  {
    name: "released to queued",
    race: ctx => {
      ctx.stack.database.prepare("UPDATE bot_runs SET state = 'queued', lease_owner = NULL, lease_until = NULL WHERE run_id = ?")
        .run(ctx.runId);
    },
  },
  {
    name: "worker takeover",
    race: ctx => {
      ctx.stack.database.prepare("UPDATE bot_runs SET lease_owner = 'worker-b', lease_until = ? WHERE run_id = ?")
        .run(new Date(Date.parse(NOW) + 240_000).toISOString(), ctx.runId);
    },
  },
  {
    name: "cleared lease_owner",
    race: ctx => {
      ctx.stack.database.prepare("UPDATE bot_runs SET lease_owner = NULL WHERE run_id = ?").run(ctx.runId);
    },
  },
  {
    name: "deleted run row",
    race: ctx => {
      ctx.stack.database.prepare("DELETE FROM bot_runs WHERE run_id = ?").run(ctx.runId);
    },
  },
  {
    name: "SQL clock reaches exact lease_until",
    race: ctx => {
      ctx.setClock(Date.parse(DEFAULT_LEASE_UNTIL));
    },
  },
  {
    name: "SQL clock passes lease_until",
    race: ctx => {
      ctx.setClock(Date.parse(DEFAULT_LEASE_UNTIL) + 1);
    },
  },
  {
    name: "SQL clock passes lease_until without milliseconds",
    initialLeaseUntil: "2026-12-16T18:02:00Z",
    race: ctx => {
      ctx.setClock(Date.parse("2026-12-16T18:02:00.500Z"));
    },
  },
];

async function checkLeaseLoss(t: TestContext, tool: "manage_my_characters" | "set_my_character_spec", args: (ctx: OpenedRun) => string) {
  const correction = tool === "manage_my_characters";

  for (const scenario of LEASE_LOSS_CASES) {
    await t.test(correction ? `class correction: ${scenario.name}` : scenario.name, async () => {
      const ctx = await openRun(scenario.initialLeaseUntil);

      try {
        const before = ctx.snapshot();
        let batched = 0;

        const racingDb = wrapDb(ctx.stack.env.DB, {
          onBatch: async (_statements, execute) => {
            batched += 1;
            scenario.race(ctx);

            return execute();
          },
        });

        const response = await ctx.callApi(racingDb, "write", tool, `${correction ? "char-" : ""}loss-${scenario.name}`, args(ctx));

        assert.equal(batched, 1, scenario.name);
        assert.equal(response.status, 409, scenario.name);
        assert.deepEqual(response.body, { text: JSON.stringify({ error: "The run is closed." }), isError: true }, scenario.name);
        assert.deepEqual(ctx.snapshot(), before, scenario.name);
      } finally {
        ctx.stack.close();
      }
    });
  }
}

test("HTTP set_my_character_spec returns 409 and changes nothing when the run lease is lost before the write batch", async t => {
  await checkLeaseLoss(t, "set_my_character_spec", ctx => ctx.args);

  await t.test("takeover with matching callId still returns 409 to the displaced owner", async () => {
    const ctx = await openRun();

    try {
      const racingDb = wrapDb(ctx.stack.env.DB, {
        onBatch: async (_statements, execute) => {
          ctx.stack.database.prepare("UPDATE bot_runs SET lease_owner = 'worker-b', lease_until = ? WHERE run_id = ?")
            .run(new Date(Date.parse(NOW) + 240_000).toISOString(), ctx.runId);
          const winner = await ctx.callApi(ctx.stack.env.DB, "write", "set_my_character_spec", "shared-call", ctx.args);
          assert.equal(winner.status, 200);
          assert.equal(JSON.parse(winner.body.text).outcome, "updated");

          return execute();
        },
      });

      const displaced = await ctx.callApi(racingDb, "write", "set_my_character_spec", "shared-call", ctx.args);
      assert.equal(displaced.status, 409);
      assert.deepEqual(displaced.body, { text: JSON.stringify({ error: "The run is closed." }), isError: true });
      const after = ctx.snapshot();
      assert.equal(after.character["spec"], "affliction");
      assert.equal(after.receipts, 1);
      assert.equal(after.overrides, 0);
    } finally {
      ctx.stack.close();
    }
  });

  await t.test("running row without lease_owner returns 409 at entry without batching", async () => {
    const ctx = await openRun();

    try {
      const before = ctx.snapshot();
      ctx.stack.database.prepare("UPDATE bot_runs SET lease_owner = NULL WHERE run_id = ?").run(ctx.runId);
      let batched = 0;

      const guardedDb = wrapDb(ctx.stack.env.DB, {
        onBatch: async (_statements, execute) => {
          batched += 1;

          return execute();
        },
      });

      const response = await ctx.callApi(guardedDb, "write", "set_my_character_spec", "no-owner", ctx.args);
      assert.equal(response.status, 409);
      assert.equal(batched, 0);
      assert.deepEqual(ctx.snapshot(), before);
    } finally {
      ctx.stack.close();
    }
  });

  await t.test("stale character, twin call race, live control 1ms before expiry, and replay stay intact while held", async () => {
    const ctx = await openRun();

    try {
      const staleDb = wrapDb(ctx.stack.env.DB, {
        onBatch: async (_statements, execute) => {
          ctx.stack.database.prepare("UPDATE characters SET first_name = 'Renamed' WHERE id = ?").run(ctx.main.id);

          return execute();
        },
      });

      const stale = await ctx.callApi(staleDb, "write", "set_my_character_spec", "stale-live", ctx.args);
      assert.equal(stale.status, 200);
      assert.equal(JSON.parse(stale.body.text).outcome, "stale");
      assert.equal(ctx.snapshot().overrides, 1);
      assert.equal(ctx.snapshot().receipts, 0);

      const [fresh] = decodeMyCharacters(JSON.parse((await ctx.callApi(ctx.stack.env.DB, "read", "my_characters", "read-fresh", "{}")).body.text));
      assert.ok(fresh !== undefined);
      const freshArgs = JSON.stringify({ characterId: fresh.id, spec: "affliction", readToken: fresh.readToken });

      const liveControlDb = wrapDb(ctx.stack.env.DB, {
        onBatch: async (_statements, execute) => {
          ctx.setClock(Date.parse(DEFAULT_LEASE_UNTIL) - 1);

          return execute();
        },
      });

      const updated = await ctx.callApi(liveControlDb, "write", "set_my_character_spec", "live-ok", freshArgs);
      assert.equal(updated.status, 200);
      assert.equal(JSON.parse(updated.body.text).outcome, "updated");
      const afterUpdate = ctx.snapshot();
      assert.equal(afterUpdate.character["spec"], "affliction");
      assert.equal(afterUpdate.receipts, 1);
      assert.equal(afterUpdate.overrides, 0);

      const [afterFirst] = decodeMyCharacters(JSON.parse((await ctx.callApi(ctx.stack.env.DB, "read", "my_characters", "read-back", "{}")).body.text));
      assert.ok(afterFirst !== undefined);
      const backArgs = JSON.stringify({ characterId: afterFirst.id, spec: "destruction", readToken: afterFirst.readToken });

      let twinRan = false;
      let twinText = "";

      const twinDb = wrapDb(ctx.stack.env.DB, {
        onBatch: async (_statements, execute) => {
          if (!twinRan) {
            twinRan = true;
            const twin = await ctx.callApi(ctx.stack.env.DB, "write", "set_my_character_spec", "twin-call", backArgs);
            assert.equal(twin.status, 200);
            twinText = twin.body.text;
          }

          return execute();
        },
      });

      const racedTwin = await ctx.callApi(twinDb, "write", "set_my_character_spec", "twin-call", backArgs);
      assert.equal(racedTwin.status, 200);
      assert.equal(racedTwin.body.text, twinText);

      const replayed = await ctx.callApi(ctx.stack.env.DB, "write", "set_my_character_spec", "live-ok", freshArgs);
      assert.equal(replayed.status, 200);
      assert.equal(replayed.body.text, updated.body.text);
      assert.equal(ctx.snapshot().character["spec"], "destruction");
      assert.equal(ctx.snapshot().receipts, 2);
    } finally {
      ctx.stack.close();
    }
  });
});

test("HTTP manage_my_characters add refuses same-class spec and role changes and preserves unchanged, new, and restored characters", async t => {
  const ctx = await openRun();
  t.after(() => ctx.stack.close());

  const mainName = `${ctx.main.first_name} ${ctx.main.last_name}`;
  const mainClass = ctx.main.class.toLowerCase();
  const mainSpec = ctx.main.spec.toLowerCase();
  const otherSpec = mainSpec === "affliction" ? "destruction" : "affliction";
  const before = ctx.snapshot();

  for (const [label, payload, expectedError] of [
    ["valid signed receipt", { action: "add", name: mainName, class: mainClass, spec: otherSpec, characterId: ctx.main.id, readToken: ctx.main.readToken }, /set_my_character_spec/u],
    ["uppercase class with signed receipt", { action: "add", name: mainName, class: mainClass.toUpperCase(), spec: otherSpec, characterId: ctx.main.id, readToken: ctx.main.readToken }, /set_my_character_spec/u],
    ["missing receipt", { action: "add", name: mainName, class: mainClass, spec: otherSpec }, /my_characters/u],
    ["invalid receipt", { action: "add", name: mainName, class: mainClass, spec: otherSpec, characterId: ctx.main.id, readToken: "invalid-receipt" }, /my_characters/u],
  ] as const) {
    let batched = 0;

    const guardedDb = wrapDb(ctx.stack.env.DB, {
      onBatch: async (_statements, execute) => {
        batched += 1;

        return execute();
      },
    });

    const response = await ctx.callApi(guardedDb, "write", "manage_my_characters", `same-class-${label}`, JSON.stringify(payload));
    const parsed = decodeManageReply(JSON.parse(response.body.text));

    assert.equal(response.status, 200, label);
    assert.match(parsed.error ?? "", expectedError, label);
    assert.match(parsed.error ?? "", /Nothing was changed/u, label);
    assert.equal(batched, 0, label);
  }

  const unchanged = await ctx.callApi(ctx.stack.env.DB, "write", "manage_my_characters", "same-unchanged", JSON.stringify({
    action: "add", name: mainName, class: mainClass.toUpperCase(), spec: mainSpec.toUpperCase(),
  }));

  assert.equal(unchanged.status, 200);
  assert.equal(decodeManageReply(JSON.parse(unchanged.body.text)).outcome, "unchanged");
  assert.deepEqual(ctx.snapshot().character, before.character);
  assert.equal(ctx.snapshot().overrides, before.overrides);

  const readByFirst = async (first: string) => {
    const list = decodeMyCharacters(JSON.parse((await ctx.callApi(ctx.stack.env.DB, "read", "my_characters", `read-${first}`, "{}")).body.text));
    const row = list.find(entry => entry.first_name === first);

    assert.ok(row !== undefined, `found ${first}`);

    return row;
  };

  const added = await ctx.callApi(ctx.stack.env.DB, "write", "manage_my_characters", "add-fern", JSON.stringify({
    action: "add", name: "Fern Moss", class: "druid", spec: "feral", role: "tank",
  }));

  assert.equal(decodeManageReply(JSON.parse(added.body.text)).outcome, "added");

  const fern = await readByFirst("Fern");

  const feralRoleChange = await ctx.callApi(ctx.stack.env.DB, "write", "manage_my_characters", "fern-role", JSON.stringify({
    action: "add", name: "Fern Moss", class: "druid", spec: "feral", role: "melee", characterId: fern.id, readToken: fern.readToken,
  }));

  assert.match(decodeManageReply(JSON.parse(feralRoleChange.body.text)).error ?? "", /set_my_character_spec/u);
  assert.equal(ctx.stack.database.prepare("SELECT role FROM characters WHERE id = ?").get(fern.id)?.["role"], "tank");

  ctx.stack.database.prepare("UPDATE characters SET class = 'mage', spec = 'fire', role = 'dps' WHERE id = ?").run(fern.id);
  const legacyFern = await readByFirst("Fern");

  const legacyRoleChange = await ctx.callApi(ctx.stack.env.DB, "write", "manage_my_characters", "fern-legacy", JSON.stringify({
    action: "add", name: "Fern Moss", class: "mage", spec: "fire", characterId: legacyFern.id, readToken: legacyFern.readToken,
  }));

  assert.match(decodeManageReply(JSON.parse(legacyRoleChange.body.text)).error ?? "", /set_my_character_spec/u);
  assert.equal(ctx.stack.database.prepare("SELECT role FROM characters WHERE id = ?").get(fern.id)?.["role"], "dps");

  ctx.stack.database.prepare("UPDATE characters SET class = 'mage', spec = 'fire', role = 'ranged' WHERE id = ?").run(fern.id);
  const secret = ctx.stack.env.FORM_SECRET;
  assert.ok(secret !== undefined);

  const warriorToken = await characterReadToken(secret, ctx.member, ctx.runId, {
    id: fern.id, firstName: "Fern", lastName: "Moss", className: "warrior", spec: "fury", role: "melee", isMain: false,
  });

  async function raceRead(spec: string, callId: string) {
    let flipped = false;

    const db = wrapDb(ctx.stack.env.DB, {
      onFirst: query => {
        if (!flipped && query.includes("FROM characters WHERE member_id = ? AND archived_at IS NULL AND id = ?")) {
          flipped = true;
          ctx.stack.database.prepare("UPDATE characters SET class = 'warrior', spec = 'fury', role = 'melee' WHERE id = ?").run(fern.id);
        }
      },
    });

    const response = await ctx.callApi(db, "write", "manage_my_characters", callId, JSON.stringify({
      action: "add", name: "Fern Moss", class: "warrior", spec, characterId: fern.id, readToken: warriorToken,
    }));

    assert.equal(flipped, true);

    return response;
  }

  const toctou = await raceRead("arms", "fern-toctou");
  assert.match(decodeManageReply(JSON.parse(toctou.body.text)).error ?? "", /set_my_character_spec/u);
  assert.equal(ctx.stack.database.prepare("SELECT class, spec FROM characters WHERE id = ?").get(fern.id)?.["spec"], "fury");

  ctx.stack.database.prepare("UPDATE characters SET class = 'mage', spec = 'fire', role = 'ranged' WHERE id = ?").run(fern.id);
  const toctouSame = await raceRead("fury", "fern-toctou-same");
  assert.equal(decodeManageReply(JSON.parse(toctouSame.body.text)).outcome, "unchanged");

  const warriorFern = await readByFirst("Fern");

  const removed = await ctx.callApi(ctx.stack.env.DB, "write", "manage_my_characters", "fern-remove", JSON.stringify({
    action: "remove", characterId: warriorFern.id, readToken: warriorFern.readToken,
  }));

  assert.equal(decodeManageReply(JSON.parse(removed.body.text)).outcome, "removed");

  const restored = await ctx.callApi(ctx.stack.env.DB, "write", "manage_my_characters", "fern-restore", JSON.stringify({
    action: "add", name: "Fern Moss", class: "warrior", spec: "protection",
  }));

  assert.equal(decodeManageReply(JSON.parse(restored.body.text)).outcome, "updated");
  assert.deepEqual(
    { ...ctx.stack.database.prepare("SELECT class, spec, role, archived_at FROM characters WHERE id = ?").get(fern.id) },
    { class: "warrior", spec: "protection", role: "tank", archived_at: null },
  );

  ctx.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Blank', 'Slate', '', '', 'melee', 0)")
    .run(ctx.member);
  const blank = await readByFirst("Blank");

  const filled = await ctx.callApi(ctx.stack.env.DB, "write", "manage_my_characters", "blank-fill", JSON.stringify({
    action: "add", name: "Blank Slate", class: "warrior", spec: "arms", characterId: blank.id, readToken: blank.readToken,
  }));

  assert.equal(decodeManageReply(JSON.parse(filled.body.text)).outcome, "updated");
  assert.deepEqual(
    { ...ctx.stack.database.prepare("SELECT class, spec, role FROM characters WHERE id = ?").get(blank.id) },
    { class: "warrior", spec: "arms", role: "melee" },
  );
});

test("HTTP manage_my_characters add returns 409 and changes nothing when the run lease is lost before the write batch", async t => {

  const classCorrectionArgs = (ctx: OpenedRun, main = ctx.main) => JSON.stringify({
    action: "add",
    name: `${main.first_name} ${main.last_name}`,
    class: "mage",
    spec: "fire",
    characterId: main.id,
    readToken: main.readToken,
  });

  await checkLeaseLoss(t, "manage_my_characters", classCorrectionArgs);

  await t.test("takeover where winner commits still returns 409 to the displaced owner", async () => {
    const ctx = await openRun();

    try {
      const racingDb = wrapDb(ctx.stack.env.DB, {
        onBatch: async (_statements, execute) => {
          ctx.stack.database.prepare("UPDATE bot_runs SET lease_owner = 'worker-b', lease_until = ? WHERE run_id = ?")
            .run(new Date(Date.parse(NOW) + 240_000).toISOString(), ctx.runId);
          const winner = await ctx.callApi(ctx.stack.env.DB, "write", "manage_my_characters", "winner-class", classCorrectionArgs(ctx));
          assert.equal(winner.status, 200);
          assert.equal(decodeManageReply(JSON.parse(winner.body.text)).outcome, "updated");

          return execute();
        },
      });

      const displaced = await ctx.callApi(racingDb, "write", "manage_my_characters", "loser-class", classCorrectionArgs(ctx));
      assert.equal(displaced.status, 409);
      assert.deepEqual(displaced.body, { text: JSON.stringify({ error: "The run is closed." }), isError: true });
      const after = ctx.snapshot();
      assert.equal(after.character["class"], "mage");
      assert.equal(after.character["spec"], "fire");
      assert.equal(after.overrides, 0);
    } finally {
      ctx.stack.close();
    }
  });

  await t.test("new character insert returns 409 and inserts nothing when the lease expires before batching", async () => {
    const ctx = await openRun();

    try {
      const before = ctx.snapshot();
      const countBefore = Number(ctx.stack.database.prepare("SELECT COUNT(*) AS n FROM characters WHERE member_id = ?").get(ctx.member)?.["n"]);
      let batched = 0;

      const racingDb = wrapDb(ctx.stack.env.DB, {
        onBatch: async (_statements, execute) => {
          batched += 1;
          ctx.stack.database.prepare("UPDATE bot_runs SET lease_until = ? WHERE run_id = ?")
            .run(new Date(Date.parse(NOW) - 1).toISOString(), ctx.runId);

          return execute();
        },
      });

      const response = await ctx.callApi(racingDb, "write", "manage_my_characters", "new-char-loss", JSON.stringify({
        action: "add", name: "Mira Vale", class: "priest", spec: "holy",
      }));

      assert.equal(batched, 1);
      assert.equal(response.status, 409);
      assert.deepEqual(response.body, { text: JSON.stringify({ error: "The run is closed." }), isError: true });
      assert.equal(Number(ctx.stack.database.prepare("SELECT COUNT(*) AS n FROM characters WHERE member_id = ?").get(ctx.member)?.["n"]), countBefore);
      assert.deepEqual(ctx.snapshot(), before);
    } finally {
      ctx.stack.close();
    }
  });

  await t.test("running row without lease_owner returns 409 at entry without batching", async () => {
    for (const owner of [null, "", "   "] as const) {
      const ctx = await openRun();

      try {
        const before = ctx.snapshot();
        ctx.stack.database.prepare("UPDATE bot_runs SET lease_owner = ? WHERE run_id = ?").run(owner, ctx.runId);
        let batched = 0;

        const guardedDb = wrapDb(ctx.stack.env.DB, {
          onBatch: async (_statements, execute) => {
            batched += 1;

            return execute();
          },
        });

        const response = await ctx.callApi(guardedDb, "write", "manage_my_characters", `no-owner-${String(owner)}`, classCorrectionArgs(ctx));
        assert.equal(response.status, 409, String(owner));
        assert.equal(batched, 0, String(owner));
        assert.deepEqual(ctx.snapshot(), before, String(owner));
      } finally {
        ctx.stack.close();
      }
    }
  });

  await t.test("stale receipts, missing receipts, and live control 1ms before expiry stay intact for class corrections", async () => {
    const ctx = await openRun();

    try {
      const before = ctx.snapshot();

      const missing = await ctx.callApi(ctx.stack.env.DB, "write", "manage_my_characters", "missing-tok", JSON.stringify({
        action: "add", name: `${ctx.main.first_name} ${ctx.main.last_name}`, class: "mage", spec: "fire",
      }));

      assert.equal(missing.status, 200);
      assert.match(decodeManageReply(JSON.parse(missing.body.text)).error ?? "", /my_characters/u);
      assert.deepEqual(ctx.snapshot().character, before.character);

      const staleDb = wrapDb(ctx.stack.env.DB, {
        onBatch: async (_statements, execute) => {
          ctx.stack.database.prepare("UPDATE characters SET first_name = 'Renamed' WHERE id = ?").run(ctx.main.id);

          return execute();
        },
      });

      const stale = await ctx.callApi(staleDb, "write", "manage_my_characters", "stale-batch", classCorrectionArgs(ctx));
      assert.equal(stale.status, 200);
      assert.match(decodeManageReply(JSON.parse(stale.body.text)).error ?? "", /changed after your read/u);
      assert.equal(ctx.snapshot().overrides, 1);

      let preBatchCalls = 0;

      const preBatchStaleDb = wrapDb(ctx.stack.env.DB, {
        onBatch: async (_statements, execute) => {
          preBatchCalls += 1;

          return execute();
        },
      });

      const preBatchStale = await ctx.callApi(preBatchStaleDb, "write", "manage_my_characters", "stale-pre", JSON.stringify({
        action: "add", name: `Renamed ${ctx.main.last_name}`, class: "mage", spec: "fire", characterId: ctx.main.id, readToken: ctx.main.readToken,
      }));

      assert.equal(preBatchStale.status, 200);
      assert.match(decodeManageReply(JSON.parse(preBatchStale.body.text)).error ?? "", /changed after your read/u);
      assert.equal(preBatchCalls, 0);

      const [fresh] = decodeMyCharacters(JSON.parse((await ctx.callApi(ctx.stack.env.DB, "read", "my_characters", "read-fresh", "{}")).body.text));
      assert.ok(fresh !== undefined);

      const liveControlDb = wrapDb(ctx.stack.env.DB, {
        onBatch: async (_statements, execute) => {
          ctx.setClock(Date.parse(DEFAULT_LEASE_UNTIL) - 1);

          return execute();
        },
      });

      const updated = await ctx.callApi(liveControlDb, "write", "manage_my_characters", "live-class-ok", classCorrectionArgs(ctx, fresh));
      assert.equal(updated.status, 200);
      assert.equal(decodeManageReply(JSON.parse(updated.body.text)).outcome, "updated");
      const after = ctx.snapshot();
      assert.equal(after.character["class"], "mage");
      assert.equal(after.character["spec"], "fire");
      assert.equal(after.character["role"], "ranged");
      assert.equal(after.overrides, 0);
    } finally {
      ctx.stack.close();
    }
  });

  await t.test("direct characterAdd enforces runLease validation while unleased calls keep same-class updates", async () => {
    const ctx = await openRun();

    try {
      const actor = { member_id: ctx.member };

      const expected = {
        id: ctx.main.id,
        firstName: ctx.main.first_name,
        lastName: ctx.main.last_name,
        className: ctx.main.class,
        spec: ctx.main.spec,
        role: ctx.main.role,
        isMain: true,
      };

      const base = { firstName: expected.firstName, lastName: expected.lastName, className: "mage", spec: "fire", role: "ranged", now: NOW, expected };

      for (const [label, runLease] of [
        ["blank runId", { runId: "   ", owner: "worker-a", at: NOW }],
        ["blank owner", { runId: ctx.runId, owner: "   ", at: NOW }],
        ["invalid at", { runId: ctx.runId, owner: "worker-a", at: "not-a-date" }],
        ["wrong owner", { runId: ctx.runId, owner: "worker-b", at: NOW }],
        ["expired at", { runId: ctx.runId, owner: "worker-a", at: DEFAULT_LEASE_UNTIL }],
      ] as const) {
        assert.equal((await runTestEffect(ctx.stack.env.DB, characterAdd(actor, { ...base, runLease }))).outcome, "lease_lost", label);
      }

      ctx.setClock(Date.parse(DEFAULT_LEASE_UNTIL));
      assert.equal((await runTestEffect(ctx.stack.env.DB, characterAdd(actor, { ...base, runLease: { runId: ctx.runId, owner: "worker-a", at: NOW } }))).outcome, "lease_lost", "expired SQL clock");
      assert.equal(ctx.snapshot().character["class"], ctx.main.class);
      assert.equal(ctx.snapshot().overrides, 1);

      const unleasedSpec = ctx.main.spec === "affliction" ? "destruction" : "affliction";

      assert.equal((await runTestEffect(ctx.stack.env.DB, characterAdd(actor, {
        firstName: expected.firstName,
        lastName: expected.lastName,
        className: expected.className,
        spec: unleasedSpec,
        role: expected.role,
        now: NOW,
        expected,
      }))).outcome, "updated");
      assert.equal(ctx.snapshot().character["spec"], unleasedSpec);
    } finally {
      ctx.stack.close();
    }
  });
});
