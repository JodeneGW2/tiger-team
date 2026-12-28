-- Invented loot lists for the Standings and History tests. The shape is the one the installer writes (addon/SYNC.md).
-- The file returns the table. Use dofile to read it.
local function row(id, position, name, class, credit, dec, turn, wins, qualified, is_new)
    return {member_id = id, position = position, name = name, class = class, display_name = name .. "#1", credit = credit,
        credit_dec = dec, turn = turn, wins = wins, qualified = qualified, new = is_new}
end

local function claimant(id, name, class, claim, credit, turn, in_group, reason)
    return {member_id = id, name = name, class = class, claim = claim, credit_before = credit, turn_before = turn,
        in_group = in_group, reason = reason}
end

return {
    schema = 1,
    generated_at = 1795651200 - 720,
    season = {name = "Season 1"},
    prized_items = 3,
    you = "m4",
    ledgers = {
        ordinary = {
            row("m1", 1, "Brackenfoot", "WARRIOR", "+4/3", 1.3333, 3, 0, true, false),
            row("m2", 2, "Solwyn", "PALADIN", "+1", 1, 1, 0, true, false),
            row("m3", 3, "Emberlash", "MAGE", "+5/6", 0.8333, 6, 0, false, false),
            row("m4", 4, "Thistlewick", "DRUID", "+1/2", 0.5, 4, 0, true, false),
            row("m5", 5, "Marrowgate", "ROGUE", "+1/2", 0.5, 8, 1, true, false),
            row("m6", 6, "Quillfen", "HUNTER", "+1/3", 0.3333, 5, 0, true, false),
            row("m7", 7, "Dunmere", "PRIEST", "0", 0, 2, 0, true, false),
            row("m8", 8, "Pellamine", "WARLOCK", "-1/4", -0.25, 9, 1, true, false),
            row("m9", 9, "Tavrin", "SHAMAN", "-3/4", -0.75, 7, 2, true, false),
            row("m10", 10, "Nimblecask", "MAGE", "0", 0, 10, 0, false, true),
        },
        prized = {
            row("m2", 1, "Solwyn", "PALADIN", "+3/4", 0.75, 2, 0, true, false),
            row("m3", 2, "Emberlash", "MAGE", "+1/4", 0.25, 6, 0, false, false),
            row("m4", 3, "Thistlewick", "DRUID", "+1/4", 0.25, 7, 0, true, false),
            row("m5", 4, "Marrowgate", "ROGUE", "-1/4", -0.25, 9, 1, true, false),
            row("m10", 5, "Nimblecask", "MAGE", "0", 0, 10, 0, false, true),
        },
        offspec = {
            row("m7", 1, "Dunmere", "PRIEST", "+1/2", 0.5, 3, 0, true, false),
            row("m4", 2, "Thistlewick", "DRUID", "0", 0, 1, 0, true, false),
            row("m9", 3, "Tavrin", "SHAMAN", "-1/2", -0.5, 4, 1, true, false),
        },
    },
    awards = {
        {id = "a6", at = 1795651200 - 3600, raid = "Blackwing Lair", boss = "Broodlord Lashlayer", item_id = 16964, item_name = "Gauntlets of Wrath",
            quality = 4, winner_id = "m2", winner = "Solwyn", winner_class = "PALADIN", kind = "prized", ledger = "prized",
            group = "Qualified main spec", n = 3, change = "-3/4", change_dec = -0.75, reason = "highest credit", claimants = {
                claimant("m2", "Solwyn", "PALADIN", "main", "+3/4", 2, true, "highest credit"),
                claimant("m4", "Thistlewick", "DRUID", "main", "+1/4", 7, true, "lower credit"),
                claimant("m5", "Marrowgate", "ROGUE", "main", "-1/4", 9, true, "lower credit"),
                claimant("m3", "Emberlash", "MAGE", "main", "+1/4", 6, false, "Recruit: a qualified member claimed."),
            }},
        {id = "a5", at = 1795651200 - 3700, raid = "Blackwing Lair", boss = "Broodlord Lashlayer", item_id = 18821, item_name = "Quick Strike Ring",
            quality = 4, winner_id = "m3", winner = "Emberlash", winner_class = "MAGE", kind = "need", ledger = "ordinary",
            group = "Main spec", n = 1, change = nil, change_dec = nil, reason = "only claimant", claimants = {
                claimant("m3", "Emberlash", "MAGE", "main", "+5/6", 6, true, "only claimant"),
            }},
        {id = "a4", at = 1795651200 - 3800, raid = "Blackwing Lair", boss = "Vaelastrasz the Corrupt", item_id = 19137, item_name = "Onslaught Girdle",
            quality = 4, winner_id = "m9", winner = "Tavrin", winner_class = "SHAMAN", kind = "offspec", ledger = "offspec",
            group = "Offspec", n = 2, change = "-1/2", change_dec = -0.5, reason = "earlier turn", claimants = {
                claimant("m9", "Tavrin", "SHAMAN", "offspec", "-1/2", 4, true, "earlier turn"),
                claimant("m7", "Dunmere", "PRIEST", "offspec", "+1/2", 3, true, "lower turn"),
                claimant("m1", "Brackenfoot", "WARRIOR", "pass", "+4/3", 3, false, "Passed."),
            }},
        {id = "a3", at = 1795651200 - 90000, raid = "Molten Core", boss = "Ragnaros", item_id = 19406, item_name = "Drake Fang Talisman",
            quality = 4, winner_id = "m4", winner = "Thistlewick", winner_class = "DRUID", kind = "need", ledger = "ordinary",
            group = "Main spec", n = 3, change = "-2/3", change_dec = -0.6667, reason = "highest credit", claimants = {
                claimant("m6", "Quillfen", "HUNTER", "main", "+1/3", 5, true, "lower credit"),
                claimant("m4", "Thistlewick", "DRUID", "main", "+1/2", 4, true, "highest credit"),
                claimant("m5", "Marrowgate", "ROGUE", "main", "+1/2", 8, true, "same credit, later turn"),
            }},
        {id = "a2", at = 1795651200 - 90100, raid = "Molten Core", boss = "Majordomo Executus", item_id = 18814, item_name = "Choker of the Fire Lord",
            quality = 4, winner_id = "m5", winner = "Marrowgate", winner_class = "ROGUE", kind = "assigned", group = nil, n = 0,
            claimants = {}},
        {id = "a1", at = 1795651200 - 90200, raid = "Molten Core", boss = "Majordomo Executus", item_id = 16918, item_name = "Netherwind Bindings",
            quality = 3, winner_id = "m7", winner = "Dunmere", winner_class = "PRIEST", kind = "free", n = 0, claimants = {}},
    },
    awards_total = 6,
}
