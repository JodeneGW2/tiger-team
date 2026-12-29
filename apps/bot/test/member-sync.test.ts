import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { PublicStore } from "../src/stores/public-store.ts";
import { GuildSyncStore } from "../src/stores/guild-sync-store.ts";
import { setRank } from "../src/domain/members.ts";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { decodeEventInput, roleOptions, type EventChange, type GuildEvent } from "../src/events-domain.ts";
import type { EventNamespace } from "../src/events-object.ts";
import { syncRaidRecord } from "../src/events-raid-record.ts";
import { run, type WithDb } from "./run-effect.ts";
import { EventStore } from "../src/events-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { runMemberSync, type SyncEnv } from "../src/member-sync.ts";
import { readDigestFacts } from "../src/officer-digest.ts";
import { raidCheckReport } from "../src/raid-check.ts";
import { PreparationStore } from "../src/stores/preparation-store.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const ON_THE_HOUR = "2026-09-23T20:02:00.000Z";

function setup(): ReturnType<typeof openMigratedDatabase> & { readonly sent: string[]; readonly env: WithDb<SyncEnv> } {
  const opened = openMigratedDatabase();
  const sent: string[] = [];

  for (const [id, rank, leftAt] of [["300000000000000001", "raider", null], ["300000000000000002", "officer", null], ["300000000000000003", "trial", "2026-09-01T00:00:00.000Z"]] as const) {
    opened.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', '2026-08-01T00:00:00.000Z', ?)").run(id, `Member ${id.slice(-1)}`, rank, leftAt);
  }

  return { ...opened, sent, env: { DB: opened.d1, JOBS: { async send(input) { sent.push(input.id); } }, DISCORD_BOT_TOKEN: "t", DISCORD_GUILD_ID: "200000000000000001", DISCORD_OFFICERS_CHANNEL_ID: "400000000000000001" } };
}

const present: typeof fetch = async () => Response.json([{ user: { id: "100000000000000001" } }, { user: { id: "300000000000000002" } }, { user: { id: "300000000000000003" } }]);

test("a departure is archived and logged once; a return stays in officers", async () => {
  const { database, env, sent } = setup();

  database.exec(`
    CREATE TABLE departure_history (id TEXT);
    CREATE TRIGGER save_departure AFTER UPDATE OF left_at ON members
    BEGIN INSERT INTO departure_history VALUES (NEW.id); END;
  `);
  let changes = 0;
  const onChange = () => { changes += 1; };

  await run(env.DB, runMemberSync(env, "2026-09-23T20:10:00.000Z", withDiscordGlobalLimit(present, createDiscordGlobalLimit()), onChange));
  assert.equal(changes, 1, "a departure invalidates the roster even when a trigger writes history");
  assert.equal(database.prepare("SELECT left_at FROM members WHERE id = '300000000000000001'").get()?.["left_at"], "2026-09-23T20:10:00.000Z");
  assert.equal(database.prepare("SELECT left_at FROM members WHERE id = '300000000000000002'").get()?.["left_at"], null);
  assert.match(String(database.prepare("SELECT line FROM bot_log_events WHERE key LIKE 'member-sync:left:%'").get()?.line), /Member 1 \(Raider\) left Discord/u);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'member-sync:left:%'").get()?.n, 0);
  assert.match(String(database.prepare("SELECT payload FROM jobs WHERE id LIKE 'member-sync:returned:%'").get()?.["payload"]), /Member 3 is back in the Discord\. They were Trial\. Restore them with `\/officer members rank`/u);
  assert.equal(database.prepare("SELECT left_at FROM members WHERE id = '300000000000000003'").get()?.["left_at"], "2026-09-01T00:00:00.000Z", "a return is not restored automatically");

  await run(env.DB, runMemberSync(env, "2026-09-23T21:01:00.000Z", withDiscordGlobalLimit(present, createDiscordGlobalLimit()), onChange));
  assert.equal(changes, 1, "the next sync has no new departure");
  assert.equal(sent.length, 1, "only the return needs an officer notice");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key LIKE 'member-sync:left:%'").get()?.n, 1);
  assert.equal((await run(env.DB, readDigestFacts("2026-09-23T21:01:00.000Z"))).returnedMembers, 1);
  database.close();
});

