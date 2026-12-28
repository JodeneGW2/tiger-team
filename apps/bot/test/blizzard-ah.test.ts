import { gzipSync, gunzipSync } from "node:zlib";
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { AuctionTableCache, createAuctionTableCache, readAhPrice } from "../src/auction-house.ts";
import { AuctionSnapshotError } from "../src/capabilities/auction.ts";
import { AH_HISTORY_WINDOWS } from "../src/capabilities/auction-contracts.ts";
import { aggregateAuctions, ahConfig, runAuctionHouseSync } from "../src/blizzard-ah-client.ts";
import { run } from "./run-effect.ts";

import { snapshotCurrent, snapshotHistory, stageAuctionSnapshot } from "../src/auction-snapshot.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { failureCode } from "../src/background-failures.ts";

const SECRETS = { BLIZZARD_CLIENT_ID: "client-id-fixture", BLIZZARD_CLIENT_SECRET: "client-secret-fixture" } as const;

const HOUR = 3_600_000;

const T0 = Date.parse("2026-12-07T14:00:00Z");

const iso = (ms: number) => new Date(ms).toISOString();

type Rows = readonly object[];

class FakeBlizzard {
  readonly calls: { readonly url: string; readonly headers: Headers; readonly redirect: RequestRedirect | undefined }[] = [];
  items: Rows = [];
  itemsAnswer: "not_found" | "broken_stream" | null = null;
  commodities: Rows | "missing" = [];
  index = { auctions: [{ id: 111, name: "Alliance Auction House" }, { id: 222, name: "Horde Auction House" }] };
  tokenCalls = 0;
  failItems = false;
  lastModified = "Sun, 07 Dec 2026 14:00:00 GMT";

  readonly fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    this.calls.push({ url, headers, redirect: init?.redirect });

    if (url === "https://oauth.battle.net/token") {
      this.tokenCalls++;

      return Response.json({ access_token: `token-${this.tokenCalls}`, expires_in: 86_400 });
    }

    assert.ok(url.startsWith("https://us.api.blizzard.com/data/wow/ruleset/2/auctions/"), `unexpected call: ${url}`);
    assert.ok(url.includes("namespace=dynamic-forever-us"));

    if (url.includes("/index?")) return Response.json(this.index);

    if (this.failItems) return new Response("boom with secret-looking text", { status: 500 });
    const modified = headers.get("if-modified-since") === this.lastModified;

    if (url.includes("/222/commodities?")) {
      if (this.commodities === "missing") return new Response(null, { status: 404 });

      return modified ? new Response(null, { status: 304 }) : Response.json({ auctions: this.commodities }, { headers: { "last-modified": this.lastModified } });
    }

    if (url.includes("/222?") && this.itemsAnswer === "not_found") return new Response(null, { status: 404 });

    if (url.includes("/222?") && this.itemsAnswer === "broken_stream") {
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('{"auctions":[')); controller.error(new Error("connection reset with secret-looking text")); } }), { status: 200 });
    }

    if (url.includes("/222?")) return modified ? new Response(null, { status: 304 }) : Response.json({ auctions: this.items }, { headers: { "last-modified": this.lastModified } });

    throw new Error(`unexpected call: ${url}`);
  };
}

const commodity = (id: number, quantity: number, unit_price: number) => ({ id: id * 10 + quantity, item: { id }, quantity, unit_price });

const stack = (id: number, quantity: number, buyout: number, bid = 1) => ({ id: id * 100 + quantity, item: { id }, quantity, bid, buyout });

function start() {
  const { database, d1 } = openMigratedDatabase();

  return { database, db: d1, env: { ...SECRETS, DB: d1, AH_FILES: new MemoryAuctionBucket() } };
}

function activeVersion(database: ReturnType<typeof start>["database"]) {
  return Schema.decodeUnknownSync(Schema.NullOr(Schema.String))(database.prepare("SELECT snapshot_version FROM ah_sync_state WHERE id = 1").get()?.snapshot_version);
}

async function current(database: ReturnType<typeof start>["database"], bucket: MemoryAuctionBucket) {
  const version = activeVersion(database);

  if (version === null) return [];
  const prices = await snapshotCurrent(bucket, version);

  return [...prices.values()].sort((left, right) => left.item_id - right.item_id);
}

test("the feature is off without both credentials, and the defaults are US and Normal", () => {
  assert.equal(ahConfig({}), null);
  assert.equal(ahConfig({ BLIZZARD_CLIENT_ID: "x" }), null);
  assert.equal(ahConfig({ ...SECRETS, BLIZZARD_CLIENT_SECRET: " " }), null);
  assert.deepEqual(ahConfig(SECRETS), { clientId: "client-id-fixture", clientSecret: "client-secret-fixture", region: "us", rulesetId: 2, auctionHouseId: null });
  assert.equal(ahConfig({ ...SECRETS, BLIZZARD_REGION: "eu", BLIZZARD_FOREVER_RULESET_ID: "7", BLIZZARD_FOREVER_AH_ID: "55" })?.auctionHouseId, 55);
  assert.equal(ahConfig({ ...SECRETS, BLIZZARD_REGION: "evil.example.com/" })?.region, "us", "a region outside the list falls back to us");
});

