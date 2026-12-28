import { Buffer } from "node:buffer";
import { gzipSync } from "node:zlib";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { fixtureId } from "../corpus/world.ts";
import { auctionHouseTools } from "../src/cartridges/auction-house/runtime.ts";
import { handleAhCommand } from "../src/ah-commands.ts";
import { autocompleteSchema, handleAutocomplete } from "../src/autocomplete.ts";
import { run, runPure } from "./run-effect.ts";
import { formatCopper } from "../src/auction-money.ts";
import { craftCard, priceCard, readAhPrice, readCraftCost } from "../src/auction-house.ts";
import { ahPriceContract, craftCostContract } from "../src/capabilities/auction-contracts.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import type { CommandContext, CommandInput } from "../src/command-context.ts";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import { quietStack } from "./quiet-stack.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runOptional, effectTools } from "./bound-tools.ts";

const decodeAutocomplete = Schema.decodeUnknownSync(autocompleteSchema);


const NOW = "2026-12-07T15:30:00.000Z";

const SYNCED = "2026-12-07T15:00:00.000Z";

const SECRETS = { BLIZZARD_CLIENT_ID: "client-id-fixture", BLIZZARD_CLIENT_SECRET: "client-secret-fixture" } as const;

const TITANS = 13510;

const GROMSBLOOD = 8846;

const VIAL = 3371;

const ITEMS = new Map([["elixir of the mongoose", 13_452], ["crafted light shot", 8067], ["flask of the titans", TITANS], ["gromsblood", GROMSBLOOD], ["crystal vial", VIAL], ["mountain silversage", 13463]]);

const wowhead: typeof fetch = async input => {
  const url = new URL(String(input));

  if (url.host === "www.wowhead.com" && url.pathname === "/forever/search/suggestions-template") {
    const name = (url.searchParams.get("q") ?? "").toLowerCase();
    const id = ITEMS.get(name);

    return Response.json({ results: id === undefined ? [] : [{ type: 3, id, name: url.searchParams.get("q") ?? "" }] });
  }

  return new Response(null, { status: 404 });
};

const VERSION = "fixture";

const HOUR = 3_600_000;

const bucketAt = (time: string, unit: number) => Math.floor(Date.parse(time) / unit);

function setHistory(bucket: MemoryAuctionBucket, itemId: number, history: { hourly: number[][]; daily: number[][] }) {
  const header = Buffer.alloc(132);
  const part = Math.floor(itemId / 16) % 32;
  const data = gzipSync(JSON.stringify({ [itemId]: history }));

  for (let index = 0; index <= 32; index++) header.writeUInt32LE(header.length + (index <= part ? 0 : data.length), index * 4);
  bucket.objects.set(`${VERSION}/${itemId % 16}`, { data: Buffer.concat([header, data]), uploaded: new Date(SYNCED) });
}

function setPrices(bucket: MemoryAuctionBucket, vial = false, version = VERSION) {
  const rows = [
    [TITANS, "commodity", 124_500, 131_000, 48, 9, SYNCED, SYNCED],
    [GROMSBLOOD, "commodity", 2_150, 2_300, 300, 12, SYNCED, SYNCED],
  ];

  if (vial) rows.push([VIAL, "commodity", 50, 50, 1, 1, SYNCED, SYNCED]);
  bucket.objects.set(`${version}/current`, { data: gzipSync(JSON.stringify(rows)), uploaded: new Date(SYNCED) });
}

