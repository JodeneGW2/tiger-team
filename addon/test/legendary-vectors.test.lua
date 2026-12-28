local F = dofile("addon/test/legendary-fixture.lua")
local Store = dofile("addon/TigerQuartermaster/Store.lua")
local vectors = assert(loadfile(assert(arg[1], "path to generated vectors")))()
local holds, offers, passes, winners = 0, 0, 0, 0

local function replay(vector)
    local now = F.NOW
    local state = F.state(Store, F.ML, F.package(vector.members))
    state.raid_members = vector.roster
    local declined, slots = {}, {}
    for _, id in ipairs(vector.declined) do declined[id] = true end
    for _, member in ipairs(vector.members) do
        for _, id in ipairs(vector.possession) do
            if member.member_id == id then
                Store.on_remote_presence(state, {addon_version = "0.14.16", possession = {"1"}}, member.main, now)
            end
        end
    end
    for i, slot in ipairs(vector.slots) do slots[i] = F.drop(slot, vector.source, vector.lootable) end
    Store.on_loot_opened(state, "Synthetic boss", slots, now)
    Store.tick(state, now)
    if vector.held then
        assert(state.chain_notice_text and #state.chain_walk.copies == 0 and not state.claim_window, "hold")
        holds = holds + 1
        return
    end
    assert(#state.chain_walk.copies == #vector.expected, "copy count")
    for i, expectation in ipairs(vector.expected) do
        local copy = state.chain_walk.copies[i]
        assert(copy.copy_key == expectation.key, "copy key")
        local answered = {}
        for _, expected_offered in ipairs(expectation.offers) do
            local offer, current = Store.chain_active_offer(state)
            assert(offer and current == copy and offer.member_id == expected_offered, "offer")
            offers = offers + 1
            now = now + 1
            local pass = declined[offer.member_id]
            assert(F.accept(Store, state, now, pass and "pass" or "keep"), "reply")
            if pass then
                answered[#answered + 1] = offer.member_id
                passes = passes + 1
            end
            Store.tick(state, now)
        end
        assert(table.concat(answered, ",") == table.concat(expectation.passes, ","), "passes")
        assert((copy.winner_member_id or "") == expectation.winner and copy.state == expectation.state, "winner or exhaustion")
        if copy.state == "exhausted" then
            assert(state.claim_window and state.claim_window.items_by_slot[copy.copy_key], "fallback")
            now = now + 30
        else
            winners = winners + 1
            now = now + 1
        end
        Store.tick(state, now)
    end
end

for _, vector in ipairs(vectors) do
    local ok, err = pcall(replay, vector)
    assert(ok, string.format("seed %d: %s", vector.seed, tostring(err)))
end
print(string.format("%d seeds, %d holds, %d offers, %d passes, %d winners", #vectors, holds, offers, passes, winners))
