#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."

out=$(mktemp)
trap 'rm -f "$out"' EXIT

if lua addon/test/client.test.lua addon/TigerQuartermaster filter "never-matches-anything-xyz" >"$out" 2>&1; then
    echo "expected non-zero exit for non-matching client.test.lua filter" >&2
    cat "$out" >&2
    exit 1
fi
grep -Fq "Expected at least one client test matching filter" "$out"

lua addon/test/client.test.lua addon/TigerQuartermaster filter "status refreshes its time left" >"$out" 2>&1
grep -Fq "1 client/UI integration tests passed" "$out"

if lua addon/test/legendary.test.lua "never-matches-anything-xyz" >"$out" 2>&1; then
    echo "expected non-zero exit for non-matching legendary.test.lua filter" >&2
    cat "$out" >&2
    exit 1
fi
grep -Fq "Expected at least one legendary test matching filter" "$out"

lua addon/test/legendary.test.lua "CO, CR, CS and presence round trip" >"$out" 2>&1
grep -Fq "PASS CO, CR, CS and presence round trip" "$out"
