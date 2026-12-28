import assert from "node:assert/strict";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { discordReadServices, discordReadTools } from "../src/agent-discord.ts";
import { DiscordReads } from "../src/capabilities/discord-reads.ts";
import { isLeaseStop, LeaseLost } from "../src/capabilities/lease.ts";
import { AdminHttpError } from "../src/discord-admin-http.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { CHANNEL, fixture, MEMBER, OFFICER } from "./discord-admin-fixture.ts";
import { effectTools } from "./bound-tools.ts";
import { runExit, runPure } from "./run-effect.ts";

function readsFor(f: ReturnType<typeof fixture>, transport: typeof fetch) {
  const services = discordReadServices(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), OFFICER, { dm: true });

  return Context.get(services, DiscordReads);
}

function assertTypedFailure(
  exit: Exit.Exit<unknown, unknown>,
  operation: string,
  checkCause: (cause: unknown) => boolean,
): void {
  assert.ok(Exit.isFailure(exit), `expected failure for ${operation}`);
  assert.ok(Result.isFailure(Cause.findDefect(exit.cause)), `expected no defect for ${operation}`);
  const found = Cause.findErrorOption(exit.cause);
  assert.ok(Option.isSome(found), `expected typed error for ${operation}`);
  assert.ok(found.value instanceof D1Failed, `expected D1Failed for ${operation}`);
  assert.equal(found.value.operation, operation);
  assert.ok(checkCause(found.value.cause), `unexpected cause for ${operation}`);
}

test("memberRoles returns typed D1Failed on HTTP 500, malformed JSON, and invalid schema", async t => {
  const f = fixture();
  t.after(f.close);

  const http500 = await runExit(f.env, readsFor(f, async () => new Response('{"message":"boom"}', { status: 500 })).memberRoles(MEMBER));
  assertTypedFailure(http500, "agent-discord.memberRoles", cause => cause instanceof AdminHttpError && cause.status === 500);

  const badJson = await runExit(f.env, readsFor(f, async () => new Response("{not-json", { status: 200 })).memberRoles(MEMBER));
  assertTypedFailure(badJson, "agent-discord.memberRoles", cause => cause instanceof Error);

  const badSchema = await runExit(f.env, readsFor(f, async () => Response.json({ roles: ["not-a-snowflake"] })).memberRoles(MEMBER));
  assertTypedFailure(badSchema, "agent-discord.memberRoles", cause => Schema.isSchemaError(cause));
});

test("memberPage returns typed D1Failed on HTTP 500, malformed JSON, and invalid schema", async t => {
  const f = fixture();
  t.after(f.close);

  const http500 = await runExit(f.env, readsFor(f, async () => new Response('{"message":"boom"}', { status: 500 })).memberPage("0"));
  assertTypedFailure(http500, "agent-discord.memberPage", cause => cause instanceof AdminHttpError && cause.status === 500);

  const badJson = await runExit(f.env, readsFor(f, async () => new Response("{not-json", { status: 200 })).memberPage("0"));
  assertTypedFailure(badJson, "agent-discord.memberPage", cause => cause instanceof Error);

  const badSchema = await runExit(f.env, readsFor(f, async () => Response.json({ invalid: true })).memberPage("0"));
  assertTypedFailure(badSchema, "agent-discord.memberPage", cause => Schema.isSchemaError(cause));
});

test("messages returns typed D1Failed on HTTP 500, malformed JSON, and invalid schema while preserving 403/404 denied", async t => {
  const f = fixture();
  t.after(f.close);

  const http500 = await runExit(f.env, readsFor(f, async () => new Response('{"message":"boom"}', { status: 500 })).messages(CHANNEL, 10, {}));
  assertTypedFailure(http500, "agent-discord.messages", cause => cause instanceof AdminHttpError && cause.status === 500);

  const badJson = await runExit(f.env, readsFor(f, async () => new Response("{not-json", { status: 200 })).messages(CHANNEL, 10, {}));
  assertTypedFailure(badJson, "agent-discord.messages", cause => cause instanceof Error);

  const badSchema = await runExit(f.env, readsFor(f, async () => Response.json([{ id: "bad" }])).messages(CHANNEL, 10, {}));
  assertTypedFailure(badSchema, "agent-discord.messages", cause => Schema.isSchemaError(cause));

  const denied403 = await runExit(f.env, readsFor(f, async () => new Response('{"message":"forbidden"}', { status: 403 })).messages(CHANNEL, 10, {}));
  assert.ok(Exit.isSuccess(denied403));
  assert.equal(denied403.value, "denied");

  const denied404 = await runExit(f.env, readsFor(f, async () => new Response('{"message":"missing"}', { status: 404 })).messages(CHANNEL, 10, {}));
  assert.ok(Exit.isSuccess(denied404));
  assert.equal(denied404.value, "denied");
});

test("discordReadServices preserves LeaseLost identity across memberRoles, memberPage, and messages", async t => {
  const f = fixture();
  t.after(f.close);

  for (const [operation, call] of [
    ["agent-discord.memberRoles", (reads: DiscordReads["Service"]) => Effect.asVoid(reads.memberRoles(MEMBER))],
    ["agent-discord.memberPage", (reads: DiscordReads["Service"]) => Effect.asVoid(reads.memberPage("0"))],
    ["agent-discord.messages", (reads: DiscordReads["Service"]) => Effect.asVoid(reads.messages(CHANNEL, 10, {}))],
  ] as const) {
    const lost = new LeaseLost(`lease lost in ${operation}`);
    const exit = await runExit(f.env, call(readsFor(f, async () => { throw lost; })));

    assertTypedFailure(exit, operation, cause => cause === lost);
    assert.ok(Exit.isFailure(exit));
    assert.ok(isLeaseStop(exit.cause));
  }
});

test("find_discord_member refuses a non-advancing full member page over the Discord transport", async t => {
  const f = fixture();
  t.after(f.close);

  const stalledPage = Array.from({ length: 1_000 }, (_, index) => ({
    user: { id: String(800_000_000_000_000_000n + BigInt(index)), username: `m${index}`, global_name: null },
    nick: null,
    roles: [],
  }));

  const transport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.includes("/members?limit=1000")) return Response.json(stalledPage);

    return f.transport(input, init);
  };

  const tools = effectTools(f.env, discordReadTools(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), OFFICER, { dm: true }));
  const find = tools.find(candidate => candidate.definition.function.name === "find_discord_member");
  assert.ok(find !== undefined);

  const reply = JSON.parse(await runPure(find.run(JSON.stringify({ role: "Member" }))));
  assert.match(Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(reply).error, /advance/u);
});
