import { ISO_DATETIME_UTC_PATTERN } from "./domain/date-patterns.ts";
import { readBoundedText } from "./bounded-text.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { reportDefect } from "./background-failures.ts";
import { strictFields } from "@tiger/core/schema";
import { ACTIVITY_EVENTS_PATH, activityAttempt, activityLogout, activitySession, type ActivitySessionReply } from "@tiger/core/activity-contract";
import { applicationDigest, applicationSignatures, applicationToken } from "./application-security.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { loadEventActor } from "./events-access.ts";
import { eventBootstrap, handleEventApi, type EventAppEnv } from "./events.ts";
import { activityMode } from "./events-activity-mode.ts";
import type { GoogleCalendar } from "./cartridges/google-calendar/service.ts";
import { D1Failed } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { type BotStores } from "./stores/layers.ts";

type ActivityServices = BotStores | GoogleCalendar;

const decodeSessionRowOption = Schema.decodeUnknownOption(Schema.Struct({
  member_id: Snowflake,
  expires_at: Schema.String.check(Schema.isPattern(ISO_DATETIME_UTC_PATTERN)),
}));

const decodeAttemptBodyOption = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Never));

const decodeExchangeBodyOption = Schema.decodeUnknownOption(activitySession.request, strictFields);

const decodeOauthReplyOption = Schema.decodeUnknownOption(Schema.Struct({
  access_token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  token_type: Schema.String.check(Schema.makeFilter(value => value.toLowerCase() === "bearer")),
  expires_in: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 31_536_000 })),
  scope: Schema.String.check(Schema.isMaxLength(2048)),
}));

const decodeIdentityReplyOption = Schema.decodeUnknownOption(Schema.Struct({ id: Snowflake }));

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const readMethods = new Set(["GET", "HEAD"]);

const attemptPath = `/activity/${activityAttempt.path}`;

const sessionPath = `/activity/${activitySession.path}`;

const logoutPath = `/activity/${activityLogout.path}`;

const eventsPrefix = `/activity/${ACTIVITY_EVENTS_PATH}`;

const frameAncestors = "frame-ancestors https://discord.com https://ptb.discord.com https://canary.discord.com";

function privateResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("Vary", "Authorization, Origin");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  headers.delete("Set-Cookie");

  return new Response(response.body, { status: response.status, headers });
}

function reply<Value>(value: Value, status = 200): Response {
  return privateResponse(Response.json(value, { status }));
}

async function boundedJson(source: Request | Response, limit: number): Promise<Schema.Json | undefined> {
  if (source.headers.get("Content-Type")?.split(";")[0]?.trim() !== "application/json") return undefined;
  const reader = source.body?.getReader();

  if (reader === undefined) return undefined;

  try {
    const text = await readBoundedText(reader, limit, new TextDecoder("utf-8", { fatal: true }));

    if (text === null) {
      await reader.cancel();

      return undefined;
    }

    return decodeJson(JSON.parse(text, (key, value) => key === "__proto__" ? undefined : value));
  } catch { return undefined; }
  finally { reader.releaseLock(); }
}

function activityOrigin(env: EventAppEnv): string {
  return `https://${env.DISCORD_APPLICATION_ID}.discordsays.com`;
}

function bearer(request: Request): string | null {
  const parsed = /^Bearer ([a-f0-9]{32})$/u.exec(request.headers.get("Authorization") ?? "");

  return parsed?.[1] ?? null;
}

async function csrf(env: EventAppEnv, value: string): Promise<string> {
  return applicationSignatures(env.FORM_SECRET).sign("activity-csrf", value);
}

const failActivity = (operation: string, cause: unknown): D1Failed =>
  cause instanceof D1Failed ? cause : new D1Failed({ operation: `events-activity.${operation}`, cause });

