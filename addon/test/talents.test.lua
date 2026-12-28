-- Host-side tests of the talent reader and the saved rows, with fake client functions.
-- Not a claim about the real WoW Forever client: see "Class and talent specs" in API-EVIDENCE.md.
local Talents = dofile("addon/TigerQuartermaster/Talents.lua")
local Client = dofile("addon/TigerQuartermaster/ClientAdapter.lua")

local function equal(actual, expected, message)
    assert(actual == expected, (message and (message .. ": ") or "") .. tostring(actual) .. " ~= " .. tostring(expected))
end

local function test(name, run)
    local ok, err = pcall(run)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    print("PASS " .. name)
end

local NOW = 1795651200

local HOLY = {{"Holy", 31}, {"Protection", 0}, {"Retribution", 20}}
local RET = {{"Holy", 0}, {"Protection", 11}, {"Retribution", 40}}

-- A client with the modern call. `groups` holds the trees of each talent group.
local function modern(groups, active, opts)
    opts = opts or {}
    local api = {
        IsInGuild = function() return true end,
        GetGuildInfo = function() return "Tiger Team" end,
        UnitClass = function() return "Paladin", "PALADIN" end,
        GetNumTalentTabs = function() return #groups[1] end,
        GetNumTalentGroups = function() return #groups end,
        C_SpecializationInfo = {
            GetActiveSpecGroup = function() return active end,
            GetSpecializationInfo = function(tab, inspect, pet, _, _, group)
                assert(inspect == false and pet == false, "reads the player, not an inspect target or a pet")
                local row = groups[group] and groups[group][tab]
                if row then return 1000 + tab, row[1], "text", 1, "role", 1, row[2], "background", row[2], true end
            end,
        },
    }
    for name, value in pairs(opts) do api[name] = value end
    return api
end

test("standalone talent reads require Tiger Team membership", function()
    local api = modern({HOLY}, 1)
    local reads = 0
    api.UnitClass = function() reads = reads + 1 return "Paladin", "PALADIN" end
    api.GetGuildInfo = function() return "Other Guild" end
    equal(Client.read_talents(api), nil)
    api.GetGuildInfo = nil
    equal(Client.read_talents(api), nil)
    equal(reads, 0)
end)