test("aggregation: low price, quantity-weighted median, stack buyout per unit, and no bid-only auctions", () => {
  const rows = [
    { item: { id: 1 }, quantity: 10, unit_price: 500 },
    { item: { id: 1 }, quantity: 1, unit_price: 100 },
    { item: { id: 1 }, quantity: 10, unit_price: 900 },
    { item: { id: 2 }, quantity: 4, buyout: 4_001 },
    { item: { id: 2 }, quantity: 1, buyout: 2_000 },
    { item: { id: 3 }, quantity: 1, buyout: 0 },
    { item: { id: 3 }, quantity: 1 },
  ];

  const prices = aggregateAuctions(rows, "item");

  assert.deepEqual(prices.get(1), { kind: "item", minPrice: 100, medianPrice: 500, quantity: 21, listings: 3 });
  assert.deepEqual(prices.get(2), { kind: "item", minPrice: 1_000, medianPrice: 1_000, quantity: 5, listings: 2 }, "4001 for 4 is 1000 a unit");
  assert.equal(prices.has(3), false, "an auction with no buyout and no unit price is skipped");
});

test("the sync finds the Horde house, reads both feeds with a Bearer token and a fixed host, and keeps the prices and the history", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const fake = new FakeBlizzard();
  fake.commodities = [commodity(8846, 20, 150), commodity(8846, 5, 300), commodity(3371, 100, 25)];
  fake.items = [stack(19019, 1, 5_000_000), { id: 1, item: { id: 17635 }, quantity: 1, bid: 10 }];

  await run(env, runAuctionHouseSync(env, iso(T0), fake.fetch, () => T0));

  assert.ok(fake.calls.every(call => call.redirect === "manual"));
  assert.ok(fake.calls.every(call => ["oauth.battle.net", "us.api.blizzard.com"].includes(new URL(call.url).host)));
  assert.equal(fake.calls[0]?.headers.get("authorization"), `Basic ${btoa("client-id-fixture:client-secret-fixture")}`);
  assert.ok(fake.calls.slice(1).every(call => call.headers.get("authorization") === "Bearer token-1" && call.headers.get("accept-encoding") === "gzip"));
  assert.equal(fake.tokenCalls, 1, "one token serves every call");

  assert.deepEqual((await current(database, env.AH_FILES)).map(({ item_id, kind, minPrice, medianPrice, quantity, listings }) => ({ item_id, kind, minPrice, medianPrice, quantity, listings })), [
    { item_id: 3371, kind: "commodity", minPrice: 25, medianPrice: 25, quantity: 100, listings: 1 },
    { item_id: 8846, kind: "commodity", minPrice: 150, medianPrice: 150, quantity: 25, listings: 2 },
    { item_id: 19019, kind: "item", minPrice: 5_000_000, medianPrice: 5_000_000, quantity: 1, listings: 1 },
  ]);

  const state = Schema.decodeUnknownSync(Schema.Struct({ last_slot: Schema.Finite, auction_house_id: Schema.Finite, ruleset_id: Schema.Finite, last_synced_at: Schema.String, auctions_last_modified: Schema.String, lease_token: Schema.Null, snapshot_cutover: Schema.Null }))(database.prepare("SELECT * FROM ah_sync_state WHERE id = 1").get());

  assert.deepEqual([state.last_slot, state.auction_house_id, state.ruleset_id, state.last_synced_at, state.auctions_last_modified], [Math.floor(T0 / HOUR), 222, 2, iso(T0), fake.lastModified]);
  const version = activeVersion(database);
  assert.ok(version);

  for (const [id, min, quantity] of [[3371, 25, 100], [8846, 150, 25], [19019, 5_000_000, 1]] as const) {
    assert.deepEqual(await snapshotHistory(env.AH_FILES, version, id, "hourly"), [[Math.floor(T0 / HOUR), min, min, quantity]]);
    assert.deepEqual(await snapshotHistory(env.AH_FILES, version, id, "daily"), [[Math.floor(T0 / (24 * HOUR)), min, min, quantity]]);
  }
});

test("one sync for each hour: a second run in the same hour makes no call, and the lease blocks an overlapping run", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const fake = new FakeBlizzard();
  fake.commodities = [commodity(3371, 10, 25)];

  await run(env, runAuctionHouseSync(env, iso(T0), fake.fetch, () => T0));
  const calls = fake.calls.length;
  await run(env, runAuctionHouseSync(env, iso(T0 + 600_000), fake.fetch, () => T0 + 600_000));

  assert.equal(fake.calls.length, calls);

  database.prepare("UPDATE ah_sync_state SET last_slot = 0, lease_token = 'other', lease_until = ?").run(T0 + HOUR + 60_000);
  await run(env, runAuctionHouseSync(env, iso(T0 + HOUR), fake.fetch, () => T0 + HOUR));

  assert.equal(fake.calls.length, calls, "a live lease stops the run");
});

