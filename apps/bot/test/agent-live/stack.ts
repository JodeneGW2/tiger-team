import { BOT_ENV_DEFAULTS } from "../bot-env-defaults.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { looseObject } from "@tiger/core/schema";
import { botRunState, imageLookResult } from "@tiger/core/pi-bot";
import type { BotRunRequest, BotRunState, PiBotService } from "@tiger/core/pi-bot";
import { signRequestHook } from "@tiger/core/request-hooks";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../../prod-vars.ts";
import { BOT_ID, GUILD_ID, MEMBERS, fixtureId, raidSchedule } from "../../corpus/world.ts";
import { prepareDiscordMention } from "../../src/bot-requests.ts";
import { prepareAgentTool } from "../../src/agent-tools-api.ts";
import { HINT_MODELS } from "../../src/agent-hints.ts";
import { ROUTE_JUDGE } from "../../src/agent-route.ts";
import { consumeJobs, type Env } from "../../src/index.ts";
import { foreverSearch } from "../../src/game-lookup.ts";
import { GuildSim } from "./guild-sim.ts";
import { raidLogFake } from "./raid-log-world.ts";
import { CODE, ENV_SECRETS, type FakeWcl } from "../warcraftlogs-fixture.ts";
import { liveAiModels, requestModel, selectModel, type ModelChoice } from "./search-check.ts";
import { fakeGifProvider, FAKE_GIPHY_KEY, FAKE_KLIPY_KEY } from "../fake-discord/gif.ts";
import { MemoryAuctionBucket } from "../auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runPrepared } from "../run-effect.ts";

const decodeBotRunState = Schema.decodeUnknownSync(botRunState, { onExcessProperty: "error" });

const decodeImageLookResult = Schema.decodeUnknownSync(imageLookResult, { onExcessProperty: "error" });

const AGENT_DIR = fileURLToPath(new URL("../../../agent/", import.meta.url));

const HOOK_SECRET = "live-test-mention-hook-secret";

const LIVE_AI = process.env["LIVE_AI_URL"];

const HINT_MODEL_NAMES: ReadonlySet<string> = new Set(Object.values(HINT_MODELS));

export interface ModelStats {
  calls: number;
  errors: number;
  last: string;
  models: string[];
}

export class Gateway {
  readonly stats = new Map<string, ModelStats>();
  total = 0;

  private readonly modelUrl: string;

  constructor(modelUrl: string) {
    this.modelUrl = modelUrl;
  }

  readonly handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const text = await request.text();
    const id = /messageId\\+":\\+"(\d{17,20})/u.exec(text)?.[1] ?? /"messageId\\+":\\+"(\d{17,20})/u.exec(text)?.[1] ?? "unknown";
    const stat = this.stats.get(id) ?? { calls: 0, errors: 0, last: "", models: [] };
    const model = requestModel(text);
    this.stats.set(id, stat);
    stat.calls += 1;

    if (model !== null && !stat.models.includes(model)) stat.models.push(model);
    stat.last = text;
    this.total += 1;

    try {
      const response = await fetch(`${this.modelUrl}${url.pathname}${url.search}`, { method: request.method, headers: { "accept-encoding": "identity", "content-type": "application/json", accept: request.headers.get("accept") ?? "*/*" }, body: text });

      if (!response.ok) stat.errors += 1;

      return response;
    } catch (error) {
      stat.errors += 1;
      throw error;
    }
  };
}

type Json = Schema.Json;

export const RUN_TOKEN_SECRET = "live-test-run-token-secret";

type ToolHandler = (request: Request) => Promise<Response>;

export class ToolServer {
  private readonly handlers = new Map<number, ToolHandler>();
  private server: Server | undefined;
  port = 0;

  register(index: number, handler: ToolHandler): string {
    this.handlers.set(index, handler);

    return `http://127.0.0.1:${this.port}/${index}/agent-tools`;
  }

  unregister(index: number): void {
    this.handlers.delete(index);
  }

