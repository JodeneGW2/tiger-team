import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { AiRunOptions, ApplicationAi, TextInput } from "@tiger/core/application";
import { isParts } from "@tiger/core/message-content";
import type { DecisionInput } from "@tiger/core/decision-model";
import type { BotRunLimit, BotRunRequest, BotRunState, BotToolResult, PiBotService } from "@tiger/core/pi-bot";
import { signRequestHook } from "@tiger/core/request-hooks";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { prepareDiscordMention } from "../src/bot-requests.ts";
import type { Env } from "../src/index.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { fakeGifProvider, FAKE_GIPHY_KEY, FAKE_KLIPY_KEY, type FakeGifOptions } from "./fake-discord/gif.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runPrepared } from "./run-effect.ts";

export const NOW = "2026-10-18T12:00:00.000Z";

export const BOT = "100000000000000001";

export const CHANNEL = "300000000000000001";

export const MEMBER = "400000000000000001";

export const OTHER = "400000000000000002";

export const OFFICER = "400000000000000003";

export const REQUEST = "900000000000000001";

export const REFERENCE = "800000000000000005";

export const SECRET_CHANNEL = "officer-secret-room-7731";

export const PAGE_TEXT = "PAGE-MARKER-4471";

export const IMAGE_URL = "https://cdn.discordapp.com/attachments/1/7/pic7.png";

const SECRET = "synthetic-mention-hook-secret";

type Json = Schema.Json;

const decodeJsonRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

const decodeMessageReferenceOption = Schema.decodeUnknownOption(Schema.Struct({ message_id: Schema.String }));

export type Call = { readonly id: string; readonly name: string; readonly arguments?: Record<string, Json> };

export interface MentionExtra {
  readonly message_reference?: { readonly message_id: string };
}

export type Turn = readonly Call[] | string;

interface Attachment { url: string; content_type?: string; size?: number }

interface Embed { url?: string; title?: string; description?: string }

export interface State {
  content: string;
  author: string;
  owner: string;
  attachments: Attachment[];
  embeds: Embed[];
  reference: { content: string; author: string; attachments: Attachment[]; bot?: boolean } | null;
  permissions: string;
  history: { id: string; author: string; content: string; edited: string | null; bot?: boolean; attachments?: Attachment[] }[];
  turns: (Turn | ((input: TextInput) => Turn))[];
  vision: string | null;
  pages: (url: string) => string | null;
  browserHangs: boolean;
  postStatus: number;
  reactionFails: boolean;
  deleted: boolean;
  postThrows: boolean;
  posts: { readonly path: string; readonly body: Record<string, Json> }[];
  edits: { readonly id: string; readonly body: Record<string, Json> }[];
  lostResponses: Set<"POST" | "PATCH">;
  editRateLimits: number;
  typing: number;
  dedupeNonces: boolean;
  nonceTtlMs: number;
  expireNonces: () => void;
  reactions: string[];
  events: string[];
  paths: string[];
  slow: ((request: string) => Promise<void>) | null;
}

const level = (unfit: number) => ({ answers: { level: { type: "score", score: unfit, confidence: 1, probabilities: { 0: 1 - unfit, 1: unfit } } } });

const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, n]);

export const attach = (n: number): Attachment => ({ url: `https://cdn.discordapp.com/attachments/1/${n}/pic${n}.png`, content_type: "image/png", size: 100 });

export interface FixtureOptions {
  readonly provider?: FakeGifOptions;
  readonly browser?: boolean;
  readonly noKeys?: boolean;
  readonly pi?: PiBotService;
  readonly evalJudge?: ApplicationAi["run"];
}