local function summary(read)
    local parts = {}
    for _, group in ipairs(read.groups) do
        local points = {}
        for _, tree in ipairs(group.trees) do points[#points + 1] = tree.name .. "=" .. tree.points end
        parts[#parts + 1] = group.group .. ":" .. table.concat(points, ",")
    end
    return read.class .. " active=" .. read.active_group .. " " .. table.concat(parts, " | ")
end

test("a client with one talent group gives group 1 with every tree", function()
    local read = assert(Client.read_talents(modern({HOLY}, 1)))
    equal(summary(read), "paladin active=1 1:Holy=31,Protection=0,Retribution=20")
    assert(Talents.check(read), "the read passes the check")
end)

test("dual spec gives both groups and the active one", function()
    local read = assert(Client.read_talents(modern({HOLY, RET}, 2)))
    equal(summary(read), "paladin active=2 1:Holy=31,Protection=0,Retribution=20 | 2:Holy=0,Protection=11,Retribution=40")
end)

test("a client without the group count or the active group records group 1", function()
    local api = modern({HOLY}, 1)
    api.GetNumTalentGroups, api.C_SpecializationInfo.GetActiveSpecGroup = nil, nil
    local read = assert(Client.read_talents(api))
    equal(#read.groups, 1)
    equal(read.active_group, 1)
end)

test("a client without the tab count reads until a tab has no name", function()
    local api = modern({{{"Arms", 5}, {"Fury", 40}}}, 1)
    api.GetNumTalentTabs = nil
    api.UnitClass = function() return "Warrior", "WARRIOR" end
    equal(summary(assert(Client.read_talents(api))), "warrior active=1 1:Arms=5,Fury=40")
end)

test("the old global GetTalentTabInfo is read in both of its forms", function()
    local old = {
        IsInGuild = function() return true end,
        GetGuildInfo = function() return "Tiger Team" end,
        UnitClass = function() return "Priest", "PRIEST" end,
        GetNumTalentTabs = function() return 3 end,
        GetActiveTalentGroup = function() return 1 end,
        GetTalentTabInfo = function(tab) local row = ({{"Discipline", 3}, {"Holy", 41}, {"Shadow", 7}})[tab]; return row[1], 1, row[2], "file" end,
    }
    equal(summary(assert(Client.read_talents(old))), "priest active=1 1:Discipline=3,Holy=41,Shadow=7")
    old.GetTalentTabInfo = function(tab) local row = ({{"Discipline", 3}, {"Holy", 41}, {"Shadow", 7}})[tab]; return 700 + tab, row[1], "text", 1, row[2], "file" end
    equal(summary(assert(Client.read_talents(old))), "priest active=1 1:Discipline=3,Holy=41,Shadow=7")
end)

test("a missing API, an error, or a tree that cannot be read gives no read", function()
    equal(Client.read_talents({UnitClass = function() return "Paladin", "PALADIN" end}), nil)
    equal(Client.read_talents({}), nil)
    local api = modern({HOLY}, 1)
    api.C_SpecializationInfo.GetSpecializationInfo = function() error("blocked") end
    equal(Client.read_talents(api), nil)
    local partial = modern({HOLY}, 1)
    local original = partial.C_SpecializationInfo.GetSpecializationInfo
    partial.C_SpecializationInfo.GetSpecializationInfo = function(tab, ...) if tab ~= 3 then return original(tab, ...) end end
    equal(Client.read_talents(partial), nil, "a group with one unreadable tree is not saved")
    local second = modern({HOLY, RET}, 1)
    local first_only = second.C_SpecializationInfo.GetSpecializationInfo
    second.C_SpecializationInfo.GetSpecializationInfo = function(tab, a, b, c, d, group) if group == 1 then return first_only(tab, a, b, c, d, group) end end
    equal(Client.read_talents(second), nil, "a dual spec read that misses group 2 is not saved either")
    local dead = modern({HOLY}, 1)
    dead.UnitClass = function() return nil end
    equal(Client.read_talents(dead), nil)
end)

test("capabilities report the talent read", function()
    equal(Client.capabilities(modern({HOLY}, 1)).talents, true)
    equal(Client.capabilities({GetTalentTabInfo = function() end}).talents, true)
    equal(Client.capabilities({}).talents, false)
end)

test("a row keeps its time while the read is the same and changes with a real change", function()
    local saved = Talents.saved(nil)
    local read = assert(Client.read_talents(modern({HOLY, RET}, 1)))
    equal(Talents.record(saved, "nix-forever", "Nix-Forever", read, NOW), true)
    local row = saved.own["nix-forever"]
    equal(row.character, "Nix-Forever")
    equal(row.class, "paladin")
    equal(row.scanned_at, NOW)
    equal(Talents.record(saved, "nix-forever", "Nix-Forever", read, NOW + 600), false, "the same read changes nothing")
    equal(saved.own["nix-forever"].scanned_at, NOW)
    local swapped = assert(Client.read_talents(modern({HOLY, RET}, 2)))
    equal(Talents.record(saved, "nix-forever", "Nix-Forever", swapped, NOW + 900), true, "a changed active group is a change")
    equal(saved.own["nix-forever"].scanned_at, NOW + 900)
    equal(saved.own["nix-forever"].active_group, 2)
    local respec = assert(Client.read_talents(modern({HOLY, {{"Holy", 0}, {"Protection", 51}, {"Retribution", 0}}}, 2)))
    equal(Talents.record(saved, "nix-forever", "Nix-Forever", respec, NOW + 800), true)
    equal(saved.own["nix-forever"].scanned_at, NOW + 901, "a clock that went back never makes the row older")
end)

test("the check refuses what the bot would refuse", function()
    local good = assert(Client.read_talents(modern({HOLY}, 1)))
    local function with(change)
        local copy = Talents.check(good)
        change(copy)
        return Talents.check(copy)
    end
    assert(with(function() end))
    equal(with(function(r) r.class = "deathknight" end), nil)
    equal(with(function(r) r.active_group = 2 end), nil)
    equal(with(function(r) r.groups[1].trees[1].points = 71 end), nil)
    equal(with(function(r) r.groups[1].trees[1].points = 1.5 end), nil)
    equal(with(function(r) r.groups[1].trees[2].name = "Holy" end), nil, "two trees with one name")
    equal(with(function(r) r.groups[1].trees[1].name = "|cff00ff00Holy|r" end).groups[1].trees[1].name, "Holy", "colour codes are removed")
    equal(with(function(r) r.groups[1].trees[4] = {name = "Extra", points = 0} end), nil)
    equal(with(function(r) r.groups[1].group = 2 end), nil)
    equal(Talents.record(Talents.saved(nil), "k", "K-Forever", good, 5), false, "a clock that is not set saves nothing")
end)

test("the saved table holds at most 64 characters", function()
    local saved = Talents.saved({v = 2, own = {}})
    local read = assert(Client.read_talents(modern({HOLY}, 1)))
    for i = 1, 64 do assert(Talents.record(saved, "c" .. i .. "-forever", "C" .. i .. "-Forever", read, NOW)) end
    equal(Talents.record(saved, "extra-forever", "Extra-Forever", read, NOW), false)
    equal(Talents.record(saved, "c1-forever", "C1-Forever", assert(Client.read_talents(modern({HOLY, RET}, 1))), NOW + 1), true, "a known character still updates")
end)

test("the modern call that exists but gives nothing falls back to the global tab call", function()
    local function global(api)
        api.GetTalentTabInfo = function(tab) local row = HOLY[tab]; return 700 + tab, row[1], "text", 1, row[2], "file" end
    end
    local erroring = modern({HOLY}, 1)
    erroring.C_SpecializationInfo.GetSpecializationInfo = function() error("blocked") end
    global(erroring)
    equal(summary(assert(Client.read_talents(erroring))), "paladin active=1 1:Holy=31,Protection=0,Retribution=20", "an error falls back")
    local odd = modern({HOLY}, 1)
    odd.C_SpecializationInfo.GetSpecializationInfo = function() return "not a number", {} end
    global(odd)
    equal(summary(assert(Client.read_talents(odd))), "paladin active=1 1:Holy=31,Protection=0,Retribution=20", "an unexpected shape falls back")
    local first = modern({HOLY}, 1)
    global(first)
    first.GetTalentTabInfo = function() error("the modern call is enough") end
    equal(summary(assert(Client.read_talents(first))), "paladin active=1 1:Holy=31,Protection=0,Retribution=20", "a good modern read does not call the global one")
end)

test("the modern active group that errors or gives no group falls back to GetActiveTalentGroup", function()
    local erroring = modern({HOLY, RET}, 1)
    erroring.C_SpecializationInfo.GetActiveSpecGroup = function() error("blocked") end
    erroring.GetActiveTalentGroup = function() return 2 end
    equal(assert(Client.read_talents(erroring)).active_group, 2, "an error falls back")
    local odd = modern({HOLY, RET}, 1)
    odd.C_SpecializationInfo.GetActiveSpecGroup = function() return "two" end
    odd.GetActiveTalentGroup = function() return 2 end
    equal(assert(Client.read_talents(odd)).active_group, 2, "an unexpected value falls back")
    local good = modern({HOLY, RET}, 1)
    good.GetActiveTalentGroup = function() return 2 end
    equal(assert(Client.read_talents(good)).active_group, 1, "a good modern value is kept")
end)

test("a tab count of 0 or not an integer gives no read, and only a client without the count is probed", function()
    for _, count in ipairs({0, 1.5, 4, "3"}) do
        local api = modern({HOLY}, 1)
        api.GetNumTalentTabs = function() return count end
        equal(Client.read_talents(api), nil, "tab count " .. tostring(count))
    end
    local erroring = modern({HOLY}, 1)
    erroring.GetNumTalentTabs = function() error("blocked") end
    equal(Client.read_talents(erroring), nil, "a count that errors")
    local absent = modern({HOLY}, 1)
    absent.GetNumTalentTabs = nil
    equal(summary(assert(Client.read_talents(absent))), "paladin active=1 1:Holy=31,Protection=0,Retribution=20", "no count: probed")
end)

test("a tree name has at most 32 characters, not 32 bytes", function()
    local russian = "Совершенствование"
    assert(#russian > 32 and #russian <= 128, "the name is 34 bytes")
    local read = assert(Client.read_talents(modern({{{russian, 10}, {"Protection", 0}, {"Retribution", 20}}}, 1)))
    equal(assert(Talents.check(read)).groups[1].trees[1].name, russian, "34 bytes, 17 characters")
    local limit = string.rep("Я", 32)
    equal(assert(Talents.check(assert(Client.read_talents(modern({{{limit, 1}, {"Protection", 0}, {"Retribution", 20}}}, 1))))).groups[1].trees[1].name, limit, "32 characters")
    equal(Talents.check(assert(Client.read_talents(modern({{{limit .. "Я", 1}, {"Protection", 0}, {"Retribution", 20}}}, 1)))), nil, "33 characters")
    equal(Talents.check(assert(Client.read_talents(modern({{{string.rep("a", 129), 1}, {"Protection", 0}, {"Retribution", 20}}}, 1)))), nil, "more than 128 bytes")
end)

test("talents saved table uses version 2 and discards legacy version 1 rows", function()
    local read = assert(Client.read_talents(modern({HOLY}, 1)))
    local fresh = Talents.saved(nil)
    equal(fresh.v, 2)
    equal(next(fresh.own), nil)

    local legacy = Talents.saved({
        v = 1,
        own = {
            ["nix-forever"] = {
                character = "Nix-Forever", class = "paladin", scanned_at = NOW,
                active_group = 1, groups = read.groups,
            },
        },
    })
    equal(legacy.v, 2)
    equal(next(legacy.own), nil, "legacy v1 rows are discarded")
    equal(Talents.record({v = 1, own = {}}, "nix-forever", "Nix-Forever", read, NOW), false, "v1 tables refuse writes")

    assert(Talents.record(legacy, "nix-forever", "Nix-Forever", read, NOW))
    local kept = Talents.saved(legacy)
    equal(kept.v, 2)
    assert(kept.own["nix-forever"], "v2 rows survive load")
end)

test("talents prune keeps exact confirmed roster keys and removes departed rows", function()
    local read = assert(Client.read_talents(modern({HOLY}, 1)))
    local saved = Talents.saved(nil)
    assert(Talents.record(saved, "alder-forever", "Alder-Forever", read, NOW))
    assert(Talents.record(saved, "birch-forever", "Birch-Forever", read, NOW))
    assert(Talents.record(saved, "cedar-forever", "Cedar-Forever", read, NOW))
    saved.own["Alder-Forever"] = saved.own["alder-forever"]
    saved.own["alder-other"] = saved.own["alder-forever"]
    saved.own["alder"] = saved.own["alder-forever"]
    saved.own["false-forever"] = saved.own["alder-forever"]
    saved.own[99] = saved.own["alder-forever"]

    equal(Talents.prune(saved, nil), false, "missing roster prunes nothing")
    assert(saved.own["cedar-forever"], "departed row stays without a confirmed roster")

    local members = {
        ["alder-forever"] = {name = "Alder-Forever", online = true},
        ["birch-forever"] = {name = "Birch-Forever", online = false},
        ["blair-forever"] = {name = "Blair-Forever", online = true},
        ["false-forever"] = false,
    }
    equal(Talents.prune(saved, members), true)
    assert(saved.own["alder-forever"], "online confirmed member stays")
    assert(saved.own["birch-forever"], "offline confirmed member stays")
    equal(saved.own["cedar-forever"], nil, "departed member is pruned")
    equal(saved.own["Alder-Forever"], nil, "case mismatch is pruned")
    equal(saved.own["alder-other"], nil, "realm mismatch is pruned")
    equal(saved.own["alder"], nil, "partial key is pruned")
    equal(saved.own["false-forever"], nil, "false roster entry is pruned")
    equal(saved.own[99], nil, "non-string key is pruned")
    equal(saved.own["blair-forever"], nil, "guildmate is not added")
    equal(Talents.prune(saved, members), false, "second prune reports no change")
end)

print("PASS talents")
