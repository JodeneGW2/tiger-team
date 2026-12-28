import { eventObjectModule } from "./event-object-fixture.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { decodeEventInput, roleOptions, type EventChange, type EventInput, type EventInputEncoded } from "../src/events-domain.ts";
import { applicationDigest } from "../src/application-security.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { cancelEventSeries, runEventSeriesMaintenance } from "../src/events-series.ts";
import { runEventMaintenance } from "../src/events.ts";
import type { EventObjectStub } from "../src/events-object.ts";
import type { EventSql } from "../src/events-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run } from "./run-effect.ts";

const SECRET = "synthetic-events-maintenance-signing-key";

const GUILD = "200000000000000001";

const CHANNEL = "300000000000000002";

const MEMBER = "400000000000000011";

const OFFICER = "400000000000000002";

const ROLE = "600000000000000001";

const BOT = "100000000000000001";

const BASE = Date.parse("2026-09-18T12:00:00.000Z");

const MINUTE = 60_000;

const START = "2026-09-21T01:00:00.000Z";

const END = "2026-09-21T03:00:00.000Z";

const AFTER_END = Date.parse(END) + 10 * MINUTE;

const iso = (ms: number) => new Date(ms).toISOString();

type Obj = Required<EventObjectStub> & { alarm(): Promise<void> };

interface StubEnv {
  readonly DB: D1Database;
}

type EventObjectClass = new (ctx: { readonly storage: StubStorage }, env: StubEnv) => Obj;

interface StubStorage {
  readonly sql: EventSql;
  setAlarm(at: number): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
}

async function loadEventObject(): Promise<EventObjectClass> {
  const loaded = await eventObjectModule();

  return Schema.decodeUnknownSync(Schema.Struct({ EventObject: Schema.declare((value): value is EventObjectClass => value instanceof Function) }))(loaded).EventObject;
}

interface Refusal { readonly method: string; readonly path: RegExp; times: number; readonly retryAfter?: number }

interface Bucket { readonly per: number; readonly resetMs: number }

function discord() {
  const posts: string[] = [];
  const patches: string[] = [];
  const refusals: Refusal[] = [];
  const calls: string[] = [];
  let bucket: Bucket | null = null;
  let windowStart = 0;
  let used = 0;
  let limited = 0;
  let counter = 0;
  const snowflake = () => String(((BigInt(Date.now()) - 1420070400000n) << 22n) + BigInt(++counter));

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";
    const refusal = refusals.find(item => item.times > 0 && item.method === method && item.path.test(path));

    calls.push(`${method} ${path}`);

    if (refusal !== undefined) {
      refusal.times -= 1;

      if (refusal.retryAfter !== undefined) {
        limited++;

        return new Response(JSON.stringify({ message: "You are being rate limited.", retry_after: refusal.retryAfter, global: false }), { status: 429, headers: { "retry-after": String(refusal.retryAfter) } });
      }

      return new Response(JSON.stringify({ message: "Unavailable" }), { status: 500 });
    }

    if (bucket !== null && /\/thread-members\/\d+$/u.test(path) && (method === "PUT" || method === "DELETE")) {
      if (Date.now() >= windowStart + bucket.resetMs) {
        windowStart = Date.now();
        used = 0;
      }

      const wait = (windowStart + bucket.resetMs - Date.now()) / 1000;

      if (used >= bucket.per) {
        limited++;

        return new Response(JSON.stringify({ message: "You are being rate limited.", retry_after: wait, global: false }), { status: 429, headers: { "retry-after": String(wait) } });
      }

      used++;

      return new Response(null, { status: 204, headers: { "x-ratelimit-remaining": String(bucket.per - used), "x-ratelimit-reset-after": String(wait) } });
    }

    if (method === "GET" && path === "/users/@me") return Response.json({ id: BOT });

    if (method === "GET" && path.endsWith("/emojis")) return Response.json([]);

    if (method === "GET" && path.endsWith("/messages")) return Response.json(posts.map(id => ({ id, content: "", author: { id: BOT } })));

    if (method === "POST" && path.endsWith("/messages")) {
      const id = snowflake();

      posts.push(id);

      return Response.json({ id });
    }

    if (method === "POST" && path.endsWith("/threads")) return Response.json({ id: String(700000000000000000n + BigInt(++counter)) });

    if (method === "GET" && /\/messages\/\d+$/u.test(path)) return Response.json({ id: path.split("/").at(-1) });

    if (method === "PATCH") {
      patches.push(`${path} ${Option.getOrElse(Schema.decodeUnknownOption(Schema.String)(init?.body), () => "")}`);

      return Response.json({ id: "1" });
    }

    if (method === "DELETE" || method === "PUT") return new Response(null, { status: 204 });

    throw new Error(`Unexpected Discord call: ${method} ${path}`);
  };

  return { posts, patches, refusals, calls, transport, limit: (next: Bucket) => { bucket = next; }, limited: () => limited };
}

