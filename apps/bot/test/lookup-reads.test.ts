
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { gzipSync } from "node:zlib";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { foreverNewsTool } from "../src/agent-forever-news.ts";
import { run, type WithDb, runPure } from "./run-effect.ts";

import { AuctionTableCache, createAuctionTableCache, readAhPrice, readCraftCost } from "../src/auction-house.ts";
import { GameLookupCache, createGameLookupCache, gameLookupTool, recipeMaterialsTool } from "../src/game-lookup.ts";
import { readGoogleSheet } from "../src/google-sheet.ts";
import { createWebSearch, type WebResearchEnv } from "../src/web-research.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { CALCULATOR_GID, RESTO_ID, SAMPLE_ID, SHEETS, fakeGoogle } from "./google-sheets-fixture.ts";
import { effectTools, present } from "./bound-tools.ts";

const REAGENTS = '<b>Flask</b><br>Reagents:<br><div><a href="/forever/item=13513">Black Lotus</a>&nbsp;(10)</div>';

function wowhead(options: { readonly fail?: () => boolean } = {}) {
  const calls: string[] = [];

  const transport: typeof fetch = async input => {
    const url = new URL(String(input));
    calls.push(url.href);

    if (options.fail?.() === true) return new Response(null, { status: 403 });

    if (url.pathname.endsWith("/suggestions-template")) {
      const name = url.searchParams.get("q") ?? "";

      return Response.json({ results: [{ type: 6, id: 17626, name, pinBreadcrumb: ["Abilities"] }, { type: 3, id: 13510, name }] });
    }

    return Response.json({ tooltip: REAGENTS });
  };

  return { calls, transport };
}

test("one search and one tooltip are asked once, whichever tool asks for them", async () => {
  const wow = wowhead();
  const cache = createGameLookupCache();
  await runPure(gameLookupTool(wow.transport, cache).run('{"name":"Flask of the Titans","kind":"any"}'));
  const used = wow.calls.length;
  await runPure(gameLookupTool(wow.transport, cache).run('{"name":"Flask of the Titans","kind":"item"}'));
  const recipes = await runPure(Effect.provideService(recipeMaterialsTool(wow.transport), GameLookupCache, cache));
  await runPure(effectTools({ prepare: () => { throw new Error("no db"); } }, recipes).run('{"recipe":"Flask of the Titans"}'));

  assert.equal(used, 3, "one search and the two tooltips");
  assert.equal(wow.calls.length, used, "the other kind and the materials ask nothing new");
});

test("two calls in one tool share a search, but separate requests do not share pending reads", async () => {
  const wow = wowhead();
  const other = wowhead();
  const tool = gameLookupTool(wow.transport);
  const args = '{"name":"Flask of the Titans"}';
  await Promise.all([runPure(tool.run(args)), runPure(tool.run(args)), runPure(gameLookupTool(other.transport).run(args))]);

  assert.equal(wow.calls.filter(url => url.includes("suggestions-template")).length, 1);
  assert.equal(other.calls.filter(url => url.includes("suggestions-template")).length, 1);
});

test("a failed request is not kept, so the next call asks again", async () => {
  let blocked = true;
  const wow = wowhead({ fail: () => blocked });
  assert.match(await runPure(gameLookupTool(wow.transport).run('{"name":"Innervate"}')), /unavailable/u);
  blocked = false;
  const answer = Schema.decodeUnknownSync(Schema.Struct({ matches: Schema.Array(Schema.Unknown) }))(JSON.parse(await runPure(gameLookupTool(wow.transport).run('{"name":"Innervate"}'))));

  assert.equal(answer.matches.length, 2);
});

const NOW = "2026-12-07T15:30:00.000Z";

const SYNCED = "2026-12-07T15:00:00.000Z";

const price = (id: number) => [id, "commodity", 100, 120, 5, 2, SYNCED, SYNCED];

function priceFixture() {
  const { database, d1 } = openMigratedDatabase();
  const bucket = new MemoryAuctionBucket();

  const publish = (version: string, ids: number[]) => {
    bucket.objects.set(`${version}/current`, { data: gzipSync(JSON.stringify(ids.map(price))), uploaded: new Date(SYNCED) });
    database.prepare("UPDATE ah_sync_state SET last_synced_at = ?, snapshot_version = ?").run(SYNCED, version);
  };

  return { database, bucket, publish, env: { DB: d1, AH_FILES: bucket, BLIZZARD_CLIENT_ID: "id", BLIZZARD_CLIENT_SECRET: "secret" } };
}

test("the price table of a version is read once, and a new version is read again", async t => {
  const f = priceFixture();
  t.after(() => f.database.close());
  f.publish("v1", [13510]);
  const never: typeof fetch = async () => { throw new Error("an id needs no search"); };

  const tableCache = createAuctionTableCache();

  for (let read = 0; read < 3; read++) assert.equal((await run(f.env, Effect.provideService(readAhPrice(f.env, never, 13510), AuctionTableCache, tableCache))).status, "ok");
  assert.equal(f.bucket.gets, 1);

  f.publish("v2", []);
  assert.equal((await run(f.env, Effect.provideService(readAhPrice(f.env, never, 13510), AuctionTableCache, tableCache))).status, "not_listed");
  assert.equal(f.bucket.gets, 2);
});