function open() {
  const stack = quietStack();
  const { database } = stack;

  const bucket = new MemoryAuctionBucket();
  database.prepare("UPDATE ah_sync_state SET last_synced_at = ?, snapshot_version = ? WHERE id = 1").run(SYNCED, VERSION);
  setPrices(bucket);
  setHistory(bucket, TITANS, { hourly: [], daily: [] });
  setHistory(bucket, GROMSBLOOD, { hourly: [], daily: [] });
  database.prepare("INSERT INTO addon_recipe_reagents (recipe_id, profession, recipe_name, item_name, reagents, observed_at, member_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(17635, "alchemy", "Flask of the Titans", "Flask of the Titans", JSON.stringify([{ item_id: GROMSBLOOD, name: "Gromsblood", count: 30 }, { name: "Crystal Vial", count: 1 }]), 1_795_651_200, "900000000000000001");

  return { stack, database, env: { ...stack.env, ...SECRETS, AH_FILES: bucket } };
}

test("copper reads as game money", () => {
  assert.equal(formatCopper(124_500), "12g 45s");
  assert.equal(formatCopper(120_000), "12g");
  assert.equal(formatCopper(4_510), "45s 10c");
  assert.equal(formatCopper(4_500), "45s");
  assert.equal(formatCopper(80), "80c");
  assert.equal(formatCopper(0), "0c");
  assert.equal(formatCopper(100_000_000), "10000g");
});

test("ah_price reads an item by name or id, and says why when it cannot", async t => {
  const { stack, database, env } = open();
  t.after(() => stack.close());

  const byName = await run(env, readAhPrice(env, wowhead, "flask of the titans"));
  assert.deepEqual(byName.status === "ok" && [byName.itemId, byName.name, byName.minPrice, byName.medianPrice, byName.quantity, byName.listings, byName.syncedAt], [TITANS, "flask of the titans", 124_500, 131_000, 48, 9, SYNCED]);
  assert.equal((await run(env, readAhPrice(env, wowhead, "item:13510"))).status, "ok");
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS))).status, "ok");
  assert.equal((await run(env, readAhPrice(env, wowhead, "99999"))).status, "not_listed", "an item with no listing is not priced at 0");
  env.AH_FILES.objects.set(`${VERSION}/current`, { data: gzipSync("[]"), uploaded: new Date(SYNCED) });
  const price = await run(env, readAhPrice(env, wowhead, "Elixir of the Mongoose", { now: NOW }));
  assert.equal(price.status, "not_listed");
  assert.match(priceCard(price), /no listing/u);
  assert.equal((await run(env, readAhPrice(env, wowhead, "no such item"))).status, "unknown_item");
  assert.equal((await run(env, readAhPrice(env, async () => new Response(null, { status: 503 }), "flask of the titans"))).status, "lookup_failed");
  assert.equal((await run(env, readAhPrice({ AH_FILES: env.AH_FILES }, wowhead, "13510"))).status, "disabled");

  database.prepare("UPDATE ah_sync_state SET snapshot_version = NULL").run();
  const beforeSync = await run(env, readAhPrice(env, wowhead, "13510"));
  assert.equal(beforeSync.status, "no_data_yet");
  assert.match(priceCard(beforeSync), /next hourly update/u);
  assert.equal((await run(env, readCraftCost(env, wowhead, "Flask of the Titans"))).status, "no_data_yet");
});

test("ah_price history: hourly for 7 and 14 days, daily for 30 and 90, with low, high, average and trend", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());
  setHistory(env.AH_FILES, TITANS, {
    hourly: [
      [bucketAt("2026-11-25T10:00:00Z", HOUR), 100_000, 110_000, 10],
      [bucketAt("2026-12-05T10:00:00Z", HOUR), 120_000, 130_000, 10],
      [bucketAt("2026-12-07T10:00:00Z", HOUR), 140_000, 150_000, 10],
    ],
    daily: [[bucketAt("2026-11-20T00:00:00Z", 24 * HOUR), 90_000, 95_000, 10]],
  });

  const week = await run(env, readAhPrice(env, wowhead, TITANS, { history: "7d", now: NOW }));
  assert.ok(week.status === "ok" && week.history !== null);
  assert.deepEqual(week.history, {
    window: "7d", granularity: "hourly", points: 3, low: 100_000, high: 140_000, average: 130_000, trendPercent: 36.4,
    series: [
      { at: "2026-11-25T10:00:00.000Z", minPrice: 100_000, medianPrice: 110_000, quantity: 10 },
      { at: "2026-12-05T10:00:00.000Z", minPrice: 120_000, medianPrice: 130_000, quantity: 10 },
      { at: "2026-12-07T10:00:00.000Z", minPrice: 140_000, medianPrice: 150_000, quantity: 10 },
    ],
  }, "the row before the window is the price at its start");

  const fortnight = await run(env, readAhPrice(env, wowhead, TITANS, { history: "14d", now: NOW }));
  assert.ok(fortnight.status === "ok" && fortnight.history?.points === 3 && fortnight.history.low === 100_000, "14 days reach back to the 25th");

  const month = await run(env, readAhPrice(env, wowhead, TITANS, { history: "30d", now: NOW }));
  assert.ok(month.status === "ok");
  assert.deepEqual(month.history, { window: "30d", granularity: "daily", points: 1, low: 90_000, high: 90_000, average: 95_000, trendPercent: null, series: [{ at: "2026-11-20T00:00:00.000Z", minPrice: 90_000, medianPrice: 95_000, quantity: 10 }] });
  assert.equal((await run(env, readAhPrice(env, wowhead, GROMSBLOOD, { history: "7d", now: NOW })).then(result => result.status === "ok" ? result.history : "no")), null);
});