test("a later hour sends If-Modified-Since, accepts 304 and keeps the rows, and a changed price adds a history row", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const fake = new FakeBlizzard();
  fake.commodities = [commodity(3371, 10, 25)];
  fake.items = [stack(19019, 1, 1_000)];

  await run(env, runAuctionHouseSync(env, iso(T0), fake.fetch, () => T0));
  const before = await current(database, env.AH_FILES);
  await run(env, runAuctionHouseSync(env, iso(T0 + HOUR), fake.fetch, () => T0 + HOUR));

  assert.deepEqual(await current(database, env.AH_FILES), before, "304 on both feeds changes no row");
  assert.equal(fake.calls.at(-1)?.headers.get("if-modified-since"), fake.lastModified);
  assert.equal(database.prepare("SELECT last_slot FROM ah_sync_state").get()?.last_slot, Math.floor((T0 + HOUR) / HOUR));

  fake.lastModified = "Sun, 07 Dec 2026 16:00:00 GMT";
  fake.commodities = [commodity(3371, 10, 40)];
  fake.items = [];
  await run(env, runAuctionHouseSync(env, iso(T0 + 2 * HOUR), fake.fetch, () => T0 + 2 * HOUR));

  assert.deepEqual((await current(database, env.AH_FILES)).map(row => [row.item_id, row.minPrice]), [[3371, 40]], "the item with no listing is gone");
  const version = activeVersion(database);
  assert.ok(version);
  assert.deepEqual((await snapshotHistory(env.AH_FILES, version, 3371, "hourly")).map(([, min]) => min), [25, 40]);
  assert.deepEqual((await snapshotHistory(env.AH_FILES, version, 3371, "daily")).map(([, min]) => min), [25], "the day keeps its lowest price");
});

test("a 404 on the commodity feed is not a failure, and an explicit house id skips the index", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const fake = new FakeBlizzard();
  fake.commodities = "missing";
  fake.items = [stack(19019, 1, 7_000)];

  await run(env, runAuctionHouseSync({ ...env, BLIZZARD_FOREVER_AH_ID: "222" }, iso(T0), fake.fetch, () => T0));

  assert.equal(fake.calls.some(call => call.url.includes("/index?")), false);
  assert.deepEqual((await current(database, env.AH_FILES)).map(row => row.item_id), [19019]);
});

test("a provider failure waits ten minutes, keeps the old prices and raises nothing; the logs hold no provider text", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const fake = new FakeBlizzard();
  fake.commodities = [commodity(3371, 10, 25)];
  await run(env, runAuctionHouseSync(env, iso(T0), fake.fetch, () => T0));
  const before = await current(database, env.AH_FILES);
  const logs: string[] = [];
  t.mock.method(console, "warn", (line: string) => { logs.push(line); });

  fake.failItems = true;
  fake.lastModified = "changed";
  await run(env, runAuctionHouseSync(env, iso(T0 + HOUR), fake.fetch, () => T0 + HOUR));

  assert.deepEqual(await current(database, env.AH_FILES), before);
  assert.equal(database.prepare("SELECT retry_at FROM ah_sync_state").get()?.retry_at, T0 + HOUR + 600_000);
  assert.equal(database.prepare("SELECT lease_token FROM ah_sync_state").get()?.lease_token, null);
  assert.deepEqual(logs.map(line => JSON.parse(line)), [{ event: "auction_house_sync", outcome: "failed", failure: "http_5xx" }]);
  assert.doesNotMatch(logs.join(""), /secret|boom|token/u);

  fake.failItems = false;
  const calls = fake.calls.length;
  await run(env, runAuctionHouseSync(env, iso(T0 + HOUR + 300_000), fake.fetch, () => T0 + HOUR + 300_000));
  assert.equal(fake.calls.length, calls, "the wait has not ended");
  await run(env, runAuctionHouseSync(env, iso(T0 + HOUR + 700_000), fake.fetch, () => T0 + HOUR + 700_000));
  assert.ok(fake.calls.length > calls, "after the wait it tries again");
});

test("without credentials the sync does nothing, and a redirect is a failure that sends the token nowhere", async t => {
  const { database, env, db } = start();
  t.after(() => database.close());
  const fake = new FakeBlizzard();

  await run(db, runAuctionHouseSync({ AH_FILES: env.AH_FILES }, iso(T0), fake.fetch, () => T0));
  assert.equal(fake.calls.length, 0);

  const calls: string[] = [];
  t.mock.method(console, "warn", () => undefined);

  await run(env, runAuctionHouseSync(env, iso(T0), async input => {
    calls.push(String(input));

    return String(input).includes("oauth") ? Response.json({ access_token: "t", expires_in: 100 }) : new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
  }, () => T0));

  assert.ok(calls.every(url => !url.includes("evil.example")), "the redirect is not followed");
  assert.deepEqual(await current(database, env.AH_FILES), []);
});

