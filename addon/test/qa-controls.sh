#!/bin/sh
# A control must fail at the expected check. A crash cannot satisfy this test.
set -eu
cd "$(dirname "$0")/../.."
log=$(mktemp)
trap 'rm -f "$log"' EXIT
trap 'exit 1' HUP INT TERM
check_fault() {
    if lua addon/test/qa/run.lua 713941 45 --no-shrink --perf-runs 1 --control "$1" >"$log" 2>&1; then
        echo "The simulator missed $1" >&2
        exit 1
    fi
    if ! grep -Fq "$2" "$log" || ! grep -Fq 'FAIL qa seed=713941 steps=45 failures=1' "$log"; then
        cat "$log" >&2
        exit 1
    fi
    echo "Detected $1"
}
check_fault secret_leak 'secret_leak:visible_text'
check_fault bad_text 'bad_text:SetText'
check_fault double_given 'duplicate_given_outbox:'
check_fault credit_drift 'credit_conservation_violated:'
check_fault wrong_recipient 'credit_conservation_violated:'
check_fault channel_spoof 'RAID-channel claim must be rejected'
check_fault frame_leak 'BUDGET raid40_idle_tick: frames='
check_fault alloc_spike 'BUDGET raid40_idle_tick: alloc='
check_fault retained_leak 'BUDGET raid40_idle_tick: retained='
check_fault ui_thrash 'BUDGET raid40_idle_tick: ui_ops='

# An empty run cannot be a successful check.
reject() {
    if lua addon/test/qa/run.lua "$@" >"$log" 2>&1; then
        echo "The runner accepted invalid arguments: $*" >&2
        exit 1
    fi
    grep -Fq 'Invalid QA arguments' "$log" || { cat "$log" >&2; exit 1; }
}
reject --perf-only --scenario missing
reject --perf-only --perf-runs 0
reject 713941 0 --sim-only
reject 713941 1.5 --sim-only
reject --sim-only --stop-at 0
reject --sim-only --perf-only
reject --control frame_leak --scenario raid40_boss_combat

# A short failure must keep the original step and cause when replayed.
if lua addon/test/qa/run.lua 713941 30 --control double_given >"$log" 2>&1; then exit 1; fi
grep -Fq 'REPLAY lua addon/test/qa/run.lua 713941 30 --profile raid40_full --stop-at 2 --sim-only --control double_given' "$log"
grep -Fq 'SHRINK 2 -> 1' "$log"
if lua addon/test/qa/run.lua 713941 30 --profile raid40_full --stop-at 2 --sim-only --control double_given --no-shrink >"$log" 2>&1; then exit 1; fi
grep -Fq 'step=2/2' "$log"
grep -Fq 'duplicate_given_outbox:' "$log"

lua - <<'LUA'
local world = dofile("addon/test/qa/world.lua")
local h = world.boot_raid({})
h:boot_ready()
h:set_restricted(false)
local outbox = h.api.TigerQuartermasterDB.outbox
for _, value in ipairs({world.SECRET_STR, world.SECRET_NUM, world.SECRET_PROXY}) do
    assert(#h:collect_errors() == 0)
    outbox[#outbox + 1] = {nested = {value}}
    assert(h:collect_errors()[1] == "secret_leak:outbox")
    outbox[#outbox] = nil
end

local perf = dofile("addon/test/qa/perf.lua")
for _, scenario in ipairs(perf.SCENARIOS) do
    if scenario.name == "ui_crafts_60c_search_scroll" then
        for _, action in ipairs({"craft_query", "craft_scroll"}) do
            local ctx = scenario.setup()
            local app = ctx.h.ns.app
            local original = app.handle_action
            app.handle_action = function(kind, ...)
                if kind ~= action then return original(kind, ...) end
            end
            local ok, err = pcall(scenario.work, ctx)
            local expected = action == "craft_query" and "craft search did not show" or "craft scroll did not move"
            assert(not ok and err:find(expected, 1, true), action)
        end
    end
end
LUA