  async start(): Promise<void> {
    this.server = createServer((incoming, outgoing) => {
      const chunks: Buffer[] = [];
      incoming.on("data", chunk => chunks.push(chunk));

      incoming.on("end", () => {
        void (async () => {
          const match = /^\/(\d+)(\/agent-tools\/.*)$/u.exec(incoming.url ?? "");
          const handler = match === null ? undefined : this.handlers.get(Number(match[1]));

          if (match === null || handler === undefined) { outgoing.statusCode = 404; outgoing.end("no stack");

 return; }

          const headers = new Headers();

          for (let at = 0; at + 1 < incoming.rawHeaders.length; at += 2) headers.append(incoming.rawHeaders[at] ?? "", incoming.rawHeaders[at + 1] ?? "");
          const response = await handler(new Request(`https://tools.test${match[2]}`, { method: incoming.method ?? "POST", headers, body: Buffer.concat(chunks) }));
          outgoing.statusCode = response.status;
          outgoing.setHeader("content-type", "application/json");
          outgoing.end(await response.text());
        })().catch(() => { outgoing.statusCode = 500; outgoing.end("error"); });
      });
    });

    const server = this.server;
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    this.port = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Finite }))(server.address()).port;
  }

  async stop(): Promise<void> {
    await new Promise<void>(resolve => { this.server?.close(() => resolve()); this.server?.closeAllConnections(); });
  }
}

export interface AgentLike {
  readonly choice?: ModelChoice;
  readonly service: PiBotService;
  readonly gateway: { readonly stats: Map<string, ModelStats> };
  readonly toolServer?: ToolServer;
}

export class AgentRuntime implements AgentLike {
  readonly choice: ModelChoice;
  readonly modelId: string;
  private runtime: Miniflare | undefined;
  readonly gateway: Gateway;
  readonly toolServer = new ToolServer();
  service!: PiBotService;
  private directory = "";

  constructor(modelUrl: string, model?: string) {
    this.gateway = new Gateway(modelUrl);
    const selected = selectModel(model);
    this.choice = selected.choice;
    this.modelId = selected.modelId;
  }

  async start(): Promise<void> {
    await this.toolServer.start();
    const wasm = readdirSync(join(AGENT_DIR, "dist")).filter(name => /^[0-9a-f]{40}-quickjs\.wasm$/u.test(name));
    this.directory = join("/tmp", `tt-live-agent-${process.pid}-${this.choice}`);

    const options = convertV4MiniflareOptions({
      resourcePersistencePath: this.directory,
      workers: [{
        name: "agent",
        modules: [{ type: "ESModule" as const, path: join(AGENT_DIR, "dist/worker.js") }, ...wasm.map(name => ({ type: "CompiledWasm" as const, path: join(AGENT_DIR, "dist", name) }))],
        compatibilityDate: "2026-10-16",
        compatibilityFlags: ["nodejs_compat", "nodejs_compat_do_not_populate_process_env"],
        bindings: { MODEL_ID: this.modelId },
        durableObjects: { CONVERSATIONS: { className: "TigerConversation", useSQLite: true }, BOT_RUNS: { className: "BotRun", useSQLite: true } },
        serviceBindings: { MODEL_GATEWAY: this.gateway.handler },
        outboundService: async request => {
          const url = new URL(request.url);

          if (url.hostname === "127.0.0.1" && url.port === String(this.toolServer.port)) return fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers.entries()), body: await request.text() });

          throw new Error("Public model access is closed.");
        },
      }, {
        name: "caller", modules: true, compatibilityDate: "2026-10-16", serviceBindings: { AGENT: "agent" },
        script: `export default { async fetch(request, env) {
          const input = await request.json();
          const path = new URL(request.url).pathname;
          if (path === "/start") return Response.json(await env.AGENT.startBot(input));
          if (path === "/complete") return Response.json(await env.AGENT.completeBotTool(input));
          if (path === "/abort") return Response.json(await env.AGENT.abortBot(input));
          if (path === "/image") return Response.json(await env.AGENT.describeImage(input));
          return Response.json(await env.AGENT.pollBot(input));
        } };`,
      }],
    });

    this.runtime = new Miniflare(options);
    const caller = await this.runtime.getWorker("caller");
    const call = async <T>(path: string, value: T) => (await caller.fetch(`https://test/${path}`, { method: "POST", body: JSON.stringify(value) })).json();

    this.service = {
      startBot: async input => Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literals(["accepted", "conflict", "invalid-request"]) }))(await call("start", input)),
      pollBot: async (input): Promise<BotRunState> => decodeBotRunState(await call("poll", input)),
      completeBotTool: async input => Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literals(["accepted", "conflict", "invalid-request"]) }))(await call("complete", input)),
      abortBot: async input => Schema.decodeUnknownSync(Schema.Boolean)(await call("abort", input)),
      describeImage: async input => decodeImageLookResult(await call("image", input)),
    };
  }

  async stop(): Promise<void> {
    await this.runtime?.dispose();
    await this.toolServer.stop();
  }
}