function snapshot(database: ReturnType<typeof start>["database"]) {
  return database.prepare("SELECT snapshot_version, last_slot, last_synced_at, auctions_last_modified, commodities_last_modified FROM ah_sync_state WHERE id = 1").get();
}

test("a 404 on the item feed is a failure: nothing is wiped, the hour is not marked as synced, and the sync tries again", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const fake = new FakeBlizzard();
  fake.commodities = [commodity(3371, 10, 25)];
  fake.items = [stack(19019, 1, 1_000)];
  await run(env, runAuctionHouseSync(env, iso(T0), fake.fetch, () => T0));
  const before = snapshot(database);
  const logs: string[] = [];
  t.mock.method(console, "warn", (line: string) => { logs.push(line); });

  fake.itemsAnswer = "not_found";
  fake.lastModified = "changed";
  await run(env, runAuctionHouseSync(env, iso(T0 + HOUR), fake.fetch, () => T0 + HOUR));

  assert.deepEqual(snapshot(database), before, "the old rows stay, and last_slot and last_synced_at do not move");
  assert.equal(database.prepare("SELECT retry_at FROM ah_sync_state").get()?.retry_at, T0 + HOUR + 600_000);
  assert.deepEqual(logs.map(line => JSON.parse(line)), [{ event: "auction_house_sync", outcome: "failed", failure: "http_4xx" }]);

  fake.itemsAnswer = null;
  await run(env, runAuctionHouseSync(env, iso(T0 + HOUR + 700_000), fake.fetch, () => T0 + HOUR + 700_000));
  assert.equal(database.prepare("SELECT last_slot FROM ah_sync_state").get()?.last_slot, Math.floor((T0 + HOUR) / HOUR));
});

test("a stream that breaks in the middle of a reply is a failure that never escapes the sync", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const fake = new FakeBlizzard();
  fake.commodities = [commodity(3371, 10, 25)];
  await run(env, runAuctionHouseSync(env, iso(T0), fake.fetch, () => T0));
  const before = snapshot(database);
  const logs: string[] = [];
  t.mock.method(console, "warn", (line: string) => { logs.push(line); });

  fake.itemsAnswer = "broken_stream";
  fake.lastModified = "changed";
  await run(env, runAuctionHouseSync(env, iso(T0 + HOUR), fake.fetch, () => T0 + HOUR));

  assert.deepEqual(snapshot(database), before);
  assert.deepEqual(logs.map(line => JSON.parse(line)), [{ event: "auction_house_sync", outcome: "failed", failure: "network" }]);
  assert.doesNotMatch(logs.join(""), /secret|reset/u);
  assert.equal(database.prepare("SELECT lease_token FROM ah_sync_state").get()?.lease_token, null);
});

test("an explicit house id is kept in D1, so the next hour sends If-Modified-Since", async t => {
  const { database, env: configured } = start();
  t.after(() => database.close());
  const fake = new FakeBlizzard();
  fake.commodities = [commodity(3371, 10, 25)];
  fake.items = [stack(19019, 1, 7_000)];
  const env = { ...configured, BLIZZARD_FOREVER_AH_ID: "222" };

  await run(env, runAuctionHouseSync(env, iso(T0), fake.fetch, () => T0));
  assert.deepEqual({ ...database.prepare("SELECT ruleset_id, auction_house_id FROM ah_sync_state").get() }, { ruleset_id: 2, auction_house_id: 222 });
  const before = await current(database, env.AH_FILES);

  await run(env, runAuctionHouseSync(env, iso(T0 + HOUR), fake.fetch, () => T0 + HOUR));

  const feeds = fake.calls.slice(-2);
  assert.equal(feeds.length, 2);
  assert.ok(feeds.every(call => call.headers.get("if-modified-since") === fake.lastModified));
  assert.deepEqual(await current(database, env.AH_FILES), before);
});

test("an item feed that is read while the commodity feed is not modified leaves the commodity rows alone", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const fake = new FakeBlizzard();
  fake.commodities = [commodity(3371, 10, 25)];
  fake.items = [stack(19019, 1, 1_000)];
  await run(env, runAuctionHouseSync(env, iso(T0), fake.fetch, () => T0));

  const commodityRows = fake.fetch;
  let itemsChanged = false;

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.includes("/222?") && new Headers(init?.headers).has("if-modified-since")) {
      itemsChanged = true;

      return Response.json({ auctions: [stack(19019, 1, 2_000), stack(3371, 1, 999_999)] }, { headers: { "last-modified": "Sun, 07 Dec 2026 15:00:00 GMT" } });
    }

    return commodityRows(input, init);
  };

  await run(env, runAuctionHouseSync(env, iso(T0 + HOUR), transport, () => T0 + HOUR));

  assert.ok(itemsChanged);
  assert.deepEqual((await current(database, env.AH_FILES)).map(({ item_id, kind, minPrice }) => ({ item_id, kind, minPrice })), [
    { item_id: 3371, kind: "commodity", minPrice: 25 },
    { item_id: 19019, kind: "item", minPrice: 2_000 },
  ]);
});