function eventInput(extra: Partial<EventInputEncoded> = {}): EventInput {
  return decodeEventInput({
    title: "Maintenance night", startsAt: START, endsAt: END, timeZone: "America/Chicago", channelId: CHANNEL, status: "published", capacity: 5,
    options: [{ id: "attend", label: "Attend", capacity: null }], reminderMinutes: [], ...extra,
  });
}

function raidInput(): EventInput {
  return decodeEventInput({
    kind: "raid", title: "Hyjal Summit", startsAt: START, endsAt: END, timeZone: "America/Chicago", channelId: CHANNEL, status: "published",
    capacity: 20, options: roleOptions({ tank: 2, healer: 5, dps: 13 }), reminderMinutes: [], publishAt: null,
  });
}

const dueRow = Schema.Struct({ work_due_at: Schema.NullOr(Schema.Finite) });

async function world(t: TestContext) {
  const EventObject = await loadEventObject();
  const { database, d1 } = openMigratedDatabase();
  const remote = discord();
  const woken: string[] = [];
  const claims: string[][] = [];
  const objects = new Map<string, Obj>();
  const broken: { pattern: RegExp; times: number }[] = [];

  let hook: (query: string) => void = () => {};

  let made = 0;

  let roleFailures = 0;

  const DB: D1Database = {
    prepare: query => {
      hook(query);
      const fault = broken.find(item => item.times > 0 && item.pattern.test(query));

      if (fault !== undefined) { fault.times -= 1; throw new Error("D1 is not available"); }

      return d1.prepare(query);
    },
  };

  const unused = () => Promise.reject(new Error("The test does not call this method."));

  const stubOf = (object: Obj, name: string): EventObjectStub => ({
    create: (...args) => object.create(...args), read: (...args) => object.read(...args), signup: (...args) => object.signup(...args), edit: (...args) => object.edit(...args),
    transition: (...args) => object.transition(...args), wake: async () => { woken.push(name); await object.wake(); },
  });

  const coordinator: EventObjectStub = {
    create: unused, read: unused, signup: unused, edit: unused, transition: unused, wake: unused,
    reconcileRole: async (eventId, memberId, roleId) => {
      claims.push([eventId, memberId, roleId]);

      if (roleFailures > 0) { roleFailures -= 1; throw new Error("The role service is not available."); }
    },
  };

  const env = {
    DB, FORM_SECRET: SECRET, DISCORD_BOT_TOKEN: "synthetic-bot-token", DISCORD_GUILD_ID: GUILD, PUBLIC_SITE_ORIGIN: "https://events.example", DISCORD_APPLICATION_ID: "500000000000000001", DISCORD_CLIENT_SECRET: "synthetic-client-secret", ASSETS: { fetch: unused },
    EVENT_OBJECT: {
      getByName: (name: string) => {
        const found = objects.get(name);

        return found === undefined ? coordinator : stubOf(found, name);
      },
    },
  };

  t.mock.timers.enable({ apis: ["Date"], now: BASE });
  t.mock.method(globalThis, "fetch", remote.transport);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider', 'raider', '[]', ?)").run(MEMBER, iso(BASE));
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Tank', 'Alt', 'Warrior', 'Protection', 'tank', 1)").run(MEMBER);

  return {
    database, remote, claims, woken, env,
    event(id = (0xabc000000000 + ++made).toString(16).padStart(16, "0")) {
      let alarm: number | null = null;
      const storage: StubStorage = { sql: sqliteEventSql(), setAlarm: async at => { alarm = at; }, getAlarm: async () => alarm, deleteAlarm: async () => { alarm = null; } };
      let object = new EventObject({ storage }, env);

      objects.set(id, object);

      return {
        id,
        get object() { return object; },
        restart() {
          object = new EventObject({ storage }, env);
          objects.set(id, object);
        },
        create: (input: EventInput): Promise<EventChange> => object.create(id, input, OFFICER, iso(Date.now())),
        alarm: () => alarm,
        previousLayout: (layout: string) => storage.sql.exec("UPDATE event_posts SET result_ref = ? WHERE job_key = 'card-template'", layout),
        thread: () => storage.sql.exec("SELECT result_ref FROM event_posts WHERE job_key = 'event-thread'").toArray()[0]?.["result_ref"],
        due: (): number | null | undefined => {
          const row = database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(id);

          return row === undefined ? undefined : Schema.decodeUnknownSync(dueRow)(row).work_due_at;
        },
        async fire(): Promise<void> {
          assert.ok(alarm !== null, "an alarm is waiting");
          t.mock.timers.setTime(Math.max(alarm, Date.now()));
          alarm = null;
          await object.alarm();
        },
      };
    },
    async cron(): Promise<string[]> {
      woken.length = 0;
      await run(env, runEventMaintenance(env, iso(Date.now()), withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

      return [...woken];
    },
    at: (ms: number) => t.mock.timers.setTime(ms),
    breakD1: (pattern: RegExp, times = Number.POSITIVE_INFINITY) => { broken.push({ pattern, times }); },
    onD1: (next: (query: string) => void) => { hook = next; },
    failRole: (times: number) => { roleFailures = times; },
  };
}

const version = async (object: Obj): Promise<number> => Schema.decodeUnknownSync(Schema.Struct({ version: Schema.Finite }))(await object.read()).version;

for (const { kind, unofficial, layout } of [
  { kind: "guild optional", unofficial: false, layout: "4" },
  { kind: "member-run", unofficial: true, layout: "5" },
]) {
  test(`maintenance updates a ${kind} raid card from layout ${layout} once without a new post or ping`, async t => {
    const w = await world(t);
    const raid = w.event();

    await raid.create({ ...raidInput(), optional: !unofficial, unofficial, createThread: true });
    await raid.object.signup(MEMBER, "Raider", "tank", iso(Date.now()));
    await raid.fire();
    await w.cron();

    const before = await raid.object.read();
    const thread = raid.thread();
    const count = w.remote.patches.length;
    const [message] = w.remote.posts;

    assert.ok(thread);
    assert.ok(message);
    assert.ok(before?.attendees.some(player => player.memberId === MEMBER));
    raid.previousLayout(layout);
    w.at(Date.now() + 5 * MINUTE);
    assert.deepEqual(await w.cron(), [raid.id]);
    assert.equal(w.remote.patches.length, count + 1);
    const patch = w.remote.patches[count] ?? assert.fail("missing card update");

    assert.ok(patch.startsWith(`/channels/${CHANNEL}/messages/${message} `));
    assert.ok(patch.includes(`Organized by <@${OFFICER}>`));
    assert.ok(patch.includes("Manage signup"));

    const card = Schema.decodeUnknownSync(Schema.Struct({
      allowed_mentions: Schema.Unknown,
      components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String, disabled: Schema.Boolean })) })),
    }))(JSON.parse(patch.slice(patch.indexOf(" ") + 1)));

    assert.deepEqual(card.allowed_mentions, { parse: [] });
    assert.deepEqual(card.components[1]?.components, [{ label: "Withdraw", disabled: false }]);
    w.at(Date.now() + 5 * MINUTE);
    await w.cron();
    assert.equal(w.remote.patches.length, count + 1);
    assert.deepEqual(w.remote.posts, [message]);
    assert.equal(raid.thread(), thread);
    assert.deepEqual(await raid.object.read(), before);
  });
}