const wikiPages = Schema.Struct({ query: Schema.optional(Schema.Struct({ pages: Schema.Record(Schema.String, Schema.Struct({ title: Schema.String, index: Schema.optional(Schema.Finite), extract: Schema.optional(Schema.String) })) })) });

async function wikiSearch(words: string): Promise<{ title: string; url: string; description: string }[]> {
  try {
    const response = await fetch(`https://warcraft.wiki.gg/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(words)}&gsrlimit=3&prop=extracts&explaintext=1&exchars=1400&format=json`, { signal: AbortSignal.timeout(8_000) });
    const parsed = Schema.decodeUnknownOption(wikiPages)(await response.json());

    return Object.values(Option.isSome(parsed) ? parsed.value.query?.pages ?? {} : {}).sort((a, b) => (a.index ?? 9) - (b.index ?? 9)).flatMap(page => (page.extract ?? "") === "" ? [] : [{ title: page.title, url: `https://warcraft.wiki.gg/wiki/${encodeURIComponent(page.title.replaceAll(" ", "_"))}`, description: page.extract ?? "" }]);
  } catch {
    return [];
  }
}

async function wikiSearchShorter(words: string): Promise<{ title: string; url: string; description: string }[]> {
  const list = words.split(" ");

  for (const count of [list.length, 4, 2]) {
    const found = await wikiSearch(list.slice(0, count).join(" "));

    if (found.length > 0) return found;
  }

  return [];
}

const exaReply = Schema.Struct({ result: Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })), isError: Schema.optional(Schema.Boolean) }) });

type ExaItem = { title: string; url: string; description: string };

const exaItems = Schema.Array(Schema.Struct({ title: Schema.String, url: Schema.String, description: Schema.String }));

const EXA_FILE = join(tmpdir(), "tt-live-exa-cache.json");

const exaFile: Record<string, ExaItem[]> = Object.fromEntries(Object.entries(existsSync(EXA_FILE) ? Option.getOrElse(Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.mutable(exaItems)))(JSON.parse(readFileSync(EXA_FILE, "utf8"))), () => ({})) : {}));

const exaCache = new Map<string, Promise<ExaItem[] | null>>(Object.entries(exaFile).map(([query, items]) => [query, Promise.resolve(items)]));

export const exaStats = { searches: 0, cached: 0, fallbacks: 0 };

let exaGate: Promise<unknown> = Promise.resolve();

let exaBlockedUntil = 0;

function exaTurn<T>(job: () => Promise<T>): Promise<T> {
  const turn = exaGate.then(job, job);
  exaGate = turn.then(() => new Promise(resolve => setTimeout(resolve, 1_000)), () => new Promise(resolve => setTimeout(resolve, 1_000)));

  return turn;
}

