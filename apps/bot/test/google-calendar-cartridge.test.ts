import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { evaluateStackOffline, extractWorkerSnapshot } from "../../../tools/infra-contract/alchemy-extract.ts";
import { BOT_RETAINED_MIGRATION_STUBS, botContractRootFiles } from "../../../tools/infra-contract/check.ts";
import { formatFindings, verifyWorkerBindings } from "../../../tools/infra-contract/model.ts";
import { createProgramForConfig, extractConsumerContract } from "../../../tools/infra-contract/ts-extract.ts";
import BotStack from "../alchemy.run.ts";
import { PRODUCTION_SECRET_NAMES } from "../production-secrets.ts";
import { applicationDigest, applicationSignatures } from "../src/application-security.ts";
import { calendarToken, prepareCalendarFeed } from "../src/calendar.ts";
import {
  GOOGLE_CALENDAR_BINDING_NAMES,
  googleCalendarInheritedBindings,
  googleCalendarSecretNames,
} from "../cartridges/google-calendar.infra.ts";
import { GOOGLE_CALENDAR_OFF_STATUS, GoogleCalendarOff } from "../src/cartridges/google-calendar/off.ts";
import { GoogleCalendar } from "../src/cartridges/google-calendar/service.ts";
import { eventSetCookie, type EventActor } from "../src/events-access.ts";
import { decodeEventInput, type GuildEvent } from "../src/events-domain.ts";
import { EventStore } from "../src/events-store.ts";
import { eventBootstrap, handleEventRequest, runEventMaintenance, type EventAppEnv } from "../src/events.ts";
import { botOperationLayer, type BotOperation } from "../src/operation-layer.ts";
import { setEventLeaseClock } from "./event-lease-clock.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { runLayer, type WithDb } from "./run-effect.ts";
import { testBrowser } from "./test-browser.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const NOW = "2026-11-02T18:00:00.000Z";

const FUTURE_START = "2026-11-04T02:00:00.000Z";

const FUTURE_END = "2026-11-04T04:00:00.000Z";

const ORIGIN = "https://tiger.test";

const GUILD = "200000000000000001";

const BOT = "100000000000000001";

const CHANNEL = "300000000000000001";

const OFFICER_ROLE = "600000000000000001";

const OFFICER = "400000000000000001";

const MEMBER = "400000000000000002";

const SESSION = "a".repeat(32);

const SECRET = "synthetic-event-form-secret-over-32-characters";

const PERMISSIONS = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n) | (1n << 34n) | (1n << 35n) | (1n << 38n));

const actor: EventActor = { memberId: OFFICER, displayName: "Officer", roles: [OFFICER_ROLE], canManage: true, isOwner: true };

const decodeErrorBody = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }));

const decodeAuthorizeBody = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }));

const decodeStatusBody = Schema.decodeUnknownSync(Schema.Struct({
  configured: Schema.Boolean,
  connected: Schema.Boolean,
  disconnectPending: Schema.Boolean,
  autoSyncCalendarId: Schema.NullOr(Schema.String),
}));

const decodeOkBody = Schema.decodeUnknownSync(Schema.Struct({ ok: Schema.Boolean, url: Schema.optional(Schema.String) }));

const decodeRemovedBody = Schema.decodeUnknownSync(Schema.Struct({ removed: Schema.Boolean }));

const decodeEventReply = Schema.decodeUnknownSync(Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  version: Schema.Finite,
  attendees: Schema.Array(Schema.Struct({
    memberId: Schema.String,
    optionId: Schema.String,
    status: Schema.String,
  })),
}));

const decodeEventPageReply = Schema.decodeUnknownSync(Schema.Struct({
  events: Schema.Array(Schema.Struct({
    id: Schema.String,
    attendees: Schema.Array(Schema.Struct({ memberId: Schema.String })),
  })),
}));

const decodeBootstrapReply = Schema.decodeUnknownSync(Schema.Struct({
  events: Schema.Array(Schema.Struct({ id: Schema.String })),
  google: Schema.NullOr(Schema.Struct({
    configured: Schema.Boolean,
    connected: Schema.Boolean,
    disconnectPending: Schema.Boolean,
    autoSyncCalendarId: Schema.NullOr(Schema.String),
  })),
}));

