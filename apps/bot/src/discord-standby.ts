import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, type DiscordFetch } from "@tiger/core/discord";
import { readRequestHook, signRequestHook } from "@tiger/core/request-hooks";
import { isValidUrl, nonNegativeInt } from "@tiger/core/schema";
import { RELAY_STATUS, relayClaimSchema, relayEventSchema, relayLeaseSchema, relayMessageSchema, relayReleaseSchema } from "@tiger/core/relay-ingress";
import { connectGateway, type GatewaySession, type GatewaySocket } from "@tiger/core/discord-gateway";
import type { DurableObjectStorage } from "cloudflare:workers";
import { addonReportMessageSchema, dispatchAddonReport, isAddonReportPost } from "./addon-report.ts";
import { prepareDiscordMention, type Background, type RequestEnv } from "./bot-requests.ts";
import { incidentRoute, type SentryIncidentEnv } from "./sentry-incident.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { AddonReportStore } from "./stores/addon-report-store.ts";
import { enterStores } from "./stores/d1.ts";
import { SettingsStore } from "./stores/settings-store.ts";

const decodeAddonReportMessage = Schema.decodeUnknownOption(addonReportMessageSchema);

export type StandbyEnv = RequestEnv & SentryIncidentEnv & {
  readonly DB: D1Database;
  readonly DISCORD_STANDBY?: string;
};

type SqlValue = string | number | null;

export type StandbyStorage = Pick<DurableObjectStorage, "getAlarm" | "setAlarm" | "deleteAlarm"> & {
  readonly sql: { exec(query: string, ...bindings: SqlValue[]): { toArray(): unknown[] } };
};

export const LEASE_MS = 30_000;

export const HOLD_MS = 3_000;

export const TICK_MS = 30_000;

export const CLAIM_MS = 90_000;

export const KEEP_MS = 6 * 3_600_000;

export const EXPIRE_MS = 24 * 3_600_000;

export const BUFFER_LIMIT = 2_000;

export const IDENTIFY_RESERVE = 20;

export const IDENTIFY_SPACING_MS = 10_000;

const MAX_INFLIGHT = 4;

export const RECEIVE_FRESH_MS = 120_000;

export const STATUS_MS = 60_000;

export const STATUS_KEY = "discord_standby_status";

const CHECKPOINT_MS = 5_000;

const FATAL_CODES = [4004, 4010, 4011, 4012, 4013, 4014];

const DEFAULT_GATEWAY = "wss://gateway.discord.gg";

const HOOK_URL = "https://standby.internal/hooks/discord-mention";

const REPORT_PREFIX = "report:";

export const REPORT_LIMIT = 512;

const MENTIONS = "message_id NOT GLOB 'report:*'";

const REPORTS = "message_id GLOB 'report:*'";

const decodeEventMessage = Schema.decodeUnknownSync(relayMessageSchema);

const eventFromMessage = relayMessageSchema.pipe(
  Schema.decodeTo(
    relayEventSchema,
    SchemaTransformation.transform({
      decode: message => ({ type: "event" as const, message }),
      encode: ({ message }) => message,
    }),
  ),
);

export const ingressSchema = Schema.Union([
  relayEventSchema,
  relayClaimSchema,
  relayLeaseSchema,
  relayReleaseSchema,
  Schema.Struct({ type: Schema.Literal("start") }),
  Schema.Struct({ type: Schema.Literal("stop") }),
  Schema.Struct({ type: Schema.Literal("status") }),
  eventFromMessage,
]);

const decodeIngress = Schema.decodeUnknownOption(ingressSchema);

export type Ingress = typeof ingressSchema.Type;

export interface IngressResult {
  readonly status: number;
  readonly body: object;
}

const sessionSchema = Schema.Struct({
  sequence: Schema.NullOr(Schema.Int),
  sessionId: Schema.NullOr(Schema.String),
  resumeUrl: Schema.NullOr(Schema.String),
  botId: Schema.NullOr(Schema.String),
  botRoleIds: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
});

const leaseSchema = Schema.Struct({ generation: nonNegativeInt, expiresAt: Schema.Finite });

