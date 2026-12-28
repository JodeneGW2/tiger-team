import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import type { RawEvent } from "../src/domain/addon-sync.ts";
import type { AddonJson } from "../src/stores/addon-wire.ts";
import { MemberKeyStore } from "../src/stores/member-key-store.ts";
import { INSTALL_ONE, OFFICERS, openFixture } from "./core/addon-fixture.ts";
import { prepareAddonRequest, runAddonSettlementMaintenance } from "../src/addon-api.ts";
import { processGuildRosters } from "../src/guild-roster.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runPreparedAddon } from "./run-effect.ts";

const NOW = "2026-12-12T12:00:00.000Z";

const NOW_SECONDS = Date.parse(NOW) / 1000;

const EVERYONE = ["Alder", "Ash", "Birch", "Cedar", "Dusk", "Elm", "Oak", "Stand"];

const without = (...names: readonly string[]) => EVERYONE.filter(name => !names.includes(name));

const decodeJobPayload = Schema.decodeUnknownSync(Schema.Struct({ channel_id: Schema.String, message: Schema.Struct({ content: Schema.String, allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }) }) }));

const decodeTokenReply = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }));

const decodeStoredRoster = Schema.decodeUnknownSync(Schema.Struct({ names: Schema.Array(Schema.String), levels: Schema.optional(Schema.Unknown) }));

async function fixture(options: { readonly channel?: boolean } = {}) {
  const f = await openFixture();
  const sent: string[] = [];
  const jobs = { async send(job: { readonly id: string }) { sent.push(job.id); } };
  const env = options.channel === false ? { DB: f.d1, JOBS: jobs } : { DB: f.d1, JOBS: jobs, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS };
  const device = await f.device("officer");
  let seq = 0;

  async function scan(names: readonly string[], fields: { readonly ago?: number; readonly guild?: string; readonly count?: number; readonly levels?: AddonJson } = {}) {
    const at = NOW_SECONDS - (fields.ago ?? 60);
    const base = { seq: ++seq, kind: "guild_roster", at, guild: fields.guild ?? "Tiger Team", count: fields.count ?? names.length, names: [...names] };
    const event: RawEvent = fields.levels === undefined ? base : { ...base, levels: fields.levels };

    await f.data.storeEvents(device, INSTALL_ONE, [event], NOW);
    await run(env, processGuildRosters(env, NOW));

    return `${INSTALL_ONE}:${seq}`;
  }

  const outcomes = () => f.rows("SELECT outcome FROM guild_roster_events ORDER BY decided_at, event_id").map(row => String(row["outcome"]));
  const open = () => f.rows("SELECT m.display_name AS member FROM guild_roster_flags g JOIN members m ON m.id = g.member_id WHERE g.resolved_at IS NULL ORDER BY m.id").map(row => String(row["member"]));
  const posts = () => f.rows("SELECT job_key, payload FROM jobs WHERE job_key LIKE 'guild-roster:%' ORDER BY job_key").map(row => ({ key: String(row["job_key"]), ...decodeJobPayload(JSON.parse(String(row["payload"]))) }));
  const people = () => JSON.stringify([f.rows("SELECT id, rank, left_at FROM members ORDER BY id"), f.rows("SELECT id, member_id, archived_at, is_main FROM characters ORDER BY id")]);

  return { f, env, sent, scan, outcomes, open, posts, people };
}