const decodeGoogleWritePayload = Schema.decodeUnknownSync(Schema.Struct({
  id: Schema.optional(Schema.String),
  summary: Schema.String,
  extendedProperties: Schema.Struct({ private: Schema.Record(Schema.String, Schema.String) }),
}));

interface SavedGoogleEvent {
  readonly id: string;
  readonly summary?: string;
  readonly status?: string;
  readonly htmlLink?: string;
  readonly extendedProperties?: { readonly private: Readonly<Record<string, string>> };
}

function sqlStore() {
  const db = new DatabaseSync(":memory:");

  return { store: new EventStore(sqliteEventSql(db)), db };
}

function createHarness(mode: "live" | "off") {
  const { database, d1 } = openMigratedDatabase();
  setEventLeaseClock(database, () => Date.parse(NOW));
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider', 'raider', '[]', ?)").run(MEMBER, NOW);

  const objectStores = new Map<string, { readonly store: EventStore; readonly db: DatabaseSync }>();
  const googleEvents = new Map<string, SavedGoogleEvent>();
  let googleCalls = 0;
  let revokeUnavailable = false;
  let syncUnavailable = false;
  let revocations = 0;

  const env: WithDb<EventAppEnv> & { readonly DISCORD_RAID_CHANNEL_ID: string } = {
    DB: d1,
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: ORIGIN,
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_CLIENT_SECRET: "synthetic-discord-client",
    DISCORD_BOT_TOKEN: "synthetic-discord-token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RAID_CHANNEL_ID: CHANNEL,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
    GOOGLE_CLIENT_ID: "synthetic-google-client",
    GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
    ASSETS: { fetch: async () => new Response("private event app") },
    EVENT_OBJECT: {
      getByName(id) {
        let entry = objectStores.get(id);

        if (entry === undefined) {
          entry = sqlStore();
          objectStores.set(id, entry);
        }

        const current = entry.store;

        return {
          create: async (eventId, input, creatorId, now, seriesId) => {
            const result = current.create(eventId, input, creatorId, now, seriesId);

            if ("event" in result) {
              await d1.prepare("INSERT OR IGNORE INTO event_index (id, channel_id, starts_at, ends_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?)")
                .bind(id, result.event.channelId, result.event.startsAt, result.event.endsAt, result.event.status, result.event.createdAt)
                .run();
            }

            return result;
          },
          read: async (forRemoval = false) => !forRemoval && current.deletion() !== null ? null : current.read(),
          remove: async version => {
            const result = current.beginRemoval(version);

            if (!("pending" in result)) return result;
            await d1.prepare("DELETE FROM event_index WHERE id = ?").bind(id).run();
            current.finishRemoval();

            return { removed: true };
          },
          signup: async (...args) => current.signup(...args),
          edit: async (...args) => current.edit(...args),
          transition: async (...args) => current.transition(...args),
          wake: async () => undefined,
        };
      },
    },
  };

  const layer: Layer.Layer<BotOperation> = mode === "off"
    ? Layer.merge(botOperationLayer(env), GoogleCalendarOff)
    : botOperationLayer(env);

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";

    if (url.hostname === "oauth2.googleapis.com" || url.hostname === "www.googleapis.com" || url.hostname === "accounts.google.com") {
      googleCalls++;

      if (url.hostname === "oauth2.googleapis.com") {
        if (url.pathname === "/revoke") {
          revocations++;

          return new Response(null, { status: revokeUnavailable ? 503 : 200 });
        }

        return Response.json({
          access_token: "synthetic-google-access",
          refresh_token: "synthetic-google-refresh",
          expires_in: 3600,
          scope: "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly",
        });
      }

      if (url.hostname === "www.googleapis.com") {
        if (url.pathname.endsWith("/calendarList")) {
          return Response.json({ items: [{ id: "guild-calendar", summary: "Guild", accessRole: "writer" }] });
        }

        if (syncUnavailable) return new Response(null, { status: 503 });
        const id = url.pathname.split("/").at(-1) ?? "";

        if (method === "GET") return googleEvents.has(id) ? Response.json(googleEvents.get(id)) : Response.json({}, { status: 404 });

        if (method === "DELETE") {
          const old = googleEvents.get(id);

          if (old === undefined) return new Response(null, { status: 404 });
          googleEvents.set(id, { ...old, status: "cancelled" });

          return new Response(null, { status: 204 });
        }

        if (method === "POST" || method === "PATCH") {
          const parsed = decodeGoogleWritePayload(JSON.parse(String(init?.body)));
          const eventId = parsed.id ?? id;
          const saved: SavedGoogleEvent = { ...parsed, id: eventId, htmlLink: `https://calendar.google.com/calendar/event?eid=${eventId}` };
          googleEvents.set(eventId, saved);

          return Response.json(saved);
        }
      }
    }

    if (url.hostname === "discord.com") {
      if (url.pathname.endsWith(`/members/${OFFICER}`) || url.pathname.endsWith(`/members/${MEMBER}`) || url.pathname.endsWith(`/members/${BOT}`)) {
        const id = url.pathname.split("/").at(-1) ?? "";

        return Response.json({ user: { id, username: id === OFFICER ? "Officer" : "Raider" }, roles: id === OFFICER || id === BOT ? [OFFICER_ROLE] : [] });
      }

      if (url.pathname === `/api/v10/guilds/${GUILD}`) return Response.json({ owner_id: OFFICER });

      if (url.pathname.endsWith("/roles")) return Response.json([{ id: GUILD, permissions: PERMISSIONS }, { id: OFFICER_ROLE, permissions: PERMISSIONS }]);

      if (url.pathname.endsWith("/channels")) return Response.json([{ id: CHANNEL, guild_id: GUILD, type: 0, name: "lfg", permission_overwrites: [] }]);

      if (url.pathname.endsWith("/users/@me")) return Response.json({ id: BOT });
    }

    throw new Error(`Unexpected synthetic request ${method} ${url.origin}${url.pathname}`);
  };

  const discord = () => withDiscordGlobalLimit(transport, createDiscordGlobalLimit());

  const login = async (memberId = OFFICER) => {
    database.prepare("DELETE FROM event_sessions").run();
    database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)")
      .run(await applicationDigest(SESSION), memberId, "2026-11-05T18:00:00.000Z");
  };

  const csrfToken = () => applicationSignatures(SECRET).sign("csrf", `events:${SESSION}`);

  const request = async (
    pathname: string,
    method = "GET",
    content?: Schema.Json,
    extraHeaders: Readonly<Record<string, string>> = {},
  ) => {
    const headers = new Headers({
      Cookie: `tt_event_session=${SESSION}`,
      Origin: ORIGIN,
      Accept: "application/json",
      ...extraHeaders,
    });

    if (method !== "GET" && method !== "HEAD") headers.set("X-CSRF-Token", await csrfToken());

    if (content !== undefined) headers.set("Content-Type", "application/json");

    const init: RequestInit = { method, headers };

    if (content !== undefined) init.body = JSON.stringify(content);

    return runLayer(layer, handleEventRequest(new Request(`${ORIGIN}${pathname}`, init), env, discord(), () => new Date(NOW)));
  };

  const seedEvent = async (id: string): Promise<GuildEvent> => {
    const input = decodeEventInput({
      title: "Live Sync Run",
      description: "Bring consumes",
      startsAt: FUTURE_START,
      endsAt: FUTURE_END,
      timeZone: "America/Chicago",
      channelId: CHANNEL,
      status: "published",
      options: [{ id: "tank", label: "Tank", capacity: 1 }],
    });

    const created = await env.EVENT_OBJECT?.getByName(id).create(id, input, OFFICER, NOW);
    assert.ok(created !== undefined && "event" in created);

    return created.event;
  };

  const close = () => {
    database.close();

    for (const entry of objectStores.values()) entry.db.close();
  };

  return {
    database,
    env,
    layer,
    discord,
    login,
    csrfToken,
    request,
    seedEvent,
    googleEvents,
    googleCalls: () => googleCalls,
    revocations: () => revocations,
    setRevokeUnavailable: (value: boolean) => { revokeUnavailable = value; },
    setSyncUnavailable: (value: boolean) => { syncUnavailable = value; },
    close,
  };
}

