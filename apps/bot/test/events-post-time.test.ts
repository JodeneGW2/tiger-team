import { eventObjectModule } from "./event-object-fixture.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import type { D1Database } from "@tiger/core/d1-types";
import { buildRosterProposal, confirmRosterProposal, createProposalAction, readAttendance, readRoster, recordAttendance } from "../src/domain/raid-commands.ts";
import { awayRemove } from "../src/domain/member-commands.ts";
import type { AttendanceRow } from "../src/stores/raid-store.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { decodeEventInput, eventSignupOpen, eventSnapshotSchema, decodeEventSnapshot, roleOptions, type EventChange, type EventInput, type EventRemoval, type GuildEvent } from "../src/events-domain.ts";
import type { EventAppEnv } from "../src/events.ts";
import { runAwayFile } from "../src/away-file-action.ts";
import { syncRaidRecord } from "../src/events-raid-record.ts";
import { syncRaidMemberSignup } from "../src/events-runs.ts";
import { readCardCharacters, rosterDetails } from "../src/events-card-icons.ts";
import { confirmedSeats } from "../src/events-roster.ts";
import { run, runPrepared, type WithDb } from "./run-effect.ts";
import { EventStore, type EventSql } from "../src/events-store.ts";
import { EventRaidStore } from "../src/stores/event-raid-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { runSignupReminders } from "../src/signup-reminders.ts";
import { runRaidMaintenance } from "../src/raid-jobs.ts";
import { noopTelemetry } from "@tiger/core/telemetry";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const SECRET = "synthetic-events-post-time-signing-key";

const GUILD = "200000000000000001";

const RAID_CHANNEL = "300000000000000002";

const OFFICER = "400000000000000002";

const RAIDER = "400000000000000011";

const BOT = "100000000000000001";

const OTHER = "400000000000000099";

const OFFICERS = "300000000000000009";

const NONCE_WINDOW = 5 * 60_000;

const BASE = Date.parse("2026-09-18T12:00:00.000Z");

const MINUTE = 60_000;

const HOUR = 3_600_000;

const START = "2026-09-21T01:00:00.000Z";

const END = "2026-09-21T03:00:00.000Z";

const iso = (ms: number) => new Date(ms).toISOString();

interface EventObjectLike {
  create(id: string, input: EventInput, creatorId: string, now: string, seriesId?: string, quiet?: boolean): Promise<EventChange>;
  read(): Promise<GuildEvent | null>;
  edit(input: EventInput, version: number, now: string): Promise<EventChange>;
  transition(status: "published" | "cancelled", now: string): Promise<EventChange>;
  signup(memberId: string, displayName: string, optionId: string | null, now: string): Promise<EventChange>;
  repostCard(): Promise<EventChange>;
  confirmCard(): Promise<EventChange>;
  remove(expectedVersion: number): Promise<EventRemoval>;
  wake(): Promise<void>;
  alarm(): Promise<void>;
}

interface StubStorage {
  readonly sql: EventSql;
  setAlarm(at: number): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
}

interface StubEnv {
  readonly DB: D1Database;
  readonly FORM_SECRET: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID: string;
  readonly PUBLIC_SITE_ORIGIN: string;
  readonly DISCORD_OFFICERS_CHANNEL_ID: string;
}

type EventObjectClass = new (ctx: { readonly storage: StubStorage }, env: StubEnv) => EventObjectLike;

async function loadEventObject(): Promise<EventObjectClass> {
  const loaded = await eventObjectModule();

  return Schema.decodeUnknownSync(Schema.Struct({ EventObject: Schema.declare((value): value is EventObjectClass => value instanceof Function) }))(loaded).EventObject;
}

interface SentMessage {
  readonly id: string;
  readonly channel: string;
  readonly content: string;
  readonly author: string;
  readonly nonce: string | null;
  readonly at: number;
  readonly body: unknown;
}

interface Gate {
  list: Promise<void> | null;
  post: Promise<void> | null;
  listStarted: () => void;
  postStarted: () => void;
  loseReplies: number;
  chatterAfterPost: number;
  missing: Set<string>;
  refuseNextPost: number | null;
  hideHistory: boolean;
  failNextAfterReadStatus: number | null;
  loseHeldPostReply: boolean;
  answerLostPost: () => void;
  readableHistory: boolean;
  dedupeNonce: boolean;
}

function discord() {
  const messages: SentMessage[] = [];
  const patches: string[] = [];
  const patchBodies: string[] = [];
  const postBodies: { readonly nonce: string | null; readonly enforce: boolean }[] = [];
  const reads: string[] = [];
  const threadMembers: string[] = [];
  const gate: Gate = { list: null, post: null, listStarted: () => {}, postStarted: () => {}, refuseNextPost: null, hideHistory: false, failNextAfterReadStatus: null, loseHeldPostReply: false, answerLostPost: () => {}, readableHistory: true, dedupeNonce: true, loseReplies: 0, chatterAfterPost: 0, missing: new Set() };
  let counter = 0;

  const snowflake = () => String(((BigInt(Date.now()) - 1420070400000n) << 22n) + BigInt(++counter));

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";
    const raw = Schema.decodeUnknownOption(Schema.String)(init?.body);
    const body: unknown = Option.isSome(raw) ? JSON.parse(raw.value) : null;
    const channel = /^\/channels\/(\d+)/u.exec(path)?.[1] ?? "";

    if (method === "GET" && path === "/users/@me") return Response.json({ id: BOT });

    if (method === "GET" && path === `/channels/${RAID_CHANNEL}`) return Response.json({ id: RAID_CHANNEL, guild_id: GUILD, type: 0, permission_overwrites: [] });

    if (method === "GET" && path === `/guilds/${GUILD}/roles`) return Response.json([{ id: GUILD, permissions: String((1n << 10n) | (gate.readableHistory ? 1n << 16n : 0n)) }]);

    if (method === "GET" && path === `/guilds/${GUILD}/members/${BOT}`) return Response.json({ user: { id: BOT }, roles: [] });

    if (method === "GET" && path.endsWith("/emojis")) return Response.json([{ id: "111111111111111111", name: "tt_warrior" }]);

    if (method === "GET" && path.endsWith("/messages")) {
      gate.listStarted();
      await gate.list;
      reads.push(`${channel}${url.search}`);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const after = url.searchParams.get("after");
      const before = url.searchParams.get("before");

      if (after !== null && gate.failNextAfterReadStatus !== null) {
        const status = gate.failNextAfterReadStatus;
        gate.failNextAfterReadStatus = null;

        return new Response(JSON.stringify({ message: "Read failed" }), { status });
      }

      const visible = gate.hideHistory ? [] : messages.filter(message => message.channel === channel && !gate.missing.has(message.id));

      const history = after !== null
        ? visible.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit).reverse()
        : visible.filter(message => before === null || BigInt(message.id) < BigInt(before)).reverse().slice(0, limit);

      return Response.json(history.map(message => ({ id: message.id, content: message.content, author: { id: message.author } })));
    }

    if (method === "POST" && path.endsWith("/messages")) {
      gate.postStarted();

      if (channel === RAID_CHANNEL) await gate.post;
      const sent = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String), nonce: Schema.optional(Schema.String), enforce_nonce: Schema.optional(Schema.Boolean) }))(body);

      if (channel === RAID_CHANNEL) postBodies.push({ nonce: sent.nonce ?? null, enforce: sent.enforce_nonce === true });

      if (gate.refuseNextPost !== null) {
        const status = gate.refuseNextPost;

        gate.refuseNextPost = null;

        return new Response(JSON.stringify({ message: "Missing Permissions", code: 50013 }), { status });
      }

      const twin = gate.dedupeNonce && sent.enforce_nonce === true ? messages.find(message => message.channel === channel && message.nonce === (sent.nonce ?? null) && Date.now() - message.at <= NONCE_WINDOW) : undefined;
      const message = twin ?? { id: snowflake(), channel, content: sent.content ?? "", author: BOT, nonce: sent.nonce ?? null, at: Date.now(), body };

      if (twin === undefined) {
        messages.push(message);
        chatter(channel, gate.chatterAfterPost);
      }

      if (gate.loseHeldPostReply) {
        gate.loseHeldPostReply = false;

        return new Promise<Response>(resolve => { gate.answerLostPost = () => { resolve(Response.json({ id: message.id })); }; });
      }

      if (gate.loseReplies > 0) {
        gate.loseReplies -= 1;

        return new Response(null, { status: 503 });
      }

      return Response.json({ id: message.id });
    }

    if (method === "DELETE") {
      if (path.includes("/thread-members/")) threadMembers.push(`DELETE ${path}`);

      return new Response(null, { status: 204 });
    }

    if (method === "PATCH" && gate.missing.has(path.split("/").at(-1) ?? "")) return Response.json({ message: "Unknown Message", code: 10008 }, { status: 404 });

    if (method === "PATCH") {
      patches.push(path);
      patchBodies.push(Option.isSome(raw) ? raw.value : "");

      return Response.json({ id: channel });
    }

    if (method === "GET" && /\/messages\/\d+$/u.test(path)) return Response.json({ id: path.split("/").at(-1) });

    if (method === "POST" && path.endsWith("/threads")) return Response.json({ id: String(700000000000000000n + BigInt(++counter)) });

    if (method === "PUT") {
      if (path.includes("/thread-members/")) threadMembers.push(`PUT ${path}`);

      return new Response(null, { status: 204 });
    }

    throw new Error(`Unexpected Discord call: ${method} ${path}`);
  };

  function hold(kind: "list" | "post") {
    let release = () => {};

    let begun = () => {};

    const started = new Promise<void>(resolve => { begun = resolve; });

    gate[kind] = new Promise<void>(resolve => { release = () => { gate[kind] = null; resolve(); }; });

    if (kind === "list") gate.listStarted = begun;

    if (kind === "post") gate.postStarted = begun;

    return { started, release };
  }

  function chatter(channel: string, count: number): void {
    for (let index = 0; index < count; index++) messages.push({ id: snowflake(), channel, content: `chat ${index}`, author: OTHER, nonce: null, at: Date.now(), body: null });
  }

  return { messages, patches, patchBodies, postBodies, reads, threadMembers, gate, transport, hold, chatter };
}

function raidInput(publishAt: number | null = null, optional = true): EventInput {
  return decodeEventInput({
    kind: "raid", title: "Hyjal Summit", startsAt: START, endsAt: END, timeZone: "America/Chicago", channelId: RAID_CHANNEL, status: "published",
    capacity: 20, options: roleOptions({ tank: 2, healer: 5, dps: 13 }), reminderMinutes: [], publishAt: publishAt === null ? null : iso(publishAt), optional,
  });
}

const raidRow = Schema.Struct({ id: Schema.Finite, status: Schema.String, event_version: Schema.NullOr(Schema.Finite), starts_at: Schema.String, held_until: Schema.NullOr(Schema.String) });

async function world(t: TestContext) {
  const EventObject = await loadEventObject();
  const { database, d1 } = openMigratedDatabase();
  const remote = discord();
  const env = { DB: d1, FORM_SECRET: SECRET, DISCORD_BOT_TOKEN: "synthetic-bot-token", DISCORD_GUILD_ID: GUILD, PUBLIC_SITE_ORIGIN: "https://events.example", DISCORD_OFFICERS_CHANNEL_ID: OFFICERS };

  t.mock.timers.enable({ apis: ["Date"], now: BASE });
  t.mock.method(globalThis, "fetch", remote.transport);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider', 'raider', '[]', ?)").run(RAIDER, iso(BASE));
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Tank', 'Alt', 'Warrior', 'Protection', 'tank', 1)").run(RAIDER);
  let made = 0;

  return {
    database, d1, remote,
    raid() {
      const id = (0xabc000000000 + ++made).toString(16).padStart(16, "0");
      let alarm: number | null = null;
      const storage: StubStorage = { sql: sqliteEventSql(), setAlarm: async at => { alarm = at; }, getAlarm: async () => alarm, deleteAlarm: async () => { alarm = null; } };
      const object = new EventObject({ storage }, env);

      return {
        id, object, sql: storage.sql,
        restart: (): EventObjectLike => new EventObject({ storage }, env),
        row: () => {
          const found = database.prepare("SELECT id, status, event_version, starts_at, held_until FROM raids WHERE event_id = ?").get(id);

          return found === undefined ? undefined : Schema.decodeUnknownSync(raidRow)(found);
        },
        alarm: () => alarm,
        forgetTemplate: () => storage.sql.exec("DELETE FROM event_posts WHERE job_key = 'card-template'"),
        async fire(): Promise<void> {
          assert.ok(alarm !== null, "an alarm is waiting");
          t.mock.timers.setTime(Math.max(alarm, Date.now()));
          alarm = null;
          await object.alarm();
        },
      };
    },
    now: () => iso(Date.now()),
    at: (ms: number) => t.mock.timers.setTime(ms),
  };
}

const saved = async (object: EventObjectLike): Promise<typeof eventSnapshotSchema.Type> => decodeEventSnapshot(await object.read());

const cards = (messages: readonly SentMessage[]) => messages.filter(message => message.channel === RAID_CHANNEL && message.author === BOT);

test("a held raid has its raid record at once, held until its card is posted, and the first card clears the hold", async t => {
  const w = await world(t);
  const { id, object, row, alarm, fire } = w.raid();
  const postAt = BASE + 20 * MINUTE;

  await object.create(id, raidInput(postAt), OFFICER, w.now());
  assert.equal(alarm(), BASE + 1_000, "creation arms the first pass");
  assert.equal(row()?.status, "planned", "the raid record exists from the start: officers plan with it");
  assert.equal(row()?.held_until, iso(postAt), "and it is held until its first card is posted");

  for (const next of [BASE + 301_000, BASE + 601_000, BASE + 901_000, postAt]) {
    await fire();
    assert.equal(alarm(), next);
    assert.equal(w.remote.messages.length, 0, "no card before the post time");
    assert.equal(row()?.held_until, iso(postAt), "still held");
    assert.equal((await saved(object)).cardPosted, false);
  }

  await fire();
  assert.equal(cards(w.remote.messages).length, 1, "one card at the post time");
  const firstCard = JSON.stringify(cards(w.remote.messages)[0]?.body);

  assert.match(firstCard, /Optional run/u);
  assert.equal((await saved(object)).cardPosted, true);
  assert.equal(row()?.status, "planned");
  assert.equal(row()?.held_until, null, "the first card ends the hold");
  assert.equal(row()?.event_version, (await saved(object)).version);

  for (let pass = 0; pass < 3; pass++) {
    w.at(Date.now() + 5 * MINUTE);
    await object.wake();
  }

  assert.equal(cards(w.remote.messages).length, 1, "later passes post no second card");

  const cancelled = await object.transition("cancelled", w.now());

  assert.ok("event" in cancelled);
  assert.equal(row()?.status, "cancelled");
  assert.equal(row()?.event_version, cancelled.event.version);
});

test("an alarm that comes late posts the card once, however often the object wakes", async t => {
  const w = await world(t);
  const { id, object, row } = w.raid();
  const postAt = BASE + HOUR;

  await object.create(id, raidInput(postAt), OFFICER, w.now());
  w.at(postAt + 4 * HOUR);
  await Promise.all([object.wake(), object.wake(), object.alarm()]);
  assert.equal(cards(w.remote.messages).length, 1, "the post time passed while the object was idle: one card");
  assert.equal(row()?.status, "planned");

  await object.wake();
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1, "repeated wakes post once");

  const joined = await object.signup(RAIDER, "Raider", "tank", w.now());

  assert.ok("event" in joined, "signups are open once the card is posted");
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1);
  assert.equal(Number(w.database.prepare("SELECT COUNT(*) AS n FROM signups WHERE raid_id = ?").get(row()?.id ?? 0)?.["n"]), 1, "the signup reaches the raid record");
});

test("a post time that is added while the delivery reads Discord history stops the first card, and the raid record is held at once", async t => {
  const w = await world(t);
  const { id, object, row, alarm, fire } = w.raid();
  const input = raidInput();
  const created = await object.create(id, input, OFFICER, w.now());

  assert.ok("event" in created);
  assert.equal(row()?.held_until, null, "a raid with no post time is not held");
  const reading = w.remote.hold("list");
  const delivery = object.wake();

  await reading.started;
  const edited = await object.edit({ ...input, publishAt: iso(BASE + HOUR) }, created.event.version, w.now());

  assert.ok("event" in edited, "the edit lands before the post starts, so it holds the card");
  assert.equal(row()?.held_until, iso(BASE + HOUR), "the raid record that existed before is held now");
  reading.release();
  await assert.rejects(delivery, /delivery state changed/u);
  assert.equal(w.remote.messages.length, 0, "no card is sent early");

  await fire();
  assert.equal(w.remote.messages.length, 0, "the next pass holds the card");
  assert.equal(alarm(), Date.now() + 5 * MINUTE, "the held card re-arms every five minutes");
  w.at(BASE + HOUR);
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1, "the card is posted at the new post time");
  assert.equal(row()?.status, "planned");
  assert.equal(row()?.held_until, null);
});

test("a post time edit that arrives while the post is on its way is refused, and the one card is the only card", async t => {
  const w = await world(t);
  const { id, object } = w.raid();
  const input = raidInput();
  const created = await object.create(id, input, OFFICER, w.now());

  assert.ok("event" in created);
  const posting = w.remote.hold("post");
  const delivery = object.wake();

  await posting.started;
  const edited = await object.edit({ ...input, publishAt: iso(BASE + HOUR) }, created.event.version, w.now());

  assert.deepEqual(edited, { error: "The event card is being posted. Try again in a moment.", status: 409 });
  posting.release();
  await delivery;
  assert.equal(cards(w.remote.messages).length, 1);
  assert.equal((await saved(object)).publishAt, null);
  assert.equal((await saved(object)).cardPosted, true);
});

test("an edit before the card is posted moves the post time, and the card waits for the new time", async t => {
  const w = await world(t);
  const { id, object } = w.raid();
  const created = await object.create(id, raidInput(BASE + HOUR), OFFICER, w.now());

  assert.ok("event" in created);
  const moved = await object.edit(raidInput(BASE + 2 * HOUR), created.event.version, w.now());

  assert.ok("event" in moved);
  w.at(BASE + HOUR + MINUTE);
  await object.wake();
  assert.equal(w.remote.messages.length, 0, "the old post time no longer posts");
  w.at(BASE + 2 * HOUR);
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1);

  const late = await object.edit(raidInput(BASE + 3 * HOUR), moved.event.version, w.now());

  assert.deepEqual(late, { error: "The post time cannot change after the event card was sent.", status: 409 });
});

