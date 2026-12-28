import { deferred } from "./away-fixture.ts";
import { eventObjectModule, type StubStorage } from "./event-object-fixture.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { readRaid } from "../src/domain/raid-commands.ts";
import { sha256Hex } from "../src/sha256-hex.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { eventTools } from "../src/agent-events.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { eventSignupOperation } from "../src/capabilities/event-signup.ts";
import { signCommandId, type CommandComponentInput, type CommandInput } from "../src/command-context.ts";
import { prepareEventComponent, type EventAppEnv } from "../src/events.ts";
import { decodeEventInput, roleOptions, type EventInput } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { syncRaidRecord } from "../src/events-raid-record.ts";
import { INVALID_SIGNUP_OPERATION_ERROR, SIGNUP_OPERATION_CONFLICT_ERROR, type SignupCallOptions } from "../src/events-signup-owner.ts";
import { drainPendingSignupCharacters } from "../src/events-signup-projection.ts";
import { run, type WithDb, runPrepared, runPure } from "./run-effect.ts";
import { EventStore } from "../src/events-store.ts";
import { handleRaidCommand, signupWithdraw } from "../src/raid-commands.ts";
import { applyRaidSignup, applyRaidWithdrawal } from "../src/raid-event-signup.ts";
import { prepareNudgeComponent } from "../src/signup-reminders.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";

const GUILD = "200000000000000001";

const CHANNEL = "300000000000000002";

const OFFICERS_CHANNEL = "300000000000000003";

const BOT = "100000000000000001";

const OFFICER = "400000000000000009";

const MEMBER = "400000000000000001";

const OTHER = "400000000000000002";

const EVENT_WED = "abcdef0123456781";

const EVENT_SUN = "abcdef0123456782";

const NOW = "2026-11-04T12:00:00.000Z";

const LATER = "2026-11-04T12:05:00.000Z";

const WED_START = "2026-11-05T02:00:00.000Z";

const WED_END = "2026-11-05T04:00:00.000Z";

const SUN_START = "2026-11-09T02:00:00.000Z";

const SUN_END = "2026-11-09T04:00:00.000Z";

const SECRET = "synthetic-raid-signup-replay-secret-32-chars";

const PERMISSIONS = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n) | (1n << 34n) | (1n << 35n) | (1n << 38n));

const replySchema = Schema.Struct({ type: Schema.Finite, data: Schema.Struct({ content: Schema.String, flags: Schema.Finite }) });

const signupRowSchema = Schema.Struct({
  character_id: Schema.NullOr(Schema.Finite),
  state: Schema.String,
  event_place: Schema.NullOr(Schema.String),
});

const evidenceRowSchema = Schema.Struct({
  raid_id: Schema.Finite,
  member_id: Schema.String,
  updated_at: Schema.String,
  source: Schema.String,
});

const receiptRowSchema = Schema.Struct({
  member_id: Schema.String,
  operation_id: Schema.String,
  digest: Schema.String,
  outcome: Schema.String,
  payload: Schema.String,
});

type EventObjectClass = new (ctx: { readonly storage: StubStorage }, env: { readonly DB: D1Database }) => EventObjectStub;

async function loadEventObject(): Promise<EventObjectClass> {
  const loaded = await eventObjectModule();

  return Schema.decodeUnknownSync(Schema.Struct({ EventObject: Schema.declare((value): value is EventObjectClass => value instanceof Function) }))(loaded).EventObject;
}

function raidInput(title: string, startsAt: string, endsAt: string, optional: boolean): EventInput {
  return decodeEventInput({
    kind: "raid",
    optional,
    title,
    description: "",
    startsAt,
    endsAt,
    timeZone: "America/Chicago",
    channelId: CHANNEL,
    status: "published",
    capacity: 10,
    options: roleOptions({ tank: 1, healer: 2, dps: 7 }),
    reminderMinutes: [30],
    repeat: null,
  });
}

async function createHarness() {
  const EventObject = await loadEventObject();
  const { database, d1 } = openMigratedDatabase();

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer One', 'officer', '[]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider Alpha', 'raider', '[]', ?)").run(MEMBER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider Beta', 'raider', '[]', ?)").run(OTHER, NOW);

  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (10, ?, 'Iron', 'Guard', 'Warrior', 'Protection', 'tank', 0)").run(MEMBER);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (11, ?, 'Blade', 'Runner', 'Rogue', 'Combat', 'melee', 1)").run(MEMBER);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (12, ?, 'Arrow', 'Swift', 'Hunter', 'Survival', 'ranged', 0)").run(MEMBER);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (20, ?, 'Shield', 'Beta', 'Warrior', 'Protection', 'tank', 1)").run(OTHER);

  const objectDbs = new Map<string, DatabaseSync>();
  const instances = new Map<string, EventObjectStub>();
  let signupHook: ((eventId: string, args: Parameters<EventObjectStub["signup"]>, run: () => ReturnType<EventObjectStub["signup"]>) => ReturnType<EventObjectStub["signup"]>) | null = null;

  const openInstance = (eventId: string): EventObjectStub => {
    const existing = instances.get(eventId);

    if (existing !== undefined) return existing;
    const objectDb = objectDbs.get(eventId) ?? new DatabaseSync(":memory:");

    objectDbs.set(eventId, objectDb);
    const sql = sqliteEventSql(objectDb);
    const tx = sql.transactionSync ?? assert.fail("sqlite fixture must provide transactionSync");
    let alarm: number | null = null;

    const stub = new EventObject({
      storage: {
        sql,
        transactionSync: closure => tx(closure),
        setAlarm: async at => { alarm = at; },
        getAlarm: async () => alarm,
        deleteAlarm: async () => { alarm = null; },
      },
    }, { DB: d1 });

    instances.set(eventId, stub);

    return stub;
  };

  const namespace: EventNamespace = {
    getByName(eventId) {
      const stub = openInstance(eventId);

      return {
        create: (...args) => stub.create(...args),
        read: (...args) => stub.read(...args),
        signup: (...args) => {
          const run = () => stub.signup(...args);

          return signupHook === null ? run() : signupHook(eventId, args, run);
        },
        edit: (...args) => stub.edit(...args),
        transition: (...args) => stub.transition(...args),
        wake: () => stub.wake(),
      };
    },
  };

  const guildMembers = new Set<string>([OFFICER, MEMBER, OTHER]);

  const transport: typeof fetch = async target => {
    const path = new URL(target instanceof Request ? target.url : String(target)).pathname.replace(/^\/api\/v10/, "");

    if (path === `/guilds/${GUILD}`) return Response.json({ owner_id: OFFICER });

    if (path.startsWith(`/guilds/${GUILD}/members/`)) {
      const id = path.split("/").pop() ?? "";

      if (!guildMembers.has(id)) return new Response("{}", { status: 404 });

      return Response.json({ user: { id, username: `user_${id}` }, nick: `Nick ${id}`, roles: [] });
    }

    if (path === `/guilds/${GUILD}/roles`) return Response.json([{ id: GUILD, permissions: PERMISSIONS }]);

    if (path === `/guilds/${GUILD}/channels`) return Response.json([{ id: CHANNEL, guild_id: GUILD, name: "official-raids", type: 0, permission_overwrites: [] }]);

    if (path === "/users/@me") return Response.json({ id: BOT });

    return new Response("{}", { status: 404 });
  };

  const env = {
    DB: d1,
    FORM_SECRET: SECRET,
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RAID_CHANNEL_ID: CHANNEL,
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL,
    JOBS: { async send() {} },
    EVENT_OBJECT: namespace,
  };

  const seedEventRaid = async (eventId: string, title: string, startsAt: string, endsAt: string, optional: boolean) => {
    const objectDb = new DatabaseSync(":memory:");

    objectDbs.set(eventId, objectDb);
    const store = new EventStore(sqliteEventSql(objectDb));
    const created = store.create(eventId, raidInput(title, startsAt, endsAt, optional), OFFICER, NOW);

    assert.ok("event" in created, "raid event must be created");
    store.savePostRef(`event:${eventId}:card`, `${CHANNEL}:900000000000000001`);
    database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at) VALUES (?, ?, ?, 'published', ?)").run(eventId, CHANNEL, startsAt, NOW);
    const current = store.read() ?? assert.fail("raid event must be readable");

    await run(d1, syncRaidRecord(current, NOW));
    const raidId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(database.prepare("SELECT id FROM raids WHERE event_id = ?").get(eventId)).id;
    const record = await run(d1, readRaid(raidId)) ?? assert.fail("raid record must exist");

    return { raidId, record, objectDb };
  };

  const command = async (path: readonly string[], id: string, values: Readonly<Record<string, string>>, now = NOW, actorId = MEMBER, dbOverride?: D1Database) => {
    const input: CommandInput = { id, actorId, token: "synthetic-token", channelId: CHANNEL, guildId: GUILD, name: "signup", path, values: new Map(Object.entries(values)), users: {} };
    const response = await run(dbOverride ?? env, handleRaidCommand(input, { env, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now }));
    const parsed = Schema.decodeUnknownSync(replySchema)(await response?.json());

    assert.equal(parsed.data.flags, 64, "command reply must stay private");

    return parsed.data.content;
  };

  const nudge = async (action: "in" | "out" | "away", raidId: number, id: string, now = NOW, actorId = MEMBER) => {
    const dmChannel = `8${actorId.slice(1)}`;
    const dmMessage = `9${String(raidId).padStart(17, "0")}`;

    database.prepare(`
      INSERT OR IGNORE INTO signup_nudges (raid_id, member_id, state, attempts, dm_channel_id, result_ref, claim_generation, claimed_at, created_at, updated_at)
      VALUES (?, ?, 'sent', 1, ?, ?, 1, ?, ?, ?)
    `).run(raidId, actorId, dmChannel, `${dmChannel}:${dmMessage}`, now, now, now);

    const customId = await signCommandId("nudge", action, String(raidId), SECRET);
    const input: CommandComponentInput = { id, type: 3, actorId, token: "synthetic-token", channelId: dmChannel, customId, values: new Map(), selectedValues: [], messageId: dmMessage };
    const response = await runPrepared(env, prepareNudgeComponent(input, { env, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now }));
    const parsed = Schema.decodeUnknownSync(replySchema)(await response?.json());

    assert.equal(parsed.data.flags, 64, "reminder reply must stay private");

    return parsed.data.content;
  };

  const signupRow = (raidId: number, memberId = MEMBER) => {
    const row = database.prepare("SELECT character_id, state, event_place FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, memberId);

    return row === undefined ? null : Schema.decodeUnknownSync(signupRowSchema)(row);
  };

  const evidenceRows = (raidId?: number) => {
    const rows = raidId === undefined
      ? database.prepare("SELECT raid_id, member_id, updated_at, source FROM raid_withdrawals ORDER BY raid_id, member_id").all()
      : database.prepare("SELECT raid_id, member_id, updated_at, source FROM raid_withdrawals WHERE raid_id = ? ORDER BY member_id").all(raidId);

    return Schema.decodeUnknownSync(Schema.Array(evidenceRowSchema))(rows);
  };

  const logRows = () => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ key: Schema.String, line: Schema.String })))(database.prepare("SELECT key, line FROM bot_log_events ORDER BY rowid").all());

  const receipts = (eventId: string) => {
    const objectDb = objectDbs.get(eventId) ?? assert.fail(`missing event db for ${eventId}`);

    return Schema.decodeUnknownSync(Schema.Array(receiptRowSchema))(objectDb.prepare("SELECT member_id, operation_id, digest, outcome, payload FROM event_signup_receipts ORDER BY decision_seq").all());
  };

  const hasSeat = async (eventId: string, memberId = MEMBER) => {
    const event = await openInstance(eventId).read();

    return event?.attendees.some(attendee => attendee.memberId === memberId) === true;
  };

  const restartObject = (eventId: string) => {
    instances.delete(eventId);
  };

  const close = () => {
    for (const objectDb of objectDbs.values()) objectDb.close();
    database.close();
  };

  return {
    database,
    d1,
    env,
    transport,
    guildMembers,
    seedEventRaid,
    command,
    nudge,
    signupRow,
    evidenceRows,
    logRows,
    receipts,
    hasSeat,
    restartObject,
    openInstance,
    setSignupHook: (hook: typeof signupHook) => { signupHook = hook; },
    close,
  };
}

