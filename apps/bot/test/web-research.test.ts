import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { splitMessage } from "../src/bot-requests.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { PublicWebSearch, publicSearchTool } from "../src/capabilities/public-search.ts";
import { createWebSearch, readWebSource, type WebResearchEnv } from "../src/web-research.ts";
import { AgentRunQuotaStore } from "../src/stores/agent-run-quota-store.ts";
import { run, type WithDb, runPure, runFake } from "./run-effect.ts";
import { effectTools, present } from "./bound-tools.ts";

const NOW = "2026-10-17T03:00:00.000Z";

const URL = "https://www.wowhead.com/forever/guide/camping-overview-unlock-rewards";

const resultSchema = Schema.Struct({ items: Schema.Array(Schema.Struct({ title: Schema.String, url: Schema.String, description: Schema.String })), error: Schema.optional(Schema.String) });

interface SearchCall {
  readonly requestId: string;
  readonly requesterId: string;
  readonly question: string;
  readonly now: string;
  readonly timeoutMs?: number;
}

function searchTool(env: WithDb<WebResearchEnv>, request: SearchCall, cache?: Pick<Cache, "match" | "put">) {
  const search = present(createWebSearch(env, cache));

  return effectTools(env.DB, publicSearchTool(callId => Context.make(PublicWebSearch, {
    fallback: request.question,
    leaks: () => [],
    slot: () => Effect.succeed(1),
    search: ({ query, scope, timeoutMs }) => search({ timeoutMs, ...request, question: query }, scope),
    callId,
  })));
}

const invokeWebSearch = (env: WithDb<WebResearchEnv>, request: SearchCall, args: string, cache?: Pick<Cache, "match" | "put">): Promise<string> =>
  runPure(searchTool(env, request, cache).run(args));

function fixture() {
  const opened = openMigratedDatabase();
  const calls: Parameters<NonNullable<WebResearchEnv["AI"]["websearch"]>>[0][] = [];

  const env: WithDb<WebResearchEnv> = {
    DB: opened.d1, WEB_SEARCH_GATEWAY_NAME: "synthetic-search",
    AI: { async websearch(input) {
      calls.push(input);

      return Response.json({ items: [{ title: "Camping in Forever", url: URL, description: "Public Forever guide extract." }] });
    } },
  };

  const tool = (id: string, member = "member", question = "How does camping work?", now = NOW, cache?: Pick<Cache, "match" | "put">) => ({
    run: (args: string) => invokeWebSearch(env, { requestId: id, requesterId: member, question, now }, args, cache),
  });

  return { ...opened, env, calls, tool };
}

test("search falls back to the caller's words, uses Forever, and replays its receipt", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const tool = f.tool("one");
  const first = await tool.run('{"scope":"forever"}');

  assert.deepEqual(f.calls, [{ gatewayId: "synthetic-search", provider: "exa", query: "WoW Forever How does camping work?", limit: 10 }]);
  assert.equal(await f.tool("one").run('{"scope":"forever"}'), first);
  assert.equal(f.calls.length, 1);
});

test("one reply can search past eight, a member past ten a day and the guild past a hundred, and a replayed call does not search again", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const spent = f.database.prepare("INSERT INTO web_search_requests(request_id, scope, requester_id, created_at, paid) VALUES (?, 'forever', 'member', ?, 1)");

  for (let n = 0; n < 100; n++) spent.run(`earlier-${n}`, NOW);

  const env: WithDb<WebResearchEnv> = { ...f.env, AI: { async websearch(input) {
    f.calls.push(input);

    return Response.json({ items: [1, 2, 3].map(hit => ({ title: "Guide", url: `${URL}-${f.calls.length}-${hit}`, description: input.query })) });
  } } };

  const search = present(createWebSearch(env));

  const tool = effectTools(f.d1, publicSearchTool(callId => Context.make(PublicWebSearch, {
    fallback: "Camping",
    leaks: () => [],
    slot: id => Effect.flatMap(AgentRunQuotaStore, store => store.searchSlot("reply", id)),
    search: ({ query, scope, slot, timeoutMs }) => search({ requestId: `reply.${slot}`, requesterId: "member", question: query, now: NOW, timeoutMs }, scope),
    callId,
  })));

  const ask = (n: number) => runPure(tool.run(JSON.stringify({ query: `camping spot ${n}` }), { id: `call-${n}` }));
  const replies: string[] = [];

  for (let n = 1; n <= 12; n++) replies.push(await ask(n));
  assert.ok(replies.every(reply => !reply.includes('"error"')));
  assert.equal(f.calls.length, 12);
  assert.equal(await run(f.d1, readWebSource("reply", "web9-1")), `${URL}-9-1`);
  assert.equal(await run(f.d1, readWebSource("reply", "web12-3")), `${URL}-12-3`);

  assert.equal(await ask(12), replies[11]);
  assert.equal(await ask(9), replies[8]);
  assert.equal(f.calls.length, 12, "a replayed call returns its receipt");
});

