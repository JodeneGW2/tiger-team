local F = dofile("addon/test/legendary-fixture.lua")
local Store = dofile("addon/TigerQuartermaster/Store.lua")
local Rule = dofile("addon/TigerQuartermaster/Rule.lua")
local Bus = dofile("addon/TigerQuartermaster/SyncBus.lua")
local T = F.NOW

local count = 0

local function test(name, fn)
    if arg[1] and not name:find(arg[1], 1, true) then return end
    local ok, err = pcall(fn)
    assert(ok, name .. ": " .. tostring(err))
    count = count + 1
    print("PASS " .. name)
end

local function role_for(player, master)
    return {in_raid = true, self_name = player, self_rank = 1, master_looter = master, master_looter_online = true}
end

local function on_corpse(items, data)
    local state = F.state(Store, F.ML, data or F.package())
    Store.on_loot_opened(state, "Synthetic boss", items or {F.drop(1, "Creature-test")}, T)
    Store.tick(state, T)
    return state
end

test("CO, CR, CS and presence round trip", function()
    local state = on_corpse()
    local offer = state.chain_send_offer
    offer.unreported_raids = {511, 510}
    local msg = F.packet(Bus, "CO", offer, F.ML)
    assert(msg.code == offer.code and msg.renewed == nil and msg.unreported_raids[2] == 510)
    offer.answer = "pass"
    msg = F.packet(Bus, "CR", offer, F.A)
    assert(msg.answer == "pass" and msg.copy_key == offer.copy_key)
    msg = F.packet(Bus, "CS", Store.chain_status(state), F.ML)
    assert(msg.last_rseq == offer.rseq and msg.active_copy == offer.copy_key and msg.offers[1].code == offer.code)
    msg = Bus.receive(Bus.new_receiver(), F.A, Bus.encode_presence({addon_version = "0.14.16", possession = {1}}, "p")[1])
    assert(msg.possession[1] == "1")
end)