test("a finished event with no work is due after its last change, one pass clears it, and the cron skips it", async t => {
  const w = await world(t);
  const { id, object, create, due, fire } = w.event();

  await create(eventInput());
  assert.notEqual(due(), null, "a new event is due");
  await fire();
  assert.equal(w.remote.posts.length, 1, "the first pass posts the card");
  w.at(AFTER_END);
  assert.deepEqual(await w.cron(), [id], "the event is still due when it ends: its card must close the signup buttons");
  assert.notEqual(due(), null, "that pass did work, so the event stays due");
  assert.deepEqual(await w.cron(), [id], "one more pass finds nothing to do");
  assert.equal(due(), null, "a pass that finds nothing clears it");

  const calls = w.remote.posts.length + w.remote.patches.length;

  assert.deepEqual(await w.cron(), [], "the cron does not wake a finished event");
  assert.equal(w.remote.posts.length + w.remote.patches.length, calls, "and Discord sees no call");
  await object.wake();
  assert.equal(due(), null, "a wake of its own leaves it clear");
});

test("an event that is not over stays due, however often it wakes", async t => {
  const w = await world(t);
  const { id, create, due } = w.event();

  await create(eventInput());

  for (let pass = 0; pass < 4; pass++) {
    assert.deepEqual(await w.cron(), [id]);
    assert.notEqual(due(), null, "a live event is due again after each pass");
    w.at(Date.now() + 5 * MINUTE);
  }
});

test("a card that is not posted yet is posted by the cron after its event ended, and the event then goes quiet", async t => {
  const w = await world(t);
  const { id, create, due } = w.event();

  await create(eventInput({ publishAt: iso(BASE + 60 * MINUTE) }));
  w.at(AFTER_END);
  assert.deepEqual(await w.cron(), [id]);
  assert.equal(w.remote.posts.length, 1, "the cron posted the card that was waiting");
  await w.cron();
  assert.equal(due(), null);
  assert.deepEqual(await w.cron(), []);
  assert.equal(w.remote.posts.length, 1, "no second card");
});