const nudgeEnv = (d1: Awaited<ReturnType<typeof world>>["d1"]) => ({ DB: d1, DISCORD_BOT_TOKEN: "synthetic-bot-token", FORM_SECRET: SECRET });

function directMessages() {
  const recipients: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.endsWith("/users/@me/channels")) {
      recipients.push(Schema.decodeUnknownSync(Schema.Struct({ recipient_id: Schema.String }))(JSON.parse(String(init?.body))).recipient_id);

      return Response.json({ id: "800000000000000001" });
    }

    return Response.json({ id: "900000000000000099" });
  };

  return { recipients, transport };
}

test("a raid that is held after it was made gets no reminder until its card is posted, and a cancelled one never does", async t => {
  const w = await world(t);
  const opens = Date.parse("2026-09-20T01:00:00.000Z");

  const control = w.raid();

  await control.object.create(control.id, raidInput(), OFFICER, w.now());
  await control.object.wake();
  assert.equal(control.row()?.status, "planned");
  w.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, 1, 'in', ?)").run(control.row()?.id ?? 0, RAIDER, w.now());
  w.at(opens);
  const asked = directMessages();

  assert.equal(await run(nudgeEnv(w.d1), runSignupReminders(nudgeEnv(w.d1), iso(opens), withDiscordGlobalLimit(asked.transport, createDiscordGlobalLimit()))), 1, "the job reaches a raid that has its record");
  assert.deepEqual(asked.recipients, [RAIDER]);
  await control.object.transition("cancelled", w.now());
  assert.equal(control.row()?.status, "cancelled");

  const { id, object, row } = w.raid();
  const input = raidInput();
  const made = await object.create(id, input, OFFICER, w.now());

  assert.ok("event" in made);
  assert.equal(row()?.held_until, null, "the raid record exists and is not held yet");
  w.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, 1, 'in', ?)").run(row()?.id ?? 0, RAIDER, w.now());
  const held = await object.edit({ ...input, publishAt: iso(opens + 12 * HOUR) }, made.event.version, w.now());

  assert.ok("event" in held, "a post time can be added while the card is not posted");
  assert.equal(row()?.held_until, iso(opens + 12 * HOUR), "the record that existed is held now");

  const quiet = directMessages();

  assert.equal(await run(nudgeEnv(w.d1), runSignupReminders(nudgeEnv(w.d1), iso(opens), withDiscordGlobalLimit(quiet.transport, createDiscordGlobalLimit()))), 0, "no DM for a raid that members cannot see");
  assert.deepEqual(quiet.recipients, []);

  w.at(opens + 12 * HOUR);
  await object.wake();
  assert.equal(row()?.held_until, null);
  const later = directMessages();

  assert.equal(await run(nudgeEnv(w.d1), runSignupReminders(nudgeEnv(w.d1), iso(opens + 12 * HOUR), withDiscordGlobalLimit(later.transport, createDiscordGlobalLimit()))), 1);
  assert.deepEqual(later.recipients, [RAIDER]);

  const cancelled = w.raid();
  const again = await cancelled.object.create(cancelled.id, raidInput(opens + 20 * HOUR), OFFICER, w.now());

  assert.ok("event" in again);
  await cancelled.object.transition("cancelled", w.now());
  await cancelled.object.wake();
  assert.equal(cancelled.row()?.status, "cancelled");
  assert.equal(cancelled.row()?.held_until, iso(opens + 20 * HOUR), "never posted, so still held");
  assert.equal(cards(w.remote.messages).length, 2, "the control card and the second card: none for the cancelled raid");
});

test("signups need the receipt of the first card: not the clock, not a failed post, not a cleared post time", async t => {
  const w = await world(t);
  const { id, object, row, fire } = w.raid();
  const postAt = BASE + HOUR;
  const created = await object.create(id, raidInput(postAt), OFFICER, w.now());

  assert.ok("event" in created);
  const early = await object.signup(RAIDER, "Raider", "tank", w.now());

  assert.deepEqual(early, { error: "Signups are closed.", status: 409 }, "held: no signup before the post time");

  w.at(postAt);
  w.remote.gate.refuseNextPost = 403;
  await assert.rejects(object.wake());
  assert.equal((await saved(object)).cardPosted, false);
  assert.deepEqual(await object.signup(RAIDER, "Raider", "tank", w.now()), { error: "Signups are closed.", status: 409 }, "the time is past, but no card is posted: still closed");
  assert.equal(row()?.held_until, iso(postAt), "and the raid is still held");

  const current = await saved(object);
  const cleared = await object.edit({ ...raidInput(), publishAt: null }, current.version, w.now());

  assert.ok("event" in cleared);
  assert.equal(cleared.event.publishAt, w.now(), "a cleared post time becomes the moment of the edit: the card follows at once");
  assert.deepEqual(await object.signup(RAIDER, "Raider", "tank", w.now()), { error: "Signups are closed.", status: 409 }, "cleared, but the card is not in Discord yet");
  assert.equal(row()?.held_until, w.now(), "the raid is held until its card is posted");

  await fire();
  assert.equal(cards(w.remote.messages).length, 1);
  assert.equal(row()?.held_until, null);
  assert.ok("event" in await object.signup(RAIDER, "Raider", "tank", w.now()), "the card is posted: signups open");
});

test("a post that Discord refuses ends its attempt, so the post time can change and the next try posts", async t => {
  const w = await world(t);
  const { id, object, row, alarm, fire } = w.raid();
  const input = raidInput();
  const created = await object.create(id, input, OFFICER, w.now());

  assert.ok("event" in created);
  w.remote.gate.refuseNextPost = 403;
  await assert.rejects(object.wake());
  assert.equal(alarm(), Date.now() + MINUTE, "the next try is in a minute");
  assert.equal(w.remote.messages.length, 0, "Discord made no card");
  assert.equal(row()?.status, "planned", "a Discord outage leaves the new raid with its record: the schedule, the roster and the review find it");

  const moved = await object.edit({ ...input, publishAt: iso(BASE + 2 * HOUR) }, created.event.version, w.now());

  assert.ok("event" in moved, "a refused post leaves no mark that blocks the edit");
  await fire();
  assert.equal(w.remote.messages.length, 0, "the card waits for the new post time");
  w.at(BASE + 2 * HOUR);
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1);
  assert.equal((await saved(object)).cardPosted, true);
});

const officerNotes = (messages: readonly SentMessage[]) => messages.filter(message => message.channel === OFFICERS);

const noteBody = Schema.Struct({ content: Schema.optional(Schema.String), embeds: Schema.optional(Schema.Array(Schema.Struct({ title: Schema.String, description: Schema.String }))),
  components: Schema.optional(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String, style: Schema.Finite, custom_id: Schema.String })) }))) });

const cardBody = Schema.Struct({ content: Schema.optional(Schema.String), allowed_mentions: Schema.optional(Schema.Struct({ parse: Schema.Array(Schema.String) })) });

test("a lost reply is recovered at once by a repeat with the same nonce: one card, no note to the officers", async t => {
  const w = await world(t);
  const { id, object, row } = w.raid();

  await object.create(id, raidInput(), OFFICER, w.now());
  w.remote.gate.loseReplies = 1;
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1, "Discord made one card");
  assert.equal(w.remote.postBodies.length, 2, "the object posted twice");
  assert.equal(w.remote.postBodies[0]?.nonce, w.remote.postBodies[1]?.nonce, "with one nonce");
  assert.ok(w.remote.postBodies.every(post => post.enforce));
  assert.equal((await saved(object)).cardPosted, true, "the answer of the repeat is the receipt");
  assert.equal(row()?.held_until, null);
  assert.equal(officerNotes(w.remote.messages).length, 0);
});

test("durable scan finds a unique card when every answer is lost", async t => {
  const w = await world(t);
  const { id, object, row } = w.raid();

  await object.create(id, raidInput(), OFFICER, w.now());
  w.remote.gate.loseReplies = 3;
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1);
  assert.equal(w.remote.postBodies.length, 3);
  assert.equal((await saved(object)).cardPosted, true, "the durable scan found the card");
  assert.equal(row()?.held_until, null);
  assert.equal(officerNotes(w.remote.messages).length, 0);
});

test("durable scan flags duplicate cards for officers instead of picking one silently", async t => {
  const w = await world(t);
  const { id, object } = w.raid();

  await object.create(id, raidInput(), OFFICER, w.now());
  w.remote.gate.dedupeNonce = false;
  w.remote.gate.loseReplies = 3;
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 3);
  assert.equal((await saved(object)).cardPosted, false);
  assert.equal((await object.read())?.cardUnconfirmed, true, "multiple matching cards are never accepted silently");
  assert.equal(officerNotes(w.remote.messages).length, 1);
});

test("with no answer and no card in the history (no read access), the bot posts no second card, tells the officers once, and blocks nothing", async t => {
  const w = await world(t);
  const { id, object, row, alarm } = w.raid();
  const input = raidInput();
  const created = await object.create(id, input, OFFICER, w.now());

  assert.ok("event" in created);
  w.remote.gate.loseReplies = 3;
  w.remote.gate.hideHistory = true;
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1, "Discord made the one card");
  assert.equal(w.remote.postBodies.length, 3, "three tries with one nonce, then no more");
  const after = await saved(object);

  assert.equal(after.cardPosted, false);
  assert.equal((await object.read())?.cardUnconfirmed, true);
  assert.notEqual(row()?.held_until, null, "the raid stays held: members cannot sign up for a card nobody confirmed");

  const notes = officerNotes(w.remote.messages);

  assert.equal(notes.length, 1, "one note to the officers");
  const note = Schema.decodeUnknownSync(noteBody)(notes[0]?.body);

  assert.equal(note.embeds?.[0]?.title, "Check signup card · Hyjal Summit");
  assert.match(note.embeds?.[0]?.description ?? "", new RegExp(`^Discord did not confirm the signup card for \\*\\*Hyjal Summit\\*\\* \\(<t:${Date.parse(START) / 1_000}:F>\\)\\. Check <#${RAID_CHANNEL}>, then pick one button below\\.$`, "u"));
  assert.deepEqual(note.components?.[0]?.components.map(button => [button.label, button.style]), [["Repost card", 1], ["Card is in the channel", 2]]);
  assert.ok(note.components?.[0]?.components.every(button => button.custom_id.startsWith("tiger-team:command:event:")));

  for (const minutes of [1, 6, 12, 40]) {
    w.at(BASE + minutes * MINUTE);
    await object.wake();
  }

  assert.equal(w.remote.postBodies.length, 3, "no second post, so no second @here");
  assert.equal(cards(w.remote.messages).length, 1);
  assert.equal(officerNotes(w.remote.messages).length, 1, "and no second note");
  assert.ok((alarm() ?? 0) >= Date.now() + 60_000, "no tight retry loop");

  const moved = await object.edit({ ...input, title: "Hyjal Summit Heroic", publishAt: iso(BASE + 3 * HOUR) }, after.version, w.now());

  assert.ok("event" in moved, "an edit of an unconfirmed raid changes the record");
  await object.wake();
  const cancelled = await object.transition("cancelled", w.now());

  assert.ok("event" in cancelled);
  await object.wake();
  assert.equal(row()?.status, "cancelled");
  const text = officerNotes(w.remote.messages).map(message => (Schema.decodeUnknownSync(noteBody)(message.body).content ?? "").replace(/ \u2060[\u200B\u200C]+$/u, ""));

  assert.match(text[1] ?? "", /^Hyjal Summit Heroic changed\. I could not confirm its signup card\. If a card is in <#300000000000000002>, change it by hand\.$/u);
  assert.match(text[2] ?? "", /is cancelled\. I could not confirm its signup card\. If a card is in <#300000000000000002>, remove it by hand\.$/u);
  assert.equal(w.remote.postBodies.length, 3, "still no second card");
  assert.deepEqual(await object.remove(cancelled.event.version), { removed: true }, "a delete is not blocked either");
});

test("postCard recovers a buried card past 100 newer messages without restart via durable forward scan", async t => {
  const w = await world(t);
  const { id, object, sql } = w.raid();
  const input = raidInput();
  const created = await object.create(id, input, OFFICER, w.now());

  assert.ok("event" in created);
  w.remote.chatter(RAID_CHANNEL, 5);
  w.remote.gate.loseReplies = 3;
  w.remote.gate.chatterAfterPost = 130;
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1, "no duplicate card is posted");
  assert.equal((await saved(object)).cardPosted, true, "buried card is recovered without restart");
  assert.equal((await object.read())?.cardUnconfirmed, undefined, "officers are not asked when durable scan confirms the card");
  assert.equal(officerNotes(w.remote.messages).length, 0);
  assert.ok(w.remote.reads.filter(read => read.startsWith(RAID_CHANNEL)).every(read => !read.includes("before=")), "the bot never pages back through the history");
  assert.ok(w.remote.reads.some(read => read.startsWith(`${RAID_CHANNEL}?limit=100&after=`)), "recovery paged forward from the saved cursor");
  assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM event_post_attempts").toArray()[0]?.n, 0);
});

test("postCard resumes a multi-pass buried scan without restart", async t => {
  const w = await world(t);
  const { id, object, sql } = w.raid();

  w.remote.chatter(RAID_CHANNEL, 3);
  await object.create(id, raidInput(), OFFICER, w.now());
  w.remote.gate.loseReplies = 3;
  w.remote.gate.chatterAfterPost = 1050;
  await assert.rejects(object.wake(), /page limit/u);
  assert.equal((await object.read())?.cardUnconfirmed, undefined, "incomplete scan does not falsely mark unconfirmed");
  assert.equal(officerNotes(w.remote.messages).length, 0);
  assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM event_post_attempts WHERE scan_after IS NOT NULL AND scan_match_id IS NOT NULL").toArray()[0]?.n, 1);

  w.remote.gate.chatterAfterPost = 0;
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1);
  assert.equal(w.remote.postBodies.length, 3, "resumed recovery never sends a fourth post");
  assert.equal((await saved(object)).cardPosted, true);
  assert.equal((await object.read())?.cardUnconfirmed, undefined);
  assert.equal(officerNotes(w.remote.messages).length, 0);
  assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM event_post_attempts").toArray()[0]?.n, 0);
});

test("postCard refuses an unreadable exact 100-message boundary match without restart", async t => {
  const w = await world(t);
  const { id, object } = w.raid();

  w.remote.chatter(RAID_CHANNEL, 2);
  await object.create(id, raidInput(), OFFICER, w.now());
  w.remote.gate.loseReplies = 3;
  w.remote.gate.chatterAfterPost = 99;
  w.remote.gate.readableHistory = false;
  await object.wake();
  assert.equal((await saved(object)).cardPosted, false);
  assert.equal((await object.read())?.cardUnconfirmed, true);
  assert.equal(w.remote.messages.filter(message => message.channel === OFFICERS && message.author === BOT).length, 1);
});

test("postCard preserves the open attempt when the recovery read returns a non-access 400", async t => {
  const w = await world(t);
  const { id, object, sql } = w.raid();

  w.remote.chatter(RAID_CHANNEL, 2);
  await object.create(id, raidInput(), OFFICER, w.now());
  w.remote.gate.loseReplies = 3;
  w.remote.gate.failNextAfterReadStatus = 400;
  await assert.rejects(object.wake());
  assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM event_post_attempts").toArray()[0]?.n, 1, "attempt stays open so next wake recovers instead of reposting");
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1);
  assert.equal(w.remote.postBodies.length, 3);
  assert.equal((await saved(object)).cardPosted, true);
});

test("a card post that this object did not finish is never sent again by itself", async t => {
  const w = await world(t);
  const { id, object, restart } = w.raid();

  await object.create(id, raidInput(), OFFICER, w.now());
  const posting = w.remote.hold("post");

  const lost = object.wake().catch(() => undefined);

  await posting.started;
  const next = restart();

  await next.wake();
  assert.equal(cards(w.remote.messages).length, 0, "no second post was made");
  assert.equal((await next.read())?.cardUnconfirmed, true, "the new object found no card, and asked the officers");
  assert.equal(officerNotes(w.remote.messages).length, 1);

  posting.release();
  await lost;
});

test("flush stale card recovery routes new attempts through shared forward cursor pagination past 100 newer messages", async t => {
  const w = await world(t);
  const { id, object, restart, sql } = w.raid();

  w.remote.chatter(RAID_CHANNEL, 5);
  await object.create(id, raidInput(), OFFICER, w.now());
  const posting = w.remote.hold("post");
  w.remote.gate.chatterAfterPost = 130;
  w.remote.gate.loseHeldPostReply = true;

  const lost = object.wake().catch(() => undefined);

  await posting.started;
  posting.release();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(cards(w.remote.messages).length, 1, "first card was accepted before eviction");
  w.remote.gate.chatterAfterPost = 0;

  const next = restart();
  await next.wake();
  assert.equal(cards(w.remote.messages).length, 1, "no second card is posted");
  assert.equal((await saved(next)).cardPosted, true, "stale card buried under 130 messages is recovered");
  assert.equal((await next.read())?.cardUnconfirmed, undefined, "recovered card is confirmed, not flagged for officers");
  assert.equal(officerNotes(w.remote.messages).length, 0);
  assert.ok(w.remote.reads.some(read => read.startsWith(`${RAID_CHANNEL}?limit=100&after=`)), "recovery used durable forward cursor");
  assert.equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM event_post_attempts").toArray()[0]?.n, 0);

  w.remote.gate.answerLostPost();
  await lost;
});

test("flush stale card recovery marks unconfirmed when READ_MESSAGE_HISTORY is revoked on an exact 100-message boundary", async t => {
  const w = await world(t);
  const { id, object, restart } = w.raid();

  w.remote.chatter(RAID_CHANNEL, 2);
  await object.create(id, raidInput(), OFFICER, w.now());
  const posting = w.remote.hold("post");
  w.remote.gate.chatterAfterPost = 99;
  w.remote.gate.loseHeldPostReply = true;

  const lost = object.wake().catch(() => undefined);

  await posting.started;
  posting.release();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(cards(w.remote.messages).length, 1);
  w.remote.gate.chatterAfterPost = 0;
  w.remote.gate.readableHistory = false;

  const next = restart();
  await next.wake();
  assert.equal(cards(w.remote.messages).length, 1, "no second card is posted");
  assert.equal((await saved(next)).cardPosted, false, "match is not accepted without readable history");
  assert.equal((await next.read())?.cardUnconfirmed, true);

  w.remote.gate.answerLostPost();
  await lost;
});