test("ah_price history keeps at most 48 evenly spaced points, with the first and the last, and the tool result carries them", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());
  const start = Date.parse("2026-12-01T00:00:00Z") / HOUR;
  const hourly = Array.from({ length: 160 }, (_, index) => [start + index, 100_000 + index, 110_000 + index, 10]);
  setHistory(env.AH_FILES, TITANS, { hourly, daily: [] });

  const week = await run(env, readAhPrice(env, wowhead, TITANS, { history: "7d", now: NOW }));
  assert.ok(week.status === "ok" && week.history !== null);
  assert.equal(week.history.points, 160);
  assert.equal(week.history.series.length, 48);
  assert.deepEqual(week.history.series[0], { at: "2026-12-01T00:00:00.000Z", minPrice: 100_000, medianPrice: 110_000, quantity: 10 });
  assert.deepEqual(week.history.series.at(-1), { at: "2026-12-07T15:00:00.000Z", minPrice: 100_159, medianPrice: 110_159, quantity: 10 });
  assert.equal(week.history.low, 100_000, "the summary reads every point, not the shown ones");

  const times = week.history.series.map(point => Date.parse(point.at));
  assert.ok(times.every((time, index) => index === 0 || time > (times[index - 1] ?? 0)), "oldest first, no repeats");

  const tool = (effectTools(env, await run(env, auctionHouseTools(env, wowhead, NOW)))).find(item => item.definition.function.name === "ah_price");
  const traced = Schema.decodeUnknownSync(looseStruct({ history: looseStruct({ series: Schema.Array(looseStruct({ at: Schema.String })) }) }))(JSON.parse(await runOptional(tool?.run(JSON.stringify({ item: TITANS, history: "7d" }), { id: "call-1" })) ?? "null"));
  assert.equal(traced.history.series.length, 48);
});

