import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { toolAccess } from "../src/agent-tool-registry.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { craftCard, priceCard } from "../src/auction-house.ts";
import { AuctionHouse, DISABLED, GameData, WowheadUnavailable, ahPrice, craftCost, type AuctionPrice, type AuctionServices, type AuctionSnapshot, type GameItem, type Observation, type ResolvedRecipe } from "../src/capabilities/auction.ts";
import { ahPriceContract, craftCostContract } from "../src/capabilities/auction-contracts.ts";
import { textTool, toolDefinition } from "../src/capabilities/agent.ts";
import { RequestTime, whenApproved } from "../src/capabilities/contract.ts";
import { ownAction, PlainJsonInput } from "../src/capabilities/effect-parameters.ts";
import { buildDataReport } from "../src/report-data.ts";
import { run as runEffect, runPrepared, invokeCapability as invoke, runFake } from "./run-effect.ts";

import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { stageAuctionSnapshot } from "../src/auction-snapshot.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-12-07T15:30:00.000Z";

const SYNCED = "2026-12-07T15:00:00.000Z";

const TITANS = 13510;

const HOUR = 3_600_000;

const price = (minPrice: number, medianPrice: number, quantity: number): AuctionPrice => ({ kind: "commodity", minPrice, medianPrice, quantity, listings: 3 });

const hour = (time: string) => Math.floor(Date.parse(time) / HOUR);

class ClosedRun extends Error {}

const FLASK: ResolvedRecipe = { basis: "wowhead", source: "fixture", name: "Flask of the Titans", recipe: {}, makes: "Flask of the Titans", reagents: [{ item: "Gromsblood", itemId: 8846, count: 30 }], note: "" };

interface Fixture {
  readonly services: Context.Context<AuctionServices>;
  readonly snapshots: () => number;
}

function fixed(now = NOW, snapshot?: AuctionHouse["Service"]["snapshot"]): Fixture {
  let asked = 0;
  const history: readonly Observation[] = [[hour("2026-12-01T00:00:00Z"), 100_000, 110_000, 5], [hour("2026-12-07T10:00:00Z"), 120_000, 130_000, 5]];

  const listed: AuctionSnapshot = {
    syncedAt: SYNCED,
    prices: Effect.succeed(new Map([[TITANS, price(124_500, 131_000, 48)]])),
    history: (itemId, granularity) => Effect.succeed(itemId === TITANS && granularity === "hourly" ? history : []),
  };

  const items = (name: string): Effect.Effect<readonly GameItem[], WowheadUnavailable> => name === "Flask of the Titans" ? Effect.succeed([{ id: TITANS, name }]) : Effect.succeed([]);

  const services = Context.make(AuctionHouse, { snapshot: Effect.suspend(() => {
    asked += 1;

    return snapshot ?? Effect.succeed(listed);
  }) }).pipe(
    Context.add(GameData, { items, recipe: name => Effect.succeed(name === "Flask of the Titans" ? FLASK : null), recipes: () => Effect.succeed([]) }),
    Context.add(RequestTime, { now }),
  );

  return { services, snapshots: () => asked };
}

test("the tool definitions come from the decoded input of each contract", () => {
  assert.deepEqual(toolDefinition(ahPriceContract).function.parameters, {
    type: "object",
    properties: {
      item: { type: "string", description: "The item name, for example Flask of the Titans, or the item id." },
      history: { type: "string", enum: ["7d", "14d", "30d", "90d"], description: "Add the price history of this window." },
    },
    required: ["item"],
    additionalProperties: true,
  });

  assert.deepEqual(toolDefinition(craftCostContract).function.parameters, {
    type: "object",
    properties: {
      recipe: { type: "string", description: "The craft or the item it makes, for example Flask of the Titans." },
      count: { type: "integer", minimum: 1, maximum: 1_000, description: "The number of crafts. Default 1." },
    },
    required: ["recipe"],
    additionalProperties: true,
  });

  const tool = textTool(ahPrice, fixed().services, priceCard);
  assert.deepEqual(tool.definition, { type: "function", function: { name: "ah_price", description: ahPriceContract.description, parameters: toolDefinition(ahPriceContract).function.parameters } });
  assert.equal(tool.access, "read");
});

