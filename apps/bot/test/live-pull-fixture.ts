import type { Stop } from "../src/capabilities/contract.ts";
import { livePullTools } from "../src/live-pull-tools.ts";
import type { BotOperation } from "../src/operation-layer.ts";
import { wclRuntime, type WclRuntime } from "../src/warcraftlogs-reads.ts";
import { boundTools, type BoundTool } from "./bound-tools.ts";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { type JobRecord, JobsStore } from "../src/stores/jobs-store.ts";
import { botRunRequest, type BotRunRequest, type BotRunState, type BotToolResult, type PiBotService } from "@tiger/core/pi-bot";

import { processLivePullJob, runLivePullMinute, runLivePullWatcher, type LiveGroupEvent, type LivePullEnv } from "../src/live-pulls.ts";
import { run, type WithDb } from "./run-effect.ts";
import { type Json, NOW, CODE, ENV_SECRETS, FakeWcl, FIGHTS, QUOTA, fixture, guildReports, reportBody, searchHit } from "./warcraftlogs-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const decodeBotRunRequest = Schema.decodeUnknownSync(botRunRequest, { onExcessProperty: "error" });

export const pinned = async (f: ReturnType<typeof fixture>, fake: FakeWcl, raidId: number, target: number, now = NOW) =>
  boundTools(f.db, await pinnedTools(f, fake, rt => livePullTools(rt, raidId, target), now));

export const withPinned = <A>(f: ReturnType<typeof fixture>, fake: FakeWcl, work: (rt: WclRuntime<BotOperation>) => Effect.Effect<A, Stop, BotOperation>, now = NOW) =>
  run(f.db, Effect.flatMap(wclRuntime(ENV_SECRETS, fake.fetch, now, { pinned: CODE }), work));

const pinnedTools = (f: ReturnType<typeof fixture>, fake: FakeWcl, build: (rt: WclRuntime<BotOperation>) => ReturnType<typeof livePullTools>, now = NOW) =>
  run(f.db, Effect.map(wclRuntime(ENV_SECRETS, fake.fetch, now, { pinned: CODE }), build));

export const call = async (tools: BoundTool[], name: string, args: Readonly<Record<string, Json>> = {}) => {
  const tool = tools.find(item => item.definition.function.name === name);

  if (tool === undefined) throw new Error(`No tool ${name}`);

  return Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(await tool.run(JSON.stringify(args))));
};

const POLL_MS = 100;

const fastPollClock = (clock: Clock.Clock): Clock.Clock => Object.create(clock, { sleep: { value: (duration: Duration.Duration) => Duration.toMillis(duration) === POLL_MS ? Effect.yieldNow : clock.sleep(duration) } });