test("a change that Discord did not take stays due until the card shows it", async t => {
  const w = await world(t);
  const { id, object, create, due, fire } = w.event();

  await create(eventInput());
  await fire();

  const cancelled = await object.transition("cancelled", iso(Date.now()));

  assert.ok("event" in cancelled);
  w.remote.refusals.push({ method: "PATCH", path: /\/messages\//u, times: 1 });
  await assert.rejects(object.wake());
  assert.notEqual(due(), null, "a pass that failed leaves it due");
  const before = w.remote.patches.length;

  assert.deepEqual(await w.cron(), [id]);
  assert.equal(w.remote.patches.length, before + 1, "the card changed");
  await w.cron();
  assert.equal(due(), null);
});

test("attendee roles that wait for their change are finished by the cron when the event is over", async t => {
  const w = await world(t);
  const { id, object, create, due, fire } = w.event();

  await create(eventInput({ attendeeRole: { mode: "existing", roleId: ROLE } }));
  await object.signup(MEMBER, "Raider", "attend", iso(Date.now()));
  w.failRole(1);
  await assert.rejects(fire(), /role service/u);
  assert.deepEqual(w.claims.at(-1), [id, MEMBER, ROLE], "the role of the attendee was asked for");
  w.at(AFTER_END);
  const asked = w.claims.length;

  assert.deepEqual(await w.cron(), [id]);
  assert.equal(w.claims.length, asked + 1, "the claim is settled after the event");
  await w.cron();
  assert.equal(due(), null);
  assert.deepEqual(await w.cron(), []);
});

test("a thread that must close is closed by the cron, also after a Discord error", async t => {
  const w = await world(t);
  const { id, create, due, fire } = w.event();

  await create(eventInput({ createThread: true }));
  await fire();
  w.at(AFTER_END);
  w.remote.refusals.push({ method: "PATCH", path: /^\/channels\/7\d+$/u, times: 1 });
  assert.deepEqual(await w.cron(), [id]);
  assert.ok(!w.remote.patches.some(patch => patch.includes('"archived":true')), "Discord refused the first try");
  assert.notEqual(due(), null, "the pass failed, so the event is due");
  assert.deepEqual(await w.cron(), [id]);
  assert.ok(w.remote.patches.some(patch => patch.includes('"archived":true')), "the thread was closed");
  await w.cron();
  assert.equal(due(), null);
});

test("an event with a deletion that waits for linked calendars stays due, and the cron finishes the deletion", async t => {
  const w = await world(t);
  const { id, object, create, due, fire } = w.event();

  await create(eventInput({ kind: "battleground", options: [{ id: "player", label: "Player", capacity: null }] }));
  await fire();
  await object.transition("cancelled", iso(Date.now()));
  await object.wake();
  await object.wake();
  assert.equal(due(), null, "the cancelled run is quiet before the deletion");
  const copies = (query: string) => /event_calendar_sync/u.test(query);
  let checks = 0;

  w.onD1(query => {
    if (!copies(query) || ++checks !== 2) return;
    w.database.prepare("INSERT INTO event_calendar_connections (member_id, connection_id, credentials, expires_at, connected_at) VALUES (?, 'c', 'x', ?, ?)").run(MEMBER, iso(BASE), iso(BASE));
    w.database.prepare("INSERT INTO event_calendar_sync (member_id, calendar_id, event_id, google_event_id) VALUES (?, 'cal', ?, 'g')").run(MEMBER, id);
  });

  await assert.rejects(object.remove(await version(object)), /calendar cleanup/u);
  assert.notEqual(due(), null, "the deletion waits, so the event is due");
  assert.deepEqual(await w.cron(), [id]);
  assert.notEqual(due(), undefined, "the copy is still there: the event stays");
  w.database.prepare("DELETE FROM event_calendar_sync").run();
  assert.deepEqual(await w.cron(), [id]);
  assert.equal(due(), undefined, "the deletion finished and the index row is gone");
  assert.equal(await object.read(), null);
});

test("a raid record that failed to copy stays due until it is copied", async t => {
  const w = await world(t);
  const { id, object, create, due, fire } = w.event();

  await create(raidInput());
  await fire();
  w.at(AFTER_END);
  await w.cron();
  await w.cron();
  assert.equal(due(), null, "the event is quiet");
  w.database.prepare("DELETE FROM signups WHERE raid_id IN (SELECT id FROM raids WHERE event_id = ?)").run(id);
  w.database.prepare("DELETE FROM raids WHERE event_id = ?").run(id);
  w.breakD1(/INSERT OR IGNORE INTO raids/u, 1);
  await assert.rejects(object.wake());
  assert.notEqual(due(), null, "the copy failed, so the cron must come back");
  assert.deepEqual(await w.cron(), [id]);
  assert.equal(w.database.prepare("SELECT COUNT(*) AS n FROM raids WHERE event_id = ?").get(id)?.["n"], 1, "the raid record is there again");
  await w.cron();
  assert.equal(due(), null);
});

test("an event with the card that autoDelete removes, cancelled before its card was posted, goes quiet with no card", async t => {
  const w = await world(t);
  const { id, object, create, due } = w.event();

  await create(eventInput({ autoDelete: true, publishAt: iso(BASE + 60 * MINUTE) }));
  await object.transition("cancelled", iso(Date.now()));
  assert.deepEqual(await w.cron(), [id]);
  await w.cron();
  await w.cron();
  assert.equal(due(), null);
  assert.deepEqual(await w.cron(), []);
  assert.equal(w.remote.posts.length, 0, "no card was ever posted");
});

test("a change that lands while a pass runs leaves the event due until a quiet pass", async t => {
  const w = await world(t);
  const { id, object, create, due } = w.event();

  await create(eventInput({ status: "draft" }));
  await object.wake();
  await object.wake();
  assert.equal(due(), null, "a draft has nothing to deliver");
  let change: Promise<EventChange> | undefined;

  w.onD1(query => {
    if (query.startsWith("INSERT INTO event_index") && change === undefined) change = object.transition("cancelled", iso(Date.now()));
  });

  await object.wake();
  w.onD1(() => {});
  assert.ok(change !== undefined && "event" in await change);
  assert.notEqual(due(), null, "the pass met a change, so the event is not quiet");
  assert.deepEqual(await w.cron(), [id]);
  await w.cron();
  assert.equal(due(), null);
});

test("a signup is saved and its answer is a success when the index database is down", async t => {
  const w = await world(t);
  const { object, create, alarm } = w.event();

  await create(eventInput());
  w.breakD1(/./u);
  const joined = await object.signup(MEMBER, "Raider", "attend", iso(Date.now()));

  assert.ok("event" in joined, "the signup is saved");
  assert.equal(alarm(), BASE + 1_000, "and its card follows");
});

test("the officer's repost still posts the card when the due mark cannot be written", async t => {
  const w = await world(t);
  const { object, create, alarm } = w.event();

  await create(eventInput());
  w.breakD1(/^UPDATE event_index SET work_due_at/u);
  const reposted = await object.repostCard();

  assert.ok("event" in reposted && reposted.event.cardPosted === true, "the card is posted");
  assert.equal(w.remote.posts.length, 1);
  assert.notEqual(alarm(), null, "an alarm stays set");
});

test("maintenance draws an official raid card from layout 6 once with its Away section, and again only when the list changes", async t => {
  const w = await world(t);
  const raid = w.event();
  const at = iso(Date.parse(START) - 47 * 3_600_000);

  w.at(Date.parse(at));
  await raid.create({ ...raidInput(), optional: false });
  const raidId = Number(w.database.prepare("SELECT id FROM raids WHERE event_id = ?").get(raid.id)?.["id"]);

  w.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER, at);
  w.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000000012', 'Elsewhere', 'raider', '[]', ?)").run(at);
  w.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, '400000000000000012', 'Away', 'Warrior', 'Warrior', 'Arms', 'melee', 1)").run();
  w.database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_at, confirmed_by) VALUES ('p1', ?, ?, 'confirmed', ?, ?, ?, ?)").run(raidId, OFFICER, START, at, at, OFFICER);
  w.database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('p1', ?, ?, 1, 'tank', 'main', 1, 'none', ?)").run(raidId, MEMBER, at);
  w.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, 1, 'in', ?)").run(raidId, MEMBER, at);
  await raid.object.wake();
  assert.equal(w.remote.posts.length, 1, "the confirmed roster posts the card");

  const card = () => w.remote.patches.filter(patch => patch.includes('"embeds"')).length;

  w.database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (?, '400000000000000012', 'out', ?)").run(raidId, at);
  raid.previousLayout("6");
  const count = card();

  w.at(Date.now() + 5 * MINUTE);
  assert.deepEqual(await w.cron(), [raid.id]);
  assert.equal(card(), count + 1, "the older layout is drawn once, in place");
  assert.equal(w.remote.posts.length, 1, "no new post");
  assert.match(w.remote.patches.findLast(patch => patch.includes('"embeds"')) ?? "", /"Away \(1\)".*Away Warrior/u);
  w.at(Date.now() + 5 * MINUTE);
  await w.cron();
  assert.equal(card(), count + 1, "and not again");
  w.database.prepare("DELETE FROM signups WHERE raid_id = ? AND member_id = '400000000000000012'").run(raidId);
  w.at(Date.now() + 5 * MINUTE);
  await w.cron();
  assert.equal(card(), count + 2, "a list that changes draws the card again");
  assert.doesNotMatch(w.remote.patches.findLast(patch => patch.includes('"embeds"')) ?? "", /Away \(/u);
});

