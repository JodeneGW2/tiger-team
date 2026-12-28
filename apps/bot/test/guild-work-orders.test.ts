import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import * as Effect from "effect/Effect";
import type { AddonJson } from "../src/stores/addon-wire.ts";
import { parseWorkOrderCreate, WORK_ORDER_READ_MAX, WORK_ORDER_RECEIPT_KEEP_MS, WorkOrderStore } from "../src/stores/work-order-store.ts";
import { WORK_ORDER_NOTE_MAX, WORK_ORDER_QUANTITY_MAX } from "../src/stores/work-order-policy.ts";
import { craftEvent, INSTALL_ONE, NAMES, OFFICERS, openFixture, RAID_CHANNEL, RAID_START, UPLOAD } from "./core/addon-fixture.ts";
import { prepareAddonRequest, runAddonSettlementMaintenance, type AddonEnv } from "../src/addon-api.ts";
import { autocompleteSchema, handleAutocomplete } from "../src/autocomplete.ts";
import { run as runEffect, type WithDb, runPreparedAddon } from "./run-effect.ts";
import { CRAFT_ORDER_REFUSAL } from "../src/craft-commands.ts";
import { handleRequest, type Env } from "../src/index.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = UPLOAD;

const LATER = "2026-09-27T19:10:00.000Z";

const STALE = "2026-10-20T19:10:00.000Z";

const REQUESTER = "600000000000000001";

const CRAFTER = "600000000000000002";

const OUTSIDER = "600000000000000003";

const LEFT = "600000000000000004";

const BOT = "700000000000000001";

const GUILD = "700000000000000002";

const CHANNEL = "700000000000000003";

const ROLE = "700000000000000004";

const SECRET = "synthetic-work-order-form-key-32-chars";

const BAGS = { recipe_name: "Stitch Runecloth Bag", item_name: "Runecloth Bag", item_id: 14046, recipe_id: 18405 };

const BELT = { recipe_name: "Runecloth Belt", item_name: "Runecloth Belt", item_id: 14047, recipe_id: 18406 };

const SAME_NAME = { recipe_name: "Runecloth Bag", item_name: "Runecloth Bag", item_id: 14046, recipe_id: 90001 };

const ORDERS = "/api/addon/orders";

const orderView = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^wo_[a-f0-9]{32}$/u)), state: Schema.String, requester_id: Schema.String, target_member_id: Schema.NullOr(Schema.String), crafter_id: Schema.NullOr(Schema.String),
  profession: Schema.String, recipe_key: Schema.String, recipe_name: Schema.String, item_name: Schema.NullOr(Schema.String), item_id: Schema.NullOr(Schema.Finite),
  recipe_id: Schema.NullOr(Schema.Finite), quantity: Schema.Finite, materials: Schema.String, note: Schema.NullOr(Schema.String),
  created_at: Schema.String, updated_at: Schema.String, claimed_at: Schema.NullOr(Schema.String), ready_at: Schema.NullOr(Schema.String), closed_at: Schema.NullOr(Schema.String), expires_at: Schema.String,
  requester_name: Schema.NullOr(Schema.String), target_name: Schema.NullOr(Schema.String), crafter_name: Schema.NullOr(Schema.String),
});

const decodeCreateReply = Schema.decodeUnknownSync(Schema.Struct({ order: orderView, created: Schema.Boolean }));

const decodeActionReply = Schema.decodeUnknownSync(Schema.Struct({ order: orderView }));

const decodeReadReply = Schema.decodeUnknownSync(Schema.Struct({ orders: Schema.Array(orderView) }));

const decodeErrorReply = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String, candidates: Schema.optional(Schema.Array(Schema.Struct({ profession: Schema.String, recipe_key: Schema.String, recipe_name: Schema.String }))) }));

const decodeContent = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String }));

const decodeDeferred = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(5), data: Schema.Struct({ flags: Schema.Literal(64) }) }));

const decodeAutocomplete = Schema.decodeUnknownSync(autocompleteSchema);

const decodeChoices = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(8), data: Schema.Struct({ choices: Schema.Array(Schema.Struct({ value: Schema.String })) }) }));

const decodeProfessionRow = Schema.decodeUnknownSync(Schema.Struct({ profession: Schema.String, recipe_key: Schema.String }));

async function fixture() {
  const f = await openFixture();
  const env: WithDb<AddonEnv> = { DB: f.d1, JOBS: { async send() {} }, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS, DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL };

  for (const [id, name] of [[REQUESTER, "Requester"], [CRAFTER, "Crafter"], [OUTSIDER, "Outsider"], [LEFT, "Leaver"]] as const) {
    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', '2026-01-01T00:00:00Z')").run(id, name);
  }

  const officer = await f.device("officer");

  await f.data.storeEvents(officer, INSTALL_ONE, [
    craftEvent(1, NAMES.m1, RAID_START, { op: "book", profession: "tailoring", recipes: [BAGS, BELT] }),
    craftEvent(2, NAMES.m2, RAID_START, { op: "book", profession: "tailoring", recipes: [BAGS] }),
    craftEvent(3, NAMES.m3, RAID_START, { op: "book", profession: "leatherworking", recipes: [SAME_NAME] }),
  ], UPLOAD);

  const keys = {
    requester: (await f.memberInstall(REQUESTER)).update_key,
    crafter: (await f.memberInstall(CRAFTER)).update_key,
    outsider: (await f.memberInstall(OUTSIDER)).update_key,
    left: (await f.memberInstall(LEFT)).update_key,
  };

  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(UPLOAD, LEFT);

  async function start(requestKey: string, fields: Readonly<Record<string, AddonJson>> = {}, at = NOW) {
    const response = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { request_key: requestKey, recipe: "Stitch Runecloth Bag", quantity: 1, materials: "have", ...fields }, keys.requester), env, at, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
    const body = decodeCreateReply(await response?.json());

    assert.equal(response?.status, 200);

    return body.order;
  }

  return { f, env, keys, start };
}