test("a member who left the guild but stays in Discord is flagged once, privately, and nothing else changes", async () => {
  const { f, sent, scan, outcomes, open, posts, people } = await fixture();
  const before = people();
  const first = await scan(without("Birch"));

  assert.deepEqual(outcomes(), ["applied"]);
  assert.deepEqual(open(), ["m2"]);
  assert.equal(posts().length, 1);
  assert.equal(posts()[0]?.key, `guild-roster:open:${first}:1`);
  assert.equal(posts()[0]?.channel_id, OFFICERS, "only the officers channel");
  assert.deepEqual(posts()[0]?.message.allowed_mentions, { parse: [] });
  assert.match(posts()[0]?.message.content ?? "", /m2 \(Birch\)/u);
  assert.match(posts()[0]?.message.content ?? "", /Show Offline Members/u);
  assert.match(posts()[0]?.message.content ?? "", /I changed nothing/u);
  assert.deepEqual(sent, [`guild-roster:open:${first}:1`]);
  assert.equal(people(), before, "no rank, archive, character or membership change");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_roster_flags"), 1);

  await scan(without("Birch"), { ago: 30 });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_roster_flags"), 1, "the same mismatch is not flagged again");
  assert.equal(posts().length, 1, "and not announced again");
  assert.deepEqual(outcomes(), ["applied", "applied"]);
});

test("a repeated, older or equal scan changes nothing", async () => {
  const { scan, outcomes, open, posts } = await fixture();

  await scan(EVERYONE, { ago: 100 });
  await scan(without("Birch"), { ago: 100 });
  await scan(without("Birch"), { ago: 500 });
  assert.deepEqual(outcomes(), ["applied", "older", "older"]);
  assert.deepEqual(open(), []);
  assert.equal(posts().length, 0);
});

test("a member with an alt on the roster is not flagged when the main left", async () => {
  const { scan, open, posts } = await fixture();

  await scan([...without("Alder", "Ash"), "Ash Grove"]);
  assert.deepEqual(open(), []);
  assert.equal(posts().length, 0);

  await scan(without("Alder", "Ash"), { ago: 30 });
  assert.deepEqual(open(), ["m1"]);
  assert.match(posts()[0]?.message.content ?? "", /m1 \(Alder, Ash\)/u);
});

