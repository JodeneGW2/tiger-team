-- Ported TypeScript test vectors (packages/core/test/quartermaster.test.ts) plus Lua rule tests.
local Rule = assert(dofile("addon/TigerQuartermaster/Rule.lua"))

local count = 0
local function equal(a, b, msg)
    assert(a == b, (msg and (msg .. ": ") or "") .. tostring(a) .. " ~= " .. tostring(b))
end

local function list_equal(a, b, msg)
    equal(#a, #b, (msg or "length") .. " length")
    for i = 1, #a do
        equal(a[i], b[i], (msg or "item") .. "[" .. i .. "]")
    end
end

local function test(name, fn)
    local ok, err = pcall(fn)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    count = count + 1
    print("PASS " .. name)
end

local function claimants_by_name(decision)
    local rows = {}
    for _, c in ipairs(decision.claimants) do rows[c.name] = c end
    return rows
end

test("credit is exact and reduced (TS vector 1)", function()
    equal(Rule.credit_text(Rule.add_credit(Rule.credit(1, 3), Rule.credit(1, 6))), "+1/2")
    equal(Rule.credit_text(Rule.add_credit(Rule.credit(1, 3), Rule.credit(-1, 1))), "-2/3")
    equal(Rule.credit_text(Rule.ZERO), "0")
    equal(Rule.credit_text(Rule.credit(2, -4)), "-1/2")
    equal(Rule.credit_fraction(Rule.credit(1, 3)), "1/3")
    equal(Rule.credit_fraction(Rule.credit(-2, 3)), "-2/3")
    equal(Rule.credit_text(assert(Rule.parse_credit("1/3"))), "+1/3")
    equal(Rule.credit_text(assert(Rule.parse_credit("-5/6"))), "-5/6")
    local bad = Rule.parse_credit("1/0")
    equal(bad, nil)
end)

test("exact arithmetic does not round 1/3 vs 23/70 or overflow large denominators", function()
    local a = Rule.credit(1, 3)
    local b = Rule.credit(23, 70)
    equal(Rule.compare_credit(a, b), 1)
    -- Sum 1/1 + 1/2 + ... + 1/40 without precision loss (LCM(1..40) > 2^53).
    local total = Rule.ZERO
    for d = 1, 40 do
        total = Rule.add_credit(total, Rule.credit(1, d))
    end
    local back = total
    for d = 1, 40 do
        back = Rule.add_credit(back, Rule.credit(-1, d))
    end
    equal(Rule.credit_text(back), "0")
end)

test("policy four-drop example gives published balances and order (TS vector 2, section 5)", function()
    local records = {
        Alex = { credit = Rule.ZERO, turn = 1 },
        Blair = { credit = Rule.ZERO, turn = 2 },
        Casey = { credit = Rule.ZERO, turn = 3 },
        Drew = { credit = Rule.ZERO, turn = 4 },
    }
    local next_turn = 5
    local winners = {}
    local drops = {
        { "Alex", "Blair", "Casey" },
        { "Blair", "Casey", "Drew" },
        { "Alex", "Casey", "Drew" },
        { "Alex", "Blair" },
    }
    for _, claimants in ipairs(drops) do
        local group = {}
        for i = 1, #claimants do
            local name = claimants[i]
            group[i] = { memberId = name, credit = records[name].credit, turn = records[name].turn }
        end
        local ranked = Rule.rank_group(group)
        assert(ranked and ranked.contested)
        winners[#winners + 1] = ranked.winner.memberId
        for member_id, change in pairs(ranked.changes) do
            records[member_id].credit = Rule.add_credit(records[member_id].credit, change)
        end
        records[ranked.winner.memberId].turn = next_turn
        next_turn = next_turn + 1
    end

    list_equal(winners, { "Alex", "Blair", "Casey", "Alex" }, "winners")
    equal(Rule.credit_text(records.Alex.credit), "-5/6")
    equal(Rule.credit_text(records.Blair.credit), "+1/6")
    equal(Rule.credit_text(records.Casey.credit), "0")
    equal(Rule.credit_text(records.Drew.credit), "+2/3")

    local order = { "Alex", "Blair", "Casey", "Drew" }
    table.sort(order, function(l, r) return records[l].turn < records[r].turn end)
    list_equal(order, { "Drew", "Blair", "Casey", "Alex" }, "turn order")
end)

test("reasons match the loot-system page (TS vector 3)", function()
    local tie = Rule.rank_group({
        { memberId = "Alex", credit = Rule.credit(1, 2), turn = 2 },
        { memberId = "Blair", credit = Rule.credit(1, 2), turn = 4 },
        { memberId = "Casey", credit = Rule.ZERO, turn = 1 },
    })
    equal(tie.reasons.Alex, "Wins: equal credit, earlier turn.")
    equal(tie.reasons.Blair, "Equal credit, later turn.")
    equal(tie.reasons.Casey, "Lower credit.")

    local alone = Rule.rank_group({
        { memberId = "Erin", credit = Rule.credit(-3, 1), turn = 9 },
    })
    equal(alone.contested, false)
    equal(next(alone.changes), nil)
    equal(alone.reasons.Erin, "Wins: the only claim in its group, so the item is free. No credit or turn changes.")
end)

test("main spec before offspec; prized qualified before recruit (TS vector 4)", function()
    local recruit = { memberId = "recruit", claim = "main", qualified = false }
    local offspec = { memberId = "offspec", claim = "offspec", qualified = true }
    local passer = { memberId = "passer", claim = "pass", qualified = true }
    local claims = { recruit, offspec, passer }

    local g1 = Rule.select_group(false, claims)
    equal(g1.name, "main"); equal(g1.ledger, "ordinary"); list_equal(g1.memberIds, { "recruit" })

    local g2 = Rule.select_group(true, claims)
    equal(g2.name, "recruit main"); equal(g2.ledger, "prized"); list_equal(g2.memberIds, { "recruit" })

    local g3 = Rule.select_group(true, { recruit, offspec, passer, { memberId = "vet", claim = "main", qualified = true } })
    equal(g3.name, "qualified main"); equal(g3.ledger, "prized"); list_equal(g3.memberIds, { "vet" })

    local g4 = Rule.select_group(false, { offspec, passer })
    equal(g4.name, "offspec"); equal(g4.ledger, "offspec"); list_equal(g4.memberIds, { "offspec" })

    equal(Rule.select_group(false, { passer }), nil)
    equal(Rule.outside_reason("qualified main", { memberId = "recruit", claim = "main", qualified = false }), "Qualified claims exist.")
    equal(Rule.outside_reason("main", { memberId = "offspec", claim = "offspec", qualified = true }), "Main-spec claims exist.")
    equal(Rule.outside_reason("recruit main", { memberId = "offspec", claim = "offspec", qualified = true }), "Main-spec claims exist.")
    equal(Rule.outside_reason("qualified main", passer), "Passed.")
end)

test("character matching handles full name, unique first name, ambiguous first name, and realm suffix", function()
    local chars = {
        { name = "Alder Stone", member = "Alder", class = "WARRIOR", main = true },
        { name = "Blair Oak", member = "Blair", class = "MAGE", main = true },
        { name = "Blair Ash", member = "BlairTwo", class = "PRIEST", main = true },
    }
    equal(Rule.match_character("alder stone", chars).name, "Alder Stone")
    equal(Rule.match_character("Alder Stone-Forever", chars).name, "Alder Stone")
    equal(Rule.match_character("Alder", chars).name, "Alder Stone")
    equal(Rule.match_character("Alder-Forever", chars).name, "Alder Stone")
    -- Ambiguous one-word first name must not match.
    equal(Rule.match_character("Blair", chars), nil)
    equal(Rule.match_character("Blair Oak", chars).name, "Blair Oak")
    equal(Rule.match_character("Unknown", chars), nil)
end)

test("batch order matches SYNC.md 32-bit FNV-1a test vectors", function()
    equal(Rule.batch_order_key(""), 2166136261)
    equal(Rule.batch_order_key("a"), 3826002220)
    equal(Rule.batch_order_key("1:57:Ragnaros:Creature-0-4372-409-11502-0000:1"), 3892959406)
    equal(Rule.batch_order_key("1:57:Ragnaros:Creature-0-4372-409-11502-0000:2"), 3876181787)
    equal(Rule.batch_order_key("1:57:Ragnaros:Creature-0-4372-409-11502-0000:3"), 3859404168)

    local seed = "1:57:Ragnaros"
    local prized = { "Band of Accuria" }
    local items_a = Rule.sort_batch_items({
        { slot_key = "Creature-0-4372-409-11502-0000:2", item_id = 18805, name = "Core Hound Tooth" },
        { slot_key = "Creature-0-4372-409-11502-0000:3", item_id = 18803, name = "Finkle's Lava Dredger" },
        { slot_key = "Creature-0-4372-409-11502-0000:1", item_id = 17063, name = "Band of Accuria" },
    }, prized, seed)
    local items_b = Rule.sort_batch_items({
        { slot_key = "Creature-0-4372-409-11502-0000:3", item_id = 18803, name = "Finkle's Lava Dredger" },
        { slot_key = "Creature-0-4372-409-11502-0000:1", item_id = 17063, name = "Band of Accuria" },
        { slot_key = "Creature-0-4372-409-11502-0000:2", item_id = 18805, name = "Core Hound Tooth" },
    }, prized, seed)
    list_equal(
        { items_a[1].slot_key, items_a[2].slot_key, items_a[3].slot_key },
        {
            "Creature-0-4372-409-11502-0000:1",
            "Creature-0-4372-409-11502-0000:3",
            "Creature-0-4372-409-11502-0000:2",
        },
        "SYNC.md batch order"
    )
    list_equal(
        { items_b[1].slot_key, items_b[2].slot_key, items_b[3].slot_key },
        { items_a[1].slot_key, items_a[2].slot_key, items_a[3].slot_key },
        "order independence"
    )
end)

test("decide_item handles live claims, passes, N=1, N=0, and multi-item saved batch order", function()
    local characters = {
        { name = "Alex", member = "Alex", class = "WARRIOR", role = "tank", spec = "Protection", qualified = true, main = true },
        { name = "Blair", member = "Blair", class = "ROGUE", role = "dps", spec = "Combat", qualified = true, main = true },
    }
    local raid_members = { { name = "Alex-Forever" }, { name = "Blair" } }
    local prized = { "Band of Accuria", "Striker's Mark" }
    local claims = {
        { name = "Alex", claim = "main", source = "addon", at = 100, reason = "" },
        { name = "Blair", claim = "main", source = "addon", at = 101, reason = "" },
    }
    local data = {
        ordinary = { { name = "Alex", credit = "0", turn = 1 }, { name = "Blair", credit = "0", turn = 2 } },
        prized = { { name = "Alex", credit = "0", turn = 1 }, { name = "Blair", credit = "0", turn = 2 } },
        offspec = { { name = "Alex", credit = "0", turn = 1 }, { name = "Blair", credit = "0", turn = 2 } },
    }
    local ledgers = Rule.build_ledgers(data)

    local batch_a = Rule.sort_batch_items({
        { slot_key = "boss:3", item_id = 18805, name = "Core Hound Tooth" },
        { slot_key = "boss:1", item_id = 17063, name = "Band of Accuria" },
        { slot_key = "boss:2", item_id = 17069, name = "Striker's Mark" },
    }, prized, "1:1:Ragnaros")
    equal(batch_a[3].slot_key, "boss:3") -- ordinary item is always last

    -- Process two prized items in saved order: Alex wins first (-1/2, turn=3), Blair wins second (+1/2 vs -1/2).
    local working = Rule.build_ledgers(data)
    local d1 = Rule.decide_item({
        item = batch_a[1], prized = true, raid_members = raid_members,
        characters = characters, claims = claims, passes = {}, ledgers = working,
    })
    equal(d1.winner, "Alex")
    equal(d1.contested, true)
    assert(Rule.apply_decision(working, d1))

    local d2 = Rule.decide_item({
        item = batch_a[2], prized = true, raid_members = raid_members,
        characters = characters, claims = claims, passes = {}, ledgers = working,
    })
    equal(d2.winner, "Blair")
    equal(d2.contested, true)

    -- Pass removes Alex from item 1 -> Blair wins uncontested (N=1), no credit change.
    local d1_pass = Rule.decide_item({
        item = batch_a[1], prized = true, raid_members = raid_members,
        characters = characters, claims = claims, passes = { "Alex" }, ledgers = ledgers,
    })
    equal(d1_pass.winner, "Blair")
    equal(d1_pass.contested, false)

    -- Both pass -> N=0, unclaimed.
    local d1_none = Rule.decide_item({
        item = batch_a[1], prized = true, raid_members = raid_members,
        characters = characters, claims = claims, passes = { "Alex", "Blair" }, ledgers = ledgers,
    })
    equal(d1_none.winner, nil)
    equal(d1_none.ledger, nil)

    -- Latest claim by timestamp overwrites earlier claim; unusable entries are ignored.
    local d_changed = Rule.decide_item({
        item = batch_a[1], prized = true, raid_members = raid_members,
        characters = characters,
        claims = {
            { name = "Alex", claim = "main", source = "addon", at = 100, reason = "" },
            { name = "Alex", claim = "pass", source = "addon", at = 105, reason = "" },
            { name = "Blair", claim = "offspec", source = "addon", at = 102, reason = "" },
            { name = "Blair", claim = "pass", source = "addon", at = 106, reason = "unusable" },
        },
        ledgers = ledgers,
    })
    equal(d_changed.winner, "Blair")
    equal(d_changed.ledger, "offspec")
    equal(d_changed.contested, false)
end)

test("new members without ledger accounts take turns after highest turn in ASCII id order with 0/1 credit", function()
    local characters = {
        { name = "Alder", member = "m-1", member_id = "m-1", qualified = true, main = true },
        { name = "Zed", member = "m-9", member_id = "m-9", qualified = true, main = true },
        { name = "Cara", member = "m-2", member_id = "m-2", qualified = true, main = true },
        { name = "AltChar", member = "m-1", member_id = "m-1", qualified = true, main = false },
    }
    local ledgers = Rule.build_ledgers({
        ordinary = { { name = "Alder", credit = "0/1", turn = 5 } },
        prized = { { name = "Alder", credit = "0/1", turn = 2 } },
        offspec = {},
    }, characters)

    equal(ledgers.ordinary.by_key.alder.turn, 5)
    equal(ledgers.ordinary.by_key.cara.turn, 6)
    equal(Rule.credit_text(ledgers.ordinary.by_key.cara.credit), "0")
    equal(ledgers.ordinary.by_key.zed.turn, 7)
    equal(ledgers.ordinary.by_key.altchar, nil)
    equal(ledgers.prized.by_key.cara.turn, 3)
    equal(ledgers.prized.by_key.zed.turn, 4)

    local bare = assert(Rule.build_ledgers({ ordinary = { { name = "Alder", credit = "0/1", turn = 5 } } }))
    local d = assert(Rule.decide_item({
        item = { item_id = 100, name = "Helm" },
        prized = false,
        raid_members = { { name = "Zed", online = true }, { name = "Cara", online = true } },
        characters = characters,
        claims = {
            { name = "Zed", claim = "main", source = "addon", at = 100, reason = "" },
            { name = "Cara", claim = "main", source = "addon", at = 101, reason = "" },
        },
        passes = {},
        ledgers = bare,
    }))
    equal(d.winner, "Cara")
    equal(d.ui_claimants[1].turn, 6)
    equal(d.ui_claimants[2].turn, 7)
    equal(Rule.short_reason(d), "Main spec, next turn.")
end)

test("item matching checks item_id first, falls back to trimmed case-insensitive name, and ignores alt characters", function()
    equal(Rule.same_item(12640, "Lionheart Helm", 12640, "Different Name"), true)
    equal(Rule.same_item(12640, "Lionheart Helm", 99999, "Lionheart Helm"), false)
    equal(Rule.same_item(nil, "  Lionheart Helm ", 12640, "lionheart helm"), true)

    local characters = {
        { name = "Alder", member = "Alder", qualified = true, main = true },
        { name = "AlderAlt", member = "Alder", qualified = true, main = false },
        { name = "Blair", member = "Blair", qualified = false, main = true },
    }
    local ledgers = assert(Rule.build_ledgers({
        offspec = { { name = "Blair", credit = "0/1", turn = 1 } },
    }, characters))
    local d = assert(Rule.decide_item({
        item = { item_id = 12640, name = "Lionheart Helm" },
        prized = false,
        raid_members = { { name = "AlderAlt", online = true }, { name = "Blair", online = true } },
        characters = characters,
        claims = {
            { name = "AlderAlt", claim = "main", source = "addon", at = 100, reason = "" },
            { name = "Blair", claim = "offspec", source = "addon", at = 101, reason = "" },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d.winner, "Blair")
    equal(d.ledger, "offspec")
    equal(d.winner_claim, "offspec")
    equal(Rule.short_reason(d), "Offspec, only claim.")
end)

test("offline players stay eligible to win while online non-candidates are still excluded", function()
    local characters = {
        { name = "Alex", member = "Alex", member_id = "m-1", qualified = true, main = true },
        { name = "Blair", member = "Blair", member_id = "m-2", qualified = true, main = true },
        { name = "Casey", member = "Casey", member_id = "m-3", qualified = true, main = true },
    }
    local ledgers = assert(Rule.build_ledgers({
        prized = {
            { name = "Alex", credit = "1/1", turn = 1 },
            { name = "Blair", credit = "1/2", turn = 2 },
            { name = "Casey", credit = "0/1", turn = 3 },
        },
    }))
    local claims = {
        { name = "Alex", claim = "main", source = "addon", at = 100, reason = "" },
        { name = "Blair", claim = "main", source = "addon", at = 101, reason = "" },
        { name = "Casey", claim = "main", source = "addon", at = 102, reason = "" },
    }
    -- Alex disconnected after claiming (not in eligible_candidates because offline).
    -- Blair is online and NOT a valid master-loot candidate.
    -- Casey is online and eligible.
    -- Alex must win (highest credit 1/1), contested against Casey; Blair is excluded as "Not eligible for loot.".
    local d = assert(Rule.decide_item({
        item = { item_id = 17063, name = "Band of Accuria" },
        prized = true,
        raid_members = {
            { name = "Alex", online = false },
            { name = "Blair", online = true },
            { name = "Casey", online = true },
        },
        eligible_candidates = { "Casey" },
        characters = characters,
        claims = claims,
        passes = {},
        ledgers = ledgers,
    }))
    equal(d.winner, "Alex")
    equal(d.winner_online, false)
    equal(d.contested, true)
    equal(#d.claimants, 3)
    local by_name = claimants_by_name(d)
    equal(by_name.Alex.included, true)
    equal(by_name.Alex.credit_before, "1/1")
    equal(by_name.Alex.credit_after, "1/2")
    equal(by_name.Casey.included, true)
    equal(by_name.Casey.credit_before, "0/1")
    equal(by_name.Casey.credit_after, "1/2")
    equal(by_name.Blair.included, false)
    equal(by_name.Blair.reason, "Not eligible for loot.")
    equal(by_name.Blair.credit_before, "1/2")
    equal(by_name.Blair.credit_after, "1/2")
end)

test("a single-slot item excludes a prior batch winner", function()
    local characters = {
        { name = "Alex", member = "Alex", member_id = "m-1", qualified = true, main = true },
        { name = "Blair", member = "Blair", member_id = "m-2", qualified = true, main = true },
    }
    local raid_members = { { name = "Alex", online = true }, { name = "Blair", online = true } }
    local ledgers = assert(Rule.build_ledgers({
        ordinary = {
            { name = "Alex", credit = "1/1", turn = 1 },
            { name = "Blair", credit = "0/1", turn = 2 },
        },
        offspec = {
            { name = "Alex", credit = "1/1", turn = 1 },
            { name = "Blair", credit = "0/1", turn = 2 },
        },
    }))

    -- Single-slot copy 2: Alex already won copy 1 -> excluded with "already won copy in batch", Blair wins uncontested.
    local d_single = assert(Rule.decide_item({
        item = { item_id = 12640, name = "Lionheart Helm", multi_slot = false },
        prized = false,
        multi_slot = false,
        prior_copy_winners = { count = 1, winners = { alex = { count = 1, last_claim = "main" } } },
        raid_members = raid_members,
        characters = characters,
        claims = {
            { name = "Alex", claim = "main", source = "addon", at = 100, reason = "" },
            { name = "Blair", claim = "main", source = "addon", at = 101, reason = "" },
        },
        ledgers = ledgers,
    }))
    equal(d_single.winner, "Blair")
    equal(d_single.contested, false)
    local by_name = claimants_by_name(d_single)
    equal(by_name.Alex.included, false)
    equal(by_name.Alex.reason, "already won copy in batch")

    -- Multi-slot helper check.
    equal(Rule.is_multi_slot_equip_loc("INVTYPE_FINGER", false), true)
    equal(Rule.is_multi_slot_equip_loc("INVTYPE_FINGER", true), false)
    equal(Rule.is_multi_slot_equip_loc("INVTYPE_TRINKET", false), true)
    equal(Rule.is_multi_slot_equip_loc("INVTYPE_WEAPON", false), true)
    equal(Rule.is_multi_slot_equip_loc("INVTYPE_WEAPONMAINHAND", false), false)
    equal(Rule.is_multi_slot_equip_loc("INVTYPE_CHEST", false), false)
end)

test("class usability filter obeys Classic armor hierarchy, weapons, class restrictions, and never hides tokens", function()
    -- Armor hierarchy: Warrior can wear cloth, leather, mail, plate; Priest can only wear cloth.
    equal(Rule.can_class_equip("WARRIOR", { item_type = "Armor", item_sub_type = "Cloth" }), true)
    equal(Rule.can_class_equip("WARRIOR", { item_type = "Armor", item_sub_type = "Plate" }), true)
    equal(Rule.can_class_equip("PRIEST", { item_type = "Armor", item_sub_type = "Cloth" }), true)
    equal(Rule.can_class_equip("PRIEST", { item_type = "Armor", item_sub_type = "Leather" }), false)
    equal(Rule.can_class_equip("PRIEST", { item_type = "Armor", item_sub_type = "Plate" }), false)
    equal(Rule.can_class_equip("ROGUE", { item_type = "Armor", item_sub_type = "Leather" }), true)
    equal(Rule.can_class_equip("ROGUE", { item_type = "Armor", item_sub_type = "Mail" }), false)
    equal(Rule.can_class_equip("PALADIN", { item_type = "Armor", item_sub_type = "Shields" }), true)
    equal(Rule.can_class_equip("MAGE", { item_type = "Armor", item_sub_type = "Shields" }), false)
    equal(Rule.can_class_equip("PALADIN", { item_type = "Armor", item_sub_type = "Librams" }), true)
    equal(Rule.can_class_equip("WARRIOR", { item_type = "Armor", item_sub_type = "Librams" }), false)
    equal(Rule.can_class_equip("DRUID", { item_type = "Armor", item_sub_type = "Idols" }), true)
    equal(Rule.can_class_equip("SHAMAN", { item_type = "Armor", item_sub_type = "Totems" }), true)

    -- Weapons: numeric class_id/subclass_id and string fallback.
    equal(Rule.can_class_equip("MAGE", { class_id = 2, subclass_id = 19 }), true) -- Wand
    equal(Rule.can_class_equip("WARRIOR", { class_id = 2, subclass_id = 19 }), false) -- Wand
    equal(Rule.can_class_equip("MAGE", { class_id = 2, subclass_id = 0 }), false) -- 1H Axe
    equal(Rule.can_class_equip("HUNTER", { item_type = "Weapon", item_sub_type = "Bows" }), true)
    equal(Rule.can_class_equip("HUNTER", { item_type = "Weapon", item_sub_type = "One-Handed Maces" }), false)
    equal(Rule.can_class_equip("ROGUE", { item_type = "Weapon", item_sub_type = "One-Handed Swords" }), true)
    equal(Rule.can_class_equip("ROGUE", { item_type = "Weapon", item_sub_type = "Two-Handed Swords" }), false)

    -- Class-restricted tier piece / token.
    equal(Rule.can_class_equip("PRIEST", { item_type = "Armor", item_sub_type = "Cloth", classes = { "MAGE" } }), false)
    equal(Rule.can_class_equip("MAGE", { item_type = "Armor", item_sub_type = "Cloth", classes = { "MAGE" } }), true)
    equal(Rule.can_class_equip("ROGUE", { item_type = "Quest", item_sub_type = "Quest", classes = { "WARRIOR", "ROGUE" } }), true)
    equal(Rule.can_class_equip("MAGE", { item_type = "Quest", item_sub_type = "Quest", classes = { "WARRIOR", "ROGUE" } }), false)

    -- Unknown / untyped items (unrestricted tokens, rings, trinkets) always fail open.
    equal(Rule.can_class_equip("PRIEST", { equip_loc = "INVTYPE_FINGER" }), true)
    equal(Rule.can_class_equip("PRIEST", { item_type = "Quest" }), true)
    equal(Rule.can_class_equip("PRIEST", {}), true)
end)

test("validate_data enforces schema 2, per-install acked map, and character fields", function()
    local ok1, err1 = Rule.validate_data({
        schema = 2,
        acked = { ["inst-1"] = 4, ["inst-2"] = 0 },
        season = { id = 1, ledger_revision = 5 },
        characters = {
            { name = "Alex", role = "tank", spec = "Protection", qualified = true, member_id = "m-1", main = true },
        },
        ledgers = { ordinary = { { name = "Alex", credit = "0/1", turn = 1 } } },
    })
    equal(ok1, true)
    equal(err1, nil)

    local ok2, err2 = Rule.validate_data({ schema = 1, ledgers = {} })
    equal(ok2, false)
    equal(err2, "unsupported_schema")

    local ok3, err3 = Rule.validate_data({ schema = 2, acked = { ["inst-1"] = -1 }, ledgers = {} })
    equal(ok3, false)
    equal(err3, "invalid_acked")

    local ok4, err4 = Rule.validate_data({ schema = 2, characters = { { name = "Alex", qualified = "yes" } }, ledgers = {} })
    equal(ok4, false)
    equal(err4, "invalid_characters")
end)

test("is_newer_version compares semver triples accurately", function()
    equal(Rule.is_newer_version("0.5.1", "0.5.0"), true)
    equal(Rule.is_newer_version("0.6.0", "0.5.9"), true)
    equal(Rule.is_newer_version("1.0.0", "0.9.9"), true)
    equal(Rule.is_newer_version("0.5.0", "0.5.0"), false)
    equal(Rule.is_newer_version("0.4.9", "0.5.0"), false)
    equal(Rule.is_newer_version("bad", "0.5.0"), false)
end)

test("is_newer_version reads only three numeric parts of at most 4 digits and compares them as numbers", function()
    equal(Rule.is_newer_version("0.10.0", "0.9.0"), true, "10 is more than 9")
    equal(Rule.is_newer_version("0.9.0", "0.10.0"), false)
    equal(Rule.is_newer_version("9999.9999.9999", "0.6.0"), true)
    equal(Rule.is_newer_version("10000.0.0", "0.6.0"), false, "a part of 5 digits is not a version")
    equal(Rule.is_newer_version("0.7.0 free text", "0.6.0"), false, "text after the version is not a version")
    equal(Rule.is_newer_version("0.7.0-beta", "0.6.0"), false)
    equal(Rule.is_newer_version("v0.7.0", "0.6.0"), false)
    equal(Rule.is_newer_version(" 0.7.0", "0.6.0"), false)
    equal(Rule.is_newer_version("0.7.0\n", "0.6.0"), false)
    equal(Rule.is_newer_version("0.7", "0.6.0"), false)
    equal(Rule.is_newer_version("0.7.0", "0.6.0 junk"), false, "the own version is read the same way")
    equal(Rule.is_update_version("0.10.2"), true)
    equal(Rule.is_update_version("0.10.2 x"), false)
    equal(Rule.is_update_version(nil), false)
end)

test("defect 7: new members honor next_turn without reusing turns and never fall back to names for ordering", function()
    local ledgers = assert(Rule.build_ledgers({
        ordinary = {
            { name = "Alex", credit = "0/1", turn = 2 },
        },
    }, nil, { ordinary = 10 }))
    local d = assert(Rule.decide_item({
        item = { item_id = 500, name = "Helm" },
        prized = false,
        raid_members = { { name = "Alex", online = true }, { name = "Zara", online = true } },
        characters = {
            { name = "Alex", member = "Alex", qualified = true, main = true },
            { name = "Zara", member = "Zara", qualified = true, main = true },
        },
        claims = {
            { name = "Alex", claim = "main", source = "addon", at = 100, reason = "" },
            { name = "Zara", claim = "main", source = "addon", at = 101, reason = "" },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d.winner, "Alex")
    local by_name = claimants_by_name(d)
    equal(by_name.Alex.turn_before, 2)
    equal(by_name.Alex.turn_after, 11)
    equal(by_name.Zara.turn_before, 10)
    equal(by_name.Zara.turn_after, 10)

    assert(Rule.apply_decision(ledgers, d))
    equal(ledgers.ordinary.by_key.zara.turn, 10)
    equal(ledgers.ordinary.by_key.alex.turn, 11)
    equal(ledgers.ordinary.next_turn, 12)

    local bare = assert(Rule.build_ledgers({ ordinary = { { name = "Alex", credit = "0/1", turn = 1 } } }))
    local d_bad, err = Rule.decide_item({
        item = { item_id = 501, name = "Ring" },
        prized = false,
        raid_members = { { name = "Aaron", online = true }, { name = "Zara", online = true } },
        characters = {
            { name = "Aaron", member = "Aaron", qualified = true, main = true },
            { name = "Zara", member = "Zara", qualified = true, main = true },
        },
        claims = {
            { name = "Aaron", claim = "main", source = "addon", at = 100, reason = "" },
            { name = "Zara", claim = "main", source = "addon", at = 101, reason = "" },
        },
        passes = {},
        ledgers = bare,
    })
    equal(d_bad, nil)
    equal(err, "missing_turns")
end)

test("defect 8: rejects invalid credit, rejects duplicate turns, and records before/after credit and turn", function()
    local bad_credit, err1 = Rule.build_ledgers({
        ordinary = { { name = "Alex", credit = "1/0", turn = 1 } },
    })
    equal(bad_credit, nil)
    equal(err1, "invalid_credit")

    local bad_credit2, err2 = Rule.build_ledgers({
        ordinary = { { name = "Alex", credit = "not-a-number", turn = 1 } },
    })
    equal(bad_credit2, nil)
    equal(err2, "invalid_credit")

    local dup_ledgers, err3 = Rule.build_ledgers({
        ordinary = {
            { name = "Alex", credit = "0/1", turn = 3 },
            { name = "Blair", credit = "0/1", turn = 3 },
        },
    })
    equal(dup_ledgers, nil)
    equal(err3, "duplicate_turn")

    local dup_rank, err4 = Rule.rank_group({
        { memberId = "Alex", credit = Rule.ZERO, turn = 2 },
        { memberId = "Blair", credit = Rule.ZERO, turn = 2 },
    })
    equal(dup_rank, nil)
    equal(err4, "duplicate_turn")

    local ledgers = assert(Rule.build_ledgers({
        prized = {
            { name = "Alex", credit = "1/3", turn = 1 },
            { name = "Blair", credit = "1/3", turn = 2 },
            { name = "Casey", credit = "-2/3", turn = 3 },
        },
    }))
    local d = assert(Rule.decide_item({
        item = { item_id = 17063, name = "Band of Accuria" },
        prized = true,
        raid_members = {
            { name = "Alex", online = true },
            { name = "Blair", online = true },
            { name = "Casey", online = true },
        },
        characters = {
            { name = "Alex", member = "Alex", qualified = true, main = true },
            { name = "Blair", member = "Blair", qualified = true, main = true },
            { name = "Casey", member = "Casey", qualified = true, main = true },
        },
        claims = {
            { name = "Alex", claim = "main", source = "addon", at = 100, reason = "" },
            { name = "Blair", claim = "main", source = "addon", at = 101, reason = "" },
            { name = "Casey", claim = "offspec", source = "addon", at = 102, reason = "" },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d.winner, "Alex")
    local by_name = claimants_by_name(d)
    equal(by_name.Alex.credit_before, "1/3")
    equal(by_name.Alex.credit_after, "-1/6")
    equal(by_name.Alex.turn_before, 1)
    equal(by_name.Alex.turn_after, 4)
    equal(by_name.Blair.credit_before, "1/3")
    equal(by_name.Blair.credit_after, "5/6")
    equal(by_name.Blair.turn_before, 2)
    equal(by_name.Blair.turn_after, 2)
    equal(by_name.Casey.included, false)
    equal(by_name.Casey.credit_before, "-2/3")
    equal(by_name.Casey.credit_after, "-2/3")
    equal(by_name.Casey.turn_before, 3)
    equal(by_name.Casey.turn_after, 3)
end)

test("Rule 2: multi_slot copy 2 keeps Need+Need, drops Offspec after win without blocking, copy 3 excludes two winners", function()
    local ledgers = assert(Rule.build_ledgers({
        prized = {
            { name = "Alex", credit = "1", turn = 1 },
            { name = "Blair", credit = "0", turn = 2 },
            { name = "Casey", credit = "0", turn = 3 },
        },
        offspec = {
            { name = "Alex", credit = "1", turn = 1 },
            { name = "Blair", credit = "0", turn = 2 },
            { name = "Casey", credit = "0", turn = 3 },
        },
    }))
    local members = {
        { name = "Alex", online = true },
        { name = "Blair", online = true },
        { name = "Casey", online = true },
    }
    local chars = {
        { name = "Alex", member = "Alex", qualified = true, main = true },
        { name = "Blair", member = "Blair", qualified = true, main = true },
        { name = "Casey", member = "Casey", qualified = true, main = true },
    }

    -- Copy 2: Alex won copy 1 on main and claims Offspec on copy 2 -> dropped without blocking Blair.
    local d_off_with_blair = assert(Rule.decide_item({
        item = { item_id = 17063, name = "Band of Accuria" },
        prized = true,
        multi_slot = true,
        prior_copy_winners = { count = 1, winners = { alex = { count = 1, last_claim = "main" } } },
        raid_members = members,
        characters = chars,
        claims = {
            { name = "Alex", claim = "offspec", source = "addon", at = 10, reason = "" },
            { name = "Blair", claim = "offspec", source = "addon", at = 11, reason = "" },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d_off_with_blair.winner, "Blair")
    equal(d_off_with_blair.contested, false)
    local by_name = claimants_by_name(d_off_with_blair)
    equal(by_name.Alex.included, false)
    equal(by_name.Alex.reason, Rule.ALREADY_WON_REASON)

    -- Copy 2: Alex is the ONLY offspec claimant after winning copy 1 -> dropped, drop is unclaimed (never blocks or wins).
    local d_off_alone = assert(Rule.decide_item({
        item = { item_id = 17063, name = "Band of Accuria" },
        prized = true,
        multi_slot = true,
        prior_copy_winners = { count = 1, winners = { alex = { count = 1, last_claim = "main" } } },
        raid_members = members,
        characters = chars,
        claims = {
            { name = "Alex", claim = "offspec", source = "addon", at = 10, reason = "" },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d_off_alone.winner, nil)
    equal(d_off_alone.unclaimed, true)

    -- Copy 2: Alex won copy 1 on main and clicks Need (main) on copy 2 -> claim stays.
    local d_main_main = assert(Rule.decide_item({
        item = { item_id = 17063, name = "Band of Accuria" },
        prized = true,
        multi_slot = true,
        prior_copy_winners = { count = 1, winners = { alex = { count = 1, last_claim = "main" } } },
        raid_members = members,
        characters = chars,
        claims = {
            { name = "Alex", claim = "main", source = "addon", at = 10, reason = "" },
            { name = "Blair", claim = "main", source = "addon", at = 11, reason = "" },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d_main_main.winner, "Alex")
    equal(d_main_main.contested, true)

    -- Copy 3: Alex won copy 1 and Blair won copy 2 -> copy 3 excludes both prior winners, Casey wins.
    local d_copy3 = assert(Rule.decide_item({
        item = { item_id = 17063, name = "Band of Accuria" },
        prized = true,
        multi_slot = true,
        prior_copy_winners = {
            count = 2,
            winners = {
                alex = { count = 1, last_claim = "main" },
                blair = { count = 1, last_claim = "main" },
            },
        },
        raid_members = members,
        characters = chars,
        claims = {
            { name = "Alex", claim = "main", source = "addon", at = 10, reason = "" },
            { name = "Blair", claim = "main", source = "addon", at = 11, reason = "" },
            { name = "Casey", claim = "main", source = "addon", at = 12, reason = "" },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d_copy3.winner, "Casey")
    equal(d_copy3.contested, false)
    local by3 = claimants_by_name(d_copy3)
    equal(by3.Alex.reason, Rule.ALREADY_WON_REASON)
    equal(by3.Blair.reason, Rule.ALREADY_WON_REASON)
end)

test("Rule 3: winner who leaves raid group before delivery is excluded with zero credit change", function()
    local ledgers = assert(Rule.build_ledgers({
        prized = {
            { name = "Alex", credit = "1", turn = 1 },
            { name = "Blair", credit = "0", turn = 2 },
        },
    }))
    local d = assert(Rule.decide_item({
        item = { item_id = 17063, name = "Band of Accuria" },
        prized = true,
        batch_roster = { alex = true, blair = true },
        raid_members = { { name = "Blair", online = true } }, -- Alex left raid group
        characters = {
            { name = "Alex", member = "Alex", qualified = true, main = true },
            { name = "Blair", member = "Blair", qualified = true, main = true },
        },
        claims = {
            { name = "Alex", claim = "main", source = "addon", at = 10, reason = "" },
            { name = "Blair", claim = "main", source = "addon", at = 11, reason = "" },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d.winner, "Blair")
    equal(d.contested, false)
    local by_name = claimants_by_name(d)
    equal(by_name.Alex.included, false)
    equal(by_name.Alex.reason, Rule.LEFT_GROUP_REASON)
    equal(by_name.Alex.credit_before, "1/1")
    equal(by_name.Alex.credit_after, "1/1")
end)

test("Rule 4: offline winner who does not reconnect before raid end is excluded with zero credit change", function()
    local ledgers = assert(Rule.build_ledgers({
        prized = {
            { name = "Alex", credit = "1", turn = 1 },
            { name = "Blair", credit = "0", turn = 2 },
        },
    }))
    local d = assert(Rule.decide_item({
        item = { item_id = 17063, name = "Band of Accuria" },
        prized = true,
        raid_members = {
            { name = "Alex", online = false },
            { name = "Blair", online = true },
        },
        offline_ended = { "Alex" },
        characters = {
            { name = "Alex", member = "Alex", qualified = true, main = true },
            { name = "Blair", member = "Blair", qualified = true, main = true },
        },
        claims = {
            { name = "Alex", claim = "main", source = "addon", at = 10, reason = "" },
            { name = "Blair", claim = "main", source = "addon", at = 11, reason = "" },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d.winner, "Blair")
    equal(d.contested, false)
    local by_name = claimants_by_name(d)
    equal(by_name.Alex.included, false)
    equal(by_name.Alex.reason, Rule.OFFLINE_RAID_END_REASON)
    equal(by_name.Alex.credit_before, "1/1")
    equal(by_name.Alex.credit_after, "1/1")
end)

test("Rule 9: player who joins after boss kill is excluded from that boss's loot", function()
    local ledgers = assert(Rule.build_ledgers({
        prized = {
            { name = "Alex", credit = "0", turn = 2 },
            { name = "Blair", credit = "1", turn = 1 },
        },
    }))
    local d = assert(Rule.decide_item({
        item = { item_id = 17063, name = "Band of Accuria" },
        prized = true,
        batch_roster = { alex = true }, -- Blair joined after boss kill
        raid_members = {
            { name = "Alex", online = true },
            { name = "Blair", online = true },
        },
        characters = {
            { name = "Alex", member = "Alex", qualified = true, main = true },
            { name = "Blair", member = "Blair", qualified = true, main = true },
        },
        claims = {
            { name = "Alex", claim = "main", source = "addon", at = 10, reason = "" },
            { name = "Blair", claim = "main", source = "addon", at = 11, reason = "" },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d.winner, "Alex")
    equal(d.contested, false)
    local by_name = claimants_by_name(d)
    equal(by_name.Blair.included, false)
    equal(by_name.Blair.reason, Rule.JOINED_LATE_REASON)
end)

test("offline guests and late arrivals stay offline in excluded rows", function()
    local d = assert(Rule.decide_item({
        item = {item_id = 19137, name = "Onslaught Girdle"},
        raid_members = {{name = "Guest", online = false}, {name = "Late", online = false}},
        batch_roster = { guest = true },
        characters = {{name = "Late", main = true}},
        claims = {{name = "Late", claim = "main", source = "addon"}},
        guest_claims = {{name = "Guest", guest = true, claim = "main", source = "addon"}},
        ledgers = assert(Rule.build_ledgers({ordinary = {}})),
    }))
    equal(#d.ui_claimants, 2)
    for _, row in ipairs(d.ui_claimants) do
        equal(row.excluded, true)
        equal(row.online, false, row.name)
    end
end)

test("Rule 11: guest claims are excluded with reason and never block members or win unclaimed items", function()
    local ledgers = assert(Rule.build_ledgers({
        ordinary = {
            { name = "Alex", credit = "0", turn = 1 },
        },
    }))
    local chars = {
        { name = "Alex", member = "Alex", qualified = true, main = true },
        { name = "GuestPug", member = "GuestPug", qualified = false, main = true, guest = true },
    }
    local members = {
        { name = "Alex", online = true },
        { name = "GuestPug", online = true },
        { name = "UnknownGuest", online = true },
    }
    -- Guests alongside member Alex: guests excluded with reason, Alex wins uncontested (free).
    local d1 = assert(Rule.decide_item({
        item = { item_id = 19137, name = "Onslaught Girdle" },
        prized = false,
        raid_members = members,
        characters = chars,
        claims = {
            { name = "Alex", claim = "main", source = "addon", at = 10, reason = "" },
            { name = "GuestPug", claim = "main", source = "addon", at = 11, reason = "" },
        },
        guest_claims = {
            { name = "UnknownGuest", claim = "main", source = "addon", at = 12, reason = "", guest = true },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d1.winner, "Alex")
    equal(d1.contested, false)
    local by_name = claimants_by_name(d1)
    equal(by_name.GuestPug.included, false)
    equal(by_name.GuestPug.reason, Rule.GUEST_EXCLUDED_REASON)
    equal(by_name.UnknownGuest.included, false)
    equal(by_name.UnknownGuest.reason, Rule.GUEST_EXCLUDED_REASON)

    -- Guest alone with no member claims -> item is unclaimed (guest never wins).
    local d2 = assert(Rule.decide_item({
        item = { item_id = 19137, name = "Onslaught Girdle" },
        prized = false,
        raid_members = members,
        characters = chars,
        claims = {
            { name = "GuestPug", claim = "main", source = "addon", at = 11, reason = "" },
        },
        passes = {},
        ledgers = ledgers,
    }))
    equal(d2.winner, nil)
    equal(d2.unclaimed, true)
    equal(d2.claimants[1].name, "GuestPug")
    equal(d2.claimants[1].reason, Rule.GUEST_EXCLUDED_REASON)
end)

test("Rule 31: Legendary items are prized automatically, unlisted Epics are ordinary, and item_id matches before item_name fallback", function()
    equal(Rule.is_prized("Unlisted Legendary", 50001, {}, 5), true, "quality 5 is prized without list")
    equal(Rule.is_prized("Artifact Drop", 50002, nil, 6), true, "quality 6 is prized with nil list")
    equal(Rule.is_prized("Unlisted Epic", 50003, {}, 4), false, "unlisted quality 4 is ordinary")
    equal(Rule.is_prized("Unlisted Rare", 50004, {}, 3), false, "unlisted quality 3 is ordinary")

    local mixed_prized = { "Preseeded Chase", 17063 }
    equal(Rule.is_prized("Renamed Variant", 17063, mixed_prized, 4), true, "numeric item_id matches even if name differs")
    equal(Rule.is_prized("  preseeded chase  ", 50005, mixed_prized, 4), true, "item_name fallback matches trimmed case-insensitive")
    equal(Rule.is_prized("Preseeded Chase", nil, mixed_prized, 4), true, "item_name fallback works when item_id is nil")
    equal(Rule.is_prized("Band of Accuria", 99999, { 17063 }, 4), false, "numeric-only list does not match other item_id by name")
    equal(Rule.is_prized("Zero Id Item", 0, { 0 }, 4), false, "non-positive item_id never matches")

    -- SYNC.md vector keys for seed 1:57:Ragnaros: :1 has key 3892959406 > :2 (3876181787) > :3 (3859404168).
    -- Unlisted Legendary on :1 must sort before unlisted Epics on :2 and :3 despite the higher hash key.
    local seed = "1:57:Ragnaros"
    local sorted = Rule.sort_batch_items({
        { slot_key = "Creature-0-4372-409-11502-0000:2", item_id = 50010, name = "Beta Epic A", quality = 4 },
        { slot_key = "Creature-0-4372-409-11502-0000:3", item_id = 50011, name = "Beta Epic B", quality = 4 },
        { slot_key = "Creature-0-4372-409-11502-0000:1", item_id = 50012, name = "Beta Legendary", quality = 5 },
    }, {}, seed)
    list_equal(
        { sorted[1].slot_key, sorted[2].slot_key, sorted[3].slot_key },
        {
            "Creature-0-4372-409-11502-0000:1",
            "Creature-0-4372-409-11502-0000:3",
            "Creature-0-4372-409-11502-0000:2",
        },
        "unlisted Legendary sorts before unlisted Epics"
    )

    local by_id = Rule.sort_batch_items({
        { slot_key = "Creature-0-4372-409-11502-0000:3", item_id = 50011, name = "Beta Epic B", quality = 4 },
        { slot_key = "Creature-0-4372-409-11502-0000:1", item_id = 17063, name = "Renamed Ring", quality = 4 },
    }, { 17063 }, seed)
    equal(by_id[1].slot_key, "Creature-0-4372-409-11502-0000:1", "numeric item_id prized item sorts first")
end)


test("malformed optional craft data does not invalidate loot rules", function()
    for _, crafts in ipairs({true, "invalid", {v = 2}, {v = 1, complete = true, rows = false, dictionary = {}}}) do
        local data = {schema = 2, ledgers = {}, crafts = crafts, acked = {["officer-install"] = 12}}
        local ok, err = Rule.validate_data(data)
        equal(ok, true)
        equal(err, nil)
        equal(data.acked["officer-install"], 12)
    end
end)

print(string.format("%d rule tests passed", count))

