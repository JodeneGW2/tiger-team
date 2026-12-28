import { DatabaseSync } from "node:sqlite";
import { signRequestHook } from "@tiger/core/request-hooks";
import type { GatewaySocket } from "@tiger/core/discord-gateway";
import { DiscordStandby, type StandbyEnv, type StandbyStorage } from "../src/discord-standby.ts";

export const T0 = Date.parse("2026-10-29T12:00:00.000Z");

export const BOT = "100000000000000001";

export const GUILD = "200000000000000001";

export const CHANNEL = "300000000000000001";

export const SECRET = "synthetic-standby-hook-secret";

export function memoryStorage(database = new DatabaseSync(":memory:")) {
  let alarm: number | null = null;

  const storage: StandbyStorage = {
    sql: {
      exec: (query, ...bindings) => ({
        toArray: () => database.prepare(query).all(...bindings),
      }),
    },
    getAlarm: async () => alarm,
    setAlarm: async time => { alarm = Number(time); },
    deleteAlarm: async () => { alarm = null; },
  };

  return { database, storage, alarm: () => alarm };
}

export class TestSocket implements GatewaySocket {
  onmessage: GatewaySocket["onmessage"] = null;
  onclose: GatewaySocket["onclose"] = null;
  onerror: GatewaySocket["onerror"] = null;
  sent: { op: number; d: { intents?: number; seq?: number; session_id?: string; properties?: { browser: string } } | number | null }[] = [];
  closedWith: number | undefined;

  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(code?: number): void { this.closedWith = code; this.onclose?.({ code: code ?? 1005 }); }
  receive(packet: { readonly op: number; readonly t?: string; readonly s?: number; readonly d?: unknown }): void { this.onmessage?.({ data: JSON.stringify(packet) }); }
  hello(): void { this.receive({ op: 10, d: { heartbeat_interval: 600_000 } }); }

  ready(sessionId = "cloud-session", sequence = 1): void {
    this.receive({ op: 0, t: "READY", s: sequence, d: { session_id: sessionId, resume_gateway_url: "wss://gateway-us-east1-b.discord.gg", user: { id: BOT } } });
  }

  mention(id: string, sequence: number, guild = GUILD): void {
    this.receive({ op: 0, t: "MESSAGE_CREATE", s: sequence, d: { id, guild_id: guild, channel_id: CHANNEL, author: { id: "400000000000000001", username: "Builder" }, content: `<@${BOT}> hello`, mentions: [{ id: BOT }] } });
  }
}

export const settle = (milliseconds = 5): Promise<void> => new Promise(resolve => setTimeout(resolve, milliseconds));

const running: DiscordStandby[] = [];

export async function stopAll(): Promise<void> {
  await Promise.all(running.splice(0).map(standby => standby.handle({ type: "stop" })));
}

export function standbyFixture(options: { readonly storage?: ReturnType<typeof memoryStorage>; readonly flag?: string; readonly remaining?: number; readonly now?: number } = {}) {
  const memory = options.storage ?? memoryStorage();
  const clock = { now: options.now ?? T0 };
  const sockets: TestSocket[] = [];
  const urls: string[] = [];
  const received: { id: string; status: number }[] = [];
  const outcomes: number[] = [];
  const background: Promise<void>[] = [];
  const published = new Map<string, { value: string; updatedAt: string }>();
  let gate: Promise<void> | undefined;
  let discoveries = 0;
  let discoveryFailure: Error | number | undefined;
  let remaining = options.remaining ?? 900;

  const DB = { prepare: () => ({ bind: (key: string, value: string, updatedAt: string) => ({ run: async () => { published.set(key, { value, updatedAt }); } }) }) };

  // SAFETY: the standby reads only these fields, and the test receiver replaces the mention handler that reads the rest.
  const core = { DISCORD_STANDBY: options.flag ?? "on", DISCORD_MENTION_HOOK_SECRET: SECRET, DISCORD_BOT_TOKEN: "synthetic-bot-token", DISCORD_APPLICATION_ID: BOT, DISCORD_GUILD_ID: GUILD } as StandbyEnv;
  const env = Object.assign(core, { DB });

  const transport: typeof fetch = async function (this: void, input) {
    if (this !== undefined) throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");

    if (!String(input).endsWith("/gateway/bot")) throw new Error("The standby may only read the Gateway URL.");
    discoveries += 1;

    if (discoveryFailure instanceof Error) throw discoveryFailure;

    if (discoveryFailure !== undefined) return new Response("{}", { status: discoveryFailure });

    return Response.json({ url: "wss://gateway.discord.gg", shards: 1, session_start_limit: { total: 1000, remaining, reset_after: 3_600_000, max_concurrency: 1 } });
  };

  const standby = new DiscordStandby({ env, storage: memory.storage, transport, clock: () => clock.now,
    connect: url => {
      urls.push(url);
      const socket = new TestSocket();
      sockets.push(socket);

      return socket;
    },
    background: work => { background.push(work); },
    receive: async request => {
      const body = JSON.parse(await request.text());
      const status = outcomes.shift() ?? 200;
      received.push({ id: body.id, status });
      await gate;

      return new Response(null, { status });
    },
  });

  running.push(standby);

  return { ...memory, standby, clock, sockets, urls, received, outcomes, env, transport, background,
    published,
    hold: () => {
      let release: () => void = () => undefined;
      gate = new Promise<void>(resolve => { release = resolve; });

      return () => {
        gate = undefined;
        release();
      };
    },
    failDiscovery: (failure: Error | number | undefined) => { discoveryFailure = failure; },
    discoveries: () => discoveries, setRemaining: (value: number) => { remaining = value; },
    async drain(): Promise<void> {
      await settle();

      while (background.length > 0) await background.shift();
      await settle();
    },
    count: (status: string) => Number(memory.database.prepare("SELECT COUNT(*) AS n FROM standby_events WHERE status = ?").get(status)?.n),
    row: (id: string) => memory.database.prepare("SELECT * FROM standby_events WHERE message_id = ?").get(id),
    meta: (key: string) => {
      const row = memory.database.prepare("SELECT value FROM standby_meta WHERE key = ?").get(key);

      return row === undefined ? undefined : JSON.parse(String(row.value));
    },
  };
}

export type StandbyFixture = ReturnType<typeof standbyFixture>;

export function localMention(id: string, user = "400000000000000001") {
  return { id, guild_id: GUILD, channel_id: CHANNEL, author: { id: user, username: "Builder" }, content: `<@${BOT}> hello`, mentions: [{ id: BOT }] };
}

export async function signedGateway(path: string, body: string, secret = SECRET, timestamp = String(Math.floor(T0 / 1_000))): Promise<Request> {
  return new Request(`https://tigerteam.gg${path}`, { method: "POST", body, headers: { "X-Hook-Timestamp": timestamp, "X-Hook-Signature": await signRequestHook(secret, timestamp, body) } });
}
