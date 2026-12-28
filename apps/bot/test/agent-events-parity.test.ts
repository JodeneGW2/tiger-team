import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { callDigest } from "../src/agent-parity-shared.ts";
import { eventOfficerTools } from "../src/agent-parity-events.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { eventTools } from "../src/agent-events.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { decodeEventInput, roleOptions, weeklyOccurrence, type EventChange } from "../src/events-domain.ts";
import { syncRaidRecord } from "../src/events-raid-record.ts";
import { run, runPure } from "./run-effect.ts";
import { EventStore } from "../src/events-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import type { EventNamespace } from "../src/events-object.ts";
import { PLAN_BUTTON, REMINDER_TEXT } from "../src/profession-reminder.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runOptional, effectTools } from "./bound-tools.ts";

const NOW = "2026-11-08T18:00:00.000Z";

const GUILD = "200000000000000001";

const BOT = "100000000000000001";

const LFG = "300000000000000001";

const RAID = "300000000000000002";

const EVENTS = "300000000000000003";

const GENERAL = "300000000000000004";

const OFFICER = "400000000000000002";

const DEMOTED = "400000000000000003";

const OFFICER_ROLE = "600000000000000001";

const TANK_ROLE = "600000000000000002";

const [ALICE, BOB, CARL, OUTSIDER] = ["400000000000000011", "400000000000000012", "400000000000000013", "400000000000000014"] as const;

const SECRET = "synthetic-event-form-secret-over-32-characters";

const permissions = String([10n, 11n, 14n, 16n, 34n, 35n, 38n].reduce((mask, bit) => mask | (1n << bit), 0n));

type Payload = Schema.Json;

interface WorldState {
  lfg: boolean;
  events: boolean;
  clock: string;
  cards: boolean;
  botSend: boolean;
  revoked: Set<string>;
  hiddenFromLfg: Set<string>;
  droppedTankRole: Set<string>;
  membershipStatus: number | null;
  failChannels: boolean;
  signupCalls: number;
  onAfterSignup: (() => void) | undefined;
  onBeforeSignup: (() => Promise<void> | void) | undefined;
  onRead: (() => void) | undefined;
}

function world() {
  const { database, d1 } = openMigratedDatabase();

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Demoted', 'officer', '[]', ?)").run(DEMOTED, NOW);

  for (const member of [ALICE, BOB, CARL]) database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Member', 'raider', '[]', ?)").run(member, NOW);
  const stores = new Map<string, EventStore>();
  const storeDbs = new Map<string, DatabaseSync>();
  const sent: string[] = [];

  const state: WorldState = {
    lfg: true,
    events: true,
    clock: NOW,
    cards: true,
    botSend: true,
    revoked: new Set(),
    hiddenFromLfg: new Set(),
    droppedTankRole: new Set(),
    membershipStatus: null,
    failChannels: false,
    signupCalls: 0,
    onAfterSignup: undefined,
    onBeforeSignup: undefined,
    onRead: undefined,
  };

  const indexed = async (store: EventStore, change: EventChange): Promise<EventChange> => {
    if ("event" in change) {
      const { event: saved } = change;
      const due = (saved.kind !== "raid" || saved.optional || saved.unofficial || saved.cardPosted) && state.cards && saved.status === "published" && (saved.publishAt === null || Date.parse(saved.publishAt) <= Date.parse(state.clock));

      if (due) store.savePostRef(`event:${saved.id}:card`, `${saved.channelId}:900000000000000001`);
      const event = store.read() ?? saved;

      await d1.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at, ends_at, publish_at, indexed_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, starts_at = excluded.starts_at, ends_at = excluded.ends_at, publish_at = excluded.publish_at, indexed_version = excluded.indexed_version")
        .bind(event.id, event.channelId, event.startsAt, event.status, event.createdAt, event.endsAt, event.publishAt, event.version).run();
      await run(d1, syncRaidRecord(event, state.clock, undefined, { decisionSeq: id => store.memberDecisionSeq(id) }));
    }

    return change;
  };

  const namespace: EventNamespace = {
    getByName(id) {
      let store = stores.get(id);

      if (store === undefined) {
        const db = new DatabaseSync(":memory:");
        store = new EventStore(sqliteEventSql(db));
        stores.set(id, store);
        storeDbs.set(id, db);
      }

      const active = store;

      return {
        peekCreate: async (eventId, input, creatorId, seriesId) => active.peekCreate(eventId, input, creatorId, seriesId),
        create: async (eventId, input, creatorId, now, seriesId) => indexed(active, active.create(eventId, input, creatorId, now, seriesId)),
        read: async (forRemoval = false) => {
          state.onRead?.();

          return !forRemoval && active.deletion() !== null ? null : active.read();
        },
        signup: async (...args) => {
          state.signupCalls += 1;
          await state.onBeforeSignup?.();
          const saved = await indexed(active, active.signup(...args));
          state.onAfterSignup?.();

          return saved;
        },
        edit: async (...args) => indexed(active, active.edit(...args)),
        transition: async (...args) => indexed(active, active.transition(...args)),
        remove: async version => {
          const result = active.beginRemoval(version);

          if (!("pending" in result)) return result;
          active.finishRemoval();
          await d1.prepare("DELETE FROM event_index WHERE id = ?").bind(id).run();

          return { removed: true };
        },
        wake: async () => {
          const saved = active.read();

          if (saved !== null) await indexed(active, { event: saved });
        },
      };
    },
  };

  const env = {
    DB: d1, FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test", DISCORD_BOT_TOKEN: "synthetic-bot-token", DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }), DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000009", DISCORD_OFFICERS_CHANNEL_ID: "300000000000000008", EVENT_OBJECT: namespace,
    JOBS: { send: async ({ id }: { readonly id: string }) => { sent.push(id); } },
  };

  const transport: typeof fetch = async input => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");
    const member = new RegExp(`^/guilds/${GUILD}/members/(\\d+)$`, "u").exec(path)?.[1];

    if (member !== undefined && state.membershipStatus !== null) return Response.json({ message: "Unavailable" }, { status: state.membershipStatus });

    if (member === OUTSIDER || (member !== undefined && state.revoked.has(member))) return Response.json({ message: "Unknown Member" }, { status: 404 });

    if (member !== undefined) return Response.json({ user: { id: member, username: `Member ${member.slice(-2)}` }, roles: member === OFFICER ? [OFFICER_ROLE] : member === ALICE && !state.droppedTankRole.has(member) ? [TANK_ROLE] : [] });

    if (path === `/guilds/${GUILD}`) return Response.json({ owner_id: "400000000000000099" });

    if (path === `/guilds/${GUILD}/roles`) return Response.json([{ id: GUILD, permissions: state.botSend ? permissions : String(BigInt(permissions) & ~(1n << 11n)) }, { id: OFFICER_ROLE, permissions }, { id: TANK_ROLE, permissions }]);

    if (path === `/guilds/${GUILD}/channels`) {
      if (state.failChannels) return Response.json({ message: "Unavailable" }, { status: 503 });

      const lfgOverwrites = [...state.hiddenFromLfg].map(id => ({ id, type: 1 as const, allow: "0", deny: String(1n << 10n) }));

      return Response.json([
        ...state.lfg ? [{ id: LFG, guild_id: GUILD, type: 0, name: "lfg", permission_overwrites: lfgOverwrites }] : [],
        { id: RAID, guild_id: GUILD, type: 0, name: "official-raids", permission_overwrites: [] },
        ...state.events ? [{ id: EVENTS, guild_id: GUILD, type: 0, name: "events", permission_overwrites: [] }] : [],
        { id: GENERAL, guild_id: GUILD, type: 0, name: "general", permission_overwrites: [] },
      ]);
    }

    if (path === "/users/@me") return Response.json({ id: BOT });
    throw new Error(`Unexpected path ${path}`);
  };

  const postsAt = Schema.optional(Schema.NullOr(Schema.Struct({ discordTime: Schema.String, organizerTime: Schema.String, posted: Schema.Boolean })));

  const reply = looseStruct({ outcome: Schema.optional(Schema.String), error: Schema.optional(Schema.String), message: Schema.optional(Schema.String), where: Schema.optional(Schema.String), channel: Schema.optional(Schema.String), text: Schema.optional(Schema.String),
    noticeQueued: Schema.optional(Schema.Boolean),
    raid: Schema.optional(Schema.Union([Schema.String, Schema.Struct({ id: Schema.Finite, label: Schema.String })])),
    signup: Schema.optional(Schema.NullOr(Schema.Struct({ role: Schema.String, status: Schema.String }))),
    run: Schema.optional(looseStruct({ eventId: Schema.String, version: Schema.Finite, status: Schema.String, kind: Schema.String, channelId: Schema.optional(Schema.String), groupLimit: Schema.NullOr(Schema.Finite), canDelete: Schema.Boolean, canPublish: Schema.Boolean, signupsOpen: Schema.Boolean,
      postsAt,
      yourSignup: Schema.NullOr(Schema.Struct({ role: Schema.String, status: Schema.String })), confirmed: Schema.Finite, waiting: Schema.Finite, roles: Schema.Array(Schema.Struct({ label: Schema.String, capacity: Schema.NullOr(Schema.Finite) })) })),
    runs: Schema.optional(Schema.Array(looseStruct({ eventId: Schema.String, version: Schema.Finite, status: Schema.String, title: Schema.String, canDelete: Schema.Boolean, canPublish: Schema.Boolean, held: Schema.optional(Schema.Boolean), postsAt }))) });

  let nextCall = 0;

  function caller(requester: string, at = NOW, requestId = `request-${requester.slice(-2)}`, channelId?: string, ledger = new PrivacyLedger()) {
    const callerInfo = { requester, now: at, requestId };

    const tools = [
      ...effectTools(env, eventTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), channelId === undefined ? callerInfo : { ...callerInfo, channelId })),
      ...effectTools(env, eventOfficerTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester, requestId, now: at, ledger })),
    ];

    return async (name: string, args: Payload, callId?: string) => {
      const tool = tools.find(item => item.definition.function.name === name) ?? assert.fail(`no tool ${name}`);
      const id = callId ?? `call-${++nextCall}`;

      return Schema.decodeUnknownSync(reply)(JSON.parse(await runPure(tool.run(JSON.stringify(args), { id }))));
    };
  }

  async function seed(id: string, input: Payload, creator: string = ALICE) {
    const parsed = decodeEventInput(input);
    const saved = await namespace.getByName(id).create(id, parsed, creator, NOW);

    return "event" in saved ? saved.event : assert.fail(saved.error);
  }

  const jobs = (like: string) => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String, payload: Schema.String })))(database.prepare("SELECT id, kind, payload FROM jobs WHERE id LIKE ? ORDER BY id").all(like));

  const receiptRows = (eventId: string) => {
    const db = storeDbs.get(eventId);

    if (db === undefined) return [];

    return Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ member_id: Schema.String, operation_id: Schema.String, outcome: Schema.String, decision_seq: Schema.Finite })))(db.prepare("SELECT member_id, operation_id, outcome, decision_seq FROM event_signup_receipts ORDER BY decision_seq").all());
  };

  return { database, d1, env, transport, caller, seed, state, sent, jobs, namespace, stores, receiptRows };
}

const base = { title: "Deadmines", startsAt: "2026-11-11T01:00:00.000Z", endsAt: "2026-11-11T03:00:00.000Z", timeZone: "America/Chicago", channelId: LFG, status: "published" };

const RAID_CHAT = "300000000000000010";

const OFFICERS_CHAT = "300000000000000008";

const generalEvent = { ...base, kind: "general", capacity: null, createThread: false, reminderMinutes: [15] };

const dungeon = { ...base, kind: "dungeon", capacity: 5, options: roleOptions({ tank: 1, healer: 1, dps: 3 }), reminderMinutes: [30] };

const DUNGEON_ID = "abcdef0123456789";