const withFastPoll = <A, E, R>(program: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => Clock.clockWith(clock => Effect.provideService(program, Clock.Clock, fastPollClock(clock)));

export const GUILD_ID = "800000000000000001";

export const OFFICERS = "700000000000000001";

export const FORUM = "700000000000000002";

export const BOT = "700000000000000099";

export const LIVE_NOW = "2026-12-14T02:44:00.000Z";

export const minutes = (iso: string, delta: number): string => new Date(Date.parse(iso) + delta * 60_000).toISOString();

const entryTable = (rows: Json[]) => ({ data: { entries: rows } });

export function liveWcl(options: { readonly fights?: Json[]; readonly reports?: Json[] } = {}): FakeWcl {
  const wcl = new FakeWcl().standard();

  return wcl
    .on("ReportFights", variables => ({ reportData: { report: variables["code"] === CODE ? reportBody(CODE, { fights: options.fights ?? FIGHTS, clock: wcl.clock }) : null }, rateLimitData: QUOTA }))
    .on("GuildReports", () => guildReports(options.reports ?? [searchHit(CODE, { clock: wcl.clock })]))
    .on("ReportActors", () => ({ reportData: { report: { masterData: { actors: [{ id: 11, name: "Nix", type: "Player" }, { id: 12, name: "Garrick", type: "Player" }, { id: 13, name: "Hesper", type: "Player" }, { id: 40, name: "Rage Winterchill", type: "NPC" }] } } }, rateLimitData: QUOTA }))
    .on("FightAbilityTable", () => ({ reportData: { report: { table: entryTable([{ name: "Fire Nova", guid: 101, total: 450_000, hitCount: 30 }, { name: "Melee", guid: 102, total: 200_000, hitCount: 90 }, { name: "Empty", guid: 103, total: 0 }]) } }, rateLimitData: QUOTA }))
    .on("FightEvents", variables => {
      const base = Number(variables["from"]);
      const first = base === Number(FIGHTS[1]?.startTime);

      return { reportData: { report: { events: first
        ? { data: [{ timestamp: base + 5_000, type: "damage", abilityGameID: 102, amount: 20_000 }, { timestamp: base + 15_000, type: "damage", abilityGameID: 101, amount: 300_000 }, { timestamp: base + 16_000, type: "damage", abilityGameID: 102, amount: 50_000 }], nextPageTimestamp: base + 100_000 }
        : { data: [{ timestamp: base + 1_000, type: "damage", abilityGameID: 101, amount: 100_000 }, { timestamp: base + 2_000, type: "heal", abilityGameID: 9, amount: 999_999 }], nextPageTimestamp: null } } }, rateLimitData: QUOTA };
    });
}

export class FakeEvents {
  public readonly events = new Map<string, LiveGroupEvent>();
  public reads = 0;
  public readonly namespace = { getByName: (id: string) => ({ read: async () => this.read(id) }) };

  private read(id: string): LiveGroupEvent | null {
    this.reads += 1;

    return this.events.get(id) ?? null;
  }
}

export function addEvent(f: ReturnType<typeof fixture>, events: FakeEvents, id: string, input: { readonly startsAt: string; readonly endsAt: string; readonly title?: string; readonly kind?: LiveGroupEvent["kind"]; readonly unofficial?: boolean; readonly status?: LiveGroupEvent["status"] }): void {
  const status = input.status ?? "published";

  f.database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at, ends_at, publish_at, indexed_version) VALUES (?, '300000000000000001', ?, ?, '2026-12-01T00:00:00Z', ?, NULL, 1)").run(id, input.startsAt, status, input.endsAt);
  events.events.set(id, { kind: input.kind ?? "raid", unofficial: input.unofficial ?? true, status, title: input.title ?? "Friday Karazhan run" });
}

export interface Queue {
  readonly sent: string[];
  send(message: { readonly id: string }): Promise<void>;
}

export function queue(): Queue {
  const sent: string[] = [];

  return { sent, send: async message => { sent.push(message.id); } };
}

export interface PiScript {
  readonly calls: readonly { readonly name: string; readonly arguments?: string }[];
  readonly answer: string | null | Error;
}

export class FakePi implements PiBotService {
  public readonly requests: BotRunRequest[] = [];
  public readonly results = new Map<string, BotToolResult>();
  public script: PiScript;
  public refuse = false;
  private readonly started = new Set<string>();

  public constructor(script: PiScript) {
    this.script = script;
  }

  public async startBot(input: BotRunRequest) {
    this.requests.push(decodeBotRunRequest(input));

    return { status: this.refuse ? "invalid-request" : "accepted" } as const;
  }

  public async pollBot(input: { readonly requestId: string }): Promise<BotRunState> {
    const calls = this.script.calls.map((call, index) => ({ callId: `${input.requestId}-${index}`, name: call.name, arguments: call.arguments ?? "{}", index }));
    const open = calls.filter(call => !this.results.has(call.callId));

    if (!this.started.has(input.requestId) && open.length > 0) {
      this.started.add(input.requestId);

      return { status: "running", calls: open };
    }

    if (open.length > 0) return { status: "running", calls: [] };

    if (this.script.answer instanceof Error) throw this.script.answer;

    return this.script.answer === null ? { status: "unanswered" } : { status: "done", text: this.script.answer };
  }

  public async completeBotTool(input: BotToolResult) {
    this.results.set(input.callId, input);

    return { status: "accepted" } as const;
  }

  public async abortBot() {
    return true;
  }
}

const payloadSchema = Schema.Struct({ content: Schema.optional(Schema.String), allowed_mentions: Schema.optional(Schema.Unknown), flags: Schema.optional(Schema.Finite) });