const countsSchema = Schema.Struct({ cloud: nonNegativeInt, local: nonNegativeInt, lastCloudAt: Schema.Finite });

const connectSchema = Schema.Struct({ failures: nonNegativeInt, nextAt: Schema.Finite, identifyAt: Schema.Finite, lastCode: Schema.NullOr(Schema.Finite), maxConcurrency: Schema.NullOr(Schema.Finite), lastError: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))) });

const decodeSession = Schema.decodeUnknownOption(sessionSchema);

const decodeLease = Schema.decodeUnknownOption(leaseSchema);

const decodeCounts = Schema.decodeUnknownOption(countsSchema);

const decodeConnect = Schema.decodeUnknownOption(connectSchema);

const decodeBoolean = Schema.decodeUnknownOption(Schema.Boolean);

const decodeGatewayBot = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String.check(Schema.makeFilter(isValidUrl)), session_start_limit: Schema.Struct({ remaining: Schema.Finite, reset_after: Schema.Finite, max_concurrency: Schema.optional(Schema.Finite) }) }));

const FRESH_CONNECT: typeof connectSchema.Type = { failures: 0, nextAt: 0, identifyAt: 0, lastCode: null, maxConcurrency: null, lastError: null };

class DiscoveryError extends Error {
  public readonly status: number;

  public constructor(status: number) {
    super("Gateway discovery failed");
    this.status = status;
  }
}

const ERROR_NAMES = ["TypeError", "RangeError", "SyntaxError", "TimeoutError", "AbortError", "SchemaError"];

export const failureReason = (error: Error): string => {
  if (error instanceof DiscoveryError) return `discovery_http_${error.status}`;

  return ERROR_NAMES.includes(error.name) ? error.name : "Error";
};

const messageRow = Schema.Struct({ message_id: Schema.String, payload: Schema.String, attempts: Schema.Finite });

const decodeMessageRow = Schema.decodeUnknownSync(messageRow);

const decodeMetadataRow = Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.Struct({ value: Schema.String })));

const decodeCountRow = Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.Struct({ n: Schema.Finite })));

const decodeNextDueRow = Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.Struct({ at: Schema.NullOr(Schema.Finite) })));

export interface StandbyDeps {
  readonly env: StandbyEnv;
  readonly storage: StandbyStorage;
  readonly transport: typeof fetch;
  readonly connect: (url: string) => GatewaySocket;
  readonly background: Background;
  readonly clock?: () => number;
  readonly receive?: (request: Request, now: string) => Promise<Response>;
}

export const standbyEnabled = (env: Pick<StandbyEnv, "DISCORD_STANDBY">): boolean => env.DISCORD_STANDBY === "on";

function writeStandbyStatus(db: D1Database, value: string, now: string): Promise<void> {
  const program = Effect.flatMap(SettingsStore, store => store.upsertStandbyStatus(STATUS_KEY, value, now));

  return enterStores(() => SettingsStore.layer(db), undefined, run => run(program));
}

export const retryDelay = (attempts: number): number => Math.min(300_000, 2_000 * 2 ** Math.min(attempts, 8));

export class DiscordStandby {
  private readonly deps: StandbyDeps;
  private readonly clock: () => number;
  private readonly active = new Set<string>();
  private readonly activeReports = new Set<string>();
  private session: GatewaySession | undefined;
  private savedAt = 0;
  private savedSession = "";
  private forceSave = false;
  private connection: Promise<void> | undefined;
  private stop: AbortController | undefined;
  private lastAckAt = 0;
  private phase: "idle" | "connecting" | "hello" | "ready" = "idle";
  private helloAt = 0;
  private readyAt = 0;
  private publishedSignature = "";
  private publishedAt = 0;