function post(path: string, body: AddonJson, key?: string, address = "203.0.113.7"): Request {
  const headers = new Headers({ "content-type": "application/json", "CF-Connecting-IP": address });

  if (key !== undefined) headers.set("authorization", `Bearer ${key}`);

  return new Request(`https://tigerteam.gg${path}`, { method: "POST", body: JSON.stringify(body), headers });
}

function get(path: string, key?: string, address = "203.0.113.7"): Request {
  const headers = new Headers({ "CF-Connecting-IP": address });

  if (key !== undefined) headers.set("authorization", `Bearer ${key}`);

  return new Request(`https://tigerteam.gg${path}`, { headers });
}

function ids(orders: readonly { readonly id: string }[]): readonly string[] {
  return orders.map(order => order.id).sort();
}

test("an order needs a live update key, and a retried request key reads the same order", async t => {
  const { f, env, keys } = await fixture();

  t.after(() => f.database.close());
  const body = { request_key: "addon-order-0001", recipe: "Stitch Runecloth Bag", quantity: 2, materials: "have", note: "  for the raid  " };

  for (const refused of [post(ORDERS, body), post(ORDERS, body, "0".repeat(64)), post(ORDERS, body, keys.left)]) {
    const response = await runPreparedAddon(env, prepareAddonRequest(refused, env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

    assert.equal(response?.status, 401);
    assert.deepEqual(await response?.json(), { error: "unauthorized" });
  }

  const created = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, body, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const first = decodeCreateReply(await created?.json());

  assert.equal(created?.status, 200);
  assert.equal(first.created, true);
  assert.equal(first.order.requester_id, REQUESTER);
  assert.equal(first.order.state, "open");
  assert.equal(first.order.profession, "tailoring");
  assert.equal(first.order.recipe_key, "18405");
  assert.equal(first.order.recipe_name, "Stitch Runecloth Bag");
  assert.equal(first.order.item_id, 14046);
  assert.equal(first.order.quantity, 2);
  assert.equal(first.order.note, "for the raid", "the note is trimmed");
  assert.equal(first.order.target_member_id, null);
  assert.equal(first.order.expires_at, "2026-09-25T19:10:00.000Z");

  const retried = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, body, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const second = decodeCreateReply(await retried?.json());

  assert.equal(second.created, false, "a retry writes nothing");
  assert.equal(second.order.id, first.order.id);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 1);

  const another = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { ...body, request_key: "addon-order-0002" }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(decodeCreateReply(await another?.json()).created, true, "another key writes another order");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 2);

  const lateRetry = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, body, keys.requester), env, STALE, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const saved = decodeCreateReply(await lateRetry?.json());

  assert.equal(saved.created, false);
  assert.equal(saved.order.id, first.order.id, "a retry can read the order after the recipe scan expires");

  const bounds: readonly Readonly<Record<string, AddonJson>>[] = [
    { quantity: 21 }, { quantity: 0 }, { quantity: 1.5 }, { materials: "some" }, { recipe: "" }, { recipe: "x".repeat(201) },
    { note: "x".repeat(201) }, { request_key: "short" }, { target_member_id: "not-a-snowflake" }, { extra: true },
  ];

  for (const bound of bounds) {
    const response = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { ...body, ...bound }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

    assert.equal(response?.status, 400, JSON.stringify(bound));
    assert.deepEqual(await response?.json(), { error: "bad_request" });
  }

  const wrongMethod = await runPreparedAddon(env, prepareAddonRequest(get(ORDERS, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(wrongMethod?.status, 405);
  assert.equal(wrongMethod?.headers.get("Allow"), "POST");

  const wrongRead = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/available", {}, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(wrongRead?.status, 405);
  assert.equal(wrongRead?.headers.get("Allow"), "GET");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 2, "no refused request wrote an order");
});

test("an order needs exactly one recipe of the current shared scans, and a target who is an active member", async t => {
  const { f, env, keys } = await fixture();

  t.after(() => f.database.close());
  const body = { request_key: "addon-catalog-0001", recipe: "Stitch Runecloth Bag", quantity: 1, materials: "partial" };

  const byReference = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { ...body, recipe: "tailoring:18405" }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(decodeCreateReply(await byReference?.json()).order.recipe_key, "18405");

  const byItem = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { ...body, request_key: "addon-catalog-0002", recipe: "Runecloth Belt" }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(decodeCreateReply(await byItem?.json()).order.recipe_name, "Runecloth Belt");

  const ambiguous = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { ...body, request_key: "addon-catalog-0003", recipe: "Runecloth Bag" }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const candidates = decodeErrorReply(await ambiguous?.json());

  assert.equal(ambiguous?.status, 409);
  assert.equal(candidates.error, "recipe_ambiguous");
  assert.deepEqual(candidates.candidates?.map(candidate => `${candidate.profession}:${candidate.recipe_key}`).sort(), ["leatherworking:90001", "tailoring:18405"]);

  const unknown = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { ...body, request_key: "addon-catalog-0004", recipe: "Nothing At All" }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(unknown?.status, 404);
  assert.deepEqual(await unknown?.json(), { error: "recipe_not_found" });

  const stale = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { ...body, request_key: "addon-catalog-0005" }, keys.requester), env, STALE, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(stale?.status, 404, "a scan older than thirty days is not in the catalog");

  const self = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { ...body, request_key: "addon-catalog-0006", target_member_id: REQUESTER }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(self?.status, 400);
  assert.deepEqual(await self?.json(), { error: "cannot_target_self" });

  const stranger = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { ...body, request_key: "addon-catalog-0007", target_member_id: LEFT }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(stranger?.status, 400);
  assert.deepEqual(await stranger?.json(), { error: "target_not_a_member" });

  const unknownMember = await runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { ...body, request_key: "addon-catalog-0008", target_member_id: "600000000000000099" }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(unknownMember?.status, 400);
  assert.deepEqual(await unknownMember?.json(), { error: "target_not_a_member" });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 2, "only the two clear requests wrote an order");
});

