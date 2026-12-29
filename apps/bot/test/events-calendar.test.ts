import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { decodeEventInput, type GuildEvent } from "../src/events-domain.ts";
import { handleEventCalendar, runEventCalendarMaintenance, type EventCalendarEnv } from "../src/events-calendar.ts";
import { eventSetCookie, type EventActor } from "../src/events-access.ts";
import { testBrowser } from "./test-browser.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb } from "./run-effect.ts";

const NOW = "2026-11-02T18:00:00.000Z";

const MEMBER = "400000000000000001";

const OTHER = "400000000000000002";

const GUILD = "200000000000000001";

const CHANNEL = "300000000000000001";

const EVENT = "abcdef0123456789";

const ORIGIN = "https://guild.example";

const SESSION = "a".repeat(32);

const permissions = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n));

const actor: EventActor = { memberId: MEMBER, displayName: "Member", roles: [], canManage: true, isOwner: true };

const savedEventSchema = Schema.Struct({ id: Schema.String, summary: Schema.optional(Schema.String), status: Schema.optional(Schema.String), extendedProperties: Schema.optional(Schema.Struct({ private: Schema.Record(Schema.String, Schema.String) })), htmlLink: Schema.optional(Schema.String) });

function fixture() {
  const { database, d1 } = openMigratedDatabase();
  let event: GuildEvent = { ...decodeEventInput({ title: "Dungeon", description: "Guild event", startsAt: "2026-11-04T02:00:00.000Z", endsAt: "2026-11-04T04:00:00.000Z", timeZone: "America/Chicago", channelId: CHANNEL, status: "published", options: [{ id: "yes", label: "Attend", capacity: null }] }), id: EVENT, status: "published", creatorId: MEMBER, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: NOW, version: 1, attendees: [] };
  database.prepare("INSERT INTO event_index (id,channel_id,starts_at,status,created_at) VALUES (?,?,?,?,?)").run(EVENT, CHANNEL, event.startsAt, event.status, event.createdAt);
  const env: WithDb<EventCalendarEnv> = { DB: d1, FORM_SECRET: "synthetic-form-secret-with-more-than-32-characters", PUBLIC_SITE_ORIGIN: ORIGIN, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_CLIENT_SECRET: "synthetic-discord-client", DISCORD_BOT_TOKEN: "synthetic-discord-token", DISCORD_GUILD_ID: GUILD, GOOGLE_CLIENT_ID: "synthetic-google-client", GOOGLE_CLIENT_SECRET: "synthetic-google-secret", EVENT_OBJECT: { getByName: () => ({ read: async () => event, create: async () => ({ event }), signup: async () => ({ event }), edit: async () => ({ event }), transition: async () => ({ event }), wake: async () => {} }) } };
  const googleEvents = new Map<string, typeof savedEventSchema.Type>();
  let connected = true;
  let channelVisible = true;
  let losePostReply = false;
  let revokeUnavailable = false;
  let writes = 0;
  let refreshes = 0;
  let revocations = 0;

  let tokenGate: { readonly wait: Promise<void>; readonly start: () => void } | null = null;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";

    if (url.hostname === "oauth2.googleapis.com") {
      if (url.pathname === "/revoke") {
        revocations++;

        return new Response(null, { status: revokeUnavailable ? 503 : 200 });
      }

      const body = new URLSearchParams(String(init?.body));

      if (body.get("grant_type") === "authorization_code" && tokenGate !== null) { tokenGate.start(); await tokenGate.wait; }

      if (body.get("grant_type") === "refresh_token") refreshes++;

      return Response.json({ access_token: "synthetic-google-access", refresh_token: "synthetic-google-refresh", expires_in: 3600, scope: "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly" });
    }

    if (url.hostname === "discord.com") {
      if (url.pathname === `/api/v10/guilds/${GUILD}/members/${MEMBER}`) return connected ? Response.json({ user: { id: MEMBER, username: "Member" }, roles: [] }) : Response.json({}, { status: 404 });

      if (url.pathname === `/api/v10/guilds/${GUILD}`) return Response.json({ owner_id: MEMBER });

      if (url.pathname.endsWith("/roles")) return Response.json([{ id: GUILD, permissions }]);

      if (url.pathname.endsWith("/channels")) return Response.json(channelVisible ? [{ id: CHANNEL, guild_id: GUILD, name: "events", type: 0, permission_overwrites: [] }] : []);
    }

    if (url.hostname === "www.googleapis.com") {
      if (url.pathname.endsWith("/calendarList")) return Response.json({ items: [{ id: "guild-calendar", summary: "Guild", accessRole: "writer" }, { id: "read-only", summary: "Read only", accessRole: "reader" }] });
      const id = url.pathname.split("/").at(-1) ?? "";

      if (method === "GET") return googleEvents.has(id) ? Response.json(googleEvents.get(id)) : Response.json({}, { status: 404 });

      if (method === "DELETE") {
        const old = googleEvents.get(id);

        if (old === undefined) return new Response(null, { status: 404 });
        googleEvents.set(id, { ...old, status: "cancelled" });
        writes++;

        return new Response(null, { status: 204 });
      }

      if (method === "POST" || method === "PATCH") {
        const body = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.optional(Schema.String), summary: Schema.String, extendedProperties: Schema.Struct({ private: Schema.Record(Schema.String, Schema.String) }) }))(JSON.parse(String(init?.body)));
        const eventId = body.id ?? id;

        if (method === "POST" && googleEvents.has(eventId)) return Response.json({}, { status: 409 });
        const saved = { ...body, id: eventId, htmlLink: `https://calendar.google.com/calendar/event?eid=${eventId}` };
        googleEvents.set(eventId, saved);
        writes++;

        if (losePostReply && method === "POST") { losePostReply = false; throw new TypeError("Synthetic lost reply"); }

        return Response.json(saved);
      }
    }

    throw new Error(`Unexpected synthetic request ${method} ${url.origin}${url.pathname}`);
  };

  const api = async (action: string, method = "GET", body?: { readonly eventId?: string; readonly calendarId?: string | null }, selectedActor = actor, cookie = `tt_event_session=${SESSION}`, time = NOW) => {
    const init: RequestInit = { method, headers: { Cookie: cookie, "Content-Type": "application/json" } };

    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await runEffect(env, handleEventCalendar(new Request(`${ORIGIN}/events/api/google/${action}`, init), env, selectedActor, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), time));
    assert.ok(response);

    return response;
  };

  const connect = async () => {
    const browser = testBrowser(request => runEffect(env, handleEventCalendar(request, env, actor, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW)), ORIGIN);

    browser.storeCookie(eventSetCookie("tt_event_session", SESSION, 86_400, "/events"), "/events");
    const response = await browser.fetchFromPage("/events/api/google/authorize", { method: "POST", headers: { "Content-Type": "application/json" } });
    assert.equal(response?.status, 200);
    const target = new URL(Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }))(await response.json()).url);
    const state = target.searchParams.get("state");
    assert.ok(state);
    const callback = `callback?state=${state}&code=synthetic-code`;
    const cookie = browser.cookieHeader(`/events/api/google/${callback}`, "cross-site");
    assert.match(cookie, /tt_event_google=/u, "the browser keeps the Google cookie for the callback from another site");

    return { browser, callback, cookie, target };
  };

  const authorize = async () => {
    const flow = await connect();
    assert.equal((await flow.browser.navigate(`/events/api/google/${flow.callback}`, { from: "cross-site" }))?.status, 303);

    return flow;
  };

  const holdTokenExchange = () => {
    let start = () => {};

    let release = () => {};

    const started = new Promise<void>(resolve => { start = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    tokenGate = { wait, start };

    return { started, release };
  };

  return { database, env, transport, api, connect, authorize, googleEvents, setEvent: (next: GuildEvent) => { event = next; }, event: () => event,
    hideChannel: () => { channelVisible = false; }, leaveGuild: () => { connected = false; }, loseReply: () => { losePostReply = true; }, failRevoke: (value: boolean) => { revokeUnavailable = value; }, writes: () => writes, refreshes: () => refreshes, revocations: () => revocations, holdTokenExchange };
}

test("a Google callback store failure clears the cookie and redirects to Events", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const flow = await f.connect();
  f.database.exec("DROP TABLE event_calendar_states");
  const reply = await f.api(flow.callback, "GET", undefined, actor, flow.cookie);

  assert.equal(reply.status, 303);
  assert.equal(reply.headers.get("Location"), "/events?google=error");
  assert.match(reply.headers.get("Set-Cookie") ?? "", /tt_event_google=;.*Max-Age=0/u);
});

