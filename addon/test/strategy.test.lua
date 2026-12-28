local MODULE = "addon/TigerQuartermaster/Strategy.lua"
local GOLDEN = "addon/test/fixtures/StrategyData.sample.lua"

local function equal(actual, expected, label)
    assert(actual == expected, (label and label .. ": " or "") .. tostring(actual) .. " ~= " .. tostring(expected))
end

local function test(name, run)
    local ok, err = pcall(run)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    print("PASS " .. name)
end

local function fresh()
    return assert(dofile(MODULE))
end

local REVISION = "s1-" .. string.rep("a", 64)

local function strategy(change)
    local row = {
        id = 1, night = "wednesday", boss = "Kael'thas", boss_key = "kael'thas", summary = "Kill adds.",
        phases = {{name = "Phase 1", lines = {"Face away.", "Kill {star} first."}}},
        cooldowns = {{when = "Pull", player = "Brindle", ability = "Heroism", note = "now"}},
        pull_check = {buffs = {"Fortitude"}, consumables = {"Flask"}, resistances = {{school = "fire", min = 120}}, min_durability_pct = 80},
        confirmed_at = "2026-12-05T18:00:00.000Z",
    }
    for key, value in pairs(change or {}) do row[key] = value end
    return row
end

local function data(strategies, change)
    local raw = {
        schema = 1, revision = REVISION, generated_at = 1795651200,
        nights = {{key = "wednesday", label = "Wednesday"}, {key = "sunday", label = "Sunday"}},
        my_nights = {"sunday"}, strategies = strategies or {strategy()},
    }
    for key, value in pairs(change or {}) do raw[key] = value end
    return raw
end