for (const delayed of [false, true]) {
  test(`delayed signup replay after withdrawal does not restore a seat or overwrite character (delayed=${delayed})`, async t => {
    const h = await createHarness();

    t.after(() => h.close());
    const { raidId } = await h.seedEventRaid(EVENT_WED, "Karazhan", WED_START, WED_END, true);
    const entered = deferred();
    const resume = deferred();
    let calls = 0;

    h.setSignupHook(async (_eventId, _args, run) => {
      if (++calls === 1 && delayed) {
        entered.resolve();
        await resume.promise;
      }

      return run();
    });

    const first = h.command(["signup", "add"], "900000000000000001", { raid: String(raidId), character: "11" }, NOW);

    t.after(() => resume.resolve());

    if (delayed) await Promise.race([entered.promise, first.then(reply => assert.fail(`signup returned before pause: ${reply}`))]);
    else assert.match(await first, /You're confirmed for Karazhan .* with Blade Runner\./u);

    const retry = await h.command(["signup", "add"], "900000000000000001", { raid: String(raidId), character: "11" }, LATER);

    assert.match(retry, /You're confirmed for Karazhan .* with Blade Runner\./u);
    assert.equal(h.signupRow(raidId)?.character_id, 11);

    const withdrew = await h.command(["signup", "withdraw"], "900000000000000002", { raid: String(raidId) }, NOW);

    assert.equal(withdrew, "Marked away for 1 raid.");
    assert.equal(await h.hasSeat(EVENT_WED), false);
    assert.deepEqual(h.signupRow(raidId), { character_id: 11, state: "out", event_place: null });

    h.restartObject(EVENT_WED);
    resume.resolve();
    assert.match(await first, /You're confirmed for .* with Blade Runner\./u);

    if (!delayed) {
      assert.match(await h.command(["signup", "add"], "900000000000000001", { raid: String(raidId), character: "11" }, NOW), /You're confirmed for .* with Blade Runner\./u);
    }

    assert.equal(await h.hasSeat(EVENT_WED), false, "replayed signup must not restore withdrawn seat");
    assert.deepEqual(h.signupRow(raidId), { character_id: 11, state: "out", event_place: null });

    const stored = h.receipts(EVENT_WED);
    const serialized = JSON.stringify(stored);

    assert.equal(stored.length, 2);
    assert.equal(serialized.includes("Blade"), false, "receipt must not hold character name");
    assert.equal(serialized.includes("Raider Alpha"), false, "receipt must not hold display name");
    assert.equal(serialized.includes("Nick "), false, "receipt must not hold nickname");

    for (const row of stored) {
      assert.equal(row.operation_id.includes(NOW), false, "operation id must not embed timestamp");
      assert.equal(row.digest.includes(NOW), false, "digest must not embed timestamp");
    }
  });
}

test("signup replay and in-flight stale signup never overwrite a newer character choice", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const { raidId } = await h.seedEventRaid(EVENT_WED, "Karazhan", WED_START, WED_END, true);

  await h.command(["signup", "add"], "900000000000000010", { raid: String(raidId), character: "11" }, NOW);
  assert.equal(h.signupRow(raidId)?.character_id, 11);

  await h.command(["signup", "add"], "900000000000000011", { raid: String(raidId), character: "12" }, NOW);
  assert.equal(h.signupRow(raidId)?.character_id, 12);

  h.database.prepare("UPDATE characters SET first_name = 'Renamed', last_name = 'Rogue' WHERE id = 11").run();
  await h.command(["signup", "add"], "900000000000000010", { raid: String(raidId), character: "11" }, NOW);
  assert.equal(h.signupRow(raidId)?.character_id, 12, "replayed same-role signup must keep newer character");

  const gate = pauseNextCharacterWrite({ prepare: sql => h.d1.prepare(sql) });
  const stale = h.command(["signup", "add"], "900000000000000012", { raid: String(raidId), character: "11" }, NOW, MEMBER, gate.db);

  t.after(() => gate.release());
  await Promise.race([gate.paused, stale.then(reply => assert.fail(`signup returned before character update pause: ${reply}`))]);
  await h.command(["signup", "add"], "900000000000000013", { raid: String(raidId), character: "10" }, NOW);
  assert.deepEqual(h.signupRow(raidId), { character_id: 10, state: "in", event_place: "tank:confirmed" });

  gate.release();
  await stale;
  assert.deepEqual(h.signupRow(raidId), { character_id: 10, state: "in", event_place: "tank:confirmed" }, "in-flight stale character update must not overwrite newer role choice");
});

function seedConfirmed(
  h: Awaited<ReturnType<typeof createHarness>>, id: string, raidId: number, expires: string, created: string, confirmed: string,
  character: number, role: string, expectedState: string, expectedUpdatedAt: string,
) {
  h.database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES (?, ?, ?, 'confirmed', ?, ?, ?, ?)")
    .run(id, raidId, OFFICER, expires, created, OFFICER, confirmed);
  h.database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES (?, ?, ?, ?, ?, 'main', 1, ?, ?)")
    .run(id, raidId, MEMBER, character, role, expectedState, expectedUpdatedAt);
}

function pauseNextCharacterWrite(db: D1Database) {
  const paused = deferred();
  const release = deferred();
  let hooked = false;
  const batch = db.batch;

  const prepare: D1Database["prepare"] = sql => {
    const statement = db.prepare(sql);

    if (!hooked && sql.includes("UPDATE signups SET character_id = ?")) {
      hooked = true;

      return {
        bind(...values) {
          const bound = statement.bind(...values);

          return {
            ...bound,
            async run() {
              paused.resolve();
              await release.promise;

              return bound.run();
            },
          };
        },
        first: statement.first.bind(statement),
        all: statement.all.bind(statement),
        run: statement.run.bind(statement),
      };
    }

    return statement;
  };

  const wrapped: D1Database = batch === undefined
    ? { prepare }
    : { prepare, batch: statements => batch.call(db, statements) };

  return { db: wrapped, paused: paused.promise, release: release.resolve };
}

test("paused same-role character write does not overwrite a newer same-role choice", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const { raidId } = await h.seedEventRaid(EVENT_WED, "Karazhan", WED_START, WED_END, true);
  const gate = pauseNextCharacterWrite(h.d1);

  t.after(() => gate.release());
  const first = h.command(["signup", "add"], "900000000000000014", { raid: String(raidId), character: "11" }, NOW, MEMBER, gate.db);

  await Promise.race([gate.paused, first.then(reply => assert.fail(`signup returned before character update pause: ${reply}`))]);
  const versionAfterFirst = (await h.openInstance(EVENT_WED).read())?.version;

  assert.deepEqual(h.signupRow(raidId), { character_id: 11, state: "in", event_place: "dps:confirmed" });

  await h.command(["signup", "add"], "900000000000000015", { raid: String(raidId), character: "12" }, NOW);
  assert.equal((await h.openInstance(EVENT_WED).read())?.version, versionAfterFirst, "same-role character switch keeps the event version");
  assert.deepEqual(h.signupRow(raidId), { character_id: 12, state: "in", event_place: "dps:confirmed" });

  gate.release();
  await first;
  assert.deepEqual(h.signupRow(raidId), { character_id: 12, state: "in", event_place: "dps:confirmed" }, "resumed stale same-role write must keep newer character");
});

test("paused character write still saves after another member advances event version", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const { raidId } = await h.seedEventRaid(EVENT_WED, "Karazhan", WED_START, WED_END, true);

  h.database.prepare("UPDATE characters SET is_main = CASE WHEN id = 12 THEN 1 ELSE 0 END WHERE member_id = ?").run(MEMBER);
  const gate = pauseNextCharacterWrite(h.d1);

  t.after(() => gate.release());
  const first = h.command(["signup", "add"], "900000000000000016", { raid: String(raidId), character: "11" }, NOW, MEMBER, gate.db);

  await Promise.race([gate.paused, first.then(reply => assert.fail(`signup returned before character update pause: ${reply}`))]);
  const versionBeforeOther = (await h.openInstance(EVENT_WED).read())?.version ?? 0;

  assert.deepEqual(h.signupRow(raidId), { character_id: 12, state: "in", event_place: "dps:confirmed" }, "sync starts on the default DPS character before the chosen character write resumes");

  await h.command(["signup", "add"], "900000000000000017", { raid: String(raidId), character: "20" }, NOW, OTHER);
  const versionAfterOther = (await h.openInstance(EVENT_WED).read())?.version ?? 0;

  assert.ok(versionAfterOther > versionBeforeOther, "another member joining must advance event version");

  gate.release();
  await first;
  assert.deepEqual(h.signupRow(raidId), { character_id: 11, state: "in", event_place: "dps:confirmed" }, "resumed character write must save after an unrelated event version bump");
});

test("paused character write fences same-role switch when sync skips, plus withdrawals and card rejoins", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const wed = await h.seedEventRaid(EVENT_WED, "Wed Kara", WED_START, WED_END, true);

  h.database.prepare("UPDATE characters SET is_main = CASE WHEN id = 12 THEN 1 ELSE 0 END WHERE member_id = ?").run(MEMBER);
  const gate1 = pauseNextCharacterWrite(h.d1);

  t.after(() => gate1.release());
  const first = h.command(["signup", "add"], "900000000000000018", { raid: String(wed.raidId), character: "11" }, NOW, MEMBER, gate1.db);

  await Promise.race([gate1.paused, first.then(reply => assert.fail(`signup returned before pause: ${reply}`))]);
  await h.command(["signup", "withdraw"], "900000000000000019", { raid: String(wed.raidId) }, NOW);
  assert.deepEqual(h.signupRow(wed.raidId), { character_id: 12, state: "out", event_place: null });

  const rejoined = await h.openInstance(EVENT_WED).signup(MEMBER, "Raider Alpha", "dps", LATER, [], undefined, {
    operation: { id: "card:rejoin-dps", digest: "1".repeat(64) },
  });

  assert.ok("event" in rejoined && rejoined.receipt?.outcome === "applied");
  const rejoinSeq = rejoined.receipt.decisionSeq;

  await run(h.d1, syncRaidRecord(rejoined.event, LATER, undefined, { decisionSeq: id => (id === MEMBER ? rejoinSeq : null) }));
  assert.deepEqual(h.signupRow(wed.raidId), { character_id: 12, state: "in", event_place: "dps:confirmed" });

  gate1.release();
  await first;
  assert.deepEqual(h.signupRow(wed.raidId), { character_id: 12, state: "in", event_place: "dps:confirmed" }, "stale character write must not overwrite a later withdraw and card rejoin");

  const sun = await h.seedEventRaid(EVENT_SUN, "Sun Kara", SUN_START, SUN_END, true);
  const gate2 = pauseNextCharacterWrite(h.d1);

  t.after(() => gate2.release());
  const stale = h.command(["signup", "add"], "90000000000000001a", { raid: String(sun.raidId), character: "11" }, NOW, MEMBER, gate2.db);

  await Promise.race([gate2.paused, stale.then(reply => assert.fail(`signup returned before pause: ${reply}`))]);

  const gateSync = deferred();
  const releaseSync = deferred();
  let holdSecond = true;

  h.setSignupHook(async (_eventId, _args, run) => {
    const result = await run();

    if (holdSecond) {
      holdSecond = false;
      gateSync.resolve();
      await releaseSync.promise;
    }

    return result;
  });

  t.after(() => releaseSync.resolve());
  const newer = h.command(["signup", "add"], "90000000000000001b", { raid: String(sun.raidId), character: "12" }, NOW, MEMBER);

  await Promise.race([gateSync.promise, newer.then(reply => assert.fail(`second signup returned before sync pause: ${reply}`))]);
  h.setSignupHook(null);
  await h.command(["signup", "add"], "90000000000000001c", { raid: String(sun.raidId), character: "20" }, NOW, OTHER);

  releaseSync.resolve();
  await newer;
  gate2.release();
  await stale;
  assert.deepEqual(h.signupRow(sun.raidId), { character_id: 12, state: "in", event_place: "dps:confirmed" }, "character_decision_seq must fence stale write even when newer same-role sync skipped");
  assert.throws(() => h.database.prepare("UPDATE signups SET character_decision_seq = 0 WHERE raid_id = ? AND member_id = ?").run(sun.raidId, MEMBER), /CHECK/u);
});

