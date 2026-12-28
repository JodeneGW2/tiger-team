-- Host-side tests of the gear snapshot: which slots can take an enchant, which are missing one, and which scans
-- may replace a saved row. The enchant rule is RaidTools.can_enchant, the one rule of the addon.
local Gear = dofile("addon/TigerQuartermaster/Gear.lua")
local RaidTools = dofile("addon/TigerQuartermaster/RaidTools.lua")

local function equal(actual, expected, message)
    assert(actual == expected, (message and (message .. ": ") or "") .. tostring(actual) .. " ~= " .. tostring(expected))
end

local function test(name, run)
    local ok, err = pcall(run)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    print("PASS " .. name)
end

local NOW = 1795651200

local SLOTS = {}
for _, g in ipairs(RaidTools.GEAR_SLOTS) do SLOTS[#SLOTS + 1] = g.slot end

-- The reads of Client.read_gear: a row for each slot, with the item fields only when the slot holds an item.
local function reads(items)
    local out = {}
    for _, slot in ipairs(SLOTS) do
        local item = items[slot]
        out[#out + 1] = item and {
            slot = slot, item_id = item.id or (1000 + slot), name = item.name or ("Item " .. slot), quality = item.quality or 4,
            enchant_id = item.enchant or 0, enchant_name = item.enchant_name, equip_loc = item.loc,
        } or {slot = slot}
    end
    return out
end

local function by_slot(rows)
    local out = {}
    for _, row in ipairs(rows) do out[row.slot] = row end
    return out
end

local function check(items)
    local rows, reason = Gear.check(reads(items), RaidTools.can_enchant)
    assert(rows, "complete scan expected, got " .. tostring(reason))
    return by_slot(rows), rows
end

test("a character with no gear gives a complete scan with no rows", function()
    local _, rows = check({})
    equal(#rows, 0)
    local saved = Gear.saved(nil)
    assert(Gear.record(saved, "nix-forever", "Nix-Forever", rows, NOW))
    equal(saved.own["nix-forever"].scanned_at, NOW)
    equal(#saved.own["nix-forever"].rows, 0)
end)

test("empty slots have no row, and slots that never take an enchant are not flagged", function()
    local rows = check({[1] = {}, [2] = {}, [11] = {}, [13] = {}})
    assert(rows[1] and not rows[3], "only worn slots have a row")
    equal(rows[1].can_enchant, true)
    equal(rows[1].missing_enchant, true)
    for _, slot in ipairs({2, 11, 13}) do
        equal(rows[slot].can_enchant, false, "slot " .. slot)
        equal(rows[slot].missing_enchant, false, "slot " .. slot)
    end
end)

test("shoulders are never missing an enchant, and an enchant on them is still saved", function()
    local bare = check({[3] = {}})
    equal(bare[3].can_enchant, false)
    equal(bare[3].missing_enchant, false)
    local enchanted = check({[3] = {enchant = 2486, enchant_name = "+5 Nature Resistance"}})
    equal(enchanted[3].enchant_id, 2486)
    equal(enchanted[3].enchant_name, "+5 Nature Resistance")
end)

test("an item with an enchant keeps its id and name and is not missing one", function()
    local rows = check({[5] = {enchant = 1891, enchant_name = "Greater Stats +4"}, [9] = {enchant = 1885}, [15] = {}})
    equal(rows[5].enchant_id, 1891)
    equal(rows[5].enchant_name, "Greater Stats +4")
    equal(rows[5].can_enchant, true)
    equal(rows[5].missing_enchant, false)
    equal(rows[9].enchant_name, nil, "an id with no tooltip name keeps the id and no name")
    equal(rows[9].missing_enchant, false)
    equal(rows[15].enchant_name, nil)
    equal(rows[15].missing_enchant, true)
end)

test("a two-hander has no off hand row, and the main hand is the only weapon slot", function()
    local rows = check({[16] = {loc = "INVTYPE_2HWEAPON"}})
    equal(rows[16].can_enchant, true)
    equal(rows[16].missing_enchant, true)
    equal(rows[17], nil, "an empty off hand has no row")
end)

test("an off hand takes an enchant when it is a shield or a weapon, and not when it is a held item", function()
    local rows = check({[16] = {loc = "INVTYPE_WEAPON", enchant = 1900}, [17] = {loc = "INVTYPE_SHIELD"}})
    equal(rows[17].can_enchant, true)
    equal(rows[17].missing_enchant, true)
    rows = check({[16] = {loc = "INVTYPE_WEAPON"}, [17] = {loc = "INVTYPE_HOLDABLE"}})
    equal(rows[17].can_enchant, false)
    equal(rows[17].missing_enchant, false)
    rows = check({[16] = {loc = "INVTYPE_WEAPON"}, [17] = {loc = "INVTYPE_WEAPONOFFHAND", enchant = 1900}})
    equal(rows[17].can_enchant, true)
    equal(rows[17].missing_enchant, false)
end)

test("the ranged slot follows the same rule as the Gear check window", function()
    local rows = check({[18] = {loc = "INVTYPE_RANGED"}})
    equal(rows[18].can_enchant, true)
    rows = check({[18] = {loc = "INVTYPE_THROWN"}})
    equal(rows[18].can_enchant, false)
end)

test("an item whose data has not loaded makes the whole scan incomplete", function()
    local function incomplete(change)
        local read = reads({[1] = {}, [5] = {}, [17] = {loc = "INVTYPE_SHIELD"}})
        for _, row in ipairs(read) do if row.slot == 5 or row.slot == 17 then change(row) end end
        local rows, reason = Gear.check(read, RaidTools.can_enchant)
        equal(rows, nil)
        equal(reason, "item_loading")
    end
    incomplete(function(row) if row.slot == 5 then row.name = "" end end)
    incomplete(function(row) if row.slot == 5 then row.name = nil end end)
    incomplete(function(row) if row.slot == 5 then row.quality = nil end end)
    incomplete(function(row) if row.slot == 17 then row.equip_loc = nil end end)
end)

test("a slot that could not be read is not an empty slot", function()
    local read = reads({[5] = {}})
    read[3].unreadable = true
    local rows, reason = Gear.check(read, RaidTools.can_enchant)
    equal(rows, nil)
    equal(reason, "unreadable")
end)

test("an occupied slot with no usable link is not an empty slot", function()
    local read = reads({[5] = {}})
    read[3] = {slot = SLOTS[3], occupied = true}
    local rows, reason = Gear.check(read, RaidTools.can_enchant)
    equal(rows, nil)
    equal(reason, "item_loading")
end)

test("a scan with a broken read is refused", function()
    for _, bad in ipairs({
        function(r) r[1].slot = 40 end,
        function(r) r[2].slot = r[1].slot end,
        function(r) r[1].item_id, r[1].name, r[1].quality = 0, "x", 4 end,
        function(r) r[1].item_id, r[1].name, r[1].quality, r[1].enchant_id = 5, "x", 4, -1 end,
    }) do
        local read = reads({})
        bad(read)
        equal(Gear.check(read, RaidTools.can_enchant), nil)
    end
    equal(Gear.check(nil, RaidTools.can_enchant), nil)
    equal(Gear.check(reads({}), nil), nil)
end)

test("item and enchant names are safe text", function()
    local rows = check({[5] = {name = "|cffa335eeBelt of Light|r", enchant = 77, enchant_name = "  Spaced  "}})
    equal(rows[5].item_name, "Belt of Light")
    equal(rows[5].enchant_name, "Spaced")
    local read = reads({[5] = {name = "|Hitem:1|h[Real Name]|h"}})
    equal(by_slot(Gear.check(read, RaidTools.can_enchant))[5].item_name, "[Real Name]", "a link is reduced to its text")
    read = reads({[5] = {name = "Bad |n name"}})
    equal(Gear.check(read, RaidTools.can_enchant), nil)
    read = reads({[5] = {name = string.rep("a", 121)}})
    equal(Gear.check(read, RaidTools.can_enchant), nil)
end)

test("the same scan keeps the row, and a change is stamped with the clock of the PC", function()
    local _, rows = check({[1] = {}, [5] = {enchant = 1891}})
    local saved = Gear.saved(nil)
    equal(Gear.record(saved, "nix-forever", "Nix-Forever", rows, NOW), true)
    local _, again = check({[1] = {}, [5] = {enchant = 1891}})
    equal(Gear.record(saved, "nix-forever", "Nix-Forever", again, NOW + 60), false, "the same scan does not move the row")
    equal(saved.own["nix-forever"].scanned_at, NOW)
    local _, changed = check({[1] = {enchant = 3820}, [5] = {enchant = 1891}})
    equal(Gear.record(saved, "nix-forever", "Nix-Forever", changed, NOW + 120), true)
    equal(saved.own["nix-forever"].scanned_at, NOW + 120)
    equal(Gear.record(saved, "", "Nix-Forever", rows, NOW), false)
    equal(Gear.record(saved, "nix-forever", "Nix-Forever", rows, 5), false, "a time that is not a clock")
end)

-- The server stores the time of a scan at most as late as its own clock. So the addon keeps no rule for a fast clock:
-- a changed scan always gets the time of the PC, and after the clock is fixed that time is later than the stored one.
test("a row that a fast clock put far ahead is replaced by a change with the real time", function()
    local _, rows = check({[1] = {}, [5] = {enchant = 1891}})
    local saved = Gear.saved(nil)
    equal(Gear.record(saved, "nix-forever", "Nix-Forever", rows, NOW + 86400), true)
    equal(Gear.record(saved, "nix-forever", "Nix-Forever", rows, NOW), false, "the same scan stays as it is, whatever the clock says")
    equal(saved.own["nix-forever"].scanned_at, NOW + 86400)
    local _, changed = check({[1] = {enchant = 3820}})
    equal(Gear.record(saved, "nix-forever", "Nix-Forever", changed, NOW + 100), true)
    equal(saved.own["nix-forever"].scanned_at, NOW + 100, "the clock is right again: the change gets the real time")
end)

test("the equip location is kept as a short INVTYPE name, and is not part of a change", function()
    local rows = check({[16] = {loc = "INVTYPE_2HWEAPON"}, [17] = {loc = "INVTYPE_SHIELD"}, [1] = {loc = ""}, [5] = {loc = "chest"}, [18] = {loc = "INVTYPE_" .. string.rep("X", 40)}})
    equal(rows[16].equip_loc, "INVTYPE_2HWEAPON")
    equal(rows[17].equip_loc, "INVTYPE_SHIELD")
    equal(rows[1].equip_loc, nil, "an empty text is no equip location")
    equal(rows[5].equip_loc, nil, "a text that is not INVTYPE_ is dropped")
    equal(rows[18].equip_loc, nil, "a long text is dropped")
    local _, old = check({[16] = {}})
    local _, new = check({[16] = {loc = "INVTYPE_2HWEAPON"}})
    local saved = Gear.saved(nil)
    equal(Gear.record(saved, "nix-forever", "Nix-Forever", old, NOW), true)
    equal(Gear.record(saved, "nix-forever", "Nix-Forever", new, NOW + 60), false, "the same item with its equip location is not a change")
end)

test("the saved table keeps at most 64 characters and heals a broken value", function()
    local saved = Gear.saved("junk")
    equal(saved.v, 1)
    for n = 1, Gear.MAX_CHARACTERS do
        assert(Gear.record(saved, "c" .. n .. "-forever", "C" .. n .. "-Forever", {}, NOW))
    end
    equal(Gear.record(saved, "extra-forever", "Extra-Forever", {}, NOW), false)
    equal(Gear.record(saved, "c1-forever", "C1-Forever", {{slot = 1, item_id = 1, item_name = "A", quality = 1, enchant_id = 0, can_enchant = true, missing_enchant = true}}, NOW + 1), true,
        "a character that is saved already can change")
    equal(Gear.saved({v = 1, own = {a = 1}}).own.a, 1)
    equal(Gear.saved({v = 2}).v, 1)
end)