test("the owner route says whether the key's member owns an active roster character, and nothing more", async t => {
  const { f, env, keys } = await fixture();

  t.after(() => f.database.close());
  const add = f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, ?, 'mage', 'frost', 'ranged', 0, ?)");

  add.run(901, REQUESTER, "Willow", "Owned", null);
  add.run(902, CRAFTER, "Fern", "Other", null);
  add.run(903, REQUESTER, "Rowan", "Gone", UPLOAD);
  add.run(904, REQUESTER, "Twin", "One", null);
  add.run(905, CRAFTER, "Twin", "Two", null);
  const owner = "/api/addon/orders/owner";
  const ask = async (character: AddonJson, key: string | null = keys.requester) => runPreparedAddon(env, prepareAddonRequest(post(owner, { character }, key ?? undefined), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  const owned = await ask("Willow");

  assert.equal(owned?.status, 200);
  assert.deepEqual(await owned?.json(), { owned: true });
  assert.equal((await ask("willow"))?.status, 200, "the name is folded");
  assert.equal((await ask("Willow Owned"))?.status, 200, "the full name is the exact name");

  for (const refused of ["Fern", "Rowan", "Twin", "Nobody"]) {
    const response = await ask(refused);

    assert.equal(response?.status, 403, refused);
    assert.deepEqual(await response?.json(), { error: "not_owned" }, `${refused}: another member, an archived character, an unclear name and an unknown one answer the same`);
  }

  assert.equal((await ask("Fern", keys.crafter))?.status, 200, "the other member owns the other character");

  for (const [key, status] of [[null, 401], ["0".repeat(64), 401], [keys.left, 401]] as const) {
    assert.equal((await ask("Willow", key))?.status, status);
  }

  for (const body of [{}, { character: "" }, { character: "x".repeat(49) }, { character: 5 }, { character: "Willow", extra: true }]) {
    assert.equal((await runPreparedAddon(env, prepareAddonRequest(post(owner, body, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 400, JSON.stringify(body));
  }

  assert.equal((await runPreparedAddon(env, prepareAddonRequest(get(owner, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 405);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(UPLOAD, REQUESTER);
  assert.equal((await ask("Willow"))?.status, 401, "a member who left owns nothing");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 0, "no question wrote an order");
});

test("two crafters who claim one order give it to one of them, and only the crafter and the requester move it", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const order = await start("addon-lifecycle-0001");
  const claim = (key: string) => runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: order.id }, key), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  const own = await claim(keys.requester);

  assert.equal(own?.status, 403);
  assert.deepEqual(await own?.json(), { error: "cannot_claim_own" });

  const [first, second] = await Promise.all([claim(keys.crafter), claim(keys.outsider)]);
  const statuses = [first?.status ?? 0, second?.status ?? 0].sort();
  const winner = first?.status === 200 ? keys.crafter : keys.outsider;
  const loser = first?.status === 200 ? keys.outsider : keys.crafter;

  assert.deepEqual(statuses, [200, 409], "exactly one claim wins");
  assert.deepEqual(decodeErrorReply(await (first?.status === 200 ? second : first)?.json()).error, "already_claimed");
  assert.deepEqual(f.rows("SELECT crafter_id, state FROM guild_work_orders WHERE id = ?", order.id), [{ crafter_id: winner === keys.crafter ? CRAFTER : OUTSIDER, state: "claimed" }]);

  const notTheCrafter = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/ready", { order_id: order.id }, loser), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(notTheCrafter?.status, 403);
  assert.deepEqual(await notTheCrafter?.json(), { error: "not_the_crafter" });

  const ready = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/ready", { order_id: order.id }, winner), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(decodeActionReply(await ready?.json()).order.state, "ready");

  const notTheRequester = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/complete", { order_id: order.id }, loser), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(notTheRequester?.status, 403);
  assert.deepEqual(await notTheRequester?.json(), { error: "not_the_requester" });

  const completed = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/complete", { order_id: order.id }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const closed = decodeActionReply(await completed?.json()).order;

  assert.equal(closed.state, "completed");
  assert.equal(closed.closed_at, NOW);

  const afterClose = await claim(keys.outsider);

  assert.equal(afterClose?.status, 409);
  assert.deepEqual(await afterClose?.json(), { error: "wrong_state" });

  const unknown = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: `wo_${"0".repeat(32)}` }, keys.outsider), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(unknown?.status, 404);
  assert.deepEqual(await unknown?.json(), { error: "unknown_order" });

  const withdrawn = await start("addon-lifecycle-0002");

  const refusedCancel = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/cancel", { order_id: withdrawn.id }, keys.outsider), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(refusedCancel?.status, 403);
  assert.deepEqual(await refusedCancel?.json(), { error: "not_the_requester" });

  const cancelled = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/cancel", { order_id: withdrawn.id }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(decodeActionReply(await cancelled?.json()).order.state, "cancelled");

  const claimedThenCancelled = await start("addon-lifecycle-0003");

  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: claimedThenCancelled.id }, keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200);
  assert.equal(decodeActionReply(await (await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/cancel", { order_id: claimedThenCancelled.id }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.json()).order.state, "cancelled");
  assert.deepEqual(f.rows("SELECT state FROM guild_work_orders ORDER BY request_key"), [{ state: "completed" }, { state: "cancelled" }, { state: "cancelled" }]);
});

test("an order aimed at one crafter is for that crafter and its requester only", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const open = await start("addon-visible-0001");
  const aimed = await start("addon-visible-0002", { target_member_id: CRAFTER });
  const read = async (path: string, key: string) => decodeReadReply(await (await runPreparedAddon(env, prepareAddonRequest(get(path, key), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.json()).orders;

  assert.equal(aimed.target_member_id, CRAFTER);
  assert.deepEqual(ids(await read("/api/addon/orders/available", keys.outsider)), [open.id], "the outsider does not see the aimed order");
  assert.deepEqual(ids(await read("/api/addon/orders/available", keys.crafter)), [open.id, aimed.id].sort());
  assert.deepEqual(await read("/api/addon/orders/available", keys.requester), [], "the requester cannot claim their own orders");
  assert.deepEqual(ids(await read("/api/addon/orders/requested", keys.requester)), [open.id, aimed.id].sort());

  const stranger = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: aimed.id }, keys.outsider), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(stranger?.status, 404);
  assert.deepEqual(await stranger?.json(), { error: "not_visible" });

  const claimed = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: aimed.id }, keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(decodeActionReply(await claimed?.json()).order.crafter_id, CRAFTER);
  assert.deepEqual(ids(await read("/api/addon/orders/mine", keys.crafter)), [aimed.id]);
  assert.deepEqual(await read("/api/addon/orders/mine", keys.outsider), []);

  const bounded = await runPreparedAddon(env, prepareAddonRequest(get("/api/addon/orders/available?limit=1", keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(decodeReadReply(await bounded?.json()).orders.length, 1);
});

test("creation refuses a crafter who leaves before the insert and preserves a duplicate", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const previous = await start("addon-target-left-0001", { target_member_id: CRAFTER });

  const db = {
    prepare(query: string) {
      if (query.startsWith("INSERT INTO guild_work_orders")) {
        f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, CRAFTER);
      }

      return f.d1.prepare(query);
    },
  };

  const routed = { ...env, DB: db };
  const body = { recipe: "Stitch Runecloth Bag", quantity: 1, materials: "have", target_member_id: CRAFTER };
  const refused = await runPreparedAddon(routed, prepareAddonRequest(post(ORDERS, { ...body, request_key: "addon-target-left-0002" }, keys.requester), routed, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(refused?.status, 400);
  assert.deepEqual(await refused?.json(), { error: "target_not_a_member" });
  assert.deepEqual(f.rows("SELECT id FROM guild_work_orders"), [{ id: previous.id }]);

  const replay = await runPreparedAddon(routed, prepareAddonRequest(post(ORDERS, { ...body, request_key: "addon-target-left-0001" }, keys.requester), routed, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(replay?.status, 200);
  assert.deepEqual(decodeCreateReply(await replay?.json()), { order: previous, created: false });
});

test("cancelling an open or claimed order at its deadline leaves it for expiry", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const open = await start("addon-cancel-expired-0001");
  const claimed = await start("addon-cancel-expired-0002");
  const claim = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: claimed.id }, keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(claim?.status, 200);

  for (const order of [open, claimed]) {
    const cancelled = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/cancel", { order_id: order.id }, keys.requester), env, order.expires_at, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

    assert.equal(cancelled?.status, 409);
    assert.deepEqual(await cancelled?.json(), { error: "stale" });
  }

  assert.deepEqual(f.rows("SELECT state, closed_at FROM guild_work_orders ORDER BY request_key"), [
    { state: "open", closed_at: null }, { state: "claimed", closed_at: null },
  ]);
  await runEffect(env, runAddonSettlementMaintenance(env, open.expires_at));
  assert.deepEqual(f.rows("SELECT state, closed_at FROM guild_work_orders ORDER BY request_key"), [
    { state: "expired", closed_at: open.expires_at }, { state: "expired", closed_at: claimed.expires_at },
  ]);
});

test("an order that nobody moves on expires, and a stale write changes nothing", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const order = await start("addon-expiry-0001");
  const swept = await start("addon-expiry-0002");

  const staleClaim = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: order.id }, keys.crafter), env, LATER, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(staleClaim?.status, 409);
  assert.deepEqual(await staleClaim?.json(), { error: "stale" });
  assert.equal(f.rows("SELECT state FROM guild_work_orders WHERE id = ?", order.id)[0]?.["state"], "open", "a refused write leaves the row alone");

  await runEffect(env, runAddonSettlementMaintenance(env, LATER));
  assert.deepEqual(f.rows("SELECT state, closed_at FROM guild_work_orders WHERE id = ?", swept.id), [{ state: "expired", closed_at: LATER }]);

  const available = decodeReadReply(await (await runPreparedAddon(env, prepareAddonRequest(get("/api/addon/orders/available", keys.crafter), env, LATER, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.json()).orders;

  assert.deepEqual(available, []);
  assert.equal(f.rows("SELECT state, closed_at FROM guild_work_orders WHERE id = ?", order.id)[0]?.["state"], "expired", "a read expires the order that waited too long");

  const afterExpiry = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: order.id }, keys.crafter), env, LATER, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(afterExpiry?.status, 409);
  assert.deepEqual(await afterExpiry?.json(), { error: "wrong_state" });

  const history = decodeReadReply(await (await runPreparedAddon(env, prepareAddonRequest(get("/api/addon/orders/requested", keys.requester), env, LATER, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.json()).orders;

  assert.deepEqual(history.map(entry => `${entry.id} ${entry.state}`).sort(), [`${order.id} expired`, `${swept.id} expired`].sort());

  const fresh = await start("addon-expiry-0003", {}, LATER);

  assert.equal(fresh.state, "open");
  assert.equal(fresh.expires_at, "2026-10-04T19:10:00.000Z");
});

function discord(f: Awaited<ReturnType<typeof openFixture>>) {
  const patches: { readonly content: string }[] = [];

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;

    if (path.includes("/webhooks/")) {
      patches.push(decodeContent(JSON.parse(String(init?.body))));

      return Response.json({});
    }

    throw new Error(`Unexpected Discord path ${path}`);
  };

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: f.d1, ASSETS: { async fetch() { return new Response(null, { status: 404 }); } },
    DISCORD_PUBLIC_KEY: "", DISCORD_APPLICATION_ID: BOT, DISCORD_CLIENT_SECRET: "synthetic-client", DISCORD_BOT_TOKEN: "synthetic-bot", DISCORD_GUILD_ID: GUILD,
    DISCORD_APPLICATIONS_CHANNEL_ID: CHANNEL, DISCORD_APPLY_CHANNEL_ID: CHANNEL, DISCORD_TRIAL_ROLE_ID: ROLE, DISCORD_RAID_CHANNEL_ID: CHANNEL,
    DISCORD_REVIEW_CHANNEL_ID: CHANNEL, DISCORD_OFFICERS_CHANNEL_ID: CHANNEL, DISCORD_PREP_CHANNEL_ID: CHANNEL,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: ROLE }), FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test",
    FILES: { async get() { return null; } }, JOBS: { async send() {} }, JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { return { response: "" }; } }, AI_GATEWAY_NAME: "synthetic", AI_REVIEW_MODEL: "synthetic", 
  };

  return {
    async send(actor: string, id: string, options: readonly { readonly type: number; readonly name: string; readonly value: string | number }[], at = NOW) {
      const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);

      const body = JSON.stringify({ id, type: 2, application_id: BOT, guild_id: GUILD, channel_id: CHANNEL, token: "synthetic-interaction", member: { user: { id: actor } },
        data: { name: "craft", options: [{ type: 1, name: "order", options }] } });

      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(timestamp + body));
      const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, "0")).join("");
      const tasks: Promise<unknown>[] = [];

      const response = await handleRequest(new Request("https://tiger.test/interactions", { method: "POST", body,
        headers: { "X-Signature-Ed25519": hex(signature), "X-Signature-Timestamp": timestamp } }),
      { ...env, DISCORD_PUBLIC_KEY: hex(await crypto.subtle.exportKey("raw", keys.publicKey)) }, { waitUntil(task) { tasks.push(task); } }, undefined, transport, () => new Date(at));

      await Promise.all(tasks);

      return { status: response.status, deferred: decodeDeferred(await response.json()), content: patches.at(-1)?.content ?? "" };
    },
  };
}