test("the first snapshot fetches both feeds even if the database has old validators", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const fake = new FakeBlizzard();
  fake.items = [stack(17, 2, 100)];
  fake.commodities = [commodity(529, 3, 77)];
  database.prepare("UPDATE ah_sync_state SET ruleset_id = 2, auction_house_id = 222, auctions_last_modified = ?, commodities_last_modified = ?, last_synced_at = ?")
    .run(fake.lastModified, fake.lastModified, iso(T0 - HOUR));

  await run(env, runAuctionHouseSync(env, iso(T0), fake.fetch, () => T0));
  assert.ok(fake.calls.slice(-2).every(call => !call.headers.has("if-modified-since")));
  assert.deepEqual((await current(database, env.AH_FILES)).map(row => row.item_id), [17, 529]);
});

test("a snapshot sync writes only the lease and version to D1 and prunes old history in R2", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const bucket = env.AH_FILES;
  const fake = new FakeBlizzard();
  const total = () => Number(database.prepare("SELECT total_changes() AS n").get()?.n);

  for (const offset of [0, 24 * 16, 24 * 92]) {
    const time = T0 + offset * HOUR;
    bucket.now = time;
    fake.lastModified = new Date(time).toUTCString();
    fake.commodities = [commodity(529, 3, 77 + offset)];
    const before = total();
    const puts = bucket.puts;
    const gets = bucket.gets;

    await run(env, runAuctionHouseSync(env, iso(time), fake.fetch, () => time));

    assert.equal(total() - before, 2);
    assert.equal(bucket.puts - puts, 17);
    assert.equal(bucket.gets - gets, offset === 0 ? 0 : 17);
  }

  const version = activeVersion(database);
  assert.ok(version);
  assert.deepEqual((await snapshotHistory(bucket, version, 529, "hourly")).map(([, min]) => min), [2285]);
  assert.deepEqual((await snapshotHistory(bucket, version, 529, "daily")).map(([, min]) => min), [461, 2285]);
});

test("an incomplete snapshot or a writer that lost its lease cannot replace the active version", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const bucket = env.AH_FILES;
  const fake = new FakeBlizzard();
  fake.items = [stack(17, 2, 100)];
  await run(env, runAuctionHouseSync(env, iso(T0), fake.fetch, () => T0));
  const active = snapshot(database);
  const old = await run(env, readAhPrice(env, fetch, 17, { now: iso(T0), history: "7d" }));
  assert.ok(old.status === "ok");

  bucket.failAt = bucket.puts + 5;
  await run(env, runAuctionHouseSync(env, iso(T0 + HOUR), fake.fetch, () => T0 + HOUR));
  assert.deepEqual(snapshot(database), active);
  assert.deepEqual(await run(env, readAhPrice(env, fetch, 17, { now: iso(T0), history: "7d" })), old);
  assert.equal(database.prepare("SELECT retry_at FROM ah_sync_state WHERE id = 1").get()?.retry_at, T0 + HOUR + 10 * 60_000);

  bucket.failAt = bucket.puts + 1;
  const late = await run(env, runAuctionHouseSync(env, iso(T0 + 3 * HOUR), fake.fetch, () => T0 + 3 * HOUR)).then(() => null, (error: Error) => error);
  assert.equal(late === null ? "none" : failureCode(late), "storage");
  assert.deepEqual(snapshot(database), active);

  bucket.onPut = () => database.prepare("UPDATE ah_sync_state SET lease_token = 'another-run' WHERE id = 1").run();
  await run(env, runAuctionHouseSync(env, iso(T0 + 4 * HOUR), fake.fetch, () => T0 + 4 * HOUR));
  assert.deepEqual(snapshot(database), active);
});

test("measure CPU for current prices and retained history", async t => {
  const { env, database } = start();
  t.after(() => database.close());
  const bucket = new MemoryAuctionBucket();
  const version = "fixture";
  const time = iso(T0);
  database.prepare("UPDATE ah_sync_state SET snapshot_version = ?, last_synced_at = ?").run(version, time);
  const current = Array.from({ length: 6144 }, (_, index) => [index + 1, "item", index + 100, index + 120, 42, 9, time, time]);
  await bucket.put(version + "/current", gzipSync(JSON.stringify(current)));
  const hour = Math.floor(T0 / HOUR);
  const day = Math.floor(hour / 24);

  const itemHistory = (id: number) => ({
    hourly: Array.from({ length: 336 }, (_, index) => [hour - 335 + index, id + index, id + index + 8, index + 1]),
    daily: Array.from({ length: 90 }, (_, index) => [day - 89 + index, id + index, id + index + 5, index + 1]),
  });

  const part = Object.fromEntries(Array.from({ length: 6144 / 512 }, (_, index) => [1 + index * 512, itemHistory(1 + index * 512)]));
  writePack(bucket, version + "/1", 0, part, new Date(bucket.now));

  const tableCache = createAuctionTableCache();

  for (const history of [undefined, ...AH_HISTORY_WINDOWS]) {
    bucket.gets = 0;

    const result = await run(env, Effect.provideService(readAhPrice({ ...env, AH_FILES: bucket }, fetch, 1, { now: time, history }), AuctionTableCache, tableCache));
    assert.equal(result.status, "ok");

    assert.equal(bucket.gets, history ? 2 : 1);
  }
});