test("paused character write respects later officer confirmation, omission, and raid cancellation", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const { raidId } = await h.seedEventRaid(EVENT_WED, "Karazhan", WED_START, WED_END, false);

  h.database.prepare("UPDATE characters SET is_main = CASE WHEN id = 12 THEN 1 ELSE 0 END WHERE member_id = ?").run(MEMBER);
  const gate = pauseNextCharacterWrite(h.d1);

  t.after(() => gate.release());
  const first = h.command(["signup", "add"], "90000000000000001d", { raid: String(raidId), character: "11" }, NOW, MEMBER, gate.db);

  await Promise.race([gate.paused, first.then(reply => assert.fail(`signup returned before pause: ${reply}`))]);
  seedConfirmed(h, "prop-1", raidId, WED_START, NOW, LATER, 12, "ranged", "in", NOW);
  h.database.prepare("UPDATE signups SET updated_at = ? WHERE raid_id = ? AND member_id = ?").run(LATER, raidId, MEMBER);

  gate.release();
  await first;
  assert.equal(h.signupRow(raidId)?.character_id, 12, "stale character write must not replace a later confirmed officer seat");

  const afterConfirm = "2026-11-04T12:10:00.000Z";

  await h.command(["signup", "add"], "90000000000000001e", { raid: String(raidId), character: "11" }, afterConfirm, MEMBER);
  assert.equal(h.signupRow(raidId)?.character_id, 11, "a fresh signup after officer confirmation updates the character");

  const sun = await h.seedEventRaid(EVENT_SUN, "Sun Kara", SUN_START, SUN_END, false);
  const omitGate = pauseNextCharacterWrite(h.d1);

  t.after(() => omitGate.release());
  const omittedCall = h.command(["signup", "add"], "90000000000000001f", { raid: String(sun.raidId), character: "11" }, NOW, MEMBER, omitGate.db);

  await Promise.race([omitGate.paused, omittedCall.then(reply => assert.fail(`signup returned before pause: ${reply}`))]);
  h.database.prepare("UPDATE signups SET state = 'out', updated_at = ?, roster_omitted_at = ? WHERE raid_id = ? AND member_id = ?").run(LATER, LATER, sun.raidId, MEMBER);

  omitGate.release();
  await omittedCall;
  assert.deepEqual(h.signupRow(sun.raidId), { character_id: 12, state: "out", event_place: "dps:confirmed" }, "stale character write must not overwrite an officer omission");

  const cancelEvent = "abcdef0123456783";
  const cancelled = await h.seedEventRaid(cancelEvent, "Cancelled Kara", SUN_START, SUN_END, true);
  const cancelGate = pauseNextCharacterWrite(h.d1);

  t.after(() => cancelGate.release());
  const cancelCall = h.command(["signup", "add"], "90000000000000001g", { raid: String(cancelled.raidId), character: "11" }, NOW, MEMBER, cancelGate.db);

  await Promise.race([cancelGate.paused, cancelCall.then(reply => assert.fail(`signup returned before pause: ${reply}`))]);
  h.database.prepare("UPDATE raids SET status = 'cancelled', event_version = event_version + 1 WHERE id = ?").run(cancelled.raidId);

  cancelGate.release();
  await cancelCall;
  assert.equal(h.signupRow(cancelled.raidId)?.character_id, 12, "stale character write must not update a cancelled raid");
});