const RECIPE_OPTION = { type: 3, name: "recipe", value: "Stitch Runecloth Bag" };

const MATERIALS_OPTION = { type: 3, name: "materials", value: "have" };

test("/craft order suggestions require active guild membership in a Discord DM", async t => {
  const { f } = await fixture();

  t.after(() => f.database.close());

  for (const [actor, active] of [[REQUESTER, true], [LEFT, false], ["999999999999999999", false]] as const) {
    const envelope = decodeAutocomplete({
      id: "800000000000000010", type: 4, application_id: BOT, user: { id: actor },
      data: { name: "craft", options: [{ type: 1, name: "order", options: [{ type: 3, name: "recipe", value: "Stitch Runecloth", focused: true }] }] },
    });

    const response = await runEffect(f.d1, handleAutocomplete(envelope, NOW));
    const result = decodeChoices(await response.json());
    const refs = result.data.choices.map(choice => choice.value);

    assert.deepEqual(refs, active ? ["tailoring:18405"] : []);
  }
});

test("/craft order starts one order of the same store, and a retried interaction starts nothing new", async t => {
  const { f, env, keys } = await fixture();

  t.after(() => f.database.close());
  const bot = discord(f);
  const options = [RECIPE_OPTION, { type: 4, name: "quantity", value: 2 }, MATERIALS_OPTION, { type: 6, name: "crafter", value: CRAFTER }, { type: 3, name: "note", value: "for the raid" }];
  const started = await bot.send(REQUESTER, "800000000000000001", options);
  const id = /`(wo_[a-f0-9]{32})`/u.exec(started.content)?.[1] ?? "";

  assert.equal(started.status, 200);
  assert.match(started.content, /^Work order started: 2 x Stitch Runecloth Bag \(tailoring\)\./u);
  assert.match(started.content, /you have all the materials/u);
  assert.match(started.content, new RegExp(`Only <@${CRAFTER}> can claim it`, "u"));
  assert.deepEqual(f.rows("SELECT requester_id, target_member_id, quantity, materials, note, state FROM guild_work_orders"), [
    { requester_id: REQUESTER, target_member_id: CRAFTER, quantity: 2, materials: "have", note: "for the raid", state: "open" },
  ]);

  const retried = await bot.send(REQUESTER, "800000000000000001", options);

  assert.match(retried.content, /^That work order was already started: 2 x Stitch Runecloth Bag/u);
  assert.match(retried.content, new RegExp(`\`${id}\``, "u"));
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 1);

  const addonRead = decodeReadReply(await (await runPreparedAddon(env, prepareAddonRequest(get("/api/addon/orders/requested", keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.json()).orders;

  assert.deepEqual(addonRead.map(order => order.id), [id], "the addon reads the order that Discord started");

  const claimed = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: id }, keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(decodeActionReply(await claimed?.json()).order.state, "claimed");
});

test("/craft order refuses a member who left, an unknown recipe and an unclear one, and writes nothing", async t => {
  const { f } = await fixture();

  t.after(() => f.database.close());
  const bot = discord(f);
  const left = await bot.send(LEFT, "800000000000000002", [RECIPE_OPTION, MATERIALS_OPTION]);

  assert.equal(left.content, CRAFT_ORDER_REFUSAL);

  const unknown = await bot.send(REQUESTER, "800000000000000003", [{ type: 3, name: "recipe", value: "Nothing At All" }, MATERIALS_OPTION]);

  assert.match(unknown.content, /No shared guild scan lists that recipe/u);

  const unclear = await bot.send(REQUESTER, "800000000000000004", [{ type: 3, name: "recipe", value: "Runecloth Bag" }, MATERIALS_OPTION]);

  assert.match(unclear.content, /More than one recipe matches/u);
  assert.match(unclear.content, /`leatherworking:90001`/u);
  assert.match(unclear.content, /`tailoring:18405`/u);

  const own = await bot.send(REQUESTER, "800000000000000005", [RECIPE_OPTION, MATERIALS_OPTION, { type: 6, name: "crafter", value: REQUESTER }]);

  assert.match(own.content, /cannot aim a work order at yourself/u);

  const stranger = await bot.send(REQUESTER, "800000000000000006", [RECIPE_OPTION, MATERIALS_OPTION, { type: 6, name: "crafter", value: LEFT }]);

  assert.match(stranger.content, /not an active guild member/u);
  const longNote = await bot.send(REQUESTER, "800000000000000007", [RECIPE_OPTION, MATERIALS_OPTION, { type: 3, name: "note", value: "é".repeat(101) }]);

  assert.match(longNote.content, /Nothing was started/u);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 0);
});

test("a crafter releases a claimed order back to the open list, and nobody else can", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const order = await start("addon-release-0001");
  const act = (action: string, key: string, orderId = order.id) => runPreparedAddon(env, prepareAddonRequest(post(`/api/addon/orders/${action}`, { order_id: orderId }, key), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  const early = await act("release", keys.crafter);

  assert.equal(early?.status, 403, "an open order has no crafter, so nobody holds a claim to release");
  assert.deepEqual(await early?.json(), { error: "not_the_crafter" });
  assert.equal((await act("claim", keys.crafter))?.status, 200);

  const other = await act("release", keys.outsider);

  assert.equal(other?.status, 403);
  assert.deepEqual(await other?.json(), { error: "not_the_crafter" });
  const requester = await act("release", keys.requester);

  assert.equal(requester?.status, 403, "the requester cannot release the claim of a crafter");

  const released = decodeActionReply(await (await act("release", keys.crafter))?.json()).order;

  assert.equal(released.state, "open");
  assert.equal(released.crafter_id, null);
  assert.equal(released.claimed_at, null);
  assert.equal(released.expires_at, order.expires_at, "a released order keeps its deadline");
  assert.deepEqual(f.rows("SELECT state, crafter_id, claimed_at FROM guild_work_orders WHERE id = ?", order.id), [{ state: "open", crafter_id: null, claimed_at: null }]);

  const twice = await act("release", keys.crafter);

  assert.equal(twice?.status, 403, "a released order has no claim any more");
  assert.equal((await act("claim", keys.outsider))?.status, 200, "another crafter takes the released order");

  assert.equal((await act("ready", keys.outsider))?.status, 200);
  const late = await act("release", keys.outsider);

  assert.equal(late?.status, 409);
  assert.deepEqual(await late?.json(), { error: "wrong_state" });

  const expiring = await start("addon-release-0002");

  assert.equal((await act("claim", keys.crafter, expiring.id))?.status, 200);
  const past = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/release", { order_id: expiring.id }, keys.crafter), env, LATER, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(past?.status, 409);
  assert.deepEqual(await past?.json(), { error: "stale" });
});

test("an action that carries a command id is recorded with its change, and a retry returns the first result", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const order = await start("addon-receipt-0001");
  const act = (action: string, key: string, body: Readonly<Record<string, AddonJson>>) => runPreparedAddon(env, prepareAddonRequest(post(`/api/addon/orders/${action}`, { order_id: order.id, ...body }, key), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const rows = () => f.count("SELECT COUNT(*) AS n FROM guild_work_order_actions");

  const first = await act("claim", keys.crafter, { command_id: "cmd-claim-retry-0001" });

  assert.equal(first?.status, 200);
  assert.equal(rows(), 1);

  const retry = await act("claim", keys.crafter, { command_id: "cmd-claim-retry-0001" });

  assert.equal(retry?.status, 200);
  assert.equal(decodeActionReply(await retry?.json()).order.state, "claimed");
  assert.equal(rows(), 1, "a retry writes no second record");

  const rival = await act("claim", keys.outsider, { command_id: "cmd-claim-rival-0001" });

  assert.equal(rival?.status, 409);
  assert.equal(rows(), 2, "a refusal is recorded as the first outcome of its command");

  assert.equal((await act("release", keys.crafter, { command_id: "cmd-release-retry-0001" }))?.status, 200);
  const again = await act("claim", keys.crafter, { command_id: "cmd-claim-retry-0001" });

  assert.equal(again?.status, 200);
  assert.equal(decodeActionReply(await again?.json()).order.state, "claimed", "the first response, not the order as it is now");
  assert.deepEqual(f.rows("SELECT state, crafter_id FROM guild_work_orders WHERE id = ?", order.id), [{ state: "open", crafter_id: null }], "the retry did not apply the claim a second time");

  const wrongAction = await act("ready", keys.crafter, { command_id: "cmd-claim-retry-0001" });

  assert.equal(wrongAction?.status, 409);
  assert.deepEqual(await wrongAction?.json(), { error: "key_conflict" });

  const second = await start("addon-receipt-0002");
  const race = () => runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: second.id, command_id: "cmd-claim-race-0001" }, keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const [one, two] = await Promise.all([race(), race()]);

  assert.deepEqual([one?.status, two?.status], [200, 200]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_order_actions WHERE command_id = 'cmd-claim-race-0001'"), 1);

  const third = await start("addon-receipt-0003");
  const sameText = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: third.id, command_id: "cmd-claim-retry-0001" }, keys.outsider), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(sameText?.status, 200);

  assert.equal((await act("claim", keys.crafter, { command_id: "x" }))?.status, 400);
  assert.equal((await act("claim", keys.crafter, { command_id: 7 }))?.status, 400);
  const before = rows();
  const legacy = await start("addon-receipt-0004");

  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: legacy.id }, keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200);
  assert.equal(rows(), before);
});

