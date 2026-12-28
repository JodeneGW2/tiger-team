import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { toolAccess } from "../src/agent-tool-registry.ts";
import { profitCard } from "../src/auction-house.ts";
import { AuctionHouse, AuctionSnapshotError, DISABLED, GameData, SNAPSHOT_UNAVAILABLE, craftProfit, type AuctionPrice, type AuctionServices, type Observation } from "../src/capabilities/auction.ts";
import { craftProfitContract } from "../src/capabilities/auction-contracts.ts";
import { textTool, toolDefinition } from "../src/capabilities/agent.ts";
import { RequestTime } from "../src/capabilities/contract.ts";
import { CRAFT_ITEMS, flipValues, rankCrafts, typicalWeekPrice, type ProfitQuery, type ScannedRecipe } from "../src/capabilities/craft-profit.ts";
import { LEVEL_RANGES, MATERIALS, levelRange, material, requiredSkill, type MaterialId } from "../src/capabilities/disenchant.ts";
import { invokeCapability as invoke, runFake } from "./run-effect.ts";

const BOLT = 2963;

const SHIRT = 3915;

const MACE = 3296;

const DYNAMITE = 3919;

const WAND = 14293;

const BOUND_HELM = 1_252_250;

const BOOTS = 12_088;

const BIG_MACE = 10_001;

const LINEN = 2589;

const BOLT_ITEM = 2996;

const THREAD = 2320;

const MACE_ITEM = 3491;

const STRANGE_DUST = 10_940;

const LESSER_ASTRAL = 10_998;

const GLIMMERING = 10_978;

const GREATER_NETHER: MaterialId = 11_175;

const price = (minPrice: number, quantity = 20, medianPrice = minPrice): AuctionPrice => ({ kind: "commodity", minPrice, medianPrice, quantity, listings: 3 });

const recipe = (recipeId: number, ...reagents: [itemId: number, count: number][]): ScannedRecipe => ({
  recipeId,
  profession: "tailoring",
  name: CRAFT_ITEMS.get(recipeId)?.name ?? `Recipe ${recipeId}`,
  reagents: reagents.map(([itemId, count]) => ({ item: `Item ${itemId}`, itemId, count })),
});

const prices = (entries: Readonly<Record<number, number>>) => new Map(Object.entries(entries).map(([id, copper]) => [Number(id), price(copper)]));

const query = (changes: Partial<ProfitQuery> = {}): ProfitQuery => ({ sellAs: "auction", material: null, enchantingSkill: undefined, ...changes });

const rank = (recipes: readonly ScannedRecipe[], listed: ReadonlyMap<number, AuctionPrice>, changes: Partial<ProfitQuery> = {}, week = new Map<number, number | null>()) =>
  rankCrafts(recipes, { prices: listed, week, query: query(changes) });

const MACE_PRICES = { [LINEN]: 10, [STRANGE_DUST]: 100, [LESSER_ASTRAL]: 1_000, [GLIMMERING]: 2_000 };

test("the generated data has what a craft makes, how many, and what cannot be disenchanted", () => {
  assert.ok(CRAFT_ITEMS.size > 990);
  assert.deepEqual(CRAFT_ITEMS.get(MACE), { itemId: MACE_ITEM, made: 1, quality: 2, itemLevel: 25, gear: "weapon", bindsOnPickup: false, name: "Heavy Bronze Mace" });
  assert.equal(CRAFT_ITEMS.get(DYNAMITE)?.made, 2);
  assert.equal(CRAFT_ITEMS.get(3920)?.made, 200, "ammunition");
  assert.equal(CRAFT_ITEMS.get(WAND)?.gear, "none", "the enchanter wands cannot be disenchanted");
  assert.equal(CRAFT_ITEMS.get(SHIRT)?.gear, "none");
  assert.equal(CRAFT_ITEMS.get(BOUND_HELM)?.bindsOnPickup, true);
  assert.ok([...CRAFT_ITEMS.values()].every(item => item.made >= 1 && item.name !== ""));
});