test("a price table that cannot be read is not kept", async t => {
  const f = priceFixture();
  t.after(() => f.database.close());
  f.publish("v1", [13510]);
  const never: typeof fetch = async () => { throw new Error("an id needs no search"); };

  const tableCache = createAuctionTableCache();

  const objects = new Map(f.bucket.objects);
  f.bucket.objects.delete("v1/current");
  assert.equal((await run(f.env, Effect.provideService(readAhPrice(f.env, never, 13510), AuctionTableCache, tableCache))).status, "snapshot_unavailable");

  for (const [key, object] of objects) f.bucket.objects.set(key, object);
  assert.equal((await run(f.env, Effect.provideService(readAhPrice(f.env, never, 13510), AuctionTableCache, tableCache))).status, "ok");
});

test("two requests read the same price table independently until it is cached", async t => {
  const f = priceFixture();
  t.after(() => f.database.close());
  f.publish("v1", [13510]);
  const results = await Promise.all([run(f.env, readAhPrice(f.env, fetch, 13510)), run(f.env, readAhPrice(f.env, fetch, 13510))]);
  assert.deepEqual(results.map(result => result.status), ["ok", "ok"]);
  assert.equal(f.bucket.gets, 2);
});

test("price and craft lookups skip Wowhead when no snapshot exists", async t => {
  const f = priceFixture();
  t.after(() => f.database.close());
  const wow = wowhead();

  assert.equal((await run(f.env, readAhPrice(f.env, wow.transport, "Flask of the Titans"))).status, "no_data_yet");
  assert.equal((await run(f.env, readCraftCost(f.env, wow.transport, "Flask of the Titans"))).status, "no_data_yet");
  assert.equal((await run(f.env, readAhPrice({ AH_FILES: f.bucket }, wow.transport, "Flask of the Titans"))).status, "disabled");
  assert.deepEqual(wow.calls, []);
});

test("a result from the shared cache is saved with its receipt in one write", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const entries = new Map<string, Response>();
  let providerCalls = 0;

  const env: WithDb<WebResearchEnv> = {
    DB: d1,
    WEB_SEARCH_GATEWAY_NAME: "synthetic",
    AI: { async websearch() {
      providerCalls++;

      return Response.json({ items: [{ title: "Camping", url: "https://www.wowhead.com/forever/guide/camping", description: "Guide." }] });
    } },
  };

  const cache: Pick<Cache, "match" | "put"> = {
    async match(input) { return entries.get(input instanceof Request ? input.url : String(input))?.clone(); },
    async put(input, response) { entries.set(input instanceof Request ? input.url : String(input), response.clone()); },
  };

  const search = present(createWebSearch(env, cache));
  const ask = async (id: string) => JSON.stringify(await run(env, search({ requestId: id, requesterId: "member", question: "How does camping work?", now: NOW, timeoutMs: 1_000 }, "forever")));

  const first = await ask("one");
  const second = await ask("two");

  assert.equal(second, first);
  assert.equal(providerCalls, 1);
  assert.equal(database.prepare("SELECT result FROM web_search_requests WHERE request_id = 'two'").get()?.result, first);
  assert.equal(await ask("two"), first, "the receipt replays");
});

test("the excerpt of a news item is limited to 400 complete Unicode code points", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const insert = database.prepare("INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'posted', ?)");
  const at = "2026-12-07T12:00:00Z";
  const emoji = `${"a".repeat(399)}😀${"b".repeat(100)}`;
  insert.run("1", "Emoji", "Lead.", emoji, "https://example.test/1", at, at);
  insert.run("2", "Lead only", "Only the lead.", "", "https://example.test/2", at, at);
  insert.run("3", "Long", "Lead.", "x".repeat(50_000), "https://example.test/3", at, at);

  const tool = effectTools(d1, foreverNewsTool(NOW));
  const result = Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(Schema.Struct({ title: Schema.String, excerpt: Schema.String })) }))(JSON.parse(await runPure(tool.run("{}"))));
  const excerpt = (title: string) => result.items.find(item => item.title === title)?.excerpt;

  assert.equal(excerpt("Emoji"), `${"a".repeat(399)}😀`);
  assert.equal(excerpt("Lead only"), "Only the lead.");
  assert.equal(excerpt("Long"), "x".repeat(400));
});

function slowGoogle() {
  const google = fakeGoogle();
  const started: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    started.push(new URL(String(input)).pathname.split("/").at(-1) ?? "");
    await new Promise(resolve => setTimeout(resolve, 20));

    return google.transport(input, init);
  };

  return { transport, started, calls: google.calls };
}

test("a link that names its tab starts the tab read with the tab list, and reads the same tab", async () => {
  const slow = slowGoogle();
  const read = await readGoogleSheet(slow.transport, { id: RESTO_ID, gid: CALCULATOR_GID }, undefined);

  assert.ok(read.kind === "tab");
  assert.equal(read.gid, CALCULATOR_GID);
  assert.equal(read.name, "Calculator");
  assert.deepEqual(slow.started.slice(0, 2).sort(), ["export", "htmlview"], "both start before either ends");
});

test("a link to a tab that is not listed, on a sheet with one tab, reads the one tab", async () => {
  const google = fakeGoogle({ one: { ...SHEETS[SAMPLE_ID], tabs: { 0: "Name,Role\nAna,Tank", 77: "Wrong,Tab" } } });
  const read = await readGoogleSheet(google.transport, { id: "one", gid: "77" }, undefined);

  assert.ok(read.kind === "tab");
  assert.equal(read.gid, "0");
  assert.match(read.file.text, /Ana,Tank/u);
});
