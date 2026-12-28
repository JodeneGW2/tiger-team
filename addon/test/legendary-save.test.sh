#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."

temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
mkdir "$temp/first" "$temp/repeat"
for scenario in handoff no-status pass pre-loot initial planned-end returning roster-leave zero-candidates exhausted-reopen held-known held-unknown; do
    lua addon/test/legendary-save.lua "--$scenario" "$temp/first"
    lua addon/test/legendary-save.lua "--$scenario" "$temp/repeat"
    case "$scenario" in
        initial) writers=b ;;
        planned-end) writers=a ;;
        *) writers="a b" ;;
    esac
    for writer in $writers; do
        cmp "$temp/first/$scenario-$writer.lua" "$temp/repeat/$scenario-$writer.lua"
    done
done
