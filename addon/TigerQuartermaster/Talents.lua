local _, ns = ...
local Crafts = (type(ns) == "table" and ns.Crafts) or assert(dofile("addon/TigerQuartermaster/Crafts.lua"))

-- The class and talent points of the characters of this account, saved for the bot (SYNC.md, "Character talents").
-- The row is a saved value, not an event: it has no sequence number and never goes through the outbox.
local Talents = {}

Talents.VERSION = 2
Talents.MAX_ROWS = 64
Talents.MAX_TREES = 3
Talents.MAX_GROUPS = 2
Talents.MAX_POINTS = 70
Talents.CLASSES = {
    warrior = true, paladin = true, hunter = true, rogue = true, priest = true,
    shaman = true, mage = true, warlock = true, druid = true,
}

-- The bot counts 32 characters, not bytes. A name has at most 128 bytes before the characters are counted.
Talents.MAX_NAME_CHARACTERS = 32
Talents.MAX_NAME_BYTES = 128

local function characters(text)
    return select(2, text:gsub("[^\128-\191]", ""))
end

local integer = Crafts.integer

function Talents.saved(value)
    if type(value) ~= "table" or value.v ~= Talents.VERSION then value = {v = Talents.VERSION} end
    if type(value.own) ~= "table" then value.own = {} end
    return value
end

-- Remove saved rows (talents or gear) whose exact key is absent from a confirmed guild roster.
function Talents.prune(saved, members)
    if type(saved) ~= "table" or type(saved.own) ~= "table" or type(members) ~= "table" then return false end
    local removed = false
    for key in pairs(saved.own) do
        if type(key) ~= "string" or not members[key] then
            saved.own[key] = nil
            removed = true
        end
    end
    return removed
end

-- A read as the client gave it, or the same read with clean tree names. Anything else gives nil.
function Talents.check(read)
    if type(read) ~= "table" or not Talents.CLASSES[read.class] then return nil end
    if type(read.groups) ~= "table" or #read.groups < 1 or #read.groups > Talents.MAX_GROUPS then return nil end
    local groups = {}
    for number, group in ipairs(read.groups) do
        if type(group) ~= "table" or group.group ~= number or type(group.trees) ~= "table" then return nil end
        if #group.trees < 1 or #group.trees > Talents.MAX_TREES then return nil end
        local trees, seen = {}, {}
        for i, tree in ipairs(group.trees) do
            if type(tree) ~= "table" or not integer(tree.points, 0, Talents.MAX_POINTS) then return nil end
            local name = Crafts.scan_text(tree.name, Talents.MAX_NAME_BYTES)
            if not name or name == "" or characters(name) > Talents.MAX_NAME_CHARACTERS or seen[name] then return nil end
            seen[name] = true
            trees[i] = {name = name, points = tree.points}
        end
        groups[number] = {group = number, trees = trees}
    end
    if not integer(read.active_group, 1, #groups) then return nil end
    return {class = read.class, active_group = read.active_group, groups = groups}
end

local function same(row, read)
    if type(row) ~= "table" or row.class ~= read.class or row.active_group ~= read.active_group
        or type(row.groups) ~= "table" or #row.groups ~= #read.groups then
        return false
    end
    for number, group in ipairs(read.groups) do
        local saved = row.groups[number]
        if type(saved) ~= "table" or type(saved.trees) ~= "table" or #saved.trees ~= #group.trees then return false end
        for i, tree in ipairs(group.trees) do
            local old = saved.trees[i]
            if type(old) ~= "table" or old.name ~= tree.name or old.points ~= tree.points then return false end
        end
    end
    return true
end

-- Keep a read for one character. `key` and `character` come from Client.craft_player. The row keeps its
-- `scanned_at` while the read is the same, so the watcher sends only a change. Returns true when the row changed.
function Talents.record(saved, key, character, read, now)
    if type(saved) ~= "table" or saved.v ~= Talents.VERSION or type(saved.own) ~= "table" then return false end
    local checked = Talents.check(read)
    if not checked or type(key) ~= "string" or key == "" or type(character) ~= "string" or character == "" then return false end
    if not integer(now, 1000000000, 4000000000) then return false end
    local row = saved.own[key]
    if same(row, checked) then return false end
    if row == nil then
        local count = 0
        for _ in pairs(saved.own) do count = count + 1 end
        if count >= Talents.MAX_ROWS then return false end
    end
    -- A clock that went back must not make the new row older than the one that the bot may have.
    local scanned_at = now
    if type(row) == "table" and integer(row.scanned_at, 1, 4000000000) and scanned_at <= row.scanned_at then
        scanned_at = row.scanned_at + 1
    end
    saved.own[key] = {
        character = character, class = checked.class, scanned_at = scanned_at,
        active_group = checked.active_group, groups = checked.groups,
    }
    return true
end

if type(ns) == "table" then ns.Talents = Talents end
return Talents