test("the new tools are in the registry with the right access", () => {
  assert.deepEqual(AGENT_TOOLS.join_run, { access: "write", who: "member", where: "anywhere", private: true });
  assert.partialDeepStrictEqual(AGENT_TOOLS.delete_run, { access: "write", who: "member", where: "anywhere", private: true, confirmation: true });
  assert.deepEqual(AGENT_TOOLS.publish_run, { access: "write", who: "officer", where: "anywhere", private: true, confirmation: true });

  for (const name of ["post_events_launcher", "post_funnel_report", "profession_reminder"] as const) assert.deepEqual(AGENT_TOOLS[name], { access: "write", who: "officer", where: "anywhere", private: true, confirmation: true }, name);
});

test("a member joins a run in a role, changes the role, joins a full role, and leaves; a repeat changes nothing", async () => {
  const w = world();
  await w.seed(DUNGEON_ID, dungeon);
  const alice = w.caller(ALICE);
  const bob = w.caller(BOB);

  const joined = await alice("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "join-1");

  assert.equal(joined.outcome, "confirmed");
  assert.deepEqual(joined.signup, { role: "Healer", status: "confirmed" });
  assert.equal(joined.run?.confirmed, 1);

  const repeat = await alice("join_run", { eventId: DUNGEON_ID, option: "healer" }, "join-2");

  assert.equal(repeat.outcome, "unchanged");
  assert.equal(repeat.run?.version, joined.run?.version, "a repeat saves no new version");

  const moved = await alice("join_run", { eventId: DUNGEON_ID, option: "tank" }, "join-3");

  assert.equal(moved.outcome, "confirmed");
  assert.deepEqual(moved.run?.yourSignup, { role: "Tank", status: "confirmed" });

  const waiting = await bob("join_run", { eventId: DUNGEON_ID, option: "TANK" }, "join-4");

  assert.equal(waiting.outcome, "waiting", "the one tank place is taken, so the waiting list takes Bob");
  assert.equal(waiting.run?.waiting, 1);

  const left = await alice("join_run", { eventId: DUNGEON_ID, withdraw: true }, "join-5");

  assert.equal(left.outcome, "withdrawn");
  assert.equal(left.signup, null);
  assert.equal(w.stores.get(DUNGEON_ID)?.read()?.attendees.find(attendee => attendee.memberId === BOB)?.status, "confirmed", "Bob moves up when the tank leaves");

  const again = await alice("join_run", { eventId: DUNGEON_ID, withdraw: true }, "join-6");

  assert.equal(again.outcome, "unchanged");
  assert.equal(again.run?.version, left.run?.version);
});

test("join_run refuses a bad option, a missing option, both inputs, a closed run, a stranger and an unknown run", async () => {
  const w = world();
  await w.seed(DUNGEON_ID, dungeon);
  await w.seed("0123456789abcdef", { ...generalEvent, title: "Guild meeting",
    options: [{ id: "yes", label: "Attend", capacity: null }, { id: "maybe", label: "Maybe", capacity: null }] }, OFFICER);
  const alice = w.caller(ALICE);

  assert.match((await alice("join_run", { eventId: DUNGEON_ID, option: "Paladin" })).error ?? "", /Choose one of these options: Tank, Healer, DPS\. Nothing was changed\./u);
  assert.match((await alice("join_run", { eventId: DUNGEON_ID })).error ?? "", /Choose one of these options/u);
  assert.match((await alice("join_run", { eventId: "0123456789abcdef" })).error ?? "", /Choose one of these options: Attend, Maybe/u);
  assert.match((await alice("join_run", { eventId: DUNGEON_ID, option: "Tank", withdraw: true })).error ?? "", /either option .* or withdraw true/u);
  assert.match((await alice("join_run", { eventId: "ffffffffffffffff", option: "Tank" })).error ?? "", /Event not found\. Nothing was changed\./u);
  assert.match((await w.caller(OUTSIDER)("join_run", { eventId: DUNGEON_ID, option: "Tank" })).error ?? "", /current Tiger Team members\. Nothing was changed\./u);
  assert.match((await w.caller(ALICE, "2026-11-11T02:00:00.000Z")("join_run", { eventId: DUNGEON_ID, option: "Tank" })).error ?? "", /Signups are closed\. Nothing was changed\./u);
  assert.equal(w.stores.get(DUNGEON_ID)?.read()?.attendees.length, 0);

  const chosen = await alice("join_run", { eventId: "0123456789abcdef", option: "Maybe" });

  assert.equal(chosen.outcome, "confirmed", "a guild event option is found by its label");
  assert.deepEqual(chosen.signup, { role: "Maybe", status: "confirmed" });
});

test("join_run keeps the Discord role limit of an option, joins a battleground without an option, and signs up for a raid", async () => {
  const w = world();
  await w.seed("1111111111111111", { ...generalEvent, title: "Tank night", options: [{ id: "tanks", label: "Tanks", capacity: null, requiredRoleIds: [TANK_ROLE] }] }, OFFICER);
  await w.seed("2222222222222222", { ...base, kind: "battleground", title: "Warsong Gulch", capacity: null, options: [{ id: "player", label: "Player", capacity: null }], reminderMinutes: [30] });
  await w.seed("3333333333333333", { ...base, kind: "raid", optional: true, title: "Karazhan", channelId: RAID, capacity: 10, options: roleOptions({ tank: 2, healer: 3, dps: 5 }), reminderMinutes: [30], endsAt: "2026-11-11T04:00:00.000Z" }, OFFICER);

  assert.match((await w.caller(BOB)("join_run", { eventId: "1111111111111111" })).error ?? "", /Your Discord roles do not permit this signup option\./u);
  assert.equal((await w.caller(ALICE)("join_run", { eventId: "1111111111111111" })).outcome, "confirmed", "Alice holds the role, and the only option needs no name");
  assert.equal((await w.caller(BOB)("join_run", { eventId: "2222222222222222" })).signup?.role, "Player");

  const raid = await w.caller(CARL)("join_run", { eventId: "3333333333333333", option: "dps" });

  assert.equal(raid.outcome, "confirmed");
  assert.equal(w.stores.get("3333333333333333")?.read()?.attendees.length, 1);
  assert.equal(Number(w.database.prepare("SELECT COUNT(*) AS n FROM raids WHERE event_id = ?").get("3333333333333333")?.["n"]), 1, "the raid record follows the event");
});

test("an officer posts a guild event in the events channel, a repeat makes one event, and a member is refused", async () => {
  const w = world();
  const officer = w.caller(OFFICER);
  const draft = { kind: "event", title: "Guild meeting", date: "2026-11-14", time: "20:00", notes: "Bring ideas" };

  assert.match((await w.caller(ALICE)("create_run", draft)).error ?? "", /Only a current officer can manage events\. Nothing was created\./u);

  const made = await officer("create_run", draft);

  assert.equal(made.outcome, "created");
  assert.equal(made.where, `<#${EVENTS}>`);
  assert.equal(made.run?.kind, "general");
  assert.deepEqual(made.run?.roles, [{ label: "Attend", capacity: null }]);
  assert.equal(made.run?.status, "published");

  const repeat = await officer("create_run", draft, "call-2");

  assert.equal(repeat.run?.eventId, made.run?.eventId, "the same call makes one event");
  assert.equal(Number(w.database.prepare("SELECT COUNT(*) AS n FROM event_index").get()?.["n"]), 1);

  const saved = w.stores.get(made.run?.eventId ?? "")?.read();

  assert.equal(saved?.endsAt, "2026-11-15T04:00:00.000Z", "two hours after 8 pm Central Standard Time");
  assert.equal(saved?.createThread, false);
  assert.deepEqual(saved?.reminderMinutes, [15]);
});

test("a guild event takes a named channel, signup options, a limit and a thread, and refuses a channel that does not fit", async () => {
  const w = world();
  const officer = w.caller(OFFICER);
  const draft = { kind: "event", title: "Movie night", date: "2026-11-14", time: "19:00", channel: "#general", signupOptions: [{ label: "Coming", capacity: 8 }, { label: "Maybe" }], groupLimit: 10, thread: true, reminder: false };
  const made = await officer("create_run", draft);

  assert.equal(made.outcome, "created", made.error);
  assert.equal(made.where, `<#${GENERAL}>`);
  assert.deepEqual(made.run?.roles, [{ label: "Coming", capacity: 8 }, { label: "Maybe", capacity: null }]);
  assert.equal(made.run?.groupLimit, 10);
  const saved = w.stores.get(made.run?.eventId ?? "")?.read();

  assert.equal(saved?.createThread, true);
  assert.deepEqual(saved?.reminderMinutes, []);

  const byId = await officer("create_run", { ...draft, channel: RAID, title: "Raid chat" });

  assert.equal(byId.where, `<#${RAID}>`, "a channel id works too");

  assert.match((await officer("create_run", { ...draft, channel: "nowhere" })).error ?? "", /That channel is not one that you and the bot can post in\. Channels you can use: #lfg, #official-raids, #events, #general\. Nothing was created\./u);
  assert.equal((await officer("create_run", { kind: "event", title: "Default channel", date: "2026-11-14", time: "19:00" })).where, `<#${EVENTS}>`, "with no channel named, the #events channel is the target");

  w.state.events = false;
  assert.match((await officer("create_run", { kind: "event", title: "Quiz", date: "2026-11-14", time: "19:00" })).error ?? "", /There is no single #events channel with posting access\. Name the channel\. Channels you can use: #lfg, #official-raids, #general\. Nothing was created\./u);

  assert.match((await officer("create_run", { ...draft, signupOptions: [{ label: "Yes" }, { label: "yes" }] })).error ?? "", /Give kind/u);
  assert.match((await officer("create_run", { kind: "dungeon", title: "Deadmines", date: "2026-11-14", time: "19:00", channel: "general" })).error ?? "", /Only a guild event \(kind event\) takes channel, signupOptions and thread\./u);
  assert.match((await officer("create_run", { kind: "event", title: "Late", date: "2026-11-01", time: "19:00", channel: "general" })).error ?? "", /Choose a future start time\./u);
});

test("the organizer deletes their cancelled run after a confirmation, and a repeat deletes nothing more", async () => {
  const w = world();
  await w.seed(DUNGEON_ID, dungeon);
  const alice = w.caller(ALICE);
  const read = async () => (await alice("guild_runs", {})).runs?.find(run => run.eventId === DUNGEON_ID);

  const live = await read();

  assert.equal(live?.canDelete, false, "a run that is not cancelled cannot be deleted");
  assert.match((await alice("delete_run", { eventId: DUNGEON_ID, version: live?.version ?? 0, confirm: true })).error ?? "", /Only a cancelled dungeon or battleground run can be deleted\. Nothing was changed\./u);

  const cancelled = await alice("cancel_run", { eventId: DUNGEON_ID, version: live?.version ?? 0 });

  assert.equal(cancelled.outcome, "cancelled");
  assert.equal(cancelled.run?.canDelete, true);
  const target = { eventId: DUNGEON_ID, version: cancelled.run?.version ?? 0 };

  assert.match((await alice("delete_run", target)).error ?? "", /Ask the member to confirm the deletion first/u);
  assert.match((await alice("delete_run", { ...target, confirm: false })).error ?? "", /Ask the member to confirm/u);
  assert.match((await alice("delete_run", { ...target, version: target.version - 1, confirm: true })).error ?? "", /changed after your read/u);
  assert.match((await w.caller(BOB)("delete_run", { ...target, confirm: true })).error ?? "", /Only the run organizer or a current officer can change this run\. Nothing was changed\./u);
  assert.equal(w.stores.get(DUNGEON_ID)?.read()?.status, "cancelled", "nothing is deleted yet");

  const deleted = await alice("delete_run", { ...target, confirm: true });

  assert.equal(deleted.outcome, "deleted");
  assert.equal(deleted.run?.eventId, DUNGEON_ID);
  assert.equal(w.stores.get(DUNGEON_ID)?.read(), null);
  assert.equal(Number(w.database.prepare("SELECT COUNT(*) AS n FROM event_index WHERE id = ?").get(DUNGEON_ID)?.["n"]), 0);

  const repeat = await alice("delete_run", { ...target, confirm: true }, "call-2");

  assert.match(repeat.error ?? "", /Event not found\. Nothing was changed\./u);
});

test("an officer deletes the cancelled run of a member, and a guild event and a calendar copy are refused", async () => {
  const w = world();
  await w.seed(DUNGEON_ID, dungeon);
  await w.seed("0123456789abcdef", { ...generalEvent, title: "Guild meeting", options: [{ id: "yes", label: "Attend", capacity: null }] }, OFFICER);
  const officer = w.caller(OFFICER);
  const cancelled = await officer("cancel_run", { eventId: DUNGEON_ID, version: 1 });
  const general = await officer("cancel_run", { eventId: "0123456789abcdef", version: 1 });

  assert.match((await officer("delete_run", { eventId: "0123456789abcdef", version: general.run?.version ?? 0, confirm: true })).error ?? "", /Only a cancelled dungeon or battleground run can be deleted/u);

  w.database.exec("PRAGMA foreign_keys = OFF");
  w.database.prepare("INSERT INTO event_calendar_sync (member_id, calendar_id, event_id, google_event_id) VALUES (?, 'primary', ?, 'g1')").run(ALICE, DUNGEON_ID);
  assert.match((await officer("delete_run", { eventId: DUNGEON_ID, version: cancelled.run?.version ?? 0, confirm: true })).error ?? "", /Remove this run from linked calendars before deletion\./u);
  w.database.prepare("DELETE FROM event_calendar_sync").run();

  assert.equal((await officer("delete_run", { eventId: DUNGEON_ID, version: cancelled.run?.version ?? 0, confirm: true })).outcome, "deleted");
});

test("an officer reads the drafts and publishes one; a member sees none, and a stale version or a member is refused", async () => {
  const w = world();
  await w.seed("0123456789abcdef", { ...generalEvent, title: "Guild meeting", status: "draft", channelId: EVENTS, options: [{ id: "yes", label: "Attend", capacity: null }] }, OFFICER);
  const officer = w.caller(OFFICER);
  const drafts = (await officer("guild_runs", { period: "drafts" })).runs ?? [];

  assert.deepEqual(drafts.map(run => [run.title, run.status, run.canPublish]), [["Guild meeting", "draft", true]]);
  assert.deepEqual((await w.caller(ALICE)("guild_runs", { period: "drafts" })).runs, [], "a member reads no draft");
  assert.deepEqual((await officer("guild_runs", {})).runs, [], "a draft is not an upcoming run");
  assert.match((await w.caller(ALICE)("guild_runs", { period: "soon" })).error ?? "", /period is upcoming, past, drafts or scheduled/u);

  const target = { eventId: "0123456789abcdef", version: drafts[0]?.version ?? 0 };

  assert.match((await w.caller(ALICE)("publish_run", target)).error ?? "", /Event not found\. Nothing was changed\./u, "a member cannot even see the draft");
  assert.match((await officer("publish_run", { ...target, version: target.version + 5 })).error ?? "", /changed after your read/u);

  const published = await officer("publish_run", target);

  assert.equal(published.outcome, "published");
  assert.equal(published.run?.status, "published");
  assert.equal(published.run?.canPublish, false);

  const repeat = await officer("publish_run", target, "call-2");

  assert.equal(repeat.outcome, "published");
  assert.equal(repeat.run?.version, published.run?.version, "a published event stays published");
  assert.equal((await officer("guild_runs", {})).runs?.length, 1);
});

test("a member cannot publish a published guild event or one of their own runs", async () => {
  const w = world();
  await w.seed(DUNGEON_ID, dungeon);
  await w.seed("0123456789abcdef", { ...generalEvent, title: "Guild meeting", options: [{ id: "yes", label: "Attend", capacity: null }] }, OFFICER);

  assert.match((await w.caller(ALICE)("publish_run", { eventId: DUNGEON_ID, version: 1 })).error ?? "", /Only a current officer can publish an event\. Nothing was changed\./u);
  assert.match((await w.caller(BOB)("publish_run", { eventId: "0123456789abcdef", version: 1 })).error ?? "", /Only a current officer can change this event\. Nothing was changed\./u);
});

test("an officer posts the run button only after a confirmation, the post is one job, and a member and a missing #lfg are refused", async () => {
  const w = world();
  const officer = w.caller(OFFICER);
  const member = w.caller(ALICE);

  assert.match((await member("post_events_launcher", { confirm: true })).error ?? "", /Only current officers and the GM can do this\. Nothing was changed\./u);
  assert.equal(w.jobs("dungeon-launcher:%").length, 0);

  const preview = await officer("post_events_launcher", {});

  assert.equal(preview.outcome, "preview");
  assert.equal(w.jobs("dungeon-launcher:%").length, 0, "no confirmation, no post");
  assert.equal((await officer("post_events_launcher", { confirm: false })).outcome, "preview");

  const queued = await officer("post_events_launcher", { confirm: true }, "call-9");

  assert.equal(queued.outcome, "queued");
  const [job] = w.jobs("dungeon-launcher:%");

  assert.equal(job?.kind, "raid_command_post");
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ channel_id: Schema.String }))(JSON.parse(job?.payload ?? "{}")).channel_id, LFG);
  const message = Schema.decodeUnknownSync(Schema.Struct({ message: Schema.Struct({ components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String })) })) }) }))(JSON.parse(job?.payload ?? "{}")).message;

  assert.deepEqual(message.components[0]?.components.map(button => button.label), ["Organize a run", "Open events"]);

  await officer("post_events_launcher", { confirm: true }, "call-9");
  assert.equal(w.jobs("dungeon-launcher:%").length, 1, "a repeat of the same call posts nothing more");
  assert.equal(w.sent.length, 1);

  w.state.lfg = false;
  assert.match((await officer("post_events_launcher", { confirm: true }, "call-10")).error ?? "", /A single #lfg channel with posting access is required\. Nothing was posted\./u);
  assert.equal(w.jobs("dungeon-launcher:%").length, 1);
});