test("GoogleCalendarOff keeps core events lifecycle and personal calendar feeds working with zero Google API calls", async t => {
  const h = createHarness("off");
  t.after(() => h.close());
  await h.login(OFFICER);

  const bootstrapRes = await h.request("/events/api/bootstrap");
  assert.equal(bootstrapRes?.status, 200);
  const bootstrap = decodeBootstrapReply(await bootstrapRes.json());
  assert.deepEqual(bootstrap.google, GOOGLE_CALENDAR_OFF_STATUS);

  const createdRes = await h.request(
    "/events/api/dungeons",
    "POST",
    {
      title: "Stratholme Live",
      description: "Off-mode cartridge verification",
      startsAt: FUTURE_START,
      endsAt: FUTURE_END,
      timeZone: "America/Chicago",
      reminder: false,
    },
    { "Idempotency-Key": "google-off-create-0001" },
  );

  assert.equal(createdRes?.status, 201);
  const created = decodeEventReply(await createdRes.json());

  const signupRes = await h.request(`/events/api/events/${created.id}/signup`, "POST", { optionId: "tank" });
  assert.equal(signupRes?.status, 200);
  const signedUp = decodeEventReply(await signupRes.json());
  assert.equal(signedUp.attendees.length, 1);
  assert.equal(signedUp.attendees[0]?.memberId, OFFICER);
  assert.equal(signedUp.attendees[0]?.optionId, "tank");
  assert.equal(signedUp.attendees[0]?.status, "confirmed");

  const rosterRes = await h.request(`/events/api/events/${created.id}`);
  assert.equal(rosterRes?.status, 200);
  const snapshot = decodeEventReply(await rosterRes.json());
  assert.equal(snapshot.attendees.length, 1);

  const listRes = await h.request("/events/api/events");
  assert.equal(listRes?.status, 200);
  const listed = decodeEventPageReply(await listRes.json());
  assert.equal(listed.events.some(item => item.id === created.id && item.attendees.length === 1), true);

  const withdrawRes = await h.request(`/events/api/events/${created.id}/signup`, "POST", { optionId: null });
  assert.equal(withdrawRes?.status, 200);
  const withdrawn = decodeEventReply(await withdrawRes.json());
  assert.equal(withdrawn.attendees.length, 0);

  const cancelRes = await h.request(`/events/api/events/${created.id}/cancel`, "POST", { expectedVersion: withdrawn.version });
  assert.equal(cancelRes?.status, 200);
  const cancelled = decodeEventReply(await cancelRes.json());
  assert.equal(cancelled.status, "cancelled");

  const deleteRes = await h.request(`/events/api/events/${created.id}`, "DELETE", { expectedVersion: cancelled.version });
  assert.equal(deleteRes?.status, 200);
  assert.equal(decodeRemovedBody(await deleteRes.json()).removed, true);

  h.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (1, ?, ?, 'MC', 'Molten Core', 40, 0, 'planned')")
    .run(FUTURE_START, FUTURE_END);
  h.database.prepare("INSERT INTO absences (id, member_id, from_date, to_date, reason_class, created_at) VALUES (1, ?, '2026-11-06', '2026-11-07', 'travel', ?)")
    .run(OFFICER, NOW);

  const token = await calendarToken(OFFICER, SECRET);
  const feedProgram = await prepareCalendarFeed(new Request(`${ORIGIN}/calendar/${token}.ics`), h.env, NOW);
  const feedRes = await runLayer(h.layer, feedProgram);
  assert.equal(feedRes.status, 200);
  assert.equal(feedRes.headers.get("Content-Type"), "text/calendar; charset=utf-8");
  const ics = await feedRes.text();
  assert.ok(ics.includes("BEGIN:VCALENDAR"));
  assert.ok(ics.includes("SUMMARY:Molten Core"));
  assert.ok(ics.includes("Away: Travel"));
  assert.equal(h.googleCalls(), 0);
});