const tryActivityPromise = <A>(operation: string, work: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  Effect.tryPromise({ try: work, catch: cause => failActivity(operation, cause) });

function allowAttempt(request: Request, env: EventAppEnv, now: string, purpose: "attempt" | "exchange"): Effect.Effect<boolean, D1Failed, EventAccessStore> {
  return Effect.gen(function* () {
    const start = Math.floor(Date.parse(now) / 300_000);
    const expiresAt = new Date((start + 1) * 300_000).toISOString();
    const identity = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const keys = [`global:${purpose}:${start}`, yield* tryActivityPromise("signRate", () => applicationSignatures(env.FORM_SECRET).sign("activity-rate", `${purpose}:${start}:${identity}`))];
    const store = yield* EventAccessStore;
    yield* store.pruneActivityExpired(now);

    for (const [index, key] of keys.entries()) {
      const requests = yield* store.incrementActivityRate(key, expiresAt);

      if (requests === null || requests > (index === 0 ? 200 : 100)) return false;
    }

    return true;
  });
}

function exchange(request: Request, env: EventAppEnv, transport: DiscordFetch, now: string): Effect.Effect<Response, D1Failed, ActivityServices> {
  return Effect.gen(function* () {
    const parsed = decodeExchangeBodyOption(yield* tryActivityPromise("boundedJson", () => boundedJson(request, 8192)));

    if (Option.isNone(parsed)) return reply({ error: "Start Discord sign-in again." }, 400);

    const attemptHash = yield* tryActivityPromise("digest", () => applicationDigest(parsed.value.attempt));
    const store = yield* EventAccessStore;
    const consumed = yield* store.consumeActivityAttempt(attemptHash, now);

    if (!consumed) return reply({ error: "This sign-in attempt has expired or was used. Start again." }, 401);

    const response = yield* tryActivityPromise("oauthToken", () => transport("https://discord.com/api/v10/oauth2/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: env.DISCORD_APPLICATION_ID, client_secret: env.DISCORD_CLIENT_SECRET, grant_type: "authorization_code", code: parsed.value.code }),
      redirect: "manual", signal: AbortSignal.timeout(6000),
    }));

    const access = decodeOauthReplyOption(response.ok ? yield* tryActivityPromise("boundedJson", () => boundedJson(response, 16_384)) : undefined);

    if (Option.isNone(access) || !access.value.scope.split(" ").includes("identify")) return reply({ error: "Discord sign-in failed. Start again." }, 503);
    const identified = yield* tryActivityPromise("oauthMe", () => transport("https://discord.com/api/v10/users/@me", { headers: { Authorization: `Bearer ${access.value.access_token}` }, redirect: "manual", signal: AbortSignal.timeout(6000) }));
    const user = decodeIdentityReplyOption(identified.ok ? yield* tryActivityPromise("boundedJson", () => boundedJson(identified, 16_384)) : undefined);

    if (Option.isNone(user)) return reply({ error: "Discord sign-in failed. Start again." }, 503);
    const actor = yield* loadEventActor(env, transport, user.value.id);

    if (actor instanceof Response) return privateResponse(actor);
    const sessionToken = applicationToken();
    const expiresAt = new Date(Date.parse(now) + Math.min(1800, access.value.expires_in) * 1000).toISOString();
    const tokenCsrf = yield* tryActivityPromise("csrf", () => csrf(env, sessionToken));
    const bootstrap = yield* eventBootstrap(env, transport, actor, tokenCsrf, "activity", now);
    const sessionHash = yield* tryActivityPromise("digest", () => applicationDigest(sessionToken));
    yield* store.createActivitySession(sessionHash, actor.memberId, expiresAt);

    const launch = actor.canManageRosters && (yield* store.consumeRosterLaunch(actor.memberId, now));

    return reply({ discordAccessToken: access.value.access_token, sessionToken, expiresAt, bootstrap: launch ? { ...bootstrap, session: { ...bootstrap.session, openRosters: true } } : bootstrap } satisfies ActivitySessionReply<object>);
  });
}