test("Google OAuth state is one-time and bound to both browser and member session", async () => {
  const f = fixture();
  const flow = await f.connect();
  assert.equal(flow.target.searchParams.get("access_type"), "offline");
  assert.equal(flow.target.searchParams.get("code_challenge_method"), "S256");
  const landing = (reply: Response) => `${reply.status} ${reply.headers.get("Location")}`;
  assert.equal(landing(await f.api(flow.callback)), "303 /events?google=error");
  assert.equal(landing(await f.api(flow.callback, "GET", undefined, { ...actor, memberId: OTHER }, flow.cookie)), "303 /events?google=error");
  assert.equal(landing(await f.api(flow.callback, "GET", undefined, actor, flow.cookie.replace(SESSION, "b".repeat(32)))), "303 /events?google=error");
  assert.equal(landing(await f.api(flow.callback, "GET", undefined, actor, flow.cookie)), "303 /events?google=connected");
  assert.equal(landing(await f.api(flow.callback, "GET", undefined, actor, flow.cookie)), "303 /events?google=error");
  const row = Schema.decodeUnknownSync(Schema.Struct({ credentials: Schema.String }))(f.database.prepare("SELECT credentials FROM event_calendar_connections").get());
  assert.equal(row.credentials.includes("synthetic-google-access"), false);
  assert.equal(row.credentials.includes("synthetic-google-refresh"), false);
  const status = await (await f.api("status")).text();
  assert.equal(status.includes("synthetic"), false);
  assert.equal(JSON.parse(status).connected, true);
});