test("flush stale card recovery preserves legacy safety when card-attempt exists without event_post_attempts", async t => {
  const w = await world(t);
  const { id, object, restart, sql } = w.raid();

  await object.create(id, raidInput(), OFFICER, w.now());
  sql.exec("INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?)", `event:${id}:card-attempt`, String(Date.now()));
  w.remote.chatter(RAID_CHANNEL, 130);

  const next = restart();
  await next.wake();
  assert.equal(cards(w.remote.messages).length, 0, "legacy stale card never resends");
  assert.equal((await next.read())?.cardUnconfirmed, true);
  assert.equal(w.remote.reads.filter(read => read.startsWith(RAID_CHANNEL) && read.includes("after=")).length, 0, "legacy stale card stays on one bounded check");
});

async function unconfirmed(t: TestContext) {
  const w = await world(t);
  const raid = w.raid();

  w.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER, iso(BASE));
  await raid.object.create(raid.id, raidInput(), OFFICER, w.now());
  w.remote.gate.loseReplies = 3;
  w.remote.gate.hideHistory = true;
  await raid.object.wake();
  assert.equal((await raid.object.read())?.cardUnconfirmed, true);
  const buttons = Schema.decodeUnknownSync(noteBody)(officerNotes(w.remote.messages)[0]?.body).components?.[0]?.components ?? assert.fail("no buttons");
  const [repost, inChannel] = buttons.map(button => button.custom_id);

  const press = async (customId: string, member: string) => {
    const { prepareEventComponent } = await import("../src/events.ts");
    const roles = member === OFFICER ? ["600000000000000001"] : [];

    const transport: typeof fetch = async input => {
      const path = new URL(String(input)).pathname.replace("/api/v10", "");
      const user = /\/members\/(\d+)$/u.exec(path)?.[1];

      if (user !== undefined) return Response.json({ user: { id: user, username: "Member" }, roles });

      if (path === `/guilds/${GUILD}`) return Response.json({ owner_id: "400000000000000099" });

      throw new Error(`Unexpected path ${path}`);
    };

    const env: WithDb<EventAppEnv> = { DB: w.d1, FORM_SECRET: SECRET, DISCORD_GUILD_ID: GUILD, DISCORD_BOT_TOKEN: "synthetic-bot-token", PUBLIC_SITE_ORIGIN: "https://events.example", DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: "600000000000000001" }),
      DISCORD_APPLICATION_ID: BOT, DISCORD_CLIENT_SECRET: "synthetic-client-secret", ASSETS: { async fetch() { return new Response("private event app"); } },
      EVENT_OBJECT: { getByName: name => name === raid.id ? raid.object : assert.fail("another event") } };

    const answer = await runPrepared(env, prepareEventComponent({ id: "1", type: 3, actorId: member, token: "t", channelId: OFFICERS, customId, values: new Map(), selectedValues: [], messageId: "5" }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), w.now()));

    return Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Finite, data: Schema.Struct({ content: Schema.String, components: Schema.optional(Schema.Array(Schema.Unknown)) }) }))(await (answer ?? assert.fail("not handled")).json());
  };

  return { w, raid, repost: repost ?? "", inChannel: inChannel ?? "", press };
}

test("button Card is in the channel: it finds the card, marks the raid posted, and a second press does nothing", async t => {
  const { w, raid, inChannel, press } = await unconfirmed(t);

  assert.match((await press(inChannel, RAIDER)).data.content, /Only an officer or the GM can use this button\./u, "a raider cannot press it");

  const missing = await press(inChannel, OFFICER);

  assert.equal(missing.type, 4, "an ephemeral reply");
  assert.equal(missing.data.content, `I do not see a card for Hyjal Summit in <#${RAID_CHANNEL}>. Press Repost card to post one.`);
  assert.equal((await raid.object.read())?.cardUnconfirmed, true, "nothing changed");

  w.remote.gate.hideHistory = false;
  const found = await press(inChannel, OFFICER);

  assert.equal(found.type, 7, "the note is edited");
  assert.equal(found.data.content, `Confirmed in <#${RAID_CHANNEL}> by <@${OFFICER}>. Signups are open.`);
  assert.deepEqual(found.data.components, [], "the buttons are gone");
  assert.equal((await saved(raid.object)).cardPosted, true);
  assert.equal(raid.row()?.held_until, null);
  assert.ok("event" in await raid.object.signup(RAIDER, "Raider", "tank", w.now()), "signups are open");

  const again = await press(inChannel, OFFICER);

  assert.equal(again.type, 4);
  assert.match(again.data.content, /is posted already\. Nothing changed\.$/u);
  assert.equal(cards(w.remote.messages).length, 1, "no new card");
});

test("button Repost card: posts one new card, marks the raid posted, and a second press does nothing", async t => {
  const { w, raid, repost, press } = await unconfirmed(t);

  w.at(BASE + 30 * MINUTE);
  const posted = await press(repost, OFFICER);

  assert.equal(posted.type, 7);
  assert.equal(posted.data.content, `Signup card posted in <#${RAID_CHANNEL}> by <@${OFFICER}>.`);
  assert.deepEqual(posted.data.components, []);
  assert.equal((await saved(raid.object)).cardPosted, true);
  assert.equal(raid.row()?.held_until, null);
  const count = cards(w.remote.messages).length;

  assert.equal(count, 2, "the card that Discord made before, and the new one that the officer asked for");
  assert.match((await press(repost, OFFICER)).data.content, /is posted already\. Nothing changed\.$/u);
  assert.equal(cards(w.remote.messages).length, count, "a second press posts nothing");
});

test("button Repost card does not copy a card that the history shows: the existing card is kept", async t => {
  const { w, raid, repost, press } = await unconfirmed(t);

  w.remote.gate.hideHistory = false;
  const posted = await press(repost, OFFICER);

  assert.equal(posted.type, 7);
  assert.equal((await saved(raid.object)).cardPosted, true);
  assert.equal(cards(w.remote.messages).length, 1, "the post finds the card of the bot by its marker: no second card, no second @here");
});

test("the first card of a held raid pings @here at any hour, also when the post is late, and a later card never pings again", async t => {
  const w = await world(t);
  const hours = ["2026-09-20T04:00:00.000Z", "2026-09-20T12:59:00.000Z", "2026-09-20T13:00:00.000Z"];

  for (const [index, at] of hours.entries()) {
    const { id, object } = w.raid();
    const postAt = Date.parse(at);

    w.at(BASE);
    await object.create(id, raidInput(postAt), OFFICER, w.now());
    w.at(postAt);
    await object.wake();
    const card = Schema.decodeUnknownSync(cardBody)(cards(w.remote.messages)[index]?.body);

    assert.ok(card.allowed_mentions?.parse.includes("everyone"), `${at}: the first card pings`);
    assert.ok((card.content ?? "").includes("@here"), at);
  }

  const late = w.raid();

  w.at(BASE);
  await late.object.create(late.id, raidInput(Date.parse("2026-09-19T20:00:00.000Z")), OFFICER, w.now());
  w.at(Date.parse("2026-09-20T03:30:00.000Z"));
  await late.object.wake();
  assert.ok(Schema.decodeUnknownSync(cardBody)(cards(w.remote.messages)[hours.length]?.body).allowed_mentions?.parse.includes("everyone"), "a late card pings");
});

test("a card message that is gone leaves the raid posted: a close-signups update posts the card again, and a refused repost is repaired on the next pass", async t => {
  const w = await world(t);
  const { id, object, row } = w.raid();

  await object.create(id, raidInput(), OFFICER, w.now());
  await object.wake();
  const first = cards(w.remote.messages)[0]?.id ?? assert.fail("no card");

  assert.equal((await saved(object)).cardPosted, true);

  w.remote.gate.missing.add(first);
  w.at(Date.parse(START) + MINUTE);
  w.remote.gate.refuseNextPost = 403;
  await assert.rejects(object.wake());
  assert.equal((await saved(object)).cardPosted, true, "a gone message does not undo posted");
  assert.equal(row()?.held_until, null, "the raid is not held again");
  assert.deepEqual(await object.signup(RAIDER, "Raider", "tank", w.now()), { error: "Signups are closed.", status: 409 }, "closed by the clock, not by a new hold");

  await object.wake();
  assert.equal(cards(w.remote.messages).length, 2, "the next pass posts the card again, with no first-card alert");
  assert.equal(Schema.decodeUnknownSync(cardBody)(cards(w.remote.messages)[1]?.body).allowed_mentions?.parse.includes("everyone") ?? false, false);
  assert.equal((await saved(object)).cardPosted, true);
  assert.equal(row()?.held_until, null);
});

test("a posted card with a class icon is drawn again once when its layout is older, and not again after", async t => {
  const w = await world(t);
  const { id, object, fire, forgetTemplate } = w.raid();

  await object.create(id, raidInput(), OFFICER, w.now());
  await object.signup(RAIDER, "Raider", "tank", w.now());
  await fire();
  assert.equal(cards(w.remote.messages).length, 1);
  assert.match(w.remote.patchBodies.filter(body => body.includes("embeds")).at(-1) ?? "", /<:tt_warrior:111111111111111111> `\d+` Tank Alt/u, "the card shows the class icon, the number and the name");

  const patched = w.remote.patches.length;

  for (let pass = 0; pass < 2; pass++) {
    w.at(Date.now() + 5 * MINUTE);
    await object.wake();
  }

  assert.equal(w.remote.patches.length, patched, "a current card is not drawn again");
  forgetTemplate();
  w.at(Date.now() + 5 * MINUTE);
  await object.wake();
  assert.equal(w.remote.patches.length, patched + 1, "an older layout is drawn again");
  w.at(Date.now() + 5 * MINUTE);
  await object.wake();
  assert.equal(w.remote.patches.length, patched + 1, "and one time only");
  w.database.prepare("UPDATE characters SET last_name = 'Brook' WHERE id = 1").run();
  w.at(Date.now() + 5 * MINUTE);
  await object.wake();
  assert.equal(w.remote.patches.length, patched + 2, "a character rename updates the existing card");
  assert.match(w.remote.patchBodies.at(-1) ?? "", /Tank Brook/u);
  w.at(Date.now() + 5 * MINUTE);
  await object.wake();
  assert.equal(w.remote.patches.length, patched + 2, "the same name needs no further change");
  assert.equal(cards(w.remote.messages).length, 1, "no second card");
});

let nextCharacter = 100;

function addMember(w: Awaited<ReturnType<typeof world>>, id: string, rank: string, role = "melee", alt?: string): void {
  w.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(id, id, rank, iso(BASE));

  for (const [characterRole, main] of [[role, 1], ...(alt === undefined ? [] : [[alt, 0] as const])] as const) {
    w.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Char', ?, 'Warrior', 'Arms', ?, ?)").run(++nextCharacter, id, `N${nextCharacter}`, characterRole, main);
  }
}

const attendeeIds = async (object: EventObjectLike): Promise<string[]> => (await saved(object)).attendees.map(attendee => attendee.memberId).sort();

const signupRows = (w: Awaited<ReturnType<typeof world>>, raidId: number) => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ member_id: Schema.String, state: Schema.String, character_id: Schema.NullOr(Schema.Finite) })))(w.database.prepare("SELECT member_id, state, character_id FROM signups WHERE raid_id = ? ORDER BY member_id").all(raidId));

let proposals = 0;

type Seat = readonly [member: string, kind?: "main" | "reserve", state?: "in" | "late", role?: "tank" | "healer" | "melee" | "ranged"];

async function officialRaid(t: TestContext) {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);
  const { id, object, row } = w.raid();

  await object.create(id, raidInput(null, false), OFFICER, w.now());

  return { w, id, object, row };
}

function confirmRoster(w: Awaited<ReturnType<typeof world>>, raidId: number, ...seats: readonly Seat[]): void {
  const proposal = `confirmed-${String(++proposals).padStart(3, "0")}`;
  const at = w.now();
  const listed = seats.map(([member, kind = "main", state = "in"]) => [member, kind, state] as const);

  w.database.prepare("INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER, at);
  w.database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_at, confirmed_by) VALUES (?, ?, ?, 'confirmed', ?, ?, ?, ?)").run(proposal, raidId, OFFICER, START, at, at, OFFICER);

  for (const [index, [member, kind, state]] of listed.entries()) {
    const character = Number(w.database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(member)?.["id"]);
    const role = String(w.database.prepare("SELECT role FROM characters WHERE id = ?").get(character)?.["role"]);

    w.database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'none', ?)").run(proposal, raidId, member, character, role, kind, index + 1, at);
    w.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(raid_id, member_id) DO UPDATE SET character_id = excluded.character_id, state = excluded.state, updated_at = excluded.updated_at")
      .run(raidId, member, character, kind === "reserve" ? "reserve" : state, at);
  }

  w.database.prepare("UPDATE signups SET state = 'out', updated_at = ? WHERE raid_id = ? AND state IN ('in', 'late') AND member_id NOT IN (SELECT value FROM json_each(?))").run(at, raidId, JSON.stringify(listed.map(([member]) => member)));
}

const patchedBodies = (w: Awaited<ReturnType<typeof world>>) => w.remote.patchBodies.map(body => Schema.decodeUnknownSync(cardBody)(JSON.parse(body)));

test("an official raid posts no card until an officer confirms its roster: not at its post time, not on a request to post now, not by a wake", async t => {
  const w = await world(t);
  const { id, object, row, alarm } = w.raid();
  const created = await object.create(id, raidInput(BASE + 20 * MINUTE, false), OFFICER, w.now());

  assert.ok("event" in created);
  w.at(Date.parse(START) - 48 * HOUR);
  await object.wake();
  assert.equal(w.remote.messages.length, 0, "the post time passed: still no card");
  assert.equal(alarm(), Date.now() + 30 * MINUTE, "the object sleeps for a long while and does not retry at once");
  assert.equal(Number(w.database.prepare("SELECT COUNT(*) AS n FROM event_index WHERE id = ? AND work_due_at IS NOT NULL").get(id)?.["n"]), 1, "the cron still finds the raid if a wake is lost");

  const now = await object.edit(raidInput(null, false), created.event.version, w.now());

  assert.ok("event" in now, "an officer clears the post time to post now");
  assert.equal((await saved(object)).publishAt, w.now());
  await object.wake();
  assert.ok("error" in await object.repostCard(), "the repost button posts no roster either");
  assert.equal(w.remote.messages.length, 0, "a request to post now does not publish an official raid");
  assert.equal((await saved(object)).cardPosted, false);
  assert.notEqual(row()?.held_until, null, "the raid record stays held: officers plan with it, members do not see it");
  assert.ok("error" in await object.signup(RAIDER, "Raider", "tank", w.now()), "members cannot sign up before the card");

  const optional = w.raid();

  await optional.object.create(optional.id, raidInput(BASE + 2 * HOUR), OFFICER, w.now());
  w.at(BASE + 2 * HOUR);
  await optional.object.wake();
  assert.equal(cards(w.remote.messages).length, 1, "an optional raid still posts at its post time");

  const cancelled = w.raid();

  await cancelled.object.create(cancelled.id, raidInput(null, false), OFFICER, w.now());
  assert.ok("event" in await cancelled.object.transition("cancelled", w.now()));
  await cancelled.object.wake();
  assert.equal(cards(w.remote.messages).length, 1, "a raid that is cancelled before its roster posts nothing");
});

test("an early confirmation schedules one card exactly 48 hours before the start, with @here, Away for this raid and only the confirmed seats", async t => {
  const w = await world(t);
  const { id, object, row } = w.raid();

  addMember(w, "m-extra", "raider");
  await object.create(id, raidInput(BASE + 40 * HOUR, false), OFFICER, w.now());
  await object.wake();
  assert.equal(w.remote.messages.length, 0);
  assert.ok(Date.parse(START) - Date.now() > 48 * HOUR, "the raid is more than two days away");

  const raidId = row()?.id ?? assert.fail("the raid record exists");

  confirmRoster(w, raidId, [RAIDER]);
  await object.wake();
  const deadline = Date.parse(START) - 48 * HOUR;

  assert.equal(cards(w.remote.messages).length, 0);
  w.at(deadline - 1);
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 0);
  w.at(deadline);
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1);
  const first = Schema.decodeUnknownSync(cardBody)(cards(w.remote.messages)[0]?.body);

  assert.ok(first.allowed_mentions?.parse.includes("everyone"), "the first card pings");
  assert.ok((first.content ?? "").includes("@here"));
  assert.match(JSON.stringify(cards(w.remote.messages)[0]?.body), /Away for this raid/u);
  assert.match(JSON.stringify(cards(w.remote.messages)[0]?.body), /Tank Alt/u, "the confirmed seat is on the first card");
  assert.doesNotMatch(JSON.stringify(cards(w.remote.messages)[0]?.body), /m-extra/u, "a raider with no confirmed seat is not on the card");
  assert.equal(row()?.held_until, null, "the card ends the hold");

  await object.wake();
  assert.deepEqual(await attendeeIds(object), [RAIDER], "the event lists the confirmed seat and nobody else");
  assert.equal(cards(w.remote.messages).length, 1, "no second card");
  assert.ok(patchedBodies(w).every(body => !body.allowed_mentions?.parse.includes("everyone")), "the update of the card never pings");
});