test("a query longer than a sentence still searches", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const reply = await invokeWebSearch(f.env, { requestId: "long", requesterId: "member", question: "Camping", now: NOW }, JSON.stringify({ query: "camping spots ".repeat(40) }));

  assert.doesNotMatch(reply, /"error"/u);
  assert.equal(f.calls.length, 1);
});

test("a cached result makes no provider call, and the cache has a 15-minute lifetime", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const entries = new Map<string, Response>();

  const cache: Pick<Cache, "match" | "put"> = {
    async match(input) { return entries.get(input instanceof Request ? input.url : String(input))?.clone(); },
    async put(input, response) {
      assert.equal(response.headers.get("Cache-Control"), "public, max-age=900");
      entries.set(input instanceof Request ? input.url : String(input), response.clone());
    },
  };

  const first = await f.tool("one", "member", "How does camping work?", NOW, cache).run("{}");
  assert.equal(await f.tool("two", "member", "How does camping work?", NOW, cache).run("{}"), first);
  assert.equal(f.calls.length, 1);
  assert.equal(f.database.prepare("SELECT SUM(paid) n FROM web_search_requests").get()?.n, 1);
  assert.equal(f.database.prepare("SELECT COUNT(*) n FROM web_search_requests").get()?.n, 2);
});

test("interrupted or failed searches do not repeat paid calls or expose provider errors", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO web_search_requests(request_id, scope, requester_id, created_at, paid) VALUES ('interrupted', 'forever', 'member', ?, 1)").run(NOW);
  assert.match(await f.tool("interrupted").run("{}"), /did not finish. Search again/u);
  assert.equal(f.calls.length, 0);
  const env: WithDb<WebResearchEnv> = { ...f.env, AI: { async websearch() { throw new Error("private provider response"); } } };

  const tool = searchTool(env, { requestId: "failed", requesterId: "member", question: "Camping", now: NOW });
  const failed = await runPure(tool.run("{}"));
  const replayed = await runPure(tool.run("{}"));

  assert.match(failed, /unavailable/u);
  assert.doesNotMatch(failed, /private provider response/u);
  assert.equal(replayed, failed);
});

test("Wowhead scope returns only Forever pages, whole, within the Pi tool result limit", async t => {
  const f = fixture();
  t.after(() => f.database.close());

  const env: WithDb<WebResearchEnv> = { ...f.env, AI: { async websearch() { return Response.json({ items: [
    { title: "Retail", url: "https://www.wowhead.com/guide/retail", description: "Not Forever." },
    { title: "Other", url: "https://elsewhere.example/forever/guide", description: "Not Wowhead." },
    { title: "Unsafe", url: "https://127.0.0.1/forever/guide", description: "Not public." },
    ...Array.from({ length: 7 }, (_, id) => ({ title: "炎".repeat(200), url: `${URL}-${id}`, description: "炎".repeat(3_000) })),
  ] }); } } };

  const text = await invokeWebSearch(env, { requestId: "wowhead", requesterId: "member", question: "Camping", now: NOW }, '{"scope":"wowhead"}');
  const parsed = Schema.decodeUnknownSync(resultSchema)(JSON.parse(text));

  assert.equal(parsed.items.length, 7, "every Forever page, whole");
  assert.ok(parsed.items.every(item => item.description.length === 3_000 && item.title.length === 200), "no extract is cut");
  assert.ok(parsed.items.every(item => item.url.startsWith(URL)));
  assert.ok(new TextEncoder().encode(text).length <= 131_072, "fits the Pi tool result limit");
});

test("oversized responses are stopped, and credential URLs are never shown as sources", async t => {
  const f = fixture();
  t.after(() => f.database.close());

  const env: WithDb<WebResearchEnv> = { ...f.env, AI: { async websearch() { return Response.json({ items: [{ title: "Huge", url: URL, description: "x".repeat(128_000) }] }); } } };
  assert.match(await invokeWebSearch(env, { requestId: "huge", requesterId: "member", question: "Camping", now: NOW }, "{}"), /unavailable/u);
  const unsafeReply = await invokeWebSearch({ ...f.env, AI: { async websearch() { return Response.json({ items: [{ title: "Bad", url: "https://example.com/?token=synthetic-private-value" }] }); } } }, { requestId: "unsafe.1", requesterId: "member", question: "Camping", now: NOW }, "{}");
  assert.deepEqual(JSON.parse(unsafeReply), { items: [] });
  assert.equal(await run(f.d1, readWebSource("unsafe", "web1-1")), null);
  assert.equal(createWebSearch({ ...f.env, AI: {} }), null);
  assert.equal(createWebSearch({ ...f.env, WEB_SEARCH_ENABLED: "0" }), null);
});