test("a later scan with the member resolves the flag, tells the officers once, and a new mismatch opens a new flag", async () => {
  const { f, scan, open, posts } = await fixture();

  await scan(without("Birch"), { ago: 300 });
  const back = await scan(EVERYONE, { ago: 200 });

  assert.deepEqual(open(), []);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_roster_flags WHERE resolved_by = 'seen'"), 1);
  assert.deepEqual(posts().map(post => post.key.split(":")[1]), ["clear", "open"]);
  assert.equal(posts().find(post => post.key === `guild-roster:clear:${back}:1`)?.message.content, "Back on the guild roster, so the check is closed:\n• m2 (Birch)");

  await scan(EVERYONE, { ago: 100 });
  assert.equal(posts().length, 2, "a repeat of the good scan says nothing");

  await scan(without("Birch"), { ago: 10 });
  assert.deepEqual(open(), ["m2"]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_roster_flags"), 2, "a later leave is a new flag");
  assert.equal(posts().length, 3);
});

test("a flag that was never announced closes without a second notice", async () => {
  const { scan, open, posts } = await fixture({ channel: false });

  await scan(without("Birch"), { ago: 300 });
  assert.deepEqual(open(), ["m2"]);
  assert.equal(posts().length, 0, "no officers channel: nothing is posted anywhere");
  await scan(EVERYONE, { ago: 100 });
  assert.deepEqual(open(), []);
  assert.equal(posts().length, 0);
});

test("a flag waits for the officers channel and is announced when it exists", async () => {
  const { env, scan, posts } = await fixture({ channel: false });

  await scan(without("Birch"));
  assert.equal(posts().length, 0);

  const channelEnv = { ...env, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS };

  await run(channelEnv, processGuildRosters(channelEnv, NOW));
  assert.equal(posts().length, 1);
  await run(channelEnv, processGuildRosters(channelEnv, NOW));
  assert.equal(posts().length, 1);
});

test("linked recruits are checked while archived characters and departed or unlinked members are ignored", async () => {
  const { f, scan, open } = await fixture();

  f.database.prepare("UPDATE characters SET archived_at = ? WHERE first_name = 'Cedar'").run(NOW);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm4'").run(NOW);
  f.database.prepare("UPDATE members SET joined_at = ? WHERE id = 'm5'").run("2026-12-10T00:00:00.000Z");

  await scan([...without("Cedar", "Dusk", "Elm"), "Stranger"]);
  assert.deepEqual(open(), ["m5"]);
});

test("a member who leaves Discord while flagged closes the flag without a notice", async () => {
  const { f, scan, open, posts } = await fixture();

  await scan(without("Birch"), { ago: 300 });
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm2'").run(NOW);
  await scan(without("Birch"), { ago: 100 });
  assert.deepEqual(open(), []);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_roster_flags WHERE resolved_by = 'gone'"), 1);
  assert.equal(posts().length, 1);
});

test("an incomplete, stale, future, empty or wrong-guild scan opens and closes nothing", async () => {
  const { f, scan, outcomes, open, posts } = await fixture();

  await scan(without("Birch"), { ago: 600 });
  assert.deepEqual(open(), ["m2"]);

  await scan(["Oak", "Stand"], { ago: 500 });
  await scan(EVERYONE, { ago: 13 * 3600 });
  await scan(EVERYONE, { ago: -3600 });
  await scan(EVERYONE, { guild: "Other Guild", ago: 400 });
  assert.deepEqual(outcomes(), ["applied", "incomplete", "stale", "stale", "wrong_guild"]);
  assert.deepEqual(open(), ["m2"], "the flag stays until a good scan sees the member");
  assert.equal(posts().length, 1);

  await scan([], { ago: 300 });
  await scan(["Birch", "Bad Name!"], { ago: 300 });
  await scan(EVERYONE, { ago: 300, count: 3 });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE kind = 'guild_roster' AND valid = 0"), 3, "bad events are kept as evidence and decide nothing");
  assert.deepEqual(open(), ["m2"]);
});

test("a device whose member lost the officer rank stores and decides nothing", async () => {
  const { f, env, scan, outcomes, open, posts } = await fixture();
  const device = await f.device("standin");
  const event: RawEvent = { seq: 1, kind: "guild_roster", at: NOW_SECONDS - 60, guild: "Tiger Team", count: 6, names: without("Birch", "Ash") };

  await f.data.storeEvents(device, "install-standin-0123456789", [event], NOW);
  f.database.prepare("UPDATE members SET rank = 'raider' WHERE id = 'standin'").run();
  await run(env, processGuildRosters(env, NOW));
  assert.deepEqual(outcomes(), ["not_allowed"], "the rank is checked again when the scan is decided");

  await scan(without("Birch"));
  f.database.prepare("UPDATE members SET rank = 'raider' WHERE id = 'officer'").run();
  await scan(without("Cedar"), { ago: 10 });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE kind = 'guild_roster'"), 2, "the second upload was refused at the door");
  assert.deepEqual(open(), ["m2"]);
  assert.equal(posts().length, 1);
});

test("a scan from a raider is not stored: the device cannot be linked", async () => {
  const { f } = await fixture();

  await assert.rejects(f.device("m1"), /No link code/u);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_roster_flags"), 0);
});

test("a long list of members names every mismatch across private messages", async () => {
  const { f, scan, posts } = await fixture();
  const extra = Array.from({ length: 40 }, (_, n) => `Ex${String.fromCharCode(97 + Math.floor(n / 26))}${String.fromCharCode(97 + n % 26)}`);

  extra.forEach((name, n) => {
    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', '2026-01-01T00:00:00Z')").run(`x${n}`, `Extra ${n}`);
    f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'Test', 'warrior', 'arms', 'melee', 1)").run(100 + n, `x${n}`, name);
  });

  await scan([...EVERYONE, ...extra], { ago: 60 });
  assert.equal(posts().length, 0);
  await scan([...EVERYONE, ...extra.slice(0, 23)], { ago: 30 });

  const messages = posts().map(post => post.message.content);

  assert.equal(messages.length, 2);
  assert.equal(messages.join("\n").split("\n").filter(line => line.startsWith("•")).length, 17);
  assert.ok(messages.every(message => message.length < 2000));
});

