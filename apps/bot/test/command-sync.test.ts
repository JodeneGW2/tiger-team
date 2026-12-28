import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import { COMMAND_REGISTRATION } from "../src/command-registration.ts";
import { runCommandSync } from "../src/command-sync.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run } from "./run-effect.ts";

const NOW = "2026-10-18T01:00:00.000Z";

const target = { applicationId: "100000000000000001", guildId: "200000000000000001" };

const decodeSavedState = Schema.decodeUnknownSync(Schema.Struct({ hash: Schema.String, commands: Schema.Finite }));

const decodeHashOnly = Schema.decodeUnknownSync(Schema.Struct({ hash: Schema.String }));

const decodeEntryCommands = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ type: Schema.Finite, handler: Schema.optional(Schema.Finite) })));

const decodeTypedCommands = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ type: Schema.Finite })));

function setup(origin = "https://tigerteam.gg") {
  const opened = openMigratedDatabase();
  const calls: string[] = [];
  const catalogs = new Map<string, unknown>([["global", structuredClone(COMMAND_DEFINITIONS)], ["guild", []]]);

  const paths = new Map([
    [`/api/v10/applications/${target.applicationId}/commands`, "global"],
    [`/api/v10/applications/${target.applicationId}/guilds/${target.guildId}/commands`, "guild"],
  ]);

  let failure: "global" | "guild" | null = null;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const scope = paths.get(url.pathname);

    calls.push(`${method} ${url.pathname}`);
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bot synthetic-bot-token");
    assert.ok(scope, "Only the configured application and guild command endpoints are used.");

    if (method === "GET") return Response.json(catalogs.get(scope));
    assert.equal(method, "PUT");

    if (failure === scope) return Response.json({ code: 50001 }, { status: 403 });
    const payload: unknown = JSON.parse(String(init?.body));

    catalogs.set(scope, payload);

    return Response.json(payload);
  };

  const env = { DB: opened.d1, DISCORD_BOT_TOKEN: "synthetic-bot-token", DISCORD_APPLICATION_ID: target.applicationId, DISCORD_GUILD_ID: target.guildId, PUBLIC_SITE_ORIGIN: origin };

  return { ...opened, calls, catalogs, transport, env, fail: (scope: "global" | "guild" | null) => { failure = scope; } };
}

async function legacyHash(): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(COMMAND_DEFINITIONS)));

  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

