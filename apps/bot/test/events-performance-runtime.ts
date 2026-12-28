import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, Response as MiniflareResponse, type MiniflareWorkerConfig } from "miniflare";
import { applicationDigest } from "../src/application-security.ts";
import * as Schema from "effect/Schema";
import { decodeEventSnapshot, eventSnapshotSchema } from "../src/events-domain.ts";
import { eventBootstrapSchema, eventGoogleStatusSchema, eventSessionSchema } from "../../site/src/lib/events.ts";

const decodeEventSession = Schema.decodeUnknownSync(eventSessionSchema);

const decodeEventGoogleStatus = Schema.decodeUnknownSync(eventGoogleStatusSchema);

const decodeEventBootstrap = Schema.decodeUnknownSync(eventBootstrapSchema);

const session = "b".repeat(32);

const guild = "200000000000000001";

const member = "400000000000000001";

const channel = "300000000000000001";

const privateChannel = "300000000000000002";

const officerRole = "600000000000000001";

const now = "2026-11-02T18:00:00.000Z";

export interface EventPerformanceSettings {
  readonly rows: number;
  readonly title?: string;
  readonly directHttp?: boolean;
  readonly history?: boolean;
  readonly privateEvery?: number;
  readonly discordDelay?: number;
  readonly objectDelay?: number;
  readonly readFailure?: string;
  readonly staleChannel?: string;
  readonly draftsEvery?: number;
  readonly officer?: boolean;
  readonly memberId?: string;
  readonly google?: "disconnected" | "unavailable";
  readonly assetsDirectory?: string;
  readonly legacyIndex?: boolean;
  readonly sameStart?: boolean;
  readonly ongoingFirst?: boolean;
}

const bundles = new Map<boolean, Promise<Awaited<ReturnType<typeof build>>>>();

function bundleWorker(settings: EventPerformanceSettings) {
  const key = settings.legacyIndex === true;
  const cached = bundles.get(key);

  if (cached !== undefined) return cached;

  const created = build({
    stdin: { resolveDir: fileURLToPath(new URL("../src", import.meta.url)), contents: `
      import { handleRequest } from "./index.ts";
      import { EventObject } from "./events-object.ts";
      import { EventStore } from "./events-store.ts";
      import { decodeEventInput } from "./events-domain.ts";
      export class BenchmarkEventObject extends EventObject {
        seed(id, input) {
          const store = new EventStore(this.ctx.storage.sql);
          store.create(id, decodeEventInput(input), "${member}", "2026-01-01T00:00:00.000Z");
          for (let i = 0; i < 7; i++) store.signup(String(500000000000000000n + BigInt(i)), "Fixture " + i,
            i < 2 ? "tank" : i < 4 ? "healer" : "dps", "2026-01-01T00:00:00.000Z");
        }
      }
      const requestMetrics = new Map();
      export default { async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (url.pathname === "/__request_metrics") {
          const id = url.searchParams.get("id");
          const current = requestMetrics.get(id);
          requestMetrics.delete(id);
          return Response.json(current?.() ?? null);
        }
        if (url.pathname === "/__seed") {
          const rows = await request.json();
          for (const row of rows) {
            await env.EVENT_OBJECT.getByName(row.id).seed(row.id, row.input);
            await env.DB.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at, ends_at, publish_at, indexed_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
              .bind(row.id, row.indexChannel, row.input.startsAt, row.input.status, "${now}", ${settings.legacyIndex === true ? "null" : "row.input.endsAt"}, row.input.publishAt ?? null, ${settings.legacyIndex === true ? "null" : "8"}).run();
          }
          return Response.json({ seeded: rows.length });
        }
        let reads = 0, active = 0, peak = 0;
        const requestId = crypto.randomUUID();
        requestMetrics.set(requestId, () => ({reads, peak}));
        const namespace = { getByName(id) {
          const stub = env.EVENT_OBJECT.getByName(id);
          return {
            create: (...args) => stub.create(...args),
            signup: (...args) => stub.signup(...args),
            edit: (...args) => stub.edit(...args),
            transition: (...args) => stub.transition(...args),
            wake: () => stub.wake(),
            reconcileRole: (...args) => stub.reconcileRole(...args),
            async read() {
              reads++; active++; peak = Math.max(peak, active);
              try {
                const delay = Number(request.headers.get("X-Benchmark-Object-Delay") ?? 0);
                if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
                if (id === request.headers.get("X-Benchmark-Read-Failure")) throw new Error("Synthetic read failure");
                return await stub.read();
              } finally { active--; }
            }
          };
        } };
        const environment = { ...env, EVENT_OBJECT: namespace };
        if (request.headers.get("X-Benchmark-Asset-Encoding") === "gzip") environment.ASSETS = { async fetch(request) {
          const asset = await env.ASSETS.fetch(request);
          const headers = new Headers(asset.headers);
          headers.set("Content-Encoding", "gzip");
          return new Response(asset.body, { status: asset.status, headers });
        } };
        const response = await handleRequest(request, environment, ctx, undefined, fetch, () => new Date("${now}"));
        if (response === null) return new Response(null, { status: 404 });
        const headers = new Headers(response.headers);
        headers.set("X-Benchmark-Request", requestId);
        headers.set("X-Benchmark-Reads", String(reads));
        headers.set("X-Benchmark-Peak", String(peak));
        return new Response(response.body, { status: response.status, headers });
      } };
    ` }, bundle: true, format: "esm", platform: "browser", target: "es2022", write: false, external: ["cloudflare:workers", "node:*"],
  });

  bundles.set(key, created);

  return created;
}

