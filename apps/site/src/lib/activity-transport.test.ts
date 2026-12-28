import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { activityConfigSchema, createActivityTransport, type ActivitySdk } from "./activity-transport.ts";

const decodeActivityConfig = Schema.decodeUnknownSync(activityConfigSchema);

const decodeActivityConfigOption = Schema.decodeUnknownOption(activityConfigSchema);

const config = decodeActivityConfig({ applicationId: "123", guildId: "456", siteOrigin: "https://tigerteam.gg", mode: "configured" });

const bootstrap = { session: { memberId: "member", displayName: "Guild member", canManage: false, csrfToken: "app-csrf" }, events: [], google: null, nextCursor: null };

function fixture(options: { memberId?: string; expiresMs?: number; ready?: () => Promise<void>; authorize?: () => Promise<{ code: string }>; authenticate?: () => Promise<{ user: { id: string } }>; timeoutMs?: number; consentTimeoutMs?: number; request?: () => Promise<Response>; forbidden?: boolean } = {}) {
  const requests: { url: string; init: RequestInit }[] = [];
  const sdkTokens: string[] = [];
  let disposed = 0;
  let notifyUser = (_memberId: string): void => {};

  let attempts = 0;
  let exchanges = 0;

  const sdk: ActivitySdk = {
    ready: options.ready ?? (async () => {}),
    authorize: options.authorize ?? (async () => ({ code: "one-use-code" })),
    authenticate: options.authenticate ?? (async token => { sdkTokens.push(token);

 return { user: { id: options.memberId ?? "member" } }; }),
    async watchUser(listener) { notifyUser = listener; },
    async openWebsite() {},
    dispose() { disposed++; },
  };

  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input);

    requests.push({ url, init });

    if (url === "/api/session" && options.forbidden === true) return new Response(null, { status: 403 });

    if (url === "/api/attempt") { attempts++;

 return Response.json({ attempt: `attempt-${attempts}`, expiresAt: new Date(Date.now() + 300_000).toISOString() }); }

    if (url === "/api/session") {
      exchanges++;

      return Response.json({ discordAccessToken: "discord-token", sessionToken: `app-token-${exchanges}`, expiresAt: new Date(Date.now() + (options.expiresMs ?? 60_000)).toISOString(), bootstrap });
    }

    return url !== "/api/logout" && options.request !== undefined ? options.request() : Response.json({ ok: true });
  };

  const transport = createActivityTransport(config, () => sdk, fetcher, options.timeoutMs ?? 1000, "/", options.consentTimeoutMs ?? options.timeoutMs ?? 1000);

  return { transport, requests, sdkTokens, userChanged: (id: string) => notifyUser(id), disposed: () => disposed };
}

test("Activity exchange binds the server user to the SDK and sends bearer tokens only to mapped event APIs", async () => {
  const current = fixture();

  assert.deepEqual(await current.transport.connect(), bootstrap);
  assert.deepEqual(current.sdkTokens, ["discord-token"]);
  assert.equal(current.requests[0]?.url, "/api/attempt");
  assert.deepEqual(JSON.parse(String(current.requests[1]?.init.body)), { attempt: "attempt-1", code: "one-use-code" });
  await current.transport.request("events/abc/signup", { method: "POST", headers: { "X-CSRF-Token": "app-csrf", "Idempotency-Key": "signup-attempt-001" }, body: "{}" });
  const request = current.requests.at(-1);

  assert.equal(request?.url, "/events/api/events/abc/signup");
  assert.equal(request?.init.credentials, "omit");
  assert.equal(new Headers(request?.init.headers).get("Authorization"), "Bearer app-token-1");
  assert.equal(new Headers(request?.init.headers).get("X-CSRF-Token"), "app-csrf");
  assert.equal(new Headers(request?.init.headers).get("Idempotency-Key"), "signup-attempt-001");

  for (const call of current.requests.slice(0, 2)) {
    assert.equal(new Headers(call.init.headers).has("Authorization"), false);
    assert.equal(call.init.credentials, "omit");
  }

  await current.transport.logout("app-csrf");
  assert.equal(current.requests.at(-1)?.url, "/api/logout");
  assert.equal(new Headers(current.requests.at(-1)?.init.headers).get("Authorization"), "Bearer app-token-1");
  await assert.rejects(current.transport.request("events", {}), /expired/u);
});

test("a mismatched SDK user cannot display checked data and the issued session is revoked", async () => {
  const current = fixture({ memberId: "other" });

  await assert.rejects(current.transport.connect(), /could not connect/u);
  await delay(0);
  assert.equal(current.requests.at(-1)?.url, "/api/logout");
  assert.equal(new Headers(current.requests.at(-1)?.init.headers).get("Authorization"), "Bearer app-token-1");
  await assert.rejects(current.transport.request("events", {}), /expired/u);
  assert.ok(current.disposed() >= 1);
});

test("expiry clears access and a user must connect again before a mutation", async () => {
  const current = fixture({ expiresMs: 35 });
  let disconnected = 0;

  current.transport.onDisconnect(() => { disconnected++; });
  await current.transport.connect();
  await delay(55);
  assert.equal(disconnected, 1);
  const before = current.requests.length;

  await assert.rejects(current.transport.request("events/abc/signup", { method: "POST", body: "{}" }), /expired/u);
  assert.equal(current.requests.length, before);
  await current.transport.connect();
  assert.equal(current.requests.filter(request => request.url.includes("/signup")).length, 0);
  current.transport.clear();
});

