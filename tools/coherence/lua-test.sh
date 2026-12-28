#!/bin/sh
# Coherence passes the escaped test title as the last argument.
# A different test can pass in the same suite. Check the exact line.
# check.sh sets COHERENCE_LUA_CACHE so that each suite runs once per check.
set -eu
suite=$1
title=$2
saved=${COHERENCE_LUA_CACHE:+$COHERENCE_LUA_CACHE/$(printf '%s' "$suite" | tr / _)}
if [ -n "$saved" ] && [ -f "$saved.status" ]; then
    output=$(cat "$saved.out")
    status=$(cat "$saved.status")
else
    status=0
    output=$(lua "$suite" addon/TigerQuartermaster) || status=$?
    if [ -n "$saved" ]; then
        printf '%s\n' "$output" >"$saved.out"
        echo "$status" >"$saved.status"
    fi
fi
if [ "$status" != 0 ]; then
    printf '%s\n' "$output" >&2
    exit 1
fi
if ! printf '%s\n' "$output" | grep -Ex "PASS $title"; then
    echo "No passing test named $title in $suite" >&2
    exit 1
fi