test("a refusal is the first outcome of its command id: a retry returns it, and another action or order is a key conflict", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const order = await start("addon-first-outcome-0001");
  const other = await start("addon-first-outcome-0002");
  const act = (action: string, key: string, orderId: string, commandId: string, at = NOW) => runPreparedAddon(env, prepareAddonRequest(post(`/api/addon/orders/${action}`, { order_id: orderId, command_id: commandId }, key), env, at, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const state = () => f.rows("SELECT state, crafter_id FROM guild_work_orders WHERE id = ?", order.id);

  assert.equal((await act("claim", keys.crafter, order.id, "cmd-claim-first-0001"))?.status, 200);

  const refused = await act("claim", keys.outsider, order.id, "cmd-claim-rival-0002");

  assert.equal(refused?.status, 409);
  assert.deepEqual(await refused?.json(), { error: "already_claimed" });

  assert.equal((await act("release", keys.crafter, order.id, "cmd-release-first-0001"))?.status, 200);
  const retry = await act("claim", keys.outsider, order.id, "cmd-claim-rival-0002");

  assert.equal(retry?.status, 409, "the retry of a refused command must not be judged again");
  assert.deepEqual(await retry?.json(), { error: "already_claimed" });
  assert.deepEqual(state(), [{ state: "open", crafter_id: null }]);

  for (const [action, orderId] of [["ready", order.id], ["claim", other.id]] as const) {
    const reused = await act(action, keys.outsider, orderId, "cmd-claim-rival-0002");

    assert.equal(reused?.status, 409, `${action} on ${orderId}`);
    assert.deepEqual(await reused?.json(), { error: "key_conflict" });
  }

  assert.deepEqual(f.rows("SELECT state FROM guild_work_orders WHERE id = ?", other.id), [{ state: "open" }]);

  const missing = `wo_${"0".repeat(32)}`;

  assert.deepEqual(await (await act("cancel", keys.requester, missing, "cmd-cancel-missing-0001"))?.json(), { error: "unknown_order" });
  assert.deepEqual(await (await act("cancel", keys.requester, order.id, "cmd-cancel-missing-0001"))?.json(), { error: "key_conflict" });
});

test("a command that succeeded returns its first response for as long as the uploader can retry it", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const order = await start("addon-first-response-0001");
  const act = (action: string, key: string, commandId: string, at = NOW) => runPreparedAddon(env, prepareAddonRequest(post(`/api/addon/orders/${action}`, { order_id: order.id, command_id: commandId }, key), env, at, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const first = decodeActionReply(await (await act("claim", keys.crafter, "cmd-claim-first-0002"))?.json());

  assert.equal(first.order.state, "claimed");
  assert.equal(first.order.crafter_name, "Crafter");
  assert.equal((await act("release", keys.crafter, "cmd-release-first-0002"))?.status, 200);

  const retention = contract.limits.retry_horizon_days * 86_400_000 + 7 * 86_400_000;

  assert.ok(WORK_ORDER_RECEIPT_KEEP_MS >= retention, "D1 keeps a receipt at least a week longer than the uploader retries");

  const day = (days: number) => new Date(Date.parse(NOW) + days * 86_400_000).toISOString();

  for (const days of [0, contract.limits.retry_horizon_days + 1]) {
    const again = await act("claim", keys.crafter, "cmd-claim-first-0002", day(days));

    assert.equal(again?.status, 200, `after ${days} days`);
    assert.deepEqual(decodeActionReply(await again?.json()).order, first.order, `after ${days} days the response is the stored one`);
  }

  const kept = f.count("SELECT COUNT(*) AS n FROM guild_work_order_actions");

  await runEffect(f.d1, Effect.flatMap(WorkOrderStore, store => store.expireStale(day(contract.limits.retry_horizon_days + 7))));
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_order_actions"), kept, "a record inside the retention stays");
  await runEffect(f.d1, Effect.flatMap(WorkOrderStore, store => store.expireStale(day(WORK_ORDER_RECEIPT_KEEP_MS / 86_400_000 + 1))));
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_order_actions"), 0);
});

test("an action record from before the response column answers with the order as it is now", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const order = await start("addon-legacy-record-0001");
  const claim = () => runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: order.id, command_id: "cmd-claim-legacy-0001" }, keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal((await claim())?.status, 200);
  f.database.prepare("UPDATE guild_work_order_actions SET response = NULL").run();
  assert.equal(decodeActionReply(await (await claim())?.json()).order.state, "claimed");
});