test("PASS requires ASCII, the offered main, the open code, and time before the deadline", function()
    local state = on_corpse()
    local offer = Store.chain_active_offer(state)
    assert(Store.chain_whisper(state, "PASS", F.A, T + 1):find("That code is not open", 1, true))
    assert(Store.chain_whisper(state, "PASS ABBB", F.A, T + 1):find("That code is not open", 1, true))
    assert(Store.chain_whisper(state, "PASS " .. offer.code, F.B, T + 1) == "No offer is open for you.")
    assert(Store.chain_whisper(state, "PASS " .. offer.code, F.A, T + 60) == "No offer is open for you.")
    assert(Store.chain_whisper(state, "  pAsS\t " .. offer.code:lower() .. "  ", F.A, T + 2) ==
        "You passed this copy. Nobody can undo this.")
    assert(#F.events(state, "chain_reply") == 1)
end)

test("The PASS parser matches the shared TypeScript cases", function()
    for row in io.lines("addon/test/legendary-pass-cases.txt") do
        local expected, raw = row:match("^([^|]+)|(.+)$")
        local input = raw:gsub("\\t", "\t"):gsub("\\n", "\n"):gsub("\\s", " ")
        if expected == "-" then expected = nil end
        assert(Rule.chain_pass_code(input) == expected, raw)
    end
end)

test("one offer at a time, unique codes, and a pass is for one copy", function()
    local state = F.two_copies(Store, Bus, 21, T, 2)
    local status = Store.chain_status(state)
    assert(#status.codes == 3 and #status.passes == 1)
    assert(status.passes[1].copy_key ~= status.active_copy)
    local active = 0
    for _, copy in ipairs(status.copies) do if copy.state == "open" then active = active + 1 end end
    assert(active == 1)
end)

test("three copies keep their keys when the corpse opens with reordered slots", function()
    F.two_copies(Store, Bus, 9, T, 3)
end)

test("a reload keeps the ordinary claim deadline ahead of the Legendary offer", function()
    local state = F.state(Store, F.ML, F.package())
    Store.on_loot_opened(state, "Synthetic boss", {
        F.drop(1, "Creature-mixed"),
        {slot = 2, slot_key = "Creature-mixed:2", item_id = 1234, name = "Synthetic ring", quality = 4},
    }, T)
    assert(state.claim_window and state.claim_window.status == "open")
    state = F.state(Store, F.ML, state.data, state.db)
    Store.tick(state, T + 5)
    assert(not Store.chain_active_offer(state))
    Store.tick(state, T + Store.CLAIM_WINDOW_SECONDS)
    assert(Store.chain_active_offer(state).main == F.A)
end)

test("a reopened corpse keeps its pass before the next offer", function()
    local state = on_corpse()
    local _, copy = Store.chain_active_offer(state)
    assert(F.accept(Store, state, T + 1, "pass"))
    Store.on_loot_opened(state, "Synthetic boss", {F.drop(9, "Creature-test")}, T + 2)
    Store.tick(state, T + 2)
    local next_offer, same_copy = Store.chain_active_offer(state)
    assert(same_copy == copy and next_offer.main == F.B and same_copy.passes.m1)
    assert(#state.chain_walk.copies == 1)
end)

test("schema 2 SavedVariables restore acknowledged offers and preserve rseq", function()
    local state = on_corpse()
    local offer = Store.chain_active_offer(state)
    local data = state.data
    data.acked = {[state.db.install_id] = state.db.next_seq - 1}
    local rseq = state.chain_walk.rseq
    state = F.state(Store, F.ML, data, state.db)
    assert(state.db.schema == 2 and state.data.schema == 3)
    assert(Store.chain_active_offer(state).code == offer.code)
    assert(F.accept(Store, state, T + 4, "keep"))
    assert(F.events(state, "chain_reply")[1].rseq == rseq + 1)
end)

test("old presence cannot give or take the writer role", function()
    local old = on_corpse()
    local state = F.state(Store, F.NEXT, old.data, nil, true)
    Store.on_remote_presence(state, {addon_version = "0.14.15", has_data = true}, F.ML, T)
    assert(not Store.take_over(state, F.NEXT, T))
    local info = role_for(F.NEXT, F.NEXT)
    assert(not Store.sync_role(state, info, T) and state.role == "following")
    Store.on_remote_presence(old, {addon_version = "0.14.15", has_data = true}, F.NEXT, T)
    assert(not Store.on_remote_handoff(old, {from = F.ML, to = F.NEXT, at = T}, F.NEXT))
end)

test("offline is present, a nonempty candidate list can skip, and an empty list skips nobody", function()
    local state = F.state(Store, F.ML, F.package())
    state.raid_members[1].online = false
    Store.on_loot_opened(state, "Synthetic boss", {F.drop(1, "Creature-offline", {F.B})}, T)
    Store.tick(state, T)
    assert(Store.chain_active_offer(state).main == F.A)
    state = on_corpse({F.drop(1, "Creature-online", {F.B})})
    assert(Store.chain_active_offer(state).main == F.B)
    state = on_corpse({F.drop(1, "Creature-empty", {})})
    assert(Store.chain_active_offer(state).main == F.A)
end)

test("possession excludes only the sender and the same rule blocks fallback and Give", function()
    local state = F.state(Store, F.ML, F.package())
    Store.on_remote_presence(state, {addon_version = "0.14.16", possession = {"1"}}, F.A, T - 1)
    Store.on_loot_opened(state, "Synthetic boss", {F.drop(1, "Creature-has"), F.drop(2, "Creature-has")}, T)
    Store.tick(state, T)
    local offer, first = Store.chain_active_offer(state)
    assert(offer.main == F.B and first.loot_open.m1.possession and not first.loot_open.m2.possession)
    assert(not Store.chain_give_allowed(state, state.night_by_slot[first.copy_key]))
    assert(F.accept(Store, state, T + 1, "keep"))
    Store.tick(state, T + 1)
    assert(Store.chain_give_allowed(state, state.night_by_slot[first.copy_key]))
    Store.tick(state, T + 2)
    assert(Store.chain_active_offer(state).main == F.C)
    assert(F.accept(Store, state, T + 3, "pass"))
    local _, _, _, fallback = Store.tick(state, T + 3)
    assert(fallback and #fallback.items == 1 and fallback.items[1].prized)
    local second = state.chain_walk.copies[2]
    assert(not Store.chain_fallback_allowed(state, second.copy_key, F.A))
    assert(not Store.chain_fallback_allowed(state, second.copy_key, F.B), "undelivered winner excluded")
    assert(not Store.chain_fallback_allowed(state, second.copy_key, F.C))
    assert(Store.chain_fallback_allowed(state, second.copy_key, F.ML))
    assert(Store.set_lm_claim(state, second.copy_key, "main", "", T + 4))
    local close = assert(Store.close_claim_window(state, "manual", T + 5))
    assert(close.awards_to_send[1].ledger == "prized" and close.awards_to_send[1].copy_key == second.copy_key)
end)

test("custody is not a receipt, and a trade or Give to the winner is final", function()
    local state = on_corpse()
    local _, copy = Store.chain_active_offer(state)
    assert(F.accept(Store, state, T + 1, "keep"))
    Store.tick(state, T + 1)
    local custody = F.deliver(Store, state, copy, F.ML, T + 2)
    assert(custody.event.copy_key == copy.copy_key and copy.custody and copy.state == "awarded")
    assert(not state.chain_walk.holders[1])
    local status = F.packet(Bus, "CS", Store.chain_status(state), F.ML)
    assert(status.copies[1].custody and status.copies[1].state == "awarded")
    F.deliver(Store, state, copy, F.A, T + 3, "trade")
    assert(copy.state == "delivered" and state.chain_walk.holders[1].m1)
    local data = F.package()
    for i, c in ipairs(data.chains[1].candidates) do c.interested = i == 4 end
    state = on_corpse(nil, data)
    local _, own = Store.chain_active_offer(state)
    assert(F.accept(Store, state, T + 1, "keep"))
    Store.tick(state, T + 1)
    F.deliver(Store, state, own, F.ML, T + 2)
    assert(own.state == "delivered" and not own.custody)
end)

test("stale handoff renews an expired inherited code and the member resends the pass", function()
    local old = on_corpse()
    local status = F.packet(Bus, "CS", Store.chain_status(old), F.ML)
    local member = F.state(Store, F.A, nil, nil, true)
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", old.chain_send_offer, F.ML, 60), F.ML, T))
    local pass = assert(Store.chain_member_reply(member, "pass", T + 1))
    assert(Store.chain_reply(old, pass, F.A, "addon", T + 1))
    assert(Store.on_chain_status(member, F.packet(Bus, "CS", Store.chain_status(old), F.ML), F.ML, T + 1))
    local next = F.state(Store, F.NEXT, old.data, nil, true)
    Store.on_remote_presence(next, {addon_version = "0.14.16"}, F.ML, T)
    assert(not Store.on_chain_status(next, status, F.B), "only the current writer supplies status")
    assert(Store.on_chain_status(next, status, F.ML))
    local handoff = assert(Store.take_over(next, F.NEXT, T + 100))
    assert(handoff.from_install_id == old.db.install_id and handoff.last_rseq == status.last_rseq)
    Store.tick(next, T + 100)
    local renewed = assert(next.chain_send_offer)
    assert(renewed.code == pass.code and renewed.deadline == T + 160 and renewed.renewed)
    assert(#F.events(next, "chain_timeout") == 0)
    member = F.state(Store, F.A, nil, member.db, true)
    Store.set_role(member, "following", F.NEXT, true)
    local accepted, resend = Store.on_chain_offer(member, F.packet(Bus, "CO", renewed, F.NEXT, 60), F.NEXT, T + 100)
    assert(accepted and resend)
    local resent = assert(Store.chain_member_reply(member, "pass", T + 101))
    assert(Store.chain_reply(next, resent, F.A, "addon", T + 101))
    Store.tick(next, T + 101)
    assert(Store.chain_active_offer(next).main == F.B)
end)

test("handoff without status renews the named offer and walks later copies", function()
    local old = on_corpse({F.drop(1, "Creature-test"), F.drop(2, "Creature-test")})
    local next = F.state(Store, F.NEXT, old.data, nil, true)
    Store.on_remote_presence(next, {addon_version = "0.14.16"}, F.ML, T)
    assert(Store.on_chain_offer(next, F.packet(Bus, "CO", old.chain_send_offer, F.ML, 60), F.ML, T))
    local handoff = assert(Store.take_over(next, F.NEXT, T + 5))
    assert(handoff.held_copy == old.chain_send_offer.copy_key)
    Store.on_loot_opened(next, "Synthetic boss", {F.drop(1, "Creature-test", {F.B}), F.drop(2, "Creature-test")}, T + 6)
    Store.tick(next, T + 6)
    local offer = assert(Store.chain_active_offer(next), "the lost offer stayed on hold")
    assert(offer.main == F.A and offer.code ~= old.chain_send_offer.code and offer.deadline == T + 66)
    assert(not Store.chain_reply(next, {copy_key = offer.copy_key, offer_no = offer.offer_no,
        code = old.chain_send_offer.code, answer = "pass"}, F.A, "whisper", T + 7))
    assert(F.accept(Store, next, T + 7, "keep"))
    Store.tick(next, T + 7)
    Store.tick(next, T + 8)
    assert(Store.chain_active_offer(next).main == F.B and next.chain_walk.copies[2].state == "open")
end)

test("former writer records one sequenced custody trade after handoff and reload", function()
    for _, reload in ipairs({false, true}) do
        local old = on_corpse()
        local _, copy = Store.chain_active_offer(old)
        assert(F.accept(Store, old, T + 1, "keep"))
        Store.tick(old, T + 1)
        F.deliver(Store, old, copy, F.ML, T + 2)
        Store.on_remote_presence(old, {addon_version = "0.14.16"}, F.NEXT, T + 2)
        if reload then
            -- The game can change Master Looter while this writer loads.
            old = Store.init(old.db, old.data, {now = T + 3})
        end
        Store.sync_role(old, role_for(F.ML, F.NEXT), T + 3)
        assert(old.role == "following")
        assert(not old.chain_walk.ended and #F.events(old, "raid_end") == 0)
        local last = old.chain_walk.rseq
        local delivery = F.deliver(Store, old, copy, F.A, T + 4, "trade")
        assert(delivery.event and delivery.event.rseq == last + 1, "custody trade needs the former writer's rseq")
        assert(F.deliver(Store, old, copy, F.A, T + 5, "trade").duplicate)
        assert(#F.events(old, "given") == 2)
    end
end)

test("new writer records its own loot evidence for an inherited seen copy", function()
    local old = on_corpse({F.drop(1, "Creature-evidence"), F.drop(2, "Creature-evidence")})
    local _, first = Store.chain_active_offer(old)
    assert(F.accept(Store, old, T + 1, "keep"))
    Store.tick(old, T + 1)
    F.deliver(Store, old, first, F.ML, T + 2)
    local next = F.takeover(Store, Bus, old, T + 3, true)
    Store.on_loot_opened(next, "Synthetic boss", {F.drop(8, "Creature-evidence")}, T + 4)
    Store.on_loot_opened(next, "Synthetic boss", {F.drop(9, "Creature-evidence")}, T + 5)
    Store.tick(next, T + 5)
    local seen = F.events(next, "loot_seen")
    assert(#seen == 1 and #seen[1].items == 1, "new writer needs one loot_seen for the reopened copy")
    local key = "512:Creature-evidence:266151:2"
    assert(seen[1].items[1].copy_key == key and #next.chain_walk.copies == 2)
    local start = assert(F.events(next, "chain_start")[1])
    assert(start.copy_key == key and start.loot_seen_ref == next.db.install_id .. ":" .. seen[1].seq)
    assert(start.roster_ref == old.chain_walk.copies[2].roster_ref)
end)

test("new Master Looter can start loot after a pre-loot handoff with no peer version", function()
    local data = F.package()
    data.raid.starts_at = T + 60
    local next = F.state(Store, F.NEXT, data, nil, true)
    assert(Store.sync_role(next, role_for(F.NEXT, F.NEXT), T), "unknown prior version must allow a supported new writer")
    assert(not next.chain_walk.held_renewal, "no prior chain event needs a renewal")
    Store.on_loot_opened(next, "Synthetic boss", {F.drop(1, "Creature-first")}, T + 70)
    Store.tick(next, T + 70)
    assert(Store.chain_active_offer(next).main == F.A)
end)

test("supported prior writer can hand off before loot without a status message", function()
    local data = F.package()
    data.raid.starts_at = T + 60
    local old = F.state(Store, F.ML, data)
    local next = F.takeover(Store, Bus, old, T, false)
    Store.on_loot_opened(next, "Synthetic boss", {F.drop(1, "Creature-first")}, T + 70)
    Store.tick(next, T + 70)
    assert(Store.chain_active_offer(next), "a handoff before loot must not hold the first copy")
end)

test("presence alone starts a new offer at the top of the new eligible list", function()
    local old = on_corpse()
    local next = F.state(Store, F.NEXT, old.data, nil, true)
    Store.on_remote_presence(next, {addon_version = "0.14.16", install_id = old.db.install_id,
        chain_rseq = old.chain_walk.rseq}, F.ML, T)
    local handoff = assert(Store.take_over(next, F.NEXT, T + 1))
    assert(handoff.last_rseq == old.chain_walk.rseq and not handoff.chain_status)
    Store.on_loot_opened(next, "Synthetic boss", {F.drop(2, "Creature-test")}, T + 2)
    Store.tick(next, T + 2)
    local offer = assert(Store.chain_active_offer(next), "the unknown offer stayed on hold")
    assert(offer.main == F.A and offer.deadline == T + 62)
end)

test("saved peer possession still excludes the holder after reload", function()
    local old = F.state(Store, F.ML, F.package())
    Store.on_remote_presence(old, {addon_version = "0.14.16", possession = {"1"}}, F.A, T)
    old = F.state(Store, F.ML, old.data, old.db)
    Store.on_loot_opened(old, "Synthetic boss", {F.drop(1, "Creature-bag")}, T + 1)
    Store.tick(old, T + 1)
    assert(Store.chain_active_offer(old).main == F.B, "a holder with a Bough in bags must not get an offer after reload")
end)

test("a Master Looter change during reload uses the saved prior writer and status", function()
    local old = on_corpse()
    local next = F.state(Store, F.NEXT, old.data, nil, true)
    Store.on_remote_presence(next, {addon_version = "0.14.16", install_id = old.db.install_id}, F.ML, T)
    assert(Store.on_chain_status(next, F.packet(Bus, "CS", Store.chain_status(old), F.ML), F.ML))
    next = Store.init(next.db, next.data, {now = T + 1})
    local handoff = assert(Store.sync_role(next, role_for(F.NEXT, F.NEXT), T + 1), "reload must hand off from the saved writer")
    assert(handoff.from_install_id == old.db.install_id and handoff.chain_status)
    Store.tick(next, T + 1)
    local renewed = assert(next.chain_send_offer)
    assert(renewed.renewed and renewed.code == old.chain_send_offer.code)
end)

test("inherited fallback keeps the original list of lootable mains", function()
    local old = on_corpse({F.drop(1, "Creature-lootable", {F.C})})
    assert(Store.chain_active_offer(old).main == F.C)
    assert(F.accept(Store, old, T + 1, "pass"))
    Store.tick(old, T + 1)
    local next = F.takeover(Store, Bus, old, T + 2, true)
    Store.on_loot_opened(next, "Synthetic boss", {F.drop(2, "Creature-lootable", {F.B})}, T + 2)
    Store.tick(next, T + 2)
    local copy = next.chain_walk.copies[1]
    local lootable = next.slot_candidates[copy.copy_key]
    assert(lootable and #lootable == 1 and lootable[1] == F.C, "fallback must use the inherited lootable mains")
    assert(Store.set_proxy_claim(next, copy.copy_key, F.B, "main", T + 3))
    local close = assert(Store.close_claim_window(next, "manual", T + 4))
    assert(not close.awards_to_send[1].winner, "fallback cannot award the copy to the unlootable claimant")
end)

test("status rejects open or kept copies without the current offer and incomplete failures", function()
    local old = on_corpse()
    local next = F.state(Store, F.NEXT, old.data, nil, true)
    for _, phase in ipairs({"open", "kept"}) do
        local msg = F.packet(Bus, "CS", Store.chain_status(old), F.ML)
        msg.copies[1].state = phase
        msg.offers = {}
        assert(not Store.on_chain_status(next, msg, F.ML), phase .. " needs a matching offer")
    end
    local msg = F.packet(Bus, "CS", Store.chain_status(old), F.ML)
    msg.failures = {{copy_key = msg.copies[1].copy_key, member_id = "m3"}}
    assert(not Store.on_chain_status(next, msg, F.ML), "failure needs kind, roster reference, and time")
end)

test("an inherited offer missing from saved state holds without a Lua error", function()
    local old = on_corpse()
    local next = F.takeover(Store, Bus, old, T + 1, true)
    local copy = next.chain_walk.copies[1]
    copy.offers = {}
    Store.tick(next, T + 1)
    assert(copy.state == "held" and not next.chain_walk.active_copy)
end)

test("undelivered custody stays in the Loot window after acknowledgement and handoff", function()
    local old = on_corpse()
    local _, copy = Store.chain_active_offer(old)
    assert(F.accept(Store, old, T + 1, "keep"))
    Store.tick(old, T + 1)
    F.deliver(Store, old, copy, F.ML, T + 2)
    old.data.acked = {[old.db.install_id] = old.db.next_seq - 1}
    old = F.state(Store, F.ML, old.data, old.db)
    assert(old.active_batch[1] and old.active_batch[1].slot_key == copy.copy_key, "reload must restore the custody row")
    local next = F.takeover(Store, Bus, old, T + 3, true)
    assert(next.active_batch[1] and next.active_batch[1].slot_key == copy.copy_key, "handoff must restore the custody row")
    assert(not Store.chain_give_allowed(next, next.active_batch[1]))
end)

test("large status accepts the first chunk last and rejects a different tag", function()
    local old = on_corpse()
    local status = Store.chain_status(old)
    for n = 1, 300 do
        status.loot_open[n] = {copy_key = status.copies[1].copy_key, member_id = "member-" .. n,
            main = "Synthetic Member " .. n, group_state = "online", lootable = true, possession = false}
    end
    local chunks = Bus.encode_chain("CS", status, "unordered")
    assert(#chunks > 64 and #chunks <= 512)
    local receiver = Bus.new_receiver()
    for idx = #chunks, 2, -1 do assert(not Bus.receive(receiver, F.ML, chunks[idx])) end
    local msg = assert(Bus.receive(receiver, F.ML, chunks[1]), "status needs to assemble when chunk 1 arrives last")
    assert(#msg.loot_open == 300)
    receiver = Bus.new_receiver()
    for idx = #chunks, 2, -1 do assert(not Bus.receive(receiver, F.ML, chunks[idx])) end
    assert(not Bus.receive(receiver, F.ML, chunks[1]:gsub("|CS|", "|CO|", 1)))
end)

test("lost GUID and a duplicate slot hold without opening a claim", function()
    local state = on_corpse({F.drop(1), F.drop(2, "Creature-test"), F.drop(2, "Creature-test")})
    assert(#state.chain_walk.copies == 0 and not state.claim_window and not Store.chain_active_offer(state))
    assert(#F.events(state, "loot_seen")[1].items == 3 and state.chain_notice_text)
end)

test("disconnect keeps the award until planned end and a later absent roster starts a new attempt", function()
    local state = on_corpse()
    local _, copy = Store.chain_active_offer(state)
    assert(F.accept(Store, state, T + 1, "keep"))
    Store.tick(state, T + 1)
    state.raid_members[1].online = false
    Store.tick(state, T + 2)
    assert(copy.state == "awarded" and not F.events(state, "chain_fail")[1])
    local end_time = state.data.raid.ends_at
    Store.tick(state, end_time)
    local fail = assert(F.events(state, "chain_fail")[1])
    assert(fail.member_id == "m1" and fail.evidence.kind == "offline_at_end" and fail.evidence.at == end_time)
    local offer = assert(Store.chain_active_offer(state))
    assert(offer.main == F.B and offer.attempt == 2 and offer.copy_key == copy.copy_key)
    assert(not F.events(state, "raid_end")[1], "the writer finishes the replacement offer before it closes the report")

    state = on_corpse()
    assert(F.accept(Store, state, T + 1, "keep"))
    Store.tick(state, T + 1)
    table.remove(state.raid_members, 1)
    Store.tick(state, T + 2)
    fail = assert(F.events(state, "chain_fail")[1])
    assert(fail.evidence.kind == "left_group" and fail.evidence.roster_ref:match(":%d+$"))
    assert(Store.chain_active_offer(state).main == F.B)
end)

test("End Raid reassigns the ordinary award and leaves the chain copy to the walk", function()
    local slot = "Creature-mixed:2"
    local state = on_corpse({
        F.drop(1, "Creature-mixed"),
        {slot = 2, slot_key = slot, item_id = 1234, name = "Synthetic ring", quality = 4},
    })
    assert(Store.set_proxy_claim(state, slot, F.A, "main", T + 1))
    assert(Store.set_proxy_claim(state, slot, F.B, "offspec", T + 2))
    assert(Store.close_claim_window(state, "manual", T + 3))
    Store.tick(state, T + 3)
    local _, copy = Store.chain_active_offer(state)
    assert(F.accept(Store, state, T + 4, "keep"))
    Store.tick(state, T + 4)
    assert(copy.winner == F.A and state.night_by_slot[slot].winner == F.A)
    state.raid_members[1].online = false

    local _, count = Store.end_raid_reassign_offline(state, T + 5)
    assert(count == 1 and state.night_by_slot[slot].winner == F.B, "End Raid did not reassign only the ordinary award")
    local chain_award = state.night_by_slot[copy.copy_key]
    assert(chain_award.winner == F.A and #chain_award.offline_ended == 0, "End Raid used ordinary rules on the chain copy")
    local awards, reason = Store.reassign_offline_winner(state, copy.copy_key, T + 5)
    assert(not awards and reason == "chain_excluded", "Direct ordinary reassignment accepted the chain copy")
end)

test("zero-copy raid report has final rseq and excludes outside events", function()
    local state = F.state(Store, F.ML, F.package())
    Store.push_event(state, "guild_roster", {entries = {}}, T)
    Store.end_raid_reassign_offline(state, T + 1)
    Store.tick(state, T + 1)
    Store.tick(state, T + 2)
    local rows = F.events(state, "raid_end")
    assert(#rows == 1 and #rows[1].copies == 0 and rows[1].final_rseq == rows[1].rseq)
    assert(rows[1].rseq == 3 and state.db.outbox[1].rseq == nil)
end)

test("a cached schema 2 package assigns no Legendary", function()
    local data = F.package()
    data.schema, data.chains = 2, nil
    data.assignments = {{item_id = 19019, member = F.A}}
    local state = F.state(Store, F.ML, data)
    local item = {slot = 1, slot_key = "Creature-0-1:1", item_id = 19019, name = "Synthetic Legendary", quality = 5}
    assert(Store.on_loot_opened(state, "Synthetic boss", {item}, T).open_msg.items[1].prized)
    assert(#F.events(state, "award") == 0)
end)

test("loot after the planned raid end keeps its raid sequence", function()
    local state = F.state(Store, F.ML, F.package())
    Store.on_loot_opened(state, "First boss", {
        {slot = 1, slot_key = "first:1", item_id = 1234, name = "Synthetic ring", quality = 4},
    }, T)
    local at = state.data.raid.ends_at + 300
    Store.tick(state, at - 5)
    assert(not state.chain_walk.ended, "the planned end closed the walk")
    Store.on_loot_opened(state, "Later boss", {
        F.drop(1, "Creature-late"),
        {slot = 2, slot_key = "later:2", item_id = 1235, name = "Synthetic charm", quality = 4},
    }, at)
    local seen = F.events(state, "loot_seen")
    assert(#seen == 3 and seen[2].rseq and seen[3].rseq, "both kinds of loot need a raid sequence")
    Store.tick(state, at + Store.CLAIM_WINDOW_SECONDS)
    assert(Store.chain_active_offer(state).main == F.A)
end)

test("a returning writer starts a second term with its next raid sequence", function()
    local a = on_corpse()
    local _, first = Store.chain_active_offer(a)
    assert(F.accept(Store, a, T + 1, "keep"))
    Store.tick(a, T + 1)
    F.deliver(Store, a, first, F.A, T + 2)
    local rseq = a.chain_walk.rseq
    local b = F.takeover(Store, Bus, a, T + 3, true)
    Store.on_remote_presence(a, {addon_version = "0.14.16", install_id = b.db.install_id}, F.NEXT, T + 3)
    assert(Store.on_remote_handoff(a, {from = F.ML, to = F.NEXT, at = T + 3}, F.NEXT))
    Store.sync_role(a, role_for(F.ML, F.NEXT), T + 3)
    assert(not a.chain_walk.ended and #F.events(a, "raid_end") == 0, "role loss closed the walk")
    assert(Store.on_chain_status(a, F.packet(Bus, "CS", Store.chain_status(b), F.NEXT), F.NEXT))
    local returning = assert(Store.sync_role(a, role_for(F.ML, F.ML), T + 4))
    assert(returning.rseq == rseq + 1 and returning.from_install_id == b.db.install_id)
    Store.on_loot_opened(a, "Later boss", {F.drop(1, "Creature-return")}, T + 5)
    Store.tick(a, T + 5)
    assert(Store.chain_active_offer(a).main == F.B)
    Store.sync_role(a, {in_raid = false}, T + 6)
    assert(#F.events(a, "raid_end") == 1)
end)

test("a reopened copy keeps the first roster when a member leaves", function()
    local a = on_corpse({F.drop(1, "Creature-reopen"), F.drop(2, "Creature-reopen")})
    local _, first = Store.chain_active_offer(a)
    assert(F.accept(Store, a, T + 1, "keep"))
    Store.tick(a, T + 1)
    F.deliver(Store, a, first, F.A, T + 2)
    local b = F.takeover(Store, Bus, a, T + 3, true)
    table.remove(b.raid_members, 2)
    Store.on_loot_opened(b, "Synthetic boss", {F.drop(7, "Creature-reopen", {F.C})}, T + 4)
    Store.tick(b, T + 4)
    assert(Store.chain_active_offer(b).main == F.B)
    local start = F.events(b, "chain_start")[1]
    assert(start.roster_ref == a.chain_walk.copies[2].roster_ref, "reopen replaced the drop roster")
    assert(start.loot_seen_ref == b.db.install_id .. ":" .. F.events(b, "loot_seen")[1].seq)
end)

test("reopen preserves a nonempty list with no chain mains", function()
    local a = on_corpse({F.drop(1, "Creature-candidates", {F.A}), F.drop(2, "Creature-candidates", {"Other Tank"})})
    local _, first = Store.chain_active_offer(a)
    assert(F.accept(Store, a, T + 1, "keep"))
    Store.tick(a, T + 1)
    F.deliver(Store, a, first, F.A, T + 2)
    local b = F.takeover(Store, Bus, a, T + 3, true)
    Store.on_loot_opened(b, "Synthetic boss", {F.drop(7, "Creature-candidates")}, T + 4)
    Store.tick(b, T + 4)
    assert(#F.events(b, "loot_seen")[1].items[1].candidates > 0, "reopen erased the nonempty game list")
    assert(not Store.chain_active_offer(b) and #F.events(b, "chain_exhausted") == 1)
end)

test("reopening an exhausted copy records the new writer's loot evidence", function()
    local a = on_corpse()
    for i = 1, 3 do
        assert(F.accept(Store, a, T + i, "pass"))
        Store.tick(a, T + i)
    end
    local b = F.takeover(Store, Bus, a, T + 4, true)
    Store.tick(b, T + 4)
    Store.on_loot_opened(b, "Synthetic boss", {F.drop(7, "Creature-test")}, T + 5)
    Store.tick(b, T + 5)
    local seen = assert(F.events(b, "loot_seen")[1], "exhausted reopen omitted loot_seen")
    assert(seen.items[1].copy_key == "512:Creature-test:266151:1" and b.claim_window.status == "open")
    assert(b.claim_window.opened_at == T + 5, "fallback must wait for the reopen")
end)

test("member reload restores the offer and status alone rebuilds it", function()
    local writer = on_corpse()
    local member = F.state(Store, F.A, nil, nil, true)
    local offer = F.packet(Bus, "CO", writer.chain_send_offer, F.ML, 60)
    assert(Store.on_chain_offer(member, offer, F.ML, T))
    member = F.state(Store, F.A, nil, member.db, true)
    local _, restored = Store.chain_view(member, T + 5)
    assert(restored and restored.code == offer.code and restored.local_deadline == T + 55, "reload lost the offer")
    local rejoined = F.state(Store, F.A, nil, nil, true)
    assert(Store.on_chain_status(rejoined, F.packet(Bus, "CS", Store.chain_status(writer), F.ML, 54), F.ML, T + 6))
    local _, from_status = Store.chain_view(rejoined, T + 6)
    assert(from_status and from_status.code == offer.code and from_status.local_deadline == T + 55)
    assert(not select(2, Store.chain_view(rejoined, T + 60)))
end)

test("PASS without a space accepts the open code", function()
    local state = on_corpse()
    local offer = Store.chain_active_offer(state)
    assert(Store.chain_whisper(state, "PASS" .. offer.code, F.A, T + 1) ==
        "You passed this copy. Nobody can undo this.", "whisper with no space was refused")
end)

test("an empty live raid rank list refuses takeover", function()
    local next = F.state(Store, F.NEXT, F.package(), nil, true)
    next.live = true
    local handoff, err = Store.take_over(next, F.NEXT, T)
    assert(not handoff and err == "not_officer", "an empty live rank list authorized takeover")
end)

test("an empty live raid rank list refuses a remote handoff", function()
    local old = on_corpse()
    old.live = true
    Store.on_remote_presence(old, {addon_version = "0.14.16"}, F.NEXT, T + 1)
    assert(not Store.on_remote_handoff(old, {from = F.ML, to = F.NEXT, at = T + 1}, F.NEXT),
        "an empty live rank list authorized the remote handoff")
end)

test("a known held copy keeps its key when the first copy left the corpse", function()
    local old = on_corpse({F.drop(1, "Creature-test"), F.drop(2, "Creature-test"), F.drop(3, "Creature-test")})
    local _, first = Store.chain_active_offer(old)
    assert(F.accept(Store, old, T + 1, "keep"))
    Store.tick(old, T + 1)
    F.deliver(Store, old, first, F.A, T + 2)
    Store.tick(old, T + 3)
    local prior, second = Store.chain_active_offer(old)
    assert(prior.main == F.B and second.copy_key == "512:Creature-test:266151:2")
    local next = F.state(Store, F.NEXT, old.data, nil, true)
    Store.on_remote_presence(next, {addon_version = "0.14.16", install_id = old.db.install_id,
        chain_rseq = old.chain_walk.rseq}, F.ML, T + 3)
    assert(Store.on_chain_offer(next, F.packet(Bus, "CO", old.chain_send_offer, F.ML, 60), F.ML, T + 3))
    assert(Store.take_over(next, F.NEXT, T + 4))
    Store.on_loot_opened(next, "Synthetic boss", {F.drop(7, "Creature-test"), F.drop(8, "Creature-test")}, T + 5)
    Store.tick(next, T + 5)
    local renewed = assert(Store.chain_active_offer(next), "The known copy did not get an offer")
    assert(renewed.copy_key == second.copy_key and renewed.main == F.B, "The reopen reused the removed copy key")
    assert(next.chain_walk.copies[2].copy_key == "512:Creature-test:266151:3")
end)

local function received_offer(writer, member, received_at, skew)
    local payload = Store.chain_offer_message(writer)
    payload.server_deadline = T + 60
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", payload, F.ML), F.ML, received_at + skew, received_at))
    return payload
end

local function received_status(writer, member, received_at, skew)
    local status = Store.chain_status(writer)
    status.server_deadline = Store.chain_active_offer(writer) and T + 60 or nil
    assert(Store.on_chain_status(member, F.packet(Bus, "CS", status, F.ML), F.ML, received_at + skew, received_at))
end

local EXPIRY_TEXT = "Time is up. If you did not pass, the Bough is yours."

local function assert_local_expiry(member, now)
    local line, popup = Store.chain_view(member, now)
    assert(line == EXPIRY_TEXT, "Unexpected local expiry text: " .. tostring(line))
    assert(not popup, "Local expiry left the popup open")
    assert(not member.chain_remote_offer and not member.db.chain_remote_offer, "Local expiry kept the offer")
end

test("a whisper Pass at 57 seconds leaves the local expiry text", function()
    local writer = on_corpse()
    local member = F.state(Store, F.A, nil, nil, true)
    local payload = Store.chain_offer_message(writer)
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", payload, F.ML, 60), F.ML, T))
    assert_local_expiry(member, T + 55)
    assert(not Store.chain_member_reply(member, "pass", T + 57), "Local expiry allowed a Pass from the button")
    assert(Store.chain_whisper(writer, "PASS " .. payload.code, F.A, T + 57) ==
        "You passed this copy. Nobody can undo this.")
    Store.tick(writer, T + 57)
    local next_offer = Store.chain_offer_message(writer)
    assert(next_offer.main == F.B)
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", next_offer, F.ML, 60), F.ML, T + 57))
    assert(Store.chain_view(member, T + 57) == EXPIRY_TEXT)
    assert(Store.on_chain_status(member, F.packet(Bus, "CS", Store.chain_status(writer), F.ML), F.ML, T + 58))
    local line, popup = Store.chain_view(member, T + 58)
    assert(line == EXPIRY_TEXT and not popup, "The writer's result replaced the expiry text")
    assert(not member.db.chain_passes[payload.copy_key .. ":" .. payload.code])
    assert(#F.events(writer, "chain_reply") == 1 and #F.events(writer, "chain_timeout") == 0)
end)

test("silence leaves the local expiry text and the writer keeps the copy", function()
    local writer = on_corpse()
    local member = F.state(Store, F.A, nil, nil, true)
    local payload = Store.chain_offer_message(writer)
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", payload, F.ML, 60), F.ML, T))
    assert_local_expiry(member, T + 55)
    Store.tick(writer, T + 60)
    assert(Store.on_chain_status(member, F.packet(Bus, "CS", Store.chain_status(writer), F.ML), F.ML, T + 60))
    assert_local_expiry(member, T + 60)
    assert(#F.events(writer, "chain_timeout") == 1 and #F.events(writer, "chain_reply") == 0)
    local copy = Store.chain_status(writer).copies[1]
    assert(copy.state == "awarded" and copy.winner_member_id == "m1", "Silence did not keep the copy for the member")
end)

test("a Keep click at 10 seconds does not show Too late", function()
    local writer = on_corpse({F.drop(1, "Creature-keep"), F.drop(2, "Creature-keep")})
    local member = F.state(Store, F.A, nil, nil, true)
    local payload = Store.chain_offer_message(writer)
    local _, copy = Store.chain_active_offer(writer)
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", payload, F.ML, 60), F.ML, T))
    local reply = assert(Store.chain_member_reply(member, "keep", T + 10))
    assert(Store.chain_reply(writer, reply, F.A, "addon", T + 10))
    Store.tick(writer, T + 10)
    local result = F.packet(Bus, "CS", Store.chain_status(writer), F.ML)
    F.deliver(Store, writer, copy, F.A, T + 11)
    Store.tick(writer, T + 12)
    local next_offer = assert(Store.chain_offer_message(writer))
    assert(next_offer.main == F.B)
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", next_offer, F.ML, 60), F.ML, T + 13))
    assert(Store.on_chain_status(member, result, F.ML, T + 14))
    local line, popup = Store.chain_view(member, T + 14)
    assert(line and line:find("Legendary loot", 1, true) and not popup,
        "Unexpected feedback after Keep: " .. tostring(line))
end)

test("writer status confirms a Pass click at 10 seconds with either clock", function()
    for _, server_now in ipairs({false, T}) do
        local writer = on_corpse()
        local member = F.state(Store, F.A, nil, nil, true)
        local payload = Store.chain_offer_message(writer)
        payload.server_deadline = T + 60
        assert(Store.on_chain_offer(member, F.packet(Bus, "CO", payload, F.ML, 60), F.ML, T, server_now or nil))
        local reply = assert(Store.chain_member_reply(member, "pass", T + 10))
        assert(Store.chain_reply(writer, reply, F.A, "addon", T + 10))
        Store.tick(writer, T + 10)
        local next_offer = Store.chain_offer_message(writer)
        assert(next_offer.main == F.B)
        assert(Store.on_chain_offer(member, F.packet(Bus, "CO", next_offer, F.ML, 60), F.ML, T + 11))
        local pending = Store.chain_view(member, T + 11)
        assert(pending == "Pass sent, waiting for the loot master", "Unexpected feedback before confirmation: " .. tostring(pending))
        assert(Store.on_chain_status(member, F.packet(Bus, "CS", Store.chain_status(writer), F.ML), F.ML, T + 12,
            server_now and T + 12 or nil))
        local line, popup = Store.chain_view(member, T + 12)
        assert(line == "You passed this copy" and not popup)
        assert(member.db.chain_passes[payload.copy_key .. ":" .. payload.code] == "confirmed")
    end
end)

test("local expiry feedback clears on reload and a new raid", function()
    local writer = on_corpse()
    local member = F.state(Store, F.A, nil, nil, true)
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", Store.chain_offer_message(writer), F.ML, 60), F.ML, T))
    assert(Store.chain_view(member, T + 55) == EXPIRY_TEXT)
    local reloaded = assert(Store.init(member.db, nil, {now = T + 56}))
    Store.sync_role(reloaded, role_for(F.A, F.ML), T + 56)
    assert(not Store.chain_view(reloaded, T + 56), "Reload restored the neutral text")

    local data = F.package()
    data.raid.id, data.snapshot.id, data.package_id = 513, "snapshot-513", "p513-3"
    local next_raid = on_corpse(nil, data)
    local status = F.packet(Bus, "CS", Store.chain_status(next_raid), F.ML)
    for _, state in ipairs({member, reloaded}) do
        assert(Store.on_chain_status(state, status, F.ML, T + 57))
        assert(Store.chain_view(state, T + 57) == "Legendary loot  1. Offer to " .. F.A,
            "The expired offer hid the new raid's status")
    end
end)

test("local expiry feedback clears on raid leave", function()
    local writer = on_corpse()
    local member = F.state(Store, F.A, nil, nil, true)
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", Store.chain_offer_message(writer), F.ML, 60), F.ML, T))
    assert(Store.chain_view(member, T + 55) == EXPIRY_TEXT)
    Store.sync_role(member, {in_raid = false}, T + 56)
    Store.sync_role(member, role_for(F.A, F.ML), T + 57)
    assert(not Store.chain_view(member, T + 57))
    Store.tick(writer, T + 60)
    received_status(writer, member, T + 60, 0)
    assert(Store.chain_view(member, T + 60) == "Legendary loot  1. Give to " .. F.A)
end)

test("stand-in status confirms its open offer", function()
    local writer = on_corpse()
    local member = F.state(Store, F.A, nil, nil, true)
    local missed_renewal = F.state(Store, F.A, nil, nil, true)
    received_offer(writer, member, T, 0)
    received_offer(writer, missed_renewal, T, 0)
    local stand_in = F.takeover(Store, Bus, writer, T + 5, true)
    Store.tick(stand_in, T + 5)
    local packet = F.packet(Bus, "CS", Store.chain_status(stand_in), F.NEXT, 60)
    assert(not Store.on_chain_status(member, packet, F.NEXT, T + 5))
    Store.sync_role(member, role_for(F.A, F.NEXT), T + 5)
    assert(Store.on_chain_status(member, packet, F.NEXT, T + 5))
    local _, offer = Store.chain_view(member, T + 9)
    assert(offer and offer.writer == F.NEXT)
    local reply = assert(Store.chain_member_reply(member, "pass", T + 10))
    assert(Store.chain_reply(stand_in, reply, F.A, "addon", T + 10))
    Store.tick(stand_in, T + 10)
    packet = F.packet(Bus, "CS", Store.chain_status(stand_in), F.NEXT)
    assert(Store.on_chain_status(member, packet, F.NEXT, T + 11))
    local line, popup = Store.chain_view(member, T + 11)
    assert(line == "You passed this copy" and not popup)
    Store.sync_role(missed_renewal, role_for(F.A, F.NEXT), T + 11)
    assert(Store.on_chain_status(missed_renewal, packet, F.NEXT, T + 11))
    line, popup = Store.chain_view(missed_renewal, T + 11)
    assert(line == "Legendary loot  1. Offer to " .. F.B and not popup)
end)

test("a same-code renewal starts a new countdown after local expiry", function()
    for _, tag in ipairs({"CO", "CS"}) do
        local writer = on_corpse()
        local member = F.state(Store, F.A, nil, nil, true)
        local first = Store.chain_offer_message(writer)
        assert(Store.on_chain_offer(member, F.packet(Bus, "CO", first, F.ML, 60), F.ML, T))
        assert(Store.chain_view(member, T + 55) == EXPIRY_TEXT)
        local stand_in = F.takeover(Store, Bus, writer, T + 57, true)
        Store.tick(stand_in, T + 57)
        local renewed = assert(Store.chain_offer_message(stand_in))
        assert(renewed.code == first.code and renewed.deadline > first.deadline)
        Store.sync_role(member, role_for(F.A, F.NEXT), T + 57)
        local payload = tag == "CO" and renewed or Store.chain_status(stand_in)
        local receive = tag == "CO" and Store.on_chain_offer or Store.on_chain_status
        assert(receive(member, F.packet(Bus, tag, payload, F.NEXT, 60), F.NEXT, T + 57))
        local line, button = Store.chain_view(member, T + 57)
        assert(line ~= EXPIRY_TEXT and button and button.deadline == renewed.deadline)
    end
end)

test("a new offer clears local expiry feedback before the old result arrives", function()
    local writer = on_corpse({F.drop(1, "Creature-test"), F.drop(2, "Creature-test")})
    local member = F.state(Store, F.A, nil, nil, true)
    local first, copy = Store.chain_active_offer(writer)
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", Store.chain_offer_message(writer), F.ML, 60), F.ML, T))
    assert(Store.chain_view(member, T + 55) == EXPIRY_TEXT)
    assert(Store.chain_whisper(writer, "PASS " .. first.code, F.A, T + 57) ==
        "You passed this copy. Nobody can undo this.")
    Store.tick(writer, T + 57)
    local result = F.packet(Bus, "CS", Store.chain_status(writer), F.ML)

    assert(F.accept(Store, writer, T + 58, "keep"))
    Store.tick(writer, T + 58)
    F.deliver(Store, writer, copy, F.B, T + 60)
    Store.tick(writer, T + 61)
    local new_offer = Store.chain_offer_message(writer)
    assert(new_offer and new_offer.main == F.A and new_offer.copy_key ~= first.copy_key)
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", new_offer, F.ML, 60), F.ML, T + 62))
    assert(Store.on_chain_status(member, result, F.ML, T + 63))
    local line, button = Store.chain_view(member, T + 63)
    assert(line ~= "You passed this copy" and line ~= EXPIRY_TEXT)
    assert(button and button.copy_key == new_offer.copy_key, "The old result closed the new offer")
    assert(not member.db.chain_passes[first.copy_key .. ":" .. first.code])
end)

test("delayed Pass countdown uses the server clock with 30 seconds of skew", function()
    for _, skew in ipairs({-30, 30}) do
        local writer = on_corpse()
        local member = F.state(Store, F.A, nil, nil, true)
        received_offer(writer, member, T + 20, skew)
        local _, open = Store.chain_view(member, T + 20 + skew)
        assert(open and open.local_deadline == T + 60 + skew, "clock skew changed the 40-second window")
        local restored = F.state(Store, F.A, nil, nil, true)
        received_status(writer, restored, T + 20, skew)
        local _, from_status = Store.chain_view(restored, T + 20 + skew)
        assert(from_status and from_status.local_deadline == T + 60 + skew, "status used the member's wall clock")
        assert(not select(2, Store.chain_view(member, T + 60 + skew)))
        assert(not select(2, Store.chain_view(restored, T + 60 + skew)))
    end
end)

test("CO and CS bound Pass by the available clock and the writer refuses late replies", function()
    for _, shared_clock in ipairs({true, false}) do
        for _, skew in ipairs({-90, -30, 0, 30, 90}) do
            for _, delay in ipairs({0, 2, 5, 20, 35}) do
                for _, tag in ipairs({"CO", "CS"}) do
                    local writer = on_corpse()
                    local deadline = Store.chain_active_offer(writer).deadline
                    local member = F.state(Store, F.A, nil, nil, true)
                    local now = T + delay + skew
                    local case = string.format("%s, shared clock %s, skew %d, delay %d", tag, tostring(shared_clock), skew, delay)
                    local function receive()
                        local payload = tag == "CO" and Store.chain_offer_message(writer) or Store.chain_status(writer)
                        if not payload then return end
                        payload.server_deadline = shared_clock and deadline or nil
                        payload.ls = 60
                        local packet = F.packet(Bus, tag, payload, F.ML)
                        local reader = tag == "CO" and Store.on_chain_offer or Store.on_chain_status
                        reader(member, packet, F.ML, now, shared_clock and now - skew or nil)
                    end
                    receive()
                    local _, open = Store.chain_view(member, now)
                    if shared_clock or delay <= 5 then
                        assert(not open or open.local_deadline - skew <= deadline, case .. " extended the writer deadline")
                    end
                    local expected_end = shared_clock and deadline or T + delay + 55
                    assert(open and open.local_deadline - skew == expected_end, case .. " changed the window with clock skew")

                    if not shared_clock and delay > 5 then
                        now = deadline + skew + 1
                        local reply = assert(Store.chain_member_reply(member, "pass", now), case)
                        assert(not Store.chain_reply(writer, F.packet(Bus, "CR", reply, F.A), F.A, "addon", now - skew),
                            case .. " accepted a late Pass")
                        Store.tick(writer, deadline)
                        assert(#F.events(writer, "chain_timeout") == 1 and #F.events(writer, "chain_reply") == 0, case)
                        assert(Store.on_chain_status(member, F.packet(Bus, "CS", Store.chain_status(writer), F.ML), F.ML, now))
                        local feedback, popup = Store.chain_view(member, now)
                        assert(feedback == "Too late, you keep it" and not popup, case)
                        assert(next(member.db.chain_passes) == nil, case .. " saved an unconfirmed Pass")
                    end
                end
            end
        end
    end
end)

test("a short whisper offer stays in memory until the raw time left ends", function()
    for _, tag in ipairs({"CO", "CS"}) do
        for _, seconds in ipairs({1, 5}) do
            local writer = on_corpse()
            local member = F.state(Store, F.A, nil, nil, true)
            local payload = tag == "CO" and Store.chain_offer_message(writer) or Store.chain_status(writer)
            local reader = tag == "CO" and Store.on_chain_offer or Store.on_chain_status
            reader(member, F.packet(Bus, tag, payload, F.ML), F.ML, T + 55)
            local _, popup, whisper = Store.chain_view(member, T + 55)
            assert(not popup and not whisper, tag .. " started a countdown without timing evidence")
            local packet = F.packet(Bus, tag, payload, F.ML, seconds)
            assert(reader(member, packet, F.ML, T + 55))
            local text
            text, popup, whisper = Store.chain_view(member, T + 55)
            assert(not text and not popup and whisper and whisper.code == Store.chain_active_offer(writer).code,
                tag .. " did not show only the whisper code")
            assert(not member.db.chain_remote_offer, tag .. " saved a whisper-only offer")
            assert(not Store.chain_member_reply(member, "pass", T + 55), tag .. " accepted a button Pass")
            local deadline = T + 55 + seconds
            assert(select(3, Store.chain_view(member, deadline - 0.5)), tag .. " lost the code early")
            text, popup, whisper = Store.chain_view(member, deadline)
            assert(not popup and not whisper and not member.chain_remote_offer, tag .. " kept the offer after the raw time left")
            assert(text == (tag == "CS" and "Legendary loot  1. Offer to " .. F.A or nil),
                tag .. " showed expiry feedback for a whisper-only offer")
        end
    end
end)

test("a timed offer that becomes whisper-only clears its saved offer", function()
    for _, tag in ipairs({"CO", "CS"}) do
        local writer = on_corpse()
        local member = F.state(Store, F.A, nil, nil, true)
        local payload = Store.chain_offer_message(writer)
        assert(Store.on_chain_offer(member, F.packet(Bus, "CO", payload, F.ML, 60), F.ML, T))
        assert(member.db.chain_remote_offer, "The timed offer did not save")
        local reader = tag == "CO" and Store.on_chain_offer or Store.on_chain_status
        payload = tag == "CO" and payload or Store.chain_status(writer)
        reader(member, F.packet(Bus, tag, payload, F.ML, 5), F.ML, T + 54)
        local _, popup, whisper = Store.chain_view(member, T + 54)
        assert(not popup and whisper, tag .. " did not switch to the whisper code")
        assert(not member.db.chain_remote_offer, tag .. " kept the whisper-only offer in the save")
        assert(select(3, Store.chain_view(member, T + 54.5)), tag .. " lost the code before the prior deadline")
        Store.chain_view(member, T + 55)
        assert(not member.chain_remote_offer, tag .. " extended the prior deadline")
    end
end)

test("a short resend keeps a sent Pass until the writer confirms it", function()
    for _, tag in ipairs({"CO", "CS"}) do
        local writer = on_corpse()
        local member = F.state(Store, F.A, nil, nil, true)
        local payload = Store.chain_offer_message(writer)
        assert(Store.on_chain_offer(member, F.packet(Bus, "CO", payload, F.ML, 60), F.ML, T + 2))
        local reply = assert(Store.chain_member_reply(member, "pass", T + 54))
        local reader = tag == "CO" and Store.on_chain_offer or Store.on_chain_status
        local resend = tag == "CO" and payload or Store.chain_status(writer)
        reader(member, F.packet(Bus, tag, resend, F.ML, 5), F.ML, T + 55)
        assert(member.db.chain_remote_offer, tag .. " dropped the saved Pass")
        assert(Store.chain_reply(writer, reply, F.A, "addon", T + 55))
        Store.tick(writer, T + 55)
        Store.chain_view(member, T + 57.5)
        assert(Store.on_chain_status(member, F.packet(Bus, "CS", Store.chain_status(writer), F.ML), F.ML, T + 58))
        local line, popup = Store.chain_view(member, T + 58)
        assert(line == "You passed this copy" and not popup, tag .. " lost the Pass confirmation")
        assert(member.db.chain_passes[payload.copy_key .. ":" .. payload.code] == "confirmed")
    end
end)

test("login clears a whisper-only offer saved by an older addon", function()
    local writer = on_corpse()
    local member = F.state(Store, F.A, nil, nil, true)
    local packet = F.packet(Bus, "CO", Store.chain_offer_message(writer), F.ML, 5)
    packet.writer, packet.whisper_only, packet.local_deadline = F.ML, true, T + 55
    member.db.chain_remote_offer = packet
    local reloaded = assert(Store.init(member.db, nil, {now = T + 56}))
    assert(not reloaded.chain_remote_offer and not reloaded.db.chain_remote_offer,
        "Login kept a saved whisper-only offer")
end)

test("a stand-in saves handoff evidence without the whisper-only offer state", function()
    local writer = on_corpse()
    local member = F.state(Store, F.A, writer.data, nil, true)
    local packet = F.packet(Bus, "CO", Store.chain_offer_message(writer), F.ML, 5)
    assert(Store.on_chain_offer(member, packet, F.ML, T + 55))
    local saved = member.db.chain_raids["512"].peer_offers[F.ML:lower()]
    assert(saved.code == packet.code and saved.copy_key == packet.copy_key, "The handoff lost the offer evidence")
    assert(not saved.whisper_only and not saved.local_deadline and not saved.ls, "The handoff saved the whisper-only offer state")
end)

test("a whisper offer with zero seconds gives one notice and expires on receipt", function()
    for _, tag in ipairs({"CO", "CS"}) do
        local writer = on_corpse()
        local member = F.state(Store, F.A, nil, nil, true)
        local payload = tag == "CO" and Store.chain_offer_message(writer) or Store.chain_status(writer)
        local reader = tag == "CO" and Store.on_chain_offer or Store.on_chain_status
        assert(reader(member, F.packet(Bus, tag, payload, F.ML, 0), F.ML, T + 60))
        local _, popup, whisper = Store.chain_view(member, T + 60)
        assert(not popup and whisper and whisper.code == Store.chain_active_offer(writer).code)
        assert(not member.chain_remote_offer, tag .. " kept the zero-second offer")
        assert(not select(3, Store.chain_view(member, T + 60)), tag .. " repeated the notice")
    end
end)

test("delayed Pass at 59 seconds waits for the writer and loses to a timeout", function()
    local writer = on_corpse()
    local member = F.state(Store, F.A, nil, nil, true)
    local packet = received_offer(writer, member, T + 20, 0)
    local reply = assert(Store.chain_member_reply(member, "pass", T + 59))
    assert(not member.db.chain_passes[packet.copy_key .. ":" .. packet.code], "a pending Pass was saved as accepted")
    local line, open = Store.chain_view(member, T + 59)
    assert(line == "Pass sent, waiting for the loot master" and not open)
    Store.tick(writer, T + 60)
    assert(not Store.chain_reply(writer, reply, F.A, "addon", T + 61))
    assert(not Store.chain_pending_pass(member, T + 61), "Pass retried past the deadline")
    received_status(writer, member, T + 62, 0)
    line, open = Store.chain_view(member, T + 62)
    assert(line == "Too late, you keep it" and not open)
    assert(not member.db.chain_passes[packet.copy_key .. ":" .. packet.code])
end)

test("delayed Pass survives a member reload and is confirmed only by writer status", function()
    local writer = on_corpse()
    local member = F.state(Store, F.A, nil, nil, true)
    local packet = received_offer(writer, member, T + 20, 0)
    assert(Store.chain_member_reply(member, "pass", T + 25))
    local key = packet.copy_key .. ":" .. packet.code
    assert(not member.db.chain_passes[key], "a pending Pass was saved as accepted")
    local reloaded = assert(Store.init(member.db, nil, {now = T + 30}))
    reloaded.self_name = F.A
    Store.set_role(reloaded, "following", F.ML, true)
    assert(Store.chain_view(reloaded, T + 30) == "Pass sent, waiting for the loot master")
    local retry = assert(Store.chain_pending_pass(reloaded, T + 30))
    assert(Store.chain_reply(writer, retry, F.A, "addon", T + 30))
    Store.tick(writer, T + 30)
    received_status(writer, reloaded, T + 31, 0)
    assert(reloaded.db.chain_passes[key] and not Store.chain_pending_pass(reloaded, T + 31))
    assert(Store.chain_view(reloaded, T + 31) == "You passed this copy")
end)

test("custody and possession count only copies the member owns", function()
    local Client = dofile("addon/TigerQuartermaster/ClientAdapter.lua")
    local writer = on_corpse({F.drop(1, "Creature-custody"), F.drop(2, "Creature-custody")})
    local count, component, use_bank
    local bank = 0
    local api = {
        IsInGuild = function() return true end,
        GetGuildInfo = function() return "Tiger Team" end,
        GetItemCount = function(id, include_bank)
            if id == F.ITEM then
                use_bank = include_bank
                return count and (count + (include_bank and bank or 0))
            end
            if id == 266152 then return component end
            return 0
        end,
    }
    local function possession(state, expected, label)
        local custody = Store.chain_custody_counts(state)
        local result = Client.chain_possession(api, state.data, custody)
        assert((result[1] == 1) == expected, label)
    end
    count = 0
    possession(writer, false, "zero copies")
    local _, first = Store.chain_active_offer(writer)
    assert(F.accept(Store, writer, T + 1, "keep"))
    Store.tick(writer, T + 1)
    F.deliver(Store, writer, first, F.ML, T + 2)
    count = 1
    possession(writer, false, "one custody copy counted as ownership")
    bank = 1
    possession(writer, true, "one banked copy and one custody copy")
    assert(use_bank, "the count must include the bank")
    bank, count, component = 0, nil, 1
    possession(writer, true, "other chain items keep their own evidence")
    component = 0
    possession(writer, false, "an unknown count does not establish ownership")
    Store.tick(writer, T + 3)
    local _, second = Store.chain_active_offer(writer)
    assert(F.accept(Store, writer, T + 4, "keep"))
    Store.tick(writer, T + 4)
    F.deliver(Store, writer, second, F.ML, T + 5)
    count = 2
    possession(writer, false, "two custody copies")
    writer = F.state(Store, F.ML, writer.data, writer.db)
    possession(writer, false, "reload keeps both local custody records")
    local next = F.takeover(Store, Bus, writer, T + 6, true)
    count = 1
    possession(next, true, "other writer's custody does not reduce a local count")
    count = 2
    Store.on_remote_presence(writer, {addon_version = "0.14.16"}, F.NEXT, T + 6)
    assert(Store.on_remote_handoff(writer, {from = F.ML, to = F.NEXT, at = T + 6}, F.NEXT))
    possession(writer, false, "handoff preserves local custody")
    assert(F.deliver(Store, writer, writer.chain_by_key[first.copy_key], F.A, T + 7, "trade").event)
    count = 1
    possession(writer, false, "one custody record remains after the trade")
    count = 2
    possession(writer, true, "the trade removed one custody record")
    assert(F.deliver(Store, writer, writer.chain_by_key[second.copy_key], F.B, T + 8, "trade").event)
    count = 0
    possession(writer, false, "no copies remain after the second trade")
    count = 1
    possession(writer, true, "completed trades cannot hide a later owned copy")
end)

test("A resent offer after member reload keeps the writer deadline", function()
    local writer = on_corpse()
    local member = F.state(Store, F.A, nil, nil, true)
    assert(Store.on_chain_offer(member, F.packet(Bus, "CO", writer.chain_send_offer, F.ML, 60), F.ML, T))
    local reloaded = assert(Store.init(member.db, nil, {now = T + 30}))
    reloaded.self_name = F.A
    Store.set_role(reloaded, "following", F.ML, true)
    Store.on_chain_offer(reloaded, F.packet(Bus, "CO", writer.chain_send_offer, F.ML, 14), F.ML, T + 45.5)
    local _, offer = Store.chain_view(reloaded, T + 45.5)
    assert(offer and offer.local_deadline == T + 54.5, "resent CO extended the member deadline")
    assert(not Store.chain_member_reply(reloaded, "pass", T + 65), "resent CO accepted a click after expiry")
end)

test("A timed-out Pass does not resend to a stand-in", function()
    local old = on_corpse()
    local prior = F.packet(Bus, "CS", Store.chain_status(old), F.ML)
    local member = F.state(Store, F.A, nil, nil, true)
    received_offer(old, member, T + 20, 0)
    local reply = assert(Store.chain_member_reply(member, "pass", T + 59))
    Store.tick(old, T + 60)
    assert(not Store.chain_reply(old, reply, F.A, "addon", T + 61))
    assert(Store.on_chain_status(member, F.packet(Bus, "CS", Store.chain_status(old), F.ML), F.ML, T + 62))
    local next_writer = F.state(Store, F.NEXT, old.data, nil, true)
    Store.on_remote_presence(next_writer, {addon_version = "0.14.16"}, F.ML, T)
    assert(Store.on_chain_status(next_writer, prior, F.ML))
    assert(Store.take_over(next_writer, F.NEXT, T + 100))
    Store.tick(next_writer, T + 100)
    Store.set_role(member, "following", F.NEXT, true)
    local accepted, resend = Store.on_chain_offer(member, F.packet(Bus, "CO", next_writer.chain_send_offer, F.NEXT, 59), F.NEXT, T + 101)
    assert(accepted and not resend, "handoff resent an unconfirmed Pass")
    assert(not member.db.chain_passes[reply.copy_key .. ":" .. reply.code])
    assert(not Store.chain_pending_pass(member, T + 101))
end)

local function package_with_ledgers(extra_prized, interested_count)
    local data = F.package()
    if extra_prized then data.prized = {F.ITEM, extra_prized} end
    if interested_count then
        for i, c in ipairs(data.chains[1].candidates) do c.interested = i <= interested_count end
    end
    local turns = {}
    for i, name in ipairs({F.A, F.B, F.C, F.ML, F.NEXT}) do
        turns[i] = {name = name, credit = "0/1", turn = i}
    end
    data.ledgers = {ordinary = turns, prized = turns, offspec = turns}
    return data
end

local function copy_events(state, kind, slot_key)
    local out = {}
    for _, ev in ipairs(F.events(state, kind)) do
        if ev.slot_key == slot_key then out[#out + 1] = ev end
    end
    return out
end

test("a blocked fallback Bough claim stays closed until the earlier prized award is given", function()
    local state = F.state(Store, F.ML, package_with_ledgers(9001))
    local ring_slot = "Creature-ring:1"
    local bough_drop = F.drop(1, "Creature-bough-blocked")
    Store.on_loot_opened(state, "Earlier boss", {
        {slot = 1, slot_key = ring_slot, item_id = 9001, name = "Synthetic Prized Ring", quality = 4},
    }, T)
    assert(Store.set_proxy_claim(state, ring_slot, F.NEXT, "main", T + 1))
    assert(Store.close_claim_window(state, "manual", T + 2))
    assert(state.night_by_slot[ring_slot].status == "give_to")

    Store.on_loot_opened(state, "Bough boss", {bough_drop}, T + 3)
    Store.tick(state, T + 3)
    for i = 1, 3 do
        assert(F.accept(Store, state, T + 3 + i, "pass"))
        Store.tick(state, T + 3 + i)
    end
    local copy = state.chain_walk.copies[1]
    assert(copy.state == "exhausted" and state.claim_window and state.claim_window.status == "open")
    assert(Store.set_proxy_claim(state, copy.copy_key, F.NEXT, "main", T + 7))

    local closed = assert(Store.close_claim_window(state, "manual", T + 8))
    assert(#closed.awards_to_send == 0, "blocked fallback must wait for earlier prized item")
    assert(state.night_by_slot[copy.copy_key].status == "waiting")

    for step = 1, 4 do
        local _, _, _, chain_open = Store.tick(state, T + 9 + step * Store.CLAIM_WINDOW_SECONDS)
        assert(not chain_open, "blocked fallback reopened on tick " .. step)
        assert(not state.claim_window or state.claim_window.status == "closed")
    end
    assert(#copy_events(state, "claims", copy.copy_key) == 1 and copy_events(state, "claims", copy.copy_key)[1].revision == 1)
    assert(#copy_events(state, "award", copy.copy_key) == 0)

    Store.on_loot_opened(state, "Bough boss", {bough_drop}, T + 200)
    assert(state.night_by_slot[copy.copy_key].status == "waiting", "reopening corpse reset waiting fallback to collecting")

    local view = Store.chain_view(state, T + 201)
    assert(view and view:find("Waiting for earlier item", 1, true), "status line must show waiting fallback")

    local reloaded = F.state(Store, F.ML, state.data, state.db)
    local _, _, _, after_reload = Store.tick(reloaded, T + 205)
    assert(not after_reload, "reload reopened closed waiting fallback")
    assert(reloaded.night_by_slot[copy.copy_key] and reloaded.night_by_slot[copy.copy_key].status == "waiting")
    assert(#copy_events(reloaded, "claims", copy.copy_key) == 1 and #copy_events(reloaded, "award", copy.copy_key) == 0)

    local given = assert(Store.on_item_given(reloaded, {
        item_id = 9001, slot_key = ring_slot, name = "Synthetic Prized Ring", to = F.NEXT, how = "master_loot",
    }, T + 210))
    assert(#given.awards_to_send == 1 and given.awards_to_send[1].slot_key == copy.copy_key)
    local awards = copy_events(reloaded, "award", copy.copy_key)
    local claims = copy_events(reloaded, "claims", copy.copy_key)
    assert(#claims == 1 and claims[1].revision == 1, "expected one Bough claim revision")
    assert(#awards == 1 and (awards[1].revision == nil or awards[1].revision == 1) and awards[1].winner == F.NEXT)
    local resolved = reloaded.chain_by_key[copy.copy_key]
    assert(resolved.state == "awarded" and resolved.route == "fallback" and reloaded.chain_walk.active_copy == nil)

    Store.tick(reloaded, T + 220)
    assert(#copy_events(reloaded, "claims", copy.copy_key) == 1 and #copy_events(reloaded, "award", copy.copy_key) == 1)
end)

test("a failed fallback winner clears the fallback route before recompute", function()
    local state = F.state(Store, F.ML, package_with_ledgers(nil, 1))
    local ring_slot = "Creature-fail-route:2"
    Store.on_loot_opened(state, "Synthetic boss", {
        F.drop(1, "Creature-fail-route"),
        {slot = 2, slot_key = ring_slot, item_id = 9002, name = "Synthetic Ring", quality = 4},
    }, T)
    assert(Store.set_proxy_claim(state, ring_slot, F.B, "main", T + 1))
    assert(Store.close_claim_window(state, "manual", T + 2))
    Store.tick(state, T + 2)
    assert(F.accept(Store, state, T + 3, "pass"))
    Store.tick(state, T + 3)
    local copy = state.chain_walk.copies[1]
    assert(Store.set_proxy_claim(state, copy.copy_key, F.NEXT, "main", T + 4))
    assert(Store.close_claim_window(state, "manual", T + 5))
    assert(copy.state == "awarded" and copy.route == "fallback" and copy.winner == F.NEXT)

    state.raid_members[5].online = false
    Store.chain_check_failures(state, state.data.raid.ends_at)
    assert(copy.state == "failed" and copy.route == nil and copy.winner == nil)
    local rec = state.night_by_slot[copy.copy_key]
    assert(rec.status == "chain_pending" and rec.no_ledger == true)

    assert(Store.on_item_given(state, {
        item_id = 9002, slot_key = ring_slot, name = "Synthetic Ring", to = F.B, how = "master_loot",
    }, state.data.raid.ends_at + 1))
    assert(rec.status == "chain_pending" and rec.winner == nil, "recompute revived failed fallback winner")
end)

test("an inherited custody fallback award emits a string boss field", function()
    local old = F.state(Store, F.ML, package_with_ledgers(nil, 1))
    Store.on_loot_opened(old, "Synthetic boss", {F.drop(1, "Creature-cust-boss")}, T)
    Store.tick(old, T)
    assert(F.accept(Store, old, T + 1, "keep"))
    Store.tick(old, T + 1)
    local copy = old.chain_walk.copies[1]
    old.raid_members[1].online = false
    F.deliver(Store, old, copy, F.ML, T + 2)

    local next_writer = F.takeover(Store, Bus, old, T + 3, true)
    next_writer.raid_members[1].online = false
    local end_time = next_writer.data.raid.ends_at
    Store.tick(next_writer, end_time)
    local inherited = next_writer.chain_walk.copies[1]
    assert(inherited.state == "exhausted" and inherited.custody == true)
    assert(Store.set_proxy_claim(next_writer, inherited.copy_key, F.B, "main", end_time + 1))
    local closed = assert(Store.close_claim_window(next_writer, "manual", end_time + 2))
    assert(#closed.awards_to_send == 1)
    assert(type(closed.awards_to_send[1].boss) == "string", "fallback award omitted required boss string")
end)

local function deliver_award_packet(target, ev, sender, id, closed_season)
    local rx, msg = Bus.new_receiver(), nil
    for _, chunk in ipairs(Bus.encode_award(ev, id, closed_season)) do
        msg = Bus.receive(rx, sender, chunk)
    end
    assert(Store.on_remote_award(target, assert(msg, "award round trip"), sender))
end

local function setup_blocked_fallback(source, opts)
    opts = opts or {}
    local data = package_with_ledgers(9001, opts.interested_count)
    local state = F.state(Store, F.ML, data)
    local ring_slot = source .. "-ring:1"
    local bough_drop = F.drop(1, source)
    local drops = {bough_drop}
    if opts.second_copy then drops[2] = F.drop(2, source) end
    local at = T
    if opts.custody then
        Store.on_loot_opened(state, "Bough boss", drops, at)
        Store.tick(state, at)
        assert(F.accept(Store, state, at + 1, "keep"))
        Store.tick(state, at + 1)
        state.raid_members[1].online = false
        F.deliver(Store, state, state.chain_walk.copies[1], F.ML, at + 2)
        at = state.data.raid.ends_at
        Store.on_loot_opened(state, "Earlier boss", {
            {slot = 1, slot_key = ring_slot, item_id = 9001, name = "Synthetic Prized Ring", quality = 4},
        }, at - 3)
        assert(Store.set_lm_claim(state, ring_slot, "main", "", at - 2))
        assert(Store.set_proxy_claim(state, ring_slot, F.NEXT, "main", at - 2))
        local ring_close = assert(Store.close_claim_window(state, "manual", at - 1))
        Store.tick(state, at)
        assert(state.chain_walk.copies[1].state == "exhausted" and state.chain_walk.copies[1].custody == true)
        return state, ring_slot, ring_close.awards_to_send[1], state.chain_walk.copies[1], bough_drop, at
    end
    Store.on_loot_opened(state, "Earlier boss", {
        {slot = 1, slot_key = ring_slot, item_id = 9001, name = "Synthetic Prized Ring", quality = 4},
    }, at)
    assert(Store.set_lm_claim(state, ring_slot, "main", "", at + 1))
    assert(Store.set_proxy_claim(state, ring_slot, F.NEXT, "main", at + 1))
    local ring_close = assert(Store.close_claim_window(state, "manual", at + 2))
    assert(state.night_by_slot[ring_slot].status == "give_to" and ring_close.awards_to_send[1].winner == F.ML)
    Store.on_loot_opened(state, "Bough boss", drops, at + 3)
    Store.tick(state, at + 3)
    local passes = opts.interested_count or 3
    for i = 1, passes do
        assert(F.accept(Store, state, at + 3 + i, "pass"))
        Store.tick(state, at + 3 + i)
    end
    local copy = state.chain_walk.copies[1]
    assert(copy.state == "exhausted" and state.claim_window and state.claim_window.status == "open")
    return state, ring_slot, ring_close.awards_to_send[1], copy, bough_drop, at + 4 + passes
end

local function close_blocked(state, copy, at)
    assert(Store.set_lm_claim(state, copy.copy_key, "main", "", at))
    assert(Store.set_proxy_claim(state, copy.copy_key, F.NEXT, "main", at))
    assert(Store.close_claim_window(state, "manual", at + 1))
end

test("blocked fallback Bough survives CS handoff without reopening and resolves once", function()
    local old, ring_slot, ring_award, copy, bough_drop, at = setup_blocked_fallback("Creature-bough-handoff")
    local reason = "a,b;c|d\\e"
    assert(Store.set_lm_claim(old, copy.copy_key, "main", reason, at))
    assert(Store.set_proxy_claim(old, copy.copy_key, F.NEXT, "main", at))
    local closed = assert(Store.close_claim_window(old, "manual", at + 1))
    assert(#closed.awards_to_send == 0 and old.night_by_slot[copy.copy_key].status == "waiting")
    assert(old.night_by_slot[copy.copy_key].order == 2)

    local next_writer = F.state(Store, F.NEXT, old.data, nil, true)
    Store.on_remote_presence(next_writer, {addon_version = old.addon_version, has_data = true}, F.ML, at + 2)
    deliver_award_packet(next_writer, ring_award, F.ML, "ring")
    local packet = F.packet(Bus, "CS", Store.chain_status(old), F.ML)
    assert(Store.on_chain_status(next_writer, packet, F.ML, at + 2))
    local follower_view = Store.chain_view(next_writer, at + 2)
    assert(follower_view and follower_view:find("Waiting for earlier item", 1, true), "follower status must show waiting")

    assert(Store.take_over(next_writer, F.NEXT, at + 3))
    local inherited = next_writer.chain_by_key[copy.copy_key]
    assert(inherited.state == "exhausted" and inherited.fallback_closed_attempt == 1 and inherited.fallback_order == 2)
    assert(next_writer.night_by_slot[copy.copy_key].status == "waiting")
    assert(next_writer.night_by_slot[copy.copy_key].order == 2)

    Store.on_loot_opened(next_writer, "Bough boss", {bough_drop}, at + 4)
    for step = 1, 3 do
        local _, _, _, chain_open = Store.tick(next_writer, at + 4 + step * Store.CLAIM_WINDOW_SECONDS)
        assert(not chain_open, "handoff reopened blocked fallback on tick " .. step)
        assert(not next_writer.claim_window or next_writer.claim_window.status == "closed")
    end
    assert(#copy_events(next_writer, "claims", copy.copy_key) == 0)
    assert(#copy_events(next_writer, "award", copy.copy_key) == 0)

    Store.on_roster_update(next_writer, {
        {name = F.A, online = true}, {name = F.B, online = true}, {name = F.ML, online = true}, {name = F.NEXT, online = true},
    }, at + 100)
    assert(next_writer.night_by_slot[ring_slot].status == "give_to" and next_writer.night_by_slot[ring_slot].winner == F.ML)
    assert(next_writer.night_by_slot[copy.copy_key].status == "waiting")
    assert(#copy_events(next_writer, "award", copy.copy_key) == 0)

    local given = assert(Store.on_item_given(next_writer, {
        item_id = 9001, slot_key = ring_slot, name = "Synthetic Prized Ring", to = F.ML, how = "master_loot",
    }, at + 110))
    assert(#given.awards_to_send == 1 and given.awards_to_send[1].slot_key == copy.copy_key)
    local claims = copy_events(next_writer, "claims", copy.copy_key)
    local awards = copy_events(next_writer, "award", copy.copy_key)
    assert(#claims == 1 and claims[1].revision == 1 and claims[1].seq < awards[1].seq)
    local kept_reason = nil
    for _, entry in ipairs(claims[1].entries) do
        if entry.name == F.ML then kept_reason = entry.reason end
    end
    assert(kept_reason == reason, "saved claim reason lost across CS handoff")
    assert(#awards == 1 and awards[1].winner == F.NEXT and awards[1].order == 2 and awards[1].boss == "Bough boss")
    assert(inherited.state == "awarded" and inherited.route == "fallback" and next_writer.chain_walk.active_copy == nil)

    Store.tick(next_writer, at + 120)
    F.deliver(Store, next_writer, inherited, F.NEXT, at + 121)
    assert(inherited.state == "delivered")
    assert(#copy_events(next_writer, "claims", copy.copy_key) == 1)
    assert(#copy_events(next_writer, "award", copy.copy_key) == 1)
end)

test("blocked fallback Bough handoff preserves custody and holds when evidence is missing", function()
    local old, ring_slot, ring_award, copy, bough_drop, at = setup_blocked_fallback("Creature-bough-cust-ho", {custody = true, interested_count = 1})
    close_blocked(old, copy, at)

    local next_writer = F.state(Store, F.NEXT, old.data, nil, true)
    Store.on_remote_presence(next_writer, {addon_version = old.addon_version, has_data = true}, F.ML, at + 2)
    deliver_award_packet(next_writer, ring_award, F.ML, "ring-cust")
    assert(Store.on_chain_status(next_writer, F.packet(Bus, "CS", Store.chain_status(old), F.ML), F.ML, at + 2))
    assert(Store.take_over(next_writer, F.NEXT, at + 3))
    local inherited = next_writer.chain_by_key[copy.copy_key]
    assert(inherited.custody == true and inherited.custody_local == false)
    assert(next(Store.chain_custody_counts(next_writer)) == nil)
    assert(not Store.chain_give_allowed(next_writer, next_writer.night_by_slot[copy.copy_key]))
    local given = assert(Store.on_item_given(next_writer, {
        item_id = 9001, slot_key = ring_slot, name = "Synthetic Prized Ring", to = F.ML, how = "master_loot",
    }, at + 4))
    assert(#given.awards_to_send == 1 and given.awards_to_send[1].winner == F.NEXT and given.awards_to_send[1].order == 2)
    assert(inherited.custody == true and inherited.custody_local == false)
    assert(not Store.chain_give_allowed(next_writer, next_writer.night_by_slot[copy.copy_key]))

    local missing_ring = F.takeover(Store, Bus, old, at + 3, true)
    local held = missing_ring.chain_by_key[copy.copy_key]
    local handoff = F.events(missing_ring, "handoff")[1]
    assert(held.state == "held" and missing_ring.chain_walk.active_copy == nil)
    assert(held.custody == true and held.custody_local == false)
    assert(handoff.chain_status.copies[1].state == "held" and handoff.chain_status.active_copy == nil)
    assert(missing_ring.chain_notice_text == Store.CHAIN_LOST_TEXT)
    Store.tick(missing_ring, at + 4)
    assert(not missing_ring.claim_window and #copy_events(missing_ring, "award", copy.copy_key) == 0)

    local old2, ring_slot2, ring_award2, copy2, bough_drop2, at2 = setup_blocked_fallback("Creature-bough-noclaims")
    close_blocked(old2, copy2, at2)

    local missing_claims = F.state(Store, F.NEXT, old2.data, nil, true)
    Store.on_remote_presence(missing_claims, {addon_version = old2.addon_version, has_data = true}, F.ML, at2 + 2)
    deliver_award_packet(missing_claims, ring_award2, F.ML, "ring2")
    local stripped = F.packet(Bus, "CS", Store.chain_status(old2), F.ML)
    stripped.fallback_claims, stripped.fallback_entries = nil, nil
    assert(Store.on_chain_status(missing_claims, stripped, F.ML, at2 + 2))
    assert(Store.take_over(missing_claims, F.NEXT, at2 + 3))
    local held2 = missing_claims.chain_by_key[copy2.copy_key]
    assert(held2.state == "held" and missing_claims.chain_walk.active_copy == nil)
    Store.on_loot_opened(missing_claims, "Bough boss", {bough_drop2}, at2 + 4)
    Store.tick(missing_claims, at2 + 4)
    assert(not missing_claims.claim_window and #copy_events(missing_claims, "award", copy2.copy_key) == 0)

    local stale_writer = F.state(Store, F.NEXT, old2.data, nil, true)
    Store.on_remote_presence(stale_writer, {addon_version = old2.addon_version, has_data = true}, F.ML, at2 + 2)
    deliver_award_packet(stale_writer, ring_award2, F.ML, "ring3")
    assert(Store.on_chain_status(stale_writer, F.packet(Bus, "CS", Store.chain_status(old2), F.ML), F.ML, at2 + 2))
    assert(Store.on_remote_award(stale_writer, {
        slot_key = copy2.copy_key, item_id = F.ITEM, name = copy2.name, boss = "Bough boss",
        order = 2, season_id = 3, ledger_revision = 1, winner = F.NEXT, ledger = "prized",
        claimants = {}, passes = {},
    }, F.ML))
    assert(Store.take_over(stale_writer, F.NEXT, at2 + 3))
    assert(stale_writer.chain_by_key[copy2.copy_key].state == "held" and stale_writer.chain_walk.active_copy == nil)
    Store.on_item_given(stale_writer, {
        item_id = 9001, slot_key = ring_slot2, name = "Synthetic Prized Ring", to = F.ML, how = "master_loot",
    }, at2 + 4)
    assert(#copy_events(stale_writer, "award", copy2.copy_key) == 0, "stale CS produced a double award")
end)

test("CS fallback wire compatibility, validation, acked reload, and returning writer", function()
    local normal = on_corpse()
    local normal_chunks = Bus.encode_chain("CS", Store.chain_status(normal), "norm")
    assert(#normal_chunks >= 1)
    local plain_body = ""
    for _, ch in ipairs(normal_chunks) do plain_body = plain_body .. ch:match("^[^|]+|[^|]+|[^|]+|(.*)$") end
    local pipe_count = 0
    for _ in plain_body:gmatch("|") do pipe_count = pipe_count + 1 end
    assert(pipe_count == 12, "normal CS must stay 13 pipe fields")
    local legacy_body = plain_body:gsub("^(CS|[^|]*|[^|]*|[^|]*|[^|]*|[^|]*|[^,;]*,[^,;]*,[^,;]*,[^,;]*,[^,;]*,[^,;]*,[^,;]*,[^,;]*,[^,;]*,[^,;]*,[^,;]*),[^|;]*", "%1")
    local legacy_msg = Bus.receive(Bus.new_receiver(), F.ML, Bus.VERSION .. "|leg|1/1|" .. legacy_body)
    assert(legacy_msg and #legacy_msg.copies == 1 and legacy_msg.copies[1].has_loot_list == nil)

    local old, ring_slot, ring_award, copy, _, at = setup_blocked_fallback("Creature-bough-wire")
    close_blocked(old, copy, at)

    local zero_status = Store.chain_status(old)
    zero_status.fallback_entries = {}
    local zero_msg = F.packet(Bus, "CS", zero_status, F.ML)
    assert(zero_msg.fallback_claims and #zero_msg.fallback_claims == 1 and #zero_msg.fallback_entries == 0)

    local follower = F.state(Store, F.NEXT, old.data, nil, true)
    local bad_phase = F.packet(Bus, "CS", Store.chain_status(old), F.ML)
    bad_phase.copies[1].state = "held"
    bad_phase.active_copy = nil
    assert(not Store.on_chain_status(follower, bad_phase, F.ML))
    local bad_order = F.packet(Bus, "CS", Store.chain_status(old), F.ML)
    bad_order.copies[1].fallback_order = 0
    assert(not Store.on_chain_status(follower, bad_order, F.ML))
    bad_order.copies[1].fallback_order = 100001
    assert(not Store.on_chain_status(follower, bad_order, F.ML))
    local bad_closed_by = F.packet(Bus, "CS", Store.chain_status(old), F.ML)
    bad_closed_by.fallback_claims[1].closed_by = "bogus"
    assert(not Store.on_chain_status(follower, bad_closed_by, F.ML))
    local orphan_entry = F.packet(Bus, "CS", Store.chain_status(old), F.ML)
    orphan_entry.fallback_claims = nil
    assert(not Store.on_chain_status(follower, orphan_entry, F.ML))
    local dup_claims = F.packet(Bus, "CS", Store.chain_status(old), F.ML)
    dup_claims.fallback_claims[2] = dup_claims.fallback_claims[1]
    assert(not Store.on_chain_status(follower, dup_claims, F.ML))

    local truncated = plain_body .. "|||only16"
    assert(not Bus.receive(Bus.new_receiver(), F.ML, Bus.VERSION .. "|t16|1/1|" .. truncated))

    local standin = F.state(Store, F.NEXT, old.data, nil, true)
    Store.on_remote_presence(standin, {addon_version = old.addon_version, has_data = true}, F.ML, at + 2)
    Store.on_remote_presence(old, {addon_version = standin.addon_version, has_data = true}, F.NEXT, at + 2)
    deliver_award_packet(standin, ring_award, F.ML, "r-ret")
    assert(Store.on_chain_status(standin, F.packet(Bus, "CS", Store.chain_status(old), F.ML), F.ML, at + 2))
    local h1 = assert(Store.take_over(standin, F.NEXT, at + 3))
    assert(Store.on_remote_handoff(old, {to = h1.to, from = h1.from, at = h1.at}, F.NEXT))
    assert(Store.on_chain_status(old, F.packet(Bus, "CS", Store.chain_status(standin), F.NEXT), F.NEXT, at + 4))
    assert(Store.take_over(old, F.ML, at + 5))
    local prior_claims = #copy_events(old, "claims", copy.copy_key)
    Store.on_item_given(old, {item_id = 9001, slot_key = ring_slot, name = "Synthetic Prized Ring", to = F.ML, how = "master_loot"}, at + 6)
    assert(#copy_events(old, "claims", copy.copy_key) == prior_claims, "returning writer duplicated its own claims event")
    assert(#copy_events(old, "award", copy.copy_key) == 1)

    local acked, ring_slot_a, _, copy_a, _, at_a = setup_blocked_fallback("Creature-bough-ack")
    close_blocked(acked, copy_a, at_a)
    local claims_seq = copy_events(acked, "claims", copy_a.copy_key)[1].seq
    acked.data.acked = {[acked.db.install_id] = claims_seq}
    acked.data.awards = {{
        slot_key = ring_slot_a, item_id = 9001, name = "Synthetic Prized Ring", boss = "Earlier boss",
        order = 1, state = "pending", winner = F.ML, ledger = "prized",
        claimants = {{name = F.ML, claim = "main", group = "qualified main", included = true, reason = ""},
            {name = F.NEXT, claim = "main", group = "qualified main", included = true, reason = ""}},
        passes = {},
    }}
    local reloaded = F.state(Store, F.ML, acked.data, acked.db)
    assert(reloaded.night_by_slot[copy_a.copy_key] and reloaded.night_by_slot[copy_a.copy_key].status == "waiting")
    assert(reloaded.slot_claims[copy_a.copy_key] ~= nil)
    local res = assert(Store.on_item_given(reloaded, {item_id = 9001, slot_key = ring_slot_a, name = "Synthetic Prized Ring", to = F.ML, how = "master_loot"}, at_a + 10))
    assert(#res.awards_to_send == 1 and res.awards_to_send[1].winner == F.NEXT)

    local lost, _, _, copy_l, _, at_l = setup_blocked_fallback("Creature-bough-lost")
    close_blocked(lost, copy_l, at_l)
    lost.data.acked = {[lost.db.install_id] = copy_events(lost, "claims", copy_l.copy_key)[1].seq}
    lost.chain_by_key[copy_l.copy_key].fallback_claims = nil
    local lost_reloaded = F.state(Store, F.ML, lost.data, lost.db)
    assert(lost_reloaded.chain_by_key[copy_l.copy_key].state == "held" and lost_reloaded.chain_walk.active_copy == nil)
    Store.tick(lost_reloaded, at_l + 10)
    assert(not lost_reloaded.claim_window and #copy_events(lost_reloaded, "award", copy_l.copy_key) == 0)
end)

test("unresolved earlier award does not block raid_end and keeps custody without reopening", function()
    local state, ring_slot, _, copy, bough_drop, at = setup_blocked_fallback("Creature-bough-end", {second_copy = true})
    local second = state.chain_walk.copies[2]
    close_blocked(state, copy, at)
    assert(copy.state == "exhausted" and second.state == "seen")

    assert(Store.end_raid_reassign_offline(state, at + 5))
    Store.tick(state, at + 5)
    assert(state.chain_walk.ended == true, "unresolved earlier award blocked raid_end")
    local ends = F.events(state, "raid_end")
    assert(#ends == 1 and ends[1].final_rseq == ends[1].rseq and #ends[1].copies == 2)
    assert(copy.state == "held" and second.state == "held" and state.chain_walk.active_copy == nil)
    assert(not state.claim_window or state.claim_window.status == "closed")
    assert(#copy_events(state, "claims", copy.copy_key) == 1)
    assert(#copy_events(state, "award", copy.copy_key) == 0)
    assert(#copy_events(state, "chain_start", second.copy_key) == 0)

    Store.on_item_given(state, {item_id = 9001, slot_key = ring_slot, name = "Synthetic Prized Ring", to = F.ML, how = "master_loot"}, at + 10)
    assert(#copy_events(state, "claims", copy.copy_key) == 1)
    assert(#copy_events(state, "award", copy.copy_key) == 0, "post-end delivery emitted a fallback award")

    Store.on_loot_opened(state, "Bough boss", {bough_drop}, at + 15)
    Store.tick(state, at + 15)
    local reloaded = F.state(Store, F.ML, state.data, state.db)
    Store.tick(reloaded, at + 20)
    assert(not reloaded.claim_window and #F.events(reloaded, "raid_end") == 1)
    assert(#copy_events(reloaded, "award", copy.copy_key) == 0)

    local cust, _, _, c_copy, _, c_at = setup_blocked_fallback("Creature-bough-end-cust", {custody = true, interested_count = 1})
    close_blocked(cust, c_copy, c_at)
    assert(Store.end_raid_reassign_offline(cust, c_at + 5))
    Store.tick(cust, c_at + 5)
    local c_end = assert(F.events(cust, "raid_end")[1])
    assert(c_copy.state == "held" and c_copy.custody == true and c_copy.custody_local == true)
    assert(Store.chain_custody_counts(cust)[F.ITEM] == 1)
    assert(not Store.chain_give_allowed(cust, cust.night_by_slot[c_copy.copy_key]))
    local c_reloaded = F.state(Store, F.ML, cust.data, cust.db)
    assert(Store.chain_custody_counts(c_reloaded)[F.ITEM] == 1)
    assert(c_reloaded.active_batch[1] and c_reloaded.active_batch[1].slot_key == c_copy.copy_key)
    local trade = assert(Store.on_item_given(c_reloaded, {item_id = F.ITEM, name = c_copy.name, to = F.NEXT, how = "trade"}, c_at + 10))
    assert(trade.event and trade.event.rseq == c_end.final_rseq + 1 and trade.event.copy_key == c_copy.copy_key)
    assert(c_reloaded.chain_by_key[c_copy.copy_key].state == "held")

    local leave, _, _, l_copy, _, l_at = setup_blocked_fallback("Creature-bough-leave", {second_copy = true})
    close_blocked(leave, l_copy, l_at)
    Store.sync_role(leave, {in_raid = false}, l_at + 5)
    assert(leave.chain_walk.ended == true and #F.events(leave, "raid_end") == 1)
    assert(l_copy.state == "held" and leave.night_by_slot[l_copy.copy_key].no_ledger == true)
    local queued = leave.chain_walk.copies[2]
    assert(queued.state == "held", "leaving the raid did not hold the queued Bough")
    assert(leave.night_by_slot[queued.copy_key].no_ledger == true)
    assert(#copy_events(leave, "chain_start", queued.copy_key) == 0)

    local offline = F.state(Store, F.ML, package_with_ledgers(9001))
    local off_ring = "Creature-bough-off-ring:1"
    Store.on_loot_opened(offline, "Earlier boss", {{slot = 1, slot_key = off_ring, item_id = 9001, name = "Synthetic Prized Ring", quality = 4}}, T)
    assert(Store.set_proxy_claim(offline, off_ring, F.NEXT, "main", T + 1))
    assert(Store.close_claim_window(offline, "manual", T + 2))
    Store.on_loot_opened(offline, "Bough boss", {F.drop(1, "Creature-bough-off")}, T + 3)
    Store.tick(offline, T + 3)
    for i = 1, 3 do
        assert(F.accept(Store, offline, T + 3 + i, "pass"))
        Store.tick(offline, T + 3 + i)
    end
    local off_copy = offline.chain_walk.copies[1]
    assert(Store.set_lm_claim(offline, off_copy.copy_key, "main", "", T + 7))
    assert(Store.set_proxy_claim(offline, off_copy.copy_key, F.NEXT, "main", T + 7))
    assert(Store.close_claim_window(offline, "manual", T + 8))
    offline.raid_members[5].online = false
    assert(Store.end_raid_reassign_offline(offline, T + 10))
    Store.tick(offline, T + 10)
    assert(offline.chain_walk.ended == true and off_copy.state == "awarded" and off_copy.winner == F.ML)
end)

local function ledger_snapshot(state)
    local out = {}
    for _, ledger in ipairs(Rule.LEDGERS) do
        local parts = {}
        for _, name in ipairs({F.A, F.B, F.C, F.ML, F.NEXT}) do
            local entry = state.confirmed_ledgers[ledger].by_key[Rule.lower_trim(name)]
            parts[#parts + 1] = name .. "=" .. Rule.credit_fraction(entry.credit) .. "@" .. tostring(entry.turn)
        end
        out[ledger] = table.concat(parts, ",")
    end
    out.rev = state.local_ledger_revision
    return out
end

local function same_ledgers(a, b)
    return a.rev == b.rev and a.ordinary == b.ordinary and a.prized == b.prized and a.offspec == b.offspec
end

local function clone_table(value)
    if type(value) ~= "table" then return value end
    local copy = {}
    for k, v in pairs(value) do copy[k] = clone_table(v) end
    return copy
end

test("closed-season precursor skips the chain walk and uses the normal officer conflict path across reload and reopen", function()
    for _, mapping in ipairs({
        {label = "by item_id", entry = {item_id = F.ITEM, season_id = 2}},
        {label = "by name", entry = {name = "Twisted Bough of the World Tree", season_id = 2}},
    }) do
        local data = package_with_ledgers(9001)
        data.item_seasons = {mapping.entry, {item_id = 9001, season_id = 3}}
        local state = F.state(Store, F.ML, data)
        local before = ledger_snapshot(state)
        local drop = F.drop(1, "Creature-closed")
        local ring = {slot = 2, slot_key = "Creature-closed:2", item_id = 9001, name = "Synthetic Prized Ring", quality = 4}

        Store.on_loot_opened(state, "Synthetic boss", {drop, ring}, T)
        Store.tick(state, T)
        assert(not Store.chain_active_offer(state), mapping.label .. ": closed-season precursor started a list offer")
        assert(#state.chain_walk.copies == 0, mapping.label .. ": closed-season precursor entered chain_walk.copies")
        assert(#F.events(state, "chain_start") == 0, mapping.label .. ": emitted chain_start")
        assert(#F.events(state, "chain_offer") == 0, mapping.label .. ": emitted chain_offer")
        assert(#F.events(state, "chain_exhausted") == 0, mapping.label .. ": emitted chain_exhausted")
        assert(not Store.is_active_item(state, drop.slot_key), mapping.label .. ": Give active during open window")

        state = F.state(Store, F.ML, data, state.db)
        Store.tick(state, T + 5)
        assert(not Store.chain_active_offer(state), mapping.label .. ": reload started a list offer")
        local seen_before_reopen = #F.events(state, "loot_seen")
        Store.on_loot_opened(state, "Synthetic boss", {drop, ring}, T + 6)
        assert(#F.events(state, "loot_seen") == seen_before_reopen, mapping.label .. ": reopen duplicated loot_seen")
        assert(Store.set_proxy_claim(state, drop.slot_key, F.A, "main", T + 7))
        assert(Store.set_proxy_claim(state, drop.slot_key, F.B, "main", T + 7))
        assert(Store.set_proxy_claim(state, ring.slot_key, F.A, "main", T + 7))
        local closed = assert(Store.close_claim_window(state, "manual", T + 8))

        local rec = assert(state.night_by_slot[drop.slot_key], mapping.label .. ": missing closed-season record")
        assert(rec.closed_season == true, mapping.label .. ": record not marked closed_season")
        assert(rec.status == "no_claims" and rec.unclaimed == false, mapping.label .. ": unexpected status " .. tostring(rec.status))
        assert(rec.winner == nil and rec.ledger == nil, mapping.label .. ": closed-season precursor picked a winner")
        assert(not Store.is_active_item(state, drop.slot_key), mapping.label .. ": Give allowed for closed-season precursor")
        assert(not Store.chain_give_allowed(state, rec), mapping.label .. ": chain_give_allowed for closed-season precursor")
        assert(#Store.trade_recipients(state, drop.slot_key, T + 9) == 0, mapping.label .. ": unclaimed trade allowed")
        assert(state.night_by_slot[ring.slot_key].status == "give_to" and state.night_by_slot[ring.slot_key].winner == F.A,
            mapping.label .. ": open-season ring blocked by closed-season precursor")

        local bough_awards = copy_events(state, "award", drop.slot_key)
        assert(#bough_awards == 1 and bough_awards[1].winner == nil and bough_awards[1].ledger == nil and bough_awards[1].chain == nil,
            mapping.label .. ": expected one winnerless normal award event")
        assert(same_ledgers(before, ledger_snapshot(state)), mapping.label .. ": ledgers changed on closed-season award")

        local follower = F.state(Store, F.NEXT, package_with_ledgers(9001), nil, true)
        deliver_award_packet(follower, bough_awards[1], F.ML, "c-" .. mapping.label, true)
        local frec = follower.night_by_slot[drop.slot_key]
        assert(frec and frec.closed_season == true and frec.status == "no_claims" and frec.unclaimed == false,
            mapping.label .. ": follower missed closed-season state")

        local reopened = Store.on_loot_opened(state, "Synthetic boss", {drop}, T + 10)
        Store.tick(state, T + 10)
        assert(reopened.new_count == 0 and #copy_events(state, "award", drop.slot_key) == 1,
            mapping.label .. ": reopen after close emitted another award")
        assert(not Store.chain_active_offer(state) and #F.events(state, "chain_offer") == 0,
            mapping.label .. ": reopen after close started an offer")

        local reloaded = F.state(Store, F.ML, data, state.db)
        Store.tick(reloaded, T + 11)
        assert(reloaded.night_by_slot[drop.slot_key].closed_season == true and reloaded.night_by_slot[drop.slot_key].status == "no_claims",
            mapping.label .. ": reload lost closed-season state")
        Store.on_loot_opened(reloaded, "Synthetic boss", {drop}, T + 12)
        assert(#copy_events(reloaded, "award", drop.slot_key) == 1,
            mapping.label .. ": reopen after unacked reload emitted another award")

        local acked_data = package_with_ledgers(9001)
        acked_data.item_seasons = data.item_seasons
        acked_data.acked = {[reloaded.db.install_id] = reloaded.db.next_seq - 1}
        acked_data.awards = {{
            slot_key = drop.slot_key, item_id = F.ITEM, name = drop.name, boss = "Synthetic boss",
            order = bough_awards[1].order, winner = nil, ledger = nil, state = "conflict",
        }}
        local acked = F.state(Store, F.ML, acked_data, clone_table(reloaded.db))
        assert(acked.night_by_slot[drop.slot_key].closed_season == true and acked.night_by_slot[drop.slot_key].status == "no_claims",
            mapping.label .. ": acked conflict reload lost closed-season state")
        local awards_before_acked_reopen = #copy_events(acked, "award", drop.slot_key)
        Store.on_loot_opened(acked, "Synthetic boss", {drop}, T + 13)
        assert(#copy_events(acked, "award", drop.slot_key) == awards_before_acked_reopen,
            mapping.label .. ": reopen after acked reload emitted duplicate award")

        local given = assert(Store.on_item_given(reloaded, {
            item_id = F.ITEM, name = drop.name, to = F.B, how = "master_loot", slot_key = drop.slot_key,
        }, T + 14))
        assert(given.event and given.event.rseq and given.event.copy_key == nil and given.event.to == F.B,
            mapping.label .. ": missing sequenced physical receipt")
        assert(reloaded.night_by_slot[drop.slot_key].status == "no_claims" and reloaded.night_by_slot[drop.slot_key].actual_recipient == F.B,
            mapping.label .. ": manual delivery marked wrong_recipient")
        assert(not reloaded.chain_notice_text, mapping.label .. ": unexpected chain unmatched-receipt notice")
        assert(same_ledgers(before, ledger_snapshot(reloaded)), mapping.label .. ": ledgers changed on manual delivery")

        local after_give = F.state(Store, F.ML, data, reloaded.db)
        assert(after_give.night_by_slot[drop.slot_key].actual_recipient == F.B and after_give.night_by_slot[drop.slot_key].closed_season == true,
            mapping.label .. ": reload lost manual recipient")
        assert(#F.events(after_give, "chain_start") == 0 and #F.events(after_give, "chain_offer") == 0 and #F.events(after_give, "chain_exhausted") == 0,
            mapping.label .. ": chain events appeared for closed-season precursor")
        assert(closed.close_msg ~= nil)
    end
end)

test("open-season and unmapped precursors still run the chain walk alongside a closed-season precursor", function()
    for _, seasons in ipairs({
        {{item_id = F.ITEM, season_id = 3}},
        {{item_id = 9001, season_id = 2}},
    }) do
        local data = F.package()
        data.item_seasons = seasons
        local state = on_corpse({F.drop(1, "Creature-open")}, data)
        local offer = Store.chain_active_offer(state)
        assert(offer and offer.main == F.A, "expected normal chain offer")
    end

    local dual = package_with_ledgers()
    dual.prized = {F.ITEM, 266999}
    dual.item_seasons = {{item_id = F.ITEM, season_id = 2}, {item_id = 266999, season_id = 3}}
    dual.chains[2] = {
        id = 2, name = "Synthetic Second Chain", version = 1, precursor_id = 266999,
        possession_ids = {266999}, candidates = dual.chains[1].candidates,
    }
    local state = F.state(Store, F.ML, dual)
    local closed_drop = F.drop(1, "Creature-dual")
    local open_drop = {slot = 2, slot_key = "Creature-dual:2", source_guid = "Creature-dual",
        item_id = 266999, name = "Synthetic Open Precursor", quality = 4}
    Store.on_loot_opened(state, "Dual boss", {closed_drop, open_drop}, T)
    assert(Store.close_claim_window(state, "manual", T + 1))
    Store.tick(state, T + 1)
    assert(state.night_by_slot[closed_drop.slot_key].closed_season == true, "closed precursor not marked closed_season")
    local offer, copy = Store.chain_active_offer(state)
    assert(offer and copy and copy.item_id == 266999 and offer.main == F.A, "open precursor did not run its chain walk")
end)

test("closed-season mapping added on reload, fallback or handoff preempts an active chain copy", function()
    local open_state = on_corpse({F.drop(1, "Creature-mid")})
    local _, open_copy = Store.chain_active_offer(open_state)
    assert(open_copy and open_copy.state == "open")
    local closed_data = F.package()
    closed_data.item_seasons = {{item_id = F.ITEM, season_id = 2}}

    local reloaded = F.state(Store, F.ML, closed_data, open_state.db)
    local rcopy = reloaded.chain_by_key[open_copy.copy_key]
    assert(rcopy and rcopy.state == "held" and not Store.chain_active_offer(reloaded) and not reloaded.chain_send_offer,
        "reload did not hold active offer for closed-season precursor")
    assert(reloaded.night_by_slot[open_copy.copy_key].closed_season == true and reloaded.night_by_slot[open_copy.copy_key].status == "no_claims")
    local awards_before = #F.events(reloaded, "award")
    Store.tick(reloaded, T + 120)
    assert(#F.events(reloaded, "award") == awards_before and #F.events(reloaded, "chain_timeout") == 0,
        "tick finalized a closed-season offer after reload")
    local reopened = Store.on_loot_opened(reloaded, "Synthetic boss", {F.drop(1, "Creature-mid")}, T + 121)
    assert(reopened.new_count == 0 and not reloaded.night_by_slot["Creature-mid:1"],
        "reopen created a duplicate ordinary slot for an already-held closed-season copy")
    local given = assert(Store.on_item_given(reloaded, {item_id = F.ITEM, name = rcopy.name, to = F.B, how = "master_loot"}, T + 122))
    assert(given.event and given.event.copy_key == open_copy.copy_key and reloaded.chain_walk.holders[1].m2 == true,
        "manual delivery after reload did not keep copy receipt and holder")

    local awarded = on_corpse({F.drop(1, "Creature-awarded")})
    assert(F.accept(Store, awarded, T + 1, "keep"))
    Store.tick(awarded, T + 1)
    local acopy = awarded.chain_walk.copies[1]
    assert(acopy.state == "awarded")
    local awarded_reloaded = F.state(Store, F.ML, closed_data, awarded.db)
    assert(not Store.is_active_item(awarded_reloaded, acopy.copy_key) and not Store.chain_give_allowed(awarded_reloaded, awarded_reloaded.night_by_slot[acopy.copy_key]),
        "Give stayed allowed on an awarded closed-season copy after reload")
    awarded_reloaded.raid_members = {{name = F.B, online = true}, {name = F.ML, online = true}}
    Store.tick(awarded_reloaded, T + 20)
    assert(#F.events(awarded_reloaded, "chain_fail") == 0, "chain_fail emitted for closed-season awarded copy")

    local blocked, ring_slot, _, fcopy, _, at = setup_blocked_fallback("Creature-closed-fb")
    close_blocked(blocked, fcopy, at)
    local fb_data = package_with_ledgers(9001)
    fb_data.item_seasons = {{item_id = F.ITEM, season_id = 2}, {item_id = 9001, season_id = 3}}
    local fb_reloaded = F.state(Store, F.ML, fb_data, blocked.db)
    assert(fb_reloaded.chain_by_key[fcopy.copy_key].state == "held", "blocked fallback copy was not held on reload")
    Store.on_item_given(fb_reloaded, {item_id = 9001, slot_key = ring_slot, name = "Synthetic Prized Ring", to = F.ML, how = "master_loot"}, at + 10)
    Store.tick(fb_reloaded, at + 10)
    assert(#copy_events(fb_reloaded, "award", fcopy.copy_key) == 0, "clearing earlier ring emitted a fallback award for closed-season precursor")

    local stale = on_corpse({F.drop(1, "Creature-ho")})
    local _, stale_copy = Store.chain_active_offer(stale)
    local next_writer = F.state(Store, F.NEXT, closed_data, nil, true)
    Store.on_remote_presence(next_writer, {addon_version = stale.addon_version, has_data = true, install_id = stale.db.install_id}, F.ML, T + 2)
    assert(Store.on_chain_status(next_writer, F.packet(Bus, "CS", Store.chain_status(stale), F.ML), F.ML, T + 2))
    local handoff = assert(Store.take_over(next_writer, F.NEXT, T + 3))
    Store.tick(next_writer, T + 3)
    assert(next_writer.chain_by_key[stale_copy.copy_key].state == "held" and not Store.chain_active_offer(next_writer),
        "handoff renewed a closed-season offer")
    assert(handoff.chain_status.active_copy == nil and handoff.chain_status.copies[1].state == "held",
        "handoff chain_status did not hold the closed-season copy")

    local stale_no_cs = on_corpse({F.drop(1, "Creature-nocs")})
    local next_no_cs = F.state(Store, F.NEXT, closed_data, nil, true)
    Store.on_remote_presence(next_no_cs, {addon_version = stale_no_cs.addon_version, has_data = true, install_id = stale_no_cs.db.install_id}, F.ML, T + 2)
    local ignored = Store.on_chain_offer(next_no_cs, F.packet(Bus, "CO", stale_no_cs.chain_send_offer, F.ML), F.ML, T + 2)
    assert(ignored == false, "stand-in accepted CO for a closed-season precursor")
end)

if arg[1] then assert(count >= 1, "Expected at least one legendary test matching filter: " .. arg[1]) end
assert(count >= 1, "Expected at least one legendary test to run")