test("the sync route stores the scan, flags the member and posts one private notice; a bad token is refused", async () => {
  const { f, env, sent, open, posts } = await fixture();
  const issued = await f.data.issueLinkCode("officer", NOW);

  assert.equal(issued.outcome, "ok");
  const linked = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/link", { method: "POST", body: JSON.stringify({ code: issued.code, install_name: "Test PC" }), headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7" } }), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const token = decodeTokenReply(await linked?.json()).token;
  const names = without("Birch");

  const send = (bearer: string, seq: number) => runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/sync", {
    method: "POST",
    body: JSON.stringify({ install_id: "install-route-0123456789", events: [{ seq, kind: "guild_roster", at: NOW_SECONDS - 30, guild: "Tiger Team", count: names.length, names }] }),
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}`, "CF-Connecting-IP": "203.0.113.7" },
  }), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal((await send("0".repeat(64), 1))?.status, 401);
  assert.equal((await send(token, 1))?.status, 200);
  assert.equal((await send(token, 1))?.status, 200, "a resend is ignored");
  assert.deepEqual(open(), ["m2"]);
  assert.equal(posts().length, 1);
  assert.equal(sent.length, 1);
});

test("maintenance retries a stored scan with no new upload and skips a newer partial scan", async () => {
  const { f, env, open, outcomes, posts } = await fixture();
  const device = await f.device("standin");

  const events: RawEvent[] = [without("Birch"), ["Oak"]].map((names, index) => ({
    seq: index + 1, at: NOW_SECONDS - 90 + index, kind: "guild_roster", guild: "Tiger Team", count: names.length, names,
  }));

  await f.data.storeEvents(device, "install-standin-0123456789", events, NOW);
  await run(env, runAddonSettlementMaintenance(env, NOW));
  assert.deepEqual(outcomes(), ["applied", "incomplete"]);
  assert.deepEqual(open(), ["m2"]);
  await run(env, runAddonSettlementMaintenance(env, NOW));
  assert.equal(posts().length, 1);
});

test("an applied scan records its decision with the flags before a second worker can mark it older", async () => {
  const { f, outcomes, open } = await fixture();
  const device = await f.device("standin");
  const names = without("Birch");
  const event: RawEvent = { seq: 1, kind: "guild_roster", at: NOW_SECONDS - 60, guild: "Tiger Team", count: names.length, names };

  await f.data.storeEvents(device, "install-standin-0123456789", [event], NOW);
  const [scan] = await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.listPendingGuildRosters(NOW, 1)));

  assert.ok(scan);
  assert.deepEqual(await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.applyGuildRoster({ ...scan, now: NOW }))), { outcome: "applied", opened: 1, resolved: 0 });
  assert.deepEqual(outcomes(), ["applied"]);
  const retry = await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.applyGuildRoster({ ...scan, now: NOW })));

  assert.equal(retry.outcome, "older");
  await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.recordGuildRosterOutcome(scan.eventId, retry.outcome, NOW)));
  assert.deepEqual(outcomes(), ["applied"]);
  assert.deepEqual(open(), ["m2"]);
});

const LEVELS = [60, 58, 0, 12, 1, 60, 59, 40];

const CHARACTER_ID = { Alder: 1, Birch: 2, Cedar: 3, Dusk: 4, Elm: 5, Ash: 9, Oak: 20, Stand: 21 } as const;

const levelRows = (levels: ReadonlyMap<number, { readonly level: number; readonly observedAt: string }>) => [...levels].sort(([a], [b]) => a - b).map(([id, row]) => [id, row.level]);

test("the latest accepted scan gives a level and its UTC scan time for each active character, and Birch with no level gets none", async () => {
  const { f, scan, outcomes, open, people } = await fixture();
  const before = people();
  const characterLevels = () => f.rows("SELECT id, level FROM characters ORDER BY id");
  const levelsBefore = characterLevels();

  assert.equal((await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()))).size, 0, "no scan, no level");
  await scan(EVERYONE, { ago: 60, levels: LEVELS });
  const levels = await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()));

  assert.deepEqual(outcomes(), ["applied"]);
  assert.deepEqual(open(), []);
  assert.deepEqual(levelRows(levels), [[1, 60], [3, 12], [4, 1], [5, 60], [9, 58], [20, 59], [21, 40]]);
  assert.equal(levels.get(CHARACTER_ID.Alder)?.observedAt, new Date((NOW_SECONDS - 60) * 1000).toISOString());
  assert.equal(levels.has(CHARACTER_ID.Birch), false);
  assert.equal(people(), before, "no rank, archive, character or membership change");
  assert.deepEqual(characterLevels(), levelsBefore, "the roster level is not written to a character");
});

test("an old-format scan with names alone gives no level and the name review still runs", async () => {
  const { scan, outcomes, open, f } = await fixture();

  await scan(without("Birch"));
  assert.deepEqual(outcomes(), ["applied"]);
  assert.deepEqual(open(), ["m2"]);
  assert.equal((await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()))).size, 0);
});

test("missing, malformed or misaligned levels are dropped and never disturb the name review", async () => {
  const bad: readonly AddonJson[] = [[60, 58], [...LEVELS, 1], [...LEVELS.slice(1), 61], [...LEVELS.slice(1), -1], [...LEVELS.slice(1), 12.5], [...LEVELS.slice(1), "60"], [...LEVELS.slice(1), null], "60,58", { 1: 60 }, 60];

  for (const levels of bad) {
    const { f, scan, outcomes, open } = await fixture();
    const id = await scan(without("Birch"), { levels });
    const stored = decodeStoredRoster(JSON.parse(String(f.rows("SELECT payload FROM addon_events WHERE event_id = ?", id)[0]?.["payload"])));

    assert.deepEqual(outcomes(), ["applied"], JSON.stringify(levels));
    assert.deepEqual(open(), ["m2"], JSON.stringify(levels));
    assert.equal(stored.names.length, 7);
    assert.equal(stored.levels, undefined, "a bad array is not kept");
    assert.equal((await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()))).size, 0, JSON.stringify(levels));
  }
});

test("only the latest accepted scan counts: a newer rejected scan and an older scan change nothing", async () => {
  const { f, scan, outcomes } = await fixture();

  await scan(EVERYONE, { ago: 100, levels: LEVELS });
  await scan(["Oak"], { ago: 50, levels: [1] });
  await scan(EVERYONE, { ago: 20, levels: LEVELS.map(() => 5), guild: "Other Guild" });
  await scan(EVERYONE, { ago: 20 + 13 * 3600, levels: LEVELS.map(() => 6) });
  await scan(EVERYONE, { ago: 400, levels: LEVELS.map(() => 7) });
  assert.deepEqual(outcomes().sort(), ["applied", "incomplete", "older", "stale", "wrong_guild"]);
  assert.equal((await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()))).get(CHARACTER_ID.Alder)?.level, 60);
  await scan(EVERYONE, { ago: 10, levels: LEVELS.map(() => 8) });
  const latest = await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()));

  assert.equal(latest.get(CHARACTER_ID.Alder)?.level, 8);
  assert.equal(latest.get(CHARACTER_ID.Alder)?.observedAt, new Date((NOW_SECONDS - 10) * 1000).toISOString());
});

test("a scan that is stored but not accepted, or whose event is invalid, gives no level", async () => {
  const { f, scan } = await fixture();
  const id = await scan(EVERYONE, { levels: LEVELS });

  f.database.prepare("UPDATE addon_events SET valid = 0 WHERE event_id = ?").run(id);
  assert.equal((await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()))).size, 0);
  f.database.prepare("UPDATE addon_events SET valid = 1, payload = 'not json' WHERE event_id = ?").run(id);
  assert.equal((await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()))).size, 0);
  f.database.prepare("DELETE FROM guild_roster_scan").run();
  f.database.prepare("UPDATE addon_events SET payload = ? WHERE event_id = ?").run(JSON.stringify({ kind: "guild_roster", guild: "Tiger Team", count: 1, names: ["Alder"], levels: [60] }), id);
  assert.equal((await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()))).size, 0, "a payload with no scan row is not an accepted scan");
});

test("a roster name that folds to the same name twice, or two characters with one name, get no level", async () => {
  const twice = await fixture();

  await twice.scan(["Alder", "\u00c1lder", "Ash", "Birch", "Cedar", "Dusk", "Elm", "Oak", "Stand"], { levels: [60, 59, 58, 57, 56, 55, 54, 53, 52] });
  assert.deepEqual(levelRows(await run(twice.f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()))), [[2, 57], [3, 56], [4, 55], [5, 54], [9, 58], [20, 53], [21, 52]]);

  const shared = await fixture();

  shared.f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (30, 'm3', 'Alder', 'Two', 'mage', 'frost', 'ranged', 0)").run();
  await shared.scan(EVERYONE, { levels: LEVELS });
  const levels = await run(shared.f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()));

  assert.equal(levels.has(1) || levels.has(30), false, "two active characters called Alder");
  assert.equal(levels.get(CHARACTER_ID.Cedar)?.level, 12);

  const both = await fixture();

  await both.scan([...EVERYONE, "Ash Grove"], { levels: [...LEVELS, 33] });
  const matched = await run(both.f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()));

  assert.equal(matched.has(CHARACTER_ID.Ash), false, "the first name and the full name both match");
  assert.equal(matched.get(CHARACTER_ID.Alder)?.level, 60);
});

test("archived characters and members who left Discord get no level", async () => {
  const { f, scan } = await fixture();

  f.database.prepare("UPDATE characters SET archived_at = '2026-12-01T00:00:00Z' WHERE id = 2").run();
  f.database.prepare("UPDATE members SET left_at = '2026-12-01T00:00:00Z' WHERE id = 'm3'").run();
  await scan(EVERYONE, { levels: LEVELS.map(level => level || 9) });
  const levels = await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()));

  assert.equal(levels.has(CHARACTER_ID.Birch), false);
  assert.equal(levels.has(CHARACTER_ID.Cedar), false);
  assert.equal(levels.get(CHARACTER_ID.Alder)?.level, 60);
});

test("a device revoked after discovery cannot apply a scan or supply levels", async () => {
  const { f, scan } = await fixture();
  await scan(EVERYONE, { levels: LEVELS });
  const device = await f.device("standin");
  await f.data.storeEvents(device, "install-standin-0123456789", [{ seq: 1, kind: "guild_roster", at: NOW_SECONDS - 10, guild: "Tiger Team", count: EVERYONE.length, names: EVERYONE }], NOW);
  const [pending] = await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.listPendingGuildRosters(NOW, 1)));
  assert.ok(pending);
  f.database.prepare("UPDATE addon_devices SET revoked_at = ?").run(NOW);
  assert.equal((await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()))).size, 0);
  assert.equal((await run(f.d1, Effect.flatMap(MemberKeyStore, store => store.applyGuildRoster({ ...pending, now: NOW })))).outcome, "not_allowed");
});

test("a failed name check defers officer notices and retries the same scan", async () => {
  const { f, env, posts, open, scan } = await fixture();
  f.database.prepare("UPDATE characters SET last_name = '' WHERE id = 3").run();
  f.database.exec("ALTER TABLE addon_seen_characters RENAME TO paused_reports");
  await scan([...without("Cedar", "Birch"), "Cedar Moss"]);
  assert.equal(posts().length, 0);
  f.database.exec("ALTER TABLE paused_reports RENAME TO addon_seen_characters");
  await run(env, processGuildRosters(env, NOW));
  assert.deepEqual(open(), ["m2"]);
  assert.equal(posts().length, 1);
  assert.doesNotMatch(posts()[0]?.message.content ?? "", /Cedar/u);
});
