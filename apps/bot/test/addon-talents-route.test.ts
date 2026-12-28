import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { publicRosterSchema } from "@tiger/core/public-roster";
import * as Effect from "effect/Effect";
import type { AddonJson } from "../src/stores/addon-wire.ts";
import { PublicStore } from "../src/stores/public-store.ts";
import { characterList } from "../src/domain/member-commands.ts";
import { NAMES, openFixture, UPLOAD } from "./core/addon-fixture.ts";
import { prepareAddonRequest } from "../src/addon-api.ts";
import { formatCharacters, handleMemberCommand } from "../src/member-commands.ts";
import { run, runPreparedAddon } from "./run-effect.ts";
import type { CommandInput } from "../src/command-context.ts";
import type { Env } from "../src/index.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const decodePublicRoster = Schema.decodeUnknownSync(publicRosterSchema);

const PATH = "/api/addon/talents/sync";

const NOW = Date.parse(UPLOAD) / 1000;

const HOLY = [{ name: "Holy", points: 31 }, { name: "Protection", points: 0 }, { name: "Retribution", points: 20 }];

const RET = [{ name: "Holy", points: 0 }, { name: "Protection", points: 11 }, { name: "Retribution", points: 40 }];

const results = Schema.Struct({ results: Schema.Array(looseStruct({ index: Schema.Finite, status: Schema.String, reason: Schema.optional(Schema.String) })) });

interface Scan {
  readonly class: string;
  readonly scanned_at: number;
  readonly active_group: number;
  readonly groups: { group: number; trees: { name: string; points: number }[] }[];
}

function observation(character: string, fields: Partial<Scan> = {}) {
  return { character, class: "paladin", scanned_at: NOW, active_group: 1, groups: [{ group: 1, trees: HOLY }, { group: 2, trees: RET }], ...fields };
}

