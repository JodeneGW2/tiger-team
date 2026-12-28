#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/.."

# On the hosted runner, each long suite runs beside the short source checks.
# The package check runs both ZIP clients in its own temporary directory. The
# other suites only read the source checkout.
failed=0
run() {
    "$@" || {
        status=$?
        if [ "${GITHUB_ACTIONS:-}" != true ]; then exit "$status"; fi
        printf '::error::Failed (%s) %s\n' "$status" "$*" >&2
        failed=1
    }
}

package_checks() {
    run sh addon/test/package.test.sh
}
raid_simulation() {
    run lua addon/test/qa/run.lua 713941 120
    run sh addon/test/qa-controls.sh
}
# The client suite also runs the seeded "sim:" cases for drags, layouts and Sure? buttons (seed 713941).
client_suite() {
    run lua addon/test/client.test.lua addon/TigerQuartermaster
}
# Seeded stress cases (seed 713941): reloads, late chunks, clocks, huge values, and the "sim:" cases for
# late joiners over a reload and for an unsynced or corrupt Data.lua.
stress_suite() {
    run lua addon/test/stress.test.lua addon/TigerQuartermaster
}
# The loot sim: the oracle, the bot and this addon must give the same results.
loot_simulation() {
    run npm run test:loot
}

suites='package_checks raid_simulation client_suite stress_suite loot_simulation'
pids=
if [ "${GITHUB_ACTIONS:-}" = true ]; then
    logs=$(mktemp -d)
    trap 'rm -rf "$logs"' EXIT
    trap 'kill $pids 2>/dev/null || true; exit 1' HUP INT TERM
    for suite in $suites; do
        ( "$suite"; exit "$failed" ) >"$logs/$suite" 2>&1 &
        pids="$pids $!"
    done
fi

for file in addon/check.sh addon/test/check-orchestration.test.sh addon/test/client-filter.test.sh addon/package.sh addon/test/package.test.sh addon/test/qa-mutations.sh addon/test/qa-controls.sh addon/test/qa/nightly.test.sh .github/scripts/qa-step.sh addon/test/legendary-save.test.sh addon/test/*-roundtrip.test.sh; do
    run sh -n "$file"
done
run sh addon/test/check-orchestration.test.sh
run sh addon/test/client-filter.test.sh
run luac -p addon/TigerQuartermaster/*.lua addon/TigerQuartermaster/Libs/*/*.lua addon/test/*.lua addon/test/qa/*.lua
if [ -f .luacheckrc ] && luacheck_bin=$(command -v luacheck 2>/dev/null); then
    run "$luacheck_bin" --no-cache --config .luacheckrc addon/TigerQuartermaster
fi
run lua addon/test/manifest.test.lua addon/TigerQuartermaster
run lua addon/test/restricted-values.test.lua addon/TigerQuartermaster
run lua addon/test/qa-live.test.lua
run lua addon/test/qa-pending-delivery.test.lua
run sh addon/test/qa-mutations.sh
run lua addon/test/legendary.test.lua
run sh addon/test/legendary-save.test.sh
run sh addon/test/legendary-vectors-roundtrip.test.sh
run lua addon/test/rule.test.lua
run lua addon/test/store.test.lua
run lua addon/test/crafts.test.lua
run lua addon/test/talents.test.lua
run lua addon/test/gear.test.lua
run lua addon/test/workorders.test.lua
run lua addon/test/calendar.test.lua
run lua addon/test/ledger.test.lua
run lua addon/test/strategy.test.lua
run lua addon/test/strategyedit.test.lua
run lua addon/test/raidtools.test.lua
run lua addon/test/totems.test.lua
run lua addon/test/ordergossip.test.lua addon/TigerQuartermaster
run lua addon/test/syncbus.test.lua --old-reader
run lua addon/test/design-source.test.lua
run node scripts/build-loot-guide.ts --check

if [ -z "$pids" ]; then
    for suite in $suites; do "$suite"; done
else
    set -- $pids
    for suite in $suites; do
        wait "$1" || failed=1
        shift
        pids="$*"
        echo "::group::$suite"
        cat "$logs/$suite"
        echo "::endgroup::"
    done
    trap - HUP INT TERM
fi
exit "$failed"