test("auction profit is the lowest listing after the 5% cut, less each reagent at its typical price", () => {
  const listed = prices({ [LINEN]: 10, [BOLT_ITEM]: 100, [THREAD]: 50, 4344: 1_000 });
  const ranking = rank([recipe(BOLT, [LINEN, 2]), recipe(SHIRT, [BOLT_ITEM, 1], [THREAD, 1])], listed);

  assert.deepEqual(ranking.crafts.map(craft => [craft.item, craft.cost, craft.sellPrice, craft.income, craft.profit, craft.unitsForSale]), [
    ["Brown Linen Shirt", 110, 1_000, 950, 840, 20],
    ["Bolt of Linen Cloth", 20, 100, 95, 75, 20],
  ]);
  assert.deepEqual(ranking.crafts[0]?.reagents, [{ item: `Item ${BOLT_ITEM}`, count: 1, unitPrice: 100, from: "auction" }, { item: `Item ${THREAD}`, count: 1, unitPrice: 10, from: "vendor" }]);
});

test("a short auction listing leaves the vendor available for the whole craft", () => {
  const listed = prices({ [BOLT_ITEM]: 100, 4344: 1_000 });
  listed.set(THREAD, price(9, 1));
  const shirt = rank([recipe(SHIRT, [BOLT_ITEM, 1], [THREAD, 2])], listed).crafts[0];

  assert.equal(shirt?.cost, 120);
  assert.equal(shirt.reagents[1]?.from, "vendor");
});

test("a vendor good takes the cheaper of the vendor and the auction house, and needs no listing", () => {
  const shirt = [recipe(SHIRT, [BOLT_ITEM, 1], [THREAD, 2])];

  assert.equal(rank(shirt, prices({ [BOLT_ITEM]: 100, [THREAD]: 3, 4344: 1_000 })).crafts[0]?.cost, 106);
  assert.equal(rank(shirt, prices({ [BOLT_ITEM]: 100, 4344: 1_000 })).crafts[0]?.cost, 120);
});

test("a craft needs enough reagents for sale, and one cheap unit does not set the cost", () => {
  const listed = prices({ [LINEN]: 10, [BOLT_ITEM]: 1_000 });

  assert.equal(rank([recipe(BOLT, [LINEN, 21])], listed).leftOut.unpricedReagents, 1);
  assert.equal(rank([recipe(BOLT, [LINEN, 20], [THREAD, 100])], listed).crafts.length, 1, "a vendor never runs out");

  const bait = new Map([...listed, [LINEN, price(1, 51, 1_000)]]);

  assert.equal(rank([recipe(BOLT, [LINEN, 10])], bait).crafts[0]?.cost, 10_000);
});

test("an incomplete or unsellable craft is left out and counted, never priced at 0", () => {
  const listed = prices({ [LINEN]: 10, 4344: 1_000, 250501: 9_000 });

  const ranking = rank([
    recipe(SHIRT, [LINEN, 1], [999_999, 1]),
    recipe(BOLT, [LINEN, 2]),
    recipe(BOUND_HELM, [LINEN, 1]),
    recipe(5, [LINEN, 1]),
  ], listed);

  assert.deepEqual(ranking.crafts, []);
  assert.deepEqual(ranking.leftOut, { noItemData: 1, unpricedReagents: 1, noListing: 1, bindsOnPickup: 1, unpricedMaterials: 0 });
});

test("a craft that makes more than one item earns for each of them", () => {
  const craft = rank([recipe(DYNAMITE, [LINEN, 1])], prices({ [LINEN]: 10, 4358: 100 })).crafts[0];

  assert.deepEqual([craft?.makes, craft?.cost, craft?.income, craft?.profit], [2, 10, 190, 180]);
});