function protectedRequest(request: Request, env: EventAppEnv, transport: DiscordFetch, now: string, path: string, value: string): Effect.Effect<Response, D1Failed, ActivityServices> {
  return Effect.gen(function* () {
    const tokenHash = yield* tryActivityPromise("digest", () => applicationDigest(value));
    const store = yield* EventAccessStore;
    const row = decodeSessionRowOption(yield* store.readActivitySession(tokenHash, now));

    if (Option.isNone(row)) return reply({ error: "Your Discord session has expired. Connect again." }, 401);

    if (!readMethods.has(request.method)) {
      const signature = request.headers.get("X-CSRF-Token");

      if (request.headers.get("Origin") !== activityOrigin(env) || signature === null || !(yield* tryActivityPromise("verifyCsrf", () => applicationSignatures(env.FORM_SECRET).verify("activity-csrf", value, signature)))) return reply({ error: "Connect Discord again before trying this action." }, 403);
    }

    if (path === logoutPath) {
      if (request.method !== "POST") return reply({ error: "Method not allowed." }, 405);
      yield* store.deleteActivitySession(tokenHash);

      return reply({ ok: true });
    }

    const actor = yield* loadEventActor(env, transport, row.value.member_id);

    if (actor instanceof Response) {
      if (actor.status === 403) yield* store.deleteActivitySession(tokenHash);

      return privateResponse(actor);
    }

    const url = new URL(request.url);
    url.pathname = path.slice("/activity".length);
    const adapted = new Request(url, request);
    adapted.headers.delete("Cookie");
    adapted.headers.delete("Authorization");
    const tokenCsrf = yield* tryActivityPromise("csrf", () => csrf(env, value));

    return privateResponse(yield* handleEventApi(adapted, env, transport, now, { actor, csrfToken: tokenCsrf, surface: "activity" }));
  });
}

async function shell(request: Request, env: EventAppEnv): Promise<Response> {
  if (!readMethods.has(request.method)) return reply({ error: "Method not allowed." }, 405);
  const target = new URL("/activity", request.url);
  const assets = env.ASSETS;
  const response = await assets.fetch(new Request(target, { method: "GET" }));

  if (!response.ok || !response.headers.get("Content-Type")?.startsWith("text/html")) return reply({ error: "The Discord view is not available yet." }, 503);
  const headers = new Headers(response.headers);
  headers.delete("X-Frame-Options");
  headers.delete("ETag"); headers.delete("Last-Modified"); headers.delete("Content-Length");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Robots-Tag", "noindex, nofollow");

  const policy = (headers.get("Content-Security-Policy") ?? "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'")
    .split(";").filter(part => !/^\s*frame-ancestors\b/iu.test(part));

  headers.set("Content-Security-Policy", `${policy.join(";")}; ${frameAncestors}`);
  const config = JSON.stringify({ applicationId: env.DISCORD_APPLICATION_ID, guildId: env.DISCORD_GUILD_ID, siteOrigin: new URL(env.PUBLIC_SITE_ORIGIN).origin, mode: activityMode(env.DISCORD_ACTIVITY_MODE) }).replaceAll("<", "\\u003c");

  const page = new HTMLRewriter().on('script[type="application/json"][data-activity-config]', {
    element(element) { element.setInnerContent(new Response(config), { html: true }); },
  }).transform(new Response(response.body, { status: 200, headers }));

  return new Response(request.method === "HEAD" ? null : page.body, { status: 200, headers });
}

type PrecheckedActivity =
  | { readonly kind: "session"; readonly now: string }
  | { readonly kind: "attempt"; readonly now: string }
  | { readonly kind: "protected"; readonly now: string; readonly path: string; readonly token: string };

