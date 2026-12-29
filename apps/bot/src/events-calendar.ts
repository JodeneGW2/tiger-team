import { readStreamText } from "@tiger/core/bounded-stream";
import { sha256Bytes } from "@tiger/core/crypto";
import { Base64, Base64Url } from "effect/encoding";
import * as Result from "effect/Result";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { isValidUrl, strictFields } from "@tiger/core/schema";
import { applicationDigest, applicationToken } from "./application-security.ts";
import { eventChannels, eventCookie, eventResponse, eventSetCookie, loadEventActor, privateEventJson, type EventAccessEnv, type EventActor } from "./events-access.ts";
import type { EventNamespace } from "./events-object.ts";
import { eventHeld, eventVisibleTo, type GuildEvent } from "./events-domain.ts";
import { D1Failed } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { EventCalendarStore, type EventCalendarConnectionRow, type EventCalendarMappingRow } from "./stores/event-calendar-store.ts";
import { recoverEffectVoid } from "./background-failures.ts";

const BASE = "/events/api/google";

const SCOPES = ["https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/calendar.calendarlist.readonly"];

const encoder = new TextEncoder();

const calendarId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320));

const googleHtmlLink = Schema.String.pipe(
  Schema.decodeTo(Schema.String, SchemaTransformation.trim()),
).check(Schema.makeFilter(value => {
  if (!isValidUrl(value)) return false;
  const url = new URL(value);

  return url.protocol === "https:" && ["www.google.com", "calendar.google.com"].includes(url.hostname);
}));

const decodeToken = Schema.decodeUnknownSync(Schema.Struct({
  access_token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16384)),
  expires_in: Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(86400)),
  refresh_token: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16384))),
  scope: Schema.optional(Schema.String),
}));

const decodeCredentials = Schema.decodeUnknownSync(Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
}));

const decodeGoogleEvent = Schema.decodeUnknownSync(Schema.Struct({
  id: Schema.String,
  htmlLink: Schema.optional(googleHtmlLink),
  status: Schema.optional(Schema.String),
  extendedProperties: Schema.optional(Schema.Struct({
    private: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  })),
}));

const decodeCalendarList = Schema.decodeUnknownSync(Schema.Struct({
  items: Schema.Array(Schema.Struct({
    id: calendarId,
    summary: Schema.String,
    accessRole: Schema.String,
    deleted: Schema.optional(Schema.Boolean),
  })).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  nextPageToken: Schema.optional(Schema.String),
}));

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const decodeAutoSyncInputOption = Schema.decodeUnknownOption(Schema.Struct({ calendarId: Schema.NullOr(calendarId) }), strictFields);

const decodeSyncInputOption = Schema.decodeUnknownOption(Schema.Struct({
  eventId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/u)),
  calendarId,
}), strictFields);

export interface EventCalendarEnv extends EventAccessEnv {
  readonly GOOGLE_CLIENT_ID?: string;
  readonly GOOGLE_CLIENT_SECRET?: string;
  readonly EVENT_OBJECT?: EventNamespace;
}

type Connection = EventCalendarConnectionRow;

type Mapping = EventCalendarMappingRow;

type CalendarStores = EventAccessStore | EventCalendarStore;

const failCalendar = (operation: string, cause: unknown): D1Failed =>
  cause instanceof D1Failed ? cause : new D1Failed({ operation: `events-calendar.${operation}`, cause });

const tryCalendarPromise = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  Effect.tryPromise({ try: run, catch: cause => failCalendar(operation, cause) });

export interface EventCalendarStatus {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly disconnectPending: boolean;
  readonly autoSyncCalendarId: string | null;
}

type CalendarReply = EventCalendarStatus
  | { readonly calendars: readonly { readonly id: string; readonly name: string }[] }
  | { readonly url: string }
  | { readonly ok: true; readonly url?: string };

type CalendarBody = Schema.Json;

class CalendarFailure extends Error {
  readonly status: number;
  constructor(message: string, status = 503) { super(message); this.status = status; }
}

