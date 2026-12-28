-- /qm qa: real-client QA counters. Run from the repository root: lua addon/test/qa-live.test.lua
local H = dofile("addon/test/qa-client.lua")

local function equal(a, b, msg)
    assert(a == b, (msg and (msg .. ": ") or "") .. tostring(a) .. " ~= " .. tostring(b))
end

local function last(h) return h.api.messages[#h.api.messages] end

local function boot_qa()
    local h = H.boot({ in_raid = false, data = H.data() })
    local api = h.api
    local kb, clock, step = 1000, 0, 1
    api.collectgarbage = function() return kb end
    api.debugprofilestop = function() clock = clock + step return clock end
    api.issecretvalue = function(v) return v == "Hidden" end
    h:ready()
    return h, {
        memory = function(v) kb = v end,
        step = function(v) step = v end,
    }
end

do
    local h = boot_qa()
    local client = h.ns.ClientAdapter
    equal(client.qa_snapshot(h.api), nil, "off by default")
    h:tick(0.6)
    h:fire("GROUP_ROSTER_UPDATE")
    equal(client.qa_snapshot(h.api), nil, "nothing counted while off")
    h:command("qa")
    assert(last(h):find("has not run", 1, true), last(h))
    h:command("qa nonsense")
    assert(last(h):find("Use /qm qa start", 1, true), last(h))
    print("PASS qa is off until started")
end

do
    local h, fake = boot_qa()
    local client = h.ns.ClientAdapter
    local sent_before = #h.api.sent_addon
    h:command("qa start")
    assert(last(h):find("QA is running locally", 1, true), last(h))
    h:tick(0.05)
    fake.memory(1500)
    h:tick(0.75)
    fake.memory(1200)
    h:tick(0.5)
    fake.step(10)
    h:fire("GROUP_ROSTER_UPDATE")
    fake.step(1)
    h:fire("CHAT_MSG_ADDON", "TigerQM", "junk", "RAID", "Guild Mate-Forever")
    h:fire("CHAT_MSG_ADDON", "OtherAddon", "junk", "RAID", "Guild Mate-Forever")
    client.send_addon_message(h.api, "x")
    assert(not client.readable_string(h.api, "Hidden"))
    assert(client.readable_string(h.api, "Fine"))

    local snap = client.qa_snapshot(h.api)
    equal(snap.running, 1)
    equal(snap.seconds, 1, "clock follows the game time")
    equal(snap.frames, 3)
    equal(snap.stalls, 2, "0.75 and 0.5 seconds are over the 0.1 limit")
    equal(snap.frame_max_ms, 750)
    equal(snap.events, 5, "two ticks and three game events")
    equal(snap.slow_events, 1)
    equal(snap.slow_max_ms, 10)
    equal(snap.messages_in, 1, "only our prefixes count")
    equal(snap.messages_out, #h.api.sent_addon - sent_before)
    assert(snap.messages_out >= 1)
    equal(snap.restricted, 1)
    equal(snap.memory_start_kb, 1000)
    equal(snap.memory_end_kb, 1200)
    equal(snap.memory_high_kb, 1500)

    local count = 0
    for key, value in pairs(snap) do
        count = count + 1
        equal(type(key), "string")
        equal(type(value), "number", key)
        equal(value, math.floor(value), key)
    end
    equal(count, 14, "fixed shape")

    h:command("qa status")
    assert(last(h):find("QA running", 1, true) and last(h):find("GROUP_ROSTER_UPDATE", 1, true), last(h))
    print("PASS qa counts frames, events, messages, hidden values and memory")

    h:command("qa stop")
    assert(last(h):find("QA stopped", 1, true), last(h))
    h:tick(0.75)
    h:fire("GROUP_ROSTER_UPDATE")
    local done = client.qa_snapshot(h.api)
    equal(done.running, 0)
    equal(done.frames, 3, "stopped counters stay frozen")
    equal(done.events, 5)
    for key in pairs(h.api.TigerQuartermasterDB) do
        assert(not tostring(key):lower():find("qa", 1, true), "QA saved a setting: " .. tostring(key))
    end
    print("PASS qa stops and keeps nothing in saved data")

    h:command("qa reset")
    equal(client.qa_snapshot(h.api), nil)
    h:command("qa status")
    assert(last(h):find("has not run", 1, true), last(h))
    h:command("qa start")
    h:command("qa reset")
    h:tick(0.75)
    equal(client.qa_snapshot(h.api), nil, "reset also ends a running count")
    print("PASS qa reset clears the numbers")
end

do
    local h = boot_qa()
    h:command("qa start")
    local again = boot_qa()
    equal(again.ns.ClientAdapter.qa_snapshot(again.api), nil, "a reload starts with QA off")
    local bare = H.boot({ in_raid = false, data = H.data() })
    bare:ready()
    bare.api.collectgarbage, bare.api.debugprofilestop = false, false
    bare:command("qa start")
    bare:tick(0.75)
    bare:fire("GROUP_ROSTER_UPDATE")
    local snap = bare.ns.ClientAdapter.qa_snapshot(bare.api)
    equal(snap.memory_start_kb, 0, "no memory reader gives 0")
    assert(snap.frames == 1 and snap.slow_events == 0)
    bare:command("qa status")
    assert(last(bare):find("slow timer off", 1, true) and last(bare):find("memory off", 1, true), last(bare))
    print("PASS qa survives a client without a timer or memory call")
end

do
    local h = boot_qa()
    local db = h.api.TigerQuartermasterDB
    local function fail(script)
        local frame = h.api.CreateFrame("Frame")
        h.ns.ClientAdapter.method(frame, "SetScript", script, function() error("PRIVATE_SENTINEL", 0) end)
        frame.scripts[script](frame)
    end
    h:command("qa start")
    fail("OnClick")
    assert(#db.diagnostics > 0 and not db.diagnostic_qa)
    h:command("qa share")
    h:tick(0.2)
    fail("OnClick")
    local key, sample = next(assert(db.diagnostic_qa))
    equal(db.diagnostic_details[key].hits, 2)
    equal(sample.frames, 1)
    local n = 0
    for _, v in pairs(sample) do
        assert(type(v) == "number" and v >= 0 and v <= 100000000)
        n = n + 1
    end
    equal(n, 11)
    sample.unexpected = "PRIVATE_SENTINEL"
    h.ns.Store.clean_diagnostics(db)
    assert(not db.diagnostic_qa[key].unexpected)
    h:command("qa stop")
    h:command("qa share")
    equal(db.diagnostic_qa[key].frames, 1, "starting a run preserves earlier reports")
    h:tick(0.2)
    h:tick(0.2)
    fail("OnClick")
    local first_repeat = db.diagnostic_qa[key].frames
    equal(first_repeat, 2, "the second run replaces the old counts")
    h:tick(0.2)
    fail("OnClick")
    local later_repeat = db.diagnostic_qa[key].frames
    equal(later_repeat, 2, "one snapshot per run for the same error")
    equal(db.diagnostic_details[key].hits, 4)
    print(string.format("PASS shared QA frames on first and later repeats: %d, %d", first_repeat, later_repeat))
    h:command("qa stop")
    local rt = h.ns.app.raid_tools
    rt.cd_targets = setmetatable({}, {__index = function() error("table index is secret", 0) end})
    rt.events.scripts.OnEvent(rt.events, "UNIT_SPELLCAST_SUCCEEDED", "player", "cast", 29166)
    equal(#db.diagnostics, 2)
    assert(db.diagnostic_qa[key] and not next(db.diagnostic_qa, key))
    fail("OnHide")
    assert(not db.diagnostic_qa[key], "new error evidence after stop must have no shared counters")
    h:command("qa reset")
    assert(not db.diagnostic_qa)
    h:command("qa share")
    fail("OnEnter")
    assert(db.diagnostic_qa)
    h:command("diagnostics off")
    assert(not db.diagnostic_qa and not h.ns.app.qa_sharing)
    h:command("qa share")
    assert(not h.ns.app.qa_sharing)
    h:command("diagnostics on")
    fail("OnClick")
    assert(not db.diagnostic_qa)
    print("PASS QA sharing needs explicit consent and enabled reports")
end

do
    local h = boot_qa()
    local rt = h.ns.app.raid_tools
    local db = h.api.TigerQuartermasterDB
    assert(h.ns.app.run_mode == "live" and h.ns.Store.diagnostics_enabled(db))
    rt.cd_targets = setmetatable({}, {__index = function() error("table index is secret", 0) end})
    rt.events.scripts.OnEvent(rt.events, "UNIT_SPELLCAST_SUCCEEDED", "player", "cast", 29166)
    equal(#db.diagnostics, 1, "the control must produce a report")
    local _, detail = next(db.diagnostic_details)
    equal(detail.category, "secret_value")
    equal(detail.site, "cooldown_target")
    equal(detail.trigger, "UNIT_SPELLCAST_SUCCEEDED")
    assert(detail.stack[1]:match("^RaidTools%.lua:%d+$"), detail.stack[1])
    print("PASS the diagnostic control locates the failure in RaidTools")
end

do
    local h, fake = boot_qa()
    h:command("qa start")
    fake.step(20)
    local frame = h.ns.app.raid_tools.events
    frame.scripts.OnEvent(frame, "UNIT_SPELLCAST_FAILED", "player", "cast", 29166)
    equal(h.ns.ClientAdapter.qa_snapshot(h.api).slow_events, 1)
    h:command("qa stop")
    assert(last(h):find("UNIT_SPELLCAST_FAILED", 1, true))
    assert(last(h):find(h.ns.ClientAdapter.ADDON_VERSION, 1, true))
    assert(last(h):find("all addons", 1, true))
    print("PASS slow RaidTools events appear in the local summary")
end

do
    local h, fake = boot_qa()
    local client = h.ns.ClientAdapter
    h:command("qa share")
    fake.memory(4500)
    equal(client.qa_snapshot(h.api).memory_high_kb, 4500)
    fake.memory(4800)
    h:command("qa stop")
    fake.memory(5200)
    equal(client.qa_snapshot(h.api).memory_end_kb, 4800)
    equal(client.qa_snapshot(h.api).memory_high_kb, 4800)
    h:command("qa share")
    h:command("reset")
    assert(not h.ns.app.qa_sharing and not client.qa_running())
    h:command("qa share")
    assert(h.ns.app.qa_sharing)
    h:command("demo")
    assert(not h.ns.app.qa_sharing and not client.qa_running())
    h:command("qa share")
    assert(not h.ns.app.qa_sharing)
    h:command("demo off")
    assert(not h.ns.app.qa_sharing)
    print("PASS sharing ends on reset and demo entry, and stop reads memory once more")
end

do
    local h = boot_qa()
    local db = {diagnostic_qa = "bad"}
    local version = h.ns.ClientAdapter.ADDON_VERSION
    h.ns.Store.record_diagnostic(db, version, "addon_action_failed", "ui_callback",
        {schema = 2, category = "secret_value", site = "other"}, 1800000000)
    equal(db.diagnostic_details[version .. "|ui_callback"].hits, 1)
    assert(not db.diagnostic_qa)
    print("PASS invalid saved QA cannot block a startup report")
end
