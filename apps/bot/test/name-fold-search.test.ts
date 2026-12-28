import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { fixtureId } from "../corpus/world.ts";
import { autocompleteSchema, handleAutocomplete } from "../src/autocomplete.ts";
import { discordReadTools } from "../src/agent-discord.ts";
import { guildFactsTool } from "../src/agent-guild-facts.ts";
import { run, runPure } from "./run-effect.ts";
import { resolveDiscordAdmin } from "../src/discord-admin-plan.ts";
import { plannerTools } from "../src/planner-tools.ts";
import { Stack } from "./agent-live/stack.ts";
import { fixture, MEMBER, NOW, OFFICER } from "./discord-admin-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";
import { unreadDiscord } from "./unread-discord.ts";

const decodeAutocomplete = Schema.decodeUnknownSync(autocompleteSchema);

const FRAKTUR = "𝔞𝔩𝔡𝔢𝔯 𝔰𝔱𝔬𝔫𝔢";

const SCRIPT = "𝓑𝓻𝓪𝓷𝓷𝓸𝓬𝓱 𝓥𝓮𝓲𝓵";

const FANCY_ID = "700000000000000001";

const PLAIN_ID = "700000000000000002";

const ALT_ID = "700000000000000003";

const idle = { async startBot() { return { status: "accepted" as const }; }, async pollBot() { return { status: "unanswered" as const }; }, async completeBotTool() { return { status: "accepted" as const }; }, async abortBot() { return true; } };

interface Seeder { prepare(sql: string): { run(...values: (string | number)[]): object | void } }

function seed(db: Seeder, joinedAt: string): void {
  db.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Mina', 'raider', '[]', ?)").run(ALT_ID, joinedAt);
  db.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, '𝓥𝓮𝔂𝓻𝓪', '𝓝𝓲𝓰𝓱𝓽', 'rogue', 'subtlety', 'melee', 1)").run(ALT_ID);
  db.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(FANCY_ID, FRAKTUR, joinedAt);
  db.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Brannoch Veil', 'raider', '[]', ?)").run(PLAIN_ID, joinedAt);
  db.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Stone', 'priest', 'holy', 'healer', 1)").run(FANCY_ID, "Alder");
  db.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'warrior', 'fury', 'melee', 1)").run(PLAIN_ID, "Brannoch", "Veil");
}

async function matchesFor(query: string): Promise<{ id: string; name: string; characters: string | null }[]> {
  const stack = new Stack({ service: idle, gateway: { stats: new Map() } }, 4);

  try {
    seed(stack.database, stack.now);
    const text = await runPure(effectTools(stack.env.DB, guildFactsTool({ requester: fixtureId("member.m07"), now: stack.now })).run(JSON.stringify({ topic: "members", query })));

    return Schema.decodeUnknownSync(Schema.Struct({ matches: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, characters: Schema.NullOr(Schema.String) })) }))(JSON.parse(text)).matches.map(row => ({ ...row }));
  } finally {
    stack.close();
  }
}

test("guild_facts members: a plain query finds a name in fancy letters, and a fancy query finds a plain name", async () => {
  assert.deepEqual((await matchesFor("alder stone")).map(row => row.id), [FANCY_ID]);
  assert.deepEqual((await matchesFor("ALDER")).map(row => row.id), [FANCY_ID], "the fancy member is found by one word, in any case");
  assert.deepEqual((await matchesFor(SCRIPT)).map(row => row.id), [PLAIN_ID]);
  assert.match((await matchesFor("stone"))[0]?.characters ?? "", /Alder Stone \(priest holy\)/u);
  assert.deepEqual(await matchesFor("nobody by this name"), []);
  assert.deepEqual(await matchesFor("%"), [], "a percent sign is a letter to find, not a wildcard");
});

test("guild_facts members: a character name in fancy letters is found by a plain query", async () => {
  assert.deepEqual((await matchesFor("veyra night")).map(row => row.id), [ALT_ID]);
  assert.deepEqual((await matchesFor("ａｌｄｅｒ")).map(row => row.id), [FANCY_ID], "a fullwidth query folds too");
});

test("planner find_member: a plain query finds a name in fancy letters, and a fancy query finds a plain name", async () => {
  const f = fixture();

  try {
    seed(f.database, NOW);
    const find = (effectTools(f.env, plannerTools(f.env, { transport: unreadDiscord }))).find(tool => tool.definition.function.name === "find_member");
    assert.ok(find);

    const names = async (name: string) => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String })))(JSON.parse(await runPure(find.run(JSON.stringify({ name }))))).map(row => row.name);

    assert.deepEqual(await names("alder stone"), ["Alder Stone"]);
    const aliases = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ discord: Schema.String })))(JSON.parse(await runPure(find.run(JSON.stringify({ name: FRAKTUR })))));
    assert.equal(aliases[0]?.discord, FRAKTUR);
    assert.deepEqual(await names("Brannoch"), ["Brannoch Veil"]);
    assert.deepEqual(await names(SCRIPT), ["Brannoch Veil"]);
    assert.deepEqual(await names("%"), []);
  } finally {
    f.database.close();
  }
});