test("paused character write yields to later officer confirmation with matching timestamp while allowing valid later writes", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const { raidId } = await h.seedEventRaid(EVENT_WED, "Karazhan", WED_START, WED_END, false);

  h.database.prepare("UPDATE characters SET is_main = CASE WHEN id = 12 THEN 1 ELSE 0 END WHERE member_id = ?").run(MEMBER);
  const gate = pauseNextCharacterWrite(h.d1);

  t.after(() => gate.release());
  const first = h.command(["signup", "add"], "90000000000000001k", { raid: String(raidId), character: "11" }, NOW, MEMBER, gate.db);

  await Promise.race([gate.paused, first.then(reply => assert.fail(`signup returned before pause: ${reply}`))]);
  seedConfirmed(h, "prop-same-ts", raidId, WED_START, NOW, NOW, 12, "ranged", "in", NOW);
  h.database.prepare("UPDATE signups SET updated_at = ? WHERE raid_id = ? AND member_id = ?").run(NOW, raidId, MEMBER);

  gate.release();
  await first;
  assert.equal(h.signupRow(raidId)?.character_id, 12, "delayed character write must not overwrite a later officer confirmation at the same timestamp");

  await h.command(["signup", "add"], "90000000000000001l", { raid: String(raidId), character: "11" }, NOW, MEMBER);
  assert.equal(h.signupRow(raidId)?.character_id, 11, "a fresh signup started after officer confirmation updates the character at the same timestamp");

  const secondGate = pauseNextCharacterWrite(h.d1);

  t.after(() => secondGate.release());
  const second = h.command(["signup", "add"], "90000000000000001m", { raid: String(raidId), character: "12" }, NOW, MEMBER, secondGate.db);

  await Promise.race([secondGate.paused, second.then(reply => assert.fail(`second signup returned before pause: ${reply}`))]);
  seedConfirmed(h, "prop-second-same-ts", raidId, WED_START, NOW, NOW, 11, "melee", "in", NOW);
  h.database.prepare("UPDATE signups SET updated_at = ? WHERE raid_id = ? AND member_id = ?").run(NOW, raidId, MEMBER);

  secondGate.release();
  await second;
  assert.equal(h.signupRow(raidId)?.character_id, 11, "a second officer confirmation at the same timestamp must still block an older paused write");

  const afterGate = pauseNextCharacterWrite(h.d1);

  t.after(() => afterGate.release());
  const third = h.command(["signup", "add"], "90000000000000001n", { raid: String(raidId), character: "12" }, NOW, MEMBER, afterGate.db);

  await Promise.race([afterGate.paused, third.then(reply => assert.fail(`third signup returned before pause: ${reply}`))]);
  await h.command(["signup", "add"], "90000000000000001o", { raid: String(raidId), character: "20" }, NOW, OTHER);

  afterGate.release();
  await third;
  assert.equal(h.signupRow(raidId)?.character_id, 12, "a post-confirmation signup still saves across an unrelated member version bump at the same timestamp");

  await h.command(["signup", "add"], "90000000000000001p", { raid: String(raidId), character: "11" }, LATER, MEMBER);
  assert.equal(h.signupRow(raidId)?.character_id, 11, "a fresh signup at a later timestamp updates the character");

  const sun = await h.seedEventRaid(EVENT_SUN, "Sun Kara", SUN_START, SUN_END, false);
  const nonBlockingGate = pauseNextCharacterWrite(h.d1);

  t.after(() => nonBlockingGate.release());
  const nonBlocking = h.command(["signup", "add"], "90000000000000001q", { raid: String(sun.raidId), character: "11" }, NOW, MEMBER, nonBlockingGate.db);

  await Promise.race([nonBlockingGate.paused, nonBlocking.then(reply => assert.fail(`non-blocking signup returned before pause: ${reply}`))]);
  h.database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at) VALUES ('prop-draft', ?, ?, 'draft', ?, ?)")
    .run(sun.raidId, OFFICER, SUN_START, NOW);
  h.database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('prop-draft', ?, ?, 12, 'ranged', 'main', 1, 'in', ?)")
    .run(sun.raidId, MEMBER, NOW);
  h.database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES ('prop-other', ?, ?, 'confirmed', ?, ?, ?, ?)")
    .run(sun.raidId, OFFICER, SUN_START, NOW, OFFICER, NOW);
  h.database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('prop-other', ?, ?, 20, 'tank', 'main', 1, 'none', '')")
    .run(sun.raidId, OTHER);

  nonBlockingGate.release();
  await nonBlocking;
  assert.equal(h.signupRow(sun.raidId)?.character_id, 11, "unconfirmed drafts and confirmations for other members must not block the chosen character");

  const skewEvent = "abcdef0123456784";
  const skewed = await h.seedEventRaid(skewEvent, "Skewed Kara", SUN_START, SUN_END, false);
  const skewGate = pauseNextCharacterWrite(h.d1);

  t.after(() => skewGate.release());
  const earlierConfirmedAt = "2026-11-04T11:59:59.000Z";
  const skewedCall = h.command(["signup", "add"], "90000000000000001r", { raid: String(skewed.raidId), character: "11" }, NOW, MEMBER, skewGate.db);

  await Promise.race([skewGate.paused, skewedCall.then(reply => assert.fail(`skewed signup returned before pause: ${reply}`))]);
  seedConfirmed(h, "prop-skew", skewed.raidId, SUN_START, earlierConfirmedAt, earlierConfirmedAt, 12, "ranged", "in", NOW);
  h.database.prepare("UPDATE signups SET updated_at = ? WHERE raid_id = ? AND member_id = ?").run(earlierConfirmedAt, skewed.raidId, MEMBER);

  skewGate.release();
  await skewedCall;
  assert.equal(h.signupRow(skewed.raidId)?.character_id, 12, "a newly confirmed officer proposal must block an older paused write even with an earlier clock timestamp");

  const futureEvent = "abcdef0123456785";
  const futureConfirmed = await h.seedEventRaid(futureEvent, "Future Kara", SUN_START, SUN_END, false);

  h.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (?, ?, 12, 'in', ?, NULL)").run(futureConfirmed.raidId, MEMBER, LATER);
  seedConfirmed(h, "prop-future", futureConfirmed.raidId, SUN_START, LATER, LATER, 12, "ranged", "none", "");

  await h.command(["signup", "add"], "90000000000000001s", { raid: String(futureConfirmed.raidId), character: "11" }, NOW, MEMBER);
  assert.equal(h.signupRow(futureConfirmed.raidId)?.character_id, 12, "an already confirmed proposal with a strictly later timestamp must still block an earlier-stamped write");

  const hookEvent = "abcdef0123456786";
  const hooked = await h.seedEventRaid(hookEvent, "Hook Kara", SUN_START, SUN_END, false);
  const entered = deferred();
  const releaseHook = deferred();
  let holdHook = true;

  h.setSignupHook(async (_eventId, _args, run) => {
    if (holdHook) {
      holdHook = false;
      entered.resolve();
      await releaseHook.promise;
    }

    return run();
  });

  t.after(() => releaseHook.resolve());
  const hookCall = h.command(["signup", "add"], "90000000000000001t", { raid: String(hooked.raidId), character: "11" }, NOW, MEMBER);

  await Promise.race([entered.promise, hookCall.then(reply => assert.fail(`hooked signup returned before pause: ${reply}`))]);
  h.setSignupHook(null);
  h.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (?, ?, 12, 'in', ?, NULL)").run(hooked.raidId, MEMBER, NOW);
  seedConfirmed(h, "prop-hook", hooked.raidId, SUN_START, NOW, NOW, 12, "ranged", "none", "");

  releaseHook.resolve();
  await hookCall;
  assert.equal(h.signupRow(hooked.raidId)?.character_id, 12, "an officer confirmation committed after signup started and before the event call must still block the delayed write");
});

test("paused waiting character write still saves after promotion to confirmed in the same role", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  h.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (21, ?, 'Flame', 'Beta', 'Mage', 'Fire', 'ranged', 0)").run(OTHER);
  h.database.prepare("UPDATE characters SET is_main = CASE WHEN id = 12 THEN 1 ELSE 0 END WHERE member_id = ?").run(MEMBER);
  const { raidId } = await h.seedEventRaid(EVENT_WED, "Tight Kara", WED_START, WED_END, true);
  const current = await h.openInstance(EVENT_WED).read() ?? assert.fail("event must exist");

  assert.ok("event" in await h.openInstance(EVENT_WED).edit(decodeEventInput({
    ...raidInput("Tight Kara", WED_START, WED_END, true),
    options: roleOptions({ tank: 4, healer: 5, dps: 1 }),
  }), current.version, NOW), "capacity edit must succeed");
  await h.command(["signup", "add"], "90000000000000001h", { raid: String(raidId), character: "21" }, NOW, OTHER);

  const gate = pauseNextCharacterWrite(h.d1);

  t.after(() => gate.release());
  const waitingCall = h.command(["signup", "add"], "90000000000000001i", { raid: String(raidId), character: "11" }, NOW, MEMBER, gate.db);

  await Promise.race([gate.paused, waitingCall.then(reply => assert.fail(`signup returned before pause: ${reply}`))]);
  assert.deepEqual(h.signupRow(raidId), { character_id: 12, state: "reserve", event_place: "dps:waiting" });

  await h.command(["signup", "withdraw"], "90000000000000001j", { raid: String(raidId) }, LATER, OTHER);
  assert.deepEqual(h.signupRow(raidId), { character_id: 12, state: "in", event_place: "dps:confirmed" });

  gate.release();
  await waitingCall;
  assert.deepEqual(h.signupRow(raidId), { character_id: 11, state: "in", event_place: "dps:confirmed" }, "promotion within the same role must still keep the chosen character");
});