test("craft_cost compares two crafts of light shot with 400 shots", async t => {
  const { stack, database, env } = open();
  t.after(() => stack.close());
  database.prepare("INSERT INTO addon_recipe_reagents (recipe_id, profession, recipe_name, item_name, reagents, observed_at, member_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(3920, "engineering", "Crafted Light Shot", "Crafted Light Shot", JSON.stringify([{ item_id: 2835, name: "Rough Stone", count: 1 }]), 1_795_651_200, "900000000000000001");
  const rows = [[8067, "commodity", 2, 2, 500, 1, SYNCED, SYNCED], [2835, "commodity", 100, 100, 5, 1, SYNCED, SYNCED]];
  env.AH_FILES.objects.set(`${VERSION}/current`, { data: gzipSync(JSON.stringify(rows)), uploaded: new Date(SYNCED) });
  const result = await run(env, readCraftCost(env, wowhead, "Crafted Light Shot", 2));

  assert.ok(result.status === "ok");
  assert.equal(result.finishedQuantity, 400);
  assert.equal(result.finished?.total, 800);
  assert.equal(result.savesByCrafting, 600);
  assert.match(craftCard(result), /Buying 400 Crafted Light Shot/u);
});

test("craft_cost keeps reagent costs and omits buying comparison when recipe yield is unknown", async t => {
  const { stack, database, env } = open();
  t.after(() => stack.close());

  const MYSTERY_ITEM = 999_001;
  database.prepare("INSERT INTO addon_recipe_reagents (recipe_id, profession, recipe_name, item_name, reagents, observed_at, member_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(999_001, "alchemy", "Mystery Bundle", "Mystery Bundle", JSON.stringify([{ item_id: GROMSBLOOD, name: "Gromsblood", count: 2 }]), 1_795_651_200, "900000000000000001");
  const rows = [[MYSTERY_ITEM, "commodity", 50_000, 50_000, 20, 4, SYNCED, SYNCED], [GROMSBLOOD, "commodity", 2_150, 2_150, 100, 5, SYNCED, SYNCED]];
  env.AH_FILES.objects.set(`${VERSION}/current`, { data: gzipSync(JSON.stringify(rows)), uploaded: new Date(SYNCED) });

  const mysteryWowhead: typeof fetch = async input => {
    const url = String(input);

    if (url.includes("Mystery%20Bundle")) {
      return Response.json({ results: [{ id: MYSTERY_ITEM, name: "Mystery Bundle", type: 3 }] });
    }

    return wowhead(input);
  };

  const result = await run(env, readCraftCost(env, mysteryWowhead, "Mystery Bundle", 2));
  assert.ok(result.status === "ok");
  assert.equal(result.reagentCost, 8_600);
  assert.equal(result.complete, true);
  assert.equal(result.finishedQuantity, null);
  assert.equal(result.finished, null);
  assert.equal(result.savesByCrafting, null);
  assert.match(craftCard(result), /yield is unknown/iu);
  assert.doesNotMatch(craftCard(result), /has no listing/iu);

  const missingOfferRows = [[GROMSBLOOD, "commodity", 2_150, 2_150, 100, 5, SYNCED, SYNCED], [VIAL, "commodity", 50, 50, 100, 5, SYNCED, SYNCED]];
  env.AH_FILES.objects.set(`${VERSION}/current`, { data: gzipSync(JSON.stringify(missingOfferRows)), uploaded: new Date(SYNCED) });
  const missingOffer = await run(env, readCraftCost(env, wowhead, "Flask of the Titans", 1));
  assert.ok(missingOffer.status === "ok");
  assert.equal(missingOffer.finishedQuantity, 1);
  assert.equal(missingOffer.finished, null);
  assert.equal(missingOffer.savesByCrafting, null);
  assert.match(craftCard(missingOffer), /has no listing/iu);
  assert.doesNotMatch(craftCard(missingOffer), /yield is unknown/iu);
});

test("craft_cost prices each reagent, names the one with no listing and never counts it as free", async t => {
  const { stack, database, env } = open();
  t.after(() => stack.close());

  const result = await run(env, readCraftCost(env, wowhead, "Recipe: Flask of the Titans", 2));
  assert.ok(result.status === "ok");
  assert.equal(result.reagents[1]?.enoughForSale, false, "a reagent with no listing is not for sale");
  assert.equal(result.basis, "in_game_scan");
  assert.deepEqual(result.reagents.map(reagent => [reagent.item, reagent.itemId, reagent.total, reagent.unitPrice, reagent.cost]), [["Gromsblood", GROMSBLOOD, 60, 2_150, 129_000], ["Crystal Vial", VIAL, 2, null, null]]);
  assert.equal(result.reagentCost, 129_000);
  assert.deepEqual(result.unpriced, ["Crystal Vial"]);
  assert.equal(result.complete, false);
  assert.equal(result.savesByCrafting, null, "no verdict when a price is missing");
  assert.deepEqual(result.finished, { itemId: TITANS, name: "Flask of the Titans", quantity: 2, unitPrice: 124_500, total: 249_000 });
  assert.match(craftCard(result), /Crystal Vial: no listing[\s\S]*Not counted: Crystal Vial[\s\S]*The real total is higher/u);

  setPrices(env.AH_FILES, true, "fixture-vial");
  database.prepare("UPDATE ah_sync_state SET snapshot_version = ? WHERE id = 1").run("fixture-vial");
  const full = await run(env, readCraftCost(env, wowhead, "flask of the titans", 1));
  assert.ok(full.status === "ok" && full.complete);
  assert.equal(full.reagentCost, 64_500 + 50);
  assert.equal(full.savesByCrafting, 124_500 - 64_550);
  assert.equal(full.reagents[1]?.enoughForSale, true);
  assert.match(craftCard(full), /Crafting saves 5g 99s/u);

  const short = await run(env, readCraftCost(env, wowhead, "flask of the titans", 1_000));
  assert.ok(short.status === "ok");
  assert.equal(short.reagents[0]?.enoughForSale, false, "300 for sale cannot fill 30000");

});

test("craft_cost refuses an unknown recipe, and the refusals are plain sentences", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());

  const unknown = await run(env, readCraftCost(env, wowhead, "Nothing Real", 1));
  assert.equal(unknown.status, "unknown_recipe");
  assert.equal((await run(env, readCraftCost({ AH_FILES: env.AH_FILES }, wowhead, "Flask of the Titans"))).status, "disabled");
  assert.match(craftCard(unknown), /no reagent list|Wowhead/u);
  assert.match(priceCard(await run(env, readAhPrice({ AH_FILES: env.AH_FILES }, wowhead, "1"))), /not set up/u);
});

test("the price card shows price, stock, age and a bulk price", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());

  const card = priceCard(await run(env, readAhPrice(env, wowhead, "flask of the titans")), 100);
  assert.match(card, /Cheapest: 12g 45s each\. Typical: 13g 10s\. For sale: 48 in 9 listings\./u);
  assert.match(card, /100 at the cheapest price: 1245g \(only 48 for sale, so it costs more\)\./u);
  assert.match(card, /Prices as of 2026-12-07 15:00 UTC\./u);
});