test("an officer posts the funnel report once for each call, and a member and a missing log channel are refused", async () => {
  const w = world();
  const officer = w.caller(OFFICER);

  assert.match((await w.caller(ALICE)("post_funnel_report", {})).error ?? "", /Only current officers and the GM can do this\./u);
  assert.equal(w.jobs("funnel-report:%").length, 0);

  const posted = await officer("post_funnel_report", {}, "call-1");

  assert.equal(posted.outcome, "queued");
  assert.equal(posted.message, "Posting the funnel report in #bot-log.");
  assert.equal(w.jobs("funnel-report:chat:%").length, 1);

  await officer("post_funnel_report", {}, "call-1");
  assert.equal(w.jobs("funnel-report:%").length, 1, "a repeat of the call posts nothing more");
  assert.equal(w.sent.length, 1);

  assert.match((await officer("post_funnel_report", { extra: true }, "call-2")).error ?? "", /takes no arguments/u);

  const bare = { ...w.env, DISCORD_BOT_LOG_CHANNEL_ID: undefined };
  const none = (effectTools(bare, eventOfficerTools(bare, withDiscordGlobalLimit(w.transport, createDiscordGlobalLimit()), { requester: OFFICER, requestId: "request-none", now: NOW, ledger: new PrivacyLedger() })));

  assert.match(await runOptional(none.find(tool => tool.definition.function.name === "post_funnel_report")?.run("{}", { id: "call-3" })) ?? "", /No bot log channel is configured, so the report has nowhere to go\. Nothing was posted\./u);
});

test("an officer previews the profession reminder in a DM, once for each call, and a member is refused", async () => {
  const w = world();
  const officer = w.caller(OFFICER);

  assert.match((await w.caller(ALICE)("profession_reminder", { action: "preview" })).error ?? "", /Only current officers and the GM can do this/u);
  assert.equal(w.jobs("professions-preview:%").length, 0);

  const queued = await officer("profession_reminder", { action: "preview", text: "Please set your plans." }, "call-1");

  assert.equal(queued.outcome, "queued");
  const [job] = w.jobs("professions-preview:chat:%");

  assert.equal(job?.kind, "profession_preview_dm");
  assert.deepEqual(Schema.decodeUnknownSync(Schema.Struct({ recipient_id: Schema.String, text: Schema.String }))(JSON.parse(job?.payload ?? "{}")), { recipient_id: OFFICER, text: "Please set your plans." });

  await officer("profession_reminder", { action: "preview", text: "Please set your plans." }, "call-1");
  assert.equal(w.jobs("professions-preview:%").length, 1);

  assert.match((await officer("profession_reminder", { action: "preview", text: "x".repeat(1_801) }, "call-2")).error ?? "", /Give reminder text of 1 to 1800 characters/u);
  assert.match((await officer("profession_reminder", { action: "preview", text: "   " }, "call-3")).error ?? "", /Give reminder text/u);
  assert.equal((await officer("profession_reminder", { action: "preview" }, "call-4")).outcome, "queued", "no text uses the saved draft");
  assert.equal(w.jobs("professions-preview:%").length, 2);
});

test("an officer posts the profession reminder in a channel only after a confirmation, once for each call", async () => {
  const w = world();
  const officer = w.caller(OFFICER);
  const draft = { channel: GENERAL, text: "Set your character plans, please." };

  assert.match((await w.caller(ALICE)("profession_reminder", { action: "post", ...draft, confirm: true })).error ?? "", /Only current officers and the GM can do this/u);

  const preview = await officer("profession_reminder", { action: "post", ...draft });

  assert.equal(preview.outcome, "preview");
  assert.equal(preview.channel, `<#${GENERAL}>`);
  assert.equal(preview.text, draft.text);
  assert.equal(w.jobs("professions-announce:%").length, 0, "no confirmation, no post");

  assert.match((await officer("profession_reminder", { action: "post", channel: "300000000000000077", confirm: true })).error ?? "", /not a text channel where you and the bot can post\. Read list_channels for a channel id\. Nothing was posted\./u);
  assert.match((await officer("profession_reminder", { action: "post", text: "no channel", confirm: true })).error ?? "", /Give the channel id/u);
  assert.equal(w.jobs("professions-announce:%").length, 0);

  const queued = await officer("profession_reminder", { action: "post", ...draft, confirm: true }, "call-5");

  assert.equal(queued.outcome, "queued");
  const [job] = w.jobs("professions-announce:chat:%");
  const payload = Schema.decodeUnknownSync(Schema.Struct({ channel_id: Schema.String, message: Schema.Struct({ content: Schema.String, components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String })) })) }) }))(JSON.parse(job?.payload ?? "{}"));

  assert.equal(payload.channel_id, GENERAL);
  assert.equal(payload.message.content, draft.text);
  assert.equal(payload.message.components[0]?.components[0]?.label, PLAN_BUTTON);

  await officer("profession_reminder", { action: "post", ...draft, confirm: true }, "call-5");
  assert.equal(w.jobs("professions-announce:%").length, 1, "a repeat of the call posts nothing more");
  assert.equal(w.sent.length, 1);
});