test("replayed command and reminder withdrawals do not overwrite newer signup or repeat evidence or late log", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const { raidId } = await h.seedEventRaid(EVENT_WED, "Karazhan", WED_START, WED_END, false);

  await h.command(["signup", "add"], "900000000000000020", { raid: String(raidId), character: "11" }, NOW);
  assert.equal(await h.command(["signup", "withdraw"], "900000000000000021", { raid: String(raidId) }, NOW), "Marked away for 1 raid.");
  assert.equal(h.evidenceRows(raidId).length, 1);
  assert.equal(h.logRows().length, 1);

  h.database.prepare("DELETE FROM raid_withdrawals").run();
  h.database.prepare("DELETE FROM bot_log_events").run();

  await h.command(["signup", "add"], "900000000000000022", { raid: String(raidId), character: "12" }, NOW);
  assert.equal(await h.command(["signup", "withdraw"], "900000000000000021", { raid: String(raidId) }, LATER), "Marked away for 1 raid.");
  assert.equal(await h.hasSeat(EVENT_WED), true, "replayed withdrawal must keep newer signup seat");
  assert.deepEqual(h.signupRow(raidId), { character_id: 12, state: "in", event_place: "dps:confirmed" });
  assert.deepEqual(h.evidenceRows(raidId), [], "replayed withdrawal must not repeat evidence");
  assert.deepEqual(h.logRows(), [], "replayed withdrawal must not repeat late log");

  assert.equal(await h.nudge("away", raidId, "900000000000000023", NOW), "You're marked away for this raid. Your other raids are unchanged.");
  assert.equal(h.evidenceRows(raidId)[0]?.source, "reminder");
  assert.equal(h.logRows().length, 1);

  h.database.prepare("DELETE FROM raid_withdrawals").run();
  h.database.prepare("DELETE FROM bot_log_events").run();

  assert.match(await h.nudge("in", raidId, "900000000000000024", NOW), /You're confirmed for .* with Blade Runner\./u);
  assert.equal(await h.nudge("away", raidId, "900000000000000023", NOW), "You're marked away for this raid. Your other raids are unchanged.");
  assert.equal(await h.hasSeat(EVENT_WED), true, "replayed away button must keep newer signup");
  assert.deepEqual(h.evidenceRows(raidId), [], "replayed away button must not repeat evidence");
  assert.deepEqual(h.logRows(), [], "replayed away button must not repeat late log");

  assert.match(await h.nudge("in", raidId, "900000000000000024", LATER), /You're confirmed for .* with Blade Runner\./u);
  assert.equal(await h.nudge("away", raidId, "900000000000000025", NOW), "You're marked away for this raid. Your other raids are unchanged.");
  assert.equal(await h.hasSeat(EVENT_WED), false);
  assert.match(await h.nudge("in", raidId, "900000000000000024", NOW), /You're confirmed for .* with Blade Runner\./u);
  assert.equal(await h.hasSeat(EVENT_WED), false, "replayed reminder I'm in must not restore seat after away");
});

test("replayed optional reminder opt-out and official pre-signup opt-out do not issue stale opt-out", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const optional = await h.seedEventRaid(EVENT_WED, "Optional Kara", WED_START, WED_END, true);
  const official = await h.seedEventRaid(EVENT_SUN, "Official Kara", SUN_START, SUN_END, false);

  assert.equal(await h.command(["signup", "withdraw"], "900000000000000030", { raid: String(optional.raidId) }, NOW), "There is no active signup to withdraw.");
  assert.equal(h.signupRow(optional.raidId), null, "optional raid command without signup saves nothing");

  assert.equal(await h.nudge("out", optional.raidId, "900000000000000031", NOW), "Marked away for 1 raid.");
  assert.deepEqual(h.signupRow(optional.raidId), { character_id: null, state: "out", event_place: null });
  assert.equal(h.evidenceRows(optional.raidId)[0]?.source, "reminder");
  assert.equal(h.logRows().length, 1);

  h.database.prepare("DELETE FROM signups WHERE raid_id = ?").run(optional.raidId);
  h.database.prepare("DELETE FROM raid_withdrawals WHERE raid_id = ?").run(optional.raidId);
  h.database.prepare("DELETE FROM bot_log_events").run();

  await h.nudge("out", optional.raidId, "900000000000000031", NOW);
  assert.equal(h.signupRow(optional.raidId), null, "replayed optional reminder opt-out must not re-insert out row");
  assert.deepEqual(h.evidenceRows(optional.raidId), []);
  assert.deepEqual(h.logRows(), []);

  assert.equal(await h.command(["signup", "withdraw"], "900000000000000032", { raid: String(official.raidId) }, NOW), "There is no active signup to withdraw.");
  assert.equal(h.signupRow(official.raidId), null, "ordinary slash withdraw without signup saves nothing on official raid");
  assert.equal(h.openInstance(EVENT_SUN) !== undefined && new EventStore(sqliteEventSql(official.objectDb)).postRef(`chose:${MEMBER}`), null, "ordinary slash withdraw without signup leaves no chose marker");

  assert.equal(await h.command(["signup", "withdraw"], "900000000000000032", { raid: String(official.raidId) }, NOW), "There is no active signup to withdraw.");
  assert.equal(h.signupRow(official.raidId), null, "replayed ordinary slash withdraw stays unchanged");
  assert.deepEqual(h.evidenceRows(official.raidId), []);

  assert.equal(await h.nudge("away", official.raidId, "900000000000000033", NOW), "You're marked away for this raid. Your other raids are unchanged.");
  assert.deepEqual(h.signupRow(official.raidId), { character_id: null, state: "out", event_place: null });

  h.database.prepare("DELETE FROM signups WHERE raid_id = ?").run(official.raidId);
  h.database.prepare("DELETE FROM raid_withdrawals WHERE raid_id = ?").run(official.raidId);

  await h.nudge("away", official.raidId, "900000000000000033", NOW);
  assert.equal(h.signupRow(official.raidId), null, "replayed official reminder opt-out must not re-insert out row");
  assert.deepEqual(h.evidenceRows(official.raidId), []);
});

test("conflicting payloads for one interaction id refuse without mutation and distinct sources stay isolated", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const { raidId } = await h.seedEventRaid(EVENT_WED, "Karazhan", WED_START, WED_END, true);

  await h.command(["signup", "add"], "900000000000000040", { raid: String(raidId), character: "11" }, NOW);
  const versionAfterJoin = (await h.openInstance(EVENT_WED).read())?.version;

  assert.equal(await h.command(["signup", "add"], "900000000000000040", { raid: String(raidId), character: "12" }, NOW), SIGNUP_OPERATION_CONFLICT_ERROR);
  assert.equal(h.signupRow(raidId)?.character_id, 11, "conflicting character must not overwrite saved character");

  assert.equal(await h.command(["signup", "withdraw"], "900000000000000040", { raid: String(raidId) }, NOW), SIGNUP_OPERATION_CONFLICT_ERROR);
  assert.equal(await h.hasSeat(EVENT_WED), true, "conflicting withdrawal must not remove seat");
  assert.equal((await h.openInstance(EVENT_WED).read())?.version, versionAfterJoin);
  assert.deepEqual(h.evidenceRows(raidId), []);

  assert.match(await h.command(["signup", "add"], "900000000000000040", { raid: String(raidId), character: "20" }, NOW, OTHER), /You're confirmed for .* with Shield Beta\./u, "same interaction id for another member stays isolated");

  const emptyReply = await h.command(["signup", "add"], "   ", { raid: String(raidId), character: "11" }, NOW);

  assert.equal(emptyReply, INVALID_SIGNUP_OPERATION_ERROR);

  assert.equal(await h.command(["signup", "withdraw"], "900000000000000041", { raid: String(raidId) }, NOW), "Marked away for 1 raid.");
  assert.match(await h.nudge("in", raidId, "900000000000000041", NOW), /You're confirmed for .* with Blade Runner\./u);
  h.database.prepare("UPDATE characters SET is_main = CASE WHEN id = 12 THEN 1 ELSE 0 END WHERE member_id = ?").run(MEMBER);
  assert.equal(await h.nudge("in", raidId, "900000000000000041", NOW), SIGNUP_OPERATION_CONFLICT_ERROR);
  assert.equal(h.signupRow(raidId)?.character_id, 11, "conflicting reminder signup must not overwrite character");

  const asCmd: CommandInput = { id: "shared-source-id", actorId: MEMBER, token: "t", channelId: CHANNEL, name: "signup", path: ["signup", "withdraw"], values: new Map([["raid", String(raidId)]]), users: {} };
  const cmdRes = Schema.decodeUnknownSync(replySchema)(await (await run(h.env, signupWithdraw(asCmd, { env: h.env, transport: withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), now: NOW }, "command"))).json());

  assert.equal(cmdRes.data.content, "Marked away for 1 raid.");
  await h.command(["signup", "add"], "900000000000000042", { raid: String(raidId), character: "11" }, NOW);
  const awayRes = Schema.decodeUnknownSync(replySchema)(await (await run(h.env, signupWithdraw(asCmd, { env: h.env, transport: withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), now: NOW }, "away"))).json());

  assert.equal(awayRes.data.content, "You're marked away for this raid. Your other raids are unchanged.");
  assert.equal(await h.hasSeat(EVENT_WED), false);
});

test("multi-raid commands scope receipts per event and recover cleanly after partial failure", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const wed = await h.seedEventRaid(EVENT_WED, "Wed Kara", WED_START, WED_END, true);
  const sun = await h.seedEventRaid(EVENT_SUN, "Sun Kara", SUN_START, SUN_END, true);

  let failSun = true;

  h.setSignupHook(async (eventId, _args, run) => {
    if (eventId === EVENT_SUN && failSun) {
      failSun = false;
      throw new Error("transient event object failure");
    }

    return run();
  });

  await assert.rejects(() => h.command(["signup", "add"], "900000000000000050", { raid: "both", character: "11" }, NOW), /transient event object failure/u);
  assert.equal(await h.hasSeat(EVENT_WED), true);
  assert.equal(await h.hasSeat(EVENT_SUN), false);

  await h.command(["signup", "withdraw"], "900000000000000051", { raid: String(wed.raidId) }, NOW);
  assert.equal(await h.hasSeat(EVENT_WED), false);

  assert.match(await h.command(["signup", "add"], "900000000000000050", { raid: "both", character: "11" }, LATER), /Wed Kara · .* and Sun Kara/u);
  assert.equal(await h.hasSeat(EVENT_WED), false, "replayed first raid in multi-raid retry must stay withdrawn");
  assert.equal(await h.hasSeat(EVENT_SUN), true, "second raid in multi-raid retry must apply");

  const wedOp = h.receipts(EVENT_WED)[0]?.operation_id;
  const sunOp = h.receipts(EVENT_SUN)[0]?.operation_id;

  assert.ok(wedOp !== undefined && sunOp !== undefined && wedOp !== sunOp, "multi-raid operation ids must differ per event");

  await h.command(["signup", "add"], "900000000000000052", { raid: String(wed.raidId), character: "11" }, NOW);
  assert.equal(await h.command(["signup", "withdraw"], "900000000000000053", { raid: "both" }, NOW), "Marked away for 2 raids.");
  h.database.prepare("DELETE FROM raid_withdrawals").run();
  h.database.prepare("DELETE FROM bot_log_events").run();

  await h.command(["signup", "add"], "900000000000000054", { raid: String(wed.raidId), character: "12" }, NOW);
  assert.equal(await h.command(["signup", "withdraw"], "900000000000000053", { raid: "both" }, NOW), "Marked away for 2 raids.");
  assert.equal(h.signupRow(wed.raidId)?.character_id, 12);
  assert.equal(h.signupRow(wed.raidId)?.state, "in");
  assert.equal(h.signupRow(sun.raidId)?.state, "out");
  assert.deepEqual(h.evidenceRows(), []);
  assert.deepEqual(h.logRows(), []);
});

