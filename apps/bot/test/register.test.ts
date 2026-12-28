import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import * as Schema from "effect/Schema";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import { syncCommands as syncWithMode, commandRegistration, COMMAND_REGISTRATION, commandsMatch, registrationTarget } from "../src/command-registration.ts";
import { syncFromShell } from "../scripts/register.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runPure } from "./run-effect.ts";

const decodePrimaryCommands = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ type: Schema.Finite, handler: Schema.optional(Schema.Finite) })));

const decodeNamedPrimaryCommands = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ type: Schema.Finite, handler: Schema.optional(Schema.Finite), name: Schema.String })));

const decodeNamedCommands = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String })));

const decodeCommandsWithOptions = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String, options: Schema.optional(Schema.Array(Schema.Unknown)) })));

const decodeCraftOptions = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  name: Schema.String, options: Schema.Array(Schema.Struct({ name: Schema.String, required: Schema.optional(Schema.Boolean) })),
})));

const decodeGuildCommands = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String, default_member_permissions: Schema.optional(Schema.NullOr(Schema.String)), options: Schema.optional(Schema.Array(Schema.Struct({ type: Schema.Finite, name: Schema.String, options: Schema.optional(Schema.Array(Schema.Unknown)) }))) })));

const target = { applicationId: "100000000000000001", guildId: "200000000000000001" };

const readyCatalog = commandRegistration("ready");

let previousMode: string | undefined;

beforeEach(() => {
  previousMode = process.env.DISCORD_ACTIVITY_MODE;
  delete process.env.DISCORD_ACTIVITY_MODE;
});

afterEach(() => {
  if (previousMode === undefined) delete process.env.DISCORD_ACTIVITY_MODE;
  else process.env.DISCORD_ACTIVITY_MODE = previousMode;
});

function commandCatalog(catalogs: Map<string, unknown>, writes?: string[]): typeof fetch {
  return async (url, init) => {
    const scope = String(url).includes("/guilds/") ? "guild" : "global";

    if (init?.method === "GET") return Response.json(catalogs.get(scope));
    const payload: unknown = JSON.parse(String(init?.body));

    catalogs.set(scope, payload);
    writes?.push(scope);

    return Response.json(payload);
  };
}

test("registration retries Discord 429 and keeps its command payload", async () => {
  let calls = 0;

  const payloads: string[] = [];

  const fetcher: typeof fetch = async (url, init) => {
    if (init?.method === "GET") return Response.json([]);
    calls += 1;
    payloads.push(String(init?.body));
    assert.deepEqual(JSON.parse(String(init?.body)), String(url).includes("/guilds/") ? readyCatalog.guild : readyCatalog.global);

    return calls === 1
      ? Response.json({ retry_after: 0.001 }, { status: 429 })
      : Response.json({}, { status: 200 });
  };

  const result = await syncFromShell(target, "test-token", fetcher);

  assert.equal(result.status, 200);
  assert.equal(calls, 3);
  assert.equal(payloads[0], payloads[1]);
});

test("the CLI uses the ready production default and explicit settings can disable Activity registration", async () => {
  for (const mode of [undefined, "disabled", "invalid"] as const) {
    if (mode === undefined) delete process.env.DISCORD_ACTIVITY_MODE;
    else process.env.DISCORD_ACTIVITY_MODE = mode;

    const catalogs = new Map<string, unknown>([["global", []], ["guild", []]]);

    const fetcher = commandCatalog(catalogs);

    await syncFromShell(target, "test-token", fetcher);
    const expected = commandRegistration(mode === undefined ? "ready" : "disabled");

    assert.deepEqual(catalogs.get("guild"), expected.guild);
    assert.deepEqual(catalogs.get("global"), expected.global);
    const primary = decodePrimaryCommands(catalogs.get("global")).filter(command => command.type === 4);

    assert.deepEqual(primary, mode === undefined ? [{ type: 4, handler: 1 }] : []);
  }
});

test("Agent Vault mode leaves the Authorization header for the proxy", async () => {
  const previous = process.env.AGENT_VAULT_VAULT;
  process.env.AGENT_VAULT_VAULT = "test-vault";

  try {
    const fetcher: typeof fetch = async (_url, init) => {
      assert.equal(new Headers(init?.headers).has("Authorization"), false);

      return Response.json([], { status: 200 });
    };

    assert.equal((await syncFromShell(target, "", fetcher)).status, 200);
  } finally {
    if (previous === undefined) delete process.env.AGENT_VAULT_VAULT;
    else process.env.AGENT_VAULT_VAULT = previous;
  }
});