test("/ah is for active members and answers privately, with price or craft cost", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());
  const ctx: CommandContext = { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(wowhead, createDiscordGlobalLimit()), now: NOW };
  const member = fixtureId("member.m07");

  const input = (actorId: string, values: readonly (readonly [string, string | number])[]): CommandInput => ({ id: "1", actorId, token: "tok", channelId: null, name: "ah", path: ["ah"], values: new Map(values), users: {} });

  const reply = async (actor: string, values: readonly (readonly [string, string | number])[]) => {
    const response = await run(env, handleAhCommand(input(actor, values), ctx));

    return Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(4), data: Schema.Struct({ content: Schema.String, flags: Schema.Literal(64), allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }) }) }))(await response?.json()).data;
  };

  assert.equal((await reply("999999999999999999", [["item", "flask of the titans"]])).content, "This command is for active members.");
  assert.match((await reply(member, [["item", "flask of the titans"]])).content, /Cheapest: 12g 45s each/u);
  assert.match((await reply(member, [["item", "flask of the titans"], ["mode", "price"], ["count", 2]])).content, /2 at the cheapest price: 24g 90s/u);
  assert.match((await reply(member, [["item", "flask of the titans"], ["mode", "craft"], ["count", 2]])).content, /Gromsblood/u);
  assert.match((await reply(member, [["item", "flask of the titans"], ["mode", "craft"], ["count", 1500]])).content, /x1000: reagents/u);
  assert.equal(await run(env, handleAhCommand({ ...input(member, []), name: "craft" }, ctx)), null);
});

test("/ah is registered with a required item, a price or craft choice and a count of 1 to 1000", () => {
  const command = COMMAND_DEFINITIONS.find(entry => entry.name === "ah");

  assert.deepEqual(command?.options?.map(option => [option.name, option.type, "required" in option ? option.required : false]), [["item", 3, true], ["mode", 3, false], ["count", 4, false]]);
  const [item, mode, count] = command?.options ?? [];
  assert.ok(item?.type === 3 && item.max_length === 80);
  assert.deepEqual(mode?.type === 3 && mode.choices?.map(choice => choice.value), ["price", "craft"]);
  assert.ok(count?.type === 4 && count.min_value === 1 && count.max_value === 1000);
});

test("the two tools return the status and the card, and fail soft on bad input", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());
  const [price, craft] = effectTools(env, await run(env, auctionHouseTools(env, wowhead, NOW)));
  assert.ok(price && craft);

  const read = Schema.decodeUnknownSync(looseStruct({ status: Schema.String, text: Schema.String }));
  const ok = read(JSON.parse(await runPure(price.run('{"item":"flask of the titans","history":"7d"}'))));
  assert.equal(ok.status, "ok");
  assert.match(ok.text, /12g 45s/u);
  assert.equal(read(JSON.parse(await runPure(price.run("not json")))).status, "unknown_item");
  assert.equal(read(JSON.parse(await runPure(price.run('{"item":"flask of the titans","history":"1y"}')))).status, "ok", "a bad window is dropped");
  assert.equal(read(JSON.parse(await runPure(craft.run('{"recipe":"flask of the titans","count":"x"}')))).status, "ok");
  assert.equal(read(JSON.parse(await runPure(craft.run("{}")))).status, "unknown_recipe");
  assert.ok(price.definition.function.description?.split(". ")[0] !== undefined && (price.definition.function.description?.split(". ")[0]?.length ?? 99) < 70);
  assert.ok((craft.definition.function.description?.split(". ")[0]?.length ?? 99) < 70);
});

test("an item name is looked up as typed, so a recipe name finds the recipe and not the item it teaches", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());

  const found = new Map<string, readonly object[]>([
    ["recipe: flask of the titans", [{ type: 3, id: 13_510, name: "Flask of the Titans" }, { type: 3, id: 13_518, name: "Recipe: Flask of the Titans" }]],
    ["flask of the titans", [{ type: 3, id: 13_518, name: "Recipe: Flask of the Titans" }, { type: 3, id: 13_510, name: "Flask of the Titans" }]],
  ]);

  const transport: typeof fetch = async input => Response.json({ results: found.get((new URL(String(input)).searchParams.get("q") ?? "").toLowerCase()) ?? [] });
  const recipe = await run(env, readAhPrice(env, transport, "Recipe: Flask of the Titans"));
  assert.ok(recipe.status === "not_listed");
  assert.deepEqual([recipe.itemId, recipe.name], [13_518, "Recipe: Flask of the Titans"]);

  const flask = await run(env, readAhPrice(env, transport, "Flask of the Titans"));
  assert.ok(flask.status === "ok");
  assert.equal(flask.itemId, TITANS);
});