test("GoogleCalendarOff reports unconfigured status, skips maintenance, refuses OAuth and sync, and keeps disconnect clean", async t => {
  const h = createHarness("off");
  t.after(() => h.close());
  await h.login(OFFICER);

  h.database.prepare("INSERT INTO event_calendar_states (state_hash, member_id, browser_hash, session_hash, verifier, expires_at) VALUES ('stale-state', ?, 'b', 's', 'v', '2026-11-01T00:00:00.000Z')")
    .run(OFFICER);

  const directStatus = await runLayer(GoogleCalendarOff, Effect.flatMap(GoogleCalendar, service => service.status(h.env, OFFICER)));
  assert.deepEqual(directStatus, GOOGLE_CALENDAR_OFF_STATUS);

  const nonGoogle = await runLayer(
    GoogleCalendarOff,
    Effect.flatMap(GoogleCalendar, service => service.handleRequest(new Request(`${ORIGIN}/events/api/session`), h.env, actor, h.discord(), NOW)),
  );

  assert.equal(nonGoogle, null);

  const statusRes = await h.request("/events/api/google/status");
  assert.equal(statusRes?.status, 200);
  assert.deepEqual(decodeStatusBody(await statusRes.json()), GOOGLE_CALENDAR_OFF_STATUS);

  await runLayer(h.layer, runEventMaintenance(h.env, NOW, h.discord()));
  await runLayer(GoogleCalendarOff, Effect.flatMap(GoogleCalendar, service => service.runMaintenance(h.env, h.discord(), NOW)));

  const authorizeRes = await h.request("/events/api/google/authorize", "POST");
  assert.equal(authorizeRes?.status, 503);
  assert.equal(decodeErrorBody(await authorizeRes.json()).error, "Google Calendar is not configured yet.");

  const callbackRes = await h.request(`/events/api/google/callback?state=${"a".repeat(32)}&code=synthetic-code`, "GET");
  assert.equal(callbackRes?.status, 503);
  assert.equal(decodeErrorBody(await callbackRes.json()).error, "Google Calendar is not configured yet.");

  const calendarsRes = await h.request("/events/api/google/calendars", "GET");
  assert.equal(calendarsRes?.status, 503);
  assert.equal(decodeErrorBody(await calendarsRes.json()).error, "Google Calendar is not configured yet.");

  const autoSyncRes = await h.request("/events/api/google/auto-sync", "POST", { calendarId: "guild-calendar" });
  assert.equal(autoSyncRes?.status, 503);
  assert.equal(decodeErrorBody(await autoSyncRes.json()).error, "Google Calendar is not configured yet.");

  const syncRes = await h.request("/events/api/google/sync", "POST", { eventId: "abcdef0123456789", calendarId: "guild-calendar" });
  assert.equal(syncRes?.status, 503);
  assert.equal(decodeErrorBody(await syncRes.json()).error, "Google Calendar is not configured yet.");

  const disconnectRes = await h.request("/events/api/google/disconnect", "POST");
  assert.equal(disconnectRes?.status, 503);
  assert.equal(decodeErrorBody(await disconnectRes.json()).error, "Google Calendar is not configured yet.");

  const unknownRes = await h.request("/events/api/google/unknown", "GET");
  assert.equal(unknownRes?.status, 503);
  assert.equal(decodeErrorBody(await unknownRes.json()).error, "Google Calendar is not configured yet.");

  assert.equal(h.googleCalls(), 0);
});