test("the receipt and the change of an action are one transaction: no record without the change", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const order = await start("addon-transaction-0001");
  const batch = f.d1.batch?.bind(f.d1);

  assert.ok(batch);
  f.d1.batch = async statements => {
    await batch(statements.slice(0, 1).concat([f.d1.prepare("SELECT * FROM no_such_table")]));

    return [];
  };

  await assert.rejects(runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: order.id, command_id: "cmd-claim-atomic-0001" }, keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))));
  f.d1.batch = batch;

  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_order_actions"), 0, "a failed batch left a record");
  assert.deepEqual(f.rows("SELECT state FROM guild_work_orders WHERE id = ?", order.id), [{ state: "open" }]);
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: order.id, command_id: "cmd-claim-atomic-0001" }, keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200);
});

test("a request key that comes again with other content is refused, and the same content reads the same order", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  const first = await start("addon-digest-0001", { quantity: 2, note: "first" });
  const send = (fields: Readonly<Record<string, AddonJson>>) => runPreparedAddon(env, prepareAddonRequest(post(ORDERS, { request_key: "addon-digest-0001", recipe: "Stitch Runecloth Bag", quantity: 2, materials: "have", note: "first", ...fields }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  const same = decodeCreateReply(await (await send({}))?.json());

  assert.equal(same.created, false);
  assert.equal(same.order.id, first.id);

  for (const changed of [{ quantity: 3 }, { materials: "none" }, { note: "second" }, { recipe: "Runecloth Belt" }, { target_member_id: CRAFTER }]) {
    const response = await send(changed);

    assert.equal(response?.status, 409, JSON.stringify(changed));
    assert.deepEqual(await response?.json(), { error: "key_conflict" });
  }

  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 1, "no refused request wrote an order");

  f.database.prepare("UPDATE guild_work_orders SET content_digest = NULL").run();

  const profession = decodeProfessionRow(f.rows("SELECT profession, recipe_key FROM guild_work_orders WHERE id = ?", first.id)[0]);

  for (const same of [{}, { recipe: "stitch runecloth bag" }, { recipe: "Runecloth Bag" }, { recipe: `${profession.profession}:${profession.recipe_key}` }]) {
    const response = await send(same);

    assert.equal(response?.status, 200, JSON.stringify(same));
    assert.equal(decodeCreateReply(await response?.json()).order.id, first.id);
  }

  for (const changed of [{ quantity: 5 }, { materials: "none" }, { note: "second" }, { note: "" }, { recipe: "Runecloth Belt" }, { recipe: "Something else" }, { target_member_id: CRAFTER }]) {
    const response = await send(changed);

    assert.equal(response?.status, 409, JSON.stringify(changed));
    assert.deepEqual(await response?.json(), { error: "key_conflict" });
  }

  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 1);
});

