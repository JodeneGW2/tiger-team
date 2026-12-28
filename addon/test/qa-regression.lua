-- No event data enters these tests. Each case uses a new synthetic client.
local H = dofile("addon/test/qa-client.lua")
local cases = {}

function cases.loot_target_guid(h)
    local api, client = h.api, h.ns.ClientAdapter
    api.UnitGUID = function() return "hidden" end
    api.GetLootSourceInfo = function() return "hidden" end
    api.issecretvalue = function(value) return value == "hidden" end
    local _, items = client.read_loot_items(api, 7, "qa")
    assert(#items == 1 and items[1].slot_key == "loot-qa-7:1", "QA: hidden GUID in loot key")
    api.GetLootSourceInfo = function() return "source" end
    local _, readable = client.read_loot_items(api, 7, "qa")
    assert(readable[1].slot_key == "source:1", "QA: discarded readable source")
end

function cases.cooldown_target(h)
    local rt = h.ns.app.raid_tools
    local function cast(event, ...)
        rt.events.scripts.OnEvent(rt.events, "UNIT_SPELLCAST_" .. event, "player", ...)
    end
    h.api.canaccessvalue = function(value) return value ~= 29166 end
    cast("SENT", "Target", "cast", 29166)
    assert(not rt.cd_targets[29166], "QA: hidden cooldown key")
    h.api.C_Spell = {GetSpellName = function() return "Innervate" end}
    h.api.canaccessvalue = nil
    cast("SENT", "Target", "cast", 29166)
    h.api.canaccessvalue = function(value) return value ~= 29166 end
    cast("FAILED", "cast", 29166)
    assert(rt.cd_targets[29166], "QA: hidden failed spell cleared target")
    cast("SUCCEEDED", "cast", 29166)
    assert(rt.cd_targets[29166] and #rt.cd_pending == 0, "QA: hidden successful spell used")
    h.api.canaccessvalue = function(value) return value ~= "cast" end
    cast("FAILED", "cast", 29166)
    assert(rt.cd_targets[29166], "QA: hidden failed GUID cleared target")
    cast("SUCCEEDED", "cast", 29166)
    assert(#rt.cd_pending == 1 and not rt.cd_pending[1].target, "QA: hidden successful GUID matched")
    h.api.canaccessvalue = function(value) return value ~= "Target" end
    cast("SENT", "Target", "cast", 29166)
    cast("SUCCEEDED", "cast", 29166)
    assert(#rt.cd_pending == 2 and not rt.cd_pending[2].target, "QA: cooldown lost or target exposed")
end

function cases.authority(h)
    local state = h.ns.app.state
    state.mode, state.authorized_writer = "raider", "Lead"
    local msg = {slot_key = "raid:1", item_id = 17063, name = "Band of Accuria", winner = "Lead"}
    h.ns.Store.on_remote_award(state, msg, "Visitor")
    assert(not state.seen_slots[msg.slot_key], "QA: accepted award from another sender")
    h.ns.Store.on_remote_award(state, msg, "Lead")
    assert(state.seen_slots[msg.slot_key], "QA: ignored authorized award")
end

function cases.sync(h)
    local bus = h.ns.SyncBus
    local items = {}
    for i = 1, 20 do items[i] = {slot_key = "raid:" .. i, name = "Band of Accuria", item_id = 17063} end
    local parts = bus.encode_open({batch_id = "qa", items = items, boss = "Test"}, "qa")
    assert(#parts > 2)
    local rx = bus.new_receiver()
    assert(not bus.receive(rx, "Visitor", parts[1]))
    for i = #parts, 2, -1 do
        assert(not bus.receive(rx, "Lead", parts[i]), "QA: mixed senders")
        assert(not bus.receive(rx, "Lead", parts[i]), "QA: duplicate counted")
    end
    local msg = bus.receive(rx, "Lead", parts[1])
    assert(msg and #msg.items == #items, "QA: incomplete sync")
end

function cases.delivery(h)
    local api, app = h.api, h.ns.app
    api.issecretvalue = function(value) return value == "source" end
    h:fire("LOOT_OPENED")
    local slot = "Creature-0-1:1"
    app.handle_action("lm_claim", slot, "main")
    h:tick(30)
    assert(h:visible_text():find("Alder Stone", 1, true), "QA: no winner")
    h:click_matching("Give")
    assert(app.pending_ml[1], "QA: no pending award")
    api.issecretvalue = nil
    h:fire("LOOT_SLOT_CLEARED", 1)
    assert(app.pending_ml[1], "QA: false delivery")
    h:confirm_ml(1)
    h:confirm_ml(1)
    local given = 0
    for _, ev in ipairs(api.TigerQuartermasterDB.outbox) do
        if ev.kind == "given" then given = given + 1 end
    end
    assert(given == 1, "QA: delivery count")
end

if arg[1] == "--list" then
    for name in pairs(cases) do print(name) end
    return
end
local run = assert(cases[arg[1]], "unknown QA case")
local h = H.boot({in_raid = true, data = H.data(), loot = {
    {item_id = 17063, name = "Band of Accuria", quality = 4, guid = "source"},
}})
h:ready()
assert(h.ns.app.run_mode == "live" and h.ns.Store.diagnostics_enabled(h.api.TigerQuartermasterDB))
run(h)
assert(#H.get_bad_text() == 0 and #(h.api.TigerQuartermasterDB.diagnostics or {}) == 0, "QA: client error")
print("PASS " .. arg[1] .. " " .. (os.getenv("QM_QA_ROOT") or "addon/TigerQuartermaster"))