test("the first scheduled run migrates dungeon once, later runs read nothing", async t => {
  const { database, calls, catalogs, transport, env } = setup();
  t.after(() => database.close());

  assert.equal(await run(env, runCommandSync(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.deepEqual(calls, [
    `GET /api/v10/applications/${target.applicationId}/guilds/${target.guildId}/commands`,
    `GET /api/v10/applications/${target.applicationId}/commands`,
    `PUT /api/v10/applications/${target.applicationId}/guilds/${target.guildId}/commands`,
    `PUT /api/v10/applications/${target.applicationId}/commands`,
  ]);
  assert.deepEqual(catalogs.get("guild"), COMMAND_REGISTRATION.guild);
  assert.deepEqual(catalogs.get("global"), COMMAND_REGISTRATION.global);
  const saved = decodeSavedState(JSON.parse(String(database.prepare("SELECT value FROM settings WHERE key = 'command_sync'").get()?.value)));

  assert.equal(saved.commands, COMMAND_DEFINITIONS.length);
  assert.match(saved.hash, /^[0-9a-f]{64}$/u);

  calls.length = 0;
  assert.equal(await run(env, runCommandSync(env, "2026-10-18T01:05:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), false);
  assert.deepEqual(calls, []);
});

test("the previous definition-only hash cannot suppress a scope migration", async t => {
  const { database, catalogs, transport, env } = setup();
  t.after(() => database.close());
  const previous = await legacyHash();

  database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('command_sync', ?, ?, 'test')")
    .run(JSON.stringify({ hash: previous }), NOW);
  assert.equal(await run(env, runCommandSync(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.deepEqual(catalogs.get("guild"), COMMAND_REGISTRATION.guild);
  assert.deepEqual(catalogs.get("global"), COMMAND_REGISTRATION.global);
  const saved = decodeSavedState(JSON.parse(String(database.prepare("SELECT value FROM settings WHERE key = 'command_sync'").get()?.value)));

  assert.notEqual(saved.hash, previous);
});

for (const failedScope of ["guild", "global"] as const) {
  test(`a failed ${failedScope} write leaves the old hash and retries only unfinished changes`, async t => {
    const { database, calls, catalogs, transport, env, fail } = setup();
    t.after(() => database.close());
    const previous = await legacyHash();

    database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('command_sync', ?, ?, 'test')")
      .run(JSON.stringify({ hash: previous }), NOW);
    fail(failedScope);
    await assert.rejects(run(env, runCommandSync(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), /HTTP 403, Discord code 50001/u);
    const failed = decodeHashOnly(JSON.parse(String(database.prepare("SELECT value FROM settings WHERE key = 'command_sync'").get()?.value)));

    assert.equal(failed.hash, previous);
    assert.deepEqual(catalogs.get("global"), COMMAND_DEFINITIONS);
    assert.deepEqual(catalogs.get("guild"), failedScope === "global" ? COMMAND_REGISTRATION.guild : []);
    calls.length = 0;
    fail(null);
    assert.equal(await run(env, runCommandSync(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
    assert.deepEqual(catalogs.get("guild"), COMMAND_REGISTRATION.guild);
    assert.deepEqual(catalogs.get("global"), COMMAND_REGISTRATION.global);
    assert.equal(calls.filter(call => call.startsWith("PUT ")).length, failedScope === "global" ? 1 : 2);
    assert.equal(await run(env, runCommandSync(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), false);
  });
}

test("a failed sync saves no mark, and a test stage never calls Discord", async t => {
  const { database, calls, env } = setup();
  t.after(() => database.close());

  await assert.rejects(run(env, runCommandSync(env, NOW, withDiscordGlobalLimit(async () => Response.json({ code: 50001 }, { status: 403 }), createDiscordGlobalLimit()))), /HTTP 403, Discord code 50001/u);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'command_sync'").get()?.n, 0);

  const stage = setup("https://tiger-team-pr-1.example.workers.dev");
  t.after(() => stage.database.close());
  assert.equal(await run(stage.env, runCommandSync(stage.env, NOW, withDiscordGlobalLimit(stage.transport, createDiscordGlobalLimit()))), false);
  assert.deepEqual(stage.calls, []);
  assert.deepEqual(calls, []);
});


test("Activity mode participates in the sync hash and preserves the disabled Portal entry point", async t => {
  const { database, catalogs, calls, transport, env } = setup();
  t.after(() => database.close());
  await run(env, runCommandSync(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  const before = database.prepare("SELECT value FROM settings WHERE key = 'command_sync'").get()?.["value"];
  const configured = { ...env, DISCORD_ACTIVITY_MODE: "configured" };
  assert.equal(await run(configured, runCommandSync(configured, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  const after = database.prepare("SELECT value FROM settings WHERE key = 'command_sync'").get()?.["value"];
  assert.notEqual(after, before);
  const entry = decodeEntryCommands(catalogs.get("global")).filter(command => command.type === 4);
  assert.deepEqual(entry, [{ type: 4, handler: 1 }]);
  calls.length = 0;
  assert.equal(await run(configured, runCommandSync(configured, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), false);
  assert.deepEqual(calls, []);
  assert.equal(await run(env.DB, runCommandSync({ ...env, DISCORD_ACTIVITY_MODE: "ready" }, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.equal(await run(env, runCommandSync(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.equal(decodeTypedCommands(catalogs.get("global")).filter(command => command.type === 4).length, 1);
});