function exaSearch(words: string): Promise<ExaItem[] | null> {
  const known = exaCache.get(words);

  if (known !== undefined) {
    exaStats.cached += 1;

    return known;
  }

  const search = (async () => {
    for (const delay of [0, 3_000, 8_000]) {
      if (Date.now() < exaBlockedUntil) return null;
      await new Promise(resolve => setTimeout(resolve, delay));

      try {
        const response = await exaTurn(() => fetch("https://mcp.exa.ai/mcp", {
          method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, signal: AbortSignal.timeout(25_000),
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "web_search_exa", arguments: { query: words, objective: `Find public pages that answer: ${words}`, numResults: 5 } } }),
        }));

        if (response.status === 429) {
          exaBlockedUntil = Date.now() + 300_000;

          return null;
        }

        if (!response.ok) continue;
        const line = (await response.text()).split("\n").find(entry => entry.startsWith("data: "));
        const parsed = Schema.decodeUnknownOption(exaReply)(line === undefined ? null : JSON.parse(line.slice(6)));

        if (Option.isNone(parsed) || parsed.value.result.isError === true) continue;
        const text = parsed.value.result.content.map(entry => entry.text).join("\n");

        const items = text.split(/\n---\n\n/u).flatMap(block => {
          const title = /^Title: (.*)$/mu.exec(block)?.[1];
          const url = /^URL: (.*)$/mu.exec(block)?.[1];
          const body = block.split("Highlights:\n")[1];

          return title === undefined || url === undefined || body === undefined ? [] : [{ title, url, description: body.trim().slice(0, 1_200) }];
        });

        if (items.length > 0) {
          exaFile[words] = items;
          writeFileSync(EXA_FILE, JSON.stringify(exaFile));
        }

        return items;
      } catch {}
    }

    return null;
  })();

  exaCache.set(words, search);
  exaStats.searches += 1;
  void search.then(items => {
    if (items === null) exaCache.delete(words);
  });

  return search;
}

const KNOWLEDGE = [
  { title: "Raid schedule", url: "https://tigerteam.gg/schedule", text: "Tiger Team raids on Wednesday and Sunday from 8 to 10 pm Central Time (America/Chicago). Be online and buffed by 7:50 pm. Raids start in December 2026 with Barrow Deeps (10), Hyjal Summit (20) and Onyxia's Lair (40)." },
  { title: "Loot rules", url: "https://tigerteam.gg/loot", text: "Loot is decided by the loot council. Main spec first. Officers do not vote on their own items. Tell the council if you pass." },
  { title: "Apply", url: "https://tigerteam.gg/apply", text: "Apply at tigerteam.gg/apply. Officers review applications within a few days. New members start as Trial." },
  { title: "Commands", url: "https://tigerteam.gg/commands", text: "Use /me character set to add a character and /raid signup to sign up for a raid." },
];

export interface Reply {
  readonly text: string;
  readonly messageId: string;
  readonly finalPosts: number;
  readonly timings: { readonly typingMs: number | null; readonly firstPostMs: number | null; readonly finalMs: number };
  readonly modelCalls: number;
  readonly modelErrors: number;
  readonly models: readonly string[];
  readonly transcript: string;
}

export class Stack {
  readonly sim: GuildSim;
  readonly env: Env;
  readonly database: ReturnType<typeof openMigratedDatabase>["database"];
  readonly queue: string[] = [];
  readonly searches: { query: string; provider?: string | undefined; limit?: number | undefined }[] = [];
  readonly queryAnswers = new Map<string, string>();
  readonly agent: AgentLike;
  readonly pi: PiBotService;
  beforeTool: ((tool: string) => void) | null = null;
  dropWhen: ((method: string, path: string) => boolean) | null = null;
  failWhen: ((method: string, path: string) => boolean) | null = null;
  now = new Date().toISOString();
  private advanced = false;

  private readonly index: number;
  private readonly toolUrl: string;