test("a confirmation again changes the same card, with no ping, and a seat that it drops leaves the card", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  const { id, object, row } = w.raid();

  addMember(w, "m-two", "raider");
  w.database.prepare("UPDATE members SET crew = 'onyx' WHERE id = ?").run(RAIDER);
  await object.create(id, { ...raidInput(null, false), title: "Onyx Hyjal" }, OFFICER, w.now());
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  confirmRoster(w, raidId, [RAIDER]);
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeIds(object), [RAIDER]);

  w.database.prepare("UPDATE members SET crew = 'amber' WHERE id = ?").run(RAIDER);
  confirmRoster(w, raidId, [RAIDER], ["m-two"]);
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeIds(object), [RAIDER, "m-two"].sort());
  assert.equal(signupRows(w, raidId).find(row => row.member_id === RAIDER)?.state, "in", "a confirmed seat survives a crew move");
  assert.equal(cards(w.remote.messages).length, 1, "the same card");
  assert.match(w.remote.patchBodies.filter(body => body.includes("embeds")).at(-1) ?? "", /Char N/u);

  confirmRoster(w, raidId, ["m-two"], [RAIDER, "reserve", "in"]);
  await object.wake();
  await object.wake();
  assert.equal(signupRows(w, raidId).find(row => row.member_id === RAIDER)?.state, "reserve");
  assert.deepEqual(await attendeeIds(object), ["m-two"], "a seat that the new roster drops leaves the card");
  assert.equal(cards(w.remote.messages).length, 1);
  assert.ok(patchedBodies(w).every(body => !body.allowed_mentions?.parse.includes("everyone")), "no ping for a new roster");
});

test("a confirmation whose wake is lost still posts: the alarm or the cron finds it, and a failed post retries after a minute", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  const { id, object, row, alarm, fire } = w.raid();

  await object.create(id, raidInput(BASE + HOUR, false), OFFICER, w.now());
  await fire();
  assert.equal(alarm(), Date.now() + 30 * MINUTE);
  confirmRoster(w, row()?.id ?? assert.fail("the raid record exists"), [RAIDER]);
  w.remote.gate.refuseNextPost = 403;
  await assert.rejects(fire());
  assert.equal(cards(w.remote.messages).length, 0);
  assert.equal(alarm(), Date.now() + MINUTE, "a failed post waits one minute, never a tight retry");
  await fire();
  assert.equal(cards(w.remote.messages).length, 1, "the next pass posts the card once");
});

test("a card that is posted already does not ping again when its raid becomes official and an officer confirms the roster", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  const { id, object, row } = w.raid();

  await object.create(id, raidInput(), OFFICER, w.now());
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1);
  assert.ok("event" in await object.edit(raidInput(null, false), (await saved(object)).version, w.now()));
  confirmRoster(w, row()?.id ?? assert.fail("the raid record exists"), [RAIDER]);
  await object.wake();
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1, "the one card stays the only card");
  assert.ok(patchedBodies(w).length > 0 && patchedBodies(w).every(body => !body.allowed_mentions?.parse.includes("everyone")));
  assert.deepEqual(await attendeeIds(object), [RAIDER]);
});

test("a wake that comes while a pass holds the raid gets one more pass, so a roster that is confirmed in that moment posts at once", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  const { id, object, row } = w.raid();

  await object.create(id, raidInput(null, false), OFFICER, w.now());
  const raidId = row()?.id ?? assert.fail("the raid record exists");
  const reading = w.remote.hold("list");

  confirmRoster(w, raidId, [RAIDER]);
  const first = object.wake();

  await reading.started;
  const second = object.wake();

  reading.release();
  await Promise.all([first, second]);
  assert.equal(cards(w.remote.messages).length, 1);
});

test("an open official raid lists only the main seats of its confirmed roster, and leaves out reserves, absent members, answers and the rest of the crew", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  const { id, object, row } = w.raid();

  await object.create(id, raidInput(null, false), OFFICER, w.now());
  assert.deepEqual(await attendeeIds(object), [], "a raid with no confirmed roster has nobody");

  for (const [member, rank, role] of [["m-trial", "trial", "melee"], ["m-officer", "officer", "healer"], ["m-gm", "gm", "tank"], ["m-reserve", "reserve", "melee"], ["m-away", "raider", "melee"], ["m-out", "raider", "melee"], ["m-late", "raider", "melee"], ["m-rest", "raider", "melee"]] as const) addMember(w, member, rank, role);
  addMember(w, "m-alt", "raider", "melee", "healer");
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  w.database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('m-away', '2026-09-20', '2026-09-20', 'other', ?)").run(iso(BASE));
  confirmRoster(w, raidId, [RAIDER], ["m-trial"], ["m-officer"], ["m-gm"], ["m-away"], ["m-out"], ["m-late", "main", "late"], ["m-reserve", "reserve", "in"]);
  w.database.prepare("UPDATE signups SET state = 'out' WHERE raid_id = ? AND member_id = 'm-out'").run(raidId);
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeIds(object), [RAIDER, "m-gm", "m-late", "m-officer", "m-trial"].sort(), "the main seats that can raid, and nobody else");

  assert.ok("event" in await object.signup("m-alt", "m-alt", "healer", w.now()), "a member answers on the open card with the alt");
  await object.wake();
  assert.deepEqual(await attendeeIds(object), [RAIDER, "m-alt", "m-gm", "m-late", "m-officer", "m-trial"].sort());
  assert.equal(signupRows(w, raidId).find(item => item.member_id === "m-late")?.state, "late", "the late mark of the seat stays");
  assert.equal(signupRows(w, raidId).find(item => item.member_id === "m-out")?.state, "out", "an answer of out stays");
  const version = (await saved(object)).version;

  await object.wake();
  assert.equal((await saved(object)).version, version, "another pass changes nothing");
});

test("a member who marks Away for this raid is not seated again, also before the raid record has the answer", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  const { id, object, row } = w.raid();

  await object.create(id, raidInput(null, false), OFFICER, w.now());
  addMember(w, "m-clear", "raider");
  confirmRoster(w, row()?.id ?? assert.fail("the raid record exists"), [RAIDER], ["m-clear"]);
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeIds(object), [RAIDER, "m-clear"].sort());
  assert.ok("event" in await object.signup(RAIDER, "Raider", null, w.now()), "a seated member marks Away");
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeIds(object), ["m-clear"]);
  assert.equal(signupRows(w, row()?.id ?? 0).find(item => item.member_id === RAIDER)?.state, "out", "the raid record keeps the answer");
});

test("an optional, unofficial, started or cancelled raid seats nobody, and an official raid keeps its confirmed seats when it turns optional and back", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  const optional = w.raid();

  await optional.object.create(optional.id, raidInput(), OFFICER, w.now());
  assert.deepEqual(await attendeeIds(optional.object), [], "optional");

  const unofficial = w.raid();

  await unofficial.object.create(unofficial.id, decodeEventInput({ ...raidInput(null, false), unofficial: true, capacity: 10, options: roleOptions({ tank: 1, healer: 2, dps: 7 }) }), RAIDER, w.now());
  assert.deepEqual(await attendeeIds(unofficial.object), [], "unofficial");

  const cancelled = w.raid();

  await cancelled.object.create(cancelled.id, raidInput(null, false), OFFICER, w.now());
  confirmRoster(w, cancelled.row()?.id ?? assert.fail("the raid record exists"), [RAIDER]);
  await cancelled.object.wake();
  assert.ok("event" in await cancelled.object.transition("cancelled", w.now()));
  addMember(w, "m-later", "raider");
  await cancelled.object.wake();
  assert.ok(!(await attendeeIds(cancelled.object)).includes("m-later"), "a cancelled raid gets no new seat");

  const started = w.raid();

  await started.object.create(started.id, raidInput(null, false), OFFICER, w.now());
  addMember(w, "m-too-late", "raider");
  confirmRoster(w, started.row()?.id ?? assert.fail("the raid record exists"), ["m-too-late"]);
  w.at(Date.parse(START));
  await started.object.wake();
  assert.ok(!(await attendeeIds(started.object)).includes("m-too-late"), "a raid that has started gets no new seat");

  const toggled = w.raid();

  await toggled.object.create(toggled.id, raidInput(null, false), OFFICER, w.now());
  w.at(Date.parse(START) - 47 * HOUR);
  addMember(w, "m-new", "raider");
  confirmRoster(w, toggled.row()?.id ?? assert.fail("the raid record exists"), [RAIDER]);
  await toggled.object.wake();
  await toggled.object.wake();
  assert.deepEqual(await attendeeIds(toggled.object), [RAIDER]);
  assert.ok("event" in await toggled.object.signup("m-new", "New", "dps", w.now()));
  assert.ok("event" in await toggled.object.edit(raidInput(null), (await saved(toggled.object)).version, w.now()));
  assert.deepEqual(await attendeeIds(toggled.object), ["m-new"], "an optional raid keeps explicit choices only");
  assert.ok("event" in await toggled.object.edit(raidInput(null, false), (await saved(toggled.object)).version, w.now()));
  assert.deepEqual(await attendeeIds(toggled.object), [RAIDER, "m-new"].sort(), "the confirmed seats come back with an official raid");
});

test("late confirmation immediately posts one roster and later signups cannot add unconfirmed seats", async t => {
  const w = await world(t);
  const { id, object, row } = w.raid();

  w.at(Date.parse(START) - 48 * HOUR + MINUTE);
  w.database.prepare("UPDATE members SET crew = 'onyx' WHERE id = ?").run(RAIDER);
  await object.create(id, { ...raidInput(null, false), title: "Onyx Hyjal" }, OFFICER, w.now());
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 0);
  w.database.prepare("UPDATE members SET crew = 'amber' WHERE id = ?").run(RAIDER);
  confirmRoster(w, row()?.id ?? assert.fail("missing raid"), [RAIDER]);
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1);
  addMember(w, "extra", "raider", "melee");
  await object.signup("extra", "Extra", "dps", w.now());
  await object.wake();
  const latest = w.remote.patchBodies.filter(body => body.includes("embeds")).at(-1) ?? "";

  assert.match(latest, /Tank Alt/u);
  assert.doesNotMatch(latest, /Char N|Extra/u);
  assert.equal(cards(w.remote.messages).length, 1);
});

function confirmExact(w: Awaited<ReturnType<typeof world>>, raidId: number, ...seats: readonly Seat[]): void {
  confirmRoster(w, raidId, ...seats);
  const listed = JSON.stringify(seats.map(([member]) => member));
  const at = w.now();

  w.database.prepare("UPDATE signups SET state = 'out', updated_at = ?, roster_omitted_at = ? WHERE raid_id = ? AND state = 'reserve' AND member_id NOT IN (SELECT value FROM json_each(?))").run(at, at, raidId, listed);
  w.database.prepare("UPDATE signups SET roster_omitted_at = updated_at WHERE raid_id = ? AND state = 'out' AND updated_at = ? AND member_id NOT IN (SELECT value FROM json_each(?))").run(raidId, at, listed);
  w.database.prepare("UPDATE signups SET roster_omitted_at = NULL WHERE raid_id = ? AND member_id IN (SELECT value FROM json_each(?))").run(raidId, listed);
}

const attendeeStates = async (object: EventObjectLike) => Object.fromEntries((await saved(object)).attendees.map(attendee => [attendee.memberId, attendee.status]));

const recordStates = (w: Awaited<ReturnType<typeof world>>, raidId: number) => Object.fromEntries(Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ member_id: Schema.String, state: Schema.String, omitted: Schema.NullOr(Schema.Finite), place: Schema.NullOr(Schema.String) })))(w.database.prepare("SELECT member_id, state, roster_omitted_at = updated_at AS omitted, event_place AS place FROM signups WHERE raid_id = ? ORDER BY member_id").all(raidId)).map(row => [row.member_id, `${row.state}${row.omitted === 1 ? " omitted" : ""}${row.place === null ? "" : ` ${row.place}`}`]));

test("a roster that replaces an earlier one drops the omitted seats and explicit answers at once, and the new seat takes the freed place", async t => {
  const { w, object, row } = await officialRaid(t);

  for (const member of ["t1", "t2", "t3", "t4"]) addMember(w, member, "raider", "tank");
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  confirmRoster(w, raidId, ["t1"], ["t2"]);
  await object.wake();
  assert.ok("event" in await object.signup("t3", "t3", "tank", w.now()), "an explicit answer waits: the tank places are full");
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed", t3: "waiting" });

  w.at(Date.now() + MINUTE);
  confirmExact(w, raidId, ["t1"], ["t4"]);
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t4: "confirmed" }, "the omitted seat and the omitted answer are gone, and nobody was promoted over the new seat");
  assert.deepEqual(recordStates(w, raidId), { t1: "in tank:confirmed", t2: "out omitted", t3: "out omitted", t4: "in tank:confirmed" }, "the raid record keeps the omissions");

  const version = (await saved(object)).version;

  await object.wake();
  assert.equal((await saved(object)).version, version, "another pass changes nothing");

  w.at(Date.now() + MINUTE);
  confirmExact(w, raidId, ["t1"], ["t3"], ["t4"]);
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t3: "confirmed", t4: "confirmed" }, "an officer can seat an omitted member again");
  assert.deepEqual(recordStates(w, raidId), { t1: "in tank:confirmed", t2: "out omitted", t3: "in tank:confirmed", t4: "in tank:confirmed" });
});

test("an omitted automatic tank stays out omitted when a waiting explicit tank replaces it, while a newer reply after omission is preserved", async t => {
  const { w, object, row } = await officialRaid(t);

  for (const member of ["t1", "t2", "t3"]) addMember(w, member, "raider", "tank");
  addMember(w, "d1", "raider", "melee", "healer");
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  await confirmReal(w, raidId, ["t1"], ["t2"], ["d1"]);
  await object.wake();
  assert.ok("event" in await object.signup("t3", "t3", "tank", w.now()), "an explicit tank waits while the two tank places are full");
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed", d1: "confirmed", t3: "waiting" });

  w.at(Date.now() + MINUTE);
  await confirmReal(w, raidId, ["t1"], ["t3"]);
  w.at(Date.now() + MINUTE);
  assert.ok("event" in await object.signup("d1", "d1", "healer", w.now()), "a newer reply after the omission takes priority");
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t3: "confirmed", d1: "confirmed" }, "the omitted automatic tank is dropped before seat allocation and the newer reply stays");
  assert.deepEqual(recordStates(w, raidId), { d1: "in healer:confirmed", t1: "in tank:confirmed", t2: "out omitted", t3: "in tank:confirmed" }, "the omitted automatic tank does not become reserve");

  const version = (await saved(object)).version;

  await object.wake();
  assert.equal((await saved(object)).version, version, "another pass changes nothing");
  assert.deepEqual(recordStates(w, raidId), { d1: "in healer:confirmed", t1: "in tank:confirmed", t2: "out omitted", t3: "in tank:confirmed" });

  w.at(Date.now() + MINUTE);
  await confirmReal(w, raidId, ["t1"], ["t2"], ["t3"]);
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed", t3: "confirmed" }, "a later confirmation can seat the omitted tank again");
  assert.deepEqual(recordStates(w, raidId), { d1: "out omitted", t1: "in tank:confirmed", t2: "in tank:confirmed", t3: "in tank:confirmed" });
});

test("an omitted member who answers again after the roster is seated by that answer, and a withdrawal stays a withdrawal", async t => {
  const { w, object, row } = await officialRaid(t);

  for (const member of ["t1", "t2", "t3"]) addMember(w, member, "raider", "tank");
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  confirmRoster(w, raidId, ["t1"]);
  await object.wake();
  assert.ok("event" in await object.signup("t2", "t2", "tank", w.now()));
  assert.ok("event" in await object.signup("t3", "t3", "tank", w.now()));
  await object.wake();
  w.at(Date.now() + MINUTE);
  confirmExact(w, raidId, ["t1"]);
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed" });

  w.at(Date.now() + MINUTE);
  assert.ok("event" in await object.signup("t2", "t2", "tank", w.now()), "the member answers after the roster");
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed" });
  assert.equal(recordStates(w, raidId)["t2"], "in tank:confirmed");
  assert.ok("event" in await object.signup("t2", "t2", null, w.now()), "the member withdraws");
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed" });
  assert.equal(recordStates(w, raidId)["t2"], "out", "a withdrawal is the member's own answer, not an omission");
});

test("every seat of a confirmed roster is confirmed whatever the role places say, and a reserve seat waits and takes no place", async t => {
  const { w, object, row } = await officialRaid(t);

  for (const member of ["t1", "t2", "t3", "t4"]) addMember(w, member, "raider", "tank");
  addMember(w, "d1", "raider", "melee");
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  confirmRoster(w, raidId, ["t1"], ["t2"]);
  await object.wake();
  assert.ok("event" in await object.signup("t3", "t3", "tank", w.now()));
  assert.ok("event" in await object.signup("d1", "d1", "dps", w.now()));
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed", t3: "waiting", d1: "confirmed" });

  w.at(Date.now() + MINUTE);
  confirmExact(w, raidId, ["t1"], ["t2"], ["t3"], ["d1", "reserve"]);
  await object.wake();
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed", t3: "confirmed", d1: "waiting" }, "three named tanks, and the demoted answer waits");
  assert.deepEqual(recordStates(w, raidId), { d1: "reserve dps:waiting", t1: "in tank:confirmed", t2: "in tank:confirmed", t3: "in tank:confirmed" });

  assert.ok("event" in await object.signup("t4", "t4", "tank", w.now()));
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed", t3: "confirmed", d1: "waiting", t4: "waiting" }, "a later answer takes no place of a seat");
});

const RAID_LEAD = "400000000000000003";

const recorded = (rows: readonly AttendanceRow[] | null) => (rows ?? assert.fail("the raid lead can read attendance")).map(({ signup: _plan, ...row }) => row);

