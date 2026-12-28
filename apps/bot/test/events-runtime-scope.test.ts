import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test, type TestContext } from "node:test";
import type { StoreCounts } from "./store-runtime-tracker.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import type { Env } from "../src/index.ts";
import type { WaitUntilContext } from "../src/stores/d1.ts";
import type { EventInput, GuildEvent } from "../src/events-domain.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "node:cloudflare-workers-stub", shortCircuit: true };
    }

    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "node:cloudflare-workers-stub") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
      };
    }

    return nextLoad(url, context);
  },
});

after(() => {
  hooks.deregister();
});

const [
  { handleRequest, default: worker },
  { applicationDigest, applicationSignatures },
  { calendarToken },
  { handleEventCalendar, runEventCalendarMaintenance },
  { decodeEventInput, roleOptions },
  { runEventMaintenance },
  { runEventCreate, retryEventRepeatCreate },
  { runEventDelete },
  { runEventCancelSeries },
  { beginEventRepeatCreate, dismissEventRepeatCreate, listEventRepeatCreates, runEventRepeatMaintenance },
  { startEventSeries, cancelEventSeries, runEventSeriesMaintenance },
  { readCardCharacters, rosterDetails },
  { convertedSeats, defaultRaiders, moveOptionalRaidCards, moveScheduledRaidCards, raidMemberDecisions, restoreClearedAutomaticSeats, syncRaidRecord },
  { rosterSeats },
  { openRosterActivity, rosterApi },
  { drainPendingSignupCharacters, drainPendingSignupObligations },
  { readEventPage },
  { EventObject },
  { pruneCalendarCommands },
  { runAddonSettlementMaintenance },
  { confirmInstallRequest, pollInstallRequest, startInstallRequest },
  { sqliteEventSql },
  { AddonCalendarStore },
  { EventAccessStore },
  { EventCalendarStore },
  { EventIndexStore },
  { EventProjectionStore },
  { EventRaidStore },
  { EventRepeatStore },
  { EventRosterStore },
  { EventSeriesStore },
  { trackLayer, trackRuntimeOpens },
  { run, runWithStores, withTestStores },
] = await Promise.all([
  import("../src/index.ts"),
  import("../src/application-security.ts"),
  import("../src/calendar.ts"),
  import("../src/events-calendar.ts"),
  import("../src/events-domain.ts"),
  import("../src/events.ts"),
  import("../src/events-create-action.ts"),
  import("../src/events-delete-action.ts"),
  import("../src/events-cancel-series-action.ts"),
  import("../src/events-repeat.ts"),
  import("../src/events-series.ts"),
  import("../src/events-card-icons.ts"),
  import("../src/events-raid-record.ts"),
  import("../src/events-roster.ts"),
  import("../src/events-rosters.ts"),
  import("../src/events-signup-projection.ts"),
  import("../src/events-page.ts"),
  import("../src/events-object.ts"),
  import("../src/addon-calendar.ts"),
  import("../src/addon-api.ts"),
  import("../src/domain/addon-sync.ts"),
  import("./event-store-fixture.ts"),
  import("../src/stores/addon-calendar-store.ts"),
  import("../src/stores/event-access-store.ts"),
  import("../src/stores/event-calendar-store.ts"),
  import("../src/stores/event-index-store.ts"),
  import("../src/stores/event-projection-store.ts"),
  import("../src/stores/event-raid-store.ts"),
  import("../src/stores/event-repeat-store.ts"),
  import("../src/stores/event-roster-store.ts"),
  import("../src/stores/event-series-store.ts"),
  import("./store-runtime-tracker.ts"),
  import("./run-effect.ts"),
]);

const NOW = "2026-11-02T18:00:00.000Z";

const FUTURE = "2026-11-10T02:00:00.000Z";

const GUILD = "200000000000000001";

const MEMBER = "400000000000000001";

const CHANNEL = "300000000000000001";

const EVENT_ID = "abcdef0123456789";

const SECRET = "synthetic-form-secret-with-more-than-32-characters";

const ORIGIN = "https://tigerteam.gg";

const SESSION = "a".repeat(32);

const PERMS = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n));

const NOOP_CONTEXT: WaitUntilContext = { waitUntil() {} };

function createTracker(t: TestContext) {
  const runtimes = new Set<Layer.MemoMap>();
  const layers: StoreCounts[] = [];
  const openState = trackRuntimeOpens(t);

  trackLayer(t, AddonCalendarStore, runtimes, layers);
  trackLayer(t, EventAccessStore, runtimes, layers);
  trackLayer(t, EventCalendarStore, runtimes, layers);
  trackLayer(t, EventIndexStore, runtimes, layers);
  trackLayer(t, EventProjectionStore, runtimes, layers);
  trackLayer(t, EventRaidStore, runtimes, layers);
  trackLayer(t, EventRepeatStore, runtimes, layers);
  trackLayer(t, EventRosterStore, runtimes, layers);
  trackLayer(t, EventSeriesStore, runtimes, layers);

  const reset = (): void => {
    openState.reset();
    runtimes.clear();

    for (const counts of layers) {
      counts.runtimes.clear();
      counts.calls = 0;
      counts.acquisitions = 0;
      counts.releases = 0;
    }
  };

  const assertOpens = (expected: number, label: string): void => {
    assert.equal(openState.opens, expected, `${label}: expected ${expected} runtime opens, got ${openState.opens}`);
    assert.equal(openState.disposes, expected, `${label}: expected ${expected} runtime disposes, got ${openState.disposes}`);

    for (const counts of layers) {
      assert.equal(counts.releases, counts.acquisitions, `${label}: unreleased store layer`);
    }

    assert.ok(runtimes.size <= expected, `${label}: expected at most ${expected} acquired runtimes, got ${runtimes.size}`);
  };

  reset();

  return { reset, assertOpens, snapshot: () => ({ opens: openState.opens, disposes: openState.disposes, runtimes: runtimes.size }) };
}