test("production and test gateways cannot share cached source text", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const entries = new Map<string, Response>();

  const cache: Pick<Cache, "match" | "put"> = {
    async match(input) { return entries.get(input instanceof Request ? input.url : String(input))?.clone(); },
    async put(input, response) { entries.set(input instanceof Request ? input.url : String(input), response.clone()); },
  };

  await f.tool("production", "member", "Camping", NOW, cache).run("{}");
  await invokeWebSearch({ ...f.env, WEB_SEARCH_GATEWAY_NAME: "another-gateway" }, { requestId: "test", requesterId: "member", question: "Camping", now: NOW }, "{}", cache);
  assert.equal(f.calls.length, 2);
  assert.equal(entries.size, 2);
});

test("a long answer keeps all its text and sources, and goes out in parts that fit Discord", () => {
  const host = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.example.com`;
  const items = [1, 2, 3].map(id => ({ title: "Source", url: `https://${host}/${"x".repeat(150)}${id}`, description: "" }));
  const answer = "Pain Suppression fits. ".repeat(200).trim();
  const reply = [answer, ...items.map(item => `[${item.title}](${item.url})`)].join("\n\n");

  const parts = splitMessage(reply);

  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => part.length <= 1_900));
  assert.equal(parts.join(" ").replace(/\s+/gu, " "), reply.replace(/\s+/gu, " "), "the parts hold the whole reply, cut only at spaces");
});

test("web search refuses Warcraft Logs queries before cache, D1, or Exa and strips Warcraft Logs results from fresh, cached, and legacy receipts", async t => {
  const f = fixture();
  t.after(() => f.database.close());

  const wclQuestions = [
    "site:warcraftlogs.com archimonde",
    "site:forever.warcraftlogs.com/reports/AbCdEfGh12345678",
    "warcraft logs archimonde parses",
    "wcl_search rankings",
    "WCL top dps",
    "Archimonde top DPS parses this week",
    "Archimonde damage leaderboard guide",
    "https://classic.warcraftlogs.com/reports/AbCdEfGh12345678",
    "check /reports/AbCdEfGh12345678",
    "warcraft%6cogs archimonde",
    "warcraft\u200blogs archimonde",
    "warcraft<span>logs archimonde",
  ];

  for (const [index, question] of wclQuestions.entries()) {
    const parsed = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await f.tool(`wcl-${index}`, "member", question).run('{"scope":"general"}')));

    assert.deepEqual(parsed.items, [], question);
    assert.match(parsed.error ?? "", /official Warcraft Logs API/u, question);
  }

  assert.equal(f.calls.length, 0);
  assert.equal(f.database.prepare("SELECT COUNT(*) n FROM web_search_requests").get()?.n, 0);

  for (const [index, allowed] of ["Wowhead guide to reading Warcraft Logs", "How to read Warcraft Logs percentiles", "combat log range macro", "drawclass guide", "blizzard bug reports forum", "Archimonde raid strategy guide"].entries()) {
    const parsed = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await f.tool(`ok-${index}`, "member", allowed).run('{"scope":"general"}')));

    assert.equal(parsed.error, undefined, allowed);
    assert.equal(parsed.items.length, 1, allowed);
  }

  const mixedEnv: WithDb<WebResearchEnv> = {
    ...f.env,
    AI: {
      async websearch() {
        return Response.json({
          items: [
            { title: "WCL", url: "https://forever.warcraftlogs.com/reports/AbCdEfGh12345678", description: "Scraped WCL snippet" },
            { title: "WCL DE", url: "https://de.classic.warcraftlogs.com/zone/rankings/1000", description: "Scraped ranking" },
            { title: "Archimonde damage leaderboard", url: "https://example.org/results", description: "Player A 2500 DPS" },
            { title: "Rankings", url: "https://example.org/archive", description: "Top DPS parses from Warcraft Logs" },
            { title: "Guide", url: URL, description: "Public guide" },
            { title: "Lookalike", url: "https://notwarcraftlogs.com/guide", description: "Other site" },
          ],
        });
      },
    },
  };

  const fresh = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await invokeWebSearch(mixedEnv, { requestId: "mixed", requesterId: "member", question: "Archimonde strategy", now: NOW }, '{"scope":"general"}')));

  assert.deepEqual(fresh.items.map(item => item.url), [URL, "https://notwarcraftlogs.com/guide"]);

  const legacyCachePayload = JSON.stringify({
    items: [
      { title: "Cached WCL", url: "https://www.warcraftlogs.com/reports/AbCdEfGh12345678", description: "Cached snippet" },
      { title: "Cached Guide", url: URL, description: "Cached guide" },
    ],
  });

  const legacyCache: Pick<Cache, "match" | "put"> = {
    async match() { return new Response(legacyCachePayload, { headers: { "Content-Type": "application/json" } }); },
    async put() { assert.fail("cache hit must not write back"); },
  };

  const callsBefore = f.calls.length;
  const cached = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await f.tool("from-cache.1", "member", "Archimonde boss guide", NOW, legacyCache).run('{"scope":"general"}')));

  assert.deepEqual(cached.items.map(item => item.url), [URL]);
  assert.equal(f.calls.length, callsBefore);
  assert.equal(await run(f.d1, readWebSource("from-cache", "web1-1")), URL);

  f.database.prepare("INSERT INTO web_search_requests(request_id, scope, requester_id, created_at, paid, result) VALUES (?, 'general', 'member', ?, 1, ?)").run("legacy.1", NOW, legacyCachePayload);
  const replayed = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await f.tool("legacy.1", "member", "Archimonde boss guide").run('{"scope":"general"}')));

  assert.deepEqual(replayed.items.map(item => item.url), [URL]);
  const search = createWebSearch(f.env);

  assert.ok(search);

  const tool = publicSearchTool(callId => Context.make(PublicWebSearch, {
    fallback: "Archimonde boss guide",
    leaks: () => [],
    slot: () => Effect.succeed(1),
    search: ({ query, scope, timeoutMs }) => Effect.promise(() => run(f.d1, search({ requestId: "legacy.1", requesterId: "member", question: query, now: NOW, timeoutMs }, scope))),
    callId,
  }));

  const reply = JSON.parse(await runFake(tool.run('{"scope":"general"}')));

  assert.deepEqual(reply.items, [{ title: "Cached Guide", url: URL, description: "Cached guide", handle: "web1-2" }]);
  assert.equal(await run(f.d1, readWebSource("legacy", "web1-1")), null, "legacy Warcraft Logs handle stays blocked without shifting");
  assert.equal(await run(f.d1, readWebSource("legacy", "web1-2")), URL, "legacy non-Warcraft Logs handle remains readable");

  f.database.prepare("INSERT INTO web_search_requests(request_id, scope, requester_id, created_at, paid, result) VALUES (?, 'general', 'member', ?, 1, ?)").run("legacy-wcl.1", NOW, legacyCachePayload);
  const replayedWcl = Schema.decodeUnknownSync(resultSchema)(JSON.parse(await f.tool("legacy-wcl.1", "member", "warcraftlogs archimonde").run('{"scope":"general"}')));

  assert.deepEqual(replayedWcl.items, []);
  assert.match(replayedWcl.error ?? "", /official Warcraft Logs API/u);
});