export async function eventPerformanceRuntime(settings: EventPerformanceSettings, workerScript?: string) {
  let actorId = settings.memberId ?? member;
  const bundled = workerScript === undefined ? await bundleWorker(settings) : null;
  const script = workerScript ?? bundled?.outputFiles?.[0]?.text;
  assert.ok(script);
  let discordCalls = 0;
  let discordGets = 0;
  let discordWrites = 0;
  let permissionReads = 0;
  let membership = 200;
  let isOfficer = settings.officer === true;
  let channelVisible = true;
  let botCanPost = true;
  let messages = 0;
  let botCanThread = true;
  const threads = new Set<string>();
  const permissions = String((1n << 10n) | (1n << 16n));
  const postingPermissions = String(BigInt(permissions) | (1n << 11n) | (1n << 14n) | (1n << 34n) | (1n << 35n) | (1n << 38n));

  function resetMetrics() {
    discordCalls = 0;
    discordGets = 0;
    discordWrites = 0;
    permissionReads = 0;
  }

  const origin = "https://events.example";

  const bindings: NonNullable<MiniflareWorkerConfig["env"]> = {
    EVENT_OBJECT: { type: "durable-object", worker: "events-performance", exportName: "BenchmarkEventObject" },
    DB: { type: "d1", name: "events-performance" },
    FORM_SECRET: { type: "text", value: "synthetic-benchmark-signing-key-32-characters" },
    DISCORD_BOT_TOKEN: { type: "text", value: "synthetic-benchmark-token" },
    DISCORD_GUILD_ID: { type: "text", value: guild },
    DISCORD_APPLICATION_ID: { type: "text", value: "100000000000000001" },
    DISCORD_CLIENT_SECRET: { type: "text", value: "synthetic-client" },
    DISCORD_RANK_ROLE_IDS: { type: "text", value: JSON.stringify({ officer: officerRole }) },
    PUBLIC_SITE_ORIGIN: { type: "text", value: origin },
  };

  if (settings.assetsDirectory !== undefined) bindings["ASSETS"] = { type: "assets" };

  if (settings.google !== undefined) {
    bindings["GOOGLE_CLIENT_ID"] = { type: "text", value: "synthetic-google-client" };
    bindings["GOOGLE_CLIENT_SECRET"] = { type: "text", value: "synthetic-google-client-secret" };
  }

  const runtime = new Miniflare({ workers: [{
    config: {
      name: "events-performance", compatibilityDate: "2026-09-01", compatibilityFlags: ["nodejs_compat"],
      manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: script } } },
      exports: { BenchmarkEventObject: { type: "durable-object", storage: "sqlite" } },
      env: bindings,
      assets: settings.assetsDirectory === undefined ? undefined : { directory: settings.assetsDirectory, hasUserWorker: true, htmlHandling: "auto-trailing-slash", runWorkerFirst: true },
    }, dev: { unsafeDirectSockets: settings.directHttp === true ? [{ host: "127.0.0.1", port: 0 }] : undefined, outboundService: { type: "fetcher", handler: async request => {
      discordCalls++;
      const path = new URL(request.url).pathname;

      if (request.method === "GET") {
        discordGets++;

        if (path.startsWith("/api/v10/guilds/") || path === "/api/v10/users/@me") permissionReads++;
      } else discordWrites++;

      if ((settings.discordDelay ?? 0) > 0) await new Promise(resolve => setTimeout(resolve, settings.discordDelay));
      assert.equal(new URL(request.url).origin, "https://discord.com");

      if (path === `/api/v10/channels/${channel}/messages`) {
        if (request.method === "GET") return MiniflareResponse.json([]);

        if (request.method === "POST") return MiniflareResponse.json({ id: String(800000000000000000n + BigInt(++messages)) });
      }

      if (request.method === "PATCH" && new RegExp(`^/api/v10/channels/${channel}/messages/\\d{18}$`, "u").test(path)) return MiniflareResponse.json({});
      const threadStart = /\/messages\/(\d+)\/threads$/u.exec(path);

      if (threadStart?.[1] !== undefined && request.method === "POST") {
        threads.add(threadStart[1]);

        return MiniflareResponse.json({ id: threadStart[1] });
      }

      const card = /\/messages\/(\d+)$/u.exec(path);

      if (card?.[1] !== undefined && request.method === "GET") return MiniflareResponse.json(threads.has(card[1]) ? { thread: { id: card[1] } } : {});

      if (request.method === "PUT" || request.method === "DELETE") {
        assert.match(path, /\/thread-members\/\d+$/u);

        return new MiniflareResponse(null, { status: 204 });
      }

      if (request.method === "PATCH" && /^\/api\/v10\/channels\/\d+$/u.test(path)) return MiniflareResponse.json({});
      assert.equal(request.method, "GET");

      if (path === "/api/v10/users/@me") return MiniflareResponse.json({ id: "100000000000000001" });

      if (path === `/api/v10/guilds/${guild}/members/100000000000000001`) return MiniflareResponse.json({ user: { id: "100000000000000001" }, roles: botCanPost ? [officerRole] : [] });

      if (path === `/api/v10/guilds/${guild}/members/${actorId}`) return membership === 200
        ? MiniflareResponse.json({ user: { id: actorId, username: "Fixture member" }, roles: isOfficer ? [officerRole] : [] })
        : new MiniflareResponse(null, { status: membership });

      if (path === `/api/v10/guilds/${guild}`) return MiniflareResponse.json({ owner_id: "400000000000000002" });

      if (path === `/api/v10/guilds/${guild}/roles`) return MiniflareResponse.json([{ id: guild, permissions }, { id: officerRole, permissions: postingPermissions }]);

      if (path === `/api/v10/guilds/${guild}/channels`) return MiniflareResponse.json([
        { id: channel, guild_id: guild, type: 0, name: "lfg", permission_overwrites: [...channelVisible ? [] : [{ id: guild, type: 0, allow: "0", deny: String(1n << 10n) }], ...botCanThread ? [] : [{ id: "100000000000000001", type: 1, allow: "0", deny: String(1n << 35n) }]] },
        { id: privateChannel, guild_id: guild, type: 0, name: "private", permission_overwrites: [{ id: guild, type: 0, allow: "0", deny: String(1n << 10n) }] },
      ]);
      throw new Error(`Unexpected benchmark transport path ${path}`);
    } } },
  }] });

  try {
    const database = await runtime.getD1Database("DB");
    await database.exec("CREATE TABLE event_sessions (token_hash TEXT PRIMARY KEY, member_id TEXT, expires_at TEXT); CREATE TABLE members (id TEXT PRIMARY KEY, rank TEXT, left_at TEXT); CREATE TABLE event_index (id TEXT PRIMARY KEY, channel_id TEXT, starts_at TEXT, status TEXT, created_at TEXT, ends_at TEXT, publish_at TEXT, indexed_version INTEGER, work_due_at INTEGER)");
    await database.prepare("INSERT INTO event_sessions VALUES (?, ?, ?)").bind(await applicationDigest(session), actorId, "2026-12-01T00:00:00.000Z").run();
    await database.prepare("INSERT INTO members VALUES (?, ?, NULL)").bind(actorId, "officer").run();

    if (settings.google === "disconnected") await database.exec("CREATE TABLE event_calendar_connections (member_id TEXT PRIMARY KEY)");

    const rows = Array.from({ length: settings.rows }, (_, index) => {
      const id = index.toString(16).padStart(16, "0");
      const indexChannel = settings.privateEvery !== undefined && index % settings.privateEvery === 0 ? privateChannel : channel;
      const starts = new Date(Date.parse(settings.ongoingFirst === true && index === 0 || settings.history === true && index % 5 !== 0 ? "2026-10-01T00:00:00.000Z" : "2026-11-10T00:00:00.000Z") + (settings.sameStart === true ? 0 : index * 3_600_000));
      const draft = settings.draftsEvery !== undefined && index % settings.draftsEvery === 0;

      return { id, indexChannel, input: { title: settings.title ?? `Fixture run ${index}`, kind: draft ? "general" : "dungeon", capacity: 5,
        channelId: settings.staleChannel === id ? privateChannel : indexChannel,
        startsAt: starts.toISOString(), endsAt: settings.ongoingFirst === true && index === 0 ? "2026-11-10T01:00:00.000Z" : new Date(starts.getTime() + 3_600_000).toISOString(), timeZone: "America/Chicago", status: draft ? "draft" : "published",
        options: [{ id: "tank", label: "Tank", capacity: 1 }, { id: "healer", label: "Healer", capacity: 1 }, { id: "dps", label: "DPS", capacity: 3 }], reminderMinutes: [] } };
    });

    const seeded = await runtime.dispatchFetch(`${origin}/__seed`, { method: "POST", body: JSON.stringify(rows) });
    assert.equal(seeded.status, 200);
    await seeded.text();

    return {
      runtime, script, database,
      resetMetrics,
      metrics() { return { discordCalls, discordGets, discordWrites, permissionReads }; },
      async switchMember(id: string) {
        await database.prepare("UPDATE event_sessions SET member_id = ?").bind(id).run();
        actorId = id;
        isOfficer = false;
      },
      revokeMembership() { membership = 404; },
      loseOfficerRole() { isOfficer = false; },
      hideChannel() { channelVisible = false; },
      loseBotPosting() { botCanPost = false; },
      loseBotThreads() { botCanThread = false; },
      membershipUnavailable() { membership = 503; },
      async requestWrite(path: string, body: string, method: "POST" | "PATCH" = "POST", key?: string) {
        const sessionReply = await runtime.dispatchFetch(`${origin}/events/api/session`, { headers: { Cookie: `tt_event_session=${session}` } });
        assert.equal(sessionReply.status, 200);
        const current = decodeEventSession(await sessionReply.json());

        const headers = new Headers({ Cookie: `tt_event_session=${session}`, Origin: origin, "X-CSRF-Token": current.csrfToken,
          "Content-Type": "application/json", "X-Benchmark-Object-Delay": String(settings.objectDelay ?? 0) });

        if (key !== undefined) headers.set("Idempotency-Key", key);
        resetMetrics();
        const start = performance.now();
        const response = await runtime.dispatchFetch(`${origin}${path}`, { method, body, headers: [...headers.entries()] });
        const text = await response.text();

        return { milliseconds: performance.now() - start, status: response.status, discordCalls, discordGets, discordWrites, permissionReads,
          event: response.ok ? decodeEventSnapshot(JSON.parse(text)) : null,
          reads: Number(response.headers.get("X-Benchmark-Reads")), bytes: Buffer.byteLength(text) };
      },
      async request(path = "/events/api/events") {
        discordCalls = 0;
        const start = performance.now();
        const headers = new Headers({ Cookie: `tt_event_session=${session}`, "X-Benchmark-Object-Delay": String(settings.objectDelay ?? 0) });

        if (settings.readFailure !== undefined) headers.set("X-Benchmark-Read-Failure", settings.readFailure);
        const response = await runtime.dispatchFetch(`${origin}${path}`, { headers: [...headers.entries()] });
        const text = await response.text();
        const milliseconds = performance.now() - start;

        if (response.ok && path === "/events/api/session") decodeEventSession(JSON.parse(text));

        if (response.ok && path === "/events/api/google/status") decodeEventGoogleStatus(JSON.parse(text));
        const pathname = new URL(path, origin).pathname;
        const isPage = pathname === "/events/api/events" || pathname === "/events/api/bootstrap";
        const page = response.ok && isPage ? Schema.decodeUnknownSync(Schema.Struct({ events: Schema.Array(eventSnapshotSchema), nextCursor: Schema.NullOr(Schema.String) }))(JSON.parse(text)) : null;
        const bootstrap = response.ok && pathname === "/events/api/bootstrap" ? decodeEventBootstrap(JSON.parse(text)) : null;
        const events = page?.events ?? [];
        const event = response.ok && /^\/events\/api\/events\/[a-f0-9]{16}$/u.test(path) ? decodeEventSnapshot(JSON.parse(text)) : null;

        return { milliseconds, status: response.status, bytes: Buffer.byteLength(text), discordCalls, bootstrap, event,
          reads: Number(response.headers.get("X-Benchmark-Reads")), peak: Number(response.headers.get("X-Benchmark-Peak")), events, nextCursor: page?.nextCursor ?? null,
          cacheControl: response.headers.get("Cache-Control"), vary: response.headers.get("Vary") };
      },
    };
  } catch (error) { await runtime.dispose(); throw error; }
}