function writePack(bucket: MemoryAuctionBucket, key: string, partIndex: number, entries: Readonly<Record<number, { readonly hourly: readonly number[][]; readonly daily: readonly number[][] }>>, uploaded: Date) {
  const header = Buffer.alloc(132);
  const payload = gzipSync(JSON.stringify(entries));

  for (let index = 0; index <= 32; index++) header.writeUInt32LE(header.length + (index <= partIndex ? 0 : payload.length), index * 4);
  bucket.objects.set(key, { data: Buffer.concat([header, payload]), uploaded });
}

function readRawCurrent(bucket: MemoryAuctionBucket, version: string) {
  const entry = bucket.objects.get(version + "/current");
  assert.ok(entry !== undefined);

  return [...Schema.decodeUnknownSync(Schema.Array(Schema.Tuple([Schema.Finite, Schema.Literals(["commodity", "item"]), Schema.Finite, Schema.Finite, Schema.Finite, Schema.Finite, Schema.String, Schema.String])))(JSON.parse(gunzipSync(entry.data).toString()))]
    .sort((left, right) => left[0] - right[0]);
}

test("staging preserves existing stored R2 tuples, timestamps, change detection, absence, and deterministic history", async t => {
  const { database, env } = start();
  t.after(() => database.close());
  const bucket = env.AH_FILES;
  const seedTime = "2026-12-07T10:00:00.000Z";
  const seedHour = Math.floor(Date.parse(seedTime) / HOUR);
  const seedDay = Math.floor(seedHour / 24);
  const seedVersion = "auction/v1/" + seedTime + "/seed";
  const uploaded = new Date(seedTime);

  const seedRows = [
    [101, "commodity", 500, 550, 20, 4, seedTime, seedTime],
    [102, "commodity", 200, 250, 10, 2, seedTime, seedTime],
    [103, "item", 900, 900, 1, 1, seedTime, seedTime],
    [104, "commodity", 1_000, 1_100, 50, 5, seedTime, seedTime],
    [105, "commodity", 300, 320, 12, 3, seedTime, seedTime],
    [106, "commodity", 400, 400, 8, 2, seedTime, seedTime],
    [107, "item", 750, 750, 2, 1, seedTime, seedTime],
  ];

  bucket.objects.set(seedVersion + "/current", { data: gzipSync(JSON.stringify(seedRows)), uploaded });

  const emptyHeader = Buffer.alloc(132);

  for (let index = 0; index <= 32; index++) emptyHeader.writeUInt32LE(emptyHeader.length, index * 4);

  for (let pack = 0; pack < 16; pack++) bucket.objects.set(seedVersion + "/" + pack, { data: Uint8Array.from(emptyHeader), uploaded });

  writePack(bucket, seedVersion + "/" + (104 % 16), Math.floor(104 / 16) % 32, {
    104: { hourly: [[seedHour, 1_000, 1_100, 50]], daily: [[seedDay, 1_000, 1_100, 50]] },
  }, uploaded);

  const firstTime = "2026-12-07T12:00:00.000Z";
  const firstHour = Math.floor(Date.parse(firstTime) / HOUR);

  const firstVersion = await stageAuctionSnapshot(bucket, seedVersion, "r1", firstTime, new Set(["commodity"]), new Map([
    [101, { kind: "commodity", minPrice: 500, medianPrice: 550, quantity: 20, listings: 4 }],
    [102, { kind: "commodity", minPrice: 200, medianPrice: 250, quantity: 10, listings: 7 }],
    [103, { kind: "commodity", minPrice: 900, medianPrice: 900, quantity: 1, listings: 1 }],
    [104, { kind: "commodity", minPrice: 1_000, medianPrice: 1_200, quantity: 50, listings: 5 }],
    [105, { kind: "commodity", minPrice: 300, medianPrice: 320, quantity: 19, listings: 3 }],
  ]));

  assert.deepEqual(readRawCurrent(bucket, firstVersion), [
    [101, "commodity", 500, 550, 20, 4, seedTime, seedTime],
    [102, "commodity", 200, 250, 10, 7, seedTime, firstTime],
    [103, "commodity", 900, 900, 1, 1, seedTime, firstTime],
    [104, "commodity", 1_000, 1_200, 50, 5, firstTime, firstTime],
    [105, "commodity", 300, 320, 19, 3, firstTime, firstTime],
    [107, "item", 750, 750, 2, 1, seedTime, seedTime],
  ]);

  const decoded = await snapshotCurrent(bucket, firstVersion);
  assert.deepEqual(decoded.get(101), { item_id: 101, kind: "commodity", minPrice: 500, medianPrice: 550, quantity: 20, listings: 4, updated_at: seedTime, last_seen_at: seedTime });
  assert.deepEqual(decoded.get(102), { item_id: 102, kind: "commodity", minPrice: 200, medianPrice: 250, quantity: 10, listings: 7, updated_at: seedTime, last_seen_at: firstTime });
  assert.deepEqual(decoded.get(104), { item_id: 104, kind: "commodity", minPrice: 1_000, medianPrice: 1_200, quantity: 50, listings: 5, updated_at: firstTime, last_seen_at: firstTime });

  assert.deepEqual(await snapshotHistory(bucket, firstVersion, 101, "hourly"), []);
  assert.deepEqual(await snapshotHistory(bucket, firstVersion, 102, "hourly"), []);
  assert.deepEqual(await snapshotHistory(bucket, firstVersion, 103, "hourly"), []);
  assert.deepEqual(await snapshotHistory(bucket, firstVersion, 104, "hourly"), [
    [seedHour, 1_000, 1_100, 50],
    [firstHour, 1_000, 1_200, 50],
  ]);
  assert.deepEqual(await snapshotHistory(bucket, firstVersion, 104, "daily"), [
    [seedDay, 1_000, 1_200, 50],
  ]);
  assert.deepEqual(await snapshotHistory(bucket, firstVersion, 105, "hourly"), [
    [firstHour, 300, 320, 19],
  ]);

  const secondTime = "2026-12-07T15:00:00.000Z";
  const secondHour = Math.floor(Date.parse(secondTime) / HOUR);

  const secondVersion = await stageAuctionSnapshot(bucket, firstVersion, "r2", secondTime, new Set(["commodity", "item"]), new Map([
    [104, { kind: "commodity", minPrice: 850, medianPrice: 950, quantity: 40, listings: 6 }],
  ]));

  assert.deepEqual(await snapshotHistory(bucket, secondVersion, 104, "daily"), [
    [seedDay, 850, 950, 40],
  ]);

  const nextDayTime = "2026-12-08T01:00:00.000Z";
  const nextDayHour = Math.floor(Date.parse(nextDayTime) / HOUR);
  const nextDay = Math.floor(nextDayHour / 24);

  const thirdVersion = await stageAuctionSnapshot(bucket, secondVersion, "r3", nextDayTime, new Set(["commodity"]), new Map([
    [104, { kind: "commodity", minPrice: 1_150, medianPrice: 1_250, quantity: 35, listings: 4 }],
  ]));

  assert.deepEqual(await snapshotHistory(bucket, thirdVersion, 104, "hourly"), [
    [seedHour, 1_000, 1_100, 50],
    [firstHour, 1_000, 1_200, 50],
    [secondHour, 850, 950, 40],
    [nextDayHour, 1_150, 1_250, 35],
  ]);
  assert.deepEqual(await snapshotHistory(bucket, thirdVersion, 104, "daily"), [
    [seedDay, 850, 950, 40],
    [nextDay, 1_150, 1_250, 35],
  ]);

  database.prepare("UPDATE ah_sync_state SET snapshot_version = ?, last_synced_at = ? WHERE id = 1").run(thirdVersion, nextDayTime);
  const priced = await run(env, readAhPrice(env, fetch, 104, { now: nextDayTime, history: "7d" }));
  assert.deepEqual(priced, {
    status: "ok",
    itemId: 104,
    name: null,
    kind: "commodity",
    minPrice: 1_150,
    medianPrice: 1_250,
    quantity: 35,
    listings: 4,
    syncedAt: nextDayTime,
    history: {
      window: "7d",
      granularity: "hourly",
      points: 4,
      low: 850,
      high: 1_150,
      average: 1_125,
      trendPercent: 13.6,
      series: [
        { at: "2026-12-07T10:00:00.000Z", minPrice: 1_000, medianPrice: 1_100, quantity: 50 },
        { at: "2026-12-07T12:00:00.000Z", minPrice: 1_000, medianPrice: 1_200, quantity: 50 },
        { at: "2026-12-07T15:00:00.000Z", minPrice: 850, medianPrice: 950, quantity: 40 },
        { at: "2026-12-08T01:00:00.000Z", minPrice: 1_150, medianPrice: 1_250, quantity: 35 },
      ],
    },
  });
  assert.deepEqual(await run(env, readAhPrice(env, fetch, 106, { now: nextDayTime })), {
    status: "not_listed",
    itemId: 106,
    name: null,
    syncedAt: nextDayTime,
  });
});