test("event signups apply the raid rank rule at the write for a Member with channel access", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const social = "400000000000000004";
  const gone = "400000000000000005";

  for (const [id, name, rank, character] of [[social, "Social One", "member", 30], [gone, "Gone One", "member", 31]] as const) {
    h.guildMembers.add(id);
    h.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(id, name, rank, NOW);
    h.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Willow', ?, 'Priest', 'Holy', 'healer', 1)").run(character, id, name.slice(0, 4));
  }

  h.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, gone);
  const official = await h.seedEventRaid(EVENT_WED, "Official Kara", WED_START, WED_END, false);
  const optional = await h.seedEventRaid(EVENT_SUN, "Optional Kara", SUN_START, SUN_END, true);
  const refusal = "Only Raiders, Trials, Reserves, Officers, and the GM can sign up.";

  assert.equal(await h.command(["signup", "add"], "900000000000000081", { raid: String(official.raidId), character: "30" }, NOW, social), refusal);
  assert.equal(await h.hasSeat(EVENT_WED, social), false);
  assert.match(await h.command(["signup", "add"], "900000000000000082", { raid: String(optional.raidId), character: "30" }, NOW, social), /^You're confirmed for /u);
  assert.equal(await h.hasSeat(EVENT_SUN, social), true);
  assert.equal(await h.command(["signup", "add"], "900000000000000083", { raid: String(optional.raidId), character: "31" }, NOW, gone), refusal);
  assert.equal(await h.hasSeat(EVENT_SUN, gone), false);

  const unkeyed = (memberId: string, record: typeof official.record, characterId: number) =>
    run(h.env, applyRaidSignup(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), memberId, record, { id: characterId, role: "healer" }, NOW));

  assert.partialDeepStrictEqual(await unkeyed(social, official.record, 30), { kind: "outcome", outcome: "not_authorized" });
  assert.partialDeepStrictEqual(await unkeyed(gone, optional.record, 31), { kind: "outcome", outcome: "not_authorized" });
  assert.partialDeepStrictEqual(await unkeyed(social, optional.record, 30), { kind: "outcome", outcome: "signed" });
  assert.equal(await h.hasSeat(EVENT_WED, social), false);
  assert.equal(await h.hasSeat(EVENT_SUN, gone), false);
});

test("departure, revoked access, legacy raids without events, and unkeyed callers stay intact", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const { raidId, record } = await h.seedEventRaid(EVENT_WED, "Official Kara", WED_START, WED_END, false);

  await h.command(["signup", "add"], "900000000000000060", { raid: String(raidId), character: "11" }, NOW);
  await h.openInstance(EVENT_WED).signup(MEMBER, "Raider Alpha", null, NOW, [], "departure");
  assert.equal(await h.hasSeat(EVENT_WED), false);

  await h.command(["signup", "add"], "900000000000000060", { raid: String(raidId), character: "11" }, NOW);
  assert.equal(await h.hasSeat(EVENT_WED), false, "replayed signup must not undo departure");

  h.guildMembers.delete(MEMBER);
  assert.equal(await h.command(["signup", "add"], "900000000000000060", { raid: String(raidId), character: "11" }, NOW), "Only Raiders, Trials, Reserves, Officers, and the GM can sign up.");
  assert.equal(await h.hasSeat(EVENT_WED), false);

  const receiptsBeforeLegacy = h.receipts(EVENT_WED).length;

  assert.partialDeepStrictEqual(await run(h.env, applyRaidSignup(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), OTHER, record, { id: 20, role: "tank" }, NOW)), { kind: "outcome", outcome: "signed" });
  assert.partialDeepStrictEqual(await run(h.env, applyRaidWithdrawal(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), OTHER, record, NOW, "chat")), { kind: "outcome", outcome: "withdrawn" });
  assert.equal(h.receipts(EVENT_WED).length, receiptsBeforeLegacy, "unkeyed legacy callers must not write receipts");

  const explicitOp = { id: "custom:op-61", digest: "d".repeat(64) };

  assert.partialDeepStrictEqual(await run(h.env, applyRaidSignup(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), OTHER, record, { id: 20, role: "tank" }, NOW, { kind: "operation", operation: explicitOp })), { kind: "outcome", outcome: "signed" });
  assert.partialDeepStrictEqual(await run(h.env, applyRaidWithdrawal(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), OTHER, record, NOW, "command", { kind: "operation", operation: { id: "custom:op-62", digest: "e".repeat(64) } })), { kind: "outcome", outcome: "withdrawn" });
  assert.partialDeepStrictEqual(await run(h.env, applyRaidSignup(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), OTHER, record, { id: 20, role: "tank" }, NOW, { kind: "operation", operation: explicitOp })), { kind: "outcome", outcome: "signed" });
  assert.equal(await h.hasSeat(EVENT_WED, OTHER), false, "explicit operation replay must not restore seat");
  assert.partialDeepStrictEqual(await run(h.env, applyRaidSignup(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), OTHER, record, { id: 20, role: "tank" }, NOW, { kind: "operation", operation: { id: "custom:op-61", digest: "f".repeat(64) } })), { kind: "conflict" });

  h.guildMembers.add(MEMBER);
  h.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status, is_optional) VALUES (99, ?, ?, 'Hyjal Summit', 'Legacy Hyjal', 20, 'planned', 1)").run("2026-11-12T02:00:00.000Z", "2026-11-12T04:00:00.000Z");
  assert.match(await h.command(["signup", "add"], "900000000000000063", { raid: "99", character: "11" }, NOW), /You're confirmed for Legacy Hyjal .* with Blade Runner\./u);
  assert.equal(h.signupRow(99)?.character_id, 11);
  assert.equal(await h.command(["signup", "withdraw"], "900000000000000064", { raid: "99" }, NOW), "Marked away for 1 raid.");
  assert.equal(h.signupRow(99)?.state, "out");
  assert.match(await h.nudge("in", 99, "900000000000000065", NOW), /You're confirmed for .* with Blade Runner\./u);
  assert.equal(h.signupRow(99)?.state, "in");
});

test("chat retries cannot undo a later withdrawal or rejoin in the same run", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const { raidId } = await h.seedEventRaid(EVENT_WED, "Official Kara", WED_START, WED_END, true);
  const tool = (effectTools(h.env, eventTools(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { requester: MEMBER, now: NOW, requestId: "signup-run" }))).find(item => item.definition.function.name === "join_run");

  assert.ok(tool);
  const join = (id: string) => runPure(tool.run(JSON.stringify({ raid: raidId, state: "in", characterId: 11 }), { id }));
  const leave = () => runPure(tool.run(JSON.stringify({ raid: raidId, state: "out" }), { id: "leave" }));

  await join("first");
  assert.equal(await h.hasSeat(EVENT_WED), true);
  const conflict = await runPure(tool.run(JSON.stringify({ raid: raidId, state: "out" }), { id: "first" }));

  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(JSON.parse(conflict)).error, SIGNUP_OPERATION_CONFLICT_ERROR);
  assert.equal(await h.hasSeat(EVENT_WED), true);
  await leave();
  assert.equal(await h.hasSeat(EVENT_WED), false);
  h.restartObject(EVENT_WED);
  await join("first");
  assert.equal(await h.hasSeat(EVENT_WED), false, "retry must not restore a withdrawn seat");
  await join("second");
  assert.equal(await h.hasSeat(EVENT_WED), true);
  await leave();
  assert.equal(await h.hasSeat(EVENT_WED), true, "retry must not withdraw a later signup");
  assert.equal(h.receipts(EVENT_WED).length, 3);
});