test("craft_cost tells a Wowhead outage from an unknown recipe, and no card speaks to the model", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());

  const unknown = await run(env, readCraftCost(env, wowhead, "Nothing Real", 1));
  assert.equal(unknown.status, "unknown_recipe");
  const outage = await run(env, readCraftCost(env, async () => new Response(null, { status: 503 }), "Nothing Real", 1));
  assert.equal(outage.status, "lookup_failed");

  for (const result of [unknown, outage]) assert.doesNotMatch(craftCard(result), /\bSay\b|do not guess|\bmodel\b/iu);
  assert.match(craftCard(outage), /unavailable/u);
  assert.match(craftCard(unknown), /no reagent list for Nothing Real/u);
});

test("a card stays under Discord's limit however much text Wowhead sends", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());
  const long = "A".repeat(3_000);

  const transport: typeof fetch = async () => Response.json({ results: [{ type: 3, id: TITANS, name: long }] });
  const priced = await run(env, readAhPrice(env, transport, "anything", { history: "7d", now: NOW }));
  assert.ok(priced.status === "ok");
  assert.ok(priceCard(priced, 5).length <= 1_900);
  assert.ok(priceCard({ status: "unknown_item", message: long }).length <= 1_900);
  assert.ok(craftCard({ status: "unknown_recipe", message: long }).length <= 1_900);

  const reagent = (index: number) => ({ item: `${long}${index}`, itemId: null, perCraft: 1, total: 1, unitPrice: null, cost: null, enoughForSale: false });
  const craft = craftCard({ status: "ok", recipe: long, basis: "wowhead", count: 1, reagents: [reagent(1), reagent(2)], reagentCost: 0, unpriced: [long], complete: false, finishedQuantity: null, finished: null, savesByCrafting: null, syncedAt: SYNCED });
  assert.ok(craft.length <= 1_900);

  const ctx: CommandContext = { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: NOW };
  const input: CommandInput = { id: "1", actorId: fixtureId("member.m07"), token: "tok", channelId: null, name: "ah", path: ["ah"], values: new Map([["item", "anything"]]), users: {} };
  assert.equal((await run(env, handleAhCommand(input, ctx)))?.status, 200, "the reply is built without a RangeError");
});

test("price history carries the row before the window forward, so a steady price still has a history", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());
  const baseline = bucketAt("2026-11-25T10:00:00Z", HOUR);
  setHistory(env.AH_FILES, GROMSBLOOD, { hourly: [[baseline, 2_150, 2_300, 10]], daily: [] });
  setHistory(env.AH_FILES, TITANS, { hourly: [[baseline, 100_000, 100_000, 10], [bucketAt("2026-12-06T10:00:00Z", HOUR), 124_500, 125_000, 10]], daily: [] });

  const steady = await run(env, readAhPrice(env, wowhead, GROMSBLOOD, { history: "7d", now: NOW }));
  assert.ok(steady.status === "ok");
  assert.deepEqual(steady.history, { window: "7d", granularity: "hourly", points: 1, low: 2_150, high: 2_150, average: 2_300, trendPercent: 0, series: [{ at: "2026-11-25T10:00:00.000Z", minPrice: 2_150, medianPrice: 2_300, quantity: 10 }] });

  const changed = await run(env, readAhPrice(env, wowhead, TITANS, { history: "7d", now: NOW }));
  assert.ok(changed.status === "ok");
  assert.deepEqual(changed.history, { window: "7d", granularity: "hourly", points: 2, low: 100_000, high: 124_500, average: 112_500, trendPercent: 25,
    series: [
      { at: "2026-11-25T10:00:00.000Z", minPrice: 100_000, medianPrice: 100_000, quantity: 10 },
      { at: "2026-12-06T10:00:00.000Z", minPrice: 124_500, medianPrice: 125_000, quantity: 10 },
    ],
  });
});