test("the price of the week is what held for half of it, so one absurd listing does not win", () => {
  assert.equal(typicalWeekPrice([[80, 100], [100, 90_000]], 100), 100, "a price saved weeks ago still held for most of the week");
  assert.equal(typicalWeekPrice([[90, 100], [95, 200], [99, 90_000]], 100), 200);
  assert.equal(typicalWeekPrice([[100, 90_000]], 100), null, "a price first seen today is not a usual price");
  assert.equal(typicalWeekPrice([], 100), null);

  const listed = prices({ [LINEN]: 10, [BOLT_ITEM]: 100, 4344: 90_000 });
  const recipes = [recipe(BOLT, [LINEN, 2]), recipe(SHIRT, [LINEN, 1])];

  assert.equal(rank(recipes, listed).crafts[0]?.item, "Brown Linen Shirt");
  assert.deepEqual(rank(recipes, listed, {}, new Map([[4344, 20]])).crafts.map(craft => [craft.item, craft.sellPrice]), [["Bolt of Linen Cloth", 100], ["Brown Linen Shirt", 20]]);
  assert.equal(rank(recipes, listed, {}, new Map([[BOLT_ITEM, 500]])).crafts[1]?.sellPrice, 100, "a higher week price does not raise the current price");
});

test("the odds of each item level range add up to 100, and no two ranges of a quality overlap", () => {
  for (const range of LEVEL_RANGES) {
    for (const drops of [range.drops.armor, range.drops.weapon]) {
      assert.equal(drops.reduce((sum, drop) => sum + drop.chance, 0), 100, `${range.quality} ${range.from}`);
      assert.ok(drops.every(drop => drop.itemId in MATERIALS && drop.min >= 1 && drop.max >= drop.min));
    }

    assert.equal(LEVEL_RANGES.filter(other => other.quality === range.quality && other.from <= range.to && other.to >= range.from).length, 1);
  }

  for (let level = 5; level <= 99; level++) assert.ok(levelRange(2, level) && levelRange(3, level), `level ${level}`);
  assert.equal(levelRange(4, 39), null);
  assert.equal(levelRange(1, 30), null, "a common item is not disenchanted");
});

test("the enchanting skill limits what can be disenchanted", () => {
  assert.deepEqual([requiredSkill("uncommon", 20), requiredSkill("uncommon", 21), requiredSkill("uncommon", 50), requiredSkill("uncommon", 61), requiredSkill("rare", 10), requiredSkill("epic", 45)], [1, 25, 150, 225, 25, 125]);

  const listed = prices({ ...MACE_PRICES, 11_137: 100, 11_174: 100, 11_176: 100, [GREATER_NETHER]: 100, 11_177: 100, 11_178: 100 });
  const recipes = [recipe(MACE, [LINEN, 1]), recipe(BOOTS, [LINEN, 1])];
  const items = (skill: number) => rank(recipes, listed, { sellAs: "disenchant", enchantingSkill: skill }).crafts.map(craft => craft.item).sort();

  assert.deepEqual(items(24), []);
  assert.deepEqual(items(25), ["Heavy Bronze Mace"]);
  assert.deepEqual(items(150), ["Cindercloth Boots", "Heavy Bronze Mace"]);

  const flips = flipValues({ prices: listed, week: new Map(), query: query({ sellAs: "disenchant", enchantingSkill: 150 }) });

  const flipSkills = (skill: number) => flipValues({ prices: listed, week: new Map(), query: query({ sellAs: "disenchant", enchantingSkill: skill }) }).map(flip => `${flip.quality} ${flip.itemLevels}`);

  assert.ok(!flipSkills(100).includes("epic 40-45"), "an epic of item level 45 needs 125");
  assert.ok(flipSkills(200).includes("rare 56-60") && !flipSkills(200).includes("rare 61-99"));
  assert.equal(Math.max(...flips.map(flip => flip.enchantingSkill)), 150);
  assert.ok(flips.some(flip => flip.quality === "uncommon" && flip.itemLevels === "46-50"));
  assert.ok(flips.every(flip => flip.itemLevels !== "51-55"));
});