export function loopFixture(options: FixtureOptions = {}) {
  const { database, d1 } = openMigratedDatabase();
  const providers = fakeGifProvider(options.provider);
  const textInputs: TextInput[] = [];
  const features: string[] = [];
  const judgeCalls: { model: string; input: DecisionInput; options: AiRunOptions }[] = [];
  const searches: unknown[] = [];
  const browserCalls: string[] = [];
  const gotoLimits: number[] = [];
  const logs: string[] = [];
  let postSeq = 0;
  const nonces = new Map<string, { readonly id: string; readonly at: number }>();
  const posted = new Map<string, { content: string; readonly reference: string | null }>();

  const state: State = {
    content: "what is up", author: MEMBER, owner: "400000000000000099", attachments: [], embeds: [], reference: null, permissions: "66560", turns: [], history: [], vision: "A tiger standing in a snowy field.",
    pages: () => `Some page. ${PAGE_TEXT}`, browserHangs: false, postStatus: 200, reactionFails: false, deleted: false, postThrows: false, posts: [], edits: [], lostResponses: new Set(), editRateLimits: 0, typing: 0, dedupeNonces: false, nonceTtlMs: 300_000, expireNonces: () => nonces.clear(), reactions: [], events: [], paths: [], slow: null,
  };

  const browser: NonNullable<Env["BROWSER"]> = {
    async quickAction(_action, request) {
      if ("html" in request) return new Response(null, { status: 503 });

      browserCalls.push(request.url);
      gotoLimits.push(request.gotoOptions.timeout);

      if (state.browserHangs) await new Promise<never>(() => undefined);
      const page = state.pages(request.url);

      return page === null ? new Response("no", { status: 500 }) : Response.json({ success: true, result: page, meta: { title: "A page", finalUrl: request.url } });
    },
  };

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...PROD_VARS, DB: d1, DISCORD_BOT_TOKEN: "synthetic-token", DISCORD_PUBLIC_KEY: "test", DISCORD_CLIENT_SECRET: "test", DISCORD_APPLICATION_ID: BOT,
    FORM_SECRET: "synthetic-form-secret", PUBLIC_SITE_ORIGIN: "https://loop.test", AGENT_RUN_TOKEN_SECRET: "synthetic-run-token-secret-at-least-32-chars", DISCORD_MENTION_HOOK_SECRET: SECRET,
    ASSETS: { async fetch() { return new Response(null, { status: 404 }); } }, FILES: { async get() { return null; } }, JOBS: { async send() {} }, JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    BROWSER: options.browser === false ? undefined : browser,
    AI: {
      async websearch(request) {
        searches.push(request);

        return Response.json({ items: [{ title: "Camping", url: "https://www.wowhead.com/forever/guide/camping", description: "A public extract." }] });
      },
      async run(model, input, config) {
        const feature = config.gateway.metadata.feature;
        features.push(feature);

        if (feature === "agent-eval-judge") {
          assert.ok("questions" in input);
          judgeCalls.push({ model, input, options: config });

          return options.evalJudge?.(model, input, config) ?? {};
        }

        if (model === "@cf/cloudflare/clef-flash" || model === "typesafe/jev") {
          return level(0);
        }

        // SAFETY: the decision-model branch returned above, so this call is a text model call.
        const text = input as TextInput;

        if (feature === "bot-image-look") return { response: state.vision };
        textInputs.push(text);
        const next = state.turns.shift();
        assert.ok(next !== undefined, "the script has a turn for every model call");
        const turn = next instanceof Function ? next(text) : next;

        if (!Array.isArray(turn)) return { response: turn };

        return { tool_calls: turn.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } })) };
      },
    },
  };

  if (options.noKeys !== true) Object.assign(env, { GIPHY_API_KEY: FAKE_GIPHY_KEY, KLIPY_API_KEY: FAKE_KLIPY_KEY });

  if (options.pi) Object.assign(env, { PI_AGENT: options.pi });
  database.prepare("INSERT INTO members(id, display_name, rank, joined_at) VALUES (?, 'Member', 'member', ?)").run(MEMBER, NOW);
  database.prepare("INSERT INTO members(id, display_name, rank, joined_at) VALUES (?, 'Other', 'member', ?)").run(OTHER, NOW);
  database.prepare("INSERT INTO members(id, display_name, rank, joined_at) VALUES (?, 'Officer', 'officer', ?)").run(OFFICER, NOW);

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const method = request.method;

    if (url.hostname !== "discord.com") {
      if (url.hostname === "cdn.discordapp.com") {
        const match = /\/(\d+)\/pic\d+\.png$/u.exec(url.pathname) ?? /\/(\d+)\.png$/u.exec(url.pathname);

        return new Response(png(Number(match?.[1] ?? 1)), { headers: { "content-type": "image/png" } });
      }

      return providers.transport(request);
    }

    const path = url.pathname.replace("/api/v10", "");
    state.paths.push(`${method} ${path}${url.search}`);
    await state.slow?.(`${method} ${path}`);
    const guild = env.DISCORD_GUILD_ID;

    if (method === "POST" && path === `/channels/${CHANNEL}/messages`) {
      const body = decodeJsonRecord(JSON.parse(await request.text()));
      const content = String(body["content"] ?? "");

      if (state.postThrows && content.includes("Powered by")) throw new Error("connection closed");
      const nonce = state.dedupeNonces && body["enforce_nonce"] === true ? String(body["nonce"] ?? "") : "";
      const seen = nonce === "" ? undefined : nonces.get(nonce);

      if (seen !== undefined && Date.now() - seen.at < state.nonceTtlMs) return Response.json({ id: seen.id });
      state.posts.push({ path, body });
      state.events.push(content.includes("Powered by") ? "gif" : "text");

      if (state.postStatus !== 200 && content.includes("Powered by")) return new Response("{}", { status: state.postStatus });
      const id = String(800000000000000100n + BigInt(postSeq++));

      if (nonce !== "") nonces.set(nonce, { id, at: Date.now() });
      posted.set(id, { content, reference: Option.getOrNull(Option.map(decodeMessageReferenceOption(body["message_reference"]), value => value.message_id)) });

      if (state.lostResponses.delete("POST")) throw new Error("connection closed");

      return Response.json({ id });
    }

    if (method === "PATCH" && path.startsWith(`/channels/${CHANNEL}/messages/`)) {
      if (state.editRateLimits > 0) {
        state.editRateLimits -= 1;

        return Response.json({ message: "You are being rate limited.", retry_after: 0.01, global: false }, { status: 429, headers: { "retry-after": "0.01" } });
      }

      const edit = { id: path.split("/").at(-1) ?? "", body: decodeJsonRecord(JSON.parse(await request.text())) };

      state.edits.push(edit);
      const shown = posted.get(edit.id);

      if (shown !== undefined) shown.content = String(edit.body["content"] ?? shown.content);

      if (state.lostResponses.delete("PATCH")) throw new Error("connection closed");

      return Response.json({ id: path.split("/").at(-1) });
    }

    if (method === "PUT" && path.includes("/reactions/")) {
      if (state.reactionFails) return new Response("{}", { status: 403 });
      state.reactions.push(decodeURIComponent(path.split("/reactions/")[1]?.split("/")[0] ?? ""));
      state.events.push("react");

      return new Response(null, { status: 204 });
    }

    if (path.endsWith("/typing")) {
      state.typing += 1;

      return new Response(null, { status: 204 });
    }

    if (path === `/guilds/${guild}/roles`) return Response.json([{ id: guild, name: "@everyone", managed: false, position: 0, permissions: state.permissions }]);

    if (path === "/users/@me") return Response.json({ id: BOT });

    if (path === `/guilds/${guild}/emojis`) return Response.json([{ id: "500000000000000001", name: "tiger_roar", available: true }, { id: "500000000000000002", name: "gone", available: false }]);

    if (path === `/guilds/${guild}`) return Response.json({ id: guild, owner_id: state.owner });

    if (path.includes("/members/")) return Response.json({ user: { id: path.split("/").at(-1) }, roles: [] });

    if (path === `/guilds/${guild}/channels`) return Response.json([{ id: CHANNEL, type: 0, guild_id: guild, name: SECRET_CHANNEL, permission_overwrites: [] }]);

    if (path === `/channels/${CHANNEL}`) return Response.json({ id: CHANNEL, guild_id: guild, type: 0, parent_id: null, permission_overwrites: [] });

    const message = (id: string, author: string, bot: boolean, content: string, attachments: Attachment[], embeds: Embed[] = [], edited: string | null = null) => ({ id, channel_id: CHANNEL, guild_id: guild, type: 0, author: { id: author, username: "Someone", bot }, content, attachments, embeds, timestamp: NOW, edited_timestamp: edited });

    const listing = (items: ReturnType<typeof message>[]) => {
      const before = url.searchParams.get("before");
      const limit = Number(url.searchParams.get("limit") ?? 50);

      return items.filter(item => before === null || BigInt(item.id) < BigInt(before)).sort((a, b) => Number(BigInt(b.id) - BigInt(a.id))).slice(0, limit);
    };

    if (path === `/channels/${CHANNEL}/messages/${REQUEST}`) return state.deleted ? new Response(null, { status: 404 }) : Response.json(message(REQUEST, state.author, false, state.content, state.attachments, state.embeds));

    if (path === `/channels/${CHANNEL}/messages/${REFERENCE}` && state.reference !== null) return Response.json(message(REFERENCE, state.reference.author, state.reference.bot === true, state.reference.content, state.reference.attachments));

    if (path === `/channels/${CHANNEL}/messages` && url.searchParams.has("after")) {
      return Response.json([...posted].reverse().map(([id, item]) => ({ ...message(id, BOT, true, item.content, []), message_reference: item.reference === null ? undefined : { message_id: item.reference } })).slice(0, Number(url.searchParams.get("limit") ?? 50)));
    }

    const older = state.history.map(item => message(item.id, item.author, item.bot === true, item.content, item.attachments ?? [], [], item.edited));

    if (path === `/channels/${CHANNEL}/messages`) return Response.json(listing([...state.reference === null ? [] : [message(REFERENCE, state.reference.author, state.reference.bot === true, state.reference.content, state.reference.attachments)], ...older]));

    const earlier = state.history.find(item => path === `/channels/${CHANNEL}/messages/${item.id}`);

    if (earlier !== undefined) return Response.json(message(earlier.id, earlier.author, earlier.bot === true, earlier.content, [], [], earlier.edited));

    return new Response(null, { status: 404 });
  };

  const startRequest = (id = REQUEST, requester = MEMBER, reference: string | null = null) => {
    database.prepare("INSERT OR IGNORE INTO bot_requests(message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reference_id) VALUES (?, ?, 'Member', ?, ?, ?, ?, 'received', ?)").run(id, requester, CHANNEL, state.content, NOW, NOW.slice(0, 10), reference);
  };

  async function captured<T>(run: () => Promise<T>): Promise<T> {
    const originals = { info: console.info, warn: console.warn, log: console.log, error: console.error };
    const take = (line: string) => { logs.push(line); };

    Object.assign(console, { info: take, warn: take, log: take, error: take });

    try {
      return await run();
    } finally {
      Object.assign(console, originals);
    }
  }

  const count = (sql: string, ...values: (string | number)[]) => Number(database.prepare(sql).get(...values)?.["n"]);

  const textOf = (input: TextInput | undefined, role: "system" | "user" | "tool") => (input?.messages ?? []).filter(message => message.role === role).map(message => isParts(message.content) ? message.content.map(part => part.type === "text" ? part.text : "[image]").join("\n") : message.content).join("\n");

  const toolNames = (input: TextInput | undefined) => (input?.tools ?? []).map(tool => "function" in tool ? tool.function.name : tool.name);

  const mentionRequest = async (id: string, text: string, extra: MentionExtra = {}, at = NOW) => {
    const body = JSON.stringify({ id, guild_id: env.DISCORD_GUILD_ID, channel_id: CHANNEL, content: `<@${BOT}> ${text}`, author: { id: MEMBER, username: "Member" }, mentions: [{ id: BOT }], ...extra });
    const timestamp = String(Date.parse(at) / 1_000);

    return new Request("https://tigerteam.gg/hooks/discord-mention", { method: "POST", body, headers: { "X-Hook-Timestamp": timestamp, "X-Hook-Signature": await signRequestHook(SECRET, timestamp, body) } });
  };

  const mention = async (id = REQUEST, extra: MentionExtra = {}, at = NOW) => {
    const response = await captured(async () => runPrepared(env, prepareDiscordMention(await mentionRequest(id, state.content, extra, at), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), at)));
    assert.equal(response.status, 200);
  };

  return {
    mention, database, d1, env, state, transport, providers, textInputs, features, judgeCalls, searches, browserCalls, gotoLimits, logs, count, textOf, toolNames, startRequest, mentionRequest, captured,
    close: () => database.close(),
  };
}

export type LoopFixture = ReturnType<typeof loopFixture>;

export function fakePi(turns: readonly (readonly { readonly name: string; readonly arguments?: object }[])[], finalText = "ok", limit?: BotRunLimit, cardText = finalText) {
  const started: BotRunRequest[] = [];
  const results: BotToolResult[] = [];
  let poll = 0;

  const service: PiBotService = {
    async startBot(input) {
      started.push(input);

      return { status: "accepted" };
    },
    async pollBot({ requestId }): Promise<BotRunState> {
      for (;;) {
        const batch = turns[poll];

        if (batch === undefined) return limit === undefined ? { status: "done", text: requestId.startsWith("card-") ? cardText : finalText } : { status: "unanswered", limit };
        const calls = batch.map((call, index) => ({ callId: `pi-${poll}-${index}`, name: call.name, arguments: JSON.stringify(call.arguments ?? {}), index }));
        const pending = calls.filter(call => !results.some(result => result.callId === call.callId));

        if (pending.length > 0) return { status: "running", calls: pending };
        poll += 1;
      }
    },
    async completeBotTool(input) {
      results.push(input);

      return { status: "accepted" };
    },
    async abortBot() { return true; },
  };

  return { service, started, results };
}