const calendarError = (operation: string, message: string, status = 503) =>
  Effect.fail(failCalendar(operation, new CalendarFailure(message, status)));

function reply(data: CalendarReply): Response {
  return privateEventJson(data);
}

function configured(env: EventCalendarEnv): boolean { return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET); }

function unbase64(value: string): Uint8Array<ArrayBuffer> {
  const compact = value.replace(/[\t\n\f\r ]+/gu, "");

  const padded = !compact.includes("=") && compact.length % 4 >= 2
    ? compact.padEnd(compact.length + (4 - (compact.length % 4)), "=")
    : compact;

  const decoded = Base64.decode(padded);

  if (Result.isFailure(decoded)) throw decoded.failure;

  return new Uint8Array(decoded.success);
}

async function key(env: EventCalendarEnv): Promise<CryptoKey> {
  const digest = await sha256Bytes(`tiger-event-calendar-v1:${env.FORM_SECRET}`);

  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(env: EventCalendarEnv, owner: string, value: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(owner) }, await key(env), encoder.encode(value));

  return `${Base64.encode(iv)}.${Base64.encode(new Uint8Array(ciphertext))}`;
}

async function open(env: EventCalendarEnv, owner: string, value: string): Promise<string> {
  const [iv, ciphertext] = value.split(".");

  if (iv === undefined || ciphertext === undefined) throw new CalendarFailure("Connect Google Calendar again.", 409);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unbase64(iv), additionalData: encoder.encode(owner) }, await key(env), unbase64(ciphertext));

  return new TextDecoder().decode(plaintext);
}

function connection(memberId: string): Effect.Effect<Connection | null, D1Failed, EventCalendarStore> {
  return Effect.flatMap(EventCalendarStore, store => store.readConnection(memberId));
}

export function eventCalendarStatus(env: EventCalendarEnv, memberId: string): Effect.Effect<EventCalendarStatus, D1Failed, EventCalendarStore> {
  if (!configured(env)) return Effect.succeed({ configured: false, connected: false, disconnectPending: false, autoSyncCalendarId: null });

  return Effect.map(connection(memberId), row => ({
    configured: true,
    connected: row?.state === "active",
    disconnectPending: row?.state === "revoking",
    autoSyncCalendarId: row?.state === "active" ? row.auto_calendar_id : null,
  }));
}

function activeConnection(memberId: string): Effect.Effect<Connection, D1Failed, EventCalendarStore> {
  return Effect.flatMap(connection(memberId), row =>
    row === null || row.state !== "active" ? calendarError("activeConnection", "Connect Google Calendar first.", 409) : Effect.succeed(row));
}

function credentialBody(env: EventCalendarEnv, row: Connection) {
  return tryCalendarPromise("credentialBody", async () => decodeCredentials(JSON.parse(await open(env, row.member_id, row.credentials))));
}

async function googleFetch(transport: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  return transport(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(10000) });
}

function accessToken(env: EventCalendarEnv, transport: typeof fetch, row: Connection, now: string, refresh = false): Effect.Effect<string, D1Failed, EventCalendarStore> {
  return Effect.gen(function* () {
    const store = yield* EventCalendarStore;
    const current = yield* activeConnection(row.member_id);

    if (current.connection_id !== row.connection_id) return yield* calendarError("accessToken", "The calendar connection changed. Try again.", 409);
    const saved = yield* credentialBody(env, current);

    if (!refresh && Date.parse(current.expires_at) > Date.parse(now) + 60000) return saved.accessToken;
    const response = yield* tryCalendarPromise("refreshToken", () => googleFetch(transport, "https://oauth2.googleapis.com/token", { method: "POST", body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID ?? "", client_secret: env.GOOGLE_CLIENT_SECRET ?? "", grant_type: "refresh_token", refresh_token: saved.refreshToken }) }));

    if (response.status === 400 || response.status === 401) {
      yield* store.markConnectionRevoking(row.member_id, row.connection_id);

      return yield* calendarError("accessToken", "Google access ended. Connect Google Calendar again.", 409);
    }

    if (!response.ok) return yield* calendarError("accessToken", "Google Calendar is unavailable. Try again.");
    const received = yield* tryCalendarPromise("decodeToken", async () => decodeToken(await response.json()));
    const credentials = yield* tryCalendarPromise("seal", () => seal(env, row.member_id, JSON.stringify({ accessToken: received.access_token, refreshToken: received.refresh_token ?? saved.refreshToken })));
    const expiresAt = new Date(Date.parse(now) + received.expires_in * 1000).toISOString();
    const updated = yield* store.updateConnectionTokens(credentials, expiresAt, row.member_id, row.connection_id);

    if (!updated) return yield* calendarError("accessToken", "The calendar connection changed. Try again.", 409);

    return received.access_token;
  });
}