test("confirmed seats and repeated event sync preserve recorded attendance", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);
  const { id, object, row } = w.raid();

  for (const member of ["m-seat", "m-late", "m-sub"]) addMember(w, member, "raider", "melee");
  w.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Lead', 'gm', '[]', ?)").run(RAID_LEAD, iso(BASE));
  await object.create(id, raidInput(null, false), OFFICER, w.now());
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  await confirmReal(w, raidId, [RAIDER], ["m-seat"], ["m-late"]);
  await object.wake();
  assert.equal(cards(w.remote.messages).length, 1);
  assert.ok("event" in await object.signup("m-sub", "m-sub", "dps", w.now()), "the member answers on the open card");
  w.at(Date.now() + MINUTE);
  await confirmReal(w, raidId, [RAIDER], ["m-seat"], ["m-late"], ["m-sub", "reserve"]);

  for (let pass = 0; pass < 3; pass++) await object.wake();
  const seats = await attendeeStates(object);
  assert.deepEqual(seats, { [RAIDER]: "confirmed", "m-seat": "confirmed", "m-late": "confirmed", "m-sub": "waiting" });
  assert.deepEqual(recordStates(w, raidId), { [RAIDER]: "in tank:confirmed", "m-seat": "in dps:confirmed", "m-late": "in dps:confirmed", "m-sub": "reserve dps:waiting" });

  w.at(Date.parse(START) + 2 * HOUR);
  const lead = { member_id: RAID_LEAD };

  for (const [memberId, status, minutes] of [[RAIDER, "no_show", null], ["m-seat", "present", null], ["m-late", "late", 45], ["m-sub", "present", null]] as const) {
    assert.equal(await run(w.d1, recordAttendance(lead, { raidId, memberId, status, minutes, now: w.now() })), "recorded", memberId);
  }

  const written = recorded(await run(w.d1, readAttendance(lead, raidId)));

  assert.deepEqual(written.map(item => [item.member_id, item.status, item.minutes]).sort(), [[RAIDER, "no_show", null], ["m-late", "late", 45], ["m-seat", "present", 120], ["m-sub", "present", 120]].sort());

  for (let pass = 0; pass < 3; pass++) {
    w.at(Date.now() + 5 * MINUTE);
    await object.wake();
  }

  assert.deepEqual(await object.signup("m-seat", "m-seat", null, w.now()), { error: "Signups are closed.", status: 409 }, "a started raid takes no new answer");
  confirmExact(w, raidId, ["m-sub"]);

  for (let pass = 0; pass < 3; pass++) await object.wake();
  assert.deepEqual(await attendeeStates(object), seats, "the closed event keeps its final seats");
  const after = await run(w.d1, readAttendance(lead, raidId));

  assert.deepEqual(recorded(after), written, "attendance rows, statuses, minutes and recorders are the same after every sync");
  assert.deepEqual((after ?? []).map(item => [item.member_id, item.signup]).sort(), [[RAIDER, "out"], ["m-late", "out"], ["m-seat", "out"], ["m-sub", "in"]].sort(), "the plans changed, and attendance did not follow them");
});

const ROSTER_LEAD = "400000000000000004";

let realProposals = 0;

async function confirmReal(w: Awaited<ReturnType<typeof world>>, raidId: number, ...seats: readonly Seat[]): Promise<void> {
  w.database.prepare("INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Roster Lead', 'officer', '[\"raid_lead\"]', ?)").run(ROSTER_LEAD, iso(BASE));
  const lead = { member_id: ROSTER_LEAD };
  const proposalId = `real-${++realProposals}`;
  const actionId = `real-confirm-${realProposals}`;
  const now = w.now();

  const named = seats.map(([member, kind = "main", , role]) => {
    const found = w.database.prepare("SELECT first_name || ' ' || last_name AS name FROM characters WHERE member_id = ? AND is_main = 1").get(member);

    const character = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(found).name;

    return role === undefined ? { character, seat: kind } : { character, seat: kind, role };
  });

  const built = await run(w.d1, buildRosterProposal(lead, { proposalId, raidId, localDate: "2026-09-20", now, expiresAt: START, seats: named }));

  assert.equal(built.kind, "created");
  assert.equal(await run(w.d1, createProposalAction(lead, { id: actionId, proposalId, actorId: ROSTER_LEAD, action: "confirm", payload: "", now, expiresAt: START })), "created");
  assert.equal(await run(w.d1, confirmRosterProposal(lead, { proposalId, actionId, now })), "updated");
}

async function settle(w: Awaited<ReturnType<typeof world>>, object: EventObjectLike, passes = 3): Promise<void> {
  for (let pass = 0; pass < passes; pass++) await object.wake();
  w.at(Date.now() + MINUTE);
}

test("a confirmed main who marks Away and then signs up again takes the seat back after every sync, while Away holds until then", async t => {
  const { w, object, row } = await officialRaid(t);

  for (const member of ["t1", "t2", "t3"]) addMember(w, member, "raider", "tank");
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  await confirmReal(w, raidId, ["t1"], ["t2"], ["t3"]);
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed", t3: "confirmed" }, "three named tanks fill two tank places");

  assert.ok("event" in await object.signup("t3", "t3", null, w.now()), "the member marks Away");
  await settle(w, object);
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed" }, "Away holds, however often the object syncs");
  assert.equal(recordStates(w, raidId)["t3"], "out");

  assert.ok("event" in await object.signup("t3", "t3", "tank", w.now()), "the member signs up again");

  for (let round = 0; round < 3; round++) await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed", t3: "confirmed" }, "the named main has the seat back");
  assert.equal(recordStates(w, raidId)["t3"], "in tank:confirmed");

  assert.ok("event" in await object.signup("t3", "t3", null, w.now()), "the member marks Away again");
  await settle(w, object);
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed" }, "the newer answer stays");
  assert.equal(recordStates(w, raidId)["t3"], "out");
});

test("a main who returned from Away is dropped by a later roster that omits it, and a named reserve who signs up still waits", async t => {
  const { w, object, row } = await officialRaid(t);

  for (const member of ["t1", "t2", "t3", "t4"]) addMember(w, member, "raider", "tank");
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  await confirmReal(w, raidId, ["t1"], ["t2"], ["t3"], ["t4", "reserve"]);
  await settle(w, object);
  assert.ok("event" in await object.signup("t3", "t3", null, w.now()));
  await settle(w, object);
  assert.ok("event" in await object.signup("t3", "t3", "tank", w.now()));
  assert.ok("event" in await object.signup("t4", "t4", "tank", w.now()));

  for (let round = 0; round < 3; round++) await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed", t3: "confirmed", t4: "waiting" }, "the returned main sits, the actual reserve waits");
  assert.equal(recordStates(w, raidId)["t4"], "reserve tank:waiting");

  await confirmReal(w, raidId, ["t1"], ["t2"]);

  for (let round = 0; round < 3; round++) await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed" }, "the newer roster leaves out the returned main and the reserve");
  assert.match(recordStates(w, raidId)["t3"] ?? "", /^out omitted/u);
});

test("a raid that turns optional gives free places to explicit answers that held a reserve seat, in signup order, and a closed raid keeps its seats", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);
  const { id, object, row } = w.raid();
  const input = decodeEventInput({ ...raidInput(null, false), options: roleOptions({ tank: 1, healer: 5, dps: 14 }) });

  await object.create(id, input, OFFICER, w.now());

  for (const member of ["t1", "t2", "t3"]) addMember(w, member, "raider", "tank");
  addMember(w, "d1", "raider", "melee");
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  await confirmReal(w, raidId, ["t1"], ["t3", "reserve"], ["d1", "reserve"]);
  await settle(w, object);
  assert.ok("event" in await object.signup("t2", "t2", "tank", w.now()));
  assert.ok("event" in await object.signup("t3", "t3", "tank", w.now()));
  assert.ok("event" in await object.signup("d1", "d1", "dps", w.now()));
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "waiting", t3: "waiting", d1: "waiting" }, "an official raid keeps the reserve on standby");

  const version = (await saved(object)).version;

  assert.ok("event" in await object.edit(decodeEventInput({ ...input, optional: true }), version, w.now()));

  for (let round = 0; round < 3; round++) await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t2: "confirmed", t3: "waiting", d1: "confirmed" }, "the default seat goes, the free dps place goes to the answer, and the one tank place goes to the first signup");
  assert.equal(recordStates(w, raidId)["d1"], "in dps:confirmed");

  w.at(Date.parse(START) + MINUTE);

  for (let round = 0; round < 3; round++) await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t2: "confirmed", t3: "waiting", d1: "confirmed" }, "a started raid keeps its final seats");
});

test("a raid that turns optional frees a reserve answer at once, also when no default seat is left to release", async t => {
  const { w, object, row } = await officialRaid(t);
  addMember(w, "t1", "raider", "tank");
  addMember(w, "d1", "raider", "melee");
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  await confirmReal(w, raidId, ["t1"], ["d1", "reserve"]);
  await settle(w, object);
  assert.ok("event" in await object.signup("t1", "t1", "tank", w.now()), "the main answers on its own, so it is no default seat");
  assert.ok("event" in await object.signup("d1", "d1", "dps", w.now()));
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", d1: "waiting" });

  const changed = await object.edit(raidInput(null), (await saved(object)).version, w.now());

  assert.ok("event" in changed);
  assert.deepEqual(Object.fromEntries(changed.event.attendees.map(attendee => [attendee.memberId, attendee.status])), { t1: "confirmed", d1: "confirmed" }, "the edit itself frees the place");

  for (let round = 0; round < 3; round++) await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", d1: "confirmed" });
});

test("a return must follow the last withdrawal and requires a newer explicit signup to override an absence on the raid date", async t => {
  const { w, id, row } = await officialRaid(t);
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  await confirmReal(w, raidId, [RAIDER]);
  const withdrawal = Date.now() + MINUTE;

  w.database.prepare("UPDATE signups SET state = 'out', event_place = NULL, updated_at = ? WHERE raid_id = ? AND member_id = ?").run(iso(withdrawal), raidId, RAIDER);
  const seats = (at: number, explicit = true) => run(w.d1, confirmedSeats(id, START, [{ memberId: RAIDER, joinedAt: iso(at), explicit }]));

  assert.deepEqual(await seats(withdrawal - 1), []);
  assert.deepEqual(await seats(withdrawal), []);
  assert.equal((await seats(withdrawal + 1))[0]?.member_id, RAIDER);
  assert.deepEqual(await seats(withdrawal + 1, false), []);
  w.database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES (?, '2026-09-20', '2026-09-20', 'other', ?)").run(RAIDER, iso(withdrawal));
  assert.deepEqual(await seats(withdrawal - 1), []);
  assert.deepEqual(await seats(withdrawal), []);
  assert.deepEqual(await seats(withdrawal + 1, false), []);
  assert.equal((await seats(withdrawal + 1, true))[0]?.member_id, RAIDER);
});

type StoredSnapshot = Omit<GuildEvent, "optional"> & { readonly optional?: boolean };

function writeSnapshot(sql: EventSql, snapshot: StoredSnapshot, deliveredVersion = 0): void {
  const json = JSON.stringify(snapshot);

  assert.equal(new EventStore(sql).read(), null);
  sql.exec("INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, ?, ?)", json, deliveredVersion, json);
}

function legacyRaid(w: Awaited<ReturnType<typeof world>>, input: EventInput, title: string, optional: boolean, attendees: GuildEvent["attendees"] = []) {
  const raid = w.raid();

  writeSnapshot(raid.sql, { ...input, id: raid.id, creatorId: OFFICER, createdAt: w.now(), updatedAt: w.now(), version: 1, attendees });
  w.database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, event_id, event_version, held_until) VALUES (?, ?, 'Hyjal', ?, 20, ?, 'planned', ?, 1, ?)")
    .run(START, END, title, Number(optional), raid.id, input.publishAt);

  return raid;
}

test("an old optional raid without a card receipt accepts replies while a held raid stays closed", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);
  const { optional: _optional, ...legacy } = raidInput();
  const baseInput = { ...legacy, title: "Legacy Optional Hyjal" };
  const { object, row } = legacyRaid(w, baseInput, baseInput.title, true);

  const readBefore = await object.read();

  assert.ok(readBefore !== null);
  assert.equal(readBefore.optional, true, "seeded read recognizes D1 is_optional=1");
  assert.equal(readBefore.cardPosted, false, "no card receipt exists");
  assert.equal(eventSignupOpen(readBefore, w.now()), true, "seeded read reports signups open");

  const joined = await object.signup(RAIDER, "Raider", "tank", w.now());

  assert.ok("event" in joined, "signup agrees with seeded read and accepts the answer");
  assert.equal(joined.event.optional, true, "signup returns seeded optional state");
  assert.deepEqual(joined.event.attendees.map(attendee => [attendee.memberId, attendee.status]), [[RAIDER, "confirmed"]]);

  await run(w.d1, syncRaidRecord(joined.event, w.now()));
  assert.equal(row()?.held_until, null, "copying the signup result keeps the open legacy optional raid unheld");

  const futurePost = iso(Date.now() + 2 * HOUR);
  const heldByTime = legacyRaid(w, { ...baseInput, publishAt: futurePost }, "Held Optional", true);
  assert.deepEqual(await heldByTime.object.signup(RAIDER, "Raider", "tank", w.now()), { error: "Signups are closed.", status: 409 }, "post-time hold stays closed");

  const heldUnconfirmed = legacyRaid(w, baseInput, "Unconfirmed Optional", true);
  heldUnconfirmed.sql.exec("INSERT INTO event_posts (job_key, result_ref) VALUES (?, '1')", `event:${heldUnconfirmed.id}:card-unconfirmed`);
  assert.deepEqual(await heldUnconfirmed.object.signup(RAIDER, "Raider", "tank", w.now()), { error: "Signups are closed.", status: 409 }, "unconfirmed card hold stays closed");

  const heldCounting = legacyRaid(w, baseInput, "Held Counting", false);
  assert.deepEqual(await heldCounting.object.signup(RAIDER, "Raider", "tank", w.now()), { error: "Signups are closed.", status: 409 }, "unposted counting raid stays closed");
});

test("old seats on an optional raid do not block waiting list promotion", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  for (const member of ["t1", "t2"]) addMember(w, member, "raider", "tank");
  addMember(w, "d1", "raider", "melee");

  const oneTank = decodeEventInput({ ...raidInput(null, true), options: roleOptions({ tank: 1, healer: 5, dps: 14 }) });

  const attendees: GuildEvent["attendees"] = [
    { memberId: "t1", displayName: "t1", optionId: "tank", status: "confirmed", joinedAt: w.now(), sequence: 1, seat: "main" },
    { memberId: "t2", displayName: "t2", optionId: "tank", status: "waiting", joinedAt: w.now(), sequence: 2, seat: "reserve" },
    { memberId: "d1", displayName: "d1", optionId: "dps", status: "waiting", joinedAt: w.now(), sequence: 3, seat: "reserve" },
  ];

  const onWithdraw = legacyRaid(w, oneTank, "Hyjal Summit", true, attendees);
  onWithdraw.sql.exec("INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?)", `event:${onWithdraw.id}:card-posted`, "1");

  const afterWithdraw = await onWithdraw.object.signup("t1", "t1", null, w.now());

  assert.ok("event" in afterWithdraw);
  assert.deepEqual(Object.fromEntries(afterWithdraw.event.attendees.map(attendee => [attendee.memberId, attendee.status])), { t2: "confirmed", d1: "confirmed" }, "withdrawing the main promotes the former reserve tank and free DPS place");
  assert.ok(afterWithdraw.event.attendees.every(attendee => attendee.seat === undefined), "stale seats are cleared");

  const { optional: _omitOptional, ...legacyOneTank } = oneTank;
  const onSync = legacyRaid(w, legacyOneTank, "Legacy Optional", true, attendees);

  await onSync.object.wake();
  const synced = await saved(onSync.object);

  assert.deepEqual(Object.fromEntries(synced.attendees.map(attendee => [attendee.memberId, attendee.status])), { t1: "confirmed", t2: "waiting", d1: "confirmed" }, "sync promotes the open DPS reserve and keeps tank order");
  assert.ok(synced.attendees.every(attendee => attendee.seat === undefined), "sync clears legacy main and reserve seats on open optional raids");

  const nextWithdraw = await onSync.object.signup("t1", "t1", null, w.now());

  assert.ok("event" in nextWithdraw);
  assert.deepEqual(Object.fromEntries(nextWithdraw.event.attendees.map(attendee => [attendee.memberId, attendee.status])), { t2: "confirmed", d1: "confirmed" }, "former reserve tank promotes once the main withdraws");

  const closedSeats: GuildEvent["attendees"] = [
    { memberId: "t1", displayName: "t1", optionId: "tank", status: "confirmed", joinedAt: w.now(), sequence: 1, seat: "main" },
    { memberId: "d1", displayName: "d1", optionId: "dps", status: "waiting", joinedAt: w.now(), sequence: 2, seat: "reserve" },
  ];

  const closed = legacyRaid(w, oneTank, "Closed Optional", true, closedSeats);
  closed.sql.exec("INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?)", `event:${closed.id}:card-posted`, "1");

  w.at(Date.parse(START) + MINUTE);
  await closed.object.wake();
  assert.deepEqual(await attendeeStates(closed.object), { t1: "confirmed", d1: "waiting" }, "closed optional raid keeps its final seats");
});

test("a raid that becomes optional releases automatic seats and keeps later replies and attendance", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);
  const { id, object, row, sql } = w.raid();

  for (const member of ["m-explicit", "m-away", "m-out"]) addMember(w, member, "raider", "melee");
  w.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Lead', 'gm', '[]', ?)").run(RAID_LEAD, iso(BASE));
  await object.create(id, raidInput(null, false), OFFICER, w.now());
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  await confirmReal(w, raidId, [RAIDER], ["m-away"], ["m-out"]);
  await settle(w, object);
  assert.ok("event" in await object.signup("m-explicit", "m-explicit", "dps", w.now()));
  assert.ok("event" in await object.signup("m-out", "m-out", null, w.now()));
  await settle(w, object);

  const awayResult = await run(w.d1, runAwayFile({ memberId: "m-away", source: "addon", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "travel" }));

  assert.equal(awayResult.kind === "applied" && awayResult.decision.outcome, "saved");
  await settle(w, object);
  assert.deepEqual(await attendeeIds(object), [RAIDER, "m-explicit"].sort());

  assert.ok("event" in await object.edit(raidInput(null, true), (await saved(object)).version, w.now()));
  await settle(w, object);
  assert.deepEqual(await attendeeIds(object), ["m-explicit"], "only the explicit attendee stays in the event");
  assert.deepEqual(recordStates(w, raidId), { "m-away": "out", "m-explicit": "in dps:confirmed", "m-out": "out" }, "stale active automatic signup is cleared while explicit signup, withdrawal and away out rows stay");

  const staleTime = Date.now() - 5 * MINUTE;
  const newerTime = Date.now() + 2 * MINUTE;

  addMember(w, "m-stale", "raider", "melee");
  addMember(w, "m-newer", "raider", "melee");
  const staleChar = Number(w.database.prepare("SELECT id FROM characters WHERE member_id = 'm-stale' AND is_main = 1").get()?.["id"]);
  const newerChar = Number(w.database.prepare("SELECT id FROM characters WHERE member_id = 'm-newer' AND is_main = 1").get()?.["id"]);

  sql.exec("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES ('auto:m-stale', '1'), ('auto:m-newer', '1')");
  w.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (?, 'm-stale', ?, 'in', ?, NULL), (?, 'm-newer', ?, 'in', ?, NULL)")
    .run(raidId, staleChar, iso(staleTime), raidId, newerChar, iso(newerTime));

  await object.wake();
  assert.equal(recordStates(w, raidId)["m-stale"], undefined, "already-persisted stale automatic signup with null event_place is cleared");
  assert.equal(recordStates(w, raidId)["m-newer"], "in", "newer explicit D1 signup is preserved");

  sql.exec("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES ('auto:m-newer', ?)", `dropped:${iso(staleTime)}`);
  w.database.prepare("UPDATE signups SET state = 'late', event_place = 'dps:confirmed' WHERE raid_id = ? AND member_id = 'm-newer'").run(raidId);
  await settle(w, object);
  assert.equal(recordStates(w, raidId)["m-newer"], "late", "the newer reply survives without the old place");

  const started = w.raid();

  await started.object.create(started.id, raidInput(null, true), OFFICER, w.now());
  await started.object.wake();
  const startedRaidId = started.row()?.id ?? assert.fail("started raid exists");

  started.sql.exec("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, '1')", `auto:${RAIDER}`);
  w.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (?, ?, 1, 'in', ?, NULL)")
    .run(startedRaidId, RAIDER, iso(staleTime));
  w.at(Date.parse(START) + HOUR);
  assert.equal(await run(w.d1, recordAttendance({ member_id: RAID_LEAD }, { raidId: startedRaidId, memberId: RAIDER, status: "present", minutes: null, now: w.now() })), "recorded");
  await started.object.wake();
  assert.equal(recordStates(w, startedRaidId)[RAIDER], "in", "started raid signup with attendance is preserved");
  assert.equal(recorded(await run(w.d1, readAttendance({ member_id: RAID_LEAD }, startedRaidId))).length, 1, "recorded attendance is preserved");
});

