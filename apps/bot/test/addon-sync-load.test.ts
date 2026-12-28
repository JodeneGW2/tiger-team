import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import type { AddonJson } from "../src/stores/addon-wire.ts";
import { craftEvent, INSTALL_ONE, NAMES, OFFICERS, openFixture, RAID_CHANNEL, RAID_START, UPLOAD } from "./core/addon-fixture.ts";
import { prepareAddonRequest, type AddonEnv } from "../src/addon-api.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { type WithDb, runPreparedAddon } from "./run-effect.ts";

const BAG = { recipe_name: "Stitch Runecloth Bag", item_name: "Runecloth Bag", item_id: 14046, recipe_id: 18405 };

const LISTS = "/api/addon/orders/lists";

type Change = () => Promise<object | void> | object | void;

const orders = Schema.Array(looseStruct({ id: Schema.String, state: Schema.String, requester_name: Schema.NullOr(Schema.String), crafter_name: Schema.NullOr(Schema.String) }));

const listsReply = Schema.Struct({ available: orders, mine: orders, requested: orders });

async function fixture() {
  const statements: string[] = [];

  const f = await openFixture({ db: d1 => ({
    prepare(query) {
      statements.push(query);

      return d1.prepare(query);
    },
    batch: batch => d1.batch?.(batch) ?? Promise.resolve([]),
  }) });

  const env: WithDb<AddonEnv> = { DB: f.d1, JOBS: { async send() {} }, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS, DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL };
  const officer = await f.device("officer");

  await f.data.storeEvents(officer, INSTALL_ONE, [craftEvent(1, NAMES.m2, RAID_START, { op: "book", profession: "tailoring", recipes: [BAG] })], UPLOAD);
  const keys = { m1: (await f.memberInstall("m1")).update_key, m2: (await f.memberInstall("m2")).update_key, m3: (await f.memberInstall("m3")).update_key };
  let address = 0;

  function send(method: "GET" | "POST", path: string, key: string | undefined, options: { readonly body?: AddonJson; readonly etag?: string | null | undefined } = {}, at = UPLOAD) {
    const headers = new Headers({ "CF-Connecting-IP": `203.0.113.${address = address % 250 + 1}`, "content-type": "application/json" });
    const init: RequestInit = { method, headers };

    if (key !== undefined) headers.set("authorization", `Bearer ${key}`);

    if (options.etag !== undefined && options.etag !== null) headers.set("If-None-Match", options.etag);

    if (options.body !== undefined) init.body = JSON.stringify(options.body);

    return runPreparedAddon(env, prepareAddonRequest(new Request(`https://tigerteam.gg${path}`, init), env, at, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  }

  const seen = () => statements.splice(0, statements.length);
  const orderQueries = (queries: readonly string[]) => queries.filter(query => query.includes("FROM guild_work_orders o"));

  async function lists(key: string | undefined, etag?: string | null, at = UPLOAD) {
    const response = await send("GET", LISTS, key, { etag }, at);

    return { response, etag: response?.headers.get("ETag") ?? null, body: response?.status === 200 ? Schema.decodeUnknownSync(listsReply)(await response.json()) : null };
  }

  async function act(action: string, key: string, orderId: string, at = UPLOAD) {
    const response = await send("POST", `/api/addon/orders/${action}`, key, { body: { order_id: orderId } }, at);

    assert.equal(response?.status, 200, action);
  }

  async function start(key: string, requestKey: string, at = UPLOAD): Promise<string> {
    const response = await send("POST", "/api/addon/orders", key, { body: { request_key: requestKey, recipe: "Runecloth Bag", quantity: 1, materials: "have" } }, at);

    assert.equal(response?.status, 200);

    return Schema.decodeUnknownSync(Schema.Struct({ order: Schema.Struct({ id: Schema.String }) }))(await response?.json()).order.id;
  }

  return { f, keys, send, seen, orderQueries, lists, act, start };
}

test("the lists route refuses a missing, wrong, left and revoked key before it reads an order", async t => {
  const { f, keys, send, seen, orderQueries, start } = await fixture();

  t.after(() => f.database.close());
  await start(keys.m1, "load-order-0001");
  seen();

  for (const refused of [undefined, "0".repeat(64), "not-a-key"]) {
    const response = await send("GET", LISTS, refused);

    assert.equal(response?.status, 401);
    assert.deepEqual(await response?.json(), { error: "unauthorized" });
  }

  assert.equal((await send("POST", LISTS, keys.m1))?.status, 405);

  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm3'").run(UPLOAD);
  assert.equal((await send("GET", LISTS, keys.m3))?.status, 401, "a member who left");
  assert.deepEqual(orderQueries(seen()), [], "no refused request read an order");

  assert.equal((await send("GET", LISTS, keys.m2))?.status, 200);
  assert.equal(await f.data.forgetUpdateKey(keys.m2), true);
  assert.equal((await send("GET", LISTS, keys.m2))?.status, 401, "a revoked key");
});

test("the lists route holds the rows of the three old routes, and its tag follows the content: a tag from other lists gets the full lists", async t => {
  const { f, keys, send, lists, start, act } = await fixture();

  t.after(() => f.database.close());
  const order = await start(keys.m1, "load-order-0001");

  await start(keys.m1, "load-order-0002");
  await act("claim", keys.m2, order);

  const old = async (route: string, key: string) => Schema.decodeUnknownSync(Schema.Struct({ orders }))(await (await send("GET", `/api/addon/orders/${route}`, key))?.json()).orders;

  for (const [name, key] of Object.entries(keys)) {
    const { body } = await lists(key);

    assert.deepEqual(body, { available: await old("available", key), mine: await old("mine", key), requested: await old("requested", key) }, name);
  }

  const first = await lists(keys.m1);
  const other = await lists(keys.m2, first.etag);

  assert.equal(first.response?.status, 200);
  assert.equal(other.response?.status, 200, "the tag of m1 is not a hit for m2");
  assert.notEqual(other.etag, first.etag);
  assert.equal((await lists(keys.m1, first.etag)).response?.status, 304);
  assert.deepEqual((await lists(keys.m1)).body?.requested.map(row => row.state).sort(), ["claimed", "open"]);
  assert.equal(first.response?.headers.get("Cache-Control"), "private, no-store");
});

test("every work order change gives the next poll new lists, and a poll after that is idle again", async t => {
  const { f, keys, lists, start, act } = await fixture();

  t.after(() => f.database.close());
  let tag = (await lists(keys.m1)).etag;
  let otherTag = (await lists(keys.m3)).etag;

  async function moved(label: string, change: Change, at = UPLOAD, outsiderSees = true) {
    await change();
    const next = await lists(keys.m1, tag, at);

    assert.equal(next.response?.status, 200, `${label}: m1 gets the new lists`);
    assert.notEqual(next.etag, tag, label);
    const idle = await lists(keys.m1, next.etag, at);

    assert.equal(idle.response?.status, 304, `${label}: idle again`);
    tag = next.etag;
    const third = await lists(keys.m3, otherTag, at);

    assert.equal(third.response?.status, outsiderSees ? 200 : 304, `${label}: m3 ${outsiderSees ? "gets the new lists" : "sees no change in an order of two others"}`);
    otherTag = third.etag ?? otherTag;

    return next.body;
  }

  const open = { id: "" };

  await moved("a new order", async () => { open.id = await start(keys.m1, "load-order-0001"); });
  const first = await lists(keys.m2);
  assert.equal(first.response?.status, 200);
  const idle = await lists(keys.m2, first.etag);
  assert.equal(idle.response?.status, 304);
  assert.equal(await idle.response?.text(), "");
  assert.equal(idle.etag, first.etag);
  assert.deepEqual((await lists(keys.m3)).body?.available.map(row => row.id), [open.id]);
  const claimed = await moved("a claim", () => act("claim", keys.m2, open.id));

  assert.deepEqual(claimed?.requested.map(row => row.state), ["claimed"]);
  assert.equal(claimed?.requested[0]?.crafter_name, "Birch");
  const released = await moved("a release", () => act("release", keys.m2, open.id));

  assert.deepEqual(released?.requested.map(row => row.state), ["open"]);
  await moved("a claim again", () => act("claim", keys.m2, open.id));
  await moved("a ready", () => act("ready", keys.m2, open.id), UPLOAD, false);
  const done = await moved("a completion", () => act("complete", keys.m1, open.id), UPLOAD, false);

  assert.deepEqual(done?.requested.map(row => row.state), ["completed"]);
  const second = { id: "" };

  await moved("another order", async () => { second.id = await start(keys.m1, "load-order-0002"); });
  const cancelled = await moved("a cancel", () => act("cancel", keys.m1, second.id));

  assert.ok(cancelled?.requested.some(row => row.state === "cancelled"));
  const third = { id: "" };

  await moved("a third order", async () => { third.id = await start(keys.m1, "load-order-0003"); });
  const expired = await moved("an expiry", () => undefined, "2026-09-27T19:10:00.000Z");

  assert.ok(expired?.requested.some(row => row.id === third.id && row.state === "expired"));
  assert.deepEqual(expired?.available, []);
  const renamed = { id: "" };

  await moved("a fourth order", async () => { renamed.id = await start(keys.m1, "load-order-0004", "2026-09-27T19:10:00.000Z"); }, "2026-09-27T19:10:00.000Z");
  await moved("a new name of the requester", () => f.database.prepare("UPDATE characters SET first_name = 'Alder2' WHERE id = 1").run(), "2026-09-27T19:10:00.000Z");
  assert.equal((await lists(keys.m3, null, "2026-09-27T19:10:00.000Z")).body?.available[0]?.requester_name, "Alder2");
});