test("disenchant profit is the expected materials after the cut, and an unlisted material makes it unknown", () => {
  const recipes = [recipe(MACE, [LINEN, 1]), recipe(WAND, [LINEN, 1]), recipe(SHIRT, [LINEN, 1])];
  const ranking = rank(recipes, prices(MACE_PRICES), { sellAs: "disenchant" });

  assert.deepEqual(ranking.crafts.map(craft => [craft.item, craft.sellPrice, craft.income, craft.profit, craft.unitsForSale]), [["Heavy Bronze Mace", 1_400, 1_330, 1_320, null]]);
  assert.equal(ranking.crafts[0]?.disenchant?.enchantingSkill, 25);
  assert.deepEqual(ranking.leftOut, { noItemData: 0, unpricedReagents: 0, noListing: 0, bindsOnPickup: 0, unpricedMaterials: 0 });

  const green = (listed: ReadonlyMap<number, AuctionPrice>) => flipValues({ prices: listed, week: new Map(), query: query({ sellAs: "disenchant" }) }).find(flip => flip.quality === "uncommon" && flip.itemLevels === "21-25");

  assert.deepEqual([green(prices(MACE_PRICES))?.weapon, green(prices(MACE_PRICES))?.armor], [1_330, 760]);

  const noShard = prices({ [LINEN]: 10, [STRANGE_DUST]: 100, [LESSER_ASTRAL]: 1_000 });

  assert.deepEqual(rank([recipe(MACE, [LINEN, 1])], noShard, { sellAs: "disenchant" }).leftOut.unpricedMaterials, 1);
  assert.deepEqual([green(noShard)?.weapon, green(noShard)?.armor], [null, null]);
});

test("a wanted material keeps the crafts that give it, cheapest for one first", () => {
  const listed = prices({ ...MACE_PRICES, 11_176: 100, [GREATER_NETHER]: 100, 11_178: 100 }).set(LINEN, price(10, 1_000));
  const recipes = [recipe(BOOTS, [LINEN, 100]), recipe(MACE, [LINEN, 1]), recipe(BIG_MACE, [LINEN, 300])];
  const found = rank(recipes, listed, { sellAs: "disenchant", material: GREATER_NETHER }).crafts;

  assert.deepEqual(found.map(craft => [craft.item, craft.cost, craft.costPerMaterial]), [["Big Black Mace", 3_000, 2_667], ["Cindercloth Boots", 1_000, 3_333]]);
  assert.ok((found[1]?.profit ?? 0) > (found[0]?.profit ?? 0));
});

const NOW = "2026-12-22T15:30:00.000Z";

const TODAY = Math.floor(Date.parse(NOW) / 86_400_000);

function services(listed: ReadonlyMap<number, AuctionPrice>, recipes: readonly ScannedRecipe[], history: ReadonlyMap<number, readonly Observation[]> = new Map()) {
  const asked: (string | null)[] = [];
  const reads: string[] = [];

  const context: Context.Context<AuctionServices> = Context.make(AuctionHouse, {
    snapshot: Effect.succeed({
      syncedAt: NOW,
      prices: Effect.succeed(listed),
      history: (itemId: number, granularity: string) => Effect.sync(() => {
        reads.push(`${itemId} ${granularity}`);

        return history.get(itemId) ?? [];
      }),
    }),
  }).pipe(
    Context.add(GameData, { items: () => Effect.succeed([]), recipe: () => Effect.succeed(null), recipes: profession => Effect.sync(() => {
      asked.push(profession);

      return recipes;
    }) }),
    Context.add(RequestTime, { now: NOW }),
  );

  return { context, asked, reads };
}