test("botOperationLayer wires GoogleCalendarOff directly when Google Calendar credentials are omitted", async t => {
  const h = createHarness("live");
  t.after(() => h.close());
  await h.login(OFFICER);

  const { GOOGLE_CLIENT_ID: _clientId, GOOGLE_CLIENT_SECRET: _clientSecret, ...unconfiguredEnv } = h.env;
  const offLayer = botOperationLayer(unconfiguredEnv);

  h.database.exec("DROP TABLE event_calendar_connections");
  const statusFromOffLayer = await runLayer(offLayer, Effect.flatMap(GoogleCalendar, service => service.status(h.env, OFFICER)));
  assert.deepEqual(statusFromOffLayer, GOOGLE_CALENDAR_OFF_STATUS);

  const authResponse = await runLayer(
    offLayer,
    Effect.flatMap(GoogleCalendar, service => service.handleRequest(new Request(`${ORIGIN}/events/api/google/authorize`, { method: "POST" }), h.env, actor, h.discord(), NOW)),
  );

  assert.ok(authResponse !== null);
  assert.equal(authResponse.status, 503);
  assert.equal(decodeErrorBody(await authResponse.json()).error, "Google Calendar is not configured yet.");
  await runLayer(offLayer, Effect.flatMap(GoogleCalendar, service => service.runMaintenance(h.env, h.discord(), NOW)));
  assert.equal(h.googleCalls(), 0);
});

