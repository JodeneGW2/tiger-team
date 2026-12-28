local F = dofile("addon/test/legendary-fixture.lua")
local Store = dofile("addon/TigerQuartermaster/Store.lua")
local Bus = dofile("addon/TigerQuartermaster/SyncBus.lua")

local function serialize(value)
    if type(value) == "string" then return string.format("%q", value) end
    if type(value) ~= "table" then return tostring(value) end
    local fields = {}
    for key, entry in pairs(value) do
        fields[#fields + 1] = "[" .. serialize(key) .. "] = " .. serialize(entry) .. ","
    end
    table.sort(fields)
    return "{\n" .. table.concat(fields, "\n") .. "\n}"
end

local function clone_db(db)
    return assert(loadstring("return " .. serialize(db)))()
end

local function save_db(state, path)
    local file = assert(io.open(path, "w"))
    assert(file:write("TigerQuartermasterDB = ", serialize(state.db), "\n"))
    assert(file:close())
end

local function load_package(path)
    TigerQuartermasterData = nil
    dofile(path)
    return assert(TigerQuartermasterData, "Missing TigerQuartermasterData in " .. path)
end

local function copy_roster(entries)
    local out = {}
    for i, entry in ipairs(entries) do
        out[i] = {name = entry.name, online = entry.online ~= false}
    end
    return out
end

local function init_writer(player, data, master, members, now, db, install_id)
    local state = assert(Store.init(db, data, {now = now, addon_version = "0.14.16"}))
    if install_id then state.db.install_id = install_id end
    state.raid_members = copy_roster(members)
    Store.sync_role(state, {
        in_raid = true,
        self_name = player,
        self_rank = 1,
        master_looter = master,
        master_looter_online = true,
    }, now)
    return state
end

local function send_presence(target, peer, now)
    local chunk = Bus.encode_presence({
        addon_version = peer.addon_version,
        has_data = true,
        install_id = peer.db.install_id,
        chain_rseq = peer.chain_walk and peer.chain_walk.loot_opened and peer.chain_walk.rseq or nil,
    }, "rp")[1]
    local msg = assert(Bus.receive(Bus.new_receiver(), peer.self_name, chunk))
    Store.on_remote_presence(target, msg, peer.self_name, now)
end

local function send_handoff(target, event)
    local chunk = Bus.encode_handoff(event, "rh")[1]
    local msg = assert(Bus.receive(Bus.new_receiver(), event.to, chunk))
    assert(Store.on_remote_handoff(target, msg, event.to))
end

local function build_drop(source, raw)
    return {
        slot = raw.slot,
        slot_key = raw.slot_key or (source .. ":" .. raw.slot),
        source_guid = raw.source_guid or source,
        item_id = raw.item_id or F.ITEM,
        name = raw.name or "Twisted Bough of the World Tree",
        quality = raw.quality or 4,
        candidates = raw.candidates,
    }
end

local function run(spec_path, out_dir, path_a, path_b)
    local spec = assert(dofile(spec_path))
    local data_a = load_package(path_a)
    local data_b = path_b and load_package(path_b) or nil
    local clock = spec.now or (data_a.raid.starts_at + 100)
    local source = spec.source or "Creature-rollover"
    local boss = spec.boss or "Nythus"
    local master_a = spec.master_a or "Oak Warden"
    local master_b = spec.master_b or "Stand In"
    local members = spec.roster or {}
    F.NOW = clock
    math.randomseed(spec.seed or 901)

    local writers = {
        a = init_writer(master_a, data_a, master_a, members, clock, nil, spec.install_a or "install-one-0123456789"),
    }
    local packages = {a = data_a, b = data_b}
    if data_b then
        writers.b = init_writer(master_b, data_b, master_a, members, clock, nil, spec.install_b or "install-two-0123456789")
        send_presence(writers.a, writers.b, clock)
        send_presence(writers.b, writers.a, clock)
    end
    local active = "a"

    local function current()
        return writers[active]
    end

    local function find_copy(state, key)
        if key then return assert(state.chain_by_key[key], "Unknown copy " .. key) end
        local _, open_copy = Store.chain_active_offer(state)
        if open_copy then return open_copy end
        return assert(state.chain_walk.copies[#state.chain_walk.copies], "No chain copy available")
    end

    for index, step in ipairs(spec.steps) do
        clock = step.at or (clock + 1)
        F.NOW = clock
        local kind = step.kind
        if kind == "open" then
            if step.roster then
                members = step.roster
                for _, writer in pairs(writers) do writer.raid_members = copy_roster(members) end
            end
            local drops = {}
            for i, raw in ipairs(step.drops) do drops[i] = build_drop(source, raw) end
            Store.on_loot_opened(current(), step.boss or boss, drops, clock)
            Store.tick(current(), clock)
        elseif kind == "tick" then
            Store.tick(current(), clock)
        elseif kind == "reply" then
            local state = current()
            local offer, copy = Store.chain_active_offer(state)
            assert(offer, "Expected open offer at step " .. index)
            if step.expected_main then
                assert(offer.main == step.expected_main,
                    "Step " .. index .. " offered " .. tostring(offer.main) .. " instead of " .. step.expected_main)
            end
            assert(Store.chain_reply(state, {
                copy_key = copy.copy_key,
                offer_no = offer.offer_no,
                code = offer.code,
                raid_id = state.data.raid.id,
                snapshot_id = state.data.snapshot.id,
                answer = step.answer,
            }, offer.main, step.source or "addon", clock))
            Store.tick(state, clock)
        elseif kind == "deliver_chain" then
            local target_key = step.writer or active
            local state = assert(writers[target_key])
            local copy = find_copy(state, step.copy_key)
            assert(Store.on_item_given(state, {
                item_id = step.item_id or copy.item_id,
                slot_key = copy.copy_key,
                name = step.name or copy.name,
                to = step.to,
                how = step.how or "master_loot",
            }, clock))
            Store.tick(state, clock)
        elseif kind == "fallback_claim" then
            local state = current()
            local copy = find_copy(state, step.copy_key)
            for _, entry in ipairs(step.claims) do
                assert(Store.set_proxy_claim(state, copy.copy_key, entry.name, entry.choice, clock))
            end
            local closed = assert(Store.close_claim_window(state, "manual", clock))
            local decided = closed.awards_to_send and closed.awards_to_send[1]
            if step.expected_winner ~= nil then
                assert(decided and decided.winner == step.expected_winner,
                    "Step " .. index .. " fallback winner " .. tostring(decided and decided.winner) ..
                    " instead of " .. tostring(step.expected_winner))
            end
            if step.expected_closed ~= nil then
                local rec = state.night_by_slot[copy.copy_key]
                assert((rec and rec.closed_season == true) == step.expected_closed,
                    "Step " .. index .. " unexpected closed_season flag")
            end
            Store.tick(state, clock)
        elseif kind == "reload" then
            local key = step.writer or active
            local prior = assert(writers[key])
            local master = writers[active].self_name
            writers[key] = init_writer(prior.self_name, packages[key], master, members, clock, clone_db(prior.db))
        elseif kind == "handoff" then
            local next_key = assert(step.to)
            local old_writer = assert(writers[active])
            local new_writer = assert(writers[next_key])
            if step.roster then
                members = step.roster
                old_writer.raid_members = copy_roster(members)
                new_writer.raid_members = copy_roster(members)
            end
            if step.send_status ~= false then
                local packet = F.packet(Bus, "CS", Store.chain_status(old_writer), old_writer.self_name)
                assert(Store.on_chain_status(new_writer, packet, old_writer.self_name, clock))
            end
            new_writer = init_writer(new_writer.self_name, packages[next_key], new_writer.self_name, members, clock, clone_db(new_writer.db))
            writers[next_key] = new_writer
            local handoffs = F.events(new_writer, "handoff")
            send_handoff(old_writer, assert(handoffs[#handoffs], "Missing handoff event"))
            Store.sync_role(old_writer, {
                in_raid = true,
                self_name = old_writer.self_name,
                self_rank = 1,
                master_looter = new_writer.self_name,
                master_looter_online = true,
            }, clock)
            active = next_key
        elseif kind == "end_raid" then
            local state = current()
            Store.end_raid_reassign_offline(state, clock)
            Store.tick(state, clock)
            local endings = F.events(state, "raid_end")
            assert(#endings == 1 and endings[1].final_rseq == endings[1].rseq, "Expected one complete raid_end")
        else
            error("Unknown step kind: " .. tostring(kind))
        end
    end

    save_db(writers.a, out_dir .. "/writer-a.lua")
    if writers.b then save_db(writers.b, out_dir .. "/writer-b.lua") end
end

if arg and arg[1] then
    run(arg[1], assert(arg[2]), assert(arg[3]), arg[4])
end