test("registration IDs default from the production settings", () => {
  const defaults = { DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001" };
  assert.deepEqual(registrationTarget(defaults, {}), target);
  assert.deepEqual(registrationTarget(defaults, { DISCORD_GUILD_ID: "300000000000000001" }), { ...target, guildId: "300000000000000001" });
});

test("command comparison ignores Discord IDs but detects option drift", () => {
  const registered = structuredClone(COMMAND_DEFINITIONS).map((command, index) => ({ ...command, id: String(index + 1), application_id: target.applicationId }));
  assert.equal(commandsMatch(registered.toReversed()), true);
  const me = registered.find(command => command.name === "me");
  assert.ok(me);
  const character = me.options.find(option => option.name === "character");
  assert.ok(character && "options" in character);
  const set = character.options.find(option => option.name === "set");
  assert.ok(set);
  Object.assign(set, { options: [{ type: 3, name: "first_name", description: "Old name", required: true }] });
  assert.equal(commandsMatch(registered), false);
  const officer = structuredClone(COMMAND_DEFINITIONS).map((command, index) => ({ ...command, id: String(index + 1), application_id: target.applicationId }));
  const hidden = officer.find(command => command.name === "officer");
  assert.ok(hidden);
  Object.assign(hidden, { default_member_permissions: null });
  assert.equal(commandsMatch(officer), false, "a command members can see must not pass for the hidden one");

  const staleAutocomplete = structuredClone(COMMAND_DEFINITIONS).map((command, index) => ({ ...command, id: String(index + 1), application_id: target.applicationId }));
  const loot = staleAutocomplete.find(command => command.name === "loot");
  assert.ok(loot && "options" in loot);
  const legendary = loot.options.find(option => option.name === "legendary");
  assert.ok(legendary && "options" in legendary && legendary.options);
  const raid = legendary.options.find(option => option.name === "raid");
  assert.ok(raid && "autocomplete" in raid);
  assert.equal(raid.autocomplete, true);
  Object.assign(raid, { autocomplete: false });
  assert.equal(commandsMatch(staleAutocomplete), false, "missing integer autocomplete on /loot legendary must trigger sync");
});

test("sync skips matching scopes and replaces drift with the scoped catalog", async () => {
  const puts: string[] = [];
  let global = structuredClone(readyCatalog.global);
  let server = structuredClone(COMMAND_REGISTRATION.guild);

  const fetcher: typeof fetch = async (url, init) => {
    const isServer = String(url).includes("/guilds/");

    if (init?.method === "GET") return Response.json(isServer ? server : global);
    puts.push(`${isServer ? "server" : "global"} ${String(init?.body)}`);

    return Response.json([]);
  };

  assert.equal((await syncFromShell(target, "test-token", fetcher)).changed, false);
  assert.equal(puts.length, 0);

  global = [];
  server = [];
  assert.equal((await syncFromShell(target, "test-token", fetcher)).changed, true);
  assert.deepEqual(puts, [`server ${JSON.stringify(readyCatalog.guild)}`, `global ${JSON.stringify(readyCatalog.global)}`]);
});

test("events and /officer stay in the server; member commands work in a channel and in a DM", () => {
  for (const command of COMMAND_DEFINITIONS) {
    assert.deepEqual(command.integration_types, [0], command.name);
    assert.deepEqual(command.contexts, ["officer", "events"].includes(command.name) ? [0] : [0, 1], command.name);
  }
});

test("sync removes retired commands and keeps the current catalog", async () => {
  const retired = ["ask", "schedule", "profile", "battleground", "signup", "withdraw", "roster", "plan", "ready", "note", "character", "professions", "gear", "bis"]
    .map(name => ({ type: 1, name, description: "Old command", contexts: [1], integration_types: [0] }));

  const catalogs = new Map<string, unknown>([["global", [...structuredClone(COMMAND_DEFINITIONS.filter(command => command.name !== "events")), ...retired]], ["guild", [...structuredClone(COMMAND_REGISTRATION.guild), retired[3]]]]);

  const fetcher = commandCatalog(catalogs);

  assert.equal((await syncFromShell(target, "test-token", fetcher)).changed, true);

  for (const scope of ["global", "guild"]) {
    const names = decodeNamedCommands(catalogs.get(scope)).map(command => command.name);

    for (const old of retired) assert.equal(names.includes(old.name), false, `${scope} still has /${old.name}`);
  }

  assert.deepEqual(decodeNamedCommands(catalogs.get("global")).map(command => command.name).filter(name => name !== "launch"), ["raid", "away", "me", "loot", "craft", "ah", "officer"]);
  assert.deepEqual(decodeNamedCommands(catalogs.get("guild")).map(command => command.name), ["events"]);

  const global = decodeCommandsWithOptions(catalogs.get("global"));
  const craft = global.find(command => command.name === "craft");

  const [order] = decodeCraftOptions(craft?.options);

  assert.equal(order?.name, "order");
  assert.deepEqual(order?.options.map(option => [option.name, option.required === true]), [
    ["recipe", true], ["materials", true], ["quantity", false], ["crafter", false], ["note", false],
  ]);
  assert.equal((await syncFromShell(target, "test-token", fetcher)).changed, false);
});

test("registration failure reports safe HTTP and Discord codes", async () => {
  const fetcher: typeof fetch = async () => Response.json({ code: 50035, message: "secret request text" }, { status: 400 });
  await assert.rejects(syncFromShell(target, "test-token", fetcher), error => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "Discord command registration failed: HTTP 400, Discord code 50035.");

    return true;
  });
});

