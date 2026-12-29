import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import * as Schema from "effect/Schema";
import { isValidUrl } from "@tiger/core/schema";
import { signRequestHook } from "@tiger/core/request-hooks";
import { RELAY_STATUS } from "@tiger/core/relay-ingress";
import { connectGateway, forwardGatewayEvents, type GatewaySession, type GatewaySocket, type Mention } from "@tiger/core/discord-gateway";
import { IngressLease, LEASE_RENEW_MS } from "./ingress.ts";

const SPOOL_FILE = /^\d{17,20}\.json$/u;

const REJECTED_DIR = "rejected";

const HOOK_TIMEOUT_MS = 60_000;

export const IDLE_DELAY_MS = 30_000;

const GATEWAY_RESET_FALLBACK_MS = 1_000;

const MAX_RETRY_DELAY_MS = 60_000;

const MAX_TIMER_CHUNK_MS = 2_147_483_647;

export async function waitForRelay(ms: number, signal: AbortSignal): Promise<void> {
  let remaining = ms;

  while (remaining > 0 && !signal.aborted) {
    const step = Math.min(remaining, MAX_TIMER_CHUNK_MS);

    try {
      await delay(step, undefined, { signal });
    } catch (error) {
      if (!signal.aborted || !(error instanceof Error) || error.name !== "AbortError") throw error;

      return;
    }

    remaining -= step;
  }
}

type DeliveryOutcome =
  | { readonly status: "sent" }
  | { readonly status: "rejected" }
  | { readonly status: "retry"; readonly retryAfterMs: number };

export interface SpoolDrainDeps {
  readonly state: string;
  readonly signal: AbortSignal;
  readonly sendIngress?: ((body: string) => Promise<"sent" | "legacy">) | undefined;
  readonly postHook: (body: string, signal: AbortSignal) => Promise<Response>;
  readonly warn: (line: string) => void;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly failures?: number | undefined;
}

function parseRetryAfterMs(response: Response): number {
  if (response.status !== 429) return 0;
  const header = response.headers.get("retry-after")?.trim();

  if (header === undefined || !/^\d+$/u.test(header)) return 0;
  const seconds = Number(header);
  const ms = seconds * 1_000;

  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
}

function classifyHookResponse(response: Response): DeliveryOutcome {
  if (response.ok) return { status: "sent" };

  if (response.status === RELAY_STATUS.refused) return { status: "rejected" };

  return { status: "retry", retryAfterMs: parseRetryAfterMs(response) };
}

async function attemptDelivery(body: string, deps: SpoolDrainDeps): Promise<DeliveryOutcome> {
  if (deps.sendIngress !== undefined && await deps.sendIngress(body) === "sent") return { status: "sent" };

  const response = await deps.postHook(body, AbortSignal.any([deps.signal, AbortSignal.timeout(HOOK_TIMEOUT_MS)]));
  const outcome = classifyHookResponse(response);
  await response.body?.cancel().catch(() => undefined);

  return outcome;
}

async function retainRejected(state: string, source: string, name: string): Promise<void> {
  const rejectedDir = join(state, REJECTED_DIR);
  await mkdir(rejectedDir, { recursive: true, mode: 0o700 });
  await rename(source, join(rejectedDir, name));
}

export async function drainSpool(deps: SpoolDrainDeps): Promise<number> {
  let failures = deps.failures ?? 0;
  const names = (await readdir(deps.state)).filter(name => SPOOL_FILE.test(name)).sort();

  if (names.length === 0) return 0;

  for (const name of names) {
    if (deps.signal.aborted) break;
    const source = join(deps.state, name);
    let retryAfterMs = 0;

    try {
      const body = await readFile(source, "utf8");
      const outcome = await attemptDelivery(body, deps);

      if (outcome.status === "sent") {
        await unlink(source);
        failures = 0;
        continue;
      }

      if (outcome.status === "rejected") {
        await retainRejected(deps.state, source, name);
        deps.warn(JSON.stringify({ event: "mention_delivery_rejected", file: name, status: RELAY_STATUS.refused }));
        failures = 0;
        continue;
      }

      retryAfterMs = outcome.retryAfterMs;
    } catch {
      if (deps.signal.aborted) break;
    }

    if (deps.signal.aborted) break;
    failures += 1;
    deps.warn(JSON.stringify({ event: "mention_delivery_retry", failures }));
    const backoffMs = Math.min(MAX_RETRY_DELAY_MS, 1_000 * 2 ** Math.min(failures, 6));
    await deps.sleep(Math.max(backoffMs, retryAfterMs), deps.signal);
    break;
  }

  return failures;
}

export interface SpoolWake {
  readonly notify: () => void;
  readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
}