test("profession_reminder post refuses officer record names without echoing them", async () => {
  const w = world();
  const requestId = "request-privacy";
  const secretWriter = new PrivacyLedger();

  secretWriter.hold(JSON.stringify({ display_name: "Zorptastic", text: "Bristlebark stays undecided until next reset." }));
  await run(w.env.DB, secretWriter.save(requestId, "call-secret"));
  const channelWriter = new PrivacyLedger();

  channelWriter.holdText("Liferoot from the channel");
  await run(w.env.DB, channelWriter.save(requestId, "call-channel", true));
  const ledger = new PrivacyLedger();

  ledger.say("Bristlebark");
  await run(w.env.DB, ledger.load(requestId));
  const officer = w.caller(OFFICER, NOW, requestId, undefined, ledger);

  const previewRefused = await officer("profession_reminder", { action: "post", channel: GENERAL, text: "Update Zorptastic plans." }, "call-leak-1");
  const confirmRefused = await officer("profession_reminder", { action: "post", channel: GENERAL, text: "Update Zorptastic plans.", confirm: true }, "call-leak-2");

  for (const refused of [previewRefused, confirmRefused]) {
    assert.match(refused.error ?? "", /name or copied text from officer records.*Nothing was posted\.$/u);
    assert.equal((refused.error ?? "").toLowerCase().includes("zorptastic"), false);
  }

  assert.equal(w.jobs("professions-%").length, 0);
  assert.equal(w.sent.length, 0);

  const badChannel = await officer("profession_reminder", { action: "post", channel: "300000000000000077", text: "Update Zorptastic plans.", confirm: true }, "call-bad");

  assert.match(badChannel.error ?? "", /not a text channel where you and the bot can post/u);
  assert.equal((await officer("profession_reminder", { action: "preview", text: "DM for Zorptastic." }, "call-dm")).outcome, "queued");
  assert.equal(w.jobs("professions-preview:%").length, 1);

  assert.equal((await officer("profession_reminder", { action: "post", channel: GENERAL }, "call-default-preview")).text, REMINDER_TEXT);
  assert.equal((await officer("profession_reminder", { action: "post", channel: GENERAL, confirm: true }, "call-default-confirm")).outcome, "queued");

  const allowedText = "Remind Bristlebark about undecided Liferoot plans.";
  const preview = await officer("profession_reminder", { action: "post", channel: GENERAL, text: allowedText }, "call-ok-preview");

  assert.equal(preview.outcome, "preview");
  assert.equal(preview.text, allowedText);
  const queued = await officer("profession_reminder", { action: "post", channel: GENERAL, text: allowedText, confirm: true }, "call-ok-confirm");

  assert.equal(queued.outcome, "queued");
  await officer("profession_reminder", { action: "post", channel: GENERAL, text: allowedText, confirm: true }, "call-ok-confirm");
  const expectedId = `professions-announce:chat:${await callDigest(requestId, { id: "call-ok-confirm" })}`;

  assert.equal(w.jobs("professions-announce:%").length, 2);
  assert.ok(w.jobs("professions-announce:%").some(job => job.id === expectedId));
  assert.equal(w.sent.length, 3);
});

test("a demoted officer whose D1 rank is not synced yet is refused by every officer posting tool", async () => {
  const w = world();
  const demoted = w.caller(DEMOTED);

  for (const [name, args] of [["post_events_launcher", { confirm: true }], ["post_funnel_report", {}], ["profession_reminder", { action: "preview" }], ["profession_reminder", { action: "post", channel: GENERAL, confirm: true }]] as const) {
    assert.match((await demoted(name, args, `call-${name}`)).error ?? "", /Only a current officer or the guild owner can do this\. Nothing was posted\./u, name);
  }

  assert.equal(w.jobs("%").length, 0, "nothing was queued");
});

const HYJAL_RAID = { kind: "raid", title: "Hyjal Summit", date: "2026-12-09", time: "20:00", raidSize: 20 } as const;

const HYJAL = { ...HYJAL_RAID, optional: true, postDate: "2026-12-03", postTime: "12:00" } as const;

const POST_TIME = "2026-12-03T18:00:00.000Z";

test("an officer posts a raid with a post time: it waits, then its signups and raid record open at that time", async () => {
  const w = world();
  const officer = w.caller(OFFICER);
  const made = await officer("create_run", HYJAL);

  assert.equal(made.outcome, "created", made.error);
  assert.equal(made.where, "#official-raids");
  const id = made.run?.eventId ?? assert.fail("no event id");

  assert.equal(made.run?.signupsOpen, false, "no signups before the post time");
  assert.equal(made.run?.postsAt?.posted, false);
  assert.equal(w.stores.get(id)?.read()?.publishAt, POST_TIME, "noon Central Standard Time is 18:00 UTC");
  assert.equal(w.stores.get(id)?.read()?.startsAt, "2026-12-10T02:00:00.000Z");

  const waiting = await officer("guild_runs", { period: "scheduled" });

  assert.deepEqual(waiting.runs?.map(run => run.eventId), [id], "the raid shows in the scheduled list");
  assert.equal(waiting.runs?.[0]?.held, true, "an officer sees it marked as held");
  assert.equal(w.database.prepare("SELECT held_until FROM raids WHERE event_id = ?").get(id)?.["held_until"], POST_TIME, "the raid record exists, held until the post time");

  assert.deepEqual((await w.caller(ALICE)("guild_runs", {})).runs, [], "a member's default list has no held raid");
  assert.deepEqual((await w.caller(ALICE)("guild_runs", { period: "scheduled" })).runs, []);
  assert.match((await w.caller(ALICE)("join_run", { eventId: id, option: "dps" })).error ?? "", /Event not found/u, "a member cannot even find it");
  assert.deepEqual((await officer("guild_runs", {})).runs?.map(run => run.eventId), [id], "an officer sees it in the default list too");
  const inRaid = w.caller(OFFICER, NOW, "request-in-raid", "300000000000000077");
  assert.deepEqual((await inRaid("guild_runs", {})).runs, [], "no held raid in a reply to a member channel");
  assert.match((await inRaid("guild_runs", { period: "scheduled" })).error ?? "", /only in the officers channel or in a DM/u);
  assert.deepEqual((await w.caller(OFFICER, NOW, "request-in-officers", "300000000000000008")("guild_runs", {})).runs?.map(run => run.eventId), [id], "the officers channel shows it");
  assert.match((await officer("join_run", { eventId: id, option: "dps" })).error ?? "", /Signups are closed\./u, "an officer sees it, but nobody signs up before the card is posted");

  const chief = "300000000000000066";

  Object.assign(w.env, { DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: chief });
  assert.deepEqual((await w.caller(OFFICER, NOW, "request-in-chief", chief)("guild_runs", {})).runs?.map(run => run.eventId), [id]);

  w.state.clock = POST_TIME;
  await w.namespace.getByName(id).wake();
  const alice = await w.caller(ALICE, POST_TIME)("join_run", { eventId: id, option: "dps" });

  assert.equal(alice.outcome, "confirmed", alice.error);
  assert.equal(alice.run?.signupsOpen, true);
  assert.equal(alice.run?.postsAt?.posted, true);
  assert.equal(w.database.prepare("SELECT held_until FROM raids WHERE event_id = ?").get(id)?.["held_until"], null, "the posted card ends the hold");
  assert.deepEqual((await w.caller(ALICE, POST_TIME)("guild_runs", {})).runs?.map(run => [run.eventId, run.held]), [[id, false]], "members see the raid once its card is posted");
  assert.equal(Number(w.database.prepare("SELECT COUNT(*) AS n FROM signups WHERE raid_id = (SELECT id FROM raids WHERE event_id = ?)").get(id)?.["n"]), 1);
});

test("postsAt.posted follows the receipt of the first card, not the clock", async () => {
  const w = world();
  const officer = w.caller(OFFICER);
  const made = await officer("create_run", HYJAL);
  const id = made.run?.eventId ?? assert.fail("no event id");
  const held = () => w.database.prepare("SELECT held_until FROM raids WHERE event_id = ?").get(id)?.["held_until"];

  w.state.cards = false;
  w.state.clock = POST_TIME;
  await w.namespace.getByName(id).wake();
  const stuck = (await w.caller(OFFICER, POST_TIME)("guild_runs", { period: "scheduled" })).runs?.find(run => run.eventId === id);

  assert.equal(w.stores.get(id)?.read()?.deliveryStatus, "pending");
  assert.equal(stuck?.postsAt?.posted, false, "an elapsed post time is not a posted card");
  assert.equal(held(), POST_TIME, "the raid record is still held without a card");
  assert.deepEqual((await w.caller(ALICE, POST_TIME)("guild_runs", {})).runs, [], "members still see nothing: the clock does not show a raid");
  assert.match((await w.caller(ALICE, POST_TIME)("join_run", { eventId: id, option: "dps" })).error ?? "", /Event not found/u, "and the post time that has passed opens no signup");
  assert.match((await w.caller(OFFICER, POST_TIME)("join_run", { eventId: id, option: "dps" })).error ?? "", /Signups are closed\./u);

  w.state.cards = true;
  await w.namespace.getByName(id).wake();
  const posted = (await w.caller(OFFICER, POST_TIME)("guild_runs", { period: "upcoming" })).runs?.find(run => run.eventId === id);

  assert.equal(posted?.postsAt?.posted, true, "the receipt of the card says posted");
  assert.equal(held(), null);

  const alice = await w.caller(ALICE, POST_TIME)("join_run", { eventId: id, option: "dps" });

  assert.equal(alice.outcome, "confirmed", alice.error);
  assert.equal((await officer("guild_runs", { period: "scheduled" })).runs?.some(run => run.eventId === id), false);
});

test("a new official raid stays private without confirmation on either side of the deadline", async () => {
  const w = world();
  const officer = w.caller(OFFICER);
  const near = await officer("create_run", { ...HYJAL_RAID, date: "2026-11-09", title: "Karazhan" });
  const far = await officer("create_run", HYJAL_RAID);

  assert.equal(near.run?.signupsOpen, false, "the deadline cannot publish an unconfirmed roster");
  assert.equal(w.stores.get(near.run?.eventId ?? "")?.read()?.cardPosted, false);
  assert.equal(far.run?.signupsOpen, false);
  assert.match((await officer("edit_run", { eventId: far.run?.eventId, version: far.run?.version, postNow: true })).error ?? "", /confirm the roster/u);
  assert.equal(far.run?.postsAt?.posted, false);
  assert.equal(w.stores.get(far.run?.eventId ?? "")?.read()?.publishAt, "2026-12-08T02:00:00.000Z");
});

test("a post time must come with its date, lie in the future and before the start, and only a raid or a guild event takes one", async () => {
  const w = world();
  const officer = w.caller(OFFICER);

  assert.match((await officer("create_run", { ...HYJAL, postDate: "2026-12-10", postTime: "09:00" })).error ?? "", /The post time must be before the start of the event\. Nothing was created\./u);
  assert.match((await officer("create_run", { ...HYJAL, postDate: "2026-12-09", postTime: "20:00" })).error ?? "", /before the start/u, "the start itself is too late");
  assert.match((await officer("create_run", { ...HYJAL, postDate: "2026-11-07", postTime: "12:00" })).error ?? "", /Choose a future post time\. .*Nothing was created\./u);
  assert.match((await officer("create_run", { ...HYJAL_RAID, postTime: "12:00" })).error ?? "", /Give postDate and postTime together/u);
  assert.match((await officer("create_run", { ...HYJAL_RAID, postDate: "2026-12-03" })).error ?? "", /Give postDate and postTime together/u);
  assert.match((await officer("create_run", { ...HYJAL, postTime: "25:99" })).error ?? "", /real post date/u);

  const dungeonDraft = { kind: "dungeon", title: "Deadmines", date: "2026-11-12", time: "19:00", postDate: "2026-11-09", postTime: "12:00" } as const;

  assert.match((await w.caller(ALICE)("create_run", dungeonDraft)).error ?? "", /posted at once, so it has no post time\. Nothing was created\./u);
  assert.match((await w.caller(ALICE)("create_run", { ...dungeonDraft, kind: "battleground", title: "Warsong Gulch" })).error ?? "", /posted at once, so it has no post time/u);
  assert.equal(w.stores.size, 0, "a refused call makes no event");

  const guild = await officer("create_run", { kind: "event", title: "Guild meeting", date: "2026-11-20", time: "19:00", postDate: "2026-11-12", postTime: "09:00" });

  assert.equal(guild.outcome, "created", guild.error);
  assert.equal(guild.run?.signupsOpen, false);
  assert.equal(guild.run?.postsAt?.posted, false);
});

