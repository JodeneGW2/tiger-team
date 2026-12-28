local F = {}

F.NOW = 1797354000
F.ITEM = 266151
F.A = "Alder Stone"
F.B = "Birch Vale"
F.C = "Cedar Moss"
F.ML = "Dale Ash"
F.NEXT = "Elm Wood"

function F.package(candidates)
    local data = {
        schema = 3, package_id = "p512-3", snapshot = {id = "snapshot-512", version = 3},
        min_writer_version = "0.14.16", guild = "Synthetic guild",
        raid = {id = 512, starts_at = F.NOW - 600, ends_at = F.NOW + 1800},
        season = {id = 3, ledger_revision = 1}, prized = {F.ITEM},
        characters = {}, ledgers = {}, unreported_raids = {511}, raid_reports = {},
        chains = {{id = 1, name = "Taldramir, the Whispering Wood", version = 1, precursor_id = F.ITEM,
            possession_ids = {F.ITEM, 266152, 266153}, candidates = candidates or {}}},
    }
    if not candidates then
        for i, name in ipairs({F.A, F.B, F.C, F.ML, F.NEXT}) do
            data.chains[1].candidates[i] = {member_id = "m" .. i, main = name, position = i,
                tier = "qualified", interested = i <= 3, eligible = true, holder = false, unresolved = false}
        end
    end
    for i, c in ipairs(data.chains[1].candidates) do
        data.characters[i] = {name = c.main, member_id = c.member_id, class = "DRUID", main = true, qualified = true}
    end
    return data
end

function F.state(Store, player, data, saved, following)
    local state = assert(Store.init(saved, data, {now = F.NOW, addon_version = "0.14.16"}))
    state.self_name = player
    state.raid_members = {{name = F.A, online = true}, {name = F.B, online = true}, {name = F.C, online = true},
        {name = F.ML, online = true}, {name = F.NEXT, online = true}}
    Store.set_role(state, following and "following" or "deciding", following and F.ML or player, true)
    return state
end

function F.drop(slot, source, candidates)
    return {slot = slot, slot_key = (source or "unknown") .. ":" .. slot, source_guid = source,
        item_id = F.ITEM, name = "Twisted Bough of the World Tree", quality = 4, candidates = candidates}
end

function F.accept(Store, state, now, answer)
    local offer, copy = Store.chain_active_offer(state)
    assert(offer, "an offer is open")
    return Store.chain_reply(state, {copy_key = copy.copy_key, offer_no = offer.offer_no, code = offer.code,
        raid_id = 512, snapshot_id = "snapshot-512", answer = answer}, offer.main, "addon", now)
end

function F.deliver(Store, state, copy, recipient, now, how)
    return assert(Store.on_item_given(state, {item_id = F.ITEM, slot_key = copy.copy_key, name = copy.name,
        to = recipient, how = how or "master_loot"}, now))
end

function F.events(state, kind)
    local out = {}
    for _, event in ipairs(state.db.outbox) do
        if event.kind == kind then out[#out + 1] = event end
    end
    return out
end

function F.packet(Bus, tag, msg, sender, ls)
    if ls then
        local payload = {ls = ls}
        for key, value in pairs(msg) do payload[key] = value end
        msg = payload
    end
    local rx, result = Bus.new_receiver()
    for _, chunk in ipairs(Bus.encode_chain(tag, msg, "test")) do
        assert(#chunk <= Bus.MAX_CHUNK_BYTES)
        result = Bus.receive(rx, sender, chunk)
    end
    return assert(result, tag .. " round trip")
end

function F.takeover(Store, Bus, old, now, send_state)
    local next = F.state(Store, F.NEXT, old.data, nil, true)
    Store.on_remote_presence(next, {addon_version = old.addon_version, has_data = true}, F.ML, now)
    if send_state then
        assert(Store.on_chain_status(next, F.packet(Bus, "CS", Store.chain_status(old), F.ML), F.ML))
    end
    assert(Store.take_over(next, F.NEXT, now))
    return next
end

function F.two_copies(Store, Bus, seed, server_time, count, disconnect)
    local t = server_time or F.NOW
    local state = F.state(Store, F.ML, F.package())
    if disconnect then state.raid_members[2].online = false end
    local slots = {}
    for i = 1, count do slots[i] = F.drop(i, "Creature-0-1") end
    Store.on_loot_opened(state, "Synthetic boss", slots, t)
    Store.tick(state, t)
    local offer, first = Store.chain_active_offer(state)
    assert(offer.main == F.A)
    local old_code = offer.code
    assert(F.accept(Store, state, t + 1, "pass"))
    Store.tick(state, t + 1)
    assert(Store.chain_active_offer(state).main == F.B)
    assert(F.accept(Store, state, t + 2, "keep"))
    Store.tick(state, t + 2)
    if disconnect then
        assert(not F.events(state, "chain_fail")[1])
        state.raid_members[2].online = true
    end
    F.deliver(Store, state, first, F.B, t + 3)
    state = F.state(Store, F.ML, state.data, state.db)
    state = F.takeover(Store, Bus, state, t + 4, true)
    slots = {}
    for i = count, 2, -1 do slots[#slots + 1] = F.drop(i + seed % 4, "Creature-0-1") end
    assert(Store.on_loot_opened(state, "Synthetic boss", slots, t + 5).new_count == 0)
    Store.tick(state, t + 5)
    local later, second = Store.chain_active_offer(state)
    assert(later.main == F.A and later.code ~= old_code)
    assert(second.copy_key == "512:Creature-0-1:266151:2")
    assert(Store.chain_whisper(state, "PASS " .. old_code, F.A, t + 6):find("That code is not open", 1, true))
    assert(Store.chain_active_offer(state) == later)
    assert(#state.chain_walk.copies == count, "copy count stays fixed")
    return state
end

return F
