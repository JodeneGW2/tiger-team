-- Synthetic 40-player raid world and profile harness built on addon/test/qa-client.lua.
local H = dofile("addon/test/qa-client.lua")

local M = {}
M.RAID_START = 1795651200
M.SECRET_STR = "__QM_SECRET_STR__"
M.SECRET_NUM = 1700017

-- Poisoned userdata: any direct Lua operation without issecretvalue/canaccessvalue errors.
local function make_secret_proxy()
    local proxy = newproxy(true)
    local mt = getmetatable(proxy)
    local function deny()
        error("attempt to access secret value", 2)
    end
    for _, field in ipairs({
        "__tostring", "__concat", "__add", "__sub", "__mul", "__div", "__mod", "__pow",
        "__unm", "__len", "__lt", "__le", "__index", "__newindex", "__call",
    }) do
        mt[field] = deny
    end
    return proxy
end

M.SECRET_PROXY = make_secret_proxy()

-- Platform-independent 31-bit Park-Miller PRNG (exact in IEEE-754 doubles, identical across OSes).
function M.new_rng(seed)
    local state = math.floor(math.abs(tonumber(seed) or 713941)) % 2147483647
    if state == 0 then state = 713941 end
    local rng = {}
    function rng:next_int()
        state = (state * 48271) % 2147483647
        return state
    end
    function rng:int(a, b)
        if not b then
            a, b = 1, a
        end
        if b <= a then return a end
        return a + (self:next_int() % (b - a + 1))
    end
    function rng:pick(list)
        return list[self:int(1, #list)]
    end
    function rng:chance(num, den)
        return self:int(1, den) <= num
    end
    return rng
end

function M.deep_copy(value, seen)
    if type(value) ~= "table" then return value end
    seen = seen or {}
    if seen[value] then return seen[value] end
    local out = {}
    seen[value] = out
    for k, v in pairs(value) do
        out[M.deep_copy(k, seen)] = M.deep_copy(v, seen)
    end
    return out
end

-- Simulates WoW SavedVariables round-trip: copies plain Lua data, drops functions and userdata.
function M.copy_saved(value)
    local t = type(value)
    if t == "string" or t == "number" or t == "boolean" then return value end
    if t ~= "table" then return nil end
    local out = {}
    for k, v in pairs(value) do
        local kt = type(k)
        if kt == "string" or kt == "number" then
            local cv = M.copy_saved(v)
            if cv ~= nil then out[k] = cv end
        end
    end
    return out
end

local CLASSES = {
    "WARRIOR", "PRIEST", "SHAMAN", "PALADIN", "DRUID", "MAGE", "WARLOCK", "ROGUE", "HUNTER",
}
local CLASS_RGB = {
    WARRIOR = {r = 0.78, g = 0.61, b = 0.43},
    PRIEST  = {r = 1.00, g = 1.00, b = 1.00},
    SHAMAN  = {r = 0.00, g = 0.44, b = 0.87},
    PALADIN = {r = 0.96, g = 0.55, b = 0.73},
    DRUID   = {r = 1.00, g = 0.49, b = 0.04},
    MAGE    = {r = 0.41, g = 0.80, b = 0.94},
    WARLOCK = {r = 0.58, g = 0.51, b = 0.79},
    ROGUE   = {r = 1.00, g = 0.96, b = 0.41},
    HUNTER  = {r = 0.67, g = 0.83, b = 0.45},
}
local CLASS_TCOORDS = {}
for i, c in ipairs(CLASSES) do
    local col = (i - 1) % 4
    local row = math.floor((i - 1) / 4)
    CLASS_TCOORDS[c] = {col * 0.25, (col + 1) * 0.25, row * 0.25, (row + 1) * 0.25}
end

local FIRST_NAMES = {
    "Alder", "Blair", "Casey", "Dana", "Eli", "Fern", "Gale", "Hugo", "Ivan", "Jude",
    "Kira", "Lark", "Moss", "Nora", "Orin", "Pine", "Quin", "Reed", "Sage", "Tamsin",
    "Uma", "Vale", "Wren", "Xan", "Yael", "Zed", "Bram", "Cove", "Dusk", "Erin",
    "Flint", "Glen", "Hart", "Isle", "Joss", "Kestrel", "Linden", "Maren", "Nyle", "Opal",
}
local LAST_NAMES = {
    "Stone", "Oak", "Reed", "Frost", "Marsh", "Hale", "Pike", "Vane", "Stoll", "Ash",
    "Vale", "Dale", "Holt", "Fen", "Ember", "Brook", "Crest", "Briar", "Thorn", "Ridge",
}

local function make_name(i)
    if i <= #FIRST_NAMES then
        return FIRST_NAMES[i] .. " " .. LAST_NAMES[((i - 1) % #LAST_NAMES) + 1]
    end
    return "Raider" .. i
end

local RAID_LAYOUT = {
    {"WARRIOR", "MAINTANK", "TANK"}, {"WARRIOR", "MAINTANK", "TANK"}, {"WARRIOR", nil, "TANK"}, {"WARRIOR", nil, "DAMAGER"},
    {"PALADIN", nil, "TANK"}, {"PALADIN", nil, "HEALER"}, {"PALADIN", nil, "HEALER"}, {"PALADIN", nil, "HEALER"},
    {"PRIEST", nil, "HEALER"}, {"PRIEST", nil, "HEALER"}, {"PRIEST", nil, "HEALER"}, {"PRIEST", nil, "HEALER"}, {"PRIEST", nil, "HEALER"}, {"PRIEST", nil, "DAMAGER"},
    {"SHAMAN", nil, "HEALER"}, {"SHAMAN", nil, "HEALER"}, {"SHAMAN", nil, "HEALER"}, {"SHAMAN", nil, "DAMAGER"}, {"SHAMAN", nil, "DAMAGER"}, {"SHAMAN", nil, "DAMAGER"},
    {"DRUID", nil, "TANK"}, {"DRUID", nil, "HEALER"}, {"DRUID", nil, "HEALER"}, {"DRUID", nil, "DAMAGER"},
    {"MAGE", nil, "DAMAGER"}, {"MAGE", nil, "DAMAGER"}, {"MAGE", nil, "DAMAGER"}, {"MAGE", nil, "DAMAGER"},
    {"WARLOCK", nil, "DAMAGER"}, {"WARLOCK", nil, "DAMAGER"}, {"WARLOCK", nil, "DAMAGER"}, {"WARLOCK", nil, "DAMAGER"},
    {"ROGUE", nil, "DAMAGER"}, {"ROGUE", nil, "DAMAGER"}, {"ROGUE", nil, "DAMAGER"}, {"ROGUE", nil, "DAMAGER"},
    {"HUNTER", nil, "DAMAGER"}, {"HUNTER", nil, "DAMAGER"}, {"HUNTER", nil, "DAMAGER"}, {"HUNTER", nil, "DAMAGER"},
}

function M.build_roster(n)
    n = n or 40
    local roster = {}
    for i = 1, n do
        local spec = RAID_LAYOUT[((i - 1) % #RAID_LAYOUT) + 1]
        roster[i] = {
            index = i,
            name = make_name(i),
            rank = i == 1 and 2 or (i <= 4 and 1 or 0),
            subgroup = math.floor((i - 1) / 5) + 1,
            class = spec[1],
            zone = "Molten Core",
            online = true,
            dead = false,
            role = spec[2],
            group_role = spec[3],
            is_ml = i == 1,
        }
    end
    return roster
end

function M.build_synced_data(roster, extra_chars)
    extra_chars = extra_chars or 80
    local base = H.data()
    local chars, ordinary, prized, offspec = {}, {}, {}, {}
    for i, m in ipairs(roster) do
        local rrole = m.group_role == "TANK" and "tank" or (m.group_role == "HEALER" and "healer" or "dps")
        chars[i] = {
            name = m.name,
            member = m.name:match("^%S+"),
            member_id = "m" .. i,
            class = m.class,
            role = rrole,
            spec = rrole == "tank" and "Protection" or (rrole == "healer" and "Restoration" or "Arms"),
            qualified = (i % 5 ~= 0),
            main = true,
        }
        ordinary[i] = {name = m.name, credit = tostring((i % 7) - 3), turn = i}
        prized[i] = {name = m.name, credit = tostring((i % 5) - 2), turn = i}
        offspec[i] = {name = m.name, credit = "0", turn = i}
    end
    for i = 1, extra_chars do
        chars[#chars + 1] = {
            name = "GuildAlt" .. i,
            member = "Member" .. (((i - 1) % 40) + 1),
            member_id = "m" .. (((i - 1) % 40) + 1),
            class = CLASSES[((i - 1) % #CLASSES) + 1],
            role = "dps",
            spec = "Combat",
            qualified = true,
            main = false,
        }
    end
    base.generated_at = M.RAID_START - 600
    base.raid = {id = 512, title = "Wednesday raid", starts_at = M.RAID_START, ends_at = M.RAID_START + 10800}
    base.characters = chars
    base.prized = {"Band of Accuria", "Striker's Mark", "Onslaught Girdle", "Neltharion's Tear"}
    base.ledgers = {ordinary = ordinary, prized = prized, offspec = offspec}
    base.awards = {}
    base.notes = {}
    return base
end

function M.build_strategies(roster, bosses_per_night)
    bosses_per_night = bosses_per_night or 12
    local nights = {
        {key = "wednesday", label = "Wednesday"},
        {key = "thursday", label = "Thursday"},
        {key = "sunday", label = "Sunday"},
    }
    local abilities = {
        "Shield Wall", "Last Stand", "Rebirth", "Innervate",
        "Divine Intervention", "Tranquility", "Blessing of Protection", "Challenging Shout",
    }
    local strategies, sid = {}, 1
    for ni, night in ipairs(nights) do
        for bi = 1, bosses_per_night do
            local bname = (ni == 1 and bi == 1) and "Ragnaros" or string.format("Boss %s %d", night.label, bi)
            local phases = {}
            for p = 1, 4 do
                local lines = {}
                for l = 1, 14 do
                    local m1 = roster[((p * 7 + l) % #roster) + 1].name
                    local m2 = roster[((p * 11 + l * 3) % #roster) + 1].name
                    lines[l] = string.format("Move {star} and {skull} with %s and %s on wave %d; tanks swap at 3 stacks.", m1, m2, l)
                end
                phases[p] = {name = "Phase " .. p .. ": Encounter Stage " .. p, lines = lines}
            end
            local cds = {}
            for c = 1, 16 do
                local m = roster[((c * 2 - 1) % #roster) + 1]
                cds[c] = {
                    when = c <= 8 and string.format("0:%02d", c * 15) or ("Phase " .. ((c % 4) + 1)),
                    player = m.name,
                    ability = abilities[((c - 1) % #abilities) + 1],
                    note = c % 2 == 0 and "Call in voice before cast" or nil,
                }
            end
            strategies[#strategies + 1] = {
                id = sid,
                night = night.key,
                boss = bname,
                boss_key = bname:lower(),
                confirmed_at = "2026-12-10T18:00:00.000Z",
                summary = "Enrage 6:00. Keep ranged spread 10 yards around {circle} and {diamond}.",
                phases = phases,
                cooldowns = cds,
                pull_check = {
                    buffs = {"Power Word: Fortitude", "Arcane Intellect", "Mark of the Wild", "Blessing of Kings"},
                    consumables = {"Flask of the Titans", "Greater Fire Protection Potion"},
                    resistances = {{school = "fire", min = 150}},
                    min_durability_pct = 80,
                },
            }
            sid = sid + 1
        end
    end
    return {
        schema = 1,
        revision = "s1-qa-sim",
        generated_at = M.RAID_START - 300,
        my_nights = {"wednesday", "sunday"},
        nights = nights,
        strategies = strategies,
    }
end

function M.build_ledger_data(member_count, award_count)
    member_count = member_count or 250
    award_count = award_count or 300
    local rows, awards = {}, {}
    for i = 1, member_count do
        rows[i] = {
            member_id = "m" .. i,
            name = i <= 40 and make_name(i) or ("GuildMember " .. i),
            class = CLASSES[((i - 1) % #CLASSES) + 1]:lower(),
            credit = tostring((i % 11) - 5),
            credit_dec = (i % 11) - 5,
            turn = i,
            wins = i % 9,
            qualified = (i % 4 ~= 0),
            position = i,
        }
    end
    for i = 1, award_count do
        local w = rows[((i - 1) % member_count) + 1]
        local other = rows[(i % member_count) + 1]
        awards[i] = {
            id = i,
            item_id = 17000 + (i % 120),
            item_name = "Raid Epic Item " .. i,
            quality = 4,
            winner = w.name,
            winner_id = w.member_id,
            winner_class = w.class,
            kind = (i % 5 == 0) and "prized" or ((i % 7 == 0) and "offspec" or "need"),
            ledger = (i % 5 == 0) and "prized" or ((i % 7 == 0) and "offspec" or "ordinary"),
            change = "-1/2",
            change_dec = -0.5,
            boss = "Ragnaros",
            raid = "Molten Core",
            n = 3,
            at = M.RAID_START - i * 600,
            claimants = {
                {name = w.name, member_id = w.member_id, claim = "main", credit_before = "+1", turn_before = 2, in_group = true, reason = "Wins: highest credit."},
                {name = other.name, member_id = other.member_id, claim = "main", credit_before = "0", turn_before = 3, in_group = true, reason = "Lower credit."},
            },
        }
    end
    return {
        schema = 1,
        generated_at = M.RAID_START - 120,
        season = {name = "Season 3"},
        you = "m1",
        awards_total = award_count,
        ledgers = {ordinary = rows, prized = rows, offspec = rows},
        awards = awards,
    }
end

function M.build_calendar_data(roster, now)
    now = now or M.RAID_START
    local tanks, healers, dps = {}, {}, {}
    for i, m in ipairs(roster) do
        local row = {name = m.name, character = m.name, seq = i, class = m.class:lower(), seat = m.group_role == "DAMAGER" and "melee" or ""}
        if m.group_role == "TANK" then tanks[#tanks + 1] = row
        elseif m.group_role == "HEALER" then healers[#healers + 1] = row
        else dps[#dps + 1] = row end
    end
    local events = {}
    for e = 1, 6 do
        events[e] = {
            id = string.format("abcdef01234567%02d", e),
            version = 3,
            title = e == 1 and "Molten Core 40" or ("Guild Raid " .. e),
            kind = "raid",
            optional = false,
            unofficial = false,
            status = "published",
            starts_at = now + e * 86400,
            signup_closes_at = now + e * 86400 - 3600,
            ends_at = now + e * 86400 + 10800,
            local_date = string.format("2026-12-%02d", 13 + e),
            local_time = "19:00",
            notes = "Bring consumables and fire resist.",
            can_edit = true,
            can_cancel = true,
            options = {
                {id = "tank", label = "Tank", capacity = 5, allowed = true, confirmed_count = #tanks, waiting_count = 0, confirmed = {}, confirmed_rows = tanks, waiting = {}, waiting_rows = {}},
                {id = "healer", label = "Healer", capacity = 13, allowed = true, confirmed_count = #healers, waiting_count = 0, confirmed = {}, confirmed_rows = healers, waiting = {}, waiting_rows = {}},
                {id = "dps", label = "DPS", capacity = 22, allowed = true, confirmed_count = #dps, waiting_count = 0, confirmed = {}, confirmed_rows = dps, waiting = {}, waiting_rows = {}},
            },
        }
    end
    return {
        schema = 1,
        revision = "k1-qa",
        generated_at = now - 60,
        events = events,
        receipts = {},
        away = {},
        viewer = {can_manage = true, can_create = {"raid", "dungeon"}},
    }
end

local function base36(n)
    local digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    local out = {}
    while n > 0 do
        local r = n % 36
        out[#out + 1] = digits:sub(r + 1, r + 1)
        n = math.floor(n / 36)
    end
    local rev = {}
    for i = #out, 1, -1 do rev[#rev + 1] = out[i] end
    return table.concat(rev)
end

local crafts_cache = {}
function M.build_crafts_download(crafts_lib, roster, crafter_count, recipes_per_book)
    crafter_count = crafter_count or 60
    recipes_per_book = recipes_per_book or 65
    local ck = crafter_count .. ":" .. recipes_per_book
    if crafts_cache[ck] then return crafts_cache[ck] end
    local profs = {"alchemy", "blacksmithing", "enchanting", "engineering", "leatherworking", "tailoring", "cooking", "first_aid"}
    local cats = {
        "Flasks", "Elixirs", "Potions", "Plate Armor", "Weapons", "Bracers",
        "Cloaks", "Explosives", "Trinkets", "Bags", "Cloth Armor", "Leather Armor",
        "Mail Armor", "Food", "Bandages", "Resistance Gear", "Raid Consumables", "Enchanting Oils",
    }
    local dict, dict_idx = {}, {}
    local function intern(rec)
        local key = rec.recipe_name .. "\0" .. rec.item_name .. "\0" .. rec.item_id .. "\0" .. rec.recipe_id .. "\0" .. rec.category
        local idx = dict_idx[key]
        if not idx then
            idx = #dict + 1
            dict[idx] = {rec.recipe_name, rec.item_name, rec.item_id, rec.recipe_id, rec.category}
            dict_idx[key] = idx
        end
        return idx
    end
    local rows, now = {}, M.RAID_START - 100
    for c = 1, crafter_count do
        local name = c <= #roster and roster[c].name or ("GuildAlt" .. (c - #roster))
        local full = name .. "-Forever"
        local p1 = profs[((c - 1) % #profs) + 1]
        local p2 = profs[((c + 2) % #profs) + 1]
        for _, prof in ipairs({p1, p2}) do
            local recs, refs, seen = {}, {}, {}
            for r = 1, recipes_per_book do
                local id = 20000 + ((c * 17 + r * 31) % 600)
                if not seen[id] then
                    seen[id] = true
                    local cat = cats[((r + c) % #cats) + 1]
                    local rec = {
                        recipe_name = string.format("%s Formula %d", cat, id),
                        item_name = string.format("Crafted %s %d", cat, id),
                        item_id = 30000 + (id % 600),
                        recipe_id = id,
                        category = cat,
                    }
                    recs[#recs + 1] = rec
                    refs[#refs + 1] = base36(intern(rec))
                end
            end
            local rank_hash = crafts_lib.hash({op = "rank", profession = prof, skill = 300, max_skill = 300})
            local book_hash = crafts_lib.hash({op = "book", profession = prof, recipes = recs})
            local ts = now - c * 10
            rows[#rows + 1] = {full, prof, 300, 300, ts, rank_hash, ts, book_hash, 0, table.concat(refs, ",")}
        end
    end
    local dl = {
        schema = 1,
        guild = "Tiger Team",
        generated_at = now,
        crafts = {v = 1, complete = true, dictionary = dict, rows = rows},
    }
    assert(crafts_lib.decode_download(dl.crafts), "synthetic crafts download failed decode_download")
    crafts_cache[ck] = dl
    return dl
end

function M.build_work_orders(count, now)
    count = count or 50
    now = now or M.RAID_START
    local profs = {"alchemy", "blacksmithing", "enchanting", "engineering", "leatherworking", "tailoring"}
    local available, mine, requested = {}, {}, {}
    for i = 1, count do
        local row = {
            order_id = string.format("wo_%032d", i),
            state = "open",
            profession = profs[((i - 1) % #profs) + 1],
            recipe_key = "k" .. i,
            recipe_name = "Crafted Recipe " .. i,
            item_name = "Crafted Item " .. i,
            item_id = 30000 + i,
            recipe_id = 20000 + i,
            quantity = 2,
            materials = "all",
            requester_id = "12345678901234567",
            target_member_id = "",
            crafter_id = "",
            note = "Need before raid.",
            expires_at = now + 86400,
            requester_name = make_name(((i - 1) % 40) + 1),
        }
        available[i] = row
        if i <= 10 then requested[i] = row end
    end
    return {refreshed_at = now, revision = 12, partial = false, available = available, mine = mine, requested = requested}
end

local DEFAULT_BUFFS = {
    {name = "Prayer of Fortitude", spellId = 21564},
    {name = "Arcane Brilliance", spellId = 23028},
    {name = "Gift of the Wild", spellId = 21850},
    {name = "Greater Blessing of Kings", spellId = 25898},
    {name = "Greater Blessing of Might", spellId = 25782},
    {name = "Greater Blessing of Wisdom", spellId = 25894},
    {name = "Greater Blessing of Salvation", spellId = 25895},
    {name = "Flask of the Titans", spellId = 17626},
    {name = "Fire Protection", spellId = 17543},
    {name = "Battle Shout", spellId = 25289},
    {name = "Windfury Totem", spellId = 25587},
    {name = "Devotion Aura", spellId = 10293},
}
local DEFAULT_DEBUFFS = {
    {name = "Magma Blast", applications = 2},
    {name = "Wrath of Ragnaros", applications = 1},
    {name = "Elemental Fire", applications = 3},
    {name = "Melt Weapon", applications = 1},
}

local function new_metrics()
    return {
        frames_created = 0,
        set_text_calls = 0,
        set_point_calls = 0,
        show_hide_calls = 0,
        on_update_calls = 0,
    }
end

-- O(visible descendants) Hide matching WoW OnHide propagation without O(all_frames) scans.
local function collect_visible_onhide(node, out)
    local kids = node.children
    if not kids then return end
    for i = 1, #kids do
        local c = kids[i]
        if c.visible == true then
            if c.scripts and c.scripts.OnHide then out[#out + 1] = c end
            collect_visible_onhide(c, out)
        end
    end
end

local function contains_secret(value, seen)
    if rawequal(value, M.SECRET_PROXY) or value == M.SECRET_NUM then return true end
    local t = type(value)
    if t == "string" then
        return value:find(M.SECRET_STR, 1, true) ~= nil or value:find(tostring(M.SECRET_NUM), 1, true) ~= nil
    end
    if t ~= "table" then return false end
    seen = seen or {}
    if seen[value] then return false end
    seen[value] = true
    for k, v in pairs(value) do
        if contains_secret(k, seen) or contains_secret(v, seen) then
            return true
        end
    end
    return false
end

local cached_static = {}
function M.shared_fixtures(crafts_lib)
    if not cached_static.roster then
        local roster = M.build_roster(40)
        cached_static.roster = roster
        cached_static.data = M.build_synced_data(roster, 80)
        cached_static.ledger_data = M.build_ledger_data(250, 300)
        cached_static.strategies = M.build_strategies(roster, 12)
        cached_static.calendar = M.build_calendar_data(roster, M.RAID_START + 60)
    end
    if crafts_lib and not cached_static.crafts_dl then
        cached_static.crafts_dl = M.build_crafts_download(crafts_lib, cached_static.roster, 60, 65)
    end
    return cached_static
end

-- Build a booted 40-player raid client using H.boot exclusively (no client.test.lua slicing).
function M.boot_raid(opts)
    opts = opts or {}
    H.clear_bad_text()

    local base_roster = opts.base_roster and M.deep_copy(opts.base_roster) or M.build_roster(opts.raid_size or 40)
    local roster = opts.roster and M.deep_copy(opts.roster) or M.deep_copy(base_roster)
    local data = opts.data ~= nil and opts.data or M.build_synced_data(base_roster, opts.extra_chars or 80)
    local ledger_data = opts.ledger_data ~= false and (opts.ledger_data or M.build_ledger_data(opts.ledger_members or 250, opts.ledger_awards or 300)) or nil
    local strategies = opts.strategies ~= false and (opts.strategies or M.build_strategies(base_roster, opts.bosses_per_night or 12)) or nil
    local calendar = opts.calendar ~= false and (opts.calendar or M.build_calendar_data(base_roster, opts.now or (M.RAID_START + 60))) or nil

    local candidates = {}
    for i = 1, #base_roster do candidates[i] = base_roster[i].name end

    local boot_opts = {
        now = opts.now or (M.RAID_START + 60),
        player = opts.player or base_roster[1].name,
        player_class = opts.player_class or base_roster[1].class,
        in_combat = opts.in_combat == true,
        roster = M.deep_copy(roster),
        data = data,
        ledger_data = ledger_data,
        saved = opts.saved,
        loot = opts.loot,
        candidates = candidates,
        measure_strategy_text = opts.measure_strategy_text ~= false,
        no_lines = opts.no_lines == true,
        no_edit_box = opts.no_edit_box == true,
        no_master_loot = opts.no_master_loot == true,
        no_minimap = opts.no_minimap == true,
        no_item_info = opts.no_item_info == true,
        options_frame = opts.options_frame == true,
    }

    local h = H.boot(boot_opts)
    local api = h.api
    local metrics = new_metrics()
    local count_ui = opts.count_ui ~= false
    local missing_apis = opts.missing_apis == true
    local use_unit_event = (opts.register_unit_event ~= false) and not missing_apis
    local clock_f = opts.clock_start or 1000.0
    local restricted_mode = opts.restricted_mode or false
    local update_list, update_set = {}, {}

    local function register_update(f, handler)
        if handler then
            if not update_set[f] then
                update_set[f] = true
                update_list[#update_list + 1] = f
            end
        else
            update_set[f] = nil
        end
    end

    h.metrics = metrics
    h.roster = base_roster
    h.net_queue = {}

    local function secret_val(kind)
        if restricted_mode == "proxy" then return M.SECRET_PROXY end
        if kind == "number" then return M.SECRET_NUM end
        return M.SECRET_STR
    end

    -- Attach pre-ADDON_LOADED data globals and craft download (hashed via the booted Crafts module).
    if strategies then api.TigerQuartermasterStrategies = strategies end
    if calendar then api.TigerQuartermasterCalendar = calendar end
    if opts.crafts ~= false then
        api.TigerQuartermasterCraftsData = opts.crafts or M.build_crafts_download(h.ns.Crafts, base_roster, opts.crafter_count or 60, opts.recipes_per_book or 65)
    end

    -- Keep monotonic clock synced with Main.install's craft_clock before ADDON_LOADED.
    if not (missing_apis and opts.omit_get_time) then
        api.GetTime = function()
            return clock_f
        end
    end
    if h.ns.app then h.ns.app.craft_clock = clock_f end

    function h:get_clock_f() return clock_f end
    function h:advance_clock(dt)
        clock_f = clock_f + dt
        api.advance_time(dt)
    end
    function h:set_restricted(mode)
        restricted_mode = mode or false
    end
    function h:get_restricted()
        return restricted_mode
    end
    function h:reset_metrics()
        for k in pairs(metrics) do metrics[k] = 0 end
    end

    local function wrap_frame(f, is_new)
        if not f then return nil end
        if is_new ~= false and count_ui then metrics.frames_created = metrics.frames_created + 1 end
        if use_unit_event then
            f.unit_events = f.unit_events or {}
            function f:RegisterUnitEvent(ev, u1, u2)
                self.events[ev] = true
                self.unit_events[ev] = {[u1 or ""] = true, [u2 or ""] = true}
            end
        end
        local orig_set_script = f.SetScript
        function f:SetScript(ev, handler)
            orig_set_script(self, ev, handler)
            if ev == "OnUpdate" then
                register_update(self, handler)
            end
        end
        function f:Hide()
            if count_ui then metrics.show_hide_calls = metrics.show_hide_calls + 1 end
            local hidden
            if self.visible == true and self:IsVisible() then
                hidden = {}
                collect_visible_onhide(self, hidden)
            end
            local was = self.visible == true
            self.visible = false
            if was and self.scripts.OnHide then self.scripts.OnHide(self) end
            if hidden then
                for i = 1, #hidden do hidden[i].scripts.OnHide(hidden[i]) end
            end
        end
        function f:Show()
            if count_ui then metrics.show_hide_calls = metrics.show_hide_calls + 1 end
            local was = self.visible == true
            self.visible = true
            if not was and self.scripts.OnShow then self.scripts.OnShow(self) end
        end
        local orig_set_point = f.SetPoint
        function f:SetPoint(...)
            if count_ui then metrics.set_point_calls = metrics.set_point_calls + 1 end
            return orig_set_point(self, ...)
        end
        function f:SetVerticalScroll(v) self.vscroll = v end
        function f:GetVerticalScroll() return self.vscroll or 0 end
        function f:SetScrollChild(c) self.scroll_child = c end
        function f:UpdateScrollChildRect() end
        function f:GetFrameLevel() return self.level or 1 end
        function f:SetTextInsets(...) end
        function f:SetMultiLine(v) self.multiline = v end
        function f:IsMouseOver() return self.mouse_over == true end
        function f:GetScript(ev) return self.scripts[ev] end

        local orig_cfs = f.CreateFontString
        function f:CreateFontString(...)
            local fs = orig_cfs(self, ...)
            local orig_set_text = fs.SetText
            function fs:SetText(v)
                if count_ui then metrics.set_text_calls = metrics.set_text_calls + 1 end
                return orig_set_text(self, v)
            end
            local orig_fs_point = fs.SetPoint
            function fs:SetPoint(...)
                if count_ui then metrics.set_point_calls = metrics.set_point_calls + 1 end
                return orig_fs_point(self, ...)
            end
            return fs
        end
        return f
    end

    -- Wrap pre-existing frames (such as TigerQuartermasterEventFrame) created during H.boot.
    for i = 1, #api.frames do
        local f = api.frames[i]
        wrap_frame(f, false)
        if f.scripts and f.scripts.OnUpdate then register_update(f, f.scripts.OnUpdate) end
    end

    if type(api.CreateFrame) == "function" then
        local orig_create = api.CreateFrame
        api.CreateFrame = function(kind, name, parent, template)
            return wrap_frame((orig_create(kind, name, parent, template)))
        end
    elseif type(api.CreateFrameWithOptions) == "function" then
        local orig_opts = api.CreateFrameWithOptions
        api.CreateFrameWithOptions = function(o)
            return wrap_frame((orig_opts(o)))
        end
    end

    -- Secret/restricted value predicates (WoW 12.x / Forever 16001).
    api.issecretvalue = function(v)
        return v == M.SECRET_STR or v == M.SECRET_NUM or v == M.SECRET_PROXY
    end
    api.canaccessvalue = function(v)
        return v ~= M.SECRET_STR and v ~= M.SECRET_NUM and v ~= M.SECRET_PROXY
    end

    api.RAID_CLASS_COLORS = CLASS_RGB
    api.CLASS_ICON_TCOORDS = CLASS_TCOORDS
    api.GetNormalizedRealmName = function() return "Forever" end
    api.GetRealmName = function() return "Forever" end
    api.GetGuildInfo = function() return "Tiger Team" end
    api.IsInGroup = function() return #api.mock.roster > 1 end
    api.UnitIsGroupLeader = function()
        if restricted_mode == "proxy" then return M.SECRET_PROXY end
        return true
    end
    api.LoggingCombat = function() return true end
    api.IsInInstance = function() return api.mock.in_instance ~= false, api.mock.instance_kind or "raid" end
    api.GetRealZoneText = function() return "Molten Core" end
    api.GetFramerate = function() return 60 end
    api.IsMouseButtonDown = function() return false end
    api.PlaySound = function() return true end
    api.SOUNDKIT = {READY_CHECK = 8960}
    api.ReloadUI = not missing_apis and function() end or nil

    if not missing_apis then
        api.UpdateAddOnMemoryUsage = function() end
        api.GetAddOnMemoryUsage = function() return 2450 end
        api.Enum = {AddOnProfilerMetric = {RecentAverageTime = 1, SessionAverageTime = 2}}
        api.C_AddOnProfiler = {
            GetAddOnMetric = function() return 0.15 end,
        }
        if type(api.C_ChatInfo) == "table" then
            api.C_ChatInfo.InChatMessagingLockdown = function()
                return api.mock.chat_lockdown == true
            end
        end
    end

    -- Guild roster (200 members).
    local guild_size = opts.guild_size or 200
    local guild_roster = {}
    for i = 1, guild_size do
        local name = i <= #base_roster and base_roster[i].name or ("GuildAlt" .. (i - #base_roster))
        local rank = i == 1 and 0 or (i <= 5 and 1 or 4)
        guild_roster[i] = {name = name .. "-Forever", rank = rank, online = i <= 65}
    end
    local show_offline = true
    api.GetGuildRosterShowOffline = function() return show_offline end
    api.SetGuildRosterShowOffline = function(v) show_offline = not not v end
    api.GetNumGuildMembers = function() return guild_size, 65 end
    api.GetGuildRosterInfo = function(i)
        local r = guild_roster[i]
        if not r then return nil end
        return r.name, "Rank " .. r.rank, r.rank, 60, "Warrior", "Molten Core", "", "", r.online
    end
    api.C_GuildInfo = {
        GuildControlGetRankFlags = function(rank) return {[22] = (rank <= 2)} end,
        MemberExistsByName = function() return true end,
        GuildRoster = function() end,
        IsGuildOfficer = function() return true end,
    }

    -- Raid roster with subgroup, dead, role, is_ml and restricted-value simulation.
    api.GetRaidRosterInfo = function(i)
        local r = api.mock.roster[i]
        if not r then return nil end
        if restricted_mode == "typed" or restricted_mode == "proxy" then
            if i == 2 then
                return secret_val("string"), secret_val("number"), secret_val("number"), 60,
                    secret_val("string"), secret_val("string"), secret_val("string"), true, false, nil, secret_val("string")
            end
        elseif restricted_mode == "partial" and r.hidden then
            return M.SECRET_STR, M.SECRET_NUM, r.subgroup or 1, 60, r.class, r.class, r.zone, true, false, nil, true
        end
        return r.name, r.rank, r.subgroup or 1, 60, r.class, r.class, r.zone, r.online, r.dead == true, r.role, r.is_ml
    end

    -- Wrap loot APIs to inject restricted values when enabled and omit GetLootSourceInfo on missing_apis.
    local orig_num_loot = api.GetNumLootItems
    api.GetNumLootItems = function()
        if restricted_mode == "proxy" and api.mock.restrict_loot then return M.SECRET_PROXY end
        if restricted_mode == "typed" and api.mock.restrict_loot then return M.SECRET_NUM end
        return orig_num_loot()
    end
    local orig_loot_info = api.GetLootSlotInfo
    api.GetLootSlotInfo = function(slot)
        if (restricted_mode == "typed" or restricted_mode == "proxy") and api.mock.restrict_loot and slot == 1 then
            return secret_val("string"), secret_val("string"), 1, nil, secret_val("number")
        end
        return orig_loot_info(slot)
    end
    if missing_apis then
        api.GetLootSourceInfo = nil
    end
    if type(api.GetMasterLootCandidate) == "function" then
        local orig_ml_cand = api.GetMasterLootCandidate
        api.GetMasterLootCandidate = function(slot, idx)
            if (restricted_mode == "typed" or restricted_mode == "proxy") and api.mock.restrict_loot and idx == 1 then
                return secret_val("string")
            end
            return orig_ml_cand(slot, idx)
        end
    end

    -- Unit state table for all 40 raid members + boss1.
    local units = {}
    local boss = {name = "Ragnaros", hp = 850000, hp_max = 1000000, classification = "worldboss", casting = "Wrath of Ragnaros"}
    for i, m in ipairs(base_roster) do
        local u = "raid" .. i
        units[u] = {
            name = m.name,
            hp = 5000,
            hp_max = 5000,
            mana = 4000,
            mana_max = 5000,
            dead = false,
            range = true,
            role = m.group_role or "NONE",
            buffs = DEFAULT_BUFFS,
            debuffs = DEFAULT_DEBUFFS,
        }
        units[u .. "target"] = boss
    end
    units["boss1"] = boss
    units["boss1target"] = {name = base_roster[1].name}
    units["target"] = units["boss1"]
    units["targettarget"] = units["boss1target"]
    units["player"] = units["raid1"]
    h.units = units

    api.UnitExists = function(u)
        return units[u] ~= nil
    end
    api.UnitName = function(u)
        if (restricted_mode == "typed" or restricted_mode == "proxy") and u ~= "player" and u ~= "npc" then
            return secret_val("string")
        end
        if u == "player" then return api.mock.player end
        if u == "npc" then return api.mock.npc end
        local d = units[u]
        return d and d.name or nil
    end
    api.UnitClass = function(u)
        if u == "player" then return api.mock.player_class, api.mock.player_class end
        return nil
    end
    api.UnitIsDeadOrGhost = function(u)
        if restricted_mode == "proxy" and u ~= "player" then return M.SECRET_PROXY end
        local d = units[u]
        return d and d.dead == true or false
    end
    api.UnitInRange = function(u)
        if restricted_mode == "proxy" and u ~= "player" then return M.SECRET_PROXY end
        local d = units[u]
        if d and d.range ~= nil then return d.range end
        return true
    end
    for method, field in pairs({UnitHealth = "hp", UnitHealthMax = "hp_max", UnitPower = "mana", UnitPowerMax = "mana_max"}) do
        api[method] = function(u)
            if (restricted_mode == "typed" or restricted_mode == "proxy") and u ~= "player" then return secret_val("number") end
            local d = units[u]
            return d and d[field] or nil
        end
    end
    api.UnitGroupRolesAssigned = function(u)
        if restricted_mode == "typed" and u ~= "player" then return M.SECRET_STR end
        local d = units[u]
        return d and d.role or "NONE"
    end
    api.UnitClassification = function(u)
        if restricted_mode == "typed" and u ~= "player" then return M.SECRET_STR end
        local d = units[u]
        return d and d.classification or "normal"
    end
    api.UnitCastingInfo = function(u)
        if (restricted_mode == "typed" or restricted_mode == "proxy") and u ~= "player" then return secret_val("string") end
        local d = units[u]
        return d and d.casting or nil
    end
    api.UnitChannelInfo = function() return nil end
    api.InCombatLockdown = function() return api.mock.in_combat == true end
    api.UnitAffectingCombat = function(u)
        if restricted_mode == "proxy" and u == "player" and api.mock.in_combat then return M.SECRET_PROXY end
        return u == "player" and api.mock.in_combat == true or false
    end

    if opts.legacy_auras or missing_apis then
        api.UnitBuff = function(u, idx)
            local d = units[u]
            local a = d and d.buffs and d.buffs[idx]
            if not a then return nil end
            if restricted_mode == "typed" and idx == 1 and u ~= "player" then
                return M.SECRET_STR, nil, 0, nil, 0, 0, nil, nil, nil, M.SECRET_NUM
            end
            return a.name, nil, 0, nil, 0, 0, nil, nil, nil, a.spellId
        end
        api.UnitDebuff = function(u, idx)
            local d = units[u]
            local a = d and d.debuffs and d.debuffs[idx]
            if not a then return nil end
            if restricted_mode == "typed" and idx == 1 and u ~= "player" then
                return M.SECRET_STR, nil, M.SECRET_NUM
            end
            return a.name, nil, a.applications
        end
    else
        api.C_UnitAuras = {
            GetAuraDataByIndex = function(u, idx, filter)
                local d = units[u]
                if not d then return nil end
                local list = filter == "HARMFUL" and d.debuffs or d.buffs
                local a = list and list[idx]
                if not a then return nil end
                if (restricted_mode == "typed" or restricted_mode == "proxy") and idx == 1 and u ~= "player" then
                    return {name = secret_val("string"), spellId = secret_val("number"), applications = secret_val("number")}
                end
                return {name = a.name, spellId = a.spellId, applications = a.applications}
            end,
        }
    end

    -- Spells from loaded RaidTools.ABILITIES.
    local spell_by_id, spell_by_name = {}, {}
    local RaidTools = h.ns and h.ns.RaidTools
    if RaidTools and RaidTools.ABILITIES then
        for _, a in ipairs(RaidTools.ABILITIES) do
            spell_by_id[a.id] = a.name
            spell_by_name[a.name] = a.id
        end
    end
    spell_by_id[7384] = "Overpower"
    spell_by_id[23881] = "Bloodthirst"
    spell_by_id[11597] = "Sunder Armor"
    spell_by_id[25286] = "Heroic Strike"
    if not missing_apis then
        api.C_Spell = {
            GetSpellName = function(id)
                if restricted_mode == "typed" and id == 99999 then return M.SECRET_STR end
                return spell_by_id[id] or ("Spell " .. tostring(id))
            end,
            GetSpellInfo = function(name)
                local id = spell_by_name[name]
                if id then return {spellID = id, name = name} end
                return nil
            end,
            GetSpellCooldown = function(id)
                if (restricted_mode == "typed" or restricted_mode == "proxy") and id == 871 then
                    return {startTime = 1, duration = secret_val("number")}
                end
                return {startTime = 0, duration = 0}
            end,
            GetSpellTexture = function(id)
                if restricted_mode == "typed" and id == 99999 then return M.SECRET_NUM end
                return "Interface\\Icons\\Spell_" .. tostring(id)
            end,
        }
    end

    -- Gear, durability, resistance, tooltips.
    api.GetInventoryItemLink = function(_, slot)
        if slot == 4 or slot == 19 then return nil end
        return "|cffa335ee|Hitem:" .. (16800 + slot) .. ":1900:::::::60:::::::|h[Epic Slot " .. slot .. "]|h|r"
    end
    api.GetInventoryItemDurability = function() return 90, 100 end
    api.GetWeaponEnchantInfo = function() return true, 1800000, 1, 1824, false, 0, 0, 0 end
    api.UnitResistance = function()
        if restricted_mode == "typed" then return M.SECRET_NUM, M.SECRET_NUM end
        return 160, 160
    end
    api.GetItemCount = function() return 2 end
    api.GetItemSpell = function() return nil end
    if not opts.no_item_info then
        api.GetItemInfoInstant = function(q)
            return tonumber(q) or 17000, "Armor", "Plate", "INVTYPE_CHEST", "Interface\\Icons\\INV_Chest_01", 4, 4
        end
    end
    if not missing_apis then
        api.C_TooltipInfo = {
            GetInventoryItem = function()
                return {lines = {{leftText = "Epic Item"}, {leftText = "Enchanted: Stamina +7"}}}
            end,
            GetHyperlink = function()
                return {lines = {{leftText = "Epic Item"}, {leftText = "Enchanted: Stamina +7"}}}
            end,
        }
    end

    -- Dispatch an event to every registered frame, honoring RegisterUnitEvent filters.
    function h:fire_all(event, ...)
        local a1 = ...
        for i = 1, #api.frames do
            local f = api.frames[i]
            if f.events[event] and f.scripts.OnEvent then
                local ue = f.unit_events and f.unit_events[event]
                if not ue or ue[a1 or ""] then
                    f.scripts.OnEvent(f, event, ...)
                end
            end
        end
    end

    -- Boot ADDON_LOADED -> PLAYER_LOGIN -> PLAYER_ENTERING_WORLD and hydrate WorkOrders snapshot.
    function h:boot_ready()
        self:fire_all("ADDON_LOADED", "TigerQuartermaster")
        self:fire_all("PLAYER_LOGIN")
        self:fire_all("PLAYER_ENTERING_WORLD")
        local db = api.TigerQuartermasterDB
        if type(db) == "table" and type(db.ui) == "table" and db.ui.last_page == nil then
            db.ui.last_page = "loot"
        end
        if type(db) == "table" and type(db.orders) == "table" and not db.orders.snapshot then
            db.orders.v = 1
            db.orders.opt_in = true
            db.orders.binding_id = string.rep("c", 32)
            db.orders.snapshot = M.build_work_orders(50, api.time())
        end
    end

    -- Advance one rendered frame and drain delayed/duplicate network packets due at or before clock_f.
    function h:step_frame(dt)
        self:advance_clock(dt)
        self:drain_net()
        local i = 1
        while i <= #update_list do
            local f = update_list[i]
            if not update_set[f] then
                table.remove(update_list, i)
            else
                if f.scripts.OnUpdate and H.visible(f) then
                    if count_ui then metrics.on_update_calls = metrics.on_update_calls + 1 end
                    f.scripts.OnUpdate(f, dt)
                end
                i = i + 1
            end
        end
    end

    function h:queue_packet(delay_sec, prefix, body, channel, sender, duplicate_count)
        local n = duplicate_count or 1
        for d = 1, n do
            self.net_queue[#self.net_queue + 1] = {
                deliver_at = clock_f + (delay_sec or 0) + (d - 1) * 0.05,
                prefix = prefix,
                body = body,
                channel = channel,
                sender = sender,
            }
        end
    end

    function h:drain_net(force_all)
        local q = self.net_queue
        if #q == 0 then return 0 end
        local due, keep = {}, {}
        for i = 1, #q do
            local p = q[i]
            if force_all or p.deliver_at <= clock_f + 1e-9 then
                due[#due + 1] = p
            else
                keep[#keep + 1] = p
            end
        end
        self.net_queue = keep
        for i = 1, #due do
            local p = due[i]
            self:fire_all("CHAT_MSG_ADDON", p.prefix, p.body, p.channel, p.sender)
        end
        return #due
    end

    -- Simulate /reload: serialize SavedVariables and boot a fresh client with current raid state.
    function h:reload()
        local saved = M.copy_saved(api.TigerQuartermasterDB)
        local next_opts = {}
        for k, v in pairs(opts) do next_opts[k] = v end
        next_opts.saved = saved
        next_opts.data = data
        next_opts.ledger_data = ledger_data
        next_opts.strategies = strategies
        next_opts.calendar = calendar
        next_opts.crafts = opts.crafts ~= false and api.TigerQuartermasterCraftsData or false
        next_opts.base_roster = base_roster
        next_opts.roster = M.deep_copy(api.mock.roster)
        next_opts.loot = M.deep_copy(api.mock.loot)
        next_opts.now = api.time() + 1
        next_opts.clock_start = clock_f + 1
        next_opts.in_combat = api.mock.in_combat == true
        next_opts.restricted_mode = restricted_mode
        local fresh = M.boot_raid(next_opts)
        fresh:boot_ready()
        return fresh
    end

    function h:collect_errors()
        local errs = {}
        local app = self.ns and self.ns.app
        if app and app.last_error and app.last_error ~= "none" then
            errs[#errs + 1] = "app.last_error=" .. tostring(app.last_error) .. " (" .. tostring(app.error_context) .. ")"
        end
        local db = api.TigerQuartermasterDB
        local diags = type(db) == "table" and db.diagnostics or nil
        if type(diags) == "table" and #diags > 0 then
            local last = diags[#diags]
            errs[#errs + 1] = string.format("diagnostics=%d last=%s/%s", #diags, tostring(last.code), tostring(last.context))
        end
        local bt = H.get_bad_text()
        for i = 1, #bt do
            errs[#errs + 1] = "bad_text:" .. tostring(bt[i])
        end
        local vis = self:visible_text()
        if vis:find(M.SECRET_STR, 1, true) or vis:find(tostring(M.SECRET_NUM), 1, true) then
            errs[#errs + 1] = "secret_leak:visible_text"
        end
        if type(db) == "table" and contains_secret(db.outbox) then
            errs[#errs + 1] = "secret_leak:outbox"
        end
        if contains_secret(api.sent_addon) then
            errs[#errs + 1] = "secret_leak:sent_addon"
        end
        return errs
    end

    return h
end

return M