async function threadRun(w: Awaited<ReturnType<typeof world>>, count: number, setup: () => void = () => {}) {
  const raid = w.event();
  const raiders = Array.from({ length: count }, (_, index) => `4000000000000${String(index + 20).padStart(5, "0")}`);

  for (const [index, id] of raiders.entries()) {
    w.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider', 'raider', '[]', ?)").run(id, iso(BASE));
    w.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Dps', 'Alt', 'Mage', 'Fire', 'dps', 1)").run(100 + index, id);
  }

  await raid.create({ ...raidInput(), optional: false, unofficial: true, createThread: true });

  for (const id of raiders) assert.ok("event" in await raid.object.signup(id, "Raider", "dps", iso(Date.now())), "the signup is saved");

  setup();
  await raid.fire();

  return { raid, raiders };
}

const memberCalls = (w: Awaited<ReturnType<typeof world>>, method: string): string[] => w.remote.calls.filter(call => call.startsWith(`${method} `) && call.includes("/thread-members/"));

test("a rate limit on the thread member removals after the raid ends waits for Discord, sends each removal once, and is no failure", async t => {
  const w = await world(t);
  const { raid, raiders } = await threadRun(w, 3);

  assert.equal(memberCalls(w, "PUT").length, 3, "every raider is in the thread");
  w.remote.refusals.push({ method: "DELETE", path: /\/thread-members\/\d+$/u, times: 1, retryAfter: 30 });
  w.at(AFTER_END);
  assert.deepEqual(await w.cron(), [raid.id], "the cron wakes the finished raid, and the wake does not fail");
  assert.equal(memberCalls(w, "DELETE").length, 1, "the pass stops at the rate limit");
  assert.equal(raid.alarm(), AFTER_END + 30_000, "the alarm waits as long as Discord asked, not one minute");

  w.at(AFTER_END + 10_000);
  await w.cron();
  assert.equal(memberCalls(w, "DELETE").length, 1, "a cron run before the time makes no request");
  w.at(AFTER_END + 29_000);
  await raid.object.wake();
  assert.equal(memberCalls(w, "DELETE").length, 1, "a wake before the time makes no request");

  await raid.fire();
  assert.equal(memberCalls(w, "DELETE").length, 1 + raiders.length, "after the wait each raider is removed once: the refused removal is sent again, the others are not");
  assert.equal(memberCalls(w, "PUT").length, 3, "no member is added again");
  await w.cron();
  await w.cron();
  assert.equal(memberCalls(w, "DELETE").length, 1 + raiders.length, "a finished clean-up sends nothing more");
  assert.equal(raid.due(), null, "and the event has no work left");
});

