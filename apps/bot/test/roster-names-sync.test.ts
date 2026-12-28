import assert from "node:assert/strict";
import { test } from "node:test";
import { INSTALL_ONE, openFixture } from "./core/addon-fixture.ts";
import { processGuildRosters } from "../src/guild-roster.ts";
import { runMemberSync } from "../src/member-sync.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run } from "./run-effect.ts";

const NOW = "2026-12-12T12:00:00.000Z";

const AT = Date.parse(NOW) / 1000 - 60;

const MEMBERS = ["m1", "m2", "m3", "m4", "m5", "officer", "standin"];

async function open() {
  const f = await openFixture();
  const env = { DB: f.d1, JOBS: { async send() {} }, DISCORD_BOT_TOKEN: "t", DISCORD_GUILD_ID: "200000000000000001" };
  const device = await f.device("officer");
  let seq = 0;

  async function scan(names: readonly string[]) {
    await f.data.storeEvents(device, INSTALL_ONE, [{ seq: ++seq, kind: "guild_roster", at: AT + seq, guild: "Tiger Team", count: names.length, names: [...names] }], NOW);
    await run(env, processGuildRosters(env, NOW));
  }

  const main = (member: string) => String(f.rows("SELECT first_name || ' ' || last_name AS name FROM characters WHERE member_id = ? AND is_main = 1", member)[0]?.["name"]);
  const members = (nick: string): typeof fetch => async () => Response.json([{ user: { id: "100000000000000001" } }, ...MEMBERS.map(id => id === "m2" ? { user: { id }, nick } : { user: { id } })]);

  const everyone = (change: Readonly<Record<string, string | null>> = {}) => f.rows("SELECT first_name, last_name FROM characters WHERE archived_at IS NULL ORDER BY id").flatMap(row => {
    const full = `${String(row["first_name"])} ${String(row["last_name"])}`.trim();
    const name = full in change ? change[full] : full;

    return name === null || name === undefined ? [] : [name];
  });

  return { f, env, scan, main, members, everyone };
}

test("an officer scan fixes names that were wrong before it, once, with the same row ids", async t => {
  const { f, scan, main, everyone } = await open();

  t.after(() => f.database.close());
  f.database.prepare("UPDATE characters SET first_name = 'birch', last_name = 'VALE' WHERE id = 2").run();
  f.database.prepare("UPDATE characters SET last_name = '' WHERE id = 3").run();
  await scan(everyone({ "birch VALE": "Birch Vale", Cedar: "Cedar Moss" }));

  assert.equal(main("m2"), "Birch Vale");
  assert.equal(main("m3"), "Cedar Moss");
  assert.equal(f.rows("SELECT id FROM guild_roster_flags WHERE member_id = 'm3' AND resolved_at IS NULL").length, 0, "a corrected name is on the same scan");
  assert.deepEqual(f.rows("SELECT id FROM characters WHERE id IN (2, 3) ORDER BY id").map(row => row["id"]), [2, 3]);
  assert.equal(f.rows("SELECT line FROM bot_log_events WHERE key LIKE 'roster-name:%'").length, 2);

  await scan(everyone());
  assert.equal(f.rows("SELECT line FROM bot_log_events WHERE key LIKE 'roster-name:%'").length, 2, "a second scan logs nothing");
});

test("a scan with first names only changes no surname", async t => {
  const { f, scan, main, everyone } = await open();

  t.after(() => f.database.close());
  await scan(everyone().map(name => name.split(" ")[0] ?? name));
  assert.equal(main("m2"), "Birch Vale");
  assert.equal(f.rows("SELECT line FROM bot_log_events WHERE key LIKE 'roster-name:%'").length, 0);
});

test("a nickname that is out of date does not rename a main that the latest scan still has", async t => {
  const { f, scan, main, members, env, everyone } = await open();

  t.after(() => f.database.close());

  await run(env.DB, runMemberSync(env, NOW, withDiscordGlobalLimit(members("Birch Moss"), createDiscordGlobalLimit())));
  assert.equal(main("m2"), "Birch Vale", "no scan");

  await scan(everyone());
  await run(env.DB, runMemberSync(env, "2026-12-12T12:05:00.000Z", withDiscordGlobalLimit(members("Birch Moss"), createDiscordGlobalLimit())));
  assert.equal(main("m2"), "Birch Vale", "Birch Vale is on the scan");

  await run(env.DB, runMemberSync(env, "2026-12-12T12:10:00.000Z", withDiscordGlobalLimit(members("Birch Vale"), createDiscordGlobalLimit())));
  assert.equal(main("m2"), "Birch Vale");

  await scan(everyone({ "Birch Vale": null }));
  await run(env.DB, runMemberSync(env, "2026-12-12T12:15:00.000Z", withDiscordGlobalLimit(members("Birch Moss"), createDiscordGlobalLimit())));
  assert.equal(main("m2"), "Birch Vale", "a missing character needs review");

  await run(env.DB, runMemberSync(env, "2026-12-13T01:00:00.000Z", withDiscordGlobalLimit(members("Zed Alpha"), createDiscordGlobalLimit())));
  assert.equal(main("m2"), "Birch Vale", "a scan expired");
});

test("a scan and a member's report together fix a surname without a class, and the nickname then agrees", async t => {
  const { f, scan, main, members, env, everyone } = await open();

  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name, class) VALUES ('m2', 'birch moss', 'Birch Moss', NULL)").run();
  await scan(everyone({ "Birch Vale": "Birch Moss" }));
  assert.equal(main("m2"), "Birch Moss");

  await run(env.DB, runMemberSync(env, "2026-12-12T12:05:00.000Z", withDiscordGlobalLimit(members("Birch Vale"), createDiscordGlobalLimit())));
  assert.equal(main("m2"), "Birch Moss");
});