test("keyed raid choices route through runEventSignup with exact identities, source, immediate sync, and single evidence writes", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  h.database.exec(`
    CREATE TEMP TABLE evidence_writes (source TEXT NOT NULL, seq INTEGER);
    CREATE TEMP TRIGGER track_evidence_insert AFTER INSERT ON raid_withdrawals BEGIN
      INSERT INTO evidence_writes (source, seq) VALUES (NEW.source, NEW.event_decision_seq);
    END;
    CREATE TEMP TRIGGER track_evidence_update AFTER UPDATE ON raid_withdrawals BEGIN
      INSERT INTO evidence_writes (source, seq) VALUES (NEW.source, NEW.event_decision_seq);
    END;
  `);

  const writeSchema = Schema.Array(Schema.Struct({ source: Schema.String, seq: Schema.NullOr(Schema.Finite) }));
  const evidenceWrites = () => Schema.decodeUnknownSync(writeSchema)(h.database.prepare("SELECT source, seq FROM evidence_writes ORDER BY rowid").all());
  const raidVersion = (raidId: number) => Schema.decodeUnknownSync(Schema.Struct({ event_version: Schema.NullOr(Schema.Finite) }))(h.database.prepare("SELECT event_version FROM raids WHERE id = ?").get(raidId)).event_version;

  const official = await h.seedEventRaid(EVENT_WED, "Official Kara", WED_START, WED_END, false);
  const optional = await h.seedEventRaid(EVENT_SUN, "Optional Kara", SUN_START, SUN_END, true);
  const seenOptions: (SignupCallOptions | undefined)[] = [];

  h.setSignupHook((_eventId, args, run) => {
    seenOptions.push(args[6]);

    return run();
  });

  await h.command(["signup", "add"], "900000000000000070", { raid: String(official.raidId), character: "11" }, NOW);
  assert.partialDeepStrictEqual(seenOptions.at(-1), {
    character: { raidId: official.raidId, characterId: 11, seenConfirmedProposals: [] },
  });
  assert.equal(seenOptions.at(-1)?.source, undefined);
  assert.match(seenOptions.at(-1)?.operation?.id ?? "", /^discord:command:/u);
  assert.equal(raidVersion(official.raidId), (await h.openInstance(EVENT_WED).read())?.version);

  assert.equal(await h.command(["signup", "withdraw"], "900000000000000071", { raid: String(official.raidId) }, NOW), "Marked away for 1 raid.");
  assert.equal(Object.hasOwn(seenOptions.at(-1) ?? {}, "character"), false);
  assert.equal(seenOptions.at(-1)?.source, "command");
  assert.match(seenOptions.at(-1)?.operation?.id ?? "", /^discord:command:/u);
  assert.equal(raidVersion(official.raidId), (await h.openInstance(EVENT_WED).read())?.version);
  assert.equal(evidenceWrites().length, 1);
  assert.equal(evidenceWrites()[0]?.source, "command");
  assert.ok((evidenceWrites()[0]?.seq ?? 0) > 0, "owner obligation write must record event_decision_seq");

  assert.match(await h.nudge("in", official.raidId, "900000000000000072", NOW), /You're confirmed for .* with Blade Runner\./u);
  assert.equal(seenOptions.at(-1)?.source, undefined);
  assert.match(seenOptions.at(-1)?.operation?.id ?? "", /^discord:reminder:/u);

  const writesBeforeAway = evidenceWrites().length;

  assert.equal(await h.nudge("away", official.raidId, "900000000000000072", NOW), "You're marked away for this raid. Your other raids are unchanged.");
  assert.equal(seenOptions.at(-1)?.source, "reminder");
  assert.match(seenOptions.at(-1)?.operation?.id ?? "", /^discord:away:/u);
  assert.equal(evidenceWrites().length, writesBeforeAway + 1);
  assert.equal(evidenceWrites().at(-1)?.source, "reminder");

  const tool = (effectTools(h.env, eventTools(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { requester: MEMBER, now: NOW, requestId: "req-73" }))).find(item => item.definition.function.name === "join_run");

  assert.ok(tool);
  await h.command(["signup", "add"], "900000000000000073", { raid: String(official.raidId), character: "11" }, NOW);
  const writesBeforeChat = evidenceWrites().length;
  const chatReply = Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(await runPure(tool.run(JSON.stringify({ raid: official.raidId, state: "out" }), { id: "c1" }))));
  const expectedChatHash = await sha256Hex(JSON.stringify({ v: 1, surface: "discord", source: "chat", eventId: EVENT_WED, memberId: MEMBER, interactionId: JSON.stringify(["req-73", "c1"]) }));

  assert.equal(chatReply.outcome, "withdrawn");
  assert.equal(seenOptions.at(-1)?.source, "chat");
  assert.equal(seenOptions.at(-1)?.operation?.id, `discord:chat:${expectedChatHash}`);
  assert.equal(evidenceWrites().length, writesBeforeChat + 1);
  assert.equal(evidenceWrites().at(-1)?.source, "chat");

  const commitError = new Error("owner lost after write");
  const leaseError = new LeaseLost("run closed");

  h.setSignupHook((_eventId, _args, _run) => { throw commitError; });
  await assert.rejects(runPure(tool.run(JSON.stringify({ raid: official.raidId, state: "in", characterId: 11 }), { id: "c-unk" })), error => error === commitError);

  h.setSignupHook((_eventId, _args, _run) => { throw leaseError; });
  await assert.rejects(runPure(tool.run(JSON.stringify({ raid: official.raidId, state: "in", characterId: 11 }), { id: "c-lease" })), error => error === leaseError);

  h.setSignupHook((_eventId, args, run) => {
    seenOptions.push(args[6]);

    return run();
  });

  await h.command(["signup", "add"], "900000000000000074", { raid: String(official.raidId), character: "11" }, NOW);
  const cardId = "900000000000000075";
  const expectedCardOp = await eventSignupOperation(MEMBER, "raid_card", { operationId: cardId, eventId: EVENT_WED, choice: { kind: "withdraw" } });
  const cardCustomId = await signCommandId("event", "w", EVENT_WED, SECRET);
  const cardEnv: WithDb<EventAppEnv> = { ...h.env, PUBLIC_SITE_ORIGIN: "https://tiger.test", DISCORD_CLIENT_SECRET: "synthetic-client-secret", ASSETS: { async fetch() { return new Response(""); } } };
  const pressCard = async (id: string) => Schema.decodeUnknownSync(replySchema)(await (await runPrepared(cardEnv, prepareEventComponent({ id, type: 3, actorId: MEMBER, token: "t", channelId: CHANNEL, customId: cardCustomId, values: new Map(), selectedValues: [], messageId: null }, cardEnv, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW)))?.json()).data.content;
  const writesBeforeCard = evidenceWrites().length;

  assert.equal(await pressCard(cardId), "You're marked away for this raid. Your other raids are unchanged.");
  assert.equal(seenOptions.at(-1)?.source, "raid_card");
  assert.deepEqual(seenOptions.at(-1)?.operation, expectedCardOp);
  assert.equal(raidVersion(official.raidId), (await h.openInstance(EVENT_WED).read())?.version);
  assert.deepEqual(h.signupRow(official.raidId), { character_id: 11, state: "out", event_place: null });
  assert.equal(evidenceWrites().length, writesBeforeCard + 1);
  assert.equal(evidenceWrites().at(-1)?.source, "raid_card");
  assert.ok((evidenceWrites().at(-1)?.seq ?? 0) > 0);

  await h.command(["signup", "add"], "900000000000000076", { raid: String(official.raidId), character: "12" }, LATER);
  const writesBeforeCardReplay = evidenceWrites().length;

  assert.equal(await pressCard(cardId), "You're marked away for this raid. Your other raids are unchanged.");
  assert.deepEqual(h.signupRow(official.raidId), { character_id: 12, state: "in", event_place: "dps:confirmed" });
  assert.equal(evidenceWrites().length, writesBeforeCardReplay, "replayed card Away must not repeat evidence write");

  const writesBeforeOpt = evidenceWrites().length;

  assert.equal(await h.nudge("out", optional.raidId, "900000000000000077", NOW), "Marked away for 1 raid.");
  assert.equal(seenOptions.at(-1)?.source, "reminder");
  assert.deepEqual(h.signupRow(optional.raidId), { character_id: null, state: "out", event_place: null });
  assert.equal(evidenceWrites().length, writesBeforeOpt + 1);
  assert.equal(evidenceWrites().at(-1)?.source, "reminder");
  assert.ok((evidenceWrites().at(-1)?.seq ?? 0) > 0);

  h.database.prepare("DELETE FROM signups WHERE raid_id = ?").run(optional.raidId);
  h.database.prepare("DELETE FROM raid_withdrawals WHERE raid_id = ?").run(optional.raidId);
  const writesBeforeOptReplay = evidenceWrites().length;

  assert.equal(await h.nudge("out", optional.raidId, "900000000000000077", NOW), "Marked away for 1 raid.");
  assert.equal(h.signupRow(optional.raidId), null);
  assert.equal(evidenceWrites().length, writesBeforeOptReplay);

  const guest = "400000000000000003";

  h.guildMembers.add(guest);
  h.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Guest Member', 'member', '[]', ?)").run(guest, NOW);
  const writesBeforeGuest = evidenceWrites().length;

  assert.equal(await h.nudge("out", optional.raidId, "900000000000000078", NOW, guest), "Marked away for 1 raid.");
  assert.deepEqual(h.signupRow(optional.raidId, guest), { character_id: null, state: "out", event_place: null });
  assert.equal(evidenceWrites().length, writesBeforeGuest + 1);

  const optReceiptsBefore = h.receipts(EVENT_SUN).length;
  const writesBeforeUnkeyed = evidenceWrites().length;

  assert.partialDeepStrictEqual(await run(h.env, applyRaidWithdrawal(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), OTHER, optional.record, NOW, "reminder")), { kind: "outcome", outcome: "withdrawn" });
  assert.equal(seenOptions.at(-1), undefined);
  assert.deepEqual(h.signupRow(optional.raidId, OTHER), { character_id: null, state: "out", event_place: null });
  assert.equal(evidenceWrites().length, writesBeforeUnkeyed + 1);
  assert.equal(evidenceWrites().at(-1)?.source, "reminder");
  assert.equal(h.receipts(EVENT_SUN).length, optReceiptsBefore);
});