  public constructor(deps: StandbyDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
    this.sql("CREATE TABLE IF NOT EXISTS standby_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.sql(`CREATE TABLE IF NOT EXISTS standby_events (
      message_id TEXT PRIMARY KEY, payload TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL,
      due_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, received_at INTEGER NOT NULL, finished_at INTEGER)`);
    this.sql("CREATE INDEX IF NOT EXISTS standby_events_due ON standby_events (status, due_at)");
  }

  private sql(query: string, ...bindings: SqlValue[]) {
    return this.deps.storage.sql.exec(query, ...bindings).toArray();
  }

  private read<T>(key: string, decode: (value: Schema.Json) => Option.Option<T>, fallback: T): T {
    const row = decodeMetadataRow(this.sql("SELECT value FROM standby_meta WHERE key = ?", key)[0]);
    const parsed = row === undefined ? Option.none() : decode(JSON.parse(row.value));

    return Option.getOrElse(parsed, () => fallback);
  }

  private write<T>(key: string, value: T): void {
    this.sql("INSERT INTO standby_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }

  private lease(): typeof leaseSchema.Type {
    return this.read("lease", decodeLease, { generation: 0, expiresAt: 0 });
  }

  private paused(): boolean {
    return this.read("paused", decodeBoolean, false);
  }

  private connectState(): typeof connectSchema.Type {
    return this.read("connect", decodeConnect, FRESH_CONNECT);
  }

  private count(status: string): number {
    return decodeCountRow(this.sql("SELECT COUNT(*) AS n FROM standby_events WHERE status = ?", status)[0])?.n ?? 0;
  }

  private loadSession(): GatewaySession {
    if (this.session !== undefined) return this.session;
    const saved = this.read("session", decodeSession, { sequence: null, sessionId: null, resumeUrl: null, botId: null, botRoleIds: [] });
    this.session = { ...saved, botRoleIds: new Map(saved.botRoleIds) };
    this.savedSession = JSON.stringify(saved);

    return this.session;
  }

  private saveSession(force: boolean): void {
    const { session } = this;

    if (session === undefined) return;
    const now = this.clock();
    const value = JSON.stringify({ ...session, botRoleIds: [...session.botRoleIds] });

    if (value === this.savedSession || !force && !this.forceSave && now - this.savedAt < CHECKPOINT_MS) return;
    this.write("session", JSON.parse(value));
    this.savedSession = value;
    this.savedAt = now;
    this.forceSave = false;
  }

  public leaseHealthy(): boolean {
    return this.lease().expiresAt > this.clock();
  }

  private wanted(): boolean {
    return standbyEnabled(this.deps.env) && !this.paused();
  }

  private scopeDiscord(): DiscordFetch {
    return withDiscordGlobalLimit(this.deps.transport, createDiscordGlobalLimit());
  }

  public async handle(body: Ingress): Promise<IngressResult> {
    const now = this.clock();
    const lease = this.lease();

    return Match.value(body).pipe(
      Match.discriminatorsExhaustive("type")({
        event: async current => {
          const outcome = this.accept(current.message, "local");

          if (outcome === "full") return { status: 503, body: { error: "buffer_full" } };
          this.pump(this.scopeDiscord());
          await this.schedule();

          return { status: 202, body: { accepted: true, duplicate: outcome === "merged" } };
        },
        claim: () => {
          this.write("lease", { generation: lease.generation + 1, expiresAt: 0 });

          return { status: 200, body: { generation: lease.generation + 1 } };
        },
        lease: current => {
          if (current.generation !== lease.generation) return { status: RELAY_STATUS.fenced, body: { error: "stale_generation" } };
          this.write("lease", { generation: lease.generation, expiresAt: now + LEASE_MS });

          return { status: 200, body: { expires_in_ms: LEASE_MS } };
        },
        release: async current => {
          if (current.generation !== lease.generation) return { status: RELAY_STATUS.fenced, body: { error: "stale_generation" } };
          this.write("lease", { generation: lease.generation, expiresAt: 0 });
          this.sql("UPDATE standby_events SET due_at = ? WHERE status = 'pending' AND due_at > ?", now, now);
          this.pump(this.scopeDiscord());
          await this.schedule();

          return { status: 200, body: { released: true } };
        },
        start: async () => {
          if (!standbyEnabled(this.deps.env)) return { status: 409, body: { error: "disabled" } };
          this.write("paused", false);
          this.write("connect", { ...this.connectState(), failures: 0, nextAt: 0 });
          await this.tick();

          return { status: 200, body: this.status() };
        },
        stop: async () => {
          this.write("paused", true);
          this.stop?.abort();
          await this.schedule();

          return { status: 200, body: this.status() };
        },
        status: () => ({ status: 200, body: this.status() }),
      }),
    );
  }

  private counts(): typeof countsSchema.Type {
    return this.read("counts", decodeCounts, { cloud: 0, local: 0, lastCloudAt: 0 });
  }

  private status() {
    const now = this.clock();
    const lease = this.lease();
    const connect = this.connectState();
    const counts = this.counts();
    const iso = (time: number) => time === 0 ? null : new Date(time).toISOString();
    const receiving = this.phase === "ready" && now - Math.max(this.readyAt, this.lastAckAt) <= RECEIVE_FRESH_MS;

    return {
      now: new Date(now).toISOString(), enabled: standbyEnabled(this.deps.env), paused: this.paused(), connected: receiving,
      connection: { phase: this.phase, run_pending: this.connection !== undefined, hello_at: iso(this.helloAt), ready_at: iso(this.readyAt), last_ack_at: iso(this.lastAckAt) },
      lease: { generation: lease.generation, healthy: lease.expiresAt > now },
      session: { resumable: this.loadSession().sessionId !== null },
      connect: { failures: connect.failures, next_try_at: iso(connect.nextAt > now ? connect.nextAt : 0), last_close_code: connect.lastCode, last_error: connect.lastError, max_concurrency: connect.maxConcurrency },
      received: { cloud: counts.cloud, local: counts.local, last_cloud_at: iso(counts.lastCloudAt) },
      events: { pending: this.count("pending"), sending: this.count("sending"), done: this.count("done"), rejected: this.count("rejected"), expired: this.count("expired") },
    };
  }

  private publishStatus(): void {
    const status = this.status();
    const { now, connection, ...stable } = status;
    const signature = JSON.stringify({ ...stable, phase: connection.phase, run_pending: connection.run_pending });
    const at = this.clock();

    if (signature === this.publishedSignature && at - this.publishedAt < STATUS_MS) return;
    this.publishedSignature = signature;
    this.publishedAt = at;

    try {
      this.deps.background(writeStandbyStatus(this.deps.env.DB, JSON.stringify(status), now)
        .then(() => undefined, () => { console.warn(JSON.stringify({ event: "standby_status_failed" })); }));
    } catch {
      console.warn(JSON.stringify({ event: "standby_status_failed" }));
    }
  }

  private accept(message: typeof relayMessageSchema.Type, source: "local" | "cloud"): "stored" | "merged" | "full" {
    const now = this.clock();
    const counts = this.counts();
    this.write("counts", source === "cloud" ? { ...counts, cloud: counts.cloud + 1, lastCloudAt: now } : { ...counts, local: counts.local + 1 });
    const post = decodeAddonReportMessage(message);
    const report = Option.isSome(post) && isAddonReportPost(post.value, this.deps.env);
    const mention = !report || message.message_reference !== undefined || message.mentions.length > 0;
    const reportKey = REPORT_PREFIX + message.id;
    const exists = (id: string) => this.sql("SELECT 1 FROM standby_events WHERE message_id = ?", id).length > 0;
    const needMention = mention && !exists(message.id);
    const needReport = report && !exists(reportKey);

    const releaseMention = () => {
      if (source === "local" && mention) this.sql("UPDATE standby_events SET source = 'both', due_at = ? WHERE message_id = ? AND status = 'pending' AND source = 'cloud'", now, message.id);
    };

    if (!needMention && !needReport) {
      releaseMention();

      return "merged";
    }

    const waiting = (kind: typeof REPORTS | typeof MENTIONS) => decodeCountRow(this.sql(`SELECT COUNT(*) AS n FROM standby_events WHERE status IN ('pending', 'sending') AND ${kind}`)[0])?.n ?? 0;
    const save = (id: string, due: number) => this.sql("INSERT OR IGNORE INTO standby_events (message_id, payload, source, status, due_at, received_at) VALUES (?, ?, ?, 'pending', ?, ?)", id, JSON.stringify(message), source, due, now);

    if (needMention && waiting(MENTIONS) >= BUFFER_LIMIT) return "full";

    if (needReport && waiting(REPORTS) >= REPORT_LIMIT) {
      console.warn(JSON.stringify({ event: "addon_report_buffer_full" }));

      return "full";
    }

    if (needMention) {
      const expiresAt = this.lease().expiresAt;
      save(message.id, source === "cloud" && expiresAt > now ? Math.min(now + HOLD_MS, expiresAt) : now);
    } else {
      releaseMention();
    }

    if (needReport) save(reportKey, now);

    return "stored";
  }

  private pump(discord: DiscordFetch): void {
    this.pumpQueue(MENTIONS, this.active, MAX_INFLIGHT, discord);
    this.pumpQueue(REPORTS, this.activeReports, 1, discord);
  }

  private pumpQueue(kind: typeof MENTIONS | typeof REPORTS, active: Set<string>, limit: number, discord: DiscordFetch): void {
    if (active.size >= limit) return;
    const now = this.clock();
    const due = this.sql(`SELECT message_id, payload, attempts FROM standby_events WHERE status IN ('pending', 'sending') AND ${kind} AND due_at <= ? ORDER BY due_at, message_id LIMIT ?`, now, limit);

    for (const entry of due) {
      if (active.size >= limit) break;
      const row = decodeMessageRow(entry);

      if (active.has(row.message_id)) continue;
      this.sql("UPDATE standby_events SET status = 'sending', due_at = ?, attempts = attempts + 1 WHERE message_id = ?", now + CLAIM_MS, row.message_id);
      active.add(row.message_id);

      this.deps.background(this.deliver(row, discord).finally(() => {
        active.delete(row.message_id);
        this.publishStatus();
        this.pump(discord);
      }).then(() => this.schedule(), () => undefined));
    }
  }

  private async deliverMention(payload: string, started: number, discord: DiscordFetch): Promise<"done" | "rejected" | "retry"> {
    const secret = this.deps.env.DISCORD_MENTION_HOOK_SECRET;

    if (!secret) throw new Error("The hook secret is not set.");
    const timestamp = String(Math.floor(started / 1_000));

    const request = new Request(HOOK_URL, { method: "POST", body: payload,
      headers: { "X-Hook-Timestamp": timestamp, "X-Hook-Signature": await signRequestHook(secret, timestamp, payload) } });

    const response = await (this.deps.receive ?? (async (signed, now) => {
      const program = await prepareDiscordMention(signed, this.deps.env, discord, now);
      const { botOperationLayer } = await import("./operation-layer.ts");

      return enterStores(() => botOperationLayer(this.deps.env), undefined, run => run(program));
    }))(request, new Date(started).toISOString());

    await response.body?.cancel();

    return response.ok ? "done" : response.status === 400 ? "rejected" : "retry";
  }

  private async deliver(row: typeof messageRow.Type, discord: DiscordFetch): Promise<void> {
    const started = this.clock();
    let outcome: "done" | "rejected" | "retry" = "retry";

    try {
      if (row.message_id.startsWith(REPORT_PREFIX)) {
        const post = decodeAddonReportMessage(JSON.parse(row.payload));

        const result = Option.isSome(post)
          ? await enterStores(() => AddonReportStore.layer(this.deps.env.DB), undefined, run =>
            run(dispatchAddonReport(post.value, this.deps.env, new Date(started).toISOString())))
          : "ignored";

        outcome = Match.value(result).pipe(
          Match.withReturnType<"done" | "rejected" | "retry">(),
          Match.when("retry", () => "retry"),
          Match.when("stopped", () => "rejected"),
          Match.orElse(() => "done"),
        );
      } else {
        outcome = await this.deliverMention(row.payload, started, discord);
      }
    } catch {
      console.warn(JSON.stringify({ event: "standby_delivery_failed", attempts: row.attempts + 1 }));
    }

    const now = this.clock();

    if (outcome === "retry") this.sql("UPDATE standby_events SET status = 'pending', due_at = ? WHERE message_id = ? AND status = 'sending' AND attempts = ?", now + retryDelay(row.attempts + 1), row.message_id, row.attempts + 1);
    else this.sql("UPDATE standby_events SET status = ?, payload = '', finished_at = ? WHERE message_id = ? AND status = 'sending' AND attempts = ?", outcome, now, row.message_id, row.attempts + 1);
  }

  private async schedule(): Promise<void> {
    const now = this.clock();
    const times = this.eventWakes(now);

    if (this.wanted()) {
      times.push(now + TICK_MS);

      if (this.connection === undefined) times.push(this.connectState().nextAt);
    }

    if (times.length === 0) {
      await this.deps.storage.deleteAlarm();

      return;
    }

    await this.deps.storage.setAlarm(Math.max(now, Math.min(...times)));
  }

  private eventWakes(now: number): number[] {
    const times: number[] = [];
    const future = decodeNextDueRow(this.sql("SELECT MIN(due_at) AS at FROM standby_events WHERE status IN ('pending', 'sending') AND due_at > ?", now)[0])?.at;

    if (future !== null && future !== undefined) times.push(future);

    const wake = (kind: typeof MENTIONS | typeof REPORTS, active: Set<string>, limit: number) => {
      const sending = [...active];
      const skip = sending.length === 0 ? "" : ` AND message_id NOT IN (${sending.map(() => "?").join(", ")})`;
      const due = this.sql(`SELECT 1 AS due FROM standby_events WHERE status IN ('pending', 'sending') AND ${kind} AND due_at <= ?${skip} LIMIT 1`, now, ...sending);

      if (due.length > 0) times.push(active.size < limit ? now : now + TICK_MS);
    };

    wake(MENTIONS, this.active, MAX_INFLIGHT);
    wake(REPORTS, this.activeReports, 1);

    return times;
  }

  public async tick(): Promise<void> {
    const now = this.clock();

    try {
      this.sql("UPDATE standby_events SET status = 'expired', payload = '', finished_at = ? WHERE status IN ('pending', 'sending') AND received_at < ?", now, now - EXPIRE_MS);
      this.sql("DELETE FROM standby_events WHERE status IN ('done', 'rejected', 'expired') AND finished_at < ?", now - KEEP_MS);
      this.pump(this.scopeDiscord());

      if (this.wanted()) this.ensureConnection();
      else this.stop?.abort();
    } finally {
      this.publishStatus();
      await this.schedule();
    }
  }

  private ensureConnection(): void {
    if (this.connection !== undefined || this.connectState().nextAt > this.clock()) return;

    this.connection = this.run().catch((error: Error) => {
      this.phase = "idle";
      const state = this.connectState();
      const reason = failureReason(error);
      this.write("connect", { ...state, failures: state.failures + 1, nextAt: this.clock() + retryDelay(state.failures + 1), lastError: reason });
      console.warn(JSON.stringify({ event: "standby_connect_failed", reason, failures: state.failures + 1 }));
    }).finally(() => {
      this.connection = undefined;
      this.publishStatus();
      this.deps.background(this.schedule().catch(() => undefined));
    });
  }

  private async planIdentify(): Promise<string | null> {
    const state = this.connectState();
    const now = this.clock();

    if (state.identifyAt + IDENTIFY_SPACING_MS > now) {
      this.write("connect", { ...state, nextAt: state.identifyAt + IDENTIFY_SPACING_MS });

      return null;
    }

    const { transport } = this.deps;
    const response = await transport("https://discord.com/api/v10/gateway/bot", { headers: { Authorization: `Bot ${this.deps.env.DISCORD_BOT_TOKEN}` }, signal: AbortSignal.timeout(10_000) });

    if (!response.ok) throw new DiscoveryError(response.status);
    const gateway = decodeGatewayBot(await response.json());
    const limit = gateway.session_start_limit;

    if (limit.remaining < IDENTIFY_RESERVE) {
      this.write("connect", { ...state, nextAt: now + Math.min(Math.max(limit.reset_after, 60_000), 900_000), maxConcurrency: limit.max_concurrency ?? null });

      return null;
    }

    this.write("connect", { ...state, identifyAt: now, maxConcurrency: limit.max_concurrency ?? null });

    return gateway.url;
  }

  private async run(): Promise<void> {
    const session = this.loadSession();
    const stop = new AbortController();
    this.stop = stop;
    let gatewayUrl = DEFAULT_GATEWAY;

    if (session.sessionId === null || session.sequence === null) {
      const planned = await this.planIdentify();

      if (planned === null) return;
      gatewayUrl = planned;
    }

    const started = this.clock();
    this.phase = "connecting";
    this.lastAckAt = 0;
    this.helloAt = 0;
    this.readyAt = 0;

    const code = await connectGateway({ token: this.deps.env.DISCORD_BOT_TOKEN, gatewayUrl, session, signal: stop.signal, client: "tiger-team-cloud",
      reportChannelId: incidentRoute(this.deps.env) === null ? undefined : this.deps.env.DISCORD_ADDON_REPORT_CHANNEL_ID,
      connect: this.deps.connect,
      onAck: () => { this.lastAckAt = this.clock(); },
      onState: state => {
        if (state === "hello") {
          this.phase = "hello";
          this.helloAt = this.clock();
        } else {
          this.phase = "ready";
          this.readyAt = this.clock();
          const connect = this.connectState();

          if (connect.lastError !== null) this.write("connect", { ...connect, lastError: null });
        }

        this.publishStatus();
      },
      checkpoint: () => this.saveSession(false),
      mention: async message => {
        if (this.accept(decodeEventMessage(message), "cloud") === "full") throw new Error("The standby buffer is full.");
        this.forceSave = true;
        this.pump(this.scopeDiscord());
        await this.schedule();
        this.publishStatus();
      },
    });

    this.phase = "idle";
    this.saveSession(true);
    const state = this.connectState();

    if (stop.signal.aborted) {
      this.write("connect", { ...state, failures: 0, nextAt: 0, lastCode: code });

      return;
    }

    const failures = this.clock() - started > 60_000 ? 0 : state.failures + 1;
    const wait = FATAL_CODES.includes(code) ? 3_600_000 : Math.min(60_000, 5_000 * 2 ** Math.min(failures, 4));
    this.write("connect", { ...state, failures, nextAt: this.clock() + wait, lastCode: code });
  }
}

export interface StandbyStub {
  handle(body: Ingress): Promise<IngressResult>;
  ensure(): Promise<void>;
}

export interface StandbyNamespace {
  idFromName(name: string): { readonly toString: () => string };
  get(id: { readonly toString: () => string }): StandbyStub;
}

export type StandbyHookEnv = Pick<StandbyEnv, "DISCORD_STANDBY" | "DISCORD_MENTION_HOOK_SECRET"> & { readonly DISCORD_GATEWAY?: StandbyNamespace };

const singleton = (namespace: StandbyNamespace): StandbyStub => namespace.get(namespace.idFromName("primary"));

export async function handleDiscordGatewayHook(request: Request, env: StandbyHookEnv, now: string): Promise<Response> {
  if (!standbyEnabled(env) || !env.DISCORD_MENTION_HOOK_SECRET || !env.DISCORD_GATEWAY) return new Response("Not found", { status: RELAY_STATUS.disabled });
  const raw = await readRequestHook(request, env.DISCORD_MENTION_HOOK_SECRET, now);

  if (raw === null) return new Response("Unauthorized", { status: 401 });
  const parsed = decodeIngress(await new Response(raw).json().catch(() => null));

  if (Option.isNone(parsed)) return new Response("Bad request", { status: RELAY_STATUS.refused });
  const result = await singleton(env.DISCORD_GATEWAY).handle(parsed.value);

  return Response.json(result.body, { status: result.status });
}

export async function ensureDiscordStandby(env: StandbyHookEnv): Promise<void> {
  if (standbyEnabled(env) && env.DISCORD_GATEWAY) await singleton(env.DISCORD_GATEWAY).ensure();
}