function googleApi(env: EventCalendarEnv, transport: typeof fetch, row: Connection, path: string, now: string, init: RequestInit = {}): Effect.Effect<Response, D1Failed, EventCalendarStore> {
  return Effect.gen(function* () {
    let token = yield* accessToken(env, transport, row, now);
    const request = () => tryCalendarPromise("googleApi", () => googleFetch(transport, `https://www.googleapis.com/calendar/v3${path}`, { ...init, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` } }));
    let response = yield* request();

    if (response.status === 401) { token = yield* accessToken(env, transport, row, now, true); response = yield* request(); }

    return response;
  });
}

function calendars(env: EventCalendarEnv, transport: typeof fetch, row: Connection, now: string): Effect.Effect<readonly { readonly id: string; readonly name: string }[], D1Failed, EventCalendarStore> {
  return Effect.gen(function* () {
    const entries: { id: string; name: string }[] = [];
    let page = "";

    do {
      const response = yield* googleApi(env, transport, row, `/users/me/calendarList?minAccessRole=writer&maxResults=250${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`, now);

      if (!response.ok) return yield* calendarError("calendars", "Google calendars could not be loaded.");
      const data = yield* tryCalendarPromise("decodeCalendarList", async () => decodeCalendarList(await response.json()));
      entries.push(...data.items.flatMap(item => !item.deleted && ["writer", "owner"].includes(item.accessRole) ? [{ id: item.id, name: item.summary }] : []));
      page = data.nextPageToken ?? "";

      if (entries.length > 5000) return yield* calendarError("calendars", "Too many calendars were returned.");
    } while (page);

    return entries;
  });
}

function requireCalendar(env: EventCalendarEnv, transport: typeof fetch, row: Connection, id: string, now: string): Effect.Effect<void, D1Failed, EventCalendarStore> {
  return Effect.flatMap(calendars(env, transport, row, now), list =>
    list.some(item => item.id === id) ? Effect.void : calendarError("requireCalendar", "Choose a calendar that you can change.", 403));
}

function eventFor(env: EventCalendarEnv, transport: DiscordFetch, actor: EventActor, id: string): Effect.Effect<GuildEvent, D1Failed> {
  return Effect.gen(function* () {
    const event = yield* tryCalendarPromise("eventFor", async () => env.EVENT_OBJECT?.getByName(id).read());

    if (event === undefined || event === null || event.status === "draft" || !eventVisibleTo(event, actor.canManage)) return yield* Effect.fail(failCalendar("eventFor", new CalendarFailure("Event not found.", 404)));
    const channels = yield* eventChannels(env, transport, actor).pipe(Effect.mapError(cause => failCalendar("eventFor", cause)));

    return channels.some(item => item.id === event.channelId) ? event : yield* Effect.fail(failCalendar("eventFor", new CalendarFailure("Event not found.", 404)));
  });
}

function syncEvent(env: EventCalendarEnv, transport: DiscordFetch, actor: EventActor, row: Connection, event: GuildEvent, selectedCalendar: string, now: string): Effect.Effect<string, D1Failed, CalendarStores> {
  return Effect.gen(function* () {
    const store = yield* EventCalendarStore;
    const googleId = yield* tryCalendarPromise("digest", () => applicationDigest(`tiger-event:${env.DISCORD_GUILD_ID}:${actor.memberId}:${selectedCalendar}:${event.id}`));
    yield* store.ensureSyncRow(actor.memberId, selectedCalendar, event.id, googleId);
    const leaseId = applicationToken();
    const leaseNow = new Date(Math.max(Date.now(), Date.parse(now))).toISOString();
    const leaseUntil = new Date(Date.parse(leaseNow) + 120000).toISOString();
    const claimed = yield* store.claimSyncLease(leaseId, leaseUntil, actor.memberId, selectedCalendar, event.id, leaseNow);

    if (!claimed) return yield* calendarError("syncEvent", "This calendar update is in progress. Try again.", 409);

    const work = Effect.gen(function* () {
      const saved = yield* store.readSyncRow(actor.memberId, selectedCalendar, event.id);

      if (saved.event_version === event.version && saved.url) return saved.url;
      const path = `/calendars/${encodeURIComponent(selectedCalendar)}/events/${googleId}`;
      const found = yield* googleApi(env, transport, row, path, now);

      if (![200, 404, 410].includes(found.status)) return yield* calendarError("syncEvent", "The calendar event could not be checked.");
      const current = found.status === 200 ? yield* tryCalendarPromise("decodeGoogleEvent", async () => decodeGoogleEvent(await found.json())) : null;

      const savedCancellation = event.status === "cancelled" && current?.status === "cancelled"
        && current.id === googleId && saved.google_event_id === googleId;

      if (current !== null && !savedCancellation && current.extendedProperties?.private?.["tigerEvent"] !== event.id) return yield* calendarError("syncEvent", "This calendar entry belongs to another event.", 409);
      const currentActor = yield* loadEventActor(env, transport, actor.memberId);

      if (currentActor instanceof Response) return yield* calendarError("syncEvent", "Current guild membership could not be checked.", 403);
      const latest = yield* eventFor(env, transport, currentActor, event.id);

      if (latest.version !== event.version) return yield* calendarError("syncEvent", "The event changed. Try again.", 409);
      let url = saved.url || new URL(`/events?event=${event.id}`, env.PUBLIC_SITE_ORIGIN).href;

      if (event.status === "cancelled") {
        if (current !== null && current.status !== "cancelled") {
          const removed = yield* googleApi(env, transport, row, path, now, { method: "DELETE" });

          if (![200, 204, 404, 410].includes(removed.status)) return yield* calendarError("syncEvent", "The calendar event could not be cancelled.");
        }
      } else {
        const payload = { summary: event.title, description: `${event.description}\n\n${new URL(`/events?event=${event.id}`, env.PUBLIC_SITE_ORIGIN).href}`, start: { dateTime: event.startsAt, timeZone: event.timeZone }, end: { dateTime: event.endsAt, timeZone: event.timeZone }, extendedProperties: { private: { tigerEvent: event.id, tigerGuild: env.DISCORD_GUILD_ID } } };
        const target = current === null ? `/calendars/${encodeURIComponent(selectedCalendar)}/events` : path;
        const written = yield* googleApi(env, transport, row, target, now, { method: current === null ? "POST" : "PATCH", body: JSON.stringify(current === null ? { ...payload, id: googleId } : payload) });

        if (written.status === 409) return yield* calendarError("syncEvent", "The calendar entry was saved. Try again to confirm it.", 409);

        if (!written.ok) return yield* calendarError("syncEvent", "The calendar event could not be saved.");
        const result = yield* tryCalendarPromise("decodeGoogleEvent", async () => decodeGoogleEvent(await written.json()));

        if (result.id !== googleId) return yield* calendarError("syncEvent", "The calendar returned a different event.");
        url = result.htmlLink ?? url;
      }

      yield* store.updateSyncVersion(event.version, url, actor.memberId, selectedCalendar, event.id, leaseId);

      return url;
    });

    const release = () => store.releaseSyncLease(actor.memberId, selectedCalendar, event.id, leaseId);
    const exit = yield* Effect.exit(work).pipe(Effect.onInterrupt(() => recoverEffectVoid("events_calendar_recovery", "release_sync_lease", release())));
    yield* release();

    return yield* exit;
  });
}

async function jsonBody(request: Request): Promise<CalendarBody | null> {
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") return null;

  try {
    const text = await readStreamText(request.body, 8192);

    if (text === null) return null;

    return decodeJson(JSON.parse(text, (keyName, entry) => keyName === "__proto__" ? undefined : entry));
  } catch { return null; }
}

function revoke(env: EventCalendarEnv, transport: typeof fetch, row: Connection): Effect.Effect<void, D1Failed, EventCalendarStore> {
  return Effect.gen(function* () {
    const saved = yield* credentialBody(env, row);
    const response = yield* tryCalendarPromise("revoke", () => googleFetch(transport, "https://oauth2.googleapis.com/revoke", { method: "POST", body: new URLSearchParams({ token: saved.refreshToken }) }));

    if (!response.ok && response.status !== 400) return yield* calendarError("revoke", "Google disconnect is pending. Try again.");
    yield* Effect.flatMap(EventCalendarStore, store => store.deleteRevokingConnection(row.member_id, row.connection_id));
  });
}

const mapCalendarFailure = (failure: D1Failed): Response => {
  const error = failure.cause;

  return eventResponse({ error: error instanceof CalendarFailure ? error.message : "Google Calendar is unavailable. Try again." }, error instanceof CalendarFailure ? error.status : 503);
};

export function handleEventCalendar(request: Request, env: EventCalendarEnv, actor: EventActor, transport: DiscordFetch, now: string): Effect.Effect<Response | null, never, CalendarStores> {
  const url = new URL(request.url);

  if (!url.pathname.startsWith(`${BASE}/`)) return Effect.succeed(null);
  const action = url.pathname.slice(BASE.length + 1);

  if (action === "status" && request.method === "GET") {
    if (!configured(env)) return Effect.succeed(reply({ configured: false, connected: false, disconnectPending: false, autoSyncCalendarId: null }));

    return eventCalendarStatus(env, actor.memberId).pipe(Effect.map(reply), Effect.catch(failure => Effect.succeed(mapCalendarFailure(failure))));
  }

  if (!configured(env)) return Effect.succeed(eventResponse({ error: "Google Calendar is not configured yet." }, 503));

  if (action === "authorize" && request.method === "POST") {
    return Effect.gen(function* () {
      if ((yield* connection(actor.memberId))?.state === "revoking") return eventResponse({ error: "Finish disconnecting Google Calendar before connecting again." }, 409);
      const session = eventCookie(request, "tt_event_session");

      if (session === null) return eventResponse({ error: "Sign in with Discord again." }, 401);
      const state = applicationToken();
      const browser = applicationToken();
      const stateHash = yield* tryCalendarPromise("digest", () => applicationDigest(state));
      const verifier = `${applicationToken()}${applicationToken()}`;
      const challenge = Base64Url.encode(yield* tryCalendarPromise("digest", () => sha256Bytes(verifier)));
      const browserHash = yield* tryCalendarPromise("digest", () => applicationDigest(browser));
      const sessionHash = yield* tryCalendarPromise("digest", () => applicationDigest(session));
      const sealedVerifier = yield* tryCalendarPromise("seal", () => seal(env, stateHash, verifier));
      const expiresAt = new Date(Date.parse(now) + 600000).toISOString();
      yield* Effect.flatMap(EventCalendarStore, store => store.createState(stateHash, actor.memberId, browserHash, sessionHash, sealedVerifier, expiresAt));
      const target = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      target.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID ?? "", redirect_uri: new URL(`${BASE}/callback`, env.PUBLIC_SITE_ORIGIN).href, response_type: "code", scope: SCOPES.join(" "), state, access_type: "offline", prompt: "consent", code_challenge: challenge, code_challenge_method: "S256" }).toString();
      const response = reply({ url: target.href });
      response.headers.set("Set-Cookie", eventSetCookie("tt_event_google", browser, 600));

      return response;
    }).pipe(Effect.catch(failure => Effect.succeed(mapCalendarFailure(failure))));
  }

  if (action === "callback" && request.method === "GET") {
    const googleFailed = () => new Response(null, { status: 303, headers: { Location: "/events?google=error", "Cache-Control": "no-store", "Set-Cookie": eventSetCookie("tt_event_google", "", 0) } });
    const state = url.searchParams.get("state") ?? "";
    const browser = eventCookie(request, "tt_event_google");
    const session = eventCookie(request, "tt_event_session");

    if (!/^[a-f0-9]{32}$/u.test(state) || browser === null || session === null) return Effect.succeed(googleFailed());

    return Effect.gen(function* () {
      const store = yield* EventCalendarStore;
      const stateHash = yield* tryCalendarPromise("digest", () => applicationDigest(state));
      const browserHash = yield* tryCalendarPromise("digest", () => applicationDigest(browser));
      const sessionHash = yield* tryCalendarPromise("digest", () => applicationDigest(session));
      const verifier = yield* store.consumeState(stateHash, actor.memberId, browserHash, sessionHash, now);

      if (verifier === null) return googleFailed();
      const code = url.searchParams.get("code");

      if (!code || code.length > 4096 || url.searchParams.has("error")) return googleFailed();
      const openedVerifier = yield* tryCalendarPromise("open", () => open(env, stateHash, verifier));
      const response = yield* tryCalendarPromise("token", () => googleFetch(transport, "https://oauth2.googleapis.com/token", { method: "POST", body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID ?? "", client_secret: env.GOOGLE_CLIENT_SECRET ?? "", redirect_uri: new URL(`${BASE}/callback`, env.PUBLIC_SITE_ORIGIN).href, grant_type: "authorization_code", code, code_verifier: openedVerifier }) }));

      if (!response.ok) return googleFailed();
      const tokens = yield* tryCalendarPromise("decodeToken", async () => decodeToken(await response.json()));

      if (!tokens.refresh_token || tokens.scope !== undefined && !SCOPES.every(scope => tokens.scope?.split(" ").includes(scope))) return googleFailed();
      const refreshToken = tokens.refresh_token;
      const credentials = yield* tryCalendarPromise("seal", () => seal(env, actor.memberId, JSON.stringify({ accessToken: tokens.access_token, refreshToken })));
      const connectionId = applicationToken();
      const expiresAt = new Date(Date.parse(now) + tokens.expires_in * 1000).toISOString();
      const saved = yield* store.upsertConnectionFromState(actor.memberId, connectionId, credentials, expiresAt, now, stateHash);

      if (!saved) {
        yield* tryCalendarPromise("revoke", () => googleFetch(transport, "https://oauth2.googleapis.com/revoke", { method: "POST", body: new URLSearchParams({ token: refreshToken }) }));

        return googleFailed();
      }

      yield* store.deleteState(stateHash);
      yield* store.resetMemberSyncVersions(actor.memberId);

      return new Response(null, { status: 303, headers: { Location: "/events?google=connected", "Cache-Control": "no-store", "Set-Cookie": eventSetCookie("tt_event_google", "", 0) } });
    }).pipe(Effect.catch(() => Effect.succeed(googleFailed())));
  }

  if (action === "disconnect" && request.method === "POST") {
    return Effect.gen(function* () {
      const store = yield* EventCalendarStore;
      yield* store.deleteMemberStates(actor.memberId);
      const row = yield* connection(actor.memberId);

      if (row === null) return reply({ ok: true });
      yield* store.markConnectionRevoking(actor.memberId, row.connection_id);
      yield* revoke(env, transport, row);

      return reply({ ok: true });
    }).pipe(Effect.catch(failure => Effect.succeed(mapCalendarFailure(failure))));
  }

  const isKnownActiveAction = (action === "calendars" && request.method === "GET")
    || ((action === "auto-sync" || action === "sync") && request.method === "POST");

  if (!isKnownActiveAction) return Effect.succeed(eventResponse({ error: "Calendar action not found." }, 404));

  return Effect.gen(function* () {
    const store = yield* EventCalendarStore;
    const row = yield* activeConnection(actor.memberId);

    if (action === "calendars" && request.method === "GET") return reply({ calendars: yield* calendars(env, transport, row, now) });

    if (action === "auto-sync" && request.method === "POST") {
      if (!actor.canManage) return eventResponse({ error: "Only a current officer can set automatic calendar sync." }, 403);
      const input = decodeAutoSyncInputOption(yield* tryCalendarPromise("jsonBody", () => jsonBody(request)));

      if (Option.isNone(input)) return eventResponse({ error: "Choose a calendar." }, 400);

      if (input.value.calendarId !== null) yield* requireCalendar(env, transport, row, input.value.calendarId, now);
      yield* store.updateAutoCalendar(input.value.calendarId, actor.memberId, row.connection_id);

      return reply({ ok: true });
    }

    const input = decodeSyncInputOption(yield* tryCalendarPromise("jsonBody", () => jsonBody(request)));

    if (Option.isNone(input)) return eventResponse({ error: "Choose an event and calendar." }, 400);
    const event = yield* eventFor(env, transport, actor, input.value.eventId);
    yield* requireCalendar(env, transport, row, input.value.calendarId, now);

    return reply({ ok: true, url: yield* syncEvent(env, transport, actor, row, event, input.value.calendarId, now) });
  }).pipe(Effect.catch(failure => Effect.succeed(mapCalendarFailure(failure))));
}

export function runEventCalendarMaintenance(env: EventCalendarEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, CalendarStores> {
  if (!configured(env) || env.EVENT_OBJECT === undefined) return Effect.void;

  return Effect.gen(function* () {
    const store = yield* EventCalendarStore;
    yield* store.pruneExpiredStates(now);
    const rows = yield* store.listConnections();

    for (const row of rows) {
      yield* Effect.gen(function* () {
        if (row.state === "revoking") {
          yield* revoke(env, transport, row);

          return;
        }

        const actor = yield* loadEventActor(env, transport, row.member_id);

        if (actor instanceof Response) return;

        if (!actor.canManage && row.auto_calendar_id !== null) yield* store.clearAutoCalendar(row.member_id, row.connection_id);
        const saved = yield* store.listMemberSyncRows(row.member_id);
        const mappings: Mapping[] = [...saved];

        if (actor.canManage && row.auto_calendar_id !== null) {
          const autoCalendarId = row.auto_calendar_id;
          const candidates = yield* store.listAutoSyncCandidates(row.connected_at);

          for (const candidate of candidates) {
            yield* Effect.gen(function* () {
              const event = yield* eventFor(env, transport, actor, candidate.id);

              if (eventHeld(event)) return;

              if (!mappings.some(item => item.event_id === event.id && item.calendar_id === autoCalendarId)) mappings.push({ member_id: actor.memberId, calendar_id: autoCalendarId, event_id: event.id, google_event_id: "", event_version: 0, url: "" });
            }).pipe(program => recoverEffectVoid("events_calendar_recovery", "collect_auto_calendar_candidate", program));
          }
        }

        for (const mapping of mappings) {
          yield* Effect.gen(function* () {
            const event = yield* eventFor(env, transport, actor, mapping.event_id);

            if (event.version === mapping.event_version) return;
            yield* requireCalendar(env, transport, row, mapping.calendar_id, now);
            yield* syncEvent(env, transport, actor, row, event, mapping.calendar_id, now);
          }).pipe(program => recoverEffectVoid("events_calendar_recovery", "sync_calendar_mapping", program));
        }
      }).pipe(program => recoverEffectVoid("events_calendar_recovery", "sync_member_calendar", program));
    }
  });
}