test("Away clears an earlier optional signup and promotes the next player", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  for (const member of ["t1", "t2"]) addMember(w, member, "raider", "tank");
  const { id, object, row } = w.raid();
  const oneTank = decodeEventInput({ ...raidInput(null, true), options: roleOptions({ tank: 1, healer: 5, dps: 14 }) });

  await object.create(id, oneTank, OFFICER, w.now());
  await object.wake();
  const raidId = row()?.id ?? assert.fail("raid exists");

  assert.ok("event" in await object.signup("t1", "t1", "tank", w.now()));
  w.at(Date.now() + MINUTE);
  assert.ok("event" in await object.signup("t2", "t2", "tank", w.now()));
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "waiting" });
  assert.deepEqual(recordStates(w, raidId), { t1: "in tank:confirmed", t2: "reserve tank:waiting" });

  const away1 = await run(w.d1, runAwayFile({ memberId: "t1", source: "addon", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "work" }));

  assert.equal(away1.kind === "applied" && away1.decision.outcome, "saved");
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t2: "confirmed" }, "sync removes the away explicit attendee and promotes the waiting tank");
  assert.deepEqual(recordStates(w, raidId), { t1: "out", t2: "in tank:confirmed" }, "D1 clears t1's event_place and updates t2 to confirmed");

  assert.ok("event" in await object.signup("t1", "t1", "tank", w.now()));
  await settle(w, object);
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t2: "confirmed", t1: "waiting" }, "newer explicit reply after /away stays");
  assert.deepEqual(recordStates(w, raidId), { t1: "reserve tank:waiting", t2: "in tank:confirmed" });

  const away2 = await run(w.d1, runAwayFile({ memberId: "t2", source: "addon", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "family" }));

  assert.equal(away2.kind === "applied" && away2.decision.outcome, "saved");
  w.at(Date.now() + MINUTE);
  assert.ok("event" in await object.signup("t2", "t2", null, w.now()));
  assert.ok("event" in await object.signup("t2", "t2", "tank", w.now()));
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "waiting" }, "newer rejoin after /away before sync is preserved");
  assert.deepEqual(recordStates(w, raidId), { t1: "in tank:confirmed", t2: "reserve tank:waiting" }, "D1 restores the newer reply instead of staying out");

  assert.ok("event" in await object.signup("t2", "t2", null, w.now()));
  await settle(w, object);
  assert.deepEqual(recordStates(w, raidId), { t1: "in tank:confirmed", t2: "out" });
  const away3 = await run(w.d1, runAwayFile({ memberId: "t1", source: "addon", now: w.now(), from: "2026-09-20", to: "2026-09-21", reason: "other" }));

  assert.equal(away3.kind === "applied" && away3.decision.outcome, "saved");
  assert.equal(recordStates(w, raidId)["t1"], "out tank:confirmed", "/away sets D1 out while keeping the existing event_place");
  w.at(Date.now() + MINUTE);
  const rejoined = await object.signup("t1", "t1", "tank", w.now());

  assert.ok("event" in rejoined);
  assert.equal(rejoined.event.attendees[0]?.joinedAt, w.now(), "the same role after Away is a new reply");
  w.at(Date.now() + MINUTE);
  const repeat = await object.signup("t1", "t1", "tank", w.now());

  assert.ok("event" in repeat);
  assert.equal(repeat.event.version, rejoined.event.version, "a retry leaves the new answer intact");
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed" });
  assert.deepEqual(recordStates(w, raidId), { t1: "in tank:confirmed", t2: "out" }, "same-place newer reply overrides earlier D1 out");

  w.at(Date.parse(START) + MINUTE);
  w.database.prepare("UPDATE signups SET state = 'out', updated_at = ? WHERE raid_id = ? AND member_id = 't1'").run(w.now(), raidId);
  await object.wake();
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed" }, "started optional raid keeps its final attendees");
});

test("a saved official raid stays held when the raid record incorrectly says optional", async t => {
  const { w, object, row } = await officialRaid(t);
  const raidId = row()?.id ?? assert.fail("raid exists");

  w.database.prepare("UPDATE raids SET is_optional = 1, held_until = NULL WHERE id = ?").run(raidId);

  const readEvent = await object.read();

  assert.equal(readEvent?.optional, false, "read preserves explicit optional=false over stale D1");
  assert.deepEqual(await object.signup(RAIDER, "Raider", "tank", w.now()), { error: "Signups are closed.", status: 409 }, "unposted counting raid stays held despite stale D1 is_optional=1");

  await object.wake();
  assert.equal(cards(w.remote.messages).length, 0, "no card posts without confirmed roster");
  assert.equal(Number(w.database.prepare("SELECT is_optional FROM raids WHERE id = ?").get(raidId)?.["is_optional"]), 0, "sync repairs stale D1 is_optional back to 0");
  assert.notEqual(row()?.held_until, null, "sync restores held_until for the unposted counting raid");

  await confirmReal(w, raidId, [RAIDER]);
  await settle(w, object);
  assert.equal(cards(w.remote.messages).length, 1);
  assert.deepEqual(await attendeeIds(object), [RAIDER]);

  w.database.prepare("UPDATE raids SET is_optional = 1 WHERE id = ?").run(raidId);
  await settle(w, object);
  assert.deepEqual(await attendeeIds(object), [RAIDER], "confirmed main seat is preserved");
  assert.equal(Number(w.database.prepare("SELECT is_optional FROM raids WHERE id = ?").get(raidId)?.["is_optional"]), 0, "stale D1 is_optional=1 is repaired back to 0");
});

test("a named tank assignment keeps the healer character after sync even with a tank alt", async t => {
  const { w, id, object, row } = await officialRaid(t);
  addMember(w, "flex", "raider", "healer", "tank");
  const raidId = row()?.id ?? assert.fail("missing raid");

  await confirmReal(w, raidId, ["flex"]);
  await settle(w, object);
  assert.equal((await saved(object)).attendees[0]?.optionId, "healer");
  w.at(Date.now() + MINUTE);
  await object.signup("flex", "Flex", "healer", w.now());
  w.database.prepare("UPDATE signups SET state = 'late' WHERE raid_id = ? AND member_id = 'flex'").run(raidId);
  await confirmReal(w, raidId, ["flex", "main", "late", "tank"]);
  assert.equal(recordStates(w, raidId)["flex"], "late healer:confirmed");
  await settle(w, object);
  assert.equal((await saved(object)).attendees[0]?.optionId, "tank");
  assert.equal(recordStates(w, raidId)["flex"], "late tank:confirmed");
  const character = w.database.prepare("SELECT c.role, c.is_main FROM signups s JOIN characters c ON c.id = s.character_id WHERE s.raid_id = ? AND s.member_id = 'flex'").get(raidId);

  assert.equal(character?.["role"], "healer");
  const event = await object.read() ?? assert.fail("missing event");
  const roster = await run(w.d1, readRoster({ member_id: ROSTER_LEAD }, raidId, "2026-09-20"));

  assert.equal(roster?.members.find(member => member.member_id === "flex")?.role, "tank");
  const shown = await run(w.d1, readCardCharacters(event));
  const details = await run({ DB: w.d1 }, rosterDetails([{ eventId: id, memberId: "flex", optionId: "tank" }]));

  assert.equal(shown?.get("flex")?.is_main, 1);
  assert.equal(details.get(`${id}\tflex`)?.character, `Char ${shown?.get("flex")?.last_name}`);
  assert.equal(character?.["is_main"], 1);
});

const cardFieldList = Schema.Struct({ embeds: Schema.Array(Schema.Struct({ fields: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) })) });

const cardFields = (text: string | undefined) => Schema.decodeUnknownSync(cardFieldList)(JSON.parse(text ?? "")).embeds[0]?.fields ?? [];

const awayField = (text: string | undefined) => cardFields(text).find(field => field.name.startsWith("Away"));

const cardPatches = (w: Awaited<ReturnType<typeof world>>) => w.remote.patchBodies.filter(body => body.includes('"embeds"'));

const gameName = (w: Awaited<ReturnType<typeof world>>, member: string): string => Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(w.database.prepare("SELECT first_name || ' ' || last_name AS name FROM characters WHERE member_id = ? AND is_main = 1").get(member)).name;

test("an official raid card lists members whose signup is out by game name: first post, a seat that goes out with no new version, and the return", async t => {
  const { w, object, row } = await officialRaid(t);

  for (const member of ["t1", "t2", "t3", "away1", "omitted", "gone", "absent"]) addMember(w, member, "raider", "tank");
  const raidId = row()?.id ?? assert.fail("the raid record exists");

  await confirmReal(w, raidId, ["t1"], ["t2"], ["t3"]);
  const at = w.now();
  const out = (member: string, omitted: string | null) => w.database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at, roster_omitted_at) VALUES (?, ?, 'out', ?, ?)").run(raidId, member, at, omitted);

  out("away1", null);
  out("omitted", at);
  out("gone", null);
  w.database.prepare("UPDATE members SET left_at = ? WHERE id = 'gone'").run(at);
  w.database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('absent', '2026-09-20', '2026-09-20', 'work', ?)").run(at);
  await settle(w, object);

  const first = cards(w.remote.messages);

  assert.equal(first.length, 1);
  assert.deepEqual(awayField(JSON.stringify(first[0]?.body)), { name: "Away (1)", value: gameName(w, "away1") }, "the first card lists the member whose signup is out, by game name");
  assert.equal(cardFields(JSON.stringify(first[0]?.body)).at(-1)?.name, "Away (1)", "after the roles");

  const text = JSON.stringify(first[0]?.body);

  for (const other of ["omitted", "gone", "absent", "away1", "work"]) assert.ok(!text.includes(other), `${other} is not on the card`);

  for (const other of ["omitted", "gone", "absent"]) assert.ok(!text.includes(gameName(w, other)), `${other} has no name on the card`);

  const patches = () => cardPatches(w).length;
  const version = async () => (await saved(object)).version;
  const seated = async () => (await saved(object)).attendees.filter(attendee => attendee.status === "confirmed").length;
  const base = patches();
  const attending = await seated();

  w.at(Date.now() + MINUTE);
  assert.ok("event" in await object.signup("t3", "t3", null, w.now()));
  await settle(w, object);
  assert.equal(patches(), base + 1, "the card is updated in place once");
  assert.equal(cards(w.remote.messages).length, 1, "no second card");
  assert.deepEqual(awayField(cardPatches(w).at(-1))?.value.split("\n"), [gameName(w, "away1"), gameName(w, "t3")].sort());
  assert.ok(!cardFields(cardPatches(w).at(-1)).some(field => field.name.startsWith("🛡") && field.value.includes(gameName(w, "t3"))), "the member left the seats");
  assert.ok(patchedBodies(w).every(body => !body.allowed_mentions?.parse.includes("everyone")), "no ping");
  await settle(w, object);
  assert.equal(patches(), base + 1, "a pass with nothing new does not patch again");

  const before = await version();

  addMember(w, "away2", "raider", "tank");
  w.database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (?, 'away2', 'out', ?)").run(raidId, w.now());
  w.at(Date.now() + MINUTE);
  await settle(w, object);
  assert.equal(await version(), before, "the event has no new version");
  assert.equal(patches(), base + 2, "the change shows anyway");
  assert.deepEqual(awayField(cardPatches(w).at(-1))?.value.split("\n"), [gameName(w, "away1"), gameName(w, "away2"), gameName(w, "t3")].sort());
  await settle(w, object);
  assert.equal(patches(), base + 2, "and only once");

  w.database.prepare("UPDATE signups SET state = 'out', updated_at = ? WHERE raid_id = ? AND member_id = 't2'").run(w.now(), raidId);
  w.at(Date.now() + MINUTE);
  await settle(w, object);
  assert.ok(awayField(cardPatches(w).at(-1))?.value.split("\n").includes(gameName(w, "t2")));
  assert.ok(!cardFields(cardPatches(w).at(-1)).some(field => field.name.startsWith("🛡") && field.value.includes(gameName(w, "t2"))));
  const settled = patches();

  await settle(w, object);
  assert.equal(patches(), settled, "and only once");

  assert.ok("event" in await object.signup("t3", "t3", "tank", w.now()));
  await settle(w, object);
  w.database.prepare("UPDATE signups SET state = 'in', updated_at = ? WHERE raid_id = ? AND member_id = 't2'").run(w.now(), raidId);
  await settle(w, object);
  assert.deepEqual(awayField(cardPatches(w).at(-1)), { name: "Away (2)", value: [gameName(w, "away1"), gameName(w, "away2")].sort().join("\n") }, "members who returned are off the Away list");
  assert.equal(await seated(), attending, "the attendance total is the same as before");
  w.database.prepare("DELETE FROM signups WHERE raid_id = ? AND member_id IN ('away1', 'away2')").run(raidId);
  await settle(w, object);
  assert.equal(awayField(cardPatches(w).at(-1)), undefined, "an empty list shows no section");
  const final = patches();

  await settle(w, object);
  assert.equal(patches(), final, "and nothing is drawn again");
  assert.equal(cards(w.remote.messages).length, 1, JSON.stringify(cards(w.remote.messages)));
});

test("Withdraw on an optional raid is not Away: its card shows no Away section, whatever out rows its record has", async t => {
  const w = await world(t);
  const { id, object, row, fire } = w.raid();

  addMember(w, "other", "raider", "tank");
  await object.create(id, raidInput(), OFFICER, w.now());
  await object.signup(RAIDER, "Raider", "tank", w.now());
  await fire();
  w.database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (?, 'other', 'out', ?)").run(row()?.id ?? assert.fail("the raid record exists"), w.now());
  w.at(Date.now() + MINUTE);
  const clickedAt = w.now();

  assert.ok("event" in await object.signup(RAIDER, "Raider", null, clickedAt), "the member withdraws");
  w.at(Date.now() + MINUTE);
  await settle(w, object);
  assert.equal(w.database.prepare("SELECT updated_at FROM signups WHERE raid_id = ? AND member_id = ?").get(row()?.id ?? assert.fail("missing raid"), RAIDER)?.["updated_at"], clickedAt, "background sync keeps the withdrawal time");
  assert.equal(cards(w.remote.messages).length, 1);
  assert.ok(cardPatches(w).length > 0);
  assert.ok(awayField(JSON.stringify(cards(w.remote.messages)[0]?.body)) === undefined && cardPatches(w).every(body => awayField(body) === undefined));
});

const TEN = { tank: 2, healer: 3, dps: 5 } as const;

const tenPlaceInput = (unofficial: boolean): EventInput => decodeEventInput({ ...raidInput(null, false), unofficial, capacity: 10, options: roleOptions(TEN) });

const attendeeRoles = async (object: EventObjectLike) => Object.fromEntries((await saved(object)).attendees.map(attendee => [attendee.memberId, `${attendee.optionId}:${attendee.status}`]));

async function seatedTen(w: Awaited<ReturnType<typeof world>>) {
  w.at(Date.parse(START) - 47 * HOUR);
  const raid = w.raid();
  const members = ["t2", "h1", "h2", "h3", "d1", "d2", "d3", "d4", "d5"] as const;

  await raid.object.create(raid.id, tenPlaceInput(false), OFFICER, w.now());

  for (const member of members) addMember(w, member, "raider", member.startsWith("t") ? "tank" : member.startsWith("h") ? "healer" : "melee");
  confirmRoster(w, raid.row()?.id ?? assert.fail("the raid record exists"), [RAIDER], ...members.map(member => [member] as const));
  await settle(w, raid.object);
  assert.equal((await saved(raid.object)).attendees.length, 10, "the ten confirmed seats are on the card");

  return { ...raid, members };
}

const convert = async (object: EventObjectLike, w: Awaited<ReturnType<typeof world>>) => {
  const edited = await object.edit(tenPlaceInput(true), (await saved(object)).version, w.now());

  assert.ok("event" in edited, "an officer makes the raid unofficial");
  await settle(w, object);
  assert.equal((await saved(object)).version, edited.event.version, "no pass dropped a seat after the edit");
};