test("the slash reply and the agent tool text come from one handler, and the tools use the contract definitions", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());
  const ctx: CommandContext = { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(wowhead, createDiscordGlobalLimit()), now: NOW };
  const [price, craft] = effectTools(env, await run(env, auctionHouseTools(env, wowhead, NOW)));
  assert.ok(price && craft);

  const slash = async (values: readonly (readonly [string, string | number])[]) => {
    const response = await run(env, handleAhCommand({ id: "1", actorId: fixtureId("member.m07"), token: "tok", channelId: null, name: "ah", path: ["ah"], values: new Map(values), users: {} }, ctx));

    return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response?.json()).data.content;
  };

  const agent = async (tool: typeof price, args: Readonly<Record<string, string | number>>) => Schema.decodeUnknownSync(looseStruct({ text: Schema.String }))(JSON.parse(await runPure(tool.run(JSON.stringify(args))))).text;

  assert.equal(await slash([["item", "flask of the titans"]]), await agent(price, { item: "flask of the titans" }));
  assert.equal(await slash([["item", "flask of the titans"], ["mode", "craft"], ["count", 2]]), await agent(craft, { recipe: "flask of the titans", count: 2 }));
  assert.equal(await slash([["item", "no such item"]]), await agent(price, { item: "no such item" }), "a refusal reads the same");
  assert.deepEqual([price, craft].map(tool => tool.definition), [toolDefinition(ahPriceContract), toolDefinition(craftCostContract)]);
});

test("the tools answer a clean error for arguments that are not an object", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());

  for (const tool of effectTools(env, await run(env, auctionHouseTools(env, wowhead, NOW)))) {
    for (const args of ["null", "[]", "123", '"text"', "true"]) assert.deepEqual(JSON.parse(await runPure(tool.run(args))), { error: "The arguments must be a JSON object." }, `${tool.definition.function.name} ${args}`);
  }
});

test("/ah item suggests crafts, finished items and reagents, and never the soulbound BiS drops", async t => {
  const { stack, database, env } = open();
  t.after(() => stack.close());
  database.exec("PRAGMA foreign_keys = OFF");
  database.prepare("INSERT INTO bis_lists (id, class, spec, phase, version, status, kb_doc_id, created_at) VALUES (1, 'warrior', 'arms', 'phase 1', 1, 'approved', 'kb-bis', ?)").run(NOW);
  database.prepare("INSERT INTO bis_items (list_id, slot, rank, item_name, source) VALUES (1, 'head', 1, 'Flaming Tier Helm', 'raid')").run();

  const ask = async (value: string, command = "ah") => {
    const envelope = decodeAutocomplete({ id: "100000000000000001", type: 4, application_id: "100000000000000002", user: { id: "100000000000000003" }, data: { name: command, options: [{ type: 3, name: "item", value, focused: true }] } });

    return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ choices: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) }) }))(await (await run(env.DB, handleAutocomplete(envelope, NOW))).json()).data.choices.map(choice => choice.value);
  };

  assert.deepEqual(await ask("flask"), ["Flask of the Titans"]);
  assert.deepEqual(await ask("grom"), ["Gromsblood"], "a reagent of a scanned craft");
  assert.deepEqual(await ask("crystal"), ["Crystal Vial"]);
  assert.deepEqual(await ask("helm"), [], "no BiS item");
  assert.deepEqual(await ask("100%"), [], "a wildcard is plain text");
  assert.ok((await ask("")).length > 0 && !(await ask("")).includes("Flaming Tier Helm"));
  assert.deepEqual(await ask("helm", "loot"), ["Flaming Tier Helm"], "other commands keep the BiS list");
});