function precheckActivitySync(request: Request, env: EventAppEnv, clock: () => Date): PrecheckedActivity | { readonly kind: "response"; readonly response: Response | null } | { readonly kind: "shell" } | { readonly kind: "asset"; readonly asset: URL } | { readonly kind: "attempt_body"; readonly now: string } {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path !== "/activity" && path !== "/activity.html" && !path.startsWith("/activity/")) return { kind: "response", response: null };

  if (/%|\\|\/\//u.test(path)) return { kind: "response", response: reply({ error: "Invalid path." }, 400) };

  if (path === "/activity" || path === "/activity/" || path === "/activity.html") return { kind: "shell" };

  if (/^\/activity\/(?:_astro|fonts|images|styles)\/[A-Za-z0-9_./-]+$/u.test(path) || /^\/activity\/(?:favicon\.svg|favicon\.ico|apple-touch-icon\.png)$/u.test(path)) {
    if (!readMethods.has(request.method)) return { kind: "response", response: reply({ error: "Method not allowed." }, 405) };
    const asset = new URL(request.url);
    asset.pathname = path.slice("/activity".length);

    return { kind: "asset", asset };
  }

  if (![attemptPath, sessionPath, logoutPath].includes(path) && !path.startsWith(eventsPrefix)) return { kind: "response", response: reply({ error: "Not found." }, 404) };

  if (activityMode(env.DISCORD_ACTIVITY_MODE) === "disabled") return { kind: "response", response: reply({ error: "Use the website while the Discord view is being set up." }, 503) };
  const now = clock().toISOString();

  if (path === attemptPath || path === sessionPath) {
    if (request.method !== "POST") return { kind: "response", response: reply({ error: "Method not allowed." }, 405) };

    if (request.headers.get("Origin") !== activityOrigin(env)) return { kind: "response", response: reply({ error: "Open this view in Discord." }, 403) };

    return path === sessionPath ? { kind: "session", now } : { kind: "attempt_body", now };
  }

  const value = bearer(request);

  if (value === null) return { kind: "response", response: reply({ error: "Connect Discord to view guild events." }, 401) };

  return { kind: "protected", now, path, token: value };
}

function executeActivity(checked: PrecheckedActivity, request: Request, env: EventAppEnv, transport: DiscordFetch): Effect.Effect<Response | null, D1Failed, ActivityServices> {
  if (checked.kind === "session") {
    return Effect.gen(function* () {
      if (!(yield* allowAttempt(request, env, checked.now, "exchange"))) return reply({ error: "Too many sign-in attempts. Try again in five minutes." }, 429);

      return yield* exchange(request, env, transport, checked.now);
    });
  }

  if (checked.kind === "attempt") {
    return Effect.gen(function* () {
      if (!(yield* allowAttempt(request, env, checked.now, "attempt"))) return reply({ error: "Too many sign-in attempts. Try again in five minutes." }, 429);
      const attempt = applicationToken();
      const expiresAt = new Date(Date.parse(checked.now) + 300_000).toISOString();
      const attemptHash = yield* tryActivityPromise("digest", () => applicationDigest(attempt));
      yield* Effect.flatMap(EventAccessStore, store => store.createActivityAttempt(attemptHash, expiresAt));

      return reply({ attempt, expiresAt } satisfies typeof activityAttempt.reply.Type);
    });
  }

  return protectedRequest(request, env, transport, checked.now, checked.path, checked.token);
}

export async function prepareActivityRequest(request: Request, env: EventAppEnv, transport: DiscordFetch, clock: () => Date = () => new Date()): Promise<Effect.Effect<Response | null, never, ActivityServices>> {
  try {
    const checked = precheckActivitySync(request, env, clock);

    if (checked.kind === "response") return Effect.succeed(checked.response);

    if (checked.kind === "shell") return Effect.succeed(await shell(request, env));

    if (checked.kind === "asset") {
      const assets = env.ASSETS;

      return Effect.succeed(await assets.fetch(new Request(checked.asset, { method: request.method })));
    }

    let resolved: PrecheckedActivity;

    if (checked.kind === "attempt_body") {
      if (Option.isNone(decodeAttemptBodyOption(await boundedJson(request, 128)))) return Effect.succeed(reply({ error: "Invalid sign-in request." }, 400));
      resolved = { kind: "attempt", now: checked.now };
    } else {
      resolved = checked;
    }

    return executeActivity(resolved, request, env, transport).pipe(
      Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.map(reportDefect("events_activity_request", cause), () =>
        reply({ error: "The Discord view could not load. Try again." }, 503),
      )),
    );
  } catch { return Effect.succeed(reply({ error: "The Discord view could not load. Try again." }, 503)); }
}