test("an account update invalidates access while an update for the checked user keeps it", async () => {
  const current = fixture();
  let disconnected = 0;

  current.transport.onDisconnect(() => { disconnected++; });
  await current.transport.connect();
  current.userChanged("member");
  await current.transport.request("events", {});
  assert.equal(disconnected, 0);
  current.userChanged("other");
  assert.equal(disconnected, 1);
  await assert.rejects(current.transport.request("events", {}), /expired/u);
});

test("a session from a server clock ahead of the device still connects", async () => {
  const current = fixture({ expiresMs: 30 * 60_000 + 2_000 });

  await current.transport.connect();
  assert.equal(current.requests.filter(request => request.url === "/api/logout").length, 0);
  await current.transport.logout("app-csrf");
});

test("a slow consent click gets the consent time, not the network time", async () => {
  const current = fixture({ timeoutMs: 5, consentTimeoutMs: 1000, authorize: async () => { await delay(30);

 return { code: "slow-code" }; } });

  await current.transport.connect();
  assert.equal(current.requests.filter(request => request.url === "/api/session").length, 1);
  await current.transport.logout("app-csrf");
});

test("late ready and authorize replies cannot start a server exchange after timeout", async () => {
  for (const stage of ["ready", "authorize"] as const) {
    const ready = Promise.withResolvers<void>();
    const authorize = Promise.withResolvers<{ code: string }>();
    const current = fixture({ timeoutMs: 5, ...(stage === "ready" ? { ready: () => ready.promise } : { authorize: () => authorize.promise }) });

    await assert.rejects(current.transport.connect(), /could not connect/u);
    ready.resolve();
    authorize.resolve({ code: "late-code" });
    await delay(10);
    assert.equal(current.requests.filter(request => request.url === "/api/session").length, 0);
    assert.ok(current.disposed() >= 1);
  }
});

test("late authentication and disposal cannot restore a session", async () => {
  const authentication = Promise.withResolvers<{ user: { id: string } }>();
  const current = fixture({ timeoutMs: 5, authenticate: () => authentication.promise });

  await assert.rejects(current.transport.connect(), /could not connect/u);
  authentication.resolve({ user: { id: "member" } });
  await delay(10);
  await assert.rejects(current.transport.request("events", {}), /expired/u);
  assert.ok(current.requests.some(request => request.url === "/api/logout"));
});

test("an expired or oversized server session is rejected before private data is returned", async () => {
  for (const expiresMs of [-100, 36 * 60_000]) {
    const current = fixture({ expiresMs });

    await assert.rejects(current.transport.connect(), /could not connect/u);
    assert.equal(current.sdkTokens.length, 0);
    assert.equal(current.requests.at(-1)?.url, "/api/logout");
  }
});

test("a refused membership shows its own message, not the generic connect text", async () => {
  const current = fixture({ forbidden: true });

  await assert.rejects(current.transport.connect(), /Current Tiger Team membership is required/u);
  await assert.rejects(current.transport.request("events", {}), /expired/u);
});

test("disabled mode never calls the SDK or exchanges a code", async () => {
  let created = false;
  const transport = createActivityTransport({ ...config, mode: "disabled" }, () => { created = true; throw new Error("unexpected"); });

  await assert.rejects(transport.connect(), /not available yet/u);
  assert.equal(created, false);

  for (const invalid of ["https://example.com", "http://tigerteam.gg", "https://tigerteam.gg.example.com"]) assert.equal(Option.isSome(decodeActivityConfigOption({ ...config, siteOrigin: invalid })), false);
});


test("a request that completes after session disposal cannot return private data", async () => {
  const response = Promise.withResolvers<Response>();
  const current = fixture({ request: () => response.promise });

  await current.transport.connect();
  const pending = current.transport.request("events", {});

  current.transport.clear();
  response.resolve(Response.json({ events: [{ title: "Private event" }] }));
  await assert.rejects(pending, { name: "AbortError" });
});


test("the sign-in attempt overlaps SDK startup and authorization without an early exchange", async () => {
  const ready = Promise.withResolvers<void>();
  const attempt = Promise.withResolvers<Response>();
  const authorize = Promise.withResolvers<{ code: string }>();
  const calls: string[] = [];

  const sdk: ActivitySdk = {
    ready: () => ready.promise,
    authorize() { calls.push("authorize");

 return authorize.promise; },
    async authenticate() { return { user: { id: "member" } }; },
    async watchUser() {}, async openWebsite() {}, dispose() {},
  };

  const fetcher: typeof fetch = async input => {
    const path = String(input);

    calls.push(path);

    if (path === "/api/attempt") return attempt.promise;

    return Response.json({ discordAccessToken: "fixture-discord", sessionToken: "fixture-session", expiresAt: new Date(Date.now() + 60_000).toISOString(), bootstrap });
  };

  const transport = createActivityTransport(config, () => sdk, fetcher);
  const connecting = transport.connect();

  assert.deepEqual(calls, ["/api/attempt"]);
  ready.resolve();
  await delay(0);
  assert.deepEqual(calls, ["/api/attempt", "authorize"]);
  authorize.resolve({ code: "fixture-code" });
  await delay(0);
  assert.equal(calls.includes("/api/session"), false);
  attempt.resolve(Response.json({ attempt: "fixture-attempt", expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  assert.deepEqual(await connecting, bootstrap);
  assert.equal(calls.filter(path => path === "/api/session").length, 1);
  transport.clear();
});