test("after a restart the bot waits for Discord and skips completed thread removals", async t => {
  const w = await world(t);
  const { raid } = await threadRun(w, 3);

  w.remote.refusals.push({ method: "DELETE", path: /\/thread-members\/\d+21$/u, times: 1, retryAfter: 90 });
  w.at(AFTER_END);
  await raid.object.wake();
  const first = memberCalls(w, "DELETE");

  assert.equal(first.length, 2);
  raid.restart();
  w.at(AFTER_END + 60_000);
  await w.cron();
  assert.deepEqual(memberCalls(w, "DELETE"), first);
  assert.equal(raid.alarm(), AFTER_END + 90_000);
  await raid.fire();
  const calls = memberCalls(w, "DELETE");

  assert.equal(calls.length, 4);
  assert.equal(calls[2], first[1]);
  assert.equal(new Set(calls).size, 3);
});

test("thread members join within the Discord limit: the bot waits for the reset the headers name and never gets a 429", async t => {
  const w = await world(t);
  const { raid } = await threadRun(w, 3, () => w.remote.limit({ per: 1, resetMs: 2_000 }));

  assert.equal(memberCalls(w, "PUT").length, 1, "the window is used up after one member");
  assert.equal(raid.alarm(), Date.now() + 2_000, "the next member waits for the reset");
  await raid.fire();
  assert.equal(memberCalls(w, "PUT").length, 2);
  await raid.fire();
  assert.equal(memberCalls(w, "PUT").length, 3, "every raider is in the thread, each added once");
  assert.equal(w.remote.limited(), 0, "Discord never refused a change");
  await w.cron();
  assert.equal(memberCalls(w, "PUT").length, 3, "a finished thread sends nothing more");
});

test("a restart after the last successful PUT preserves the reset time for a new signup", async t => {
  const w = await world(t);
  const { raid } = await threadRun(w, 1, () => w.remote.limit({ per: 1, resetMs: 10_000 }));

  raid.restart();
  assert.ok("event" in await raid.object.signup(MEMBER, "Raider", "tank", iso(Date.now())));
  await raid.fire();
  assert.equal(memberCalls(w, "PUT").length, 1);
  await raid.fire();
  assert.equal(memberCalls(w, "PUT").length, 2);
  assert.equal(w.remote.limited(), 0);
});

