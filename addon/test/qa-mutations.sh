#!/bin/sh
# Each control breaks one guard in a temporary copy. A crash is not a successful check.
set -eu
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
trap 'exit 1' HUP INT TERM
cp -R addon/TigerQuartermaster "$scratch/TigerQuartermaster"
export QM_QA_ROOT="$scratch/TigerQuartermaster"
mutation() {
    scenario=$1 file=$2 original=$3 replacement=$4 reason=$5
    echo "$scenario" >> "$scratch/ran"
    lua addon/test/qa-regression.lua "$scenario"
    lua - "$QM_QA_ROOT/$file" "$original" "$replacement" <<'LUA'
local file = assert(io.open(arg[1]))
local text = file:read("*a")
file:close()
local first, last = text:find(arg[2], 1, true)
assert(first and not text:find(arg[2], last + 1, true), "mutation must match exactly once: " .. arg[1])
file = assert(io.open(arg[1], "w"))
assert(file:write(text:sub(1, first - 1), arg[3], text:sub(last + 1)))
assert(file:close())
LUA
    if lua addon/test/qa-regression.lua "$scenario" >"$scratch/result" 2>&1; then
        echo "Fault escaped the $scenario check" >&2
        exit 1
    fi
    if ! grep -Fq "QA: $reason" "$scratch/result"; then
        cat "$scratch/result" >&2
        exit 1
    fi
    cp "addon/TigerQuartermaster/$file" "$QM_QA_ROOT/$file"
    echo "Detected $scenario fault"
}
mutation loot_target_guid ClientAdapter.lua 'ok and readable_string(api, guid) and guid' 'ok and type(guid) == "string" and guid' 'hidden GUID in loot key'
mutation cooldown_target RaidTools.lua 'and Client.readable_number(api, spell_id) then' 'and type(spell_id) == "number" then' 'hidden cooldown key'
mutation cooldown_target RaidTools.lua 'Client.readable_string(api, guid) and sent.guid == guid and now()' 'sent.guid == guid and now()' 'hidden successful GUID matched'
mutation delivery Main.lua 'source_slot_key = keyed_by_source and rec.slot_key or nil' 'source_slot_key = rec.slot_key' 'false delivery'
mutation authority Store.lua 'return same_name(sender, state.authorized_writer)' 'return true' 'accepted award from another sender'
mutation sync SyncBus.lua 'local key = tostring(sender or "") .. ":" .. msg_id' 'local key = msg_id' 'mixed senders'
lua addon/test/qa-regression.lua --list > "$scratch/list"
sort "$scratch/list" > "$scratch/expected"
sort -u "$scratch/ran" > "$scratch/actual"
diff -u "$scratch/expected" "$scratch/actual"
