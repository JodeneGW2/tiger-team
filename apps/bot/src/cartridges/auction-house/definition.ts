import { AUCTION_HOUSE_ACCESS, ahPriceContract, craftCostContract, craftProfitContract } from "../../capabilities/auction-contracts.ts";
import { defineCartridgeDefinition, namedProgress } from "../types.ts";

const AUCTION_HOUSE_SKILL = `---
name: auction-house
description: Forever auction house: what an item costs, how a price moved, what a craft's reagents cost, whether to craft or buy, and how to make gold by crafting or disenchanting, from the hourly US Horde prices
tools: ah_price, craft_cost, craft_profit
uses: recipe_materials, guild_crafts
---

# Auction house prices

## When to use
- "What's Flask of the Titans going for on the AH?"
- "Is it cheaper to craft Flask of the Titans or buy it on the AH?"
- "What's the best disenchanting flip at 150 skill?"
- "What are the cheapest tailoring items to craft that disenchant into Greater Nether Essence?"

These do what \`/ah\` does. The prices are the Forever auction house (US Horde, Normal), copied once an hour. Any member can read them.

## How
Order: \`ah_price\` for one item. \`craft_cost\` for a craft; it finds the reagents and prices them itself<!-- if-tool:recipe_materials -->, so do not call \`recipe_materials\` first<!-- /if-tool -->.
- \`ah_price({ item, history? })\`: \`item\` is the item name or the item id. \`history\` is \`7d\`, \`14d\`, \`30d\` or \`90d\` and adds the low, high, average and trend of that window. Add it only when the member asks how the price moved.
- \`craft_cost({ recipe, count? })\`: \`recipe\` is the craft or the item it makes. \`count\` is the number of crafts (default 1, most recipes make one item). It returns each reagent with its lowest listing price, \`reagentCost\`, the finished item price and \`savesByCrafting\`.
- Read \`status\` first. \`ok\` has the prices. \`not_listed\` means that nobody is selling the item now: say so, and never call it free. \`unknown_item\` or \`unknown_recipe\` means that the name is not in the game data: ask for the exact name. \`no_data_yet\` and \`disabled\` mean prices are not available yet: say so in one line. \`lookup_failed\` means that Wowhead was down.
- Prices are copper. \`text\` is the same answer in gold, silver and copper; use it for the numbers.
- Give the age of the prices (\`syncedAt\`). The cheapest listing is the price to buy one now. For many units, the real price is higher when \`enoughForSale\` is false.
- A reagent in \`unpriced\` has no listing. The total then counts only the other reagents, so say it is a floor. Vendor items often have no listing.
- \`savesByCrafting\` is positive when crafting is cheaper than buying the finished item. It is null when a price is missing: do not say which is cheaper.

\`\`\`js
return JSON.parse(await tools.ah_price({ item: "Flask of the Titans", history: "7d" }));
\`\`\`

\`\`\`js
const cost = JSON.parse(await tools.craft_cost({ recipe: "Flask of the Titans", count: 5 }));
return cost;
\`\`\`

## Making gold
One \`craft_profit\` call answers it. Do not price crafts one by one with \`craft_cost\`, \`ah_price\` or \`game_lookup\`, and do not work out disenchant odds yourself.
- \`craft_profit({ sellAs, profession?, material?, enchantingSkill?, limit? })\`: \`sellAs\` is \`auction\` (sell the made item) or \`disenchant\` (sell its materials).
- \`flipValues\` is the most to pay for one item of an item level range to disenchant it. For "best flip", answer from it: compare with what such items cost on the auction house. \`null\` is unknown, not zero.
- With \`material\`, \`disenchant\` puts the cheapest way to get one first (\`costPerMaterial\`).
- \`cost\`, \`income\` and \`profit\` are for one craft of \`makes\` items. A reagent costs its typical listing, or the vendor price when that is cheaper, so \`craft_cost\` (cheapest listing) can differ. A craft without enough reagents for sale is left out.
- \`listings: 1\` means that one seller sets the price: say so.
- It covers only recipes from guild scans. Say what \`leftOut\` hides when the list is short.
- Give the age of the prices (\`syncedAt\`), say that money is after the 5% cut, and for disenchanting say that the odds are Classic odds, not confirmed for Forever.
<!-- if-tool:guild_crafts -->- To say who can make one: \`guild_crafts\`.
<!-- /if-tool -->
\`\`\`js
return JSON.parse(await tools.craft_profit({ sellAs: "disenchant", profession: "tailoring", material: "Greater Nether Essence" }));
\`\`\`

## When not
<!-- if-tool:recipe_materials -->- How many materials a craft needs, with no prices: \`recipe_materials\` (skill \`guild-crafts\`).
<!-- /if-tool --><!-- if-tool:guild_crafts -->- Who can craft something: \`guild_crafts\`.
<!-- /if-tool -->- Live loot and the auction house of other game versions: not covered here.
`;

export const auctionHouseCartridge = defineCartridgeDefinition({
  id: "auction-house",
  audience: "member",
  placement: { beforeGroup: "web-search", beforeTool: "web_search" },
  contracts: [ahPriceContract, craftCostContract, craftProfitContract] as const,
  access: {
    ah_price: AUCTION_HOUSE_ACCESS,
    craft_cost: AUCTION_HOUSE_ACCESS,
    craft_profit: AUCTION_HOUSE_ACCESS,
  } as const,
  progress: {
    ah_price: namedProgress("item", name => `Checking the auction house price of ${name}.`, "Checking the auction house price."),
    craft_cost: namedProgress("recipe", name => `Pricing the ${name} craft.`, "Pricing the craft."),
    craft_profit: "Ranking the guild's crafts by profit.",
  } as const,
  skills: [
    {
      file: "auction-house.md",
      markdown: AUCTION_HOUSE_SKILL,
    },
  ] as const,
  prompt: {
    report: {
      kindLabel: "auction",
      guidance: "Use the same history window for price comparisons.",
      sourceUses: ["ah_price for each item", "craft_cost for recipes"],
      cardGuidance: "For prices across items use ah_price with ComparisonTable. For price history use ah_price with history and TrendChart. For reagent costs use craft_cost with Breakdown.",
      canvasExample: "{\"answer\":\"Materials cost 16g less per flask. A 16g crafting fee would erase the savings.\",\"discord\":{\"kind\":\"Canvas\",\"title\":\"Flask costs\",\"sections\":[{\"type\":\"Report\",\"report\":{\"source\":\"craft_cost\",\"kind\":\"ComparisonTable\"}},{\"type\":\"Report\",\"report\":{\"source\":\"craft_cost\",\"kind\":\"Breakdown\"}}]}}",
      sourceExample: "Example after checking prices: {\"answer\":\"Buying the finished flask costs less. The lotus alone costs more than the flask.\",\"discord\":{\"source\":\"craft_cost\",\"kind\":\"ComparisonTable\"}}. Only use that conclusion if the results support it.",
      composerGuidance: "For craft_cost use ComparisonTable for make or buy and Breakdown for reagent costs.",
    },
  },
});
