import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { ToolAccess } from "../agent-tool-registry.ts";
import { defineContract, lenientOptional, lenientText } from "./contract.ts";

export const MAX_REAGENTS = 12;

export const MAX_SERIES = 48;

export const AH_HISTORY_WINDOWS = ["7d", "14d", "30d", "90d"] as const;

const HistoryWindow = Schema.Literals(AH_HISTORY_WINDOWS);

export type AhHistoryWindow = typeof HistoryWindow.Type;

export const MAX_PROFIT_CRAFTS = 15;

const CRAFT_PROFESSIONS = ["alchemy", "blacksmithing", "cooking", "enchanting", "engineering", "first_aid", "leatherworking", "mining", "tailoring"] as const;

const NameOrId = Schema.Union([Schema.String, Schema.Finite]).pipe(Schema.decodeTo(Schema.String, SchemaTransformation.transform<string, string | number>({ decode: String, encode: text => text })));

const WholeNumberString = Schema.String.check(Schema.isPattern(/^\s*\d+\s*$/u));

const wholeNumber = (minimum: number, maximum: number) => Schema.Union([Schema.Finite, WholeNumberString]).pipe(
  Schema.decodeTo(
    Schema.Int.check(Schema.isBetween({ minimum, maximum })),
    SchemaTransformation.transform<number, string | number>({ decode: Number, encode: value => value }),
  ),
);

const AhPriceInput = Schema.Struct({
  item: lenientText(NameOrId.annotate({ description: "The item name, for example Flask of the Titans, or the item id." }), ""),
  history: lenientOptional(HistoryWindow.annotate({ description: "Add the price history of this window." })),
});

const CraftCostInput = Schema.Struct({
  recipe: lenientText(Schema.String.annotate({ description: "The craft or the item it makes, for example Flask of the Titans." }), ""),
  count: lenientOptional(wholeNumber(1, 1_000).annotate({ description: "The number of crafts. Default 1." })),
});

const CraftProfitInput = Schema.Struct({
  sellAs: Schema.Literals(["auction", "disenchant"]).annotate({ description: "auction: sell the made item on the auction house. disenchant: sell its disenchant materials." }),
  profession: Schema.optionalKey(Schema.Literals(CRAFT_PROFESSIONS).annotate({ description: "Only the recipes of this profession." })),
  material: Schema.optionalKey(NameOrId.annotate({ description: "Only crafts that can disenchant into this material, for example Greater Nether Essence." })),
  enchantingSkill: Schema.optionalKey(wholeNumber(1, 600).annotate({ description: "Leave out what this enchanting skill cannot disenchant." })),
  limit: Schema.optionalKey(wholeNumber(1, MAX_PROFIT_CRAFTS).annotate({ description: "The number of crafts to return. Default 10." })),
});

const Copper = Schema.Finite;

const UtcTime = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/u));

const AhPoint = Schema.Struct({
  at: UtcTime,
  minPrice: Copper,
  medianPrice: Copper,
  quantity: Schema.Finite,
});

const AhHistory = Schema.Struct({
  window: HistoryWindow,
  granularity: Schema.Literals(["hourly", "daily"]),
  points: Schema.Finite,
  low: Copper,
  high: Copper,
  average: Copper,
  trendPercent: Schema.NullOr(Schema.Finite),
  series: Schema.Array(AhPoint).check(Schema.isMaxLength(MAX_SERIES)).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});

export type AhHistory = typeof AhHistory.Type;

const AhListed = Schema.Struct({
  status: Schema.Literal("ok"),
  itemId: Schema.Finite,
  name: Schema.NullOr(Schema.String),
  kind: Schema.Literals(["commodity", "item"]),
  minPrice: Copper,
  medianPrice: Copper,
  quantity: Schema.Finite,
  listings: Schema.Finite,
  syncedAt: Schema.String,
  history: Schema.NullOr(AhHistory),
});

const AhNotListed = Schema.Struct({ status: Schema.Literal("not_listed"), itemId: Schema.Finite, name: Schema.NullOr(Schema.String), syncedAt: Schema.String });

const AhPriceOutput = Schema.Union([AhListed, AhNotListed]);

export type PricesUnavailableStatus = typeof PricesUnavailableStatus.Type;

const PricesUnavailableStatus = Schema.Literals(["disabled", "no_data_yet", "snapshot_unavailable"]);

const AhPriceRefusal = Schema.Struct({ status: Schema.Union([PricesUnavailableStatus, Schema.Literals(["unknown_item", "lookup_failed"])]), message: Schema.String });

const CraftReagent = Schema.Struct({
  item: Schema.String,
  itemId: Schema.NullOr(Schema.Finite),
  perCraft: Schema.Finite,
  total: Schema.Finite,
  unitPrice: Schema.NullOr(Copper),
  cost: Schema.NullOr(Copper),
  enoughForSale: Schema.Boolean,
});

const CraftCostOutput = Schema.Struct({
  status: Schema.Literal("ok"),
  recipe: Schema.String,
  basis: Schema.Literals(["in_game_scan", "wowhead"]),
  count: Schema.Finite,
  reagents: Schema.Array(CraftReagent).check(Schema.isMaxLength(MAX_REAGENTS)),
  reagentCost: Copper,
  unpriced: Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_REAGENTS)),
  complete: Schema.Boolean,
  finishedQuantity: Schema.NullOr(Schema.Int),
  finished: Schema.NullOr(Schema.Struct({ itemId: Schema.Finite, name: Schema.NullOr(Schema.String), quantity: Schema.Int, unitPrice: Copper, total: Copper })),
  savesByCrafting: Schema.NullOr(Copper),
  syncedAt: Schema.String,
});