test("an officer sets, changes and posts at once the card of a raid that is not posted yet; a half of the post time keeps the other half", async () => {
  const w = world();
  const officer = w.caller(OFFICER);
  const made = await officer("create_run", HYJAL);
  const id = made.run?.eventId ?? assert.fail("no event id");

  assert.equal(w.stores.get(id)?.read()?.publishAt, POST_TIME, "an optional raid keeps a custom post time");
  const cleared = await officer("edit_run", { eventId: id, version: made.run?.version ?? 0, postNow: true });

  assert.equal(w.stores.get(id)?.read()?.publishAt, null, "post now: no post time is left");

  assert.match((await officer("edit_run", { eventId: id, version: cleared.run?.version ?? 0, postDate: "2026-12-03" })).error ?? "", /no post time yet\. Give the post date and the post time together/u, "a half has nothing to keep when no post time is saved");
  const set = await officer("edit_run", { eventId: id, version: cleared.run?.version ?? 0, postDate: "2026-12-03", postTime: "12:00" });

  assert.equal(set.outcome, "edited", set.error);
  assert.equal(w.stores.get(id)?.read()?.publishAt, POST_TIME);

  const time = await officer("edit_run", { eventId: id, version: set.run?.version ?? 0, postTime: "09:30" });

  assert.equal(time.outcome, "edited", time.error);
  assert.equal(w.stores.get(id)?.read()?.publishAt, "2026-12-03T15:30:00.000Z", "only the time changed: the date stays");
  const date = await officer("edit_run", { eventId: id, version: time.run?.version ?? 0, postDate: "2026-12-04" });

  assert.equal(date.outcome, "edited", date.error);
  assert.equal(w.stores.get(id)?.read()?.publishAt, "2026-12-04T15:30:00.000Z", "only the date changed: the time stays");
  assert.match((await officer("edit_run", { eventId: id, version: date.run?.version ?? 0, postDate: "2026-12-12", postTime: "12:00" })).error ?? "", /before the start/u);
  assert.match((await officer("edit_run", { eventId: id, version: date.run?.version ?? 0, postNow: true, postTime: "12:00" })).error ?? "", /postNow, or a post date and time, not both/u);
  assert.match((await w.caller(ALICE)("edit_run", { eventId: id, version: date.run?.version ?? 0, postNow: true })).error ?? "", /officer/u, "a member cannot change it");

  const held = await officer("create_run", { ...HYJAL, title: "Hyjal Summit B" });

  assert.equal(held.run?.postsAt?.posted, false);
  assert.equal((await officer("reschedule_run", { eventId: held.run?.eventId ?? "", version: held.run?.version ?? 0, date: "2026-12-02", time: "20:00", timeZone: "America/Chicago" })).error, "The new start must be after the post time. Change the post time first or post the card now. Nothing was changed.");

  const now = await officer("edit_run", { eventId: id, version: date.run?.version ?? 0, postNow: true });

  assert.equal(now.outcome, "edited", now.error);
  assert.equal(w.stores.get(id)?.read()?.publishAt, null, "the card posts at once");

  await w.seed(DUNGEON_ID, dungeon);
  assert.match((await officer("edit_run", { eventId: DUNGEON_ID, version: 1, postDate: "2026-11-10", postTime: "12:00" })).error ?? "", /Only a raid or a guild event can have a post time/u);
});

test("a weekly raid with a post time holds the first week only", async () => {
  const w = world();
  const made = await w.caller(OFFICER)("create_run", { ...HYJAL, repeatWeekly: true });

  assert.equal(made.outcome, "created", made.error);
  const saved = w.stores.get(made.run?.eventId ?? "")?.read();

  assert.equal(saved?.publishAt, POST_TIME);
  const series = Schema.decodeUnknownSync(Schema.Struct({ input_json: Schema.String }))(w.database.prepare("SELECT input_json FROM event_series").get());
  const first = weeklyOccurrence(decodeEventInput(JSON.parse(series.input_json)), 0);
  const second = weeklyOccurrence(decodeEventInput(JSON.parse(series.input_json)), 1);

  assert.equal(first.publishAt, POST_TIME);
  assert.equal(second.publishAt, null, "a later optional week has no custom post time");
  assert.equal(second.startsAt, "2026-12-17T02:00:00.000Z");
});

test("a bot that cannot send messages in the raid channel does not block a change or a cancellation of a raid whose card is not posted", async () => {
  const w = world();
  const officer = w.caller(OFFICER);
  const made = await officer("create_run", HYJAL);
  const id = made.run?.eventId ?? assert.fail("no event id");

  assert.equal(made.run?.postsAt?.posted, false);
  w.state.botSend = false;

  const edited = await officer("edit_run", { eventId: id, version: made.run?.version ?? 0, title: "Hyjal Summit (new name)" });

  assert.equal(edited.outcome, "edited", edited.error);
  const cancelled = await w.caller(OFFICER, NOW, "held-cancel", w.env.DISCORD_OFFICERS_CHANNEL_ID)("cancel_run", { eventId: id, version: edited.run?.version ?? 0, reason: "moving week" });

  assert.equal(cancelled.outcome, "cancelled", cancelled.error);
  assert.equal(cancelled.noticeQueued, false);
  assert.equal(w.jobs("raid-command:raid-cancel:%").length, 0);

  w.state.botSend = true;
  const posted = await officer("create_run", { ...HYJAL_RAID, optional: true, date: "2026-11-09", title: "Karazhan" });
  const postedId = posted.run?.eventId ?? assert.fail("no event id");

  assert.equal((await w.stores.get(postedId)?.read())?.cardPosted, true);
  w.state.botSend = false;
  assert.match((await officer("edit_run", { eventId: postedId, version: posted.run?.version ?? 0, title: "Karazhan 2" })).error ?? "", /cannot manage this event channel/u);
});

