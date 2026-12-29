import { readBoundedText } from "@tiger/core/bounded-stream";
import { sha256Hex } from "@tiger/core/crypto";
import type { Ai } from "@cloudflare/workers-types";
import type { D1Failed } from "./stores/d1.ts";
import { ResearchStore } from "./stores/research-store.ts";
import { recoverEffectVoid } from "./background-failures.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { WEB_SOURCE_HANDLE, type WebScope } from "./capabilities/public-search.ts";
import { findLeaseLost } from "./capabilities/lease.ts";
import { dieOnLeaseStop } from "./lease-stop.ts";
import { WCL_SEARCH_REFUSAL, isWarcraftLogsHost, isWarcraftLogsQuery, isWarcraftLogsHit } from "./capabilities/warcraftlogs-policy.ts";

type SearchResponse = Pick<Response, "ok"> & {
  readonly body: { getReader(): Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel" | "releaseLock"> } | null;
};

export interface WebResearchEnv {
  readonly AI: { readonly websearch?: (request: Parameters<Ai["websearch"]>[0]) => Promise<SearchResponse> };
  readonly WEB_SEARCH_GATEWAY_NAME?: string;
  readonly WEB_SEARCH_ENABLED?: string;
}

const sourceSchema = Schema.Struct({ title: Schema.String, url: Schema.String.check(Schema.isMaxCodePoints(400)), description: Schema.String });

const SOURCES = 10;

const resultSchema = Schema.Struct({ items: Schema.Array(sourceSchema).check(Schema.isMaxLength(SOURCES)), error: Schema.optional(Schema.String.check(Schema.isMaxCodePoints(200))) });

const providerSchema = Schema.Struct({ items: Schema.Array(Schema.Struct({ title: Schema.String, url: Schema.String, description: Schema.optional(Schema.String) })).check(Schema.isMaxLength(SOURCES)) });

const decodeResult = Schema.decodeUnknownSync(resultSchema);

const decodeProvider = Schema.decodeUnknownSync(providerSchema);

const UNFINISHED = "That search did not finish. Search again.";

function publicUrl(text: string): string | null {
  try {
    const url = new URL(text);

    if (url.protocol !== "https:" || url.username || url.password || url.port
      || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/u.test(url.hostname)
      || /\.(?:local|internal|localhost|test|invalid)$/u.test(url.hostname)
      || isWarcraftLogsHost(url.hostname)
      || [...url.searchParams.keys()].some(key => /token|secret|password|authorization|api.?key|signature/iu.test(key))) return null;
    url.hash = "";

    return url.href.length <= 400 ? url.href : null;
  } catch { return null; }
}

function withoutWarcraftLogs(result: typeof resultSchema.Type): typeof resultSchema.Type {
  return { ...result, items: result.items.filter(item => !isWarcraftLogsHit(item)) };
}

function searchQuery(question: string, scope: WebScope): string {
  const words = question.replace(/<[^>]*>|\b\d{17,20}\b/gu, " ").replace(/\s+/gu, " ").trim().slice(-800);

  if (scope === "general") return words;

  return `${scope === "wowhead" ? "site:wowhead.com/forever " : ""}WoW Forever ${words}`;
}

async function cacheKey(query: string, gateway: string): Promise<Request> {
  const key = await sha256Hex(JSON.stringify({ gateway, query }));

  return new Request(`https://tigerteam.gg/__cache/web-search/exa-v1/${key}`);
}

async function readSearchResponse(response: SearchResponse): Promise<typeof providerSchema.Type> {
  const reader = response.body?.getReader();

  if (!reader) throw new Error("The web search response has no body.");

  try {
    const text = await readBoundedText(reader, 128_000, new TextDecoder());

    if (text === null) throw new Error("The web search response is too large.");

    return decodeProvider(JSON.parse(text));
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

interface SearchRequest {
  readonly requestId: string; readonly requesterId: string; readonly question: string; readonly now: string;
  readonly timeoutMs: number;
}

type SearchResult = typeof resultSchema.Type;

async function runExaSearch(
  ai: WebResearchEnv["AI"],
  gateway: string,
  query: string,
  scope: WebScope,
  timeoutMs: number,
): Promise<SearchResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const search = async (): Promise<SearchResult> => {
      const response = await ai.websearch?.({ gatewayId: gateway, provider: "exa", query, limit: SOURCES });

      if (!response?.ok) {
        const reader = response?.body?.getReader();

        try { await reader?.cancel(); }
        finally { reader?.releaseLock(); }

        return { items: [], error: "Web search is unavailable. I cannot verify current facts." };
      }

      const data = await readSearchResponse(response);
      const items: (typeof sourceSchema.Type)[] = [];

      for (const item of data.items) {
        const url = publicUrl(item.url);

        if (!url || isWarcraftLogsHit(item) || items.some(entry => entry.url === url)) continue;
        const target = new URL(url);

        if (scope === "wowhead" && (!/^(?:www\.)?wowhead\.com$/u.test(target.hostname) || !target.pathname.startsWith("/forever/"))) continue;
        items.push({ title: item.title, url, description: item.description ?? "" });

      }

      return { items };
    };

    return await Promise.race([search(), new Promise<SearchResult>(resolve => {
      timer = setTimeout(() => resolve({ items: [], error: "Web search timed out. I cannot verify current facts." }), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export function createWebSearch(env: WebResearchEnv, cache?: Pick<Cache, "match" | "put">) {
  const gateway = env.WEB_SEARCH_GATEWAY_NAME;

  if (!gateway || !env.AI.websearch || env.WEB_SEARCH_ENABLED === "0") return null;

  return (input: SearchRequest, scope: WebScope): Effect.Effect<SearchResult, D1Failed, ResearchStore> => {
    const query = searchQuery(input.question, scope);

    if (isWarcraftLogsQuery(input.question) || isWarcraftLogsQuery(query)) {
      return Effect.succeed({ items: [], error: WCL_SEARCH_REFUSAL });
    }

    return Effect.gen(function*() {
      const research = yield* ResearchStore;
      const saved = yield* research.readWebSearchReceipt(input.requestId, scope);

      if (saved) {
        return saved.result === null
          ? { items: [], error: UNFINISHED }
          : decodeResult(JSON.parse(saved.result));
      }

      if (!query) return { items: [], error: "Ask a public question to search." };
      const key = yield* Effect.promise(() => cacheKey(query, gateway));

      const cacheRead = yield* Effect.tryPromise({
        try: async () => {
          const activeCache = cache ?? await globalThis.caches?.open("tiger-team-web-search-v1");
          const hit = await activeCache?.match(key);
          const cached = hit ? withoutWarcraftLogs(decodeResult(await hit.json())) : undefined;

          return { store: activeCache, cached };
        },
        catch: cause => cause,
      }).pipe(Effect.catch(cause => {
        const lease = findLeaseLost(cause);

        if (lease !== null) return Effect.die(lease);

        return Effect.succeed({ store: cache, cached: undefined });
      }));

      const { store, cached } = cacheRead;
      const paid = cached ? 0 : 1;

      const reserved = yield* research.reserveWebSearch({
        requestId: input.requestId,
        scope,
        requesterId: input.requesterId,
        now: input.now,
        paid,
        cachedJson: cached ? JSON.stringify(cached) : null,
      });

      if (!reserved) return { items: [], error: UNFINISHED };

      const result = cached ?? (yield* Effect.tryPromise({
        try: () => runExaSearch(env.AI, gateway, query, scope, input.timeoutMs),
        catch: cause => cause,
      }).pipe(Effect.catch(cause => {
        const lease = findLeaseLost(cause);

        if (lease !== null) return Effect.die(lease);

        return Effect.succeed<SearchResult>({ items: [], error: "Web search is unavailable. I cannot verify current facts." });
      })));

      const text = JSON.stringify(result);

      yield* Effect.all([
        cached ? Effect.void : research.saveWebSearchResult(text, input.requestId, scope),
        cached || result.error ? Effect.void : recoverEffectVoid("web_research_recovery", "put_cache", dieOnLeaseStop(Effect.tryPromise({
          try: () => Promise.resolve(store?.put(key, new Response(text, { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=900" } }))),
          catch: cause => cause,
        }))),
      ], { concurrency: "unbounded" });

      return result;
    });
  };
}

export function readWebSource(requestId: string, handle: string): Effect.Effect<string | null, D1Failed, ResearchStore> {
  const match = WEB_SOURCE_HANDLE.exec(handle);

  if (!match) return Effect.succeed(null);
  const slot = match[1];
  const index = Number(match[2]) - 1;

  return Effect.flatMap(ResearchStore, store => store.readCompletedWebSearch(`${requestId}.${slot}`)).pipe(
    Effect.map(raw => {
      if (raw === null) return null;
      const result = decodeResult(JSON.parse(raw));
      const hit = result.items[index];

      return hit === undefined || isWarcraftLogsHit(hit) ? null : publicUrl(hit.url);
    }),
  );
}
