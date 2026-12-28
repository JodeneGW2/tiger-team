local F = dofile("addon/test/legendary-fixture.lua")
local Store = dofile("addon/TigerQuartermaster/Store.lua")
local Bus = dofile("addon/TigerQuartermaster/SyncBus.lua")
local T = 1789750900
local loot_master = "Oak Warden"
F.NOW = T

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

local function save(state, path)
    local file = assert(io.open(path, "w"))
    assert(file:write("TigerQuartermasterDB = ", serialize(state.db), "\n"))
    assert(file:close())
end

local function reply(state, offer, copy, answer, at)
    assert(Store.chain_reply(state, {copy_key = copy.copy_key, offer_no = offer.offer_no, code = offer.code,
        raid_id = state.data.raid.id, snapshot_id = state.data.snapshot.id, answer = answer}, offer.main, "addon", at))
    Store.tick(state, at)
end

local function multi_writer(directory, path_a, path_b, expected_winner, scenario)
    local stand_in = "Stand In"
    local install_a, install_b = "install-one-0123456789", "install-two-0123456789"
    local source, boss = "Creature-save-handoff", "Synthetic boss"
    local function package(path)
        if path then
            dofile(path)
            return assert(TigerQuartermasterData)
        end
        local data = F.package()
        for i, candidate in ipairs(data.chains[1].candidates) do
            local two = scenario == "pass" or scenario == "pre-loot" or scenario == "no-status" or scenario == "held-known" or
                scenario == "held-unknown" or scenario == "returning" or scenario == "roster-leave"
            candidate.interested = i == 1 or (two and i == 2) or (scenario == "returning" and i == 3)
        end
        data.ledgers.prized = {{name = F.B, credit = "0/1", turn = 1}, {name = F.C, credit = "0/1", turn = 2}}
        return data
    end
    local data_a, data_b = package(path_a), package(path_b)
    expected_winner = expected_winner or F.B
    local function load(player, data, master, now, db, winner_online)
        local state = assert(Store.init(db, data, {now = now}))
        state.raid_members = {{name = F.A, online = winner_online}, {name = F.B, online = true}, {name = F.C, online = true},
            {name = loot_master, online = true}, {name = stand_in, online = true}}
        Store.sync_role(state, {in_raid = true, self_name = player, self_rank = 1,
            master_looter = master, master_looter_online = true}, now)
        return state
    end
    local function reload(state, data, master, now, winner_online)
        local db = assert(loadstring("return " .. serialize(state.db)))()
        return load(state.self_name, data, master, now, db, winner_online)
    end
    local function presence(state, peer, now)
        local chunk = Bus.encode_presence({addon_version = peer.addon_version, has_data = true,
            install_id = peer.db.install_id, chain_rseq = peer.chain_walk.loot_opened and peer.chain_walk.rseq or nil}, "p")[1]
        local msg = assert(Bus.receive(Bus.new_receiver(), peer.self_name, chunk))
        Store.on_remote_presence(state, msg, peer.self_name, now)
    end
    local function receive_handoff(state, ev)
        local chunk = Bus.encode_handoff(ev, "h")[1]
        local msg = assert(Bus.receive(Bus.new_receiver(), ev.to, chunk))
        assert(Store.on_remote_handoff(state, msg, ev.to))
    end
    local function end_raid(state, now)
        Store.end_raid_reassign_offline(state, now)
        Store.tick(state, now)
        local ending = F.events(state, "raid_end")
        assert(#ending == 1 and ending[1].final_rseq == ending[1].rseq)
        return ending[1]
    end
    local function start(winner_online)
        local a = load(loot_master, data_a, loot_master, T, nil, winner_online)
        local b = load(stand_in, data_b, loot_master, T, nil, winner_online)
        a.db.install_id, b.db.install_id = install_a, install_b
        presence(a, b, T)
        presence(b, a, T)
        return a, b
    end

    math.randomseed(512)
    local function drop(slot, online)
        local candidates = {loot_master, stand_in, F.B, F.C}
        if online then candidates[#candidates + 1] = F.A end
        return F.drop(slot, source, candidates)
    end

    local function transfer(old, new, new_data, at)
        assert(Store.on_chain_status(new, F.packet(Bus, "CS", Store.chain_status(old), old.self_name), old.self_name, at))
        new = reload(new, new_data, new.self_name, at, true)
        local handoffs = F.events(new, "handoff")
        receive_handoff(old, assert(handoffs[#handoffs]))
        Store.sync_role(old, {in_raid = true, self_name = old.self_name, self_rank = 1,
            master_looter = new.self_name, master_looter_online = true}, at)
        return new
    end

    local function give_offer(state, winner, at)
        Store.tick(state, at)
        local offer, copy = Store.chain_active_offer(state)
        assert(offer and offer.main == winner, "Expected an offer to " .. winner)
        reply(state, offer, copy, "keep", at + 1)
        F.deliver(Store, state, copy, winner, at + 2)
        return copy, offer
    end

    local function save_pair(a, b)
        save(a, directory .. "/" .. scenario .. "-a.lua")
        save(b, directory .. "/" .. scenario .. "-b.lua")
    end

    if scenario == "initial" then
        local b = load(stand_in, data_b, "Synthetic Leader", T, nil, true)
        b.db.install_id = install_b
        b = reload(b, data_b, stand_in, T + 1, true)
        local initial = assert(F.events(b, "handoff")[1])
        assert(initial.from == "Synthetic Leader" and initial.rseq == 1 and not initial.from_install_id and
            not initial.last_rseq and not initial.chain_status and not initial.held_copy)
        Store.on_loot_opened(b, boss, {drop(1, true)}, T + 2)
        give_offer(b, F.A, T + 2)
        end_raid(b, T + 5)
        save(b, directory .. "/initial-b.lua")
        return
    end

    if scenario == "planned-end" then
        local a = start(true)
        Store.record_roster_now(a, a.raid_members, T)
        local at = data_a.raid.ends_at + 300
        Store.tick(a, at - 5)
        assert(not a.chain_walk.ended, "The planned end closed the walk")
        local ordinary = {slot = 2, slot_key = source .. ":2", source_guid = source,
            item_id = 1234, name = "Synthetic ring", quality = 4}
        assert(Store.on_loot_opened(a, boss, {drop(1, true), ordinary}, at).open_msg)
        assert(Store.set_proxy_claim(a, ordinary.slot_key, F.B, "main", at + 1))
        local close = assert(Store.close_claim_window(a, "manual", at + 2))
        assert(close.awards_to_send[1].winner == F.B and close.awards_to_send[1].rseq)
        assert(Store.on_item_given(a, {item_id = ordinary.item_id, name = ordinary.name, to = F.B,
            slot_key = ordinary.slot_key, how = "master_loot"}, at + 3).event.rseq)
        give_offer(a, F.A, at + 4)
        end_raid(a, at + 7)
        save(a, directory .. "/planned-end-a.lua")
        return
    end

    if scenario == "returning" then
        local a, b = start(true)
        Store.on_loot_opened(a, boss, {
            F.drop(1, source, {F.A}), F.drop(2, source, {F.B}), F.drop(3, source, {F.C}),
        }, T)
        give_offer(a, F.A, T)
        local first_term = a.chain_walk.rseq
        b = transfer(a, b, data_b, T + 3)
        Store.on_loot_opened(b, boss, {drop(6, true), drop(7, true)}, T + 4)
        give_offer(b, F.B, T + 4)
        a = transfer(b, a, data_a, T + 7)
        local terms = F.events(a, "handoff")
        assert(#terms == 2 and terms[2].rseq == first_term + 1 and terms[2].from_install_id == install_b)
        Store.on_loot_opened(a, boss, {drop(8, true)}, T + 8)
        give_offer(a, F.C, T + 8)
        assert(#F.events(b, "raid_end") == 0)
        end_raid(a, T + 11)
        save_pair(a, b)
        return
    end

    if scenario == "roster-leave" or scenario == "zero-candidates" then
        local a, b = start(true)
        local second_drop = scenario == "zero-candidates" and F.drop(2, source, {"Other Tank"}) or drop(2, true)
        Store.on_loot_opened(a, boss, {drop(1, true), second_drop}, T)
        give_offer(a, F.A, T)
        b = transfer(a, b, data_b, T + 3)
        table.remove(b.raid_members, 2)
        Store.on_loot_opened(b, boss, {F.drop(7, source, {F.C})}, T + 4)
        Store.tick(b, T + 4)
        local seen = assert(F.events(b, "loot_seen")[1])
        local started = assert(F.events(b, "chain_start")[1])
        assert(started.roster_ref == a.chain_walk.copies[2].roster_ref)
        if scenario == "zero-candidates" then
            assert(#seen.items[1].candidates > 0 and not Store.chain_active_offer(b))
            assert(b.claim_window and b.claim_window.status == "open")
            Store.close_claim_window(b, "manual", T + 5)
            assert(b.chain_walk.copies[2].state == "unclaimed")
        else
            local offer, copy = Store.chain_active_offer(b)
            assert(offer and offer.main == F.B, "The reopen changed the drop roster")
            b.raid_members[#b.raid_members + 1] = {name = F.B, online = true}
            reply(b, offer, copy, "keep", T + 5)
            F.deliver(Store, b, copy, F.B, T + 6)
        end
        end_raid(b, T + 7)
        save_pair(a, b)
        return
    end

    if scenario == "exhausted-reopen" then
        local a, b = start(true)
        Store.on_loot_opened(a, boss, {drop(1, true)}, T)
        Store.tick(a, T)
        local offer, copy = Store.chain_active_offer(a)
        assert(offer and offer.main == F.A)
        reply(a, offer, copy, "pass", T + 1)
        assert(copy.state == "exhausted")
        b = transfer(a, b, data_b, T + 2)
        Store.tick(b, T + 2)
        assert(not b.claim_window, "Wait until the new writer reopens the exhausted copy")
        Store.on_loot_opened(b, boss, {drop(7, true)}, T + 3)
        Store.tick(b, T + 3)
        assert(F.events(b, "loot_seen")[1].items[1].copy_key == copy.copy_key)
        assert(Store.set_proxy_claim(b, copy.copy_key, F.B, "main", T + 4))
        assert(Store.set_proxy_claim(b, copy.copy_key, F.C, "main", T + 5))
        local close = assert(Store.close_claim_window(b, "manual", T + 6))
        local award = assert(close.awards_to_send[1])
        assert(award.winner == expected_winner and award.ledger == "prized" and award.contested)
        F.deliver(Store, b, b.chain_by_key[copy.copy_key], expected_winner, T + 7)
        end_raid(b, T + 8)
        save_pair(a, b)
        return
    end

    if scenario == "pre-loot" then
        local a, b = start(true)
        assert(Store.record_roster_now(a, a.raid_members, T))
        presence(b, a, T)
        b = reload(b, data_b, stand_in, T + 1, true)
        local handoff = assert(F.events(b, "handoff")[1])
        assert(handoff.last_rseq == 0 and not handoff.chain_status and not handoff.held_copy)
        receive_handoff(a, handoff)
        Store.on_loot_opened(b, boss, {drop(2, true), drop(4, true)}, T + 2)
        give_offer(b, F.A, T + 3)
        give_offer(b, F.B, T + 6)
        assert(#F.events(a, "loot_seen") == 0 and #F.events(a, "raid_end") == 0)
        end_raid(b, T + 10)
        save_pair(a, b)
        return
    end

    if scenario == "pass" then
        local a, b = start(true)
        Store.on_loot_opened(a, boss, {drop(2, true), drop(4, true)}, T)
        Store.tick(a, T)
        local passed, first = Store.chain_active_offer(a)
        assert(passed.main == F.A)
        reply(a, passed, first, "pass", T + 1)
        local kept = assert(Store.chain_active_offer(a))
        assert(kept.main == F.B)
        reply(a, kept, first, "keep", T + 2)
        F.deliver(Store, a, first, F.B, T + 3)
        a = reload(a, data_a, loot_master, T + 4, true)
        assert(Store.on_chain_status(b, F.packet(Bus, "CS", Store.chain_status(a), loot_master), loot_master))
        b = reload(b, data_b, stand_in, T + 5, true)
        receive_handoff(a, assert(F.events(b, "handoff")[1]))
        Store.on_loot_opened(b, boss, {drop(7, true)}, T + 6)
        Store.tick(b, T + 6)
        local later, second = Store.chain_active_offer(b)
        assert(later.main == F.A and later.code ~= passed.code and second.copy_key ~= first.copy_key)
        assert(Store.chain_whisper(b, "PASS " .. passed.code, F.A, T + 7):find("That code is not open", 1, true))
        assert(Store.chain_active_offer(b) == later)
        reply(b, later, second, "keep", T + 8)
        F.deliver(Store, b, second, F.A, T + 9)
        end_raid(b, T + 10)
        save_pair(a, b)
        return
    end

    if scenario == "no-status" or scenario == "held-known" or scenario == "held-unknown" then
        local a, b = start(true)
        local known = scenario ~= "held-unknown"
        local wanted = known and F.B or F.A
        Store.on_loot_opened(a, boss, {F.drop(3, source, {wanted}), drop(4, true)}, T)
        Store.tick(a, T)
        local old_offer = assert(a.chain_send_offer)
        assert(old_offer.main == wanted)
        presence(b, a, T)
        if known then assert(Store.on_chain_offer(b, F.packet(Bus, "CO", old_offer, loot_master, 60), loot_master, T)) end
        b = reload(b, data_b, loot_master, T + 1, true)
        local handoff = assert(Store.take_over(b, stand_in, T + 2))
        assert(handoff.held_copy == (known and old_offer.copy_key or nil) and not handoff.chain_status)
        assert(handoff.last_rseq == old_offer.rseq)
        receive_handoff(a, handoff)
        Store.on_loot_opened(b, boss, {drop(7, true), drop(8, true)}, T + 3)
        local _, renewed = give_offer(b, wanted, T + 3)
        assert(renewed.code ~= old_offer.code and renewed.deadline == T + 63)
        give_offer(b, known and F.A or F.B, T + 6)
        end_raid(b, T + 9)
        save_pair(a, b)
        return
    end

    local a, b = start(false)
    Store.on_loot_opened(a, boss, {drop(2), drop(4)}, T)
    Store.tick(a, T)
    a = reload(a, data_a, loot_master, T + 1, false)
    local later_slot, earlier_slot = drop(7), drop(3)
    later_slot.icon, earlier_slot.icon = 71, 31
    Store.on_loot_opened(a, boss, {later_slot, earlier_slot}, T + 1)
    assert(a.chain_walk.copies[1].icon == 31 and a.chain_walk.copies[2].icon == 71)
    assert(#F.events(a, "loot_seen") == 1, "a reordered reopen does not create a copy")
    local offer, first = Store.chain_active_offer(a)
    assert(offer and offer.main == F.A, "offline main is the first winner")
    local at = offer.deadline
    Store.tick(a, at)
    assert(first.state == "awarded" and first.winner == F.A)
    local pickup = F.deliver(Store, a, first, loot_master, at + 1)
    assert(pickup.event and first.custody and not a.chain_walk.holders[1])
    assert(Store.on_chain_status(b, F.packet(Bus, "CS", Store.chain_status(a), loot_master), loot_master))
    local stale = package(path_b)
    local next_turn = b.confirmed_ledgers.prized.next_turn
    stale.next_turns = stale.next_turns or (stale.season and stale.season.next_turns) or {}
    stale.next_turns.prized = next_turn + 1
    b = reload(b, stale, stand_in, at + 2, false)
    local handoff = assert(F.events(b, "handoff")[1])
    assert(handoff.from_install_id == install_a and handoff.last_rseq == pickup.event.rseq)
    receive_handoff(a, handoff)
    a = reload(a, data_a, stand_in, at + 3, false)
    assert(not a.chain_walk.ended and a.active_batch[1].slot_key == first.copy_key)
    assert(b.active_batch[1].slot_key == first.copy_key)
    Store.tick(b, at + 3)
    assert(#F.events(b, "chain_start") == 0, "wait for the reopened corpse")

    Store.on_loot_opened(b, boss, {drop(1)}, at + 4)
    local second = b.chain_walk.copies[2]
    local seen = assert(F.events(b, "loot_seen")[1])
    assert(#b.chain_walk.copies == 2 and second.copy_key == first.copy_key:gsub(":1$", ":2"))
    assert(#seen.items == 1 and seen.items[1].copy_key == second.copy_key)
    local _, _, _, fallback = Store.tick(b, at + 5)
    assert(fallback and #fallback.items == 1 and second.state == "exhausted")
    assert(not Store.chain_fallback_allowed(b, second.copy_key, F.A))
    local started = assert(F.events(b, "chain_start")[1])
    assert(started.loot_seen_ref == install_b .. ":" .. seen.seq and started.roster_ref == a.chain_walk.copies[2].roster_ref)
    assert(Store.set_proxy_claim(b, second.copy_key, F.B, "main", at + 6))
    assert(Store.set_proxy_claim(b, second.copy_key, F.C, "main", at + 7))
    local close = assert(Store.close_claim_window(b, "manual", at + 8))
    local award = assert(close.awards_to_send[1])
    assert(award.winner == expected_winner and award.contested and award.ledger == "prized", "copy 2 uses contested prized fallback")

    -- A new package corrects the advertised next turn before delivery.
    b = reload(b, data_b, stand_in, at + 9, false)
    second = b.chain_walk.copies[2]
    Store.on_loot_opened(b, boss, {drop(6)}, at + 10)
    local given = F.deliver(Store, b, second, expected_winner, at + 11)
    local corrected = assert(given.awards_to_send[1], "delivery corrects the stale turn")
    assert(corrected.revision == 2 and corrected.copy_key == second.copy_key and corrected.winner == award.winner)
    assert(second.state == "delivered" and not b.chain_walk.holders[1].m1)

    a.raid_members[1].online = true
    local trade = assert(Store.on_item_given(a, {item_id = F.ITEM, to = F.A, how = "trade"}, at + 12))
    assert(#F.events(a, "raid_end") == 0)
    assert(trade.event.copy_key == first.copy_key and trade.event.rseq == handoff.last_rseq + 1 and a.chain_walk.holders[1].m1)
    assert(F.deliver(Store, a, first, F.A, at + 13, "trade").duplicate and #F.events(a, "given") == 2)
    end_raid(b, at + 14)
    save_pair(a, b)
end

if arg[1] == "--cached" then
    dofile(arg[3])
    local data = TigerQuartermasterData
    data.schema, data.chains, data.snapshot, data.min_writer_version = 2, nil, nil, nil
    data.prized = {F.ITEM}
    local state = assert(Store.init(nil, data, {now = T, addon_version = "0.14.14"}))
    state.db.addon_version = nil
    state.db.install_id = "install-one-0123456789"
    state.self_name = loot_master
    state.raid_members = {{name = F.B, online = true}, {name = F.C, online = true}, {name = loot_master, online = true}}
    Store.set_role(state, "deciding", loot_master, true)
    local source = "Creature-save-cached"
    local drops = {F.drop(1, source), F.drop(2, source), F.drop(3, source)}
    Store.on_loot_opened(state, "Synthetic boss", drops, T)
    assert(Store.set_proxy_claim(state, drops[1].slot_key, F.B, "main", T + 1))
    assert(Store.set_proxy_claim(state, drops[1].slot_key, F.C, "main", T + 2))
    local close = assert(Store.close_claim_window(state, "manual", T + 3))
    assert(close.awards_to_send[1].contested and close.awards_to_send[1].winner == F.C)
    for i, recipient in ipairs({F.C, "Unlinked Raider", F.B}) do
        local item = drops[i]
        local given = assert(Store.on_item_given(state, {item_id = item.item_id, name = item.name,
            slot_key = item.slot_key, to = recipient, how = i == 3 and "loot_message" or "master_loot"}, T + 3 + i))
        assert(given.event and not given.event.rseq)
    end
    save(state, arg[2])
    return
end

local scenarios = {handoff = true, ["no-status"] = true, pass = true, ["pre-loot"] = true,
    initial = true, ["planned-end"] = true, returning = true, ["roster-leave"] = true, ["zero-candidates"] = true,
    ["exhausted-reopen"] = true, ["held-known"] = true, ["held-unknown"] = true}
if arg[1] and arg[1]:sub(1, 2) == "--" and scenarios[arg[1]:sub(3)] then
    multi_writer(assert(arg[2]), arg[3], arg[4], arg[5], arg[1]:sub(3))
    return
end

local winner = arg[3]
dofile(arg[2])

local state = F.state(Store, loot_master, TigerQuartermasterData)
state.db.install_id = "install-one-0123456789"
state.raid_members = {{name = F.A, online = true}, {name = F.B, online = true}, {name = F.C, online = true},
    {name = loot_master, online = true}}
Store.on_loot_opened(state, "Synthetic boss", {F.drop(1, "Creature-save"), F.drop(2, "Creature-save")}, T)
Store.tick(state, T)

local function reply_first(answer, at)
    local offer, copy = Store.chain_active_offer(state)
    assert(offer.main == F.A)
    reply(state, offer, copy, answer, at)
    return copy
end

local fallback = reply_first("pass", T + 1)
assert(fallback.passes.m1 and fallback.state == "exhausted")
assert(Store.set_proxy_claim(state, fallback.copy_key, F.B, "main", T + 2))
assert(Store.set_proxy_claim(state, fallback.copy_key, F.C, "main", T + 3))
local close = assert(Store.close_claim_window(state, "manual", T + 4))
assert(close.awards_to_send[1].winner == winner and close.awards_to_send[1].contested)
F.deliver(Store, state, fallback, winner, T + 5)
Store.tick(state, T + 6)
local assigned = reply_first("keep", T + 7)
state.raid_members[1].online = false
F.deliver(Store, state, assigned, loot_master, T + 8)
assert(assigned.custody and assigned.state == "awarded" and not state.chain_walk.holders[1].m1)
state.raid_members[1].online = true
F.deliver(Store, state, assigned, F.A, T + 9, "trade")
assert(fallback.state == "delivered" and assigned.state == "delivered")
assert(state.chain_walk.holders[1].m1)
Store.end_raid_reassign_offline(state, T + 10)
Store.tick(state, T + 10)
assert(#F.events(state, "raid_end") == 1)

save(state, arg[1])