interface Posted {
  readonly channel: string;
  readonly payload: typeof payloadSchema.Type;
}

export interface FakeTag {
  readonly id: string;
  readonly name: string;
  readonly moderated?: boolean;
}

export interface FakeThread {
  id: string;
  name: string;
  parent_id: string;
  owner_id: string;
}

export class FakeDiscord {
  public readonly threads: FakeThread[] = [];
  public readonly posts: Posted[] = [];
  public readonly calls: string[] = [];
  public readonly starters = new Map<string, { readonly content: string; readonly flags: number | undefined; readonly allowed_mentions: unknown; readonly applied_tags: readonly string[] }>();
  public failPosts = 0;
  public loseCreates = 0;
  public forumType = 15;
  public forumGuild = GUILD_ID;
  public tags: FakeTag[] = [];
  public readonly dead = new Set<string>();
  public readonly reactions = new Map<string, { emoji: string; count: number }[]>();
  private readonly messages = new Map<string, { id: string; content: string }[]>();
  private next = 900_000_000_000_000_000n;

  public parentOf(channel: string): string | undefined {
    return this.threads.find(thread => thread.id === channel)?.parent_id;
  }

  public readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v10", "");
    this.calls.push(`${init?.method ?? "GET"} ${path}`);

    const reading = (init?.method ?? "GET") === "GET";

    if (path === "/users/@me") return Response.json({ id: BOT });

    if (path === `/guilds/${GUILD_ID}/threads/active`) return Response.json({ threads: this.threads.filter(thread => !this.dead.has(thread.id)) });

    if (path === `/channels/${FORUM}` && reading) return Response.json({ id: FORUM, guild_id: this.forumGuild, type: this.forumType, available_tags: this.tags });

    if (path === `/channels/${OFFICERS}` && reading) return Response.json({ id: OFFICERS, guild_id: GUILD_ID, type: 0 });
    const thread = /^\/channels\/(\d+)\/threads$/u.exec(path);

    if (thread?.[1] !== undefined && init?.method === "POST") {
      if (thread[1] !== FORUM) throw new Error(`A post was opened outside the forum: ${thread[1]}`);

      const body = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, auto_archive_duration: Schema.Finite, applied_tags: Schema.optional(Schema.Array(Schema.String)), message: payloadSchema }))(JSON.parse(String(init.body)));
      const created = { id: String(this.next++), name: body.name, parent_id: thread[1], owner_id: BOT };
      this.threads.push(created);
      this.starters.set(created.id, { content: body.message.content ?? "", flags: body.message.flags, allowed_mentions: body.message.allowed_mentions, applied_tags: body.applied_tags ?? [] });
      this.messages.set(created.id, [{ id: String(this.next++), content: body.message.content ?? "" }]);

      if (this.loseCreates > 0) {
        this.loseCreates -= 1;

        return Response.json({ message: "down" }, { status: 500 });
      }

      return Response.json({ id: created.id, message: { id: this.messages.get(created.id)?.[0]?.id } });
    }

    const known = /^\/channels\/(\d+)$/u.exec(path);

    if (known?.[1] !== undefined && reading) {
      const found = this.threads.find(item => item.id === known[1]);

      return found === undefined || this.dead.has(found.id) ? Response.json({ message: "Unknown Channel", code: 10_003 }, { status: 404 }) : Response.json({ ...found, guild_id: GUILD_ID, type: 11 });
    }

    const messages = /^\/channels\/(\d+)\/messages$/u.exec(path);

    if (messages?.[1] === undefined) throw new Error(`Unexpected Discord call ${path}`);

    if (this.dead.has(messages[1])) return Response.json({ message: "Unknown Channel", code: 10_003 }, { status: 404 });
    const list = this.messages.get(messages[1]) ?? [];

    if (init?.method !== "POST") {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "25") || 25));
      const after = url.searchParams.get("after");

      const page = after !== null && /^\d+$/u.test(after)
        ? list.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit).reverse()
        : [...list].reverse().slice(0, limit);

      return Response.json(page.map(message => ({ ...message, reactions: (this.reactions.get(message.id) ?? []).map(item => ({ count: item.count, emoji: { name: item.emoji } })) })));
    }

    if (this.failPosts > 0) {
      this.failPosts -= 1;

      return Response.json({ message: "down" }, { status: 403 });
    }

    const payload = Schema.decodeUnknownSync(payloadSchema)(JSON.parse(String(init.body)));
    const message = { id: String(this.next++), content: payload.content ?? "", author: { id: "100000000000000001" } };
    this.messages.set(messages[1], [...list, message]);
    this.posts.push({ channel: messages[1], payload });

    return Response.json({ id: message.id });
  };
}