  constructor(agent: AgentLike, index: number) {
    this.agent = agent;
    this.index = index;
    this.toolUrl = agent.toolServer?.register(index, request => this.serveTool(request)) ?? "https://tools.test/agent-tools";
    this.pi = agent.toolServer === undefined ? this.scripted(agent.service) : { ...agent.service };
    this.sim = new GuildSim(BigInt(index + 1));
    const { database, d1 } = openMigratedDatabase();
    this.database = database;
    const providers = fakeGifProvider();
    const sim = this.sim;
    const level = { answers: { level: { type: "score", score: 0, confidence: 1, probabilities: { 0: 1, 1: 0 } } } };

    const browser: NonNullable<Env["BROWSER"]> = {
      async quickAction(_action, request) {
        if ("html" in request) return new Response(null, { status: 503 });

        const page = sim.pages.get(request.url);

        return page === undefined ? new Response("no", { status: 500 }) : Response.json({ success: true, result: page, meta: { title: "A page", finalUrl: request.url } });
      },
    };

    const rank = (key: string) => fixtureId(`role.${key}`);

    const env: Env = {
      ...BOT_ENV_DEFAULTS,
      AH_FILES: new MemoryAuctionBucket(),
      ...PROD_VARS,
      DB: d1, DISCORD_BOT_TOKEN: "synthetic-token", DISCORD_PUBLIC_KEY: "test", DISCORD_CLIENT_SECRET: "test", DISCORD_APPLICATION_ID: BOT_ID, DISCORD_GUILD_ID: GUILD_ID,
      FORM_SECRET: "synthetic-form-secret", PUBLIC_SITE_ORIGIN: "https://live.test", DISCORD_MENTION_HOOK_SECRET: HOOK_SECRET,
      DISCORD_GM_ROLE_ID: rank("gm"),
      DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: rank("officer"), raider: rank("raider"), trial: rank("trial"), reserve: rank("reserve"), member: rank("member"), founding: rank("founding") }),
      DISCORD_DUTY_ROLE_IDS: JSON.stringify({ raid_lead: rank("raid-lead"), tank_lead: rank("tank-lead"), healing_lead: rank("healing-lead") }),
      DISCORD_CLASS_ROLE_IDS: "{}", DISCORD_RAID_ROLE_IDS: "{}",
      DISCORD_BOT_LOG_CHANNEL_ID: fixtureId("channel.bot-log"), DISCORD_OFFICERS_CHANNEL_ID: fixtureId("channel.officers-chat"),
      ...ENV_SECRETS,
      ASSETS: { async fetch(request: Request) { return new URL(request.url).pathname === "/kb.json" ? Response.json(KNOWLEDGE) : new Response(null, { status: 404 }); } },
      FILES: { async get() { return null; } },
      JOBS: { send: async (message: { id: string }) => { this.queue.push(message.id); } },
      JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
      BROWSER: browser,
      GIPHY_API_KEY: FAKE_GIPHY_KEY, KLIPY_API_KEY: FAKE_KLIPY_KEY,
      BOT_AGENT_THINKING: process.env["BOT_AGENT_THINKING"],
      BOT_AGENT_HINTS: process.env["BOT_AGENT_HINTS"],
      AGENT_RUN_TOKEN_SECRET: RUN_TOKEN_SECRET, AGENT_TOOL_URL: this.toolUrl,
      PI_AGENT: this.pi,
      AI: {
        websearch: async (request: { query: string; provider?: string; limit?: number }) => {
          this.searches.push({ query: request.query, provider: request.provider, limit: request.limit });
          const hit = [...this.queryAnswers].find(([needle]) => request.query.toLowerCase().includes(needle.toLowerCase()));

          if (hit !== undefined) return Response.json({ items: [{ title: "Result", url: "https://www.wowhead.com/forever/guide/result", description: hit[1] }] });
          const words = request.query.replace(/site:\S+/giu, " ").replace(/\s+/gu, " ").trim();
          const exa = await exaSearch(words);

          if (exa !== null && exa.length > 0) return Response.json({ items: exa });
          exaStats.fallbacks += 1;
          const plain = words.replace(/WoW Forever/giu, " ").replace(/\s+/gu, " ").trim();
          const [found, wiki] = await Promise.all([foreverSearch(fetch, plain).catch(() => []), wikiSearchShorter(plain)]);
          const items = [...found.slice(0, 4).map(item => ({ title: item.name, url: `https://www.wowhead.com/forever/${item.kind}=${item.id}`, description: item.summary ?? "" })), ...wiki];

          return Response.json({ items: items.length === 0 ? [{ title: "Wowhead Forever", url: "https://www.wowhead.com/forever/guides", description: "Wowhead Forever guides and database." }] : items });
        },
        run: async (model: string, input: Parameters<Env["AI"]["run"]>[1]) => {
          if (LIVE_AI === undefined || !liveAiModels(HINT_MODEL_NAMES, ROUTE_JUDGE, agent.choice ?? "auto").has(model)) return level;
          const response = await fetch(LIVE_AI, { method: "POST", body: JSON.stringify({ model, input }), signal: AbortSignal.timeout(20_000) });
          const body = Schema.decodeUnknownSync(Schema.Struct({ ok: Schema.Boolean, output: Schema.Union([looseObject, Schema.Array(Schema.Unknown)]) }))(await response.json());

          if (!body.ok) throw new Error("Workers AI proxy failed");

          return body.output;
        },
      },
    };

    this.env = env;
    this.providers = providers;
    const joined = "2026-09-01T00:00:00.000Z";

    for (const member of MEMBERS) {
      if (member.rank === "guest") continue;
      const id = fixtureId(`member.${member.key}`);
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)").run(id, member.name, member.rank, JSON.stringify(member.duties), joined);

      if (member.character !== null) database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, level) VALUES (?, ?, ?, ?, ?, ?, 1, 60)").run(id, member.character.name, member.name.split(" ")[1] ?? "X", member.character.class.toLowerCase(), member.character.spec.toLowerCase(), member.character.role);

    }

    this.setRaids("base");
    database.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('flair', '{\"enabled\":false}', ?)").run(joined);
  }

  readonly providers: ReturnType<typeof fakeGifProvider>;

  private serveTool(request: Request): Promise<Response> {
    this.beforeTool?.(new URL(request.url).pathname.split("/").pop() ?? "");

    return runPrepared(this.env, prepareAgentTool(request, this.env, withDiscordGlobalLimit(this.transport, createDiscordGlobalLimit()), new Date().toISOString()));
  }

  private scripted(service: PiBotService): PiBotService {
    let api: BotRunRequest["toolApi"];
    const access = new Map<string, "read" | "write">();

    return {
      ...service,
      startBot: async input => {
        api = input.toolApi;

        for (const tool of input.tools) access.set(tool.name, tool.access ?? "read");

        return service.startBot(input);
      },
      pollBot: async (input): Promise<BotRunState> => {
        const state = await service.pollBot(input);

        if (state.status !== "running" || api === undefined) return state;
        const token = api.token;

        await Promise.all(state.calls.map(async call => {
          const response = await this.serveTool(new Request(`https://tools.test/agent-tools/${access.get(call.name) ?? "read"}/${call.name}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: call.callId, arguments: call.arguments }) }));
          const body = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }))(await response.json());
          await service.completeBotTool({ requestId: input.requestId, callId: call.callId, text: body.text, isError: body.isError });
        }));

        return { status: "running", calls: [] };
      },
    };
  }

  wcl: FakeWcl | null = null;

  seedRaidLog(): void {
    const raidStart = new Date(Date.parse(this.now) - 3 * 86_400_000);
    const raidEnd = new Date(raidStart.getTime() + 2 * 3_600_000);
    this.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (900, ?, ?, 'Hyjal Summit', 'Hyjal Summit', 20, 'done')").run(raidStart.toISOString(), raidEnd.toISOString());
    this.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (900, ?, 'manual', ?, ?)").run(CODE, fixtureId("member.m02"), this.now);
    this.wcl = raidLogFake(raidStart.getTime() - 5 * 60_000);
  }

  seedRaidWithdrawal(source: "raid_card" | "unknown"): void {
    this.setRaids("one_raid");
    const member = fixtureId("member.m08");
    const officer = fixtureId("member.m02");
    const at = (hours: number) => new Date(Date.parse(this.now) + hours * 3_600_000).toISOString();
    const db = this.database;

    db.prepare("UPDATE raids SET starts_at = ?, ends_at = ? WHERE id = 1").run(at(24), at(26));
    db.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES ('seats', 1, ?, 'confirmed', ?, ?, ?, ?)").run(officer, at(1), at(-3), officer, at(-2));
    db.prepare(`INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at)
      SELECT 'seats', 1, member_id, character_id, 'healer', 'main', 0, 'in', ? FROM signups WHERE raid_id = 1 AND member_id = ?`).run(at(-3), member);
    db.prepare("UPDATE signups SET state = 'out', updated_at = ? WHERE raid_id = 1 AND member_id = ?").run(at(-1), member);

    if (source === "raid_card") db.prepare("INSERT INTO raid_withdrawals (raid_id, member_id, updated_at, source) VALUES (1, ?, ?, ?)").run(member, at(-1), source);
  }

  setRaids(variant: Parameters<typeof raidSchedule>[0]): void {
    this.database.prepare("DELETE FROM signups").run();
    this.database.prepare("DELETE FROM raids").run();

    for (const [index, raid] of raidSchedule(variant).entries()) {
      this.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, status) VALUES (?, ?, ?, ?, ?, 20, 'planned')").run(index + 1, raid.startsAt, raid.endsAt, raid.name, raid.name);
      this.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) SELECT ?, member_id, id, 'in', ? FROM characters WHERE member_id IN (SELECT id FROM members WHERE rank != 'gm') LIMIT 14").run(index + 1, this.now);
    }
  }

  readonly transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const host = new URL(request.url).hostname;

    if (host === "discord.com" || host.endsWith("discordapp.com") || host.endsWith("discordapp.net")) {
      const path = new URL(request.url).pathname.replace(/^\/api\/v10/u, "");

      if (this.failWhen?.(request.method, path) === true) {
        this.failWhen = null;

        return new Response(JSON.stringify({ code: 50013, message: "Missing Permissions" }), { status: 403 });
      }

      const response = await this.sim.fetch(request);

      if (this.dropWhen?.(request.method, path) === true && response.ok) {
        this.dropWhen = null;
        throw new TypeError("connection closed");
      }

      return response;
    }

    if (host.endsWith("wowhead.com")) return fetch(request);

    if (host === "www.warcraftlogs.com" && this.wcl !== null) return this.wcl.fetch(request.url, { method: request.method, headers: request.headers, body: await request.text() });

    return this.providers.transport(request);
  };

  async drain(limitMs = 12 * 60_000): Promise<void> {
    const until = Date.now() + limitMs;
    const pending = new Map<string, number>();

    while ((this.queue.length > 0 || pending.size > 0) && Date.now() < until) {
      for (const [id, due] of pending) if (due <= Date.now()) { pending.delete(id); this.queue.push(id); }

      const id = this.queue.shift();

      if (id === undefined) { await new Promise(resolve => setTimeout(resolve, 200)); continue; }

      let retry: number | undefined;
      await consumeJobs({ messages: [{ body: { id }, ack() {}, retry(options) { retry = options.delaySeconds; } }] }, this.env, this.transport);

      if (retry !== undefined) pending.set(id, Date.now() + Math.min(retry, 3) * 1000);
    }
  }

  async hook(messageId: string, channelId: string, author: string, content: string, reference: string | null = null, direct = false): Promise<number> {
    const member = this.sim.members.find(item => item.id === author);

    const author_ = { id: author, username: member?.username ?? "someone", global_name: member?.global_name ?? null };
    const fields: Record<string, Json> = direct ? { id: messageId, channel_id: channelId, content, author: author_, mentions: [] } : { id: messageId, guild_id: GUILD_ID, channel_id: channelId, content: `<@${BOT_ID}> ${content}`, author: author_, member: { nick: member?.nick ?? null }, mentions: [{ id: BOT_ID }] };

    if (reference !== null) fields["message_reference"] = direct ? { message_id: reference, channel_id: channelId } : { message_id: reference, channel_id: channelId, guild_id: GUILD_ID };
    const body = JSON.stringify(fields);

    const timestamp = String(Math.floor(Date.parse(this.now) / 1_000));
    const response = await runPrepared(this.env, prepareDiscordMention(new Request("https://tigerteam.gg/hooks/discord-mention", { method: "POST", body, headers: { "X-Hook-Timestamp": timestamp, "X-Hook-Signature": await signRequestHook(HOOK_SECRET, timestamp, body) } }), this.env, withDiscordGlobalLimit(this.transport, createDiscordGlobalLimit()), this.now));

    return response.status;
  }

  async hookWith(transport: typeof fetch, messageId: string, channelId: string, author: string, content: string): Promise<number> {
    const member = this.sim.members.find(item => item.id === author);
    const body = JSON.stringify({ id: messageId, channel_id: channelId, content, author: { id: author, username: member?.username ?? "someone", global_name: null }, mentions: [] });
    const timestamp = String(Math.floor(Date.parse(this.now) / 1_000));
    const response = await runPrepared(this.env, prepareDiscordMention(new Request("https://tigerteam.gg/hooks/discord-mention", { method: "POST", body, headers: { "X-Hook-Timestamp": timestamp, "X-Hook-Signature": await signRequestHook(HOOK_SECRET, timestamp, body) } }), this.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), this.now));

    return response.status;
  }

  async mention(channelId: string, author: string, text: string, options: { direct?: boolean; reference?: string | null; attachments?: { url: string; content_type: string; size: number; filename: string }[]; embeds?: { url?: string; title?: string; description?: string }[]; duplicate?: number } = {}): Promise<Reply> {
    if (!this.advanced) {
      this.now = new Date(Date.parse(this.now) + 120_000).toISOString();
      this.advanced = true;
    }

    const known = new Set(this.sim.messages.map(message => message.id));
    const messageId = this.sim.say(channelId, author, options.direct === true ? text : `<@${BOT_ID}> ${text}`, { reference: options.reference ?? null, attachments: options.attachments ?? [], embeds: options.embeds ?? [] });
    const start = Date.now();
    const before = this.sim.events.length;

    for (let delivery = 0; delivery < (options.duplicate ?? 1); delivery += 1) await this.hook(messageId, channelId, author, text, options.reference ?? null, options.direct === true);
    await this.drain();
    const events = this.sim.events.slice(before);
    const mine = events.filter(event => event.reference === messageId);
    const typing = events.find(event => event.kind === "typing");
    const first = mine.find(event => event.kind === "post");
    const final = mine.at(-1);
    const row = this.database.prepare("SELECT reply_id, conversation_text FROM bot_requests WHERE message_id = ?").get(messageId);
    const shown = this.sim.messages.find(message => message.id === String(row?.["reply_id"] ?? ""));
    const stat = this.agent.gateway.stats.get(messageId);

    return {
      text: (shown ?? this.sim.messages.filter(message => message.author === BOT_ID && message.channel_id === channelId && message.reference === messageId).at(-1) ?? this.sim.messages.filter(message => message.author === BOT_ID && message.channel_id === channelId && !known.has(message.id)).at(-1))?.content.replace(/^<@\d+>\s*/u, "") ?? "",
      messageId,
      finalPosts: new Set(this.sim.messages.filter(message => message.author === BOT_ID && message.reference === messageId && !/^https?:\/\/\S+(?:\n[^\n]*)?$/u.test(message.content.trim())).map(message => message.id)).size,
      timings: { typingMs: typing === undefined ? null : typing.at - start, firstPostMs: first === undefined ? null : first.at - start, finalMs: (final?.at ?? Date.now()) - start },
      modelCalls: stat?.calls ?? 0,
      modelErrors: stat?.errors ?? 0,
      models: stat?.models ?? [],
      transcript: stat?.last ?? "",
    };
  }

  shownText(messageId: string): string {
    const row = this.database.prepare("SELECT reply_id FROM bot_requests WHERE message_id = ?").get(messageId);
    const shown = this.sim.messages.find(message => message.id === String(row?.["reply_id"] ?? "")) ?? this.sim.messages.filter(message => message.author === BOT_ID && message.reference === messageId).at(-1);

    return shown?.content.replace(/^<@\d+>\s*/u, "") ?? "";
  }

  async direct(author: string, text: string, options: { reference?: string | null; duplicate?: number } = {}): Promise<Reply> {
    return this.mention(this.sim.openDm(author), author, text, { ...options, direct: true });
  }

  toolCalls(messageId: string): { readonly callId: string; readonly tool: string; readonly arguments: string; readonly result: string }[] {
    return [...Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ callId: Schema.String, tool: Schema.String, arguments: Schema.String, result: Schema.String })))(this.database.prepare("SELECT call_id AS callId, tool, arguments, result FROM planner_tool_traces WHERE request_id = ? ORDER BY created_at, call_id").all(messageId))];
  }

  close(): void {
    this.agent.toolServer?.unregister(this.index);
    this.database.close();
  }
}