test("join_run delayed replay derives saved outcome from receipt while keeping the current run, after withdraw or re-join or promotion", async () => {
  const w = world();
  await w.seed(DUNGEON_ID, dungeon);
  const alice = w.caller(ALICE, NOW, "req-replay");
  const bob = w.caller(BOB, NOW, "req-bob");

  const joined = await alice("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "call-a");

  assert.equal(joined.outcome, "confirmed");
  assert.deepEqual(joined.signup, { role: "Healer", status: "confirmed" });

  const withdrew = await alice("join_run", { eventId: DUNGEON_ID, withdraw: true }, "call-b");

  assert.equal(withdrew.outcome, "withdrawn");
  assert.equal(withdrew.signup, null);
  assert.equal(withdrew.run?.yourSignup, null);

  const retryA = await alice("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "call-a");

  assert.deepEqual(Object.keys(retryA).sort(), ["message", "outcome", "run", "signup"]);
  assert.equal(retryA.outcome, "confirmed");
  assert.deepEqual(retryA.signup, { role: "Healer", status: "confirmed" });
  assert.equal(retryA.message, "Saved. The caller is in the group as Healer.");
  assert.equal(retryA.run?.version, withdrew.run?.version);
  assert.equal(retryA.run?.yourSignup, null);
  assert.equal(retryA.run?.confirmed, 0);
  assert.equal(w.receiptRows(DUNGEON_ID).length, 2);

  await bob("join_run", { eventId: DUNGEON_ID, option: "Tank" }, "bob-tank");
  const waited = await alice("join_run", { eventId: DUNGEON_ID, option: "Tank" }, "call-c");

  assert.equal(waited.outcome, "waiting");
  await bob("join_run", { eventId: DUNGEON_ID, withdraw: true }, "bob-out");

  const retryC = await alice("join_run", { eventId: DUNGEON_ID, option: "Tank" }, "call-c");

  assert.equal(retryC.outcome, "waiting");
  assert.deepEqual(retryC.signup, { role: "Tank", status: "waiting" });
  assert.deepEqual(retryC.run?.yourSignup, { role: "Tank", status: "confirmed" });

  const retryB = await alice("join_run", { eventId: DUNGEON_ID, withdraw: true }, "call-b");

  assert.equal(retryB.outcome, "withdrawn");
  assert.equal(retryB.signup, null);
  assert.deepEqual(retryB.run?.yourSignup, { role: "Tank", status: "confirmed" });
});

test("join_run retries keep the latest seat when a member switches between event and raid IDs", async () => {
  const w = world();
  const eventId = "4444444444444444";
  await w.seed(eventId, { ...base, kind: "raid", optional: true, title: "Karazhan", channelId: RAID, capacity: 10, options: roleOptions({ tank: 2, healer: 3, dps: 5 }), reminderMinutes: [30], endsAt: "2026-11-11T04:00:00.000Z" }, OFFICER);
  w.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (11, ?, 'Blade', 'Runner', 'Rogue', 'Combat', 'melee', 1)").run(ALICE);

  const alice = w.caller(ALICE);
  const byRole = () => alice("join_run", { eventId, option: "DPS" }, "role");
  assert.equal((await byRole()).outcome, "confirmed");
  const raid = Schema.decodeUnknownSync(Schema.Finite)(w.database.prepare("SELECT id FROM raids WHERE event_id = ?").get(eventId)?.["id"]);
  const withdraw = () => alice("join_run", { raid, state: "out" }, "away");

  assert.equal((await withdraw()).outcome, "withdrawn");
  assert.equal((await byRole()).run?.yourSignup, null);
  assert.equal(w.stores.get(eventId)?.read()?.attendees.length, 0);

  assert.equal((await alice("join_run", { raid, state: "in", characterId: 11 }, "character")).outcome, "signed");
  await withdraw();
  assert.equal(w.stores.get(eventId)?.read()?.attendees.length, 1);
  assert.equal(w.database.prepare("SELECT character_id FROM signups WHERE raid_id = ? AND member_id = ? AND state = 'in'").get(raid, ALICE)?.["character_id"], 11);
  assert.equal(w.receiptRows(eventId).length, 3);
});

test("join_run delayed withdrawal replay on an official raid does not overwrite D1 signup or withdrawal evidence", async () => {
  const w = world();
  const raidEventId = "4444444444444444";
  await w.seed(raidEventId, { ...base, kind: "raid", optional: true, title: "Karazhan", channelId: RAID, capacity: 10, options: roleOptions({ tank: 2, healer: 3, dps: 5 }), reminderMinutes: [30], endsAt: "2026-11-11T04:00:00.000Z" }, OFFICER);

  const alice = w.caller(ALICE, NOW, "req-raid-replay");
  const joined = await alice("join_run", { eventId: raidEventId, option: "DPS" }, "raid-join-1");

  assert.equal(joined.outcome, "confirmed");
  const left = await alice("join_run", { eventId: raidEventId, withdraw: true }, "raid-leave-1");

  assert.equal(left.outcome, "withdrawn");
  w.database.prepare("DELETE FROM raid_withdrawals").run();

  const rejoined = await alice("join_run", { eventId: raidEventId, option: "DPS" }, "raid-join-2");

  assert.equal(rejoined.outcome, "confirmed");

  const replayedLeave = await w.caller(ALICE, "2026-11-08T18:05:00.000Z", "req-raid-replay")("join_run", { eventId: raidEventId, withdraw: true }, "raid-leave-1");

  assert.equal(replayedLeave.outcome, "withdrawn");
  assert.equal(replayedLeave.signup, null);
  assert.deepEqual(replayedLeave.run?.yourSignup, { role: "DPS", status: "confirmed" });
  assert.equal(w.database.prepare("SELECT state FROM signups WHERE member_id = ?").get(ALICE)?.["state"], "in");
  assert.equal(w.database.prepare("SELECT COUNT(*) AS n FROM raid_withdrawals WHERE member_id = ?").get(ALICE)?.["n"], 0);
});

test("join_run detects key conflicts, isolates distinct calls and requests, bounds long ids, and allows concurrent calls", async () => {
  const w = world();
  await w.seed(DUNGEON_ID, dungeon);
  const req1 = w.caller(ALICE, NOW, "req-1");
  const req2 = w.caller(ALICE, NOW, "req-2");

  const first = await req1("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "call-1");

  assert.equal(first.outcome, "confirmed");
  const versionAfterFirst = first.run?.version;

  const wrongRole = await req1("join_run", { eventId: DUNGEON_ID, option: "Tank" }, "call-1");

  assert.equal(wrongRole.error, "This command id was used for another command. Nothing was changed.");

  const wrongKind = await req1("join_run", { eventId: DUNGEON_ID, withdraw: true }, "call-1");

  assert.equal(wrongKind.error, "This command id was used for another command. Nothing was changed.");
  assert.equal(w.stores.get(DUNGEON_ID)?.read()?.version, versionAfterFirst);
  assert.equal(w.receiptRows(DUNGEON_ID).length, 1);

  const sameChoiceNewCall = await req1("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "call-2");

  assert.equal(sameChoiceNewCall.outcome, "unchanged");
  assert.equal(w.receiptRows(DUNGEON_ID).length, 2);

  const differentRequestSameCall = await req2("join_run", { eventId: DUNGEON_ID, option: "Tank" }, "call-1");

  assert.equal(differentRequestSameCall.outcome, "confirmed");
  assert.deepEqual(differentRequestSameCall.signup, { role: "Tank", status: "confirmed" });
  assert.equal(w.receiptRows(DUNGEON_ID).length, 3);

  const longPrefix = "k".repeat(260);
  const longReq = w.caller(ALICE, NOW, `${longPrefix}-req`);
  const longOne = await longReq("join_run", { eventId: DUNGEON_ID, option: "DPS" }, `${longPrefix}-a`);
  const longRetry = await longReq("join_run", { eventId: DUNGEON_ID, option: "DPS" }, `${longPrefix}-a`);
  const longTwo = await longReq("join_run", { eventId: DUNGEON_ID, option: "DPS" }, `${longPrefix}-b`);

  assert.equal(longOne.outcome, "confirmed");
  assert.equal(longRetry.outcome, "confirmed");
  assert.equal(longTwo.outcome, "unchanged");

  const receipts = w.receiptRows(DUNGEON_ID);

  assert.equal(receipts.length, 5);
  assert.ok(receipts.every(row => row.operation_id.startsWith("chat:") && row.operation_id.length <= 160));
  assert.notEqual(receipts[3]?.operation_id, receipts[4]?.operation_id);

  const tool = (effectTools(w.env, eventTools(w.env, withDiscordGlobalLimit(w.transport, createDiscordGlobalLimit()), { requester: ALICE, now: NOW, requestId: "req-concurrent" })))
    .find(item => item.definition.function.name === "join_run") ?? assert.fail("missing join_run");

  let releaseFirst: (() => void) | undefined;
  let seen = 0;

  w.state.onBeforeSignup = async () => {
    seen += 1;

    if (seen === 1) {
      await new Promise<void>(resolve => {
        releaseFirst = resolve;
      });
    } else {
      releaseFirst?.();
    }
  };

  const [concurrentA, concurrentB] = await Promise.all([
    runPure(tool.run(JSON.stringify({ eventId: DUNGEON_ID, option: "Healer" }), { id: "conc-a" })),
    runPure(tool.run(JSON.stringify({ eventId: DUNGEON_ID, option: "Tank" }), { id: "conc-b" })),
  ]);

  w.state.onBeforeSignup = undefined;
  assert.equal(JSON.parse(concurrentA).error, undefined);
  assert.equal(JSON.parse(concurrentB).error, undefined);
  assert.equal(w.receiptRows(DUNGEON_ID).length, 7);

  const omittedA = JSON.parse(await runPure(tool.run(JSON.stringify({ eventId: DUNGEON_ID, withdraw: true }))));
  const omittedB = JSON.parse(await runPure(tool.run(JSON.stringify({ eventId: DUNGEON_ID, withdraw: true }))));

  assert.equal(omittedA.outcome, "withdrawn");
  assert.equal(omittedB.outcome, "unchanged");
});

test("join_run separates unavailable evidence from unknown commit and checks current rights on replay", async () => {
  const w = world();
  await w.seed(DUNGEON_ID, dungeon);
  await w.seed("1111111111111111", { ...generalEvent, title: "Tank night", options: [{ id: "tanks", label: "Tanks", capacity: null, requiredRoleIds: [TANK_ROLE] }] }, OFFICER);
  const alice = w.caller(ALICE, NOW, "req-rights");

  w.state.membershipStatus = 503;
  const memDown = await alice("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "call-mem");

  assert.equal(memDown.error, "Guild membership could not be checked. Try again. Nothing was changed.");
  assert.equal(w.state.signupCalls, 0);
  assert.equal(w.receiptRows(DUNGEON_ID).length, 0);
  w.state.membershipStatus = null;

  w.state.failChannels = true;
  const chanDown = await alice("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "call-chan");

  assert.equal(chanDown.error, "Event access could not be checked. Try again. Nothing was changed.");
  assert.equal(w.state.signupCalls, 0);
  assert.equal(w.receiptRows(DUNGEON_ID).length, 0);
  w.state.failChannels = false;

  const lostReply = new Error("owner connection dropped");
  let dropOnce = true;

  w.state.onAfterSignup = () => {
    if (dropOnce) {
      dropOnce = false;

      throw lostReply;
    }
  };

  await assert.rejects(alice("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "call-lost"), error => error === lostReply);
  assert.equal(w.receiptRows(DUNGEON_ID).length, 1);

  const recovered = await alice("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "call-lost");

  assert.equal(recovered.outcome, "confirmed");
  assert.deepEqual(recovered.signup, { role: "Healer", status: "confirmed" });
  assert.equal(w.receiptRows(DUNGEON_ID).length, 1);

  const leaseError = new LeaseLost("run closed");

  w.state.onRead = () => {
    throw leaseError;
  };

  await assert.rejects(alice("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "call-lost"), error => error === leaseError);
  w.state.onRead = undefined;

  w.state.revoked.add(ALICE);
  const revoked = await alice("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "call-lost");

  assert.equal(revoked.error, "This app is for current Tiger Team members. Nothing was changed.");
  assert.equal(revoked.run, undefined);
  w.state.revoked.delete(ALICE);

  w.state.hiddenFromLfg.add(ALICE);
  const hidden = await alice("join_run", { eventId: DUNGEON_ID, option: "Healer" }, "call-lost");

  assert.equal(hidden.error, "Event not found. Nothing was changed.");
  assert.equal(hidden.run, undefined);
  w.state.hiddenFromLfg.delete(ALICE);

  const roleJoin = await alice("join_run", { eventId: "1111111111111111" }, "call-role-1");

  assert.equal(roleJoin.outcome, "confirmed");
  await alice("join_run", { eventId: "1111111111111111", withdraw: true }, "call-role-2");
  w.state.droppedTankRole.add(ALICE);

  const roleDenied = await alice("join_run", { eventId: "1111111111111111" }, "call-role-3");

  assert.match(roleDenied.error ?? "", /Your Discord roles do not permit this signup option\. Nothing was changed\./u);

  const roleReplay = await alice("join_run", { eventId: "1111111111111111" }, "call-role-1");

  assert.equal(roleReplay.outcome, "confirmed");
  assert.equal(roleReplay.run?.yourSignup, null);
});

test("join_run honors saved decisions after an option label rename or added second option without writing on misses", async () => {
  const w = world();
  const meetingId = "5555555555555555";

  const meetingInput = decodeEventInput({
    ...generalEvent,
    title: "Guild meeting",
    options: [
      { id: "yes", label: "Going", capacity: null },
      { id: "maybe", label: "Maybe", capacity: null },
    ],
  });

  await w.seed(meetingId, meetingInput, OFFICER);
  const alice = w.caller(ALICE, NOW, "req-rename");
  const joined = await alice("join_run", { eventId: meetingId, option: "Going" }, "rename-1");

  assert.equal(joined.outcome, "confirmed");
  assert.deepEqual(joined.signup, { role: "Going", status: "confirmed" });

  const renamed = await w.namespace.getByName(meetingId).edit(decodeEventInput({
    ...meetingInput,
    options: [
      { id: "yes", label: "Attending", capacity: null },
      { id: "maybe", label: "Maybe", capacity: null },
    ],
  }), joined.run?.version ?? 0, NOW);

  assert.ok("event" in renamed);

  const replayed = await alice("join_run", { eventId: meetingId, option: "Going" }, "rename-1");

  assert.equal(replayed.outcome, "confirmed");
  assert.deepEqual(replayed.signup, { role: "Going", status: "confirmed" });
  assert.deepEqual(replayed.run?.yourSignup, { role: "Attending", status: "confirmed" });
  assert.equal(w.receiptRows(meetingId).length, 1);

  const withdrew = await alice("join_run", { eventId: meetingId, withdraw: true }, "rename-2");

  assert.equal(withdrew.outcome, "withdrawn");

  const lateReplay = await alice("join_run", { eventId: meetingId, option: "Going" }, "rename-1");

  assert.equal(lateReplay.outcome, "confirmed");
  assert.deepEqual(lateReplay.signup, { role: "Going", status: "confirmed" });
  assert.equal(lateReplay.run?.yourSignup, null);
  assert.equal(w.stores.get(meetingId)?.read()?.attendees.length, 0);
  assert.equal(w.receiptRows(meetingId).length, 2);

  const miss = await alice("join_run", { eventId: meetingId, option: "Going" }, "rename-3");

  assert.equal(miss.error, "Choose one of these options: Attending, Maybe. Nothing was changed.");
  assert.equal(w.receiptRows(meetingId).length, 2);

  const conflict = await alice("join_run", { eventId: meetingId, option: "Unknown" }, "rename-1");

  assert.equal(conflict.error, "This command id was used for another command. Nothing was changed.");
  assert.equal(w.receiptRows(meetingId).length, 2);

  w.state.revoked.add(ALICE);
  assert.equal((await alice("join_run", { eventId: meetingId, option: "Going" }, "rename-1")).error, "This app is for current Tiger Team members. Nothing was changed.");
  w.state.revoked.delete(ALICE);

  w.state.hiddenFromLfg.add(ALICE);
  assert.equal((await alice("join_run", { eventId: meetingId, option: "Going" }, "rename-1")).error, "Event not found. Nothing was changed.");
  w.state.hiddenFromLfg.delete(ALICE);

  w.state.onBeforeSignup = () => {
    throw new Error("replay lookup timeout");
  };

  assert.equal((await alice("join_run", { eventId: meetingId, option: "Going" }, "rename-1")).error, "The event could not be read. Try again. Nothing was changed.");
  w.state.onBeforeSignup = undefined;

  const soleId = "6666666666666666";

  const soleInput = decodeEventInput({
    ...generalEvent,
    title: "Town hall",
    options: [{ id: "sole", label: "Attend", capacity: null }],
  });

  await w.seed(soleId, soleInput, OFFICER);
  const soleJoin = await alice("join_run", { eventId: soleId }, "sole-1");

  assert.equal(soleJoin.outcome, "confirmed");

  const expanded = await w.namespace.getByName(soleId).edit(decodeEventInput({
    ...soleInput,
    options: [
      { id: "sole", label: "Attend", capacity: null },
      { id: "alt", label: "Maybe", capacity: null },
    ],
  }), soleJoin.run?.version ?? 0, NOW);

  assert.ok("event" in expanded);
  assert.equal((await alice("join_run", { eventId: soleId }, "sole-1")).outcome, "confirmed");
  assert.equal((await alice("join_run", { eventId: soleId }, "sole-2")).error, "Choose one of these options: Attend, Maybe. Nothing was changed.");
  assert.equal(w.receiptRows(soleId).length, 1);

  const gatedId = "7777777777777777";

  const gatedInput = decodeEventInput({
    ...generalEvent,
    title: "Shield night",
    options: [{ id: "tanks", label: "Shields", capacity: null, requiredRoleIds: [TANK_ROLE] }],
  });

  await w.seed(gatedId, gatedInput, OFFICER);
  const bob = w.caller(BOB, NOW, "req-rename-bob");
  const denied = await bob("join_run", { eventId: gatedId, option: "Shields" }, "ref-1");

  assert.match(denied.error ?? "", /Your Discord roles do not permit this signup option\./u);

  const gatedRenamed = await w.namespace.getByName(gatedId).edit(decodeEventInput({
    ...gatedInput,
    options: [{ id: "tanks", label: "Vanguard", capacity: null, requiredRoleIds: [TANK_ROLE] }],
  }), 1, NOW);

  assert.ok("event" in gatedRenamed);
  assert.match((await bob("join_run", { eventId: gatedId, option: "Shields" }, "ref-1")).error ?? "", /Your Discord roles do not permit this signup option\./u);
});

test("cancel_run requires a reason for official raids on both paths, saves it, and queues one #raid notice", async () => {
  const w = world();

  Object.assign(w.env, { DISCORD_RAID_CHANNEL_ID: RAID_CHAT });
  const officer = w.caller(OFFICER);
  const made = await officer("create_run", { ...HYJAL_RAID, optional: true, date: "2026-11-12", title: "Karazhan" });

  assert.equal(made.outcome, "created", made.error);
  const eventId = made.run?.eventId ?? assert.fail("no event id");
  const version = made.run?.version ?? 0;

  assert.equal(w.stores.get(eventId)?.read()?.cardPosted, true);

  const raidRow = () => Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite, status: Schema.String, cancel_reason: Schema.NullOr(Schema.String), cancelled_by: Schema.NullOr(Schema.String) }))(w.database.prepare("SELECT id, status, cancel_reason, cancelled_by FROM raids WHERE event_id = ?").get(eventId));

  const raidId = raidRow().id;

  const missingReason = await officer("cancel_run", { eventId, version });

  assert.equal(missingReason.error, "Give a reason to cancel an official raid. Nothing was changed.");
  assert.equal(w.stores.get(eventId)?.read()?.status, "published");
  assert.equal(raidRow().status, "planned");
  assert.equal(w.jobs("raid-command:raid-cancel:%").length, 0);

  const cancelled = await officer("cancel_run", { eventId, version, reason: "  our tank is out  " });

  assert.equal(cancelled.outcome, "cancelled", cancelled.error);
  assert.equal(cancelled.run?.status, "cancelled");
  assert.equal(cancelled.noticeQueued, true);
  assert.equal(cancelled.message, "The raid is cancelled and the notice is queued for #raid.");
  assert.deepEqual(cancelled.raid, { id: raidId, label: "Karazhan · Thursday, November 12" });
  assert.deepEqual(raidRow(), { id: raidId, status: "cancelled", cancel_reason: "our tank is out", cancelled_by: OFFICER });

  const queued = w.jobs(`raid-command:raid-cancel:${raidId}`);

  assert.equal(queued.length, 1);
  assert.deepEqual(JSON.parse(queued[0]?.payload ?? "{}"), {
    channel_id: RAID_CHAT,
    message: {
      embeds: [{ title: "Raid cancelled · Karazhan · Thursday, November 12", description: "Reason: our tank is out" }],
      allowed_mentions: { parse: [] },
    },
  });

  const retryEvent = await officer("cancel_run", { eventId, version, reason: "different reason" });

  assert.equal(retryEvent.outcome, "unchanged", retryEvent.error);
  assert.equal(retryEvent.run?.version, cancelled.run?.version);
  assert.equal(retryEvent.message, "That raid is cancelled already. Nothing was changed.");

  const retryRaid = await officer("cancel_run", { raid: raidId, reason: "third reason" });

  assert.equal(retryRaid.outcome, "unchanged", retryRaid.error);
  assert.equal(retryRaid.message, "That raid is cancelled already. Nothing was changed.");
  assert.equal(raidRow().cancel_reason, "our tank is out");
  assert.equal(w.jobs(`raid-command:raid-cancel:${raidId}`).length, 1);

  const second = await officer("create_run", { ...HYJAL_RAID, optional: true, date: "2026-11-19", title: "Zul'Aman" });
  const secondEventId = second.run?.eventId ?? assert.fail("no second event id");
  const secondRaidId = Schema.decodeUnknownSync(Schema.Finite)(w.database.prepare("SELECT id FROM raids WHERE event_id = ?").get(secondEventId)?.["id"]);
  const cancelledByRaid = await officer("cancel_run", { raid: secondRaidId, reason: "healer sick" });

  assert.equal(cancelledByRaid.outcome, "cancelled", cancelledByRaid.error);
  assert.equal(cancelledByRaid.noticeQueued, true);
  assert.equal(w.stores.get(secondEventId)?.read()?.status, "cancelled");
  assert.equal(w.database.prepare("SELECT cancel_reason FROM raids WHERE id = ?").get(secondRaidId)?.["cancel_reason"], "healer sick");
  assert.equal(w.jobs(`raid-command:raid-cancel:${secondRaidId}`).length, 1);

  const crossRetry = await officer("cancel_run", { eventId: secondEventId, version: second.run?.version ?? 0, reason: "late reason" });

  assert.equal(crossRetry.outcome, "unchanged", crossRetry.error);
  assert.equal(w.database.prepare("SELECT cancel_reason FROM raids WHERE id = ?").get(secondRaidId)?.["cancel_reason"], "healer sick");
  assert.equal(w.jobs(`raid-command:raid-cancel:${secondRaidId}`).length, 1);
});

test("cancel_run never announces an interrupted cancellation once the raid starts", async () => {
  const w = world();
  Object.assign(w.env, { DISCORD_RAID_CHANNEL_ID: "300000000000000010" });
  const made = await w.caller(OFFICER)("create_run", { ...HYJAL_RAID, optional: true, date: "2026-11-12", title: "Karazhan" });
  const eventId = made.run?.eventId ?? assert.fail("no event id");
  const version = made.run?.version ?? 0;
  const start = w.stores.get(eventId)?.read()?.startsAt ?? assert.fail("no start");
  const raid = Schema.decodeUnknownSync(Schema.Finite)(w.database.prepare("SELECT id FROM raids WHERE event_id = ?").get(eventId)?.["id"]);

  assert.ok("event" in await w.namespace.getByName(eventId).transition("cancelled", NOW, version));

  for (const args of [{ eventId, version }, { raid }]) {
    const retry = await w.caller(OFFICER, start)("cancel_run", { ...args, reason: "late retry" });
    assert.equal(retry.outcome, "unchanged", retry.error);
    assert.equal(w.jobs("raid-command:raid-cancel:%").length, 0);
    assert.equal(w.database.prepare("SELECT cancelled_by FROM raids WHERE id = ?").get(raid)?.["cancelled_by"], null);
  }
});

test("cancel_run preserves an officer reason that matches the events app text", async () => {
  const w = world();
  const officer = w.caller(OFFICER);
  const made = await officer("create_run", { ...HYJAL_RAID, optional: true, date: "2026-11-12", title: "Karazhan" });
  const eventId = made.run?.eventId ?? assert.fail("no event id");
  const version = made.run?.version ?? 0;
  const reason = "Cancelled in the events app.";
  const row = () => w.database.prepare("SELECT id, cancel_reason, cancelled_by FROM raids WHERE event_id = ?").get(eventId);
  const raid = Schema.decodeUnknownSync(Schema.Finite)(row()?.["id"]);

  assert.equal((await officer("cancel_run", { eventId, version, reason })).outcome, "cancelled");
  assert.equal(row()?.["cancelled_by"], OFFICER);
  assert.equal((await officer("cancel_run", { raid, reason: "replacement" })).outcome, "unchanged");
  assert.equal((await officer("cancel_run", { eventId, version, reason: "replacement" })).outcome, "unchanged");
  assert.equal(row()?.["cancel_reason"], reason);
  assert.equal(row()?.["cancelled_by"], OFFICER);
});

test("cancel_run recovers an interrupted official-raid cancel, enforces exact version, access, start time, held privacy, and member raid groups", async () => {
  const w = world();

  Object.assign(w.env, { DISCORD_RAID_CHANNEL_ID: RAID_CHAT });
  const officer = w.caller(OFFICER);
  const member = w.caller(ALICE);
  const demoted = w.caller(DEMOTED);

  const made = await officer("create_run", { ...HYJAL_RAID, optional: true, date: "2026-11-12", title: "Kara A" });
  const eventId = made.run?.eventId ?? assert.fail("no event id");
  const raidId = Schema.decodeUnknownSync(Schema.Finite)(w.database.prepare("SELECT id FROM raids WHERE event_id = ?").get(eventId)?.["id"]);
  const version = made.run?.version ?? 0;

  assert.match((await member("cancel_run", { eventId, version })).error ?? "", /Only a current officer can manage raid events/u);
  assert.match((await member("cancel_run", { raid: raidId, reason: "x" })).error ?? "", /Only current officers and the GM/u);
  assert.match((await demoted("cancel_run", { eventId, version, reason: "x" })).error ?? "", /Only a current officer can manage raid events/u);
  assert.match((await demoted("cancel_run", { raid: raidId, reason: "x" })).error ?? "", /Only current officers and the GM/u);

  w.state.membershipStatus = 503;
  assert.equal((await officer("cancel_run", { raid: raidId, reason: "x" })).error, "Guild membership could not be checked. Try again. Nothing was changed.");
  w.state.membershipStatus = null;

  assert.match((await officer("cancel_run", { eventId, version: version + 1, reason: "x" })).error ?? "", /changed after your read/u);
  const startedAt = w.stores.get(eventId)?.read()?.startsAt ?? assert.fail("no startsAt");

  assert.match((await w.caller(OFFICER, startedAt)("cancel_run", { eventId, version, reason: "late" })).error ?? "", /already started/u);
  assert.match((await w.caller(OFFICER, startedAt)("cancel_run", { raid: raidId, reason: "late" })).error ?? "", /already started/u);
  assert.equal(w.stores.get(eventId)?.read()?.status, "published");
  assert.equal(w.jobs(`raid-command:raid-cancel:${raidId}`).length, 0);

  const preCancelled = await w.namespace.getByName(eventId).transition("cancelled", NOW, version);

  assert.ok("event" in preCancelled);
  assert.equal(w.database.prepare("SELECT cancel_reason FROM raids WHERE id = ?").get(raidId)?.["cancel_reason"], "Cancelled in the events app.");
  assert.match((await demoted("cancel_run", { raid: raidId, reason: "spoof" })).error ?? "", /Only current officers and the GM/u);
  const recovered = await officer("cancel_run", { eventId, version, reason: "server maintenance" });

  assert.equal(recovered.outcome, "cancelled", recovered.error);
  assert.equal(recovered.noticeQueued, true);
  assert.equal(w.database.prepare("SELECT cancel_reason FROM raids WHERE id = ?").get(raidId)?.["cancel_reason"], "server maintenance");
  assert.equal(w.jobs(`raid-command:raid-cancel:${raidId}`).length, 1);

  const heldMade = await officer("create_run", HYJAL);
  const heldEventId = heldMade.run?.eventId ?? assert.fail("no held event id");
  const heldRaidId = Schema.decodeUnknownSync(Schema.Finite)(w.database.prepare("SELECT id FROM raids WHERE event_id = ?").get(heldEventId)?.["id"]);

  assert.match((await w.caller(OFFICER, NOW, "req-pub", GENERAL)("cancel_run", { raid: heldRaidId, reason: "quiet" })).error ?? "", /No raid matches that/u);
  const heldArgs = { eventId: heldEventId, version: heldMade.run?.version ?? 0, reason: "quiet" };
  const before = w.stores.get(heldEventId)?.read();

  const ownDm = "300000000000000041";
  const otherDm = "300000000000000042";
  w.database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?), (?, ?, ?)").run(ownDm, OFFICER, NOW, otherDm, ALICE, NOW);

  for (const channel of [GENERAL, otherDm, undefined]) {
    const denied = await w.caller(OFFICER, NOW, "held-event", channel)("cancel_run", heldArgs);

    assert.deepEqual(denied, { error: "Event not found. Nothing was changed." });
    assert.deepEqual(w.stores.get(heldEventId)?.read(), before);
    assert.equal(w.database.prepare("SELECT status FROM raids WHERE id = ?").get(heldRaidId)?.["status"], "planned");
  }

  const heldCancelled = await w.caller(OFFICER, NOW, "req-off", OFFICERS_CHAT)("cancel_run", { raid: heldRaidId, reason: "quiet" });

  assert.equal(heldCancelled.outcome, "cancelled", heldCancelled.error);
  assert.equal(heldCancelled.noticeQueued, false);
  assert.match(heldCancelled.message ?? "", /^Cancelled held raid .*\. Nothing was posted in #raid\.$/u);
  const publicRetry = await w.caller(OFFICER, NOW, "held-retry", GENERAL)("cancel_run", heldArgs);

  assert.deepEqual(publicRetry, { error: "Event not found. Nothing was changed." });
  const privateRetry = await w.caller(OFFICER, NOW, "held-dm", ownDm)("cancel_run", heldArgs);

  assert.equal(privateRetry.outcome, "unchanged", privateRetry.error);
  assert.equal(w.jobs(`raid-command:raid-cancel:${heldRaidId}`).length, 0);

  const group = await member("create_run", { kind: "raid", title: "Alt Kara", date: "2026-11-14", time: "19:00", raidSize: 10 });

  assert.equal(group.outcome, "created", group.error);
  const groupId = group.run?.eventId ?? assert.fail("no group id");
  const groupVersion = group.run?.version ?? 0;

  assert.match((await w.caller(BOB)("cancel_run", { eventId: groupId, version: groupVersion })).error ?? "", /Only the run organizer/u);
  const groupCancelled = await member("cancel_run", { eventId: groupId, version: groupVersion });

  assert.deepEqual(Object.keys(groupCancelled).sort(), ["outcome", "run"]);
  assert.equal(groupCancelled.outcome, "cancelled");
  assert.equal(w.jobs("raid-command:raid-cancel:%").length, 1);

  await w.seed(DUNGEON_ID, dungeon);
  const dungeonCancelled = await member("cancel_run", { eventId: DUNGEON_ID, version: 1, reason: "bedtime" });

  assert.deepEqual(Object.keys(dungeonCancelled).sort(), ["outcome", "run"]);
  assert.equal(dungeonCancelled.outcome, "cancelled");
  assert.equal(w.jobs("raid-command:raid-cancel:%").length, 1);
});

test("cancel_run recovers a missing notice job with the original stored reason across both ID forms without announcing held or historic raids", async () => {
  const w = world();

  Object.assign(w.env, { DISCORD_RAID_CHANNEL_ID: RAID_CHAT });
  const officer = w.caller(OFFICER);

  const raidIdOf = (eventId: string) => Schema.decodeUnknownSync(Schema.Finite)(w.database.prepare("SELECT id FROM raids WHERE event_id = ?").get(eventId)?.["id"]);
  const reasonOf = (raidId: number) => Schema.decodeUnknownSync(Schema.NullOr(Schema.String))(w.database.prepare("SELECT cancel_reason FROM raids WHERE id = ?").get(raidId)?.["cancel_reason"]);

  const blockNoticeInsert = (raidId: number) => {
    w.database.exec(`
      CREATE TEMP TRIGGER fail_cancel_notice_insert
      BEFORE INSERT ON jobs
      WHEN NEW.id = 'raid-command:raid-cancel:${raidId}'
      BEGIN
        SELECT RAISE(ABORT, 'synthetic job insert failure');
      END;
    `);
  };

  const allowNoticeInsert = () => {
    w.database.exec("DROP TRIGGER IF EXISTS fail_cancel_notice_insert");
  };

  const noticePayload = Schema.Struct({
    channel_id: Schema.String,
    message: Schema.Struct({
      embeds: Schema.Array(Schema.Struct({ title: Schema.String, description: Schema.String })),
      allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }),
    }),
  });

  const unrelatedRaidId = Number(w.database.prepare(
    "INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, cancel_reason, cancelled_by, cancelled_at) VALUES ('2026-12-20T02:00:00.000Z', '2026-12-20T04:00:00.000Z', 'Karazhan', 'Unrelated', 10, 1, 'cancelled', 'historic unrelated', ?, ?)",
  ).run(OFFICER, NOW).lastInsertRowid);

  const first = await officer("create_run", { ...HYJAL_RAID, optional: true, date: "2026-11-12", title: "Karazhan" });
  const firstEventId = first.run?.eventId ?? assert.fail("no first event id");
  const firstVersion = first.run?.version ?? 0;
  const firstRaidId = raidIdOf(firstEventId);

  blockNoticeInsert(firstRaidId);
  await assert.rejects(officer("cancel_run", { eventId: firstEventId, version: firstVersion, reason: "tank is out" }), /synthetic job insert failure/u);
  assert.equal(reasonOf(firstRaidId), "tank is out");
  assert.equal(w.jobs(`raid-command:raid-cancel:${firstRaidId}`).length, 0);

  allowNoticeInsert();
  assert.match((await w.caller(DEMOTED)("cancel_run", { raid: firstRaidId, reason: "spoof" })).error ?? "", /Only current officers and the GM/u);
  assert.equal(w.jobs(`raid-command:raid-cancel:${firstRaidId}`).length, 0);

  blockNoticeInsert(firstRaidId);
  await assert.rejects(officer("cancel_run", { raid: firstRaidId, reason: "second changed" }), /synthetic job insert failure/u);
  assert.equal(w.jobs(`raid-command:raid-cancel:${firstRaidId}`).length, 0);
  allowNoticeInsert();

  const recoveredByRaid = await officer("cancel_run", { raid: firstRaidId, reason: "changed retry reason" });

  assert.equal(recoveredByRaid.outcome, "unchanged", recoveredByRaid.error);
  assert.equal(recoveredByRaid.message, "That raid is cancelled already. Nothing was changed.");
  assert.equal(reasonOf(firstRaidId), "tank is out", "stored officer reason must not be overwritten");

  const firstJobs = w.jobs(`raid-command:raid-cancel:${firstRaidId}`);

  assert.equal(firstJobs.length, 1);
  assert.deepEqual(Schema.decodeUnknownSync(noticePayload)(JSON.parse(firstJobs[0]?.payload ?? "{}")), {
    channel_id: RAID_CHAT,
    message: {
      embeds: [{ title: "Raid cancelled · Karazhan · Thursday, November 12", description: "Reason: tank is out" }],
      allowed_mentions: { parse: [] },
    },
  });
  assert.deepEqual(w.sent, [`raid-command:raid-cancel:${firstRaidId}`]);

  w.database.prepare("UPDATE jobs SET state = 'done', result_ref = 'msg-1' WHERE id = ?").run(`raid-command:raid-cancel:${firstRaidId}`);
  const afterDone = await officer("cancel_run", { eventId: firstEventId, version: firstVersion, reason: "third reason" });

  assert.equal(afterDone.outcome, "unchanged", afterDone.error);
  assert.equal(w.jobs(`raid-command:raid-cancel:${firstRaidId}`).length, 1);
  assert.equal(w.sent.length, 1);

  const second = await officer("create_run", { ...HYJAL_RAID, optional: true, date: "2026-11-19", title: "Zul'Aman" });
  const secondEventId = second.run?.eventId ?? assert.fail("no second event id");
  const secondVersion = second.run?.version ?? 0;
  const secondRaidId = raidIdOf(secondEventId);

  blockNoticeInsert(secondRaidId);
  await assert.rejects(officer("cancel_run", { raid: secondRaidId, reason: "healer sick" }), /synthetic job insert failure/u);
  assert.equal(reasonOf(secondRaidId), "healer sick");
  assert.equal(w.jobs(`raid-command:raid-cancel:${secondRaidId}`).length, 0);
  allowNoticeInsert();

  const recoveredByEvent = await officer("cancel_run", { eventId: secondEventId, version: secondVersion, reason: "different event retry" });

  assert.equal(recoveredByEvent.outcome, "unchanged", recoveredByEvent.error);
  assert.equal(recoveredByEvent.message, "That raid is cancelled already. Nothing was changed.");
  assert.equal(reasonOf(secondRaidId), "healer sick");

  const secondJobs = w.jobs(`raid-command:raid-cancel:${secondRaidId}`);

  assert.equal(secondJobs.length, 1);
  assert.equal(Schema.decodeUnknownSync(noticePayload)(JSON.parse(secondJobs[0]?.payload ?? "{}")).message.embeds[0]?.description, "Reason: healer sick");
  assert.equal(w.sent.length, 2);

  const heldMade = await officer("create_run", HYJAL);
  const heldEventId = heldMade.run?.eventId ?? assert.fail("no held event id");
  const heldVersion = heldMade.run?.version ?? 0;
  const heldRaidId = raidIdOf(heldEventId);
  const inOfficers = w.caller(OFFICER, NOW, "req-held-off", OFFICERS_CHAT);

  assert.equal((await inOfficers("cancel_run", { raid: heldRaidId, reason: "quiet" })).outcome, "cancelled");
  assert.equal(w.jobs(`raid-command:raid-cancel:${heldRaidId}`).length, 0);

  for (const channel of [GENERAL, undefined]) {
    const outsiderView = w.caller(OFFICER, NOW, "req-held-pub", channel);

    assert.match((await outsiderView("cancel_run", { raid: heldRaidId, reason: "probe" })).error ?? "", /No raid matches that/u);
    assert.deepEqual(await outsiderView("cancel_run", { eventId: heldEventId, version: heldVersion, reason: "probe" }), { error: "Event not found. Nothing was changed." });
  }

  assert.equal((await inOfficers("cancel_run", { raid: heldRaidId, reason: "retry-raid" })).outcome, "unchanged");
  assert.equal((await inOfficers("cancel_run", { eventId: heldEventId, version: heldVersion, reason: "retry-event" })).outcome, "unchanged");
  assert.equal(reasonOf(heldRaidId), "quiet");
  assert.equal(w.jobs(`raid-command:raid-cancel:${heldRaidId}`).length, 0);

  const pastRaidId = Number(w.database.prepare(
    "INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, cancel_reason, cancelled_by, cancelled_at) VALUES ('2026-10-01T02:00:00.000Z', '2026-10-01T04:00:00.000Z', 'Karazhan', 'Past Raid', 10, 1, 'cancelled', 'past reason', ?, '2026-09-30T00:00:00.000Z')",
  ).run(OFFICER).lastInsertRowid);

  const systemRaidId = Number(w.database.prepare(
    "INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, cancel_reason, cancelled_by, cancelled_at) VALUES ('2026-12-22T02:00:00.000Z', '2026-12-22T04:00:00.000Z', 'Karazhan', 'Unofficialized', 10, 1, 'cancelled', 'Made an unofficial group.', NULL, ?)",
  ).run(NOW).lastInsertRowid);

  assert.equal((await officer("cancel_run", { raid: pastRaidId, reason: "retry" })).outcome, "unchanged");
  assert.equal((await officer("cancel_run", { raid: systemRaidId, reason: "retry" })).outcome, "unchanged");
  assert.equal(w.jobs(`raid-command:raid-cancel:${pastRaidId}`).length, 0);
  assert.equal(w.jobs(`raid-command:raid-cancel:${systemRaidId}`).length, 0);
  assert.equal(w.jobs(`raid-command:raid-cancel:${unrelatedRaidId}`).length, 0);

  const pastEventRaid = await officer("create_run", { ...HYJAL_RAID, optional: true, date: "2026-11-26", title: "Magtheridon" });
  const pastEventId = pastEventRaid.run?.eventId ?? assert.fail("no past event id");
  const pastEventVersion = pastEventRaid.run?.version ?? 0;
  const pastEventRaidId = raidIdOf(pastEventId);
  const pastEventStart = w.stores.get(pastEventId)?.read()?.startsAt ?? assert.fail("no past event startsAt");

  blockNoticeInsert(pastEventRaidId);
  await assert.rejects(officer("cancel_run", { eventId: pastEventId, version: pastEventVersion, reason: "old cancel" }), /synthetic job insert failure/u);
  allowNoticeInsert();
  assert.equal((await w.caller(OFFICER, pastEventStart)("cancel_run", { eventId: pastEventId, version: pastEventVersion, reason: "late retry" })).outcome, "unchanged");
  assert.equal(w.jobs(`raid-command:raid-cancel:${pastEventRaidId}`).length, 0);
});