test("the orders name the requester, the target and the crafter, and a name that is not safe is cleaned", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (9001, ?, 'Willow', 'Smith', 'mage', 'frost', 'ranged', 1)").run(REQUESTER);
  f.database.prepare("UPDATE members SET display_name = ? WHERE id = ?").run("Cra\u0007fter\nPrime", CRAFTER);
  const order = await start("addon-names-0001", { target_member_id: CRAFTER });

  assert.equal(order.requester_name, "Willow", "the main character names the requester");
  assert.equal(order.target_name, "Cra fter Prime", "the display name of a member with no character is cleaned");
  assert.equal(order.crafter_name, null);

  const claimed = decodeActionReply(await (await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/orders/claim", { order_id: order.id }, keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.json()).order;

  assert.equal(claimed.crafter_name, "Cra fter Prime");

  f.database.prepare("UPDATE members SET display_name = ? WHERE id = ?").run("\u0001", CRAFTER);
  const mine = decodeReadReply(await (await runPreparedAddon(env, prepareAddonRequest(get("/api/addon/orders/mine", keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.json()).orders;

  assert.equal(mine[0]?.crafter_name, null, "a name with nothing printable is no name");

  f.database.prepare("UPDATE members SET display_name = ? WHERE id = ?").run("é".repeat(60), CRAFTER);
  const long = decodeReadReply(await (await runPreparedAddon(env, prepareAddonRequest(get("/api/addon/orders/mine", keys.crafter), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.json()).orders;

  assert.equal(new TextEncoder().encode(long[0]?.crafter_name ?? "").length, 64, "a name is cut to 64 bytes at a character");

  const open = await start("addon-names-0002");
  const available = decodeReadReply(await (await runPreparedAddon(env, prepareAddonRequest(get("/api/addon/orders/available", keys.outsider), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.json()).orders.find(row => row.id === open.id);

  assert.equal(available?.requester_name, "Willow");
  assert.equal(available?.target_name, null);
  assert.equal(available?.target_member_id, null);
  assert.equal(available?.item_id, 14046);
  assert.equal(available?.recipe_id, 18405);

});

function filled(key: string, character: string, count: number | undefined): Readonly<Record<string, string>> {
  return count === undefined ? {} : { [key]: character.repeat(count) };
}

const contract = Schema.decodeUnknownSync(looseStruct({
  states: Schema.Array(Schema.String), bad_states: Schema.Array(Schema.String), materials: Schema.Array(Schema.String), bad_materials: Schema.Array(Schema.String),
  ops: Schema.Array(Schema.String), bad_ops: Schema.Array(Schema.String),
  limits: looseStruct({ quantity_max: Schema.Finite, note_bytes: Schema.Finite, recipe_bytes: Schema.Finite, read_max: Schema.Finite, retry_horizon_days: Schema.Finite }),
  create_specs: Schema.Array(Schema.Struct({
    name: Schema.String,
    spec: Schema.StructWithRest(Schema.Struct({ recipe_fill: Schema.optional(Schema.Finite), note_fill: Schema.optional(Schema.Finite) }), [Schema.Record(Schema.String, Schema.Json)]),
    valid: Schema.Boolean,
  })),
}))(JSON.parse(readFileSync(new URL("../../../addon/test/fixtures/work-orders-contract.json", import.meta.url), "utf8")));

test("the shared contract: limits, create requests, materials, states and operations are the ones of the addon and the installer", async t => {
  const { f, env, keys, start } = await fixture();

  t.after(() => f.database.close());
  assert.equal(contract.limits.quantity_max, WORK_ORDER_QUANTITY_MAX);
  assert.equal(contract.limits.note_bytes, WORK_ORDER_NOTE_MAX);
  assert.equal(contract.limits.read_max, WORK_ORDER_READ_MAX);

  for (const { name, spec, valid } of contract.create_specs) {
    const { recipe_fill: recipeFill, note_fill: noteFill, ...fields } = spec;

    const body = { request_key: "rq-contract-0001", ...fields, ...filled("recipe", "r", recipeFill), ...filled("note", "n", noteFill) };

    assert.equal(parseWorkOrderCreate(body) !== null, valid, name);
  }

  for (const materials of contract.materials) assert.notEqual(parseWorkOrderCreate({ request_key: "rq-contract-0001", recipe: "Flask", quantity: 1, materials }), null, materials);

  for (const materials of contract.bad_materials) assert.equal(parseWorkOrderCreate({ request_key: "rq-contract-0001", recipe: "Flask", quantity: 1, materials }), null, materials);

  const order = await start("addon-contract-0001");

  for (const state of contract.states) {
    f.database.prepare("UPDATE guild_work_orders SET state = ?, crafter_id = ?, closed_at = ? WHERE id = ?").run(state, CRAFTER, NOW, order.id);
    assert.equal(f.rows("SELECT state FROM guild_work_orders WHERE id = ?", order.id)[0]?.["state"], state);
  }

  for (const state of contract.bad_states) {
    assert.throws(() => f.database.prepare("UPDATE guild_work_orders SET state = ?, crafter_id = ?, closed_at = ? WHERE id = ?").run(state, CRAFTER, NOW, order.id), state);
  }

  for (const op of contract.ops) {
    const response = await runPreparedAddon(env, prepareAddonRequest(post(`/api/addon/orders/${op}`, { order_id: order.id }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

    assert.notEqual(response, null, op);
  }

  for (const op of contract.bad_ops.filter(name => name !== "")) {
    assert.equal(await runPreparedAddon(env, prepareAddonRequest(post(`/api/addon/orders/${op}`, { order_id: order.id }, keys.requester), env, NOW, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))), null, op);
  }
});