test("craft_profit ranks in one call, with the week check, the profession and the limit", async () => {
  const fixed = services(prices({ [LINEN]: 10, [BOLT_ITEM]: 100, 4344: 90_000 }), [recipe(BOLT, [LINEN, 2]), recipe(SHIRT, [LINEN, 1])], new Map([[BOLT_ITEM, [[TODAY - 20, 100, 100, 1]]], [4344, [[TODAY - 20, 20, 20, 1], [TODAY, 90_000, 90_000, 1]]]]));
  const result = await invoke(craftProfit, { sellAs: "auction", profession: "tailoring", limit: 1 }, fixed.context);

  assert.ok(result.status === "ok");
  assert.deepEqual([result.rankedBy, result.crafts.map(craft => craft.item), result.flipValues, result.scannedRecipes], ["profit", ["Bolt of Linen Cloth"], [], 2]);
  assert.deepEqual(fixed.asked, ["tailoring"]);
  assert.deepEqual(fixed.reads.sort(), ["2996 daily", "4344 daily"]);
  assert.match(result.basis, /guild's in-game scans/u);
  assert.match(profitCard(result), /1\. Bolt of Linen Cloth \(tailoring\): cost 20c, back 95c, profit 75c, 20 for sale in 3 listings/u);
});

test("price spikes do not hide the crafts below them, and an item first seen today is left out", async () => {
  const sellable = [...new Map([...CRAFT_ITEMS].flatMap(([id, item]) => !item.bindsOnPickup && item.made === 1 ? [[item.itemId, id] as const] : []))].slice(0, 200);
  const steady = new Set(sellable.slice(0, 5).map(([itemId]) => itemId));
  const spikes = sellable.slice(5, 45);
  const listed = new Map([[LINEN, price(1)], ...[...sellable.slice(0, 5), ...spikes].map(([itemId]) => [itemId, price(steady.has(itemId) ? 1_000 : 900_000)] as const)]);
  const history = new Map([...listed.keys()].map((itemId, index) => [itemId, steady.has(itemId) ? [[TODAY - 9, 1_000, 1_000, 1]] : index % 2 === 0 ? [[TODAY, 900_000, 900_000, 1]] : [[TODAY - 9, 2, 2, 1], [TODAY, 900_000, 900_000, 1]]] satisfies [number, Observation[]]));
  const fixed = services(listed, sellable.map(([, recipeId]) => recipe(recipeId, [LINEN, 1])), history);
  const result = await invoke(craftProfit, { sellAs: "auction", limit: 5 }, fixed.context);

  assert.ok(result.status === "ok");
  assert.deepEqual(new Set(result.crafts.map(craft => craft.itemId)), steady);
  assert.equal(new Set(fixed.reads).size, fixed.reads.length, "no history is read twice");
  assert.ok(fixed.reads.length <= 80);
});

test("craft_profit for disenchanting checks only the materials, and says that the odds are Classic", async () => {
  const fixed = services(prices(MACE_PRICES), [recipe(MACE, [LINEN, 1])], new Map([[LESSER_ASTRAL, [[TODAY - 20, 400, 400, 1], [TODAY, 1_000, 1_000, 1]]], [STRANGE_DUST, [[TODAY - 20, 100, 100, 1]]], [GLIMMERING, [[TODAY - 20, 2_000, 2_000, 1]]]]));
  const result = await invoke(craftProfit, { sellAs: "disenchant", enchantingSkill: "150" }, fixed.context);

  assert.ok(result.status === "ok");
  assert.deepEqual(result.crafts.map(craft => [craft.item, craft.sellPrice]), [["Heavy Bronze Mace", 725]], "the materials use the price of the week too");
  assert.deepEqual(fixed.reads.map(read => Number.parseInt(read, 10)).sort((a, b) => a - b), [GLIMMERING, STRANGE_DUST, LESSER_ASTRAL].sort((a, b) => a - b));
  assert.match(result.basis, /Classic tables, not confirmed for Forever/u);
  assert.match(profitCard(result), /Most to pay for one item to disenchant/u);
});

test("craft_profit is one read-only tool that refuses what it cannot answer", async () => {
  assert.deepEqual(craftProfitContract.access, toolAccess("craft_profit"));
  assert.equal(craftProfitContract.annotations.readOnly, true);
  assert.deepEqual(toolDefinition(craftProfitContract).function.parameters, {
    type: "object",
    properties: {
      sellAs: { type: "string", enum: ["auction", "disenchant"], description: "auction: sell the made item on the auction house. disenchant: sell its disenchant materials." },
      profession: { type: "string", enum: ["alchemy", "blacksmithing", "cooking", "enchanting", "engineering", "first_aid", "leatherworking", "mining", "tailoring"], description: "Only the recipes of this profession." },
      material: { type: "string", description: "Only crafts that can disenchant into this material, for example Greater Nether Essence." },
      enchantingSkill: { type: "integer", minimum: 1, maximum: 600, description: "Leave out what this enchanting skill cannot disenchant." },
      limit: { type: "integer", minimum: 1, maximum: 15, description: "The number of crafts to return. Default 10." },
    },
    required: ["sellAs"],
    additionalProperties: true,
  });

  const fixed = services(new Map(), []);
  const named = await invoke(craftProfit, { sellAs: "disenchant", material: "greater nether essence" }, fixed.context);
  assert.ok(named.status === "ok" && named.material === "Greater Nether Essence" && named.rankedBy === "cost_per_material");

  const unknown = await invoke(craftProfit, { sellAs: "disenchant", material: "Arcane Dust" }, fixed.context);
  assert.ok(unknown.status === "unknown_material" && unknown.message.includes("Greater Nether Essence"));

  const tool = textTool(craftProfit, fixed.context, profitCard);

  for (const args of [
    {},
    { sellAs: "vendor" },
    { sellAs: "auction", limit: 16 },
    { sellAs: "auction", limit: true },
    { sellAs: "auction", limit: [3] },
    { sellAs: "auction", limit: "" },
    { sellAs: "auction", limit: null },
    { sellAs: "disenchant", enchantingSkill: true },
    { sellAs: "disenchant", enchantingSkill: [150] },
    { sellAs: "disenchant", enchantingSkill: "150.5" },
    { sellAs: "disenchant", enchantingSkill: 601 },
    { sellAs: "auction", profession: "fishing" },
  ]) {
    assert.match(await runFake(tool.run(JSON.stringify(args))), /do not fit craft_profit/u, JSON.stringify(args));
  }

  const disabled = Context.add(fixed.context, AuctionHouse, { snapshot: Effect.fail(DISABLED) });
  assert.deepEqual(await invoke(craftProfit, { sellAs: "auction" }, disabled), DISABLED);

  const missingPrices = Context.add(fixed.context, AuctionHouse, {
    snapshot: Effect.succeed({
      syncedAt: NOW,
      prices: Effect.fail(new AuctionSnapshotError({ reason: "missing", key: "v1/current" })),
      history: () => Effect.succeed([]),
    }),
  });

  assert.deepEqual(await invoke(craftProfit, { sellAs: "auction" }, missingPrices), SNAPSHOT_UNAVAILABLE);

  const corruptHistory = Context.add(fixed.context, AuctionHouse, {
    snapshot: Effect.succeed({
      syncedAt: NOW,
      prices: Effect.succeed(new Map([[11175, price(20_000)]])),
      history: () => Effect.fail(new AuctionSnapshotError({ reason: "corrupt", key: "v1/7" })),
    }),
  });

  assert.deepEqual(await invoke(craftProfit, { sellAs: "disenchant" }, corruptHistory), SNAPSHOT_UNAVAILABLE);
});

test("material resolves exact IDs and normalized names while rejecting leading zeros, exponents, inherited names, and unknown IDs", () => {
  assert.equal(material("10940"), 10940);
  assert.equal(material("  20725  "), 20725);
  assert.equal(material("Strange Dust"), 10940);
  assert.equal(material("  greater nether essence  "), 11175);
  assert.equal(material("NEXUS CRYSTAL"), 20725);

  for (const invalid of ["010940", "1.094e4", "1e4", "toString", "constructor", "__proto__", "99999", "0", ""]) {
    assert.equal(material(invalid), null, invalid);
  }
});