test("held official raids, missing bindings, membership outages, invalid explicit operations, and addon operations keep exact outcomes", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const heldEventId = "abcdef0123456789";
  const created = await h.openInstance(heldEventId).create(heldEventId, raidInput("Held Kara", WED_START, WED_END, false), OFFICER, NOW);

  assert.ok("event" in created);
  await run(h.d1, syncRaidRecord(created.event, NOW));
  const heldRaidId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(h.database.prepare("SELECT id FROM raids WHERE event_id = ?").get(heldEventId)).id;
  const heldRecord = await run(h.d1, readRaid(heldRaidId)) ?? assert.fail("held raid record must exist");

  assert.deepEqual(await run(h.env, applyRaidWithdrawal(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), MEMBER, heldRecord, NOW, "command", { kind: "interaction", interaction: { id: "held-1", source: "command" } })), { kind: "outcome", outcome: "raid_missing", replayed: false });
  assert.deepEqual(await run(h.env, applyRaidSignup(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), MEMBER, heldRecord, { id: 11, role: "melee" }, NOW, { kind: "interaction", interaction: { id: "held-2", source: "command" } })), { kind: "outcome", outcome: "raid_missing", replayed: false });
  assert.equal(h.receipts(heldEventId).length, 0);

  assert.deepEqual(await run(h.env, applyRaidWithdrawal(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), OFFICER, heldRecord, NOW, "command", { kind: "interaction", interaction: { id: "held-3", source: "command" } })), { kind: "outcome", outcome: "closed", replayed: false });
  assert.deepEqual(await run(h.env, applyRaidWithdrawal(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), OFFICER, heldRecord, NOW, "command", { kind: "interaction", interaction: { id: "held-3", source: "command" } })), { kind: "outcome", outcome: "closed", replayed: true });
  assert.equal(h.receipts(heldEventId).length, 1);

  const open = await h.seedEventRaid(EVENT_WED, "Open Kara", WED_START, WED_END, false);
  const { EVENT_OBJECT: _removed, ...withoutEvents } = h.env;

  assert.deepEqual(await run(withoutEvents, applyRaidSignup(withoutEvents, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), MEMBER, open.record, { id: 11, role: "melee" }, NOW, { kind: "interaction", interaction: { id: "nobind-1", source: "command" } })), { kind: "outcome", outcome: "raid_missing", replayed: false });
  assert.deepEqual(await run(withoutEvents, applyRaidWithdrawal(withoutEvents, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), MEMBER, open.record, NOW, "command", { kind: "interaction", interaction: { id: "nobind-2", source: "command" } })), { kind: "outcome", outcome: "raid_missing", replayed: false });

  const outageTransport: typeof fetch = async target => {
    const path = new URL(target instanceof Request ? target.url : String(target)).pathname;

    if (path.endsWith(`/members/${MEMBER}`)) return new Response("{}", { status: 503 });

    return h.transport(target);
  };

  assert.deepEqual(await run(h.env, applyRaidSignup(h.env, withDiscordGlobalLimit(outageTransport, createDiscordGlobalLimit()), MEMBER, open.record, { id: 11, role: "melee" }, NOW, { kind: "interaction", interaction: { id: "outage-1", source: "command" } })), { kind: "outcome", outcome: "not_authorized", replayed: false });
  assert.deepEqual(await run(h.env, applyRaidWithdrawal(h.env, withDiscordGlobalLimit(outageTransport, createDiscordGlobalLimit()), MEMBER, open.record, NOW, "command", { kind: "interaction", interaction: { id: "outage-2", source: "command" } })), { kind: "outcome", outcome: "not_authorized", replayed: false });

  assert.partialDeepStrictEqual(await run(h.env, applyRaidSignup(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), MEMBER, open.record, { id: 11, role: "melee" }, NOW, { kind: "operation", operation: { id: "custom:bad-digest", digest: "   " } })), { kind: "invalid" });
  assert.partialDeepStrictEqual(await run(h.env, applyRaidSignup(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), MEMBER, open.record, { id: 11, role: "melee" }, NOW, { kind: "operation", operation: { id: "custom:has space", digest: "a".repeat(64) } })), { kind: "invalid" });
  assert.partialDeepStrictEqual(await run(h.env, applyRaidWithdrawal(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), MEMBER, open.record, NOW, "addon", { kind: "operation", operation: { id: "custom:no-prefix", digest: "a".repeat(64) } })), { kind: "invalid" });
  assert.equal(h.receipts(EVENT_WED).length, 0);

  assert.partialDeepStrictEqual(await run(h.env, applyRaidWithdrawal(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), MEMBER, open.record, NOW, "addon", { kind: "operation", operation: { id: "addon:cmd-70", digest: "c".repeat(64) } })), { kind: "outcome", outcome: "withdrawn" });
  assert.equal(h.receipts(EVENT_WED)[0]?.operation_id, "addon:cmd-70");
  assert.equal(h.evidenceRows(open.raidId)[0]?.source, "addon");

  for (const source of ["website", "activity"] as const) {
    const operation = { id: `${source}:cmd-71`, digest: "d".repeat(64) };

    assert.partialDeepStrictEqual(await run(h.env, applyRaidWithdrawal(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), MEMBER, open.record, NOW, source, { kind: "operation", operation: operation })), { kind: "outcome", outcome: "no_character" });
    assert.ok(h.receipts(EVENT_WED).some(row => row.operation_id === operation.id));
    assert.partialDeepStrictEqual(await run(h.env, applyRaidWithdrawal(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), MEMBER, open.record, NOW, source, { kind: "operation", operation: { ...operation, id: "wrong:cmd-72" } })), { kind: "invalid" });
  }
});

test("a lost raid signup reply leaves the selected alt recoverable without a second command", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const { objectDb, raidId, record } = await h.seedEventRaid(EVENT_WED, "Optional Kara", WED_START, WED_END, true);

  h.setSignupHook(async (_id, _args, run) => {
    const committed = await run();

    assert.ok("event" in committed);
    throw new Error("Lost owner reply");
  });

  await assert.rejects(
    run(h.env, applyRaidSignup(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), MEMBER, record, { id: 12, role: "ranged" }, NOW, { kind: "interaction", interaction: { id: "lost-alt", source: "command" } })),
    /Lost owner reply/u,
  );

  assert.equal(h.signupRow(raidId), null);
  h.restartObject(EVENT_WED);
  const store = new EventStore(sqliteEventSql(objectDb));
  const event = store.read() ?? assert.fail("missing committed event");

  assert.equal(store.hasPendingSignupCharacters(), true);
  assert.notEqual(h.database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(EVENT_WED)?.["work_due_at"], null);
  await run(h.d1, syncRaidRecord(event, NOW, undefined, { decisionSeq: id => store.memberDecisionSeq(id) }));
  assert.equal(h.signupRow(raidId)?.character_id, 11);
  assert.equal(await run(h.d1, drainPendingSignupCharacters(store, { syncedVersion: event.version })), 1);
  assert.equal(h.signupRow(raidId)?.character_id, 12);
  assert.equal(await run(h.d1, drainPendingSignupCharacters(store)), 0);
  assert.equal(h.receipts(EVENT_WED).length, 1);
});

test("a date withdrawal cannot change parallel crews", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const onyxEvent = "abcdef0123456783";
  const amberEvent = "abcdef0123456784";
  const onyx = await h.seedEventRaid(onyxEvent, "Onyx Karazhan", WED_START, WED_END, false);
  const amber = await h.seedEventRaid(amberEvent, "Amber Karazhan", WED_START, WED_END, false);

  await h.command(["signup", "add"], "900000000000000201", { raid: String(onyx.raidId), character: "11" }, NOW);
  assert.equal(await h.hasSeat(onyxEvent), true);
  assert.equal(await h.hasSeat(amberEvent), false);

  for (const values of [{ raid: "2026-11-04" }, { raid: "next" }, {}] as const) {
    const reply = await h.command(["signup", "withdraw"], "900000000000000202", values, NOW);

    assert.match(reply, /More than one raid matches\. Choose a raid ID\. Your signups are unchanged\./u);
    assert.equal(await h.hasSeat(onyxEvent), true);
    assert.equal(h.signupRow(onyx.raidId)?.state, "in");
    assert.equal(h.signupRow(amber.raidId), null);
    assert.equal(h.receipts(amberEvent).length, 0);
    assert.deepEqual(h.evidenceRows(), []);
    assert.deepEqual(h.logRows(), []);
  }

  assert.equal(await h.command(["signup", "withdraw"], "900000000000000203", { raid: String(onyx.raidId) }, NOW), "Marked away for 1 raid.");
  assert.equal(await h.hasSeat(onyxEvent), false);
  assert.equal(h.signupRow(onyx.raidId)?.state, "out");
  assert.equal(h.signupRow(amber.raidId), null);
});

test("withdraw both retries each event independently", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const wed = await h.seedEventRaid(EVENT_WED, "Wed Kara", WED_START, WED_END, true);
  const sun = await h.seedEventRaid(EVENT_SUN, "Sun Kara", SUN_START, SUN_END, true);

  await h.command(["signup", "add"], "900000000000000210", { raid: "both", character: "11" }, NOW);
  let failSun = true;

  h.setSignupHook(async (eventId, _args, run) => {
    if (eventId === EVENT_SUN && failSun) {
      failSun = false;
      throw new Error("transient withdraw failure");
    }

    return run();
  });

  await assert.rejects(() => h.command(["signup", "withdraw"], "900000000000000211", { raid: "both" }, NOW), /transient withdraw failure/u);
  assert.equal(await h.hasSeat(EVENT_WED), false);
  assert.equal(await h.hasSeat(EVENT_SUN), true);

  assert.equal(await h.command(["signup", "withdraw"], "900000000000000211", { raid: "both" }, LATER), "Marked away for 2 raids.");
  assert.equal(await h.hasSeat(EVENT_WED), false);
  assert.equal(await h.hasSeat(EVENT_SUN), false);
  assert.equal(h.signupRow(wed.raidId)?.state, "out");
  assert.equal(h.signupRow(sun.raidId)?.state, "out");
});

test("full role returns waiting across slash command, DM Confirm button, and join_run chat tool, and mixed multi-raid signup groups confirmed vs waiting", async t => {
  const h = await createHarness();

  t.after(() => h.close());
  const wed = await h.seedEventRaid(EVENT_WED, "Wed Kara", WED_START, WED_END, true);
  await h.seedEventRaid(EVENT_SUN, "Sun Kara", SUN_START, SUN_END, true);

  assert.match(await h.command(["signup", "add"], "900000000000000300", { raid: String(wed.raidId), character: "20" }, NOW, OTHER), /You're confirmed for Wed Kara .* with Shield Beta\./u);

  const mixed = await h.command(["signup", "add"], "900000000000000301", { raid: "both", character: "10" }, NOW, MEMBER);

  assert.equal(
    mixed,
    "You're confirmed for Sun Kara · Sunday, November 8 with Iron Guard. You're on the waiting list for Wed Kara · Wednesday, November 4 with Iron Guard.",
  );

  const replayMixed = await h.command(["signup", "add"], "900000000000000301", { raid: "both", character: "10" }, LATER, MEMBER);

  assert.equal(replayMixed, mixed, "replayed signup preserves waiting placement");

  h.database.prepare("UPDATE characters SET is_main = 0 WHERE member_id = ?").run(MEMBER);
  h.database.prepare("UPDATE characters SET is_main = 1 WHERE id = 10").run();
  const dmWaiting = await h.nudge("in", wed.raidId, "900000000000000302", NOW, MEMBER);

  assert.equal(dmWaiting, "You're on the waiting list for Wed Kara · Wednesday, November 4 with Iron Guard.");

  const tool = (effectTools(h.env, eventTools(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { requester: MEMBER, now: NOW, requestId: "req-wait" }))).find(item => item.definition.function.name === "join_run");

  assert.ok(tool !== undefined);

  const chatResult = Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String, placement: Schema.String, message: Schema.String }))(
    JSON.parse(await runPure(tool.run(JSON.stringify({ raid: wed.raidId, state: "in", characterId: 10 }), { id: "call-wait" }))),
  );

  assert.equal(chatResult.outcome, "signed");
  assert.equal(chatResult.placement, "waiting");
  assert.match(chatResult.message, /waiting list/u);
});
