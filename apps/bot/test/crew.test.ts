import assert from "node:assert/strict";
import { test } from "node:test";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { assignCrew, crewCommand, crewMessage, crewRoles } from "../src/crew.ts";
import type { CommandInput } from "../src/command-context.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run } from "./run-effect.ts";

const NOW = "2026-12-06T12:00:00.000Z";

const OFFICER = "400000000000000001";

const MEMBER = "400000000000000002";

const ROLES = { onyx: "830000000000000001", amber: "830000000000000002" };

function setup(roles: string | null = JSON.stringify(ROLES)) {
  const opened = openMigratedDatabase();
  const insert = opened.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, ?, ?)");

  insert.run(OFFICER, "Offi", "officer", NOW);
  insert.run(MEMBER, "Rae", "raider", NOW);
  insert.run("400000000000000003", "Pal", "raider", NOW);
  const env = { DB: opened.d1, DISCORD_GUILD_ID: "700000000000000001", DISCORD_BOT_TOKEN: "test-token", DISCORD_CREW_ROLE_IDS: roles ?? undefined };
  const calls: string[] = [];
  let failing = false;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname.split("/").at(-1)}`);

    return new Response(null, { status: failing ? 500 : 204 });
  };

  return { ...opened, env, calls, transport, fail() { failing = true; } };
}

const crewOf = (database: ReturnType<typeof setup>["database"], id = MEMBER) => database.prepare("SELECT crew FROM members WHERE id = ?").get(id)?.["crew"];

test("the crew role map is off when unset, on when both roles are set, and invalid otherwise", () => {
  assert.deepEqual(crewRoles({}), { kind: "off" });
  assert.deepEqual(crewRoles({ DISCORD_CREW_ROLE_IDS: JSON.stringify(ROLES) }), { kind: "on", roles: ROLES });

  for (const bad of ["{", "[]", JSON.stringify({ onyx: ROLES.onyx }), JSON.stringify({ onyx: "1", amber: "2" }), JSON.stringify({ onyx: ROLES.onyx, amber: ROLES.onyx }), JSON.stringify({ ...ROLES, teal: ROLES.onyx })]) {
    assert.deepEqual(crewRoles({ DISCORD_CREW_ROLE_IDS: bad }), { kind: "invalid" }, bad);
  }
});

test("an officer puts a member in a crew: the record changes, the crew role is added, the other is taken back, and #bot-log has a line", async () => {
  const { database, env, calls, transport } = setup();
  const result = await run(env, assignCrew(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { actorId: OFFICER, memberId: MEMBER, crew: "amber", key: "k1", now: NOW }));

  assert.deepEqual(result, { kind: "set", name: "Rae", roles: "updated" });
  assert.equal(crewOf(database), "amber");
  assert.deepEqual(calls.sort(), [`DELETE ${ROLES.onyx}`, `PUT ${ROLES.amber}`].sort());
  assert.match(String(database.prepare("SELECT line FROM bot_log_events WHERE key = 'crew:k1'").get()?.["line"]), /Offi put Rae in the Amber crew\. Discord roles updated\./u);
  database.close();
});

test("no crew takes both roles back", async () => {
  const { database, env, calls, transport } = setup();

  await run(env, assignCrew(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { actorId: OFFICER, memberId: MEMBER, crew: "onyx", key: "k1", now: NOW }));
  calls.length = 0;
  assert.equal((await run(env, assignCrew(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { actorId: OFFICER, memberId: MEMBER, crew: null, key: "k2", now: NOW }))).kind, "set");
  assert.equal(crewOf(database), null);
  assert.deepEqual(calls.sort(), [`DELETE ${ROLES.onyx}`, `DELETE ${ROLES.amber}`].sort());
  database.close();
});

test("a member who is not an officer, or who left or never joined, is refused and nothing is written", async () => {
  const { database, env, calls, transport } = setup();

  assert.deepEqual(await run(env, assignCrew(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { actorId: MEMBER, memberId: "400000000000000003", crew: "onyx", key: "k1", now: NOW })), { kind: "refused", reason: "not_officer" });
  assert.deepEqual(await run(env, assignCrew(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { actorId: OFFICER, memberId: "400000000000000099", crew: "onyx", key: "k2", now: NOW })), { kind: "refused", reason: "unknown_member" });
  assert.equal(crewOf(database, "400000000000000003"), null);
  assert.deepEqual(calls, []);
  database.close();
});

test("with no role map the record is saved and the result says Discord was not changed; a Discord failure keeps the record", async () => {
  const off = setup(null);

  assert.deepEqual(await run(off.env, assignCrew(off.env, withDiscordGlobalLimit(off.transport, createDiscordGlobalLimit()), { actorId: OFFICER, memberId: MEMBER, crew: "onyx", key: "k1", now: NOW })), { kind: "set", name: "Rae", roles: "not_set" });
  assert.equal(crewOf(off.database), "onyx");
  assert.deepEqual(off.calls, []);
  off.database.close();

  const failing = setup();
  failing.fail();
  assert.deepEqual(await run(failing.env, assignCrew(failing.env, withDiscordGlobalLimit(failing.transport, createDiscordGlobalLimit()), { actorId: OFFICER, memberId: MEMBER, crew: "amber", key: "k1", now: NOW })), { kind: "set", name: "Rae", roles: "failed" });
  assert.equal(crewOf(failing.database), "amber", "the guild record is the truth; the role check fixes Discord later");
  failing.database.close();
});

function input(values: Record<string, string>): CommandInput {
  return { id: "1", actorId: OFFICER, token: "t", channelId: null, name: "crew", path: ["crew"], values: new Map(Object.entries(values)), users: {} };
}

async function words(response: Response): Promise<string> {
  const body: { data?: { content?: string } } = await response.json();

  return body.data?.content ?? "";
}

test("/officer members crew answers in plain words for a set, a refusal and a missing option", async () => {
  const { database, env, transport } = setup();

  assert.match(await words(await run(env, crewCommand(input({ member: MEMBER, crew: "onyx" }), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())))), /^Rae is now in the Onyx crew\. Discord roles updated\.$/u);
  assert.match(await words(await run(env, crewCommand(input({ member: MEMBER, crew: "none" }), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())))), /^Rae is now in no crew\./u);
  assert.match(await words(await run(env, crewCommand(input({ member: "400000000000000099", crew: "onyx" }), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())))), /not on the active roster/u);
  assert.match(await words(await run(env, crewCommand(input({ member: MEMBER, crew: "teal" }), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())))), /Pick a member and a crew/u);
  assert.match(await words(await run(env, crewCommand({ ...input({ member: MEMBER, crew: "onyx" }), actorId: MEMBER }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())))), /Only an officer or the GM/u);
  database.close();
});

test("a map that does not parse is reported as invalid, not as unset, and nothing is sent to Discord", async () => {
  for (const bad of ["{", "[]", JSON.stringify({ onyx: ROLES.onyx }), JSON.stringify({ onyx: ROLES.onyx, amber: ROLES.onyx }), JSON.stringify({ ...ROLES, teal: ROLES.onyx })]) {
    const { database, env, calls, transport } = setup(bad);
    const warnings: string[] = [];
    const warn = console.warn;

    console.warn = (message: string) => { warnings.push(message); };

    try {
      const result = await run(env, assignCrew(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { actorId: OFFICER, memberId: MEMBER, crew: "onyx", key: "k1", now: NOW }));

      assert.deepEqual(result, { kind: "set", name: "Rae", roles: "invalid" }, bad);
      assert.match(crewMessage(result, "onyx"), /DISCORD_CREW_ROLE_IDS is not valid/u);
      assert.doesNotMatch(crewMessage(result, "onyx"), /is not set/u);
      assert.equal(crewOf(database), "onyx", "the guild record is saved");
      assert.deepEqual(calls, []);
      assert.ok(warnings.some(line => line.includes('"crew_role_map"')), "the bad map is logged");
      assert.ok(!warnings.some(line => line.includes(bad) && bad.length > 2), "the map itself is not logged");
    } finally {
      console.warn = warn;
      database.close();
    }
  }
});

test("an empty map is the same as an unset one", async () => {
  assert.deepEqual(crewRoles({ DISCORD_CREW_ROLE_IDS: "" }), { kind: "off" });
  const { database, env, transport } = setup("");

  assert.deepEqual(await run(env, assignCrew(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { actorId: OFFICER, memberId: MEMBER, crew: "amber", key: "k1", now: NOW })), { kind: "set", name: "Rae", roles: "not_set" });
  database.close();
});