export const visible = (content: string | undefined): string => (content ?? "").replace(/ \u2060[\u200B\u200C]+$/u, "");

export interface Stack {
  readonly f: ReturnType<typeof fixture>;
  readonly wcl: FakeWcl;
  readonly discord: FakeDiscord;
  readonly pi: FakePi;
  readonly jobs: Queue;
  readonly env: WithDb<LivePullEnv>;
  readonly transport: typeof fetch;
  drain(now?: string): Promise<number>;
  tick(now: string): Promise<number>;
  minute(now: string): Promise<number>;
  night(): Promise<void>;
}

export const DEFAULT_SCRIPT: PiScript = { calls: [{ name: "pull_card" }, { name: "intake_timeline" }], answer: "Closer than the last try, but the raid fell at 1:40.\n**What happened:** Garrick died at 0:40 to Fire Nova." };

export const NIGHT_TICKS = ["2026-12-14T02:10:00.000Z", "2026-12-14T02:15:00.000Z", "2026-12-14T02:26:00.000Z", "2026-12-14T02:42:00.000Z"] as const;

export function stack(options: { readonly script?: PiScript; readonly wcl?: FakeWcl; readonly noPi?: boolean; readonly events?: FakeEvents } = {}): Stack {
  const f = fixture();
  const wcl = options.wcl ?? liveWcl();
  const discord = new FakeDiscord();
  const pi = new FakePi(options.script ?? DEFAULT_SCRIPT);
  const jobs = queue();

  const transport: typeof fetch = async (input, init) => String(input).startsWith("https://discord.com/api/v10") ? discord.fetch(input, init) : wcl.fetch(input, init);

  const env: WithDb<LivePullEnv> = { DB: f.db, ...ENV_SECRETS, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_BOT_TOKEN: "bot-token-fixture", DISCORD_GUILD_ID: GUILD_ID, DISCORD_LIVE_PULLS_FORUM_ID: FORUM, JOBS: jobs, PI_AGENT: options.noPi === true ? undefined : pi, EVENT_OBJECT: options.events?.namespace };

  async function drain(now: string = LIVE_NOW): Promise<number> {
    let delivered = 0;

    for (let index = 0; index < jobs.sent.length; index += 1) {
      const id = jobs.sent[index];
      const job: JobRecord | null = id === undefined ? null : await run(f.db, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id })));

      if (job === null) continue;
      delivered += 1;
      await run(f.db, withFastPoll(processLivePullJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now)));
    }

    jobs.sent.length = 0;

    return delivered;
  }

  async function tick(now: string): Promise<number> {
    await maintain(self, now);

    return drain(now);
  }

  async function minute(now: string): Promise<number> {
    await pulse(self, now);

    return drain(now);
  }

  async function night(): Promise<void> {
    for (const now of NIGHT_TICKS) await tick(now);
  }

  const self: Stack = { f, wcl, discord, pi, jobs, env, transport, drain, tick, minute, night };

  return self;
}

export async function maintain(s: Pick<Stack, "env" | "wcl" | "transport">, now: string, env: WithDb<LivePullEnv> = s.env): Promise<void> {
  s.wcl.clock = Date.parse(now);
  await run(env.DB, runLivePullWatcher(env, now, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
}

export async function pulse(s: Pick<Stack, "env" | "wcl" | "transport">, now: string, env: WithDb<LivePullEnv> = s.env): Promise<void> {
  s.wcl.clock = Date.parse(now);
  await run(env.DB, runLivePullMinute(env, now, s.transport));
}