test("moving an ended raid clears the old thread wait and lets maintenance finish", async t => {
  const w = await world(t);
  const raid = w.event();

  await raid.create({ ...raidInput(), optional: true, unofficial: false, createThread: true });
  await raid.object.signup(MEMBER, "Raider", "tank", iso(Date.now()));
  await raid.fire();
  w.remote.refusals.push({ method: "DELETE", path: /\/thread-members\/\d+$/u, times: 1, retryAfter: 30 });
  w.at(AFTER_END);
  await raid.object.wake();
  assert.equal(w.remote.limited(), 1);
  assert.ok("event" in await raid.object.moveCard("300000000000000008", iso(Date.now())));
  w.at(AFTER_END + 60_000);
  await w.cron();
  await w.cron();
  assert.equal(raid.due(), null);
});

test("a failed thread removal without a rate limit still reports the error", async t => {
  const w = await world(t);
  const { raid } = await threadRun(w, 1);

  w.remote.refusals.push({ method: "DELETE", path: /\/thread-members\/\d+$/u, times: 1 });
  w.at(AFTER_END);
  await assert.rejects(raid.object.wake(), /Discord returned HTTP 500/u);
  await raid.fire();
  assert.equal(memberCalls(w, "DELETE").length, 2);
});

test("an ended raid keeps its alarm if the retry time passes during delivery", async t => {
  const w = await world(t);
  const { raid } = await threadRun(w, 1);

  w.remote.refusals.push({ method: "DELETE", path: /\/thread-members\/\d+$/u, times: 1, retryAfter: 1 });
  w.at(AFTER_END);
  t.mock.method(console, "info", () => w.at(AFTER_END + 2_000));
  await raid.fire();
  assert.equal(memberCalls(w, "DELETE").length, 1);
  assert.ok(raid.alarm() !== null);
  await raid.fire();
  assert.equal(memberCalls(w, "DELETE").length, 2);
});

test("a late weekly occurrence closes before its first post if the series stopped during creation", async t => {
  const w = await world(t);
  const raid = w.event();
  const seriesId = "abbcdeff01234567";
  const input = { ...raidInput(), optional: true };

  w.database.prepare("INSERT INTO event_series (id, creator_id, input_json, status, created_at, updated_at) VALUES (?, ?, ?, 'cancelled', ?, ?)")
    .run(seriesId, OFFICER, JSON.stringify(input), iso(BASE), iso(BASE));
  await raid.object.create(raid.id, input, OFFICER, iso(BASE), seriesId);
  raid.restart();
  await raid.fire();
  assert.equal((await raid.object.read())?.status, "cancelled");
  assert.equal(w.remote.posts.length, 0);
});

test("a posted week moved into the future closes even if its index update failed", async t => {
  const w = await world(t);
  const seriesId = "abbcdeff01234567";
  const input = { ...raidInput(), optional: true };
  const id = (await applicationDigest(`event-series:${seriesId}:0`)).slice(0, 16);
  const raid = w.event(id);

  w.database.prepare("INSERT INTO event_series (id, creator_id, input_json, status, created_at, updated_at, next_index) VALUES (?, ?, ?, 'active', ?, ?, 12)")
    .run(seriesId, OFFICER, JSON.stringify(input), iso(BASE), iso(BASE));
  await raid.object.create(id, input, OFFICER, iso(BASE), seriesId);
  await raid.fire();
  const posted = await raid.object.read();

  assert.ok(posted?.cardPosted);
  const moved = { ...input, startsAt: "2027-01-21T01:00:00.000Z", endsAt: "2027-01-21T03:00:00.000Z" };

  w.breakD1(/^INSERT INTO event_index/u, 1);
  await assert.rejects(raid.object.edit(moved, posted.version, iso(Date.now())), /D1 is not available/u);
  assert.equal((await raid.object.read())?.endsAt, moved.endsAt);
  assert.equal(w.database.prepare("SELECT ends_at FROM event_index WHERE id = ?").get(id)?.["ends_at"], END);
  raid.restart();
  w.at(Date.parse("2026-12-12T01:00:00.000Z"));

  const objects = { getByName: (name: string) => name === id ? raid.object : { ...w.env.EVENT_OBJECT.getByName(name), read: async () => null } };

  await run(w.env.DB, cancelEventSeries(objects, seriesId, iso(Date.now())));
  assert.equal((await raid.object.read())?.status, "cancelled");
  await w.cron();
  assert.equal((await raid.object.read())?.status, "cancelled");
  assert.equal(w.database.prepare("SELECT status FROM event_index WHERE id = ?").get(id)?.["status"], "cancelled");
  assert.equal(w.database.prepare("SELECT status FROM raids WHERE event_id = ?").get(id)?.["status"], "cancelled");
  assert.equal(w.database.prepare("SELECT cancel_due_at FROM event_series").get()?.["cancel_due_at"], null);
  assert.equal(w.remote.posts.length, 1);
});