test("a missing global gives no data and no error", function()
    _G.TigerQuartermasterStrategies = nil
    local Strategy = fresh()
    equal(#Strategy.nights(), 0)
    equal(#Strategy.my_nights(), 0)
    equal(#Strategy.list(), 0)
    equal(#Strategy.list("wednesday"), 0)
    equal(Strategy.find("wednesday", "kael'thas"), nil)
    equal(Strategy.revision(), nil)
end)

test("the data is read from the global at the first use", function()
    _G.TigerQuartermasterStrategies = data()
    local Strategy = fresh()
    equal(Strategy.revision(), REVISION)
    -- The first use loaded the data. A later change of the global changes nothing until load is called.
    _G.TigerQuartermasterStrategies = nil
    equal(Strategy.find("wednesday", "kael'thas").boss, "Kael'thas")
    equal(Strategy.my_nights()[1], "sunday")
    equal(Strategy.nights()[2].label, "Sunday")
end)

test("the file that the installer writes loads whole, with its quotes, backslashes and pipes", function()
    _G.TigerQuartermasterStrategies = nil
    dofile(GOLDEN)
    local Strategy = fresh()
    assert(Strategy.load(_G.TigerQuartermasterStrategies))
    _G.TigerQuartermasterStrategies = nil
    equal(Strategy.revision(), "s1-" .. string.rep("0", 63) .. "1")
    equal(#Strategy.nights(), 2)
    equal(Strategy.nights()[2].label, 'Sun"day')
    equal(#Strategy.my_nights(), 1)
    equal(#Strategy.list(), 2)
    equal(#Strategy.list("wednesday"), 1)
    local item = Strategy.find("sunday", Strategy.boss_key("  Kael\226\128\153thas "))
    assert(item, "the boss is found by its key")
    equal(item.boss, "Kael'thas")
    equal(item.summary, 'A "quote", a \\ backslash and a || pipe.')
    equal(item.phases[1].lines[2], "Kill {star} first.")
    assert(item.phases[1].name and item.cooldowns[1].when and item.cooldowns[1].ability)
    equal(item.cooldowns[1].note, nil)
    equal(item.cooldowns[2].note, "after the first ||cff00ff00 text")
    equal(item.pull_check.resistances[1].school, "fire")
    equal(item.pull_check.min_durability_pct, 80)
    equal(#item.pull_check.consumables, 0)
end)

test("a schema other than 1, or no table, gives no data", function()
    local Strategy = fresh()
    for _, raw in ipairs({"text", 5, true, {}, data(nil, {schema = 2}), data(nil, {schema = "1"}), data(nil, {revision = 5}), data(nil, {revision = ""})}) do
        equal(Strategy.load(raw), false)
        equal(#Strategy.list(), 0)
        equal(Strategy.revision(), nil)
    end
    equal(Strategy.load(nil), false)
    equal(Strategy.load(data()), true)
    equal(#Strategy.list(), 1)
end)

test("a bad entry is dropped and the other entries stay", function()
    local Strategy = fresh()
    local many = {}
    for i = 1, 150 do many[i] = strategy({id = i, boss = "Boss " .. i, boss_key = "boss " .. i}) end
    local long = string.rep("x", 801)
    local good = strategy({id = 2, boss = "Vashj", boss_key = "vashj"})
    local cases = {
        ["a single pipe in the boss"] = strategy({id = 3, boss = "Kael|cffff0000"}),
        ["an odd run of pipes"] = strategy({id = 4, summary = "a ||| b"}),
        ["a texture code"] = strategy({id = 5, summary = "|TInterface\\Icons\\x:16|t"}),
        ["an unknown night"] = strategy({id = 6, night = "monday"}),
        ["no boss key"] = strategy({id = 7, boss_key = ""}),
        ["a boss that is a number"] = strategy({id = 8, boss = 5}),
        ["no phase"] = strategy({id = 9, phases = {}}),
        ["a phase with no line"] = strategy({id = 10, phases = {{name = "P", lines = {}}}}),
        ["a control character"] = strategy({id = 11, summary = "a\nb"}),
        ["an id that is not a whole number"] = strategy({id = 1.5}),
        ["a summary that is too long"] = strategy({id = 12, summary = string.rep("x", 1601)}),
        ["not a table"] = "x",
    }
    for name, bad in pairs(cases) do
        Strategy.load(data({bad, good}))
        equal(#Strategy.list(), 1, name)
        equal(Strategy.list()[1].boss, "Vashj", name)
    end
    -- Bad rows inside a strategy go; the strategy stays.
    Strategy.load(data({strategy({
        phases = {{name = "Keep", lines = {"ok", long, "Bad|c", 5, "last"}}, {name = "|bad", lines = {"x"}}, "x"},
        cooldowns = {{when = "a", player = "b", ability = "c"}, {when = "a", player = "b|n", ability = "c"}, {when = 1}, {when = "a", player = "b", ability = "c", note = "n|c"}},
        pull_check = {buffs = {"A", "B|c", 7}, consumables = "x", resistances = {{school = "holy", min = 5}, {school = "frost", min = 0}, {school = "nature", min = 60}}, min_durability_pct = 101},
    })}))
    local item = Strategy.list()[1]
    equal(#item.phases, 1)
    equal(table.concat(item.phases[1].lines, ","), "ok,last")
    equal(#item.cooldowns, 1)
    equal(table.concat(item.pull_check.buffs, ","), "A")
    equal(#item.pull_check.consumables, 0)
    equal(#item.pull_check.resistances, 1)
    equal(item.pull_check.resistances[1].school, "nature")
    equal(item.pull_check.min_durability_pct, nil)
    -- The count is capped.
    Strategy.load(data(many))
    equal(#Strategy.list(), Strategy.MAX_STRATEGIES)
    -- The same boss on the same night shows once.
    Strategy.load(data({strategy({id = 1}), strategy({id = 2})}))
    equal(#Strategy.list(), 1)
    equal(Strategy.list()[1].id, 1)
end)

test("a long summary in multibyte text with doubled pipes loads", function()
    local Strategy = fresh()
    -- 300 characters that the server allows, but 3 or 4 bytes each in UTF-8.
    local summary = string.rep("\195\169\228\184\173\240\159\148\165", 99) .. "a||b"
    assert(#summary > 800)
    local line = string.rep("\228\184\173", 199) .. "|| x"
    Strategy.load(data({strategy({id = 3, summary = summary, phases = {{name = "P", lines = {line}}}})}))
    equal(#Strategy.list(), 1)
    equal(Strategy.list()[1].summary, summary)
    equal(Strategy.list()[1].phases[1].lines[1], line)
end)

test("bad nights and my nights are dropped", function()
    local Strategy = fresh()
    Strategy.load(data(nil, {
        nights = {{key = "wednesday", label = "Wed"}, {key = "monday", label = "Mon"}, {key = "wednesday", label = "Again"}, {key = "sunday", label = "S|c"}},
        my_nights = {"sunday", "monday", "sunday", 3},
    }))
    equal(#Strategy.nights(), 1)
    equal(Strategy.nights()[1].label, "Wed")
    equal(#Strategy.my_nights(), 1)
    Strategy.load(data(nil, {nights = "x", my_nights = 5, strategies = "y"}))
    equal(#Strategy.nights(), 0)
    equal(#Strategy.my_nights(), 0)
    equal(#Strategy.list(), 0)
    equal(Strategy.revision(), REVISION)
end)

test("list gives the strategies of one night in boss order", function()
    local Strategy = fresh()
    Strategy.load(data({
        strategy({id = 1, night = "sunday", boss = "Zed", boss_key = "zed"}),
        strategy({id = 2, night = "wednesday", boss = "Mid", boss_key = "mid"}),
        strategy({id = 3, night = "sunday", boss = "Alpha", boss_key = "alpha"}),
    }))
    local sunday = Strategy.list("sunday")
    equal(#sunday, 2)
    equal(sunday[1].boss, "Alpha")
    equal(sunday[2].boss, "Zed")
    equal(#Strategy.list("wednesday"), 1)
    equal(#Strategy.list("monday"), 0)
    equal(Strategy.list()[1].night, "sunday")
    equal(Strategy.find("sunday", "mid"), nil)
    equal(Strategy.find("wednesday", "mid").id, 2)
end)

test("the loaded data does not change when the raw table changes", function()
    local Strategy = fresh()
    local raw = data()
    Strategy.load(raw)
    raw.strategies[1].boss = "Changed"
    raw.strategies[1].phases[1].lines[1] = "Changed"
    equal(Strategy.list()[1].boss, "Kael'thas")
    equal(Strategy.list()[1].phases[1].lines[1], "Face away.")
end)

test("load never raises an error", function()
    local Strategy = fresh()
    local hostile = {
        schema = 1, revision = REVISION,
        nights = {function() end, {key = {}, label = {}}, 5}, my_nights = {{}, print},
        strategies = {{id = {}, night = {}}, {id = 1, night = "sunday", boss = {}, boss_key = {}, phases = 5}, setmetatable({}, {__index = function() error("boom") end})},
    }
    local ok = pcall(Strategy.load, hostile)
    assert(ok, "load raised an error")
    equal(#Strategy.list(), 0)
    assert(pcall(Strategy.find, nil, nil))
    assert(pcall(Strategy.list, {}))
end)

test("boss_key matches the server key", function()
    -- The same vectors are in apps/bot/test/addon-strategies.test.ts for bossKey.
    local vectors = {
        {"Kael'thas", "kael'thas"},
        {"  Kael\226\128\153thas  ", "kael'thas"},
        {"Kael\226\128\152thas", "kael'thas"},
        {"The   Lurker\tBelow\n", "the lurker below"},
        {"Nefarian\194\160Prime\226\128\131x", "nefarian prime x"},
        {"\195\137lise", "\195\169lise"},
        {"A\195\151B", "a\195\151b"},
        {"", ""},
        {"   ", ""},
    }
    local Strategy = fresh()
    for _, vector in ipairs(vectors) do equal(Strategy.boss_key(vector[1]), vector[2]) end
    equal(Strategy.boss_key(nil), "")
    equal(Strategy.boss_key(5), "")
end)

test("raid picks use an immutable identity and accept only a raid lead", function()
    local Strategy = fresh()
    local message = Strategy.encode_pick("wednesday", "boss || name", 21)
    equal(message, "S1|wednesday|boss || name|21")
    local pick = Strategy.decode_pick(message)
    equal(pick.boss_key, "boss || name")
    equal(pick.id, 21)
    local ranks = {alder = 2, blair = 1, cedar = 0}
    assert(Strategy.accept_pick(message, "Alder-Realm", ranks))
    assert(Strategy.accept_pick(message, "Blair", ranks))
    equal(Strategy.accept_pick(message, "Cedar", ranks), nil)
    equal(Strategy.accept_pick(message, "Stranger", ranks), nil)
    assert(Strategy.pick_available(pick, {night = "wednesday", boss_key = "boss || name", id = 21}))
    assert(Strategy.pick_available(pick, {night = "wednesday", boss_key = "boss || name", id = 22}))
    equal(Strategy.pick_available(pick, {night = "wednesday", boss_key = "boss || name", id = 20}), false)
    equal(Strategy.pick_available(pick, nil), false)
    equal(Strategy.decode_pick("S1|wednesday|boss|021"), nil)
    equal(Strategy.decode_pick("S1|monday|boss|21"), nil)
    equal(Strategy.decode_pick("S1|sunday|boss|name|21"), nil)
    equal(Strategy.encode_pick("sunday", "boss", 0), nil)
end)

test("line rendering shows markers, own names, and whole roster names", function()
    local Strategy = fresh()
    local roster = {{name = "Alder Stone", color = "c79c6e"}, {name = "Al", color = "abcdef"}}
    local text, own = Strategy.render_line("Alder Stone meets Al and Alice; Brindle {star} {skull} {unknown} ||c", "Brindle", roster)
    assert(own)
    assert(text:find("|cffc79c6eAlder Stone|r", 1, true))
    assert(text:find("|cffabcdefAl|r and Alice", 1, true))
    assert(text:find("|cffffd100Brindle|r {star}", 1, true) == nil)
    assert(text:find("|cffffd100Brindle|r", 1, true))
    assert(text:find("UI-RaidTargetingIcon_1:14:14", 1, true))
    assert(text:find("UI-RaidTargetingIcon_8:14:14", 1, true))
    assert(text:find("{unknown} ||c", 1, true))
    local _, partial = Strategy.render_line("Brindled", "Brindle", roster)
    equal(partial, false)
    local nights = Strategy.ordered_nights({{key="wednesday"}, {key="sunday"}}, {"sunday"})
    equal(nights[1].key, "sunday")
    equal(nights[2].key, "wednesday")
end)

test("demo strategies contain both nights and do not touch saved data", function()
    local Demo = dofile("addon/TigerQuartermaster/Demo.lua")
    local previous = _G.TigerQuartermasterStrategies
    local rows = Demo.strategies("Brindle")
    equal(#rows.strategies, 2)
    equal(rows.strategies[1].boss, "Bandalar")
    equal(rows.strategies[2].boss, "Deepscar Matriarch")
    assert(rows.strategies[1].phases[1].lines[3]:find("Brindle", 1, true))
    equal(_G.TigerQuartermasterStrategies, previous)
end)

test("all raid markers use addon texture escapes", function()
    local Strategy = fresh()
    local tokens = {"star", "circle", "diamond", "triangle", "moon", "square", "cross", "skull"}
    for i, token in ipairs(tokens) do
        local result = Strategy.render_line("{" .. token .. "}", nil, {})
        assert(result:find("UI-RaidTargetingIcon_" .. i .. ":14:14", 1, true))
    end
end)

local function with_ids(consumables, ids)
    return strategy({pull_check = {buffs = {}, consumables = consumables, consumable_ids = ids, resistances = {}}})
end

test("consumable IDs are kept for exact names, and legacy data has none", function()
    local S = fresh()
    S.load(data({with_ids({"Flask", "Elixir||x"}, {
        {name = "Flask", item_id = 13458, aura_spell_id = 17546}, {name = "Elixir||x", item_id = 2147483647},
    })}))
    local ids = S.find("wednesday", "kael'thas").pull_check.consumable_ids
    equal(#ids, 2)
    equal(ids[1].name, "Flask")
    equal(ids[1].item_id, 13458)
    equal(ids[1].aura_spell_id, 17546)
    equal(ids[2].item_id, 2147483647)
    equal(ids[2].aura_spell_id, nil)
    equal(S.item_edit_text(S.find("wednesday", "kael'thas")):find("13458", 1, true), nil, "the IDs stay out of the edit text")

    local legacy = fresh()
    legacy.load(data({strategy()}))
    equal(#legacy.find("wednesday", "kael'thas").pull_check.consumable_ids, 0)
    equal(#legacy.find("wednesday", "kael'thas").pull_check.consumables, 1)
end)

test("a bad consumable ID row is dropped and the other rows stay", function()
    local bad = {
        {name = "Unknown", item_id = 1}, {name = "flask", item_id = 1}, {name = "Elixir", item_id = 0},
        {name = "Elixir", item_id = 1.5}, {name = "Elixir", item_id = "7"}, {name = "Elixir", item_id = 2147483648},
        {name = "Elixir", item_id = 5, aura_spell_id = 0}, {name = "Elixir", item_id = 5, aura_spell_id = "9"},
        {item_id = 4}, "Flask", 7, {name = "Food", item_id = -3},
    }
    for i, row in ipairs(bad) do
        local S = fresh()
        S.load(data({with_ids({"Flask", "Elixir", "Food"}, {row, {name = "Flask", item_id = 11}})}))
        local ids = S.find("wednesday", "kael'thas").pull_check.consumable_ids
        equal(#ids, 1, "row " .. i)
        equal(ids[1].name, "Flask", "row " .. i)
    end
    local S = fresh()
    S.load(data({with_ids({"Flask"}, "text")}))
    equal(#S.find("wednesday", "kael'thas").pull_check.consumable_ids, 0)
end)

test("a name that occurs twice in the ID list gets no ID", function()
    local S = fresh()
    S.load(data({with_ids({"Flask", "Elixir"}, {
        {name = "Flask", item_id = 1}, {name = "Elixir", item_id = 2}, {name = "Flask", item_id = 3},
    })}))
    local ids = S.find("wednesday", "kael'thas").pull_check.consumable_ids
    equal(#ids, 1)
    equal(ids[1].name, "Elixir")
end)

test("a consumable ID needs its name in the checked consumables", function()
    local S = fresh()
    S.load(data({with_ids({"Flask", ("x"):rep(321)}, {{name = ("x"):rep(321), item_id = 1}, {name = "Flask", item_id = 2}})}))
    local ids = S.find("wednesday", "kael'thas").pull_check.consumable_ids
    equal(#ids, 1)
    equal(ids[1].item_id, 2)
end)

test("a synced potion passes by bag ID or aura ID without the local item cache", function()
    local RaidTools = dofile("addon/TigerQuartermaster/RaidTools.lua")
    local Strategy = fresh()
    local check = {buffs = {}, consumables = {"Test Potion", "Other Potion"}, resistances = {},
        consumable_ids = {{name = "Other Potion", item_id = 602}, {name = "Test Potion", item_id = 601, aura_spell_id = 901}}}
    Strategy.load(data({strategy({pull_check = check})}))
    local rules = RaidTools.rules_for(Strategy.find("wednesday", "kael'thas"))
    local function mask(bag, aura)
        return RaidTools.evaluate(rules, {
            buffs = aura and {"Local aura"} or {}, buff_ids = {aura}, durability = 100,
            item_count = function(id) return id == bag and 1 or 0 end,
        }).cmask
    end
    equal(mask(601), "10", "unopened potion")
    equal(mask(602, 901), "11", "the other potion in bags and an active aura")
    equal(mask(nil, 601), "00", "an item ID is not a spell ID")
    equal(mask(nil, 902), "00", "wrong rank")
end)