test("an official raid with ten confirmed seats keeps every seat and role when an officer makes it unofficial", async t => {
  const w = await world(t);
  const { object, row } = await seatedTen(w);
  const before = await attendeeRoles(object);

  await convert(object, w);
  assert.deepEqual(await attendeeRoles(object), before, "nobody lost a seat or changed role");
  assert.deepEqual(Object.values(before).sort(), ["dps:confirmed", "dps:confirmed", "dps:confirmed", "dps:confirmed", "dps:confirmed", "healer:confirmed", "healer:confirmed", "healer:confirmed", "tank:confirmed", "tank:confirmed"]);
  assert.equal(w.database.prepare("SELECT cancel_reason FROM raids WHERE id = ?").get(row()?.id ?? 0)?.["cancel_reason"], "Made an unofficial group.");

  const version = (await saved(object)).version;

  await settle(w, object);
  assert.equal((await saved(object)).version, version, "another pass changes nothing");
});

test("an unofficial raid that lost its automatic seats gets back only the seats that its record and markers still prove, once", async t => {
  const w = await world(t);
  const { object, sql } = await seatedTen(w);

  await convert(object, w);
  assert.ok("event" in await object.signup("t2", "t2", null, w.now()), "t2 withdraws");

  const current = Schema.decodeUnknownSync(looseStruct({ version: Schema.Finite }))(JSON.parse(String(sql.exec("SELECT snapshot FROM event_state").toArray()[0]?.["snapshot"])));

  sql.exec("UPDATE event_state SET snapshot = ?", JSON.stringify({ ...current, attendees: [], version: current.version + 1 }));
  sql.exec("UPDATE event_posts SET result_ref = 'dropped:2026-09-19T00:00:00.000Z' WHERE job_key = 'auto:d3'");
  sql.exec("DELETE FROM event_posts WHERE job_key = 'auto:d4'");
  w.database.prepare("UPDATE members SET left_at = ? WHERE id = 'h3'").run(w.now());
  w.database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('d5', '2026-09-20', '2026-09-20', 'other', ?)").run(w.now());
  sql.exec("INSERT INTO event_posts (job_key, result_ref) VALUES ('auto:ghost', '1')");

  assert.ok("event" in await object.signup("d1", "d1", "dps", w.now()));

  const recordBefore = JSON.stringify([w.database.prepare("SELECT * FROM raids ORDER BY id").all(), w.database.prepare("SELECT * FROM signups ORDER BY raid_id, member_id").all()]);

  await settle(w, object);
  assert.deepEqual(await attendeeRoles(object), { [RAIDER]: "tank:confirmed", h1: "healer:confirmed", h2: "healer:confirmed", d1: "dps:confirmed", d2: "dps:confirmed" });
  assert.equal(JSON.stringify([w.database.prepare("SELECT * FROM raids ORDER BY id").all(), w.database.prepare("SELECT * FROM signups ORDER BY raid_id, member_id").all()]), recordBefore, "the raid record is untouched: no new official record");
  assert.equal(w.database.prepare("SELECT COUNT(*) AS n FROM raids").get()?.["n"], 1);

  const version = (await saved(object)).version;

  await settle(w, object);
  assert.equal((await saved(object)).version, version, "another pass changes nothing");

  assert.ok("event" in await object.signup("h1", "h1", null, w.now()), "a restored member withdraws");
  await settle(w, object);
  assert.ok(!(await attendeeIds(object)).includes("h1"), "the withdrawal is not undone");
});

test("a raid that was never official, or has no proof in its record, gets no seat back", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);
  const raid = w.raid();

  await raid.object.create(raid.id, tenPlaceInput(true), RAIDER, w.now());
  raid.sql.exec("INSERT INTO event_posts (job_key, result_ref) VALUES (?, '1')", `auto:${RAIDER}`);
  w.database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, event_id, event_version, cancel_reason) VALUES (?, ?, 'Hyjal', 'Hyjal', 10, 0, 'cancelled', ?, 1, 'Made an unofficial group.')").run(START, END, raid.id);
  w.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (?, ?, 1, 'out', ?, 'tank:confirmed')").run(Number(w.database.prepare("SELECT id FROM raids").get()?.["id"]), RAIDER, w.now());
  await settle(w, raid.object);
  assert.deepEqual(await attendeeIds(raid.object), [], "an answer of out is no proof of a seat");
});

test("a full ten-player roster keeps its two tanks, two healers and six DPS when made unofficial", async t => {
  const w = await world(t);
  w.at(Date.parse(START) - 47 * HOUR);
  const { id, object, row, sql, restart } = w.raid();
  const input = tenPlaceInput(false);
  const seats: Seat[] = [];

  for (let i = 0; i < 11; i++) {
    const member = "player-" + i;
    addMember(w, member, "raider", i < 2 ? "tank" : i < 4 ? "healer" : "melee");
    seats.push([member, i === 10 ? "reserve" : "main"]);
  }

  await object.create(id, input, OFFICER, w.now());
  const raidId = row()?.id ?? assert.fail("missing raid");
  await confirmReal(w, raidId, ...seats);
  await settle(w, object);
  const before = await saved(object);

  assert.equal(before.attendees.filter(a => a.status === "confirmed").length, 10);
  const edited = await object.edit({ ...input, unofficial: true }, before.version, w.now());

  assert.ok("event" in edited);
  await settle(w, object);
  const after = await saved(object);

  assert.equal(after.attendees.length, 10);
  assert.equal(after.attendees.filter(a => a.status === "confirmed").length, 10);
  assert.deepEqual(after.options.map(option => option.capacity), [2, 3, 5]);
  assert.equal(row()?.status, "cancelled");

  sql.exec("UPDATE event_state SET snapshot = json_set(snapshot, '$.attendees', json('[]'), '$.version', ?)", after.version + 10);
  const recovered = restart();

  await settle(w, recovered);
  const restored = await saved(recovered);

  assert.equal(restored.attendees.filter(a => a.status === "confirmed").length, 10);
  assert.deepEqual(restored.options.map(option => option.capacity), [2, 3, 5]);
  assert.deepEqual(await attendeeIds(recovered), before.attendees.map(a => a.memberId).sort());

  assert.ok("event" in await recovered.signup("player-10", "Reserve", "dps", w.now()));
  assert.equal((await attendeeRoles(recovered))["player-10"], "dps:waiting");
  assert.ok("event" in await recovered.signup("player-0", "Tank", null, w.now()));
  assert.equal((await attendeeRoles(recovered))["player-10"], "dps:confirmed");
});

test("EventStore isolates, persists, and clears postOnce attempt records across lifecycle transitions", () => {
  const store = new EventStore(sqliteEventSql());
  const key = "event:evt1:card";
  const channel = "300000000000000001";

  assert.equal(store.postAttempt(key, channel), null);
  assert.equal(store.beginPostAttempt(key, channel, "700000000000000010"), true);
  assert.equal(store.beginPostAttempt(key, channel, "700000000000000011"), false, "duplicate start is rejected");
  assert.deepEqual(store.postAttempt(key, channel), { headBeforePost: "700000000000000010", scanAfter: null, scanMatchId: null });

  assert.equal(store.beginPostAttempt(key, "300000000000000002", null), true);
  assert.deepEqual(store.postRefs("event:evt1:"), []);

  assert.equal(store.updatePostAttempt(key, channel, { scanAfter: "700000000000000110", scanMatchId: "700000000000000050" }), true);
  assert.deepEqual(store.postAttempt(key, channel), { headBeforePost: "700000000000000010", scanAfter: "700000000000000110", scanMatchId: "700000000000000050" });

  store.applyCard("evt1", { type: "officerReposts" });
  assert.equal(store.postAttempt(key, channel), null, "repostCard clears stored attempts");
  assert.equal(store.postAttempt(key, "300000000000000002"), null);

  assert.equal(store.beginPostAttempt(key, channel, null), true);
  store.applyCard("evt1", { type: "answered" });
  assert.equal(store.postAttempt(key, channel), null, "applyCard answered clears stored attempts");

  assert.equal(store.beginPostAttempt("event:evt1:note", channel, null), true);
  store.forgetPostRef("event:evt1:note");
  assert.equal(store.postAttempt("event:evt1:note", channel), null, "forgetPostRef clears stored attempts");

  assert.equal(store.beginPostAttempt("event:evt1:note", channel, null), true);
  store.finishRemoval();
  assert.equal(store.postAttempt("event:evt1:note", channel), null, "finishRemoval clears stored attempts");
});

test("unconfirmed official raid expires without automation", async t => {
  const w = await world(t);
  const startMs = Date.parse(START);
  const endMs = Date.parse(END);
  const sent: string[] = [];

  w.at(startMs - 20 * MINUTE);
  const { id, object, row, alarm, fire } = w.raid();
  await object.create(id, raidInput(null, false), OFFICER, w.now());

  await fire();
  assert.equal(alarm(), startMs, "next roster check is capped at startsAt");
  assert.equal(w.remote.messages.length, 0);

  const maintEnv = {
    PUBLIC_SITE_ORIGIN: "https://events.example",
    DB: w.d1,
    JOBS: { async send(input: { readonly id: string }) { sent.push(input.id); } },
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL,
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS,
    FORM_SECRET: SECRET,
    AI: { async run() { return { response: "" }; } },
    AI_GATEWAY_NAME: "gw",
    AI_REVIEW_MODEL: "m",
  };

  await run(maintEnv, runRaidMaintenance(maintEnv, iso(startMs - 10 * MINUTE), noopTelemetry));
  assert.deepEqual(sent, [], "held raid triggers no pre-raid automation");

  await fire();
  const expired = await saved(object);
  const raidRecord = w.database.prepare("SELECT status, cancel_reason, cancelled_at, held_until FROM raids WHERE event_id = ?").get(id);
  const indexRecord = w.database.prepare("SELECT status, work_due_at FROM event_index WHERE id = ?").get(id);

  assert.equal(expired.status, "cancelled");
  assert.equal(expired.deliveryStatus, "posted");
  assert.equal(alarm(), null);
  assert.equal(indexRecord?.["status"], "cancelled");
  assert.equal(indexRecord?.["work_due_at"], null);
  assert.equal(raidRecord?.["status"], "cancelled");
  assert.equal(raidRecord?.["cancel_reason"], "No roster was confirmed before the raid started.");
  assert.notEqual(raidRecord?.["cancelled_at"], null);
  assert.notEqual(raidRecord?.["held_until"], null);
  assert.equal(w.remote.messages.length, 0, "no public card or cancellation notice is sent");

  for (const at of [startMs, endMs - 10 * MINUTE, endMs, endMs + 20 * MINUTE]) {
    await run(maintEnv, runRaidMaintenance(maintEnv, iso(at), noopTelemetry));
  }

  assert.deepEqual(sent, []);
  assert.equal(row()?.status, "cancelled");
});

test("expired hold survives a missed alarm", async t => {
  const w = await world(t);
  const startMs = Date.parse(START);
  const endMs = Date.parse(END);

  w.at(startMs - 2 * HOUR);
  const { id, object, restart, alarm } = w.raid();
  await object.create(id, raidInput(null, false), OFFICER, w.now());
  await object.wake();
  assert.equal(w.remote.messages.length, 0);

  w.at(endMs + 2 * HOUR);
  const recovered = restart();
  await recovered.wake();

  const expired = await saved(recovered);
  const raidRecord = w.database.prepare("SELECT status, cancel_reason, cancelled_at, held_until FROM raids WHERE event_id = ?").get(id);
  const indexRecord = w.database.prepare("SELECT status, work_due_at FROM event_index WHERE id = ?").get(id);

  assert.equal(expired.status, "cancelled");
  assert.equal(expired.deliveryStatus, "posted");
  assert.equal(alarm(), null);
  assert.equal(indexRecord?.["status"], "cancelled");
  assert.equal(indexRecord?.["work_due_at"], null);
  assert.equal(raidRecord?.["status"], "cancelled");
  assert.equal(raidRecord?.["cancel_reason"], "No roster was confirmed before the raid started.");
  assert.notEqual(raidRecord?.["cancelled_at"], null);
  assert.notEqual(raidRecord?.["held_until"], null);
  assert.equal(w.remote.messages.length, 0);
});

test("concurrent roster confirmation wins over unconfirmed raid expiry", async t => {
  const EventObject = await loadEventObject();
  const { database, d1 } = openMigratedDatabase();
  const remote = discord();

  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(START) - 20 * MINUTE });
  t.mock.method(globalThis, "fetch", remote.transport);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[\"raid_lead\"]', ?)").run(OFFICER, iso(Date.now()));
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider', 'raider', '[]', ?)").run(RAIDER, iso(Date.now()));
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Tank', 'Alt', 'Warrior', 'Protection', 'tank', 1)").run(RAIDER);

  let injectConfirm = false;
  let injected = false;
  let raidId = 0;

  const prepareRacing = (query: string) => {
    let stmt = d1.prepare(query);

    if (!query.includes("raid_roster_proposals") || !query.includes("status = 'confirmed'")) return stmt;

    const wrapped: typeof stmt = {
      bind(...values) {
        stmt = stmt.bind(...values);

        return wrapped;
      },
      run: () => stmt.run(),
      all: () => stmt.all(),
      async first<T extends object>() {
        const result = await stmt.first<T>();

        if (injectConfirm && !injected && result === null && raidId > 0) {
          injected = true;
          const at = iso(Date.now() - 1_000);

          database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_at, confirmed_by) VALUES ('race-confirm', ?, ?, 'confirmed', ?, ?, ?, ?)")
            .run(raidId, OFFICER, START, at, at, OFFICER);
        }

        return result;
      },
    };

    return wrapped;
  };

  const d1Batch = d1.batch;

  const racingD1: D1Database = d1Batch === undefined
    ? { prepare: prepareRacing }
    : { prepare: prepareRacing, batch: statements => d1Batch.call(d1, statements) };

  const env = { DB: racingD1, FORM_SECRET: SECRET, DISCORD_BOT_TOKEN: "synthetic-bot-token", DISCORD_GUILD_ID: GUILD, PUBLIC_SITE_ORIGIN: "https://events.example", DISCORD_OFFICERS_CHANNEL_ID: OFFICERS };
  const id = "abc0000000009999";
  let alarm: number | null = null;
  const storage: StubStorage = { sql: sqliteEventSql(), setAlarm: async at => { alarm = at; }, getAlarm: async () => alarm, deleteAlarm: async () => { alarm = null; } };
  const object = new EventObject({ storage }, env);

  await object.create(id, raidInput(null, false), OFFICER, iso(Date.now()));
  raidId = Number(database.prepare("SELECT id FROM raids WHERE event_id = ?").get(id)?.["id"] ?? 0);
  assert.ok(raidId > 0);

  t.mock.timers.setTime(Date.parse(START));
  injectConfirm = true;
  await object.wake();

  assert.equal(injected, true);
  assert.equal((await saved(object)).status, "published", "confirmed proposal must prevent DO expiry");
  assert.equal(database.prepare("SELECT status FROM raids WHERE id = ?").get(raidId)?.["status"], "planned", "raid record must stay planned when proposal confirmed concurrently");
  assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = 'race-confirm'").get()?.["status"], "confirmed");
  database.close();
});

test("away prevents a waiting explicit signup from returning through promotion", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  for (const member of ["t1", "t2", "t3"]) addMember(w, member, "raider", "tank");
  const opt = w.raid();
  const oneTankOpt = decodeEventInput({ ...raidInput(null, true), options: roleOptions({ tank: 1, healer: 5, dps: 14 }) });

  await opt.object.create(opt.id, oneTankOpt, OFFICER, w.now());
  await opt.object.wake();
  const optRaidId = opt.row()?.id ?? assert.fail("optional raid exists");

  assert.ok("event" in await opt.object.signup("t1", "t1", "tank", w.now()));
  w.at(Date.now() + MINUTE);
  assert.ok("event" in await opt.object.signup("t2", "t2", "tank", w.now()));
  w.at(Date.now() + MINUTE);
  assert.ok("event" in await opt.object.signup("t3", "t3", "tank", w.now()));
  await settle(w, opt.object);
  assert.deepEqual(await attendeeStates(opt.object), { t1: "confirmed", t2: "waiting", t3: "waiting" });

  const awayOpt = await run(w.d1, runAwayFile({ memberId: "t2", source: "chat", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "work" }));

  assert.equal(awayOpt.kind === "applied" && awayOpt.decision.outcome, "saved");
  w.at(Date.now() + MINUTE);
  const t1LeftOpt = await opt.object.signup("t1", "t1", null, w.now());

  assert.ok("event" in t1LeftOpt);
  await run(w.d1, syncRaidMemberSignup(t1LeftOpt.event, "t1", w.now(), 99));
  assert.equal(recordStates(w, optRaidId)["t2"], "out tank:waiting", "promotion sync must not restore away waiting signup in D1");
  await settle(w, opt.object);
  assert.deepEqual(await attendeeStates(opt.object), { t3: "confirmed" }, "optional raid drops away waiting member and promotes t3");
  assert.deepEqual(recordStates(w, optRaidId), { t1: "out", t2: "out", t3: "in tank:confirmed" });

  for (const member of ["o1", "o2", "o3"]) addMember(w, member, "raider", "tank");
  const off = w.raid();
  const oneTankOff = decodeEventInput({ ...raidInput(null, false), options: roleOptions({ tank: 1, healer: 5, dps: 14 }) });

  await off.object.create(off.id, oneTankOff, OFFICER, w.now());
  const offRaidId = off.row()?.id ?? assert.fail("official raid exists");

  await confirmReal(w, offRaidId, ["o1"]);
  await settle(w, off.object);
  assert.ok("event" in await off.object.signup("o2", "o2", "tank", w.now()));
  w.at(Date.now() + MINUTE);
  assert.ok("event" in await off.object.signup("o3", "o3", "tank", w.now()));
  await settle(w, off.object);
  assert.deepEqual(await attendeeStates(off.object), { o1: "confirmed", o2: "waiting", o3: "waiting" });

  const awayOff = await run(w.d1, runAwayFile({ memberId: "o2", source: "chat", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "travel" }));

  assert.equal(awayOff.kind === "applied" && awayOff.decision.outcome, "saved");
  w.at(Date.now() + MINUTE);
  const o1Left = await off.object.signup("o1", "o1", null, w.now());

  assert.ok("event" in o1Left);
  await run(w.d1, syncRaidMemberSignup(o1Left.event, "o1", w.now(), 99));
  assert.equal(recordStates(w, offRaidId)["o2"], "out tank:waiting", "official raid promotion sync must not restore away waiting signup in D1");
  await settle(w, off.object);
  assert.deepEqual(await attendeeStates(off.object), { o3: "confirmed" }, "official raid drops away waiting member and promotes o3");
  assert.deepEqual(recordStates(w, offRaidId), { o1: "out", o2: "out", o3: "in tank:confirmed" });
});