test("the server nickname becomes the member's name; a blank nickname and a member who left keep theirs", async () => {
  const { database, env } = setup();

  const named: typeof fetch = async () => Response.json([
    { user: { id: "100000000000000001" } },
    { user: { id: "300000000000000002", username: "stayer", global_name: "Stayer Global" }, nick: "  Stayer   Nick  " },
    { user: { id: "300000000000000003", username: "returner" }, nick: "Returner Nick" },
  ]);

  await run(env.DB, runMemberSync(env, "2026-09-23T20:10:00.000Z", withDiscordGlobalLimit(named, createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT display_name FROM members WHERE id = '300000000000000002'").get()?.["display_name"], "Stayer Nick");
  assert.equal(database.prepare("SELECT display_name FROM members WHERE id = '300000000000000003'").get()?.["display_name"], "Member 3", "a member who left keeps the archived name");

  const unnamed: typeof fetch = async () => Response.json([{ user: { id: "100000000000000001" } }, { user: { id: "300000000000000002", username: "stayer" }, nick: "   " }, { user: { id: "300000000000000003" } }]);

  await run(env.DB, runMemberSync(env, "2026-09-23T20:20:00.000Z", withDiscordGlobalLimit(unnamed, createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT display_name FROM members WHERE id = '300000000000000002'").get()?.["display_name"], "stayer", "without a nickname the account name is shown");

  await run(env.DB, runMemberSync(env, "2026-09-23T20:30:00.000Z", withDiscordGlobalLimit(async () => Response.json([{ user: { id: "100000000000000001" } }, { user: { id: "300000000000000002" } }, { user: { id: "300000000000000003" } }]), createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT display_name FROM members WHERE id = '300000000000000002'").get()?.["display_name"], "stayer", "an entry with no name at all changes nothing");
  database.close();
});

test("a server nickname changes the Discord alias only", async () => {
  const { database, env } = setup();
  const id = "300000000000000002";
  const insert = database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'mage', 'fire', 'ranged', ?)");

  insert.run(id, "Oldfirst", "Stone", 1);
  insert.run(id, "Extra", "Alt", 0);
  const nick = (value: string): typeof fetch => async () => Response.json([{ user: { id: "100000000000000001" } }, { user: { id }, nick: value }]);
  const main = () => database.prepare("SELECT first_name || ' ' || last_name AS name FROM characters WHERE member_id = ? AND is_main = 1").get(id)?.["name"];
  const refreshedNames: string[] = [];
  const refresh = () => { refreshedNames.push(String(main())); };

  await run(env.DB, runMemberSync(env, "2026-09-23T20:10:00.000Z", withDiscordGlobalLimit(nick("Alder Stone"), createDiscordGlobalLimit()), refresh));
  assert.equal(main(), "Oldfirst Stone");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM characters WHERE member_id = ?").get(id)?.["n"], 2);

  await run(env.DB, runMemberSync(env, "2026-09-23T20:20:00.000Z", withDiscordGlobalLimit(nick("Alder Stone"), createDiscordGlobalLimit()), refresh));
  assert.deepEqual(refreshedNames, ["Oldfirst Stone"]);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key LIKE 'main-name:%'").get()?.["n"], 0);

  for (const alias of ["Solo", "Three Part Name", "R2 D2", "Extra Alt"]) {
    await run(env.DB, runMemberSync(env, "2026-09-23T20:30:00.000Z", withDiscordGlobalLimit(nick(alias), createDiscordGlobalLimit())));
    assert.equal(main(), "Oldfirst Stone");
  }

  database.close();
});

test("a nickname in fancy letters or other case, or a main name that the addon saw in game, does not change the main name", async () => {
  const { database, env } = setup();
  const id = "300000000000000002";

  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Alder', 'Stone', 'mage', 'fire', 'ranged', 1)").run(id);
  const nick = (value: string): typeof fetch => async () => Response.json([{ user: { id: "100000000000000001" } }, { user: { id }, nick: value }]);
  const main = () => database.prepare("SELECT first_name || ' ' || last_name AS name FROM characters WHERE member_id = ? AND is_main = 1").get(id)?.["name"];

  await run(env.DB, runMemberSync(env, "2026-09-23T20:10:00.000Z", withDiscordGlobalLimit(nick("𝔞𝔩𝔡𝔢𝔯 𝔰𝔱𝔬𝔫𝔢"), createDiscordGlobalLimit())));
  assert.equal(main(), "Alder Stone", "the same name in fancy letters");

  await run(env.DB, runMemberSync(env, "2026-09-23T20:20:00.000Z", withDiscordGlobalLimit(nick("Other Nick"), createDiscordGlobalLimit())));
  assert.equal(main(), "Alder Stone", "a nickname cannot replace a main without an addon report");

  database.prepare("UPDATE characters SET first_name = 'Real', last_name = 'Name' WHERE member_id = ?").run(id);
  database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name, class) VALUES (?, 'real name', 'Real Name', 'mage')").run(id);
  await run(env.DB, runMemberSync(env, "2026-09-23T20:30:00.000Z", withDiscordGlobalLimit(nick("Another Nick"), createDiscordGlobalLimit())));
  assert.equal(main(), "Real Name", "a name that the addon saw in game stays");
  database.close();
});

test("the sync runs off the hour and changes nothing when Discord does not answer in full", async () => {
  const { database, env, sent } = setup();

  await run(env.DB, runMemberSync(env, ON_THE_HOUR, withDiscordGlobalLimit(async () => Response.json({ message: "Missing Access" }, { status: 403 }), createDiscordGlobalLimit())));
  await run(env.DB, runMemberSync(env, ON_THE_HOUR, withDiscordGlobalLimit(async () => Response.json([]), createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM members WHERE left_at IS NULL").get()?.["count"], 2);
  assert.deepEqual(sent, []);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key LIKE 'member-check:%'").get()?.n, 1, "one skipped-check record per hour");
  database.close();
});

test("a member who left drops off the public roster, and comes back when an officer restores the rank", async () => {
  const { database, d1, env } = setup();
  const roster = async () => (await run(d1, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "public" })))).characters.map(character => `${character.first_name} ${character.rank}`);

  for (const [id, memberId, name] of [[1, "300000000000000001", "Leaver"], [2, "300000000000000002", "Stayer"]] as const) {
    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'Main', 'Warrior', 'Arms', 'melee', 1)").run(id, memberId, name);
  }

  assert.deepEqual(await roster(), ["Stayer officer", "Leaver raider"]);
  await run(env.DB, runMemberSync(env, ON_THE_HOUR, withDiscordGlobalLimit(present, createDiscordGlobalLimit())));
  assert.deepEqual(await roster(), ["Stayer officer"]);

  const back: typeof fetch = async () => Response.json([{ user: { id: "300000000000000001" } }, { user: { id: "300000000000000002" } }]);

  await run(env.DB, runMemberSync(env, "2026-09-23T21:01:00.000Z", withDiscordGlobalLimit(back, createDiscordGlobalLimit())));
  assert.deepEqual(await roster(), ["Stayer officer"]);
  assert.deepEqual(await run(d1, setRank({ member_id: "300000000000000002" }, { memberId: "300000000000000001", displayName: "Member 1", rank: "raider", now: "2026-09-23T21:10:00.000Z" })), { duties: [] });
  assert.deepEqual(await roster(), ["Stayer officer", "Leaver raider"]);
  database.close();
});

const LEAVER = "300000000000000001";

const STAYER = "300000000000000002";

const EVENT = "abcdef0123456789";

function namespace(read: () => Promise<GuildEvent | null>, signup: (...args: Parameters<EventStore["signup"]>) => Promise<EventChange>): EventNamespace {
  const unused = async (): Promise<EventChange> => ({ error: "Not used here.", status: 400 });

  return { getByName: () => ({ create: unused, read, signup, edit: unused, transition: unused, wake: async () => {} }) };
}

function raidEvent(env: WithDb<SyncEnv>, database: DatabaseSync) {
  const store = new EventStore(sqliteEventSql());
  const now = "2026-09-23T19:00:00.000Z";
  const input = decodeEventInput({ title: "Karazhan", description: "", startsAt: "2026-09-30T01:00:00Z", endsAt: "2026-09-30T04:00:00Z", timeZone: "America/Chicago", kind: "raid", channelId: "300000000000000002", status: "published", capacity: 10, options: roleOptions({ tank: 2, healer: 3, dps: 5 }), reminderMinutes: [30] });
  const created = store.create(EVENT, input, STAYER, now);

  assert.ok("event" in created);
  store.savePostRef(`event:${EVENT}:card`, "300000000000000002:900000000000000001");

  const objects = namespace(async () => store.read(), async (...args) => store.signup(...args));
  const sync = async () => run(env.DB, syncRaidRecord(store.read() ?? assert.fail("no event"), now));

  for (const [id, member, role] of [[1, LEAVER, "tank"], [2, STAYER, "dps"]] as const) {
    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'Main', 'Warrior', 'Arms', ?, 1)").run(id, member, `Char${id}`, role);
    assert.ok("event" in store.signup(member, `Member ${id}`, role, now));
  }

  return { store, objects, sync };
}

test("a member who left drops off the next raid: the event card, its signups and the digest counts", async () => {
  const { database, env } = setup();
  const { store, objects, sync } = raidEvent(env, database);
  const at = "2026-09-23T20:10:00.000Z";

  await sync();
  assert.equal((await run(env.DB, readDigestFacts(at))).nextRaid?.signedUp, 2);
  await run(env.DB, runMemberSync({ ...env, EVENT_OBJECT: objects }, at, withDiscordGlobalLimit(present, createDiscordGlobalLimit())));

  assert.deepEqual(store.read()?.attendees.map(attendee => attendee.memberId), [STAYER], "the place is free on the card");
  assert.deepEqual(database.prepare("SELECT member_id, state FROM signups ORDER BY member_id").all().map(row => ({ ...row })), [{ member_id: LEAVER, state: "out" }, { member_id: STAYER, state: "in" }]);
  assert.equal((await run(env.DB, readDigestFacts(at))).nextRaid?.signedUp, 1);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM characters WHERE member_id = ?").get(LEAVER)?.["n"], 1, "characters and their records stay");
  database.close();
});

test("a departure before the first event copy still frees the seat on the next check", async t => {
  const { database, env } = setup();

  t.after(() => database.close());
  const { store, objects, sync } = raidEvent(env, database);
  const worker = { ...env, EVENT_OBJECT: objects };

  await run(worker.DB, runMemberSync(worker, "2026-09-23T20:10:00Z", withDiscordGlobalLimit(present, createDiscordGlobalLimit())));
  await sync();
  await run(worker.DB, runMemberSync(worker, "2026-09-23T20:15:00Z", withDiscordGlobalLimit(present, createDiscordGlobalLimit())));
  assert.deepEqual(store.read()?.attendees.map(row => row.memberId), [STAYER]);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups WHERE member_id = ? AND state <> 'out'").get(LEAVER)?.["n"], 0);
});

test("after the deadline a Discord departure frees an occupied seat even if the roster says out", async t => {
  const { database, env } = setup();

  t.after(() => database.close());
  const { store, objects, sync } = raidEvent(env, database);
  const before = "2026-09-23T19:30:00Z";
  const after = "2026-09-30T01:05:00Z";

  for (const id of ["300000000000000004", "300000000000000005"]) assert.ok("event" in store.signup(id, "Tank", "tank", before));
  await sync();
  assert.equal(store.read()?.attendees.at(-1)?.status, "waiting");
  assert.ok("error" in store.signup(LEAVER, "Member 1", null, after));
  database.prepare("UPDATE signups SET state = 'out' WHERE member_id = ?").run(LEAVER);
  await run(env.DB, runMemberSync({ ...env, EVENT_OBJECT: objects }, after, withDiscordGlobalLimit(present, createDiscordGlobalLimit())));
  assert.equal(store.read()?.attendees.some(row => row.memberId === LEAVER), false);
  assert.equal(store.read()?.attendees.at(-1)?.status, "confirmed");
  assert.equal(database.prepare("SELECT event_place FROM signups WHERE member_id = ?").get(LEAVER)?.["event_place"], null);
  assert.ok("error" in store.signup(STAYER, "Member 2", null, after));
});

test("a signup of a member who left is not counted even when the event cannot free the place", async () => {
  const { database, env } = setup();
  const { sync } = raidEvent(env, database);
  const at = "2026-09-23T20:10:00.000Z";
  const refusing = namespace(async () => null, async () => ({ error: "Signups are closed.", status: 409 }));

  await sync();
  database.prepare("UPDATE signups SET state = 'reserve' WHERE member_id = ?").run(LEAVER);
  await run(env.DB, runMemberSync({ ...env, EVENT_OBJECT: refusing }, at, withDiscordGlobalLimit(present, createDiscordGlobalLimit())));
  const facts = (await run(env.DB, readDigestFacts(at))).nextRaid;

  assert.equal(facts?.signedUp, 1);
  assert.equal(facts?.reserves, 0);
  database.close();
});

test("the digest counts the absences of current members only", async () => {
  const { database, env } = setup();
  const at = "2026-09-23T20:10:00.000Z";

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (9, '2026-09-30T01:00:00Z', '2026-09-30T04:00:00Z', 'Karazhan', 10, 'planned')").run();
  const absence = database.prepare("INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES (?, '2026-09-29', '2026-09-29', ?)");

  absence.run(LEAVER, at);
  absence.run(STAYER, at);
  assert.equal((await run(env.DB, readDigestFacts(at))).nextRaid?.absent, 2);
  await run(env.DB, runMemberSync(env, at, withDiscordGlobalLimit(present, createDiscordGlobalLimit())));
  assert.equal((await run(env.DB, readDigestFacts(at))).nextRaid?.absent, 1);
  database.close();
});

const RAIDER = "300000000000000001";

const absent: typeof fetch = async () => Response.json([{ user: { id: "100000000000000001" } }, { user: { id: STAYER } }, { user: { id: "300000000000000003" } }]);

const everyone: typeof fetch = async () => Response.json([{ user: { id: "100000000000000001" } }, { user: { id: RAIDER } }, { user: { id: STAYER } }, { user: { id: "300000000000000003" } }]);

for (const { name, newer } of [
  { name: "an officer restored", newer: (database: DatabaseSync) => {
    database.prepare("UPDATE members SET rank_set_at = '2026-09-23T20:20:00.000Z' WHERE id = ?").run(RAIDER);

    return Promise.resolve();
  } },
  { name: "a newer member check saw", newer: async (_database: DatabaseSync, env: WithDb<SyncEnv>) => { await run(env.DB, runMemberSync(env, "2026-09-23T20:20:00.000Z", withDiscordGlobalLimit(everyone, createDiscordGlobalLimit()))); } },
  { name: "a newer member check in the same 5-minute bucket saw", newer: async (_database: DatabaseSync, env: WithDb<SyncEnv>) => { await run(env.DB, runMemberSync(env, "2026-09-23T20:11:00.000Z", withDiscordGlobalLimit(everyone, createDiscordGlobalLimit()))); } },
]) {
  test(`a delayed member check does not archive a member that ${name}`, async t => {
    const { database, env } = setup();
    t.after(() => database.close());
    const leftAt = () => database.prepare("SELECT left_at FROM members WHERE id = ?").get(RAIDER)?.["left_at"];
    const check = (at: string) => run(env.DB, runMemberSync(env, at, withDiscordGlobalLimit(absent, createDiscordGlobalLimit())));

    await newer(database, env);
    await check("2026-09-23T20:10:00.000Z");
    assert.equal(leftAt(), null);
    await check("2026-09-23T20:30:00.000Z");
    assert.equal(leftAt(), "2026-09-23T20:30:00.000Z");
  });
}

test("a pending departure batch keeps the signup of a member who was restored during the batch", async t => {
  const { database, env } = setup();
  t.after(() => database.close());
  const { store, sync } = raidEvent(env, database);
  await sync();

  const objects = namespace(async () => store.read(), async (...args) => {
    if (args[0] === LEAVER) {
      database.prepare("UPDATE members SET left_at = NULL, rank_set_at = '2026-09-23T20:11:00.000Z' WHERE id = ?").run(STAYER);
      assert.ok("event" in store.signup(STAYER, "Member 2", "healer", "2026-09-23T20:11:00.000Z"));
    }

    return store.signup(...args);
  });

  const gone: typeof fetch = async () => Response.json([{ user: { id: "100000000000000001" } }, { user: { id: "300000000000000003" } }]);

  await run(env.DB, runMemberSync({ ...env, EVENT_OBJECT: objects }, "2026-09-23T20:10:00.000Z", withDiscordGlobalLimit(gone, createDiscordGlobalLimit())));
  assert.deepEqual(store.read()?.attendees.map(attendee => [attendee.memberId, attendee.optionId]), [[STAYER, "healer"]]);
});

function seedReminder(
  database: DatabaseSync,
  fields: {
    readonly id: string;
    readonly memberId: string;
    readonly requestId: string;
    readonly callId: string;
    readonly dueAt: string;
    readonly status?: string;
    readonly attempts?: number;
    readonly claimedAt?: string | null;
    readonly deliveredVia?: string | null;
    readonly channelRef?: string | null;
    readonly dmRef?: string | null;
    readonly finishedAt?: string | null;
    readonly cancelRequestId?: string | null;
    readonly cancelCallId?: string | null;
  },
): void {
  database.prepare(`INSERT INTO member_reminders (
    id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone,
    status, attempts, claimed_at, delivered_via, channel_ref, dm_ref, created_at, finished_at, cancel_request_id, cancel_call_id
  ) VALUES (?, ?, ?, ?, '500000000000000001', ?, 'check flasks', ?, 'UTC', ?, ?, ?, ?, ?, ?, '2026-09-20T00:00:00.000Z', ?, ?, ?)`)
    .run(
      fields.id,
      fields.memberId,
      fields.requestId,
      fields.callId,
      fields.requestId,
      fields.dueAt,
      fields.status ?? "open",
      fields.attempts ?? 0,
      fields.claimedAt ?? null,
      fields.deliveredVia ?? null,
      fields.channelRef ?? null,
      fields.dmRef ?? null,
      fields.finishedAt ?? null,
      fields.cancelRequestId ?? null,
      fields.cancelCallId ?? null,
    );
}

test("confirmed departure closes open personal reminders in the same batch, finalizes receipted rows as sent, and preserves terminal and other members' rows", async t => {
  const { database, env } = setup();
  t.after(() => database.close());
  const at = "2026-09-23T20:10:00.000Z";

  seedReminder(database, { id: "rem-future", memberId: LEAVER, requestId: "req-1", callId: "c-future", dueAt: "2026-09-30T12:00:00.000Z" });
  seedReminder(database, { id: "rem-due", memberId: LEAVER, requestId: "req-1", callId: "c-due", dueAt: "2026-09-23T20:00:00.000Z" });
  seedReminder(database, { id: "rem-retry", memberId: LEAVER, requestId: "req-1", callId: "c-retry", dueAt: "2026-09-23T19:50:00.000Z", attempts: 2 });
  seedReminder(database, { id: "rem-claimed", memberId: LEAVER, requestId: "req-1", callId: "c-claimed", dueAt: "2026-09-23T19:55:00.000Z", claimedAt: "2026-09-23T20:09:00.000Z" });
  seedReminder(database, { id: "rem-ch-ref", memberId: LEAVER, requestId: "req-1", callId: "c-ch-ref", dueAt: "2026-09-23T19:40:00.000Z", claimedAt: "2026-09-23T20:09:00.000Z", channelRef: "500000000000000001:9001" });
  seedReminder(database, { id: "rem-dm-ref", memberId: LEAVER, requestId: "req-1", callId: "c-dm-ref", dueAt: "2026-09-23T19:41:00.000Z", dmRef: "600000000000000001:9002" });
  seedReminder(database, { id: "rem-sent", memberId: LEAVER, requestId: "req-1", callId: "c-sent", dueAt: "2026-09-21T12:00:00.000Z", status: "sent", deliveredVia: "channel", channelRef: "500000000000000001:9000", finishedAt: "2026-09-21T12:01:00.000Z" });
  seedReminder(database, { id: "rem-failed", memberId: LEAVER, requestId: "req-1", callId: "c-failed", dueAt: "2026-09-21T13:00:00.000Z", status: "failed", attempts: 6, finishedAt: "2026-09-21T13:05:00.000Z" });
  seedReminder(database, { id: "rem-manual", memberId: LEAVER, requestId: "req-1", callId: "c-manual", dueAt: "2026-09-25T12:00:00.000Z", status: "cancelled", finishedAt: "2026-09-22T09:00:00.000Z", cancelRequestId: "req-cancel", cancelCallId: "cc-1" });
  seedReminder(database, { id: "rem-stayer", memberId: STAYER, requestId: "req-2", callId: "c-stayer", dueAt: "2026-09-30T12:00:00.000Z" });

  database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, updated_at) VALUES ('reminder:rem-claimed', '500000000000000001', ?)").run("2026-09-23T20:09:00.000Z");

  await run(env.DB, runMemberSync(env, at, withDiscordGlobalLimit(present, createDiscordGlobalLimit())));

  const read = (id: string) => ({ ...database.prepare("SELECT status, finished_at, claimed_at, delivered_via, request_id, call_id, cancel_request_id, cancel_call_id FROM member_reminders WHERE id = ?").get(id) });

  for (const [id, callId] of [["rem-future", "c-future"], ["rem-due", "c-due"], ["rem-retry", "c-retry"], ["rem-claimed", "c-claimed"]] as const) {
    assert.deepEqual(read(id), {
      status: "cancelled",
      finished_at: at,
      claimed_at: null,
      delivered_via: null,
      request_id: "req-1",
      call_id: callId,
      cancel_request_id: null,
      cancel_call_id: null,
    }, id);
  }

  assert.deepEqual(read("rem-ch-ref"), {
    status: "sent",
    finished_at: at,
    claimed_at: null,
    delivered_via: "channel",
    request_id: "req-1",
    call_id: "c-ch-ref",
    cancel_request_id: null,
    cancel_call_id: null,
  });

  assert.deepEqual(read("rem-dm-ref"), {
    status: "sent",
    finished_at: at,
    claimed_at: null,
    delivered_via: "dm",
    request_id: "req-1",
    call_id: "c-dm-ref",
    cancel_request_id: null,
    cancel_call_id: null,
  });

  assert.equal(read("rem-sent")["finished_at"], "2026-09-21T12:01:00.000Z");
  assert.equal(read("rem-sent")["status"], "sent");
  assert.equal(read("rem-failed")["finished_at"], "2026-09-21T13:05:00.000Z");
  assert.equal(read("rem-failed")["status"], "failed");
  assert.deepEqual(read("rem-manual"), {
    status: "cancelled",
    finished_at: "2026-09-22T09:00:00.000Z",
    claimed_at: null,
    delivered_via: null,
    request_id: "req-1",
    call_id: "c-manual",
    cancel_request_id: "req-cancel",
    cancel_call_id: "cc-1",
  });
  assert.equal(read("rem-stayer")["status"], "open");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'reminder:rem-claimed'").get()?.["n"], 1, "post_once_attempts must be preserved");
});

test("incomplete, malformed, empty, or non-advancing member scans cancel no personal reminders and publish no seen members", async t => {
  const fullPage = Array.from({ length: 1_000 }, (_, index) => ({
    user: { id: String(100000000000000001n + BigInt(index)) },
  }));

  const cases: readonly { readonly name: string; readonly transport: typeof fetch }[] = [
    {
      name: "failed second page",
      transport: async input => {
        const after = new URL(String(input)).searchParams.get("after");

        return after === "0" ? Response.json(fullPage) : new Response("{}", { status: 500 });
      },
    },
    {
      name: "invalid member response",
      transport: async () => Response.json([{ user: { id: "not-a-snowflake" } }]),
    },
    {
      name: "empty first page",
      transport: async () => Response.json([]),
    },
    {
      name: "repeated full page cursor",
      transport: async () => Response.json(fullPage),
    },
    {
      name: "non-advancing second page cursor",
      transport: async input => {
        const after = new URL(String(input)).searchParams.get("after");

        if (after === "0") return Response.json(fullPage);

        return Response.json([{ user: { id: fullPage.at(-1)?.user.id ?? "100000000000001000" } }]);
      },
    },
  ];

  for (const scenario of cases) {
    const { database, env } = setup();
    t.after(() => database.close());
    seedReminder(database, { id: "rem-keep", memberId: LEAVER, requestId: "req-1", callId: "c-keep", dueAt: "2026-09-30T12:00:00.000Z" });

    const outcome = await run(env.DB, runMemberSync(env, ON_THE_HOUR, withDiscordGlobalLimit(scenario.transport, createDiscordGlobalLimit())));

    assert.equal(outcome, "member_list_unavailable", scenario.name);
    assert.equal(database.prepare("SELECT left_at FROM members WHERE id = ?").get(LEAVER)?.["left_at"], null, scenario.name);
    assert.equal(database.prepare("SELECT status FROM member_reminders WHERE id = 'rem-keep'").get()?.["status"], "open", scenario.name);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM guild_members_seen").get()?.["n"], 0, scenario.name);
  }
});

test("newer presence evidence prevents both archiving and personal reminder cancellation", async t => {
  for (const { name, setupEvidence } of [
    {
      name: "newer rank_set_at",
      setupEvidence: (database: DatabaseSync) => {
        database.prepare("UPDATE members SET rank_set_at = '2026-09-23T20:20:00.000Z' WHERE id = ?").run(LEAVER);

        return Promise.resolve();
      },
    },
    {
      name: "newer guild_members_seen",
      setupEvidence: async (_database: DatabaseSync, env: WithDb<SyncEnv>) => {
        await run(env.DB, runMemberSync(env, "2026-09-23T20:20:00.000Z", withDiscordGlobalLimit(everyone, createDiscordGlobalLimit())));
      },
    },
    {
      name: "newer server_snapshots bucket",
      setupEvidence: async (_database: DatabaseSync, env: WithDb<SyncEnv>) => {
        await run(env.DB, runMemberSync(env, "2026-09-23T20:11:00.000Z", withDiscordGlobalLimit(everyone, createDiscordGlobalLimit())));
      },
    },
  ]) {
    const { database, env } = setup();
    t.after(() => database.close());
    seedReminder(database, { id: "rem-guard", memberId: LEAVER, requestId: "req-1", callId: "c-guard", dueAt: "2026-09-30T12:00:00.000Z" });

    await setupEvidence(database, env);
    await run(env.DB, runMemberSync(env, "2026-09-23T20:10:00.000Z", withDiscordGlobalLimit(present, createDiscordGlobalLimit())));

    assert.equal(database.prepare("SELECT left_at FROM members WHERE id = ?").get(LEAVER)?.["left_at"], null, name);
    assert.equal(database.prepare("SELECT status FROM member_reminders WHERE id = 'rem-guard'").get()?.["status"], "open", name);
  }
});

test("multi-page complete scan confirms departure and reconciles pre-existing open reminders of already-departed members", async t => {
  const { database, env } = setup();
  t.after(() => database.close());
  const at = "2026-09-23T20:10:00.000Z";
  const alreadyLeft = "300000000000000003";

  seedReminder(database, { id: "rem-leaver", memberId: LEAVER, requestId: "req-mp", callId: "c-leaver", dueAt: "2026-09-30T12:00:00.000Z" });
  seedReminder(database, { id: "rem-stayer-mp", memberId: STAYER, requestId: "req-mp", callId: "c-stayer", dueAt: "2026-09-30T12:00:00.000Z" });
  seedReminder(database, { id: "rem-legacy-open", memberId: alreadyLeft, requestId: "req-old", callId: "c-old-open", dueAt: "2026-09-30T12:00:00.000Z" });
  seedReminder(database, { id: "rem-legacy-ref", memberId: alreadyLeft, requestId: "req-old", callId: "c-old-ref", dueAt: "2026-09-30T12:00:00.000Z", channelRef: "500000000000000001:8888" });

  const page1 = Array.from({ length: 1_000 }, (_, index) => ({
    user: { id: String(100000000000000001n + BigInt(index)) },
  }));

  const multiPage: typeof fetch = async input => {
    const after = new URL(String(input)).searchParams.get("after");

    if (after === "0") return Response.json(page1);

    return Response.json([{ user: { id: STAYER } }, { user: { id: alreadyLeft } }]);
  };

  await run(env.DB, runMemberSync(env, at, withDiscordGlobalLimit(multiPage, createDiscordGlobalLimit())));

  assert.equal(database.prepare("SELECT status FROM member_reminders WHERE id = 'rem-leaver'").get()?.["status"], "cancelled");
  assert.equal(database.prepare("SELECT status FROM member_reminders WHERE id = 'rem-stayer-mp'").get()?.["status"], "open");
  assert.deepEqual(
    { ...database.prepare("SELECT status, finished_at, claimed_at FROM member_reminders WHERE id = 'rem-legacy-open'").get() },
    { status: "cancelled", finished_at: "2026-09-01T00:00:00.000Z", claimed_at: null },
  );
  assert.deepEqual(
    { ...database.prepare("SELECT status, delivered_via, claimed_at FROM member_reminders WHERE id = 'rem-legacy-ref'").get() },
    { status: "sent", delivered_via: "channel", claimed_at: null },
  );
});

test("rejects leading-zero snowflakes, out-of-range uint64 IDs, and duplicate IDs without archiving or cancelling reminders", async t => {
  const cases: readonly (readonly [string, readonly { readonly user: { readonly id: string } }[]])[] = [
    ["leading-zero", [{ user: { id: "030000000000000002" } }]],
    ["uint64-overflow", [{ user: { id: "18446744073709551616" } }]],
    ["duplicate-id", [{ user: { id: STAYER } }, { user: { id: STAYER } }]],
  ];

  for (const [label, payload] of cases) {
    const { database, env } = setup();
    t.after(() => database.close());
    seedReminder(database, { id: "rem-invalid", memberId: LEAVER, requestId: "req-inv", callId: "c-inv", dueAt: "2026-09-30T12:00:00.000Z" });

    const invalidPage: typeof fetch = async () => Response.json(payload);
    await run(env.DB, runMemberSync(env, "2026-09-23T20:10:00.000Z", withDiscordGlobalLimit(invalidPage, createDiscordGlobalLimit())));

    assert.equal(database.prepare("SELECT left_at FROM members WHERE id = ?").get(LEAVER)?.["left_at"], null, label);
    assert.equal(database.prepare("SELECT status FROM member_reminders WHERE id = 'rem-invalid'").get()?.["status"], "open", label);
  }
});

test("archiveMember cancels open unreceipted reminders atomically before any reconciliation pass", async t => {
  const { database, env } = setup();
  t.after(() => database.close());
  const at = "2026-09-23T20:10:00.000Z";

  seedReminder(database, { id: "rem-atomic", memberId: LEAVER, requestId: "req-at", callId: "c-at", dueAt: "2026-09-30T12:00:00.000Z" });
  seedReminder(database, { id: "rem-atomic-other", memberId: STAYER, requestId: "req-at", callId: "c-at-o", dueAt: "2026-09-30T12:00:00.000Z" });

  const archived = await run(env.DB, Effect.flatMap(GuildSyncStore, store => store.archiveDepartedMember(
    LEAVER,
    at,
    `left:${LEAVER}:${at}`,
    "Member 1 left the server",
  )));

  assert.equal(archived, true);
  assert.equal(database.prepare("SELECT status FROM member_reminders WHERE id = 'rem-atomic'").get()?.["status"], "cancelled");
  assert.equal(database.prepare("SELECT status FROM member_reminders WHERE id = 'rem-atomic-other'").get()?.["status"], "open");
});

test("exact 1000-member guild followed by empty second page completes while empty first page aborts", async t => {
  const { database, env } = setup();
  t.after(() => database.close());
  seedReminder(database, { id: "rem-exact", memberId: LEAVER, requestId: "req-ex", callId: "c-ex", dueAt: "2026-09-30T12:00:00.000Z" });

  const emptyFirst: typeof fetch = async () => Response.json([]);
  await run(env.DB, runMemberSync(env, "2026-09-23T20:10:00.000Z", withDiscordGlobalLimit(emptyFirst, createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT left_at FROM members WHERE id = ?").get(LEAVER)?.["left_at"], null);
  assert.equal(database.prepare("SELECT status FROM member_reminders WHERE id = 'rem-exact'").get()?.["status"], "open");

  const exactPage = Array.from({ length: 1_000 }, (_, index) => ({
    user: { id: index === 999 ? STAYER : String(100000000000000001n + BigInt(index)) },
  }));

  const exactGuild: typeof fetch = async input => {
    const after = new URL(String(input)).searchParams.get("after");

    return after === "0" ? Response.json(exactPage) : Response.json([]);
  };

  await run(env.DB, runMemberSync(env, "2026-09-23T20:10:00.000Z", withDiscordGlobalLimit(exactGuild, createDiscordGlobalLimit())));
  assert.equal(database.prepare("SELECT left_at FROM members WHERE id = ?").get(LEAVER)?.["left_at"], "2026-09-23T20:10:00.000Z");
  assert.equal(database.prepare("SELECT status FROM member_reminders WHERE id = 'rem-exact'").get()?.["status"], "cancelled");
});

test("a confirmed departure removes current boss duties and queues refresh even when event release fails", async t => {
  const { database, env } = setup();
  t.after(() => database.close());
  const { sync } = raidEvent(env, database);
  const at = "2026-09-23T20:10:00.000Z";
  const refusing = namespace(async () => null, async () => ({ error: "Signups are closed.", status: 409 }));

  await sync();
  const raidId = Number(database.prepare("SELECT id FROM raids LIMIT 1").get()?.["id"]);
  assert.ok(raidId > 0);
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (?, 'Boss One', 1, 'progress')").run(raidId);
  database.prepare("INSERT INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at) VALUES (?, '300000000000000001', '500000000000000000', 'https://discord.test/brief', '[]', ?, ?)").run(raidId, at, at);
  database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (?, 'Boss One', 'thread-1', 'message-1', ?, ?)").run(raidId, at, at);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (?, 'Boss One', ?, 'Interrupt 1', 'thread-1'), (?, 'Boss One', ?, 'Dispel', 'thread-1')").run(raidId, LEAVER, raidId, STAYER);

  await run(env.DB, runMemberSync({ ...env, EVENT_OBJECT: refusing }, at, withDiscordGlobalLimit(present, createDiscordGlobalLimit())));

  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, LEAVER)?.["state"], "in");
  assert.equal(database.prepare("SELECT revision FROM preparation_assignment_refreshes WHERE raid_id = ? AND boss = 'Boss One'").get(raidId)?.["revision"], 1);
  const currentDuties = await run(env.DB, Effect.flatMap(PreparationStore, store => store.listBossAssignmentMessages(raidId, "Boss One")));
  assert.deepEqual(currentDuties.map(entry => entry.role_text), ["Dispel"]);
  const report = await run(env.DB, raidCheckReport(STAYER, String(raidId), at));
  assert.match(report, /Boss One: 0\/1 read/u);
  assert.doesNotMatch(report, /Member 1/u);
});

test("display name updates for multiple active members run in a single D1 batch", async t => {
  const { database, d1, env } = setup();
  t.after(() => database.close());

  const page: Array<{ readonly user: { readonly id: string; readonly username: string }; readonly nick: string; readonly roles: readonly string[] }> = [
    { user: { id: "300000000000000001", username: "m1" }, nick: "Member 1", roles: [] },
    { user: { id: "300000000000000002", username: "m2" }, nick: "Member 2", roles: [] },
    { user: { id: "300000000000000003", username: "m3" }, nick: "Member 3", roles: [] },
  ];

  for (let index = 0; index < 12; index += 1) {
    const id = String(300000000000000100n + BigInt(index));
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', '2026-08-01T00:00:00.000Z')").run(id, `Old Name ${index}`);
    page.push({ user: { id, username: `user${index}` }, nick: `Renamed ${index}`, roles: ["800000000000000001"] });
  }

  let directDisplayNameRuns = 0;
  const rawBatch = d1.batch;
  const rawMap = new WeakMap<ReturnType<typeof d1.prepare>, ReturnType<typeof d1.prepare>>();

  const instrumented: D1Database = {
    prepare(query) {
      const stmt = d1.prepare(query);

      if (!query.startsWith("UPDATE members SET display_name = ?")) return stmt;

      const wrap = (inner: typeof stmt): typeof stmt => {
        const wrapped: typeof stmt = {
          bind: (...values) => wrap(inner.bind(...values)),
          run: () => {
            directDisplayNameRuns += 1;

            return inner.run();
          },
          first: <T extends object>() => inner.first<T>(),
          all: <T extends object>() => inner.all<T>(),
        };

        rawMap.set(wrapped, inner);

        return wrapped;
      };

      return wrap(stmt);
    },
  };

  if (rawBatch !== undefined) instrumented.batch = statements => rawBatch.call(d1, statements.map(item => rawMap.get(item) ?? item));

  const counted = countD1(instrumented);
  let rosterChanges = 0;
  let capturedSize = 0;
  const fetchPage: typeof fetch = async () => Response.json(page);

  const measured = await counted.measure(() =>
    run(counted, runMemberSync(
      env,
      "2026-09-23T20:10:00.000Z",
      withDiscordGlobalLimit(fetchPage, createDiscordGlobalLimit()),
      () => { rosterChanges += 1; },
      snapshot => { capturedSize = snapshot.size; },
    )),
  );

  assert.equal(rosterChanges, 1);
  assert.equal(capturedSize, 15);
  assert.equal(directDisplayNameRuns, 0, "all 12 display_name updates run through db.batch, 0 standalone UPDATE runs");
  assert.equal(measured.counts.batches, 3, "syncSeenMembers + batched updateDisplayNames + closeDepartedReminders");

  for (let index = 0; index < 12; index += 1) {
    const id = String(300000000000000100n + BigInt(index));
    assert.equal(database.prepare("SELECT display_name FROM members WHERE id = ?").get(id)?.["display_name"], `Renamed ${index}`);
  }
});

test("failed second display name batch still invokes roster refresh when the first batch committed renames", async t => {
  const { database, env } = setup();
  t.after(() => database.close());

  const page: Array<{ readonly user: { readonly id: string; readonly username: string }; readonly nick: string; readonly roles: readonly string[] }> = [
    { user: { id: "300000000000000001", username: "m1" }, nick: "Member 1", roles: [] },
    { user: { id: "300000000000000002", username: "m2" }, nick: "Member 2", roles: [] },
    { user: { id: "300000000000000003", username: "m3" }, nick: "Member 3", roles: [] },
  ];

  const ids: string[] = [];

  for (let index = 0; index < 101; index += 1) {
    const id = String(300000000000001001n + BigInt(index));
    ids.push(id);
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', '2026-08-01T00:00:00.000Z')").run(id, `Old Name ${index}`);
    page.push({ user: { id, username: `user${index}` }, nick: `Renamed ${index}`, roles: [] });
  }

  const failingId = ids.at(-1) ?? "";
  database.exec(`CREATE TRIGGER abort_member_101 BEFORE UPDATE OF display_name ON members WHEN NEW.id = '${failingId}'
    BEGIN SELECT RAISE(ABORT, 'Synthetic rename batch abort'); END`);

  let rosterChanges = 0;
  const fetchPage: typeof fetch = async () => Response.json(page);

  await assert.rejects(
    run(env.DB, runMemberSync(
      env,
      "2026-09-23T20:10:00.000Z",
      withDiscordGlobalLimit(fetchPage, createDiscordGlobalLimit()),
      () => { rosterChanges += 1; },
    )),
    /Synthetic rename batch abort/u,
  );

  assert.equal(rosterChanges, 1, "first committed chunk of 100 renames still triggers roster refresh");
  assert.equal(database.prepare("SELECT display_name FROM members WHERE id = ?").get(ids[0] ?? "")?.["display_name"], "Renamed 0");
  assert.equal(database.prepare("SELECT display_name FROM members WHERE id = ?").get(ids[99] ?? "")?.["display_name"], "Renamed 99");
  assert.equal(database.prepare("SELECT display_name FROM members WHERE id = ?").get(failingId)?.["display_name"], "Old Name 100");
});