function makeFixture(t: TestContext) {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'gm', ?)").run(MEMBER, NOW);

  const event: GuildEvent = {
    ...decodeEventInput({
      title: "Dungeon",
      description: "Synthetic",
      startsAt: FUTURE,
      endsAt: "2026-11-10T04:00:00.000Z",
      timeZone: "America/Chicago",
      channelId: CHANNEL,
      status: "published",
      options: [{ id: "yes", label: "Attend", capacity: null }],
    }),
    id: EVENT_ID,
    status: "published",
    creatorId: MEMBER,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    attendees: [],
  };

  database.prepare("INSERT INTO event_index (id, channel_id, starts_at, ends_at, status, created_at) VALUES (?, ?, ?, ?, 'published', ?)").run(EVENT_ID, CHANNEL, event.startsAt, event.endsAt, NOW);

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_PUBLIC_KEY: "00",
    DISCORD_CLIENT_SECRET: "synthetic-client",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_ACTIVITY_MODE: "ready",
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: ORIGIN,
    GOOGLE_CLIENT_ID: "synthetic-google-client",
    GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
    ASSETS: { fetch: async () => new Response('<html><script type="application/json" data-events-bootstrap></script></html>', { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }) },
    FILES: { get: async () => null },
    JOBS: { send: async () => undefined },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { run: async () => ({ response: "ready" }) },
    EVENT_OBJECT: {
      getByName: () => ({
        read: async () => event,
        create: async () => ({ event }),
        signup: async () => ({ event }),
        edit: async () => ({ event }),
        transition: async () => ({ event }),
        wake: async () => undefined,
      }),
    },
  };

  const transport: typeof fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname === `/api/v10/guilds/${GUILD}/members/${MEMBER}`) return Response.json({ user: { id: MEMBER, username: "Member" }, roles: [] });

    if (url.pathname === `/api/v10/guilds/${GUILD}`) return Response.json({ owner_id: MEMBER });

    if (url.pathname.endsWith("/roles")) return Response.json([{ id: GUILD, permissions: PERMS }]);

    if (url.pathname.endsWith("/channels")) return Response.json([{ id: CHANNEL, guild_id: GUILD, name: "events", type: 0, permission_overwrites: [] }]);

    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "tok", refresh_token: "ref", expires_in: 3600, scope: "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly" });

    if (url.hostname === "www.googleapis.com" && url.pathname.endsWith("/calendarList")) return Response.json({ items: [{ id: "cal-1", summary: "Cal", accessRole: "writer" }] });

    return new Response(null, { status: 404 });
  };

  const clock = () => new Date(NOW);

  return { database, d1, env, event, transport, clock };
}