test("an approval gate runs the write only on confirm true, with the exact proposed target", async () => {
  const target = { channel: "100", text: "Set your professions." };
  const written: (typeof target)[] = [];

  const answer = (confirm: boolean | undefined) => runFake(whenApproved(confirm, target, {
    proposed: () => Effect.succeed("proposed"),
    approved: exact => Effect.sync(() => {
      written.push(exact);

      return "written";
    }),
  }));

  assert.deepEqual([await answer(undefined), await answer(false), written.length], ["proposed", "proposed", 0]);
  assert.equal(await answer(true), "written");
  assert.equal(written[0], target);
});

test("each contract has the access of its entry in the agent tool registry", () => {
  for (const contract of [ahPriceContract, craftCostContract]) assert.deepEqual(contract.access, toolAccess(contract.name), contract.name);
});

test("the handler runs on fixed services, and the request time decides the history window", async () => {
  const week = await invoke(ahPrice, { item: "Flask of the Titans", history: "7d" }, fixed().services);
  assert.ok(week.status === "ok" && week.history !== null);
  assert.deepEqual([week.itemId, week.name, week.minPrice, week.quantity, week.syncedAt], [TITANS, "Flask of the Titans", 124_500, 48, SYNCED]);
  assert.deepEqual([week.history.points, week.history.low, week.history.high, week.history.trendPercent], [2, 100_000, 120_000, 18.2]);

  const later = await invoke(ahPrice, { item: TITANS, history: "7d" }, fixed("2026-12-14T12:00:00.000Z").services);
  assert.ok(later.status === "ok" && later.history !== null);
  assert.deepEqual([later.history.points, later.history.trendPercent], [1, 0], "a week later only the last row starts the window");

  assert.deepEqual(await invoke(ahPrice, { item: "Nothing Real" }, fixed().services), { status: "unknown_item", message: "Wowhead has no Forever item named Nothing Real." });
  assert.deepEqual(await invoke(craftCost, { recipe: "Nothing Real" }, fixed().services), { status: "unknown_recipe", message: "I found no reagent list for Nothing Real in the guild scans or Wowhead's Forever data." });

  const craft = await invoke(craftCost, { recipe: "Flask of the Titans", count: 2 }, fixed().services);
  assert.ok(craft.status === "ok");
  assert.deepEqual([craft.unpriced, craft.complete, craft.finished?.total, craft.savesByCrafting], [["Gromsblood"], false, 249_000, null], "an unlisted reagent is never free");
});

test("a failing Wowhead search is a refusal of that read", async () => {
  const down = fixed();
  const services = Context.add(down.services, GameData, { items: () => Effect.fail(new WowheadUnavailable()), recipe: () => Effect.fail(new WowheadUnavailable()), recipes: () => Effect.succeed([]) });

  assert.deepEqual(await invoke(ahPrice, { item: "Flask of the Titans" }, services), { status: "lookup_failed", message: "The Wowhead lookup is unavailable, so I cannot find that item right now." });
  assert.deepEqual(await invoke(craftCost, { recipe: "Flask of the Titans" }, services), { status: "lookup_failed", message: "The Wowhead lookup is unavailable, so I cannot work out that craft right now." });
  assert.equal((await invoke(ahPrice, { item: "13510" }, services)).status, "ok", "an id needs no search");
});

test("the agent surface decodes leniently, and input that is not an object never reaches the handler", async () => {
  const fixture = fixed();
  const tool = textTool(ahPrice, fixture.services, priceCard);
  const craft = textTool(craftCost, fixture.services, craftCard);

  for (const args of ["null", "[]", "123", "\"text\"", "true"]) assert.deepEqual(JSON.parse(await runFake(tool.run(args))), { error: "The arguments must be a JSON object." }, args);
  assert.equal(fixture.snapshots(), 0, "no handler ran");

  const result = looseStruct({ status: Schema.String, text: Schema.String, history: Schema.optional(Schema.Unknown) });
  assert.equal(Schema.decodeUnknownSync(result)(JSON.parse(await runFake(tool.run("not json")))).status, "unknown_item", "text that is not JSON is no arguments");
  assert.equal(fixture.snapshots(), 1);
  assert.equal(Schema.decodeUnknownSync(result)(JSON.parse(await runFake(tool.run("{\"item\":13510,\"history\":\"1y\"}")))).history, null, "a number is an id, and a bad window drops out");

  const crafts = looseStruct({ status: Schema.Literal("ok"), count: Schema.Finite });
  const count = async (value: string) => Schema.decodeUnknownSync(crafts)(JSON.parse(await runFake(craft.run(`{"recipe":"Flask of the Titans","count":${value}}`)))).count;
  assert.deepEqual([await count("\"3\""), await count("2000"), await count("\"x\""), await count("2.5"), await count("null"), await count("true"), await count("[3]"), await count("{}"), await count("\"\"")], [3, 1, 1, 1, 1, 1, 1, 1, 1], "a count is read as a number, and a bad count is 1");
  assert.equal(Schema.decodeUnknownSync(looseStruct({ status: Schema.String }))(JSON.parse(await runFake(craft.run("{}")))).status, "unknown_recipe", "a missing recipe is empty");
});