async function fixture() {
  const f = await openFixture();
  const env = { DB: f.d1, JOBS: { async send() {} } };
  const installer = await f.memberInstall("m1");

  function sendText(text: string, key: string | null = installer.update_key, address = "203.0.113.7") {
    const headers = new Headers({ "content-type": "application/json", "CF-Connecting-IP": address });

    if (key !== null) headers.set("authorization", `Bearer ${key}`);

    return runPreparedAddon(env, prepareAddonRequest(new Request(`https://tigerteam.gg${PATH}`, { method: "POST", body: text, headers }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  }

  const send = (body: AddonJson, key: string | null = installer.update_key) => sendText(JSON.stringify(body), key);

  f.database.prepare("UPDATE characters SET class = 'paladin', spec = 'holy', role = 'healer' WHERE id = 1").run();

  return { f, env, installer, send, sendText };
}

test("the talent route keeps the rows of the key's member, in order, and answers each observation", async t => {
  const { f, send } = await fixture();

  t.after(() => f.database.close());
  const response = await send({ observations: [observation("Alder Stone"), observation("Birch Vale"), observation("Nobody Here"), observation("Alder", { class: "deathknight" }), observation("Alder Stone", { scanned_at: NOW + 3600 }), observation("Alder Stone")] });

  assert.equal(response?.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(results)(await response?.json()).results, [
    { index: 0, status: "applied" },
    { index: 1, status: "rejected", reason: "not_owned" },
    { index: 2, status: "rejected", reason: "unregistered" },
    { index: 3, status: "rejected", reason: "invalid_content" },
    { index: 4, status: "rejected", reason: "future_scan" },
    { index: 5, status: "duplicate" },
  ]);
  assert.deepEqual(f.database.prepare("SELECT character_id, class, scanned_at, active_group FROM character_talents").all().map(row => ({ ...row })), [{ character_id: 1, class: "paladin", scanned_at: NOW, active_group: 1 }]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0, "a talent row is not an event");
});

test("newest scan wins on the route, and the /me spec, the role and the loot data never change", async t => {
  const { f, send } = await fixture();

  t.after(() => f.database.close());
  const snapshot = () => JSON.stringify(f.database.prepare("SELECT * FROM characters ORDER BY id").all());
  const tables = ["loot", "addon_events", "addon_awards", "qm_claims"].map(table => `${table}:${f.count(`SELECT COUNT(*) AS n FROM ${table}`)}`);
  const before = snapshot();
  const run = async (fields: Partial<Scan>) => Schema.decodeUnknownSync(results)(await (await send({ observations: [observation("Alder", fields)] }))?.json()).results[0]?.status;

  assert.equal(await run({}), "applied");
  assert.equal(await run({ scanned_at: NOW + 60, active_group: 2 }), "applied");
  assert.equal(await run({ scanned_at: NOW + 30 }), "superseded", "an older scan arrives late");
  assert.equal(await run({ scanned_at: NOW + 60, active_group: 1 }), "superseded", "the same time, other content");
  assert.equal(f.database.prepare("SELECT active_group FROM character_talents WHERE character_id = 1").get()?.["active_group"], 2);
  assert.equal(snapshot(), before, "no spec, role, class or main changed");
  assert.deepEqual(["loot", "addon_events", "addon_awards", "qm_claims"].map(table => `${table}:${f.count(`SELECT COUNT(*) AS n FROM ${table}`)}`), tables);
});

test("the talent route refuses what the craft route refuses: no key, a wrong key, a grant, a bad envelope and a wrong method", async t => {
  const { f, installer, send, sendText } = await fixture();

  t.after(() => f.database.close());

  for (const key of [null, "0".repeat(64), "not-a-key", installer.grant]) assert.equal((await send({ observations: [observation("Alder")] }, key))?.status, 401);

  for (const body of [{ observations: [] }, { observations: Array.from({ length: 11 }, () => observation("Alder")) }, { observations: [observation("Alder")], extra: 1 }, []]) {
    assert.equal((await send(body))?.status, 400);
  }

  for (const text of ["not json", "{"]) assert.equal((await sendText(text))?.status, 400);

  assert.equal((await sendText(JSON.stringify({ observations: [observation("Alder")], pad: "x".repeat(262_144) })))?.status, 413);
  const get = await runPreparedAddon(f.d1, prepareAddonRequest(new Request(`https://tigerteam.gg${PATH}`, { headers: { authorization: `Bearer ${installer.update_key}` } }), { JOBS: { async send() {} } }, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(get?.status, 405);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(UPLOAD);
  assert.equal((await send({ observations: [observation("Alder")] }))?.status, 401, "a member who left has no key");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM character_talents"), 0);
});

for (const timing of ["after authentication", "after the first scan"] as const) {
  test(`the talent route stops writes when the key is revoked ${timing}`, async t => {
    const { f, env, installer, send } = await fixture();

    t.after(() => f.database.close());
    const other = await f.memberInstall("m1", "Second PC");
    const revoke = "DELETE FROM addon_update_keys WHERE member_id = 'm1' AND last_used_at IS NOT NULL";

    if (timing === "after the first scan") {
      f.database.exec(`CREATE TRIGGER revoke_after_scan AFTER INSERT ON character_talents WHEN NEW.character_id = 1 BEGIN ${revoke}; END;`);
    }

    const request = new Request(`https://tigerteam.gg${PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${installer.update_key}` },
      body: JSON.stringify({ observations: [observation(NAMES.m1), observation("Ash Grove"), observation("Unknown Name")] }),
    });

    const response = await runPreparedAddon(env, prepareAddonRequest(request, env, UPLOAD, () => {
      if (timing === "after authentication" && request.bodyUsed) f.database.exec(revoke);

      return UPLOAD;
    }, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_update_keys WHERE member_id = 'm1'"), 1);
    assert.deepEqual(f.rows("SELECT character_id FROM character_talents"), timing === "after authentication" ? [] : [{ character_id: 1 }]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_seen_characters"), 0);
    assert.equal(response?.status, 401);
    assert.deepEqual(await response?.json(), { error: "unauthorized" });
    assert.equal((await send({ observations: [observation("Ash Grove")] }, other.update_key))?.status, 200);
  });
}

test("the talent route limits a member to 30 requests in ten minutes without limiting craft sync", async t => {
  const { f, send, env, installer } = await fixture();

  t.after(() => f.database.close());

  for (let i = 0; i < 30; i += 1) assert.equal((await send({ observations: [observation("Alder")] }))?.status, 200);
  const limited = await send({ observations: [observation("Alder")] });

  assert.equal(limited?.status, 429);
  assert.match(limited?.headers.get("Retry-After") ?? "", /^\d+$/u);

  const craft = new Request("https://tigerteam.gg/api/addon/crafts/sync", {
    method: "POST", headers: { authorization: `Bearer ${installer.update_key}` }, body: JSON.stringify({ operations: [] }),
  });

  assert.equal((await runPreparedAddon(env, prepareAddonRequest(craft, env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200);
});

test("/me lists the addon specs under each character and says plainly when the active spec is not the /me spec", async t => {
  const { f, send } = await fixture();

  t.after(() => f.database.close());
  await send({ observations: [observation("Alder Stone"), observation("Ash Grove", { class: "priest", groups: [{ group: 1, trees: [{ name: "Discipline", points: 3 }, { name: "Holy", points: 41 }, { name: "Shadow", points: 7 }] }] })] });
  const text = () => run(f.d1, characterList({ member_id: "m1" })).then(list => formatCharacters(list ?? { characters: [], omittedCount: 0 }));

  assert.equal(await text(), [
    `• ${NAMES.m1} (Main) — Paladin · Holy · Healer`,
    "  ↳ Addon specs: Holy 31/0/20 (active) · Retribution 0/11/40",
    "• Ash Grove — Priest · Holy · Healer",
    "  ↳ Addon specs: Holy 3/41/7 (active)",
  ].join("\n"));

  await send({ observations: [observation("Alder Stone", { scanned_at: NOW + 60, active_group: 2 })] });
  const swapped = (await text()).split("\n")[1];

  assert.equal(swapped, "  ↳ Addon specs: Retribution 0/11/40 (active) · Holy 31/0/20 Differs from your /me spec (Holy): the active spec is Retribution. Loot still uses your /me spec.");
  assert.equal(f.database.prepare("SELECT spec, role FROM characters WHERE id = 1").get()?.["spec"], "holy");
  assert.equal((await run(f.d1, characterList({ member_id: "m2" })))?.characters.every(character => character.addonSpecs === undefined), true, "a character that the addon never read has no line");
});

test("the public roster gives the mains' specs and points, and nothing else of the scan", async t => {
  const { f, send } = await fixture();

  t.after(() => f.database.close());
  await send({ observations: [observation("Alder Stone"), observation("Ash Grove", { class: "priest" })] });
  const roster = decodePublicRoster(JSON.parse(JSON.stringify(await run(f.d1, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "m1" }))))));
  const alder = roster.characters.find(character => character.first_name === "Alder");

  assert.deepEqual(alder?.talents, [{ spec: "holy", points: [31, 0, 20], active: true }, { spec: "retribution", points: [0, 11, 40], active: false }]);
  assert.equal(roster.characters.find(character => character.first_name === "Birch")?.talents, undefined, "a main that the addon never read has no talents");
  assert.equal(roster.characters.some(character => character.first_name === "Ash"), false, "alts stay off the public roster");
  assert.doesNotMatch(JSON.stringify(roster), /scanned_at|received_at|character_id|Protection/u);
});

test("/me character replies stay under 2,000 characters with ten dual-spec characters whose active spec differs from /me", async t => {
  const { f, send } = await fixture();

  t.after(() => f.database.close());
  const names = ["Alder Stone", "Ash Grove", ...["a", "b", "c", "d", "e", "f", "g", "h"].map(letter => `Paladinfirst Lastnameabc${letter}`)];

  for (const name of names.slice(2)) {
    const [first = "", last = ""] = name.split(" ");

    f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('m1', ?, ?, 'paladin', 'holy', 'healer', 0)").run(first, last);
  }

  f.database.prepare("UPDATE characters SET class = 'paladin' WHERE member_id = 'm1'").run();
  await send({ observations: names.map(name => observation(name, { active_group: 2 })) });

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...PROD_VARS, ...MEMBER_ROLE_SETTINGS, DB: f.d1, PUBLIC_SITE_ORIGIN: "https://talents.test", ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "test", DISCORD_CLIENT_SECRET: "test", DISCORD_BOT_TOKEN: "test",
    FORM_SECRET: "synthetic-talent-form-secret-at-least-32-characters", DISCORD_MENTION_HOOK_SECRET: "test",
    FILES: { async get() { return null; } }, JOBS: { async send() {} }, JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("No model call in this test"); } },
  };

  const reply = async (path: readonly string[], values: Record<string, string>) => {
    const input: CommandInput = { id: `i-${path.join("-")}`, actorId: "m1", token: "t", channelId: null, name: "character", path, values: new Map(Object.entries(values)), users: {} };
    const response = await run(env, handleMemberCommand(input, { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), now: "2026-12-01T00:00:00.000Z" }));
    const body = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response?.json());

    return body.data.content;
  };

  const full = formatCharacters((await run(f.d1, characterList({ member_id: "m1" }))) ?? { characters: [], omittedCount: 0 });

  assert.ok(full.length > 2_000, "the full list with the addon lines is too long, so the cap is under test");

  for (const [path, values] of [
    [["character", "set"], { name: "Paladinfirst Lastnameabca", class: "paladin", spec: "retribution" }],
    [["character", "main"], { character: "Paladinfirst Lastnameabcb" }],
    [["character", "remove"], { character: "Paladinfirst Lastnameabch" }],
  ] as const) {
    const content = await reply(path, values);

    assert.ok(content.length <= 2_000, `${path.join(" ")} reply has ${content.length} characters`);
    assert.doesNotMatch(content, /didn't get an answer/u, `${path.join(" ")} did not fail after the write`);
    assert.match(content, /Paladinfirst Lastnameabca/u);
  }

  assert.equal(f.count("SELECT COUNT(*) AS n FROM characters WHERE member_id = 'm1' AND is_main = 1 AND first_name = 'Paladinfirst' AND last_name = 'Lastnameabcb'"), 1, "the write stayed");
});