test("GoogleCalendarLive preserves connect, sync, error preservation, and disconnect behavior", async t => {
  const h = createHarness("live");
  t.after(() => h.close());
  await h.login(OFFICER);
  const eventId = "abcdef0123456789";
  await h.seedEvent(eventId);

  const browser = testBrowser(
    req => runLayer(h.layer, handleEventRequest(req, h.env, h.discord(), () => new Date(NOW))),
    ORIGIN,
  );

  browser.storeCookie(eventSetCookie("tt_event_session", SESSION, 86_400, "/events"), "/events");
  const csrf = await h.csrfToken();

  const authRes = await browser.fetchFromPage("/events/api/google/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
  });

  assert.equal(authRes?.status, 200);
  const target = new URL(decodeAuthorizeBody(await authRes.json()).url);
  assert.equal(target.searchParams.get("access_type"), "offline");
  assert.equal(target.searchParams.get("code_challenge_method"), "S256");
  const state = target.searchParams.get("state");
  assert.ok(state);

  const callbackRes = await browser.navigate(`/events/api/google/callback?state=${state}&code=synthetic-code`, { from: "cross-site" });
  assert.equal(callbackRes?.status, 303);
  assert.equal(callbackRes?.headers.get("Location"), "/events?google=connected");

  const statusRes = await h.request("/events/api/google/status");
  assert.equal(statusRes?.status, 200);
  assert.deepEqual(decodeStatusBody(await statusRes.json()), {
    configured: true,
    connected: true,
    disconnectPending: false,
    autoSyncCalendarId: null,
  });

  h.setSyncUnavailable(true);
  const failedSync = await h.request("/events/api/google/sync", "POST", { eventId, calendarId: "guild-calendar" });
  assert.equal(failedSync?.status, 503);
  assert.equal(decodeErrorBody(await failedSync.json()).error, "The calendar event could not be checked.");

  h.setSyncUnavailable(false);
  const synced = await h.request("/events/api/google/sync", "POST", { eventId, calendarId: "guild-calendar" });
  assert.equal(synced?.status, 200);
  const syncedBody = decodeOkBody(await synced.json());
  assert.equal(syncedBody.ok, true);
  assert.ok(syncedBody.url?.startsWith("https://calendar.google.com/"));
  assert.equal(h.googleEvents.size, 1);

  h.setRevokeUnavailable(true);
  const pendingDisconnect = await h.request("/events/api/google/disconnect", "POST");
  assert.equal(pendingDisconnect?.status, 503);
  assert.equal(decodeErrorBody(await pendingDisconnect.json()).error, "Google disconnect is pending. Try again.");

  const pendingStatus = await h.request("/events/api/google/status");
  assert.equal(pendingStatus?.status, 200);
  assert.deepEqual(decodeStatusBody(await pendingStatus.json()), {
    configured: true,
    connected: false,
    disconnectPending: true,
    autoSyncCalendarId: null,
  });

  const blockedSync = await h.request("/events/api/google/sync", "POST", { eventId, calendarId: "guild-calendar" });
  assert.equal(blockedSync?.status, 409);

  h.setRevokeUnavailable(false);
  await runLayer(h.layer, runEventMaintenance(h.env, NOW, h.discord()));
  assert.equal(h.revocations(), 2);

  const afterDisconnect = await h.request("/events/api/google/status");
  assert.equal(afterDisconnect?.status, 200);
  assert.deepEqual(decodeStatusBody(await afterDisconnect.json()), {
    configured: true,
    connected: false,
    disconnectPending: false,
    autoSyncCalendarId: null,
  });

  h.database.exec("DROP TABLE event_calendar_connections");
  const resilient = await runLayer(h.layer, eventBootstrap(h.env, h.discord(), actor, csrf, "website", NOW));
  assert.equal(resilient.google, null);
  assert.equal(resilient.events.length, 1);
});