export function createSpoolWake(
  sleep: (ms: number, signal: AbortSignal) => Promise<void> = waitForRelay,
): SpoolWake {
  let notified = false;
  let waiter: (() => void) | undefined;

  return {
    notify() {
      notified = true;
      const release = waiter;
      waiter = undefined;
      release?.();
    },
    async wait(ms, signal) {
      if (signal.aborted) return;

      if (notified) {
        notified = false;

        return;
      }

      const wakeController = new AbortController();
      const combined = AbortSignal.any([signal, wakeController.signal]);

      waiter = () => {
        wakeController.abort();
      };

      try {
        await sleep(ms, combined);
      } finally {
        waiter = undefined;
        notified = false;
      }
    },
  };
}

export interface SpoolLoopDeps extends Omit<SpoolDrainDeps, "failures"> {
  readonly wake: SpoolWake;
  readonly idleDelayMs?: number | undefined;
}

export async function runSpoolLoop(deps: SpoolLoopDeps): Promise<void> {
  const idleDelayMs = deps.idleDelayMs ?? IDLE_DELAY_MS;
  let failures = 0;

  while (!deps.signal.aborted) {
    failures = await drainSpool({ ...deps, failures });

    if (deps.signal.aborted) break;

    if (failures === 0) await deps.wake.wait(idleDelayMs, deps.signal);
  }
}

