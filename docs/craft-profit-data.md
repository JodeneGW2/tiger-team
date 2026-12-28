# Craft profit data

The `craft_profit` tool uses three fixed data sets. The code cannot show where they come from.

## What each recipe makes

`apps/bot/src/capabilities/craft-items-data.ts` is generated. Do not edit it. Each row is the recipe id, the made item id, the
number made, quality, item level, `gear`, bind on pickup and the item name. `gear` is `none` for an item that cannot
be disenchanted.

- The made item and its fields come from the Forever craft tooltips of Wowhead (`nether.wowhead.com/forever`).
- The "cannot be disenchanted" flag comes from the `ItemSparse` table of the Forever client on wago.tools, build
  `1.60.1.71542` (`Flags_0` bit `0x8000`). No tooltip shows it.
- A tooltip with no number made, or with `(0)`, counts as 1.

To add new recipes, export the recipe ids from production and run the script. A recipe that is not in the file is left
out of the ranking and counted.

```sh
node apps/bot/scripts/build-craft-items.ts <recipe-ids-file> <cache-file>
```

The ids file has the result of `SELECT recipe_id FROM addon_recipe_reagents WHERE item_name IS NOT NULL`. Use a new
cache file to read every tooltip again. Use the same cache file to continue after a stop. The script stops on an error
answer.

## Vendor prices

`VENDOR_PRICES` in `apps/bot/src/capabilities/craft-profit.ts` has the copper price of one unit of each good that a
vendor sells without a limit.

- The price is `BuyPrice / VendorStackCount` in the same `ItemSparse` table.
- That a vendor sells the good comes from its page on warcraft.wiki.gg, which describes Classic. Mote of Magic comes
  from its Forever Wowhead tooltip.
- No source was found for Imbued Vial, Sandpaper, Ghost Dye, Flask of Oil or the EZ-Thro and SAF-T parts, so they use
  auction house prices only. Winter Veil goods are seasonal and are left out too.

## Disenchant odds

`apps/bot/src/capabilities/disenchant.ts` has Classic facts. No source confirms them for Forever.

- Odds and counts: <https://warcraft.wiki.gg/wiki/Disenchanting_tables>.
- Required skill: <https://warcraft.wiki.gg/wiki/Disenchanting>. The client tables list no required skill.
- Item level ranges: the `ItemDisenchantLoot` table of the Forever client. It has no odds.

The averages were compared with observed Classic drops in
<https://github.com/alex-berliner/wow_classic_de_table>. That repository has no license, so no data was copied from
it. They agree except in two places:

- Uncommon weapons of item level 21 to 30 gave Greater Magic Essence there. The wiki table lists Lesser and Greater
  Astral Essence.
- Epic armor of item level 61 to 88 gave 2 to 4 Large Brilliant Shards there. The wiki table lists Nexus Crystals.

The Forever Arcane Salvager, which changes what disenchanting gives, is not counted.