test("removing Google Calendar infrastructure bindings drops only its optional credentials and leaves core bindings intact", async () => {
  assert.deepEqual(GOOGLE_CALENDAR_BINDING_NAMES, ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]);
  assert.deepEqual(googleCalendarSecretNames({}), []);
  assert.deepEqual(googleCalendarSecretNames({ TIGER_TEAM_GOOGLE_CALENDAR: "1" }), GOOGLE_CALENDAR_BINDING_NAMES);
  assert.deepEqual(googleCalendarInheritedBindings({}), []);
  assert.deepEqual(googleCalendarInheritedBindings({ TIGER_TEAM_GOOGLE_CALENDAR: "1" }), [
    { type: "inherit", name: "GOOGLE_CLIENT_ID" },
    { type: "inherit", name: "GOOGLE_CLIENT_SECRET" },
  ]);

  const enabledStack = await evaluateStackOffline(BotStack, {
    stage: "prod",
    processEnv: { TIGER_TEAM_GOOGLE_CALENDAR: "1" },
  });

  const disabledStack = await evaluateStackOffline(BotStack, {
    stage: "prod",
    processEnv: {},
  });

  const enabledBot = extractWorkerSnapshot(enabledStack, "Bot", "bot");
  const disabledBot = extractWorkerSnapshot(disabledStack, "Bot", "bot");

  const removedNames = [...enabledBot.bindings.keys()].filter(name => !disabledBot.bindings.has(name)).toSorted();
  const addedNames = [...disabledBot.bindings.keys()].filter(name => !enabledBot.bindings.has(name)).toSorted();

  assert.deepEqual(removedNames, ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]);
  assert.deepEqual(addedNames, []);

  assert.equal(disabledBot.bindings.get("DB")?.kind, "d1");
  assert.equal(disabledBot.bindings.get("FILES")?.kind, "r2_bucket");
  assert.equal(disabledBot.bindings.get("AH_FILES")?.kind, "r2_bucket");
  assert.equal(disabledBot.bindings.get("CRAFT_FILES")?.kind, "r2_bucket");
  assert.equal(disabledBot.bindings.get("TICK_STATE")?.kind, "r2_bucket");
  assert.equal(disabledBot.bindings.get("JOBS")?.kind, "queue");
  assert.equal(disabledBot.bindings.get("JOBS_DLQ_NAME")?.kind, "text");
  assert.equal(disabledBot.bindings.get("EVENT_OBJECT")?.kind, "durable_object_namespace");
  assert.equal(disabledBot.bindings.get("EVENT_OBJECT")?.className, "EventObject");

  for (const secretName of PRODUCTION_SECRET_NAMES) {
    assert.equal(disabledBot.bindings.get(secretName)?.kind, "inherit", `core secret ${secretName} must remain inherited`);
  }

  const program = createProgramForConfig(
    path.join(REPO_ROOT, "tools/infra-contract/tsconfig.json"),
    botContractRootFiles(REPO_ROOT),
  );

  const botConsumer = extractConsumerContract(program, {
    envFilePath: path.join(REPO_ROOT, "apps/bot/src/index.ts"),
    envTypeName: "Env",
    entryFilePath: path.join(REPO_ROOT, "apps/bot/src/main.ts"),
  });

  const findings = verifyWorkerBindings({
    snapshot: disabledBot,
    consumer: botConsumer,
    allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
    stageKindOverrides: new Map([["AI", ["ai"]]]),
  });

  assert.deepEqual(findings, [], formatFindings(findings));
});