test("sync replaces stale activity commands in both scopes with guild events subcommands", async () => {
  const staleActivity = { type: 1, name: "activity", description: "Old organizer", options: [{ type: 1, name: "create", description: "Create" }] };
  const catalogs = new Map<string, unknown>([["global", [...structuredClone(COMMAND_DEFINITIONS), staleActivity]], ["guild", [staleActivity]]]);
  const writes: string[] = [];

  const fetcher = commandCatalog(catalogs, writes);

  const result = await syncFromShell(target, "test-token", fetcher);
  const globalNames = decodeNamedCommands(catalogs.get("global")).map(command => command.name);
  const guildNames = decodeNamedCommands(catalogs.get("guild")).map(command => command.name);

  assert.equal(result.changed, true);
  assert.deepEqual(guildNames, COMMAND_REGISTRATION.guild.map(command => command.name));
  assert.equal(new Set<string>(guildNames).has("activity"), false);
  assert.equal(guildNames.filter(name => name === "events").length, 1);
  assert.equal(globalNames.includes("activity"), false);

  const events = decodeGuildCommands(catalogs.get("guild")).find(command => command.name === "events");

  assert.ok(events);
  assert.equal(events.default_member_permissions, undefined);
  assert.deepEqual(events.options, [{ type: 1, name: "create" }, { type: 1, name: "browse" }]);
  assert.deepEqual(globalNames, readyCatalog.global.map(command => command.name));
  assert.equal(new Set<string>(COMMAND_DEFINITIONS.map(command => command.name)).has("dungeon"), false);
  assert.equal(new Set<string>(guildNames).has("dungeon"), false);
  assert.equal(globalNames.includes("dungeon"), false);
  assert.deepEqual(catalogs.get("guild"), COMMAND_REGISTRATION.guild);
  assert.deepEqual(writes, ["guild", "global"]);
  assert.equal((await syncFromShell(target, "test-token", fetcher)).changed, false);
  assert.equal(writes.length, 2);
});

for (const invalidScope of ["guild", "global"] as const) {
  test(`an invalid ${invalidScope} list refuses changes in both scopes`, async () => {
    let writes = 0;

    const fetcher: typeof fetch = async (url, init) => {
      if (init?.method === "PUT") writes += 1;
      const scope = String(url).includes("/guilds/") ? "guild" : "global";

      return Response.json(scope === invalidScope ? { invalid: true } : []);
    };

    await assert.rejects(syncFromShell(target, "test-token", fetcher), /Discord command list was invalid/u);
    assert.equal(writes, 0);
  });
}

test("slash-only sync preserves the Portal primary entry point and configured mode replaces its handler", async () => {
  const portal = { type: 4, name: "Launch", description: "Launch this Activity.", handler: 2 };
  const catalogs = new Map<string, unknown>([["global", [portal]], ["guild", []]]);
  const writes: string[] = [];

  const fetcher = commandCatalog(catalogs, writes);

  await runPure(syncWithMode(target, "test-token", withDiscordGlobalLimit(fetcher, createDiscordGlobalLimit()), false, "disabled"));
  const primary = decodeNamedPrimaryCommands(catalogs.get("global")).filter(command => command.type === 4);
  assert.deepEqual(primary, [{ type: 4, handler: 2, name: "Launch" }]);
  assert.equal((await runPure(syncWithMode(target, "test-token", withDiscordGlobalLimit(fetcher, createDiscordGlobalLimit()), false, "disabled"))).changed, false);
  await runPure(syncWithMode(target, "test-token", withDiscordGlobalLimit(fetcher, createDiscordGlobalLimit()), false, "configured"));
  assert.deepEqual(catalogs.get("global"), commandRegistration("configured").global);
  assert.equal((await runPure(syncWithMode(target, "test-token", withDiscordGlobalLimit(fetcher, createDiscordGlobalLimit()), false, "configured"))).changed, false);
  assert.deepEqual(writes, ["guild", "global", "global"]);
});

test("invalid or guild-scoped primary entry points block all registration writes", async () => {
  for (const [scope, entry] of [["global", { type: 4, name: "Launch", description: "Launch" }], ["guild", { type: 4, name: "Launch", description: "Launch", handler: 2 }]] as const) {
    let writes = 0;

    const fetcher: typeof fetch = async (url, init) => {
      if (init?.method === "PUT") writes++;
      const current = String(url).includes("/guilds/") ? "guild" : "global";

      return Response.json(current === scope ? [entry] : []);
    };

    await assert.rejects(syncFromShell(target, "test-token", fetcher));
    assert.equal(writes, 0);
  }
});