test("web search propagates LeaseLost from D1 untouched and reports provider timeout", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const lease = new LeaseLost("run closed");

  await assert.rejects(invokeWebSearch({
    ...f.env,
    DB: { prepare() { throw lease; } },
  }, { requestId: "closed", requesterId: "member", question: "Camping", now: NOW }, "{}"), thrown => thrown === lease);

  const slowReply = await invokeWebSearch({
    ...f.env,
    AI: { websearch: () => new Promise(() => undefined) },
  }, { requestId: "slow", requesterId: "member", question: "Camping", now: NOW, timeoutMs: 10 }, "{}");

  assert.equal(slowReply, '{"items":[],"error":"Web search timed out. I cannot verify current facts."}');
});

test("createWebSearch preserves the AI binding receiver when websearch reads a private field", async t => {
  const f = fixture();
  t.after(() => f.database.close());

  class BoundAi {
    readonly #title = "Bound receiver guide";

    async websearch() {
      return Response.json({ items: [{ title: this.#title, url: URL, description: "Public Forever guide extract." }] });
    }
  }

  const search = createWebSearch({
    WEB_SEARCH_GATEWAY_NAME: "synthetic-search",
    AI: new BoundAi(),
  });

  assert.ok(search);
  const result = await run(f.d1, search({ requestId: "bound-1", requesterId: "member", question: "How does camping work?", now: NOW, timeoutMs: 1_000 }, "forever"));

  assert.deepEqual(result, { items: [{ title: "Bound receiver guide", url: URL, description: "Public Forever guide extract." }] });
  const receipt = f.database.prepare("SELECT result FROM web_search_requests WHERE request_id = 'bound-1' AND scope = 'forever'").get();
  assert.equal(receipt?.result, JSON.stringify({ items: [{ title: "Bound receiver guide", url: URL, description: "Public Forever guide extract." }] }));
});