test("a weekly creation that resumes after the stop cannot leave a new raid open", async t => {
  const w = await world(t);
  const seriesId = "abbcdeff01234567";
  const input = { ...raidInput(), optional: true };
  const id = (await applicationDigest(`event-series:${seriesId}:0`)).slice(0, 16);
  const raid = w.event(id);
  let stoppedBeforeCreate = false;

  w.database.prepare("INSERT INTO event_series (id, creator_id, input_json, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)")
    .run(seriesId, OFFICER, JSON.stringify(input), iso(BASE), iso(BASE));

  const stub = w.env.EVENT_OBJECT.getByName(id);

  const delayed: EventObjectStub = {
    ...stub,
    async create(...args) {
      await run(w.env.DB, cancelEventSeries(w.env.EVENT_OBJECT, seriesId, iso(BASE + MINUTE)));
      stoppedBeforeCreate = await raid.object.read() === null;

      return stub.create(...args);
    },
  };

  await run(w.env.DB, runEventSeriesMaintenance({ getByName: () => delayed }, iso(BASE)));
  assert.ok(stoppedBeforeCreate);
  assert.equal((await raid.object.read())?.status, "cancelled");
  await raid.fire();
  assert.equal(w.remote.posts.length, 0);
});

for (const fault of [
  { name: "prune", pattern: /^DELETE FROM event_repeat_creates/u },
  { name: "due", pattern: /^SELECT[\s\S]*FROM event_repeat_creates/u },
]) {
  test(`repeat maintenance ${fault.name} failure does not block move or calendar maintenance`, async t => {
    const w = await world(t);
    const officialChannel = "300000000000000008";
    const optionalChannel = "300000000000000009";
    const seriesId = "fedcba9876543210";

    w.database.prepare("INSERT INTO event_series (id, creator_id, input_json, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)")
      .run(seriesId, OFFICER, JSON.stringify({ ...raidInput(), channelId: officialChannel, optional: true }), iso(BASE), iso(BASE));
    w.database.prepare("INSERT INTO event_calendar_states (state_hash, member_id, browser_hash, session_hash, verifier, expires_at) VALUES ('old-state', ?, 'b', 's', 'v', ?)").run(MEMBER, iso(BASE - MINUTE));
    w.breakD1(fault.pattern, 1);

    const maintenanceEnv = {
      ...w.env,
      DISCORD_RAID_SIGNUPS_CHANNEL_ID: officialChannel,
      DISCORD_OPTIONAL_RAIDS_CHANNEL_ID: optionalChannel,
      GOOGLE_CLIENT_ID: "synthetic-google-client-id",
      GOOGLE_CLIENT_SECRET: "synthetic-google-client-secret",
    };

    await run(maintenanceEnv, runEventMaintenance(maintenanceEnv, iso(BASE), withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

    const movedJson = String(w.database.prepare("SELECT input_json FROM event_series WHERE id = ?").get(seriesId)?.["input_json"]);

    assert.equal(Schema.decodeUnknownSync(Schema.Struct({ channelId: Schema.String }))(JSON.parse(movedJson)).channelId, optionalChannel, "move jobs still run");
    assert.equal(w.database.prepare("SELECT COUNT(*) AS n FROM event_calendar_states").get()?.["n"], 0, "calendar maintenance still runs");
  });

  test(`repeat maintenance ${fault.name} LeaseLost propagates out of event maintenance`, async t => {
    const w = await world(t);
    const seen: string[] = [];

    const envWithLeaseLoss = {
      ...w.env,
      DB: {
        prepare: (query: string) => {
          seen.push(query);

          if (fault.pattern.test(query)) throw new LeaseLost("lost repeat maintenance lease");

          return w.env.DB.prepare(query);
        },
      },
      DISCORD_RAID_SIGNUPS_CHANNEL_ID: "300000000000000008",
      DISCORD_OPTIONAL_RAIDS_CHANNEL_ID: "300000000000000009",
      GOOGLE_CLIENT_ID: "synthetic-google-client-id",
      GOOGLE_CLIENT_SECRET: "synthetic-google-client-secret",
    };

    await assert.rejects(run(envWithLeaseLoss, runEventMaintenance(envWithLeaseLoss, iso(BASE), withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))), LeaseLost);
    assert.equal(seen.some(query => query.includes("event_calendar_states")), false, "maintenance stops after LeaseLost");
  });
}