test("calendarFeed opens zero runtimes on invalid tokens and one disposed runtime on valid feeds", async t => {
  const { database, env, transport, clock } = makeFixture(t);
  const tracker = createTracker(t);

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (1, ?, '2026-11-10T05:00:00.000Z', 'MC', 'MC', 40, 0, 'planned')").run(FUTURE);

  const bad = await handleRequest(new Request(`${ORIGIN}/calendar/invalid.ics`), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(bad.status, 404);
  tracker.assertOpens(0, "invalid calendar token");

  const wrongMethod = await handleRequest(new Request(`${ORIGIN}/calendar/invalid.ics`, { method: "POST" }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(wrongMethod.status, 405);
  tracker.assertOpens(0, "wrong calendar method");

  const token = await calendarToken(MEMBER, SECRET);
  tracker.reset();
  const ok = await handleRequest(new Request(`${ORIGIN}/calendar/${token}.ics`), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(ok.status, 200);
  tracker.assertOpens(1, "valid calendar feed");
});

test("handleEventRequest rejects unauthenticated requests with zero opens and shares one disposed runtime for authenticated API and HTML streaming", async t => {
  const { database, env, transport, clock } = makeFixture(t);
  const tracker = createTracker(t);

  const badPath = await handleRequest(new Request(`${ORIGIN}/events/%ZZ`), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(badPath.status, 400);
  tracker.assertOpens(0, "malformed event path");

  const unauth = await handleRequest(new Request(`${ORIGIN}/events/api/bootstrap`), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(unauth.status, 401);
  tracker.assertOpens(0, "missing session cookie");

  const badCookie = await handleRequest(new Request(`${ORIGIN}/events/api/bootstrap`, { headers: { Cookie: "tt_event_session=not-hex" } }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(badCookie.status, 401);
  tracker.assertOpens(0, "malformed session cookie");

  const badCallback = await handleRequest(new Request(`${ORIGIN}/events/auth/callback?state=bad`), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(badCallback.status, 400);
  tracker.assertOpens(0, "invalid oauth callback state");

  database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(await applicationDigest(SESSION), MEMBER, FUTURE);

  tracker.reset();
  const bootstrap = await handleRequest(new Request(`${ORIGIN}/events/api/bootstrap`, { headers: { Cookie: `tt_event_session=${SESSION}` } }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(bootstrap.status, 200);
  tracker.assertOpens(1, "authenticated bootstrap");

  tracker.reset();
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "HTMLRewriter");

  class StubHTMLRewriter {
    private handler: ((element: { setInnerContent: (content: Response | string) => void }) => void) | undefined;

    on(_selector: string, handlers: { element?: (element: { setInnerContent: (content: Response | string) => void }) => void }) {
      this.handler = handlers.element;

      return this;
    }

    transform(response: Response): Response {
      const handler = this.handler;
      let injected: Response | undefined;

      handler?.({
        setInnerContent(content) {
          if (content instanceof Response) injected = content;
        },
      });

      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(await response.text()));

          if (injected !== undefined) controller.enqueue(encoder.encode(await injected.text()));
          controller.close();
        },
      });

      return new Response(body, { status: response.status, headers: response.headers });
    }
  }

  Object.defineProperty(globalThis, "HTMLRewriter", { value: StubHTMLRewriter, configurable: true, writable: true });

  t.after(() => {
    if (previousDescriptor === undefined) Reflect.deleteProperty(globalThis, "HTMLRewriter");
    else Object.defineProperty(globalThis, "HTMLRewriter", previousDescriptor);
  });

  const html = await handleRequest(new Request(`${ORIGIN}/events`, { headers: { Cookie: `tt_event_session=${SESSION}` } }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(html.status, 200);
  const body = await html.text();
  assert.ok(body.includes(EVENT_ID));
  tracker.assertOpens(1, "authenticated events HTML page stream");
});

test("handleActivityRequest rejects invalid inputs with zero opens and shares one disposed runtime for valid calls", async t => {
  const { database, env, transport, clock } = makeFixture(t);
  const tracker = createTracker(t);
  const activityOrigin = `https://${env.DISCORD_APPLICATION_ID}.discordsays.com`;

  const badOrigin = await handleRequest(new Request(`${ORIGIN}/activity/api/attempt`, { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" }, body: "{}" }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(badOrigin.status, 403);
  tracker.assertOpens(0, "activity wrong origin");

  const badBody = await handleRequest(new Request(`${ORIGIN}/activity/api/attempt`, { method: "POST", headers: { Origin: activityOrigin, "Content-Type": "application/json" }, body: "{\"extra\":1}" }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(badBody.status, 400);
  tracker.assertOpens(0, "activity invalid attempt body");

  const noBearer = await handleRequest(new Request(`${ORIGIN}/activity/events/api/bootstrap`), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(noBearer.status, 401);
  tracker.assertOpens(0, "activity missing bearer");

  tracker.reset();
  const attempt = await handleRequest(new Request(`${ORIGIN}/activity/api/attempt`, { method: "POST", headers: { Origin: activityOrigin, "Content-Type": "application/json" }, body: "{}" }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(attempt.status, 200);
  tracker.assertOpens(1, "activity valid attempt");

  const bearer = "b".repeat(32);
  database.prepare("INSERT INTO event_activity_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(await applicationDigest(bearer), MEMBER, FUTURE);
  const csrf = await applicationSignatures(SECRET).sign("activity-csrf", bearer);

  tracker.reset();
  const bootstrap = await handleRequest(new Request(`${ORIGIN}/activity/events/api/bootstrap`, { headers: { Authorization: `Bearer ${bearer}` } }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(bootstrap.status, 200);
  tracker.assertOpens(1, "activity authenticated bootstrap");

  tracker.reset();
  const logout = await handleRequest(new Request(`${ORIGIN}/activity/api/logout`, { method: "POST", headers: { Authorization: `Bearer ${bearer}`, Origin: activityOrigin, "X-CSRF-Token": csrf } }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(logout.status, 200);
  tracker.assertOpens(1, "activity logout");
});

test("handleEventCalendar and runEventCalendarMaintenance scope runtime opens properly", async t => {
  const { database, env, transport } = makeFixture(t);
  const tracker = createTracker(t);
  const actor = { memberId: MEMBER, displayName: "Member", roles: [], canManage: true, isOwner: true };

  const { GOOGLE_CLIENT_ID: _c, GOOGLE_CLIENT_SECRET: _s, ...unconfigured } = env;
  const statusProgram = handleEventCalendar(new Request(`${ORIGIN}/events/api/google/status`), unconfigured, actor, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW);
  assert.equal(Exit.isExit(statusProgram), true);
  const statusRes = await run(unconfigured, statusProgram);
  assert.equal(statusRes?.status, 200);
  tracker.reset();

  const maintProgram = runEventCalendarMaintenance(unconfigured, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW);
  assert.equal(Exit.isExit(maintProgram), true);
  await run(unconfigured, maintProgram);
  tracker.reset();

  const unknownProgram = handleEventCalendar(new Request(`${ORIGIN}/events/api/google/unknown`), env, actor, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), NOW);
  assert.equal(Exit.isExit(unknownProgram), true);
  const unknown = await run(env, unknownProgram);
  assert.equal(unknown?.status, 404);
  tracker.reset();

  database.prepare("INSERT INTO event_calendar_states (state_hash, member_id, browser_hash, session_hash, verifier, expires_at) VALUES ('expired', ?, 'b', 's', 'v', '2026-11-01T00:00:00.000Z')").run(MEMBER);
  tracker.reset();
  await withTestStores(env, stores => runWithStores(stores, runEventMaintenance(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));
  tracker.assertOpens(1, "shared tick runtime passed to runEventMaintenance");

  assert.ok(Predicate.isFunction(worker.scheduled));
});

test("series, repeat, create, delete, and cancel-series scope runtime opens properly", async t => {
  const { database, d1, env, event, transport } = makeFixture(t);
  const tracker = createTracker(t);
  const actor = { memberId: MEMBER, displayName: "Member", roles: [], canManage: true, isOwner: true };
  const objects = env.EVENT_OBJECT;
  assert.ok(objects !== undefined);

  const badRepeat = beginEventRepeatCreate(objects, {
    actorId: MEMBER,
    key: "k",
    input: decodeEventInput({ title: "Rep", description: "", startsAt: FUTURE, endsAt: "2026-11-10T04:00:00.000Z", timeZone: "America/Chicago", channelId: CHANNEL, status: "published", options: [{ id: "yes", label: "Yes", capacity: null }] }),
    occurrenceIds: ["bad"],
    now: NOW,
  });

  assert.ok(Exit.isExit(badRepeat) && Exit.isSuccess(badRepeat) && Predicate.hasProperty(badRepeat.value, "kind"));
  assert.equal(badRepeat.value.kind, "denied");
  tracker.assertOpens(0, "invalid repeat create input");

  const badDismiss = dismissEventRepeatCreate("not-hex", NOW);
  assert.ok(Exit.isExit(badDismiss) && Exit.isSuccess(badDismiss));
  assert.deepEqual(badDismiss.value, { kind: "not_found" });
  tracker.assertOpens(0, "invalid repeat dismiss id");

  const emptyList = listEventRepeatCreates(MEMBER, [], "open", NOW);
  assert.ok(Exit.isExit(emptyList) && Exit.isSuccess(emptyList));
  assert.deepEqual(emptyList.value, []);
  tracker.assertOpens(0, "empty channel list repeat query");

  const badRetry = retryEventRepeatCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: MEMBER, verifiedMember: actor, batchId: "bad", source: "website", now: NOW });
  assert.equal(Exit.isExit(badRetry) && Exit.isSuccess(badRetry) && Predicate.hasProperty(badRetry.value, "kind") ? badRetry.value.kind : undefined, "refused");
  tracker.assertOpens(0, "invalid repeat retry id");

  const nonOfficerRetry = retryEventRepeatCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: MEMBER, verifiedMember: { ...actor, canManage: false }, batchId: "1111111111111111", source: "website", now: NOW });
  assert.equal(Exit.isExit(nonOfficerRetry) && Exit.isSuccess(nonOfficerRetry) && Predicate.hasProperty(nonOfficerRetry.value, "kind") ? nonOfficerRetry.value.kind : undefined, "refused");
  tracker.assertOpens(0, "non-officer repeat retry");

  const badDeleteProgram = runEventDelete(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: MEMBER, verifiedMember: actor, eventId: "bad", version: 1, source: "website" });
  assert.equal(Exit.isExit(badDeleteProgram), true);
  const badDelete = await run(env, badDeleteProgram);
  assert.equal(badDelete.kind, "invalid");
  tracker.reset();

  const badCancelSeriesProgram = runEventCancelSeries(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: MEMBER, verifiedMember: actor, eventId: "bad", source: "website", now: NOW });
  assert.equal(Exit.isExit(badCancelSeriesProgram), true);
  const badCancelSeries = await run(env, badCancelSeriesProgram);
  assert.equal(badCancelSeries.kind, "invalid");
  tracker.reset();

  const savedEvents = new Map<string, GuildEvent>();

  const memObjects = {
    getByName: (id: string) => ({
      read: async () => savedEvents.get(id) ?? null,
      create: async (cid: string, input: EventInput, creatorId: string, now: string, seriesId?: string) => {
        const next: GuildEvent = seriesId === undefined
          ? { ...input, id: cid, creatorId, createdAt: now, updatedAt: now, version: 1, attendees: [] }
          : { ...input, id: cid, creatorId, createdAt: now, updatedAt: now, version: 1, attendees: [], seriesId };

        savedEvents.set(cid, next);

        return { event: next };
      },
      signup: async () => ({ event }),
      edit: async () => ({ event }),
      transition: async (status: "published" | "cancelled", now: string) => {
        const current = savedEvents.get(id) ?? event;
        const next = { ...current, status, updatedAt: now, version: current.version + 1 };
        savedEvents.set(id, next);

        return { event: next };
      },
      peekCreate: async () => null,
      wake: async () => undefined,
    }),
  };

  const repeatNow = new Date().toISOString();
  const repeatStart = Date.parse(repeatNow) + 30 * 86_400_000;

  const repeatInput = decodeEventInput({
    title: "Repeat Dungeon",
    description: "Synthetic",
    startsAt: new Date(repeatStart).toISOString(),
    endsAt: new Date(repeatStart + 2 * 3_600_000).toISOString(),
    timeZone: "America/Chicago",
    channelId: CHANNEL,
    status: "published",
    options: [{ id: "yes", label: "Yes", capacity: null }],
    repeat: { frequency: "weekly", interval: 1, count: 3 },
  });

  tracker.reset();

  const created = await run(d1, runEventCreate({ ...env, EVENT_OBJECT: memObjects }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER,
    verifiedMember: actor,
    channels: [{ id: CHANNEL, name: "events", canManageThreads: true }],
    input: repeatInput,
    key: "repeat-key-000001",
    source: "website",
    now: repeatNow,
    requireOfficer: true,
  }));

  assert.equal(created.kind, "applied");
  tracker.assertOpens(1, "multi-occurrence repeat create");

  const seriesInput = decodeEventInput({
    title: "Weekly Raid",
    description: "Synthetic",
    startsAt: FUTURE,
    endsAt: "2026-11-10T04:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: CHANNEL,
    status: "published",
    options: [{ id: "yes", label: "Yes", capacity: null }],
  });

  tracker.reset();
  const started = await run(d1, startEventSeries(memObjects, MEMBER, seriesInput, null, "series-key-000001", NOW));
  assert.ok("event" in started && started.event.seriesId !== undefined);
  tracker.assertOpens(1, "startEventSeries");

  tracker.reset();
  await run(d1, cancelEventSeries(memObjects, started.event.seriesId, NOW));
  tracker.assertOpens(1, "cancelEventSeries");

  database.prepare("INSERT INTO event_series (id, creator_id, input_json, until_date, next_index, status, cancel_due_at, created_at, updated_at) VALUES ('due-series', ?, ?, NULL, 0, 'cancelled', ?, ?, ?)").run(MEMBER, JSON.stringify(seriesInput), Date.parse(NOW), NOW, NOW);

  tracker.reset();

  await withTestStores(env, async stores => {
    await runWithStores(stores, runEventSeriesMaintenance(memObjects, NOW));
    await runWithStores(stores, runEventRepeatMaintenance(memObjects, NOW));
  });

  tracker.assertOpens(1, "series and repeat maintenance sharing one runtime with due work");
});

test("projection, raid record, roster, and card icons scope runtime opens properly", async t => {
  const { database, d1, env, event, transport, clock } = makeFixture(t);
  const tracker = createTracker(t);
  const objects = env.EVENT_OBJECT;
  assert.ok(objects !== undefined);

  const MEMBER_TWO = "400000000000000002";
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Second', 'raider', ?)").run(MEMBER_TWO, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alden', 'Vane', 'warrior', 'Protection', 'tank', 1)").run(MEMBER);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, ?, 'Bram', 'Vane', 'paladin', 'Protection', 'tank', 1)").run(MEMBER_TWO);

  const counted = countD1(d1);

  const expectSettledZero = async <A>(program: Effect.Effect<A, import("../src/stores/d1.ts").D1Failed, import("../src/operation-layer.ts").BotOperation>, label: string): Promise<void> => {
    assert.equal(Exit.isExit(program) && Exit.isSuccess(program), true, label);
    assert.deepEqual((await counted.measure(() => run(counted, program))).counts, { statements: 0, batches: 0 }, label);
    tracker.assertOpens(0, label);
  };

  await expectSettledZero(drainPendingSignupObligations({ listPendingSignupObligations: () => [], memberDecisionSeq: () => null, dischargeSignupObligation: () => null }), "empty obligation drain");
  await expectSettledZero(drainPendingSignupCharacters({ listPendingSignupCharacters: () => [], memberDecisionSeq: () => null, clearSignupCharacter: () => false }), "empty character drain");
  await expectSettledZero(drainPendingSignupCharacters({
    listPendingSignupCharacters: () => [{ decisionSeq: 1, eventId: EVENT_ID, raidId: 1, memberId: MEMBER, characterId: 1, optionId: "tank", status: "confirmed", eventVersion: 1, decidedAt: NOW, seenConfirmedProposals: [] }],
    memberDecisionSeq: () => 2,
    clearSignupCharacter: () => true,
  }), "superseded-only character drain");
  await expectSettledZero(syncRaidRecord(event, NOW), "non-raid syncRaidRecord");
  await expectSettledZero(raidMemberDecisions(EVENT_ID, FUTURE, [], NOW), "empty raidMemberDecisions");
  await expectSettledZero(restoreClearedAutomaticSeats(event, NOW, []), "empty restoreClearedAutomaticSeats");
  await expectSettledZero(defaultRaiders(event, NOW, []), "non-raid defaultRaiders");
  await expectSettledZero(convertedSeats(event, NOW, [MEMBER]), "non-unofficial convertedSeats");
  await expectSettledZero(moveOptionalRaidCards(objects, CHANNEL, CHANNEL, NOW), "same-channel moveOptionalRaidCards");
  await expectSettledZero(moveScheduledRaidCards(objects, undefined, CHANNEL, NOW), "undefined-channel moveScheduledRaidCards");
  await expectSettledZero(readCardCharacters(event), "empty readCardCharacters");
  await expectSettledZero(rosterDetails([]), "empty rosterDetails");

  const raidEvent: GuildEvent = {
    ...decodeEventInput({
      kind: "raid",
      title: "MC",
      description: "Synthetic",
      startsAt: FUTURE,
      endsAt: "2026-11-10T05:00:00.000Z",
      timeZone: "America/Chicago",
      channelId: CHANNEL,
      status: "published",
      capacity: 10,
      options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
      reminderMinutes: [30],
    }),
    id: EVENT_ID,
    status: "published",
    creatorId: MEMBER,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    attendees: [
      { memberId: MEMBER, displayName: "Member", optionId: "tank", seat: "main", status: "confirmed", joinedAt: NOW, sequence: 1 },
      { memberId: MEMBER_TWO, displayName: "Second", optionId: "tank", seat: "main", status: "confirmed", joinedAt: NOW, sequence: 2 },
    ],
  };

  tracker.reset();
  assert.equal(await run(d1, syncRaidRecord(raidEvent, NOW)), true);
  tracker.assertOpens(1, "multi-attendee syncRaidRecord");

  const raidRow = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(database.prepare("SELECT id FROM raids WHERE event_id = ?").get(EVENT_ID));
  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, status, created_by, created_at, expires_at, confirmed_at) VALUES ('p1', ?, 'confirmed', ?, ?, ?, ?)").run(raidRow.id, MEMBER, NOW, FUTURE, NOW);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, seat_kind, role, seat_order, expected_state, expected_updated_at) VALUES ('p1', ?, ?, 1, 'main', 'tank', 1, 'in', ?)").run(raidRow.id, MEMBER, NOW);

  tracker.reset();
  await run(d1, rosterSeats(EVENT_ID, FUTURE, [{ memberId: MEMBER, joinedAt: NOW, explicit: true }]));
  tracker.assertOpens(1, "rosterSeats with confirmed proposal");

  tracker.reset();
  await run(d1, rosterDetails([{ eventId: EVENT_ID, memberId: MEMBER, optionId: "tank" }, { eventId: EVENT_ID, memberId: MEMBER_TWO, optionId: "tank" }]));
  tracker.assertOpens(1, "multi-entry rosterDetails");

  const obligations = [
    { decisionSeq: 1, eventId: EVENT_ID, memberId: MEMBER, joinedAt: NOW, decidedAt: "2026-11-02T19:00:00.000Z", hadPlace: true, source: "website" as const, eventVersion: 1, eventOptional: false },
    { decisionSeq: 2, eventId: EVENT_ID, memberId: MEMBER_TWO, joinedAt: NOW, decidedAt: "2026-11-02T19:00:00.000Z", hadPlace: true, source: "website" as const, eventVersion: 1, eventOptional: false },
  ];

  tracker.reset();

  const drained = await run(d1, drainPendingSignupObligations({
    listPendingSignupObligations: () => obligations.slice(),
    memberDecisionSeq: () => null,
    dischargeSignupObligation: seq => {
      const index = obligations.findIndex(item => item.decisionSeq === seq);

      if (index >= 0) obligations.splice(index, 1);

      return "released";
    },
  }));

  assert.equal(drained, 2);
  tracker.assertOpens(1, "multi-item obligation drain");

  const officerEnv: Env = { ...env, DISCORD_OFFICERS_CHANNEL_ID: CHANNEL };

  tracker.reset();
  const deniedActivity = openRosterActivity(officerEnv, { id: "1", type: 3, token: "t", guildId: "wrong", channelId: CHANNEL, actorId: MEMBER, customId: "x", values: new Map(), selectedValues: [], messageId: "1" }, NOW);
  assert.equal(Exit.isExit(deniedActivity) && Exit.isSuccess(deniedActivity) && deniedActivity.value instanceof Response && deniedActivity.value.status === 200, true);
  tracker.assertOpens(0, "openRosterActivity wrong guild");

  tracker.reset();
  const okActivity = await run(officerEnv, openRosterActivity(officerEnv, { id: "1", type: 3, token: "t", guildId: GUILD, channelId: CHANNEL, actorId: MEMBER, customId: "x", values: new Map(), selectedValues: [], messageId: "1" }, NOW));
  assert.equal(okActivity.status, 200);
  tracker.assertOpens(1, "openRosterActivity valid");

  const actor = { memberId: MEMBER, displayName: "Member", roles: [], canManage: true, canManageRosters: true, isOwner: true };

  tracker.reset();
  const deniedRoster = rosterApi(new Request(`${ORIGIN}/events/api/rosters`), officerEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { ...actor, canManageRosters: false }, NOW, "website", async () => undefined);
  assert.equal(Exit.isExit(deniedRoster) && Exit.isSuccess(deniedRoster) && deniedRoster.value instanceof Response && deniedRoster.value.status === 403, true);
  tracker.assertOpens(0, "rosterApi non-officer");

  tracker.reset();
  const missingRoster = await run(officerEnv, rosterApi(new Request(`${ORIGIN}/events/api/rosters/99999`), officerEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), actor, NOW, "website", async () => undefined));
  assert.equal(missingRoster.status, 404);
  tracker.assertOpens(1, "rosterApi missing raid");

  tracker.reset();
  const scheduleRes = await run(officerEnv, rosterApi(new Request(`${ORIGIN}/events/api/rosters`), officerEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), actor, NOW, "website", async () => undefined));
  assert.equal(scheduleRes.status, 200);
  tracker.assertOpens(1, "rosterApi schedule");

  tracker.reset();
  const viewRes = await run(officerEnv, rosterApi(new Request(`${ORIGIN}/events/api/rosters/${raidRow.id}`), officerEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), actor, NOW, "website", async () => undefined));
  assert.equal(viewRes.status, 200);
  const { revision } = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.String }))(await viewRes.json());
  tracker.assertOpens(1, "rosterApi lineup");

  const assistantBody = { revision, seats: [], message: "Check lineup", history: [] };

  tracker.reset();

  await withTestStores(officerEnv, async active => {
    const streamDirect = await runWithStores(active, rosterApi(
      new Request(`${ORIGIN}/events/api/rosters/${raidRow.id}/assistant`, { method: "POST", headers: { Accept: "application/x-ndjson", "Content-Type": "application/json" } }),
      officerEnv,
      withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
      actor,
      NOW,
      "website",
      async () => assistantBody,
    ));

    assert.equal(streamDirect.headers.get("Content-Type"), "application/x-ndjson");
    await streamDirect.text();
  });
  tracker.assertOpens(1, "rosterApi direct NDJSON stream");

  database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(await applicationDigest(SESSION), MEMBER, FUTURE);
  const csrf = await applicationSignatures(SECRET).sign("csrf", `events:${SESSION}`);

  tracker.reset();

  const streamHttp = await handleRequest(
    new Request(`${ORIGIN}/events/api/rosters/${raidRow.id}/assistant`, {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        Cookie: `tt_event_session=${SESSION}`,
        "X-CSRF-Token": csrf,
        Accept: "application/x-ndjson",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(assistantBody),
    }),
    officerEnv,
    NOOP_CONTEXT,
    undefined,
    transport,
    clock,
  );

  assert.equal(streamHttp.headers.get("Content-Type"), "application/x-ndjson");
  assert.equal(tracker.snapshot().disposes, 0, "handleRequest NDJSON stream keeps runtime open before read");
  await streamHttp.text();
  tracker.assertOpens(1, "handleRequest NDJSON roster assistant stream");

  const activityBearer = "c".repeat(32);
  const activityOrigin = `https://${env.DISCORD_APPLICATION_ID}.discordsays.com`;
  database.prepare("INSERT INTO event_activity_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(await applicationDigest(activityBearer), MEMBER, FUTURE);
  const activityCsrf = await applicationSignatures(SECRET).sign("activity-csrf", activityBearer);

  tracker.reset();

  const streamActivity = await handleRequest(
    new Request(`${ORIGIN}/activity/events/api/rosters/${raidRow.id}/assistant`, {
      method: "POST",
      headers: {
        Origin: activityOrigin,
        Authorization: `Bearer ${activityBearer}`,
        "X-CSRF-Token": activityCsrf,
        Accept: "application/x-ndjson",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(assistantBody),
    }),
    officerEnv,
    NOOP_CONTEXT,
    undefined,
    transport,
    clock,
  );

  assert.ok(streamActivity !== null);
  assert.equal(streamActivity.headers.get("Content-Type"), "application/x-ndjson");
  assert.equal(tracker.snapshot().disposes, 0, "handleActivityRequest NDJSON stream keeps runtime open before read");
  await streamActivity.text();
  tracker.assertOpens(1, "handleActivityRequest NDJSON roster assistant stream");
});

test("EventObject, readEventPage, addon calendar, and maintenance scope runtime opens properly", async t => {
  const { database, d1, env, event, transport, clock } = makeFixture(t);
  const tracker = createTracker(t);
  const actor = { memberId: MEMBER, displayName: "Member", roles: [], canManage: true, isOwner: true };
  const objects = env.EVENT_OBJECT;
  assert.ok(objects !== undefined);

  const deniedDraftsProgram = readEventPage(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { ...actor, canManage: false }, objects, { period: "drafts", at: NOW, after: null });
  assert.equal(Exit.isExit(deniedDraftsProgram), true);
  const deniedDrafts = await run(env, deniedDraftsProgram);
  assert.deepEqual(deniedDrafts.events, []);
  tracker.reset();

  tracker.reset();
  const upcoming = await run(env, readEventPage(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), actor, objects, { period: "upcoming", at: NOW, after: null }));
  assert.equal(upcoming.events.length, 1);
  tracker.assertOpens(1, "readEventPage upcoming");

  const { DISCORD_LOOT_STANDINGS_CHANNEL_ID: _lootBoard, ...quietEnv } = env;

  const makeEventObject = () => {
    let alarm: number | null = null;
    const storage = { sql: sqliteEventSql(), setAlarm: async (at: number) => { alarm = at; }, getAlarm: async () => alarm, deleteAlarm: async () => { alarm = null; } };
    const pending: Promise<unknown>[] = [];
    const instance: InstanceType<typeof EventObject> = Reflect.construct(EventObject, [{ storage, waitUntil: (work: Promise<unknown>) => { pending.push(work.catch(() => undefined)); } }, quietEnv]);
    t.after(async () => { await Promise.allSettled(pending); });

    return instance;
  };

  const object = makeEventObject();

  const input: EventInput = decodeEventInput({
    title: "DO Run",
    description: "Synthetic",
    startsAt: "2027-02-10T02:00:00.000Z",
    endsAt: "2027-02-10T04:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: CHANNEL,
    status: "published",
    options: [{ id: "yes", label: "Yes", capacity: null }],
  });

  tracker.reset();
  assert.equal(await object.read(), null);
  assert.equal(await object.peekCreate("1234567890abcdef", input, MEMBER), null);
  assert.equal(await object.peekClearedPublishEdit("1234567890abcdef", input, 1), false);
  tracker.assertOpens(0, "EventObject cold read and peeks");

  tracker.reset();
  const created = await object.create("1234567890abcdef", input, MEMBER, NOW);
  assert.ok("event" in created);
  tracker.assertOpens(1, "EventObject create");

  tracker.reset();
  assert.equal((await object.read())?.id, "1234567890abcdef");
  tracker.assertOpens(0, "EventObject read after create");

  tracker.reset();
  const badReplay = await object.signup(MEMBER, "Member", "yes", NOW, [], undefined, { replayOnly: true });
  assert.ok("error" in badReplay);
  tracker.assertOpens(0, "EventObject replayOnly without operation");

  tracker.reset();
  const badChar = await object.signup(MEMBER, "Member", "yes", NOW, [], undefined, { character: { characterId: 0, raidId: 1, seenConfirmedProposals: [] } });
  assert.ok("error" in badChar);
  tracker.assertOpens(0, "EventObject invalid signup character");

  tracker.reset();
  const joined = await object.signup(MEMBER, "Member", "yes", NOW, []);
  assert.ok("event" in joined);
  tracker.assertOpens(0, "EventObject non-raid signup");

  const draftObject = makeEventObject();

  const draftInput: EventInput = decodeEventInput({
    title: "DO Draft",
    description: "Synthetic",
    startsAt: "2027-02-12T02:00:00.000Z",
    endsAt: "2027-02-12T04:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: CHANNEL,
    status: "draft",
    options: [{ id: "yes", label: "Yes", capacity: null }],
  });

  await draftObject.create("0011223344556677", draftInput, MEMBER, NOW);
  tracker.reset();
  await draftObject.alarm();
  tracker.assertOpens(1, "EventObject alarm");

  const raidObject = makeEventObject();

  const raidInput: EventInput = decodeEventInput({
    kind: "raid",
    title: "DO Raid",
    description: "Synthetic",
    startsAt: "2027-02-11T02:00:00.000Z",
    endsAt: "2027-02-11T05:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: CHANNEL,
    status: "published",
    capacity: 10,
    options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
    reminderMinutes: [30],
    optional: true,
  });

  tracker.reset();
  assert.ok("event" in await raidObject.create("fedcba9876543210", raidInput, MEMBER, NOW));
  tracker.assertOpens(1, "EventObject raid create");

  tracker.reset();
  assert.ok("event" in await raidObject.signup(MEMBER, "Member", "tank", NOW, []));
  tracker.assertOpens(0, "EventObject raid signup join");

  tracker.reset();
  assert.ok("event" in await raidObject.signup(MEMBER, "Member", null, NOW, []));
  tracker.assertOpens(1, "EventObject raid withdrawal with projection drain");

  tracker.reset();
  const unauthCalendar = await handleRequest(new Request(`${ORIGIN}/api/addon/calendar`), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(unauthCalendar.status, 401);
  tracker.assertOpens(1, "addon calendar unauthorized snapshot");

  tracker.reset();
  const unauthAction = await handleRequest(new Request(`${ORIGIN}/api/addon/calendar/action`, { method: "POST", body: "{" }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(unauthAction.status, 401);
  tracker.assertOpens(1, "addon calendar unauthorized action");

  const installReq = await run(d1, startInstallRequest("Test PC", NOW));
  assert.equal(await run(d1, confirmInstallRequest(installReq.requestId, MEMBER, NOW)), "ok");
  const installReady = await run(d1, pollInstallRequest(installReq.requestId, installReq.pollSecret, NOW));
  assert.equal(installReady.status, "ready");
  const bearerHeader = { Authorization: `Bearer ${installReady.update_key}` };

  tracker.reset();
  const badCalendarBody = await handleRequest(new Request(`${ORIGIN}/api/addon/calendar/action`, { method: "POST", headers: bearerHeader, body: "{" }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(badCalendarBody.status, 400);
  tracker.assertOpens(1, "addon calendar invalid body");

  tracker.reset();
  const snapRes = await handleRequest(new Request(`${ORIGIN}/api/addon/calendar`, { headers: bearerHeader }), env, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(snapRes.status, 200);
  tracker.assertOpens(1, "addon calendar valid snapshot");

  const actionEnv: Env = { ...env, EVENT_OBJECT: { getByName: () => object } };

  tracker.reset();
  const actRes = await handleRequest(new Request(`${ORIGIN}/api/addon/calendar/action`, { method: "POST", headers: bearerHeader, body: JSON.stringify({ op: "signup", command_id: "cmd-scope-0001", event_id: "1234567890abcdef", option: "yes" }) }), actionEnv, NOOP_CONTEXT, undefined, transport, clock);
  assert.equal(actRes.status, 200);
  tracker.assertOpens(1, "addon calendar valid signup action");

  database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES ('exp-1', ?, '2026-11-01T00:00:00.000Z')").run(MEMBER);
  database.prepare("INSERT INTO event_oauth_states (token_hash, expires_at) VALUES ('exp-2', '2026-11-01T00:00:00.000Z')").run();
  database.prepare("UPDATE event_index SET work_due_at = ? WHERE id = ?").run(Date.parse(NOW), EVENT_ID);
  database.prepare("INSERT INTO event_calendar_states (state_hash, member_id, browser_hash, session_hash, verifier, expires_at) VALUES ('exp-cal', ?, 'b', 's', 'v', '2026-11-01T00:00:00.000Z')").run(MEMBER);
  database.prepare("INSERT INTO event_series (id, creator_id, input_json, until_date, next_index, status, cancel_due_at, created_at, updated_at) VALUES ('due-ser-u32', ?, ?, NULL, 0, 'cancelled', ?, ?, ?)").run(MEMBER, JSON.stringify(input), Date.parse(NOW), NOW, NOW);

  let woken = 0;

  const wakingEnv: Env = {
    ...env,
    EVENT_OBJECT: {
      getByName: id => ({
        read: async () => (id === EVENT_ID ? event : null),
        create: async () => ({ event }),
        signup: async () => ({ event }),
        edit: async () => ({ event }),
        transition: async () => ({ event }),
        wake: async () => { woken += 1; },
      }),
    },
  };

  tracker.reset();
  await run(wakingEnv, runEventMaintenance(wakingEnv, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.ok(woken >= 1);
  tracker.assertOpens(1, "runEventMaintenance with due work");

  tracker.reset();

  await withTestStores(env, async stores => {
    await runWithStores(stores, pruneCalendarCommands(NOW));
    await runWithStores(stores, runAddonSettlementMaintenance(env, NOW));
  });

  tracker.assertOpens(1, "pruneCalendarCommands and runAddonSettlementMaintenance sharing tick runtime");
});