export async function spoolMention(state: string, message: Mention, wake?: SpoolWake): Promise<void> {
  const name = decodeSnowflake(message.id);
  const path = join(state, `${name}.json`);
  await writeFile(`${path}.tmp`, JSON.stringify(message), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
  wake?.notify();
}

const decodeRelayConfig = Schema.decodeUnknownSync(Schema.Struct({
  hook: Schema.String.check(Schema.makeFilter(value => isValidUrl(value) && new URL(value).protocol === "https:")),
  state: Schema.String.check(Schema.isMinLength(1)),
  credentials: Schema.String.check(Schema.isMinLength(1)),
  ingress: Schema.optional(Schema.Literal("on")),
}));

const gatewayInfoSchema = Schema.Struct({
  url: Schema.String.check(Schema.makeFilter(isValidUrl)),
  session_start_limit: Schema.Struct({ remaining: Schema.Finite, reset_after: Schema.Finite }),
});

export type GatewayInfo = typeof gatewayInfoSchema.Type;

const decodeGatewayInfo = Schema.decodeUnknownSync(gatewayInfoSchema);

export interface GatewayLoopDeps {
  readonly token: string;
  readonly gateway: GatewayInfo;
  readonly session: GatewaySession;
  readonly signal: AbortSignal;
  readonly discover: (signal: AbortSignal) => Promise<GatewayInfo>;
  readonly connect: (url: string) => GatewaySocket;
  readonly mention: (message: Mention) => Promise<void>;
  readonly onAck: () => void;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly warn: (line: string) => void;
  readonly now?: (() => number) | undefined;
  readonly random?: (() => number) | undefined;
}

async function discoverGateway(token: string, signal: AbortSignal): Promise<GatewayInfo> {
  const response = await fetch("https://discord.com/api/v10/gateway/bot", {
    headers: { Authorization: `Bot ${token}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Gateway discovery failed");
  }

  return decodeGatewayInfo(await response.json());
}

function needsIdentify(session: GatewaySession): boolean {
  return session.sessionId === null || session.sequence === null;
}

export async function runGatewayLoop(deps: GatewayLoopDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  let gateway = deps.gateway;
  let remaining = gateway.session_start_limit.remaining;
  let freshDiscovery = true;
  let failures = 0;

  while (!deps.signal.aborted) {
    try {
      while (!deps.signal.aborted && needsIdentify(deps.session) && remaining < 1) {
        if (!freshDiscovery) {
          gateway = await deps.discover(deps.signal);
          remaining = gateway.session_start_limit.remaining;
          freshDiscovery = true;

          if (remaining >= 1) break;
        }

        const waitMs = gateway.session_start_limit.reset_after > 0 ? gateway.session_start_limit.reset_after : GATEWAY_RESET_FALLBACK_MS;
        await deps.sleep(waitMs, deps.signal);
        freshDiscovery = false;
      }
    } catch {
      if (deps.signal.aborted) break;
      failures += 1;
      deps.warn(JSON.stringify({ event: "gateway_discovery_retry", failures }));
      await deps.sleep(Math.min(60_000, 5_000 * 2 ** Math.min(failures, 4)) + random() * 1_000, deps.signal);
      continue;
    }

    if (deps.signal.aborted) break;
    const started = now();

    const code = await connectGateway({
      token: deps.token,
      gatewayUrl: gateway.url,
      session: deps.session,
      signal: deps.signal,
      mention: deps.mention,
      onAck: deps.onAck,
      onIdentify: () => {
        remaining = Math.max(0, remaining - 1);
        freshDiscovery = false;
      },
      connect: deps.connect,
    });

    if (deps.signal.aborted) break;

    if ([4004, 4010, 4011, 4012, 4013, 4014].includes(code)) throw new Error(`Gateway configuration refused (${code})`);
    failures = now() - started > 60_000 ? 0 : failures + 1;
    deps.warn(JSON.stringify({ event: "gateway_reconnect", code, failures }));
    await deps.sleep(Math.min(60_000, 5_000 * 2 ** Math.min(failures, 4)) + random() * 1_000, deps.signal);
  }
}

const decodeSnowflake = Schema.decodeUnknownSync(Schema.String.check(Schema.isPattern(/^\d{17,20}$/u)));

export async function signedPost(secret: string, url: string, body: string, signal: AbortSignal): Promise<Response> {
  const timestamp = String(Math.floor(Date.now() / 1_000));

  return fetch(url, { method: "POST", body, redirect: "error", signal,
    headers: { "Content-Type": "application/json", "X-Hook-Timestamp": timestamp, "X-Hook-Signature": await signRequestHook(secret, timestamp, body) } });
}

async function main(): Promise<void> {
  const config = decodeRelayConfig({ hook: process.env.MENTION_HOOK_URL, state: process.env.STATE_DIRECTORY, credentials: process.env.CREDENTIALS_DIRECTORY, ingress: process.env.STANDBY_INGRESS });

  const vaultToken = (await readFile(join(config.credentials, "agent-vault-token"), "utf8")).trim();

  const run = promisify(execFile);

  const vaultEnv = { ...process.env, AGENT_VAULT_TOKEN: vaultToken, AGENT_VAULT_VAULT: "tiger-team" };

  async function credential(name: string): Promise<string> {
    const { stdout } = await run("agent-vault", ["vault", "credential", "get", name, "--vault", "tiger-team"], { env: vaultEnv, timeout: 15_000 });
    const value = stdout.trim();

    if (!value) throw new Error(`${name} is empty`);

    return value;
  }

  const token = await credential("DISCORD_BOT_TOKEN");
  const secret = await credential("DISCORD_MENTION_HOOK_SECRET");
  const stop = new AbortController();
  process.once("SIGTERM", () => stop.abort());
  process.once("SIGINT", () => stop.abort());
  await mkdir(config.state, { recursive: true, mode: 0o700 });
  const session: GatewaySession = { sequence: null, sessionId: null, resumeUrl: null, botId: null, botRoleIds: new Map() };
  const gateway = await discoverGateway(token, stop.signal);

  const wake = createSpoolWake();

  async function spool(message: Mention): Promise<void> {
    await spoolMention(config.state, message, wake);
  }

  let lastAck = 0;

  const ingressHook = new URL("/hooks/discord-gateway", config.hook).href;

  const lease = config.ingress === "on"
    ? new IngressLease({ post: body => signedPost(secret, ingressHook, body, AbortSignal.timeout(15_000)), now: Date.now, lastAck: () => lastAck })
    : undefined;

  async function renewLease(): Promise<void> {
    if (lease === undefined) return;

    while (!stop.signal.aborted) {
      const outcome = await lease.renew();

      if (outcome === "failed" || outcome === "fenced") console.warn(JSON.stringify({ event: "lease", outcome }));
      await waitForRelay(LEASE_RENEW_MS, stop.signal);
    }

    await lease.release();
  }

  async function deliver(): Promise<void> {
    await runSpoolLoop({
      state: config.state,
      signal: stop.signal,
      sendIngress: lease === undefined ? undefined : body => lease.send(body),
      postHook: (body, signal) => signedPost(secret, config.hook, body, signal),
      warn: line => { console.warn(line); },
      sleep: waitForRelay,
      wake,
    });
  }

  const gatewayLoop = () => runGatewayLoop({
    token,
    gateway,
    session,
    signal: stop.signal,
    discover: signal => discoverGateway(token, signal),
    mention: spool,
    onAck: () => { lastAck = Date.now(); },
    sleep: waitForRelay,
    warn: line => { console.warn(line); },
    connect: url => {
      const native = new WebSocket(url);

      const socket: GatewaySocket = {
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data) { native.send(data); },
        close(code) { native.close(code); },
      };

      forwardGatewayEvents(native, socket);

      return socket;
    },
  });

  try {
    await Promise.all([deliver(), gatewayLoop(), renewLease()]);
  } finally {
    stop.abort();
  }
}

if (import.meta.main) main().catch(() => {
  console.error("Relay stopped. Check the service configuration.");
  process.exitCode = 1;
});