test("find_discord_member: a plain query finds a Discord name in fancy letters, and a fancy query finds a plain name", async () => {
  const f = fixture();

  try {
    const members = [
      { user: { id: OFFICER, username: "Officer" }, roles: [] },
      { user: { id: FANCY_ID, username: "alder_s", global_name: null }, nick: FRAKTUR, roles: [] },
      { user: { id: PLAIN_ID, username: "brannoch" }, nick: "Brannoch Veil", roles: [] },
    ];

    const transport: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      return url.pathname.endsWith("/members") && url.searchParams.has("after") ? Response.json(members) : f.transport(input, init);
    };

    const find = (effectTools(f.env, discordReadTools(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), OFFICER))).find(tool => tool.definition.function.name === "find_discord_member");
    assert.ok(find);

    const ids = async (name: string) => Schema.decodeUnknownSync(Schema.Struct({ members: Schema.Array(Schema.Struct({ id: Schema.String })) }))(JSON.parse(await runPure(find.run(JSON.stringify({ name }))))).members.map(row => row.id);

    assert.deepEqual(await ids("alder stone"), [FANCY_ID]);
    assert.deepEqual(await ids("@Alder"), [FANCY_ID]);
    assert.deepEqual(await ids(SCRIPT), [PLAIN_ID]);
    assert.deepEqual(await ids("nobody by this name"), []);
  } finally {
    f.database.close();
  }
});

test("autocomplete: a plain query suggests a character in fancy letters, and a fancy query suggests a plain one", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Mina', 'raider', '[]', ?)").run(FANCY_ID, NOW);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, '𝔞𝔩𝔡𝔢𝔯', '𝔰𝔱𝔬𝔫𝔢', 'priest', 'holy', 'healer', 1)").run(FANCY_ID);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Brannoch', 'Veil', 'warrior', 'fury', 'melee', 0)").run(FANCY_ID);

    const choices = async (value: string) => Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ choices: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) }) }))(await (await run(d1, handleAutocomplete(decodeAutocomplete({ id: "500000000000000001", type: 4, application_id: "100000000000000001", member: { user: { id: FANCY_ID } },
        data: { name: "me", options: [{ type: 1, name: "set", options: [{ type: 3, name: "character", value, focused: true }] }] } }), NOW))).json()).data.choices.map(choice => choice.value);

    assert.deepEqual(await choices("alder sto"), ["𝔞𝔩𝔡𝔢𝔯 𝔰𝔱𝔬𝔫𝔢"]);
    assert.deepEqual(await choices("𝓑𝓻𝓪𝓷𝓷𝓸𝓬𝓱"), ["Brannoch Veil"]);
    assert.deepEqual(await choices("nobody"), []);
    assert.equal((await choices("")).length, 2);
  } finally {
    database.close();
  }
});

test("an officer request that names a member in plain letters resolves a roster name or a Discord name in fancy letters", async () => {
  const f = fixture();

  try {
    const listed = (user: { id: string; username: string }, nick: string | null) => [{ user: { id: OFFICER, username: "Officer" }, roles: [] }, { user, nick, roles: [] }];
    let members = listed({ id: MEMBER, username: "xx_unrelated" }, null);

    const transport: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      return url.pathname.endsWith("/members") && url.searchParams.has("after") ? Response.json(members) : f.transport(input, init);
    };

    const resolve = async (name: string) => JSON.stringify(await run(f.env, resolveDiscordAdmin(f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), [{ kind: "member_roles", member: name, role: "Member", mode: "give" }])));

    f.database.prepare("UPDATE members SET display_name = '𝓡𝓸𝔀𝓪𝓷' WHERE id = ?").run(MEMBER);
    assert.match(await resolve("rowan"), new RegExp(MEMBER, "u"), "a roster name in fancy letters");

    f.database.prepare("UPDATE members SET display_name = 'Rowan' WHERE id = ?").run(MEMBER);
    members = listed({ id: MEMBER, username: "xx_unrelated" }, FRAKTUR);
    assert.match(await resolve("alder stone"), new RegExp(MEMBER, "u"), "a Discord nickname in fancy letters");
    await assert.rejects(resolve("nobody by this name"), /cannot find a member/u);
  } finally {
    f.close();
  }
});
