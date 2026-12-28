-- Seed 1000088, combat_lockdown_packets, steps 272 and 318: a raider who left and returns revives an
-- earlier no-winner item. It holds the next item on the same ledger until the loot master delivers it.
-- Run from the repository root: lua addon/test/qa-pending-delivery.test.lua
local S = dofile("addon/test/qa/sim.lua")

local function loot_cycle(idx, claims, leaver_pos)
    return {
        idx = idx, op = "loot_cycle", corpse_id = idx,
        item_id = 19137, item_name = "Onslaught Girdle", prized = true,
        lm_choice = "pass", claims = claims, leaver_pos = leaver_pos,
        spoof_who = 38, late_joiner = 40,
        reload_mid_claim = false, reload_after_give = false,
    }
end

local function claim(who, choice)
    return {who = who, choice = choice, delay = 0, dups = 1}
end

local plan = S.generate_plan(1000088, 2, "combat_lockdown_packets")
plan.actions = {
    loot_cycle(10, {claim(7, "main"), claim(12, "pass")}, 1),
    loot_cycle(11, {claim(7, "main"), claim(18, "main")}, nil),
}

local fixed = S.execute(plan)
assert(fixed.ok, "the loot master hands over the pending item first: " .. tostring(fixed.err))

local stale = S.execute(plan, {control = "stale_pending"})
assert(not stale.ok and stale.failing_step == 11, "an undelivered pending item must fail step 11")
assert(stale.err:find("winner mismatch got=nil expected=", 1, true), "the held item has no winner: " .. tostring(stale.err))
print("PASS pending delivery")