test("auction snapshot faults return snapshot_unavailable instead of escaping or looking like an empty market", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());

  env.AH_FILES.objects.set(`${VERSION}/current`, { data: gzipSync("[]"), uploaded: new Date(SYNCED) });
  const emptyMarket = await run(env, readAhPrice(env, wowhead, TITANS, { now: NOW }));
  assert.equal(emptyMarket.status, "not_listed");

  env.AH_FILES.objects.delete(`${VERSION}/current`);
  const missingPrice = await run(env, readAhPrice(env, wowhead, TITANS, { now: NOW }));
  assert.equal(missingPrice.status, "snapshot_unavailable");
  assert.match(priceCard(missingPrice), /snapshot/u);
  const missingCraft = await run(env, readCraftCost(env, wowhead, "Flask of the Titans", 1, NOW));
  assert.equal(missingCraft.status, "snapshot_unavailable");
  assert.match(craftCard(missingCraft), /snapshot/u);

  env.AH_FILES.objects.set(`${VERSION}/current`, { data: Buffer.from("not-valid-gzip"), uploaded: new Date(SYNCED) });
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS, { now: NOW }))).status, "snapshot_unavailable");

  env.AH_FILES.objects.set(`${VERSION}/current`, { data: gzipSync("{not json"), uploaded: new Date(SYNCED) });
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS, { now: NOW }))).status, "snapshot_unavailable");

  env.AH_FILES.objects.set(`${VERSION}/current`, { data: gzipSync(JSON.stringify({ not: "an array" })), uploaded: new Date(SYNCED) });
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS, { now: NOW }))).status, "snapshot_unavailable");

  env.AH_FILES.objects.set(`${VERSION}/current`, { data: gzipSync(JSON.stringify([[TITANS, "invalid_kind", 1, 1, 1, 1, SYNCED, SYNCED]])), uploaded: new Date(SYNCED) });
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS, { now: NOW }))).status, "snapshot_unavailable");

  setPrices(env.AH_FILES);
  env.AH_FILES.objects.delete(`${VERSION}/${TITANS % 16}`);
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS, { history: "7d", now: NOW }))).status, "snapshot_unavailable");

  env.AH_FILES.objects.set(`${VERSION}/${TITANS % 16}`, { data: Buffer.from("truncated"), uploaded: new Date(SYNCED) });
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS, { history: "7d", now: NOW }))).status, "snapshot_unavailable");

  const brokenBucket = {
    get: async () => { throw new Error("R2 unavailable"); },
    put: async () => {},
    list: async () => ({ objects: [] }),
    delete: async () => {},
  };

  assert.equal((await run(env, readAhPrice({ ...env, AH_FILES: brokenBucket }, wowhead, TITANS, { now: NOW }))).status, "snapshot_unavailable");
});

test("invalid auction history ranges and truncated history packs fail as snapshot_unavailable on direct and agent surfaces", async t => {
  const { stack, env } = open();
  t.after(() => stack.close());

  const [priceTool] = effectTools(env, await run(env, auctionHouseTools(env, wowhead, NOW)));
  assert.ok(priceTool);

  const readViaAgent = async () => Schema.decodeUnknownSync(looseStruct({ status: Schema.String }))(
    JSON.parse(await runPure(priceTool.run(JSON.stringify({ item: String(TITANS), history: "7d" })))),
  ).status;

  setPrices(env.AH_FILES);
  setHistory(env.AH_FILES, TITANS, { hourly: [[1e12, 20, 25, 5]], daily: [] });
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS, { history: "7d", now: NOW }))).status, "snapshot_unavailable");
  assert.equal(await readViaAgent(), "snapshot_unavailable");

  setHistory(env.AH_FILES, TITANS, {
    hourly: [
      [bucketAt("2026-12-06T10:00:00Z", HOUR), 10, 0, 5],
      [bucketAt("2026-12-07T10:00:00Z", HOUR), 10, 25, 5],
    ],
    daily: [],
  });
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS, { history: "7d", now: NOW }))).status, "snapshot_unavailable");
  assert.equal(await readViaAgent(), "snapshot_unavailable");

  setHistory(env.AH_FILES, TITANS, {
    hourly: [[bucketAt("2026-12-07T10:00:00Z", HOUR), 10, 25, 5]],
    daily: [],
  });

  const packKey = `${VERSION}/${TITANS % 16}`;
  const fullPack = env.AH_FILES.objects.get(packKey);
  assert.ok(fullPack !== undefined && fullPack.data.length > 132);

  env.AH_FILES.objects.set(packKey, { data: fullPack.data.subarray(0, 132), uploaded: fullPack.uploaded });
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS, { history: "7d", now: NOW }))).status, "snapshot_unavailable");
  assert.equal(await readViaAgent(), "snapshot_unavailable");

  env.AH_FILES.objects.set(packKey, { data: fullPack.data.subarray(0, 136), uploaded: fullPack.uploaded });
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS, { history: "7d", now: NOW }))).status, "snapshot_unavailable");

  setHistory(env.AH_FILES, TITANS, {
    hourly: [
      [bucketAt("2026-12-07T09:00:00Z", HOUR), 10, 1e308, 5],
      [bucketAt("2026-12-07T10:00:00Z", HOUR), 10, 1e308, 5],
    ],
    daily: [],
  });
  assert.equal((await run(env, readAhPrice(env, wowhead, TITANS, { history: "7d", now: NOW }))).status, "snapshot_unavailable");
  assert.equal(await readViaAgent(), "snapshot_unavailable");
});