const ProfitCraftRow = Schema.Struct({
  recipe: Schema.String,
  profession: Schema.String,
  itemId: Schema.Finite,
  item: Schema.String,
  quality: Schema.Literals(["poor", "common", "uncommon", "rare", "epic", "legendary"]),
  itemLevel: Schema.Finite,
  gear: Schema.Literals(["armor", "weapon", "none"]),
  bindsOnPickup: Schema.Boolean,
  makes: Schema.Finite,
  reagents: Schema.Array(Schema.Struct({ item: Schema.String, count: Schema.Finite, unitPrice: Copper, from: Schema.Literals(["auction", "vendor"]) })).check(Schema.isMaxLength(MAX_REAGENTS)),
  cost: Copper,
  sellPrice: Copper,
  income: Copper,
  profit: Copper,
  unitsForSale: Schema.NullOr(Schema.Finite),
  listings: Schema.NullOr(Schema.Finite),
  disenchant: Schema.NullOr(Schema.Struct({
    enchantingSkill: Schema.Finite,
    materials: Schema.Array(Schema.Struct({ name: Schema.String, chance: Schema.Finite, min: Schema.Finite, max: Schema.Finite })),
  })),
  costPerMaterial: Schema.NullOr(Copper),
});

const CraftProfitOutput = Schema.Struct({
  status: Schema.Literal("ok"),
  sellAs: Schema.Literals(["auction", "disenchant"]),
  rankedBy: Schema.Literals(["profit", "cost_per_material"]),
  material: Schema.NullOr(Schema.String),
  crafts: Schema.Array(ProfitCraftRow).check(Schema.isMaxLength(MAX_PROFIT_CRAFTS)),
  flipValues: Schema.Array(Schema.Struct({
    itemLevels: Schema.String,
    quality: Schema.Literals(["uncommon", "rare", "epic"]),
    enchantingSkill: Schema.Finite,
    armor: Schema.NullOr(Copper),
    weapon: Schema.NullOr(Copper),
  })),
  leftOut: Schema.Struct({ noItemData: Schema.Finite, unpricedReagents: Schema.Finite, noListing: Schema.Finite, bindsOnPickup: Schema.Finite, unpricedMaterials: Schema.Finite }),
  scannedRecipes: Schema.Finite,
  basis: Schema.String,
  syncedAt: Schema.String,
});

const CraftProfitRefusal = Schema.Struct({ status: Schema.Union([PricesUnavailableStatus, Schema.Literal("unknown_material")]), message: Schema.String });

const CraftCostRefusal = Schema.Struct({ status: Schema.Union([PricesUnavailableStatus, Schema.Literals(["unknown_recipe", "lookup_failed"])]), message: Schema.String });

export type AhPriceRefusal = typeof AhPriceRefusal.Type;

export type CraftCostRefusal = typeof CraftCostRefusal.Type;

export type CraftProfitRefusal = typeof CraftProfitRefusal.Type;

export type CraftProfit = typeof CraftProfitOutput.Type;

export type AhPrice = typeof AhPriceOutput.Type;

export type CraftCost = typeof CraftCostOutput.Type;

export type CraftReagent = typeof CraftReagent.Type;

export const AUCTION_HOUSE_ACCESS = { access: "read", who: "member", where: "anywhere", private: false } as const satisfies ToolAccess;

const wowheadRead = { readOnly: true, destructive: false, idempotent: true, openWorld: true } as const;

export const ahPriceContract = defineContract({
  name: "ah_price",
  description: "Forever auction house price of an item. Reads the hourly copy of the US Horde Normal house: the cheapest price, the typical price and the units for sale, with the age of the data. Add history for the low, high, average and trend of 7d, 14d, 30d or 90d. item is the item name or the item id. Pass only the game name. If status is not ok, say what it says; never guess a price and never call an unlisted item free.",
  access: AUCTION_HOUSE_ACCESS,
  input: AhPriceInput,
  output: AhPriceOutput,
  failure: AhPriceRefusal,
  annotations: wowheadRead,
});

export const craftCostContract = defineContract({
  name: "craft_cost",
  description: "Cost of a craft at Forever auction house prices. Prices each reagent of the recipe at its lowest listing, adds them up, and compares with buying the finished item. count is the number of crafts (default 1). A reagent with no listing is named in unpriced and is never counted as free; then the total is only a floor. For the counts alone, use recipe_materials.",
  access: AUCTION_HOUSE_ACCESS,
  input: CraftCostInput,
  output: CraftCostOutput,
  failure: CraftCostRefusal,
  annotations: wowheadRead,
});

export const craftProfitContract = defineContract({
  name: "craft_profit",
  description: "Ranks the guild's scanned crafts by profit at Forever auction house prices, in one call. Use it for how to make gold by crafting, the best disenchanting flip, or the cheapest craft that disenchants into a material. sellAs auction sells the made item; disenchant sells its expected materials, and flipValues gives the most to pay for one item of each level range. With material, disenchant ranks by the cost for one material. Money is after the 5% auction cut. If status is not ok, say what it says.",
  access: AUCTION_HOUSE_ACCESS,
  input: CraftProfitInput,
  output: CraftProfitOutput,
  failure: CraftProfitRefusal,
  annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
});