test("a refusal is an answer with its card, and a defect keeps its own error on both surfaces", async () => {
  const closed = new ClosedRun("the run is closed");
  const broken = fixed(NOW, Effect.promise(() => Promise.reject(closed))).services;

  await assert.rejects(runFake(textTool(ahPrice, broken, priceCard).run("{\"item\":\"13510\"}")), error => error === closed);
  await assert.rejects(invoke(ahPrice, { item: "13510" }, broken), error => error === closed);

  const disabled = fixed(NOW, Effect.fail(DISABLED)).services;
  assert.deepEqual(JSON.parse(await runFake(textTool(ahPrice, disabled, priceCard).run("{\"item\":\"13510\"}"))), { ...DISABLED, text: DISABLED.message });
  assert.deepEqual(await invoke(craftCost, { recipe: "x" }, disabled), DISABLED);
});

async function auctionRead(stack: ReturnType<typeof quietStack>, bucket: MemoryAuctionBucket, question: string, tool: string, args: Record<string, string>, now: string) {
  const member = fixtureId("member.m07");
  const env = { ...stack.env, BLIZZARD_CLIENT_ID: "client-id-fixture", BLIZZARD_CLIENT_SECRET: "client-secret-fixture", AH_FILES: bucket };

  const channel = stack.sim.openDm(member);
  const run = stack.sim.say(channel, member, question);
  await stack.hook(run, channel, member, question, null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), run);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: member, guild: GUILD_ID, channel, dm: true, run, exp: Math.floor(Date.now() / 1_000) + RUN_TOKEN_SECONDS });

  const request = new Request(`https://tools.test/agent-tools/read/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: "call-1", arguments: JSON.stringify(args) }) });
  const response = await runPrepared(env, prepareAgentTool(request, env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), now));
  const body = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }))(await response.json());

  return { response, body, run };
}

test("code mode reads ah_price through the tool API, and the saved result builds the report", async t => {
  const stack = quietStack();
  t.after(() => stack.close());
  const bucket = new MemoryAuctionBucket();
  bucket.objects.set("fixture/current", { data: gzipSync(JSON.stringify([[TITANS, "commodity", 124_500, 131_000, 48, 9, SYNCED, SYNCED]])), uploaded: new Date(SYNCED) });
  stack.database.prepare("UPDATE ah_sync_state SET last_synced_at = ?, snapshot_version = ? WHERE id = 1").run(SYNCED, "fixture");
  const { response, body, run } = await auctionRead(stack, bucket, "what does a titans flask cost", "ah_price", { item: String(TITANS) }, new Date().toISOString());

  assert.equal(response.status, 200);
  assert.equal(body.isError, false);
  const read = Schema.decodeUnknownSync(looseStruct({ status: Schema.String, itemId: Schema.Finite, minPrice: Schema.Finite, text: Schema.String }))(JSON.parse(body.text));
  assert.deepEqual(Object.keys(read).sort(), ["history", "itemId", "kind", "listings", "medianPrice", "minPrice", "name", "quantity", "status", "syncedAt", "text"]);
  assert.deepEqual([read.status, read.itemId, read.minPrice], ["ok", TITANS, 124_500]);
  assert.match(read.text, /Cheapest: 12g 45s each/u);
  assert.equal(stack.toolCalls(run).at(-1)?.result, body.text, "the trace keeps the tool result");

  const report = await runEffect(stack.env.DB, buildDataReport(run, "ah_price", "StatGrid"));
  assert.deepEqual(report?.rows.map(row => row.cells), [[`Item ${TITANS}`, 124_500, 131_000, 48, 9]]);
});


test("craft_profit ranks the scanned recipes through the tool API, and one absurd listing does not win", async t => {
  const stack = quietStack();
  t.after(() => stack.close());
  const bucket = new MemoryAuctionBucket();
  const listed = (entries: readonly (readonly [number, number])[]) => new Map(entries.map(([id, copper]) => [id, price(copper, copper, 5)]));
  const now = new Date().toISOString();
  const weeksAgo = new Date(Date.parse(now) - 20 * 24 * HOUR).toISOString();
  const usual = await stageAuctionSnapshot(bucket, null, "usual", weeksAgo, new Set(["commodity"]), listed([[2589, 10], [2996, 100], [4344, 20]]));
  const version = await stageAuctionSnapshot(bucket, usual, "latest", now, new Set(["commodity"]), listed([[2589, 10], [2996, 100], [4344, 900_000]]));
  stack.database.prepare("UPDATE ah_sync_state SET last_synced_at = ?, snapshot_version = ? WHERE id = 1").run(now, version);

  const save = stack.database.prepare("INSERT INTO addon_recipe_reagents (recipe_id, profession, recipe_name, item_name, reagents, observed_at, member_id) VALUES (?, ?, ?, ?, ?, 1, 'scanner')");
  const linen = JSON.stringify([{ item_id: 2589, name: "Linen Cloth", count: 2 }]);
  save.run(2963, "tailoring", "Bolt of Linen Cloth", "Bolt of Linen Cloth", linen);
  save.run(3915, "tailoring", "Brown Linen Shirt", "Brown Linen Shirt", linen);
  save.run(3919, "engineering", "Rough Dynamite", "Rough Dynamite", linen);
  save.run(7418, "tailoring", "A real enchant", null, linen);
  const { body } = await auctionRead(stack, bucket, "how do I make gold with tailoring", "craft_profit", { sellAs: "auction", profession: "tailoring" }, now);

  assert.equal(body.isError, false, body.text);
  const read = Schema.decodeUnknownSync(looseStruct({ status: Schema.Literal("ok"), scannedRecipes: Schema.Finite, text: Schema.String, crafts: Schema.Array(looseStruct({ item: Schema.String, sellPrice: Schema.Finite, profit: Schema.Finite })) }))(JSON.parse(body.text));
  assert.equal(read.scannedRecipes, 2, "another profession and a real enchant are not read");
  assert.deepEqual(read.crafts.map(craft => [craft.item, craft.sellPrice, craft.profit]), [["Bolt of Linen Cloth", 100, 75], ["Brown Linen Shirt", 20, -1]]);
  assert.match(read.text, /loses 1c/u);
});

test("ownAction and PlainJsonInput reject inherited actions, accessors, custom prototypes, sparse arrays, and arrays with extra properties", () => {
  assert.equal(ownAction({ action: "edit" }), "edit");

  const nullProto = { action: "run" };
  Object.setPrototypeOf(nullProto, null);
  assert.equal(ownAction(nullProto), "run");

  const inherited: Schema.JsonObject = {};
  Object.setPrototypeOf(inherited, { action: "edit" });
  assert.equal(ownAction(inherited), undefined);

  const accessor: Schema.JsonObject = {};
  Object.defineProperty(accessor, "action", { get: () => "edit", enumerable: true });
  assert.equal(ownAction(accessor), undefined);

  const decodePlain = Schema.decodeUnknownOption(PlainJsonInput);
  assert.equal(Option.isSome(decodePlain({ ok: true, list: [1, "a", null] })), true);
  assert.equal(Option.isSome(decodePlain(nullProto)), true);

  class CustomBox {
    readonly value = 1;
  }

  assert.equal(Option.isNone(decodePlain({ nested: new CustomBox() })), true);

  const sparse: number[] = [];
  sparse.length = 2;
  assert.equal(Option.isNone(decodePlain(sparse)), true);

  const extraArray = [1];
  Object.defineProperty(extraArray, "tag", { value: 1, enumerable: true });
  assert.equal(Option.isNone(decodePlain(extraArray)), true);
});