test("Google sync recovers a saved POST with a lost reply without another calendar event", async () => {
  const f = fixture();
  await f.authorize();
  f.loseReply();
  assert.equal((await f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" })).status, 503);
  assert.equal(f.googleEvents.size, 1);
  assert.equal((await f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" })).status, 200);
  assert.equal(f.googleEvents.size, 1);
  assert.equal((await f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" })).status, 200);
  assert.equal(f.writes(), 2, "one insert and one reconciliation update");
  f.setEvent({ ...f.event(), title: "Changed dungeon", version: 2 });
  await runEffect(f.env, runEventCalendarMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  assert.equal([...f.googleEvents.values()][0]?.summary, "Changed dungeon");
  f.setEvent({ ...f.event(), status: "cancelled", version: 3 });
  await runEffect(f.env, runEventCalendarMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  assert.equal([...f.googleEvents.values()][0]?.status, "cancelled");
  const after = f.writes();
  await runEffect(f.env, runEventCalendarMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  assert.equal(f.writes(), after, "cancel replay has no new write");
});

test("Google sync refuses hidden channels, read-only calendars and other members' connections", async () => {
  const f = fixture();
  await f.authorize();
  assert.equal((await f.api("sync", "POST", { eventId: EVENT, calendarId: "read-only" })).status, 403);
  assert.equal((await f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" }, { ...actor, memberId: OTHER })).status, 409);
  f.hideChannel();
  assert.equal((await f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" })).status, 404);
  assert.equal(f.writes(), 0);
});

test("Google cancellation accepts a saved deletion record without private metadata", async () => {
  const f = fixture();
  await f.authorize();
  assert.equal((await f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" })).status, 200);
  const id = [...f.googleEvents.keys()][0];
  assert.ok(id);
  f.googleEvents.set(id, { id, status: "cancelled" });
  f.setEvent({ ...f.event(), status: "cancelled", version: 2 });
  assert.equal((await f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" })).status, 200);
  assert.equal(f.database.prepare("SELECT event_version FROM event_calendar_sync").get()?.event_version, 2);
  assert.equal(f.writes(), 1);
  f.setEvent({ ...f.event(), status: "published", version: 3 });
  assert.equal((await f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" })).status, 409, "a deletion record cannot authorize a live write");
});

test("Google access refreshes on expiry and pending disconnect disables all further sync", async () => {
  const f = fixture();
  await f.authorize();
  f.database.prepare("UPDATE event_calendar_connections SET expires_at = ?").run("2026-11-02T17:00:00.000Z");
  assert.equal((await f.api("calendars")).status, 200);
  assert.equal(f.refreshes(), 1);
  f.failRevoke(true);
  assert.equal((await f.api("disconnect", "POST")).status, 503);
  const status = await (await f.api("status")).json();
  assert.deepEqual(status, { configured: true, connected: false, disconnectPending: true, autoSyncCalendarId: null });
  assert.equal((await f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" })).status, 409);
  f.failRevoke(false);
  await runEffect(f.env, runEventCalendarMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  assert.equal(f.revocations(), 2);
  assert.equal(f.database.prepare("SELECT member_id FROM event_calendar_connections").get(), undefined);
});

test("automatic Google sync includes older drafts published later, waits for scheduled publication and checks live membership", async () => {
  const f = fixture();
  await f.authorize();
  assert.equal((await f.api("auto-sync", "POST", { calendarId: "guild-calendar" })).status, 200);
  f.setEvent({ ...f.event(), publishAt: "2026-11-03T00:00:00.000Z" });
  await runEffect(f.env, runEventCalendarMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  assert.equal(f.googleEvents.size, 0);
  f.setEvent({ ...f.event(), publishAt: null });
  await runEffect(f.env, runEventCalendarMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  assert.equal(f.googleEvents.size, 1, "created_at predates authorization but publication is eligible");
  f.setEvent({ ...f.event(), title: "Do not copy", version: 2 });
  f.leaveGuild();
  await runEffect(f.env, runEventCalendarMaintenance(f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  assert.notEqual([...f.googleEvents.values()][0]?.summary, "Do not copy");
});

test("Google connection stays unavailable when the OAuth application is not configured", async () => {
  const f = fixture();
  const { GOOGLE_CLIENT_ID: _client, GOOGLE_CLIENT_SECRET: _secret, ...env } = f.env;
  const request = new Request(`${ORIGIN}/events/api/google/status`);
  const response = await runEffect(env, handleEventCalendar(request, env, actor, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), NOW));
  assert.ok(response);
  assert.deepEqual(await response.json(), { configured: false, connected: false, disconnectPending: false, autoSyncCalendarId: null });
});

test("disconnect during the OAuth token exchange cancels the claimed callback", async () => {
  const f = fixture();
  const flow = await f.connect();
  const gate = f.holdTokenExchange();
  const pending = f.api(flow.callback, "GET", undefined, actor, flow.cookie);
  await gate.started;
  assert.equal((await f.api("disconnect", "POST")).status, 200);
  gate.release();
  assert.equal((await pending).headers.get("Location"), "/events?google=error");
  assert.equal(f.database.prepare("SELECT member_id FROM event_calendar_connections").get(), undefined);
  assert.equal(f.revocations(), 1);
});

test("concurrent calendar sync keeps one Google event", async () => {
  const f = fixture();
  await f.authorize();
  const results = await Promise.all([f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" }), f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" })]);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
  assert.equal(f.googleEvents.size, 1);
  assert.equal(f.writes(), 1);
});


test("a deleted event index prevents a late calendar mapping and external write", async () => {
  const f = fixture();
  await f.authorize();
  f.database.prepare("DELETE FROM event_index WHERE id = ?").run(EVENT);
  const response = await f.api("sync", "POST", { eventId: EVENT, calendarId: "guild-calendar" });
  assert.equal(response.status, 409);
  assert.equal(f.writes(), 0);
  assert.equal(f.database.prepare("SELECT count(*) AS count FROM event_calendar_sync WHERE event_id = ?").get(EVENT)?.count, 0);
});

test("stored calendar credentials preserve forgiving Base64 decoding and exact error statuses", async t => {
  const f = fixture();

  t.after(() => f.database.close());
  await f.authorize();

  const encoder = new TextEncoder();
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`tiger-event-calendar-v1:${f.env.FORM_SECRET}`));
  const aesKey = await crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt"]);
  const ivBytes = new Uint8Array(12).fill(7);
  const plaintext = encoder.encode(JSON.stringify({ accessToken: "synthetic-google-access-1", refreshToken: "synthetic-google-refresh" }));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: ivBytes, additionalData: encoder.encode(MEMBER) }, aesKey, plaintext));
  const encodedIv = btoa(String.fromCharCode(...ivBytes));
  const encodedCiphertext = btoa(String.fromCharCode(...encrypted));
  const padded = `${encodedIv}.${encodedCiphertext}`;
  const unpadded = `${encodedIv}.${encodedCiphertext.replace(/=+$/u, "")}`;

  assert.ok(encodedCiphertext.endsWith("="));
  assert.notEqual(unpadded, padded);

  f.database.prepare("UPDATE event_calendar_connections SET credentials = ? WHERE member_id = ?").run(padded, MEMBER);
  assert.equal((await f.api("calendars")).status, 200);

  f.database.prepare("UPDATE event_calendar_connections SET credentials = ? WHERE member_id = ?").run(unpadded, MEMBER);
  assert.equal((await f.api("calendars")).status, 200);

  f.database.prepare("UPDATE event_calendar_connections SET credentials = ? WHERE member_id = ?").run(` ${padded}`, MEMBER);
  assert.equal((await f.api("calendars")).status, 200);

  f.database.prepare("UPDATE event_calendar_connections SET credentials = ? WHERE member_id = ?").run("!!!!.AAAA", MEMBER);
  assert.equal((await f.api("calendars")).status, 503);

  f.database.prepare("UPDATE event_calendar_connections SET credentials = ? WHERE member_id = ?").run("missing-separator", MEMBER);
  assert.equal((await f.api("calendars")).status, 409);
});