test("snapshotCurrent and snapshotHistory classify missing, corrupt, schema-invalid, and unavailable objects as AuctionSnapshotError", async () => {
  const bucket = new MemoryAuctionBucket();
  const version = "auction/v1/2026-12-07T14:00:00.000Z/t1";
  const uploaded = new Date(T0);

  await assert.rejects(
    snapshotCurrent(bucket, version),
    error => error instanceof AuctionSnapshotError && error.reason === "missing" && error.key === `${version}/current`,
  );

  bucket.objects.set(`${version}/current`, { data: gzipSync("[]"), uploaded });
  assert.equal((await snapshotCurrent(bucket, version)).size, 0);

  bucket.objects.set(`${version}/current`, { data: Buffer.from("not-gzip"), uploaded });
  await assert.rejects(
    snapshotCurrent(bucket, version),
    error => error instanceof AuctionSnapshotError && error.reason === "corrupt",
  );

  bucket.objects.set(`${version}/current`, { data: gzipSync("{bad"), uploaded });
  await assert.rejects(
    snapshotCurrent(bucket, version),
    error => error instanceof AuctionSnapshotError && error.reason === "corrupt",
  );

  bucket.objects.set(`${version}/current`, { data: gzipSync(JSON.stringify([[1, "wrong", 1, 1, 1, 1, "a", "b"]])), uploaded });
  await assert.rejects(
    snapshotCurrent(bucket, version),
    error => error instanceof AuctionSnapshotError && error.reason === "corrupt",
  );

  await assert.rejects(
    snapshotHistory(bucket, version, 104, "hourly"),
    error => error instanceof AuctionSnapshotError && error.reason === "missing" && error.key === `${version}/${104 % 16}`,
  );

  bucket.objects.set(`${version}/${104 % 16}`, { data: Buffer.from("short"), uploaded });
  await assert.rejects(
    snapshotHistory(bucket, version, 104, "hourly"),
    error => error instanceof AuctionSnapshotError && error.reason === "corrupt",
  );

  writePack(bucket, `${version}/${104 % 16}`, Math.floor(104 / 16) % 32, { 104: { hourly: [[1, 2, 3, 4]], daily: [] } }, uploaded);
  assert.deepEqual(await snapshotHistory(bucket, version, 104, "hourly"), [[1, 2, 3, 4]]);

  const badPartHeader = Buffer.alloc(132);
  const badPartPayload = gzipSync(JSON.stringify({ 104: { hourly: [["bad"]], daily: [] } }));
  const partIndex = Math.floor(104 / 16) % 32;

  for (let index = 0; index <= 32; index++) badPartHeader.writeUInt32LE(badPartHeader.length + (index <= partIndex ? 0 : badPartPayload.length), index * 4);
  bucket.objects.set(`${version}/${104 % 16}`, { data: Buffer.concat([badPartHeader, badPartPayload]), uploaded });

  await assert.rejects(
    snapshotHistory(bucket, version, 104, "hourly"),
    error => error instanceof AuctionSnapshotError && error.reason === "corrupt",
  );

  const unavailable = {
    get: async () => { throw new Error("bucket offline"); },
    put: async () => {},
    list: async () => ({ objects: [] }),
    delete: async () => {},
  };

  await assert.rejects(
    snapshotCurrent(unavailable, version),
    error => error instanceof AuctionSnapshotError && error.reason === "unavailable",
  );

  for (const invalidEntry of [
    { 104: { hourly: [[1e12, 20, 25, 5]], daily: [] } },
    { 104: { hourly: [], daily: [[1e9, 20, 25, 5]] } },
    { 104: { hourly: [[1, 10, 0, 5]], daily: [] } },
    { 104: { hourly: [[1, 0, 10, 5]], daily: [] } },
    { 104: { hourly: [[1, 10, 20, -1]], daily: [] } },
  ]) {
    writePack(bucket, `${version}/${104 % 16}`, partIndex, invalidEntry, uploaded);

    await assert.rejects(
      snapshotHistory(bucket, version, 104, "hourly"),
      error => error instanceof AuctionSnapshotError && error.reason === "corrupt",
    );
  }

  writePack(bucket, `${version}/${104 % 16}`, partIndex, { 104: { hourly: [[1, 2, 3, 4]], daily: [] } }, uploaded);
  const packEntry = bucket.objects.get(`${version}/${104 % 16}`);
  assert.ok(packEntry !== undefined && packEntry.data.length > 132);

  bucket.objects.set(`${version}/${104 % 16}`, { data: packEntry.data.subarray(0, 132), uploaded });
  await assert.rejects(
    snapshotHistory(bucket, version, 104, "hourly"),
    error => error instanceof AuctionSnapshotError && error.reason === "corrupt",
  );

  bucket.objects.set(`${version}/${104 % 16}`, { data: packEntry.data.subarray(0, 136), uploaded });
  await assert.rejects(
    snapshotHistory(bucket, version, 104, "hourly"),
    error => error instanceof AuctionSnapshotError && error.reason === "corrupt",
  );
});