test("a delayed placement upsert cannot overwrite a newer absence", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  for (const member of ["t1", "t2"]) addMember(w, member, "raider", "tank");
  const { id, object, row, restart } = w.raid();
  const oneTank = decodeEventInput({ ...raidInput(null, true), options: roleOptions({ tank: 1, healer: 5, dps: 14 }) });

  await object.create(id, oneTank, OFFICER, w.now());
  await object.wake();
  const raidId = row()?.id ?? assert.fail("raid exists");

  assert.ok("event" in await object.signup("t1", "t1", "tank", w.now()));
  w.at(Date.now() + MINUTE);
  assert.ok("event" in await object.signup("t2", "t2", "tank", w.now()));
  await settle(w, object);

  const withdrew = await object.signup("t1", "t1", null, w.now());

  assert.ok("event" in withdrew);
  const delayedPromotedSnapshot = withdrew.event;

  w.at(Date.now() + MINUTE);
  const away = await run(w.d1, runAwayFile({ memberId: "t2", source: "addon", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "family" }));

  assert.equal(away.kind === "applied" && away.decision.outcome, "saved");
  await run(w.d1, syncRaidRecord(delayedPromotedSnapshot, w.now(), undefined, { snapshotSeq: 500 }));
  assert.equal(recordStates(w, raidId)["t2"], "out tank:waiting", "delayed upsert with higher unrelated snapshotSeq must not overwrite newer absence");

  const reopened = restart();

  await settle(w, reopened);
  assert.deepEqual(await attendeeStates(reopened), {});
  assert.equal(recordStates(w, raidId)["t2"], "out");
});

test("away removes an automatic confirmed main", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);
  const { id, object, row, sql, restart } = w.raid();

  await object.create(id, raidInput(null, false), OFFICER, w.now());

  for (const member of ["t1", "t2"]) addMember(w, member, "raider", "tank");
  const raidId = row()?.id ?? assert.fail("raid exists");

  await confirmReal(w, raidId, ["t1"], ["t2"]);
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed", t2: "confirmed" });
  assert.equal(sql.exec<{ result_ref: string }>("SELECT result_ref FROM event_posts WHERE job_key = 'auto:t1'").toArray()[0]?.result_ref, "1");

  const away = await run(w.d1, runAwayFile({ memberId: "t1", source: "chat", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "work" }));

  assert.equal(away.kind === "applied" && away.decision.outcome, "saved");
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t2: "confirmed" });
  assert.deepEqual(recordStates(w, raidId), { t1: "out", t2: "in tank:confirmed" });
  assert.equal(sql.exec<{ result_ref: string }>("SELECT result_ref FROM event_posts WHERE job_key = 'auto:t1'").toArray().length, 0);
  assert.equal(sql.exec<{ result_ref: string }>("SELECT result_ref FROM event_posts WHERE job_key = 'auto-restore:t1'").toArray().length, 0);

  const reopened = restart();

  await settle(w, reopened);
  assert.deepEqual(await attendeeStates(reopened), { t2: "confirmed" });
});

test("a newer explicit same-role rejoin survives an active absence", async t => {
  const { w, object, row } = await officialRaid(t);

  addMember(w, "t1", "raider", "tank");
  const raidId = row()?.id ?? assert.fail("official raid exists");

  await confirmReal(w, raidId, ["t1"]);
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed" });

  const away = await run(w.d1, runAwayFile({ memberId: "t1", source: "chat", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "work" }));

  assert.equal(away.kind === "applied" && away.decision.outcome, "saved");
  w.at(Date.now() + MINUTE);
  const rejoinAt = w.now();
  const rejoined = await object.signup("t1", "t1", "tank", rejoinAt);

  assert.ok("event" in rejoined);
  assert.equal(rejoined.event.attendees.find(attendee => attendee.memberId === "t1")?.joinedAt, rejoinAt, "same-role rejoin after Away on an official raid replaces joinedAt");

  for (let round = 0; round < 3; round++) await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed" });
  assert.equal(recordStates(w, raidId)["t1"], "in tank:confirmed");
  assert.equal(awayField(cardPatches(w).at(-1)), undefined);

  addMember(w, "o1", "raider", "tank");
  const opt = w.raid();

  await opt.object.create(opt.id, raidInput(null, true), OFFICER, w.now());
  await opt.object.wake();
  const optRaidId = opt.row()?.id ?? assert.fail("optional raid exists");

  assert.ok("event" in await opt.object.signup("o1", "o1", "tank", w.now()));
  await settle(w, opt.object);
  const optAway = await run(w.d1, runAwayFile({ memberId: "o1", source: "chat", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "travel" }));

  assert.equal(optAway.kind === "applied" && optAway.decision.outcome, "saved");
  w.at(Date.now() + MINUTE);
  const optRejoinAt = w.now();
  const optRejoined = await opt.object.signup("o1", "o1", "tank", optRejoinAt);

  assert.ok("event" in optRejoined);
  assert.equal(optRejoined.event.attendees.find(attendee => attendee.memberId === "o1")?.joinedAt, optRejoinAt);
  await settle(w, opt.object);
  assert.deepEqual(await attendeeStates(opt.object), { o1: "confirmed" });
  assert.equal(recordStates(w, optRaidId)["o1"], "in tank:confirmed");
});

test("equal-time absence wins without proof of a later choice", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  for (const member of ["t1", "t2"]) addMember(w, member, "raider", "tank");
  const { id, object, row } = w.raid();

  await object.create(id, raidInput(null, true), OFFICER, w.now());
  await object.wake();
  const raidId = row()?.id ?? assert.fail("raid exists");

  const sameInstant = w.now();
  const joined = await object.signup("t1", "t1", "tank", sameInstant);

  assert.ok("event" in joined);
  await run(w.d1, syncRaidRecord(joined.event, sameInstant));
  const away = await run(w.d1, runAwayFile({ memberId: "t1", source: "chat", now: sameInstant, from: "2026-09-20", to: "2026-09-20", reason: "work" }));

  assert.equal(away.kind === "applied" && away.decision.outcome, "saved");
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), {}, "equal-time absence supersedes signup without sequence proof");
  assert.equal(recordStates(w, raidId)["t1"], "out");

  assert.ok("event" in await object.signup("t1", "t1", "tank", sameInstant));
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), {}, "equal-time rejoin at absence instant still loses to absence");
  assert.equal(recordStates(w, raidId)["t1"], "out");

  const seqInstant = w.now();

  assert.ok("event" in await object.signup("t2", "t2", "tank", seqInstant));
  assert.ok("event" in await object.signup("t2", "t2", null, seqInstant));
  assert.ok("event" in await object.signup("t2", "t2", "tank", seqInstant));
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t2: "confirmed" }, "equal-time Event rejoin with higher memberSeq survives Event withdrawal");
  assert.equal(recordStates(w, raidId)["t2"], "in tank:confirmed");
});

test("an expired or unrelated absence does not block a signup", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  for (const member of ["t1", "t2"]) addMember(w, member, "raider", "tank");
  const { id, object, row } = w.raid();

  await object.create(id, raidInput(null, true), OFFICER, w.now());
  await object.wake();
  const raidId = row()?.id ?? assert.fail("raid exists");

  w.database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('t1', '2026-09-18', '2026-09-19', 'work', ?), ('t1', '2026-09-21', '2026-09-22', 'travel', ?), ('t2', '2026-09-20', '2026-09-20', 'family', ?)")
    .run(w.now(), w.now(), w.now());

  assert.ok("event" in await object.signup("t1", "t1", "tank", w.now()));
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed" }, "non-matching guild dates and another member's absence do not block t1");
  assert.equal(recordStates(w, raidId)["t1"], "in tank:confirmed");
});

test("removing away before the first projection cannot restore a signup", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);
  addMember(w, "t1", "raider", "tank");
  const { id, object, row } = w.raid();

  await object.create(id, raidInput(null, true), OFFICER, w.now());
  await object.wake();
  const raidId = row()?.id ?? assert.fail("raid exists");

  assert.ok("event" in await object.signup("t1", "t1", "tank", w.now()));
  assert.equal(recordStates(w, raidId)["t1"], undefined, "signup has not projected to D1 yet");

  w.at(Date.now() + MINUTE);
  const away = await run(w.d1, runAwayFile({ memberId: "t1", source: "chat", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "work" }));

  assert.ok(away.kind === "applied" && away.decision.outcome === "saved");
  const token = away.decision.notice.noticeId ?? assert.fail("missing noticeId");

  w.at(Date.now() + MINUTE);
  assert.equal(await run(w.d1, awayRemove({ member_id: "t1" }, { removalToken: token })), "removed");
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), {}, "removing away before first projection must not restore the earlier signup");
  assert.equal(recordStates(w, raidId)["t1"], undefined);

  w.at(Date.now() + MINUTE);
  assert.ok("event" in await object.signup("t1", "t1", "tank", w.now()));
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), { t1: "confirmed" }, "a fresh explicit signup after removal is accepted");
  assert.equal(recordStates(w, raidId)["t1"], "in tank:confirmed");
});

test("card thread and reminders agree after away and rejoin", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);

  for (const member of ["t1", "t2"]) addMember(w, member, "raider", "tank");
  const { id, object, row, sql } = w.raid();
  const withReminder = decodeEventInput({ ...raidInput(null, false), reminderMinutes: [30] });

  await object.create(id, withReminder, OFFICER, w.now());
  const raidId = row()?.id ?? assert.fail("raid exists");

  await confirmReal(w, raidId, ["t1"], ["t2"]);
  await settle(w, object);
  const threadId = sql.exec<{ result_ref: string }>("SELECT result_ref FROM event_posts WHERE job_key = 'event-thread'").toArray()[0]?.result_ref ?? assert.fail("missing event thread");

  assert.ok(w.remote.threadMembers.includes(`PUT /channels/${threadId}/thread-members/t1`));
  assert.ok(w.remote.threadMembers.includes(`PUT /channels/${threadId}/thread-members/t2`));

  const away = await run(w.d1, runAwayFile({ memberId: "t1", source: "chat", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "work" }));

  assert.equal(away.kind === "applied" && away.decision.outcome, "saved");
  await settle(w, object);
  assert.ok(w.remote.threadMembers.includes(`DELETE /channels/${threadId}/thread-members/t1`), "away removes member from event thread");
  assert.deepEqual(awayField(cardPatches(w).at(-1)), { name: "Away (1)", value: gameName(w, "t1") });

  w.at(Date.parse(START) - 30 * MINUTE);
  await object.wake();
  const reminderAway = w.remote.messages.filter(message => message.channel === threadId);

  assert.equal(reminderAway.length, 1);
  assert.match(reminderAway[0]?.content ?? "", /<@t2>/u);
  assert.doesNotMatch(reminderAway[0]?.content ?? "", /<@t1>/u);

  const second = w.raid();

  w.at(Date.parse(START) - 47 * HOUR);

  for (const member of ["t3", "t4"]) addMember(w, member, "raider", "tank");
  await second.object.create(second.id, withReminder, OFFICER, w.now());
  const secondRaidId = second.row()?.id ?? assert.fail("second raid exists");

  await confirmReal(w, secondRaidId, ["t3"], ["t4"]);
  await settle(w, second.object);
  const secondThread = second.sql.exec<{ result_ref: string }>("SELECT result_ref FROM event_posts WHERE job_key = 'event-thread'").toArray()[0]?.result_ref ?? assert.fail("missing second thread");

  const awaySecond = await run(w.d1, runAwayFile({ memberId: "t3", source: "chat", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "travel" }));

  assert.equal(awaySecond.kind === "applied" && awaySecond.decision.outcome, "saved");
  await settle(w, second.object);
  assert.ok(w.remote.threadMembers.includes(`DELETE /channels/${secondThread}/thread-members/t3`), "away removes t3 from thread");

  w.at(Date.now() + MINUTE);
  assert.ok("event" in await second.object.signup("t3", "t3", "tank", w.now()));
  await settle(w, second.object);
  const t3ThreadOps = w.remote.threadMembers.filter(entry => entry.endsWith(`/channels/${secondThread}/thread-members/t3`));

  assert.equal(t3ThreadOps.at(-1), `PUT /channels/${secondThread}/thread-members/t3`, "rejoin puts member back in thread");
  assert.equal(awayField(cardPatches(w).at(-1)), undefined, "rejoin clears Away on the card");
  assert.ok(cardFields(cardPatches(w).at(-1)).some(field => field.value.includes(gameName(w, "t3"))), "rejoin restores member on the card seats");

  w.at(Date.parse(START) - 30 * MINUTE);
  await second.object.wake();
  const reminderRejoined = w.remote.messages.filter(message => message.channel === secondThread);

  assert.equal(reminderRejoined.length, 1);
  assert.match(reminderRejoined[0]?.content ?? "", /<@t3>/u);
  assert.match(reminderRejoined[0]?.content ?? "", /<@t4>/u);
});

test("automatic seats cannot oscillate or restore after optional toggle and removed away notice", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);
  const { id, object, row } = w.raid();

  for (const member of ["t1", "t2"]) addMember(w, member, "raider", "tank");

  await object.create(id, raidInput(null, false), OFFICER, w.now());
  const raidId = row()?.id ?? assert.fail("raid exists");

  await confirmReal(w, raidId, ["t1"], ["t2"]);
  await settle(w, object);

  const v1 = (await object.read())?.version ?? assert.fail("missing version");
  assert.ok("event" in await object.edit(decodeEventInput({ ...raidInput(null, true) }), v1, w.now()));
  await settle(w, object);

  const away = await run(w.d1, runAwayFile({ memberId: "t1", source: "chat", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "travel" }));
  assert.equal(away.kind === "applied" && away.decision.outcome, "saved");
  const tokenRow = w.database.prepare("SELECT removal_token FROM absences WHERE member_id = 't1'").get();
  const token = Schema.decodeUnknownSync(Schema.String)(tokenRow?.["removal_token"]);

  w.at(Date.now() + MINUTE);
  assert.notEqual(await run(w.d1, awayRemove({ member_id: "t1" }, { removalToken: token })), "already_removed");

  const v2 = (await object.read())?.version ?? assert.fail("missing version");
  assert.ok("event" in await object.edit(decodeEventInput({ ...raidInput(null, false) }), v2, w.now()));
  await settle(w, object);

  const versionAfterSettle = (await object.read())?.version;
  assert.ok(versionAfterSettle !== undefined);

  for (let i = 0; i < 4; i += 1) {
    await object.wake();
  }

  assert.equal((await object.read())?.version, versionAfterSettle, "repeated wakes must not oscillate event version");
  assert.deepEqual(await attendeeStates(object), { t2: "confirmed" });
  assert.equal(recordStates(w, raidId)["t1"], undefined);
});

test("a failed wake one second before start still reconciles away after start", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);
  const { id, object, row } = w.raid();
  addMember(w, "t1", "raider", "tank");

  await object.create(id, raidInput(null, true), OFFICER, w.now());
  const raidId = row()?.id ?? assert.fail("raid exists");

  assert.ok("event" in await object.signup("t1", "t1", "tank", w.now()));
  await settle(w, object);

  w.at(Date.parse(START) - 1_000);
  const away = await run(w.d1, runAwayFile({ memberId: "t1", source: "chat", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "other" }));
  assert.equal(away.kind === "applied" && away.decision.outcome, "saved");

  w.at(Date.parse(START) + 5_000);
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), {});
  assert.equal(recordStates(w, raidId)["t1"], "out");
});

test("overlapping absences compare created_at numerically across Z and .500Z formats", async t => {
  const w = await world(t);

  w.at(Date.parse("2026-09-19T02:00:00.250Z"));
  const { id, object, row } = w.raid();
  addMember(w, "t1", "raider", "tank");

  await object.create(id, raidInput(null, true), OFFICER, w.now());
  const raidId = row()?.id ?? assert.fail("raid exists");

  assert.ok("event" in await object.signup("t1", "t1", "tank", "2026-09-19T02:00:00.250Z"));
  await settle(w, object);

  w.database.prepare("INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES ('t1', '2026-09-20', '2026-09-20', '2026-09-19T02:00:00Z')").run();
  w.database.prepare("INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES ('t1', '2026-09-20', '2026-09-20', '2026-09-19T02:00:00.500Z')").run();

  w.at(Date.parse("2026-09-19T03:00:00.000Z"));
  await settle(w, object);
  assert.deepEqual(await attendeeStates(object), {});
  assert.equal(recordStates(w, raidId)["t1"], "out");
});

test("EventRaidStore.upsertAttendeeSignup SQL conflict guard blocks stale placement after concurrent away", async t => {
  const w = await world(t);

  w.at(Date.parse(START) - 47 * HOUR);
  const { id, object, row } = w.raid();
  addMember(w, "t1", "raider", "tank");

  await object.create(id, raidInput(null, true), OFFICER, w.now());
  const raidId = row()?.id ?? assert.fail("raid exists");

  const joinedAt = w.now();
  assert.ok("event" in await object.signup("t1", "t1", "tank", joinedAt));
  await settle(w, object);

  w.at(Date.now() + MINUTE);
  const away = await run(w.d1, runAwayFile({ memberId: "t1", source: "chat", now: w.now(), from: "2026-09-20", to: "2026-09-20", reason: "work" }));
  assert.equal(away.kind === "applied" && away.decision.outcome, "saved");

  const charRow = w.database.prepare("SELECT id FROM characters WHERE member_id = 't1'").get();
  const characterId = Schema.decodeUnknownSync(Schema.Finite)(charRow?.["id"]);
  const eventVersion = (await object.read())?.version ?? assert.fail("missing version");

  const changed = await run(w.d1, Effect.flatMap(EventRaidStore, store => store.upsertAttendeeSignup({
    memberId: "t1",
    characterId,
    state: "in",
    now: w.now(),
    place: "tank:confirmed",
    joinedAt,
    explicit: true,
    memberSeq: 1,
    fenceSeq: 500,
    raidId,
    eventVersion,
    localDate: "2026-09-20",
  })));

  assert.equal(changed, false);
  assert.equal(recordStates(w, raidId)["t1"], "out tank:confirmed");
});
